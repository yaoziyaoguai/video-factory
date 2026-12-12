import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { emptyReferences, insertMessage, insertQueuedRequest } from "../src/server/agent/conversation-store.js";
import { AgentError } from "../src/server/agent/errors.js";

test("首条文字为占位会话命名后立即同步，重放和用户手动改名不会被覆盖", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-conv-title-"));
  const { service, database, close } = await assembleOfflineAgent({
    dataDir, uiOrigin: "http://localhost:5173", fauxResponses: [fauxAssistantMessage("先讨论。"), fauxAssistantMessage("第二版。")],
  });
  t.after(async () => { await close(); await rm(dataDir, { recursive: true, force: true }); });
  const owner = "local-owner";
  const conv = service.createConversation(owner, { commandId: "create", title: "新的会话" }).conversation;
  const input = { commandId: "first-text", text: "给我三个不同方向的脚本，先不要制作", mode: "new" as const,
    target: null, skillId: null, proposalRef: null, steerRequestId: null };
  const changes = () => database.prepare("SELECT entity_version FROM events WHERE conversation_id=? AND kind='conversation.changed' AND entity_id=? ORDER BY seq")
    .pluck().all(conv.id, conv.id);
  await service.sendMessage(owner, conv.id, input);
  assert.equal(service.snapshot(owner, conv.id).conversation.title, input.text);
  assert.deepEqual(changes(), [conv.revision + 1]);
  assert.equal(service.snapshot(owner, conv.id).conversation.revision, conv.revision + 1);
  await service.sendMessage(owner, conv.id, input);
  assert.deepEqual(changes(), [conv.revision + 1]);
  const renamed = service.renameConversation(owner, conv.id, { commandId:"manual", title:"新的会话", expectedRevision:conv.revision+1 });
  await service.sendMessage(owner, conv.id, { ...input, commandId: "second-text", text: "再来一版" });
  assert.equal(service.snapshot(owner, conv.id).conversation.title, renamed.title);
  assert.deepEqual(changes(), [conv.revision + 1, renamed.revision]);
});

