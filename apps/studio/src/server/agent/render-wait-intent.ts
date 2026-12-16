// 本地渲染（edit_video direct/patch/recut 与 render_project）的“等确认/暂不出片”窄判定。
// 原则：
// 1) 仅依据当前请求原文：全半角归一（NFKC）、去引用、跳过仅作历史转述的子句、剥离免等待短语；
// 2) 区分前置等待与后置交付/发布（如“剪好给我确认”“等我确认后再发布”应放行本地渲染）；
// 3) 不扩大到一般“确认”、剪辑参数否定（如“不改画幅”“不要配乐”“不要剪掉原声”）或已确认/免等待指令。

const QUOTED_SPAN =
  /“[^“”\n]*”|‘[^‘’\n]*’|「[^「」\n]*」|『[^『』\n]*』|《[^《》\n]*》|"[^"\n]*"|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/gi;

// 仅跳过明确作为历史转述的子句（如“刚才让你确认后再出片，现在我确认了”），绝不盲目切丢其他子句。
const HISTORY_REPORTED_CLAUSE =
  /^(?:(?:上次|上回|上轮|以前|先前|过去|曾经|之前|刚才|刚刚)(?:我|你)?(?:说|提到|提过|让|叫|要求|写)|(?:earlier|previously|last\s+time)\s+(?:i|we|you)\s+(?:said|asked|told|mentioned)\b)/i;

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
const ZH_CONFIRM_THEN_ACT =
  /(?:确认|同意|批准|审批|审阅|审核|过目|点头|核对|看过|看完)(?:好|完|无误|没问题|通过|过关|了)?(?:之?后)?\s*(?:再|才)/;
const ZH_CONFIRM_AFTER_COMMA = new RegExp(
  `(?:确认|同意|批准|审批|审阅|审核|过目|点头|核对|看过|看完)(?:好|完|无误|没问题|通过|过关)?之?后\\s*,\\s*(?:再|才)\\s*(?!${ZH_POST_DELIVERY_ACT})`,
);
const ZH_WAIT_USER =
  /等(?:一?下)?(?:我|用户|我们)?(?:先)?(?:确认|同意|批准|审批|审阅|审核|过目|核对|回复|点头|决定|看(?:完|过|一?下)?|说(?:可以|行|好|剪|出片|渲染)?)/;
const ZH_BEFORE_RENDER_CONFIRM =
  /(?:出片|渲染|导出|剪辑|合并|合成|动手)(?:之)?前[^,\n]{0,8}(?:让我?|给我?|要我?|需(?:要)?|得|请|先)?(?:确认|同意|批准|审批|审阅|审核|过目|核对|看一?下)/;
const ZH_REQUIRE_USER_REVIEW =
  /(?:先|请先|要|需|需要|得|必须)(?:让|给)?(?:我|用户|我们)(?:先)?(?:确认|过目|审阅|审核|审批|批准|核对|把关)/;

// 仅覆盖出片/渲染/剪辑动作，严格排除“剪掉/剪去/剪除”以及“裁剪画幅/比例”等剪辑参数否定。
const ZH_RENDER_ACTION =
  "(?:出片|渲染|导出|剪辑|剪合|混剪|重剪|合并|拼接|合成|生成(?:成片|草稿|视频|剪辑|最终)|动刀|动手(?:剪|渲染|出片)?|裁成|剪成|剪出来|剪(?![掉去除]|(?:画面|画幅|比例|尺寸|黑边|边缘)))";
const ZH_RENDER_ACTION_RE = new RegExp(ZH_RENDER_ACTION);
const ZH_HOLD_PREFIX =
  "(?:先别|先不要|先不用|先不必|先不|暂不|暂时不|暂时别|暂时不要|别先|别急着|别着急|不要急着|先别急着|先别着急|还别|还不|还没让你?|先暂停|暂缓|先停下?别|不要现在|现在先?别|现在先?不要|不要直接|别直接|不要立刻|别立刻|不要马上|别马上|不要自动|别自动|别擅自|不要擅自)";
