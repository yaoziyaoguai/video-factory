import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import {
  buildVisualPatchOverlayFilters,
  validateVisualPatches,
} from "../src/server/agent/finishing-transforms.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import {
  computeReferenceMeanLuma,
  renderTrackedPatchFrameRgba,
  trackRegionSequence,
} from "../src/server/agent/region-tracker.js";
import { directEdit } from "../src/server/agent/source-edit.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import type {
  MediaContent,
  MixedConcatVisualPatch,
  RevisionRef,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

/** 极简无依赖 PNG 编码器，用于生成确定性合成参考图（无任何私人/外部资源）。 */
function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, rowOff + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 生成带有非对称多色几何图案的合成徽标（高纹理、非对称，便于精准检验平移/缩放/旋转/遮挡/歧义）。 */
function makeSyntheticEmblemRgba(width: number, height: number, variant: "primary" | "unrelated" = "primary"): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const v = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const u = x / Math.max(1, width - 1);
      let r = 240, g = 242, b = 246;
      if (variant === "primary") {
        // 顶部深蓝条 + 底部暖橙条 + 左上高对比黄块 + 中央深色不对称十字条 + 细边框
        if (u < 0.06 || u > 0.94 || v < 0.05 || v > 0.95) {
          r = 28; g = 62; b = 128;
        } else if (v < 0.28) {
          r = 35; g = 115; b = 195;
          if (u > 0.18 && u < 0.42 && v > 0.08 && v < 0.24) {
            r = 245; g = 200; b = 30;
          }
        } else if (v > 0.78) {
          r = 220; g = 110; b = 35;
          if (u > 0.58 && u < 0.84 && v > 0.82 && v < 0.92) {
            r = 250; g = 248; b = 240;
          }
        } else {
          // 中部非对称清晰条纹与方格（代表精细可读局部细节）
          const inBarH = Math.abs(v - 0.50) < 0.045 && u > 0.16 && u < 0.84;
          const inBarV = Math.abs(u - 0.36) < 0.055 && v > 0.34 && v < 0.70;
          const inDot = Math.hypot((u - 0.70) * 1.1, v - 0.56) < 0.11;
          if (inBarH || inBarV) {
            r = 24; g = 34; b = 52;
          } else if (inDot) {
            r = 210; g = 48; b = 64;
          }
        }
      } else {
        // 完全不相关的纯斜条纹绿紫图案
        const stripe = Math.floor((u * 9 + v * 9)) % 2 === 0;
        r = stripe ? 40 : 170;
        g = stripe ? 185 : 55;
        b = stripe ? 75 : 190;
      }
      const p = (y * width + x) * 4;
      buf[p] = r;
      buf[p + 1] = g;
      buf[p + 2] = b;
      buf[p + 3] = 255;
    }
  }
  return buf;
}

/** 构造带低频纹理的合成 RGB24 背景帧。 */
function makeTexturedBackgroundRgb(width: number, height: number, frameSeed = 0): Uint8Array {
  const buf = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const wave = Math.sin((x + frameSeed * 1.5) * 0.045) * 18 + Math.cos(y * 0.055) * 16;
      const checker = ((Math.floor((x + frameSeed) / 28) + Math.floor(y / 28)) % 2) * 14;
      const base = 148 + wave + checker;
      const p = (y * width + x) * 3;
      buf[p] = Math.max(0, Math.min(255, Math.round(base + 12)));
      buf[p + 1] = Math.max(0, Math.min(255, Math.round(base + 4)));
      buf[p + 2] = Math.max(0, Math.min(255, Math.round(base - 10)));
    }
  }
  return buf;
}

