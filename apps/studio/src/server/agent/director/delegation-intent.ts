// 明确完整成片全权委托与接续保护的 fail-closed 意图判定。
// 设计原则：不靠堆砌巨型正则穷举同义词，而是：
// 1) 先剥引文与历史对比，再以严格 fail-closed 护栏拦截疑问、否定、取消、暂缓/条件、仅要原片、试片小样与转述；
// 2) 正向采用简明双轴语义判定（完整成片交付终点 × 全权/全流程/出片后自动接续委托），让 Pi 处理细粒度创作语义，
//    服务端仅兜底守住“普通 Flow 不擅自剪、明确完整成片才接续、否定/条件/历史/暂缓必拦”的硬边界。

const QUOTED_SPAN = /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"\n]*"|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/gi;

// 内嵌脚本/台词区块分界：
// 1) 独立成行的脚本/台词标题（如“\n讲解稿\n…”“\n【旁白】：\n…”“\n### 口播词\n…”）；
// 2) 行尾显式引出下文脚本并紧跟换行正文（如“讲解词按下文：\n…”“旁白如下：\n…”）。
// 仅分离附带朗读正文，使台词内的普通措辞不干扰指令，同时脚本内的委托词绝不产生授权。
export const EMBEDDED_SCRIPT_HEADING_LINE =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:【|\[)?(?:(?:新|新版|完整|最新|以下|下面|本次|本版)的?)?(?:讲解稿|讲解词|解说稿|解说词|旁白稿|旁白词|旁白|口播稿|口播词|口播|配音稿|配音词|配音文案|字幕稿|字幕内容|台词|台词稿|脚本正文|脚本文案|视频文案|演讲稿|朗读稿|画外音)(?:全文|正文|内容|如下)?(?:】|\])?[ \t]*[:：]?[ \t]*(?=\n[^\n]*\S)/;
export const EMBEDDED_SCRIPT_LEAD_IN =
  /(?:讲解词|讲解稿|解说词|解说稿|旁白|口播|配音|台词|字幕|文案|脚本)(?:内容|正文)?(?:按下文|见下文|如下文|如下|在下文)[。:：\s]*(?=\n[^\n]*\S)/;

// 显式只做局部中间产物（如“先只做字幕”“只做配音”）的限制：不放行全片自动委托，但保留“只用免费素材”“先做配音再接着剪完”。
const ZH_PARTIAL_ONLY_ACTION_SRC =
  "(?:先只|只|仅)(?:做|生成|出|配|录|交|给|准备|跑)[^,，。!！?？;；\\n]{0,12}(?:字幕|配音|旁白|人声|语音|音频|配乐|音乐|分镜|脚本|文案|大纲|方案|草稿|初稿|小样|样片|首帧|图片|开场)(?!\\s*(?:然后|再|并|接着|随后|完成后|好了后?)[^,，。!！?？;；\\n]{0,12}(?:剪|合|拼|混剪|成片|渲染|交付))";

// 附带脚本之后若用户在末尾补写了明确的制作流程控制禁令（如“不要/不需要自动剪辑”“先发原片确认再剪”“只要原片”“先只做字幕”“先停”），
// 绝不能被脚本边界吞掉，仍必须 fail-closed 拦截。
const ZH_PRODUCTION_CONTROL_BLOCK = new RegExp(
  `(?:(?:只|仅)(?:要|需|需要|交|出|生成|给|看|留|保留)(?:几|两|一|三|四|五|六|七|八|\\d+)?(?:条|段|镜|个)?原片|${ZH_PARTIAL_ONLY_ACTION_SRC}|(?:别|不要|不用|不需要|不必|无须|无需|勿|不能|不可|不可以|不允许|不许|不得|暂不|先不|还不|不准|禁止|停止|取消|放弃|撤回|中止|关掉|关闭)[^,，。!！?？;；\\n]{0,12}(?:自动|接续|剪辑|剪合|重剪|混剪|粗剪|精剪|合并|拼接|合成|成片|出片|渲染)|等(?:我|用户)?(?:确认|看完|看过|过目|审核|审批)|(?:确认|过目|审核|审批|满意|看过|看完)(?:通过|无误|了|完|之?后){0,2}(?:再|才)(?:剪|剪辑|合并|拼接|混剪|合成|渲染|出片|交付|继续)|先(?:交付|交|出|给|发|看)[^,，。!！?？;；\\n]{0,10}(?:原片|分镜|脚本|大纲|方案|初稿|草稿|小样|样片)|先别(?:着急|急着?|忙着?)?剪|(?:^|[,，。!！?？;；\\s])先停(?:一?下|住|吧)?(?=$|[,，。!！?？;；\\s]))`,
);

// 历史/上轮对比句：例如“上次全权委托你做成片，这次只要两段原片”。
// 若包含历史时间词，优先只看历史标记之后子句边界上的“这次/本次/现在”转折，避免把历史委托当成当前委托；
// 同时排除两类非历史回忆结构：
// 1) 修饰既有创作输入/素材的时间定语（如“刚才导入的昨日已冻结展厅空镜”“用刚才的片子”“把上次生成的原片”）；
// 2) 片内/事件先后状语“在……之前”（如“在正式参观之前”“在片尾之前”）。
const ZH_CURRENT_TURN_PIVOT_AFTER_HISTORY = /(?:^|[,，。!！?？;；\s])(?:这次|这回|本次|本轮|现在|今天|当前|但(?:是)?|不过|可是)/;
const ZH_HISTORY_MARKER = /(?:上次|上回|上轮|以前|先前|过去|曾经|之前|刚才|刚刚|昨天|昨日|前天)/;
const ZH_BEFORE_EVENT_CLAUSE = /在(?:(?!上次|上回|上轮|以前|过去|曾经|昨天|昨日|前天|委托|授权|全权)[^,，。!！?？;；\n]){1,18}?之前/g;
const ZH_ASSET_NOUN_SRC =
  "(?:脚本|文案|分镜|台词|旁白|讲解词|讲解稿|方案|素材|参考图|图片|照片|附图|视频|原片|成片|片子|片段|镜头|空镜|画面|音乐|配乐|音频|配音|人声|字幕|设定|大纲|主题|风格|内容|作品|版本|草稿|文件|剪辑|导览|短片|宣传片|广告片|专题片|项目|工程|微电影|vlog)";
const ZH_HISTORY_ASSET_REF = new RegExp(
  String.raw`((?:用|使用|复用|沿用|把|将|按|照|按照|和|与|跟|同|以|取|结合|加上|配上|加入|拼接|合并|换成|替换成?|基于|接着|保留|带上|继续(?:制作|做|剪辑|剪|完成|推进|处理))\s*)(?:上次|上回|上轮|以前|先前|之前|刚才|刚刚|昨天|昨日|前天)(?:(?!委托|授权|全权|自动|接续|说过|提到|写着)[^\s,，。!！?？;；\n]){0,24}?${ZH_ASSET_NOUN_SRC}(?![里中])`,
  "g",
);
// 修饰已上传/导入/准备好的素材短语的时间定语（如“继续制作刚才上传的品牌导览”“把之前传上来的咖啡探店素材”），
// 不限封闭名词表，同时排除委托/授权/指令类历史回忆，避免误把当前延续祈使判为 history_only。
const ZH_HISTORY_UPLOAD_MODIFIER =
  /(?:之前|先前|刚才|刚刚|上次|上回|上轮|昨日|昨天|前天)(?:那|这)?(?:几|两|一|三|四|五|些|\d+)?(?:条|段|个|份|张|首|支|版|批)?(?:已|刚|已经)?(?:上传|导入|采纳|采用|冻结|留存|保存|传上来|发来|生成|产出|录制|拍摄|备好|准备好)的(?!(?:那次|这?次|那?回|那?轮)?(?:委托|授权|全权|要求|决定|指令|安排))/g;
