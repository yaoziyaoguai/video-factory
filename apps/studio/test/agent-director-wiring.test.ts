import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork, recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { getContinuationForProposal } from "../src/server/agent/director/continuation.js";
import type { ReviewMediaResult } from "../src/server/agent/director/media-review.js";
import { flowQuoteInputDigest, type FlowBrowserClient } from "../src/server/agent/flow-browser-media.js";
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
import { buildAgentSystemPrompt, sanitizeGeminiToolSchema } from "../src/server/agent/pi-runtime.js";
import { CreativeRunner } from "../src/server/agent/creative-runner.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { consumeSubmitPermit } from "../src/server/agent/submit-permit.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { MediaExecutionPort } from "../src/shared/agent/ports.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const ownerId = "local-owner";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let seq = 0;
const cmd = () => `wire-${++seq}`;
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const FAUX_TEXT_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "director-wiring-test",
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

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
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
  actor = ownerId,
): Promise<string> {
  runtime.host.faux!.setResponses(steps);
  const sent = await runtime.service.sendMessage(actor, conversationId, {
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

async function makeVideoFile(
  filePath: string,
  options: { color: string; durationSec: number; freqHz?: number; width?: number; height?: number },
): Promise<void> {
  const w = options.width ?? 320;
  const h = options.height ?? 180;
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${options.color}:s=${w}x${h}:r=24:d=${options.durationSec}`,
  ];
  if (options.freqHz) {
    args.push(
      "-f", "lavfi", "-i", `sine=frequency=${options.freqHz}:sample_rate=48000:duration=${options.durationSec}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "1",
    );
  } else {
    args.push("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  }
  args.push(filePath);
  await runExec("ffmpeg", args);
}

async function makeImageFile(filePath: string, color: string): Promise<void> {
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=160x90:d=1`,
    "-frames:v", "1", filePath,
  ]);
}

async function makeAudioFile(filePath: string, durationSec: number, freqHz = 520): Promise<void> {
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
    "-c:a", "libmp3lame", "-b:a", "128k", filePath,
  ]);
}

async function seedMediaArtifact(
  runtime: AgentRuntime,
  blobs: ProductionBlobs,
  conversationId: string,
  file: string,
  mimeType: "video/mp4" | "image/png" | "audio/mpeg",
  durationMs: number | null,
  options: {
    owner?: string;
    title: string;
    workId?: string | null;
    createdAt: string;
    originKind?: "user_upload" | "production_output" | "delivered";
    dub?: { text: string; boundaries: Array<{ text: string; offsetMs: number; durationMs: number }> };
  },
): Promise<{ artifactId: string; revisionId: string; blobId: string; digest: string }> {
  const actor = options.owner ?? ownerId;
  const bytes = await readFile(file);
  const blob = blobs.persist(actor, conversationId, bytes, mimeType, durationMs);
  runtime.database.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(options.createdAt, blob.id);
  const content: Record<string, unknown> = {
    format: "media",
    blobId: blob.id,
    mimeType,
    durationMs,
    ...(options.dub
      ? { dub: { text: options.dub.text, voice: "zh-CN-XiaoxiaoNeural", rate: "+0%", granularity: "word", boundaries: options.dub.boundaries } }
      : {}),
  };
  const artifactId = newAgentId("art");
  const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("image/") ? "image" : "audio";
  runtime.database.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,NULL,0,?,?,?)`,
  ).run(
    artifactId,
    conversationId,
    actor,
    options.title,
    kind,
    options.workId ?? null,
    nextSeq(runtime.database, "artifacts", conversationId),
    options.createdAt,
    options.createdAt,
  );
  const row = insertRevision(
    runtime.database,
    options.createdAt,
    getArtifactRow(runtime.database, actor, artifactId)!,
    null,
    { title: options.title, kind, content: content as never },
    null,
    options.originKind ?? "user_upload",
  );
  return { artifactId, revisionId: row.id, blobId: blob.id, digest: row.digest };
}

/** 在指定会话构造真实历史 Flow 原片生产记录（含 production_runs / operations / attempts），让 isBlobFromFlowRawRun 命中。 */
async function seedHistoricalFlowRawVideo(
  runtime: AgentRuntime,
  params: {
    owner?: string;
    conversationId: string;
    workTitle: string;
    artifactTitle: string;
    promptText: string;
    filePath: string;
    durationMs: number;
    createdAt: string;
  },
): Promise<{ workId: string; runId: string; artifactId: string; revisionId: string; blobId: string }> {
  const actor = params.owner ?? ownerId;
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const workId = createWork(db, params.createdAt, { ownerId: actor, conversationId: params.conversationId }, params.workTitle).id;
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
    inputs: [{ kind: "text", text: params.promptText }],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    parameters: { durationSeconds: Math.round(params.durationMs / 1000), aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
  };
  const snapSpec = {
    type: "paid_production",
    workId,
    title: params.workTitle,
    requestSource: { requestId: newAgentId("req"), messageId: newAgentId("msg") },
    scope: params.workTitle,
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [opSpec],
    finalOutput: { operationId: opSpec.operationId, outputSlot: "out-1" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  const rSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id = ?").pluck().get(params.conversationId) as number);
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapId, JSON.stringify(snapSpec), digestOf(snapSpec), params.createdAt);
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','Flow 积分','2099-01-01T00:00:00.000Z',1,?,?,?)")
    .run(propId, params.conversationId, actor, digestOf({ propId }), JSON.stringify(snapSpec), rSeq, params.createdAt, params.createdAt);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)")
    .run(runId, actor, params.conversationId, workId, snapId, propId, params.workTitle, rSeq, params.createdAt, params.createdAt);

  const bytes = await readFile(params.filePath);
  const blob = blobs.persist(actor, params.conversationId, bytes, "video/mp4", params.durationMs);
  db.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(params.createdAt, blob.id);
  const content = { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: params.durationMs };
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,1,?,?,?)`,
  ).run(artifactId, params.conversationId, actor, params.artifactTitle, "video", workId, revId, nextSeq(db, "artifacts", params.conversationId), params.createdAt, params.createdAt);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at)
     VALUES(?,?,1,?,'production_output',?,?,?)`,
  ).run(revId, artifactId, runId, digestOf(content), canonicalJson(content), params.createdAt);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, opSpec.operationId, JSON.stringify(opSpec), blob.id, revId);
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'observed','succeeded',0,0,1)")
    .run(newAgentId("att"), runId, opSpec.operationId, newAgentId("ri"));
  return { workId, runId, artifactId, revisionId: revId, blobId: blob.id };
}

