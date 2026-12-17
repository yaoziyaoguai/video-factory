import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { readDirectorContextForTurn, readWorkDirectorView } from "../src/server/agent/director/work-memory.js";
import { readRunContinuityDetail } from "../src/server/agent/director/run-continuity.js";
import { readRunAuthorizationSummary } from "../src/server/agent/director/work-assets-projection.js";
import { AgentError } from "../src/server/agent/errors.js";
import {
  armProposalContinuation,
  assertContinuationToolAllowed,
  bindContinuationToRun,
  enqueueContinuationOnRunTerminal,
  getContinuationForRun,
  isFlowRunAuthorizedByContinuation,
  readContinuationAllowedAssets,
  reconcileDirectorContinuations,
  startContinuationTurn,
} from "../src/server/agent/director/continuation.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { runRow } from "../src/server/agent/production-store.js";
import type { LocalCreationSpec, MessageInput, ProductionSpec, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";

const exec = promisify(execFile);
const ORIGIN = "http://127.0.0.1:4398";

let idSeq = 0;
const nextId = (prefix: string) => `${prefix}-${++idSeq}`;

async function makeVideoMp4(filePath: string, durationSec: number, color: string, freq = 440): Promise<string> {
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest",
    filePath,
  ]);
  return filePath;
}

function seedWork(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  ownerId: string,
  conversationId: string,
  title: string,
  now: string,
): string {
  return createWork(app.database, now, { ownerId, conversationId }, title).id;
}

function seedArtifactWithBlob(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    ownerId: string;
    conversationId: string;
    workId: string | null;
    title: string;
    kind: "video" | "audio" | "image";
    blobId: string;
    mimeType: string;
    durationMs: number | null;
    originKind: "production_output" | "user_upload" | "library_import" | "delivered";
    runId?: string | null;
    createdAt: string;
  },
): { artifactId: string; revisionId: string; digest: string } {
  const artifactId = nextId("art");
  const revisionId = nextId("rev");
  const digest = `${nextId("dig")}`.padEnd(64, "a").slice(0, 64);
  const contentJson = JSON.stringify({
    format: "media",
    blobId: params.blobId,
    mimeType: params.mimeType,
    durationMs: params.durationMs,
  });
  const seq = (app.database.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM artifacts WHERE conversation_id=?")
    .pluck().get(params.conversationId) as number);
  app.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)",
  ).run(artifactId, params.conversationId, params.ownerId, params.title, params.kind, params.workId, revisionId, seq, params.createdAt, params.createdAt);
  app.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,1,?,?,?,?,?)",
  ).run(revisionId, artifactId, params.runId ?? null, params.originKind, digest, contentJson, params.createdAt);
  app.database.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revisionId, params.blobId);
  return { artifactId, revisionId, digest };
}

