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
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { frozenEdit } from "../src/server/agent/remix.js";
import {
  directEdit,
  formatDirectEditTitle,
  patchEdit,
  patchSourceRevisionIds,
  recutEdit,
} from "../src/server/agent/source-edit.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { MediaContent, RevisionRef, ToolEditVideo, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);

/** 按秒采样帧均值 RGB，验证成片指定时间点的真实画面色彩。 */
async function sampleRgbAt(file: string, seconds: number): Promise<[number, number, number]> {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", seconds.toFixed(3), "-i", file, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { encoding: "buffer" },
  );
  assert.equal(stdout.length, 3, `在 ${seconds}s 未抽到像素`);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

/** 用过零率估算指定时间段单声道音频主频（Hz），用于实测原声/旁白/配乐留存与替换。 */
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

test("第一批：直剪标题=作品名+时长；patch 准确时点/某镜换画面保留原声旁白配乐字幕、只换音乐、保留版本并校验归属越界", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-finishing-patch-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-15T12:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "conv-patch", title: "后期局部修补" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  db.prepare("UPDATE works SET title = ? WHERE id = ?").run("城市晨跑纪录", workId);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conversationId) as { requestId: string; messageId: string };

  const seedMedia = async (
    id: string,
    file: string,
    mimeType: "video/mp4" | "audio/wav" | "image/png",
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

  // 构造真实媒体：
  // - shotA (4s 红色 + 440Hz 原声)
  // - shotB (3s 绿色 + 660Hz 原声)
  // - brollBlue (4s 纯蓝 + 1000Hz 声音，用于验证换画面时保留原声而非替换成 1000Hz)
  // - bgm1 (7s 220Hz), bgm2 (7s 880Hz), narration (2s 330Hz), stillImg (PNG 黄色)
  const fileA = path.join(dir, "shotA.mp4");
  const fileB = path.join(dir, "shotB.mp4");
  const fileBlue = path.join(dir, "brollBlue.mp4");
  const fileBgm1 = path.join(dir, "bgm1.wav");
  const fileBgm2 = path.join(dir, "bgm2.wav");
  const fileNarr = path.join(dir, "narr.wav");
  const fileImg = path.join(dir, "still.png");

  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#e02020:s=640x360:r=24:d=4", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", fileA]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#20c040:s=640x360:r=24:d=3", "-f", "lavfi", "-i", "sine=f=660:r=48000:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", fileB]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#2050f0:s=640x360:r=24:d=4", "-f", "lavfi", "-i", "sine=f=1000:r=48000:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", fileBlue]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=f=220:r=48000:d=7", fileBgm1]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=f=880:r=48000:d=7", fileBgm2]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=f=330:r=48000:d=2", fileNarr]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=#f0d020:s=640x360:d=1", "-frames:v", "1", fileImg]);

  const shotA = await seedMedia("shot-a", fileA, "video/mp4", 4000);
  const shotB = await seedMedia("shot-b", fileB, "video/mp4", 3000);
  const brollBlue = await seedMedia("broll-blue", fileBlue, "video/mp4", 4000);
  const bgm1 = await seedMedia("bgm-1", fileBgm1, "audio/wav", 7000);
  const bgm2 = await seedMedia("bgm-2", fileBgm2, "audio/wav", 7000);
  const narr = await seedMedia("narr-1", fileNarr, "audio/wav", 2000);
  const stillImg = await seedMedia("still-img", fileImg, "image/png", null);

  // 为 shotA 登记并认可一条不带词边界的字幕（0–4000ms），验证中段换画面不会误报“字幕跨过剪点”。
  const subReceipt = registerSubtitle(db, now, scope, requireWork(db, ownerId, conversationId, workId), { artifactId: shotA.artifactId, revisionId: shotA.revisionId }, {
    format: "subtitles",
    source: { artifactId: shotA.artifactId, revisionId: shotA.revisionId },
    alignment: "local_asr",
    stylePreset: "clean_bottom",
    cues: [{ id: "c1", startMs: 200, endMs: 3600, text: "清晨穿过林荫大道开始晨跑。" }],
  }, null);
  const subRev = service.readRevision(ownerId, subReceipt.artifact.artifactId, subReceipt.artifact.revisionId);
  const subBinding = JSON.parse(
    (db.prepare("SELECT creation_binding_json FROM artifact_revisions WHERE id = ?").get(subRev.revisionId) as { creation_binding_json: string }).creation_binding_json,
  ) as { groupId: string; itemId: string };
  recordReviewConfirmation(db, now, scope, {
    workId,
    groupId: subBinding.groupId,
    action: "approve",
    items: [{ itemId: subBinding.itemId, source: { kind: "artifact_revision", artifactId: subRev.artifactId, revisionId: subRev.revisionId, digest: subRev.digest } }],
  }, { kind: "pi_tool", sourceId: "approve-sub" });

  const submit = async (intent: ToolRenderProject, parentRunId?: string) => {
    const probes = await probeRenderInputs(db, production.blobs, scope, intent);
    const receipt = production.admitLocalRender(ownerId, conversationId, request, intent, probes, parentRunId);
    for (let i = 0; i < 12 && service.getRun(ownerId, receipt.run.id).state !== "succeeded"; i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(ownerId, receipt.run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const ref = done.outputRevisions.at(-1)!;
    const rev = service.readRevision(ownerId, ref.artifactId, ref.revisionId);
    assert.ok(rev.content.format === "media");
    return {
      runId: done.id,
      artifactId: ref.artifactId,
      revisionId: ref.revisionId,
      revisionNumber: rev.revisionNumber,
      file: service.readBlob(ownerId, rev.content.blobId).path,
    };
  };

  // 1) 直剪标题必须为「作品名 · 时长」
  const directIntent = directEdit(db, scope, {
    action: "direct",
    workId,
    clips: [
      { source: { artifactId: shotA.artifactId, revisionId: shotA.revisionId }, startMs: 0, endMs: 4000, gain: 0.9 },
      { source: { artifactId: shotB.artifactId, revisionId: shotB.revisionId }, startMs: 0, endMs: 3000, gain: 0.9 },
    ],
    music: { artifactId: bgm1.artifactId, revisionId: bgm1.revisionId },
    musicGain: 0.15,
    subtitles: { track: subReceipt.artifact, mode: "soft" },
  });
  assert.equal(directIntent.title, "城市晨跑纪录 · 7 秒");
  assert.equal(formatDirectEditTitle(db, scope, workId, 12500), "城市晨跑纪录 · 12.5 秒");
  const targetDecl = directIntent.operations[0]!.target.item;
  assert.equal(targetDecl.mode, "create");
  assert.equal(targetDecl.label, "城市晨跑纪录 · 7 秒");

  // 补充一路独立旁白到基础 mixed_concat（测试 patch 保留原声 + 旁白 + 配乐 + 字幕四件套）
  const baseOp = directIntent.operations[0]!;
  assert.equal(baseOp.parameters.assembly, "mixed_concat");
  const narrSlot = baseOp.inputs.push({ kind: "artifact_revision", artifactId: narr.artifactId, revisionId: narr.revisionId, digest: narr.digest }) - 1;
  directIntent.inputSources.push({ kind: "artifact_revision", artifactId: narr.artifactId, revisionId: narr.revisionId, digest: narr.digest });
  baseOp.parameters.narration = { inputSlot: narrSlot, timelineStartMs: 4500, gain: 0.85 };

  const v1 = await submit(directIntent);
  assert.equal(v1.revisionNumber, 1);

  // 2) 准确时点 [1000, 3000] 换画面（切在 shotA 中段）：
  //    - 校验 ToolEditVideo schema 通过
  //    - 保留原声 (440Hz，不变成替换素材的 1000Hz)、保留旁白、保留配乐、保留软字幕
  //    - 复用未变原素材（绝不拿 v1 成片当作输入）
  //    - 保留历史版本（同 artifact 升为 revision 2，v1 仍可读）
  const patchPictureArgs: Extract<ToolEditVideo, { action: "patch" }> = {
    action: "patch",
    runId: v1.runId,
    baseRevisionId: v1.revisionId,
    pictureReplacements: [
      {
        startMs: 1000,
        endMs: 3000,
        source: { artifactId: brollBlue.artifactId, revisionId: brollBlue.revisionId },
        sourceStartMs: 500,
      },
    ],
  };
  assert.deepEqual(validatorFor("ToolEditVideo")(patchPictureArgs), { ok: true });
  assert.deepEqual(patchSourceRevisionIds(patchPictureArgs), [brollBlue.revisionId]);

  {
    const brollBlueRef = { artifactId: brollBlue.artifactId, revisionId: brollBlue.revisionId };
    const mergedPatchArgs: typeof patchPictureArgs = {
      ...patchPictureArgs,
      pictureReplacements: [
        { startMs: 1000, endMs: 2000, source: brollBlueRef, sourceStartMs: 0 },
        { startMs: 2000, endMs: 3000, source: brollBlueRef, sourceStartMs: 1000 },
        { startMs: 5000, endMs: 6000, source: brollBlueRef, sourceStartMs: 2500 },
      ],
    };
    const replacedSegmentIndices = new Set<number>();
    const mergedIntent = patchEdit(db, production.blobs, scope, mergedPatchArgs, replacedSegmentIndices);
    const mergedOp = mergedIntent.operations[0]!;
    assert.equal(mergedOp.parameters.assembly, "mixed_concat");
    assert.equal(mergedOp.parameters.segments.length, 6); // [0-1000 shotA], [1000-3000 brollBlue], [3000-4000 shotA], [4000-5000 shotB], [5000-6000 brollBlue], [6000-7000 shotB]
    assert.deepEqual([...replacedSegmentIndices], [1, 4]);
    for (const outerIdx of [0, 2, 3, 5]) {
      assert.equal(replacedSegmentIndices.has(outerIdx), false);
    }
  }

  const v2Intent = patchEdit(db, production.blobs, scope, patchPictureArgs);
  // 兼容路由：recutEdit 对 patch 同样返回一致意图
  assert.deepEqual(recutEdit(db, production.blobs, scope, patchPictureArgs), v2Intent);
  const v2Op = v2Intent.operations[0]!;
  assert.equal(v2Op.parameters.assembly, "mixed_concat");
  assert.equal(v2Op.parameters.segments.length, 4); // [0-1000 shotA], [1000-3000 shotA audio + brollBlue pic], [3000-4000 shotA], [4000-7000 shotB]
  assert.ok(v2Op.parameters.narration, "旁白必须保留");
  assert.ok(v2Op.parameters.music, "配乐必须保留");
  assert.deepEqual(v2Op.parameters.subtitles?.track, subReceipt.artifact, "字幕必须保留");
  assert.ok(
    !v2Op.inputs.some(ref => ref.kind === "artifact_revision" && ref.revisionId === v1.revisionId),
    "绝不能把已混音成片 v1 重当输入",
  );
  assert.ok(
    v2Op.inputs.some(ref => ref.kind === "artifact_revision" && ref.revisionId === shotA.revisionId)
      && v2Op.inputs.some(ref => ref.kind === "artifact_revision" && ref.revisionId === shotB.revisionId),
    "必须直接复用未变原素材",
  );

  const v2 = await submit(v2Intent, v1.runId);
  assert.equal(v2.artifactId, v1.artifactId, "必须续版到同一产物");
  assert.equal(v2.revisionNumber, 2, "版本号递增为 2");
  // 验证真实像素：0.5s 红、2.0s 蓝（替换区）、3.5s 红、5.5s 绿
  const rgb05 = await sampleRgbAt(v2.file, 0.5);
  const rgb20 = await sampleRgbAt(v2.file, 2.0);
  const rgb35 = await sampleRgbAt(v2.file, 3.5);
  const rgb55 = await sampleRgbAt(v2.file, 5.5);
  assert.ok(rgb05[0] > 170 && rgb05[2] < 80, `0.5s 应为红色，实际 ${rgb05}`);
  assert.ok(rgb20[2] > 170 && rgb20[0] < 80, `2.0s 应为蓝色替换画面，实际 ${rgb20}`);
  assert.ok(rgb35[0] > 170 && rgb35[2] < 80, `3.5s 应恢复红色，实际 ${rgb35}`);
  assert.ok(rgb55[1] > 150 && rgb55[0] < 80, `5.5s 应保持第 2 镜绿色，实际 ${rgb55}`);
  // 验证 2.0s 仍是原声 440Hz（而非蓝片的 1000Hz）且软字幕轨存在
  const freq20 = await dominantFrequencyAt(v2.file, 1.5, 0.8);
  assert.ok(Math.abs(freq20 - 440) <= 35, `替换画面区间应保留原声 ~440Hz，实际 ${freq20}Hz`);
  const v2Facts = await probeVideoFile(v2.file);
  assert.equal(v2Facts.videoDurationMs, 7000);
  assert.ok(v2Facts.hasAudio);

  // 3) 只换音乐（基于 v2，原声置 0 + 新曲 bgm2 880Hz），同时验证旧曲 bgm1 已从输入槽剔除
  const swapMusicIntent = patchEdit(db, production.blobs, scope, {
    action: "patch",
    runId: v2.runId,
    baseRevisionId: v2.revisionId,
    originalGain: 0,
    narrationGain: 0,
    music: {
      source: { artifactId: bgm2.artifactId, revisionId: bgm2.revisionId },
      gain: 0.9,
      fadeInMs: 100,
      fadeOutMs: 100,
    },
  });
  const v3Op = swapMusicIntent.operations[0]!;
  assert.ok(
    !v3Op.inputs.some(ref => ref.kind === "artifact_revision" && ref.revisionId === bgm1.revisionId),
    "换掉的旧音乐槽必须回收",
  );
  assert.ok(
    v3Op.inputs.some(ref => ref.kind === "artifact_revision" && ref.revisionId === bgm2.revisionId),
    "新音乐槽必须进入输入",
  );
  const v3 = await submit(swapMusicIntent, v2.runId);
  assert.equal(v3.artifactId, v1.artifactId);
  assert.equal(v3.revisionNumber, 3);
  const freqMusic = await dominantFrequencyAt(v3.file, 2.0, 1.0);
  assert.ok(Math.abs(freqMusic - 880) <= 25, `只换音乐后应听到新曲 ~880Hz，实际 ${freqMusic}Hz`);
  // v1 / v2 / v3 全部版本保留可读
  assert.equal(service.readRevision(ownerId, v1.artifactId, v1.revisionId).revisionNumber, 1);
  assert.equal(service.readRevision(ownerId, v2.artifactId, v2.revisionId).revisionNumber, 2);
  assert.equal(service.readRevision(ownerId, v3.artifactId, v3.revisionId).revisionNumber, 3);

  // 4) 按镜号（shotIndex）换画面 + 无原声段支持静帧图片替换
  const frozenV3 = frozenEdit(db, production.blobs, ownerId, v3.runId, v3.revisionId)!;
  const lastShotIndex = frozenV3.view.segments.length;
  const swapShotIntent = patchEdit(db, production.blobs, scope, {
    action: "patch",
    runId: v3.runId,
    baseRevisionId: v3.revisionId,
    pictureReplacements: [
      { shotIndex: lastShotIndex, source: { artifactId: stillImg.artifactId, revisionId: stillImg.revisionId }, kenBurns: "zoom_in" },
    ],
  });
  const v4 = await submit(swapShotIntent, v3.runId);
  assert.equal(v4.revisionNumber, 4);
  const rgbLast = await sampleRgbAt(v4.file, 5.5);
  assert.ok(rgbLast[0] > 180 && rgbLast[1] > 160 && rgbLast[2] < 80, `末镜替换黄图后应为黄色，实际 ${rgbLast}`);

  // 5) 严格边界校验：归属越权、越界、时长不足、重叠、空改、有声段用图覆盖均明确拒绝
  const otherConv = service.createConversation("other-owner", { commandId: "conv-other", title: "他人会话" }).conversation.id;
  const otherClip = await seedMedia("other-vid", fileBlue, "video/mp4", 4000, { ownerId: "other-owner", conversationId: otherConv });

  // 跨用户/跨会话归属拒绝
  assert.throws(() => patchEdit(db, production.blobs, { ownerId: "other-owner", conversationId }, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId, music: null,
  }), { code: "NOT_FOUND" });
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
    pictureReplacements: [{ shotIndex: 1, source: { artifactId: otherClip.artifactId, revisionId: otherClip.revisionId } }],
  }), { code: "NOT_FOUND" });

  // 时点/镜号越界拒绝
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
    pictureReplacements: [{ startMs: 5000, endMs: 8000, source: { artifactId: brollBlue.artifactId, revisionId: brollBlue.revisionId } }],
  }), { code: "INVALID_INPUT" });
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
    pictureReplacements: [{ shotIndex: 9, source: { artifactId: brollBlue.artifactId, revisionId: brollBlue.revisionId } }],
  }), { code: "INVALID_INPUT" });

  // 替换素材时长不足拒绝
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
    pictureReplacements: [{ startMs: 0, endMs: 3000, source: { artifactId: brollBlue.artifactId, revisionId: brollBlue.revisionId }, sourceStartMs: 2000 }],
  }), { code: "INVALID_INPUT" });

  // 多个替换区间重叠拒绝
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
    pictureReplacements: [
      { startMs: 500, endMs: 2500, source: { artifactId: brollBlue.artifactId, revisionId: brollBlue.revisionId } },
      { startMs: 2000, endMs: 3500, source: { artifactId: brollBlue.artifactId, revisionId: brollBlue.revisionId } },
    ],
  }), { code: "INVALID_INPUT" });

  // 有声段保原声时拒绝静帧图片直接替换（不悄悄丢原声）
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
    pictureReplacements: [{ shotIndex: 1, source: { artifactId: stillImg.artifactId, revisionId: stillImg.revisionId } }],
  }), { code: "INVALID_INPUT" });

  // 音乐选区越界与无改动拒绝
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
    music: { source: { artifactId: bgm2.artifactId, revisionId: bgm2.revisionId }, sourceStartMs: 5000, sourceDurationMs: 3000 },
  }), { code: "INVALID_INPUT" });
  assert.throws(() => patchEdit(db, production.blobs, scope, {
    action: "patch", runId: v1.runId, baseRevisionId: v1.revisionId,
  }), { code: "INVALID_INPUT" });
});
