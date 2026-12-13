import type { EditCandidate, EditJob, EditJudgments, EditNarrative, ModelBinding } from "../../shared/agent/generated/contracts.js";
import { dependencyIssue, sentenceGroups } from "../../shared/agent/edit-evidence.js";
import { type EditChoices } from "./edit-analysis.js";
import { batchSize, cutCount, maxBatches, type HighlightsContentScope } from "../../shared/agent/edit-selection.js";
import { AgentError } from "./errors.js";
import { scenePosters } from "./media-probe.js";
import { validatorFor } from "./validate.js";

export type JudgeEdit = (model: ModelBinding, brief: string, images: Buffer[], signal: AbortSignal, beforeTransfer?: () => void) => Promise<string>;
export interface JudgeSelectionOptions {
  contentScope?: HighlightsContentScope;
}

type JudgeResult = { EditJudgments: EditJudgments; EditNarrative: EditNarrative };
function decode<K extends keyof JudgeResult>(schema: K, raw: string): JudgeResult[K] {
  let data: unknown;
  try { data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new AgentError("INVALID_INPUT", "模型未给出完整的结构化判断，原选段未变。");
  }
  // 未入选的片段没有成片位置。只兼容模型显式返回的空位置，缺字段、必留项和入选项仍走严格校验。
  if (schema === "EditJudgments" && Array.isArray(data)) {
    for (const row of data) {
      if (row?.keep === false && row.required === false && row.position === null) row.position = 0;
    }
  }
  if (!validatorFor(schema)(data).ok) throw new AgentError("INVALID_INPUT", "内容判断缺少选段依据，原选段未变。");
  return data as JudgeResult[K];
}

const instructions = `逐条判断候选，只输出 JSON 数组。每个输入 id 恰出现一次，保留与舍弃的每一行都必须包含以下六个字段，不可多、少或填 null。示例 [{"id":"原编号A","label":"集合地点","reason":"交代用户要求的地点","keep":true,"required":true,"position":1},{"id":"原编号B","label":"重复语","reason":"不含新增信息","keep":false,"required":false,"position":0}]。id 原样照抄，label 用 1–180 字概括，reason 用 1–420 字说明依据。keep 和 required 只能用布尔值。position 必须是整数，未入选一律填 0，入选从 1 开始按成片顺序编号且不能重复。locked 必须保留。required 仅表示用户明确必留或维持该事实不可缺少的上下文。不能改写台词或虚构未见动作。以目标和时长为准，按完整句意或完整动作选择相邻区间，不删否定、金额、条件或关键结论来缩短。口误、重复和冗余是待核对候选；不要删掉强调、笑声和刻意留白。构图、主体、叙事、景别和内容多样性优先于运动强度；安静的风景也可入选。时长是上限，不得为体现剪辑而固定删去一半；没有足够删减依据时保留并注明待核对。面向用户的 label 和 reason 用人能读懂的描述（如「来源 1 · 0–6 秒」），不要写入 v2-12000 这类内部编号。`;
const visualOnlyNote = "每个画面候选仅提供首、中、尾三个无声代理帧，未附原声或转写，严禁声称已听清对白或声音；请在 label 和 reason 写清景别、主体与具体动作以便跨批识别同一动作；若候选带有 distinctAudio=true 或 audioState 为 speech/speech_unverified，说明本地检出独特对白或不同原声、无声看图证据不足，严禁仅凭动作近似删光该源素材的对白镜头；画面近似但含原声的镜头请标明「可能重复，待核对」，不要武断删去。";
const visualAndDialogueNote =
  "每个画面候选提供首、中、尾三个代理帧，以及用户在本次授权范围内提供的本地识音对白摘录（dialogue，无原始音轨与文件名）。"
  + "请结合画面动作与对白内容判断剧情铺垫、接话因果与重复重拍：在既有 reason 中简写该段开始与结束时的姿态、位置及手中关键物件变化（仅写代理帧实际可见内容，不编造未见画面或摘录外台词），供整片核对衔接。"
  + "取舍时同时比较相邻段的起止姿态、同源中间删段缺口与跨素材重复动作：能兼顾时优先去掉无对白重复动作、动作与对白均重复的 NG 重拍或长静止拖尾；"
  + "声画绑定无法两全时，以用户明示必留（locked）与关键问答、铺垫和接话对白优先，绝不可仅因动作相似误删独特对白；非关键短尾句结合创作目标与画面连续性权衡取舍。"
  + "仅在确实存在为保对白而保留的重复动作、同源跳切或证据不足无法判断时，在 reason 如实提示风险与对应片段时段并将未知处标为待核对，无冲突时不虚报；未消除风险时不得宣称重复动作已全部去掉。"
  + "对识音存疑（reviewHint=low_confidence）或 audioState=speech_unverified 且无 dialogue 摘录的片段注明待回听核对，不可因缺少对白摘录而武断删去整条来源。"
  + "为保护隐私，label、reason 和 summary 只概括姿态动作与剧情作用（如「铺垫镜头」「回应接话」），不要逐字抄录原始对白。";
