import assert from "node:assert/strict";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import { searchLibraryAssetMetadata } from "../src/server/agent/library-assets.js";
import type { LibraryAssetPage, LibraryAssetSearchResult, LibrarySelection, MessageInput } from "../src/shared/agent/generated/contracts.js";

const ORIGIN = "http://127.0.0.1:4399";
const HEADERS = { origin: ORIGIN, "x-video-factory-request": "studio", "x-frame-draft-send": "1" };

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

function seedGeneratedRun(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    ownerId: string;
    conversationId: string;
    title: string;
    createdAt: string;
    opKind: "video" | "music" | "image" | "speech" | "render";
    providerId: string | null;
    modelId: string | null;
    mimeType: string;
    bytes: Buffer;
    durationMs: number | null;
    publishArtifact?: { artifactId: string; title: string; revisions?: Array<{ revisionId: string; bytes: Buffer; createdAt: string; durationMs: number | null }> };
    attemptOutput?: { attemptId: string; ordinal?: number; state?: string; exitKind?: string | null; usageJson?: string | null; createOpOutputBlob?: boolean };
    directOpOnly?: boolean;
  },
) {
  const db = app.database;
  const blobs = app.production!.blobs;
  const workId = nextId("work");
  const snapshotId = nextId("snap");
  const proposalId = nextId("prop");
  const runId = nextId("run");
  const opId = "shot-1";

  db.prepare("INSERT INTO works(id,owner_id,conversation_id,title,revision,created_at,updated_at) VALUES(?,?,?,?,1,?,?)")
    .run(workId, params.ownerId, params.conversationId, params.title, params.createdAt, params.createdAt);

  const opSpec = params.opKind === "render"
    ? {
        operationId: opId,
        outputSlot: "out-1",
        kind: "render",
        model: null,
        inputs: [],
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "bounded",
        parameters: { assembly: "ordered_concat", format: "mp4", width: 1280, height: 720, fps: 24 },
      }
    : {
        operationId: opId,
        outputSlot: "out-1",
        kind: params.opKind,
        model: {
          providerId: params.providerId ?? "faux",
          modelId: params.modelId ?? "demo-model",
          connectionId: "conn-1",
          configurationRevisionId: "cfg-1",
        },
        inputs: [],
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "bounded",
        parameters: params.opKind === "video"
          ? { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" }
          : params.opKind === "music"
            ? { prompt: "bgm" }
            : params.opKind === "image"
              ? { aspectRatio: "16:9" }
              : { voice: "zh-CN" },
      };

  const snapSpec = {
    type: "paid_production",
    workId,
    title: params.title,
    requestSource: { requestId: "req-seed", messageId: "msg-seed" },
    scope: "测试原片",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [opSpec],
    finalOutput: { operationId: opId, outputSlot: "out-1" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapshotId, JSON.stringify(snapSpec), "a".repeat(64), params.createdAt);
  db.prepare(
    `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,'accepted','测试报价',?,1,?,?,?)`,
  ).run(proposalId, params.conversationId, params.ownerId, "b".repeat(64), JSON.stringify(snapSpec), "2099-01-01T00:00:00.000Z", ++seq, params.createdAt, params.createdAt);
  db.prepare(
    `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)`,
  ).run(runId, params.ownerId, params.conversationId, workId, snapshotId, proposalId, params.title, ++seq, params.createdAt, params.createdAt);

  const primaryBlob = blobs.persist(params.ownerId, params.conversationId, params.bytes, params.mimeType, params.durationMs);
  db.prepare("UPDATE production_blobs SET created_at=? WHERE id=?").run(params.createdAt, primaryBlob.id);

  let latestRevisionId: string | null = null;
  const revisionIds: string[] = [];
  if (params.publishArtifact) {
    const { artifactId, title } = params.publishArtifact;
    const revEntries = params.publishArtifact.revisions ?? [{
      revisionId: nextId("rev"),
      bytes: params.bytes,
      createdAt: params.createdAt,
      durationMs: params.durationMs,
    }];
    const artKind = params.mimeType.startsWith("video/") ? "video" : params.mimeType.startsWith("audio/") ? "audio" : "image";
    db.prepare(
      `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,?,NULL,0,?,?,?)`,
    ).run(artifactId, params.conversationId, params.ownerId, title, artKind, workId, ++seq, params.createdAt, params.createdAt);
    let revNum = 0;
    for (const rev of revEntries) {
      revNum += 1;
      const revBlob = revNum === revEntries.length && rev.bytes === params.bytes
        ? primaryBlob
        : blobs.persist(params.ownerId, params.conversationId, rev.bytes, params.mimeType, rev.durationMs);
      db.prepare("UPDATE production_blobs SET created_at=? WHERE id=?").run(rev.createdAt, revBlob.id);
      const contentJson = JSON.stringify({
        format: "media",
        blobId: revBlob.id,
        mimeType: params.mimeType,
        durationMs: rev.durationMs,
      });
      db.prepare(
        `INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at)
         VALUES(?,?,?,?,?,NULL,NULL,?,'production_output',?)`,
      ).run(rev.revisionId, artifactId, revNum, contentJson, revBlob.digest, runId, rev.createdAt);
      db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(rev.revisionId, revBlob.id);
      latestRevisionId = rev.revisionId;
      revisionIds.push(rev.revisionId);
    }
    db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=?, updated_at=? WHERE id=?")
      .run(latestRevisionId, revNum, revEntries.at(-1)!.createdAt, artifactId);
  }

  db.prepare(
    `INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id)
     VALUES(?,?,?,'succeeded',?,?)`,
  ).run(
    runId,
    opId,
    JSON.stringify(opSpec),
    params.attemptOutput?.createOpOutputBlob === false ? null : primaryBlob.id,
    latestRevisionId,
  );

  if (params.attemptOutput) {
    const ordinal = params.attemptOutput.ordinal ?? 1;
    const state = params.attemptOutput.state ?? "succeeded";
    db.prepare(
      `INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,usage_json)
       VALUES(?,?,?,?,'req-' || ?,'observed',?,0,?)`,
    ).run(params.attemptOutput.attemptId, runId, opId, ordinal, params.attemptOutput.attemptId, state, params.attemptOutput.usageJson ?? null);
    db.prepare(
      `INSERT INTO production_attempt_outputs(attempt_id,provider_task_id,blob_id,digest,exit_code,exit_kind,detail,created_at,updated_at)
       VALUES(?,NULL,?,?,0,?,NULL,?,?)`,
    ).run(
      params.attemptOutput.attemptId,
      primaryBlob.id,
      primaryBlob.digest,
      params.attemptOutput.exitKind === undefined ? "completed" : params.attemptOutput.exitKind,
      params.createdAt,
      params.createdAt,
    );
  }

  return { runId, opId, blobId: primaryBlob.id, digest: primaryBlob.digest, revisionIds };
}

function seedUploadedAsset(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: { ownerId: string; conversationId: string; artifactId: string; revisionId: string; fileName: string; mimeType: string; bytes: Buffer; createdAt: string; durationMs?: number | null },
) {
  const db = app.database;
  const blob = app.production!.blobs.persist(params.ownerId, params.conversationId, params.bytes, params.mimeType, params.durationMs ?? null);
  db.prepare("UPDATE production_blobs SET created_at=? WHERE id=?").run(params.createdAt, blob.id);
  const kind = params.mimeType.startsWith("video/") ? "video" : params.mimeType.startsWith("audio/") ? "audio" : "image";
  const contentJson = JSON.stringify({
    format: "media",
    blobId: blob.id,
    mimeType: params.mimeType,
    durationMs: params.durationMs ?? null,
    upload: { fileName: params.fileName, sizeBytes: params.bytes.length, rights: "owned_or_licensed" },
  });
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,NULL,?,1,?,?,?)`,
  ).run(params.artifactId, params.conversationId, params.ownerId, params.fileName, kind, params.revisionId, ++seq, params.createdAt, params.createdAt);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,content_json,digest,base_revision_id,request_id,run_id,origin_kind,created_at)
     VALUES(?,?,1,?,?,NULL,NULL,NULL,'user_upload',?)`,
  ).run(params.revisionId, params.artifactId, contentJson, blob.digest, params.createdAt);
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(params.revisionId, blob.id);
  return { blobId: blob.id, digest: blob.digest };
}

