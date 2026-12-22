import type {
  MixedConcatSegments,
  ToolRenderProject,
} from "../../shared/agent/generated/contracts.js";
import { stripQuoted } from "./director/delegation-intent.js";
import { stripEmbeddedScriptBlocksForInstruction } from "./director/inline-script.js";
import { removeReportedClauses } from "./director/review-intent.js";
import { AgentToolError } from "./errors.js";
import { timeAnchorsSourceSpanMs } from "./finishing-transforms.js";

/** 单条显式段级源入出点锁（sourceStartMs / sourceEndMs 严格位于源素材时间轴，严禁混入成片轴）。 */
export interface ExplicitShotCutLock {
  /** 1-based 段号/镜号（如“第 1 段” -> 1）；null 表示未指明段号。 */
  shotIndex: number | null;
  sourceStartMs: number;
  sourceEndMs: number;
  reason: string;
  /** 本条表述是否明示更正/修改既有剪点（如“改为/改到/换成/更正为”）；无明示更正的同段冲突绝不静默取后值。 */
  explicitCorrection?: boolean;
}

export interface ExplicitTimeRangeConstraint {
  startMs: number;
  endMs: number;
  reason: string;
}

export interface InvalidCutConstraintSpec {
  shotIndex: number | null;
  raw: string;
  reason: string;
}

/**
 * 统一的剪辑锁点与禁自动调窗约束（逐条剥离内嵌口播稿、引文与转述后再聚合）：
 * - 锁点（lockAllSegments / shotLocks / lockedShotIndices）与禁止自动调窗（forbidsAutoWindow）明确分离；
 * - 源素材入出点（shotLocks / unscopedSourceRangesMs）与成片时间轴锁定区间（timelineLockedRangesMs）严格分轴；
 * - 否定/疑问/假设不得转成正向硬锁，同段未明示更正的冲突保守记录为 invalidCutSpecs 拒单。
 */
export interface ExplicitCutConstraints {
  lockAllSegments: boolean;
  hasExplicitCutPoints: boolean;
  shotLocks: ExplicitShotCutLock[];
  lockedShotIndices: number[];
  forbidsAutoWindow: boolean;
  unscopedSourceRangesMs: ExplicitTimeRangeConstraint[];
  timelineLockedRangesMs: ExplicitTimeRangeConstraint[];
  invalidCutSpecs: InvalidCutConstraintSpec[];
}

const SCRIPT_LABEL_SRC =
  "(?:(?:新|新版|完整|最新|以下|下面|本次|本版|视频|配音|口播)?(?:讲解稿|讲解词|解说稿|解说词|旁白稿|旁白词|旁白|口播稿|口播词|口播|配音稿|配音文案|配音文本|字幕稿|字幕内容|字幕文本|台词稿|台词内容|台词|脚本文案|脚本正文|脚本|文案|原话|示例))(?:内容|正文|文本)?";

// 先剥离带引号稿件的引导标签（如“口播稿：“欢迎参观”，第 1 段…”），使 stripQuoted 只清引号正文而不吞掉后面的真实指令。
const QUOTE_ASSIGNED_SCRIPT_PREFIX_RE = new RegExp(
  `(?:^|[，,。！？!?;；\\n]\\s*)${SCRIPT_LABEL_SRC}\\s*(?:(?:里|中)?(?:说|写着?|写道|提到|念|读|讲)(?:着|了)?|(?:是|为|[:：]))\\s*(?=["'“‘「『《\`])`,
  "giu",
);

// 补充剥离单行无引号口播/台词声明与“口播里说…”转述句（止于句末标点，避免跨句吞掉后续真实指令）。
const SINGLE_LINE_UNQUOTED_SCRIPT_RE = new RegExp(
  `(?:^|[，,。！？!?;；\\n]\\s*)${SCRIPT_LABEL_SRC}\\s*(?:(?:里|中)?(?:说|写着?|写道|提到|念|读|讲)(?:着|了)?|(?:是|为|[:：]))\\s*(?![，,。！？!?;；\\n])[^。！？!?;；\\n]+|\\b(?:script|narration|voiceover(?:\\s+(?:text|script|line))?|transcript|caption|dialogue|quote|example)\\s*(?:is|reads|says|[:=])\\s*(?![,.!?\\n;])[^.!?\\n;]+`,
  "giu",
);

const ZH_SHOT_NUMERALS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

const SHOT_NUM_SRC = "(\\d{1,2}|[一二两三四五六七八九十])";
const SHOT_REF_SRC = `(?:第\\s*${SHOT_NUM_SRC}\\s*(?:个)?(?:段|镜|镜头|条|片段)|(?:镜头|片段)\\s*${SHOT_NUM_SRC})`;
const RAW_TIME_SRC =
  "(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d{1,3})?|\\d+(?:\\.\\d{1,3})?\\s*(?:毫秒|ms(?![A-Za-z0-9_])|秒钟?|s(?![A-Za-z0-9_])))";
