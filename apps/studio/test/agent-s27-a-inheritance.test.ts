import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { readRunContinuityDetail } from "../src/server/agent/director/run-continuity.js";
import { validateVisualPatches } from "../src/server/agent/finishing-transforms.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { refineMixedConcatForRender } from "../src/server/agent/mixed-cut-planner.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { resolveRunFinalOutput, runRow, snapshotFor } from "../src/server/agent/production-store.js";
import { frozenEdit, projectEditPatches, remixIntent } from "../src/server/agent/remix.js";
import { resolveCanonicalRenderOperation } from "../src/server/agent/run-output-locator.js";
import { patchEdit, recutEdit } from "../src/server/agent/source-edit.js";
import type { RemixCommand, LocalRenderOperation, RenderParameters, ToolRenderProject, VisualPatchKeyframes } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime, LOCAL_CATALOG } from "./helpers/native-render.js";

const canvas = { format: "mp4", assembly: "mixed_concat", width: 640, height: 360, fps: 24 } as const;
const params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
  ...canvas, segmentIds: ["intro", "insert", "end"],
  segments: [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
    { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 1000, originalGain: 0 },
    { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1000, originalGain: 0 },
  ],
  narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
  audioProtection: "reencode",
};

test("原参数往返、深复制与等价包装解包", () => {
  const op: LocalRenderOperation = {
    operationId: "base", kind: "render", model: null, outputSlot: "video",
    target: { groupId: "group", itemId: "item", baseRevisionId: null },
    inputs: [0, 1].map(i => ({ kind: "blob" as const, blobId: String(i), digest: "d" })),
    parameters: { ...params },
  };
  const wrapper: LocalRenderOperation = {
    ...op, operationId: "wrap", inputs: [{ kind: "operation_output", producerOperationId: "base", outputSlot: "video" }],
    parameters: { ...canvas, segmentIds: ["wrap"] as [string], segments: [{ kind: "video" as const, inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
  };
  for (const mode of ["trace_source", "flatten_edit"] as const) {
    for (const targetOp of [op, wrapper]) {
      const result = resolveCanonicalRenderOperation({ targetOp, mode, allOperations: [op, wrapper] });
      assert.equal(result.kind, "resolved");
      assert.deepEqual(result.parameters, op.parameters);
      assert.equal(result.parameters.assembly, "mixed_concat");
      assert.equal(op.parameters.assembly, "mixed_concat");
      assert.notEqual(result.parameters.segments, op.parameters.segments);
    }
  }
});

async function editRuntime(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "s27-edit-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner", now = "2026-12-22T10:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "edit", title: "续剪" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id=?").get(conversationId) as { requestId: string; messageId: string };
  async function seed(id: string, color?: string, still: boolean | string = false) {
    const file = path.join(dir, id + (still ? ".png" : color ? ".mp4" : ".wav"));
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      ...(still ? [typeof still === "string" ? still : "color=c=" + color + ":s=128x128", "-frames:v", "1"] :
        color ? ["testsrc=size=640x360:rate=24:duration=4,format=yuv420p" + (color === "green" ? ",hflip" : ""), "-c:v", "libx264"] : ["anullsrc=r=48000:cl=mono:d=3"]), file]);
    const kind = still ? "image" : color ? "video" : "audio";
    const mimeType = still ? "image/png" : color ? "video/mp4" : "audio/wav";
    const durationMs = still ? null : color ? 4000 : 3000;
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
      .run(id, conversationId, ownerId, workId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const rev = insertRevision(db, now, getArtifactRow(db, ownerId, id)!, null, {
      title: id, kind, content: { format: "media", blobId: blob.id, mimeType, durationMs },
    }, null, "user_upload");
    return { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest };
  }
  const inputs = [await seed("original", "blue"), await seed("voice")];
  const replacement = await seed("replacement", "green");
  const finish = async (run: { id: string }) => {
    for (let n = 0; n < 10 && service.getRun(ownerId, run.id).state !== "succeeded"; n++) await runtime.worker!.pollOnce();
    const done = service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", done.issue?.message);
    const row = runRow(db, run.id);
    const final = resolveRunFinalOutput(db, row);
    assert.ok(final.receiptVerified && final.outputRevision);
    const baseRevisionId = final.outputRevision.revisionId;
    const frozen = frozenEdit(db, production.blobs, ownerId, run.id, baseRevisionId);
    assert.ok(frozen);
    const saved = snapshotFor(db, row).spec.operations[0]!.parameters;
    assert.deepEqual(frozen.parameters, saved);
    const qc = parseFinishingQcReceipt(final.attemptOutput?.detail);
    return { frozen, target: { runId: run.id, baseRevisionId }, row, final, qc };
  };
  const submit = async (intent: ToolRenderProject, parent?: string, source = request) => {
    const probes = await probeRenderInputs(db, production.blobs, scope, intent);
    const { run } = production.admitLocalRender(ownerId, conversationId, source, intent, probes, parent);
    return finish(run);
  };
  const start = (parameters: typeof params, sources = inputs) => submit({
    workId, title: "多镜头", scope: "局改", purpose: "draft", inputSources: sources, reviewInputs: [],
    operations: [{ operationId: "source", outputSlot: "video", inputs: sources, parameters, target: finalVideoTarget() }],
  });
  const command = (base: Awaited<ReturnType<typeof finish>>, commandId: string): RemixCommand => ({
    commandId, expectedRevision: base.frozen.view.revision, baseRevisionId: base.target.baseRevisionId,
    segments: base.frozen.view.segments.map(({ id, startMs, durationMs }) => ({ id, startMs, durationMs })) as RemixCommand["segments"],
  });
  const turn = (id: string, artifacts: { artifactId: string; revisionId: string }[] = []) => {
    const source = { requestId: id, messageId: "msg-" + id };
    insertMessage(db, now, { ...scope, id: source.messageId, requestId: id, role: "user", kind: "chat", state: "completed",
      createdSeq: nextSeq(db, "messages", conversationId), text: "修改剪辑", target: null, references: { ...emptyReferences(), artifacts } });
    insertQueuedRequest(db, now, { ...scope, id, messageId: source.messageId, commandId: id, text: "修改剪辑", target: null,
      skillId: null, modelId: null, queueSeq: nextQueueSeq(db, conversationId) });
    db.prepare("UPDATE requests SET state='completed',delivery_closed=1 WHERE id=?").run(id);
    return source;
  };
  const sample = async (digest: string, frames = 48) => (await promisify(execFile)("ffmpeg", [
    "-v", "error", "-i", production.blobs.filePath(digest), "-vf", "crop=32:32:260:160,scale=1:1",
    "-frames:v", String(frames), "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
  ], { encoding: "buffer" })).stdout;
  return { service, db, production, ownerId, scope, workId, now, conversationId, seed, inputs, replacement, submit, start, finish, command, turn, dir, request, sample };
}

test("本地渲染冻结后连续调整入点、拆镜、重排与换源，时间线与字幕无损保留", async t => {
  const { service, db, production, ownerId, scope, workId, now, conversationId, seed, inputs, replacement, submit, start } = await editRuntime(t);
  const tailProject: ToolRenderProject = {
    workId, title: "末镜保护", scope: "精剪", purpose: "draft", inputSources: inputs, reviewInputs: [],
    operations: [{ operationId: "tail", outputSlot: "video", inputs, target: finalVideoTarget(), parameters: {
      ...params, narration: { inputSlot: 1, timelineStartMs: 1500, gain: 1 },
      segments: [
        { kind: "video" as const, inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0 },
        { kind: "video" as const, inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 0 },
        { kind: "video" as const, inputSlot: 0, startMs: 3000, durationMs: 500, originalGain: 0 },
      ],
    } }],
  };
  const tailProbes = await probeRenderInputs(db, production.blobs, scope, tailProject);
  const planIds = async () => {
    const planned = await refineMixedConcatForRender(db, production.blobs, scope, tailProject, tailProbes);
    const render = planned.operations[0]!.parameters;
    assert.equal(render.assembly, "mixed_concat");
    return render.segmentIds;
  };
  assert.deepEqual(await planIds(), params.segmentIds, "无自动优化标志时必须保留明确提交的短尾");
  const voice = { artifactId: inputs[1]!.artifactId, revisionId: inputs[1]!.revisionId };
  const sub = registerSubtitle(db, now, scope, requireWork(db, ownerId, conversationId, workId), voice, {
    format: "subtitles", source: voice, alignment: "local_asr", stylePreset: "clean_bottom",
    cues: [{ id: "one", startMs: 50, endMs: 950, text: "第一句" }],
  }, null).artifact;
  const revision = service.readRevision(ownerId, sub.artifactId, sub.revisionId);
  const binding = revision.creationBinding!;
  recordReviewConfirmation(db, now, scope, {
    workId, groupId: binding.groupId, action: "approve",
    items: [{ itemId: binding.itemId, source: { kind: "artifact_revision", ...sub, digest: revision.digest } }],
  }, { kind: "pi_tool", sourceId: "approve" });
  const keyframes = Array.from({ length: 32 }, (_, i) => ({
    timeMs: 110 + i * 23, x: 0.1, y: 0.1, width: 0.15, height: 0.15,
  })) as VisualPatchKeyframes;
  const base: typeof params = {
    ...params, subtitles: { track: sub, mode: "soft" },
    visualPatches: [
      { kind: "blur_mask", id: "one", startMs: 50, endMs: 870, keyframes },
      { kind: "blur_mask", id: "two", startMs: 2010, endMs: 2830, keyframes: [{ ...keyframes[0]!, timeMs: 2220 }] },
    ],
  };
  const first = await start(base);
  const remix = (base: typeof first, order: [number, number, ...number[]], slip = 0) =>
    remixIntent(base.frozen, {
      commandId: "remix", expectedRevision: base.frozen.view.revision, baseRevisionId: base.target.baseRevisionId,
      segments: order.map(i => {
        const { id, startMs, durationMs } = base.frozen.view.segments[i]!;
        return { id, startMs: startMs + (id === "insert" ? slip : 0), durationMs };
      }) as [{ id: string; startMs: number; durationMs: number }],
    });
  assert.deepEqual(remix(first, [0, 1, 2]).operations[0]!.parameters, base);
  const edited = patchEdit(db, production.blobs, scope, {
    action: "patch", ...first.target, visualPatches: [{ ...base.visualPatches![1]!, opacity: 0 }],
  }).operations[0]!.parameters;
  assert.equal(edited.assembly, "mixed_concat");
  assert.deepEqual(edited.visualPatches, [base.visualPatches![0], { ...base.visualPatches![1]!, opacity: 0 }]);
  assert.deepEqual(edited.segmentIds, params.segmentIds);
  const slip = await submit(remix(first, [0, 1, 2], 125), first.row.id);
  const expected = structuredClone(base);
  Object.assign(expected.segments[1]!, { startMs: 1125 });
  assert.deepEqual(slip.frozen.parameters, expected);
  const split = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...slip.target, segmentTransforms: [{ startMs: 500, endMs: 1000, flipHorizontal: true }],
  }), slip.row.id);
  const reorder = await submit(remix(split, [2, 3, 0, 1]), split.row.id);
  const swap = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...reorder.target, pictureReplacements: [{ segmentId: "end", preserveOriginalAudio: false,
      replacementGain: 0, source: { artifactId: replacement.artifactId, revisionId: replacement.revisionId } }],
  }), reorder.row.id);
  const view = readRunContinuityDetail(db, production.blobs, ownerId, swap.row.id).editableTimeline;
  assert.ok(view.available);
  assert.deepEqual(frozenEdit(db, production.blobs, ownerId, first.row.id, first.target.baseRevisionId)?.parameters, base);
  const full = recutEdit(db, production.blobs, scope, { action: "recut", ...first.target, keep: [{ startMs: 0, endMs: 3000 }] });
  assert.deepEqual(full.operations[0]!.parameters, base);
  assert.deepEqual(swap.frozen.parameters.visualPatches, base.visualPatches);
  assert.deepEqual(swap.frozen.parameters.subtitles, base.subtitles);
  const still = await seed("image", "orange", true);
  const sourceCrop = { x: 0.125, y: 0.1, width: 0.6, height: 0.7 };
  const tracked = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...swap.target, visualPatches: [{
      id: "object", kind: "image_patch", source: { artifactId: still.artifactId, revisionId: still.revisionId },
      trackRegion: true, sourceCrop, startMs: 150, endMs: 800, keyframes: [{ ...keyframes[0]!, timeMs: 340 }],
    }],
  }), swap.row.id);
  const detail = readRunContinuityDetail(db, production.blobs, ownerId, tracked.row.id).editableTimeline;
  assert.ok(detail.available);
  assert.deepEqual(detail.visualPatches?.[2]?.sourceCrop, sourceCrop);
  assert.equal(detail.visualPatches?.[2]?.trackRegion, true);
  assert.equal(detail.visualPatches?.[2]?.keyframes[0]?.timeMs, 340);
  const moved = remix(tracked, [1, 0, 2, 3]).operations[0]!.parameters;
  assert.equal(moved.assembly, "mixed_concat");
  const object = moved.visualPatches?.[2];
  assert.deepEqual([object?.startMs, object?.keyframes[0]?.timeMs, object?.endMs], [1150, 1340, 1800]);
  const download = (format: string) => service.downloadSubtitles(ownerId, first.frozen.view.base.artifactId, first.target.baseRevisionId, format);
  const srt = download("srt"), vtt = download("vtt");
  assert.match(srt, /第一句/);
  assert.match(vtt, /WEBVTT/);
  assert.ok(service.readBlob(ownerId, first.final.outputBlobId!).path);
  assert.equal(download("srt"), srt);
  assert.equal(download("vtt"), vtt);
  assert.throws(() => service.downloadSubtitles("other", first.frozen.view.base.artifactId, first.target.baseRevisionId, "srt"));
});

