import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime, type AgentRuntimeOptions } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { runLocalMediaReview, type ReviewMediaResult } from "../src/server/agent/director/media-review.js";
import {
  assessCandidateReviewIntent,
  assessMediaReadIntent,
  forbidsExtraPaidProduction,
  isTranscriptInspectionAuthorized,
} from "../src/server/agent/director/review-intent.js";
import { hasExplicitFlowEditInstruction } from "../src/server/agent/flow-edit-intent.js";
import type { LocalLibraryReuseResult } from "../src/server/agent/library-reuse.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";
import type { RequestContext } from "../src/shared/agent/ports.js";

const runExec = promisify(execFile);
const ownerId = "local-owner";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let seq = 0;
const cmd = () => `cand-rev-${++seq}`;
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const FAUX_TEXT_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "candidate-review-test",
  },
  name: "Faux 文本模型",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 Faux 文本",
  isDefault: true,
};

type ToolPart = { type: string; text?: string; data?: string; mimeType?: string };
type CapturedToolResult = { isError: boolean; parts: ToolPart[] };

function lastToolResult(ctx: TranscriptContext): CapturedToolResult {
  const result = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
  return { isError: result.isError, parts: result.content as ToolPart[] };
}

function textsOf(parts: readonly ToolPart[]): string[] {
  return parts.filter(p => p.type === "text").map(p => p.text ?? "");
}

function imagesOf(parts: readonly ToolPart[]): ToolPart[] {
  return parts.filter(p => p.type === "image");
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const pending = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

async function until(condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(25);
  }
}

async function sendTurn(
  runtime: AgentRuntime,
  conversationId: string,
  text: string,
  steps: FauxResponseStep[],
  extra: Record<string, unknown> = {},
): Promise<string> {
  runtime.host.faux!.setResponses(steps);
  const sent = await runtime.service.sendMessage(ownerId, conversationId, {
    commandId: cmd(),
    text,
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    ...extra,
  });
  await waitIdle(runtime, conversationId);
  const req = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").get(sent.receipt.requestId) as { state: string };
  assert.equal(req.state, "completed", `请求应完成: ${text}`);
  return sent.receipt.requestId;
}

async function makeSolidVideo(
  file: string,
  opts: { color: string; durationSec: number; freqHz: number; width?: number; height?: number },
): Promise<void> {
  const w = opts.width ?? 320;
  const h = opts.height ?? 180;
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${opts.color}:s=${w}x${h}:r=15:d=${opts.durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${opts.freqHz}:sample_rate=48000:duration=${opts.durationSec}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
    file,
  ]);
}

async function makeThreeShotMainVideo(file: string): Promise<void> {
  // 15s 三镜独立成片：0-9s 青蓝（林小禾）、9-13s 橙色（错角色待替换）、13-15s 青蓝（林小禾），配连续 440Hz 原声。
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x0b7285:s=320x180:r=15:d=9",
    "-f", "lavfi", "-i", "color=c=0xe67700:s=320x180:r=15:d=4",
    "-f", "lavfi", "-i", "color=c=0x0b7285:s=320x180:r=15:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=15",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
    file,
  ]);
}

async function seedMediaArtifact(
  runtime: AgentRuntime,
  blobs: ProductionBlobs,
  conversationId: string,
  file: string,
  durationMs: number,
  options: {
    title: string;
    workId?: string | null;
    createdAt: string;
    originKind?: "user_upload" | "library_import" | "production_output";
  },
): Promise<{ artifactId: string; revisionId: string; blobId: string; digest: string }> {
  const bytes = await readFile(file);
  const blob = blobs.persist(ownerId, conversationId, bytes, "video/mp4", durationMs);
  const content = { format: "media" as const, blobId: blob.id, mimeType: "video/mp4" as const, durationMs };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const db = runtime.database;
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'video', ?,?,1,?,?,?)`,
  ).run(
    artifactId,
    conversationId,
    ownerId,
    options.title,
    options.workId ?? null,
    revisionId,
    nextSeq(db, "artifacts", conversationId),
    options.createdAt,
    options.createdAt,
  );
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at)
     VALUES(?,?,1,NULL,?,?,?,?)`,
  ).run(revisionId, artifactId, options.originKind ?? "user_upload", digestOf(content), canonicalJson(content), options.createdAt);
  return { artifactId, revisionId, blobId: blob.id, digest: blob.digest };
}

async function seedHistoricalFlowRawCandidate(
  runtime: AgentRuntime,
  opts: {
    conversationId: string;
    workId: string;
    workTitle: string;
    artifactTitle: string;
    promptText: string;
    filePath: string;
    durationMs: number;
    createdAt: string;
  },
): Promise<{ artifactId: string; revisionId: string; blobId: string }> {
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const snapId = newAgentId("snp");
  const propId = newAgentId("prop");
  const runId = newAgentId("run");
  const artifactId = newAgentId("art");
  const revId = newAgentId("rev");
  const opSpec = {
    operationId: "flow-shot-1",
    outputSlot: "out-1",
    kind: "video",
    model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "flow-c1", configurationRevisionId: "flow-cfg1" },
    inputs: [{ kind: "text", text: opts.promptText }],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    parameters: { durationSeconds: Math.round(opts.durationMs / 1000), aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
  };
  const snapSpec = {
    type: "paid_production",
    workId: opts.workId,
    title: opts.workTitle,
    requestSource: { requestId: newAgentId("req"), messageId: newAgentId("msg") },
    scope: opts.workTitle,
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [opSpec],
    finalOutput: { operationId: opSpec.operationId, outputSlot: "out-1" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  const rSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id = ?").pluck().get(opts.conversationId) as number);
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapId, JSON.stringify(snapSpec), digestOf(snapSpec), opts.createdAt);
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','Flow 积分','2099-01-01T00:00:00.000Z',1,?,?,?)")
    .run(propId, opts.conversationId, ownerId, digestOf({ propId }), JSON.stringify(snapSpec), rSeq, opts.createdAt, opts.createdAt);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)")
    .run(runId, ownerId, opts.conversationId, opts.workId, snapId, propId, opts.workTitle, rSeq, opts.createdAt, opts.createdAt);

  const bytes = await readFile(opts.filePath);
  const blob = blobs.persist(ownerId, opts.conversationId, bytes, "video/mp4", opts.durationMs);
  db.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(opts.createdAt, blob.id);
  const content = { format: "media" as const, blobId: blob.id, mimeType: "video/mp4" as const, durationMs: opts.durationMs };
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'video', ?,?,1,?,?,?)`,
  ).run(artifactId, opts.conversationId, ownerId, opts.artifactTitle, opts.workId, revId, nextSeq(db, "artifacts", opts.conversationId), opts.createdAt, opts.createdAt);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at)
     VALUES(?,?,1,?,'production_output',?,?,?)`,
  ).run(revId, artifactId, runId, digestOf(content), canonicalJson(content), opts.createdAt);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, opSpec.operationId, JSON.stringify(opSpec), blob.id, revId);
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'observed','succeeded',0,0,1)")
    .run(newAgentId("att"), runId, opSpec.operationId, newAgentId("ri"));
  return { artifactId, revisionId: revId, blobId: blob.id };
}

