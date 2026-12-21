import { Type, type TSchema } from "@earendil-works/pi-ai";
import type {
  ContentSource,
  MediaContent,
  MessageReferences,
  OrderedConcatSegmentIds,
  ToolRenderProject,
  UploadAttachment,
} from "../../shared/agent/generated/contracts.js";
import type { RequestContext } from "../../shared/agent/ports.js";
import { getArtifactRow, getRevisionRow, rowToArtifactRevision } from "./artifact-store.js";
import {
  getConversation,
  lookupCommandReceipt,
  projectBoundContinueContext,
  type MessageRow,
  type RequestRow,
} from "./conversation-store.js";
import { stmt, type AgentDatabase } from "./db.js";
import {
  isContinuationCancelOrDefer,
  isExplicitStopOrCancel,
  stripQuoted,
} from "./director/delegation-intent.js";
import {
  assessCandidateReviewIntent,
  assessMediaReadIntent,
  isWatchOnlyInstruction,
  removeReportedClauses,
} from "./director/review-intent.js";
import { resolveAttachedUploadScope } from "./director/shot-selection.js";
import { AgentToolError } from "./errors.js";
import type { RenderDeliveryStatus } from "./fast-turn-controls.js";
import { hasExtendedInstructionFacts, readInstructionFacts } from "./instruction-facts.js";
import { snapshotFor, type RunRow } from "./production-store.js";
import { classifyRenderWaitIntent } from "./render-wait-intent.js";
import { MAX_RENDER_OPERATION_INPUTS } from "./subtitle-shortcut.js";
import type { TurnAuthorizationGuidance } from "./turn-context.js";
import { digestOf, newAgentId } from "./util.js";
import { validatorFor } from "./validate.js";

export const SAVE_ORDERED_CUT_PLAN_TOOL_NAME = "save_ordered_cut_plan" as const;
export const EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME = "execute_ordered_cut_plan" as const;

export const ORDERED_CUT_EXEC_RECEIPT_OP = "orderedCutPlanExec" as const;
export const ORDERED_CUT_WORK_RECEIPT_OP = "orderedCutPlanWork" as const;

export type OrderedCutDomain = "ordered_cut_plan" | "ordered_cut_execute";

export const ORDERED_CUT_TOOLS: Readonly<Record<OrderedCutDomain, readonly string[]>> = {
  ordered_cut_plan: ["read_artifact", SAVE_ORDERED_CUT_PLAN_TOOL_NAME],
  ordered_cut_execute: [EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME],
};

/** 片段上限严格对齐现有本地拼接契约上限（ordered_concat / LocalRenderOperation.inputs 均为 24）。 */
export const MIN_ORDERED_CUT_CLIPS = 2;
export const MAX_ORDERED_CUT_CLIPS = MAX_RENDER_OPERATION_INPUTS;
export const MAX_ORDERED_CUT_TOTAL_DURATION_MS = 120_000;

const ALLOWED_VIDEO_MIMES = new Set<string>(["video/mp4", "video/webm", "video/quicktime"]);
const validateToolRenderProject = validatorFor("ToolRenderProject");

export interface ToolSaveOrderedCutPlanClip {
  tag: string;
  description: string;
}

export interface ToolSaveOrderedCutPlan {
  title?: string;
  summary?: string;
  clips: ToolSaveOrderedCutPlanClip[];
}

export interface ToolExecuteOrderedCutPlan {
  planId: string;
}

export const SAVE_ORDERED_CUT_PLAN_PARAMETERS: TSchema = Type.Unsafe<ToolSaveOrderedCutPlan>({
  type: "object",
  additionalProperties: false,
  required: ["clips"],
  properties: {
    title: { type: "string", minLength: 1, maxLength: 80 },
    summary: {
      type: "string",
      minLength: 1,
      maxLength: 400,
      description: "可选兼容字段，默认省略；勿复述总时长或顺序规格。",
    },
    clips: {
      type: "array",
      minItems: MIN_ORDERED_CUT_CLIPS,
      maxItems: MAX_ORDERED_CUT_CLIPS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["tag", "description"],
        properties: {
          tag: { type: "string", pattern: "^clip_[1-9][0-9]?$" },
          description: {
            type: "string",
            minLength: 2,
            maxLength: 300,
            description: "仅写画面主体、特征/动作方向与选镜理由；勿写序号、“第N段”、起止时段、保留时长或 clip_N。",
          },
        },
      },
    },
  },
});

export const EXECUTE_ORDERED_CUT_PLAN_PARAMETERS: TSchema = Type.Unsafe<ToolExecuteOrderedCutPlan>({
  type: "object",
  additionalProperties: false,
  required: ["planId"],
  properties: {
    planId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$" },
  },
});

export interface VerifiedUploadClip {
  tag: string;
  uploadIndex: number;
  artifactId: string;
  revisionId: string;
  digest: string;
  blobId: string;
  durationMs: number;
  mimeType: MediaContent["mimeType"];
}

export interface PersistedOrderedCutClip extends VerifiedUploadClip {
  orderIndex: number;
  description: string;
  inspectedFrameCount: number;
}

export interface PersistedOrderedCutPlan {
  version: 1;
  planId: string;
  ownerId: string;
  conversationId: string;
  sourceRequestId: string;
  sourceMessageId: string;
  sourceMessageSeq: number;
  maxArtifactSeqAtPlan: number;
  maxRunSeqAtPlan: number;
  /** 首轮用户原话中提取的规范化顺序要求子句（如 ["冷色在前","暖色在后"]），用于次轮等价复述比对，不做模糊打分。 */
  sourceOrderClauses: string[];
  title: string;
  summary: string | null;
  assembly: "ordered_concat";
  audioMode: "none";
  clips: PersistedOrderedCutClip[];
  totalDurationMs: number;
  planDigest: string;
  createdAt: string;
}

export interface OrderedCutPlanResolution {
  domain: "ordered_cut_plan";
  requestId: string;
  messageId: string;
  uploads: VerifiedUploadClip[];
  fastFinishEligible: true;
  hint: string;
}

export interface OrderedCutExecuteResolution {
  domain: "ordered_cut_execute";
  requestId: string;
  messageId: string;
  plan: PersistedOrderedCutPlan;
  /** false 时表示方案已失效/撤回/改序冲突，仍在受限域以零渲染工具收口说明，严禁静默绕回普通工具错剪。 */
  canExecute: boolean;
  blockedReason: string | null;
  fastFinishEligible: boolean;
  hint: string;
}

export type OrderedCutResolution = OrderedCutPlanResolution | OrderedCutExecuteResolution;

export interface InspectedOrderedCutSource {
  tag: string;
  artifactId: string;
  revisionId: string;
  digest: string;
  frameCount: number;
}

export function orderedCutSourceKey(artifactId: string, revisionId: string): string {
  return `${artifactId}:${revisionId}`;
}

export function computeOrderedCutPlanDigest(plan: {
  ownerId: string;
  conversationId: string;
  sourceMessageId: string;
  sourceOrderClauses: readonly string[];
  assembly: "ordered_concat";
  audioMode: "none";
  clips: ReadonlyArray<Pick<PersistedOrderedCutClip, "orderIndex" | "tag" | "artifactId" | "revisionId" | "digest" | "blobId" | "durationMs" | "description">>;
}): string {
  return digestOf({
    v: 1,
    ownerId: plan.ownerId,
    conversationId: plan.conversationId,
    sourceMessageId: plan.sourceMessageId,
    sourceOrderClauses: plan.sourceOrderClauses,
    assembly: plan.assembly,
    audioMode: plan.audioMode,
    clips: plan.clips.map(clip => ({
      orderIndex: clip.orderIndex,
      tag: clip.tag,
      artifactId: clip.artifactId,
      revisionId: clip.revisionId,
      digest: clip.digest,
      blobId: clip.blobId,
      durationMs: clip.durationMs,
      description: clip.description,
    })),
  });
}

// —— 精简路由与冲突边界（复用既有 review-intent / delegation-intent / render-wait-intent / instruction-facts） ——

const CLAUSE_SPLIT_RE = /[，,。！？!?;；\n]+|\.(?!\d)/u;
const QUESTION_OR_EXTRA_RE =
  /[?？]|(?:吗|(?<![这那怎什多])么(?=$|[\s，,。!；;])|为什么|为啥|为何|怎么|如何|怎样|能不能|可不可以|要不要|是否|顺便|另外|请问|推荐|建议|评分|打分|聊聊|讨论|\/skill:|技能|\bskill\b)/iu;
