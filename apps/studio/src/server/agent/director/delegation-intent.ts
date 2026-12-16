// 明确完整成片全权委托与接续保护的 fail-closed 意图判定。
// 设计原则：不靠堆砌巨型正则穷举同义词，而是：
// 1) 先剥引文与历史对比，再以严格 fail-closed 护栏拦截疑问、否定、取消、暂缓/条件、仅要原片、试片小样与转述；
// 2) 正向采用简明双轴语义判定（完整成片交付终点 × 全权/全流程/出片后自动接续委托），让 Pi 处理细粒度创作语义，
//    服务端仅兜底守住“普通 Flow 不擅自剪、明确完整成片才接续、否定/条件/历史/暂缓必拦”的硬边界。

const QUOTED_SPAN = /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"\n]*"|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/gi;

// 历史/上轮对比句：例如“上次全权委托你做成片，这次只要两段原片”。
// 若包含历史时间词，优先只看“这次/本次/现在”之后的当前诉求，避免把历史委托当成当前委托；
// 但“刚才/之前的脚本/素材/方案”仅指代既有创作输入，不视为历史委托回忆。
const ZH_CURRENT_TURN_PIVOT = /(?:这次|这回|本次|本轮|现在|今天|当前|但(?:是)?|不过|可是)/;
const ZH_HISTORY_MARKER = /(?:上次|上回|上轮|以前|先前|过去|曾经|(?:之前|刚才|刚刚)(?!的?(?:脚本|文案|分镜|台词|方案|素材|参考图|图片|视频|原片|音乐|配音|设定|大纲|主题|风格|内容)))/;

