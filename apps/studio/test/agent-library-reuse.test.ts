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

  // 单条逗号分句与虚词回归：同句逗号前后含切换作品、混剪配音等无关指令或“优先在作品库里复用「…」”均不得挤入主题词导致误报 NOT_FOUND
  const convCombo = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "单条逗号分句回归" }).conversation;
  const workCombo = createWork(db, clock(), { ownerId: "alice", conversationId: convCombo.id }, "作品一号").id;
  const ctxComma = seedUserTurn(
    app, "alice", convCombo.id,
    "先进入作品一号，复用昨天的灯塔清晨镜头，和本作品的讲解片段、独立配音直接合成一条横屏草稿，关原声只保留完整配音",
    clock(),
    { reviewContextWorkId: workCombo },
  );
  const commaOk = importLibraryAssetLocally(db, blobs, clock, ctxComma, { query: "灯塔清晨镜头", dateRange: "yesterday", workId: workCombo });
  assert.equal(commaOk.imported, true);
  assert.equal(commaOk.blobId, oldAsset.latestBlobId);

  const ctxPrefer = seedUserTurn(
    app, "alice", convCombo.id,
    "你看下 9 秒到 13 秒的画面。优先在作品库里复用「灯塔清晨镜头」，允许把本片备选的画面发给当前模型比对。",
    clock(),
    { reviewContextWorkId: workCombo },
  );
  const preferOk = importLibraryAssetLocally(db, blobs, clock, ctxPrefer, {
    ref: { kind: "artifact_revision", artifactId: oldAsset.artifactId, revisionId: oldAsset.latestRevId },
    workId: workCombo,
  });
  assert.equal(preferOk.reusedExisting, true);
  assert.equal(preferOk.blobId, oldAsset.latestBlobId);
});

function seedCompletedExchange(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  ownerId: string,
  conversationId: string,
  userText: string,
  assistantText: string,
  now: string,
  opts: {
    target?: Target | null;
    reviewContextWorkId?: string | null;
    uploadArtifactIds?: string[];
    assistantState?: "completed" | "failed" | "stopped";
  } = {},
) {
  const db = app.database;
  const reqId = nextId("req");
  const uMsgId = nextId("msg");
  const aMsgId = nextId("amsg");
  const targetJson = opts.target ? JSON.stringify(opts.target) : null;
  const reviewContextJson = opts.reviewContextWorkId
    ? JSON.stringify({ workId: opts.reviewContextWorkId, groupId: "grp-1", groupRevision: 1 })
    : null;
  const uploadsJson = opts.uploadArtifactIds?.length
    ? JSON.stringify(opts.uploadArtifactIds.map(artifactId => ({ source: { artifactId } })))
    : null;
  const refsJson = JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatches: [] });
  const uSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM messages WHERE conversation_id=?").pluck().get(conversationId) as number);
  const qSeq = (db.prepare("SELECT COALESCE(MAX(queue_seq),0)+1 FROM requests WHERE conversation_id=?").pluck().get(conversationId) as number);
  const finalState = opts.assistantState ?? "completed";
  db.prepare(
    "INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,review_context_json,uploads_json,references_json,created_seq,created_at,updated_at) VALUES(?,?,?,?,'user','chat',?,?,?,?,?,?,?,?,?)",
  ).run(uMsgId, conversationId, ownerId, reqId, finalState, userText, targetJson, reviewContextJson, uploadsJson, refsJson, uSeq, now, now);
  db.prepare(
    "INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,mode,text,target_json,state,queue_seq,execution_epoch,model_binding_json,created_at,updated_at) VALUES(?,?,?,?,?,'new',?,?,?,?,1,?,?,?)",
  ).run(reqId, conversationId, ownerId, nextId("cmd"), uMsgId, userText, targetJson, finalState, qSeq, JSON.stringify({ providerId: "faux", modelId: "faux-1" }), now, now);
  db.prepare(
    "INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,references_json,created_seq,created_at,updated_at) VALUES(?,?,?,?,'assistant','chat',?,?,NULL,?,?,?,?)",
  ).run(aMsgId, conversationId, ownerId, reqId, finalState, assistantText, refsJson, uSeq + 1, now, now);
  return { reqId, uMsgId, aMsgId };
}