const NEGATION_PREFIX_RE =
  /^(?:这次|这轮|本次|本轮|最后|最终|中间|全片|整条|成片)?(?:请|麻烦)?(?:不要|不用|不必|无需|无须|别|勿|禁|禁止|不再|不(?:加|带|含|使用|用|要|做|生成|添加|保留|需要|改|换|调|裁|剪掉|变速|加速|减速|配)|无|没有|don'?t|do\s+not|without|no\s+)/iu;
const NEGATION_PIVOT_RE = /(?:但|不过|而是|然后|接着|再|\bthen\b|\bbut\b)/iu;
const INLINE_NEGATED_TRACK_RE =
  /(?:且|并|同时)?(?:不要|不用|不必|无需|无须|别|勿|禁|禁止|不(?:加|带|含|使用|用|要|做|生成|添加|保留|配)|无|没有)(?:任何)?(?:字幕|台词|对白|转写|配乐|音乐|配音|旁白|人声|原声|声音|音轨|音频|转场|滤镜|特效|新素材|新镜头|其他素材|额外素材|片头|片尾|贴片|贴图|水印|bgm)(?:[、和与及或/](?:任何)?(?:字幕|台词|对白|转写|配乐|音乐|配音|旁白|人声|原声|声音|音轨|音频|转场|滤镜|特效|新素材|新镜头|其他素材|额外素材|片头|片尾|贴片|贴图|水印|bgm))*/giu;
const POSITIVE_OUT_OF_SCOPE_RE =
  /(?:字幕|台词|对白|转写|配乐|音乐|配音|旁白|朗读|人声|保留原声|留原声|有声|转场|淡入|淡出|叠化|滤镜|特效|加速|减速|慢放|快放|倍速|变速|裁切|裁剪|裁成|裁掉|切掉|删掉|删除|片头|片尾|贴片|贴图|画中画|花字|字卡|文字卡|封面|搜索|找素材|作品库|补镜|新素材|新镜头|生成(?:新|视频|画面|图片|配音|配乐|音乐)|代码|工程|bgm|\b(?:subtitles?|captions?|music|voiceover|narration|dub|preserve\s+audio|transitions?|fade|dissolve|speed|slow\s*mo|trim|crop|overlay|stock|library|code\s+project)\b)/iu;
const ONLY_EXISTING_MATERIAL_RE = /^(?:仅|只)(?:用|使用|采用)?(?:现有|已有|本轮|本次|刚上传|上传)(?:的)?素材$/u;
const SUBSET_PICK_RE = /(?:只选|只挑|挑[选出]?(?:其中|几|一|两|三)|只用其中|去掉其中|舍弃|淘汰|删掉其中|不要其中)/u;

const CONCAT_INTENT_RE = /(?:拼(?:成|接|合|在一起|起来)|合并|连(?:接|起来)|串(?:联|起来)|硬切|直切|\b(?:concat(?:enate)?|stitch|merge|join|hard[\s-]?cut)\b)/iu;
const FULL_ORIGINAL_RE = /(?:原速|原长|完整(?:保留)?|全长|整段|整条|各保留|每段(?:均|都)?(?:按原速)?(?:完整)?保留|\b(?:original\s+speed|full[\s-]?length|full\s+clips?|untrimmed|1x)\b)/iu;
const HARD_CUT_RE = /(?:硬切|直切|直接切|无转场|不要?转场|\b(?:hard[\s-]?cut|direct\s+cut|no\s+transitions?)\b)/iu;
const SILENT_RE = /(?:无声|静音|去掉?(?:声音|原声|音轨|音频)|不要?(?:声音|音轨|音频|原声)|\b(?:silent|mute(?:d)?|no\s+audio|without\s+audio)\b)/iu;

const TOTAL_DUR_RE = /(?:拼成|合并成|剪成|合成|交付|输出|导出|成片|总长|总时长)[^，,。！？!?;；\n]{0,14}?(\d+(?:\.\d+)?)\s*(?:秒钟?|s(?![A-Za-z0-9_]))/giu;
const CLIP_DUR_RE = /(?:各|各自|每段|每条|每个(?:片段|短片|镜头)?)(?:均|都)?(?:按原速)?(?:完整)?(?:保留|留住|维持|保持|裁成|剪成)?[^，,。！？!?;；\n]{0,8}?(\d+(?:\.\d+)?)\s*(?:秒钟?|s(?![A-Za-z0-9_]))/giu;
const PLAN_DURATION_TOLERANCE_MS = 700;
const CONFIRM_DURATION_TOLERANCE_MS = 250;

/**
 * 仅识别明确引用既有剪辑方案的执行/确认/拒绝/冲突附言（含“按这个方案/确认这个方案/不要按这个方案/就这样剪/as planned”等），
 * 不匹配“新方案”或未引用旧方案的独立剪辑/裁切/调序/改片头指令。
 */
const PLAN_REFERENCE_RE =
  /(?:(?:按|照|依|用)(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|既定(?:的)?|刚才(?:的)?|前面(?:的)?|你(?:给|说|写)(?:的)?)?(?:剪辑)?方案|(?:确认|同意|认可|采纳|执行|取消|撤回|放弃|作废|不按|不要按|别按|不要用|别用|不用)(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|既定(?:的)?|刚才(?:的)?|剪辑)?方案|(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|刚才(?:的)?)(?:剪辑)?方案(?:不(?:要|用|剪|行|对)|别剪|算了|取消|撤回|作废|没问题|可以|行|确认|同意)|(?:不|不要|别)?(?:就(?:按|照)?这样|照这样|按这样|按原样|按原顺序|按刚才(?:那样|说的)?|按上面(?:那样|说的)?)(?:来|去)?(?:直接|现在|立刻|马上)?(?:继续|开始)?(?:剪辑|剪|拼接|拼|硬切|切|渲染|出片|导出|交付|本地剪辑|执行)|(?:不|不要|别)?(?:按|照)(?:这个|这版)(?:直接|现在|立刻|马上)?(?:继续|开始)?(?:剪辑|剪|拼接|拼|硬切|切|渲染|出片|导出|交付|本地剪辑|执行)|\b(?:as\s+planned|with\s+(?:this|the)\s+plan|(?:confirm|approve|accept|execute|cancel|abort|reject)\s+(?:this|the)\s+plan)\b)/iu;
const NEGATED_DELIVERY_OR_CUT_RE =
  /(?:不给|别给|不要给|别剪|不要剪|不剪了|别渲染|不要渲染|别出片|不要出片|别交付|不要交付|别按|不要按|不按(?:这个|该|上面|上述|原)?方案|取消(?:这个|该|上面|上述|原)?方案|撤回(?:这个|该|上面|上述|原)?方案|\b(?:do\s+not|don'?t|cancel|abort|stop)\b[^.!?\n]{0,24}\b(?:cut|render|deliver|plan|proceed)\b)/iu;
const REFUSAL_CUT_CLAUSE_RE =
  /^(?:(?:这次|这轮|本次|本轮|今天|目前|当前)?(?:先|暂|暂时|还是|那|那就)?\s*)?(?:(?:请|麻烦)?(?:不要|不用|不想|别|勿|不给|别给|不要给|不再|不|取消|撤回|停止|暂停|中止)(?:再)?(?:按(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|既定(?:的)?|刚才(?:的)?|前面(?:的)?)?(?:剪辑)?方案)?(?:去|来)?(?:继续|开始|帮我|给我)?(?:做)?(?:剪辑|剪|拼接|拼|硬切|渲染|出片|导出|交付|本地剪辑|执行)|(?:不|别|不要|不用)(?:按(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|既定(?:的)?|刚才(?:的)?|前面(?:的)?)?(?:剪辑)?方案)|(?:取消|撤回|放弃|作废)(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|刚才(?:的)?|剪辑)?方案|(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|刚才(?:的)?)(?:剪辑)?方案(?:不要了|不用了|别剪了|不剪了|算了|取消|撤回|作废)|\b(?:(?:please\s+)?(?:do\s+not|don'?t|stop|cancel|abort)\b(?:\s+(?:the|this))?\s+(?:cut(?:ting)?|concat(?:enat(?:e|ing))?|stitch(?:ing)?|render(?:ing)?|deliver(?:y|ing)?|export(?:ing)?|plan)(?:\s+(?:it|now|yet|as\s+planned|with\s+(?:this|the)\s+plan))?))(?:\s*(?:吧|了|哈|啊|哦|呢))?$/iu;
const PURE_STOP_OR_DEFER_CLAUSE_RE =
  /^(?:算了|罢了|停|停一下|停手|先停|先停一下|先停手|暂停|暂停一下|等等|先等等|等一下|先等一下|稍等|稍等一下|先不用|不用了|不要了|先不要|不做了|先不做了|先不弄了|先这样|先这样吧|先搁着|先放着|先放一放|暂缓|暂时不用|暂时不做了|取消|取消吧|撤回|撤回吧|作废|我再想想|等我再想想|再想想|回头再说|等会儿再说|等会再说|晚点再说|行了|好了|没事了|没关系|谢谢|\b(?:never\s*mind|cancel|abort|stop|wait|hold\s+on|not\s+now|skip\s+it|forget\s+it|leave\s+it)\b)(?:\s*(?:吧|了|哈|啊|哦|呢))?$/iu;
const EXPLICIT_REORDER_OR_CHANGE_RE =
  /(?:不过|但是|(?<![不])但(?!是?无)|可是|只是|除了|调换|互换|对调|反过来|倒过来|颠倒|反转|换(?:一下|个|成|为)?|改(?:一下|个|成|为|换|动|变)?|调整|挪|移到|先等|等等|不要了|去掉|删掉|裁|剪掉|\b(?:but|however|except|instead|swap|reverse|flip|invert|switch|change|modify|adjust|remove|drop|wait)\b)/iu;

// —— 窄白名单确认子句文法：确认轮每条非空子句都必须完全匹配以下之一，任何未识别残留一律 fail-closed 拒剪 ——

const PURE_ACK_CLAUSE_RE =
  /^(?:好的?|行|嗯|可以|同意|确认(?:了|无误)?|没问题|ok(?:ay)?|yes|sure|confirm(?:ed)?|approv(?:e|ed)|looks\s+good)$/iu;

/** 仅匹配明确引用并确认执行旧方案的子句（不含无方案指代的独立剪辑/渲染/导出指令）。 */
const CONFIRM_ACTION_CLAUSE_RE =
  /^(?:(?:请|麻烦)?(?:好的?|行|嗯|可以|同意|确认(?:了|无误)?|没问题|那|那就)?\s*)?(?:(?:请|麻烦)?(?:现在|直接|立刻|马上|就)?(?:按|照|依|用)(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|既定(?:的)?|刚才(?:的)?|前面(?:的)?|你(?:给|说|写)(?:的)?)?(?:剪辑)?方案(?:来|去)?(?:直接|现在|立刻|马上)?(?:(?:继续|开始)?(?:剪辑|剪|拼接|拼|硬切|切|渲染|出片|导出|交付|本地剪辑|执行|处理|做)|继续|开始)|(?:确认|同意)(?:这个|这版|该|上面(?:的)?|上述(?:的)?|原(?:来)?(?:的)?|既定(?:的)?|刚才(?:的)?|剪辑)?方案|(?:确认|同意|可以|好的?|行|没问题)(?:了|无误)?\s*(?:直接|现在|立刻|马上|就)?(?:就(?:按|照)?这样|照这样|按这样|按这个|照这个|按这版|按原顺序|按原样)(?:继续|开始|帮我|给我)?(?:剪辑|剪|拼接|拼|硬切|渲染|出片|导出|交付|本地剪辑|执行)|(?:就(?:按|照)?这样|照这样|按这样|按这个|照这个|按这版|按原顺序|按原样)(?:直接|现在|立刻|马上)?(?:继续|开始)?(?:剪辑|剪|拼接|拼|硬切|渲染|出片|导出|交付|本地剪辑|执行)|\b(?:confirm(?:ed)?|approved?|go\s+ahead|proceed)\b(?:\s+(?:and\s+)?(?:cut|concat(?:enate)?|stitch|render|deliver|export)(?:\s+and\s+(?:cut|concat(?:enate)?|stitch|render|deliver|export))?)?\s+(?:as\s+planned|with\s+(?:this|the)\s+plan)|\b(?:confirm(?:ed)?|approved?)\s+(?:this|the)\s+plan\b|\b(?:cut|concat(?:enate)?|stitch|render|deliver|export)(?:\s+(?:and\s+(?:cut|concat(?:enate)?|stitch|render|deliver|export))?)?(?:\s+(?:a\s+)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?\s+)?(?:silent\s+)?mp4)?\s+(?:locally\s+)?(?:as\s+planned|with\s+(?:this|the)\s+plan))(?:\s*(?:吧|了))?$/iu;

/** 仅作确认轮中伴随的交付方式复述子句（如“现在用本地剪辑和渲染交付一条 6 秒的无声 MP4”），本身不单独构成方案确认。 */
const RESTATE_DELIVERY_ACTION_CLAUSE_RE =
  /^(?:(?:现在|直接|立刻|马上)?(?:请|麻烦)?(?:帮我|给我)?(?:用|使用|走)?(?:本地)?(?:剪辑(?:[和与并]渲染)?|渲染|拼接|硬切)(?:[并和与]?(?:渲染|交付|输出|导出))?(?:\s*(?:一?[条个份])?\s*(?:(\d+(?:\.\d+)?)\s*(?:秒钟?|s)\s*(?:的)?)?\s*(?:(?:无声|静音)(?:的)?)?\s*(?:mp4|视频|成片|短片))?|(?:请|麻烦)?(?:现在|直接)?(?:交付|输出|导出)\s*(?:一?[条个份])?\s*(?:(\d+(?:\.\d+)?)\s*(?:秒钟?|s)\s*(?:的)?)?\s*(?:(?:无声|静音)(?:的)?)?\s*(?:mp4|视频|成片|短片))(?:\s*(?:吧|了))?$/iu;

const RESTATE_PER_CLIP_CLAUSE_RE =
  /^(?:每段|各|各自|两段|全部|所有(?:片段|短片)?)(?:均|都)?(?:按)?(?:原速)?(?:完整)?(?:保留|留住)(?:原速|原长|完整|全长)?(?:\s*(\d+(?:\.\d+)?)\s*(?:秒钟?|s))?$|^(?:full\s+original\s+speed|original\s+speed|full\s+clips?)(?:\s+(\d+(?:\.\d+)?)\s*s(?:\s+each)?)?$/iu;

const RESTATE_HARD_CUT_CLAUSE_RE =
  /^(?:中间|段间|拼接处|衔接处)?(?:直接)?(?:硬切|直切|无转场|不加转场|不要转场)$|^(?:direct\s+)?(?:hard[\s-]?cut|no\s+transitions?)$/iu;

const RESTATE_NO_EXTRA_CLAUSE_RE =
  /^(?:(?:仅|只)(?:用|使用|采用)?(?:现有|已有|本轮|本次|刚上传|上传)(?:的)?素材|(?:请|麻烦)?(?:不要|不用|不必|无需|无须|别|勿|不)(?:加|添加|带|含|使用|用|配|生成)(?:任何)?(?:字幕|台词|对白|配乐|音乐|配音|旁白|原声|声音|音轨|音频|转场|特效|滤镜|新素材|新镜头|其他素材|额外素材|片头|片尾|bgm)(?:[、和与及或/](?:任何)?(?:字幕|台词|对白|配乐|音乐|配音|旁白|原声|声音|音轨|音频|转场|特效|滤镜|新素材|新镜头|其他素材|额外素材|片头|片尾|bgm))*|(?:最后|最终)?(?:输出|交付|做成)?\s*(?:一?[条个份])?\s*(?:(\d+(?:\.\d+)?)\s*(?:秒钟?|s)\s*(?:的)?)?\s*(?:无声|静音)(?:的)?\s*(?:mp4|视频|成片|短片)?|\b(?:use\s+existing\s+(?:clips?|materials?)\s+only|silent\s+mp4|no\s+(?:subtitles?|captions?|music|audio|voiceover|new\s+materials?)(?:\s*(?:,|or|and)\s*(?:subtitles?|captions?|music|audio|voiceover|new\s+materials?))*)\b)$/iu;

const SOURCE_ORDER_CLAUSE_SIGNAL_RE =
  /(?:在[前先]|在后|第\s*[一二三四五六七八九十\d]+\s*[段条个镜]|顺序|\b(?:first|second|third|last|before|after)\b)/iu;
const SOURCE_ORDER_CLAUSE_EXCLUDE_RE =
  /(?:看|关键帧|方案|确认|等|渲染|交付|剪辑|硬切|原速|完整|保留|无声|静音|不要|不加|不用|现有素材|mp4|拼成|\b(?:inspect|keyframe|plan|confirm|wait|render|deliver|silent|hard\s*cut|original\s*speed)\b)/iu;

function normalizeOrderClause(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/\s+/g, "").replace(/[的]/g, "");
}

/** 从首轮用户原话提取明确顺序约束子句并随方案持久化，供次轮等价复述精确比对（不依赖模型改写措辞）。 */
export function extractSourceOrderClauses(sourceText: string): string[] {
  const out = new Set<string>();
  for (const clause of activeClausesOf(sourceText)) {
    if (SOURCE_ORDER_CLAUSE_EXCLUDE_RE.test(clause)) continue;
    if (!SOURCE_ORDER_CLAUSE_SIGNAL_RE.test(clause)) continue;
    const norm = normalizeOrderClause(clause);
    if (norm.length >= 2 && norm.length <= 40) out.add(norm);
    // 同步拆开无逗号连写形式（如“冷色在前暖色在后”）
    const pair = /^([^，,]{1,16}?在[前先])([^，,]{1,16}?在后)$/u.exec(clause);
    if (pair) {
      out.add(normalizeOrderClause(pair[1]!));
      out.add(normalizeOrderClause(pair[2]!));
    }
  }
  return [...out];
}

function activeClausesOf(text: string): string[] {
  const cleaned = removeReportedClauses(stripQuoted(text.normalize("NFKC").trim()));
  return cleaned ? cleaned.split(CLAUSE_SPLIT_RE).map(c => c.trim()).filter(Boolean) : [];
}

function isPureNegationClause(clause: string): boolean {
  return NEGATION_PREFIX_RE.test(clause) && !NEGATION_PIVOT_RE.test(clause);
}

function hasPositiveOutOfScope(clauses: readonly string[]): boolean {
  for (const clause of clauses) {
    if (ONLY_EXISTING_MATERIAL_RE.test(clause) || isPureNegationClause(clause)) continue;
    const stripped = NEGATION_PIVOT_RE.test(clause)
      ? clause.replace(/(?:无声|静音)/gu, "")
      : clause.replace(/(?:无声|静音)/gu, "").replace(INLINE_NEGATED_TRACK_RE, "");
    if (POSITIVE_OUT_OF_SCOPE_RE.test(stripped)) return true;
  }
  return false;
}

function durationsMatchPlan(
  clauses: readonly string[],
  clipDurationsMs: readonly number[],
  toleranceMs = PLAN_DURATION_TOLERANCE_MS,
): boolean {
  const totalMs = clipDurationsMs.reduce((sum, ms) => sum + ms, 0);
  for (const clause of clauses) {
    if (isPureNegationClause(clause)) continue;
    for (const m of clause.matchAll(TOTAL_DUR_RE)) {
      const sec = Number(m[1]);
      if (!Number.isFinite(sec) || sec <= 0 || Math.abs(sec * 1000 - totalMs) > toleranceMs) return false;
    }
    for (const m of clause.matchAll(CLIP_DUR_RE)) {
      const sec = Number(m[1]);
      if (!Number.isFinite(sec) || sec <= 0 || clipDurationsMs.some(ms => Math.abs(sec * 1000 - ms) > toleranceMs)) {
        return false;
      }
    }
  }
  return true;
}

/** 保守判定首轮请求是否明确属于「同轮多上传 + 看关键帧 + 先给顺序方案等确认 + 整段原速无声硬切」。 */
export function assessOrderedCutPlanRoute(
  text: string,
  uploads: ReadonlyArray<{ durationMs?: number | null }>,
): boolean {
  if (uploads.length < MIN_ORDERED_CUT_CLIPS || uploads.length > MAX_ORDERED_CUT_CLIPS) return false;
  const durations: number[] = [];
  for (const up of uploads) {
    if (typeof up.durationMs !== "number" || !Number.isFinite(up.durationMs) || up.durationMs <= 0) return false;
    durations.push(up.durationMs);
  }
  const totalMs = durations.reduce((sum, ms) => sum + ms, 0);
  if (totalMs <= 0 || totalMs > MAX_ORDERED_CUT_TOTAL_DURATION_MS) return false;

  const normalized = text.normalize("NFKC").trim();
  if (!normalized || isExplicitStopOrCancel(normalized) || isWatchOnlyInstruction(normalized)) return false;
  if (classifyRenderWaitIntent(normalized).kind !== "general") return false;

  const videoRead = assessMediaReadIntent(normalized, "video");
  if (
    !videoRead.requested
    || videoRead.restricted
    || videoRead.ambiguousTime
    || videoRead.watchOnly
    || !videoRead.confirmFirst
    || videoRead.allowedTimesMs.length > 0
    || videoRead.allowedRangesMs.length > 0
    || videoRead.mentionedVersions.length > 0
  ) {
    return false;
  }
  if (assessMediaReadIntent(normalized, "subtitles").requested) return false;
  const candRead = assessCandidateReviewIntent(normalized);
  if (candRead.restricted || candRead.visualAllowed || candRead.transcriptAllowed) return false;

  const active = removeReportedClauses(stripQuoted(normalized));
  if (!active || QUESTION_OR_EXTRA_RE.test(active) || SUBSET_PICK_RE.test(active)) return false;
  const clauses = activeClausesOf(normalized);
  if (clauses.length === 0 || hasPositiveOutOfScope(clauses)) return false;
  if (!CONCAT_INTENT_RE.test(active) || !FULL_ORIGINAL_RE.test(active) || !HARD_CUT_RE.test(active) || !SILENT_RE.test(active)) {
    return false;
  }
  return durationsMatchPlan(clauses, durations);
}

type CandidateMessageFields = Pick<
  MessageRow,
  | "role"
  | "kind"
  | "text"
  | "target_json"
  | "feedback_json"
  | "review_context_json"
  | "review_confirmation_json"
  | "uploads_json"
  | "library_selections_json"
  | "references_json"
  | "instruction_facts_json"
>;

function parseSafeArray<T>(raw: string | null): T[] | null {
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

function parseSafeRefs(raw: string): Partial<MessageReferences> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Partial<MessageReferences>) : null;
  } catch {
    return null;
  }
}

function cleanMessageEnvelope(message: CandidateMessageFields) {
  if (
    message.role !== "user"
    || message.kind !== "chat"
    || message.target_json !== null
    || message.feedback_json !== null
    || message.review_context_json !== null
    || message.review_confirmation_json !== null
  ) {
    return null;
  }
  const uploads = parseSafeArray<UploadAttachment>(message.uploads_json);
  const libs = parseSafeArray<unknown>(message.library_selections_json);
  const refs = parseSafeRefs(message.references_json);
  if (
    !uploads || !libs || !refs
    || libs.length > 0
    || (refs.proposalIds?.length ?? 0) > 0
    || (refs.runIds?.length ?? 0) > 0
    || (refs.materialBatchIds?.length ?? 0) > 0
  ) {
    return null;
  }
  return { uploads, refs };
}

/** 零数据库查询首轮预筛。 */
export function isOrderedCutPlanCandidateMessage(message: CandidateMessageFields): boolean {
  const env = cleanMessageEnvelope(message);
  if (!env || env.uploads.length < MIN_ORDERED_CUT_CLIPS || env.uploads.length > MAX_ORDERED_CUT_CLIPS) return false;
  const uploadKeys = new Set<string>();
  for (const up of env.uploads) {
    if (
      !up?.source?.artifactId || !up.source.revisionId || typeof up.blobId !== "string" || !up.blobId
      || typeof up.mimeType !== "string" || !ALLOWED_VIDEO_MIMES.has(up.mimeType)
      || typeof up.durationMs !== "number" || !Number.isFinite(up.durationMs) || up.durationMs <= 0
    ) {
      return false;
    }
    const key = orderedCutSourceKey(up.source.artifactId, up.source.revisionId);
    if (uploadKeys.has(key)) return false;
    uploadKeys.add(key);
  }
  if ((env.refs.artifacts ?? []).some(ref => !uploadKeys.has(orderedCutSourceKey(ref.artifactId, ref.revisionId)))) {
    return false;
  }
  const facts = readInstructionFacts(message);
  if (!facts || facts.delegated || facts.requiresSubtitles || facts.pureStatusInquiry || facts.subtitleGoal === "positive") {
    return false;
  }
  if (hasExtendedInstructionFacts(facts)) {
    if (facts.explicitStopOrCancel || facts.watchOnly || facts.explicitFlowEdit || facts.rawClipsOnly || facts.renderWaitKind !== "general") {
      return false;
    }
  }
  return assessOrderedCutPlanRoute(message.text, env.uploads);
}

/** 判断消息是否为纯拒剪/撤回（全部子句均为拒剪或停手/暂缓表达，不含新的剪辑、裁切、调序或其他任务）。 */
function isPureRefusalToCutMessage(text: string): boolean {
  const clauses = activeClausesOf(text);
  if (clauses.length === 0) return false;
  let hasRefusalCut = false;
  for (const clause of clauses) {
    if (NEGATION_PIVOT_RE.test(clause)) return false;
    if (REFUSAL_CUT_CLAUSE_RE.test(clause)) {
      hasRefusalCut = true;
      continue;
    }
    if (PURE_STOP_OR_DEFER_CLAUSE_RE.test(clause)) continue;
    return false;
  }
  return hasRefusalCut;
}

/**
 * 零数据库查询次轮候选预筛：
 * - 仅明确引用旧方案（执行/拒绝/冲突附言）或纯拒剪返回 true；
 * - 未引用旧方案的普通聊天及独立新剪辑/裁切/调序/改片头要求直接返回 false（回 normal，零额外 DB 查询）。
 */
export function isOrderedCutConfirmCandidateMessage(message: CandidateMessageFields): boolean {
  const env = cleanMessageEnvelope(message);
  if (!env || env.uploads.length > 0 || (env.refs.artifacts?.length ?? 0) > 0) return false;
  if (projectBoundContinueContext(message) !== null) return false;
  const facts = readInstructionFacts(message);
  if (!facts || facts.pureStatusInquiry) return false;
  const active = removeReportedClauses(stripQuoted(message.text.normalize("NFKC").trim()));
  if (!active) return false;
  return PLAN_REFERENCE_RE.test(active) || isPureRefusalToCutMessage(message.text);
}

/**
 * 共同窄肯定确认白名单校验：
 * 确认轮的每一条子句都必须严格归属为「肯定确认/原方案绑定顺序等价复述/已授权原速无声硬切参数等价复述/明确无额外素材」之一；
 * 任何未识别残留、转折（不过/但/除了）、改序、改时长、停手/否定（不给/别/先等等）一律 fail-closed 拒剪。
 */
export function assessOrderedCutConfirmation(
  text: string,
  plan: PersistedOrderedCutPlan,
): { ok: true } | { ok: false; reason: string; userMessage: string } {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return { ok: false, reason: "empty", userMessage: "当前消息为空，未执行剪辑方案。" };
  if (
    isExplicitStopOrCancel(normalized)
    || isContinuationCancelOrDefer(normalized)
    || NEGATED_DELIVERY_OR_CUT_RE.test(normalized)
    || isPureRefusalToCutMessage(normalized)
  ) {
    return { ok: false, reason: "stopped_or_negated", userMessage: "你已要求停止、撤回或不要按原方案剪辑，已取消直接渲染。" };
  }
  if (isWatchOnlyInstruction(normalized) || classifyRenderWaitIntent(normalized).kind !== "none") {
    return { ok: false, reason: "wait_or_watch_only", userMessage: "当前要求先等待或只看不剪，未启动本地渲染。" };
  }
  const active = removeReportedClauses(stripQuoted(normalized));
  if (!active || QUESTION_OR_EXTRA_RE.test(active) || SUBSET_PICK_RE.test(active)) {
    return { ok: false, reason: "question_or_ambiguous", userMessage: "当前消息包含疑问、额外要求或不确定表达，未直接执行旧方案。" };
  }
  const videoRead = assessMediaReadIntent(normalized, "video");
  if (videoRead.requested || videoRead.explicitRevision || assessMediaReadIntent(normalized, "subtitles").requested) {
    return { ok: false, reason: "media_inspect_requested", userMessage: "当前消息包含新的看帧或字幕读取要求，未直接执行旧方案。" };
  }
  const candRead = assessCandidateReviewIntent(normalized);
  if (candRead.visualAllowed || candRead.transcriptAllowed) {
    return { ok: false, reason: "candidate_inspect_requested", userMessage: "当前消息包含候选比对要求，未直接执行旧方案。" };
  }

  const clauses = activeClausesOf(normalized);
  if (clauses.length === 0 || hasPositiveOutOfScope(clauses)) {
    return { ok: false, reason: "out_of_scope", userMessage: "当前消息包含字幕、音轨、特效、裁切或新素材等变更，与原整段原速无声硬切方案不一致，未直接渲染。" };
  }

  const allowedOrderSet = new Set(plan.sourceOrderClauses.map(normalizeOrderClause));
  const checkTotalSec = (raw: string | undefined): boolean => {
    if (!raw) return true;
    const sec = Number(raw);
    return Number.isFinite(sec) && sec > 0 && Math.abs(sec * 1000 - plan.totalDurationMs) <= CONFIRM_DURATION_TOLERANCE_MS;
  };
  const checkClipSec = (raw: string | undefined): boolean => {
    if (!raw) return true;
    const sec = Number(raw);
    return Number.isFinite(sec) && sec > 0 && plan.clips.every(c => Math.abs(sec * 1000 - c.durationMs) <= CONFIRM_DURATION_TOLERANCE_MS);
  };

  let hasConfirmation = false;
  for (const clause of clauses) {
    if (EXPLICIT_REORDER_OR_CHANGE_RE.test(clause)) {
      return { ok: false, reason: "change_or_reorder_detected", userMessage: "当前消息包含调整、改序、排除或暂缓要求，不能按原持久化方案直接渲染。" };
    }
    if (PURE_ACK_CLAUSE_RE.test(clause)) continue;

    const confirmMatch = CONFIRM_ACTION_CLAUSE_RE.exec(clause);
    if (confirmMatch) {
      if (!checkTotalSec(confirmMatch[1])) {
        return { ok: false, reason: "duration_conflict", userMessage: "当前消息要求的总时长与原方案素材原速总长不一致，未按旧方案直接渲染。" };
      }
      hasConfirmation = true;
      continue;
    }

    const deliveryMatch = RESTATE_DELIVERY_ACTION_CLAUSE_RE.exec(clause);
    if (deliveryMatch) {
      if (!checkTotalSec(deliveryMatch[1] ?? deliveryMatch[2])) {
        return { ok: false, reason: "duration_conflict", userMessage: "当前消息要求的总时长与原方案素材原速总长不一致，未按旧方案直接渲染。" };
      }
      continue;
    }

    const perClipMatch = RESTATE_PER_CLIP_CLAUSE_RE.exec(clause);
    if (perClipMatch) {
      if (!checkClipSec(perClipMatch[1] ?? perClipMatch[2])) {
        return { ok: false, reason: "duration_conflict", userMessage: "当前消息要求的单段保留时长与原方案素材完整时长不一致，未按旧方案直接渲染。" };
      }
      continue;
    }

    if (RESTATE_HARD_CUT_CLAUSE_RE.test(clause)) continue;

    const noExtraMatch = RESTATE_NO_EXTRA_CLAUSE_RE.exec(clause);
    if (noExtraMatch) {
      if (!checkTotalSec(noExtraMatch[1])) {
        return { ok: false, reason: "duration_conflict", userMessage: "当前消息要求的总时长与原方案素材原速总长不一致，未按旧方案直接渲染。" };
      }
      continue;
    }

    const normClause = normalizeOrderClause(clause);
    if (allowedOrderSet.has(normClause)) continue;

    // 显式按服务端 tag 复述首尾顺序（如“clip_2 在前”/“clip_1 在后”）
    const tagFirst = /^(clip_[1-9][0-9]?)(?:在[前先]|第1|第一)$/u.exec(normClause);
    if (tagFirst && plan.clips[0]?.tag === tagFirst[1]) continue;
    const tagLast = /^(clip_[1-9][0-9]?)(?:在后|最后)$/u.exec(normClause);
    if (tagLast && plan.clips.at(-1)?.tag === tagLast[1]) continue;

    // 任何未落在窄肯定确认或等价复述白名单内的残留子句一律拒剪。
    return {
      ok: false,
      reason: "unrecognized_or_modified_clause",
      userMessage: "当前消息包含原方案之外的新说明、更改或歧义内容，未按旧方案直接渲染，请明确确认或重新调整方案。",
    };
  }

  if (!hasConfirmation) {
    return { ok: false, reason: "no_confirmation", userMessage: "当前消息未明确确认按原方案直接硬切交付，暂未开始渲染。" };
  }
  return { ok: true };
}

// —— 数据库核验与复用 tool_invocations / command_receipts（不扩 schema、无 TTL） ——

function hasBusyConversationState(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  requestId: string,
): boolean {
  return Boolean(
    stmt(
      db,
      `SELECT 1 FROM director_continuations
       WHERE continuation_request_id = ?
          OR (owner_id = ? AND conversation_id = ? AND state IN ('armed_on_proposal','waiting_for_run','enqueued','running'))
       LIMIT 1`,
    ).get(requestId, ownerId, conversationId)
    || stmt(db, "SELECT 1 FROM production_runs WHERE conversation_id = ? AND state IN ('queued','running','unknown','cancel_requested') LIMIT 1").get(conversationId)
    || stmt(db, "SELECT 1 FROM proposals WHERE conversation_id = ? AND state = 'ready' LIMIT 1").get(conversationId)
    || stmt(db, "SELECT 1 FROM edit_jobs WHERE conversation_id = ? AND state IN ('queued','running','ready') LIMIT 1").get(conversationId),
  );
}

function verifyClipInDatabase(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  clip: Pick<VerifiedUploadClip, "artifactId" | "revisionId" | "digest" | "blobId" | "durationMs" | "mimeType">,
): boolean {
  const art = getArtifactRow(db, scope.ownerId, clip.artifactId);
  if (!art || art.conversation_id !== scope.conversationId || art.kind !== "video" || art.work_id !== null || art.head_revision_id !== clip.revisionId) {
    return false;
  }
  const rev = getRevisionRow(db, clip.artifactId, clip.revisionId);
  const originKind = rev
    ? stmt(db, "SELECT origin_kind FROM artifact_revisions WHERE id = ?").pluck().get(rev.id)
    : null;
  if (!rev || originKind !== "user_upload" || rev.digest !== clip.digest) return false;
  const content = rowToArtifactRevision(rev).content;
  if (
    content.format !== "media"
    || content.blobId !== clip.blobId
    || content.mimeType !== clip.mimeType
    || !ALLOWED_VIDEO_MIMES.has(content.mimeType)
    || content.durationMs === null
    || !Number.isFinite(content.durationMs)
    || content.durationMs <= 0
    || Math.abs(content.durationMs - clip.durationMs) > 1
  ) {
    return false;
  }
  return Boolean(
    stmt(db, "SELECT 1 FROM production_blobs WHERE id = ? AND owner_id = ? AND conversation_id = ? AND purged_at IS NULL")
      .get(content.blobId, scope.ownerId, scope.conversationId),
  );
}

export function parsePersistedOrderedCutPlan(rawJson: string | null): PersistedOrderedCutPlan | null {
  if (!rawJson) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const p = parsed as Partial<PersistedOrderedCutPlan>;
  if (
    p.version !== 1 || typeof p.planId !== "string" || !p.planId
    || typeof p.ownerId !== "string" || typeof p.conversationId !== "string"
    || typeof p.sourceRequestId !== "string" || typeof p.sourceMessageId !== "string"
    || typeof p.sourceMessageSeq !== "number" || !Number.isInteger(p.sourceMessageSeq)
    || typeof p.maxArtifactSeqAtPlan !== "number" || !Number.isInteger(p.maxArtifactSeqAtPlan) || p.maxArtifactSeqAtPlan < 0
    || typeof p.maxRunSeqAtPlan !== "number" || !Number.isInteger(p.maxRunSeqAtPlan) || p.maxRunSeqAtPlan < 0
    || !Array.isArray(p.sourceOrderClauses) || p.sourceOrderClauses.some(c => typeof c !== "string")
    || typeof p.title !== "string" || !p.title.trim()
    || p.assembly !== "ordered_concat" || p.audioMode !== "none"
    || !Array.isArray(p.clips) || p.clips.length < MIN_ORDERED_CUT_CLIPS || p.clips.length > MAX_ORDERED_CUT_CLIPS
    || typeof p.totalDurationMs !== "number" || !Number.isFinite(p.totalDurationMs)
    || p.totalDurationMs <= 0 || p.totalDurationMs > MAX_ORDERED_CUT_TOTAL_DURATION_MS
    || typeof p.planDigest !== "string" || typeof p.createdAt !== "string"
  ) {
    return null;
  }
  const seenTags = new Set<string>();
  const seenRevs = new Set<string>();
  let sumMs = 0;
  for (let i = 0; i < p.clips.length; i++) {
    const clip = p.clips[i];
    if (
      !clip || clip.orderIndex !== i
      || typeof clip.tag !== "string" || !/^clip_[1-9][0-9]?$/.test(clip.tag) || seenTags.has(clip.tag)
      || typeof clip.artifactId !== "string" || typeof clip.revisionId !== "string"
      || typeof clip.digest !== "string" || typeof clip.blobId !== "string"
      || typeof clip.durationMs !== "number" || !Number.isFinite(clip.durationMs) || clip.durationMs <= 0
      || typeof clip.mimeType !== "string" || !ALLOWED_VIDEO_MIMES.has(clip.mimeType)
      || typeof clip.description !== "string" || clip.description.trim().length < 2
      || typeof clip.inspectedFrameCount !== "number" || !Number.isInteger(clip.inspectedFrameCount) || clip.inspectedFrameCount < 1
    ) {
      return null;
    }
    const revKey = orderedCutSourceKey(clip.artifactId, clip.revisionId);
    if (seenRevs.has(revKey)) return null;
    seenTags.add(clip.tag);
    seenRevs.add(revKey);
    sumMs += clip.durationMs;
  }
  if (Math.abs(sumMs - p.totalDurationMs) > 1) return null;
  const expectedDigest = computeOrderedCutPlanDigest({
    ownerId: p.ownerId,
    conversationId: p.conversationId,
    sourceMessageId: p.sourceMessageId,
    sourceOrderClauses: p.sourceOrderClauses,
    assembly: p.assembly,
    audioMode: p.audioMode,
    clips: p.clips,
  });
  return p.planDigest === expectedDigest ? (p as PersistedOrderedCutPlan) : null;
}

export function isOrderedCutPlanExecuted(db: AgentDatabase, ownerId: string, planId: string): boolean {
  return lookupCommandReceipt<{ runId?: string }>(db, {
    ownerId,
    operation: ORDERED_CUT_EXEC_RECEIPT_OP,
    targetId: planId,
    commandId: planId,
  }).kind === "accepted";
}

/** 轻量存在性检查：先判该会话是否存在已提交方案（无排序、无 JSON 解析、不查忙态表）。 */
function hasPersistedOrderedCutPlan(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
): boolean {
  return Boolean(
    stmt(
      db,
      `SELECT 1
       FROM tool_invocations ti
       JOIN requests r ON r.id = ti.request_id
       WHERE ti.owner_id = ? AND ti.tool_name = ? AND ti.state = 'committed'
         AND r.owner_id = ? AND r.conversation_id = ?
       LIMIT 1`,
    ).get(scope.ownerId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME, scope.ownerId, scope.conversationId),
  );
}

export function loadLatestPersistedOrderedCutPlan(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
): PersistedOrderedCutPlan | null {
  const row = stmt(
    db,
    `SELECT ti.result_json
     FROM tool_invocations ti
     JOIN requests r ON r.id = ti.request_id
     WHERE ti.owner_id = ? AND ti.tool_name = ? AND ti.state = 'committed'
       AND r.owner_id = ? AND r.conversation_id = ?
     ORDER BY r.queue_seq DESC, ti.rowid DESC
     LIMIT 1`,
  ).get(scope.ownerId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME, scope.ownerId, scope.conversationId) as
    | { result_json: string | null }
    | undefined;
  if (!row) return null;
  const plan = parsePersistedOrderedCutPlan(row.result_json);
  return plan && plan.ownerId === scope.ownerId && plan.conversationId === scope.conversationId ? plan : null;
}

export function loadPersistedOrderedCutPlanById(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  planId: string,
): PersistedOrderedCutPlan | null {
  const rows = stmt(
    db,
    `SELECT ti.result_json
     FROM tool_invocations ti
     JOIN requests r ON r.id = ti.request_id
     WHERE ti.owner_id = ? AND ti.tool_name = ? AND ti.state = 'committed'
       AND r.owner_id = ? AND r.conversation_id = ?
     ORDER BY r.queue_seq DESC, ti.rowid DESC
     LIMIT 20`,
  ).all(scope.ownerId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME, scope.ownerId, scope.conversationId) as Array<{ result_json: string | null }>;
  for (const row of rows) {
    const plan = parsePersistedOrderedCutPlan(row.result_json);
    if (plan && plan.planId === planId && plan.ownerId === scope.ownerId && plan.conversationId === scope.conversationId) {
      return plan;
    }
  }
  return null;
}

function isInterveningMessageInvalidating(row: MessageRow): boolean {
  const uploads = parseSafeArray<unknown>(row.uploads_json);
  const libs = parseSafeArray<unknown>(row.library_selections_json);
  if (
    !uploads || uploads.length > 0 || !libs || libs.length > 0
    || row.target_json !== null || row.feedback_json !== null
    || row.review_context_json !== null || row.review_confirmation_json !== null
  ) {
    return true;
  }
  const normalized = row.text.normalize("NFKC").trim();
  if (
    isExplicitStopOrCancel(normalized)
    || isContinuationCancelOrDefer(normalized)
    || NEGATED_DELIVERY_OR_CUT_RE.test(normalized)
    || isPureRefusalToCutMessage(normalized)
    || isWatchOnlyInstruction(normalized)
    || classifyRenderWaitIntent(normalized).kind !== "none"
  ) {
    return true;
  }
  const clauses = activeClausesOf(normalized);
  if (hasPositiveOutOfScope(clauses)) return true;
  for (const clause of clauses) {
    if (isPureNegationClause(clause)) continue;
    if (EXPLICIT_REORDER_OR_CHANGE_RE.test(clause)) return true;
  }
  return false;
}

/**
 * 复核已保存方案是否仍有效且可直剪（无墙钟 TTL，按真实业务状态判旧）：
 * - 归属/跨会话一致、非同轮、未重复执行、未被更新方案替代；
 * - 中间未出现停手/撤回/新上传/改序/超范围指令，且会话未新增产物或制作运行；
 * - 全部来源修订、digest、user_upload 身份与未清理 blob 均精确未变；
 * - 当前确认指令无否定“不给/别”、改序冲突、时长冲突或歧义。
 */
export function validatePersistedOrderedCutPlanForExecution(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  plan: PersistedOrderedCutPlan,
  currentMessage: Pick<MessageRow, "id" | "created_seq" | "text">,
  currentRequestId: string,
): { ok: true } | { ok: false; code: "ALREADY_EXECUTED" | "CANCELLED" | "STALE" | "CONFLICT" | "NOT_FOUND"; message: string } {
  if (plan.ownerId !== scope.ownerId || plan.conversationId !== scope.conversationId) {
    return { ok: false, code: "NOT_FOUND", message: "当前会话中没有可执行的顺序硬切方案。" };
  }
  if (plan.sourceRequestId === currentRequestId || plan.sourceMessageSeq >= currentMessage.created_seq) {
    return { ok: false, code: "CONFLICT", message: "尚未获得用户在下一轮的确认，不能在同一轮执行剪辑方案。" };
  }
  if (isOrderedCutPlanExecuted(db, scope.ownerId, plan.planId)) {
    return { ok: false, code: "ALREADY_EXECUTED", message: "该剪辑方案已完成执行交付，不能重复提交渲染。" };
  }
  const latest = loadLatestPersistedOrderedCutPlan(db, scope);
  if (!latest || latest.planId !== plan.planId) {
    return { ok: false, code: "STALE", message: "该剪辑方案已被更新的方案替代，请确认最新方案。" };
  }

  const intervening = stmt(
    db,
    `SELECT * FROM messages
     WHERE owner_id = ? AND conversation_id = ? AND role = 'user'
       AND created_seq > ? AND created_seq < ?
     ORDER BY created_seq ASC, rowid ASC`,
  ).all(scope.ownerId, scope.conversationId, plan.sourceMessageSeq, currentMessage.created_seq) as MessageRow[];
  if (intervening.some(isInterveningMessageInvalidating)) {
    return { ok: false, code: "CANCELLED", message: "此前已撤回、停手或变更要求，原剪辑方案已失效。" };
  }

  const newerRun = stmt(
    db,
    "SELECT 1 FROM production_runs WHERE owner_id = ? AND conversation_id = ? AND created_seq > ? LIMIT 1",
  ).get(scope.ownerId, scope.conversationId, plan.maxRunSeqAtPlan);
  if (newerRun) {
    return { ok: false, code: "STALE", message: "方案生成后本会话已有新的制作运行，原方案已失效。" };
  }
  const newerArtifact = stmt(
    db,
    "SELECT 1 FROM artifacts WHERE owner_id = ? AND conversation_id = ? AND created_seq > ? LIMIT 1",
  ).get(scope.ownerId, scope.conversationId, plan.maxArtifactSeqAtPlan);
  if (newerArtifact) {
    return { ok: false, code: "STALE", message: "方案生成后本会话新增了素材或产物，原方案已失效。" };
  }

  for (const clip of plan.clips) {
    if (!verifyClipInDatabase(db, scope, clip)) {
      return { ok: false, code: "STALE", message: `原方案中的素材（${clip.tag}）修订、digest 或文件已变化，原方案已失效。` };
    }
  }

  const confirmCheck = assessOrderedCutConfirmation(currentMessage.text, plan);
  if (!confirmCheck.ok) {
    return { ok: false, code: "CONFLICT", message: confirmCheck.userMessage };
  }
  return { ok: true };
}

function loadBasicTurnRequest(db: AgentDatabase, requestId: string, messageId: string) {
  if (!db.open || !requestId || !messageId) return null;
  const request = stmt(db, "SELECT * FROM requests WHERE id = ?").get(requestId) as RequestRow | undefined;
  if (
    !request
    || (request.state !== "queued" && request.state !== "running")
    || request.stop_requested !== 0
    || request.delivery_closed !== 0
    || request.skill_id !== null
    || request.target_json !== null
    || request.message_id !== messageId
  ) {
    return null;
  }
  return { request, scope: { ownerId: request.owner_id, conversationId: request.conversation_id } };
}

function loadTurnMessage(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  requestId: string,
  messageId: string,
): MessageRow | null {
  const message = stmt(db, "SELECT * FROM messages WHERE id = ? AND owner_id = ?")
    .get(messageId, scope.ownerId) as MessageRow | undefined;
  if (!message || message.conversation_id !== scope.conversationId || message.request_id !== requestId) return null;
  return message;
}

function isConversationEligibleAndIdle(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  requestId: string,
  messageId: string,
): boolean {
  const conversation = getConversation(db, scope.ownerId, scope.conversationId);
  if (!conversation || conversation.archived_at) return false;
  if (hasBusyConversationState(db, scope.ownerId, scope.conversationId, requestId)) return false;
  const userRows = stmt(
    db,
    `SELECT id FROM messages
     WHERE conversation_id = ? AND owner_id = ? AND request_id = ? AND role = 'user'
     ORDER BY created_seq ASC, rowid ASC`,
  ).all(scope.conversationId, scope.ownerId, requestId) as Array<{ id: string }>;
  return userRows.length === 1 && userRows[0]?.id === messageId;
}

export function resolveOrderedCutPlanDomain(
  db: AgentDatabase,
  requestId: string,
  messageId: string,
): OrderedCutPlanResolution | null {
  const basic = loadBasicTurnRequest(db, requestId, messageId);
  if (!basic) return null;
  const message = loadTurnMessage(db, basic.scope, basic.request.id, messageId);
  if (!message || !isOrderedCutPlanCandidateMessage(message)) return null;
  if (!isConversationEligibleAndIdle(db, basic.scope, basic.request.id, message.id)) return null;
  const base = { ...basic, message };

  const ctx = {
    actorId: base.scope.ownerId,
    conversationId: base.scope.conversationId,
    requestId: base.request.id,
    actionSourceMessageId: base.message.id,
    executionEpoch: base.request.execution_epoch ?? 0,
    toolCallId: "ordered-cut-route",
    target: null,
  } as RequestContext;
  const uploadScope = resolveAttachedUploadScope(db, ctx, null, base.message.text);
  const rawUploads = parseSafeArray<UploadAttachment>(base.message.uploads_json);
  if (
    !rawUploads
    || !uploadScope.active
    || !uploadScope.restrictVisualToUploads
    || uploadScope.verificationIncomplete
    || uploadScope.subsetRestricted
    || uploadScope.videoRevisionIds.size !== rawUploads.length
  ) {
    return null;
  }

  const uploads: VerifiedUploadClip[] = [];
  let totalMs = 0;
  for (let i = 0; i < rawUploads.length; i++) {
    const up = rawUploads[i]!;
    const art = getArtifactRow(db, base.scope.ownerId, up.source.artifactId);
    const rev = art && art.conversation_id === base.scope.conversationId
      ? getRevisionRow(db, up.source.artifactId, up.source.revisionId)
      : undefined;
    if (!art || !rev) return null;
    const candidate: VerifiedUploadClip = {
      tag: `clip_${i + 1}`,
      uploadIndex: i,
      artifactId: art.id,
      revisionId: rev.id,
      digest: rev.digest,
      blobId: up.blobId,
      durationMs: up.durationMs!,
      mimeType: up.mimeType as MediaContent["mimeType"],
    };
    if (!verifyClipInDatabase(db, base.scope, candidate)) return null;
    uploads.push(candidate);
    totalMs += candidate.durationMs;
  }
  if (totalMs <= 0 || totalMs > MAX_ORDERED_CUT_TOTAL_DURATION_MS) return null;

  const uploadMeta = uploads
    .map(u => `${u.tag}(artifactId=${u.artifactId},revisionId=${u.revisionId},durationMs=${Math.round(u.durationMs)})`)
    .join(";");
  const hint = [
    `系统顺序硬切方案指引：meta={kind:ordered_cut_plan,clipCount:${uploads.length},totalDurationMs:${Math.round(totalMs)}}；来源=[${uploadMeta}]。`,
    "请先对每一段分别调用 read_artifact 实际查看关键帧（可传 frameTimesMs 覆盖多时刻以看清主体与运动方向），严禁凭文件名或上传顺序猜测。",
    "再按用户意图调一次 save_ordered_cut_plan，description 只写主体/动作方向与选镜理由（勿写序号、时段、时长或 clip_N），省略 summary；宿主统一输出序号/时段、规格与单次确认，本轮不渲染。",
  ].join("");

  return {
    domain: "ordered_cut_plan",
    requestId: base.request.id,
    messageId: base.message.id,
    uploads,
    fastFinishEligible: true,
    hint,
  };
}

export function resolveOrderedCutExecuteDomain(
  db: AgentDatabase,
  requestId: string,
  messageId: string,
): OrderedCutExecuteResolution | null {
  const basic = loadBasicTurnRequest(db, requestId, messageId);
  if (!basic) return null;
  // 先轻查本会话是否存在已保存方案，无方案立即返回，避免对无方案会话查询 4 张忙态表。
  if (!hasPersistedOrderedCutPlan(db, basic.scope)) return null;
  const message = loadTurnMessage(db, basic.scope, basic.request.id, messageId);
  if (!message || !isOrderedCutConfirmCandidateMessage(message)) return null;
  if (!isConversationEligibleAndIdle(db, basic.scope, basic.request.id, message.id)) return null;
  const base = { ...basic, message };

  const plan = loadLatestPersistedOrderedCutPlan(db, base.scope);
  if (!plan) return null;

  const check = validatePersistedOrderedCutPlanForExecution(db, base.scope, plan, base.message, base.request.id);
  if (!check.ok) {
    // 针对已保存方案出现否定“不给/别”、改序冲突、已执行或过时失效：
    // 绝不静默绕回普通工具错剪，留在受限域且零工具收口，如实告知原因并停等用户明确指示。
    const blockedHint = [
      `系统顺序硬切保护拦截：meta={kind:ordered_cut_execute_blocked,planId:${plan.planId},code:${check.code}}。`,
      `原因：${check.message}`,
      "本回合未开放任何剪辑或渲染工具；请简明如实告知用户未启动渲染的原因，不要假装已剪辑，并请用户按需要重新确认顺序或说明新要求。",
    ].join("");
    return {
      domain: "ordered_cut_execute",
      requestId: base.request.id,
      messageId: base.message.id,
      plan,
      canExecute: false,
      blockedReason: check.message,
      fastFinishEligible: false,
      hint: blockedHint,
    };
  }

  const seqMeta = plan.clips.map(c => `${c.orderIndex + 1}:${c.tag}`).join("->");
  const hint = [
    `系统已确认顺序硬切直剪指引：meta={kind:ordered_cut_execute,planId:${plan.planId},order:${seqMeta},totalDurationMs:${Math.round(plan.totalDurationMs)}}。`,
    "用户已确认按已保存顺序方案交付无声 MP4；仅在确认用户未要求改序、未加新要求且无歧义时，",
    `调用一次 execute_ordered_cut_plan({ planId: "${plan.planId}" }) 由服务端复核来源并直接编译为本地无声 ordered_concat 渲染交付，不得自行重排或再次索要确认。`,
    "若用户本轮改变了顺序、参数或存在歧义，切勿调用该工具，直接文字向用户澄清。",
  ].join("");

  return {
    domain: "ordered_cut_execute",
    requestId: base.request.id,
    messageId: base.message.id,
    plan,
    canExecute: true,
    blockedReason: null,
    fastFinishEligible: true,
    hint,
  };
}

/** 统一入口：先基于已读消息做零数据库查询预筛，普通对话与未引用旧方案的新要求零额外查询。 */
export function resolveOrderedCutDomain(
  db: AgentDatabase,
  requestId: string,
  messageId: string,
  initialMessage?: CandidateMessageFields | null,
): OrderedCutResolution | null {
  if (initialMessage) {
    if (isOrderedCutPlanCandidateMessage(initialMessage)) {
      return resolveOrderedCutPlanDomain(db, requestId, messageId);
    }
    if (isOrderedCutConfirmCandidateMessage(initialMessage)) {
      return resolveOrderedCutExecuteDomain(db, requestId, messageId);
    }
    return null;
  }
  const basic = loadBasicTurnRequest(db, requestId, messageId);
  if (!basic) return null;
  const message = loadTurnMessage(db, basic.scope, basic.request.id, messageId);
  if (!message) return null;
  if (isOrderedCutPlanCandidateMessage(message)) {
    return resolveOrderedCutPlanDomain(db, requestId, messageId);
  }
  if (isOrderedCutConfirmCandidateMessage(message)) {
    return resolveOrderedCutExecuteDomain(db, requestId, messageId);
  }
  return null;
}

// —— 精简 [frame-current-state] 投影、计划持久化构筑、本地编译与确定性答复 ——

export function buildCompactOrderedCutContext(params: {
  conversationId: string;
  requestId: string;
  actionSourceMessageId: string;
  deliveryClosed: boolean;
  turnAuthorization: TurnAuthorizationGuidance;
  resolution: OrderedCutResolution;
}): Record<string, unknown> {
  const { turnAuthorization, resolution } = params;
  return {
    conversationId: params.conversationId,
    requestId: params.requestId,
    actionSourceMessageId: params.actionSourceMessageId,
    deliveryClosed: params.deliveryClosed,
    turnAuthorization: {
      stopPoint: turnAuthorization.stopPoint,
      ...(turnAuthorization.reason ? { reason: turnAuthorization.reason } : {}),
      ...(turnAuthorization.forbidPaid ? { forbidPaid: true } : {}),
      ...(turnAuthorization.forbidNewGeneration ? { forbidNewGeneration: true } : {}),
    },
    orderedCut: resolution.domain === "ordered_cut_plan"
      ? {
          mode: "plan",
          uploads: resolution.uploads.map(u => ({
            tag: u.tag,
            artifactId: u.artifactId,
            revisionId: u.revisionId,
            digest: u.digest.slice(0, 12),
            durationMs: Math.round(u.durationMs),
            mimeType: u.mimeType,
          })),
        }
      : {
          mode: resolution.canExecute ? "execute" : "blocked",
          ...(resolution.blockedReason ? { blockedReason: resolution.blockedReason } : {}),
          planId: resolution.plan.planId,
          planDigest: resolution.plan.planDigest.slice(0, 12),
          assembly: resolution.plan.assembly,
          audioMode: resolution.plan.audioMode,
          totalDurationMs: Math.round(resolution.plan.totalDurationMs),
          clips: resolution.plan.clips.map(c => ({
            orderIndex: c.orderIndex,
            tag: c.tag,
            artifactId: c.artifactId,
            revisionId: c.revisionId,
            digest: c.digest.slice(0, 12),
            durationMs: Math.round(c.durationMs),
            description: c.description,
          })),
        },
  };
}

export function buildPersistedOrderedCutPlan(params: {
  ownerId: string;
  conversationId: string;
  sourceRequestId: string;
  sourceMessageId: string;
  sourceMessageSeq: number;
  sourceMessageText: string;
  maxArtifactSeqAtPlan: number;
  maxRunSeqAtPlan: number;
  uploads: readonly VerifiedUploadClip[];
  inspectedSources: ReadonlyMap<string, InspectedOrderedCutSource>;
  input: ToolSaveOrderedCutPlan;
  nowIso: string;
}): PersistedOrderedCutPlan {
  const { uploads, inspectedSources, input, nowIso } = params;
  if (!Array.isArray(input.clips) || input.clips.length !== uploads.length) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `clips 必须严格包含本轮全部 ${uploads.length} 段上传视频且不重不漏（当前收到 ${Array.isArray(input.clips) ? input.clips.length : 0} 段）。`,
    );
  }
  const byTag = new Map(uploads.map(u => [u.tag, u]));
  const seen = new Set<string>();
  const orderedClips: PersistedOrderedCutClip[] = [];
  let totalDurationMs = 0;

  for (let i = 0; i < input.clips.length; i++) {
    const item = input.clips[i]!;
    const tag = typeof item.tag === "string" ? item.tag.trim() : "";
    const description = typeof item.description === "string" ? item.description.trim() : "";
    if (!tag || !byTag.has(tag)) {
      throw new AgentToolError("INVALID_INPUT", `无效的素材标签 ${tag || "(空)"}，只能使用本轮服务端分配的标签（${uploads.map(u => u.tag).join("、")}）。`);
    }
    if (seen.has(tag)) {
      throw new AgentToolError("INVALID_INPUT", `素材标签 ${tag} 重复出现，每段上传视频必须且只能出现一次。`);
    }
    if (description.length < 2 || /^(?:待补充|placeholder|todo|tbd|n\/a|\.+|-+)$/iu.test(description)) {
      throw new AgentToolError("INVALID_INPUT", `素材 ${tag} 的画面描述无效或为占位文本，请据实填写关键帧画面与运动信息。`);
    }
    seen.add(tag);
    const verified = byTag.get(tag)!;
    const inspected = inspectedSources.get(orderedCutSourceKey(verified.artifactId, verified.revisionId));
    if (!inspected || inspected.tag !== verified.tag || inspected.digest !== verified.digest || inspected.frameCount < 1) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `尚未通过 read_artifact 实际查看 ${verified.tag}（${verified.artifactId}）的关键帧，必须先查看全部上传视频关键帧后再保存方案。`,
      );
    }
    orderedClips.push({ ...verified, orderIndex: i, description, inspectedFrameCount: inspected.frameCount });
    totalDurationMs += verified.durationMs;
  }

  const title = (input.title?.trim() || "多段顺序硬切").slice(0, 80);
  const summary = input.summary?.trim() ? input.summary.trim().slice(0, 400) : null;
  const sourceOrderClauses = extractSourceOrderClauses(params.sourceMessageText);
  const planDigest = computeOrderedCutPlanDigest({
    ownerId: params.ownerId,
    conversationId: params.conversationId,
    sourceMessageId: params.sourceMessageId,
    sourceOrderClauses,
    assembly: "ordered_concat",
    audioMode: "none",
    clips: orderedClips,
  });

  return {
    version: 1,
    planId: newAgentId("ocp"),
    ownerId: params.ownerId,
    conversationId: params.conversationId,
    sourceRequestId: params.sourceRequestId,
    sourceMessageId: params.sourceMessageId,
    sourceMessageSeq: params.sourceMessageSeq,
    maxArtifactSeqAtPlan: params.maxArtifactSeqAtPlan,
    maxRunSeqAtPlan: params.maxRunSeqAtPlan,
    sourceOrderClauses,
    title,
    summary,
    assembly: "ordered_concat",
    audioMode: "none",
    clips: orderedClips,
    totalDurationMs,
    planDigest,
    createdAt: nowIso,
  };
}

