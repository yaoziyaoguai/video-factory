import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyRenderWaitIntent,
  evaluateTurnRenderWait,
  isExplicitResumeRenderAfterSubtitle,
  isRenderWaitingForConfirmation,
} from "../src/server/agent/render-wait-intent.js";

test("拦截中文明确等确认、暂不出片与只看方案（含线上原话、全半角与跨逗号）", () => {
  const blocked = [
    "剪掉片头 3 秒，保留剩下的全部画面和原声，不改画幅，不要配乐，确认后再出片。",
    "剪掉片头３秒，保留剩下的全部画面和原声，不改画幅，不要配乐，确认后再　出片！",
    "把这条剪一下，我确认后，再出片。",
    "剪到8秒，出片前让我确认。",
    "请先等我确认，之前那段可以保留，不过不要加音乐。",
    "把开头 3 秒裁掉，我确认后再渲染",
    "剪掉前 3 秒，确认再剪",
    "剪掉前 3 秒，确认无误后再导出",
    "保留 3s 到 9.009s，确认好再出片",
    "把第 2 镜换成上传的图，等我确认后再渲染",
    "剪掉片头 3 秒，等我确认再继续",
    "等我看过切点后再出片",
    "等我回复后再合并",
    "剪掉前 3 秒，先别渲染",
    "先把片头 3 秒切点列出来，暂不出片",
    "不要直接渲染，先把保留区间报给我看",
    "把成片裁到 6 秒，暂时不要导出",
    "确认前不要出片",
    "未经我确认不得渲染",
    "不要确认前就出片",
    "先别急着剪，我核对一下再出片",
    "还没让你剪，先别动手",
    "只看方案，先不出片",
    "我只要看方案",
    "只要看方案",
    "我只想看方案",
    "我只要看一下剪辑方案",
    "我只要先看方案",
    "我只要方案",
    "我只要一份剪辑方案",
    "只要看方案就行",
    "我只要看方案和切点",
    "这个版本先别做",
    "这版先别做",
    "这一版先别做",
    "这个版本暂不做",
    "这版先不做",
    "这个版本先不要做",
    "先别做这个版本",
    "先别制作这版成片",
    "先只给切点和时长",
    "仅列出剪辑方案",
    "先把剪辑方案发我看下",
    "先把切点报给我再渲染",
    "先把方案发给我再出片",
    "先报一下切点再剪",
    "先看下剪辑方案再说",
    "先给我确认下切点",
    "剪掉片头 3 秒，切点先发给我确认",
    "切点先发给我",
    "渲染前先给我看一下",
    "剪掉片头 3 秒，我确认后再出片和发布",
    "全权交给你制作完整成片。提示：先给我镜头列表，确认再继续",
    "提示：先给我切点列表",
    "按刚才的切点，确认后再出片",
    "刚才说先别剪，但还是等我确认后再出片吧",
    "等我确认刚才的字幕再渲染",
    "确认刚才的切点才渲染",
    "确认刚才的配音无误才渲染",
    "确认后再渲染",
    "未确认前不要出片",
    "未确认前不要再出片",
    "我确认字幕前请勿再出片",
    "请确认不要再渲染",
    "确认后不再出片",
    "确认以后不要再剪辑",
    "我确认这版不用再渲染",
  ];
  for (const text of blocked) {
    assert.equal(isRenderWaitingForConfirmation(text), true, `expected true (block) for: ${text}`);
  }
});

test("拦截英文明确等确认、暂不渲染与仅看方案", () => {
  const blocked = [
    "Trim the first 3 seconds, keep original audio, wait for my confirmation before rendering.",
    "Cut 0-3s off park.mov, don't render yet.",
    "Cut the intro 3s, confirm first before exporting.",
    "Do not export until I approve.",
    "Hold off on rendering until I review.",
    "Check with me before rendering.",
    "Let me review before you export the clip.",
    "Show me the cut points first before cutting.",
    "Plan only, no rendering yet.",
    "Just show me the timestamps and edit plan.",
    "Do not automatically render this.",
    "Never start without my confirmation.",
    "Replace shot 2 with the uploaded image, do not cut it yet.",
    "Trim 3s and wait for my confirmation before rendering and publishing.",
  ];
  for (const text of blocked) {
    assert.equal(isRenderWaitingForConfirmation(text), true, `expected true (block) for: ${text}`);
  }
});

