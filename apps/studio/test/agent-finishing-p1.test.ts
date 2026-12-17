import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import {
  buildRetimedSourceFilter,
  buildVisualPatchOverlayFilters,
  sliceTimeAnchors,
  validateTimeAnchors,
  validateVisualPatches,
} from "../src/server/agent/finishing-transforms.js";
import { LocalRenderPort, resolveLocalRenderThreads } from "../src/server/agent/local-render.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { frozenEdit, remixIntent, remixIntentWithSlots } from "../src/server/agent/remix.js";
import { renderSlotRole } from "../src/server/agent/render-inputs.js";
import {
  directEdit,
  patchEdit,
  patchSourceRevisionIds,
  recutEdit,
} from "../src/server/agent/source-edit.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import type { MediaContent, RevisionRef, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

/** 采样成片指定秒数、指定像素矩形的均值 RGB（默认整帧均值）。 */
async function sampleRectRgbAt(
  file: string,
  seconds: number,
  rect?: { x: number; y: number; w: number; h: number },
): Promise<[number, number, number]> {
  const vf = rect ? `crop=${rect.w}:${rect.h}:${rect.x}:${rect.y},scale=1:1` : "scale=1:1";
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", seconds.toFixed(3), "-i", file, "-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { encoding: "buffer" },
  );
  assert.equal(stdout.length, 3, `在 ${seconds}s 未抽到像素`);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

/** 计算指定矩形区域的亮度标准差，用于验证柔化遮罩对锐利边缘产生真实模糊且不溢出区间。 */
async function sampleRectLumaStdAt(
  file: string,
  seconds: number,
  rect: { x: number; y: number; w: number; h: number },
): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", seconds.toFixed(3), "-i", file, "-frames:v", "1", "-vf", `crop=${rect.w}:${rect.h}:${rect.x}:${rect.y}`, "-f", "rawvideo", "-pix_fmt", "gray", "-"],
    { encoding: "buffer" },
  );
  assert.equal(stdout.length, rect.w * rect.h);
  let mean = 0;
  for (let i = 0; i < stdout.length; i++) mean += stdout[i]!;
  mean /= stdout.length;
  let variance = 0;
  for (let i = 0; i < stdout.length; i++) {
    const d = stdout[i]! - mean;
    variance += d * d;
  }
  return Math.sqrt(variance / stdout.length);
}

/** 过零率估算指定时间段单声道音频主频（Hz），用于确认原声未改频或未被误替换。 */
async function dominantFrequencyAt(file: string, startSec: number, durationSec: number): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", startSec.toFixed(3), "-t", durationSec.toFixed(3), "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
    { encoding: "buffer" },
  );
  let crossings = 0;
  for (let i = 2; i < stdout.length; i += 2) {
    if (stdout.readInt16LE(i - 2) <= 0 && stdout.readInt16LE(i) > 0) crossings += 1;
  }
  return Math.round(crossings / durationSec);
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
  const now = "2026-12-17T03:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: `conv-${prefix}`, title: "P1 通用后期测试" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conversationId) as { requestId: string; messageId: string };

  const seedMedia = async (
    id: string,
    file: string,
    mimeType: "video/mp4" | "video/webm" | "audio/wav" | "image/png",
    durationMs: number | null,
    targetScope = scope,
    extra: Partial<MediaContent> = {},
  ): Promise<RevisionRef & { blobId: string; digest: string }> => {
    const blob = await production.blobs.persistFromFileAsync(targetScope.ownerId, targetScope.conversationId, file, mimeType, durationMs);
    const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("audio/") ? "audio" : "image";
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, targetScope.conversationId, targetScope.ownerId, id, kind, nextSeq(db, "artifacts", targetScope.conversationId), now, now);
    const row = insertRevision(
      db,
      now,
      getArtifactRow(db, targetScope.ownerId, id)!,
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
    for (let i = 0; i < 20; i++) {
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

test("P1-1：分段画面重定时 timeAnchors 经 submitLocal 实测——画面时序按锚点偏移、原声轨不改、精确总帧数且支持重剪与版本恢复", async t => {
  const h = await setupHarness(t, "frame-p1-retime-");

  // 合成 4s 双段变色 + 双频音轨视频：0..2s 红(#e02020)+440Hz，2..4s 蓝(#2040e0)+880Hz。
  const mainFile = path.join(h.dir, "main4s.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#e02020:s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "color=c=#2040e0:s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2",
    "-f", "lavfi", "-i", "sine=f=880:r=48000:d=2",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a][3:a]concat=n=2:v=0:a=1[a]",
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", mainFile,
  ]);
  // 合成 3s 较短替换画面：0..1.5s 绿(#20c040)，1.5..3s 黄(#e0d020)，伴音 1000Hz（验证拉伸 3s->4s 保原声）。
  const shortFile = path.join(h.dir, "short3s.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#20c040:s=640x360:r=24:d=1.5",
    "-f", "lavfi", "-i", "color=c=#e0d020:s=640x360:r=24:d=1.5",
    "-f", "lavfi", "-i", "sine=f=1000:r=48000:d=3",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", shortFile,
  ]);

  const mainVideo = await h.seedMedia("main-video", mainFile, "video/mp4", 4000);
  const shortBroll = await h.seedMedia("short-broll", shortFile, "video/mp4", 3000);

  // 1) directEdit 分段重定时：前 2s 压缩到 1s（2x），后 2s 放慢到 3s（0.67x），总长仍为 4000ms（96 帧）。
  const directIntent = directEdit(h.db, h.scope, {
    action: "direct",
    workId: h.workId,
    clips: [{
      source: { artifactId: mainVideo.artifactId, revisionId: mainVideo.revisionId },
      startMs: 0,
      endMs: 4000,
      timeAnchors: [
        { sourceMs: 0, targetMs: 0 },
        { sourceMs: 2000, targetMs: 1000 },
        { sourceMs: 4000, targetMs: 4000 },
      ],
    }],
  });
  const v1 = await h.executeRender(directIntent);
  assert.equal(v1.run.state, "succeeded", v1.run.issue?.message);
  assert.ok(v1.filePath && v1.revisionId);
  const v1Facts = await probeVideoFile(v1.filePath);
  assert.equal(v1Facts.frameCount, 96, "重定时成片总帧数必须严格锁定 96 帧（4s@24fps）");
  assert.equal(v1.qcReceipt?.frameCount, 96);

  // 画面校验：0.4s 应为红，1.4s 应已提前切入蓝（原 2.0s 的切点移到了 1.0s）。
  const [r04, , b04] = await sampleRectRgbAt(v1.filePath, 0.4);
  const [r14, , b14] = await sampleRectRgbAt(v1.filePath, 1.4);
  assert.ok(r04 > 170 && b04 < 80, `0.4s 应为红色，实得 RGB=(${r04},_,${b04})`);
  assert.ok(b14 > 170 && r14 < 80, `1.4s 应已重定时为蓝色，实得 RGB=(${r14},_,${b14})`);

  // 原声校验：1.2..1.8s 原声仍应为 440Hz（没有随画面提前进入 880Hz），2.4..3.2s 仍为 880Hz。
  const f1 = await dominantFrequencyAt(v1.filePath, 1.2, 0.6);
  const f2 = await dominantFrequencyAt(v1.filePath, 2.4, 0.6);
  assert.ok(Math.abs(f1 - 440) < 35, `1.2–1.8s 原声不得被重定时，期望 ~440Hz，实得 ${f1}Hz`);
  assert.ok(Math.abs(f2 - 880) < 45, `2.4–3.2s 原声应保持 ~880Hz，实得 ${f2}Hz`);

  // 2) patchEdit 用较短的 3s B-roll 拉伸填满 4s（默认保原声），验证 artifact-store 与渲染均放行合理短片拉伸。
  const patchIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    runId: v1.run.id,
    baseRevisionId: v1.revisionId,
    pictureReplacements: [{
      shotIndex: 1,
      source: { artifactId: shortBroll.artifactId, revisionId: shortBroll.revisionId },
      timeAnchors: [
        { sourceMs: 0, targetMs: 0 },
        { sourceMs: 1500, targetMs: 2500 },
        { sourceMs: 3000, targetMs: 4000 },
      ],
    }],
  });
  const v2 = await h.executeRender(patchIntent);
  assert.equal(v2.run.state, "succeeded", v2.run.issue?.message);
  assert.ok(v2.filePath && v2.revisionId);
  const v2Facts = await probeVideoFile(v2.filePath);
  assert.equal(v2Facts.frameCount, 96);
  // 绿->黄切换点由源 1.5s 拉伸到成片 2.5s：2.0s 仍应偏绿，3.2s 应偏黄（红+绿高、蓝低）。
  const [r20, g20, b20] = await sampleRectRgbAt(v2.filePath, 2.0);
  const [r32, g32, b32] = await sampleRectRgbAt(v2.filePath, 3.2);
  assert.ok(g20 > 150 && r20 < 80 && b20 < 90, `2.0s 应为拉伸后的绿色，实得 (${r20},${g20},${b20})`);
  assert.ok(r32 > 170 && g32 > 160 && b32 < 90, `3.2s 应为黄色，实得 (${r32},${g32},${b32})`);
  // 声音保持主视频原声 440Hz / 880Hz，而非替换素材的 1000Hz。
  const f2a = await dominantFrequencyAt(v2.filePath, 0.4, 0.6);
  const f2b = await dominantFrequencyAt(v2.filePath, 2.8, 0.6);
  assert.ok(Math.abs(f2a - 440) < 35, `替换画面应保留 440Hz 原声，实得 ${f2a}Hz`);
  assert.ok(Math.abs(f2b - 880) < 45, `替换画面后段应保留 880Hz 原声，实得 ${f2b}Hz`);

  // 3) recutEdit 从重定时片段中段裁切 [1000, 3500]，验证声画映射不断裂；再恢复到 v1 旧版。
  const recutIntent = recutEdit(h.db, h.production.blobs, h.scope, {
    action: "recut",
    runId: v2.run.id,
    baseRevisionId: v2.revisionId,
    keep: [{ startMs: 1000, endMs: 3500 }],
  });
  const v3 = await h.executeRender(recutIntent);
  assert.equal(v3.run.state, "succeeded", v3.run.issue?.message);
  assert.ok(v3.filePath && v3.revisionId);
  const v3Facts = await probeVideoFile(v3.filePath);
  assert.equal(v3Facts.frameCount, 60, "2.5s@24fps 应精确 60 帧");
  // 原 2.5s 的绿->黄切点在裁去前 1s 后应落在 1.5s：1.0s 为绿，2.0s 为黄；原 2.0s 的 440->880Hz 应落在 1.0s。
  const [rc10r, rc10g] = await sampleRectRgbAt(v3.filePath, 1.0);
  const [rc20r, rc20g] = await sampleRectRgbAt(v3.filePath, 2.0);
  assert.ok(rc10g > 150 && rc10r < 80, `重剪 1.0s 应为绿，实得 (${rc10r},${rc10g})`);
  assert.ok(rc20r > 170 && rc20g > 160, `重剪 2.0s 应为黄，实得 (${rc20r},${rc20g})`);
  const f3Early = await dominantFrequencyAt(v3.filePath, 0.2, 0.5);
  const f3Late = await dominantFrequencyAt(v3.filePath, 1.4, 0.5);
  assert.ok(Math.abs(f3Early - 440) < 45, `重剪前段原声应约 440Hz，实得 ${f3Early}Hz`);
  assert.ok(Math.abs(f3Late - 880) < 55, `重剪后段原声应约 880Hz，实得 ${f3Late}Hz`);

  // 4) 恢复 v1（清除 v2 替换画面），验证版本可追溯且恢复生效。
  const restoreIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    runId: v3.run.id,
    baseRevisionId: v3.revisionId,
    restoreRunId: v1.run.id,
    restoreRevisionId: v1.revisionId,
  });
  const v4 = await h.executeRender(restoreIntent);
  assert.equal(v4.run.state, "succeeded", v4.run.issue?.message);
  const [restR, , restB] = await sampleRectRgbAt(v4.filePath!, 1.4);
  assert.ok(restB > 170 && restR < 80, "恢复 v1 后 1.4s 应重新回到蓝色");
});