/** 由服务端按持久化方案确定性编译为既有本地无声 ordered_concat 渲染请求（不冒充 production 正式认可）。 */
export function compileOrderedCutRenderProject(params: {
  workId: string;
  plan: PersistedOrderedCutPlan;
  fps: 24 | 25 | 30 | 60;
}): ToolRenderProject {
  const { workId, plan, fps } = params;
  type RevisionInputRef = Extract<ContentSource, { kind: "artifact_revision" }>;
  const orderedRefs = plan.clips.map(clip => ({
    kind: "artifact_revision" as const,
    artifactId: clip.artifactId,
    revisionId: clip.revisionId,
    digest: clip.digest,
  })) as [RevisionInputRef, ...RevisionInputRef[]];
  const segmentIds = plan.clips.map((clip, idx) => `seg_${idx + 1}_${clip.tag}`) as OrderedConcatSegmentIds;

  const project: ToolRenderProject = {
    workId,
    title: plan.title,
    scope: `按已确认方案（${plan.planId}）原速完整硬切拼接 ${plan.clips.length} 段素材为无声 MP4`,
    purpose: "draft",
    inputSources: orderedRefs,
    reviewInputs: [],
    operations: [{
      operationId: "ordered_hard_cut",
      outputSlot: "final_video",
      inputs: orderedRefs,
      parameters: {
        format: "mp4",
        assembly: "ordered_concat",
        audioMode: "none",
        fps,
        segmentIds,
      },
      target: {
        group: { mode: "create", key: "ordered_cut", title: "顺序硬切", nextIntent: null },
        item: { mode: "create", key: "final_video", label: plan.title, role: "video", required: false },
      },
    }],
  };

  const checked = validateToolRenderProject(project);
  if (!checked.ok) {
    throw new AgentToolError("INVALID_INPUT", `顺序硬切渲染参数校验失败：${checked.message}`);
  }
  return project;
}

