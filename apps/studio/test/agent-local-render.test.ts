import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { it } from "node:test";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import { isMatchingFrameRate, LocalRenderPort, localRenderAvailability } from "../src/server/agent/local-render.js";
import { realRenderValidator } from "../src/server/agent/media-config.js";
import { clearProbeVideoCache, probeVideoFile } from "../src/server/agent/media-probe.js";
import { blobSources, recordBlobSources } from "../src/server/agent/material-store.js";
import { attemptsFor } from "../src/server/agent/production-store.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget, seedConfirmedWork, type ConfirmedReviewWork } from "./helpers/creative-work-fixture.js";
import { admitLocalIntent, localRenderIntentOf } from "./helpers/tool-args.js";
import { resolveContentSource } from "../src/server/agent/creative-work.js";
import { verifyReviewInput } from "../src/server/agent/artifact-store.js";
import { storeCommandReceipt } from "../src/server/agent/conversation-store.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import type { AgentDatabase } from "../src/server/agent/db.js";
import type { MediaExecutionPort } from "../src/shared/agent/ports.js";
import type { MediaProvenance, OperationSpec, ProductionIntent, ProductionSpec, RenderParameters } from "../src/shared/agent/generated/contracts.js";

const run = promisify(execFile);
let sequence = 0;
const cmd = () => `render-${++sequence}`;

// C1-04：真实 FFmpeg ordered_concat。输入用不同帧率的红/蓝纯色片段验证顺序与归一；
// 输出规格、总时长、无声、并发峰值 1、跨重启恢复、无退出证据占位全部按真实进程行为断言。

const FAUX_TEXT_ENTRY = { binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline-fixture", configurationRevisionId: "increment-a-offline" },
  name: "Faux 文本模型", kind: "text" as const, features: ["chat", "tools"], availability: "configured" as const,
  verificationNote: "离线 Faux 文本", isDefault: true };
