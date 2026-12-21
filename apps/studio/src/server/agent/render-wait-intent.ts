// 本地渲染（edit_video direct/patch/recut 与 render_project）的“等确认/暂不出片”窄判定。
// 原则：
// 1) 仅依据当前请求原文：全半角归一（NFKC）、去引用、跳过仅作历史转述的子句、剥离免等待短语；
// 2) 区分前置等待与后置交付/发布（如“剪好给我确认”“等我确认后再发布”应放行本地渲染）；
// 3) 不扩大到一般“确认”、剪辑参数否定（如“不改画幅”“不要配乐”“不要剪掉原声”）或已确认/免等待指令。

const QUOTED_SPAN =
  /“[^“”\n]*”|‘[^‘’\n]*’|「[^「」\n]*」|『[^『』\n]*』|《[^《》\n]*》|"[^"\n]*"|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/gi;

// 仅跳过明确作为历史转述的子句（如“刚才让你确认后再出片，现在我确认了”），绝不盲目切丢其他子句。
const HISTORY_REPORTED_CLAUSE =
  /^(?:(?:我|你)?(?:上次|上回|上轮|以前|先前|过去|曾经|之前|刚才|刚刚)(?:我|你)?(?:说|提到|提过|让|叫|要求|写)|(?:earlier|previously|last\s+time)\s+(?:i|we|you)\s+(?:said|asked|told|mentioned)\b)/i;

// 免等待短语：覆盖“不用/不需要/无需 [我/用户] 确认/等我”，绝不误剥“不要确认前就出片”或“don't render without confirmation”。
const ZH_NO_WAIT_PHRASE =
  /(?:(?:不用|不必|无需|无须|不需要)(?:再|先)?(?:等(?:着)?(?:我|用户|我们)?(?:确认|同意|批准|审批|审核|过目|看(?:完|过|一?下)?|回复|点头|说|再说)?|(?:问|再问|打招呼|征求)(?:我|用户|意见)?|(?:我|用户|我们)?(?:确认|过目|审批|审核)了?)|(?:别|不要)(?:再)?(?:等(?:着)?(?:我|用户)(?:确认|同意|过目|回复|看完|看过)?|问我|再问我|停下来?等我))/g;
