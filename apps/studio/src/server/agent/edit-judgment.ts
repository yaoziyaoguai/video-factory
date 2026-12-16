import type {
  EditAssembly,
  EditCandidate,
  EditJob,
  EditJudgments,
  EditNarrative,
  FramingPreset,
  ModelBinding,
} from "../../shared/agent/generated/contracts.js";
import { dependencyIssue, sentenceGroups } from "../../shared/agent/edit-evidence.js";
import {
  compileEditPlan,
  compiledPhysicalSegmentCount,
  framingAllowedForSource,
  isEditAssemblyEmpty,
  isFramingPreset,
  isSideFramingPreset,
  MAX_COMPILED_DURATION_MS,
  MAX_COVER_DURATION_MS,
  MAX_COVER_EXTRA_SLACK_MS,
  MAX_COVER_TRIM_START_MS,
  MAX_LCUT_LEAD_MS,
  MAX_PHYSICAL_SEGMENTS,
  MIN_COVERED_TARGET_DURATION_MS,
  MIN_LCUT_LEAD_MS,
  MIN_MAIN_VISUAL_AFTER_LCUT_MS,
  MIN_NEXT_REMAINING_MS,
  sameEditAssembly,
  summarizeEditAssembly,
} from "../../shared/agent/edit-assembly.js";
import { type EditChoices } from "./edit-analysis.js";
import {
  batchSize,
  cutCount,
  editCanvas,
  maxBatches,
  wantsHighlightsDialogue,
  type HighlightsContentScope,
} from "../../shared/agent/edit-selection.js";
import { AgentError } from "./errors.js";
import { scenePosters } from "./media-probe.js";
import { validatorFor } from "./validate.js";

export type JudgeEdit = (model: ModelBinding, brief: string, images: Buffer[], signal: AbortSignal, beforeTransfer?: () => void) => Promise<string>;
export interface JudgeSelectionOptions {
  contentScope?: HighlightsContentScope;
  /** 仅全范围「画面+对白」联合精选允许产出声画衔接与受控构图；局部授权/纯画面/口播一律 false。 */
  allowAssembly?: boolean;
  /** 当前画幅模式，用于与成片渲染一致地校验受控近景构图方向与分辨率。 */
  canvasMode?: NonNullable<EditJob["decision"]>["canvas"];
}

type JudgeResult = { EditJudgments: EditJudgments; EditNarrative: EditNarrative };

const CONTRACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const NARRATIVE_SUMMARY_MAX_CHARS = 440;
const NARRATIVE_SUMMARY_SENTENCE_NOTICE = "（说明较长已节选，请核对剪点）";
const NARRATIVE_SUMMARY_ELLIPSIS_NOTICE = "…（说明较长已节选，请核对剪点）";
const NARRATIVE_ALLOWED_KEYS = new Set(["order", "required", "summary", "craft"]);
const MISPLACED_CRAFT_KEYS = new Set(["lCuts", "covers", "framings"]);

function isValidCraftId(id: string, validIds?: ReadonlySet<string>): boolean {
  return CONTRACT_ID_PATTERN.test(id) && (!validIds || validIds.has(id));
}

/** 非空超长摘要按 Unicode 码点安全裁切至 440 字以内，优先保留完整句子并注明已节选。 */
function truncateNarrativeSummary(trimmed: string): string {
  const chars = [...trimmed];
  if (chars.length <= NARRATIVE_SUMMARY_MAX_CHARS) return trimmed;
  const sentenceBudget = NARRATIVE_SUMMARY_MAX_CHARS - [...NARRATIVE_SUMMARY_SENTENCE_NOTICE].length;
  const minSentenceCut = Math.min(sentenceBudget, 40);
  for (let i = sentenceBudget - 1; i >= minSentenceCut; i--) {
    const ch = chars[i]!;
    const isSentenceEnd =
      ch === "。" || ch === "！" || ch === "？" || ch === "；" || ch === "!" || ch === "?" || ch === ";"
      || (ch === "." && !(/[0-9]/.test(chars[i - 1] ?? "") && /[0-9]/.test(chars[i + 1] ?? "")));
    if (isSentenceEnd) {
      return `${chars.slice(0, i + 1).join("").trimEnd()}${NARRATIVE_SUMMARY_SENTENCE_NOTICE}`;
    }
  }
  const ellipsisBudget = NARRATIVE_SUMMARY_MAX_CHARS - [...NARRATIVE_SUMMARY_ELLIPSIS_NOTICE].length;
  return `${chars.slice(0, ellipsisBudget).join("").trimEnd()}${NARRATIVE_SUMMARY_ELLIPSIS_NOTICE}`;
}

/** 固定、不带任何模型原文或未知字段名的中文失败诊断，区分分批/统筹及失败字段类别。 */
function schemaRejectionMessage(schema: keyof JudgeResult, validationMessage: string): string {
  const parts = validationMessage.split("; ").map(s => s.trim()).filter(Boolean);
  const match = (pattern: RegExp) => parts.some(part => pattern.test(part));
  if (schema === "EditNarrative") {
    if (match(/^\/ must be object\b/)) return "跨段统筹选段依据不足，返回格式不是对象，原选段未变。";
    if (match(/^\/order\b|required property 'order'/)) return "跨段统筹选段依据不足，选段顺序无效，原选段未变。";
    if (match(/^\/required\b|required property 'required'/)) return "跨段统筹选段依据不足，必留片段字段无效，原选段未变。";
    if (match(/^\/summary\b|required property 'summary'/)) return "跨段统筹选段依据不足，摘要说明无效，原选段未变。";
    if (match(/^\/craft\b/)) return "跨段统筹选段依据不足，可选修饰格式无效，原选段未变。";
    if (match(/additional properties/)) return "跨段统筹选段依据不足，包含未支持字段，原选段未变。";
    return "跨段统筹选段依据不足，结构不符合要求，原选段未变。";
  }
  if (match(/^\/ must be array\b|^\/ must NOT have (?:fewer|more) than\b/)) return "分批选段依据不足，返回格式不是有效列表，原选段未变。";
  if (match(/^\/\d+\/id\b|required property 'id'/)) return "分批选段依据不足，片段编号无效，原选段未变。";
  if (match(/^\/\d+\/label\b|required property 'label'/)) return "分批选段依据不足，片段标题无效，原选段未变。";
  if (match(/^\/\d+\/reason\b|required property 'reason'/)) return "分批选段依据不足，选段理由无效，原选段未变。";
  if (match(/^\/\d+\/(?:keep|required)\b|required property '(?:keep|required)'/)) return "分批选段依据不足，保留标记无效，原选段未变。";
  if (match(/^\/\d+\/position\b|required property 'position'/)) return "分批选段依据不足，入选顺序无效，原选段未变。";
  if (match(/additional properties/)) return "分批选段依据不足，包含未支持字段，原选段未变。";
  return "分批选段依据不足，结构不符合要求，原选段未变。";
}

function sanitizeOptionalCraft(rawCraft: unknown, validIds?: ReadonlySet<string>): { craft?: EditAssembly; dropped: boolean } {
  if (rawCraft === undefined || rawCraft === null) return { dropped: false };
  if (typeof rawCraft !== "object" || Array.isArray(rawCraft)) return { dropped: true };
  const record = rawCraft as Record<string, unknown>;
  let dropped = false;
  const out: EditAssembly = {};

  if (record.lCuts !== undefined) {
    if (!Array.isArray(record.lCuts)) {
      dropped = true;
    } else {
      const lCuts: NonNullable<EditAssembly["lCuts"]> = [];
      for (const item of record.lCuts) {
        if (lCuts.length >= 12) { dropped = true; break; }
        if (!item || typeof item !== "object" || Array.isArray(item)) { dropped = true; continue; }
        const row = item as Record<string, unknown>;
        const fromId = typeof row.fromId === "string" ? row.fromId.trim() : "";
        const toId = typeof row.toId === "string" ? row.toId.trim() : "";
        const rawLead = typeof row.leadMs === "number" && Number.isFinite(row.leadMs) ? Math.round(row.leadMs / 50) * 50 : NaN;
        if (!isValidCraftId(fromId, validIds) || !isValidCraftId(toId, validIds) || !Number.isFinite(rawLead) || rawLead < MIN_LCUT_LEAD_MS || rawLead > MAX_LCUT_LEAD_MS) {
          dropped = true;
          continue;
        }
        lCuts.push({ fromId, toId, leadMs: rawLead });
      }
      if (lCuts.length) out.lCuts = lCuts;
    }
  }

  if (record.covers !== undefined) {
    if (!Array.isArray(record.covers)) {
      dropped = true;
    } else {
      const covers: NonNullable<EditAssembly["covers"]> = [];
      for (const item of record.covers) {
        if (covers.length >= 12) { dropped = true; break; }
        if (!item || typeof item !== "object" || Array.isArray(item)) { dropped = true; continue; }
        const row = item as Record<string, unknown>;
        const targetId = typeof row.targetId === "string" ? row.targetId.trim() : "";
        const coverId = typeof row.coverId === "string" ? row.coverId.trim() : "";
        if (!isValidCraftId(targetId, validIds) || !isValidCraftId(coverId, validIds)) { dropped = true; continue; }
        let framing: FramingPreset | undefined;
        if (row.framing !== undefined && row.framing !== null && row.framing !== "normal") {
          if (isFramingPreset(row.framing)) framing = row.framing;
          else dropped = true;
        }
        let trimStartMs: number | undefined;
        if (row.trimStartMs !== undefined && row.trimStartMs !== null) {
          if (typeof row.trimStartMs === "number" && Number.isFinite(row.trimStartMs)) {
            const q = Math.floor(row.trimStartMs / 50) * 50;
            if (q >= 0 && q <= MAX_COVER_TRIM_START_MS) {
              if (q > 0) trimStartMs = q;
            } else dropped = true;
          } else dropped = true;
        }
        let coverOffsetMs: number | undefined;
        if (row.coverOffsetMs !== undefined && row.coverOffsetMs !== null) {
          if (typeof row.coverOffsetMs === "number" && Number.isFinite(row.coverOffsetMs)) {
            const q = Math.floor(row.coverOffsetMs / 50) * 50;
            if (q >= 0 && q <= MAX_COVER_TRIM_START_MS + MAX_COVER_EXTRA_SLACK_MS) {
              if (q > 0) coverOffsetMs = q;
            } else dropped = true;
          } else dropped = true;
        }
        covers.push({
          targetId,
          coverId,
          ...(framing ? { framing } : {}),
          ...(trimStartMs !== undefined ? { trimStartMs } : {}),
          ...(coverOffsetMs !== undefined ? { coverOffsetMs } : {}),
        });
      }
      if (covers.length) out.covers = covers;
    }
  }

  if (record.framings !== undefined) {
    if (!Array.isArray(record.framings)) {
      dropped = true;
    } else {
      const framings: NonNullable<EditAssembly["framings"]> = [];
      for (const item of record.framings) {
        if (framings.length >= 24) { dropped = true; break; }
        if (!item || typeof item !== "object" || Array.isArray(item)) { dropped = true; continue; }
        const row = item as Record<string, unknown>;
        const candidateId = typeof row.candidateId === "string" ? row.candidateId.trim() : "";
        if (!isValidCraftId(candidateId, validIds) || !isFramingPreset(row.preset)) { dropped = true; continue; }
        framings.push({ candidateId, preset: row.preset });
      }
      if (framings.length) out.framings = framings;
    }
  }

  for (const key of Object.keys(record)) {
    if (key !== "lCuts" && key !== "covers" && key !== "framings") dropped = true;
  }

  return isEditAssemblyEmpty(out) ? { dropped } : { craft: out, dropped };
}