const RENDER_CATALOG = { "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: true } };

async function makeClip(file: string, color: "red" | "blue", rate: number, seconds: number): Promise<void> {
  await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=${rate}:d=${seconds}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
}

async function frameColor(file: string, atSeconds: number): Promise<[number, number, number]> {
  const { stdout } = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(atSeconds), "-i", file,
    "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 1024, encoding: "buffer" });
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

const isRed = (rgb: [number, number, number]) => rgb[0]! > 150 && rgb[2]! < 100;
const isBlue = (rgb: [number, number, number]) => rgb[2]! > 150 && rgb[0]! < 100;

async function buildRuntime(directory: string, clock: () => string,
  createPort: (blobs: ProductionBlobs, db: AgentDatabase) => MediaExecutionPort): Promise<AgentRuntime> {
  return createAgentRuntime({
    dataDir: directory, skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY], defaultModelId: FAUX_TEXT_MODEL, clock,
    media: { autoStart: false, factory: (db, blobs) => ({ port: createPort(blobs, db), catalog: () => RENDER_CATALOG, models: () => [] }) },
  });
}

interface Assets { directory: string; workRoot: string; clipA: Buffer; clipB: Buffer }

async function prepareAssets(): Promise<Assets> {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-render-"));
  await makeClip(path.join(directory, "a.mp4"), "red", 12, 1.2);
  await makeClip(path.join(directory, "b.mp4"), "blue", 30, 0.8);
  return { directory, workRoot: path.join(directory, "media-work"), clipA: readFileSync(path.join(directory, "a.mp4")), clipB: readFileSync(path.join(directory, "b.mp4")) };
}

// 媒体修订按 worker.publish 的行形状直接落库：render 输入走 artifact_revision(media) 引用。
function mediaRevision(runtime: AgentRuntime, conversationId: string, buffer: Buffer, durationMs: number): { artifactId: string; revisionId: string; digest: string } {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist("local-owner", conversationId, buffer, "video/mp4", durationMs);
  const content = { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs };
  const artifactId = newAgentId("art"), revisionId = newAgentId("rev"), now = staticClock();
  const db = runtime.database;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)")
    .run(artifactId, conversationId, "local-owner", "拼接片段", "video", revisionId, (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM artifacts WHERE conversation_id=?").get(conversationId) as { n: number }).n, now, now);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)")
    .run(revisionId, artifactId, digestOf(content), canonicalJson(content), now);
  db.prepare("UPDATE artifacts SET head_revision_id=? WHERE id=?").run(revisionId, artifactId);
  return { artifactId, revisionId, digest: digestOf(content) };
}

// RenderParameters 已是 ordered/narrated 判别联合；本文件只构造 ordered 分支。
type OrderedRenderParameters = Extract<RenderParameters, { assembly: "ordered_concat" }>;

// 视频 render 是正式制作（B04/T04）：用产品内核把创作推进到“脚本已认可”，
// 本地受理引用真实认可事实（reviewInputs）；测试不手写 creation_binding，也不放宽认可规则。
function stageWork(runtime: AgentRuntime, conversationId: string, title = "拼接视频"): ConfirmedReviewWork {
  return seedConfirmedWork(runtime.database, staticClock(), { ownerId: "local-owner", conversationId }, title);
}

function renderIntent(work: ConfirmedReviewWork, order: { artifactId: string; revisionId: string; digest: string }[], overrides: Partial<OrderedRenderParameters> = {}): ProductionIntent {
  if (!order.length) throw new Error("render 输入不能为空");
  const sources = order.map(ref => ({ kind: "artifact_revision" as const, artifactId: ref.artifactId, revisionId: ref.revisionId, digest: ref.digest }));
  const inputs = order.map(ref => ({ kind: "artifact_revision" as const, artifactId: ref.artifactId, revisionId: ref.revisionId, digest: ref.digest }));
  return { workId: work.workId, title: "拼接",
    inputSources: sources, reviewInputs: [work.reviewInput], purpose: "production", scope: "把已认可片段按顺序拼成正式成片",
    operations: [{ operationId: "render", outputSlot: "final", kind: "render", model: null,
      inputs: inputs as ProductionIntent["operations"][number]["inputs"], maxCreateAttempts: 1,
      parameters: { assembly: "ordered_concat", format: "mp4", width: 1280, height: 720, fps: 24, ...overrides } satisfies OrderedRenderParameters }],
    finalOutput: { operationId: "render", outputSlot: "final" }, outputTarget: finalVideoTarget(), maxSpend: { currency: "CNY", amountMinor: 0 } };
}

async function acceptRender(runtime: AgentRuntime, conversationId: string, intent: ProductionIntent): Promise<string> {
  return (await admitLocalIntent(runtime, { ownerId: "local-owner", conversationId }, intent)).run.id;
}

// 明确模拟 DGR-03 之前已存在的 ¥0 行，验证历史读取/收窄/回放；当前入口不能再创建这种提案。
function historicalLocalProposal(runtime: AgentRuntime, conversationId: string, intent: ProductionIntent) {
  const scope = { ownerId: "local-owner", conversationId };
  const requestSource = runtime.database.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1")
    .get(conversationId) as { requestId: string; messageId: string };
  const freeze = (operation: ProductionIntent["operations"][number]): OperationSpec => {
    assert.ok(operation.kind === "render" && operation.parameters.assembly === "ordered_concat");
    const { width, height, fps } = operation.parameters;
    assert.ok(width && height && fps, "历史运行保存了确切的画幅");
    return { ...operation, parameters: { ...operation.parameters, width, height, fps }, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded" };
  };
  const [first, ...rest] = intent.operations;
  const spec: ProductionSpec = { ...intent, type: "paid_production", requestSource,
    inputSources: intent.inputSources.map(source => resolveContentSource(runtime.database, scope, source)),
    reviewInputs: intent.reviewInputs.map(input => verifyReviewInput(runtime.database, scope, input)),
    operations: [freeze(first), ...rest.map(freeze)] };
  const id = newAgentId("prp"), now = staticClock();
  const seq = (runtime.database.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM proposals WHERE conversation_id=?").get(conversationId) as { n: number }).n;
  runtime.database.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready',?,?,1,?,?,?)")
    .run(id, conversationId, scope.ownerId, digestOf(spec), canonicalJson(spec), "历史本地 ¥0 提案夹具", "2026-10-26T00:30:00.000Z", seq, now, now);
  return runtime.service.readProposal(scope.ownerId, id);
}

const staticClock = () => "2026-10-26T00:00:00.000Z";

it("T3 引用边界：本地受理复用同会话未交付 blob，无提案授权，worker 领取前不制作", async () => {
  const assets = await prepareAssets();
  let submits = 0;
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) => {
    const port = new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot });
    const submit = port.submit.bind(port);
    port.submit = (...args) => { submits++; return submit(...args); };
    return port;
  });
  try {
    const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "复用素材" }).conversation;
    const revision = mediaRevision(runtime, conversation.id, assets.clipA, 1200);
    const blob = runtime.production!.blobs.persist("local-owner", conversation.id, assets.clipB, "video/mp4", 800);
    const work = stageWork(runtime, conversation.id, "复用素材视频");
    const intent = renderIntent(work, [revision]);
    intent.operations[0]!.inputs.push({ kind: "blob", blobId: blob.id, digest: blob.digest });
    const accepted = await admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conversation.id }, intent);
    assert.equal(accepted.run.state, "queued");
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n, 1);
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM proposals").get() as { n: number }).n, 0);
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM authorizations").get() as { n: number }).n, 0);
    assert.equal(accepted.run.finance, null);
    assert.equal(submits, 0);
    for (let i = 0; i < 8; i++) await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun("local-owner", accepted.run.id).state, "succeeded");
    assert.equal(submits, 1);
  } finally { await runtime.close(); await rm(assets.directory, { recursive: true, force: true }); }
});

