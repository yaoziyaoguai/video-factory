import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { EventHub } from "../src/server/agent/event-log.js";
import {
  FlowBrowserUdsClient,
  FlowMediaPort,
  flowQuoteInputDigest,
  mergeAttemptAdditionalOutputsDetail,
  parseAttemptAdditionalOutputs,
} from "../src/server/agent/flow-browser-media.js";
import {
  inspectOwnerLibraryAssetByRef,
  listLibraryAssets,
  searchLibraryAssetMetadata,
  verifyLibraryAssetSelection,
} from "../src/server/agent/library-assets.js";
import {
  FLOW_MUSIC_BASE_URL,
  FLOW_VIDEO_BASE_URL,
  flowMusicProfile,
  flowVideoProfile,
} from "../src/server/agent/media-config.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { digestOf } from "../src/server/agent/util.js";
import type {
  ExecutionInput,
  ExternalMembershipQuote,
  LibraryAssetPage,
  LibrarySelection,
  MessageInput,
  OperationSpec,
} from "../src/shared/agent/generated/contracts.js";

const execFileAsync = promisify(execFile);
const ORIGIN = "http://127.0.0.1:4398";
const HEADERS = { origin: ORIGIN, "x-video-factory-request": "studio", "x-frame-draft-send": "1" };

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