test("放行常规直接剪、参数否定、后置交付/发布确认、一般核对“确认”、已确认与免等待", () => {
  const allowed = [
    "",
    "   ",
    "剪掉片头 3 秒，保留剩下的全部画面和原声，不改画幅，不要配乐。",
    "剪掉片头 3 秒，保留原声，不要配乐，不要加字幕，不改画幅，直接出片。",
    "把第 4 到 6 秒换成我上传的图，保留旁白和配乐，不要裁剪画幅。",
    "不要剪掉原声，把片头 3 秒剪掉。",
    "先别剪掉片尾，把片头 3 秒剪掉。",
    "不要重新生成视频，直接把 park.mov 剪掉前 3 秒。",
    "先把参数改成 16:9 再渲染。",
    "先按这个方案把片头剪了再出片。",
    "先把画幅参数调成 9:16 再出片。",
    "先按原方案把前 3 秒剪掉再导出。",
    "先看一下参数，然后直接剪掉片头 3 秒。",
    "只要帮我看看没问题就剪成成片。",
    "只要看方案没问题就直接剪。",
    "只要参数没问题，就直接剪。",
    "只要方案可行，就直接出片。",
    "不是只要看方案，直接出片。",
    "不要只看方案，直接渲染。",
    "别只看方案，直接剪掉前 3 秒。",
    "不用等我，直接按方案剪。",
    "不用等我，直接做这个版本。",
    "配乐先别做，直接出片。",
    "字幕先别做，直接剪掉前 3 秒。",
    "先别做配乐，直接出片。",
    "这个版本先别做配乐，直接出片。",
    "这版先别做配音，直接生成视频。",
    "先把前 3 秒剪了，其他先别做。",
    "直接剪好成片给我确认。",
    "剪好给我看。",
    "剪好后给我确认成片。",
    "不需要我确认，直接做。",
    "请直接渲染，等我确认后再发布。",
    "请直接渲染，我确认后，再发布。",
    "直接剪出来，等我确认后再定稿。",
    "确认下有没有原声，然后剪掉片头 3 秒。",
    "请确认画幅不变、不要配乐，直接剪掉前 3 秒。",
    "确认保留原声，不改画幅，直接出片。",
    "确认一下，把片头 3 秒剪掉，保留原声。",
    "我确认了，按这个切点直接出片。",
    "已确认，开始渲染吧。",
    "确认无误，出片。",
    "确认，就按刚才报的 3.0s-9.009s 出片。",
    "我已确认，再剪掉结尾 1 秒。",
    "不用等我确认，直接把片头 3 秒剪掉出片。",
    "别等我确认，直接合并成片。",
    "无需再确认了，直接渲染。",
    "用 Flow 做 20 秒，出好后直接帮我合并成片，不用等我。",
    "全权交给你，直接剪掉前 3 秒合并成片，无需再问我。",
    "请现在把这条 Flow 咖啡原片和已采用的 Coffee Cup 图剪辑合并成 12 秒，1.5 秒处接入 voice.mp3 旁白，配乐用 daybreak.wav，片头加一张“晨间咖啡”的字卡，给我审片。",
    "认可方案，继续下一步。",
    "认可并继续",
    "我确认用刚才的配音",
    "我确认用这一版字幕和刚才的画面",
    "我确认这版字幕无需再改",
    "我确认这版字幕无需再修改",
    "我认可这版配音不用再重做",
    "按原目标合并成 20 秒，保留原声。",
    "Trim the first 3 seconds, keep original audio, no music, don't change the aspect ratio.",
    "Do not cut the original audio, trim the first 3s and export now.",
    "Render it now, wait for my confirmation before publishing.",
    "Confirmed, go ahead and render the 6s clip.",
    "Approved, please export now.",
    "Don't wait for my confirmation, render directly.",
    "No need to wait for me, export immediately.",
    "Render now without waiting for approval.",
    "Just trim the first 3s and keep the rest.",
    "Check the audio track before trimming the first 3s.",
  ];
  for (const text of allowed) {
    assert.equal(isRenderWaitingForConfirmation(text), false, `expected false (allow) for: ${text}`);
  }
});