export function verifyPersistedOrderedCutPlanForFastFinish(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  requestId: string,
  planId: string,
): PersistedOrderedCutPlan | null {
  if (!db.open || !requestId || !planId) return null;
  const rows = stmt(
    db,
    `SELECT result_json FROM tool_invocations
     WHERE owner_id = ? AND request_id = ? AND tool_name = ? AND state = 'committed'
     ORDER BY rowid DESC LIMIT 4`,
  ).all(scope.ownerId, requestId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME) as Array<{ result_json: string | null }>;
  for (const row of rows) {
    const plan = parsePersistedOrderedCutPlan(row.result_json);
    if (plan && plan.planId === planId && plan.ownerId === scope.ownerId && plan.conversationId === scope.conversationId && plan.sourceRequestId === requestId) {
      return plan;
    }
  }
  return null;
}

export function verifyOrderedCutRunForFastFinish(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string; requestId: string },
  runId: string,
  expectedWorkId: string,
  expectedPlanId: string,
): { runId: string; workId: string; plan: PersistedOrderedCutPlan } | null {
  if (!db.open || !runId || !expectedWorkId || !expectedPlanId) return null;
  const row = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(runId) as RunRow | undefined;
  if (!row || row.owner_id !== scope.ownerId || row.conversation_id !== scope.conversationId || row.proposal_id !== null || row.source_request_id !== scope.requestId || row.work_id !== expectedWorkId) {
    return null;
  }
  const snapshot = snapshotFor(db, row);
  if (
    snapshot.kind !== "local"
    || snapshot.spec.purpose !== "draft"
    || snapshot.spec.operations.length !== 1
    || snapshot.spec.operations[0]?.parameters.assembly !== "ordered_concat"
    || snapshot.spec.operations[0]?.parameters.audioMode !== "none"
  ) {
    return null;
  }
  const receipt = lookupCommandReceipt<{ planId?: string; workId?: string; runId?: string }>(db, {
    ownerId: scope.ownerId,
    operation: ORDERED_CUT_EXEC_RECEIPT_OP,
    targetId: expectedPlanId,
    commandId: expectedPlanId,
  });
  if (receipt.kind !== "accepted" || receipt.receipt.runId !== runId || receipt.receipt.workId !== expectedWorkId) {
    return null;
  }
  const plan = loadPersistedOrderedCutPlanById(db, { ownerId: scope.ownerId, conversationId: scope.conversationId }, expectedPlanId);
  return plan ? { runId: row.id, workId: row.work_id, plan } : null;
}

