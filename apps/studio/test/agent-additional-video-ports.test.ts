import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "node:test";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { probeAudioFile, probeVideoFile } from "../src/server/agent/media-probe.js";
import {
  MINIMAX_SPEECH_VOICE, minimaxSpeechBinding, minimaxSpeechProfile, minimaxVideoBinding, minimaxVideoProfile,
  timedNarratedRenderCatalogEntry, wanVideoBinding, wanVideoProfile,
  type MiniMaxSpeechProfile, type MiniMaxVideoProfile, type WanVideoProfile,
} from "../src/server/agent/media-config.js";
import { additionalMediaCatalog, insertAdditionalMediaVersion, readAdditionalMediaCurrent, resolveMinimaxSpeechBinding, resolveMinimaxVideoBinding, resolveWanVideoBinding } from "../src/server/agent/additional-media-settings.js";
import { saveProviderConnection, readProviderConnections } from "../src/server/agent/provider-connections.js";
import { initializeTextModelSettings } from "../src/server/agent/text-model-settings.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { MiniMaxVideoPort } from "../src/server/agent/minimax-video.js";
import { WanVideoPort } from "../src/server/agent/wan-video.js";
import { MiniMaxSpeechPort } from "../src/server/agent/minimax-speech.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type {
  ExecutionInput, ExecutionObservation, ModelBinding, OperationSpec, ProductionIntent, RecoveryQuery,
} from "../src/shared/agent/generated/contracts.js";

// M2 三端口本地 HTTP 替身验收（§11.3 出口）：每协议覆盖 payload、身份、成功、明确失败、
// 已发送未知、原 task 查询、结果保存、当前切换后 frozen routing；配音用真实音频字节解码；
// Wan 断言 prompt 原样 + prompt_extend=false；MiniMax 停止不发 DELETE；Wan PENDING 取消与
// RUNNING 拒绝后查询原任务。全程不触真实外网，媒体字节由本地 ffmpeg 生成。

const run = promisify(execFile);
const staticClock = () => "2026-11-01T00:00:00.000Z";

// —— 媒体夹具（真实可 probe 字节） ——

async function makeClip(file: string, seconds: number, withAudio: boolean, audioSeconds = seconds, size = "1280x720"): Promise<void> {
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=teal:s=${size}:r=24:d=${seconds}`];
  if (withAudio) {
    args.push("-f", "lavfi", "-i", `sine=frequency=220:duration=${audioSeconds}`, "-map", "0:v", "-map", "1:a", "-c:a", "aac");
  }
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", file);
  await run("ffmpeg", args);
}

async function makeFrameClip(
  file: string,
  frames: number,
  withAudio: boolean,
  size = "1344x768",
  fps = 24,
): Promise<void> {
  const durationSec = (frames / fps).toFixed(4);
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=teal:s=${size}:r=${fps}`,
  ];
  if (withAudio) {
    args.push("-f", "lavfi", "-i", `sine=frequency=220:duration=${durationSec}`, "-map", "0:v", "-map", "1:a", "-c:a", "aac");
  }
  args.push("-frames:v", String(frames), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file);
  await run("ffmpeg", args);
}

async function makeMp3(file: string, seconds: number, sampleRateHz = 32_000): Promise<void> {
  await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
    "-ar", String(sampleRateHz), "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", file]);
}

async function withVideoAssets<T>(fn: (native: Buffer, silent: Buffer, wrongDuration: Buffer) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), "vf-m2-clips-"));
  await makeClip(path.join(directory, "native.mp4"), 6, true, 6.056); // 原声 AAC 尾部不改变冻结的视频轨时段
  await makeClip(path.join(directory, "silent.mp4"), 6, false);
  await makeClip(path.join(directory, "wrong.mp4"), 5, true);
  try {
    return await fn(readFileSync(path.join(directory, "native.mp4")), readFileSync(path.join(directory, "silent.mp4")), readFileSync(path.join(directory, "wrong.mp4")));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function withSpeechAssets<T>(fn: (mp3: Buffer, wrongRate: Buffer) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), "vf-m2-speech-assets-"));
  const mp3 = path.join(directory, "narration.mp3"), wrong = path.join(directory, "wrong.mp3");
  await makeMp3(mp3, 2);
  await makeMp3(wrong, 2, 44_100);
  try { return await fn(readFileSync(mp3), readFileSync(wrong)); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

// —— 端口级播种：run/operation/attempt 一次落库，端口直接消费 ——

function seedProviderAttempt(db: AgentDatabase, operation: OperationSpec, binding: ModelBinding, attemptId = "attempt"):
{ input: ExecutionInput; query: Extract<RecoveryQuery, { kind: "provider" }> } {
  // 同一 db 多次播种：operation id 按 attempt 唯一化，避免 (run_id, id) 冲突。
  const seeded: OperationSpec = { ...operation, operationId: `${operation.operationId}-${attemptId}` };
  const time = staticClock();
  db.transaction(() => {
    // 同一 db 多次播种：会话/run 等共享行只建一次，operation/attempt 每次新增。
    if (!db.prepare("SELECT 1 FROM conversations WHERE id='conversation'").get()) {
      db.prepare("INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES('conversation','owner','端口级',1,'s1',?,?)").run(time, time);
      db.prepare("INSERT INTO works(id,owner_id,conversation_id) VALUES('work','owner','conversation')").run();
      db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('snapshot','{}','digest-snapshot',?)").run(time);
      db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at) VALUES('proposal','conversation','owner','digest-proposal','{}','ready','公开',?,1,?,?)").run(time, time, time);
      db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,created_seq,created_at,updated_at) VALUES('run','owner','conversation','work','snapshot','proposal','端口级','running',1,?,?)").run(time, time);
    }
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES('run',?,?,'pending')").run(seeded.operationId, JSON.stringify(seeded));
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,'run',?,1,?,'submit_started','running',0)")
      .run(attemptId, seeded.operationId, `request-${attemptId}`);
  })();
  return {
    input: { runId: "run", snapshotId: "snapshot", operationId: seeded.operationId, attemptId, requestIdentity: `request-${attemptId}`, operation: seeded, resolvedInputs: [] },
    query: { runId: "run", operationId: seeded.operationId, attemptId, requestIdentity: `request-${attemptId}`, providerTaskId: null, accountBinding: binding, kind: "provider" },
  };
}

interface PortFixture { db: AgentDatabase; blobs: ProductionBlobs; workRoot: string }

// 本文件对本地 127.0.0.1 HTTP 供应商桩测试下载链路：显式打开联调放行开关，引用计数归零后还原，避免影响其他用例。
let privateStubDepth = 0;
let savedPrivateNetworkEnv: string | undefined;

async function openFixture(t: TestContext, prefix: string): Promise<PortFixture> {
  if (privateStubDepth === 0) savedPrivateNetworkEnv = process.env.STUDIO_DEV;
  privateStubDepth += 1;
  process.env.STUDIO_DEV = "1";
  t.after(() => {
    privateStubDepth -= 1;
    if (privateStubDepth === 0) {
      if (savedPrivateNetworkEnv === undefined) delete process.env.STUDIO_DEV;
      else process.env.STUDIO_DEV = savedPrivateNetworkEnv;
    }
  });
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = openAgentDatabase(directory);
  t.after(() => db.close());
  return { db, blobs: new ProductionBlobs(db, directory, staticClock), workRoot: path.join(directory, "work") };
}

/** 当前选择持有者：retire() 模拟当前已切到其他连接，冻结绑定不再被解析。 */
function resolverFor<P>(profile: P, apiKey: string): { resolve: (binding: ModelBinding) => { profile: P; apiKey: string } | null; retire: () => void } {
  const state = { active: true };
  return {
    resolve: () => (state.active ? { profile, apiKey } : null),
    retire: () => { state.active = false; },
  };
}

function videoOperation(binding: ModelBinding, parameters: { durationSeconds: number; resolution: string; audioMode: "none" | "native" }, text: string): OperationSpec {
  return { operationId: "shot", outputSlot: "shot", kind: "video", model: binding,
    inputs: [{ kind: "text", text }], maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "estimate",
    parameters: { ...parameters, aspectRatio: "16:9" } } as OperationSpec;
}

function speechOperation(binding: ModelBinding, text: string): OperationSpec {
  return { operationId: "speech", outputSlot: "speech", kind: "speech", model: binding,
    inputs: [{ kind: "text", text }], maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "estimate",
    parameters: { voiceId: MINIMAX_SPEECH_VOICE, format: "mp3" } } as OperationSpec;
}

const billingOf = (db: AgentDatabase, attemptId: string) =>
  (db.prepare("SELECT billing_json FROM production_attempts WHERE id=?").get(attemptId) as { billing_json: string | null }).billing_json;

// 请求确定未送达或被同步拒绝的观测：0 元权威账单，证据是这条观测本身。
const zeroCost = (observation: ExecutionObservation) => ({
  kind: "authoritative", billingFactId: `zero-${observation.attemptId}`, sourceRevision: "1",
  netAmount: { currency: "CNY", amountMinor: 0 }, final: true, evidenceId: observation.observationId,
});

const closeServer = (server: http.Server) => { server.closeAllConnections(); server.close(); };

// —— MiniMax H3 视频桩：v2 create/query wire 形状按官方页 ——

interface MiniMaxStubState {
  createStatus: number;
  taskStatus: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  queryStatus: number;
  downloadPath: string;
  posts: { auth: string | undefined; body: any }[];
  gets: number;
  deletes: number;
  downloads: number;
}

async function startMiniMaxStub(native: Buffer, wrong: Buffer): Promise<{ server: http.Server; baseUrl: string; state: MiniMaxStubState }> {
  const state: MiniMaxStubState = { createStatus: 200, taskStatus: "running", queryStatus: 200, downloadPath: "/dl/native.mp4",
    posts: [], gets: 0, deletes: 0, downloads: 0 };
  const server = http.createServer((request, response) => {
    const url = request.url ?? "";
    const readBody = (then: (body: any) => void) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => then(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")));
    };
    if (request.method === "POST" && url === "/v2/video_generation") {
      const entry = { auth: request.headers.authorization, body: null as unknown };
      state.posts.push(entry);
      readBody(body => {
        entry.body = body;
        if (state.createStatus !== 200) {
          response.writeHead(state.createStatus, { "content-type": "application/json" });
          response.end(JSON.stringify({ type: "error", error: { code: "invalid_request_error", message: `invalid Authorization: ${entry.auth}` } }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ task_id: "task-mm-1" }));
      });
      return;
    }
    if (request.method === "GET" && url === "/v2/query/video_generation/task-mm-1") {
      state.gets += 1;
      if (state.queryStatus !== 200) {
        response.writeHead(state.queryStatus, { "content-type": "application/json" });
        response.end(JSON.stringify({ type: "error", error: { code: "not_found", message: "task not found" } }));
        return;
      }
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const content = state.taskStatus === "succeeded" ? { url: `${origin}${state.downloadPath}` } : {};
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ task: { status: state.taskStatus, content } }));
      return;
    }
    if (request.method === "DELETE" && url.startsWith("/v2/video_generation/")) {
      state.deletes += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    if (request.method === "GET" && url === "/dl/native.mp4") { state.downloads += 1; response.writeHead(200, { "content-type": "video/mp4" }); response.end(native); return; }
    if (request.method === "GET" && url === "/dl/wrong.mp4") { state.downloads += 1; response.writeHead(200, { "content-type": "video/mp4" }); response.end(wrong); return; }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ type: "error", error: { code: "not_found", message: "no such path" } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state };
}

