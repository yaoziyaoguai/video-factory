import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { MIGRATIONS, openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { productionHarness } from "./helpers/production-harness.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import {
  emptyReferences, getRequestRow, insertQueuedRequest, saveAssistantMessage, storeCommandReceipt,
} from "../src/server/agent/conversation-store.js";
import { withStandaloneApproval } from "../src/server/agent/creative-work.js";
import { StudioAccountsStore } from "../src/server/agent/studio-accounts.js";
import { createPasswordHash } from "../src/server/auth.js";

async function seeded(): Promise<{ db: AgentDatabase; directory: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-db-index-"));
  const db = openAgentDatabase(directory);
  db.prepare(`INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
    VALUES ('conv-1', 'owner-1', 't', 1, 'pi-1', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z')`).run();
  return { db, directory };
}

function plans(db: AgentDatabase, sql: string, args: unknown[] = []): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(row => row.detail).join("\n");
}

function applyHistoricalMigrations(db: AgentDatabase, throughVersion: number, appliedAt: string): void {
  db.exec("CREATE TABLE agent_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const record = db.prepare("INSERT INTO agent_schema_migrations(version, applied_at) VALUES (?, ?)");
  for (const migration of MIGRATIONS.filter(m => m.version <= throughVersion)) {
    if (migration.foreignKeys === "off") db.pragma("foreign_keys = OFF");
    db.transaction(() => {
      for (const statement of migration.statements) db.exec(statement);
      migration.data?.(db);
      record.run(migration.version, appliedAt);
    })();
    if (migration.foreignKeys === "off") db.pragma("foreign_keys = ON");
  }
}

test("NEW-02/06 v33 账号身份、修订与原命令回执迁移到 v34", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-accounts-v33-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = "2026-11-22T00:00:00.000Z", old = openAgentDatabase(directory);
  const password = "original-account-fixture";
  const hash = createPasswordHash(password);
  const metadata = { username: "member", role: "creator" as const, commandId: "old-create", expectedRevision: 1 };
  old.transaction(() => {
    old.exec("DROP TABLE studio_account_settings; ALTER TABLE studio_users DROP COLUMN disabled_at; ALTER TABLE studio_users DROP COLUMN session_version");
    old.prepare("DELETE FROM agent_schema_migrations WHERE version=34").run();
    const add = old.prepare("INSERT INTO studio_users VALUES(?,?,?,?)");
    add.run("admin", "admin", "admin", hash);
    add.run("usr-member", "member", "creator", hash);
    storeCommandReceipt(old, now, { ownerId: "admin", operation: "createStudioAccount", targetId: "team", commandId: metadata.commandId }, metadata, {
      revision: 2, accounts: [{id: "admin", username: "admin", role: "admin"}, {id: "usr-member", username: "member", role: "creator"}],
    });
  })();
  old.close();
  const db = openAgentDatabase(directory);
  t.after(() => db.close());
  const store = new StudioAccountsStore(db, () => now);
  assert.equal(store.list().revision, 3);
  assert.equal(store.find("member")?.sessionVersion, 0);
  const updated = await store.update("admin", "member", { commandId: "rotate", expectedRevision: 3, password: "updated-account-fixture" }, () => true);
  assert.equal(updated.revision, 4);
  const oldReceipt = await store.create("admin", { ...metadata, password }, () => true);
  assert.equal(oldReceipt.revision, 2);
  assert.deepEqual(oldReceipt.accounts[1], { id: "usr-member", username: "member", role: "creator", disabledAt: null });
  assert.equal(store.list().revision, 4);
  await assert.rejects(store.create("admin", { ...metadata, password: "updated-account-fixture" }, () => true), { code: "IDEMPOTENCY_CONFLICT" });
});

