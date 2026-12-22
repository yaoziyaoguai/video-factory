import {
  EMBEDDED_SCRIPT_HEADING_LINE,
  EMBEDDED_SCRIPT_LEAD_IN,
  splitInstructionAndEmbeddedScript,
} from "./delegation-intent.js";

// 选镜与字幕共用的唯一权威内嵌新稿纯解析器：
// - 直接复用 delegation-intent.ts 既有内嵌稿切分与标题正则，不改动其停点/委托/授权阈值，也不重复整份词表；
// - 仅在此纯解析上下文窄匹配独立单一明确新稿（如“<指令>\n\n新稿\n第一句！第二句，第三句。”）；
// - 凡无单独真实新稿、存在旧版对照/旧新冲突或存在多版多义，一律返回 null 保留原行为，绝不捏造确认或授予权限。

const DELEGATION_HEADING_GLOBAL_RE = new RegExp(EMBEDDED_SCRIPT_HEADING_LINE.source, "gu");

const NARROW_NEW_SCRIPT_HEADING_RE =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:【|\[)?(?:新稿|新版稿|最新稿|新版文稿|新文稿|新文案|新脚本)(?:全文|正文|内容|如下)?(?:】|\])?[ \t]*[:：]?[ \t]*(?=\n(?:[ \t]*\n)?[^\n]*\S)/gu;
const NARROW_NEW_SCRIPT_LEAD_IN_RE =
  /(?:新稿|新版稿|最新稿|新文稿)(?:内容|正文)?(?:按下文|见下文|如下文|如下|在下文)[。:：\s]*(?=\n(?:[ \t]*\n)?[^\n]*\S)/u;

const OLD_VERSION_OR_CONFLICT_RE =
  /(?<!(?:不|不要|不用|别|勿|未|没|禁止|不要再|别再|不再))(?:就用旧版|保留旧版|用旧稿|按旧台词|用旧台词|保留原镜|就用这条原片|旧版对照|旧稿对照|对照旧稿|对照旧版|新旧稿(?:对照|对比)|对比旧(?:稿|版)|和旧(?:稿|版)(?:对照|对比))/u;
const AMBIGUOUS_CHOICE_RE =
  /(?:二选一|两版|两个版本|多个版本|对比一下这两版|帮我比一下新旧|哪版更好|哪个版本更好|未定稿|还没定稿|先别按新稿|仅供参考)/u;
const OTHER_OR_ALT_DRAFT_HEADING_RE =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:【|\[)?(?:(?:旧|旧版|原本?|原版)的?(?:稿|文稿|文案|台词|口播稿?|旁白稿?|讲解稿?|解说稿?|脚本)?|初稿|草稿|备选稿|候选稿|另一版|版本\s*[A-Za-z0-9一二三四]|方案\s*[A-Za-z0-9一二三四]|稿\s*[A-Za-z0-9一二三四]|新稿\s*[A-Za-z0-9一二三四]|(?:第一|第二|第三|第1|第2|第3)(?:版|稿|套)(?:文案|口播|台词|旁白|脚本|稿)?)(?:全文|正文|内容|如下)?(?:】|\])?[ \t]*[:：]?[ \t]*(?=\n(?:[ \t]*\n)?[^\n]*\S)/giu;

const PLAIN_TEXT_FENCE_RE = /^```([A-Za-z0-9_-]*)[ \t]*\n([\s\S]*?)\n?```$/u;
const ALLOWED_SCRIPT_FENCE_LANGS = new Set(["", "text", "txt", "md", "markdown"]);

function normalizeInlineChars(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

function unwrapSinglePlainScriptFence(rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed.includes("```")) return trimmed;
  const match = PLAIN_TEXT_FENCE_RE.exec(trimmed);
  if (!match) return null;
  const lang = (match[1] ?? "").toLowerCase();
  if (!ALLOWED_SCRIPT_FENCE_LANGS.has(lang)) return null;
  return (match[2] ?? "").trim();
}

function stripLeadingScriptHeadingLine(rawBody: string): string {
  const lines = rawBody.replace(/\r\n?/g, "\n").split("\n");
  let startIdx = 0;
  while (startIdx < lines.length && lines[startIdx]!.trim() === "") startIdx += 1;
  if (startIdx >= lines.length) return "";
  const firstLine = lines[startIdx]!.trim();
  NARROW_NEW_SCRIPT_HEADING_RE.lastIndex = 0;
  if (
    EMBEDDED_SCRIPT_HEADING_LINE.test(`${firstLine}\nx`)
    || NARROW_NEW_SCRIPT_HEADING_RE.test(`${firstLine}\nx`)
  ) {
    return lines.slice(startIdx + 1).join("\n").trim();
  }
  return lines.slice(startIdx).join("\n").trim();
}

