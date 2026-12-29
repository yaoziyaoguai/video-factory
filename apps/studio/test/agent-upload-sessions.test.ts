import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { buildFrameApp } from "../src/server/agent/app.js";
import type { UploadSessionState } from "../src/server/agent/conversation-uploads.js";
import type { UploadReceipt } from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const origin = "http://upload.test";
const owner = "upload-owner";
const chunkSize = 256 * 1024;
const headers = { origin, "x-video-factory-request": "studio", "content-type": "application/json" };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
let root: string, wav: Buffer, digest: string;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "frame-upload-sessions-"));
  const file = path.join(root, "voice.wav");
  await promisify(execFile)("ffmpeg", ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
    "sine=frequency=480:duration=2", "-ar", "48000", "-ac", "2", file]);
  wav = await readFile(file);
  assert.equal(Math.ceil(wav.length / chunkSize), 2);
  digest = sha(wav);
});
after(async () => { await rm(root, { recursive: true, force: true }); });

async function setup(t: TestContext) {
  const runtime = await buildLocalRuntime(await mkdtemp(path.join(root, "db-")));
  const app = buildFrameApp({ agent: { service: runtime.service, uiOrigin: origin,
    resolveOwner: request => request.headers["x-test-owner"] === "second" ? "second" : owner } });
  t.after(async () => { await app.close(); await runtime.close(); });
  const conversation = runtime.service.createConversation(owner, { commandId: "create", title: "分片测试" }).conversation;
  const base = `/api/agent/v1/conversations/${conversation.id}/upload-sessions`;
  const init = (commandId: string, fields: Record<string, unknown> = {}, target = conversation.id) => app.inject({
    method: "POST", url: `/api/agent/v1/conversations/${target}/upload-sessions`, headers, payload: { commandId, expectedRevision: conversation.revision,
      fileName: "voice.wav", mimeType: "audio/wav", rights: "owned_or_licensed", sizeBytes: wav.length, chunkSize, ...fields },
  });
  const put = async (uploadId: string, index: number, bytes = wav) => {
    const res = await app.inject({ method: "PUT", url: `${base}/${uploadId}/chunks/${index}`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: bytes.subarray(index * chunkSize, (index + 1) * chunkSize) });
    assert.equal(res.statusCode, 200, res.body);
  };
  const complete = (uploadId: string, fields: Record<string, unknown>) => app.inject({
    method: "POST", url: `${base}/${uploadId}/complete`, headers, payload: fields,
  });
  const db = runtime.database;
  const counts = () => {
    const one = (sql: string) => db.prepare(sql).pluck().get(conversation.id);
    return [
      one("SELECT COUNT(*) FROM command_receipts WHERE target_id=? AND operation='uploadConversationMedia'"),
      one("SELECT COUNT(*) FROM artifacts WHERE conversation_id=?"),
      one("SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id WHERE a.conversation_id=?"),
      one("SELECT revision FROM conversations WHERE id=?"),
    ];
  };
  return { runtime, app, base, conversation, init, put, complete, counts, db };
}

it("MOV 空 MIME 分片在中断后恢复，保留原字节、可预览、拒绝超限和越界取帧", async t => {
  const { init, put, complete, app, runtime } = await setup(t);
  const file = path.join(root, "phone.mov");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=3", "-c:v", "libx264", "-preset", "ultrafast", file]);
  const bytes = await readFile(file);
  assert.ok(bytes.length > chunkSize);
  const data = { fileName: "phone.MOV", mimeType: "", sizeBytes: bytes.length, digest: sha(bytes) };
  assert.equal((await init("limit", { ...data, sizeBytes: 1024 * 1024 * 1024 })).statusCode, 201);
  assert.equal((await init("oversize", { ...data, sizeBytes: 1024 * 1024 * 1024 + 1 })).statusCode, 400);
  const session = (await init("phone", data)).json<UploadSessionState>();
  await put(session.uploadId, 0, bytes);
  const resumed = (await init("phone", data)).json<UploadSessionState>();
  assert.deepEqual(resumed.uploadedChunks, [0]);
  for (let i = 1; i < resumed.totalChunks; i++) await put(resumed.uploadId, i, bytes);
  const result = await complete(resumed.uploadId, { commandId: "phone", digest: data.digest });
  assert.equal(result.statusCode, 201, result.body);
  const { attachment } = result.json<UploadReceipt>();
  assert.equal(attachment.mimeType, "video/quicktime");
  assert.equal(runtime.service.readBlob(owner, attachment.blobId).digest, data.digest);
  assert.ok(attachment.facts.previewBlobId);
  const poster = `/api/agent/v1/blobs/${attachment.blobId}/poster?atMs=`;
  const first = await app.inject({ url: poster + "0" }), second = await app.inject({ url: poster + "2000" });
  assert.equal(first.statusCode, 200); assert.equal(second.statusCode, 200);
  assert.notEqual(first.headers.etag, second.headers.etag);
  assert.notEqual(sha(first.rawPayload), sha(second.rawPayload));
  assert.equal((await app.inject({ url: poster + "3000" })).statusCode, 400);
});