const visualAndDialogueComposeNote =
  "整片统筹基于本次授权范围的 times（含来源序号、起止时码与对白摘录，无原始音轨与文件名）与各批局部判断 results（含各段起止姿态与关键物件变化），不编造未见画面或摘录外台词。"
  + "排序与去重时须同时比较相邻段的起止姿态、同源中间删段造成的缺口跳切与跨素材重复动作：能兼顾时压缩重复动作与长静止拖尾；"
  + "声画绑定无法两全时，以用户明示必留（locked）和关键问答、前后因果对白优先，绝不可因动作近似删去独特对白；对非关键尾句须结合创作目标与画面连续性权衡取舍，避免为非关键尾句留下明显同源跳切或物件突现。"
  + "对 reviewHint=low_confidence 或 audioState=speech_unverified 且无 dialogue 摘录的片段不可武断删光整条来源。"
  + "仅在确实存在残留重复动作、同源跳切、姿态衔接风险或无法判断时，在 summary 如实提示风险与对应片段时段，未知处明确标为待核对，无冲突时不虚报；未消除风险时严禁宣称「重复动作已全部去掉」或「衔接完全无跳切」，且不要逐字抄录原始对白。";
const grouping = "together 每组编号必须全部不选或全部连续入选并保持组内原序，不得只留半句。时长是上限，不用凑满；删去闲聊时优先保留直接表达目标的内容。";
const compose = `通读全部候选摘要和局部判断。按创作目标、必留项、完整动作和上下文确定全片顺序，识别并去掉跨批重复动作或重复内容，尽量不超过 targetMs；不能通过截半句话、丢失必要结论或固定裁半来达标。summary 用人能读懂的来源描述（如「来源 1 · 0–6 秒」），不要输出 v2-12000 这类内部编号；若无足够删减依据请明确说明「初筛全部保留」或「可能重复，待核对」。只输出 JSON 对象 {"order":["入选编号"],"required":["必须保留的入选编号"],"summary":"整体取舍和未满足的限制"}。`;

const NEUTRAL_SCENE_LABEL = /^(?:分割片段 · )?(?:镜头|尾镜) \d+$/u;