test("directorContext 与 read_run：混合来源、使用/未使用/未知、同源去重、可编辑时间段、旧版本有界与跨作品/跨用户隔离", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-mem-"));
  let ts = Date.parse("2026-12-16T08:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const alice = "alice";
  const bob = "bob";
  const convAlice = app.service.createConversation(alice, { commandId: nextId("cmd"), title: "导演混合会话" }).conversation;
  const convBob = app.service.createConversation(bob, { commandId: nextId("cmd"), title: "他人会话" }).conversation;

  const workA = seedWork(app, alice, convAlice.id, "作品A-旅行短片", clock());
  const workB = seedWork(app, alice, convAlice.id, "作品B-独立广告", clock());
  const workC = seedWork(app, alice, convAlice.id, "作品C-代码工程成片", clock());
  const workBob = seedWork(app, bob, convBob.id, "Bob作品", clock());

  const clip1Path = await makeVideoMp4(path.join(dir, "clip1.mp4"), 4, "blue", 440);
  const clip2Path = await makeVideoMp4(path.join(dir, "clip2.mp4"), 5, "green", 520);
  const stockPath = await makeVideoMp4(path.join(dir, "stock.mp4"), 3, "yellow", 600);
  const cutV1Path = await makeVideoMp4(path.join(dir, "cut-v1.mp4"), 7, "red", 480);
  const cutV2Path = await makeVideoMp4(path.join(dir, "cut-v2.mp4"), 8, "purple", 560);
  const workBPath = await makeVideoMp4(path.join(dir, "work-b.mp4"), 4, "orange", 700);

  const blobClip1 = await blobs.persistFromFileAsync(alice, convAlice.id, clip1Path, "video/mp4", 4000);
  const blobClip2 = await blobs.persistFromFileAsync(alice, convAlice.id, clip2Path, "video/mp4", 5000);
  const blobStock = await blobs.persistFromFileAsync(alice, convAlice.id, stockPath, "video/mp4", 3000);
  const blobCutV1 = await blobs.persistFromFileAsync(alice, convAlice.id, cutV1Path, "video/mp4", 7000);
  const blobCutV2 = await blobs.persistFromFileAsync(alice, convAlice.id, cutV2Path, "video/mp4", 8000);
  const blobWorkB = await blobs.persistFromFileAsync(alice, convAlice.id, workBPath, "video/mp4", 4000);
  const blobBob = await blobs.persistFromFileAsync(bob, convBob.id, clip1Path, "video/mp4", 4000);

  // 1) 在作品 A 写入非 Flow（Colab + MiniMax）原片运行，再写入同内容摘要的重复上传以验证同源去重。
  const seedPaidRawRun = (
    ownerId: string,
    conversationId: string,
    workId: string,
    title: string,
    providerId: string,
    modelId: string,
    blobId: string,
    durationMs: number,
  ) => {
    const now = clock();
    const snapId = nextId("snp");
    const propId = nextId("prop");
    const runId = nextId("run");
    const actId = nextId("act");
    const authId = nextId("auth");
    const spec: ProductionSpec = {
      type: "paid_production",
      workId,
      title,
      requestSource: { requestId: nextId("req"), messageId: nextId("msg") },
      scope: "原片生成",
      purpose: "draft",
      inputSources: [],
      reviewInputs: [],
      operations: [{
        operationId: "shot-1",
        outputSlot: "out-1",
        kind: "video",
        model: { providerId, modelId, connectionId: "conn-1", configurationRevisionId: "cfg-1" },
        inputs: [{ kind: "text", text: `${title} 镜头提示` }],
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 100 },
        priceKind: "bounded",
        parameters: { durationSeconds: Math.round(durationMs / 1000), aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      }],
      finalOutput: { operationId: "shot-1", outputSlot: "out-1" },
      maxSpend: { currency: "CNY", amountMinor: 100 },
    };
    const seq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(conversationId) as number);
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(spec), "a".repeat(64), now);
    db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','测试报价','2099-01-01T00:00:00.000Z',1,?,?,?)")
      .run(propId, conversationId, ownerId, "b".repeat(64), JSON.stringify(spec), seq, now, now);
    db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)")
      .run(actId, ownerId, propId, "proposal_button", "{}", now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)")
      .run(runId, ownerId, conversationId, workId, snapId, propId, title, seq, now, now);
    db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)")
      .run(authId, propId, actId, runId, 100);
    const art = seedArtifactWithBlob(app, {
      ownerId, conversationId, workId, title, kind: "video", blobId, mimeType: "video/mp4", durationMs, originKind: "production_output", runId, createdAt: now,
    });
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(runId, "shot-1", JSON.stringify(spec.operations[0]), blobId, art.revisionId);
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'observed','succeeded',100,100,1)")
      .run(nextId("att"), runId, "shot-1", nextId("reqid"));
    return { runId, proposalId: propId, authId, ...art };
  };

  const raw1 = seedPaidRawRun(alice, convAlice.id, workA, "Colab原片1", "colab", "ltx-2.5", blobClip1.id, 4000);
  const raw2 = seedPaidRawRun(alice, convAlice.id, workA, "MiniMax原片2", "minimax", "MiniMax-H3", blobClip2.id, 5000);
  // 同源重复上传（同一 blobId/digest），应被去重不膨胀 readySources。
  seedArtifactWithBlob(app, {
    ownerId: alice, conversationId: convAlice.id, workId: workA, title: "重复上传副本1", kind: "video",
    blobId: blobClip1.id, mimeType: "video/mp4", durationMs: 4000, originKind: "user_upload", createdAt: clock(),
  });
  // 作品 A 免费素材采用（带有效 request_id 外键）
  const batchId = nextId("batch");
  const batchNow = clock();
  db.prepare("INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,references_json,created_seq,created_at,updated_at) VALUES(?,?,?,'req-s','user','chat','completed','搜素材',NULL,?,1,?,?)")
    .run("msg-s", convAlice.id, alice, JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatches: [] }), batchNow, batchNow);
  db.prepare("INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,mode,text,target_json,state,queue_seq,execution_epoch,model_binding_json,created_at,updated_at) VALUES(?,?,?,?,'msg-s','new','搜素材',NULL,'completed',1,1,?,?,?)")
    .run("req-s", convAlice.id, alice, nextId("cmd"), JSON.stringify({ providerId: "faux", modelId: "faux-1" }), batchNow, batchNow);
  db.prepare("INSERT INTO material_search_batches(id,owner_id,conversation_id,work_id,request_id,tool_call_id,message_id,query_json,results_json,retrieved_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(batchId, alice, convAlice.id, workA, "req-s", "tc-s", "msg-s", JSON.stringify({ kind: "video", query: "creek", provider: "pexels" }), "[]", batchNow, batchNow);
  db.prepare("INSERT INTO material_candidates(id,batch_id,owner_id,conversation_id,request_id,provider_asset_id,kind,download_url,metadata_json,imported_blob_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(nextId("cand"), batchId, alice, convAlice.id, "req-s", "pexels-creek-1", "video", "https://example.invalid/creek.mp4", JSON.stringify({ title: "溪流免费素材", provider: "pexels" }), blobStock.id, batchNow);

  // 作品 B 与 Bob 的独立运行，绝不能串入作品 A
  const rawB = seedPaidRawRun(alice, convAlice.id, workB, "作品B专属镜头", "colab", "ltx-2.5", blobWorkB.id, 4000);
  const rawBob = seedPaidRawRun(bob, convBob.id, workBob, "Bob私有镜头", "colab", "ltx-2.5", blobBob.id, 4000);

  // 2) 为作品 A 写入 4 个可编辑 mixed_concat 渲染版本（最新 v4 用 raw2 + stock，不再使用 raw1；验证旧版本裁切至 3 项且可按需恢复）。
  const seedMixedCut = (
    workId: string,
    title: string,
    clipArt: { artifactId: string; revisionId: string; digest: string },
    clipDurMs: number,
    outBlobId: string,
    outDurMs: number,
    remixOfRunId: string | null,
  ) => {
    const now = clock();
    const snapId = nextId("snp");
    const runId = nextId("run");
    const spec: LocalCreationSpec = {
      type: "local_creation",
      workId,
      title,
      requestSource: { requestId: nextId("req"), messageId: nextId("msg") },
      scope: "混剪成片",
      purpose: "draft",
      inputSources: [{ kind: "artifact_revision", artifactId: clipArt.artifactId, revisionId: clipArt.revisionId, digest: clipArt.digest }],
      reviewInputs: [],
      operations: [{
        operationId: "render-final",
        outputSlot: "final",
        kind: "render",
        model: null,
        inputs: [
          { kind: "artifact_revision", artifactId: clipArt.artifactId, revisionId: clipArt.revisionId, digest: clipArt.digest },
          { kind: "blob", blobId: blobStock.id, digest: blobStock.digest },
        ],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["seg-1", "seg-2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: clipDurMs, originalGain: 1 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 3000, originalGain: 1 },
          ],
        },
        target: { groupId: "grp-1", itemId: "item-1", baseRevisionId: null },
      }],
      finalOutput: { operationId: "render-final", outputSlot: "final" },
    };
    const seq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(convAlice.id) as number);
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(spec), "c".repeat(64), now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,remix_of_run_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?,'succeeded',1,?,?,?)")
      .run(runId, alice, convAlice.id, workId, snapId, remixOfRunId, title, seq, now, now);
    const art = seedArtifactWithBlob(app, {
      ownerId: alice, conversationId: convAlice.id, workId, title, kind: "video", blobId: outBlobId, mimeType: "video/mp4", durationMs: outDurMs, originKind: "production_output", runId, createdAt: now,
    });
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(runId, "render-final", JSON.stringify(spec.operations[0]), outBlobId, art.revisionId);
    return { runId, ...art };
  };

  const cut1 = seedMixedCut(workA, "成片v1", raw1, 4000, blobCutV1.id, 7000, null);
  const cut2 = seedMixedCut(workA, "成片v2", raw1, 4000, blobCutV1.id, 7000, cut1.runId);
  const cut3 = seedMixedCut(workA, "成片v3", raw1, 4000, blobCutV1.id, 7000, cut2.runId);
  const cut4 = seedMixedCut(workA, "成片v4", raw2, 5000, blobCutV2.id, 8000, cut3.runId);

  // 3) 作品 C：不透明 code_project 成片，验证素材使用状态诚实标 unknown。
  const rawC = seedPaidRawRun(alice, convAlice.id, workC, "作品C原片", "colab", "ltx-2.5", blobClip1.id, 4000);
  {
    const now = clock();
    const snapId = nextId("snp");
    const runId = nextId("run");
    const codeSpec = {
      type: "local_creation",
      workId: workC,
      title: "代码成片",
      requestSource: { requestId: nextId("req"), messageId: nextId("msg") },
      scope: "code_project",
      purpose: "draft",
      inputSources: [],
      reviewInputs: [],
      operations: [{
        operationId: "code-out",
        outputSlot: "final",
        kind: "render",
        model: null,
        inputs: [{ kind: "artifact_revision", artifactId: rawC.artifactId, revisionId: rawC.revisionId }],
        parameters: { assembly: "code_project", expectedMediaKind: "video", projectRevision: { artifactId: "art-proj", revisionId: "rev-proj" }, entry: "build.py" },
        target: { groupId: "grp-c", itemId: "item-c", baseRevisionId: null },
      }],
      finalOutput: { operationId: "code-out", outputSlot: "final" },
    };
    const seq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(convAlice.id) as number);
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(codeSpec), "e".repeat(64), now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,'succeeded',1,?,?,?)")
      .run(runId, alice, convAlice.id, workC, snapId, "代码成片", seq, now, now);
    const outC = seedArtifactWithBlob(app, {
      ownerId: alice, conversationId: convAlice.id, workId: workC, title: "代码成片", kind: "video", blobId: blobCutV1.id, mimeType: "video/mp4", durationMs: 7000, originKind: "production_output", runId, createdAt: now,
    });
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(runId, "code-out", JSON.stringify(codeSpec.operations[0]), blobCutV1.id, outC.revisionId);
  }

  // 验证作品 A 的 directorContext
  const ctxA = readDirectorContextForTurn(db, alice, convAlice.id, workA, ["video"]);
  assert.ok(ctxA);
  const viewA = ctxA.activeWork;
  assert.ok(viewA.historySummary.deduplicatedAlternatives >= 1, "同源重复上传应被去重");
  const raw1Item = viewA.sourceProgress.readySources.find(s => s.blobId === blobClip1.id);
  const raw2Item = viewA.sourceProgress.readySources.find(s => s.blobId === blobClip2.id);
  const stockItem = viewA.sourceProgress.readySources.find(s => s.blobId === blobStock.id);
  const cut4Item = viewA.sourceProgress.readySources.find(s => s.revisionId === cut4.revisionId);
  assert.equal(raw1Item?.usageStatus, "unused", "最新成片 v4 已不再使用 raw1，应准确标 unused");
  assert.equal(raw1Item?.duplicateCount, 1, "同摘要重复上传应记在 duplicateCount 上");
  assert.equal(raw2Item?.usageStatus, "used", "最新成片 v4 正在使用 raw2");
  assert.equal(stockItem?.usageStatus, "used", "最新成片 v4 正在使用免费素材 stock");
  assert.equal(cut4Item?.usageStatus, "used", "最新成片 v4 本身为活跃版本");
  assert.equal(cut4Item?.assetRole, "rendered_cut");

  // 验证可编辑版本精简只放最新 1 版（完整历史由 read_run / list_production 按需恢复）且携带真实时间段
  assert.equal(viewA.editableVersions.length, 1);
  assert.equal(viewA.historySummary.totalEditableVersions, 4);
  assert.equal(viewA.historySummary.omittedEditableVersions, 3);
  assert.equal(viewA.editableVersions[0]!.runId, cut4.runId);
  assert.equal(viewA.editableVersions[0]!.editable, true);
  assert.equal(viewA.editableVersions[0]!.totalDurationMs, 8000);
  assert.deepEqual(
    viewA.editableVersions[0]!.segments.map(s => [s.shotIndex, s.segmentId, s.timelineStartMs, s.timelineEndMs, s.sourceBlobId]),
    [
      [1, "seg-1", 0, 5000, blobClip2.id],
      [2, "seg-2", 5000, 8000, blobStock.id],
    ],
  );
  // 关联授权准确列出本作品授权，不混入作品 B 或 Bob
  assert.equal(viewA.authorizations.length, 2);
  assert.ok(viewA.authorizations.every(a => a.runId === raw1.runId || a.runId === raw2.runId));
  assert.ok(!viewA.sourceProgress.readySources.some(s => s.blobId === blobWorkB.id || s.blobId === blobBob.id));

  // 验证作品 C 的不透明 code_project 诚实标 unknown
  const viewC = readWorkDirectorView(db, alice, convAlice.id, workC);
  const rawCEntry = viewC.sourceProgress.readySources.find(s => s.blobId === blobClip1.id);
  assert.equal(rawCEntry?.usageStatus, "unknown");

  // 验证 readRunContinuityDetail 跨用户严格隔离（Bob 不可读 Alice 的 run）
  assert.throws(() => readRunContinuityDetail(db, blobs, bob, cut4.runId), /没有找到这个运行/);
  assert.throws(() => app.production!.readRunContinuity(bob, cut4.runId), /没有找到这个运行/);
  assert.throws(() => readRunContinuityDetail(db, blobs, alice, rawBob.runId), /没有找到这个运行/);

  // 验证 ProductionService.admitLocalRender 拦截跨作品 parent 与跨作品 artifact_revision 误选
  const badRenderBase = (artifact: { artifactId: string; revisionId: string; digest: string }): ToolRenderProject => ({
    workId: workA,
    title: "跨作品测试",
    scope: "测试",
    purpose: "draft",
    inputSources: [{ kind: "artifact_revision", artifactId: artifact.artifactId, revisionId: artifact.revisionId, digest: artifact.digest }],
    reviewInputs: [],
    operations: [{
      operationId: "r1",
      outputSlot: "out",
      inputs: [{ kind: "artifact_revision", artifactId: artifact.artifactId, revisionId: artifact.revisionId, digest: artifact.digest }],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["seg-1"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
      },
      target: {
        group: { mode: "create", key: "g", title: "测试", nextIntent: "剪辑" },
        item: { mode: "create", key: "i", label: "成片", role: "video", required: true },
      },
    }],
  });
  assert.throws(
    () => app.production!.admitLocalRender(alice, convAlice.id, { requestId: "req-x", messageId: "msg-x" }, badRenderBase(rawB)),
    /不能把其他作品的专属产物直接混入当前作品渲染/,
  );
  assert.throws(
    () => app.production!.admitLocalRender(alice, convAlice.id, { requestId: "req-x2", messageId: "msg-x2" }, badRenderBase(raw1), undefined, rawB.runId),
    /继承或局部修改的原运行不属于当前作品/,
  );
  assert.throws(
    () => app.production!.admitLocalRender(alice, convAlice.id, { requestId: "req-x3", messageId: "msg-x3" }, badRenderBase(raw1), undefined, rawBob.runId),
    /继承或局部修改的原运行不属于当前作品/,
  );
});

