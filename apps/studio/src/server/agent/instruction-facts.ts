import {
  aggregateExplicitCutConstraints,
  type ExplicitCutConstraints,
} from "./cut-point-constraints.js";
import {
  detectFullFilmDelegation,
  extractRequestedDurationSeconds,
  hasExplicitRecentUploadBackReference,
  hasExplicitSubtitleDelegation,
  isContinuationCancelOrDefer,
  isExplicitInstructionChange,
  isExplicitStopOrCancel,
  isolateCurrentTurnClause,
  isPureStatusInquiry,
  isRawClipsOnlyIntent,
  MAX_SINGLE_RENDER_DURATION_SECONDS,
  stripQuoted,
} from "./director/delegation-intent.js";
import { stripEmbeddedScriptBlocksForInstruction } from "./director/inline-script.js";
import {
  assessGenerationProhibitions,
  classifySpeechDeferralProposalForMessage,
  isWatchOnlyInstruction,
  removeReportedClauses,
  type GenerationExclusionTrack,
  type ProposalExceptionSignal,
} from "./director/review-intent.js";
import { hasExplicitFlowEditInstruction } from "./flow-edit-intent.js";
import {
  classifyRenderWaitIntent,
  isExplicitResumeRenderAfterSubtitle,
  type RenderWaitKind,
} from "./render-wait-intent.js";
import { classifySubtitleGoal, type SubtitleGoal } from "./subtitle-delivery-finish.js";
import { digestOf } from "./util.js";

// 用户指令授权事实（入库时一次冻结，消费方仅读取冻结值，不得按更新规则重算历史授权）。
// 仅承载结构化布尔/枚举/时长与完整原文摘要，绝不写进对外事件、工作台快照或 Pi 上下文。

export const INSTRUCTION_FACTS_PARSER_VERSION = 1 as const;
export const INSTRUCTION_FACTS_EXT_VERSION = 1 as const;
export const INSTRUCTION_FACTS_NARRATION_POLICY_VERSION = 1 as const;

export type { GenerationExclusionTrack, ProposalExceptionSignal };

/** 用户消息中关于独立配音对原声处理策略的保守冻结决策。 */
export type NarrationAudioPolicy =
  | "unspecified"
  | "full_replace"
  | "partial"
  | "mix"
  | "preserve"
  | "conflict";

export interface AggregatedNarrationAudioDecision {
  mode: NarrationAudioPolicy;
  explicitFullReplace: boolean;
  hasAmbientOrMix: boolean;
  hasPartialNarration: boolean;
  hasPreserveOriginal: boolean;
  conflict: boolean;
  factsCorrupt: boolean;
}

export interface AggregatedTurnRenderInstructionFacts {
  audioDecision: AggregatedNarrationAudioDecision;
  delegatedFullFilm: boolean;
  requiresSubtitles: boolean;
  factsCorrupt: boolean;
  cutConstraints: ExplicitCutConstraints;
}

export interface InstructionFactsV1Legacy {
  parserVersion: 1;
  textDigest: string;
  delegated: boolean;
  /** v1 兼容单次渲染目标时长（仅 delegated=true 且 <=120 时有值，否则 null，保持旧读 v1 回滚兼容）。 */
  targetDurationSeconds: number | null;
  requiresSubtitles: boolean;
  recentUploadBackReference: boolean;
  cancelOrDefer: boolean;
  explicitInstructionChange: boolean;
  pureStatusInquiry: boolean;
  subtitleGoal: SubtitleGoal;
  extVersion?: undefined;
}

export interface InstructionFactsV1Extended extends Omit<InstructionFactsV1Legacy, "extVersion"> {
  extVersion: 1;
  /** 真实明确目标总长（正安全整数秒，支持 >120s 如 121/180；单次渲染物理边界仍为 120s）。 */
  requestedDurationSeconds: number | null;
  watchOnly: boolean;
  renderWaitKind: RenderWaitKind;
  delegatesRenderAfterSubtitle: boolean;
  explicitResumeRenderAfterSubtitle: boolean;
  forbidPaid: boolean;
  forbidNewGeneration: boolean;
  excludedGenerationTracks: GenerationExclusionTrack[];
  explicitFlowEdit: boolean;
  rawClipsOnly: boolean;
  /** 明确全面停手/取消当前制作（独立于仅暂缓剪辑或只要原片，初始/已消费/未消费对称生效）。 */
  explicitStopOrCancel: boolean;
  speechDeferralProposal: ProposalExceptionSignal;
  /** 独立配音换音保守策略子版本（旧 extVersion=1 历史行可缺省；新行与 narrationAudioPolicy 成对冻结校验）。 */
  narrationAudioPolicyVersion?: typeof INSTRUCTION_FACTS_NARRATION_POLICY_VERSION;
  narrationAudioPolicy?: NarrationAudioPolicy;
}