test("CAP-07 v32 迁移只把未结算的供应商尝试排队，并命中三个索引（仅重放 v33、v34）", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-ledger-v32-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const time = "2026-11-01T12:00:00.000Z";
  async function finishRun(harness: ReturnType<typeof productionHarness>) {
    try {
      const runId = harness.accept().run.id;
      const state = harness.db.prepare("SELECT state FROM production_runs WHERE id=?").pluck();
      for (let i = 0; i < 6 && state.get(runId) !== "succeeded"; i++) await harness.worker.pollOnce();
      assert.equal(state.get(runId), "succeeded");
      const attempts = harness.db.prepare("SELECT id FROM production_attempts WHERE run_id=?").pluck().all(runId);
      assert.equal(attempts.length, 1);
      return { run_id: runId, attempt_id: attempts[0] };
    } finally {
      await harness.close();
    }
  }
  const settled = await finishRun(productionHarness(directory, time, undefined, false, { owner: "creator-2", conversation: "invoice-2" }));
  const pending = await finishRun(productionHarness(directory, time, undefined, false, { owner: "creator-1", conversation: "invoice-1", billing: null }));
  const queueSql = "SELECT q.attempt_id, a.run_id FROM pending_reconciliation q LEFT JOIN production_attempts a ON a.id=q.attempt_id";
  const old = new Database(path.join(directory, "agent.db"));
  try {
    assert.deepEqual(old.prepare(queueSql).all(), [pending]);
    // 两条运行由当前 worker 写入。夹具只撤销 v33、v34 的对象，后续版本的迁移记录须保留。
    old.transaction(() => old.exec(`
      DROP INDEX production_attempts_provider_task;
      DROP INDEX production_runs_budget_owner;
      DROP TABLE pending_reconciliation;
      DROP TABLE budget_policies;
      DROP TABLE studio_account_settings;
      DROP TABLE studio_users;
      ALTER TABLE production_attempts DROP COLUMN usage_json;
      DELETE FROM agent_schema_migrations WHERE version IN (33, 34);
    `))();
  } finally {
    old.close();
  }
  const db = openAgentDatabase(directory);
  t.after(() => db.close());
  assert.deepEqual(db.prepare(queueSql).all(), [pending]);
  assert.deepEqual(db.prepare("SELECT id, owner_id FROM conversations ORDER BY id").all(), [
    { id: "invoice-1", owner_id: "creator-1" }, { id: "invoice-2", owner_id: "creator-2" },
  ]);
  assert.deepEqual(db.prepare(`SELECT r.id AS run_id, a.id AS attempt_id, r.owner_id, r.conversation_id, r.state, a.billing_final
    FROM production_runs r LEFT JOIN production_attempts a ON a.run_id=r.id ORDER BY r.conversation_id`).all(), [
    { ...pending, owner_id: "creator-1", conversation_id: "invoice-1", state: "succeeded", billing_final: 0 },
    { ...settled, owner_id: "creator-2", conversation_id: "invoice-2", state: "succeeded", billing_final: 1 },
  ]);
  for (const [sql, params, index] of [
    ["SELECT attempt_id FROM pending_reconciliation WHERE due_at<=? ORDER BY due_at", [time], "pending_reconciliation_due"],
    ["SELECT id FROM production_attempts WHERE provider_task_id=?", ["task"], "production_attempts_provider_task"],
    ["SELECT id FROM production_runs WHERE owner_id=? AND proposal_id IS NOT NULL AND created_at>=?", ["creator-1", time], "production_runs_budget_owner"],
  ] as const) {
    const plan = plans(db, sql, [...params]);
    assert.match(plan, new RegExp(`SEARCH .* USING (?:COVERING )?INDEX ${index}\\b`), plan);
    t.diagnostic(plan);
  }
});

