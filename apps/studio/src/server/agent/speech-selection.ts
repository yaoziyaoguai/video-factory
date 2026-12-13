import type { EditCandidate, EditJob } from "../../shared/agent/generated/contracts.js";
import { coverageFor, sentenceGroups, goalRequirements, risksFor, searchText } from "../../shared/agent/edit-evidence.js";
import { cutCount } from "../../shared/agent/edit-selection.js";
import type { EditChoices } from "./edit-analysis.js";
import { AgentError } from "./errors.js";

type Group = { rows: EditCandidate[]; duration: number; cuts: number; mask: number; score: number; forced: boolean };
type Path = { group: Group; prior?: Path | undefined };
type State = { mask: number; duration: number; cuts: number; score: number; path?: Path };
const weight = (c: EditCandidate) => c.endMs - c.startMs;
function rank(a: State, b: State) {
  const count = (n: number) => { let k = 0; while (n) { n &= n - 1; k++; } return k; };
  return count(b.mask) - count(a.mask) || b.score - a.score || a.cuts - b.cuts || a.duration - b.duration;
}

// 小集合保留每种覆盖、耗时、物理段数与连续性下的最佳前缀。长片限制候选前缀数量。
function solve(groups: Group[], budget: number, required: number, shortest: boolean) {
  const limit = groups.length > 1000 ? 64 : groups.length > 60 ? 320 : 4096;
  let states: State[] = [{ mask: 0, duration: 0, cuts: 0, score: 0 }];
  let reserved = groups.reduce((ms, g) => ms + (g.forced ? g.duration : 0), 0);
  for (const group of groups) {
    if (group.forced) reserved -= group.duration;
    if (shortest && !group.mask && !group.forced) continue;
    const next = new Map<string, State>();
    const add = (state: State, connected: boolean) => {
      const key = [state.mask,state.duration,state.cuts,Number(connected)].join("/");
      const current = next.get(key);
      if (!current || current.score < state.score) next.set(key, state);
    };
    for (const state of states) {
      if (!group.forced) add(state, false);
      const prev = state.path?.group.rows.at(-1);
      const first = group.rows[0]!;
      const join = prev && prev.slot === first.slot && prev.endMs === first.startMs;
      const cuts = state.cuts + group.cuts - Number(Boolean(join));
      const duration = state.duration + group.duration;
      if (cuts > 24 || duration + reserved > budget) continue;
      const fresh = group.mask & ~state.mask;
      const score = state.score + (group.mask && !fresh ? -15 : group.score);
      add({ score, duration, cuts, mask: state.mask | group.mask, path: { group, prior: state.path } }, true);
    }
    states = Array.from(next.values());
    if (states.length > limit) states = states.sort(shortest ? (a,b) => a.mask === b.mask ? a.duration - b.duration : rank(a,b) : rank).slice(0, limit);
  }
  const best = shortest ? states.filter(s => s.mask === required).sort((a,b) => a.duration-b.duration || rank(a,b))[0] : states.sort(rank)[0];
  if (!best) return;
  const selection = [];
  for (let p = best.path; p; p = p.prior) selection.push(p.group);
  return { ...best, order: selection.reverse().flatMap(g => g.rows.map(c => c.id)), durationMs: best.duration };
}

