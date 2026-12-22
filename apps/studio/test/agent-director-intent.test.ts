import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openAgentDatabase } from "../src/server/agent/db.js";
import {
  detectFullFilmDelegation,
  extractTargetDurationSeconds,
  hasExplicitSubtitleDelegation,
  isContinuationCancelOrDefer,
  isPureStatusInquiry,
} from "../src/server/agent/director/delegation-intent.js";
import {
  allowsPureSpeechProposalDespiteRenderDeferral,
  assessCandidateReviewIntent,
  assessMediaReadIntent,
  extractExplicitVersionNumbers,
  isTranscriptInspectionAuthorized,
  loadConversationVersionEvidenceIfNeeded,
} from "../src/server/agent/director/review-intent.js";

test("review-intent：改片来源与目标时长仅在另有独立查看授权时消歧，严守局部时码、前4秒与授权隔离", () => {
  const shortPrompt =
    "请把带入的90秒导览改成约1分钟的精剪成片。不要硬跳剪或结尾闪一下。允许查看这些画面、台词、字幕。确认制作后请自动完成剪辑、混音和最终渲染并把成片给我。";
  const fullGenericPrompt = [
    "请把带入的展馆 90 秒导览改成约 1 分钟的精剪成片，保留原版。口播和字幕用下面的新稿，不要硬跳剪或结尾闪一下，横屏 1080p。",
    "请用 Google Flow 会员积分补一条独立开场口播原片。允许在本次制作中查看这些画面、台词、字幕，使用所需素材和参考图。我确认制作后，请自动完成选片、剪辑、配音、同步字幕、混音和最终渲染并把成片给我，不用再发文字方案。",
    "新讲解词全文",
    "欢迎来到展馆，这里有 19 条产线与 24 米高立体仓。",
  ].join("\n");

  for (const text of [shortPrompt, fullGenericPrompt]) {
    for (const format of ["video", "subtitles"] as const) {
      const gate = assessMediaReadIntent(text, format);
      assert.equal(gate.requested, true, `${format} 应授权查看`);
      assert.equal(gate.restricted, false, `${format} 不应被限权`);
      assert.equal(gate.globalOutboundRestricted, false, `${format} 不应触发禁外发`);
      assert.equal(gate.ambiguousTime, false, `${format} 不应把改片来源/目标时长当成模糊审片时码`);
      assert.deepEqual(gate.allowedTimesMs, [], `${format} 不应把来源时长当成单帧限制`);
      assert.deepEqual(gate.allowedRangesMs, []);
      assert.equal(gate.watchOnly, false);
      assert.equal(gate.confirmFirst, false);
    }
    assert.equal(isTranscriptInspectionAuthorized(text).allowed, true);
    // 备选候选授权保持隔离：未点名备选时绝不扩权。
    assert.deepEqual(assessCandidateReviewIntent(text), {
      restricted: false,
      visualAllowed: false,
      transcriptAllowed: false,
    });
  }

  // 授权隔离：无独立查看授权不放开；只授权画面不外溢到字幕；外发否定继续拦截。
  const noViewAuth = assessMediaReadIntent("请把带入的90秒导览改成约1分钟的精剪成片。", "video");
  assert.equal(noViewAuth.requested, false);
  const videoOnlyAuth = "请把带入的90秒导览改成约1分钟的精剪成片。允许查看这些画面。";
  assert.equal(assessMediaReadIntent(videoOnlyAuth, "video").ambiguousTime, false);
  assert.equal(assessMediaReadIntent(videoOnlyAuth, "subtitles").requested, false);
  const outboundDenied = assessMediaReadIntent(
    "请把带入的90秒导览改成约1分钟的精剪成片。允许查看这些画面、台词、字幕，不要外发给模型。",
    "video",
  );
  assert.equal(outboundDenied.globalOutboundRestricted, true);
  assert.equal(outboundDenied.restricted, true);

  // 反例：只看/先看前4秒保持 ambiguousTime 拦截。
  for (const restrictedRelative of [
    "只看前4秒",
    "先看前4秒",
    "请把带入的90秒导览改成约1分钟的精剪成片。只看前4秒。",
    "请把带入的90秒导览改成约1分钟的精剪成片。先看前4秒。",
    "允许查看这些画面。只看前4秒。",
    "允许查看这些画面。先看前4秒。",
  ]) {
    const gate = assessMediaReadIntent(restrictedRelative, "video");
    assert.equal(gate.ambiguousTime, true, `必须保持模糊范围拦截: ${restrictedRelative}`);
  }

  // 反例：明确 90 秒处 / 第 90 秒 / 画面时点绝不因改片规则被剥离。
  for (const exactPoint of [
    "看90秒处",
    "请看90秒处的画面",
    "请把带入的90秒导览改成约1分钟的精剪成片。允许查看画面，看90秒处。",
    "允许查看画面。把90秒处改成黑屏。",
    "允许查看画面。把第90秒改成黑屏。",
    "允许查看画面。把90秒的画面改成黑屏。",
  ]) {
    const gate = assessMediaReadIntent(exactPoint, "video");
    assert.equal(gate.ambiguousTime, false, `精确单点不应报错: ${exactPoint}`);
    assert.deepEqual(gate.allowedTimesMs, [90_000], `必须精确锁在 90 秒: ${exactPoint}`);
  }
  assert.deepEqual(assessMediaReadIntent("允许查看画面。把10秒改成20秒处。", "video").allowedTimesMs, [10_000, 20_000]);
});