function insertReviewConfirmation(db: AgentDatabase, row: {
  id: string; scope: "work_item" | "standalone_artifact"; action: string; subjectJson: string;
  workId?: string | null; groupId?: string | null; itemId?: string | null;
}): void {
  db.prepare(`INSERT INTO work_review_confirmations(id, owner_id, conversation_id, subject_scope, work_id, group_id, item_id, action, subject_json, source_kind, source_id, created_at)
    VALUES (?, 'owner-1', 'conv-1', ?, ?, ?, ?, ?, ?, 'user_message', ?, ?)`).run(
    row.id, row.scope, row.workId ?? null, row.groupId ?? null, row.itemId ?? null, row.action, row.subjectJson, `${row.id}-msg`, `2026-11-20T00:00:0${row.id.length % 10}.000Z`);
}

// 审计第二阶段：确认表 subject_json 内嵌键的等值查找此前是全表 json_extract 扫描；
// 迁移 v26 的表达式索引必须让这些热查询真正走上索引（EXPLAIN QUERY PLAN 可证）。
test("确认表 revisionId/artifactId 表达式索引被热查询使用", async t => {
  const { db, directory } = await seeded();
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });

  // 独立稿审批（creative-work.ts withStandaloneApproval）。
  const standaloneSql = `SELECT id, subject_json, created_at FROM work_review_confirmations
    WHERE subject_scope = 'standalone_artifact' AND action = 'approve' AND json_extract(subject_json, '$.artifactId') = ?
    ORDER BY rowid DESC LIMIT 1`;
  assert.match(plans(db, standaloneSql, ["artifact-1"]), /work_review_confirmations_standalone_artifact/,
    "独立稿审批查询应使用部分表达式索引");

  // listLibrary 的 finalize_video 去重关联子查询（agent-service.ts）。
  const librarySql = `SELECT rowid AS pos, conversation_id, work_id, subject_json FROM work_review_confirmations
    WHERE owner_id = ? AND subject_scope = 'work_item' AND action = 'finalize_video'
      AND rowid = (SELECT MIN(f2.rowid) FROM work_review_confirmations f2
                   WHERE f2.owner_id = work_review_confirmations.owner_id AND f2.action = 'finalize_video'
                     AND json_extract(f2.subject_json, '$.revisionId') = json_extract(work_review_confirmations.subject_json, '$.revisionId'))`;
  assert.match(plans(db, librarySql, ["owner-1"]), /work_review_confirmations_revision/,
    "listLibrary 关联子查询应使用 revisionId 表达式索引");

  // stage 确认表的同形子查询。
  const stageSql = `SELECT rowid FROM work_stage_confirmations
    WHERE rowid = (SELECT MIN(f2.rowid) FROM work_stage_confirmations f2
                   WHERE json_extract(f2.subject_json, '$.revisionId') = json_extract(work_stage_confirmations.subject_json, '$.revisionId'))`;
  assert.match(plans(db, stageSql), /work_stage_confirmations_revision/,
    "stage 确认子查询应使用 revisionId 表达式索引");
});

test("withStandaloneApproval 语义不变：同稿多次审批取最新一条", async t => {
  const { db, directory } = await seeded();
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });

  insertReviewConfirmation(db, { id: "c-old", scope: "standalone_artifact", action: "approve",
    subjectJson: JSON.stringify({ kind: "artifact_revision", artifactId: "artifact-1", revisionId: "rev-old" }) });
  insertReviewConfirmation(db, { id: "c-new", scope: "standalone_artifact", action: "approve",
    subjectJson: JSON.stringify({ kind: "artifact_revision", artifactId: "artifact-1", revisionId: "rev-new" }) });
  insertReviewConfirmation(db, { id: "c-other", scope: "standalone_artifact", action: "approve",
    subjectJson: JSON.stringify({ kind: "artifact_revision", artifactId: "artifact-2", revisionId: "rev-x" }) });

  const approved = withStandaloneApproval(db, { kind: "script", workId: null, id: "artifact-1" } as never);
  assert.equal(approved.standaloneApproval?.revisionId, "rev-new");
  const unapproved = withStandaloneApproval(db, { kind: "script", workId: null, id: "artifact-3" } as never);
  assert.equal(unapproved.standaloneApproval, undefined);
});

