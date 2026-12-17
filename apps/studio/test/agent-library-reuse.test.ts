import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { searchLibraryAssetMetadata } from "../src/server/agent/library-assets.js";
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
    "INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,review_context_json,references_json,created_seq,created_at,updated_at) VALUES(?,?,?,?,'user','chat','running',?,?,?,?,?,?,?)",
  ).run(messageId, conversationId, ownerId, requestId, text, targetJson, reviewContextJson, JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatches: [] }), msgSeq, now, now);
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

test("importLibraryAssetLocally 受控本地复用：唯一命中落 library_import、保留来源与 Flow 权限、多版本与并发幂等及全套安全护栏", async (t: TestContext) => {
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

  // 1) 负例护栏：只读检索 / 否定 / 全账户批量复制 / 歧义 / 多版本未指定 / 跨账号 / 跨作品 均硬拦且零 library_import 落库
  const countImports = () => db.prepare(
    "SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id WHERE a.conversation_id=? AND r.origin_kind='library_import'",
  ).pluck().get(convNow.id) as number;

  const ctxReadOnly = seedUserTurn(app, "alice", convNow.id, "帮我找昨夜雨巷原片", clock());
  assert.throws(() => importLibraryAssetLocally(db, blobs, clock, ctxReadOnly, { query: "昨夜雨巷原片" }), /仅检索不等于授权引入/);

  const ctxNegated = seedUserTurn(app, "alice", convNow.id, "不要复用昨夜雨巷原片，先别导入", clock());
  assert.throws(() => importLibraryAssetLocally(db, blobs, clock, ctxNegated, { query: "昨夜雨巷原片" }), /否定复用|未授权/);

  const ctxBulk = seedUserTurn(app, "alice", convNow.id, "把整个账号里所有历史素材都复制导入进来", clock());
  assert.throws(() => importLibraryAssetLocally(db, blobs, clock, ctxBulk, { query: "昨夜雨巷原片" }), /批量复制全账号/);

  const ctxAmbig = seedUserTurn(app, "alice", convNow.id, "把昨天的海边日落拿来本地剪辑", clock());
  assert.throws(() => importLibraryAssetLocally(db, blobs, clock, ctxAmbig, { query: "海边日落" }), /存在歧义.*作品库 → 素材/);
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxAmbig, {
      ref: { kind: "artifact_revision", artifactId: dupA.artifactId, revisionId: dupA.latestRevId },
    }),
    /存在歧义.*作品库 → 素材/,
  );

  // 多版本（v1 / v2）未指定具体版本 -> 拒绝盲猜，且模型传 versionLabel="latest" 或 ref 不能绕过！
  const ctxNoVer = seedUserTurn(app, "alice", convNow.id, "复用昨夜雨巷原片拿来本地剪辑", clock());
  assert.throws(() => importLibraryAssetLocally(db, blobs, clock, ctxNoVer, { query: "昨夜雨巷原片" }), /存在多个版本.*作品库 → 素材/);
  assert.throws(() => importLibraryAssetLocally(db, blobs, clock, ctxNoVer, { query: "昨夜雨巷原片", versionLabel: "latest" }), /存在多个版本.*作品库 → 素材/);
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxNoVer, {
      ref: { kind: "artifact_revision", artifactId: flowOld.artifactId, revisionId: flowOld.latestRevId },
    }),
    /存在多个版本.*作品库 → 素材/,
  );

  // 跨账号引用 -> NOT_FOUND
  const ctxCrossUser = seedUserTurn(app, "alice", convNow.id, "复用 Bob私有视频 拿来剪辑", clock());
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxCrossUser, {
      ref: { kind: "artifact_revision", artifactId: bobClip.artifactId, revisionId: bobClip.latestRevId },
    }),
    /没有找到/,
  );

  // 同会话跨作品挪用（显式 workId）-> TARGET_SCOPE_MISMATCH
  const ctxCrossWork = seedUserTurn(app, "alice", convNow.id, "复用同会话他作品片段拿来剪辑", clock());
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxCrossWork, {
      ref: { kind: "artifact_revision", artifactId: sameConvOtherWork.artifactId, revisionId: sameConvOtherWork.latestRevId },
      workId: workNow,
    }),
    /另一件作品/,
  );

  // 无明确 input.workId 时仍核对当前所选作品（通过 reviewContext 或 activeWorkId 指向 workNow，挪用 workOther 必须被拦）
  const ctxImplicitWorkReview = seedUserTurn(app, "alice", convNow.id, "复用同会话他作品片段拿来剪辑", clock(), {
    reviewContextWorkId: workNow,
  });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxImplicitWorkReview, {
      ref: { kind: "artifact_revision", artifactId: sameConvOtherWork.artifactId, revisionId: sameConvOtherWork.latestRevId },
    }),
    /另一件作品/,
  );
  const ctxImplicitWorkActive = seedUserTurn(app, "alice", convNow.id, "复用同会话他作品片段拿来剪辑", clock());
  assert.throws(
    () => importLibraryAssetLocally(
      db, blobs, clock, ctxImplicitWorkActive,
      { ref: { kind: "artifact_revision", artifactId: sameConvOtherWork.artifactId, revisionId: sameConvOtherWork.latestRevId } },
      { activeWorkId: workNow },
    ),
    /另一件作品/,
  );

  assert.equal(countImports(), 0, "所有被拒场景均不得落库任何 library_import");

  // 2) 正例：明确指定旧版本 v1 跨会话唯一命中 -> 落本地 library_import、保留来源与 Flow 原片标记（含 v1），不改原会话
  const ctxV1 = seedUserTurn(app, "alice", convNow.id, "复用昨夜雨巷原片 v1 版本拿来本地剪辑", clock(), {
    reviewContextWorkId: workNow,
  });
  // 模型试图用 versionLabel="v2"/"latest" 或 ref=v2 覆盖用户的 v1 -> 必须拒绝！
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxV1, { query: "昨夜雨巷原片", versionLabel: "v2", workId: workNow }),
    /不能由输入参数 versionLabel.*覆盖/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxV1, { query: "昨夜雨巷原片", versionLabel: "latest", workId: workNow }),
    /不能由输入参数 versionLabel.*覆盖/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxV1, {
      ref: { kind: "artifact_revision", artifactId: flowOld.artifactId, revisionId: flowOld.latestRevId },
      workId: workNow,
    }),
    /禁止覆盖用户版本/,
  );

  const importedV1 = importLibraryAssetLocally(db, blobs, clock, ctxV1, { query: "昨夜雨巷原片", workId: workNow });
  assert.equal(importedV1.imported, true);
  assert.equal(importedV1.reusedExisting, false);
  assert.equal(importedV1.blobId, flowOld.blobIds[0]);
  assert.equal(importedV1.durationMs, 8000);
  assert.equal(importedV1.permissions.localUseOnly, true);
  assert.equal(importedV1.permissions.externalTransferAuthorized, false);
  assert.equal(importedV1.permissions.paidGenerationAuthorized, false);
  assert.equal(importedV1.permissions.flowRawOrigin, true);
  assert.equal(importedV1.provenance.length, 1);
  assert.equal(isBlobFromFlowRawRun(db, "alice", importedV1.blobId).fromFlow, true, "Flow 历史修订 v1 同样保留 Flow 原片标记");
  assert.equal(isBlobFromFlowRawRun(db, "alice", flowOld.latestBlobId).fromFlow, true);

  // 并发/重复调用同一素材（指定最新版 v2，且省略 input.workId，应自动绑定到当前所选作品 workNow）-> 幂等仅创建 1 条 library_import
  const ctxV2 = seedUserTurn(app, "alice", convNow.id, "复用昨夜雨巷原片最新版拿来本地剪辑", clock(), {
    reviewContextWorkId: workNow,
  });
  const [r1, r2] = await Promise.all([
    Promise.resolve().then(() => importLibraryAssetLocally(db, blobs, clock, ctxV2, { query: "昨夜雨巷原片" })),
    Promise.resolve().then(() => importLibraryAssetLocally(db, blobs, clock, ctxV2, { query: "昨夜雨巷原片" })),
  ]);
  assert.equal(r1.artifactId, r2.artifactId);
  assert.equal(r1.revisionId, r2.revisionId);
  assert.equal(r1.blobId, flowOld.latestBlobId);
  assert.equal(r1.permissions.flowRawOrigin, true);
  assert.equal(r1.imported !== r2.imported, true, "并发两次调用中仅一次新建、另一次幂等复用");
  const importedWorkId = db.prepare("SELECT work_id FROM artifacts WHERE id=?").pluck().get(r1.artifactId) as string | null;
  assert.equal(importedWorkId, workNow, "未显式传 input.workId 时应自动绑定当前所选作品 workNow");
  assert.equal(countImports(), 2, "v1 与 v2 各落一条 library_import，无重复副本");

  // 3) 自动接续阶段禁止调用 importLibraryAssetLocally，但已合法导入并在委托冻结白名单内的 library_import 跨会话 blob 在接续内放行，未导入跨会话裸 blob 仍被拦截
  const delCtx = seedUserTurn(app, "alice", convNow.id, "全权委托你用这条导入素材做成15秒完整成片，出片后自动合并交付", clock(), {
    reviewContextWorkId: workNow,
  });
  const delPropId = nextId("prop");
  const delSnapId = nextId("snp");
  const delRunId = nextId("run");
  const delActId = nextId("act");
  const delSpec: ProductionSpec = {
    type: "paid_production",
    workId: workNow,
    title: "含跨会话导入的委托",
    requestSource: { requestId: delCtx.requestId, messageId: delCtx.actionSourceMessageId },
    scope: "生成",
    purpose: "draft",
    inputSources: [{ kind: "artifact_revision", artifactId: r1.artifactId, revisionId: r1.revisionId, digest: r1.digest }],
    reviewInputs: [],
    operations: [{
      operationId: "shot-new", outputSlot: "out-1", kind: "video",
      model: { providerId: "colab", modelId: "ltx-2.5", connectionId: "c1", configurationRevisionId: "cfg1" },
      inputs: [{ kind: "text", text: "新镜" }],
      maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
      parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
    }],
    finalOutput: { operationId: "shot-new", outputSlot: "out-1" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','报价','2099-01-01T00:00:00.000Z',1,99,?,?)")
    .run(delPropId, convNow.id, "alice", "b".repeat(64), JSON.stringify(delSpec), clock(), clock());
  armProposalContinuation(db, clock(), {
    ownerId: "alice", conversationId: convNow.id, requestId: delCtx.requestId, actionSourceMessageId: delCtx.actionSourceMessageId,
    proposalId: delPropId, proposalState: "ready", priceDisclosure: "报价", spec: delSpec,
  });
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(delSnapId, JSON.stringify(delSpec), "a".repeat(64), clock());
  db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)").run(delActId, "alice", delPropId, "proposal_button", "{}", clock());
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',1,99,?,?)")
    .run(delRunId, "alice", convNow.id, workNow, delSnapId, delPropId, delSpec.title, clock(), clock());
  db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)").run(nextId("auth"), delPropId, delActId, delRunId, 0);
  bindContinuationToRun(db, clock(), { ownerId: "alice", conversationId: convNow.id, workId: workNow, proposalId: delPropId, runId: delRunId, actionId: delActId });
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'succeeded')")
    .run(delRunId, "shot-new", JSON.stringify(delSpec.operations[0]));
  const enq = enqueueContinuationOnRunTerminal(db, clock(), runRow(db, delRunId), [])!;
  const liveCont = startContinuationTurn(db, clock(), enq.requestId)!;

  // 接续回合内禁调 importLibraryAssetLocally
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, { ...ctxV2, requestId: enq.requestId }, { query: "昨夜雨巷原片", workId: workNow }),
    /自动接续阶段禁止/,
  );
  // 接续允许清单放行合法导入的跨会话 library_import blob，但拦截未导入的跨会话裸 blob (dupA)
  const contAssets = readContinuationAllowedAssets(db, liveCont);
  assert.ok(contAssets.blobs.some(b => b.blobId === r1.blobId));
  assert.ok(
    assertContinuationToolAllowed(db, enq.requestId, "render_project", {
      workId: workNow, renderPurpose: "draft", isLocalRenderAdmission: true,
      inputRevisionIds: [r1.revisionId], inputBlobIds: [r1.blobId],
    }),
  );
  assert.throws(
    () => assertContinuationToolAllowed(db, enq.requestId, "render_project", {
      workId: workNow, renderPurpose: "draft", isLocalRenderAdmission: true,
      inputBlobIds: [dupA.latestBlobId],
    }),
    /其他会话的媒体文件/,
  );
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