test("P1-2：水平镜像 flipHorizontal + 移动柔化遮罩/安全文字/图片贴片 + 画面先处理、字幕最后压 + recut/patch 贴片槽位紧缩", async t => {
  const h = await setupHarness(t, "frame-p1-patches-");

  // 合成 3s 左右分色视频：左半红(#e02020)，右半蓝(#2040e0)，中缝有一条锐利黑白竖条纹用于测柔化遮罩；音频 440Hz。
  const splitFile = path.join(h.dir, "splitLR.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#e02020:s=320x360:r=24:d=3",
    "-f", "lavfi", "-i", "color=c=#2040e0:s=320x360:r=24:d=3",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=3",
    "-filter_complex",
    "[0:v][1:v]hstack=inputs=2,drawbox=x=120:y=40:w=20:h=60:color=white:t=fill,drawbox=x=140:y=40:w=20:h=60:color=black:t=fill,drawbox=x=160:y=40:w=20:h=60:color=white:t=fill[v]",
    "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", splitFile,
  ]);
  // 合成两张不同通用徽标 PNG（纯亮绿 #10e040 与青色 #10d0e0，无硬编码品牌）。
  const badgeAFile = path.join(h.dir, "badgeA.png");
  const badgeBFile = path.join(h.dir, "badgeB.png");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#10e040:s=120x60:d=1", "-frames:v", "1", badgeAFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#10d0e0:s=120x60:d=1", "-frames:v", "1", badgeBFile]);

  const splitVideo = await h.seedMedia("split-video", splitFile, "video/mp4", 3000);
  const badgeA = await h.seedMedia("badge-a", badgeAFile, "image/png", null);
  const badgeB = await h.seedMedia("badge-b", badgeBFile, "image/png", null);

  // 注册并认可一条底部烧录字幕，验证字幕永远压在视觉贴片之上（不会被贴片遮挡）。
  const subReceipt = registerSubtitle(
    h.db,
    h.now,
    h.scope,
    requireWork(h.db, h.ownerId, h.conversationId, h.workId),
    { artifactId: splitVideo.artifactId, revisionId: splitVideo.revisionId },
    {
      format: "subtitles",
      source: { artifactId: splitVideo.artifactId, revisionId: splitVideo.revisionId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [
        { id: "c1", startMs: 50, endMs: 350, text: "████████████" },
        { id: "c2", startMs: 1100, endMs: 1900, text: "████████████" },
      ],
    },
    null,
  );
  const subRev = h.service.readRevision(h.ownerId, subReceipt.artifact.artifactId, subReceipt.artifact.revisionId);
  const subBinding = JSON.parse(
    (h.db.prepare("SELECT creation_binding_json FROM artifact_revisions WHERE id = ?").get(subRev.revisionId) as { creation_binding_json: string }).creation_binding_json,
  ) as { groupId: string; itemId: string };
  recordReviewConfirmation(h.db, h.now, h.scope, {
    workId: h.workId,
    groupId: subBinding.groupId,
    action: "approve",
    items: [{ itemId: subBinding.itemId, source: { kind: "artifact_revision", artifactId: subRev.artifactId, revisionId: subRev.revisionId, digest: subRev.digest } }],
  }, { kind: "pi_tool", sourceId: "approve-sub-p1" });

  // 水平镜像后：左半变为蓝，右半变为红；原 x=120..180 的黑白条纹镜像到 x=460..520 (归一化 0.718..0.812)。
  const intent = directEdit(h.db, h.scope, {
    action: "direct",
    workId: h.workId,
    clips: [{
      source: { artifactId: splitVideo.artifactId, revisionId: splitVideo.revisionId },
      startMs: 0,
      endMs: 3000,
      flipHorizontal: true,
    }],
    subtitles: {
      track: { artifactId: subRev.artifactId, revisionId: subRev.revisionId },
      mode: "burn_in",
    },
    visualPatches: [
      // 1) 柔化遮罩：只在 1.0..2.8s 遮住镜像后位于 x=450..530, y=35..105 的黑白条纹，0.3s 应保持锐利不泄漏。
      {
        id: "blur_stripe",
        kind: "blur_mask",
        startMs: 1000,
        endMs: 2800,
        keyframes: [
          { timeMs: 1000, x: 0.70, y: 0.08, width: 0.14, height: 0.22 },
          { timeMs: 2800, x: 0.70, y: 0.08, width: 0.14, height: 0.22, rotationDeg: 5 },
        ],
        blurStrength: 18,
        feather: 0.15,
      },
      // 2) 动态安全文字贴片：含特殊符号（% : [] #），验证零滤镜注入、移动与变尺寸。
      {
        id: "text_badge",
        kind: "text_patch",
        startMs: 0,
        endMs: 3000,
        keyframes: [
          { timeMs: 0, x: 0.05, y: 0.40, width: 0.28, height: 0.14 },
          { timeMs: 3000, x: 0.55, y: 0.40, width: 0.34, height: 0.16, rotationDeg: -4 },
        ],
        text: "通用标牌 #2: 50% [A/B]",
        textColor: "#FFFFFF",
        backgroundColor: "#101820",
        backgroundOpacity: 0.92,
        backdropBlur: 6,
        fontWeight: "bold",
      },
      // 3) 动态图片贴片：亮绿徽标从左上 (0.05, 0.08) 移动到中上 (0.40, 0.08)。
      {
        id: "img_badge_move",
        kind: "image_patch",
        startMs: 0,
        endMs: 3000,
        keyframes: [
          { timeMs: 0, x: 0.05, y: 0.08, width: 0.18, height: 0.16 },
          { timeMs: 3000, x: 0.40, y: 0.08, width: 0.18, height: 0.16 },
        ],
        source: { artifactId: badgeA.artifactId, revisionId: badgeA.revisionId },
        fitMode: "stretch",
      },
      // 4) 底部暗色遮板覆盖字幕 y 区域：用于证明字幕在其后叠加，白色字幕像素仍清晰可见。
      {
        id: "bottom_plate",
        kind: "text_patch",
        startMs: 0,
        endMs: 3000,
        keyframes: [{ timeMs: 0, x: 0.10, y: 0.72, width: 0.80, height: 0.26 }],
        text: ".",
        textColor: "#080808",
        backgroundColor: "#080808",
        backgroundOpacity: 1,
        feather: 0,
      },
    ],
  });

  // 确认 renderSlotRole 正确识别 image_patch 槽位为 "image"。
  const mixedParams = intent.operations[0]!.parameters;
  assert.equal(mixedParams.assembly, "mixed_concat");
  assert.equal(renderSlotRole(mixedParams, 1), "image");

  const rendered = await h.executeRender(intent);
  assert.equal(rendered.run.state, "succeeded", rendered.run.issue?.message);
  assert.ok(rendered.filePath && rendered.revisionId);
  const facts = await probeVideoFile(rendered.filePath);
  assert.equal(facts.frameCount, 72);

  // 验证水平镜像生效：按成片真实分辨率 (W x H) 取左下安全空位应为蓝，右下安全空位应为红。
  const W = facts.width;
  const H = facts.height;
  const pxRect = (nx: number, ny: number, nw: number, nh: number) => ({
    x: Math.floor((nx * W) / 2) * 2,
    y: Math.floor((ny * H) / 2) * 2,
    w: Math.max(4, Math.floor((nw * W) / 2) * 2),
    h: Math.max(4, Math.floor((nh * H) / 2) * 2),
  });
  const [lr, , lb] = await sampleRectRgbAt(rendered.filePath, 0.5, pxRect(0.06, 0.60, 0.05, 0.08));
  const [rr, , rb] = await sampleRectRgbAt(rendered.filePath, 0.5, pxRect(0.88, 0.60, 0.05, 0.08));
  assert.ok(lb > 160 && lr < 80, `水平镜像后左侧应为蓝，实得 (${lr},_,${lb})`);
  assert.ok(rr > 160 && rb < 80, `水平镜像后右侧应为红，实得 (${rr},_,${rb})`);

  // 验证柔化遮罩只在 [1.0, 2.8) 生效且显著降低条纹锐度（标准差下降）。
  const stripeRect = pxRect(0.72, 0.12, 0.09, 0.14);
  const stdBefore = await sampleRectLumaStdAt(rendered.filePath, 0.4, stripeRect);
  const stdDuring = await sampleRectLumaStdAt(rendered.filePath, 1.8, stripeRect);
  assert.ok(stdBefore > 60, `遮罩启用前黑白条纹应锐利（std=${stdBefore.toFixed(1)}）`);
  assert.ok(stdDuring < stdBefore * 0.55, `柔化遮罩启用后条纹标准差应明显下降：before=${stdBefore.toFixed(1)}, during=${stdDuring.toFixed(1)}`);

  // 验证亮绿图片贴片随关键帧移动：0.1s 在起点 (0.09..0.17, 0.11..0.19) 呈绿，2.9s 移动到终点 (0.44..0.52, 0.11..0.19) 呈绿而起点恢复蓝色。
  const [, gStartEarly] = await sampleRectRgbAt(rendered.filePath, 0.1, pxRect(0.09, 0.11, 0.08, 0.08));
  const [, gStartLate, bStartLate] = await sampleRectRgbAt(rendered.filePath, 2.9, pxRect(0.09, 0.11, 0.08, 0.08));
  const [, gEndLate] = await sampleRectRgbAt(rendered.filePath, 2.9, pxRect(0.44, 0.11, 0.08, 0.08));
  assert.ok(gStartEarly > 160, `0.1s 图片贴片起点应为亮绿，g=${gStartEarly}`);
  assert.ok(bStartLate > 140 && gStartLate < 90, `2.9s 图片贴片离开后起点应恢复蓝底，g=${gStartLate}, b=${bStartLate}`);
  assert.ok(gEndLate > 160, `2.9s 图片贴片终点应为亮绿，g=${gEndLate}`);

  // 验证字幕最后压在纯黑底板 (#080808) 之上：底部字幕行区域必须出现明显亮像素（超过深黑底板）。
  const subCrop = pxRect(0.18, 0.78, 0.64, 0.20);
  const { stdout: subBand } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", "1.200", "-i", rendered.filePath, "-frames:v", "1", "-vf", `crop=${subCrop.w}:${subCrop.h}:${subCrop.x}:${subCrop.y}`, "-f", "rawvideo", "-pix_fmt", "gray", "-"],
    { encoding: "buffer" },
  );
  let brightPixels = 0;
  for (let i = 0; i < subBand.length; i++) if (subBand[i]! > 150) brightPixels++;
  assert.ok(brightPixels > 40, `烧录字幕应压在底部纯黑贴片之上，实测亮像素=${brightPixels}`);

  // 验证 patch 更换图片贴片为 badgeB、再传 visualPatches: null 紧缩输入槽位；以及 recut 保留投影后的贴片。
  const swappedPatch = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    runId: rendered.run.id,
    baseRevisionId: rendered.revisionId,
    visualPatches: [{
      kind: "image_patch",
      startMs: 500,
      endMs: 2500,
      keyframes: [{ timeMs: 500, x: 0.1, y: 0.1, width: 0.2, height: 0.15 }],
      source: { artifactId: badgeB.artifactId, revisionId: badgeB.revisionId },
    }],
  });
  const swappedRun = await h.executeRender(swappedPatch);
  assert.equal(swappedRun.run.state, "succeeded", swappedRun.run.issue?.message);

  // recut 截取 [1000, 2000] 应投影保留贴片在 [0, 1000] 且重映射图片槽位。
  const recutWithPatch = recutEdit(h.db, h.production.blobs, h.scope, {
    action: "recut",
    runId: swappedRun.run.id,
    baseRevisionId: swappedRun.revisionId!,
    keep: [{ startMs: 1000, endMs: 2000 }],
  });
  const recutParams = recutWithPatch.operations[0]!.parameters;
  assert.equal(recutParams.assembly, "mixed_concat");
  assert.equal(recutParams.visualPatches?.length, 1);
  assert.equal(recutParams.visualPatches![0]!.startMs, 0);
  assert.equal(recutParams.visualPatches![0]!.endMs, 1000);
  const recutRun = await h.executeRender(recutWithPatch);
  assert.equal(recutRun.run.state, "succeeded", recutRun.run.issue?.message);

  // visualPatches: null 基于当前最新草稿 recutRun 清空贴片并紧缩掉不再使用的图片输入槽。
  const clearedPatch = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    runId: recutRun.run.id,
    baseRevisionId: recutRun.revisionId!,
    visualPatches: null,
  });
  assert.equal(clearedPatch.operations[0]!.inputs.length, 1, "清空贴片后应紧缩掉不再使用的图片输入槽");
  const clearedRun = await h.executeRender(clearedPatch);
  assert.equal(clearedRun.run.state, "succeeded", clearedRun.run.issue?.message);

  // remix 缩短总长超出贴片起点时自动裁剪贴片并紧缩槽位。
  const frozenSwapped = frozenEdit(h.db, h.production.blobs, h.ownerId, swappedRun.run.id, swappedRun.revisionId!)!;
  const remixedShort = remixIntent(frozenSwapped, {
    commandId: "remix-short",
    expectedRevision: frozenSwapped.view.revision,
    baseRevisionId: frozenSwapped.view.base.revisionId,
    segments: [{ id: frozenSwapped.view.segments[0]!.id, startMs: 0, durationMs: 400 }],
  });
  assert.equal(remixedShort.operations[0]!.inputs.length, 1, "remix 裁剪掉晚于总长的图片贴片时应紧缩空悬槽位");
});