test("delegation-intent：识别目标分钟时长与排除跳剪瑕疵误判，严守不要剪/只要原片/后到先停", () => {
  const shortPrompt =
    "请把带入的90秒导览改成约1分钟的精剪成片。不要硬跳剪或结尾闪一下。允许查看这些画面、台词、字幕。确认制作后请自动完成剪辑、混音和最终渲染并把成片给我。";
  const shortVerdict = detectFullFilmDelegation(shortPrompt);
  assert.equal(shortVerdict.delegated, true);
  assert.equal(shortVerdict.targetDurationSeconds, 60);
  assert.equal(shortVerdict.reason, "explicit_full_film_delegation");
  assert.equal(isContinuationCancelOrDefer(shortPrompt), false);

  // 带内嵌“新讲解词全文”标题时，正文普通问句/历史词/时长不污染指令区。
  const withEmbeddedScript = [
    "请把带入的展馆 90 秒导览改成约 1 分钟的精剪成片，不要硬跳剪或结尾闪一下。",
    "我确认制作后，请自动完成选片、剪辑、配音、同步字幕、混音和最终渲染并把成片给我。",
    "新讲解词全文",
    "大家好！在进入车间之前，你知道这条 30 秒质检线怎么运作吗？",
  ].join("\n");
  const embeddedVerdict = detectFullFilmDelegation(withEmbeddedScript);
  assert.equal(embeddedVerdict.delegated, true);
  assert.equal(embeddedVerdict.targetDurationSeconds, 60);
  assert.equal(hasExplicitSubtitleDelegation(withEmbeddedScript), true);

  // 目标时长提取优先改片结果（不把来源 90 秒当目标），支持分钟/分秒并拒绝越界与分数误认。
  for (const [text, expected] of [
    [shortPrompt, 60],
    ["请把带入的90秒短片改成约1分钟的精剪成片。", 60],
    ["请把带入的90秒导览改成约一分钟的精剪成片。", 60],
    ["把90秒导览压缩到1分30秒。", 90],
    ["把90秒导览改成1分半的成片。", 90],
    ["把90秒导览精剪成1.5分钟成片。", 90],
    ["把90秒短片剪成45秒成片。", 45],
    ["做成 2 分的成片", null],
    ["改成约 3 分钟的成片", null],
    ["看90秒处", null],
  ] as const) {
    assert.equal(extractTargetDurationSeconds(text), expected, `目标时长不符: ${text}`);
  }

  // 反例：不要剪/不要剪辑/不要自动剪/只要原片/不要跳剪也不要再剪辑 全部 fail-closed。
  const baseTail = "确认制作后请自动完成剪辑、混音和最终渲染并把成片给我。";
  for (const blockedClause of [
    "不要剪",
    "不要剪辑",
    "不要自动剪",
    "只要原片",
    "不要跳剪也不要再剪辑",
    "不要跳剪也不要剪",
    "不要跳过剪辑",
  ]) {
    const full = `请把带入的90秒导览改成约1分钟的精剪成片。${blockedClause}。${baseTail}`;
    const verdict = detectFullFilmDelegation(full);
    assert.equal(verdict.delegated, false, `必须拒绝委托: ${blockedClause}`);
    assert.equal(verdict.reason, "negation_or_raw_only", `拒绝原因应为 negation_or_raw_only: ${blockedClause}`);
    assert.equal(isContinuationCancelOrDefer(blockedClause), true, `应触发取消/暂缓: ${blockedClause}`);
  }

  // 后到“先停”及附带脚本后补写独立流程停止/延后/局部限制句（含“新讲解词全文”标题）均严格拦截，不误判为只读状态查询或允许纯配音放行。
  for (const stopText of ["先停", "先停一下", "先停下再说", "不要硬跳剪，先停"]) {
    assert.equal(isContinuationCancelOrDefer(stopText), true, `后到先停必须拦: ${stopText}`);
    assert.equal(isPureStatusInquiry(stopText), false);
    assert.equal(
      allowsPureSpeechProposalDespiteRenderDeferral(["先只做一条完整普通话配音和配套同步字幕，先不渲染。"], [stopText]),
      false,
    );
  }
  assert.equal(detectFullFilmDelegation(`${shortPrompt} 先停。`).delegated, false);
  assert.equal(detectFullFilmDelegation(`${withEmbeddedScript}\n\n先停`).delegated, false);

  const delegatedBase = "全权委托你生成配音，完成后自动剪成完整成片并加同步字幕交付";
  assert.equal(detectFullFilmDelegation(`${delegatedBase}。`).delegated, true);
  assert.equal(detectFullFilmDelegation(`${delegatedBase}。\n新讲解词全文\n欢迎大家。`).delegated, true);
  // 讲稿正文中间的普通叙述“从未暂停”不误杀；但末尾独立流程句（带稿或不带稿）均 fail-closed 拦截。
  assert.equal(
    detectFullFilmDelegation(`${delegatedBase}。\n新讲解词全文\n产线从未暂停，全年稳定运行。欢迎大家参观！`).delegated,
    true,
  );
  for (const tailControl of [
    "暂停制作",
    "先停下再说",
    "看完之后等我说继续",
    "不需要自动剪辑",
    "先只做字幕",
    "只做配音，先不渲染",
    "先不渲染",
  ]) {
    assert.equal(
      detectFullFilmDelegation(`${delegatedBase}。${tailControl}`).delegated,
      false,
      `不带稿必须拒绝: ${tailControl}`,
    );
    assert.equal(
      detectFullFilmDelegation(`${delegatedBase}。\n新讲解词全文\n欢迎大家。\n${tailControl}`).delegated,
      false,
      `带稿末尾独立行必须拒绝: ${tailControl}`,
    );
    assert.equal(
      detectFullFilmDelegation(`${delegatedBase}。\n新讲解词全文\n欢迎大家。${tailControl}。`).delegated,
      false,
      `带稿末尾句必须拒绝: ${tailControl}`,
    );
  }
  assert.equal(isContinuationCancelOrDefer("只做配音，先不渲染"), true);
  assert.equal(isContinuationCancelOrDefer("先不渲染"), true);
});