test("第三镜入点变化不拆前两镜的跨镜跟踪，逐帧核对未改区并按原 ID 再改", async t => {
  const { service, db, production, ownerId, scope, seed, inputs, replacement, submit, start, command, finish, sample } = await editRuntime(t);
  const stamp = await seed("stamp", "orange", true);
  const base: typeof params = {
    ...canvas, segmentIds: params.segmentIds,
    segments: [params.segments[0], { ...params.segments[1]!, inputSlot: 1 }, params.segments[2]!],
    visualPatches: [{ id: "track", kind: "image_patch", inputSlot: 2, trackRegion: true, startMs: 500, endMs: 1500,
      keyframes: [{ timeMs: 750, x: 0.2, y: 0.2, width: 0.6, height: 0.6 }] }],
  };
  const first = await start(base, [inputs[0]!, replacement, stamp]);
  const edit = command(first, "move-last");
  edit.segments[2]!.startMs += 125;
  const second = await finish((await service.remix(ownerId, first.row.id, edit)).run);
  const before = await sample(first.final.outputBlobDigest!), after = await sample(second.final.outputBlobDigest!);
  assert.equal(before.length, 48 * 3);
  assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i++) {
    assert.ok(Math.abs(after[i]! - before[i]!) <= 8, `第 ${Math.floor(i / 3)} 帧的未改区域发生变化`);
  }
  assert.deepEqual(second.frozen.parameters.visualPatches, base.visualPatches);
  for (const [keep, expected] of [
    [[{ startMs: 0, endMs: 1000 }, { startMs: 1000, endMs: 2000 }], base.visualPatches],
    [[{ startMs: 0, endMs: 750 }], undefined],
    [[{ startMs: 1000, endMs: 3000 }], undefined],
  ] as const) {
    const recut = recutEdit(db, production.blobs, scope, {
      action: "recut", ...second.target, keep: [keep[0], ...keep.slice(1)],
    }).operations[0].parameters;
    assert.equal(recut.assembly, "mixed_concat");
    assert.deepEqual(recut.visualPatches, expected);
  }
  const third = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...second.target, visualPatches: [{ id: "track", kind: "blur_mask", startMs: 500, endMs: 900,
      keyframes: base.visualPatches![0]!.keyframes }],
  }), second.row.id);
  assert.deepEqual(third.frozen.parameters.visualPatches?.map(p => [p.id, p.kind]), [["track", "blur_mask"]]);
});