test("初审范围回归：严禁用户要 A 模型传唯一 B、严禁版本词/日期/双标题历史助手放行同日同名、全集去重超6条", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-scope-audit-"));
  let ts = Date.parse("2026-12-16T08:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const convOld = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "历史项目库" }).conversation;
  const convNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前工作会话" }).conversation;
  const workNow = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "当前剪辑作品").id;

  const assetA = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "海港纪录片A", artifactTitle: "灯塔清晨A",
    promptText: "白色灯塔清晨海雾", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-15T09:00:00.000Z",
  });
  const assetB = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "咖啡短片B", artifactTitle: "浓缩拉花B",
    promptText: "意式浓缩咖啡拉花", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-15T10:00:00.000Z",
  });

  // 同名资产 #1（仅 v1）与 #2（v1 + v2），同日创建，验证不能靠 v2 或日期或双标题历史助手文本放行
  const sameDay1 = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "项目甲", artifactTitle: "双版重名镜头",
    promptText: "山谷溪水", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-15T11:00:00.000Z",
  });
  const sameDay2 = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "项目乙", artifactTitle: "双版重名镜头",
    promptText: "山谷瀑布", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-15T11:30:00.000Z",
    revisions: [
      { bytes: Buffer.from("same-name-2-v1"), createdAt: "2026-12-15T11:20:00.000Z", durationMs: 5000 },
      { bytes: Buffer.from("same-name-2-v2"), createdAt: "2026-12-15T11:30:00.000Z", durationMs: 6000 },
    ],
  });

  // 超 6 条全集去重：最早第 1 条与最新第 9 条同名，中间插入 7 条不同名素材（确保不能只查前 6 条！）
  seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "早期项目", artifactTitle: "深层重名素材",
    promptText: "早期空镜", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-10T01:00:00.000Z",
  });
  for (let i = 0; i < 7; i++) {
    seedHistoricalVideo(app, {
      ownerId: "alice", conversationId: convOld.id, workTitle: `中间干扰作品-${i}`, artifactTitle: `中间干扰素材-${i}`,
      promptText: `干扰画面 ${i}`, providerId: "colab", modelId: "ltx-2.5", createdAt: `2026-12-14T0${i + 1}:00:00.000Z`,
    });
  }
  const deepDupNewest = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "近期项目", artifactTitle: "深层重名素材",
    promptText: "近期空镜", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-16T07:50:00.000Z",
  });

  const countImports = () => db.prepare(
    "SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id WHERE a.conversation_id=? AND r.origin_kind='library_import'",
  ).pluck().get(convNow.id) as number;

  // 1) 同账号多作品中用户说复用 A，模型填 query/ref 为唯一 B -> 必须失败！
  const ctxWantA = seedUserTurn(app, "alice", convNow.id, "复用昨天「灯塔清晨A」的原片拿来剪辑", clock(), {
    reviewContextWorkId: workNow,
  });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxWantA, { query: "浓缩拉花B" }),
    /禁止跨素材替换/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxWantA, {
      ref: { kind: "artifact_revision", artifactId: assetB.artifactId, revisionId: assetB.latestRevId },
    }),
    /禁止跨素材替换/,
  );

  // 用户点名不存在的「火星漫步Z」，模型传唯一 B -> 必须失败（NOT_FOUND）！
  const ctxWantMissing = seedUserTurn(app, "alice", convNow.id, "复用昨天「火星漫步Z」的原片", clock(), {
    reviewContextWorkId: workNow,
  });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxWantMissing, {
      ref: { kind: "artifact_revision", artifactId: assetB.artifactId, revisionId: assetB.latestRevId },
    }),
    /没有找到.*作品库 → 素材/,
  );

  // 2) 同日多条素材：用户仅凭日期 + 版本词（2026-12-15 v1）-> 必须拒绝并返回原生选材提示！
  const ctxSameDayOnly = seedUserTurn(app, "alice", convNow.id, "复用 2026-12-15 的 v1 原片", clock(), {
    reviewContextWorkId: workNow,
  });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxSameDayOnly, {
      ref: { kind: "artifact_revision", artifactId: assetA.artifactId, revisionId: assetA.latestRevId },
    }),
    /存在歧义.*作品库 → 素材/,
  );

  // 3) 同名同日 + 历史助手文本同时含两个标题：用户说“就用刚才那条「双版重名镜头」v1”或“复用「双版重名镜头」v2” -> 均必须拒绝！
  const priorBothTitles = "已查到 2 条：1.「双版重名镜头」（项目甲，2026-12-15，v1）；2.「双版重名镜头」（项目乙，2026-12-15，v2）。";
  const ctxPriorDual = seedUserTurn(app, "alice", convNow.id, "就用刚才 2026-12-15 那条「双版重名镜头」v1", clock(), {
    reviewContextWorkId: workNow,
    priorAssistantText: priorBothTitles,
  });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxPriorDual, {
      ref: { kind: "artifact_revision", artifactId: sameDay1.artifactId, revisionId: sameDay1.latestRevId },
    }),
    /存在歧义.*作品库 → 素材/,
  );

  const ctxVersionCantSplitTitle = seedUserTurn(app, "alice", convNow.id, "复用「双版重名镜头」v2", clock(), {
    reviewContextWorkId: workNow,
  });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxVersionCantSplitTitle, {
      ref: { kind: "artifact_revision", artifactId: sameDay2.artifactId, revisionId: sameDay2.latestRevId },
    }),
    /存在歧义.*作品库 → 素材/,
  );

  // 4) 全集去重超过 6 条：第 9 条（索引 8）存在同名素材，不能把前 6 条当全集而误放行第 1 条！
  const ctxDeepDup = seedUserTurn(app, "alice", convNow.id, "复用「深层重名素材」拿来剪辑", clock(), {
    reviewContextWorkId: workNow,
  });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxDeepDup, {
      ref: { kind: "artifact_revision", artifactId: deepDupNewest.artifactId, revisionId: deepDupNewest.latestRevId },
    }),
    /存在歧义.*作品库 → 素材/,
  );

  assert.equal(countImports(), 0, "所有跨素材/歧义/超6条同名负例均必须零落库");

  // 5) 对照正例：用户明确区分所属作品「项目乙」+「双版重名镜头」+ v2 -> 全集唯一命中，成功本地复用！
  const ctxUnambiguous = seedUserTurn(app, "alice", convNow.id, "复用「项目乙」里的「双版重名镜头」v2 拿来剪辑", clock(), {
    reviewContextWorkId: workNow,
  });
  const okRes = importLibraryAssetLocally(db, blobs, clock, ctxUnambiguous, {
    ref: { kind: "artifact_revision", artifactId: sameDay2.artifactId, revisionId: sameDay2.latestRevId },
  });
  assert.equal(okRes.imported, true);
  assert.equal(okRes.blobId, sameDay2.latestBlobId);
  assert.equal(countImports(), 1);
});

