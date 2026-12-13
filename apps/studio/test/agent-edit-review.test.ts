import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { localChoices, speechChoices } from "../src/server/agent/edit-analysis.js";
import { judgeSelection } from "../src/server/agent/edit-judgment.js";
import { editSubtitles } from "../src/server/agent/subtitle-service.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { recordReviewConfirmation, requireWork, workProjection } from "../src/server/agent/creative-work.js";
import { EventHub } from "../src/server/agent/event-log.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { directEdit, recutEdit } from "../src/server/agent/source-edit.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import type { EditCommand, EditJob, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";

const run = promisify(execFile);
test("原件→后段取材→成片跨段删除→恢复；建议改版、旧页冲突、丢回执与原生渲染", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "edit-jobs-"));
  const runtime = await buildLocalRuntime(dir);
  const { service, database: db } = runtime, production = runtime.production!, ownerId = "local-owner";
  const now = "2026-12-12T00:00:00.000Z";
  const scope = { ownerId, conversationId: service.createConversation(ownerId, { commandId: "create", title: "素材剪辑" }).conversation.id };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId,message_id AS messageId FROM requests WHERE conversation_id=?").get(scope.conversationId) as { requestId: string; messageId: string };
  const media = async (id: string, duration: number, picture: string, rotate = false, audio = `sine=f=880:r=48000:d=${duration}`) => {
    const file = path.join(dir, `${id}.mp4`);
    await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", audio, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", file]);
    const inputFile = rotate ? path.join(dir, id + "-portrait.mp4") : file;
    if (rotate) await run("ffmpeg", ["-v","error","-display_rotation","90","-i",file,"-c","copy",inputFile]);
    const blob = await production.blobs.persistFromFileAsync(ownerId, scope.conversationId, inputFile, "video/mp4", duration * 1000);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',0,?,?,?)")
      .run(id, scope.conversationId, ownerId, id, nextSeq(db, "artifacts", scope.conversationId), now, now);
    const row = insertRevision(db, now, getArtifactRow(db, ownerId, id)!, null, { title: id, kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: duration * 1000 } }, null, "user_upload");
    return { artifactId: id, revisionId: row.id };
  };
  const wait = async (id: string) => {
    for (let i = 0; i < 10 && service.getRun(ownerId, id).state !== "succeeded"; i++) await runtime.worker!.pollOnce();
    const result = service.getRun(ownerId, id);
    assert.equal(result.state, "succeeded", JSON.stringify(result.issue));
    assert.equal(result.finance, null);
    const ref = result.outputRevisions[0]!;
    const { content } = service.readRevision(ownerId, ref.artifactId, ref.revisionId);
    assert.ok(content.format === "media");
    const file = service.readBlob(ownerId, content.blobId).path;
    return { file, runId: id, baseRevisionId: ref.revisionId, ms: (await probeVideoFile(file)).videoDurationMs };
  };
  const submit = async (intent: ToolRenderProject) => wait(production.admitLocalRender(ownerId, scope.conversationId, request, intent,
    await probeRenderInputs(db, production.blobs, scope, intent)).run.id);
  let transcriptions = 0;
  const edits = new EditService(db, () => now, new EventHub(), production, async () => {
    transcriptions++;
    return { words: [{ text: "不是十元。", offsetMs: 0, durationMs: 1000 }, { text: "结论要保留。", offsetMs: 3000, durationMs: 800 }], starts: [0, 3000], ends: [1000, 3800] };
  });
  t.after(async () => { await edits.close(); await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const long = await media("long", 300, "color=red:r=4:s=320x180:d=300,drawbox=color=blue:t=fill:enable='between(t,190,201.99)'");
  const tail = directEdit(db, scope, { action: "direct", workId, clips: [{ source: long, startMs: 190000, endMs: 202000 }] });
  const output = await submit(tail);
  assert.equal(output.ms, 12000);
  const color = await run("ffmpeg", ["-v", "error", "-i", output.file, "-vf", "fps=1,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { encoding: "buffer" });
  assert.equal(color.stdout.length, 36);
  for (let i = 0; i < 36; i += 3) assert.ok(color.stdout[i + 2]! > 160 && color.stdout[i]! < 80);
  const source = await media("talk", 4, "testsrc2=s=640x360:r=24:d=4");
  const trim = await submit(directEdit(db, scope, { action: "direct", workId, clips: [{ source, startMs: 3000, endMs: 4000 }] }));
  const extended = await submit(recutEdit(db, production.blobs, scope, { action: "recut", ...trim, keep: [{ startMs: 0, endMs: 1000 }], restoreHeadMs: 1000 }));
  assert.equal(extended.ms, 2000);
  assert.equal((await probeVideoFile(trim.file)).videoDurationMs, 1000);
  await t.test("配乐按成片剪点同步跳转并可再次取段", async () => {
    const file = path.join(dir, "markers.wav");
    await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "aevalsrc=0.2*sin(2*PI*(300+100*floor(t))*t):s=48000:d=4", file]);
    const audio = await production.blobs.persistFromFileAsync(ownerId, scope.conversationId, file, "audio/wav", 4000);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',0,?,?,?)")
      .run("markers", scope.conversationId, ownerId, "逐秒标记", nextSeq(db, "artifacts", scope.conversationId), now, now);
    const row = insertRevision(db, now, getArtifactRow(db, ownerId, "markers")!, null, { title: "逐秒标记", kind: "audio", content: {
      format: "media", mimeType: "audio/wav", blobId: audio.id, durationMs: 4000 } }, null, "user_upload");
    const base = await submit(directEdit(db, scope, { action: "direct", workId, music: { artifactId: "markers", revisionId: row.id },
      musicGain: 1, clips: [{ source, startMs: 0, endMs: 4000, gain: 0 }] }));
    const frequencies = async (output: string, expected: number[]) => {
      const { stdout } = await run("ffmpeg", ["-v", "error", "-i", output, "-map", "0:a", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"], { encoding: "buffer" });
      for (const [i, hz] of expected.entries()) {
        let positive = 0;
        for (let j = (i + 0.25) * 96000; j < (i + 0.75) * 96000; j += 2)
          if (stdout.readInt16LE(j - 2) <= 0 && stdout.readInt16LE(j) > 0) positive++;
        assert.ok(Math.abs(positive * 2 - hz) <= 2, `第 ${i + 1} 秒应为 ${hz} Hz，实际 ${positive * 2} Hz`);
      }
    };
    await frequencies(base.file, [300, 400, 500, 600]);
    const middle = await submit(recutEdit(db, production.blobs, scope, { action: "recut", ...base, keep: [{ startMs: 0, endMs: 1000 }, { startMs: 3000, endMs: 4000 }] }));
    await frequencies(middle.file, [300, 600]);
    const end = await submit(recutEdit(db, production.blobs, scope, { action: "recut", ...middle, keep: [{ startMs: 1000, endMs: 2000 }] }));
    await frequencies(end.file, [600]);
  });
  const original = await submit(directEdit(db, scope, { action: "direct", workId, clips: [{ source: long, startMs: 190000, endMs: 199000 }, { source, startMs: 0, endMs: 4000 }] }));
  const cut = recutEdit(db, production.blobs, scope, { action: "recut", ...original, keep: [{ startMs: 0, endMs: 8000 }, { startMs: 10000, endMs: 13000 }] });
  const params = cut.operations[0].parameters;
  assert.ok(params.assembly === "mixed_concat");
  assert.deepEqual(params.segments.map(c => [c.kind === "video" && c.startMs, c.durationMs]), [[190000, 8000], [1000, 3000]]);
  const shortened = await submit(cut);
  assert.equal(shortened.ms, 11000);
  const restored = await submit(recutEdit(db, production.blobs, scope, { action: "recut", ...shortened, restoreRunId: original.runId, restoreRevisionId: original.baseRevisionId, keep: [{ startMs: 0, endMs: 13000 }] }));
  assert.equal(restored.ms, 13000);
  assert.equal((await probeVideoFile(shortened.file)).videoDurationMs, 11000);
  await t.test("调换直剪顺序保留长段的横屏画布，成片不能再继承竖片的旋转标记", async () => {
    const phone = await media("phone", 2, "testsrc2=s=320x180:r=24:d=2", true);
    const clips = [{source:phone,startMs:0,endMs:500},{source,startMs:1000,endMs:2000}];
    for (const [a,b] of [[0,1],[1,0]] as const) {
      const cut = await submit(directEdit(db, scope, {action:"direct", workId, clips:[clips[a]!,clips[b]!]}));
      const facts = await probeVideoFile(cut.file);
      assert.deepEqual([facts.displayWidth ?? facts.width, facts.displayHeight ?? facts.height], [1280,720]);
    }
  });
  const count = () => db.prepare("SELECT COUNT(*) FROM production_runs").pluck().get();
  const before = count();
  const { id } = edits.suggest(scope, request.requestId, { action: "suggest", mode: "speech", targetMs: 5000, goal: "保留否定和结论", workId, sources: [source] });
  for (let i = 0; i < 100 && edits.read(scope, id).state === "running"; i++) await delay(50);
  const v1 = edits.read(scope, id);
  assert.equal(v1.state, "ready", v1.stage);
  assert.throws(() => edits.read({ ...scope, ownerId: "other" }, id), { code: "NOT_FOUND" });
  assert.equal(v1.decision!.durationMs, 2360);
  const signal = new AbortController().signal;
  const wav = await edits.previewJoin(scope, id, 1, 1, signal);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt32LE(40), 2 * 48000 * 4);
  await assert.rejects(edits.previewJoin(scope, id, 1, 2, signal), { code: "INVALID_INPUT" });
  await assert.rejects(edits.previewJoin({...scope,ownerId:"other"}, id, 1, 1, signal), { code: "NOT_FOUND" });
  assert.equal(count(), before);
  await assert.rejects(submit(tail), { code: "AUTHORIZATION_REQUIRED" });
  const order = v1.decision!.items.map(c => c.id);
  const v2 = await edits.command(scope, id, { action: "revise", commandId: "revise", expectedRevision: v1.revision, order, locked: [order[2]!] });
  assert.equal(v2.decision!.durationMs, 4000);
  assert.equal(edits.read(scope, id, 1).decision!.durationMs, 2360);
  const accept: EditCommand = { action: "confirm", commandId: "confirm", expectedRevision: v2.revision, plan: v2.decision!.plan, captions: v2.decision!.captions, subtitleMode: "soft", reviewed: true };
  await assert.rejects(edits.command(scope, id, { ...accept, plan: v1.decision!.plan }), { code: "STALE_REVISION" });
  assert.equal(count(), before);
  const [receipt, replay] = await Promise.all([edits.command(scope, id, accept), edits.command(scope, id, accept)]);
  assert.equal(receipt.runId, replay.runId);
  assert.equal(edits.read(scope,id).confirmedReview, true);
  assert.equal(count(), Number(before) + 1);
  await assert.rejects(edits.command(scope,id,{ ...accept, subtitleMode:"burn_in" }),{code:"IDEMPOTENCY_CONFLICT"});
  assert.equal(transcriptions, 1);
  assert.equal((await wait(receipt.runId!)).ms, 4000);
  assert.equal((await edits.command(scope, id, accept)).runId, receipt.runId);
  assert.equal(count(), Number(before) + 1);

  const another = () => {
    const next = seedConfirmedWork(db, now, scope);
    return { workId: next.workId, requestId: db.prepare("SELECT id FROM requests ORDER BY rowid DESC LIMIT 1").pluck().get() as string };
  };
  const second = another();
  const highlights = edits.suggest(scope, second.requestId, { action: "suggest", mode: "highlights", workId: second.workId, goal: "保留最后一个镜头", targetMs: 10000,
    sources: [source, long], mustKeep: [{ slot: 1, startMs: 299000, endMs: 300000 }] });
  for (let i = 0; i < 300 && edits.read(scope, highlights.id).state === "running"; i++) await delay(50);
  const shots = edits.read(scope, highlights.id);
  assert.equal(shots.state, "ready", shots.stage);
  const last = shots.decision!.items.at(-1)!;
  assert.deepEqual([last.slot, last.endMs, last.locked], [1, 300000, true]);
  assert.ok(shots.decision!.items.some(c => c.slot === 0 && c.frameMs !== undefined));
  assert.equal(shots.decision!.semantic, false);
  assert.ok(shots.decision!.order.includes(shots.decision!.items[0].id), "高分同源窗口不应挤掉其他文件");
  assert.ok(shots.decision!.order.includes(last.id));
  await assert.rejects(edits.command(scope, shots.id, { action: "revise", commandId: "remove-locked", expectedRevision: shots.revision,
    order: [shots.decision!.items[0].id], locked: [] }), { code: "INVALID_INPUT" });
  const cancelled = await edits.command(scope, shots.id, { action: "cancel", commandId: "cancel", expectedRevision: shots.revision });
  const reopened = await edits.command(scope, shots.id, { action: "reopen", commandId: "reopen", expectedRevision: cancelled.revision });
  assert.equal(reopened.decision!.revision, 2);
  assert.equal(reopened.state, "ready");
  const adjust = await edits.command(scope, shots.id, { action: "split", candidateId: "v1-6000", atMs: 9000,
    expectedRevision: reopened.revision, commandId: "split-at-nine" });
  assert.equal(adjust.decision!.revision, 3);
  assert.equal(adjust.decision!.items.find(c => c.id === "v1-6000")!.endMs, 9000);
  assert.equal(adjust.decision!.items.find(c => c.id === "v1-9000")!.frameMs, 10500);
  assert.equal(edits.read(scope, shots.id, 2).decision!.items.find(c => c.id === "v1-6000")!.endMs, 12000);
  const nine = await edits.command(scope, shots.id, { action: "revise", expectedRevision: adjust.revision, commandId: "keep-nine",
    order: ["v1-0", "v1-6000", last.id], locked: [last.id] });
  assert.equal(nine.decision!.durationMs, 10000);
  await assert.rejects(edits.command(scope, shots.id, { action: "split", candidateId: last.id, atMs: 299500,
    expectedRevision: nine.revision, commandId: "split-locked" }), { code: "INVALID_INPUT" });
  const third = another();
  const interrupted = edits.suggest(scope, third.requestId, { action: "suggest", mode: "highlights", workId: third.workId, goal: "检查取消", targetMs: 5000, sources: [long] });
  const stopped = await edits.command(scope, interrupted.id, { action: "cancel", commandId: "stop", expectedRevision: interrupted.revision });
  assert.equal(stopped.state, "cancelled");
  const resume = await edits.command(scope, interrupted.id, { action: "reopen", commandId: "restart-first", expectedRevision: stopped.revision });
  assert.equal(resume.state, "queued");
  assert.equal(resume.contentConsent, undefined);
  for (let i = 0; i < 400 && edits.read(scope, interrupted.id).state !== "ready"; i++) await delay(25);
  const firstVersion = edits.read(scope, interrupted.id);
  assert.equal(firstVersion.decision!.revision, 1);
  assert.equal(firstVersion.id, stopped.id);
  await edits.close();
  assert.equal(edits.read(scope, interrupted.id).decision!.revision, 1);
  const fourth = another();
  const firstProcess = new EditService(db, () => now, new EventHub(), production);
  const pending = firstProcess.suggest(scope, fourth.requestId, { action: "suggest", mode: "speech", workId: fourth.workId, goal: "继续分析", targetMs: 5000, sources: [source] });
  await firstProcess.close();
  const resumed = new EditService(db, () => now, new EventHub(), production, async () => { throw new Error("已缓存的原片不应再次转写"); });
  resumed.start();
  for (let i = 0; i < 100 && resumed.read(scope, pending.id).state === "running"; i++) await delay(50);
  assert.equal(resumed.read(scope, pending.id).state, "ready");
  await resumed.close();
  await t.test("授权只绑定当前连接、建议和转写；未许可不取帧，重放不重复判断，模型响应不能发起渲染", async () => {
    const binding = { providerId: "vision-fixture", modelId: "local-only", configurationRevisionId: "test-config", connectionId: "test-connection" };
    const still = await media("still", 4, "color=blue:r=24:s=640x360:d=4");
    let calls = 0;
    const service = new EditService(db, () => now, new EventHub(), production, undefined, async (model, prompt, images, _signal, beforeTransfer) => {
      beforeTransfer!();
      calls++;
      assert.deepEqual(model, binding);
      assert.ok(!prompt.includes(scope.conversationId) && !prompt.includes(dir));
      const { candidates, goal } = JSON.parse(prompt.split("\n").at(-1)!);
      assert.equal(images.length, candidates.length * 3);
      if (goal === "最后一项") assert.deepEqual(candidates.map((c: { id: string }) => c.id), ["v0-396000"]);
      assert.ok(images.every(image => image[0] === 255 && image[1] === 216));
      return JSON.stringify(candidates.map((c: { slot: number; id: string }) => ({ id: c.id, position: 1, required: false,
        keep: c.slot === (goal === "蓝色" ? 1 : 0), label: c.slot ? "蓝色" : "测试信号", reason: "本地受控视觉判断" })));
    });
    const waitForJob = async (id: string) => {
      for (let i = 0; i < 250; i++) {
        const current = service.read(scope, id);
        if (current.state === "ready") return current;
        assert.notEqual(current.state, "failed", current.stage);
        await delay(20);
      }
      throw new Error("等待本地判断超时");
    };
    try {
      for (const [index, goal] of ["测试信号", "蓝色"].entries()) {
        const user = another();
        db.prepare("UPDATE requests SET model_binding_json=? WHERE id=?").run(JSON.stringify(binding), user.requestId);
        const initial = service.suggest(scope, user.requestId, { action: "suggest", mode: "highlights", workId: user.workId,
          goal, targetMs: 4000, sources: [source, still] });
        const job = await waitForJob(initial.id);
        const command: EditCommand = { commandId: "transfer", expectedRevision: job.revision, action: "analyze_content",
          model: binding, captions: [], allowTransfer: true, plan: job.decision!.plan };
        await assert.rejects(service.command(scope, job.id, { ...command, model: { ...binding, connectionId: "other" } }), { code: "STALE_REVISION" });
        await assert.rejects(service.command(scope, job.id, { ...command, allowTransfer: false } as unknown as EditCommand), { code: "INVALID_INPUT" });
        assert.equal(calls, index);
        await service.command(scope, job.id, command);
        const result = await waitForJob(job.id);
        assert.equal(result.decision!.semantic, true, result.stage);
        assert.equal(result.decision!.revision, 2);
        assert.deepEqual(result.decision!.order, [`v${index}-0`]);
        await service.command(scope, job.id, command);
        assert.equal(calls, index + 1);
        assert.equal(count(), Number(before) + 1);
      }
      const user = another();
      db.prepare("UPDATE requests SET model_binding_json=? WHERE id=?").run(JSON.stringify(binding), user.requestId);
      const full = await media("unbroken", 402, "color=blue:r=4:s=320x180:d=402");
      const longJob = await waitForJob(service.suggest(scope, user.requestId, { action: "suggest", mode: "highlights", workId: user.workId,
        goal: "最后一项", sources: [full], targetMs: 12000, mustKeep: [{ slot: 0, startMs: 396000, endMs: 402000 }] }).id);
      assert.equal(longJob.decision!.items.length, 67);
      const scopeCommand: EditCommand = { commandId: "last-only", expectedRevision: longJob.revision, action: "analyze_content",
        model: binding, captions: [], allowTransfer: true, plan: longJob.decision!.plan };
      await assert.rejects(service.command(scope, longJob.id, scopeCommand), { code: "INVALID_INPUT" });
      await assert.rejects(service.command(scope, longJob.id, { ...scopeCommand, range: { first: 66, last: 67 } }), { code: "INVALID_INPUT" });
      assert.equal(calls, 2);
      const lastOnly = { ...scopeCommand, range: { first: 66, last: 66 } };
      await service.command(scope, longJob.id, lastOnly);
      const partial = await waitForJob(longJob.id);
      assert.equal(partial.decision!.revision, 2, partial.stage);
      assert.equal(partial.sentCalls, 1);
      assert.deepEqual(partial.decision!.order, ["v0-0", "v0-396000"]);
      assert.equal(partial.decision!.items[66]!.locked, true);
      assert.equal(partial.decision!.semantic, false);
      assert.equal(partial.decision!.items.length, 67);
      await service.command(scope, longJob.id, lastOnly);
      assert.equal(calls, 3);
      const offlineBinding = { ...binding, modelId: FAUX_TEXT_MODEL, providerId: FAUX_PROVIDER };
      runtime.host.faux!.setResponses([fauxAssistantMessage("仅本地验证")]);
      await assert.rejects(runtime.host.judgeEdit(offlineBinding, "已被撤回", [], new AbortController().signal,
        () => { throw new Error("许可已失效"); }), /许可已失效/);
      const text = await runtime.host.judgeEdit(offlineBinding, "不带工具的判断", [], new AbortController().signal);
      assert.equal(text, "仅本地验证");
      const speech = await waitForJob(pending.id);
      const many = Array.from({ length: 49 }, (_, i) => ({ ...speech.decision!.items[0], id: `c${i}`, locked: i === 48 }));
      const observed: number[] = [];
      const joint = await judgeSelection(speech, many, binding, async (_binding, brief, images) => {
        assert.equal(images.length, 0);
        const data = JSON.parse(brief.split("\n").at(-1)!);
        if (data.times) {
          assert.equal(data.results.length, 49);
          return JSON.stringify({ order: ["c0", "c48"], required: ["c48"], summary: "跨窗保留结论" });
        }
        observed.push(data.candidates.length);
        return JSON.stringify(data.candidates.map((item: { id: string }) => ({ id: item.id, keep: true, required: false, position: 1, label: "受控", reason: "候选" })));
      }, () => { throw new Error("口播不得取帧"); }, () => {}, new AbortController().signal);
      assert.deepEqual(observed, [48, 1]);
      assert.deepEqual(joint.order, ["c0", "c48"]);
      assert.equal(joint.items[48]!.locked, true);
      const negation = [{ ...many[0]!, label: "这并不" }, { ...many[1]!, label: "意味着可以直接投入使用。" }];
      await assert.rejects(judgeSelection(speech, negation, binding, async () => JSON.stringify(negation.map((item, index) => ({
        id: item.id, keep: index === 1, required: false, label: item.label, reason: "测试", position: index + 1,
      }))), () => { throw new Error("口播不得取帧"); }, () => {}, new AbortController().signal), /未完句/);
      await assert.rejects(judgeSelection(speech, speech.decision!.items, binding, async () => "[]", () => { throw new Error("口播不得取帧"); },
        () => {}, new AbortController().signal), { code: "INVALID_INPUT" });
    } finally { await service.close(); }
  });
  await t.test("锁定后重算保全版，局部精选只发送获准句子，范围外按最新校对版核对", async () => {
    const binding = { providerId: "fixture", modelId: "local", configurationRevisionId: "r", connectionId: "conn" };
    const u = another();
    db.prepare("UPDATE requests SET model_binding_json=?, text=? WHERE id=?").run(JSON.stringify(binding), "讲清天气", u.requestId);
    const sent: string[] = [];
    const weather = await media("weather", 4, "color=blue:r=24:s=320x180:d=4");
    const editor = new EditService(db, () => now, new EventHub(), production, async () => ({
      words: [{ text: "天气晴朗。", offsetMs: 0, durationMs: 1000 }, { text: "向左走。", offsetMs: 3000, durationMs: 800 }],
      starts: [0, 3000], ends: [1000, 3800],
    }), async (_m, brief, _images, _signal, authorize) => {
      authorize!();
      sent.push(brief);
      const { candidates } = JSON.parse(brief.split("\n").at(-1)!);
      return JSON.stringify(candidates.map(({id, label}: {id:string;label:string}) =>
        ({ id, label, reason: "局部核对", keep: true, required: false, position: 1 })));
    });
    try {
      const { id } = editor.suggest(scope, u.requestId, { action:"suggest", mode:"speech", workId:u.workId,
        goal:"讲清天气", sources:[weather], targetMs:4000 });
      const ready = async () => {
        for(let i = 0; i < 200 && editor.read(scope,id).state !== "ready"; i++) await delay(20);
        const job = editor.read(scope,id);
        assert.equal(job.state, "ready", job.stage);
        return job;
      };
      const initial = await ready(), { order, captions, complete } = initial.decision!;
      assert.equal(order.length, 2);
      assert.deepEqual(complete?.order, [order[0]]);
      const locked = await editor.command(scope,id,{ action:"revise", commandId:"lock-last", expectedRevision:initial.revision,
        order, locked:[order[1]!] });
      const ref = captions[0]!;
      editSubtitles(db, () => now, getArtifactRow(db, ownerId, ref.artifactId)!, {
        commandId:"correct-outside", baseRevisionId:ref.revisionId, expectedRevision:1, stylePreset:"clean_bottom",
        cues:[{ id:"a", text:"天气晴朗。", startMs:0, endMs:1000 },{ id:"b", text:"向右过桥。", startMs:3000, endMs:3800 }],
      });
      const revisionId = getArtifactRow(db, ownerId, ref.artifactId)!.head_revision_id!;
      await editor.command(scope,id,{ action:"analyze_content", commandId:"first-only", expectedRevision:locked.revision,
        plan:locked.decision!.plan, captions:[{...ref,revisionId}], model:binding, allowTransfer:true, range:{first:0,last:0} });
      const result = await ready();
      assert.equal(sent.length, 1, result.stage);
      assert.doesNotMatch(sent[0]!, /向左走|向右过桥/);
      assert.equal(result.decision!.items.at(-1)!.label, "向右过桥。", result.stage);
      assert.deepEqual(locked.decision!.complete?.order, order);
      assert.deepEqual(result.decision!.complete?.order, order);
      assert.deepEqual(result.decision!.order, order);
    } finally { await editor.close(); }
  });
  await t.test("探测期间改字幕、切画幅或取消，旧确认整笔回滚；模型连接等待中改稿不得送出", async () => {
    const binding = { providerId: "fixture", modelId: "local", configurationRevisionId: "r", connectionId: "conn" };
    let reached = false, sent = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const editor = new EditService(db, () => now, new EventHub(), production, undefined, async (_m,_p,_i,_s,authorize) => {
      reached = true;
      await barrier;
      authorize!();
      sent++;
      return "[]";
    });
    try {
      for (const scenario of ["captions","canvas","cancel","model"]) {
        const u = another();
        db.prepare("UPDATE requests SET model_binding_json=? WHERE id=?").run(JSON.stringify(binding),u.requestId);
        const { id } = editor.suggest(scope,u.requestId,{ action:"suggest", mode:"speech",workId:u.workId,goal:"收停顿",sources:[source],targetMs:5000 });
        for (let i = 0; i < 150 && editor.read(scope,id).state !== "ready"; i++) await delay(20);
        const { revision, decision } = editor.read(scope,id);
        assert.ok(decision);
        const { plan, captions } = decision;
        const change = () => editSubtitles(db, () => now, getArtifactRow(db,ownerId,captions[0]!.artifactId)!, {
          commandId: "update-"+scenario, baseRevisionId: captions[0]!.revisionId, expectedRevision:1, stylePreset:"clean_bottom",
          cues:[{ id:"corrected", text:"仅限试用。", startMs:0, endMs:1000 }],
        });
        if (scenario === "model") {
          const cmd = { action:"analyze_content", expectedRevision:revision, commandId:"permission",plan,captions,model:binding,allowTransfer:true } as const;
          await editor.command(scope,id,cmd);
          for(let i=0;i<100&&!reached;i++) await delay(10);
          assert.equal(reached,true);
          change();
          release();
          for(let i=0;i<100 && editor.read(scope,id).state !== "ready";i++) await delay(10);
          const kept = editor.read(scope,id);
          assert.equal(kept.state,"ready");
          assert.equal(kept.decision!.revision,1);
          assert.equal(kept.sentCalls,0);
          assert.equal(sent,0);
          continue;
        }
        const pending = editor.command(scope,id,{action:"confirm",commandId:"stale-"+scenario,expectedRevision:revision,plan,captions,subtitleMode:"soft"});
        if (scenario === "captions") change();
        else if (scenario === "canvas") await editor.command(scope,id,{ action:"canvas",expectedRevision:revision,commandId:"portrait",plan,captions,canvas:"portrait" });
        else await editor.command(scope,id,{action:"cancel",expectedRevision:revision,commandId:"stop"});
        await assert.rejects(pending,{code:"STALE_REVISION"});
        assert.equal(db.prepare("SELECT count(*) FROM command_receipts WHERE target_id=? AND command_id=?").pluck().get(id,"stale-"+scenario),0);
        assert.equal(count(), Number(before)+1);
      }
    } finally { release(); await editor.close(); }
  });
  await t.test("原片 13.086→128.796 秒接点只播放两侧频标，删去区间不得混入", async () => {
    const markers = await media("join-markers", 131, "color=black:r=4:s=320x180:d=131", false,
      "aevalsrc='0.2*sin(2*PI*if(lt(t,13.086),430,if(lt(t,128.796),1500,870))*t)':s=48000:d=131");
    const preview = new EditService(db, () => now, new EventHub(), production, async () => ({
      words: [{ text: "第一句。", offsetMs: 0, durationMs: 12906 }, { text: "第二句。", offsetMs: 128976, durationMs: 2010 }],
      starts: [0,128976], ends: [12906,130986],
    }));
    try {
      const u = another();
      const { id } = preview.suggest(scope, u.requestId, { action: "suggest", mode: "speech", workId: u.workId,
        goal: "收停顿", sources: [markers], targetMs: 20000 });
      for (let i = 0; i < 250 && preview.read(scope, id).state !== "ready"; i++) await delay(20);
      const decision = preview.read(scope, id).decision!;
      assert.deepEqual(decision.order, ["s0-0","s0-128796"]);
      assert.equal(decision.items[0].endMs,13086);
      const audio = await preview.previewJoin(scope,id,1,1,signal);
      for (const [i,hz] of [430,870].entries()) {
        let rises = 0;
        for (let sample=4800; sample<43200; sample++) {
          const at = 44 + 4 * (48000 * i + sample);
          if (audio.readInt16LE(at-4) <= 0 && audio.readInt16LE(at) > 0) rises++;
        }
        assert.ok(Math.abs(rises/0.8-hz) < 3, `实际 ${rises/0.8} Hz，预期 ${hz} Hz`);
      }
    } finally { await preview.close(); }
  });
  assert.equal(count(), Number(before) + 1);
  await t.test("双源口播：模型把另一源现场声插进否定句时保留旧稿，原顺序确认后实际解码字幕", async () => {
    const binding = { providerId: "fixture", modelId: "local", configurationRevisionId: "r", connectionId: "conn" };
    const u = another();
    db.prepare("UPDATE requests SET model_binding_json=? WHERE id=?").run(JSON.stringify(binding), u.requestId);
    const a = await media("negation", 4, "color=orange:r=24:s=320x180:d=4");
    const b = await media("background", 4, "color=white:r=24:s=320x180:d=4", false, "sine=f=650:r=48000:d=4");
    let sources = 0, calls = 0;
    const editor = new EditService(db, () => now, new EventHub(), production, async () => {
      const first = sources++ === 0;
      const text = first ? ["这并不", "意味着可以直接投入使用。"] : ["走到河边。", "听到水声。"];
      return {
        words: text.map((text, i) => ({ text, offsetMs: i * 3000, durationMs: 1000 })),
        starts: first ? [0, 3000] : [0], ends: first ? [1000, 4000] : [4000],
      };
    }, async (_binding, brief, images, _signal, authorize) => {
      authorize!();
      calls++;
      assert.equal(images.length, 0);
      const { candidates } = JSON.parse(brief.split("\n").at(-1)!);
      assert.deepEqual(candidates.map((c: { kind: string }) => c.kind), ["speech","pause","speech","speech","ambient","speech"]);
      return JSON.stringify(candidates.map(({ id, label }: { id: string; label: string }, i: number) => ({
        id, label, reason: "受控错序", keep: [0,2,4].includes(i), position: [1,4,3,5,2,6][i], required: false,
      })));
    });
    try {
      const { id } = editor.suggest(scope, u.requestId, { action: "suggest", mode: "speech", workId: u.workId,
        goal: "保留否定", sources: [a,b], targetMs: 8000 });
      const ready = async () => {
        for (let i = 0; i < 250 && editor.read(scope,id).state !== "ready"; i++) await delay(20);
        const job = editor.read(scope,id);
        assert.equal(job.state, "ready", job.stage);
        return job;
      };
      const initial = await ready();
      const { plan, captions, items, order } = initial.decision!;
      assert.equal(captions.length, 2);
      assert.deepEqual(order, [0,2,3,4,5].map(i => items[i]!.id));
      const consent = { action: "analyze_content", expectedRevision: initial.revision, commandId: "judge-negation",
        plan, captions, model: binding, allowTransfer: true } as const;
      await editor.command(scope, id, consent);
      const rejected = await ready();
      assert.match(rejected.stage, /未完句/);
      assert.deepEqual(rejected.decision, initial.decision);
      await editor.command(scope, id, consent);
      assert.equal(calls, 1);
      await assert.rejects(editor.command(scope, id, { action: "revise", commandId: "split-negation", expectedRevision: rejected.revision,
        order: [0,4,2].map(i => items[i]!.id), locked: [] }), /未完句/);
      assert.equal(count(), Number(before) + 1);
      const accepted = await editor.command(scope, id, { action: "confirm", commandId: "keep-negation", expectedRevision: rejected.revision,
        plan, captions, subtitleMode: "soft", reviewed: true });
      const video = await wait(accepted.runId!);
      assert.ok(Math.abs(video.ms - 6360) <= 42);
      const { stdout } = await run("ffmpeg", ["-v","error","-i",video.file,"-map","0:s:0","-f","srt","-"]);
      assert.deepEqual(stdout.split(/\r?\n/).filter(line => /[\p{Script=Han}]/u.test(line)),
        ["这并不","意味着可以直接投入使用。","走到河边。","听到水声。"]);
      assert.equal(count(), Number(before) + 2);
    } finally { await editor.close(); }
  });
  await t.test("E2：edit_video 工具返回可读来源且不泄漏字幕/文件名/理由；已提前认可的旧计划仍可确认剪辑", async () => {
    const u = another();
    const secretFile = await media("private-client-secret-name", 4, "color=green:r=24:s=320x180:d=4");
    const editor = new EditService(db, () => now, new EventHub(), production, async () => ({
      words: [
        { text: "内部保密口播台词。", offsetMs: 0, durationMs: 1800 },
        { text: "结论先试行。", offsetMs: 2000, durationMs: 1800 },
      ],
      starts: [0, 2000],
      ends: [1800, 3800],
    }));
    try {
      const { id } = editor.suggest(scope, u.requestId, {
        action: "suggest",
        mode: "speech",
        workId: u.workId,
        goal: "保留结论",
        sources: [secretFile],
        targetMs: 5000,
      });
      for (let i = 0; i < 250 && editor.read(scope, id).state !== "ready"; i++) await delay(20);
      const ready = editor.read(scope, id);
      assert.equal(ready.state, "ready", ready.stage);
      assert.ok(ready.decision);

      // 验证 publish 写入的新方案稿使用可读来源说明，不包含未转换的原始候选 ID
      const planRev = service.readRevision(ownerId, ready.decision.plan.artifactId, ready.decision.plan.revisionId);
      assert.equal(planRev.content.format, "markdown");
      for (const candidate of ready.decision.items) {
        assert.ok(!planRev.content.text.includes(candidate.id), `方案稿不应暴露原始候选 ID ${candidate.id}`);
      }

      // 通过 BusinessTools.editVideo 读取摘要：保留工具 id，新增 sourceIndex/sourceRange/sourceLabel，绝不泄漏字幕/文件名/理由
      const reqRow = db.prepare("SELECT id, message_id, execution_epoch FROM requests WHERE id=?").get(u.requestId) as {
        id: string; message_id: string; execution_epoch: number;
      };
      db.prepare("UPDATE requests SET state='running', stop_requested=0, delivery_closed=0 WHERE id=?").run(u.requestId);
      const tools = new BusinessTools(
        db,
        () => now,
        () => ({}),
        undefined,
        production.blobs,
        undefined,
        production,
        undefined,
        false,
        undefined,
        editor,
      );
      const toolOut = await tools.editVideo(
        {
          actorId: ownerId,
          conversationId: scope.conversationId,
          requestId: reqRow.id,
          actionSourceMessageId: reqRow.message_id,
          executionEpoch: reqRow.execution_epoch,
          toolCallId: "tc-edit-read",
          target: null,
        } as unknown as RequestContext,
        { action: "read", jobId: id },
      );
      assert.ok(!Array.isArray(toolOut) && "items" in toolOut && Array.isArray(toolOut.items));
      const serialized = JSON.stringify(toolOut);
      assert.ok(!serialized.includes("内部保密口播台词"), "edit_video 不得泄漏字幕原文");
      assert.ok(!serialized.includes("private-client-secret-name"), "edit_video 不得泄漏原片文件名");
      assert.ok(!serialized.includes("\"reason\""), "edit_video 不得泄漏模型/局部判断理由");
      assert.ok(!serialized.includes("\"label\""), "edit_video 不得泄漏 candidate.label");
      const firstItem = toolOut.items[0]!;
      assert.equal(firstItem.id, ready.decision.items[0]!.id);
      assert.equal(firstItem.sourceIndex, 1);
      assert.match(firstItem.sourceRange, /\d.*秒/);
      assert.match(firstItem.sourceLabel, /^素材 1（/);

      // 模拟旧记录：计划稿在渲染前已被提前认可（recordReviewConfirmation），随后走确认剪辑仍可正常提交并保留版本约束
      const workDto = workProjection(db, requireWork(db, ownerId, scope.conversationId, u.workId));
      const planGroup = workDto.reviewGroups.find(g => g.items.some(i => i.draft?.kind === "artifact_revision" && i.draft.artifactId === ready.decision!.plan.artifactId));
      const planItem = planGroup?.items.find(i => i.draft?.kind === "artifact_revision" && i.draft.artifactId === ready.decision!.plan.artifactId);
      assert.ok(planGroup && planItem && planItem.draft);
      recordReviewConfirmation(db, now, scope, {
        workId: u.workId,
        groupId: planGroup.id,
        action: "approve",
        items: [{ itemId: planItem.id, source: planItem.draft }],
      }, { kind: "pi_tool", sourceId: "legacy-approve" });
      const confirmed = await editor.command(scope, id, {
        action: "confirm",
        commandId: "confirm-after-legacy-approve",
        expectedRevision: ready.revision,
        plan: ready.decision.plan,
        captions: ready.decision.captions,
        subtitleMode: "soft",
        reviewed: true,
      });
      assert.equal(confirmed.state, "submitted");
      assert.ok(confirmed.runId);
      const rendered = await wait(confirmed.runId);
      assert.ok(rendered.ms > 0);
    } finally { await editor.close(); }
  });
});

test("口播：不把有声的间隔当静音；目标在片尾也保留相邻语境和否定金额", () => {
  const job: EditJob = { id: "j", workId: "w", targetMs: 8000, state: "queued", stage: "等待", createdAt: "2026-12-12", updatedAt: "2026-12-12", revision: 1,
    goal: "请突出爬山", mode: "speech", sources: [{ name: "口播", hasAudio: true, blobId: "b", previewBlobId: "b", digest: "a".repeat(64), durationMs: 17000, ref: { artifactId: "a", revisionId: "r" } }] };
  const words = ["开场。", "闲聊。", "闲聊。", "不是十元。", "方法。", "天气。", "前提。", "爬山。", "结论。"].map((text,i) => ({ text, offsetMs: i * 2000, durationMs: 1000 }));
  const timing = { words, starts: [...words.map(w => w.offsetMs), 1500], ends: [...words.map(w => w.offsetMs + 1000), 1600] };
  const analysis = speechChoices(0, job.sources[0], timing);
  const proposal = localChoices(job, analysis.items, []);
  assert.equal(proposal.items[1]!.kind, "ambient");
  assert.ok(proposal.items.some(i => i.reason.includes("重复句")));
  assert.ok(proposal.items.some(i => i.reviewHint === "repeat"));
  assert.equal(proposal.items.find(i => i.label === "不是十元。")!.reviewHint, "fact");
  const text = proposal.items.filter(i => proposal.order.includes(i.id)).map(i => i.label);
  assert.ok(text.includes("现场声或留白") && text.includes("不是十元。") && text.includes("前提。") && text.includes("结论。"));
  assert.ok(!text.includes("开场。"));
});

function sampleJob(mode: EditJob["mode"], targetMs: number): EditJob {
  return { id: "sample", workId: "w", targetMs, state: "queued", stage: "等待", createdAt: "2026-12-12", updatedAt: "2026-12-12", revision: 1,
    goal: "介绍品种", mode, sources: [{ name: "片段", hasAudio: true, blobId: "b", previewBlobId: "b", digest: "a".repeat(64), durationMs: 180000, ref: { artifactId: "a", revisionId: "r" } }] };
}

test("短高光能从连续实拍取段，必留一秒不强制带入之前五秒", () => {
  const job = sampleJob("highlights", 3000);
  const scene = { id: "v0-0", kind: "scene" as const, slot: 0, startMs: 0, endMs: 6000, frameMs: 3000, quality: 88, label: "镜头", reason: "正常", locked: false };
  const initial = localChoices(job, [{...scene}], []);
  assert.ok(initial.order.length > 0);
  const required = localChoices(job, [{...scene}], [{slot:0,startMs:5000,endMs:6000}]);
  const pinned = required.items.filter(c => c.locked);
  assert.deepEqual(pinned.map(c => [c.startMs,c.endMs]), [[5000,6000]]);
  assert.ok(required.order.includes(pinned[0]!.id));
  assert.ok(required.items.filter(c => required.order.includes(c.id)).reduce((n,c) => n+c.endMs-c.startMs,0) <= 3000);
  assert.equal(required.items.reduce((n,c)=> n+c.endMs-c.startMs,0),6000);
});

test("口播长片精选按可渲染的连续区间计数，保护末尾必留和完整句", () => {
  const job = sampleJob("speech", 30000);
  const pieces = Array.from({length: 60}, (_,i) => ({
    id: "s"+i, slot:0, kind:"speech" as const, startMs:i*1000, endMs:(i+1)*1000, locked:false,
    label: i%2 === 0 ? "品种建议。" : "过场。", reason:"完整"
  }));
  const plan=localChoices(job, pieces, [{slot:0,startMs:58000,endMs:59000}]);
  const rows=plan.items.filter(c=>plan.order.includes(c.id));
  assert.ok(rows.some(c=>c.id==="s58" && c.locked));
  assert.ok(rows.length > 0 && rows.length<=30);
  assert.ok(rows.filter((c,i)=>rows[i-1]?.endMs!==c.startMs).length<=24);
  const contiguous=localChoices(sampleJob("speech",60000),pieces,[]);
  assert.equal(contiguous.order.length,60);
});

test("不把背景持续发声的一整段判为静音", () => {
  const job = sampleJob("speech",10000);
  const {items}=speechChoices(0,job.sources[0],{words:[{text:"先听。",offsetMs:0,durationMs:1000},{text:"继续。",offsetMs:3000,durationMs:1000}],
    starts:[0,1010,3000],ends:[1000,2990,4000]});
  assert.ok(items.some(c=>c.kind==="ambient"));
  assert.ok(!items.some(c=>c.kind==="pause" && c.startMs<3000));
});

test("未完句跨静音保留否定前提，两个独立完整句仍可取舍", () => {
  const job = sampleJob("speech", 4000);
  job.sources[0].durationMs = 6000;
  job.goal = "投入使用";
  const draft = (prefix: string) => localChoices(job, speechChoices(0, job.sources[0], {
    words: [{ text: prefix, offsetMs: 0, durationMs: 1000 }, { text: "意味着可以直接投入使用。", offsetMs: 3000, durationMs: 3000 }],
    starts: [0, 3000], ends: [1000, 6000],
  }).items, []);
  assert.deepEqual(draft("这并不").order, []);
  assert.deepEqual(draft("先说前提。").order, ["s0-2820"]);
  job.targetMs = 5000;
  assert.deepEqual(draft("这并不").order, ["s0-0", "s0-2820"]);
});

test("25 句隔有 24 处停顿，口播时长与剪点上限同时满足", () => {
  const job = sampleJob("speech", 25000);
  const items = Array.from({ length: 49 }, (_, i) => {
    const pause = i % 2 === 1;
    const startMs = Math.floor(i / 2) * 3000 + (pause ? 1000 : 0);
    return { id: "s" + i, startMs, endMs: startMs + (pause ? 2000 : 1000), slot: 0, kind: pause ? "pause" as const : "speech" as const,
      label: pause ? "停顿" : "完整一句。", reason: "原片", locked: false };
  });
  const plan = localChoices(job, items, []);
  assert.equal(plan.order.length, 24);
  assert.ok(plan.order.every(id => Number(id.slice(1)) % 2 === 0));
});

test("现场：同一金额不挤掉付款否定和结论，尾音不独立入选", () => {
  const job = { ...sampleJob("speech", 10000), goal: "只留十秒口播，一定要讲清最终金额、是否批准付款和结论，别让人误会" };
  const lines = ["今天公布是用的结果,", "停顿", "这并不,", "停顿", "意味着可以直接投入使用。", "停顿", "先说价格,预算是3000元。", "不对,", "我刚才说错了,", "停顿", "准确金额是12 80元。", "停顿", "12 80元。", "請注意,", "還沒有批准復環", "停顿", "哈哈,", "现场声或留白", "最後后的结论是,先小范为使用,不能直接上线。", "你", "停顿"];
  const edges = [0,3040,3720,4660,5980,8480,11080,14330,15065,16700,17180,20270,21260,22980,24315,26040,27850,28430,30240,34910,35330,36583];
  const items = lines.map((label, i) => ({ id: String(i), slot: 0, startMs: edges[i]!, endMs: edges[i+1]!,
    label, kind: label === "停顿" ? "pause" as const : i === 17 ? "ambient" as const : "speech" as const, locked: false, reason: "原声" }));
  for (const targetMs of [10000,9905,9904]) {
    const choice = localChoices({ ...job, targetMs }, structuredClone(items), []);
    if (targetMs >= 9905) assert.deepEqual(choice.order, ["10","14","18","19"]);
    else {
      assert.ok(choice.order.length < 4);
      assert.deepEqual(choice.complete?.order, ["10","14","18","19"]);
      assert.equal(choice.complete?.durationMs, 9905);
    }
  }
});

test("现场：不同目标优先、按物理段限制实拍，跨源插入不能拆开否定", async () => {
  const job = { ...sampleJob("speech", 10000), goal: "安全" };
  job.sources.push(job.sources[0],job.sources[0]);
  const rows = ["最后，费用三元。","安全检查。","安全演示。"].map((label,slot)=>({ id:String(slot),slot,startMs:0,endMs:slot ? 5000:6000, label, reason:"口播",kind:"speech" as const,locked:false }));
  assert.deepEqual(localChoices(job, rows, []).order, ["1","2"]);
  assert.deepEqual(localChoices(job, [...rows].reverse(), []).order, ["2","1"]);
  const scenes=Array.from({ length: 25 },(_,i)=>({...rows[0]!,id:String(i),kind:"scene" as const,quality:100-i,startMs:i*1000,endMs:i*1000+1000,frameMs:i*1000+500}));
  assert.equal(localChoices(sampleJob("highlights",25000),scenes,[]).order.length,25);
  assert.equal(localChoices(sampleJob("highlights",25000),scenes.map((c,i)=>({...c,startMs:c.startMs+i,endMs:c.endMs+i})),[]).order.length,24);
  const parts = [{...rows[0]!,label:"这并不"},{...rows[1]!,label:"意味着可以直接投入使用。",slot:0,startMs:6000,endMs:8000},{...rows[2]!,kind:"ambient" as const,endMs:1000}];
  await assert.rejects(judgeSelection(job,parts, {providerId:"p",modelId:"m",connectionId:"c",configurationRevisionId:"r"},
    async()=>JSON.stringify(parts.map(({id,label},i)=>({id,label,reason:"试验",required:false,keep:true,position:[1,3,2][i]}))),
    ()=>{throw Error()},()=>{},new AbortController().signal), /未完句/);
});

test("小样本穷举：各预算及硬锁下不同事项覆盖最大，保全候选为全部满足的最短组合", async () => {
  const { speechSelection } = await import("../src/server/agent/speech-selection.js");
  const topics = ["天气", "路线", "安全"];
  const lines = ["安全。", "天气和路线。", "路线。", "沿途风景。", "天气。", "路线和安全。"];
  const durations = [1520, 2700, 1230, 1000, 2100, 2600];
  const goal = "讲清天气、路线和安全";
  for (const locked of [-1, 0, 3]) {
    const rows = lines.map((label, i) => ({ id: String(i), slot: 0, startMs: i*4000, endMs: i*4000+durations[i]!,
      kind: "speech" as const, label, locked: i === locked, reason: "原句" }));
    const coverage = (order: string[]) => topics.filter(topic => order.some(id => lines[Number(id)]!.includes(topic))).length;
    const options = Array.from({length: 1 << rows.length}, (_, mask) => rows.filter((_, i) => mask & (1 << i)))
      .filter(kept => locked === -1 || kept.includes(rows[locked]!))
      .map(kept => ({ count: coverage(kept.map(c => c.id)), duration: kept.reduce((ms,c) => ms + c.endMs - c.startMs, 0) }));
    const shortest = Math.min(...options.filter(o => o.count === topics.length).map(o => o.duration));
    for (const targetMs of new Set(options.flatMap(o => [o.duration, o.duration-1]))) {
      const feasible = options.filter(o => o.duration <= targetMs);
      if (!feasible.length || !targetMs) continue;
      const picked = speechSelection({ ...sampleJob("speech", targetMs), goal }, structuredClone(rows), topics);
      assert.equal(coverage(picked.order), Math.max(...feasible.map(o => o.count)));
      assert.ok(picked.order.reduce((ms,id) => ms + durations[Number(id)]!, 0) <= targetMs);
      assert.equal(picked.complete?.durationMs, shortest);
      assert.equal(coverage(picked.complete!.order), topics.length);
      if (locked >= 0) assert.ok(picked.order.includes(String(locked)) && picked.complete!.order.includes(String(locked)));
    }
  }
});

test("盲样：顺序和低声转写改变时同时保留两处批准依据，不能让一句代替另一句", () => {
  const job = { ...sampleJob("speech", 6000), goal:"保留结论、付款批准状态" };
  for (const statements of [["已经批准付款。","上位批准付款。"],["尚未批准付款。","已经批准付款。"]]) {
    const rows = ["结论是仅内部试行。",...statements].map((label,i)=>({
      id:String(i),slot:0,startMs:i*4000,endMs:i*4000+3000,kind:"speech" as const,label,locked:false,reason:"原声",
    }));
    const plan = localChoices(job, rows, []);
    assert.equal(plan.coverage?.[0]?.state, "conflict");
    assert.deepEqual(plan.coverage?.[0]?.candidates, ["1","2"]);
    assert.deepEqual(plan.complete, {order:["0","1","2"],durationMs:9000});
    assert.ok(!plan.order.includes("1") && !plan.order.includes("2"));
    assert.deepEqual(localChoices({...job,targetMs:9000}, rows, []).order, ["0","1","2"]);
  }
});

test("无词锚只给整句一个标签，越界尾音不能进入判断；可靠词锚只发区间内词", async () => {
  const { captionRows, sentenceIssue } = await import("../src/shared/agent/edit-captions.js");
  const rows = [30240,34910].map((startMs,i) => ({id:String(i),startMs,endMs:i ? 35330 : 34910,
    slot:0,label:"旧结论",reason:"末尾",kind:"speech" as const,locked:false}));
  const cues: import("../src/shared/agent/generated/contracts.js").SubtitleCues = [{id:"a",startMs:30420,endMs:35030,text:"结论不能上线。"}];
  const all = captionRows(rows,[{cues}]);
  assert.equal(all.issue,null);
  assert.equal(all.rows[0]!.label,cues[0]!.text);
  assert.match(all.rows[1]!.label,/尾音/);
  assert.match(sentenceIssue(all.rows,["1","0"])!,/跨过剪点/);
  assert.match(sentenceIssue(all.rows,["0"])!,/跨过剪点/);
  assert.equal(sentenceIssue(all.rows,["0","1"]),null);
  assert.match(captionRows(rows.slice(1),[{cues}]).issue!,/扩大范围/);
  assert.match(captionRows(rows.slice(0,1),[{cues}]).issue!,/扩大范围/);
  const words = [{offsetMs:30420,durationMs:1800,text:"结论不能"},{offsetMs:34910,durationMs:120,text:"上线"}];
  assert.equal(captionRows(rows.slice(1),[{cues,words}]).rows[0]!.label,"上线。");
});

test("手动恢复与本地选段按相同的未完句分组，静音可删，跨界的无锚尾音必须跟随", async () => {
  const { sentenceGroups } = await import("../src/shared/agent/edit-evidence.js");
  const rows = ["这并不","停顿","意味着批准。","下一句。","同句尾音"].map((label,i) => ({
    id: String(i), slot: 0, kind: i === 1 || i === 4 ? "pause" as const : "speech" as const,
    startMs: i*1000, endMs: (i+1)*1000, locked: false, label, reason: "原片", ...(i >= 3 ? { sentence: "3" } : {}),
  }));
  const groups = sentenceGroups(rows, new Set<string>());
  assert.deepEqual(groups.map(group => group.map(c => c.id)), [["0","2"],["3","4"]]);
  assert.deepEqual(sentenceGroups(rows, new Set(["1"]))[0]!.map(c => c.id), ["0","1","2"]);
  assert.deepEqual(localChoices(sampleJob("speech",1000),rows,[]).order, []);
});

test("精选范围 528 条口播最多 11 批和一次整理，529 条整批与 67 镜头拒绝且零出站", async () => {
  const binding = { providerId: "local", modelId: "test", configurationRevisionId: "rev", connectionId: "local" };
  const candidates = Array.from({ length:529 }, (_,i) => ({ id:"p"+i, kind:"speech" as const, label:"介绍。",
    startMs:i*300,endMs:i*300+300,slot:0,locked:i===527,reason:"原句" }));
  const observed:string[][] = [];
  const inspect = (mode: EditJob["mode"], size:number) => judgeSelection(sampleJob(mode, 3000), candidates.slice(0,size),binding,
    async (_binding, brief, images) => {
      assert.equal(images.length,0);
      const payload = JSON.parse(brief.split("\n").at(-1)!);
      if (payload.times) {
        assert.equal(payload.results.length,528);
        observed.push([]);
        return JSON.stringify({ order:["p527"],required:["p527"],summary:"末句" });
      }
      observed.push(payload.candidates.map((c:{id:string})=>c.id));
      return JSON.stringify(observed.at(-1)!.map((id,i)=>({id,keep:id==="p527",required:false,position:i+1,label:"原句",reason:"受控"})));
    }, () => { throw new Error("不得抽帧"); }, () => {}, new AbortController().signal);
  await assert.rejects(inspect("speech",529),{code:"INVALID_INPUT"});
  await assert.rejects(inspect("highlights",67),{code:"INVALID_INPUT"});
  assert.equal(observed.length,0);
  assert.deepEqual((await inspect("speech",528)).order,["p527"]);
  assert.deepEqual(observed.map(batch=>batch.length),[...Array(11).fill(48),0]);
  assert.deepEqual(observed.flat(),candidates.slice(0,528).map(c=>c.id));
});

test("查找金额保留单位和小数，不能把不同金额合成一个已核实的数", async () => {
  const { coverageFor, risksFor } = await import("../src/shared/agent/edit-evidence.js");
  const rows = ["金額是一千二百八十元。","１２８０ 元。","12.80 元。","一千二百八十美元。","12 80元。"].map((label,i) => ({
    id: String(i), slot:0, kind:"speech" as const, label, reason:"原文", startMs:i*1000,endMs:(i+1)*1000,locked:false,
  }));
  const result = coverageFor(rows,["1"],["1280元","12.80元","1280美元"]);
  assert.deepEqual(result.map(c=>c.candidates),[["0","1","4"],["2"],["3"]]);
  assert.equal(result[0]!.state,"review");
  assert.equal(rows[4]!.label,"12 80元。");
  assert.ok(risksFor(rows[4]!).includes("number"));
});

test("紧接结论的 420 ms 低可信多字尾音不可拆下或孤立入选", () => {
  for (const tail of ["你們做","努","其实还"]) {
    const items = [
      { id:"conclusion",startMs:30240,endMs:34910,label:"结论是先小范围试用，不能直接上线。" },
      { id:"tail",startMs:34910,endMs:35330,label:tail,reviewHint:"low_confidence" as const },
    ].map(row=>({...row,slot:0,kind:"speech" as const,locked:false,reason:"原声"}));
    const select = (targetMs:number) => localChoices({...sampleJob("speech",targetMs),goal:"讲清结论"}, structuredClone(items), []);
    const fit = select(5090);
    assert.deepEqual(fit.complete?.order,["conclusion","tail"]);
    assert.deepEqual(select(5089).order,[]);
    assert.ok(fit.items[1]!.risks?.includes("tail"));
    assert.ok(fit.items[1]!.risks?.includes("low_confidence"));
  }
});

test("口播从原话提取并列事项，排除删减指令和时长预算", async () => {
  const { goalRequirements } = await import("../src/shared/agent/edit-evidence.js");
  assert.deepEqual(goalRequirements("讲清天气、路线和安全"), ["天气", "路线", "安全"]);
  assert.deepEqual(goalRequirements("务必保留发货时间、批准状态和最终金额"), ["最终金额", "付款批准状态", "发货时间"]);
  assert.deepEqual(goalRequirements("预算十秒，帮我自动剪好"), []);
  assert.deepEqual(goalRequirements("不要提价格，保留原声"), []);
  assert.deepEqual(goalRequirements("去掉预算和金额，只留结论"), ["结论"]);
  assert.deepEqual(goalRequirements("不要删掉金额和结论"), ["最终金额", "结论"]);
  const items = ["天气晴朗。","第三条路线。","注意安全。"].map((label,i) => ({
    id: String(i), slot:0, kind:"speech" as const, label, reason:"原文", startMs:i*1000,endMs:(i+1)*1000,locked:false,
  }));
  const choice = localChoices({ ...sampleJob("speech", 2000), goal: "一定要讲清天气、路线和安全" }, items, []);
  assert.equal(choice.coverage?.filter(c=>c.state === "omitted").length, 1);
  assert.equal(choice.complete?.durationMs, 3000);
});

test("相同优先级的金额说法冲突时不能只推荐其中一个当保全版", () => {
  const job = { ...sampleJob("speech", 2500), goal: "讲清最终金额" };
  const rows = ["最终金额是3000元。", "更正，最终金额是1280元。"].map((label,i) => ({
    id: String(i), slot:0, kind:"speech" as const, label, reason:"原文", startMs:i*2000,endMs:(i+1)*2000,locked:false,
  }));
  const choice = localChoices(job, rows, []);
  assert.equal(choice.coverage?.[0]?.state, "conflict");
  assert.deepEqual(choice.complete?.order, ["0", "1"]);
  assert.deepEqual(choice.order, []);
  rows[0]!.label = "最终金额是一千二百八十元。";
  assert.equal(localChoices(job, rows, []).coverage?.[0]?.state, "review");
});

test("全锁超时不偷删，保全版遵守两分钟上限", () => {
  for (const duration of [120000,120001]) {
    const rows = [{id:"long",slot:0,kind:"speech" as const,locked:false,startMs:0,endMs:duration,label:"最后的结论是试用。",reason:"原声"}];
    const choice = localChoices({...sampleJob("speech",10000),goal:"保持结论"},rows,[{slot:0,startMs:1,endMs:100}]);
    assert.deepEqual(choice.order,["long"]);
    assert.equal(choice.items[0]!.locked,true);
    assert.equal(choice.complete?.durationMs,duration===120000?120000:undefined);
  }
});

test("问到要带什么时定位明确的携带提醒，去闲聊不凑时长，保留原话和回听要求", () => {
  const job = { ...sampleJob("speech", 10000), goal: "整理通知，删掉停顿和闲聊，保留集合时间、集合地点和需要携带的物品" };
  const rows = ["上次我带了相机。","集合时间是早上八点。","集合地点在公园北门。","记得带上防晒帽。","上次集合很开心。"]
    .map((label, i) => ({ id: String(i), label, slot:0, kind:"speech" as const, startMs:i*2000, endMs:i*2000+1600, reason:"口播", locked:false }));
  const draft = localChoices(job, rows, []);
  assert.deepEqual(draft.order, ["1","2","3"]);
  assert.deepEqual(draft.coverage!.map(c => c.state), ["review","review","review"]);
  assert.deepEqual(draft.coverage!.at(-1)!.candidates, ["3"]);
  assert.equal(draft.items[3]!.label, "记得带上防晒帽。");
  const missing = localChoices(job, rows.filter(r => r.id !== "3"), []);
  assert.equal(missing.coverage!.at(-1)!.state, "missing");
  const keep = localChoices({ ...job, goal:job.goal.replace("删掉","不要删掉") },rows,[]);
  assert.deepEqual(keep.order, rows.map(r=>r.id));
});

test("真实模型未选片段的显式空位置可识别，同句约束随授权范围发出，入选顺序和依据仍必填", async () => {
  const rows = ["开场白。","这并不","意味着已经批准了。"].map((label,i) =>
    ({id:"s0-"+i,slot:0,startMs:i*2000,endMs:i*2000+1000,label,kind:"speech" as const,reason:"口播",locked:false}));
  const answer = rows.map(({id,label},i)=>({id,label,reason:"核对上下文",keep:i>0,required:false,position:i||null}));
  const examine = (index:number, patch:Record<string,unknown>)=>judgeSelection(sampleJob("speech",6000),rows,
    {providerId:"p",modelId:"m",connectionId:"c",configurationRevisionId:"r"}, async(_,brief,images)=>{
      assert.match(brief,/未入选一律填 0/);
      assert.deepEqual(JSON.parse(brief.split("\n").at(-1)!).together,[["s0-1","s0-2"]]);
      assert.deepEqual(images,[]);
      return JSON.stringify(answer.map((row,i)=>i===index?{...row,...patch}:row));
    },()=>{ throw Error("不得读取原片"); },()=>{},new AbortController().signal);
  assert.deepEqual((await examine(0,{})).order,["s0-1","s0-2"]);
  for (const patch of [{required:true},{position:undefined},{position:"0"},{reason:"  "},{label:""},{extra:true}])
    await assert.rejects(examine(0,patch),/依据|理由/);
  await assert.rejects(examine(1,{position:null}),/依据/);
  await assert.rejects(examine(1,{position:0}),/顺序/);
  await assert.rejects(examine(2,{position:1}),/顺序/);
});