/** 将源图案按指定中心/尺寸/旋转（可选模拟生成视频局部模糊/轻度曝光偏差）合成到 RGB24 帧上。 */
function stampEmblemIntoRgb(
  frameRgb: Uint8Array,
  frameW: number,
  frameH: number,
  emblemRgba: Uint8Array,
  embW: number,
  embH: number,
  box: { cx: number; cy: number; width: number; height: number; rotationDeg: number },
  options: { blurDegrade?: boolean; brightnessGain?: number } = {},
): void {
  const rad = (box.rotationDeg * Math.PI) / 180;
  const cosR = Math.cos(rad);
  const sinR = Math.sin(rad);
  const gain = options.brightnessGain ?? 1;
  const halfX = Math.abs(box.width * 0.5 * cosR) + Math.abs(box.height * 0.5 * sinR) + 2;
  const halfY = Math.abs(box.width * 0.5 * sinR) + Math.abs(box.height * 0.5 * cosR) + 2;
  const minX = Math.max(0, Math.floor(box.cx - halfX));
  const maxX = Math.min(frameW - 1, Math.ceil(box.cx + halfX));
  const minY = Math.max(0, Math.floor(box.cy - halfY));
  const maxY = Math.min(frameH - 1, Math.ceil(box.cy + halfY));

  const sampleEmb = (u: number, v: number): [number, number, number] => {
    const sx = Math.max(0, Math.min(embW - 1, u * (embW - 1)));
    const sy = Math.max(0, Math.min(embH - 1, v * (embH - 1)));
    const x0 = sx | 0;
    const y0 = sy | 0;
    const x1 = Math.min(embW - 1, x0 + 1);
    const y1 = Math.min(embH - 1, y0 + 1);
    const fx = sx - x0;
    const fy = sy - y0;
    const i00 = (y0 * embW + x0) * 4;
    const i10 = (y0 * embW + x1) * 4;
    const i01 = (y1 * embW + x0) * 4;
    const i11 = (y1 * embW + x1) * 4;
    const w00 = (1 - fx) * (1 - fy);
    const w10 = fx * (1 - fy);
    const w01 = (1 - fx) * fy;
    const w11 = fx * fy;
    return [
      emblemRgba[i00]! * w00 + emblemRgba[i10]! * w10 + emblemRgba[i01]! * w01 + emblemRgba[i11]! * w11,
      emblemRgba[i00 + 1]! * w00 + emblemRgba[i10 + 1]! * w10 + emblemRgba[i01 + 1]! * w01 + emblemRgba[i11 + 1]! * w11,
      emblemRgba[i00 + 2]! * w00 + emblemRgba[i10 + 2]! * w10 + emblemRgba[i01 + 2]! * w01 + emblemRgba[i11 + 2]! * w11,
    ];
  };

  for (let y = minY; y <= maxY; y++) {
    const dy = y + 0.5 - box.cy;
    for (let x = minX; x <= maxX; x++) {
      const dx = x + 0.5 - box.cx;
      const lx = dx * cosR + dy * sinR + box.width * 0.5;
      const ly = -dx * sinR + dy * cosR + box.height * 0.5;
      if (lx < 0 || lx >= box.width || ly < 0 || ly >= box.height) continue;
      const u = lx / box.width;
      const v = ly / box.height;
      let r = 0, g = 0, b = 0;
      if (options.blurDegrade) {
        // 模拟视频生成局部细节变糊（3x3 盒滤波，保留整体结构与色块）。
        for (const dv of [-0.04, 0, 0.04]) {
          for (const du of [-0.04, 0, 0.04]) {
            const [sr, sg, sb] = sampleEmb(u + du, v + dv);
            r += sr; g += sg; b += sb;
          }
        }
        r /= 9; g /= 9; b /= 9;
      } else {
        [r, g, b] = sampleEmb(u, v);
      }
      const p = (y * frameW + x) * 3;
      frameRgb[p] = Math.max(0, Math.min(255, Math.round(r * gain)));
      frameRgb[p + 1] = Math.max(0, Math.min(255, Math.round(g * gain)));
      frameRgb[p + 2] = Math.max(0, Math.min(255, Math.round(b * gain)));
    }
  }
}

function drawSolidRectRgb(
  frameRgb: Uint8Array,
  frameW: number,
  frameH: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: [number, number, number],
): void {
  const rx0 = Math.max(0, Math.floor(x0));
  const ry0 = Math.max(0, Math.floor(y0));
  const rx1 = Math.min(frameW, Math.ceil(x0 + w));
  const ry1 = Math.min(frameH, Math.ceil(y0 + h));
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      const p = (y * frameW + x) * 3;
      frameRgb[p] = rgb[0];
      frameRgb[p + 1] = rgb[1];
      frameRgb[p + 2] = rgb[2];
    }
  }
}

async function setupHarness(t: test.TestContext, prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-20T03:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: `conv-${prefix}`, title: "渲染优化与局部跟踪测试" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conversationId) as { requestId: string; messageId: string };

  const seedMedia = async (
    id: string,
    file: string,
    mimeType: "video/mp4" | "image/png",
    durationMs: number | null,
  ): Promise<RevisionRef & { blobId: string; digest: string }> => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    const kind = mimeType.startsWith("video/") ? "video" : "image";
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, ownerId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs } as MediaContent },
      null,
      "user_upload",
    );
    return { artifactId: id, revisionId: row.id, blobId: blob.id, digest: row.digest };
  };

  const executeRender = async (intent: ToolRenderProject) => {
    const probes = await probeRenderInputs(db, production.blobs, scope, intent);
    const receipt = production.admitLocalRender(ownerId, conversationId, request, intent, probes);
    for (let i = 0; i < 40; i++) {
      const latest = service.getRun(ownerId, receipt.run.id);
      if (latest.state === "succeeded" || latest.state === "failed" || latest.state === "cancelled") {
        const opRow = db.prepare(
          "SELECT id, output_revision_id, output_blob_id FROM production_operations WHERE run_id = ? LIMIT 1",
        ).get(receipt.run.id) as { id: string; output_revision_id: string | null; output_blob_id: string | null };
        const attRow = db.prepare(
          "SELECT id FROM production_attempts WHERE run_id = ? AND operation_id = ? ORDER BY ordinal DESC LIMIT 1",
        ).get(receipt.run.id, opRow.id) as { id: string } | undefined;
        const output = attRow ? attemptOutput(db, attRow.id) : undefined;
        const blob = opRow.output_blob_id ? production.blobs.get(ownerId, opRow.output_blob_id) : null;
        return {
          run: latest,
          revisionId: opRow.output_revision_id,
          blob,
          filePath: blob ? production.blobs.filePath(blob.digest) : null,
          qcReceipt: parseFinishingQcReceipt(output?.detail),
        };
      }
      await runtime.worker!.pollOnce();
    }
    throw new Error(`渲染超时: ${receipt.run.id}`);
  };

  return { dir, runtime, service, db, production, ownerId, conversationId, scope, workId, request, seedMedia, executeRender };
}

