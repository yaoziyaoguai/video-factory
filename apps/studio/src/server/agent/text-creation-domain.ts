import { Type, type TSchema } from "@earendil-works/pi-ai";
import type {
  ContentSource, ContentSourceInput, CreationPurpose, DeliveryItem, DeliveryReceipt, MarkdownContent, MarkdownSection,
  MessageReferences, ReviewConfirmation, ReviewContext, ReviewGroupDelivery, ReviewInputInput,
  RevisionRef, Target, ToolDelivery, UploadAttachment, Work,
} from "../../shared/agent/generated/contracts.js";
import type { WorkFeedbackView } from "../../shared/agent/ports.js";
import { getArtifactRow, getRevisionRow, rowToArtifactRevision } from "./artifact-store.js";
import { getConversation, projectBoundContinueContext, type MessageRow, type RequestRow } from "./conversation-store.js";
import {
  getWorkRow, isSourceBoundContinueContext, listWorkRows, parseCreationState,
  sameContentSource, sourceMatchesBound, verifyBoundContinueSource, workInFlight, type WorkRow,
} from "./creative-work.js";
import { stmt, type AgentDatabase } from "./db.js";
import { isExplicitStopOrCancel, stripQuoted } from "./director/delegation-intent.js";
import {
  assessCandidateReviewIntent, assessMediaReadIntent, isWatchOnlyInstruction, removeReportedClauses,
} from "./director/review-intent.js";
import { readWorkDirectorMemoryRow } from "./director/work-memory.js";
import { AgentToolError } from "./errors.js";
import { hasExtendedInstructionFacts, readInstructionFacts } from "./instruction-facts.js";
import type { TurnAuthorizationGuidance } from "./turn-context.js";
import { validatorFor } from "./validate.js";

export const DELIVER_TEXT_DRAFT_TOOL_NAME = "deliver_text_draft" as const;
export type TextCreationDomain = "text_draft" | "text_continue";
export type TextReviewRole = "content" | "plan" | "character" | "scene" | "storyboard" | "other";

export const TEXT_CREATION_TOOLS: Readonly<Record<TextCreationDomain, readonly string[]>> = {
  text_draft: [DELIVER_TEXT_DRAFT_TOOL_NAME],
  text_continue: [DELIVER_TEXT_DRAFT_TOOL_NAME, "read_artifact", "read_work"],
};

const TEXT_ARTIFACT_KINDS = new Set<string>(["script", "prompt", "analysis"]);
const TEXT_REVIEW_ROLES = new Set<string>(["content", "plan", "character", "scene", "storyboard", "other"]);
const validateOfficialToolDelivery = validatorFor("ToolDelivery");

export interface ToolDeliverTextDraftItem {
  mode?: "create" | "revise";
  artifactId?: string;
  baseRevisionId?: string;
  title: string;
  kind: "script" | "prompt" | "analysis";
  text?: string;
  narrationText?: string;
  sections?: MarkdownSection[];
}

export interface ToolDeliverTextDraftReviewGroup {
  workId?: string;
  group: { groupId?: string; key?: string; title?: string; nextIntent?: string | null };
  items: Array<{
    itemIndex: number;
    itemId?: string;
    key?: string;
    label?: string;
    role?: TextReviewRole;
    required?: boolean;
    purpose?: CreationPurpose;
    inputSources?: ContentSourceInput[];
    reviewInputs?: ReviewInputInput[];
  }>;
}

export interface ToolDeliverTextDraft {
  newWorkTitle?: string;
  items: ToolDeliverTextDraftItem[];
  reviewGroups?: ToolDeliverTextDraftReviewGroup[];
}

const ID_SCHEMA = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$" } as const;
const ID_REF = { $ref: "#/$defs/Id" };
const WORK_ID_REF = { $ref: "#/$defs/WorkId" };
const GROUP_ID_REF = { $ref: "#/$defs/GroupId" };
const ITEM_ID_REF = { $ref: "#/$defs/ItemId" };
const DRAFT_TEXT_REF = { $ref: "#/$defs/DraftText" };
const NARRATION_TEXT_REF = { $ref: "#/$defs/NarrationText" };
const SOURCE_REF = { $ref: "#/$defs/Source" };