describe("MiniMax H3 video port (M2)", () => {
  const TEXT = "黄昏山谷，镜头缓慢推近。";

  async function openPort(t: TestContext, stubUrl: string) {
    const fixture = await openFixture(t, "vf-m2-mm-");
    const profile: MiniMaxVideoProfile = { ...minimaxVideoProfile("MiniMax-H3", "https://api.minimax.cn")!, baseUrl: stubUrl };
    const binding = minimaxVideoBinding(profile, "conn-mm-video");
    const current = resolverFor(profile, "M2-KEY-mm-video");
    const port = new MiniMaxVideoPort(fixture.db, fixture.blobs, staticClock, { resolve: current.resolve, workRoot: fixture.workRoot });
    return { ...fixture, binding, port, current };
  }

  it("payload/身份/成功：请求映射原样、结果下载发布并保存收据", async t => {
    await withVideoAssets(async native => {
      const stub = await startMiniMaxStub(native, native);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding);
      const submitted = await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
      assert.equal(submitted.state, "running");
      assert.equal(submitted.providerTaskId, "task-mm-1");
      const post = stub.state.posts[0]!;
      assert.equal(post.auth, "Bearer M2-KEY-mm-video");
      assert.equal(post.body.model, "MiniMax-H3");
      assert.deepEqual(post.body.content, [{ type: "text", text: TEXT }]);
      assert.equal(post.body.resolution, "768P");
      assert.equal(post.body.ratio, "16:9");
      assert.equal(post.body.duration, 6);
      assert.ok(!("audio" in post.body) && !("generate_audio" in post.body), "官方 create 页无静音字段：不猜 audio 开关");

      stub.state.taskStatus = "queued";
      assert.equal((await ctx.port.query(query)).state, "running");
      stub.state.taskStatus = "succeeded";
      const done = await ctx.port.query(query);
      assert.equal(done.state, "succeeded");
      assert.equal(done.blob?.mimeType, "video/mp4");
      assert.equal(billingOf(ctx.db, input.attemptId), null, "未取得账单前费用不落 settled");

      const receipt = attemptOutput(ctx.db, input.attemptId)!;
      assert.equal(receipt.provider_task_id, "task-mm-1");
      assert.ok(receipt.blob_id && receipt.digest);
      const blob = ctx.blobs.get("owner", receipt.blob_id);
      assert.equal(blob.digest, receipt.digest);
      const file = ctx.blobs.filePath(blob.digest);
      assert.ok(existsSync(file), "收据中的成片可读");
      assert.equal(existsSync(path.join(ctx.workRoot, input.attemptId)), false, "收到成片后释放尝试目录");
      const facts = await probeVideoFile(file);
      assert.ok(Math.abs(facts.durationMs - 6000) <= 100, "按冻结 6 秒验收时长");
      assert.equal(facts.hasAudio, true, "原生音画必须有音轨");
      assert.ok(!JSON.stringify(done).includes("M2-KEY-mm-video"), "观测不回显 Key");
      assert.equal(stub.state.posts.length, 1, "整个生命周期恰好一次 create");
    });
  });

  it("ISS-04 连续十次供应商下载后成片均可解码，尝试目录归零", async t => {
    await withVideoAssets(async (native, _silent, wrong) => {
      const stub = await startMiniMaxStub(native, wrong);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      stub.state.taskStatus = "succeeded";
      for (let index = 0; index < 10; index++) {
        const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding,
          { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding, "download-" + index);
        await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
        const result = await ctx.port.query(query);
        assert.equal(result.state, "succeeded", result.message ?? "");
        const receipt = attemptOutput(ctx.db, input.attemptId)!;
        assert.equal(result.blob?.digest, receipt.digest);
        assert.ok((await probeVideoFile(ctx.blobs.filePath(receipt.digest!))).hasAudio);
      }
      assert.equal(stub.state.downloads, 10);
      assert.deepEqual(await readdir(ctx.workRoot), []);
      t.diagnostic("10 次环回 HTTP 下载、10 个真实媒体探测与成品收据、0 个残留尝试目录");
    });
  });

  it("明确失败（create 4xx）是提交前失败；已发送未知（5xx）保留核对、不重发；404 按保留期稳定 unknown", async t => {
    const stub = await startMiniMaxStub(Buffer.alloc(0), Buffer.alloc(0));
    t.after(() => closeServer(stub.server));
    const ctx = await openPort(t, stub.baseUrl);
    stub.state.createStatus = 400;
    const refused = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding, "attempt-refused");
    const refusedObservation = await ctx.port.submit(refused.input, issueSubmitPermit("attempt-refused", 1));
    assert.equal(refusedObservation.state, "failed");
    assert.match(refusedObservation.message ?? "", /供应商明确拒绝创建任务/);
    assert.equal(refusedObservation.providerTaskId, null);
    // 4xx 同步拒绝：没有建立任务、费用确定为 0。
    assert.deepEqual(refusedObservation.billing, zeroCost(refusedObservation));
    assert.equal(billingOf(ctx.db, "attempt-refused"), null, "端口只产出观测，账单由 worker 登记后生效");

    stub.state.createStatus = 503;
    const unknown = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding, "attempt-unknown");
    const unknownObservation = await ctx.port.submit(unknown.input, issueSubmitPermit("attempt-unknown", 1));
    assert.equal(unknownObservation.state, "unknown");
    assert.match(unknownObservation.message ?? "", /创建请求结果未核实/);
    const afterUnknown = await ctx.port.query(unknown.query);
    assert.equal(afterUnknown.state, "unknown");
    assert.match(afterUnknown.message ?? "", /缺少供应商任务身份/);
    assert.equal(stub.state.posts.length, 2, "两次提交各一次 create，未知不重发");

    stub.state.createStatus = 200;
    stub.state.queryStatus = 503;
    const sent = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding, "attempt-sent");
    await ctx.port.submit(sent.input, issueSubmitPermit("attempt-sent", 1));
    const transient = await ctx.port.query(sent.query);
    assert.equal(transient.state, "unknown");
    assert.match(transient.message ?? "", /查询暂时失败/);
    assert.equal(transient.providerTaskId, "task-mm-1", "已发送未知的任务身份保留");

    stub.state.queryStatus = 404;
    const expired = await ctx.port.query(sent.query);
    assert.equal(expired.state, "unknown");
    assert.match(expired.message ?? "", /保留期约 7 天/);
    assert.equal(expired.observationId, (await ctx.port.query(sent.query)).observationId, "稳定 unknown 幂等");
    assert.equal(stub.state.posts.length, 3);
  });

  it("重启后只查询原任务：GET 继续而 POST 不增加，成品只下载发布一次", async t => {
    await withVideoAssets(async native => {
      const stub = await startMiniMaxStub(native, native);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding);
      await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
      await ctx.port.query(query);
      assert.equal(stub.state.posts.length, 1);
      const getsBefore = stub.state.gets;

      // 模拟重启：同一数据目录上的新端口实例，只凭收据恢复查询。
      const reopened = new MiniMaxVideoPort(ctx.db, ctx.blobs, staticClock, { resolve: ctx.current.resolve, workRoot: ctx.workRoot });
      stub.state.taskStatus = "succeeded";
      const done = await reopened.query(query);
      assert.equal(done.state, "succeeded");
      assert.ok(stub.state.gets > getsBefore, "重启后继续 GET 原任务");
      assert.equal(stub.state.posts.length, 1, "重启不重新创建");
      assert.equal(stub.state.downloads, 1);
      const again = await reopened.query(query);
      assert.equal(again.observationId, done.observationId, "收据复用：不再下载");
      assert.equal(stub.state.downloads, 1);
    });
  });

  it("停止不发 DELETE：queued 时停止，任务随后完成，原结果保留", async t => {
    await withVideoAssets(async native => {
      const stub = await startMiniMaxStub(native, native);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding);
      await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
      stub.state.taskStatus = "queued";
      const stopped = await ctx.port.cancel(query);
      assert.equal(stopped.state, "running");
      assert.match(stopped.message ?? "", /排队中/);
      assert.equal(stub.state.deletes, 0, "普通 Stop 不调用 DELETE");

      stub.state.taskStatus = "succeeded";
      const after = await ctx.port.cancel(query);
      assert.equal(after.state, "succeeded", "停止后任务完成仍保留原结果");
      assert.ok(after.blob?.id);
      assert.equal(stub.state.deletes, 0);
      assert.equal(stub.state.posts.length, 1);
      assert.equal(billingOf(ctx.db, input.attemptId), null, "未知费用不清零、不虚构");
    });
  });

  it("时长不符的成品是非合规 failed 收据，不再重新获取同一无效文件", async t => {
    await withVideoAssets(async (native, _silent, wrong) => {
      const stub = await startMiniMaxStub(native, wrong);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding);
      await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
      stub.state.taskStatus = "succeeded";
      stub.state.downloadPath = "/dl/wrong.mp4";
      const bad = await ctx.port.query(query);
      assert.equal(bad.state, "failed");
      assert.match(bad.message ?? "", /输出时长.*不符/);
      const receipt = attemptOutput(ctx.db, input.attemptId)!;
      assert.equal(receipt.exit_kind, "failed");
      assert.equal(receipt.provider_task_id, "task-mm-1");
      const getsAfterFailure = stub.state.gets;
      const retried = await ctx.port.query(query);
      assert.equal(retried.state, "failed");
      assert.equal(retried.observationId, bad.observationId, "失败收据幂等复述");
      assert.equal(stub.state.gets, getsAfterFailure, "不重新查询/获取同一无效文件");
      assert.equal(stub.state.posts.length, 1);
    });
  });

  it("当前切换后 frozen routing：旧绑定不再解析为稳定 unknown，不重建", async t => {
    const stub = await startMiniMaxStub(Buffer.alloc(0), Buffer.alloc(0));
    t.after(() => closeServer(stub.server));
    const ctx = await openPort(t, stub.baseUrl);
    const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "768P", audioMode: "native" }, TEXT), ctx.binding);
    await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
    const getsBefore = stub.state.gets;
    ctx.current.retire(); // 当前已切到其他连接：冻结绑定不再被解析
    const drifted = await ctx.port.query(query);
    assert.equal(drifted.state, "unknown");
    assert.match(drifted.message ?? "", /账号配置已变化/);
    assert.equal(drifted.providerTaskId, "task-mm-1", "原任务身份保留");
    assert.equal(stub.state.posts.length, 1, "不用当前配置重建");
    assert.equal(stub.state.gets, getsBefore, "不拿当前凭据查询旧任务");
  });

  it("H3 已实证规格（768P + 16:9 + 确切 1344×768）：下载与崩溃恢复 +3/+4 帧因果尾帧均保留原画原声且 usage 真实记 1344×768", async t => {
    const mediaDir = await mkdtemp(path.join(tmpdir(), "vf-h3-verified-"));
    t.after(() => rm(mediaDir, { recursive: true, force: true }));
    const exact5sPath = path.join(mediaDir, "h3-5s-1344x768.mp4");
    const causalPlus3Path = path.join(mediaDir, "h3-5s-plus3f-1344x768.mp4");
    const causalPlus4Path = path.join(mediaDir, "h3-5s-plus4f-1344x768.mp4");
    await Promise.all([
      makeFrameClip(exact5sPath, 120, true, "1344x768", 24),
      makeFrameClip(causalPlus3Path, 123, true, "1344x768", 24),
      makeFrameClip(causalPlus4Path, 124, true, "1344x768", 24),
    ]);
    const exact5sBuf = readFileSync(exact5sPath);
    const causalPlus3Buf = readFileSync(causalPlus3Path);
    const causalPlus4Buf = readFileSync(causalPlus4Path);
    const plus3Probe = await probeVideoFile(causalPlus3Path);
    assert.equal(plus3Probe.width, 1344);
    assert.equal(plus3Probe.height, 768);
    assert.equal(plus3Probe.frameCount, 123);
    assert.equal(plus3Probe.videoDurationMs, 5125, "24fps 123 帧应为 +3 帧因果尾帧 5125ms");
    assert.equal(plus3Probe.hasAudio, true);
    const plus4Probe = await probeVideoFile(causalPlus4Path);
    assert.equal(plus4Probe.width, 1344);
    assert.equal(plus4Probe.height, 768);
    assert.equal(plus4Probe.frameCount, 124);
    assert.equal(plus4Probe.videoDurationMs, 5167, "24fps 124 帧应为 +4 帧因果尾帧 5167ms");
    assert.equal(plus4Probe.hasAudio, true);

    // 1) 正常下载路径：MiniMax-H3 768P 16:9 5s native 输出 1344×768 且 24fps 124 帧（5167ms，+4 帧）。
    const stub = await startMiniMaxStub(causalPlus4Buf, exact5sBuf);
    t.after(() => closeServer(stub.server));
    const ctx = await openPort(t, stub.baseUrl);
    const { input, query } = seedProviderAttempt(
      ctx.db,
      videoOperation(ctx.binding, { durationSeconds: 5, resolution: "768P", audioMode: "native" }, TEXT),
      ctx.binding,
      "h3-1344-plus4-dl",
    );
    await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
    stub.state.taskStatus = "succeeded";
    const done = await ctx.port.query(query);
    assert.equal(done.state, "succeeded", done.message ?? "");
    assert.equal(done.usage?.width, 1344, "usage 必须真实记录 1344 宽");
    assert.equal(done.usage?.height, 768, "usage 必须真实记录 768 高");
    assert.equal(done.usage?.resolution, "768P");
    const receipt = attemptOutput(ctx.db, input.attemptId)!;
    assert.ok(receipt.blob_id && receipt.digest);
    const storedPath = ctx.blobs.filePath(receipt.digest);
    assert.deepEqual(readFileSync(storedPath), causalPlus4Buf, "应原样保留供应商画面与音轨字节，不做重编码");
    const storedFacts = await probeVideoFile(storedPath);
    assert.equal(storedFacts.width, 1344);
    assert.equal(storedFacts.height, 768);
    assert.equal(storedFacts.frameCount, 124);
    assert.equal(storedFacts.videoDurationMs, 5167);
    assert.equal(storedFacts.hasAudio, true);
    assert.equal(done.usage?.mediaDurationMs, storedFacts.durationMs);
    assert.equal(existsSync(path.join(ctx.workRoot, input.attemptId)), false, "成片入库后释放尝试目录");

    // 2) 正常下载路径：精确 5s 120 帧（5000ms）同样正常放行。
    stub.state.downloadPath = "/dl/wrong.mp4";
    const exactDl = seedProviderAttempt(
      ctx.db,
      videoOperation(ctx.binding, { durationSeconds: 5, resolution: "768P", audioMode: "native" }, TEXT),
      ctx.binding,
      "h3-1344-exact-dl",
    );
    await ctx.port.submit(exactDl.input, issueSubmitPermit(exactDl.input.attemptId, 1));
    const exactDone = await ctx.port.query(exactDl.query);
    assert.equal(exactDone.state, "succeeded", exactDone.message ?? "");
    assert.equal(exactDone.usage?.width, 1344);
    assert.equal(exactDone.usage?.height, 768);
    const exactReceipt = attemptOutput(ctx.db, exactDl.input.attemptId)!;
    assert.deepEqual(readFileSync(ctx.blobs.filePath(exactReceipt.digest!)), exact5sBuf);

    // 3) 崩溃恢复路径（本地已存在 download.mp4，MiniMax-H3-Max 768P 16:9 5s native + 24fps 正向 4 帧 5167ms）：不重查不重下。
    const maxProfile: MiniMaxVideoProfile = { ...minimaxVideoProfile("MiniMax-H3-Max", "https://api.minimax.cn")!, baseUrl: stub.baseUrl };
    const maxBinding = minimaxVideoBinding(maxProfile, "conn-mm-video-max");
    const maxCurrent = resolverFor(maxProfile, "M2-KEY-mm-video-max");
    const maxPort = new MiniMaxVideoPort(ctx.db, ctx.blobs, staticClock, { resolve: maxCurrent.resolve, workRoot: ctx.workRoot });
    const rec = seedProviderAttempt(
      ctx.db,
      videoOperation(maxBinding, { durationSeconds: 5, resolution: "768P", audioMode: "native" }, TEXT),
      maxBinding,
      "h3-1344-recover-plus4",
    );
    const recoverDir = path.join(ctx.workRoot, rec.input.attemptId);
    mkdirSync(recoverDir, { recursive: true });
    writeFileSync(path.join(recoverDir, "download.mp4"), causalPlus4Buf);
    const getsBeforeRecover = stub.state.gets;
    const downloadsBeforeRecover = stub.state.downloads;
    const recovered = await maxPort.query({ ...rec.query, providerTaskId: "task-mm-recovered" });
    assert.equal(recovered.state, "succeeded", recovered.message ?? "");
    assert.equal(stub.state.gets, getsBeforeRecover, "本地已有 download.mp4 恢复时不应再 GET 供应商");
    assert.equal(stub.state.downloads, downloadsBeforeRecover, "本地已有 download.mp4 恢复时不应重复下载");
    assert.equal(recovered.usage?.width, 1344);
    assert.equal(recovered.usage?.height, 768);
    assert.equal(recovered.usage?.resolution, "768P");
    const recReceipt = attemptOutput(ctx.db, rec.input.attemptId)!;
    assert.deepEqual(readFileSync(ctx.blobs.filePath(recReceipt.digest!)), causalPlus4Buf);
    assert.equal(existsSync(recoverDir), false, "恢复成功后应清理尝试目录");
    const replayed = await maxPort.query({ ...rec.query, providerTaskId: "task-mm-recovered" });
    assert.equal(replayed.observationId, recovered.observationId);
    assert.equal(replayed.usage?.width, 1344);
    assert.equal(replayed.usage?.height, 768);

    // 4) 正向 3 帧（24fps 123 帧 / 5125ms）按实证同样成功并保留原片字节与真实 usage。
    const recPlus3 = seedProviderAttempt(
      ctx.db,
      videoOperation(maxBinding, { durationSeconds: 5, resolution: "768P", audioMode: "native" }, TEXT),
      maxBinding,
      "h3-1344-recover-plus3",
    );
    const recoverPlus3Dir = path.join(ctx.workRoot, recPlus3.input.attemptId);
    mkdirSync(recoverPlus3Dir, { recursive: true });
    writeFileSync(path.join(recoverPlus3Dir, "download.mp4"), causalPlus3Buf);
    const recoveredPlus3 = await maxPort.query({ ...recPlus3.query, providerTaskId: "task-mm-recovered-plus3" });
    assert.equal(recoveredPlus3.state, "succeeded", recoveredPlus3.message ?? "");
    assert.equal(recoveredPlus3.usage?.width, 1344);
    assert.equal(recoveredPlus3.usage?.height, 768);
    assert.equal(recoveredPlus3.usage?.resolution, "768P");
    const recPlus3Receipt = attemptOutput(ctx.db, recPlus3.input.attemptId)!;
    const recPlus3StoredPath = ctx.blobs.filePath(recPlus3Receipt.digest!);
    assert.deepEqual(readFileSync(recPlus3StoredPath), causalPlus3Buf);
    const recPlus3Facts = await probeVideoFile(recPlus3StoredPath);
    assert.equal(recoveredPlus3.usage?.mediaDurationMs, recPlus3Facts.durationMs);
    assert.equal(existsSync(recoverPlus3Dir), false, "恢复成功后应清理尝试目录");
  });

  it("H3 严格拒收回归：错画幅、非该规格、正向 5 帧/超 167ms 硬上限/欠 2 帧/严重错时长、非 1344×768 正向 2 帧及无音轨均落 failed 收据", async t => {
    const mediaDir = await mkdtemp(path.join(tmpdir(), "vf-h3-reject-"));
    t.after(() => rm(mediaDir, { recursive: true, force: true }));

    const files = {
      exact1344_5s: path.join(mediaDir, "exact-1344x768-5s.mp4"),
      wrong1360_5s: path.join(mediaDir, "wrong-1360x768-5s.mp4"),
      square1024_5s: path.join(mediaDir, "square-1024x1024-5s.mp4"),
      plus5f_1344: path.join(mediaDir, "plus5f-1344x768.mp4"),
      over167ms_20fps_1344: path.join(mediaDir, "over167ms-20fps-1344x768.mp4"),
      minus2f_1344: path.join(mediaDir, "minus2f-1344x768.mp4"),
      severe6s_1344: path.join(mediaDir, "severe-6s-1344x768.mp4"),
      plus2f_1280: path.join(mediaDir, "plus2f-1280x720.mp4"),
      silent_1344: path.join(mediaDir, "silent-1344x768-5s.mp4"),
    };
    await Promise.all([
      makeFrameClip(files.exact1344_5s, 120, true, "1344x768", 24),
      makeFrameClip(files.wrong1360_5s, 120, true, "1360x768", 24),
      makeFrameClip(files.square1024_5s, 120, true, "1024x1024", 24),
      makeFrameClip(files.plus5f_1344, 125, true, "1344x768", 24),
      makeFrameClip(files.over167ms_20fps_1344, 104, true, "1344x768", 20),
      makeFrameClip(files.minus2f_1344, 118, true, "1344x768", 24),
      makeFrameClip(files.severe6s_1344, 144, true, "1344x768", 24),
      makeFrameClip(files.plus2f_1280, 122, true, "1280x720", 24),
      makeFrameClip(files.silent_1344, 120, false, "1344x768", 24),
    ]);

    const stub = await startMiniMaxStub(Buffer.alloc(0), Buffer.alloc(0));
    t.after(() => closeServer(stub.server));
    const ctx = await openPort(t, stub.baseUrl);

    const cases: Array<{
      id: string;
      file: string;
      modelId?: string;
      resolution?: string;
      aspectRatio?: "16:9" | "9:16" | "1:1";
      durationSeconds?: number;
      expected: RegExp;
    }> = [
      { id: "rej-1360", file: files.wrong1360_5s, expected: /输出画幅 1360x768 与冻结比例 16:9 不符/ },
      { id: "rej-square", file: files.square1024_5s, expected: /输出画幅 1024x1024 与冻结比例 16:9 不符/ },
      { id: "rej-1080p", file: files.exact1344_5s, resolution: "1080P", expected: /输出画幅 1344x768 与冻结比例 16:9 不符/ },
      { id: "rej-9x16", file: files.exact1344_5s, aspectRatio: "9:16", expected: /输出画幅 1344x768 与冻结比例 9:16 不符/ },
      { id: "rej-non-h3", file: files.exact1344_5s, modelId: "MiniMax-Other", expected: /输出画幅 1344x768 与冻结比例 16:9 不符/ },
      { id: "rej-plus5f", file: files.plus5f_1344, expected: /输出时长 5208 ms 与冻结秒数 5000 ms 不符（允许 -42\/\+167 ms）/ },
      { id: "rej-over167ms-20fps", file: files.over167ms_20fps_1344, expected: /输出时长 5200 ms 与冻结秒数 5000 ms 不符（允许 -50\/\+167 ms）/ },
      { id: "rej-minus2f", file: files.minus2f_1344, expected: /输出时长 4917 ms 与冻结秒数 5000 ms 不符/ },
      { id: "rej-severe-6s", file: files.severe6s_1344, expected: /输出时长 6000 ms 与冻结秒数 5000 ms 不符/ },
      { id: "rej-1280-plus2f", file: files.plus2f_1280, expected: /输出时长 5083 ms 与冻结秒数 5000 ms 不符（容差 42 ms）/ },
      { id: "rej-no-audio", file: files.silent_1344, expected: /输出无声音轨/ },
    ];

    for (const item of cases) {
      const binding = item.modelId ? { ...ctx.binding, modelId: item.modelId } : ctx.binding;
      const baseOp = videoOperation(
        binding,
        { durationSeconds: item.durationSeconds ?? 5, resolution: item.resolution ?? "768P", audioMode: "native" },
        TEXT,
      );
      const op: OperationSpec = {
        ...baseOp,
        parameters: { ...(baseOp as Extract<OperationSpec, { kind: "video" }>).parameters, aspectRatio: item.aspectRatio ?? "16:9" },
      } as OperationSpec;
      const { input, query } = seedProviderAttempt(ctx.db, op, binding, item.id);
      const attemptDir = path.join(ctx.workRoot, input.attemptId);
      mkdirSync(attemptDir, { recursive: true });
      writeFileSync(path.join(attemptDir, "download.mp4"), readFileSync(item.file));

      const bad = await ctx.port.query({ ...query, providerTaskId: `task-${item.id}` });
      assert.equal(bad.state, "failed", `${item.id} 必须拒收，实际：${bad.state} ${bad.message ?? ""}`);
      assert.match(bad.message ?? "", item.expected, `${item.id} 拒收原因不符`);
      const receipt = attemptOutput(ctx.db, input.attemptId)!;
      assert.equal(receipt.exit_kind, "failed", `${item.id} 应落 failed 收据`);
      assert.equal(receipt.blob_id, null, `${item.id} 拒收不得入库 blob`);
      assert.equal(existsSync(attemptDir), false, `${item.id} 拒收后应清理临时文件`);
    }
  });
});