test("ISS-09 五个热查询走索引；万行库快照和助手落库、五千文件清扫实测", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-index-throughput-"));
  const app = await assembleOfflineAgent({ dataDir: directory, uiOrigin: "http://127.0.0.1:4399" });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const db = app.database, owner = "local-owner", time = new Date().toISOString();
  const c = app.service.createConversation(owner, { commandId: "measure", title: "长会话索引" }).conversation.id;
  const blobs = new ProductionBlobs(db, directory, () => time);
  for (const [sql, args, index] of [
    ["SELECT * FROM production_blobs WHERE owner_id=? AND conversation_id=? AND digest=?", [owner,c,"d"], "idx_production_blobs_scope_digest"],
    ["SELECT 1 FROM production_blobs WHERE digest=?", ["d"], "idx_production_blobs_digest"],
    ["SELECT DISTINCT proposal_id FROM tool_invocations WHERE request_id=? AND proposal_id IS NOT NULL", ["req-last"], "idx_tool_invocations_request"],
    ["SELECT id FROM material_search_batches WHERE request_id=? ORDER BY created_at,rowid", ["req-last"], "idx_material_search_batches_request"],
    ["SELECT id,artifact_id FROM artifact_revisions WHERE run_id=?", ["run-last"], "idx_artifact_revisions_run"],
  ] as const) {
    const plan = plans(db, sql, [...args]);
    assert.match(plan, new RegExp(`SEARCH .*USING (?:COVERING )?INDEX ${index}`), plan);
    t.diagnostic(plan.replaceAll("\n", " / "));
  }
  assert.match(plans(db, "SELECT DISTINCT digest FROM production_blobs"), /USING COVERING INDEX idx_production_blobs_digest/);
  assert.match(plans(db, "SELECT id FROM production_blobs WHERE owner_id=? AND created_at<? AND purged_at IS NULL", [owner,time]), /SEARCH .*USING INDEX production_blobs_live_owner_age/);
  assert.match(plans(db, "SELECT 1 FROM production_blobs WHERE digest=? AND purged_at IS NULL LIMIT 1", ["d"]), /SEARCH .*USING (?:COVERING )?INDEX production_blobs_live_digest/);
  const putArt = db.prepare(`INSERT INTO artifacts(id,owner_id,conversation_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
    VALUES (?,?,?,'稿件','script',?,100,?,?,?)`);
  const putRev = db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,request_id,run_id,digest,content_json,created_at) VALUES (?,?,?,?,?,?,?,?)");
  const putTool = db.prepare(`INSERT INTO tool_invocations(owner_id,request_id,tool_call_id,tool_name,args_digest,args_json,state,created_at,updated_at)
    VALUES (?,?,?,'read_artifact','d','{}','committed',?,?)`);
  const putBlob = db.prepare("INSERT INTO production_blobs(id,owner_id,conversation_id,digest,mime_type,size_bytes,created_at) VALUES (?,?,?,?,'application/octet-stream',?,?)");
  const content = JSON.stringify({ format: "markdown", text: "万行库实测" });
  const files: string[] = [];
  db.transaction(() => {
    for (let i = 0; i < 10000; i++) {
      const art = `art-${Math.floor(i / 100)}`, no = i % 100 + 1, req = `req-${i}`;
      if (no === 1) putArt.run(art, owner, c, `rev-${i + 99}`, i + 1, time, time);
      const bytes = Buffer.from(`素材-${i}`);
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (i < 4998) { writeFileSync(blobs.filePath(digest), bytes); files.push(digest); }
      putRev.run(`rev-${i}`, art, no, req, `run-${i}`, digest, content, time);
      putTool.run(owner, req, `call-${i}`, time, time);
      putBlob.run(`blob-${i}`, owner, c, digest, bytes.length, time);
    }
  })();
  for (const table of ["tool_invocations", "artifact_revisions", "production_blobs"]) {
    assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 10000);
  }
  const addRequest = (i: number) => {
    insertQueuedRequest(db, time, { id: `req-${i}`, conversationId: c, ownerId: owner, commandId: `c-${i}`, text: "保存",
      target: null, skillId: null, modelId: null, queueSeq: i + 1, messageId: `input-${i}` });
    return getRequestRow(db, owner, `req-${i}`)!;
  };
  const snapshotMs: number[] = [], saveMs: number[] = [];
  // 2 次预热 + 100 个同负载真实样本，使 nearest-rank P95 对应第 95 百分位而非 10 样本下的最大值。
  for (let i = 0; i < 102; i++) {
    const request = addRequest(i);
    const begin = performance.now();
    const page = app.service.snapshot(owner, c);
    const middle = performance.now();
    db.transaction(() => saveAssistantMessage(db, time, request, "已核对", "completed"))();
    const end = performance.now();
    assert.equal(page.artifacts.items.length, 50);
    assert.equal(db.prepare("SELECT text FROM messages WHERE request_id=?").pluck().get(request.id), "已核对");
    if (i >= 2) { snapshotMs.push(middle - begin); saveMs.push(end - middle); }
  }
  assert.equal(snapshotMs.length, 100);
  assert.equal(saveMs.length, 100);
  const orphan = blobs.filePath("e".repeat(64)), fresh = blobs.filePath("f".repeat(64));
  writeFileSync(orphan, "old"); writeFileSync(fresh, "new");
  utimesSync(orphan, new Date(0), new Date(0));
  const start = performance.now();
  const deleted = await blobs.sweepOrphans();
  const sweepMs = performance.now() - start;
  assert.deepEqual(deleted, { files: 1, bytes: 3 });
  assert.equal(existsSync(orphan), false);
  assert.ok(existsSync(fresh) && existsSync(blobs.filePath(files[0]!)));
  const p95 = (values: number[]) => [...values].sort((a,b) => a-b)[Math.ceil(0.95 * values.length) - 1]!;
  const max = (values: number[]) => values.reduce((a, b) => Math.max(a, b), 0);
  const snapshotP95Ms = p95(snapshotMs), snapshotMaxMs = max(snapshotMs);
  const saveP95Ms = p95(saveMs), saveMaxMs = max(saveMs);
  t.diagnostic(JSON.stringify({
    rowsPerTable: 10000, diskFiles: 5000,
    snapshotP95Ms, snapshotMaxMs, saveP95Ms, saveMaxMs,
    snapshotMs, saveMs, sweepMs,
  }));
  assert.ok(snapshotP95Ms < 5, `快照 P95 ${snapshotP95Ms} ms (max ${snapshotMaxMs} ms)`);
  assert.ok(saveP95Ms < 5, `助手落库 P95 ${saveP95Ms} ms (max ${saveMaxMs} ms)`);
  assert.ok(sweepMs < 50, `5000 个真实文件扫描耗时 ${sweepMs} ms`);
});

