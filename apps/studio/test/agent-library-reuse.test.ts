import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { collectOwnerLibraryIndex, listLibraryAssets, searchLibraryAssetMetadata } from "../src/server/agent/library-assets.js";
import { importLibraryAssetLocally, isBlobFromFlowRawRun } from "../src/server/agent/library-reuse.js";
import { copyBlobFileToWritableDir, ensureLibraryInputs } from "../src/server/agent/library-inputs.js";
import {
  armProposalContinuation,
  assertContinuationToolAllowed,
  bindContinuationToRun,
  enqueueContinuationOnRunTerminal,
  readContinuationAllowedAssets,
  startContinuationTurn,
} from "../src/server/agent/director/continuation.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { runRow } from "../src/server/agent/production-store.js";
import type { CreativeRunner, CreativeWorkspace } from "../src/server/agent/creative-runner.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import type { ProductionSpec, Target } from "../src/shared/agent/generated/contracts.js";

const ORIGIN = "http://127.0.0.1:4397";

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

function seedUserTurn(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  ownerId: string,
  conversationId: string,
  text: string,
  now: string,
  opts: {
    target?: Target | null;
    reviewContextWorkId?: string | null;
    priorAssistantText?: string | null;
  } = {},
): RequestContext {
  const db = app.database;
  if (opts.priorAssistantText) {
    const prevMsgSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM messages WHERE conversation_id=?")
      .pluck().get(conversationId) as number);
    db.prepare(
      "INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,references_json,created_seq,created_at,updated_at) VALUES(?,?,?,NULL,'assistant','chat','completed',?,NULL,?,?,?,?)",
    ).run(nextId("amsg"), conversationId, ownerId, opts.priorAssistantText, JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatches: [] }), prevMsgSeq, now, now);
  }
  const requestId = nextId("req");
  const messageId = nextId("msg");
  const msgSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM messages WHERE conversation_id=?")
    .pluck().get(conversationId) as number);
  const qSeq = (db.prepare("SELECT COALESCE(MAX(queue_seq),0)+1 FROM requests WHERE conversation_id=?")
    .pluck().get(conversationId) as number);
  const targetObj = opts.target ?? null;
  const targetJson = targetObj ? JSON.stringify(targetObj) : null;
  const reviewContextJson = opts.reviewContextWorkId
    ? JSON.stringify({ workId: opts.reviewContextWorkId, groupId: "grp-1", groupRevision: 1 })
    : null;
  db.prepare(
    "INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,review_context_json,references_json,instruction_facts_json,created_seq,created_at,updated_at) VALUES(?,?,?,?,'user','chat','running',?,?,?,?,?,?,?,?)",
  ).run(messageId, conversationId, ownerId, requestId, text, targetJson, reviewContextJson, JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatches: [] }), JSON.stringify(buildInstructionFacts(text)), msgSeq, now, now);
  db.prepare(
    "INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,mode,text,target_json,state,queue_seq,execution_epoch,model_binding_json,created_at,updated_at) VALUES(?,?,?,?,?,'new',?,?,'running',?,1,?,?,?)",
  ).run(requestId, conversationId, ownerId, nextId("cmd"), messageId, text, targetJson, qSeq, JSON.stringify({ providerId: "faux", modelId: "faux-1" }), now, now);
  return {
    actorId: ownerId,
    conversationId,
    requestId,
    executionEpoch: 1,
    toolCallId: nextId("tc"),
    target: targetObj,
    actionSourceMessageId: messageId,
  } as unknown as RequestContext;
}