// —— 万相桩：DashScope 异步 wire 形状按官方页 ——

interface WanStubState {
  createStatus: number;
  taskStatus: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED" | "UNKNOWN";
  cancelMode: "ok" | "reject";
  downloadPath: string;
  posts: { auth: string | undefined; asyncHeader: string | undefined; body: any }[];
  gets: number;
  cancels: number;
  downloads: number;
}

async function startWanStub(native: Buffer, silent: Buffer): Promise<{ server: http.Server; baseUrl: string; state: WanStubState }> {
  const state: WanStubState = { createStatus: 200, taskStatus: "RUNNING", cancelMode: "ok", downloadPath: "/dl/native.mp4",
    posts: [], gets: 0, cancels: 0, downloads: 0 };
  const server = http.createServer((request, response) => {
    const url = request.url ?? "";
    const readBody = (then: (body: any) => void) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => then(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")));
    };
    if (request.method === "POST" && url === "/api/v1/services/aigc/video-generation/video-synthesis") {
      const entry = { auth: request.headers.authorization, asyncHeader: request.headers["x-dashscope-async"] as string | undefined, body: null as unknown };
      state.posts.push(entry);
      readBody(body => {
        entry.body = body;
        if (state.createStatus !== 200) {
          response.writeHead(state.createStatus, { "content-type": "application/json" });
          response.end(JSON.stringify({ code: "InvalidParameter", message: `invalid Authorization: ${entry.auth}` }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ output: { task_id: "task-wan-1", task_status: "PENDING" }, request_id: "req-create" }));
      });
      return;
    }
    if (request.method === "GET" && url === "/api/v1/tasks/task-wan-1") {
      state.gets += 1;
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const output: Record<string, unknown> = { task_status: state.taskStatus };
      if (state.taskStatus === "SUCCEEDED") output.video_url = `${origin}${state.downloadPath}`;
      if (state.taskStatus === "FAILED") output.code = "InternalError";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ output, request_id: "req-query" }));
      return;
    }
    if (request.method === "POST" && url === "/api/v1/tasks/task-wan-1/cancel") {
      state.cancels += 1;
      if (state.cancelMode === "reject") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "UnsupportedOperation", message: "only PENDING tasks can be cancelled" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ request_id: "req-cancel" }));
      return;
    }
    if (request.method === "GET" && url === "/dl/native.mp4") { state.downloads += 1; response.writeHead(200, { "content-type": "video/mp4" }); response.end(native); return; }
    if (request.method === "GET" && url === "/dl/silent.mp4") { state.downloads += 1; response.writeHead(200, { "content-type": "video/mp4" }); response.end(silent); return; }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ code: "NotFound", message: "no such path" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state };
}

