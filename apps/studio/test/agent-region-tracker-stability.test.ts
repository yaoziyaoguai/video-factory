import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import {
  prepareTrackedImagePatchOverlay,
  summarizePartialTrackLoss,
  trackRegionSequence,
  type RegionTrackResult,
  type TrackedFrameState,
} from "../src/server/agent/region-tracker.js";
import { directEdit } from "../src/server/agent/source-edit.js";
import type { MediaContent, RevisionRef, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);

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

function makeEmblemRgba(w: number, h: number): Uint8Array {
  const buf = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = y / Math.max(1, h - 1);
    for (let x = 0; x < w; x++) {
      const u = x / Math.max(1, w - 1);
      const border = u < 0.08 || u > 0.92 || v < 0.08 || v > 0.92;
      const diag = Math.abs(u - v) < 0.08 || Math.abs(u + v - 1) < 0.08;
      const dot = Math.hypot(u - 0.7, v - 0.56) < 0.14;
      let r = 34 + Math.round(60 * u);
      let g = 88 + Math.round(90 * v);
      let b = 158 + Math.round(50 * (1 - u));
      if (border) { r = 240; g = 212; b = 78; }
      else if (dot) { r = 228; g = 46; b = 46; }
      else if (diag) { r = 242; g = 244; b = 248; }
      else if (((x >> 2) + (y >> 2)) % 2 === 0) { r = Math.min(255, r + 24); g = Math.min(255, g + 18); }
      const p = (y * w + x) * 4;
      buf[p] = r; buf[p + 1] = g; buf[p + 2] = b; buf[p + 3] = 255;
    }
  }
  return buf;
}

function makeBgRgb(w: number, h: number, seed: number): Uint8Array {
  const buf = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 3;
      const v = Math.max(0, Math.min(255, Math.round(62 + Math.sin((x + seed * 3) * 0.04) * 14 + Math.cos((y - seed * 2) * 0.05) * 12)));
      buf[p] = v;
      buf[p + 1] = Math.min(255, v + 6);
      buf[p + 2] = Math.min(255, v + 12);
    }
  }
  return buf;
}

function stampEmblem(
  bg: Uint8Array,
  fw: number,
  fh: number,
  emb: Uint8Array,
  ew: number,
  eh: number,
  cx: number,
  cy: number,
  bw: number,
  bh: number,
  gain = 1,
): void {
  const x0 = Math.max(0, Math.floor(cx - bw / 2));
  const x1 = Math.min(fw - 1, Math.ceil(cx + bw / 2));
  const y0 = Math.max(0, Math.floor(cy - bh / 2));
  const y1 = Math.min(fh - 1, Math.ceil(cy + bh / 2));
  for (let y = y0; y <= y1; y++) {
    const v = ((y + 0.5 - (cy - bh / 2)) / bh) * (eh - 1);
    if (v < 0 || v > eh - 1) continue;
    const ey = Math.round(v);
    for (let x = x0; x <= x1; x++) {
      const u = ((x + 0.5 - (cx - bw / 2)) / bw) * (ew - 1);
      if (u < 0 || u > ew - 1) continue;
      const ex = Math.round(u);
      const ep = (ey * ew + ex) * 4;
      const p = (y * fw + x) * 3;
      bg[p] = Math.max(0, Math.min(255, Math.round(emb[ep]! * gain)));
      bg[p + 1] = Math.max(0, Math.min(255, Math.round(emb[ep + 1]! * gain)));
      bg[p + 2] = Math.max(0, Math.min(255, Math.round(emb[ep + 2]! * gain)));
    }
  }
}

function drawSolidRect(
  bg: Uint8Array,
  fw: number,
  fh: number,
  x: number,
  y: number,
  w: number,
  h: number,
  rgb: [number, number, number],
): void {
  for (let yy = Math.max(0, Math.floor(y)); yy < Math.min(fh, Math.ceil(y + h)); yy++) {
    for (let xx = Math.max(0, Math.floor(x)); xx < Math.min(fw, Math.ceil(x + w)); xx++) {
      const p = (yy * fw + xx) * 3;
      bg[p] = rgb[0]; bg[p + 1] = rgb[1]; bg[p + 2] = rgb[2];
    }
  }
}