function decode<K extends keyof JudgeResult>(
  schema: K,
  raw: string,
  options?: { validIds?: ReadonlySet<string>; allowCraft?: boolean },
): { value: JudgeResult[K]; droppedCraft: boolean } {
  let data: unknown;
  try { data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new AgentError(
      "INVALID_INPUT",
      schema === "EditNarrative"
        ? "跨段统筹未返回有效 JSON，原选段未变。"
        : "分批内容判断未返回有效 JSON，原选段未变。",
    );
  }
  let droppedCraft = false;
  // 未入选的片段没有成片位置。只兼容模型显式返回的空位置与可选修饰容错；核心必填字段仍走严格校验。
  if (schema === "EditJudgments" && Array.isArray(data)) {
    for (const row of data) {
      if (!row || typeof row !== "object") continue;
      if (row.keep === false && row.required === false && row.position === null) row.position = 0;
      if (row.framing !== undefined && row.framing !== "normal" && !isFramingPreset(row.framing)) {
        delete row.framing;
      }
      if (row.reactionHead !== undefined && typeof row.reactionHead !== "boolean") {
        delete row.reactionHead;
      }
      if (row.exitRole !== undefined && row.exitRole !== "natural_exit" && row.exitRole !== "redundant" && row.exitRole !== "unusable") {
        delete row.exitRole;
      }
    }
  }
  if (schema === "EditNarrative" && data && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    // 顶层白名单隔离：不执行未知键，不将顶层误放的 lCuts/covers/framings 提升为可执行 craft；
    // 核心必填 order/required/summary 仍严格过原 schema，仅对非空超长摘要做按码点整句节选。
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (!NARRATIVE_ALLOWED_KEYS.has(key) && options?.allowCraft && MISPLACED_CRAFT_KEYS.has(key)) {
        droppedCraft = true;
      }
    }
    if ("order" in obj) normalized.order = obj.order;
    if ("required" in obj) normalized.required = obj.required;
    if ("summary" in obj) {
      if (typeof obj.summary === "string") {
        const trimmed = obj.summary.trim();
        normalized.summary = trimmed ? truncateNarrativeSummary(trimmed) : "";
      } else {
        normalized.summary = obj.summary;
      }
    }
    if ("craft" in obj && options?.allowCraft !== false) {
      const sanitized = sanitizeOptionalCraft(obj.craft, options?.validIds);
      if (sanitized.dropped) droppedCraft = true;
      if (sanitized.craft) normalized.craft = sanitized.craft;
    }
    data = normalized;
  }
  const checked = validatorFor(schema)(data);
  if (!checked.ok) {
    throw new AgentError("INVALID_INPUT", schemaRejectionMessage(schema, checked.message));
  }
  return { value: data as JudgeResult[K], droppedCraft };
}

const instructions = `逐条判断候选，只输出 JSON 数组。每个输入 id 恰出现一次，保留与舍弃的每一行都必须包含以下六个字段，不可多、少或填 null。示例 [{"id":"原编号A","label":"集合地点","reason":"交代用户要求的地点","keep":true,"required":true,"position":1},{"id":"原编号B","label":"重复语","reason":"不含新增信息","keep":false,"required":false,"position":0}]。id 原样照抄，label 用 1–180 字概括，reason 用 1–420 字说明依据。keep 和 required 只能用布尔值。position 必须是整数，未入选一律填 0，入选从 1 开始按成片顺序编号且不能重复。locked 必须保留。required 仅表示用户明确必留或维持该事实不可缺少的上下文。不能改写台词或虚构未见动作。每条候选均提供 durationMs（毫秒）与 sourceIndex（来源序号）。以目标和 targetMs 为准，按完整句意或完整动作选择区间，严禁截半句话或删去否定、金额、条件、关键结论来缩短。口误、重复和冗余是待核对候选；不要删掉强调、笑声和刻意留白。构图、主体、叙事、景别和内容多样性优先于运动强度；安静的风景也可入选。targetMs 是成片总时长的硬上限（不用凑满，也不得为体现剪辑而固定删去一半）；没有足够删减依据时保留并注明待核对。面向用户的 label 和 reason 用人能读懂的描述（如「来源 1 · 0–6 秒」），不要写入 v2-12000 这类内部编号。`;
// 全范围联合精选允许模型按画面证据附带 framing / reactionHead / exitRole 三个可选字段，避免与“六个字段不可多”自相矛盾。
const instructionsWithCraft = instructions.replace(
  "必须包含以下六个字段，不可多、少或填 null",
  "必须包含以下六个必填字段（不可少或填 null），并可按画面证据填写下文三个可选字段（framing、reactionHead、exitRole），不得附加其他未说明字段",
);
const visualOnlyNote = "每个画面候选仅提供首、中、尾三个无声代理帧，未附原声或转写，严禁声称已听清对白或声音；请在 label 和 reason 写清景别、主体与具体动作以便跨批识别同一动作；若候选带有 distinctAudio=true 或 audioState 为 speech/speech_unverified，说明本地检出独特对白或不同原声、无声看图证据不足，严禁仅凭动作近似删光该源素材的对白镜头；画面近似但含原声的镜头请标明「可能重复，待核对」，不要武断删去。";
const visualAndDialogueNote =
  "每个画面候选提供首、中、尾三个代理帧，以及用户在本次授权范围内提供的本地识音对白摘录（dialogue，无原始音轨与文件名）。"
  + "请结合画面动作与对白内容判断剧情铺垫、接话因果与重复重拍：在既有 reason 中简写该段开始与结束时的姿态、位置及手中关键物件变化（仅写代理帧实际可见内容，不编造未见画面或摘录外台词），供整片核对衔接。"
  + "取舍时同时比较相邻段的起止姿态、同源中间删段缺口与跨素材重复动作：能兼顾时优先去掉无对白重复动作、动作与对白均重复的 NG 重拍或长静止拖尾；"
  + "声画绑定无法两全时，以用户明示必留（locked）与关键问答、铺垫和接话对白优先，绝不可仅因动作相似误删独特对白；非关键短尾句结合创作目标与画面连续性权衡取舍。"
  + "仅在确实存在为保对白而保留的重复动作、同源跳切或证据不足无法判断时，在 reason 如实提示风险与对应片段时段并将未知处标为待核对，无冲突时不虚报；未消除风险时不得宣称重复动作已全部去掉。"
  + "对识音存疑（reviewHint=low_confidence）或 audioState=speech_unverified 且无 dialogue 摘录的片段注明待回听核对，不可因缺少对白摘录而武断删去整条来源。"
  + "为保护隐私，label、reason 和 summary 只概括姿态动作与剧情作用（如「铺垫镜头」「回应接话」），不要逐字抄录原始对白。";