async function makeVideoFixture(dest: string, color: string, freqHz: number, durationSec = 8): Promise<string> {
  mkdirSync(path.dirname(dest), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=1280x720:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:duration=${durationSec}`,
    "-map", "0:v", "-map", "1:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    dest,
  ]);
  return sha256File(dest);
}

async function makeWavFixture(dest: string, freqHz: number, durationSec = 3): Promise<string> {
  mkdirSync(path.dirname(dest), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
    "-ac", "2", "-c:a", "pcm_s16le",
    dest,
  ]);
  return sha256File(dest);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
}

async function startMultiOutputUdsSidecar(
  socketPath: string,
  config: {
    channel: "flow_video" | "flow_music";
    files: Array<{ filePath: string; sha256: string; contentType: string }>;
    wireStyle: "additionalMedia" | "mediaItems";
  },
): Promise<{ close: () => Promise<void>; requestedMediaPaths: string[] }> {
  const requestedMediaPaths: string[] = [];
  const unit = config.channel === "flow_video" ? "flow_video_credits" : "flow_music_credits";
  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://uds.local");
    if (req.method === "POST" && url.pathname === "/tasks") {
      const body = await readJsonBody(req);
      const attemptId = String(body.attemptId);
      const primary = config.files[0]!;
      const replyPayload: Record<string, unknown> = {
        attemptId,
        taskId: `flow-task-${attemptId}`,
        channel: config.channel,
        state: "succeeded",
        unit,
        creditsQuoted: 20,
        observedBalanceBefore: 500,
        observedBalanceAfter: 480,
        observedBalanceDelta: 20,
      };
      if (config.wireStyle === "additionalMedia") {
        replyPayload.mediaSha256 = primary.sha256;
        replyPayload.contentType = primary.contentType;
        replyPayload.additionalMedia = config.files.slice(1).map((item, idx) => ({
          ordinal: idx + 2,
          mediaIndex: idx + 1,
          mediaSha256: item.sha256,
          contentType: item.contentType,
        }));
      } else {
        replyPayload.mediaItems = config.files.map((item, idx) => ({
          ordinal: idx + 1,
          mediaIndex: idx,
          sha256: item.sha256,
          contentType: item.contentType,
        }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(replyPayload));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/media")) {
      requestedMediaPaths.push(`${url.pathname}${url.search}`);
      const rawIdx = url.searchParams.get("index");
      const idx = rawIdx === null ? 0 : Number(rawIdx);
      const file = config.files[idx];
      if (!file) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "MEDIA_UNAVAILABLE" }));
        return;
      }
      res.writeHead(200, {
        "content-type": file.contentType,
        "content-length": String(statSync(file.filePath).size),
        "x-media-sha256": file.sha256,
      });
      createReadStream(file.filePath).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    requestedMediaPaths,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

describe("S25-P1A-DIRECTOR 多输出候选全量入库、作品库展开复用与 L1/L2 资产留存", () => {
  it("Flow Video outputCount=3 同批返回 3 条候选：全量落 production_blobs、detail.additionalOutputs 持久化、作品库同组展开、直链下载与跨会话零积分复用且无影子卡", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-multi-vid-"));
    const nowIso = "2026-12-20T10:00:00.000Z";
    const sockPath = path.join(dir, "flow.sock");
    const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
    const httpApp = buildFrameApp({
      agent: { service: app.service, uiOrigin: ORIGIN, resolveOwner: req => String(req.headers["x-test-owner"] ?? "alice") },
    });

    const fixtureDir = path.join(dir, "fixtures");
    const cand1File = path.join(fixtureDir, "cand-1.mp4");
    const cand2File = path.join(fixtureDir, "cand-2.mp4");
    const cand3File = path.join(fixtureDir, "cand-3.mp4");
    const [sha1, sha2, sha3] = await Promise.all([
      makeVideoFixture(cand1File, "teal", 262, 8),
      makeVideoFixture(cand2File, "navy", 330, 8),
      makeVideoFixture(cand3File, "maroon", 392, 8),
    ]);
    const sidecar = await startMultiOutputUdsSidecar(sockPath, {
      channel: "flow_video",
      wireStyle: "additionalMedia",
      files: [
        { filePath: cand1File, sha256: sha1, contentType: "video/mp4" },
        { filePath: cand2File, sha256: sha2, contentType: "video/mp4" },
        { filePath: cand3File, sha256: sha3, contentType: "video/mp4" },
      ],
    });
    t.after(async () => {
      await sidecar.close();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const db = app.database;
    const blobs = app.production!.blobs;
    const convA = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "多候选试片会话" }).conversation;
    const convB = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "零积分复用会话" }).conversation;
    const workA = createWork(db, nowIso, { ownerId: "alice", conversationId: convA.id }, "海边日落多候选");

    const promptText = "海边日落航拍镜头，金色波光";
    const quoteParams = {
      modelId: "omni-flash-1.2",
      durationSeconds: 8,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
      outputCount: 3,
    };
    const quote: ExternalMembershipQuote = {
      channel: "flow_video",
      quoteId: "qt-multi-vid-3",
      credits: 20,
      maxCredits: 20,
      unit: "flow_video_credits",
      outputCount: 3,
      inputDigest: flowQuoteInputDigest({
        channel: "flow_video",
        modelId: "omni-flash-1.2",
        prompt: promptText,
        parameters: quoteParams,
      }),
      observedBalance: 500,
      expiresAt: "2099-01-01T00:00:00.000Z",
      quotedAt: nowIso,
    };
    const op: Extract<OperationSpec, { kind: "video" }> = {
      operationId: "shot-1",
      outputSlot: "out-1",
      kind: "video",
      model: {
        providerId: "flow-browser",
        modelId: "omni-flash-1.2",
        connectionId: "conn-flow-v",
        configurationRevisionId: "cfg-flow-v",
      },
      inputs: [{ kind: "text", text: promptText }],
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      externalQuote: quote,
      parameters: {
        durationSeconds: 8,
        aspectRatio: "16:9",
        resolution: "720p",
        audioMode: "native",
        outputCount: 3,
      },
    };
    const snapSpec = {
      type: "paid_production",
      workId: workA.id,
      title: "海边日落多候选",
      requestSource: { requestId: "req-multi-1", messageId: "msg-multi-1" },
      scope: "单镜 3 候选生成",
      purpose: "draft",
      inputSources: [],
      reviewInputs: [],
      operations: [op],
      finalOutput: { operationId: op.operationId, outputSlot: op.outputSlot },
      maxSpend: { currency: "CNY", amountMinor: 0 },
    };
    const runId = nextId("run");
    const snapId = nextId("snap");
    const propId = nextId("prop");
    const attemptId = nextId("att");
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, JSON.stringify(snapSpec), digestOf(snapSpec), nowIso);
    db.prepare(
      `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,'accepted','20 积分',?,1,?,?,?)`,
    ).run(propId, convA.id, "alice", digestOf({ propId }), JSON.stringify(snapSpec), "2099-01-01T00:00:00.000Z", ++seq, nowIso, nowIso);
    db.prepare(
      `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,'running',1,?,?,?)`,
    ).run(runId, "alice", convA.id, workA.id, snapId, propId, "海边日落多候选", ++seq, nowIso, nowIso);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'running')")
      .run(runId, op.operationId, JSON.stringify(op));
    db.prepare(
      `INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor)
       VALUES(?,?,?,1,?,'submit_started','unknown',0)`,
    ).run(attemptId, runId, op.operationId, `req-${attemptId}`);

    const udsClient = new FlowBrowserUdsClient({ socketPath: sockPath });
    const videoProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
    const musicProfile = flowMusicProfile("flow-lyria", FLOW_MUSIC_BASE_URL)!;
    const port = new FlowMediaPort(db, blobs, () => nowIso, {
      client: udsClient,
      resolveVideo: () => ({ profile: videoProfile }),
      resolveMusic: () => ({ profile: musicProfile }),
      workRoot: path.join(dir, "flow-work"),
    });
    const execInput: ExecutionInput = {
      runId,
      snapshotId: snapId,
      operationId: op.operationId,
      attemptId,
      requestIdentity: `req-${attemptId}`,
      operation: op,
      resolvedInputs: [],
    };
    const obs = await port.submit(execInput, issueSubmitPermit(attemptId, 1));
    assert.equal(obs.state, "succeeded");
    assert.ok(obs.blob);
    assert.equal(obs.blob.digest, sha1);
    assert.deepEqual(sidecar.requestedMediaPaths, [
      `/tasks/${attemptId}/media`,
      `/tasks/${attemptId}/media?index=1`,
      `/tasks/${attemptId}/media?index=2`,
    ]);

    // 1) 验证 production_attempt_outputs.detail.additionalOutputs 与 production_blobs 全量落盘
    const ao = attemptOutput(db, attemptId);
    assert.ok(ao);
    assert.equal(ao.blob_id, obs.blob.id);
    const extras = parseAttemptAdditionalOutputs(ao.detail);
    assert.equal(extras.length, 2);
    assert.deepEqual(extras.map(e => e.ordinal), [2, 3]);
    assert.deepEqual(extras.map(e => e.digest), [sha2, sha3]);
    for (const extra of extras) {
      assert.equal(extra.mimeType, "video/mp4");
      assert.ok(extra.durationMs !== null && extra.durationMs >= 7500);
      const bRow = blobs.get("alice", extra.blobId);
      assert.equal(bRow.digest, extra.digest);
      assert.ok(existsSync(blobs.filePath(bRow.digest)));
    }

    // 2) 通过真实 ProductionWorker.observe 发布主输出并校验额外候选完整性
    const worker = new ProductionWorker(db, () => nowIso, new EventHub(), blobs, port);
    const workerIdentity = (worker as unknown as { identity: string }).identity;
    db.prepare("UPDATE production_runs SET lease_owner=?, execution_epoch=1, lease_until=? WHERE id=?")
      .run(workerIdentity, "2099-01-01T00:00:00.000Z", runId);
    worker.observe({ runId, epoch: 1 }, obs);

    // 3) 作品库自动展开同一资产组下的主版本 v1 + 候选 #2 / #3
    const listRes = await httpApp.inject({
      method: "GET",
      url: "/api/agent/v1/library/assets",
      headers: { "x-test-owner": "alice" },
    });
    assert.equal(listRes.statusCode, 200, listRes.body);
    const page = listRes.json<LibraryAssetPage>();
    assert.equal(page.items.length, 1, "同批 3 个候选应归入同一资产组，不重复刷屏");
    const group = page.items[0]!;
    assert.equal(group.versions.length, 3);
    assert.deepEqual(
      group.versions.map(v => v.versionLabel),
      ["v1", "候选 #2 · 备选未采用", "候选 #3 · 备选未采用"],
    );
    assert.equal(group.latestVersion.blobId, obs.blob.id);
    const cand2Ver = group.versions[1]!;
    const cand3Ver = group.versions[2]!;
    assert.equal(cand2Ver.ref.kind, "attempt_output");
    assert.equal(cand2Ver.blobId, extras[0]!.blobId);
    assert.equal(cand3Ver.ref.kind, "attempt_output");
    assert.equal(cand3Ver.blobId, extras[1]!.blobId);
    assert.match(cand2Ver.sourceNote, /同批候选 #2/);

    // 检索与精确 ref 查询均可命中额外候选
    const searched = searchLibraryAssetMetadata(db, blobs, "alice", convB.id, nowIso, { query: "候选 #2", limit: 10 });
    assert.equal(searched.items.length, 1);
    assert.equal(searched.items[0]!.versions.length, 3);
    const inspected2 = inspectOwnerLibraryAssetByRef(db, blobs, "alice", cand2Ver.ref);
    assert.ok(inspected2);
    assert.equal(inspected2.version.blobId, extras[0]!.blobId);

    // 4) 额外候选原文件预览与下载接口畅通且字节完全一致
    const previewRes = await httpApp.inject({
      method: "GET",
      url: `/api/agent/v1/blobs/${cand2Ver.blobId}/content`,
      headers: { "x-test-owner": "alice" },
    });
    assert.equal(previewRes.statusCode, 200);
    assert.equal(createHash("sha256").update(previewRes.rawPayload).digest("hex"), sha2);
    const downloadRes = await httpApp.inject({
      method: "GET",
      url: `/api/agent/v1/blobs/${cand3Ver.blobId}/content?download=1`,
      headers: { "x-test-owner": "alice" },
    });
    assert.equal(downloadRes.statusCode, 200);
    assert.match(String(downloadRes.headers["content-disposition"]), /attachment/);
    assert.equal(createHash("sha256").update(downloadRes.rawPayload).digest("hex"), sha3);

    // 5) 跨会话零积分复用候选 #2，且 library_import 副本不会在作品库产生影子卡
    const verifiedCand2 = verifyLibraryAssetSelection(db, blobs, "alice", cand2Ver.ref);
    assert.equal(verifiedCand2.kind, "video");
    assert.match(verifiedCand2.title, /候选 #2/);
    assert.equal(verifiedCand2.content.format, "media");
    assert.equal(verifiedCand2.content.blobId, extras[0]!.blobId);

    // 越权/伪造 blobId 校验必须拒绝
    assert.throws(() => verifyLibraryAssetSelection(db, blobs, "bob", cand2Ver.ref), /没有找到/);
    assert.throws(
      () => verifyLibraryAssetSelection(db, blobs, "alice", { ...cand2Ver.ref, blobId: "blob-forged" } as typeof cand2Ver.ref),
      /没有找到/,
    );

    app.faux!.setResponses([fauxAssistantMessage("已本地复用候选 #2 原片。")]);
    const reuseSel: LibrarySelection[] = [{ kind: "library_asset", ref: cand2Ver.ref }];
    const msgInput: MessageInput = {
      commandId: nextId("cmd"),
      text: "直接复用刚才那个备选候选 #2 做剪辑",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
      librarySelections: reuseSel,
    };
    const sendRes = await httpApp.inject({
      method: "POST",
      url: `/api/agent/v1/conversations/${convB.id}/messages`,
      headers: { ...HEADERS, "x-test-owner": "alice" },
      payload: msgInput,
    });
    assert.equal(sendRes.statusCode, 202, sendRes.body);
    while (app.service.snapshot("alice", convB.id).activeRequestId) await delay(20);

    const snapB = app.service.snapshot("alice", convB.id);
    assert.equal(snapB.artifacts.items.length, 1);
    const importedRev = app.service.readRevision("alice", snapB.artifacts.items[0]!.id, snapB.artifacts.items[0]!.revisionId);
    assert.equal(importedRev.content.format, "media");
    assert.equal(importedRev.content.blobId, extras[0]!.blobId);

    // 过滤 library_import 影子卡：复用后作品库仍只有 1 组 3 个候选版本
    const afterReuse = listLibraryAssets(db, blobs, "alice", {});
    assert.equal(afterReuse.items.length, 1);
    assert.equal(afterReuse.items[0]!.versions.length, 3);
  });

  it("Flow Music mediaItems 双曲候选自动入库、detail JSON 合并保底与 worker 剔除篡改/跨账号候选", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-multi-mus-"));
    const nowIso = "2026-12-20T11:00:00.000Z";
    const sockPath = path.join(dir, "flow-music.sock");
    const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });

    const fixtureDir = path.join(dir, "fixtures");
    const wav1 = path.join(fixtureDir, "bgm-1.wav");
    const wav2 = path.join(fixtureDir, "bgm-2.wav");
    const [sha1, sha2] = await Promise.all([
      makeWavFixture(wav1, 440, 3),
      makeWavFixture(wav2, 523, 3),
    ]);
    const sidecar = await startMultiOutputUdsSidecar(sockPath, {
      channel: "flow_music",
      wireStyle: "mediaItems",
      files: [
        { filePath: wav1, sha256: sha1, contentType: "audio/wav" },
        { filePath: wav2, sha256: sha2, contentType: "audio/wav" },
      ],
    });
    t.after(async () => {
      await sidecar.close();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const db = app.database;
    const blobs = app.production!.blobs;
    const convA = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "配乐候选" }).conversation;
    const convBob = app.service.createConversation("bob", { commandId: nextId("cmd"), title: "他人配乐" }).conversation;
    const workA = createWork(db, nowIso, { ownerId: "alice", conversationId: convA.id }, "轻快钢琴 BGM");

    const promptText = "轻快温暖的钢琴背景音乐";
    const quoteParams = { modelId: "flow-lyria", format: "wav", outputCount: 2 };
    const quote: ExternalMembershipQuote = {
      channel: "flow_music",
      quoteId: "qt-multi-mus-2",
      credits: 20,
      maxCredits: 20,
      unit: "flow_music_credits",
      outputCount: 2,
      inputDigest: flowQuoteInputDigest({
        channel: "flow_music",
        modelId: "flow-lyria",
        prompt: promptText,
        parameters: quoteParams,
      }),
      observedBalance: 300,
      expiresAt: "2099-01-01T00:00:00.000Z",
      quotedAt: nowIso,
    };
    const op: Extract<OperationSpec, { kind: "music" }> = {
      operationId: "bgm-1",
      outputSlot: "out-bgm",
      kind: "music",
      model: {
        providerId: "flow-browser",
        modelId: "flow-lyria",
        connectionId: "conn-flow-m",
        configurationRevisionId: "cfg-flow-m",
      },
      inputs: [{ kind: "text", text: promptText }],
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      externalQuote: quote,
      parameters: { format: "wav", outputCount: 2 },
    };
    const snapSpec = {
      type: "paid_production",
      workId: workA.id,
      title: "轻快钢琴 BGM",
      requestSource: { requestId: "req-mus-1", messageId: "msg-mus-1" },
      scope: "2 轨音乐候选",
      purpose: "draft",
      inputSources: [],
      reviewInputs: [],
      operations: [op],
      finalOutput: { operationId: op.operationId, outputSlot: op.outputSlot },
      maxSpend: { currency: "CNY", amountMinor: 0 },
    };
    const runId = nextId("run");
    const snapId = nextId("snap");
    const propId = nextId("prop");
    const attemptId = nextId("att");
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, JSON.stringify(snapSpec), digestOf(snapSpec), nowIso);
    db.prepare(
      `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,'accepted','20 积分',?,1,?,?,?)`,
    ).run(propId, convA.id, "alice", digestOf({ propId }), JSON.stringify(snapSpec), "2099-01-01T00:00:00.000Z", ++seq, nowIso, nowIso);
    db.prepare(
      `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,'running',1,?,?,?)`,
    ).run(runId, "alice", convA.id, workA.id, snapId, propId, "轻快钢琴 BGM", ++seq, nowIso, nowIso);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'running')")
      .run(runId, op.operationId, JSON.stringify(op));
    db.prepare(
      `INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor)
       VALUES(?,?,?,1,?,'submit_started','unknown',0)`,
    ).run(attemptId, runId, op.operationId, `req-${attemptId}`);

    const udsClient = new FlowBrowserUdsClient({ socketPath: sockPath });
    const videoProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
    const musicProfile = flowMusicProfile("flow-lyria", FLOW_MUSIC_BASE_URL)!;
    const port = new FlowMediaPort(db, blobs, () => nowIso, {
      client: udsClient,
      resolveVideo: () => ({ profile: videoProfile }),
      resolveMusic: () => ({ profile: musicProfile }),
      workRoot: path.join(dir, "flow-mus-work"),
    });
    const obs = await port.submit(
      {
        runId,
        snapshotId: snapId,
        operationId: op.operationId,
        attemptId,
        requestIdentity: `req-${attemptId}`,
        operation: op,
        resolvedInputs: [],
      },
      issueSubmitPermit(attemptId, 1),
    );
    assert.equal(obs.state, "succeeded");
    const aoBefore = attemptOutput(db, attemptId)!;
    const extrasBefore = parseAttemptAdditionalOutputs(aoBefore.detail);
    assert.equal(extrasBefore.length, 1);
    assert.equal(extrasBefore[0]!.digest, sha2);

    // 注入一条既有 JSON 字段与一条跨账号恶意条目，验证合并保留既有字段且 worker observe 剔除跨账号条目
    const bobBlob = blobs.persist("bob", convBob.id, readFileSync(wav2), "audio/wav", 3000);
    const mergedWithExtraKey = mergeAttemptAdditionalOutputsDetail(
      JSON.stringify({ customMeta: "keep-me" }),
      [
        extrasBefore[0]!,
        { blobId: bobBlob.id, digest: bobBlob.digest, mimeType: "audio/wav", durationMs: 3000, ordinal: 3 },
      ],
    )!;
    assert.equal((JSON.parse(mergedWithExtraKey) as { customMeta?: string }).customMeta, "keep-me");
    db.prepare("UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?").run(mergedWithExtraKey, attemptId);

    const worker = new ProductionWorker(db, () => nowIso, new EventHub(), blobs, port);
    const workerIdentity = (worker as unknown as { identity: string }).identity;
    db.prepare("UPDATE production_runs SET lease_owner=?, execution_epoch=1, lease_until=? WHERE id=?")
      .run(workerIdentity, "2099-01-01T00:00:00.000Z", runId);
    worker.observe({ runId, epoch: 1 }, obs);

    const aoAfter = attemptOutput(db, attemptId)!;
    const parsedAfter = JSON.parse(aoAfter.detail!) as { customMeta?: string };
    assert.equal(parsedAfter.customMeta, "keep-me", "清理非法额外候选时不得破坏 detail 中既有结构化字段");
    const extrasAfter = parseAttemptAdditionalOutputs(aoAfter.detail);
    assert.deepEqual(extrasAfter.map(e => e.blobId), [extrasBefore[0]!.blobId], "跨账号伪造候选必须被 worker 剔除");

    const assets = listLibraryAssets(db, blobs, "alice", { kind: "audio", source: "flow" });
    assert.equal(assets.items.length, 1);
    assert.deepEqual(assets.items[0]!.versions.map(v => v.versionLabel), ["v1", "候选 #2 · 备选未采用"]);
    const verifiedTrack2 = verifyLibraryAssetSelection(db, blobs, "alice", assets.items[0]!.versions[1]!.ref);
    assert.equal(verifiedTrack2.kind, "audio");
    assert.equal(verifiedTrack2.content.format, "media");
    assert.equal(verifiedTrack2.content.blobId, extrasBefore[0]!.blobId);
  });

  it("L1 核心创作资产全量免误清（含同批额外候选/部分失败成功镜/user_upload/capture_video_frame/dub_free/code_project），仅超龄 L2 纯本地 FFmpeg 合成草稿可释放", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-l1-retention-"));
    const oldIso = "2026-07-01T10:00:00.000Z";
    const nowIso = "2026-12-20T10:00:00.000Z";
    const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
    t.after(async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const db = app.database;
    const blobs = new ProductionBlobs(db, dir, () => oldIso);
    const retention = new MediaRetention(db, blobs, () => nowIso, 30);

    const owner = "alice";
    const otherOwner = "bob";
    const convA = app.service.createConversation(owner, { commandId: nextId("cmd"), title: "L1 留存测试" }).conversation.id;
    const convB = app.service.createConversation(otherOwner, { commandId: nextId("cmd"), title: "他人隔离" }).conversation.id;
    const workA = createWork(db, oldIso, { ownerId: owner, conversationId: convA }, "主作品");
    const workB = createWork(db, oldIso, { ownerId: otherOwner, conversationId: convB }, "他人作品");

    let localSeq = 0;
    const persistBlob = (own: string, conv: string, tag: string, mime: string, size: number) => {
      const buf = Buffer.alloc(size);
      buf.write(tag);
      return blobs.persist(own, conv, buf, mime, mime.startsWith("image/") ? null : 5000);
    };
    const insertRev = (params: {
      own?: string;
      conv?: string;
      workId?: string | null;
      artId: string;
      revId: string;
      kind: string;
      title: string;
      originKind: string;
      content: unknown;
      binding?: unknown;
      runId?: string | null;
    }) => {
      const own = params.own ?? owner;
      const conv = params.conv ?? convA;
      db.prepare(
        `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,1,?,?,?)`,
      ).run(params.artId, conv, own, params.title, params.kind, params.workId ?? workA.id, params.revId, ++localSeq, oldIso, oldIso);
      db.prepare(
        `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at)
         VALUES(?,?,1,?,?,?,?,?,?)`,
      ).run(
        params.revId,
        params.artId,
        params.runId ?? null,
        params.originKind,
        digestOf(params.content),
        JSON.stringify(params.content),
        params.binding ? JSON.stringify(params.binding) : null,
        oldIso,
      );
    };
    const insertRun = (own: string, conv: string, workId: string, runId: string, state: string, spec: unknown, proposalId: string | null) => {
      const snapId = `snap-${runId}`;
      if (proposalId) {
        db.prepare(
          `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at)
           VALUES(?,?,?,?,?,'accepted','报价',?,?,?,?)`,
        ).run(proposalId, conv, own, digestOf({ proposalId }), JSON.stringify(spec), nowIso, ++localSeq, oldIso, oldIso);
      }
      db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
        .run(snapId, JSON.stringify(spec), digestOf({ runId, spec }), oldIso);
      db.prepare(
        `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,created_seq,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(runId, own, conv, workId, snapId, proposalId, `运行-${runId}`, state, ++localSeq, oldIso, oldIso);
    };

    // —— L1 核心创作资产（全部超 170 天、未定稿、非当前 work draft/approved） ——
    // 1) 外部 Flow 多输出：主输出 + 同批 additionalOutputs 候选 #2 / #3
    const extPrimary = persistBlob(owner, convA, "l1-flow-primary", "video/mp4", 4096);
    const extCand2 = persistBlob(owner, convA, "l1-flow-cand-2", "video/mp4", 4128);
    const extCand3 = persistBlob(owner, convA, "l1-flow-cand-3", "video/mp4", 4160);
    const extMultiSpec = { operations: [{ operationId: "op-multi", kind: "video", model: { providerId: "flow-browser", modelId: "omni-flash-1.2" } }] };
    insertRun(owner, convA, workA.id, "run-l1-multi", "succeeded", extMultiSpec, "prop-l1-multi");
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES('run-l1-multi','op-multi',?,'succeeded',?)")
      .run(JSON.stringify(extMultiSpec.operations[0]), extPrimary.id);
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billing_final) VALUES('att-l1-multi','run-l1-multi','op-multi',1,'req-l1-multi','observed','succeeded',0,1)").run();
    const multiDetail = mergeAttemptAdditionalOutputsDetail(null, [
      { blobId: extCand2.id, digest: extCand2.digest, mimeType: "video/mp4", durationMs: 5000, ordinal: 2 },
      { blobId: extCand3.id, digest: extCand3.digest, mimeType: "video/mp4", durationMs: 5000, ordinal: 3 },
    ])!;
    db.prepare("INSERT INTO production_attempt_outputs(attempt_id,blob_id,digest,exit_kind,detail,created_at,updated_at) VALUES('att-l1-multi',?,?, 'completed',?,?,?)")
      .run(extPrimary.id, extPrimary.digest, multiDetail, oldIso, oldIso);

    // 2) 部分失败运行中已成功的单镜（含额外候选）
    const partialOk = persistBlob(owner, convA, "l1-partial-shot-1", "video/mp4", 3200);
    const partialSpec = {
      operations: [
        { operationId: "s1", kind: "video", model: { providerId: "flow-browser", modelId: "omni-flash-1.2" } },
        { operationId: "s2", kind: "video", model: { providerId: "flow-browser", modelId: "omni-flash-1.2" } },
      ],
    };
    insertRun(owner, convA, workA.id, "run-l1-partial", "failed", partialSpec, "prop-l1-partial");
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES('run-l1-partial','s1',?,'succeeded',?)")
      .run(JSON.stringify(partialSpec.operations[0]), partialOk.id);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES('run-l1-partial','s2',?,'failed',NULL)")
      .run(JSON.stringify(partialSpec.operations[1]));

    // 3) 用户主动上传原片（user_upload，附带首帧和预览图，归属 workA 且超期未定稿）
    const uploadMain = persistBlob(owner, convA, "l1-user-upload-mp4", "video/mp4", 5120);
    const uploadFirstFrame = persistBlob(owner, convA, "l1-user-upload-ff", "image/jpeg", 768);
    const uploadPreview = persistBlob(owner, convA, "l1-user-upload-prev", "video/mp4", 2048);
    insertRev({
      artId: "art-l1-upload",
      revId: "rev-l1-upload",
      kind: "video",
      title: "实拍素材.mp4",
      originKind: "user_upload",
      content: {
        format: "media",
        blobId: uploadMain.id,
        mimeType: "video/mp4",
        durationMs: 5000,
        upload: {
          fileName: "实拍素材.mp4",
          sizeBytes: uploadMain.size_bytes,
          rights: "owned_or_licensed",
          previewBlobId: uploadPreview.id,
          firstFrame: { blobId: uploadFirstFrame.id, mimeType: "image/jpeg", width: 640, height: 360 },
        },
      },
    });

    // 4) 截帧参考图（capture_video_frame -> origin_kind='tool_auxiliary', kind='image'）
    const capturedFrame = persistBlob(owner, convA, "l1-captured-frame-png", "image/png", 1024);
    insertRev({
      artId: "art-l1-frame",
      revId: "rev-l1-frame",
      kind: "image",
      title: "实拍素材 截帧 2.50s",
      originKind: "tool_auxiliary",
      content: {
        format: "media",
        blobId: capturedFrame.id,
        mimeType: "image/png",
        durationMs: null,
        sources: [{
          provider: "user_upload",
          assetId: `frame-${uploadMain.digest.slice(0, 16)}-2500ms`,
          sourceUrl: `/api/agent/v1/blobs/${uploadMain.id}/content#t=2500ms`,
          creatorName: null,
          creatorUrl: null,
          licenseUrl: null,
          licenseName: "本地视频截帧（实拍素材 · 2.500s）",
          acquiredAt: oldIso,
          title: "实拍素材 截帧 2.50s",
        }],
      },
    });

    // 5) 免费 Edge 配音成稿（dub_free -> origin_kind='tool_auxiliary', content.dub）
    const dubFreeAudio = persistBlob(owner, convA, "l1-dub-free-mp3", "audio/mpeg", 1536);
    insertRev({
      artId: "art-l1-dub",
      revId: "rev-l1-dub",
      kind: "audio",
      title: "免费旁白成稿",
      originKind: "tool_auxiliary",
      content: {
        format: "media",
        blobId: dubFreeAudio.id,
        mimeType: "audio/mpeg",
        durationMs: 5000,
        dub: { text: "欢迎来到海边日落", voice: "zh-CN-XiaoxiaoNeural", rate: "+0%", granularity: "word", boundaries: [] },
      },
    });

    // 6) 代码动画工程源码 + 代码动画渲染产物（code_project）
    const codeSrcFile = persistBlob(owner, convA, "l1-code-src-py", "text/x-python", 896);
    const codeRenderedVideo = persistBlob(owner, convA, "l1-code-anim-mp4", "video/mp4", 6144);
    insertRev({
      artId: "art-l1-proj",
      revId: "rev-l1-proj",
      kind: "project",
      title: "Manim 动画工程",
      originKind: "tool_auxiliary",
      content: {
        format: "project",
        files: [{ relativePath: "src/scene.py", blobId: codeSrcFile.id, digest: codeSrcFile.digest, purpose: "entry" }],
        entrypoint: { argv: ["python", "src/scene.py"] },
        runtimeImage: "manim:fixture",
        sourceRevisions: [],
        timelineFiles: [],
        dependencyLocks: [],
      },
    });
    const codeSpec = {
      type: "local_creation",
      operations: [{
        operationId: "op-code",
        kind: "render",
        model: null,
        parameters: {
          assembly: "code_project",
          projectRevision: { artifactId: "art-l1-proj", revisionId: "rev-l1-proj" },
          expectedMediaKind: "video",
        },
      }],
    };
    insertRun(owner, convA, workA.id, "run-l1-code", "succeeded", codeSpec, null);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES('run-l1-code','op-code',?,'succeeded',?)")
      .run(JSON.stringify(codeSpec.operations[0]), codeRenderedVideo.id);
    insertRev({
      artId: "art-l1-code-out",
      revId: "rev-l1-code-out",
      kind: "video",
      title: "代码动画成片",
      originKind: "production_output",
      runId: "run-l1-code",
      content: { format: "media", blobId: codeRenderedVideo.id, mimeType: "video/mp4", durationMs: 5000 },
      binding: {
        workId: workA.id,
        groupId: "g1",
        itemId: "i1",
        inputSources: [],
        reviewInputs: [],
        purpose: "draft",
        runId: "run-l1-code",
        projectRevision: { artifactId: "art-l1-proj", revisionId: "rev-l1-proj" },
      },
    });

    // —— L2 可释放资产：已被新版取代的超龄纯本地 FFmpeg 合成过渡草稿 ——
    const l2MixedDraft = persistBlob(owner, convA, "l2-ffmpeg-mixed-draft", "video/mp4", 9216);
    const l2MixedSpec = {
      type: "local_creation",
      operations: [{ operationId: "op-mix", kind: "render", model: null, parameters: { assembly: "mixed_concat" } }],
    };
    insertRun(owner, convA, workA.id, "run-l2-mixed", "succeeded", l2MixedSpec, null);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES('run-l2-mixed','op-mix',?,'succeeded',?)")
      .run(JSON.stringify(l2MixedSpec.operations[0]), l2MixedDraft.id);
    insertRev({
      artId: "art-l2-mixed",
      revId: "rev-l2-mixed",
      kind: "video",
      title: "超龄过渡混剪草稿",
      originKind: "production_output",
      runId: "run-l2-mixed",
      content: { format: "media", blobId: l2MixedDraft.id, mimeType: "video/mp4", durationMs: 5000 },
    });

    const l2ConcatDraft = persistBlob(owner, convA, "l2-ffmpeg-concat-draft", "video/mp4", 8192);
    const l2ConcatSpec = {
      type: "local_creation",
      operations: [{ operationId: "op-cat", kind: "render", model: null, parameters: { assembly: "ordered_concat" } }],
    };
    insertRun(owner, convA, workA.id, "run-l2-concat", "succeeded", l2ConcatSpec, null);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES('run-l2-concat','op-cat',?,'succeeded',?)")
      .run(JSON.stringify(l2ConcatSpec.operations[0]), l2ConcatDraft.id);

    // Owner 隔离：bob 的超龄 L2 草稿与 L1 上传互不干扰 alice
    const bobUpload = persistBlob(otherOwner, convB, "bob-l1-upload", "image/png", 1200);
    insertRev({
      own: otherOwner,
      conv: convB,
      workId: workB.id,
      artId: "art-bob-upload",
      revId: "rev-bob-upload",
      kind: "image",
      title: "bob上传.png",
      originKind: "user_upload",
      content: { format: "media", blobId: bobUpload.id, mimeType: "image/png", durationMs: null },
    });

    const allL1Blobs = [
      extPrimary,
      extCand2,
      extCand3,
      partialOk,
      uploadMain,
      uploadFirstFrame,
      uploadPreview,
      capturedFrame,
      dubFreeAudio,
      codeSrcFile,
      codeRenderedVideo,
    ];
    const allL2Blobs = [l2MixedDraft, l2ConcatDraft];
    const expectedL1Bytes = allL1Blobs.reduce((s, b) => s + b.size_bytes, 0);
    const expectedL2Bytes = allL2Blobs.reduce((s, b) => s + b.size_bytes, 0);

    const usageBefore = retention.usage(owner);
    assert.equal(usageBefore.finalBytes, 0);
    assert.equal(usageBefore.reclaimableBytes, expectedL2Bytes, "仅超龄 L2 纯本地 FFmpeg 草稿应计入可释放字节");
    assert.equal(usageBefore.draftBytes, expectedL1Bytes + expectedL2Bytes);

    const swept = retention.sweepUnpinnedDraftBlobs(owner, { commandId: "cleanup-s25-l1", expectedRevision: 0 });
    assert.equal(swept.freedFiles, allL2Blobs.length);
    assert.equal(swept.freedBytes, expectedL2Bytes);
    assert.equal(swept.usage.reclaimableBytes, 0);
    assert.equal(swept.usage.draftBytes, expectedL1Bytes);

    for (const l1 of allL1Blobs) {
      assert.ok(existsSync(blobs.filePath(l1.digest)), `L1 资产 ${l1.id} 物理文件不得被清理`);
      assert.equal(blobs.get(owner, l1.id).id, l1.id);
    }
    for (const l2 of allL2Blobs) {
      assert.equal(existsSync(blobs.filePath(l2.digest)), false, `超龄 L2 FFmpeg 草稿 ${l2.id} 应被释放`);
      assert.throws(() => blobs.get(owner, l2.id), /已归档/);
    }

    // 确认已删除磁盘文件的候选不会被 library-assets 虚报
    await unlink(blobs.filePath(extCand3.digest));
    const listedAfterMissing = listLibraryAssets(db, blobs, owner, { source: "flow" });
    const multiAsset = listedAfterMissing.items.find(item => item.id === "op:run-l1-multi:op-multi")!;
    assert.ok(multiAsset);
    assert.deepEqual(
      multiAsset.versions.map(v => v.blobId),
      [extPrimary.id, extCand2.id],
      "磁盘缺失的额外候选必须被作品库安全过滤，完好候选保持可见",
    );

    // bob 自身 L1 上传免于清理
    const bobSwept = retention.sweepUnpinnedDraftBlobs(otherOwner);
    assert.equal(bobSwept.freedFiles, 0);
    assert.equal(blobs.get(otherOwner, bobUpload.id).id, bobUpload.id);
  });
});