test("批次部分拒单/未提交与质量警告：保留原片、准确时长优先实测 blob、主动提供同作品替代候选且区分 unknown 不可替换", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-partial-"));
  let ts = Date.parse("2026-12-16T09:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const ownerId = "alice";
  const conv = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "部分失败恢复" }).conversation;
  const workId = seedWork(app, ownerId, conv.id, "四镜导览片", clock());
  const otherWorkId = seedWork(app, ownerId, conv.id, "无关作品", clock());

  const shot1File = await makeVideoMp4(path.join(dir, "s1.mp4"), 5, "blue", 440);
  const shot2File = await makeVideoMp4(path.join(dir, "s2.mp4"), 4, "green", 520);
  const otherWorkFile = await makeVideoMp4(path.join(dir, "other.mp4"), 4, "red", 600);
  // 真实 blob 时长 4960ms（与供应商 usage 5000ms 不同，read_run 须以实测 blob.duration_ms 为准）
  const blob1 = await blobs.persistFromFileAsync(ownerId, conv.id, shot1File, "video/mp4", 4960);
  const blob2 = await blobs.persistFromFileAsync(ownerId, conv.id, shot2File, "video/mp4", 4000);
  const blobOther = await blobs.persistFromFileAsync(ownerId, conv.id, otherWorkFile, "video/mp4", 4000);
  seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId: otherWorkId, title: "他作品干扰素材", kind: "video",
    blobId: blobOther.id, mimeType: "video/mp4", durationMs: 4000, originKind: "user_upload", createdAt: clock(),
  });

  // 构造 4 镜混合批次（shot-1 Flow 成功，shot-2 Colab 成功带 QC 警告，shot-3 政策拒单失败，shot-4 未提交即取消）
  const now = clock();
  const snapId = nextId("snp");
  const propId = nextId("prop");
  const runId = nextId("run");
  const actId = nextId("act");
  const authId = nextId("auth");
  const spec: ProductionSpec = {
    type: "paid_production",
    workId,
    title: "四镜混合原片",
    requestSource: { requestId: "req-batch", messageId: "msg-batch" },
    scope: "四镜生成",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [
      {
        operationId: "shot-1", outputSlot: "out-1", kind: "video",
        model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "flow-1", configurationRevisionId: "cfg-1" },
        inputs: [{ kind: "text", text: "镜头1 展厅开场" }],
        maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
      {
        operationId: "shot-2", outputSlot: "out-2", kind: "video",
        model: { providerId: "colab", modelId: "ltx-2.5", connectionId: "colab-1", configurationRevisionId: "cfg-2" },
        inputs: [{ kind: "text", text: "镜头2 展品近景" }],
        maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
      {
        operationId: "shot-3", outputSlot: "out-3", kind: "video",
        model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "flow-1", configurationRevisionId: "cfg-1" },
        inputs: [{ kind: "text", text: "镜头3 人物口播" }],
        maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
      {
        operationId: "shot-4", outputSlot: "out-4", kind: "video",
        model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "flow-1", configurationRevisionId: "cfg-1" },
        inputs: [{ kind: "text", text: "镜头4 结尾全景" }],
        maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
    ],
    finalOutput: { operationId: "shot-4", outputSlot: "out-4" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(spec), "a".repeat(64), now);
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','报价','2099-01-01T00:00:00.000Z',1,1,?,?)")
    .run(propId, conv.id, ownerId, "b".repeat(64), JSON.stringify(spec), now, now);
  db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)")
    .run(actId, ownerId, propId, "proposal_button", "{}", now);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,issue_json,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'failed',?,1,1,?,?)")
    .run(runId, ownerId, conv.id, workId, snapId, propId, spec.title, JSON.stringify({ code: "POLICY_BLOCKED", message: "第3镜触发人物内容限制" }), now, now);
  db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)")
    .run(authId, propId, actId, runId, 0);

  const art1 = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "四镜混合原片 · 视频片段 1", kind: "video",
    blobId: blob1.id, mimeType: "video/mp4", durationMs: 4960, originKind: "production_output", runId, createdAt: now,
  });
  const art2 = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "四镜混合原片 · 视频片段 2", kind: "video",
    blobId: blob2.id, mimeType: "video/mp4", durationMs: 4000, originKind: "production_output", runId, createdAt: now,
  });

  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, "shot-1", JSON.stringify(spec.operations[0]), blob1.id, art1.revisionId);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, "shot-2", JSON.stringify(spec.operations[1]), blob2.id, art2.revisionId);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'failed')")
    .run(runId, "shot-3", JSON.stringify(spec.operations[2]));
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'cancelled')")
    .run(runId, "shot-4", JSON.stringify(spec.operations[3]));

  const att1 = nextId("att");
  const att2 = nextId("att");
  const att3 = nextId("att");
  const att4 = nextId("att");
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final,usage_json) VALUES(?,?,?,1,?,'observed','succeeded',0,0,1,?)")
    .run(att1, runId, "shot-1", nextId("ri"), JSON.stringify({ mediaDurationMs: 5000, width: 1920, height: 1080, resolution: "1080p", flow: { downloadOption: "1080p_zero_credits" } }));
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'observed','succeeded',0,0,1)")
    .run(att2, runId, "shot-2", nextId("ri"));
  db.prepare("INSERT INTO production_attempt_outputs(attempt_id,blob_id,digest,exit_kind,detail,created_at,updated_at) VALUES(?,?,?,'completed',?,?,?)")
    .run(att2, blob2.id, blob2.digest, JSON.stringify({ kind: "finishing_qc", ok: true, checkedAt: now, width: 640, height: 360, fps: 24, durationMs: 4000, hasAudio: true, faststart: true, blackCount: 1, silentRatio: 0, warningCodes: ["BLACK_FRAMES"], blockingCodes: [], warnings: ["片尾检测到约 1.2 秒黑帧"] }), now, now);
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'observed','failed',0,0,1)")
    .run(att3, runId, "shot-3", nextId("ri"));
  db.prepare("INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES(?,?,?,1)")
    .run(att3, "obs-digest-3".padEnd(64, "0"), JSON.stringify({ observationId: nextId("obs"), attemptId: att3, state: "failed", providerTaskId: "tile-3", blob: null, observedAt: now, message: "平台内容政策拦截（prominent person）", billing: null }));
  // shot-4 仅 prepared 尚未提交就取消
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'prepared','cancelled',0,0,1)")
    .run(att4, runId, "shot-4", nextId("ri"));

  // 验证 read_run 视图
  const continuity = app.production!.readRunContinuity(ownerId, runId);
  assert.equal(continuity.preservedOutputs.length, 2);
  assert.deepEqual(continuity.preservedOutputs.map(o => o.operationId), ["shot-1", "shot-2"]);
  const op1 = continuity.operationOutputs.find(o => o.operationId === "shot-1")!;
  assert.equal(op1.durationMs, 4960, "实际媒体 blob.duration_ms 应优先于 usage.mediaDurationMs");
  assert.equal(op1.sourceCategory, "flow");
  assert.equal(continuity.qualityWarnings.length, 1);
  assert.equal(continuity.qualityWarnings[0]!.operationId, "shot-2");
  assert.match(continuity.qualityWarnings[0]!.warnings[0]!, /黑帧/);

  assert.equal(continuity.replaceableGaps.length, 2);
  const gap3 = continuity.replaceableGaps.find(g => g.operationId === "shot-3")!;
  const gap4 = continuity.replaceableGaps.find(g => g.operationId === "shot-4")!;
  assert.equal(gap3.submissionStatus, "failed");
  assert.equal(gap3.replaceable, true);
  assert.match(gap3.issueMessage ?? "", /prominent person/);
  assert.equal(gap4.submissionStatus, "cancelled_unsubmitted");
  assert.equal(gap4.replaceable, true);
  // 主动给出同作品去重替代候选（含 shot-1、shot-2），绝不混入 otherWorkId 素材
  assert.ok(gap3.sameWorkAlternatives.length >= 2);
  assert.ok(gap3.sameWorkAlternatives.every(c => c.blobId !== blobOther.id));
  assert.equal(continuity.authorization?.operationCounts.succeeded, 2);
  assert.equal(continuity.authorization?.operationCounts.failed, 1);
  assert.equal(continuity.authorization?.operationCounts.cancelledUnsubmitted, 1);

  // 验证 directorContext 同步保留部分失败批次的原片与可替换缺口
  const view = readWorkDirectorView(db, ownerId, conv.id, workId);
  assert.equal(view.sourceProgress.readySources.length, 2);
  assert.ok(view.sourceProgress.readySources.every(s => s.preservedFromIncompleteRun === true));
  assert.equal(view.productionGaps.length, 2);
  assert.ok(view.productionGaps.every(g => g.replaceable && g.replacementCandidates.length >= 2));

  // 再测一条处于 unknown 的运行：绝不能标为可替换（防重复提交）
  const unkRunId = nextId("run");
  const unkSnapId = nextId("snp");
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(unkSnapId, JSON.stringify({ ...spec, operations: [spec.operations[2]], finalOutput: { operationId: "shot-3", outputSlot: "out-3" } }), "f".repeat(64), clock());
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,'待核实任务','unknown',1,2,?,?)")
    .run(unkRunId, ownerId, conv.id, workId, unkSnapId, clock(), clock());
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'pending')")
    .run(unkRunId, "shot-3", JSON.stringify(spec.operations[2]));
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'submit_started','unknown',0,0,0)")
    .run(nextId("att"), unkRunId, "shot-3", nextId("ri"));
  const unkCont = app.production!.readRunContinuity(ownerId, unkRunId);
  assert.equal(unkCont.replaceableGaps.length, 1);
  assert.equal(unkCont.replaceableGaps[0]!.submissionStatus, "submitted_unknown");
  assert.equal(unkCont.replaceableGaps[0]!.replaceable, false);
  assert.deepEqual(unkCont.replaceableGaps[0]!.sameWorkAlternatives, []);
});