// 无害放行短语（表达“无需等待我/无需再问我”）：在跑否定与延后护栏前剥离，避免被“不用/等我”误杀。
const ZH_NO_WAIT_PERMISSION = /(?:不用|不要|不必|无需|无须)(?:再)?(?:等我(?:确认|看完|回复|再说)?|问我|再问(?:我)?|征求我|停下来?等我)/g;
const EN_NO_WAIT_PERMISSION = /\b(?:no\s+need\s+to\s+wait(?:\s+for\s+me)?|don'?t\s+wait(?:\s+for\s+me)?|without\s+waiting(?:\s+for\s+me)?|without\s+asking(?:\s+me)?(?:\s+again)?)\b/gi;

const ZH_QUESTION_OR_STATUS = /(?:吗|(?<![这那怎什多])么(?=$|[\s,。!;；])|呢(?=$|[\s,。!;；])|好不好|行不行|能不能|可不可以|会不会|要不要|是否|怎么|如何|怎样|为什么|为何|啥时候|几时|还是|进度|多久|多长时间|多少(?:时间|钱|积分|点)?|(?:要|需|需要)几(?:分钟|秒钟?)|(?:好|完|成|成功|出来|结束|出片|渲染)了?没(?:有)?|没(?:有)?(?=$|[\s,。!;；]))/;

// 明确只要原片/拒绝剪辑或取消自动接续（允许“先别着急剪”“不允许自动剪辑或合并”等表达）。
const ZH_RAW_ONLY_OR_NEGATION = /(?:(?:只|仅)(?:要|需|需要|交|出|生成|给|看|留|保留)(?:几|两|一|三|四|五|六|七|八|\d+)?(?:条|段|镜|个)?原片|(?:别|不要|不用|不必|无须|无需|勿|不能|不可|不可以|不允许|不许|不得|暂不|先不|还不|不准|禁止|停止|取消|放弃|撤回|中止|关掉|关闭)[^,。!?;；\n]{0,8}(?:自动|接续|剪辑|剪合|重剪|混剪|粗剪|精剪|裁剪|裁切|合并|合拼|拼接|拼起来|拼成|合成|成片|剪(?!掉(?:原声|声音|音频|人声|对白|旁白|配乐|音乐)))|(?:^|[,。!?;；\s])不(?:自动|接续|剪|剪辑|合并|拼接|合成)(?:了|吧|哈|呀|啊|$|[,。!?;；\s])|没(?:有)?(?:说|让|叫|要|委托|授权|打算|准备)[^,。!?;；\n]{0,20}(?:自动|接续|剪|合并|拼接|合成|成片))/;

// 暂缓、延后、条件、仅预览、先小样、先交原片/待审阅/前置审批：通用拦截“先交付全部原片”“剪辑这步要我过目才行”“先把分镜发我看下”“先给我…，确认再继续”“先别着急剪，之后全权交给你做成片”等。
const ZH_DEFER_OR_CONDITION = /(?:等[^,。!?;；\n]{0,14}(?:再|才|就|后)|等(?:我|用户)?(?:确认|看完|看过|同意|回复|说|决定|过目)|(?:要|需|需要|得|必须)?(?:我|用户)(?:过目|把关|审阅|审核|审批|审一下|确认)(?:才行|才能|再|后|$|[,。!?;；])|(?:确认|过目|审阅|审核|审批|同意|认可|批准|满意|看过|看完|核对|点头|通过)(?:通过|过关|无误|没问题|了|完|之?后){0,2}(?:再|才)|暂缓|暂停|先停(?:一?下|住)?|先别(?:着急|急着?|忙着?)?|稍后|回头|晚点|过会|过一会儿|等会|等一下|待会|待会儿|改天|下次|以后再?|之后(?:再|全权|交给|委托|剪|合|拼|混剪|做|成片)|后面再?|再说|再决定|再定|(?:先|只|仅)(?:看看|看一?下|看原片|预览|观望|保留原片|放着|交原片|出原片|出小样|试一?下|做个?小样|做个?预览|跑个?小样|看个?样片)|先(?:交付|交|出|给|发)[^,。!?;；\n]{0,10}(?:原片|分镜|脚本|大纲|方案|初稿|草稿|小样|样片)|先(?:把)?[^,。!?;；\n]{0,14}(?:发|给|交|呈)(?:我|用户)(?:看|过目|审)|先(?:生成|出)[^,。!?;；\n]{0,16}(?:后|完|了)?再?(?:看|决定|定|说|商量|合并|剪)|如果|要是|假如|倘若|万一|假设|一旦|若(?:是|有|能|需要|满意|效果))/;

const ZH_META_OR_REPORTED = /(?:讲解|解释|说明一下|介绍(?:一下)?|教我?|演示|举例|分析一下|讨论|探讨|聊聊|说说|咨询|了解一下|适合|值得|(?:给|提|出)(?:我)?(?:个|一份|点|些|一下)?[^,。!?;；\n]{0,16}(?:建议|方案|提议|思路|想法)|写(?:个|一份|一段)?[^,。!?;；\n]{0,24}(?:脚本|文案|教程|指南|方案|说明|步骤)|计划|打算|(?:我|先|再|还在|正在)考虑|纠结|转述|原话是|(?:^|[,。!?;；\s])(?:(?:他|她|他们|她们|别人|同事|老板|客户|朋友|导演|产品|文档里?|系统里?|上面|前面)(?:刚才|刚刚|之前|上次|上轮|有|曾)?|(?:你|我)(?:刚才|刚刚|之前|上次|上轮))(?:说|提到|提过|写着|写道|让|叫|建议|要求))/;

const EN_DISQUALIFIER = /(?:^|[.!?;,\n]\s*)(?:how|what|why|when|where|which|who|can|could|would|should|shall|will|is|are|do|does|did|may|has|have)\b|\b(?:status|progress|update|finished|done|ready|how\s+long|eta|pause|postpone|defer|wait|not\s+now|not\s+yet|if|unless|whether|until|later|maybe|perhaps|might|suppose|assuming|in\s+case|explain|describe|tutorial|guide|suggest|propose|proposal|recommend|discuss|brainstorm|plan(?:ning)?\s+to|thinking\s+(?:of|about)|considering|preview\s+only|only\s+preview|raw\s+clips?\s+only|only\s+(?:the\s+)?raw\s+clips?|sample\s+first|small\s+sample|just\s+(?:preview|watch|check)|leave\s+(?:them|it)\s+as\s+is)\b|\b(?:he|she|they|someone|boss|client|colleague|you)\s+(?:said|told|asked|mentioned|wrote|suggested)\b|\b(?:don'?t|do\s+not|never|not|no|avoid|skip|stop|cancel|abort|hold\s+off(?:\s+on)?|without)\b[^,.;!?\n]{0,28}\b(?:auto(?:matic(?:ally)?)?|continue|continuation|edit|cut|trim|merge|splice|stitch|concat(?:enate)?|combine|assemble|deliver|film|final)\b/i;

// —— 简明双轴正向意图 ——
// 轴 1：明确指向最终完整成片/合并成片终点（允许自然形容词与常见量词，如“完整横屏成片”“一部60秒广告成片”“从素材到成片”“原片生成后直接帮我剪到10秒”“出好原片后直接帮我合并到20秒”）。
const ZH_COMPLETE_DELIVERABLE = /(?:完整(?:的)?(?:[^\n,。!?;；]{0,12})?(?:宣传片|广告片|专题片|微电影|vlog|短片|视频|成片|作品|片子)|最终(?:的)?(?:[^\n,。!?;；]{0,12})?(?:宣传片|短片|视频|成片|作品)|(?:合并|拼|剪|混剪|合成)成片|(?:做|制作|剪|拼|合成|产出|交付)成?(?:一条|一段|一个|一部|一支)?(?:\d{1,3}\s*(?:秒钟?|s)\s*(?:的)?)?(?:完整的?|最终的?)?(?:[^\n,。!?;；]{0,10})?成片|(?:直接|最后)(?:给|交给|要)(?:我)?(?:一条|一段|一个|一部|一支)?(?:完整的?|最终的?)?(?:[^\n,。!?;；]{0,10})?(?:成片|视频|短片|宣传片)|(?:直接|一口气|全程|从头到尾)(?:做|制作|产出|交付)(?:一条|一段|一个|一部|一支)?(?:\d{1,3}\s*(?:秒钟?|s)\s*(?:的)?)?(?:完整的?)?(?:[^\n,。!?;；]{0,10})?(?:成片|宣传片|广告片|短片|视频)|从(?:生成|素材|脚本|零|头)到(?:成片|交付)|(?:(?:原片|素材|镜头|视频|生产|制作)?(?:生成|出片|出好|跑|制作)(?:完|完成|结束|好)?(?:原片|素材|镜头|视频)?了?(?:之?后)?)[^。!?;；\n]{0,14}(?:直接|自动)?(?:帮我?|给我?)?(?:剪到|剪成|裁到|裁成|合并到|合并成|拼到|拼成|剪辑到|剪辑成)\s*\d{1,3}\s*(?:秒钟?|s\b))/i;

// 轴 2：明确授予端到端全权/全流程/生成与剪辑双托付/出片后自动接续处理权。
const ZH_END_TO_END_DELEGATION = /(?:全权(?:委托|托给|交给|负责|交由|授权)?|完全(?:委托|交给你?)|授权你?(?:直接|自动|全程)?|全程(?:委托|交给|自动|搞定|负责)|从头到尾|(?:都|全部|全都|全)?(?:交给你|托给你|包了|全包)|(?:都|全部|全都|全)(?:由你(?:来(?:做|弄|搞|处理|负责|完成|选|定)?|决定|安排|处理|搞定|来选|负责|包办|完成)?|搞定|包办)|(?:生成|制作|拍摄|出片)[^,。!?;；\n]{0,6}(?:和|与|及|、|跟|加|以及)[^,。!?;；\n]{0,6}(?:剪辑|混剪|合并|拼接|后期|合成)[^,。!?;；\n]{0,10}(?:都|全|全部)?(?:由你|交给你?|你(?:来|都))|你(?:都|来|自己)(?:搞定|选|决定|考虑|安排|负责|处理|包了)|从(?:生成|素材|脚本|零)到(?:剪辑|渲染|成片|交付)|(?:剪辑|配音|字幕|音乐|渲染)[^。!?;；\n]{0,16}(?:都|全|全部)?(?:交给你?|由你(?:来|负责|搞定|决定|安排|处理)?|你(?:都|来)?(?:搞定|选|配|处理))|(?:(?:原片|素材|镜头|视频|生产|制作)?(?:生成|出片|出好|跑|制作)(?:完|完成|结束|好)?(?:原片|素材|镜头|视频)?了?(?:之?后)?|确认(?:制作|提案)?(?:并?出片|后))[^。!?;；\n]{0,14}(?:直接|自动)?(?:帮我?|给我?)?(?:自动)?(?:接续|继续|合并|拼接|拼成|拼到|混剪|剪辑|剪成|剪好|剪到|裁成|裁到|合成)|自动(?:接续|继续(?:本地)?(?:剪|合|拼|混剪|成片))|__NO_WAIT_PERMISSION__)/;

const EN_FULL_FILM_DELEGATION = /\b(?:fully\s+delegate|full\s+delegation|handle\s+everything|end[- ]to[- ]end|from\s+generation\s+to\s+editing|authorize\s+you\s+to\s+automatically)\b[^.!?\n]{0,90}\b(?:complete\s+(?:film|video)|final\s+(?:film|cut|video)|assemble|merge|edit|deliver)\b|\b(?:once|after)\s+(?:the\s+)?(?:clips?|shots?|run|generation)\s+(?:finish(?:es)?|complete(?:s)?|are\s+ready)\b[^.!?\n]{0,40}\b(?:automatically|directly)\s+(?:continue|assemble|merge|edit|cut|stitch|deliver)\b[^.!?\n]{0,40}\b(?:final|complete|cut|film|video|deliver)\b/i;

// 显式取消或延后既有自动接续的表达（命中即立刻撤销待接续项）。
const ZH_EXPLICIT_CANCEL_CONTINUATION = /(?:取消|停止|中止|撤回|放弃|关掉|关闭|别再|不要再?|先别(?:着急|急着?|忙着?)?|暂不|先不|别)[^,。!?;；\n]{0,6}(?:自动|接续|继续(?:剪|合|拼|混剪|成片)|剪辑|剪(?!掉(?:原声|声音|音频|人声|对白|旁白|配乐|音乐))|合并|拼接|混剪|合成)|(?:等(?:我|用户)?(?:看完|看过|确认|说|决定)|先看看?原片|先预览|只看原片|只要[^,。!?;；\n]{0,6}原片|改主意了?|不用自动|别自动|不要自动|暂缓|暂停|稍后再?(?:剪|合|拼)|之后(?:再|全权|剪|合|拼))/;
const EN_EXPLICIT_CANCEL_CONTINUATION = /\b(?:cancel|stop|abort|pause|hold\s+off(?:\s+on)?|don'?t|do\s+not|never|skip)\b[^.!?\n]{0,32}\b(?:auto(?:matic(?:ally)?)?|continu(?:e|ation)|edit(?:ing)?|cut(?:ting)?|merg(?:e|ing)|assembl(?:e|y|ing)|stitch(?:ing)?)\b|\b(?:wait\s+(?:for\s+me|until)|preview\s+only|just\s+preview|raw\s+clips?\s+only|changed\s+my\s+mind)\b/i;

// 纯只读进度/状态询问：不含取消/延后/新创作改动，不撤销在途接续，也绝不触发本轮剪辑。
const ZH_PURE_STATUS_INQUIRY = /^(?:(?:帮我|请你?|麻烦)?(?:看看?|查一下?|查看|查查|问一下?|询问)?(?:一下)?(?:现在|目前|当前)?(?:的)?(?:制作|生成|出片|渲染|任务|原片)?(?:进度|状态|情况|结果)(?:怎么样|如何|到哪一步)?(?:了)?|(?:\S{0,8})?(?:好|完|完成|出片|出来|结束|成功)了?吗|(?:\S{0,8})?(?:好|完|完成|出片|出来|结束|成功)了?没(?:有)?|现在到哪一步了|还要多久|进度如何)[？?。!！\s]*$/;
const EN_PURE_STATUS_INQUIRY = /^(?:(?:please\s+)?(?:check|show|what(?:'s|\s+is))\s+(?:the\s+)?(?:status|progress)|(?:is\s+it|are\s+(?:they|the\s+clips?))\s+(?:done|ready|finished)|how\s+long(?:\s+left)?|any\s+update|status|progress)[?!.\s]*$/i;

export interface FullFilmDelegationMatch {
  delegated: boolean;
  targetDurationSeconds: number | null;
  reason: string;
}

function stripQuoted(text: string): string {
  return text.normalize("NFKC").trim().replace(QUOTED_SPAN, " ").replace(/\s+/g, " ").trim();
}

/**
 * 若文本包含“上次/之前……，这次/本次……”历史对比句，截取出当前回合的有效部分；
 * 若通篇只是回忆历史（没有“这次/现在”转入新委托），返回空串以 fail-closed 拦截。
 */
function isolateCurrentTurnClause(cleaned: string): { current: string; hadHistoryWithoutCurrent: boolean } {
  if (!ZH_HISTORY_MARKER.test(cleaned)) {
    return { current: cleaned, hadHistoryWithoutCurrent: false };
  }
  const pivot = ZH_CURRENT_TURN_PIVOT.exec(cleaned);
  if (!pivot) {
    return { current: "", hadHistoryWithoutCurrent: true };
  }
  const tail = cleaned.slice(pivot.index).trim();
  return { current: tail, hadHistoryWithoutCurrent: tail.length === 0 };
}

export function extractTargetDurationSeconds(text: string): number | null {
  const normalized = text.normalize("NFKC");
  const zhMatch = /(?:做成|剪成|剪到|裁成|裁到|合并成|合并到|拼成|拼到|成片|目标|一条|完整|短片|视频|宣传片|横屏|竖屏|做|拍)\s*(\d{1,3})\s*(?:秒钟?|s\b)/i.exec(normalized)
    ?? /(\d{1,3})\s*(?:秒钟?|s\b)\s*(?:的)?(?:完整|最终|企业|高清)?(?:宣传片|成片|短片|视频|Flow|横屏|竖屏)/i.exec(normalized);
  if (zhMatch) {
    const value = Number(zhMatch[1]);
    if (Number.isInteger(value) && value >= 1 && value <= 120) return value;
  }
  const enMatch = /\b(\d{1,3})\s*(?:s|sec|secs|seconds?)\s+(?:complete|final|film|cut|video|clip|promo)\b/i.exec(normalized)
    ?? /\b(?:final|complete|target)\s+(?:film|cut|video)\s+(?:of|to)\s+(\d{1,3})\s*(?:s|sec|secs|seconds?)\b/i.exec(normalized);
  if (enMatch) {
    const value = Number(enMatch[1]);
    if (Number.isInteger(value) && value >= 1 && value <= 120) return value;
  }
  return null;
}

export function detectFullFilmDelegation(text: string): FullFilmDelegationMatch {
  const rawCleaned = stripQuoted(text);
  if (!rawCleaned) return { delegated: false, targetDurationSeconds: null, reason: "empty" };
  if (rawCleaned.includes("?") || rawCleaned.includes("？")) {
    return { delegated: false, targetDurationSeconds: null, reason: "question_mark" };
  }

  // 历史对比先隔离：如“上次全权委托你做成片，这次只要两段原片”只按“这次...”判定，绝不误放。
  const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(rawCleaned);
  if (hadHistoryWithoutCurrent) {
    return { delegated: false, targetDurationSeconds: null, reason: "history_only" };
  }

  // 将“不用等我/无需再问”替换为显式放行标记，防止被后续“不用/等我”否定与延后护栏误伤。
  const guarded = current
    .replace(ZH_NO_WAIT_PERMISSION, " __NO_WAIT_PERMISSION__ ")
    .replace(EN_NO_WAIT_PERMISSION, " __NO_WAIT_PERMISSION__ ")
    .replace(/\s+/g, " ")
    .trim();

  if (ZH_QUESTION_OR_STATUS.test(guarded)) {
    return { delegated: false, targetDurationSeconds: null, reason: "question_or_status" };
  }
  if (ZH_RAW_ONLY_OR_NEGATION.test(guarded)) {
    return { delegated: false, targetDurationSeconds: null, reason: "negation_or_raw_only" };
  }
  if (ZH_DEFER_OR_CONDITION.test(guarded)) {
    return { delegated: false, targetDurationSeconds: null, reason: "defer_or_condition" };
  }
  if (ZH_META_OR_REPORTED.test(guarded)) {
    return { delegated: false, targetDurationSeconds: null, reason: "meta_or_reported" };
  }
  if (EN_DISQUALIFIER.test(guarded)) {
    return { delegated: false, targetDurationSeconds: null, reason: "en_disqualifier" };
  }
  if (/(?:先(?:出|跑|做|给)(?:个|一条|一段)?小样|参考图风险先小样|先验证小样)/.test(guarded)) {
    return { delegated: false, targetDurationSeconds: null, reason: "sample_first" };
  }

  const matchedZh = ZH_COMPLETE_DELIVERABLE.test(guarded) && ZH_END_TO_END_DELEGATION.test(guarded);
  const matchedEn = EN_FULL_FILM_DELEGATION.test(guarded);
  if (!matchedZh && !matchedEn) {
    return { delegated: false, targetDurationSeconds: null, reason: "no_explicit_delegation" };
  }
  return {
    delegated: true,
    targetDurationSeconds: extractTargetDurationSeconds(current),
    reason: "explicit_full_film_delegation",
  };
}

export function hasExplicitFullFilmDelegation(text: string): boolean {
  return detectFullFilmDelegation(text).delegated;
}

export function isContinuationCancelOrDefer(text: string): boolean {
  const cleaned = stripQuoted(text)
    .replace(ZH_NO_WAIT_PERMISSION, " ")
    .replace(EN_NO_WAIT_PERMISSION, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;
  return ZH_EXPLICIT_CANCEL_CONTINUATION.test(cleaned) || EN_EXPLICIT_CANCEL_CONTINUATION.test(cleaned);
}

export function isPureStatusInquiry(text: string): boolean {
  const cleaned = stripQuoted(text);
  if (!cleaned) return false;
  if (isContinuationCancelOrDefer(text)) return false;
  return ZH_PURE_STATUS_INQUIRY.test(cleaned) || EN_PURE_STATUS_INQUIRY.test(cleaned);
}