function formatSec(ms: number): string {
  const sec = Math.round(ms / 100) / 10;
  return Number.isInteger(sec) ? `${sec} 秒` : `${sec.toFixed(1)} 秒`;
}

function formatNumSec(ms: number): string {
  const sec = Math.round(ms / 100) / 10;
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1);
}

/** 严格按持久化序列生成简洁的用户可见剪辑方案（由宿主统一列一次序号/时段与规格，不叠加重复 summary，不暴露 clip_N，仅确认一次，尚未渲染）。 */
export function formatOrderedCutPlanReply(plan: PersistedOrderedCutPlan): string {
  const lines: string[] = ["剪辑方案（尚未开始剪辑或渲染）："];
  let cursorMs = 0;
  for (const clip of plan.clips) {
    const startMs = cursorMs;
    const endMs = cursorMs + clip.durationMs;
    cursorMs = endMs;
    lines.push(`${clip.orderIndex + 1}. ${formatNumSec(startMs)}–${formatNumSec(endMs)} 秒 · ${clip.description}`);
  }
  lines.push(
    `共 ${formatSec(plan.totalDurationMs)}，原速完整保留、直接硬切、无声 MP4，仅用现有素材，不加字幕、配乐或新素材。`,
  );
  lines.push("确认按这个方案剪吗？");
  return lines.join("\n");
}