describe("Wan video port (M2)", () => {
  const TEXT = "山路弯弯，\n保持「原样」不改写。";

  async function openPort(t: TestContext, stubUrl: string) {
    const fixture = await openFixture(t, "vf-m2-wan-");
    const profile: WanVideoProfile = { ...wanVideoProfile("wan3.0-video", "https://ws.cn-beijing.maas.aliyuncs.com")!, baseUrl: stubUrl };
    const binding = wanVideoBinding(profile, "conn-wan-video");
    const current = resolverFor(profile, "M2-KEY-wan");
    const port = new WanVideoPort(fixture.db, fixture.blobs, staticClock, { resolve: current.resolve, workRoot: fixture.workRoot });
    return { ...fixture, binding, port, current };
  }

  it("payload/身份/prompt 原样：prompt_extend=false、X-DashScope-Async、原生音画成功链", async t => {
    await withVideoAssets(async native => {
      const stub = await startWanStub(native, native);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "native" }, TEXT), ctx.binding);
      assert.equal((await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1))).providerTaskId, "task-wan-1");
      const post = stub.state.posts[0]!;
      assert.equal(post.auth, "Bearer M2-KEY-wan");
      assert.equal(post.asyncHeader, "enable", "异步头只在 create 请求上");
      assert.equal(post.body.model, "wan3.0-video");
      assert.equal(post.body.input.prompt, TEXT, "prompt 原样传入，不改写");
      assert.equal(post.body.parameters.prompt_extend, false, "显式关闭额外改写");
      assert.equal(post.body.parameters.audio, true);
      assert.equal(post.body.parameters.duration, 6);
      assert.equal(post.body.parameters.resolution, "720P");
      assert.equal(post.body.parameters.ratio, "16:9");

      stub.state.taskStatus = "SUCCEEDED";
      const done = await ctx.port.query(query);
      assert.equal(done.state, "succeeded");
      assert.ok(done.blob?.id);
      const receipt = attemptOutput(ctx.db, input.attemptId)!;
      assert.equal(receipt.provider_task_id, "task-wan-1");
      assert.ok(receipt.blob_id);
      const facts = await probeVideoFile(ctx.blobs.filePath(done.blob!.digest));
      assert.equal(facts.hasAudio, true);
      assert.equal(stub.state.posts.length, 1, "除 create 外不增任何改写/生成调用");
    });
  });

  it("audioMode none 传 audio=false 且无声成品验收通过", async t => {
    await withVideoAssets(async (native, silent) => {
      const stub = await startWanStub(native, silent);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "none" }, TEXT), ctx.binding);
      await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
      assert.equal(stub.state.posts[0]!.body.parameters.audio, false);
      stub.state.taskStatus = "SUCCEEDED";
      stub.state.downloadPath = "/dl/silent.mp4";
      const done = await ctx.port.query(query);
      assert.equal(done.state, "succeeded", done.message ?? "no message");
      assert.equal((await probeVideoFile(ctx.blobs.filePath(done.blob!.digest))).hasAudio, false, "冻结无声必须无声");
    });
  });

  it("PENDING 取消成功记远端取消；RUNNING 拒绝后查询原任务，均无第二次 create", async t => {
    await withVideoAssets(async native => {
      const stub = await startWanStub(native, native);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const pending = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "native" }, TEXT), ctx.binding, "attempt-pending");
      await ctx.port.submit(pending.input, issueSubmitPermit("attempt-pending", 1));
      stub.state.taskStatus = "PENDING";
      const cancelled = await ctx.port.cancel(pending.query);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.providerTaskId, "task-wan-1");
      assert.match(cancelled.message ?? "", /供应商已取消排队中的任务/);
      assert.equal(stub.state.cancels, 1);
      assert.equal(stub.state.posts.length, 1);

      const running = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "native" }, TEXT), ctx.binding, "attempt-running");
      await ctx.port.submit(running.input, issueSubmitPermit("attempt-running", 1));
      stub.state.taskStatus = "RUNNING";
      stub.state.cancelMode = "reject";
      const stop = await ctx.port.cancel(running.query);
      assert.equal(stop.state, "running", "拒绝取消落回原任务查询，不把本地停止当远端取消");
      assert.match(stop.message ?? "", /任务执行中/);
      assert.equal(stub.state.cancels, 2);
      assert.equal(stub.state.posts.length, 2, "每个任务各一次 create，取消拒绝不重发");
      assert.equal(billingOf(ctx.db, "attempt-running"), null, "未知费用不清零");

      stub.state.taskStatus = "SUCCEEDED";
      const finished = await ctx.port.cancel(running.query);
      assert.equal(finished.state, "succeeded", "原任务结果保留");
      assert.ok(finished.blob?.id);
      assert.equal(stub.state.posts.length, 2);
    });
  });

  it("明确失败/已发送未知/UNKNOWN：不判失败后重发，身份保留", async t => {
    const stub = await startWanStub(Buffer.alloc(0), Buffer.alloc(0));
    t.after(() => closeServer(stub.server));
    const ctx = await openPort(t, stub.baseUrl);
    stub.state.createStatus = 400;
    const refused = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "none" }, TEXT), ctx.binding, "attempt-refused");
    const refusedObservation = await ctx.port.submit(refused.input, issueSubmitPermit("attempt-refused", 1));
    assert.equal(refusedObservation.state, "failed");
    assert.match(refusedObservation.message ?? "", /供应商明确拒绝创建任务/);
    assert.deepEqual(refusedObservation.billing, zeroCost(refusedObservation));

    stub.state.createStatus = 503;
    const unknown = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "none" }, TEXT), ctx.binding, "attempt-unknown");
    const unknownObservation = await ctx.port.submit(unknown.input, issueSubmitPermit("attempt-unknown", 1));
    assert.equal(unknownObservation.state, "unknown");
    assert.match(unknownObservation.message ?? "", /创建请求结果未核实/);
    assert.equal(unknownObservation.billing, null);
    assert.equal(stub.state.posts.length, 2);

    stub.state.createStatus = 200;
    stub.state.taskStatus = "UNKNOWN";
    const sent = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "none" }, TEXT), ctx.binding, "attempt-unknown-status");
    await ctx.port.submit(sent.input, issueSubmitPermit("attempt-unknown-status", 1));
    const unknownStatus = await ctx.port.query(sent.query);
    assert.equal(unknownStatus.state, "unknown");
    assert.match(unknownStatus.message ?? "", /任务状态未知/);
    assert.equal(unknownStatus.providerTaskId, "task-wan-1");
    assert.equal((await ctx.port.query(sent.query)).observationId, unknownStatus.observationId, "UNKNOWN 稳定幂等");
    assert.equal(stub.state.posts.length, 3, "UNKNOWN 不触发重发");

    stub.state.taskStatus = "FAILED";
    const failed = await ctx.port.query(sent.query);
    assert.equal(failed.state, "failed");
    assert.match(failed.message ?? "", /InternalError/);
  });

  it("当前切换后 frozen routing：旧绑定解析为空时稳定 unknown，不重建", async t => {
    const stub = await startWanStub(Buffer.alloc(0), Buffer.alloc(0));
    t.after(() => closeServer(stub.server));
    const ctx = await openPort(t, stub.baseUrl);
    const { input, query } = seedProviderAttempt(ctx.db, videoOperation(ctx.binding, { durationSeconds: 6, resolution: "720P", audioMode: "none" }, TEXT), ctx.binding);
    await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
    const getsBefore = stub.state.gets;
    ctx.current.retire();
    const drifted = await ctx.port.query(query);
    assert.equal(drifted.state, "unknown");
    assert.match(drifted.message ?? "", /账号配置已变化/);
    assert.equal(stub.state.posts.length, 1);
    assert.equal(stub.state.gets, getsBefore);
  });
});

// —— MiniMax 配音桩：t2a v2 同步 wire 形状按官方页 ——

interface SpeechStubState {
  mode: "ok" | "baseResp" | "status400" | "status503" | "silent" | "wrongRate" | "invalidSuffix" | "oddHex";
  posts: { auth: string | undefined; body: any }[];
}

async function startSpeechStub(mp3: Buffer, wrongRateMp3: Buffer): Promise<{ server: http.Server; baseUrl: string; state: SpeechStubState }> {
  const state: SpeechStubState = { mode: "ok", posts: [] };
  const server = http.createServer((request, response) => {
    if (request.method === "POST" && (request.url ?? "") === "/v1/t2a_v2") {
      const entry = { auth: request.headers.authorization, body: null as unknown };
      state.posts.push(entry);
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        entry.body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (state.mode === "status400" || state.mode === "status503") {
          response.writeHead(state.mode === "status400" ? 400 : 503, { "content-type": "application/json" });
          response.end(JSON.stringify({ base_resp: { status_code: 1004, status_msg: `invalid Authorization: ${entry.auth}` } }));
          return;
        }
        if (state.mode === "baseResp") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ base_resp: { status_code: 1004, status_msg: "text too long" }, data: {}, extra_info: {} }));
          return;
        }
        if (state.mode === "silent") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ base_resp: { status_code: 0 }, data: {}, extra_info: {} }));
          return;
        }
        const audio = state.mode === "wrongRate" ? wrongRateMp3 : mp3;
        response.writeHead(200, { "content-type": "application/json" });
        const hex = audio.toString("hex") + (state.mode === "invalidSuffix" ? "zz" : state.mode === "oddHex" ? "a" : "");
        response.end(JSON.stringify({ base_resp: { status_code: 0 }, data: { audio: hex }, extra_info: { usage_characters: 25 } }));
      });
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state };
}

