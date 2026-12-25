import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { readEventsAfter } from "../src/server/agent/event-log.js";
import {
  getConversation,
  insertConversation,
  nameUntitledConversation,
  nextSeq,
  renameConversationRow,
  storeCommandReceipt,
} from "../src/server/agent/conversation-store.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { dedupeUnresolvedItems } from "../src/server/agent/director/continuation.js";
import { extractUnresolvedTopicMeta } from "../src/shared/agent/unresolved-dedup.js";
import {
  isMediaFilenamePlaceholderTitle,
  syncConversationTitleForFirstWorkIfNeeded,
  syncConversationTitleFromFirstWork,
} from "../src/server/agent/production-service.js";
import { AgentService } from "../src/server/agent/agent-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ConversationRunnerRegistry } from "../src/server/agent/executor.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { newAgentId } from "../src/server/agent/util.js";

const OWNER = "owner-s29-c";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s29-wpc-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}

test("目标 1（P2-2a）：dedupeUnresolvedItems 语义归一化去重 R6 典型 9 条输入且不丢失独立事实", () => {
  const r6LikeItems = [
    "第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
    "第 4 镜人物工牌细节在低清帧中未完全辨认",
    "模型未直接听审音频读音及多音字发音",
    "第 8 镜服装色调与参考图存在轻微差异",
    "片尾第 16 镜字幕位置贴近底部，建议人眼复核安全区",
    "第 11 镜（38.10–41.20s）口型段 #9 因侧脸遮挡保护回退 6 帧",
    "53.92s–59.88s（口型段 #14）触发多人同框保护并回退 14 帧，仅部分帧完成口型合成。",
    "模型未直接听审音频波形，未核听多音字、逐音素对齐精度、口播停顿语感或背景音乐审美（不承诺音素认证）。",
    "第 15 镜口型段 #14 多人同框保护回退 14 帧；",
  ];

  const deduped = dedupeUnresolvedItems(r6LikeItems);
  assert.equal(deduped.length, 6, `应将 9 条收敛为 6 条独立事实，实际：${JSON.stringify(deduped)}`);
  // 第 15 镜 #14 三条重复收敛为 1 条，且保留信息最全的表述
  const seg14 = deduped.filter(item => item.includes("#14"));
  assert.equal(seg14.length, 1);
  assert.match(seg14[0]!, /53\.92.*59\.88.*14 帧/u);
  // 音频未直接听审两条收敛为 1 条，且保留更完整的一条
  const audioItems = deduped.filter(item => item.includes("听审"));
  assert.equal(audioItems.length, 1);
  assert.match(audioItems[0]!, /不承诺音素认证/u);
  // 独立真实缺口（不同镜号/口型段 #9、工牌、服装、字幕安全区）全部完整保留
  assert.ok(deduped.some(item => item.includes("#9") && item.includes("第 11 镜")));
  assert.ok(deduped.some(item => item.includes("工牌")));
  assert.ok(deduped.some(item => item.includes("第 8 镜")));
  assert.ok(deduped.some(item => item.includes("安全区")));
});

test("目标 1（P2-2a）：本机终剪检查未通过仅在已有具体缺陷时收敛，无具体缺陷时必须保留", () => {
  const withConcrete = dedupeUnresolvedItems([
    "本机终剪检查未通过",
    "53.92s–59.88s（口型段 #14）触发多人同框保护并回退 14 帧",
  ], { hasConcreteBlockingDefects: true });
  assert.deepEqual(withConcrete, ["53.92s–59.88s（口型段 #14）触发多人同框保护并回退 14 帧"]);

  const withoutConcrete = dedupeUnresolvedItems([
    "本机终剪检查未通过",
    "模型未直接听审音频波形",
  ], { hasConcreteBlockingDefects: false });
  assert.ok(withoutConcrete.includes("本机终剪检查未通过"));
  assert.equal(withoutConcrete.length, 2);

  // 标点/空白差异与包含关系去重
  const normalized = dedupeUnresolvedItems([
    "- 片尾字幕下缘略贴底。",
    "片尾字幕下缘略贴底；",
    "片尾字幕下缘略贴底，建议人眼复核安全区",
  ]);
  assert.deepEqual(normalized, ["片尾字幕下缘略贴底，建议人眼复核安全区"]);
});

