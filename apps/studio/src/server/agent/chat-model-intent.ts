import type { ModelEntry } from "../../shared/agent/generated/contracts.js";

export interface ChatModelIntent {
  // null 表示明确恢复默认。未发出指令时不产生 intent。
  name: string | null;
  persistent: boolean;
  hasTask: boolean;
}

const key = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s_-]+/gu, "");

export interface ModelLabel { modelId: string; name: string }

export function matchingModels<T extends ModelLabel>(labels: T[], name: string, exactOnly = false): T[] {
  const requested = key(name);
  const exact = labels.filter(item => key(item.modelId) === requested || key(item.name) === requested);
  if (exact.length || exactOnly || requested.length < 2 || /^[.\d]+$/.test(requested)) return exact;
  // 允许省去品牌和系列之间的版本号，保留显式版本和其他后缀。
  return labels.filter(item => [item.modelId, item.name].some(label => {
    const words = label.normalize("NFKC").toLowerCase().split(/[\s_/-]+/);
    return words.some((_, index) => {
      let prefix = "";
      for (let i = index; i < words.length && prefix.length < requested.length; i++) {
        const word = words[i]!;
        if (i === index + 1 && /^v?\d+(?:\.\d+)*$/.test(word) && !/^v?\d/.test(requested.slice(prefix.length))) continue;
        prefix += word;
      }
      return prefix === requested;
    });
  }));
}

const frame = /^(?:请你?|麻烦你?|帮我|我想|我要)?\s*(?:(仅?这一?(?:次|回|条(?:消息)?|轮)|本(?:次|条|轮))|(后面|之后|以后|后续|接下来|今后|从现在(?:开始|起)|(?:本|这个|当前)(?:会话|对话)(?:里|中)?))(?:都|就|只)?\s*,?\s*/;
const verb = /^(?:请你?|麻烦你?|我想|我要)?\s*(?:帮我)?(?:把|将)?\s*((?:文本|对话|聊天|语言|大)?模型)?\s*(切换到|切换为|切换成|切到|换到|换成|改为|改用|换用|换回|恢复|使用|用)\s*((?:文本|对话|聊天|语言|大)?模型)?\s*:?\s*/;
const mediaName = /^(?:veo|sora|flow|wanx?|seedance|seedream|kling|ltx|lyria|imagen|colab|hailuo|whisper|nano[\s-]*banana|dall[\s-]*e|elevenlabs|midjourney)(?:$|[\d\s._-])|(?:^|[\s._-])(?:tts|speech|image|video|audio|music|flow|veo|sora|lyria|imagen|colab|wanx?|seedance|seedream|kling|ltx|hailuo|whisper)(?:$|[\d\s._-])/i;
const discussion = /^(?:吗|么|呢|好吗|好不好|行吗|行不行|可以|可不可以|能|会|有什么|有哪些|有啥|有没有|是|为什么|怎么|如何|怎样|区别|对比|比较|还是|或|和|与|跟|比|时|需要|支持|多少钱|到底|合适|而非|不|别|的)/;
const quotedContent = /^(?:一词|这(?:句话?|个(?:名字|词|词语|角色|标题)|.{1,3}个字)|作为|当作|做为|(?:做|当|作|为)(?:故事)?(?:主角|标题|题目?|名字|角色|片名|开头|结尾|例子))/;

// 统一媒体创作/补拍/剪辑任务正文判别，供文本模型选型与供应商切换意图共用。
export function isMediaTaskBody(body: string): boolean {
  const task = body.replace(/^(?:来|给我|帮我|为我|请|直接|继续|先|\s)+/, "").split(/[,，。!?\n]/, 1)[0]!;
  if (/^(?:写|改写|分析|解释|总结|翻译|润色|构思|策划|设计|编写)/.test(task)) return false;
  if (/^(?:生图|出图|做图|画|绘制|配音|朗读|文生|图生|视频生成|图片生成|语音合成|唱|配乐|(?:视频|语音|配音|生图|图片|音乐)模型|会员积分|积分)/.test(task)) return true;
  if (!/^(?:生成|做|制作|渲染|合成|配|创建|出|给|为|把|将|录制?|补|补拍|补录|重拍|续拍|延展|延伸|剪|剪辑|混剪|重剪)/.test(task)) return false;
  return /(?:视频|短片|影片|原片|成片|样片|空镜|分镜|口播|镜头|图片|图像|封面|海报|插画|照片|配音|旁白|语音|人声|音频|音乐|歌曲|配乐|bgm|张.{0,12}图)(?!的?(?:脚本|文案|提示词|方案|分镜|创意|台词|标题|大纲|描述|稿))/i.test(task);
}