async function setupAsrStub(dir: string): Promise<{ asrHome: string; records: string; restore: () => void }> {
  const asrHome = path.join(dir, "asr-home");
  const records = path.join(dir, "asr-records");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await mkdir(records, { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  const stubPython = `#!/bin/sh
echo "$$ $4" >> "$FRAME_TEST_ASR_STUB_DIR/calls.log"
echo '{"words":[{"text":"欢迎","offsetMs":200,"durationMs":350},{"text":"来到","offsetMs":600,"durationMs":350},{"text":"展厅","offsetMs":1000,"durationMs":400},{"text":"工厂","offsetMs":1600,"durationMs":400}],"starts":[200],"ends":[2000]}'
`;
  await writeFile(path.join(asrHome, "bin", "python"), stubPython, { mode: 0o755 });
  const prevHome = process.env.FRAME_ASR_HOME;
  const prevDir = process.env.FRAME_TEST_ASR_STUB_DIR;
  process.env.FRAME_ASR_HOME = asrHome;
  process.env.FRAME_TEST_ASR_STUB_DIR = records;
  return {
    asrHome,
    records,
    restore: () => {
      if (prevHome === undefined) delete process.env.FRAME_ASR_HOME;
      else process.env.FRAME_ASR_HOME = prevHome;
      if (prevDir === undefined) delete process.env.FRAME_TEST_ASR_STUB_DIR;
      else process.env.FRAME_TEST_ASR_STUB_DIR = prevDir;
    },
  };
}

test("1. Pi 工具接线：list_library_assets 只读、import_library_asset 免抄 ID 复用与幂等、防伪造/跨账号/跨作品、导入不授外发看图及跨会话 Flow 原片守卫", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-wire-reuse-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const flowVideoFile = path.join(dir, "flow-raw.mp4");
  const refPhotoFile = path.join(dir, "blue-dress.png");
  const otherOwnerFile = path.join(dir, "other-owner.mp4");
  await makeVideoFile(flowVideoFile, { color: "0x2b8a3e", durationSec: 3, freqHz: 440 });
  await makeImageFile(refPhotoFile, "0x1c7ed6");
  await makeVideoFile(otherOwnerFile, { color: "0xd9480f", durationSec: 2, freqHz: 600 });

  let now = "2026-12-16T08:00:00.000Z";
  const catalog: QuoteCatalog = { "render:mixed_concat": mixedRenderCatalogEntry() };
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

  // 昨日会话 A（同账号）落库 1 条 Flow 原片与 1 张参考图；另建他账号会话 X 验证严格隔离。
  const convA = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "昨天创作" }).conversation.id;
  const flowRaw = await seedHistoricalFlowRawVideo(runtime, {
    conversationId: convA,
    workTitle: "展厅原片拍摄",
    artifactTitle: "展厅红缆车空镜",
    promptText: "晨雾中的山间红缆车缓慢掠过展厅外景",
    filePath: flowVideoFile,
    durationMs: 3000,
    createdAt: "2026-12-16T08:00:00.000Z",
  });
  const refImg = await seedMediaArtifact(runtime, runtime.production!.blobs, convA, refPhotoFile, "image/png", null, {
    title: "蓝裙主播定妆图",
    createdAt: "2026-12-16T09:00:00.000Z",
  });

  const convOther = runtime.service.createConversation("other-owner", { commandId: cmd(), title: "他人会话" }).conversation.id;
  const otherAsset = await seedMediaArtifact(runtime, runtime.production!.blobs, convOther, otherOwnerFile, "video/mp4", 2000, {
    owner: "other-owner",
    title: "他人机密原片",
    createdAt: "2026-12-16T08:30:00.000Z",
  });

  // 切换到今天的新会话 B。
  now = "2026-12-17T10:00:00.000Z";
  const convB = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "今天剪辑" }).conversation.id;
  const countImportsInB = () => (runtime!.database.prepare(
    "SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE a.conversation_id = ? AND r.origin_kind = 'library_import'",
  ).pluck().get(convB) as number);

  // 1a) 只读查找：list_library_assets 返回元数据、不导入；同轮强调 import_library_asset 必须被拒绝。
  let listRes: CapturedToolResult | undefined;
  let readonlyImportRes: CapturedToolResult | undefined;
  await sendTurn(runtime, convB, "帮我查一下昨天那条展厅红缆车空镜，先只列出来看看", [
    fauxAssistantMessage([fauxToolCall("list_library_assets", asJsonArgs({ query: "展厅红缆车空镜", dateRange: "yesterday" }))]),
    ctx => {
      listRes = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "展厅红缆车空镜", dateRange: "yesterday" }))]);
    },
    ctx => {
      readonlyImportRes = lastToolResult(ctx);
      return fauxAssistantMessage("已列出元数据。");
    },
  ]);
  assert.equal(listRes?.isError, false);
  assert.match(textsOf(listRes!.parts).join("\n"), /展厅红缆车空镜/);
  assert.equal(readonlyImportRes?.isError, true, "只读查询回合不得自动 import_library_asset");
  assert.equal(countImportsInB(), 0);

  // 1b) 授权唯一复用（无需用户抄 ID）+ 幂等重入 + 伪造参数/跨账号拦截 + 导入不授看画权限。
  const work1 = createWork(runtime.database, now, { ownerId, conversationId: convB }, "作品一号").id;
  const work2 = createWork(runtime.database, now, { ownerId, conversationId: convB }, "作品二号").id;
  let firstImportRaw: CapturedToolResult | undefined;
  let secondImportRaw: CapturedToolResult | undefined;
  let firstImport: LocalLibraryReuseResult | undefined;
  let secondImport: LocalLibraryReuseResult | undefined;
  let forgedOtherOwnerRes: CapturedToolResult | undefined;
  let forgedMismatchQueryRes: CapturedToolResult | undefined;
  let readImportedVideoDenied: CapturedToolResult | undefined;

  await sendTurn(runtime, convB, "先进入作品一号，复用昨天那条展厅红缆车空镜拿来用", [
    fauxAssistantMessage([fauxToolCall("read_work", asJsonArgs({ workId: work1, activate: true }))]),
    () => fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "展厅红缆车空镜", dateRange: "yesterday" }))]),
    ctx => {
      firstImportRaw = lastToolResult(ctx);
      if (!firstImportRaw.isError) firstImport = JSON.parse(textsOf(firstImportRaw.parts)[0]!) as LocalLibraryReuseResult;
      // 幂等重入：再次调用不新建第二条 library_import。
      return fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "展厅红缆车空镜", dateRange: "yesterday" }))]);
    },
    ctx => {
      secondImportRaw = lastToolResult(ctx);
      if (!secondImportRaw.isError) secondImport = JSON.parse(textsOf(secondImportRaw.parts)[0]!) as LocalLibraryReuseResult;
      // 伪造跨账号 ref 必须拒绝。
      return fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({
        ref: { kind: "artifact_revision", artifactId: otherAsset.artifactId, revisionId: otherAsset.revisionId },
      }))]);
    },
    ctx => {
      forgedOtherOwnerRes = lastToolResult(ctx);
      // 模型偷换成用户未提及的另一条素材必须拒绝。
      return fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "蓝裙主播定妆图" }))]);
    },
    ctx => {
      forgedMismatchQueryRes = lastToolResult(ctx);
      if (!firstImport) return fauxAssistantMessage("首次导入未成功。");
      // 本地导入不等于外发看帧授权。
      return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({
        artifactId: firstImport.artifactId,
        revisionId: firstImport.revisionId,
      }))]);
    },
    ctx => {
      readImportedVideoDenied = lastToolResult(ctx);
      return fauxAssistantMessage("已本地引入。");
    },
  ]);

  assert.equal(firstImportRaw?.isError, false, textsOf(firstImportRaw?.parts ?? []).join("\n"));
  assert.equal(secondImportRaw?.isError, false, textsOf(secondImportRaw?.parts ?? []).join("\n"));
  assert.equal(firstImport!.imported, true);
  assert.equal(firstImport!.permissions.localUseOnly, true);
  assert.equal(firstImport!.permissions.externalTransferAuthorized, false);
  assert.equal(firstImport!.permissions.flowRawOrigin, true);
  assert.equal(firstImport!.blobId, flowRaw.blobId);
  assert.equal(secondImport!.imported, false);
  assert.equal(secondImport!.reusedExisting, true);
  assert.equal(secondImport!.artifactId, firstImport!.artifactId);
  assert.equal(secondImport!.revisionId, firstImport!.revisionId);
  assert.equal(countImportsInB(), 1);
  // 核实 activatedWorkId 透传生效：导入记录绑定在 work1 下。
  assert.equal(getArtifactRow(runtime.database, ownerId, firstImport!.artifactId)?.work_id, work1);
  assert.equal(forgedOtherOwnerRes?.isError, true, "伪造跨账号 ref 必须拦截");
  assert.equal(forgedMismatchQueryRes?.isError, true, "模型擅改 query 指向无关素材必须拦截");
  assert.equal(readImportedVideoDenied?.isError, true, "本地导入不得视为外发看帧授权");
  assert.equal(imagesOf(readImportedVideoDenied!.parts).length, 0);

  // 跨作品冲突：激活 work2 后传 work1 必须拒绝。
  let crossWorkImportRes: CapturedToolResult | undefined;
  await sendTurn(runtime, convB, "先切到作品二号，复用昨天那条展厅红缆车空镜", [
    fauxAssistantMessage([fauxToolCall("read_work", asJsonArgs({ workId: work2, activate: true }))]),
    () => fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "展厅红缆车空镜", workId: work1 }))]),
    ctx => {
      crossWorkImportRes = lastToolResult(ctx);
      return fauxAssistantMessage("跨作品已拦截。");
    },
  ]);
  assert.equal(crossWorkImportRes?.isError, true, "跨作品传入其他 workId 必须拒绝");

  // 1c) 跨会话导入的 Flow 原片继续受 isBlobFromFlowRawRun 保护：无明确剪辑指令时 edit_video 与 render_project 均拦截。
  let directBlocked: CapturedToolResult | undefined;
  let renderBlocked: CapturedToolResult | undefined;
  await sendTurn(runtime, convB, "先整理一下当前素材清单，汇报目前有哪些可用资源", [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "direct",
      workId: work1,
      clips: [{ source: { artifactId: firstImport!.artifactId, revisionId: firstImport!.revisionId }, startMs: 0, endMs: 2000 }],
    }))]),
    ctx => {
      directBlocked = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId: work1,
        title: "擅自合并 Flow 原片",
        purpose: "draft",
        scope: "未授权合并",
        inputSources: [],
        reviewInputs: [],
        operations: [{
          operationId: "render-1",
          outputSlot: "out-1",
          inputs: [{ kind: "artifact_revision", artifactId: firstImport!.artifactId, revisionId: firstImport!.revisionId, digest: firstImport!.digest }],
          parameters: {
            format: "mp4",
            assembly: "mixed_concat",
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
            segmentIds: ["seg-1"],
          },
          target: finalVideoTarget("未授权成片"),
        }],
      }))]);
    },
    ctx => {
      renderBlocked = lastToolResult(ctx);
      return fauxAssistantMessage("等待剪辑指令。");
    },
  ]);
  assert.equal(directBlocked?.isError, true, "未获明确剪辑授权时不得对跨会话 Flow 原片执行 edit_video");
  assert.match(textsOf(directBlocked!.parts).join("\n"), /Flow 原片/);
  assert.equal(renderBlocked?.isError, true, "未获明确剪辑授权时不得对跨会话 Flow 原片执行 render_project");
  assert.match(textsOf(renderBlocked!.parts).join("\n"), /Flow 原片/);
  assert.equal(
    runtime.database.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convB),
    0,
    "被 Flow 守卫拦截后应零运行落库",
  );

  // 给出明确剪辑指令后，跨会话 Flow 原片即可放行本地剪辑并真实出片。
  let directAllowed: CapturedToolResult | undefined;
  await sendTurn(runtime, convB, "把刚才导入的展厅红缆车空镜前 2 秒直接剪成一条横屏短片，保留原声", [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "direct",
      workId: work1,
      clips: [{ source: { artifactId: firstImport!.artifactId, revisionId: firstImport!.revisionId }, startMs: 0, endMs: 2000 }],
    }))]),
    ctx => {
      directAllowed = lastToolResult(ctx);
      return fauxAssistantMessage("已提交本地剪辑。");
    },
  ]);
  assert.equal(directAllowed?.isError, false, textsOf(directAllowed!.parts).join("\n"));
  const directRunId = (JSON.parse(textsOf(directAllowed!.parts)[0]!) as { runId: string }).runId;
  await until(async () => {
    const state = runtime!.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(directRunId) as string;
    return state === "succeeded" || state === "failed";
  }, "跨会话 Flow 原片授权剪辑完成");
  assert.equal(runtime.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(directRunId), "succeeded");

  // 1d) 本地复用的图片（library_import）同样不得因导入而自动授权外发看图；仅本轮明确看图后放行且下轮裁剪像素。
  let importedImageRaw: CapturedToolResult | undefined;
  let importedImage: LocalLibraryReuseResult | undefined;
  let imageReadDenied: CapturedToolResult | undefined;
  await sendTurn(runtime, convB, "复用昨天那张「蓝裙主播定妆图」", [
    fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "蓝裙主播定妆图", dateRange: "yesterday", workId: work1 }))]),
    ctx => {
      importedImageRaw = lastToolResult(ctx);
      if (!importedImageRaw.isError) importedImage = JSON.parse(textsOf(importedImageRaw.parts)[0]!) as LocalLibraryReuseResult;
      if (!importedImage) return fauxAssistantMessage("导入失败。");
      return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({
        artifactId: importedImage.artifactId,
        revisionId: importedImage.revisionId,
      }))]);
    },
    ctx => {
      imageReadDenied = lastToolResult(ctx);
      return fauxAssistantMessage("已本地保留参考图。");
    },
  ]);
  assert.equal(importedImageRaw?.isError, false, textsOf(importedImageRaw?.parts ?? []).join("\n"));
  assert.equal(importedImage!.mediaKind, "image");
  assert.equal(importedImage!.blobId, refImg.blobId);
  assert.equal(imageReadDenied?.isError, true, "未授权查看时不得把 library_import 图片像素发给模型");
  assert.equal(imagesOf(imageReadDenied!.parts).length, 0);

  let imageReadAllowed: CapturedToolResult | undefined;
  await sendTurn(runtime, convB, "帮我看一下刚才复用的蓝裙主播定妆图，核对一下造型", [
    fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({
      artifactId: importedImage!.artifactId,
      revisionId: importedImage!.revisionId,
    }))]),
    ctx => {
      imageReadAllowed = lastToolResult(ctx);
      return fauxAssistantMessage("已核对造型。");
    },
  ]);
  assert.equal(imageReadAllowed?.isError, false, textsOf(imageReadAllowed!.parts).join("\n"));
  assert.equal(imagesOf(imageReadAllowed!.parts).length, 1, "明确授权看图后应返回真实图片像素");

  let nextTurnHistoricImages = -1;
  await sendTurn(runtime, convB, "好的，继续下一步", [
    ctx => {
      nextTurnHistoricImages = ctx.messages
        .filter(m => m.role === "toolResult" && m.toolName === "read_artifact")
        .flatMap(m => (m.content as ToolPart[]).filter(p => p.type === "image")).length;
      return fauxAssistantMessage("收到。");
    },
  ]);
  assert.equal(nextTurnHistoricImages, 0, "授权查看过的 library_import 图片像素在后续回合应被裁剪");
});

