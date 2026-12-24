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
import { projectLipSync, resolveAuthorizedSpeakerEvidence, resolveRealUserLipAuthorization } from "../src/server/agent/lip-contract.js";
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
const lipSync = { enabled: true, speakerName: "演讲者", segmentIndices: [0, 2] as [number, number] };
const params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
  ...canvas, segmentIds: ["intro", "insert", "end"],
  segments: [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
    { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 1000, originalGain: 0 },
    { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1000, originalGain: 0 },
  ],
  narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
  lipSync, audioProtection: "reencode",
};

test("原参数往返、深复制、旧版错误定位与不等价包装", () => {
  const op: LocalRenderOperation = {
    operationId: "base", kind: "render", model: null, outputSlot: "video",
    target: { groupId: "group", itemId: "item", baseRevisionId: null },
    inputs: [0, 1].map(i => ({ kind: "blob" as const, blobId: String(i), digest: "d" })),
    parameters: { ...params, lipSync: { ...lipSync, identityReference: { artifactId: "a", revisionId: "r" } } },
  };
  const wrapper: LocalRenderOperation = {
    ...op, operationId: "wrap", inputs: [{ kind: "operation_output", producerOperationId: "base", outputSlot: "video" }],
    parameters: { ...canvas, segmentIds: ["wrap"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
  };
  for (const mode of ["trace_source", "flatten_edit"] as const) {
    for (const targetOp of [op, wrapper]) {
      const result = resolveCanonicalRenderOperation({ targetOp, mode, allOperations: [op, wrapper] });
      assert.equal(result.kind, "resolved");
      assert.deepEqual(result.parameters, op.parameters);
      assert.notEqual(result.parameters.lipSync, (op.parameters as typeof params).lipSync);
    }
  }
  for (const bad of [[3], [], [-1], [0, 8]]) {
    const old = { ...op, parameters: { ...params, lipSync: { enabled: true, segmentIndices: bad as [number] } } };
    assert.equal(resolveCanonicalRenderOperation({ targetOp: old }).kind, "ambiguous");
  }
  assert.equal(wrapper.parameters.assembly, "mixed_concat");
  wrapper.parameters.lipSync = true;
  assert.notEqual(resolveCanonicalRenderOperation({ targetOp: wrapper, allOperations: [op, wrapper] }).kind, "resolved");
});

test("默认口型只投影到已有画面，全部换源或裁掉明确目标时不会扩大为全片", () => {
  assert.deepEqual(projectLipSync({ ...params, lipSync: true }, [null, "end", "intro", "new"]), {
    enabled: true, segmentIndices: [1, 2],
  });
  assert.equal(projectLipSync(params, ["insert", null]), false);
  assert.equal(projectLipSync({ ...params, lipSync: false }, ["intro"]), false);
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

// 仅替代离线口型模型。记录它真正收到的参考图与采样点，叠层仍经本地 FFmpeg 合成。
async function observeLipEngine(t: TestContext, dir: string) {
  const script = path.join(dir, "observe.py");
  const previous = process.env.FRAME_LIP_SCRIPT;
  t.after(() => {
    if (previous === undefined) delete process.env.FRAME_LIP_SCRIPT;
    else process.env.FRAME_LIP_SCRIPT = previous;
  });
  await writeFile(script, `import json, subprocess, sys
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
frames = round(float(args["--audio-duration-ms"]) * 24 / 1000)
with open(__file__ + ".jsonl", "a") as log:
    print(json.dumps([args.get("--identity-reference"), int(args["--corpus-center-ms"]), frames]), file=log)
subprocess.run([args["--ffmpeg"], "-v", "error", "-f", "lavfi", "-i", "color=white:s=48x32:r=24,format=argb",
    "-frames:v", str(frames), "-c:v", "qtrle", args["--overlay-out"]], check=True)
print(json.dumps(dict(applied=True, status="applied", roi=dict(x=96,y=112,width=48,height=32),
    frame_stats=dict(total=frames, active=frames))))
`);
  process.env.FRAME_LIP_SCRIPT = script;
  return async () => (await readFile(script + ".jsonl", "utf8")).trim().split("\n").map(line => JSON.parse(line));

}

test("本地渲染冻结后连续调整入点、拆镜、重排与换源，授权只读精确操作", async t => {
  const { service, db, production, ownerId, scope, workId, now, conversationId, seed, inputs, replacement, submit, start } = await editRuntime(t);
  const tailProject: ToolRenderProject = {
    workId, title: "末镜保护", scope: "精剪", purpose: "draft", inputSources: inputs, reviewInputs: [],
    operations: [{ operationId: "tail", outputSlot: "video", inputs, target: finalVideoTarget(), parameters: {
      ...params, narration: { inputSlot: 1, timelineStartMs: 1500, gain: 1 },
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0 },
        { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 0 },
        { kind: "video", inputSlot: 0, startMs: 3000, durationMs: 500, originalGain: 0 },
      ],
    } }],
  };
  const tailProbes = await probeRenderInputs(db, production.blobs, scope, tailProject);
  const planIds = async () => {
    const planned = await refineMixedConcatForRender(db, production.blobs, scope, tailProject, tailProbes);
    const render = planned.operations[0].parameters;
    assert.equal(render.assembly, "mixed_concat");
    return render.segmentIds;
  };
  assert.deepEqual(await planIds(), params.segmentIds);
  const tailParams = tailProject.operations[0].parameters;
  assert.equal(tailParams.assembly, "mixed_concat");
  tailParams.lipSync = false;
  assert.deepEqual(await planIds(), params.segmentIds, "关闭口型也必须保留明确提交的短尾");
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
      { kind: "blur_mask", id: "two", startMs: 2010, endMs: 2830, keyframes: [{ ...keyframes[0], timeMs: 2220 }] },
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
  assert.deepEqual(remix(first, [0, 1, 2]).operations[0].parameters, base);
  const edited = patchEdit(db, production.blobs, scope, {
    action: "patch", ...first.target, visualPatches: [{ ...base.visualPatches![1]!, opacity: 0 }],
  }).operations[0].parameters;
  assert.equal(edited.assembly, "mixed_concat");
  assert.deepEqual(edited.visualPatches, [base.visualPatches![0], { ...base.visualPatches![1], opacity: 0 }]);
  assert.deepEqual(edited.segmentIds, params.segmentIds);
  const slip = await submit(remix(first, [0, 1, 2], 125), first.row.id);
  const expected = structuredClone(base);
  Object.assign(expected.segments[1]!, { startMs: 1125 });
  assert.deepEqual(slip.frozen.parameters, expected);
  const split = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...slip.target, segmentTransforms: [{ startMs: 500, endMs: 1000, flipHorizontal: true }],
  }), slip.row.id);
  assert.deepEqual(split.frozen.parameters.lipSync, { ...lipSync, segmentIndices: [0, 1, 3] });
  const reorder = await submit(remix(split, [2, 3, 0, 1]), split.row.id);
  assert.deepEqual(reorder.frozen.parameters.lipSync, { ...lipSync, segmentIndices: [1, 2, 3] });
  const swap = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...reorder.target, pictureReplacements: [{ segmentId: "end", preserveOriginalAudio: false,
      replacementGain: 0, source: { artifactId: replacement.artifactId, revisionId: replacement.revisionId } }],
  }), reorder.row.id);
  assert.deepEqual(swap.frozen.parameters.lipSync, { ...lipSync, segmentIndices: [2, 3] });
  const view = readRunContinuityDetail(db, production.blobs, ownerId, swap.row.id).editableTimeline;
  assert.ok(view.available);
  assert.deepEqual(view.lipSync, swap.frozen.parameters.lipSync);
  assert.deepEqual(frozenEdit(db, production.blobs, ownerId, first.row.id, first.target.baseRevisionId)?.parameters, base);
  const full = recutEdit(db, production.blobs, scope, { action: "recut", ...first.target, keep: [{ startMs: 0, endMs: 3000 }] });
  assert.deepEqual(full.operations[0].parameters, base);
  assert.deepEqual(swap.frozen.parameters.visualPatches, base.visualPatches);
  assert.deepEqual(swap.frozen.parameters.subtitles, base.subtitles);
  const still = await seed("image", "orange", true);
  const sourceCrop = { x: 0.125, y: 0.1, width: 0.6, height: 0.7 };
  const tracked = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...swap.target, visualPatches: [{
      id: "object", kind: "image_patch", source: { artifactId: still.artifactId, revisionId: still.revisionId },
      trackRegion: true, sourceCrop, startMs: 150, endMs: 800, keyframes: [{ ...keyframes[0], timeMs: 340 }],
    }],
  }), swap.row.id);
  const detail = readRunContinuityDetail(db, production.blobs, ownerId, tracked.row.id).editableTimeline;
  assert.ok(detail.available);
  assert.deepEqual(detail.visualPatches?.[2]?.sourceCrop, sourceCrop);
  assert.equal(detail.visualPatches?.[2]?.trackRegion, true);
  assert.equal(detail.visualPatches?.[2]?.keyframes[0]?.timeMs, 340);
  const moved = remix(tracked, [1, 0, 2, 3]).operations[0].parameters;
  assert.equal(moved.assembly, "mixed_concat");
  const object = moved.visualPatches?.[2];
  assert.deepEqual([object?.startMs, object?.keyframes[0]?.timeMs, object?.endMs], [1150, 1340, 1800]);
  const old = { ...first.row, snapshot_id: "multi" };
  const spec = snapshotFor(db, first.row).spec;
  const other = { ...spec.operations[0], operationId: "other", parameters: { ...params, lipSync: false } };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(old.snapshot_id, JSON.stringify({ ...spec, operations: [...spec.operations, other], finalOutput: { operationId: "other", outputSlot: "video" } }), "multi", now);
  assert.equal(resolveRealUserLipAuthorization(db, old).authorized, false);
  assert.equal(resolveRealUserLipAuthorization(db, old, { operationId: "source" }).authorized, true);
  assert.equal(resolveRealUserLipAuthorization(db, old, { operationId: "missing" }).authorized, false);
  const download = (format: string) => service.downloadSubtitles(ownerId, first.frozen.view.base.artifactId, first.target.baseRevisionId, format);
  const srt = download("srt"), vtt = download("vtt");
  assert.match(srt, /第一句/);
  assert.match(vtt, /WEBVTT/);
  // 模拟旧记录中已经发生的有损写回，只用同版收据发现矛盾，不用其他版配置补齐。
  db.prepare(`INSERT INTO production_snapshots(id,spec_json,digest,created_at)
    SELECT 'legacy',json_remove(spec_json,'$.operations[0].parameters.lipSync'),'legacy',created_at
    FROM production_snapshots WHERE id=?`).run(first.row.snapshot_id);
  db.prepare("UPDATE production_runs SET snapshot_id='legacy' WHERE id=?").run(first.row.id);
  const oldView = readRunContinuityDetail(db, production.blobs, ownerId, first.row.id).editableTimeline;
  assert.equal(oldView.available, false);
  assert.match(oldView.reason, /口型/);
  assert.ok(resolveRunFinalOutput(db, runRow(db, first.row.id)).outputRevision);
  assert.throws(() => patchEdit(db, production.blobs, scope, { action: "patch", ...first.target, narrationGain: 0.8 }), /口型/);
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
      keyframes: base.visualPatches![0].keyframes }],
  }), second.row.id);
  assert.deepEqual(third.frozen.parameters.visualPatches?.map(p => [p.id, p.kind]), [["track", "blur_mask"]]);
});