it("T3 来源上限：64 项可交付，65 项在准备时拒绝，同图依赖按去重后的来源计算", async () => {
  const assets = await prepareAssets();
  await makeClip(path.join(assets.directory, "c.mp4"), "blue", 24, 0.4);
  let submits = 0;
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) => {
    const port = new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot });
    const submit = port.submit.bind(port);
    port.submit = (...args) => { submits++; return submit(...args); };
    return port;
  });
  try {
    const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "来源上限" }).conversation;
    const work = stageWork(runtime, conversation.id, "来源上限视频");
    const refs = [mediaRevision(runtime, conversation.id, assets.clipA, 1200),
      mediaRevision(runtime, conversation.id, assets.clipB, 800),
      mediaRevision(runtime, conversation.id, readFileSync(path.join(assets.directory, "c.mp4")), 400)];
    const sources: MediaProvenance[] = Array.from({ length: 65 }, (_, index) => ({
      provider: "pexels", assetId: String(index), sourceUrl: `https://www.pexels.com/video/${index}/`,
      creatorName: "作者", creatorUrl: "https://www.pexels.com/@author/", licenseUrl: "https://www.pexels.com/license/", acquiredAt: staticClock(),
    }));
    const groups = [sources.slice(0, 32), sources.slice(32, 64), sources.slice(64)];
    for (const [index, ref] of refs.entries()) {
      const revision = runtime.service.readRevision("local-owner", ref.artifactId, ref.revisionId);
      assert.equal(revision.content.format, "media");
      if (revision.content.format === "media") recordBlobSources(runtime.database, revision.content.blobId, groups[index]!);
    }
    const over = renderIntent(work, refs);
    await assert.rejects(admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conversation.id }, over),
      (error: any) => error.code === "INVALID_INPUT" && /64/.test(error.message));
    assert.equal(submits, 0);
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM proposals").get() as { n: number }).n, 0);
    const chained = renderIntent(work, refs.slice(0, 2));
    chained.operations.push({ ...chained.operations[0]!, operationId: "second", outputSlot: "second-final", inputs: [
      { kind: "operation_output", producerOperationId: "render", outputSlot: "final" },
      { kind: "artifact_revision", ...refs[2]! },
    ] });
    chained.inputSources.push({ kind: "artifact_revision", ...refs[2]! });
    chained.finalOutput = { operationId: "second", outputSlot: "second-final" };
    await assert.rejects(admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conversation.id }, chained),
      (error: any) => error.code === "INVALID_INPUT" && /64/.test(error.message));
    assert.equal(submits, 0);
    chained.operations[1]!.inputs[1] = { kind: "artifact_revision", ...refs[0]! };
    chained.inputSources.pop();
    const runId = await acceptRender(runtime, conversation.id, chained);
    for (let i = 0; i < 8; i++) await runtime.worker!.pollOnce();
    const result = runtime.service.getRun("local-owner", runId);
    assert.equal(result.state, "succeeded");
    const output = result.outputRevisions.at(-1)!;
    const revision = runtime.service.readRevision("local-owner", output.artifactId, output.revisionId);
    assert.equal(revision.content.format, "media");
    if (revision.content.format === "media") assert.deepEqual(revision.content.sources, sources.slice(0, 64));
    assert.equal(submits, 2);
  } finally { await runtime.close(); await rm(assets.directory, { recursive: true, force: true }); }
});

