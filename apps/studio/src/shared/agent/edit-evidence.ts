import type { EditCandidate, EditDecision } from "./generated/contracts.js";

type Risk = NonNullable<EditCandidate["risks"]>[number];
const traditional: Record<string, string> = {
  還:"还",沒:"没",準:"准",復:"复",環:"环",額:"额",價:"价",錢:"钱",結:"结",論:"论",後:"后",試:"试",範:"范",圍:"围",線:"线",對:"对",錯:"错",說:"说",請:"请",萬:"万",億:"亿",決:"决",應:"应",當:"当",並:"并",確:"确",單:"单",條:"条",許:"许",議:"议",
};
// 归一只供检索，不能把机转数字或谐音直接改成事实。
export const searchText = (text: string) => Array.from(text.normalize("NFKC").toLowerCase(), c => traditional[c] ?? c)
  .join("").replace(/(?<=\d)\.(?=\d)/gu, "点").replace(/[\p{P}\s]/gu, "").replace(/[〇零]/gu, "0").replace(/两(?=[百千万])/gu,"二")
  .replace(/[一二三四五六七八九十百千0]+(?=(?:美|欧|港)?元|块|万|亿|点)/gu, searchAmount);

// 只转换可无歧义解析的万以内中文数词。遇到“一千二”这类口语保留待听原词。
function searchAmount(raw: string) {
  if (!/[十百千]/u.test(raw)) return raw;
  let sum = 0, digit = 0, previous = 10000;
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
  for (const c of raw) {
    const unit = units[c];
    if (unit) {
      if (unit >= previous || (!digit && !(unit === 10 && !sum))) return raw;
      sum += (digit || 1) * unit;
      previous = unit;
      digit = 0;
    } else {
      if (digit) return raw;
      digit = "0一二三四五六七八九".indexOf(c);
    }
  }
  if (digit && previous > 10 && !raw.includes("0")) return raw;
  return String(sum + digit);
}
const correction = /说错|不对|重来|我是说|更正|口误/;
const negative = /不|未|没有|没|别|禁止|不能|尚无|勿|并非|绝非|暂缓|取消|拒绝|不行|不可|尚未/;
const number = /[0-9一二三四五六七八九十百千万亿]/;
const condition = /如果|只有|除非|必须|条件|前提|才能|才可以|否则|方可/;
const payment = /批准|审批|核准|同意付|同意拨|获批|未批|已批|拒付|批复|暂缓付款|不予批准/;
const amount = /金额|价格|费用|价款|总价|预算|报价|经费|[元块]|人民币|美元|欧元|港币/;
const conclusion = /结论|总之|所以|因此|最后|建议|试用|上线|决定/;
const unclearSpeech = /[（(\[]?听不清[）)\]]?|^…+$|^\?+$|^？+$/u;
export function risksFor(item: EditCandidate): Risk[] {
  if (item.kind !== "speech") return [];
  const label = searchText(item.label);
  const risks = new Set<Risk>(item.reviewHint ? [item.reviewHint] : []);
  if (unclearSpeech.test(item.label.trim())) risks.add("low_confidence");
  if (correction.test(label)) risks.add("correction");
  if (negative.test(label) || payment.test(label)) risks.add("negation");
  if (number.test(label)) risks.add("number");
  if (condition.test(label)) risks.add("condition");
  if (conclusion.test(label)) risks.add("fact");
  // 识音有时把同一尾音拆成多个低可信字。按声段时长保护，不能只数字数。
  if (label.length < 2 || item.label.includes("无独立词")
      || (item.reviewHint === "low_confidence" && item.endMs - item.startMs < 700)) risks.add("tail");
  return [...risks];
}

