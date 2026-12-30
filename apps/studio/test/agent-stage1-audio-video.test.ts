import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import {
  projectLatestWorkCut,
  readWorkConfirmations,
} from "../src/server/agent/director/work-assets-projection.js";
import { inspectFinalCut, parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { musicFilters, validateMusicTiming } from "../src/server/agent/music-timeline.js";
import { defaultSkillsRoot } from "../src/server/agent/offline.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { prepareRenderProjectArguments } from "../src/server/agent/render-project-args.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { MediaContent, RevisionRef, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);

/** 生成纯内存无损 RGB PNG（免启动 35 次外部子进程，毫秒级造出 35 张不同色卡 PNG）。 */
function buildSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  const singleRow = Buffer.alloc(rowLen);
  singleRow[0] = 0; // filter None
  for (let x = 0; x < width; x++) {
    const off = 1 + x * 3;
    singleRow[off] = rgb[0];
    singleRow[off + 1] = rgb[1];
    singleRow[off + 2] = rgb[2];
  }
  for (let y = 0; y < height; y++) {
    singleRow.copy(raw, y * rowLen);
  }
  const idat = deflateSync(raw, { level: 1 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 生成 48kHz 立体声 16-bit PCM WAV（富含多泛音与左右声道去相关宽频细节，使高码率 AAC/无损 ALAC 真实体现码率差异）。 */
function buildRichStereoWav(durationMs: number, sampleRate = 48_000): Buffer {
  const totalSamples = Math.round((durationMs / 1000) * sampleRate);
  const dataBytes = totalSamples * 2 * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  // 确定性伪随机宽频瞬态 + 和弦泛音（无削波，峰值 ~0.72）
  let seedL = 0x12345678;
  let seedR = 0x9abcdef1;
  const nextRand = (s: number) => {
    let x = s | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  };
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    seedL = nextRand(seedL);
    seedR = nextRand(seedR);
    const noiseL = ((seedL / 0xffffffff) * 2 - 1) * 0.22;
    const noiseR = ((seedR / 0xffffffff) * 2 - 1) * 0.22;
    const env = 0.75 + 0.25 * Math.sin(2 * Math.PI * 3.5 * t);
    const tonalL = (
      0.24 * Math.sin(2 * Math.PI * 220 * t)
      + 0.16 * Math.sin(2 * Math.PI * 554.37 * t)
      + 0.11 * Math.sin(2 * Math.PI * 1318.5 * t)
      + 0.08 * Math.sin(2 * Math.PI * 3520 * t)
    ) * env;
    const tonalR = (
      0.24 * Math.sin(2 * Math.PI * 329.63 * t)
      + 0.16 * Math.sin(2 * Math.PI * 659.25 * t)
      + 0.11 * Math.sin(2 * Math.PI * 1760 * t)
      + 0.08 * Math.sin(2 * Math.PI * 4186 * t)
    ) * env;
    const l = Math.max(-0.92, Math.min(0.92, tonalL + noiseL));
    const r = Math.max(-0.92, Math.min(0.92, tonalR + noiseR));
    const off = 44 + i * 4;
    buf.writeInt16LE(Math.round(l * 32767), off);
    buf.writeInt16LE(Math.round(r * 32767), off + 2);
  }
  return buf;
}

async function setupHarness(t: TestContext, prefix: string) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-29T08:00:00.000Z";
  const conversationId = service.createConversation(ownerId, {
    commandId: `conv-${prefix}`,
    title: "Stage 1 音画视频化测试",
  }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db
    .prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?")
    .get(conversationId) as { requestId: string; messageId: string };

  const seedMedia = async (
    id: string,
    file: string,
    mimeType: "video/mp4" | "audio/wav" | "image/png",
    durationMs: number | null,
    extra: Partial<MediaContent> = {},
  ): Promise<RevisionRef & { blobId: string; digest: string }> => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("audio/") ? "audio" : "image";
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, ownerId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs, ...extra } },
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

  return { dir, runtime, service, db, production, ownerId, conversationId, scope, workId, now, seedMedia, executeRender };
}

