// 本轮用户消息的审片观看、区间/时刻范围、对照上下文、版本核对、只看/先确认/禁外发与独立返修意图评估。
// 原则：先剥引文与转述，再按结构化语义（非硬编码例句/品牌/时码）做 fail-closed 判定。

import type { AgentDatabase } from "../db.js";

export interface TimeRangeMs {
  startMs: number;
  endMs: number;
}

export interface ExplicitVersionExtractionOptions {
  /**
   * 当前会话/本轮已核验的真实素材文件名或标题证据：
   * - 仅用于识别文本中直接命中的真实文件名/去扩展名片名标号，绝不用于按“仅有 v1”全豁免；
   * - 自身为裸 vN 或通用媒体/版本词的标题会被过滤，绝不成为豁免证据。
   */
  knownAssetTitles?: readonly string[];
  /**
   * 当前会话/作品中实际存在的多修订版本号（revision_number >= 2）。
   * 仅用于含混反证收紧（真存在 vN 修订且无任何素材标题含 vN 标号时，不按重剪语境排除 vN），绝不用于放宽。
   */
  existingRevisionNumbers?: readonly number[];
}

export interface MediaReadIntentAssessment {
  /** 是否禁止向模型外发本类媒体（全局禁外发/仅本地，或针对视频/字幕的定向禁读）。 */
  restricted: boolean;
  /** 是否触发了全局禁止外发/仅本地约束（同时限制视觉帧与转写/字幕外发）。 */
  globalOutboundRestricted: boolean;
  /** 本轮用户是否明确要求查看/核对/比较该媒体。 */
  requested: boolean;
  /** 明确指定的单帧时间点（毫秒）。 */
  allowedTimesMs: number[];
  /** 明确指定的合法时间区间（毫秒，左闭右闭，startMs < endMs）。 */
  allowedRangesMs: TimeRangeMs[];
  /** 仅当用户明确要求与片中其他镜头/其他出镜/前后画面对照时为 true，允许分配受限相邻对照帧。 */
  allowComparisonContext: boolean;
  /** 用户在消息中显式点名的修订版本号（如 v2、第 2 版），为空表示未限定版本。 */
  mentionedVersions: number[];
  /** 用户明确只看/仅诊断/先别改/别动手。 */
  watchOnly: boolean;
  /** 用户明确要求先看方案/先确认后再修或再渲染。 */
  confirmFirst: boolean;
  /** 用户明确要求独立返修/修改局部问题（不暗开新生成或整片合并）。 */
  explicitRevision: boolean;
  /** 用户明确禁止追加付费或额外花钱/扣积分。 */
  forbidsExtraPaid: boolean;
  /** 是否存在无法精确界定的模糊/畸形/非法时间表达（命中时保守拒绝）。 */
  ambiguousTime: boolean;
}

export interface CandidateReviewIntentAssessment {
  /** 是否存在全局禁外发/仅本地约束，或定向禁止查看/比对备选素材。 */
  restricted: boolean;
  /** 本轮用户是否明确授权查看/比对备选候选的画面（缩略图/帧/人物/口型等）。 */
  visualAllowed: boolean;
  /** 本轮用户是否明确授权核对/比对备选候选的对白/口播/台词/字幕转写。 */
  transcriptAllowed: boolean;
}

const QUOTED_SPAN_RE =
  /“[^“”\n]*”|‘[^‘’\n]*’|「[^「」\n]*」|『[^『』\n]*』|《[^《》\n]*》|"[^"\n]*"|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/giu;

// 历史/他人转述或纯举例讨论（例如“他说看下 12 到 18 秒”“文档里写着修这里”），不得当作当前执行授权。
const REPORTED_OR_META_PREFIX_RE =
  /(?:^|[，,。！？!?;；\n]\s*)(?:(?:他|她|他们|她们|别人|同事|老板|客户|朋友|导演|产品|文档里?|系统里?|上面|前面)(?:刚才|刚刚|之前|上次|上轮|有|曾)?(?:说|提到|提过|写着|写道|让|叫|建议|要求)|原话是|举例(?:来说|说)?|比如(?:说)?|(?:he|she|they|someone|boss|client|colleague|the\s+doc)\s+(?:said|told|asked|mentioned|wrote|suggested)\b)/iu;