test("R1：长片遮罩与贴片优化——ROI 局部模糊消除全屏/全长计算、零偶数边界漂移（帧级无损 A/B）且保持旧贴片契约", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-r1-perf-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // 1. 校验非法 sourceCrop / trackRegion 组合被严格拒绝。
  assert.throws(
    () => validateVisualPatches([
      { kind: "blur_mask", startMs: 0, endMs: 1000, trackRegion: true, keyframes: [{ timeMs: 0, x: 0.2, y: 0.2, width: 0.2, height: 0.2 }] } as MixedConcatVisualPatch,
    ], 1920, 1080, 2000),
    /不接受文字或图片贴片专属字段/,
  );
  assert.throws(
    () => validateVisualPatches([
      { kind: "text_patch", startMs: 0, endMs: 1000, text: "abc", sourceCrop: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, keyframes: [{ timeMs: 0, x: 0.2, y: 0.2, width: 0.2, height: 0.2 }] } as MixedConcatVisualPatch,
    ], 1920, 1080, 2000),
    /不接受 blurStrength、inputSlot、fitMode、sourceCrop 或 trackRegion/,
  );
  assert.throws(
    () => validateVisualPatches([
      { kind: "image_patch", inputSlot: 1, startMs: 0, endMs: 1000, sourceCrop: { x: 0.8, y: 0.2, width: 0.3, height: 0.2 }, keyframes: [{ timeMs: 0, x: 0.2, y: 0.2, width: 0.2, height: 0.2 }] },
    ], 1920, 1080, 2000, { availableImageSlots: new Set([1]) }),
    /归一化坐标越界/,
  );

  // 2. 构造静态无羽化 blur_mask（奇数 y 起点边界样本）、羽化 blur_mask、静态/平移文字贴片与新旧图片贴片。
  const patches: MixedConcatVisualPatch[] = [
    {
      kind: "blur_mask",
      startMs: 11350,
      endMs: 18950,
      blurStrength: 14,
      feather: 0,
      keyframes: [{ timeMs: 11350, x: 0.558, y: 0.672, width: 0.085, height: 0.19 }],
    },
    {
      kind: "blur_mask",
      startMs: 2000,
      endMs: 4000,
      blurStrength: 12,
      feather: 0.18,
      keyframes: [{ timeMs: 2000, x: 0.1, y: 0.1, width: 0.12, height: 0.12 }],
    },
    {
      kind: "text_patch",
      startMs: 1000,
      endMs: 3000,
      text: "静态文字贴片",
      backgroundColor: "#000000",
      backgroundOpacity: 0.5,
      keyframes: [{ timeMs: 1000, x: 0.3, y: 0.85, width: 0.4, height: 0.07 }],
    },
    {
      kind: "image_patch",
      inputSlot: 2,
      startMs: 500,
      endMs: 1500,
      keyframes: [{ timeMs: 500, x: 0.05, y: 0.05, width: 0.1, height: 0.1 }],
    },
    {
      kind: "image_patch",
      inputSlot: 2,
      startMs: 1500,
      endMs: 2500,
      sourceCrop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      feather: 0.15,
      keyframes: [{ timeMs: 1500, x: 0.2, y: 0.2, width: 0.1, height: 0.1 }],
    },
  ];
  let nextInput = 3;
  const filters = await buildVisualPatchOverlayFilters("vconcat", patches, "vout", {
    width: 1920,
    height: 1080,
    fps: 24,
    totalDurationMs: 60000,
    totalFrames: 1440,
    attemptDir: dir,
    addImageInput: () => nextInput++,
    imageSlotToInputIndex: (slot) => slot,
  });
  const joined = filters.join("\n");

  // 静态遮罩与静态文字/图片贴片均不得产生全屏 color 画布或全长 loop=-1。
  assert.ok(!joined.includes("color=c=black:s=1920x1080"), "静态遮罩不应分配 1920x1080 全屏遮罩画布");
  assert.ok(!joined.includes("loop=-1:1:0"), "固定尺寸无旋转贴片不应走全长 loop=-1");
  // 静态无羽化 blur_mask 精确定位到 (1070, 724) 且宽高保持 164x206（与旧 overlay 对齐，不拓宽 y=930..931 也不收缩）。
  assert.ok(joined.includes("crop=164:206:84:84"), "静态无羽化 blur_mask 应保持 164x206 精确覆盖且含 6*sigma 边距");
  assert.ok(joined.includes("overlay=x=1070:y=724:eval=init:shortest=1:enable='between(n,272,454)'"));
  // 静态羽化 blur_mask 走单帧局部 alphamerge=eof_action=repeat，不走 loop=-1。
  assert.ok(joined.includes("alphamerge=eof_action=repeat:enable='between(n,48,95)'"));
  // 静态文字贴片一次性预转 yuva420p 并使用 eof_action=repeat。
  assert.ok(joined.includes(",format=yuva420p[vp_2_txt]"));
  assert.ok(joined.includes("[vp_2_txt]overlay=") && joined.includes("eof_action=repeat:enable='between(n,24,71)'"));
  // 旧 image_patch（无 feather）保持硬边无 alphamerge；显式 sourceCrop + feather 的 image_patch 含 crop 与 alphamerge。
  assert.ok(!joined.includes("[vp_3_imask]"), "旧 image_patch 默认不应额外启用羽化遮罩");
  assert.ok(joined.includes("crop=w='max(2,round(iw*0.500000))'"));
  assert.ok(joined.includes("[vp_4_imask]"));

  // 3. 真实 FFmpeg 帧级无损 A/B 对照（静态无羽化 blur_mask 奇数 y 边界，验证 y=930..931 零漏边/零拓宽，全局 maxAbsDiff <= 2）。
  const runRawFrame = async (fc: string): Promise<Buffer> => {
    const { stdout } = await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=24:duration=0.1",
      "-f", "lavfi", "-i", "color=c=white:s=128x128:r=24:d=0.1",
      "-filter_complex", fc,
      "-map", "[out]", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  };
  const oldBlurBuf = await runRawFrame(
    "[0:v]format=yuv420p,split=2[b][s];"
    + "[s]gblur=sigma=14.00,format=yuv420p[bl];"
    + "color=c=black:s=1920x1080:r=24:d=0.1,format=gray[ac];"
    + "[1:v]trim=end_frame=1,format=rgba,scale=164:206[rm];"
    + "[ac][rm]overlay=x='(1152.96)-overlay_w/2':y='(828.36)-overlay_h/2':shortest=1,format=gray[am];"
    + "[bl][am]alphamerge[bm];"
    + "[b][bm]overlay=0:0:shortest=1,format=yuv420p[out]",
  );
  const newBlurFilters = await buildVisualPatchOverlayFilters("v0", [{
    kind: "blur_mask",
    startMs: 0,
    endMs: 100,
    blurStrength: 14,
    feather: 0,
    keyframes: [{ timeMs: 0, x: 0.558, y: 0.672, width: 0.085, height: 0.19 }],
  }], "out", {
    width: 1920,
    height: 1080,
    fps: 24,
    totalDurationMs: 100,
    totalFrames: 2,
    attemptDir: dir,
    addImageInput: () => 1,
    imageSlotToInputIndex: () => 1,
  });
  const newBlurBuf = await runRawFrame(`[0:v]settb=1/24,setpts=N,format=yuv420p[v0];${newBlurFilters.join(";")}`);
  assert.equal(oldBlurBuf.length, 1920 * 1080 * 3);
  assert.equal(newBlurBuf.length, 1920 * 1080 * 3);

  let outsideDiff = 0;
  let insideMaxDiff = 0;
  let gt8 = 0;
  for (let y = 0; y < 1080; y++) {
    for (let x = 0; x < 1920; x++) {
      const p = (y * 1920 + x) * 3;
      const d = Math.max(
        Math.abs(oldBlurBuf[p]! - newBlurBuf[p]!),
        Math.abs(oldBlurBuf[p + 1]! - newBlurBuf[p + 1]!),
        Math.abs(oldBlurBuf[p + 2]! - newBlurBuf[p + 2]!),
      );
      if (d > 8) gt8++;
      const inside = x >= 1070 && x <= 1233 && y >= 724 && y <= 929;
      if (!inside) {
        if (d > 0) outsideDiff++;
      } else if (d > insideMaxDiff) {
        insideMaxDiff = d;
      }
    }
  }
  assert.equal(outsideDiff, 0, "遮罩外（含 y=930..931 下边界）像素必须 100% 逐像素一致");
  assert.equal(gt8, 0, "遮罩内外不应出现任何像素差 > 8");
  assert.ok(insideMaxDiff <= 4, `6*sigma 局部 ROI 模糊与全屏 gblur 差值过大：maxDiff=${insideMaxDiff}`);
});