export function goalRequirements(goal: string) {
  const requirements = new Set<string>();
  // 先保留指令边界，再归一每个事项。删减目标和时长不能成为内容必留项。
  for (const clause of goal.split(/[，,。！？!?；;\n]/u)) {
    const request = clause.replace(/(?:不要|别|不能)(?:删掉?|去掉|剪掉|漏掉?)/gu, "保留");
    const parts = request.split(/(?:去掉|删掉?|剪掉|不(?:要|用|需要)?(?:再)?(?:提及?|保留|讲)|别(?:提|讲))/u);
    const positive = parts[0]!;
    const explicit = positive.match(/(?:突出|务必保留|必须保留|讲清楚?|重点是|保留(?=.+[、和]))(.+)/u)?.[1];
    for (const subject of (explicit ?? positive).split(/、|以及|和/u)) {
      const text = searchText(subject).replace(/预算(?:为|是|约)?[\d零一二三四五六七八九十百点]+(?:秒|分钟|分|s\b)/gu, "");
      const labels: string[] = [];
      if (/金额|价款|价格|费用|总价|多少钱|预算/.test(text)) labels.push("最终金额");
      if (/批准|审批|获批|是否付款|付款状态/.test(text)) labels.push("付款批准状态");
      if (/结论|能否上线|能不能上线|试用限制/.test(text)) labels.push("结论");
      if (/否定/.test(text)) labels.push("否定");
      if (/条件|前提/.test(text)) labels.push("条件");
      if (explicit && !labels.length && text.length >= 2 && subject.trim().length <= 80 &&
          !/原声|字幕|停顿|片头|片尾|时长|秒|分钟|画幅|比例|剪辑/.test(text)) labels.push(subject.trim());
      for (const label of labels) requirements.add(label);
    }
  }
  // 延续原有事项的核对顺序，自定义事项按用户给出的顺序排列。
  const priority = ["最终金额", "付款批准状态", "结论", "否定", "条件"];
  return [...priority.filter(key => requirements.has(key)), ...[...requirements].filter(key => !priority.includes(key))];
}

function relevance(requirement: string, text: string) {
  if (requirement === "最终金额") {
    if (!number.test(text) || !amount.test(text)) return 0;
    return /准确|实际|最终|正确|应为|更正/.test(text) ? 4 : /金额|费用|价格|价款|总价/.test(text) ? 3 : /预算/.test(text) ? 2 : 1;
  }
  if (requirement === "付款批准状态") {
    if (payment.test(text)) return 2;
    if (negative.test(text) && /付款|支付|打款|放款/.test(text)) return 2;
    return /付款|支付|打款|放款/.test(text) ? 1 : 0;
  }
  if (requirement === "结论") return /结论|总之|试用|上线/.test(text) ? 2 : Number(conclusion.test(text));
  if (requirement === "否定") return Number(negative.test(text));
  if (requirement === "条件") return Number(condition.test(text));
  const query = searchText(requirement);
  if (!query) return 0;
  // 类别词不一定在原句里出现。这里只定位明确的携带提醒，不能把“上次带了…”当成本次要求。
  if (/^(?:(?:要|需要?|应该|必须|务必)?(?:携带|带上?|准备|自备)的?(?:物品|装备|东西|用品)|必备(?:物品|装备|用品))$/u.test(query)) {
    return Number(/^(?:大家|各位|出发前|当天)?(?:请|记得|别忘了|务必|需要|必须|要)(?:大家)?(?:随身)?(?:带上?|携带|自备).+/u.test(text));
  }
  if (/^\d/u.test(query)) {
    for (let i = text.indexOf(query); i !== -1; i = text.indexOf(query, i + 1)) {
      if (i && /[\d点]/u.test(text[i-1]!)) continue;
      if (/\d$/u.test(query) && /[\d点]/u.test(text[i+query.length] ?? "")) continue;
      return 1;
    }
    return 0;
  }
  return Number(text.includes(query));
}