const visualAndDialogueBatchCraftNote =
  "本轮还可按代理帧实况输出可选字段（不确定时省略）："
  + "1）framing（\"normal\" | \"tight_upper\" | \"tight_center\" | \"tight_left\" | \"tight_right\"）："
  + "当三帧主体稳居画面中上部、温和收紧即可避开下半身干扰时用 \"tight_upper\"（1.30×）或 \"tight_center\"（1.25×）；"
  + "仅当竖屏代理画面呈现双人/偏置构图、三帧都清晰可见左（或右）侧主要人物整段清晰平稳、而另一侧存在起身/离开/重复动作干扰需要完全避开时，明确给出 \"tight_left\" 或 \"tight_right\"（1.85× 侧向近景，同一场景不要左右反复切，分辨率与画幅门槛由本地另行核验，不确定时省略）；"
  + "2）reactionHead（布尔值）：段首画面为清晰可用的倾听或反应镜头时填 true（允许自然转头或动作）；仅当段首明显张口念不同台词、严重糊帧或构图不可用时填 false；"
  + "3）exitRole（仅对 craftSignals.postDialogueExit=true 片段填 \"natural_exit\" | \"redundant\" | \"unusable\"）："
  + "须严格区分真实的单次收场/情绪退场动作、重复重拍与长静止空尾——分批判断看不到整片统筹是否已删去前文类似动作，绝不可仅因与前路离场动作相似就提前判为 redundant；"
  + "真实发生的收场动作或情绪反应请填 \"natural_exit\"，并在 reason 中写明是实际收场动作还是中段重复，交由整片统筹在去掉前文重复后决定是否保留最后唯一一次收尾反应；"
  + "仅明确为同镜重复重拍/NG 或无实质动作的无意义空等填 \"redundant\"；黑屏/穿帮/严重虚焦等不可用画面填 \"unusable\"。";
const visualAndDialogueComposeNote =
  "整片统筹基于本次授权范围的 times（含来源序号、起止时码与对白摘录，无原始音轨与文件名）与各批局部判断 results（含各段起止姿态与关键物件变化），不编造未见画面或摘录外台词。"
  + "排序与去重时须同时比较相邻段的起止姿态、同源中间删段造成的缺口跳切与跨素材重复动作：能兼顾时压缩重复动作与长静止拖尾；"
  + "声画绑定无法两全时，以用户明示必留（locked）和关键问答、前后因果对白优先，绝不可因动作近似删去独特对白；优先保住不同对白与独特尾句、压掉中段重复动作，对非关键尾句须结合创作目标与画面连续性权衡取舍。"
  + "对 reviewHint=low_confidence 或 audioState=speech_unverified 且无 dialogue 摘录的片段不可武断删光整条来源。"
  + "仅在确实存在残留重复动作、同源跳切、姿态衔接风险或无法判断时，在 summary 如实提示风险与对应片段时段，未知处明确标为待核对，无冲突时不虚报；未消除风险时严禁宣称「重复动作已全部去掉」或「衔接完全无跳切」，且不要逐字抄录原始对白。"
  + "输出必须是严格有效的 JSON 对象，顶层仅允许 order、required、summary（及联合全范围可选的 craft），不得添加其他顶层字段；order 仅列入选项，required 仅列其中必留项（无必留项填 []），编号逐字复制，不改写、不重复；summary 简短控制在 180 字以内。";
const visualAndDialogueComposeCraftNote =
  "在满足时长上限与用户硬约束前提下："
  + "1）结合最终选中顺序判断结尾：若前文已避开或删去类似的重复退场/中段空等，全片最后一句对白紧跟的同源相邻 craftSignals.postDialogueExit=true 自然退场/反应段（非长静止尾镜、非重复重拍且 exitRole 不为 redundant/unusable）应优先保留一次作自然收尾，不要把中段空等与全片最后一次真实反应混为一谈，也严禁把中段重复动作补回；"
  + "2）可在顶层附可选 craft 对象（不需修饰时省略 craft；全部受服务端核验，仅消耗相邻已选下镜的无词前导 speechLeadInMs，不借未选素材，不作用于 locked 段；示例假定 b1 与 b2 同源且中间有删段），有效 JSON 形式示例："
  + "{\"order\":[\"a1\",\"b1\",\"b2\",\"c1\"],\"required\":[],\"summary\":\"简要取舍与待核对风险\",\"craft\":{\"lCuts\":[{\"fromId\":\"a1\",\"toId\":\"b1\",\"leadMs\":750}],\"covers\":[{\"targetId\":\"b2\",\"coverId\":\"c1\",\"framing\":\"tight_upper\"}],\"framings\":[{\"candidateId\":\"a1\",\"preset\":\"tight_right\"}]}}（craft 及其内 lCuts、covers、framings、framing 均为可选）："
  + "当跨源前段带尾音动作/姿态冲突且相邻下镜 speechLeadInMs 足够且 reactionHead 不为 false 时，可用 lCuts（300–1200ms）提前切画保前镜尾音；"
  + "当为保短对白（<=2500ms）出现同源前跳切且相邻跨源下镜 speechLeadInMs >= 短段时长且 reactionHead 不为 false 时，可用 covers 将该短段画面折叠覆盖到下镜反应头部（可选视觉批已批准的近景预设）；"
  + "framings 仅能从批判断已批准的 tight_upper / tight_center / tight_left / tight_right 未锁候选中克制选用（侧向近景限制次数且同一场景不左右反复切）。"
  + "summary 只如实概括内容取舍与尚存风险并控制在 180 字以内，不要手写估算成片总时长或精确衔接/近景处理次数（时长与生效修饰计数由程序另行计算展示），未输出对应 craft 时严禁宣称已用提前切镜、镜头覆盖或近景构图。";
function batchBudgetAndNarrativeNote(batches: number, multiSource: boolean): string {
  if (batches === 1) {
    return "硬时长约束：本批包含全部候选，所有入选片段（keep=true、required=true 或 locked=true）的 durationMs 之和必须严格不超过 targetMs（超限将导致本版不被采用）；若在 targetMs 内难以兼顾全部要求，宁可少选一段也不要超限，并在 reason 中如实说明未满足的限制。"
      + (multiSource
        ? "多来源叙事编排：不必死守原素材顺序，请按目标叙事节奏用 position 编排最终播放顺序，需要时可跨来源穿插或首尾呼应（如先用某来源开场、中段切至另一来源、结尾回到前来源的另一段收尾）。"
        : "");
  }
  return `跨批衔接提示：本轮共 ${batches} 批，后续跨批统筹会合并排序并把全片入选片段的 durationMs 之和严格控制在 targetMs 以内；本批请结合每段 durationMs 与目标，在 reason 中写清主体、变化及适合承担的叙事位置（如开场、中段过渡或结尾呼应），去除明显冗余，同时不要因看不到其他批次而误删${multiSource ? "跨来源" : "全片"}首尾呼应所需候选。`;
}
const grouping = "together 每组编号必须全部不选或全部连续入选并保持组内原序，不得只留半句。时长是上限，不用凑满；删去闲聊时优先保留直接表达目标的内容。";
const compose = `通读全部候选摘要和局部判断，结合 times 中的 sourceIndex、起止时码与 durationMs 以及各批判断 results，按创作目标、必留项、完整句意或完整动作与上下文确定全片顺序。硬时长约束：所选 order 全部片段的 durationMs 之和必须严格不超过 targetMs（超限将导致整版不被采用，且不用硬凑满）；严禁通过截半句话、拆分 together 组、丢失必要结论或固定裁半来达标。识别并去掉跨批重复动作或重复内容；summary 用人能读懂的来源描述（如「来源 1 · 0–6 秒」），不要输出 v2-12000 这类内部编号；若在 targetMs 内无法同时满足全部要求或无足够删减依据，请在 summary 如实说明未满足的限制、标明「初筛全部保留」或「可能重复，待核对」。只输出 JSON 对象 {"order":["入选编号"],"required":["必须保留的入选编号"],"summary":"整体取舍和未满足的限制"}。`;
const composeMultiSourceNote = "多来源叙事编排：不必机械沿用素材原序，请按目标的起承转合主动编排 order，需要时跨来源穿插或首尾回扣（如开场来源、中段切换另一来源、结尾回到前来源的另一段收尾），同时兼顾镜头多样性、完整动作与总时长 <= targetMs。";

const NEUTRAL_SCENE_LABEL = /^(?:分割片段 · )?(?:镜头|尾镜) \d+$/u;
const ENDING_HOLD_KEEP_OR_NEGATED =
  /(?:^|[^别不要不勿])(?:保留|留住|留下)[^，。！？；,.!?;但而并去删剪切]{0,6}(?:结尾|片尾|收尾|退场|离场|反应|留白)|(?:不要|别|不|勿)(?:立刻|立即|马上|直接)(?:结束|收尾|切|停)|(?:不要|别|不|勿)(?:去|删|剪|切)(?:掉|除|去)?[^，。！？；,.!?;]{0,6}(?:结尾|片尾|收尾|退场|离场|反应|留白)/u;
const ENDING_HOLD_REPEATED_OR_MID = /(?:重复|多余|中段|中间|前面|前文|前几段|NG|重拍)/iu;
const ENDING_HOLD_FORBID_KEEP =
  /(?:不要|别|不)(?:留|保留)[^，。！？；,.!?;]{0,6}(?:结尾|片尾|收尾|退场|离场|反应|留白)/u;
const ENDING_HOLD_FORBID_REMOVE =
  /(?:^|[^别不要不勿])(?:去掉|去除|删掉|删去|剪掉|剪去|移除)[^，。！？；,.!?;]{0,6}(?:(?:结尾|片尾|收尾)?(?:退场|离场)|(?:结尾|片尾|收尾)(?:反应|留白))|(?:不要|别要)(?:结尾|片尾|收尾)?(?:退场|离场)|(?:不要|别要)(?:结尾|片尾|收尾)(?:反应|留白)/u;