test("去引用与历史转折不误拦（引号内字卡/片名与“刚才…现在已确认”）", () => {
  const allowed = [
    "片头加一句“确认后再出片”字卡，然后直接剪掉前 3 秒。",
    "片头加一句＂确认后再出片＂字卡，直接出片。",
    "把《先别渲染》那条视频剪掉片头 3 秒。",
    "把「等我确认后再剪」这段台词保留，直接剪掉前 3 秒。",
    "Add caption \"wait for confirmation before rendering\" and trim the first 3s now.",
    "Trim `don't render yet` clip to 6 seconds and export.",
    "刚才让你确认后再出片，现在我确认了，直接出片。",
    "之前我让你确认后再出片。现在直接出片。",
    "上次说先别剪，这次直接剪掉片头 3 秒出片。",
    "片头加一句“我只要看方案”字卡，然后直接出片。",
    "“这个版本先别做”是之前说的，现在直接出片。",
    "上次说我只要看方案，这次直接剪出来。",
    "上次说这个版本先别做，这次直接剪出来。",
    "我之前说我只要看方案，现在直接出片。",
    "Earlier I said wait for confirmation, now I confirm and please render it.",
  ];
  for (const text of allowed) {
    assert.equal(isRenderWaitingForConfirmation(text), false, `expected false (allow) for: ${text}`);
  }
});

test("细分仅等字幕（subtitle_only）与一般等待/混合待审（general），并严格区分是否自带续渲染委托", () => {
  // 线上完整原话（含“请查看本片各段视频画面并核对对白”）：仅等字幕，且未自带字幕通过后自动渲染委托
  const onlineInitial = "把原来那条约90秒的1080p导览片做完。请查看本片各段视频画面并核对对白。需要我确认字幕时就给我看。";
  assert.deepEqual(classifyRenderWaitIntent(onlineInitial), {
    kind: "subtitle_only",
    delegatesRenderAfterSubtitle: false,
  });

  const subtitleOnlyNoDelegate = [
    "把原来那条约90秒的1080p导览片做完。需要我确认字幕时就给我看。",
    "需要我确认字幕时就给我看。",
    "先给我确认字幕。",
    "先给我看字幕",
    "我看完字幕再出片",
    "先看字幕再出片",
    "先把字幕给我确认。",
    "这版字幕先发给我确认。",
    "等我确认字幕后再说。",
    "等我确认字幕后再决定。",
    "渲染前先让我确认字幕。",
    "确认字幕前不要出片。",
    "如果配音没问题，字幕确认后再渲染出片。",
  ];
  for (const text of subtitleOnlyNoDelegate) {
    assert.deepEqual(
      classifyRenderWaitIntent(text),
      { kind: "subtitle_only", delegatesRenderAfterSubtitle: false },
      `expected subtitle_only(no delegate) for: ${text}`,
    );
  }

  const subtitleOnlyWithDelegate = [
    "字幕确认后再渲染出片。",
    "把导览片剪完，等我确认字幕后再继续剪辑渲染成片。",
    "字幕通过后继续渲染交付成片。",
    "保留原声，等我确认字幕后，再直接渲染交付。",
    "把原来那条导览片做完，等我认可这版字幕后直接剪辑渲染交付。",
  ];
  for (const text of subtitleOnlyWithDelegate) {
    assert.deepEqual(
      classifyRenderWaitIntent(text),
      { kind: "subtitle_only", delegatesRenderAfterSubtitle: true },
      `expected subtitle_only(with delegate) for: ${text}`,
    );
    assert.equal(isRenderWaitingForConfirmation(text), true, `未认可字幕前必须拦截: ${text}`);
  }

  // 混合待审、无条件暂不出片、切点/方案优先或未限定仅字幕的泛等待：一律保持 general
  const generalWaits = [
    "把原来那条约90秒的1080p导览片做完。需要我确认字幕和配音时就给我看。",
    "等我确认字幕和切点后再出片。",
    "先别渲染，需要我确认字幕时就给我看。",
    "先把切点报给我，字幕也要等我确认。",
    "只看字幕，不要渲染。",
    "剪掉片头 3 秒，确认后再出片。",
    "把字幕做好，确认后再出片。",
    "未经我确认字幕和配音前不要出片。",
    "字幕我确认以后再渲染，但我也得确认配音。",
    "字幕我确认以后再渲染，但我也得确认配音",
    "我确认字幕和配音后再渲染",
    "先给我字幕和方案，等我确认字幕后再渲染",
    "先把字幕和配音给我确认。",
    "确认字幕后再渲染，镜头也需要先确认",
    "字幕确认后再渲染，音乐我还要先听",
    "我确认字幕前请勿再出片",
    "请确认不要再渲染",
    "确认后不再出片",
    "确认以后不要再剪辑",
    "等我确认刚才的字幕再渲染",
    "确认刚才的切点才渲染",
  ];
  for (const text of generalWaits) {
    assert.deepEqual(
      classifyRenderWaitIntent(text),
      { kind: "general", delegatesRenderAfterSubtitle: false },
      `expected general wait for: ${text}`,
    );
  }
});

