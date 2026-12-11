import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { assertReviewSourceAvailable } from "../src/server/agent/creative-work.js";
import { MIGRATIONS, openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { trimAgentHistory } from "../src/server/agent/history-trim.js";
import { checkCommandReceipt, storeCommandReceipt } from "../src/server/agent/conversation-store.js";
import { AgentError } from "../src/server/agent/errors.js";

// 审计第三阶段：裁剪必须按并集保留——时间窗内的全留，窗口外只保留每会话最新 N 条。
// 被删事件留下的 seq 空洞由 SSE 的 CURSOR_EXPIRED 重同步兜底。
// command_receipts 是业务幂等凭据而非历史：裁剪永远不动它们，否则同命令在窗口外重放
// 会绕开回执去重造成重复创建（P1 回执到期后重复创建）。
const now = new Date("2026-11-21T12:00:00.000Z");
const daysAgo = (days: number): string => new Date(now.getTime() - days * 86400_000).toISOString();
let conversationSeq = 0;
const insertConversation = (db: AgentDatabase, id: string): void => {
  conversationSeq += 1;
  db.prepare(`INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
    VALUES (?, 'owner-1', 't', ?, 'pi-1', ?, ?)`).run(id, conversationSeq, daysAgo(30), daysAgo(30));
};
const insertEvent = (db: AgentDatabase, conversationId: string, createdAt: string): number =>
  db.prepare(`INSERT INTO events(event_id, conversation_id, owner_id, kind, entity_id, entity_version, notification, created_at)
    VALUES (?, ?, 'owner-1', 'message.changed', 'entity', 1, 'quiet', ?)`).run(
    `ev-${conversationId}-${createdAt}-${Math.random().toString(36).slice(2, 8)}`, conversationId, createdAt).lastInsertRowid as number;
const insertReceipt = (db: AgentDatabase, commandId: string, createdAt: string): void => {
  db.prepare(`INSERT INTO command_receipts(owner_id, operation, target_id, command_id, body_digest, receipt_json, created_at)
    VALUES ('owner-1', 'send', 'target', ?, 'digest', '{}', ?)`).run(commandId, createdAt);
};

test("事件按时间窗与每会话条数并集保留，业务回执永不删除", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-trim-"));
  const db = openAgentDatabase(directory);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });

  insertConversation(db, "conv-hot");
  insertConversation(db, "conv-cold");
  insertConversation(db, "conv-busy");

  // conv-hot：窗口内 3 条（即便超出每会话条数上限也应保留——时间窗优先）。
  const hot: number[] = [];
  for (let index = 0; index < 3; index += 1) hot.push(insertEvent(db, "conv-hot", daysAgo(1)));
  // conv-cold：窗口外 3 条，仅最新 2 条落在每会话保底内。
  insertEvent(db, "conv-cold", daysAgo(30));
  const coldKept: number[] = [insertEvent(db, "conv-cold", daysAgo(20)), insertEvent(db, "conv-cold", daysAgo(10))];
  // conv-busy：窗口外 5 条，保底 2 条 → 最新 2 条留、最早 3 条删。
  insertEvent(db, "conv-busy", daysAgo(40));
  insertEvent(db, "conv-busy", daysAgo(35));
  insertEvent(db, "conv-busy", daysAgo(30));
  const busyKept: number[] = [insertEvent(db, "conv-busy", daysAgo(25)), insertEvent(db, "conv-busy", daysAgo(15))];

  insertReceipt(db, "receipt-old", daysAgo(30));
  insertReceipt(db, "receipt-new", daysAgo(1));

  const result = trimAgentHistory(db, { now: () => now, retentionMs: 7 * 86400_000, perConversationEvents: 2 });
  assert.equal(result.eventsDeleted, 4);

  const remaining = (db.prepare("SELECT seq FROM events").all() as { seq: number }[]).map(row => row.seq);
  assert.deepEqual(new Set(remaining), new Set([...hot, ...coldKept, ...busyKept]));

  // 幂等：再次执行不再删除。
  assert.deepEqual(trimAgentHistory(db, { now: () => now, retentionMs: 7 * 86400_000, perConversationEvents: 2 }),
    { eventsDeleted: 0 });
  // 回执是业务幂等凭据：无论多旧都必须原样保留，窗口外重放同命令仍命中回执。
  const receipts = (db.prepare("SELECT command_id FROM command_receipts ORDER BY created_at").all() as { command_id: string }[]).map(row => row.command_id);
  assert.deepEqual(receipts, ["receipt-old", "receipt-new"]);
});

