import type { EditCandidate, EditJob, EditJudgments, EditNarrative, ModelBinding } from "../../shared/agent/generated/contracts.js";
import { dependencyIssue, sentenceGroups } from "../../shared/agent/edit-evidence.js";
import { type EditChoices } from "./edit-analysis.js";
import { batchSize, maxBatches } from "../../shared/agent/edit-selection.js";
import { AgentError } from "./errors.js";
import { scenePosters } from "./media-probe.js";
import { validatorFor } from "./validate.js";

export type JudgeEdit = (model: ModelBinding, brief: string, images: Buffer[], signal: AbortSignal, beforeTransfer?: () => void) => Promise<string>;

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
const visualOnlyNote = "每个画面候选仅提供首、中、尾三个无声代理帧，未附原声或转写，严禁声称已听清对白或声音；请在 label 和 reason 写清景别、主体与具体动作以便跨批识别同一动作；画面近似但含原声的镜头请标明「可能重复，待核对」，不要武断删去。";
const grouping = "together 每组编号必须全部不选或全部连续入选并保持组内原序，不得只留半句。时长是上限，不用凑满；删去闲聊时优先保留直接表达目标的内容。";
const compose = `通读全部候选摘要和局部判断。按创作目标、必留项、完整动作和上下文确定全片顺序，识别并去掉跨批重复动作或重复内容，尽量不超过 targetMs；不能通过截半句话、丢失必要结论或固定裁半来达标。summary 用人能读懂的来源描述（如「来源 1 · 0–6 秒」），不要输出 v2-12000 这类内部编号；若无足够删减依据请明确说明「初筛全部保留」或「可能重复，待核对」。只输出 JSON 对象 {"order":["入选编号"],"required":["必须保留的入选编号"],"summary":"整体取舍和未满足的限制"}。`;

export async function judgeSelection(job: EditJob, items: EditCandidate[], binding: ModelBinding, judge: JudgeEdit,
  file: (slot: number) => string, progress: (stage: string) => void, signal: AbortSignal): Promise<EditChoices> {
  const visual = job.mode === "highlights";
  const size = batchSize(job.mode);
  const batches = Math.ceil(items.length / size);
  if (batches > maxBatches) throw new AgentError("INVALID_INPUT", "候选超过本次许可的分析上限，请缩小素材范围。没有发起模型请求。");
  // 只从本次授权范围计算前后文，局部判断和跨批整理都要知道哪些话不能拆开。
  const together = visual ? [] : sentenceGroups(items, new Set()).filter(rows => rows.length > 1).map(rows => rows.map(c => c.id));
  const goal = { goal: job.goal, targetMs: job.targetMs };
  const results: EditJudgments[number][] = [];
  for (let index = 0; index < batches; index++) {
    signal.throwIfAborted();
    const batch = items.slice(index * size, (index + 1) * size);
    progress(`判断${visual ? "镜头" : "口播"}内容 · 第 ${index + 1}/${batches} 批`);
    const images: Buffer[] = [];
    if (visual) for (const item of batch) {
      const margin = Math.min(250, Math.floor((item.endMs - item.startMs) / 4));
      const path = file(item.slot);
      images.push(...await scenePosters(path, [item.startMs + margin, item.frameMs!, item.endMs - Math.max(1,margin)], signal));
    }
    // 实拍模式严格不外发原声音轨、转写文字或文件名，仅传结构化序号、时间窗与已获授权代理帧。
    const candidates = batch.map(({ id, slot, startMs, endMs, label, kind, quality, duplicateOf, locked, reviewHint }) =>
      ({
        id,
        slot,
        sourceIndex: slot + 1,
        startMs,
        endMs,
        label,
        kind,
        quality,
        duplicateOf,
        locked,
        hasAudio: job.sources[slot]!.hasAudio,
        ...(reviewHint ? { reviewHint } : {}),
      }));
    const expected = new Set(batch.map(c => c.id));
    const links = together.map(ids => ids.filter(id => expected.has(id))).filter(ids => ids.length > 1);
    const input = { ...goal, ...(links.length ? { together: links } : {}), batches, candidates };
    const prompt = instructions + (visual ? visualOnlyNote : "") + (links.length ? grouping : "") + "\n" + JSON.stringify(input);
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
    progress("核对跨段重复、动作和先后顺序");
    const times = items.map(({ id, slot, startMs, endMs, locked, duplicateOf, reviewHint }) => ({
      id,
      slot,
      sourceIndex: slot + 1,
      startMs,
      endMs,
      locked,
      ...(duplicateOf ? { duplicateOf } : {}),
      ...(reviewHint ? { reviewHint } : {}),
    }));
    const raw = await judge(binding, compose + (visual ? visualOnlyNote : "") + (together.length ? grouping : "") + "\n" + JSON.stringify({ ...goal, ...(together.length ? { together } : {}), times, results }), [], signal);
    narrative = decode("EditNarrative", raw);
  }
  const byId = new Map(results.map(c => [c.id, c]));
  const keep = new Set(narrative.order), required = new Set(narrative.required);
  if (keep.size !== narrative.order.length || narrative.order.some(id => !byId.has(id)) || narrative.required.some(id => !keep.has(id))
      || items.some(c => (c.locked || byId.get(c.id)!.required) && !keep.has(c.id)))
    throw new AgentError("INVALID_INPUT", "模型遗漏了必留片段或给出未知的剪点，原选段未变。");
  if (!visual) {
    const problem = dependencyIssue(items, narrative.order);
    if (problem) throw new AgentError("INVALID_INPUT", problem);
  }
  return { semantic: true, order: narrative.order, summary: narrative.summary, items: items.map(item => {
    const row = byId.get(item.id)!;
    const reason = row.keep !== keep.has(item.id) ? `全片调整${keep.has(item.id) ? "保留" : "不选"}，局部判断：${row.reason}` : row.reason;
    return { ...item, label: visual ? row.label : item.label, reason: reason.slice(0, 500), locked: item.locked || required.has(item.id) || row.required };
  }) };
}