// 隐私/本地/禁读约束：分全局禁止外发/本地限定与按媒体类型禁读（支持前置与后置否定，如“字幕不用发”“仅需看画面”“片子和字幕都不用外发”）。
const OUTBOUND_NEG_PREFIX = "(?:不(?:要|用|必|需|须|想|许|能|可(?:以)?|准|得|允许|愿|希望)|(?:无|不)(?:需|须)|(?:请)?勿|别|拒绝|禁止)";
const GLOBAL_OUTBOUND_HARD_RE = new RegExp(
  `${OUTBOUND_NEG_PREFIX}[^。！？!?\\n，,；;]{0,12}(?:外发|上传|发送|发[给到]?|传[给到]?|交[给到]?|提供给|云端|模型|出站)|${OUTBOUND_NEG_PREFIX}(?:把|将)[^。！？!?\\n，,；;]{0,36}(?:外发|上传|发送|发[给到]|传[给到]|交[给到]|提供给)(?:当前)?(?:模型|云端)|不出站|\\b(?:do\\s+not|don'?t|never|forbid|refuse|no)\\b[^.!?\\n,;]{0,20}\\b(?:upload|send|share|transmit|expose)\\b[^.!?\\n,;]{0,20}\\b(?:model|cloud|external|frames?|video|audio|subtitles?|transcript)\\b`,
  "iu",
);
const GLOBAL_MEDIA_RESTRICTED_RE = new RegExp(
  `${OUTBOUND_NEG_PREFIX}[^。！？!?\\n，,；;]{0,12}(?:外发|上传|发送|发[给到]?|传[给到]?|交[给到]?|提供给|云端|模型|出站)|(?:仅|只(?:要|在|能)?|留?在|请?在)本[地机]|本[地机](?:粗剪|处理|查看|看看|剪辑|检查|审片|诊断)|不出站|禁止(?:读|看|抽帧)|\\blocal[\\s-]only\\b`,
  "iu",
);
// 极窄豁免：仅针对独立完整分句、明确要求“不要再给我发文字方案/计划/大纲”且不含任何外发目标或媒体词的表述。
// 保留原否定门禁词表不变，确保“请别发出去”“不允许传出去”“不要发送”“别发给外人”“不要让模型处理”等全部继续拦截。
const NON_OUTBOUND_TEXT_PLAN_FORBIDDEN_RE =
  /(?:外发|上传|出站|云端|模型|外部|第三方|外网|远程|外人|别人|他人|视频|原片|成片|样片|短片|片子|片段|镜头|画面|帧|缩略图|图像|图片|音频|声音|原声|配音|旁白|人声|对白|台词|字幕|转写|素材|媒体|文件|录音|录屏|["'“”‘’「」『』《》])/iu;
const NON_OUTBOUND_TEXT_PLAN_CLAUSE_RE =
  /^(?:(?:请|就|也|都|并|而且)?(?:不(?:要|用|必|需|须)|(?:无|不)(?:需|须)|(?:请)?勿|别)(?:再|先|重复|反复|另外|单独|额外)?(?:给(?:我|用户))?(?:发|发送|发给(?:我|用户)|回复|提供)(?:给(?:我|用户))?(?:一份|一个|一版|任何)?(?:(?:文字|书面|文字版)(?:的)?(?:方案|计划|大纲|提纲|规划|说明|汇报|清单|确认)|(?:文字|书面|文字版)?(?:剪辑|制作|修改|分镜|执行)?方案|(?:大纲|提纲|确认消息))(?:给我|了|吧)?|\b(?:do\s+not|don'?t|no\s+need\s+to)\s+send\s+(?:me\s+)?(?:a\s+|any\s+)?(?:text\s+)?(?:plan|outline|proposal)\b)$/iu;
const SUBTITLE_ONLY_OUTBOUND_NEG_CLAUSE_RE = new RegExp(
  `^(?:仅|只)?(?:字幕|转写|台词|对白|口播|旁白)(?:都|也|就)?${OUTBOUND_NEG_PREFIX}[^。！？!?\\n，,；;]{0,10}(?:外发|上传|发送|发[给到]?|传[给到]?|交[给到]?|提供给|给|看|读|输出|暴露)`,
  "iu",
);
const VIDEO_ONLY_OUTBOUND_NEG_CLAUSE_RE = new RegExp(
  `^(?:仅|只)?(?:画面|帧|缩略图)(?:都|也|就)?${OUTBOUND_NEG_PREFIX}[^。！？!?\\n，,；;]{0,10}(?:外发|上传|发送|发[给到]?|传[给到]?|交[给到]?|提供给|给|看|读|抽帧)`,
  "iu",
);
const VIDEO_MEDIA_RESTRICTED_RE = new RegExp(
  `(?:不(?:要|用|必|需|须|想|许|能|可(?:以)?|准|得)|(?:无|不)(?:需|须)|(?:请)?勿|别|禁止|拒绝)[^。！？!?\\n，,；;]{0,8}(?:(?:看|读)(?!\\s*(?:字幕|文案|脚本|文字|台词))|抽帧)|(?:画面|帧|缩略图)[^。！？!?\\n，,；;]{0,8}${OUTBOUND_NEG_PREFIX}(?:外发|上传|发送|发[给到]?|传[给到]?|交[给到]?|提供给|给|看|读|抽帧)|(?:只|仅)(?:需|需要|要)?(?:查看|看一下|看下|看看|请看|读取|读出|核对|检查|看|读)[^。！？!?\\n，,；;]{0,8}(?:字幕|文案|脚本|文字|台词)|\\b(?:do\\s+not|don'?t|never|skip)\\b[^.!?\\n,;]{0,16}\\b(?:inspect|view|watch|read|extract)\\b[^.!?\\n,;]{0,16}\\b(?:frames?|video|visuals?)\\b`,
  "iu",
);
const SUBTITLE_MEDIA_RESTRICTED_RE = new RegExp(
  `(?:不(?:要|用|必|需|须|想|许|能|可(?:以)?|准|得)|(?:无|不)(?:需|须)|(?:请)?勿|别|禁止|拒绝)[^。！？!?\\n，,；;]{0,8}(?:看|读|取|输出|发|传|给|外发|识音|转写)[^。！？!?\\n，,；;]{0,14}(?:字幕|转写|台词|对白|口播|旁白)|(?:字幕|转写|台词|对白|口播|旁白)[^。！？!?\\n，,；;]{0,8}${OUTBOUND_NEG_PREFIX}(?:外发|上传|发送|发(?:给|到|出去)?|传(?:给|到)?|交(?:给|到)?|提供给|给(?:模型|云端)?|看|读|读取|读出|核对|检查|输出|暴露|识别|转写)|(?:只|仅)(?:需|需要|要)?(?:查看|看一下|看下|看看|请看|读取|核对|检查|看|读)[^。！？!?\\n，,；;]{0,8}(?:画面|帧|视频画面|视觉|口型)(?!\\s*(?:和|与|及|、)\\s*(?:字幕|转写|台词|对白|口播|旁白|人声))|\\b(?:do\\s+not|don'?t|never|skip)\\b[^.!?\\n,;]{0,16}\\b(?:read|expose|include|output|show|send|upload)\\b[^.!?\\n,;]{0,16}\\b(?:subtitles?|captions?|transcript|dialogue)\\b`,
  "iu",
);

const NUM_SRC = String.raw`\d+(?:\.\d+)?`;
const SEC_UNIT_SRC = String.raw`(?:毫秒|秒钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))`;
const TIME_UNIT_SRC = String.raw`(?:毫秒|秒钟?|分钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))`;
const TIMECODE_SRC = String.raw`\d{1,2}\s*[:：]\s*[0-5]\d(?:\s*[:：]\s*[0-5]\d)?(?:\.\d+)?`;
const LIST_SEP_SRC = String.raw`\s*(?:[、,，/]|和|与|及)\s*`;
const TIME_LIST_SRC = String.raw`(?:第\s*(${NUM_SRC}(?:${LIST_SEP_SRC}第?\s*${NUM_SRC})*)|(${NUM_SRC}(?:${LIST_SEP_SRC}${NUM_SRC})*))`;
const MEDIA_NOUN_SRC = String.raw`(?:短?视频|样片|成片|原片|短片|片子|片段|镜头|素材|mp4(?![A-Za-z0-9_])|mov(?![A-Za-z0-9_])|webm(?![A-Za-z0-9_])|video(?![A-Za-z0-9_])|clip(?![A-Za-z0-9_]))`;
const VISUAL_SUBJECT_SRC = String.raw`(?:画面|帧|短?视频|镜头|片段|样片|成片|原片|角色|人物|主角|人像|人脸|脸部?|服装|衣服|衣着|穿搭|造型|发型|口型|嘴型|动作|穿帮|背景|场景|构图|色调|水印|出镜|字卡|画面文字)`;

// 标准画幅比例先剥离；2 位右值（9:16 等无前导零）仅在比例/媒体语境或非时刻语境按画幅处理。
const UNAMBIGUOUS_ASPECT_RATIO =
  /(?<![\d:：])(?:(?:2\.35|2\.39|2\.40?|1\.85)\s*[:：]\s*1|16\s*[:：]\s*9|4\s*[:：]\s*3|3\s*[:：]\s*4|1\s*[:：]\s*1|21\s*[:：]\s*9|3\s*[:：]\s*2|2\s*[:：]\s*3|4\s*[:：]\s*5|5\s*[:：]\s*4|18\s*[:：]\s*9)(?!\s*[:：]|\d)/gu;
const TWO_DIGIT_ASPECT_RATIO =
  /(?<![\d:：])(?:9\s*[:：]\s*(?:16|18|21)|16\s*[:：]\s*10|10\s*[:：]\s*16)(?!\s*[:：]|\d)/gu;
const RATIO_BEFORE_CONTEXT = /(?:比例|画幅|宽高比|横屏|竖屏|宽屏|尺寸|格式|aspect|ratio)\s*(?:为|是|[:：])?\s*$/iu;
const RATIO_AFTER_CONTEXT = new RegExp(
  String.raw`^\s*(?:的\s*)?(?:(?:${NUM_SRC}\s*${TIME_UNIT_SRC}\s*(?:长|左右)?\s*(?:的\s*)?)?(?:(?:横屏|竖屏|方屏|高清|无声|原声|完整|整条|测试|参考|粗剪|混剪|合成|新|旧)\s*)*(?:比例|画幅|宽高比|横屏|竖屏|宽屏|${MEDIA_NOUN_SRC}))`,
  "iu",
);
const TIME_BEFORE_CONTEXT = /(?:第|在|从|到|至|请看|查看|看一下|看下|看看|看一看|读取|核对|核查|检查|排查|帮我看|审一下|对比|比较|对照|抽(?:一下)?帧?|t\s*=|@)\s*$/iu;
const TIME_AFTER_CONTEXT = /^\s*(?:处|时|那?一?帧|的?\s*(?:画面|帧|角色|人物|镜头)|[-–—~～]|到|至)/u;

// 明确时长与成片目标时长描述先剥离，避免“90秒视频”“剪成一条约90秒的横屏1080p导览”“把原来那条约90秒的导览片做完”“时长90秒”误当采样时刻或模糊时间。
const DURATION_VALUE_SRC = String.raw`(?:\d+\s*分(?:钟)?\s*${NUM_SRC}\s*秒钟?|${NUM_SRC}\s*(?:分钟?|秒钟?|s(?![A-Za-z0-9_])))`;
const REF_CLASSIFIER_SRC = String.raw`(?:(?:原来|原先|原本|之前|先前|上次|上回|刚才|刚刚|上面|前面)\s*(?:(?:那|这)一?|一)?|上一?|(?:这|那|该)一?)\s*[条支段个部]`;
const COMPLETION_DELIVERY_VERB_SRC = String.raw`(?:做完|做成|完成|做好|剪完|剪成|剪好|拼完|拼成|合成|交付|导出|输出|渲染|出片|做出来|剪出来|弄完|收尾|补完|完善)`;
const EXPLICIT_DURATION_LABEL = new RegExp(
  String.raw`(?:总?时长|总长|片长|全长|视频长度|长度)\s*(?:为|是|约|大约|大概|[:：])?\s*(?:${TIMECODE_SRC}|\d+\s*分(?:钟)?\s*${NUM_SRC}\s*秒钟?|${NUM_SRC}\s*${TIME_UNIT_SRC})(?!\s*(?:处|时|那?一?帧|的?\s*(?:画面|帧)))`,
  "giu",
);
const TARGET_DURATION_CLAUSE_RE = new RegExp(
  String.raw`((?:剪成|做成|剪到|裁成|裁到|合并成|合并到|拼成|拼到|合成|制作|生成|做完|完成|交付|导出|输出|渲染|继续(?:做|剪|制作|完成)|接着(?:做|剪|制作|完成)|做|拍)\s*(?:${REF_CLASSIFIER_SRC}|一?[条段个部支])?)\s*(?:约|大约|大概|左右)?\s*${DURATION_VALUE_SRC}(?:\s*(?:长|左右))?(?!\s*(?:处|时|那?一?帧|的?\s*(?:画面|帧|角色|人物|主角|口型|嘴型|穿帮|字幕|台词|对白|配音|音频|旁白|声音)|[-–—~～]|到|至|\bto\b))`,
  "giu",
);
// 非查看分句中的剪辑保留时长声明（如“各保留原速完整 3 秒”“每段保留 3 秒”）：
// 仅匹配无相对窗/序数前缀（不碰“前 3 秒”“第 3 秒”）且无时刻/区间后缀的时长，避免误判为“仅授权看第 3 秒”。
const RETAIN_DURATION_CLAUSE_RE = new RegExp(
  String.raw`((?:(?:各|各自|每段|每条|每镜|两段|三段|多段|全片|整片)?(?:均|都)?\s*)?(?:保留|留住|维持|保持|持续)\s*(?:(?:原速|原长|完整|全长|全部|整段|整条|各自|约|大约|大概|最多|至少|共|合计|总计)\s*){0,4})${DURATION_VALUE_SRC}(?:\s*(?:长|左右))?(?!\s*(?:处|时|那?一?帧|这?一?帧|的?\s*(?:画面|帧|角色|人物|主角|口型|嘴型|穿帮|字幕|台词|对白|配音|音频|旁白|声音)|[-–—~～]|到|至|\bto\b))`,
  "giu",
);
// 同一短句前后强绑定：把/将 + 明确回指/指示量词 + 时长 + 的 + 有界短作品描述（≤16字、不含画面/帧/时间禁区）+ 明确完成/交付动词。
// 只剥时长，不枚举体裁/片名，绝不因裸量词、仅看画或裸规格扩范围。
const DISPOSAL_TARGET_DURATION_RE = new RegExp(
  String.raw`((?:把|将)\s*${REF_CLASSIFIER_SRC})\s*(?:约|大约|大概)?\s*${DURATION_VALUE_SRC}(?:\s*(?:长|左右))?(\s*的\s*([^，,。！？!?;；\n]{1,16}?)\s*${COMPLETION_DELIVERY_VERB_SRC})`,
  "giu",
);
// 同一短句前后强绑定：以/按/基于/沿用 + 明确版本回指 + 时长 + 的 + 有界短作品描述（≤16字、不含画面/帧/时间禁区）+ 基线/底稿/续改谓语。
const BASELINE_VERSION_DURATION_RE = new RegExp(
  String.raw`((?:以|按|基于|沿用|参照|参考)\s*(?:前面|上面|上次|上回|之前|先前|原来|原本|最近)?\s*(?:最后|最新|上一?|那|这|该)?\s*一?版本?)\s*(?:约|大约|大概)?\s*${DURATION_VALUE_SRC}(?:\s*(?:长|左右))?(\s*的\s*([^，,。！？!?;；\n]{1,16}?)\s*(?:为(?:基线|基础|基准|底稿|母版|参考)|作为(?:基线|基础|基准|底稿|母版)|继续|改剪|重剪|压缩|修订))`,
  "giu",
);
const WORK_DESC_FORBIDDEN_RE = /(?:画面|帧|角色|人物|主角|口型|嘴型|穿帮|字幕|台词|对白|配音|音频|旁白|声音|处|时|第\s*\d|[-–—~～]|到|至|\bto\b|\d\s*(?:毫秒|秒钟?|分钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_])|[:：]))/iu;
const MEDIA_DURATION_PREFIX = new RegExp(
  String.raw`(?<!\d)(?:约|大约|大概)?\s*${DURATION_VALUE_SRC}\s*(?:长|左右)?\s*(?:版(?:本)?\s*)?(?:的\s*)?(?:(?:横屏|竖屏|方屏|高清|1080p|720p|4k|无声|原声|完整|整条|测试|参考|粗剪|混剪|合成|新|旧)\s*)*(${MEDIA_NOUN_SRC})`,
  "giu",
);
// 仅在非查看分句中剥离明确音频件后的括号时长附注（如“配音（59.856秒）”“配乐(1分30秒)”）或带“时长/片长”标志的括号元信息；
// 绝不触碰查看分句中的视频/原片时点（如“请查看原片（4秒）这一帧”“请查看视频（4秒）那个点的画面”）。
const PAREN_VIEW_CLAUSE_RE = /(?:看|查|检|审|核|读|抽帧|\b(?:watch|view|check|inspect|read|review)\b)/iu;
const PAREN_POINT_AFTER_RE = /^\s*(?:这?一?帧|那?一?帧|那?个?点|处|时|的?\s*(?:画面|帧|角色|人物|镜头|位置|瞬间))/u;
const AUDIO_DURATION_SUBJECT_SRC = String.raw`(?:配音|旁白|音频|声音|原声|人声|语音|录音|音乐|配乐|bgm|mp3(?![A-Za-z0-9_])|wav(?![A-Za-z0-9_])|audio(?![A-Za-z0-9_])|voiceover(?![A-Za-z0-9_])|narration(?![A-Za-z0-9_])|track(?![A-Za-z0-9_]))`;
const AUDIO_PAREN_DURATION_RE = new RegExp(
  String.raw`(${AUDIO_DURATION_SUBJECT_SRC})\s*[（(]\s*(?:总?时长\s*[:：]?\s*)?(?:约|大约|大概)?\s*${DURATION_VALUE_SRC}\s*(?:长|左右)?\s*[)）]`,
  "giu",
);
const EXPLICIT_PAREN_DURATION_META_RE = new RegExp(
  String.raw`[（(]\s*(?:总?时长|总长|片长|全长)\s*(?:为|是|约|大约|大概|[:：])?\s*${DURATION_VALUE_SRC}\s*(?:长|左右)?\s*[)）]`,
  "giu",
);
const NON_DURATION_BEFORE = /(?:第|在|从|到|至|前|后|最后|开头|结尾|开始|结束|每隔?|[-–—~～])\s*$/u;

// 仅在消息存在独立且无模糊时间的查看授权分句时，消歧独立成片编排分句中的“前4秒用…/开头5秒放…/最后3秒淡出…”
// 以及非查看改片分句中的来源与目标时长（如“把带入的90秒导览改成约1分钟的精剪成片”）；
// 凡含查看/审片/限定范围词（如“只看前4秒”“先看前4秒”“看90秒处”）的分句绝不剥离，严格保持范围或 ambiguousTime 拦截。
const EDIT_PLACEMENT_FORBIDDEN_RE =
  /(?:看|查|检|审|核|读|抽帧|允许|准许|授权|仅|只(?:看|读|查|允许|准许|需)|外发|上传|发给|传给|模型|\b(?:watch|view|check|inspect|read|review|only|allow)\b)/iu;
const EDIT_PLACEMENT_RELATIVE_TIME_RE = new RegExp(
  String.raw`(^\s*|(?:成片|全片|片头|片尾|视频|主片|剪辑时)\s*)(?:前|后|最后|开头|结尾|末尾)\s*${NUM_SRC}\s*${TIME_UNIT_SRC}(?:\s*(?:左右|以内|内))?(?=\s*(?:用|采用|使用|放|摆|铺|垫|接|切|切入|切到|切换|配|加|压|留|保留|做|剪|剪进|剪出|安排|衔接|进|出|淡入|淡出|给|上|展示|呈现|走|落|收尾))`,
  "giu",
);
const EDIT_RETIME_VERB_SRC =
  String.raw`(?:改成|改到|改剪[成到]|精剪[成到]|重剪[成到]|压缩[成到]|缩[成到]|缩短[成到]|缩减[成到]|延长[成到]|拉长[成到]|剪辑[成到]|剪[成到]|裁[成到]|做成|合并[成到]|拼[成到])`;
const EDIT_RETIME_DURATION_SRC = String.raw`(?:${DURATION_VALUE_SRC}|(?:一|两|二|半)\s*分钟)`;
const EDIT_RETIME_AFTER_FORBIDDEN_SRC =
  String.raw`(?!\s*(?:处|时|那?一?帧|这?一?帧|的?\s*(?:画面|帧|角色|人物|主角|口型|嘴型|穿帮|字幕|台词|对白|配音|音频|旁白|声音)|[-–—~～]|到|至|\bto\b))`;
const EDIT_RETIME_SOURCE_DURATION_RE = new RegExp(
  String.raw`((?:把|将)[^，,。！？!?;；\n]{0,24}?)(?<!\d)(?:约|大约|大概)?\s*(?<!\d)${EDIT_RETIME_DURATION_SRC}(?:\s*(?:长|左右))?${EDIT_RETIME_AFTER_FORBIDDEN_SRC}([^，,。！？!?;；\n]{0,16}?)(${EDIT_RETIME_VERB_SRC})`,
  "giu",
);
const EDIT_RETIME_TARGET_FOLLOWS_RE = new RegExp(
  String.raw`^\s*(?:${REF_CLASSIFIER_SRC}|一?[条段个部支])?\s*(?:约|大约|大概)?\s*${EDIT_RETIME_DURATION_SRC}(?:\s*(?:长|左右))?${EDIT_RETIME_AFTER_FORBIDDEN_SRC}`,
  "iu",
);
const EDIT_RETIME_TARGET_DURATION_RE = new RegExp(
  String.raw`(${EDIT_RETIME_VERB_SRC}\s*(?:${REF_CLASSIFIER_SRC}|一?[条段个部支])?)\s*(?:约|大约|大概)?\s*${EDIT_RETIME_DURATION_SRC}(?:\s*(?:长|左右))?${EDIT_RETIME_AFTER_FORBIDDEN_SRC}`,
  "giu",
);

// 明确合法的时间区间（时间码区间、分秒区间、数值+单位区间，支持左端省略单位沿用右端单位）。
const TIMECODE_RANGE_RE =
  /(?<![\d:：])(?:从\s*)?(\d{1,2})\s*[:：]\s*([0-5]\d)(?:\s*[:：]\s*([0-5]\d))?(?:\.(\d{1,3}))?\s*(?:[-–—~～]|到|至|to)\s*(\d{1,2})\s*[:：]\s*([0-5]\d)(?:\s*[:：]\s*([0-5]\d))?(?:\.(\d{1,3}))?(?![\d:：])/giu;
const MIN_SEC_RANGE_RE = new RegExp(
  String.raw`(?<!\d)(?:从\s*)?第?\s*(\d+)\s*分(?:钟)?\s*(${NUM_SRC})\s*秒钟?\s*(?:[-–—~～]|到|至)\s*第?\s*(\d+)\s*分(?:钟)?\s*(${NUM_SRC})\s*秒钟?`,
  "gu",
);
const NUMERIC_RANGE_RE = new RegExp(
  String.raw`(?<!\d)(?:从\s*)?第?\s*(${NUM_SRC})\s*(${TIME_UNIT_SRC})?\s*(?:[-–—~～]|到|至|to)\s*第?\s*(${NUM_SRC})\s*(${TIME_UNIT_SRC})`,
  "giu",
);

// 仍属模糊/畸形/无法精确界定的时间表达（非具体区间）：前/后相对窗、左右/附近、中文序数时刻、帧号。
const AMBIGUOUS_TIME_EXPR = new RegExp(
  [
    String.raw`(?<!\d)\d{1,2}\s*[:：]\s*\d{1,2}(?:\s*[:：]\s*\d{1,2})?(?:\.\d+)?\s*(?:[-–—~～]|到|至|to)\s*\d{1,2}\s*[:：]\s*\d{1,2}(?:\s*[:：]\s*\d{1,2})?(?:\.\d+)?`,
    String.raw`(?:前|后|最后|开头|结尾|末尾|每隔?|大约|大概|约)\s*第?\s*(?:${NUM_SRC}\s*${TIME_UNIT_SRC}|${TIMECODE_SRC})`,
    String.raw`(?<!\d)(?:${NUM_SRC}\s*${TIME_UNIT_SRC}|${TIMECODE_SRC})\s*(?:左右|前后|附近|以后|之后|之前|以前|以内|以上)`,
    String.raw`(?:第\s*)?[零〇一二两三四五六七八九十百千半几]+\s*(?:毫秒|秒钟?|分钟?)`,
    String.raw`第\s*(?:${NUM_SRC}|[零〇一二两三四五六七八九十百千]+)\s*帧`,
  ].join("|"),
  "iu",
);
const TIMECODE_MATCH = /(?<![\d:：])(\d{1,2})[:：]([0-5]\d)(?:[:：]([0-5]\d))?(?:\.(\d{1,3}))?(?![\d:：])/gu;
const MIN_SEC_MATCH = new RegExp(String.raw`(?<!\d)第?\s*(\d+)\s*分(?:钟)?\s*(${NUM_SRC})\s*秒钟?`, "gu");
const MIN_LIST_MATCH = new RegExp(String.raw`(?<!\d)${TIME_LIST_SRC}\s*分钟`, "gu");
const SEC_LIST_MATCH = new RegExp(String.raw`(?<!\d)${TIME_LIST_SRC}\s*(${SEC_UNIT_SRC})`, "giu");
const TRAILING_BARE_TIME_LIST = new RegExp(String.raw`__TIME__${LIST_SEP_SRC}第?\s*\d`, "u");
const INDEX_LABEL_BEFORE = /(?:镜头|分镜|片段|版本|场|景|幕|v)\s*$/iu;

// 版本号提取：仅认独立 vN / 第N版 / version N，不把 LTX-2.5 等模型版本号或“第2秒/第2镜”误判为修订版本。
const EXPLICIT_VERSION_V_RE = /(?<![A-Za-z0-9._-])v(\d{1,3})(?![.\dA-Za-z_])/giu;
const EXPLICIT_VERSION_ZH_RE = /第\s*(\d{1,3})\s*版本?/gu;
const EXPLICIT_VERSION_EN_RE = /\bversion\s*(\d{1,3})\b/giu;

// 仅排除有证据的文件名标号与“实际时长紧贴非通用标题的重剪语境”中的嵌入片名标号，
// 保留真 v2/仅限版本/第2版/核对V2成片/含混语境与同句其他明确版本的严格锁定。
const VERSION_FILE_EXT_SRC = String.raw`(?:mp4|mov|webm|mkv|avi|m4v|mp3|wav|m4a|aac|flac|ogg|png|jpg|jpeg|webp|srt|ass|vtt)`;
const VERSION_FILE_EXT_END_RE = new RegExp(String.raw`\.${VERSION_FILE_EXT_SRC}$`, "iu");
const VERSION_DELIVERY_NOUN_SRC = String.raw`(?:成片|原片|样片|短片|片子|片段|短视频|视频|素材|镜头|分镜|版本|版|画面|帧|字幕|配音|旁白|音频|粗剪|精剪|混剪|初剪|终剪|母版|底稿|草稿)`;
const VERSION_DELIVERY_FORBIDDEN_RE = new RegExp(VERSION_DELIVERY_NOUN_SRC, "u");
const VERSION_TITLE_STRIP_RE = new RegExp(
  `${DURATION_VALUE_SRC}|(?<![A-Za-z0-9])v\\d{1,3}(?![.\\dA-Za-z])|第\\s*\\d{1,3}\\s*版本?|\\b(?:version\\s*\\d{1,3}|hd|fhd|uhd|4k|2k|1080p|720p|2160p|final|raw|master|clip|video|audio)\\b|${VERSION_DELIVERY_NOUN_SRC}|(?:高清|超清|横屏|竖屏|方屏|完整|整条|原声|无声|正式|最终|最新|旧|新|片)|[\\s._()（）\\[\\]【】\\-+]+`,
  "giu",
);
const COMPACT_FILE_TOKEN_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_])[^\s，,。！？!?;；:：、~～"'“”‘’「」『』《》的和与及跟或把将从到至在对为以看查检审核读改修剪只仅限请让用第版]{2,64}\.${VERSION_FILE_EXT_SRC}(?![A-Za-z0-9_])`,
  "giu",
);
const VERSION_LOCK_CLAUSE_RE = /(?:看|查|检|审|核|读|抽帧|只|仅|限|第\s*\d+\s*版|\b(?:check|inspect|watch|view|review|read|only|version)\b)/iu;
const ANY_V_NUMBER_RE = /(?<![A-Za-z0-9])v(\d{1,3})(?![.\dA-Za-z])/giu;
const RETIME_DURATION_TITLE_V_RE = new RegExp(
  String.raw`((?:把|将)[^，,。！？!?;；\n]{0,20}?)(?<!\d)((?:约|大约|大概)?\s*${DURATION_VALUE_SRC})(\s?)([^\s，,。！？!?;；:：、~～"'“”‘’「」『』《》的和与及跟或]{0,12})v(\d{1,3})([^\s，,。！？!?;；:：、~～"'“”‘’「」『』《》的和与及跟或]{2,20}?)(?:(?:重新|再|直接|统一)?${EDIT_RETIME_VERB_SRC})`,
  "giu",
);
const RETIME_TARGET_TAIL_RE = new RegExp(
  String.raw`^\s*(?:${REF_CLASSIFIER_SRC}|一?[条段个部支])?\s*(?:(?:约|大约|大概|左右)\s*)?(?:${EDIT_RETIME_DURATION_SRC}|[零〇一二两三四五六七八九十半\d]+\s*(?:分钟?|秒钟?|s(?![A-Za-z0-9_]))|(?:\d{3,4}p|4k|横屏|竖屏|高清|精剪|快剪|完整)?\s*${MEDIA_NOUN_SRC})`,
  "iu",
);