test("ISS-12 v27 历史导入、工具与显式交付的来源按修订身份回填", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-origin-v27-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const old = new Database(path.join(directory, "agent.db"));
  const now = "2026-11-22T00:00:00.000Z";
  applyHistoricalMigrations(old, 27, now);
  old.prepare("INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES ('c','o','旧稿',1,'pi',?,?)").run(now, now);
  insertQueuedRequest(old, now, { id: "req-1", ownerId: "o", conversationId: "c", commandId: "cmd", text: "旧稿",
    skillId: null, target: null, modelId: null, queueSeq: 1, messageId: "user" });
  const categories = ["import","project","dub","delivery","run","regular"];
  const refs = categories.map(id => ({ artifactId: "art-" + id, revisionId: id }));
  for (const [i,ref] of refs.entries()) {
    old.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,created_seq,created_at,updated_at) VALUES (?,'c','o','稿件','audio',?,?,?)")
      .run(ref.artifactId, i + 1, now, now);
    const content = i === 1 ? { format: "project" } : i < 4 ? { format: "media", dub: {} } : { format: "markdown" };
    old.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,request_id,run_id,digest,content_json,created_at) VALUES (?,?,1,'req-1',?,'same',?,?)")
      .run(ref.revisionId, ref.artifactId, i === 4 ? "run-1" : null, JSON.stringify(content), now);
  }
  old.prepare("INSERT INTO request_deliveries VALUES ('req-1','d','rc',?,?)").run(JSON.stringify({ revisions: [refs[3]] }), now);
  const insert = old.prepare(`INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,library_selections_json,created_seq,created_at,updated_at)
    VALUES (?,'c','o','req-1',?,'chat','completed','原文',?,?,?,?,?)`);
  insert.run("user","user",JSON.stringify({ artifacts: [refs[0]] }),"[]",1,now,now);
  insert.run("assistant","assistant",JSON.stringify({ artifacts: refs, materialBatchIds: ["kept"] }),null,2,now,now);
  old.close();
  const db = openAgentDatabase(directory);
  t.after(() => db.close());
  assert.deepEqual(db.prepare("SELECT origin_kind FROM artifact_revisions ORDER BY rowid").pluck().all(),
    ["library_import","tool_auxiliary","tool_auxiliary","delivered","production_output","delivered"]);
  const row = db.prepare("SELECT references_json,text,revision FROM messages WHERE id='assistant'").get() as { references_json: string; text: string; revision: number };
  assert.deepEqual(JSON.parse(row.references_json), { artifacts: refs.slice(3), materialBatchIds: ["kept"] });
  assert.equal(row.text, "原文"); assert.equal(row.revision, 2);
  assert.deepEqual(JSON.parse(db.prepare("SELECT references_json FROM messages WHERE id='user'").pluck().get() as string).artifacts, [refs[0]]);
  assert.match(plans(db, "SELECT id FROM artifact_revisions WHERE request_id=? AND origin_kind IN ('delivered','production_output') ORDER BY rowid", ["req-1"]), /artifact_revisions_request/);
});