test("B2-1：无偏局部线性 5 点平滑消除匀速平移片头/片尾与遮挡两侧滞后，同时保留静态抑抖与中段锚点精度", () => {
  const fw = 640, fh = 360, ew = 72, eh = 92, bw = 64, bh = 80;
  const emb = makeEmblemRgba(ew, eh);

  // 1) 匀速平移 v=12px/frame + 中段遮挡（frames 10..15）：片头、遮挡前、遮挡后、片尾均无滞后/前冲
  const panFrames: Uint8Array[] = [];
  const panGt: number[] = [];
  for (let i = 0; i < 28; i++) {
    const cx = 100 + i * 12;
    panGt.push(cx);
    const bg = makeBgRgb(fw, fh, i);
    stampEmblem(bg, fw, fh, emb, ew, eh, cx, 180, bw, bh);
    if (i >= 10 && i <= 15) {
      drawSolidRect(bg, fw, fh, cx - 34, 136, 60, 88, [36, 34, 32]);
    }
    panFrames.push(bg);
  }
  const panRes = trackRegionSequence({
    framesRgb: panFrames,
    frameWidth: fw,
    frameHeight: fh,
    referenceRgba: emb,
    refWidth: ew,
    refHeight: eh,
    initialBox: { cx: panGt[0]!, cy: 180, width: bw, height: bh, rotationDeg: 0 },
  });
  assert.equal(panRes.trackedFrames, 22);
  assert.equal(panRes.occludedFrames, 6);
  for (const idx of [0, 1, 5, 9, 16, 17, 27]) {
    const st = panRes.frames[idx]!;
    assert.equal(st.status, "tracked", `帧 ${idx} 应为 tracked`);
    const err = Math.abs(st.cx - panGt[idx]!);
    assert.ok(err < 1.2, `帧 ${idx} 边界/中段平移误差过大（旧非对称截断可达 6px+）: err=${err.toFixed(2)}px`);
  }
  for (let i = 10; i <= 15; i++) {
    assert.equal(panRes.frames[i]!.weight, 0, `遮挡帧 ${i} 必须严格保留原画 weight=0`);
  }

  // 2) 中段锚点（anchorFrameIndex=12）双向匀速平移：锚点与两端均精确贴合
  const biFrames: Uint8Array[] = [];
  const biGt: number[] = [];
  for (let i = 0; i < 24; i++) {
    const cx = 100 + i * 14;
    biGt.push(cx);
    const bg = makeBgRgb(fw, fh, i);
    stampEmblem(bg, fw, fh, emb, ew, eh, cx, 180, bw, bh);
    biFrames.push(bg);
  }
  const biRes = trackRegionSequence({
    framesRgb: biFrames,
    frameWidth: fw,
    frameHeight: fh,
    referenceRgba: emb,
    refWidth: ew,
    refHeight: eh,
    anchorFrameIndex: 12,
    initialBox: { cx: biGt[12]!, cy: 180, width: bw, height: bh, rotationDeg: 0 },
  });
  assert.equal(biRes.trackedFrames, 24);
  for (const idx of [0, 1, 12, 22, 23]) {
    assert.ok(Math.abs(biRes.frames[idx]!.cx - biGt[idx]!) < 1.2, `双向帧 ${idx} 误差过大`);
  }

  // 3) 静态目标带周期微抖动（±2px 交替抖动）：中间 5 点对称抑抖与边界稳定性完整保留
  const jitterFrames: Uint8Array[] = [];
  const jitterOffsets = [0, 2, -2, 2, -2, 2, -2, 2, -2, 2, -2, 0];
  for (let i = 0; i < jitterOffsets.length; i++) {
    const bg = makeBgRgb(fw, fh, i);
    stampEmblem(bg, fw, fh, emb, ew, eh, 300 + jitterOffsets[i]!, 180, bw, bh);
    jitterFrames.push(bg);
  }
  const jitRes = trackRegionSequence({
    framesRgb: jitterFrames,
    frameWidth: fw,
    frameHeight: fh,
    referenceRgba: emb,
    refWidth: ew,
    refHeight: eh,
    initialBox: { cx: 300, cy: 180, width: bw, height: bh, rotationDeg: 0 },
  });
  assert.equal(jitRes.trackedFrames, jitterOffsets.length);
  let interiorMaxDev = 0;
  for (let i = 2; i <= jitterOffsets.length - 3; i++) {
    interiorMaxDev = Math.max(interiorMaxDev, Math.abs(jitRes.frames[i]!.cx - 300));
  }
  assert.ok(interiorMaxDev < 0.7, `静态中间帧抑抖被破坏，最大偏移=${interiorMaxDev.toFixed(2)}px`);
  assert.ok(Math.abs(jitRes.frames[0]!.cx - 300) < 1.2, "锚点首帧不得大幅偏离");
});