test("审计回归 [P1-2]：多镜概括句绝不桥接抹除独立镜缺陷，不同回退原因与数字边界子串绝不互吞", () => {
  // 1) 审计反例 A：3 镜 + 15 镜汇总句不得抹除第 3 镜独立遮挡回退缺陷
  const multiShotSummaryCase = [
    "第 3 镜（9.58–14.08s）口型段 #2 因遮挡保护回退 5 帧",
    "第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
    "第 3 镜与第 15 镜均存在部分帧口型回退原画面",
  ];
  const dedupedMultiShot = dedupeUnresolvedItems(multiShotSummaryCase);
  assert.equal(dedupedMultiShot.length, 2, `实际输出：${JSON.stringify(dedupedMultiShot)}`);
  assert.ok(dedupedMultiShot.some(item => item.includes("第 3 镜") && item.includes("遮挡")));
  assert.ok(dedupedMultiShot.some(item => item.includes("第 15 镜") && item.includes("多人同框")));

  // 概括句先出现、具体簇后出现时，同样完整保留两镜独立缺陷并剔除冗余概括句
  const reversedMultiShot = dedupeUnresolvedItems([
    multiShotSummaryCase[2]!,
    multiShotSummaryCase[0]!,
    multiShotSummaryCase[1]!,
  ]);
  assert.equal(reversedMultiShot.length, 2, `实际输出：${JSON.stringify(reversedMultiShot)}`);
  assert.ok(reversedMultiShot.some(item => item.includes("第 3 镜") && item.includes("遮挡")));
  assert.ok(reversedMultiShot.some(item => item.includes("第 15 镜") && item.includes("多人同框")));

  // 若概括句覆盖了未被任何具体簇提及的锚点（仅出现第 3 镜，未出现第 15 镜），必须保留该概括句
  const partialCovered = dedupeUnresolvedItems([
    "第 3 镜（9.58–14.08s）口型段 #2 因遮挡保护回退 5 帧",
    "第 3 镜与第 15 镜均存在部分帧口型回退原画面",
  ]);
  assert.equal(partialCovered.length, 2);

  // 2) 同镜/同口型段的不同具体回退原因（多人同框 / 遮挡 / 侧脸姿态 / 未覆盖）严禁互吞，仅 generic_fallback 可被吸收
  const distinctFallbackReasons = dedupeUnresolvedItems([
    "第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
    "第 15 镜（53.92–59.88s）口型段 #14 因遮挡保护回退 5 帧",
    "第 15 镜（53.92–59.88s）口型段 #14 因侧脸姿态保护回退 3 帧",
    "第 15 镜（53.92–59.88s）口型段 #14 尾段未覆盖口型",
    "第 15 镜存在部分帧口型回退原画面",
  ]);
  assert.equal(distinctFallbackReasons.length, 4, `不同具体原因不得互吞，实际：${JSON.stringify(distinctFallbackReasons)}`);
  assert.ok(distinctFallbackReasons.some(item => item.includes("多人同框")));
  assert.ok(distinctFallbackReasons.some(item => item.includes("遮挡")));
  assert.ok(distinctFallbackReasons.some(item => item.includes("侧脸姿态")));
  assert.ok(distinctFallbackReasons.some(item => item.includes("未覆盖")));

  // 泛指回退先出现后被同锚点具体原因吸收，且后续另一具体原因仍保持独立
  const genericThenConcrete = dedupeUnresolvedItems([
    "第 15 镜存在部分帧口型回退原画面",
    "第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
    "第 15 镜（53.92–59.88s）口型段 #14 因遮挡保护回退 5 帧",
  ]);
  assert.equal(genericThenConcrete.length, 2);
  assert.ok(genericThenConcrete.some(item => item.includes("多人同框")));
  assert.ok(genericThenConcrete.some(item => item.includes("遮挡")));

  // 3) 审计反例 B：数字边界与时间锚点冲突守卫（5.0s vs 15.0s、4.50–18.00s vs 14.50–18.00s 不得互吞）
  const digitBoundaryCase = [
    "5.0s 处画面出现花屏损坏",
    "15.0s 处画面出现花屏损坏",
    "4.50–18.00s 配乐盖过人声",
    "14.50–18.00s 配乐盖过人声",
  ];
  const dedupedDigits = dedupeUnresolvedItems(digitBoundaryCase);
  assert.deepEqual(dedupedDigits, digitBoundaryCase);

  // 尾部数字边界同样受保护
  const trailingDigitCase = [
    "片头转场画面出现闪烁黑帧 1",
    "片头转场画面出现闪烁黑帧 12",
  ];
  assert.deepEqual(dedupeUnresolvedItems(trailingDigitCase), trailingDigitCase);
});