test("① 35 张图片 + 1 条音乐共 36 槽 mixed_concat 真实渲染产出 1080×1440 (3:4) MP4 并完整投影 35 镜", async (t) => {
  const h = await setupHarness(t, "stage1-36slot-");
  const imageRefs: Array<RevisionRef & { blobId: string; digest: string }> = [];
  for (let i = 0; i < 35; i++) {
    const imgPath = path.join(h.dir, `card-${i + 1}.png`);
    await writeFile(imgPath, buildSolidPng(360, 480, [(i * 37) % 240 + 10, (i * 73) % 220 + 20, (i * 53) % 230 + 15]));
    imageRefs.push(await h.seedMedia(`img_${i + 1}`, imgPath, "image/png", null));
  }
  const musicDurationMs = 8_000;
  const musicPath = path.join(h.dir, "bgm.wav");
  await writeFile(musicPath, buildRichStereoWav(musicDurationMs));
  const musicRef = await h.seedMedia("music_bgm", musicPath, "audio/wav", musicDurationMs);

  // 每张图 200ms @ 30fps（6 帧），35 张共 7000ms（210 帧），加 1 路配乐共 36 个输入槽位（0..35）
  const rawArgs = {
    workId: h.workId,
    title: "35图杂志卡片配乐动态图集",
    operations: [
      {
        inputs: [
          ...imageRefs.map(r => ({
            kind: "artifact_revision" as const,
            artifactId: r.artifactId,
            revisionId: r.revisionId,
            digest: r.digest,
          })),
          {
            kind: "artifact_revision" as const,
            artifactId: musicRef.artifactId,
            revisionId: musicRef.revisionId,
            digest: musicRef.digest,
          },
        ],
        parameters: {
          assembly: "mixed_concat" as const,
          width: 1080,
          height: 1440,
          fps: 30 as const,
          fitMode: "contain_pad" as const,
          segments: imageRefs.map((_, idx) => ({
            kind: "image" as const,
            inputSlot: idx,
            durationMs: 200,
            kenBurns: idx % 2 === 0 ? ("none" as const) : ("zoom_in" as const),
          })),
          music: {
            inputSlot: 35,
            sourceStartMs: 0,
            sourceDurationMs: 7_000,
            timelineStartMs: 0,
            playDurationMs: 7_000,
            repeat: false,
            gain: 0.85,
            fadeInMs: 200,
            fadeOutMs: 600,
            duckUnderNarration: false,
          },
          audioMix: {
            audioBitrateKbps: 256 as const,
            audioCodec: "aac" as const,
          },
        },
        target: finalVideoTarget("35图配乐版"),
      },
    ],
  };

  const normalized = prepareRenderProjectArguments(rawArgs) as ToolRenderProject;
  const schemaCheck = validatorFor("ToolRenderProject")(normalized);
  assert.equal(schemaCheck.ok, true, `ToolRenderProject 应接受 36 槽输入与 35 段图片: ${JSON.stringify(schemaCheck)}`);
  const opParams = normalized.operations[0]!.parameters;
  assert.equal(opParams.assembly, "mixed_concat");
  assert.equal(opParams.segmentIds?.length, 35, "prepareRenderProjectArguments 应自动补齐 35 个 segmentIds");

  const rendered = await h.executeRender(normalized);
  assert.equal(rendered.run.state, "succeeded", `36 槽渲染应成功: ${JSON.stringify(rendered.run.issue)}`);
  assert.ok(rendered.filePath);
  assert.equal(rendered.qcReceipt?.ok, true);

  const facts = await probeVideoFile(rendered.filePath);
  assert.equal(facts.mimeType, "video/mp4");
  assert.equal(facts.width, 1080);
  assert.equal(facts.height, 1440);
  assert.equal(facts.h264Preview, true);
  assert.equal(facts.aacPreview, true);
  assert.equal(facts.audioCodec, "aac");
  assert.equal(facts.audioSampleRate, 48_000);
  assert.equal(facts.audioChannels, 2);
  assert.equal(facts.videoDurationMs, 7_000);
  assert.equal(facts.frameCount, 210);

  // 验证 work-assets-projection 不会将 35 段 mixed_concat 截断为 24 段
  const confirmations = readWorkConfirmations(h.db, h.ownerId, h.conversationId, h.workId);
  const projected = projectLatestWorkCut(h.db, h.ownerId, h.conversationId, h.workId, confirmations);
  assert.equal(projected.latestEditableVersion?.segments.length, 35);
});