const ENDING_HOLD_FORBID_IMMEDIATE =
  /(?:说完|话音一落|讲完|对白结束|台词结束|结尾|片尾)[^，。！？；,.!?;别不要不勿]{0,4}(?:立刻|立即|马上|直接)(?:结束|收尾|切|停)/u;

function evalEndingHoldIntent(text: string): "keep" | "forbid" | "none" {
  // 逐分句判定：保护“不要立刻结束/别去掉退场/去掉重复的起身离场”和中间动作“立即停止”，只认明确的结尾急停或去掉退场/反应指令。
  const clauses = text.split(/[，。！？；,.!?;|\n]+/u).map(s => s.trim()).filter(Boolean);
  let sawForbid = false;
  for (const clause of clauses) {
    if (ENDING_HOLD_KEEP_OR_NEGATED.test(clause)) return "keep";
    if (ENDING_HOLD_REPEATED_OR_MID.test(clause)) continue;
    if (
      ENDING_HOLD_FORBID_KEEP.test(clause)
      || ENDING_HOLD_FORBID_REMOVE.test(clause)
      || ENDING_HOLD_FORBID_IMMEDIATE.test(clause)
    ) {
      sawForbid = true;
    }
  }
  return sawForbid ? "forbid" : "none";
}

/** 判定用户/任务目标是否明确要求结尾立即结束或去掉退场/收尾反应（用户原话优先，否定与去重复不误判）。 */
export function wantsForbidEndingHold(goal: string, sourceGoal?: string): boolean {
  const trimmedUser = sourceGoal?.trim();
  if (trimmedUser) {
    const userIntent = evalEndingHoldIntent(trimmedUser);
    if (userIntent === "keep") return false;
    if (userIntent === "forbid") return true;
  }
  return evalEndingHoldIntent(goal) === "forbid";
}
const FORBID_FRAMING =
  /(?:不要|别|不)(?:放大|裁切|裁剪|拉近|特写|近景|改景别|切近景)|保持(?:原构图|原景|原画面|原景别)/u;
const FORBID_SPLIT_CUT =
  /(?:只要|只用|仅用)硬切|(?:不要|别|不)(?:提前切镜|声画交错|声画分离|画面覆盖|镜头覆盖|L[\s-]?cut)/iu;
const PAUSE_TOPIC = /(?:停顿|留白|空白|气口|呼吸)/u;
const DIALOGUE_PAUSE_EXPLICIT =
  /(?:句间|话间|对话|对白|说话|台词|问答)[^，。！？；,.!?;]{0,4}(?:停顿|留白|空白|气口)|气口|呼吸/u;
const ENDING_PAUSE_SCOPE = /(?:片尾|结尾|末尾|尾段|尾巴|退场|收尾|尾镜|片末)/u;
const KEEP_PAUSE_BEFORE =
  /(?:保留|留住|留下|别(?:去|删|压|剪|切|裁)|不要(?:去|删|压|剪|切|裁)|不(?:去|删|压|剪|切|裁)|勿(?:删|剪|压))[^，。！？；,.!?;但而并去删压剪]{0,8}(?:停顿|留白|空白|气口|呼吸)/u;
const KEEP_PAUSE_AFTER =
  /(?:停顿|留白|空白|气口|呼吸)[^，。！？；,.!?;去删压剪]{0,6}(?:保留|留住|留下|别(?:去|删|压|剪|切|裁)|不要(?:去|删|压|剪|切|裁)|不(?:去|删|压|剪|切|裁)|勿(?:删|剪|压))/u;
const TRIM_PAUSE_BEFORE =
  /(?:^|[^别不要不勿])(?:去(?:掉|除)?|删(?:掉|去|除)?|压(?:掉|缩|短)?|剪(?:掉|去)?|裁(?:掉|去)?|切(?:掉|去)?|消除)[^，。！？；,.!?;保留勿]{0,8}(?:停顿|留白|空白|气口)/u;
const TRIM_PAUSE_AFTER =
  /(?:停顿|留白|空白|气口)[^，。！？；,.!?;别不要不勿留]{0,4}(?:去(?:掉|除)?|删(?:掉|去|除)?|压(?:掉|缩|短)?|剪(?:掉|去)?|裁(?:掉|去)?|切(?:掉|去)?|消除)/u;

function evalDialoguePauseIntent(text: string): "keep" | "trim" | "none" {
  // 逐分句判定：排除仅针对片尾/结尾/退场留白的分句，避免把片尾反应留白误判为禁止全片句间声画错切。
  const clauses = text.split(/[，。！？；,.!?;|\n]+/u).map(s => s.trim()).filter(Boolean);
  let sawTrim = false;
  for (const clause of clauses) {
    if (!PAUSE_TOPIC.test(clause)) continue;
    if (ENDING_PAUSE_SCOPE.test(clause) && !DIALOGUE_PAUSE_EXPLICIT.test(clause)) continue;
    if (KEEP_PAUSE_BEFORE.test(clause) || KEEP_PAUSE_AFTER.test(clause)) return "keep";
    if (TRIM_PAUSE_BEFORE.test(clause) || TRIM_PAUSE_AFTER.test(clause)) sawTrim = true;
  }
  return sawTrim ? "trim" : "none";
}

/**
 * 判定目标是否明确要求保留句间/全局停顿（从而禁止用 L-cut / 紧贴 Cover 压掉停顿）：
 * - 用户原话 sourceGoal 若显式表态（保留或去掉句间停顿）则优先生效；
 * - sourceGoal 未提及句间停顿时回退核查 job.goal，避免 sourceGoal 非空漏掉任务目标里的保留停顿；
 * - 仅针对片尾/结尾/退场留白的分句不视为全局保留句间停顿，防止误杀全片错切或被改写摘要的尾部留白阻断接话。
 */
export function wantsKeepDialoguePauses(goal: string, sourceGoal?: string): boolean {
  const trimmedUser = sourceGoal?.trim();
  if (trimmedUser) {
    const userIntent = evalDialoguePauseIntent(trimmedUser);
    if (userIntent === "keep") return true;
    if (userIntent === "trim") return false;
  }
  return evalDialoguePauseIntent(goal) === "keep";
}
// 仅按明确的紧凑节奏或去停顿/去重意图启用短句首空白压缩，不由“短剧/同场戏”题材本身推断紧凑。
const COMPACT_PACING_INTENT =
  /(?:紧凑|节奏快|节奏紧|加快节奏|去(?:掉|除)?[^，。！？；,.!?;]{0,8}(?:停顿|空等|空白|重复|冗余|多余)|删(?:掉|去)?[^，。！？；,.!?;]{0,8}(?:停顿|空等|空白|重复|冗余|多余))/u;
/** 仅在模型未给结构化 exitRole 枚举时，拦截明确的技术硬伤（绝不对“重复/静止/空镜”做泛匹配以免误杀复述目标或否定句）。 */
const HARD_DEFECT_EXIT_REASON = /(?:NG|重拍|黑屏|穿帮|废片|画面损坏|完全虚焦)/iu;
const BOUNDARY_ACTION_CLASH_CUE =
  /(?:起身|站起|离场|转身|走开|低头|下跪|跪|动作重复|重复动作|姿态|衔接收尾|起身动作|冲突|跳切)/u;

function computeTightCoverOffsets(
  target: EditCandidate,
  cover: EditCandidate,
  compactPacing: boolean,
): { trimStartMs?: number; coverOffsetMs?: number } {
  if (!compactPacing) return {};
  const targetLead = target.craftSignals?.speechLeadInMs;
  const coverLead = cover.craftSignals?.speechLeadInMs;
  if (targetLead === undefined || coverLead === undefined) return {};
  const targetDur = target.endMs - target.startMs;
  const coverDur = cover.endMs - cover.startMs;
  if (coverLead < targetDur || coverDur - targetDur < MIN_NEXT_REMAINING_MS) return {};
  const mainTrim = Math.min(
    MAX_COVER_TRIM_START_MS,
    Math.floor(targetLead / 50) * 50,
    Math.floor(Math.max(0, targetDur - MIN_COVERED_TARGET_DURATION_MS) / 50) * 50,
  );
  const littleSlack = Math.min(
    MAX_COVER_EXTRA_SLACK_MS,
    Math.max(0, Math.floor((coverLead - targetDur) / 50) * 50),
    Math.max(0, Math.floor((coverDur - targetDur - MIN_NEXT_REMAINING_MS) / 50) * 50),
  );
  if (mainTrim <= 0 && littleSlack <= 0) return {};
  const coverOffsetMs = mainTrim + littleSlack;
  return {
    ...(mainTrim > 0 ? { trimStartMs: mainTrim } : {}),
    ...(coverOffsetMs > 0 ? { coverOffsetMs } : {}),
  };
}

const CLAIM_LCUT = /(?:提前切镜|声画交错|声画分离|L[\s-]?cut|L切)/iu;
const CLAIM_COVER = /(?:反应镜头覆盖|画面覆盖|镜头覆盖|覆盖画面|用下镜覆盖|切到下镜覆盖)/u;
const CLAIM_FRAMING = /(?:近景构图|近景裁切|特写构图|推近构图|改用近景|切近景|收紧构图)/u;

function isStaticTailCandidate(candidate: EditCandidate): boolean {
  return candidate.reason.includes("长静止尾镜");
}