test("service.remix 独立通知不冒充用户，连续微调沿用原用户和目标，原请求停手后禁止继续", async t => {
  const { service, ownerId, db, start, command, finish, dir } = await editRuntime(t);
  const calls = await observeLipEngine(t, dir);
  const parent = await start({ ...params, lipSync: { enabled: true, segmentIndices: [0] } });
  const original = resolveRealUserLipAuthorization(db, parent.row);
  assert.ok(original.authorized && original.sourceMessageIds.length);
  const cmd = { ...command(parent, "volume"), narrationGain: 0.8 };
  const child = await finish((await service.remix(ownerId, parent.row.id, cmd)).run);
  assert.notEqual(child.row.source_request_id, parent.row.source_request_id);
  assert.equal((await service.remix(ownerId, parent.row.id, cmd)).run.id, child.row.id);
  assert.equal(child.frozen.parameters.narration?.gain, 0.8);
  assert.deepEqual(resolveRealUserLipAuthorization(db, child.row), original);
  assert.equal(child.qc?.lipSync?.authorized, true);
  assert.deepEqual(child.qc?.lipSync?.segments.map(s => s.segmentIndex), [0]);
  const slip = command(child, "slip");
  slip.segments[2]!.startMs += 125;
  const shifted = await finish((await service.remix(ownerId, child.row.id, slip)).run);
  assert.deepEqual(resolveRealUserLipAuthorization(db, shifted.row), original);
  const move = command(shifted, "reorder");
  move.segments.reverse();
  const next = await finish((await service.remix(ownerId, shifted.row.id, move)).run);
  assert.deepEqual(resolveRealUserLipAuthorization(db, next.row), { ...original, segmentIndices: [2] });
  assert.deepEqual(next.qc?.lipSync?.segments.map(s => s.segmentIndex), [2]);
  for (const version of [parent, child, shifted, next]) assert.equal(version.qc?.lipSync?.segments[0]?.activeFrames, 24);
  assert.deepEqual(await calls(), Array(4).fill([null, 500, 24]));
  assert.equal(resolveRealUserLipAuthorization(db, child.row, { lipSync: true }).authorized, false);
  assert.equal(resolveRealUserLipAuthorization(db, { ...child.row, source_request_id: parent.row.source_request_id }).authorized, false);
  db.prepare("UPDATE requests SET command_id='unbound' WHERE id=?").run(child.row.source_request_id);
  assert.equal(resolveRealUserLipAuthorization(db, next.row).authorized, false);
  db.prepare("UPDATE requests SET command_id=? WHERE id=?").run(cmd.commandId, child.row.source_request_id);
  const count = () => db.prepare("SELECT COUNT(*) FROM production_runs").pluck().get();
  const n = count();
  db.prepare("UPDATE requests SET stop_requested=1 WHERE id=?").run(parent.row.source_request_id);
  assert.equal(resolveRealUserLipAuthorization(db, next.row).authorized, false);
  await assert.rejects(service.remix(ownerId, next.row.id, command(next, "denied")), /口型|停手/);
  assert.equal(count(), n);
});