// 明确授权将缩略图/画面/关键帧交给当前模型，或主动让当前模型查看/读取片段关键帧（必须为非疑问、非否定陈述分句）。
const MODEL_MEDIA_ALLOW_VIDEO_RE =
  /(?<![不别勿未没禁否非])(?:(?:可以|允许|准许|授权|同意)(?:把|将|用)?[^。！？!?\n]{0,36}(?:关键帧|缩略图|画面|帧|视频|原片|短片|片段|镜头)[^。！？!?\n]{0,24}(?:给|发给|传给|交给|提供给)?(?:当前)?模型|(?:(?:(?:只|仅)?(?:可以|允许|准许|授权|同意)|(?:只|仅)准)\s*(?:让|叫|由)?|(?:请|麻烦|直接)\s*(?:让|叫|由)|(?<![不别勿未没禁否非])让)\s*(?:当前)?模型\s*(?:只|仅)?(?:来|去)?(?:查看|审看|审一下|看(?:一下|下|看)?|读取|读出|检查|核对|核查|排查|抽取?|分析)[^。！？!?\n，,；;]{0,28}(?:关键帧|缩略图|画面|帧|视频|原片|短片|片段|镜头)|\b(?:allow|let|permit|authorize)\s+(?:the\s+)?(?:current\s+)?model\s+to\s+(?:only\s+)?(?:inspect|view|watch|read|check|see|extract)\b[^.!?\n,;]{0,36}\b(?:keyframes?|frames?|thumbnails?|visuals?|videos?|clips?|shots?)\b)/iu;
const MODEL_MEDIA_ALLOW_TRANSCRIPT_RE =
  /(?<![不别勿未没禁否非])(?:可以|允许|准许|授权)(?:把|将|用)?[^。！？!?\n]{0,40}(?:对白|台词|字幕|转写|口播|旁白)[^。！？!?\n]{0,24}(?:给|发给|传给|交给|提供给)?(?:当前)?模型/u;

// 询问许可/试探性问句（整句级）与软否定（分句级，避免“仅需看画面，字幕不用发，检查画面口型”被另一分句的“不用发”误伤）；
// 不误伤带明确祈使词的诊断问题（如“请看下 12 秒的角色是不是不一样？”）。
const PERMISSION_QUESTION_CLAUSE_RE =
  /(?:(?:(?:只|仅)?(?:可以|允许|准许|授权|同意|能|要|需要|适合|方便)|(?:只|仅)准)(?:把|将|让|叫|由)?[^。！？!?\n，,；;]{0,32}(?:吗|么(?=$|[\s，,。！？!?;；])|呢(?=$|[\s，,。！？!?;；])|[?？])|(?:能不能|可不可以|行不行|要不要|需不需要|用不用|是不是要|是否(?:可以|允许|需要|要)|能否|可否|可以吗|行吗|好不好|成不成)[^。！？!?\n，,；;]{0,36}(?:看|查|读|抽帧|发|传|给|模型|画面|帧|关键帧|视频|原片|短片|片段|镜头)|\b(?:can|could|may|should|would)\s+(?:i|we|you|the\s+(?:current\s+)?model)\b[^.!?\n]{0,48}\?)/iu;
const SOFT_DENY_ALLOW_CLAUSE_RE =
  /(?:(?:没(?:有)?|未|并未|并非|不是|不(?:要|用|必|需|须|想|许|能|可(?:以)?|准|得|允许|愿|希望)|(?:无|不)(?:需|须)|(?:请)?勿|别|拒绝|禁止|取消|撤回)[^。！？!?\n，,；;]{0,16}(?:让|叫|由|给|发|传|交|允许|准许|授权|同意|可以|看|读|抽帧|模型))/u;

function extractValidRequestClauses(text: string): string[] {
  const out: string[] = [];
  const sentences = text.split(/(?<=[。！？!?;；\n])/u).map(s => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (PERMISSION_QUESTION_CLAUSE_RE.test(sentence)) continue;
    for (const clause of sentence.split(/[，,；;]+/u).map(c => c.trim()).filter(Boolean)) {
      if (SOFT_DENY_ALLOW_CLAUSE_RE.test(clause)) continue;
      out.push(clause);
    }
  }
  return out;
}

function hasExplicitModelVideoAllow(text: string): boolean {
  return extractValidRequestClauses(text).some(clause => MODEL_MEDIA_ALLOW_VIDEO_RE.test(clause));
}

// 明确观看/审片/比较动词
const ZH_VIEW_VERB =
  "(?:(?<![不别勿未没禁否])(?:可以|允许|准许|授权)(?:查看|看(?:一下|下|看)?|读取|读出)|请?查看|请看(?:一下|下|看)?|看一下|看下|看看|看一看|瞧一?下|瞅一眼|读取|核对|核查|检查|排查|审一下|审片|对比(?:一下|下|看看?)?|比较(?:一下|下|看看?)?|对照(?:一下|下|看看?)?|帮(?:我)?看(?:一下|下|看)?|(?<![好难耐照来去偷回查不别勿未没禁否])看(?=\\s*(?:__TIME__|__RANGE__)))";
const ZH_VIEW_VIDEO_RE = new RegExp(
  `${ZH_VIEW_VERB}[^。！？!?\\n，,；;]{0,18}${VISUAL_SUBJECT_SRC}(?!\\s*的?\\s*(?:字幕|文案|脚本|台词|配音|音频|旁白|文字))`,
  "u",
);
const ZH_VIEW_TIME_CLAUSE_RE = new RegExp(
  `${ZH_VIEW_VERB}[^。！？!?\\n，,；;]{0,14}(?:__TIME__|__RANGE__)[^。！？!?\\n，,；;]*`,
  "u",
);
const EN_VIEW_VIDEO_RE =
  /\b(?:check|inspect|look\s+at|watch|review|compare|verify)\b[^.!?\n,;]{0,36}\b(?:frames?|video|clip|shot|scene|character|person|face|outfit|wardrobe|clothing|hair|mouth|lip|visuals?|__TIME__|__RANGE__)\b/iu;

// 明确与片中其他镜头/其他出镜/前后画面对照的语境（才允许受限相邻对照帧）
const ZH_COMPARISON_CONTEXT_RE =
  /(?:(?:和|与|跟|同|比|较)[^。！？!?\n，,；;]{0,16}(?:其他|其它|别的|前后|前面|后面|开头|结尾|其余|别处|先前|之前|后续|别的镜头|其他镜头|其他片段|其他出镜|其余画面|别的出镜)|(?:其他|其它|前后|前面|后面|其余)[^。！？!?\n，,；;]{0,14}(?:不一样|不同|不一致|换了|变了|像不像|是否一致|一致性|对比|比较|对照)|(?:对比|比较|对照)(?:一下|下|看看?)?[^。！？!?\n，,；;]{0,10}(?:前后|上下|其他|其它|其余|别的|各段|多段|各镜|选镜|出镜|角色|人物|造型))/u;