const RANGE_SEP_SRC = "\\s*(?:(?:裁|切|截|剪)?(?:到|至)|-|—|~|～|–|\\bto\\b)\\s*";

// 1) 段号明确 + 源入出点（正序：第 1 段严格取 0:02 至 0:06 / 第 1 段从 0.0 秒裁到 4.2 秒 / 第 1 段改为 0:03 至 0:07）
const SHOT_CUT_RANGE_PREFIX_RE = new RegExp(
  `${SHOT_REF_SRC}[^，,。！？!?\\n；;、]{0,16}?(?:(?:严格|精确|准确|固定|仅|只)?(?:取用?|只取|截取?|裁[剪切]?|剪取?|保留|留|用|从|改为?|改到|换成|调成|调到|设[置定]为|切点|剪点|起止))[^，,。！？!?\\n；;、]{0,6}?(${RAW_TIME_SRC})${RANGE_SEP_SRC}(${RAW_TIME_SRC})`,
  "giu",
);
// 1b) 段号明确 + 源区间后置裁切动词（如“第 1 段 0:02 至 0:06 裁出来/保留”）
const SHOT_CUT_RANGE_SUFFIX_RE = new RegExp(
  `${SHOT_REF_SRC}\\s*(?:的)?\\s*(${RAW_TIME_SRC})${RANGE_SEP_SRC}(${RAW_TIME_SRC})[^，,。！？!?\\n；;、]{0,8}?(?:裁[剪切]?|切|截|取用?|保留|不动|锁定|入点|出点|切点|精确切点)`,
  "giu",
);
// 1c) 段号明确 + 分写“入点…出点…”
const SHOT_IN_OUT_RE = new RegExp(
  `${SHOT_REF_SRC}[^，,。！？!?\\n；;、]{0,10}?(?:入点|起点|开始)[^，,。！？!?\\n；;、]{0,4}?(${RAW_TIME_SRC})[^。！？!?\\n；;]{0,8}?(?:出点|终点|结束)[^，,。！？!?\\n；;、]{0,4}?(${RAW_TIME_SRC})`,
  "giu",
);

// 2) 段号明确但未指定源时刻的段锁（如“第 1 镜不要动”“锁定第 1 段”“第 1 段保持不变”）
const SHOT_LOCK_ONLY_RE = new RegExp(
  `(?:锁定|锁住|不要动|别动|别改|不要改|不得改|保留不动|保持不[动变]|不动)[^，,。！？!?\\n；;、]{0,12}${SHOT_REF_SRC}|${SHOT_REF_SRC}[^，,。！？!?\\n；;、]{0,12}(?:锁定|锁住|不要动|别动|别改|不要改|不得改|保留不动|保持不[动变]|切点不动|入点不动)`,
  "giu",
);

const ANY_SHOT_REF_RE = new RegExp(SHOT_REF_SRC, "iu");

// 3) 全局切点锁（未指向具体段号时锁定全部段切点）
const GLOBAL_CUT_LOCK_RE =
  /(?:(?:严格按|不要改|别改|别动|不要动|保持|保留)(?:我给的|以上|上述|原|原有|原来|当前)?(?:切点|剪点|入点|出点|起止|时间点|秒数)|(?:切点|剪点|入点|出点)(?:不要动|别动|不动|不变|不要改|别改|原样保留|保持不变)|\b(?:startMs|endMs)\b|\b(?:lock(?:ed)?|keep|preserve)\s+(?:the\s+)?cut\s+points?\b)/iu;

// 4a) 未指明段号的源素材裁切区间（如“从 0:02 裁到 0:06”“只取 2 秒至 6 秒”）
const UNSCOPED_SOURCE_CUT_RANGE_RE = new RegExp(
  `(?:(?:裁[剪切]?|切|截|只取|取用?|剪取?|起止|入点|出点|从)[^，,。！？!?\\n；;、]{0,10}?(${RAW_TIME_SRC})${RANGE_SEP_SRC}(${RAW_TIME_SRC})|(${RAW_TIME_SRC})${RANGE_SEP_SRC}(${RAW_TIME_SRC})[^，,。！？!?\\n；;、]{0,8}?(?:裁[剪切]?|切|截|入点|出点|精确切点))`,
  "giu",
);

// 4b) 独立成片时间轴锁定区间（如“锁定 00:05-00:08”“00:05-00:08 不要动”），严格与段级源裁切分开
const TIMELINE_LOCK_RANGE_RE = new RegExp(
  `(?:(?:锁定|锁住|不要动|别动|别改|不要改|保留不动|保留)[^，,。！？!?\\n；;、]{0,10}?(${RAW_TIME_SRC})${RANGE_SEP_SRC}(${RAW_TIME_SRC})|(${RAW_TIME_SRC})${RANGE_SEP_SRC}(${RAW_TIME_SRC})[^，,。！？!?\\n；;、]{0,10}?(?:锁定|锁住|不要动|别动|别改|不要改|保留不动))`,
  "giu",
);