test("非目标镜换源不能改变指定镜头的身份判断", async t => {
  const { production, scope, db, start, submit, replacement, inputs } = await editRuntime(t);
  const first = await start({ ...params, lipSync: { enabled: true, segmentIndices: [0] } });
  const next = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...first.target, pictureReplacements: [{ segmentId: "insert", preserveOriginalAudio: false,
      replacementGain: 0, source: { artifactId: replacement.artifactId, revisionId: replacement.revisionId } }],
  }), first.row.id);
  const auth = resolveRealUserLipAuthorization(db, next.row);
  const originalSlot = next.frozen.parameters.segments[0].inputSlot;
  const replacementSlot = next.frozen.parameters.segments[1]!.inputSlot;
  assert.deepEqual(next.frozen.inputs[originalSlot], inputs[0]);
  assert.deepEqual(next.frozen.inputs[replacementSlot], replacement);
  assert.deepEqual(auth.targetInputSlots, [originalSlot]);
  const missing = resolveAuthorizedSpeakerEvidence({
    db, blobs: production.blobs, run: next.row, auth,
    candidateSlots: [{ slot: replacementSlot, blobId: next.frozen.slots.get(replacementSlot)!, digest: replacement.digest, filePath: "other" }],
  });
  assert.equal(missing.constraintMode, "unverified_blocked");
  assert.equal(first.qc?.lipSync?.identityConstraint, "single_slot");
  assert.equal(next.qc?.lipSync?.identityConstraint, "single_slot");
  assert.deepEqual(next.qc?.lipSync?.segments.map(s => s.segmentIndex), [0]);
});