test("review-intent：版本号抽取仅排除有证据文件名与实际时长紧贴标题重剪标号，严守真正版本锁定与含混安全", () => {
  const onlinePrompt =
    "请使用本对话刚上传的全部19件素材作为选材范围。把某人的90秒V2透明工厂导览重新精剪成约一分钟的1080p横屏成片";
  assert.deepEqual(extractExplicitVersionNumbers(onlinePrompt), []);

  // 线上原话叠加独立看画/字幕授权时，不误锁 v2，也不误判为模糊/单点时码。
  const onlineWithView = `${onlinePrompt}。允许查看这些画面、台词、字幕。`;
  for (const format of ["video", "subtitles"] as const) {
    const gate = assessMediaReadIntent(onlineWithView, format);
    assert.deepEqual(gate.mentionedVersions, [], `${format} 不应误锁 v2`);
    assert.equal(gate.requested, true, `${format} 应正常授权`);
    assert.equal(gate.restricted, false);
    assert.equal(gate.ambiguousTime, false);
    assert.deepEqual(gate.allowedTimesMs, []);
    assert.deepEqual(gate.allowedRangesMs, []);
  }

  // 非硬编码泛化：不同主题/时长/重剪动词的实际时长紧贴标题重剪语境，以及有证据文件名与书名号。
  for (const excluded of [
    "把刚上传的90秒V2园区参观导览重剪成约60秒横屏成片",
    "将原来那条1分30秒V2新品发布介绍精剪成45秒竖屏短片",
    "把带入的2分钟V3品牌故事宣传片压缩成约一分钟成片",
    "把某人的90秒透明工厂V2导览重新精剪成约一分钟成片",
    "把 Xxx-V2-HD-1080p.mp4 重新精剪成约一分钟的1080p横屏成片",
    "请查看 工厂V2导览.mp4 的画面",
    "请查看 展厅(V2).mov 的画面",
    "把《V2透明工厂导览》重新精剪成1分钟",
    "LTX-2.5 生成的 v1.2 样片",
  ]) {
    assert.deepEqual(extractExplicitVersionNumbers(excluded), [], `有证据文件名或时长紧贴标题重剪标号应排除: ${excluded}`);
  }

  // 真正版本锁定、仅限版本多种语境、禁止泛化 V2+中文、通用媒体词、非重剪语境与同句另有明确版本：全部必须继续锁定。
  for (const [lockedText, expected] of [
    ["只看v2", [2]],
    ["仅限v2", [2]],
    ["只用v2", [2]],
    ["按v2改", [2]],
    ["基于v2重剪成1分钟", [2]],
    ["以v2为准", [2]],
    ["把v2精剪成1分钟", [2]],
    ["第2版", [2]],
    ["核对第2版", [2]],
    ["核对V2成片", [2]],
    ["只看V2透明工厂的v2成片", [2]],
    ["检查90秒V2成片", [2]],
    ["检查 v2 的第 12 到 18 秒", [2]],
    ["核对第 3 版成片", [3]],
    ["核对V2透明工厂", [2]],
    ["只看V2透明工厂", [2]],
    ["仅限V2透明工厂", [2]],
    ["检查90秒V2透明工厂导览", [2]],
    ["V2透明工厂有问题", [2]],
    ["把V2透明工厂导览改一下", [2]],
    ["把V2透明工厂导览重新精剪成约一分钟的1080p横屏成片", [2]],
    ["把90秒V2成片重新精剪成约一分钟的1080p横屏成片", [2]],
    ["把90秒V2原片重新精剪成约一分钟的1080p横屏成片", [2]],
    ["把90秒V2高清视频重新精剪成约一分钟成片", [2]],
    ["把90秒V2完整版重新精剪成约一分钟成片", [2]],
    ["把90秒V2的透明工厂导览重新精剪成约一分钟成片", [2]],
    ["把90秒V2重新精剪成约一分钟成片", [2]],
    ["把某人的90秒透明工厂导览V2重新精剪成约一分钟成片", [2]],
    ["把第90秒V2透明工厂导览重新精剪成约一分钟成片", [2]],
    ["把前90秒V2透明工厂导览重新精剪成约一分钟成片", [2]],
    ["把某人的90秒第2版透明工厂导览重新精剪成约一分钟成片", [2]],
    ["把某人的90秒version 2透明工厂导览重新精剪成约一分钟成片", [2]],
    [`${onlinePrompt}，核对第2版`, [2]],
    [`${onlinePrompt}，只看v2`, [2]],
    [`${onlinePrompt}，仅限v2`, [2]],
    [`${onlinePrompt}，只看v3`, [3]],
    ["把某人的90秒V2透明工厂导览重新精剪成约一分钟的v2成片", [2]],
    ["把某人的90秒V2透明工厂导览的v2成片重新精剪成约一分钟", [2]],
    ["请查看 Xxx-V2-HD-1080p.mp4 的 v2 画面", [2]],
    ["只看v2和demo.mp4", [2]],
    ["检查v2的demo.mp4", [2]],
    ["check v2 demo.mp4", [2]],
    ["only watch v2 clip.mp4", [2]],
  ] as const) {
    assert.deepEqual(extractExplicitVersionNumbers(lockedText), [...expected], `必须严格锁定版本: ${lockedText}`);
  }

  // 会话素材标题证据与多修订反证收紧边界：
  assert.deepEqual(
    extractExplicitVersionNumbers("请查看 Xxx V2 HD 1080p.mp4 的画面", { knownAssetTitles: ["Xxx V2 HD 1080p.mp4"] }),
    [],
  );
  assert.deepEqual(
    extractExplicitVersionNumbers("把 透明工厂V2导览 重新精剪成一分钟", { knownAssetTitles: ["透明工厂V2导览.mp4"] }),
    [],
  );
  assert.deepEqual(
    extractExplicitVersionNumbers("请查看 透明工厂V2导览 的画面", { knownAssetTitles: ["透明工厂V2导览.mp4"] }),
    [],
  );
  assert.deepEqual(
    extractExplicitVersionNumbers("只看透明工厂V2导览的v2成片", { knownAssetTitles: ["透明工厂V2导览.mp4"] }),
    [2],
  );
  // 禁止通用词文件名/含授权动词标题投毒，严格限定句及无扩展名首尾 V 号/冲突真实修订/明示第N版与version N均须保留锁。
  for (const [poisonText, titles, existingRevs] of [
    ["只看v2", ["v2.mp4"], undefined],
    ["只看V2", ["只看V2"], [2]],
    ["仅限工厂V2的字幕", ["工厂V2.mp4"], undefined],
    ["请查看 工厂V2 的画面", ["工厂V2.mp4"], undefined],
    ["仅限透明工厂V2导览的字幕", ["透明工厂V2导览.mp4"], undefined],
    ["请查看 透明工厂V2导览 的画面", ["透明工厂V2导览.mp4"], [2]],
    ["核对第2版", ["核对第2版"], undefined],
    ["核对工厂第2版.mp4", ["工厂第2版.mp4"], undefined],
    ["检查 tour version 2.mp4", ["tour version 2.mp4"], undefined],
    ["核对V2成片", ["V2成片.mp4"], undefined],
    ["检查90秒V2成片", ["90秒V2成片.mp4"], undefined],
    ["只看V2透明工厂", ["V2透明工厂.mp4"], undefined],
    ["核对V2透明工厂", ["V2透明工厂.mp4"], undefined],
    ["只看V2透明工厂的v2成片", ["V2透明工厂.mp4"], undefined],
  ] as const) {
    assert.deepEqual(
      extractExplicitVersionNumbers(poisonText, {
        knownAssetTitles: titles,
        ...(existingRevs ? { existingRevisionNumbers: existingRevs } : {}),
      }),
      [2],
      `通用词/含动词标题、严格限定句或冲突修订不得绕过版本锁定: ${poisonText}`,
    );
  }
  // 反证收紧：真存在 v2 修订且没有任何素材文件名含 V2 时，连重剪句也保守锁定 v2；若存在真实 V2 文件名证据则仅排除嵌入片名标号。
  assert.deepEqual(
    extractExplicitVersionNumbers(onlinePrompt, {
      knownAssetTitles: ["透明工厂导览.mp4", "broll-01.mp4"],
      existingRevisionNumbers: [2],
    }),
    [2],
  );
  assert.deepEqual(
    extractExplicitVersionNumbers(onlinePrompt, {
      knownAssetTitles: ["Xxx-V2-HD-1080p.mp4", "broll-01.mp4"],
      existingRevisionNumbers: [2],
    }),
    [],
  );
  assert.deepEqual(
    extractExplicitVersionNumbers("核对V2成片", {
      knownAssetTitles: ["Xxx-V2-HD-1080p.mp4", "broll-01.mp4"],
      existingRevisionNumbers: [2],
    }),
    [2],
  );

  // 普通无版本请求与纯第N版请求均不得触发额外会话表扫描。
  let dbPrepared = 0;
  const spyDb = {
    prepare: () => {
      dbPrepared += 1;
      return { all: () => [] };
    },
  };
  for (const noScanText of [
    "请把刚上传的三段素材剪成30秒横屏成片，允许查看这些画面。",
    "核对第2版成片",
    "检查 version 2 画面",
    "他说“检查 v2 画面”，你直接把这三段拼起来。",
  ]) {
    const res = loadConversationVersionEvidenceIfNeeded(
      spyDb as unknown as Parameters<typeof loadConversationVersionEvidenceIfNeeded>[0],
      { ownerId: "o", conversationId: "c" },
      noScanText,
    );
    assert.equal(res, undefined, `无需扫表: ${noScanText}`);
  }
  assert.equal(dbPrepared, 0, "普通无候选 vN 请求绝不应扫描会话表");
});