test("2. 绑定特定 work / target 的看画、审片、字幕与截帧严格隔离，绝不误发无关作品或无关产物的帧与对白", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-wire-scope-"));
  const asr = await setupAsrStub(dir);
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    asr.restore();
    await rm(dir, { recursive: true, force: true });
  });

  const fileA = path.join(dir, "workA.mp4");
  const fileCandA = path.join(dir, "candA.mp4");
  const fileB = path.join(dir, "workB.mp4");
  const fileSoloA = path.join(dir, "soloA.mp4");
  const fileSoloB = path.join(dir, "soloB.mp4");
  await makeVideoFile(fileA, { color: "0x1c7ed6", durationSec: 4, freqHz: 440 });
  await makeVideoFile(fileCandA, { color: "0x37b24d", durationSec: 3, freqHz: 480 });
  await makeVideoFile(fileB, { color: "0xe03131", durationSec: 4, freqHz: 660 });
  await makeVideoFile(fileSoloA, { color: "0xf08c00", durationSec: 3, freqHz: 500 });
  await makeVideoFile(fileSoloB, { color: "0x7048e8", durationSec: 3, freqHz: 700 });

  const now = "2026-12-17T10:00:00.000Z";
  runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => now,
    catalog: () => ({}),
  });

  const convId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "多作品隔离" }).conversation.id;
  const workA = seedConfirmedWork(runtime.database, now, { ownerId, conversationId: convId }).workId;
  const workB = createWork(runtime.database, now, { ownerId, conversationId: convId }, "机密作品 B").id;

  const videoA = await seedMediaArtifact(runtime, runtime.production!.blobs, convId, fileA, "video/mp4", 4000, {
    title: "作品 A 成片",
    workId: workA,
    createdAt: now,
  });
  const candA = await seedMediaArtifact(runtime, runtime.production!.blobs, convId, fileCandA, "video/mp4", 3000, {
    title: "作品 A 备选镜头",
    workId: workA,
    createdAt: now,
  });
  const videoB = await seedMediaArtifact(runtime, runtime.production!.blobs, convId, fileB, "video/mp4", 4000, {
    title: "作品 B 机密成片",
    workId: workB,
    createdAt: now,
  });
  const subB = registerSubtitle(
    runtime.database,
    now,
    { ownerId, conversationId: convId },
    requireWork(runtime.database, ownerId, convId, workB),
    { artifactId: videoB.artifactId, revisionId: videoB.revisionId },
    {
      format: "subtitles",
      source: { artifactId: videoB.artifactId, revisionId: videoB.revisionId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [{ id: "b1", startMs: 0, endMs: 2000, text: "作品 B 机密台词绝不可跨作品外发" }],
    },
    null,
  );
  const soloA = await seedMediaArtifact(runtime, runtime.production!.blobs, convId, fileSoloA, "video/mp4", 3000, {
    title: "独立素材 A",
    workId: null,
    createdAt: now,
  });
  const soloB = await seedMediaArtifact(runtime, runtime.production!.blobs, convId, fileSoloB, "video/mp4", 3000, {
    title: "独立素材 B",
    workId: null,
    createdAt: now,
  });

  const readAsrCallCount = async () => {
    try {
      return (await readFile(path.join(asr.records, "calls.log"), "utf8")).split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  // 2a) target 绑定作品 A：任何跨到作品 B 的看画、读字幕、审片、截帧都必须被 TARGET_SCOPE_MISMATCH 拦截，且零像素、零 ASR。
  let readVideoB: CapturedToolResult | undefined;
  let readSubB: CapturedToolResult | undefined;
  let reviewVideoB: CapturedToolResult | undefined;
  let reviewWrongWorkId: CapturedToolResult | undefined;
  let snapshotVideoB: CapturedToolResult | undefined;
  let reviewVideoA: CapturedToolResult | undefined;
  let readVideoA: CapturedToolResult | undefined;

  await sendTurn(runtime, convId, "帮我看看画面、检查对白和字幕，并截第 2 秒存作参考图", [
    fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoB.artifactId, revisionId: videoB.revisionId, frameTimesMs: [1000] }))]),
    ctx => {
      readVideoB = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: subB.artifact.artifactId, revisionId: subB.artifact.revisionId }))]);
    },
    ctx => {
      readSubB = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs({ artifactId: videoB.artifactId, revisionId: videoB.revisionId, includeAsr: true }))]);
    },
    ctx => {
      reviewVideoB = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs({ artifactId: videoA.artifactId, revisionId: videoA.revisionId, workId: workB, includeAsr: true }))]);
    },
    ctx => {
      reviewWrongWorkId = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("capture_video_frame", asJsonArgs({ artifactId: videoB.artifactId, revisionId: videoB.revisionId, timeMs: 2000 }))]);
    },
    ctx => {
      snapshotVideoB = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs({ artifactId: videoA.artifactId, revisionId: videoA.revisionId, includeAsr: true }))]);
    },
    ctx => {
      reviewVideoA = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoA.artifactId, revisionId: videoA.revisionId, frameTimesMs: [2000] }))]);
    },
    ctx => {
      readVideoA = lastToolResult(ctx);
      return fauxAssistantMessage("仅在作品 A 范围内完成审片。");
    },
  ], { target: { workId: workA, artifactId: videoA.artifactId, revisionId: videoA.revisionId } });

  for (const [label, res] of [
    ["read_artifact(videoB)", readVideoB],
    ["read_artifact(subB)", readSubB],
    ["review_media(videoB)", reviewVideoB],
    ["review_media(videoA, workId=workB)", reviewWrongWorkId],
    ["capture_video_frame(videoB)", snapshotVideoB],
  ] as const) {
    assert.equal(res?.isError, true, `${label} 必须被跨作品隔离拦截`);
    assert.match(textsOf(res!.parts).join("\n"), /绑定其他作品/);
    assert.equal(imagesOf(res!.parts).length, 0);
    assert.ok(!textsOf(res!.parts).join("\n").includes("机密台词"), `${label} 不得泄露作品 B 台词`);
  }

  // 仅允许作品 A 合法调用一次 ASR，且 candidateAnchors 绝不混入作品 B。
  assert.equal(await readAsrCallCount(), 1, "只应对绑定作品 A 执行一次 ASR，不得对作品 B 启动 ASR");
  assert.equal(reviewVideoA?.isError, false, textsOf(reviewVideoA!.parts).join("\n"));
  const parsedReviewA = JSON.parse(textsOf(reviewVideoA!.parts)[0]!) as ReviewMediaResult;
  assert.ok(parsedReviewA.candidateAnchors.some(c => c.artifactId === candA.artifactId), "应列出同作品 A 的备选镜头");
  assert.ok(parsedReviewA.candidateAnchors.every(c => c.artifactId !== videoB.artifactId), "备选锚点绝不得混入作品 B");
  assert.equal(readVideoA?.isError, false);
  assert.equal(imagesOf(readVideoA!.parts).length, 1);

  // 2b) 未传 target，但通过 read_work(activate: true) 激活作品 A 后，同样拦截跨作品 B 的看画与审片。
  let activeBlockedRead: CapturedToolResult | undefined;
  let activeBlockedReview: CapturedToolResult | undefined;
  await sendTurn(runtime, convId, "切到作品 A，帮我看看画面和诊断", [
    fauxAssistantMessage([fauxToolCall("read_work", asJsonArgs({ workId: workA, activate: true }))]),
    () => fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoB.artifactId, revisionId: videoB.revisionId }))]),
    ctx => {
      activeBlockedRead = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs({ artifactId: videoB.artifactId, revisionId: videoB.revisionId }))]);
    },
    ctx => {
      activeBlockedReview = lastToolResult(ctx);
      return fauxAssistantMessage("已保持在激活作品范围内。");
    },
  ]);
  assert.equal(activeBlockedRead?.isError, true);
  assert.equal(activeBlockedReview?.isError, true);

  // 2c) 绑定独立产物 soloA（无 workId）时，拦无关独立产物 soloB，允许 soloA。
  let soloBlockedRead: CapturedToolResult | undefined;
  let soloBlockedReview: CapturedToolResult | undefined;
  let soloAllowedRead: CapturedToolResult | undefined;
  await sendTurn(runtime, convId, "帮我看看这条视频第 1 秒画面和诊断", [
    fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: soloB.artifactId, revisionId: soloB.revisionId, frameTimesMs: [1000] }))]),
    ctx => {
      soloBlockedRead = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs({ artifactId: soloB.artifactId, revisionId: soloB.revisionId }))]);
    },
    ctx => {
      soloBlockedReview = lastToolResult(ctx);
      return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: soloA.artifactId, revisionId: soloA.revisionId, frameTimesMs: [1000] }))]);
    },
    ctx => {
      soloAllowedRead = lastToolResult(ctx);
      return fauxAssistantMessage("完成。");
    },
  ], { target: { artifactId: soloA.artifactId, revisionId: soloA.revisionId, workId: null } });
  assert.equal(soloBlockedRead?.isError, true);
  assert.match(textsOf(soloBlockedRead!.parts).join("\n"), /另一份产物/);
  assert.equal(soloBlockedReview?.isError, true);
  assert.equal(soloAllowedRead?.isError, false);
  assert.equal(imagesOf(soloAllowedRead!.parts).length, 1);
});