it("旧暂存已有第 0 片时绑定 SHA，保留原分片布局，旧端也能按实际字节完成", async t => {
  const { init, put, complete, counts, app } = await setup(t);
  const commandId = "upgrade";
  const legacy = (await init(commandId)).json<UploadSessionState>();
  await put(legacy.uploadId, 0);
  const upgraded = await init(commandId, { digest, chunkSize: 2 * chunkSize });
  assert.equal(upgraded.statusCode, 201, upgraded.body);
  const state = upgraded.json<UploadSessionState>();
  assert.deepEqual(state, { ...legacy, uploadedChunks: [0] });
  assert.deepEqual((await init(commandId)).json(), state);
  assert.equal((await init(commandId, { digest: "a".repeat(64) })).statusCode, 409);
  await put(state.uploadId, 1);
  const result = await complete(state.uploadId, { expectedRevision: 1 });
  assert.equal(result.statusCode, 201, result.body);
  const receipt = result.json<UploadReceipt>();
  const download = await app.inject({ url: `/api/agent/v1/blobs/${receipt.attachment.blobId}/content` });
  assert.deepEqual(download.rawPayload, wav);
  assert.deepEqual(counts(), [1, 1, 1, 2]);

  const swapped = Buffer.from(wav);
  swapped[1024] = swapped[1024]! ^ 1;
  const other = (await init("legacy-mixed", { expectedRevision: 2 })).json<UploadSessionState>();
  await put(other.uploadId, 0, swapped);
  assert.deepEqual((await init("legacy-mixed", { digest })).json().uploadedChunks, [0]);
  await put(other.uploadId, 1);
  const mismatch = await complete(other.uploadId, { expectedRevision: 2 });
  assert.equal(mismatch.statusCode, 400, mismatch.body);
  assert.equal(mismatch.json().code, "INVALID_INPUT");
  assert.deepEqual(counts(), [1, 1, 1, 2]);
});

it("旧端同时完成同一批已传字节可共享回执，暂存清掉后的无摘要 init 仍需上传", async t => {
  const { init, put, complete, counts } = await setup(t);
  const { uploadId } = (await init("legacy")).json<UploadSessionState>();
  await Promise.all([put(uploadId, 0), put(uploadId, 1)]);
  const results = await Promise.all([complete(uploadId, {}), complete(uploadId, {})]);
  assert.deepEqual(results.map(r => r.statusCode), [201, 201]);
  assert.deepEqual(results[0]!.json(), results[1]!.json());
  assert.deepEqual(counts(), [1, 1, 1, 2]);
  assert.equal((await complete(uploadId, { expectedRevision: 2 })).statusCode, 404);
  assert.deepEqual((await init("legacy", { expectedRevision: 2 })).json().uploadedChunks, []);
});