test("② audioBitrateKbps: 320 产出高码率 AAC 音轨（实测码率显著高于 128kbps）", async (t) => {
  const h = await setupHarness(t, "stage1-aac320-");
  const coverPath = path.join(h.dir, "cover.png");
  await writeFile(coverPath, buildSolidPng(540, 720, [36, 48, 72]));
  const coverRef = await h.seedMedia("cover_1", coverPath, "image/png", null);

  const musicPath = path.join(h.dir, "rich-song.wav");
  await writeFile(musicPath, buildRichStereoWav(4_000));
  const musicRef = await h.seedMedia("song_320", musicPath, "audio/wav", 4_000);

  const intent = prepareRenderProjectArguments({
    workId: h.workId,
    title: "320k 高码率音乐卡片",
    operations: [
      {
        inputs: [
          { kind: "artifact_revision", artifactId: coverRef.artifactId, revisionId: coverRef.revisionId, digest: coverRef.digest },
          { kind: "artifact_revision", artifactId: musicRef.artifactId, revisionId: musicRef.revisionId, digest: musicRef.digest },
        ],
        parameters: {
          assembly: "mixed_concat",
          width: 1080,
          height: 1440,
          fps: 24,
          fitMode: "contain_pad",
          segments: [{ kind: "image", inputSlot: 0, durationMs: 4_000, kenBurns: "none" }],
          music: {
            inputSlot: 1,
            sourceStartMs: 0,
            sourceDurationMs: 4_000,
            timelineStartMs: 0,
            playDurationMs: 4_000,
            repeat: false,
            gain: 0.9,
            fadeInMs: 0,
            fadeOutMs: 0,
            duckUnderNarration: false,
          },
          audioMix: {
            audioBitrateKbps: 320,
            audioCodec: "aac",
          },
        },
        target: finalVideoTarget("320k AAC 版"),
      },
    ],
  }) as ToolRenderProject;

  const rendered = await h.executeRender(intent);
  assert.equal(rendered.run.state, "succeeded", JSON.stringify(rendered.run.issue));
  assert.ok(rendered.filePath);

  const facts = await probeVideoFile(rendered.filePath);
  assert.equal(facts.audioCodec, "aac");
  assert.equal(facts.aacPreview, true);
  assert.equal(facts.audioSampleRate, 48_000);
  assert.equal(facts.audioChannels, 2);
  assert.ok(
    typeof facts.audioBitRate === "number" && facts.audioBitRate > 200_000,
    `320k AAC 实测码率应显著高于 128kbps（实测 ${facts.audioBitRate ?? "未知"} bps）`,
  );
});