test("后续已消费补充授权强绑定：仅放行明确剪辑渲染交付祈使，拒绝对普通认可、否定、引用、条件与疑问误放", () => {
  const resumeAuthorized = [
    "我认可这版字幕和配音。请用现有素材直接剪辑、渲染并交付完整导览片，无需重新生成原片或配音。",
    "字幕已认可，现在直接剪辑渲染并交付成片。",
    "请帮我用这版字幕继续渲染出片。",
    "用这版字幕合并成片。",
    "我确认用刚才的配音。请用现有素材直接剪辑、渲染并交付完整导览片。",
    "我确认这版字幕无需再改。请直接剪辑渲染并交付成片。",
  ];
  for (const text of resumeAuthorized) {
    assert.equal(isExplicitResumeRenderAfterSubtitle(text), true, `expected resume authorized for: ${text}`);
  }

  const resumeRejected = [
    "请导出字幕",
    "请导出 SRT",
    "请剪辑师看看脚本",
    "请合并字幕",
    "请交付文案",
    "请合并两段配乐",
    "现在渲染之前先把方案给我",
    "请出片，等等，先给我看字幕",
    "请出片，等等",
    "请渲染一张封面图",
    "我认可这版字幕。",
    "我认可这版字幕和配音。",
    "我确认用刚才的配音",
    "我确认用这一版字幕和刚才的画面",
    "我确认这版字幕无需再改",
    "我认可这版配音不用再重做",
    "认可字幕 v2",
    "好的，可以，没问题。",
    "字幕通过了",
    "请继续下一步",
    "我不是说现在直接剪辑、渲染并交付",
    "他让我请用现有素材直接剪辑、渲染并交付",
    "还没决定直接剪辑、渲染并交付",
    "不要用现有素材直接剪辑、渲染并交付",
    "不用渲染成片",
    "我之前说过“请用现有素材直接剪辑、渲染并交付完整导览片”",
    "把「直接剪辑渲染交付」写进台词",
    "如果配音也没问题就请直接剪辑、渲染并交付",
    "要是没问题就渲染出片",
    "现在可以直接剪辑、渲染并交付吗？",
    "只看这版字幕效果，别修改",
    "剪辑方案不错，我认可字幕",
  ];
  for (const text of resumeRejected) {
    assert.equal(isExplicitResumeRenderAfterSubtitle(text), false, `expected resume rejected for: ${text}`);
  }
});