test("v37 迁移建立 8 个二级与部分索引，并被热查询命中", async t => {
  const { db, directory } = await seeded();
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  const existing = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").pluck().all() as string[]),
  );
  const expectedIndexes = [
    "idx_works_conv",
    "idx_works_owner",
    "idx_prod_ops_output_blob",
    "idx_revision_blob_links_blob",
    "idx_material_candidates_blob",
    "idx_prod_runs_active",
    "idx_ledger_obs_unapplied",
    "idx_proposals_ready_expires",
  ] as const;
  for (const name of expectedIndexes) {
    assert.ok(existing.has(name), `缺少索引 ${name}`);
  }
  const now = "2026-11-20T00:00:00.000Z";
  for (const [sql, args, index] of [
    ["SELECT id FROM works WHERE conversation_id=?", ["conv-1"], "idx_works_conv"],
    ["SELECT id FROM works WHERE owner_id=?", ["owner-1"], "idx_works_owner"],
    ["SELECT run_id FROM production_operations WHERE output_blob_id=?", ["blob-1"], "idx_prod_ops_output_blob"],
    ["SELECT revision_id FROM revision_blob_links WHERE blob_id=?", ["blob-1"], "idx_revision_blob_links_blob"],
    ["SELECT id FROM material_candidates WHERE imported_blob_id=?", ["blob-1"], "idx_material_candidates_blob"],
    ["SELECT id FROM production_runs WHERE state NOT IN ('succeeded','failed','cancelled') AND (lease_until IS NULL OR lease_until<=?)", [now], "idx_prod_runs_active"],
    ["SELECT attempt_id FROM ledger_observations WHERE applied=0", [], "idx_ledger_obs_unapplied"],
    ["SELECT id FROM proposals WHERE state='ready' AND expires_at<=?", [now], "idx_proposals_ready_expires"],
  ] as const) {
    const plan = plans(db, sql, [...args]);
    assert.ok(plan.includes(index), `${sql} 应命中 ${index}，实际计划：\n${plan}`);
  }
  assert.equal(db.pragma("synchronous", { simple: true }), 2, "保留 synchronous = FULL");
  assert.equal(db.pragma("temp_store", { simple: true }), 2, "temp_store = MEMORY");
  assert.equal(db.pragma("cache_size", { simple: true }), -16000, "cache_size = -16000");
});

