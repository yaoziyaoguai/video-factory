import assert from "node:assert/strict";
import test from "node:test";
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
  isTranscriptInspectionAuthorized,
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