test("完整委托在部分失败后受控恢复续剪（非 Flow 与 Flow 混合）、并发幂等、全败取消、取消运行不续剪与白名单硬拦", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-cont-rec-"));
  let ts = Date.parse("2026-12-16T10:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const ownerId = "alice";
  const conv = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "部分失败自动恢复" }).conversation;
  const workId = seedWork(app, ownerId, conv.id, "导览成片", clock());
  const workB = seedWork(app, ownerId, conv.id, "另一作品", clock());

  // 1) 通过真实 sendMessage 建立带完整成片委托的源消息与请求（带有效 model_binding_json）
  app.faux!.setResponses([() => fauxAssistantMessage("收到，已准备制作方案。")]);
  const msgInput: MessageInput = {
    commandId: nextId("cmd"),
    text: "全权委托你做成一条10秒完整横屏成片，原片出好后自动本地合并交付，不用等我确认。",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  };
  const sendRes = await app.service.sendMessage(ownerId, conv.id, msgInput);
  assert.equal(sendRes.status, 202);
  while (app.service.snapshot(ownerId, conv.id).activeRequestId) await delay(15);
  const srcReqId = sendRes.receipt.requestId;
  const srcMsgId = sendRes.receipt.messageId;

  // 2) 构造非 Flow + Flow 混合批次提案并绑定完整委托，同时在作品内放入一条已认可的预先授权旧素材与一条未授权私有草稿
  const clipOkPath = await makeVideoMp4(path.join(dir, "ok.mp4"), 5, "blue", 440);
  const preAuthPath = await makeVideoMp4(path.join(dir, "preauth.mp4"), 5, "green", 520);
  const privPath = await makeVideoMp4(path.join(dir, "priv.mp4"), 4, "black", 600);
  const blobOk = await blobs.persistFromFileAsync(ownerId, conv.id, clipOkPath, "video/mp4", 5000);
  const blobPreAuth = await blobs.persistFromFileAsync(ownerId, conv.id, preAuthPath, "video/mp4", 5000);
  const blobPriv = await blobs.persistFromFileAsync(ownerId, conv.id, privPath, "video/mp4", 4000);

  const preAuthArt = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "预先认可素材", kind: "video",
    blobId: blobPreAuth.id, mimeType: "video/mp4", durationMs: 5000, originKind: "user_upload", createdAt: clock(),
  });
  db.prepare(
    "INSERT INTO work_review_confirmations(id,owner_id,conversation_id,work_id,group_id,item_id,action,subject_scope,subject_json,source_kind,source_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    nextId("cfm"), ownerId, conv.id, workId, "grp-preauth", "item-preauth", "approve", "work_item",
    JSON.stringify({ kind: "artifact_revision", artifactId: preAuthArt.artifactId, revisionId: preAuthArt.revisionId }),
    "user_message", srcMsgId, clock(),
  );

  const now = clock();
  const propId = nextId("prop");
  const snapId = nextId("snp");
  const runId = nextId("run");
  const actId = nextId("act");
  const spec: ProductionSpec = {
    type: "paid_production",
    workId,
    title: "双镜混合批次",
    requestSource: { requestId: srcReqId, messageId: srcMsgId },
    scope: "生成原片",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [
      {
        operationId: "shot-1", outputSlot: "out-1", kind: "video",
        model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "flow-1", configurationRevisionId: "cfg-1" },
        inputs: [{ kind: "text", text: "镜头1 海岸" }],
        maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
      {
        operationId: "shot-2", outputSlot: "out-2", kind: "video",
        model: { providerId: "colab", modelId: "ltx-2.5", connectionId: "colab-1", configurationRevisionId: "cfg-2" },
        inputs: [{ kind: "text", text: "镜头2 山谷" }],
        maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
    ],
    finalOutput: { operationId: "shot-2", outputSlot: "out-2" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','测试报价','2099-01-01T00:00:00.000Z',1,1,?,?)")
    .run(propId, conv.id, ownerId, "b".repeat(64), JSON.stringify(spec), now, now);
  const armed = armProposalContinuation(db, now, {
    ownerId, conversationId: conv.id, requestId: srcReqId, actionSourceMessageId: srcMsgId,
    proposalId: propId, proposalState: "ready", priceDisclosure: "测试报价", spec,
  });
  assert.equal(armed.armed, true);

  // 提案之后插入未授权私有草稿（绝不能进白名单）
  const privArt = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "未授权私有草稿", kind: "video",
    blobId: blobPriv.id, mimeType: "video/mp4", durationMs: 4000, originKind: "delivered", createdAt: clock(),
  });

  // 绑定受理运行，模拟 shot-1 成功保留、shot-2 失败导致 run.state = 'failed'
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(spec), "a".repeat(64), now);
  db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)").run(actId, ownerId, propId, "proposal_button", "{}", now);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'failed',1,1,?,?)")
    .run(runId, ownerId, conv.id, workId, snapId, propId, spec.title, now, now);
  db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)").run(nextId("auth"), propId, actId, runId, 0);
  const bound = bindContinuationToRun(db, now, { ownerId, conversationId: conv.id, workId, proposalId: propId, runId, actionId: actId });
  assert.equal(bound.bound, true);

  const okArt = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "双镜混合批次 · 视频片段 1", kind: "video",
    blobId: blobOk.id, mimeType: "video/mp4", durationMs: 5000, originKind: "production_output", runId, createdAt: now,
  });
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, "shot-1", JSON.stringify(spec.operations[0]), blobOk.id, okArt.revisionId);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'failed')")
    .run(runId, "shot-2", JSON.stringify(spec.operations[1]));

  // 并发/重复调用 enqueueContinuationOnRunTerminal + 重启恢复 reconcileDirectorContinuations：严格幂等仅唤醒 1 次！
  const failedRun = runRow(db, runId);
  const first = enqueueContinuationOnRunTerminal(db, clock(), failedRun, [{ artifactId: okArt.artifactId, revisionId: okArt.revisionId }]);
  const second = enqueueContinuationOnRunTerminal(db, clock(), failedRun, [{ artifactId: okArt.artifactId, revisionId: okArt.revisionId }]);
  const reconciled = reconcileDirectorContinuations(db, clock);
  assert.ok(first, "部分失败但保留成功原片与预先授权候选的完整委托应唤醒受控恢复接续");
  assert.equal(second, null, "重复调用必须幂等返回 null");
  assert.deepEqual(reconciled, [conv.id]);
  const contRow = getContinuationForRun(db, runId)!;
  assert.equal(contRow.state, "enqueued");
  assert.equal(contRow.attempt_count, 1);

  const started = startContinuationTurn(db, clock(), first.requestId);
  assert.ok(started);
  const reqRow = db.prepare("SELECT * FROM requests WHERE id=?").get(first.requestId) as import("../src/server/agent/conversation-store.js").RequestRow;
  assert.match(reqRow.text, /严禁悄悄重发付费生成/);
  assert.match(reqRow.text, /空白画面填补缺口/);

  // 验证允许清单包含 shot-1 保留原片 + 预先认可素材，且不含未授权私有草稿
  const allowed = readContinuationAllowedAssets(db, started);
  const allowedRevIds = new Set(allowed.revisions.map(r => r.revisionId));
  assert.equal(allowedRevIds.has(okArt.revisionId), true);
  assert.equal(allowedRevIds.has(preAuthArt.revisionId), true);
  assert.equal(allowedRevIds.has(privArt.revisionId), false);

  // 验证硬边界：禁调 prepare_production、禁跨作品、禁混入私有草稿，放行原范围内本地免费混剪与本 run Flow 原片授权
  assert.throws(() => assertContinuationToolAllowed(db, first.requestId, "prepare_production"), /不能重新发起付费提案/);
  assert.throws(
    () => assertContinuationToolAllowed(db, first.requestId, "render_project", {
      workId: workB, renderPurpose: "draft", isLocalRenderAdmission: true,
    }),
    /不能跨作品操作/,
  );
  assert.throws(
    () => assertContinuationToolAllowed(db, first.requestId, "render_project", {
      workId, renderPurpose: "draft", isLocalRenderAdmission: true, inputRevisionIds: [privArt.revisionId],
    }),
    /不在本次委托与获授权产出的允许清单内/,
  );
  assert.ok(
    assertContinuationToolAllowed(db, first.requestId, "render_project", {
      workId, renderPurpose: "draft", isLocalRenderAdmission: true,
      inputRevisionIds: [okArt.revisionId, preAuthArt.revisionId],
      inputBlobIds: [blobOk.id, blobPreAuth.id],
    }),
  );
  assert.equal(isFlowRunAuthorizedByContinuation(db, reqRow, [failedRun]), true);

  // 3) 对比测试：零保留产出且零预先授权素材的全败运行 -> 取消接续，绝不唤醒空白填补！
  const convEmptyFail = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "全败无备选" }).conversation;
  const workEmpty = seedWork(app, ownerId, convEmptyFail.id, "空作品", clock());
  app.faux!.setResponses([() => fauxAssistantMessage("收到。")]);
  const send2 = await app.service.sendMessage(ownerId, convEmptyFail.id, {
    ...msgInput, commandId: nextId("cmd"), target: null,
  });
  while (app.service.snapshot(ownerId, convEmptyFail.id).activeRequestId) await delay(15);
  const prop2 = nextId("prop");
  const snap2 = nextId("snp");
  const run2 = nextId("run");
  const act2 = nextId("act");
  const spec2: ProductionSpec = { ...spec, workId: workEmpty, operations: [spec.operations[1]!], finalOutput: { operationId: "shot-2", outputSlot: "out-2" } };
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','报价','2099-01-01T00:00:00.000Z',1,1,?,?)")
    .run(prop2, convEmptyFail.id, ownerId, "b".repeat(64), JSON.stringify(spec2), clock(), clock());
  armProposalContinuation(db, clock(), {
    ownerId, conversationId: convEmptyFail.id, requestId: send2.receipt.requestId, actionSourceMessageId: send2.receipt.messageId,
    proposalId: prop2, proposalState: "ready", priceDisclosure: "报价", spec: spec2,
  });
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snap2, JSON.stringify(spec2), "a".repeat(64), clock());
  db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)").run(act2, ownerId, prop2, "proposal_button", "{}", clock());
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'failed',1,1,?,?)")
    .run(run2, ownerId, convEmptyFail.id, workEmpty, snap2, prop2, "全败任务", clock(), clock());
  db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)").run(nextId("auth"), prop2, act2, run2, 0);
  bindContinuationToRun(db, clock(), { ownerId, conversationId: convEmptyFail.id, workId: workEmpty, proposalId: prop2, runId: run2, actionId: act2 });
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'failed')")
    .run(run2, "shot-2", JSON.stringify(spec2.operations[0]));

  const emptyResult = enqueueContinuationOnRunTerminal(db, clock(), runRow(db, run2), []);
  assert.equal(emptyResult, null);
  assert.equal(getContinuationForRun(db, run2)?.state, "cancelled");
  assert.equal(getContinuationForRun(db, run2)?.cancel_reason, "run_failed");

  // 4) 对比测试：用户主动取消运行（即使已有保留产出）-> 仍取消接续，绝不擅自自动剪！
  const convCancelled = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "用户取消" }).conversation;
  const workCancel = seedWork(app, ownerId, convCancelled.id, "取消作品", clock());
  app.faux!.setResponses([() => fauxAssistantMessage("收到。")]);
  const send3 = await app.service.sendMessage(ownerId, convCancelled.id, {
    ...msgInput, commandId: nextId("cmd"), target: null,
  });
  while (app.service.snapshot(ownerId, convCancelled.id).activeRequestId) await delay(15);
  const prop3 = nextId("prop");
  const snap3 = nextId("snp");
  const run3 = nextId("run");
  const act3 = nextId("act");
  const spec3: ProductionSpec = { ...spec, workId: workCancel };
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','报价','2099-01-01T00:00:00.000Z',1,1,?,?)")
    .run(prop3, convCancelled.id, ownerId, "b".repeat(64), JSON.stringify(spec3), clock(), clock());
  armProposalContinuation(db, clock(), {
    ownerId, conversationId: convCancelled.id, requestId: send3.receipt.requestId, actionSourceMessageId: send3.receipt.messageId,
    proposalId: prop3, proposalState: "ready", priceDisclosure: "报价", spec: spec3,
  });
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snap3, JSON.stringify(spec3), "a".repeat(64), clock());
  db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)").run(act3, ownerId, prop3, "proposal_button", "{}", clock());
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'cancelled',1,1,?,?)")
    .run(run3, ownerId, convCancelled.id, workCancel, snap3, prop3, "取消任务", clock(), clock());
  db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)").run(nextId("auth"), prop3, act3, run3, 0);
  bindContinuationToRun(db, clock(), { ownerId, conversationId: convCancelled.id, workId: workCancel, proposalId: prop3, runId: run3, actionId: act3 });

  const cancelledRes = enqueueContinuationOnRunTerminal(db, clock(), runRow(db, run3), []);
  assert.equal(cancelledRes, null);
  assert.equal(getContinuationForRun(db, run3)?.state, "cancelled");
  assert.equal(getContinuationForRun(db, run3)?.cancel_reason, "run_cancelled");
});