test("v38 迁移建立运行批量与定稿覆盖索引、启用 mmap_size，并消除 run_id 全表扫描与排序", async t => {
  const { db, directory } = await seeded();
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  const existing = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").pluck().all() as string[]),
  );
  const expectedIndexes = [
    "idx_artifact_revisions_run",
    "idx_production_attempts_run_ord",
    "idx_production_operations_run",
    "idx_work_confirmations_finalize",
  ] as const;
  for (const name of expectedIndexes) {
    assert.ok(existing.has(name), `缺少 v38 索引 ${name}`);
  }
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 38").pluck().get(),
    1,
    "已记录迁移版本 v38",
  );

  const singleRevPlan = plans(db, "SELECT artifact_id, id FROM artifact_revisions WHERE run_id=?", ["run-1"]);
  assert.ok(singleRevPlan.includes("idx_artifact_revisions_run"), `单 run 修订查询应命中 idx_artifact_revisions_run：\n${singleRevPlan}`);
  assert.ok(!singleRevPlan.includes("SCAN artifact_revisions"), `不应全表扫描 artifact_revisions：\n${singleRevPlan}`);

  const batchRevPlan = plans(
    db,
    "SELECT run_id, artifact_id, id FROM artifact_revisions WHERE run_id IS NOT NULL AND run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid",
    [JSON.stringify(["run-1", "run-2"])],
  );
  assert.ok(batchRevPlan.includes("idx_artifact_revisions_run"), `批量修订查询应命中 idx_artifact_revisions_run：\n${batchRevPlan}`);
  assert.ok(!batchRevPlan.includes("SCAN artifact_revisions"), `批量查询不应全表扫描 artifact_revisions：\n${batchRevPlan}`);

  const attemptsPlan = plans(db, "SELECT * FROM production_attempts WHERE run_id=? ORDER BY ordinal, rowid", ["run-1"]);
  assert.ok(attemptsPlan.includes("idx_production_attempts_run_ord"), `尝试查询应命中 idx_production_attempts_run_ord：\n${attemptsPlan}`);
  assert.ok(!attemptsPlan.includes("USE TEMP B-TREE FOR ORDER BY"), `尝试查询不应触发临时排序：\n${attemptsPlan}`);

  const opsPlan = plans(db, "SELECT * FROM production_operations WHERE run_id=? ORDER BY rowid", ["run-1"]);
  assert.ok(opsPlan.includes("idx_production_operations_run"), `操作查询应命中 idx_production_operations_run：\n${opsPlan}`);
  assert.ok(!opsPlan.includes("USE TEMP B-TREE FOR ORDER BY"), `操作查询不应触发临时排序：\n${opsPlan}`);

  const finalizePlan = plans(
    db,
    "SELECT item_id, subject_json FROM work_review_confirmations WHERE owner_id=? AND subject_scope='work_item' AND work_id=? AND action='finalize_video' ORDER BY created_at ASC, rowid ASC",
    ["owner-1", "work-1"],
  );
  assert.ok(finalizePlan.includes("idx_work_confirmations_finalize"), `作品定稿查询应命中 idx_work_confirmations_finalize：\n${finalizePlan}`);
  assert.ok(!finalizePlan.includes("USE TEMP B-TREE FOR ORDER BY"), `作品定稿查询不应触发临时排序：\n${finalizePlan}`);

  assert.equal(db.pragma("journal_mode", { simple: true }), "wal", "保留 WAL");
  assert.equal(db.pragma("synchronous", { simple: true }), 2, "保留 synchronous = FULL");
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1, "保留 foreign_keys = ON");
  assert.equal(db.pragma("temp_store", { simple: true }), 2, "保留 temp_store = MEMORY");
  assert.equal(db.pragma("cache_size", { simple: true }), -16000, "保留 cache_size = -16000");
  assert.equal(db.pragma("mmap_size", { simple: true }), 67108864, "启用 64 MiB mmap_size");
});

