import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  getArtifactRow,
  insertRevision,
  normalizeOperationInputs,
} from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import {
  parseCreationState,
  recordWorkReviewConfirmation,
  requireWork,
} from "../src/server/agent/creative-work.js";
import { frame } from "../src/server/agent/cut-clock.js";
import { exportTimeline } from "../src/server/agent/edit-timeline.js";
import { retainedVideoMaterials } from "../src/server/agent/library-materials.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { frozenEdit, readTimeline, remixIntent } from "../src/server/agent/remix.js";
import { renderSlotRole, resolveRenderCanvas } from "../src/server/agent/render-inputs.js";
import { compileSelection, recutEdit } from "../src/server/agent/source-edit.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { newAgentId } from "../src/server/agent/util.js";
import { validatorFor } from "../src/server/agent/validate.js";
import { buildVisualNormalizeFilter } from "../src/server/agent/visual-normalize.js";
import type {
  EditCandidate,
  EditJob,
  EditSource,
  LocalRenderOperation,
  MixedConcatSegments,
  RevisionRef,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime, LOCAL_CATALOG } from "./helpers/native-render.js";
import { admitLocalIntent } from "./helpers/tool-args.js";

const run = promisify(execFile);
const NOW = "2026-10-28T00:00:00.000Z";

async function rgbAt(file: string, timeMs: number, x: number, y: number): Promise<[number, number, number]> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v", "error",
      "-ss", (timeMs / 1000).toFixed(3),
      "-i", file,
      "-vf", `format=rgb24,crop=1:1:${x}:${y}`,
      "-frames:v", "1",
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 64 * 1024 },
  );
  assert.equal(stdout.length, 3, `未能抽取 ${timeMs}ms (${x},${y}) 像素`);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

async function pcmMono(file: string): Promise<Float32Array> {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
}

function rmsWindow(samples: Float32Array, startMs: number, endMs: number): number {
  const from = Math.max(0, Math.floor(startMs * 48));
  const to = Math.min(samples.length, Math.floor(endMs * 48));
  assert.ok(to > from, `无效音频窗口 ${startMs}-${endMs}ms`);
  let sumSq = 0;
  for (let i = from; i < to; i++) sumSq += samples[i]! * samples[i]!;
  return Math.sqrt(sumSq / (to - from));
}

function toneMagnitude(samples: Float32Array, startMs: number, endMs: number, freqHz: number): number {
  const from = Math.max(0, Math.floor(startMs * 48));
  const to = Math.min(samples.length, Math.floor(endMs * 48));
  const n = to - from;
  assert.ok(n > 0);
  const w = (2 * Math.PI * freqHz) / 48000;
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const s = samples[from + i]!;
    re += s * Math.cos(w * i);
    im += s * Math.sin(w * i);
  }
  return Math.hypot(re, im) / n;
}

async function extractSrt(file: string): Promise<string> {
  const { stdout } = await run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:s:0", "-f", "srt", "pipe:1"]);
  return stdout;
}

async function seedVideoArtifact(
  runtime: Awaited<ReturnType<typeof buildLocalRuntime>>,
  scope: { ownerId: string; conversationId: string },
  filePath: string,
  title: string,
  width: number,
  height: number,
): Promise<EditSource> {
  const facts = await probeVideoFile(filePath);
  const blob = await runtime.production!.blobs.persistFromFileAsync(
    scope.ownerId,
    scope.conversationId,
    filePath,
    facts.mimeType,
    facts.videoDurationMs,
  );
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',NULL,0,?,?,?)",
  ).run(artifactId, scope.conversationId, scope.ownerId, title, nextSeq(runtime.database, "artifacts", scope.conversationId), NOW, NOW);
  const rev = insertRevision(
    runtime.database,
    NOW,
    getArtifactRow(runtime.database, scope.ownerId, artifactId)!,
    null,
    {
      title,
      kind: "video",
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: facts.mimeType,
        durationMs: facts.videoDurationMs,
        upload: { fileName: `${title}.mp4`, sizeBytes: blob.size_bytes, rights: "owned_or_licensed", hasAudio: facts.hasAudio },
      },
    },
    null,
    "user_upload",
  );
  return {
    ref: { artifactId, revisionId: rev.id },
    name: title,
    digest: blob.digest,
    blobId: blob.id,
    previewBlobId: blob.id,
    durationMs: facts.videoDurationMs,
    hasAudio: facts.hasAudio,
    width,
    height,
  };
}

function seedApprovedSubtitle(
  runtime: Awaited<ReturnType<typeof buildLocalRuntime>>,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  source: RevisionRef,
  cues: [{ id: string; startMs: number; endMs: number; text: string }, ...{ id: string; startMs: number; endMs: number; text: string }[]],
  words: { text: string; offsetMs: number; durationMs: number }[],
): RevisionRef {
  const work = requireWork(runtime.database, scope.ownerId, scope.conversationId, workId);
  const receipt = registerSubtitle(
    runtime.database,
    NOW,
    scope,
    work,
    source,
    {
      format: "subtitles",
      source,
      stylePreset: "clean_bottom",
      alignment: "local_asr",
      words,
      cues,
    },
    null,
  );
  const revRow = runtime.database.prepare("SELECT digest, creation_binding_json FROM artifact_revisions WHERE artifact_id=? AND id=?")
    .get(receipt.artifact.artifactId, receipt.artifact.revisionId) as { digest: string; creation_binding_json: string };
  const binding = JSON.parse(revRow.creation_binding_json) as { groupId: string; itemId: string };
  const msgId = newAgentId("msg");
  insertMessage(runtime.database, NOW, {
    id: msgId,
    ownerId: scope.ownerId,
    conversationId: scope.conversationId,
    requestId: null,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "认可字幕",
    target: null,
    createdSeq: nextSeq(runtime.database, "messages", scope.conversationId),
    references: emptyReferences(),
  });
  recordWorkReviewConfirmation(
    runtime.database,
    NOW,
    scope,
    {
      workId,
      groupId: binding.groupId,
      items: [{
        itemId: binding.itemId,
        source: { kind: "artifact_revision", ...receipt.artifact, digest: revRow.digest },
      }],
      action: "approve",
    },
    { kind: "user_message", messageId: msgId },
  );
  return receipt.artifact;
}