it("并发 init 共享同一描述，两个不同摘要只有一个能绑定新会话或旧会话", async t => {
  const { init, put } = await setup(t);
  const digests = [digest, "a".repeat(64)];
  for (const command of ["new", "legacy"]) {
    if (command === "legacy") {
      const old = (await init(command)).json<UploadSessionState>();
      await put(old.uploadId, 0);
    }
    const claims = await Promise.all(digests.map(value => init(command, { digest: value })));
    assert.deepEqual(claims.map(r => r.statusCode).sort(), [201, 409]);
    const winner = claims.findIndex(r => r.statusCode === 201);
    assert.equal(claims[1 - winner]!.json().code, "IDEMPOTENCY_CONFLICT");
    const copies = await Promise.all([init(command, { digest: digests[winner] }), init(command, { digest: digests[winner] })]);
    for (const copy of copies) {
      assert.equal(copy.statusCode, 201);
      assert.deepEqual(copy.json(), claims[winner]!.json());
      assert.deepEqual(copy.json().uploadedChunks, command === "legacy" ? [0] : []);
    }
    assert.equal((await init(command, { digest: digests[1 - winner] })).statusCode, 409);
  }
  const same = await Promise.all([init("same", { digest }), init("same", { digest })]);
  assert.deepEqual(same.map(r => r.statusCode), [201, 201]);
  assert.deepEqual(same[0]!.json(), same[1]!.json());
});

it("第 24 个会话名额只能被一个并发 init 占用，已有描述仍能续传", async t => {
  const { init, app, base } = await setup(t);
  for (let i = 0; i < 23; i++) assert.equal((await init(`occupied-${i}`)).statusCode, 201);
  const last = await Promise.all([init("left"), init("right")]);
  assert.deepEqual(last.map(r => r.statusCode).sort(), [201, 400]);
  const winner = last.findIndex(r => r.statusCode === 201);
  assert.equal(last[1 - winner]!.json().code, "INVALID_INPUT");
  assert.deepEqual((await init(winner === 0 ? "left" : "right")).json(), last[winner]!.json());
  const cancelled = await app.inject({ method: "DELETE", url: `${base}/${last[winner]!.json().uploadId}`,
    headers: { origin, "x-video-factory-request": "studio" } });
  assert.equal(cancelled.statusCode, 204, cancelled.body);
  assert.equal((await init(winner === 0 ? "right" : "left")).statusCode, 201);
});

it("不同会话同时争用第 128 个全局名额，只有一个能建暂存目录", async t => {
  const { init, runtime } = await setup(t);
  const targets = Array.from({ length: 6 }, (_, i) => runtime.service.createConversation(owner,
    { commandId: `group-${i}`, title: `会话 ${i}` }).conversation.id);
  for (let i = 0; i < 127; i++) {
    assert.equal((await init(`occupied-${i}`, {}, targets[i % targets.length]!)).statusCode, 201);
  }
  const last = await Promise.all([init("left", {}, targets[0]!), init("right", {}, targets[1]!)]);
  assert.deepEqual(last.map(r => r.statusCode).sort(), [201, 503]);
  assert.equal(last.find(r => r.statusCode === 503)!.json().code, "TEMPORARILY_UNAVAILABLE");
  assert.equal((await readdir(runtime.production!.blobs.stagingRoot)).length, 128);
});