test("不同真实请求只改第三镜，后加的图片不能取代首轮的身份依据", async t => {
  const { db, production, scope, seed, start, submit, turn, dir, request, ownerId } = await editRuntime(t);
  const calls = await observeLipEngine(t, dir);
  const a = await seed("portrait", "red", true), b = await seed("badge", "blue", true);
  db.prepare("UPDATE messages SET references_json=? WHERE id=?")
    .run(JSON.stringify({ ...emptyReferences(), artifacts: [a] }), request.messageId);
  const first = await start({ ...params, lipSync: { enabled: true, segmentIndices: [0] } });
  const next = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...first.target, segmentTransforms: [{ segmentId: "end", flipHorizontal: true }],
  }), first.row.id, turn("mirror"));
  const third = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...next.target, visualPatches: [{ id: "badge", kind: "image_patch", source: { artifactId: b.artifactId, revisionId: b.revisionId },
      startMs: 2000, endMs: 3000, keyframes: [{ timeMs: 2000, x: 0.2, y: 0.2, width: 0.1, height: 0.1 }] }],
  }), next.row.id, turn("badge", [b]));
  const blobId = db.prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id=?").pluck().get(a.revisionId) as string;
  const originalImage = production.blobs.filePath(production.blobs.get(ownerId, blobId).digest);
  for (const version of [first, next, third]) {
    assert.equal(version.qc?.lipSync?.identityConstraint, "reference_image");
    assert.equal(version.qc?.lipSync?.segments[0]?.activeFrames, 24);
  }
  assert.deepEqual(await calls(), Array(3).fill([originalImage, 500, 24]));
  db.prepare("UPDATE requests SET stop_requested=1 WHERE id='mirror'").run();
  assert.equal(resolveRealUserLipAuthorization(db, third.row).authorized, false);
});