export type InstructionFactsV1ExtendedWithAudio = InstructionFactsV1Extended & {
  narrationAudioPolicyVersion: typeof INSTRUCTION_FACTS_NARRATION_POLICY_VERSION;
  narrationAudioPolicy: NarrationAudioPolicy;
};

export type InstructionFactsV1 = InstructionFactsV1Legacy | InstructionFactsV1Extended;
export type InstructionFacts = InstructionFactsV1;

const EXT_KEYS: ReadonlyArray<Exclude<keyof InstructionFactsV1Extended, keyof InstructionFactsV1Legacy> | "extVersion"> = [
  "extVersion",
  "requestedDurationSeconds",
  "watchOnly",
  "renderWaitKind",
  "delegatesRenderAfterSubtitle",
  "explicitResumeRenderAfterSubtitle",
  "forbidPaid",
  "forbidNewGeneration",
  "excludedGenerationTracks",
  "explicitFlowEdit",
  "rawClipsOnly",
  "explicitStopOrCancel",
  "speechDeferralProposal",
  "narrationAudioPolicyVersion",
  "narrationAudioPolicy",
];

const VALID_EXCLUSION_TRACKS = new Set<string>(["video", "image", "speech", "music"]);
const VALID_NARRATION_AUDIO_POLICIES = new Set<string>([
  "unspecified",
  "full_replace",
  "partial",
  "mix",
  "preserve",
  "conflict",
]);

// 清理或规避原片/素材旧硬字幕的表述（含正序“不要旧硬字幕”与倒装“旧硬字幕不要”）：仅表示剔除旧字，绝不免除新同步字幕需求。
export const OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE =
  /(?:(?:不要|不用|别|勿|去掉|去除|删掉|删除|避开|切掉|裁掉|遮掉|清理|覆盖)[^，,。！？!?;；\n]{0,10}(?:旧|原片|原素材|素材|原本|原有)(?:的|自带|带)?(?:硬)?字幕|(?:原片|原素材|素材)(?:里|中)?(?:自带|带有|已有|带)(?:的)?(?:旧)?(?:硬)?字幕|(?:不要|不用|别|勿|去掉|去除|删掉|删除|避开|切掉|裁掉|遮掉)[^，,。！？!?;；\n]{0,4}(?:旧)?硬字幕|(?:(?:旧|原片|原素材|素材|原本|原有)(?:的|自带|带)?(?:硬)?字幕|(?:旧)?硬字幕)[^，,。！？!?;；\n]{0,6}(?:不要|不用|别|勿|去掉|去除|删掉|删除|避开|切掉|裁掉|遮掉|清理))/giu;

function resolveRequiresSubtitlesForMessage(text: string): boolean {
  if (hasExplicitSubtitleDelegation(text)) return true;
  OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE.lastIndex = 0;
  if (!OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE.test(text)) return false;
  OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE.lastIndex = 0;
  const cleaned = text.replace(OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE, " ");
  return hasExplicitSubtitleDelegation(cleaned);
}

const NARRATION_SENTENCE_NON_ACTIVE_RE =
  /(?:[?？]|要不要|需不需要|用不用|是不是要|能不能|可不可以|行不行|好不好|如果|假如|要是|万一|是否|会怎样|讨论|聊聊|试试看|吗(?=$|[\s，,。！？!?;；])|呢(?=$|[\s，,。！？!?;；])|\b(?:if|whether|what\s+if|should|could|would|can|discuss|considering)\b)/iu;