it("C1-04：不同帧率输入按声明顺序拼接并归一到冻结规格（A→B / B→A / A→B→A）", async () => {
  assert.equal((await localRenderAvailability()).available, true, "本机需有 ffmpeg/ffprobe/libx264 才能跑真实拼接");
  const assets = await prepareAssets();
  const probeTrace = path.join(assets.directory, "probe-trace.log");
  const probeWrapper = path.join(assets.directory, "ffprobe-trace.sh");
  writeFileSync(probeWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${probeTrace}'\nexec ffprobe "$@"\n`);
  chmodSync(probeWrapper, 0o755);
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) => new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot, ffprobePath: probeWrapper }));
  try {
    const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "顺序验证" }).conversation;
    const work = stageWork(runtime, conversation.id, "顺序验证视频");
    const clipA = mediaRevision(runtime, conversation.id, assets.clipA, 1200);
    const clipB = mediaRevision(runtime, conversation.id, assets.clipB, 800);
    const cases: { order: ("a" | "b")[]; expectMs: number; coldProbe: boolean; checks: [number, (rgb: [number, number, number]) => boolean][] }[] = [
      { order: ["a", "b"], expectMs: 2000, coldProbe: true, checks: [[0.2, isRed], [1.8, isBlue]] },
      { order: ["b", "a"], expectMs: 2000, coldProbe: false, checks: [[0.2, isBlue], [1.8, isRed]] },
      { order: ["a", "b", "a"], expectMs: 3200, coldProbe: true, checks: [[0.2, isRed], [1.6, isBlue], [3.0, isRed]] },
    ];
    for (const [index, testcase] of cases.entries()) {
      const runId = await acceptRender(runtime, conversation.id, renderIntent(work, testcase.order.map(key => key === "a" ? clipA : clipB)));
      if (testcase.coldProbe) clearProbeVideoCache();
      writeFileSync(probeTrace, "");
      for (let i = 0; i < 5; i++) await runtime.worker!.pollOnce();
      const expectedProbes = testcase.coldProbe ? new Set(testcase.order).size + 1 : 1;
      assert.equal(
        readFileSync(probeTrace, "utf8").trim().split("\n").length,
        expectedProbes,
        testcase.coldProbe
          ? "冷态同次提交每个不同输入只探测一次，另探测一次输出；播放顺序不去重"
          : "热态跨请求应复用已验证同文件探测缓存，仅对新成片输出执行一次探测",
      );
      const result = runtime.service.getRun("local-owner", runId);
      assert.equal(result.state, "succeeded", `顺序 ${testcase.order.join("→")} 应成功`);
      assert.equal(result.outputRevisions.length, 1);
      const revision = runtime.service.readRevision("local-owner", result.outputRevisions[0]!.artifactId, result.outputRevisions[0]!.revisionId);
      assert.equal(revision.content.format, "media");
      if (revision.content.format !== "media") return;
      // 零拷贝落库后成品移入 blob 库，工作目录不再保留副本；对最终持久化产物验收规格与帧序。
      const file = runtime.production!.blobs.filePath(runtime.production!.blobs.get("local-owner", revision.content.blobId).digest);
      const facts = await probeVideoFile(file);
      assert.equal(facts.width, 1280); assert.equal(facts.height, 720);
      assert.equal(facts.hasAudio, false, "拼接输出必须无声");
      assert.equal(Math.round(facts.frameRate ?? 0), 24, "输出帧率归一到 24fps");
      assert.ok(Math.abs(facts.durationMs - testcase.expectMs) <= 250, `第 ${index + 1} 组总时长 ${facts.durationMs}ms 应≈${testcase.expectMs}ms`);
      for (const [at, judge] of testcase.checks) assert.ok(judge(await frameColor(file, at)), `第 ${index + 1} 组 t=${at}s 帧颜色应匹配顺序 ${testcase.order.join("→")}`);
    }
  } finally { await runtime.close(); await rm(assets.directory, { recursive: true, force: true }); }
});