test("R2：局部跟踪器——平移、缩放与微旋转轨迹精准还原（含首帧近似框纠偏与源画糊化容错）", () => {
  const frameW = 480;
  const frameH = 320;
  const embW = 80;
  const embH = 104;
  const refRgba = makeSyntheticEmblemRgba(embW, embH, "primary");

  const gt: Array<{ cx: number; cy: number; width: number; height: number; rotationDeg: number }> = [];
  const frames: Uint8Array[] = [];
  const total = 36;
  for (let i = 0; i < total; i++) {
    const t = i / (total - 1);
    const cx = 140 + t * 140;
    const cy = 170 - Math.sin(t * Math.PI) * 38;
    const scale = t < 0.5 ? (1 + t * 0.56) : (1.28 - (t - 0.5) * 0.86); // 1.0 -> 1.28 -> 0.85
    const rot = Math.sin(t * Math.PI * 1.5) * 10; // 0 -> +10 -> -10
    const box = { cx, cy, width: 64 * scale, height: 84 * scale, rotationDeg: rot };
    gt.push(box);
    const bg = makeTexturedBackgroundRgb(frameW, frameH, i);
    stampEmblemIntoRgb(bg, frameW, frameH, refRgba, embW, embH, box, { blurDegrade: true, brightnessGain: 0.94 });
    frames.push(bg);
  }

  // 故意给首帧框加轻微位置偏移 (+4px, -3px)，模拟视觉粗估起点。
  const result = trackRegionSequence({
    framesRgb: frames,
    frameWidth: frameW,
    frameHeight: frameH,
    initialBox: {
      cx: gt[0]!.cx + 4,
      cy: gt[0]!.cy - 3,
      width: gt[0]!.width,
      height: gt[0]!.height,
      rotationDeg: 0,
    },
  });

  assert.ok(Math.hypot(result.frames[0]!.cx - gt[0]!.cx, result.frames[0]!.cy - gt[0]!.cy) < 1.2, "首帧原画边缘应纠正粗框偏差");
  assert.equal(result.trackedFrames, total, `应连续跟踪全部 ${total} 帧，实际 ${result.trackedFrames}`);
  assert.equal(result.occludedFrames, 0);
  assert.equal(result.ambiguousFrames, 0);

  let errSum = 0;
  let maxErr = 0;
  for (let i = 0; i < total; i++) {
    const st = result.frames[i]!;
    const g = gt[i]!;
    const err = Math.hypot(st.cx - g.cx, st.cy - g.cy);
    errSum += err;
    if (err > maxErr) maxErr = err;
    assert.ok(st.weight > 0.9, `第 ${i} 帧应保持高权重`);
  }
  const meanErr = errSum / total;
  assert.ok(meanErr < 3.0, `平均中心误差过大: ${meanErr.toFixed(2)}px`);
  assert.ok(maxErr < 6.0, `最大中心误差过大: ${maxErr.toFixed(2)}px`);

  // 验证尺度随放大/缩小变化、旋转方向跟随真实角度。
  const midW = result.frames[18]!.width;
  const endW = result.frames[35]!.width;
  assert.ok(midW > gt[0]!.width * 1.12, `放大阶段未跟上尺度变化: midW=${midW.toFixed(1)}`);
  assert.ok(endW < midW * 0.85, `缩小阶段未跟上尺度回落: endW=${endW.toFixed(1)}, midW=${midW.toFixed(1)}`);
  assert.ok(result.frames[11]!.rotationDeg > 3.5, `正向旋转未跟踪到位: rot=${result.frames[11]!.rotationDeg}`);
  assert.ok(result.frames[33]!.rotationDeg < -3.0, `负向旋转未跟踪到位: rot=${result.frames[33]!.rotationDeg}`);
});