async function sampleRegionMeanRgb(
  file: string,
  timeSec: number,
  crop: { w: number; h: number; x: number; y: number },
): Promise<{ r: number; g: number; b: number; maxLuma: number }> {
  const { stdout } = await runExec("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-ss", String(timeSec),
    "-i", file,
    "-frames:v", "1",
    "-vf", `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`,
    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
  const buf = stdout as unknown as Buffer;
  const pixels = Math.floor(buf.length / 3);
  assert.ok(pixels > 0, "裁剪采样应返回非空像素");
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let maxLuma = 0;
  for (let i = 0; i < pixels * 3; i += 3) {
    const r = buf[i]!;
    const g = buf[i + 1]!;
    const b = buf[i + 2]!;
    sumR += r;
    sumG += g;
    sumB += b;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    if (luma > maxLuma) maxLuma = luma;
  }
  return { r: sumR / pixels, g: sumG / pixels, b: sumB / pixels, maxLuma };
}

test("1. 候选比对授权、禁止重生成与直接修好发我：正负语义分离且不扩权", () => {
  // 虚构人物与虚构项目，复现首轮与次轮真实语句结构。
  const turn1 =
    "你看下33秒到37秒的角色和其他出境的角色不一样，这个地方要修的。请对照前后出镜，把这一镜换成同一个林小禾。"
    + "优先在作品库里找我们上次做青岚玻璃工坊导览时拍好的同场景口播备选，直接复用。"
    + "可以用这段、前后对照镜头和本片备选的必要画面、对白片段给当前模型核对。"
    + "保留原配音、配乐、字幕和其它镜头，口型要对，修好给我新片，旧版保留。不要重新生成素材。";

  const turn2 =
    "你刚找到的这两条口播都可以直接取用，允许把它们和旧片相关段的必要画面、对白交给当前模型比对。"
    + "哪条更像前后的林小禾就用哪条，按刚才的要求直接修好发我。";

  // 首轮验证：禁止重生成、正向编辑、主片 33–37s+对照上下文、候选画面与对白均放行。
  assert.equal(forbidsExtraPaidProduction(turn1), true);
  assert.equal(hasExplicitFlowEditInstruction(turn1), true);
  const t1Video = assessMediaReadIntent(turn1, "video");
  assert.equal(t1Video.restricted, false);
  assert.equal(t1Video.requested, true);
  assert.equal(t1Video.ambiguousTime, false);
  assert.deepEqual(t1Video.allowedRangesMs, [{ startMs: 33_000, endMs: 37_000 }]);
  assert.equal(t1Video.allowComparisonContext, true);
  assert.equal(isTranscriptInspectionAuthorized(turn1).allowed, true);
  assert.deepEqual(assessCandidateReviewIntent(turn1), {
    restricted: false,
    visualAllowed: true,
    transcriptAllowed: true,
  });

  // 次轮验证：正向编辑（“按刚才的要求直接修好发我”）、主片/候选画面与对白均放行。
  assert.equal(hasExplicitFlowEditInstruction(turn2), true);
  const t2Video = assessMediaReadIntent(turn2, "video");
  assert.equal(t2Video.restricted, false);
  assert.equal(t2Video.requested, true);
  assert.equal(t2Video.ambiguousTime, false);
  assert.equal(isTranscriptInspectionAuthorized(turn2).allowed, true);
  assert.deepEqual(assessCandidateReviewIntent(turn2), {
    restricted: false,
    visualAllowed: true,
    transcriptAllowed: true,
  });

  // forbidsExtraPaidProduction 正反例（避免误伤“不要生成配乐/多版本”或跨分句否定）
  for (const forbid of [
    "不要重新生成素材。",
    "别重新生成，直接用作品库里已有的。",
    "不要再搜素材或生成音视频。",
    "不要再生成新镜头。",
    "不用重新拍了，复用旧片。",
    "不再生成。",
    "Please don't regenerate new clips.",
  ]) {
    assert.equal(forbidsExtraPaidProduction(forbid), true, `应拦重生成/追加付费: ${forbid}`);
  }
  for (const allowGen of [
    "只做一版，不要生成三个版本。",
    "用 Flow 生成一条 10 秒视频，不要生成配乐和字幕。",
    "不要重新生成配乐，帮我生成视频。",
    "不要把片头剪了，重新生成第一镜。",
    "不要把原声去掉再生成。",
    "他说“不要重新生成素材”。",
  ]) {
    assert.equal(forbidsExtraPaidProduction(allowGen), false, `不得误拦合法生成: ${allowGen}`);
  }

  // hasExplicitFlowEditInstruction “直接修好发我” 正反例
  for (const okEdit of [
    "按刚才的要求直接修好发我。",
    "直接修好发我",
    "改好后直接发我吧",
    "按前面的要求修好出片",
  ]) {
    assert.equal(hasExplicitFlowEditInstruction(okEdit), true, `应放行明确直接修好指令: ${okEdit}`);
  }
  for (const noEdit of [
    "不要修好发我。",
    "先别直接修好发我。",
    "确认后再修好发我。",
    "等我确认再修好发我。",
    "直接修好发我吗？",
    "要不要直接修好发我",
    "他说直接修好发我。",
    "只看看，先别修。",
  ]) {
    assert.equal(hasExplicitFlowEditInstruction(noEdit), false, `必须拦截否定/延后/疑问/转述: ${noEdit}`);
  }

  // 候选画面与对白授权分离：只看画面 / 只核对对白 / 仅看主片不扩权到备选 / 禁外发 / 单点只读 / 单数“它”防误串。
  assert.deepEqual(
    assessCandidateReviewIntent("允许把这两条备选的画面发给当前模型比对，对白不要发。"),
    { restricted: false, visualAllowed: true, transcriptAllowed: false },
  );
  assert.deepEqual(
    assessCandidateReviewIntent("允许把这两条备选的画面发给当前模型比对，保留原配音和对白。"),
    { restricted: false, visualAllowed: true, transcriptAllowed: false },
  );
  assert.deepEqual(
    assessCandidateReviewIntent("核对一下这两条备选的对白，画面不要看。"),
    { restricted: false, visualAllowed: false, transcriptAllowed: true },
  );

  for (const noCandidateCompare of [
    "请看第 33 秒到 37 秒的画面，顺便复用昨天那条备选换掉这段。",
    "请对照前后出镜，把这一镜换成作品库里昨天那条备选。",
    "请看旧片第 33 秒的画面，检查一下它的角色是不是换了，顺便复用昨天那条备选。",
    "复用昨天的那两条备选，直接换上。",
    "他说“允许把这两条备选的画面和对白交给当前模型比对”。",
  ]) {
    const res = assessCandidateReviewIntent(noCandidateCompare);
    assert.equal(res.visualAllowed, false, `未明确授权看备选画面时不得放行: ${noCandidateCompare}`);
    assert.equal(res.transcriptAllowed, false, `未明确授权核对备选对白时不得放行: ${noCandidateCompare}`);
  }

  for (const restrictedCand of [
    "不要外发，本地对比这两条备选的画面和对白。",
    "不要把它们和旧片相关段的必要画面、对白交给当前模型比对。",
    "不允许把它们和旧片相关段的必要画面、对白交给当前模型比对。",
    "只看旧片第 33 秒这一帧，别看备选。",
    "只看主片 33-37 秒，顺便复用昨天那条备选。",
  ]) {
    const res = assessCandidateReviewIntent(restrictedCand);
    assert.equal(res.restricted, true, `必须识别候选/外发/只看主片限制: ${restrictedCand}`);
    assert.equal(res.visualAllowed, false);
    assert.equal(res.transcriptAllowed, false);
  }
});

test("2. BusinessTools 候选授权生命周期、内部 candidateReview 透传、同作品无关项与跨轮零扩权", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-cand-tools-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const mainFile = path.join(dir, "main.mp4");
  const candFile = path.join(dir, "cand.mp4");
  const otherFile = path.join(dir, "other.mp4");
  await makeThreeShotMainVideo(mainFile);
  await makeSolidVideo(candFile, { color: "0x0b7285", durationSec: 6, freqHz: 520 });
  await makeSolidVideo(otherFile, { color: "0x495057", durationSec: 6, freqHz: 600 });

  let now = "2026-12-16T08:00:00.000Z";
  runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => now,
    catalog: () => ({}),
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;

  // 昨日会话 A：源视频候选
  const convA = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "昨日拍摄" }).conversation.id;
  const workA = createWork(db, now, { ownerId, conversationId: convA }, "青岚玻璃工坊导览").id;
  const histCand = await seedMediaArtifact(runtime, blobs, convA, candFile, 6000, {
    title: "青岚玻璃工坊口播备选甲",
    workId: workA,
    createdAt: "2026-12-16T09:00:00.000Z",
  });

  // 今日会话 B：无 workId 独立主片、同会话无关视频、以及更早回合遗留的 library_import
  now = "2026-12-17T10:00:00.000Z";
  const convB = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "今日返修" }).conversation.id;
  const mainVideo = await seedMediaArtifact(runtime, blobs, convB, mainFile, 15_000, {
    title: "玻璃工坊导览旧片",
    workId: null,
    createdAt: now,
  });
  const unrelatedVideo = await seedMediaArtifact(runtime, blobs, convB, otherFile, 6000, {
    title: "同会话无关样片",
    workId: null,
    createdAt: now,
  });
  const staleImport = await seedMediaArtifact(runtime, blobs, convB, otherFile, 6000, {
    title: "上轮遗留导入",
    workId: null,
    createdAt: now,
    originKind: "library_import",
  });

  // 另建带 workId 的会话 B2 验证“同作品其他无关条目绝不扩权”
  const convB2 = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "同作品隔离" }).conversation.id;
  const workB2 = createWork(db, now, { ownerId, conversationId: convB2 }, "同作品返修").id;
  const workMainVideo = await seedMediaArtifact(runtime, blobs, convB2, mainFile, 15_000, {
    title: "同作品主片",
    workId: workB2,
    createdAt: now,
  });
  const sameWorkOther = await seedMediaArtifact(runtime, blobs, convB2, otherFile, 6000, {
    title: "同作品无关镜头",
    workId: workB2,
    createdAt: now,
  });

  const recordedReviewCalls: Array<{ artifactId: string; revisionId: string; candidateReview: boolean | undefined; includeAsr: boolean | undefined }> = [];
  let transcribeCount = 0;
  const fakeTranscribe = async () => {
    transcribeCount += 1;
    return {
      words: [
        { text: "工坊", offsetMs: 1000, durationMs: 400 },
        { text: "透明", offsetMs: 1500, durationMs: 400 },
        { text: "产线", offsetMs: 2000, durationMs: 400 },
      ],
      starts: [1000],
      ends: [2400],
    };
  };

  const tools = new BusinessTools(
    db,
    () => now,
    () => ({}),
    undefined,
    blobs,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    fakeTranscribe,
    async (rDb, rBlobs, rCtx, rInput, rOpts) => {
      recordedReviewCalls.push({
        artifactId: rInput.artifactId,
        revisionId: rInput.revisionId,
        candidateReview: rOpts?.candidateReview,
        includeAsr: rInput.includeAsr,
      });
      return runLocalMediaReview(rDb, rBlobs, rCtx, rInput, rOpts);
    },
  );

  const seedRunningRequest = (
    conversationId: string,
    text: string,
    target: { artifactId: string; revisionId: string; workId: string | null } | null,
  ): RequestContext => {
    const requestId = newAgentId("req");
    const messageId = newAgentId("msg");
    const qSeq = (db.prepare("SELECT COALESCE(MAX(queue_seq),0)+1 FROM requests WHERE conversation_id = ?").pluck().get(conversationId) as number);
    db.prepare(
      `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,mode,queue_seq,text,target_json,state,execution_epoch,stop_requested,delivery_closed,created_at,updated_at)
       VALUES(?,?,?,?,?,'new',?,?,?, 'running', 1, 0, 0, ?, ?)`,
    ).run(requestId, conversationId, ownerId, cmd(), messageId, qSeq, text, target ? JSON.stringify(target) : null, now, now);
    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,'user','feedback','completed',?,?,?, ?, ?, ?)`,
    ).run(
      messageId, conversationId, ownerId, requestId, text,
      target ? JSON.stringify(target) : null,
      JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] }),
      nextSeq(db, "messages", conversationId), now, now,
    );
    return {
      actorId: ownerId,
      conversationId,
      requestId,
      executionEpoch: 1,
      toolCallId: newAgentId("tc"),
      target,
      actionSourceMessageId: messageId,
    } as unknown as RequestContext;
  };

  const histCandRef = {
    kind: "artifact_revision" as const,
    artifactId: histCand.artifactId,
    revisionId: histCand.revisionId,
  };

  // A) 无 workId 绑定主片 + 9-13s + 明确同意看备选画面和对白：
  const req1Ctx = seedRunningRequest(
    convB,
    "你看下 9 秒到 13 秒的角色和其他出镜的角色不一样，这个地方要修的。优先在作品库里复用「青岚玻璃工坊口播备选甲」。可以用这段、前后对照镜头和本片备选的必要画面、对白片段给当前模型核对。",
    { artifactId: mainVideo.artifactId, revisionId: mainVideo.revisionId, workId: null },
  );
  const imported = await tools.importLibraryAsset(req1Ctx, { ref: histCandRef, query: "青岚玻璃工坊口播备选甲" });
  assert.equal(imported.imported, true);
  assert.equal(imported.inOriginalConversation, false);

  // 主片仍严守 9-13s：rangePlan 有 9-13s、越界帧被拒、reviewMedia 不传 candidateReview。
  assert.deepEqual(tools.resolveVideoRangePlan(req1Ctx, mainVideo.artifactId, mainVideo.revisionId), {
    ranges: [{ startMs: 9000, endMs: 13_000 }],
    allowComparisonContext: true,
  });
  await assert.rejects(
    () => tools.readArtifact(req1Ctx, { artifactId: mainVideo.artifactId, revisionId: mainVideo.revisionId, frameTimesMs: [2000] }),
    /超出本轮明确指定的画面时间或区间/,
  );
  await tools.reviewMedia(req1Ctx, { artifactId: mainVideo.artifactId, revisionId: mainVideo.revisionId, rangeMs: { startMs: 9000, endMs: 13_000 }, includeAsr: true });
  assert.equal(recordedReviewCalls.at(-1)?.candidateReview, undefined, "主片绝不得传入 candidateReview=true");

  // 核准候选（6s）：放行 target 绑定、跳过主片 9-13s 限制（rangePlan=undefined + 可指定 1.5s/4.5s 帧）、reviewMedia 透传 candidateReview=true 且识音成功。
  assert.equal(tools.resolveVideoRangePlan(req1Ctx, imported.artifactId, imported.revisionId), undefined);
  await tools.readArtifact(req1Ctx, { artifactId: imported.artifactId, revisionId: imported.revisionId, frameTimesMs: [1500, 4500] });
  const candReview = await tools.reviewMedia(req1Ctx, { artifactId: imported.artifactId, revisionId: imported.revisionId, includeAsr: true });
  assert.equal(recordedReviewCalls.at(-1)?.candidateReview, true, "核准候选在获对白授权时必须传入 candidateReview=true");
  assert.equal(candReview.result.speech.status, "transcribed", "6s 候选跳过主片 9-13s 后应成功完成 ASR 识音");

  // 同会话无关视频与历史遗留 library_import 不在本请求核准集合内，一律被 target 绑定拦截！
  await assert.rejects(
    () => tools.readArtifact(req1Ctx, { artifactId: unrelatedVideo.artifactId, revisionId: unrelatedVideo.revisionId }),
    /另一份产物/,
  );
  await assert.rejects(
    () => tools.readArtifact(req1Ctx, { artifactId: staleImport.artifactId, revisionId: staleImport.revisionId }),
    /另一份产物/,
  );
  await assert.rejects(
    () => tools.reviewMedia(req1Ctx, { artifactId: staleImport.artifactId, revisionId: staleImport.revisionId, includeAsr: true }),
    /另一份产物/,
  );

  // B) 生命周期严格绑定本轮 request：结束 req1 并开启新请求 req2（未再次 import_library_asset），已落库的 imported 立即失去候选例外。
  db.prepare("UPDATE requests SET state = 'completed' WHERE id = ?").run(req1Ctx.requestId);
  const req2Ctx = seedRunningRequest(
    convB,
    "可以看旧片 9 秒到 13 秒的画面，顺便看看本片备选画面",
    { artifactId: mainVideo.artifactId, revisionId: mainVideo.revisionId, workId: null },
  );
  await assert.rejects(
    () => tools.readArtifact(req2Ctx, { artifactId: imported.artifactId, revisionId: imported.revisionId }),
    /另一份产物/,
    "新请求未经真实 import_library_asset 核准时，旧请求导入的 library_import 绝不继承候选例外",
  );

  // C) 仅授权看备选画面、禁止/未授权备选对白：readArtifact 放行，reviewMedia(includeAsr=true) 不启动 ASR 且返回 not_authorized。
  const req3Ctx = seedRunningRequest(
    convB,
    "你看下 9 秒到 13 秒的画面。复用「青岚玻璃工坊口播备选甲」，允许把本片备选的画面发给当前模型比对，对白不要发。",
    { artifactId: mainVideo.artifactId, revisionId: mainVideo.revisionId, workId: null },
  );
  const idempotentImport = await tools.importLibraryAsset(req3Ctx, { ref: histCandRef, query: "青岚玻璃工坊口播备选甲" });
  assert.equal(idempotentImport.reusedExisting, true);
  assert.equal(idempotentImport.revisionId, imported.revisionId);
  await tools.readArtifact(req3Ctx, { artifactId: idempotentImport.artifactId, revisionId: idempotentImport.revisionId, frameTimesMs: [2000] });
  const asrCountBefore = transcribeCount;
  const visualOnlyReview = await tools.reviewMedia(req3Ctx, {
    artifactId: idempotentImport.artifactId,
    revisionId: idempotentImport.revisionId,
    includeAsr: true,
  });
  assert.equal(visualOnlyReview.result.speech.status, "not_authorized");
  assert.equal(visualOnlyReview.privateEditMedia, false);
  assert.equal(transcribeCount, asrCountBefore, "未授权备选对白时严禁启动 ASR");

  // D) 同作品其他无关条目绝不扩权：convB2 绑定 workB2，导入 histCand 到 workB2 后，sameWorkOther 仍受主片 9-13s 限制且不传 candidateReview。
  const req4Ctx = seedRunningRequest(
    convB2,
    "你看下 9 秒到 13 秒的角色不一样，复用「青岚玻璃工坊口播备选甲」。可以用这段和本片备选的必要画面、对白片段给当前模型核对。",
    { artifactId: workMainVideo.artifactId, revisionId: workMainVideo.revisionId, workId: workB2 },
  );
  const workCand = await tools.importLibraryAsset(req4Ctx, { ref: histCandRef, query: "青岚玻璃工坊口播备选甲", workId: workB2 });
  assert.equal(workCand.imported, true);
  assert.equal(histCand.blobId, workCand.blobId);
  await tools.readArtifact(req4Ctx, { artifactId: workCand.artifactId, revisionId: workCand.revisionId, frameTimesMs: [2000] });
  await assert.rejects(
    () => tools.readArtifact(req4Ctx, { artifactId: sameWorkOther.artifactId, revisionId: sameWorkOther.revisionId, frameTimesMs: [2000] }),
    /超出本轮明确指定的画面时间或区间/,
    "同作品其他无关条目绝不得共享候选时间窗豁免",
  );
  await tools.reviewMedia(req4Ctx, { artifactId: sameWorkOther.artifactId, revisionId: sameWorkOther.revisionId, includeAsr: true });
  assert.equal(recordedReviewCalls.at(-1)?.candidateReview, undefined, "同作品无关条目绝不得传入 candidateReview=true");

  // E) 同作品仅授权看主片、未授权看备选时，新导入的候选视频仍不得通过 readArtifact 外发看帧。
  const req5Ctx = seedRunningRequest(
    convB2,
    "看看旧片画面。复用「青岚玻璃工坊口播备选甲」。",
    { artifactId: workMainVideo.artifactId, revisionId: workMainVideo.revisionId, workId: workB2 },
  );
  const reusedWorkCand = await tools.importLibraryAsset(req5Ctx, { ref: histCandRef, query: "青岚玻璃工坊口播备选甲", workId: workB2 });
  assert.equal(reusedWorkCand.reusedExisting, true);
  await assert.rejects(
    () => tools.readArtifact(req5Ctx, { artifactId: reusedWorkCand.artifactId, revisionId: reusedWorkCand.revisionId }),
    /未明确授权向模型外发查看该备选画面/,
    "即使同作品且允许看主片，未授权看备选时也禁止 read_artifact 读取该候选帧",
  );
});

test("3. 真实 Pi 端到端接线回归：首轮双候选本地复用→查帧与对白→拒重生成→FFmpeg局改保音补硬字→次轮直接修好发我", { timeout: 180_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-cand-e2e-"));
  const asrHome = path.join(dir, "asr-home");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");

  // 本地受控 ASR stub：按输入媒体时长区分 15s 主片（9-13s 口播）与 6s 候选（1-5s 口播），验证真实单并发识音链路。
  const stubPython = `#!/bin/sh