function seedWorkMediaClip(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    ownerId: string;
    conversationId: string;
    workId: string | null;
    runTitle: string;
    artifactTitle: string;
    promptText: string;
    mimeType?: "video/mp4" | "image/png" | "audio/mpeg";
    providerId?: string;
    runState?: "succeeded" | "cancelled";
    createdAt: string;
    revisions?: Array<{ bytes: Buffer; createdAt: string; durationMs: number | null }>;
  },
) {
  const db = app.database;
  const blobs = app.production!.blobs;
  const mimeType = params.mimeType ?? "video/mp4";
  const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("image/") ? "image" : "audio";
  const providerId = params.providerId ?? "flow-browser";
  const snapId = nextId("snp");
  const propId = nextId("prop");
  const runId = nextId("run");
  const artifactId = nextId("art");
  const opId = kind === "image" ? "img-1" : kind === "audio" ? "aud-1" : "shot-1";

  const opSpec = {
    operationId: opId,
    outputSlot: "out-1",
    kind: kind === "audio" ? "speech" : kind,
    model: { providerId, modelId: providerId === "flow-browser" ? "omni-flash-1.2" : "demo-1", connectionId: "c1", configurationRevisionId: "cfg1" },
    inputs: [{ kind: "text", text: params.promptText }],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    parameters: kind === "video" ? { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } : {},
  };
  const snapSpec = {
    type: "paid_production",
    workId: params.workId,
    title: params.runTitle,
    requestSource: { requestId: "req-h", messageId: "msg-h" },
    scope: params.runTitle,
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [opSpec],
    finalOutput: { operationId: opId, outputSlot: "out-1" },
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  const rSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(params.conversationId) as number);
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, JSON.stringify(snapSpec), "a".repeat(64), params.createdAt);
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','报价','2099-01-01T00:00:00.000Z',1,?,?,?)")
    .run(propId, params.conversationId, params.ownerId, "b".repeat(64), JSON.stringify(snapSpec), rSeq, params.createdAt, params.createdAt);
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,?,?,?)")
    .run(runId, params.ownerId, params.conversationId, params.workId, snapId, propId, params.runTitle, params.runState ?? "succeeded", rSeq, params.createdAt, params.createdAt);

  const versions = params.revisions ?? [{ bytes: Buffer.from(`clip-${nextId("b")}`), createdAt: params.createdAt, durationMs: kind === "video" ? 15000 : null }];
  const aSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM artifacts WHERE conversation_id=?").pluck().get(params.conversationId) as number);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,NULL,0,?,?,?)")
    .run(artifactId, params.conversationId, params.ownerId, params.artifactTitle, kind, params.workId, aSeq, params.createdAt, params.createdAt);
  const revIds: string[] = [];
  const blobIds: string[] = [];
  for (let i = 0; i < versions.length; i++) {
    const v = versions[i]!;
    const blob = blobs.persist(params.ownerId, params.conversationId, v.bytes, mimeType, v.durationMs);
    db.prepare("UPDATE production_blobs SET created_at=? WHERE id=?").run(v.createdAt, blob.id);
    const revId = nextId("rev");
    const content = {
      format: "media",
      blobId: blob.id,
      mimeType,
      durationMs: v.durationMs,
      sources: [{ provider: "pexels", title: `${params.artifactTitle}署名`, creatorName: "SyntheticAuthor" }],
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
    .run(runId, opId, JSON.stringify(opSpec), latestBlobId, latestRevId);
  return {
    artifactId,
    revIds,
    blobIds,
    latestRevId,
    latestBlobId,
    ref: { kind: "artifact_revision" as const, artifactId, revisionId: latestRevId },
  };
}

test("首轮同源多候选比选复用（Channel B1）：去固定4条上限改按主题/口播/镜号/媒体精确范围校验，5条合规全过且严拦同作非口播/私密/成片/泛词/跨作品/缺ref/多版本", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-b1-"));
  let ts = Date.parse("2026-12-16T09:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const convSource = app.service.createConversation("alice", {
    commandId: nextId("cmd"),
    title: "星芒苏州智能车间导览片｜镜号D独立口播原片",
  }).conversation;
  const convNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前修片会话" }).conversation;
  const workSource = createWork(db, clock(), { ownerId: "alice", conversationId: convSource.id }, "星芒苏州智能车间导览片｜镜号D独立口播原片").id;
  const workNow = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "当前修片作品").id;

  // 同一来源作品下共 7 条素材：含已交付单镜、已取消多镜运行成功片段、多版本视频、参考图与其余同源镜头
  const cand1 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "镜号D｜15秒独立口播原片·重新核价",
    artifactTitle: "镜号D｜15秒独立口播原片·重新核价",
    promptText: "车间内主持人正面口播镜头D",
    createdAt: "2026-12-15T10:00:00.000Z",
  });
  const cand2 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片",
    artifactTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 1",
    promptText: "车间内主持人正面口播片段1",
    runState: "cancelled",
    createdAt: "2026-12-15T10:10:00.000Z",
  });
  const cand3 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片",
    artifactTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 2",
    promptText: "车间内主持人正面口播片段2",
    runState: "cancelled",
    createdAt: "2026-12-15T10:20:00.000Z",
  });
  const cand4 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "星芒苏州智能车间导览片｜备选镜号I",
    artifactTitle: "镜号I｜15秒独立口播原片",
    promptText: "车间内主持人正面口播镜头I",
    createdAt: "2026-12-15T10:30:00.000Z",
  });
  const cand5 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "星芒苏州智能车间导览片｜备选镜号J",
    artifactTitle: "镜号J｜15秒独立口播原片",
    promptText: "车间内主持人正面口播镜头J",
    createdAt: "2026-12-15T10:40:00.000Z",
  });
  const multiVerCand = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "镜号H｜双版本口播原片",
    artifactTitle: "镜号H｜双版本口播原片",
    promptText: "双版本口播",
    createdAt: "2026-12-15T10:50:00.000Z",
    revisions: [
      { bytes: Buffer.from("shot-h-v1"), createdAt: "2026-12-15T10:45:00.000Z", durationMs: 15000 },
      { bytes: Buffer.from("shot-h-v2"), createdAt: "2026-12-15T10:50:00.000Z", durationMs: 15000 },
    ],
  });
  const refImg = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "主角造型参考图",
    artifactTitle: "主角正面参考.png",
    promptText: "参考图",
    mimeType: "image/png",
    createdAt: "2026-12-15T09:50:00.000Z",
  });
  // 同来源作品内额外放入 3 条非口播/成片/无关私密视频：验证“单纯来源作品唯一不构成整件作品均可取用”
  const sameWorkBroll = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "展厅走廊空镜",
    artifactTitle: "星芒苏州智能车间导览片｜展厅走廊空镜",
    promptText: "展厅空镜",
    createdAt: "2026-12-15T10:52:00.000Z",
  });
  const sameWorkMontage = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "星芒苏州智能车间导览片｜90秒混剪成片",
    artifactTitle: "星芒苏州智能车间导览片｜90秒混剪成片",
    promptText: "成片混剪",
    createdAt: "2026-12-15T10:54:00.000Z",
  });
  const sameWorkUnrelated = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSource.id, workId: workSource,
    runTitle: "团队日常记录",
    artifactTitle: "园区午餐私密随拍",
    promptText: "团队午餐记录",
    createdAt: "2026-12-15T10:56:00.000Z",
  });

  // 模拟当前会话用户上传了同名待修成片作为 target（锁源时必须自动排除正在编辑的本片自身，不能误报跨作品歧义）
  const uploadedTargetBlob = blobs.persist("alice", convNow.id, Buffer.from("editing-target-film"), "video/mp4", 90000);
  const targetArtId = nextId("art");
  const targetRevId = nextId("rev");
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,1,?,?)")
    .run(targetArtId, convNow.id, "alice", "星芒苏州智能车间导览片_待修成片.mp4", "video", workNow, targetRevId, clock(), clock());
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'user_upload',?,?,?)")
    .run(targetRevId, targetArtId, uploadedTargetBlob.digest, JSON.stringify({ format: "media", blobId: uploadedTargetBlob.id, mimeType: "video/mp4", durationMs: 90000, upload: { fileName: "星芒苏州智能车间导览片_待修成片.mp4", sizeBytes: 19, rights: "owned_or_licensed" } }), clock());

  const turn1Text =
    "你看下33秒到37秒的角色和其他出镜的角色不一样，这个地方要修的。请对照前后出镜，把这一镜换成同一个角色。"
    + "优先在作品库里找我们上次做星芒智能车间导览时拍好的同场景口播备选，直接复用。"
    + "可以用这段、前后对照镜头和本片备选的必要画面、对白片段给当前模型核对。"
    + "保留原配音、配乐、字幕和其它镜头，口型要对，修好给我新片，旧版保留。不要重新生成素材。";

  const ctx1 = seedUserTurn(app, "alice", convNow.id, turn1Text, clock(), {
    target: { artifactId: targetArtId, revisionId: targetRevId, workId: workNow },
  });
  db.prepare("UPDATE messages SET uploads_json=? WHERE id=?")
    .run(JSON.stringify([{ source: { artifactId: targetArtId } }]), ctx1.actionSourceMessageId);

  // 1) 正例：先经 list_library_assets 查出两段真实同源候选 ref，再逐条 importLibraryAssetLocally
  const listed = searchLibraryAssetMetadata(db, blobs, "alice", convNow.id, clock(), {
    query: "星芒智能车间导览",
    mediaKind: "video",
  });
  const listedRef1 = listed.items.find(i => i.title === "镜号D｜15秒独立口播原片·重新核价")?.latestVersion.ref;
  const listedRef2 = listed.items.find(i => i.title === "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 1")?.latestVersion.ref;
  assert.ok(listedRef1 && listedRef2, "首轮检索必须拿到两条真实同源候选的 exact ref");

  // 缺 ref 仅传 query -> 严禁模糊导入
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctx1, { query: "星芒智能车间导览", workId: workNow }),
    /确切素材引用（ref）/,
  );
  // 传正在修的目标成片本身 / 图片 / 未指定版本的多版本视频 -> 均必须拒绝
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctx1, {
      ref: { kind: "artifact_revision", artifactId: targetArtId, revisionId: targetRevId },
      workId: workNow,
    }),
    /当前正在编辑的目标附件|不属于本轮用户点名锁定/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: refImg.ref, workId: workNow }),
    /媒体类型.*不一致/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: multiVerCand.ref, workId: workNow }),
    /存在多个版本.*作品库 → 素材/,
  );

  // 逐条引入前两条，验证 Flow 原片边界、provenance 与幂等复用
  const r1 = importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: listedRef1, workId: workNow });
  const r2 = importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: listedRef2, workId: workNow });
  const r1Repeat = importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: listedRef1, workId: workNow });
  assert.equal(r1.imported, true);
  assert.equal(r2.imported, true);
  assert.equal(r1.permissions.flowRawOrigin, true);
  assert.equal(r1.permissions.externalTransferAuthorized, false);
  assert.equal(r1.permissions.paidGenerationAuthorized, false);
  assert.equal(r2.permissions.flowRawOrigin, true);
  assert.equal(r1Repeat.reusedExisting, true);
  assert.equal(r1Repeat.revisionId, r1.revisionId);

  // 去固定 4 条上限：5 条符合同源+口播+唯一版本条件的候选全部放行，不再被人为 4 条上限截断
  const r3 = importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: cand3.ref, workId: workNow });
  const r4 = importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: cand4.ref, workId: workNow });
  const r5 = importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: cand5.ref, workId: workNow });
  assert.equal(r3.imported, true);
  assert.equal(r4.imported, true);
  assert.equal(r5.imported, true);

  // 同来源作品内不符合“口播”范围的第 6/7/8 条（空镜 / 混剪成片 / 无关私密随拍）仍必须严格拒绝
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: sameWorkBroll.ref, workId: workNow }),
    /与本轮明确指定的「口播」内容范围冲突/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: sameWorkMontage.ref, workId: workNow }),
    /成片\/混剪草稿|「口播」内容范围冲突/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctx1, { ref: sameWorkUnrelated.ref, workId: workNow }),
    /未体现本轮明确指定的「口播」范围.*不构成整件作品均可取用/,
  );

  // 明确镜号范围（镜号D）：仅放行镜号D，拒绝同作其他镜号（镜号I）
  const ctxShotD = seedUserTurn(
    app, "alice", convNow.id,
    "请对照前后出镜，优先在作品库里找我们上次做星芒苏州智能车间导览时拍好的镜号D口播备选，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  const shotDOk = importLibraryAssetLocally(db, blobs, clock, ctxShotD, { ref: cand1.ref, workId: workNow });
  assert.equal(shotDOk.reusedExisting, true);
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxShotD, { ref: cand4.ref, workId: workNow }),
    /不在本轮明确点名的「镜号D」选镜范围内/,
  );

  // 首轮自然表述“5条口播”（不带“备选”二字、数量>4）：通用数量识别仍可进入 B1 精确校验，并拒非口播项
  const ctxFiveOral = seedUserTurn(
    app, "alice", convNow.id,
    "请对照前后出镜，优先在作品库里找我们上次做星芒苏州智能车间导览时拍好的5条口播，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.equal(importLibraryAssetLocally(db, blobs, clock, ctxFiveOral, { ref: cand5.ref, workId: workNow }).reusedExisting, true);
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxFiveOral, { ref: sameWorkUnrelated.ref, workId: workNow }),
    /未体现本轮明确指定的「口播」范围/,
  );

  // 首轮仅锁定唯一作品名但无媒体/内容/选镜范围，以及批量导入整件作品，均必须拒绝
  const ctxUnscopedWork = seedUserTurn(
    app, "alice", convNow.id,
    "请对照一下，优先在作品库里找上次做星芒苏州智能车间导览的备选素材，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxUnscopedWork, { ref: sameWorkUnrelated.ref, workId: workNow }),
    /仅锁定来源作品不足以授权导入整件作品的全部素材/,
  );
  const ctxBulkWork = seedUserTurn(
    app, "alice", convNow.id,
    "请把星芒苏州智能车间导览整个作品里的全部视频都导入过来对比。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxBulkWork, { ref: cand1.ref, workId: workNow }),
    /批量复制全账号/,
  );

  // 2) 泛词负例：只说“同场景口播备选”、“导览片”或“这5条同场景口播备选”，绝不允许锁源放行
  const ctxGenericCount = seedUserTurn(
    app, "alice", convNow.id,
    "请对照前后出镜，优先在作品库里找上次拍好的这5条同场景口播备选，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxGenericCount, { ref: cand5.ref, workId: workNow }),
    /不能仅凭泛词锁定/,
  );
  const ctxGeneric1 = seedUserTurn(
    app, "alice", convNow.id,
    "请对照前后出镜，优先在作品库里找上次拍好的同场景口播备选，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxGeneric1, { ref: cand5.ref, workId: workNow }),
    /不能仅凭泛词锁定/,
  );
  const ctxGeneric2 = seedUserTurn(
    app, "alice", convNow.id,
    "请对照前后出镜，优先在作品库里找上次做导览片时拍好的同场景口播备选，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxGeneric2, { ref: cand5.ref, workId: workNow }),
    /不能仅凭泛词锁定/,
  );

  // 3) 跨作品负例：加入另一件同项目关键词的作品（南京版），首轮锁源必须报跨作品歧义拒绝，传他作品 ref 同样拒绝
  const convOther = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "星芒南京智能车间导览片" }).conversation;
  const workOther = createWork(db, clock(), { ownerId: "alice", conversationId: convOther.id }, "星芒南京智能车间导览片").id;
  const otherCand = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convOther.id, workId: workOther,
    runTitle: "星芒南京智能车间导览片 · 片段1",
    artifactTitle: "南京车间口播备选",
    promptText: "南京车间口播",
    createdAt: "2026-12-15T12:00:00.000Z",
  });
  const ctxCrossAmbig = seedUserTurn(app, "alice", convNow.id, turn1Text, clock(), { reviewContextWorkId: workNow });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxCrossAmbig, { ref: cand5.ref, workId: workNow }),
    /命中多件不同来源作品.*跨作品歧义/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxCrossAmbig, { ref: otherCand.ref, workId: workNow }),
    /命中多件不同来源作品.*跨作品歧义/,
  );
  // 精准点名苏州后只锁苏州作品，但模型偷传南京作品 ref 必须拒绝
  const ctxSuzhouOnly = seedUserTurn(
    app, "alice", convNow.id,
    "请对照前后出镜，优先在作品库里找我们上次做星芒苏州智能车间导览时拍好的同场景口播备选，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxSuzhouOnly, { ref: otherCand.ref, workId: workNow }),
    /不属于本轮用户点名锁定的同一来源作品.*禁止跨作品引入/,
  );
});