describe("MiniMax speech port (M2)", () => {
  const TEXT = "这段旁白按原文直发，含标点与换行。\n第二句。";

  async function openPort(t: TestContext, stubUrl: string) {
    const fixture = await openFixture(t, "vf-m2-mmspeech-");
    const profile: MiniMaxSpeechProfile = { ...minimaxSpeechProfile("speech-2.8-turbo", "https://api.minimax.cn")!, baseUrl: stubUrl };
    const binding = minimaxSpeechBinding(profile, "conn-mm-speech");
    const current = resolverFor(profile, "M2-KEY-mm-speech");
    const port = new MiniMaxSpeechPort(fixture.db, fixture.blobs, staticClock, { resolve: current.resolve, workRoot: fixture.workRoot });
    return { ...fixture, binding, port, current };
  }

  it("真实音频字节解码：payload 原样、规格验收、字符用量持久化并保留结算待核", async t => {
    await withSpeechAssets(async (mp3, wrong) => {
      const stub = await startSpeechStub(mp3, wrong);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding);
      const done = await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
      assert.equal(done.state, "succeeded");
      assert.equal(done.blob?.mimeType, "audio/mpeg");
      assert.match(done.message ?? "", /计费字符 25/);
      assert.equal(done.usage?.characters,25);assert.ok(done.usage!.mediaDurationMs!>0);
      assert.deepEqual((await ctx.port.query(query)).usage,done.usage);
      const post = stub.state.posts[0]!;
      assert.equal(post.auth, "Bearer M2-KEY-mm-speech");
      assert.equal(post.body.model, "speech-2.8-turbo");
      assert.equal(post.body.text, TEXT, "旁白原文直发，不改写不截断");
      assert.equal(post.body.stream, false);
      assert.equal(post.body.output_format, "hex");
      assert.deepEqual(post.body.voice_setting, { voice_id: MINIMAX_SPEECH_VOICE });
      assert.deepEqual(post.body.audio_setting, { sample_rate: 32_000, bitrate: 128_000, format: "mp3", channel: 1 });

      const file = ctx.blobs.filePath(done.blob!.digest);
      assert.ok(existsSync(file), "解码字节可由回执中的摘要读取");
      assert.equal(existsSync(path.join(ctx.workRoot, input.attemptId)), false);
      const facts = await probeAudioFile(file);
      assert.equal(facts.channels, 1);
      assert.equal(facts.sampleRate, 32_000);
      const receipt = attemptOutput(ctx.db, input.attemptId)!;
      assert.ok(receipt.blob_id && receipt.digest);
      assert.equal(billingOf(ctx.db, input.attemptId), null, "计费字符只进消息，不落 settled 账单");

      // 恢复与停止同路：只读本地收据，不再次提交。
      const again = await ctx.port.cancel(query);
      assert.equal(again.state, "succeeded");
      assert.equal(again.observationId, done.observationId);
      assert.equal(stub.state.posts.length, 1);
    });
  });

  it("base_resp 明确拒绝是 failed；HTTP 4xx/5xx 分清；规格不符落非合规收据", async t => {
    await withSpeechAssets(async (mp3, wrong) => {
      const stub = await startSpeechStub(mp3, wrong);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      stub.state.mode = "baseResp";
      const refused = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding, "attempt-baseresp");
      const refusedObservation = await ctx.port.submit(refused.input, issueSubmitPermit("attempt-baseresp", 1));
      assert.equal(refusedObservation.state, "failed");
      // HTTP 200 + base_resp 业务拒绝：业务码与说明一并带给使用者。
      assert.equal(refusedObservation.message, "供应商明确拒绝配音请求（base_resp 1004：text too long）。");
      assert.deepEqual(refusedObservation.billing, zeroCost(refusedObservation));

      stub.state.mode = "status400";
      const rejected = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding, "attempt-400");
      const rejectedObservation = await ctx.port.submit(rejected.input, issueSubmitPermit("attempt-400", 1));
      assert.equal(rejectedObservation.state, "failed");
      // 供应商回显的 Authorization 不进观测：只留业务码，Bearer 串与本次 Key 都隐去。
      assert.equal(rejectedObservation.message, "供应商明确拒绝配音请求：HTTP 400（base_resp 1004：invalid Authorization: [已隐去凭据] [已隐去凭据]）");
      assert.deepEqual(rejectedObservation.billing, zeroCost(rejectedObservation));

      stub.state.mode = "status503";
      const unknown = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding, "attempt-503");
      const unknownObservation = await ctx.port.submit(unknown.input, issueSubmitPermit("attempt-503", 1));
      assert.equal(unknownObservation.state, "unknown");
      assert.match(unknownObservation.message ?? "", /^配音请求结果未核实（HTTP 503（base_resp 1004：invalid Authorization: \[已隐去凭据\] \[已隐去凭据\]））；/);
      assert.equal(unknownObservation.billing, null);
      const afterUnknown = await ctx.port.query(unknown.query);
      assert.equal(afterUnknown.state, "unknown");
      assert.match(afterUnknown.message ?? "", /没有可查询的任务身份/);
      assert.equal(stub.state.posts.length, 3, "未知不自动重发");

      stub.state.mode = "silent";
      const silent = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding, "attempt-silent");
      const silentObservation = await ctx.port.submit(silent.input, issueSubmitPermit("attempt-silent", 1));
      assert.equal(silentObservation.state, "failed");
      assert.match(silentObservation.message ?? "", /供应商未返回任何音频/);
      assert.equal(silentObservation.billing, null, "HTTP 200 且业务码为 0：请求已被受理，费用待核");

      stub.state.mode = "wrongRate";
      const nonCompliant = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding, "attempt-wrongrate");
      const bad = await ctx.port.submit(nonCompliant.input, issueSubmitPermit("attempt-wrongrate", 1));
      assert.equal(bad.state, "failed");
      assert.match(bad.message ?? "", /采样率 44100Hz 与冻结规格 32000Hz 不符/);
      assert.equal(bad.billing, null, "已产出但规格不符：费用待核");
      assert.equal(attemptOutput(ctx.db, "attempt-wrongrate")!.exit_kind, "failed");
      assert.ok(!existsSync(path.join(ctx.workRoot, "attempt-wrongrate", "speech.mp3")), "不合规音频不保留成品文件");
      for (const mode of ["invalidSuffix", "oddHex"] as const) {
        stub.state.mode = mode;
        const invalid = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding, `attempt-${mode}`);
        const result = await ctx.port.submit(invalid.input, issueSubmitPermit(invalid.input.attemptId, 1));
        assert.equal(result.state, "failed", "F11：完整合法 hex 才能解码，不能静默截断");
        assert.match(result.message ?? "", /完整合法的 hex/);
      }
    });
  });

  it("F05：暂不可 probe 时保留完整文件，恢复工具后同一文件成功且请求仅一次", async t => {
    await withSpeechAssets(async (mp3, wrong) => {
      const stub = await startSpeechStub(mp3, wrong);
      t.after(() => closeServer(stub.server));
      const ctx = await openPort(t, stub.baseUrl);
      const { input, query } = seedProviderAttempt(ctx.db, speechOperation(ctx.binding, TEXT), ctx.binding);
      const originalPath = process.env.PATH;
      let first;
      try {
        process.env.PATH = "/intentionally-no-media-probe";
        first = await ctx.port.submit(input, issueSubmitPermit(input.attemptId, 1));
      } finally { process.env.PATH = originalPath; }
      assert.equal(first.state, "unknown");
      assert.ok(existsSync(path.join(ctx.workRoot, input.attemptId, "speech.mp3")));
      assert.equal(attemptOutput(ctx.db, input.attemptId)?.blob_id ?? null, null, "完整接收不代表已验证发布");
      assert.equal((await ctx.port.query(query)).state, "succeeded");
      assert.equal(stub.state.posts.length, 1);
    });
  });

  it("F02：停止信号贯通在途 HTTP 和响应体；发送前零请求，发送后保留 unknown", async t => {
    const ctx = await openFixture(t, "vf-g1-speech-abort-");
    const profile = minimaxSpeechProfile("speech-2.8-turbo", "https://api.minimax.cn")!;
    const binding = minimaxSpeechBinding(profile, "conn-g1-abort");
    let requests = 0;
    for (const phase of ["request", "body"] as const) {
      const seeded = seedProviderAttempt(ctx.db, speechOperation(binding, TEXT), binding, `attempt-${phase}`);
      let started!: () => void;
      const ready = new Promise<void>(resolve => { started = resolve; });
      let requestSignal: AbortSignal;
      const port = new MiniMaxSpeechPort(ctx.db, ctx.blobs, staticClock, { workRoot: ctx.workRoot, resolve: () => ({ profile, apiKey: "fake-abort-key" }),
        fetchImpl: (async (_url, init) => {
          requests++;
          requestSignal = init!.signal as AbortSignal;
          if (phase === "request") {
            started();
            return new Promise<Response>((_resolve, reject) => requestSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
          }
          return new Response(new ReadableStream({ start(controller) {
            started();
            requestSignal.addEventListener("abort", () => controller.error(new Error("aborted body")), { once: true });
          } }));
        }) as typeof fetch });
      const controller = new AbortController();
      const pending = port.submit(seeded.input, issueSubmitPermit(seeded.input.attemptId, 1), controller.signal);
      await ready;
      controller.abort();
      assert.equal((await pending).state, "unknown", "已发送只中止本地等待，不伪造远端取消");
      assert.equal(requestSignal!.aborted, true);
      assert.equal((await port.query(seeded.query)).state, "unknown");
      const before = seedProviderAttempt(ctx.db, speechOperation(binding, TEXT), binding, `attempt-before-${phase}`);
      assert.equal((await port.submit(before.input, issueSubmitPermit(before.input.attemptId, 1), AbortSignal.abort())).state, "cancelled");
    }
    assert.equal(requests, 2, "每个已发送场景仅一次请求；发送前取消和query不外呼");
  });
});

it("F03：MiniMax/Wan 的下载与完整文件恢复均拒绝 1:1 冒充冻结 16:9", async t => {
  const fixture = await openFixture(t, "vf-g2-aspect-");
  const squareFile = path.join(fixture.workRoot, "square.mp4");
  mkdirSync(fixture.workRoot, { recursive: true });
  await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=640x640:r=24:d=6",
    "-f", "lavfi", "-i", "sine=frequency=220:duration=6", "-c:v", "libx264", "-c:a", "aac", squareFile]);
  const square = readFileSync(squareFile);
  for (const provider of ["minimax", "wan"] as const) {
    const stub = provider === "minimax" ? await startMiniMaxStub(square, square) : await startWanStub(square, square);
    t.after(() => closeServer(stub.server));
    const profile = provider === "minimax"
      ? { ...minimaxVideoProfile("MiniMax-H3", "https://api.minimax.cn")!, baseUrl: stub.baseUrl }
      : { ...wanVideoProfile("wan3.0-video", "https://ws.cn-beijing.maas.aliyuncs.com")!, baseUrl: stub.baseUrl };
    const binding = provider === "minimax" ? minimaxVideoBinding(profile as MiniMaxVideoProfile, "conn-aspect-mm")
      : wanVideoBinding(profile as WanVideoProfile, "conn-aspect-wan");
    const port = provider === "minimax"
      ? new MiniMaxVideoPort(fixture.db, fixture.blobs, staticClock, { workRoot: fixture.workRoot, resolve: () => ({ profile: profile as MiniMaxVideoProfile, apiKey: "fake-aspect" }) })
      : new WanVideoPort(fixture.db, fixture.blobs, staticClock, { workRoot: fixture.workRoot, resolve: () => ({ profile: profile as WanVideoProfile, apiKey: "fake-aspect" }) });
    for (const mode of ["download", "recovery"] as const) {
      const seeded = seedProviderAttempt(fixture.db, videoOperation(binding, { durationSeconds: 6, resolution: provider === "minimax" ? "768P" : "720P", audioMode: "native" }, "冻结横屏"), binding, `attempt-aspect-${provider}-${mode}`);
      if (mode === "recovery") {
        const directory = path.join(fixture.workRoot, seeded.input.attemptId);
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, "download.mp4"), square);
      } else {
        await port.submit(seeded.input, issueSubmitPermit(seeded.input.attemptId, 1));
        if (provider === "minimax") (stub.state as MiniMaxStubState).taskStatus = "succeeded";
        else (stub.state as WanStubState).taskStatus = "SUCCEEDED";
      }
      const bad = await port.query(seeded.query);
      assert.equal(bad.state, "failed");
      assert.match(bad.message ?? "", /640x640.*16:9/);
      assert.equal(attemptOutput(fixture.db, seeded.input.attemptId)?.blob_id ?? null, null);
      assert.equal((await port.query(seeded.query)).observationId, bad.observationId, "失败收据稳定，无重复下载");
    }
    assert.equal(stub.state.posts.length, 1, "本地完整文件恢复无 create");
    assert.equal(stub.state.downloads, 1);
  }
});