function extractSingleMessageInlineScript(
  rawText: string,
): { kind: "script"; text: string } | { kind: "ambiguous" } | { kind: "none" } {
  const unix = rawText.replace(/\r\n?/g, "\n");
  if (!unix.trim()) return { kind: "none" };

  const fenceMatches = unix.match(/```[\s\S]*?```/g) ?? [];
  if (fenceMatches.length >= 2) return { kind: "ambiguous" };
  const withoutFences = unix.replace(/```[\s\S]*?```/g, " ");

  // 任何旧稿/旧台词/原稿/备选稿/多版本标题行均视为旧新冲突或多义，一律保留原行为。
  OTHER_OR_ALT_DRAFT_HEADING_RE.lastIndex = 0;
  if (OTHER_OR_ALT_DRAFT_HEADING_RE.test(withoutFences)) {
    return { kind: "ambiguous" };
  }

  // 统计所有独立脚本标题行（复用 delegation-intent 标题正则 + 窄匹配新稿标题），多于 1 个即多义。
  const headingPositions = new Set<number>();
  for (const re of [DELEGATION_HEADING_GLOBAL_RE, NARROW_NEW_SCRIPT_HEADING_RE]) {
    re.lastIndex = 0;
    for (const m of unix.matchAll(re)) {
      headingPositions.add(m.index ?? 0);
    }
  }
  if (headingPositions.size > 1) {
    return { kind: "ambiguous" };
  }

  let instruction = "";
  let rawBody = "";

  // 1) 优先复用 delegation-intent.ts 的既有切分与标题/引出正则（排除无标题的裸代码围栏）。
  const hasDelegationSplitWithoutBareFence =
    EMBEDDED_SCRIPT_HEADING_LINE.test(withoutFences) || EMBEDDED_SCRIPT_LEAD_IN.test(withoutFences);
  if (hasDelegationSplitWithoutBareFence) {
    const split = splitInstructionAndEmbeddedScript(unix);
    instruction = split.instruction;
    rawBody = stripLeadingScriptHeadingLine(split.embeddedScript);
  } else {
    // 2) 仅在本纯解析上下文窄匹配独立单一明确新稿（如“<指令>\n\n新稿\n第一句！第二句，第三句。”）。
    NARROW_NEW_SCRIPT_HEADING_RE.lastIndex = 0;
    const narrowHeading = NARROW_NEW_SCRIPT_HEADING_RE.exec(unix);
    const narrowLeadIn = NARROW_NEW_SCRIPT_LEAD_IN_RE.exec(unix);
    if (narrowHeading && (!narrowLeadIn || narrowHeading.index <= narrowLeadIn.index + narrowLeadIn[0].length)) {
      instruction = unix.slice(0, narrowHeading.index);
      rawBody = unix.slice(narrowHeading.index + narrowHeading[0].length);
    } else if (narrowLeadIn) {
      const splitEnd = narrowLeadIn.index + narrowLeadIn[0].length;
      instruction = unix.slice(0, splitEnd);
      rawBody = unix.slice(splitEnd);
    } else {
      if (OLD_VERSION_OR_CONFLICT_RE.test(withoutFences) || AMBIGUOUS_CHOICE_RE.test(withoutFences)) {
        return { kind: "ambiguous" };
      }
      return { kind: "none" };
    }
  }

  const normalizedInst = instruction.normalize("NFKC");
  if (OLD_VERSION_OR_CONFLICT_RE.test(normalizedInst) || AMBIGUOUS_CHOICE_RE.test(normalizedInst)) {
    return { kind: "ambiguous" };
  }

  const unwrapped = unwrapSinglePlainScriptFence(rawBody);
  if (!unwrapped) return { kind: "none" };
  if (normalizeInlineChars(unwrapped).length < 4) return { kind: "none" };
  return { kind: "script", text: unwrapped };
}

/**
 * 剥离用户消息中的全部内嵌稿件区块（复用 delegation-intent 既有切分与本模块新稿/旧稿/备选稿标题和引导词），
 * 仅保留用户真实指令区供指令事实消费：
 * - 旧稿/备选稿/多版本标题仅用于保守排除，防止稿内词句污染指令判定，绝不放开旧稿授权。
 */
export function stripEmbeddedScriptBlocksForInstruction(rawText: string): string {
  const { instruction } = splitInstructionAndEmbeddedScript(rawText.normalize("NFKC"));
  let cutIdx: number | null = null;
  const updateCut = (idx: number) => {
    if (cutIdx === null || idx < cutIdx) cutIdx = idx;
  };
  for (const re of [NARROW_NEW_SCRIPT_HEADING_RE, OTHER_OR_ALT_DRAFT_HEADING_RE]) {
    re.lastIndex = 0;
    const match = re.exec(instruction);
    if (match) updateCut(match.index);
  }
  const leadInMatch = NARROW_NEW_SCRIPT_LEAD_IN_RE.exec(instruction);
  if (leadInMatch) {
    updateCut(leadInMatch.index + leadInMatch[0].length);
  }
  return (cutIdx !== null ? instruction.slice(0, cutIdx) : instruction).trim();
}

/**
 * 从同轮/续办源已核实用户原文列表中提取唯一权威内嵌新稿：
 * - 无单独真实新稿、存在旧新冲突或存在多份不同内嵌稿时一律返回 null，保留原行为。
 */
export function extractAuthoritativeTurnInlineScript(texts: readonly string[]): string | null {
  if (texts.length === 0) return null;
  let foundText: string | null = null;
  let foundNorm: string | null = null;
  for (const raw of texts) {
    const res = extractSingleMessageInlineScript(raw);
    if (res.kind === "ambiguous") return null;
    if (res.kind === "script") {
      const norm = normalizeInlineChars(res.text);
      if (!foundNorm) {
        foundText = res.text;
        foundNorm = norm;
      } else if (foundNorm !== norm) {
        return null;
      }
    }
  }
  return foundText;
}