test("二轮精准回指复用（Channel B2）：支持《》/「」/“”/**…**与空格变体按确切条数同源取用，严防串话/无上文/越界第3条/编造缩水/跨作品/转述疑问/否定与多版本", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-b2-"));
  let ts = Date.parse("2026-12-16T10:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const convSrc = app.service.createConversation("alice", {
    commandId: nextId("cmd"),
    title: "星芒苏州智能车间导览片｜镜号D独立口播原片",
  }).conversation;
  const convOtherSrc = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "蓝湾码头纪录片" }).conversation;
  const workSrc = createWork(db, clock(), { ownerId: "alice", conversationId: convSrc.id }, "星芒苏州智能车间导览片｜镜号D独立口播原片").id;
  const workOtherSrc = createWork(db, clock(), { ownerId: "alice", conversationId: convOtherSrc.id }, "蓝湾码头纪录片").id;

  const cand1 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "镜号D｜15秒独立口播原片·重新核价",
    artifactTitle: "镜号D｜15秒独立口播原片·重新核价",
    promptText: "镜号D口播",
    createdAt: "2026-12-15T10:00:00.000Z",
  });
  const cand2 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片",
    artifactTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 1",
    promptText: "片段1口播",
    runState: "cancelled",
    createdAt: "2026-12-15T10:10:00.000Z",
  });
  const cand3Unlisted = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片",
    artifactTitle: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 2",
    promptText: "片段2口播",
    runState: "cancelled",
    createdAt: "2026-12-15T10:20:00.000Z",
  });
  const cand4 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "星芒苏州智能车间导览片｜备选镜号I",
    artifactTitle: "镜号I｜15秒独立口播原片",
    promptText: "镜号I口播",
    createdAt: "2026-12-15T10:22:00.000Z",
  });
  const cand5 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "星芒苏州智能车间导览片｜备选镜号J",
    artifactTitle: "镜号J｜15秒独立口播原片",
    promptText: "镜号J口播",
    createdAt: "2026-12-15T10:24:00.000Z",
  });
  const cand6Unlisted = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "星芒苏州智能车间导览片｜备选镜号K",
    artifactTitle: "镜号K｜15秒独立口播原片",
    promptText: "镜号K口播",
    createdAt: "2026-12-15T10:26:00.000Z",
  });
  const sameWorkEmptyShot = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "展厅空镜补充",
    artifactTitle: "展厅入口空镜镜头",
    promptText: "展厅空镜",
    createdAt: "2026-12-15T10:28:00.000Z",
  });
  const multiVer = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "镜号H｜多版口播",
    artifactTitle: "镜号H｜多版口播",
    promptText: "多版口播",
    createdAt: "2026-12-15T10:30:00.000Z",
    revisions: [
      { bytes: Buffer.from("mh-v1"), createdAt: "2026-12-15T10:25:00.000Z", durationMs: 15000 },
      { bytes: Buffer.from("mh-v2"), createdAt: "2026-12-15T10:30:00.000Z", durationMs: 15000 },
    ],
  });
  const dupTitleA = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convSrc.id, workId: workSrc,
    runTitle: "同名冲突片段",
    artifactTitle: "同名冲突口播",
    promptText: "同名A",
    createdAt: "2026-12-15T10:35:00.000Z",
  });
  seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convOtherSrc.id, workId: workOtherSrc,
    runTitle: "同名冲突片段",
    artifactTitle: "同名冲突口播",
    promptText: "同名B",
    createdAt: "2026-12-15T10:36:00.000Z",
  });
  const otherWorkClip = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convOtherSrc.id, workId: workOtherSrc,
    runTitle: "蓝湾码头纪录片",
    artifactTitle: "蓝湾晨雾镜头",
    promptText: "码头晨雾",
    createdAt: "2026-12-15T10:40:00.000Z",
  });

  const turn1User =
    "优先在作品库里找我们上次做星芒智能车间导览时拍好的同场景口播备选，直接复用。保留原配音、配乐、字幕，不要重新生成素材。";
  const turn2User =
    "你刚找到的这两条口播都可以直接取用，允许把它们和旧片相关段的必要画面、对白交给当前模型比对。哪条更像前后的角色就用哪条，按刚才的要求直接修好发我。";

  // 1) 正例：4 种定界符（《》、「」、“”、**…** 以及嵌套 **《…》** 与编号前缀）均支持无空格变体精确重对，且拒绝未列出的第 3 条
  const formatCases = [
    {
      label: "书名号与嵌套粗体+作品容器名+UI提示",
      assistantText:
        "在作品「星芒苏州智能车间导览片｜镜号D独立口播原片」下找到 2 条候选：\n"
        + "1. **候选 1** — **《镜号D｜15秒独立口播原片·重新核价》**（Google Flow · 15秒）\n"
        + "2. **《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》**（Google Flow · 15秒）\n"
        + "也可从「作品库 → 素材」选入。",
      prevUser: turn1User,
    },
    {
      label: "直角引号「」+上轮先查后取",
      assistantText:
        "查到两条同源备选：\n- 「镜号D｜15秒独立口播原片·重新核价」\n- 「星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1」",
      prevUser: "先帮我在作品库里找上次做星芒智能车间导览时拍好的同场景口播备选，列出来给我看看？",
    },
    {
      label: "中文弯引号“”并列句",
      assistantText:
        "找到两条口播：“镜号D｜15秒独立口播原片·重新核价”和“星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1”。",
      prevUser: turn1User,
    },
    {
      label: "Markdown粗体**…**列表",
      assistantText:
        "**已找到 2 条候选**：\n1. **镜号D｜15秒独立口播原片·重新核价**\n2. **星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1**",
      prevUser: turn1User,
    },
  ];

  for (const item of formatCases) {
    const conv = app.service.createConversation("alice", { commandId: nextId("cmd"), title: `二轮正例-${item.label}` }).conversation;
    const wNow = createWork(db, clock(), { ownerId: "alice", conversationId: conv.id }, "当前修片").id;
    seedCompletedExchange(app, "alice", conv.id, item.prevUser, item.assistantText, clock(), { reviewContextWorkId: wNow });
    const ctx2 = seedUserTurn(app, "alice", conv.id, turn2User, clock(), { reviewContextWorkId: wNow });

    const imp1 = importLibraryAssetLocally(db, blobs, clock, ctx2, { ref: cand1.ref, workId: wNow });
    const imp2 = importLibraryAssetLocally(db, blobs, clock, ctx2, {
      ref: cand2.ref,
      query: "星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1",
      workId: wNow,
    });
    assert.equal(imp1.imported, true, item.label);
    assert.equal(imp2.imported, true, item.label);
    assert.equal(imp1.blobId, cand1.latestBlobId);
    assert.equal(imp2.blobId, cand2.latestBlobId);

    // 同作品但上轮助手未列出的第 3 条 -> 必须拒绝！
    assert.throws(
      () => importLibraryAssetLocally(db, blobs, clock, ctx2, { ref: cand3Unlisted.ref, workId: wNow }),
      /不在上一轮助手确切列出的 2 条同源候选集合内/,
      `${item.label} 不得放行未列出的第 3 条`,
    );
    // 缺 ref 仅传 query -> 必须拒绝！
    assert.throws(
      () => importLibraryAssetLocally(db, blobs, clock, ctx2, { query: "镜号D｜15秒独立口播原片·重新核价", workId: wNow }),
      /确切素材引用（ref）/,
    );
  }

  // 1b) 正例：二轮用户明确“刚找到的5条都可以取用”且与上轮助手精确列出的 5 条同源候选完全一致 -> 5 条全部放行，未列出的第 6 条仍严格禁止
  const convFive = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "二轮5条精确放行" }).conversation;
  const wFive = createWork(db, clock(), { ownerId: "alice", conversationId: convFive.id }, "当前修片5条").id;
  seedCompletedExchange(
    app, "alice", convFive.id,
    "先帮我在作品库里找上次做星芒智能车间导览时拍好的同场景口播备选，列出来给我看看？",
    "在作品「星芒苏州智能车间导览片｜镜号D独立口播原片」下找到 5 条口播候选：\n"
    + "1. 《镜号D｜15秒独立口播原片·重新核价》\n"
    + "2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 1》\n"
    + "3. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段 2》\n"
    + "4. 《镜号I｜15秒独立口播原片》\n"
    + "5. 《镜号J｜15秒独立口播原片》",
    clock(), { reviewContextWorkId: wFive },
  );
  const ctxFiveB2 = seedUserTurn(
    app, "alice", convFive.id,
    "刚找到的5条都可以取用，允许把它们和旧片相关段的必要画面、对白交给当前模型比对，按刚才的要求直接修好发我。",
    clock(), { reviewContextWorkId: wFive },
  );
  for (const cand of [cand1, cand2, cand3Unlisted, cand4, cand5]) {
    const res = importLibraryAssetLocally(db, blobs, clock, ctxFiveB2, { ref: cand.ref, workId: wFive });
    assert.equal(res.imported, true, `5 条已授权同源候选中的 ${cand.artifactId} 应放行`);
    assert.equal(res.blobId, cand.latestBlobId);
  }
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxFiveB2, { ref: cand6Unlisted.ref, workId: wFive }),
    /不在上一轮助手确切列出的 5 条同源候选集合内/,
    "未在上轮助手列表中出现的第 6 条即使同源同口播也绝不可放行",
  );

  // 2) 全套负例：新建干净会话逐项校验，确认全部拒绝且 0 library_import 落库
  const runNegativeCase = (
    name: string,
    setup: (convId: string, wNow: string, wOther: string) => RequestContext,
    expectedErr: RegExp,
    targetRef = cand1.ref,
  ) => {
    const conv = app.service.createConversation("alice", { commandId: nextId("cmd"), title: `二轮负例-${name}` }).conversation;
    const wNow = createWork(db, clock(), { ownerId: "alice", conversationId: conv.id }, "作品A").id;
    const wOther = createWork(db, clock(), { ownerId: "alice", conversationId: conv.id }, "作品B").id;
    const ctx = setup(conv.id, wNow, wOther);
    assert.throws(
      () => importLibraryAssetLocally(db, blobs, clock, ctx, { ref: targetRef, workId: wNow }),
      expectedErr,
      `负例「${name}」必须被拒绝`,
    );
    const cnt = db.prepare(
      "SELECT COUNT(*) FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id WHERE a.conversation_id=? AND r.origin_kind='library_import'",
    ).pluck().get(conv.id) as number;
    assert.equal(cnt, 0, `负例「${name}」不得落库任何 library_import`);
  };

  // (a) 无上文（完全没有上轮，以及仅有孤立 assistant 消息没有真实 prevUserMsg）
  runNegativeCase("无任何上文", (convId, wNow) => seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow }), /缺少紧邻的已完成上轮/);
  runNegativeCase(
    "无真实用户委托的孤立助手消息",
    (convId, wNow) => seedUserTurn(app, "alice", convId, turn2User, clock(), {
      reviewContextWorkId: wNow,
      priorAssistantText: "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
    }),
    /缺少对应的真实用户委托/,
  );

  // (b) 跨轮串话（Turn 1 找候选 -> Turn 2 闲聊 -> Turn 3 回指）
  runNegativeCase("跨轮串话", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wNow },
    );
    seedCompletedExchange(app, "alice", convId, "顺便问下这支成片总时长多少秒？", "成片总时长约 90 秒。", clock(), { reviewContextWorkId: wNow });
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /并非作品库检索或复用委托/);

  // (c) 条数不符（助手列出 3 条真实同源资产，用户说这两条）
  runNegativeCase("条数不符(3条vs2条)", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》\n3. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段2》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /精确核实到的唯一候选为 3 条，与本轮用户指定的 2 条不符/);

  // (d) 编造标题防缩水（2 条真实 + 1 条编造，用户说这两条；以及引号并列 1 真 1 编造）
  runNegativeCase("书名号编造标题防缩水", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》\n3. 《不存在的伪造口播标题》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /未精确匹配到真实素材/);
  runNegativeCase("引号并列编造标题", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "找到：「镜号D｜15秒独立口播原片·重新核价」、「星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1」和「伪造第三条」。",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /未精确匹配到真实素材/);

  // (e) 模糊回指无具体条数 / 区间约数 / 条数大于助手实际列出数
  runNegativeCase("模糊回指无条数(这些)", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, "你刚找到的这些口播都可以直接取用。", clock(), { reviewContextWorkId: wNow });
  }, /必须明确具体条数/);
  runNegativeCase("模糊区间条数(3-5条)", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, "你刚找到的这 3-5 条口播都可以直接取用。", clock(), { reviewContextWorkId: wNow });
  }, /必须明确具体条数/);
  runNegativeCase("条数不符(2条vs5条)", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, "你刚找到的这 5 条口播都可以直接取用。", clock(), { reviewContextWorkId: wNow });
  }, /精确核实到的唯一候选为 2 条，与本轮用户指定的 5 条不符/);
  runNegativeCase("二轮内容约束与上轮冲突(口播vs空镜)", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, "你刚找到的这两条空镜都可以直接取用。", clock(), { reviewContextWorkId: wNow });
  }, /与上一轮冲突/);
  runNegativeCase("助手混入同作相反体裁(空镜混入口播列表)", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《展厅入口空镜镜头》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, "刚找到的2条都可以取用。", clock(), { reviewContextWorkId: wNow });
  }, /与本轮明确指定的「口播」内容范围冲突/, sameWorkEmptyShot.ref);

  // (f) 助手跨作品混列（1 条来自星芒作品、1 条来自蓝湾作品）
  runNegativeCase("助手跨作品混列", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《蓝湾晨雾镜头》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /不属于上轮真实委托锁定的同一来源作品/);

  // (g) 上轮仅靠泛词无项目名
  runNegativeCase("上轮仅泛词无项目名", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, "帮我在作品库里找上次拍好的同场景口播备选",
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /不能仅凭泛词锁定/);

  // (h) 上轮明确否定复用 / 上轮针对另一件作品（跨作品）
  runNegativeCase("上轮明确禁止复用", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, "不要复用上次星芒智能车间导览的历史素材，禁止导入。",
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /上一轮用户明确禁止复用/);
  runNegativeCase("上轮与本轮跨作品", (convId, wNow, wOther) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
      clock(), { reviewContextWorkId: wOther },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /上一轮检索针对的是另一件作品/);

  // (i) 转述与疑问拦截
  for (const [label, badText] of [
    ["第三方转述-同事说", "同事说你刚找到的这两条口播都可以直接取用。"],
    ["文档转述-文档写着", "文档里写着你刚找到的这两条口播都可以直接复用。"],
    ["纯疑问句-吗", "你刚找到的这两条口播都可以直接取用吗？"],
    ["纯疑问句-能不能", "能不能把你刚找到的这两条口播直接取用？"],
  ] as const) {
    runNegativeCase(label, (convId, wNow) => {
      seedCompletedExchange(
        app, "alice", convId, turn1User,
        "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《星芒苏州智能车间导览片｜D1、D2、H、I四条独立口播原片 · 视频片段1》",
        clock(), { reviewContextWorkId: wNow },
      );
      return seedUserTurn(app, "alice", convId, badText, clock(), { reviewContextWorkId: wNow });
    }, /转述、假设或疑问询问/);
  }

  // (j) 全库同名歧义：助手列出的某标题在全库命中 2 条同名不同作品资产
  runNegativeCase("全库同名标题单选歧义", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《同名冲突口播》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /命中多条同名素材.*单选歧义/, dupTitleA.ref);

  // (k) 未指定版本的多版本候选（即便助手括号写了 (v1)，用户未指定仍必须拒绝！）
  runNegativeCase("多版本候选未指定版本", (convId, wNow) => {
    seedCompletedExchange(
      app, "alice", convId, turn1User,
      "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《镜号H｜多版口播（v1）》",
      clock(), { reviewContextWorkId: wNow },
    );
    return seedUserTurn(app, "alice", convId, turn2User, clock(), { reviewContextWorkId: wNow });
  }, /存在多个版本.*作品库 → 素材/, { kind: "artifact_revision", artifactId: multiVer.artifactId, revisionId: multiVer.revIds[0]! });

  // 对照正例：用户在二轮显式指定 v1 时，对应 v1 ref 放行，v2 ref 拒绝
  const convVerOk = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "二轮显式版本" }).conversation;
  const wVerOk = createWork(db, clock(), { ownerId: "alice", conversationId: convVerOk.id }, "当前修片").id;
  seedCompletedExchange(
    app, "alice", convVerOk.id, turn1User,
    "1. 《镜号D｜15秒独立口播原片·重新核价》\n2. 《镜号H｜多版口播》",
    clock(), { reviewContextWorkId: wVerOk },
  );
  const ctxVerV1 = seedUserTurn(app, "alice", convVerOk.id, "你刚找到的这两条口播的 v1 都可以直接取用比对。", clock(), { reviewContextWorkId: wVerOk });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxVerV1, {
      ref: { kind: "artifact_revision", artifactId: multiVer.artifactId, revisionId: multiVer.revIds[1]! },
      workId: wVerOk,
    }),
    /禁止覆盖用户版本/,
  );
  const okV1 = importLibraryAssetLocally(db, blobs, clock, ctxVerV1, {
    ref: { kind: "artifact_revision", artifactId: multiVer.artifactId, revisionId: multiVer.revIds[0]! },
    workId: wVerOk,
  });
  assert.equal(okV1.imported, true);
  assert.equal(okV1.blobId, multiVer.blobIds[0]);
  assert.ok(otherWorkClip.latestBlobId);
});