test("P1-3：独立上传成片局部换画默认音轨码流复制保护（44.1kHz 单声道 AAC 零重编码）+ 不兼容源/混音显式披露回退 + 旧工程兼容", async t => {
  const h = await setupHarness(t, "frame-p1-audiocopy-");

  // 1) 兼容的独立上传 MP4：4s 红底 + 44100Hz 单声道 AAC（刻意区别于默认 48000Hz 立体声以实证真正走了 -c:a copy）。
  const uploadAacFile = path.join(h.dir, "upload44kMono.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#d03030:s=640x360:r=24:d=4",
    "-f", "lavfi", "-i", "sine=f=440:r=44100:d=4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "44100", "-ac", "1", "-shortest", uploadAacFile,
  ]);
  // 2) 不兼容码流复制的独立上传 WebM：4s VP9 + Opus 音轨。
  const uploadWebmFile = path.join(h.dir, "uploadWebmOpus.webm");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#3050d0:s=640x360:r=24:d=4",
    "-f", "lavfi", "-i", "sine=f=520:r=48000:d=4",
    "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8",
    "-c:a", "libopus", "-shortest", uploadWebmFile,
  ]);
  // 3) 2s 绿底替换视频（伴音 1000Hz）与 4s 背景配乐。
  const brollFile = path.join(h.dir, "broll2s.mp4");
  const bgmFile = path.join(h.dir, "bgm4s.wav");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#20c050:s=640x360:r=24:d=2", "-f", "lavfi", "-i", "sine=f=1000:r=48000:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", brollFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=f=220:r=48000:d=4", bgmFile]);

  const uploadAacFacts = await probeVideoFile(uploadAacFile);
  const uploadWebmFacts = await probeVideoFile(uploadWebmFile);
  const uploadAac = await h.seedMedia("upload-aac", uploadAacFile, "video/mp4", uploadAacFacts.videoDurationMs);
  const uploadWebm = await h.seedMedia("upload-webm", uploadWebmFile, "video/webm", uploadWebmFacts.videoDurationMs);
  const broll = await h.seedMedia("broll-2s", brollFile, "video/mp4", 2000);
  const bgm = await h.seedMedia("bgm-4s", bgmFile, "audio/wav", 4000);

  // A) 兼容独立成片局部换画（默认 preserveOriginalAudio=true、默认 audioProtection="copy_if_compatible"）-> 走码流复制。
  const copyIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: uploadAac.artifactId, revisionId: uploadAac.revisionId },
    pictureReplacements: [{
      startMs: 1000,
      endMs: 3000,
      source: { artifactId: broll.artifactId, revisionId: broll.revisionId },
    }],
  });
  const copyParams = copyIntent.operations[0]!.parameters;
  assert.equal(copyParams.assembly, "mixed_concat");
  assert.equal(copyParams.audioProtection, "copy_if_compatible");
  const copyRun = await h.executeRender(copyIntent);
  assert.equal(copyRun.run.state, "succeeded", copyRun.run.issue?.message);
  assert.ok(copyRun.filePath);
  const copyOutFacts = await probeVideoFile(copyRun.filePath);
  assert.equal(copyOutFacts.audioCodec, "aac");
  assert.equal(copyOutFacts.audioSampleRate, 44100, "兼容上传成片应保留原始 44100Hz AAC 码流而不重编码到 48000Hz");
  assert.equal(copyOutFacts.audioChannels, 1, "兼容上传成片应保留原始单声道 AAC 码流");
  assert.equal(copyRun.qcReceipt?.audioMode, "stream_copy");
  assert.equal(copyRun.qcReceipt?.warningCodes.includes("AUDIO_STREAM_COPY_FALLBACK"), false);
  const [cr, cg] = await sampleRectRgbAt(copyRun.filePath, 2.0);
  assert.ok(cg > 150 && cr < 90, "2.0s 应替换为绿色 B-roll");
  const copyFreq = await dominantFrequencyAt(copyRun.filePath, 1.5, 0.8);
  assert.ok(Math.abs(copyFreq - 440) < 35, `局部换画必须保留原声 440Hz，实得 ${copyFreq}Hz`);

  // B) 不兼容容器/编码（WebM Opus）-> 安全回退 48kHz 立体声 AAC 并显式披露原因，不静默失败也不静默忽略。
  const webmIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: uploadWebm.artifactId, revisionId: uploadWebm.revisionId },
    segmentTransforms: [{ startMs: 0, endMs: uploadWebmFacts.videoDurationMs, flipHorizontal: true }],
  });
  const webmRun = await h.executeRender(webmIntent);
  assert.equal(webmRun.run.state, "succeeded", webmRun.run.issue?.message);
  const webmOutFacts = await probeVideoFile(webmRun.filePath!);
  assert.equal(webmOutFacts.audioCodec, "aac");
  assert.equal(webmOutFacts.audioSampleRate, 48000);
  assert.equal(webmOutFacts.audioChannels, 2);
  assert.equal(webmRun.qcReceipt?.audioMode, "reencoded_fallback");
  assert.match(webmRun.qcReceipt?.audioFallbackReason ?? "", /opus|AAC/i);
  assert.ok(webmRun.qcReceipt?.warningCodes.includes("AUDIO_STREAM_COPY_FALLBACK"));

  // C) 兼容 MP4 但叠加配乐 -> 无法直拷，回退重编码并显式披露。
  const musicFallbackIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: uploadAac.artifactId, revisionId: uploadAac.revisionId },
    music: { source: { artifactId: bgm.artifactId, revisionId: bgm.revisionId }, gain: 0.25 },
  });
  const musicFallbackRun = await h.executeRender(musicFallbackIntent);
  assert.equal(musicFallbackRun.run.state, "succeeded", musicFallbackRun.run.issue?.message);
  assert.equal(musicFallbackRun.qcReceipt?.audioMode, "reencoded_fallback");
  assert.match(musicFallbackRun.qcReceipt?.audioFallbackReason ?? "", /配乐/);
  assert.ok(musicFallbackRun.qcReceipt?.warningCodes.includes("AUDIO_STREAM_COPY_FALLBACK"));

  // D) 旧工程兼容：不传任何 P1 新字段的 directEdit 保持原 48kHz 立体声重编码且不触发回退告警；旧格式 QC 回执可正常解析。
  const legacyIntent = directEdit(h.db, h.scope, {
    action: "direct",
    workId: h.workId,
    clips: [{ source: { artifactId: uploadAac.artifactId, revisionId: uploadAac.revisionId }, startMs: 0, endMs: 2000 }],
  });
  const legacyRun = await h.executeRender(legacyIntent);
  assert.equal(legacyRun.run.state, "succeeded", legacyRun.run.issue?.message);
  const legacyFacts = await probeVideoFile(legacyRun.filePath!);
  assert.equal(legacyFacts.audioSampleRate, 48000);
  assert.equal(legacyFacts.audioChannels, 2);
  assert.equal(legacyRun.qcReceipt?.audioMode, "reencoded");
  assert.equal(legacyRun.qcReceipt?.warningCodes.includes("AUDIO_STREAM_COPY_FALLBACK"), false);

  const legacyReceipt = parseFinishingQcReceipt(JSON.stringify({
    kind: "finishing_qc", ok: true, checkedAt: h.now, width: 640, height: 360, fps: 24,
    durationMs: 2000, hasAudio: true, faststart: true, blackCount: 0, silentRatio: 0,
    warningCodes: [], blockingCodes: [], warnings: [],
  }));
  assert.equal(legacyReceipt?.ok, true);
  assert.equal(legacyReceipt?.audioMode, undefined);
});