function visualSafeLabel(item: EditCandidate, fallbackIndex: number): string {
  // 防止前次「画面+对白」模型改写过的 label 在后续「仅画面」授权请求中旁路带出对白。
  if (NEUTRAL_SCENE_LABEL.test(item.label)) return item.label;
  return isStaticTailCandidate(item) ? `尾镜 ${fallbackIndex + 1}` : `镜头 ${fallbackIndex + 1}`;
}

/**
 * 保证最终面向用户的 summary 与实际生效的 EditAssembly 完全一致：
 * 若模型在 summary 中宣称了已被安全边界丢弃的提前切镜/覆盖/近景，剥离失实句并补写诚实说明；
 * 若存在实际生效的修饰（含强证据兜底），补充准确的中性修饰摘要。
 */
export function reconcileCraftSummary(
  summary: string,
  appliedAssembly: EditAssembly | undefined,
  options?: { droppedCraft?: boolean; endingExitRetained?: boolean },
): string {
  const hasLCut = Boolean(appliedAssembly?.lCuts?.length);
  const hasCover = Boolean(appliedAssembly?.covers?.length);
  const hasFraming = Boolean(
    appliedAssembly?.framings?.length
    || appliedAssembly?.covers?.some(c => Boolean(c.framing)),
  );

  const hasFalseClaim = (text: string) =>
    (!hasLCut && CLAIM_LCUT.test(text))
    || (!hasCover && CLAIM_COVER.test(text))
    || (!hasFraming && CLAIM_FRAMING.test(text));

  let out = summary.trim();
  let strippedFalseClaim = false;
  if (hasFalseClaim(out)) {
    const clauses = out.split(/(?<=[。；;！!？?])/u).map(s => s.trim()).filter(Boolean);
    const keptClauses = clauses.filter(clause => !hasFalseClaim(clause));
    strippedFalseClaim = keptClauses.length < clauses.length;
    out = keptClauses.join("").trim();
    if (!out) {
      out = "已按目标完成画面与对白联合精选，请回看选段与剪点。";
    }
  }

  const craftNote = summarizeEditAssembly(appliedAssembly);
  if (craftNote && !out.includes(craftNote)) {
    const separator = /[。！？!?.]$/.test(out) ? "" : "。";
    out = `${out}${separator}${craftNote}。`;
  }
  if (options?.endingExitRetained && !out.includes("自然反应") && !out.includes("退场留白")) {
    const separator = /[。！？!?.]$/.test(out) ? "" : "。";
    out = `${out}${separator}已保留片尾自然反应收尾。`;
  }
  if (strippedFalseClaim || (options?.droppedCraft && !appliedAssembly)) {
    const note = "（部分未通过安全核验的声画或构图修饰已退回常规硬切。）";
    if (!out.includes("退回常规硬切")) out = `${out}${note}`;
  } else if (options?.droppedCraft && appliedAssembly) {
    const note = "（部分未通过安全核验的可选修饰已跳过。）";
    if (!out.includes("可选修饰已跳过")) out = `${out}${note}`;
  }
  const outChars = [...out];
  if (outChars.length > 1000) out = `${outChars.slice(0, 999).join("")}…`;
  return out;
}