function seedHistoricalVideo(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    ownerId: string;
    conversationId: string;
    workTitle: string;
    artifactTitle: string;
    promptText: string;
    providerId: string;
    modelId: string;
    downloadOption?: string;
    createdAt: string;
    revisions?: Array<{ bytes: Buffer; createdAt: string; durationMs: number }>;
    dubText?: string;
    subtitleCues?: string[];
  },
) {
  const db = app.database;
  const blobs = app.production!.blobs;
  const workId = createWork(db, params.createdAt, { ownerId: params.ownerId, conversationId: params.conversationId }, params.workTitle).id;
  const snapId = nextId("snp");
  const propId = nextId("prop");
  const runId = nextId("run");
  const artifactId = nextId("art");

  const isAudio = Boolean(params.dubText);
  const mimeType = isAudio ? "audio/mpeg" : "video/mp4";
  const opSpec = isAudio
    ? {
        operationId: "speech-1",
        outputSlot: "out-1",
        kind: "speech",
        model: { providerId: params.providerId, modelId: params.modelId, connectionId: "c1", configurationRevisionId: "cfg1" },
        inputs: [{ kind: "text", text: params.promptText }],
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "bounded",
        parameters: { voice: "zh-CN-XiaoxiaoNeural" },
      }
    : {
        operationId: "shot-1",
        outputSlot: "out-1",
        kind: "video",
        model: { providerId: params.providerId, modelId: params.modelId, connectionId: "c1", configurationRevisionId: "cfg1" },
        inputs: [{ kind: "text", text: params.promptText }],
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "bounded",
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      };
  const snapSpec = {
    type: "paid_production",
    workId,
    title: params.workTitle,
    requestSource: { requestId: "req-h", messageId: "msg-h" },
    scope: params.workTitle,
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [opSpec],
    finalOutput: { operationId: opSpec.operationId, outputSlot: "out-1" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  const rSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(params.conversationId) as number);
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(snapSpec), "a".repeat(64), params.createdAt);
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','报价','2099-01-01T00:00:00.000Z',1,?,?,?)")
    .run(propId, params.conversationId, params.ownerId, "b".repeat(64), JSON.stringify(snapSpec), rSeq, params.createdAt, params.createdAt);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)")
    .run(runId, params.ownerId, params.conversationId, workId, snapId, propId, params.workTitle, rSeq, params.createdAt, params.createdAt);

  const versions = params.revisions ?? [{ bytes: Buffer.from(`media-${nextId("m")}`), createdAt: params.createdAt, durationMs: 15000 }];
  const revIds: string[] = [];
  const blobIds: string[] = [];
  const aSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM artifacts WHERE conversation_id=?").pluck().get(params.conversationId) as number);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,NULL,0,?,?,?)")
    .run(artifactId, params.conversationId, params.ownerId, params.artifactTitle, isAudio ? "audio" : "video", workId, aSeq, params.createdAt, params.createdAt);

  for (let i = 0; i < versions.length; i++) {
    const v = versions[i]!;
    const blob = blobs.persist(params.ownerId, params.conversationId, v.bytes, mimeType, v.durationMs);
    db.prepare("UPDATE production_blobs SET created_at=? WHERE id=?").run(v.createdAt, blob.id);
    const revId = nextId("rev");
    const content: Record<string, unknown> = {
      format: "media",
      blobId: blob.id,
      mimeType,
      durationMs: v.durationMs,
      sources: [{ provider: "pexels", title: `${params.artifactTitle}署名`, creatorName: "TestCreator" }],
      ...(params.dubText ? { dub: { text: params.dubText, voice: "zh-CN-XiaoxiaoNeural", boundaries: [] } } : {}),
    };
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,?,?,'production_output',?,?,?)")
      .run(revId, artifactId, i + 1, runId, `${nextId("d")}`.padEnd(64, "c").slice(0, 64), JSON.stringify(content), v.createdAt);
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);
    db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=?, updated_at=? WHERE id=?")
      .run(revId, i + 1, v.createdAt, artifactId);
    revIds.push(revId);
    blobIds.push(blob.id);
  }
  const latestRevId = revIds.at(-1)!;
  const latestBlobId = blobIds.at(-1)!;
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, opSpec.operationId, JSON.stringify(opSpec), latestBlobId, latestRevId);
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final,usage_json) VALUES(?,?,?,1,?,'observed','succeeded',0,0,1,?)")
    .run(
      nextId("att"), runId, opSpec.operationId, nextId("ri"),
      params.downloadOption ? JSON.stringify({ flow: { downloadOption: params.downloadOption } }) : null,
    );

  if (params.subtitleCues?.length) {
    const subArtId = nextId("art");
    const subRevId = nextId("rev");
    const subContent = {
      format: "subtitles",
      source: { artifactId, revisionId: latestRevId },
      alignment: "tts_word",
      stylePreset: "clean_bottom",
      cues: params.subtitleCues.map((text, idx) => ({ startMs: idx * 1000, endMs: (idx + 1) * 1000, text })),
    };
    const sSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM artifacts WHERE conversation_id=?").pluck().get(params.conversationId) as number);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)")
      .run(subArtId, params.conversationId, params.ownerId, `${params.artifactTitle} 字幕`, "script", workId, subRevId, sSeq, params.createdAt, params.createdAt);
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,1,?,'production_output',?,?,?)")
      .run(subRevId, subArtId, runId, `${nextId("sd")}`.padEnd(64, "e").slice(0, 64), JSON.stringify(subContent), params.createdAt);
  }

  return { workId, runId, artifactId, revIds, blobIds, latestRevId, latestBlobId };
}