it("作品库「素材」列出未定稿 Flow/Colab/上传/无独立 artifact 的 attempt_outputs，排除清理和缺失文件并严守归属与引用校验", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-assets-"));
  const nowIso = "2026-12-16T08:00:00.000Z";
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
  const http = buildFrameApp({ agent: { service: app.service, uiOrigin: ORIGIN, resolveOwner: req => String(req.headers["x-test-owner"] ?? "alice") } });

  try {
    const convA = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "昨天海边试片" }).conversation;
    const convB = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "新对话复用" }).conversation;
    const convBob = app.service.createConversation("bob", { commandId: nextId("cmd"), title: "他人会话" }).conversation;

    // 1. 未定稿 Flow 双版本视频（v1 + v2），带 1080p_credits 用量。
    const flowArtId = "art-flow-sunset";
    const flowSeed = seedGeneratedRun(app, {
      ownerId: "alice",
      conversationId: convA.id,
      title: "海边日落原片",
      createdAt: "2026-12-15T10:00:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("flow-video-v2-bytes"),
      durationMs: 15000,
      publishArtifact: {
        artifactId: flowArtId,
        title: "海边日落原片",
        revisions: [
          { revisionId: "rev-flow-v1", bytes: Buffer.from("flow-video-v1-bytes"), createdAt: "2026-12-15T09:50:00.000Z", durationMs: 8000 },
          { revisionId: "rev-flow-v2", bytes: Buffer.from("flow-video-v2-bytes"), createdAt: "2026-12-15T10:00:00.000Z", durationMs: 15000 },
        ],
      },
      attemptOutput: {
        attemptId: "att-flow-published",
        usageJson: JSON.stringify({ resolution: "1080p", flow: { downloadOption: "1080p_credits" } }),
      },
    });

    // 2. 无独立可见 artifact 的已成功 production_attempt_outputs（例如发布失败或部分失败运行留下的付费原片）。
    const unrefAttempt = seedGeneratedRun(app, {
      ownerId: "alice",
      conversationId: convA.id,
      title: "失联发布后的 Flow 音乐",
      createdAt: "2026-12-15T11:00:00.000Z",
      opKind: "music",
      providerId: "flow-browser",
      modelId: "lyria-2",
      mimeType: "audio/mpeg",
      bytes: Buffer.from("flow-music-attempt-only"),
      durationMs: 32000,
      attemptOutput: { attemptId: "att-music-unref", ordinal: 2, createOpOutputBlob: false },
    });

    // 3. 旧记录直写 operation_output（无 artifact、无 attempt_output）。
    const legacyOp = seedGeneratedRun(app, {
      ownerId: "alice",
      conversationId: convA.id,
      title: "旧版 Colab 镜头",
      createdAt: "2026-12-14T12:00:00.000Z",
      opKind: "video",
      providerId: "colab",
      modelId: "Lightricks/LTX-2.5-distilled",
      mimeType: "video/mp4",
      bytes: Buffer.from("colab-legacy-op-only"),
      durationMs: 5000,
      directOpOnly: true,
    });

    // 4. 用户上传图片。
    seedUploadedAsset(app, {
      ownerId: "alice",
      conversationId: convA.id,
      artifactId: "art-upload-img",
      revisionId: "rev-upload-img",
      fileName: "角色参考.png",
      mimeType: "image/png",
      bytes: Buffer.from("png-upload-bytes"),
      createdAt: "2026-12-15T12:00:00.000Z",
    });

    // 5. 已清理（purged_at 非空）与物理文件缺失的素材，都必须被列表排除且引用被拒。
    const purgedSeed = seedUploadedAsset(app, {
      ownerId: "alice",
      conversationId: convA.id,
      artifactId: "art-purged",
      revisionId: "rev-purged",
      fileName: "过期素材.mp4",
      mimeType: "video/mp4",
      bytes: Buffer.from("purged-video-bytes"),
      createdAt: "2026-12-15T08:00:00.000Z",
    });
    app.database.prepare("UPDATE production_blobs SET purged_at=? WHERE id=?").run(nowIso, purgedSeed.blobId);

    const missingDiskSeed = seedUploadedAsset(app, {
      ownerId: "alice",
      conversationId: convA.id,
      artifactId: "art-missing-file",
      revisionId: "rev-missing-file",
      fileName: "磁盘缺失.mp4",
      mimeType: "video/mp4",
      bytes: Buffer.from("missing-on-disk-bytes"),
      createdAt: "2026-12-15T08:30:00.000Z",
    });
    await unlink(app.production!.blobs.filePath(missingDiskSeed.digest));

    // 6. 他人 owner（bob）的原片，必须严格隔离。
    const bobSeed = seedGeneratedRun(app, {
      ownerId: "bob",
      conversationId: convBob.id,
      title: "他人私密原片",
      createdAt: "2026-12-15T15:00:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("bob-private-video"),
      durationMs: 15000,
      publishArtifact: { artifactId: "art-bob-flow", title: "他人私密原片" },
    });

    // 无定稿成片时，/library/videos 为空，但 /library/assets 正常列出 4 条可用素材。
    assert.equal(app.service.listLibraryVideos("alice", undefined, 50).items.length, 0);
    const listRes = await http.inject({ method: "GET", url: "/api/agent/v1/library/assets", headers: { "x-test-owner": "alice" } });
    assert.equal(listRes.statusCode, 200, listRes.body);
    const page = listRes.json<LibraryAssetPage>();
    assert.deepEqual(page.items.map(item => item.title), [
      "角色参考.png",
      "失联发布后的 Flow 音乐 · shot-1",
      "海边日落原片",
      "旧版 Colab 镜头 · shot-1",
    ]);

    // 核实多版本、来源标签、无独立 artifact 的 attempt_output 与 operation_output 标记。
    const flowItem = page.items.find(item => item.id === `art:${flowArtId}`)!;
    assert.equal(flowItem.sourceCategory, "flow");
    assert.equal(flowItem.versions.length, 2);
    assert.deepEqual(flowItem.versions.map(v => v.versionLabel), ["v2", "v1"]);
    assert.match(flowItem.latestVersion.sourceNote, /Google Flow/);
    assert.match(flowItem.latestVersion.sourceNote, /1080p/);

    const attemptItem = page.items.find(item => item.latestVersion.ref.kind === "attempt_output")!;
    assert.equal(attemptItem.sourceCategory, "flow");
    assert.equal(attemptItem.mediaKind, "audio");
    assert.equal(attemptItem.latestVersion.unreferencedAttempt, true);
    assert.match(attemptItem.latestVersion.sourceNote, /尝试产出/);

    const colabItem = page.items.find(item => item.latestVersion.ref.kind === "operation_output")!;
    assert.equal(colabItem.sourceCategory, "colab");
    assert.equal(colabItem.latestVersion.unreferencedAttempt, true);

    // 筛选检索（按来源 / 类型 / 名称）。
    const flowOnly = await http.inject({ method: "GET", url: "/api/agent/v1/library/assets?source=flow&kind=video&q=日落", headers: { "x-test-owner": "alice" } });
    assert.equal(flowOnly.statusCode, 200);
    assert.deepEqual(flowOnly.json<LibraryAssetPage>().items.map(i => i.id), [`art:${flowArtId}`]);

    const badSource = await http.inject({ method: "GET", url: "/api/agent/v1/library/assets?source=invalid", headers: { "x-test-owner": "alice" } });
    assert.equal(badSource.statusCode, 400);

    // 跨会话引用：选择 Flow 旧版本 v1 + 未发布的 attempt_output + 旧版 operation_output。
    app.faux!.setResponses([fauxAssistantMessage("已收到选中的素材版本。")]);
    const selections: LibrarySelection[] = [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: flowArtId, revisionId: "rev-flow-v1" } },
      { kind: "library_asset", ref: { kind: "attempt_output", runId: unrefAttempt.runId, operationId: unrefAttempt.opId, attemptId: "att-music-unref", blobId: unrefAttempt.blobId } },
      { kind: "library_asset", ref: { kind: "operation_output", runId: legacyOp.runId, operationId: legacyOp.opId, blobId: legacyOp.blobId } },
    ];
    const msgInput: MessageInput = {
      commandId: nextId("cmd"),
      text: "用这三份历史原片做新剪辑",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
      librarySelections: selections,
    };
    const sendRes = await http.inject({
      method: "POST",
      url: `/api/agent/v1/conversations/${convB.id}/messages`,
      headers: { ...HEADERS, "x-test-owner": "alice" },
      payload: msgInput,
    });
    assert.equal(sendRes.statusCode, 202, sendRes.body);
    while (app.service.snapshot("alice", convB.id).activeRequestId) await delay(20);

    // 物化后 B 会话拿到准确的 v1（8000ms，非 v2 15000ms）与两份未发布产出，且素材库不会把 library_import 副本重复列入。
    const snapB = app.service.snapshot("alice", convB.id);
    const importedRevs = snapB.artifacts.items.map(head => app.service.readRevision("alice", head.id, head.revisionId));
    assert.equal(importedRevs.length, 3);
    const v1Imported = importedRevs.find(rev => rev.content.format === "media" && rev.content.durationMs === 8000);
    assert.ok(v1Imported, "应物化所选精确旧版本 v1（8000ms），不能偷偷换成最新 v2");
    assert.ok(importedRevs.some(rev => rev.content.format === "media" && rev.content.blobId === unrefAttempt.blobId));
    assert.ok(importedRevs.some(rev => rev.content.format === "media" && rev.content.blobId === legacyOp.blobId));

    const listAfterReuse = app.service.listLibraryAssets("alice", {});
    assert.equal(listAfterReuse.items.length, 4, "library_import 副本不得导致素材库倍增");

    // 负例：绝不放宽既有已定稿 sourceVideo 校验；越权/清理/磁盘缺失/伪造坐标/嵌套引用均拒绝。
    const sendInvalid = (owner: string, convId: string, sel: LibrarySelection) => http.inject({
      method: "POST",
      url: `/api/agent/v1/conversations/${convId}/messages`,
      headers: { ...HEADERS, "x-test-owner": owner },
      payload: { ...msgInput, commandId: nextId("cmd"), librarySelections: [sel] },
    });

    // 既有成片校验不放宽：未定稿 Flow 视频不能通过 sourceVideo 分支冒充已定稿成片！
    const unfinalizedAsVideo = await sendInvalid("alice", convB.id, {
      sourceVideo: { artifactId: flowArtId, revisionId: "rev-flow-v2" },
      source: { kind: "finalized_video" },
    });
    assert.equal(unfinalizedAsVideo.statusCode, 400);

    // 跨账号引用拒绝 404
    const crossOwnerRev = await sendInvalid("alice", convB.id, {
      kind: "library_asset",
      ref: { kind: "artifact_revision", artifactId: "art-bob-flow", revisionId: bobSeed.revisionIds[0]! },
    });
    assert.equal(crossOwnerRev.statusCode, 404);

    const crossOwnerAttempt = await sendInvalid("bob", convBob.id, {
      kind: "library_asset",
      ref: { kind: "attempt_output", runId: unrefAttempt.runId, operationId: unrefAttempt.opId, attemptId: "att-music-unref", blobId: unrefAttempt.blobId },
    });
    assert.equal(crossOwnerAttempt.statusCode, 404);

    // 清理/缺失磁盘文件拒绝
    const purgedRef = await sendInvalid("alice", convB.id, {
      kind: "library_asset",
      ref: { kind: "artifact_revision", artifactId: "art-purged", revisionId: "rev-purged" },
    });
    assert.equal(purgedRef.statusCode, 400);

    const missingDiskRef = await sendInvalid("alice", convB.id, {
      kind: "library_asset",
      ref: { kind: "artifact_revision", artifactId: "art-missing-file", revisionId: "rev-missing-file" },
    });
    assert.equal(missingDiskRef.statusCode, 400);

    // 伪造 blobId 的 attempt_output 拒绝
    const forgedAttempt = await sendInvalid("alice", convB.id, {
      kind: "library_asset",
      ref: { kind: "attempt_output", runId: unrefAttempt.runId, operationId: unrefAttempt.opId, attemptId: "att-music-unref", blobId: flowSeed.blobId },
    });
    assert.equal(forgedAttempt.statusCode, 404);

    // 不允许嵌套引用二次导入副本 library_import
    const nestedImport = await sendInvalid("alice", convB.id, {
      kind: "library_asset",
      ref: { kind: "artifact_revision", artifactId: snapB.artifacts.items[0]!.id, revisionId: snapB.artifacts.items[0]!.revisionId },
    });
    assert.equal(nestedImport.statusCode, 400);
  } finally {
    await http.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("素材分页回归：100 条同时间戳大小写与下划线混用 ID + 5 条已有记录以 limit=13 连续翻页零漏项零重复，且跨账号/换筛选游标严格拒绝", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-paging-"));
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => "2026-12-16T08:00:00.000Z", media: { autoStart: false, delayMs: 0 } });
  const http = buildFrameApp({ agent: { service: app.service, uiOrigin: ORIGIN, resolveOwner: req => String(req.headers["x-test-owner"] ?? "alice") } });

  try {
    const conv = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "翻页回归" }).conversation;
    const sameTs = "2026-12-15T12:00:00.000Z";
    const expectedIds = new Set<string>();

    // 5 条不同时间已有记录
    for (let i = 0; i < 5; i++) {
      const artId = `art-Base_${i}`;
      seedUploadedAsset(app, {
        ownerId: "alice",
        conversationId: conv.id,
        artifactId: artId,
        revisionId: `rev-base-${i}`,
        fileName: `已有_${i}.png`,
        mimeType: "image/png",
        bytes: Buffer.from(`base-img-${i}`),
        createdAt: `2026-12-1${i}T06:00:00.000Z`,
      });
      expectedIds.add(`art:${artId}`);
    }

    // 100 条完全相同时间戳，art- 开头混用大写字母、小写字母与下划线（ASCII 码位顺序 A-Z < _ < a-z，与 localeCompare 相反）。
    const patterns = ["Aa_", "aA_", "Z_", "_z", "m_M", "M_m", "_A", "a_", "B_b", "b_B"];
    for (let i = 0; i < 100; i++) {
      const pat = patterns[i % patterns.length]!;
      const artId = `art-${pat}${String(i).padStart(2, "0")}_${i % 2 === 0 ? "X" : "x"}`;
      seedUploadedAsset(app, {
        ownerId: "alice",
        conversationId: conv.id,
        artifactId: artId,
        revisionId: `rev-same-${i}`,
        fileName: `同刻_${i}.png`,
        mimeType: "image/png",
        bytes: Buffer.from(`same-ts-${i}`),
        createdAt: sameTs,
      });
      expectedIds.add(`art:${artId}`);
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    let pages = 0;
    do {
      pages += 1;
      assert.ok(pages <= 20, "不应陷入无限翻页");
      const url: string = cursor
        ? `/api/agent/v1/library/assets?limit=13&cursor=${encodeURIComponent(cursor)}`
        : "/api/agent/v1/library/assets?limit=13";
      const res = await http.inject({ method: "GET", url, headers: { "x-test-owner": "alice" } });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json<LibraryAssetPage>();
      for (const item of body.items) seen.push(item.id);
      if (pages === 1) firstCursor = body.nextCursor;
      cursor = body.nextCursor;
    } while (cursor !== null);

    assert.equal(seen.length, 105, `总计应读到 105 条，实际 ${seen.length}`);
    assert.equal(new Set(seen).size, 105, "翻页结果不得包含重复 ID");
    assert.deepEqual(new Set(seen), expectedIds, "翻页结果必须精确覆盖全部 105 条零漏项");
    assert.ok(firstCursor);

    // 跨账号复用游标返回 404 NOT_FOUND
    const crossOwnerCursor = await http.inject({
      method: "GET",
      url: `/api/agent/v1/library/assets?limit=13&cursor=${encodeURIComponent(firstCursor)}`,
      headers: { "x-test-owner": "bob" },
    });
    assert.equal(crossOwnerCursor.statusCode, 404);

    // 更换筛选条件复用旧游标返回 400 INVALID_INPUT
    const changedFilterCursor = await http.inject({
      method: "GET",
      url: `/api/agent/v1/library/assets?limit=13&source=flow&cursor=${encodeURIComponent(firstCursor)}`,
      headers: { "x-test-owner": "alice" },
    });
    assert.equal(changedFilterCursor.statusCode, 400);
  } finally {
    await http.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("Pi list_library_assets 按用户本地自然日检索昨天原片，只回纯文本元数据、不授予外发权限且不伪造隐藏引用", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-pi-"));
  // 当前时间：UTC 2026-12-16T01:30:00Z = Asia/Shanghai 2026-12-16 09:30:00
  const nowIso = "2026-12-16T01:30:00.000Z";
  const prevTz = process.env.FRAME_BUDGET_TZ;
  process.env.FRAME_BUDGET_TZ = "Asia/Shanghai";
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });

  try {
    const convYesterday = app.service.createConversation("local-owner", { commandId: nextId("cmd"), title: "昨夜原片" }).conversation;
    const convCurrent = app.service.createConversation("local-owner", { commandId: nextId("cmd"), title: "今日新聊" }).conversation;

    // 1. 北京时间昨天 22:00（UTC 2026-12-15T14:00:00Z）-> 属于本地「昨天」
    seedGeneratedRun(app, {
      ownerId: "local-owner",
      conversationId: convYesterday.id,
      title: "昨夜雨巷原片",
      createdAt: "2026-12-15T14:00:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("yesterday-local-clip"),
      durationMs: 15000,
      publishArtifact: { artifactId: "art-local-yesterday", title: "昨夜雨巷原片" },
    });

    // 2. 北京时间今天 01:00（UTC 2026-12-15T17:00:00Z）-> UTC 仍是 12-15，但本地自然日已是「今天」！
    seedGeneratedRun(app, {
      ownerId: "local-owner",
      conversationId: convYesterday.id,
      title: "凌晨霓虹原片",
      createdAt: "2026-12-15T17:00:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("today-early-local-clip"),
      durationMs: 15000,
      publishArtifact: { artifactId: "art-local-today", title: "凌晨霓虹原片" },
    });

    // 3. 北京时间前天 23:30（UTC 2026-12-14T15:30:00Z）-> 属于本地「前天」
    seedGeneratedRun(app, {
      ownerId: "local-owner",
      conversationId: convYesterday.id,
      title: "前天海浪原片",
      createdAt: "2026-12-14T15:30:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("two-days-ago-clip"),
      durationMs: 15000,
      publishArtifact: { artifactId: "art-local-2days", title: "前天海浪原片" },
    });

    let yesterdayResult!: LibraryAssetSearchResult;
    let todayResult!: LibraryAssetSearchResult;
    let sawNonTextContent = false;
    app.faux!.setResponses([
      fauxAssistantMessage([
        fauxToolCall("list_library_assets", { dateRange: "yesterday", sourceCategory: "flow" }),
        fauxToolCall("list_library_assets", { dateRange: "today", sourceCategory: "flow" }),
      ]),
      context => {
        const toolResults = context.messages.filter(m => m.role === "toolResult");
        assert.equal(toolResults.length, 2);
        for (const tr of toolResults) {
          assert.equal(tr.isError, false);
          if (tr.content.some(part => part.type !== "text")) sawNonTextContent = true;
        }
        const text0 = toolResults[0]!.content.filter(p => p.type === "text").map(p => p.text).join("");
        const text1 = toolResults[1]!.content.filter(p => p.type === "text").map(p => p.text).join("");
        yesterdayResult = JSON.parse(text0) as LibraryAssetSearchResult;
        todayResult = JSON.parse(text1) as LibraryAssetSearchResult;
        return fauxAssistantMessage("找到了昨天生成的《昨夜雨巷原片》，确认复用请从作品库「素材」选入。");
      },
    ]);

    await app.service.sendMessage("local-owner", convCurrent.id, {
      commandId: nextId("cmd"),
      text: "帮我找昨天原片",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
    });
    while (app.service.snapshot("local-owner", convCurrent.id).activeRequestId) await delay(20);

    assert.equal(sawNonTextContent, false, "list_library_assets 绝不能返回图像/像素内容块");
    assert.deepEqual(yesterdayResult.items.map(item => item.title), ["昨夜雨巷原片"]);
    assert.deepEqual(todayResult.items.map(item => item.title), ["凌晨霓虹原片"]);
    assert.equal(yesterdayResult.items[0]!.inCurrentConversation, false);
    assert.match(yesterdayResult.reuseNote, /作品库 → 素材/);

    // 严禁伪造隐藏引用：查询后当前会话没有任何自动建出的产物、选材记录或输入准备。
    const snapCurrent = app.service.snapshot("local-owner", convCurrent.id);
    assert.equal(snapCurrent.artifacts.items.length, 0);
    assert.equal(snapCurrent.messages.items.filter(m => m.librarySelections.length > 0).length, 0);
    const prepCount = app.database.prepare("SELECT COUNT(*) FROM library_input_preparations").pluck().get() as number;
    assert.equal(prepCount, 0);
  } finally {
    if (prevTz === undefined) delete process.env.FRAME_BUDGET_TZ;
    else process.env.FRAME_BUDGET_TZ = prevTz;
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("list_library_assets 同源多状态检索：地名修饰插入与空格差异可准确查出同作品下已交付单镜和取消运行中的成功片段，不放宽无关词与密钥边界", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-segmented-"));
  const nowIso = "2026-12-16T08:00:00.000Z";
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });

  try {
    const db = app.database;
    const blobs = app.production!.blobs;
    const convTour = app.service.createConversation("alice", {
      commandId: nextId("cmd"),
      title: "星芒苏州智能车间导览片｜镜号D独立口播原片",
    }).conversation;
    const convCurrent = app.service.createConversation("alice", {
      commandId: nextId("cmd"),
      title: "成片替换修剪",
    }).conversation;

    // 1. 同作品已交付单镜（标题本身不含总项目地名，靠所属 workTitle / conversationTitle 归属同源）
    const singleShot = seedGeneratedRun(app, {
      ownerId: "alice",
      conversationId: convTour.id,
      title: "星芒苏州智能车间导览片｜镜号D独立口播原片",
      createdAt: "2026-12-15T10:00:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("tour-shot-d-single"),
      durationMs: 15000,
      publishArtifact: { artifactId: "art-tour-shot-d", title: "镜号D｜15秒独立口播原片·重新核价" },
      attemptOutput: { attemptId: "att-tour-shot-d", usageJson: JSON.stringify({ resolution: "1080p" }) },
    });
    const sharedWorkId = db.prepare("SELECT work_id FROM production_runs WHERE id=?").pluck().get(singleShot.runId) as string;

    // 2. 同一作品下经历取消的多镜运行，但已成功完成“视频片段 1”（标题数字前有空格）与未发布草稿的 attempt_output“视频片段 2”
    const cancelledRun = seedGeneratedRun(app, {
      ownerId: "alice",
      conversationId: convTour.id,
      title: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片",
      createdAt: "2026-12-15T11:00:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("tour-batch-clip-1"),
      durationMs: 15000,
      publishArtifact: {
        artifactId: "art-tour-clip-1",
        title: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 1",
      },
      attemptOutput: { attemptId: "att-tour-clip-1", usageJson: JSON.stringify({ resolution: "1080p" }) },
    });
    // 归入同一件来源作品并将运行标为 cancelled，模拟真实多镜批运行中途停止但首镜已落盘
    db.prepare("UPDATE production_runs SET work_id=?, state='cancelled' WHERE id=?").run(sharedWorkId, cancelledRun.runId);
    db.prepare("UPDATE artifacts SET work_id=? WHERE id=?").run(sharedWorkId, "art-tour-clip-1");

    const cancelledAttemptOnly = seedGeneratedRun(app, {
      ownerId: "alice",
      conversationId: convTour.id,
      title: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片",
      createdAt: "2026-12-15T11:10:00.000Z",
      opKind: "video",
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      mimeType: "video/mp4",
      bytes: Buffer.from("tour-batch-clip-2-attempt"),
      durationMs: 15000,
      attemptOutput: { attemptId: "att-tour-clip-2", ordinal: 1, createOpOutputBlob: false },
    });
    db.prepare("UPDATE production_runs SET work_id=?, state='cancelled' WHERE id=?").run(sharedWorkId, cancelledAttemptOnly.runId);

    // 3. 同作品参考图与无关作品对照
    seedUploadedAsset(app, {
      ownerId: "alice",
      conversationId: convTour.id,
      artifactId: "art-tour-ref-img",
      revisionId: "rev-tour-ref-img",
      fileName: "主角正面参考.png",
      mimeType: "image/png",
      bytes: Buffer.from("tour-ref-png"),
      createdAt: "2026-12-15T09:00:00.000Z",
    });
    db.prepare("UPDATE artifacts SET work_id=? WHERE id=?").run(sharedWorkId, "art-tour-ref-img");

    seedGeneratedRun(app, {
      ownerId: "alice",
      conversationId: convCurrent.id,
      title: "火星轨道漫游记录片",
      createdAt: "2026-12-15T12:00:00.000Z",
      opKind: "video",
      providerId: "colab",
      modelId: "ltx-2.5",
      mimeType: "video/mp4",
      bytes: Buffer.from("mars-clip"),
      durationMs: 5000,
      publishArtifact: { artifactId: "art-mars-clip", title: "火星轨道镜头" },
    });

    // 用户省略地名修饰“苏州”查“星芒智能车间导览”：必须召回同源全部 3 条视频（含无总标题的镜号D单镜、取消运行里的片段1与未发布attempt），不混入图片或无关作品
    const byProject = searchLibraryAssetMetadata(db, blobs, "alice", convCurrent.id, nowIso, {
      query: "星芒智能车间导览",
      mediaKind: "video",
    });
    assert.equal(byProject.totalMatched, 3);
    const titles = byProject.items.map(item => item.title);
    assert.ok(titles.includes("镜号D｜15秒独立口播原片·重新核价"));
    assert.ok(titles.includes("星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 1"));
    assert.ok(byProject.items.some(item => item.latestVersion.ref.kind === "attempt_output"));
    assert.equal(titles.includes("火星轨道镜头"), false);

    // 编号与“片段”间无空格也能精确召回带空格的实际标题
    const byCompactSpace = searchLibraryAssetMetadata(db, blobs, "alice", convCurrent.id, nowIso, {
      query: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1",
      mediaKind: "video",
    });
    assert.deepEqual(byCompactSpace.items.map(i => i.title), [
      "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 1",
    ]);

    // 严禁把无关词或错字词靠分块误匹配
    assert.equal(
      searchLibraryAssetMetadata(db, blobs, "alice", convCurrent.id, nowIso, { query: "星芒雨景车间导览" }).totalMatched,
      0,
    );
    assert.equal(
      searchLibraryAssetMetadata(db, blobs, "alice", convCurrent.id, nowIso, { query: "火星智能车间" }).totalMatched,
      0,
    );
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