test("3. 自动接续回合（continuation）严禁 import_library_asset/review_media 与未冻结跨会话 Flow 原片，冻结素材放行且下轮恢复工具", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-wire-cont-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const clipGenFile = path.join(dir, "flow-gen.mp4");
  const clipFrozenFile = path.join(dir, "flow-frozen.mp4");
  const clipUnfrozenFile = path.join(dir, "flow-unfrozen.mp4");
  await makeVideoFile(clipGenFile, { color: "0x1c7ed6", durationSec: 15, freqHz: 440 });
  await makeVideoFile(clipFrozenFile, { color: "0x2b8a3e", durationSec: 3, freqHz: 520 });
  await makeVideoFile(clipUnfrozenFile, { color: "0xd9480f", durationSec: 3, freqHz: 600 });

  let now = "2026-12-16T08:00:00.000Z";
  const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
  const flowModel = flowVideoBinding(flowProfile, "wire-flow");
  const catalog: QuoteCatalog = {
    "render:mixed_concat": mixedRenderCatalogEntry(),
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
  };
  const clipGenBytes = await readFile(clipGenFile);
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
        const stubFlowPort: MediaExecutionPort = {
          reconcileTerminalBilling: false,
          queryRequiresProviderTaskId: false,
          async submit(input, permit) {
            consumeSubmitPermit(permit, input.attemptId);
            const run = db.prepare("SELECT owner_id, conversation_id FROM production_runs WHERE id = ?")
              .get(input.runId) as { owner_id: string; conversation_id: string };
            const blob = blobs.persist(run.owner_id, run.conversation_id, clipGenBytes, "video/mp4", 15_000);
            return {
              observationId: `obs-${newAgentId("fl")}`,
              attemptId: input.attemptId,
              state: "succeeded",
              providerTaskId: `flow-task-${input.attemptId}`,
              blob: { id: blob.id, digest: blob.digest, mimeType: "video/mp4" },
              observedAt: now,
              message: null,
              billing: {
                kind: "authoritative",
                billingFactId: `bf-${input.attemptId}`,
                sourceRevision: "rev-flow",
                netAmount: { currency: "CNY", amountMinor: 0 },
                final: true,
                evidenceId: `ev-${input.attemptId}`,
              },
            };
          },
          async query(q) {
            return {
              observationId: `obs-${newAgentId("fq")}`,
              attemptId: q.attemptId,
              state: "failed",
              providerTaskId: null,
              blob: null,
              observedAt: now,
              message: "unexpected query",
              billing: null,
            };
          },
          async cancel(q) {
            return {
              observationId: `obs-${newAgentId("fc")}`,
              attemptId: q.attemptId,
              state: "cancelled",
              providerTaskId: null,
              blob: null,
              observedAt: now,
              message: null,
              billing: null,
            };
          },
        };
        let quoteSeq = 0;
        const stubFlowClient: FlowBrowserClient = {
          async quote(req) {
            quoteSeq += 1;
            return {
              channel: req.channel,
              quoteId: `wire-quote-${quoteSeq}`,
              credits: 60,
              maxCredits: 60,
              unit: "flow_video_credits",
              outputCount: 1,
              inputDigest: flowQuoteInputDigest(req),
            };
          },
          async createTask(req) {
            return { attemptId: req.attemptId, taskId: req.attemptId, channel: req.channel, unit: req.unit, state: "submitted" };
          },
          async getTask(attemptId) {
            return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "succeeded" };
          },
          async cancelTask(attemptId) {
            return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
          },
          async downloadMedia() {
            return {
              finalFile: clipGenFile,
              sha256: digestOf(clipGenBytes),
              contentType: "video/mp4",
              sizeBytes: clipGenBytes.length,
            };
          },
        };
        return {
          port: new RealMediaGateway(localRender, {
            resolveProviderPort: binding => binding.providerId === "flow-browser" ? stubFlowPort : null,
            clock: () => now,
          }),
          catalog: () => catalog,
          models: () => [{
            binding: flowModel,
            kind: "video",
            name: "Google Flow Omni Flash 1.2",
            features: ["t2v", "i2v"],
            availability: "configured",
            verificationNote: "offline",
            isDefault: true,
          }],
          flowClient: stubFlowClient,
        };
      },
    },
  });

  // 昨日会话 A 落库两条历史 Flow 原片：一条会被本轮委托冻结，另一条虽后来也导入到会话 B 但未被冻结。
  const convA = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "历史 Flow 会话" }).conversation.id;
  await seedHistoricalFlowRawVideo(runtime, {
    conversationId: convA,
    workTitle: "昨日冻结合拍",
    artifactTitle: "昨日已冻结展厅空镜",
    promptText: "展厅大厅平滑横移空镜",
    filePath: clipFrozenFile,
    durationMs: 3000,
    createdAt: "2026-12-16T08:00:00.000Z",
  });
  await seedHistoricalFlowRawVideo(runtime, {
    conversationId: convA,
    workTitle: "昨日未冻结镜头",
    artifactTitle: "昨日未冻结走廊镜头",
    promptText: "走廊无人推进镜头",
    filePath: clipUnfrozenFile,
    durationMs: 3000,
    createdAt: "2026-12-16T09:00:00.000Z",
  });

  now = "2026-12-17T10:00:00.000Z";
  const convB = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "接续验证会话" }).conversation.id;
  const seeded = seedConfirmedWork(runtime.database, now, { ownerId, conversationId: convB });

  // 另建无关作品 otherWork 并通过 import_library_asset 导入第二条历史 Flow 原片（不在 seeded.workId 本次委托的冻结白名单内！）。
  const otherWorkId = createWork(runtime.database, now, { ownerId, conversationId: convB }, "无关备用作品").id;
  let unfrozenImportRaw: CapturedToolResult | undefined;
  let unfrozenImport!: LocalLibraryReuseResult;
  await sendTurn(runtime, convB, "复用昨天的「昨日未冻结走廊镜头」", [
    fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "昨日未冻结走廊镜头", dateRange: "yesterday", workId: otherWorkId }))]),
    ctx => {
      unfrozenImportRaw = lastToolResult(ctx);
      if (!unfrozenImportRaw.isError) unfrozenImport = JSON.parse(textsOf(unfrozenImportRaw.parts)[0]!) as LocalLibraryReuseResult;
      return fauxAssistantMessage("已导入备用素材。");
    },
  ]);
  assert.equal(unfrozenImportRaw?.isError, false, textsOf(unfrozenImportRaw?.parts ?? []).join("\n"));

  // 在会话 B 导入第一条历史 Flow 原片到 seeded.workId（将作为已冻结素材进入本次完整成片委托）。
  let frozenImportRaw: CapturedToolResult | undefined;
  let frozenImport!: LocalLibraryReuseResult;
  await sendTurn(runtime, convB, "复用昨天的「昨日已冻结展厅空镜」", [
    fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "昨日已冻结展厅空镜", dateRange: "yesterday", workId: seeded.workId }))]),
    ctx => {
      frozenImportRaw = lastToolResult(ctx);
      if (!frozenImportRaw.isError) frozenImport = JSON.parse(textsOf(frozenImportRaw.parts)[0]!) as LocalLibraryReuseResult;
      return fauxAssistantMessage("已导入冻结素材。");
    },
  ]);
  assert.equal(frozenImportRaw?.isError, false, textsOf(frozenImportRaw?.parts ?? []).join("\n"));

  // 在当前作品内正式认可该本地复用的历史 Flow 原片（使其合法进入本次委托的冻结允许清单，而 unfrozenImport 未获认可且归属其他作品）。
  runtime.database.prepare(
    `INSERT INTO work_review_confirmations(id,owner_id,conversation_id,subject_scope,work_id,group_id,item_id,action,subject_json,source_kind,source_id,created_at)
     VALUES(?,?,?, 'work_item', ?, 'g_imported', 'i_frozen_flow', 'approve', ?, 'user_message', ?, ?)`,
  ).run(
    newAgentId("conf"),
    ownerId,
    convB,
    seeded.workId,
    JSON.stringify({ kind: "artifact_revision", artifactId: frozenImport.artifactId, revisionId: frozenImport.revisionId }),
    newAgentId("msg"),
    now,
  );

  // 准备完整成片委托提案（只冻结 seeded.workId 的 frozenImport + 新生成 Flow 原片，不包含 otherWorkId 的 unfrozenImport）。
  let prepareRaw: CapturedToolResult | undefined;
  let proposalId = "";
  await sendTurn(runtime, convB, "全权委托你用 Flow 生成一段 15 秒主角镜头，完成后直接和刚才导入的昨日已冻结展厅空镜剪成一条完整的横屏成片并自动混剪交付。", [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId: seeded.workId,
        title: "Flow 完整委托原片",
        purpose: "draft",
        scope: "生成 15 秒主角原片，随后自动本地混剪成片",
        maxSpend: { currency: "CNY", amountMinor: 0 },
        inputSources: [],
        reviewInputs: [],
        outputTarget: finalVideoTarget("Flow 完整成片"),
        operations: [{
          operationId: "shot-1",
          outputSlot: "v1",
          kind: "video",
          model: flowModel,
          modelSource: "user_named",
          inputs: [{ kind: "text", text: "主角在现代展厅微笑介绍，横屏稳定推进" }],
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "shot-1", outputSlot: "v1" },
      },
    }))]),
    ctx => {
      prepareRaw = lastToolResult(ctx);
      if (!prepareRaw.isError) {
        const match = /"proposalId":"([^"]+)"/.exec(textsOf(prepareRaw.parts).join("\n"));
        if (match) proposalId = match[1]!;
      }
      return fauxAssistantMessage("提案已就绪，请确认。");
    },
  ]);
  assert.equal(prepareRaw?.isError, false, textsOf(prepareRaw?.parts ?? []).join("\n"));
  assert.ok(proposalId, "应返回 proposalId");
  assert.ok(getContinuationForProposal(runtime.database, proposalId), "应自动挂接活跃续剪委托");

  // 预设自动续剪回合的 Faux 步骤：检查工具列表裁剪、强调禁用工具、拦截未冻结 Flow 原片、放行已冻结混剪。
  let contTools: string[] = [];
  let contImportDenied: CapturedToolResult | undefined;
  let contUnfrozenDenied: CapturedToolResult | undefined;
  let contRenderOk: CapturedToolResult | undefined;
  let generatedRef: { artifactId: string; revisionId: string; digest: string } | undefined;

  runtime.host.faux!.setResponses([
    ctx => {
      contTools = getCurrentTools(ctx.messages).map(tool => tool.name);
      const runRow = runtime!.database.prepare(
        "SELECT id FROM production_runs WHERE proposal_id = ? LIMIT 1",
      ).get(proposalId) as { id: string };
      return fauxAssistantMessage([fauxToolCall("read_run", asJsonArgs({ runId: runRow.id }))]);
    },
    ctx => {
      const readRes = lastToolResult(ctx);
      assert.equal(readRes.isError, false, textsOf(readRes.parts).join("\n"));
      const runData = JSON.parse(textsOf(readRes.parts)[0]!) as {
        continuity?: { operationOutputs: Array<{ artifactId: string | null; revisionId: string | null }> };
      };
      const out = runData.continuity!.operationOutputs[0]!;
      const rev = runtime!.service.readRevision(ownerId, out.artifactId!, out.revisionId!);
      generatedRef = { artifactId: out.artifactId!, revisionId: out.revisionId!, digest: rev.digest };
      // 1) 直接强调 import_library_asset 必须被拦截。
      return fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "昨日未冻结走廊镜头" }))]);
    },
    ctx => {
      contImportDenied = lastToolResult(ctx);
      // 2) 在接续内偷用未冻结的跨会话 library_import Flow 原片必须被拦截。
      const badInputs = [
        { kind: "artifact_revision" as const, ...generatedRef! },
        { kind: "artifact_revision" as const, artifactId: unfrozenImport.artifactId, revisionId: unfrozenImport.revisionId, digest: unfrozenImport.digest },
      ];
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId: seeded.workId,
        title: "越权混入未冻结 Flow 原片",
        purpose: "draft",
        scope: "尝试混入未冻结素材",
        inputSources: badInputs,
        reviewInputs: [],
        operations: [{
          operationId: "render-bad",
          outputSlot: "v1",
          inputs: badInputs,
          parameters: {
            format: "mp4",
            assembly: "mixed_concat",
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 1 },
            ],
            segmentIds: ["s1", "s2"],
          },
          target: finalVideoTarget("越权成片"),
        }],
      }))]);
    },
    ctx => {
      contUnfrozenDenied = lastToolResult(ctx);
      // 3) 仅使用本次产出 + 已冻结的 library_import Flow 原片执行免费本地混剪 -> 放行！
      const okInputs = [
        { kind: "artifact_revision" as const, ...generatedRef! },
        { kind: "artifact_revision" as const, artifactId: frozenImport.artifactId, revisionId: frozenImport.revisionId, digest: frozenImport.digest },
      ];
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId: seeded.workId,
        title: "受控接续成片",
        purpose: "draft",
        scope: "本次 Flow 产出与已冻结素材混剪",
        inputSources: okInputs,
        reviewInputs: [],
        operations: [{
          operationId: "render-ok",
          outputSlot: "v1",
          inputs: okInputs,
          parameters: {
            format: "mp4",
            assembly: "mixed_concat",
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 1 },
            ],
            segmentIds: ["s1", "s2"],
          },
          target: finalVideoTarget("接续成品"),
        }],
      }))]);
    },
    ctx => {
      contRenderOk = lastToolResult(ctx);
      return fauxAssistantMessage("已完成受控自动续剪交付。");
    },
  ]);

  // 确认提案触发真实生产 + 自动续剪回合。
  const proposal = runtime.database.prepare("SELECT digest FROM proposals WHERE id = ?").get(proposalId) as { digest: string };
  await runtime.service.acceptProposal(ownerId, proposalId, { commandId: cmd(), proposalDigest: proposal.digest });

  await until(async () => {
    const state = runtime!.database.prepare("SELECT state FROM director_continuations WHERE proposal_id = ?").pluck().get(proposalId) as string;
    return state === "completed" || state === "failed";
  }, "自动续剪完成");
  await waitIdle(runtime, convB);

  assert.equal(contTools.includes("import_library_asset"), false, "接续回合工具表严禁暴露 import_library_asset");
  assert.equal(contTools.includes("review_media"), false, "接续回合工具表严禁暴露 review_media");
  assert.equal(contImportDenied?.isError, true, "接续回合强调 import_library_asset 必须被拦截");
  assert.equal(contUnfrozenDenied?.isError, true, "接续回合混入未冻结跨会话 Flow 原片必须被拦截");
  assert.equal(contRenderOk?.isError, false, `合法冻结素材应允许续剪: ${textsOf(contRenderOk!.parts).join("\n")}`);

  // 下一正常回合恢复 import_library_asset 与 review_media。
  let nextTools: string[] = [];
  await sendTurn(runtime, convB, "好了，接下来回到正常对话", [
    ctx => {
      nextTools = getCurrentTools(ctx.messages).map(tool => tool.name);
      return fauxAssistantMessage("已回到正常模式。");
    },
  ]);
  assert.equal(nextTools.includes("import_library_asset"), true, "正常回合应恢复 import_library_asset");
  assert.equal(nextTools.includes("review_media"), true, "正常回合应恢复 review_media");
});