test("list_library_assets 按标题/作品名/提示词/已留存配音与字幕文本检索，绝不回传或侧信道暴露敏感原文与密钥", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-search-"));
  const nowIso = "2026-12-16T08:00:00.000Z";
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const convAliceOld = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "历史对话A" }).conversation;
  const convAliceNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前对话B" }).conversation;
  const convBob = app.service.createConversation("bob", { commandId: nextId("cmd"), title: "Bob历史对话" }).conversation;

  const secretToken = "sk-testsecret998877665544";
  const privateEmail = "private.user@example.com";
  const secretPrompt = `木质吧台手冲拿铁拉花镜头，禁止泄漏 ${secretToken} 与 ${privateEmail}`;

  seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convAliceOld.id,
    workTitle: "晨间咖啡馆导览作品",
    artifactTitle: "手冲吧台原片",
    promptText: secretPrompt,
    providerId: "flow-browser",
    modelId: "omni-flash-1.2",
    downloadOption: "1080p_zero_credits",
    createdAt: "2026-12-15T12:00:00.000Z",
  });
  seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convAliceOld.id,
    workTitle: "海滨电车纪录片",
    artifactTitle: "海雾口播配音",
    promptText: "温柔女声旁白",
    providerId: "edge-tts",
    modelId: "edge-tts",
    createdAt: "2026-12-15T13:00:00.000Z",
    dubText: "清晨第一班电车驶过跨海大桥",
    subtitleCues: ["海上的雾散了", "远处的白色灯塔清晰可见"],
  });
  // Bob 同关键词资产，绝不能出现在 Alice 的搜索结果里
  seedHistoricalVideo(app, {
    ownerId: "bob",
    conversationId: convBob.id,
    workTitle: "Bob的咖啡馆导览",
    artifactTitle: "Bob吧台原片",
    promptText: "木质吧台手冲拿铁",
    providerId: "colab",
    modelId: "ltx-2.5",
    createdAt: "2026-12-15T12:30:00.000Z",
  });

  const search = (query: string) => searchLibraryAssetMetadata(app.database, app.production!.blobs, "alice", convAliceNow.id, nowIso, { query });

  const byWork = search("晨间咖啡馆导览");
  assert.equal(byWork.totalMatched, 1);
  assert.equal(byWork.items[0]!.title, "手冲吧台原片");
  assert.match(byWork.items[0]!.sourceDetail, /1080p/);

  const byPrompt = search("木质吧台 拉花镜头");
  assert.equal(byPrompt.totalMatched, 1);
  assert.equal(byPrompt.items[0]!.title, "手冲吧台原片");

  const byDub = search("跨海大桥");
  assert.equal(byDub.totalMatched, 1);
  assert.equal(byDub.items[0]!.title, "海雾口播配音");

  const bySubtitle = search("白色灯塔");
  assert.equal(bySubtitle.totalMatched, 1);
  assert.equal(bySubtitle.items[0]!.title, "海雾口播配音");

  // 严禁向模型返回原始提示词、口播/字幕全文或任何敏感密钥/邮箱，且检索侧信道不得命中密钥/邮箱。
  const serialized = JSON.stringify([byWork, byPrompt, byDub, bySubtitle]);
  assert.equal(serialized.includes(secretToken), false);
  assert.equal(serialized.includes(privateEmail), false);
  assert.equal(serialized.includes("木质吧台手冲拿铁拉花镜头"), false);
  assert.equal(serialized.includes("清晨第一班电车驶过跨海大桥"), false);
  assert.equal(serialized.includes("远处的白色灯塔清晰可见"), false);

  assert.equal(search(secretToken).totalMatched, 0, "密钥片段不得被检索侧信道命中");
  assert.equal(search(privateEmail).totalMatched, 0, "邮箱不得被检索侧信道命中");
});