test("P1-4：错误输入、安全边界、跨用户/跨会话图片贴片隔离与禁止静默忽略", async t => {
  const h = await setupHarness(t, "frame-p1-bounds-");

  const vidFile = path.join(h.dir, "v.mp4");
  const imgFile = path.join(h.dir, "img.png");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#336699:s=640x360:r=24:d=4", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", vidFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#00cc66:s=100x50:d=1", "-frames:v", "1", imgFile]);

  const vid = await h.seedMedia("vid-1", vidFile, "video/mp4", 4000);
  const img = await h.seedMedia("img-1", imgFile, "image/png", null);

  // 跨会话 & 跨用户图片素材
  const otherConv = h.service.createConversation(h.ownerId, { commandId: "conv-other", title: "另一会话" }).conversation.id;
  const otherConvImg = await h.seedMedia("img-other-conv", imgFile, "image/png", null, { ownerId: h.ownerId, conversationId: otherConv });
  const otherOwnerConv = h.service.createConversation("other-owner", { commandId: "conv-other-owner", title: "他人会话" }).conversation.id;
  const otherOwnerImg = await h.seedMedia("img-other-owner", imgFile, "image/png", null, { ownerId: "other-owner", conversationId: otherOwnerConv });

  // 1) timeAnchors 非法输入边界
  assert.throws(() => validateTimeAnchors([{ sourceMs: 100, targetMs: 0 }, { sourceMs: 2000, targetMs: 2000 }], 2000, 24), /首锚点/);
  assert.throws(() => validateTimeAnchors([{ sourceMs: 0, targetMs: 0 }, { sourceMs: 2000, targetMs: 1500 }], 2000, 24), /末锚点/);
  assert.throws(() => validateTimeAnchors([{ sourceMs: 0, targetMs: 0 }, { sourceMs: 1500, targetMs: 1000 }, { sourceMs: 1200, targetMs: 2000 }], 2000, 24), /单调递增/);
  assert.throws(() => validateTimeAnchors([{ sourceMs: 0, targetMs: 0 }, { sourceMs: 200, targetMs: 1000 }, { sourceMs: 2000, targetMs: 2000 }], 2000, 24), /0.25x–4.00x/);
  assert.throws(() => validateTimeAnchors([{ sourceMs: 0, targetMs: 0 }, { sourceMs: 5000, targetMs: 1000 }, { sourceMs: 6000, targetMs: 2000 }], 2000, 24), /0.25x–4.00x/);
  assert.throws(() => validateTimeAnchors([{ sourceMs: 0, targetMs: 0 }, { sourceMs: 5000, targetMs: 4000 }], 4000, 24, { sourceAvailableMs: 4000 }), /超出可用源视频时长/);
  assert.throws(() => validateTimeAnchors([{ sourceMs: 0, targetMs: 0 }, { sourceMs: 50, targetMs: 20 }, { sourceMs: 2000, targetMs: 2000 }], 2000, 24), /不足 1 帧/);

  // sliceTimeAnchors 线性投影验证
  const sliced = sliceTimeAnchors(
    [{ sourceMs: 0, targetMs: 0 }, { sourceMs: 1000, targetMs: 2000 }, { sourceMs: 3000, targetMs: 4000 }],
    1000,
    3000,
    200,
  );
  assert.equal(sliced.sourceStartMs, 700);
  assert.deepEqual(sliced.timeAnchors, [
    { sourceMs: 0, targetMs: 0 },
    { sourceMs: 500, targetMs: 1000 },
    { sourceMs: 1500, targetMs: 2000 },
  ]);

  // 2) visualPatches 几何越界、注入控制字符、跨类型冗余字段均不得静默忽略
  assert.throws(() => validateVisualPatches([{ kind: "blur_mask", startMs: 0, endMs: 5000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2 }] }], 640, 360, 4000), /超出成片总时长/);
  assert.throws(() => validateVisualPatches([{ kind: "blur_mask", startMs: 0, endMs: 2000, keyframes: [{ timeMs: 0, x: 0.9, y: 0.1, width: 0.2, height: 0.2 }] }], 640, 360, 4000), /归一化坐标越界/);
  assert.throws(() => validateVisualPatches([{ kind: "blur_mask", startMs: 0, endMs: 2000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.001, height: 0.1 }] }], 640, 360, 4000), /像素尺寸过小/);
  assert.throws(() => validateVisualPatches([{ kind: "text_patch", startMs: 0, endMs: 2000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }], text: "注入\n换行" }], 640, 360, 4000), /控制字符/);
  assert.throws(() => validateVisualPatches([{ kind: "blur_mask", startMs: 0, endMs: 2000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }], text: "不应忽略" }], 640, 360, 4000), /不接受文字或图片贴片专属字段/);
  assert.throws(() => validateVisualPatches([{ kind: "text_patch", startMs: 0, endMs: 2000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }], text: "好", blurStrength: 10 }], 640, 360, 4000), /不接受 blurStrength/);
  assert.throws(() => validateVisualPatches([{ kind: "image_patch", startMs: 0, endMs: 2000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }], inputSlot: 1, text: "错" }], 640, 360, 4000), /不接受文字/);

  // 3) 跨会话、跨用户、非图片素材用于 image_patch 均严格拒绝
  for (const badRef of [otherConvImg, otherOwnerImg]) {
    assert.throws(() => patchEdit(h.db, h.production.blobs, h.scope, {
      action: "patch",
      workId: h.workId,
      sourceVideo: { artifactId: vid.artifactId, revisionId: vid.revisionId },
      visualPatches: [{
        kind: "image_patch",
        startMs: 0,
        endMs: 2000,
        keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.15 }],
        source: { artifactId: badRef.artifactId, revisionId: badRef.revisionId },
      }],
    }), (err: { code?: string }) => err.code === "NOT_FOUND");
  }
  assert.throws(() => patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: vid.artifactId, revisionId: vid.revisionId },
    visualPatches: [{
      kind: "image_patch",
      startMs: 0,
      endMs: 2000,
      keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.15 }],
      source: { artifactId: vid.artifactId, revisionId: vid.revisionId },
    }],
  }), /图片/);

  // 4) patchSourceRevisionIds 必须包含 image_patch.source，供 Pi 权限门禁核验
  const collectedIds = patchSourceRevisionIds({
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: vid.artifactId, revisionId: vid.revisionId },
    visualPatches: [{
      kind: "image_patch",
      startMs: 0,
      endMs: 1000,
      keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.15 }],
      source: { artifactId: img.artifactId, revisionId: img.revisionId },
    }],
  });
  assert.deepEqual(new Set(collectedIds), new Set([vid.revisionId, img.revisionId]));

  // 5) segmentTransforms 空变换 / 重叠变换 / 与 pictureReplacements 重叠 / 图片段 timeAnchors 均拒绝
  assert.throws(() => patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: vid.artifactId, revisionId: vid.revisionId },
    segmentTransforms: [{ startMs: 0, endMs: 1000 }],
  }), /至少须指定/);
  assert.throws(() => patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: vid.artifactId, revisionId: vid.revisionId },
    pictureReplacements: [{ startMs: 0, endMs: 2000, source: { artifactId: vid.artifactId, revisionId: vid.revisionId } }],
    segmentTransforms: [{ startMs: 1000, endMs: 3000, flipHorizontal: true }],
  }), /不能同时指定/);
  assert.throws(() => patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: vid.artifactId, revisionId: vid.revisionId },
    pictureReplacements: [{
      startMs: 0,
      endMs: 2000,
      source: { artifactId: img.artifactId, revisionId: img.revisionId },
      preserveOriginalAudio: false,
      timeAnchors: [{ sourceMs: 0, targetMs: 0 }, { sourceMs: 2000, targetMs: 2000 }],
    }],
  }), /timeAnchors/);
});