export function coverageFor(items: EditCandidate[], order: readonly string[], requirements: string[]): NonNullable<EditDecision["coverage"]> {
  const kept = new Set(order);
  const spoken = items.filter(item => item.kind === "speech").map(item => ({ item, text: searchText(item.label) }));
  return requirements.map(requirement => {
    const scores = spoken.map(({ text }) => relevance(requirement, text));
    const best = Math.max(0, ...scores);
    const matches = spoken.filter((_, i) => best && scores[i] === best);
    const selected = matches.filter(({ item }) => kept.has(item.id));
    // 同一审批的不同表述可能是更正或低声误识，不能凭机器转写判定哪句作废。
    const conflict = (requirement === "付款批准状态" && new Set(matches.map(({ text }) => text)).size > 1)
      || (requirement === "最终金额" && new Set(matches.map(({ text }) =>
        text.match(/[\d一二三四五六七八九十百千万亿点]+(?:美|欧|港)?[元块]/gu)?.join("/") ?? text)).size > 1);
    return { requirement, candidates: matches.map(m => m.item.id),
      state: !matches.length ? "missing" : conflict ? "conflict" : !selected.length ? "omitted" : "review" };
  });
}

export function dependsOn(prev: EditCandidate, next: EditCandidate) {
  if (prev.slot !== next.slot) return false;
  if (prev.sentence && prev.sentence === next.sentence) return true;
  const text = searchText(prev.label);
  if (/并不$|没有$|不能$|不可$|不可以$|并未$|暂不$|还没$|还没有$|绝非$|只有$|并非$|不是$|除非$|如果$|尚未$|前提是$|金额是$|但是$|不过$|然而$|千万别$|绝对不$/.test(text)) return true;
  if (risksFor(next).includes("tail") && prev.endMs === next.startMs && next.endMs - next.startMs < 700) return true;
  if (/[。！？.!?][”’"']?\s*$/u.test(prev.label)) return false;
  if (correction.test(text) || /^(请注意|哈哈+|嗯+|呃+)$/.test(text)) return false;
  if (
    payment.test(text) &&
    next.startMs - prev.endMs >= 800 &&
    !/[，,、]$/.test(prev.label.trim()) &&
    !/^(?:才能|才可以|否则|方可)/.test(searchText(next.label))
  ) return false;
  return true;
}

// 同句的无锚尾音可能落在原先标作静音的行上，不能随停顿一起滤掉。
export function sentenceGroups(items: EditCandidate[], kept: ReadonlySet<string>) {
  const linked = new Set<number>();
  let previous = -1;
  for (const [i, item] of items.entries()) {
    if (item.sentence && item.sentence === items[i-1]?.sentence && item.slot === items[i-1]?.slot) linked.add(i);
    if (item.kind !== "speech") continue;
    if (previous >= 0 && dependsOn(items[previous]!, item)) {
      for (let n = previous + 1; n <= i; n++) linked.add(n);
    }
    previous = i;
  }
  const groups: EditCandidate[][] = [];
  let rows: EditCandidate[] = [];
  for (const [i, item] of items.entries()) {
    if (item.kind === "speech" || item.sentence || kept.has(item.id)) rows.push(item);
    if (rows.length && !linked.has(i + 1)) {
      groups.push(rows);
      rows = [];
    }
  }
  return groups;
}

// 依赖项按最终全序验证，只允许原来两句间的同源留白。
export function dependencyIssue(items: EditCandidate[], order: readonly string[]) {
  const pos = new Map(order.map((id, i) => [id, i]));
  const byId = new Map(items.map(c => [c.id,c]));
  const spoken = items.filter(c => c.kind === "speech");
  for (let i = 1; i < spoken.length; i++) {
    const prev = spoken[i-1]!, curr = spoken[i]!;
    if (!dependsOn(prev, curr)) continue;
    const a = pos.get(prev.id), b = pos.get(curr.id);
    if (a === undefined && b === undefined) continue;
    let end = prev.endMs;
    if (a === undefined || b === undefined || b <= a || order.slice(a + 1,b).some(id => {
      const gap = byId.get(id)!;
      const invalid = gap.slot !== prev.slot || gap.startMs < end || gap.endMs > curr.startMs || !["pause","ambient"].includes(gap.kind);
      end = gap.endMs;
      return invalid;
    })) return `原片 ${prev.startMs / 1000} 秒处有未完句，请保留同源前后文并一起移动。`;
  }
  return null;
}