test("贴片有效帧先于保留区间确定，切点两侧不互借锚点", () => {
  const key = { timeMs: 1999, x: 0.2, y: 0.2, width: 0.6, height: 0.6 };
  const patch = { id: "track", kind: "image_patch", inputSlot: 1, trackRegion: true, startMs: 1500 } as const;
  const keep = [{ startMs: 0, endMs: 2000, offset: 0 }];
  const tail = [{ startMs: 2000, endMs: 3000, offset: 0 }];
  const atEnd = { ...patch, endMs: 2001, keyframes: [key] as [typeof key] };
  assert.equal(projectEditPatches([atEnd], keep, 24)?.[0].keyframes[0].timeMs, 1999);
  assert.equal(projectEditPatches([atEnd], tail, 24), undefined);
  // 相同毫秒在更长的贴片上落在第 48 帧，归后镜。不能按裁短后的时长把它钳回前镜。
  const longer = { ...atEnd, endMs: 2500 };
  assert.equal(projectEditPatches([longer], keep, 24), undefined);
  assert.deepEqual(projectEditPatches([longer], tail, 24)?.[0].keyframes, [{ ...key, timeMs: 0 }]);
  assert.equal(projectEditPatches([{ ...longer, keyframes: [{ ...key, timeMs: 1800 }, { ...key, timeMs: 2200 }] }], tail, 24), undefined);
});