async function runToolRenderToSuccess(
  runtime: Awaited<ReturnType<typeof buildLocalRuntime>>,
  scope: { ownerId: string; conversationId: string },
  intent: ToolRenderProject,
) {
  const verdict = validatorFor("ToolRenderProject")(intent);
  assert.ok(verdict.ok, `ToolRenderProject 契约校验失败：${verdict.ok ? "" : verdict.message}`);
  const request = runtime.database.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE owner_id=? AND conversation_id=? ORDER BY rowid DESC LIMIT 1")
    .get(scope.ownerId, scope.conversationId) as { requestId: string; messageId: string };
  const probes = await probeRenderInputs(runtime.database, runtime.production!.blobs, scope, intent);
  const { run: admitted } = runtime.production!.admitLocalRender(scope.ownerId, scope.conversationId, request, intent, probes);
  for (let i = 0; i < 10 && runtime.service.getRun(scope.ownerId, admitted.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const completed = runtime.service.getRun(scope.ownerId, admitted.id);
  assert.equal(completed.state, "succeeded", JSON.stringify(completed));
  const ref = completed.outputRevisions.at(-1)!;
  const { content } = runtime.service.readRevision(scope.ownerId, ref.artifactId, ref.revisionId);
  assert.equal(content.format, "media");
  const outputPath = runtime.service.readBlob(scope.ownerId, content.blobId).path;
  const facts = await probeVideoFile(outputPath);
  return { run: completed, ref, outputPath, facts };
}

test("真实 FFmpeg：L-cut 两镜画面提前、原声连续无内部淡变、字幕按原声基准、再剪只留桥接与改混音及三格式导出", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-bridge-lcut-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const fileA = path.join(dir, "shotA.mp4");
  const fileB = path.join(dir, "shotB.mp4");
  // A 镜：纯红 1280x720@24fps + 连续 440Hz 原声（3s）
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=red:s=1280x720:r=24:d=3",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", fileA,
  ]);
  // B 镜：纯蓝 1280x720@24fps + 前 0.9s 静音、后 2.1s 880Hz 原声（3s）
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=blue:s=1280x720:r=24:d=3",
    "-f", "lavfi", "-i", "sine=f=880:r=48000:d=3,volume=0:enable='lt(t,0.9)'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", fileB,
  ]);

  const scope = {
    ownerId: "local-owner",
    conversationId: runtime.service.createConversation("local-owner", { commandId: "conv-lcut", title: "L-cut" }).conversation.id,
  };
  const work = seedConfirmedWork(runtime.database, NOW, scope, "L-cut 测试");
  const srcA = await seedVideoArtifact(runtime, scope, fileA, "镜A", 1280, 720);
  const srcB = await seedVideoArtifact(runtime, scope, fileB, "镜B", 1280, 720);

  const subA = seedApprovedSubtitle(
    runtime, scope, work.workId, srcA.ref,
    [{ id: "c1", startMs: 200, endMs: 2900, text: "第一句完整台词收尾" }],
    [
      { text: "第一句", offsetMs: 200, durationMs: 800 },
      { text: "完整台词", offsetMs: 1200, durationMs: 1000 },
      { text: "收尾", offsetMs: 2450, durationMs: 450 },
    ],
  );
  const subB = seedApprovedSubtitle(
    runtime, scope, work.workId, srcB.ref,
    [{ id: "c2", startMs: 1000, endMs: 2800, text: "第二镜接话回应" }],
    [{ text: "第二镜接话回应", offsetMs: 1000, durationMs: 1800 }],
  );

  const items: [EditCandidate, ...EditCandidate[]] = [
    {
      id: "v0-0", slot: 0, startMs: 0, endMs: 3000, label: "镜A说话", reason: "完整台词", kind: "scene", locked: false,
      audioState: "speech", dialogue: "第一句完整台词收尾",
      craftSignals: { speechLeadInMs: 50, speechTailMs: 100 },
    },
    {
      id: "v1-0", slot: 1, startMs: 0, endMs: 3000, label: "镜B反应接话", reason: "反应切入后接话", kind: "scene", locked: false,
      audioState: "speech", dialogue: "第二镜接话回应",
      craftSignals: { speechLeadInMs: 750, speechTailMs: 200 },
    },
  ];
  const job: EditJob = {
    id: "edit-lcut-1",
    workId: work.workId,
    revision: 2,
    mode: "highlights",
    goal: "保留对白并自然衔接",
    targetMs: 15_000,
    sources: [srcA, srcB],
    state: "ready",
    stage: "等待确认",
    createdAt: NOW,
    updatedAt: NOW,
    decision: {
      revision: 2,
      plan: { artifactId: work.content.kind === "artifact_revision" ? work.content.artifactId : "art-x", revisionId: work.content.kind === "artifact_revision" ? work.content.revisionId : "rev-x" },
      items,
      order: ["v0-0", "v1-0"],
      durationMs: 5400,
      semantic: true,
      semanticScope: "visual_and_dialogue",
      summary: "L-cut 自动衔接",
      captions: [subA, subB],
      canvas: "landscape",
      assembly: {
        lCuts: [{ fromId: "v0-0", toId: "v1-0", leadMs: 600 }],
        framings: [{ candidateId: "v1-0", preset: "tight_center" }],
      },
    },
  };

  const intent = compileSelection(runtime.database, scope, job, "soft");
  intent.reviewInputs = [work.reviewInput];
  const params = intent.operations[0].parameters;
  assert.equal(params.assembly, "mixed_concat");
  assert.equal(params.segments.length, 3, "应生成 3 个物理段：A主体 + L-cut桥接 + B剩余");
  assert.deepEqual(
    params.segments.map(s => s.kind === "video" ? {
      slot: s.inputSlot, startMs: s.startMs, durationMs: s.durationMs,
      pictureSource: s.pictureSource, framing: s.framing,
    } : null),
    [
      { slot: 0, startMs: 0, durationMs: 2400, pictureSource: undefined, framing: undefined },
      { slot: 0, startMs: 2400, durationMs: 600, pictureSource: { inputSlot: 1, startMs: 0 }, framing: "tight_center" },
      { slot: 1, startMs: 600, durationMs: 2400, pictureSource: undefined, framing: "tight_center" },
    ],
  );

  const rendered = await runToolRenderToSuccess(runtime, scope, intent);
  assert.equal(rendered.facts.width, 1280);
  assert.equal(rendered.facts.height, 720);
  assert.equal(rendered.facts.frameCount, frame(5400, 24));
  assert.ok(Math.abs(rendered.facts.videoDurationMs - 5400) <= 25);
  assert.ok(rendered.facts.audioDurationMs !== undefined && Math.abs(rendered.facts.audioDurationMs - 5400) <= 2);

  // 1) 画面提前在 2400ms 从红切蓝
  const [rBefore, , bBefore] = await rgbAt(rendered.outputPath, 2200, 640, 360);
  const [rBridge, , bBridge] = await rgbAt(rendered.outputPath, 2600, 640, 360);
  const [rAfter, , bAfter] = await rgbAt(rendered.outputPath, 3500, 640, 360);
  assert.ok(rBefore > 200 && bBefore < 40, `2200ms 应为红画，实际 rgb=(${rBefore},_,${bBefore})`);
  assert.ok(bBridge > 200 && rBridge < 40, `2600ms 桥接期应提前切到蓝画，实际 rgb=(${rBridge},_,${bBridge})`);
  assert.ok(bAfter > 200 && rAfter < 40, `3500ms 应继续蓝画，实际 rgb=(${rAfter},_,${bAfter})`);

  // 2) 原声在 2400ms 画面切点处连续无内部静音/淡变，桥接期仍播 A(440Hz)，3000ms 后播 B(880Hz)
  const samples = await pcmMono(rendered.outputPath);
  const a440Before = toneMagnitude(samples, 1200, 2200, 440);
  const a880Before = toneMagnitude(samples, 1200, 2200, 880);
  const a440Bridge = toneMagnitude(samples, 2500, 2900, 440);
  const a880Bridge = toneMagnitude(samples, 2500, 2900, 880);
  const a440After = toneMagnitude(samples, 3600, 4800, 440);
  const a880After = toneMagnitude(samples, 3600, 4800, 880);
  assert.ok(a440Before > 0.04 && a440Before > a880Before * 20, `切点前应为 440Hz，实际 440=${a440Before}, 880=${a880Before}`);
  assert.ok(a440Bridge > 0.04 && a440Bridge > a880Bridge * 20, `桥接期应保持 440Hz 原声，实际 440=${a440Bridge}, 880=${a880Bridge}`);
  assert.ok(a880After > 0.04 && a880After > a440After * 20, `3000ms 后应切为 880Hz 原声，实际 440=${a440After}, 880=${a880After}`);
  // 检查横跨 2400ms 的每 20ms 窗口 RMS 保持平稳连续（无内部淡变或切口跌落）
  const baseRms = rmsWindow(samples, 1500, 2000);
  for (let ms = 2300; ms < 2500; ms += 20) {
    const winRms = rmsWindow(samples, ms, ms + 20);
    assert.ok(winRms > baseRms * 0.85, `横跨 2400ms 处 [${ms}-${ms + 20}ms] RMS 跌落 (${winRms} vs ${baseRms})，疑似错误断切或淡变`);
  }

  // 3) 软字幕保持按原声基准投影：A 镜尾词在 2400–2900ms 区间仍出现，B 镜在 3400–5200ms 出现
  const srt = await extractSrt(rendered.outputPath);
  assert.match(srt, /第一句完整台词/);
  assert.match(srt, /收尾/);
  assert.match(srt, /第二镜接话回应/);
  assert.match(srt, /00:00:02,400 --> 00:00:02,900/);
  assert.match(srt, /00:00:03,400 --> 00:00:05,200/);

  // 4) 改混音（remixIntent）改增益不丢 pictureSource 和 framing；独立读取时间线清晰区分画面/声音来源且遵守 240 字标签上限；拉超出覆盖画面边界被拒绝
  const frozen = frozenEdit(runtime.database, runtime.production!.blobs, scope.ownerId, rendered.run.id, rendered.ref.revisionId)!;
  assert.ok(frozen);
  assert.equal(validatorFor("RemixTimeline")(frozen.view).ok, true, "RemixTimeline 应符合契约校验");
  assert.equal(frozen.view.segments[0]!.label, "镜A", "普通段保持原标签不变");
  assert.equal(frozen.view.segments[1]!.label, "画面：镜B · 声音：镜A", "含 pictureSource 的段应清楚标出画面与声音来源");
  assert.equal(frozen.view.segments[2]!.label, "镜B", "普通段保持原标签不变");
  // 超长标题边界：两侧均超长以及一短一长时均须满足 maxLength=240 契约并保留双来源可读信息
  const longA = `甲声${"A".repeat(180)}`;
  const longB = `乙画${"B".repeat(180)}`;
  try {
    runtime.database.prepare("UPDATE artifacts SET title=? WHERE id=?").run(longA, srcA.ref.artifactId);
    runtime.database.prepare("UPDATE artifacts SET title=? WHERE id=?").run(longB, srcB.ref.artifactId);
    const longTimeline = readTimeline(runtime.database, runtime.production!.blobs, scope.ownerId, rendered.run.id, rendered.ref.revisionId);
    assert.equal(longTimeline.available, true);
    assert.equal(validatorFor("RemixTimeline")(longTimeline).ok, true, "超长标题拼装后仍须满足 RemixTimeline 240 字上限");
    assert.equal(longTimeline.segments[0]!.label, longA, "非覆盖段不改动原标签");
    assert.ok(longTimeline.segments[1]!.label.length <= 240, `桥接标签超长：${longTimeline.segments[1]!.label.length}`);
    assert.match(longTimeline.segments[1]!.label, /^画面：乙画B+… · 声音：甲声A+…$/);

    runtime.database.prepare("UPDATE artifacts SET title=? WHERE id=?").run("镜B", srcB.ref.artifactId);
    runtime.database.prepare("UPDATE artifacts SET title=? WHERE id=?").run(`甲声${"A".repeat(235)}`, srcA.ref.artifactId);
    const asymTimeline = readTimeline(runtime.database, runtime.production!.blobs, scope.ownerId, rendered.run.id, rendered.ref.revisionId);
    assert.equal(asymTimeline.available, true);
    assert.equal(validatorFor("RemixTimeline")(asymTimeline).ok, true);
    assert.ok(asymTimeline.segments[1]!.label.length <= 240);
    assert.match(asymTimeline.segments[1]!.label, /^画面：镜B · 声音：甲声A+…$/);
  } finally {
    runtime.database.prepare("UPDATE artifacts SET title=? WHERE id=?").run("镜A", srcA.ref.artifactId);
    runtime.database.prepare("UPDATE artifacts SET title=? WHERE id=?").run("镜B", srcB.ref.artifactId);
  }
  const remixed = remixIntent(frozen, {
    commandId: "remix-keep-craft",
    expectedRevision: frozen.view.revision,
    baseRevisionId: frozen.view.base.revisionId,
    segments: frozen.view.segments.map(({ id, startMs, durationMs }) => ({ id, startMs, durationMs })) as [
      { id: string; startMs: number; durationMs: number },
      ...{ id: string; startMs: number; durationMs: number }[],
    ],
    originalGain: 0.65,
  });
  const remixParams = remixed.operations[0].parameters;
  assert.equal(remixParams.assembly, "mixed_concat");
  const remixBridge = remixParams.segments[1]!;
  assert.equal(remixBridge.kind, "video");
  assert.deepEqual(remixBridge.pictureSource, { inputSlot: 1, startMs: 0 });
  assert.equal(remixBridge.framing, "tight_center");
  assert.equal(remixBridge.originalGain, 0.65);

  assert.throws(() => remixIntent(frozen, {
    commandId: "remix-overflow-pic",
    expectedRevision: frozen.view.revision,
    baseRevisionId: frozen.view.base.revisionId,
    segments: frozen.view.segments.map((s, idx) => idx === 1 ? { id: s.id, startMs: s.startMs - 200, durationMs: s.durationMs + 200 } : { id: s.id, startMs: s.startMs, durationMs: s.durationMs }) as [
      { id: string; startMs: number; durationMs: number },
      ...{ id: string; startMs: number; durationMs: number }[],
    ],
  }), /覆盖画面/);

  // 5) 导出三种 NLE 工程：视觉轨用 B 镜且静音+构图，错位原声独立音轨用 A 镜
  for (const format of ["fcpxml", "otio", "jianying"] as const) {
    const zipPath = path.join(dir, `export-${format}.zip`);
    const stream = await exportTimeline(runtime.database, runtime.production!.blobs, scope.ownerId, rendered.run.id, format, rendered.ref.revisionId);
    await pipeline(stream, createWriteStream(zipPath));
    const timelineJsonName = format === "fcpxml" ? "Frame.fcpxmld/Frame-timeline.json" : "Frame-timeline.json";
    const meta = JSON.parse((await run("unzip", ["-p", zipPath, timelineJsonName])).stdout);
    assert.equal(meta.visual.length, 3);
    assert.equal(meta.visual[1].gain, 0);
    assert.equal(meta.visual[1].framing, "tight_center");
    assert.equal(meta.visual[1].media, meta.visual[2].media, "桥接视觉应指向 B 镜媒体");
    assert.equal(meta.bridgeAudio.length, 1);
    assert.equal(meta.bridgeAudio[0].media, meta.visual[0].media, "桥接原声应指向 A 镜媒体");
    assert.equal(meta.bridgeAudio[0].at, 2400);
    assert.equal(meta.bridgeAudio[0].start, 2400);
    assert.equal(meta.bridgeAudio[0].length, 600);
    if (format === "fcpxml") {
      const xml = (await run("unzip", ["-p", zipPath, "Frame.fcpxmld/Info.fcpxml"])).stdout;
      assert.match(xml, /srcEnable="video"/);
      assert.match(xml, /lane="-3"[^>]*srcEnable="audio"/);
      assert.match(xml, /<adjust-transform position="0 0" scale="1\.25 1\.25"\/>/);
    } else if (format === "otio") {
      const otioDoc = JSON.parse((await run("unzip", ["-p", zipPath, "Frame.otio"])).stdout);
      const bridgeTrack = otioDoc.tracks.children.find((tr: { name: string }) => tr.name === "原声错位");
      assert.ok(bridgeTrack && bridgeTrack.kind === "Audio");
      assert.equal(otioDoc.tracks.children[0].children[1].metadata.Frame.framing, "tight_center");
    } else {
      const jy = JSON.parse((await run("unzip", ["-p", zipPath, "draft_content.json"])).stdout);
      assert.ok(jy.tracks.some((tr: { name: string; type: string }) => tr.name === "原声错位" && tr.type === "audio"));
      assert.equal(jy.tracks[0].segments[1].volume, 0);
      assert.deepEqual(jy.tracks[0].segments[1].clip.scale, { x: 1.25, y: 1.25 });
      assert.ok(jy.materials.audios.length >= 1, "剪映桥接原声应登记 audio material");
    }
  }

  // 6) 再剪（recutEdit）只留桥接片段 [2500, 2900]：正确重映射画面槽、剔除仅画面源的字幕、恢复头越界拒绝、真实渲染成功且素材留存完整
  const bridgeRecut = recutEdit(runtime.database, runtime.production!.blobs, scope, {
    action: "recut",
    runId: rendered.run.id,
    baseRevisionId: rendered.ref.revisionId,
    keep: [{ startMs: 2500, endMs: 2900 }],
  });
  const recutOp = bridgeRecut.operations[0];
  assert.equal(recutOp.inputs.length, 2, "只留桥接段时仍须保留音频源和覆盖画面源两个输入");
  assert.equal(recutOp.parameters.assembly, "mixed_concat");
  assert.equal(recutOp.parameters.segments.length, 1);
  const onlySeg = recutOp.parameters.segments[0]!;
  assert.equal(onlySeg.kind, "video");
  assert.equal(onlySeg.inputSlot, 0);
  assert.equal(onlySeg.startMs, 2500);
  assert.equal(onlySeg.durationMs, 400);
  assert.deepEqual(onlySeg.pictureSource, { inputSlot: 1, startMs: 100 });
  assert.equal(onlySeg.framing, "tight_center");
  // subB 仅属于覆盖画面源，应被自动剔除；subA 属于原声源，保留
  assert.deepEqual(recutOp.parameters.subtitles?.track, subA);
  assert.equal(recutOp.parameters.subtitles?.otherTracks, undefined);

  // restoreHeadMs 超出 pictureSource.startMs (100ms) 时拒绝；在范围内时音频与画面起点同步前移
  assert.throws(() => recutEdit(runtime.database, runtime.production!.blobs, scope, {
    action: "recut",
    runId: rendered.run.id,
    baseRevisionId: rendered.ref.revisionId,
    keep: [{ startMs: 2500, endMs: 2900 }],
    restoreHeadMs: 200,
  }), /足够的原片/);
  const restoredRecut = recutEdit(runtime.database, runtime.production!.blobs, scope, {
    action: "recut",
    runId: rendered.run.id,
    baseRevisionId: rendered.ref.revisionId,
    keep: [{ startMs: 2500, endMs: 2900 }],
    restoreHeadMs: 100,
  });
  assert.equal(restoredRecut.operations[0].parameters.assembly, "mixed_concat");
  const restoredSeg = restoredRecut.operations[0].parameters.segments[0]!;
  assert.equal(restoredSeg.kind, "video");
  assert.equal(restoredSeg.startMs, 2400);
  assert.equal(restoredSeg.durationMs, 500);
  assert.deepEqual(restoredSeg.pictureSource, { inputSlot: 1, startMs: 0 });

  // 真实渲染只留桥接片段的续剪版本（验证 renderSlotRole、probeRenderInputs、LocalRenderPort 仅靠 pictureSource 加载视频）
  const recutRendered = await runToolRenderToSuccess(runtime, scope, bridgeRecut);
  assert.equal(recutRendered.facts.frameCount, frame(400, 24));
  const [rr, , rb] = await rgbAt(recutRendered.outputPath, 200, 640, 360);
  assert.ok(rb > 200 && rr < 40, `只留桥接续剪应渲染 B 镜蓝色画面，实际 rgb=(${rr},_,${rb})`);
  const recutPcm = await pcmMono(recutRendered.outputPath);
  assert.ok(toneMagnitude(recutPcm, 50, 350, 440) > toneMagnitude(recutPcm, 50, 350, 880) * 8, "只留桥接续剪应保留 A 镜 440Hz 原声");

  // 素材留存（library-materials / media-retention）必须包含仅由 pictureSource 引用的 B 镜
  const retained = retainedVideoMaterials(runtime.database, scope.ownerId, recutRendered.ref);
  const retainedRevIds = new Set(retained.materials.map(m => "revisionId" in m.source ? m.source.revisionId : ""));
  assert.ok(retainedRevIds.has(srcA.ref.revisionId), "留存素材应包含原声来源 A");
  assert.ok(retainedRevIds.has(srcB.ref.revisionId), "留存素材应包含仅作覆盖画面的来源 B");
});