export async function judgeSelection(
  job: EditJob,
  items: EditCandidate[],
  binding: ModelBinding,
  judge: JudgeEdit,
  file: (slot: number) => string,
  progress: (stage: string) => void,
  signal: AbortSignal,
  options?: JudgeSelectionOptions,
): Promise<EditChoices> {
  const visual = job.mode === "highlights";
  const includeDialogue = visual && options?.contentScope === "visual_and_dialogue";
  const allowAssembly = includeDialogue && options?.allowAssembly === true;
  const size = batchSize(job.mode);
  const batches = Math.ceil(items.length / size);
  if (batches > maxBatches) throw new AgentError("INVALID_INPUT", "候选超过本次许可的分析上限，请缩小素材范围。没有发起模型请求。");
  // 只从本次授权范围计算前后文，局部判断和跨批整理都要知道哪些话不能拆开。
  const together = visual ? [] : sentenceGroups(items, new Set()).filter(rows => rows.length > 1).map(rows => rows.map(c => c.id));
  // 严格只发送 job.goal 与 targetMs，绝不暗发 job.sourceGoal、原文件名或原始音视频。
  const goal = { goal: job.goal, targetMs: job.targetMs };
  const multiSource = new Set(items.map(c => c.slot)).size > 1;
  const batchVisualNote = includeDialogue
    ? (allowAssembly ? visualAndDialogueNote + visualAndDialogueBatchCraftNote : visualAndDialogueNote)
    : visualOnlyNote;
  const composeVisualNote = includeDialogue
    ? (allowAssembly ? visualAndDialogueComposeNote + visualAndDialogueComposeCraftNote : visualAndDialogueComposeNote)
    : visualOnlyNote;
  const results: EditJudgments[number][] = [];
  for (let index = 0; index < batches; index++) {
    signal.throwIfAborted();
    const batch = items.slice(index * size, (index + 1) * size);
    progress(`判断${visual ? (includeDialogue ? "镜头与对白" : "镜头") : "口播"}内容 · 第 ${index + 1}/${batches} 批`);
    const images: Buffer[] = [];
    if (visual) for (const item of batch) {
      const margin = Math.min(250, Math.floor((item.endMs - item.startMs) / 4));
      const path = file(item.slot);
      images.push(...await scenePosters(path, [item.startMs + margin, item.frameMs!, item.endMs - Math.max(1, margin)], signal));
    }
    // 实拍默认严格不外发对白文字、原声音轨或文件名；仅当用户显式授权 visual_and_dialogue 时附带范围内本地对白摘录。
    const candidates = batch.map((item, batchIdx) => {
      const {
        id, slot, startMs, endMs, label, kind, quality, duplicateOf, locked,
        reviewHint, audioState, distinctAudio, dialogue, craftSignals,
      } = item;
      return {
        id,
        slot,
        sourceIndex: slot + 1,
        startMs,
        endMs,
        durationMs: endMs - startMs,
        // 实拍模式（含联合精选后重选更小范围）一律清洗候选 label 为中性镜头号，避免前次更大范围改写的 label 串区间泄密。
        label: visual ? visualSafeLabel(item, index * size + batchIdx) : label,
        kind,
        quality,
        duplicateOf,
        locked,
        hasAudio: job.sources[slot]!.hasAudio,
        ...(visual && audioState ? { audioState } : {}),
        ...(visual && distinctAudio ? { distinctAudio: true } : {}),
        ...(includeDialogue && dialogue ? { dialogue } : {}),
        ...(allowAssembly && craftSignals ? { craftSignals } : {}),
        ...(reviewHint ? { reviewHint } : {}),
      };
    });
    const expected = new Set(batch.map(c => c.id));
    const links = together.map(ids => ids.filter(id => expected.has(id))).filter(ids => ids.length > 1);
    const input = { ...goal, ...(links.length ? { together: links } : {}), batches, candidates };
    const prompt = (allowAssembly ? instructionsWithCraft : instructions)
      + batchBudgetAndNarrativeNote(batches, multiSource)
      + (visual ? batchVisualNote : "")
      + (links.length ? grouping : "")
      + "\n"
      + JSON.stringify(input);
    const raw = await judge(binding, prompt, images, signal);
    const { value: rows } = decode("EditJudgments", raw);
    if (rows.length !== batch.length || rows.some(c => !expected.delete(c.id)))
      throw new AgentError("INVALID_INPUT", "内容判断跳过或重复了原片区间，原选段未变。");
    if (rows.some(c => !c.label.trim() || !c.reason.trim() || ((c.keep || c.required) && c.position < 1)))
      throw new AgentError("INVALID_INPUT", "模型缺少有效的选段理由或入选顺序，原选段未变。");
    results.push(...rows);
  }
  let narrative: EditNarrative;
  let droppedModelCraft = false;
  if (batches === 1) {
    const selected = results.filter(c => c.keep || c.required).sort((a, b) => a.position - b.position);
    if (!selected.length) throw new AgentError("INVALID_INPUT", "没有找到符合目标的完整内容，请检查原片或调整目标。");
    if (selected.some((row, i) => selected[i - 1]?.position === row.position))
      throw new AgentError("INVALID_INPUT", "模型给出的选段顺序冲突，原选段未变。");
    narrative = { order: selected.map(c => c.id) as EditNarrative["order"], required: results.filter(c => c.required).map(c => c.id), summary: "已按目标核对全部候选，请回看剪点和必留内容。" };
  } else {
    signal.throwIfAborted();
    progress(includeDialogue ? "核对跨段对白连贯、重复动作和顺序" : "核对跨段重复、动作和先后顺序");
    const times = items.map(({
      id, slot, startMs, endMs, locked, duplicateOf, reviewHint, audioState, distinctAudio, dialogue, craftSignals,
    }) => ({
      id,
      slot,
      sourceIndex: slot + 1,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      locked,
      ...(visual && audioState ? { audioState } : {}),
      ...(visual && distinctAudio ? { distinctAudio: true } : {}),
      ...(includeDialogue && dialogue ? { dialogue } : {}),
      ...(allowAssembly && craftSignals ? { craftSignals } : {}),
      ...(duplicateOf ? { duplicateOf } : {}),
      ...(reviewHint ? { reviewHint } : {}),
    }));
    const composePrompt = compose
      + (multiSource ? composeMultiSourceNote : "")
      + (visual ? composeVisualNote : "")
      + (together.length ? grouping : "")
      + "\n"
      + JSON.stringify({ ...goal, ...(together.length ? { together } : {}), times, results });
    const raw = await judge(binding, composePrompt, [], signal);
    const decoded = decode("EditNarrative", raw, { validIds: new Set(items.map(c => c.id)), allowCraft: allowAssembly });
    narrative = decoded.value;
    droppedModelCraft = decoded.droppedCraft;
  }
  const byId = new Map(results.map(c => [c.id, c]));
  const itemById = new Map(items.map(c => [c.id, c]));
  const keep = new Set(narrative.order), required = new Set(narrative.required);
  // 实拍模式只强制保留用户硬锁（c.locked），不让单批模型随意标的 row.required 否决跨批去重结果；口播模式保持原约束不变。
  const missingHardLock = visual
    ? items.some(c => c.locked && !keep.has(c.id))
    : items.some(c => (c.locked || byId.get(c.id)!.required) && !keep.has(c.id));
  if (keep.size !== narrative.order.length || narrative.order.some(id => !byId.has(id)) || narrative.required.some(id => !keep.has(id)) || missingHardLock)
    throw new AgentError("INVALID_INPUT", "模型遗漏了必留片段或给出未知的剪点，原选段未变。");
  if (!visual) {
    const problem = dependencyIssue(items, narrative.order);
    if (problem) throw new AgentError("INVALID_INPUT", problem);
  }

  // 无声画面精选防静默误删独特对白护栏：
  // 1) 一整个来源被删且本地有对白/待核对原声证据（含 uncertain 与分割后未附摘录的 speech_unverified）时，以该源完整上下文作为原子单元尝试恢复；
  //    受预算/段数/硬锁限制容纳不下时整组不补、明确报告未保全，绝不单补末尾孤词导致半句话断戏。
  // 2) 若该源已有保留段，则只对明确 distinctAudio 的被删独特对白触发保护，其余模型删减保持生效（不退化成每路全保留）。
  // 3) 保守恢复段绝不升级为 locked=true，保持用户自选删除有效。
  const finalOrder = [...narrative.order];
  const conservativelyRetained = new Set<string>();
  const budgetDroppedDialogue = new Set<string>();
  const unpreservedWipedSlots: number[] = [];
  if (visual && !includeDialogue) {
    const hasLocalDialogueEvidence = (c: EditCandidate) =>
      !c.duplicateOf
      && !isStaticTailCandidate(c)
      && (Boolean(c.dialogue?.trim())
        || c.audioState === "speech"
        || c.audioState === "speech_unverified");
    const hasAnyAudioEvidence = (c: EditCandidate) =>
      !c.duplicateOf
      && !isStaticTailCandidate(c)
      && (Boolean(c.dialogue?.trim())
        || c.audioState === "speech"
        || (Boolean(c.distinctAudio) && c.audioState === "speech_unverified"));

    const keptSlots = new Set(
      finalOrder
        .map(id => itemById.get(id))
        .filter((c): c is EditCandidate => Boolean(c))
        .map(c => c.slot),
    );

    const atomicUnits: Array<{ slot: number; wholeSlotWiped: boolean; candidates: EditCandidate[] }> = [];
    const groupedIds = new Set<string>();

    // 先收集被整条删光且含对白证据（含 uncertain + 非空文字）的源，按源内含对白的连续上下文整组恢复。
    const allSlots = [...new Set(items.map(c => c.slot))].sort((a, b) => a - b);
    for (const slot of allSlots) {
      if (keptSlots.has(slot)) continue;
      const slotItems = items
        .filter(c => c.slot === slot)
        .sort((a, b) => a.startMs - b.startMs);
      const dialogueIndices = slotItems
        .map((c, idx) => (hasLocalDialogueEvidence(c) || hasAnyAudioEvidence(c) ? idx : -1))
        .filter(idx => idx >= 0);
      if (!dialogueIndices.length) continue;
      const firstIdx = dialogueIndices[0]!;
      const lastIdx = dialogueIndices.at(-1)!;
      // 保留该源从首个含对白段到末个含对白段之间的非尾镜、非重复完整上下文。
      const unit = slotItems
        .slice(firstIdx, lastIdx + 1)
        .filter(c => !c.duplicateOf && !isStaticTailCandidate(c) && !keep.has(c.id));
      if (!unit.length) continue;
      atomicUnits.push({ slot, wholeSlotWiped: true, candidates: unit });
      for (const c of unit) groupedIds.add(c.id);
    }

    // 再收集未被整条删光、但明确标注 distinctAudio（画面近似而对白/声音不同）的被删片段；若其紧邻同源被删对白段则同组处理。
    const distinctDropped = items
      .filter(c =>
        !keep.has(c.id)
        && !groupedIds.has(c.id)
        && c.distinctAudio === true
        && hasAnyAudioEvidence(c),
      )
      .sort((a, b) => a.slot - b.slot || a.startMs - b.startMs);
    for (const candidate of distinctDropped) {
      if (groupedIds.has(candidate.id)) continue;
      atomicUnits.push({ slot: candidate.slot, wholeSlotWiped: false, candidates: [candidate] });
      groupedIds.add(candidate.id);
    }

    if (atomicUnits.length > 0) {
      let usedMs = finalOrder.reduce((sum, id) => {
        const c = itemById.get(id)!;
        return sum + (c.endMs - c.startMs);
      }, 0);
      for (const unit of atomicUnits) {
        const unitDuration = unit.candidates.reduce((sum, c) => sum + (c.endMs - c.startMs), 0);
        const nextOrder = [...finalOrder];
        for (const candidate of unit.candidates) {
          const insertAt = nextOrder.findIndex(id => {
            const cur = itemById.get(id)!;
            return cur.slot > candidate.slot || (cur.slot === candidate.slot && cur.startMs > candidate.startMs);
          });
          nextOrder.splice(insertAt < 0 ? nextOrder.length : insertAt, 0, candidate.id);
        }
        const nextRows = nextOrder.map(id => itemById.get(id)!);
        if (usedMs + unitDuration <= job.targetMs && cutCount(nextRows) <= MAX_PHYSICAL_SEGMENTS) {
          finalOrder.splice(0, finalOrder.length, ...nextOrder);
          usedMs += unitDuration;
          for (const candidate of unit.candidates) {
            keep.add(candidate.id);
            conservativelyRetained.add(candidate.id);
          }
          keptSlots.add(unit.slot);
        } else {
          // 原子容纳不下：绝不拆分只补最后孤词；整组保持未选并明确标出未保全。
          if (unit.wholeSlotWiped) unpreservedWipedSlots.push(unit.slot + 1);
          for (const candidate of unit.candidates) {
            budgetDroppedDialogue.add(candidate.id);
          }
        }
      }
    }
  }

  // 全范围「画面+对白」联合精选：结合模型建议与强证据本地规则生成经编译核验的声画衔接与受控构图；
  // 绝不依赖模型 100% 输出可选字段，同时严格尊重模型明确否决（reactionHead=false / 拒绝退场）、硬锁、静尾、用户目标与非剧情反例。
  let finalAssembly: EditAssembly | undefined;
  let endingExitRetainedId: string | undefined;
  if (allowAssembly) {
    const goalCombined = `${job.sourceGoal ?? ""}\n${job.goal}`;
    const forbidEndingHold = wantsForbidEndingHold(job.goal, job.sourceGoal);
    const forbidFraming = FORBID_FRAMING.test(goalCombined);
    const keepPauses = wantsKeepDialoguePauses(job.goal, job.sourceGoal);
    // 用户明确保留停顿时，禁止文本统筹 craft 或自动逻辑用 L-cut / Cover 重叠吃掉停顿。
    const forbidSplitCut = FORBID_SPLIT_CUT.test(goalCombined) || keepPauses;
    const compactPacing = !keepPauses && COMPACT_PACING_INTENT.test(goalCombined);
    const dialogueSlotCount = new Set(
      items.filter(c => Boolean(c.dialogue?.trim()) || c.audioState === "speech").map(c => c.slot),
    ).size;
    const hasDramaContinuityEvidence = dialogueSlotCount >= 2 && wantsHighlightsDialogue(job.goal, job.sourceGoal);

    // 1) 结尾自然退场/反应留白：仅检查全片末段之后的同源相邻 postDialogueExit，严禁把中段重复动作补回；
    //    优先依据结构化字段（exitRole / reactionHead / duplicateOf / reviewHint），避免对自然语言复述目标词做误杀。
    if (hasDramaContinuityEvidence && !forbidEndingHold && finalOrder.length > 0) {
      const last = itemById.get(finalOrder.at(-1)!);
      const lastSpeechTail = last?.craftSignals?.speechTailMs;
      const lastHasSpeech = Boolean(last && (last.dialogue?.trim() || last.audioState === "speech"));
      if (last && lastHasSpeech && (lastSpeechTail === undefined || lastSpeechTail < 1000)) {
        const exit = items.find(c => c.slot === last.slot && c.startMs === last.endMs);
        const exitRow = exit ? byId.get(exit.id) : undefined;
        const exitDur = exit ? exit.endMs - exit.startMs : 0;
        const modelExplicitlyRejectedExit = Boolean(
          exitRow && (
            exitRow.exitRole === "redundant"
            || exitRow.exitRole === "unusable"
            || exitRow.reactionHead === false
            || (exitRow.exitRole === undefined && HARD_DEFECT_EXIT_REASON.test(exitRow.reason))
          ),
        );
        if (
          exit
          && !keep.has(exit.id)
          && !exit.duplicateOf
          && exit.reviewHint !== "repeat"
          && !isStaticTailCandidate(exit)
          && exit.craftSignals?.postDialogueExit === true
          && exitDur >= 1000
          && exitDur <= 6000
          && !modelExplicitlyRejectedExit
        ) {
          const candidateOrder = [...finalOrder, exit.id];
          const candidateKept = candidateOrder.map(id => itemById.get(id)!);
          const candidateRawDuration = candidateKept.reduce((sum, c) => sum + (c.endMs - c.startMs), 0);
          if (
            candidateRawDuration <= Math.min(job.targetMs, MAX_COMPILED_DURATION_MS)
            && cutCount(candidateKept) <= MAX_PHYSICAL_SEGMENTS
          ) {
            finalOrder.push(exit.id);
            keep.add(exit.id);
            endingExitRetainedId = exit.id;
          }
        }
      }
    }

    const keptCandidates = finalOrder.map(id => itemById.get(id)!);
    const resolvedCanvas = editCanvas(job.sources, keptCandidates, options?.canvasMode ?? "auto");

    // 视觉批判断的显式批准与显式否决：未填 reactionHead 时不盲拒，显式 false 一票否决。
    const visionFramingById = new Map<string, FramingPreset>();
    const visionReactionVeto = new Set<string>();
    for (const row of results) {
      if (isFramingPreset(row.framing)) visionFramingById.set(row.id, row.framing);
      if (row.reactionHead === false) visionReactionVeto.add(row.id);
    }

    const rawCovers: NonNullable<EditAssembly["covers"]> = [];
    const rawLCuts: NonNullable<EditAssembly["lCuts"]> = [];
    const rawFramings: NonNullable<EditAssembly["framings"]> = [];

    const modelCraft = narrative.craft;
    if (modelCraft) {
      for (const cover of modelCraft.covers ?? []) {
        if (forbidSplitCut || visionReactionVeto.has(cover.coverId)) {
          droppedModelCraft = true;
          continue;
        }
        const coverSource = itemById.get(cover.coverId) ? job.sources[itemById.get(cover.coverId)!.slot] : undefined;
        let coverFraming: FramingPreset | undefined;
        const approvedCoverVisionPreset = visionFramingById.get(cover.coverId);
        if (cover.framing) {
          // Cover 近景仅在视觉批明确批准该候选同预设时采用，避免仅凭 reactionHead=true 凭空加近景。
          if (
            !forbidFraming
            && approvedCoverVisionPreset === cover.framing
            && framingAllowedForSource(coverSource, resolvedCanvas, cover.framing)
          ) {
            coverFraming = cover.framing;
          } else {
            droppedModelCraft = true;
          }
        } else if (
          !forbidFraming
          && approvedCoverVisionPreset
          && framingAllowedForSource(coverSource, resolvedCanvas, approvedCoverVisionPreset)
          && (
            modelCraft.framings === undefined
            || modelCraft.framings.some(f => f.candidateId === cover.coverId && f.preset === approvedCoverVisionPreset)
          )
        ) {
          // 紧随其后的同候选将采用视觉批准近景时，同步给 Cover 保持连续构图，避免从全景半途跳切近景。
          coverFraming = approvedCoverVisionPreset;
        }
        const targetItem = itemById.get(cover.targetId);
        const coverItem = itemById.get(cover.coverId);
        let computedTight: { trimStartMs?: number; coverOffsetMs?: number } = {};
        if (compactPacing) {
          computedTight = !cover.trimStartMs && !cover.coverOffsetMs && targetItem && coverItem
            ? computeTightCoverOffsets(targetItem, coverItem, true)
            : {
                ...(cover.trimStartMs ? { trimStartMs: cover.trimStartMs } : {}),
                ...(cover.coverOffsetMs ? { coverOffsetMs: cover.coverOffsetMs } : {}),
              };
        } else if (cover.trimStartMs || cover.coverOffsetMs) {
          droppedModelCraft = true;
        }
        rawCovers.push({
          targetId: cover.targetId,
          coverId: cover.coverId,
          ...(coverFraming ? { framing: coverFraming } : {}),
          ...(computedTight.trimStartMs ? { trimStartMs: computedTight.trimStartMs } : {}),
          ...(computedTight.coverOffsetMs ? { coverOffsetMs: computedTight.coverOffsetMs } : {}),
        });
      }
      for (const lCut of modelCraft.lCuts ?? []) {
        if (forbidSplitCut || visionReactionVeto.has(lCut.toId)) {
          droppedModelCraft = true;
          continue;
        }
        rawLCuts.push({ ...lCut });
      }
      if (modelCraft.framings !== undefined) {
        for (const framing of modelCraft.framings) {
          if (forbidFraming || visionFramingById.get(framing.candidateId) !== framing.preset) {
            // 文本统筹无权绕过视觉批凭空裁切，且用户要求保持原景/原构图时必须阻断。
            droppedModelCraft = true;
            continue;
          }
          rawFramings.push({ ...framing });
        }
      } else if (!forbidFraming) {
        // 统筹只返回衔接字段、未显式给 framings 时，承接视觉批已明确批准的未锁定向近景。
        for (const c of keptCandidates) {
          const preset = visionFramingById.get(c.id);
          if (preset && !c.locked && !c.requiredRange) {
            rawFramings.push({ candidateId: c.id, preset });
          }
        }
      }
    } else if (!forbidFraming) {
      // 模型在统筹未输出 craft（含单批跳过统筹）时，承接视觉批显式看帧批准的受控近景。
      for (const c of keptCandidates) {
        const preset = visionFramingById.get(c.id);
        if (preset && !c.locked && !c.requiredRange) {
          rawFramings.push({ candidateId: c.id, preset });
        }
      }
    }

    // 先用共用 compileEditPlan 预校验模型建议：剔除越界或非法项，避免未生效项提前占坑扼杀合法的本地强证据兜底。
    const modelProposed: EditAssembly = {
      ...(rawLCuts.length ? { lCuts: rawLCuts } : {}),
      ...(rawCovers.length ? { covers: rawCovers } : {}),
      ...(rawFramings.length ? { framings: rawFramings } : {}),
    };
    const preCompiled = compileEditPlan(
      job.sources,
      items,
      finalOrder,
      isEditAssemblyEmpty(modelProposed) ? undefined : modelProposed,
      resolvedCanvas,
    );
    if (modelCraft) {
      const preApplied = preCompiled.appliedAssembly;
      if (
        rawLCuts.length > (preApplied?.lCuts?.length ?? 0)
        || rawCovers.length > (preApplied?.covers?.length ?? 0)
        || rawFramings.length > (preApplied?.framings?.length ?? 0)
      ) {
        droppedModelCraft = true;
      }
    }
    rawCovers.length = 0;
    rawLCuts.length = 0;
    rawFramings.length = 0;
    if (preCompiled.appliedAssembly?.covers?.length) rawCovers.push(...preCompiled.appliedAssembly.covers);
    if (preCompiled.appliedAssembly?.lCuts?.length) rawLCuts.push(...preCompiled.appliedAssembly.lCuts);
    if (preCompiled.appliedAssembly?.framings?.length) rawFramings.push(...preCompiled.appliedAssembly.framings);

    // 2) 强证据通用兜底（仅在多源对白剧情上下文触发，保护非剧情/单源/静尾/硬锁反例）：
    if (hasDramaContinuityEvidence && !forbidSplitCut) {
      const coveredTargets = new Set(rawCovers.map(c => c.targetId));
      const consumedHeads = new Set<string>([
        ...rawCovers.map(c => c.coverId),
        ...rawLCuts.map(l => l.toId),
      ]);
      const lCutFroms = new Set(rawLCuts.map(l => l.fromId));

      // 2a) 短尾同源前跳切 Cover 兜底：同源前跳 + 短对白（<=2500ms）+ 下镜跨源且本地首词前导完整容纳 + 未被视觉否决。
      for (let i = 1; i < keptCandidates.length - 1; i++) {
        const prev = keptCandidates[i - 1]!;
        const target = keptCandidates[i]!;
        const next = keptCandidates[i + 1]!;
        if (
          coveredTargets.has(prev.id)
          || coveredTargets.has(target.id)
          || coveredTargets.has(next.id)
          || consumedHeads.has(target.id)
          || consumedHeads.has(next.id)
        ) continue;
        if (prev.slot !== target.slot || target.startMs <= prev.endMs) continue;
        if (target.slot === next.slot) continue;
        if (target.locked || target.requiredRange || next.locked || next.requiredRange) continue;
        const targetHasDialogue = Boolean(target.dialogue?.trim() || target.audioState === "speech" || target.audioState === "speech_unverified");
        const targetDur = target.endMs - target.startMs;
        const nextDur = next.endMs - next.startMs;
        if (!targetHasDialogue || !job.sources[target.slot]?.hasAudio) continue;
        if (targetDur < 250 || targetDur > MAX_COVER_DURATION_MS || nextDur - targetDur < MIN_NEXT_REMAINING_MS) continue;
        if (visionReactionVeto.has(next.id)) continue;
        const nextLeadIn = next.craftSignals?.speechLeadInMs;
        const tightOffsets = computeTightCoverOffsets(target, next, compactPacing);
        const trimStartMs = tightOffsets.trimStartMs ?? 0;
        const coverOffsetMs = tightOffsets.coverOffsetMs ?? trimStartMs;
        const coverEndOffset = coverOffsetMs + (targetDur - trimStartMs);
        if (nextLeadIn === undefined || nextLeadIn < coverEndOffset || nextDur - coverEndOffset < MIN_NEXT_REMAINING_MS) continue;
        const nextSource = job.sources[next.slot];
        const visionPreset = visionFramingById.get(next.id);
        // 仅当视觉批明确批准该候选近景时同步给 Cover，与紧随其后的同候选构图保持同一连续近景。
        const fallbackFraming: FramingPreset | undefined =
          !forbidFraming && visionPreset && framingAllowedForSource(nextSource, resolvedCanvas, visionPreset)
            ? visionPreset
            : undefined;
        rawCovers.push({
          targetId: target.id,
          coverId: next.id,
          ...(fallbackFraming ? { framing: fallbackFraming } : {}),
          ...(tightOffsets.trimStartMs ? { trimStartMs: tightOffsets.trimStartMs } : {}),
          ...(tightOffsets.coverOffsetMs ? { coverOffsetMs: tightOffsets.coverOffsetMs } : {}),
        });
        coveredTargets.add(target.id);
        consumedHeads.add(next.id);
      }

      // 2b) 跨源 L-cut 兜底：前镜带对白尾音且存在尾段动作/姿态冲突证据 + 下一镜存在明显无词空头（>=600ms）+ 未被视觉否决；
      // 按真实原片实测，不因下镜 headMotion="active" 一票否决。
      const consumedMsByCandidate = new Map<string, number>();
      for (const cover of rawCovers) {
        const target = itemById.get(cover.targetId);
        if (target) {
          const trim = cover.trimStartMs ?? 0;
          const offset = cover.coverOffsetMs ?? trim;
          consumedMsByCandidate.set(cover.coverId, offset + ((target.endMs - target.startMs) - trim));
        }
      }
      for (const lCut of rawLCuts) {
        consumedMsByCandidate.set(lCut.toId, lCut.leadMs);
      }

      for (let i = 0; i < keptCandidates.length - 1; i++) {
        const from = keptCandidates[i]!;
        const to = keptCandidates[i + 1]!;
        if (
          coveredTargets.has(from.id)
          || coveredTargets.has(to.id)
          || lCutFroms.has(from.id)
          || consumedHeads.has(to.id)
        ) continue;
        if (from.slot === to.slot) continue;
        if (from.locked || from.requiredRange || to.locked || to.requiredRange) continue;
        if (!job.sources[from.slot]?.hasAudio) continue;
        const fromHasDialogue = Boolean(from.dialogue?.trim() || from.audioState === "speech");
        if (!fromHasDialogue) continue;
        const fromSpeechTail = from.craftSignals?.speechTailMs;
        if (fromSpeechTail !== undefined && fromSpeechTail > 900) continue;
        const fromRow = byId.get(from.id);
        const hasTailActionConflict =
          from.craftSignals?.tailMotion === "active"
          || Boolean(fromRow && BOUNDARY_ACTION_CLASH_CUE.test(fromRow.reason));
        if (!hasTailActionConflict) continue;
        if (visionReactionVeto.has(to.id)) continue;
        const toLeadIn = to.craftSignals?.speechLeadInMs;
        if (toLeadIn === undefined || toLeadIn < 600) continue;
        const fromAvail = (from.endMs - from.startMs) - (consumedMsByCandidate.get(from.id) ?? 0);
        const toDur = to.endMs - to.startMs;
        const maxLead = Math.min(
          900,
          Math.floor(toLeadIn / 50) * 50,
          Math.floor((fromAvail - MIN_MAIN_VISUAL_AFTER_LCUT_MS) / 50) * 50,
          Math.floor((toDur - MIN_NEXT_REMAINING_MS) / 50) * 50,
        );
        if (maxLead < 500) continue;
        const leadMs = maxLead >= 750 ? 750 : maxLead;
        rawLCuts.push({ fromId: from.id, toId: to.id, leadMs });
        lCutFroms.add(from.id);
        consumedHeads.add(to.id);
        consumedMsByCandidate.set(to.id, leadMs);
      }
    }

    const proposedAssembly: EditAssembly = {
      ...(rawLCuts.length ? { lCuts: rawLCuts } : {}),
      ...(rawCovers.length ? { covers: rawCovers } : {}),
      ...(rawFramings.length ? { framings: rawFramings } : {}),
    };
    const compiled = compileEditPlan(
      job.sources,
      items,
      finalOrder,
      isEditAssemblyEmpty(proposedAssembly) ? undefined : proposedAssembly,
      resolvedCanvas,
    );
    if (!isEditAssemblyEmpty(modelCraft) && !sameEditAssembly(modelCraft, compiled.appliedAssembly)) {
      // 仅记录模型显式请求被安全边界削减的情况，便于摘要诚实纠偏。
      const applied = compiled.appliedAssembly;
      const droppedLCut = (modelCraft?.lCuts?.length ?? 0) > (applied?.lCuts?.length ?? 0);
      const droppedCover = (modelCraft?.covers?.length ?? 0) > (applied?.covers?.length ?? 0);
      const droppedFraming = (modelCraft?.framings?.length ?? 0) > (applied?.framings?.length ?? 0);
      if (droppedLCut || droppedCover || droppedFraming) droppedModelCraft = true;
    }
    if (
      compiled.totalDurationMs <= Math.min(job.targetMs, MAX_COMPILED_DURATION_MS)
      && compiledPhysicalSegmentCount(compiled.segments) <= MAX_PHYSICAL_SEGMENTS
    ) {
      finalAssembly = compiled.appliedAssembly;
    } else if (endingExitRetainedId) {
      // 若兜底追加退场导致编译异常，回退退场追加并重新编译保底。
      finalOrder.pop();
      keep.delete(endingExitRetainedId);
      endingExitRetainedId = undefined;
      finalAssembly = compileEditPlan(
        job.sources,
        items,
        finalOrder,
        isEditAssemblyEmpty(proposedAssembly) ? undefined : proposedAssembly,
        resolvedCanvas,
      ).appliedAssembly;
    }
  }

  let finalSummary = narrative.summary;
  if (conservativelyRetained.size > 0) {
    finalSummary += `（无声画面精选证据不足，已按完整上下文保守保留 ${conservativelyRetained.size} 段含对白/不同原声的片段防断戏，可回听后手动删去或改选「画面+对白」联合精选。）`;
  }
  if (budgetDroppedDialogue.size > 0) {
    finalSummary += unpreservedWipedSlots.length > 0
      ? `（来源 ${unpreservedWipedSlots.join("、")} 整条含对白上下文受时长或段数上限未能保全，未单独补入孤立尾词，请在核对项或已删减中定位回听并按需恢复，或改选「画面+对白」联合精选。）`
      : `（另有 ${budgetDroppedDialogue.size} 段含独特对白/不同原声的片段受时长上限未能保全，请在核对项或已删减中定位回听并一键恢复。）`;
  }
  if (allowAssembly) {
    finalSummary = reconcileCraftSummary(finalSummary, finalAssembly, {
      droppedCraft: droppedModelCraft,
      endingExitRetained: Boolean(endingExitRetainedId),
    });
  } else if (finalSummary.length > 1000) {
    finalSummary = finalSummary.slice(0, 999) + "…";
  }

  return {
    semantic: true,
    ...(visual ? { semanticScope: includeDialogue ? "visual_and_dialogue" as const : "visual_only" as const } : {}),
    ...(finalAssembly ? { assembly: finalAssembly } : {}),
    order: finalOrder,
    summary: finalSummary,
    items: items.map(item => {
      const row = byId.get(item.id)!;
      const inKeep = keep.has(item.id);
      let reason = row.keep !== inKeep ? `全片调整${inKeep ? "保留" : "不选"}，局部判断：${row.reason}` : row.reason;
      let reviewHint = item.reviewHint;
      if (item.id === endingExitRetainedId) {
        reason = `片尾自然反应/退场留白，已保留作自然收尾（局部判断：${row.reason}）`;
      } else if (conservativelyRetained.has(item.id)) {
        reviewHint = item.reviewHint ?? "repeat";
        const splitNotice = item.audioState === "speech_unverified" && !item.dialogue?.trim()
          ? "该段含待核对对白/原声（未附对白摘录），"
          : "本地检出独特对白或不同原声，";
        reason = `无声画面精选拟删去，但${splitNotice}已保守保留防断戏；可回听后手动删去，或改选「画面+对白」联合精选。`;
      } else if (budgetDroppedDialogue.has(item.id)) {
        reviewHint = "fact";
        const splitNotice = item.audioState === "speech_unverified" && !item.dialogue?.trim()
          ? "该段含待核对对白/原声（未附对白摘录），"
          : "本地检出独特对白或不同原声，";
        reason = `无声画面精选未选，但${splitNotice}受时长或段数上限未能自动保留；请定位回听并按需一键恢复，或改选「画面+对白」联合精选。`;
      }
      // 实拍模式不把模型觉得“可能重要”（required）升级成用户永久必留（locked），保留独立标记供提示。
      const modelRecommended = visual && !item.locked && (required.has(item.id) || row.required);
      const { modelRecommended: _oldRec, ...baseItem } = item;
      return {
        ...baseItem,
        label: visual ? row.label : item.label,
        reason: reason.slice(0, 500),
        locked: visual ? item.locked : (item.locked || required.has(item.id) || row.required),
        ...(modelRecommended ? { modelRecommended: true } : {}),
        ...(reviewHint ? { reviewHint } : {}),
      };
    }),
  };
}