it("并行 complete、过期版本和已提交回执均按命令与文件隔离", async t => {
  const { init, put, complete, counts, runtime, conversation, app, base } = await setup(t);
  const commandId = "record";
  const { uploadId } = (await init(commandId, { digest })).json<UploadSessionState>();
  await Promise.all([put(uploadId, 0), put(uploadId, 1)]);
  const mismatch = await complete(uploadId, { commandId: "other-command", expectedRevision: 1, digest });
  assert.equal(mismatch.statusCode, 404, mismatch.body);
  assert.deepEqual(counts(), [0, 0, 0, 1]);
  runtime.service.renameConversation(owner, conversation.id, { commandId: "rename", expectedRevision: 1, title: "新版" });
  const stale = await complete(uploadId, { commandId, expectedRevision: 1, digest });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, "STALE_REVISION");
  assert.deepEqual((await init(commandId, { digest, expectedRevision: 2 })).json().uploadedChunks, [0, 1]);
  const body = { commandId, expectedRevision: 2, digest };
  const results = await Promise.all([complete(uploadId, body), complete(uploadId, body)]);
  assert.deepEqual(results.map(r => r.statusCode), [201, 201]);
  const receipt = results[0]!.json<UploadReceipt>();
  assert.deepEqual(results[1]!.json(), receipt);
  assert.deepEqual(counts(), [1, 1, 1, 3]);

  runtime.service.renameConversation(owner, conversation.id, { commandId: "again", expectedRevision: 3, title: "继续创作" });
  assert.deepEqual((await init(commandId, { digest, expectedRevision: 4 })).json().completedReceipt, receipt);
  assert.deepEqual((await complete(uploadId, { ...body, expectedRevision: 4 })).json(), receipt);
  assert.deepEqual((await complete(uploadId, { digest, expectedRevision: 2 })).json(), receipt);
  const form = new FormData();
  form.set("commandId", commandId);
  form.set("expectedRevision", "4");
  form.set("rights", "owned_or_licensed");
  form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "voice.wav");
  const request = new Request(origin, { method: "POST", body: form });
  const multipart = await app.inject({ method: "POST", url: base.replace("upload-sessions", "uploads"),
    headers: { ...headers, "content-type": request.headers.get("content-type")! }, payload: Buffer.from(await request.arrayBuffer()) });
  assert.equal(multipart.statusCode, 409);
  assert.equal(multipart.json().code, "IDEMPOTENCY_CONFLICT");
  for (const fields of [{ fileName: "other.wav" }, { sizeBytes: wav.length + 1 }, { digest: "b".repeat(64) }]) {
    const conflict = await init(commandId, { expectedRevision: 4, digest, ...fields });
    assert.equal(conflict.statusCode, 409, conflict.body);
  }
  assert.equal((await complete(uploadId, { ...body, digest: "b".repeat(64) })).statusCode, 409);
  assert.equal((await complete(uploadId, { ...body, commandId: "other-command" })).statusCode, 404);
  const other = runtime.service.createConversation(owner, { commandId: "other", title: "其他会话" }).conversation;
  const foreign = runtime.service.createConversation("second", { commandId: "create", title: "第二位用户" }).conversation;
  for (const [id, asOwner] of [[conversation.id, "second"], [other.id, owner], [foreign.id, "second"]] as const) {
    const isolated = await app.inject({ method: "POST", url: base.replace(conversation.id, id) + `/${uploadId}/complete`,
      headers: { ...headers, "x-test-owner": asOwner }, payload: body });
    assert.equal(isolated.statusCode, 404);
  }
  assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);

  // 无摘要的同名文件只有实际字节到齐后才能核对。
  const legacy = (await init(commandId, { expectedRevision: 2 })).json<UploadSessionState>();
  assert.equal(legacy.completedReceipt, undefined);
  assert.deepEqual(legacy.uploadedChunks, []);
  assert.deepEqual((await complete(uploadId, { ...body, expectedRevision: 4 })).json(), receipt);
  assert.equal((await complete(uploadId, { expectedRevision: 2 })).statusCode, 400);
  const swapped = Buffer.from(wav);
  swapped[1024] = swapped[1024]! ^ 1;
  await put(uploadId, 0, swapped);
  await put(uploadId, 1);
  assert.equal((await complete(uploadId, { expectedRevision: 2 })).statusCode, 409);
  await put(uploadId, 0);
  assert.deepEqual((await complete(uploadId, { expectedRevision: 4 })).json(), receipt);
  assert.deepEqual(counts(), [1, 1, 1, 4]);
});