const EN_COMPARISON_CONTEXT_RE =
  /\b(?:compare|comparison|different\s+from|inconsistent\s+with|mismatch(?:ed)?\s+with|doesn'?t\s+match|not\s+the\s+same\s+as)\b[^.!?\n,;]{0,40}\b(?:other|rest|earlier|later|previous|before|after|surrounding|adjacent|shots?|clips?|scenes?|appearances?|characters?)\b/iu;

// 明确只看/先别改/先确认（先剥离“原声/字幕/画幅别改或别动”等局部保留声明，避免误判为只看不改）
const PRESERVED_TRACK_NEGATION_RE =
  /(?:(?:原声|声音|音频|音轨|配音|旁白|对白|配乐|音乐|字幕|字卡|画幅|比例|尺寸|时长|速度|节奏|色调|其他|其它|别的|其余)(?:[和与及、,，\s]*(?:原声|声音|音频|音轨|配音|旁白|对白|配乐|音乐|字幕|字卡|画幅|比例|尺寸|时长|速度|节奏|色调|其他|其它|别的|其余))*)(?:都|也|先)?(?:别|不要|不用|不必|无须|无需|勿|不)(?:动|改|修改|换|替换|删|去|调整|处理)|(?:别|不要|不用|不必|无须|无需|勿|不)(?:动|改|修改|换|替换|删|去|调整|处理)(?:原声|声音|音频|音轨|配音|旁白|对白|配乐|音乐|字幕|字卡|画幅|比例|尺寸|时长|速度|节奏|色调|其他|其它|别的|其余)/gu;
const ZH_WATCH_ONLY_RE =
  /(?:(?<!不)(?:先只|只|仅|光)(?:\s*(?:帮我(?:们)?|替我(?:们)?))?\s*(?:看(?:一下|下|看|一眼)?|查看|检查|核对|核查|审片|诊断|排查|对比|比较|对照|说(?:一下|下)?|报(?:一下|下)?问题)|(?:先|暂|暂时)?(?:别|不要|不用|不必|无须|无需|勿|不)(?:改|修|修复|修改|返修|动手|动刀|剪|剪辑|渲染|出片|替换|换|重做|处理)(?:它|这[里段处个]|原片|视频)?(?=$|[\s，,。！？!?;；])|(?:只|仅)看[^。！？!?\n，,；;]{0,8}(?:别|不要|不)(?:改|修|动|剪|渲染|出片)|\b(?:only|just)\s+(?:watch|view|check|inspect|review|diagnose|compare)\b|\b(?:don'?t|do\s+not|no)\s+(?:edit|fix|change|modify|patch|render|touch)\b)/iu;
const ZH_CONFIRM_FIRST_RE =
  /(?:(?:确认|同意|过目|看过|看完|审阅|审核|批准|点头)(?:好|完|无误|没问题|了|之?后)?\s*(?:再|才)\s*(?:修|修复|修改|返修|改|剪|渲染|出片|动手|替换|换)|等(?:我|用户)?(?:确认|看过|看完|同意|回复|说)(?:再|才)?(?:修|改|剪|渲染|出片|动手)?|先(?:给|发|报|列|说)(?:我|用户)?[^。！？!?\n，,；;]{0,12}(?:方案|建议|结论|问题|切点|清单)[^。！？!?\n，,；;]{0,10}(?:再|后|确认)|\b(?:confirm|approve|review|check\s+with\s+me|show\s+me\s+(?:the\s+)?(?:plan|findings?))\b[^.!?\n,;]{0,24}\b(?:first|before\s+(?:you\s+)?(?:fix|edit|patch|change|render))\b)/iu;

// 明确独立返修/局部修正意图（不自动生成或整片合并）
const ZH_REVISION_NEGATION_RE =
  /(?:(?:别|不要|不用|不必|无需|无须|勿|不能|不可|不可以|暂不|先不|不准|禁止|还没让你?)\s*(?:帮我?|给我?|去|直接|现在|立刻|马上)?(?:修|修复|修改|返修|修正|改|改动|改正|替换|更换|换掉|调整|处理)(?!\s*(?:画幅|比例|尺寸|原声|声音|音频|音乐|配乐|配音|旁白|对白|字幕|时长|速度|节奏|色调|其他|其它|别的))|(?:不|没)(?:需要|用|必)(?:修|修复|修改|返修|改|换)(?!\s*(?:画幅|比例|尺寸|原声|声音|音频|音乐|配乐|配音|旁白|对白|字幕|时长|速度|节奏|色调|其他|其它|别的)))/u;
const ZH_REVISION_QUESTION_RE =
  /(?:吗|(?<![这那怎什多])么(?=$|[\s，,。！？!?;；])|呢(?=$|[\s，,。！？!?;；])|要不要|需不需要|用不用|是不是要|能不能|可不可以|怎么修|如何修|咋修|有没有必要修)/u;
const ZH_EXPLICIT_REVISION_RE =
  /(?:(?:这个地方|这地方|这里|这儿|此处|这处|这段|这一段|这镜|这一镜|这个镜头|该段|该处|那段|那里|这个问题|这处问题|这个穿帮|__RANGE__|__TIME__)[^。！？!?\n，,；;]{0,12}(?:要|需要|得|必须|帮我|给我|请|麻烦)?(?:修(?:一下|下|掉|正|复|改|好)?的?|返修(?:一下|下)?|改(?:一下|下|掉|正|好)|换掉|替换(?:掉|一下|下)?)|(?:帮我|给我|请|麻烦|直接)?(?:修(?:一下|下|掉|复|正|改|好)|返修(?:一下|下)?|修正|改(?:一下|下|掉|正)|替换掉|换掉)[^。！？!?\n，,；;]{0,14}(?:这个地方|这地方|这里|这儿|此处|这处|这段|这一段|这镜|这一镜|这个镜头|穿帮|问题|不一致|角色|人物|画面|口型|字幕|__RANGE__|__TIME__)|(?:\b(?:please\s+|go\s+ahead\s+and\s+)?(?:fix|repair|patch|correct|replace)\b[^.!?\n,;]{0,36}\b(?:this\s+(?:part|spot|shot|clip|segment|mismatch|issue|character)|that\s+(?:part|shot|segment)|__RANGE__|__TIME__)\b))/iu;

// 明确禁止追加付费/花钱/扣积分，或明确禁止新生成/只剪旧片（单轨排除如配乐/配音/图片/字幕或多版本不扩大为全局禁生成）
export type GenerationExclusionTrack = "video" | "image" | "speech" | "music";
export type ProposalExceptionSignal = "allow" | "neutral" | "block";

export interface GenerationProhibitionAssessment {
  /** 明确禁止追加付费/花钱/扣积分（仍允许 0 元免费配音，除非同时禁新生成或排除配音轨）。 */
  forbidPaid: boolean;
  /** 明确禁止新生成或仅剪旧片（如“不要重新生成素材”“只剪旧片，不要生成”）。 */
  forbidNewGeneration: boolean;
  /** 明确排除的局部生成轨道（仅拦被排除轨道，不扩大拦截其他已授权轨道）。 */
  excludedTracks: GenerationExclusionTrack[];
}

const FORBID_PAID_NEG_PREFIX = "(?:不要|别|不用|不必|无需|无须|禁止|不可|不可以|不能|绝不|不准|不再|严禁)";
const FORBID_PAID_TARGET_SRC =
  "(?:追加付费|额外付费|另行付费|新增付费|(?:下|提交|发起|创建|建|开|走)(?:新的?|额外)?付费(?:单|订单|提案|制作|任务|生成)|下单付费|付费(?:生成|制作|购买|采购|调用|下单|提案|单|任务)?|花钱|再花钱|多花钱|花积分|扣积分|消耗积分|产生(?:额外|新)?费用|新增费用)";
const FORBID_PAID_SPEND_RE = new RegExp(
  `(?:${FORBID_PAID_NEG_PREFIX}(?:再|去|额外|继续|另行?)?(?:${FORBID_PAID_TARGET_SRC}|[^，,。！？!?;；\\n但不过而是直接授权允许同意]{1,18}(?:或(?:者)?|与|及|和|、|以及)(?:再|去|额外|继续|另行?)?${FORBID_PAID_TARGET_SRC})|零费用|不花(?:一分)?钱|\\b(?:no|don'?t|do\\s+not|without|avoid|forbid|never|no\\s+need\\s+to)\\b(?![^,.;!?\\n]{0,40}\\b(?:but|instead|directly)\\b)[^,.;!?\\n]{0,40}\\b(?:extra\\s+(?:cost|spend|paid|charges?)|additional\\s+(?:cost|spend|paid|charges?)|paid\\s+(?:orders?|proposals?|generation|models?|api|calls?)|place\\s+(?:a\\s+)?paid\\s+orders?|spending\\s+(?:more|extra))\\b)`,
  "iu",
);

const FORBID_REGEN_PREFIX =
  "(?:不要|别|不用|不必|无需|无须|禁止|不可|不可以|不能|绝不|不准|不再|严禁)(?:再|去|额外|继续|另行?)?(?:搜(?:索)?(?:新)?素材[或与及和、])?";
const FORBID_REGEN_EXCLUDE =
  "(?!\\s*(?:配乐|音乐|背景音乐|bgm|配音|旁白|人声|语音|口播|解说|tts|图片|图像|参考图|封面图|首帧图|字幕|字卡|(?:[两三四2-4]|[一二三四\\d]+)\\s*(?:个|条|段|份)?(?:版本|候选|备选)))";
const EDIT_EXISTING_ONLY_RE =
  /(?:(?:只|仅)(?:剪|剪辑|混剪|裁|裁切|拼接|合并)(?:旧片|旧素材|旧原片|旧视频|现有(?:素材|原片|视频|镜头)|已有(?:素材|原片|视频|镜头))|(?:只|仅)用(?:旧片|旧素材|旧原片|现有(?:素材|原片|视频)|已有(?:素材|原片|视频))(?:来|直接)?(?:剪|剪辑|混剪|拼接|合并)(?!.*(?:(?:生成|制作|做|配)(?:一条|一段|新的?)?(?:配音|旁白|配乐|音乐|视频|图片))))/iu;
const FORBID_NEW_GENERATION_RE = new RegExp(
  `(?:${FORBID_REGEN_PREFIX}(?:(?:重新|重|再|另行?|额外)(?:生成|拍(?:摄)?)${FORBID_REGEN_EXCLUDE}|生成(?:新|额外|更多)(?:素材|镜头|视频|画面|片段|原片|音视频|内容)|生成(?:素材|音视频)|生成(?:新的?)?(?=$|[\\s，,。！？!?;；]))`
  + `|不再(?:重新|重)?(?:生成|拍(?:摄)?)${FORBID_REGEN_EXCLUDE}`
  + `|\\b(?:no|don'?t|do\\s+not|without|avoid|forbid|never)\\b[^,.;!?\\n]{0,20}\\b(?:re-?generat(?:e|ing|ion)|generat(?:e|ing)\\s+(?:new\\s+|more\\s+|extra\\s+)?(?:assets?|clips?|shots?|footage|media|videos?))\\b)`,
  "iu",
);
const FORBID_TRACK_PREFIX = "(?:不要|别|不用|不必|无需|无须|禁止|不可|不可以|不能|绝不|不准|不再|严禁|先不|暂不)(?:再|去|额外|继续|另行?|重新|重)?(?:生成|制作|做|拍(?:摄)?|合成|配)";
const EXCLUDE_TRACK_PATTERNS: ReadonlyArray<{ track: GenerationExclusionTrack; re: RegExp }> = [
  {
    track: "music",
    re: new RegExp(`${FORBID_TRACK_PREFIX}\\s*(?:新的?|额外)?(?:配乐|音乐|背景音乐|bgm)|\\b(?:no|don'?t|do\\s+not|skip|without)\\s+(?:re-?generat(?:e|ing)|generat(?:e|ing))\\s+(?:new\\s+)?(?:music|bgm)\\b`, "iu"),
  },
  {
    track: "speech",
    re: new RegExp(`${FORBID_TRACK_PREFIX}\\s*(?:新的?|额外)?(?:配音|旁白|人声|语音|口播(?:音频|配音)?|解说(?:音频|配音)?|tts)|\\b(?:no|don'?t|do\\s+not|skip|without)\\s+(?:re-?generat(?:e|ing)|generat(?:e|ing))\\s+(?:new\\s+)?(?:voiceover|narration|speech|tts|dubbing)\\b`, "iu"),
  },
  {
    track: "image",
    re: new RegExp(`${FORBID_TRACK_PREFIX}\\s*(?:新的?|额外)?(?:图片|图像|参考图|封面图|首帧图)|\\b(?:no|don'?t|do\\s+not|skip|without)\\s+(?:re-?generat(?:e|ing)|generat(?:e|ing))\\s+(?:new\\s+)?(?:images?|pictures?|keyframes?)\\b`, "iu"),
  },
  {
    track: "video",
    re: new RegExp(`${FORBID_TRACK_PREFIX}\\s*(?:新的?|额外)?(?:视频|原片|镜头|画面|片段)|\\b(?:no|don'?t|do\\s+not|skip|without)\\s+(?:re-?generat(?:e|ing)|generat(?:e|ing))\\s+(?:new\\s+)?(?:videos?|clips?|shots?|footage)\\b`, "iu"),
  },
];
// 明确日常短语单轨排除（无需显式说“生成”）：严格锚定分句/并列边界，
// 防止“不要配音太快”“不要配音版，换成另一条配音”等属性否定或替换旧版语境误判，且绝不扩大为全局禁生成或禁旧片合并。
const BARE_FORBID_TRACK_PREFIX =
  "(?:^|[，,。！？!?;；\\s])(?:不要|别|不用|不必|无需|无须|禁止|不可|不可以|不能|绝不|不准|不再|严禁|先不|暂不|不加)(?:再|额外)?(?:加(?:上|入)?|添加|带|放)?";
const BARE_TRACK_TAIL =
  "(?:(?:[和与及、]|或)(?:背景音乐|配乐|bgm|配音|旁白|字幕|字卡|原声|音效))?(?:了|吧|哈|呀|啊|哦|就行|即可)?(?=$|[，,。！？!?;；\\s])";
const BARE_EXCLUDE_TRACK_PATTERNS: ReadonlyArray<{
  track: GenerationExclusionTrack;
  re: RegExp;
  replaceInSameTurnRe: RegExp;
}> = [
  {
    track: "music",
    re: new RegExp(
      `${BARE_FORBID_TRACK_PREFIX}\\s*(?:(?:配音|旁白|字幕|字卡|原声)[和与及、])?(?:背景音乐|配乐|bgm)${BARE_TRACK_TAIL}`
      + `|\\b(?:no|without|skip)\\s+(?:background\\s+)?(?:music|bgm)\\b(?=$|[,.!?;\\s])`,
      "iu",
    ),
    replaceInSameTurnRe:
      /(?:换(?:成|一?[首条段版个]|另?一?[首条段版个])|改用|重配|重新(?:生成|配|做|选)|新(?:做|配|生成))[^，,。！？!?;；\n]{0,10}(?:背景音乐|配乐|音乐|bgm)/iu,
  },
  {
    track: "speech",
    re: new RegExp(
      `${BARE_FORBID_TRACK_PREFIX}\\s*(?:(?:背景音乐|配乐|bgm|字幕|字卡|原声)[和与及、])?(?:配音|旁白|口播配音|人声配音|tts)${BARE_TRACK_TAIL}`
      + `|\\b(?:no|without|skip)\\s+(?:voiceover|narration|speech|tts|dubbing)\\b(?=$|[,.!?;\\s])`,
      "iu",
    ),
    replaceInSameTurnRe:
      /(?:换(?:成|一?[条段版个]|另?一?[条段版个])|改用|重配|重新(?:生成|配|录|做)|新(?:做|配|录|生成))[^，,。！？!?;；\n]{0,10}(?:配音|旁白|人声|口播|tts)/iu,
  },
];
const FORBID_EXTRA_PAID_RE = new RegExp(`(?:${FORBID_PAID_SPEND_RE.source}|${FORBID_NEW_GENERATION_RE.source}|${EDIT_EXISTING_ONLY_RE.source})`, "iu");

// 明确授权检查/核对字幕/口播/对白/转写（必须同分句动词直指对白/字幕/口播核查目标，保留/烧录/仅提名词绝不放行）
const TRANSCRIPT_INSPECT_VERB_SRC =
  "(?:(?<![不别勿未没禁否])(?:可以|允许|准许|授权)(?:查看|看(?:一下|下|看)?|读取|读出|核对|核查|检查|排查|审一下|审稿|审片|对比|比较|对照|校对)|请?查看|请看(?:一下|下|看)?|看一下|看下|看看|读取|读出|核对|核查|检查|排查|审一下|审稿|审片|对比|比较|对照|校对|查一下|查下|查查|找一下|帮(?:我)?(?:看|查|核|对))";
const TRANSCRIPT_TARGET_SRC =
  "(?:(?:字幕|口播|对白|台词|旁白|配音(?:文案|文字|稿|内容|读音)?|人声|语音转写|转写(?:文本|内容|稿)?|听写|脚本文案)(?!\\s*的\\s*(?:短?视频|画面|帧|成片|原片|镜头|片段))|漏读|错读|多读|重读|重复读|读错|口误|念错|错字|错别字|数字(?:读错|对不对|是否一致|核对)?)";
const TRANSCRIPT_CLAUSE_VERB_FIRST_RE = new RegExp(
  `${TRANSCRIPT_INSPECT_VERB_SRC}(?!\\s*(?:保留|留着|烧录|加上|添加))[^。！？!?\\n，,；;]{0,14}${TRANSCRIPT_TARGET_SRC}`,
  "u",
);
const TRANSCRIPT_CLAUSE_TARGET_FIRST_RE =
  /(?:字幕|口播|对白|台词|旁白|转写|配音(?:文案|文字|稿|读音)?)[^。！？!?\n，,；;]{0,12}(?:核对|核查|检查|排查|校对|审一下|审稿|审片|对比|比较|对照|查一下|查下|查查|有没有(?:漏读|错读|多读|重读|重复|读错|口误|念错|错字|错别字)|是否(?:漏读|读错|一致|有错)|对不对|准不准|漏读|错读|多读|重读|读错|口误|念错|错字|错别字)/u;
const TRANSCRIPT_CLAUSE_EN_RE =
  /\b(?:check|inspect|verify|audit|review|compare|read|transcribe|spot|find)\b[^.!?\n,;]{0,28}\b(?:subtitles?|captions?|transcript|transcription|asr|speech|voiceover|narration|dialogue|spoken\s+words?|omissions?|repetitions?|numbers?|typos?)\b/iu;
const TRANSCRIPT_CLAUSE_PRESERVE_ONLY_RE =
  /(?:(?:保留|留着|烧录|加[上入]?|添加|同步显示|打[上出]?|别动|不要动|不用动|不动)[^。！？!?\n，,；;]{0,8}(?:字幕|台词|对白|配音|旁白)|(?:字幕|台词|对白|配音|旁白)(?:都|也|先|尽量)?(?:保留|留着|别动|不要动|不用动|不动|不变|直拷贝|保音))/u;

// 候选比对授权信号（定义在视觉/转写动词之后，复用同一批词表并通过 _CAND_ 占位避免重复正则）：
// 将“主片时码/前后对照”与“明确同意看备选画面或对白”分离，绝不把主片时码套到备选或对未授权备选扩权。
const CANDIDATE_EXPLICIT_NOUN_RE =
  /(?:(?:本片|同场景|同源|历史|已有|现有|这些|那些|这[两三四几][条段个份]|那[两三四几][条段个份])?(?:备选|候选|可选|替代)(?:素材|片段|镜头|原片|视频|空镜|条目)?|(?:刚才?|刚刚)(?:找到|查到|检索到|列出|引入|导入|复用)的(?:那|这)?(?:[两三四几多一2-4])?(?:[条段个份])?(?:素材|片段|镜头|原片|视频|空镜|备选|候选)?|作品库(?:里|中)?(?:的|找到的)?(?:那|这)?(?:[两三四几多一2-4])?(?:[条段个份])?(?:素材|片段|镜头|原片|视频|空镜|备选|候选)|(?:昨天|上次|之前)(?:那|这)?(?:[两三四几一2-4])?[条段个份](?:素材|片段|镜头|原片|视频|空镜|备选|候选)?|(?<!(?:刚|刚刚|刚才|新|本轮|本次)?上传(?:的)?)(?:这|那)(?:[两三四几2-4])[条段个份](?=口播|原片|镜头|片段|素材|视频|空镜)|\b(?:candidates?|alternatives?|backups?|library\s+(?:clips?|assets?|videos?)|those\s+(?:two|three|four|\d+|clips?|takes?|recordings?))\b)/giu;
const CANDIDATE_PLURAL_ANAPHORA_RE = /(?:它们|两者|这[两三四几][条段个份]|那[两三四几][条段个份]|每条|各个|各自|\bthem\b)/giu;
const CANDIDATE_PLAIN_TARGET_SRC =
  "(?:备选(?:素材|片段|镜头|原片|视频|口播|条目)?|候选(?:素材|片段|镜头|原片|视频|口播|条目)?|其他素材|其它素材|别的素材|作品库(?:素材|原片|视频)?|这两[条段个份](?:备选|候选|口播|原片|素材)?|那两[条段个份](?:备选|候选|口播|原片|素材)?|它们)";
const CANDIDATE_HARD_RESTRICTED_RE = new RegExp(
  `(?:${OUTBOUND_NEG_PREFIX}[^。！？!?\\n，,；;]{0,8}(?:看|读|查看|检查|核对|比对|对比|外发|上传|发送|发[给到]?|传[给到]?|交[给到]?|提供给)[^。！？!?\\n，,；;]{0,10}${CANDIDATE_PLAIN_TARGET_SRC}(?!\\s*(?:的)?\\s*(?:画面|帧|缩略图|对白|台词|字幕|口播|转写|旁白))`
  + `|${CANDIDATE_PLAIN_TARGET_SRC}(?!\\s*(?:的)?\\s*(?:画面|帧|缩略图|对白|台词|字幕|口播|转写|旁白))[^。！？!?\\n，,；;]{0,6}${OUTBOUND_NEG_PREFIX}(?:看|读|查看|检查|核对|比对|对比|外发|上传|发送|发(?:给|到|出去)?|传(?:给|到)?|交(?:给|到)?|提供给|暴露)`
  + `|(?:只|仅)(?:需|需要|要)?(?:看|读|查看|检查|核对)[^。！？!?\\n，,；;]{0,10}(?:主片|旧片|当前(?:视频|成片)|这一帧|那?一帧|_T_|_R_)(?!\\s*(?:的?[^。！？!?\\n，,；;]{0,6}(?:和|与|及|、)[^。！？!?\\n，,；;]{0,12}(?:备选|候选|它们|这两|那两|这几|那几)))`
  + `|\\b(?:do\\s+not|don'?t|never|skip|forbid)\\b[^.!?\\n,;]{0,16}\\b(?:inspect|view|watch|read|compare|send|upload|expose)\\b[^.!?\\n,;]{0,16}\\b(?:candidates?|alternatives?|backups?|library\\s+(?:clips?|assets?|videos?))\\b)`,
  "iu",
);
const CANDIDATE_VISUAL_MODEL_ALLOW_RE =
  /(?<![不别勿未没禁否])(?:可以|允许|准许|授权)(?:把|将|用)?[^。！？!?\n]{0,36}_CAND_[^。！？!?\n]{0,24}(?:画面|缩略图|帧|视频|镜头|片段)[^。！？!?\n]{0,24}(?:给|发给|传给|交给|提供给)(?:当前)?模型/u;
const CANDIDATE_VISUAL_CLAUSE_RE = new RegExp(
  `${ZH_VIEW_VERB}[^。！？!?\\n，,；;]{0,18}_CAND_[^。！？!?\\n，,；;]{0,14}(?:画面|缩略图|帧|角色|人物|造型|服装|衣着|口型|嘴型|表情|视频|镜头|片段|像不像|更像|哪条|哪个|是否一致)`
  + `|_CAND_[^。！？!?\\n，,；;]{0,12}(?:画面|缩略图|帧)[^。！？!?\\n，,；;]{0,12}(?<![不别勿未没禁否])(?:(?:可以|允许|准许|授权)(?:查看|看(?:一下|下|看)?|核对|核查|检查|对比|比对|对照|发给|传给|交给)|查看|核对|核查|检查|对比|比对|对照|发给模型|传给模型|交给模型)`
  + `|\\b(?:inspect|view|watch|check|compare|review|send|share|pass)\\b[^.!?\\n,;]{0,36}_CAND_[^.!?\\n,;]{0,28}\\b(?:frames?|visuals?|thumbnails?|clips?|videos?|shots?|appearances?|faces?|outfits?)\\b`,
  "iu",
);
const CANDIDATE_TRANSCRIPT_MODEL_ALLOW_RE =
  /(?<![不别勿未没禁否])(?:可以|允许|准许|授权)(?:把|将|用)?[^。！？!?\n]{0,36}_CAND_[^。！？!?\n]{0,28}(?:对白|台词|口播|字幕|转写|旁白)[^。！？!?\n]{0,24}(?:给|发给|传给|交给|提供给)(?:当前)?模型/u;
const CANDIDATE_TRANSCRIPT_CLAUSE_RE = new RegExp(
  `${TRANSCRIPT_INSPECT_VERB_SRC}(?!\\s*(?:保留|留着|烧录|加上|添加))[^。！？!?\\n，,；;]{0,18}_CAND_[^。！？!?\\n，,；;]{0,14}${TRANSCRIPT_TARGET_SRC}`
  + `|_CAND_[^。！？!?\\n，,；;]{0,12}(?:对白|台词|口播|字幕|转写|旁白)[^。！？!?\\n，,；;]{0,12}(?<![不别勿未没禁否])(?:(?:可以|允许|准许|授权)(?:查看|看|读取|核对|核查|检查|对比|比对|对照|校对|发给|传给|交给)|核对|核查|检查|对比|比对|对照|校对|发给模型|传给模型|交给模型)`
  + `|\\b(?:inspect|check|compare|review|read|transcribe|send|share|pass)\\b[^.!?\\n,;]{0,36}_CAND_[^.!?\\n,;]{0,28}\\b(?:dialogue|transcript|transcription|speech|spoken|subtitles?|captions?|lines?)\\b`,
  "iu",
);

function unitScaleMs(unit: string): number {
  const lower = unit.toLowerCase();
  if (lower === "ms" || lower === "毫秒") return 1;
  if (lower.startsWith("分")) return 60_000;
  return 1000;
}

function parseClockMs(a: string, b: string, c?: string, frac?: string): number {
  const sec = c !== undefined ? Number(a) * 3600 + Number(b) * 60 + Number(c) : Number(a) * 60 + Number(b);
  return sec * 1000 + (frac ? Math.round(Number(`0.${frac}`) * 1000) : 0);
}

function stripQuoted(text: string): string {
  return text.normalize("NFKC").replace(QUOTED_SPAN_RE, " ").replace(/\s+/g, " ").trim();
}

export function removeReportedClauses(text: string): string {
  const sentences = text.split(/(?<=[。！？!?;；\n])/u);
  const kept: string[] = [];
  for (const sentence of sentences) {
    if (!sentence.trim()) continue;
    if (REPORTED_OR_META_PREFIX_RE.test(sentence.trim())) continue;
    kept.push(sentence);
  }
  return kept.join(" ").replace(/\s+/g, " ").trim();
}

function mergeRanges(ranges: readonly TimeRangeMs[]): TimeRangeMs[] {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: TimeRangeMs[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged.at(-1)!;
    if (cur.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, cur.endMs);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function hasSubstantiveTitleCore(raw: string): boolean {
  const core = raw.replace(VERSION_FILE_EXT_END_RE, "").replace(VERSION_TITLE_STRIP_RE, "").trim();
  const hanCount = (core.match(/\p{Script=Han}/gu) ?? []).length;
  const asciiCount = (core.match(/[A-Za-z0-9]/gu) ?? []).length;
  return hanCount >= 2 || asciiCount >= 3 || (hanCount >= 1 && asciiCount >= 2);
}

function containsExplicitNonVVersion(text: string): boolean {
  EXPLICIT_VERSION_ZH_RE.lastIndex = 0;
  EXPLICIT_VERSION_EN_RE.lastIndex = 0;
  return EXPLICIT_VERSION_ZH_RE.test(text) || EXPLICIT_VERSION_EN_RE.test(text);
}

function collectVNumbers(text: string): number[] {
  const nums = new Set<number>();
  for (const match of text.matchAll(ANY_V_NUMBER_RE)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 999) nums.add(n);
  }
  return [...nums];
}

function buildVerifiedAssetMatchers(knownAssetTitles: readonly string[] | undefined): {
  evidencedVNums: Set<number>;
  matchers: Array<{ re: RegExp; hasExt: boolean; edgeV: boolean; vNums: number[]; len: number }>;
} {
  const evidencedVNums = new Set<number>();
  const matchers: Array<{ re: RegExp; hasExt: boolean; edgeV: boolean; vNums: number[]; len: number }> = [];
  const seen = new Set<string>();

  for (const rawTitle of knownAssetTitles ?? []) {
    const title = rawTitle.normalize("NFKC").trim();
    if (!title || title.length > 160 || !hasSubstantiveTitleCore(title)) continue;
    if (VERSION_LOCK_CLAUSE_RE.test(title) || containsExplicitNonVVersion(title)) continue;
    for (const n of collectVNumbers(title)) evidencedVNums.add(n);

    const hasExtTitle = VERSION_FILE_EXT_END_RE.test(title);
    const stem = hasExtTitle ? title.replace(VERSION_FILE_EXT_END_RE, "").trim() : "";
    const variants: Array<[string, boolean]> = stem && stem !== title
      ? [[title, true], [stem, false]]
      : [[title, hasExtTitle]];

    for (const [literal, hasExt] of variants) {
      if (literal.length < 4 || !hasSubstantiveTitleCore(literal)) continue;
      const vNums = collectVNumbers(literal);
      const key = literal.toLowerCase();
      if (vNums.length === 0 || seen.has(key)) continue;
      seen.add(key);
      const escaped = literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const re = new RegExp(
        `${/^[A-Za-z0-9]/u.test(literal) ? "(?<![A-Za-z0-9])" : ""}${escaped}${/[A-Za-z0-9]$/u.test(literal) ? "(?![A-Za-z0-9])" : ""}`,
        "giu",
      );
      matchers.push({
        re,
        hasExt,
        edgeV: /^v\d{1,3}(?![.\dA-Za-z_])|(?<![A-Za-z0-9._-])v\d{1,3}$/iu.test(literal),
        vNums,
        len: literal.length,
      });
    }
  }
  matchers.sort((a, b) => b.len - a.len);
  return { evidencedVNums, matchers };
}

function stripEvidencedNonRevisionVersionTags(
  active: string,
  options?: ExplicitVersionExtractionOptions,
): string {
  // 1) 带明确扩展名的紧凑普通文件名（严禁消掉第N版/version N 或通用媒体名）。
  const out = active.replace(COMPACT_FILE_TOKEN_RE, match =>
    !containsExplicitNonVVersion(match) && collectVNumbers(match).length > 0 && hasSubstantiveTitleCore(match)
      ? match.replace(ANY_V_NUMBER_RE, " ")
      : match,
  );

  // 2) 预编译当前作品/会话已核验素材名匹配器，按分句严格守住仅限句/真实多修订/边沿 V 号。
  const { evidencedVNums, matchers } = buildVerifiedAssetMatchers(options?.knownAssetTitles);
  const existingRevs = new Set((options?.existingRevisionNumbers ?? []).filter(n => Number.isInteger(n) && n >= 2));

  return out
    .split(/([。！？!?\n；;，,]+)/u)
    .map(part => {
      const trimmed = part.trim();
      if (!trimmed || /^[。！？!?\n；;，,]+$/u.test(trimmed)) return part;
      let clause = part;
      const lockedClause = VERSION_LOCK_CLAUSE_RE.test(trimmed);
      const strictLimitClause = /(?:只|仅|限|\bonly\b)/iu.test(trimmed);

      for (const m of matchers) {
        if (!m.hasExt && (strictLimitClause || m.vNums.some(n => existingRevs.has(n)) || (lockedClause && m.edgeV))) {
          continue;
        }
        m.re.lastIndex = 0;
        clause = clause.replace(m.re, hit => hit.replace(ANY_V_NUMBER_RE, " "));
      }

      if (!lockedClause) {
        clause = clause.replace(
          RETIME_DURATION_TITLE_V_RE,
          (match, lead: string, duration: string, sep: string, prefix: string, vNum: string, suffix: string, offset: number, full: string) => {
            const num = Number(vNum);
            if (existingRevs.has(num) && !evidencedVNums.has(num)) return match;
            if (
              NON_DURATION_BEFORE.test(lead)
              || /(?:第\s*\d|(?<![A-Za-z0-9._-])v\d|版本|版(?![权])|和|与|及|跟|或)/iu.test(`${lead.slice(1)}${prefix}`)
              || VERSION_DELIVERY_FORBIDDEN_RE.test(`${prefix}${suffix}`)
              || /^(?:重新|再次|再|直接|统一|全部|整个|完整)|[剪改修编压缩裁]$|v\d|第\s*\d|\d/iu.test(suffix)
              || !hasSubstantiveTitleCore(`${prefix}${suffix}`)
              || !RETIME_TARGET_TAIL_RE.test(full.slice(offset + match.length))
            ) {
              return match;
            }
            const verbTail = match.slice(lead.length + duration.length + sep.length + prefix.length + 1 + vNum.length + suffix.length);
            return `${lead}${duration}${sep}${prefix} ${suffix}${verbTail}`;
          },
        );
      }

      return clause;
    })
    .join("");
}

/** 仅当去引文、去转述后的文本含独立候选 vN 时才按需读取本会话素材标题与多修订号，普通无版本请求 0 次扫表。 */
export function loadConversationVersionEvidenceIfNeeded(
  db: Pick<AgentDatabase, "prepare">,
  scope: { ownerId: string; conversationId: string; workId?: string | null },
  texts: string | readonly string[],
): ExplicitVersionExtractionOptions | undefined {
  const list = typeof texts === "string" ? [texts] : texts;
  const hasCandidateV = list.some(text => {
    const active = removeReportedClauses(stripQuoted(text));
    EXPLICIT_VERSION_V_RE.lastIndex = 0;
    return Boolean(active) && EXPLICIT_VERSION_V_RE.test(active);
  });
  if (!hasCandidateV) return undefined;

  const workId = scope.workId ?? null;
  const titleRows = db.prepare(`
    SELECT a.title AS title, json_extract(r.content_json, '$.upload.fileName') AS file_name
    FROM artifacts a
    LEFT JOIN artifact_revisions r ON r.id = a.head_revision_id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND (? IS NULL OR a.work_id IS NULL OR a.work_id = ?)
  `).all(scope.ownerId, scope.conversationId, workId, workId) as Array<{ title: string | null; file_name: string | null }>;
  const knownAssetTitles = new Set<string>();
  for (const row of titleRows) {
    if (row.title?.trim()) knownAssetTitles.add(row.title.trim());
    if (row.file_name?.trim()) knownAssetTitles.add(row.file_name.trim());
  }
  const revRows = db.prepare(`
    SELECT DISTINCT r.revision_number AS revision_number
    FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND (? IS NULL OR a.work_id IS NULL OR a.work_id = ?) AND r.revision_number >= 2
  `).all(scope.ownerId, scope.conversationId, workId, workId) as Array<{ revision_number: number }>;
  return {
    knownAssetTitles: [...knownAssetTitles],
    existingRevisionNumbers: revRows.map(r => r.revision_number).filter(n => Number.isInteger(n) && n >= 2),
  };
}

/** 从去引文、去转述后的当前用户消息中提取显式指定的产物修订版本号（如 v2、第 2 版）。 */
export function extractExplicitVersionNumbers(
  text: string,
  options?: ExplicitVersionExtractionOptions,
): number[] {
  const active = removeReportedClauses(stripQuoted(text));
  if (!active) return [];
  EXPLICIT_VERSION_V_RE.lastIndex = 0;
  const sanitized = EXPLICIT_VERSION_V_RE.test(active)
    ? stripEvidencedNonRevisionVersionTags(active, options)
    : active;
  const versions = new Set<number>();
  for (const regex of [EXPLICIT_VERSION_V_RE, EXPLICIT_VERSION_ZH_RE, EXPLICIT_VERSION_EN_RE]) {
    regex.lastIndex = 0;
    for (const match of sanitized.matchAll(regex)) {
      const value = Number(match[1]);
      if (Number.isInteger(value) && value >= 1 && value <= 999) versions.add(value);
    }
  }
  return [...versions].sort((a, b) => a - b);
}

export function assessGenerationProhibitions(text: string): GenerationProhibitionAssessment {
  const active = removeReportedClauses(stripQuoted(text));
  if (!active) {
    return { forbidPaid: false, forbidNewGeneration: false, excludedTracks: [] };
  }
  const forbidPaid = FORBID_PAID_SPEND_RE.test(active);
  const forbidNewGeneration = FORBID_NEW_GENERATION_RE.test(active) || EDIT_EXISTING_ONLY_RE.test(active);
  const excludedTracks: GenerationExclusionTrack[] = [];
  for (const { track, re } of EXCLUDE_TRACK_PATTERNS) {
    if (re.test(active)) excludedTracks.push(track);
  }
  for (const { track, re, replaceInSameTurnRe } of BARE_EXCLUDE_TRACK_PATTERNS) {
    if (!excludedTracks.includes(track) && re.test(active) && !replaceInSameTurnRe.test(active)) {
      excludedTracks.push(track);
    }
  }
  return { forbidPaid, forbidNewGeneration, excludedTracks };
}

export function forbidsExtraPaidProduction(text: string): boolean {
  const assessment = assessGenerationProhibitions(text);
  return assessment.forbidPaid || assessment.forbidNewGeneration;
}

export function isWatchOnlyInstruction(text: string): boolean {
  const active = removeReportedClauses(stripQuoted(text));
  if (!active) return false;
  const withoutPreserved = active.replace(PRESERVED_TRACK_NEGATION_RE, " ").replace(/\s+/g, " ").trim();
  return withoutPreserved ? ZH_WATCH_ONLY_RE.test(withoutPreserved) : false;
}

/** 判定整条消息是否全部属于引文或他人转述（去除后无任何主动用户指令）。 */
export function isPurelyQuotedOrReportedText(text: string): boolean {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return false;
  return removeReportedClauses(stripQuoted(normalized)).length === 0;
}

// 仅匹配独立完整分句的纯渲染/剪辑/出片暂缓否定，绝不剥离含“只看/别改/别动”等混合否定。
const RENDER_DEFERRAL_ONLY_CLAUSE_RE =
  /^(?:(?:但|不过|且|目前)?(?:(?:先|暂|暂时)?(?:别|不要|不用|不必|无须|无需|勿|不)(?:再|去)?|暂(?:停|缓))(?:剪|剪辑|剪合|混剪|拼接|合成成片|合成视频|渲染|出片|导出成片|生成成片|做成片)(?:(?:[和与及、]|或)(?:剪|剪辑|渲染|出片|合成成片))?(?:了|吧)?|\b(?:but\s+)?(?:don'?t|do\s+not|no|skip|hold\s+off\s+on)\s+(?:editing|rendering|exporting)(?:\s+(?:yet|for\s+now|first))?)$/iu;

// 明确禁止配音/旁白/语音制作（含后置与英文）。
const FORBID_SPEECH_PRODUCTION_RE = new RegExp(
  `(?:${OUTBOUND_NEG_PREFIX}|暂不|先不|先别)\\s*(?:再|去|额外|另行?|重新|重)?(?:(?:做|生成|制作|合成|录制?|配|加|输出|准备)[^。！？!?\\n，,；;]{0,12}(?:配音|旁白|人声|语音|口播(?:音频|配音)?|解说(?:音频|配音)?|tts)|(?:配音|旁白|人声|语音)(?=$|[\\s，,。！？!?;；]))`
  + `|(?:配音|旁白|人声|语音)(?:都|也|先|暂)?\\s*(?:${OUTBOUND_NEG_PREFIX}|暂不|先不|先别)\\s*(?:再|去|重新|重)?(?:做|生成|制作|合成|录制?|配|改|动|换|重做|处理)`
  + `|\\b(?:no|don'?t|do\\s+not|without|skip|forbid|never)\\b[^.!?\\n,;]{0,20}\\b(?:voiceover|narration|speech|tts|dubbing)\\b`,
  "iu",
);

// 明确停止、取消或只给文字方案（绝不把配音描述里的“停顿”误判为停止）。
const STOP_OR_TEXT_ONLY_PROPOSAL_RE =
  /(?:(?:先)?(?:停(?:一下|下|止|掉|手)|暂停(?:制作|执行|任务|一下|下)?(?=$|[\s，,。！？!?;；])|取消(?:制作|执行|任务|吧)?|算了|先别做了|先不做(?:了)?|都先不做|别做了|不要做了|别做(?:了)?(?=$|[\s，,。！？!?;；])|停(?=$|[\s，,。！？!?;；])|停止(?:制作|执行|任务|生成)?|别继续|不要继续)|(?<!(?:不|不是|不要|别|非|并非))(?:(?:只|仅|先只)(?:(?:要|想|需|需要)?(?:给|发|看|出|写|保留))|(?:只|仅)(?:要|需|需要))(?:我|用户)?[^。！？!?\n，,；;]{0,8}(?:文字|文案|脚本|方案|大纲|建议|诊断|提纲)(?:吧|就行|即可)?(?=$|[\s，,。！？!?;；])|\b(?:stop|cancel|abort|never\s*mind|text\s+plan\s+only)\b)/iu;

// 疑问、犹豫、条件或含混试探语句：一律保守拦截，绝不越权放行提案。
const SPEECH_AMBIGUOUS_OR_CONDITIONAL_RE =
  /(?:[?？]|吗|(?<![这那怎什多])么(?=$|[\s，,。！？!?;；])|呢(?=$|[\s，,。！？!?;；])|要不要|需不需要|用不用|是不是要|能不能|可不可以|可以吗|行吗|好不好|如果|假如|要是|万一|或者|还是|先看看|可以考虑|或许|也许|大概|要不|试试看|顺便)/u;

// 极窄正向纯配音请求：锚定分句起首，动词与配音对象间仅允许受限数量/语种/音质修饰词，不跨任意文本，不误放配音文案/脚本或混合作业。
const SPEECH_MODIFIER_SRC =
  "(?:(?:一?[条段份个版]|完整|全部|整条|普通话|中文|英文|粤语|双语|女声|男声|清晰|自然|同步|新的?|单独|独立|纯|标准|正式|专业|的|\\s){0,8})";
const EXPLICIT_SPEECH_REQUEST_CLAUSE_RE = new RegExp(
  `^(?:(?:请|帮我|给我|麻烦|那就|就|然后|并|并且)?\\s*(?:先只|先|只|直接|来)?\\s*(?:做|生成|制作|合成|录制?|配)${SPEECH_MODIFIER_SRC}(?:(?:配音|旁白|人声|语音)(?!\\s*(?:文案|脚本|台词|稿件?|文字|大纲|方案|提示词))|(?:口播|解说)(?:音频|配音)|tts)|(?:please\\s+)?(?:only\\s+|just\\s+)?(?:generate|create|make|produce|record|synthesize)\\s+(?:a\\s+|an\\s+|one\\s+)?(?:(?:full|complete|clean|mandarin|chinese|english|standalone)\\s+){0,4}(?:voiceover|narration|speech|tts|dubbing)\\b(?!\\s+(?:script|copy|text|draft|plan|outline)))`,
  "iu",
);
const SPEECH_NON_RENDER_FORBID_RE =
  /(?:先|暂|暂时)?(?:别|不要|不用|不必|无须|无需|勿|不)(?:改|修|修复|修改|返修|动手|动刀|动|替换|重做)/u;

function stripRenderDeferralClauses(active: string): string {
  const kept = active
    .split(/[。！？!?\n；;，,]+/u)
    .map(c => c.trim())
    .filter(Boolean)
    .filter(clause => !RENDER_DEFERRAL_ONLY_CLAUSE_RE.test(clause));
  return kept.join("，");
}

/** 单条消息级的纯配音提案例外信号，供冻结事实与多消息聚合共用同一判定。 */
export function classifySpeechDeferralProposalForMessage(raw: string): ProposalExceptionSignal {
  const active = removeReportedClauses(stripQuoted(raw));
  if (!active) return "neutral";
  if (FORBID_SPEECH_PRODUCTION_RE.test(active)) return "block";
  const withoutRenderDeferral = stripRenderDeferralClauses(active);
  if (withoutRenderDeferral && isWatchOnlyInstruction(withoutRenderDeferral)) return "block";
  const withoutPreserved = withoutRenderDeferral.replace(PRESERVED_TRACK_NEGATION_RE, " ").replace(/\s+/g, " ").trim();
  if (withoutPreserved && SPEECH_NON_RENDER_FORBID_RE.test(withoutPreserved)) return "block";
  if (withoutRenderDeferral && ZH_CONFIRM_FIRST_RE.test(withoutRenderDeferral)) return "block";
  if (withoutRenderDeferral && STOP_OR_TEXT_ONLY_PROPOSAL_RE.test(withoutRenderDeferral)) return "block";

  if (SPEECH_AMBIGUOUS_OR_CONDITIONAL_RE.test(active)) return "neutral";
  const clauses = active.split(/[。！？!?\n；;，,]+/u).map(c => c.trim()).filter(Boolean);
  const requested = clauses.some(clause =>
    !RENDER_DEFERRAL_ONLY_CLAUSE_RE.test(clause)
    && !FORBID_SPEECH_PRODUCTION_RE.test(clause)
    && EXPLICIT_SPEECH_REQUEST_CLAUSE_RE.test(clause),
  );
  return requested ? "allow" : "neutral";
}

/**
 * 判定因“先不渲染/暂不剪辑”命中 watchOnly 时，是否仅对纯 speech 制作提案放行（仍严格保留用户确认门）：
 * - 任一已消费或后到未消费消息剥离独立整句的“先不渲染/暂不剪辑”分句后，仍含只看、先确认、禁止配音或停止/取消意图，则一律拒绝；
 * - 至少一条已消费消息经去引文与去转述后，非疑问/非条件/非含混，且存在明确纯配音制作请求；
 * - 未消费消息仅用于收紧（拦截后到停止/禁配音/只看），绝不用于放宽。
 */
export function allowsPureSpeechProposalDespiteRenderDeferral(
  turnUserTexts: readonly string[],
  newerUnconsumedTexts: readonly string[] = [],
): boolean {
  if (turnUserTexts.length === 0 && newerUnconsumedTexts.length === 0) return false;
  let hasAllowed = false;
  for (const raw of turnUserTexts) {
    const signal = classifySpeechDeferralProposalForMessage(raw);
    if (signal === "block") return false;
    if (signal === "allow") hasAllowed = true;
  }
  for (const raw of newerUnconsumedTexts) {
    if (classifySpeechDeferralProposalForMessage(raw) === "block") return false;
  }
  return hasAllowed;
}

// 仅后期剪辑/渲染/出片延后分句（如“后续剪辑等我说”），绝不放宽“等我说再生成/制作”。
const POST_EDIT_DEFERRAL_CLAUSE_RE =
  /^(?:(?:后续|后期|之后)?(?:的)?(?:剪辑|剪合|混剪|拼接|合成|渲染|出片)(?:都|也)?(?:先不做|暂不做|暂缓|等(?:我|用户)(?:看过|看完|确认|通知|回复|说)(?:之?后)?(?:再(?:做|剪|说))?)|等(?:我|用户)(?:看过|看完|确认|通知|回复|说)(?:之?后)?再(?:剪|剪辑|混剪|拼接|合成|渲染|出片))$/u;

// 具体旧镜（字母/序号区间或列举，或已有/旧原片镜头）“保留+不重做”整句/成对分句；绝不剥离无具体对象的裸“绝不重做”。
const CONCRETE_OLD_SHOT_SRC =
  "(?:(?:镜头?|分镜|原片|片段)?\\s*[A-Z](?:\\s*(?:到|至|[-–—~～]|[、,，/和与及])\\s*(?:镜头?|分镜|原片|片段)?\\s*[A-Z])*"
  + "|(?:第\\s*\\d+|镜\\s*\\d+)(?:\\s*(?:到|至|[-–—~～]|[、,，/和与及])\\s*(?:第|镜)?\\s*\\d+)*\\s*镜?"
  + "|(?:已有|原有|现有|之前|此前|旧)(?:的)?(?:原片|镜头|分镜|片段))";
const PRESERVE_CONCRETE_NO_REDO_RE = new RegExp(
  `^(?:(?:请|先|务必|都)?(?:保留|保持|留着|沿用)\\s*${CONCRETE_OLD_SHOT_SRC}(?:原片|镜头|分镜|片段)?|${CONCRETE_OLD_SHOT_SRC}(?:原片|镜头|分镜|片段)?(?:都|均)?(?:保留|保持|留着|沿用))(?:[，,]\\s*|\\s*)(?:(?:这[些几个条段]?|它们|旧镜|上述(?:原片|镜头)?)?(?:都|均|也)?(?:绝不|绝对不|不要|别|不用|不必|无须|无需|勿|不再|不)(?:再)?(?:重做|重新做|重拍|修改|改动|动))$`,
  "u",
);

// 仅锚定整分句起首的主动明确新拍授权（纯文生视频原片），杜绝在任意位置搜索“生成/新”或被前置否定绕过。
const OUTBOUND_NEG_PREFIX_RE = new RegExp(OUTBOUND_NEG_PREFIX, "u");
const EXPLICIT_PURE_TEXT_NEW_VIDEO_CLAUSE_RE =
  /^(?:(?:(?:我|本人)(?:明确)?授权|明确授权|授权)\s*(?:另(?:做|(?:外|行)?(?:制作|生成))|补充?(?:制作|生成)|(?:制作|生成)\s*(?:(?:以下|这)?\s*\d+\s*[条个镜段]|(?:此前)?未生成|新的?))|(?:(?:请|帮我|给我|现在|直接)\s*)?(?:另做|另(?:外|行)?(?:制作|生成)|补充?(?:制作|生成)|新(?:制作|生成))|(?:请|帮我|给我|现在|直接)\s*(?:制作|生成)\s*(?:(?:以下|这)?\s*\d+\s*[条个镜段]|(?:此前)?未生成|新的?))[^，,。！？!?;；\n:：]{0,20}(?:纯文生(?:视频)?(?:原片|镜头)|文生视频(?:原片|镜头))[:：]?$/u;

// 仅限明确文字/提示词层面的拼接/合并整分句（^...$ 锚定且宾语全为文字/提示词项），
// 绝不放行原片/视频/画面/镜头/成片、混合文字+原片、模糊代词（它们/这些/上面）或后续合并视频/剪辑动作。
const PROMPT_TEXT_ATOM_SRC =
  "(?:(?:各镜|每镜|各|每|这|那|上述|以下)?(?:[一二三四五六七八九十\\d]+)?(?:条|句|段|份|组)?(?:的)?\\s*"
  + "(?:(?:英文|中文|中英文|完整|公共|统一|通用|固定|基础|主|子|分镜|镜头|新)(?:的)?\\s*){0,2}"
  + "(?:英文|提示词|prompt|文本|文字|文案|句子|词(?:语)?|描述|风格(?:词|描述|前缀|后缀|要求|约束|设定)?|前缀|后缀|词条|指令))";
const PROMPT_TEXT_LIST_SRC = `${PROMPT_TEXT_ATOM_SRC}(?:\\s*(?:和|与|及|跟|、)\\s*${PROMPT_TEXT_ATOM_SRC})*`;
const PROMPT_TEXT_DEST_SRC =
  "(?:(?:完整|最终|统一)?(?:英文|中文)?(?:提示词|prompt|文本|文案|描述))";
const PURE_TEXT_PROMPT_COMBINE_CLAUSE_RE = new RegExp(
  `^(?:(?:你|系统)?\\s*(?:只要|只需(?:要)?|仅需(?:要)?|只用|只|仅|请|直接|然后|并|并且)\\s*)*`
  + `(?:(?:把|将)\\s*${PROMPT_TEXT_LIST_SRC}\\s*(?:直接|一起)?`
  + `(?:(?:拼(?:到一起|在一起|起来|接(?:到一起|在一起|起来)?|上)|合并(?:到一起|在一起|起来)?)`
  + `(?:\\s*(?:给|到|用于|作为)\\s*(?:每(?:一)?(?:条|个)?镜(?:头)?|各镜(?:头)?|对应镜头|${PROMPT_TEXT_DEST_SRC}))?`
  + `|(?:拼|合并)成\\s*${PROMPT_TEXT_DEST_SRC})`
  + `|(?:拼接|合并)\\s*${PROMPT_TEXT_LIST_SRC}(?:\\s*(?:给|到|用于|作为)\\s*(?:每(?:一)?(?:条|个)?镜(?:头)?|各镜(?:头)?|对应镜头|${PROMPT_TEXT_DEST_SRC}))?)`
  + `(?:就行|即可|就好|吧)?$`,
  "iu",
);

// 复用既有否定前缀，拦截否定/拒绝授权或下单、改期搁置、重做/重新生成旧镜以及混合剪辑/自动出片分句。
const VIDEO_EDIT_TARGET_SRC = "(?:成片|视频|原片|镜头|画面|片段|正片|长片)";
const VIDEO_PROPOSAL_VETO_CLAUSE_RE = new RegExp(
  `(?:(?:没(?:有)?|未|不|绝不|拒绝|禁止|取消|撤回)授权`
  + `|(?:${OUTBOUND_NEG_PREFIX}|没(?:有)?|暂不|先不|先别|不)\\s*(?:再|去|继续|现在|立刻|马上)?(?:制作|生成|拍(?:摄)?|下单|做了?)`
  + `|(?:过会儿|待会儿?|一会儿?|回头|稍后|晚点|改天)再(?:说|做|拍|生成)`
  + `|重新(?:生成|制作|做|拍(?:摄)?|剪(?:辑)?)|重(?:做|拍|剪|生成)|返修`
  + `|剪(?!影|纸|刀)(?:成|辑|合|出|掉|去|接|到一起|在一起|起来|[^，,。！？!?\\n]{0,8}${VIDEO_EDIT_TARGET_SRC})`
  + `|混剪|拼(?!音|写|图)(?:接|成|到一起|在一起|起来|[^，,。！？!?\\n]{0,8}${VIDEO_EDIT_TARGET_SRC})`
  + `|合成(?:成片|视频)|合并(?:成|起来|到一起|在一起|[^，,。！？!?\\n]{0,8}${VIDEO_EDIT_TARGET_SRC})|导出|渲染|出片`
  + `|(?:把|将)[^，,。！？!?\\n]{0,16}(?:剪|拼|合成|合并|替|换|改|修|删|返修|重做|重新))`,
  "iu",
);

/**
 * 局部精准例外（仅用于 Pi 提案准备门的纯文生新原片独立 draft 提案）：
 * - 不改变全局 isWatchOnlyInstruction、付费/确认/续剪保护；
 * - 存在任何后到未消费用户消息时保守拒绝本例外；
 * - 仅当同一条已消费主动消息明确保留具体旧镜且不重做（可干净剥离）并整分句锚定主动明确授权另拍纯文生新原片，
 *   且复用既有只看/先确认/停止/禁付费/含混检查与否定重做混剪拦截全部通过时，才放行独立 draft 提案准备。
 */
export function allowsPureTextNewVideoProposalDespitePreservedShotNoRedo(
  turnUserTexts: readonly string[],
  newerUnconsumedTexts: readonly string[] = [],
): boolean {
  if (turnUserTexts.length === 0 || newerUnconsumedTexts.length > 0) return false;

  let matchedSameMessage = false;
  for (const raw of turnUserTexts) {
    const active = removeReportedClauses(stripQuoted(raw));
    if (!active) continue;
    if (
      STOP_OR_TEXT_ONLY_PROPOSAL_RE.test(active)
      || FORBID_EXTRA_PAID_RE.test(active)
      || SPEECH_AMBIGUOUS_OR_CONDITIONAL_RE.test(active)
    ) {
      return false;
    }

    let hasPreservedOldShotNoRedo = false;
    const keptClauses: string[] = [];
    const sentences = active.split(/[。！？!?\n；;]+/u).map(s => s.trim()).filter(Boolean);
    for (const sentence of sentences) {
      const clauses = sentence.split(/[，,]+/u).map(c => c.trim()).filter(Boolean);
      for (let i = 0; i < clauses.length; i += 1) {
        const clause = clauses[i]!;
        if (PRESERVE_CONCRETE_NO_REDO_RE.test(clause)) {
          hasPreservedOldShotNoRedo = true;
          continue;
        }
        const nextClause = clauses[i + 1];
        if (nextClause && PRESERVE_CONCRETE_NO_REDO_RE.test(`${clause}，${nextClause}`)) {
          hasPreservedOldShotNoRedo = true;
          i += 1;
          continue;
        }
        if (RENDER_DEFERRAL_ONLY_CLAUSE_RE.test(clause) || POST_EDIT_DEFERRAL_CLAUSE_RE.test(clause)) {
          continue;
        }
        keptClauses.push(clause);
      }
    }

    const remainder = keptClauses.join("，");
    if (remainder) {
      const withoutPreserved = remainder.replace(PRESERVED_TRACK_NEGATION_RE, " ").replace(/\s+/g, " ").trim();
      if (
        isWatchOnlyInstruction(remainder)
        || (withoutPreserved && SPEECH_NON_RENDER_FORBID_RE.test(withoutPreserved))
        || ZH_CONFIRM_FIRST_RE.test(remainder)
        || STOP_OR_TEXT_ONLY_PROPOSAL_RE.test(remainder)
        || keptClauses.some(clause =>
          !PURE_TEXT_PROMPT_COMBINE_CLAUSE_RE.test(clause) && VIDEO_PROPOSAL_VETO_CLAUSE_RE.test(clause),
        )
      ) {
        return false;
      }
    }

    if (
      hasPreservedOldShotNoRedo
      && keptClauses.some(clause =>
        !OUTBOUND_NEG_PREFIX_RE.test(clause) && EXPLICIT_PURE_TEXT_NEW_VIDEO_CLAUSE_RE.test(clause),
      )
    ) {
      matchedSameMessage = true;
    }
  }
  return matchedSameMessage;
}

function isNonOutboundTextPlanClause(clause: string): boolean {
  if (REPORTED_OR_META_PREFIX_RE.test(clause)) return false;
  if (NON_OUTBOUND_TEXT_PLAN_FORBIDDEN_RE.test(clause)) return false;
  return NON_OUTBOUND_TEXT_PLAN_CLAUSE_RE.test(clause);
}

function hasGlobalOutboundRestriction(normalized: string, stripped: string): boolean {
  const check = (source: string, re: RegExp): boolean => {
    const sentences = source.split(/(?<=[。！？!?;；\n])/u).map(s => s.trim()).filter(Boolean);
    return sentences.some(sentence => {
      const sentenceReported = REPORTED_OR_META_PREFIX_RE.test(sentence);
      const clauses = sentence.split(/[。！？!?\n，,；;]+/u).map(c => c.trim()).filter(Boolean);
      return clauses.some(clause => {
        if (SUBTITLE_ONLY_OUTBOUND_NEG_CLAUSE_RE.test(clause) || VIDEO_ONLY_OUTBOUND_NEG_CLAUSE_RE.test(clause)) {
          return false;
        }
        if (!sentenceReported && isNonOutboundTextPlanClause(clause)) {
          return false;
        }
        return re.test(clause);
      });
    });
  };
  return check(normalized, GLOBAL_OUTBOUND_HARD_RE) || check(stripped, GLOBAL_MEDIA_RESTRICTED_RE);
}

// 将显式时间区间与时刻折叠为短占位符，避免时间戳字数挤爆同分句授权或禁读的距离窗口。
function collapseExplicitTimeTokens(text: string): string {
  return text
    .replace(TIMECODE_RANGE_RE, " _R_ ")
    .replace(MIN_SEC_RANGE_RE, " _R_ ")
    .replace(NUMERIC_RANGE_RE, " _R_ ")
    .replace(TIMECODE_MATCH, " _T_ ")
    .replace(MIN_SEC_MATCH, " _T_ ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 仅在本轮未禁外发、未禁读字幕/转写且同分句明确授权核对口播/字幕/对白/漏读/数字时，才允许审片工具执行按需 ASR 并输出转写比对细节。 */
export function isTranscriptInspectionAuthorized(text: string): { allowed: boolean; reason: string } {
  const normalized = text.normalize("NFKC");
  const stripped = stripQuoted(normalized);
  if (!stripped) {
    return { allowed: false, reason: "本轮缺少明确授权读取字幕或语音转写的用户指令。" };
  }
  const collapsedNormalized = collapseExplicitTimeTokens(normalized);
  const collapsedStripped = collapseExplicitTimeTokens(stripped);
  if (hasGlobalOutboundRestriction(collapsedNormalized, collapsedStripped)) {
    return { allowed: false, reason: "本轮存在禁止外发或仅本地约束，不向模型暴露字幕或语音转写内容。" };
  }
  if (SUBTITLE_MEDIA_RESTRICTED_RE.test(collapsedStripped)) {
    return { allowed: false, reason: "本轮明确限制读取或外发字幕与对白文本，不暴露转写内容。" };
  }
  const active = removeReportedClauses(stripped);
  if (!active) {
    return { allowed: false, reason: "本轮仅为转述或引文，未授权读取语音转写或字幕。" };
  }
  const collapsedActive = collapseExplicitTimeTokens(active);
  const sentences = collapsedActive.split(/[。！？!?\n；;]+/u).map(s => s.trim()).filter(Boolean);
  const authorized = sentences.some(sentence => {
    if (MODEL_MEDIA_ALLOW_TRANSCRIPT_RE.test(sentence)) return true;
    const clauses = sentence.split(/[，,]+/u).map(c => c.trim()).filter(Boolean);
    return clauses.some(clause => {
      if (TRANSCRIPT_CLAUSE_PRESERVE_ONLY_RE.test(clause)) return false;
      return TRANSCRIPT_CLAUSE_VERB_FIRST_RE.test(clause)
        || TRANSCRIPT_CLAUSE_TARGET_FIRST_RE.test(clause)
        || TRANSCRIPT_CLAUSE_EN_RE.test(clause);
    });
  });
  if (authorized) {
    return { allowed: true, reason: "本轮明确授权核对字幕、口播或语音对白文本。" };
  }
  return { allowed: false, reason: "本轮未明确要求核对字幕、口播或语音文本，不向模型暴露未许可转写。" };
}

/**
 * 单独评估本轮用户消息是否明确允许比对/核验跨会话引入的备选候选画面或对白。
 * 与主片的时码范围（如 33–37s）及前后对照相互独立：
 * - 任一全局禁外发、仅本地或定向禁看备选约束都会 fail-closed 拦截；
 * - 未明确指向备选/候选对象的看画或识音指令（如仅看主片 33–37s）绝不扩权到备选；
 * - 备选画面与备选对白分别校验，遵循各自的定向禁用与保留-only 边界。
 */
export function assessCandidateReviewIntent(text: string): CandidateReviewIntentAssessment {
  const normalized = text.normalize("NFKC");
  const stripped = stripQuoted(normalized);
  if (!stripped) {
    return { restricted: false, visualAllowed: false, transcriptAllowed: false };
  }
  const collapsedNormalized = collapseExplicitTimeTokens(normalized);
  const collapsedStripped = collapseExplicitTimeTokens(stripped);
  const globalRestricted = hasGlobalOutboundRestriction(collapsedNormalized, collapsedStripped);
  const candidateHardRestricted = CANDIDATE_HARD_RESTRICTED_RE.test(collapsedStripped);
  if (globalRestricted || candidateHardRestricted) {
    return { restricted: true, visualAllowed: false, transcriptAllowed: false };
  }
  const active = removeReportedClauses(stripped);
  if (!active) {
    return { restricted: false, visualAllowed: false, transcriptAllowed: false };
  }
  const collapsedActive = collapseExplicitTimeTokens(active);
  const videoRestricted = VIDEO_MEDIA_RESTRICTED_RE.test(collapsedStripped);
  const subtitleRestricted = SUBTITLE_MEDIA_RESTRICTED_RE.test(collapsedStripped);
  const transcriptBaseAllowed = !subtitleRestricted && isTranscriptInspectionAuthorized(text).allowed;

  const sentences = collapsedActive.split(/[。！？!?\n；;]+/u).map(s => s.trim()).filter(Boolean);
  let visualAllowed = false;
  let transcriptAllowed = false;
  let seenCandidateBeforeSentence = false;

  for (const sentence of sentences) {
    CANDIDATE_EXPLICIT_NOUN_RE.lastIndex = 0;
    const sentenceHasExplicitNoun = CANDIDATE_EXPLICIT_NOUN_RE.test(sentence);
    const allowPlural = seenCandidateBeforeSentence || sentenceHasExplicitNoun;

    // 按出现顺序将受控候选指代归一为 _CAND_：显式候选名词恒归一；复数指代（它们等）仅在已出现候选后生效；单数“它”仅限同句后续分句。
    let seenInSentence = false;
    const normalizedClauses = sentence
      .split(/[，,]+/u)
      .map(c => c.trim())
      .filter(Boolean)
      .map(clause => {
        CANDIDATE_EXPLICIT_NOUN_RE.lastIndex = 0;
        const hadExplicit = CANDIDATE_EXPLICIT_NOUN_RE.test(clause);
        let out = clause.replace(CANDIDATE_EXPLICIT_NOUN_RE, " _CAND_ ");
        if (allowPlural) out = out.replace(CANDIDATE_PLURAL_ANAPHORA_RE, " _CAND_ ");
        if (seenInSentence) out = out.replace(/它/gu, " _CAND_ ");
        if (hadExplicit) seenInSentence = true;
        return out.replace(/\s+/g, " ").trim();
      });
    const normalizedSentence = normalizedClauses.join("，");

    if (!videoRestricted && !visualAllowed) {
      visualAllowed = CANDIDATE_VISUAL_MODEL_ALLOW_RE.test(normalizedSentence)
        || normalizedClauses.some(clause => CANDIDATE_VISUAL_CLAUSE_RE.test(clause));
    }
    if (transcriptBaseAllowed && !transcriptAllowed) {
      transcriptAllowed = CANDIDATE_TRANSCRIPT_MODEL_ALLOW_RE.test(normalizedSentence)
        || normalizedClauses.some(clause =>
          !TRANSCRIPT_CLAUSE_PRESERVE_ONLY_RE.test(clause) && CANDIDATE_TRANSCRIPT_CLAUSE_RE.test(clause),
        );
    }

    if (sentenceHasExplicitNoun) seenCandidateBeforeSentence = true;
  }

  return { restricted: false, visualAllowed, transcriptAllowed };
}

function hasStandaloneUnambiguousViewClause(cleaned: string, format: "video" | "subtitles"): boolean {
  return extractValidRequestClauses(cleaned).some(clause => {
    if (AMBIGUOUS_TIME_EXPR.test(clause)) return false;
    if (/(?:只|仅)(?:看|读|查|允许|准许)/u.test(clause)) return false;
    if (format === "subtitles") {
      return /(?:(?<![不别勿未没禁否])(?:可以|允许|准许|授权)(?:查看|看(?:一下|下|看)?|读取|读出)|请?查看|请看(?:一下|下|看)?|读取|读出|看一下|看下|看看|核对|核查|检查|读一下|校对|帮(?:我)?看)[^。！？!?\n，,；;]{0,18}字幕/u.test(clause)
        || MODEL_MEDIA_ALLOW_TRANSCRIPT_RE.test(clause)
        || /\b(?:read|check|inspect|review|verify)\b[^.!?\n,;]{0,20}\b(?:subtitles?|captions?)\b/iu.test(clause);
    }
    return MODEL_MEDIA_ALLOW_VIDEO_RE.test(clause)
      || ZH_VIEW_VIDEO_RE.test(clause)
      || EN_VIEW_VIDEO_RE.test(clause);
  });
}

function stripNonViewRetainDurations(text: string): string {
  return text
    .split(/([。！？!?\n；;，,]+)/u)
    .map(part => {
      const trimmed = part.trim();
      if (!trimmed || /^[。！？!?\n；;，,]+$/u.test(trimmed)) return part;
      if (PAREN_VIEW_CLAUSE_RE.test(trimmed)) return part;
      return part.replace(RETAIN_DURATION_CLAUSE_RE, (_match, prefix: string) => `${prefix} `);
    })
    .join("");
}

function stripNonViewParenDurations(text: string): string {
  return text
    .split(/([。！？!?\n；;，,]+)/u)
    .map(part => {
      const trimmed = part.trim();
      if (!trimmed || /^[。！？!?\n；;，,]+$/u.test(trimmed)) return part;
      if (PAREN_VIEW_CLAUSE_RE.test(trimmed)) return part;
      return part
        .replace(AUDIO_PAREN_DURATION_RE, (match, subject: string, offset: number, full: string) => {
          const after = full.slice(offset + match.length, offset + match.length + 12);
          if (PAREN_POINT_AFTER_RE.test(after)) return match;
          return subject;
        })
        .replace(EXPLICIT_PAREN_DURATION_META_RE, (match, offset: number, full: string) => {
          const after = full.slice(offset + match.length, offset + match.length + 12);
          if (PAREN_POINT_AFTER_RE.test(after)) return match;
          return " ";
        });
    })
    .join("");
}

function stripNonViewEditDurations(cleaned: string, format: "video" | "subtitles"): string {
  if (!hasStandaloneUnambiguousViewClause(cleaned, format)) return cleaned;
  return cleaned
    .split(/([。！？!?\n；;，,]+)/u)
    .map(part => {
      const trimmed = part.trim();
      if (!trimmed || /^[。！？!?\n；;，,]+$/u.test(trimmed)) return part;
      if (EDIT_PLACEMENT_FORBIDDEN_RE.test(trimmed)) return part;
      return part
        .replace(
          EDIT_RETIME_SOURCE_DURATION_RE,
          (match, lead: string, desc: string, verb: string, offset: number, full: string) => {
            if (NON_DURATION_BEFORE.test(lead) || WORK_DESC_FORBIDDEN_RE.test(lead.slice(1)) || WORK_DESC_FORBIDDEN_RE.test(desc)) {
              return match;
            }
            const afterVerb = full.slice(offset + match.length);
            if (!desc.trim() && !EDIT_RETIME_TARGET_FOLLOWS_RE.test(afterVerb)) return match;
            return `${lead} ${desc}${verb}`;
          },
        )
        .replace(EDIT_RETIME_TARGET_DURATION_RE, "$1 ")
        .replace(EDIT_PLACEMENT_RELATIVE_TIME_RE, "$1 ");
    })
    .join("");
}

/**
 * 评估本轮用户消息对视频帧/字幕读取的授权、精确时刻或时间区间、对照上下文、版本号及只看/先确认/返修边界。
 * - 先剥离引文与他人转述，防止引文/转述误触发查看或修改；
 * - 支持显式数值/时间码区间（如 12 秒到 18 秒、00:01-00:02）作为受控范围；
 * - 仍对模糊相对窗、中文序数时刻、帧号、反转/畸形区间保持 fail-closed 拦截。
 */
export function assessMediaReadIntent(
  text: string,
  format: "video" | "subtitles",
  versionOptions?: ExplicitVersionExtractionOptions,
): MediaReadIntentAssessment {
  const normalized = text.normalize("NFKC");
  const stripped = stripQuoted(normalized);
  const collapsedNormalized = collapseExplicitTimeTokens(normalized);
  const collapsedStripped = collapseExplicitTimeTokens(stripped);
  const globalOutboundRestricted = hasGlobalOutboundRestriction(collapsedNormalized, collapsedStripped);
  const restricted = globalOutboundRestricted
    || (format === "video" ? VIDEO_MEDIA_RESTRICTED_RE.test(collapsedStripped) : SUBTITLE_MEDIA_RESTRICTED_RE.test(collapsedStripped));

  const active = removeReportedClauses(stripped);
  const mentionedVersions = extractExplicitVersionNumbers(text, versionOptions);
  const watchOnly = active ? isWatchOnlyInstruction(active) : false;
  const confirmFirst = active ? ZH_CONFIRM_FIRST_RE.test(active) : false;
  const forbidsExtraPaid = active ? FORBID_EXTRA_PAID_RE.test(active) : false;

  if (!active) {
    return {
      restricted,
      globalOutboundRestricted,
      requested: false,
      allowedTimesMs: [],
      allowedRangesMs: [],
      allowComparisonContext: false,
      mentionedVersions,
      watchOnly,
      confirmFirst,
      explicitRevision: false,
      forbidsExtraPaid,
      ambiguousTime: false,
    };
  }

  let cleaned = active
    .replace(UNAMBIGUOUS_ASPECT_RATIO, " ")
    .replace(TWO_DIGIT_ASPECT_RATIO, (match, offset: number, full: string) => {
      const before = full.slice(Math.max(0, offset - 16), offset);
      const after = full.slice(offset + match.length, offset + match.length + 16);
      if (TIME_AFTER_CONTEXT.test(after)) return match;
      if (RATIO_BEFORE_CONTEXT.test(before) || RATIO_AFTER_CONTEXT.test(after)) return " ";
      if (TIME_BEFORE_CONTEXT.test(before)) return match;
      return " ";
    })
    .replace(EXPLICIT_DURATION_LABEL, " ")
    .replace(TARGET_DURATION_CLAUSE_RE, (_match, prefix: string) => `${prefix} `)
    .replace(DISPOSAL_TARGET_DURATION_RE, (match, lead: string, tail: string, desc: string) => {
      if (WORK_DESC_FORBIDDEN_RE.test(desc)) return match;
      return `${lead}${tail}`;
    })
    .replace(BASELINE_VERSION_DURATION_RE, (match, lead: string, tail: string, desc: string) => {
      if (WORK_DESC_FORBIDDEN_RE.test(desc)) return match;
      return `${lead}${tail}`;
    })
    .replace(MEDIA_DURATION_PREFIX, (match, mediaNoun: string, offset: number, full: string) => {
      const before = full.slice(Math.max(0, offset - 12), offset);
      if (NON_DURATION_BEFORE.test(before)) return match;
      return ` ${mediaNoun}`;
    });
  cleaned = stripNonViewParenDurations(cleaned);
  cleaned = stripNonViewRetainDurations(cleaned);

  // 1) 先提取明确的时间码/数值区间，并将合法区间替换为 __RANGE__；倒序或空跨度区间记为歧义。
  const rawRanges: TimeRangeMs[] = [];
  let invalidRange = false;

  cleaned = cleaned.replace(
    TIMECODE_RANGE_RE,
    (_m, a1: string, b1: string, c1: string | undefined, f1: string | undefined, a2: string, b2: string, c2: string | undefined, f2: string | undefined) => {
      const startMs = parseClockMs(a1, b1, c1, f1);
      const endMs = parseClockMs(a2, b2, c2, f2);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) {
        invalidRange = true;
        return " __BAD_RANGE__ ";
      }
      rawRanges.push({ startMs, endMs });
      return " __RANGE__ ";
    },
  );
  cleaned = cleaned.replace(
    MIN_SEC_RANGE_RE,
    (_m, m1: string, s1: string, m2: string, s2: string) => {
      const startMs = Math.round((Number(m1) * 60 + Number(s1)) * 1000);
      const endMs = Math.round((Number(m2) * 60 + Number(s2)) * 1000);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) {
        invalidRange = true;
        return " __BAD_RANGE__ ";
      }
      rawRanges.push({ startMs, endMs });
      return " __RANGE__ ";
    },
  );
  cleaned = cleaned.replace(
    NUMERIC_RANGE_RE,
    (_m, v1: string, u1: string | undefined, v2: string, u2: string) => {
      const rightScale = unitScaleMs(u2);
      const leftScale = u1 ? unitScaleMs(u1) : rightScale;
      const startMs = Math.round(Number(v1) * leftScale);
      const endMs = Math.round(Number(v2) * rightScale);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) {
        invalidRange = true;
        return " __BAD_RANGE__ ";
      }
      rawRanges.push({ startMs, endMs });
      return " __RANGE__ ";
    },
  );

  // 1b) 仅在已存在独立无歧义查看授权分句时，对非查看改片/成片编排分句（如“把带入的90秒导览改成约1分钟”“前4秒用新开场”）做时长消歧；
  //     含“只看/先看/只允许读/看看”等限定或查看词的分句绝不剥离，继续由时码提取或 AMBIGUOUS_TIME_EXPR 保守拦截。
  cleaned = stripNonViewEditDurations(cleaned, format);

  // 2) 检查剩余文本中是否存在无法精确界定的模糊/畸形时间表达。
  const ambiguousRemaining = AMBIGUOUS_TIME_EXPR.test(cleaned);
  const times = new Set<number>();
  const addList = (list: string, scaleMs: number): void => {
    for (const part of list.matchAll(/\d+(?:\.\d+)?/gu)) {
      times.add(Math.round(Number(part[0]) * scaleMs));
    }
  };
  if (!ambiguousRemaining && !invalidRange) {
    cleaned = cleaned.replace(TIMECODE_MATCH, (_m, a: string, b: string, c?: string, frac?: string) => {
      times.add(parseClockMs(a, b, c, frac));
      return " __TIME__ ";
    });
  }
  const hasStrayColon = /(?<!\d)\d{1,2}\s*[:：]\s*\d{1,2}(?!\d)/u.test(cleaned);
  let ambiguousList = false;
  if (!ambiguousRemaining && !invalidRange && !hasStrayColon) {
    cleaned = cleaned
      .replace(MIN_SEC_MATCH, (_m, m: string, s: string) => {
        times.add(Math.round((Number(m) * 60 + Number(s)) * 1000));
        return " __TIME__ ";
      })
      .replace(MIN_LIST_MATCH, (match, ordList?: string, bareList?: string, offset?: number, full?: string) => {
        if (!ordList && bareList && offset !== undefined && full && INDEX_LABEL_BEFORE.test(full.slice(Math.max(0, offset - 8), offset))) {
          ambiguousList = true;
          return match;
        }
        addList((ordList ?? bareList)!, 60_000);
        return " __TIME__ ";
      })
      .replace(SEC_LIST_MATCH, (match, ordList: string | undefined, bareList: string | undefined, unit: string, offset: number, full: string) => {
        const scale = /^(?:ms|毫秒)$/iu.test(unit) ? 1 : 1000;
        if (!ordList && bareList && offset !== undefined && full && INDEX_LABEL_BEFORE.test(full.slice(Math.max(0, offset - 8), offset))) {
          ambiguousList = true;
          return match;
        }
        addList((ordList ?? bareList)!, scale);
        return " __TIME__ ";
      });
  }

  const hasTrailingBareList = TRAILING_BARE_TIME_LIST.test(cleaned);
  const ambiguousTime = invalidRange || ambiguousRemaining || hasStrayColon || hasTrailingBareList || ambiguousList;
  const allowedRangesMs = ambiguousTime ? [] : mergeRanges(rawRanges);
  const allowedTimesMs = ambiguousTime ? [] : [...times];

  const validRequestClauses = extractValidRequestClauses(cleaned);
  const explicitTimeClause = (allowedTimesMs.length > 0 || allowedRangesMs.length > 0)
    ? validRequestClauses.map(c => c.match(ZH_VIEW_TIME_CLAUSE_RE)?.[0]).find(Boolean)
    : undefined;
  const explicitTimeRequestsVideo = Boolean(
    explicitTimeClause && (
      new RegExp(VISUAL_SUBJECT_SRC, "u").test(explicitTimeClause)
      || !/(?:字幕|文案|脚本|台词|配音|音频|旁白|文字)/u.test(explicitTimeClause)
    ),
  );
  const requested = format === "subtitles"
    ? validRequestClauses.some(clause =>
        /(?:(?<![不别勿未没禁否])(?:可以|允许|准许|授权)(?:查看|看(?:一下|下|看)?|读取|读出)|请?查看|请看(?:一下|下|看)?|读取|读出|看一下|看下|看看|核对|核查|检查|读一下|校对|帮(?:我)?看|(?:只|仅)(?:看|读))[^。！？!?\n，,；;]{0,18}字幕/u.test(clause)
        || MODEL_MEDIA_ALLOW_TRANSCRIPT_RE.test(clause)
        || /\b(?:read|check|inspect|review|verify)\b[^.!?\n,;]{0,20}\b(?:subtitles?|captions?)\b/iu.test(clause),
      )
    : /^(?:请查看|读这个素材)[。！]?$/u.test(active.trim())
      || extractValidRequestClauses(active).some(clause => /抽(?:一下|几)?帧/u.test(clause))
      || hasExplicitModelVideoAllow(cleaned)
      || validRequestClauses.some(clause => ZH_VIEW_VIDEO_RE.test(clause) || EN_VIEW_VIDEO_RE.test(clause))
      || explicitTimeRequestsVideo;

  const allowComparisonContext =
    format === "video"
    && requested
    && !restricted
    && (ZH_COMPARISON_CONTEXT_RE.test(cleaned) || EN_COMPARISON_CONTEXT_RE.test(cleaned));

  const hasQuestion = active.includes("?") || active.includes("？") || ZH_REVISION_QUESTION_RE.test(active);
  const explicitRevision = !watchOnly
    && !confirmFirst
    && !hasQuestion
    && !ZH_REVISION_NEGATION_RE.test(active)
    && ZH_EXPLICIT_REVISION_RE.test(cleaned);

  return {
    restricted,
    globalOutboundRestricted,
    requested,
    allowedTimesMs,
    allowedRangesMs,
    allowComparisonContext,
    mentionedVersions,
    watchOnly,
    confirmFirst,
    explicitRevision,
    forbidsExtraPaid,
    ambiguousTime,
  };
}

/** 供 flow-edit-intent 与工具门控共用：判定是否为本轮非否定、非疑问、非只看/先确认的明确独立局部返修指令。 */
export function hasExplicitRevisionInstruction(text: string): boolean {
  return assessMediaReadIntent(text, "video").explicitRevision;
}