/** 基于数据库实时 run 状态生成简短交付答复（复用现有工作台进度与下载展示，不复述整篇方案或内部标识，不再索要确认）。 */
export function formatOrderedCutDeliveryReply(
  plan: PersistedOrderedCutPlan,
  status: RenderDeliveryStatus | null,
): string {
  const dur = formatSec(plan.totalDurationMs);
  if (!status) return `已按确认方案提交本地无声硬切（约 ${dur}），完成后可直接在工作台查看和下载。`;
  if (status.state === "succeeded") {
    if (status.finalOutput) {
      const outDur = status.finalOutput.durationMs ? `（约 ${formatSec(status.finalOutput.durationMs)}）` : "";
      return `已按确认方案完成本地无声硬切，「${status.finalOutput.title}」v${status.finalOutput.revisionNumber}${outDur}已可在工作台查看和下载。`;
    }
    return "已按确认方案完成本地无声硬切，可直接在工作台查看和下载。";
  }
  if (status.state === "failed") return "本地无声硬切未完成，请在工作台运行详情查看原因后重试。";
  if (status.state === "cancelled") return "本次本地无声硬切已停止，未生成新的成片。";
  if (status.state === "cancel_requested") return "已收到停止本次本地无声硬切的请求，请以工作台实时状态为准。";
  if (status.state === "unknown") return "本地无声硬切状态待核实，请以工作台实时状态为准，避免重复提交。";
  return `已按确认方案提交本地无声硬切（约 ${dur}），实时进度与下载请以当前作品工作台为准。`;
}