test("重排到片头不产生负时间，相邻切点少分一帧仍保留末端的单帧贴片", () => {
  const patch = { id: "track", kind: "image_patch" as const, inputSlot: 1, trackRegion: true };
  const move = (startMs: number, endMs: number, begin: number, end: number) =>
    projectEditPatches([{ ...patch, startMs, endMs,
      keyframes: [{ timeMs: startMs, x: 0.2, y: 0.2, width: 0.6, height: 0.6 }] }],
    [{ startMs: begin, endMs: end, offset: 0 }], 24)![0];
  const head = move(980, 1500, 980, 2000);
  assert.equal(head.startMs, 0);
  assert.equal(head.keyframes[0].timeMs, 0);
  // 原镜 [24,48) 移至 [0,23)，原贴片 [46,47) 仍有完整的第 22 帧。
  const last = move(1917, 1958, 1020, 1980);
  assert.deepEqual([last.startMs, last.endMs, last.keyframes[0].timeMs].map(ms => Math.round(ms * 24 / 1000)), [22, 23, 22]);
});

test("末帧锚点随实际保留的原画继承，裁掉该帧不补锚", async t => {
  const { service, db, production, ownerId, scope, seed, inputs, replacement, start, command, finish, sample } = await editRuntime(t);
  // 参考图保留第二镜纹理供真实跟踪器比对，在取样区加入橙色标记。
  const stamp = await seed("stamp", undefined,
    "testsrc=size=640x360:rate=24,format=yuv420p,hflip,crop=384:216:128:72,drawbox=x=128:y=84:w=40:h=40:color=orange:t=fill");
  const base: typeof params = {
    ...canvas, segmentIds: params.segmentIds,
    segments: [params.segments[0], { ...params.segments[1]!, inputSlot: 1 }, params.segments[2]!],
    visualPatches: [{ id: "edge", kind: "image_patch", inputSlot: 2, trackRegion: true, startMs: 1500, endMs: 2001,
      keyframes: [{ timeMs: 1999, x: 0.2, y: 0.2, width: 0.6, height: 0.6 }] }],
  };
  const first = await start(base, [inputs[0]!, replacement, stamp]);
  const edit = command(first, "slip-after-anchor");
  edit.segments[2]!.startMs += 125;
  const next = await finish((await service.remix(ownerId, first.row.id, edit)).run);
  const before = await sample(first.final.outputBlobDigest!), after = await sample(next.final.outputBlobDigest!);
  assert.equal(before.length, 48 * 3);
  assert.equal(after.length, before.length);
  for (let f = 36; f < 48; f++) {
    const frame = before.subarray(f * 3, f * 3 + 3);
    assert.ok(frame[0]! > 180 && frame[1]! < 180 && frame[2]! < 35, `父版第 ${f} 帧缺少橙色贴片，RGB ${[...frame]}`);
    assert.ok(frame.every((v, i) => Math.abs(v - after[f * 3 + i]!) <= 8), `第 ${f} 帧的原画发生变化`);
  }
  assert.deepEqual(next.frozen.parameters.visualPatches, base.visualPatches);
  for (const [startMs, endMs] of [[0, 1958], [2000, 3000]] as const) {
    const recut = recutEdit(db, production.blobs, scope, {
      action: "recut", ...first.target, keep: [{ startMs, endMs }],
    }).operations[0].parameters;
    assert.equal(recut.assembly, "mixed_concat");
    assert.equal(recut.visualPatches, undefined);
  }
});