test("directorContext 预算与去重边界：20+图片与12次渲染绝不挤走原片；同 artifact 不同原始 revision 必须保留", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-budget-"));
  let ts = Date.parse("2026-12-16T12:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const ownerId = "alice";
  const conv = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "大数据量保护" }).conversation;
  const workId = seedWork(app, ownerId, conv.id, "多素材多渲染作品", clock());

  // 1) 先生成 3 条早期原片（其中 raw1 的 artifact 拥有 v1 与 v2 两个不同内容 blob/digest 的原始 revision）
  const rawBlob1V1 = blobs.persist(ownerId, conv.id, Buffer.from("raw-clip-1-v1-bytes"), "video/mp4", 6000);
  const rawBlob1V2 = blobs.persist(ownerId, conv.id, Buffer.from("raw-clip-1-v2-bytes"), "video/mp4", 7000);
  const rawBlob2 = blobs.persist(ownerId, conv.id, Buffer.from("raw-clip-2-bytes"), "video/mp4", 5000);

  const seedRawOp = (
    title: string,
    blobId: string,
    durationMs: number,
    existingArtifact?: { artifactId: string; revisionNumber: number },
  ) => {
    const now = clock();
    const snapId = nextId("snp");
    const propId = nextId("prop");
    const runId = nextId("run");
    const spec: ProductionSpec = {
      type: "paid_production",
      workId,
      title,
      requestSource: { requestId: nextId("req"), messageId: nextId("msg") },
      scope: "原片生成",
      purpose: "draft",
      inputSources: [],
      reviewInputs: [],
      operations: [{
        operationId: "shot-1",
        outputSlot: "out-1",
        kind: "video",
        model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "flow-1", configurationRevisionId: "cfg-1" },
        inputs: [{ kind: "text", text: `${title} 提示` }],
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "bounded",
        parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      }],
      finalOutput: { operationId: "shot-1", outputSlot: "out-1" },
      maxSpend: { currency: "CNY", amountMinor: 0 },
    };
    const seq = db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(conv.id) as number;
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(spec), "a".repeat(64), now);
    db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','报价','2099-01-01T00:00:00.000Z',1,?,?,?)")
      .run(propId, conv.id, ownerId, "b".repeat(64), JSON.stringify(spec), seq, now, now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)")
      .run(runId, ownerId, conv.id, workId, snapId, propId, title, seq, now, now);

    let artifactId: string;
    const revId = nextId("rev");
    const revNum = existingArtifact ? existingArtifact.revisionNumber : 1;
    const digest = `${nextId("rd")}`.padEnd(64, "d").slice(0, 64);
    const contentJson = JSON.stringify({ format: "media", blobId, mimeType: "video/mp4", durationMs });
    if (existingArtifact) {
      artifactId = existingArtifact.artifactId;
      db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,?,?,'production_output',?,?,?)")
        .run(revId, artifactId, revNum, runId, digest, contentJson, now);
      db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=?, updated_at=? WHERE id=?")
        .run(revId, revNum, now, artifactId);
    } else {
      const created = seedArtifactWithBlob(app, {
        ownerId, conversationId: conv.id, workId, title, kind: "video", blobId, mimeType: "video/mp4", durationMs, originKind: "production_output", runId, createdAt: now,
      });
      artifactId = created.artifactId;
      db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
        .run(runId, "shot-1", JSON.stringify(spec.operations[0]), blobId, created.revisionId);
      return { artifactId, revisionId: created.revisionId, digest: created.digest, runId };
    }
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blobId);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(runId, "shot-1", JSON.stringify(spec.operations[0]), blobId, revId);
    return { artifactId, revisionId: revId, digest, runId };
  };

  const raw1V1 = seedRawOp("主镜头原片", rawBlob1V1.id, 6000);
  // 同一 artifactId 下的不同原始 revision v2（不同 blobId 与 digest），绝不能仅因 artifactId 相同而被去重丢弃！
  const raw1V2 = seedRawOp("主镜头原片", rawBlob1V2.id, 7000, { artifactId: raw1V1.artifactId, revisionNumber: 2 });
  const raw2 = seedRawOp("副镜头原片", rawBlob2.id, 5000);

  // 同内容摘要重复副本（与 rawBlob2 内容一致），应被去重
  seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "副镜头重复副本", kind: "video",
    blobId: rawBlob2.id, mimeType: "video/mp4", durationMs: 5000, originKind: "user_upload", createdAt: clock(),
  });

  // 2) 再大量塞入 25 张后上传图片 + 12 次连续本地渲染成片
  for (let i = 0; i < 25; i++) {
    const imgBlob = blobs.persist(ownerId, conv.id, Buffer.from(`img-payload-${i}`), "image/png", null);
    seedArtifactWithBlob(app, {
      ownerId, conversationId: conv.id, workId, title: `参考图-${i + 1}`, kind: "image",
      blobId: imgBlob.id, mimeType: "image/png", durationMs: null, originKind: "user_upload", createdAt: clock(),
    });
  }

  let latestCutRunId = "";
  for (let i = 0; i < 12; i++) {
    const now = clock();
    const cutBlob = blobs.persist(ownerId, conv.id, Buffer.from(`cut-payload-${i}`), "video/mp4", 7000);
    const snapId = nextId("snp");
    const runId = nextId("run");
    latestCutRunId = runId;
    const spec: LocalCreationSpec = {
      type: "local_creation",
      workId,
      title: `成片渲染 v${i + 1}`,
      requestSource: { requestId: nextId("req"), messageId: nextId("msg") },
      scope: "混剪",
      purpose: "draft",
      inputSources: [{ kind: "artifact_revision", artifactId: raw1V2.artifactId, revisionId: raw1V2.revisionId, digest: raw1V2.digest }],
      reviewInputs: [],
      operations: [{
        operationId: "render-final",
        outputSlot: "final",
        kind: "render",
        model: null,
        inputs: [{ kind: "artifact_revision", artifactId: raw1V2.artifactId, revisionId: raw1V2.revisionId, digest: raw1V2.digest }],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["seg-1"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 7000, originalGain: 1 }],
        },
        target: { groupId: "g1", itemId: "i1", baseRevisionId: null },
      }],
      finalOutput: { operationId: "render-final", outputSlot: "final" },
    };
    const seq = db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(conv.id) as number;
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(spec), "c".repeat(64), now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,'succeeded',1,?,?,?)")
      .run(runId, ownerId, conv.id, workId, snapId, spec.title, seq, now, now);
    const outArt = seedArtifactWithBlob(app, {
      ownerId, conversationId: conv.id, workId, title: spec.title, kind: "video",
      blobId: cutBlob.id, mimeType: "video/mp4", durationMs: 7000, originKind: "production_output", runId, createdAt: now,
    });
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(runId, "render-final", JSON.stringify(spec.operations[0]), cutBlob.id, outArt.revisionId);
  }

  const view = readWorkDirectorView(db, ownerId, conv.id, workId);
  const shownBlobIds = new Set(view.sourceProgress.readySources.map(s => s.blobId));
  const shownRevIds = new Set(view.sourceProgress.readySources.map(s => s.revisionId));

  // 1) 25 张图片 + 12 次渲染绝不能把任何早期原片挤出 readySources
  assert.ok(view.sourceProgress.readySources.length <= 24, "readySources 应保持紧凑有界");
  assert.equal(shownBlobIds.has(rawBlob1V1.id), true, "同 artifact 的早期原始 revision v1 必须保留，不能仅因 artifactId 被去掉");
  assert.equal(shownBlobIds.has(rawBlob1V2.id), true, "同 artifact 的新原始 revision v2 必须保留");
  assert.equal(shownRevIds.has(raw1V1.revisionId), true);
  assert.equal(shownRevIds.has(raw1V2.revisionId), true);
  assert.equal(shownBlobIds.has(rawBlob2.id), true, "早期副镜头原片不得被 25 张图片和 12 次渲染挤走");
  assert.ok(view.historySummary.deduplicatedAlternatives >= 1, "同内容摘要副本仍须去重");
  assert.ok(view.historySummary.omittedReadySources > 0, "超出预算的图片应如实记录 omittedReadySources");

  // 2) 成片版本与授权列表保持精简：只返回最新 1 版可编辑成片，完整历史由 read_run / list_production 按需恢复
  assert.equal(view.editableVersions.length, 1);
  assert.equal(view.editableVersions[0]!.runId, latestCutRunId);
  assert.equal(view.historySummary.totalEditableVersions, 12);
  assert.equal(view.historySummary.omittedEditableVersions, 11);
  const renderedInReady = view.sourceProgress.readySources.filter(s => s.assetRole === "rendered_cut");
  assert.ok(renderedInReady.length <= 2, "多次渲染最多占 2 槽，不挤占原片");
});

