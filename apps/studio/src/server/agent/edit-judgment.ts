import type { EditCandidate, EditJob, EditJudgments, EditNarrative, ModelBinding } from "../../shared/agent/generated/contracts.js";
import { dependencyIssue } from "../../shared/agent/edit-evidence.js";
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
  if (!validatorFor(schema)(data).ok) throw new AgentError("INVALID_INPUT", "内容判断缺少选段依据，原选段未变。");
  return data as JudgeResult[K];
}

const instructions = `逐条判断候选，输出 JSON 数组，每个输入 id 恰出现一次。格式 [{"id":"原编号","label":"内容简述","reason":"具体入选或不选原因","keep":true,"required":false,"position":1}]。position 是从 1 开始的成片顺序。required 仅表示用户明确必留或维持该事实不可缺少的上下文。不能改写台词或虚构未见动作。以目标和时长为准，按完整句意或完整动作选择相邻区间，不删否定、金额、条件或关键结论来缩短。口误、重复和冗余是待核对候选；不要删掉强调、笑声和刻意留白。构图、主体、叙事、景别和内容多样性优先于运动强度；安静的风景也可入选。每个画面候选按原顺序附首、中、尾三个代理帧。`;
const compose = `通读全部候选摘要和局部判断。按创作目标、必留项、完整动作和上下文确定全片顺序，去掉跨批重复，尽量不超过 targetMs；不能通过截半句话或丢失必要结论来达标。只输出 JSON 对象 {"order":["入选编号"],"required":["必须保留的入选编号"],"summary":"整体取舍和未满足的限制"}。`;

export async function judgeSelection(job: EditJob, items: EditCandidate[], binding: ModelBinding, judge: JudgeEdit,
  file: (slot: number) => string, progress: (stage: string) => void, signal: AbortSignal): Promise<EditChoices> {
  const visual = job.mode === "highlights";
  const size = batchSize(job.mode);
  const batches = Math.ceil(items.length / size);
  if (batches > maxBatches) throw new AgentError("INVALID_INPUT", "候选超过本次许可的分析上限，请缩小素材范围。没有发起模型请求。");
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
    const candidates = batch.map(({ id, slot, startMs, endMs, label, kind, quality, duplicateOf, locked }) =>
      ({ id, slot, startMs, endMs, label, kind, quality, duplicateOf, locked, hasAudio: job.sources[slot]!.hasAudio }));
    const raw = await judge(binding, instructions + "\n" + JSON.stringify({ ...goal, batches, candidates }), images, signal);
    const rows = decode("EditJudgments", raw);
    const expected = new Set(batch.map(c => c.id));
    if (rows.length !== batch.length || rows.some(c => !expected.delete(c.id)))
      throw new AgentError("INVALID_INPUT", "内容判断跳过或重复了原片区间，原选段未变。");
    results.push(...rows);
  }
  let narrative: EditNarrative;
  if (batches === 1) {
    const selected = results.filter(c => c.keep || c.required).sort((a, b) => a.position - b.position);
    if (!selected.length) throw new AgentError("INVALID_INPUT", "没有找到符合目标的完整内容，请检查原片或调整目标。");
    if (selected.some((row, i) => row.position < 1 || selected[i - 1]?.position === row.position))
      throw new AgentError("INVALID_INPUT", "模型给出的选段顺序冲突，原选段未变。");
    narrative = { order: selected.map(c => c.id) as EditNarrative["order"], required: results.filter(c => c.required).map(c => c.id), summary: "已按目标核对全部候选，请回看剪点和必留内容。" };
  } else {
    signal.throwIfAborted();
    progress("核对跨段重复、动作和先后顺序");
    const times = items.map(({ id, slot, startMs, endMs, locked }) => ({ id, slot, startMs, endMs, locked }));
    const raw = await judge(binding, compose + "\n" + JSON.stringify({ ...goal, times, results }), [], signal);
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