test("B2-2：高速平移不失锁、高速穿遮挡稳定重捕，以及双生/遮挡期相似干扰防悬空与防劫持", () => {
  const fw = 640, fh = 360, ew = 64, eh = 64, bw = 48, bh = 48;
  const emb = makeEmblemRgba(ew, eh);

  // 1) 高速平移 v=42px/frame（48x48 小目标）：全程 12/12 稳定跟踪且首尾零滞后
  const fastFrames: Uint8Array[] = [];
  const fastGt: number[] = [];
  for (let i = 0; i < 12; i++) {
    const cx = 60 + i * 42;
    fastGt.push(cx);
    const bg = makeBgRgb(fw, fh, i);
    stampEmblem(bg, fw, fh, emb, ew, eh, cx, 180, bw, bh);
    fastFrames.push(bg);
  }
  const fastRes = trackRegionSequence({
    framesRgb: fastFrames,
    frameWidth: fw,
    frameHeight: fh,
    referenceRgba: emb,
    refWidth: ew,
    refHeight: eh,
    initialBox: { cx: 60, cy: 180, width: bw, height: bh, rotationDeg: 0 },
  });
  assert.equal(fastRes.trackedFrames, 12);
  for (let i = 0; i < 12; i++) {
    assert.ok(Math.abs(fastRes.frames[i]!.cx - fastGt[i]!) < 1.5, `高速帧 ${i} 误差过大`);
  }

  // 2) 高速穿遮挡 v=36px/frame + 4 帧完全遮挡（frames 4..7，跨度 180px）：遮挡期保守保留原画、移开后精准重捕
  const fastOccFrames: Uint8Array[] = [];
  const fastOccGt: number[] = [];
  for (let i = 0; i < 14; i++) {
    const cx = 50 + i * 36;
    fastOccGt.push(cx);
    const bg = makeBgRgb(fw, fh, i);
    if (i < 4 || i > 7) stampEmblem(bg, fw, fh, emb, ew, eh, cx, 180, bw, bh);
    fastOccFrames.push(bg);
  }
  const fastOccRes = trackRegionSequence({
    framesRgb: fastOccFrames,
    frameWidth: fw,
    frameHeight: fh,
    referenceRgba: emb,
    refWidth: ew,
    refHeight: eh,
    initialBox: { cx: 50, cy: 180, width: bw, height: bh, rotationDeg: 0 },
  });
  assert.equal(fastOccRes.trackedFrames, 10, `高速穿遮挡后应完整重捕 10/14 帧，实际 ${fastOccRes.trackedFrames}`);
  for (let i = 4; i <= 7; i++) assert.equal(fastOccRes.frames[i]!.weight, 0);
  for (let i = 8; i < 14; i++) {
    assert.equal(fastOccRes.frames[i]!.status, "tracked");
    assert.ok(Math.abs(fastOccRes.frames[i]!.cx - fastOccGt[i]!) < 2.0, `重捕帧 ${i} 未对准`);
  }

  // 3) 相似干扰物原始响应高于主目标（frames 6..13）：全部 8 帧必须判 ambiguous、weight=0，绝不绕过歧义门禁
  const ambFrames: Uint8Array[] = [];
  for (let i = 0; i < 20; i++) {
    const cx = 180 + i * 2;
    const bg = makeBgRgb(fw, fh, i);
    stampEmblem(bg, fw, fh, emb, ew, eh, cx, 180, bw, bh, i >= 6 && i <= 13 ? 0.90 : 1.0);
    if (i >= 6 && i <= 13) {
      drawSolidRect(bg, fw, fh, cx - 8, 178, 10, 6, [90, 90, 90]);
      stampEmblem(bg, fw, fh, emb, ew, eh, cx + 58, 180, bw, bh, 1.0);
    }
    ambFrames.push(bg);
  }
  const ambRes = trackRegionSequence({
    framesRgb: ambFrames,
    frameWidth: fw,
    frameHeight: fh,
    referenceRgba: emb,
    refWidth: ew,
    refHeight: eh,
    initialBox: { cx: 180, cy: 180, width: bw, height: bh, rotationDeg: 0 },
  });
  for (let i = 6; i <= 13; i++) {
    assert.equal(ambRes.frames[i]!.status, "ambiguous", `双生干扰帧 ${i} 必须标为 ambiguous`);
    assert.equal(ambRes.frames[i]!.weight, 0, `双生干扰帧 ${i} 必须抑制贴片`);
    assert.ok(ambRes.frames[i]!.peakMargin < 0.055, `双生干扰帧 ${i} 歧义分差不应漏检`);
  }

  // 4) 遮挡瞬间邻近相似干扰物（frames 5..10）：禁止瞬移劫持到干扰物或悬空跨帧，遮挡结束后准确重捕原目标
  const hijackFrames: Uint8Array[] = [];
  for (let i = 0; i < 14; i++) {
    const cx = 180 + i * 4;
    const bg = makeBgRgb(fw, fh, i);
    if (i < 5 || i > 10) stampEmblem(bg, fw, fh, emb, ew, eh, cx, 180, bw, bh);
    if (i >= 5 && i <= 10) stampEmblem(bg, fw, fh, emb, ew, eh, cx + 58, 180, bw, bh);
    hijackFrames.push(bg);
  }
  const hijackRes = trackRegionSequence({
    framesRgb: hijackFrames,
    frameWidth: fw,
    frameHeight: fh,
    referenceRgba: emb,
    refWidth: ew,
    refHeight: eh,
    initialBox: { cx: 180, cy: 180, width: bw, height: bh, rotationDeg: 0 },
  });
  for (let i = 5; i <= 10; i++) {
    assert.equal(hijackRes.frames[i]!.weight, 0, `遮挡期邻近干扰帧 ${i} 不得劫持悬空`);
    assert.notEqual(hijackRes.frames[i]!.status, "tracked");
  }
  assert.ok(Math.abs(hijackRes.frames[4]!.cx - 196) < 1.5, "遮挡前末帧不得向干扰物漂移");
  assert.equal(hijackRes.frames[11]!.status, "tracked");
  assert.ok(Math.abs(hijackRes.frames[11]!.cx - 224) < 1.5, "遮挡结束后应准确重捕原目标");
});