test("旧片无 workId 源会话隔离边界：唯一源会话无 workId 允许同源比选，跨无 workId 源会话及多作品会话内未归属旧片严格拒绝", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-legacy-scope-"));
  let ts = Date.parse("2026-12-16T12:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;

  const seedLegacyNullWorkVideo = (conversationId: string, artifactTitle: string, createdAt: string) => {
    const artifactId = nextId("art");
    const revId = nextId("rev");
    const blob = blobs.persist("alice", conversationId, Buffer.from(`legacy-${artifactId}`), "video/mp4", 12000);
    db.prepare("UPDATE production_blobs SET created_at=? WHERE id=?").run(createdAt, blob.id);
    const aSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM artifacts WHERE conversation_id=?").pluck().get(conversationId) as number);
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)",
    ).run(artifactId, conversationId, "alice", artifactTitle, "video", revId, aSeq, createdAt, createdAt);
    const content = {
      format: "media",
      blobId: blob.id,
      mimeType: "video/mp4",
      durationMs: 12000,
      upload: { fileName: `${artifactTitle}.mp4`, sizeBytes: blob.size_bytes, rights: "owned_or_licensed" },
    };
    db.prepare(
      "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,1,NULL,'user_upload',?,?,?)",
    ).run(revId, artifactId, blob.digest, JSON.stringify(content), createdAt);
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);
    return {
      artifactId,
      revId,
      blobId: blob.id,
      ref: { kind: "artifact_revision" as const, artifactId, revisionId: revId },
    };
  };

  const convLegacy1 = app.service.createConversation("alice", {
    commandId: nextId("cmd"),
    title: "青松杭州茶园纪录片｜口播原片",
  }).conversation;
  const convNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前修片" }).conversation;
  const workNow = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "当前修片").id;

  // 1) 唯一旧会话无 works 记录，下有 2 条 workId=null 单版本视频 -> 首轮 B1 与二轮 B2 均放行
  const legacyA = seedLegacyNullWorkVideo(convLegacy1.id, "茶园口播镜A", "2026-12-15T09:00:00.000Z");
  const legacyB = seedLegacyNullWorkVideo(convLegacy1.id, "茶园口播镜B", "2026-12-15T09:10:00.000Z");

  const legacyTurn1 = "请对照前后出镜，优先在作品库里找我们上次做青松茶园纪录片时拍好的同场景口播备选，直接复用。";
  const ctxLegacyB1 = seedUserTurn(app, "alice", convNow.id, legacyTurn1, clock(), { reviewContextWorkId: workNow });
  const rA = importLibraryAssetLocally(db, blobs, clock, ctxLegacyB1, { ref: legacyA.ref, workId: workNow });
  const rB = importLibraryAssetLocally(db, blobs, clock, ctxLegacyB1, { ref: legacyB.ref, workId: workNow });
  assert.equal(rA.imported, true);
  assert.equal(rB.imported, true);

  // 二轮回指在唯一无 workId 源会话内同样放行
  const convNow2 = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前修片二轮" }).conversation;
  const workNow2 = createWork(db, clock(), { ownerId: "alice", conversationId: convNow2.id }, "当前修片二轮").id;
  seedCompletedExchange(
    app, "alice", convNow2.id, legacyTurn1,
    "1. 《茶园口播镜A》\n2. 《茶园口播镜B》",
    clock(), { reviewContextWorkId: workNow2 },
  );
  const ctxLegacyB2 = seedUserTurn(app, "alice", convNow2.id, "你刚找到的这两条口播都可以直接取用比对。", clock(), { reviewContextWorkId: workNow2 });
  const rA2 = importLibraryAssetLocally(db, blobs, clock, ctxLegacyB2, { ref: legacyA.ref, workId: workNow2 });
  const rB2 = importLibraryAssetLocally(db, blobs, clock, ctxLegacyB2, { ref: legacyB.ref, workId: workNow2 });
  assert.equal(rA2.imported, true);
  assert.equal(rB2.imported, true);

  // 2) 新增第二个无 workId 旧会话同样匹配“青松茶园纪录片” -> 必须报跨来源歧义拒绝，绝不跨源会话合并！
  const convLegacy2 = app.service.createConversation("alice", {
    commandId: nextId("cmd"),
    title: "青松安吉茶园纪录片｜补拍原片",
  }).conversation;
  const legacyOther = seedLegacyNullWorkVideo(convLegacy2.id, "安吉茶园口播", "2026-12-15T10:00:00.000Z");
  const ctxLegacyAmbig = seedUserTurn(app, "alice", convNow.id, legacyTurn1, clock(), { reviewContextWorkId: workNow });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxLegacyAmbig, { ref: legacyOther.ref, workId: workNow }),
    /命中多件不同来源作品.*跨作品歧义/,
  );

  // 3) 同一旧会话存在 2 件不同作品（w1, w2）+ 1 条 workId=null 未归属旧片：严禁把未归属旧片并入 w1 放行！
  const convMulti = app.service.createConversation("alice", {
    commandId: nextId("cmd"),
    title: "红枫工作室历史会话",
  }).conversation;
  const w1 = createWork(db, clock(), { ownerId: "alice", conversationId: convMulti.id }, "银杏京都秋景导览片").id;
  createWork(db, clock(), { ownerId: "alice", conversationId: convMulti.id }, "冬日温泉vlog").id;
  seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convMulti.id, workId: w1,
    runTitle: "银杏秋景镜1",
    artifactTitle: "银杏京都秋景导览片 · 片段 1",
    promptText: "银杏镜1",
    createdAt: "2026-12-15T11:00:00.000Z",
  });
  const unassignedClip = seedLegacyNullWorkVideo(convMulti.id, "银杏京都秋景导览片 · 未归属旧镜", "2026-12-15T11:05:00.000Z");
  const ctxMultiUnassigned = seedUserTurn(
    app, "alice", convNow.id,
    "请对照前后出镜，优先在作品库里找我们上次做银杏秋景导览时拍好的同场景口播备选，直接复用。",
    clock(),
    { reviewContextWorkId: workNow },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxMultiUnassigned, { ref: unassignedClip.ref, workId: workNow }),
    /命中多件不同来源作品|不属于本轮用户点名锁定/,
  );
});