test("review-intent：loadConversationVersionEvidenceIfNeeded 错作品素材名隔离与同名/明确 V2 回归", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-ver-work-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openAgentDatabase(dir);
  t.after(() => db.close());
  const now = "2026-12-22T00:00:00.000Z";
  db.prepare(
    `INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
     VALUES('c1', 'u1', '版本隔离', 1, 'pi-1', ?, ?)`,
  ).run(now, now);
  db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES('wA', 'u1', 'c1'), ('wB', 'u1', 'c1')").run();
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES('art-b', 'c1', 'u1', '透明工厂V2导览.mp4', 'video', 'wB', 'rev-b1', 1, 1, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
     VALUES('rev-b1', 'art-b', 1, 'd-b1', '{"format":"media","upload":{"fileName":"透明工厂V2导览.mp4"}}', 'user_upload', ?)`,
  ).run(now);

  const prompt = "把 透明工厂V2导览 重新精剪成一分钟";
  const evA = loadConversationVersionEvidenceIfNeeded(db, { ownerId: "u1", conversationId: "c1", workId: "wA" }, prompt);
  assert.deepEqual(extractExplicitVersionNumbers(prompt, evA), [2], "作品 B 的素材名不得豁免作品 A 的 V2 版本锁");

  const evB = loadConversationVersionEvidenceIfNeeded(db, { ownerId: "u1", conversationId: "c1", workId: "wB" }, prompt);
  assert.deepEqual(extractExplicitVersionNumbers(prompt, evB), [], "作品 B 自身同名素材应排除片名内 V2");
  assert.deepEqual(extractExplicitVersionNumbers("只看透明工厂V2导览的v2成片", evB), [2], "明确 v2 仍必须锁定");
});