// 5) 禁止自动调窗 / 原样拼接 / 仅检查 / 零点锁定（与显式切点锁分开）
const NO_AUTO_EDIT_DIRECTIVE_RE =
  /(?:原样(?:直接)?(?:拼接|合并)|直接(?:按顺序)?(?:拼接|合并)|按顺序(?:直接)?(?:拼接|合并)|保留(?:原|原有|原来|当前)?(?:切点|入点|时长|节奏|片头|开头)|(?:不(?:要|用|准|得|允许)?|别|勿|禁止)(?:再)?(?:自动)?(?:调窗|调窗口|换窗|选窗|移窗|移动窗口|调整窗口)|(?:不要|不用|别|勿)(?:再)?(?:自动)?(?:调整|改动?|修剪|移动|重定时|跳过)(?:切点|入点|口型|节奏|尾镜|片头|开头|空镜|窗口)?|(?:不要|不用|别|勿|不)自动(?:精剪|对齐|修剪|剪辑|调窗|改)?|仅(?:做)?(?:机械|简单)?拼接)/u;

const READ_ONLY_OR_ZERO_START_RE =
  /(?:(?:仅检查|只检查|只看|仅看|仅诊断|只诊断|只分析|仅分析|仅审片|只审片|仅查看|只查看)|(?:^|[，,。！？!?\s])(?:先别改|先别剪|不要改|别改|不要动|别动)(?:画面|视频|原片|切点|入点|空镜|片头)?(?:[，,。！？!?\s]|$)|(?:必须|一定|严格)?从\s*(?:0+(?:\.0+)?\s*(?:秒|s|ms|毫秒)|第\s*0+\s*秒|片头|开头)(?:开始|起|切))/iu;

// 否定裁切/取点（如“第1段不要取0:02至0:06”“不按第1段取0:02至0:06”“别裁0:02到0:06”）：严禁将否定转成正向硬锁。
const CUT_NEGATION_RE =
  /(?:不(?:要|用|必|需|须|按|照|依|以|取|裁|切|截|剪|留|再|是|准|许|得|能|可)|别|勿|请勿|无需|无须|不必|禁止|严禁|取消|撤销|撤回|放弃|解除|并非|不是|未(?:按|取)|没(?:按|取|让)|\b(?:no|not|don'?t|do\s+not|never|avoid|skip|without|cancel|unlock)\b)/iu;

// 否定锁定本身（如“不要锁定第1段”“取消锁定 00:05-00:08”“不用按我给的切点”），区别于保护性锁句“第1镜不要动/不要改”。
const NEGATED_LOCK_RE =
  /(?:不要|不用|别|勿|无需|无须|不必|取消|解除|撤销|撤回|放弃|不再|不)\s*(?:再)?(?:锁定|锁住|锁|保留|保持|按|照|严格按)/u;

// 疑问或条件假设分句（如“第1段要不要取0:02至0:06？”“如果第1段取0:02至0:06”）：保守不生成正向硬锁。
const NON_ASSERTIVE_CLAUSE_RE =
  /(?:[?？]|要不要|需不需要|用不用|是不是|是否|能不能|可不可以|行不行|如果|假如|要是|万一|吗(?=$|[\s，,、。！？!?;；])|呢(?=$|[\s，,、。！？!?;；]))/u;

// 明确人工更正/修改切点信号（用于区分“明确后来改剪点”与“无明示更正的同段冲突”）。
const EXPLICIT_CORRECTION_RE =
  /(?:改为|改成|改到|改用|改一下|改下|换成|换为|换到|调成|调到|调整为|更正为?|修正为?|重新(?:设|定|取|裁|切)|还是(?:取|用|裁|按)|实际(?:取|用|裁)|\b(?:instead|change\s+to|update\s+to|corrected\s+to)\b)/iu;

function parseShotNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d{1,2}$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 1 && n <= 99 ? n : null;
  }
  return ZH_SHOT_NUMERALS[trimmed] ?? null;
}