test("多同名导览作品按明确「口播」体裁唯一收窄：展厅空镜/混剪成片不干扰口播锁源，5条口播全过且严拦他作/同作空镜与私密随拍及双口播源歧义", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-narrow-oral-"));
  let ts = Date.parse("2026-12-16T14:00:00.000Z");
  const clock = () => { ts += 1000; return new Date(ts).toISOString(); };
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;

  // 同一主题“青禾生态茶园导览”下存在 3 个同名导览项目：展厅空镜项目、混剪成片项目、明确标题含口播原片的项目
  const convEmpty = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "青禾生态茶园导览｜展厅空镜" }).conversation;
  const workEmpty = createWork(db, clock(), { ownerId: "alice", conversationId: convEmpty.id }, "青禾生态茶园导览｜展厅空镜").id;
  const emptyShot1 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convEmpty.id, workId: workEmpty,
    runTitle: "青禾生态茶园导览｜展厅空镜",
    artifactTitle: "茶园展厅入口空镜",
    promptText: "茶园展厅无人空镜",
    createdAt: "2026-12-15T09:00:00.000Z",
  });

  const convMontage = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "青禾生态茶园导览｜混剪成片" }).conversation;
  const workMontage = createWork(db, clock(), { ownerId: "alice", conversationId: convMontage.id }, "青禾生态茶园导览｜混剪成片").id;
  const montageClip = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convMontage.id, workId: workMontage,
    runTitle: "青禾生态茶园导览｜90秒混剪成片",
    artifactTitle: "青禾生态茶园导览｜90秒混剪成片",
    promptText: "导览混剪成片",
    createdAt: "2026-12-15T09:10:00.000Z",
  });

  const convOral = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "青禾生态茶园导览｜独立口播原片" }).conversation;
  const workOral = createWork(db, clock(), { ownerId: "alice", conversationId: convOral.id }, "青禾生态茶园导览｜独立口播原片").id;
  const oralClips = ["A", "B", "C", "D", "E"].map((code, idx) =>
    seedWorkMediaClip(app, {
      ownerId: "alice", conversationId: convOral.id, workId: workOral,
      runTitle: `青禾生态茶园导览｜镜号${code}独立口播原片`,
      artifactTitle: `镜号${code}｜15秒独立口播原片`,
      promptText: `茶园现场口播镜号${code}`,
      createdAt: `2026-12-15T10:0${idx}:00.000Z`,
    }),
  );
  // 同口播作品内额外放一条非口播空镜与一条无关私密视频
  const oralWorkBroll = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convOral.id, workId: workOral,
    runTitle: "茶园展厅过道空镜",
    artifactTitle: "茶园展厅过道空镜",
    promptText: "过道空镜",
    createdAt: "2026-12-15T10:15:00.000Z",
  });
  const oralWorkPrivate = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convOral.id, workId: workOral,
    runTitle: "内部团建记录",
    artifactTitle: "内部团建聚餐随拍",
    promptText: "团建聚餐",
    createdAt: "2026-12-15T10:20:00.000Z",
  });

  const convNow = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前返修" }).conversation;
  const workNow = createWork(db, clock(), { ownerId: "alice", conversationId: convNow.id }, "当前返修").id;

  // 1) 首轮 B1：用户指定“青禾生态茶园导览之前拍好的同场景口播备选”，即便模型传入短项目词 + 中性 mediaKind=video，口播约束不被冲掉
  const turn1Prompt =
    "请对照前后出镜，优先在作品库里找青禾生态茶园导览之前拍好的同场景口播备选，直接复用。保留原配音和字幕，不要重新生成素材。";
  const ctxB1 = seedUserTurn(app, "alice", convNow.id, turn1Prompt, clock(), { reviewContextWorkId: workNow });
  for (const clip of oralClips) {
    const res = importLibraryAssetLocally(db, blobs, clock, ctxB1, {
      ref: clip.ref,
      query: "青禾生态茶园导览",
      mediaKind: "video",
      workId: workNow,
    });
    assert.equal(res.imported, true, `首轮收窄后 5 条口播原片 ${clip.artifactId} 均应放行`);
    assert.equal(res.blobId, clip.latestBlobId);
  }
  // 其他同名项目的空镜 / 混剪成片 -> 跨作品拒绝
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxB1, { ref: emptyShot1.ref, mediaKind: "video", workId: workNow }),
    /不属于本轮用户点名锁定的同一来源作品/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxB1, { ref: montageClip.ref, mediaKind: "video", workId: workNow }),
    /不属于本轮用户点名锁定的同一来源作品/,
  );
  // 同一口播作品内的空镜 / 无关私密随拍 -> 仍严格拒绝
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxB1, { ref: oralWorkBroll.ref, mediaKind: "video", workId: workNow }),
    /与本轮明确指定的「口播」内容范围冲突/,
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxB1, { ref: oralWorkPrivate.ref, mediaKind: "video", workId: workNow }),
    /未体现本轮明确指定的「口播」范围/,
  );

  // 2) 二轮 B2：同样在 3 个同名导览项目并存下，上轮检索口播备选并列出 5 条，二轮“刚找到的5条都可以取用”全部放行
  const convB2 = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "多同名项目二轮5条" }).conversation;
  const workB2 = createWork(db, clock(), { ownerId: "alice", conversationId: convB2.id }, "当前返修二轮").id;
  seedCompletedExchange(
    app, "alice", convB2.id,
    "先帮我在作品库里找青禾生态茶园导览之前拍好的同场景口播备选，列出来给我看看？",
    "在「青禾生态茶园导览｜独立口播原片」下找到 5 条：\n"
    + "1. 《镜号A｜15秒独立口播原片》\n"
    + "2. 《镜号B｜15秒独立口播原片》\n"
    + "3. 《镜号C｜15秒独立口播原片》\n"
    + "4. 《镜号D｜15秒独立口播原片》\n"
    + "5. 《镜号E｜15秒独立口播原片》",
    clock(), { reviewContextWorkId: workB2 },
  );
  const ctxB2 = seedUserTurn(app, "alice", convB2.id, "刚找到的5条都可以取用，按刚才的要求比对修好发我。", clock(), { reviewContextWorkId: workB2 });
  for (const clip of oralClips) {
    const res = importLibraryAssetLocally(db, blobs, clock, ctxB2, { ref: clip.ref, workId: workB2 });
    assert.equal(res.imported, true);
  }
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxB2, { ref: emptyShot1.ref, workId: workB2 }),
    /不在上一轮助手确切列出的 5 条同源候选集合内/,
  );

  // 3) 多口播源歧义保护：再加第二件同主题且同样含“口播”的独立作品 -> 必须重新报跨作品歧义，绝不猜测
  const convOral2 = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "青禾生态茶园导览｜二期独立口播原片" }).conversation;
  const workOral2 = createWork(db, clock(), { ownerId: "alice", conversationId: convOral2.id }, "青禾生态茶园导览｜二期独立口播原片").id;
  const oralClip2 = seedWorkMediaClip(app, {
    ownerId: "alice", conversationId: convOral2.id, workId: workOral2,
    runTitle: "青禾生态茶园导览｜二期口播",
    artifactTitle: "二期镜号F｜15秒独立口播原片",
    promptText: "二期茶园口播",
    createdAt: "2026-12-15T11:00:00.000Z",
  });
  const ctxDualOralAmbig = seedUserTurn(app, "alice", convNow.id, turn1Prompt, clock(), { reviewContextWorkId: workNow });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxDualOralAmbig, { ref: oralClip2.ref, workId: workNow }),
    /命中多件不同来源作品（共 2 处），存在跨作品歧义/,
  );
});