it("清理暂存后新版 complete 按完整主键查询，旧请求只遍历命令 ID", async t => {
  const { init, complete, put, conversation, db } = await setup(t);
  const commandId = "indexed";
  const { uploadId } = (await init(commandId)).json<UploadSessionState>();
  await Promise.all([put(uploadId, 0), put(uploadId, 1)]);
  const receipt = (await complete(uploadId, { expectedRevision: 1 })).json<UploadReceipt>();
  assert.equal(receipt.conversation.revision, 2);
  const insert = db.prepare("INSERT INTO command_receipts VALUES (?, 'uploadConversationMedia', ?, ?, ?, ?, ?)");
  const prepare = t.mock.method(db, "prepare");
  const selects = () => prepare.mock.calls.map(c => String(c.arguments[0])).filter(sql => /^SELECT .*?FROM command_receipts/is.test(sql));
  const explain = (sql: string) => (db.prepare("EXPLAIN QUERY PLAN " + sql)
    .all(...Array(sql.match(/\?/g)!.length).fill("test")) as { detail: string }[]).map(row => row.detail);
  const directPlan = async () => {
    prepare.mock.resetCalls();
    assert.deepEqual((await complete(uploadId, { commandId, expectedRevision: 1, digest })).json(), receipt);
    const queries = selects();
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /command_id\s*=\s*\?/);
    return explain(queries[0]!);
  };
  const before = await directPlan();
  const largeReceipt = JSON.stringify({ padding: "x".repeat(4096) });
  db.transaction(() => {
    for (let i = 0; i < 2048; i++) insert.run(owner, conversation.id, `history-${i}`, digest, largeReceipt, conversation.updatedAt);
  })();
  const after = await directPlan();
  assert.deepEqual(after, before);
  assert.ok(after.some(detail => /SEARCH .*owner_id=\? AND operation=\? AND target_id=\? AND command_id=\?/.test(detail)));
  assert.ok(after.some(detail => /SEARCH .*production_blobs.*\(id=\?\)/.test(detail)));
  t.diagnostic(after.join(" / "));
  prepare.mock.resetCalls();
  assert.deepEqual((await complete(uploadId, { expectedRevision: 1, digest })).json(), receipt);
  const legacy = selects();
  assert.equal(legacy.length, 2);
  assert.match(legacy[0]!, /SELECT command_id FROM command_receipts/i);
  assert.match(explain(legacy[0]!)[0]!, /USING COVERING INDEX/);
});

it("U1.2: 分片流式写入中取消返回可识别 NOT_FOUND 而非底层 ENOENT，且无残留", async t => {
  const { runtime, conversation, init } = await setup(t);
  const { uploadId } = (await init("in-flight-cancel", { digest })).json<UploadSessionState>();
  const stagingRoot = runtime.production!.blobs.stagingRoot;
  const dir = path.join(stagingRoot, `chunk-${uploadId}`);
  const stream = new PassThrough();
  const writePromise = runtime.service
    .uploadSessionChunk(owner, conversation.id, uploadId, "0", stream, new AbortController().signal)
    .then(() => "stored", error => (error as { code?: string; name?: string }).code ?? (error as Error).name);

  stream.write(wav.subarray(0, 8192));
  let started = false;
  for (let i = 0; i < 160; i++) {
    if ((await readdir(dir)).some(name => name.endsWith(".tmp"))) { started = true; break; }
    await sleep(10);
  }
  assert.ok(started, "应先观察到临时分片流式写入");

  const cancelling = runtime.service.cancelUploadSession(owner, conversation.id, uploadId);
  await sleep(80);
  stream.end(wav.subarray(8192, chunkSize));
  await cancelling;
  const status = await writePromise;
  assert.equal(status, "NOT_FOUND");
  assert.notEqual(status, "ENOENT");
  assert.equal((await readdir(stagingRoot)).includes(`chunk-${uploadId}`), false);
});

it("U1.2: 取消后立即复用同 commandId 重建新代次会话，迟到旧分片不得污染新会话", async t => {
  const { runtime, conversation, init, put, complete } = await setup(t);
  const swapped = Buffer.from(wav);
  swapped[2048] = swapped[2048]! ^ 0xff;
  const swappedDigest = sha(swapped);
  assert.notEqual(swappedDigest, digest);

  const commandId = "same-cmd-new-gen";
  const gen1 = (await init(commandId, { digest })).json<UploadSessionState>();
  const dir = path.join(runtime.production!.blobs.stagingRoot, `chunk-${gen1.uploadId}`);
  const staleStream = new PassThrough();
  const staleWrite = runtime.service
    .uploadSessionChunk(owner, conversation.id, gen1.uploadId, "0", staleStream, new AbortController().signal)
    .then(() => "stored", error => (error as { code?: string; name?: string }).code ?? (error as Error).name);

  staleStream.write(wav.subarray(0, 8192));
  for (let i = 0; i < 160; i++) {
    if ((await readdir(dir)).some(name => name.endsWith(".tmp"))) break;
    await sleep(10);
  }

  // 触发取消并紧接着以同一 commandId 重建不同字节内容的新会话（同路径、不同代次）。
  const cancelPromise = runtime.service.cancelUploadSession(owner, conversation.id, gen1.uploadId);
  const gen2Promise = init(commandId, { digest: swappedDigest });
  await sleep(60);
  staleStream.end(wav.subarray(8192, chunkSize));

  const [, gen2Res, staleResult] = await Promise.all([cancelPromise, gen2Promise, staleWrite]);
  assert.equal(staleResult, "NOT_FOUND");
  assert.equal(gen2Res.statusCode, 201, gen2Res.body);
  const gen2 = gen2Res.json<UploadSessionState>();
  assert.equal(gen2.uploadId, gen1.uploadId);
  assert.deepEqual(gen2.uploadedChunks, []);

  await Promise.all([put(gen2.uploadId, 0, swapped), put(gen2.uploadId, 1, swapped)]);
  const done = await complete(gen2.uploadId, { commandId, expectedRevision: conversation.revision, digest: swappedDigest });
  assert.equal(done.statusCode, 201, done.body);
  const receipt = done.json<UploadReceipt>();
  assert.equal(runtime.service.readBlob(owner, receipt.attachment.blobId).digest, swappedDigest);
});

