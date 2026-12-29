import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  clampDelogoBoxPx,
  validateVisualPatches,
} from "../src/server/agent/finishing-transforms.js";
import { validateMusicTiming } from "../src/server/agent/music-timeline.js";
import { directEdit, patchEdit } from "../src/server/agent/source-edit.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { verifiedCoverage } from "../src/server/agent/qc/effect-verification.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { MixedConcatVisualPatch } from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { admitLocalIntent } from "./helpers/tool-args.js";

const run = promisify(execFile);

async function measureRegionMeanY(
  filePath: string,
  timeSec: number,
  crop: { x: number; y: number; w: number; h: number },
): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v", "error",
      "-ss", String(timeSec),
      "-i", filePath,
      "-frames:v", "1",
      "-vf", `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},format=gray`,
      "-f", "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(stdout.length, crop.w * crop.h);
  let sum = 0;
  for (let i = 0; i < stdout.length; i++) sum += stdout[i]!;
  return sum / stdout.length;
}

test("delogo_mask 参数校验与 yuv420p 2px 边界安全内缩", () => {
  // 贴边右下角（x+w=1, y+h=1）与贴边左上角（x=0, y=0）均严格内缩到 [2, W-2]×[2, H-2]
  const bottomRight = clampDelogoBoxPx(0.84 * 1280, 0.90 * 720, 0.16 * 1280, 0.10 * 720, 1280, 720);
  assert.ok(bottomRight.dx >= 2 && bottomRight.dy >= 2);
  assert.ok(bottomRight.dx + bottomRight.dw <= 1280 - 2);
  assert.ok(bottomRight.dy + bottomRight.dh <= 720 - 2);

  const topLeft = clampDelogoBoxPx(0, 0, 80, 32, 1280, 720);
  assert.equal(topLeft.dx, 2);
  assert.equal(topLeft.dy, 2);

  // 合法 delogo_mask 通过校验
  assert.doesNotThrow(() =>
    validateVisualPatches(
      [
        {
          kind: "delogo_mask",
          startMs: 0,
          endMs: 441_000,
          keyframes: [{ timeMs: 0, x: 0.84, y: 0.90, width: 0.16, height: 0.10 }],
        },
      ],
      1280,
      720,
      441_000,
      { fps: 24 },
    ),
  );

  // delogo_mask 拒绝 blurStrength / rotationDeg / text 等不适用字段
  assert.throws(
    () =>
      validateVisualPatches(
        [
          {
            kind: "delogo_mask",
            startMs: 0,
            endMs: 2000,
            blurStrength: 10,
            keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }],
          },
        ],
        640,
        360,
        2000,
      ),
    /无痕去水印遮罩（delogo_mask）/,
  );
  assert.throws(
    () =>
      validateVisualPatches(
        [
          {
            kind: "delogo_mask",
            startMs: 0,
            endMs: 2000,
            keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1, rotationDeg: 10 }],
          },
        ],
        640,
        360,
        2000,
      ),
    /不支持旋转角/,
  );
});