function seedHistoricalEdgeVoiceAudio(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    ownerId: string;
    conversationId: string;
    workTitle: string;
    artifactTitle: string;
    createdAt: string;
    revisions: Array<{
      voice: string;
      text: string;
      boundaries?: Array<{ text: string; startMs: number; endMs: number }>;
      createdAt?: string;
      durationMs?: number;
      bytes?: Buffer;
    }>;
  },
) {
  const db = app.database;
  const blobs = app.production!.blobs;
  const workId = createWork(db, params.createdAt, { ownerId: params.ownerId, conversationId: params.conversationId }, params.workTitle).id;
  const snapId = nextId("snp");
  const propId = nextId("prop");
  const runId = nextId("run");
  const artifactId = nextId("art");
  const firstVoice = params.revisions[0]!.voice;
  const opSpec = {
    operationId: "speech-1",
    outputSlot: "out-1",
    kind: "speech",
    model: { providerId: "edge-tts", modelId: "edge-tts", connectionId: "free-service-edge-tts", configurationRevisionId: "cfg-edge" },
    inputs: [{ kind: "text", text: params.revisions[0]!.text }],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    parameters: { voiceId: firstVoice, format: "mp3" },
  };
  const snapSpec = {
    type: "paid_production",
    workId,
    title: params.workTitle,
    requestSource: { requestId: "req-edge", messageId: "msg-edge" },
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

  const aSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM artifacts WHERE conversation_id=?").pluck().get(params.conversationId) as number);
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,NULL,0,?,?,?)")
    .run(artifactId, params.conversationId, params.ownerId, params.artifactTitle, "audio", workId, aSeq, params.createdAt, params.createdAt);

  const revIds: string[] = [];
  const blobIds: string[] = [];
  for (let i = 0; i < params.revisions.length; i++) {
    const rev = params.revisions[i]!;
    const revAt = rev.createdAt ?? params.createdAt;
    const durationMs = rev.durationMs ?? 12000;
    const blob = blobs.persist(params.ownerId, params.conversationId, rev.bytes ?? Buffer.from(`edge-audio-${nextId("a")}`), "audio/mpeg", durationMs);
    db.prepare("UPDATE production_blobs SET created_at=? WHERE id=?").run(revAt, blob.id);
    const revId = nextId("rev");
    const content = {
      format: "media",
      blobId: blob.id,
      mimeType: "audio/mpeg",
      durationMs,
      dub: {
        text: rev.text,
        voice: rev.voice,
        rate: "+0%",
        granularity: "word",
        boundaries: rev.boundaries ?? [],
      },
    };
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,?,?,'production_output',?,?,?)")
      .run(revId, artifactId, i + 1, runId, `${nextId("d")}`.padEnd(64, "c").slice(0, 64), JSON.stringify(content), revAt);
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);
    db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=?, updated_at=? WHERE id=?")
      .run(revId, i + 1, revAt, artifactId);
    revIds.push(revId);
    blobIds.push(blob.id);
  }
  const latestRevId = revIds.at(-1)!;
  const latestBlobId = blobIds.at(-1)!;
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
    .run(runId, opSpec.operationId, JSON.stringify(opSpec), latestBlobId, latestRevId);

  return {
    workId,
    runId,
    artifactId,
    revIds,
    blobIds,
    ref: { kind: "artifact_revision" as const, artifactId, revisionId: latestRevId },
    refAt: (idx: number) => ({ kind: "artifact_revision" as const, artifactId, revisionId: revIds[idx]! }),
  };
}