const NARRATION_CLAUSE_NEGATION_RE =
  /(?:不(?:要|用|必|需|须|想|能|可|准|允许|再|换|替换|覆盖|静音|消音)|别|勿|请勿|无需|无须|禁止|严禁|拒绝|取消|暂不|先不|没(?:有)?|未|\b(?:no|not|don'?t|do\s+not|never|skip|without|forbid|refuse|avoid)\b)/iu;

const NEGATED_PRESERVE_OR_MIX_RE =
  /(?:不(?:要|用|必|需|须|留)|别|勿|请勿|无需|无须|免去)[^，,。！？!?;；\n]{0,6}(?:保留|留(?:下|着|住)|混入|混合|混音)[^，,。！？!?;；\n]{0,8}(?:原声|原音|原对白|环境音|环境声|现场音|现场声)/iu;

const NARRATION_REPLACE_NEGATION_TOPIC_RE =
  /(?:(?:换|更换|替换|替代|覆盖|改用|使用|用)[^，,。！？!?;；\n]{0,8}(?:新(?:的)?(?:配音|旁白|声音)|配音|旁白|原声|原音|原对白)|(?:把|将)?(?:原(?:片|视频|镜头|素材)?(?:的)?(?:对白|原声|声音|音频|原音)|原声|原音|原对白)[^，,。！？!?;；\n]{0,8}(?:换|替换|替代|覆盖|静音|消音|去掉|删掉)|(?:静音|消音)[^，,。！？!?;；\n]{0,6}(?:原声|原音|原对白)|\b(?:replace|override|dub|mute)\b[^.!?\n,;]{0,20}\b(?:original|audio|sound|dialogue|voice|narration|voiceover)\b)/iu;

const PRESERVE_ORIGINAL_CLAUSE_RE =
  /(?:(?:保|保留|保持|留着|维持)(?:原(?:片|视频|镜头|素材)?(?:的)?)?(?:原声|原音|原对白)|原(?:片|视频)?(?:原声|原音|原对白)(?:不动|不变|保留|留着)|(?:只|仅)用原(?:声|音|对白)|\b(?:keep|preserve|retain)\s+(?:the\s+)?original\s+(?:audio|sound|dialogue)\b|\boriginal\s+(?:audio|sound)\s+only\b)/iu;

const MIX_ORIGINAL_CLAUSE_RE =
  /(?:(?:保留|留(?:下|着|住|一点|一些|些)?|兼顾|同时(?:保留|播)|混(?:入|合|音)|垫底|压低|调低|调小)[^，,。！？!?;；\n]{0,8}(?:环境音|环境声|现场音|现场声|背景(?:音|声))|(?:环境音|环境声|现场音|现场声)[^，,。！？!?;；\n]{0,8}(?:保留|留(?:下|着|住|一点|一些|些)?|混音|混入|垫底|压低|调低|调小)|(?:兼顾|同时(?:保留|播)|混(?:入|合|音)|垫底|压低|调低|调小)[^，,。！？!?;；\n]{0,8}(?:原声|原音|原对白)|(?:原声|原音|原对白)[^，,。！？!?;；\n]{0,8}(?:混音|混入|垫底|压低|调低|调小)|\b(?:mix|duck)\b[^.!?\n,;]{0,16}\b(?:ambient|background\s+sound|original\s+(?:audio|sound|dialogue))\b|\b(?:keep|retain|preserve)\b[^.!?\n,;]{0,16}\b(?:ambient|background\s+sound)\b)/iu;

const PARTIAL_NARRATION_CLAUSE_RE =
  /(?:(?:只|仅)?(?:加(?:上|入)?|配(?:上)?|插(?:入|播)?|补(?:充)?|叠加|用|换)?(?:局部|部分|片段|个别|某(?:几)?段)(?:的)?(?:旁白|配音|解说|口播)|(?:局部|部分|片段|个别|某(?:几)?段|只在?(?:开头|结尾|前|后|第\s*\d+))[^，,。！？!?;；\n]{0,8}(?:加(?:上|入)?|配(?:上)?|插(?:入|播)?|补(?:充)?|叠加|用|换)?[^，,。！？!?;；\n]{0,6}(?:旁白|配音|解说|口播)|\b(?:partial|local)\s+(?:narration|voiceover)\b)/iu;

const FULL_REPLACE_CLAUSE_RE = new RegExp(
  [
    // 1) 明确只换/全片换新配音（不依赖文件名，不含“仅口型授权未明示替换原声”）
    "(?:(?:只|仅|直接|统一|全部|全片|整片|全程)(?:换(?:成|用|为)?|改用|使用|用|按|以)|(?:请|帮我|给我|麻烦)\\s*换(?:成|用|为)?)(?:这条|这段|这份|上面|上传|附带|新做|新录)?(?:的)?(?:完整)?(?:新(?:的)?(?:配音|旁白|口播配音|解说配音|口播|解说|声音)|(?:完整)?配音)",
    // 2) 新配音替换/覆盖原声，或把原声替换/静音
    "(?:新(?:的)?(?:配音|旁白|口播|解说|声音|人声)|(?:这条|这段)?(?:配音|旁白))[^，,。！？!?;；\\n]{0,12}(?:全面|全片|整片|完整|彻底|直接)?(?:替换|替代|覆盖)(?:掉)?(?:原(?:片|视频|镜头|素材)?(?:的)?(?:对白|原声|声音|音频|原音|旁白|人声)|原声|原音|原对白|原旁白)",
    "(?:把|将)(?:原(?:片|视频|镜头|素材)?(?:的)?(?:对白|原声|声音|音频|原音|旁白|人声)|原声|原音|原对白|原旁白)(?:全部|全片|整片|完全|直接)?(?:(?:替换|换|改|覆盖)(?:成|为)(?:这条|这段)?(?:完整)?(?:新(?:的)?(?:配音|旁白|解说|口播|声音)|配音)|(?:去掉|删掉|移除|消音|静音))",
    "(?:原(?:片|视频|镜头|素材)?(?:的)?(?:对白|原声|声音|音频|原音)|原声|原音|原对白)(?:全部|全片|整片|完全|直接)?(?:静音|消音|去掉|删掉|替换(?:成|为)新(?:的)?(?:配音|旁白|声音))",
    // 3) 按/用/配合完整/全片新配音（不特判任何文件名）
    "(?:按|照|用|以|采用|改用|配合|结合|基于|配|使用|带上|附带)[^，,。！？!?;；\\n]{0,24}(?:完整|全片|整片|全程)(?:的)?新(?:的)?(?:配音|旁白|口播|解说|声音|人声)",
    // 4) 口播/对白/人声对上/对齐/换成新声音或新配音
    "(?:口播|对白|台词|人声|说话声?|声音)(?:全部|全片|整片|全程)?(?:对上|对齐|贴合|跟上|匹配|改用|换成|换为|按|用)(?:这条|这段|这份|上面|新录|上传)?(?:的)?(?:完整)?新(?:的)?(?:声音|配音|旁白|音频|人声|语音|口播)",
    // 5) 明确用新配音重配全片
    "(?:用|按|以|采用|改用)(?:这条|这段|这份|上面|上传|附带|新录)?(?:的)?新(?:的)?(?:配音|旁白|口播|解说)(?:全部|全片|整片|全程|重新)?(?:重配|重新配音|配全片|配整片)",
    // 6) 英文显式替换原声
    "\\b(?:replace|override|dub\\s+over)\\s+(?:the\\s+)?original\\s+(?:audio|sound|dialogue|voice|speech|narration)(?:\\s+with\\s+(?:the\\s+)?(?:new\\s+)?(?:narration|voiceover|audio|speech|dub))?\\b",
  ].join("|"),
  "iu",
);

function isNarrationAudioPolicy(value: unknown): value is NarrationAudioPolicy {
  return typeof value === "string" && VALID_NARRATION_AUDIO_POLICIES.has(value);
}

/**
 * 针对单条用户消息的保守换音意图分类（与画面切点锁定及口型授权解耦）：
 * - 隔离内嵌新稿/台词、引号引文、他人转述、纯历史回忆；
 * - 疑问/条件/讨论仅作用于所在句子，避免长委托其他辅助句中的“或者/如果/先看看”误杀独立换音指令；
 * - 任何 watchOnly / explicitStopOrCancel / rawClipsOnly 均不产生 full_replace 放权。
 */
function classifyNarrationAudioPolicyForMessage(
  rawText: string,
  flags: { watchOnly: boolean; explicitStopOrCancel: boolean; rawClipsOnly: boolean },
): NarrationAudioPolicy {
  const instruction = stripEmbeddedScriptBlocksForInstruction(rawText);
  const stripped = removeReportedClauses(stripQuoted(instruction));
  if (!stripped) return "unspecified";
  const { current, hadHistoryWithoutCurrent } = isolateCurrentTurnClause(stripped);
  if (hadHistoryWithoutCurrent || !current) return "unspecified";

  const allowFullReplaceGrant = !flags.watchOnly && !flags.explicitStopOrCancel && !flags.rawClipsOnly;
  let hasFullReplace = false;
  let hasPartial = false;
  let hasMix = false;
  let hasPreserve = false;

  const sentences = current.split(/[。！？!?\n；;]+/u).map(s => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const sentenceNonActive = NARRATION_SENTENCE_NON_ACTIVE_RE.test(sentence);
    const clauses = sentence.split(/[，,]+/u).map(c => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      if (NARRATION_CLAUSE_NEGATION_RE.test(clause)) {
        if (NEGATED_PRESERVE_OR_MIX_RE.test(clause)) continue;
        if (NARRATION_REPLACE_NEGATION_TOPIC_RE.test(clause)) {
          hasPreserve = true;
        }
        continue;
      }
      if (MIX_ORIGINAL_CLAUSE_RE.test(clause)) {
        hasMix = true;
      } else if (PRESERVE_ORIGINAL_CLAUSE_RE.test(clause)) {
        hasPreserve = true;
      }
      if (PARTIAL_NARRATION_CLAUSE_RE.test(clause)) {
        hasPartial = true;
      }
      if (allowFullReplaceGrant && !sentenceNonActive && FULL_REPLACE_CLAUSE_RE.test(clause)) {
        hasFullReplace = true;
      }
    }
  }

  if (hasFullReplace && (hasPreserve || hasMix || hasPartial)) return "conflict";
  if (hasPreserve) return "preserve";
  if (hasMix) return "mix";
  if (hasPartial) return "partial";
  if (hasFullReplace) return "full_replace";
  return "unspecified";
}

export function hasExtendedInstructionFacts(facts: InstructionFacts): facts is InstructionFactsV1Extended {
  return facts.extVersion === INSTRUCTION_FACTS_EXT_VERSION;
}

/** 读取单条冻结事实中的真实目标总长（扩展行优先 requestedDurationSeconds，旧 v1 自动回退 targetDurationSeconds）。 */
export function effectiveRequestedDurationSeconds(facts: InstructionFacts | null | undefined): number | null {
  if (!facts) return null;
  return hasExtendedInstructionFacts(facts) ? facts.requestedDurationSeconds : facts.targetDurationSeconds;
}

function isSubtitleGoal(value: unknown): value is SubtitleGoal {
  return value === "positive" || value === "compatible" || value === "blocked";
}

function isRenderWaitKind(value: unknown): value is RenderWaitKind {
  return value === "none" || value === "subtitle_only" || value === "general";
}

function isProposalExceptionSignal(value: unknown): value is ProposalExceptionSignal {
  return value === "allow" || value === "neutral" || value === "block";
}

function isValidTargetDurationSeconds(value: unknown): value is number | null {
  if (value === null) return true;
  return (
    typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 1
    && value <= MAX_SINGLE_RENDER_DURATION_SECONDS
  );
}

function isValidRequestedDurationSeconds(value: unknown): value is number | null {
  if (value === null) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function parseUniqueTrackArray(value: unknown): GenerationExclusionTrack[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<GenerationExclusionTrack>();
  const out: GenerationExclusionTrack[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !VALID_EXCLUSION_TRACKS.has(item)) return null;
    const track = item as GenerationExclusionTrack;
    if (seen.has(track)) return null;
    seen.add(track);
    out.push(track);
  }
  return out;
}

/** 按 v1 + 兼容扩展规则一次性构建当前用户消息的冻结授权事实；textDigest 仅用于绑定完整原文，不作权限证明。 */
export function buildInstructionFacts(text: string): InstructionFactsV1ExtendedWithAudio {
  const delegation = detectFullFilmDelegation(text);
  const requestedDurationSeconds = delegation.delegated
    ? delegation.requestedDurationSeconds
    : extractRequestedDurationSeconds(text);
  const renderWait = classifyRenderWaitIntent(text);
  const prohibitions = assessGenerationProhibitions(text);
  const watchOnly = isWatchOnlyInstruction(text);
  const explicitStopOrCancel = isExplicitStopOrCancel(text);
  const rawClipsOnly = !delegation.delegated && isRawClipsOnlyIntent(text);
  const narrationAudioPolicy = classifyNarrationAudioPolicyForMessage(text, {
    watchOnly,
    explicitStopOrCancel,
    rawClipsOnly,
  });
  return {
    parserVersion: INSTRUCTION_FACTS_PARSER_VERSION,
    textDigest: digestOf(text),
    delegated: delegation.delegated,
    targetDurationSeconds: delegation.targetDurationSeconds,
    requiresSubtitles: resolveRequiresSubtitlesForMessage(text),
    recentUploadBackReference: hasExplicitRecentUploadBackReference(text),
    cancelOrDefer: explicitStopOrCancel || isContinuationCancelOrDefer(text),
    explicitInstructionChange: isExplicitInstructionChange(text),
    pureStatusInquiry: isPureStatusInquiry(text),
    subtitleGoal: classifySubtitleGoal(text),
    extVersion: INSTRUCTION_FACTS_EXT_VERSION,
    requestedDurationSeconds,
    watchOnly,
    renderWaitKind: renderWait.kind,
    delegatesRenderAfterSubtitle: renderWait.kind === "subtitle_only" && renderWait.delegatesRenderAfterSubtitle,
    explicitResumeRenderAfterSubtitle: renderWait.kind === "none" && isExplicitResumeRenderAfterSubtitle(text),
    forbidPaid: prohibitions.forbidPaid,
    forbidNewGeneration: prohibitions.forbidNewGeneration,
    excludedGenerationTracks: prohibitions.excludedTracks,
    explicitFlowEdit: !watchOnly && !explicitStopOrCancel && hasExplicitFlowEditInstruction(text),
    rawClipsOnly,
    explicitStopOrCancel,
    speechDeferralProposal: classifySpeechDeferralProposalForMessage(text),
    narrationAudioPolicyVersion: INSTRUCTION_FACTS_NARRATION_POLICY_VERSION,
    narrationAudioPolicy,
  };
}

// 保留 v1 完整读取分支：纯旧版 v1（无扩展键）照读；含任意扩展键时严格校验 extVersion=1 与全部扩展字段及不变量。
function parseInstructionFactsV1(raw: Record<string, unknown>, expectedTextDigest: string): InstructionFactsV1 | null {
  if (typeof raw.textDigest !== "string" || raw.textDigest !== expectedTextDigest) return null;
  if (typeof raw.delegated !== "boolean") return null;
  if (!isValidTargetDurationSeconds(raw.targetDurationSeconds)) return null;
  if (!raw.delegated && raw.targetDurationSeconds !== null) return null;
  if (typeof raw.requiresSubtitles !== "boolean") return null;
  if (typeof raw.recentUploadBackReference !== "boolean") return null;
  if (typeof raw.cancelOrDefer !== "boolean") return null;
  if (typeof raw.explicitInstructionChange !== "boolean") return null;
  if (typeof raw.pureStatusInquiry !== "boolean") return null;
  if (raw.cancelOrDefer && raw.pureStatusInquiry) return null;
  if (!isSubtitleGoal(raw.subtitleGoal)) return null;

  const base: InstructionFactsV1Legacy = {
    parserVersion: 1,
    textDigest: raw.textDigest,
    delegated: raw.delegated,
    targetDurationSeconds: raw.targetDurationSeconds,
    requiresSubtitles: raw.requiresSubtitles,
    recentUploadBackReference: raw.recentUploadBackReference,
    cancelOrDefer: raw.cancelOrDefer,
    explicitInstructionChange: raw.explicitInstructionChange,
    pureStatusInquiry: raw.pureStatusInquiry,
    subtitleGoal: raw.subtitleGoal,
  };

  if (!EXT_KEYS.some(key => Object.hasOwn(raw, key))) {
    return base;
  }

  if (raw.extVersion !== INSTRUCTION_FACTS_EXT_VERSION) return null;
  if (!isValidRequestedDurationSeconds(raw.requestedDurationSeconds)) return null;
  if (typeof raw.watchOnly !== "boolean") return null;
  if (!isRenderWaitKind(raw.renderWaitKind)) return null;
  if (typeof raw.delegatesRenderAfterSubtitle !== "boolean") return null;
  if (raw.renderWaitKind !== "subtitle_only" && raw.delegatesRenderAfterSubtitle) return null;
  if (typeof raw.explicitResumeRenderAfterSubtitle !== "boolean") return null;
  if (raw.renderWaitKind !== "none" && raw.explicitResumeRenderAfterSubtitle) return null;
  if (typeof raw.forbidPaid !== "boolean") return null;
  if (typeof raw.forbidNewGeneration !== "boolean") return null;
  const excludedGenerationTracks = parseUniqueTrackArray(raw.excludedGenerationTracks);
  if (!excludedGenerationTracks) return null;
  if (typeof raw.explicitFlowEdit !== "boolean") return null;
  if (raw.watchOnly && raw.explicitFlowEdit) return null;
  if (typeof raw.rawClipsOnly !== "boolean") return null;
  if (raw.delegated && raw.rawClipsOnly) return null;
  if (typeof raw.explicitStopOrCancel !== "boolean") return null;
  if (raw.explicitStopOrCancel && (!raw.cancelOrDefer || raw.delegated || raw.explicitFlowEdit)) return null;
  if (!isProposalExceptionSignal(raw.speechDeferralProposal)) return null;

  const hasNarrationPolicyVersion = Object.hasOwn(raw, "narrationAudioPolicyVersion");
  const hasNarrationPolicy = Object.hasOwn(raw, "narrationAudioPolicy");
  let narrationPolicyFields: {
    narrationAudioPolicyVersion: typeof INSTRUCTION_FACTS_NARRATION_POLICY_VERSION;
    narrationAudioPolicy: NarrationAudioPolicy;
  } | undefined;
  if (hasNarrationPolicyVersion || hasNarrationPolicy) {
    if (!hasNarrationPolicyVersion || !hasNarrationPolicy) return null;
    if (raw.narrationAudioPolicyVersion !== INSTRUCTION_FACTS_NARRATION_POLICY_VERSION) return null;
    if (!isNarrationAudioPolicy(raw.narrationAudioPolicy)) return null;
    if (
      (raw.watchOnly || raw.explicitStopOrCancel || raw.rawClipsOnly)
      && raw.narrationAudioPolicy === "full_replace"
    ) {
      return null;
    }
    narrationPolicyFields = {
      narrationAudioPolicyVersion: INSTRUCTION_FACTS_NARRATION_POLICY_VERSION,
      narrationAudioPolicy: raw.narrationAudioPolicy,
    };
  }

  return {
    ...base,
    extVersion: 1,
    requestedDurationSeconds: raw.requestedDurationSeconds,
    watchOnly: raw.watchOnly,
    renderWaitKind: raw.renderWaitKind,
    delegatesRenderAfterSubtitle: raw.delegatesRenderAfterSubtitle,
    explicitResumeRenderAfterSubtitle: raw.explicitResumeRenderAfterSubtitle,
    forbidPaid: raw.forbidPaid,
    forbidNewGeneration: raw.forbidNewGeneration,
    excludedGenerationTracks,
    explicitFlowEdit: raw.explicitFlowEdit,
    rawClipsOnly: raw.rawClipsOnly,
    explicitStopOrCancel: raw.explicitStopOrCancel,
    speechDeferralProposal: raw.speechDeferralProposal,
    ...(narrationPolicyFields ?? {}),
  };
}

/**
 * 严格读取已冻结的用户指令授权事实。
 * 缺列/空值、JSON 损坏、版本未知、字段缺失或类型不符、完整原文摘要不一致均返回 null，
 * 由调用方保守拒绝，绝不靠默认值、猜测或重新解析原文放行。
 */
export function readInstructionFacts(row: {
  text: string;
  instruction_facts_json: string | null;
}): InstructionFacts | null {
  if (typeof row.text !== "string") return null;
  if (typeof row.instruction_facts_json !== "string" || row.instruction_facts_json.trim().length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.instruction_facts_json);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  const expectedTextDigest = digestOf(row.text);
  switch (raw.parserVersion) {
    case 1:
      return parseInstructionFactsV1(raw, expectedTextDigest);
    default:
      return null;
  }
}

/**
 * 一次性聚合已核实用户消息的冻结渲染指令事实（供换音预检与字幕防漏预检共用，聚合只做一次）：
 * - 严格只读取已冻结 instruction_facts_json，旧 v1 与历史 extVersion=1 兼容照读且绝不追溯扩大授权；
 * - 已消费消息按序聚合；新到未消费消息只可收紧（触发冲突/保留/混音/停手/损坏），绝不新授权限。
 */
export function aggregateTurnRenderInstructionFacts(
  consumedRows: ReadonlyArray<{ text: string; instruction_facts_json: string | null }>,
  newerUnconsumedRows: ReadonlyArray<{ text: string; instruction_facts_json: string | null }> = [],
): AggregatedTurnRenderInstructionFacts {
  let factsCorrupt = false;
  let delegatedFullFilm = false;
  let requiresSubtitles = false;
  let blockedByStopOrWatch = false;
  let hasFullReplace = false;
  let hasPartial = false;
  let hasMix = false;
  let hasPreserve = false;
  let hasConflict = false;

  const applyPolicy = (policy: NarrationAudioPolicy | undefined, allowGrant: boolean) => {
    if (!policy || policy === "unspecified") return;
    if (policy === "full_replace") {
      if (allowGrant) hasFullReplace = true;
    } else if (policy === "partial") {
      hasPartial = true;
    } else if (policy === "mix") {
      hasMix = true;
    } else if (policy === "preserve") {
      hasPreserve = true;
    } else if (policy === "conflict") {
      hasConflict = true;
    }
  };

  for (const row of consumedRows) {
    const hasNonEmptyRaw = typeof row.instruction_facts_json === "string" && row.instruction_facts_json.trim().length > 0;
    const parsed = readInstructionFacts(row);
    if (hasNonEmptyRaw && !parsed) {
      factsCorrupt = true;
      continue;
    }
    if (!parsed) continue;
    const ext = hasExtendedInstructionFacts(parsed) ? parsed : null;
    const stopOrWatch = Boolean(ext && (ext.explicitStopOrCancel || ext.watchOnly || ext.rawClipsOnly));
    if (stopOrWatch) {
      blockedByStopOrWatch = true;
      delegatedFullFilm = false;
      hasFullReplace = false;
    }
    if (parsed.delegated && !parsed.cancelOrDefer && !blockedByStopOrWatch) {
      delegatedFullFilm = true;
    } else if (parsed.cancelOrDefer || stopOrWatch) {
      delegatedFullFilm = false;
    }
    if (parsed.requiresSubtitles) requiresSubtitles = true;
    if (ext) {
      applyPolicy(ext.narrationAudioPolicy, !blockedByStopOrWatch);
    }
  }

  for (const row of newerUnconsumedRows) {
    const hasNonEmptyRaw = typeof row.instruction_facts_json === "string" && row.instruction_facts_json.trim().length > 0;
    const parsed = readInstructionFacts(row);
    if (hasNonEmptyRaw && !parsed) {
      factsCorrupt = true;
      continue;
    }
    if (!parsed) continue;
    const ext = hasExtendedInstructionFacts(parsed) ? parsed : null;
    if (parsed.cancelOrDefer || (ext && (ext.explicitStopOrCancel || ext.watchOnly || ext.rawClipsOnly || ext.renderWaitKind !== "none"))) {
      delegatedFullFilm = false;
    }
    if (ext && (ext.explicitStopOrCancel || ext.watchOnly || ext.rawClipsOnly)) {
      blockedByStopOrWatch = true;
      hasFullReplace = false;
    }
    if (ext) {
      applyPolicy(ext.narrationAudioPolicy, false);
    }
  }

  if (factsCorrupt || blockedByStopOrWatch) {
    delegatedFullFilm = false;
    hasFullReplace = false;
  }

  const conflict = hasConflict || (hasFullReplace && (hasPreserve || hasMix || hasPartial));
  let mode: NarrationAudioPolicy;
  if (conflict) {
    mode = "conflict";
  } else if (hasPreserve) {
    mode = "preserve";
  } else if (hasMix) {
    mode = "mix";
  } else if (hasPartial) {
    mode = "partial";
  } else if (hasFullReplace) {
    mode = "full_replace";
  } else {
    mode = "unspecified";
  }

  return {
    audioDecision: {
      mode,
      explicitFullReplace: mode === "full_replace" && !factsCorrupt,
      hasAmbientOrMix: hasMix,
      hasPartialNarration: hasPartial,
      hasPreserveOriginal: hasPreserve,
      conflict,
      factsCorrupt,
    },
    delegatedFullFilm: delegatedFullFilm && !factsCorrupt,
    requiresSubtitles: requiresSubtitles && !factsCorrupt,
    factsCorrupt,
    cutConstraints: aggregateExplicitCutConstraints(
      consumedRows.map(row => row.text),
      newerUnconsumedRows.map(row => row.text),
    ),
  };
}