test("目标 4（P2-3b）：默认/上传文件名占位会话在首个作品创建后自动同步标题并发布 conversation.changed，绝不覆盖自定义标题", async t => {
  const dir = await tempDir(t);
  const db = openAgentDatabase(path.join(dir, "agent.sqlite"));
  t.after(() => db.close());

  assert.equal(isMediaFilenamePlaceholderTitle("Chacky-Opening-HD.mp4"), true);
  assert.equal(isMediaFilenamePlaceholderTitle("工厂实拍 01.MOV"), true);
  assert.equal(isMediaFilenamePlaceholderTitle("宣传片制作.mp4"), true);
  assert.equal(isMediaFilenamePlaceholderTitle("请帮我把 Chacky-Opening-HD.mp4 剪成 60 秒宣传片"), false);
  assert.equal(isMediaFilenamePlaceholderTitle("帮我分析 Chacky-Opening-HD.mp4"), false);
  // 审计回归 [P2-6]：无空格中文祈使句以媒体扩展名结尾时，不得误判为文件名占位
  assert.equal(isMediaFilenamePlaceholderTitle("请帮我剪辑宣传片.mp4"), false);
  assert.equal(isMediaFilenamePlaceholderTitle("帮我把片头换成hostA.mp4"), false);
  assert.equal(isMediaFilenamePlaceholderTitle("把片头换成hostA.mp4"), false);
  assert.equal(isMediaFilenamePlaceholderTitle("麻烦把片尾替换成outro.mov"), false);

  const now1 = "2026-12-25T10:00:00.000Z";
  const now2 = "2026-12-25T10:01:00.000Z";
  const now3 = "2026-12-25T10:02:00.000Z";

  // 场景 A：上传 Chacky-Opening-HD.mp4 建题后，创建首个作品应联动更新为作品标题
  const convUpload = newAgentId("conv");
  insertConversation(db, now1, {
    id: convUpload,
    ownerId: OWNER,
    title: "新的会话",
    createdSeq: nextSeq(db, "conversations", OWNER),
    piSessionId: newAgentId("pi"),
  });
  // 模拟上传附件写入 production_blobs + artifact + nameUntitledConversation
  const artUpload = newAgentId("art");
  db.prepare(
    "INSERT INTO production_blobs(id,owner_id,conversation_id,digest,mime_type,size_bytes,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?)",
  ).run("blob-1", OWNER, convUpload, "sha256:blob1", "video/mp4", 1024, 10000, now1);
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,NULL,0,?,?,?)`,
  ).run(artUpload, convUpload, OWNER, "Chacky-Opening-HD.mp4", "video", 1, now1, now1);
  insertRevision(db, now1, getArtifactRow(db, OWNER, artUpload)!, null, {
    title: "Chacky-Opening-HD.mp4",
    kind: "video",
    content: {
      format: "media",
      blobId: "blob-1",
      mimeType: "video/mp4",
      durationMs: 10000,
      upload: { fileName: "Chacky-Opening-HD.mp4", sizeBytes: 1024, rights: "owned_or_licensed" },
    },
  }, null, "user_upload");
  assert.equal(nameUntitledConversation(db, OWNER, convUpload, "Chacky-Opening-HD.mp4"), true);
  assert.equal(getConversation(db, OWNER, convUpload)!.title, "Chacky-Opening-HD.mp4");

  createWork(db, now2, { ownerId: OWNER, conversationId: convUpload }, "洽洽透明工厂 · 洽可儿 60秒精剪");
  const syncedA = syncConversationTitleFromFirstWork(db, now2, OWNER, convUpload);
  assert.equal(syncedA, true);
  const afterA = getConversation(db, OWNER, convUpload)!;
  assert.equal(afterA.title, "洽洽透明工厂 · 洽可儿 60秒精剪");
  assert.equal(afterA.revision, 2);
  const eventsA = readEventsAfter(db, convUpload, 0, 20);
  assert.ok(eventsA.some(ev => ev.kind === "conversation.changed" && ev.entity_id === convUpload && ev.entity_version === 2));

  // 创建第二个作品时绝不覆盖首个作品定名
  createWork(db, now3, { ownerId: OWNER, conversationId: convUpload }, "第二件衍生作品");
  assert.equal(syncConversationTitleFromFirstWork(db, now3, OWNER, convUpload), false);
  assert.equal(getConversation(db, OWNER, convUpload)!.title, "洽洽透明工厂 · 洽可儿 60秒精剪");

  // 场景 B：超长上传文件名（被 nameUntitledConversation 截断到 32 字符无后缀）同样识别为上传占位并同步
  const convLongUpload = newAgentId("conv");
  const longFileName = "2026_Chacha_Transparent_Factory_Opening_Master_Cut_V3.mp4";
  insertConversation(db, now1, {
    id: convLongUpload,
    ownerId: OWNER,
    title: "新的会话",
    createdSeq: nextSeq(db, "conversations", OWNER),
    piSessionId: newAgentId("pi"),
  });
  const artLong = newAgentId("art");
  db.prepare(
    "INSERT INTO production_blobs(id,owner_id,conversation_id,digest,mime_type,size_bytes,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?)",
  ).run("blob-2", OWNER, convLongUpload, "sha256:blob2", "video/mp4", 2048, 10000, now1);
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,NULL,0,?,?,?)`,
  ).run(artLong, convLongUpload, OWNER, longFileName, "video", 1, now1, now1);
  insertRevision(db, now1, getArtifactRow(db, OWNER, artLong)!, null, {
    title: longFileName,
    kind: "video",
    content: {
      format: "media",
      blobId: "blob-2",
      mimeType: "video/mp4",
      durationMs: 10000,
      upload: { fileName: longFileName, sizeBytes: 2048, rights: "owned_or_licensed" },
    },
  }, null, "user_upload");
  nameUntitledConversation(db, OWNER, convLongUpload, longFileName);
  createWork(db, now2, { ownerId: OWNER, conversationId: convLongUpload }, "透明工厂开场精剪");
  assert.equal(syncConversationTitleFromFirstWork(db, now2, OWNER, convLongUpload), true);
  assert.equal(getConversation(db, OWNER, convLongUpload)!.title, "透明工厂开场精剪");

  // 场景 C：用户显式 renameConversation（即便改成带 .mp4 或「新的会话」）绝不覆盖
  const convRenamed = newAgentId("conv");
  insertConversation(db, now1, {
    id: convRenamed,
    ownerId: OWNER,
    title: "新的会话",
    createdSeq: nextSeq(db, "conversations", OWNER),
    piSessionId: newAgentId("pi"),
  });
  renameConversationRow(db, now1, OWNER, convRenamed, "my-custom.mp4", 1);
  storeCommandReceipt(db, now1, {
    ownerId: OWNER,
    operation: "renameConversation",
    targetId: convRenamed,
    commandId: "cmd-rename-1",
  }, { title: "my-custom.mp4" }, { id: convRenamed });
  createWork(db, now2, { ownerId: OWNER, conversationId: convRenamed }, "新作品标题");
  assert.equal(syncConversationTitleFromFirstWork(db, now2, OWNER, convRenamed), false);
  assert.equal(getConversation(db, OWNER, convRenamed)!.title, "my-custom.mp4");

  // 场景 D：用户首句有意义的中文需求作为会话标题时绝不覆盖
  const convPrompt = newAgentId("conv");
  insertConversation(db, now1, {
    id: convPrompt,
    ownerId: OWNER,
    title: "新的会话",
    createdSeq: nextSeq(db, "conversations", OWNER),
    piSessionId: newAgentId("pi"),
  });
  nameUntitledConversation(db, OWNER, convPrompt, "帮我把透明工厂素材剪成 60 秒品牌宣传片");
  createWork(db, now2, { ownerId: OWNER, conversationId: convPrompt }, "洽洽透明工厂 60 秒");
  assert.equal(syncConversationTitleFromFirstWork(db, now2, OWNER, convPrompt), false);
  assert.equal(getConversation(db, OWNER, convPrompt)!.title, "帮我把透明工厂素材剪成 60 秒品牌宣传片");
});