test("read_run 按需有限返回 flipHorizontal / timeAnchors / visualPatches（图片可追溯且不泄露文字原文）/ audioProtection，且不扩大 directorContext", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-finishing-readrun-"));
  let ts = Date.parse("2026-12-16T14:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const ownerId = "alice";
  const conv = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "精修回读联调" }).conversation;
  const workId = seedWork(app, ownerId, conv.id, "精修测试作品", clock());

  const clipPath = await makeVideoMp4(path.join(dir, "clip.mp4"), 6, "blue", 440);
  const outPath = await makeVideoMp4(path.join(dir, "out.mp4"), 6, "green", 440);
  const clipBlob = await blobs.persistFromFileAsync(ownerId, conv.id, clipPath, "video/mp4", 6000);
  const outBlob = await blobs.persistFromFileAsync(ownerId, conv.id, outPath, "video/mp4", 6000);
  const patchImgBlob = blobs.persist(ownerId, conv.id, Buffer.from("fake-png-logo-bytes"), "image/png", null);

  const clipArt = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "主镜头原片", kind: "video",
    blobId: clipBlob.id, mimeType: "video/mp4", durationMs: 6000, originKind: "user_upload", createdAt: clock(),
  });
  const patchImgArt = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: "角标贴图PNG", kind: "image",
    blobId: patchImgBlob.id, mimeType: "image/png", durationMs: null, originKind: "user_upload", createdAt: clock(),
  });

  const secretPatchText = "敏感文字贴片原文不应通过read_run泄漏";
  const now = clock();
  const snapId = nextId("snp");
  const runId = nextId("run");
  const extendedSpec = {
    type: "local_creation",
    workId,
    title: "含视觉补丁与重定时的精修成片",
    requestSource: { requestId: nextId("req"), messageId: nextId("msg") },
    scope: "精修",
    purpose: "draft",
    inputSources: [
      { kind: "artifact_revision", artifactId: clipArt.artifactId, revisionId: clipArt.revisionId, digest: clipArt.digest },
      { kind: "artifact_revision", artifactId: patchImgArt.artifactId, revisionId: patchImgArt.revisionId, digest: patchImgArt.digest },
    ],
    reviewInputs: [],
    operations: [{
      operationId: "render-final",
      outputSlot: "final",
      kind: "render",
      model: null,
      inputs: [
        { kind: "artifact_revision", artifactId: clipArt.artifactId, revisionId: clipArt.revisionId, digest: clipArt.digest },
        { kind: "artifact_revision", artifactId: patchImgArt.artifactId, revisionId: patchImgArt.revisionId, digest: patchImgArt.digest },
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["seg-1"],
        audioProtection: "copy_if_compatible",
        segments: [{
          kind: "video",
          inputSlot: 0,
          startMs: 0,
          durationMs: 6000,
          originalGain: 1,
          flipHorizontal: true,
          timeAnchors: [
            { sourceMs: 0, targetMs: 0 },
            { sourceMs: 2000, targetMs: 3000 },
            { sourceMs: 6000, targetMs: 6000 },
          ],
        }],
        visualPatches: [
          {
            id: "vp-blur",
            kind: "blur_mask",
            startMs: 500,
            endMs: 2500,
            blurStrength: 16,
            feather: 0.2,
            keyframes: [{ timeMs: 500, x: 0.1, y: 0.1, width: 0.2, height: 0.15 }],
          },
          {
            id: "vp-text",
            kind: "text_patch",
            startMs: 1000,
            endMs: 3000,
            text: secretPatchText,
            textColor: "#FFFFFF",
            backgroundColor: "#000000",
            backgroundOpacity: 0.6,
            fontWeight: "bold",
            keyframes: [{ timeMs: 1000, x: 0.2, y: 0.8, width: 0.4, height: 0.1 }],
          },
          {
            id: "vp-logo",
            kind: "image_patch",
            startMs: 0,
            endMs: 6000,
            inputSlot: 1,
            fitMode: "contain",
            opacity: 0.9,
            keyframes: [{ timeMs: 0, x: 0.8, y: 0.05, width: 0.15, height: 0.15, rotationDeg: 5 }],
          },
        ],
      },
      target: { groupId: "g1", itemId: "i1", baseRevisionId: null },
    }],
    finalOutput: { operationId: "render-final", outputSlot: "final" },
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(extendedSpec), "a".repeat(64), now);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,'succeeded',1,1,?,?)")
    .run(runId, ownerId, conv.id, workId, snapId, extendedSpec.title, now, now);
  const outArt = seedArtifactWithBlob(app, {
    ownerId, conversationId: conv.id, workId, title: extendedSpec.title, kind: "video",
    blobId: outBlob.id, mimeType: "video/mp4", durationMs: 6000, originKind: "production_output", runId, createdAt: now,
  });
  db.prepare("UPDATE artifact_revisions SET creation_binding_json=? WHERE id=?")
    .run(JSON.stringify({ workId, groupId: "g1", itemId: "i1", role: "video", label: "成片" }), outArt.revisionId);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, "render-final", JSON.stringify(extendedSpec.operations[0]), outBlob.id, outArt.revisionId);

  // 1) read_run 按需返回完整有限配置，且图片贴片可追溯、文字贴片不泄露原文
  const detail = readRunContinuityDetail(db, blobs, ownerId, runId);
  assert.equal(detail.editableTimeline.available, true);
  if (detail.editableTimeline.available) {
    assert.equal(detail.editableTimeline.audioProtection, "copy_if_compatible");
    assert.equal(detail.editableTimeline.shots[0]!.flipHorizontal, true);
    assert.deepEqual(detail.editableTimeline.shots[0]!.timeAnchors, [
      { sourceMs: 0, targetMs: 0 },
      { sourceMs: 2000, targetMs: 3000 },
      { sourceMs: 6000, targetMs: 6000 },
    ]);
    const patches = detail.editableTimeline.visualPatches!;
    assert.equal(patches.length, 3);
    assert.equal(patches[0]!.kind, "blur_mask");
    assert.equal(patches[0]!.blurStrength, 16);
    assert.equal(patches[1]!.kind, "text_patch");
    assert.equal(patches[1]!.hasText, true);
    assert.equal(patches[1]!.textLength, [...secretPatchText].length);
    assert.equal(patches[2]!.kind, "image_patch");
    assert.deepEqual(patches[2]!.source, {
      kind: "artifact_revision",
      artifactId: patchImgArt.artifactId,
      revisionId: patchImgArt.revisionId,
      blobId: patchImgBlob.id,
      title: "角标贴图PNG",
    });
  }
  assert.equal(JSON.stringify(detail).includes(secretPatchText), false, "read_run 绝不能泄露文字贴片原文");

  // 2) directorContext 准确标记贴片图片已使用，但绝不膨胀或带入补丁配置/文字原文
  const view = readWorkDirectorView(db, ownerId, conv.id, workId);
  const logoEntry = view.sourceProgress.readySources.find(s => s.blobId === patchImgBlob.id);
  assert.equal(logoEntry?.usageStatus, "used", "用于 image_patch 的图片应准确标为 used");
  const viewStr = JSON.stringify(view);
  assert.equal(viewStr.includes(secretPatchText), false);
  assert.equal(viewStr.includes("visualPatches"), false, "每轮 directorContext 不展开 visualPatches 详情");
});