it("U1.2: 并发 complete 不持发布锁死锁、不读半成品，且拒绝合并期间的新分片写入", async t => {
  const { runtime, conversation, init, put } = await setup(t);
  const commandId = "complete-vs-inflight";
  const { uploadId } = (await init(commandId, { digest })).json<UploadSessionState>();
  await put(uploadId, 0);

  const dir = path.join(runtime.production!.blobs.stagingRoot, `chunk-${uploadId}`);
  const chunk1 = wav.subarray(chunkSize);
  const slowStream = new PassThrough();
  const inFlightChunk = runtime.service.uploadSessionChunk(
    owner, conversation.id, uploadId, "1", slowStream, new AbortController().signal,
  );
  slowStream.write(chunk1.subarray(0, 8192));
  for (let i = 0; i < 160; i++) {
    if ((await readdir(dir)).some(name => name.endsWith(".tmp"))) break;
    await sleep(10);
  }

  // 在第 1 片仍在流式写临时文件时发起 complete：应无死锁等待其原子发布后再组装。
  const completing = runtime.service.completeUploadSession(
    owner, conversation.id, uploadId,
    { commandId, expectedRevision: conversation.revision, digest },
    new AbortController().signal,
  );
  await sleep(40);
  // 合并排空期间新进入的分片不得混入组装。
  const lateNewPut = await runtime.service
    .uploadSessionChunk(owner, conversation.id, uploadId, "0", PassThrough.from([wav.subarray(0, chunkSize)]), new AbortController().signal)
    .then(() => "stored", error => (error as { code?: string }).code);
  assert.ok(lateNewPut === "RUN_BUSY" || lateNewPut === "NOT_FOUND", `unexpected status: ${lateNewPut}`);

  slowStream.end(chunk1.subarray(8192));
  const [chunkReceipt, receipt] = await Promise.all([inFlightChunk, completing]);
  assert.equal(chunkReceipt.sizeBytes, chunk1.length);
  assert.equal(runtime.service.readBlob(owner, receipt.attachment.blobId).digest, digest);
  assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
});