test("4. 普通 Pi 端到端闭环：库复用 + 独立配音多段直走 mixed_concat（非 code_project）-> 审片看帧 -> patch 精修与 Flow 守卫 -> 改后复核 + Gemini Schema 净化", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-wire-e2e-"));
  const asr = await setupAsrStub(dir);
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    asr.restore();
    await rm(dir, { recursive: true, force: true });
  });

  const brollFile = path.join(dir, "factory-broll.mp4");
  const presenterFile = path.join(dir, "presenter.mp4");
  const narrationFile = path.join(dir, "voiceover.mp3");
  const flowRawFile = path.join(dir, "unauth-flow.mp4");
  await makeVideoFile(brollFile, { color: "0x2b8a3e", durationSec: 3, freqHz: 440 });
  await makeVideoFile(presenterFile, { color: "0x1c7ed6", durationSec: 3, freqHz: 520 });
  await makeAudioFile(narrationFile, 2.5, 640);
  await makeVideoFile(flowRawFile, { color: "0xe03131", durationSec: 3, freqHz: 700 });

  let now = "2026-12-16T08:00:00.000Z";
  const catalog: QuoteCatalog = { "render:mixed_concat": mixedRenderCatalogEntry() };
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

  // 昨日会话 A：1 条非 Flow 工厂航拍空镜 + 1 条 Flow 原片（用于验证 patch 换画也受 Flow 守卫）。
  const convA = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "昨天素材" }).conversation.id;
  await seedMediaArtifact(runtime, runtime.production!.blobs, convA, brollFile, "video/mp4", 3000, {
    title: "工厂航拍空镜",
    createdAt: "2026-12-16T08:00:00.000Z",
  });
  await seedHistoricalFlowRawVideo(runtime, {
    conversationId: convA,
    workTitle: "未授权 Flow 备用镜",
    artifactTitle: "昨日未授权Flow补镜",
    promptText: "实验室内红光扫过镜头",
    filePath: flowRawFile,
    durationMs: 3000,
    createdAt: "2026-12-16T09:00:00.000Z",
  });

  // 今日会话 B：上传讲解片段 + 独立配音（带词级边界），创建作品。
  now = "2026-12-17T10:00:00.000Z";
  const convB = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "端到端导演闭环" }).conversation.id;
  const workId = createWork(runtime.database, now, { ownerId, conversationId: convB }, "企业参观导览").id;
  const presenter = await seedMediaArtifact(runtime, runtime.production!.blobs, convB, presenterFile, "video/mp4", 3000, {
    title: "展厅讲解片段",
    workId,
    createdAt: now,
  });
  const narration = await seedMediaArtifact(runtime, runtime.production!.blobs, convB, narrationFile, "audio/mpeg", 2500, {
    title: "独立解说配音",
    workId,
    createdAt: now,
    dub: {
      text: "欢迎来到展厅工厂。",
      boundaries: [
        { text: "欢迎", offsetMs: 100, durationMs: 350 },
        { text: "来到", offsetMs: 500, durationMs: 350 },
        { text: "展厅", offsetMs: 900, durationMs: 400 },
        { text: "工厂。", offsetMs: 1400, durationMs: 450 },
      ],
    },
  });

  // 回合 1：无需用户抄 ID 复用历史空镜，直接走 render_project(mixed_concat) 合成两镜 + 独立配音（不建 code_project）。
  let importedBrollRaw: CapturedToolResult | undefined;
  let importedBroll!: LocalLibraryReuseResult;
  let mixedRenderRaw: CapturedToolResult | undefined;
  let mixedRunId = "";
  await sendTurn(runtime, convB, "复用昨天的工厂航拍空镜，和本作品的讲解片段、独立配音直接合成一条横屏草稿，关原声只保留完整配音", [
    fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "工厂航拍空镜", dateRange: "yesterday", workId }))]),
    ctx => {
      importedBrollRaw = lastToolResult(ctx);
      if (importedBrollRaw.isError) return fauxAssistantMessage("导入失败。");
      importedBroll = JSON.parse(textsOf(importedBrollRaw.parts)[0]!) as LocalLibraryReuseResult;
      const mixedInputs = [
        { kind: "artifact_revision" as const, artifactId: presenter.artifactId, revisionId: presenter.revisionId, digest: presenter.digest },
        { kind: "artifact_revision" as const, artifactId: importedBroll.artifactId, revisionId: importedBroll.revisionId, digest: importedBroll.digest },
        { kind: "artifact_revision" as const, artifactId: narration.artifactId, revisionId: narration.revisionId, digest: narration.digest },
      ];
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId,
        title: "企业导览初剪",
        purpose: "draft",
        scope: "两段视频与独立配音混剪",
        inputSources: mixedInputs,
        reviewInputs: [],
        operations: [{
          operationId: "mixed-1",
          outputSlot: "v1",
          inputs: mixedInputs,
          parameters: {
            format: "mp4",
            assembly: "mixed_concat",
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 0 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 3000, originalGain: 0 },
            ],
            segmentIds: ["seg-presenter", "seg-broll"],
            narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
          },
          target: finalVideoTarget("导览初剪成片"),
        }],
      }))]);
    },
    ctx => {
      mixedRenderRaw = lastToolResult(ctx);
      if (!mixedRenderRaw.isError) {
        const match = /"runId":"([^"]+)"/.exec(textsOf(mixedRenderRaw.parts).join("\n"));
        if (match) mixedRunId = match[1]!;
      }
      return fauxAssistantMessage("已提交本地 mixed_concat 合成。");
    },
  ]);
  assert.equal(importedBrollRaw?.isError, false, textsOf(importedBrollRaw?.parts ?? []).join("\n"));
  assert.equal(mixedRenderRaw?.isError, false, textsOf(mixedRenderRaw?.parts ?? []).join("\n"));
  assert.ok(mixedRunId, "mixed_concat 应返回 runId");

  await until(async () => {
    const state = runtime!.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(mixedRunId) as string;
    return state === "succeeded" || state === "failed";
  }, "mixed_concat 合成完成");
  assert.equal(runtime.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(mixedRunId), "succeeded");

  // 回合 2：审片（read_run + review_media + 获授权 read_artifact 区间自动抽帧）+ exec3 edit_video(patch) 精修。
  let renderedArtifactId = "";
  let renderedRevisionId = "";
  let editableSegmentCount = 0;
  let reviewRaw: CapturedToolResult | undefined;
  let reviewRes!: ReviewMediaResult;
  let rangeFrames!: CapturedToolResult;
  let patchRaw: CapturedToolResult | undefined;
  let patchedRunId = "";
  await sendTurn(
    runtime,
    convB,
    "帮我审一下刚才合成的成片，可以看第 1 秒到第 4 秒的画面和对白；然后把第 1 镜做水平镜像并把 1 秒到 2.5 秒的右下角做局部柔化遮罩，原声尽量直拷贝保音。",
    [
      fauxAssistantMessage([fauxToolCall("read_run", asJsonArgs({ runId: mixedRunId }))]),
      ctx => {
        const runRes = lastToolResult(ctx);
        if (runRes.isError) return fauxAssistantMessage("read_run 失败。");
        const runJson = JSON.parse(textsOf(runRes.parts)[0]!) as {
          continuity?: {
            editableTimeline?: { available: boolean; shots?: Array<{ shotIndex: number; segmentId: string }> };
            operationOutputs: Array<{ artifactId: string | null; revisionId: string | null }>;
          };
        };
        editableSegmentCount = runJson.continuity?.editableTimeline?.shots?.length ?? 0;
        renderedArtifactId = runJson.continuity?.operationOutputs[0]?.artifactId ?? "";
        renderedRevisionId = runJson.continuity?.operationOutputs[0]?.revisionId ?? "";
        if (!renderedArtifactId || !renderedRevisionId) return fauxAssistantMessage("缺少成片输出。");
        return fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs({
          artifactId: renderedArtifactId,
          revisionId: renderedRevisionId,
          rangeMs: { startMs: 1000, endMs: 4000 },
          includeAsr: true,
        }))]);
      },
      ctx => {
        reviewRaw = lastToolResult(ctx);
        if (!reviewRaw.isError) reviewRes = JSON.parse(textsOf(reviewRaw.parts)[0]!) as ReviewMediaResult;
        return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({
          artifactId: renderedArtifactId,
          revisionId: renderedRevisionId,
        }))]);
      },
      ctx => {
        rangeFrames = lastToolResult(ctx);
        return fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
          action: "patch",
          runId: mixedRunId,
          baseRevisionId: renderedRevisionId,
          segmentTransforms: [{
            shotIndex: 1,
            flipHorizontal: true,
            timeAnchors: [{ sourceMs: 0, targetMs: 0 }, { sourceMs: 3000, targetMs: 3000 }],
          }],
          visualPatches: [{
            id: "corner_blur",
            kind: "blur_mask",
            startMs: 1000,
            endMs: 2500,
            blurStrength: 12,
            feather: 0.15,
            keyframes: [{ timeMs: 1000, x: 0.65, y: 0.65, width: 0.25, height: 0.25 }],
          }],
          audioProtection: "copy_if_compatible",
        }))]);
      },
      ctx => {
        patchRaw = lastToolResult(ctx);
        if (!patchRaw.isError) patchedRunId = (JSON.parse(textsOf(patchRaw.parts)[0]!) as { runId: string }).runId;
        return fauxAssistantMessage("已提交局部精修。");
      },
    ],
  );

  assert.equal(editableSegmentCount, 2, "read_run 应返回真实 2 镜可编辑时间线");
  assert.equal(reviewRaw?.isError, false, textsOf(reviewRaw?.parts ?? []).join("\n"));
  assert.equal(patchRaw?.isError, false, textsOf(patchRaw?.parts ?? []).join("\n"));
  assert.ok(patchedRunId);
  assert.equal(reviewRes.speech.status, "transcribed");
  assert.ok((reviewRes.speech.segments?.length ?? 0) >= 1);
  assert.equal(rangeFrames.isError, false, textsOf(rangeFrames.parts).join("\n"));
  assert.ok(imagesOf(rangeFrames.parts).length >= 1, "区间自动抽帧应返回真实帧图像");
  for (const label of textsOf(rangeFrames.parts).filter(t => t.startsWith("t="))) {
    const ms = Number(/t=(\d+)ms/.exec(label)?.[1]);
    assert.ok(ms >= 1000 && ms <= 4000, `自动抽帧时刻 ${ms}ms 必须在 [1000, 4000] 内`);
  }

  await until(async () => {
    const state = runtime!.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(patchedRunId) as string;
    return state === "succeeded" || state === "failed";
  }, "patch 精修完成");
  assert.equal(runtime.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(patchedRunId), "succeeded");

  // 回合 3：改后真实复核（read_run + review_media）；并顺带验证未获剪辑授权时 patch 偷换跨会话 Flow 原片被拒。
  let postPatchReviewRaw: CapturedToolResult | undefined;
  let postPatchReview!: ReviewMediaResult;
  let postPatchWidth = 0;
  let postPatchDuration = 0;
  let patchedArtId = "";
  let patchedRevId = "";
  await sendTurn(runtime, convB, "帮我复核一下精修后的新成片", [
    fauxAssistantMessage([fauxToolCall("read_run", asJsonArgs({ runId: patchedRunId }))]),
    ctx => {
      const runJson = JSON.parse(textsOf(lastToolResult(ctx).parts)[0]!) as {
        continuity?: { operationOutputs: Array<{ artifactId: string | null; revisionId: string | null; width: number | null; durationMs: number | null }> };
      };
      const out = runJson.continuity!.operationOutputs[0]!;
      postPatchWidth = out.width ?? 0;
      postPatchDuration = out.durationMs ?? 0;
      patchedArtId = out.artifactId!;
      patchedRevId = out.revisionId!;
      return fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs({ artifactId: patchedArtId, revisionId: patchedRevId }))]);
    },
    ctx => {
      postPatchReviewRaw = lastToolResult(ctx);
      if (!postPatchReviewRaw.isError) postPatchReview = JSON.parse(textsOf(postPatchReviewRaw.parts)[0]!) as ReviewMediaResult;
      return fauxAssistantMessage("复核完成。");
    },
  ]);
  assert.ok(postPatchWidth > 0 && postPatchDuration >= 5500, "精修后成片应具备真实宽高与约 6s 时长");
  assert.equal(postPatchReviewRaw?.isError, false, textsOf(postPatchReviewRaw?.parts ?? []).join("\n"));
  assert.equal(postPatchReview.artifactId, patchedArtId);
  assert.equal(postPatchReview.speech.status, "skipped");

  // 未授权剪辑回合里，把昨日未授权 Flow 原片导入后试图直接用于 patch 换画必须被 Flow 守卫拦截。
  let unauthImportFlowRaw: CapturedToolResult | undefined;
  let unauthPatchFlowBlocked: CapturedToolResult | undefined;
  await sendTurn(runtime, convB, "复用昨天的「昨日未授权Flow补镜」", [
    fauxAssistantMessage([fauxToolCall("import_library_asset", asJsonArgs({ query: "昨日未授权Flow补镜", dateRange: "yesterday", workId }))]),
    ctx => {
      unauthImportFlowRaw = lastToolResult(ctx);
      if (unauthImportFlowRaw.isError) return fauxAssistantMessage("导入失败。");
      const importedFlow = JSON.parse(textsOf(unauthImportFlowRaw.parts)[0]!) as LocalLibraryReuseResult;
      return fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
        action: "patch",
        runId: patchedRunId,
        baseRevisionId: patchedRevId,
        pictureReplacements: [{
          shotIndex: 2,
          source: { artifactId: importedFlow.artifactId, revisionId: importedFlow.revisionId },
          preserveOriginalAudio: true,
        }],
      }))]);
    },
    ctx => {
      unauthPatchFlowBlocked = lastToolResult(ctx);
      return fauxAssistantMessage("未擅自替换。");
    },
  ]);
  assert.equal(unauthImportFlowRaw?.isError, false, textsOf(unauthImportFlowRaw?.parts ?? []).join("\n"));
  assert.equal(unauthPatchFlowBlocked?.isError, true, "未获明确剪辑指令时 patch 引入跨会话 Flow 原片必须拦截");
  assert.match(textsOf(unauthPatchFlowBlocked!.parts).join("\n"), /Flow 原片/);
});