function visualSafeLabel(item: EditCandidate, fallbackIndex: number): string {
  // 防止前次「画面+对白」模型改写过的 label 在后续「仅画面」授权请求中旁路带出对白。
  if (NEUTRAL_SCENE_LABEL.test(item.label)) return item.label;
  return item.reason.includes("长静止尾镜") ? `尾镜 ${fallbackIndex + 1}` : `镜头 ${fallbackIndex + 1}`;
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
  const size = batchSize(job.mode);
  const batches = Math.ceil(items.length / size);
  if (batches > maxBatches) throw new AgentError("INVALID_INPUT", "候选超过本次许可的分析上限，请缩小素材范围。没有发起模型请求。");
  // 只从本次授权范围计算前后文，局部判断和跨批整理都要知道哪些话不能拆开。
  const together = visual ? [] : sentenceGroups(items, new Set()).filter(rows => rows.length > 1).map(rows => rows.map(c => c.id));
  // 严格只发送 job.goal 与 targetMs，绝不暗发 job.sourceGoal、原文件名或原始音视频。
  const goal = { goal: job.goal, targetMs: job.targetMs };
  const batchVisualNote = includeDialogue ? visualAndDialogueNote : visualOnlyNote;
  const composeVisualNote = includeDialogue ? visualAndDialogueComposeNote : visualOnlyNote;
  const results: EditJudgments[number][] = [];
  for (let index = 0; index < batches; index++) {
    signal.throwIfAborted();
    const batch = items.slice(index * size, (index + 1) * size);
    progress(`判断${visual ? (includeDialogue ? "镜头与对白" : "镜头") : "口播"}内容 · 第 ${index + 1}/${batches} 批`);
    const images: Buffer[] = [];
    if (visual) for (const item of batch) {
      const margin = Math.min(250, Math.floor((item.endMs - item.startMs) / 4));
      const path = file(item.slot);
      images.push(...await scenePosters(path, [item.startMs + margin, item.frameMs!, item.endMs - Math.max(1,margin)], signal));
    }
    // 实拍默认严格不外发对白文字、原声音轨或文件名；仅当用户显式授权 visual_and_dialogue 时附带范围内本地对白摘录。
    const candidates = batch.map((item, batchIdx) => {
      const { id, slot, startMs, endMs, label, kind, quality, duplicateOf, locked, reviewHint, audioState, distinctAudio, dialogue } = item;
      return {
        id,
        slot,
        sourceIndex: slot + 1,
        startMs,
        endMs,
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
        ...(reviewHint ? { reviewHint } : {}),
      };
    });
    const expected = new Set(batch.map(c => c.id));
    const links = together.map(ids => ids.filter(id => expected.has(id))).filter(ids => ids.length > 1);
    const input = { ...goal, ...(links.length ? { together: links } : {}), batches, candidates };
    const prompt = instructions + (visual ? batchVisualNote : "") + (links.length ? grouping : "") + "\n" + JSON.stringify(input);
    const raw = await judge(binding, prompt, images, signal);
    const rows = decode("EditJudgments", raw);
    if (rows.length !== batch.length || rows.some(c => !expected.delete(c.id)))
      throw new AgentError("INVALID_INPUT", "内容判断跳过或重复了原片区间，原选段未变。");
    if (rows.some(c => !c.label.trim() || !c.reason.trim() || ((c.keep || c.required) && c.position < 1)))
      throw new AgentError("INVALID_INPUT", "模型缺少有效的选段理由或入选顺序，原选段未变。");
    results.push(...rows);
  }
  let narrative: EditNarrative;
  if (batches === 1) {
    const selected = results.filter(c => c.keep || c.required).sort((a, b) => a.position - b.position);
    if (!selected.length) throw new AgentError("INVALID_INPUT", "没有找到符合目标的完整内容，请检查原片或调整目标。");
    if (selected.some((row, i) => selected[i - 1]?.position === row.position))
      throw new AgentError("INVALID_INPUT", "模型给出的选段顺序冲突，原选段未变。");
    narrative = { order: selected.map(c => c.id) as EditNarrative["order"], required: results.filter(c => c.required).map(c => c.id), summary: "已按目标核对全部候选，请回看剪点和必留内容。" };
  } else {
    signal.throwIfAborted();
    progress(includeDialogue ? "核对跨段对白连贯、重复动作和顺序" : "核对跨段重复、动作和先后顺序");
    const times = items.map(({ id, slot, startMs, endMs, locked, duplicateOf, reviewHint, audioState, distinctAudio, dialogue }) => ({
      id,
      slot,
      sourceIndex: slot + 1,
      startMs,
      endMs,
      locked,
      ...(visual && audioState ? { audioState } : {}),
      ...(visual && distinctAudio ? { distinctAudio: true } : {}),
      ...(includeDialogue && dialogue ? { dialogue } : {}),
      ...(duplicateOf ? { duplicateOf } : {}),
      ...(reviewHint ? { reviewHint } : {}),
    }));
    const raw = await judge(binding, compose + (visual ? composeVisualNote : "") + (together.length ? grouping : "") + "\n" + JSON.stringify({ ...goal, ...(together.length ? { together } : {}), times, results }), [], signal);
    narrative = decode("EditNarrative", raw);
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
    const isStaticTail = (c: EditCandidate) => c.reason.includes("长静止尾镜");
    const hasLocalDialogueEvidence = (c: EditCandidate) =>
      !c.duplicateOf
      && !isStaticTail(c)
      && (Boolean(c.dialogue?.trim())
        || c.audioState === "speech"
        || c.audioState === "speech_unverified");
    const hasAnyAudioEvidence = (c: EditCandidate) =>
      !c.duplicateOf
      && !isStaticTail(c)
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
        .filter(c => !c.duplicateOf && !isStaticTail(c) && !keep.has(c.id));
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
        if (usedMs + unitDuration <= job.targetMs && cutCount(nextRows) <= 24) {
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

  let finalSummary = narrative.summary;
  if (conservativelyRetained.size > 0) {
    finalSummary += `（无声画面精选证据不足，已按完整上下文保守保留 ${conservativelyRetained.size} 段含对白/不同原声的片段防断戏，可回听后手动删去或改选「画面+对白」联合精选。）`;
  }
  if (budgetDroppedDialogue.size > 0) {
    finalSummary += unpreservedWipedSlots.length > 0
      ? `（来源 ${unpreservedWipedSlots.join("、")} 整条含对白上下文受时长或段数上限未能保全，未单独补入孤立尾词，请在核对项或已删减中定位回听并按需恢复，或改选「画面+对白」联合精选。）`
      : `（另有 ${budgetDroppedDialogue.size} 段含独特对白/不同原声的片段受时长上限未能保全，请在核对项或已删减中定位回听并一键恢复。）`;
  }
  if (finalSummary.length > 1000) finalSummary = finalSummary.slice(0, 999) + "…";

  return {
    semantic: true,
    ...(visual ? { semanticScope: includeDialogue ? "visual_and_dialogue" as const : "visual_only" as const } : {}),
    order: finalOrder,
    summary: finalSummary,
    items: items.map(item => {
      const row = byId.get(item.id)!;
      const inKeep = keep.has(item.id);
      let reason = row.keep !== inKeep ? `全片调整${inKeep ? "保留" : "不选"}，局部判断：${row.reason}` : row.reason;
      let reviewHint = item.reviewHint;
      if (conservativelyRetained.has(item.id)) {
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
