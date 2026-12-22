import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applySteerMediaOutboundPolicy,
  claimNextRequest,
  emptyReferences,
  getConversation,
  getRequestRow,
  insertConversation,
  insertMessage,
  insertQueuedRequest,
  markRequestTerminal,
  nextQueueSeq,
  nextSeq,
  requestReceipt,
  rowToConversation,
} from "../src/server/agent/conversation-store.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { AgentError, AgentToolError } from "../src/server/agent/errors.js";
import {
  aggregateTurnRenderInstructionFacts,
  buildInstructionFacts,
  readInstructionFacts,
  resolveEffectiveInstructionFacts,
} from "../src/server/agent/instruction-facts.js";
import {
  checkMediaOutboundAccess,
  resolveRequestMediaOutboundPolicy,
} from "../src/server/agent/media-outbound-gateway.js";
import { validatorFor } from "../src/server/agent/validate.js";

const NOW = "2026-12-23T01:00:00.000Z";

async function openTempDb(t: test.TestContext): Promise<{ db: AgentDatabase; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p1a-gateway-"));
  const db = openAgentDatabase(dir);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { db, dir };
}

function seedConversation(db: AgentDatabase, id: string, ownerId: string, seq = 1): void {
  insertConversation(db, NOW, { id, ownerId, title: `会话-${id}`, createdSeq: seq, piSessionId: `pi-${id}` });
}

function seedWork(db: AgentDatabase, id: string, ownerId: string, conversationId: string): void {
  db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES (?, ?, ?)").run(id, ownerId, conversationId);
}

function seedMediaRevision(
  db: AgentDatabase,
  opts: {
    artifactId: string;
    revisionId: string;
    ownerId: string;
    conversationId: string;
    workId?: string | null;
    kind?: "video" | "image" | "audio";
    originKind: "delivered" | "library_import" | "tool_auxiliary" | "production_output" | "user_upload";
    requestId?: string | null;
    seq: number;
  },
): void {
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(
    opts.artifactId,
    opts.conversationId,
    opts.ownerId,
    `素材-${opts.artifactId}`,
    opts.kind ?? "video",
    opts.workId ?? null,
    opts.revisionId,
    opts.seq,
    NOW,
    NOW,
  );
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, request_id, run_id, digest, content_json, origin_kind, created_at)
     VALUES (?, ?, 1, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    opts.revisionId,
    opts.artifactId,
    opts.requestId ?? null,
    `digest-${opts.revisionId}`,
    JSON.stringify({ format: "media", mimeType: "video/mp4", blobId: `blob-${opts.revisionId}` }),
    opts.originKind,
    NOW,
  );
}

test("v46 迁移幂等且强制 CHECK 约束，契约校验向后兼容", async t => {
  const { db, dir } = await openTempDb(t);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 46").pluck().get(),
    1,
  );
  seedConversation(db, "conv-1", "owner-1");
  const conv = getConversation(db, "owner-1", "conv-1")!;
  assert.equal(conv.media_outbound_policy, "allow_bound_model");
  assert.equal(rowToConversation(conv).mediaOutboundPolicy, "allow_bound_model");

  // 数据库 CHECK 约束阻止非法策略值写入。
  assert.throws(
    () => db.prepare("UPDATE conversations SET media_outbound_policy = 'bad_value' WHERE id = 'conv-1'").run(),
    /CHECK constraint failed/i,
  );

  // 重复打开数据库保持幂等。
  const reopened = openAgentDatabase(dir);
  t.after(() => reopened.close());
  assert.equal(
    reopened.prepare("SELECT media_outbound_policy FROM conversations WHERE id = 'conv-1'").pluck().get(),
    "allow_bound_model",
  );

  // 契约校验：省略与显式 mediaOutboundPolicy 均合法，非法值被拒。
  const validateMessage = validatorFor("MessageInput");
  assert.equal(
    validateMessage({
      commandId: "cmd_compat",
      text: "剪一条宣传片",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
    }).ok,
    true,
  );
  assert.equal(
    validateMessage({
      commandId: "cmd_local",
      text: "仅本地拼接",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
      mediaOutboundPolicy: "local_only",
    }).ok,
    true,
  );
  assert.equal(
    validateMessage({
      commandId: "cmd_bad",
      text: "测试非法策略",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
      mediaOutboundPolicy: "cloud_all",
    }).ok,
    false,
  );
});