test("时间窗内的会话不因条数被裁剪", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-trim-2-"));
  const db = openAgentDatabase(directory);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  insertConversation(db, "conv-live");
  for (let index = 0; index < 5; index += 1) insertEvent(db, "conv-live", daysAgo(1));
  const result = trimAgentHistory(db, { now: () => now, retentionMs: 7 * 86400_000, perConversationEvents: 2 });
  assert.equal(result.eventsDeleted, 0, "活跃会话的事件不受每会话上限影响");
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM events").get() as { count: number }).count, 5);
});

// P1 回执到期后重复创建的验收：裁剪推进八天后，同命令仍回放原会话，异内容同 ID 仍被拒绝。
test("裁剪推进八天后，业务回执仍保证同命令幂等", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-trim-replay-"));
  const db = openAgentDatabase(directory);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  insertConversation(db, "conv-a");
  const key = { ownerId: "owner-1", operation: "createConversation", targetId: "new", commandId: "cmd-once" };
  const body = { commandId: "cmd-once", title: "原会话" };
  const receipt = { conversation: { id: "conv-a", title: "原会话" } };
  storeCommandReceipt(db, daysAgo(8), key, body, receipt);

  const trimmed = trimAgentHistory(db, { now: () => now, retentionMs: 7 * 86400_000, perConversationEvents: 2 });
  assert.equal(trimmed.eventsDeleted, 0);

  const replay = checkCommandReceipt<{ conversation: { id: string } }>(db, key, body);
  assert.equal(replay.kind, "replay", "八天前的回执在裁剪后仍命中，同命令返回原会话");
  assert.equal(replay.kind === "replay" ? replay.receipt.conversation.id : "", "conv-a");
  assert.throws(() => checkCommandReceipt(db, key, { ...body, title: "换内容" }),
    (error: unknown) => error instanceof AgentError && error.code === "IDEMPOTENCY_CONFLICT");
});

test("ISS-01 v26 残存事件精确回填，跨过裁剪边界后同毫秒写入仍保持因果顺序", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-trim-v26-"));
  const old = new Database(path.join(directory, "agent.db"));
  const time = daysAgo(8);
  old.exec("CREATE TABLE agent_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const migration of MIGRATIONS.filter(m => m.version <= 26)) {
    old.transaction(() => {
      for (const statement of migration.statements) old.exec(statement);
      migration.data?.(old);
      old.prepare("INSERT INTO agent_schema_migrations VALUES (?,?)").run(migration.version, time);
    })();
  }
  insertConversation(old, "legacy");
  const artifactSql = `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
    VALUES ('art','legacy','owner-1','旧稿','script','r2',2,1,?,?)`;
  old.prepare(artifactSql).run(time, time);
  const revSql = "INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,content_json,created_at) VALUES (?,'art',?,'d','{}',?)";
  old.prepare(revSql).run("r1", 1, time);
  old.prepare(revSql).run("r2", 2, time);
  const msgSql = `INSERT INTO messages(id,conversation_id,owner_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
    VALUES (?,'legacy','owner-1','user','chat','completed','认可','{}',?,?,?)`;
  old.prepare(msgSql).run("old-user", 1, time, time);
  const event = old.prepare(`INSERT INTO events(event_id,conversation_id,owner_id,kind,entity_id,entity_version,notification,created_at)
    VALUES (?,'legacy','owner-1',?,?,?,'quiet',?)`);
  const retainedMessage = Number(event.run("e1", "message.changed", "old-user", 1, time).lastInsertRowid);
  const retainedRevision = Number(event.run("e2", "artifact.delivered", "art", 2, time).lastInsertRowid);
  event.run("e3", "message.changed", "old-user", 2, time);
  old.close();
  const db = openAgentDatabase(directory);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  assert.deepEqual(db.prepare("SELECT id,created_seq FROM artifact_revisions ORDER BY rowid").all(),
    [{ id: "r1", created_seq: 0 }, { id: "r2", created_seq: retainedRevision }]);
  assert.deepEqual(db.prepare("SELECT created_seq,causal_seq FROM messages WHERE id='old-user'").get(), { created_seq: 1, causal_seq: retainedMessage });
  const check = (revisionId: string, messageId: string) => assertReviewSourceAvailable(db, { ownerId: "owner-1", conversationId: "legacy" },
    { artifactId: "art", revisionId }, { kind: "user_message", messageId });
  assert.throws(() => check("r2", "old-user"), /提前认可/);
  const laterEvent = db.prepare("INSERT INTO events(event_id,conversation_id,owner_id,kind,entity_id,entity_version,notification,created_at) VALUES (?,'legacy','owner-1','conversation.changed','legacy',1,'quiet',?)");
  db.transaction(() => { for (let i = 0; i < 2001; i++) laterEvent.run(`more-${i}`, time); })();
  assert.equal(trimAgentHistory(db, { now: () => now }).eventsDeleted, 4);
  db.prepare(msgSql).run("after", 2, time, time);
  check("r1", "after");
  check("r2", "after");
  db.prepare(revSql).run("r3", 3, time);
  assert.throws(() => check("r3", "after"), /提前认可/);
  db.prepare(msgSql).run("last", 3, time, time);
  check("r3", "last");
});