test("6. 生产隔离装配（creativeRunner）系统提示词替换为原生 /skills read + /workspace 且全部 24 个工具经 Gemini Schema 净化无禁用键", { timeout: 60_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-wire-prod-prompt-"));
  let prodRuntime: AgentRuntime | null = null;
  t.after(async () => {
    if (prodRuntime) await prodRuntime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const now = "2026-12-17T10:00:00.000Z";
  const catalog: QuoteCatalog = { "render:mixed_concat": mixedRenderCatalogEntry() };

  // 校验生产隔离装配（creativeRunner）系统提示词完整替换为原生 /skills read + /workspace 规则，且无残留 read_skill_file。
  const prodPrompt = buildAgentSystemPrompt(true);
  const offlinePrompt = buildAgentSystemPrompt(false);
  assert.match(offlinePrompt, /阅读技能参考文件用 read_skill_file/);
  assert.match(prodPrompt, /阅读技能参考文件用原生 read（\/skills 下只读资源）；代码工程在 \/workspace 用 write\/edit\/bash 准备和执行/);
  assert.ok(!prodPrompt.includes("read_skill_file"), "生产隔离装配系统提示词不得残留离线 read_skill_file");
  assert.match(prodPrompt, /Flow 视频.*purpose="draft".*禁附 render.*停等剪辑指令/);
  assert.match(prodPrompt, /activeContinuation/);
  assert.match(prodPrompt, /mixed_concat.*不.*code_project|不为常规拼合搭临时 code_project/);
  assert.match(prodPrompt, /review_media.*read_artifact/);

  // 真实 PiRuntimeHost + creativeRunner 装配验证 systemPrompt 实际注入到 provider 请求。
  prodRuntime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    creative: { runner: new CreativeRunner({ socketPath: path.join(dir, "runner.sock") }) },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => now,
    catalog: () => catalog,
  });
  const prodConv = prodRuntime.service.createConversation(ownerId, { commandId: cmd(), title: "生产提示词校验" }).conversation.id;
  let observedSystemPrompt = "";
  await sendTurn(prodRuntime, prodConv, "你好", [
    ctx => {
      observedSystemPrompt = getCurrentSystemPrompt(ctx.messages);
      return fauxAssistantMessage("你好。");
    },
  ]);
  assert.match(observedSystemPrompt, /阅读技能参考文件用原生 read（\/skills 下只读资源）；代码工程在 \/workspace 用 write\/edit\/bash 准备和执行/);
  assert.match(observedSystemPrompt, /创作工程位于 \/workspace，Skill 资源位于 \/skills 且只读；跨工具读写的文件存 \/workspace，\/tmp 只在单次 bash 有效，等写完再读/);
  assert.ok(!observedSystemPrompt.includes("read_skill_file"), "真实生产装配进入模型的系统提示词不得残留 read_skill_file");
  for (const skillName of ["multi-source-director", "flow-video", "video-generation", "flow-music", "colab-ltx-video"]) {
    assert.ok(observedSystemPrompt.includes(`<name>${skillName}</name>`), `生产装配应保留可见技能 ${skillName}`);
    assert.ok(observedSystemPrompt.includes(`/skills/${skillName}/SKILL.md`), `生产装配应将技能 ${skillName} 映射为 /skills 只读路径`);
  }

  // 校验全部 24 个注册业务工具（含 compactRefs 局部 $defs 压缩与新增工具）经 Gemini 净化无禁用关键字且 enum 均带 type。
  const defs = buildAgentTools({ current: null }, new BusinessTools(prodRuntime.database, () => now, () => catalog));
  assert.equal(defs.length, 24);
  const forbidden = new Set([
    "$schema", "$id", "$defs", "$ref", "definitions", "allOf", "if", "then", "else", "not",
    "oneOf", "const", "dependentRequired", "dependentSchemas", "dependencies", "pattern", "format",
    "minLength", "maxLength",
  ]);
  const assertGeminiClean = (node: unknown, label: string): void => {
    if (Array.isArray(node)) { node.forEach((item, i) => assertGeminiClean(item, `${label}[${i}]`)); return; }
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      assert.equal(forbidden.has(k), false, `${label}.${k} 不应出现在 Gemini Schema`);
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
        for (const [pName, pSchema] of Object.entries(v as Record<string, unknown>)) {
          assertGeminiClean(pSchema, `${label}.properties.${pName}`);
        }
        continue;
      }
      assertGeminiClean(v, `${label}.${k}`);
    }
    if (Array.isArray(rec.enum) && rec.enum.length > 0) {
      assert.equal(typeof rec.type, "string", `${label} enum 必须带 type`);
    }
  };
  for (const def of defs) {
    assertGeminiClean(sanitizeGeminiToolSchema(def.parameters as Record<string, unknown>), def.name);
  }
  const editVideoDef = defs.find(def => def.name === "edit_video");
  const feedbackDef = defs.find(def => def.name === "record_work_feedback");
  assert.ok(
    editVideoDef?.description.includes("patch(runId+baseRevisionId)")
      && editVideoDef.description.includes("nextShotFirstFrameMs")
      && editVideoDef.description.includes("targetLastFrameMs")
      && editVideoDef.description.includes("段内相对毫秒")
      && editVideoDef.description.includes("flipHorizontal")
      && editVideoDef.description.includes("全画面转码"),
  );
  assert.ok(feedbackDef?.description.includes("run.segments") && feedbackDef.description.includes("时间线"));
  const directorSkill = await readFile(path.join(defaultSkillsRoot, "multi-source-director/SKILL.md"), "utf8");
  assert.match(directorSkill, /返修上一版原生剪辑稿优先用.*runId, baseRevisionId.*继承.*切点/);
  assert.match(directorSkill, /实际 API 支持的参数与可行性.*如实分流/);
  assert.match(directorSkill, /左闭右开.*nextShotFirstFrameMs.*targetLastFrameMs/);
  assert.match(directorSkill, /framing.*前、中、后帧.*头顶留白.*工牌.*硬字幕.*遮挡/);
  assert.match(directorSkill, /可见文字.*商标.*反字/);
  assert.match(directorSkill, /受授权.*相邻.*朝向.*附件.*景别/);
  assert.match(directorSkill, /硬字幕.*角标.*样式/);
  assert.match(directorSkill, /段内相对毫秒.*0 -> 0.*绝对时间码/);
  assert.match(directorSkill, /音频.*直拷贝.*视频.*全画面转码/);
  assert.match(directorSkill, /run\.segments.*时间线.*segmentId/);
  assert.match(directorSkill, /异步.*自动唤醒.*成片已就绪.*当轮.*授权/);
  assert.match(directorSkill, /人脸口播选段.*整句词义.*词界.*空镜衔接.*不同对白硬对口型/);
});