test("R3：局部跟踪器——遮挡抑制不误贴、移开后跨位移重捕，以及双生目标歧义抑制", () => {
  const frameW = 480;
  const frameH = 320;
  const embW = 80;
  const embH = 104;
  const refRgba = makeSyntheticEmblemRgba(embW, embH, "primary");

  // 1. 遮挡与重捕：目标匀速右移，第 12..21 帧被深灰前景物体大面积遮挡。
  const occGt: Array<{ cx: number; cy: number }> = [];
  const occFrames: Uint8Array[] = [];
  for (let i = 0; i < 36; i++) {
    const cx = 120 + i * 5.2;
    const cy = 160;
    occGt.push({ cx, cy });
    const bg = makeTexturedBackgroundRgb(frameW, frameH, i);
    stampEmblemIntoRgb(bg, frameW, frameH, refRgba, embW, embH, { cx, cy, width: 64, height: 84, rotationDeg: 0 }, { blurDegrade: true });
    if (i >= 12 && i <= 21) {
      // 模拟手/杆遮挡目标约 75% 区域（禁止在前景物体上硬贴参考图）。
      drawSolidRectRgb(bg, frameW, frameH, cx - 34, cy - 36, 56, 76, [42, 38, 36]);
    }
    occFrames.push(bg);
  }
  const occRes = trackRegionSequence({
    framesRgb: occFrames,
    frameWidth: frameW,
    frameHeight: frameH,
    initialBox: { cx: occGt[0]!.cx, cy: occGt[0]!.cy, width: 64, height: 84, rotationDeg: 0 },
  });
  assert.ok(occRes.occludedFrames >= 8, `应检出遮挡区间，实际 occludedFrames=${occRes.occludedFrames}`);
  for (let i = 13; i <= 20; i++) {
    assert.equal(occRes.frames[i]!.weight, 0, `遮挡中帧 ${i} 必须抑制贴片（weight=0）`);
    assert.notEqual(occRes.frames[i]!.status, "tracked");
  }
  // 遮挡移开后应重新捕获并跟准已右移的新位置。
  let reacquired = 0;
  for (let i = 25; i < 36; i++) {
    const st = occRes.frames[i]!;
    if (st.status === "tracked" && Math.hypot(st.cx - occGt[i]!.cx, st.cy - occGt[i]!.cy) < 4) {
      reacquired++;
    }
  }
  assert.ok(reacquired >= 9, `遮挡结束后应稳定重捕（实际 ${reacquired}/11 帧精准重捕）`);

  // 2. 歧义检测：第 8..18 帧在搜索邻域内出现几乎完全相同的双生干扰物，必须判定 ambiguous 且不误跳。
  const ambFrames: Uint8Array[] = [];
  for (let i = 0; i < 30; i++) {
    const cx = 170 + i * 2.5;
    const cy = 160;
    const bg = makeTexturedBackgroundRgb(frameW, frameH, i);
    stampEmblemIntoRgb(bg, frameW, frameH, refRgba, embW, embH, { cx, cy, width: 60, height: 78, rotationDeg: 0 });
    if (i >= 8 && i <= 18) {
      stampEmblemIntoRgb(bg, frameW, frameH, refRgba, embW, embH, { cx: cx + 70, cy, width: 60, height: 78, rotationDeg: 0 });
    }
    ambFrames.push(bg);
  }
  const ambRes = trackRegionSequence({
    framesRgb: ambFrames,
    frameWidth: frameW,
    frameHeight: frameH,
    initialBox: { cx: 170, cy: 160, width: 60, height: 78, rotationDeg: 0 },
  });
  assert.ok(ambRes.ambiguousFrames >= 8, `双生干扰区间应触发歧义抑制，实际 ambiguousFrames=${ambRes.ambiguousFrames}`);
  for (let i = 9; i <= 17; i++) {
    assert.equal(ambRes.frames[i]!.status, "ambiguous", `帧 ${i} 应标为 ambiguous`);
    assert.equal(ambRes.frames[i]!.weight, 0, `歧义帧 ${i} 必须抑制贴片（weight=0）`);
  }
  assert.equal(ambRes.frames[26]!.status, "tracked", "双生干扰消失后应恢复正常跟踪");
});