test("真实 FFmpeg：framing 安全固定近景（tight_upper 与 tight_center 像素区隔）与禁止任意滤镜注入", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-bridge-framing-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const banded = path.join(dir, "banded.mp4");
  // 1280x720 三色带：顶部 y=[0..120) 绿色，中部 y=[120..600) 白色，底部 y=[600..720) 品红
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi",
    "-i", "color=c=white:s=1280x720:r=24:d=2,drawbox=x=0:y=0:w=1280:h=120:color=lime:t=fill,drawbox=x=0:y=600:w=1280:h=120:color=magenta:t=fill",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", banded,
  ]);

  const scope = {
    ownerId: "local-owner",
    conversationId: runtime.service.createConversation("local-owner", { commandId: "conv-frame", title: "framing" }).conversation.id,
  };
  const work = seedConfirmedWork(runtime.database, NOW, scope, "构图测试");
  const blob = await runtime.production!.blobs.persistFromFileAsync(scope.ownerId, scope.conversationId, banded, "video/mp4", 2000);
  const video = { kind: "blob" as const, blobId: blob.id, digest: blob.digest };

  const segments: MixedConcatSegments = [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 600, originalGain: 1 },
    { kind: "video", inputSlot: 0, startMs: 600, durationMs: 600, originalGain: 1, framing: "tight_upper" },
    { kind: "video", inputSlot: 0, startMs: 1200, durationMs: 600, originalGain: 1, framing: "tight_center" },
  ];
  const { run: admitted } = await admitLocalIntent(runtime, scope, {
    workId: work.workId,
    title: "构图对比",
    scope: "构图测试",
    purpose: "production",
    inputSources: [],
    reviewInputs: [work.reviewInput],
    outputTarget: finalVideoTarget(),
    operations: [{
      kind: "render",
      model: null,
      operationId: "render",
      outputSlot: "final",
      maxCreateAttempts: 1 as const,
      inputs: [video],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1280,
        height: 720,
        fps: 24,
        segmentIds: ["normal", "upper", "center"],
        segments,
      },
    }],
    finalOutput: { operationId: "render", outputSlot: "final" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  });
  for (let i = 0; i < 10 && runtime.service.getRun(scope.ownerId, admitted.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const completed = runtime.service.getRun(scope.ownerId, admitted.id);
  assert.equal(completed.state, "succeeded", JSON.stringify(completed));
  const ref = completed.outputRevisions.at(-1)!;
  const { content } = runtime.service.readRevision(scope.ownerId, ref.artifactId, ref.revisionId);
  assert.equal(content.format, "media");
  const outPath = runtime.service.readBlob(scope.ownerId, content.blobId).path;
  const facts = await probeVideoFile(outPath);
  assert.equal(facts.width, 1280);
  assert.equal(facts.height, 720);
  assert.equal(facts.frameCount, frame(1800, 24));

  // 正常段 (t=300ms): y=610 落入品红带，y=700 品红
  const normal610 = await rgbAt(outPath, 300, 640, 610);
  assert.ok(normal610[0] > 180 && normal610[1] < 80 && normal610[2] > 180, `正常段 y=610 应为品红，实际 ${normal610}`);
  // tight_upper (t=900ms): 顶部 y=20 仍保留绿色，底部 y=700 已裁掉品红变为白色
  const upperTop = await rgbAt(outPath, 900, 640, 20);
  const upperBot = await rgbAt(outPath, 900, 640, 700);
  assert.ok(upperTop[1] > 180 && upperTop[0] < 80, `tight_upper 顶部应保绿色，实际 ${upperTop}`);
  assert.ok(upperBot[0] > 200 && upperBot[1] > 200 && upperBot[2] > 200, `tight_upper 底部应裁除品红显白色，实际 ${upperBot}`);
  // tight_center (t=1500ms): 中心缩放 1.25x，y=610 变白色（品红下移到 y=660+），底部 y=700 仍见品红
  const center610 = await rgbAt(outPath, 1500, 640, 610);
  const center700 = await rgbAt(outPath, 1500, 640, 700);
  assert.ok(center610[0] > 200 && center610[1] > 200 && center610[2] > 200, `tight_center y=610 应为白色，实际 ${center610}`);
  assert.ok(center700[0] > 180 && center700[1] < 80 && center700[2] > 180, `tight_center y=700 应保留品红，实际 ${center700}`);

  // 禁任意滤镜注入（直接调用 buildVisualNormalizeFilter 与 schema 校验均拒绝）
  assert.throws(
    () => buildVisualNormalizeFilter("0:v:0", "v0", "trim=start=0:end=1", { width: 1280, height: 720, fps: 24 }, {
      framing: "tight_upper,boxblur=10" as never,
    }),
    /构图预设/,
  );
  assert.equal(validatorFor("MixedConcatSegments")([
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, framing: "crop=100:100" },
  ]).ok, false);
});