const EN_NO_WAIT_PHRASE =
  /\b(?:no\s+need\s+to\s+(?:wait(?:\s+for\s+(?:me|my\s+(?:confirm(?:ation)?|approv(?:al|e)|review|ok(?:ay)?|reply|go-?ahead)))?|confirm(?:\s+first)?|ask(?:\s+me)?(?:\s+again)?|check\s+with\s+me)|(?:don'?t|do\s+not)\s+(?:wait(?:\s+for\s+(?:me|my\s+(?:confirm(?:ation)?|approv(?:al|e)|review|ok(?:ay)?|reply)))?|ask\s+me(?:\s+again)?|bother\s+confirming)|without\s+(?:waiting(?:\s+for\s+(?:me|my\s+(?:confirm(?:ation)?|approv(?:al|e)|review|ok(?:ay)?)))?|asking(?:\s+me)?(?:\s+again)?))\b/gi;

const SENTENCE_SPLIT = /[。!?;\n]+|\.(?!\d)/;

// —— 中文窄规则 ——

const ZH_POST_DELIVERY_ACT =
  "(?:发布|发表|发出(?:去)?|公开|上线|上架|投稿|推送|上传|分享|转发|外发|同步|定稿|入库)";
const ZH_POST_DELIVERY_WAIT = new RegExp(`(?:再|才)\\s*${ZH_POST_DELIVERY_ACT}`);
const ZH_AFTER_RENDER_DELIVERY = /(?:剪好|做好|拼好|合成好|渲染完|渲染好|出片后|出片完|导出后|成片)/;

const ZH_ALREADY_CONFIRMED = /(?:已|已经|我都|我已)(?:经)?(?:确认|同意|批准|看过|看完|核对)/;
// 排除“刚才/方才”的“才”与“无需/不用…再改/再修改/再重做”，不软化“不要再/别再/不再/勿再”等出片禁令。
const ZH_CONFIRM_THEN_ACT = new RegExp(
  `(?:确认|同意|认可|批准|审批|审阅|审核|过目|点头|核对|看过|看完)(?:好|完|无误|没问题|通过|过关|了)?(?:(?:[之以]?后)?\\s*(?:再|(?<![刚方])才)|[^,。!?;；\\n]{1,12}(?:[之以]?后)?\\s*(?:(?!(?<=无需|无须|不用|不必|不需要)再(?:改|修改|重做))再|(?<![刚方])才)(?!\\s*${ZH_POST_DELIVERY_ACT}))`,
);
const ZH_CONFIRM_AFTER_COMMA = new RegExp(
  `(?:确认|同意|批准|审批|审阅|审核|过目|点头|核对|看过|看完)(?:好|完|无误|没问题|通过|过关)?之?后\\s*,\\s*(?:再|才)\\s*(?!${ZH_POST_DELIVERY_ACT})`,
);
const ZH_WAIT_USER =
  /等(?:一?下)?(?:我|用户|我们)?(?:先)?(?:确认|同意|批准|审批|审阅|审核|过目|核对|回复|点头|决定|看(?:完|过|一?下)?|说(?:可以|行|好|剪|出片|渲染)?)/;
const ZH_BEFORE_RENDER_CONFIRM =
  /(?:出片|渲染|导出|剪辑|合并|合成|动手)(?:之)?前[^,\n]{0,8}(?:让我?|给我?|要我?|需(?:要)?|得|请|先)?(?:确认|同意|批准|审批|审阅|审核|过目|核对|看一?下)/;
const ZH_REQUIRE_USER_REVIEW =
  /(?:(?:先|请先|要|需|需要|得|必须)(?:让|给)?(?:我|用户|我们)|(?:我|用户|我们)(?:也|还)?(?<!不)(?:要|需|需要|得|必须))(?:先)?(?:确认|过目|审阅|审核|审批|批准|核对|把关)|先(?:把)?[^,\n]{1,12}(?:发给|发|给)(?:我|用户)(?:确认|过目|审阅|审核|核对)/;

// 仅覆盖出片/渲染/剪辑动作，严格排除“剪掉/剪去/剪除”以及“裁剪画幅/比例”等剪辑参数否定。
const ZH_RENDER_ACTION =
  "(?:出片|渲染|导出|剪辑|剪合|混剪|重剪|合并|拼接|合成|生成(?:成片|草稿|视频|剪辑|最终)|动刀|动手(?:剪|渲染|出片)?|裁成|剪成|剪出来|剪(?![掉去除]|(?:画面|画幅|比例|尺寸|黑边|边缘)))";
const ZH_RENDER_ACTION_RE = new RegExp(ZH_RENDER_ACTION);
const ZH_HOLD_PREFIX =
  "(?:先别|先不要|先不用|先不必|先不|暂不|暂时不|暂时别|暂时不要|别先|别急着|别着急|不要急着|先别急着|先别着急|还别|还不|还没让你?|先暂停|暂缓|先停下?别|不要现在|现在先?别|现在先?不要|不要直接|别直接|不要立刻|别立刻|不要马上|别马上|不要自动|别自动|别擅自|不要擅自)";
const ZH_BEFORE_CONFIRM_HOLD =
  "(?:(?:未经|没有经?过?)(?:我|用户)?(?:确认|同意|认可|批准|过目)[^,。!?;；\\n]{0,12}(?:前|之前)?|(?:我|用户)?(?:确认|同意|认可|批准|过目)[^,。!?;；\\n]{0,12}(?:前|之前)|(?:别|不要|不得|不可|不能)(?:在)?(?:我|用户)?(?:确认|同意|认可|批准|过目)[^,。!?;；\\n]{0,12}(?:前|之前)(?:就)?)(?:先)?(?:别|不要|不得|不可|不能|暂不|先不|勿|不要直接|别直接|别急着|就?别)?";
const ZH_HOLD_RENDER = new RegExp(`(?:${ZH_HOLD_PREFIX}|${ZH_BEFORE_CONFIRM_HOLD})\\s*${ZH_RENDER_ACTION}`);
// 覆盖整版/整片“先别做/暂不做”（锚定整分句与版本/成片主语，绝不误拦“配乐先别做/先别做字幕”等单轨排除）。
const ZH_WORK_OR_VERSION_SUBJECT =
  "(?:(?:这(?:一)?(?:个)?(?:版本|版|条|段|份|个)|该|当前(?:这[个版]?)?|新版?|它)(?:(?:的)?(?:版本|成片|视频|片子|短片|导览片|作品))?|(?:整条|整个|完整|最终)?(?:版本|成片|视频|片子|短片|导览片|作品))";
const ZH_HOLD_DO_WORK = new RegExp(
  `^(?:(?:请|麻烦|那|那就|还是|目前|现在|这里|这边)\\s*)*(?:`
    + `${ZH_WORK_OR_VERSION_SUBJECT}(?:也|都|还)?\\s*(?:${ZH_HOLD_PREFIX}|${ZH_BEFORE_CONFIRM_HOLD})\\s*(?:做|制作)(?:了|吧|啊|哈)?`
    + `|(?:${ZH_HOLD_PREFIX}|${ZH_BEFORE_CONFIRM_HOLD})\\s*(?:做|制作)(?:${ZH_WORK_OR_VERSION_SUBJECT}|它)?(?:了|吧|啊|哈)?`
    + `)$`,
);
const ZH_NO_RENDER_NOW = /(?:^|\s)(?:别|不要|不|勿)(?:去|先|直接|立刻|马上)?(?:出片|渲染|导出)(?:了|吧|啊|哈|$|\s)/;

const ZH_PLAN_NOUN =
  "(?:(?:剪辑|剪切|切点|镜头)?(?:方案|计划|列表|清单|大纲|建议|思路)|切点|剪切点|剪辑点|时间点|保留区间|参数|规格)";
const ZH_REPORT_VERB =
  "(?:给(?:我|用户)?(?:看(?:一?下|看)?)?|列(?:出|一?下)?|报(?:一?下|给(?:我|用户)?)?|发(?:给(?:我|用户)?)?|汇报|展示|提供|说(?:一?下)?|写(?:出|个|一份)|出(?:个|一份))";
const ZH_SHOW_USER =
  "(?:(?:发|报|列|递|交|展示)给?(?:我|用户)|(?:发|报|递|交|展示)?给?(?:我|用户)(?:看|过目|确认|核对)|让我?(?:看|过目|确认|核对))";
// 含“只要/只想/只需”看方案或要方案时要求分句收尾，避免条件句“只要看方案没问题就直接剪”或前置否定“不是只要看方案”误拦。
const ZH_ONLY_PLAN_END = `(?:[和与及、]${ZH_PLAN_NOUN})?(?:就行|即可|就好|就行了|就可以了|就行啦|而已|罢了|吧|啊|呀|哦|哈|呢|了)?$`;
const ZH_ONLY_PLAN = new RegExp(
  `(?<!(?:不|不是|不要|别|非|并非))(?:`
    + `(?:只|仅|光)(?:先)?(?:${ZH_REPORT_VERB}|看(?:一?下|看|一眼)?|做(?:个|一份))[^,\\n]{0,8}${ZH_PLAN_NOUN}`
    + `|(?:只|仅|光)(?:是)?(?:要|想|需|需要)(?:先)?(?:${ZH_REPORT_VERB}|看(?:一?下|看|一眼)?|做(?:个|一份))[^,\\n]{0,8}${ZH_PLAN_NOUN}${ZH_ONLY_PLAN_END}`
    + `|(?:只|仅)(?:要|需|需要)(?:个|一份|一版|一下|这[个份版])?${ZH_PLAN_NOUN}${ZH_ONLY_PLAN_END}`
    + `)`,
);
// 必须具备明确“先汇报/发给我看/再决定”语义，绝不误拦“先把参数改成 16:9 再渲染”“先按这个方案把片头剪了再出片”。
const ZH_PLAN_FIRST = new RegExp(
  `先(?:把)?(?:${ZH_REPORT_VERB}[^,\\n]{0,6}${ZH_PLAN_NOUN}[^,\\n]{0,8}(?:${ZH_SHOW_USER}|再(?:说|决定|定|剪|出片|渲染|继续|做)|就行|即可)|看(?:一?下|看)?[^,\\n]{0,6}${ZH_PLAN_NOUN}[^,\\n]{0,6}再(?:说|决定|定)|[^,\\n]{0,4}${ZH_PLAN_NOUN}[^,\\n]{0,6}${ZH_SHOW_USER})`
  + `|${ZH_PLAN_NOUN}[^,\\n]{0,4}先(?:发|报|列|给)?给?(?:我|用户)(?:看|过目|确认|核对)?`,
);
const ZH_SHORT_PLAN_FIRST = new RegExp(
  `^(?:(?:提示|注|注意|说明)\\s*:\\s*)?(?:请|麻烦)?先(?:把)?${ZH_REPORT_VERB}(?:(?:个|一下|一份)|[^,\\n]{1,6}[和与及、])?${ZH_PLAN_NOUN}(?:给我(?:看(?:一?下|看)?)?|吧|看看|一下)?$`,
);

// —— 英文窄规则 ——

const EN_RENDER_ACTION_RE =
  /\b(?:render(?:ing)?|export(?:ing)?|output(?:ting)?|edit(?:ing)?|cut(?:ting)?|trim(?:ming)?|recut(?:ting)?|patch(?:ing)?|merg(?:e|ing)|stitch(?:ing)?|assembl(?:e|ing)|generat(?:e|ing)|produc(?:e|ing))\b/i;
const EN_POST_DELIVERY_RE =
  /\b(?:before|until\s+i\s+(?:confirm|approve)|to)\s+(?:you\s+)?(?:publish(?:ing)?|post(?:ing)?|upload(?:ing)?|releas(?:e|ing)|shar(?:e|ing)|distribut(?:e|ing)|finaliz(?:e|ing)|deploy(?:ing)?|go(?:ing)?\s+live)\b|\b(?:publish(?:ing)?|post(?:ing)?|upload(?:ing)?|releas(?:e|ing)|finaliz(?:e|ing))\s+after\s+i\s+(?:confirm|approve)\b/i;

const EN_WAIT_PATTERNS: readonly RegExp[] = [
  /\b(?:wait(?:\s+for)?|hold(?:\s+off)?(?:\s+on)?|pause(?:\s+for)?)\b[^,.;!?\n]{0,36}\b(?:my\s+|user\s+)?(?:confirm(?:ation)?|approv(?:al|e)|review|ok(?:ay)?|sign-?off|go-?ahead|green\s+light|reply|response)\b/i,
  /\b(?:until|after|once)\s+(?:i|we|the\s+user|user)\s+(?:have\s+)?(?:confirm(?:ed)?|approv(?:ed|e)|review(?:ed)?|check(?:ed)?|ok(?:ay)?(?:ed)?|sign(?:ed)?\s+off|say\s+(?:so|ok|go|yes))\b/i,
  /\b(?:confirm(?:ation)?|approv(?:al|e)|review|ok(?:ay)?|sign-?off)\s+(?:first|before\s+(?:you\s+)?(?:render(?:ing)?|export(?:ing)?|output(?:ting)?|edit(?:ing)?|cut(?:ting)?|trim(?:ming)?|recut(?:ting)?|patch(?:ing)?|merg(?:e|ing)|generat(?:e|ing)|produc(?:e|ing)|start(?:ing)?|proceed(?:ing)?))\b/i,
  /\b(?:let\s+me\s+(?:confirm|approve|review|check|see)|check\s+with\s+me|ask\s+me|get\s+my\s+(?:ok|okay|confirm(?:ation)?|approv(?:al|e))|show\s+me\b[^,.;!?\n]{0,24})\b[^,.;!?\n]{0,24}\bbefore\s+(?:you\s+)?(?:render(?:ing)?|export(?:ing)?|output(?:ting)?|edit(?:ing)?|cut(?:ting)?|trim(?:ming)?|recut(?:ting)?|patch(?:ing)?|merg(?:e|ing)|generat(?:e|ing)|produc(?:e|ing)|start(?:ing)?|proceed(?:ing)?)\b/i,
  /\bbefore\s+(?:you\s+)?(?:render(?:ing)?|export(?:ing)?|output(?:ting)?|edit(?:ing)?|cut(?:ting)?|trim(?:ming)?|recut(?:ting)?|patch(?:ing)?|merg(?:e|ing)|generat(?:e|ing)\s+(?:the\s+)?(?:video|clip|cut|draft))\b[^,.;!?\n]{0,36}\b(?:confirm(?:ation)?|approv(?:al|e)|review|check\s+with\s+me|ask\s+me|show\s+me|tell\s+me|get\s+my\s+(?:ok|okay|approval|confirmation))\b/i,
  /\b(?:don'?t|do\s+not|never|not)\b[^,.;!?\n]{0,32}\bwithout\s+(?:my\s+|user\s+|first\s+)?(?:confirm(?:ation)?|approv(?:al|e)|review|ok(?:ay)?|sign-?off)\b/i,
];

const EN_HOLD_PATTERNS: readonly RegExp[] = [
  /\b(?:don'?t|do\s+not|never|hold\s+off(?:\s+on)?|stop|skip)\s+(?:(?:automatically|immediately|directly|go\s+ahead\s+and|start)\s+)?(?:render(?:ing)?|export(?:ing)?|output(?:ting)?|merg(?:e|ing)|stitch(?:ing)?|assembl(?:e|ing)|recut(?:ting)?|patch(?:ing)?|generat(?:e|ing)\s+(?:the\s+)?(?:video|clip|cut|draft|edit|film|final)|produc(?:e|ing)\s+(?:the\s+)?(?:video|clip|cut|draft|film|final)|(?:edit(?:ing)?|cut(?:ting)?|trim(?:ming)?)(?:\s+(?:it|this|the\s+(?:video|clip|footage)))?\s+(?:yet|now|first|for\s+now|automatically|right\s+now))\b/i,
  /\b(?:no|not)\s+(?:render(?:ing)?|export(?:ing)?|output(?:ting)?)(?:\s+(?:yet|now|for\s+now))?\b/i,
];

const EN_PLAN_PATTERNS: readonly RegExp[] = [
  /\b(?:only|just)\s+(?:show|list|give|share|tell|propose|outline|report|preview)\b[^,.;!?\n]{0,36}\b(?:plan|cut\s*points?|timestamps?|ranges?|edit\s+plan|proposal|specs?|params?|parameters?|list|outline|summary)\b/i,
  /\b(?:plan|cut\s*points?|timestamps?|specs?|outline)\s+only\b/i,
  /\b(?:show|list|give|share|report)\s+(?:me\s+)?(?:the\s+)?(?:edit\s+)?(?:plan|cut\s*points?|timestamps?|ranges?|specs?)\s+first\b/i,
];

function preprocess(text: string): string {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return "";
  return normalized
    .replace(QUOTED_SPAN, " ")
    .replace(ZH_NO_WAIT_PHRASE, " ")
    .replace(EN_NO_WAIT_PHRASE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchesZhWaitClause(clause: string): boolean {
  if (ZH_HOLD_RENDER.test(clause) || ZH_HOLD_DO_WORK.test(clause) || ZH_NO_RENDER_NOW.test(clause)) return true;
  if (ZH_BEFORE_RENDER_CONFIRM.test(clause)) return true;
  if (ZH_ONLY_PLAN.test(clause) || ZH_PLAN_FIRST.test(clause) || ZH_SHORT_PLAN_FIRST.test(clause)) return true;
  // 仅约束后置发布/定稿（如“等我确认后再发布”）不阻止本次本地渲染。
  if (ZH_POST_DELIVERY_WAIT.test(clause) && !ZH_RENDER_ACTION_RE.test(clause)) return false;
  if (!ZH_ALREADY_CONFIRMED.test(clause) && ZH_CONFIRM_THEN_ACT.test(clause)) return true;
  if (ZH_WAIT_USER.test(clause)) return true;
  if (ZH_REQUIRE_USER_REVIEW.test(clause) && !ZH_AFTER_RENDER_DELIVERY.test(clause)) return true;
  return false;
}

function matchesEnWaitClause(clause: string): boolean {
  if (EN_HOLD_PATTERNS.some(pattern => pattern.test(clause))) return true;
  if (EN_PLAN_PATTERNS.some(pattern => pattern.test(clause))) return true;
  if (EN_POST_DELIVERY_RE.test(clause) && !EN_RENDER_ACTION_RE.test(clause)) return false;
  return EN_WAIT_PATTERNS.some(pattern => pattern.test(clause));
}

function hasGeneralRenderWait(text: string): boolean {
  const prepared = preprocess(text);
  if (!prepared) return false;
  const sentences = prepared.split(SENTENCE_SPLIT).map(part => part.trim()).filter(Boolean);
  for (let sIndex = 0; sIndex < sentences.length; sIndex++) {
    const rawClauses = sentences[sIndex]!.split(",").map(part => part.trim()).filter(Boolean);
    const hasLaterSentence = sIndex < sentences.length - 1;
    const activeClauses = rawClauses.filter(
      (clause, index) => !((hasLaterSentence || index < rawClauses.length - 1) && HISTORY_REPORTED_CLAUSE.test(clause)),
    );
    if (activeClauses.some(clause => matchesZhWaitClause(clause) || matchesEnWaitClause(clause))) {
      return true;
    }
    // 跨单个逗号的前置条件（如“我确认后，再出片”），排除已确认与后置发布。
    const joined = activeClauses.join(", ");
    if (!ZH_ALREADY_CONFIRMED.test(joined) && ZH_CONFIRM_AFTER_COMMA.test(joined)) {
      return true;
    }
  }
  return false;
}

export type RenderWaitKind = "none" | "subtitle_only" | "general";

export interface RenderWaitClassification {
  kind: RenderWaitKind;
  /** 仅当消息本身明确下达“字幕通过/确认后再继续渲染/出片/交付”委托时为 true；单点普通认可或仅看字幕为 false。 */
  delegatesRenderAfterSubtitle: boolean;
}

export interface TurnWaitMessage {
  id: string;
  text: string;
  createdSeq: number;
  /** 是否为面板普通「认可」（approve）结构化消息；普通认可不新增渲染授权。 */
  plainReviewApprovalOnly?: boolean;
  /** 冻结的等待分类（优先于重跑原文解析，确保工具与 Pi 共享统一冻结事实）。 */
  renderWait?: RenderWaitClassification;
  /** 冻结的字幕确认后恢复直接渲染授权标记。 */
  explicitResumeRenderAfterSubtitle?: boolean;
}

export type TurnRenderWaitDecision =
  | { kind: "none" }
  | { kind: "general" }
  | {
      kind: "subtitle_only";
      waitMessageId: string;
      waitMessageSeq: number;
      renderContinuationAuthorized: boolean;
      authorizationSource: "initial_delegation" | "consumed_steer" | null;
    };

// 仅匹配无歧义、完整的“仅等字幕确认”子句（整句/整子句锚定，杜绝“字幕和配音”“字幕与切点”等混合待审漏判）。
const SUBTITLE_NOUN = "(?:(?:这|该|当前)?版?字幕)";
const SUBTITLE_ALREADY_APPROVED = /(?:已|已经|我都|我已)(?:经)?(?:确认|同意|认可|批准|通过|看过|看完|核对)/;
const SUBTITLE_ONLY_REVIEW_CLAUSE_RE = new RegExp(
  `^(?:请|麻烦)?(?:`
    + `(?:如果|若)?需要(?:我|用户)(?:先)?确认${SUBTITLE_NOUN}时(?:就)?(?:先)?(?:发给|发|给)(?:我|用户)?(?:看(?:一?下|看)?|确认|核对)?`
    + `|(?:请)?先(?:让|给)(?:我|用户)(?:确认|过目|核对|审核|审阅|看(?:一?下|看)?)(?:一?下)?${SUBTITLE_NOUN}`
    + `|先(?:把)?${SUBTITLE_NOUN}(?:发给|发|给)(?:我|用户)(?:看(?:一?下|看)?|确认|过目|核对)`
    + `|${SUBTITLE_NOUN}(?:先)?(?:发给|发|给)(?:我|用户)(?:看(?:一?下|看)?|确认|过目|核对)`
    + `|(?:我|用户)?(?:先)?看(?:完|过|一?下|看)?${SUBTITLE_NOUN}(?:[之以]?后)?\\s*,?\\s*(?:再|才)(?:出片|渲染|导出|剪辑|合并|合成|交付|继续|说|决定|定)`
    + `|(?:等(?:一?下)?(?:我|用户)?(?:先)?(?:确认|核对|看过|看完)(?:好|完)?${SUBTITLE_NOUN}|${SUBTITLE_NOUN}(?:经?(?:我|用户))?(?:确认|认可|通过)(?:好|完)?)(?:[之以]?后)?(?:再说|再决定|再定)?`
    + `|(?:渲染|出片|导出|剪辑)(?:之)?前(?:先)?(?:让|给)(?:我|用户)(?:确认|过目|核对|看(?:一?下|看)?)(?:一?下)?${SUBTITLE_NOUN}`
    + `|(?:未经(?:我|用户)?确认|(?:我|用户)?确认)${SUBTITLE_NOUN}(?:之)?前(?:先)?(?:别|不要|不得|不可|不能)(?:直接)?(?:出片|渲染|导出|剪辑)`
    + `)$`,
);
const SUBTITLE_ONLY_DELEGATE_CLAUSE_RE = new RegExp(
  `^(?:请|麻烦)?(?:等(?:一?下)?(?:我|用户)?(?:确认|认可|批准|核对)(?:好|完)?${SUBTITLE_NOUN}|(?:我|用户)?(?:确认|认可|批准|核对)(?:好|完)?${SUBTITLE_NOUN}|${SUBTITLE_NOUN}(?:经?(?:我|用户))?(?:确认|认可|批准|通过|过关))(?:通过|过关|无误|没问题|完|好|了)?(?:[之以]?后)?\\s*,?\\s*(?:再|才|就|直接|继续|接着)(?:直接|继续|接着|帮我|给我)?(?:剪辑|剪合|混剪|重剪|合并|拼接|合成|渲染|出片|导出|交付|做完)(?:(?:、|并|和)?(?:剪辑|渲染|出片|导出|交付)){0,2}(?:完整|最终|这[条版份个])?(?:导览片|成片|视频|短片|作品|片子)?(?:吧)?$`,
);
// 剥离“仅等字幕”子句后，若剩余子句仍表达用户还需审阅/确认/先看/先听（不穷举具体素材名），保守归入 general。
const REMAINING_USER_REVIEW_WAIT_RE =
  /(?:(?<!不)(?:也|还)?(?:要|需|需要|得|必须)(?:先|让|给)?(?:我|用户|我们)?(?:先)?(?:确认|过目|审阅|审核|审批|批准|核对|把关|看(?:一?下|看|完|过)?|听(?:一?下|听|完|过)?|试听)|先(?:让|给)?(?:我|用户|我们)(?:确认|过目|审阅|审核|审批|批准|核对|把关|看(?:一?下|看)?|听(?:一?下|听)?|试听)|(?:我|用户|我们)(?:也|还)?(?:先)?(?:看(?:一?下|看|完|过)?|听(?:一?下|听|完|过)?|试听|确认|过目|核对)(?:一?下)?(?:再|才|$))/;
const CONDITIONAL_OR_QUESTION_RE =
  /[?？]|(?:吗|(?<![这那怎什多])么(?=$|[\s,。!;；])|呢(?=$|[\s,。!;；])|要不要|能不能|可不可以|是否|如果|要是|假如|倘若|万一|除非|若(?:是|有|能|没问题)|再说|再决定|再定|暂缓|暂停|(?:^|[,。!?;；\s])等(?:一?下|等)(?=$|[,。!?;；\s]))/;

function hasRemainingReviewWait(remainingSentences: readonly string[]): boolean {
  for (const sentence of remainingSentences) {
    for (const clause of sentence.split(",").map(part => part.trim()).filter(Boolean)) {
      if (ZH_AFTER_RENDER_DELIVERY.test(clause) || SUBTITLE_ALREADY_APPROVED.test(clause)) continue;
      if (ZH_POST_DELIVERY_WAIT.test(clause) && !ZH_RENDER_ACTION_RE.test(clause)) continue;
      if (REMAINING_USER_REVIEW_WAIT_RE.test(clause)) return true;
    }
  }
  return false;
}

/**
 * 细分单条消息的等待意图：先剥离无歧义完整的“仅等字幕”子句，对其余部分原样复用 hasGeneralRenderWait；
 * 只要其余部分仍命中一般等待/暂不出片/混合待审，即保持 general 不放宽。
 */
export function classifyRenderWaitIntent(text: string): RenderWaitClassification {
  const prepared = preprocess(text);
  if (!prepared) return { kind: "none", delegatesRenderAfterSubtitle: false };
  const sentences = prepared.split(SENTENCE_SPLIT).map(part => part.trim()).filter(Boolean);
  let sawSubtitleOnly = false;
  let delegatesRender = false;
  const remainingSentences: string[] = [];

  for (let sIndex = 0; sIndex < sentences.length; sIndex++) {
    const rawClauses = sentences[sIndex]!.split(",").map(part => part.trim()).filter(Boolean);
    const hasLaterSentence = sIndex < sentences.length - 1;
    const activeClauses = rawClauses.filter(
      (clause, index) => !((hasLaterSentence || index < rawClauses.length - 1) && HISTORY_REPORTED_CLAUSE.test(clause)),
    );
    const kept: string[] = [];
    for (let i = 0; i < activeClauses.length; i++) {
      const clause = activeClauses[i]!;
      const pair = i + 1 < activeClauses.length ? `${clause}, ${activeClauses[i + 1]!}` : null;
      if (pair && !SUBTITLE_ALREADY_APPROVED.test(pair) && SUBTITLE_ONLY_DELEGATE_CLAUSE_RE.test(pair)) {
        sawSubtitleOnly = true;
        delegatesRender = true;
        i += 1;
        continue;
      }
      if (pair && !SUBTITLE_ALREADY_APPROVED.test(pair) && SUBTITLE_ONLY_REVIEW_CLAUSE_RE.test(pair)) {
        sawSubtitleOnly = true;
        i += 1;
        continue;
      }
      if (!SUBTITLE_ALREADY_APPROVED.test(clause) && SUBTITLE_ONLY_DELEGATE_CLAUSE_RE.test(clause)) {
        sawSubtitleOnly = true;
        delegatesRender = true;
        continue;
      }
      if (!SUBTITLE_ALREADY_APPROVED.test(clause) && SUBTITLE_ONLY_REVIEW_CLAUSE_RE.test(clause)) {
        sawSubtitleOnly = true;
        continue;
      }
      kept.push(clause);
    }
    if (kept.length > 0) remainingSentences.push(kept.join(", "));
  }

  const remainingText = remainingSentences.join("。");
  if (!sawSubtitleOnly) {
    return { kind: hasGeneralRenderWait(text) ? "general" : "none", delegatesRenderAfterSubtitle: false };
  }
  if (remainingText && (hasGeneralRenderWait(remainingText) || hasRemainingReviewWait(remainingSentences))) {
    return { kind: "general", delegatesRenderAfterSubtitle: false };
  }
  return {
    kind: "subtitle_only",
    delegatesRenderAfterSubtitle: delegatesRender && !CONDITIONAL_OR_QUESTION_RE.test(prepared),
  };
}

/**
 * 判断本轮用户请求是否明确要求“等确认后再出片 / 暂不渲染 / 只看方案”。
 * 命中时应阻止立即本地渲染（edit_video direct/patch/recut 与 render_project），让助手先在对话汇报方案等确认。
 */
export function isRenderWaitingForConfirmation(text: string): boolean {
  return classifyRenderWaitIntent(text).kind !== "none";
}

// 强绑定的后续补充授权判定：整子句正向约束（^...$），仅放行明确指向出片/视频交付或“直接渲染”的完整祈使句，
// 拒绝“导出字幕/SRT”“合并字幕/配乐”“交付文案”“剪辑师看看脚本”“渲染之前先给方案”及普通认可、引用、疑问、条件与否定。
const RESUME_RENDER_NEGATION_OR_WATCH_RE =
  /(?:别|不要|不用|不必|无需|无须|勿|不能|不可|不得|暂不|先不|停止|取消|没(?:有)?(?:让|叫|要|授权))[^,。!?;；\n]{0,14}(?:出片|渲染|导出|剪辑|剪合|混剪|重剪|合并|拼接|合成|交付)|(?:只看|仅看|先看|只查|仅查|不要改|别改)/;
const RESUME_VIDEO_TARGET = "(?:完整|最终|这[条版份个])?(?:导览片|成片|视频|短片|影片|作品|片子)";
const RESUME_SOURCE_PREFIX =
  "(?:(?:就)?(?:用|按|照|把)(?:现有(?:的)?素材|这版(?:字幕(?:和配音)?|配音|素材)?|当前(?:素材|字幕|版本)?|已认可(?:的)?(?:字幕|素材|版本)?|原(?:有)?素材|上面(?:的)?素材|这条(?:视频|导览片|成片|片子)?|导览片|成片|视频)(?:(?:和|与|及)(?:这版)?(?:字幕|配音|素材))?)";
const RESUME_DIRECT_RENDER_CLAUSE_RE = new RegExp(
  `^(?:(?:好的?|行|嗯|那|那就|可以)?\\s*)?(?:(?:请|麻烦)?(?:帮我|给我)|请|麻烦)?(?:现在|直接|立刻|马上|继续|开始)?${RESUME_SOURCE_PREFIX}?(?:直接|现在|立刻|马上|继续|接着)?(?:`
    + `(?:剪辑|剪合|混剪|重剪|合并|拼接|合成)(?:[、和与并及](?:剪辑|渲染|出片|导出|交付))*[、和与并及]?(?:渲染|出片|导出|交付)(?:[、和与并及](?:渲染|出片|导出|交付))*(?:${RESUME_VIDEO_TARGET})?`
    + `|(?:剪辑|剪合|混剪|重剪|合并|拼接|合成)(?:成|为|完|好)?${RESUME_VIDEO_TARGET}`
    + `|(?:渲染|导出|交付)(?:[、和与并及](?:渲染|出片|导出|交付))*${RESUME_VIDEO_TARGET}`
    + `|(?:直接|现在|继续|开始|立刻|马上)?(?:渲染|出片)(?:(?:、|并|和)?(?:渲染|出片|导出|交付))?(?:${RESUME_VIDEO_TARGET})?`
    + `)(?:吧|了)?$`,
);

export function isExplicitResumeRenderAfterSubtitle(text: string): boolean {
  const unquoted = text.normalize("NFKC").trim().replace(QUOTED_SPAN, " ").replace(/\s+/g, " ").trim();
  if (!unquoted) return false;
  if (classifyRenderWaitIntent(text).kind !== "none") return false;
  if (CONDITIONAL_OR_QUESTION_RE.test(unquoted) || RESUME_RENDER_NEGATION_OR_WATCH_RE.test(unquoted)) return false;

  const sentences = unquoted.split(SENTENCE_SPLIT).map(part => part.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const clauses = sentence.split(",").map(part => part.trim()).filter(Boolean);
    for (const clause of clauses) {
      if (HISTORY_REPORTED_CLAUSE.test(clause)) continue;
      if (RESUME_DIRECT_RENDER_CLAUSE_RE.test(clause)) return true;
    }
  }
  return false;
}

/**
 * 按本轮已消费真实用户消息先后顺序评估渲染等待状态：
 * - 任一已消费消息命中一般等待/混合待审（general），整轮保持 general；
 * - 仅等字幕（subtitle_only）记录等待消息顺序号，后续再次等待会刷新顺序号并重新收紧；
 * - 仅当具备“字幕通过后继续渲染委托”或后续已消费非普通认可补充明确要求继续剪辑交付时，才允许进入数据库核验解锁。
 */
export function evaluateTurnRenderWait(messages: readonly TurnWaitMessage[]): TurnRenderWaitDecision {
  let state: TurnRenderWaitDecision = { kind: "none" };
  for (const msg of messages) {
    const wait = msg.renderWait ?? classifyRenderWaitIntent(msg.text);
    if (wait.kind === "general") {
      state = { kind: "general" };
      continue;
    }
    if (wait.kind === "subtitle_only") {
      if (state.kind === "general") continue;
      state = {
        kind: "subtitle_only",
        waitMessageId: msg.id,
        waitMessageSeq: msg.createdSeq,
        renderContinuationAuthorized: wait.delegatesRenderAfterSubtitle,
        authorizationSource: wait.delegatesRenderAfterSubtitle ? "initial_delegation" : null,
      };
      continue;
    }
    const resumesAfterSubtitle = msg.explicitResumeRenderAfterSubtitle ?? isExplicitResumeRenderAfterSubtitle(msg.text);
    if (state.kind === "subtitle_only" && !msg.plainReviewApprovalOnly && resumesAfterSubtitle) {
      state = {
        ...state,
        renderContinuationAuthorized: true,
        authorizationSource: "consumed_steer",
      };
    }
  }
  return state;
}