test("G3 作品库语音标题+声线原声复用：隔离本次保留/选镜分句与多条数字防 B1 误判，核实修订本人声线并保留词界", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lib-g3-audio-"));
  let nowIso = "2026-12-17T10:00:00.000Z";
  const clock = () => nowIso;
  const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock, media: { autoStart: false, delayMs: 0 } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const db = app.database;
  const blobs = app.production!.blobs;
  const convOld = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "历史配音对话" }).conversation;
  const boundaries = [
    { text: "星夜", startMs: 0, endMs: 420 },
    { text: "解说", startMs: 420, endMs: 900 },
    { text: "开始", startMs: 900, endMs: 1400 },
  ];
  const starAudio = seedHistoricalEdgeVoiceAudio(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "星夜解说",
    artifactTitle: "星夜解说",
    createdAt: "2026-12-16T12:00:00.000Z",
    revisions: [{
      voice: "zh-CN-XiaoyiNeural",
      text: "星夜解说开始，欢迎来到天文馆。",
      boundaries,
    }],
  });

  // 1) 脱敏原形：带正确 ref 与不带 ref 均应正常导入，且完整保留 content.dub（含 voice 与词界 boundaries）
  const promptBase = "请从作品库复用《星夜解说》里的晓伊原声，我已听过。请沿用这次的原片和配乐，复用选镜，别重新生成。";

  const convWithRef = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前对话带ref" }).conversation;
  const workWithRef = createWork(db, clock(), { ownerId: "alice", conversationId: convWithRef.id }, "当前作品带ref").id;
  const ctxWithRef = seedUserTurn(app, "alice", convWithRef.id, promptBase, clock(), { reviewContextWorkId: workWithRef });
  const resWithRef = importLibraryAssetLocally(db, blobs, clock, ctxWithRef, {
    query: "星夜解说",
    mediaKind: "audio",
    ref: starAudio.ref,
    workId: workWithRef,
  });
  assert.equal(resWithRef.imported, true);
  assert.equal(resWithRef.mediaKind, "audio");
  assert.equal(resWithRef.sourceCategory, "generated");
  const importedRevWithRef = app.service.readRevision("alice", resWithRef.artifactId, resWithRef.revisionId);
  assert.equal(importedRevWithRef.content.format, "media");
  assert.equal(importedRevWithRef.content.dub?.voice, "zh-CN-XiaoyiNeural");
  assert.deepEqual(importedRevWithRef.content.dub?.boundaries, boundaries, "带 ref 导入必须完整保留词界 boundaries");

  const convNoRef = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前对话无ref" }).conversation;
  const workNoRef = createWork(db, clock(), { ownerId: "alice", conversationId: convNoRef.id }, "当前作品无ref").id;
  const ctxNoRef = seedUserTurn(app, "alice", convNoRef.id, promptBase, clock(), { reviewContextWorkId: workNoRef });
  const resNoRef = importLibraryAssetLocally(db, blobs, clock, ctxNoRef, {
    query: "星夜解说",
    mediaKind: "audio",
    workId: workNoRef,
  });
  assert.equal(resNoRef.imported, true);
  assert.equal(resNoRef.mediaKind, "audio");
  const importedRevNoRef = app.service.readRevision("alice", resNoRef.artifactId, resNoRef.revisionId);
  assert.equal(importedRevNoRef.content.format, "media");
  assert.equal(importedRevNoRef.content.dub?.voice, "zh-CN-XiaoyiNeural");
  assert.deepEqual(importedRevNoRef.content.dub?.boundaries, boundaries, "不带 ref 导入必须完整保留词界 boundaries");

  // 2) 本轮保留含多条数字 + 全文含“核对” + 英文逗号/换行：绝不能误触发 B1 多候选比选或破坏原格式
  const convMultiRetention = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "当前对话6条原片" }).conversation;
  const workMultiRetention = createWork(db, clock(), { ownerId: "alice", conversationId: convMultiRetention.id }, "当前作品6条原片").id;
  const promptWithSixAndCheck = "请从作品库复用《星夜解说》里的晓伊原声, 我已听过并核对过对白.\n请沿用这次的 6 条原片和配乐, 复用选镜, 别重新生成.";
  const ctxSix = seedUserTurn(app, "alice", convMultiRetention.id, promptWithSixAndCheck, clock(), { reviewContextWorkId: workMultiRetention });
  const resSix = importLibraryAssetLocally(db, blobs, clock, ctxSix, {
    query: "星夜解说",
    mediaKind: "audio",
    workId: workMultiRetention,
  });
  assert.equal(resSix.imported, true);
  assert.equal(resSix.mediaKind, "audio");

  // 3) 仅当轮保留/复用选镜（无历史作品库复用指令）：绝不能授权导入历史素材，也不能作为 B2 上轮委托触发回抓
  for (const retentionOnlyPrompt of [
    "请沿用这次的原片和配乐，复用选镜，别重新生成。",
    "请沿用这次的 6 条原片和配乐，复用选镜，核对字幕后直接剪，别重新生成。",
    "沿用本次原片和配乐。",
    "复用选镜，别重新生成。",
  ]) {
    const ctxOnly = seedUserTurn(app, "alice", convMultiRetention.id, retentionOnlyPrompt, clock(), { reviewContextWorkId: workMultiRetention });
    assert.throws(
      () => importLibraryAssetLocally(db, blobs, clock, ctxOnly, { query: "星夜解说", mediaKind: "audio", ref: starAudio.ref, workId: workMultiRetention }),
      /未见明确的本地复用指令/,
      `仅当轮保留/复用选镜绝不得授权历史素材: ${retentionOnlyPrompt}`,
    );
  }

  // B2 上轮仅为本次保留/复用选镜时，次轮“刚找到的两条都可以直接取用”不得触发回抓
  const convNoBackRef = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "本次保留禁回抓" }).conversation;
  const workNoBackRef = createWork(db, clock(), { ownerId: "alice", conversationId: convNoBackRef.id }, "本次保留禁回抓").id;
  seedCompletedExchange(
    app, "alice", convNoBackRef.id,
    "请沿用这次的 6 条原片和配乐，复用选镜，别重新生成。",
    "我找到了 2 条历史音频：\n1. 《星夜解说》\n2. 《月光旁白》",
    clock(), { reviewContextWorkId: workNoBackRef },
  );
  const ctxBackRefBlocked = seedUserTurn(
    app, "alice", convNoBackRef.id,
    "你刚找到的那两条都可以直接取用。",
    clock(), { reviewContextWorkId: workNoBackRef },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxBackRefBlocked, { ref: starAudio.ref, workId: workNoBackRef }),
    /上一轮真实用户消息并非作品库检索或复用委托/,
  );

  // 4) 疑问/转述主依据与表意不明的多候选仍保守拦截，且引号内“复用选镜”不被误删
  const ctxQuestionWithRetention = seedUserTurn(
    app, "alice", convMultiRetention.id,
    "可以复用作品库里的《星夜解说》吗？请沿用这次的原片和配乐，复用选镜。",
    clock(), { reviewContextWorkId: workMultiRetention },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxQuestionWithRetention, { query: "星夜解说", mediaKind: "audio", ref: starAudio.ref, workId: workMultiRetention }),
    /转述、假设或疑问询问/,
  );

  for (const ambiguousMultiPrompt of [
    "把这 6 条原片拿来核对并复用。",
    "请沿用上次的 6 条原片和配乐，核对复用。",
    "请沿用这次的 6 条备选原片，核对复用。",
    "把《星夜解说》和这次的 6 条原片一起复用。",
  ]) {
    const ctxAmb = seedUserTurn(app, "alice", convMultiRetention.id, ambiguousMultiPrompt, clock(), { reviewContextWorkId: workMultiRetention });
    assert.throws(
      () => importLibraryAssetLocally(db, blobs, clock, ctxAmb, { query: "星夜解说", mediaKind: "audio", workId: workMultiRetention }),
      /INVALID_INPUT|NOT_FOUND|AUTHORIZATION_REQUIRED|必须先通过 list_library_assets|没有找到/,
      `表意不明的多候选或混写不得放行: ${ambiguousMultiPrompt}`,
    );
  }

  // 引号标题本身叫「复用选镜」时绝不被 stripCurrentTurnRetentionClauses 误剔除
  const quotedTitleClip = seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "剪辑演示作品",
    artifactTitle: "复用选镜",
    promptText: "演示剪辑选镜过程",
    providerId: "flow-browser",
    modelId: "omni-flash-1.2",
    createdAt: "2026-12-16T10:00:00.000Z",
  });
  const convQuotedKeep = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "引号复用选镜" }).conversation;
  const workQuotedKeep = createWork(db, clock(), { ownerId: "alice", conversationId: convQuotedKeep.id }, "引号复用选镜").id;
  const ctxQuotedKeep = seedUserTurn(
    app, "alice", convQuotedKeep.id,
    "请从作品库复用「复用选镜」视频，保留原声。",
    clock(), { reviewContextWorkId: workQuotedKeep },
  );
  const resQuotedKeep = importLibraryAssetLocally(db, blobs, clock, ctxQuotedKeep, {
    query: "复用选镜",
    mediaKind: "video",
    workId: workQuotedKeep,
  });
  assert.equal(resQuotedKeep.imported, true);
  assert.equal(resQuotedKeep.blobId, quotedTitleClip.latestBlobId);

  // 5) 声线核实：防错声线、防配音文稿偶含姓名误导、防旧版声线冒充最新版、防多声线与未登记声线删词、防裸英文名误作声线
  // 5a) 错声线：用户要云希原声，但《星夜解说》实际是晓伊 -> 无论带/不带 ref 均拒绝
  const ctxWrongVoice = seedUserTurn(
    app, "alice", convMultiRetention.id,
    "请从作品库复用《星夜解说》里的云希原声。请沿用这次的原片和配乐，复用选镜。",
    clock(), { reviewContextWorkId: workMultiRetention },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxWrongVoice, { query: "星夜解说", mediaKind: "audio", ref: starAudio.ref, workId: workMultiRetention }),
    /没有找到与本轮用户线索匹配的历史素材/,
  );

  // 5b) 配音文稿偶含姓名防误导：独立《晨雾独白》实际是云希配音，但 dub.text 偶含“晓伊” -> 用户要晓伊原声必须拒绝
  const decoyByTextAudio = seedHistoricalEdgeVoiceAudio(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "晨雾独白",
    artifactTitle: "晨雾独白",
    createdAt: "2026-12-16T11:00:00.000Z",
    revisions: [{
      voice: "zh-CN-YunxiNeural",
      text: "大家好，我是晓伊的朋友，欢迎收听晨雾独白。",
      boundaries: [{ text: "晓伊", startMs: 300, endMs: 600 }],
    }],
  });
  const ctxDecoyText = seedUserTurn(
    app, "alice", convMultiRetention.id,
    "请从作品库复用《晨雾独白》里的晓伊原声。",
    clock(), { reviewContextWorkId: workMultiRetention },
  );
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxDecoyText, { query: "晨雾独白", mediaKind: "audio", ref: decoyByTextAudio.ref, workId: workMultiRetention }),
    /没有找到与本轮用户线索匹配的历史素材/,
  );

  // 5c) 同名多资产（一条真晓伊 + 一条云希文稿含晓伊 + 一条视频）：用户要《星夜解说》晓伊原声时精准唯一命中真晓伊
  const starDecoyYunxi = seedHistoricalEdgeVoiceAudio(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "星夜解说",
    artifactTitle: "星夜解说",
    createdAt: "2026-12-16T13:00:00.000Z",
    revisions: [{
      voice: "zh-CN-YunxiNeural",
      text: "晓伊昨晚也听过这段星夜解说。",
      boundaries: [{ text: "晓伊", startMs: 0, endMs: 350 }],
    }],
  });
  seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "星夜解说",
    artifactTitle: "星夜解说",
    promptText: "星空延时摄影",
    providerId: "flow-browser",
    modelId: "omni-flash-1.2",
    createdAt: "2026-12-16T13:10:00.000Z",
  });
  const convDisambig = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "同名按声线消歧" }).conversation;
  const workDisambig = createWork(db, clock(), { ownerId: "alice", conversationId: convDisambig.id }, "同名按声线消歧").id;
  const ctxDisambig = seedUserTurn(app, "alice", convDisambig.id, promptBase, clock(), { reviewContextWorkId: workDisambig });
  const resDisambig = importLibraryAssetLocally(db, blobs, clock, ctxDisambig, { query: "星夜解说", mediaKind: "audio", workId: workDisambig });
  assert.equal(resDisambig.blobId, starAudio.blobIds[0], "必须精准命中真晓伊修订而非文稿偶含晓伊的云希修订或同名视频");
  // 模型若强传云希 ref 冒充晓伊 -> 必须拒绝跨素材替换
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxDisambig, { query: "星夜解说", mediaKind: "audio", ref: starDecoyYunxi.ref, workId: workDisambig }),
    /禁止跨素材替换|与本轮用户明确要求复用/,
  );

  // 5d) 旧版防误导：《月光旁白》v1=晓伊（有词界），v2=云希（最新版）
  const v1Boundaries = [{ text: "月光", startMs: 0, endMs: 500 }];
  const multiVerAudio = seedHistoricalEdgeVoiceAudio(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "月光旁白",
    artifactTitle: "月光旁白",
    createdAt: "2026-12-16T14:00:00.000Z",
    revisions: [
      { voice: "zh-CN-XiaoyiNeural", text: "第一版月光旁白。", boundaries: v1Boundaries, createdAt: "2026-12-16T14:00:00.000Z" },
      { voice: "zh-CN-YunxiNeural", text: "第二版月光旁白。", boundaries: [{ text: "第二版", startMs: 0, endMs: 500 }], createdAt: "2026-12-16T14:05:00.000Z" },
    ],
  });
  const convVer = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "旧版声线核验" }).conversation;
  const workVer = createWork(db, clock(), { ownerId: "alice", conversationId: convVer.id }, "旧版声线核验").id;
  // 指定最新版要晓伊原声 -> v2 是云希，绝不能凭旧版 v1 放行
  const ctxLatestMismatch = seedUserTurn(app, "alice", convVer.id, "请从作品库复用《月光旁白》最新版里的晓伊原声。", clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxLatestMismatch, { query: "月光旁白", mediaKind: "audio", workId: workVer }),
    /没有找到与本轮用户线索匹配的历史素材/,
  );
  // 指定 v2 要晓伊原声 -> 拒绝
  const ctxV2Mismatch = seedUserTurn(app, "alice", convVer.id, "请从作品库复用《月光旁白》v2 里的晓伊原声。", clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxV2Mismatch, { query: "月光旁白", mediaKind: "audio", ref: multiVerAudio.refAt(1), workId: workVer }),
    /没有找到与本轮用户线索匹配的历史素材/,
  );
  // 未指定版本 -> 多版本确认护栏仍生效，不绕过多版本确认
  const ctxNoVer = seedUserTurn(app, "alice", convVer.id, "请从作品库复用《月光旁白》里的晓伊原声。", clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxNoVer, { query: "月光旁白", mediaKind: "audio", workId: workVer }),
    /存在多个版本.*用户未指明具体版本/,
  );
  // 明确指定 v1 -> 精准导入 v1（晓伊）并保留 v1 词界
  const ctxV1Ok = seedUserTurn(app, "alice", convVer.id, "请从作品库复用《月光旁白》v1里的晓伊原声。请沿用这次的原片和配乐，复用选镜。", clock(), { reviewContextWorkId: workVer });
  const resV1 = importLibraryAssetLocally(db, blobs, clock, ctxV1Ok, { query: "月光旁白", mediaKind: "audio", ref: multiVerAudio.refAt(0), workId: workVer });
  assert.equal(resV1.imported, true);
  assert.equal(resV1.blobId, multiVerAudio.blobIds[0]);
  const revV1 = app.service.readRevision("alice", resV1.artifactId, resV1.revisionId);
  assert.equal(revV1.content.format, "media");
  assert.equal(revV1.content.dub?.voice, "zh-CN-XiaoyiNeural");
  assert.deepEqual(revV1.content.dub?.boundaries, v1Boundaries);

  // 5e) 多声线歧义、非名单声线词、裸英文名、模型篡改与否定约束均严格拒绝
  const ctxMultiVoice = seedUserTurn(app, "alice", convVer.id, "请从作品库复用《星夜解说》里的晓伊原声和云希原声。", clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxMultiVoice, { query: "星夜解说", mediaKind: "audio", workId: workVer }),
    /同时指定了多个不同配音声线/,
  );
  const ctxUnknownVoice = seedUserTurn(app, "alice", convVer.id, "请从作品库复用《星夜解说》里的阿明原声。", clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxUnknownVoice, { query: "星夜解说", mediaKind: "audio", workId: workVer }),
    /没有找到与本轮用户线索匹配的历史素材/,
  );
  const ctxBareEnglishName = seedUserTurn(app, "alice", convVer.id, "请从作品库复用《星夜解说》里的 Guy。", clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxBareEnglishName, { query: "星夜解说", mediaKind: "audio", workId: workVer }),
    /没有找到与本轮用户线索匹配的历史素材/,
  );
  const ctxNegated = seedUserTurn(app, "alice", convVer.id, "不要复用作品库《星夜解说》里的晓伊原声，请沿用这次的原片和配乐。", clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxNegated, { query: "星夜解说", mediaKind: "audio", ref: starAudio.ref, workId: workVer }),
    /否定复用/,
  );
  const ctxWrongModelFilter = seedUserTurn(app, "alice", convVer.id, promptBase, clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxWrongModelFilter, { query: "星夜解说", mediaKind: "video", workId: workVer }),
    /模型传入的检索条件与本轮用户明确要求复用.*不一致/,
  );

  // 5f) 同标题同声线出现第二条独立音频 -> 全库唯一性仍严格报歧义，不猜测
  seedHistoricalEdgeVoiceAudio(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "星夜解说二期",
    artifactTitle: "星夜解说",
    createdAt: "2026-12-16T15:00:00.000Z",
    revisions: [{ voice: "zh-CN-XiaoyiNeural", text: "另一条星夜解说晓伊配音。" }],
  });
  const ctxDupXiaoyi = seedUserTurn(app, "alice", convVer.id, promptBase, clock(), { reviewContextWorkId: workVer });
  assert.throws(
    () => importLibraryAssetLocally(db, blobs, clock, ctxDupXiaoyi, { query: "星夜解说", mediaKind: "audio", workId: workVer }),
    /命中多条（共 2 条）素材，存在歧义/,
  );

  // 6) 保留普通“视频保留原声”语义：同名视频与音频并存时，视频保留原声仍精确复用视频
  const rainVideo = seedHistoricalVideo(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "雨夜街景作品",
    artifactTitle: "雨夜街景",
    promptText: "雨夜霓虹街景",
    providerId: "flow-browser",
    modelId: "omni-flash-1.2",
    createdAt: "2026-12-16T16:00:00.000Z",
  });
  seedHistoricalEdgeVoiceAudio(app, {
    ownerId: "alice",
    conversationId: convOld.id,
    workTitle: "雨夜街景作品",
    artifactTitle: "雨夜街景",
    createdAt: "2026-12-16T16:05:00.000Z",
    revisions: [{ voice: "zh-CN-XiaoyiNeural", text: "雨夜街景配音。" }],
  });
  const convVideoOrigAudio = app.service.createConversation("alice", { commandId: nextId("cmd"), title: "视频保留原声" }).conversation;
  const workVideoOrigAudio = createWork(db, clock(), { ownerId: "alice", conversationId: convVideoOrigAudio.id }, "视频保留原声").id;
  const ctxVideoOrigAudio = seedUserTurn(
    app, "alice", convVideoOrigAudio.id,
    "请从作品库复用《雨夜街景》视频，保留原声，不要配乐。",
    clock(), { reviewContextWorkId: workVideoOrigAudio },
  );
  const resVideoOrigAudio = importLibraryAssetLocally(db, blobs, clock, ctxVideoOrigAudio, {
    query: "雨夜街景",
    mediaKind: "video",
    workId: workVideoOrigAudio,
  });
  assert.equal(resVideoOrigAudio.mediaKind, "video");
  assert.equal(resVideoOrigAudio.blobId, rainVideo.latestBlobId);

  // 7) 索引与公开列表检查：按修订精确记录 dubVoiceByRevisionId，listLibraryAssets 不泄漏内部字段
  const indexed = collectOwnerLibraryIndex(db, blobs, "alice").find(e => e.asset.id === `art:${multiVerAudio.artifactId}`);
  assert.ok(indexed);
  assert.equal(indexed.dubVoiceByRevisionId[multiVerAudio.revIds[0]!], "zh-CN-XiaoyiNeural");
  assert.equal(indexed.dubVoiceByRevisionId[multiVerAudio.revIds[1]!], "zh-CN-YunxiNeural");
  const publicPage = listLibraryAssets(db, blobs, "alice", { kind: "audio", q: "晓伊" });
  assert.ok(publicPage.items.some(item => item.id === `art:${multiVerAudio.artifactId}`));
  assert.ok(publicPage.items[0]);
  assert.equal("_dubVoiceByRevisionId" in publicPage.items[0], false);
});