it("U1.2: 同索引并发不同内容与跨账号取消隔离，且真实磁盘故障不被吞成 NOT_FOUND", async t => {
  const { runtime, conversation, init, put, complete, app, base } = await setup(t);
  const commandId = "same-idx-and-isolation";
  const { uploadId } = (await init(commandId, { digest })).json<UploadSessionState>();
  const swapped = Buffer.from(wav);
  swapped[4096] = swapped[4096]! ^ 0x0f;

  // 跨账号取消不得中止或删除所有者的在途上传。
  const dir = path.join(runtime.production!.blobs.stagingRoot, `chunk-${uploadId}`);
  const ownerStream = new PassThrough();
  const ownerWrite = runtime.service.uploadSessionChunk(
    owner, conversation.id, uploadId, "0", ownerStream, new AbortController().signal,
  );
  ownerStream.write(wav.subarray(0, 4096));
  for (let i = 0; i < 160; i++) {
    if ((await readdir(dir)).some(name => name.endsWith(".tmp"))) break;
    await sleep(10);
  }
  const foreignDelete = await app.inject({
    method: "DELETE",
    url: `${base}/${uploadId}`,
    headers: { origin, "x-video-factory-request": "studio", "x-test-owner": "second" },
  });
  assert.equal(foreignDelete.statusCode, 204);
  const foreignPut = await app.inject({
    method: "PUT",
    url: `${base}/${uploadId}/chunks/0`,
    headers: { ...headers, "content-type": "application/octet-stream", "x-test-owner": "second" },
    payload: wav.subarray(0, chunkSize),
  });
  assert.equal(foreignPut.statusCode, 404);
  ownerStream.end(wav.subarray(4096, chunkSize));
  await ownerWrite;

  // 同索引并发写入不同内容（相同长度），再覆盖为坏内容检验完整 SHA-256 绝不按长度放行。
  await Promise.all([put(uploadId, 0, swapped), put(uploadId, 0, wav)]);
  await put(uploadId, 0, swapped);
  await put(uploadId, 1, wav);
  const badComplete = await complete(uploadId, { commandId, expectedRevision: conversation.revision, digest });
  assert.equal(badComplete.statusCode, 400);
  assert.equal(badComplete.json().code, "INVALID_INPUT");

  // 活跃会话目录遇到真实磁盘权限错误时，绝不能吞成 NOT_FOUND。
  const diskErrSession = (await init("disk-err", { digest })).json<UploadSessionState>();
  const diskDir = path.join(runtime.production!.blobs.stagingRoot, `chunk-${diskErrSession.uploadId}`);
  await chmod(diskDir, 0o500);
  try {
    const errCode = await runtime.service
      .uploadSessionChunk(owner, conversation.id, diskErrSession.uploadId, "0", PassThrough.from([wav.subarray(0, chunkSize)]), new AbortController().signal)
      .then(() => "stored", error => (error as NodeJS.ErrnoException).code);
    assert.notEqual(errCode, "NOT_FOUND");
    assert.ok(errCode === "EACCES" || errCode === "EPERM", `expected EACCES/EPERM, got ${errCode}`);
  } finally {
    await chmod(diskDir, 0o700);
    await runtime.service.cancelUploadSession(owner, conversation.id, diskErrSession.uploadId);
  }
});

it("U1 弱网中断：客户端在分片流式写入中途断连或截断时立即清理 .tmp 暂存文件，零残留且允许后续续传", async t => {
  const { runtime, conversation, init, put, complete } = await setup(t);
  const commandId = "abort-cleans-tmp";
  const { uploadId } = (await init(commandId, { digest })).json<UploadSessionState>();
  const dir = path.join(runtime.production!.blobs.stagingRoot, `chunk-${uploadId}`);

  // 1. 客户端连接中断（AbortSignal 中止）-> 必须立即清理 .tmp 临时文件。
  const abortController = new AbortController();
  const streamA = new PassThrough();
  const writeA = runtime.service.uploadSessionChunk(
    owner, conversation.id, uploadId, "0", streamA, abortController.signal,
  );
  streamA.write(wav.subarray(0, 64 * 1024));
  for (let i = 0; i < 160; i++) {
    if ((await readdir(dir)).some(name => name.endsWith(".tmp"))) break;
    await sleep(10);
  }
  abortController.abort();
  streamA.destroy();
  await assert.rejects(writeA);
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith(".tmp") || name.endsWith(".bin")), []);

  // 2. 代理/连接发送截断正文（提前 EOF）-> 返回 400 且立即清理 .tmp，不污染后续正常续传。
  const streamB = PassThrough.from([wav.subarray(0, 32 * 1024)]);
  await assert.rejects(
    runtime.service.uploadSessionChunk(owner, conversation.id, uploadId, "0", streamB, new AbortController().signal),
    { code: "INVALID_INPUT" },
  );
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith(".tmp") || name.endsWith(".bin")), []);

  // 3. 随后正常上传全部分片并完成入库，暂存目录彻底清空。
  await put(uploadId, 0, wav);
  await put(uploadId, 1, wav);
  assert.equal((await complete(uploadId, { commandId, expectedRevision: conversation.revision, digest })).statusCode, 201);
  assert.deepEqual(await readdir(runtime.production!.blobs.stagingRoot), []);
});