test("变速镜拆分仍按原画源时间取样，同槽位偏移保留后半段口型", async t => {
  const { db, production, scope, start, submit, dir, turn } = await editRuntime(t);
  const calls = await observeLipEngine(t, dir);
  const base = structuredClone(params);
  base.lipSync = { enabled: true, segmentIndices: [0] };
  const firstSegment = base.segments[0];
  assert.equal(firstSegment.kind, "video");
  firstSegment.timeAnchors = [{ targetMs: 0, sourceMs: 0 }, { targetMs: 1000, sourceMs: 500 }];
  const parent = await start(base);
  const child = await submit(patchEdit(db, production.blobs, scope, {
    action: "patch", ...parent.target, segmentTransforms: [{ startMs: 0, endMs: 500, flipHorizontal: true }],
  }), parent.row.id, turn("split"));
  assert.deepEqual(child.frozen.parameters.lipSync, { enabled: true, segmentIndices: [0, 1] });
  assert.deepEqual(child.qc?.lipSync?.segments.map(s => [s.segmentIndex, s.activeFrames, s.status]), [[0, 12, "applied"], [1, 12, "applied"]]);
  assert.deepEqual(await calls(), [[null, 250, 24], [null, 125, 12], [null, 375, 12]]);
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
  test(`恢复历史版按真实来源核验身份，覆盖基版${independent ? "独立使用另一参考图" : "已关闭口型"}`, async t => {
    const { db, production, service, scope, ownerId, workId, seed, inputs, replacement, submit, turn, finish, now, dir } = await editRuntime(t);
    const calls = await observeLipEngine(t, dir);
    const a = await seed("portrait-a", "red", true), b = await seed("portrait-b", "blue", true);
    const original = await submit({
      workId, title: "初版", scope: "初剪", purpose: "draft", inputSources: inputs, reviewInputs: [],
      operations: [{ operationId: "source", outputSlot: "video", inputs, target: finalVideoTarget(),
        parameters: { ...params, lipSync: { enabled: true, segmentIndices: [0] } } }],
    }, undefined, turn("original", [a]));
    const { groupId, itemId } = original.frozen.binding;
    const secondParams = structuredClone(original.frozen.parameters);
    Object.assign(secondParams.segments[0], { startMs: 1500 });
    const current = independent ? await submit({
      workId, title: "独立修订", scope: "重做", purpose: "draft", inputSources: inputs, reviewInputs: [],
      operations: [{ operationId: "other", outputSlot: "video", inputs, baseRevisionId: original.target.baseRevisionId,
        target: { group: { mode: "existing", groupId }, item: { mode: "existing", itemId } }, parameters: secondParams }],
    }, undefined, turn("current", [b])) : await submit(patchEdit(db, production.blobs, scope, {
      action: "patch", ...original.target, pictureReplacements: [{ segmentId: "intro", preserveOriginalAudio: false,
        replacementGain: 0, source: { artifactId: replacement.artifactId, revisionId: replacement.revisionId } }],
    }), original.row.id, turn("current"));
    if (!independent) assert.equal(current.frozen.parameters.lipSync, false);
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
      ...intent, operations: [{ ...intent.operations[0], restoreSource: source }],
    }).ok, false);
    const request = turn("restore", independent ? [a] : []);
    const probes = await probeRenderInputs(db, production.blobs, scope, intent);
    const count = () => db.prepare("SELECT COUNT(*) FROM production_runs").pluck().get();
    const previous = count();
    const stop = (id: string, value: number) => db.prepare("UPDATE requests SET stop_requested=? WHERE id=?").run(value, id);
    for (const id of ["original", "restore"]) {
      stop(id, 1);
      assert.throws(() => production.admitLocalRender(ownerId, scope.conversationId, request, intent, probes, current.row.id),
        { code: "AUTHORIZATION_REQUIRED" });
      assert.equal(count(), previous);
      stop(id, 0);
    }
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
    const operation = snapshot.spec.operations[0];
    assert.equal(operation.target.baseRevisionId, current.target.baseRevisionId);
    assert.deepEqual(operation.restoreSource, source);
    assert.equal(validatorFor("LocalCreationSpec")(snapshot.spec).ok, true);
    assert.deepEqual(restored.frozen.parameters, original.frozen.parameters);
    const image = (revisionId: string) => {
      const blobId = db.prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id=?").pluck().get(revisionId) as string;
      return production.blobs.filePath(production.blobs.get(ownerId, blobId).digest);
    };
    const originalCall = [image(a.revisionId), 500, 24];
    assert.deepEqual(await calls(), [originalCall, ...(independent ? [[image(b.revisionId), 2000, 24]] : []), originalCall]);
    assert.equal(restored.qc?.lipSync?.segments[0]?.activeFrames, 24);
    assert.deepEqual(resolveRealUserLipAuthorization(db, restored.row).sourceMessageIds, ["msg-original"]);
    for (const requestId of ["restore", "original"]) {
      stop(requestId, 1);
      assert.equal(resolveRealUserLipAuthorization(db, restored.row).authorized, false);
      stop(requestId, 0);
    }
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