test("Migration v39 与会话软归档：隐藏已归档会话、保持幂等、隔离越权并拒绝活跃请求删除", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-conv-archive-"));
  const runtime = await assembleOfflineAgent({ dataDir, uiOrigin: "http://localhost:5173" });
  t.after(async () => {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  // 确认 v39 迁移与活跃会话部分索引已落地
  assert.equal(
    runtime.database.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 39").pluck().get(),
    1,
  );

  const owner = "owner-archive";
  const a = runtime.service.createConversation(owner, { commandId: "cmd-a", title: "保留会话" }).conversation;
  const b = runtime.service.createConversation(owner, { commandId: "cmd-b", title: "待清理会话" }).conversation;
  const c = runtime.service.createConversation(owner, { commandId: "cmd-c", title: "在途会话" }).conversation;

  assert.deepEqual(
    runtime.service.listConversations(owner, undefined, 20).items.map(item => item.id),
    [c.id, b.id, a.id],
  );

  // 越权归档返回 404 NOT_FOUND，不泄漏存在性
  assert.throws(
    () => runtime.service.archiveConversation("stranger", b.id),
    error => error instanceof AgentError && error.code === "NOT_FOUND",
  );

  // 活跃请求阻断归档（409 RUN_BUSY）
  const now = "2026-12-07T05:00:00.000Z";
  insertMessage(runtime.database, now, {
    id: "msg-busy",
    conversationId: c.id,
    ownerId: owner,
    requestId: "req-busy",
    role: "user",
    kind: "chat",
    state: "running",
    text: "正在处理中",
    target: null,
    references: emptyReferences(),
    createdSeq: 1,
  });
  insertQueuedRequest(runtime.database, now, {
    id: "req-busy",
    conversationId: c.id,
    ownerId: owner,
    commandId: "cmd-busy",
    text: "正在处理中",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: 1,
    messageId: "msg-busy",
  });
  assert.throws(
    () => runtime.service.archiveConversation(owner, c.id),
    error => error instanceof AgentError && error.code === "RUN_BUSY",
  );

  // HTTP 路由归档成功，并保持幂等
  const res1 = await runtime.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${b.id}/archive`,
    headers: {
      origin: "http://localhost:5173",
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {},
  });
  // offline-agent 的 resolveOwner 默认绑定 local-owner，先验证本 owner 的直接 service 调用与路由
  assert.equal(res1.statusCode, 404);

  const localConv = runtime.service.createConversation("local-owner", { commandId: "cmd-local", title: "测试可删" }).conversation;
  const res2 = await runtime.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${localConv.id}/archive`,
    headers: {
      origin: "http://localhost:5173",
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {},
  });
  assert.equal(res2.statusCode, 200);
  const body2 = res2.json() as { id: string; archivedAt: string };
  assert.equal(body2.id, localConv.id);
  assert.ok(typeof body2.archivedAt === "string" && body2.archivedAt.length > 0);

  // 重复归档幂等返回原 archivedAt
  const res3 = await runtime.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${localConv.id}/archive`,
    headers: {
      origin: "http://localhost:5173",
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {},
  });
  assert.equal(res3.statusCode, 200);
  assert.equal((res3.json() as { archivedAt: string }).archivedAt, body2.archivedAt);

  // 列表中不再出现已归档会话，但数据库记录保留以维护外键完整性
  assert.deepEqual(runtime.service.listConversations("local-owner", undefined, 20).items, []);
  const rowCount = runtime.database
    .prepare("SELECT COUNT(*) FROM conversations WHERE id = ? AND archived_at IS NOT NULL")
    .pluck()
    .get(localConv.id);
  assert.equal(rowCount, 1);

  // 回归：归档该用户最新（最大 created_seq）甚至全部会话后，再新建会话不得触发 UNIQUE(owner_id, created_seq) 冲突
  const createAfterArchive = await runtime.app.inject({
    method: "POST",
    url: "/api/agent/v1/conversations",
    headers: {
      origin: "http://localhost:5173",
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: { commandId: "cmd-local-after-archive", title: "归档后新建" },
  });
  assert.equal(createAfterArchive.statusCode, 201);
  const recreated = createAfterArchive.json() as { id: string; title: string };
  assert.equal(recreated.title, "归档后新建");

  const localSeqs = runtime.database
    .prepare("SELECT id, created_seq, archived_at FROM conversations WHERE owner_id = ? ORDER BY created_seq ASC")
    .all("local-owner") as { id: string; created_seq: number; archived_at: string | null }[];
  assert.deepEqual(
    localSeqs.map(row => ({ id: row.id, seq: row.created_seq, archived: row.archived_at !== null })),
    [
      { id: localConv.id, seq: 1, archived: true },
      { id: recreated.id, seq: 2, archived: false },
    ],
  );

  // 回归：归档中间会话后，基于 created_seq 游标翻页仍保持有序不漏项
  const pageOwner = "owner-paginate";
  const p1 = runtime.service.createConversation(pageOwner, { commandId: "cmd-p1", title: "第一条" }).conversation;
  const p2 = runtime.service.createConversation(pageOwner, { commandId: "cmd-p2", title: "第二条" }).conversation;
  const p3 = runtime.service.createConversation(pageOwner, { commandId: "cmd-p3", title: "第三条" }).conversation;
  runtime.service.archiveConversation(pageOwner, p3.id);
  const p4 = runtime.service.createConversation(pageOwner, { commandId: "cmd-p4", title: "第四条" }).conversation;
  runtime.service.archiveConversation(pageOwner, p2.id);

  const collected: string[] = [];
  let cursor: string | undefined;
  do {
    const page = runtime.service.listConversations(pageOwner, cursor, 1);
    collected.push(...page.items.map(item => item.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.deepEqual(collected, [p4.id, p1.id]);

  // 回归：已归档会话拒绝一切写操作（改名、发消息等），仅保留只读溯源。
  assert.throws(
    () => runtime.service.renameConversation("local-owner", localConv.id, {
      commandId: "cmd-rename-archived",
      title: "归档后试图改名",
      expectedRevision: 2,
    }),
    error => error instanceof AgentError && error.code === "NOT_FOUND",
  );
  assert.throws(
    () => runtime.service.sendMessage("local-owner", localConv.id, {
      commandId: "cmd-send-archived",
      text: "归档后试图发言",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    }),
    error => error instanceof AgentError && error.code === "NOT_FOUND",
  );
  // 只读快照仍可供作品库与历史溯源访问。
  assert.equal(runtime.service.readConversation("local-owner", localConv.id).id, localConv.id);
});