for (const independent of [true, false]) {
  test(`恢复历史版冻结 restoreSource，覆盖基版${independent ? "独立修订" : "局部换画版"}`, async t => {
    const { db, production, service, scope, ownerId, workId, inputs, replacement, submit, turn, finish, now } = await editRuntime(t);
    const original = await submit({
      workId, title: "初版", scope: "初剪", purpose: "draft", inputSources: inputs, reviewInputs: [],
      operations: [{ operationId: "source", outputSlot: "video", inputs, target: finalVideoTarget(),
        parameters: { ...params } }],
    }, undefined, turn("original"));
    const { groupId, itemId } = original.frozen.binding;
    const secondParams = structuredClone(original.frozen.parameters);
    Object.assign(secondParams.segments[0]!, { startMs: 1500 });
    const current = independent ? await submit({
      workId, title: "独立修订", scope: "重做", purpose: "draft", inputSources: inputs, reviewInputs: [],
      operations: [{ operationId: "other", outputSlot: "video", inputs, baseRevisionId: original.target.baseRevisionId,
        target: { group: { mode: "existing", groupId }, item: { mode: "existing", itemId } }, parameters: secondParams }],
    }, undefined, turn("current")) : await submit(patchEdit(db, production.blobs, scope, {
      action: "patch", ...original.target, pictureReplacements: [{ segmentId: "intro", preserveOriginalAudio: false,
        replacementGain: 0, source: { artifactId: replacement.artifactId, revisionId: replacement.revisionId } }],
    }), original.row.id, turn("current"));
    const restore = { ...current.target, restoreRunId: original.row.id, restoreRevisionId: original.target.baseRevisionId };
    assert.throws(() => patchEdit(db, production.blobs, scope, {
      action: "patch", ...restore, restoreRevisionId: current.target.baseRevisionId,
    }), /找不到/);
    const intent = independent
      ? patchEdit(db, production.blobs, scope, { action: "patch", ...restore })
      : recutEdit(db, production.blobs, scope, { action: "recut", ...restore, keep: [{ startMs: 0, endMs: 3000 }] });
    const source = { runId: original.row.id, revisionId: original.target.baseRevisionId };
    assert.equal(validatorFor("ToolRenderProject")(intent).ok, true);
    assert.equal(validatorFor("ToolRenderProject")({
      ...intent, operations: [{ ...intent.operations[0]!, restoreSource: source }],
    }).ok, false);
    const request = turn("restore");
    const viaEditVideo = async () => {
      const tools = new BusinessTools(db, () => now, LOCAL_CATALOG, undefined, production.blobs, undefined,
        production, undefined, false, undefined, service.edits);
      db.prepare("UPDATE requests SET state='running', execution_epoch=1, delivery_closed=0 WHERE id=?").run(request.requestId);
      const result = await tools.editVideo({
        actorId: ownerId, conversationId: scope.conversationId, requestId: request.requestId, actionSourceMessageId: request.messageId,
        executionEpoch: 1, toolCallId: "restore", target: null,
      } as RequestContext, { action: "patch", ...restore });
      assert.ok("runId" in result && result.runId);
      return finish({ id: result.runId });
    };
    const restored = independent ? await viaEditVideo() : await submit(intent, current.row.id, request);
    assert.equal(restored.row.remix_of_run_id, current.row.id);
    const snapshot = snapshotFor(db, restored.row);
    assert.equal(snapshot.kind, "local");
    const operation = snapshot.spec.operations[0]!;
    assert.equal(operation.target.baseRevisionId, current.target.baseRevisionId);
    assert.deepEqual(operation.restoreSource, source);
    assert.equal(validatorFor("LocalCreationSpec")(snapshot.spec).ok, true);
    assert.deepEqual(restored.frozen.parameters, original.frozen.parameters);
  });
}