test("evaluateTurnRenderWait 按已消费顺序推进：支持补充授权与中间再次阻止，普通认可与旧泛等待不解锁", () => {
  const onlineInitial = "把原来那条约90秒的1080p导览片做完。请查看本片各段视频画面并核对对白。需要我确认字幕时就给我看。";
  const onlineSteer = "我认可这版字幕和配音。请用现有素材直接剪辑、渲染并交付完整导览片，无需重新生成原片或配音。";

  assert.deepEqual(
    evaluateTurnRenderWait([{ id: "m1", text: onlineInitial, createdSeq: 10 }]),
    {
      kind: "subtitle_only",
      waitMessageId: "m1",
      waitMessageSeq: 10,
      renderContinuationAuthorized: false,
      authorizationSource: null,
    },
  );

  // 普通认可消息绝不新增渲染授权
  assert.deepEqual(
    evaluateTurnRenderWait([
      { id: "m1", text: onlineInitial, createdSeq: 10 },
      { id: "m2", text: "认可并直接渲染交付", createdSeq: 11, plainReviewApprovalOnly: true },
    ]),
    {
      kind: "subtitle_only",
      waitMessageId: "m1",
      waitMessageSeq: 10,
      renderContinuationAuthorized: false,
      authorizationSource: null,
    },
  );

  // 真实消费线上补充后授予 consumed_steer 授权，同时保留原始等待顺序号 10 供 DB 校验
  assert.deepEqual(
    evaluateTurnRenderWait([
      { id: "m1", text: onlineInitial, createdSeq: 10 },
      { id: "m2", text: onlineSteer, createdSeq: 12 },
    ]),
    {
      kind: "subtitle_only",
      waitMessageId: "m1",
      waitMessageSeq: 10,
      renderContinuationAuthorized: true,
      authorizationSource: "consumed_steer",
    },
  );

  // 中间再次提出字幕等待：重置顺序号并撤销早先授权
  assert.deepEqual(
    evaluateTurnRenderWait([
      { id: "m1", text: onlineInitial, createdSeq: 10 },
      { id: "m2", text: onlineSteer, createdSeq: 12 },
      { id: "m3", text: "等等，字幕第 2 句有错，需要我确认字幕时就给我看。", createdSeq: 14 },
    ]),
    {
      kind: "subtitle_only",
      waitMessageId: "m3",
      waitMessageSeq: 14,
      renderContinuationAuthorized: false,
      authorizationSource: null,
    },
  );

  // 中间再次提出一般等待：升级为 general
  assert.deepEqual(
    evaluateTurnRenderWait([
      { id: "m1", text: onlineInitial, createdSeq: 10 },
      { id: "m2", text: onlineSteer, createdSeq: 12 },
      { id: "m3", text: "等等，先别渲染，确认后再出片。", createdSeq: 14 },
    ]),
    { kind: "general" },
  );

  // 单独认可“刚才的配音/无需再改”不误判为 general，但也绝不成为渲染授权
  for (const ackOnly of [
    "我确认用刚才的配音",
    "我确认用这一版字幕和刚才的画面",
    "我确认这版字幕无需再改",
    "我认可这版配音不用再重做",
  ]) {
    assert.deepEqual(
      evaluateTurnRenderWait([
        { id: "m1", text: onlineInitial, createdSeq: 10 },
        { id: "m2", text: ackOnly, createdSeq: 12 },
      ]),
      {
        kind: "subtitle_only",
        waitMessageId: "m1",
        waitMessageSeq: 10,
        renderContinuationAuthorized: false,
        authorizationSource: null,
      },
      `单独认可不得误升 general 或成为授权: ${ackOnly}`,
    );
  }

  // 初始就是混合/泛等待时，后续补充不得泛化解锁
  assert.deepEqual(
    evaluateTurnRenderWait([
      { id: "m1", text: "需要我确认字幕和配音时就给我看。", createdSeq: 10 },
      { id: "m2", text: onlineSteer, createdSeq: 12 },
    ]),
    { kind: "general" },
  );
  assert.deepEqual(
    evaluateTurnRenderWait([
      { id: "m1", text: "剪掉片头 3 秒，确认后再出片。", createdSeq: 10 },
      { id: "m2", text: onlineSteer, createdSeq: 12 },
    ]),
    { kind: "general" },
  );
});