test("B2-3：summarizePartialTrackLoss、LocalRenderPort 部分失锁告警保留原画与真实 FFmpeg9 -fps_mode passthrough 兼容", async t => {
  // 1) summarizePartialTrackLoss 阈值与范围格式核验
  const makeState = (timelineFrame: number, status: TrackedFrameState["status"]): TrackedFrameState => ({
    frameOffset: timelineFrame,
    timelineFrame,
    cx: 100, cy: 100, width: 48, height: 48, rotationDeg: 0,
    status, confidence: status === "tracked" ? 0.9 : 0.2,
    refSimilarity: 0.8, anchorSimilarity: 0.8, peakMargin: 0.5, cellCoverage: 0.9,
    weight: status === "tracked" ? 1 : 0, videoMeanY: 120,
  });
  const cleanResult: RegionTrackResult = {
    frames: Array.from({ length: 48 }, (_, i) => makeState(i, "tracked")),
    initialRefSimilarity: 0.9, trackedFrames: 48, occludedFrames: 0, ambiguousFrames: 0, lowConfidenceFrames: 0, meanTrackedConfidence: 0.9,
  };
  assert.equal(summarizePartialTrackLoss(cleanResult, 24, 1).substantial, false);
  assert.equal(summarizePartialTrackLoss(cleanResult, 24, 1).warning, null);

  const partialResult: RegionTrackResult = {
    frames: Array.from({ length: 48 }, (_, i) => makeState(i, i >= 12 && i <= 21 ? "occluded" : "tracked")),
    initialRefSimilarity: 0.9, trackedFrames: 38, occludedFrames: 10, ambiguousFrames: 0, lowConfidenceFrames: 0, meanTrackedConfidence: 0.9,
  };
  const partialSummary = summarizePartialTrackLoss(partialResult, 24, 1);
  assert.equal(partialSummary.substantial, true);
  assert.equal(partialSummary.untrackedFrames, 10);
  assert.equal(partialSummary.ranges.length, 1);
  assert.equal(partialSummary.ranges[0]!.startFrame, 12);
  assert.equal(partialSummary.ranges[0]!.endFrame, 22);
  assert.match(partialSummary.warning ?? "", /画面贴片 #1.*10\/48.*0\.50s–0\.92s.*遮挡 10 帧.*保守保留原画面/);

  // 2) LocalRenderPort 端到端：2s 匀速移动视频在中段（frames 16..27 = 0.67s..1.17s）被遮挡
  //    验证：失锁段保留原画不悬空 + 既有 trackedWarnings / finishing_qc 回执披露失锁范围 + FFmpeg9 passthrough 兼容
  const dir = await mkdtemp(path.join(tmpdir(), "frame-b2-partial-loss-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const frameW = 640, frameH = 360, fps = 24, totalFrames = 48;
  const embW = 120, embH = 96;
  const emb = makeEmblemRgba(embW, embH);
  const refFile = path.join(dir, "ref.png");
  await writeFile(refFile, encodeRgbaPng(embW, embH, emb));

  const boxW = 96, boxH = 76;
  const cxAt = (i: number) => 110 + i * 8.5;
  const rawFrames = Buffer.alloc(totalFrames * frameW * frameH * 3);
  for (let i = 0; i < totalFrames; i++) {
    const bg = makeBgRgb(frameW, frameH, i);
    const cx = cxAt(i);
    stampEmblem(bg, frameW, frameH, emb, embW, embH, cx, 180, boxW, boxH, 0.95);
    if (i >= 16 && i <= 27) {
      // 明亮纯青色前景遮挡块：若误贴红点会立刻在像素检查中暴露
      drawSolidRect(bg, frameW, frameH, cx - boxW / 2 - 4, 180 - boxH / 2 - 4, boxW + 8, boxH + 8, [30, 195, 210]);
    }
    Buffer.from(bg.buffer, bg.byteOffset, bg.byteLength).copy(rawFrames, i * frameW * frameH * 3);
  }
  const rawPath = path.join(dir, "src.rgb");
  const vidPath = path.join(dir, "moving-occ.mp4");
  await writeFile(rawPath, rawFrames);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${frameW}x${frameH}`, "-r", String(fps), "-i", rawPath,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    vidPath,
  ]);

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "b2-owner";
  const now = "2026-12-21T07:30:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "cmd-b2", title: "B2 partial loss" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conversationId) as {
    requestId: string;
    messageId: string;
  };

  const seed = async (id: string, file: string, mimeType: "video/mp4" | "image/png", durationMs: number | null): Promise<RevisionRef> => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    const kind = mimeType.startsWith("video/") ? "video" : "image";
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, ownerId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const rev = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs } as MediaContent },
      null,
      "user_upload",
    );
    return { artifactId: id, revisionId: rev.id };
  };

  const vidRev = await seed("b2-vid", vidPath, "video/mp4", 2000);
  const refRev = await seed("b2-ref", refFile, "image/png", null);

  const intent: ToolRenderProject = directEdit(db, scope, {
    action: "direct",
    workId,
    clips: [{ source: vidRev, startMs: 0, endMs: 2000 }],
    visualPatches: [{
      kind: "image_patch",
      source: refRev,
      trackRegion: true,
      feather: 0.12,
      startMs: 0,
      endMs: 2000,
      keyframes: [{
        timeMs: 0,
        x: (cxAt(0) - boxW / 2) / frameW,
        y: (180 - boxH / 2) / frameH,
        width: boxW / frameW,
        height: boxH / frameH,
      }],
    }],
  });

  const probes = await probeRenderInputs(db, production.blobs, scope, intent);
  const receipt = production.admitLocalRender(ownerId, conversationId, request, intent, probes);
  let latest = service.getRun(ownerId, receipt.run.id);
  for (let i = 0; i < 40 && latest.state !== "succeeded" && latest.state !== "failed"; i++) {
    await runtime.worker!.pollOnce();
    latest = service.getRun(ownerId, receipt.run.id);
  }
  assert.equal(latest.state, "succeeded", `部分遮挡跟踪渲染失败: ${latest.issue?.message}`);

  const opRow = db.prepare("SELECT id, output_blob_id FROM production_operations WHERE run_id = ? LIMIT 1").get(receipt.run.id) as {
    id: string;
    output_blob_id: string;
  };
  const attRow = db.prepare("SELECT id FROM production_attempts WHERE run_id = ? AND operation_id = ? ORDER BY ordinal DESC LIMIT 1")
    .get(receipt.run.id, opRow.id) as { id: string };
  const output = attemptOutput(db, attRow.id);
  const qc = parseFinishingQcReceipt(output?.detail);
  assert.equal(qc?.ok, true);

  // 核实既有观测与 finishing_qc 回执均披露实质部分失锁范围
  const obsRow = db.prepare(
    "SELECT o.observation_json FROM ledger_observations o JOIN production_attempts a ON a.id = o.attempt_id WHERE a.run_id = ? ORDER BY o.id DESC LIMIT 1",
  ).get(receipt.run.id) as { observation_json: string };
  const obs = JSON.parse(obsRow.observation_json) as { message?: string };
  assert.match(obs.message ?? "", /画面贴片 #1 存在部分区间局部跟踪失锁.*0\.67s–1\.17s.*保守保留原画面/);
  assert.ok(
    qc?.warnings.some(w => /部分区间局部跟踪失锁/.test(w) && /保守保留原画面/.test(w)),
    "finishing_qc 回执 warnings 必须持久化部分失锁范围告警",
  );

  // 核实遮挡帧（frame 22）原画遮挡块（青色）未被贴片红点覆盖
  const outPath = production.blobs.filePath(production.blobs.get(ownerId, opRow.output_blob_id).digest);
  const { stdout: frame22 } = await runExec("ffmpeg", [
    "-v", "error", "-i", outPath,
    "-vf", `select='eq(n,22)',scale=${frameW}:${frameH}`,
    "-fps_mode", "passthrough", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
  const occDotX = Math.round(cxAt(22) + 0.2 * boxW);
  const occDotY = Math.round(180 + 0.06 * boxH);
  const occIdx = (occDotY * frameW + occDotX) * 3;
  assert.ok(
    frame22[occIdx]! < 80 && frame22[occIdx + 1]! > 150 && frame22[occIdx + 2]! > 160,
    `遮挡帧 22 原画青色遮挡块被错误覆盖: RGB=(${frame22[occIdx]},${frame22[occIdx + 1]},${frame22[occIdx + 2]})`,
  );

  // 3) 若宿主存在 brew FFmpeg 9，直接用真实 FFmpeg 9 执行 prepareTrackedImagePatchOverlay 验证 -fps_mode passthrough 兼容
  const ff9Path = existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
  const ff9Dir = path.join(dir, "ff9-overlay");
  await mkdir(ff9Dir, { recursive: true });
  const preparedFf9 = await prepareTrackedImagePatchOverlay({
    ffmpegPath: ff9Path,
    videoInputArgs: ["-threads", "1", "-i", vidPath],
    videoFilterComplex: `[0:v]settb=1/${fps},setpts=N,trim=start_frame=0:end_frame=${totalFrames},setpts=PTS-STARTPTS[track_src]`,
    frameWidth: frameW,
    frameHeight: frameH,
    fps,
    startFrame: 0,
    activeFrames: totalFrames,
    anchorFrameOffset: 0,
    referenceImagePath: refFile,
    referenceImageWidth: embW,
    referenceImageHeight: embH,
    initialBox: { cx: cxAt(0), cy: 180, width: boxW, height: boxH, rotationDeg: 0 },
    feather: 0.12,
    opacity: 1,
    attemptDir: ff9Dir,
    patchIndex: 0,
  });
  assert.ok(preparedFf9.overlayFile, `${ff9Path} 应通过 -fps_mode passthrough 成功生成跟踪叠层`);
  assert.ok(preparedFf9.trackResult.occludedFrames >= 10);
  assert.ok(preparedFf9.trackResult.trackedFrames >= 30);
});