test("跟踪投影保持非空帧区间和关键帧身份，累计量化增减一帧、重排、往返均有序", () => {
  for (const fps of [24, 25, 30, 60]) {
    const f = (ms: number) => Math.round(ms * fps / 1000);
    const ms = (n: number) => Math.round(n * 1000 / fps);
    const length = 1000 + ms(0.6), early = 1000 - ms(0.25);
    const changes = new Set<number>();
    for (const startMs of [1000, early]) {
      const endMs = startMs + length, a = f(startMs), b = f(endMs);
      const penultimate = ms(b - 2), last = ms(b - 1);
      for (const times of [
        [startMs, startMs + 1, penultimate + 2, last, endMs - 1, endMs],
        [penultimate, penultimate + 1, last],
        [last, last + 1, endMs],
      ]) {
        const patch = {
          id: "track", kind: "image_patch" as const, trackRegion: true, inputSlot: 2,
          startMs: times[0]!, endMs: times.at(-1)!,
          keyframes: times.map((timeMs, i) => ({ timeMs, x: i / 20, y: 0.2, width: 0.3, height: 0.4 })) as VisualPatchKeyframes,
        };
        const visible = (timeMs: number, end: number) => Math.min(f(timeMs), f(end) - 1);
        validateVisualPatches([patch], 640, 360, endMs, { fps });
        const cut = ms(visible(times[0]!, patch.endMs) + 1);
        assert.equal(projectEditPatches([patch], [{ startMs: cut, endMs, offset: 0 }], fps), undefined);
        for (const offset of [0, early, 1000, 1001, startMs + 1000, 1000 + ms(1)]) {
          const x = f(offset), y = f(offset + length);
          changes.add((y - x) - (b - a));
          const ranges = [{ startMs, endMs, offset }];
          if (!offset) ranges.push({ startMs: 0, endMs: startMs, offset: length });
          const projected = projectEditPatches([patch], ranges, fps)!;
          assert.equal(projected.length, 1);
          validateVisualPatches(projected, 640, 360, offset ? offset + length : endMs, { fps });
          const moved = projected[0];
          const expected = (t: number) => Math.min(y - 1, x + visible(t, patch.endMs) - a);
          assert.deepEqual([f(moved.startMs), f(moved.endMs)], [
            expected(patch.startMs), f(patch.endMs) === b ? y : Math.min(y, x + f(patch.endMs) - a),
          ]);
          assert.deepEqual(moved.keyframes.map(k => ({ ...k, timeMs: visible(k.timeMs, moved.endMs) })),
            patch.keyframes.map(k => ({ ...k, timeMs: expected(k.timeMs) })));
          if (x === a && y === b) assert.deepEqual(moved, patch);
          const back = projectEditPatches(projected, [{ startMs: offset, endMs: offset + length, offset: startMs }], fps)!;
          validateVisualPatches(back, 640, 360, endMs, { fps });
          if (offset === startMs + 1000) assert.deepEqual(back, [patch]);
        }
      }
    }
    assert.deepEqual(changes, new Set([-1, 0, 1]));
  }
});