test("目标 4（P2-3b 集成）：AgentService 在 start_work 后通过 EventHub 广播前自动刷新占位会话标题", async t => {
  const dir = await tempDir(t);
  let tick = 0;
  const clock = () => new Date(Date.parse("2026-12-25T12:00:00.000Z") + ++tick * 1000).toISOString();
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    clock,
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "conn-faux", configurationRevisionId: "cfg-faux" },
      name: "Faux",
      kind: "text",
      features: [],
      availability: "configured",
      verificationNote: "ok",
      isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
  });
  t.after(async () => { await runtime.close(); });

  const { conversation: conv } = runtime.service.createConversation(OWNER, { commandId: "cmd-create-1", title: "Chacky-Opening-HD.mp4" });
  assert.equal(conv.title, "Chacky-Opening-HD.mp4");
  const initialSnap = runtime.service.snapshot(OWNER, conv.id);

  let notified = false;
  const unsub = runtime.service.hub().subscribe(conv.id, () => { notified = true; });
  t.after(unsub);

  // 模拟 start_work 创建首个作品后 executor 调用 hub.notifyCommitted
  createWork(runtime.service.database(), clock(), { ownerId: OWNER, conversationId: conv.id }, "洽洽透明工厂 · 洽可儿 60秒精剪");
  runtime.service.hub().notifyCommitted(conv.id);

  assert.equal(notified, true);
  const updated = runtime.service.readConversation(OWNER, conv.id);
  assert.equal(updated.title, "洽洽透明工厂 · 洽可儿 60秒精剪");
  assert.equal(updated.revision, conv.revision + 1);
  const { events } = runtime.service.eventsAfter(OWNER, conv.id, initialSnap.eventCursor);
  assert.ok(events.some(ev => ev.kind === "conversation.changed" && ev.entityId === conv.id && ev.entityVersion === updated.revision));
});