/** 窄 Pi 纯文字正式交付参数 Schema：仅暴露文字稿、内联新建作品标题与审阅组/来源/认可绑定，不改公开契约。 */
export const DELIVER_TEXT_DRAFT_PARAMETERS: TSchema = Type.Unsafe<ToolDeliverTextDraft>({
  type: "object",
  additionalProperties: false,
  required: ["items"],
  $defs: {
    Id: ID_SCHEMA,
    WorkId: {
      ...ID_SCHEMA,
      description: "既有作品 ID（位于 reviewGroups[] 内）：未传 newWorkTitle 时必填；传 newWorkTitle 时省略。",
    },
    GroupId: {
      ...ID_SCHEMA,
      description: "仅已有组真实 ID；新建须省略、禁自编（区别 reviewInputs）。",
    },
    ItemId: {
      ...ID_SCHEMA,
      description: "仅已有项真实 ID；新建须省略、禁自编（区别 reviewInputs）。",
    },
    DraftText: {
      type: "string", maxLength: 64000,
      description: "普通/短分镜默认只填此 Markdown；纯口播仅填 narrationText 或分段稿仅填 sections 时可省略，勿重复。",
    },
    NarrationText: {
      type: "string", minLength: 1, maxLength: 1000,
      description: "纯口播只填此逐字原句并省略 text。",
    },
    Source: {
      anyOf: [
        {
          type: "object", additionalProperties: false,
          required: ["kind", "artifactId", "revisionId", "digest"],
          properties: { kind: { const: "artifact_revision" }, artifactId: ID_REF, revisionId: ID_REF, digest: { type: "string", pattern: "^[a-f0-9]{64}$" } },
        },
        {
          type: "object", additionalProperties: false,
          required: ["kind", "messageId", "text"],
          properties: { kind: { const: "message_text" }, messageId: ID_REF, text: { type: "string", minLength: 1, maxLength: 32000 } },
        },
      ],
    },
  },
  properties: {
    newWorkTitle: { type: "string", minLength: 1, maxLength: 120 },
    items: {
      type: "array", minItems: 1, maxItems: 8,
      items: {
        type: "object", additionalProperties: false, required: ["title", "kind"],
        properties: {
          mode: { type: "string", enum: ["create", "revise"] },
          artifactId: ID_REF,
          baseRevisionId: ID_REF,
          title: { type: "string", minLength: 1, maxLength: 120 },
          kind: { type: "string", enum: ["script", "prompt", "analysis"] },
          text: DRAFT_TEXT_REF,
          narrationText: NARRATION_TEXT_REF,
          sections: {
            type: "array", minItems: 1, maxItems: 24,
            description: "仅结构化/原分段修订用（可省 text，勿重复）。",
            items: {
              type: "object", additionalProperties: false, required: ["id", "title", "text"],
              properties: {
                id: ID_REF,
                title: { type: "string", minLength: 1, maxLength: 200 },
                text: { type: "string", minLength: 1, maxLength: 64000 },
                sourceSectionIds: {
                  type: "array", minItems: 1, maxItems: 24, items: ID_REF,
                  description: "仅引用已有来源段落 id 时提供非空数组（如 [\"sec_1\"]）；无引用时省略，勿传 []。",
                },
              },
            },
          },
        },
      },
    },
    reviewGroups: {
      type: "array", minItems: 1, maxItems: 8,
      items: {
        type: "object", additionalProperties: false, required: ["group", "items"],
        properties: {
          workId: WORK_ID_REF,
          group: {
            type: "object", additionalProperties: false,
            properties: {
              groupId: GROUP_ID_REF,
              key: ID_REF,
              title: { type: "string", minLength: 1, maxLength: 120 },
              nextIntent: { anyOf: [{ type: "string", minLength: 1, maxLength: 2000 }, { type: "null" }] },
            },
          },
          items: {
            type: "array", minItems: 1, maxItems: 8,
            items: {
              type: "object", additionalProperties: false, required: ["itemIndex"],
              properties: {
                itemIndex: { type: "integer", minimum: 0, maximum: 7 },
                itemId: ITEM_ID_REF,
                key: ID_REF,
                label: { type: "string", minLength: 1, maxLength: 120 },
                role: { type: "string", enum: ["content", "plan", "character", "scene", "storyboard", "other"] },
                required: { type: "boolean" },
                purpose: { type: "string", enum: ["draft", "preview", "production"] },
                inputSources: { type: "array", maxItems: 64, items: SOURCE_REF },
                reviewInputs: {
                  type: "array", maxItems: 64,
                  description: "已认可来源（非新建目标）。",
                  items: {
                    type: "object", additionalProperties: false, required: ["groupId", "itemId", "source", "confirmationId"],
                    properties: { groupId: ID_REF, itemId: ID_REF, source: SOURCE_REF, confirmationId: ID_REF },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

// —— 窄工具到官方 ToolDelivery 契约映射（复用 validatorFor("ToolDelivery") 统一校验） ——

/** 仅由 resolveTextCreationDomain 的 text_continue UI 绑定分支产出的唯一已认可绑定。 */
export interface TextContinueApprovedBinding {
  readonly workId: string;
  readonly groupId: string;
  readonly itemId: string;
  readonly confirmationId: string;
  readonly source: ContentSource;
}

/** 显式标明省略 workId 出处：仅限内部 text_continue 服务端唯一认可绑定，禁止静默兜底必填字段。 */
export interface OmittedWorkIdBinding {
  readonly source: "text_continue_unique_approved_binding";
  readonly binding: TextContinueApprovedBinding;
}

export interface NormalizedTextDeliveryPlan {
  newWorkTitle: string | null;
  items: [DeliveryItem, ...DeliveryItem[]];
  reviewGroups?: Array<{ workId: string | null; group: ReviewGroupDelivery["group"]; items: ReviewGroupDelivery["items"] }>;
}

/** 仅未新建作品且存在确实省略 workId 键的 reviewGroups 条目时为 true，显式路径零额外核验。 */
export function hasOmittedReviewGroupWorkId(input: ToolDeliverTextDraft): boolean {
  return Boolean(
    input
    && input.newWorkTitle === undefined
    && Array.isArray(input.reviewGroups)
    && input.reviewGroups.some(
      entry => entry !== null && typeof entry === "object" && !Object.prototype.hasOwnProperty.call(entry, "workId"),
    ),
  );
}

function resolveOmittedGroupWorkId(
  entry: ToolDeliverTextDraftReviewGroup,
  gIndex: number,
  approvedBinding: TextContinueApprovedBinding | null,
  hasExplicitOtherWork: boolean,
): string {
  if (!approvedBinding) {
    throw new AgentToolError("INVALID_INPUT", "未提供 newWorkTitle 时，reviewGroups 必须提供既有 workId。");
  }
  if (hasExplicitOtherWork) {
    throw new AgentToolError("INVALID_INPUT", "本批 reviewGroups 涉及其他目标作品，存在跨目标歧义，不能省略 reviewGroups.workId。");
  }
  if (!Array.isArray(entry.items) || entry.items.length === 0) {
    throw new AgentToolError("INVALID_INPUT", "省略 reviewGroups.workId 时，审阅组必须包含至少一个审阅事项。");
  }
  // 逐组逐项核实本组自身已完整提供匹配的来源与认可凭据，不补来源/正文，也不允许借其他组顶替。
  for (const itemEntry of entry.items) {
    const hasMatchedSource = Array.isArray(itemEntry.inputSources)
      && itemEntry.inputSources.some(src => src && typeof src === "object" && sourceMatchesBound(approvedBinding.source, src));
    if (!hasMatchedSource) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `第 ${gIndex + 1} 组省略 reviewGroups.workId 时，组内每项均须显式提供匹配本轮唯一认可来源的 inputSources。`,
      );
    }
    const hasMatchedConfirmation = Array.isArray(itemEntry.reviewInputs)
      && itemEntry.reviewInputs.some(ri =>
        ri
        && typeof ri === "object"
        && ri.groupId === approvedBinding.groupId
        && ri.itemId === approvedBinding.itemId
        && ri.confirmationId === approvedBinding.confirmationId
        && ri.source
        && typeof ri.source === "object"
        && sourceMatchesBound(approvedBinding.source, ri.source));
    if (!hasMatchedConfirmation) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `第 ${gIndex + 1} 组省略 reviewGroups.workId 时，组内每项均须显式提供匹配本轮唯一认可事项、版本与 confirmationId 的 reviewInputs。`,
      );
    }
  }
  return approvedBinding.workId;
}

export function normalizeTextDraftDeliveryPlan(
  input: ToolDeliverTextDraft,
  omittedWorkIdBinding?: OmittedWorkIdBinding | null,
): NormalizedTextDeliveryPlan {
  if (!input || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 8) {
    throw new AgentToolError("INVALID_INPUT", "items 必须包含 1 到 8 份有效文字草稿。");
  }
  const newWorkTitle = input.newWorkTitle !== undefined ? input.newWorkTitle.trim() : null;
  if (input.newWorkTitle !== undefined) {
    if (!newWorkTitle) throw new AgentToolError("INVALID_INPUT", "作品标题不能为空。");
    if (!input.reviewGroups?.length) {
      throw new AgentToolError("INVALID_INPUT", "创建新作品时必须同时通过 reviewGroups 绑定审阅组与草稿，不能空建作品。");
    }
  }

  const items: DeliveryItem[] = input.items.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项草稿格式无效。`);
    }
    const mode = item.mode ?? "create";
    if (typeof item.title !== "string" || !item.title.trim()) {
      throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项标题不能为空。`);
    }
    const title = item.title.trim();

    const hasSectionsKey = Object.prototype.hasOwnProperty.call(item, "sections");
    if (hasSectionsKey) {
      if (!Array.isArray(item.sections) || item.sections.length === 0) {
        throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项 sections 必须为非空数组。`);
      }
      if (item.sections.some(s => !s || typeof s !== "object" || typeof s.title !== "string" || !s.title.trim() || typeof s.text !== "string" || !s.text.trim())) {
        throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项段落标题与正文不能为空。`);
      }
    }
    const hasSections = hasSectionsKey && Array.isArray(item.sections) && item.sections.length > 0;

    const hasNarrationKey = Object.prototype.hasOwnProperty.call(item, "narrationText");
    if (hasNarrationKey && (typeof item.narrationText !== "string" || !item.narrationText.trim())) {
      throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项 narrationText 不能为空白。`);
    }
    const hasNarration = hasNarrationKey && typeof item.narrationText === "string";

    const hasTextKey = Object.prototype.hasOwnProperty.call(item, "text");
    let resolvedText: string;
    if (hasTextKey) {
      if (typeof item.text !== "string") {
        throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项 text 必须为字符串。`);
      }
      // 显式提供 text 键一律遵循现有契约：无 sections 时不得为空或空白，复合稿原样保留不裁剪。
      if (!hasSections && !item.text.trim()) {
        throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项正文不能为空。`);
      }
      resolvedText = item.text;
    } else if (hasSections) {
      // 省略 text 且提供合规 sections：映射公开 Markdown 合法空引言。
      resolvedText = "";
    } else if (hasNarration) {
      // 省略 text 且提供完整 narrationText：映射公开 Markdown 正文为完整原句。
      resolvedText = item.narrationText!;
    } else {
      throw new AgentToolError("INVALID_INPUT", `第 ${idx + 1} 项正文不能为空。`);
    }

    const content: MarkdownContent = {
      format: "markdown",
      text: resolvedText,
      ...(hasNarration ? { narrationText: item.narrationText } : {}),
      ...(hasSections ? { sections: item.sections as [MarkdownSection, ...MarkdownSection[]] } : {}),
    };
    if (mode === "revise") {
      if (!item.artifactId || !item.baseRevisionId) {
        throw new AgentToolError("INVALID_INPUT", "mode=\"revise\" 必须同时提供 artifactId 与 baseRevisionId。");
      }
      return { mode: "revise", artifactId: item.artifactId, baseRevisionId: item.baseRevisionId, title, kind: item.kind, content };
    }
    if (item.artifactId !== undefined || item.baseRevisionId !== undefined) {
      throw new AgentToolError("INVALID_INPUT", "新建文字草稿不应携带 artifactId 或 baseRevisionId。");
    }
    return { mode: "create", title, kind: item.kind, content };
  });

  const approvedBinding = omittedWorkIdBinding?.source === "text_continue_unique_approved_binding"
    ? omittedWorkIdBinding.binding
    : null;
  const hasExplicitOtherWork = Boolean(
    approvedBinding
    && Array.isArray(input.reviewGroups)
    && input.reviewGroups.some(candidate =>
      candidate !== null
      && typeof candidate === "object"
      && Object.prototype.hasOwnProperty.call(candidate, "workId")
      && typeof candidate.workId === "string"
      && candidate.workId.trim() !== ""
      && candidate.workId !== approvedBinding.workId),
  );

  const reviewGroups = input.reviewGroups?.map((entry, gIndex) => {
    const hasWorkIdKey = Object.prototype.hasOwnProperty.call(entry, "workId");
    let resolvedWorkId: string | null;
    if (newWorkTitle !== null) {
      if (entry.workId !== undefined) {
        throw new AgentToolError("INVALID_INPUT", "提供 newWorkTitle 时应省略 reviewGroups.workId 以绑定新作品。");
      }
      resolvedWorkId = null;
    } else if (hasWorkIdKey) {
      // 显式提供 workId 键（含空串、空白、null、undefined 或错误 ID）一律走原门禁，绝不静默回填。
      if (typeof entry.workId !== "string" || !entry.workId.trim()) {
        throw new AgentToolError("INVALID_INPUT", "未提供 newWorkTitle 时，reviewGroups 必须提供既有 workId。");
      }
      resolvedWorkId = entry.workId;
    } else {
      resolvedWorkId = resolveOmittedGroupWorkId(entry, gIndex, approvedBinding, hasExplicitOtherWork);
    }

    const rawGroup = entry.group;
    if (rawGroup.groupId !== undefined && rawGroup.key !== undefined) {
      throw new AgentToolError("INVALID_INPUT", "绑定已有审阅组时不能同时传新建 key。");
    }
    const group: ReviewGroupDelivery["group"] = rawGroup.groupId !== undefined
      ? {
          mode: "existing", groupId: rawGroup.groupId,
          ...(rawGroup.title !== undefined ? { title: rawGroup.title.trim() } : {}),
          ...(rawGroup.nextIntent !== undefined ? { nextIntent: rawGroup.nextIntent } : {}),
        }
      : { mode: "create", key: rawGroup.key?.trim() || `grp_${gIndex + 1}`, title: rawGroup.title?.trim() ?? "", nextIntent: rawGroup.nextIntent ?? null };

    const mappedItems = entry.items.map((itemEntry, iIndex) => {
      if (itemEntry.itemId !== undefined && itemEntry.key !== undefined) {
        throw new AgentToolError("INVALID_INPUT", "绑定已有审阅事项时不能同时传新建 key。");
      }
      const targetItem: ReviewGroupDelivery["items"][number]["item"] = itemEntry.itemId !== undefined
        ? {
            mode: "existing", itemId: itemEntry.itemId,
            ...(itemEntry.label !== undefined ? { label: itemEntry.label.trim() } : {}),
            ...(itemEntry.role !== undefined ? { role: itemEntry.role } : {}),
            ...(itemEntry.required !== undefined ? { required: itemEntry.required } : {}),
          }
        : {
            mode: "create", key: itemEntry.key?.trim() || `item_${gIndex + 1}_${iIndex + 1}`,
            label: itemEntry.label?.trim() ?? "", role: itemEntry.role as TextReviewRole, required: itemEntry.required ?? true,
          };
      return {
        item: targetItem, itemIndex: itemEntry.itemIndex,
        inputSources: itemEntry.inputSources ?? [], reviewInputs: itemEntry.reviewInputs ?? [], purpose: itemEntry.purpose ?? "draft",
      };
    }) as ReviewGroupDelivery["items"];
    return { workId: resolvedWorkId, group, items: mappedItems };
  });

  const plan: NormalizedTextDeliveryPlan = {
    newWorkTitle,
    items: items as [DeliveryItem, ...DeliveryItem[]],
    ...(reviewGroups ? { reviewGroups } : {}),
  };
  const checked = validateOfficialToolDelivery(buildToolDeliveryFromPlan(plan, newWorkTitle !== null ? "work_precheck" : null));
  if (!checked.ok) throw new AgentToolError("INVALID_INPUT", checked.message);
  return plan;
}

export function buildToolDeliveryFromPlan(plan: NormalizedTextDeliveryPlan, createdWorkId: string | null): ToolDelivery {
  if (!plan.reviewGroups) return { items: plan.items };
  return {
    items: plan.items,
    reviewGroups: plan.reviewGroups.map(group => {
      const workId = group.workId ?? createdWorkId;
      if (!workId) throw new AgentToolError("INVALID_INPUT", "审阅组缺少目标作品 workId。");
      return { workId, group: group.group, items: group.items };
    }) as [ReviewGroupDelivery, ...ReviewGroupDelivery[]],
  };
}

export function extractDeliveryRefsFromPlan(plan: NormalizedTextDeliveryPlan) {
  return {
    revisions: plan.items.flatMap(item => item.mode === "revise" ? [{ artifactId: item.artifactId, revisionId: item.baseRevisionId }] : []),
    sources: (plan.reviewGroups ?? []).flatMap(group => group.items.flatMap(entry => entry.inputSources)),
    reviewInputs: (plan.reviewGroups ?? []).flatMap(group => group.items.flatMap(entry => entry.reviewInputs)),
  };
}

// —— 保守轻量路由（复用既有 stripQuoted / removeReportedClauses / instruction_facts / review-intent） ——

const CLAUSE_SPLIT_RE = /[，,。！？!?;；\n]+|\.(?!\d)/u;
const EXTRA_ASK_OR_SKILL_RE =
  /[?？]|(?:吗|(?<![这那怎什多])么(?=$|[\s，,。!；;])|为什么|为啥|为何|怎么|如何|怎样|能不能|可不可以|要不要|是否|顺便|另外|请问|回答|解答|解释|推荐|建议|评分|打分|分析|聊聊|讨论|\/skill:|技能|\bskill\b|\b(?:what|why|how|which|can\s+you|could\s+you|explain|recommend|suggest|answer)\b)/iu;
const NEGATION_CLAUSE_RE =
  /^(?:这次|这轮|本次|本轮|先|暂)?(?:请|麻烦)?(?:不要|不用|不必|无需|无须|别|勿|禁|禁止|不再|不(?:生成|制作|做|出|配|剪|搜|找|渲|导)|don'?t|do\s+not|without|skip\b|no\s+(?:video|image|audio|voice|music|media|render|edit))/iu;
const NEGATION_PIVOT_RE = /(?:但|不过|而是|然后|接着|再|\bthen\b|\bbut\b)/iu;
const NEGATES_TEXT_RE = /(?:写|改|拟|口播|旁白|脚本|分镜|文案|草稿|\bscript\b|\bstoryboard\b)/iu;
const NON_TEXT_TOOL_RE =
  /(?:素材|作品库|热榜|榜单|趋势|联网|提案|报价|预算|积分|进度|审片|抽帧|字幕|配音|朗读|配乐|音乐|bgm|剪辑|混剪|拼接|裁切|渲染|出片|导出|定稿|入库|代码|工程|参考图|封面|首帧|尾帧|小样|样片|原片|成片|上传|导入|\b(?:render|edit|search|stock|library|trends|subtitle|caption|dub|music|proposal|code|flow|colab|pexels)\b|(?:生成|合成|制作|拍(?:摄)?|录(?:制)?|画|配|剪|搜(?:索)?|找|查|看|读)[^，,。！？!?;；\n]{0,8}(?:画面|图片|图像|视频|音频|声音|语音|动画))/iu;
const TEXT_CREATE_RE =
  /(?:写|拟|创作|起草|出|给|改|修订|修改|润色|draft|write|revise)[^，,。！？!?;；\n]{0,24}(?:口播|旁白|台词|解说词|讲解词|脚本|分镜|文案|大纲|提纲|文稿|script|narration|storyboard|copy)/iu;
const WORK_REVIEW_RE =
  /(?:(?:放|存|写|提|交)(?:到|进|入)?(?:新)?作品|作品(?:里|中)?(?:让我?|给我?)?审|审稿|审阅|\bfor\s+(?:my\s+)?review\b|\bin\s+a\s+work\b)/iu;
const TEXT_ONLY_RE = /(?:只[做写要交出]纯?文字|纯文字|就停|\btext[\s-]only\b)/iu;
const POST_APPROVAL_TEXT_RE = /(?:认可|确认|审完|同意)[^。！？!?\n]{0,24}(?:分镜|脚本|文案|大纲|旁白|口播|storyboard|script)/iu;
const NEUTRAL_CONTINUE_BUTTON_RE =
  /^(?:已?认可「[^」\n]{1,120}」(?:\s*v\d+\s*)?这版(?:脚本|方案|角色设定|场景设定|分镜|内容)(?:[,，]请继续制作|并继续制作)。?|用\s*v\d+\s*继续)$/u;

function hasNonTextToolSignal(text: string): boolean {
  const cleaned = removeReportedClauses(stripQuoted(text));
  if (!cleaned) return false;
  return cleaned.split(CLAUSE_SPLIT_RE).map(c => c.trim()).filter(Boolean)
    .some(clause => !(NEGATION_CLAUSE_RE.test(clause) && !NEGATION_PIVOT_RE.test(clause)) && NON_TEXT_TOOL_RE.test(clause));
}

export interface PureTextRouteAssessment {
  eligible: boolean;
  hasPostApprovalTextStep: boolean;
}

/** 轻量保守判定单条用户文本是否严格属于纯文字创作/审稿；任何疑问、混合目标或不确定一律返回 false 回退 normal。 */
export function assessPureTextRoute(text: string): PureTextRouteAssessment {
  const deny: PureTextRouteAssessment = { eligible: false, hasPostApprovalTextStep: false };
  const normalized = text.normalize("NFKC").trim();
  if (!normalized || isExplicitStopOrCancel(normalized) || isWatchOnlyInstruction(normalized)) return deny;
  const videoRead = assessMediaReadIntent(normalized, "video");
  const subtitleRead = assessMediaReadIntent(normalized, "subtitles");
  const candRead = assessCandidateReviewIntent(normalized);
  if (videoRead.requested || videoRead.explicitRevision || subtitleRead.requested || candRead.visualAllowed || candRead.transcriptAllowed) {
    return deny;
  }

  const active = removeReportedClauses(stripQuoted(normalized));
  if (!active || EXTRA_ASK_OR_SKILL_RE.test(active)) return deny;

  let hasCreate = false;
  let hasWorkReview = false;
  let hasTextOnly = false;
  for (const clause of active.split(CLAUSE_SPLIT_RE).map(c => c.trim()).filter(Boolean)) {
    if (NEGATION_CLAUSE_RE.test(clause)) {
      if (NEGATION_PIVOT_RE.test(clause) || NEGATES_TEXT_RE.test(clause)) return deny;
      hasTextOnly = true;
      continue;
    }
    if (NON_TEXT_TOOL_RE.test(clause)) return deny;
    if (TEXT_CREATE_RE.test(clause)) hasCreate = true;
    if (WORK_REVIEW_RE.test(clause)) hasWorkReview = true;
    if (TEXT_ONLY_RE.test(clause)) hasTextOnly = true;
  }
  return hasCreate && hasWorkReview && (hasTextOnly || /审稿|审阅|review/iu.test(active))
    ? { eligible: true, hasPostApprovalTextStep: POST_APPROVAL_TEXT_RE.test(active) }
    : deny;
}

function factsCompatibleWithTextDomain(message: Pick<MessageRow, "text" | "instruction_facts_json">): boolean {
  const facts = readInstructionFacts(message);
  if (!facts || facts.delegated || facts.requiresSubtitles || facts.recentUploadBackReference || facts.pureStatusInquiry || facts.subtitleGoal === "positive") {
    return false;
  }
  if (hasExtendedInstructionFacts(facts)) {
    return !(facts.watchOnly || facts.explicitStopOrCancel || facts.explicitFlowEdit || facts.rawClipsOnly || facts.renderWaitKind === "subtitle_only");
  }
  return !isWatchOnlyInstruction(message.text) && !isExplicitStopOrCancel(message.text);
}

function hasBusyConversationState(db: AgentDatabase, ownerId: string, conversationId: string, requestId: string): boolean {
  return Boolean(
    stmt(db, `SELECT 1 FROM director_continuations WHERE continuation_request_id = ? OR (owner_id = ? AND conversation_id = ? AND state IN ('armed_on_proposal','waiting_for_run','enqueued','running')) LIMIT 1`)
      .get(requestId, ownerId, conversationId)
    || stmt(db, "SELECT 1 FROM production_runs WHERE conversation_id = ? AND state IN ('queued','running','unknown','cancel_requested') LIMIT 1").get(conversationId)
    || stmt(db, "SELECT 1 FROM proposals WHERE conversation_id = ? AND state = 'ready' LIMIT 1").get(conversationId)
    || stmt(db, "SELECT 1 FROM edit_jobs WHERE conversation_id = ? AND state IN ('queued','running','ready') LIMIT 1").get(conversationId),
  );
}

function isPureTextWork(db: AgentDatabase, ownerId: string, conversationId: string, work: WorkRow): boolean {
  if (workInFlight(db, work.id)) return false;
  const state = parseCreationState(work);
  if (state.editJobId || state.groups.some(g => g.items.some(i => !TEXT_REVIEW_ROLES.has(i.role)))) return false;
  if (stmt(db, "SELECT 1 FROM artifacts WHERE owner_id = ? AND conversation_id = ? AND (work_id = ? OR work_id IS NULL) AND kind NOT IN ('script','prompt','analysis') LIMIT 1").get(ownerId, conversationId, work.id)) {
    return false;
  }
  const mem = readWorkDirectorMemoryRow(db, ownerId, conversationId, work.id)?.memory;
  return !(mem && (mem.shots.length > 0 || mem.referenceSamples.length > 0 || mem.latestSubtitle || mem.goal?.targetDurationSeconds != null));
}

function findOriginatingRequest(db: AgentDatabase, artifactId: string, revisionId: string): { requestId: string; editedByUser: boolean } | null {
  let cursor: string | null = revisionId;
  let editedByUser = false;
  for (let depth = 0; depth < 32 && cursor; depth++) {
    const rev = getRevisionRow(db, artifactId, cursor);
    if (!rev) return null;
    if (rev.request_id) return { requestId: rev.request_id, editedByUser };
    editedByUser = true;
    cursor = rev.base_revision_id;
  }
  return null;
}

export interface TextCreationResolution {
  domain: TextCreationDomain;
  requestId: string;
  messageId: string;
  workId: string | null;
  /** 仅 UI 绑定审阅继续（服务端唯一认可绑定）填充；首轮草稿与自然语言续作恒为 null。 */
  approvedBinding: TextContinueApprovedBinding | null;
  fastFinishEligible: boolean;
  hint: string;
}

/** 仅基于已读初始消息做零数据库查询的候选预筛：非纯文字/审阅继续候选立即返回 false，不触发任何忙态或历史查询。 */
export function isTextCreationCandidateMessage(
  message: Pick<
    MessageRow,
    | "role"
    | "kind"
    | "text"
    | "feedback_json"
    | "review_context_json"
    | "review_confirmation_json"
    | "uploads_json"
    | "library_selections_json"
    | "references_json"
    | "instruction_facts_json"
  >,
): boolean {
  if (
    message.role !== "user"
    || message.kind !== "chat"
    || message.feedback_json !== null
    || (message.review_context_json !== null && message.review_confirmation_json !== null)
  ) {
    return false;
  }
  let uploads: unknown;
  let libs: unknown;
  let refs: Partial<MessageReferences>;
  try {
    uploads = message.uploads_json ? (JSON.parse(message.uploads_json) as UploadAttachment[]) : [];
    libs = message.library_selections_json ? (JSON.parse(message.library_selections_json) as unknown[]) : [];
    refs = JSON.parse(message.references_json) as Partial<MessageReferences>;
  } catch {
    return false;
  }
  if (
    !Array.isArray(uploads)
    || uploads.length > 0
    || !Array.isArray(libs)
    || libs.length > 0
    || (refs.proposalIds?.length ?? 0) > 0
    || (refs.runIds?.length ?? 0) > 0
    || (refs.materialBatchIds?.length ?? 0) > 0
  ) {
    return false;
  }
  if (!factsCompatibleWithTextDomain(message)) return false;

  if (message.review_context_json !== null || message.review_confirmation_json !== null) {
    const boundCtx = projectBoundContinueContext(message);
    if (!boundCtx || !isSourceBoundContinueContext(boundCtx)) return false;
    return NEUTRAL_CONTINUE_BUTTON_RE.test(message.text.normalize("NFKC").trim())
      || assessPureTextRoute(message.text).eligible;
  }
  return assessPureTextRoute(message.text).eligible;
}

/** 保守准入纯文字受限域（text_draft / text_continue）；混合目标、提问、附件、技能、坏事实或不确定均返回 null 交回 normal。 */
export function resolveTextCreationDomain(
  db: AgentDatabase,
  requestId: string,
  messageId: string,
  options?: { allowDeliveryClosed?: boolean },
): TextCreationResolution | null {
  if (!db.open || !requestId || !messageId) return null;
  const request = stmt(db, "SELECT * FROM requests WHERE id = ?").get(requestId) as RequestRow | undefined;
  if (
    !request
    || (request.state !== "queued" && request.state !== "running")
    || request.stop_requested !== 0
    || (!options?.allowDeliveryClosed && request.delivery_closed !== 0)
    || request.skill_id !== null
    || request.message_id !== messageId
  ) {
    return null;
  }
  const scope = { ownerId: request.owner_id, conversationId: request.conversation_id };
  const message = stmt(db, "SELECT * FROM messages WHERE id = ? AND owner_id = ?").get(messageId, scope.ownerId) as MessageRow | undefined;
  if (!message || message.conversation_id !== scope.conversationId || message.request_id !== request.id || !isTextCreationCandidateMessage(message)) {
    return null;
  }

  const conversation = getConversation(db, request.owner_id, request.conversation_id);
  if (!conversation || conversation.archived_at) return null;
  if (hasBusyConversationState(db, scope.ownerId, scope.conversationId, request.id)) return null;

  const userRows = stmt(db, "SELECT id FROM messages WHERE conversation_id = ? AND owner_id = ? AND request_id = ? AND role = 'user' ORDER BY created_seq ASC, rowid ASC")
    .all(scope.conversationId, scope.ownerId, request.id) as { id: string }[];
  if (userRows.length !== 1 || userRows[0]?.id !== messageId) return null;

  const refs = JSON.parse(message.references_json) as Partial<MessageReferences>;

  const rawTarget = message.target_json ?? request.target_json;
  const target = rawTarget ? (JSON.parse(rawTarget) as Target) : null;
  const isTextArt = (id: string) => {
    const art = getArtifactRow(db, scope.ownerId, id);
    return Boolean(art && art.conversation_id === scope.conversationId && TEXT_ARTIFACT_KINDS.has(art.kind));
  };
  if (target && !isTextArt(target.artifactId)) return null;
  if ((refs.artifacts ?? []).some(ref => !isTextArt(ref.artifactId))) return null;

  // 分支 1：UI 绑定审阅继续（「认可并继续」或「用这版继续」）
  const boundCtx = projectBoundContinueContext(message);
  if (message.review_context_json !== null || message.review_confirmation_json !== null) {
    if (!boundCtx || !isSourceBoundContinueContext(boundCtx)) return null;
    let bound: ReturnType<typeof verifyBoundContinueSource>;
    try { bound = verifyBoundContinueSource(db, scope, boundCtx); } catch { return null; }
    const works = listWorkRows(db, scope.conversationId, 2);
    if (works.length !== 1 || works[0]!.id !== bound.workId || !isPureTextWork(db, scope.ownerId, scope.conversationId, works[0]!)) return null;
    if (target?.workId && target.workId !== bound.workId) return null;
    const work = works[0]!;
    const group = parseCreationState(work).groups.find(g => g.id === bound.groupId);
    const item = group?.items.find(i => i.id === bound.itemId);
    if (!group || !item || !TEXT_REVIEW_ROLES.has(item.role) || !item.draft || !item.approved || !item.confirmationId || !sameContentSource(item.draft, bound.source) || !sameContentSource(item.approved, bound.source)) {
      return null;
    }
    if (group.nextIntent && hasNonTextToolSignal(group.nextIntent)) return null;

    let editedByUser = false;
    let originRequestId: string | null = null;
    let metaExtra = "";
    if (bound.source.kind === "artifact_revision") {
      const art = getArtifactRow(db, scope.ownerId, bound.source.artifactId);
      const rev = art && art.conversation_id === scope.conversationId ? getRevisionRow(db, bound.source.artifactId, bound.source.revisionId) : undefined;
      if (!art || !rev || !TEXT_ARTIFACT_KINDS.has(art.kind) || art.head_revision_id !== rev.id || rev.digest !== bound.source.digest || rowToArtifactRevision(rev).content.format !== "markdown") {
        return null;
      }
      const origin = findOriginatingRequest(db, art.id, rev.id);
      if (origin) { originRequestId = origin.requestId; editedByUser = origin.editedByUser; }
      metaExtra = `,approvedArtifactId:${art.id},approvedRevisionId:${rev.id},approvedVersion:v${rev.revision_number}`;
    }

    if (!NEUTRAL_CONTINUE_BUTTON_RE.test(message.text.normalize("NFKC").trim())) {
      if (!assessPureTextRoute(message.text).eligible) return null;
    } else {
      if (!originRequestId) return null;
      const originMsgs = stmt(db, "SELECT * FROM messages WHERE owner_id = ? AND conversation_id = ? AND request_id = ? AND role = 'user' AND kind = 'chat' ORDER BY created_seq ASC, rowid ASC")
        .all(scope.ownerId, scope.conversationId, originRequestId) as MessageRow[];
      if (originMsgs.length === 0 || !originMsgs.every(factsCompatibleWithTextDomain)) return null;
      const originRoutes = originMsgs.map(m => assessPureTextRoute(m.text));
      if (!originRoutes.every(r => r.eligible) || !originRoutes.some(r => r.hasPostApprovalTextStep)) return null;

      const intervening = stmt(db, "SELECT * FROM messages WHERE owner_id = ? AND conversation_id = ? AND role = 'user' AND created_seq > ? AND created_seq < ? ORDER BY created_seq ASC, rowid ASC")
        .all(scope.ownerId, scope.conversationId, originMsgs.at(-1)!.created_seq, message.created_seq) as MessageRow[];
      if (intervening.some(row => {
        const u = row.uploads_json ? (JSON.parse(row.uploads_json) as unknown[]) : [];
        const l = row.library_selections_json ? (JSON.parse(row.library_selections_json) as unknown[]) : [];
        return (Array.isArray(u) && u.length > 0) || (Array.isArray(l) && l.length > 0) || hasNonTextToolSignal(row.text);
      })) {
        return null;
      }
    }

    const approvedBinding: TextContinueApprovedBinding = {
      workId: work.id,
      groupId: group.id,
      itemId: item.id,
      confirmationId: item.confirmationId,
      source: bound.source,
    };
    const hint = `系统纯文字续作指引：meta={kind:text_continue,workId:${work.id},approvedGroupId:${group.id},approvedItemId:${item.id},confirmationId:${item.confirmationId}${metaExtra},approvedEditedByUser:${editedByUser}}。${
      editedByUser
        ? "已认可文稿经用户手动修改，请先调 read_artifact 核对最新正文，再用 deliver_text_draft 在原 workId 下交付新审阅组并附 inputSources 与精确 reviewInputs（含 confirmationId）；新建组/项省 groupId/itemId，短分镜只用 text，不得另建新作品，交付后停手等审阅。"
        : "已认可来源与精确 confirmationId 已在 frame-current-state.works 中就绪，请直接调用一次 deliver_text_draft 在原 workId 下交付本轮纯文字审阅组并附 inputSources 与精确 reviewInputs（含 confirmationId）；新建组/项省 groupId/itemId，短分镜只用 text，不得另建新作品，交付后停手等审阅。"
    }`;
    return { domain: "text_continue", requestId: request.id, messageId: message.id, workId: work.id, approvedBinding, fastFinishEligible: true, hint };
  }

  // 分支 2：自然语言纯文字首轮或按已认可稿继续
  if (!assessPureTextRoute(message.text).eligible) return null;
  const works = listWorkRows(db, scope.conversationId, 2);
  const artifactCount = Number(stmt(db, "SELECT COUNT(*) FROM artifacts WHERE owner_id = ? AND conversation_id = ?").pluck().get(scope.ownerId, scope.conversationId) ?? 0);

  if (works.length === 0 && artifactCount === 0 && target === null) {
    return {
      domain: "text_draft", requestId: request.id, messageId: message.id, workId: null, approvedBinding: null, fastFinishEligible: true,
      hint: "系统纯文字首轮指引：meta={kind:text_draft,existingWorks:0}。请直接调用一次 deliver_text_draft 交付本轮正式文字草稿：入新作品审稿传 newWorkTitle 并用 reviewGroups 绑定新审阅组与事项（禁空建，省 groupId/itemId）；纯口播只交 narrationText 并省略 text；交付后立即停手等审阅。",
    };
  }
  if (works.length === 1 && isPureTextWork(db, scope.ownerId, scope.conversationId, works[0]!)) {
    const work = works[0]!;
    if (target?.workId && target.workId !== work.id) return null;
    const hasApproved = parseCreationState(work).groups.some(g => g.items.some(i => i.approved !== null && i.confirmationId !== null));
    if (hasApproved || target !== null) {
      return {
        domain: "text_continue", requestId: request.id, messageId: message.id, workId: work.id, approvedBinding: null, fastFinishEligible: true,
        hint: `系统纯文字续作指引：meta={kind:text_continue,workId:${work.id},hasTarget:${target !== null}}。请复用 frame-current-state.works 中的既有 workId、已认可来源（inputSources）与精确 confirmationId（reviewInputs），用 deliver_text_draft 交付本轮纯文字草稿（新建组/项省 groupId/itemId，改已有稿先按需 read_artifact 再 mode="revise"）；不得另建新作品，交付后停手等审阅。`,
      };
    }
  }
  return null;
}

// —— 精简 [frame-current-state] 上下文投影（仅用于纯文字创作受限域） ——

export interface CompactTextFrameArtifactDigest {
  artifactId: string; title: string; kind: string; workId: string | null;
  headRevisionId: string | null; headRevisionNumber: number; digest: string | null;
}

export function buildCompactTextFrameContext(params: {
  conversationId: string; requestId: string; actionSourceMessageId: string; deliveryClosed: boolean;
  turnAuthorization: TurnAuthorizationGuidance; editingWorkId: string | null; target: Target | null;
  reviewConfirmation: ReviewConfirmation | null; reviewContext: ReviewContext | null;
  feedback: readonly WorkFeedbackView[]; works: readonly Work[]; referencedWorkIds: readonly string[];
  artifacts: readonly CompactTextFrameArtifactDigest[]; lockedArtifactIds: readonly string[];
}): Record<string, unknown> {
  const { turnAuthorization } = params;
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
      ...(turnAuthorization.excludedGenerationTracks.length > 0 ? { excludedGenerationTracks: turnAuthorization.excludedGenerationTracks } : {}),
      ...(turnAuthorization.tightenedByNewerUnconsumed ? { tightenedByNewerUnconsumed: true } : {}),
    },
    ...(params.editingWorkId ? { editingWorkId: params.editingWorkId } : {}),
    ...(params.target ? { target: params.target } : {}),
    ...(params.reviewConfirmation ? { reviewConfirmation: params.reviewConfirmation } : {}),
    ...(params.reviewContext ? { reviewContext: params.reviewContext } : {}),
    ...(params.feedback.length > 0 ? { feedback: params.feedback } : {}),
    ...(params.works.length > 0 ? { works: params.works } : {}),
    ...(params.referencedWorkIds.length > 0 ? { referencedWorkIds: params.referencedWorkIds } : {}),
    ...(params.artifacts.length > 0 ? { artifacts: params.artifacts } : {}),
    ...(params.lockedArtifactIds.length > 0 ? { lockedArtifactIds: params.lockedArtifactIds } : {}),
  };
}

// —— 实证纯文字交付校验与确定性收尾 ——

export interface VerifiedTextDeliveryItem {
  artifactId: string; revisionId: string; title: string; kind: string;
  revisionNumber: number; workId: string | null; workTitle: string | null; itemLabel: string | null;
}

export interface VerifiedTextDeliveryStatus {
  receiptId: string;
  requestId: string;
  items: VerifiedTextDeliveryItem[];
}

function findWorkItemMeta(
  db: AgentDatabase, scope: { ownerId: string; conversationId: string },
  target: { workId: string; groupId: string; itemId: string }, expectedRev: RevisionRef,
): { workTitle: string; itemLabel: string } | null {
  const work = getWorkRow(db, scope.ownerId, target.workId);
  if (!work || work.conversation_id !== scope.conversationId) return null;
  const item = parseCreationState(work).groups.find(g => g.id === target.groupId)?.items.find(i => i.id === target.itemId);
  if (!item || item.draft?.kind !== "artifact_revision" || item.draft.artifactId !== expectedRev.artifactId || item.draft.revisionId !== expectedRev.revisionId) {
    return null;
  }
  return { workTitle: work.title, itemLabel: item.label };
}

/** 基于 SQLite 实时状态实证核验单一纯文字交付回执完整落库。 */
export function inspectTextDeliveryStatus(
  db: AgentDatabase, scope: { ownerId: string; conversationId: string }, requestId: string, receiptId: string,
): VerifiedTextDeliveryStatus | null {
  if (!db.open || !requestId || !receiptId) return null;
  const req = stmt(db, "SELECT id, owner_id, conversation_id, delivery_closed FROM requests WHERE id = ?")
    .get(requestId) as { id: string; owner_id: string; conversation_id: string; delivery_closed: number } | undefined;
  if (!req || req.owner_id !== scope.ownerId || req.conversation_id !== scope.conversationId || req.delivery_closed !== 1) return null;

  const row = stmt(db, "SELECT receipt_id, receipt_json FROM request_deliveries WHERE request_id = ?")
    .get(requestId) as { receipt_id: string; receipt_json: string } | undefined;
  if (!row || row.receipt_id !== receiptId) return null;

  let receipt: DeliveryReceipt;
  try { receipt = JSON.parse(row.receipt_json) as DeliveryReceipt; } catch { return null; }
  if (receipt.receiptId !== receiptId || receipt.requestId !== requestId || receipt.deliveryClosed !== true || receipt.revisions.length === 0) return null;

  const targetByIndex = new Map(receipt.reviewTargets.map(t => [t.itemIndex, t]));
  const items: VerifiedTextDeliveryItem[] = [];
  for (let index = 0; index < receipt.revisions.length; index++) {
    const ref = receipt.revisions[index]!;
    const art = getArtifactRow(db, scope.ownerId, ref.artifactId);
    const rev = art && art.conversation_id === scope.conversationId ? getRevisionRow(db, ref.artifactId, ref.revisionId) : undefined;
    if (!art || !rev || rev.request_id !== requestId || !TEXT_ARTIFACT_KINDS.has(art.kind) || rowToArtifactRevision(rev).content.format !== "markdown") {
      return null;
    }
    const target = targetByIndex.get(index);
    let workId: string | null = art.work_id;
    let workTitle: string | null = null;
    let itemLabel: string | null = null;
    if (target) {
      const meta = findWorkItemMeta(db, scope, target, ref);
      if (!meta) return null;
      workId = target.workId;
      workTitle = meta.workTitle;
      itemLabel = meta.itemLabel;
    }
    items.push({ artifactId: art.id, revisionId: rev.id, title: art.title, kind: art.kind, revisionNumber: rev.revision_number, workId, workTitle, itemLabel });
  }
  return { receiptId, requestId, items };
}

export function formatTextDeliveryReply(status: VerifiedTextDeliveryStatus): string {
  const joined = status.items.map(item => `「${item.itemLabel || item.title}」v${item.revisionNumber}`).join("、");
  const works = [...new Set(status.items.map(item => item.workTitle).filter((t): t is string => Boolean(t)))];
  if (works.length === 1) return `已将「${works[0]}」的${joined}放入作品审阅区供你审稿，本轮先停在这里；认可或需要修改时告诉我。`;
  if (works.length > 1) return `已将${joined}分别放入对应作品审阅区供你审稿，本轮先停在这里；认可或需要修改时告诉我。`;
  return `已交付${joined}供你审稿，本轮先停在这里；需要修改或继续时告诉我。`;
}
