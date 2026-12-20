import type { RenderParameters } from "../../shared/agent/generated/contracts.js";
import { getMessageRow, getRequestRow } from "./conversation-store.js";
import { cutClock, frame } from "./cut-clock.js";
import type { AgentDatabase } from "./db.js";
import { getContinuationForRequest } from "./director/continuation.js";
import {
  extractEmbeddedScriptTailFlowText,
  isContinuationCancelOrDefer,
  isolateCurrentTurnClause,
  isPureStatusInquiry,
  splitInstructionAndEmbeddedScript,
  stripQuoted,
} from "./director/delegation-intent.js";
import {
  assessMediaReadIntent,
  isPurelyQuotedOrReportedText,
  isWatchOnlyInstruction,
  removeReportedClauses,
} from "./director/review-intent.js";
import { readInstructionFacts } from "./instruction-facts.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { RunRow } from "./production-store.js";

/**
 * 内部真口型指令：严禁由 Pi 或客户端自行传入 authorized，仅由宿主查库核实真实用户授权与本人证据后生成。
 */
export interface LipSyncDirective {
  segmentIndex: number;
  inputSlot: number;
  /** 严格限定为原始单人说话视频自身路径（完整音画作为同人口形库）。 */
  corpusFilePath: string;
  /** 本段在原源片内的中心时间点（毫秒），用于超长源片就近截取有界同人口形库。 */
  corpusCenterMs: number;
  /** 可选：来自本会话/作品已核实参考图或已锚定同人素材的身份参照路径，用于在 Python 侧拦截非授权他人分镜。 */
  identityReferencePath?: string;
  /** 最终 cutClock 上的精确替换起止帧 [startFrame, endFrame) 与起止毫秒。 */
  startFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
  activeFrames: number;
  /** 对应最终时钟上的目标新配音文件与切片起止毫秒。 */
  narrationFilePath: string;
  narrationSliceStartMs: number;
  narrationSliceDurationMs: number;
  /** 可审查授权来源消息 ID（均为同 owner、同会话 role='user'）。 */
  sourceMessageIds: readonly string[];
}

export interface LipSyncAuthorizationResult {
  authorized: boolean;
  mode: "turn" | "continuation" | "none";
  sourceMessageIds: string[];
  /** 若用户在授权中点名了特定对象（非通用代词），提取出该名称用于核验同人参考图/素材归属，严禁硬编码人物名。 */
  namedSubjectCue?: string;
  blockedReason?: string;
}

export type LipIdentityConstraintMode =
  | "reference_image"
  | "matched_slot_anchor"
  | "single_slot"
  | "unverified_blocked"
  | "none";

export interface AuthorizedSpeakerEvidence {
  constraintMode: LipIdentityConstraintMode;
  identityReferencePath?: string;
  /** 非空时，仅允许这些已核实归属授权人物的 blobId 参与口型替换，其他分镜一律保护跳过。 */
  allowedBlobIds?: ReadonlySet<string>;
  blockedReasonCode?:
    | "SPEAKER_IDENTITY_UNVERIFIED"
    | "SPEAKER_IDENTITY_AMBIGUOUS"
    | "MULTI_SPEAKER_SLOT_UNVERIFIED";
  blockedMessage?: string;
}

export interface LipSyncSkippedSegment {
  segmentIndex: number;
  startMs: number;
  endMs: number;
  protectedFrames: number;
  code:
    | "NON_VIDEO"
    | "ORIGINAL_AUDIO_PRESERVED"
    | "PICTURE_REPLACEMENT_SOURCE"
    | "NO_NARRATION_OVERLAP"
    | "AUDIO_PROTECTION_ACTIVE"
    | "MISSING_SOURCE_FILE"
    | "SPEAKER_IDENTITY_UNVERIFIED"
    | "SPEAKER_IDENTITY_AMBIGUOUS"
    | "MULTI_SPEAKER_SLOT_UNVERIFIED";
  message: string;
}

export interface LipSyncPlanResult {
  directives: LipSyncDirective[];
  skipped: LipSyncSkippedSegment[];
  warnings: string[];
  identityConstraint: LipIdentityConstraintMode;
}