test("importLibraryAssetLocally 确定性本地复用：零正则误拒、真歧义结构化返回、跨账号/跨作品隔离、幂等共享 blob 与接续硬拦", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-reuse-"));
  let ts = Date.parse("2026-12-16T08:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const convOld = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "昨天项目" }).conversation;
  const convNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "今天剪辑" }).conversation;
  const convBob = app.service.createConversation("bob", { commandId: nextId("cmd"), title: "Bob会话" }).conversation;

  const workNow = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "今天主作品").id;
  const workOther = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "今天另一作品").id;

  const flowOld = seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "昨夜雨巷项目",
    artifactTitle: "昨夜雨巷原片",
    promptText: "青石板雨巷霓虹反射",
    providerId: "flow-browser",
    modelId: "omni-flash-1.2",
    createdAt: "2026-12-15T12:00:00.000Z",
    revisions: [
      { bytes: Buffer.from("rain-v1-bytes"), createdAt: "2026-12-15T12:00:00.000Z", durationMs: 8000 },
      { bytes: Buffer.from("rain-v2-bytes"), createdAt: "2026-12-15T13:00:00.000Z", durationMs: 15000 },
    ],
  });
  const dupA = seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "海边项目1",
    artifactTitle: "海边日落",
    promptText: "海边日落长镜头",
    providerId: "colab",
    modelId: "ltx-2.5",
    createdAt: "2026-12-15T10:00:00.000Z",
  });
  seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "海边项目2",
    artifactTitle: "海边日落",
    promptText: "海边日落航拍",
    providerId: "colab",
    modelId: "ltx-2.5",
    createdAt: "2026-12-15T11:00:00.000Z",
  });
  const bobClip = seedHistoricalVideo(app, {
    ownerId: "bob",
    conversationId: convBob.id,
    workTitle: "Bob私有作品",
    artifactTitle: "Bob私有视频",
    promptText: "私人视频",
    providerId: "colab",
    modelId: "ltx-2.5",
    createdAt: "2026-12-15T12:00:00.000Z",
  });
  const sameConvOtherWork = seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convNow.id,
    workTitle: "另一件作品",
    artifactTitle: "同会话他作品片段",
    promptText: "同会话其他作品",
    providerId: "colab",
    modelId: "ltx-2.5",
    createdAt: "2026-12-16T07:00:00.000Z",
  });
  db.prepare("UPDATE artifacts SET work_id=? WHERE id=?").run(workOther, sameConvOtherWork.artifactId);

  const countImports = () => db.prepare(
    "SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id WHERE a.conversation_id=? AND r.origin_kind='library_import'",
  ).pluck().get(convNow.id) as number;

  // 1) 同名多资产与多版本按标题检索：结构化返回 candidates 与 ambiguityKind，绝不盲猜也不落库
  const ctxCasual = seedUserTurn(app, "alice", convNow.id, "把昨天的海边日落拿来试试？", clock());
  const ambigAssets = importLibraryAssetLocally(db, blobs, clock, ctxCasual, { query: "海边日落", workId: workNow });
  assert.equal(ambigAssets.imported, false);
  assert.equal(ambigAssets.needsConfirmation, true);
  assert.equal(ambigAssets.ambiguityKind, "multiple_assets");
  assert.ok((ambigAssets.candidates?.length ?? 0) >= 2);

  const ambigVersions = importLibraryAssetLocally(db, blobs, clock, ctxCasual, { query: "昨夜雨巷原片", workId: workNow });
  assert.equal(ambigVersions.imported, false);
  assert.equal(ambigVersions.needsConfirmation, true);
  assert.equal(ambigVersions.ambiguityKind, "multiple_versions");
  assert.ok((ambigVersions.candidates?.[0]?.versions.length ?? 0) >= 2);

  // 2) 跨账号 -> NOT_FOUND；同会话跨作品 -> TARGET_SCOPE_MISMATCH
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxCasual, {
      ref: { kind: "artifact_revision", artifactId: bobClip.artifactId, revisionId: bobClip.latestRevId },
      workId: workNow,
    }),
    /没有找到/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxCasual, {
      ref: { kind: "artifact_revision", artifactId: sameConvOtherWork.artifactId, revisionId: sameConvOtherWork.latestRevId },
      workId: workNow,
    }),
    /另一件作品/,
  );
  assert.equal(countImports(), 0, "歧义/跨账号/跨作品均不得落库 library_import");

  // 3) 指定版本或精确 ref：零自然语言句法误拒，共享不可变 blob，幂等返回同一修订，保留 flowRawOrigin 与 externalTransferAuthorized=false
  const importedV1 = importLibraryAssetLocally(db, blobs, clock, ctxCasual, {
    query: "昨夜雨巷原片",
    versionLabel: "v1",
    workId: workNow,
  });
  assert.equal(importedV1.imported, true);
  assert.equal(importedV1.blobId, flowOld.blobIds[0]);
  assert.equal(importedV1.permissions.externalTransferAuthorized, false);
  assert.equal(importedV1.permissions.flowRawOrigin, true);
  assert.equal(countImports(), 1);

  const importedV1Again = importLibraryAssetLocally(db, blobs, clock, ctxCasual, {
    query: "昨夜雨巷原片",
    versionLabel: "v1",
    workId: workNow,
  });
  assert.equal(importedV1Again.reusedExisting, true);
  assert.equal(importedV1Again.revisionId, importedV1.revisionId, "重复引入同源同作品必须幂等复用");
  assert.equal(countImports(), 1);

  // 4) 精确 ref 引入同名集合中的某一条（dupA）直接放行
  const exactDupA = importLibraryAssetLocally(db, blobs, clock, ctxCasual, {
    ref: { kind: "artifact_revision", artifactId: dupA.artifactId, revisionId: dupA.latestRevId },
    workId: workNow,
  });
  assert.equal(exactDupA.imported, true);
  assert.equal(exactDupA.blobId, dupA.latestBlobId);

  // 5) 活跃自动接续回合内仍严禁 importLibraryAssetLocally
  const contReqId = nextId("req");
  const contMsgId = nextId("msg");
  const contPrpId = nextId("prp");
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,target_json,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,'system_notice','notice','completed',1,'接续唤醒',NULL,'{"artifacts":[],"proposalIds":[],"runIds":[]}',?,?,?)`,
  ).run(contMsgId, convNow.id, "alice", contReqId, 99, clock(), clock());
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,text,target_json,skill_id,model_id,mode,queue_seq,state,execution_epoch,stop_requested,delivery_closed,message_id,created_at,updated_at)
     VALUES(?,?,?,?, '', NULL, NULL, NULL, 'new', ?, 'running', 1, 0, 0, ?, ?, ?)`,
  ).run(contReqId, convNow.id, "alice", nextId("cmd"), 99, contMsgId, clock(), clock());
  db.prepare(
    `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,'accepted','免费',?,NULL,1,?,?,?)`,
  ).run(contPrpId, convNow.id, "alice", "dig-cont-prp", "{}", "2027-01-01T00:00:00.000Z", 99, clock(), clock());
  const sourceMsgSeq = db.prepare("SELECT created_seq FROM messages WHERE id=?").pluck().get(ctxCasual.actionSourceMessageId!) as number;
  db.prepare(
    `INSERT INTO director_continuations(id,owner_id,conversation_id,work_id,source_request_id,source_message_id,source_message_seq,proposal_id,run_id,continuation_request_id,state,attempt_count,max_attempts,delegation_json,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,NULL,?,'running',1,1,?,?,?)`,
  ).run(nextId("cont"), "alice", convNow.id, workNow, ctxCasual.requestId, ctxCasual.actionSourceMessageId!, sourceMsgSeq, contPrpId, contReqId, "{}", clock(), clock());
  const importsBeforeCont = countImports();
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, { ...ctxCasual, requestId: contReqId }, { query: "昨夜雨巷原片", versionLabel: "v1", workId: workNow }),
    /自动接续阶段禁止|自动接续已中止/,
  );
  assert.equal(countImports(), importsBeforeCont, "自动接续期间硬拦后绝不得写入 library_import");
});