test("work-assets-projection：非空坏 JSON 绝不静默返回空授权或无跨作品占用，合法 NULL 缺省保持可用", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-proj-bad-json-"));
  let ts = Date.parse("2026-12-16T11:30:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const ownerId = "owner-bad-json";
  const conv = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "坏数据核验" }).conversation;
  const workA = seedWork(app, ownerId, conv.id, "作品A", clock());
  const workB = seedWork(app, ownerId, conv.id, "作品B", clock());
  const now = clock();

  // 1) 付费运行快照 spec_json 为非空坏 JSON -> readRunAuthorizationSummary 必抛受控 TEMPORARILY_UNAVAILABLE，绝不返回 settledMinor=0
  const propId = nextId("prop");
  const snapId = nextId("snp");
  const runId = nextId("run");
  const actId = nextId("act");
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','报价','2099-01-01T00:00:00.000Z',1,1,?,?)")
    .run(propId, conv.id, ownerId, "c".repeat(64), JSON.stringify({ workId: workA }), now, now);
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapId, "{broken-snapshot-json", "d".repeat(64), now);
  db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)")
    .run(actId, ownerId, propId, "proposal_button", "{}", now);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,1,?,?)")
    .run(runId, ownerId, conv.id, workA, snapId, propId, "损坏授权运行", now, now);
  db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)")
    .run(nextId("auth"), propId, actId, runId, 1200);

  assert.throws(
    () => readRunAuthorizationSummary(db, runRow(db, runId)),
    (err: unknown) => err instanceof AgentError && err.code === "TEMPORARILY_UNAVAILABLE" && /运行授权快照/.test(err.message),
  );

  // 2) 多作品会话下其他作品历史操作 spec_json 损坏 -> readWorkDirectorView 必抛受控 TEMPORARILY_UNAVAILABLE，绝不当作“无占用”放行
  const snapB = nextId("snp");
  const runB = nextId("run");
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapB, JSON.stringify({ type: "local_creation", workId: workB }), "e".repeat(64), now);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,'succeeded',1,2,?,?)")
    .run(runB, ownerId, conv.id, workB, snapB, "另一作品运行", now, now);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'succeeded')")
    .run(runB, "op-bad", "{corrupt-op-spec");

  assert.throws(
    () => readWorkDirectorView(db, ownerId, conv.id, workA),
    (err: unknown) => err instanceof AgentError && err.code === "TEMPORARILY_UNAVAILABLE" && /生产操作规格/.test(err.message),
  );

  // 3) 修复该条坏操作 JSON 后，合法 NULL 缺省（如 run.issue_json = NULL）正常投影
  db.prepare("UPDATE production_operations SET spec_json = ? WHERE run_id = ? AND id = ?")
    .run(JSON.stringify({ kind: "video", inputs: [] }), runB, "op-bad");
  const healthyView = readWorkDirectorView(db, ownerId, conv.id, workA);
  assert.equal(healthyView.workId, workA);
});

