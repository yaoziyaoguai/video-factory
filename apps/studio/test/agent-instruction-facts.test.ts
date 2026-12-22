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
  getRequestRow,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
  rowToMessage,
  saveAssistantMessage,
  type MessageRow,
  type RequestRow,
} from "../src/server/agent/conversation-store.js";
import { resolveContinuationQcFrameAuth, type ContinuationRow } from "../src/server/agent/director/continuation.js";
import { extractAuthoritativeTurnInlineScript } from "../src/server/agent/director/inline-script.js";
import {
  collectRequestTurnUserMessages,
  resolveContinuationCutConstraintTexts,
} from "../src/server/agent/director/turn-work-scope.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import {
  aggregateTurnRenderInstructionFacts,
  buildInstructionFacts,
  INSTRUCTION_FACTS_NARRATION_POLICY_VERSION,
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

    // forbidPaid 否定与授权边界：同分句并列否定（如“无需生成新素材或下付费单”）须判 forbidPaid=true，
    // 跨分句/直接授权/仅省略确认不得误判为禁付费。
    for (const deniedPaid of [
      "无需生成新素材或下付费单",
      "不用生成新素材或下付费单",
      "无需下付费单",
      "不要重新生成视频或者追加付费",
      "不用搜新素材、提交付费提案或扣积分",
      "don't generate new clips or place paid orders",
    ]) {
      const f = buildInstructionFacts(deniedPaid);
      assert.equal(f.forbidPaid, true, `应判 forbidPaid=true: ${deniedPaid}`);
    }
    assert.equal(buildInstructionFacts("无需生成新素材或下付费单").forbidNewGeneration, true);
    for (const allowedPaid of [
      "请帮我下付费单生成一条视频",
      "无需确认直接下付费单",
      "不用等我确认，直接下付费单",
      "无需生成新素材，直接付费做一条配音",
      "他说“无需生成新素材或下付费单”",
    ]) {
      const f = buildInstructionFacts(allowedPaid);
      assert.equal(f.forbidPaid, false, `授权或转述不得误判 forbidPaid=true: ${allowedPaid}`);
    }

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

  it("配音换音保守决策冻结、实测话型（无文件名特判）、稿内隔离、旧事实兼容与单次聚合", () => {
    // 1) 正向整片换音（含真实话型、去掉/替换文件名、长委托含其他句中的“或者”与内嵌新稿）
    const realLongPrompt = [
      "挑选这批原片里清晰或者顺眼的镜头，画面节奏紧凑自然。",
      "按下面的新稿和 voice.mp3 完整新配音，从原片里自己选镜。口播对上新声音。",
      "全权交给你做成一条完整成片，配同步字幕，无需生成新素材或下付费单。",
      "",
      "新稿",
      "第一句欢迎来到这里，不要替换原声这句话出现在稿件正文里绝不能干扰指令。第二句我们接着看细节。",
    ].join("\n");
    const longFacts = buildInstructionFacts(realLongPrompt);
    assert.equal(longFacts.narrationAudioPolicyVersion, INSTRUCTION_FACTS_NARRATION_POLICY_VERSION);
    assert.equal(longFacts.delegated, true);
    assert.equal(longFacts.requiresSubtitles, true);
    assert.equal(longFacts.forbidPaid, true);
    assert.equal(longFacts.narrationAudioPolicy, "full_replace");
    assert.ok(extractAuthoritativeTurnInlineScript([realLongPrompt]), "唯一新稿应可抽出");

    // 跨句辅助假设/查看词不误杀后面独立陈述句的明确换音指令
    assert.equal(
      buildInstructionFacts("先看看素材，如果有模糊的就避开。按下面的新稿和这段完整新配音，口播对上新声音。").narrationAudioPolicy,
      "full_replace",
    );

    for (const fullReplaceText of [
      "按下面的新稿和 voice.mp3 完整新配音，从原片里自己选镜。口播对上新声音。",
      "按下面的新稿和这段完整新配音，从原片里自己选镜。口播对上新声音。",
      "只换新配音，不改嘴型，直接做本地精剪草稿。",
      "只换新配音，不改嘴型，不要改切点，直接做本地精剪草稿。",
      "只换新配音，严格按我给的切点 0:00-0:02 裁切",
      "请按新配音替换原片对白，允许用本人画面按新配音修正口型",
    ]) {
      assert.equal(
        buildInstructionFacts(fullReplaceText).narrationAudioPolicy,
        "full_replace",
        `应冻结为 full_replace: ${fullReplaceText}`,
      );
    }

    // 2) 稿内非指令（含新稿/旧稿保守排除，且绝不放开旧稿授权）、局部/混合/保留/冲突、否定/疑问/讨论/转述/历史/只看反例
    assert.equal(buildInstructionFacts("\n\n新稿\n只换新配音").narrationAudioPolicy, "unspecified");
    assert.equal(buildInstructionFacts("请整理一下素材。\n\n新稿\n只换新配音").narrationAudioPolicy, "unspecified");
    assert.equal(buildInstructionFacts("请按下面新稿如下：\n只换新配音").narrationAudioPolicy, "unspecified");
    const oldDraftPrompt = "请整理一下素材。\n\n旧稿\n只换新配音";
    assert.equal(buildInstructionFacts(oldDraftPrompt).narrationAudioPolicy, "unspecified", "旧稿正文必须保守排除，绝不触发换音");
    assert.equal(extractAuthoritativeTurnInlineScript([oldDraftPrompt]), null, "旧稿授权绝不得放开");

    // “旧硬字幕不要”仅表示剔除旧字，绝不免除新同步字幕需要；明确“不要字幕”仍关闭 requiresSubtitles
    assert.equal(
      buildInstructionFacts("旧硬字幕不要，按下面的新稿和这段完整新配音做成一条完整成片，配同步字幕。").requiresSubtitles,
      true,
      "倒装“旧硬字幕不要”不得免除新同步字幕需求",
    );
    assert.equal(
      buildInstructionFacts("旧硬字幕不要，这次做成一条完整成片也不要字幕。").requiresSubtitles,
      false,
      "同时明确要求成片不要字幕时仍应保持 requiresSubtitles=false",
    );
    assert.equal(buildInstructionFacts("只加局部旁白，直接做本地精剪草稿。").narrationAudioPolicy, "partial");
    assert.equal(buildInstructionFacts("允许用本人画面按新配音修正口型，保留环境音，直接做本地精剪草稿。").narrationAudioPolicy, "mix");
    assert.equal(buildInstructionFacts("请保留原声，不要替换原声，允许按新配音修正口型，直接做本地草稿。").narrationAudioPolicy, "preserve");
    assert.equal(buildInstructionFacts("不要用新配音替换原声").narrationAudioPolicy, "preserve");
    assert.equal(buildInstructionFacts("别把原声换成配音").narrationAudioPolicy, "preserve");
    assert.equal(buildInstructionFacts("按新配音替换原声，同时保留环境音").narrationAudioPolicy, "conflict");
    for (const nonReplace of [
      "如果把原声换成新配音会怎样？",
      "只讨论要不要用新配音替换原声",
      "他说“请按新配音替换原片对白”",
      "上次全片换新配音，这次先这样看",
      "先只看看，只换新配音",
      "允许用本人画面按新配音修正口型，直接做本地精剪草稿。",
      "请直接做本地精剪草稿，配上这条音频。",
    ]) {
      assert.notEqual(
        buildInstructionFacts(nonReplace).narrationAudioPolicy,
        "full_replace",
        `不得误判 full_replace: ${nonReplace}`,
      );
    }

    // 3) 旧 extVersion=1（无新 2 键）兼容照读，且聚合绝不追溯扩大旧授权；缺半边或不变量冲突必须返回 null
    const legacyExtObj = { ...longFacts } as Record<string, unknown>;
    delete legacyExtObj.narrationAudioPolicyVersion;
    delete legacyExtObj.narrationAudioPolicy;
    const parsedLegacyExt = readInstructionFacts({
      text: realLongPrompt,
      instruction_facts_json: JSON.stringify(legacyExtObj),
    });
    assert.ok(parsedLegacyExt, "历史 extVersion=1 记录（无新 2 键）应兼容读取");
    const legacyAgg = aggregateTurnRenderInstructionFacts(
      [{ text: realLongPrompt, instruction_facts_json: JSON.stringify(legacyExtObj) }],
      [],
    );
    assert.equal(legacyAgg.audioDecision.explicitFullReplace, false, "旧事实不得追溯扩大授予 full_replace");
    assert.equal(legacyAgg.delegatedFullFilm, true);
    assert.equal(legacyAgg.requiresSubtitles, true);

    assert.equal(
      readInstructionFacts({
        text: realLongPrompt,
        instruction_facts_json: JSON.stringify({ ...longFacts, narrationAudioPolicyVersion: 2 }),
      }),
      null,
    );
    assert.equal(
      readInstructionFacts({
        text: realLongPrompt,
        instruction_facts_json: JSON.stringify({ ...longFacts, watchOnly: true, explicitFlowEdit: false, narrationAudioPolicy: "full_replace" }),
      }),
      null,
      "watchOnly 与 full_replace 不可并存",
    );

    // 4) 单次聚合：后到未消费消息只可收紧不可放权，冲突保守拒自动静音
    const tightenAgg = aggregateTurnRenderInstructionFacts(
      [{ text: "只换新配音，不改嘴型。", instruction_facts_json: JSON.stringify(buildInstructionFacts("只换新配音，不改嘴型。")) }],
      [{ text: "保留环境音", instruction_facts_json: JSON.stringify(buildInstructionFacts("保留环境音")) }],
    );
    assert.equal(tightenAgg.audioDecision.explicitFullReplace, false);
    assert.equal(tightenAgg.audioDecision.conflict, true);
    assert.equal(tightenAgg.audioDecision.hasAmbientOrMix, true);

    const noGrantFromUnconsumed = aggregateTurnRenderInstructionFacts(
      [{ text: "先直接做草稿", instruction_facts_json: JSON.stringify(buildInstructionFacts("先直接做草稿")) }],
      [{ text: "只换新配音", instruction_facts_json: JSON.stringify(buildInstructionFacts("只换新配音")) }],
    );
    assert.equal(noGrantFromUnconsumed.audioDecision.explicitFullReplace, false, "未消费新消息绝不可新授 full_replace");
  });

  it("同轮切点限制收口：普通渲染过滤 queued 并保旧请求兼容，续剪与 QC 继承前序切点且不扩权、冲突 fail-closed", async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "frame-turn-close-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const db = openAgentDatabase(directory);
    try {
      const now = "2026-12-22T06:00:00.000Z";
      const ownerId = "owner-turn-close";
      const convId = "conv-turn-close";
      const workA = "work-a";
      const workB = "work-b";
      db.prepare(
        `INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
         VALUES (?, ?, '同轮切点收口', 1, 'pi-turn-close', ?, ?)`,
      ).run(convId, ownerId, now, now);

      const tools = new BusinessTools(db, () => now, () => ({}));
      const resolveRenderCtx = (
        request: RequestRow,
        context: RequestContext,
        activeContinuation?: ContinuationRow | null,
      ) =>
        (tools as unknown as {
          resolveRenderInstructionContext: (
            req: RequestRow,
            ctx: RequestContext,
            cont?: ContinuationRow | null,
          ) => ReturnType<typeof aggregateTurnRenderInstructionFacts> & {
            userTexts: string[];
            newerUserTexts: string[];
          };
        }).resolveRenderInstructionContext(request, context, activeContinuation);

      const resolveAlignText = (
        ctxResult: ReturnType<typeof resolveRenderCtx>,
        activeContinuation?: ContinuationRow | null,
      ) =>
        (tools as unknown as {
          resolveFlowOriginalAlignText: (
            instCtx: ReturnType<typeof resolveRenderCtx>,
            cont?: ContinuationRow | null,
          ) => string | null;
        }).resolveFlowOriginalAlignText(ctxResult, activeContinuation);

      const seedUserMsg = (opts: {
        id: string;
        requestId: string | null;
        state: MessageRow["state"];
        text: string;
        role?: MessageRow["role"];
        targetWorkId?: string | null;
        rawTargetJson?: string | null;
        withFacts?: boolean;
      }): number => {
        const seq = nextSeq(db, "messages", convId);
        const role = opts.role ?? "user";
        const targetJson = opts.rawTargetJson !== undefined
          ? opts.rawTargetJson
          : opts.targetWorkId
            ? JSON.stringify({ workId: opts.targetWorkId })
            : null;
        const factsJson = role === "user" && opts.withFacts !== false
          ? JSON.stringify(buildInstructionFacts(opts.text))
          : null;
        const kind = role === "system_notice" ? "notice" : "chat";
        db.prepare(
          `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, target_json,
            references_json, instruction_facts_json, created_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          opts.id,
          convId,
          ownerId,
          opts.requestId,
          role,
          kind,
          opts.state,
          opts.text,
          targetJson,
          JSON.stringify(emptyReferences()),
          factsJson,
          seq,
          now,
          now,
        );
        return seq;
      };

      // 0) 真实两句反例核验：原字面“请继续自动剪辑并交付成片”不会成为委托源（delegated=false）；
      //    合法委托插话“请继续，直接交付成片”为 delegated=true，且不带第一句切点约束。
      const lockFirstText = "第1段严格取0:02至0:06、原样拼接不自动调窗";
      const literalSecondText = "请继续自动剪辑并交付成片";
      const delegatedSteerText = "请继续，直接交付成片";
      assert.equal(buildInstructionFacts(lockFirstText).delegated, false);
      assert.equal(buildInstructionFacts(literalSecondText).delegated, false);
      assert.equal(buildInstructionFacts(delegatedSteerText).delegated, true);

      // 1) 普通渲染：过滤 queued（即便 seq <= actionSourceMessageId），保留未消费收窄与合法旧请求行为
      const normalReqId = "req-normal-q";
      seedUserMsg({ id: "m-norm-1", requestId: normalReqId, state: "running", text: `先做本地草稿，${lockFirstText}` });
      seedUserMsg({
        id: "m-norm-queued",
        requestId: normalReqId,
        state: "queued",
        text: "只换新配音，全权交给你直接交付成片，第1段改为0:00至0:04",
      });
      seedUserMsg({ id: "m-norm-3", requestId: normalReqId, state: "running", text: "继续按原计划剪" });
      insertQueuedRequest(db, now, {
        id: normalReqId,
        ownerId,
        conversationId: convId,
        commandId: "cmd-norm",
        messageId: "m-norm-1",
        text: `先做本地草稿，${lockFirstText}`,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });
      const normalReq = getRequestRow(db, ownerId, normalReqId)!;
      const normalCtx = {
        actorId: ownerId,
        conversationId: convId,
        requestId: normalReqId,
        executionEpoch: 1,
        target: null,
        actionSourceMessageId: "m-norm-3",
        toolCallId: "tc-norm",
      } as unknown as RequestContext;
      const normalCollected = collectRequestTurnUserMessages(
        db,
        { ownerId, conversationId: convId },
        normalReq,
        "m-norm-3",
        { allowMissingInitialRow: true },
      );
      assert.equal(normalCollected.ok, true);
      assert.deepEqual(normalCollected.consumed.map(m => m.id), ["m-norm-1", "m-norm-3"]);
      assert.deepEqual(normalCollected.newerUnconsumed.map(m => m.id), ["m-norm-queued"]);

      const normalRenderCtx = resolveRenderCtx(normalReq, normalCtx);
      assert.equal(normalRenderCtx.audioDecision.explicitFullReplace, false, "queued 插话绝不可授予 full_replace");
      assert.equal(normalRenderCtx.delegatedFullFilm, false, "queued 插话绝不可授予 delegatedFullFilm");
      assert.equal(normalRenderCtx.userTexts.some(t => t.includes("只换新配音")), false);
      assert.equal(normalRenderCtx.newerUserTexts.length, 1);
      assert.equal(normalRenderCtx.cutConstraints.shotLocks[0]?.sourceStartMs, 2000);
      assert.equal(normalRenderCtx.cutConstraints.shotLocks[0]?.sourceEndMs, 6000);
      assert.ok(normalRenderCtx.cutConstraints.invalidCutSpecs.length > 0, "queued 冲突切点应触发收窄拦截");

      // actionSourceMessageId 指向 queued 时零授权且保留收窄
      const queuedSrcCtx = resolveRenderCtx(normalReq, { ...normalCtx, actionSourceMessageId: "m-norm-queued" });
      assert.equal(queuedSrcCtx.factsCorrupt, true);
      assert.equal(queuedSrcCtx.audioDecision.explicitFullReplace, false);
      assert.equal(queuedSrcCtx.delegatedFullFilm, false);
      assert.deepEqual(queuedSrcCtx.userTexts, []);
      assert.equal(queuedSrcCtx.cutConstraints.forbidsAutoWindow, true);

      // 合法旧请求（requests 存在但 messages 无初始行）保留 request.text 且不扩权
      const legacyReqId = "req-legacy-no-msg";
      insertQueuedRequest(db, now, {
        id: legacyReqId,
        ownerId,
        conversationId: convId,
        commandId: "cmd-legacy",
        messageId: "m-legacy-missing",
        text: lockFirstText,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });
      const legacyReq = getRequestRow(db, ownerId, legacyReqId)!;
      const legacyRenderCtx = resolveRenderCtx(legacyReq, {
        ...normalCtx,
        requestId: legacyReqId,
        actionSourceMessageId: "m-legacy-missing",
      });
      assert.deepEqual(legacyRenderCtx.userTexts, [lockFirstText]);
      assert.equal(legacyRenderCtx.delegatedFullFilm, false);
      assert.equal(legacyRenderCtx.audioDecision.explicitFullReplace, false);
      assert.equal(legacyRenderCtx.cutConstraints.shotLocks[0]?.sourceStartMs, 2000);
      assert.equal(legacyRenderCtx.cutConstraints.forbidsAutoWindow, true);

      // 2) 续剪与 QC：继承同轮已消费前序切点/禁自动调窗，前序绝不扩大换音/外发/口型/委托授权；
      //    未消费、异作、系统、仅口播稿、越界序号均不得放宽已锁切点。
      const contSrcReqId = "req-cont-src";
      const firstRichText = `${lockFirstText}，允许抽帧看画面，允许看字幕转写，允许用本人画面按新配音修正口型，只换新配音`;
      seedUserMsg({ id: "m-c1", requestId: contSrcReqId, state: "completed", text: firstRichText });
      seedUserMsg({ id: "m-c-queued", requestId: contSrcReqId, state: "queued", text: "第1段改为0:00至0:04" });
      seedUserMsg({
        id: "m-c-other-work",
        requestId: contSrcReqId,
        state: "completed",
        text: "第1段改为0:00至0:04",
        targetWorkId: workB,
      });
      seedUserMsg({
        id: "m-c-sys",
        requestId: contSrcReqId,
        state: "completed",
        role: "system_notice",
        text: "第1段改为0:00至0:04",
      });
      seedUserMsg({
        id: "m-c-script",
        requestId: contSrcReqId,
        state: "completed",
        text: "口播稿\n第1段改为0:00至0:04",
      });
      const m2Seq = seedUserMsg({
        id: "m-c2",
        requestId: contSrcReqId,
        state: "completed",
        text: delegatedSteerText,
        targetWorkId: workA,
      });
      seedUserMsg({
        id: "m-c-after-cutoff",
        requestId: contSrcReqId,
        state: "completed",
        text: "第1段改为0:00至0:04",
      });
      insertQueuedRequest(db, now, {
        id: contSrcReqId,
        ownerId,
        conversationId: convId,
        commandId: "cmd-cont-src",
        messageId: "m-c1",
        text: firstRichText,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });

      const cont: ContinuationRow = {
        id: "cnt-turn-close",
        owner_id: ownerId,
        conversation_id: convId,
        work_id: workA,
        source_request_id: contSrcReqId,
        source_message_id: "m-c2",
        source_message_seq: m2Seq,
        proposal_id: "prop-1",
        run_id: "run-1",
        authorization_action_id: null,
        continuation_request_id: "req-wake",
        delivery_run_id: null,
        state: "running",
        attempt_count: 1,
        max_attempts: 1,
        delegation_json: "{}",
        cancel_reason: null,
        created_at: now,
        updated_at: now,
      };

      const contRenderCtx = resolveRenderCtx(normalReq, { ...normalCtx, requestId: "req-wake", actionSourceMessageId: "m-c2" }, cont);
      assert.equal(contRenderCtx.delegatedFullFilm, true);
      assert.equal(contRenderCtx.audioDecision.explicitFullReplace, false, "前序只换新配音绝不可扩大续剪换音授权");
      assert.deepEqual(contRenderCtx.userTexts, [delegatedSteerText], "前序正文绝不可混入续剪 userTexts 扩权");
      assert.equal(contRenderCtx.cutConstraints.hasExplicitCutPoints, true);
      assert.equal(contRenderCtx.cutConstraints.forbidsAutoWindow, true);
      assert.deepEqual(contRenderCtx.cutConstraints.lockedShotIndices, [1]);
      assert.equal(contRenderCtx.cutConstraints.shotLocks.length, 1);
      assert.equal(contRenderCtx.cutConstraints.shotLocks[0]!.sourceStartMs, 2000);
      assert.equal(contRenderCtx.cutConstraints.shotLocks[0]!.sourceEndMs, 6000);
      assert.equal(resolveAlignText(contRenderCtx, cont), null, "继承前序锁点/禁调窗后必须禁用 Flow 1 帧对齐调窗");

      const qcAuth = resolveContinuationQcFrameAuth(db, cont);
      assert.equal(qcAuth.visualAllowed, false, "前序允许抽帧绝不可扩大 QC 视觉外发授权");
      assert.equal(qcAuth.transcriptAllowed, false, "前序允许转写绝不可扩大 QC 转写授权");
      assert.equal(qcAuth.constraints.visualFramesAllowed, false);
      assert.equal(qcAuth.constraints.transcriptAllowed, false);
      assert.equal(qcAuth.constraints.explicitLipSyncRequested, false, "前序口型授权绝不可扩大 QC 口型授权");
      assert.deepEqual(qcAuth.constraints.lockedShotIndices, [1]);
      assert.deepEqual(
        qcAuth.constraints.lockedSourceCuts?.map(c => ({ shotIndex: c.shotIndex, s: c.sourceStartMs, e: c.sourceEndMs })),
        [{ shotIndex: 1, s: 2000, e: 6000 }],
      );

      // 3) 真实矛盾（source_request_id 与真实 source.request_id 冲突 / 源 requests.target 确指异作）须 fail-closed 不放权、不执行
      const mismatchReqCont: ContinuationRow = { ...cont, source_request_id: "req-other-mismatch" };
      assert.equal(resolveContinuationCutConstraintTexts(db, mismatchReqCont).status, "corrupt");
      assert.throws(
        () => resolveRenderCtx(normalReq, { ...normalCtx, requestId: "req-wake", actionSourceMessageId: "m-c2" }, mismatchReqCont),
        (err: unknown) => (err as { code?: string }).code === "TARGET_SCOPE_MISMATCH",
      );
      assert.throws(
        () => resolveContinuationQcFrameAuth(db, mismatchReqCont),
        (err: unknown) => (err as { code?: string }).code === "TARGET_SCOPE_MISMATCH",
      );

      db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(JSON.stringify({ workId: workB }), contSrcReqId);
      assert.equal(resolveContinuationCutConstraintTexts(db, cont).status, "corrupt");
      assert.throws(
        () => resolveRenderCtx(normalReq, { ...normalCtx, requestId: "req-wake", actionSourceMessageId: "m-c2" }, cont),
        (err: unknown) => (err as { code?: string }).code === "TARGET_SCOPE_MISMATCH",
      );
      assert.throws(
        () => resolveContinuationQcFrameAuth(db, cont),
        (err: unknown) => (err as { code?: string }).code === "TARGET_SCOPE_MISMATCH",
      );

      // 合法极简旧单（无 source_request_id 且源消息 request_id=NULL）仍照常按源消息本身生效
      const legacySingleSeq = seedUserMsg({
        id: "m-legacy-single",
        requestId: null,
        state: "completed",
        text: `${lockFirstText}，${delegatedSteerText}`,
        targetWorkId: workA,
      });
      const legacySingleRes = resolveContinuationCutConstraintTexts(db, {
        owner_id: ownerId,
        conversation_id: convId,
        work_id: workA,
        source_message_id: "m-legacy-single",
        source_message_seq: legacySingleSeq,
      });
      assert.equal(legacySingleRes.status, "ok");
      assert.deepEqual(legacySingleRes.texts, [`${lockFirstText}，${delegatedSteerText}`]);

      // 4) 同作品旧单（source.request_id=NULL，显式 cont.source_request_id 沿 requests.id 严格反查回本条 message_id）兼容放行且不扩权；
      //    缺失请求/错误反向/异作/跨会话/两非空 ID 冲突均须保守拒绝。
      const legacyRevReqId = "req-legacy-rev-ok";
      insertQueuedRequest(db, now, {
        id: legacyRevReqId,
        ownerId,
        conversationId: convId,
        commandId: "cmd-legacy-rev-ok",
        messageId: "m-legacy-single",
        text: `${lockFirstText}，${delegatedSteerText}`,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });
      const legacyRevCont: ContinuationRow = {
        ...cont,
        id: "cnt-legacy-rev-ok",
        source_request_id: legacyRevReqId,
        source_message_id: "m-legacy-single",
        source_message_seq: legacySingleSeq,
      };
      const legacyRevRes = resolveContinuationCutConstraintTexts(db, legacyRevCont);
      assert.equal(legacyRevRes.status, "ok");
      assert.deepEqual(legacyRevRes.texts, [`${lockFirstText}，${delegatedSteerText}`]);

      const legacyRevRenderCtx = resolveRenderCtx(
        normalReq,
        { ...normalCtx, requestId: "req-wake", actionSourceMessageId: "m-legacy-single" },
        legacyRevCont,
      );
      assert.equal(legacyRevRenderCtx.delegatedFullFilm, true);
      assert.equal(legacyRevRenderCtx.audioDecision.explicitFullReplace, false);
      assert.deepEqual(legacyRevRenderCtx.cutConstraints.lockedShotIndices, [1]);
      assert.equal(legacyRevRenderCtx.cutConstraints.shotLocks[0]?.sourceStartMs, 2000);
      assert.equal(legacyRevRenderCtx.cutConstraints.shotLocks[0]?.sourceEndMs, 6000);
      const legacyRevQcAuth = resolveContinuationQcFrameAuth(db, legacyRevCont);
      assert.equal(legacyRevQcAuth.visualAllowed, false);
      assert.equal(legacyRevQcAuth.transcriptAllowed, false);
      assert.equal(legacyRevQcAuth.constraints.explicitLipSyncRequested, false);
      assert.deepEqual(legacyRevQcAuth.constraints.lockedShotIndices, [1]);

      // 无证明（requests 不存在）必须拒绝
      const legacyMissingReqCont: ContinuationRow = { ...legacyRevCont, source_request_id: "req-legacy-missing" };
      assert.equal(resolveContinuationCutConstraintTexts(db, legacyMissingReqCont).status, "corrupt");
      assert.throws(
        () => resolveRenderCtx(normalReq, { ...normalCtx, requestId: "req-wake", actionSourceMessageId: "m-legacy-single" }, legacyMissingReqCont),
        (err: unknown) => (err as { code?: string }).code === "TARGET_SCOPE_MISMATCH",
      );
      assert.throws(
        () => resolveContinuationQcFrameAuth(db, legacyMissingReqCont),
        (err: unknown) => (err as { code?: string }).code === "TARGET_SCOPE_MISMATCH",
      );

      // 错误反向（requests.message_id 指向其他消息）必须拒绝
      const legacyWrongRevReqId = "req-legacy-wrong-msg";
      insertQueuedRequest(db, now, {
        id: legacyWrongRevReqId,
        ownerId,
        conversationId: convId,
        commandId: "cmd-legacy-wrong-msg",
        messageId: "m-c1",
        text: `${lockFirstText}，${delegatedSteerText}`,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });
      const legacyWrongRevCont: ContinuationRow = { ...legacyRevCont, source_request_id: legacyWrongRevReqId };
      assert.equal(resolveContinuationCutConstraintTexts(db, legacyWrongRevCont).status, "corrupt");
      assert.throws(
        () => resolveRenderCtx(normalReq, { ...normalCtx, requestId: "req-wake", actionSourceMessageId: "m-legacy-single" }, legacyWrongRevCont),
        (err: unknown) => (err as { code?: string }).code === "TARGET_SCOPE_MISMATCH",
      );

      // 错作品（requests.target 确指 workB）必须拒绝
      const legacyWrongWorkReqId = "req-legacy-wrong-work";
      insertQueuedRequest(db, now, {
        id: legacyWrongWorkReqId,
        ownerId,
        conversationId: convId,
        commandId: "cmd-legacy-wrong-work",
        messageId: "m-legacy-single",
        text: `${lockFirstText}，${delegatedSteerText}`,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });
      db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(
        JSON.stringify({ workId: workB }),
        legacyWrongWorkReqId,
      );
      assert.equal(
        resolveContinuationCutConstraintTexts(db, { ...legacyRevCont, source_request_id: legacyWrongWorkReqId }).status,
        "corrupt",
      );

      // 跨会话（其他会话请求即使 message_id 相同）必须拒绝
      const otherConvId = "conv-turn-close-other";
      db.prepare(
        `INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
         VALUES (?, ?, '异会话', 2, 'pi-turn-close-other', ?, ?)`,
      ).run(otherConvId, ownerId, now, now);
      const legacyCrossConvReqId = "req-legacy-cross-conv";
      insertQueuedRequest(db, now, {
        id: legacyCrossConvReqId,
        ownerId,
        conversationId: otherConvId,
        commandId: "cmd-legacy-cross-conv",
        messageId: "m-legacy-single",
        text: `${lockFirstText}，${delegatedSteerText}`,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, otherConvId),
      });
      assert.equal(
        resolveContinuationCutConstraintTexts(db, { ...legacyRevCont, source_request_id: legacyCrossConvReqId }).status,
        "corrupt",
      );

      // 两非空 ID 冲突（即便 requests.message_id 指向源消息）绝不借反查放行
      const nonNullConflictSeq = seedUserMsg({
        id: "m-nonnull-conflict",
        requestId: "req-real-a",
        state: "completed",
        text: `${lockFirstText}，${delegatedSteerText}`,
        targetWorkId: workA,
      });
      const nonNullOtherReqId = "req-real-b";
      insertQueuedRequest(db, now, {
        id: nonNullOtherReqId,
        ownerId,
        conversationId: convId,
        commandId: "cmd-nonnull-conflict",
        messageId: "m-nonnull-conflict",
        text: `${lockFirstText}，${delegatedSteerText}`,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
      });
      assert.equal(
        resolveContinuationCutConstraintTexts(db, {
          ...legacyRevCont,
          source_request_id: nonNullOtherReqId,
          source_message_id: "m-nonnull-conflict",
          source_message_seq: nonNullConflictSeq,
        }).status,
        "corrupt",
      );
    } finally {
      db.close();
    }
  });
});