export function parseCutTimeTokenMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().normalize("NFKC");
  const hms = /^(\d{1,2}):(\d{2}):(\d{2}(?:\.\d{1,3})?)$/.exec(trimmed);
  if (hms) {
    const h = Number(hms[1]);
    const m = Number(hms[2]);
    const s = Number(hms[3]);
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s) || m >= 60 || s >= 60) return null;
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }
  const msClock = /^(\d{1,2}):(\d{2}(?:\.\d{1,3})?)$/.exec(trimmed);
  if (msClock) {
    const m = Number(msClock[1]);
    const s = Number(msClock[2]);
    if (!Number.isFinite(m) || !Number.isFinite(s) || s >= 60) return null;
    return Math.round((m * 60 + s) * 1000);
  }
  const numUnit = /^(\d+(?:\.\d{1,3})?)\s*(毫秒|ms|秒钟?|s)$/iu.exec(trimmed);
  if (numUnit) {
    const value = Number(numUnit[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    const unit = numUnit[2]!.toLowerCase();
    return unit === "ms" || unit === "毫秒" ? Math.round(value) : Math.round(value * 1000);
  }
  return null;
}

/**
 * 剥离内嵌口播/台词区块、引号引文、他人/文档转述与单行口播声明，仅保留真实用户指令供剪辑约束解析；
 * 绝不吞掉真实用户指令（如“口播稿：“欢迎参观”，第 1 段严格取 0:02 至 0:06”）。
 */
export function sanitizeInstructionForCutConstraints(rawText: string | undefined): string {
  if (!rawText || !rawText.trim()) return "";
  const withoutBlocks = stripEmbeddedScriptBlocksForInstruction(rawText);
  if (!withoutBlocks) return "";
  const withoutQuoteAssignedPrefix = withoutBlocks.replace(QUOTE_ASSIGNED_SCRIPT_PREFIX_RE, " ");
  const withoutQuotes = stripQuoted(withoutQuoteAssignedPrefix);
  if (!withoutQuotes) return "";
  const withoutReported = removeReportedClauses(withoutQuotes);
  if (!withoutReported) return "";
  return withoutReported
    .replace(SINGLE_LINE_UNQUOTED_SCRIPT_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function emptyExplicitCutConstraints(): ExplicitCutConstraints {
  return {
    lockAllSegments: false,
    hasExplicitCutPoints: false,
    shotLocks: [],
    lockedShotIndices: [],
    forbidsAutoWindow: false,
    unscopedSourceRangesMs: [],
    timelineLockedRangesMs: [],
    invalidCutSpecs: [],
  };
}

function clauseSpanAt(text: string, matchStart: number, matchEnd: number): {
  clauseText: string;
  leading: string;
  prevClause: string;
} {
  let left = matchStart;
  while (left > 0 && !/[，,、。！？!?;；\n]/u.test(text[left - 1]!)) left -= 1;
  let right = matchEnd;
  while (right < text.length && !/[，,、。！？!?;；\n]/u.test(text[right]!)) right += 1;
  let prevEnd = left;
  while (prevEnd > 0 && /[，,、\s]/u.test(text[prevEnd - 1]!)) prevEnd -= 1;
  let prevStart = prevEnd;
  while (prevStart > 0 && !/[，,、。！？!?;；\n]/u.test(text[prevStart - 1]!)) prevStart -= 1;
  return {
    clauseText: text.slice(left, right),
    leading: text.slice(left, matchStart),
    prevClause: text.slice(prevStart, prevEnd).trim(),
  };
}

function isNegatedOrNonAssertiveCutMatch(text: string, matchStart: number, matchText: string): boolean {
  const { clauseText, leading } = clauseSpanAt(text, matchStart, matchStart + matchText.length);
  if (NON_ASSERTIVE_CLAUSE_RE.test(clauseText)) return true;
  if (CUT_NEGATION_RE.test(leading)) return true;
  if (CUT_NEGATION_RE.test(matchText)) return true;
  return false;
}

/** 针对单条已核实用户消息提取剪辑约束（先逐条剥离口播与引用，再分轴提取，否定与疑问保守不转正）。 */
export function extractMessageCutConstraints(rawText: string | undefined): ExplicitCutConstraints {
  const cleaned = sanitizeInstructionForCutConstraints(rawText);
  if (!cleaned) return emptyExplicitCutConstraints();

  let lockAllSegments = false;
  const shotLockByIndex = new Map<number, ExplicitShotCutLock>();
  const lockedShotSet = new Set<number>();
  const unscopedSourceRangesMs: ExplicitTimeRangeConstraint[] = [];
  const timelineLockedRangesMs: ExplicitTimeRangeConstraint[] = [];
  const invalidCutSpecs: InvalidCutConstraintSpec[] = [];

  const forbidsAutoWindow = NO_AUTO_EDIT_DIRECTIVE_RE.test(cleaned) || READ_ONLY_OR_ZERO_START_RE.test(cleaned);

  const sentences = cleaned
    .split(/[。！？!?\n；;]+/u)
    .map(s => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    let residual = sentence;
    const maskRange = (start: number, length: number) => {
      residual = residual.slice(0, start) + " ".repeat(length) + residual.slice(start + length);
    };

    // 1) 段号明确 + 源入出点（优先于未指明段号与成片轴匹配，并屏蔽已匹配区间避免重复、混轴或否定漏到兜底规则）
    for (const re of [SHOT_CUT_RANGE_PREFIX_RE, SHOT_CUT_RANGE_SUFFIX_RE, SHOT_IN_OUT_RE]) {
      re.lastIndex = 0;
      for (const m of residual.matchAll(re)) {
        const matchStart = m.index ?? 0;
        const matchText = m[0];
        if (isNegatedOrNonAssertiveCutMatch(residual, matchStart, matchText)) {
          // 否定/疑问段绝不生成正向硬锁，同时屏蔽该片段，避免跌落到无段号/成片轴规则，且不影响其他肯定段！
          maskRange(matchStart, matchText.length);
          continue;
        }
        const shotIdx = parseShotNumber(m[1] ?? m[2]);
        const rawStart = m[3];
        const rawEnd = m[4];
        if (shotIdx === null) continue;
        const startMs = parseCutTimeTokenMs(rawStart);
        const endMs = parseCutTimeTokenMs(rawEnd);
        if (startMs === null || endMs === null || endMs <= startMs) {
          invalidCutSpecs.push({
            shotIndex: shotIdx,
            raw: matchText,
            reason: `第 ${shotIdx} 段指定的源时间范围「${rawStart ?? ""}–${rawEnd ?? ""}」无效或出点不大于入点。`,
          });
        } else {
          const { clauseText, prevClause } = clauseSpanAt(residual, matchStart, matchStart + matchText.length);
          const isExplicitCorrection =
            EXPLICIT_CORRECTION_RE.test(clauseText)
            || (prevClause.length > 0 && !ANY_SHOT_REF_RE.test(prevClause) && EXPLICIT_CORRECTION_RE.test(prevClause));
          const nextLock: ExplicitShotCutLock = {
            shotIndex: shotIdx,
            sourceStartMs: startMs,
            sourceEndMs: endMs,
            reason: `用户明确指定第 ${shotIdx} 段源入出点 ${formatMsShort(startMs)}–${formatMsShort(endMs)}`,
            ...(isExplicitCorrection ? { explicitCorrection: true } : {}),
          };
          const prev = shotLockByIndex.get(shotIdx);
          if (!prev) {
            lockedShotSet.add(shotIdx);
            shotLockByIndex.set(shotIdx, nextLock);
          } else if (prev.sourceStartMs === startMs && prev.sourceEndMs === endMs) {
            if (isExplicitCorrection && !prev.explicitCorrection) shotLockByIndex.set(shotIdx, nextLock);
          } else if (isExplicitCorrection) {
            lockedShotSet.add(shotIdx);
            shotLockByIndex.set(shotIdx, nextLock);
          } else {
            invalidCutSpecs.push({
              shotIndex: shotIdx,
              raw: matchText,
              reason: `第 ${shotIdx} 段出现多组冲突源入出点（${formatMsShort(prev.sourceStartMs)}–${formatMsShort(prev.sourceEndMs)} 与 ${formatMsShort(startMs)}–${formatMsShort(endMs)}）且未明示更正，禁止静默覆盖或猜测。`,
            });
          }
        }
        maskRange(matchStart, matchText.length);
      }
    }

    // 2) 段号明确但无精确时刻的段锁（如“第 1 镜不要动”“锁定第 1 段”；排除“不要锁定第 1 段”）
    SHOT_LOCK_ONLY_RE.lastIndex = 0;
    for (const m of residual.matchAll(SHOT_LOCK_ONLY_RE)) {
      const matchStart = m.index ?? 0;
      const { clauseText } = clauseSpanAt(residual, matchStart, matchStart + m[0].length);
      if (NON_ASSERTIVE_CLAUSE_RE.test(clauseText) || NEGATED_LOCK_RE.test(clauseText)) continue;
      const shotIdx = parseShotNumber(m[1] ?? m[2] ?? m[3] ?? m[4]);
      if (shotIdx !== null) lockedShotSet.add(shotIdx);
    }

    // 3) 逐分句识别全局切点锁与无段号区间（区分源裁切区间 vs 成片轴锁定区间）
    const clauses = residual.split(/[，,、]+/u).map(c => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      if (NON_ASSERTIVE_CLAUSE_RE.test(clause)) continue;
      const hasShotRef = ANY_SHOT_REF_RE.test(clause);
      if (!hasShotRef && GLOBAL_CUT_LOCK_RE.test(clause) && !NEGATED_LOCK_RE.test(clause)) {
        lockAllSegments = true;
      }

      let clauseResidual = clause;
      UNSCOPED_SOURCE_CUT_RANGE_RE.lastIndex = 0;
      for (const m of clauseResidual.matchAll(UNSCOPED_SOURCE_CUT_RANGE_RE)) {
        const matchStart = m.index ?? 0;
        const matchText = m[0];
        if (isNegatedOrNonAssertiveCutMatch(clauseResidual, matchStart, matchText)) {
          clauseResidual = clauseResidual.slice(0, matchStart) + " ".repeat(matchText.length) + clauseResidual.slice(matchStart + matchText.length);
          continue;
        }
        const rawStart = m[1] ?? m[3];
        const rawEnd = m[2] ?? m[4];
        const startMs = parseCutTimeTokenMs(rawStart);
        const endMs = parseCutTimeTokenMs(rawEnd);
        if (startMs === null || endMs === null || endMs <= startMs) {
          invalidCutSpecs.push({
            shotIndex: null,
            raw: matchText,
            reason: `指定的源裁切区间「${rawStart ?? ""}–${rawEnd ?? ""}」无效或出点不大于入点。`,
          });
        } else {
          unscopedSourceRangesMs.push({
            startMs,
            endMs,
            reason: `用户明确指定的源裁切区间 ${formatMsShort(startMs)}–${formatMsShort(endMs)}`,
          });
          lockAllSegments = true;
        }
        clauseResidual = clauseResidual.slice(0, matchStart) + " ".repeat(matchText.length) + clauseResidual.slice(matchStart + matchText.length);
      }

      TIMELINE_LOCK_RANGE_RE.lastIndex = 0;
      for (const m of clauseResidual.matchAll(TIMELINE_LOCK_RANGE_RE)) {
        const matchStart = m.index ?? 0;
        const { clauseText } = clauseSpanAt(clauseResidual, matchStart, matchStart + m[0].length);
        if (NEGATED_LOCK_RE.test(clauseText)) continue;
        const rawStart = m[1] ?? m[3];
        const rawEnd = m[2] ?? m[4];
        const startMs = parseCutTimeTokenMs(rawStart);
        const endMs = parseCutTimeTokenMs(rawEnd);
        if (startMs !== null && endMs !== null && endMs > startMs) {
          timelineLockedRangesMs.push({
            startMs,
            endMs,
            reason: "用户指令明确锁定的时段",
          });
        }
      }
    }
  }

  const shotLocks = [...shotLockByIndex.values()].sort((a, b) => (a.shotIndex ?? 0) - (b.shotIndex ?? 0));
  const lockedShotIndices = [...lockedShotSet].sort((a, b) => a - b);
  const hasExplicitCutPoints =
    lockAllSegments
    || shotLocks.length > 0
    || lockedShotIndices.length > 0
    || unscopedSourceRangesMs.length > 0
    || invalidCutSpecs.length > 0;

  return {
    lockAllSegments,
    hasExplicitCutPoints,
    shotLocks,
    lockedShotIndices,
    forbidsAutoWindow,
    unscopedSourceRangesMs,
    timelineLockedRangesMs,
    invalidCutSpecs,
  };
}

/**
 * 逐条剥离并聚合权威用户消息的剪辑约束：
 * - consumedTexts 按时间序聚合，仅当后续已消费消息明示更正（如“改为/改到/换成”）时更新同段源入出点；无明示更正的同段冲突一律拒单，绝不静默后值胜；
 * - newerUnconsumedTexts 仅可单调收窄（叠加锁点、禁自动调窗或冲突拦截），绝不解锁、绝不新授权限。
 */
export function aggregateExplicitCutConstraints(
  consumedTexts: readonly string[],
  newerUnconsumedTexts: readonly string[] = [],
): ExplicitCutConstraints {
  let lockAllSegments = false;
  let forbidsAutoWindow = false;
  const shotLockByIndex = new Map<number, ExplicitShotCutLock>();
  const lockedShotSet = new Set<number>();
  const unscopedSourceRangesMs: ExplicitTimeRangeConstraint[] = [];
  const timelineLockedRangesMs: ExplicitTimeRangeConstraint[] = [];
  const invalidCutSpecs: InvalidCutConstraintSpec[] = [];

  const dedupPushRange = (target: ExplicitTimeRangeConstraint[], item: ExplicitTimeRangeConstraint) => {
    if (!target.some(r => r.startMs === item.startMs && r.endMs === item.endMs)) {
      target.push(item);
    }
  };

  for (const text of consumedTexts) {
    const c = extractMessageCutConstraints(text);
    if (c.lockAllSegments) lockAllSegments = true;
    if (c.forbidsAutoWindow) forbidsAutoWindow = true;
    for (const idx of c.lockedShotIndices) lockedShotSet.add(idx);
    for (const lock of c.shotLocks) {
      if (lock.shotIndex === null) continue;
      const existing = shotLockByIndex.get(lock.shotIndex);
      if (!existing) {
        shotLockByIndex.set(lock.shotIndex, lock);
      } else if (existing.sourceStartMs === lock.sourceStartMs && existing.sourceEndMs === lock.sourceEndMs) {
        continue;
      } else if (lock.explicitCorrection) {
        // 仅在后续已消费消息明确更正切点时更新该段目标源入出点
        shotLockByIndex.set(lock.shotIndex, lock);
      } else {
        invalidCutSpecs.push({
          shotIndex: lock.shotIndex,
          raw: `${formatMsShort(lock.sourceStartMs)}–${formatMsShort(lock.sourceEndMs)}`,
          reason: `第 ${lock.shotIndex} 段在同轮消息中存在冲突源入出点（${formatMsShort(existing.sourceStartMs)}–${formatMsShort(existing.sourceEndMs)} 与 ${formatMsShort(lock.sourceStartMs)}–${formatMsShort(lock.sourceEndMs)}）且未明示更正，禁止静默采用后值。`,
        });
      }
    }
    for (const r of c.unscopedSourceRangesMs) dedupPushRange(unscopedSourceRangesMs, r);
    for (const r of c.timelineLockedRangesMs) dedupPushRange(timelineLockedRangesMs, r);
    for (const inv of c.invalidCutSpecs) invalidCutSpecs.push(inv);
  }

  for (const text of newerUnconsumedTexts) {
    const c = extractMessageCutConstraints(text);
    if (c.lockAllSegments) lockAllSegments = true;
    if (c.forbidsAutoWindow) forbidsAutoWindow = true;
    for (const idx of c.lockedShotIndices) lockedShotSet.add(idx);
    for (const lock of c.shotLocks) {
      if (lock.shotIndex === null) continue;
      const existing = shotLockByIndex.get(lock.shotIndex);
      if (!existing) {
        shotLockByIndex.set(lock.shotIndex, lock);
      } else if (existing.sourceStartMs !== lock.sourceStartMs || existing.sourceEndMs !== lock.sourceEndMs) {
        // 未消费新插话提出不同源入出点：只收窄拦截当前在途渲染，绝不擅自改判或覆盖已消费约束
        invalidCutSpecs.push({
          shotIndex: lock.shotIndex,
          raw: `${formatMsShort(lock.sourceStartMs)}–${formatMsShort(lock.sourceEndMs)}`,
          reason: `本轮有新到未消费补充指令要求将第 ${lock.shotIndex} 段源入出点改为 ${formatMsShort(lock.sourceStartMs)}–${formatMsShort(lock.sourceEndMs)}，与原计划 ${formatMsShort(existing.sourceStartMs)}–${formatMsShort(existing.sourceEndMs)} 冲突，请先消费新指令后再渲染。`,
        });
      }
    }
    for (const r of c.unscopedSourceRangesMs) dedupPushRange(unscopedSourceRangesMs, r);
    for (const r of c.timelineLockedRangesMs) dedupPushRange(timelineLockedRangesMs, r);
    for (const inv of c.invalidCutSpecs) invalidCutSpecs.push(inv);
  }

  const shotLocks = [...shotLockByIndex.values()].sort((a, b) => (a.shotIndex ?? 0) - (b.shotIndex ?? 0));
  const lockedShotIndices = [...lockedShotSet].sort((a, b) => a - b);
  const hasExplicitCutPoints =
    lockAllSegments
    || shotLocks.length > 0
    || lockedShotIndices.length > 0
    || unscopedSourceRangesMs.length > 0
    || invalidCutSpecs.length > 0;

  return {
    lockAllSegments,
    hasExplicitCutPoints,
    shotLocks,
    lockedShotIndices,
    forbidsAutoWindow,
    unscopedSourceRangesMs,
    timelineLockedRangesMs,
    invalidCutSpecs,
  };
}

/** 判定 0-based 段下标是否被显式切点约束锁定（显式第 1 段不会误锁第 2 段）。 */
export function isSegmentLockedByExplicitConstraints(
  constraints: ExplicitCutConstraints,
  segmentIndex0Based: number,
): boolean {
  if (constraints.lockAllSegments) return true;
  return constraints.lockedShotIndices.includes(segmentIndex0Based + 1);
}

/** 兼容入口：判定文本（经口播/引文/转述剥离后）是否包含显式切点约束。 */
export function hasUserExplicitCutPoints(text: string | undefined): boolean {
  return extractMessageCutConstraints(text).hasExplicitCutPoints;
}

/** 兼容入口：判定文本（经口播/引文/转述剥离后）是否明确禁止自动调窗/自动精剪（与锁点分开）。 */
export function userForbidsAutoWindowAdjust(text: string | undefined): boolean {
  return extractMessageCutConstraints(text).forbidsAutoWindow;
}

function formatMsShort(ms: number): string {
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec - mins * 60;
  const secStr = Number.isInteger(rem) ? String(rem).padStart(2, "0") : rem.toFixed(2).padStart(5, "0");
  return `${mins}:${secStr}`;
}

/**
 * 识别两步叠层/终混工程中“仅引用上游 mixed_concat 输出（operation_output）”的下游叠层操作：
 * 返回上游 producerOperationId（单一上游全长叠层）或 null（属于真正源剪辑步，须逐段核验源入出点）。
 */
export function resolveDownstreamOverlaySourceMixedOp(
  op: ToolRenderProject["operations"][number],
  allOperations: readonly ToolRenderProject["operations"][number][],
): ToolRenderProject["operations"][number] | null {
  if (op.parameters.assembly !== "mixed_concat") return null;
  const segs = op.parameters.segments;
  if (segs.length === 0) return null;
  const mixedById = new Map<string, ToolRenderProject["operations"][number]>();
  for (const candidate of allOperations) {
    if (candidate.operationId !== op.operationId && candidate.parameters.assembly === "mixed_concat") {
      mixedById.set(candidate.operationId, candidate);
    }
  }
  if (mixedById.size === 0) return null;
  let producerId: string | null = null;
  for (const seg of segs) {
    const mainRef = op.inputs[seg.inputSlot];
    if (!mainRef || mainRef.kind !== "operation_output" || !mixedById.has(mainRef.producerOperationId)) {
      return null;
    }
    if (seg.kind === "video" && seg.pictureSource) {
      const picRef = op.inputs[seg.pictureSource.inputSlot];
      if (!picRef || picRef.kind !== "operation_output" || !mixedById.has(picRef.producerOperationId)) {
        return null;
      }
    }
    if (producerId === null) producerId = mainRef.producerOperationId;
    else if (producerId !== mainRef.producerOperationId) return null;
  }
  return producerId ? (mixedById.get(producerId) ?? null) : null;
}

/**
 * 校验单条源剪辑步骤或下游全长叠层操作对显式源入出点的保持：
 * - 真正源剪辑步：严格核验段号对应的真实源 startMs / endMs / durationMs；
 * - 两步叠层的下游全长 operation_output 步：不拿原片源轴切点误校验成品全长，但仍防止下游叠层偏移/裁切掉已锁上游成片。
 */
export function validateExplicitCutConstraintsForRenderOp(
  constraints: ExplicitCutConstraints,
  op: ToolRenderProject["operations"][number],
  allOperations: readonly ToolRenderProject["operations"][number][],
): void {
  if (op.parameters.assembly !== "mixed_concat") return;
  if (constraints.invalidCutSpecs.length > 0) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `用户显式切点约束存在无效或冲突定义：${constraints.invalidCutSpecs[0]!.reason} 请核对后按精确源入出点提交，不可猜测替代。`,
    );
  }
  if (constraints.shotLocks.length === 0) return;

  const upstream = resolveDownstreamOverlaySourceMixedOp(op, allOperations);
  if (!upstream) {
    validateExplicitCutConstraintsForSegments(constraints, op.parameters.segments);
    return;
  }
  if (upstream.parameters.assembly !== "mixed_concat") return;
  const upstreamTotalMs = upstream.parameters.segments.reduce((sum, s) => sum + s.durationMs, 0);
  const segs = op.parameters.segments;
  if (
    segs.length === 1
    && segs[0]!.kind === "video"
    && segs[0]!.startMs === 0
    && segs[0]!.durationMs === upstreamTotalMs
    && (!segs[0]!.timeAnchors || segs[0]!.timeAnchors.length === 0)
  ) {
    return;
  }
  throw new AgentToolError(
    "INVALID_INPUT",
    `下游叠层步骤（${op.operationId}）对上游已锁切点成片（${upstream.operationId}，总长 ${upstreamTotalMs}ms）进行了非全长偏移或二次裁切，可能破坏用户显式锁定的源入出点；下游叠层必须以 startMs=0、全长 ${upstreamTotalMs}ms 原样承接。`,
  );
}

/**
 * 段号明确、源时间确切时，在规划与首次渲染的优化前后严格校验真实源入出点；
 * 不符或存在非法/冲突源时间时清晰拒绝，严禁猜测或静默偏移。
 */
export function validateExplicitCutConstraintsForSegments(
  constraints: ExplicitCutConstraints,
  segments: readonly MixedConcatSegments[number][],
): void {
  if (constraints.invalidCutSpecs.length > 0) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `用户显式切点约束存在无效或冲突定义：${constraints.invalidCutSpecs[0]!.reason} 请核对后按精确源入出点提交，不可猜测替代。`,
    );
  }
  for (const lock of constraints.shotLocks) {
    if (lock.shotIndex === null) continue;
    const idx = lock.shotIndex - 1;
    const expectedStartMs = lock.sourceStartMs;
    const expectedEndMs = lock.sourceEndMs;
    const expectedDurationMs = expectedEndMs - expectedStartMs;
    if (idx < 0 || idx >= segments.length) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `用户明确指定第 ${lock.shotIndex} 段源入出点为 ${formatMsShort(expectedStartMs)}–${formatMsShort(expectedEndMs)}（${expectedStartMs}–${expectedEndMs}ms），但当前时间线仅包含 ${segments.length} 段；请按用户指定段号与源入出点提交，不可猜测省略。`,
      );
    }
    const seg = segments[idx]!;
    if (seg.kind !== "video") {
      throw new AgentToolError(
        "INVALID_INPUT",
        `用户明确指定第 ${lock.shotIndex} 段源视频入出点为 ${formatMsShort(expectedStartMs)}–${formatMsShort(expectedEndMs)}（${expectedStartMs}–${expectedEndMs}ms），但当前第 ${lock.shotIndex} 段不是视频片段，无法满足精确源切点要求。`,
      );
    }
    const actualStartMs = seg.pictureSource ? seg.pictureSource.startMs : seg.startMs;
    const actualSourceSpanMs = seg.timeAnchors?.length
      ? timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs)
      : seg.durationMs;
    const actualEndMs = actualStartMs + actualSourceSpanMs;
    if (
      actualStartMs !== expectedStartMs
      || actualEndMs !== expectedEndMs
      || seg.durationMs !== expectedDurationMs
    ) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `用户明确指定第 ${lock.shotIndex} 段严格取源时间 ${formatMsShort(expectedStartMs)}–${formatMsShort(expectedEndMs)}（startMs=${expectedStartMs}、endMs=${expectedEndMs}、durationMs=${expectedDurationMs}），但当前第 ${lock.shotIndex} 段实际为 startMs=${actualStartMs}、endMs=${actualEndMs}、durationMs=${seg.durationMs}；已拒绝自动偏移或猜测，请严格按用户真实源入出点提交。`,
      );
    }
  }
}