export interface PersistedLipMouthRoi {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 持久化写入 finishing_qc.detail 的紧凑可审查口型摘要（严禁含文件路径、原文本、逐帧大数组）。 */
export interface PersistedLipSyncSegmentAudit {
  segmentIndex: number;
  status: "applied" | "partial_fallback" | "fallback_original" | "skipped";
  startMs: number;
  endMs: number;
  activeFrames: number;
  protectedFrames: number;
  multiFaceFrames?: number;
  occludedFrames?: number;
  reasonCode?: string;
  meanSeamL1?: number;
  meanOpenVoicedPx?: number;
  meanOpenSilentPx?: number;
  mouthRoi?: PersistedLipMouthRoi;
}

/** 校验成片像素坐标下的嘴部 ROI 框，仅在坐标非负、宽高为正整数且未越界时返回纯 4 字段对象。 */
export function sanitizePersistedMouthRoi(
  roi: unknown,
  frameWidth?: number,
  frameHeight?: number,
): PersistedLipMouthRoi | undefined {
  if (!roi || typeof roi !== "object") return undefined;
  const { x, y, width, height } = roi as Record<string, unknown>;
  if (
    typeof x !== "number" || !Number.isInteger(x)
    || typeof y !== "number" || !Number.isInteger(y)
    || typeof width !== "number" || !Number.isInteger(width)
    || typeof height !== "number" || !Number.isInteger(height)
  ) {
    return undefined;
  }
  if (x < 0 || y < 0 || width <= 0 || height <= 0) {
    return undefined;
  }
  if (frameWidth !== undefined || frameHeight !== undefined) {
    if (
      typeof frameWidth !== "number" || !Number.isFinite(frameWidth) || frameWidth <= 0
      || typeof frameHeight !== "number" || !Number.isFinite(frameHeight) || frameHeight <= 0
    ) {
      return undefined;
    }
    if (x + width > frameWidth || y + height > frameHeight) {
      return undefined;
    }
  }
  return { x, y, width, height };
}

export interface PersistedLipSyncAudit {
  authorized: boolean;
  authMode: "turn" | "continuation" | "none";
  sourceMessageCount: number;
  identityConstraint: LipIdentityConstraintMode;
  segments: PersistedLipSyncSegmentAudit[];
}

// 单行无引号（或未闭合引号）台词/稿件声明清理，补充 stripQuoted 与 splitInstructionAndEmbeddedScript 的行内场景。
const INLINE_SCRIPT_ASSIGN_RE =
  /(?:^|[，,。！？!?;；\n]\s*)(?:(?:新|新版|完整|最新|以下|下面|本次|本版|视频|配音|口播)?(?:讲解稿|讲解词|解说稿|解说词|旁白稿|旁白词|旁白|口播稿|口播词|配音稿|配音文案|配音文本|字幕稿|字幕内容|字幕文本|台词稿|台词内容|台词|脚本文案|脚本正文|脚本|文案|原话|示例))(?:内容|正文|文本)?\s*(?:是|为|[:：])\s*[^，,。！？!?;；\n]+|\b(?:script|narration|voiceover(?:\s+(?:text|script|line))?|transcript|caption|dialogue|quote|example)\s*(?:is|reads|says|[:=])\s*[^.!?\n;]+/giu;

// 极窄的非授权主体范围保护子句（如“不要改其他人的口型”“不要修改背景和衣着”），避免合法边界声明误触发口型否定。
const NON_SUBJECT_TARGET_SRC =
  "(?:(?:其他|其它|其余|别的?|旁)人|他人|非本人|(?:其他|其它|其余|别的?)(?:部位|地方|区域|部分|镜头|角色|人物)|衣着|衣服|服装|服饰|背景|场景|发型|配饰|光影|色调|构图|画幅|字幕|配乐|背景音乐|bgm)";
const NON_SUBJECT_LIST_SRC = `${NON_SUBJECT_TARGET_SRC}(?:\\s*(?:和|与|及|、|或|以及)\\s*${NON_SUBJECT_TARGET_SRC})*`;
const NON_SUBJECT_PROTECTION_CLAUSE_RE = new RegExp(
  `^(?:且|并|并且|同时|另外|而|但|不过|也)?(?:请)?(?:(?:我|本人)?(?:没|没有|未|不)(?:授权|允许|同意)(?:你)?|不要|别|勿|请勿|不用|无需|不必|不能|不可|不允许|不许|不准|禁止)(?:再|去)?(?:改|修改|动|改动|修|修复|修正|换|更换|替换|调整|同步|影响|处理)(?:到)?\\s*${NON_SUBJECT_LIST_SRC}(?:的?(?:口型|嘴型|画面|脸部?|动作))?$`
  + `|^(?:且|并|并且|同时|另外|而|但|不过|也)?${NON_SUBJECT_LIST_SRC}(?:的?(?:口型|嘴型|画面|脸部?|动作))?(?:都|也|均|一律|全部)?(?:(?:不要|别|勿|不用|无需|不允许|禁止)(?:改|修改|动|修|修复|修正|换|调整|同步)|保持原样|保留原样|保持不变|维持原样|不动|不改|不修|不变)$`,
  "iu",
);
const NO_WAIT_PERMISSION_RE =
  /(?:不用|不要|不必|无需|无须)(?:再)?(?:等我(?:确认|看完|回复|再说)?|问我|再问(?:我)?|征求我)|\b(?:no\s+need\s+to\s+wait(?:\s+for\s+me)?|don'?t\s+wait(?:\s+for\s+me)?|without\s+waiting(?:\s+for\s+me)?)\b/giu;

// 统一口型名词与动作词表，确保否定护栏对称覆盖正向授权动词（防止“不要修复”等漏放）。
const LIP_NOUN_SRC = "(?:口型|嘴型)";
const LIP_ACTION_VERB_SRC =
  "(?:换|改|修改|改动|修|修复|修正|调整|调|重做|重建|对齐|同步|更换|替换|动|处理|重绘|匹配|贴合)";
const LIP_COMPOUND_SRC =
  "(?:(?:换|改|修|对|调)口型|口型(?:同步|修正|修复|调整|替换|更换|重做|重建|修改|对齐|匹配)|(?:换|改|修|对|调)嘴型|嘴型(?:同步|修正|修复|调整|替换|更换|重做|重建|修改|对齐|匹配)|lip[-\\s]?sync)";

// 明确禁止/否定/权限拒绝/保原声/锁点/停手/只要原片（任一命中即否定优先一票否决）
const HARD_VETO_RE = new RegExp(
  [
    "(?:停手|先停|停止修改|别动画面|不要动画面|别改画面|不要改画面|不改画面|保留原画面|保持原画面|原画面不动|只要原片|先要原片|仅要原片|只要原始素材|保留原片不动)",
    "(?:保原声|保留原声|保持原声|原声不动|原声不变|保留原音|保持原音|只用原声|仅用原声|不换配音|不要换配音|别换配音|不用新配音|不要新配音|不替换原声|不要替换原声|\\b(?:keep|preserve)\\s+(?:the\\s+)?original\\s+audio\\b|\\boriginal\\s+audio\\s+only\\b)",
    "(?:锁点|锁切点|锁定切点|锁定时间点|保留切点|保持切点|不改切点|不要改切点|别改切点|切点不动|切点不变|\\b(?:lock(?:ed)?|keep|preserve)\\s+(?:the\\s+)?cut\\s+points?\\b)",
    "(?:不动口型|不改口型|不修口型|不换口型|不动嘴型|不改嘴型|不修嘴型|保留原?口型|保持原?口型|原口型不变|保留原?嘴型|保持原?嘴型|(?:保留|保持|维持)(?:她|他|主角|主播|人物|发言人)?(?:本人)?的?(?:原)?(?:口型|嘴型))",
    `(?:不要|别|勿|请勿|禁止|严禁|不许|不准|不得|不能|不可|不可以|不允许|不用|无需|无须|不必|不需|不需要|取消|停止|中止|拒绝|免去|跳过|放弃|暂不|先不|还不|不再|没让|没叫|没要|不想|不愿)\\s*(?:再|去|给|为|帮|帮我|给我|你|擅自|自动|直接|继续|重新)?[^。！？!?\\n，,；;]{0,20}(?:${LIP_COMPOUND_SRC}|${LIP_ACTION_VERB_SRC}[^。！？!?\\n，,；;]{0,14}${LIP_NOUN_SRC}|(?:把|将)[^。！？!?\\n，,；;]{0,14}${LIP_NOUN_SRC}[^。！？!?\\n，,；;]{0,8}${LIP_ACTION_VERB_SRC})`,
    `(?:口型|嘴型)[^。！？!?\\n，,；;]{0,10}(?:不要|别|勿|请勿|不用|无需|不必|不能|不可|不允许|不许|不准|禁止|停止|取消|拒绝|暂不|先不|保持原样|保留原样|保持不变|不动|不改|不修|不换|不调|不做|不替换|不重建)`,
    "(?:(?:我|本人|我们|用户)?(?:并)?(?:没|没有|未|未曾|从未)(?:授权|允许|同意|准许|批准|认可|许可|委托|让(?:你)?|叫(?:你)?)|(?:不|并非|不是|并不是)(?:授权|允许|同意|准许|批准|许可|委托)|(?:无权|未经授权|未获授权|拒绝授权|撤回授权|撤销授权|收回授权|取消授权|(?:撤回|撤销|收回|取消)[^。！？!?\\n，,；;]{0,8}(?:口型|嘴型)[^。！？!?\\n，,；;]{0,4}(?:授权|允许|同意)))",
    "\\b(?:no|not|don'?t|do\\s+not|didn'?t|did\\s+not|never|forbid|skip|without|refuse|decline|stop|cancel|revoke|unauthorized|unauthorised)\\b[^.!?\\n;]{0,36}\\b(?:lip[-\\s]?sync|lips?|mouth(?:\\s+(?:replace|edit|sync|shape|movement))?|authoriz(?:e|ed|ation)|allow(?:ed)?|consent|permission)\\b",
    "\\b(?:keep|preserve|leave)\\b[^.!?\\n,;]{0,20}\\b(?:the\\s+)?(?:original\\s+)?(?:lips?|mouth|video|footage)\\b[^.!?\\n,;]{0,16}\\b(?:unchanged|as\\s+is|intact|untouched)\\b",
  ].join("|"),
  "iu",
);

const CONDITIONAL_OR_NON_ACTIVE_RE = new RegExp(
  [
    "[?？]",
    "(?:吗|(?<![这那怎什多])么(?=$|[\\s，,。！？!?;；])|呢(?=$|[\\s，,。！？!?;；]))",
    "(?:要不要|需不需要|用不用|能不能|可不可以|行不行|好不好|是不是|是否|怎么|如何|能否|可否|试试看|如果|要是|假如|倘若|万一|假设|一旦|除非)",
    "(?:授权|允许|同意|准许|修正|修复|调整|同步|重做|重建|修|改|换)过",
    "(?:^|[.!?;,\\n]\\s*)(?:can|could|would|should|shall|will|may|do|does|did|is|are|how|what|why|whether)\\b",
    "\\b(?:if|unless|whether|maybe|perhaps|might|previously|last\\s+time|yesterday|used\\s+to|already\\s+(?:synced|fixed|authorized|allowed))\\b",
  ].join("|"),
  "iu",
);

// 正向授权兜底防线：同分句内含残余否定词时绝不跨否定匹配为同意。
const RESIDUAL_NEGATION_RE =
  /(?:不要|别|勿|请勿|禁止|严禁|不许|不准|不得|不能|不可|不可以|不允许|不用|无需|无须|不必|不需|不需要|取消|停止|中止|拒绝|暂不|先不|不再|没授权|没有授权|未授权|不授权|未允许|不同意|没同意|未同意|无权|撤回|撤销|收回|并非|不是|\b(?:no|not|don'?t|do\s+not|didn'?t|did\s+not|never|forbid|skip|without|refuse|stop|cancel|revoke|unauthorized)\b)/iu;

const EXPLICIT_LIP_GRANT_RE = new RegExp(
  [
    `(?:允许|同意|授权|准许|可以|请|帮我|帮忙|给我|麻烦|要求|需要|按新?配音|根据新?配音|用新?配音|配合新?配音|对着新?配音|依据新?配音|跟着新?配音|贴合新?配音)[^。！？!?\\n；;]{0,44}(?:${LIP_COMPOUND_SRC}|${LIP_ACTION_VERB_SRC}[^。！？!?\\n，,；;]{0,12}${LIP_NOUN_SRC}|(?:把|将)[^。！？!?\\n，,；;]{0,12}${LIP_NOUN_SRC}[^。！？!?\\n，,；;]{0,8}${LIP_ACTION_VERB_SRC})`,
    `(?:修正|修复|调整|重建|重做|同步|对齐|更换|替换|匹配|贴合)[^。！？!?\\n，,；;]{0,12}${LIP_NOUN_SRC}[^。！？!?\\n；;]{0,24}(?:配音|新音|旁白|对齐|同步|保持原样)`,
    "\\b(?:allow|authorize|consent\\s+to|please|help\\s+me|go\\s+ahead\\s+and|sync|fix|adjust|match|replace|align)\\b[^.!?\\n;]{0,36}\\b(?:lip[-\\s]?sync|lip\\s+movement|mouth\\s+(?:shape|movement|sync)|(?:her|his|the)\\s+lips?)\\b",
  ].join("|"),
  "iu",
);

const MENTIONS_LIP_RE = /(?:口型|嘴型|lip[-\s]?sync|\blips?\b|mouth\s+(?:shape|movement|sync))/iu;

function stripLipScopeProtection(text: string): string {
  const withoutNoWait = text.replace(NO_WAIT_PERMISSION_RE, " ");
  return withoutNoWait
    .split(/[，,。！？!?;；\n]+/u)
    .map(c => c.trim())
    .filter(Boolean)
    .filter(clause => !NON_SUBJECT_PROTECTION_CLAUSE_RE.test(clause))
    .join("，");
}

function cleanInstructionForLip(text: string): string {
  return stripQuoted(text).replace(INLINE_SCRIPT_ASSIGN_RE, " ").replace(/\s+/g, " ").trim();
}

// 通用角色泛称（非点名特定专有人名）
const GENERIC_SPEAKER_NOUNS = new Set([
  "主播", "主角", "主持人", "发言人", "主讲人", "说话人", "讲师", "人物", "本人",
  "她", "他", "我", "画面", "视频", "原片", "口播", "视频里", "镜头里", "本项目里",
]);
const NON_SUBJECT_METHOD_PREFIX_RE = /^(?:按|照着?|根据|依据|基于|用|以|配合|跟着|跟随|对着|贴合|参照|结合)/u;
const NON_SUBJECT_MEDIA_NOUN_RE = /(?:配音|旁白|音频|声音|原声|人声|语音|画面|视频|原片|素材|口播|解说|台词|文案|脚本|新音)/u;

/**
 * 通用提取用户授权句中明确点名的特定授权人物线索（绝不硬编码任何专案或人物名）。
 * 例：“允许用本项目里张三本人的画面，按新配音修正他的口型” -> “张三”；
 * 例：“请根据新配音同步主角口型” -> undefined（属于通用角色称谓）。
 */
export function extractNamedSubjectCue(userTexts: readonly string[]): string | undefined {
  const patterns = [
    /(?:本项目里|项目里|视频里|素材里|画面里|只允许|仅允许|允许用|仅修|只修)([\u4e00-\u9fffA-Za-z0-9_-]{1,12}?)本人(?:的)?/u,
    /(?:只|仅|允许|请|帮我)(?:给|为|对)?([\u4e00-\u9fffA-Za-z0-9_-]{1,12}?)(?:本人)?(?:修|改|换|修正|修复|同步|调整)(?:她|他)?(?:的)?(?:口型|嘴型)/u,
    /(?:修正|修复|调整|同步|更换|改|修)([\u4e00-\u9fffA-Za-z0-9_-]{1,12}?)(?:本人)?的(?:口型|嘴型)/u,
  ];
  for (const raw of userTexts) {
    const text = cleanInstructionForLip(splitInstructionAndEmbeddedScript(raw).instruction);
    if (!text) continue;
    for (const re of patterns) {
      const m = re.exec(text);
      const rawName = m?.[1]?.trim();
      if (!rawName) continue;
      const cleaned = rawName
        .replace(/^(?:(?:刚才|刚刚|之前|先前|上次|上回|已|刚)?(?:上传|导入|生成|录制|拍摄|发来)的?|某位?|这位?|那位?|该|此|一名|一位|一个|本项目里|项目里的?|里的?|的)+/u, "")
        .trim();
      if (!cleaned || cleaned.length > 10) continue;
      if (GENERIC_SPEAKER_NOUNS.has(cleaned)) continue;
      if (NON_SUBJECT_METHOD_PREFIX_RE.test(cleaned) || NON_SUBJECT_MEDIA_NOUN_RE.test(cleaned)) continue;
      if (/^(?:某位?|这位?|那位?)?(?:主播|主角|主持人|发言人|主讲人|说话人|讲师|人物|口播)$/u.test(cleaned)) continue;
      return cleaned;
    }
  }
  return undefined;
}

function hasExplicitGrantInText(text: string): boolean {
  const guarded = stripLipScopeProtection(text);
  if (!guarded || CONDITIONAL_OR_NON_ACTIVE_RE.test(guarded)) return false;
  if (!RESIDUAL_NEGATION_RE.test(guarded)) {
    return EXPLICIT_LIP_GRANT_RE.test(guarded);
  }
  return guarded
    .split(/[，,]+/u)
    .map(c => c.trim())
    .some(clause => clause.length > 0 && !RESIDUAL_NEGATION_RE.test(clause) && EXPLICIT_LIP_GRANT_RE.test(clause));
}

function checkLipVeto(surface: string, mentionsLip: boolean): { authorized: false; blockedReason?: string } | null {
  if (!surface) return null;
  if (isWatchOnlyInstruction(surface)) {
    return mentionsLip
      ? { authorized: false, blockedReason: "本轮用户指令含只看/先别修改约束，已禁止口型替换并保留原画面。" }
      : { authorized: false };
  }
  if (isContinuationCancelOrDefer(surface)) {
    return mentionsLip
      ? { authorized: false, blockedReason: "本轮用户指令含停手/暂缓/只要原片约束，已禁止口型替换并保留原画面。" }
      : { authorized: false };
  }
  if (assessMediaReadIntent(surface, "video").confirmFirst) {
    return mentionsLip
      ? { authorized: false, blockedReason: "本轮用户指令要求先确认方案再修改，已禁止口型替换并保留原画面。" }
      : { authorized: false };
  }
  if (HARD_VETO_RE.test(surface)) {
    return mentionsLip
      ? { authorized: false, blockedReason: "本轮用户指令含保原声/锁点/不改口型或否定约束，已禁止口型替换并保留原画面。" }
      : { authorized: false };
  }
  return null;
}

/**
 * 纯函数判定已核实真实用户文本列表是否包含明确换口型授权且无任何负向禁令。
 * 复用 delegation-intent 与 review-intent 既有文本切分、引文/转述/历史隔离与保护判定，否定优先一票否决。
 */
export function evaluateLipSyncUserTexts(userTexts: readonly string[]): {
  authorized: boolean;
  namedSubjectCue?: string;
  blockedReason?: string;
} {
  const cleaned = userTexts.map(t => t.normalize("NFKC").trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return { authorized: false };
  }
  const mentionsLip = cleaned.some(text => MENTIONS_LIP_RE.test(text));
  const activeGrantTexts: string[] = [];

  for (const raw of cleaned) {
    const { instruction, embeddedScript } = splitInstructionAndEmbeddedScript(raw);
    if (embeddedScript) {
      const tailFlow = stripLipScopeProtection(cleanInstructionForLip(extractEmbeddedScriptTailFlowText(embeddedScript)));
      const tailVeto = checkLipVeto(tailFlow, mentionsLip);
      if (tailVeto) return tailVeto;
    }

    const strippedInstruction = cleanInstructionForLip(instruction);
    if (!strippedInstruction) continue;

    const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(strippedInstruction);
    // 明确“上次…，这次…”历史对比只按当前回合检查；无转折的纯历史句绝不产生授权，若含否定仍按否定优先拦截。
    const vetoSurface = stripLipScopeProtection(hadHistoryWithoutCurrent ? strippedInstruction : current);
    const veto = checkLipVeto(vetoSurface, mentionsLip);
    if (veto) return veto;

    if (
      hadHistoryWithoutCurrent
      || !current
      || isPurelyQuotedOrReportedText(raw)
      || isPureStatusInquiry(current)
      || /[?？]/u.test(strippedInstruction)
    ) {
      continue;
    }

    const active = removeReportedClauses(current);
    if (active) {
      activeGrantTexts.push(active);
    }
  }

  const hasExplicitGrant = activeGrantTexts.some(text => hasExplicitGrantInText(text));
  if (!hasExplicitGrant) {
    return { authorized: false };
  }
  const namedSubjectCue = extractNamedSubjectCue(activeGrantTexts);
  return {
    authorized: true,
    ...(namedSubjectCue ? { namedSubjectCue } : {}),
  };
}

function evaluateAuthorizedMessageRows(
  rows: readonly { id: string; text: string; instruction_facts_json: string | null }[],
  mode: "turn" | "continuation",
): LipSyncAuthorizationResult {
  if (rows.length === 0) {
    return { authorized: false, mode, sourceMessageIds: [] };
  }
  const mentionsLip = rows.some(row => MENTIONS_LIP_RE.test(row.text.normalize("NFKC")));
  const activeRows: { id: string; text: string }[] = [];
  for (const row of rows) {
    const facts = readInstructionFacts(row);
    if (facts?.cancelOrDefer) {
      return {
        authorized: false,
        mode,
        sourceMessageIds: [],
        ...(mentionsLip ? { blockedReason: "本轮冻结指令事实含停手/暂缓/只要原片约束，已禁止口型替换并保留原画面。" } : {}),
      };
    }
    if (facts?.pureStatusInquiry) {
      continue;
    }
    activeRows.push({ id: row.id, text: row.text });
  }
  if (activeRows.length === 0) {
    return { authorized: false, mode, sourceMessageIds: [] };
  }
  const decision = evaluateLipSyncUserTexts(activeRows.map(r => r.text));
  return {
    authorized: decision.authorized,
    mode,
    sourceMessageIds: decision.authorized ? activeRows.map(r => r.id) : [],
    ...(decision.namedSubjectCue ? { namedSubjectCue: decision.namedSubjectCue } : {}),
    ...(decision.blockedReason ? { blockedReason: decision.blockedReason } : {}),
  };
}

/**
 * 唯一可信授权入口：仅通过 run.source_request_id 查库核实同 owner、同会话的真实 role='user' 消息；
 * 续剪阶段严格遵循 pi-tools.ts:2134 口径核验 continuation.source_message_id，绝不接受 Pi/客户端自填标志。
 */
export function resolveRealUserLipAuthorization(
  db: AgentDatabase,
  run: Pick<RunRow, "owner_id" | "conversation_id" | "source_request_id">,
): LipSyncAuthorizationResult {
  const sourceRequestId = run.source_request_id?.trim();
  if (!sourceRequestId) {
    return { authorized: false, mode: "none", sourceMessageIds: [] };
  }

  const continuation = getContinuationForRequest(db, sourceRequestId);
  if (continuation) {
    if (
      continuation.owner_id !== run.owner_id
      || continuation.conversation_id !== run.conversation_id
      || continuation.state === "cancelled"
      || continuation.state === "expired"
      || continuation.state === "failed"
    ) {
      return {
        authorized: false,
        mode: "continuation",
        sourceMessageIds: [],
        blockedReason: "续剪归属或状态不满足口型授权核验要求，已保留原画面。",
      };
    }
    const sourceReq = getRequestRow(db, run.owner_id, continuation.source_request_id);
    if (sourceReq && (sourceReq.stop_requested > 0 || sourceReq.state === "stopped")) {
      return {
        authorized: false,
        mode: "continuation",
        sourceMessageIds: [],
        blockedReason: "原请求已停手或终止，已取消口型替换并保留原画面。",
      };
    }
    const sourceMsg = getMessageRow(db, continuation.owner_id, continuation.source_message_id);
    if (
      !sourceMsg
      || sourceMsg.owner_id !== run.owner_id
      || sourceMsg.conversation_id !== run.conversation_id
      || sourceMsg.role !== "user"
    ) {
      return {
        authorized: false,
        mode: "continuation",
        sourceMessageIds: [],
        blockedReason: "续剪源用户消息缺失或归属不符，保守关闭口型替换。",
      };
    }
    const extraUserRows = db.prepare(
      `SELECT id, text, instruction_facts_json FROM messages
       WHERE owner_id = ? AND conversation_id = ? AND role = 'user'
         AND request_id IN (?, ?) AND id != ?
       ORDER BY created_seq ASC, rowid ASC`,
    ).all(run.owner_id, run.conversation_id, continuation.source_request_id, sourceRequestId, sourceMsg.id) as {
      id: string;
      text: string;
      instruction_facts_json: string | null;
    }[];

    return evaluateAuthorizedMessageRows(
      [
        { id: sourceMsg.id, text: sourceMsg.text, instruction_facts_json: sourceMsg.instruction_facts_json },
        ...extraUserRows,
      ],
      "continuation",
    );
  }

  const req = getRequestRow(db, run.owner_id, sourceRequestId);
  if (!req || req.owner_id !== run.owner_id || req.conversation_id !== run.conversation_id) {
    return { authorized: false, mode: "none", sourceMessageIds: [] };
  }
  if (req.stop_requested > 0 || req.state === "stopped") {
    return {
      authorized: false,
      mode: "turn",
      sourceMessageIds: [],
      blockedReason: "本轮请求已收到停手指令，已关闭口型替换。",
    };
  }

  const byId = new Map<string, { id: string; text: string; instruction_facts_json: string | null }>();
  const primary = getMessageRow(db, run.owner_id, req.message_id);
  if (
    primary
    && primary.owner_id === run.owner_id
    && primary.conversation_id === run.conversation_id
    && primary.role === "user"
  ) {
    byId.set(primary.id, {
      id: primary.id,
      text: primary.text,
      instruction_facts_json: primary.instruction_facts_json,
    });
  }
  const turnRows = db.prepare(
    `SELECT id, text, instruction_facts_json FROM messages
     WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
     ORDER BY created_seq ASC, rowid ASC`,
  ).all(req.id, run.owner_id, run.conversation_id) as {
    id: string;
    text: string;
    instruction_facts_json: string | null;
  }[];
  for (const row of turnRows) {
    byId.set(row.id, row);
  }
  if (byId.size === 0) {
    return { authorized: false, mode: "turn", sourceMessageIds: [] };
  }

  return evaluateAuthorizedMessageRows([...byId.values()], "turn");
}

interface ExactRevisionRef {
  artifactId: string;
  revisionId: string;
}

interface ResolvedMediaRef {
  kind: "image" | "video";
  blobId: string;
  digest: string;
  label: string;
  source: "message_ref" | "message_upload" | "work_library_import";
}

function parseMessageReferencesObject(raw: string | null | undefined): ExactRevisionRef[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const artifacts = (parsed as { artifacts?: unknown }).artifacts;
    if (!Array.isArray(artifacts)) return [];
    const out: ExactRevisionRef[] = [];
    for (const item of artifacts) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.artifactId === "string" && rec.artifactId && typeof rec.revisionId === "string" && rec.revisionId) {
        out.push({ artifactId: rec.artifactId, revisionId: rec.revisionId });
      }
    }
    return out;
  } catch {
    return [];
  }
}