test("R4：局部跟踪器——错位、越界、无纹理原画跳过，替换外观独立于跟踪", () => {
  const frameW = 400;
  const frameH = 260;
  const embW = 72;
  const embH = 96;
  const refRgba = makeSyntheticEmblemRgba(embW, embH, "primary");
  const unrelatedRef = makeSyntheticEmblemRgba(embW, embH, "unrelated");
  const flatRef = new Uint8Array(embW * embH * 4).fill(180);

  const frames: Uint8Array[] = [];
  for (let i = 0; i < 12; i++) {
    const bg = makeTexturedBackgroundRgb(frameW, frameH, i);
    stampEmblemIntoRgb(bg, frameW, frameH, refRgba, embW, embH, { cx: 120 + i * 2, cy: 130, width: 64, height: 84, rotationDeg: 0 });
    frames.push(bg);
  }

  // 错位初始框（指向背景空处）
  const wrongPos = trackRegionSequence({
    framesRgb: frames,
    frameWidth: frameW,
    frameHeight: frameH,
    initialBox: { cx: 310, cy: 130, width: 64, height: 84, rotationDeg: 0 },
  });
  assert.equal(wrongPos.trackedFrames, 0);
  assert.ok(wrongPos.suppressedReason);
  assert.ok(wrongPos.frames.every(f => f.weight === 0));

  const outside = trackRegionSequence({
    framesRgb: frames, frameWidth: frameW, frameHeight: frameH,
    initialBox: { cx: 1, cy: 130, width: 64, height: 84, rotationDeg: 45 },
  });
  assert.equal(outside.trackedFrames, 0);
  assert.ok(outside.frames.every(f => f.weight === 0));

  const flatRes = trackRegionSequence({
    framesRgb: frames.map(frame => new Uint8Array(frame.length).fill(180)),
    frameWidth: frameW, frameHeight: frameH,
    initialBox: { cx: 120, cy: 130, width: 64, height: 84, rotationDeg: 0 },
  });
  assert.equal(flatRes.trackedFrames, 0);
  assert.ok(flatRes.suppressedReason?.includes("纹理不足"));

  const sourceTrack = trackRegionSequence({
    framesRgb: frames, frameWidth: frameW, frameHeight: frameH,
    initialBox: { cx: 120, cy: 130, width: 64, height: 84, rotationDeg: 0 },
  });
  assert.equal(sourceTrack.trackedFrames, frames.length);
  for (const appearance of [unrelatedRef, flatRef]) {
    const buf = new Uint8Array(frameW * frameH * 4);
    const last = sourceTrack.frames.at(-1)!;
    renderTrackedPatchFrameRgba(buf, 0, 0, frameW, frameH, appearance, embW, embH,
      computeReferenceMeanLuma(appearance, embW, embH), last, { feather: 0.1, opacity: 1 });
    assert.equal(buf[(130 * frameW + 142) * 4 + 3], appearance[3]);
    assert.equal(buf[(130 * frameW + 310) * 4 + 3], 0);
  }

  // 验证羽化渲染：外缘 alpha 平滑递减、中心保持清晰非透明。
  const roiBuf = new Uint8Array(100 * 120 * 4);
  const meanY = computeReferenceMeanLuma(refRgba, embW, embH);
  renderTrackedPatchFrameRgba(
    roiBuf, 0, 0, 100, 120, refRgba, embW, embH, meanY,
    {
      frameOffset: 0, timelineFrame: 0, cx: 50, cy: 60, width: 64, height: 84, rotationDeg: 0,
      status: "tracked", confidence: 0.9, previousSimilarity: 0.9, anchorSimilarity: 1,
      peakMargin: 1, cellCoverage: 1, weight: 1, videoMeanY: meanY,
    },
    { feather: 0.16, opacity: 1 },
  );
  const centerAlpha = roiBuf[(60 * 100 + 50) * 4 + 3]!;
  const edgeAlpha = roiBuf[(60 * 100 + 19) * 4 + 3]!;
  const outsideAlpha = roiBuf[(60 * 100 + 5) * 4 + 3]!;
  assert.equal(centerAlpha, 255);
  assert.ok(edgeAlpha > 0 && edgeAlpha < 180, `羽化边缘 alpha 应平滑过渡，实际 ${edgeAlpha}`);
  assert.equal(outsideAlpha, 0);
});

