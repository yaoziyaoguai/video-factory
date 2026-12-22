// 独立自含的内嵌新稿纯解析器（零外部正则裁判模块依赖）：
// 仅用于识别显式带独立标题行或引导行附带的正文新稿（如“<指令>\n\n新稿：\n第一句。第二句。”），
// 存在多版/多代码块/旧新冲突时一律返回 null，绝不捏造确认或授予权限。

const SCRIPT_HEADING_LINE_RE =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:【|\[)?(?:(?:新|新版|完整|最新|以下|下面|本次|本版)的?)?(?:讲解稿|讲解词|解说稿|解说词|旁白稿|旁白词|旁白|口播稿|口播词|口播|配音稿|配音词|配音文案|字幕稿|字幕内容|台词|台词稿|脚本正文|脚本文案|视频文案|演讲稿|朗读稿|画外音|新稿|新版稿|最新稿|新版文稿|新文稿|新文案|新脚本)(?:全文|正文|内容|如下)?(?:】|\])?[ \t]*[:：]?[ \t]*(?=\n(?:[ \t]*\n)?[^\n]*\S)/gu;
const SCRIPT_LEAD_IN_RE =
  /(?:讲解词|讲解稿|解说词|解说稿|旁白|口播|配音|台词|字幕|文案|脚本|新稿|新版稿|最新稿|新文稿)(?:内容|正文)?(?:按下文|见下文|如下文|如下|在下文)[。:：\s]*(?=\n(?:[ \t]*\n)?[^\n]*\S)/u;
const QUOTED_SCRIPT_HEADING_RE =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:【|\[)?(?:(?:引用|参考|附带|以下|下面|原|客户)?(?:稿件|文稿)|原话|引文)(?:全文|正文|内容|如下)?(?:】|\])?[ \t]*[:：]?[ \t]*(?=\n(?:[ \t]*\n)?[^\n]*\S)/gu;
const OTHER_OR_ALT_DRAFT_HEADING_RE =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:【|\[)?(?:(?:旧|旧版|原本?|原版)的?(?:稿|文稿|文案|台词|口播稿?|旁白稿?|讲解稿?|解说稿?|脚本)?|初稿|草稿|备选稿|候选稿|另一版|版本\s*[A-Za-z0-9一二三四]|方案\s*[A-Za-z0-9一二三四]|稿\s*[A-Za-z0-9一二三四]|新稿\s*[A-Za-z0-9一二三四]|(?:第一|第二|第三|第1|第2|第3)(?:版|稿|套)(?:文案|口播|台词|旁白|脚本|稿)?)(?:全文|正文|内容|如下)?(?:】|\])?[ \t]*[:：]?[ \t]*(?=\n(?:[ \t]*\n)?[^\n]*\S)/giu;
const OLD_OR_AMBIGUOUS_RE =
  /(?:(?<!(?:不|不要|不用|别|勿|未|没|禁止))(?:就用旧版|保留旧版|用旧稿|按旧台词|旧版对照|旧稿对照|对照旧稿|新旧稿(?:对照|对比))|二选一|两版|两个版本|多个版本|哪版更好|未定稿|还没定稿|先别按新稿|仅供参考)/u;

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
  return ALLOWED_SCRIPT_FENCE_LANGS.has(lang) ? (match[2] ?? "").trim() : null;
}

function extractSingleMessageInlineScript(
  rawText: string,
): { kind: "script"; text: string } | { kind: "ambiguous" } | { kind: "none" } {
  const unix = rawText.replace(/\r\n?/g, "\n");
  if (!unix.trim()) return { kind: "none" };
  const fenceMatches = unix.match(/```[\s\S]*?```/g) ?? [];
  if (fenceMatches.length >= 2) return { kind: "ambiguous" };
  const withoutFences = unix.replace(/```[\s\S]*?```/g, " ");

  OTHER_OR_ALT_DRAFT_HEADING_RE.lastIndex = 0;
  if (OTHER_OR_ALT_DRAFT_HEADING_RE.test(withoutFences)) return { kind: "ambiguous" };

  SCRIPT_HEADING_LINE_RE.lastIndex = 0;
  const headings = [...unix.matchAll(SCRIPT_HEADING_LINE_RE)];
  if (headings.length > 1) return { kind: "ambiguous" };

  let instruction = "";
  let rawBody = "";
  const heading = headings[0];
  const leadIn = SCRIPT_LEAD_IN_RE.exec(unix);
  if (heading && (!leadIn || (heading.index ?? 0) <= leadIn.index + leadIn[0].length)) {
    const start = heading.index ?? 0;
    instruction = unix.slice(0, start);
    rawBody = unix.slice(start + heading[0].length);
  } else if (leadIn) {
    const splitEnd = leadIn.index + leadIn[0].length;
    instruction = unix.slice(0, splitEnd);
    rawBody = unix.slice(splitEnd);
  } else {
    return OLD_OR_AMBIGUOUS_RE.test(withoutFences) ? { kind: "ambiguous" } : { kind: "none" };
  }

  if (OLD_OR_AMBIGUOUS_RE.test(instruction.normalize("NFKC"))) return { kind: "ambiguous" };
  const unwrapped = unwrapSinglePlainScriptFence(rawBody);
  if (!unwrapped || normalizeInlineChars(unwrapped).length < 4) return { kind: "none" };
  return { kind: "script", text: unwrapped };
}

/** 将消息拆分为前置指令区与显式标题/代码块附带稿件区（自含实现，无外部正则模块依赖）。 */
export function splitEmbeddedScriptForInstruction(rawText: string): {
  instruction: string;
  embeddedScript: string;
} {
  const normalized = rawText.normalize("NFKC").replace(/\r\n?/g, "\n");
  const embeddedChunks: string[] = [];
  const withoutFences = normalized.replace(/```[\s\S]*?```/g, match => {
    embeddedChunks.push(match);
    return " ";
  });
  let cutIdx: number | null = null;
  const updateCut = (idx: number) => {
    if (cutIdx === null || idx < cutIdx) cutIdx = idx;
  };
  for (const re of [SCRIPT_HEADING_LINE_RE, QUOTED_SCRIPT_HEADING_RE]) {
    re.lastIndex = 0;
    const m = re.exec(withoutFences);
    if (m) updateCut(m.index);
  }
  const lead = SCRIPT_LEAD_IN_RE.exec(withoutFences);
  if (lead) updateCut(lead.index + lead[0].length);
  if (cutIdx === null) {
    return { instruction: withoutFences.trim(), embeddedScript: embeddedChunks.join("\n") };
  }
  embeddedChunks.push(withoutFences.slice(cutIdx));
  return {
    instruction: withoutFences.slice(0, cutIdx).trim(),
    embeddedScript: embeddedChunks.join("\n"),
  };
}

/** 剥离消息中附带的内嵌稿件区块，仅保留前置文本。 */
export function stripEmbeddedScriptBlocksForInstruction(rawText: string): string {
  const { instruction } = splitEmbeddedScriptForInstruction(rawText);
  OTHER_OR_ALT_DRAFT_HEADING_RE.lastIndex = 0;
  const match = OTHER_OR_ALT_DRAFT_HEADING_RE.exec(instruction);
  return (match ? instruction.slice(0, match.index) : instruction).trim();
}

/** 从同轮用户消息中提取唯一明确附带的内嵌新稿；多版、多义或冲突返回 null。 */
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