test("library-inputs：独立字节复制（非硬链接进可写创作目录）、仅按当前作品准备且并发幂等，不复制全账户或跨作品素材", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-inputs-"));
  let ts = Date.parse("2026-12-16T08:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;

  // 1) 验证 copyBlobFileToWritableDir 是独立字节复制而非硬链接（inode 不同、nlink=1、可写目录改写不污染原 blob）
  const convOld = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "旧" }).conversation;
  const convNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "新" }).conversation;
  const originalPayload = Buffer.from("immutable-blob-bytes-0123456789");
  const blob = blobs.persist("alice", convOld.id, originalPayload, "video/mp4", 5000);
  const sourceBlobPath = blobs.filePath(blob.digest);
  const writableTarget = path.join(dir, "creative-writable", "inputs", "library", "copy.mp4");
  await copyBlobFileToWritableDir(sourceBlobPath, writableTarget);
  const [srcStat, dstStat] = await Promise.all([stat(sourceBlobPath), stat(writableTarget)]);
  assert.notEqual(dstStat.ino, srcStat.ino, "严禁使用硬链接把 production_blobs 挂进可写创作目录");
  assert.equal(dstStat.nlink, 1);
  assert.deepEqual(await readFile(writableTarget), originalPayload);
  await writeFile(writableTarget, Buffer.from("mutated-in-writable-workspace"));
  assert.deepEqual(await readFile(sourceBlobPath), originalPayload, "可写目录修改不得污染原不可变 blob");

  // 2) 验证 ensureLibraryInputs 仅同步本作品显式 library_import，绝不复制全账户或其他作品素材，且重复调用幂等
  const workA = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "作品A").id;
  const workB = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "作品B").id;

  const oldAsset = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "历史作品", artifactTitle: "历史素材A",
    promptText: "历史镜头A", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-15T10:00:00.000Z",
  });
  const otherOldAsset = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "历史作品2", artifactTitle: "历史素材B",
    promptText: "历史镜头B", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-15T11:00:00.000Z",
  });

  // 只把 历史素材A 导入到 workA，把 历史素材B 导入到 workB（账户中还有其他未导入素材）
  const ctxA = seedUserTurn(app, "alice", convNow.id, "复用历史素材A拿来剪辑", clock(), { reviewContextWorkId: workA });
  const impA = importLibraryAssetLocally(db, blobs, clock, ctxA, { query: "历史素材A", workId: workA });
  const ctxB = seedUserTurn(app, "alice", convNow.id, "复用历史素材B拿来剪辑", clock(), { reviewContextWorkId: workB });
  importLibraryAssetLocally(db, blobs, clock, ctxB, { query: "历史素材B", workId: workB });
  assert.equal(impA.blobId, oldAsset.latestBlobId);
  assert.notEqual(impA.blobId, otherOldAsset.latestBlobId);

  const transfers: Array<{ path: string; localFile: string }> = [];
  const fakeRunner = {
    async transferFile(_ws: CreativeWorkspace, action: "import_file" | "export_file", relPath: string, localFile: string) {
      assert.equal(action, "import_file");
      transfers.push({ path: relPath, localFile });
    },
  } as unknown as CreativeRunner;

  const creative = {
    runner: fakeRunner,
    workspace: (conversationId: string, workId: string): CreativeWorkspace => ({ conversationId, workId, executionId: "project" }),
  };

  await ensureLibraryInputs(db, blobs, clock, creative, "alice", convNow.id, workA);
  await ensureLibraryInputs(db, blobs, clock, creative, "alice", convNow.id, workA);

  assert.equal(transfers.length, 1, "同一作品重复调用 ensureLibraryInputs 必须幂等且不复制其他作品或全账户素材");
  assert.equal(transfers[0]!.path, `inputs/library/import-${impA.revisionId}.mp4`);
});