test("密集关键帧重排到片尾仍保留全部原点和首锚，整数时间不足时拒绝有损投影", () => {
  const move = (startMs: number) => {
    const endMs = startMs + 32;
    const keyframes = Array.from({ length: 32 }, (_, i) => ({
      timeMs: startMs + i, x: i / 100, y: 0.2, width: 0.4, height: 0.4,
    })) as VisualPatchKeyframes;
    const patch = { kind: "image_patch" as const, trackRegion: true, inputSlot: 2, startMs, endMs, keyframes };
    validateVisualPatches([patch], 640, 360, endMs, { fps: 60 });
    const moved = projectEditPatches([patch], [{ startMs: 0, endMs, offset: 1010 }], 60)!;
    validateVisualPatches(moved, 640, 360, 1010 + endMs, { fps: 60 });
    assert.deepEqual(moved[0].keyframes.map(k => k.x), keyframes.map(k => k.x));
    return moved[0];
  };
  const ok = move(0);
  assert.deepEqual([ok.startMs, ok.endMs, ok.keyframes[0].timeMs].map(t => Math.round(t * 60 / 1000)), [61, 63, 61]);
  // 锚帧为 62 时，片尾只剩 [1025,1052] 共 28 个整数毫秒，不能舍弃原点或把首锚挪到前一帧。
  assert.throws(() => move(10), /无损容纳/);
});

test("首镜缩短后第二镜少一帧，原序关键帧随实片冻结且末帧仍显示", async t => {
  const { service, ownerId, seed, inputs, replacement, start, command, finish, sample } = await editRuntime(t);
  const stamp = await seed("stamp", undefined,
    "testsrc=size=640x360:rate=24,format=yuv420p,hflip,crop=384:216:128:72,drawbox=x=128:y=84:w=40:h=40:color=orange:t=fill");
  const keyframes = [1500, 1960, 2000].map(timeMs => ({ timeMs, x: 0.2, y: 0.2, width: 0.6, height: 0.6 })) as VisualPatchKeyframes;
  const parent = await start({
    ...canvas, segmentIds: params.segmentIds,
    segments: [params.segments[0], { ...params.segments[1]!, inputSlot: 1, durationMs: 1025 }, params.segments[2]!],
    visualPatches: [{ id: "track", kind: "image_patch", inputSlot: 2, trackRegion: true, startMs: 1500, endMs: 2025, keyframes }],
  }, [inputs[0]!, replacement, stamp]);
  const edit = command(parent, "shrink");
  edit.segments[0]!.durationMs -= 10;
  const child = await finish((await service.remix(ownerId, parent.row.id, edit)).run);
  const patch = child.frozen.parameters.visualPatches![0];
  const f = (ms: number) => Math.round(ms * 24 / 1000);
  assert.deepEqual([f(patch.startMs), f(patch.endMs)], [36, 48]);
  assert.deepEqual(patch.keyframes.map(k => Math.min(f(k.timeMs), 47)), [36, 47, 47]);
  const pixels = await sample(child.final.outputBlobDigest!, 49);
  assert.equal(pixels.length, 49 * 3);
  for (let i = 36; i < 48; i++) {
    const rgb = pixels.subarray(i * 3, i * 3 + 3);
    assert.ok(rgb[0]! > 180 && rgb[1]! < 180 && rgb[2]! < 35, `第 ${i} 帧缺少贴片，RGB ${[...rgb]}`);
  }
  assert.ok(pixels[48 * 3]! < 35 && pixels[48 * 3 + 2]! > 180);
});

test("连续原画跨非整帧切点，起点、终点和锚点各按所在源镜映射", () => {
  for (const fps of [24, 25, 30, 60]) {
    const asFrame = (ms: number) => Math.round(ms * fps / 1000);
    const cut = asFrame(2010);
    for (const anchor of [cut - 1, cut]) {
      const patch = { id: "track", kind: "image_patch" as const, trackRegion: true, inputSlot: 2, startMs: 1500, endMs: 2500,
        keyframes: [{ timeMs: Math.round(anchor * 1000 / fps), x: 0.2, y: 0.2, width: 0.6, height: 0.6 }] as VisualPatchKeyframes };
      for (const shift of [-42, -21, -20, -10, 0, 10, 15, 20, 21, 42]) {
        const patches = projectEditPatches([patch], [
          { startMs: 1000, endMs: 2010, offset: 1000 + shift },
          { startMs: 2010, endMs: 3010, offset: 2010 + shift },
        ], fps);
        assert.equal(patches?.length, 1);
        const moved = patches![0];
        const left = asFrame(1000 + shift) - asFrame(1000), right = asFrame(2010 + shift) - cut;
        assert.deepEqual([asFrame(moved.startMs), asFrame(moved.endMs), asFrame(moved.keyframes[0].timeMs)], [
          asFrame(1500) + left, asFrame(2500) + right,
          anchor === cut ? asFrame(2010 + shift) : Math.min(anchor + left, asFrame(2010 + shift) - 1),
        ], `${fps}fps, ${shift}ms, anchor ${anchor}`);
        if (left === 0 && right === 0) assert.deepEqual(moved, patch);
      }
    }
  }
});