it("C1-04：本地并发峰值 1——两条渲染运行的 ffmpeg 进程不重叠", async () => {
  const assets = await prepareAssets();
  const trace = path.join(assets.directory, "ffmpeg-trace.log");
  const wrapper = path.join(assets.directory, "ffmpeg-trace.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh
role="qc"
for arg in "$@"; do
  if [ "$arg" = "-filter_complex" ]; then
    role="concat"
    break
  fi
done
printf 'start %s %s\\n' "$role" "$(date +%s%3N)" >> '${trace}'
ffmpeg "$@"
status=$?
printf 'end %s %s\\n' "$role" "$(date +%s%3N)" >> '${trace}'
exit $status
`,
  );
  chmodSync(wrapper, 0o755);
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) =>
    new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot, ffmpegPath: wrapper }));
  try {
    const runs: string[] = [];
    for (let index = 0; index < 2; index++) {
      const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: `并发 ${index}` }).conversation;
      const work = stageWork(runtime, conversation.id, `并发视频 ${index}`);
      runs.push(await acceptRender(runtime, conversation.id, renderIntent(work, [
        mediaRevision(runtime, conversation.id, assets.clipA, 1200),
        mediaRevision(runtime, conversation.id, assets.clipB, 800),
      ])));
    }
    for (let i = 0; i < 10; i++) await runtime.worker!.pollOnce();
    for (const runId of runs) assert.equal(runtime.service.getRun("local-owner", runId).state, "succeeded");
    const events = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => {
      const [kind, role, at] = line.split(" ");
      return { kind: kind as "start" | "end", role: role as "concat" | "qc", at: Number(at) };
    });
    assert.equal(events.filter(event => event.kind === "start" && event.role === "concat").length, 2, "恰好两次真实 ffmpeg 拼接");
    let peak = 0, active = 0;
    for (const event of events) { active += event.kind === "start" ? 1 : -1; peak = Math.max(peak, active); }
    assert.equal(peak, 1, "全部本地 ffmpeg 进程（含拼接与终剪质检）不得重叠（本地并发 1）");
    assert.equal(active, 0, "全部本地 ffmpeg 进程均已正常退出");
  } finally { await runtime.close(); await rm(assets.directory, { recursive: true, force: true }); }
});

it("C1-04：文件完成而业务未提交的窗口——重启后 query 发现成品、只发布一次", async () => {
  const assets = await prepareAssets();
  // 第一段装配：黑洞端口把尝试停在 submit_started/unknown（模拟提交后进程崩溃、未写收据）。
  const blackHole = (): MediaExecutionPort => ({
    submit: async input => ({ observationId: "obs-blackhole", attemptId: input.attemptId, state: "unknown", providerTaskId: null, blob: null, observedAt: staticClock(), message: "模拟进程在拼接后崩溃。", billing: null }),
    query: async query => ({ observationId: "obs-blackhole", attemptId: query.attemptId, state: "unknown", providerTaskId: null, blob: null, observedAt: staticClock(), message: "模拟进程未恢复。", billing: null }),
    cancel: async query => ({ observationId: "obs-blackhole", attemptId: query.attemptId, state: "unknown", providerTaskId: null, blob: null, observedAt: staticClock(), message: "模拟进程未恢复。", billing: null }),
  });
  const first = await buildRuntime(assets.directory, staticClock, blackHole);
  let second: AgentRuntime | null = null;
  try {
    const conversation = first.service.createConversation("local-owner", { commandId: cmd(), title: "窗口验证" }).conversation;
    const work = stageWork(first, conversation.id, "窗口验证视频");
    const runId = await acceptRender(first, conversation.id, renderIntent(work, [
      mediaRevision(first, conversation.id, assets.clipA, 1200),
      mediaRevision(first, conversation.id, assets.clipB, 800),
    ]));
    await first.worker!.pollOnce();
    const attempt = attemptsFor(first.database, runId).at(-1)!;
    assert.equal(attempt.state, "unknown", "黑洞提交后应停在无退出证据的 unknown");
    assert.equal(attempt.phase !== "prepared", true);
    await first.close();
    // 模拟“文件已完整落盘但业务收据未写”：直接在确定性位置产出合规成品。
    const attemptDir = path.join(assets.workRoot, attempt.id);
    await run("mkdir", ["-p", attemptDir]);
    await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error",
      "-i", path.join(assets.directory, "a.mp4"), "-i", path.join(assets.directory, "b.mp4"),
      "-filter_complex", "[0:v]scale=1280:720,fps=24,setsar=1[v0];[1:v]scale=1280:720,fps=24,setsar=1[v1];[v0][v1]concat=n=2:v=1:a=0[out]",
      "-map", "[out]", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", path.join(attemptDir, "output.mp4")]);
    // 完整文件之后的持久化异常必须传到 worker 边界，不能被当作文件尚未就绪吞掉。
    const probeRuntime = await buildRuntime(assets.directory, staticClock, (blobs, db) => new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot }));
    try {
      const blobs = probeRuntime.production!.blobs;
      const persistFromFile = blobs.persistFromFileAsync;
      const port = new LocalRenderPort(probeRuntime.database, blobs, staticClock, { workRoot: assets.workRoot });
      blobs.persistFromFileAsync = () => { throw new Error("synthetic persist failure"); };
      try {
        await assert.rejects(port.query({ kind: "local", runId, operationId: attempt.operation_id, attemptId: attempt.id, requestIdentity: attempt.request_identity }), /synthetic persist failure/);
      } finally { blobs.persistFromFileAsync = persistFromFile; }
      assert.equal((probeRuntime.database.prepare("SELECT COUNT(*) AS n FROM production_attempt_outputs").get() as { n: number }).n, 0);
    } finally { await probeRuntime.close(); }
    // 第二段装配：真实端口按“收据缺失但成品在位”路径恢复。
    second = await buildRuntime(assets.directory, staticClock, (blobs, db) => new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot }));
    for (let i = 0; i < 3; i++) await second.worker!.pollOnce();
    const recovered = second.service.getRun("local-owner", runId);
    assert.equal(recovered.state, "succeeded", "确定性位置的完整成品应被采纳");
    assert.equal(recovered.outputRevisions.length, 1, "恢复后恰好发布一次");
    assert.equal((second.database.prepare("SELECT COUNT(*) AS n FROM production_attempt_outputs").get() as { n: number }).n, 1);
    await second.worker!.pollOnce(); await second.worker!.pollOnce();
    assert.equal(second.service.getRun("local-owner", runId).outputRevisions.length, 1, "后续轮询不得重复发布");
  } finally { if (first.database.open) await first.close(); await (second ? second.close() : Promise.resolve()); await rm(assets.directory, { recursive: true, force: true }); }
});

it("C1-04：无退出证据——稳定 unknown 且跨重启保留本地占用，其他渲染不得开始", async () => {
  const assets = await prepareAssets();
  const vanish = (): MediaExecutionPort => ({
    submit: async input => ({ observationId: "obs-vanish", attemptId: input.attemptId, state: "unknown", providerTaskId: null, blob: null, observedAt: staticClock(), message: "进程消失且无收据。", billing: null }),
    query: async query => ({ observationId: "obs-vanish", attemptId: query.attemptId, state: "unknown", providerTaskId: null, blob: null, observedAt: staticClock(), message: "进程消失且无收据。", billing: null }),
    cancel: async query => ({ observationId: "obs-vanish", attemptId: query.attemptId, state: "unknown", providerTaskId: null, blob: null, observedAt: staticClock(), message: "进程消失且无收据。", billing: null }),
  });
  const first = await buildRuntime(assets.directory, staticClock, vanish);
  let second: AgentRuntime | null = null;
  try {
    const conversation = first.service.createConversation("local-owner", { commandId: cmd(), title: "无证据" }).conversation;
    const work = stageWork(first, conversation.id, "无证据视频");
    const stuckRunId = await acceptRender(first, conversation.id, renderIntent(work, [
      mediaRevision(first, conversation.id, assets.clipA, 1200),
      mediaRevision(first, conversation.id, assets.clipB, 800),
    ]));
    await first.worker!.pollOnce();
    const stuckAttempt = attemptsFor(first.database, stuckRunId).at(-1)!;
    await first.close();
    // 重启：真实端口查询无收据尝试 → 稳定 unknown；账本不增长。
    second = await buildRuntime(assets.directory, staticClock, (blobs, db) => new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot }));
    await second.worker!.pollOnce(); // 首次恢复查询写入稳定 unknown。
    const observationCount = () => (second!.database.prepare("SELECT COUNT(*) AS n FROM ledger_observations WHERE attempt_id=?").get(stuckAttempt.id) as { n: number }).n;
    const baseline = observationCount();
    for (let i = 0; i < 3; i++) await second.worker!.pollOnce();
    assert.equal(second.service.getRun("local-owner", stuckRunId).state, "unknown", "无退出证据的运行保持非终态 unknown");
    assert.equal(observationCount(), baseline, "重复查询同一稳定 unknown 不产生新账本行");
    assert.match(second.service.getRun("local-owner", stuckRunId).issue?.message ?? "", /退出证据|重新渲染/, "问题说明保留本地占用语义");
    // 新的渲染运行必须被占位规则挡住：不产生任何尝试。
    const other = second.service.createConversation("local-owner", { commandId: cmd(), title: "第二个渲染" }).conversation;
    const otherWork = stageWork(second, other.id, "第二个渲染视频");
    const blockedRunId = await acceptRender(second, other.id, renderIntent(otherWork, [
      mediaRevision(second, other.id, assets.clipA, 1200),
      mediaRevision(second, other.id, assets.clipB, 800),
    ]));
    for (let i = 0; i < 3; i++) await second.worker!.pollOnce();
    assert.equal(attemptsFor(second.database, blockedRunId).length, 0, "本地占用未释放前不得开始新的渲染尝试");
  } finally { if (first.database.open) await first.close(); await (second ? second.close() : Promise.resolve()); await rm(assets.directory, { recursive: true, force: true }); }
});


it("C1：拒绝超出像素上限、奇数宽度及多次创建的本地拼接", async () => {
  const assets = await prepareAssets();
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) => new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot }));
  try {
    const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "输出范围" }).conversation;
    const work = stageWork(runtime, conversation.id, "输出范围视频");
    const clip = mediaRevision(runtime, conversation.id, assets.clipA, 1200);
    for (const [parameters, code] of [[{ width: 2160, height: 1080 }, "CAPABILITY_UNAVAILABLE"], [{ width: 641, height: 360 }, "INVALID_INPUT"]] as const) {
      await assert.rejects(() => admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conversation.id }, renderIntent(work, [clip], parameters)),
        (error: { code?: string }) => error.code === code);
    }
    const multipleAttempts = localRenderIntentOf(renderIntent(work, [clip]));
    const verdict = validatorFor("ToolRenderProject")({ ...multipleAttempts,
      operations: [{ ...multipleAttempts.operations[0], maxCreateAttempts: 2 }] });
    assert.equal(verdict.ok, false, "免费入口不接受调用方追加创建次数");
    const textInput = renderIntent(work, [clip]);
    textInput.inputSources = [];
    textInput.operations[0]!.inputs = [{ kind: "text", text: "文字不能直接交给视频拼接。" }];
    await assert.rejects(() => admitLocalIntent(runtime, { ownerId: "local-owner", conversationId: conversation.id }, textInput),
      (error: { code?: string }) => error.code === "INVALID_INPUT");
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n, 0);
  } finally { await runtime.close(); await rm(assets.directory, { recursive: true, force: true }); }
});

it("C1 审计：收窄能力后，旧提案不能继续受理不再支持的输出规格", async () => {
  const assets = await prepareAssets();
  const first = await createAgentRuntime({
    dataDir: assets.directory, skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY], defaultModelId: FAUX_TEXT_MODEL, clock: staticClock,
    catalog: () => ({ "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded", probeRenderInputs: true } }),
  });
  let second: AgentRuntime | undefined;
  try {
    const conversation = first.service.createConversation("local-owner", { commandId: cmd(), title: "旧规格提案" }).conversation;
    const work = stageWork(first, conversation.id, "旧规格视频");
    const clip = mediaRevision(first, conversation.id, assets.clipA, 1200);
    const proposal = historicalLocalProposal(first, conversation.id,
      renderIntent(work, [clip], { width: 2160, height: 1080 }));
    assert.equal(proposal.state, "ready", "历史 ¥0 提案仍可读取");
    await first.close();
    second = await buildRuntime(assets.directory, staticClock, (blobs, db) =>
      new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot }));
    assert.throws(() => second!.service.acceptProposal("local-owner", proposal.id,
      { commandId: cmd(), proposalDigest: proposal.digest }), (error: { code?: string }) => error.code === "PROPOSAL_STALE");
    assert.equal((second.database.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n, 0);
  } finally {
    if (first.database.open) await first.close();
    await second?.close();
    await rm(assets.directory, { recursive: true, force: true });
  }
});

it("C1 审计：点击停止能终止正在执行的本地子进程", async () => {
  const assets = await prepareAssets();
  const startedFile = path.join(assets.directory, "started");
  const wrapper = path.join(assets.directory, "slow-ffmpeg.cjs");
  writeFileSync(wrapper, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(startedFile)}, 'started');\nsetTimeout(() => process.exit(1), 3000);\n`);
  chmodSync(wrapper, 0o755);
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) =>
    new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot, ffmpegPath: wrapper }));
  try {
    const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "停止拼接" }).conversation;
    const work = stageWork(runtime, conversation.id, "停止拼接视频");
    const clip = mediaRevision(runtime, conversation.id, assets.clipA, 1200);
    const runId = await acceptRender(runtime, conversation.id, renderIntent(work, [clip]));
    const pending = runtime.worker!.pollOnce();
    for (let i = 0; i < 100 && !existsSync(startedFile); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(existsSync(startedFile), true, "子进程已启动后才发停止请求");
    const current = runtime.service.getRun("local-owner", runId);
    runtime.service.cancelRun("local-owner", runId, { commandId: cmd(), expectedRevision: current.revision });
    await runtime.worker!.pollOnce();
    await pending;
    const attempt = attemptsFor(runtime.database, runId).at(-1)!;
    const receipt = runtime.database.prepare("SELECT exit_kind FROM production_attempt_outputs WHERE attempt_id=?").get(attempt.id) as { exit_kind: string };
    assert.equal(receipt.exit_kind, "terminated", "停止请求必须到达正在运行的子进程");
    assert.equal(runtime.service.getRun("local-owner", runId).state, "cancelled");
    assert.equal(runtime.service.getRun("local-owner", runId).outputRevisions.length, 0);
  } finally {
    await runtime.close();
    await rm(assets.directory, { recursive: true, force: true });
  }
});


