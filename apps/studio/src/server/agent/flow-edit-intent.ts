// 仅用于已有 Flow 原片生成后的后续回合：按真实用户消息判定是否存在明确剪辑/合并/局部返修指令。
// 整句先拦疑问/进度/否定/延后/只看/转述，再要求正向分句在句首祈使位首尾闭合或命中明确局部返修（fail closed）。
import { hasExplicitRevisionInstruction, isWatchOnlyInstruction } from "./director/review-intent.js";

const QUOTED_SPAN = /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"\n]*"|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/gi;
const ZH_NO_WAIT_PERMISSION = /(?:不用|不要|不必|无需|无须)(?:再)?(?:等我(?:确认|看完|回复|再说)?|问我|再问(?:我)?|征求我|停下来?等我)/g;
const EN_NO_WAIT_PERMISSION = /\b(?:no\s+need\s+to\s+wait(?:\s+for\s+me)?|don'?t\s+wait(?:\s+for\s+me)?|without\s+waiting(?:\s+for\s+me)?|without\s+asking(?:\s+me)?(?:\s+again)?)\b/gi;

const ZH_QUESTION_OR_STATUS = /(?:吗|(?<![这那怎什多])么(?=$|[\s,。!;；])|呢(?=$|[\s,。!;；])|好不好|行不行|能不能|可不可以|会不会|要不要|是否|怎么|如何|怎样|为什么|为何|啥时候|几时|还是|进度|多久|多长时间|多少(?:时间|钱|积分|点)?|(?:要|需|需要)几(?:分钟|秒钟?)|(?:好|完|成|成功|出来|结束|出片|渲染)了?没(?:有)?|没(?:有)?(?=$|[\s,。!;；]))/;

const ZH_EDIT_TARGET = "(?:剪辑|剪合|重剪|混剪|粗剪|精剪|裁剪|裁切|裁短|截取|合并|合拼|拼接|拼起来|拼成|合成|成片|动手|渲染|导出|做|弄|搞|执行|进行|处理|操作|修(?:复|改|正|好|完)?|返修|精修|改好|改完|替换|更换|换掉|换成|改用|改为|改成|完成(?:剪辑|合并|合拼|拼接|重剪|混剪|粗剪|精剪|剪合|裁剪|裁切|合成)|剪(?!掉(?:原声|声音|音频|人声|对白|旁白|配乐|音乐))|裁|拼|换(?:画面|镜头|音乐|配乐|字幕|字卡)|动(?:原片|视频|素材|它))";
const ZH_EDIT_NEGATION = new RegExp(
  `(?:(?:别|不要|不用|不必|无须|无需|勿|不能|不可|不可以|不允许|不许|不得|暂不|先不|还不|不准|禁止|停止|取消|放弃|撤回)(?:再|去|给我?|帮我?|直接|自动|现在|立刻|马上|擅自|继续)?|(?:先|暂|暂时|还|目前|现在)不(?:再|去)?)${ZH_EDIT_TARGET}`
  + `|(?:^|[,。!?;；\\s])不(?:剪|剪辑|合并|合拼|拼接|拼起来|拼成|合成|重剪|精修|替换|更换|做)(?:了|吧|哈|呀|啊|$|[,。!?;；\\s])`
  + `|(?:(?:别|不要|不用|不必|无须|无需|勿|不能|不可|不允许|不许|不得|暂不|先不|还不|不准|禁止)\\s*(?:把|将)|没(?:有)?(?:说|让|叫|要|打算|准备))[^,。!?;；\\n]{0,28}(?:剪|剪辑|裁|裁剪|裁切|裁短|截|截取|合并|合拼|拼接|拼|合成|成片|重剪|混剪|精修|返修|接在一起|连在一起|替换|更换|换掉|换成|改成|改为|改用)`,
);

const ZH_DEFER_OR_CONDITION = /(?:等[^,。!?;；\n]{0,14}(?:再|才|就|后)|等(?:我|用户)?(?:确认|看完|看过|同意|回复|说)|暂缓|暂停|先停(?:一?下|住)?|稍后|回头|晚点|过会|过一会儿|等会|等一下|待会|待会儿|改天|下次|以后再|之后再|后面再|看完再|看过再|确认后再|满意后再|再说|再决定|再定|(?:先|只|仅)(?:看看|看一?下|预览|观望|保留原片|放着)|如果|要是|假如|倘若|万一|假设|一旦|若(?:是|有|能|需要|满意|效果)|(?<!别|不要|不用|不必|无须|无需|勿|不)(?:先|重新|再)生成[^,。!?;；\n]{0,18}(?:后|完|了)?再?(?:剪|合|拼|裁))/;

const ZH_META_OR_REPORTED = /(?:(?:^|[,。!?;；\s])(?:请|帮我?|给我?|先|来)?(?:讲解(?!员|词|稿|声|音|画面|镜头|片段|视频|内容|部分|环节|过程)|解释|说明一下|介绍(?:一下|下|怎么|如何|流程|步骤|方法|原理|剪辑|合并)|演示(?:一下|下|怎么|如何|流程|步骤|剪辑|合并))|教(?:我|大家|一下|下|怎么|如何)|举例|分析一下|(?:^|[,。!?;；\s])(?:先|一起|来|我们|咱|咱们|请|帮我?)?(?:讨论|探讨|聊聊|说说)(?!画面|镜头|片段|场景|过程)|咨询|了解一下|适合|值得|(?:给|提|出)(?:我)?(?:个|一份|点|些|一下)?[^,。!?;；\n]{0,8}(?:建议|方案|提议|思路|想法)|写(?:个|一份|一段)?[^,。!?;；\n]{0,10}(?:脚本|文案|教程|指南|方案|说明|步骤)|(?:^|[,。!?;；\s])(?:我|我们|先|正|正在|还在|本来|原本)(?:计划|打算|考虑|纠结)|转述|原话是|(?:^|[,。!?;；\s])(?:(?:他|她|他们|她们|别人|同事|老板|客户|朋友|导演|产品|文档里?|系统里?|上面|前面)(?:刚才|刚刚|之前|上次|上轮|有|曾)?|(?:你|我)(?:刚才|刚刚|之前|上次|上轮))(?:说|提到|提过|写着|写道|让|叫|建议|要求))/;

const EN_DISQUALIFIER = /(?:^|[.!?;,\n]\s*)(?:how|what|why|when|where|which|who|can|could|would|should|shall|will|is|are|do|does|did|may|has|have)\b|\b(?:status|progress|update|finished|done|ready|how\s+long|eta|pause|postpone|defer|wait|not\s+now|not\s+yet|if|unless|whether|when(?:ever)?|once|until|later|maybe|perhaps|might|suppose|assuming|in\s+case|explain|describe|tutorial|guide|suggest|propose|proposal|recommend|discuss|brainstorm|plan(?:ning)?\s+to|thinking\s+(?:of|about)|considering|preview\s+only|only\s+preview|just\s+(?:preview|watch|check)|leave\s+(?:them|it)\s+as\s+is)\b|\b(?:he|she|they|someone|boss|client|colleague|you)\s+(?:said|told|asked|mentioned|wrote|suggested)\b|\balready\s+(?:merged|edited|cut|trimmed|spliced|stitched|combined)\b|\b(?:don'?t|do\s+not|never|not|no|avoid|skip|stop|cancel|hold\s+off(?:\s+on)?|without)\b[^,.;!?\n]{0,28}\b(?:edit|edits|editing|cut|cuts|cutting|trim|trimming|merge|merging|splice|splicing|stitch|stitching|concat(?:enate|enating)?|combine|combining|render|rendering|recut|re-?edit|assemble|do)\b/i;

// 句首有界线性剥离：无嵌套量词，保证所有正向句型锚定在句首祈使位并首尾闭合。
const ZH_LEAD_TOKEN = /^(?:好|好的|行|可以|ok|嗯|那|那就|现在|直接|立刻|马上|麻烦|请你?|帮我?|给我?|我要|我想|就|来|去|继续|开始|动手|重新|自动|只|仅)[\s、]*/i;
const ZH_METHOD_LEAD = /^按(?:照)?(?:(?:原|这个|原定|刚才的?|上[一]?轮的?|之前的?|上面的?|前面的?)?(?:目标|顺序|方案|要求|时间|时长)|(?:你|我|刚才|上面|前面)(?:刚才)?说的)[\s、]*/;
const ZH_CLIP_NOUN = "(?:(?:原片|素材|视频|镜头|片段)(?:\\s*\\d+)?|它们)";
const ZH_CLIP_OBJ = `(?:(?:这|那)?(?:几|两|多|全部|所有)?(?:条|段|镜|个)?(?:已有|现有)?${ZH_CLIP_NOUN}|(?:这|那)(?:几|两|多)?(?:条|段|镜|个))`;
const ZH_USE_LEAD = new RegExp(`^用(?:已有|现有|刚才|之前|这|那)?的?(?:几|两|多)?(?:条|段|镜|个)?${ZH_CLIP_NOUN}[\\s、]*`);
const ZH_TOPIC_LEAD = new RegExp(`^${ZH_CLIP_OBJ}(?:(?:和|与|跟)${ZH_CLIP_OBJ})?[\\s、]*`);
const ZH_POST_TOPIC_ADV = /^(?:直接|现在|一起|全部|都|重新|自动|开始|动手)[\s、]*/;

function stripZhLead(input: string): string {
  let current = input;
  for (let i = 0; i < 4; i++) {
    const next = current.replace(ZH_LEAD_TOKEN, "");
    if (next === current) break;
    current = next;
  }
  return current;
}

function stripZhMethodOrTopic(input: string): string {
  let current = input.replace(ZH_METHOD_LEAD, "");
  current = current.replace(ZH_USE_LEAD, "");
  if (current === input) current = current.replace(ZH_TOPIC_LEAD, "");
  return current.replace(ZH_POST_TOPIC_ADV, "");
}

const ZH_END = "(?:一下|一剪|一拼)?(?:吧|了|就行|即可|就好|哈|呀|啊)?$";
const ZH_DURATION = "\\d+(?:\\.\\d+)?\\s*(?:秒钟?|s|分钟?|帧)";
const ZH_FILM_NOUN = "(?:视频|短片|成片|版本|片子|宣传片|广告片|专题片|微电影|纪录片|导览片?|展示片|教程片?|作品|vlog)";
const ZH_RESULT_BODY = `(?:(?:一[个条段部支]|完整的?|最终的?)?\\s*(?:约|大约|大概)?\\s*${ZH_DURATION}\\s*(?:左右)?\\s*(?:的)?\\s*(?:[^,。!?;；\\n]{0,16}${ZH_FILM_NOUN})?|(?:一[个条段部支]|完整的?|最终的?)?\\s*(?:[^,。!?;；\\n]{0,10})?${ZH_FILM_NOUN})`;
const ZH_RESULT_COMPLEMENT = `(?:成片|(?:成|为|到|个|条|段|一个|一条|一段)\\s*${ZH_RESULT_BODY}|(?:出(?:来)?|个|条|段|一个|一条|一段)\\s*${ZH_DURATION}|${ZH_DURATION})`;
const ZH_CUT_PART = `(?:(?:第?[一二三四五六七八\\d]+[段镜条个]|原片\\s*\\d+)的?)?(?:(?:片头|片尾|开头|结尾|前|后|最后|最前)\\s*(?:的\\s*)?(?:${ZH_DURATION})?|${ZH_DURATION})`;
const ZH_EDIT_VERB = "(?:重新)?(?:剪辑(?:并)?(?:合并|合拼|拼接|合成)|合并|合拼|拼接|剪辑|重剪|混剪|粗剪|精剪|剪合|裁剪|裁切|合成|剪)";
const ZH_REPLACE_TARGET = `(?:这里|这儿|此处|这段|这镜|这条|这个镜头|这一段|这一镜|第?[一二三四五六七八\\d]+[镜段条个](?:的?(?:画面|镜头|视频|素材|声音|原声|音乐|配乐|字幕))?|原片\\s*\\d+|片头|片尾|开头|结尾|最后|最前|画面|镜头|背景音乐|配乐|音乐|bgm|旁白|配音|字幕|字卡|数据卡|\\d+(?:\\.\\d+)?\\s*(?:[-–~到至]\\s*\\d+(?:\\.\\d+)?\\s*)?(?:秒钟?|s|毫秒|ms)(?:处|的?(?:画面|镜头|片段))?)`;

// 交付后缀严格限定为封闭修饰词 + 具体成片名词，禁止任意文字通配，避免放行“交付方案/草稿”或单独“交付成片”。
const ZH_DELIVER_MOD = "(?:一[个条段部支版]|这[一个条段部支版]?|新|新版|最新|最终|完整|整条|高清|横屏|竖屏|方屏|1080p|720p|4k|精修|修好|改好)";
const ZH_DELIVER_TAIL = `(?:(?:并|再|然后|后)?\\s*(?:直接)?(?:交付|导出|输出|渲染出?)\\s*(?:${ZH_DELIVER_MOD}的?\\s*){0,4}${ZH_FILM_NOUN})`;
const ZH_LOCAL_REFINE_TARGET = `(?:这(?:一)?(?:镜|段|条|个镜头|个片段)|此处|这里|这儿|该(?:镜|段|镜头|片段)|第?[一二三四五六七八\\d]+[镜段条个](?:的?(?:画面|镜头|片段))?|原片\\s*\\d+|(?:片头|片尾|开头|结尾)(?:镜头|片段|画面)?|\\d+(?:\\.\\d+)?\\s*(?:[-–~到至]\\s*\\d+(?:\\.\\d+)?\\s*)?(?:秒钟?|s|毫秒|ms)(?:处|的?(?:画面|镜头|片段)))`;

const ZH_DIRECT_ACTION = new RegExp(
  `^${ZH_EDIT_VERB}(?:\\s*${ZH_CLIP_OBJ})?(?:\\s*(?:起来|在一起|到一起|好|出(?:来)?|${ZH_RESULT_COMPLEMENT}))?\\s*${ZH_END}`
  + `|^(?:完成\\s*${ZH_EDIT_VERB}(?:\\s*${ZH_CLIP_OBJ})?(?:\\s*${ZH_DELIVER_TAIL})?|${ZH_EDIT_VERB}(?:\\s*${ZH_CLIP_OBJ})?\\s*${ZH_DELIVER_TAIL})\\s*${ZH_END}`
  + `|^(?:局部)?(?:精修|返修)\\s*${ZH_LOCAL_REFINE_TARGET}\\s*${ZH_END}`
  + `|^(?:拼|合|连|串|接)(?:起来|在一起|到一起|成片|成\\s*${ZH_RESULT_BODY})\\s*${ZH_END}`
  + `|^(?:剪|裁|截)(?:成片|(?:成|到)\\s*${ZH_RESULT_BODY})\\s*${ZH_END}`
  + `|^裁短(?:到?\\s*${ZH_DURATION})?\\s*${ZH_END}`
  + `|^合成\\s*${ZH_RESULT_BODY}\\s*${ZH_END}`
  + `|^(?:用|拿|以)[^,。!?;；\\n]{1,36}?(?:替换(?:掉)?|更换|换掉)(?:\\s*${ZH_REPLACE_TARGET})?\\s*${ZH_END}`
  + `|^(?:替换|更换|换掉)\\s*${ZH_REPLACE_TARGET}(?:\\s*(?:为|成)\\s*[^,。!?;；\\n]{1,36})?\\s*${ZH_END}`
  + `|^(?:剪掉|剪去|裁掉|裁去|截掉|截取|去掉|删掉)\\s*${ZH_CUT_PART}\\s*(?:并?保留原声)?\\s*${ZH_END}`
  + `|^(?:修好|修完|改好|改完|返修好?|修复好?|修正好?)(?:后|之后|以后)?(?:直接)?(?:发(?:给)?我|给我|交(?:给)?我|出片|导出)?\\s*${ZH_END}`,
  "i",
);

const ZH_BA_ACTION = new RegExp(
  `^(?:把|将)[^,。!?;；\\n]{1,64}(?:`
  + `${ZH_EDIT_VERB}(?:\\s*(?:起来|在一起|到一起|好|出(?:来)?|${ZH_RESULT_COMPLEMENT}))?`
  + `|(?:拼|合|连|串|接|剪|裁)\\s*(?:起来|在一起|到一起|好|出(?:来)?|${ZH_RESULT_COMPLEMENT})`
  + `|(?:剪掉|剪去|裁掉|裁去|截掉|截取|裁短)`
  + `|(?:换成|替换为|替换成|改用|改为|改成|换成新)[^,。!?;；\\n]{1,36}`
  + `|(?:换掉|替换掉|更换)`
  + `)\\s*${ZH_END}`
  + `|^(?:把|将)[^,。!?;；\\n]{0,20}(?:片头|片尾|开头|结尾|前|后|最后|最前|${ZH_DURATION}|音乐|配乐|背景音乐|bgm|字幕|字卡|数据卡)[^,。!?;；\\n]{0,10}(?:去掉|删掉|移除|关闭|调大|调小|调低|调高|静音|关掉)\\s*${ZH_END}`,
  "i",
);

// 明确后期局部修改（patch / 换镜 / 接入音轨 / 字卡字幕）：基于通用中文语法位（目标+替换/增删/调音动词），不特判例句。
const ZH_TARGET_REPLACE = new RegExp(
  `^(?:${ZH_REPLACE_TARGET}\\s*)?(?:改成|改为|换成|替换为|替换成|改用|换上|换回|换用|接上|接入)\\s*(?!挺好|很好|不错|合适|好看)[^,。!?;；\\n]{1,40}\\s*${ZH_END}`,
  "i",
);
const ZH_POST_PATCH_ACTION = /^(?:(?:只|仅)?(?:换|替换)(?:画面|镜头|第?[一二三四五六七八\d]+[镜段条个](?:的?画面)?|背景音乐|配乐|音乐|bgm|字幕|字卡|数据卡)|(?:片头|片尾|开头|结尾)?(?:加|加上|添加|补加|开启|加上新|去掉|删掉|移除)(?:一张|一段|一条|个)?[^,。!?;；\n]{0,16}(?:背景音乐|配乐|音乐|bgm|字幕|字卡|数据卡)|(?:调整?|调大|调小|调低|调高|压低|降低|提高)(?:原声|背景音乐|配乐|音乐|旁白|bgm|第?[一二三四五六七八\d]+[镜段条个](?:的)?原声)?音量)/i;
const EN_POST_PATCH_CLAUSE = /^(?:(?:please|ok(?:ay)?|now|just|let'?s)\s+){0,2}(?:replace|swap|patch|add|remove|change|update|adjust|turn\s+(?:up|down)|mute)\s+(?:the\s+)?(?:picture|visuals?|video|shot\s*\d+|clip\s*\d+|music|bgm|audio|volume|gain|subtitles?|captions?|data\s*cards?|cards?)\b/i;

const ZH_SEGMENT_REF = "(?:第?[一二三四五六七八\\d]+[段镜条个]|原片\\s*\\d+|前一条|后一条|上一条|下一条)";
const ZH_TIME_RANGE = `(?:(?:前|后|开头|结尾|最后)?\\s*${ZH_DURATION}|\\d+(?:\\.\\d+)?\\s*[-–~到至]\\s*${ZH_DURATION})`;
const ZH_SEG_FIRST = `(?:${ZH_SEGMENT_REF}\\s*(?:保留|留|取|截|截取|裁|要|用)\\s*(?:全长|全部|完整|${ZH_TIME_RANGE})|(?:保留|留|取|截|截取|裁|要|用)\\s*${ZH_SEGMENT_REF}\\s*(?:全长|全部|完整|${ZH_TIME_RANGE}))`;
const ZH_SEG_NEXT = `${ZH_SEGMENT_REF}\\s*(?:保留|留|取|截|截取|裁|要|用)?\\s*(?:全长|全部|完整|${ZH_TIME_RANGE})`;
const ZH_RANGE_TAIL = `(?:[\\s,]*(?:并?保留原声|保留原音|静音|无声|合并|拼起来|(?:合并|拼)成\\s*${ZH_DURATION}))?\\s*${ZH_END}`;
const ZH_RANGE_SPLICE = new RegExp(
  `^${ZH_SEG_FIRST}[\\s,、+]*(?:再接|接着|接|拼|连|合|然后|再)?[\\s,、+]*${ZH_SEG_NEXT}${ZH_RANGE_TAIL}`
  + `|^(?:保留|留|取|截取|截出|裁出)\\s*(?:${ZH_SEGMENT_REF}|这[条段镜]|视频)?\\s*(?:(?:前|后|最后|开头|结尾)\\s*${ZH_DURATION}|\\d+(?:\\.\\d+)?\\s*[-–~到至]\\s*${ZH_DURATION})${ZH_RANGE_TAIL}`,
  "i",
);

const EN_DIRECT_CLAUSE = /^(?:(?:please|ok(?:ay)?|yes|now|go\s+ahead(?:\s+and)?|let'?s|just|only|kindly|help\s+me(?:\s+to)?|i\s+want(?:\s+you)?\s+to)\s+){0,3}(?:use\s+[^,.;!?\n]{1,36}\s+to\s+)?(?:merge|combine|stitch|splice|concat(?:enate)?|trim|cut|recut|re-?edit|edit|assemble)(?:$|\s+(?:the|these|those|both|all|them|it|into|to|together|out|off|from|first|last|intro|outro|clips?|shots?|videos?|existing|original|\d))/i;
const EN_RANGE_SPLICE = /^(?:(?:please|ok(?:ay)?|now|just|let'?s)\s+){0,2}keep\b[^.;!?\n]{0,36}\b\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?)\b[^.;!?\n]{0,36}\b(?:and|then|plus)\b[^.;!?\n]{0,36}\b(?:clip|shot|segment|part|first|second|\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?))\b/i;

export function hasExplicitFlowEditInstruction(text: string): boolean {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return false;
  const cleaned = normalized
    .replace(QUOTED_SPAN, " ")
    .replace(ZH_NO_WAIT_PERMISSION, " ")
    .replace(EN_NO_WAIT_PERMISSION, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.includes("?") || cleaned.includes("？")) return false;
  if (
    ZH_QUESTION_OR_STATUS.test(cleaned)
    || ZH_EDIT_NEGATION.test(cleaned)
    || ZH_DEFER_OR_CONDITION.test(cleaned)
    || EN_DISQUALIFIER.test(cleaned)
    || isWatchOnlyInstruction(normalized)
  ) {
    return false;
  }
  // 仅在全部整句护栏放行后剥除括号补充引用（如按钮附带的“(引用：原片 1 v1)”），避免括号里藏否定被绕过。
  const forClauses = cleaned.replace(/\([^()\n]{0,80}\)/g, " ").replace(/\s+/g, " ").trim();
  const rawSentences = forClauses.split(/(?:[。!?;；\n]+|\.(?!\d))/).map(part => part.trim()).filter(Boolean);
  // 讲解/提议/转述按句过滤（含冒号引出下一行转述块），避免多句真实剪辑指令因附带长讲解稿/人物说明里的引述而被整条误杀；
  // 单独的教学、问询、方案提议或他人转述句仍全部剔除、绝不放行。
  const REPORTED_COLON_INTRO = /(?:说|提到|提过|写着|写道|让|叫|建议|要求|原话是|转述)\s*[:：]\s*$/;
  const sentences: string[] = [];
  let skipNextReported = false;
  for (const sentence of rawSentences) {
    if (skipNextReported) {
      skipNextReported = false;
      continue;
    }
    if (ZH_META_OR_REPORTED.test(sentence)) {
      if (REPORTED_COLON_INTRO.test(sentence)) skipNextReported = true;
      continue;
    }
    sentences.push(sentence);
  }
  if (sentences.length === 0) return false;
  const activeText = sentences.join("。");
  if (hasExplicitRevisionInstruction(activeText)) {
    return true;
  }
  if (sentences.some(sentence => ZH_RANGE_SPLICE.test(stripZhLead(sentence)) || EN_RANGE_SPLICE.test(sentence))) {
    return true;
  }
  const clauses = sentences.flatMap(sentence => sentence.split(/[,]+/)).map(part => part.trim()).filter(Boolean);
  return clauses.some(clause => {
    const lead = stripZhLead(clause);
    return ZH_BA_ACTION.test(lead)
      || ZH_DIRECT_ACTION.test(stripZhMethodOrTopic(lead))
      || ZH_TARGET_REPLACE.test(lead)
      || ZH_POST_PATCH_ACTION.test(lead)
      || EN_DIRECT_CLAUSE.test(clause)
      || EN_POST_PATCH_CLAUSE.test(clause);
  });
}