test("R5：LocalRenderPort 端到端集成——image_patch(sourceCrop + trackRegion + feather) 跟踪还原、低置信度告警与取消保护", async t => {
  const h = await setupHarness(t, "frame-r5-e2e-");
  const frameW = 640;
  const frameH = 360;
  const fps = 24;
  const totalFrames = 48; // 2.0s

  // 1. 生成参考图 PNG（320x240）：外圈为亮绿边框，中心 [0.25..0.75] 裁切区内为清晰合成徽标。
  const refW = 320;
  const refH = 240;
  const innerW = 160;
  const innerH = 120;
  const emblem = makeSyntheticEmblemRgba(innerW, innerH, "primary");
  const refPngRgba = new Uint8Array(refW * refH * 4);
  for (let y = 0; y < refH; y++) {
    for (let x = 0; x < refW; x++) {
      const p = (y * refW + x) * 4;
      if (x >= 80 && x < 240 && y >= 60 && y < 180) {
        const ep = ((y - 60) * innerW + (x - 80)) * 4;
        refPngRgba[p] = emblem[ep]!;
        refPngRgba[p + 1] = emblem[ep + 1]!;
        refPngRgba[p + 2] = emblem[ep + 2]!;
        refPngRgba[p + 3] = 255;
      } else {
        // 明显的外圈亮绿，证明 sourceCrop 确实精确裁切而非贴整张参考图。
        refPngRgba[p] = 20;
        refPngRgba[p + 1] = 240;
        refPngRgba[p + 2] = 40;
        refPngRgba[p + 3] = 255;
      }
    }
  }
  const refFile = path.join(h.dir, "ref.png");
  await writeFile(refFile, encodeRgbaPng(refW, refH, refPngRgba));

  // 2. 生成 2s 16:9 移动目标源视频（内部细节模糊化，方便像素级断言还原生效且与 directEdit 16:9 输出画幅一致）。
  const rawVideoPath = path.join(h.dir, "src.rgb");
  const rawFrames = Buffer.alloc(totalFrames * frameW * frameH * 3);
  const trackCx = (i: number) => 140 + (i / (totalFrames - 1)) * 280;
  const trackCy = (i: number) => 180 + Math.sin((i / (totalFrames - 1)) * Math.PI) * 32;
  const boxW = 112;
  const boxH = 84;
  for (let i = 0; i < totalFrames; i++) {
    const frameBuf = makeTexturedBackgroundRgb(frameW, frameH, i);
    stampEmblemIntoRgb(frameBuf, frameW, frameH, emblem, innerW, innerH, {
      cx: trackCx(i),
      cy: trackCy(i),
      width: boxW,
      height: boxH,
      rotationDeg: 0,
    }, { blurDegrade: true, brightnessGain: 0.96 });
    Buffer.from(frameBuf.buffer, frameBuf.byteOffset, frameBuf.byteLength).copy(rawFrames, i * frameW * frameH * 3);
  }
  await writeFile(rawVideoPath, rawFrames);
  const videoFile = path.join(h.dir, "moving-source.mp4");
  await run("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${frameW}x${frameH}`, "-r", String(fps), "-i", rawVideoPath,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    videoFile,
  ]);

  const vidRev = await h.seedMedia("src-moving-vid", videoFile, "video/mp4", 2000);
  const refRev = await h.seedMedia("ref-emblem-img", refFile, "image/png", null);

  // 3. 正向端到端：通过真实 directEdit(EditVisualPatch) -> LocalRenderPort.submitMixed 全链路验证 sourceCrop + trackRegion:true + feather。
  const positiveIntent = directEdit(h.db, h.scope, {
    action: "direct",
    workId: h.workId,
    clips: [{ source: { artifactId: vidRev.artifactId, revisionId: vidRev.revisionId }, startMs: 0, endMs: 2000 }],
    visualPatches: [{
      kind: "image_patch",
      source: { artifactId: refRev.artifactId, revisionId: refRev.revisionId },
      sourceCrop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      trackRegion: true,
      feather: 0.14,
      startMs: 0,
      endMs: 2000,
      keyframes: [{
        timeMs: 0,
        x: (trackCx(0) - boxW / 2) / frameW,
        y: (trackCy(0) - boxH / 2) / frameH,
        width: boxW / frameW,
        height: boxH / frameH,
      }],
    }],
  });
  const posOut = await h.executeRender(positiveIntent);
  assert.equal(posOut.run.state, "succeeded", `正向跟踪渲染失败: ${posOut.run.issue?.message}`);
  assert.ok(posOut.filePath);
  assert.equal(posOut.qcReceipt?.ok, true);

  // 抽查末段（第 42 帧）还原像素（统一缩放到 640x360 源网格坐标以屏蔽输出分辨率倍率差异）：
  const sampleFrame640 = async (file: string, frameIdx: number): Promise<Buffer> => {
    const { stdout } = await run("ffmpeg", [
      "-v", "error", "-i", file, "-vf", `select='eq(n,${frameIdx})',scale=${frameW}:${frameH}`, "-fps_mode", "passthrough",
      "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  };
  const checkIdx = 42;
  const origFrame42 = await sampleFrame640(videoFile, checkIdx);
  const restFrame42 = await sampleFrame640(posOut.filePath!, checkIdx);
  const cx42 = trackCx(checkIdx);
  const cy42 = trackCy(checkIdx);

  // 红点位于 emblem (u=0.70, v=0.56) -> 距中心 (+0.20*boxW, +0.06*boxH)
  const dotX = Math.round(cx42 + 0.20 * boxW);
  const dotY = Math.round(cy42 + 0.06 * boxH);
  const dotIdx = (dotY * frameW + dotX) * 3;
  const dotR = restFrame42[dotIdx]!;
  const dotG = restFrame42[dotIdx + 1]!;
  const dotB = restFrame42[dotIdx + 2]!;
  assert.ok(dotR > 165 && dotR - dotG > 90 && dotR - dotB > 80,
    `第 ${checkIdx} 帧跟踪还原后红点位置未对准或失真: RGB=(${dotR},${dotG},${dotB}) at (${dotX},${dotY})`);

  // 验证局部未漏入参考图外圈亮绿色 (20, 240, 40)
  let greenLeakCount = 0;
  for (let y = Math.round(cy42 - boxH / 2); y <= Math.round(cy42 + boxH / 2); y++) {
    for (let x = Math.round(cx42 - boxW / 2); x <= Math.round(cx42 + boxW / 2); x++) {
      const p = (y * frameW + x) * 3;
      if (restFrame42[p + 1]! > 200 && restFrame42[p]! < 60 && restFrame42[p + 2]! < 80) greenLeakCount++;
    }
  }
  assert.equal(greenLeakCount, 0, "sourceCrop 不应把参考图外圈无关背景漏入贴片");

  // 验证远离贴片的右上角背景 (560, 30) 几乎零变化
  const bgIdx = (30 * frameW + 560) * 3;
  const bgDiff = Math.max(
    Math.abs(origFrame42[bgIdx]! - restFrame42[bgIdx]!),
    Math.abs(origFrame42[bgIdx + 1]! - restFrame42[bgIdx + 1]!),
    Math.abs(origFrame42[bgIdx + 2]! - restFrame42[bgIdx + 2]!),
  );
  assert.ok(bgDiff <= 8, `非贴片背景区意外受扰动: diff=${bgDiff}`);

  // 4. 负向端到端：错误初始坐标 -> 渲染仍成功通过 QC、原画面保持未改动，并给出保守跳过告警。
  const negativeIntent = directEdit(h.db, h.scope, {
    action: "direct",
    workId: h.workId,
    clips: [{ source: { artifactId: vidRev.artifactId, revisionId: vidRev.revisionId }, startMs: 0, endMs: 2000 }],
    visualPatches: [{
      kind: "image_patch",
      source: { artifactId: refRev.artifactId, revisionId: refRev.revisionId },
      sourceCrop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      trackRegion: true,
      feather: 0.14,
      startMs: 0,
      endMs: 2000,
      keyframes: [{
        timeMs: 0,
        x: 0.72,
        y: 0.05,
        width: boxW / frameW,
        height: boxH / frameH,
      }],
    }],
  });
  const negOut = await h.executeRender(negativeIntent);
  assert.equal(negOut.run.state, "succeeded");
  assert.ok(negOut.filePath);
  const negFrame0 = await sampleFrame640(negOut.filePath!, 0);
  const origFrame0 = await sampleFrame640(videoFile, 0);
  // 错误初始框中心 (0.72*640 + 56 = 517, 0.05*360 + 42 = 60) 不得被误贴蓝色/黄色参考图。
  const negIdx = (60 * frameW + 517) * 3;
  const negDiff = Math.max(
    Math.abs(origFrame0[negIdx]! - negFrame0[negIdx]!),
    Math.abs(origFrame0[negIdx + 1]! - negFrame0[negIdx + 1]!),
    Math.abs(origFrame0[negIdx + 2]! - negFrame0[negIdx + 2]!),
  );
  assert.ok(negDiff <= 8, `低置信度保守跳过时原画面不应被修改: diff=${negDiff}`);
  const negObsRow = h.db.prepare(
    "SELECT o.observation_json FROM ledger_observations o JOIN production_attempts a ON a.id = o.attempt_id WHERE a.run_id = ? ORDER BY o.id DESC LIMIT 1",
  ).get(negOut.run.id) as { observation_json: string } | undefined;
  const negObs = negObsRow ? JSON.parse(negObsRow.observation_json) as { message?: string } : null;
  assert.ok(
    negObs?.message?.includes("保守保留原画面"),
    `低置信度保守跳过时观测应显式披露告警，实际: ${negObs?.message}`,
  );

  // 5. 取消保护：对带 trackRegion 的本地渲染发出取消信号时，立即返回 cancelled 终态并落盘 terminated 退出收据。
  const probes = await probeRenderInputs(h.db, h.production.blobs, h.scope, positiveIntent);
  const cancelReceipt = h.production.admitLocalRender(h.ownerId, h.conversationId, h.request, positiveIntent, probes);
  const opRow = h.db.prepare(
    "SELECT id, spec_json FROM production_operations WHERE run_id = ?",
  ).get(cancelReceipt.run.id) as { id: string; spec_json: string };
  const cancelAttemptId = "att-cancel-track-1";
  h.db.prepare(
    `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, provider_task_id, reserve_minor)
     VALUES(?, ?, ?, 1, ?, 'submit_started', 'running', NULL, 0)`,
  ).run(cancelAttemptId, cancelReceipt.run.id, opRow.id, `req-${cancelAttemptId}`);
  const ac = new AbortController();
  ac.abort();
  const port = new LocalRenderPort(
    h.db,
    h.production.blobs,
    () => "2026-12-20T03:00:00.000Z",
    { workRoot: path.join(h.dir, "cancel-work") },
  );
  const runSnap = h.db.prepare(
    "SELECT snapshot_id FROM production_runs WHERE id = ?",
  ).get(cancelReceipt.run.id) as { snapshot_id: string };
  const obs = await port.submit(
    {
      runId: cancelReceipt.run.id,
      snapshotId: runSnap.snapshot_id,
      operationId: opRow.id,
      attemptId: cancelAttemptId,
      requestIdentity: `req-${cancelAttemptId}`,
      operation: JSON.parse(opRow.spec_json),
      resolvedInputs: [
        { slot: 0, blobId: vidRev.blobId, digest: vidRev.digest },
        { slot: 1, blobId: refRev.blobId, digest: refRev.digest },
      ],
    },
    issueSubmitPermit(cancelAttemptId, 1),
    ac.signal,
  );
  assert.equal(obs.state, "cancelled");
  assert.equal(attemptOutput(h.db, cancelAttemptId)?.exit_kind, "terminated");
});