/** 精确抽取第 frameIndex 帧指定矩形的均值 RGB（按帧序号 select=eq(n,k)，无秒数取整误差）。 */
async function sampleFrameRectRgb(
  file: string,
  frameIndex: number,
  rect: { x: number; y: number; w: number; h: number },
): Promise<[number, number, number]> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v", "error", "-i", file,
      "-vf", `select=eq(n\\,${frameIndex}),crop=${rect.w}:${rect.h}:${rect.x}:${rect.y},scale=1:1`,
      "-vsync", "0", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ],
    { encoding: "buffer" },
  );
  assert.equal(stdout.length, 3, `第 ${frameIndex} 帧未抽到像素`);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

test("P1-5：带冗余槽位与独立旁白/配乐/字幕的工程二次局改（patch）与重剪（recut）——紧缩映射统一不绑错媒体", async t => {
  const h = await setupHarness(t, "frame-p1-slotcompact-");

  const vidAFile = path.join(h.dir, "vidA.mp4");
  const vidBFile = path.join(h.dir, "vidB.mp4");
  const badgeFile = path.join(h.dir, "badge.png");
  const narrFile = path.join(h.dir, "narr.wav");
  const bgmFile = path.join(h.dir, "bgm.wav");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#d03030:s=640x360:r=24:d=4", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", vidAFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#20b050:s=640x360:r=24:d=2", "-f", "lavfi", "-i", "sine=f=900:r=48000:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", vidBFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#f0e020:s=120x60:d=1", "-frames:v", "1", badgeFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=f=330:r=48000:d=2", narrFile]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=f=220:r=48000:d=4", bgmFile]);

  const vidA = await h.seedMedia("sc-vid-a", vidAFile, "video/mp4", 4000);
  const vidB = await h.seedMedia("sc-vid-b", vidBFile, "video/mp4", 2000);
  const badge = await h.seedMedia("sc-badge", badgeFile, "image/png", null);
  const narr = await h.seedMedia("sc-narr", narrFile, "audio/wav", 2000);
  const bgm = await h.seedMedia("sc-bgm", bgmFile, "audio/wav", 4000);

  // 为独立旁白登记并认可字幕（绑定到 narr.blobId，用于验证槽位紧缩后字幕仍准确绑定旁白而非误绑到图片槽）。
  const subReceipt = registerSubtitle(
    h.db,
    h.now,
    h.scope,
    requireWork(h.db, h.ownerId, h.conversationId, h.workId),
    { artifactId: narr.artifactId, revisionId: narr.revisionId },
    {
      format: "subtitles",
      source: { artifactId: narr.artifactId, revisionId: narr.revisionId },
      alignment: "tts_word",
      stylePreset: "clean_bottom",
      cues: [{ id: "n1", startMs: 100, endMs: 1800, text: "独立旁白保留测试" }],
    },
    null,
  );
  const subRev = h.service.readRevision(h.ownerId, subReceipt.artifact.artifactId, subReceipt.artifact.revisionId);
  const subBinding = JSON.parse(
    (h.db.prepare("SELECT creation_binding_json FROM artifact_revisions WHERE id = ?").get(subRev.revisionId) as { creation_binding_json: string }).creation_binding_json,
  ) as { groupId: string; itemId: string };
  recordReviewConfirmation(h.db, h.now, h.scope, {
    workId: h.workId,
    groupId: subBinding.groupId,
    action: "approve",
    items: [{ itemId: subBinding.itemId, source: { kind: "artifact_revision", artifactId: subRev.artifactId, revisionId: subRev.revisionId, digest: subRev.digest } }],
  }, { kind: "pi_tool", sourceId: "approve-sc-sub" });

  // 先正常渲染一版含 [0:vidA, 1:badge, 2:narr, 3:bgm] 与 image_patch + 独立旁白 + 配乐 + 字幕的工程。
  const baseIntent: ToolRenderProject = {
    workId: h.workId,
    title: "含旁白与贴片工程",
    scope: "基础工程",
    purpose: "draft",
    inputSources: [
      { kind: "artifact_revision", artifactId: vidA.artifactId, revisionId: vidA.revisionId, digest: vidA.digest },
      { kind: "artifact_revision", artifactId: badge.artifactId, revisionId: badge.revisionId, digest: badge.digest },
      { kind: "artifact_revision", artifactId: narr.artifactId, revisionId: narr.revisionId, digest: narr.digest },
      { kind: "artifact_revision", artifactId: bgm.artifactId, revisionId: bgm.revisionId, digest: bgm.digest },
    ],
    reviewInputs: [],
    operations: [{
      operationId: "base",
      outputSlot: "video",
      inputs: [
        { kind: "artifact_revision", artifactId: vidA.artifactId, revisionId: vidA.revisionId, digest: vidA.digest },
        { kind: "artifact_revision", artifactId: badge.artifactId, revisionId: badge.revisionId, digest: badge.digest },
        { kind: "artifact_revision", artifactId: narr.artifactId, revisionId: narr.revisionId, digest: narr.digest },
        { kind: "artifact_revision", artifactId: bgm.artifactId, revisionId: bgm.revisionId, digest: bgm.digest },
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0.1 }],
        segmentIds: ["seg-1"],
        narration: { inputSlot: 2, timelineStartMs: 500, gain: 0.9 },
        music: {
          inputSlot: 3, sourceStartMs: 0, sourceDurationMs: 4000, timelineStartMs: 0, playDurationMs: 4000,
          repeat: false, gain: 0.05, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: true,
        },
        subtitles: { track: { artifactId: subRev.artifactId, revisionId: subRev.revisionId }, mode: "soft" },
        visualPatches: [{
          kind: "image_patch",
          startMs: 0,
          endMs: 4000,
          keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.15, height: 0.12 }],
          inputSlot: 1,
        }],
      },
      target: {
        group: { mode: "create", key: "cut", title: "剪辑", nextIntent: null },
        item: { mode: "create", key: "video", label: "含旁白工程", role: "video", required: false },
      },
    }],
  };
  const v1 = await h.executeRender(baseIntent);
  assert.equal(v1.run.state, "succeeded", v1.run.issue?.message);
  assert.ok(v1.revisionId);

  // 1) 通过真实不可变快照（新插入一份含冗余未使用图片槽位 1 的历史快照，不改写原只读快照触发器）构造
  //    [0:vidA, 1:冗余badge, 2:narr, 3:bgm] 场景，使 remixIntentWithSlots 触发槽位紧缩（旧 2->1、旧 3->2）。
  const snapRow = h.db.prepare(
    "SELECT s.id, s.spec_json, s.created_at FROM production_snapshots s JOIN production_runs r ON r.snapshot_id = s.id WHERE r.id = ?",
  ).get(v1.run.id) as { id: string; spec_json: string; created_at: string };
  const snapSpec = JSON.parse(snapRow.spec_json);
  delete snapSpec.operations[0].parameters.visualPatches;
  const redundantSnapId = "snap-redundant-slot-test";
  h.db.prepare(
    "INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)",
  ).run(redundantSnapId, JSON.stringify(snapSpec), "d".repeat(64), snapRow.created_at);
  h.db.prepare("UPDATE production_runs SET snapshot_id = ? WHERE id = ?").run(redundantSnapId, v1.run.id);

  // 先直接验证 remixIntentWithSlots 返回的 slots/lengths 与紧缩后的 op.inputs 完全对齐。
  const frozenRedundant = frozenEdit(h.db, h.production.blobs, h.ownerId, v1.run.id, v1.revisionId)!;
  const remixedDirect = remixIntentWithSlots(frozenRedundant, {
    commandId: "remix-compact-check",
    expectedRevision: frozenRedundant.view.revision,
    baseRevisionId: frozenRedundant.view.base.revisionId,
    segments: frozenRedundant.view.segments.map(({ id, startMs, durationMs }) => ({ id, startMs, durationMs })) as [{ id: string; startMs: number; durationMs: number }],
  });
  assert.equal(remixedDirect.intent.operations[0]!.inputs.length, 3);
  assert.equal(remixedDirect.slots.get(1), narr.blobId, "紧缩后 slot 1 必须对应旁白 blobId");
  assert.equal(remixedDirect.slots.get(2), bgm.blobId, "紧缩后 slot 2 必须对应配乐 blobId");
  assert.equal(remixedDirect.lengths.get(1), 2000);
  assert.equal(remixedDirect.lengths.get(2), 4000);

  // 2) 二次局改 patchEdit（替换 2000–4000ms 为 vidB 并调整配乐音量）：
  // 紧缩后 slot 1=narration、slot 2=bgm，必须正确复用旁白与配乐 blob、保留旁白字幕且剔除冗余槽位。
  const p2Intent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    runId: v1.run.id,
    baseRevisionId: v1.revisionId,
    pictureReplacements: [{
      startMs: 2000,
      endMs: 4000,
      source: { artifactId: vidB.artifactId, revisionId: vidB.revisionId },
    }],
    music: { gain: 0.08 },
  });
  const p2Params = p2Intent.operations[0]!.parameters;
  assert.equal(p2Params.assembly, "mixed_concat");
  assert.equal(p2Intent.operations[0]!.inputs.length, 4, "紧缩掉冗余 badge 槽位后应只剩 vidA/vidB/narr/bgm 四个输入");
  assert.ok(p2Params.narration, "二次局改必须保留独立旁白");
  assert.ok(p2Params.subtitles, "槽位紧缩后旁白字幕仍须准确匹配旁白 blob 而不被误删");
  const v2 = await h.executeRender(p2Intent);
  assert.equal(v2.run.state, "succeeded", v2.run.issue?.message);
  const v2Facts = await probeVideoFile(v2.filePath!);
  assert.equal(v2Facts.subtitleStreamCount, 1, "软字幕流必须完整保留");
  const [p2r, p2g] = await sampleRectRgbAt(v2.filePath!, 3.0);
  assert.ok(p2g > 140 && p2r < 90, "3.0s 应替换为绿色 vidB");
  const narrFreq = await dominantFrequencyAt(v2.filePath!, 0.8, 1.0);
  assert.ok(Math.abs(narrFreq - 330) < 45, `独立旁白 330Hz 必须正确保留而非绑错槽位，实得 ${narrFreq}Hz`);

  // 2) 对同一带冗余槽位的冻结 v1 做 recutEdit（保留 0–3000ms 涵盖完整 500–2500ms 旁白）：
  // 先给 v1 恢复基准（或对 v1 直接 recut 校验槽位紧缩后的旁白时长读取与字幕映射，此处以 v2 为当前 base、restoreRunId 指向带冗余槽位的 v1）。
  const recutFromRedundant = recutEdit(h.db, h.production.blobs, h.scope, {
    action: "recut",
    runId: v2.run.id,
    baseRevisionId: v2.revisionId!,
    restoreRunId: v1.run.id,
    restoreRevisionId: v1.revisionId,
    keep: [{ startMs: 0, endMs: 3000 }],
  });
  const v3 = await h.executeRender(recutFromRedundant);
  assert.equal(v3.run.state, "succeeded", v3.run.issue?.message);
  const v3Facts = await probeVideoFile(v3.filePath!);
  assert.equal(v3Facts.frameCount, 72);
  assert.equal(v3Facts.subtitleStreamCount, 1);
  const recutNarrFreq = await dominantFrequencyAt(v3.filePath!, 0.8, 1.0);
  assert.ok(Math.abs(recutNarrFreq - 330) < 45, `重剪后独立旁白 330Hz 应完整保留，实得 ${recutNarrFreq}Hz`);
});

