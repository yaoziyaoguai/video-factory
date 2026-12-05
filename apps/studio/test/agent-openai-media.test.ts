import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { link, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { it } from "node:test";

import { probeAudioFile, probeImageFile } from "../src/server/agent/media-probe.js";
import { sweepAttemptFiles } from "../src/server/agent/media-port-support.js";
import { ImageGenerationPort } from "../src/server/agent/image-generation.js";
import { normalizeTranscript, OpenAISpeechPort, transcriptMismatch } from "../src/server/agent/openai-speech.js";
import { ArkMediaPort, RealMediaGateway } from "../src/server/agent/ark-media.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { imageBinding, openaiImageProfile, openaiSpeechBinding, openaiSpeechProfile } from "../src/server/agent/media-config.js";
import { additionalMediaCatalog, resolveImageBinding } from "../src/server/agent/additional-media-settings.js";
import { initializeProviderConnections, saveProviderConnection } from "../src/server/agent/provider-connections.js";
import { initializeTextModelSettings } from "../src/server/agent/text-model-settings.js";
import { resolveArkBinding } from "../src/server/agent/ark-video-settings.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { FakeRealtimeHub } from "./helpers/agent-openai-media.js";
import type { ExecutionInput, ExecutionObservation, ModelBinding, OperationSpec, RecoveryQuery } from "../src/shared/agent/generated/contracts.js";

// B1/B2 OpenAI 图片与配音端口的执行语义逐项验证：冻结 payload、三分终态（明确拒绝/failed/
// unknown/cancelled）、signal 语义、转写不符不发布 blob、无 task ID 的本地收据恢复、零自动重发。
// 图片走本地 HTTP 桩（成品是本地 ffmpeg 生成的真实 PNG/JPEG，经端口自身探测验收）；配音走
// FakeRealtimeHub 进程内对演（PCM 经端口自身真实 FFmpeg 转 MP3 再探测）。全程不触真实外网。
// 费用：请求确定未送达或被同步拒绝的观测带 0 元权威账单（当场结清）；已受理后失败的账单保持 null（待对账）。

const runCommand = promisify(execFile);
const staticClock = () => "2026-10-31T00:00:00.000Z";
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const zeroCost = (observation: ExecutionObservation) => ({
  kind: "authoritative", billingFactId: `zero-${observation.attemptId}`, sourceRevision: "1",
  netAmount: { currency: "CNY", amountMinor: 0 }, final: true, evidenceId: observation.observationId,
});

const IMAGE_MODEL = "gpt-image-2.5-flare";
const SPEECH_MODEL = "gpt-realtime-2.1-mini";
const IMAGE_PROMPT = "雪山下笔直的公路";
const SPEECH_TEXT = "欢迎收看本期节目。";

async function makeFrame(name: string, args: string[]): Promise<Buffer> {
  const directory = await mkdtemp(path.join(tmpdir(), "openai-media-art-"));
  try {
    const file = path.join(directory, name);
    await runCommand("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x2b6cb0:s=1536x864", "-frames:v", "1", ...args, file]);
    return readFileSync(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface ImageStub {
  server: http.Server;
  baseUrl: string;
  posts: { url: string; auth: string | undefined; body: any }[];
}

type ImageStubMode = "ok" | "okSmall" | "okJpeg" | "multi" | "badB64" | "status400" | "status500" | "reportedError" | "hang";

async function startImageStub(mode: ImageStubMode, goodPng: Buffer, smallPng: Buffer, jpeg: Buffer): Promise<ImageStub> {
  const posts: ImageStub["posts"] = [];
  const server = http.createServer((request, response) => {
    const entry = { url: request.url ?? "", auth: request.headers.authorization, body: null as unknown };
    posts.push(entry);
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      entry.body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const imageOf = (bytes: Buffer) => ({ b64_json: bytes.toString("base64") });
      if (mode === "hang") return; // 请求已受理但永不响应
      if (mode === "status400" || mode === "status500") {
        response.writeHead(mode === "status400" ? 400 : 500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "stub failure" } }));
        return;
      }
      if (mode === "reportedError") { response.end(JSON.stringify({ error: { code: "OutputVideoSensitiveContentDetected", message: "stub moderation" } })); return; }
      response.writeHead(200, { "content-type": "application/json" });
      if (mode === "multi") { response.end(JSON.stringify({ data: [imageOf(goodPng), imageOf(goodPng)] })); return; }
      if (mode === "badB64") { response.end(JSON.stringify({ data: [{ b64_json: "###not-base64###" }] })); return; }
      const bytes = mode === "okSmall" ? smallPng : mode === "okJpeg" ? jpeg : goodPng;
      response.end(JSON.stringify({ data: [imageOf(bytes)],usage:{input_tokens:14,output_tokens:312} }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1`, posts };
}

// 最小运行事实：会话/事项/快照/提案/运行/操作/尝试各一行，仅满足端口读写的外键与联查。
function seedProviderAttempt(db: AgentDatabase, operation: OperationSpec, binding: ModelBinding): { input: ExecutionInput; query: Extract<RecoveryQuery, { kind: "provider" }> } {
  const time = staticClock();
  db.transaction(() => {
    db.prepare("INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES('conversation','owner','端口级',1,'s1',?,?)").run(time, time);
    db.prepare("INSERT INTO works(id,owner_id,conversation_id) VALUES('work','owner','conversation')").run();
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('snapshot','{}','digest-snapshot',?)").run(time);
    db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at) VALUES('proposal','conversation','owner','digest-proposal','{}','ready','公开',?,1,?,?)").run(time, time, time);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,created_seq,created_at,updated_at) VALUES('run','owner','conversation','work','snapshot','proposal','端口级','running',1,?,?)").run(time, time);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES('run',?,?,'pending')").run(operation.operationId, JSON.stringify(operation));
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES('attempt','run',?,1,'request-1','submit_started','running',0)").run(operation.operationId);
  })();
  return {
    input: { runId: "run", snapshotId: "snapshot", operationId: operation.operationId, attemptId: "attempt", requestIdentity: "request-1", operation, resolvedInputs: [] },
    query: { runId: "run", operationId: operation.operationId, attemptId: "attempt", requestIdentity: "request-1", providerTaskId: null, accountBinding: binding, kind: "provider" },
  };
}

function imageOperation(binding: ModelBinding): Extract<OperationSpec, { kind: "image" }> {
  return {
    operationId: "op-image", outputSlot: "still", inputs: [{ kind: "text", text: IMAGE_PROMPT }],
    maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 13 }, priceKind: "estimate",
    kind: "image", model: binding, parameters: { aspectRatio: "16:9", resolution: "1536x864" },
  };
}

function speechOperation(binding: ModelBinding, text = SPEECH_TEXT): OperationSpec {
  return {
    operationId: "op-speech", outputSlot: "narration", inputs: [{ kind: "text", text }],
    maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 35 }, priceKind: "estimate",
    kind: "speech", model: binding, parameters: { voiceId: "marin", format: "mp3" },
  };
}

let privateStubDepth = 0;
let savedPrivateNetworkEnv: string | undefined;

async function imageCase(t: { after: (fn: () => Promise<void> | void) => void }, mode: ImageStubMode, art: { goodPng: Buffer; smallPng: Buffer; jpeg: Buffer },
  policy: "ok" | "drift" | "no-key" = "ok") {
  if (privateStubDepth === 0) savedPrivateNetworkEnv = process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
  privateStubDepth += 1;
  process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK = "1";
  t.after(() => {
    privateStubDepth -= 1;
    if (privateStubDepth === 0) {
      if (savedPrivateNetworkEnv === undefined) delete process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
      else process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK = savedPrivateNetworkEnv;
    }
  });
  const directory = await mkdtemp(path.join(tmpdir(), "openai-image-port-"));
  const stub = await startImageStub(mode, art.goodPng, art.smallPng, art.jpeg);
  t.after(async () => {
    stub.server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => stub.server.close(error => (error ? reject(error) : resolve())));
    await rm(directory, { recursive: true, force: true });
  });
  const db = openAgentDatabase(directory);
  t.after(() => { db.close(); });
  const blobs = new ProductionBlobs(db, directory, staticClock);
  const profile = openaiImageProfile(IMAGE_MODEL, stub.baseUrl);
  const binding = imageBinding(profile, "conn-image");
  const resolve: () => { profile: typeof profile; apiKey: string | null } | null
    = policy === "ok" ? () => ({ profile, apiKey: "sk-image" }) : policy === "drift" ? () => null : () => ({ profile, apiKey: null });
  const port = new ImageGenerationPort(db, blobs, staticClock, { resolve, workRoot: path.join(directory, "work") });
  const { input, query } = seedProviderAttempt(db, imageOperation(binding), binding);
  return { db, blobs, port, input, query, stub, directory, binding, profile };
}

type SpeechResolve = (binding: ModelBinding) => { profile: ReturnType<typeof openaiSpeechProfile>; apiKey: string | null } | null;

async function speechCase(t: { after: (fn: () => Promise<void> | void) => void }, hub: FakeRealtimeHub,
  options: { resolve?: SpeechResolve; sessionTimeoutMs?: number; ffmpegPath?: string; text?: string } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "openai-speech-port-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = openAgentDatabase(directory);
  t.after(() => { db.close(); });
  const blobs = new ProductionBlobs(db, directory, staticClock);
  const profile = openaiSpeechProfile(SPEECH_MODEL, "https://api.openai.com/v1");
  const binding = openaiSpeechBinding(profile, "conn-speech");
  const port = new OpenAISpeechPort(db, blobs, staticClock, {
    resolve: options.resolve ?? (() => ({ profile, apiKey: "sk-speech" })),
    workRoot: path.join(directory, "work"),
    transportFactory: hub.factory,
    ...(options.sessionTimeoutMs !== undefined ? { sessionTimeoutMs: options.sessionTimeoutMs } : {}),
    ...(options.ffmpegPath !== undefined ? { ffmpegPath: options.ffmpegPath } : {}),
  });
  const { input, query } = seedProviderAttempt(db, speechOperation(binding, options.text), binding);
  return { db, blobs, port, input, query, hub, directory, binding, profile };
}

const blobCount = (db: AgentDatabase): number => (db.prepare("SELECT COUNT(*) AS n FROM production_blobs").get() as { n: number }).n;

// —— 图片端口 ——

it("Seedream 从共用连接报价，用冻结的型号和规格生成单张 JPEG，切走后仍能回读", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-seedream-"));
  const db = openAgentDatabase(dir);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  initializeTextModelSettings(db, staticClock);
  initializeProviderConnections(db, []);
  const connection = { id: "test-ark", name: "方舟", protocol: "ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    apiKey: "test-key", enabled: true, credentialConfigured: true, models: [{ id: "flash", kind: "image", name: "Seedream Flash", modelId: "doubao-seedream-5-0-flash-260915",
      features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true }] };
  saveProviderConnection(db, staticClock, "owner", { commandId: "choose", expectedRevision: 0, connection });
  const key = "image:" + connection.models[0]!.modelId;
  const quote = additionalMediaCatalog(db, true)[key]!;
  assert.equal(quote.quoteMinor, 12);
  const binding = quote.binding!;
  saveProviderConnection(db, staticClock, "owner", { commandId: "remove", expectedRevision: 1, connection: { ...connection, models: [] } });
  assert.equal(additionalMediaCatalog(db, true)[key], undefined);
  const op = imageOperation(binding);
  op.parameters.resolution = "2560x1440";
  op.quotePerAttempt.amountMinor = quote.quoteMinor;
  const { input, query } = seedProviderAttempt(db, op, binding);
  const jpeg = await makeFrame("frame.jpg", ["-vf", "scale=2560:1440", "-q:v", "2"]);
  const blobs = new ProductionBlobs(db, dir, staticClock);
  const port = new ImageGenerationPort(db, blobs, staticClock, {
    resolve: model => resolveImageBinding(db, model), workRoot: dir,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), connection.baseUrl + "/images/generations");
      assert.deepEqual(JSON.parse(String(init!.body)), { model: binding.modelId, prompt: IMAGE_PROMPT, size: "2560x1440",
        response_format: "b64_json", output_format: "jpeg", watermark: true });
      return Response.json({ data: [{ b64_json: jpeg.toString("base64") }] });
    },
  });
  const result = await port.submit(input, issueSubmitPermit("attempt", 1));
  assert.equal(result.blob?.mimeType, "image/jpeg", result.message ?? "");
  assert.deepEqual((await port.query(query)).blob, result.blob);
});

it("image: 请求体冻结为单图 low PNG，成功解码验收并登记 blob", async t => {
  const goodPng = await makeFrame("good.png", []);
  const smallPng = await makeFrame("small.png", ["-vf", "scale=640:360"]);
  const jpeg = await makeFrame("frame.jpg", ["-q:v", "2"]);
  const { db, port, input, stub, directory } = await imageCase(t, "ok", { goodPng, smallPng, jpeg });

  const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

  assert.equal(observation.state, "succeeded");
  assert.equal(observation.billing, null);
  assert.equal(observation.blob?.mimeType, "image/png");
  assert.deepEqual(observation.usage,{inputTokens:14,outputTokens:312,width:1536,height:864});
  assert.equal(stub.posts.length, 1);
  const post = stub.posts[0]!;
  assert.equal(post.url, "/v1/images/generations");
  assert.equal(post.auth, "Bearer sk-image");
  // 冻结 payload：恰这六个键，无 response_format 等旧字段。
  assert.deepEqual(post.body, { model: IMAGE_MODEL, prompt: IMAGE_PROMPT, n: 1, size: "1536x864", quality: "low", output_format: "png" });
  const receipt = attemptOutput(db, "attempt");
  assert.equal(receipt?.blob_id, observation.blob?.id);
  assert.equal(receipt?.digest, observation.blob?.digest);
  assert.ok(observation.blob);
  assert.equal((await probeImageFile(path.join(directory, "blobs", observation.blob.digest))).width, 1536);
  assert.equal(existsSync(path.join(directory, "work", "attempt")), false);
  assert.ok(!existsSync(path.join(directory, "work", "attempt", "image.part")));
});

it("image: 4xx 是明确拒绝 → failed 收据，单次请求", async t => {
  const art = { goodPng: Buffer.alloc(0), smallPng: Buffer.alloc(0), jpeg: Buffer.alloc(0) };
  const { db, port, input, stub, directory } = await imageCase(t, "status400", art);

  const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

  assert.equal(observation.state, "failed");
  assert.equal(observation.message, "供应商明确拒绝创建图片：HTTP 400（stub failure）。");
  assert.equal(attemptOutput(db, "attempt")?.exit_kind, "failed");
  assert.equal(stub.posts.length, 1);
  assert.ok(!existsSync(path.join(directory, "work", "attempt")));
  // 4xx 同步拒绝：没有产出、费用确定为 0，当场结清。
  assert.deepEqual(observation.billing, zeroCost(observation));
});

it("image: 方舟 4xx 拒绝带出错误码与脱敏后的说明；未开通型号指向开通管理", async () => {
  const apiKey = "ark-synthetic-key-91ab";
  const connection = { id: "test-ark", name: "方舟", protocol: "ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    apiKey, enabled: true, credentialConfigured: true, models: [{ id: "flash", kind: "image", name: "Seedream Flash", modelId: "doubao-seedream-5-0-flash-260915",
      features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true }] };
  const refusal = "供应商明确拒绝创建图片：";
  const cases = [
    [404, { error: { code: "ModelNotOpen", message: `model not activated; Authorization: Bearer ${apiKey}` } }, `${refusal}当前账号尚未开通此图片型号，请在火山方舟的开通管理中核对。`],
    [404, { error: { code: "AccessDenied", message: `denied for ${apiKey}`, request_id: "req-1" } }, `${refusal}火山方舟未找到该型号或此连接无权调用（HTTP 404）（AccessDenied：denied for [已隐去凭据]），请核对型号与开通状态。`],
    [400, { error: { code: "InputTextSensitive", type: "SensitiveContentDetectedInputText", message: "提示词未通过内容安全审核，请调整后重试。" } }, `${refusal}HTTP 400（InputTextSensitive：提示词未通过内容安全审核，请调整后重试。）。`],
  ] as const;
  for (const [status, body, message] of cases) {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-seedream-refusal-"));
    const db = openAgentDatabase(dir);
    try {
      initializeTextModelSettings(db, staticClock);
      initializeProviderConnections(db, []);
      saveProviderConnection(db, staticClock, "owner", { commandId: "choose", expectedRevision: 0, connection });
      const binding = additionalMediaCatalog(db, true)["image:" + connection.models[0]!.modelId]!.binding!;
      const port = new ImageGenerationPort(db, new ProductionBlobs(db, dir, staticClock), staticClock, {
        resolve: model => resolveImageBinding(db, model), workRoot: dir,
        fetchImpl: async () => Response.json(body, { status }),
      });
      const { input } = seedProviderAttempt(db, imageOperation(binding), binding);

      const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

      assert.equal(observation.state, "failed", `HTTP ${status}`);
      assert.equal(observation.message, message);
      assert.deepEqual(observation.billing, zeroCost(observation));
      assert.ok(!JSON.stringify(db.prepare("SELECT detail FROM production_attempt_outputs").all()).includes(apiKey), "供应商回显的 Key 不进收据");
    } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
  }
});

it("image: HTTP 200 带 error（出图后被审核拦下）→ failed，费用待核而不是 0 元", async t => {
  const art = { goodPng: Buffer.alloc(0), smallPng: Buffer.alloc(0), jpeg: Buffer.alloc(0) };
  const { db, port, input, stub } = await imageCase(t, "reportedError", art);

  const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

  assert.equal(observation.state, "failed");
  assert.match(observation.message ?? "", /供应商返回明确错误/);
  assert.equal(observation.billing, null);
  assert.equal(attemptOutput(db, "attempt")?.exit_kind, "failed");
  assert.equal(stub.posts.length, 1);
});

it("image: 5xx 无法证明未受理 → unknown，不写收据、零重试", async t => {
  const art = { goodPng: Buffer.alloc(0), smallPng: Buffer.alloc(0), jpeg: Buffer.alloc(0) };
  const { db, port, input, stub } = await imageCase(t, "status500", art);

  const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

  assert.equal(observation.state, "unknown");
  assert.match(observation.message ?? "", /未核实/);
  assert.equal(observation.billing, null);
  assert.equal(attemptOutput(db, "attempt"), undefined);
  assert.equal(stub.posts.length, 1);
});

it("image: 请求发出后本地停止 → unknown；发出前停止 → cancelled 且零请求", async t => {
  const art = { goodPng: await makeFrame("good.png", []), smallPng: Buffer.alloc(0), jpeg: Buffer.alloc(0) };
  const hang = await imageCase(t, "hang", art);
  const controller = new AbortController();
  const pending = hang.port.submit(hang.input, issueSubmitPermit("attempt", 1), controller.signal);
  await sleep(50);
  controller.abort();
  const midStop = await pending;
  assert.equal(midStop.state, "unknown");
  assert.match(midStop.message ?? "", /请求已发出后本地停止/);
  assert.equal(midStop.billing, null);
  assert.equal(hang.stub.posts.length, 1);
  assert.equal(attemptOutput(hang.db, "attempt"), undefined);

  const early = await imageCase(t, "hang", art);
  const before = new AbortController();
  before.abort();
  const observation = await early.port.submit(early.input, issueSubmitPermit("attempt", 1), before.signal);
  assert.equal(observation.state, "cancelled");
  assert.match(observation.message ?? "", /停止请求发生在请求发出之前/);
  assert.deepEqual(observation.billing, zeroCost(observation));
  assert.equal(early.stub.posts.length, 0);
});

it("image: 多图、坏 base64、错画幅、非 PNG 都是确定 failed，不发布 blob", async t => {
  const goodPng = await makeFrame("good.png", []);
  const smallPng = await makeFrame("small.png", ["-vf", "scale=640:360"]);
  const jpeg = await makeFrame("frame.jpg", ["-q:v", "2"]);
    for (const [mode, pattern] of [
    ["multi", /返回 2 张图片，与单图合同不符/],
    ["badB64", /不是有效的 base64/],
    ["okSmall", /画幅 640x360 与冻结参数 1536x864 不符/],
    ["okJpeg", /输出不是 PNG 单图/],
  ] as const) {
    const seeded = await imageCase(t, mode, { goodPng, smallPng, jpeg });
    const observation = await seeded.port.submit(seeded.input, issueSubmitPermit("attempt", 1));
    assert.equal(observation.state, "failed", mode);
    assert.match(observation.message ?? "", pattern);
    // 完整响应已取得但产出不可用：费用仍未核实，不改写成 0 元。
    assert.equal(observation.billing, null, mode);
    assert.equal(attemptOutput(seeded.db, "attempt")?.exit_kind, "failed");
    assert.equal(blobCount(seeded.db), 0, mode);
  }
});

it("image: 绑定漂移与凭据未启用是提交前失败", async t => {
  const art = { goodPng: Buffer.alloc(0), smallPng: Buffer.alloc(0), jpeg: Buffer.alloc(0) };
  const drift = await imageCase(t, "ok", art, "drift");
  const driftObservation = await drift.port.submit(drift.input, issueSubmitPermit("attempt", 1));
  assert.equal(driftObservation.state, "failed");
  assert.match(driftObservation.message ?? "", /账号配置已变化/);
  assert.equal(drift.stub.posts.length, 0);
  assert.deepEqual(driftObservation.billing, zeroCost(driftObservation));

  const noKey = await imageCase(t, "ok", art, "no-key");
  const keyObservation = await noKey.port.submit(noKey.input, issueSubmitPermit("attempt", 1));
  assert.equal(keyObservation.state, "failed");
  assert.match(keyObservation.message ?? "", /图片凭据未启用/);
  assert.equal(noKey.stub.posts.length, 0);
  assert.deepEqual(keyObservation.billing, zeroCost(keyObservation));
});

it("image: 连接阶段失败（请求从未写出）是确定 failed；其余网络失败仍 unknown", async t => {
  const caseFor = async (code: string): Promise<{ port: ImageGenerationPort; input: ExecutionInput }> => {
    const directory = await mkdtemp(path.join(tmpdir(), "openai-image-connect-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const db = openAgentDatabase(directory);
    t.after(() => { db.close(); });
    const blobs = new ProductionBlobs(db, directory, staticClock);
    const profile = openaiImageProfile(IMAGE_MODEL, "https://api.openai.com/v1");
    const binding = imageBinding(profile, "conn-image");
    const port = new ImageGenerationPort(db, blobs, staticClock, {
      resolve: () => ({ profile, apiKey: "sk-image" }), workRoot: path.join(directory, "work"),
      fetchImpl: (() => {
        const error = new TypeError("fetch failed");
        (error as { cause?: unknown }).cause = Object.assign(new Error(`connect ${code} 1.2.3.4:443`), { code });
        return Promise.reject(error);
      }) as typeof fetch,
    });
    const { input } = seedProviderAttempt(db, imageOperation(binding), binding);
    return { port, input };
  };

  const refused = await caseFor("ECONNREFUSED");
  const refusedObservation = await refused.port.submit(refused.input, issueSubmitPermit("attempt", 1));
  assert.equal(refusedObservation.state, "failed");
  assert.match(refusedObservation.message ?? "", /图片创建请求未发出（ECONNREFUSED）；供应商未收到任何生成指令/);
  assert.deepEqual(refusedObservation.billing, zeroCost(refusedObservation));

  const reset = await caseFor("ECONNRESET"); // 不在可证明“未写出”的码集内：仍按未知处理
  const resetObservation = await reset.port.submit(reset.input, issueSubmitPermit("attempt", 1));
  assert.equal(resetObservation.state, "unknown");
  assert.match(resetObservation.message ?? "", /结果未核实/);
  assert.equal(resetObservation.billing, null);
});

it("image: query 复用成功收据；收据缺失但有完成文件时重验补发布且只发布一次", async t => {
  const goodPng = await makeFrame("good.png", []);
  const smallPng = Buffer.alloc(0);
  const jpeg = Buffer.alloc(0);
    const seeded = await imageCase(t, "ok", { goodPng, smallPng, jpeg });
  const submitted = await seeded.port.submit(seeded.input, issueSubmitPermit("attempt", 1));
  const afterSubmit = blobCount(seeded.db);

  // 收据仍在：query/cancel 都直接复用同一 blob，不产生新事实。
  const queried = await seeded.port.query(seeded.query);
  assert.equal(queried.state, "succeeded");
  assert.equal(queried.blob?.id, submitted.blob?.id);
  const cancelled = await seeded.port.cancel(seeded.query);
  assert.equal(cancelled.state, "succeeded");
  assert.equal(cancelled.observationId, queried.observationId);
  assert.equal(blobCount(seeded.db), afterSubmit);

  // 落盘与登记之间中断：删除收据，完成文件仍在 → 按冻结参数重验后补收据（同字节同 blob）。
  seeded.db.prepare("DELETE FROM production_attempt_outputs WHERE attempt_id='attempt'").run();
  assert.ok(submitted.blob);
  const interrupted = path.join(seeded.directory, "work", "attempt");
  await mkdir(interrupted);
  await link(seeded.blobs.filePath(submitted.blob.digest), path.join(interrupted, "image.png"));
  await sweepAttemptFiles(seeded.db, path.dirname(interrupted));
  assert.ok(existsSync(path.join(interrupted, "image.png")), "启动清扫须保留收据之前的完整成品");
  const recovered = await seeded.port.query(seeded.query);
  assert.equal(recovered.state, "succeeded");
  assert.equal(existsSync(interrupted), false);
  assert.equal(recovered.blob?.id, submitted.blob?.id);
  assert.equal(attemptOutput(seeded.db, "attempt")?.blob_id, submitted.blob?.id);
  assert.equal(blobCount(seeded.db), afterSubmit);
});

it("image: query 对失败收据复读终态，对部分文件与无证据稳定 unknown", async t => {
  const art = { goodPng: Buffer.alloc(0), smallPng: Buffer.alloc(0), jpeg: Buffer.alloc(0) };
  const rejected = await imageCase(t, "status400", art);
  await rejected.port.submit(rejected.input, issueSubmitPermit("attempt", 1));
  const failed = await rejected.port.query(rejected.query);
  assert.equal(failed.state, "failed");
  assert.match(failed.message ?? "", /HTTP 400/);

  const partial = await imageCase(t, "ok", art);
  mkdirSync(path.join(partial.directory, "work", "attempt"), { recursive: true });
  writeFileSync(path.join(partial.directory, "work", "attempt", "image.part"), Buffer.from("partial"));
  const partialObservation = await partial.port.query(partial.query);
  assert.equal(partialObservation.state, "unknown");
  assert.match(partialObservation.message ?? "", /只取得部分响应文件/);

  const empty = await imageCase(t, "ok", art);
  const none = await empty.port.query(empty.query);
  assert.equal(none.state, "unknown");
  assert.match(none.message ?? "", /没有可查询的任务身份/);
  const again = await empty.port.query(empty.query);
  assert.equal(again.observationId, none.observationId);
});

// —— 配音端口 ——

it("speech: wire 冻结（wss/Authorization/marin/pcm24k/4096/low），成功转码验收并带实际用量", async t => {
  const hub = new FakeRealtimeHub({ mode: "completed", audioSeconds: 1 });
  const { db, port, input, directory, profile } = await speechCase(t, hub);

  const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

  assert.equal(observation.state, "succeeded");
  assert.equal(observation.blob?.mimeType, "audio/mpeg");
  assert.equal(observation.billing, null);
  assert.match(observation.message ?? "", /音频 1\.[01] 秒/);
  assert.equal(observation.usage?.inputTokens,55);assert.equal(observation.usage?.outputTokens,176);assert.ok(observation.usage!.mediaDurationMs!>=1000);
  assert.match(observation.message ?? "", /输入 55 \/ 输出 176 token/);
  const receipt = attemptOutput(db, "attempt");
  assert.equal(receipt?.blob_id, observation.blob?.id);
  assert.match(receipt?.detail ?? "", /实际用量：输入 55 \/ 输出 176/);
  assert.ok(observation.blob);
  assert.equal((await probeAudioFile(path.join(directory, "blobs", observation.blob.digest))).sampleRate, 24000);
  assert.equal(existsSync(path.join(directory, "work", "attempt")), false);
  assert.ok(!existsSync(path.join(directory, "work", "attempt", "narration.pcm")));

  const session = hub.sessions[0]!;
  assert.equal(session.url, `wss://api.openai.com/v1/realtime?model=${SPEECH_MODEL}`);
  assert.equal(session.authorization, "Bearer sk-speech");
  assert.equal(session.itemText, SPEECH_TEXT);
  const update = session.sent.find(event => event.type === "session.update") as { session: Record<string, unknown> };
  const audio = update.session.audio as { output: { voice: string; format: { type: string; rate: number } } };
  assert.equal(audio.output.voice, profile.speech.voice);
  assert.equal(audio.output.format.type, "audio/pcm");
  assert.equal(audio.output.format.rate, 24_000);
  assert.equal(update.session.max_output_tokens, 4_096);
  assert.deepEqual(update.session.reasoning, { effort: "low" });
  assert.equal(session.sent.filter(event => event.type === "response.create").length, 1);
});

it("speech: 转写不符 → 内容未通过，不发布 blob、不落文件", async t => {
  const hub = new FakeRealtimeHub({ mode: "transcriptMismatch", audioSeconds: 1 });
  const { db, port, input, directory } = await speechCase(t, hub);

  const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

  assert.equal(observation.state, "failed");
  assert.match(observation.message ?? "", /内容未通过：供应商转写与旁白不一致/);
  assert.equal(attemptOutput(db, "attempt")?.exit_kind, "failed");
  assert.equal(blobCount(db), 0);
  assert.ok(!existsSync(path.join(directory, "work", "attempt")));
});

it("speech: 转写归一把年份、百分比、万亿、小数的各种读法归到同一写法", () => {
  const same: Array<[string, string]> = [
    ["二零二六年十一月", "2026年11月"], ["二〇二六年", "2026年"], ["一九九八年", "1998年"],
    ["提升了百分之五十", "提升了50%"], ["百分之十五点五", "15.5%"], ["百分之百", "100%"],
    ["一点二万人", "1.2万人"], ["三千万用户", "3千万用户"], ["三点五亿", "350000000"], ["十亿", "10亿"],
    ["三点一四", "3.14"], ["零点五秒", "0.5秒"], ["ＡＩ视频，GPT五", "ai视频gpt5"],
  ];
  for (const [spoken, written] of same) assert.equal(normalizeTranscript(spoken), normalizeTranscript(written), spoken);
  // 小数点只在两个数字之间保留：三点一四与三百一十四是不同的数。
  assert.equal(normalizeTranscript("三点一四"), "3.14");
  assert.equal(normalizeTranscript("三百一十四"), "314");
  // 词语里的“点”不是小数点，不参与数字归一。
  assert.equal(normalizeTranscript("点击按钮，一点点放大。"), "点击按钮1点点放大");
});

it("speech: 转写核验只放过长句里的零星同音异形；数字不同、短句有出入或偏差超过一成半都不通过", () => {
  const steady = "这是一段用于字幕对齐测试的旁白，请保持语速平稳。";
  const growth = "到二零二六年底，我们的AI视频效率提升了百分之五十。";
  const halved = "我们在二零二六年把制作周期缩短了一半并且保持画质不变。";
  assert.equal(transcriptMismatch(steady, steady), null);
  // 同音异形（断/段）与数字的另一种读法都算一致。
  assert.equal(transcriptMismatch("这是一断用于字幕对齐测试的旁白，请保持语速平稳。", steady), null);
  assert.equal(transcriptMismatch("到2026年底，我们的AI视频效率提升了50%。", growth), null);
  // 规约长度 26 最多容忍 3 处差异，恰好 3 处（缩减/而且）仍算一致，再多就不通过。
  assert.equal(transcriptMismatch("我们在二零二六年把制作周期缩减了一半而且保持画质不变。", halved), null);
  // 差异说明只有规约长度，不回显旁白或转写原文。
  assert.equal(transcriptMismatch("到2025年底，我们的AI视频效率提升了50%。", growth), "旁白规约长度 21，转写规约长度 21");
  assert.equal(transcriptMismatch("我们在二零二六年把制作周期缩减了一半而且保持画面优秀。", halved), "旁白规约长度 26，转写规约长度 26");
  // 短于 12 字只接受逐字相同。
  assert.equal(transcriptMismatch("欢迎收看本期节目还有一句。", "欢迎收看本期节目。"), "旁白规约长度 8，转写规约长度 12");
  assert.equal(transcriptMismatch("三点一五九。", "三百一十五点九。"), "旁白规约长度 5，转写规约长度 5");
});

it("speech: 转写里的数字换一种读法、长句只有零星同音异形 → 照常验收发布", async t => {
  const cases: Array<[string, string]> = [
    ["到二零二六年底，我们的AI视频效率提升了百分之五十。", "到2026年底，我们的AI视频效率提升了50%。"],
    ["这是一段用于字幕对齐测试的旁白，请保持语速平稳。", "这是一断用于字幕对齐测试的旁白，请保持语速平稳。"],
  ];
  for (const [narration, transcript] of cases) {
    const { db, port, input } = await speechCase(t, new FakeRealtimeHub({ audioSeconds: 1, transcript }), { text: narration });
    const observation = await port.submit(input, issueSubmitPermit("attempt", 1));
    assert.equal(observation.state, "succeeded", narration);
    assert.match(observation.message ?? "", /音频 1\.[01] 秒/, narration);
    assert.equal(blobCount(db), 1, narration);
  }
});

it("speech: 转写读错数字或与旁白偏差过大 → 内容未通过，不发布", async t => {
  const cases: Array<[string, string]> = [
    ["到二零二六年底，我们的AI视频效率提升了百分之五十。", "到2025年底，我们的AI视频效率提升了50%。"],
    ["这是一段用于字幕对齐测试的旁白，请保持语速平稳。", "这是一段用于字幕对齐测试的旁白，语速请放慢一些再录。"],
  ];
  for (const [narration, transcript] of cases) {
    const { db, port, input } = await speechCase(t, new FakeRealtimeHub({ audioSeconds: 1, transcript }), { text: narration });
    const observation = await port.submit(input, issueSubmitPermit("attempt", 1));
    assert.equal(observation.state, "failed", narration);
    assert.match(observation.message ?? "", /内容未通过：供应商转写与旁白不一致（旁白规约长度 \d+，转写规约长度 \d+），不发布该音频。/, narration);
    assert.equal(blobCount(db), 0, narration);
  }
});

it("speech: incomplete / 会话内 error / 握手 401 各归确定 failed", async t => {
  const cases: Array<[FakeRealtimeHub, RegExp, boolean]> = [
    [new FakeRealtimeHub({ mode: "incomplete", audioSeconds: 1 }), /供应商响应未完成（status=incomplete）.*费用待核/, true],
    [new FakeRealtimeHub({ mode: "serverError", audioSeconds: 1 }), /供应商明确拒绝创建配音.*会话错误/, true],
    [new FakeRealtimeHub({ mode: "handshake401", audioSeconds: 1 }), /供应商明确拒绝创建配音：HTTP 401/, false],
  ];
  for (const [hub, pattern, generationSent] of cases) {
    const { db, port, input } = await speechCase(t, hub);
    const observation = await port.submit(input, issueSubmitPermit("attempt", 1));
    assert.equal(observation.state, "failed", String(pattern));
    assert.match(observation.message ?? "", pattern);
    assert.equal(attemptOutput(db, "attempt")?.exit_kind, "failed");
    assert.equal(blobCount(db), 0);
    // 生成指令已发出：供应商可能已计费，费用待核；握手期被拒没有建立会话，当场结清 0 元。
    assert.deepEqual(observation.billing, generationSent ? null : zeroCost(observation), String(pattern));
  }
});

it("speech: 中途断连与超时截止是 unknown，不自动重开会话", async t => {
  const dropped = await speechCase(t, new FakeRealtimeHub({ mode: "closeMidResponse", audioSeconds: 2 }));
  const dropObservation = await dropped.port.submit(dropped.input, issueSubmitPermit("attempt", 1));
  assert.equal(dropObservation.state, "unknown");
  assert.match(dropObservation.message ?? "", /连接在响应完成前关闭/);

  const hung = await speechCase(t, new FakeRealtimeHub({ mode: "hang", audioSeconds: 2 }), { sessionTimeoutMs: 250 });
  const hungObservation = await hung.port.submit(hung.input, issueSubmitPermit("attempt", 1));
  assert.equal(hungObservation.state, "unknown");
  assert.match(hungObservation.message ?? "", /会话超过.*截止/);
  assert.equal(hung.hub.sessions.length, 1); // 没有第二次连接
});

it("speech: 生成指令未发出的连接失败是确定 failed，不落 unknown", async t => {
  const connectFail = await speechCase(t, new FakeRealtimeHub({ mode: "connectFail", audioSeconds: 1 }));
  const connectObservation = await connectFail.port.submit(connectFail.input, issueSubmitPermit("attempt", 1));
  assert.equal(connectObservation.state, "failed");
  assert.match(connectObservation.message ?? "", /生成请求未发出（连接错误）；供应商未收到任何生成指令/);
  assert.equal(connectFail.hub.sessions[0]!.sent.length, 0); // wire 证据：客户端零发送
  assert.equal(attemptOutput(connectFail.db, "attempt")?.exit_kind, "failed");
  assert.equal(blobCount(connectFail.db), 0);
  assert.deepEqual(connectObservation.billing, zeroCost(connectObservation));

  const closedEarly = await speechCase(t, new FakeRealtimeHub({ mode: "closeBeforeAny", audioSeconds: 1 }));
  const closeObservation = await closedEarly.port.submit(closedEarly.input, issueSubmitPermit("attempt", 1));
  assert.equal(closeObservation.state, "failed");
  assert.match(closeObservation.message ?? "", /连接在请求发出前关闭；未提交生成请求/);
  assert.equal(closedEarly.hub.sessions[0]!.sent.length, 0);
  assert.deepEqual(closeObservation.billing, zeroCost(closeObservation));
});

it("speech: 生成中停止 → 已发 cancel 并立即结束本地等待（结果未确认，不等 180 秒截止）；发送前停止 → cancelled 零请求", async t => {
  const mid = await speechCase(t, new FakeRealtimeHub({ mode: "waitCancel", audioSeconds: 2 }));
  const controller = new AbortController();
  const pending = mid.port.submit(mid.input, issueSubmitPermit("attempt", 1), controller.signal);
  await sleep(50); // 会话已建立、response.create 已发出、首个音频分片已到
  const startedAt = Date.now();
  controller.abort();
  const observation = await pending;
  // 停止后本地等待立即结束（对端是否回 done 不再影响本地），没有已知终态就如实落 unknown。
  assert.ok(Date.now() - startedAt < 2_000, "停止后应立即结束本地等待，不等会话截止");
  assert.equal(observation.state, "unknown");
  assert.match(observation.message ?? "", /本地已停止等待并请求远端停止/);
  assert.equal(observation.billing, null);
  assert.equal(mid.hub.sessions[0]!.cancelled, true, "取消指令已发出");
  assert.equal(blobCount(mid.db), 0);
  assert.ok(!existsSync(path.join(mid.directory, "work", "attempt")));

  const early = await speechCase(t, new FakeRealtimeHub({ mode: "completed", audioSeconds: 1 }));
  const before = new AbortController();
  const earlyPending = early.port.submit(early.input, issueSubmitPermit("attempt", 1), before.signal);
  before.abort();
  const earlyObservation = await earlyPending;
  assert.equal(earlyObservation.state, "cancelled");
  assert.match(earlyObservation.message ?? "", /停止请求发生在请求发出之前/);
  assert.equal(early.hub.sessions[0]!.sent.length, 0);
  assert.deepEqual(earlyObservation.billing, zeroCost(earlyObservation));
});

it("speech: 零音频与超时长音频是确定 failed", async t => {
  const silent = await speechCase(t, new FakeRealtimeHub({ mode: "completed", audioSeconds: 0 }));
  const silentObservation = await silent.port.submit(silent.input, issueSubmitPermit("attempt", 1));
  assert.equal(silentObservation.state, "failed");
  assert.match(silentObservation.message ?? "", /供应商未返回任何音频/);
  assert.equal(silentObservation.billing, null);

  const overlong = await speechCase(t, new FakeRealtimeHub({ mode: "completed", audioSeconds: 121 }));
  const longObservation = await overlong.port.submit(overlong.input, issueSubmitPermit("attempt", 1));
  assert.equal(longObservation.state, "failed");
  assert.match(longObservation.message ?? "", /超过本配置 120s 验收上限/);
});

it("speech: PCM 确定转码失败 → failed 并清理现场", async t => {
  const { db, port, input, directory } = await speechCase(t, new FakeRealtimeHub({ mode: "completed", audioSeconds: 1 }), { ffmpegPath: "/usr/bin/false" });

  const observation = await port.submit(input, issueSubmitPermit("attempt", 1));

  assert.equal(observation.state, "failed");
  assert.match(observation.message ?? "", /PCM 音频无法转码为 MP3/);
  assert.equal(attemptOutput(db, "attempt")?.exit_kind, "failed");
  assert.ok(!existsSync(path.join(directory, "work", "attempt", "narration.pcm")));
  assert.ok(!existsSync(path.join(directory, "work", "attempt", "speech.mp3.part")));
});

it("speech: query 复用收据与用量明细；收据缺失但有成品文件时重验补发布", async t => {
  const seeded = await speechCase(t, new FakeRealtimeHub({ mode: "completed", audioSeconds: 1 }));
  const submitted = await seeded.port.submit(seeded.input, issueSubmitPermit("attempt", 1));
  const afterSubmit = blobCount(seeded.db);

  const queried = await seeded.port.query(seeded.query);
  assert.equal(queried.state, "succeeded");
  assert.equal(queried.blob?.id, submitted.blob?.id);
  assert.match(queried.message ?? "", /输入 55 \/ 输出 176/);
  assert.equal(blobCount(seeded.db), afterSubmit);

  seeded.db.prepare("DELETE FROM production_attempt_outputs WHERE attempt_id='attempt'").run();
  assert.ok(submitted.blob);
  const interrupted = path.join(seeded.directory, "work", "attempt");
  await mkdir(interrupted);
  await link(seeded.blobs.filePath(submitted.blob.digest), path.join(interrupted, "speech.mp3"));
  await sweepAttemptFiles(seeded.db, path.dirname(interrupted));
  assert.ok(existsSync(path.join(interrupted, "speech.mp3")), "启动清扫须保留收据之前的完整成品");
  const recovered = await seeded.port.query(seeded.query);
  assert.equal(recovered.state, "succeeded");
  assert.equal(existsSync(interrupted), false);
  assert.equal(recovered.blob?.id, submitted.blob?.id);
  assert.equal(attemptOutput(seeded.db, "attempt")?.blob_id, submitted.blob?.id);
  assert.equal(blobCount(seeded.db), afterSubmit);

  const empty = await speechCase(t, new FakeRealtimeHub({ mode: "completed", audioSeconds: 1 }));
  const none = await empty.port.query(empty.query);
  assert.equal(none.state, "unknown");
  assert.match(none.message ?? "", /没有可查询的任务身份/);
});

it("speech: 绑定漂移与凭据未启用是提交前失败，不建会话", async t => {
  const drift = await speechCase(t, new FakeRealtimeHub({ mode: "completed", audioSeconds: 1 }), { resolve: () => null });
  const driftObservation = await drift.port.submit(drift.input, issueSubmitPermit("attempt", 1));
  assert.equal(driftObservation.state, "failed");
  assert.match(driftObservation.message ?? "", /账号配置已变化/);
  assert.equal(drift.hub.sessions.length, 0);
  assert.deepEqual(driftObservation.billing, zeroCost(driftObservation));
});

// —— 网关退役路由（B3：旧供应商绑定不再回落任何通道） ——

it("gateway: 旧供应商绑定的查询走退役稳定 unknown，不触 Ark、不回落新通道", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "openai-gateway-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = openAgentDatabase(directory);
  t.after(() => db.close());
  const blobs = new ProductionBlobs(db, directory, staticClock);
  const workRoot = path.join(directory, "work");
  const ark = new ArkMediaPort(db, blobs, staticClock, { resolve: () => { throw new Error("Ark 不应被触达"); }, workRoot });
  const local = new LocalRenderPort(db, blobs, staticClock, { workRoot });
  let resolveCalls = 0;
  const gateway = new RealMediaGateway(local, {
    // 按 main.ts 的装配方式路由：解析链被咨询但不识别退役绑定；Ark 端口的 resolve 若被触达会抛错。
    resolveProviderPort: binding => {
      resolveCalls += 1;
      return resolveArkBinding(db, binding) ? ark : null;
    },
    clock: staticClock,
  });
  const retiredBinding: ModelBinding = { providerId: "ark", modelId: "doubao-seedream-3-0-0827", connectionId: "legacy", configurationRevisionId: "cfg-retired" };
  const { query } = seedProviderAttempt(db, imageOperation(retiredBinding), retiredBinding);

  const observation = await gateway.query(query);
  const again = await gateway.query(query);

  assert.equal(observation.state, "unknown");
  assert.match(observation.message ?? "", /旧媒体通道已退役/);
  assert.equal(observation.providerTaskId, null);
  assert.equal(observation.observationId, again.observationId);
  assert.equal(resolveCalls, 2);
});

it("SSRF 防护：ImageGenerationPort 与 OpenAISpeechPort 拦截私网基地址及内网 DNS 解析且零出网", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "openai-ssrf-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = openAgentDatabase(directory);
  t.after(() => db.close());
  const blobs = new ProductionBlobs(db, directory, staticClock);

  let fetchCalls = 0;
  const imgProfile = openaiImageProfile(IMAGE_MODEL, "http://169.254.169.254/v1");
  const imgBinding = imageBinding(imgProfile, "conn-ssrf-img");
  const imgPort = new ImageGenerationPort(db, blobs, staticClock, {
    resolve: () => ({ profile: imgProfile, apiKey: "sk-ssrf" }),
    workRoot: path.join(directory, "work"),
    fetchImpl: async () => { fetchCalls += 1; return Response.json({ data: [] }); },
  });
  const { input: imgInput } = seedProviderAttempt(db, imageOperation(imgBinding), imgBinding);
  const imgObs = await imgPort.submit(imgInput, issueSubmitPermit("attempt", 1));
  assert.equal(imgObs.state, "failed");
  assert.match(imgObs.message ?? "", /内网地址/);
  assert.deepEqual(imgObs.billing, zeroCost(imgObs));
  assert.equal(fetchCalls, 0);

  let wsCalls = 0;
  const speechProfile = openaiSpeechProfile(SPEECH_MODEL, "https://internal.example.test/v1");
  const speechBinding = openaiSpeechBinding(speechProfile, "conn-ssrf-speech");
  const speechPort = new OpenAISpeechPort(db, blobs, staticClock, {
    resolve: () => ({ profile: speechProfile, apiKey: "sk-ssrf" }),
    workRoot: path.join(directory, "work-speech"),
    resolveHost: async () => [{ address: "10.0.0.9" }],
    transportFactory: () => { wsCalls += 1; throw new Error("must not connect"); },
  });
  const speechOp = speechOperation(speechBinding);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES('run',?,?,'pending')").run(speechOp.operationId, JSON.stringify(speechOp));
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES('att-speech','run',?,1,'req-speech','submit_started','running',0)").run(speechOp.operationId);
  const speechObs = await speechPort.submit(
    { runId: "run", snapshotId: "snapshot", operationId: speechOp.operationId, attemptId: "att-speech", requestIdentity: "req-speech", operation: speechOp, resolvedInputs: [] },
    issueSubmitPermit("att-speech", 1),
  );
  assert.equal(speechObs.state, "failed");
  assert.match(speechObs.message ?? "", /内网 IP/);
  assert.deepEqual(speechObs.billing, zeroCost(speechObs));
  assert.equal(wsCalls, 0);
});