export function speechSelection(job: EditJob, items: EditCandidate[], requirements = goalRequirements(job.sourceGoal ?? job.goal)): EditChoices {
  if (requirements.length > 12) throw new AgentError("INVALID_INPUT", "一次最多核对 12 项内容，请精简要求或分次选段。");
  const keep = new Set(items.filter(c => c.kind !== "pause" || c.locked).map(c => c.id));
  for (const c of items) {
    c.risks = risksFor(c);
    if (c.risks.length && !c.reviewHint) {
      c.reviewHint = c.risks.includes("low_confidence")
        ? "low_confidence"
        : c.risks.includes("correction")
          ? "correction"
          : "fact";
    }
    if (c.risks.includes("low_confidence") && !c.reason.includes("回听")) {
      c.reason = `听不清或可信度低（来源 ${c.slot + 1} · ${(c.startMs / 1000).toFixed(1)}–${(c.endMs / 1000).toFixed(1)} 秒），请先校字再更新依据 · ` + c.reason;
    }
    if (c.risks.includes("negation") && !c.reason.includes("否定")) c.reason = "核对否定、批准对象和条件 · " + c.reason;
    if (c.risks.includes("number") && !c.reason.includes("数字")) c.reason = "回听数字与单位 · " + c.reason;
    if (c.risks.includes("tail")) c.reason = "疑似尾音，回听相邻整句";
    c.reason = c.reason.slice(0, 500);
  }
  const coverage = coverageFor(items, [], requirements);
  const disputed = new Set(coverage.filter(c => c.state === "conflict").flatMap(c => c.candidates));
  const masks = new Map<string,number>();
  coverage.forEach(({candidates},i) => candidates.forEach(id => masks.set(id, (masks.get(id) ?? 0) | (1 << i))));
  const text = searchText(job.sourceGoal ?? job.goal);
  const terms = new Set(Array.from({ length: Math.max(0, text.length-1) }, (_,i) => text.slice(i,i+2)));
  const groups: Group[] = [];
  for (const rows of sentenceGroups(items, keep)) {
    const item = rows.at(-1)!;
    const label = searchText(rows.map(c => c.label).join(""));
    const mask = rows.reduce((m,c) => m | (masks.get(c.id) ?? 0), 0);
    const hits = Array.from({ length: label.length }, (_,i) => label.slice(i,i+2)).filter(term => terms.has(term)).length;
    const risks = new Set(rows.flatMap(c => c.risks ?? []));
    const score = requirements.length && requirements.some(r => /金额|批准|结论|条件|否定/.test(r)) ? (mask ? 10 + hits : -2)
      : (requirements.length && !hits && !risks.size && item.kind === "speech" && !/前提|结论/.test(label) ? -2 : 0) + hits * 8 + (risks.has("negation") ? 6 : 0) + (/结论|前提|建议/.test(label) ? 5 : 0)
        + (item.kind === "ambient" ? 4 : 1) - (risks.has("repeat") ? 3 : 0);
    groups.push({ rows, duration: rows.reduce((ms,c) => ms + weight(c), 0), cuts: cutCount(rows), mask,
      score: risks.has("correction") && !mask ? -10 : score, forced: rows.some(c => c.locked) });
  }
  const forced = groups.filter(g=>g.forced).flatMap(g=>g.rows);
  const full = groups.flatMap(g => g.rows);
  const fits = cutCount(full) <= 24 && full.reduce((ms,c)=>ms+weight(c),0) <= job.targetMs;
  // 自动稿需同时容下同一事项的不同说法，留给用户回听。
  const disputedGroup = (group: Group) => group.rows.some(c => disputed.has(c.id));
  const allEvidence = disputed.size ? groups.map(g => disputedGroup(g) ? { ...g, forced: true } : g) : groups;
  const targetOptions = () => {
    const withEvidence = solve(allEvidence, job.targetMs, 0, false);
    if (!disputed.size || groups.some(g => g.forced && disputedGroup(g))) return withEvidence;
    const without = solve(groups.filter(g => !disputedGroup(g)), job.targetMs, 0, false);
    return !withEvidence || (without && rank(without, withEvidence) < 0) ? without : withEvidence;
  };
  const withinBudget = fits ? full.map(c=>c.id) : targetOptions()?.order ?? forced.map(c=>c.id);
  const best = requirements.length ? solve(allEvidence,120000,(1 << requirements.length)-1,true) : undefined;
  const complete = best && { order: best.order, durationMs: best.durationMs };
  // 明确要求去掉闲聊时，能完整覆盖的最短组合优先，不为凑满预算塞回闲聊。
  const trimChatter = /只保留|(?:去掉|删掉?|剪掉?|省去|剔除|跳过).{0,8}(?:闲聊|寒暄|废话|题外话)/u.test(text)
    && !/(?:不|别|勿).{0,4}(?:去掉|删|剪|省去|剔除|跳过|只保留)/u.test(text);
  const concise = trimChatter && complete && complete.durationMs <= job.targetMs;
  const target = concise ? complete.order : withinBudget;
  // 老版本把取舍状态写进了理由。重新选段时以当前顺序为准。
  for (const item of items) item.reason = item.reason.replace(/^时长取舍，可恢复 · /u, "");
  return { items, order: target, semantic: false, variant: "target", budgetMs: job.targetMs,
    coverage: coverageFor(items, target, requirements), ...(complete ? { complete } : {}),
    summary: !target.length ? "目标内无法保留完整语句，请调整时长或恢复整句。" :
      concise ? "按核对事项保留完整原句，请回听确认是否漏掉上下文。" :
      fits ? "按词时间与静音初选，请回听强调和停顿。" : "按完整句和目标线索初选，尚未核实原声。请核对删减与上下文。" };
}