test("P1-6：独立已压字幕 1080p 成片非整帧区间局部换画——定时样式文字贴片零边界错帧、未换画帧零位移、码流复制保音、可选同源字幕窗口与 CRF18 兼容性", async t => {
  const h = await setupHarness(t, "frame-p1-1080cap-");

  // 1) 合成 4s 1080p@24fps 独立上传成片（44100Hz 单声道 AAC）：
  //    - 蓝色底(#2040d0) + 顶部逐帧右移 16px 的白色帧标块（x = 20 + n*16, y = 40, 12x40）用于严格验证未换画区零移帧
  //    - 底部模拟已压白字区（y = 940..990）
  const upload1080File = path.join(h.dir, "upload1080.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=c=#2040d0:s=1920x1080:r=24:d=4",
    "-f", "lavfi", "-i", "sine=f=440:r=44100:d=4",
    "-filter_complex",
    "[0:v]format=rgba[bg];color=c=#ffffff:s=12x40:r=24:d=4,format=rgba[bar];[bg][bar]overlay=x='20+n*16':y=40:shortest=1,drawbox=x=560:y=940:w=800:h=40:color=#e8e8e8:t=fill,format=yuv420p[v]",
    "-map", "[v]", "-map", "1:a",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "44100", "-ac", "1", "-shortest", upload1080File,
  ]);
  // 2) 合成 2s 1080p 绿色无字幕替换 B-roll + 另一条同为 4s 的无关视频（验证同源字幕严格防按时长串配）。
  const broll1080File = path.join(h.dir, "broll1080.mp4");
  const other4sFile = path.join(h.dir, "other4s.mp4");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#188038:s=1920x1080:r=24:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", broll1080File]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#804020:s=640x360:r=24:d=4", "-f", "lavfi", "-i", "sine=f=500:r=48000:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", other4sFile]);

  const upFacts = await probeVideoFile(upload1080File);
  const upload1080 = await h.seedMedia("up-1080", upload1080File, "video/mp4", upFacts.videoDurationMs);
  const broll1080 = await h.seedMedia("broll-1080", broll1080File, "video/mp4", 2000);
  const other4s = await h.seedMedia("other-4s", other4sFile, "video/mp4", 4000);

  // A) 非整帧区间 [1020, 2980] 局部换画（24fps cutClock 映射到精确帧 24..71），并在替换区用样式文字贴片补两句字幕。
  const styledIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: upload1080.artifactId, revisionId: upload1080.revisionId },
    pictureReplacements: [{
      startMs: 1020,
      endMs: 2980,
      source: { artifactId: broll1080.artifactId, revisionId: broll1080.revisionId },
    }],
    visualPatches: [
      {
        id: "cap_1",
        kind: "text_patch",
        startMs: 1020,
        endMs: 2000,
        keyframes: [{ timeMs: 1020, x: 0.15, y: 0.78, width: 0.70, height: 0.10 }],
        text: "替换区间第一句配字",
        textColor: "#FFFFFF",
        backgroundColor: "#101820",
        backgroundOpacity: 0.9,
        fontSize: 44,
        outlineColor: "#000000",
        outlineWidth: 3,
        shadow: true,
        align: "center",
      },
      {
        id: "cap_2",
        kind: "text_patch",
        startMs: 2000,
        endMs: 2980,
        keyframes: [{ timeMs: 2000, x: 0.15, y: 0.78, width: 0.70, height: 0.10 }],
        text: "替换区间第二句配字",
        textColor: "#FFFFFF",
        backgroundColor: "#101820",
        backgroundOpacity: 0.9,
        fontSize: 44,
        outlineColor: "#000000",
        outlineWidth: 3,
        shadow: true,
        align: "center",
      },
    ],
  });
  const res = await h.executeRender(styledIntent);
  assert.equal(res.run.state, "succeeded", res.run.issue?.message);
  assert.ok(res.filePath);

  // 验证 1080p H.264 High@L4.1 兼容性、总帧数 96 与无损 44100Hz 单声道 AAC 码流复制。
  const outFacts = await probeVideoFile(res.filePath);
  assert.equal(outFacts.width, 1920);
  assert.equal(outFacts.height, 1080);
  assert.equal(outFacts.frameCount, 96);
  assert.equal(outFacts.audioCodec, "aac");
  assert.equal(outFacts.audioSampleRate, 44100);
  assert.equal(outFacts.audioChannels, 1);
  assert.equal(res.qcReceipt?.audioMode, "stream_copy");
  const { stdout: profOut } = await run("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=profile,level", "-of", "csv=p=0", res.filePath,
  ]);
  assert.match(profOut.trim(), /^High,41$/);

  // 验证精确替换边界（帧 23/24 与帧 71/72）：零首帧漏字、零尾帧叠字错帧。
  const bgSample = { x: 100, y: 400, w: 60, h: 60 };
  const patchBarSample = { x: 420, y: 868, w: 120, h: 40 }; // 落在底板内部 (x=288..1632, y=842..950)、避开羽化边与原底白条(y=940..980)
  const [r23, g23, b23] = await sampleFrameRectRgb(res.filePath, 23, bgSample);
  const [r24, g24, b24] = await sampleFrameRectRgb(res.filePath, 24, bgSample);
  const [r71, g71, b71] = await sampleFrameRectRgb(res.filePath, 71, bgSample);
  const [r72, g72, b72] = await sampleFrameRectRgb(res.filePath, 72, bgSample);
  assert.ok(b23 > 160 && g23 < 90, `帧 23 应仍为原始蓝色画面，实得 (${r23},${g23},${b23})`);
  assert.ok(g24 > 100 && b24 < 90, `帧 24 应准确切入绿色替换画面，实得 (${r24},${g24},${b24})`);
  assert.ok(g71 > 100 && b71 < 90, `帧 71 应仍为绿色替换画面，实得 (${r71},${g71},${b71})`);
  assert.ok(b72 > 160 && g72 < 90, `帧 72 应准确恢复原始蓝色画面，实得 (${r72},${g72},${b72})`);

  const [, , pb23] = await sampleFrameRectRgb(res.filePath, 23, patchBarSample);
  const [pr24, pg24, pb24] = await sampleFrameRectRgb(res.filePath, 24, patchBarSample);
  const [pr71, pg71, pb71] = await sampleFrameRectRgb(res.filePath, 71, patchBarSample);
  const [, , pb72] = await sampleFrameRectRgb(res.filePath, 72, patchBarSample);
  assert.ok(pb23 > 150, `帧 23 不得提前出现文字贴片底板，b=${pb23}`);
  assert.ok(pr24 < 60 && pg24 < 60 && pb24 < 65, `帧 24 首帧必须同步出现深色文字贴片（零 1 帧漏字），实得 (${pr24},${pg24},${pb24})`);
  assert.ok(pr71 < 60 && pg71 < 60 && pb71 < 65, `帧 71 末帧必须保持文字贴片，实得 (${pr71},${pg71},${pb71})`);
  assert.ok(pb72 > 150, `帧 72 不得残留文字贴片污染未换画区，b=${pb72}`);

  // 验证未换画区间（前段帧 10/23，后段帧 72/84）零移帧：与原 1080p 源文件同序号帧的白色标记块 x 位置逐像素一致（±0 帧漂移）。
  const markerCenterX = async (file: string, frameIndex: number): Promise<number> => {
    const { stdout } = await run("ffmpeg", [
      "-v", "error", "-i", file, "-vf", `select=eq(n\\,${frameIndex}),crop=1920:2:0:58`,
      "-vsync", "0", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ], { encoding: "buffer" });
    let sum = 0;
    let count = 0;
    for (let x = 0; x < 1920; x++) {
      if (stdout[x * 3]! > 200 && stdout[x * 3 + 1]! > 200 && stdout[x * 3 + 2]! > 200) {
        sum += x;
        count += 1;
      }
    }
    assert.ok(count >= 6, `第 ${frameIndex} 帧未找到白色帧标块`);
    return Math.round(sum / count);
  };
  for (const n of [10, 23, 72, 84]) {
    const origX = await markerCenterX(upload1080File, n);
    const outX = await markerCenterX(res.filePath, n);
    assert.ok(
      Math.abs(outX - origX) <= 1,
      `未换画第 ${n} 帧发生移帧：原片标记中心 x=${origX}，成片 x=${outX}（每帧移动 16px）`,
    );
  }

  // B) 可选仅替换区间烧录已有同源字幕（subtitles.windows）：
  //    - 同源字幕仅在 [1020, 2980]（帧 24..71）烧录，未换画区帧 12 与帧 82 绝不叠字；
  //    - 同样 4000ms 时长的异源字幕必须被严格拒绝（绝不自动拿相近时长字幕）。
  const approveSubFor = (target: RevisionRef, cueText: string, idSuffix: string) => {
    const rec = registerSubtitle(
      h.db,
      h.now,
      h.scope,
      requireWork(h.db, h.ownerId, h.conversationId, h.workId),
      target,
      {
        format: "subtitles",
        source: target,
        alignment: "local_asr",
        stylePreset: "clean_bottom",
        cues: [
          { id: `s1-${idSuffix}`, startMs: 100, endMs: 900, text: cueText },
          { id: `s2-${idSuffix}`, startMs: 1100, endMs: 2800, text: cueText },
          { id: `s3-${idSuffix}`, startMs: 3100, endMs: 3800, text: cueText },
        ],
      },
      null,
    );
    const rev = h.service.readRevision(h.ownerId, rec.artifact.artifactId, rec.artifact.revisionId);
    const binding = JSON.parse(
      (h.db.prepare("SELECT creation_binding_json FROM artifact_revisions WHERE id = ?").get(rev.revisionId) as { creation_binding_json: string }).creation_binding_json,
    ) as { groupId: string; itemId: string };
    recordReviewConfirmation(h.db, h.now, h.scope, {
      workId: h.workId,
      groupId: binding.groupId,
      action: "approve",
      items: [{ itemId: binding.itemId, source: { kind: "artifact_revision", artifactId: rev.artifactId, revisionId: rev.revisionId, digest: rev.digest } }],
    }, { kind: "pi_tool", sourceId: `approve-win-${idSuffix}` });
    return { artifactId: rev.artifactId, revisionId: rev.revisionId };
  };

  const sameSourceSub = approveSubFor({ artifactId: upload1080.artifactId, revisionId: upload1080.revisionId }, "████████████", "same");
  const otherSourceSub = approveSubFor({ artifactId: other4s.artifactId, revisionId: other4s.revisionId }, "████████████", "other");

  const winIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: upload1080.artifactId, revisionId: upload1080.revisionId },
    pictureReplacements: [{
      startMs: 1020,
      endMs: 2980,
      source: { artifactId: broll1080.artifactId, revisionId: broll1080.revisionId },
    }],
    subtitles: {
      track: sameSourceSub,
      mode: "burn_in",
      windows: [{ startMs: 1020, endMs: 2980 }],
    },
  });
  const winRes = await h.executeRender(winIntent);
  assert.equal(winRes.run.state, "succeeded", winRes.run.issue?.message);
  assert.equal(winRes.qcReceipt?.audioMode, "stream_copy", "仅替换区间烧录同源字幕不应破坏无损音轨复制");
  // 替换区帧 40 底部绿幕上应烧出亮白同源字幕；未换画区帧 12（s1 句内）与帧 82（s3 句内）在原片白条上方 y=840..930 保持纯净蓝底、绝不叠字。
  const { stdout: winInBand } = await run("ffmpeg", [
    "-v", "error", "-i", winRes.filePath!, "-vf", "select=eq(n\\,40),crop=1200:180:360:860",
    "-vsync", "0", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-",
  ], { encoding: "buffer" });
  let winBright = 0;
  for (let i = 0; i < winInBand.length; i++) if (winInBand[i]! > 190) winBright++;
  assert.ok(winBright > 200, `替换区间内（帧 40）应烧录同源字幕，实测亮像素=${winBright}`);
  // 与原片帧 12 / 82 在整个底部区 (y=860..1040) 对比亮像素增量：若窗口外误烧了 s1/s3 字幕，亮像素会显著增加。
  for (const outFrame of [12, 82]) {
    const countBright = async (file: string) => {
      const { stdout } = await run("ffmpeg", [
        "-v", "error", "-i", file, "-vf", `select=eq(n\\,${outFrame}),crop=1200:180:360:860`,
        "-vsync", "0", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-",
      ], { encoding: "buffer" });
      let c = 0;
      for (let i = 0; i < stdout.length; i++) if (stdout[i]! > 190) c++;
      return c;
    };
    const origBright = await countBright(upload1080File);
    const outBright = await countBright(winRes.filePath!);
    assert.ok(
      Math.abs(outBright - origBright) < 120,
      `未换画区第 ${outFrame} 帧不得叠烧同源字幕（origBright=${origBright}, outBright=${outBright}）`,
    );
  }

  // 异源但同样 4000ms 的字幕轨必须被拒绝，绝不按相近时长自动配对。
  const wrongSourceIntent = patchEdit(h.db, h.production.blobs, h.scope, {
    action: "patch",
    workId: h.workId,
    sourceVideo: { artifactId: upload1080.artifactId, revisionId: upload1080.revisionId },
    pictureReplacements: [{
      startMs: 1020,
      endMs: 2980,
      source: { artifactId: broll1080.artifactId, revisionId: broll1080.revisionId },
    }],
    subtitles: {
      track: otherSourceSub,
      mode: "burn_in",
      windows: [{ startMs: 1020, endMs: 2980 }],
    },
  });
  const wrongProbes = await probeRenderInputs(h.db, h.production.blobs, h.scope, wrongSourceIntent);
  assert.throws(
    () => h.production.admitLocalRender(
      h.ownerId,
      h.conversationId,
      h.db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(h.conversationId) as { requestId: string; messageId: string },
      wrongSourceIntent,
      wrongProbes,
    ),
    /字幕|来源|音源/,
  );
});

