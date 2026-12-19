import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { MIGRATIONS, openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import {
  emptyReferences,
  getMessageRow,
  insertMessage,
  rowToMessage,
  saveAssistantMessage,
  type MessageRow,
} from "../src/server/agent/conversation-store.js";
import {
  buildInstructionFacts,
  INSTRUCTION_FACTS_PARSER_VERSION,
  readInstructionFacts,
  type InstructionFacts,
} from "../src/server/agent/instruction-facts.js";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { digestOf } from "../src/server/agent/util.js";

function applyMigrationsThrough(db: AgentDatabase, maxVersion: number, appliedAt: string): void {
  db.exec("CREATE TABLE agent_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO agent_schema_migrations(version, applied_at) VALUES (?, ?)");
  for (const migration of MIGRATIONS.filter(m => m.version <= maxVersion)) {
    if (migration.foreignKeys === "off") db.pragma("foreign_keys = OFF");
    db.transaction(() => {
      for (const statement of migration.statements) db.exec(statement);
      migration.data?.(db);
      insert.run(migration.version, appliedAt);
    })();
    if (migration.foreignKeys === "off") db.pragma("foreign_keys = ON");
  }
}

function explainQueryPlan(db: AgentDatabase, sql: string, args: unknown[] = []): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
    .map(row => row.detail)
    .join("\n");
}

