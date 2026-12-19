import { assessMediaReadIntent } from "./director/review-intent.js";

// 单目标“仅交付字幕草稿”的正向证明判定：
// 仅当本轮全部已消费用户消息中，每一条非空子句都能被正向证明属于
// ① 单源复用/选定、② 单目标字幕草稿生成、③ 用户自行校对/审阅或单句原文参考说明、④ 非字幕项的纯否定/暂缓
// 这四类之一，且至少包含一条正向字幕草稿生成指令时才允许快收尾。
// 任何未知附加动作、串接后续步骤、提问、双语/改稿、回读授权或多目标批处理均交回 Pi 正常推进。

const TITLE_BOOKMARK_RE = /《[^《》\n]{1,60}》/gu;
const QUOTED_SPAN_RE =
  /“[^“”\n]*”|‘[^‘’\n]*’|「[^「」\n]*」|『[^『』\n]*』|《[^《》\n]*》|"[^"\n]*"|`[^`\n]*`/gu;

const CLAUSE_SPLIT_RE = /[，,。！？!?;；\n]+|\.(?!\d)/u;

// 仅拆分纯并列否定（如“不要剪辑也不要重新生成配音”），绝不拆分正向串接。
const PARALLEL_NEGATION_SPLIT_RE =
  /\s*(?:也|且|并|并且|和|以及)\s*(?=(?:不要|不用|不必|无需|无须|不需要|请勿|勿|别|先别|先不要|先不用|暂不|暂时不|暂时别|暂时不要|不再))/u;

const MULTI_TARGET_RE =
  /(?:(?:这|那|该)?(?:两|二|三|四|五|六|七|八|九|十|多|[2-9]|\d{2,})\s*(?:段|条|个|份|支|件|版|首)|全部|所有|每个|每段|每条|逐个|逐条|分别|一起|全都)/u;

const BILINGUAL_OR_TRANSLATE_RE =
  /(?:双语|中英|英中|翻译|译成|译为|译文|英文版|英文|日文|韩文|外语|\bbilingual\b|\btranslat(?:e|ion|ing)\b)/iu;

const SOURCE_NOUN =
  "(?:配音|原声|人声|旁白|音频|录音|声音|视频|原片|成片|素材|作品|草稿|口播|讲解|话|它)";

const SINGLE_SOURCE_PHRASE =
  `(?:(?:作品库|当前作品|本作品|刚才|刚刚|之前|上次|上回|刚上传|已上传|最新上传|上传|已有|原来|原有|这|那|该|当前|本)(?:里|中|的)?)?(?:一?[条段份个支])?(?:[\\p{L}\\p{N}_\\-·\\s]{0,16}?)${SOURCE_NOUN}`;

// 1) 前置单源选定/复用/已听确认（不含任何生成、剪辑或未知动作）
const ALLOWED_SOURCE_CONTEXT_RE = new RegExp(
  String.raw`^(?:(?:请|麻烦|先)?(?:从(?:作品库|当前作品|本作品|这里)?(?:复用|沿用|取|选|用|导入)|复用|沿用|使用|用|基于|依据|根据|针对|按|导入)\s*${SINGLE_SOURCE_PHRASE}(?:的(?:原声|配音|音频|旁白|人声|声音))?|(?:我)?已(?:经)?听过(?:了)?|(?:这版)?(?:配音|原声|音频|旁白)(?:没问题|可以|已确认|已听过))$`,
  "iu",
);

// 2) 单目标字幕草稿生成/交付（整句正向匹配 ^...$，严拒任何未证明的串接后缀如“并导出 SRT”“再压水印”“后继续做”）
const SUBTITLE_MODIFIER =
  "(?:带时间码的?|时间码的?|中文的?|普通话的?|同步的?|自动的?|配音的?)";
const SUBTITLE_TARGET_NOUN =
  `(?:${SUBTITLE_MODIFIER}{0,3}字幕(?:草稿|初稿|稿|轨|轨道|版本)?)`;
const USER_REVIEW_TAIL =
  "(?:(?:，|,)?\\s*(?:(?:交)?给(?:我|用户)|让(?:我|用户)|供(?:我|用户))(?:自己|自行)?(?:校对|核对|审阅|确认|过目|看(?:一?下|看)?)|(?:用来|用于|方便)?(?:校对|核对|确认)|(?:就行了?|即可|就好|就行|一?下))";
const SUBTITLE_STYLE_TAIL =
  "(?:(?:，|,)?\\s*(?:用|使用|按)?(?:简洁|底部|默认|经典|干净)(?:底部)?(?:字幕)?样式)";