test("真实 FFmpeg：不同起始偏移（videoOffsetMs）与跨帧率时基（25fps/30fps -> 24fps）精准帧长与声画错位", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-bridge-offset-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const fileA = path.join(dir, "offsetA.mp4");
  const fileB = path.join(dir, "offsetB.mp4");
  // A 镜：25fps，视频流起始偏移 +120ms，画面纯红；音频 440Hz 从 0 开始（container start_time=0）
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-itsoffset", "0.12", "-f", "lavfi", "-i", "color=c=red:s=640x360:r=25:d=3",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=3.12",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", fileA,
  ]);
  // B 镜：30fps，视频流起始偏移 +240ms；画面在自身 0–0.6s 绿色、0.6–3.0s 蓝色，验证按 B 自身 videoOffsetMs 精准切入
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-itsoffset", "0.24", "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=3,drawbox=color=lime:t=fill:enable='lt(t,0.6)'",
    "-f", "lavfi", "-i", "sine=f=880:r=48000:d=3.24",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", fileB,
  ]);
  const factsA = await probeVideoFile(fileA);
  const factsB = await probeVideoFile(fileB);
  assert.ok((factsA.videoOffsetMs ?? 0) >= 80, `期望 A 镜带正向 videoOffsetMs，实际 ${factsA.videoOffsetMs}`);
  assert.ok((factsB.videoOffsetMs ?? 0) >= 180, `期望 B 镜带更大正向 videoOffsetMs，实际 ${factsB.videoOffsetMs}`);

  const scope = {
    ownerId: "local-owner",
    conversationId: runtime.service.createConversation("local-owner", { commandId: "conv-off", title: "offset" }).conversation.id,
  };
  const work = seedConfirmedWork(runtime.database, NOW, scope, "偏移测试");
  const blobA = await runtime.production!.blobs.persistFromFileAsync(scope.ownerId, scope.conversationId, fileA, "video/mp4", factsA.videoDurationMs);
  const blobB = await runtime.production!.blobs.persistFromFileAsync(scope.ownerId, scope.conversationId, fileB, "video/mp4", factsB.videoDurationMs);

  const segments: MixedConcatSegments = [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1400, originalGain: 1 },
    { kind: "video", inputSlot: 0, startMs: 1400, durationMs: 600, originalGain: 1, pictureSource: { inputSlot: 1, startMs: 0 } },
    { kind: "video", inputSlot: 1, startMs: 600, durationMs: 1400, originalGain: 1 },
  ];
  const { run: admitted } = await admitLocalIntent(runtime, scope, {
    workId: work.workId,
    title: "偏移混剪",
    scope: "起始偏移与跨时基",
    purpose: "production",
    inputSources: [],
    reviewInputs: [work.reviewInput],
    outputTarget: finalVideoTarget(),
    operations: [{
      kind: "render",
      model: null,
      operationId: "render",
      outputSlot: "final",
      maxCreateAttempts: 1 as const,
      inputs: [
        { kind: "blob", blobId: blobA.id, digest: blobA.digest },
        { kind: "blob", blobId: blobB.id, digest: blobB.digest },
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["a-main", "bridge", "b-rest"],
        segments,
      },
    }],
    finalOutput: { operationId: "render", outputSlot: "final" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  });
  for (let i = 0; i < 10 && runtime.service.getRun(scope.ownerId, admitted.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const completed = runtime.service.getRun(scope.ownerId, admitted.id);
  assert.equal(completed.state, "succeeded", JSON.stringify(completed));
  const ref = completed.outputRevisions.at(-1)!;
  const { content } = runtime.service.readRevision(scope.ownerId, ref.artifactId, ref.revisionId);
  assert.equal(content.format, "media");
  const outPath = runtime.service.readBlob(scope.ownerId, content.blobId).path;
  const outFacts = await probeVideoFile(outPath);
  assert.equal(outFacts.frameCount, frame(3400, 24));
  assert.ok(outFacts.audioDurationMs !== undefined && Math.abs(outFacts.audioDurationMs - 3400) <= 2);

  // t=1000ms (A 镜红)，t=1700ms (B 镜前 0.6s 绿)，t=2300ms (B 镜 0.6s 后蓝)
  const cRed = await rgbAt(outPath, 1000, 320, 180);
  const cGreen = await rgbAt(outPath, 1700, 320, 180);
  const cBlue = await rgbAt(outPath, 2300, 320, 180);
  assert.ok(cRed[0] > 200 && cRed[1] < 50, `t=1000ms 应为红，实际 ${cRed}`);
  assert.ok(cGreen[1] > 180 && cGreen[0] < 60 && cGreen[2] < 60, `t=1700ms 桥接应命中 B 镜 [0..0.6s] 绿色，实际 ${cGreen}`);
  assert.ok(cBlue[2] > 200 && cBlue[1] < 60, `t=2300ms 应命中 B 镜 0.6s 后蓝色，实际 ${cBlue}`);
});

test("全路径非法校验：所有权、槽位、越界、仅已选画面、授权门、锁段、旧版无 assembly 与无效果导出不变", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-bridge-validate-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const vidPath = path.join(dir, "v.mp4");
  const imgPath = path.join(dir, "i.png");
  const audPath = path.join(dir, "a.wav");
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=2", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vidPath]);
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=green:s=640x360:d=0.1", "-frames:v", "1", imgPath]);
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=330:r=48000:d=2", audPath]);

  const scope1 = {
    ownerId: "owner-1",
    conversationId: runtime.service.createConversation("owner-1", { commandId: "c1", title: "c1" }).conversation.id,
  };
  const scope2 = {
    ownerId: "owner-2",
    conversationId: runtime.service.createConversation("owner-2", { commandId: "c2", title: "c2" }).conversation.id,
  };
  const work1 = seedConfirmedWork(runtime.database, NOW, scope1, "校验作品");
  const v1 = await seedVideoArtifact(runtime, scope1, vidPath, "原片1", 1280, 720);
  const v2 = await seedVideoArtifact(runtime, scope1, vidPath, "原片2", 1280, 720);
  const vOtherBlob = await runtime.production!.blobs.persistFromFileAsync(scope2.ownerId, scope2.conversationId, vidPath, "video/mp4", 2000);
  const imgBlob = await runtime.production!.blobs.persistFromFileAsync(scope1.ownerId, scope1.conversationId, imgPath, "image/png", null);
  const audBlob = await runtime.production!.blobs.persistFromFileAsync(scope1.ownerId, scope1.conversationId, audPath, "audio/wav", 2000);

  const catalog = LOCAL_CATALOG();
  const baseOp = (inputs: LocalRenderOperation["inputs"], segments: MixedConcatSegments, extra?: Partial<Extract<LocalRenderOperation["parameters"], { assembly: "mixed_concat" }>>) => [{
    kind: "render" as const,
    model: null,
    operationId: "r1",
    outputSlot: "final",
    maxCreateAttempts: 1 as const,
    inputs,
    parameters: {
      assembly: "mixed_concat" as const,
      format: "mp4" as const,
      width: 640,
      height: 360,
      fps: 24 as const,
      segmentIds: segments.map((_, i) => `seg-${i}`) as [string, ...string[]],
      segments,
      ...extra,
    },
  }];

  // 1) renderSlotRole 识别仅由 pictureSource 引用的视频槽
  assert.equal(renderSlotRole({
    assembly: "mixed_concat", format: "mp4", segmentIds: ["s0"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, pictureSource: { inputSlot: 1, startMs: 0 } }],
  }, 1), "video");

  // 2) resolveRenderCanvas 按实际覆盖画面槽决定主画幅
  const canvasProbes = new Map([
    ["b0", { ok: true as const, kind: "video" as const, width: 720, height: 1280, durationMs: 2000, videoDurationMs: 2000, hasAudio: true }],
    ["b1", { ok: true as const, kind: "video" as const, width: 1920, height: 1080, durationMs: 2000, videoDurationMs: 2000, hasAudio: true }],
  ]);
  const resolvedCanvas = resolveRenderCanvas(
    {
      assembly: "mixed_concat", format: "mp4", segmentIds: ["s0"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, pictureSource: { inputSlot: 1, startMs: 0 } }],
    },
    [{ kind: "blob", blobId: "b0", digest: "d0" }, { kind: "blob", blobId: "b1", digest: "d1" }],
    [{ kind: "blob", blobId: "b0", mimeType: "video/mp4" }, { kind: "blob", blobId: "b1", mimeType: "video/mp4" }],
    new Map(),
    new Map(),
    canvasProbes,
  );
  assert.deepEqual(resolvedCanvas, { width: 1920, height: 1080, fps: 24 });

  // 3) 跨用户所有权的 pictureSource blob 被拒绝
  assert.throws(() => normalizeOperationInputs(
    runtime.database, scope1, [],
    baseOp(
      [{ kind: "blob", blobId: v1.blobId, digest: v1.digest }, { kind: "blob", blobId: vOtherBlob.id, digest: vOtherBlob.digest }],
      [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, pictureSource: { inputSlot: 1, startMs: 0 } }],
    ),
    catalog,
  ), /不属于当前会话|不存在/);

  // 4) pictureSource 槽位越界 / 指向图片槽 / 指向音频槽 / 超出视频时长均被拒绝
  assert.throws(() => normalizeOperationInputs(
    runtime.database, scope1, [],
    baseOp(
      [{ kind: "blob", blobId: v1.blobId, digest: v1.digest }],
      [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, pictureSource: { inputSlot: 1, startMs: 0 } }],
    ),
    catalog,
  ), /不存在的输入/);

  assert.throws(() => normalizeOperationInputs(
    runtime.database, scope1, [],
    baseOp(
      [{ kind: "blob", blobId: v1.blobId, digest: v1.digest }, { kind: "blob", blobId: imgBlob.id, digest: imgBlob.digest }],
      [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, pictureSource: { inputSlot: 1, startMs: 0 } },
        { kind: "image", inputSlot: 1, durationMs: 500 },
      ],
    ),
    catalog,
  ), /不能同时作为视频与图片/);

  assert.throws(() => normalizeOperationInputs(
    runtime.database, scope1, [],
    baseOp(
      [{ kind: "blob", blobId: v1.blobId, digest: v1.digest }, { kind: "blob", blobId: imgBlob.id, digest: imgBlob.digest }],
      [
        { kind: "image", inputSlot: 1, durationMs: 500 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, pictureSource: { inputSlot: 1, startMs: 0 } },
      ],
    ),
    catalog,
  ), /图片槽位冲突/);

  assert.throws(() => normalizeOperationInputs(
    runtime.database, scope1, [],
    baseOp(
      [{ kind: "blob", blobId: v1.blobId, digest: v1.digest }, { kind: "blob", blobId: audBlob.id, digest: audBlob.digest }],
      [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, pictureSource: { inputSlot: 1, startMs: 0 } }],
      { music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 500, timelineStartMs: 0, playDurationMs: 500, gain: 0.2, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false } },
    ),
    catalog,
  ), /不能互相重叠/);

  assert.throws(() => normalizeOperationInputs(
    runtime.database, scope1, [],
    baseOp(
      [{ kind: "blob", blobId: v1.blobId, digest: v1.digest }, { kind: "blob", blobId: v2.blobId, digest: v2.digest }],
      [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 600, pictureSource: { inputSlot: 1, startMs: 1600 } }],
    ),
    catalog,
  ), /覆盖画面.*超出该视频可用时长/);

  // 5) 非法 framing 枚举被 normalizeOperationInputs 拒绝
  assert.throws(() => normalizeOperationInputs(
    runtime.database, scope1, [],
    baseOp(
      [{ kind: "blob", blobId: v1.blobId, digest: v1.digest }],
      [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, framing: "evil=1" as never }],
    ),
    catalog,
  ), /构图预设/);

  // 6) compileSelection：非联合精选授权门、未选画面、锁段均拒绝；旧版无 assembly 保持原逻辑
  const mkJob = (overrides: Partial<EditJob> & { decision: NonNullable<EditJob["decision"]> }): EditJob => ({
    id: "edit-v",
    workId: work1.workId,
    revision: 1,
    mode: "highlights",
    goal: "测试",
    targetMs: 10_000,
    sources: [v1, v2],
    state: "ready",
    stage: "等待确认",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
  const baseItems: [EditCandidate, ...EditCandidate[]] = [
    { id: "a", slot: 0, startMs: 0, endMs: 1500, label: "A", reason: "A", kind: "scene", locked: false, audioState: "speech", dialogue: "一" },
    { id: "b", slot: 1, startMs: 0, endMs: 1800, label: "B", reason: "B", kind: "scene", locked: false, audioState: "speech", dialogue: "二", craftSignals: { speechLeadInMs: 600 } },
    { id: "unselected", slot: 1, startMs: 1800, endMs: 2000, label: "U", reason: "U", kind: "scene", locked: false },
  ];
  const planRef = { artifactId: "art-p", revisionId: "rev-p" };

  // 仅 visual_only 携带 assembly 拒绝
  assert.throws(() => compileSelection(runtime.database, scope1, mkJob({
    decision: {
      revision: 1, plan: planRef, items: baseItems, order: ["a", "b"], durationMs: 2900,
      semantic: true, semanticScope: "visual_only", summary: "s", captions: [],
      assembly: { lCuts: [{ fromId: "a", toId: "b", leadMs: 400 }] },
    },
  }), "soft"), /全范围「画面\+对白」联合精选/);

  // 携带锁定片段的 assembly 拒绝（sameEditAssembly 拦截漂移）
  assert.throws(() => compileSelection(runtime.database, scope1, mkJob({
    decision: {
      revision: 1, plan: planRef,
      items: [{ ...baseItems[0], locked: true }, baseItems[1]!],
      order: ["a", "b"], durationMs: 2900,
      semantic: true, semanticScope: "visual_and_dialogue", summary: "s", captions: [],
      assembly: { lCuts: [{ fromId: "a", toId: "b", leadMs: 400 }] },
    },
  }), "soft"), /不一致/);

  // 引用未选片段的 assembly 拒绝
  assert.throws(() => compileSelection(runtime.database, scope1, mkJob({
    decision: {
      revision: 1, plan: planRef, items: baseItems, order: ["a", "b"], durationMs: 2900,
      semantic: true, semanticScope: "visual_and_dialogue", summary: "s", captions: [],
      assembly: { lCuts: [{ fromId: "a", toId: "unselected", leadMs: 400 }] },
    },
  }), "soft"), /不一致/);

  // 旧版无 assembly：完全沿用原逻辑，无 pictureSource / framing，且导出不含 bridgeAudio / adjust-transform
  const legacyIntent = compileSelection(runtime.database, scope1, mkJob({
    decision: {
      revision: 1, plan: planRef, items: baseItems, order: ["a", "b"], durationMs: 3300,
      semantic: false, summary: "旧版选段", captions: [],
    },
  }), "soft");
  legacyIntent.reviewInputs = [work1.reviewInput];
  assert.equal(legacyIntent.operations[0].parameters.assembly, "mixed_concat");
  assert.equal(legacyIntent.operations[0].parameters.segments.length, 2);
  for (const seg of legacyIntent.operations[0].parameters.segments) {
    assert.equal(seg.kind, "video");
    assert.equal(seg.pictureSource, undefined);
    assert.equal(seg.framing, undefined);
  }
  const legacyRendered = await runToolRenderToSuccess(runtime, scope1, legacyIntent);
  const legacyZip = path.join(dir, "legacy.zip");
  const legacyStream = await exportTimeline(runtime.database, runtime.production!.blobs, scope1.ownerId, legacyRendered.run.id, "fcpxml", legacyRendered.ref.revisionId);
  await pipeline(legacyStream, createWriteStream(legacyZip));
  const legacyXml = (await run("unzip", ["-p", legacyZip, "Frame.fcpxmld/Info.fcpxml"])).stdout;
  const legacyMeta = JSON.parse((await run("unzip", ["-p", legacyZip, "Frame.fcpxmld/Frame-timeline.json"])).stdout);
  assert.ok(!legacyXml.includes("adjust-transform"));
  assert.ok(!legacyXml.includes('lane="-3"'));
  assert.equal(legacyMeta.bridgeAudio, undefined);
  assert.ok(parseCreationState(requireWork(runtime.database, scope1.ownerId, scope1.conversationId, work1.workId)).groups.length >= 1);
});