function insertHistoricalV43Message(
  db: AgentDatabase,
  now: string,
  row: {
    id: string;
    conversationId: string;
    ownerId: string;
    role: "user" | "assistant" | "system_notice";
    text: string;
    createdSeq: number;
  },
): void {
  db.prepare(
    `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, target_json,
      references_json, feedback_json, library_selections_json, review_context_json, review_confirmation_json, uploads_json, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, 'chat', 'completed', 1, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
  ).run(row.id, row.conversationId, row.ownerId, row.role, row.text, JSON.stringify(emptyReferences()), row.createdSeq, now, now);
}

describe("指令授权事实冻结、安全读与 v44 迁移补录", () => {
  it("buildInstructionFacts 与 readInstructionFacts 冻结 v1 字段、严格校验原文摘要与不变量，不重算历史冻结值", () => {
    const fullFilmText = "继续制作刚才上传的品牌导览，全权交给你做成一条约90秒的完整成片，配音和同步字幕都一起搞定。";
    const fullFacts = buildInstructionFacts(fullFilmText);
    assert.equal(fullFacts.parserVersion, INSTRUCTION_FACTS_PARSER_VERSION);
    assert.equal(fullFacts.textDigest, digestOf(fullFilmText));
    assert.equal(fullFacts.delegated, true);
    assert.equal(fullFacts.targetDurationSeconds, 90);
    assert.equal(fullFacts.requiresSubtitles, true);
    assert.equal(fullFacts.recentUploadBackReference, true);
    assert.equal(fullFacts.cancelOrDefer, false);
    assert.equal(fullFacts.explicitInstructionChange, false);
    assert.equal(fullFacts.pureStatusInquiry, false);
    assert.equal(fullFacts.subtitleGoal, "blocked");
    assert.deepEqual(
      readInstructionFacts({ text: fullFilmText, instruction_facts_json: JSON.stringify(fullFacts) }),
      fullFacts,
    );

    const subtitleOnlyText = "请给这段音频生成一版中文字幕草稿，保留原话，给我校对。";
    const subtitleOnly = buildInstructionFacts(subtitleOnlyText);
    assert.equal(subtitleOnly.subtitleGoal, "positive");
    assert.equal(subtitleOnly.delegated, false);
    assert.equal(subtitleOnly.targetDurationSeconds, null);

    // 保留基线 b0cab7f 原有严格正向证明行为：未命中的修饰表达维持 blocked，绝不放宽原正则
    assert.equal(buildInstructionFacts("请根据这段配音生成同步字幕草稿，给我自己校对即可").subtitleGoal, "blocked");

    assert.equal(buildInstructionFacts("不要剪辑也不要重新配音").subtitleGoal, "compatible");
    assert.equal(buildInstructionFacts("现在进度怎么样了？").pureStatusInquiry, true);
    assert.equal(buildInstructionFacts("现在进度怎么样了？").cancelOrDefer, false);
    assert.equal(buildInstructionFacts("先停一下，不要自动剪辑").cancelOrDefer, true);
    assert.equal(buildInstructionFacts("先停一下，不要自动剪辑").pureStatusInquiry, false);
    assert.equal(buildInstructionFacts("把配乐换成轻快钢琴").explicitInstructionChange, true);

    // 区分冻结值与今天重新运行规则的值：readInstructionFacts 只信冻结 JSON，绝不按原文重算放行
    const frozenDeny: InstructionFacts = {
      ...fullFacts,
      delegated: false,
      targetDurationSeconds: null,
      requiresSubtitles: false,
    };
    const readFrozen = readInstructionFacts({ text: fullFilmText, instruction_facts_json: JSON.stringify(frozenDeny) });
    assert.deepEqual(readFrozen, frozenDeny);
    assert.equal(readFrozen?.delegated, false);

    // 合法边界值：1 秒与 120 秒均放行
    for (const edgeSec of [1, 120]) {
      const edgeFacts: InstructionFacts = { ...fullFacts, delegated: true, targetDurationSeconds: edgeSec };
      assert.equal(
        readInstructionFacts({ text: fullFilmText, instruction_facts_json: JSON.stringify(edgeFacts) })?.targetDurationSeconds,
        edgeSec,
      );
    }

    // 各类非法/损坏/篡改/未知版本/v1 不可能组合一律返回 null
    const invalidJsonCases: Array<{ label: string; text: string; json: string | null }> = [
      { label: "NULL", text: fullFilmText, json: null },
      { label: "空串", text: fullFilmText, json: "   " },
      { label: "坏 JSON", text: fullFilmText, json: "{broken" },
      { label: "数组 JSON", text: fullFilmText, json: "[]" },
      { label: "未知版本 2", text: fullFilmText, json: JSON.stringify({ ...fullFacts, parserVersion: 2 }) },
      { label: "未知版本 0", text: fullFilmText, json: JSON.stringify({ ...fullFacts, parserVersion: 0 }) },
      { label: "字符串版本", text: fullFilmText, json: JSON.stringify({ ...fullFacts, parserVersion: "1" }) },
      { label: "篡改原文（加空格）", text: `${fullFilmText} `, json: JSON.stringify(fullFacts) },
      { label: "篡改原文（换字）", text: fullFilmText.replace("90秒", "60秒"), json: JSON.stringify(fullFacts) },
      { label: "时长 0 越界", text: fullFilmText, json: JSON.stringify({ ...fullFacts, targetDurationSeconds: 0 }) },
      { label: "时长负数", text: fullFilmText, json: JSON.stringify({ ...fullFacts, targetDurationSeconds: -10 }) },
      { label: "时长 121 越界", text: fullFilmText, json: JSON.stringify({ ...fullFacts, targetDurationSeconds: 121 }) },
      { label: "时长非整数", text: fullFilmText, json: JSON.stringify({ ...fullFacts, targetDurationSeconds: 30.5 }) },
      { label: "未委托却带时长", text: fullFilmText, json: JSON.stringify({ ...fullFacts, delegated: false, targetDurationSeconds: 30 }) },
      { label: "停手与纯状态询问同时为真", text: fullFilmText, json: JSON.stringify({ ...fullFacts, cancelOrDefer: true, pureStatusInquiry: true }) },
      { label: "非法 subtitleGoal", text: fullFilmText, json: JSON.stringify({ ...fullFacts, subtitleGoal: "yes" }) },
      { label: "布尔类型错误", text: fullFilmText, json: JSON.stringify({ ...fullFacts, delegated: 1 }) },
    ];
    for (const c of invalidJsonCases) {
      assert.equal(readInstructionFacts({ text: c.text, instruction_facts_json: c.json }), null, `应拒绝：${c.label}`);
    }

    // 缺少任一必需字段均返回 null
    const requiredKeys = Object.keys(fullFacts) as Array<keyof InstructionFacts>;
    for (const key of requiredKeys) {
      const partial = { ...fullFacts } as Record<string, unknown>;
      delete partial[key];
      assert.equal(
        readInstructionFacts({ text: fullFilmText, instruction_facts_json: JSON.stringify(partial) }),
        null,
        `缺少字段 ${key} 应返回 null`,
      );
    }
  });

  it("v43 旧库升级 v44 显式分页补录旧 user 行、命中部分索引、不污染 stdout 且日志不含正文", async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "frame-facts-v43-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const now = "2026-12-19T12:00:00.000Z";
    const secretBody = "机密客户台词不可出现在任何补录日志中";

    const legacy = new Database(path.join(directory, "agent.db"));
    try {
      applyMigrationsThrough(legacy, 43, now);
      assert.equal(legacy.prepare("SELECT MAX(version) FROM agent_schema_migrations").pluck().get(), 43);
      legacy.prepare(
        `INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
         VALUES ('conv-legacy', 'owner-1', '旧库会话', 1, 'pi-legacy', ?, ?)`,
      ).run(now, now);

      // 写入 250 条 user 消息（超过单批 200 验证多批分页）+ assistant/system_notice 边界行
      legacy.transaction(() => {
        for (let i = 1; i <= 250; i++) {
          const text = i === 1
            ? `全权交给你做成一条30秒完整成片，同时生成同步字幕。${secretBody}`
            : i === 2
              ? "请给这段音频生成一版中文字幕草稿，保留原话，给我校对。"
              : `普通旧消息 #${i}`;
          insertHistoricalV43Message(legacy, now, {
            id: `msg-u-${String(i).padStart(4, "0")}`,
            conversationId: "conv-legacy",
            ownerId: "owner-1",
            role: "user",
            text,
            createdSeq: i,
          });
        }
        insertHistoricalV43Message(legacy, now, {
          id: "msg-a-0001",
          conversationId: "conv-legacy",
          ownerId: "owner-1",
          role: "assistant",
          text: "全权交给你做成一条30秒完整成片（助手回复绝不写入指令事实）",
          createdSeq: 251,
        });
        insertHistoricalV43Message(legacy, now, {
          id: "msg-s-0001",
          conversationId: "conv-legacy",
          ownerId: "owner-1",
          role: "system_notice",
          text: "系统通知绝不写入指令事实",
          createdSeq: 252,
        });
      })();
    } finally {
      legacy.close();
    }

    const stdoutCalls: string[] = [];
    const stderrCalls: string[] = [];
    t.mock.method(console, "log", (...args: unknown[]) => { stdoutCalls.push(args.map(String).join(" ")); });
    t.mock.method(console, "info", (...args: unknown[]) => { stdoutCalls.push(args.map(String).join(" ")); });
    t.mock.method(console, "error", (...args: unknown[]) => { stderrCalls.push(args.map(String).join(" ")); });

    const db = openAgentDatabase(directory);
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 44").pluck().get(),
        1,
        "升级后应有且仅有一条 v44 迁移记录",
      );
      const missingUser = db.prepare("SELECT COUNT(*) FROM messages WHERE role='user' AND instruction_facts_json IS NULL").pluck().get();
      assert.equal(missingUser, 0, "全部 250 条旧 user 消息应已分页补录");

      const nonUserFacts = db.prepare("SELECT COUNT(*) FROM messages WHERE role <> 'user' AND instruction_facts_json IS NOT NULL").pluck().get();
      assert.equal(nonUserFacts, 0, "assistant 与 system_notice 必须保持 NULL");

      const firstRow = getMessageRow(db, "owner-1", "msg-u-0001")!;
      const firstFacts = readInstructionFacts(firstRow);
      assert.ok(firstFacts);
      assert.equal(firstFacts.delegated, true);
      assert.equal(firstFacts.targetDurationSeconds, 30);
      assert.equal(firstFacts.requiresSubtitles, true);

      const secondRow = getMessageRow(db, "owner-1", "msg-u-0002")!;
      assert.equal(readInstructionFacts(secondRow)?.subtitleGoal, "positive");

      // 补录只写一次脱敏计数日志到 stderr，绝不写 stdout 且不含正文
      assert.equal(stdoutCalls.length, 0, "升级补录不得污染 stdout");
      assert.equal(stderrCalls.length, 1, "首次升级补录应只输出一次计数日志");
      assert.match(stderrCalls[0]!, /count=250\s+batches=2/);
      assert.ok(!stderrCalls[0]!.includes(secretBody), "补录日志绝不能包含消息正文");
      assert.ok(!stderrCalls[0]!.includes("msg-u-0001"), "补录日志绝不能泄露消息 ID");

      // 部分索引查询计划：严禁全表扫描或临时排序
      const plan = explainQueryPlan(
        db,
        "SELECT id, text FROM messages WHERE role = 'user' AND instruction_facts_json IS NULL ORDER BY id ASC LIMIT ?",
        [200],
      );
      assert.match(plan, /\bidx_messages_user_missing_instruction_facts\b/, `应命中部分索引：\n${plan}`);
      assert.ok(!plan.includes("USE TEMP B-TREE FOR ORDER BY"), `不应触发临时排序：\n${plan}`);
    } finally {
      db.close();
    }

    // 正常重开：部分索引为空，不应产生任何新的补录日志
    stderrCalls.length = 0;
    const reopened = openAgentDatabase(directory);
    try {
      assert.equal(stderrCalls.length, 0, "无缺失行时重开不应触发补录或日志");
    } finally {
      reopened.close();
    }
  });

  it("回滚到旧版写入后重升仅补录新增无值 user 行，绝不覆盖已有冻结值、未知版本或损坏值", async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "frame-facts-rollback-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const now = "2026-12-19T12:10:00.000Z";

    const initial = openAgentDatabase(directory);
    const delegatedText = "全权交给你做成一条60秒完整成片，配音和同步字幕一起做。";
    assert.equal(buildInstructionFacts(delegatedText).delegated, true, "基线规则对该文本应判为 true，用以区分冻结值 false");
    const frozenOverride = JSON.stringify({
      ...buildInstructionFacts(delegatedText),
      delegated: false,
      targetDurationSeconds: null,
      requiresSubtitles: false,
    });
    const futureVersionJson = JSON.stringify({
      ...buildInstructionFacts("未来版本冻结消息"),
      parserVersion: 99,
    });
    const corruptedJson = "{corrupted-facts";
    try {
      initial.prepare(
        `INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
         VALUES ('conv-rb', 'owner-1', '回滚重升验证', 1, 'pi-rb', ?, ?)`,
      ).run(now, now);
      insertMessage(initial, now, {
        id: "msg-frozen", conversationId: "conv-rb", ownerId: "owner-1", requestId: null,
        role: "user", kind: "chat", state: "completed", text: delegatedText, target: null,
        references: emptyReferences(), createdSeq: 1,
      });
      insertMessage(initial, now, {
        id: "msg-future", conversationId: "conv-rb", ownerId: "owner-1", requestId: null,
        role: "user", kind: "chat", state: "completed", text: "未来版本冻结消息", target: null,
        references: emptyReferences(), createdSeq: 2,
      });
      insertMessage(initial, now, {
        id: "msg-corrupt", conversationId: "conv-rb", ownerId: "owner-1", requestId: null,
        role: "user", kind: "chat", state: "completed", text: "损坏事实消息", target: null,
        references: emptyReferences(), createdSeq: 3,
      });
      // 模拟历史冻结不同语义、未来未知版本、损坏 JSON（均为非空已有值）
      initial.prepare("UPDATE messages SET instruction_facts_json=? WHERE id='msg-frozen'").run(frozenOverride);
      initial.prepare("UPDATE messages SET instruction_facts_json=? WHERE id='msg-future'").run(futureVersionJson);
      initial.prepare("UPDATE messages SET instruction_facts_json=? WHERE id='msg-corrupt'").run(corruptedJson);
    } finally {
      initial.close();
    }

    // 模拟回滚到 v43 旧二进制运行：agent_schema_migrations 仍为 44，但旧代码写入新行不填 instruction_facts_json
    const rolledBack = new Database(path.join(directory, "agent.db"));
    try {
      insertHistoricalV43Message(rolledBack, now, {
        id: "msg-rb-user",
        conversationId: "conv-rb",
        ownerId: "owner-1",
        role: "user",
        text: "请给这段音频生成一版中文字幕草稿，保留原话，给我校对。",
        createdSeq: 4,
      });
      insertHistoricalV43Message(rolledBack, now, {
        id: "msg-rb-assistant",
        conversationId: "conv-rb",
        ownerId: "owner-1",
        role: "assistant",
        text: "旧版助手消息",
        createdSeq: 5,
      });
    } finally {
      rolledBack.close();
    }

    const stderrCalls: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => { stderrCalls.push(args.map(String).join(" ")); });

    // 重新升回 v44：仅补录 msg-rb-user 这一条，绝不改写已有非空行与助手行
    const reupgraded = openAgentDatabase(directory);
    try {
      assert.equal(stderrCalls.length, 1);
      assert.match(stderrCalls[0]!, /count=1\s+batches=1/);

      assert.equal(getMessageRow(reupgraded, "owner-1", "msg-frozen")!.instruction_facts_json, frozenOverride);
      assert.equal(readInstructionFacts(getMessageRow(reupgraded, "owner-1", "msg-frozen")!)?.delegated, false);

      assert.equal(getMessageRow(reupgraded, "owner-1", "msg-future")!.instruction_facts_json, futureVersionJson);
      assert.equal(readInstructionFacts(getMessageRow(reupgraded, "owner-1", "msg-future")!), null, "未知版本必须保守返回 null，不得静默提权");

      assert.equal(getMessageRow(reupgraded, "owner-1", "msg-corrupt")!.instruction_facts_json, corruptedJson);
      assert.equal(readInstructionFacts(getMessageRow(reupgraded, "owner-1", "msg-corrupt")!), null, "损坏记录必须保守返回 null");

      const rbUser = getMessageRow(reupgraded, "owner-1", "msg-rb-user")!;
      assert.equal(readInstructionFacts(rbUser)?.subtitleGoal, "positive");
      assert.equal(getMessageRow(reupgraded, "owner-1", "msg-rb-assistant")!.instruction_facts_json, null);

      // 即使 v44 迁移记录被清除后重跑也幂等且不覆盖已有事实
      reupgraded.prepare("DELETE FROM agent_schema_migrations WHERE version = 44").run();
    } finally {
      reupgraded.close();
    }

    const replayed = openAgentDatabase(directory);
    try {
      assert.equal(replayed.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 44").pluck().get(), 1);
      assert.equal(getMessageRow(replayed, "owner-1", "msg-frozen")!.instruction_facts_json, frozenOverride);
      assert.equal(getMessageRow(replayed, "owner-1", "msg-future")!.instruction_facts_json, futureVersionJson);
    } finally {
      replayed.close();
    }
  });

  it("真实消息受理、插话（steer）、助手/系统通知边界、重启保持且绝不泄露到对外快照与事件", async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "frame-facts-live-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const app = await assembleOfflineAgent({ dataDir: directory, uiOrigin: "http://127.0.0.1:4397", media: { autoStart: false, delayMs: 0 } });
    let closed = false;
    const closeApp = async () => {
      if (closed) return;
      closed = true;
      await app.close();
    };
    t.after(closeApp);

    const conv = app.service.createConversation("local-owner", { commandId: "c-live", title: "受理验证" }).conversation;

    // 1) 首条普通用户消息进入执行中，期间发起插话（steer）
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    app.faux!.setResponses([
      async () => { entered(); await gate; return fauxAssistantMessage("收到并已完成。"); },
      fauxAssistantMessage("插话也已处理。"),
    ]);

    const first = await app.service.sendMessage("local-owner", conv.id, {
      commandId: "cmd-user-1",
      text: "请给这段音频生成一版中文字幕草稿，保留原话，给我校对。",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
    });
    await ready;

    const steer = await app.service.sendMessage("local-owner", conv.id, {
      commandId: "cmd-steer-1",
      text: "先停一下，不要自动剪辑",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "steer",
      steerRequestId: first.receipt.requestId,
    });
    release();

    for (let i = 0; i < 200 && app.service.snapshot("local-owner", conv.id).activeRequestId; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    // 补一条系统通知验证非 user 边界
    insertMessage(app.database, new Date().toISOString(), {
      id: "msg-sys-boundary",
      conversationId: conv.id,
      ownerId: "local-owner",
      requestId: null,
      role: "system_notice",
      kind: "notice",
      state: "completed",
      text: "全权交给你做成一条30秒完整成片（系统通知）",
      target: null,
      references: emptyReferences(),
      createdSeq: 999,
    });

    const userRow = getMessageRow(app.database, "local-owner", first.receipt.messageId)!;
    const steerRow = getMessageRow(app.database, "local-owner", steer.receipt.messageId)!;
    assert.equal(readInstructionFacts(userRow)?.subtitleGoal, "positive");
    assert.equal(readInstructionFacts(steerRow)?.cancelOrDefer, true);
    assert.equal(readInstructionFacts(steerRow)?.subtitleGoal, "blocked");

    const assistantRows = app.database
      .prepare("SELECT * FROM messages WHERE conversation_id=? AND role='assistant'")
      .all(conv.id) as MessageRow[];
    assert.ok(assistantRows.length >= 1);
    for (const aRow of assistantRows) {
      assert.equal(aRow.instruction_facts_json, null, "assistant 行不得写入 instruction_facts_json");
    }
    assert.equal(getMessageRow(app.database, "local-owner", "msg-sys-boundary")!.instruction_facts_json, null);

    // saveAssistantMessage 更新已有助手消息也绝不写入 instruction_facts_json
    const reqRow = app.database.prepare("SELECT * FROM requests WHERE id=?").get(first.receipt.requestId) as Parameters<typeof saveAssistantMessage>[2];
    saveAssistantMessage(app.database, new Date().toISOString(), reqRow, "更新后的助手消息", "completed");
    const updatedAssistant = app.database
      .prepare("SELECT instruction_facts_json FROM messages WHERE id=?")
      .pluck()
      .get(`msg-${first.receipt.requestId.slice(4)}`);
    assert.equal(updatedAssistant, null);

    // 对外消息投影与快照严禁暴露 instruction_facts_json 或内部解析字段
    const projected = rowToMessage(userRow) as unknown as Record<string, unknown>;
    assert.equal("instruction_facts_json" in projected, false);
    assert.equal("instructionFacts" in projected, false);
    assert.equal("subtitleGoal" in projected, false);

    const snapJson = JSON.stringify(app.service.snapshot("local-owner", conv.id));
    assert.ok(!snapJson.includes("instruction_facts_json"));
    assert.ok(!snapJson.includes("instructionFacts"));
    assert.ok(!snapJson.includes("parserVersion"));

    // 重启后冻结事实原样保留
    const firstRawJson = userRow.instruction_facts_json;
    const steerRawJson = steerRow.instruction_facts_json;
    await closeApp();

    const reopened = await assembleOfflineAgent({ dataDir: directory, uiOrigin: "http://127.0.0.1:4397", media: { autoStart: false, delayMs: 0 } });
    t.after(() => reopened.close());
    assert.equal(getMessageRow(reopened.database, "local-owner", first.receipt.messageId)!.instruction_facts_json, firstRawJson);
    assert.equal(getMessageRow(reopened.database, "local-owner", steer.receipt.messageId)!.instruction_facts_json, steerRawJson);
  });
});