// 只解析本人消息开头的指令，不搜索正文、引文、素材或历史。保留原消息完整交给正常聊天路径。
export function chatModelIntent(text: string, models: () => (ModelLabel & Pick<ModelEntry, "kind">)[], catalog: ModelLabel[] = []): ChatModelIntent | null {
  const line = text.normalize("NFKC").trim();
  const scope = frame.exec(line);
  const head = verb.exec(line.slice(scope?.[0].length ?? 0));
  if (!head) return null;
  const action = head[2]!;
  const explicit = Boolean(head[1] || head[3]);
  const rest = line.slice((scope?.[0].length ?? 0) + head[0].length);
  const reset = /^(?:到)?默认(?:的)?(?:(?:文本|聊天|对话|语言)?模型)?/.exec(rest);
  if (action === "恢复" && !reset) return null;
  const switching = action !== "用" && action !== "使用";
  let name: string | null = null;
  let implicit: ModelLabel[] | undefined;
  let tail: string;
  if (reset) {
    tail = rest.slice(reset[0].length);
    if (tail && !/^[\s,。.!?？;、]|^(?:吧|来|请|帮我|继续|写|回答|重新)/.test(tail)) return null;
  } else {
    if (!rest || /^[“”"'‘’「『《(\[<>\x60]/.test(rest)
      || /^(?:视频|图片|图像|生图|语音|配音|音乐|这个|那个|当前|原来(?:的)?|之前(?:的)?)(?:大?模型|生成)/.test(rest)) return null;
    const entries = models();
    // 先取完整拉丁型号，不能把未适配的 "-pro" 或版本后缀丢掉后命中较短的已知 ID。
    const latin = /^[a-z0-9][a-z0-9_.+:/-]*(?:[ \t]+[a-z0-9][a-z0-9_.+:/-]*)*/i.exec(rest)?.[0].replace(/[.:]+$/, "");
    const lower = rest.toLowerCase();
    const label = entries.flatMap(item => [item.name, item.modelId]).map(value => value.normalize("NFKC"))
      .filter(name => lower.startsWith(name.toLowerCase()))
      .sort((a, b) => b.length - a.length)[0];
    name = label && label.length > (latin?.length ?? 0) ? label : latin ?? null;
    if (!name) {
      if (!explicit && !/^[\p{Script=Han}]{1,16}(?:大?模型|[0-9])/u.test(rest)) return null;
      name = rest.split(/[\s,。!?？;]|帮我|给我|来写|写|生成/u, 1)[0]!;
    }
    if (!name) return null;
    const suffix = rest.slice(name.length).trimStart();
    tail = suffix.replace(/^(?:这个|这款)?(?:文本|聊天|对话|语言|大)?模型/, "");
    const exact = matchingModels(entries, name, true);
    if (exact.some(item => item.kind !== "text") || (!exact.length && mediaName.test(name))) return null;
    if (!explicit && tail === suffix && !name.endsWith("模型") && !exact.length) {
      implicit = entries.filter(item => item.kind === "text");
    }
  }
  const rawTail = tail.trim();
  const hasClauseSeparator = /^[,，;；。\n]|^(?:然后|再|并|并且|接着|随后)\s*/u.test(rawTail);
  const body = rawTail.replace(/^[,，、;:；。!.]+\s*/, "");
  // 显式点名文本模型或“切换到 X，……”明确分句组合指令，允许后续承接媒体创作任务；
  // 隐式“用 X 生成视频/配音”仍交原聊天，绝不把媒体点名误当聊天换模。
  const explicitSwitchWithTask = explicit || (switching && hasClauseSeparator);
  if (discussion.test(body) || quotedContent.test(body) || (!explicitSwitchWithTask && isMediaTaskBody(body))) return null;
  // 选型否定和反问可以跨行。引文、冒号后的正文和明确委托的下一行不参与判断，保留 16:9 等比例。
  const unquoted = body.replace(/“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"]*"|'[^']*'/g, "")
    .split(/(?<!\d):/, 1)[0]!;
  const delegated = /^(?:请|帮我|给我)?(?:回答|翻译|解释)(?!\?)/.test(unquoted);
  const instruction = (delegated ? unquoted.split("\n", 1)[0]! : unquoted).trimEnd();
  if (/(?:别|不(?:要|用|必)?)(?:切换|换)(?:模型|了|吧|[\s,。.!?;]|$)/.test(instruction)) return null;
  if (/吗|会不会|能不能|可不可以|好不好|行不行|(?:怎么样|如何|么|呢)[。!]*$/.test(instruction)) return null;
  if (instruction.includes("?") && !delegated) return null;
  const hasTask = !/^(?:吧|好了|就行|即可|就好|(?:以后|后面|接下来)都用它)?[。.!]*$/.test(body);
  // 未明说“模型”时也要有型号依据。纯切换可凭已知系列识别未知后缀，带任务时仍要求版本号。
  if (name && implicit) {
    const labels = [...implicit, ...catalog];
    const [, family, version] = /^([a-z][a-z0-9]*)[\s_-]+(v?\d)?/.exec(name.toLowerCase()) ?? [];
    const knownFamily = family && (version || (switching && !hasTask))
      && labels.some(item => item.modelId.toLowerCase().startsWith(family + "-"));
    if (!knownFamily && !matchingModels(labels, name).length) return null;
  }
  return { name, persistent: !scope?.[1] && (Boolean(scope?.[2]) || switching || !hasTask), hasTask };
}