test("会话默认继承、新请求覆盖冻结、在途 steer 单向收紧且严禁放宽", async t => {
  const { db } = await openTempDb(t);
  seedConversation(db, "conv-1", "owner-1");

  // 1) 首条请求不传 mediaOutboundPolicy -> 继承会话默认 allow_bound_model。
  insertMessage(db, NOW, {
    id: "msg-1", conversationId: "conv-1", ownerId: "owner-1", requestId: "req-1",
    role: "user", kind: "chat", state: "queued", text: "直接帮我剪辑",
    target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", "conv-1"),
  });
  insertQueuedRequest(db, NOW, {
    id: "req-1", conversationId: "conv-1", ownerId: "owner-1", commandId: "cmd-1",
    text: "直接帮我剪辑", target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(db, "conv-1"), messageId: "msg-1",
  });
  const req1 = getRequestRow(db, "owner-1", "req-1")!;
  assert.equal(req1.media_outbound_policy, "allow_bound_model");
  assert.equal(requestReceipt(req1, false).mediaOutboundPolicy, "allow_bound_model");
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1", requestId: "req-1" }), "allow_bound_model");

  // 领取进入 running，再通过 steer 单向收紧为 local_only。
  const claimed1 = claimNextRequest(db, NOW, "conv-1");
  assert.equal(claimed1?.row.id, "req-1");
  insertMessage(db, NOW, {
    id: "msg-1-steer", conversationId: "conv-1", ownerId: "owner-1", requestId: "req-1",
    role: "user", kind: "chat", state: "running", text: "切到仅本地处理",
    target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", "conv-1"),
    mediaOutboundPolicy: "local_only",
  });
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1", requestId: "req-1" }), "local_only");
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1" }), "local_only");

  // 严禁将在途已处于 local_only 的请求放宽回 allow_bound_model！
  assert.throws(
    () =>
      applySteerMediaOutboundPolicy(db, NOW, {
        ownerId: "owner-1",
        conversationId: "conv-1",
        requestId: "req-1",
        mediaOutboundPolicy: "allow_bound_model",
      }),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1", requestId: "req-1" }), "local_only");
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1" }), "local_only");

  // 结束 req-1 后，无法再修改已终态请求的策略。
  markRequestTerminal(db, NOW, getRequestRow(db, "owner-1", "req-1")!, "completed");
  assert.throws(
    () =>
      applySteerMediaOutboundPolicy(db, NOW, {
        ownerId: "owner-1",
        conversationId: "conv-1",
        requestId: "req-1",
        mediaOutboundPolicy: "local_only",
      }),
    (err: unknown) => err instanceof AgentError && err.code === "REQUEST_NOT_RUNNING",
  );

  // 2) 新请求 req-2 缺省 -> 继承会话当前值 local_only。
  insertMessage(db, NOW, {
    id: "msg-2", conversationId: "conv-1", ownerId: "owner-1", requestId: "req-2",
    role: "user", kind: "chat", state: "queued", text: "继续本地处理",
    target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", "conv-1"),
  });
  insertQueuedRequest(db, NOW, {
    id: "req-2", conversationId: "conv-1", ownerId: "owner-1", commandId: "cmd-2",
    text: "继续本地处理", target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(db, "conv-1"), messageId: "msg-2",
  });
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1", requestId: "req-2" }), "local_only");

  // 3) 新请求 req-3 显式切换回 allow_bound_model -> 更新会话并冻结于 req-3，不影响历史 req-2。
  insertMessage(db, NOW, {
    id: "msg-3", conversationId: "conv-1", ownerId: "owner-1", requestId: "req-3",
    role: "user", kind: "chat", state: "queued", text: "这次允许模型看画面",
    target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", "conv-1"),
  });
  insertQueuedRequest(db, NOW, {
    id: "req-3", conversationId: "conv-1", ownerId: "owner-1", commandId: "cmd-3",
    text: "这次允许模型看画面", target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(db, "conv-1"), messageId: "msg-3",
    mediaOutboundPolicy: "allow_bound_model",
  });
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1", requestId: "req-3" }), "allow_bound_model");
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1" }), "allow_bound_model");
  assert.equal(resolveRequestMediaOutboundPolicy(db, { ownerId: "owner-1", conversationId: "conv-1", requestId: "req-2" }), "local_only");
});

test("媒体出站网关规则 A/B：local_only 物理零外发、同会话/上传/UI 勾选放行、后台跨会话导入拒绝与归属隔离", async t => {
  const { db } = await openTempDb(t);
  seedConversation(db, "conv-a", "owner-1", 1);
  seedConversation(db, "conv-b", "owner-1", 2);
  seedConversation(db, "conv-other", "owner-2", 1);
  seedWork(db, "work-1", "owner-1", "conv-a");
  seedWork(db, "work-2", "owner-1", "conv-a");

  // 本会话各类素材修订：
  // 1) 用户上传（origin_kind = user_upload）
  seedMediaRevision(db, {
    artifactId: "art-upload", revisionId: "rev-upload", ownerId: "owner-1",
    conversationId: "conv-a", workId: null, originKind: "user_upload", seq: 1,
  });
  // 2) UI 作品库选择器显式勾选带入（origin_kind = library_import，且挂载于消息 library_selections_json + references_json）
  seedMediaRevision(db, {
    artifactId: "art-ui-lib", revisionId: "rev-ui-lib", ownerId: "owner-1",
    conversationId: "conv-a", workId: null, originKind: "library_import", seq: 2,
  });
  // 3) 本作品自身产出（origin_kind = production_output）
  seedMediaRevision(db, {
    artifactId: "art-work1-gen", revisionId: "rev-work1-gen", ownerId: "owner-1",
    conversationId: "conv-a", workId: "work-1", originKind: "production_output", seq: 3,
  });
  // 4) 同会话另一作品产出（用于验证 boundWorkId 隔离）
  seedMediaRevision(db, {
    artifactId: "art-work2-gen", revisionId: "rev-work2-gen", ownerId: "owner-1",
    conversationId: "conv-a", workId: "work-2", originKind: "delivered", seq: 4,
  });
  // 5) 模型后台调 import_library_asset 跨会话引入的历史素材（origin_kind = library_import，未在 UI 勾选）
  seedMediaRevision(db, {
    artifactId: "art-bg-import", revisionId: "rev-bg-import", ownerId: "owner-1",
    conversationId: "conv-a", workId: null, originKind: "library_import", seq: 5,
  });
  // 6) 排队未消费消息挂载的 library_import（未消费时不得提前放行）
  seedMediaRevision(db, {
    artifactId: "art-queued-lib", revisionId: "rev-queued-lib", ownerId: "owner-1",
    conversationId: "conv-a", workId: null, originKind: "library_import", seq: 6,
  });
  // 7) 另一会话与另一账号的素材
  seedMediaRevision(db, {
    artifactId: "art-conv-b", revisionId: "rev-conv-b", ownerId: "owner-1",
    conversationId: "conv-b", workId: null, originKind: "user_upload", seq: 1,
  });
  seedMediaRevision(db, {
    artifactId: "art-owner2", revisionId: "rev-owner2", ownerId: "owner-2",
    conversationId: "conv-other", workId: null, originKind: "user_upload", seq: 1,
  });

  // 建立请求 req-allow（默认 allow_bound_model），用户消息不写任何“允许看画面”暗号，只说普通大白话。
  insertMessage(db, NOW, {
    id: "msg-a1", conversationId: "conv-a", ownerId: "owner-1", requestId: "req-allow",
    role: "user", kind: "chat", state: "queued", text: "帮我把这两段素材剪成一个节奏轻快的短片",
    target: null,
    references: {
      ...emptyReferences(),
      artifacts: [
        { artifactId: "art-upload", revisionId: "rev-upload" },
        { artifactId: "art-ui-lib", revisionId: "rev-ui-lib" },
      ],
    },
    uploads: [
      {
        source: { artifactId: "art-upload", revisionId: "rev-upload" },
        blobId: "blob-rev-upload",
        mimeType: "video/mp4",
        durationMs: 4000,
        facts: { fileName: "clip.mp4", sizeBytes: 1024, rights: "owned_or_licensed" },
      },
    ],
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "art-ui-lib", revisionId: "rev-ui-lib" } },
    ],
    createdSeq: nextSeq(db, "messages", "conv-a"),
  });
  insertQueuedRequest(db, NOW, {
    id: "req-allow", conversationId: "conv-a", ownerId: "owner-1", commandId: "cmd-a1",
    text: "帮我把这两段素材剪成一个节奏轻快的短片", target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(db, "conv-a"), messageId: "msg-a1",
  });
  assert.equal(claimNextRequest(db, NOW, "conv-a")?.row.id, "req-allow");

  // 插入一条尚未被消费的排队 steer，带了 art-queued-lib，验证未消费消息不会提前授权。
  insertMessage(db, NOW, {
    id: "msg-a1-queued", conversationId: "conv-a", ownerId: "owner-1", requestId: "req-allow",
    role: "user", kind: "chat", state: "queued", text: "顺便看看这个未消费的库素材",
    target: null,
    references: { ...emptyReferences(), artifacts: [{ artifactId: "art-queued-lib", revisionId: "rev-queued-lib" }] },
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: "art-queued-lib", revisionId: "rev-queued-lib" } },
    ],
    createdSeq: nextSeq(db, "messages", "conv-a"),
  });

  // 规则 B 放行项（无需任何看画暗号）：
  // ① 用户上传
  assert.deepEqual(
    checkMediaOutboundAccess(db, {
      ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
      artifactId: "art-upload", revisionId: "rev-upload", boundWorkId: "work-1",
    }),
    { policy: "allow_bound_model", localOnly: false, visualAllowed: true, transcriptAllowed: true },
  );
  // ② UI 作品库选择器精确勾选
  assert.deepEqual(
    checkMediaOutboundAccess(db, {
      ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
      artifactId: "art-ui-lib", revisionId: "rev-ui-lib", boundWorkId: "work-1",
    }),
    { policy: "allow_bound_model", localOnly: false, visualAllowed: true, transcriptAllowed: true },
  );
  // ③ 本会话当前作品自身产出（非 library_import），仅传 artifactId 也能解析 head_revision_id
  assert.deepEqual(
    checkMediaOutboundAccess(db, {
      ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
      artifactId: "art-work1-gen", boundWorkId: "work-1",
    }),
    { policy: "allow_bound_model", localOnly: false, visualAllowed: true, transcriptAllowed: true },
  );

  // 规则 B 拒绝项：模型后台跨会话 import_library_asset 未经 UI 勾选。
  assert.deepEqual(
    checkMediaOutboundAccess(db, {
      ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
      artifactId: "art-bg-import", revisionId: "rev-bg-import", boundWorkId: "work-1",
    }),
    {
      policy: "allow_bound_model",
      localOnly: false,
      visualAllowed: false,
      transcriptAllowed: false,
      reason: "cross_session_library_import_unconfirmed",
    },
  );
  // 未消费排队消息里的勾选不得提前放行。
  assert.deepEqual(
    checkMediaOutboundAccess(db, {
      ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
      artifactId: "art-queued-lib", revisionId: "rev-queued-lib",
    }),
    {
      policy: "allow_bound_model",
      localOnly: false,
      visualAllowed: false,
      transcriptAllowed: false,
      reason: "cross_session_library_import_unconfirmed",
    },
  );

  // 归属隔离：跨账号 -> NOT_FOUND；跨会话 -> TARGET_SCOPE_MISMATCH；跨作品 -> TARGET_SCOPE_MISMATCH。
  assert.throws(
    () =>
      checkMediaOutboundAccess(db, {
        ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
        artifactId: "art-owner2", revisionId: "rev-owner2",
      }),
    (err: unknown) => err instanceof AgentError && err.code === "NOT_FOUND",
  );
  assert.throws(
    () =>
      checkMediaOutboundAccess(db, {
        ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
        artifactId: "art-conv-b", revisionId: "rev-conv-b",
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
  );
  assert.throws(
    () =>
      checkMediaOutboundAccess(db, {
        ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
        artifactId: "art-work2-gen", revisionId: "rev-work2-gen", boundWorkId: "work-1",
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
  );

  // 跨会话 requestId 校验 -> TARGET_SCOPE_MISMATCH。
  assert.throws(
    () =>
      resolveRequestMediaOutboundPolicy(db, {
        ownerId: "owner-1",
        conversationId: "conv-b",
        requestId: "req-allow",
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
  );

  // 规则 A：在途 steer 收紧为 local_only 后，即使是当轮上传与 UI 勾选素材也物理零外发！
  applySteerMediaOutboundPolicy(db, NOW, {
    ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow", mediaOutboundPolicy: "local_only",
  });
  for (const target of [
    { artifactId: "art-upload", revisionId: "rev-upload" },
    { artifactId: "art-ui-lib", revisionId: "rev-ui-lib" },
    { artifactId: "art-work1-gen", revisionId: "rev-work1-gen" },
    {},
  ]) {
    assert.deepEqual(
      checkMediaOutboundAccess(db, {
        ownerId: "owner-1", conversationId: "conv-a", requestId: "req-allow",
        ...target,
      }),
      {
        policy: "local_only",
        localOnly: true,
        visualAllowed: false,
        transcriptAllowed: false,
        reason: "local_only_policy",
      },
    );
  }
  // 无 requestId 时回退会话 media_outbound_policy === local_only。
  assert.deepEqual(
    checkMediaOutboundAccess(db, {
      ownerId: "owner-1", conversationId: "conv-a",
      artifactId: "art-upload", revisionId: "rev-upload",
    }),
    {
      policy: "local_only",
      localOnly: true,
      visualAllowed: false,
      transcriptAllowed: false,
      reason: "local_only_policy",
    },
  );
});

test("instruction-facts 瘦身与死锁拆除：旧行、缺字段、损坏 JSON 与任意口语均永不触发 factsCorrupt", () => {
  const fresh = buildInstructionFacts("第2版明天再说，严禁外发任何画面，先停手，不要字幕，保留原声，全权交付成片。");
  assert.equal(fresh.parserVersion, 1);
  assert.equal(fresh.extVersion, 1);
  assert.equal(fresh.versionScopes, undefined);
  assert.equal(fresh.outboundRestricted, false);
  assert.equal(fresh.explicitStopOrCancel, false);
  assert.equal(fresh.watchOnly, false);

  const cases: Array<{ name: string; text: string; instruction_facts_json: string | null }> = [
    { name: "新写入静态壳", text: "帮我剪片", instruction_facts_json: JSON.stringify(buildInstructionFacts("帮我剪片")) },
    { name: "旧版 v1 无 extVersion", text: "旧消息", instruction_facts_json: JSON.stringify({ parserVersion: 1, textDigest: "old", delegated: true }) },
    { name: "旧版 ext1 缺新字段（原 EXT_KEYS 死锁触发源）", text: "旧扩展", instruction_facts_json: JSON.stringify({ parserVersion: 1, extVersion: 1, textDigest: "stale" }) },
    { name: "未知未来 parserVersion", text: "未来行", instruction_facts_json: JSON.stringify({ parserVersion: 99 }) },
    { name: "历史 NULL 值", text: "空事实", instruction_facts_json: null },
    { name: "损坏 JSON 字符串", text: "坏行", instruction_facts_json: "{not-json" },
  ];

  for (const row of cases) {
    const parsed = readInstructionFacts(row);
    assert.ok(parsed !== null, `${row.name} 不应返回 null 触发 factsCorrupt`);
    const effective = resolveEffectiveInstructionFacts(
      [{ text: row.text, instruction_facts_json: row.instruction_facts_json, workId: "work-1" }],
      [{ text: "新到插话", instruction_facts_json: "{broken", workId: "work-1" }],
      { workId: "work-1" },
    );
    assert.equal(effective.factsCorrupt, false, `${row.name} 不应触发 factsCorrupt`);
    assert.equal(effective.audioDecision.factsCorrupt, false);
    assert.equal(effective.subtitleDecision.factsCorrupt, false);
    assert.equal(effective.newerTightenReason, null);
    assert.deepEqual(effective.inScopeConsumedTexts, [row.text]);

    const agg = aggregateTurnRenderInstructionFacts(
      [{ text: row.text, instruction_facts_json: row.instruction_facts_json, workId: "work-2" }],
      [],
      { workId: "work-1" },
    );
    assert.equal(agg.factsCorrupt, false);
    assert.deepEqual(agg.inScopeConsumedTexts, []);
  }
});