test("P1-7：混剪 FFmpeg 线程与内存边界回归——有界线程、单流重定时无 split 缓存、遮罩贴片按帧门控不整片转 RGBA", async (t) => {
  // 1) 线程数解析：默认 2（匹配 2 CPU / 2 GiB 容器），支持显式/环境变量覆盖并拒绝非法值。
  assert.equal(resolveLocalRenderThreads(undefined, {}), 2);
  assert.equal(resolveLocalRenderThreads(undefined, { FRAME_FFMPEG_THREADS: "4" }), 4);
  assert.equal(resolveLocalRenderThreads(3, { FRAME_FFMPEG_THREADS: "8" }), 3);
  assert.equal(resolveLocalRenderThreads(undefined, { FRAME_FFMPEG_THREADS: "0" }), 2);
  assert.equal(resolveLocalRenderThreads(undefined, { FRAME_FFMPEG_THREADS: "99" }), 2);
  assert.equal(resolveLocalRenderThreads(undefined, { FRAME_FFMPEG_THREADS: "abc" }), 2);

  // 2) 多区间 timeAnchors 必须走单条分段线性 setpts 流水线，杜绝 split=N 全段帧缓存。
  const retimeChain = buildRetimedSourceFilter(
    3,
    "vr3",
    500,
    [
      { sourceMs: 0, targetMs: 0 },
      { sourceMs: 2500, targetMs: 1800 },
      { sourceMs: 5200, targetMs: 4200 },
      { sourceMs: 7500, targetMs: 6000 },
    ],
    [43, 58, 43],
    24,
  );
  assert.ok(!retimeChain.includes("split="), `多段重定时不得包含 split= 全片缓存：${retimeChain}`);
  assert.ok(!retimeChain.includes("concat="), `多段重定时不得包含 concat=：${retimeChain}`);
  assert.ok(retimeChain.includes("if(lt(T,"), "多段重定时应使用分段线性 setpts 表达式");
  assert.ok(retimeChain.includes("trim=end_frame=144"), "多段重定时仍须精确锁定总帧数 144");

  // 3) 移动 blur_mask 贴片：主视频保持 yuv420p，gblur 须带 enable 帧门控，遮罩画布为 gray，静态尺寸先 scale 再 loop。
  const dir = await mkdtemp(path.join(tmpdir(), "p1-scale-guard-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const addedInputs: string[] = [];
  const patchFilters = await buildVisualPatchOverlayFilters(
    "vconcat",
    [{
      kind: "blur_mask",
      startMs: 20_000,
      endMs: 32_000,
      blurStrength: 14,
      feather: 0.18,
      keyframes: [
        { timeMs: 20_000, x: 0.15, y: 0.15, width: 0.22, height: 0.14 },
        { timeMs: 32_000, x: 0.55, y: 0.30, width: 0.22, height: 0.14 },
      ],
    }],
    "vout",
    {
      width: 1920,
      height: 1080,
      fps: 24,
      totalDurationMs: 90_000,
      totalFrames: 2160,
      attemptDir: dir,
      addImageInput: (filePath) => {
        addedInputs.push(filePath);
        return 14 + addedInputs.length - 1;
      },
      imageSlotToInputIndex: () => 0,
    },
  );
  const joined = patchFilters.join(";");
  assert.ok(patchFilters[0]!.includes("format=yuv420p"), "主视频流应保持 yuv420p 不整片转 RGBA");
  assert.ok(joined.includes("gblur=sigma=14.00:enable='between(n,480,767)'"), "gblur 必须按贴片帧区间门控");
  assert.ok(joined.includes("format=gray[vp_0_acanvas]"), "遮罩画布应使用单通道 gray");
  assert.ok(joined.includes("format=rgba,scale=424:152,loop=-1:1:0"), "固定尺寸遮罩应先 scale 再 loop");

  // 4) 核验 LocalRenderPort.submitMixed 真实传给 ffmpeg 的线程参数（每输入 -threads 1 + 滤镜/编码受控线程 + 保留 CRF 18 High）。
  const capturedArgsFile = path.join(dir, "captured-args.json");
  const fakeFfmpeg = path.join(dir, "capture-ffmpeg.mjs");
  const realFfmpeg = process.env.FFMPEG_PATH || "ffmpeg";
  const { chmod, readFile, writeFile: writeFileFs } = await import("node:fs/promises");
  await writeFileFs(
    fakeFfmpeg,
    `#!/usr/bin/env node\nimport { spawnSync } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nif (args.includes("-filter_complex")) writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(args));\nconst res = spawnSync(${JSON.stringify(realFfmpeg)}, args, { stdio: "inherit" });\nprocess.exit(res.status ?? 1);\n`,
    "utf8",
  );
  await chmod(fakeFfmpeg, 0o755);

  const clipFile = path.join(dir, "clip2s.mp4");
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=c=#336699:s=320x180:r=24:d=2",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", clipFile,
  ]);

  const rtDir = await mkdtemp(path.join(tmpdir(), "p1-argv-rt-"));
  const runtime = await buildLocalRuntime(rtDir, (blobs, db) => new LocalRenderPort(
    db, blobs, () => "2026-12-17T04:00:00.000Z", { workRoot: path.join(rtDir, "work"), ffmpegPath: fakeFfmpeg, ffmpegThreads: 2 },
  ));
  t.after(async () => {
    await runtime.close();
    await rm(rtDir, { recursive: true, force: true });
  });
  const ownerId = "local-owner";
  const now = "2026-12-17T04:00:00.000Z";
  const convId = runtime.service.createConversation(ownerId, { commandId: "conv-p1-7", title: "线程校验" }).conversation.id;
  const scope = { ownerId, conversationId: convId };
  const { workId } = seedConfirmedWork(runtime.database, now, scope);
  const req = runtime.database.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(convId) as { requestId: string; messageId: string };
  const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convId, clipFile, "video/mp4", 2000);
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
  ).run("clip-t", convId, ownerId, "clip-t", "video", nextSeq(runtime.database, "artifacts", convId), now, now);
  const rev = insertRevision(
    runtime.database, now, getArtifactRow(runtime.database, ownerId, "clip-t")!, null,
    { title: "clip-t", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 2000 } },
    null, "user_upload",
  );
  const intent = directEdit(runtime.database, scope, {
    action: "direct",
    workId,
    clips: [{ source: { artifactId: "clip-t", revisionId: rev.id }, startMs: 0, endMs: 2000 }],
  });
  const probes = await probeRenderInputs(runtime.database, runtime.production!.blobs, scope, intent);
  const receipt = runtime.production!.admitLocalRender(ownerId, convId, req, intent, probes);
  for (let i = 0; i < 10; i++) {
    const latest = runtime.service.getRun(ownerId, receipt.run.id);
    if (latest.state === "succeeded" || latest.state === "failed") {
      assert.equal(latest.state, "succeeded", latest.issue?.message);
      break;
    }
    await runtime.worker!.pollOnce();
  }
  const captured = JSON.parse(await readFile(capturedArgsFile, "utf8")) as string[];
  const filterIdx = captured.indexOf("-filter_complex");
  const cvIdx = captured.indexOf("-c:v");
  assert.equal(captured[captured.indexOf("-filter_threads") + 1], "2");
  assert.equal(captured[captured.indexOf("-filter_complex_threads") + 1], "2");
  const firstInputIdx = captured.indexOf("-i");
  assert.ok(firstInputIdx > 1 && firstInputIdx < filterIdx);
  assert.equal(captured[firstInputIdx - 2], "-threads");
  assert.equal(captured[firstInputIdx - 1], "1");
  assert.equal(captured[cvIdx + 1], "libx264");
  assert.equal(captured[cvIdx + 2], "-threads");
  assert.equal(captured[cvIdx + 3], "2");
  assert.equal(captured[captured.indexOf("-crf") + 1], "18");
  assert.equal(captured[captured.indexOf("-profile:v") + 1], "high");
});