test("审计回归 [P2-6]：只读快速短路零 BEGIN IMMEDIATE 写锁，且 hub.notifyCommitted 包装幂等并异常隔离", async t => {
  const dir = await tempDir(t);
  const db = openAgentDatabase(path.join(dir, "agent.sqlite"));
  t.after(() => db.close());

  let tick = 0;
  const clock = () => new Date(Date.parse("2026-12-26T00:00:00.000Z") + ++tick * 1000).toISOString();
  let immediateTxCount = 0;
  const origTransaction = db.transaction.bind(db);
  (db as unknown as { transaction: typeof db.transaction }).transaction = ((fn: Parameters<typeof db.transaction>[0]) => {
    const wrapped = origTransaction(fn);
    return Object.assign(
      (...args: Parameters<typeof wrapped>) => wrapped(...args),
      {
        immediate: (...args: Parameters<typeof wrapped.immediate>) => {
          immediateTxCount += 1;
          return wrapped.immediate(...args);
        },
      },
    );
  }) as typeof db.transaction;

  // 1) 无作品会话、已命名中文祈使句会话、手工重命名会话均零写锁短路
  const convNoWork = newAgentId("conv");
  insertConversation(db, clock(), {
    id: convNoWork,
    ownerId: OWNER,
    title: "Chacky-Opening-HD.mp4",
    createdSeq: nextSeq(db, "conversations", OWNER),
    piSessionId: newAgentId("pi"),
  });
  assert.equal(syncConversationTitleForFirstWorkIfNeeded(db, clock, convNoWork), false);
  assert.equal(immediateTxCount, 0);

  const convImperative = newAgentId("conv");
  insertConversation(db, clock(), {
    id: convImperative,
    ownerId: OWNER,
    title: "帮我把片头换成hostA.mp4",
    createdSeq: nextSeq(db, "conversations", OWNER),
    piSessionId: newAgentId("pi"),
  });
  createWork(db, clock(), { ownerId: OWNER, conversationId: convImperative }, "片头替换精剪");
  assert.equal(syncConversationTitleForFirstWorkIfNeeded(db, clock, convImperative), false);
  assert.equal(immediateTxCount, 0);
  assert.equal(getConversation(db, OWNER, convImperative)!.title, "帮我把片头换成hostA.mp4");

  // 2) 仅确需同步时开启一次 .immediate() 写事务，后续重复调用零写锁短路
  createWork(db, clock(), { ownerId: OWNER, conversationId: convNoWork }, "洽洽透明工厂 60 秒成片");
  assert.equal(syncConversationTitleForFirstWorkIfNeeded(db, clock, convNoWork), true);
  assert.equal(immediateTxCount, 1);
  assert.equal(getConversation(db, OWNER, convNoWork)!.title, "洽洽透明工厂 60 秒成片");
  assert.equal(syncConversationTitleForFirstWorkIfNeeded(db, clock, convNoWork), false);
  assert.equal(immediateTxCount, 1);

  // 3) 同一 EventHub 装配多个 AgentService 时包装幂等，且同步异常绝不中断 origNotifyCommitted 推送
  const hub = new EventHub();
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  const registry = new ConversationRunnerRegistry({
    db,
    clock,
    hub,
    host,
    toolFactory: () => [],
  });
  const baseOpts = {
    db,
    clock,
    hub,
    host,
    registry,
    catalog: () => ({}),
    models: [],
    defaultTextBinding: () => null,
    skills: () => [],
    displayName: "测试",
  };
  new AgentService(baseOpts);
  const wrappedFnAfterFirst = hub.notifyCommitted;
  new AgentService(baseOpts);
  assert.equal(hub.notifyCommitted, wrappedFnAfterFirst, "重复构造不应叠套包装 hub.notifyCommitted");

  // 模拟标题同步开启写事务时遭遇 SQLITE_BUSY 抛错，仍须记录 warning 并放行原 notifyCommitted 广播
  const convBusy = newAgentId("conv");
  insertConversation(db, clock(), {
    id: convBusy,
    ownerId: OWNER,
    title: "Chacky-Opening-HD.mp4",
    createdSeq: nextSeq(db, "conversations", OWNER),
    piSessionId: newAgentId("pi"),
  });
  createWork(db, clock(), { ownerId: OWNER, conversationId: convBusy }, "洽洽透明工厂精剪");
  let notifiedCount = 0;
  const unsub = hub.subscribe(convBusy, () => { notifiedCount += 1; });
  t.after(unsub);
  const currentTx = db.transaction;
  const origWarn = console.warn;
  let warnCount = 0;
  console.warn = () => { warnCount += 1; };
  (db as unknown as { transaction: typeof db.transaction }).transaction = (() => {
    throw new Error("SQLITE_BUSY: simulated lock");
  }) as typeof db.transaction;
  try {
    hub.notifyCommitted(convBusy);
  } finally {
    (db as unknown as { transaction: typeof db.transaction }).transaction = currentTx;
    console.warn = origWarn;
  }
  assert.equal(notifiedCount, 1, "标题同步抛错时必须继续触发原 notifyCommitted 推送");
  assert.equal(warnCount, 1);
});

test("审计回归 [NEW-P2-1]：含 Emoji 等 UTF-16 辅助平面前缀时，区间剥离严格对齐不漏出左端点单点秒数", () => {
  const meta = extractUnresolvedTopicMeta("🎬🎬🎬🎬🎬 4.50s–18.00s 配乐盖过人声");
  assert.deepEqual(meta.anchors.spans, [[4.5, 18]]);
  assert.deepEqual(meta.anchors.points, []);

  // 确认带 Emoji 前缀的区间条目不会因误提左端点 4.5s 而与同区间内含合法单点秒数（10.0s）的更详条目误判冲突
  const out = dedupeUnresolvedItems([
    "🎬🎬🎬🎬🎬 4.50s–18.00s 配乐盖过人声",
    "🎬🎬🎬🎬🎬 4.50s–18.00s 配乐盖过人声（10.0s 处尤甚）",
  ]);
  assert.equal(out.length, 1);
  assert.match(out[0]!, /10\.0s/);
});