test("turn_diagnostics 按时间窗与每会话 perConversationDiagnostics 保底条数并集保留", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-trim-diag-"));
  const db = openAgentDatabase(directory);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });

  insertConversation(db, "conv-diag-hot");
  insertConversation(db, "conv-diag-cold");
  insertConversation(db, "conv-diag-busy");

  let queueSeq = 0;
  const insertDiagnostic = (conversationId: string, requestId: string, createdAt: string): string => {
    queueSeq += 1;
    db.prepare(
      `INSERT INTO requests(id, conversation_id, owner_id, command_id, text, mode, queue_seq, state, message_id, created_at, updated_at)
       VALUES (?, ?, 'owner-1', ?, 'q', 'new', ?, 'completed', ?, ?, ?)`,
    ).run(requestId, conversationId, `cmd-${requestId}`, queueSeq, `msg-${requestId}`, createdAt, createdAt);
    db.prepare(
      `INSERT INTO turn_diagnostics(request_id, conversation_id, owner_id, server_json, client_json, created_at, updated_at)
       VALUES (?, ?, 'owner-1', '{}', NULL, ?, ?)`,
    ).run(requestId, conversationId, createdAt, createdAt);
    return requestId;
  };

  // conv-diag-hot：时间窗内 4 条，即使超过 perConversationDiagnostics=2 也应全部保留
  const hotKept = [
    insertDiagnostic("conv-diag-hot", "req-hot-1", daysAgo(1)),
    insertDiagnostic("conv-diag-hot", "req-hot-2", daysAgo(1)),
    insertDiagnostic("conv-diag-hot", "req-hot-3", daysAgo(1)),
    insertDiagnostic("conv-diag-hot", "req-hot-4", daysAgo(1)),
  ];

  // conv-diag-cold：窗口外 3 条，保底 2 条 -> 删最早 1 条、留最新 2 条
  insertDiagnostic("conv-diag-cold", "req-cold-1", daysAgo(30));
  const coldKept = [
    insertDiagnostic("conv-diag-cold", "req-cold-2", daysAgo(20)),
    insertDiagnostic("conv-diag-cold", "req-cold-3", daysAgo(10)),
  ];

  // conv-diag-busy：窗口外 5 条，保底 2 条 -> 删最早 3 条、留最新 2 条
  insertDiagnostic("conv-diag-busy", "req-busy-1", daysAgo(40));
  insertDiagnostic("conv-diag-busy", "req-busy-2", daysAgo(35));
  insertDiagnostic("conv-diag-busy", "req-busy-3", daysAgo(30));
  const busyKept = [
    insertDiagnostic("conv-diag-busy", "req-busy-4", daysAgo(25)),
    insertDiagnostic("conv-diag-busy", "req-busy-5", daysAgo(15)),
  ];

  trimAgentHistory(db, {
    now: () => now,
    retentionMs: 7 * 86400_000,
    perConversationEvents: 2,
    perConversationDiagnostics: 2,
  });

  const remaining = (db.prepare("SELECT request_id FROM turn_diagnostics").all() as { request_id: string }[])
    .map(row => row.request_id);
  assert.deepEqual(new Set(remaining), new Set([...hotKept, ...coldKept, ...busyKept]));

  // 再次执行幂等不误删
  trimAgentHistory(db, {
    now: () => now,
    retentionMs: 7 * 86400_000,
    perConversationEvents: 2,
    perConversationDiagnostics: 2,
  });
  const remainingAfterSecondRun = (db.prepare("SELECT request_id FROM turn_diagnostics").all() as { request_id: string }[])
    .map(row => row.request_id);
  assert.deepEqual(new Set(remainingAfterSecondRun), new Set([...hotKept, ...coldKept, ...busyKept]));
});