test("read_run 本地成片尺寸与时长严格复用精确匹配 finishing_qc 实测回执，无实测或摘要不符返回 null 不冒充声明尺寸", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-local-qc-dims-"));
  let ts = Date.parse("2026-12-16T12:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const ownerId = "owner-local-dims";
  const conv = app.service.createConversation(ownerId, { commandId: nextId("cmd"), title: "本地成片尺寸核验" }).conversation;
  const workId = seedWork(app, ownerId, conv.id, "尺寸核验作品", clock());
  const now = clock();

  const mp4Path = await makeVideoMp4(path.join(dir, "cut.mp4"), 6, "teal", 440);
  const blobMeasured = await blobs.persistFromFileAsync(ownerId, conv.id, mp4Path, "video/mp4", 6042);

  const seedLocalRenderRun = (options: {
    label: string;
    blobId: string;
    blobDigest: string;
    blobDurationNull?: boolean;
    attemptState?: "succeeded" | "failed";
    exitKind?: "completed" | "failed" | null;
    receiptBlobId?: string;
    receiptDigest?: string;
    detail?: string | null;
  }) => {
    const snapId = nextId("snp");
    const runId = nextId("run");
    const attId = nextId("att");
    if (options.blobDurationNull) {
      db.prepare("UPDATE production_blobs SET duration_ms = NULL WHERE id = ?").run(options.blobId);
    }
    const spec: LocalCreationSpec = {
      type: "local_creation",
      workId,
      title: options.label,
      requestSource: { requestId: nextId("req"), messageId: nextId("msg") },
      scope: "本地混剪",
      purpose: "draft",
      inputSources: [],
      reviewInputs: [],
      operations: [{
        operationId: "render-final",
        outputSlot: "final",
        kind: "render",
        model: null,
        inputs: [],
        // 声明尺寸刻意与实测不同（1280x720 vs 1920x1080），验证绝不用声明尺寸冒充实测。
        parameters: { assembly: "ordered_concat", audioMode: "preserve", format: "mp4", width: 1280, height: 720, fps: 24 },
        target: { groupId: "g1", itemId: "i1", baseRevisionId: null },
      }],
      finalOutput: { operationId: "render-final", outputSlot: "final" },
    };
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, JSON.stringify(spec), nextId("dig").padEnd(64, "0"), now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,'succeeded',1,?, ?, ?)")
      .run(runId, ownerId, conv.id, workId, snapId, options.label, ++idSeq, now, now);
    const outArt = seedArtifactWithBlob(app, {
      ownerId, conversationId: conv.id, workId, title: options.label, kind: "video",
      blobId: options.blobId, mimeType: "video/mp4", durationMs: options.blobDurationNull ? 0 : 6042,
      originKind: "production_output", runId, createdAt: now,
    });
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(runId, "render-final", JSON.stringify(spec.operations[0]), options.blobId, outArt.revisionId);
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final) VALUES(?,?,?,1,?,'observed',?,0,0,1)")
      .run(attId, runId, "render-final", nextId("ri"), options.attemptState ?? "succeeded");
    if (options.detail !== undefined || options.exitKind !== undefined) {
      db.prepare("INSERT INTO production_attempt_outputs(attempt_id,blob_id,digest,exit_kind,detail,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
        .run(
          attId,
          options.receiptBlobId ?? options.blobId,
          options.receiptDigest ?? options.blobDigest,
          options.exitKind ?? "completed",
          options.detail ?? null,
          now,
          now,
        );
    }
    return runId;
  };

  // 1) 正例：精确匹配 run/op/succeeded/completed/blobId+digest/ok=true 的本地终剪回执 -> 返回实测 1920x1080 且保留实测 blob 时长 6042ms
  const validReceipt = JSON.stringify({
    kind: "finishing_qc", ok: true, checkedAt: now, width: 1920, height: 1080, fps: 24, durationMs: 6000,
    hasAudio: true, faststart: true, blackCount: 0, silentRatio: 0, warningCodes: [], blockingCodes: [], warnings: [],
  });
  const okRunId = seedLocalRenderRun({
    label: "本机实测 1080p 成片", blobId: blobMeasured.id, blobDigest: blobMeasured.digest, detail: validReceipt,
  });
  const okDetail = readRunContinuityDetail(db, blobs, ownerId, okRunId);
  assert.equal(okDetail.operationOutputs[0]!.width, 1920);
  assert.equal(okDetail.operationOutputs[0]!.height, 1080);
  assert.equal(okDetail.operationOutputs[0]!.durationMs, 6042, "已有 blob.duration_ms 时保持优先");

  // 2) 正例：blob.duration_ms 缺省时由精确匹配回执补齐实测 durationMs
  const blobNoDur = blobs.persist(ownerId, conv.id, Buffer.from("local-cut-no-blob-dur"), "video/mp4", null);
  const durFallbackRunId = seedLocalRenderRun({
    label: "blob 缺时长由回执补齐", blobId: blobNoDur.id, blobDigest: blobNoDur.digest, blobDurationNull: true, detail: validReceipt,
  });
  const durDetail = readRunContinuityDetail(db, blobs, ownerId, durFallbackRunId);
  assert.equal(durDetail.operationOutputs[0]!.width, 1920);
  assert.equal(durDetail.operationOutputs[0]!.height, 1080);
  assert.equal(durDetail.operationOutputs[0]!.durationMs, 6000);
  assert.equal(durDetail.preservedOutputs[0]!.durationMs, 6000);

  // 3) 负例集合：历史无收据、摘要不符、ok=false、exit_kind=failed、attempt 非 succeeded、半残宽高 -> 绝不回退声明 1280x720，一律 null
  const invalidCases: Array<{ label: string; opts: Omit<Parameters<typeof seedLocalRenderRun>[0], "label" | "blobId" | "blobDigest"> }> = [
    { label: "历史无 finishing_qc 收据", opts: { detail: null } },
    { label: "收据摘要不匹配", opts: { receiptDigest: "f".repeat(64), detail: validReceipt } },
    { label: "收据 ok=false", opts: { detail: JSON.stringify({ ...JSON.parse(validReceipt), ok: false }) } },
    { label: "收据 exit_kind=failed", opts: { exitKind: "failed", detail: validReceipt } },
    { label: "尝试状态非 succeeded", opts: { attemptState: "failed", detail: validReceipt } },
    { label: "收据半残单边尺寸", opts: { detail: JSON.stringify({ ...JSON.parse(validReceipt), height: null }) } },
  ];
  for (const item of invalidCases) {
    const negRunId = seedLocalRenderRun({
      label: item.label, blobId: blobMeasured.id, blobDigest: blobMeasured.digest, ...item.opts,
    });
    const negDetail = readRunContinuityDetail(db, blobs, ownerId, negRunId);
    assert.equal(negDetail.operationOutputs[0]!.width, null, `${item.label} 不得用声明或无效回执冒充 width`);
    assert.equal(negDetail.operationOutputs[0]!.height, null, `${item.label} 不得用声明或无效回执冒充 height`);
  }
});