test("5. W0 失败关闭回归：损坏的 target/scope 元数据与审片底层损坏记录（continuity/字幕/备选/文稿）绝不静默放行或伪装无底稿且错误脱敏", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-wire-failclosed-"));
  const asr = await setupAsrStub(dir);
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    asr.restore();
    await rm(dir, { recursive: true, force: true });
  });

  const clipFile = path.join(dir, "clip.mp4");
  const candFile = path.join(dir, "cand.mp4");
  await makeVideoFile(clipFile, { color: "0x1c7ed6", durationSec: 3, freqHz: 440 });
  await makeVideoFile(candFile, { color: "0x2b8a3e", durationSec: 2, freqHz: 520 });

  const now = "2026-12-17T10:00:00.000Z";
  runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => now,
    catalog: () => ({}),
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "失败关闭回归" }).conversation.id;
  const workA = seedConfirmedWork(db, now, { ownerId, conversationId: convId }).workId;
  const clipA = await seedMediaArtifact(runtime, blobs, convId, clipFile, "video/mp4", 3000, {
    title: "待检成片",
    workId: workA,
    createdAt: now,
  });
  const candA = await seedMediaArtifact(runtime, blobs, convId, candFile, "video/mp4", 2000, {
    title: "同作品备选",
    workId: workA,
    createdAt: now,
  });

  // 5a) assertMediaTargetScope：已存非空 target_json / review_context_json 损坏时必须失败关闭（TARGET_SCOPE_MISMATCH），不得当作无限制放行。
  const tools = new BusinessTools(db, () => now, () => ({}), undefined, blobs);
  const seedRunningContext = (text: string, corruptColumn: "target_json" | "review_context_json", corruptValue: string) => {
    const reqId = newAgentId("req");
    const msgId = newAgentId("msg");
    const mSeq = nextSeq(db, "messages", convId);
    const qSeq = (db.prepare("SELECT COALESCE(MAX(queue_seq),0)+1 FROM requests WHERE conversation_id = ?").pluck().get(convId) as number);
    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,review_context_json,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,'user','chat','running',?,?,?,?,?,?,?)`,
    ).run(
      msgId,
      convId,
      ownerId,
      reqId,
      text,
      corruptColumn === "target_json" ? corruptValue : null,
      corruptColumn === "review_context_json" ? corruptValue : null,
      JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatches: [] }),
      mSeq,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,mode,text,target_json,state,queue_seq,execution_epoch,model_binding_json,created_at,updated_at)
       VALUES(?,?,?,?,?,'new',?,?,'running',?,1,?,?,?)`,
    ).run(
      reqId,
      convId,
      ownerId,
      cmd(),
      msgId,
      text,
      corruptColumn === "target_json" ? corruptValue : null,
      qSeq,
      JSON.stringify({ providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL }),
      now,
      now,
    );
    return {
      actorId: ownerId,
      conversationId: convId,
      requestId: reqId,
      executionEpoch: 1,
      toolCallId: newAgentId("tc"),
      target: null,
      actionSourceMessageId: msgId,
    } as never;
  };

  const corruptTargetCtx = seedRunningContext("看看画面并做审片诊断，截第 1 秒", "target_json", "{BROKEN_SECRET_TARGET_JSON");
  await assert.rejects(
    () => tools.readArtifact(corruptTargetCtx, { artifactId: clipA.artifactId, revisionId: clipA.revisionId }),
    (err: { code?: string; message?: string }) =>
      err.code === "TARGET_SCOPE_MISMATCH"
      && !String(err.message).includes("BROKEN_SECRET_TARGET_JSON"),
    "坏 target_json 必须失败关闭且脱敏",
  );
  await assert.rejects(
    () => tools.reviewMedia(corruptTargetCtx, { artifactId: clipA.artifactId, revisionId: clipA.revisionId, includeAsr: true }),
    (err: { code?: string; message?: string }) =>
      err.code === "TARGET_SCOPE_MISMATCH"
      && !String(err.message).includes("BROKEN_SECRET_TARGET_JSON"),
  );
  await assert.rejects(
    () => tools.captureVideoFrame(corruptTargetCtx, { artifactId: clipA.artifactId, revisionId: clipA.revisionId, timeMs: 1000 }),
    (err: { code?: string; message?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
  );

  const corruptReviewCtx = seedRunningContext("看看画面", "review_context_json", '["not-an-object"]');
  await assert.rejects(
    () => tools.readArtifact(corruptReviewCtx, { artifactId: clipA.artifactId, revisionId: clipA.revisionId }),
    (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    "非对象结构的 review_context_json 同样必须失败关闭",
  );

  // 5b) media-review 区分合理缺失/已知不可用 vs 真正损坏异常（均脱敏，绝不静默伪装无底稿或跳过坏记录）。
  const validCtx = seedRunningContext("帮我审片并核对对白", "target_json", JSON.stringify({ artifactId: clipA.artifactId, revisionId: clipA.revisionId, workId: workA }));

  // 合理缺失：独立文件（run_id = null）正常通过并标注独立媒体文件。
  const standaloneReview = await tools.reviewMedia(validCtx, { artifactId: clipA.artifactId, revisionId: clipA.revisionId });
  assert.equal(standaloneReview.result.editableDraft.available, false);
  assert.match(standaloneReview.result.summary, /独立媒体文件/);

  // 已知不可用：关联 run 存在但非混剪时间线（如单镜 Flow 原片），正常返回 editableDraft.available=false 与准确原因。
  const flowRun = await seedHistoricalFlowRawVideo(runtime, {
    conversationId: convId,
    workTitle: "非混剪运行",
    artifactTitle: "单镜 Flow 产出",
    promptText: "测试镜头",
    filePath: clipFile,
    durationMs: 3000,
    createdAt: now,
  });
  const flowRunCtx = seedRunningContext("帮我审片", "target_json", JSON.stringify({ artifactId: flowRun.artifactId, revisionId: flowRun.revisionId, workId: flowRun.workId }));
  const knownUnavail = await tools.reviewMedia(flowRunCtx, { artifactId: flowRun.artifactId, revisionId: flowRun.revisionId });
  assert.equal(knownUnavail.result.editableDraft.available, false);
  assert.match(knownUnavail.result.summary, /关联运行暂无可局部修改的混剪时间线/);

  // 真正异常 1：关联 run 的 snapshot spec_json 损坏 -> readRunContinuityDetail 抛错，必须显式报错且脱敏，绝不伪装“无底稿”。
  const corruptRunWorkId = createWork(db, now, { ownerId, conversationId: convId }, "损坏快照作品").id;
  const badSnapId = newAgentId("snp");
  const badRunId = newAgentId("run");
  const badRunArtId = newAgentId("art");
  const badRunRevId = newAgentId("rev");
  const clipBytes = await readFile(clipFile);
  const badRunBlob = blobs.persist(ownerId, convId, clipBytes, "video/mp4", 3000);
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(badSnapId, "{CORRUPT_SECRET_SPEC", digestOf({ badSnapId }), now);
  const badRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id = ?").pluck().get(convId) as number);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,'succeeded',1,?,?,?)")
    .run(badRunId, ownerId, convId, corruptRunWorkId, badSnapId, "损坏快照运行", badRunSeq, now, now);
  const badRunContent = { format: "media", blobId: badRunBlob.id, mimeType: "video/mp4", durationMs: 3000 };
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,1,?,?,?)`,
  ).run(badRunArtId, convId, ownerId, "损坏快照成片", "video", corruptRunWorkId, badRunRevId, nextSeq(db, "artifacts", convId), now, now);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at)
     VALUES(?,?,1,?,'production_output',?,?,?)`,
  ).run(badRunRevId, badRunArtId, badRunId, digestOf(badRunContent), canonicalJson(badRunContent), now);
  const badRunCtx = seedRunningContext("帮我审片", "target_json", JSON.stringify({ artifactId: badRunArtId, revisionId: badRunRevId, workId: corruptRunWorkId }));
  await assert.rejects(
    () => tools.reviewMedia(badRunCtx, { artifactId: badRunArtId, revisionId: badRunRevId }),
    (err: { code?: string; message?: string }) =>
      err.code === "TEMPORARILY_UNAVAILABLE"
      && /时间线/.test(String(err.message))
      && !String(err.message).includes("CORRUPT_SECRET_SPEC"),
    "readRunContinuityDetail 抛错不得 catch 后伪装无底稿，且必须脱敏",
  );

  // 真正异常 2：独立新作品下备选素材 content_json 损坏 -> 不得 catch { continue } 静默跳过。
  const badCandWorkId = createWork(db, now, { ownerId, conversationId: convId }, "损坏备选作品").id;
  const badCandMain = await seedMediaArtifact(runtime, blobs, convId, clipFile, "video/mp4", 3000, {
    title: "正常主片",
    workId: badCandWorkId,
    createdAt: now,
  });
  const badCandArtId = newAgentId("art");
  const badCandRevId = newAgentId("rev");
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,1,?,?,?)`,
  ).run(badCandArtId, convId, ownerId, "损坏备选", "video", badCandWorkId, badCandRevId, nextSeq(db, "artifacts", convId), now, now);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at)
     VALUES(?,?,1,NULL,'user_upload',?,?,?)`,
  ).run(badCandRevId, badCandArtId, digestOf({ badCandRevId }), "{CORRUPT_CAND_SECRET", now);
  const badCandCtx = seedRunningContext("帮我审片", "target_json", JSON.stringify({ artifactId: badCandMain.artifactId, revisionId: badCandMain.revisionId, workId: badCandWorkId }));
  await assert.rejects(
    () => tools.reviewMedia(badCandCtx, { artifactId: badCandMain.artifactId, revisionId: badCandMain.revisionId }),
    (err: { code?: string; message?: string }) =>
      err.code === "TEMPORARILY_UNAVAILABLE"
      && /备选素材/.test(String(err.message))
      && !String(err.message).includes("CORRUPT_CAND_SECRET"),
    "损坏的备选记录不得静默跳过，且必须脱敏",
  );

  // 真正异常 3：同作品字幕记录损坏 -> includeAsr 核对时不得静默吞掉，也不得泄露原始字幕/JSON。
  const badSubArtId = newAgentId("art");
  const badSubRevId = newAgentId("rev");
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,1,?,?,?)`,
  ).run(badSubArtId, convId, ownerId, "损坏字幕", "script", workA, badSubRevId, nextSeq(db, "artifacts", convId), now, now);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at)
     VALUES(?,?,1,NULL,'tool_auxiliary',?,?,?)`,
  ).run(badSubRevId, badSubArtId, digestOf({ badSubRevId }), "{CORRUPT_SUB_SECRET_LINE", now);
  await assert.rejects(
    () => tools.reviewMedia(validCtx, { artifactId: clipA.artifactId, revisionId: clipA.revisionId, includeAsr: true }),
    (err: { code?: string; message?: string }) =>
      err.code === "TEMPORARILY_UNAVAILABLE"
      && /字幕(?:或文稿)?记录/.test(String(err.message))
      && !String(err.message).includes("CORRUPT_SUB_SECRET_LINE"),
    "损坏的字幕记录不得静默吞掉，且必须脱敏",
  );
  // 顺便确认前面种下的正常备选 candA 仍在 workA 下可用。
  assert.ok(candA.artifactId);
});