const MODAL_TAIL = "(?:吧|呗|哦|呀|啊|哈|呢)";
const POLITE_ACTOR_PREFIX = "(?:(?:你)?(?:请|麻烦)?(?:帮我|帮忙|给我|替我)|(?:你)?(?:请|麻烦))";
const ALLOWED_ZH_SUBTITLE_CREATE_RE = new RegExp(
  String.raw`^(?:${POLITE_ACTOR_PREFIX}?(?:先|只|仅|直接|重新)?(?:(?:给|为|从|用|按|根据|依据|基于|对|把|将)\s*)?${SINGLE_SOURCE_PHRASE}(?:的)?\s*)?${POLITE_ACTOR_PREFIX}?(?:先|只|仅|直接|重新)?(?:(?:生成|制作|创建|提取|识别|转写|转(?:成|为)|出|交付|做|打|加上?|配上?|上|同步|来)(?:一?下|一?[份套版条个])?|(?:我)?(?:想要|想做|要)(?:一?[份套版条个])?)${SUBTITLE_TARGET_NOUN}(?:${SUBTITLE_STYLE_TAIL})?(?:${USER_REVIEW_TAIL})?${MODAL_TAIL}?$`,
  "iu",
);
const ALLOWED_EN_SUBTITLE_CREATE_RE =
  /^(?:please\s+)?(?:only\s+|just\s+)?(?:generate|create|make|extract|transcribe|deliver|add)\s+(?:a\s+|the\s+)?(?:synced?\s+)?(?:subtitles?|captions?)(?:\s+draft)?(?:\s+(?:for|from)\s+(?:this|the)\s+(?:audio|voice(?:over)?|video|narration|clip))?(?:\s+(?:only|for\s+(?:me\s+to\s+)?(?:review|proofread)))?$/i;

// 3) 纯用户侧校对/交付范围/保真/单句原文参考说明（绝不匹配“帮我校对”“读给我听”“发我成片”等要求模型做事的子句）
const ALLOWED_USER_REVIEW_MODIFIER_RE =
  /^(?:(?:只|仅)(?:要|需|需要|交付|生成|出|做|限)?(?:字幕(?:草稿|初稿|稿)?|草稿)(?:即可|就行|就好|吧)?|(?:做完|做好|生成后|出完|完成后|弄好)?(?:(?:交)?给(?:我|用户)|让(?:我|用户)|供(?:我|用户)|(?:我|用户)(?:自己|自行|先|来))(?:校对|核对|审阅|确认|过目)(?:一下|即可|就行)?|等(?:我|用户)(?:先)?(?:校对|核对|审阅|确认)(?:一下)?|(?:做到|停在|先到)?字幕(?:草稿|初稿|稿)?(?:即可|就行了?|就好|为止)|(?:保留|按|照|忠实于?)(?:原话|原声|原文|原词)(?:来)?|(?:这样)?(?:就行了?|即可|就好)|for\s+(?:my\s+|me\s+to\s+)?(?:review|proofread)(?:\s+only)?)$/iu;

const ALLOWED_QUOTED_REFERENCE_CLAUSE_RE =
  /^(?:原话|原文|字幕原文|字幕内容|台词原文)(?:是|为|[:：])\s*(?:“[^“”\n]{1,120}”|「[^「」\n]{1,120}」|"[^"\n]{1,120}")$/u;