test("delogo_mask 真实 FFmpeg 渲染：贴边静态水印与移动水印无痕消除且通过效果核验", { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-delogo-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 合成 2 秒 640×360 暗灰底视频：
  // 1) 右下角贴边亮白水印（x=538..640, y=324..360，正好对应归一化 x=0.84, y=0.90, w=0.16, h=0.10）
  // 2) 中上方移动亮白水印（从 x=80 线性移到 x=260，y=48..84）
  const srcVideo = path.join(dir, "watermarked.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi",
    "-i",
    "color=c=#282828:s=640x360:r=24:d=2,"
    + "drawbox=x=548:y=332:w=80:h=22:color=white:t=fill,"
    + "drawbox=x='80+90*t':y=48:w=44:h=28:color=white:t=fill",
    "-f", "lavfi",
    "-i", "anullsrc=r=48000:cl=stereo:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
    srcVideo,
  ]);

  // 确认源片右下角水印区域确实显著偏亮，背景区域偏暗
  const srcCornerY = await measureRegionMeanY(srcVideo, 0.5, { x: 554, y: 336, w: 60, h: 14 });
  const srcBgY = await measureRegionMeanY(srcVideo, 0.5, { x: 100, y: 180, w: 80, h: 40 });
  assert.ok(srcCornerY > 180, `源片角落水印亮度应较高，实际=${srcCornerY}`);
  assert.ok(srcBgY < 80, `源片背景亮度应较低，实际=${srcBgY}`);

  const scope = {
    ownerId: "local-owner",
    conversationId: runtime.service.createConversation("local-owner", {
      commandId: "delogo-conv",
      title: "delogo",
    }).conversation.id,
  };
  const work = seedConfirmedWork(runtime.database, "2026-12-28T00:00:00.000Z", scope);
  const blob = await runtime.production!.blobs.persistFromFileAsync(
    scope.ownerId,
    scope.conversationId,
    srcVideo,
    "video/mp4",
    2000,
  );

  const patches: [MixedConcatVisualPatch, ...MixedConcatVisualPatch[]] = [
    {
      id: "corner-delogo",
      kind: "delogo_mask",
      startMs: 0,
      endMs: 2000,
      keyframes: [{ timeMs: 0, x: 0.84, y: 0.90, width: 0.16, height: 0.10 }],
    },
    {
      id: "moving-delogo",
      kind: "delogo_mask",
      startMs: 0,
      endMs: 2000,
      keyframes: [
        { timeMs: 0, x: 72 / 640, y: 40 / 360, width: 64 / 640, height: 44 / 360 },
        { timeMs: 2000, x: 252 / 640, y: 40 / 360, width: 64 / 640, height: 44 / 360 },
      ],
    },
  ];

  const { run: admitted } = await admitLocalIntent(runtime, scope, {
    workId: work.workId,
    title: "去水印测试",
    scope: "delogo_mask 端到端",
    purpose: "production",
    inputSources: [],
    reviewInputs: [work.reviewInput],
    outputTarget: finalVideoTarget(),
    operations: [
      {
        kind: "render",
        model: null,
        operationId: "render",
        outputSlot: "final",
        maxCreateAttempts: 1,
        inputs: [{ kind: "blob", blobId: blob.id, digest: blob.digest }],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["seg-1"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
          visualPatches: patches,
        },
      },
    ],
    finalOutput: { operationId: "render", outputSlot: "final" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  });

  for (let i = 0; i < 12 && runtime.service.getRun(scope.ownerId, admitted.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const completed = runtime.service.getRun(scope.ownerId, admitted.id);
  assert.equal(completed.state, "succeeded", JSON.stringify(completed.operations));

  const outRef = completed.outputRevisions.at(-1)!;
  const { content } = runtime.service.readRevision(scope.ownerId, outRef.artifactId, outRef.revisionId);
  assert.equal(content.format, "media");
  const outPath = runtime.service.readBlob(scope.ownerId, content.blobId).path;

  // 1) 右下角贴边水印被边缘插值擦除，亮度回落至背景灰阶
  const outCornerY = await measureRegionMeanY(outPath, 0.5, { x: 554, y: 336, w: 60, h: 14 });
  const outBgY = await measureRegionMeanY(outPath, 0.5, { x: 100, y: 180, w: 80, h: 40 });
  assert.ok(outCornerY < 75, `去水印后角落亮度应接近背景，实际=${outCornerY}`);
  assert.ok(Math.abs(outBgY - srcBgY) < 4, `区域外背景亮度应保持不变，before=${srcBgY}, after=${outBgY}`);

  // 2) 移动水印在 t=1.0s（x ≈ 170）处同样被擦除
  const outMovingY = await measureRegionMeanY(outPath, 1.0, { x: 174, y: 52, w: 32, h: 18 });
  assert.ok(outMovingY < 85, `移动去水印位置亮度应接近背景，实际=${outMovingY}`);

  // 3) 旁路效果核验确认贴片生效且贴片区外零污染
  const opRow = runtime.database
    .prepare("SELECT detail FROM production_attempt_outputs ORDER BY rowid DESC LIMIT 1")
    .get() as { detail: string } | undefined;
  assert.ok(opRow?.detail);
  const receipt = parseFinishingQcReceipt(opRow.detail);
  assert.ok(receipt?.effectVerification);
  assert.equal(receipt.effectVerification.unexpected.length, 0);
  assert.ok(
    verifiedCoverage(receipt.effectVerification, { kind: "patch", index: 0, requested: [0, 48] }),
    `静态贴边 delogo_mask 应通过全帧效果核验：${JSON.stringify(receipt.effectVerification)}`,
  );
});

test("长片本地编辑（7:21 = 441s <= 30 分钟）：mixed_concat / direct / patch / 非循环配乐放行，timed_narrated_concat 与 repeat 配乐仍守 120s 边界", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-longform-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1) Schema 校验：441_000ms mixed_concat 合法，timed_narrated_concat 仍拒 120_001ms
  const checkRender = validatorFor("RenderParameters");
  assert.ok(
    checkRender({
      assembly: "mixed_concat",
      format: "mp4",
      width: 1280,
      height: 720,
      fps: 24,
      segmentIds: ["seg-long"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 441_000, originalGain: 1 }],
      visualPatches: [
        {
          kind: "delogo_mask",
          startMs: 0,
          endMs: 441_000,
          keyframes: [{ timeMs: 0, x: 0.84, y: 0.90, width: 0.16, height: 0.10 }],
        },
      ],
    }).ok,
  );
  assert.ok(
    !checkRender({
      assembly: "timed_narrated_concat",
      format: "mp4",
      width: 1280,
      height: 720,
      fps: 24,
      narrationInputSlot: 1,
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 120_001 }],
    }).ok,
  );

  // 2) 非循环配乐在 7:21 长片上放行（300s 起播），repeat: true 超 120s 仍拒绝
  assert.doesNotThrow(() =>
    validateMusicTiming(
      {
        inputSlot: 1,
        sourceStartMs: 0,
        sourceDurationMs: 120_000,
        playDurationMs: 120_000,
        timelineStartMs: 300_000,
        repeat: false,
        gain: 0.25,
        fadeInMs: 500,
        fadeOutMs: 500,
        duckUnderNarration: false,
      },
      441_000,
    ),
  );
  assert.throws(
    () =>
      validateMusicTiming(
        {
          inputSlot: 1,
          sourceStartMs: 0,
          sourceDurationMs: 30_000,
          playDurationMs: 180_000,
          timelineStartMs: 0,
          repeat: true,
          gain: 0.25,
          fadeInMs: 0,
          fadeOutMs: 0,
          duckUnderNarration: false,
        },
        441_000,
      ),
    /120 秒/,
  );

  // 3) directEdit / patchEdit 受理 7:21（441_000ms）独立视频并拒绝 >30 分钟（1_800_001ms）
  const scope = {
    ownerId: "local-owner",
    conversationId: runtime.service.createConversation("local-owner", {
      commandId: "longform-conv",
      title: "longform",
    }).conversation.id,
  };
  const work = seedConfirmedWork(runtime.database, "2026-12-28T00:00:00.000Z", scope);
  const srcVideo = path.join(dir, "tiny.mp4");
  await run("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", "color=black:s=640x360:r=24:d=1",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
    srcVideo,
  ]);
  const longBlob = await runtime.production!.blobs.persistFromFileAsync(
    scope.ownerId,
    scope.conversationId,
    srcVideo,
    "video/mp4",
    441_000,
  );
  const tooLongBlob = await runtime.production!.blobs.persistFromFileAsync(
    scope.ownerId,
    scope.conversationId,
    srcVideo,
    "video/mp4",
    1_800_001,
  );
  const now = "2026-12-28T00:00:00.000Z";
  let nextArtifactSeq = 10;
  const seedMediaArtifact = (id: string, revId: string, blobRow: typeof longBlob, durationMs: number) => {
    runtime.database
      .prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'video', ?, ?, 1, ?, ?, ?)`,
      )
      .run(id, scope.conversationId, scope.ownerId, id, work.workId, revId, nextArtifactSeq++, now, now);
    runtime.database
      .prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES (?, ?, 1, ?, ?, 'user_upload', ?)`,
      )
      .run(
        revId,
        id,
        blobRow.digest,
        JSON.stringify({
          format: "media",
          blobId: blobRow.id,
          mimeType: "video/mp4",
          sizeBytes: blobRow.size_bytes,
          durationMs,
          width: 1280,
          height: 720,
        }),
        now,
      );
  };
  seedMediaArtifact("art-long", "rev-long", longBlob, 441_000);
  seedMediaArtifact("art-toolong", "rev-toolong", tooLongBlob, 1_800_001);

  const directProj = directEdit(runtime.database, scope, {
    action: "direct",
    workId: work.workId,
    clips: [{ source: { artifactId: "art-long", revisionId: "rev-long" }, startMs: 0, endMs: 441_000 }],
    visualPatches: [
      {
        kind: "delogo_mask",
        startMs: 0,
        endMs: 441_000,
        keyframes: [{ timeMs: 0, x: 0.84, y: 0.90, width: 0.16, height: 0.10 }],
      },
    ],
  });
  assert.equal(directProj.operations[0]!.parameters.assembly, "mixed_concat");

  const patchProj = patchEdit(runtime.database, runtime.production!.blobs, scope, {
    action: "patch",
    workId: work.workId,
    sourceVideo: { artifactId: "art-long", revisionId: "rev-long" },
    visualPatches: [
      {
        kind: "delogo_mask",
        startMs: 0,
        endMs: 441_000,
        keyframes: [{ timeMs: 0, x: 0.84, y: 0.90, width: 0.16, height: 0.10 }],
      },
    ],
  });
  assert.equal(patchProj.operations[0]!.parameters.assembly, "mixed_concat");

  assert.throws(
    () =>
      patchEdit(runtime.database, runtime.production!.blobs, scope, {
        action: "patch",
        workId: work.workId,
        sourceVideo: { artifactId: "art-toolong", revisionId: "rev-toolong" },
        visualPatches: [
          {
            kind: "delogo_mask",
            startMs: 0,
            endMs: 1000,
            keyframes: [{ timeMs: 0, x: 0.84, y: 0.90, width: 0.16, height: 0.10 }],
          },
        ],
      }),
    /30 分钟/,
  );
});
