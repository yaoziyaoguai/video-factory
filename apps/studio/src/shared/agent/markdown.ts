import type { MarkdownContent, MarkdownSection } from "./generated/contracts.js";

// 分段 Markdown 的唯一文本序列化：保留原有格式供图片/视频/Colab/Flow 在途生产提示词
// 与 Flow 授权摘要（flowQuoteInputDigest）使用，避免影响已绑定旧稿与在途生产哈希。
export function markdownFullText(content: Pick<MarkdownContent, "text" | "sections" | "narrationText">): string {
  const body = content.sections?.length
    ? [content.text.trim(), ...content.sections.map(section => `## ${section.title}\n\n${section.text.trim()}`)].filter(Boolean).join("\n\n")
    : content.text;
  return content.narrationText === undefined ? body : `${body}\n\n## 旁白原文\n\n${content.narrationText}`;
}

// 仅用于显示链（正式审阅与流式草稿）的共享判断：未分段且正文与旁白逐字完全相同
// （至多忽略首尾空白）时，正文只是旁白镜像；不按标题、相似度或截断猜测。
export function isDuplicatePlainNarration(content: {
  text?: unknown;
  sections?: unknown;
  narrationText?: unknown;
}): boolean {
  if (content.sections !== undefined && (!Array.isArray(content.sections) || content.sections.length > 0)) {
    return false;
  }
  if (typeof content.text !== "string" || typeof content.narrationText !== "string") {
    return false;
  }
  const narration = content.narrationText.trim();
  return narration.length > 0 && content.text.trim() === narration;
}

// 方案有逐字旁白时只读该值；独立稿仍按原有完整正文朗读，不把镜头说明送进配音。
export function speechText(content: MarkdownContent): string {
  return content.narrationText ?? markdownFullText(content);
}

// 完整正文＝全局说明＋有序段落；总量边界沿用单一 64000，不变成每段各 64000。
export function markdownTotalLength(content: Pick<MarkdownContent, "text" | "sections" | "narrationText">): number {
  return content.text.length + (content.narrationText?.length ?? 0) + (content.sections ?? []).reduce(
    (sum, section) => sum + section.title.length + section.text.length, 0);
}

export function markdownSectionMap(content: Pick<MarkdownContent, "sections">): Map<string, MarkdownSection> {
  return new Map((content.sections ?? []).map(section => [section.id, section]));
}