const ZH_STANDALONE_HISTORY_ASSET_REF = new RegExp(
  String.raw`(^|[,，。!！?？;；\s])(?:之前|刚才|刚刚|上次|上回|上轮|昨日|昨天)(?:那|这)?(?:几|两|一|三|四|五|些|\d+)?(?:条|段|个|份|张|首|支|版|批)?(?:已|刚|已经)?(?:导入|上传|采纳|采用|冻结|留存|保存|传上来|发来|生成|产出|录制|拍摄)的?(?:(?!委托|授权|全权|自动|接续|说过|提到|写着)[^\s,，。!！?？;；\n]){0,20}?${ZH_ASSET_NOUN_SRC}(?![里中])`,
  "g",
);

// 无害放行短语（表达“无需等待我/无需再问我”）：在跑否定与延后护栏前剥离，避免被“不用/等我”误杀。
const ZH_NO_WAIT_PERMISSION = /(?:不用|不要|不必|无需|无须)(?:再)?(?:等我(?:确认|看完|回复|再说)?|问我|再问(?:我)?|征求我|停下来?等我)/g;
const EN_NO_WAIT_PERMISSION = /\b(?:no\s+need\s+to\s+wait(?:\s+for\s+me)?|don'?t\s+wait(?:\s+for\s+me)?|without\s+waiting(?:\s+for\s+me)?|without\s+asking(?:\s+me)?(?:\s+again)?)\b/gi;

const ZH_QUESTION_OR_STATUS = /(?:吗|(?<![这那怎什多])么(?=$|[\s,。!;；])|呢(?=$|[\s,。!;；])|好不好|行不行|能不能|可不可以|会不会|要不要|是否|怎么|如何|怎样|为什么|为何|啥时候|几时|还是|进度|多久|多长时间|多少(?:时间|钱|积分|点)?|(?:要|需|需要)几(?:分钟|秒钟?)|(?:好|完|成|成功|出来|结束|出片|渲染)了?没(?:有)?|没(?:有)?(?=$|[\s,。!;；]))/;

// 明确只要原片/拒绝剪辑或渲染/仅做局部产物或取消自动接续（仅排除剪辑瑕疵术语“跳剪/硬跳剪”，不放宽“不要/不需要剪辑/不要自动剪/先不渲染/只要原片/先只做字幕”等保护；不跨逗号误伤“不要配乐，直接交成片”）。
const ZH_RAW_ONLY_OR_NEGATION = new RegExp(
  `(?:(?:只|仅)(?:要|需|需要|交|出|生成|给|看|留|保留)(?:几|两|一|三|四|五|六|七|八|\\d+)?(?:条|段|镜|个)?原片|${ZH_PARTIAL_ONLY_ACTION_SRC}|(?:别|不要|不用|不需要|不必|无须|无需|勿|不能|不可|不可以|不允许|不许|不得|暂不|先不|还不|不准|禁止|停止|取消|放弃|撤回|中止|关掉|关闭)[^,，。!！?？;；\\n]{0,12}(?:自动|接续|剪辑|剪合|重剪|混剪|粗剪|精剪|裁剪|裁切|合并|合拼|拼接|拼起来|拼成|合成|成片|渲染|出片|(?<!跳)剪(?!掉(?:原声|声音|音频|人声|对白|旁白|配乐|音乐)))|(?:^|[,，。!！?？;；\\s])不(?:自动|接续|剪|剪辑|合并|拼接|合成|渲染|出片)(?:了|吧|哈|呀|啊|$|[,，。!！?？;；\\s])|没(?:有)?(?:说|让|叫|要|委托|授权|打算|准备)[^,，。!！?？;；\\n]{0,20}(?:自动|接续|(?<!跳)剪|合并|拼接|合成|成片|渲染|出片))`,
);

// 暂缓、延后、条件、仅预览、先小样、先交原片/待审阅/前置审批：通用拦截“先交付全部原片”“剪辑这步要我过目才行”“先把分镜发我看下”“先给我…，确认再继续”“先别着急剪，之后全权交给你做成片”等。
const ZH_DEFER_OR_CONDITION = /(?:等[^,。!?;；\n]{0,14}(?:再|才|就|后)|等(?:我|用户)?(?:确认|看完|看过|同意|回复|说|决定|过目)|(?:要|需|需要|得|必须)?(?:我|用户)(?:过目|把关|审阅|审核|审批|审一下|确认)(?:才行|才能|再|后|$|[,。!?;；])|(?:确认|过目|审阅|审核|审批|同意|认可|批准|满意|看过|看完|核对|点头|通过)(?:通过|过关|无误|没问题|了|完|之?后){0,2}(?:再|才)|暂缓|暂停|先停(?:一?下|住)?|先别(?:着急|急着?|忙着?)?|稍后|回头|晚点|过会|过一会儿|等会|等一下|待会|待会儿|改天|下次|以后再?|之后(?:再|全权|交给|委托|剪|合|拼|混剪|做|成片)|后面再?|再说|再决定|再定|(?:先|只|仅)(?:看看|看一?下|看原片|预览|观望|保留原片|放着|交原片|出原片|出小样|试一?下|做个?小样|做个?预览|跑个?小样|看个?样片)|先(?:交付|交|出|给|发)[^,。!?;；\n]{0,10}(?:原片|分镜|脚本|大纲|方案|初稿|草稿|小样|样片)|先(?:把)?[^,。!?;；\n]{0,14}(?:发|给|交|呈)(?:我|用户)(?:看|过目|审)|先(?:生成|出)[^,。!?;；\n]{0,16}(?:后|完|了)?再?(?:看|决定|定|说|商量|合并|剪)|如果|要是|假如|倘若|万一|假设|一旦|若(?:是|有|能|需要|满意|效果))/;

// 拦截教学/咨询/方案讨论/转述等元信息请求；区分片内角色与口播名词（如“讲解员”“讲解词”“产品介绍”“教练”），不误杀真实创作需求。
const ZH_META_OR_REPORTED = /(?:(?:给我|帮我|请你?|麻烦|先)?讲解(?:一下|下|清楚|明白|原理|机制|流程|步骤|方法|规则|区别|原因|怎么|如何)|(?:给我|帮我|请你?|麻烦|先)讲解(?!员|词|稿|人|音|声|腔|风格|节奏|画面|镜头|片段|段落|配音|字幕)|解释|说明一下|介绍(?:一下|下)|教(?:我|一下|教|怎么|如何)|(?:给我|帮我|请你?|麻烦|先)?演示(?:一下|下|怎么|如何)|举例|分析一下|讨论|探讨|聊聊|说说|咨询|了解一下|适合|值得|(?:给|提|出)(?:我)?(?:个|一份|点|些|一下)?[^,，。!！?？;；\n]{0,16}(?:建议|方案|提议|思路|想法)|写(?:个|一份|一段)?[^,，。!！?？;；\n]{0,24}(?:脚本|文案|教程|指南|方案|说明|步骤)|计划|打算|(?:我|先|再|还在|正在)考虑|纠结|转述|原话是|(?:^|[,，。!！?？;；\s])(?:(?:他|她|他们|她们|别人|同事|老板|客户|朋友|导演|产品|文档里?|系统里?|上面|前面)(?:刚才|刚刚|之前|上次|上轮|昨天|昨日|前天|有|曾)?(?:(?:跟|对|向|和)(?:我|我们|他|她|他们))?|(?:你|我)(?:刚才|刚刚|之前|上次|上轮|昨天|昨日|前天)|(?:昨天|昨日|前天|刚才|刚刚|之前|上次|上轮)?(?:跟|对|向)(?:我|我们))(?:说|提到|提过|写着|写道|交代|让|叫|建议|要求))/;

const EN_DISQUALIFIER = /(?:^|[.!?;,\n]\s*)(?:how|what|why|when|where|which|who|can|could|would|should|shall|will|is|are|do|does|did|may|has|have)\b|\b(?:status|progress|update|finished|done|ready|how\s+long|eta|pause|postpone|defer|wait|not\s+now|not\s+yet|if|unless|whether|until|later|maybe|perhaps|might|suppose|assuming|in\s+case|explain|describe|tutorial|guide|suggest|propose|proposal|recommend|discuss|brainstorm|plan(?:ning)?\s+to|thinking\s+(?:of|about)|considering|preview\s+only|only\s+preview|raw\s+clips?\s+only|only\s+(?:the\s+)?raw\s+clips?|sample\s+first|small\s+sample|just\s+(?:preview|watch|check)|leave\s+(?:them|it)\s+as\s+is)\b|\b(?:he|she|they|someone|boss|client|colleague|you)\s+(?:said|told|asked|mentioned|wrote|suggested)\b|\b(?:don'?t|do\s+not|never|not|no|avoid|skip|stop|cancel|abort|hold\s+off(?:\s+on)?|without)\b[^,.;!?\n]{0,28}\b(?:auto(?:matic(?:ally)?)?|continue|continuation|edit|cut|trim|merge|splice|stitch|concat(?:enate)?|combine|assemble|deliver|film|final)\b/i;

// —— 简明双轴正向意图 ——
// 轴 1：明确指向最终完整成片/合并成片终点（允许自然形容词与常见量词，如“完整横屏成片”“一部60秒广告成片”“直接交可继续修改的成片”“从素材到成片”“原片生成后直接帮我剪到10秒”）。
const ZH_DELEGATION_DURATION_SRC =
  String.raw`(?:\d{1,2}\s*分(?:钟)?\s*(?:\d{1,2}\s*秒钟?|半)|\d{1,4}(?:\.\d+)?\s*(?:秒钟?|分钟|s\b)|[一二两三四五六七八九十半]\s*分钟)`;
const ZH_COMPLETE_DELIVERABLE = new RegExp(
  String.raw`(?:完整(?:的)?(?:[^\n,，。!！?？;；]{0,12})?(?:宣传片|广告片|专题片|微电影|vlog|短片|视频|成片|作品|片子|导览片?)|最终(?:的)?(?:[^\n,，。!！?？;；]{0,12})?(?:宣传片|短片|视频|成片|作品|导览片?)|(?:合并|拼|剪|混剪|合成)成片|(?:做|制作|改|剪|拼|合成|产出|交付)成?(?:一条|一段|一个|一部|一支)?(?:(?:约|大约|大概)?${ZH_DELEGATION_DURATION_SRC}\s*(?:的)?)?(?:完整的?|最终的?)?(?:[^\n,，。!！?？;；]{0,10})?成片|(?:直接|最后|一步到位)(?:交|交付|给|交给|发|发给|产出|输出|要)(?:我)?(?:一条|一段|一个|一部|一支)?(?:(?:约|大约|大概)?${ZH_DELEGATION_DURATION_SRC}\s*(?:的)?)?(?:(?:完整的?|最终的?)(?:[^\n,，。!！?？;；]{0,12})?(?:成片|视频|短片|宣传片|广告片|专题片|作品|片子|导览片?)|(?:[^\n,，。!！?？;；]{0,12})?成片)|(?:直接|一口气|全程|从头到尾)(?:做|制作|产出|交付)(?:一条|一段|一个|一部|一支)?(?:(?:约|大约|大概)?${ZH_DELEGATION_DURATION_SRC}\s*(?:的)?)?(?:完整的?)?(?:[^\n,，。!！?？;；]{0,10})?(?:成片|宣传片|广告片|短片|视频|导览片?)|从(?:生成|素材|脚本|零|头)到(?:成片|交付)|(?:(?:原片|素材|镜头|视频|生产|制作)?(?:生成|出片|出好|跑|制作)(?:完|完成|结束|好)?(?:原片|素材|镜头|视频)?了?(?:之?后)?)[^。!！?？;；\n]{0,14}(?:直接|自动)?(?:帮我?|给我?)?(?:剪到|剪成|裁到|裁成|合并到|合并成|拼到|拼成|剪辑到|剪辑成)\s*${ZH_DELEGATION_DURATION_SRC})`,
  "i",
);

// 轴 2：明确授予端到端全权/全流程/生成与剪辑双托付/出片后自动接续，或明确要求直接交付成片/按批素材剪完完整成片。
const ZH_END_TO_END_DELEGATION = new RegExp(
  String.raw`(?:全权(?:委托|托给|交给|负责|交由|授权)?|完全(?:委托|交给你?)|授权你?(?:直接|自动|全程)?|全程(?:委托|交给|自动|搞定|负责)|从头到尾|(?:都|全部|全都|全)?(?:交给你|托给你|包了|全包)|(?:都|全部|全都|全)(?:由你(?:来(?:做|弄|搞|处理|负责|完成|选|定)?|决定|安排|处理|搞定|来选|负责|包办|完成)?|搞定|包办)|(?:生成|制作|拍摄|出片)[^,，。!！?？;；\n]{0,6}(?:和|与|及|、|跟|加|以及)[^,，。!！?？;；\n]{0,6}(?:剪辑|混剪|合并|拼接|后期|合成)[^,，。!！?？;；\n]{0,10}(?:都|全|全部)?(?:由你|交给你?|你(?:来|都))|你(?:都|来|自己)(?:搞定|选|决定|考虑|安排|负责|处理|包了)|从(?:生成|素材|脚本|零)到(?:剪辑|渲染|成片|交付)|(?:剪辑|配音|字幕|音乐|渲染)[^。!！?？;；\n]{0,16}(?:都|全|全部)?(?:交给你?|由你(?:来|负责|搞定|决定|安排|处理)?|你(?:都|来)?(?:搞定|选|配|处理))|(?:(?:原片|素材|镜头|视频|生产|制作)?(?:生成|出片|出好|跑|制作|做|剪|合成)(?:完|完成|结束|好)?(?:原片|素材|镜头|视频)?了?(?:之?后)?|确认(?:制作|提案)?(?:并?出片|后))[^。!！?？;；\n]{0,14}(?:直接|自动)?(?:帮我?|给我?)?(?:自动)?(?:接续|继续|合并|拼接|拼成|拼到|混剪|剪辑|剪成|剪好|剪完|剪到|裁成|裁到|合成)|先(?:做|生成|出|配|录|准备|跑)[^。!！?？;；\n]{0,28}(?:配音|旁白|人声|语音|音频|字幕|音乐|配乐|原片|镜头|素材)[^。!！?？;；\n]{0,16}(?:然后|再|并|接着|随后|完成后|好了后?)[^。!！?？;；\n]{0,10}(?:直接|自动)?(?:接着|继续|顺手)?(?:剪完|剪成|剪好|混剪|合并|拼完|拼成|合成|做完|交付)|自动(?:接续|继续(?:本地)?(?:剪|合|拼|混剪|成片))|(?:直接|一步到位)(?:交|交付|给|给我|交给|交给我|发|发我|发给|发给我|出|产出|输出|做|做成|制作|剪|剪成|剪好|合并|合并成|拼|拼成|混剪|合成)(?:一条|一段|一个|一部|一支)?(?:(?:约|大约|大概)?${ZH_DELEGATION_DURATION_SRC}\s*(?:的)?)?(?:(?:完整|最终)(?:的)?(?:[^\n,，。!！?？;；]{0,12})?(?:宣传片|广告片|专题片|微电影|vlog|短片|视频|成片|作品|片子|导览片?)|(?:[^\n,，。!！?？;；]{0,12})?成片)|把(?:这批|这些|已有|已备好|备好|上传|前面|刚才)[^。!！?？;；\n]{0,16}(?:素材|原片|镜头|片子|片段)[^。!！?？;；\n]{0,12}(?:剪成|剪好|剪辑成|合并成|拼成|混剪成|合成|做成)(?:一条|一段|一个|一部|一支)?(?:(?:约|大约|大概)?${ZH_DELEGATION_DURATION_SRC}\s*(?:的)?)?(?:[^\n,，。!！?？;；]{0,12})?(?:完整|最终)(?:的)?(?:[^\n,，。!！?？;；]{0,12})?(?:宣传片|广告片|专题片|微电影|vlog|短片|视频|成片|作品|片子|导览片?)|(?:剪成|剪好|剪辑成|合并成|拼成|混剪成|合成)(?:一条|一段|一个|一部|一支)?(?:(?:约|大约|大概)?${ZH_DELEGATION_DURATION_SRC}\s*(?:的)?)?(?:[^\n,，。!！?？;；]{0,12})?(?:完整|最终)(?:的)?(?:[^\n,，。!！?？;；]{0,12})?(?:宣传片|广告片|专题片|微电影|vlog|短片|视频|成片|作品|片子|导览片?)(?:[^,，。!！?？;；\n]{0,6})(?:再?(?:给|发)我|交给我|交付|发给我)|__NO_WAIT_PERMISSION__)`,
  "i",
);

const EN_FULL_FILM_DELEGATION = /\b(?:fully\s+delegate|full\s+delegation|handle\s+everything|end[- ]to[- ]end|from\s+generation\s+to\s+editing|authorize\s+you\s+to\s+automatically)\b[^.!?\n]{0,90}\b(?:complete\s+(?:film|video)|final\s+(?:film|cut|video)|assemble|merge|edit|deliver)\b|\b(?:once|after)\s+(?:the\s+)?(?:clips?|shots?|run|generation)\s+(?:finish(?:es)?|complete(?:s)?|are\s+ready)\b[^.!?\n]{0,40}\b(?:automatically|directly)\s+(?:continue|assemble|merge|edit|cut|stitch|deliver)\b[^.!?\n]{0,40}\b(?:final|complete|cut|film|video|deliver)\b/i;

// 明确全面停手/取消当前制作（区别于“仅暂缓剪辑/只要原片/取消自动续剪/等一下先看字幕”）。
const ZH_EXPLICIT_STOP_OR_CANCEL =
  /(?:^|[,，。!！?？;；\s])(?:现在|先|请(?:先)?|麻烦(?:先)?|帮我(?:先)?|还是(?:先)?|快|赶紧|立刻|马上)?(?:停|停手|停一?下|停住|停吧|停掉|停止(?:制作|执行|处理|任务|当前|生成)?|先停(?:着|一?下|住|一会儿?)?|暂停(?:制作|执行|处理|任务|当前|一?下)?|中止(?:当前|任务|制作|执行)?|取消(?:制作|执行|任务|当前|掉)?|放弃(?:当前|制作|任务)?|先?别动|不要动|别再动|都先?不做(?:了)?|别(?:做了|弄了|搞了|跑了|动了|继续了?)|(?:不要|不用)(?:做了|弄了|搞了|继续了?)|先不(?:做了|弄了|搞了|继续了?)|先别(?:做了|弄了|搞了|继续了?)|先?算了|先放着|先放一放)(?:再说|再看|再定|再决定|吧|哈|呀|啊|哦|啦|呢|了)?(?=$|[,，。!！?？;；\s])/;
const EN_EXPLICIT_STOP_OR_CANCEL =
  /(?:^|[.!?;,\n]\s*)(?:please\s+)?(?:stop(?:\s+(?:now|here|this|it|working|generating|making|everything))?|hold\s+(?:on|off|everything)|pause(?:\s+(?:now|this|it|everything))?|cancel(?:\s+(?:this|it|everything))?|abort(?:\s+(?:this|it|everything))?|don'?t\s+(?:move|touch\s+anything)|never\s*mind)(?=$|[.!?;,\n\s])/i;
const REPORTED_STOP_CLAUSE_PREFIX =
  /^(?:(?:他|她|他们|她们|别人|同事|老板|客户|朋友|导演|产品|文档里?|系统里?|上面|前面)(?:刚才|刚刚|之前|上次|上轮|有|曾)?(?:说|提到|提过|写着|写道|让|叫|建议|要求)|原话是|举例(?:来说|说)?|比如(?:说)?|(?:he|she|they|someone|boss|client|colleague|the\s+doc)\s+(?:said|told|asked|mentioned|wrote|suggested)\b)/iu;

// 显式取消、停手、等待或撤销委托授权的表达（命中即明确记为 user_cancelled_or_deferred）。
const ZH_EXPLICIT_CANCEL_CONTINUATION = new RegExp(
  `(?:取消|停止|中止|撤[回销]|收回|放弃|关掉|关闭|别再|不要再?|不需要再?|先别(?:着急|急着?|忙着?)?|暂不|先不|别)[^,，。!！?？;；\\n]{0,6}(?:自动|接续|继续(?:剪|合|拼|混剪|成片)|剪辑|(?<!跳)剪(?!掉(?:原声|声音|音频|人声|对白|旁白|配乐|音乐))|合并|拼接|混剪|合成|渲染|出片)|(?:等(?:我|用户)?(?:看完|看过|确认|说|决定)|先看看?原片|先预览|只看原片|只要[^,，。!！?？;；\\n]{0,6}原片|${ZH_PARTIAL_ONLY_ACTION_SRC}|改主意了?|不用自动|别自动|不要自动|不需要自动|暂缓|暂停|稍后再?(?:剪|合|拼)|之后(?:再|全权|剪|合|拼)|(?:撤销|撤回|取消|收回)(?:委托|授权))|(?:^|[,，。!！?？;；\\s])(?:先|请先?|麻烦先?|还是先?|快|赶紧|立刻|马上)?(?:取消(?:委托|掉)?|撤[回销](?:委托|授权|当前)?|等一?下|等一?等|先?等等|先?等一?会(?:儿)?)(?:再说|再看|再定|再决定|吧|哈|呀|啊|哦|啦|呢|了)?(?=$|[,，。!！?？;；\\s])|${ZH_EXPLICIT_STOP_OR_CANCEL.source}`,
);
const EN_EXPLICIT_CANCEL_CONTINUATION = new RegExp(
  String.raw`\b(?:cancel|stop|abort|pause|hold\s+off(?:\s+on)?|don'?t|do\s+not|never|skip)\b[^.!?\n]{0,32}\b(?:auto(?:matic(?:ally)?)?|continu(?:e|ation)|edit(?:ing)?|cut(?:ting)?|merg(?:e|ing)|assembl(?:e|y|ing)|stitch(?:ing)?)\b|\b(?:wait\s+(?:for\s+me|until|a\s+(?:sec|second|moment|minute))|preview\s+only|just\s+preview|raw\s+clips?\s+only|changed\s+my\s+mind|revoke\s+(?:the\s+)?(?:delegation|authorization|permission|consent))\b|(?:^|[.!?;,\n]\s*)(?:please\s+)?wait(?:\s+(?:up|please))?(?=$|[.!?;,\n\s])|${EN_EXPLICIT_STOP_OR_CANCEL.source}`,
  "i",
);

// 纯只读进度/状态/耗时/结果/卡顿询问（先剥句尾纯语气助词再统一匹配，供跨供应商上传回指跳过只读询问）。
const TRAILING_PARTICLES = /[啊呀呢哦哈啦嘛咯呗~～]+$/;
const ZH_STATUS_QUERY_CLAUSE = /^(?:(?:帮我|请你?|麻烦)?(?:看看?|查一下?|查看|查查|问一下?|询问)?(?:一下)?(?:现在|目前|当前)?(?:的)?(?:制作|生成|出片|渲染|任务|原片)?(?:进度|状态|情况|结果)(?:怎么样|咋样|如何|到哪一步|进展如何)?(?:了)?|(?:现在|目前|当前)(?:进展|进度|状态|情况)?(?:怎么样|咋样|如何|到哪一步)(?:了)?|(?:大概|大约|预计|估计)?(?:还)?(?:要|需|需要)?(?:多久|多长时间|几(?:分钟|秒钟?)|什么时候|啥时候)(?:能|可以|会)?(?:好|完|完成|出片|出来|结束)?|(?:现在|目前|当前)?(?:\S{0,8})?(?:(?:好|完|完成|出片|出来|结束|成功|有结果|出结果)了?(?:吗|么|没(?:有)?)|(?:怎么|为啥|为什么)(?:卡住了?|不动了?|没动静了?|一直转圈|还没好|这么慢)|(?:是不是)?卡住(?:了)?(?:吗|么)?|卡在哪(?:里|儿)?(?:了)?|还在(?:跑|生成|制作|渲染|处理)(?:吗|么)?|有(?:没有)?(?:报错|出错|失败)(?:吗|么)?|出什么问题了(?:吗|么)?|(?:还有几|完成了几|出了几)(?:镜|条|个)(?:了)?))$/;
const EN_PURE_STATUS_INQUIRY = /^(?:(?:please\s+)?(?:check|show|what(?:'s|\s+is))\s+(?:the\s+)?(?:status|progress)|(?:is\s+it|are\s+(?:they|the\s+clips?))\s+(?:done|ready|finished|stuck|still\s+running)|(?:why\s+is\s+it\s+stuck|how\s+long(?:\s+(?:left|will\s+it\s+take|until\s+it(?:'s|\s+is)\s+(?:done|ready)))?|how\s+much\s+longer|any\s+(?:update|progress|result|results|error)|what\s+step\s+is\s+it\s+on|still\s+running|status|progress))[?!.\s]*$/i;

// 明确撤回外发/旧素材授权或明确改指令的黑名单：
// 仅拦截确凿的改/换/删/重做/禁用旧素材或外发授权撤回；绝不把孤立礼貌前缀（帮我/请/麻烦）或能力询问（“配乐能换吗”）当成改指令，
// 也不靠白名单封杀未枚举普通聊天（“还在吗”“可以了没”等延后到请求结束后按同作品实际产出判定）。
const ZH_ASSET_OR_PERSONAL_OBJ =
  "(?:素材|原片|片段|镜头|配音|旁白|人声|声音|语音|音频|配乐|音乐|字幕|原声|参考图|照片|图片|图|附图|肖像|人脸|脸|视频|脚本|文案|版本|方案|文件)";
const ZH_EXPLICIT_INSTRUCTION_CHANGE = new RegExp(
  [
    // 1) 明确撤回外发/隐私授权（如“不要再外发”“不允许外发了”“禁止外发画面”）
    "(?:不要|别|不用|不必|无须|无需|勿|不能|不可|不可以|不允许|不许|不得|禁止|停止|取消|撤[回销])[^,，。!！?？;；\\n]{0,6}(?:再)?(?:外发|(?:传|发)给(?:外部|第三方|模型)|上传到外部)",
    // 2) 正序撤回/禁用旧素材、原片、照片、个人声音或核心轨道（如“别用我的声音”“不要用旧素材”“继续但不要用原片”）
    `(?:不要|别|不用|不必|无须|无需|勿|不能|不可|不可以|不允许|不许|不得|禁止|取消|撤[回销]|放弃)(?:再)?(?:使用|采用|沿用|保留|加上|带上|生成|包含|放进|用到|[用加带放配])(?:我的?|我们的?|本人的?|旧的?|原|原来的?|原本的?|之前的?|刚才的?|这|那)?(?:[个张条段版套首份批镜些])?${ZH_ASSET_OR_PERSONAL_OBJ}`,
    `(?:不要|别|不用|禁止|取消|撤[回销]|放弃)(?:再)?(?:我的?|我们的?|本人的?|旧的?|原|原来的?|原本的?|之前的?|刚才的?|这|那)(?:[个张条段版套首份批镜些])?${ZH_ASSET_OR_PERSONAL_OBJ}`,
    "(?:不要|别|不用|禁止|取消|撤[回销]|放弃)(?:配乐|背景音乐|配音|旁白|字幕|原声)",
    // 3) 主宾倒装撤回/禁用素材或个人资产（如“这张照片不许再用”“我的声音不要再用了”“旧素材不能用”）
    `(?:我的?|我们的?|本人的?|旧的?|原|原来的?|原本的?|之前的?|刚才的?|这|那)(?:[个张条段版套首份批镜些])?${ZH_ASSET_OR_PERSONAL_OBJ}[^,，。!！?？;；\\n]{0,4}(?:不要|别|不用|不能|不可|不可以|不允许|不许|不得|禁止|停止|取消)(?:再)?(?:使用|采用|沿用|保留|外发|放进|用到|用)`,
    // 4) 明确把/将某元素改/换/替/删/去/调/裁/重做（覆盖“能把配乐换成钢琴吗”“把第二镜提示词改成金色晚霞”“把配乐换掉”）
    "(?:把|将)[^,，。!！?？;；\\n]{1,18}(?:改|换|替|删|去|调|裁|重做|重写|重配|重拍|重生成|重剪|剪掉)",
    // 5) 明确结果态修改或重做（覆盖“改成10秒竖屏”“改用新授权的片段”“去掉配乐”“重新生成”）
    "(?:改|换|替)(?:成|为|用|掉)|改用|替换成?|去掉|删掉|删除|移除|重做|重写|重拍|重剪|重配|重新(?:生成|制作|剪辑?|配音|拍|做|选|写|渲染)",
    // 6) 带量词/程度补语的修改操作（覆盖“换个轻快的配乐行不行”“加一段旁白”“改一下节奏”）
    "(?:换|改|加|删|减|插|补|调)(?:一?[个首条段镜版份种套句]|一下|下|点|些)[^,，。!！?？;；\\n]{0,12}(?:配乐|音乐|配音|旁白|字幕|原声|镜头|片段|素材|画面|风格|节奏|时长|比例|竖屏|横屏|提示词|脚本|文案|版本|方案|模型|声音|人声|特效|转场|标题)",
  ].join("|"),
);
const EN_EXPLICIT_INSTRUCTION_CHANGE =
  /\b(?:change\s+(?:it|this|the\s+\w+(?:\s+\w+)?)\s+to|replace\s+.+\s+with|switch\s+(?:it|this)?\s*to|use\s+.+\s+instead|(?:don'?t|do\s+not|stop|never|no\s+longer)\s+(?:use\s+(?:the\s+|my\s+|this\s+|that\s+)?(?:old|previous|original|raw|current|voice|photo|image|face|clip|shot|audio|material|asset)|(?:send|share|upload|transmit)\b[^.!?\n]{0,24}\b(?:externally|outside|model|third[- ]party))|(?:remove|delete)\s+the\s+(?:music|bgm|audio|voice|subtitles?|clip|shot|narration)\b|redo\b|regenerate\b)/i;

export const MAX_SINGLE_RENDER_DURATION_SECONDS = 120;

export interface FullFilmDelegationMatch {
  delegated: boolean;
  /** v1 兼容目标时长（仅 <=120s 时填充，超过 120s 为 null）。 */
  targetDurationSeconds: number | null;
  /** 真实明确目标总长（正安全整数秒，支持 >120s 如 121/180，不丢长目标）。 */
  requestedDurationSeconds: number | null;
  reason: string;
}

export function splitInstructionAndEmbeddedScript(text: string): { instruction: string; embeddedScript: string } {
  const normalized = text.normalize("NFKC").replace(/\r\n?/g, "\n");
  const embeddedChunks: string[] = [];
  const withoutFences = normalized.replace(/```[\s\S]*?```/g, match => {
    embeddedChunks.push(match);
    return " ";
  });

  const headingMatch = EMBEDDED_SCRIPT_HEADING_LINE.exec(withoutFences);
  const leadInMatch = EMBEDDED_SCRIPT_LEAD_IN.exec(withoutFences);
  let splitIdx: number | null = null;
  if (headingMatch) {
    splitIdx = headingMatch.index;
  }
  if (leadInMatch) {
    const leadEnd = leadInMatch.index + leadInMatch[0].length;
    if (splitIdx === null || leadEnd < splitIdx) {
      splitIdx = leadEnd;
    }
  }
  if (splitIdx !== null) {
    embeddedChunks.push(withoutFences.slice(splitIdx));
    return {
      instruction: withoutFences.slice(0, splitIdx),
      embeddedScript: embeddedChunks.join("\n"),
    };
  }
  return {
    instruction: withoutFences,
    embeddedScript: embeddedChunks.join("\n"),
  };
}

export function stripQuoted(text: string): string {
  return text.normalize("NFKC").trim().replace(QUOTED_SPAN, " ").replace(/\s+/g, " ").trim();
}

/**
 * 若文本包含“上次/之前……，这次/本次……”历史对比句，仅当转折词位于历史标记之后且处于子句边界时截取出当前回合部分；
 * 若通篇只是回忆历史（或“本次”出现在历史标记之前，不是历史转折），返回空串以 fail-closed 拦截。
 * 使用等长占位屏蔽素材时间定语与“在……之前”事件状语，保证索引对齐且原句完整留给后续所有护栏校验。
 */
export function isolateCurrentTurnClause(cleaned: string): { current: string; hadHistoryWithoutCurrent: boolean } {
  const maskLen = (match: string) => "口".repeat(match.length);
  const maskedForHistory = cleaned
    .replace(ZH_HISTORY_ASSET_REF, maskLen)
    .replace(ZH_HISTORY_UPLOAD_MODIFIER, maskLen)
    .replace(ZH_STANDALONE_HISTORY_ASSET_REF, (m, lead: string) => lead + "口".repeat(m.length - lead.length))
    .replace(ZH_BEFORE_EVENT_CLAUSE, maskLen);
  const histMatch = ZH_HISTORY_MARKER.exec(maskedForHistory);
  if (!histMatch) {
    return { current: cleaned, hadHistoryWithoutCurrent: false };
  }
  const afterHistoryStart = histMatch.index + histMatch[0].length;
  const relPivot = ZH_CURRENT_TURN_PIVOT_AFTER_HISTORY.exec(maskedForHistory.slice(afterHistoryStart));
  if (!relPivot) {
    return { current: "", hadHistoryWithoutCurrent: true };
  }
  const cutIdx = afterHistoryStart + relPivot.index;
  const tail = cleaned.slice(cutIdx).replace(/^[,，。!！?？;；\s]+/, "").trim();
  return { current: tail, hadHistoryWithoutCurrent: tail.length === 0 };
}

const ZH_MINUTE_NUMERALS: Record<string, number> = {
  半: 30,
  一: 60,
  二: 120,
  两: 120,
  三: 180,
  四: 240,
  五: 300,
  六: 360,
  七: 420,
  八: 480,
  九: 540,
  十: 600,
};

const ZH_DURATION_TOKEN_SRC =
  String.raw`(?:(?:\d+|[一二两三四五六七八九十])\s*分(?:钟)?\s*(?:\d{1,2}\s*秒钟?|半)|\d+(?:\.\d+)?\s*(?:分钟|秒钟?|s\b)|[一二两三四五六七八九十半]\s*分钟)`;
const ZH_EXPLICIT_TARGET_DURATION_RE = new RegExp(
  String.raw`(?:做成|改成|改到|改剪[成到]|剪[成到]|剪辑[成到]|精剪[成到]|重剪[成到]|裁[成到]|压缩[成到]|缩[成到]|缩短[成到]|缩减[成到]|延长[成到]|拉长[成到]|合并[成到]|拼[成到])\s*(?:一?[条段个部支])?\s*(?:约|大约|大概)?\s*(${ZH_DURATION_TOKEN_SRC})|(?:目标(?:时长)?|成片(?:时长)?)\s*(?:为|是|[:：])?\s*(?:约|大约|大概)?\s*(${ZH_DURATION_TOKEN_SRC})`,
  "i",
);
const ZH_GENERAL_TARGET_DURATION_RE = new RegExp(
  String.raw`(?:一[条段个部支]|完整|短片|视频|宣传片|导览片?|横屏|竖屏|做|拍)\s*(?:约|大约|大概)?\s*(${ZH_DURATION_TOKEN_SRC})|(?:约|大约|大概)?\s*(${ZH_DURATION_TOKEN_SRC})\s*(?:的)?(?:完整|最终|企业|高清|精剪)?(?:宣传片|广告片|导览片?|成片|短片|微电影|视频|片子|作品|Flow|横屏|竖屏)`,
  "i",
);

function parseDurationTokenSeconds(token: string, maxSeconds?: number): number | null {
  const s = token.trim();
  const minSec = /^(\d+|[一二两三四五六七八九十])\s*分(?:钟)?\s*(?:(\d{1,2})\s*秒钟?|(半))$/.exec(s);
  if (minSec) {
    const mins = /^\d+$/.test(minSec[1]!) ? Number(minSec[1]) : (ZH_MINUTE_NUMERALS[minSec[1]!] ?? 0) / 60;
    const total = mins * 60 + (minSec[3] ? 30 : Number(minSec[2]));
    return Number.isSafeInteger(total) && total >= 1 && (maxSeconds === undefined || total <= maxSeconds) ? total : null;
  }
  const zhMin = /^([一二两三四五六七八九十半])\s*分钟$/.exec(s);
  if (zhMin) {
    const total = ZH_MINUTE_NUMERALS[zhMin[1]!];
    return total !== undefined && (maxSeconds === undefined || total <= maxSeconds) ? total : null;
  }
  const numUnit = /^(\d+(?:\.\d+)?)\s*(分钟|秒钟?|s)$/i.exec(s);
  if (!numUnit) return null;
  const raw = Number(numUnit[1]) * (numUnit[2]!.startsWith("分") ? 60 : 1);
  const rounded = Math.round(raw);
  if (Math.abs(raw - rounded) > 1e-6 || !Number.isSafeInteger(rounded) || rounded < 1) return null;
  if (maxSeconds !== undefined && rounded > maxSeconds) return null;
  return rounded;
}

/** 提取用户明确要求的目标总长（正安全整数秒，支持 >120s 如 121/180；隔离引文、内嵌讲稿与纯历史回忆）。 */
export function extractRequestedDurationSeconds(text: string): number | null {
  const { instruction } = splitInstructionAndEmbeddedScript(text);
  const cleaned = stripQuoted(instruction);
  if (!cleaned) return null;
  const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(cleaned);
  if (hadHistoryWithoutCurrent || !current) return null;
  for (const regex of [ZH_EXPLICIT_TARGET_DURATION_RE, ZH_GENERAL_TARGET_DURATION_RE]) {
    const zhMatch = regex.exec(current);
    const token = zhMatch?.[1] ?? zhMatch?.[2];
    if (token) {
      const value = parseDurationTokenSeconds(token);
      if (value !== null) return value;
    }
  }
  const enMatch = /\b(\d+(?:\.\d+)?)(?:\s+|-)(s|sec|secs|seconds?|min|mins|minutes?)\s+(?:complete|final|film|cut|video|clip|promo)\b/i.exec(current)
    ?? /\b(?:final|complete|target)\s+(?:film|cut|video)\s+(?:of|to)\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|min|mins|minutes?)\b/i.exec(current);
  if (enMatch) {
    const scale = /^m/i.test(enMatch[2]!) ? 60 : 1;
    const raw = Number(enMatch[1]) * scale;
    const value = Math.round(raw);
    if (Math.abs(raw - value) <= 1e-6 && Number.isSafeInteger(value) && value >= 1) {
      return value;
    }
  }
  return null;
}

/** v1 兼容单次渲染目标时长（严格限 1..120s，超过 120s 返回 null；总长请使用 extractRequestedDurationSeconds）。 */
export function extractTargetDurationSeconds(text: string): number | null {
  const requested = extractRequestedDurationSeconds(text);
  return requested !== null && requested <= MAX_SINGLE_RENDER_DURATION_SECONDS ? requested : null;
}

const ZH_RAW_CLIPS_ONLY_RE =
  /(?:(?:只|仅)(?:要|需|需要|交|出|生成|给|留|保留)(?:几|两|一|三|四|五|六|七|八|\d+)?(?:条|段|镜|个)?原片|先(?:(?:交付|交|出|给|发)(?:(?:我|用户)(?:看(?:一?下|看)?|过目)?)?|让我(?:看(?:一?下|看)?|过目))(?:全部|这[几两一三四五\d]?条?)?原片(?![的\s]*(?:第?\s*\d|画面|帧|角色|人物|口型|字幕|对白|声音|原声|时长|问题))|\b(?:raw\s+clips?\s+only|only\s+(?:the\s+)?raw\s+clips?)\b)/i;

/** 判定本轮是否明确要求“只出原片/先出原片（不做自动剪辑成片）”。 */
export function isRawClipsOnlyIntent(text: string): boolean {
  const { instruction, embeddedScript } = splitInstructionAndEmbeddedScript(text);
  const rawCleaned = stripQuoted(instruction);
  if (embeddedScript) {
    const tail = stripQuoted(extractEmbeddedScriptTailFlowText(embeddedScript));
    if (tail && ZH_RAW_CLIPS_ONLY_RE.test(tail)) return true;
  }
  if (!rawCleaned) return false;
  const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(rawCleaned);
  if (hadHistoryWithoutCurrent || !current) return false;
  return ZH_RAW_CLIPS_ONLY_RE.test(current);
}

export function extractEmbeddedScriptTailFlowText(embeddedScript: string): string {
  // 仅提取讲稿代码围栏之外、标题行之后的末尾独立流程句（末尾短行或最后一句），复用现有停止/延后保护且不误伤正文叙述。
  const lines = embeddedScript
    .replace(/```[\s\S]*?```/g, "\n")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const bodyLines = EMBEDDED_SCRIPT_HEADING_LINE.test(`${lines[0]!}\nx`) ? lines.slice(1) : lines;
  if (bodyLines.length === 0) return "";
  const lastLine = bodyLines.at(-1)!;
  if (bodyLines.length >= 2 && lastLine.length <= 32) return lastLine;
  const sentences = lastLine.split(/[。！？!?；;]+/u).map(s => s.trim()).filter(Boolean);
  return sentences.at(-1) ?? lastLine;
}

export function detectFullFilmDelegation(text: string): FullFilmDelegationMatch {
  const deny = (reason: string): FullFilmDelegationMatch => ({
    delegated: false,
    targetDurationSeconds: null,
    requestedDurationSeconds: null,
    reason,
  });
  const { instruction, embeddedScript } = splitInstructionAndEmbeddedScript(text);
  const rawCleaned = stripQuoted(instruction);
  if (!rawCleaned) return deny("empty");
  if (embeddedScript) {
    const cleanedScript = stripQuoted(embeddedScript)
      .replace(ZH_NO_WAIT_PERMISSION, " ")
      .replace(EN_NO_WAIT_PERMISSION, " ");
    const tailFlow = stripQuoted(extractEmbeddedScriptTailFlowText(embeddedScript))
      .replace(ZH_NO_WAIT_PERMISSION, " ")
      .replace(EN_NO_WAIT_PERMISSION, " ");
    if (
      ZH_PRODUCTION_CONTROL_BLOCK.test(cleanedScript)
      || EN_EXPLICIT_CANCEL_CONTINUATION.test(cleanedScript)
      || (tailFlow && (ZH_RAW_ONLY_OR_NEGATION.test(tailFlow) || ZH_EXPLICIT_CANCEL_CONTINUATION.test(tailFlow)))
    ) {
      return deny("defer_or_negation_in_tail");
    }
  }
  if (rawCleaned.includes("?") || rawCleaned.includes("？")) {
    return deny("question_mark");
  }

  // 历史对比先隔离：如“上次全权委托你做成片，这次只要两段原片”只按“这次...”判定，绝不误放。
  const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(rawCleaned);
  if (hadHistoryWithoutCurrent) {
    return deny("history_only");
  }

  // 将“不用等我/无需再问”替换为显式放行标记，防止被后续“不用/等我”否定与延后护栏误伤。
  const guarded = current
    .replace(ZH_NO_WAIT_PERMISSION, " __NO_WAIT_PERMISSION__ ")
    .replace(EN_NO_WAIT_PERMISSION, " __NO_WAIT_PERMISSION__ ")
    .replace(/\s+/g, " ")
    .trim();

  if (ZH_QUESTION_OR_STATUS.test(guarded)) {
    return deny("question_or_status");
  }
  if (ZH_EXPLICIT_STOP_OR_CANCEL.test(guarded) || EN_EXPLICIT_STOP_OR_CANCEL.test(guarded)) {
    return deny("explicit_stop_or_cancel");
  }
  if (ZH_RAW_ONLY_OR_NEGATION.test(guarded)) {
    return deny("negation_or_raw_only");
  }
  if (ZH_DEFER_OR_CONDITION.test(guarded)) {
    return deny("defer_or_condition");
  }
  if (ZH_META_OR_REPORTED.test(guarded)) {
    return deny("meta_or_reported");
  }
  if (EN_DISQUALIFIER.test(guarded)) {
    return deny("en_disqualifier");
  }
  if (/(?:先(?:出|跑|做|给)(?:个|一条|一段)?小样|参考图风险先小样|先验证小样)/.test(guarded)) {
    return deny("sample_first");
  }

  const matchedZh = ZH_COMPLETE_DELIVERABLE.test(guarded) && ZH_END_TO_END_DELEGATION.test(guarded);
  const matchedEn = EN_FULL_FILM_DELEGATION.test(guarded);
  if (!matchedZh && !matchedEn) {
    return deny("no_explicit_delegation");
  }
  const requestedDurationSeconds = extractRequestedDurationSeconds(current);
  return {
    delegated: true,
    targetDurationSeconds:
      requestedDurationSeconds !== null && requestedDurationSeconds <= MAX_SINGLE_RENDER_DURATION_SECONDS
        ? requestedDurationSeconds
        : null,
    requestedDurationSeconds,
    reason: "explicit_full_film_delegation",
  };
}

function stripReportedStopSentences(text: string): string {
  return text
    .split(/(?<=[。！？!?;；\n])/u)
    .map(part => part.trim())
    .filter(part => part.length > 0 && !REPORTED_STOP_CLAUSE_PREFIX.test(part))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 判定本轮用户是否下达明确全面停手/取消指令（与“仅暂缓剪辑/只要原片/仅等确认”分离）。
 * 复用现有停止正则，隔离引文、免等待短语、内嵌讲稿正文、他人转述与历史对比，供冻结事实与多消息聚合共用。
 */
export function isExplicitStopOrCancel(text: string): boolean {
  const { instruction, embeddedScript } = splitInstructionAndEmbeddedScript(text);
  const check = (segment: string): boolean => {
    const cleaned = stripReportedStopSentences(
      stripQuoted(segment)
        .replace(ZH_NO_WAIT_PERMISSION, " ")
        .replace(EN_NO_WAIT_PERMISSION, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (!cleaned) return false;
    const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(cleaned);
    if (hadHistoryWithoutCurrent || !current) return false;
    return ZH_EXPLICIT_STOP_OR_CANCEL.test(current) || EN_EXPLICIT_STOP_OR_CANCEL.test(current);
  };
  if (embeddedScript) {
    const tail = extractEmbeddedScriptTailFlowText(embeddedScript);
    if (tail && check(tail)) return true;
  }
  return check(instruction);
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

function normalizeQueryClause(clause: string): string {
  return clause
    .replace(/[？?。!！\s]+$/g, "")
    .replace(TRAILING_PARTICLES, "")
    .trim();
}

function isStatusQueryClause(clause: string): boolean {
  const core = normalizeQueryClause(clause);
  if (!core) return false;
  return ZH_STATUS_QUERY_CLAUSE.test(core) || EN_PURE_STATUS_INQUIRY.test(clause);
}

export function isPureStatusInquiry(text: string): boolean {
  const cleaned = stripQuoted(text);
  if (!cleaned) return false;
  if (isContinuationCancelOrDefer(text)) return false;
  return isStatusQueryClause(cleaned);
}

/**
 * 判断自由文本后到消息是否包含明确撤回旧素材授权或明确修改制作指令：
 * 命中时落库即撤销既有自动接续（即使新指令回合后续失败也不得沿旧授权续剪）；
 * 未命中的普通自由文本聊天交由请求队列与同作品实际产出判定，不再靠白名单枚举。
 */
export function isExplicitInstructionChange(text: string): boolean {
  const cleaned = stripQuoted(text)
    .replace(ZH_NO_WAIT_PERMISSION, " ")
    .replace(EN_NO_WAIT_PERMISSION, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;
  return ZH_EXPLICIT_INSTRUCTION_CHANGE.test(cleaned) || EN_EXPLICIT_INSTRUCTION_CHANGE.test(cleaned);
}

// 明确回指本会话最近一次用户上传批次：仅当指令区显式回指刚才/前面上传或备好的这批素材时返回 true，不隐式放开全会话素材。
const ZH_RECENT_UPLOAD_BACK_REF =
  /(?:(?:刚才|刚刚|前面|之前|上一条|第一条|刚才那条|那条|刚传|刚发)[^,，。!！?？;；\n]{0,16}(?:上传|发来|传上来|提交|附带|备好|准备好)的?|(?:继续(?:制作|做|剪|剪辑|完成|推进)|沿用|复用|用|把|将|按)[^,，。!！?？;；\n]{0,18}(?:刚才|刚刚|之前|前面|上一条|第一条|这批|那批)[^,，。!！?？;；\n]{0,14}(?:上传|已备好|准备好|原素材|素材|导览|原片|视频|图片|参考图|附图))/;
const EN_RECENT_UPLOAD_BACK_REF =
  /\b(?:the\s+)?(?:just|recently|previously|earlier)\s+uploaded\b|\bcontinue\s+(?:making|editing|working\s+on)\s+(?:the\s+)?(?:uploaded|previous)\b|\bthese\s+(?:uploaded|prepared)\s+(?:clips?|assets?|files?|materials?)\b/i;

export function hasExplicitRecentUploadBackReference(text: string): boolean {
  const { instruction } = splitInstructionAndEmbeddedScript(text);
  const rawCleaned = stripQuoted(instruction);
  if (!rawCleaned) return false;
  const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(rawCleaned);
  if (hadHistoryWithoutCurrent || !current) return false;
  return ZH_RECENT_UPLOAD_BACK_REF.test(current) || EN_RECENT_UPLOAD_BACK_REF.test(current);
}

// 仅当本轮委托指令区明确要求生成/配备同步字幕（且无否定、非仅保留既有字幕）时为 true。
const SUBTITLE_NEGATION_RE =
  /(?:不要|不用|不加|不必|无需|无须|别|勿|不能|禁止|去掉|去除|删除|删掉|取消|关闭)[^,，。!！?？;；\n]{0,8}字幕|无字幕|纯画面无字|\b(?:no|without|skip|omit|remove|drop)\s+(?:any\s+)?(?:sync(?:hronized)?\s+)?subtitles?\b/i;
const SUBTITLE_KEEP_EXISTING_RE =
  /(?:保留|留着|维持|保持)[^,，。!！?？;；\n]{0,10}字幕|字幕[^,，。!！?？;；\n]{0,6}(?:别动|不动|不要动|保留|留着)/g;
const SUBTITLE_POSITIVE_RE =
  /(?:(?:同步|自动|双语|中文|英文|同期|烧录|内嵌|软|硬)?字幕(?:轨|稿)?(?:也|都)?(?:交给你?|由你|搞定|一起|一并|生成|制作|加上|做好)|(?:配|加|带|打|上|做|生成|制作|输出|叠加|烧录|同步)[^,，。!！?？;；\n]{0,8}字幕|(?:配音|旁白|人声|语音|音频)[、,，和与及加]?(?:同步|自动|双语|中文|英文)?字幕|\b(?:sync(?:hronized)?\s+subtitles?|generate\s+subtitles?|add\s+subtitles?|with\s+subtitles?|subtitles?\s+included)\b)/i;

export function hasExplicitSubtitleDelegation(text: string): boolean {
  const { instruction, embeddedScript } = splitInstructionAndEmbeddedScript(text);
  const rawCleaned = stripQuoted(instruction);
  if (!rawCleaned) return false;
  if (embeddedScript && SUBTITLE_NEGATION_RE.test(stripQuoted(embeddedScript))) {
    return false;
  }
  const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(rawCleaned);
  if (hadHistoryWithoutCurrent || !current) return false;
  if (SUBTITLE_NEGATION_RE.test(current)) return false;
  const withoutKeepExisting = current.replace(SUBTITLE_KEEP_EXISTING_RE, " ");
  return SUBTITLE_POSITIVE_RE.test(withoutKeepExisting);
}