test("真实 FFmpeg：Cover 反应镜头覆盖短尾对白（含 tight_upper 近景）与无剪断同源双连续合并", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-bridge-cover-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const fileA = path.join(dir, "coverA.mp4");
  const fileB = path.join(dir, "coverB.mp4");
  // A 镜：4s 纯红 + 440Hz 原声
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=red:s=1280x720:r=24:d=4",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", fileA,
  ]);
  // B 镜：3s 上绿中白下品红 + 前 1.2s 静音后 1.8s 880Hz
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=white:s=1280x720:r=24:d=3,drawbox=x=0:y=0:w=1280:h=120:color=lime:t=fill,drawbox=x=0:y=600:w=1280:h=120:color=magenta:t=fill",
    "-f", "lavfi", "-i", "sine=f=880:r=48000:d=3,volume=0:enable='lt(t,1.2)'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", fileB,
  ]);

  const scope = {
    ownerId: "local-owner",
    conversationId: runtime.service.createConversation("local-owner", { commandId: "conv-cover", title: "cover" }).conversation.id,
  };
  const work = seedConfirmedWork(runtime.database, NOW, scope, "Cover 测试");
  const srcA = await seedVideoArtifact(runtime, scope, fileA, "镜A", 1280, 720);
  const srcB = await seedVideoArtifact(runtime, scope, fileB, "镜B", 1280, 720);

  // 同源前跳：a1=[0..1000], a2=[2000..3000]（跳切短对白）, b1=[0..3000]（覆盖 a2 画面并保留后 2000ms）
  const items: [EditCandidate, ...EditCandidate[]] = [
    { id: "a1", slot: 0, startMs: 0, endMs: 1000, label: "A前半", reason: "A前半", kind: "scene", locked: false, audioState: "speech", dialogue: "铺垫" },
    { id: "a2", slot: 0, startMs: 2000, endMs: 3000, label: "A跳切尾句", reason: "同源前跳短尾句", kind: "scene", locked: false, audioState: "speech", dialogue: "补一句" },
    { id: "b1", slot: 1, startMs: 0, endMs: 3000, label: "B反应", reason: "反应镜", kind: "scene", locked: false, audioState: "speech", dialogue: "回应", craftSignals: { speechLeadInMs: 1050 } },
  ];
  const job: EditJob = {
    id: "edit-cover-1",
    workId: work.workId,
    revision: 2,
    mode: "highlights",
    goal: "遮盖同源跳切",
    targetMs: 10_000,
    sources: [srcA, srcB],
    state: "ready",
    stage: "等待确认",
    createdAt: NOW,
    updatedAt: NOW,
    decision: {
      revision: 2,
      plan: { artifactId: "art-c", revisionId: "rev-c" },
      items,
      order: ["a1", "a2", "b1"],
      durationMs: 4000,
      semantic: true,
      semanticScope: "visual_and_dialogue",
      summary: "Cover 遮盖同源跳切",
      captions: [],
      canvas: "landscape",
      assembly: {
        covers: [{ targetId: "a2", coverId: "b1", framing: "tight_upper" }],
      },
    },
  };
  const intent = compileSelection(runtime.database, scope, job, "soft");
  intent.reviewInputs = [work.reviewInput];
  assert.equal(intent.operations[0].parameters.assembly, "mixed_concat");
  assert.equal(intent.operations[0].parameters.segments.length, 3);
  const coverSeg = intent.operations[0].parameters.segments[1]!;
  assert.equal(coverSeg.kind, "video");
  assert.equal(coverSeg.inputSlot, 0);
  assert.equal(coverSeg.startMs, 2000);
  assert.equal(coverSeg.durationMs, 1000);
  assert.deepEqual(coverSeg.pictureSource, { inputSlot: 1, startMs: 0 });
  assert.equal(coverSeg.framing, "tight_upper");

  const rendered = await runToolRenderToSuccess(runtime, scope, intent);
  assert.equal(rendered.facts.frameCount, frame(4000, 24));
  // t=500ms: A 镜红；t=1500ms: B 镜 tight_upper（顶部绿、底部裁除品红显白）；t=2500ms: B 镜正常（底部品红）
  const p0 = await rgbAt(rendered.outputPath, 500, 640, 360);
  const pCoverTop = await rgbAt(rendered.outputPath, 1500, 640, 20);
  const pCoverBot = await rgbAt(rendered.outputPath, 1500, 640, 700);
  const pRestBot = await rgbAt(rendered.outputPath, 2500, 640, 700);
  assert.ok(p0[0] > 200 && p0[2] < 40, `t=500ms 应为 A 镜红，实际 ${p0}`);
  assert.ok(pCoverTop[1] > 180 && pCoverTop[0] < 80, `t=1500ms Cover tight_upper 顶部应为绿，实际 ${pCoverTop}`);
  assert.ok(pCoverBot[0] > 200 && pCoverBot[1] > 200 && pCoverBot[2] > 200, `t=1500ms Cover tight_upper 底部应裁除品红显白，实际 ${pCoverBot}`);
  assert.ok(pRestBot[0] > 180 && pRestBot[1] < 80 && pRestBot[2] > 180, `t=2500ms B 镜剩余段正常构图底部应显品红，实际 ${pRestBot}`);
  const pcm = await pcmMono(rendered.outputPath);
  assert.ok(toneMagnitude(pcm, 1100, 1900, 440) > 0.04, "Cover 期应保留 A 镜 440Hz 原声");
  assert.ok(toneMagnitude(pcm, 2500, 3800, 880) > 0.04, "B 镜剩余段应播放 B 镜 880Hz 原声");
});