test("library-reuse：消息或请求的 target/feedback/reviewContext 非空坏 JSON 绝不当作无指定继续，合法 NULL 缺省保持可用", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-bad-json-"));
  let ts = Date.parse("2026-12-16T11:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const convOld = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "旧对话" }).conversation;
  const convNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "新对话" }).conversation;
  const workNow = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "当前作品").id;
  const oldAsset = seedHistoricalVideo(app, {
    ownerId: "alice", conversationId: convOld.id, workTitle: "海港纪录片", artifactTitle: "灯塔清晨镜头",
    promptText: "清晨灯塔", providerId: "colab", modelId: "ltx-2.5", createdAt: "2026-12-15T10:00:00.000Z",
  });

  const corruptCases: Array<{ label: string; sql: string; value: string; useReqId?: boolean }> = [
    { label: "feedback_json 坏 JSON", sql: "UPDATE messages SET feedback_json = ? WHERE id = ?", value: "{corrupt" },
    { label: "target_json 坏 JSON", sql: "UPDATE messages SET target_json = ? WHERE id = ?", value: "{corrupt" },
    { label: "review_context_json 非对象", sql: "UPDATE messages SET review_context_json = ? WHERE id = ?", value: "[]" },
    { label: "requests.target_json 坏 JSON", sql: "UPDATE requests SET target_json = ? WHERE id = ?", value: "{corrupt", useReqId: true },
  ];
  for (const item of corruptCases) {
    const ctx = seedUserTurn(app, "alice", convNow.id, "复用「灯塔清晨镜头」拿来剪辑", clock());
    db.prepare(item.sql).run(item.value, item.useReqId ? ctx.requestId : ctx.actionSourceMessageId);
    assert.throws(
      () => importLibraryAssetLocally(db, blobs, clock, ctx, {
        ref: { kind: "artifact_revision", artifactId: oldAsset.artifactId, revisionId: oldAsset.latestRevId },
        workId: workNow,
      }),
      /INVALID_INPUT:.*无法核实目标作品范围/,
      `${item.label} 必须抛出受控 INVALID_INPUT，绝不能当成无指定继续`,
    );
  }
  const importCount = db.prepare("SELECT COUNT(*) FROM artifact_revisions WHERE origin_kind = 'library_import'").pluck().get() as number;
  assert.equal(importCount, 0);

  // 对照：合法 NULL 缺省（消息与请求均未设置 target/feedback/reviewContext）正常走单作品默认复用
  const cleanCtx = seedUserTurn(app, "alice", convNow.id, "复用「灯塔清晨镜头」拿来剪辑", clock());
  const ok = importLibraryAssetLocally(db, blobs, clock, cleanCtx, {
    ref: { kind: "artifact_revision", artifactId: oldAsset.artifactId, revisionId: oldAsset.latestRevId },
  });
  assert.equal(ok.imported, true);
  assert.equal(ok.blobId, oldAsset.latestBlobId);
});