it("C1 审计：关闭装配等待异步端口清理后再关闭 SQLite", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-close-port-"));
  let cleanupDone = false;
  let databaseStayedOpen = false;
  const runtime = await buildRuntime(directory, staticClock, (blobs, db) => {
    const port = new LocalRenderPort(db, blobs, staticClock, { workRoot: path.join(directory, "media-work") });
    port.close = async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      databaseStayedOpen = db.open;
      cleanupDone = true;
    };
    return port;
  });
  try {
    await runtime.close();
    assert.equal(cleanupDone, true, "异步端口清理不能 fire-and-forget");
    assert.equal(databaseStayedOpen, true, "清理期间 SQLite 必须仍然可用");
  } finally {
    await new Promise(resolve => setTimeout(resolve, 30));
    await rm(directory, { recursive: true, force: true });
  }
});


it("C1 审计：历史 ¥0 HTTP prepare 回执仍可重放，不重复探测或创建提案", async () => {
  const assets = await prepareAssets();
  const originalPath = process.env.PATH;
  const ffprobe = (await run("which", ["ffprobe"])).stdout.trim();
  const trace = path.join(assets.directory, "probe-count.log");
  const wrapper = path.join(assets.directory, "ffprobe");
  writeFileSync(wrapper, `#!/bin/sh\nprintf 'probe\\n' >> '${trace}'\nexec '${ffprobe}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  process.env.PATH = `${assets.directory}:${originalPath}`;
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) => new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot }));
  try {
    const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "准备重放" }).conversation;
    const work = stageWork(runtime, conversation.id, "准备重放视频");
    const clip = mediaRevision(runtime, conversation.id, assets.clipA, 1200);
    const request = { commandId: cmd(), spec: renderIntent(work, [clip]) };
    const historical = historicalLocalProposal(runtime, conversation.id, request.spec);
    storeCommandReceipt(runtime.database, staticClock(), { ownerId: "local-owner", operation: "prepareProposal", targetId: conversation.id, commandId: request.commandId }, request, historical);
    writeFileSync(trace, "");
    const first = await runtime.service.prepareProposal("local-owner", conversation.id, request);
    assert.equal(first.replayed, true);
    assert.equal(first.proposal.id, historical.id);
    const before = readFileSync(trace, "utf8");
    const replay = await runtime.service.prepareProposal("local-owner", conversation.id, request);
    assert.equal(replay.replayed, true);
    assert.equal(replay.proposal.id, first.proposal.id);
    assert.equal(readFileSync(trace, "utf8"), before, "重放不应再启动 ffprobe");
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM proposals").get() as { n: number }).n, 1, "历史回执读取不新造提案");
    assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM authorizations").get() as { n: number }).n, 0);
  } finally {
    process.env.PATH = originalPath;
    await runtime.close(); await rm(assets.directory, { recursive: true, force: true });
  }
});

it("T3 来源回归：A/B/A 合成、成片再合成与同图依赖输出均继承原来源", async () => {
  const assets = await prepareAssets();
  const runtime = await buildRuntime(assets.directory, staticClock, (blobs, db) => new LocalRenderPort(db, blobs, staticClock, { workRoot: assets.workRoot }));
  try {
    const conversation = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "来源继承" }).conversation;
    const work = stageWork(runtime, conversation.id, "来源继承视频");
    const a = mediaRevision(runtime, conversation.id, assets.clipA, 1200);
    const b = mediaRevision(runtime, conversation.id, assets.clipB, 800);
    for (const [ref, assetId] of [[a, "A"], [b, "B"]] as const) {
      const revision = runtime.service.readRevision("local-owner", ref.artifactId, ref.revisionId);
      assert.equal(revision.content.format, "media");
      if (revision.content.format !== "media") throw new Error("fixture missing media");
      recordBlobSources(runtime.database, revision.content.blobId, [{ provider: "pexels", assetId,
        sourceUrl: `https://www.pexels.com/video/${assetId}/`, creatorName: assetId, creatorUrl: "https://www.pexels.com/@a/",
        licenseUrl: "https://www.pexels.com/license/", acquiredAt: staticClock() }]);
    }
    const intents = [renderIntent(work, [a, b, a])];
    for (let stage = 0; stage < 3; stage++) {
      const runId = await acceptRender(runtime, conversation.id, intents[stage]!);
      for (let i = 0; i < 8; i++) await runtime.worker!.pollOnce();
      const result = runtime.service.getRun("local-owner", runId);
      assert.equal(result.state, "succeeded");
      const output = result.outputRevisions.at(-1)!;
      const revision = runtime.service.readRevision("local-owner", output.artifactId, output.revisionId);
      if (revision.content.format !== "media") throw new Error("result missing media");
      assert.deepEqual(revision.content.sources?.map(source => source.assetId), ["A", "B"]);
      assert.deepEqual(blobSources(runtime.database, revision.content.blobId).map(source => source.assetId), ["A", "B"]);
      if (stage === 0) intents.push(renderIntent(work, [{ ...output, digest: revision.digest }, a]));
      if (stage === 1) {
        const chain = renderIntent(work, [a, b]);
        const first = chain.operations[0]!;
        chain.operations.push({ ...first, operationId: "render-again", outputSlot: "final-again", inputs: [
          { kind: "operation_output", producerOperationId: "render", outputSlot: "final" },
          { kind: "artifact_revision", ...a },
        ] });
        chain.finalOutput = { operationId: "render-again", outputSlot: "final-again" };
        intents.push(chain);
      }
    }
  } finally { await runtime.close(); await rm(assets.directory, { recursive: true, force: true }); }
});

it("ISS-13 容许容器平均帧率微差，同时要求标称帧率与平均帧率都匹配", () => {
  for (const value of [23.98, 23.999, 24, 24.001, 24.02]) {
    assert.ok(isMatchingFrameRate({ nominalFrameRate: value, frameRate: value }, 24));
  }
  for (const avg of [23.5,24.5]) assert.ok(isMatchingFrameRate({ nominalFrameRate: 24, frameRate: avg }, 24));
  for (const nominal of [15,23.94,24.06,30,null]) assert.equal(isMatchingFrameRate({ nominalFrameRate: nominal, frameRate: 24 }, 24), false);
  for (const avg of [15,23.499,24.501,30,null]) assert.equal(isMatchingFrameRate({ nominalFrameRate: 24, frameRate: avg }, 24), false);
});