test("③ audioCodec: 'alac' 产出 48kHz 无损 ALAC MP4 并通过 finishing-qc；未显式请求 alac 时仍被 CODEC_MOBILE_INCOMPATIBLE 严格阻断", async (t) => {
  const h = await setupHarness(t, "stage1-alac-");
  const coverPath = path.join(h.dir, "album.png");
  await writeFile(coverPath, buildSolidPng(640, 640, [80, 32, 96]));
  const coverRef = await h.seedMedia("album_cover", coverPath, "image/png", null);

  const musicPath = path.join(h.dir, "master.wav");
  await writeFile(musicPath, buildRichStereoWav(3_000));
  const musicRef = await h.seedMedia("master_wav", musicPath, "audio/wav", 3_000);

  const alacIntent = prepareRenderProjectArguments({
    workId: h.workId,
    title: "B站 Hi-Res 无损音乐投稿",
    operations: [
      {
        inputs: [
          { kind: "artifact_revision", artifactId: coverRef.artifactId, revisionId: coverRef.revisionId, digest: coverRef.digest },
          { kind: "artifact_revision", artifactId: musicRef.artifactId, revisionId: musicRef.revisionId, digest: musicRef.digest },
        ],
        parameters: {
          assembly: "mixed_concat",
          width: 1920,
          height: 1080,
          fps: 24,
          fitMode: "blur_backdrop",
          segments: [{ kind: "image", inputSlot: 0, durationMs: 3_000, kenBurns: "none" }],
          music: {
            inputSlot: 1,
            sourceStartMs: 0,
            sourceDurationMs: 3_000,
            timelineStartMs: 0,
            playDurationMs: 3_000,
            repeat: false,
            gain: 0.9,
            fadeInMs: 100,
            fadeOutMs: 200,
            duckUnderNarration: false,
          },
          audioMix: {
            targetLufs: -14,
            audioCodec: "alac",
          },
        },
        target: finalVideoTarget("ALAC Hi-Res 版"),
      },
    ],
  }) as ToolRenderProject;

  const rendered = await h.executeRender(alacIntent);
  assert.equal(rendered.run.state, "succeeded", `显式请求 alac 应通过终剪质检: ${JSON.stringify(rendered.run.issue)}`);
  assert.ok(rendered.filePath);
  assert.equal(rendered.qcReceipt?.ok, true);
  assert.equal(rendered.qcReceipt?.blockingCodes.length, 0);
  assert.ok(
    rendered.qcReceipt?.warningCodes.includes("LOSSLESS_ALAC_AUDIO"),
    `终剪回执应附带非阻断 LOSSLESS_ALAC_AUDIO 提示: ${JSON.stringify(rendered.qcReceipt)}`,
  );

  const facts = await probeVideoFile(rendered.filePath);
  assert.equal(facts.mimeType, "video/mp4");
  assert.equal(facts.h264Preview, true);
  assert.equal(facts.audioCodec, "alac");
  assert.equal(facts.aacPreview, false, "aacPreview 原有语义必须保持不变（ALAC 非通用移动 AAC）");
  assert.equal(facts.audioSampleRate, 48_000);
  assert.equal(facts.audioChannels, 2);

  // 红队关键核验：同一个内嵌 ALAC 音轨的 MP4，在未显式声明 allowedAudioCodecs: ["alac"] 时必须被 CODEC_MOBILE_INCOMPATIBLE 严格阻断！
  const defaultQc = await inspectFinalCut(rendered.filePath, {
    width: 1920,
    height: 1080,
    fps: 24,
    expectedDurationMs: 3_000,
    exactCutClock: true,
    expectAudio: true,
  });
  assert.equal(defaultQc.ok, false, "默认未请求 alac 的终剪检查必须阻断非 AAC 音轨");
  assert.ok(
    defaultQc.blockingIssues.some(issue => issue.code === "CODEC_MOBILE_INCOMPATIBLE"),
    `默认 QC 应报 CODEC_MOBILE_INCOMPATIBLE: ${JSON.stringify(defaultQc.blockingIssues)}`,
  );

  // 补充互斥核验：原片含 AAC 音轨且开 copy_if_compatible 时，若显式指定 audioCodec: "alac" 不得静默直拷 AAC，必须重编码为 ALAC 并披露回退
  const srcAacVideo = path.join(h.dir, "src-aac.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=#203040:s=1280x720:r=24:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart", srcAacVideo,
  ]);
  const videoRef = await h.seedMedia("src_aac_clip", srcAacVideo, "video/mp4", 2_000);
  const copyVsAlac = prepareRenderProjectArguments({
    workId: h.workId,
    title: "copy_if_compatible 与 alac 互斥回退",
    operations: [
      {
        inputs: [
          { kind: "artifact_revision", artifactId: videoRef.artifactId, revisionId: videoRef.revisionId, digest: videoRef.digest },
        ],
        parameters: {
          assembly: "mixed_concat",
          width: 1280,
          height: 720,
          fps: 24,
          fitMode: "contain_pad",
          audioProtection: "copy_if_compatible",
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2_000, originalGain: 1 }],
          audioMix: { audioCodec: "alac" },
        },
        target: finalVideoTarget("ALAC 优先于直拷"),
      },
    ],
  }) as ToolRenderProject;
  const copyAlacRes = await h.executeRender(copyVsAlac);
  assert.equal(copyAlacRes.run.state, "succeeded");
  assert.equal(copyAlacRes.qcReceipt?.audioMode, "reencoded_fallback");
  assert.ok(copyAlacRes.qcReceipt?.warningCodes.includes("AUDIO_STREAM_COPY_FALLBACK"));
  assert.equal((await probeVideoFile(copyAlacRes.filePath!)).audioCodec, "alac");
});