const ZH_BEFORE_CONFIRM_HOLD =
  "(?:(?:未经|没有经?过?)(?:我|用户)?(?:确认|同意|批准|过目)(?:前|之前)?|(?:我|用户)?(?:确认|同意|批准|过目)(?:前|之前)|(?:别|不要|不得|不可|不能)(?:在)?(?:我|用户)?(?:确认|同意|批准|过目)(?:前|之前)(?:就)?)(?:先)?(?:别|不要|不得|不可|不能|暂不|先不|勿|不要直接|别直接|别急着|就?别)?";
const ZH_HOLD_RENDER = new RegExp(`(?:${ZH_HOLD_PREFIX}|${ZH_BEFORE_CONFIRM_HOLD})\\s*${ZH_RENDER_ACTION}`);
const ZH_NO_RENDER_NOW = /(?:^|\s)(?:别|不要|不|勿)(?:去|先|直接|立刻|马上)?(?:出片|渲染|导出)(?:了|吧|啊|哈|$|\s)/;

const ZH_PLAN_NOUN =
  "(?:(?:剪辑|剪切|切点|镜头)?(?:方案|计划|列表|清单|大纲|建议|思路)|切点|剪切点|剪辑点|时间点|保留区间|参数|规格)";
const ZH_REPORT_VERB =
  "(?:给(?:我|用户)?(?:看(?:一?下|看)?)?|列(?:出|一?下)?|报(?:一?下|给(?:我|用户)?)?|发(?:给(?:我|用户)?)?|汇报|展示|提供|说(?:一?下)?|写(?:出|个|一份)|出(?:个|一份))";
const ZH_SHOW_USER =
  "(?:(?:发|报|列|递|交|展示)给?(?:我|用户)|(?:发|报|递|交|展示)?给?(?:我|用户)(?:看|过目|确认|核对)|让我?(?:看|过目|确认|核对))";
const ZH_ONLY_PLAN = new RegExp(
  `(?:只|仅|光)(?:先)?(?:${ZH_REPORT_VERB}|看(?:一?下|看)?|做(?:个|一份))[^,\\n]{0,8}${ZH_PLAN_NOUN}`,
);
// 必须具备明确“先汇报/发给我看/再决定”语义，绝不误拦“先把参数改成 16:9 再渲染”“先按这个方案把片头剪了再出片”。
const ZH_PLAN_FIRST = new RegExp(
  `先(?:把)?(?:${ZH_REPORT_VERB}[^,\\n]{0,6}${ZH_PLAN_NOUN}[^,\\n]{0,8}(?:${ZH_SHOW_USER}|再(?:说|决定|定|剪|出片|渲染|继续|做)|就行|即可)|看(?:一?下|看)?[^,\\n]{0,6}${ZH_PLAN_NOUN}[^,\\n]{0,6}再(?:说|决定|定)|[^,\\n]{0,4}${ZH_PLAN_NOUN}[^,\\n]{0,6}${ZH_SHOW_USER})`
  + `|${ZH_PLAN_NOUN}[^,\\n]{0,4}先(?:发|报|列|给)?给?(?:我|用户)(?:看|过目|确认|核对)?`,
);
const ZH_SHORT_PLAN_FIRST = new RegExp(
  `^(?:(?:提示|注|注意|说明)\\s*:\\s*)?(?:请|麻烦)?先(?:把)?${ZH_REPORT_VERB}(?:个|一下|一份)?${ZH_PLAN_NOUN}(?:给我(?:看(?:一?下|看)?)?|吧|看看|一下)?$`,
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
  if (ZH_HOLD_RENDER.test(clause) || ZH_NO_RENDER_NOW.test(clause)) return true;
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

/**
 * 判断本轮用户请求是否明确要求“等确认后再出片 / 暂不渲染 / 只看方案”。
 * 命中时应阻止立即本地渲染（edit_video direct/patch/recut 与 render_project），让助手先在对话汇报方案等确认。
 */
export function isRenderWaitingForConfirmation(text: string): boolean {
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