test("v39 旧库升级 v40 后可为原请求保存回合诊断，重开仍可读取", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-diagnostics-v39-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = "2026-11-22T00:00:00.000Z";
  const old = new Database(path.join(directory, "agent.db"));
  try {
    applyHistoricalMigrations(old, 39, now);
    assert.equal(old.prepare("SELECT MAX(version) FROM agent_schema_migrations").pluck().get(), 39);
    assert.deepEqual(old.prepare("SELECT name FROM sqlite_master WHERE name='turn_diagnostics'").all(), []);
    old.prepare(`INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
      VALUES ('conv-39', 'owner-39', '旧会话', 1, 'pi-39', ?, ?)`).run(now, now);
    const input = { conversationId: "conv-39", ownerId: "owner-39", text: "旧请求", target: null };
    // 按 v39 历史表形状直接写入消息（不含 v44 的 instruction_facts_json 列），不依赖新版 insertMessage。
    old.prepare(`INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, target_json,
      references_json, feedback_json, library_selections_json, review_context_json, review_confirmation_json, uploads_json, created_seq, created_at, updated_at)
      VALUES ('msg-39', 'conv-39', 'owner-39', 'req-39', 'user', 'chat', 'queued', 1, '旧请求', NULL,
        ?, NULL, NULL, NULL, NULL, NULL, 1, ?, ?)`).run(JSON.stringify(emptyReferences()), now, now);
    insertQueuedRequest(old, now, { ...input, id: "req-39", commandId: "cmd-39", messageId: "msg-39",
      skillId: null, modelId: null, queueSeq: 1 });
  } finally {
    old.close();
  }

  const clientJson = JSON.stringify({ source: "submitted", clientTtftMs: 12, submitToAckMs: 2, ackToFirstDeltaMs: 8,
    streamOpenToFirstDeltaMs: 8, deltaToPaintMs: 2, firstBatchChars: 1 });
  const upgraded = openAgentDatabase(directory);
  try {
    assert.equal(upgraded.prepare("SELECT count(*) FROM agent_schema_migrations WHERE version=40").pluck().get(), 1,
      "升级后应有一条 v40 迁移记录");
    upgraded.prepare(`INSERT INTO turn_diagnostics(request_id, conversation_id, owner_id, client_json, created_at, updated_at)
      SELECT id, conversation_id, owner_id, ?, ?, ? FROM requests WHERE id='req-39'`).run(clientJson, now, now);
  } finally {
    upgraded.close();
  }

  const db = openAgentDatabase(directory);
  try {
    assert.deepEqual(db.prepare(`SELECT c.title, r.text, m.text AS message_text, d.client_json FROM turn_diagnostics d
      JOIN requests r ON r.id=d.request_id JOIN conversations c ON c.id=d.conversation_id
      JOIN messages m ON m.id=r.message_id AND m.request_id=r.id
      WHERE d.request_id='req-39' AND d.conversation_id='conv-39' AND d.owner_id='owner-39'`).get(),
      { title: "旧会话", text: "旧请求", message_text: "旧请求", client_json: clientJson });
    assert.match(plans(db, "SELECT request_id FROM turn_diagnostics WHERE conversation_id=? ORDER BY created_at DESC", ["conv-39"]),
      /\bidx_turn_diagnostics_conv_created\b/);
  } finally {
    db.close();
  }
});