test("真实 FFmpeg：tight_left 与 tight_right 横纵锚点像素区隔及三格式导出左右偏移", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-bridge-side-framing-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const sideFile = path.join(dir, "side.mp4");
  // 1280x720：左上 [0..500)x[0..400) 青色，右上 [780..1280)x[0..400) 黄色，底部 [550..720) 品红，其余白色
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi",
    "-i", "color=c=white:s=1280x720:r=24:d=2,drawbox=x=0:y=0:w=500:h=400:color=cyan:t=fill,drawbox=x=780:y=0:w=500:h=400:color=yellow:t=fill,drawbox=x=0:y=550:w=1280:h=170:color=magenta:t=fill",
    "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", sideFile,
  ]);

  const scope = {
    ownerId: "local-owner",
    conversationId: runtime.service.createConversation("local-owner", { commandId: "conv-side", title: "side-framing" }).conversation.id,
  };
  const work = seedConfirmedWork(runtime.database, NOW, scope, "左右近景测试");
  const blob = await runtime.production!.blobs.persistFromFileAsync(scope.ownerId, scope.conversationId, sideFile, "video/mp4", 2000);
  const video = { kind: "blob" as const, blobId: blob.id, digest: blob.digest };

  const segments: MixedConcatSegments = [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 600, originalGain: 1, framing: "tight_left" },
    { kind: "video", inputSlot: 0, startMs: 600, durationMs: 600, originalGain: 1, framing: "tight_right" },
  ];
  const { run: admitted } = await admitLocalIntent(runtime, scope, {
    workId: work.workId,
    title: "左右近景",
    scope: "左右锚点校验",
    purpose: "production",
    inputSources: [],
    reviewInputs: [work.reviewInput],
    outputTarget: finalVideoTarget(),
    operations: [{
      kind: "render",
      model: null,
      operationId: "render",
      outputSlot: "final",
      maxCreateAttempts: 1,
      inputs: [video],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1280,
        height: 720,
        fps: 24,
        segmentIds: ["left", "right"],
        segments,
      },
    }],
    finalOutput: { operationId: "render", outputSlot: "final" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  });
  for (let i = 0; i < 10 && runtime.service.getRun(scope.ownerId, admitted.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  const completed = runtime.service.getRun(scope.ownerId, admitted.id);
  assert.equal(completed.state, "succeeded", JSON.stringify(completed));
  const ref = completed.outputRevisions.at(-1)!;
  const { content } = runtime.service.readRevision(scope.ownerId, ref.artifactId, ref.revisionId);
  assert.equal(content.format, "media");
  const outPath = runtime.service.readBlob(scope.ownerId, content.blobId).path;
  const facts = await probeVideoFile(outPath);
  assert.equal(facts.width, 1280);
  assert.equal(facts.height, 720);
  assert.equal(facts.frameCount, frame(1200, 24));

  // tight_left (t=300ms): 保留左上青色，右侧黄色与底部品红均被裁除显白色
  const leftCyan = await rgbAt(outPath, 300, 200, 200);
  const leftRightEdge = await rgbAt(outPath, 300, 1150, 200);
  const leftBot = await rgbAt(outPath, 300, 640, 680);
  assert.ok(leftCyan[0] < 60 && leftCyan[1] > 180 && leftCyan[2] > 180, `tight_left 左侧应见青色，实际 ${leftCyan}`);
  assert.ok(leftRightEdge[0] > 200 && leftRightEdge[1] > 200 && leftRightEdge[2] > 200, `tight_left 右侧应已裁除黄色显白色，实际 ${leftRightEdge}`);
  assert.ok(leftBot[0] > 200 && leftBot[1] > 200 && leftBot[2] > 200, `tight_left 底部应已裁除品红显白色，实际 ${leftBot}`);

  // tight_right (t=900ms): 保留右上黄色，左侧青色与底部品红均被裁除显白色
  const rightYellow = await rgbAt(outPath, 900, 1080, 200);
  const rightLeftEdge = await rgbAt(outPath, 900, 130, 200);
  const rightBot = await rgbAt(outPath, 900, 640, 680);
  assert.ok(rightYellow[0] > 180 && rightYellow[1] > 180 && rightYellow[2] < 60, `tight_right 右侧应见黄色，实际 ${rightYellow}`);
  assert.ok(rightLeftEdge[0] > 200 && rightLeftEdge[1] > 200 && rightLeftEdge[2] > 200, `tight_right 左侧应已裁除青色显白色，实际 ${rightLeftEdge}`);
  assert.ok(rightBot[0] > 200 && rightBot[1] > 200 && rightBot[2] > 200, `tight_right 底部应已裁除品红显白色，实际 ${rightBot}`);

  // 验证 FCPXML / 剪映 / OTIO 均保留左右水平偏移，不退回中心 0
  const fcpZip = path.join(dir, "side-fcp.zip");
  await pipeline(await exportTimeline(runtime.database, runtime.production!.blobs, scope.ownerId, completed.id, "fcpxml", ref.revisionId), createWriteStream(fcpZip));
  const xml = (await run("unzip", ["-p", fcpZip, "Frame.fcpxmld/Info.fcpxml"])).stdout;
  assert.match(xml, /<adjust-transform position="60\.444 -25\.5" scale="1\.85 1\.85"\/>/);
  assert.match(xml, /<adjust-transform position="-60\.444 -25\.5" scale="1\.85 1\.85"\/>/);

  const jyZip = path.join(dir, "side-jy.zip");
  await pipeline(await exportTimeline(runtime.database, runtime.production!.blobs, scope.ownerId, completed.id, "jianying", ref.revisionId), createWriteStream(jyZip));
  const jy = JSON.parse((await run("unzip", ["-p", jyZip, "draft_content.json"])).stdout);
  assert.deepEqual(jy.tracks[0].segments[0].clip.scale, { x: 1.85, y: 1.85 });
  assert.deepEqual(jy.tracks[0].segments[0].clip.transform, { x: 0.68, y: -0.51 });
  assert.deepEqual(jy.tracks[0].segments[1].clip.scale, { x: 1.85, y: 1.85 });
  assert.deepEqual(jy.tracks[0].segments[1].clip.transform, { x: -0.68, y: -0.51 });

  const otioZip = path.join(dir, "side-otio.zip");
  await pipeline(await exportTimeline(runtime.database, runtime.production!.blobs, scope.ownerId, completed.id, "otio", ref.revisionId), createWriteStream(otioZip));
  const otioDoc = JSON.parse((await run("unzip", ["-p", otioZip, "Frame.otio"])).stdout);
  assert.equal(otioDoc.tracks.children[0].children[0].metadata.Frame.framing, "tight_left");
  assert.equal(otioDoc.tracks.children[0].children[1].metadata.Frame.framing, "tight_right");
});