for (const [endMs, timeMs, delta, anchor, from, to] of [
  [2001, 1999, 20, 47, 36, 48],
  [2500, 1999, -20, 48, 48, 60],
  [2500, 1975, 10, 47, 36, 48],
] as const) {
  test(`首镜时长调整 ${delta}ms 后跟踪仍在原镜 [${from},${to})，连续跨帧移动与重排`, async t => {
    const { service, ownerId, production, seed, inputs, replacement, start, command, finish, sample } = await editRuntime(t);
    const stamp = await seed("stamp", undefined, "testsrc=size=640x360:rate=24,format=yuv420p,"
      + (anchor < 48 ? "hflip," : "") + "crop=384:216:128:72,drawbox=x=128:y=84:w=40:h=40:color=orange:t=fill");
    const base: typeof params = {
      ...canvas, segmentIds: params.segmentIds,
      segments: [params.segments[0], { ...params.segments[1]!, inputSlot: 1 }, params.segments[2]!],
      visualPatches: [{ id: "edge", kind: "image_patch", inputSlot: 2, trackRegion: true, startMs: 1500, endMs,
        keyframes: [{ timeMs, x: 0.2, y: 0.2, width: 0.6, height: 0.6 }] }],
    };
    let current = await start(base, [inputs[0]!, replacement, stamp]);
    const before = await sample(current.final.outputBlobDigest!, 72);
    assert.equal(before.length, 72 * 3);
    // 切点附近可能有半透明羽化。逐帧对照实际原片，再核对目标中心的标记及相邻镜头。
    const source = (slot: number) => sample(production.blobs.get(ownerId, current.frozen.slots.get(slot)!).digest, 72);
    const [original, mirrored] = await Promise.all([source(0), source(1)]);
    const checkMarker = (pixels: Buffer, shift: number) => {
      const raw = anchor < 48 ? mirrored : original;
      for (let i = from; i < to; i++) {
        const rgb = pixels.subarray((i + shift) * 3, (i + shift + 1) * 3);
        assert.ok(rgb.some((v, c) => Math.abs(v - raw[i * 3 + c]!) >= 30), `原画第 ${i} 帧缺少贴片`);
      }
      const center = (from + 6 + shift) * 3;
      assert.ok(pixels[center]! > 180 && pixels[center + 1]! < 180 && pixels[center + 2]! < 35);
    };
    checkMarker(before, 0);
    const asFrame = (ms: number) => Math.round(ms * 24 / 1000);
    const check = (shift: number, start: number, end: number) => {
      const patches = current.frozen.parameters.visualPatches;
      assert.equal(patches?.length, 1);
      const patch = patches![0];
      const key = Math.min(asFrame(patch.endMs) - 1, asFrame(patch.keyframes[0].timeMs));
      assert.deepEqual([asFrame(patch.startMs), asFrame(patch.endMs), key], [start + shift, end + shift, anchor + shift]);
    };
    const resize = async (change: number, shift: number) => {
      const edit = command(current, "length-" + change);
      edit.segments[0]!.durationMs = 1000 + change;
      current = await finish((await service.remix(ownerId, current.row.id, edit)).run);
      const after = await sample(current.final.outputBlobDigest!, 75);
      assert.equal(after.length, (72 + shift) * 3);
      checkMarker(after, shift);
      for (let i = 24; i < 72; i++) {
        assert.ok(before.subarray(i * 3, i * 3 + 3).every((v, c) => Math.abs(v - after[(i + shift) * 3 + c]!) <= 8),
          `调整 ${change}ms 后，原第 ${i} 帧的跟踪发生变化`);
      }
      check(shift, 36, endMs === 2001 ? 48 : 60);
    };
    await resize(delta, 0);
    assert.deepEqual(current.frozen.parameters.visualPatches, base.visualPatches);
    if (delta === 20) {
      await resize(21, 1);
      await resize(-21, -1);
      await resize(0, 0);
    }
    const reorder = command(current, "swap");
    reorder.segments = [reorder.segments[0], reorder.segments[2]!, reorder.segments[1]!];
    current = await finish((await service.remix(ownerId, current.row.id, reorder)).run);
    const shift = anchor < 48 ? 24 : -24;
    check(shift, from, to);
    const reordered = await sample(current.final.outputBlobDigest!, 72);
    checkMarker(reordered, shift);
    const other = anchor < 48 ? original : mirrored;
    for (let i = from; i < to; i++) {
      assert.ok(reordered.subarray(i * 3, i * 3 + 3).every((v, c) => Math.abs(v - other[(i + shift) * 3 + c]!) <= 8),
        `重排后第 ${i} 帧的非目标镜串入了贴片`);
    }
  });
}