echo '{"words":[{"text":"透明","offsetMs":1200,"durationMs":400},{"text":"玻璃","offsetMs":1700,"durationMs":400},{"text":"产线","offsetMs":2200,"durationMs":450},{"text":"炉温","offsetMs":2800,"durationMs":450},{"text":"稳定","offsetMs":3400,"durationMs":450},{"text":"透明","offsetMs":9500,"durationMs":400},{"text":"产线","offsetMs":10100,"durationMs":450},{"text":"炉温","offsetMs":10800,"durationMs":450},{"text":"稳定","offsetMs":11500,"durationMs":450}],"starts":[1200,9500],"ends":[3850,11950]}'
exit 0
`;
  await writeFile(path.join(asrHome, "bin", "python"), stubPython, { mode: 0o755 });

  const savedAsrHome = process.env.FRAME_ASR_HOME;
  process.env.FRAME_ASR_HOME = asrHome;
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    if (savedAsrHome === undefined) delete process.env.FRAME_ASR_HOME;
    else process.env.FRAME_ASR_HOME = savedAsrHome;
    await rm(dir, { recursive: true, force: true });
  });

  const mainFile = path.join(dir, "main-15s.mp4");
  const candWrongFile = path.join(dir, "cand-wrong-6s.mp4");
  const candMatchFile = path.join(dir, "cand-match-6s.mp4");
  const unrelatedFile = path.join(dir, "unrelated-6s.mp4");
  await makeThreeShotMainVideo(mainFile);
  await makeSolidVideo(candWrongFile, { color: "0x7048e8", durationSec: 6, freqHz: 660 });
  await makeSolidVideo(candMatchFile, { color: "0x0b7285", durationSec: 6, freqHz: 520 });
  await makeSolidVideo(unrelatedFile, { color: "0x868e96", durationSec: 6, freqHz: 700 });

  let now = "2026-12-16T08:00:00.000Z";
  const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
  const flowModel = flowVideoBinding(flowProfile, "e2e-flow");
  const catalog: QuoteCatalog = {
    "render:mixed_concat": mixedRenderCatalogEntry(),
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
  };
  const workRoot = path.join(dir, "worker");
  runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => now,
    media: {
      autoStart: true,
      factory: (db, blobs) => {
        const localRender = new LocalRenderPort(db, blobs, () => now, { workRoot });
        return {
          port: new RealMediaGateway(localRender, { resolveProviderPort: () => null, clock: () => now }),
          catalog: () => catalog,
          models: () => [],
        };
      },
    },
  });

  // 昨日会话 A：虚构项目「青岚玻璃工坊导览」下的两条同源 Flow 原片备选（一条紫衣错角、一条青蓝同造型匹配）
  const convA = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "青岚玻璃工坊导览" }).conversation.id;
  const workA = createWork(runtime.database, now, { ownerId, conversationId: convA }, "青岚玻璃工坊导览").id;
  await seedHistoricalFlowRawCandidate(runtime, {
    conversationId: convA,
    workId: workA,
    workTitle: "青岚玻璃工坊导览",
    artifactTitle: "工坊口播备选甲",
    promptText: "青岚玻璃工坊导览同场景口播备选甲",
    filePath: candWrongFile,
    durationMs: 6000,
    createdAt: "2026-12-16T08:30:00.000Z",
  });
  await seedHistoricalFlowRawCandidate(runtime, {
    conversationId: convA,
    workId: workA,
    workTitle: "青岚玻璃工坊导览",
    artifactTitle: "工坊口播备选乙",
    promptText: "青岚玻璃工坊导览同场景口播备选乙",
    filePath: candMatchFile,
    durationMs: 6000,
    createdAt: "2026-12-16T08:40:00.000Z",
  });

  // 今日会话 B：无 workId 的独立旧成片 + 同会话无关样片 + 接收输出的新工作项
  now = "2026-12-17T10:00:00.000Z";
  const convB = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "玻璃工坊成片返修" }).conversation.id;
  const oldVideo = await seedMediaArtifact(runtime, runtime.production!.blobs, convB, mainFile, 15_000, {
    title: "玻璃工坊导览终版",
    workId: null,
    createdAt: now,
  });
  const unrelatedInB = await seedMediaArtifact(runtime, runtime.production!.blobs, convB, unrelatedFile, 6000, {
    title: "无关测试片",
    workId: null,
    createdAt: now,
  });
  const patchWorkId = createWork(runtime.database, now, { ownerId, conversationId: convB }, "玻璃工坊导览返修").id;

  // —— 回合 1：完整首轮委托（提意见绑定无 workId 旧片，要求 9-13s 换角、作品库找两条同源备选比对、保声保硬字、禁止重新生成素材）——
  const turn1Prompt =
    "你看下9秒到13秒的角色和其他出境的角色不一样，这个地方要修的。请对照前后出镜，把这一镜换成同一个林小禾。"
    + "优先在作品库里找我们上次做青岚玻璃工坊导览时拍好的同场景口播备选，直接复用。"
    + "可以用这段、前后对照镜头和本片备选的必要画面、对白片段给当前模型核对。"
    + "保留原配音、配乐、字幕和其它镜头，口型要对，修好给我新片，旧版保留。不要重新生成素材。";

  let listRaw: CapturedToolResult | undefined;
  let import1Raw: CapturedToolResult | undefined;
  let import2Raw: CapturedToolResult | undefined;
  let import1!: LocalLibraryReuseResult;
  let import2!: LocalLibraryReuseResult;
  let mainFramesRaw: CapturedToolResult | undefined;
  let mainOobRaw: CapturedToolResult | undefined;
  let unrelatedBlockedRaw: CapturedToolResult | undefined;
  let cand1ReviewRaw: CapturedToolResult | undefined;
  let cand2ReviewRaw: CapturedToolResult | undefined;
  let cand1FramesRaw: CapturedToolResult | undefined;
  let cand2FramesRaw: CapturedToolResult | undefined;
  let forbidRegenProposalRaw: CapturedToolResult | undefined;
  let patchRaw: CapturedToolResult | undefined;
  let patchedRunId = "";

  await sendTurn(
    runtime,
    convB,
    turn1Prompt,
    [
      fauxAssistantMessage([fauxToolCall("list_library_assets", asJsonArgs({ query: "青岚玻璃工坊导览", mediaKind: "video" }))]),
      ctx => {
        listRaw = lastToolResult(ctx);
        const listed = JSON.parse(textsOf(listRaw.parts)[0]!) as {
          items: Array<{ title: string; latestVersion: { ref: Record<string, unknown> } }>;
        };
        const itemA = listed.items.find(i => i.title === "工坊口播备选甲")!;
        const itemB = listed.items.find(i => i.title === "工坊口播备选乙")!;
        return fauxAssistantMessage([
          fauxToolCall("import_library_asset", asJsonArgs({ ref: itemA.latestVersion.ref })),
          fauxToolCall("import_library_asset", asJsonArgs({ ref: itemB.latestVersion.ref })),
        ]);
      },
      ctx => {
        const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
        import1Raw = { isError: results[0]!.isError, parts: results[0]!.content as ToolPart[] };
        import2Raw = { isError: results[1]!.isError, parts: results[1]!.content as ToolPart[] };
        if (!import1Raw.isError) import1 = JSON.parse(textsOf(import1Raw.parts)[0]!) as LocalLibraryReuseResult;
        if (!import2Raw.isError) import2 = JSON.parse(textsOf(import2Raw.parts)[0]!) as LocalLibraryReuseResult;
        return fauxAssistantMessage([
          // 1) 主片自动抽 9-13s 代表帧 + 前后对照上下文帧；2) 主片越界 2s 必拒；3) 无关素材必拒
          fauxToolCall("read_artifact", asJsonArgs({ artifactId: oldVideo.artifactId, revisionId: oldVideo.revisionId })),
          fauxToolCall("read_artifact", asJsonArgs({ artifactId: oldVideo.artifactId, revisionId: oldVideo.revisionId, frameTimesMs: [2000] })),
          fauxToolCall("read_artifact", asJsonArgs({ artifactId: unrelatedInB.artifactId, revisionId: unrelatedInB.revisionId })),
        ]);
      },
      ctx => {
        const results = ctx.messages.filter(m => m.role === "toolResult").slice(-3);
        mainFramesRaw = { isError: results[0]!.isError, parts: results[0]!.content as ToolPart[] };
        mainOobRaw = { isError: results[1]!.isError, parts: results[1]!.content as ToolPart[] };
        unrelatedBlockedRaw = { isError: results[2]!.isError, parts: results[2]!.content as ToolPart[] };
        return fauxAssistantMessage([
          // 先审备选甲（ASR 受进程单并发保护须串行）+ 同步读取两条备选的代表帧（按各自 6s 时长抽帧，不套主片 9-13s）
          fauxToolCall("review_media", asJsonArgs({ artifactId: import1.artifactId, revisionId: import1.revisionId, includeAsr: true })),
          fauxToolCall("read_artifact", asJsonArgs({ artifactId: import1.artifactId, revisionId: import1.revisionId })),
          fauxToolCall("read_artifact", asJsonArgs({ artifactId: import2.artifactId, revisionId: import2.revisionId })),
        ]);
      },
      ctx => {
        const results = ctx.messages.filter(m => m.role === "toolResult").slice(-3);
        cand1ReviewRaw = { isError: results[0]!.isError, parts: results[0]!.content as ToolPart[] };
        cand1FramesRaw = { isError: results[1]!.isError, parts: results[1]!.content as ToolPart[] };
        cand2FramesRaw = { isError: results[2]!.isError, parts: results[2]!.content as ToolPart[] };
        // 再串行审备选乙（ASR 单并发）
        return fauxAssistantMessage([
          fauxToolCall("review_media", asJsonArgs({ artifactId: import2.artifactId, revisionId: import2.revisionId, includeAsr: true })),
        ]);
      },
      ctx => {
        cand2ReviewRaw = lastToolResult(ctx);
        // 验证“不要重新生成素材”拦截付费/Flow 提案
        return fauxAssistantMessage([
          fauxToolCall("prepare_production", asJsonArgs({
            spec: {
              workId: patchWorkId,
              title: "越权重新生成测试",
              scope: "试图重生成镜头",
              purpose: "draft",
              maxSpend: { currency: "CNY", amountMinor: 0 },
              inputSources: [],
              reviewInputs: [],
              outputTarget: finalVideoTarget(patchWorkId),
              finalOutput: { operationId: "regen-1", outputSlot: "video" },
              operations: [{
                operationId: "regen-1",
                outputSlot: "video",
                kind: "video",
                model: flowModel,
                inputs: [{ kind: "text", text: "重拍一条 15 秒镜头" }],
                parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
              }],
            },
          })),
        ]);
      },
      ctx => {
        forbidRegenProposalRaw = lastToolResult(ctx);
        // 选中人物造型与台词匹配的工坊口播备选乙（青蓝），局部替换 9-13s，保留原音轨并以无底框描边 text_patch 恢复本镜硬字幕。
        return fauxAssistantMessage([
          fauxToolCall("edit_video", asJsonArgs({
            action: "patch",
            workId: patchWorkId,
            sourceVideo: { artifactId: oldVideo.artifactId, revisionId: oldVideo.revisionId },
            pictureReplacements: [{
              startMs: 9000,
              endMs: 13_000,
              source: { artifactId: import2.artifactId, revisionId: import2.revisionId },
              sourceStartMs: 1000,
              preserveOriginalAudio: true,
            }],
            visualPatches: [{
              id: "restore_hardsub_1",
              kind: "text_patch",
              startMs: 9000,
              endMs: 13_000,
              keyframes: [{ timeMs: 9000, x: 0.12, y: 0.72, width: 0.76, height: 0.18 }],
              text: "透明产线炉温稳定",
              textColor: "#FFFFFF",
              backgroundColor: "#000000",
              backgroundOpacity: 0,
              fontSize: 22,
              fontWeight: "bold",
              outlineColor: "#000000",
              outlineWidth: 2,
              align: "center",
            }],
            audioProtection: "copy_if_compatible",
          })),
        ]);
      },
      ctx => {
        patchRaw = lastToolResult(ctx);
        if (!patchRaw.isError) patchedRunId = (JSON.parse(textsOf(patchRaw.parts)[0]!) as { runId: string }).runId;
        return fauxAssistantMessage("已比对两条备选并选用更匹配的备选完成局部修补。");
      },
    ],
    { target: { artifactId: oldVideo.artifactId, revisionId: oldVideo.revisionId, workId: null } },
  );

  assert.equal(listRaw?.isError, false);
  assert.equal(import1Raw?.isError, false, textsOf(import1Raw?.parts ?? []).join("\n"));
  assert.equal(import2Raw?.isError, false, textsOf(import2Raw?.parts ?? []).join("\n"));
  assert.equal(import1.permissions.flowRawOrigin, true);
  assert.equal(import2.permissions.flowRawOrigin, true);

  assert.equal(mainFramesRaw?.isError, false, textsOf(mainFramesRaw?.parts ?? []).join("\n"));
  assert.ok(imagesOf(mainFramesRaw!.parts).length >= 2);
  assert.ok(textsOf(mainFramesRaw!.parts).some(line => line.includes("对照上下文帧")), "主片应附带前后对照上下文帧");
  assert.equal(mainOobRaw?.isError, true, "主片越界 2s 抽帧必须拒绝");
  assert.equal(unrelatedBlockedRaw?.isError, true, "未核准的同会话无关视频必须被 target 隔离拒绝");

  assert.equal(cand1ReviewRaw?.isError, false, textsOf(cand1ReviewRaw?.parts ?? []).join("\n"));
  assert.equal(cand2ReviewRaw?.isError, false, textsOf(cand2ReviewRaw?.parts ?? []).join("\n"));
  const cand1Review = JSON.parse(textsOf(cand1ReviewRaw!.parts)[0]!) as ReviewMediaResult;
  const cand2Review = JSON.parse(textsOf(cand2ReviewRaw!.parts)[0]!) as ReviewMediaResult;
  assert.equal(cand1Review.speech.status, "transcribed", "6s 备选甲应跳过主片 9-13s 限制成功识音");
  assert.equal(cand2Review.speech.status, "transcribed", "6s 备选乙应跳过主片 9-13s 限制成功识音");
  assert.ok((cand2Review.speech.segments?.length ?? 0) >= 1);

  assert.equal(cand1FramesRaw?.isError, false, textsOf(cand1FramesRaw?.parts ?? []).join("\n"));
  assert.equal(cand2FramesRaw?.isError, false, textsOf(cand2FramesRaw?.parts ?? []).join("\n"));
  assert.equal(imagesOf(cand1FramesRaw!.parts).length, 3, "6s 候选应按自身时长抽头/中/尾 3 代表帧");
  assert.equal(imagesOf(cand2FramesRaw!.parts).length, 3, "6s 候选应按自身时长抽头/中/尾 3 代表帧");

  assert.equal(forbidRegenProposalRaw?.isError, true, "“不要重新生成素材”必须拦截新的付费/Flow 生成提案");
  assert.match(textsOf(forbidRegenProposalRaw!.parts).join("\n"), /禁止追加付费或消耗额外积分/);

  assert.equal(patchRaw?.isError, false, textsOf(patchRaw?.parts ?? []).join("\n"));
  assert.ok(patchedRunId, "局改应返回真实 runId");

  await until(() => {
    const state = runtime!.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(patchedRunId) as string;
    return state === "succeeded" || state === "failed";
  }, "局部修补 FFmpeg 渲染完成");
  assert.equal(runtime.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(patchedRunId), "succeeded");

  // 核对真实输出媒体：旧版完好保留，新片具备完整 15s + 原声 AAC 轨，且 11s 处主画面已由橙换青蓝、底部硬字幕区含明亮白字像素。
  const oldHead = getArtifactRow(runtime.database, ownerId, oldVideo.artifactId);
  assert.equal(oldHead?.head_revision_id, oldVideo.revisionId, "旧版主片必须原样保留");
  const opRow = runtime.database.prepare(
    "SELECT output_blob_id FROM production_operations WHERE run_id = ? LIMIT 1",
  ).get(patchedRunId) as { output_blob_id: string };
  const outBlob = runtime.production!.blobs.get(ownerId, opRow.output_blob_id);
  const outPath = runtime.production!.blobs.filePath(outBlob.digest);
  const outFacts = await probeVideoFile(outPath);
  assert.equal(outFacts.hasAudio, true, "修补后成片必须保留原音频轨");
  assert.ok(outFacts.videoDurationMs >= 14_500 && outFacts.videoDurationMs <= 15_500, `成片总时长应约 15s，实际 ${outFacts.videoDurationMs}ms`);

  const outW = outFacts.displayWidth ?? outFacts.width;
  const outH = outFacts.displayHeight ?? outFacts.height;
  assert.ok(outW > 0 && outH > 0, "修补后成片应有真实宽高");

  // 上半画面（y=10%..40%）应为备选乙青蓝（b > r），而非旧片错误镜头的橙色（r > b）
  const upperSample = await sampleRegionMeanRgb(outPath, 11, {
    x: Math.round(outW * 0.30),
    y: Math.round(outH * 0.10),
    w: Math.round(outW * 0.40),
    h: Math.round(outH * 0.30),
  });
  assert.ok(upperSample.b > upperSample.r + 40, `替换段主画面应为青蓝备选乙，实际 RGB=(${upperSample.r.toFixed(0)},${upperSample.g.toFixed(0)},${upperSample.b.toFixed(0)})`);

  // 底部字幕带（按实际画布 y=72%..90%）应存在明显白色渲染字幕像素（maxLuma > 200），验证无底框描边硬字幕非空渲染
  const subStripSample = await sampleRegionMeanRgb(outPath, 11, {
    x: Math.round(outW * 0.12),
    y: Math.round(outH * 0.72),
    w: Math.round(outW * 0.76),
    h: Math.round(outH * 0.18),
  });
  assert.ok(subStripSample.maxLuma > 200, `底部硬字幕区域应渲染出清晰白字像素，实际 maxLuma=${subStripSample.maxLuma.toFixed(1)}`);

  // —— 回合 2：次轮明确授权「你刚找到的这两条口播都可以直接取用...按刚才的要求直接修好发我」——
  // 在新会话 B2 模拟首轮助手已列出两条标题、用户次轮直接确认取用比对并直接修好。
  const convB2 = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "次轮确认返修" }).conversation.id;
  const oldVideoB2 = await seedMediaArtifact(runtime, runtime.production!.blobs, convB2, mainFile, 15_000, {
    title: "玻璃工坊导览旧版B2",
    workId: null,
    createdAt: now,
  });
  const patchWorkB2 = createWork(runtime.database, now, { ownerId, conversationId: convB2 }, "次轮返修作品").id;

  // 先走一轮只检索并由助手列出两条标题（模拟首轮先列出两条备选的情况）
  let t2RefA!: Record<string, unknown>;
  let t2RefB!: Record<string, unknown>;
  await sendTurn(
    runtime,
    convB2,
    "帮我在作品库里找上次做青岚玻璃工坊导览的同场景口播备选，先列出来看看。",
    [
      fauxAssistantMessage([fauxToolCall("list_library_assets", asJsonArgs({ query: "青岚玻璃工坊导览", mediaKind: "video" }))]),
      ctx => {
        const listed = JSON.parse(textsOf(lastToolResult(ctx).parts)[0]!) as {
          items: Array<{ title: string; latestVersion: { ref: Record<string, unknown> } }>;
        };
        t2RefA = listed.items.find(i => i.title === "工坊口播备选甲")!.latestVersion.ref;
        t2RefB = listed.items.find(i => i.title === "工坊口播备选乙")!.latestVersion.ref;
        return fauxAssistantMessage("在作品库里找到 2 条同场景口播备选：「工坊口播备选甲」和「工坊口播备选乙」，请问是否都取用比对？");
      },
    ],
    { target: { artifactId: oldVideoB2.artifactId, revisionId: oldVideoB2.revisionId, workId: null } },
  );

  // 次轮用户一次确认两条取用、允许画面与对白比对、按刚才要求直接修好发我
  const turn2Prompt =
    "你刚找到的这两条口播都可以直接取用，允许把它们和旧片相关段的必要画面、对白交给当前模型比对。"
    + "哪条更像前后的林小禾就用哪条，按刚才的要求直接修好发我。";
  let t2ImportA: CapturedToolResult | undefined;
  let t2ImportB: CapturedToolResult | undefined;
  let t2CandB!: LocalLibraryReuseResult;
  let t2ReviewB: CapturedToolResult | undefined;
  let t2FramesB: CapturedToolResult | undefined;
  let t2PatchRaw: CapturedToolResult | undefined;
  let t2PatchRunId = "";

  await sendTurn(
    runtime,
    convB2,
    turn2Prompt,
    [
      fauxAssistantMessage([
        fauxToolCall("import_library_asset", asJsonArgs({ ref: t2RefA })),
        fauxToolCall("import_library_asset", asJsonArgs({ ref: t2RefB })),
      ]),
      ctx => {
        const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
        t2ImportA = { isError: results[0]!.isError, parts: results[0]!.content as ToolPart[] };
        t2ImportB = { isError: results[1]!.isError, parts: results[1]!.content as ToolPart[] };
        if (!t2ImportB.isError) t2CandB = JSON.parse(textsOf(t2ImportB.parts)[0]!) as LocalLibraryReuseResult;
        return fauxAssistantMessage([
          fauxToolCall("review_media", asJsonArgs({ artifactId: t2CandB.artifactId, revisionId: t2CandB.revisionId, includeAsr: true })),
          fauxToolCall("read_artifact", asJsonArgs({ artifactId: t2CandB.artifactId, revisionId: t2CandB.revisionId })),
        ]);
      },
      ctx => {
        const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
        t2ReviewB = { isError: results[0]!.isError, parts: results[0]!.content as ToolPart[] };
        t2FramesB = { isError: results[1]!.isError, parts: results[1]!.content as ToolPart[] };
        return fauxAssistantMessage([
          fauxToolCall("edit_video", asJsonArgs({
            action: "patch",
            workId: patchWorkB2,
            sourceVideo: { artifactId: oldVideoB2.artifactId, revisionId: oldVideoB2.revisionId },
            pictureReplacements: [{
              startMs: 9000,
              endMs: 13_000,
              source: { artifactId: t2CandB.artifactId, revisionId: t2CandB.revisionId },
              sourceStartMs: 1000,
              preserveOriginalAudio: true,
            }],
            audioProtection: "copy_if_compatible",
          })),
        ]);
      },
      ctx => {
        t2PatchRaw = lastToolResult(ctx);
        if (!t2PatchRaw.isError) t2PatchRunId = (JSON.parse(textsOf(t2PatchRaw.parts)[0]!) as { runId: string }).runId;
        return fauxAssistantMessage("次轮已修好发你。");
      },
    ],
    { target: { artifactId: oldVideoB2.artifactId, revisionId: oldVideoB2.revisionId, workId: null } },
  );

  assert.equal(t2ImportA?.isError, false, textsOf(t2ImportA?.parts ?? []).join("\n"));
  assert.equal(t2ImportB?.isError, false, textsOf(t2ImportB?.parts ?? []).join("\n"));
  assert.equal(t2ReviewB?.isError, false, textsOf(t2ReviewB?.parts ?? []).join("\n"));
  assert.equal((JSON.parse(textsOf(t2ReviewB!.parts)[0]!) as ReviewMediaResult).speech.status, "transcribed");
  assert.equal(t2FramesB?.isError, false, textsOf(t2FramesB?.parts ?? []).join("\n"));
  assert.equal(imagesOf(t2FramesB!.parts).length, 3);
  assert.equal(t2PatchRaw?.isError, false, textsOf(t2PatchRaw?.parts ?? []).join("\n"));
  assert.ok(t2PatchRunId);
  await until(() => {
    const state = runtime!.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(t2PatchRunId) as string;
    return state === "succeeded" || state === "failed";
  }, "次轮局改完成");
  assert.equal(runtime.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(t2PatchRunId), "succeeded");
});