// 4) 纯非字幕否定/暂缓子句（仅允许明确否定前缀且后文无任何转折或正向串接，且不得否定字幕本身）
const ALLOWED_PURE_NEGATION_PREFIX_RE =
  /^(?:请|麻烦)?(?:不要|不用|不必|无需|无须|不需要|请勿|勿|别|先别|先不要|先不用|暂不|暂时不|暂时别|暂时不要|不再|不(?:重新|自动|直接|立刻|马上)?(?:生成|制作|新建|重做|重录|搜|搜索|找|剪|剪辑|剪合|混剪|拼接|合成|渲染|出片|导出|配音|配乐|做片|做视频|改|动|处理)|no\s+need\s+to|don'?t|do\s+not|skip\b)/iu;
const NEGATION_PIVOT_RE =
  /(?:但|但是|不过|而是|然后|接着|随后|之后|同时|顺便|另外|再(?:帮|给|把|做|生成|剪|渲染|出|加|发|起|压|找|转|改|写|拼|导)|并(?:且)?(?!(?:不|不要|不用|别|无))|\band\b|\bthen\b|\bbut\b)/iu;
const NEGATES_SUBTITLE_RE = /(?:字幕|captions?|subtitles?)/iu;

function isAllowedPureNegationClause(clause: string): boolean {
  if (!ALLOWED_PURE_NEGATION_PREFIX_RE.test(clause)) return false;
  if (NEGATION_PIVOT_RE.test(clause)) return false;
  if (NEGATES_SUBTITLE_RE.test(clause)) return false;
  return true;
}

export type SubtitleGoal = "positive" | "compatible" | "blocked";

/**
 * 对单条用户消息按既有正向证明规则判定三态字幕交付目标：
 * - "positive"：明确请求单目标字幕草稿交付，且其余子句均为允许修饰语；
 * - "compatible"：不含正向字幕生成指令，但全部子句均为允许修饰语（如纯选源/纯用户校对说明/纯非字幕否定），可与同轮其他 "positive" 消息安全组合；
 * - "blocked"：空消息、疑问句、双语、回读授权、多目标、否定字幕或存在任何无法正向证明的子句。
 */
export function classifySubtitleGoal(text: string): SubtitleGoal {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return "blocked";

  // 复用既有媒体回读意图门禁：用户明确要求模型查看/核对字幕或画面时必须交回模型。
  if (assessMediaReadIntent(normalized, "subtitles").requested) return "blocked";
  if (assessMediaReadIntent(normalized, "video").requested) return "blocked";

  // 引号外的疑问句、双语/翻译一律不提前收尾（允许单句原文参考引号内含问号，如 原话是“你好吗？”）。
  const unquotedForQuestion = normalized.replace(QUOTED_SPAN_RE, " ");
  if (/[?？]/u.test(unquotedForQuestion)) return "blocked";
  if (BILINGUAL_OR_TRANSLATE_RE.test(unquotedForQuestion)) return "blocked";

  // 先保留引号内的标点不被句号/问号切碎，按引号外标点拆分真实子句。
  const placeholders: string[] = [];
  const masked = normalized
    .replace(TITLE_BOOKMARK_RE, "")
    .replace(/(?:“[^“”\n]{1,120}”|「[^「」\n]{1,120}」|"[^"\n]{1,120}")/gu, match => {
      const token = `__Q${placeholders.length}__`;
      placeholders.push(match);
      return token;
    })
    .trim();
  if (!masked) return "blocked";

  const rawClauses = masked
    .split(CLAUSE_SPLIT_RE)
    .map(part => part.replace(/__Q(\d+)__/g, (_, i) => placeholders[Number(i)] ?? "").trim())
    .filter(Boolean);
  if (rawClauses.length === 0) return "blocked";

  let hasPositive = false;
  for (const rawClause of rawClauses) {
    const subClauses = rawClause
      .split(PARALLEL_NEGATION_SPLIT_RE)
      .map(part => part.trim())
      .filter(Boolean);
    if (subClauses.length === 0) return "blocked";

    for (const clause of subClauses) {
      if (ALLOWED_PURE_NEGATION_PREFIX_RE.test(clause)) {
        // 明确以否定/暂缓开头的子句只能作为非字幕纯否定放行，绝不得落入正向字幕匹配（如“不要把这段音频转成字幕”）。
        if (!isAllowedPureNegationClause(clause)) return "blocked";
        continue;
      }
      if (ALLOWED_QUOTED_REFERENCE_CLAUSE_RE.test(clause)) continue;
      if (MULTI_TARGET_RE.test(clause)) return "blocked";
      if (ALLOWED_ZH_SUBTITLE_CREATE_RE.test(clause) || ALLOWED_EN_SUBTITLE_CREATE_RE.test(clause)) {
        hasPositive = true;
        continue;
      }
      if (ALLOWED_SOURCE_CONTEXT_RE.test(clause)) continue;
      if (ALLOWED_USER_REVIEW_MODIFIER_RE.test(clause)) continue;
      // 任何无法正向证明的附加动作或子句，一律保守交回 Pi。
      return "blocked";
    }
  }

  return hasPositive ? "positive" : "compatible";
}

/**
 * 组合当前请求已消费的全部用户消息三态字幕目标：
 * 至少一条为 "positive" 且全体非 "blocked" / 非空 / 非未知才允许快收尾。
 */
export function isSubtitleGoalSequenceEligible(goals: readonly (SubtitleGoal | null | undefined)[]): boolean {
  if (goals.length === 0) return false;
  let hasPositive = false;
  for (const goal of goals) {
    if (goal === "positive") {
      hasPositive = true;
    } else if (goal !== "compatible") {
      return false;
    }
  }
  return hasPositive;
}

/**
 * 判定当前回合的全部已消费用户消息是否严格构成“单目标仅交付字幕草稿”。
 * 保留薄组合入口，与冻结事实消费方共用同一三态组合判定。
 */
export function isSingleTargetSubtitleOnlyDelegation(userTexts: readonly string[]): boolean {
  return isSubtitleGoalSequenceEligible(userTexts.map(classifySubtitleGoal));
}