interface ParsedUploadRef {
  source?: ExactRevisionRef;
  blobId?: string;
  mimeType?: string;
  fileName?: string;
}

function parseMessageUploads(raw: string | null | undefined): ParsedUploadRef[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: ParsedUploadRef[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const src = rec.source && typeof rec.source === "object" ? (rec.source as Record<string, unknown>) : null;
      const facts = rec.facts && typeof rec.facts === "object" ? (rec.facts as Record<string, unknown>) : null;
      out.push({
        ...(src && typeof src.artifactId === "string" && typeof src.revisionId === "string"
          ? { source: { artifactId: src.artifactId, revisionId: src.revisionId } }
          : {}),
        ...(typeof rec.blobId === "string" && rec.blobId ? { blobId: rec.blobId } : {}),
        ...(typeof rec.mimeType === "string" && rec.mimeType ? { mimeType: rec.mimeType } : {}),
        ...(facts && typeof facts.fileName === "string" && facts.fileName ? { fileName: facts.fileName } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function resolveExactRevisionMedia(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  ref: ExactRevisionRef,
  source: "message_ref" | "message_upload",
  labelFallback?: string,
): ResolvedMediaRef | null {
  // 严格按精确 (artifactId, revisionId) 查修订，绝不用 head_revision_id 替代；
  // 同时仅要求 production_blobs 同主人 owner_id（允许 library_import 链接原会话同主人 blob），并限制 artifact 属于当前会话且不跨无关作品。
  const row = db.prepare(
    `SELECT a.kind, a.title, a.work_id, b.id AS blob_id, b.digest, b.mime_type
     FROM artifacts a
     JOIN artifact_revisions r ON r.id = ? AND r.artifact_id = a.id
     JOIN revision_blob_links l ON l.revision_id = r.id
     JOIN production_blobs b ON b.id = l.blob_id AND b.owner_id = ?
     WHERE a.id = ? AND a.owner_id = ? AND a.conversation_id = ?
       AND (a.work_id IS NULL OR a.work_id = ?)`,
  ).get(ref.revisionId, ownerId, ref.artifactId, ownerId, conversationId, workId) as
    | { kind: string; title: string; work_id: string | null; blob_id: string; digest: string; mime_type: string }
    | undefined;
  if (!row) return null;
  if (row.kind === "image" || row.mime_type.startsWith("image/")) {
    return { kind: "image", blobId: row.blob_id, digest: row.digest, label: labelFallback || row.title, source };
  }
  if (row.kind === "video" || row.mime_type.startsWith("video/")) {
    return { kind: "video", blobId: row.blob_id, digest: row.digest, label: labelFallback || row.title, source };
  }
  return null;
}

/**
 * 严格使用真实关联的精确参考图/精确修订证据约束授权说话人身份，防止“只许甲却改了独自说话的乙”：
 *   - 正确解析生产线上 messages.references_json ({artifacts:[{artifactId,revisionId}],...}) 与 uploads_json ([{source:{artifactId,revisionId},blobId,...}])；
 *   - 正确支持当前作品显式 library_import 精确修订链接原会话同主人 blob（不以 b.conversation_id=current 误滤）；
 *   - 严禁检索同会话无关作品同名图、严禁用 head 替代显式 revisionId、严禁仅凭标题猜人、严禁将多张附件全部当成本人；
 *   - 多参考图或无法唯一确定授权本人时保守阻断（SPEAKER_IDENTITY_AMBIGUOUS / SPEAKER_IDENTITY_UNVERIFIED），无证据绝不越权。
 */
export function resolveAuthorizedSpeakerEvidence(args: {
  db: AgentDatabase;
  blobs: Pick<ProductionBlobs, "filePath">;
  run: Pick<RunRow, "owner_id" | "conversation_id" | "work_id">;
  auth: LipSyncAuthorizationResult;
  candidateSlots: ReadonlyArray<{ slot: number; blobId: string; digest: string; filePath: string }>;
}): AuthorizedSpeakerEvidence {
  const { db, blobs, run, auth, candidateSlots } = args;
  if (!auth.authorized || candidateSlots.length === 0) {
    return { constraintMode: "none" };
  }

  const uniqueSlots = [...new Set(candidateSlots.map(s => s.slot))];
  const candidateBlobIdSet = new Set(candidateSlots.map(s => s.blobId));
  const cue = auth.namedSubjectCue?.trim();
  const cueLower = cue?.toLowerCase();

  // 1) 收集本轮真实授权 user 消息上精确引用的修订（references_json.artifacts）与上传附件（uploads_json）
  const refImagesByBlob = new Map<string, ResolvedMediaRef>();
  const refVideosByBlob = new Map<string, ResolvedMediaRef>();

  const recordMedia = (media: ResolvedMediaRef | null) => {
    if (!media) return;
    if (media.kind === "image") {
      if (!refImagesByBlob.has(media.blobId)) refImagesByBlob.set(media.blobId, media);
    } else if (media.kind === "video") {
      if (!refVideosByBlob.has(media.blobId)) refVideosByBlob.set(media.blobId, media);
    }
  };

  for (const msgId of auth.sourceMessageIds) {
    const row = getMessageRow(db, run.owner_id, msgId);
    if (!row || row.owner_id !== run.owner_id || row.conversation_id !== run.conversation_id) continue;

    // 1a) references_json = { artifacts: RevisionRef[], proposalIds, runIds, materialBatchIds }
    for (const ref of parseMessageReferencesObject(row.references_json)) {
      recordMedia(resolveExactRevisionMedia(db, run.owner_id, run.conversation_id, run.work_id, ref, "message_ref"));
    }

    // 1b) uploads_json = [{ source: { artifactId, revisionId }, blobId, mimeType, facts: { fileName } }]
    for (const up of parseMessageUploads(row.uploads_json)) {
      let resolved: ResolvedMediaRef | null = null;
      if (up.source) {
        resolved = resolveExactRevisionMedia(
          db,
          run.owner_id,
          run.conversation_id,
          run.work_id,
          up.source,
          "message_upload",
          up.fileName,
        );
      }
      if (!resolved && up.blobId) {
        // 仅同主人 blob（不限 b.conversation_id，兼容跨会话同主人素材引用），核实 mimeType
        const blobRow = db.prepare(
          `SELECT id, digest, mime_type FROM production_blobs WHERE id = ? AND owner_id = ?`,
        ).get(up.blobId, run.owner_id) as { id: string; digest: string; mime_type: string } | undefined;
        if (blobRow) {
          const mime = up.mimeType ?? blobRow.mime_type;
          if (mime.startsWith("image/")) {
            resolved = { kind: "image", blobId: blobRow.id, digest: blobRow.digest, label: up.fileName ?? "", source: "message_upload" };
          } else if (mime.startsWith("video/")) {
            resolved = { kind: "video", blobId: blobRow.id, digest: blobRow.digest, label: up.fileName ?? "", source: "message_upload" };
          }
        }
      }
      recordMedia(resolved);
    }
  }

  // 2) 补充仅限当前作品（a.work_id = run.work_id）显式落库的 library_import 精确图片修订（绝不查无关作品或 work_id IS NULL！）
  if (run.work_id) {
    const workImportImgs = db.prepare(
      `SELECT a.title, b.id AS blob_id, b.digest
       FROM artifacts a
       JOIN artifact_revisions r ON r.id = a.head_revision_id AND r.artifact_id = a.id
       JOIN revision_blob_links l ON l.revision_id = r.id
       JOIN production_blobs b ON b.id = l.blob_id AND b.owner_id = ?
       WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
         AND a.kind = 'image'
         AND r.origin_kind = 'library_import'
       ORDER BY a.created_seq ASC`,
    ).all(run.owner_id, run.owner_id, run.conversation_id, run.work_id) as Array<{
      title: string;
      blob_id: string;
      digest: string;
    }>;
    for (const img of workImportImgs) {
      recordMedia({
        kind: "image",
        blobId: img.blob_id,
        digest: img.digest,
        label: img.title,
        source: "work_library_import",
      });
    }
  }

  // 3) 决策参考图身份锚点（严格防歧义：多张附件/导入图不得全当本人或任选一张！）
  const allRefImages = [...refImagesByBlob.values()];
  if (allRefImages.length > 0) {
    let selectedImg: ResolvedMediaRef | null = null;
    if (allRefImages.length === 1) {
      const only = allRefImages[0]!;
      if (cueLower && only.source === "work_library_import") {
        // 作品库导入图在点名特定人物时须标签明确对应，避免把无关产品/场景图误认作本人参考图
        if (only.label.toLowerCase().includes(cueLower)) {
          selectedImg = only;
        }
      } else {
        // 本轮授权消息唯一精确附带/引用的参考图，或未点名限制下的当前作品唯一导入参考图
        selectedImg = only;
      }
    } else {
      // 多张参考图：若点名了特定对象，仅当恰有唯一一张精确关联参考图标签命中该对象时采信；否则一律判歧义保守阻断！
      if (cueLower) {
        const matched = allRefImages.filter(img => img.label.toLowerCase().includes(cueLower));
        if (matched.length === 1) {
          selectedImg = matched[0]!;
        } else {
          return {
            constraintMode: "unverified_blocked",
            blockedReasonCode: "SPEAKER_IDENTITY_AMBIGUOUS",
            blockedMessage: `本轮/当前作品关联了 ${allRefImages.length} 张参考图且无法唯一确定授权人物（命中 ${matched.length} 张），为防止误改他人已保守跳过并保留原画面。`,
          };
        }
      } else {
        return {
          constraintMode: "unverified_blocked",
          blockedReasonCode: "SPEAKER_IDENTITY_AMBIGUOUS",
          blockedMessage: `本轮/当前作品关联了 ${allRefImages.length} 张参考图，存在多人物/多物体歧义，为防止误改他人已保守跳过并保留原画面。`,
        };
      }
    }

    if (selectedImg) {
      return {
        constraintMode: "reference_image",
        identityReferencePath: blobs.filePath(selectedImg.digest),
      };
    }
  }

  // 4) 无唯一精确参考图时，检查授权消息是否唯一精确引用了当前渲染中的某一条视频修订（绝不凭标题猜人！）
  const matchedMsgVideos = [...refVideosByBlob.values()].filter(v => candidateBlobIdSet.has(v.blobId));
  if (matchedMsgVideos.length === 1) {
    const onlyVid = matchedMsgVideos[0]!;
    const slotMatch = candidateSlots.find(s => s.blobId === onlyVid.blobId);
    return {
      constraintMode: "matched_slot_anchor",
      allowedBlobIds: new Set([onlyVid.blobId]),
      ...(slotMatch ? { identityReferencePath: slotMatch.filePath } : {}),
    };
  }
  if (matchedMsgVideos.length > 1) {
    return {
      constraintMode: "unverified_blocked",
      blockedReasonCode: "SPEAKER_IDENTITY_AMBIGUOUS",
      blockedMessage: `授权消息关联了 ${matchedMsgVideos.length} 条不同候选视频且无唯一参考图锚定，无法确保均为同一授权人物，已保守跳过并保留原画面。`,
    };
  }

  // 5) 点名了特定人物，却无任何真实关联的精确参考图或唯一视频修订证据 -> 严禁凭标题猜人，直接保守拦截
  if (cue) {
    return {
      constraintMode: "unverified_blocked",
      blockedReasonCode: "SPEAKER_IDENTITY_UNVERIFIED",
      blockedMessage: "授权中点名了特定人物，但本轮授权消息及当前作品未找到唯一精确关联的参考图证据，为防止误改他人已保守跳过并保留原画面。",
    };
  }

  // 6) 未点名特定人物但渲染含多路不同视频源且无参考图绑定 -> 禁止跨源盲改
  if (uniqueSlots.length > 1) {
    return {
      constraintMode: "unverified_blocked",
      blockedReasonCode: "MULTI_SPEAKER_SLOT_UNVERIFIED",
      blockedMessage: "当前成片包含多条不同视频源且缺少唯一参考图绑定身份，为防止误改非授权说话人已保守跳过并保留原画面。",
    };
  }

  return { constraintMode: "single_slot" };
}

/**
 * 在真实用户授权与同人证据约束通过后，按最终 cutClock 与静音原片/新配音重叠范围规划内部 LipSyncDirective。
 */
export function planMixedConcatLipDirectives(args: {
  parameters: Extract<RenderParameters, { assembly: "mixed_concat" }>;
  auth: LipSyncAuthorizationResult;
  videoFilePathsBySlot: ReadonlyMap<number, string>;
  videoBlobIdsBySlot?: ReadonlyMap<number, string>;
  speakerEvidence?: AuthorizedSpeakerEvidence;
  narrationFilePath: string | null;
  narrationDurationMs: number;
}): LipSyncPlanResult {
  const { parameters, auth, videoFilePathsBySlot, videoBlobIdsBySlot, speakerEvidence, narrationFilePath, narrationDurationMs } = args;
  const clock = cutClock(parameters.segments, parameters.fps);
  const identityConstraint: LipIdentityConstraintMode = speakerEvidence?.constraintMode ?? "none";

  if (!auth.authorized) {
    return {
      directives: [],
      skipped: [],
      warnings: auth.blockedReason ? [auth.blockedReason] : [],
      identityConstraint: "none",
    };
  }

  const warnings: string[] = [];
  const skipped: LipSyncSkippedSegment[] = [];
  const directives: LipSyncDirective[] = [];

  if (parameters.audioProtection === "copy_if_compatible") {
    warnings.push("当前成片启用了原声无损保护（copy_if_compatible），为保护原声已跳过真口型替换并保留原画面。");
    return {
      directives: [],
      skipped: parameters.segments.map((seg, segmentIndex) => ({
        segmentIndex,
        startMs: clock[segmentIndex]!.start,
        endMs: clock[segmentIndex]!.start + seg.durationMs,
        protectedFrames: clock[segmentIndex]!.frames,
        code: "AUDIO_PROTECTION_ACTIVE",
        message: "启用了原声保护，跳过口型替换。",
      })),
      warnings,
      identityConstraint,
    };
  }

  if (!parameters.narration || !narrationFilePath || parameters.narration.gain <= 0 || narrationDurationMs <= 0) {
    warnings.push("当前成片未包含可听新配音（narration），真口型替换未启用，已保留原画面。");
    return { directives: [], skipped: [], warnings, identityConstraint };
  }

  if (speakerEvidence?.blockedReasonCode && speakerEvidence.blockedMessage) {
    warnings.push(speakerEvidence.blockedMessage);
    for (const [segmentIndex, segment] of parameters.segments.entries()) {
      if (segment.kind !== "video" || segment.originalGain !== 0) continue;
      const entry = clock[segmentIndex]!;
      skipped.push({
        segmentIndex,
        startMs: entry.start,
        endMs: entry.start + segment.durationMs,
        protectedFrames: entry.frames,
        code: speakerEvidence.blockedReasonCode,
        message: speakerEvidence.blockedMessage,
      });
    }
    return { directives: [], skipped, warnings, identityConstraint };
  }

  const narStartMs = parameters.narration.timelineStartMs;
  const narEndMs = narStartMs + narrationDurationMs;

  for (const [segmentIndex, segment] of parameters.segments.entries()) {
    const entry = clock[segmentIndex]!;
    const segStartMs = entry.start;
    const segEndMs = segStartMs + segment.durationMs;

    if (segment.kind !== "video") {
      skipped.push({
        segmentIndex,
        startMs: segStartMs,
        endMs: segEndMs,
        protectedFrames: entry.frames,
        code: "NON_VIDEO",
        message: `第 ${segmentIndex + 1} 段为图片素材，跳过口型替换。`,
      });
      continue;
    }
    if (segment.originalGain !== 0) {
      skipped.push({
        segmentIndex,
        startMs: segStartMs,
        endMs: segEndMs,
        protectedFrames: entry.frames,
        code: "ORIGINAL_AUDIO_PRESERVED",
        message: `第 ${segmentIndex + 1} 段保留原声（originalGain=${segment.originalGain ?? 1}），已保护原口型不变。`,
      });
      continue;
    }
    if (segment.pictureSource) {
      skipped.push({
        segmentIndex,
        startMs: segStartMs,
        endMs: segEndMs,
        protectedFrames: entry.frames,
        code: "PICTURE_REPLACEMENT_SOURCE",
        message: `第 ${segmentIndex + 1} 段使用了独立覆盖画面源（pictureSource），为确保单人同人源片边界已跳过口型替换。`,
      });
      continue;
    }

    const overlapStartMs = Math.max(segStartMs, narStartMs);
    const overlapEndMs = Math.min(segEndMs, narEndMs);
    if (overlapEndMs - overlapStartMs < 250) {
      skipped.push({
        segmentIndex,
        startMs: segStartMs,
        endMs: segEndMs,
        protectedFrames: entry.frames,
        code: "NO_NARRATION_OVERLAP",
        message: `第 ${segmentIndex + 1} 段与新配音有效重叠不足 250ms，跳过口型替换。`,
      });
      continue;
    }

    const corpusFilePath = videoFilePathsBySlot.get(segment.inputSlot);
    if (!corpusFilePath) {
      skipped.push({
        segmentIndex,
        startMs: segStartMs,
        endMs: segEndMs,
        protectedFrames: entry.frames,
        code: "MISSING_SOURCE_FILE",
        message: `第 ${segmentIndex + 1} 段源视频文件不可用，跳过口型替换。`,
      });
      continue;
    }

    // 若已限定授权人物归属 blobId，未命中的其他人物分镜直接跳过保护
    if (speakerEvidence?.allowedBlobIds && videoBlobIdsBySlot) {
      const bid = videoBlobIdsBySlot.get(segment.inputSlot);
      if (!bid || !speakerEvidence.allowedBlobIds.has(bid)) {
        const msg = `第 ${segmentIndex + 1} 段未命中授权人物素材归属证据，为保护非授权人物已跳过口型替换。`;
        skipped.push({
          segmentIndex,
          startMs: segStartMs,
          endMs: segEndMs,
          protectedFrames: entry.frames,
          code: "SPEAKER_IDENTITY_UNVERIFIED",
          message: msg,
        });
        warnings.push(msg);
        continue;
      }
    }

    const segStartFrame = frame(segStartMs, parameters.fps);
    const segEndFrame = segStartFrame + entry.frames;
    const startFrame = Math.max(segStartFrame, frame(overlapStartMs, parameters.fps));
    const endFrame = Math.min(segEndFrame, frame(overlapEndMs, parameters.fps));
    const activeFrames = endFrame - startFrame;
    if (activeFrames < 4) {
      skipped.push({
        segmentIndex,
        startMs: segStartMs,
        endMs: segEndMs,
        protectedFrames: entry.frames,
        code: "NO_NARRATION_OVERLAP",
        message: `第 ${segmentIndex + 1} 段与新配音重叠不足 4 帧，跳过口型替换。`,
      });
      continue;
    }

    const exactSliceStartMs = Math.max(0, (startFrame * 1000) / parameters.fps - narStartMs);
    const exactSliceDurationMs = (activeFrames * 1000) / parameters.fps;

    directives.push({
      segmentIndex,
      inputSlot: segment.inputSlot,
      corpusFilePath,
      corpusCenterMs: segment.startMs + Math.round(segment.durationMs / 2),
      ...(speakerEvidence?.identityReferencePath ? { identityReferencePath: speakerEvidence.identityReferencePath } : {}),
      startFrame,
      endFrame,
      startMs: Math.round((startFrame * 1000) / parameters.fps),
      endMs: Math.round((endFrame * 1000) / parameters.fps),
      activeFrames,
      narrationFilePath,
      narrationSliceStartMs: exactSliceStartMs,
      narrationSliceDurationMs: exactSliceDurationMs,
      sourceMessageIds: auth.sourceMessageIds,
    });
  }

  if (directives.length === 0 && warnings.length === 0) {
    const reasons = skipped
      .filter(s => s.code !== "NON_VIDEO")
      .map(s => s.message)
      .slice(0, 3);
    warnings.push(
      reasons.length > 0
        ? `已收到真口型授权，但无可替换的静音单人口播视频段：${reasons.join(" ")}`
        : "已收到真口型授权，但当前成片不含可替换的静音口播视频段，已保留原画面。",
    );
  }

  return { directives, skipped, warnings, identityConstraint };
}

/**
 * 将真口型分段审查摘要与额外告警（trackedWarnings / lipWarnings）安全合并到原 finishing_qc 回执 JSON 中：
 * - 保持 parseFinishingQcReceipt 完全兼容（kind="finishing_qc"、既有字段原样保留）；
 * - warnings 列表持久化全部告警，确保进程重启后 poll/recover 仍可读取与核对；
 * - lipSync 字段仅存紧凑统计（段号、状态、时间窗、有效/保护帧数、原因码、接缝与开口摘要），绝不落盘文件路径、原文本或逐帧大对象。
 */
export function enrichFinishingQcReceiptJson(
  baseReceiptJson: string,
  extraWarnings: readonly string[],
  lipAudit?: PersistedLipSyncAudit,
): string {
  const hasExtraWarnings = extraWarnings.length > 0;
  const hasLipAudit = Boolean(lipAudit && (lipAudit.authorized || lipAudit.segments.length > 0));
  if (!hasExtraWarnings && !hasLipAudit) {
    return baseReceiptJson;
  }
  try {
    const parsed = JSON.parse(baseReceiptJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.kind !== "finishing_qc") {
      return baseReceiptJson;
    }
    const prevWarnings = Array.isArray(parsed.warnings)
      ? parsed.warnings.filter((item): item is string => typeof item === "string")
      : [];
    const mergedWarnings = [...prevWarnings];
    for (const w of extraWarnings) {
      if (w && !mergedWarnings.includes(w)) mergedWarnings.push(w);
    }
    parsed.warnings = mergedWarnings;
    if (hasLipAudit && lipAudit) {
      const facts = parsed.facts && typeof parsed.facts === "object" ? (parsed.facts as Record<string, unknown>) : null;
      const frameWidth = typeof facts?.width === "number" && Number.isFinite(facts.width) && facts.width > 0 ? facts.width : undefined;
      const frameHeight = typeof facts?.height === "number" && Number.isFinite(facts.height) && facts.height > 0 ? facts.height : undefined;
      parsed.lipSync = {
        authorized: lipAudit.authorized,
        authMode: lipAudit.authMode,
        sourceMessageCount: lipAudit.sourceMessageCount,
        identityConstraint: lipAudit.identityConstraint,
        segments: lipAudit.segments.map(seg => {
          const mouthRoi = sanitizePersistedMouthRoi(seg.mouthRoi, frameWidth, frameHeight);
          return {
            segmentIndex: seg.segmentIndex,
            status: seg.status,
            startMs: seg.startMs,
            endMs: seg.endMs,
            activeFrames: seg.activeFrames,
            protectedFrames: seg.protectedFrames,
            ...(seg.multiFaceFrames !== undefined ? { multiFaceFrames: seg.multiFaceFrames } : {}),
            ...(seg.occludedFrames !== undefined ? { occludedFrames: seg.occludedFrames } : {}),
            ...(seg.reasonCode ? { reasonCode: seg.reasonCode } : {}),
            ...(seg.meanSeamL1 !== undefined ? { meanSeamL1: seg.meanSeamL1 } : {}),
            ...(seg.meanOpenVoicedPx !== undefined ? { meanOpenVoicedPx: seg.meanOpenVoicedPx } : {}),
            ...(seg.meanOpenSilentPx !== undefined ? { meanOpenSilentPx: seg.meanOpenSilentPx } : {}),
            ...(mouthRoi ? { mouthRoi } : {}),
          };
        }),
      };
    }
    return JSON.stringify(parsed);
  } catch {
    return baseReceiptJson;
  }
}