test("④ render-project-args、music-timeline 与 pi-tools 正确放行 playDurationMs: 1_800_000（30 分钟）与 36 槽/音频新参数", async (t) => {
  const h = await setupHarness(t, "stage1-args-");
  const inputs = Array.from({ length: 36 }, (_, idx) => ({
    kind: "artifact_revision" as const,
    artifactId: `art_${idx}`,
    revisionId: `rev_${idx}`,
    digest: "a".repeat(64),
  }));
  const segments = Array.from({ length: 35 }, (_, idx) => ({
    kind: "image" as const,
    inputSlot: idx,
    durationMs: idx === 34 ? 120_000 : 49_411, // 合计 34*49411 + 120000 = 1_799_974 <= 1_800_000
  }));
  segments[34]!.durationMs = 1_800_000 - 34 * 49_411;

  const prepared = prepareRenderProjectArguments({
    workId: h.workId,
    title: "30 分钟播客长图集视频",
    operations: [
      {
        inputs,
        parameters: {
          assembly: "mixed_concat",
          width: 1920,
          height: 1080,
          fps: 24,
          fitMode: "contain_pad",
          segments,
          music: {
            inputSlot: 35,
            sourceStartMs: 0,
            sourceDurationMs: 1_800_000,
            timelineStartMs: 0,
            playDurationMs: 1_800_000,
            repeat: false,
            gain: 1,
            fadeInMs: 500,
            fadeOutMs: 1500,
            duckUnderNarration: false,
          },
          audioMix: {
            targetLufs: -16,
            audioBitrateKbps: 320,
            audioCodec: "alac",
          },
        },
        target: finalVideoTarget("30分钟完整版"),
      },
    ],
  }) as ToolRenderProject;

  const valid = validatorFor("ToolRenderProject")(prepared);
  assert.equal(valid.ok, true, `ToolRenderProject Schema 校验应通过: ${JSON.stringify(valid)}`);
  const params = prepared.operations[0]!.parameters;
  assert.equal(params.assembly, "mixed_concat");
  assert.equal(params.segmentIds?.length, 35);
  assert.equal(params.music?.playDurationMs, 1_800_000);
  assert.equal(params.audioMix?.audioBitrateKbps, 320);
  assert.equal(params.audioMix?.audioCodec, "alac");

  // 连续非循环 30 分钟配乐放行，超出 30 分钟拒绝，含 windows 跨时轴定位仍守 20 分钟安全上限
  assert.doesNotThrow(() => validateMusicTiming(params.music!, 1_800_000));
  const filterChain = musicFilters(params.music!, 35, 1800);
  assert.ok(filterChain.length >= 1 && filterChain[0]!.includes("duration=1800"));
  assert.throws(
    () => validateMusicTiming({ ...params.music!, sourceDurationMs: 1_800_001, playDurationMs: 1_800_001 }, 1_800_001),
    /30 分钟/,
  );

  // 验证 Pi 工具层 render_project 与 plan_mixed_cut 参数 Schema 均已同步 36 槽及新音频字段
  const bizTools = new BusinessTools(
    h.db,
    () => h.now,
    () => ({}),
    undefined,
    h.production.blobs,
    undefined,
    h.production,
  );
  const defs = buildAgentTools({ current: null }, bizTools);
  const renderTool = defs.find(d => d.name === "render_project");
  const planTool = defs.find(d => d.name === "plan_mixed_cut");
  assert.ok(renderTool && planTool, "应注册 render_project 与 plan_mixed_cut");
  const renderSchemaJson = JSON.stringify(renderTool.parameters);
  const planSchemaJson = JSON.stringify(planTool.parameters);
  assert.match(renderSchemaJson, /"audioBitrateKbps"/);
  assert.match(renderSchemaJson, /"alac"/);
  assert.match(renderSchemaJson, /"maxItems":36/);
  assert.match(planSchemaJson, /"audioBitrateKbps"/);
  assert.match(planSchemaJson, /"alac"/);
  assert.match(planSchemaJson, /"maxItems":36/);
  assert.match(planSchemaJson, /"maximum":35/);
});

test("⑤ 内置音画视频化创作技能（slideshow-bgm-video / music-lyric-video）可被发现机制正常加载且 frontmatter 合规", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage1-skills-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const packages = new SkillPackages(path.join(dir, "settings"), defaultSkillsRoot);
  await packages.initialize();
  const view = await packages.refresh();

  for (const expectedId of ["slideshow-bgm-video", "music-lyric-video"] as const) {
    const summary = view.skills.find(s => s.id === expectedId);
    assert.ok(summary, `SkillPackages.refresh() 应发现内置技能 ${expectedId}`);
    assert.equal(summary.name, expectedId);
    assert.ok(summary.description.length >= 20 && summary.description.length <= 300, `${expectedId} description 长度应合规`);

    const pkg = view.packages.find(p => p.origin === "builtin" && p.skillIds.includes(expectedId));
    assert.ok(pkg, `应存在 ${expectedId} 对应的 builtin package 记录`);
    assert.equal(pkg.status, "ready", `${expectedId} 状态应为 ready，实际: ${JSON.stringify(pkg)}`);
    assert.deepEqual(pkg.diagnostics, [], `${expectedId} 不应存在 frontmatter 或依赖诊断告警`);

    const loaded = packages.resources().skills.find(s => s.name === expectedId);
    assert.ok(loaded && loaded.filePath.endsWith(path.join(expectedId, "SKILL.md")));
  }
});