it("F09：有效 A 受理后先切 B 再首次 submit，三条新通道仍按 A 冻结版本执行/查询/停止", async t => {
  await withSpeechAssets(async (mp3, wrong) => {
    for (const channel of ["minimax-speech", "minimax-video", "wan-video"] as const) {
      const directory = await mkdtemp(path.join(tmpdir(), `vf-g3-frozen-${channel}-`));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const speech = channel === "minimax-speech", wan = channel === "wan-video";
      const protocol = wan ? "wan" as const : "minimax" as const;
      const kind = speech ? "speech" as const : "video" as const;
      const modelA = speech ? "speech-2.8-turbo" : wan ? "wan3.0-video" : "MiniMax-H3";
      const modelB = speech ? "speech-2.8-hd" : wan ? "wan3.0-video-prime" : "MiniMax-H3-Max";
      const baseA = wan ? "https://ws-frozen-a.cn-beijing.maas.aliyuncs.com" : "https://api.minimax.cn";
      const baseB = wan ? "https://ws-frozen-b.cn-beijing.maas.aliyuncs.com" : "https://api.minimax.io";
      const stub = speech ? await startSpeechStub(mp3, wrong) : wan ? await startWanStub(Buffer.alloc(0), Buffer.alloc(0)) : await startMiniMaxStub(Buffer.alloc(0), Buffer.alloc(0));
      t.after(() => closeServer(stub.server));
      const wire: { url: string; key: string | null; method: string }[] = [];
      const routedFetch: typeof fetch = async (input, init) => {
        const original = new URL(String(input));
        wire.push({ url: original.href, key: new Headers(init?.headers).get("authorization"), method: init?.method ?? "GET" });
        return fetch(new URL(original.pathname, stub.baseUrl), init);
      };
      const runtime = await createAgentRuntime({ dataDir: directory, skillsRoot: defaultSkillsRoot, providerConnections: true,
        host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
        models: [{ binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "fixture", configurationRevisionId: "frozen-test" }, name: "Faux", kind: "text", features: [], availability: "configured", verificationNote: "协议测试", isDefault: true }],
        defaultModelId: FAUX_TEXT_MODEL, clock: staticClock,
        text: { factory: db => { initializeTextModelSettings(db, staticClock); return { models: () => [], defaultBinding: () => null, resolve: () => null }; } },
        media: { autoStart: false, factory: (db, blobs) => {
          const workRoot = path.join(directory, "work");
          const port = speech ? new MiniMaxSpeechPort(db, blobs, staticClock, { workRoot, fetchImpl: routedFetch, resolve: binding => resolveMinimaxSpeechBinding(db, binding) })
            : wan ? new WanVideoPort(db, blobs, staticClock, { workRoot, fetchImpl: routedFetch, resolve: binding => resolveWanVideoBinding(db, binding) })
            : new MiniMaxVideoPort(db, blobs, staticClock, { workRoot, fetchImpl: routedFetch, resolve: binding => resolveMinimaxVideoBinding(db, binding) });
          return { port: new RealMediaGateway(new LocalRenderPort(db, blobs, staticClock, { workRoot }), { resolveProviderPort: binding => {
            const resolved = speech ? resolveMinimaxSpeechBinding(db, binding) : wan ? resolveWanVideoBinding(db, binding) : resolveMinimaxVideoBinding(db, binding);
            return resolved ? port : null;
          }, clock: staticClock }), catalog: () => additionalMediaCatalog(db, true), models: () => [] };
        } },
      });
      t.after(() => runtime.close());
      const db = runtime.database;
      let sequence = 0;
      const save = (modelId: string, baseUrl: string, apiKey: string) => saveProviderConnection(db, staticClock, "local-owner", {
        commandId: `frozen-${channel}-${++sequence}`, expectedRevision: readProviderConnections(db).revision,
        connection: { id: `conn-${channel}`, name: channel, protocol, baseUrl, apiKey, enabled: true, credentialConfigured: true,
          models: [{ id: `model-${channel}`, kind, name: modelId, modelId, features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true }] },
      });
      save(modelA, baseA, "fake-frozen-key-A");
      const bindingA = JSON.parse(readAdditionalMediaCurrent(db, channel)!.version.binding_json) as ModelBinding;
      const conversation = runtime.service.createConversation("local-owner", { commandId: "create-frozen", title: channel }).conversation;
      const spec: ProductionIntent = { workId: null, title: channel, inputSources: [], reviewInputs: [], purpose: "production", scope: `${channel}冻结路由整片`,
        operations: [speech
          ? { operationId: "media", outputSlot: "media", kind: "speech", model: bindingA, inputs: [{ kind: "text", text: "冻结 A 的旁白。" }], maxCreateAttempts: 1, parameters: { voiceId: MINIMAX_SPEECH_VOICE, format: "mp3" } }
          : { operationId: "media", outputSlot: "media", kind: "video", model: bindingA, inputs: [{ kind: "text", text: "冻结 A 的黄昏山谷。" }], maxCreateAttempts: 1,
            parameters: { durationSeconds: 6, resolution: wan ? "720P" : "768P", aspectRatio: "16:9", audioMode: "native" } }],
        finalOutput: { operationId: "media", outputSlot: "media" }, maxSpend: { currency: "CNY", amountMinor: 5000 } };
      const work = seedConfirmedWork(db, staticClock(), { ownerId: "local-owner", conversationId: conversation.id }, channel);
      spec.workId = work.workId; spec.reviewInputs = [work.reviewInput];
      // 语音通道最终输出非视频不带目标；视频通道按 F02 声明交付目标。
      if (!speech) spec.outputTarget = finalVideoTarget();
      const prepared = await runtime.service.prepareProposal("local-owner", conversation.id, { commandId: "prepare-A", spec });
      const admitted = runtime.service.acceptProposal("local-owner", prepared.proposal.id, { commandId: "accept-A", proposalDigest: prepared.proposal.digest });
      assert.equal(wire.length, 0, "受理不等于已submit");
      save(modelB, baseB, "fake-frozen-key-B");
      await runtime.worker!.pollOnce();
      const afterSubmit = runtime.service.getRun("local-owner", admitted.run.id);
      if (!speech) {
        runtime.service.cancelRun("local-owner", admitted.run.id, { commandId: "stop-A", expectedRevision: afterSubmit.revision });
        if (wan) (stub.state as WanStubState).taskStatus = "PENDING";
        await runtime.worker!.pollOnce();
      } else {
        assert.equal(afterSubmit.state, "succeeded");
        await runtime.worker!.pollOnce();
      }
      assert.ok(wire.length > 0);
      assert.ok(wire.every(request => request.url.startsWith(baseA + "/") && request.key === "Bearer fake-frozen-key-A"), "首次submit以及后续query/cancel均使用有效A，未借当前B");
      const posts = stub.state.posts as { body: any }[];
      assert.equal(posts.length, 1);
      assert.equal(posts[0]!.body.model, modelA);
      if (speech) assert.equal(wire.length, 1, "配音停止/query只有本地事实，不增加请求");
      else if (wan) assert.equal((stub.state as WanStubState).cancels, 1);
      else assert.equal((stub.state as MiniMaxStubState).deletes, 0);
      const bindingB = JSON.parse(readAdditionalMediaCurrent(db, channel)!.version.binding_json) as ModelBinding;
      assert.equal(bindingB.modelId, modelB);
      assert.notEqual(bindingB.configurationRevisionId, bindingA.configurationRevisionId);
      const nextSpec = structuredClone(spec); nextSpec.operations[0]!.model = bindingB;
      const next = await runtime.service.prepareProposal("local-owner", conversation.id, { commandId: "prepare-B", spec: nextSpec });
      assert.equal(next.proposal.spec.operations[0]!.model?.configurationRevisionId, bindingB.configurationRevisionId, "新提案才使用B");
    }
  });
});

// —— 时长衔接（§11.3）：视频裁切上界按冻结 durationSeconds 计算 ——

describe("duration bound (M2 §11.3)", () => {
  it("10 秒视频取后半段的提案可用；8 秒同窗被拒，报价按实际秒数", async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "vf-m2-duration-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const narrationFile = path.join(directory, "narration.mp3");
    await makeMp3(narrationFile, 2);
    const narrationBuffer = readFileSync(narrationFile);
    const narrationMs = (await probeAudioFile(narrationFile)).durationMs;

    const runtime = await createAgentRuntime({
      dataDir: directory, skillsRoot: defaultSkillsRoot,
      host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
      models: [{ binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline-fixture", configurationRevisionId: "increment-a-offline" },
        name: "Faux 文本模型", kind: "text" as const, features: ["chat", "tools"], availability: "configured" as const,
        verificationNote: "离线 Faux 文本模型", isDefault: true }],
      defaultModelId: FAUX_TEXT_MODEL, clock: staticClock,
      media: { autoStart: false, factory: (db, blobs) => {
        if (!db.prepare("SELECT 1 FROM additional_media_settings WHERE channel_id='wan-video'").get()) {
          const profile = wanVideoProfile("wan3.0-video", "https://ws.cn-beijing.maas.aliyuncs.com")!;
          const binding = wanVideoBinding(profile, newAgentId("conn-wan"));
          insertAdditionalMediaVersion(db, staticClock(), "wan-video", binding, profile, "wan-prepare-key");
          db.prepare("INSERT INTO additional_media_settings(channel_id,revision,display_name,current_configuration_revision_id,updated_at) VALUES('wan-video',0,?,?,?)")
            .run(`万相视频（${profile.modelId}）`, binding.configurationRevisionId, staticClock());
        }
        return {
          port: new LocalRenderPort(db, blobs, staticClock, { workRoot: path.join(directory, "media-work") }),
          catalog: () => ({ "render:timed_narrated_concat": timedNarratedRenderCatalogEntry(), ...additionalMediaCatalog(db, true) }),
          models: () => [],
        };
      } },
    });
    t.after(() => runtime.close());
    const db = runtime.database;
    const conversation = runtime.service.createConversation("local-owner", { commandId: "m2-dur-1", title: "时长衔接" }).conversation;
    const wanBinding = JSON.parse(readAdditionalMediaCurrent(db, "wan-video")!.version.binding_json) as ModelBinding;

    // 旁白修订：真实 2s MP3，落在 5s 后半段画面内。
    const blob = runtime.production!.blobs.persist("local-owner", conversation.id, narrationBuffer, "audio/mpeg", narrationMs);
    const content = { format: "media" as const, blobId: blob.id, mimeType: "audio/mpeg", durationMs: narrationMs };
    const artifactId = newAgentId("art"), revisionId = newAgentId("rev"), now = staticClock();
    const seq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM artifacts WHERE conversation_id=?").get(conversation.id) as { n: number }).n;
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?,?)")
      .run(artifactId, conversation.id, "local-owner", "旁白", "audio", revisionId, seq, now, now);
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,content_json,created_at) VALUES(?,?,1,?,?,?)")
      .run(revisionId, artifactId, digestOf(content), canonicalJson(content), now);

    const scope = { ownerId: "local-owner", conversationId: conversation.id };
    const intent = (durationSeconds: number): ProductionIntent => ({
      workId: null, title: "十秒镜头取后半段", purpose: "production", scope: "十秒镜头取后半段整片", reviewInputs: [],
      inputSources: [{ kind: "artifact_revision" as const, artifactId, revisionId, digest: digestOf(content) }],
      operations: [
        { operationId: "shot", outputSlot: "shot", kind: "video" as const, model: wanBinding,
          inputs: [{ kind: "text" as const, text: "山路全景，缓慢推进。" }], maxCreateAttempts: 1 as const,
          parameters: { durationSeconds, aspectRatio: "16:9" as const, resolution: "720P", audioMode: "native" as const } },
        { operationId: "render", outputSlot: "final", kind: "render" as const, model: null,
          inputs: [{ kind: "operation_output" as const, producerOperationId: "shot", outputSlot: "shot" },
            { kind: "artifact_revision" as const, artifactId, revisionId, digest: digestOf(content) }],
          maxCreateAttempts: 1 as const,
          parameters: { assembly: "timed_narrated_concat" as const, format: "mp4" as const, width: 1280, height: 720, fps: 24,
            segments: [{ kind: "video" as const, inputSlot: 0, startMs: 5_000, durationMs: 5_000 }], narrationInputSlot: 1 } },
      ],
      finalOutput: { operationId: "render", outputSlot: "final" },
      maxSpend: { currency: "CNY" as const, amountMinor: 600 },
    });

    const work = seedConfirmedWork(db, staticClock(), scope, "十秒镜头");
    const acceptedSpec = intent(10);
    acceptedSpec.workId = work.workId; acceptedSpec.reviewInputs = [work.reviewInput]; acceptedSpec.outputTarget = finalVideoTarget();
    const prepared = await runtime.service.prepareProposal("local-owner", conversation.id, { commandId: "m2-dur-2", spec: acceptedSpec });
    const videoOp = prepared.proposal.spec.operations[0] as { quotePerAttempt: { amountMinor: number } };
    assert.equal(videoOp.quotePerAttempt.amountMinor, 600, "报价按 10 秒 × ¥0.60/秒");

    // 对照组：同一后半段窗口对 8 秒视频超出冻结时长，prepare 在付费前拒绝。
    const rejectedSpec = intent(8);
    rejectedSpec.workId = work.workId; rejectedSpec.reviewInputs = [work.reviewInput];
    await assert.rejects(
      runtime.service.prepareProposal("local-owner", conversation.id, { commandId: "m2-dur-3", spec: rejectedSpec }),
      (error: { code?: string; message?: string }) => error.code === "INVALID_INPUT" && /超出该视频可用时长 8\.0s/.test(error.message ?? ""));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n, 0, "拒绝不产生运行");
  });
});

it("CAP-02 三种真实端口的首帧、首尾帧和角色参考图：本地 HTTP 逐字节核对，查询并交付成片", async (t) => {
  const { ArkMediaPort } = await import("../src/server/agent/ark-media.js");
  const { DEFAULT_ARK_VIDEO_PROFILE, mediaBinding } = await import("../src/server/agent/media-config.js");
  const { readFile } = await import("node:fs/promises");
  const dir = await mkdtemp(path.join(tmpdir(), "frame-i2v-wire-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const png = path.join(dir, "frame.png");
  await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720", "-frames:v", "1", png]);
  const original = await readFile(png);
  await withVideoAssets(async (native, silent) => {
    const bodyLog: {
      model: string;
      ratio?: string;
      content?: { type: string; text?: string; role?: string; image_url?: { url: string } }[];
      input?: { prompt: string; media: { type: string; url: string }[] };
      parameters?: { ratio?: string };
    }[] = [];
    let base = "";
    const server = http.createServer(async (req, res) => {
      const send = (value: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        bodyLog.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (req.url === "/contents/generations/tasks") return send({ id: "task" });
        if (req.url === "/v2/video_generation") return send({ task_id: "task" });
        if (req.url === "/api/v1/services/aigc/video-generation/video-synthesis")
          return send({ output: { task_id: "task" } });
      }
      if (req.url === "/contents/generations/tasks/task")
        return send({ id: "task", status: "succeeded", content: { video_url: base + "/silent.mp4" } });
      if (req.url === "/v2/query/video_generation/task")
        return send({ task: { status: "succeeded", content: { url: base + "/native.mp4" } } });
      if (req.url === "/api/v1/tasks/task")
        return send({ output: { task_status: "SUCCEEDED", video_url: base + "/silent.mp4" } });
      if (req.url === "/silent.mp4" || req.url === "/native.mp4") {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.end(req.url === "/silent.mp4" ? silent : native);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const model of ["doubao-seedance-2-5-260628", "MiniMax-H3", "wan3.0-video"]) {
        for (const mode of ["first", "pair", "references"]) {
          const { db, blobs, workRoot } = await openFixture(t, "frame-image-port-");
          let binding: ModelBinding, port: import("../src/shared/agent/ports.js").MediaExecutionPort;
          if (model === "MiniMax-H3") {
            const profile = { ...minimaxVideoProfile(model, "https://api.minimax.cn")!, baseUrl: base };
            binding = minimaxVideoBinding(profile, "test-i2v");
            port = new MiniMaxVideoPort(db, blobs, staticClock, {
              resolve: resolverFor(profile, "fixture-key").resolve,
              workRoot,
            });
          } else if (model === "wan3.0-video") {
            const profile = { ...wanVideoProfile(model, "https://ws.cn-beijing.maas.aliyuncs.com")!, baseUrl: base };
            binding = wanVideoBinding(profile, "test-i2v");
            port = new WanVideoPort(db, blobs, staticClock, {
              resolve: resolverFor(profile, "fixture-key").resolve,
              workRoot,
            });
          } else {
            const profile = { ...DEFAULT_ARK_VIDEO_PROFILE, baseUrl: base };
            binding = mediaBinding(profile, "test-i2v");
            port = new ArkMediaPort(db, blobs, staticClock, {
              resolve: resolverFor(profile, "fixture-key").resolve,
              workRoot,
            });
          }
          const op = videoOperation(
            binding,
            {
              durationSeconds: 6,
              resolution: model === "MiniMax-H3" ? "768P" : model === "wan3.0-video" ? "720P" : "720p",
              audioMode: model === "MiniMax-H3" ? "native" : "none",
            },
            "冻结的镜头提示",
          );
          assert.ok(op.kind === "video");
          const imageRef = { kind: "blob" as const, blobId: "frame-input", digest: "1".repeat(64) };
          const two = mode !== "first";
          op.inputs = two
            ? [imageRef, { kind: "text", text: "冻结的镜头提示" }, imageRef]
            : [imageRef, { kind: "text", text: "冻结的镜头提示" }];
          op.parameters = {
            ...op.parameters,
            ...(mode === "references"
              ? { referenceImageSlots: [0, 2] }
              : mode === "pair"
                ? { firstFrameSlot: 0, lastFrameSlot: 2 }
                : { firstFrameSlot: 0 }),
          };
          if (mode === "first")
            op.inputs[0] = { kind: "operation_output", producerOperationId: "board", outputSlot: "image" };
          const { input, query } = seedProviderAttempt(db, op, binding);
          const blob = await blobs.persistFromFileAsync("owner", "conversation", png, "image/png", null);
          input.operation.inputs = input.operation.inputs.map((ref) =>
            ref.kind === "blob" ? { kind: "blob", blobId: blob.id, digest: blob.digest } : ref,
          ) as typeof input.operation.inputs;
          input.resolvedInputs = (two ? [0, 2] : [0]).map((slot) => ({ slot, blobId: blob.id, digest: blob.digest }));
          const submitted = await port.submit(input, issueSubmitPermit(input.attemptId, 1));
          assert.equal(submitted.state, "running", submitted.message ?? "");
          const body = bodyLog.at(-1)!;
          assert.equal(body.model, model);
          const images = body.content
            ? body.content.filter((x) => x.type === "image_url").map((x) => ({ role: x.role, url: x.image_url!.url }))
            : body.input!.media.map((x) => ({ role: x.type, url: x.url }));
          assert.equal(body.content ? body.content[0]?.text : body.input!.prompt, "冻结的镜头提示");
          assert.deepEqual(
            images.map((x) => x.role),
            mode === "first"
              ? ["first_frame"]
              : mode === "pair"
                ? ["first_frame", "last_frame"]
                : ["reference_image", "reference_image"],
          );
          for (const image of images) {
            assert.ok(image.url.startsWith("data:image/png;base64,"));
            assert.deepEqual(Buffer.from(image.url.split(",")[1]!, "base64"), original);
          }
          if (model === "MiniMax-H3" || model === "doubao-seedance-2-5-260628") assert.equal(body.ratio, mode === "references" ? "16:9" : "adaptive");
          const done = await port.query({ ...query, providerTaskId: "task" });
          assert.equal(done.state, "succeeded", done.message ?? "");
          assert.equal(done.blob?.mimeType, "video/mp4");
        }
      }
      assert.equal(bodyLog.length, 9);
      t.diagnostic(JSON.stringify({ providers: 3, submissions: 9, completed: 9, pngBytes: original.length }));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it("CAP-02 方舟首帧 adaptive 成片按比例与档位验收（1248x704 通过）；纯文生视频仍按标称像素逐位核对", async (t) => {
  const { ArkMediaPort } = await import("../src/server/agent/ark-media.js");
  const { DEFAULT_ARK_VIDEO_PROFILE, mediaBinding } = await import("../src/server/agent/media-config.js");
  const dir = await mkdtemp(path.join(tmpdir(), "frame-ark-adaptive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const still = async (size: string): Promise<string> => {
    const file = path.join(dir, `${size}.png`);
    await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=s=${size}`, "-frames:v", "1", file]);
    return file;
  };
  const wide = await still("1280x720"), square = await still("960x960");
  const clip = path.join(dir, "clip.mp4"), clips = new Map<string, Buffer>();
  for (const size of ["1248x704", "1280x720", "960x960", "854x480"]) {
    await makeClip(clip, 6, false, 6, size);
    clips.set(size, readFileSync(clip));
  }
  const ratios: string[] = [];
  let base = "", served = "";
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      ratios.push(JSON.parse(Buffer.concat(chunks).toString("utf8")).ratio);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: "task" }));
    }
    if (req.url === "/contents/generations/tasks/task") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: "task", status: "succeeded", content: { video_url: `${base}/${served}.mp4` } }));
    }
    const bytes = clips.get(req.url!.slice(1, -4));
    if (bytes) {
      res.writeHead(200, { "Content-Type": "video/mp4" });
      return res.end(bytes);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const cases: { name: string; aspectRatio: "16:9" | "1:1"; firstFrame?: string; clip: string; state: string; reason?: RegExp }[] = [
    { name: "宏块对齐的首帧成片", aspectRatio: "16:9", firstFrame: wide, clip: "1248x704", state: "succeeded" },
    { name: "标称像素的首帧成片", aspectRatio: "16:9", firstFrame: wide, clip: "1280x720", state: "succeeded" },
    { name: "方形首帧成片", aspectRatio: "1:1", firstFrame: square, clip: "960x960", state: "succeeded" },
    { name: "首帧成片画幅不符", aspectRatio: "16:9", firstFrame: wide, clip: "960x960", state: "failed", reason: /输出画幅 960x960 与冻结比例 16:9 不符/ },
    { name: "首帧成片降到 480p 档", aspectRatio: "16:9", firstFrame: wide, clip: "854x480", state: "failed", reason: /输出短边 480 像素，低于冻结 720p 档的下限 688。/ },
    { name: "纯文生视频不放宽像素", aspectRatio: "16:9", clip: "1248x704", state: "failed", reason: /输出画幅 1248x704 与冻结参数 1280x720 不符。/ },
  ];
  for (const [index, c] of cases.entries()) {
    const { db, blobs, workRoot } = await openFixture(t, "frame-ark-adaptive-port-");
    const profile = { ...DEFAULT_ARK_VIDEO_PROFILE, baseUrl: base };
    const binding = mediaBinding(profile, `adaptive-${index}`);
    const port = new ArkMediaPort(db, blobs, staticClock, { resolve: resolverFor(profile, "fixture-key").resolve, workRoot });
    const op = videoOperation(binding, { durationSeconds: 6, resolution: "720p", audioMode: "none" }, "冻结的镜头提示");
    assert.ok(op.kind === "video");
    op.parameters = { ...op.parameters, aspectRatio: c.aspectRatio, ...(c.firstFrame ? { firstFrameSlot: 0 } : {}) };
    if (c.firstFrame) op.inputs = [{ kind: "operation_output", producerOperationId: "board", outputSlot: "image" }, ...op.inputs];
    const { input, query } = seedProviderAttempt(db, op, binding);
    if (c.firstFrame) {
      const blob = await blobs.persistFromFileAsync("owner", "conversation", c.firstFrame, "image/png", null);
      input.resolvedInputs = [{ slot: 0, blobId: blob.id, digest: blob.digest }];
    }
    served = c.clip;
    const submitted = await port.submit(input, issueSubmitPermit(input.attemptId, 1));
    assert.equal(submitted.state, "running", `${c.name}：${submitted.message ?? ""}`);
    const done = await port.query({ ...query, providerTaskId: "task" });
    assert.equal(done.state, c.state, `${c.name}：${done.message ?? ""}`);
    if (c.reason) assert.match(done.message ?? "", c.reason);
    else assert.equal(done.blob?.mimeType, "video/mp4", c.name);
  }
  assert.deepEqual(ratios, ["adaptive", "adaptive", "adaptive", "adaptive", "adaptive", "16:9"]);
});

it("CAP-02 准备时核对上游产物类型、槽位、型号及请求大小", async () => {
  const { validateVideoImages } = await import("../src/server/agent/video-image-inputs.js");
  const { DEFAULT_ARK_VIDEO_PROFILE, mediaBinding } = await import("../src/server/agent/media-config.js");
  const model = mediaBinding(DEFAULT_ARK_VIDEO_PROFILE, "fixture");
  const op = videoOperation(model, { durationSeconds: 5, resolution: "720p", audioMode: "none" }, "镜头");
  assert.ok(op.kind === "video");
  op.inputs.push({ kind: "operation_output", producerOperationId: "board", outputSlot: "image" });
  op.parameters.firstFrameSlot = 1;
  assert.ok(
    validateVideoImages(model.modelId, op, [{ kind: "text" }, { kind: "operation_output", producerKind: "image", producerAspectRatio: "16:9" }]),
  );
  assert.throws(
    () =>
      validateVideoImages(model.modelId, op, [{ kind: "text" }, { kind: "operation_output", producerKind: "video" }]),
    { code: "INVALID_INPUT" },
  );
  assert.throws(() => validateVideoImages("text-only", op), { code: "CAPABILITY_UNAVAILABLE" });
  assert.throws(
    () => validateVideoImages(model.modelId, { ...op, parameters: { ...op.parameters, lastFrameSlot: 1 } }),
    { code: "INVALID_INPUT" },
  );
  const synthetic = { kind: "blob" as const, blobId: "existing", digest: "e".repeat(64) };
  op.inputs[1] = synthetic;
  op.inputs.push(synthetic);
  op.parameters.lastFrameSlot = 2;
  const fact = { kind: "blob" as const, blobId: "existing", mimeType: "image/png" };
  assert.throws(
    () =>
      validateVideoImages(model.modelId, op, [{ kind: "text" }, fact, fact], {
        trusted: new Map(),
        renderFileProbes: new Map([
          ["existing", { ok: true, kind: "image", width: 1280, height: 720, sizeBytes: 25_000_000 }],
        ]),
      }),
    { code: "CAPABILITY_UNAVAILABLE" },
  );
});

it("CAP-02 上游图片的画幅与视频冻结画幅不一致时，关键帧槽在准备阶段拒绝；角色参考图不受限", async () => {
  const { validateVideoImages } = await import("../src/server/agent/video-image-inputs.js");
  const { DEFAULT_ARK_VIDEO_PROFILE, mediaBinding } = await import("../src/server/agent/media-config.js");
  const seedance = mediaBinding(DEFAULT_ARK_VIDEO_PROFILE, "ratio").modelId;
  // 上游图片按 from 生成、视频冻结在 parameters 所列画幅：返回准备阶段的校验调用。
  const prepare = (modelId: string, parameters: Partial<Extract<OperationSpec, { kind: "video" }>["parameters"]>, from: "16:9" | "9:16" | "1:1") => () => {
    const op = videoOperation({ providerId: "fixture", modelId, connectionId: "ratio", configurationRevisionId: "frozen" }, { durationSeconds: 5, resolution: "720p", audioMode: "none" }, "镜头");
    assert.ok(op.kind === "video");
    op.inputs.push({ kind: "operation_output", producerOperationId: "board", outputSlot: "image" });
    op.parameters = { ...op.parameters, ...parameters };
    return validateVideoImages(modelId, op, [{ kind: "text" }, { kind: "operation_output", producerKind: "image", producerAspectRatio: from }]);
  };
  const refuses = (run: () => boolean, from: "16:9" | "9:16" | "1:1", aspectRatio: "16:9" | "9:16" | "1:1") =>
    assert.throws(run, { code: "CAPABILITY_UNAVAILABLE", message: `该型号按输入关键帧决定输出画幅：上游图片按 ${from} 生成，与视频冻结画幅 ${aspectRatio} 不一致。` });

  // 方舟首帧：上游 16:9 与视频 16:9 一致才放行；视频改竖屏后同一张图在付费前被拒。
  assert.ok(prepare(seedance, { firstFrameSlot: 1 }, "16:9")());
  refuses(prepare(seedance, { firstFrameSlot: 1 }, "9:16"), "9:16", "16:9");
  refuses(prepare(seedance, { aspectRatio: "9:16", firstFrameSlot: 1 }, "16:9"), "16:9", "9:16");
  // 角色参考图不决定输出画幅：竖屏参考图可以配横屏视频。
  assert.ok(prepare(seedance, { referenceImageSlots: [1] }, "9:16")());
  // MiniMax 首帧、尾帧同样决定画幅，参考图不受限。
  refuses(prepare("MiniMax-H3", { firstFrameSlot: 1 }, "9:16"), "9:16", "16:9");
  refuses(prepare("MiniMax-H3", { lastFrameSlot: 1 }, "1:1"), "1:1", "16:9");
  assert.ok(prepare("MiniMax-H3", { referenceImageSlots: [1] }, "9:16")());
  // 万相的关键帧不决定画幅，保持原规则。
  assert.ok(prepare("wan3.0-video", { firstFrameSlot: 1 }, "9:16")());
});

it("CAP-02 提案阶段拦截跨操作画幅不匹配：横屏生图作竖屏视频首帧在付费前被拒，不产生提案", async t => {
  const { initializeArkVideoSettings, readArkVideoCurrent, arkVideoCatalog } = await import("../src/server/agent/ark-video-settings.js");
  const render = { available: true, probeAvailable: true, aacAvailable: true, reason: "测试桩" };
  const directory = await mkdtemp(path.join(tmpdir(), "vf-first-frame-ratio-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = await createAgentRuntime({
    dataDir: directory, skillsRoot: defaultSkillsRoot, providerConnections: true,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{ binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "fixture", configurationRevisionId: "ratio-test" },
      name: "Faux", kind: "text", features: [], availability: "configured", verificationNote: "协议测试", isDefault: true }],
    defaultModelId: FAUX_TEXT_MODEL, clock: staticClock,
    text: { factory: db => { initializeTextModelSettings(db, staticClock); return { models: () => [], defaultBinding: () => null, resolve: () => null }; } },
    media: { autoStart: false, factory: (db, blobs) => {
      initializeArkVideoSettings(db, { clock: staticClock });
      return {
        port: new LocalRenderPort(db, blobs, staticClock, { workRoot: path.join(directory, "work") }),
        catalog: () => ({ ...arkVideoCatalog(readArkVideoCurrent(db), render), ...additionalMediaCatalog(db, true) }),
        models: () => [],
      };
    } },
  });
  t.after(() => runtime.close());
  const db = runtime.database;
  saveProviderConnection(db, staticClock, "local-owner", {
    commandId: "ark-ratio-connection", expectedRevision: readProviderConnections(db).revision,
    connection: { id: "conn-ark", name: "火山方舟", protocol: "ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiKey: "fixture-key",
      enabled: true, credentialConfigured: true, models: [
        { id: "model-seedance", kind: "video", name: "Seedance", modelId: "doubao-seedance-2-5-260628", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true },
        { id: "model-seedream", kind: "image", name: "Seedream", modelId: "doubao-seedream-5-0-flash-260915", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true },
      ] },
  });
  const catalog = { ...arkVideoCatalog(readArkVideoCurrent(db), render), ...additionalMediaCatalog(db, true) };
  const videoBinding = catalog["video:doubao-seedance-2-5-260628"]!.binding!, imageBinding = catalog["image:doubao-seedream-5-0-flash-260915"]!.binding!;
  const conversation = runtime.service.createConversation("local-owner", { commandId: "ark-ratio-conversation", title: "首帧图生视频" }).conversation;
  const work = seedConfirmedWork(db, staticClock(), { ownerId: "local-owner", conversationId: conversation.id }, "首帧图生视频");
  const intent = (aspectRatio: "16:9" | "9:16"): ProductionIntent => ({
    workId: work.workId, title: "首帧图生视频", inputSources: [], reviewInputs: [work.reviewInput], purpose: "production", scope: "首帧图生视频整片制作",
    operations: [
      { operationId: "board", outputSlot: "image", kind: "image", model: imageBinding, inputs: [{ kind: "text", text: "山谷的黄昏。" }], maxCreateAttempts: 1,
        parameters: { aspectRatio: "16:9", resolution: "2560x1440" } },
      { operationId: "shot", outputSlot: "video", kind: "video", model: videoBinding,
        inputs: [{ kind: "operation_output", producerOperationId: "board", outputSlot: "image" }, { kind: "text", text: "镜头缓缓推进。" }], maxCreateAttempts: 1,
        parameters: { durationSeconds: 5, aspectRatio, resolution: "720p", audioMode: "none", firstFrameSlot: 0 } },
    ],
    finalOutput: { operationId: "shot", outputSlot: "video" }, outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 5000 },
  });
  await assert.rejects(
    runtime.service.prepareProposal("local-owner", conversation.id, { commandId: "ark-ratio-vertical", spec: intent("9:16") }),
    { code: "CAPABILITY_UNAVAILABLE", message: "该型号按输入关键帧决定输出画幅：上游图片按 16:9 生成，与视频冻结画幅 9:16 不一致。" });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM proposals").get() as { n: number }).n, 0, "拒绝发生在生成上游图片之前");
  const prepared = await runtime.service.prepareProposal("local-owner", conversation.id, { commandId: "ark-ratio-matching", spec: intent("16:9") });
  assert.equal(prepared.proposal.spec.operations.length, 2, "画幅一致的两步制作照常报价");
});

it("CAP-02 Seedance 2.5 允许三十张参考图，MiniMax 与万相在各自上限拒绝", async () => {
  const {validateVideoImages} = await import("../src/server/agent/video-image-inputs.js");
  const {DEFAULT_ARK_VIDEO_PROFILE, mediaBinding} = await import("../src/server/agent/media-config.js");
  const model = mediaBinding(DEFAULT_ARK_VIDEO_PROFILE, "limits");
  const op = videoOperation(model, {durationSeconds:5,resolution:"720p",audioMode:"none"}, "按角色设定成片");
  assert.ok(op.kind === "video");
  const refs: [number, ...number[]] = [1, ...Array.from({length:29}, (_,i)=>i+2)];
  op.parameters.referenceImageSlots = refs;
  for (const slot of refs) op.inputs.push({kind:"operation_output",producerOperationId:"image-"+slot,outputSlot:"image"});
  assert.ok(validateVideoImages(model.modelId,op));
  assert.throws(()=>validateVideoImages("MiniMax-H3",op),{code:"CAPABILITY_UNAVAILABLE"});
  assert.throws(()=>validateVideoImages("wan3.0-video",op),{code:"CAPABILITY_UNAVAILABLE"});
  op.inputs.splice(2); op.parameters = {...op.parameters,aspectRatio:"9:16",firstFrameSlot:1};
  delete op.parameters.referenceImageSlots;
  const image={kind:"blob" as const,blobId:"horizontal",mimeType:"image/jpeg"};
  assert.throws(()=>validateVideoImages(model.modelId,op,[{kind:"text"},image],{trusted:new Map(),
    renderFileProbes:new Map([[image.blobId,{ok:true,kind:"image",width:1280,height:720,sizeBytes:11433}]])}),{code:"CAPABILITY_UNAVAILABLE"});
});
