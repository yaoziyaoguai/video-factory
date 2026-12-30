import { deflateRawSync } from "node:zlib";

import { AgentError } from "./errors.js";

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface ArticleSectionInput {
  id: string;
  title: string;
  text: string;
}

export interface WechatSlotImageRef {
  url: string;
  caption?: string | null;
  alt?: string;
}

export interface WechatInlineHtmlInput {
  title: string;
  markdown: string;
  sections?: readonly ArticleSectionInput[];
  imagesBySlot: ReadonlyMap<string, WechatSlotImageRef>;
  /** 默认 true：将非 https://mp.weixin.qq.com/ 的外部超链接安全降级为纯文本（适配个人公众号外链规范）。 */
  stripExternalLinks?: boolean;
}

export interface WechatInlineHtmlResult {
  html: string;
  referencedSlots: string[];
  strippedLinkCount: number;
  /** 可见正文 Unicode 码点数（供核对公众号正文 < 20,000 字限制）。 */
  charCount: number;
  /** 输出 HTML 的 UTF-8 字节长度（供核对公众号 draft/add < 1 MiB 限制）。 */
  byteLength: number;
}

export interface DocxSlotImageInput {
  bytes: Buffer;
  mimeType: string;
  width?: number;
  height?: number;
  caption?: string | null;
}

export interface BuildArticleDocxInput {
  title: string;
  author?: string | null;
  summary?: string | null;
  markdown: string;
  sections?: readonly ArticleSectionInput[];
  imagesBySlot: ReadonlyMap<string, DocxSlotImageInput>;
}

export interface CleanArticleMarkdownSlotMeta {
  caption?: string | null;
  alt?: string | null;
  url?: string | null;
}

export interface CleanArticleMarkdownInput {
  title?: string;
  markdown: string;
  sections?: readonly ArticleSectionInput[];
  imagesBySlot?: ReadonlyMap<string, CleanArticleMarkdownSlotMeta>;
  /**
   * frame-media://<slotKey> 的导出策略：
   * - "placeholder"（默认）：转为 `> [配图：<说明>]`，避免外部平台残留不可解析的内部协议；
   * - "url"：若 imagesBySlot 提供真实 url 则输出 `![alt](url)`，否则回退为占位引用；
   * - "preserve"：保留原始 `![alt](frame-media://<slotKey>)`。
   */
  mediaSlotMode?: "placeholder" | "url" | "preserve";
  /** 为 true 时若正文未以一级标题开头则自动前置 `# <title>`。 */
  includeTitleHeading?: boolean;
}

export type RichTextSanitizedCounts = {
  externalLinks: number;
  bareUrls: number;
  leadGenPhrases: number;
};

export type RichTextArticleSegment =
  | { kind: "html"; html: string; plainText: string }
  | { kind: "image"; slotKey: string; assetKey: string; ordinal: number; caption: string | null; alt: string | null };

export interface RichTextArticleSlotMeta {
  caption?: string | null;
  alt?: string | null;
}

export interface CompileRichTextArticleInput {
  title: string;
  summary?: string | null;
  markdown: string;
  sections?: readonly ArticleSectionInput[];
  imagesBySlot?: ReadonlyMap<string, RichTextArticleSlotMeta>;
  /** 默认 true：剥离非白名单外部超链接、裸 URL 与网盘分享链接（含提取码）。 */
  sanitizeExternalLinks?: boolean;
  /** 默认跟随 sanitizeExternalLinks：清除微信号、QQ 群、导流手机号等明确私域引流短语。 */
  sanitizeLeadGen?: boolean;
  /** 允许保留超链接 href 与裸 URL 的白名单前缀（默认空数组）。 */
  allowedUrlPrefixes?: readonly string[];
  /** 为 true 且正文首块不含“核心摘要”时，在顶部前置 GEO 核心摘要导语引用块。 */
  prependGeoSummaryLead?: boolean;
}

export type RichTextArticlePackageResult = {
  fullHtml: string;
  plainText: string;
  summaryLead: string | null;
  segments: RichTextArticleSegment[];
  referencedSlots: string[];
  sanitizedCounts: RichTextSanitizedCounts;
  charCount: number;
};

export interface SuggestArticleAlternateTitlesInput {
  title: string;
  summary?: string | null;
  markdown: string;
  sections?: readonly ArticleSectionInput[];
  maxCount: number;
  minChars: number;
  maxChars: number;
}

const FRAME_MEDIA_PREFIX = "frame-media://";
const WECHAT_ALLOWED_LINK_PREFIX = "https://mp.weixin.qq.com/";
const DOCX_MAX_WIDTH_EMU = 5_303_520; // 5.8 in * 914400 EMU/in
const DOCX_MAX_HEIGHT_EMU = 7_132_320; // 7.8 in * 914400 EMU/in
const EMU_PER_PIXEL_96DPI = 9_525;

// eslint-disable-next-line no-control-regex
const ILLEGAL_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/**
 * 纯二进制嗅探 PNG / JPEG / WEBP 真实像素宽高（零外部依赖，损坏或未知头部返回 null）。
 */
export function sniffImageDimensions(bytes: Buffer, _mimeType?: string): ImageDimensions | null {
  if (!Buffer.isBuffer(bytes) || bytes.length < 10) return null;

  // 1) PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    bytes.length >= 24
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
    && bytes.toString("ascii", 12, 16) === "IHDR"
  ) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0 && width <= 262_144 && height <= 262_144) {
      return { width, height };
    }
    return null;
  }

  // 2) JPEG: FF D8 ... SOFn (C0..C3, C5..C7, C9..CB, CD..CF)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const segLen = bytes.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (segLen < 7 || offset + 7 > bytes.length) return null;
        const height = bytes.readUInt16BE(offset + 3);
        const width = bytes.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
        return null;
      }
      offset += segLen;
    }
    return null;
  }

  // 3) WEBP: RIFF <size> WEBP <VP8 |VP8L|VP8X>
  if (
    bytes.length >= 25
    && bytes.toString("ascii", 0, 4) === "RIFF"
    && bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunkType = bytes.toString("ascii", 12, 16);
    if (chunkType === "VP8 " && bytes.length >= 30) {
      if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        const width = bytes.readUInt16LE(26) & 0x3fff;
        const height = bytes.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
      return null;
    }
    if (chunkType === "VP8L" && bytes.length >= 25) {
      if (bytes[20] !== 0x2f) return null;
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const width = 1 + (b0 | ((b1 & 0x3f) << 8));
      const height = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    if (chunkType === "VP8X" && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
  }

  return null;
}

// ============================================================================
// Markdown 组装与轻量确定性 AST 解析器
// ============================================================================

type TableAlign = "left" | "center" | "right";

type InlineNode =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: InlineNode[] }
  | { kind: "em"; children: InlineNode[] }
  | { kind: "del"; children: InlineNode[] }
  | { kind: "br" }
  | { kind: "link"; href: string; title?: string; children: InlineNode[] }
  | { kind: "image"; src: string; alt: string; title?: string };

interface ListItemNode {
  indent: number;
  inlines: InlineNode[];
}

type BlockNode =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: InlineNode[]; plainText: string }
  | { kind: "paragraph"; inlines: InlineNode[] }
  | { kind: "image"; src: string; alt: string; title?: string }
  | { kind: "code_block"; language: string; code: string }
  | { kind: "blockquote"; blocks: BlockNode[] }
  | { kind: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { kind: "table"; alignments: TableAlign[]; headers: InlineNode[][]; rows: InlineNode[][][] }
  | { kind: "hr" };

function combineMarkdownAndSections(markdown: string, sections?: readonly ArticleSectionInput[]): string {
  const normalizedBase = (markdown ?? "").replace(/\r\n?/g, "\n");
  if (!sections || sections.length === 0) {
    return normalizedBase;
  }
  const parts: string[] = [];
  if (normalizedBase.trim().length > 0) {
    parts.push(normalizedBase.trim());
  }
  for (const section of sections) {
    const secTitle = (section.title ?? "").replace(/\r\n?/g, "\n").trim();
    const secText = (section.text ?? "").replace(/\r\n?/g, "\n").trim();
    if (secTitle && secText) {
      parts.push(`## ${secTitle}\n\n${secText}`);
    } else if (secTitle) {
      parts.push(`## ${secTitle}`);
    } else if (secText) {
      parts.push(secText);
    }
  }
  return parts.join("\n\n");
}

function parseSlotKey(src: string): string | null {
  const trimmed = src.trim();
  if (!trimmed.startsWith(FRAME_MEDIA_PREFIX)) return null;
  const slotKey = trimmed.slice(FRAME_MEDIA_PREFIX.length).trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(slotKey) ? slotKey : null;
}

function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return /^https?:\/\/[^\s<>"]+$/i.test(trimmed);
}

function isWechatAllowedUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === "https://mp.weixin.qq.com" || trimmed.startsWith(WECHAT_ALLOWED_LINK_PREFIX);
}

function parseLinkTargetAndTitle(rawInsideParens: string): { href: string; title?: string } | null {
  const trimmed = rawInsideParens.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("<")) {
    const closeIdx = trimmed.indexOf(">");
    if (closeIdx < 1) return null;
    const href = trimmed.slice(1, closeIdx).trim();
    const rest = trimmed.slice(closeIdx + 1).trim();
    if (!rest) return { href };
    const titleMatch = /^["'](.*)["']$/.exec(rest);
    return titleMatch ? { href, title: titleMatch[1]! } : { href };
  }
  const match = /^(\S+)(?:\s+["']([\s\S]*)["'])?$/.exec(trimmed);
  if (!match) return null;
  return match[2] !== undefined
    ? { href: match[1]!, title: match[2] }
    : { href: match[1]! };
}

function findMatchingBracket(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "`") {
      const tickEnd = src.indexOf("`", i + 1);
      if (tickEnd !== -1) {
        i = tickEnd;
        continue;
      }
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(src: string, openIdx: number): number {
  let depth = 0;
  let inQuotes: '"' | "'" | null = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inQuotes) {
      if (ch === inQuotes) inQuotes = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (i > openIdx && /\s/.test(src[i - 1]!)) {
        inQuotes = ch;
        continue;
      }
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseInlines(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = nodes.at(-1);
    if (prev?.kind === "text") prev.text += chunk;
    else nodes.push({ kind: "text", text: chunk });
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // 硬换行或普通换行
    if (ch === "\n") {
      nodes.push({ kind: "br" });
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1]!;
      if (next === "\n") {
        nodes.push({ kind: "br" });
        i += 2;
        continue;
      }
      if ("\\`*_{}[]()#+-.!|~>".includes(next)) {
        pushText(next);
        i += 2;
        continue;
      }
    }

    // 行内代码 `...` 或 ``...``
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const fence = "`".repeat(ticks);
      const closeIdx = text.indexOf(fence, i + ticks);
      if (closeIdx !== -1) {
        let code = text.slice(i + ticks, closeIdx);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        nodes.push({ kind: "code", text: code });
        i = closeIdx + ticks;
        continue;
      }
      pushText(fence);
      i += ticks;
      continue;
    }

    // 图片 ![alt](src "title")
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findMatchingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          const alt = text.slice(i + 2, closeBracket).replace(/\\([[\]()])/g, "$1");
          const parsedTarget = parseLinkTargetAndTitle(text.slice(closeBracket + 2, closeParen));
          if (parsedTarget) {
            nodes.push({
              kind: "image",
              src: parsedTarget.href,
              alt,
              ...(parsedTarget.title !== undefined ? { title: parsedTarget.title } : {}),
            });
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // 链接 [label](href "title")
    if (ch === "[") {
      const closeBracket = findMatchingBracket(text, i);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          const labelRaw = text.slice(i + 1, closeBracket);
          const parsedTarget = parseLinkTargetAndTitle(text.slice(closeBracket + 2, closeParen));
          if (parsedTarget) {
            nodes.push({
              kind: "link",
              href: parsedTarget.href,
              ...(parsedTarget.title !== undefined ? { title: parsedTarget.title } : {}),
              children: parseInlines(labelRaw),
            });
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // 删除线 ~~...~~
    if (ch === "~" && text[i + 1] === "~") {
      const closeIdx = text.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        nodes.push({ kind: "del", children: parseInlines(text.slice(i + 2, closeIdx)) });
        i = closeIdx + 2;
        continue;
      }
    }

    // 粗斜体 ***...***
    if (text.startsWith("***", i)) {
      const closeIdx = text.indexOf("***", i + 3);
      if (closeIdx > i + 3) {
        nodes.push({
          kind: "strong",
          children: [{ kind: "em", children: parseInlines(text.slice(i + 3, closeIdx)) }],
        });
        i = closeIdx + 3;
        continue;
      }
    }

    // 粗体 **...** 或 __...__
    if (text.startsWith("**", i) || text.startsWith("__", i)) {
      const marker = text.slice(i, i + 2);
      const closeIdx = text.indexOf(marker, i + 2);
      if (closeIdx > i + 2) {
        nodes.push({ kind: "strong", children: parseInlines(text.slice(i + 2, closeIdx)) });
        i = closeIdx + 2;
        continue;
      }
    }

    // 斜体 *...* 或 _..._
    if (ch === "*" || ch === "_") {
      const next = text[i + 1];
      const prevChar = i > 0 ? text[i - 1]! : "";
      // 下划线在单词/标识符内部（如 frame_media_1）不视作斜体
      const intrawordUnderscore = ch === "_" && /[A-Za-z0-9]/.test(prevChar) && Boolean(next && /[A-Za-z0-9]/.test(next));
      if (!intrawordUnderscore && next && !/\s/.test(next)) {
        let closeIdx = i + 1;
        let found = -1;
        while (closeIdx < text.length) {
          const idx = text.indexOf(ch, closeIdx);
          if (idx === -1) break;
          if (text[idx - 1] !== "\\" && !/\s/.test(text[idx - 1]!)) {
            if (ch !== "_" || idx + 1 >= text.length || !/[A-Za-z0-9]/.test(text[idx + 1]!)) {
              found = idx;
              break;
            }
          }
          closeIdx = idx + 1;
        }
        if (found > i + 1) {
          nodes.push({ kind: "em", children: parseInlines(text.slice(i + 1, found)) });
          i = found + 1;
          continue;
        }
      }
    }

    pushText(ch);
    i += 1;
  }
  return nodes;
}

function inlinesToPlainText(nodes: readonly InlineNode[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "code":
        out += node.text;
        break;
      case "br":
        out += "\n";
        break;
      case "image":
        out += node.alt;
        break;
      case "strong":
      case "em":
      case "del":
      case "link":
        out += inlinesToPlainText(node.children);
        break;
    }
  }
  return out;
}

const MAX_TABLE_COLUMNS = 64;
const MAX_ARTICLE_TABLE_CELLS = 20_000;
const MAX_BLOCKQUOTE_DEPTH = 32;
const RICH_HTML_SEGMENT_SOFT_LIMIT = 190_000;
const RICH_HTML_SEGMENT_HARD_LIMIT = 200_000;
const RICH_PLAIN_TEXT_HARD_LIMIT = 200_000;
const RICH_FULL_HTML_HARD_LIMIT = 300_000;
const RICH_MAX_SEGMENTS = 160;

interface TableCellBudget {
  remainingCells: number;
}

function splitPipeTableCells(line: string, maxCells?: number): string[] | null {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed[i + 1]!;
      if (next === "|") {
        cur += "|";
        i += 1;
        continue;
      }
      cur += ch + next;
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      if (maxCells !== undefined && cells.length > maxCells) return null;
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  if (maxCells !== undefined && cells.length > maxCells) return null;
  return cells;
}

function parseTableDelimiterRow(line: string): TableAlign[] | null {
  if (!line.includes("|") && !line.includes("-")) return null;
  const cells = splitPipeTableCells(line, MAX_TABLE_COLUMNS);
  if (!cells || cells.length === 0 || cells.length > MAX_TABLE_COLUMNS) return null;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : "left");
  }
  return alignments;
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  return /^([-*_])(?:\s*\1){2,}$/.test(trimmed);
}

function matchFenceStart(line: string): { char: "`" | "~"; length: number; language: string } | null {
  const m = /^\s*(`{3,}|~{3,})([^`~]*)$/.exec(line);
  if (!m) return null;
  const fence = m[1]!;
  return {
    char: fence[0] as "`" | "~",
    length: fence.length,
    language: (m[2] ?? "").trim().split(/\s+/)[0] ?? "",
  };
}

function parseBlocks(
  rawText: string,
  tableBudget: TableCellBudget = { remainingCells: MAX_ARTICLE_TABLE_CELLS },
  blockquoteDepth = 0,
): BlockNode[] {
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  const canOpenPipeTableAt = (lineIdx: number): { alignments: TableAlign[]; headerCells: string[] } | null => {
    if (lineIdx + 1 >= lines.length) return null;
    const headerLine = lines[lineIdx]!;
    if (!headerLine.includes("|")) return null;
    const alignments = parseTableDelimiterRow(lines[lineIdx + 1]!);
    if (!alignments || alignments.length === 0 || alignments.length > MAX_TABLE_COLUMNS) return null;
    if (tableBudget.remainingCells < alignments.length) return null;
    const headerCells = splitPipeTableCells(headerLine, MAX_TABLE_COLUMNS);
    if (!headerCells || headerCells.length !== alignments.length) return null;
    return { alignments, headerCells };
  };

  const pushParagraphOrStandaloneImage = (paraLines: string[]) => {
    const joined = paraLines.join("\n").trim();
    if (!joined) return;
    const inlines = parseInlines(joined);
    if (inlines.length === 1 && inlines[0]!.kind === "image") {
      const img = inlines[0]!;
      blocks.push({
        kind: "image",
        src: img.src,
        alt: img.alt,
        ...(img.title !== undefined ? { title: img.title } : {}),
      });
      return;
    }
    // 若段落内混排了独立配图，按图片节点切分为有序段落 + 独立配图块，保证图片居中与图注不丢失
    if (inlines.some(n => n.kind === "image")) {
      let buf: InlineNode[] = [];
      const flushBuf = () => {
        // 去除切分边缘多余换行
        while (buf.length > 0 && buf[0]!.kind === "br") buf.shift();
        while (buf.length > 0 && buf.at(-1)!.kind === "br") buf.pop();
        if (buf.length > 0 && inlinesToPlainText(buf).trim().length > 0) {
          blocks.push({ kind: "paragraph", inlines: buf });
        }
        buf = [];
      };
      for (const node of inlines) {
        if (node.kind === "image") {
          flushBuf();
          blocks.push({
            kind: "image",
            src: node.src,
            alt: node.alt,
            ...(node.title !== undefined ? { title: node.title } : {}),
          });
        } else {
          buf.push(node);
        }
      }
      flushBuf();
      return;
    }
    blocks.push({ kind: "paragraph", inlines });
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // 1) 围栏代码块
    const fence = matchFenceStart(line);
    if (fence) {
      const closeRe = new RegExp(`^\\s*${fence.char}{${fence.length},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      blocks.push({ kind: "code_block", language: fence.language, code: codeLines.join("\n") });
      continue;
    }

    // 2) 标题 H1..H6
    const headingMatch = /^\s*(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const rawHeading = headingMatch[2]!.replace(/\s+#+\s*$/, "").trim();
      const inlines = parseInlines(rawHeading);
      blocks.push({
        kind: "heading",
        level,
        inlines,
        plainText: inlinesToPlainText(inlines).trim(),
      });
      i += 1;
      continue;
    }

    // 3) 分割线
    if (isHorizontalRule(line)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // 4) 引用块
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && (/^\s*>\s?/.test(lines[i]!) || (lines[i]!.trim().length > 0 && quoteLines.length > 0 && !/^\s*(?:#{1,6}\s|```|~~~)/.test(lines[i]!)))) {
        if (/^\s*>\s?/.test(lines[i]!)) {
          quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
          i += 1;
        } else {
          break;
        }
      }
      if (blockquoteDepth >= MAX_BLOCKQUOTE_DEPTH) {
        let flatParaLines: string[] = [];
        const flushFlatPara = () => {
          if (flatParaLines.length > 0) {
            pushParagraphOrStandaloneImage(flatParaLines);
            flatParaLines = [];
          }
        };
        for (const quoteLine of quoteLines) {
          const stripped = quoteLine.replace(/^(?:\s*>\s?)+/, "").trim();
          if (stripped.length === 0) {
            flushFlatPara();
          } else {
            flatParaLines.push(stripped);
          }
        }
        flushFlatPara();
      } else {
        blocks.push({ kind: "blockquote", blocks: parseBlocks(quoteLines.join("\n"), tableBudget, blockquoteDepth + 1) });
      }
      continue;
    }

    // 5) 管道表格（当前行含 | 且下一行是合法对齐分隔行，限制列数 <= 64 且全文累计单元格 <= 20,000）
    const openedTable = canOpenPipeTableAt(i);
    if (openedTable) {
      const { alignments, headerCells } = openedTable;
      const colCount = alignments.length;
      tableBudget.remainingCells -= colCount;
      const headers = headerCells.map(cell => parseInlines(cell));
      const rows: InlineNode[][][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (rowLine.trim().length === 0 || !rowLine.includes("|")) break;
        if (matchFenceStart(rowLine) || /^\s*#{1,6}\s+/.test(rowLine)) break;
        if (tableBudget.remainingCells < colCount) break;
        const rawCells = splitPipeTableCells(rowLine, MAX_TABLE_COLUMNS) ?? [rowLine.trim()];
        tableBudget.remainingCells -= colCount;
        const normalizedRow = Array.from({ length: colCount }, (_, colIdx) => parseInlines(rawCells[colIdx] ?? ""));
        rows.push(normalizedRow);
        i += 1;
      }
      blocks.push({ kind: "table", alignments, headers, rows });
      continue;
    }

    // 6) 无序 / 有序列表
    const ulMatch = /^(\s*)([-*+])\s+([\s\S]*)$/.exec(line);
    const olMatch = ulMatch ? null : /^(\s*)(\d+)[.)]\s+([\s\S]*)$/.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const start = olMatch ? Math.max(1, Number.parseInt(olMatch[2]!, 10) || 1) : 1;
      const items: ListItemNode[] = [];
      while (i < lines.length) {
        const curLine = lines[i]!;
        if (curLine.trim().length === 0) {
          // 列表项之间允许单个空行（前提是下一行仍是同型列表项）
          const nextLine = lines[i + 1];
          const nextMatches = nextLine !== undefined && (
            ordered ? /^\s*\d+[.)]\s+/.test(nextLine) : /^\s*[-*+]\s+/.test(nextLine)
          );
          if (nextMatches) {
            i += 1;
            continue;
          }
          break;
        }
        if (isHorizontalRule(curLine) || matchFenceStart(curLine) || /^\s*#{1,6}\s+/.test(curLine)) break;
        const itemMatch = ordered
          ? /^(\s*)\d+[.)]\s+([\s\S]*)$/.exec(curLine)
          : /^(\s*)[-*+]\s+([\s\S]*)$/.exec(curLine);
        if (!itemMatch) break;
        const indentSpaces = itemMatch[1]!.replace(/\t/g, "  ").length;
        const indent = Math.min(3, Math.floor(indentSpaces / 2));
        const itemLines = [itemMatch[2]!.trim()];
        i += 1;
        // 吸收缩进续行
        while (i < lines.length) {
          const cont = lines[i]!;
          if (cont.trim().length === 0) break;
          if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(cont) || /^\s*(?:#{1,6}\s|>\s?|```|~~~)/.test(cont) || isHorizontalRule(cont)) {
            break;
          }
          if (/^\s{2,}|\t/.test(cont)) {
            itemLines.push(cont.trim());
            i += 1;
          } else {
            break;
          }
        }
        items.push({ indent, inlines: parseInlines(itemLines.join("\n")) });
      }
      blocks.push({ kind: "list", ordered, start, items });
      continue;
    }

    // 7) 普通段落（遇到空行或其他块级起始符终止）
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim().length === 0) break;
      if (
        matchFenceStart(next)
        || /^\s*#{1,6}\s+/.test(next)
        || isHorizontalRule(next)
        || /^\s*>\s?/.test(next)
        || /^\s*(?:[-*+]|\d+[.)])\s+/.test(next)
      ) {
        break;
      }
      if (canOpenPipeTableAt(i)) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    pushParagraphOrStandaloneImage(paraLines);
  }

  return blocks;
}

function stripDuplicateLeadingTitleBlock(blocks: readonly BlockNode[], title: string): BlockNode[] {
  const cleanTitle = title.trim();
  if (!cleanTitle || blocks.length === 0) return [...blocks];
  const first = blocks[0]!;
  if (first.kind === "heading" && first.level === 1 && first.plainText.trim() === cleanTitle) {
    return blocks.slice(1);
  }
  return [...blocks];
}

// ============================================================================
// 1. 微信公众号白名单内联样式 HTML 转换器
// ============================================================================

function sanitizeXmlText(raw: string): string {
  return raw.replace(ILLEGAL_XML_CONTROL_RE, "");
}

function escapeHtml(raw: string): string {
  return sanitizeXmlText(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(raw: string): string {
  return escapeHtml(raw)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const WECHAT_STYLES = {
  root: "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC',sans-serif;font-size:15px;line-height:1.8;color:#2b2b2b;word-break:break-word;letter-spacing:0.3px;",
  h1: "margin:28px 0 14px;padding:0 0 8px 12px;border-left:4px solid #1f2329;border-bottom:1px solid #eceef2;font-size:21px;line-height:1.45;font-weight:700;color:#14161a;",
  h2: "margin:26px 0 12px;padding-left:12px;border-left:4px solid #1f2329;font-size:18px;line-height:1.48;font-weight:700;color:#14161a;",
  h3: "margin:20px 0 10px;font-size:16.5px;line-height:1.5;font-weight:700;color:#1f2329;",
  h4: "margin:16px 0 8px;font-size:15.5px;line-height:1.55;font-weight:700;color:#2b2f36;",
  p: "margin:0 0 16px;font-size:15px;line-height:1.8;color:#2b2b2b;",
  quote: "margin:18px 0;padding:12px 16px;background-color:#f7f8fa;border-left:3px solid #8c939d;border-radius:0 6px 6px 0;color:#555a64;font-size:14px;line-height:1.75;",
  quoteP: "margin:0 0 8px;font-size:14px;line-height:1.75;color:#555a64;",
  quotePLast: "margin:0;font-size:14px;line-height:1.75;color:#555a64;",
  pre: "margin:18px 0;padding:14px 16px;background-color:#f5f6f8;border:1px solid #e5e6eb;border-radius:8px;font-family:Menlo,Monaco,Consolas,'Courier New',monospace;font-size:13px;line-height:1.65;color:#1f2329;white-space:pre-wrap;word-wrap:break-word;",
  preCode: "font-family:inherit;font-size:inherit;color:inherit;background-color:transparent;padding:0;",
  inlineCode: "padding:2px 6px;margin:0 2px;background-color:#f2f3f5;border-radius:4px;font-family:Menlo,Monaco,Consolas,'Courier New',monospace;font-size:13.5px;color:#c7254e;",
  ul: "margin:0 0 16px;padding-left:22px;color:#2b2b2b;",
  ol: "margin:0 0 16px;padding-left:22px;color:#2b2b2b;",
  li: "margin:6px 0;font-size:15px;line-height:1.75;color:#2b2b2b;",
  table: "width:100%;margin:18px 0;border-collapse:collapse;font-size:14px;line-height:1.6;color:#2b2b2b;",
  th: "padding:10px 12px;background-color:#f5f6f8;border:1px solid #dfe2e8;font-weight:700;color:#1f2329;",
  td: "padding:9px 12px;border:1px solid #e5e6eb;color:#2b2b2b;",
  hr: "margin:24px 0;border:0;border-top:1px solid #e5e6eb;",
  figure: "margin:20px 0;text-align:center;",
  img: "max-width:100%;height:auto;border-radius:8px;display:block;margin:0 auto;",
  caption: "margin:8px 0 0;font-size:13px;line-height:1.5;color:#86909c;text-align:center;",
  link: "color:#576b95;text-decoration:none;border-bottom:1px solid #576b95;",
} as const;

export function renderWechatInlineHtml(input: WechatInlineHtmlInput): WechatInlineHtmlResult {
  const stripExternalLinks = input.stripExternalLinks !== false;
  const fullMarkdown = combineMarkdownAndSections(input.markdown, input.sections);
  const blocks = stripDuplicateLeadingTitleBlock(parseBlocks(fullMarkdown), input.title);

  const referencedSlots: string[] = [];
  const seenSlots = new Set<string>();
  let strippedLinkCount = 0;
  const visibleTextChunks: string[] = [];

  const recordSlot = (slotKey: string) => {
    if (!seenSlots.has(slotKey)) {
      seenSlots.add(slotKey);
      referencedSlots.push(slotKey);
    }
  };

  const renderImageBlock = (src: string, alt: string, title?: string): string => {
    const slotKey = parseSlotKey(src);
    let resolvedUrl: string;
    let resolvedAlt = alt.trim();
    let resolvedCaption: string | null = title?.trim() || null;

    if (slotKey !== null) {
      recordSlot(slotKey);
      const bound = input.imagesBySlot.get(slotKey);
      if (!bound || !bound.url.trim()) {
        throw new Error(`长文配图槽位 "${slotKey}" 未提供有效的图片地址，无法生成微信公众号 HTML。`);
      }
      resolvedUrl = bound.url.trim();
      if (!resolvedAlt && bound.alt) resolvedAlt = bound.alt.trim();
      const boundCaption = bound.caption !== undefined ? bound.caption : null;
      resolvedCaption = (boundCaption?.trim() || resolvedAlt || resolvedCaption) ?? null;
    } else if (isSafeHttpUrl(src)) {
      resolvedUrl = src.trim();
      if (!resolvedCaption && resolvedAlt) resolvedCaption = resolvedAlt;
    } else {
      throw new Error(`微信公众号 HTML 拒绝不安全或无法识别的图片地址：${src}`);
    }

    if (resolvedCaption) visibleTextChunks.push(resolvedCaption);
    const captionHtml = resolvedCaption
      ? `<p style="${WECHAT_STYLES.caption}">${escapeHtml(resolvedCaption)}</p>`
      : "";
    return `<section style="${WECHAT_STYLES.figure}"><img src="${escapeHtmlAttr(resolvedUrl)}" alt="${escapeHtmlAttr(resolvedAlt)}" style="${WECHAT_STYLES.img}" />${captionHtml}</section>`;
  };

  const renderInlines = (nodes: readonly InlineNode[]): string => {
    let out = "";
    for (const node of nodes) {
      switch (node.kind) {
        case "text":
          visibleTextChunks.push(node.text);
          out += escapeHtml(node.text);
          break;
        case "code":
          visibleTextChunks.push(node.text);
          out += `<code style="${WECHAT_STYLES.inlineCode}">${escapeHtml(node.text)}</code>`;
          break;
        case "br":
          visibleTextChunks.push("\n");
          out += "<br />";
          break;
        case "strong":
          out += `<strong style="font-weight:700;color:#14161a;">${renderInlines(node.children)}</strong>`;
          break;
        case "em":
          out += `<em style="font-style:italic;">${renderInlines(node.children)}</em>`;
          break;
        case "del":
          out += `<del style="color:#86909c;">${renderInlines(node.children)}</del>`;
          break;
        case "image":
          out += renderImageBlock(node.src, node.alt, node.title);
          break;
        case "link": {
          const innerHtml = renderInlines(node.children);
          const href = node.href.trim();
          const allowAnchor = isSafeHttpUrl(href) && (!stripExternalLinks || isWechatAllowedUrl(href));
          if (allowAnchor) {
            out += `<a href="${escapeHtmlAttr(href)}" style="${WECHAT_STYLES.link}">${innerHtml}</a>`;
          } else {
            if (!isWechatAllowedUrl(href)) strippedLinkCount += 1;
            out += innerHtml;
          }
          break;
        }
      }
    }
    return out;
  };

  const renderBlockList = (list: readonly BlockNode[], insideQuote = false): string => {
    const htmlParts: string[] = [];
    for (let idx = 0; idx < list.length; idx++) {
      const block = list[idx]!;
      const isLast = idx === list.length - 1;
      switch (block.kind) {
        case "heading": {
          const tag = `h${block.level}`;
          const style = block.level === 1
            ? WECHAT_STYLES.h1
            : block.level === 2
              ? WECHAT_STYLES.h2
              : block.level === 3
                ? WECHAT_STYLES.h3
                : WECHAT_STYLES.h4;
          htmlParts.push(`<${tag} style="${style}">${renderInlines(block.inlines)}</${tag}>`);
          visibleTextChunks.push("\n");
          break;
        }
        case "paragraph": {
          const pStyle = insideQuote
            ? (isLast ? WECHAT_STYLES.quotePLast : WECHAT_STYLES.quoteP)
            : WECHAT_STYLES.p;
          htmlParts.push(`<p style="${pStyle}">${renderInlines(block.inlines)}</p>`);
          visibleTextChunks.push("\n");
          break;
        }
        case "image":
          htmlParts.push(renderImageBlock(block.src, block.alt, block.title));
          visibleTextChunks.push("\n");
          break;
        case "code_block":
          visibleTextChunks.push(block.code, "\n");
          htmlParts.push(
            `<pre style="${WECHAT_STYLES.pre}"><code style="${WECHAT_STYLES.preCode}">${escapeHtml(block.code)}</code></pre>`,
          );
          break;
        case "blockquote":
          htmlParts.push(`<blockquote style="${WECHAT_STYLES.quote}">${renderBlockList(block.blocks, true)}</blockquote>`);
          break;
        case "list": {
          const tag = block.ordered ? "ol" : "ul";
          const listStyle = block.ordered ? WECHAT_STYLES.ol : WECHAT_STYLES.ul;
          const startAttr = block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
          const itemsHtml = block.items
            .map(item => {
              const indentPx = item.indent > 0 ? `margin-left:${item.indent * 18}px;` : "";
              const content = renderInlines(item.inlines);
              visibleTextChunks.push("\n");
              return `<li style="${WECHAT_STYLES.li}${indentPx}">${content}</li>`;
            })
            .join("");
          htmlParts.push(`<${tag}${startAttr} style="${listStyle}">${itemsHtml}</${tag}>`);
          break;
        }
        case "table": {
          const theadCells = block.headers
            .map((cell, colIdx) => {
              const align = block.alignments[colIdx] ?? "left";
              const html = renderInlines(cell);
              visibleTextChunks.push(" ");
              return `<th style="${WECHAT_STYLES.th}text-align:${align};">${html}</th>`;
            })
            .join("");
          const tbodyRows = block.rows
            .map(row => {
              const tds = row
                .map((cell, colIdx) => {
                  const align = block.alignments[colIdx] ?? "left";
                  const html = renderInlines(cell);
                  visibleTextChunks.push(" ");
                  return `<td style="${WECHAT_STYLES.td}text-align:${align};">${html}</td>`;
                })
                .join("");
              visibleTextChunks.push("\n");
              return `<tr>${tds}</tr>`;
            })
            .join("");
          htmlParts.push(
            `<table style="${WECHAT_STYLES.table}"><thead><tr>${theadCells}</tr></thead><tbody>${tbodyRows}</tbody></table>`,
          );
          break;
        }
        case "hr":
          htmlParts.push(`<hr style="${WECHAT_STYLES.hr}" />`);
          break;
      }
    }
    return htmlParts.join("");
  };

  const bodyHtml = renderBlockList(blocks);
  const html = `<section style="${WECHAT_STYLES.root}">${bodyHtml}</section>`;
  const plainVisible = sanitizeXmlText(visibleTextChunks.join("")).trim();
  const charCount = [...plainVisible].length;
  const byteLength = Buffer.byteLength(html, "utf8");

  return {
    html,
    referencedSlots,
    strippedLinkCount,
    charCount,
    byteLength,
  };
}

// ============================================================================
// 2. 零外部依赖标准 OpenXML (.docx) 生成器
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipFileEntry {
  name: string;
  data: Buffer;
  storeOnly?: boolean;
}

/**
 * 确定性极简 ZIP 打包器（无 Data Descriptor，UTF-8 文件名标志，兼容 Word / 知乎专栏 / 百度文库 / Python zipfile）。
 */
function buildDeterministicZip(entries: readonly ZipFileEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let localOffset = 0;

  // 固定 DOS 时间戳 2026-01-01 00:00:00，确保相同输入产出字节级确定性 .docx
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const uncompressedSize = entry.data.length;
    const checksum = crc32(entry.data);
    const deflated = entry.storeOnly ? entry.data : deflateRawSync(entry.data, { level: 6 });
    const useDeflate = !entry.storeOnly && deflated.length < uncompressedSize;
    const payload = useDeflate ? deflated : entry.data;
    const method = useDeflate ? 8 : 0;
    const compressedSize = payload.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localChunks.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(localOffset, 42);

    centralChunks.push(centralHeader, nameBytes);
    localOffset += 30 + nameBytes.length + compressedSize;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function escapeXml(raw: string): string {
  return sanitizeXmlText(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function resolveDocxImageFormat(bytes: Buffer, declaredMime: string): { ext: "png" | "jpeg" | "webp"; contentType: string } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: "png", contentType: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpeg", contentType: "image/jpeg" };
  }
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return { ext: "webp", contentType: "image/webp" };
  }
  const lower = declaredMime.trim().toLowerCase();
  if (lower === "image/jpeg" || lower === "image/jpg") return { ext: "jpeg", contentType: "image/jpeg" };
  if (lower === "image/webp") return { ext: "webp", contentType: "image/webp" };
  return { ext: "png", contentType: "image/png" };
}

function computeDocxImageExtentEmu(widthPx: number, heightPx: number): { cx: number; cy: number } {
  const safeW = Number.isFinite(widthPx) && widthPx > 0 ? widthPx : 1200;
  const safeH = Number.isFinite(heightPx) && heightPx > 0 ? heightPx : 800;
  const naturalCx = safeW * EMU_PER_PIXEL_96DPI;
  const naturalCy = safeH * EMU_PER_PIXEL_96DPI;
  const scale = Math.min(1, DOCX_MAX_WIDTH_EMU / naturalCx, DOCX_MAX_HEIGHT_EMU / naturalCy);
  return {
    cx: Math.max(9_525, Math.round(naturalCx * scale)),
    cy: Math.max(9_525, Math.round(naturalCy * scale)),
  };
}

function buildDocxStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Noto Sans SC" w:hAnsi="Noto Sans SC" w:eastAsia="PingFang SC" w:cs="Microsoft YaHei"/>
        <w:color w:val="2B2B2B"/>
        <w:sz w:val="22"/>
        <w:szCs w:val="22"/>
        <w:lang w:val="en-US" w:eastAsia="zh-CN"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="160" w:line="360" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:spacing w:before="120" w:after="240" w:line="320" w:lineRule="auto"/>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:bCs/>
      <w:color w:val="14161A"/>
      <w:sz w:val="44"/>
      <w:szCs w:val="44"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="320" w:after="140" w:line="320" w:lineRule="auto"/>
      <w:outlineLvl w:val="0"/>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:bCs/>
      <w:color w:val="14161A"/>
      <w:sz w:val="34"/>
      <w:szCs w:val="34"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="280" w:after="120" w:line="320" w:lineRule="auto"/>
      <w:outlineLvl w:val="1"/>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:bCs/>
      <w:color w:val="14161A"/>
      <w:sz w:val="29"/>
      <w:szCs w:val="29"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="220" w:after="100" w:line="320" w:lineRule="auto"/>
      <w:outlineLvl w:val="2"/>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:bCs/>
      <w:color w:val="1F2329"/>
      <w:sz w:val="25"/>
      <w:szCs w:val="25"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/>
    <w:basedOn w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:pBdr>
        <w:left w:val="single" w:sz="18" w:space="10" w:color="8C939D"/>
      </w:pBdr>
      <w:shd w:val="clear" w:color="auto" w:fill="F7F8FA"/>
      <w:ind w:left="360" w:right="180"/>
      <w:spacing w:before="120" w:after="120" w:line="340" w:lineRule="auto"/>
    </w:pPr>
    <w:rPr>
      <w:color w:val="555A64"/>
      <w:sz w:val="21"/>
      <w:szCs w:val="21"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CodeBlock">
    <w:name w:val="Code Block"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:pBdr>
        <w:top w:val="single" w:sz="4" w:space="6" w:color="E5E6EB"/>
        <w:left w:val="single" w:sz="4" w:space="8" w:color="E5E6EB"/>
        <w:bottom w:val="single" w:sz="4" w:space="6" w:color="E5E6EB"/>
        <w:right w:val="single" w:sz="4" w:space="8" w:color="E5E6EB"/>
      </w:pBdr>
      <w:shd w:val="clear" w:color="auto" w:fill="F5F6F8"/>
      <w:spacing w:before="140" w:after="140" w:line="280" w:lineRule="auto"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Noto Sans SC" w:cs="Consolas"/>
      <w:color w:val="1F2329"/>
      <w:sz w:val="19"/>
      <w:szCs w:val="19"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Caption">
    <w:name w:val="caption"/>
    <w:basedOn w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:jc w:val="center"/>
      <w:spacing w:before="60" w:after="200" w:line="280" w:lineRule="auto"/>
    </w:pPr>
    <w:rPr>
      <w:color w:val="86909C"/>
      <w:sz w:val="19"/>
      <w:szCs w:val="19"/>
    </w:rPr>
  </w:style>
</w:styles>`;
}

interface DocxRunStyle {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  color?: string;
  underline?: boolean;
}

export function buildArticleDocx(input: BuildArticleDocxInput): Buffer {
  const fullMarkdown = combineMarkdownAndSections(input.markdown, input.sections);
  const blocks = stripDuplicateLeadingTitleBlock(parseBlocks(fullMarkdown), input.title);

  interface EmbeddedMediaRecord {
    rId: string;
    fileName: string;
    ext: "png" | "jpeg" | "webp";
    contentType: string;
    bytes: Buffer;
    cx: number;
    cy: number;
    caption: string | null;
  }

  const mediaBySlot = new Map<string, EmbeddedMediaRecord>();
  const mediaList: EmbeddedMediaRecord[] = [];
  const hyperlinkRels: Array<{ rId: string; href: string }> = [];
  const hyperlinkByUrl = new Map<string, string>();
  let docPrSeq = 1;

  const ensureSlotEmbedded = (slotKey: string): EmbeddedMediaRecord => {
    const existing = mediaBySlot.get(slotKey);
    if (existing) return existing;
    const src = input.imagesBySlot.get(slotKey);
    if (!src || !Buffer.isBuffer(src.bytes) || src.bytes.length === 0) {
      throw new Error(`长文配图槽位 "${slotKey}" 缺少图像字节数据，无法嵌入 .docx 文档。`);
    }
    const format = resolveDocxImageFormat(src.bytes, src.mimeType);
    const sniffed = sniffImageDimensions(src.bytes, src.mimeType);
    const widthPx = sniffed?.width ?? src.width ?? 1200;
    const heightPx = sniffed?.height ?? src.height ?? 800;
    const { cx, cy } = computeDocxImageExtentEmu(widthPx, heightPx);
    const idx = mediaList.length + 1;
    const record: EmbeddedMediaRecord = {
      rId: `rIdImg${idx}`,
      fileName: `image${idx}.${format.ext}`,
      ext: format.ext,
      contentType: format.contentType,
      bytes: src.bytes,
      cx,
      cy,
      caption: src.caption?.trim() || null,
    };
    mediaList.push(record);
    mediaBySlot.set(slotKey, record);
    return record;
  };

  const ensureHyperlinkRel = (href: string): string => {
    const existing = hyperlinkByUrl.get(href);
    if (existing) return existing;
    const rId = `rIdLink${hyperlinkRels.length + 1}`;
    hyperlinkRels.push({ rId, href });
    hyperlinkByUrl.set(href, rId);
    return rId;
  };

  const renderRunProps = (style: DocxRunStyle): string => {
    const tags: string[] = [];
    if (style.code) {
      tags.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Noto Sans SC" w:cs="Consolas"/>');
      tags.push('<w:shd w:val="clear" w:color="auto" w:fill="F2F3F5"/>');
      tags.push('<w:sz w:val="20"/><w:szCs w:val="20"/>');
    }
    if (style.bold) tags.push("<w:b/><w:bCs/>");
    if (style.italic) tags.push("<w:i/><w:iCs/>");
    if (style.strike) tags.push("<w:strike/>");
    if (style.underline) tags.push('<w:u w:val="single"/>');
    if (style.color) tags.push(`<w:color w:val="${style.color}"/>`);
    else if (style.code) tags.push('<w:color w:val="C7254E"/>');
    return tags.length > 0 ? `<w:rPr>${tags.join("")}</w:rPr>` : "";
  };

  const renderTextRun = (text: string, style: DocxRunStyle): string => {
    if (!text) return "";
    const parts = text.split("\n");
    const rPr = renderRunProps(style);
    const inner = parts
      .map((seg, idx) => `${idx > 0 ? "<w:br/>" : ""}${seg.length > 0 ? `<w:t xml:space="preserve">${escapeXml(seg)}</w:t>` : ""}`)
      .join("");
    return inner ? `<w:r>${rPr}${inner}</w:r>` : "";
  };

  const renderDrawingRun = (record: EmbeddedMediaRecord, descr: string): string => {
    const id = docPrSeq++;
    const safeDescr = escapeXml(descr || record.fileName);
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${record.cx}" cy="${record.cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${id}" name="Picture ${id}" descr="${safeDescr}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${escapeXml(record.fileName)}" descr="${safeDescr}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${record.rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${record.cx}" cy="${record.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  };

  const renderDocxInlines = (nodes: readonly InlineNode[], inherited: DocxRunStyle = {}): string => {
    let xml = "";
    for (const node of nodes) {
      switch (node.kind) {
        case "text":
          xml += renderTextRun(node.text, inherited);
          break;
        case "code":
          xml += renderTextRun(node.text, { ...inherited, code: true });
          break;
        case "br":
          xml += "<w:r><w:br/></w:r>";
          break;
        case "strong":
          xml += renderDocxInlines(node.children, { ...inherited, bold: true });
          break;
        case "em":
          xml += renderDocxInlines(node.children, { ...inherited, italic: true });
          break;
        case "del":
          xml += renderDocxInlines(node.children, { ...inherited, strike: true, color: "86909C" });
          break;
        case "image": {
          const slotKey = parseSlotKey(node.src);
          if (slotKey !== null) {
            const rec = ensureSlotEmbedded(slotKey);
            xml += renderDrawingRun(rec, node.alt || rec.caption || slotKey);
          } else {
            xml += renderTextRun(node.alt ? `[图片：${node.alt}]` : `[图片]`, { ...inherited, color: "86909C" });
          }
          break;
        }
        case "link": {
          const href = node.href.trim();
          if (isSafeHttpUrl(href)) {
            const rId = ensureHyperlinkRel(href);
            const innerRuns = renderDocxInlines(node.children, { ...inherited, color: "576B95", underline: true });
            xml += `<w:hyperlink r:id="${rId}">${innerRuns}</w:hyperlink>`;
          } else {
            xml += renderDocxInlines(node.children, inherited);
          }
          break;
        }
      }
    }
    return xml;
  };

  const bodyElements: string[] = [];

  // 文档主标题与作者/摘要导语
  const cleanTitle = input.title.trim();
  if (cleanTitle) {
    bodyElements.push(`<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>${renderTextRun(cleanTitle, {})}</w:p>`);
  }
  const cleanAuthor = input.author?.trim();
  if (cleanAuthor) {
    bodyElements.push(
      `<w:p><w:pPr><w:spacing w:before="0" w:after="160"/></w:pPr>${renderTextRun(`作者：${cleanAuthor}`, { color: "86909C" })}</w:p>`,
    );
  }
  const cleanSummary = input.summary?.trim();
  if (cleanSummary) {
    bodyElements.push(`<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr>${renderTextRun(cleanSummary, {})}</w:p>`);
  }

  const emitBlocks = (list: readonly BlockNode[], insideQuote = false): void => {
    for (const block of list) {
      switch (block.kind) {
        case "heading": {
          const styleId = block.level === 1 ? "Heading1" : block.level === 2 ? "Heading2" : "Heading3";
          bodyElements.push(
            `<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>${renderDocxInlines(block.inlines)}</w:p>`,
          );
          break;
        }
        case "paragraph": {
          const pPr = insideQuote ? '<w:pPr><w:pStyle w:val="Quote"/></w:pPr>' : "";
          bodyElements.push(`<w:p>${pPr}${renderDocxInlines(block.inlines)}</w:p>`);
          break;
        }
        case "image": {
          const slotKey = parseSlotKey(block.src);
          if (slotKey !== null) {
            const rec = ensureSlotEmbedded(slotKey);
            const captionText = (rec.caption || block.alt.trim() || block.title?.trim()) ?? null;
            bodyElements.push(
              `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="160" w:after="${captionText ? "60" : "200"}"/></w:pPr>${renderDrawingRun(rec, captionText ?? slotKey)}</w:p>`,
            );
            if (captionText) {
              bodyElements.push(
                `<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr>${renderTextRun(captionText, {})}</w:p>`,
              );
            }
          } else {
            const fallbackLabel = block.alt.trim() ? `[配图：${block.alt.trim()}]` : `[配图：${block.src.trim()}]`;
            bodyElements.push(
              `<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr>${renderTextRun(fallbackLabel, {})}</w:p>`,
            );
          }
          break;
        }
        case "code_block": {
          const codeLines = block.code.split("\n");
          const runs = codeLines
            .map((ln, idx) => `${idx > 0 ? "<w:r><w:br/></w:r>" : ""}<w:r><w:t xml:space="preserve">${escapeXml(ln)}</w:t></w:r>`)
            .join("");
          bodyElements.push(`<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr>${runs}</w:p>`);
          break;
        }
        case "blockquote":
          emitBlocks(block.blocks, true);
          break;
        case "list": {
          block.items.forEach((item, idx) => {
            const prefix = block.ordered ? `${block.start + idx}. ` : "• ";
            const leftTwips = 360 + item.indent * 360;
            bodyElements.push(
              `<w:p><w:pPr><w:ind w:left="${leftTwips}" w:hanging="240"/><w:spacing w:before="40" w:after="80"/></w:pPr>${renderTextRun(prefix, { bold: block.ordered })}${renderDocxInlines(item.inlines)}</w:p>`,
            );
          });
          break;
        }
        case "table": {
          const colCount = Math.max(1, block.alignments.length);
          const colWidthTwips = Math.floor(9026 / colCount);
          const gridCols = Array.from({ length: colCount }, () => `<w:gridCol w:w="${colWidthTwips}"/>`).join("");
          const renderRow = (cells: readonly InlineNode[][], isHeader: boolean): string => {
            const tcs = cells
              .map((cell, colIdx) => {
                const align = block.alignments[colIdx] ?? "left";
                const jc = align === "center" ? "center" : align === "right" ? "right" : "left";
                const shd = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="F5F6F8"/>' : "";
                const runs = renderDocxInlines(cell, isHeader ? { bold: true } : {});
                return `<w:tc><w:tcPr><w:tcW w:w="${colWidthTwips}" w:type="dxa"/>${shd}<w:tcMar><w:top w:w="100" w:type="dxa"/><w:left w:w="140" w:type="dxa"/><w:bottom w:w="100" w:type="dxa"/><w:right w:w="140" w:type="dxa"/></w:tcMar></w:tcPr><w:p><w:pPr><w:jc w:val="${jc}"/><w:spacing w:before="40" w:after="40" w:line="280" w:lineRule="auto"/></w:pPr>${runs}</w:p></w:tc>`;
              })
              .join("");
            return `<w:tr>${isHeader ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${tcs}</w:tr>`;
          };
          const headerXml = renderRow(block.headers, true);
          const bodyXml = block.rows.map(r => renderRow(r, false)).join("");
          bodyElements.push(
            `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="DFE2E8"/><w:left w:val="single" w:sz="4" w:space="0" w:color="DFE2E8"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="DFE2E8"/><w:right w:val="single" w:sz="4" w:space="0" w:color="DFE2E8"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="E5E6EB"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="E5E6EB"/></w:tblBorders><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${headerXml}${bodyXml}</w:tbl>`,
          );
          break;
        }
        case "hr":
          bodyElements.push(
            '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="E5E6EB"/></w:pBdr><w:spacing w:before="180" w:after="180"/></w:pPr></w:p>',
          );
          break;
      }
    }
  };

  emitBlocks(blocks);

  // 确保至少包含一个段落，满足 ECMA-376 <w:body> 结构要求
  if (bodyElements.length === 0) {
    bodyElements.push("<w:p/>");
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${bodyElements.join("\n    ")}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const usedExtensions = new Map<string, string>();
  for (const media of mediaList) {
    usedExtensions.set(media.ext, media.contentType);
  }
  const mediaDefaultTypes = [...usedExtensions.entries()]
    .map(([ext, ct]) => `  <Default Extension="${ext}" ContentType="${ct}"/>`)
    .join("\n");

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
${mediaDefaultTypes ? `${mediaDefaultTypes}\n` : ""}  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelLines = [
    '  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    ...mediaList.map(
      m => `  <Relationship Id="${m.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.fileName}"/>`,
    ),
    ...hyperlinkRels.map(
      h => `  <Relationship Id="${h.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(h.href)}" TargetMode="External"/>`,
    ),
  ];
  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${docRelLines.join("\n")}
</Relationships>`;

  const zipEntries: ZipFileEntry[] = [
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRelsXml, "utf8") },
    { name: "word/document.xml", data: Buffer.from(documentXml, "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(docRelsXml, "utf8") },
    { name: "word/styles.xml", data: Buffer.from(buildDocxStylesXml(), "utf8") },
    ...mediaList.map(m => ({
      name: `word/media/${m.fileName}`,
      data: m.bytes,
      storeOnly: true,
    })),
  ];

  return buildDeterministicZip(zipEntries);
}

// ============================================================================
// 3. 干净 Markdown 导出器（供企鹅号原生 Markdown 预填及本地 .md 下载）
// ============================================================================

export function renderCleanArticleMarkdown(input: CleanArticleMarkdownInput): string {
  const mode = input.mediaSlotMode ?? "placeholder";
  const combined = combineMarkdownAndSections(input.markdown, input.sections);
  const lines = combined.split("\n");
  const outLines: string[] = [];

  let activeFence: { char: "`" | "~"; length: number } | null = null;

  const rewriteMediaImagesOutsideCode = (segment: string): string => {
    if (mode === "preserve") return segment;
    return segment.replace(/!\[([^\]]*)\]\((frame-media:\/\/([A-Za-z0-9_-]{1,64})(?:\s+["'][^"']*["'])?)\)/g, (_full, rawAlt: string, _rawTarget: string, slotKey: string) => {
      const meta = input.imagesBySlot?.get(slotKey);
      const label = (meta?.caption?.trim() || rawAlt.trim() || meta?.alt?.trim() || slotKey).replace(/\s+/g, " ");
      if (mode === "url" && meta?.url?.trim()) {
        return `![${label}](${meta.url.trim()})`;
      }
      return `\n> [配图：${label}]\n`;
    });
  };

  const transformLinePreservingInlineCode = (line: string): string => {
    if (!line.includes(FRAME_MEDIA_PREFIX) || mode === "preserve") return line;
    let out = "";
    let idx = 0;
    while (idx < line.length) {
      const tickStart = line.indexOf("`", idx);
      if (tickStart === -1) {
        out += rewriteMediaImagesOutsideCode(line.slice(idx));
        break;
      }
      out += rewriteMediaImagesOutsideCode(line.slice(idx, tickStart));
      let ticks = 1;
      while (tickStart + ticks < line.length && line[tickStart + ticks] === "`") ticks += 1;
      const fence = "`".repeat(ticks);
      const tickEnd = line.indexOf(fence, tickStart + ticks);
      if (tickEnd === -1) {
        out += line.slice(tickStart);
        break;
      }
      out += line.slice(tickStart, tickEnd + ticks);
      idx = tickEnd + ticks;
    }
    return out;
  };

  for (const line of lines) {
    if (activeFence) {
      const closeRe = new RegExp(`^\\s*${activeFence.char}{${activeFence.length},}\\s*$`);
      if (closeRe.test(line)) activeFence = null;
      outLines.push(line);
      continue;
    }
    const fence = matchFenceStart(line);
    if (fence) {
      activeFence = { char: fence.char, length: fence.length };
      outLines.push(line);
      continue;
    }
    outLines.push(transformLinePreservingInlineCode(line));
  }

  let body = outLines.join("\n").trim();
  const cleanTitle = input.title?.trim();
  if (input.includeTitleHeading && cleanTitle) {
    const startsWithSameH1 = new RegExp(`^#\\s+${cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(?:\\n|$)`).test(body);
    if (!startsWithSameH1) {
      body = body ? `# ${cleanTitle}\n\n${body}` : `# ${cleanTitle}`;
    }
  }

  // 折叠连续多余空行（代码围栏外）至最多单空行
  const finalLines = body.split("\n");
  const compact: string[] = [];
  let inCode = false;
  let fenceInfo: { char: "`" | "~"; length: number } | null = null;
  let blankRun = 0;
  for (const ln of finalLines) {
    if (inCode && fenceInfo) {
      if (new RegExp(`^\\s*${fenceInfo.char}{${fenceInfo.length},}\\s*$`).test(ln)) {
        inCode = false;
        fenceInfo = null;
      }
      compact.push(ln);
      continue;
    }
    const f = matchFenceStart(ln);
    if (f) {
      inCode = true;
      fenceInfo = { char: f.char, length: f.length };
      blankRun = 0;
      compact.push(ln);
      continue;
    }
    if (ln.trim().length === 0) {
      blankRun += 1;
      if (blankRun <= 1) compact.push("");
    } else {
      blankRun = 0;
      compact.push(ln.replace(/[ \t]+$/g, ""));
    }
  }

  const trimmedResult = compact.join("\n").trim();
  return trimmedResult ? `${trimmedResult}\n` : "";
}

// ============================================================================
// 4. 跨平台外链/私域导流确定性净化器 + GEO 摘要与 L1/L2 分段富文本编译器
// ============================================================================

const NETDISK_OR_BARE_URL_RE = new RegExp(
  [
    // 1) 主流网盘分享链接（支持带或不带 http(s):// / www.，并一并吸收紧随其后的提取码）
    String.raw`<?(?:https?:\/\/)?(?:www\.)?(?:pan\.baidu\.com|pan\.quark\.cn|aliyundrive\.com|alipan\.com|(?:[A-Za-z0-9-]+\.)?lanzou[A-Za-z0-9]*\.com|123pan\.com|drive\.uc\.cn|cloud\.189\.cn)\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+>?(?:[\s，,；;、/|（(【[]*(?:(?:网盘|分享)?(?:提取码|访问码|分享密码|密码))\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）】\]]*)?`,
    // 2) 通用 http(s):// 裸外部链接（仅匹配 ASCII URL 字符，防止吞噬紧邻中文与全角标点）
    String.raw`<?https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+>?(?:[\s，,；;（(]*(?:提取码|访问码)\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）]*)?`,
    // 3) 通用 www. 裸域名链接
    String.raw`(?<![A-Za-z0-9_@.-])www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?(?:[\s，,；;（(]*(?:提取码|访问码)\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）]*)?`,
    // 4) 脱离 URL 单独残留的网盘提取码短语（要求带明确“网盘/云盘”前缀或冒号分隔，不误伤“提取码率”等正常技术词）
    String.raw`(?:百度|夸克|阿里|蓝奏)(?:网盘|云盘)?\s*提取码\s*[:：]?\s*[A-Za-z0-9]{4,8}(?![A-Za-z0-9])`,
    String.raw`提取码\s*[:：]\s*[A-Za-z0-9]{4,8}(?![A-Za-z0-9])`,
  ].join("|"),
  "gi",
);

const LEAD_GEN_PHRASE_PATTERNS: readonly RegExp[] = [
  // 微信号 / 明确导流动作 + 微信同音变体（收紧 +V/+v 边界与分隔符，绝不误伤 React+Vite5、C++Version 等技术词）
  /(?:加我?|添加|私信|联系|扫码加|备注)?(?:个人|客服|助理|老师|作者)?\s*微信号\s*[:：]?\s*[A-Za-z0-9_-]{5,28}/gi,
  /(?:加我?|添加|私信|联系|扫码加|备注)(?:个人|客服|助理|老师|作者)?\s*(?:微信|威信|V信|薇信|vx|VX|Vx)(?:号)?\s*[:：]?\s*[A-Za-z0-9_-]{4,28}/gi,
  /(?:加我?|添加|私信|联系|扫码加|备注)(?:个人|客服|助理|老师|作者)?\s*\+[Vv](?:号\s*[:：]?\s*|\s*[:：]\s*|\s+)[A-Za-z0-9_-]{4,28}/g,
  /(?<![A-Za-z0-9_])(?:威信|V信|薇信)(?:号)?\s*[:：]?\s*[A-Za-z0-9_-]{4,28}/gi,
  /(?<![A-Za-z0-9_+])\+[Vv](?:号\s*[:：]?\s*|\s*[:：]\s*|\s+)[A-Za-z0-9_-]{4,28}/g,
  /(?<![A-Za-z0-9_])(?:微信|vx|VX|Vx)\s*[:：]\s*[A-Za-z0-9_-]{4,28}/g,
  /(?<![A-Za-z0-9_])(?:vx|VX)\s+[A-Za-z][A-Za-z0-9_-]{3,27}/g,
  // QQ 群与导流 QQ 号（严格排除 4 位年份/端口号）
  /(?:(?:加|进|入|联系|官方|交流|粉丝|读者)\s*)?(?<![A-Za-z0-9_])(?:QQ群|qq群|扣扣群|企鹅群)(?:号)?\s*[:：]?\s*[1-9]\d{4,11}(?!\d)/g,
  /(?:(?:加|联系)(?:我|客服|助理)?\s*)(?<![A-Za-z0-9_])(?:QQ|qq|扣扣)(?:号)?\s*[:：]?\s*[1-9]\d{4,11}(?!\d)/g,
  /(?<![A-Za-z0-9_])(?:QQ|qq|扣扣)(?:号)?\s*[:：]\s*[1-9]\d{4,11}(?!\d)/g,
  // 导流联系电话 / 手机号（严格限定中国大陆 11 位手机号且带明确导流前缀，不误伤版本号/分辨率/普通数值）
  /(?:联系电话|咨询电话|客服电话|商务电话|合作电话|热线电话|联系手机|手机号|手机|电话)\s*[:：]?\s*(?:\+?86[-\s]?)?1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}(?!\d)/g,
];

function countUnicodeChars(text: string): number {
  return [...text].length;
}

function sliceUnicodeChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const cps = [...text];
  return cps.length <= maxChars ? text : cps.slice(0, maxChars).join("");
}

function isAllowedExternalUrl(rawUrl: string, allowedPrefixes: readonly string[]): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#")) return true;
  const unwrapped = trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1).trim() : trimmed;
  return allowedPrefixes.some(prefix => prefix.length > 0 && unwrapped.startsWith(prefix));
}

function countChar(str: string, target: string): number {
  let total = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === target) total += 1;
  }
  return total;
}

function splitUrlCoreAndTrailingPunct(rawMatch: string): { core: string; trailing: string } {
  // 若末尾包含提取码（含右括号闭合），整体视作网盘分享短语，不拆分尾标点
  if (/(?:提取码|访问码|密码)\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）】\]]*$/i.test(rawMatch)) {
    return { core: rawMatch, trailing: "" };
  }
  if (rawMatch.startsWith("<") && rawMatch.endsWith(">")) {
    return { core: rawMatch, trailing: "" };
  }
  let core = rawMatch;
  let trailing = "";
  while (core.length > 0) {
    const last = core.at(-1)!;
    if (/[.,;:!?'"`]/.test(last)) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(core, ")") > countChar(core, "(")) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(core, "]") > countChar(core, "[")) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    break;
  }
  return { core, trailing };
}

function tidyProseAfterRemoval(raw: string): string {
  return raw
    // 清理因剥离括号内链接/微信号残留的空括号
    .replace(/（\s*[,，;；、/|]*\s*）|\(\s*[,，;；、/|]*\s*\)|【\s*[,，;；、/|]*\s*】/g, "")
    // 折叠连续重复标点
    .replace(/([，,；;、])\s*[，,；;、]+/g, "$1")
    .replace(/([。！？!?])\s*[，,；;、]+/g, "$1")
    // 去除中文标点前多余空格与连续水平空白（保留换行符）
    .replace(/[ \t]+([，。！？；：、）】》])/g, "$1")
    .replace(/([（【《])[ \t]+/g, "$1")
    .replace(/[ \t]{2,}/g, " ");
}

function sanitizePlainTextSegment(
  rawText: string,
  options: {
    sanitizeExternalLinks: boolean;
    sanitizeLeadGen: boolean;
    allowedUrlPrefixes: readonly string[];
  },
  counts: RichTextSanitizedCounts,
): string {
  let current = rawText;
  let mutated = false;

  if (options.sanitizeExternalLinks) {
    current = current.replace(NETDISK_OR_BARE_URL_RE, (fullMatch) => {
      const { core, trailing } = splitUrlCoreAndTrailingPunct(fullMatch);
      if (!core || isAllowedExternalUrl(core, options.allowedUrlPrefixes)) {
        return fullMatch;
      }
      counts.bareUrls += 1;
      mutated = true;
      return trailing;
    });
  }

  if (options.sanitizeLeadGen) {
    for (const pattern of LEAD_GEN_PHRASE_PATTERNS) {
      current = current.replace(pattern, () => {
        counts.leadGenPhrases += 1;
        mutated = true;
        return "";
      });
    }
  }

  return mutated ? tidyProseAfterRemoval(current) : current;
}

function sanitizeContiguousTextLeaves(
  leaves: Array<{ text: string }>,
  options: {
    sanitizeExternalLinks: boolean;
    sanitizeLeadGen: boolean;
    allowedUrlPrefixes: readonly string[];
  },
  counts: RichTextSanitizedCounts,
): void {
  if (leaves.length === 0) return;
  if (leaves.length === 1) {
    leaves[0]!.text = sanitizePlainTextSegment(leaves[0]!.text, options, counts);
    return;
  }

  let combined = "";
  const ownerList: number[] = [];
  for (let leafIdx = 0; leafIdx < leaves.length; leafIdx++) {
    const chunk = leaves[leafIdx]!.text;
    combined += chunk;
    for (let k = 0; k < chunk.length; k++) {
      ownerList.push(leafIdx);
    }
  }
  if (!combined) return;

  let owners = ownerList;
  let mutated = false;

  const applyRegexDeletes = (
    pattern: RegExp,
    resolveDeleteRange: (fullMatch: string, matchStart: number) => { start: number; end: number } | null,
  ) => {
    const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    const ranges: Array<{ start: number; end: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(combined)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const range = resolveDeleteRange(m[0], m.index);
      if (range && range.end > range.start) {
        ranges.push(range);
      }
    }
    if (ranges.length === 0) return;
    mutated = true;
    let nextStr = "";
    const nextOwners: number[] = [];
    let cursor = 0;
    for (const r of ranges) {
      if (r.start > cursor) {
        nextStr += combined.slice(cursor, r.start);
        for (let pos = cursor; pos < r.start; pos++) nextOwners.push(owners[pos]!);
      }
      cursor = Math.max(cursor, r.end);
    }
    if (cursor < combined.length) {
      nextStr += combined.slice(cursor);
      for (let pos = cursor; pos < combined.length; pos++) nextOwners.push(owners[pos]!);
    }
    combined = nextStr;
    owners = nextOwners;
  };

  if (options.sanitizeExternalLinks) {
    applyRegexDeletes(NETDISK_OR_BARE_URL_RE, (fullMatch, matchStart) => {
      const { core } = splitUrlCoreAndTrailingPunct(fullMatch);
      if (!core || isAllowedExternalUrl(core, options.allowedUrlPrefixes)) {
        return null;
      }
      counts.bareUrls += 1;
      return { start: matchStart, end: matchStart + core.length };
    });
  }

  if (options.sanitizeLeadGen) {
    for (const pattern of LEAD_GEN_PHRASE_PATTERNS) {
      applyRegexDeletes(pattern, (fullMatch, matchStart) => {
        counts.leadGenPhrases += 1;
        return { start: matchStart, end: matchStart + fullMatch.length };
      });
    }
  }

  if (!mutated) return;

  // 跨叶清理因剥离导流词残留的空括号与重复连续标点
  applyRegexDeletes(/（\s*[,，;；、/|]*\s*）|\(\s*[,，;；、/|]*\s*\)|【\s*[,，;；、/|]*\s*】/g, (full, start) => ({
    start,
    end: start + full.length,
  }));
  applyRegexDeletes(/([，,；;、。！？!?])(\s*[，,；;、]+)/g, (full, start) => ({
    start: start + 1,
    end: start + full.length,
  }));

  const rebuilt = Array.from({ length: leaves.length }, () => "");
  for (let pos = 0; pos < combined.length; pos++) {
    rebuilt[owners[pos]!] += combined[pos]!;
  }
  for (let leafIdx = 0; leafIdx < leaves.length; leafIdx++) {
    leaves[leafIdx]!.text = tidyProseAfterRemoval(rebuilt[leafIdx]!);
  }
}

function unwrapOrKeepLinks(
  nodes: readonly InlineNode[],
  options: {
    sanitizeExternalLinks: boolean;
    sanitizeLeadGen: boolean;
    allowedUrlPrefixes: readonly string[];
  },
  counts: RichTextSanitizedCounts,
): InlineNode[] {
  const out: InlineNode[] = [];
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out.push({ kind: "text", text: node.text });
        break;
      case "code":
      case "br":
        out.push(node);
        break;
      case "image": {
        const sanitizedAlt = sanitizePlainTextSegment(node.alt, options, counts);
        const sanitizedTitle = node.title !== undefined
          ? sanitizePlainTextSegment(node.title, options, counts)
          : undefined;
        out.push({
          kind: "image",
          src: node.src,
          alt: sanitizedAlt,
          ...(sanitizedTitle !== undefined ? { title: sanitizedTitle } : {}),
        });
        break;
      }
      case "strong":
      case "em":
      case "del":
        out.push({ kind: node.kind, children: unwrapOrKeepLinks(node.children, options, counts) });
        break;
      case "link": {
        const href = node.href.trim();
        const keepLink = !options.sanitizeExternalLinks || isAllowedExternalUrl(href, options.allowedUrlPrefixes);
        if (keepLink && isSafeHttpUrl(href)) {
          // 保留的合法超链接内部独立执行跨样式导流/裸链扫描
          const sanitizedChildren = sanitizeInlineNodes(node.children, options, counts);
          const sanitizedLinkTitle = node.title !== undefined
            ? sanitizePlainTextSegment(node.title, options, counts)
            : undefined;
          if (inlinesToPlainText(sanitizedChildren).trim().length > 0) {
            out.push({
              kind: "link",
              href,
              ...(sanitizedLinkTitle !== undefined ? { title: sanitizedLinkTitle } : {}),
              children: sanitizedChildren,
            });
          }
        } else {
          if (options.sanitizeExternalLinks && !isAllowedExternalUrl(href, options.allowedUrlPrefixes)) {
            counts.externalLinks += 1;
          }
          // 剥离 href 后将子节点并入外层流，使 `[**微信号**](https://...)：example123` 同样可被跨样式连贯清除
          out.push(...unwrapOrKeepLinks(node.children, options, counts));
        }
        break;
      }
    }
  }
  return out;
}

function pruneAndCompactInlines(nodes: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    const prev = out.at(-1);
    if (prev?.kind === "text") prev.text += text;
    else out.push({ kind: "text", text });
  };
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        pushText(node.text);
        break;
      case "code":
      case "br":
      case "image":
      case "link":
        out.push(node);
        break;
      case "strong":
      case "em":
      case "del": {
        const children = pruneAndCompactInlines(node.children);
        if (inlinesToPlainText(children).trim().length > 0) {
          out.push({ kind: node.kind, children });
        }
        break;
      }
    }
  }
  return out;
}

function sanitizeInlineNodes(
  nodes: readonly InlineNode[],
  options: {
    sanitizeExternalLinks: boolean;
    sanitizeLeadGen: boolean;
    allowedUrlPrefixes: readonly string[];
  },
  counts: RichTextSanitizedCounts,
): InlineNode[] {
  const cloned = unwrapOrKeepLinks(nodes, options, counts);

  // 收集非 code / image / br / 保留 link 屏障之间的连续富文本叶子，支持跨 **微信号**：example123 识别且 100% 保护行内 `code`
  let activeRun: Array<{ text: string }> = [];
  const flushRun = () => {
    if (activeRun.length > 0) {
      sanitizeContiguousTextLeaves(activeRun, options, counts);
      activeRun = [];
    }
  };
  const walk = (list: readonly InlineNode[]) => {
    for (const node of list) {
      switch (node.kind) {
        case "text":
          activeRun.push(node);
          break;
        case "strong":
        case "em":
        case "del":
          walk(node.children);
          break;
        case "code":
        case "br":
        case "image":
        case "link":
          flushRun();
          break;
      }
    }
  };
  walk(cloned);
  flushRun();

  return pruneAndCompactInlines(cloned);
}

function isMeaningfulPostSanitizeText(text: string): boolean {
  const stripped = text.replace(/[\s，,。；;：:、！？!?（）()【】[\]—\-·]+/g, "");
  return stripped.length > 0;
}

function sanitizeBlockNodes(
  blocks: readonly BlockNode[],
  options: {
    sanitizeExternalLinks: boolean;
    sanitizeLeadGen: boolean;
    allowedUrlPrefixes: readonly string[];
    isValidSlot: (slotKey: string) => boolean;
  },
  counts: RichTextSanitizedCounts,
): BlockNode[] {
  const out: BlockNode[] = [];

  for (const block of blocks) {
    switch (block.kind) {
      case "code_block":
      case "hr":
        // 围栏代码块完整豁免外链与导流净化
        out.push(block);
        break;
      case "image": {
        const sanitizedAlt = sanitizePlainTextSegment(block.alt, options, counts);
        const sanitizedTitle = block.title !== undefined
          ? sanitizePlainTextSegment(block.title, options, counts)
          : undefined;
        out.push({
          kind: "image",
          src: block.src,
          alt: sanitizedAlt,
          ...(sanitizedTitle !== undefined ? { title: sanitizedTitle } : {}),
        });
        break;
      }
      case "heading": {
        const hadContent = inlinesToPlainText(block.inlines).trim().length > 0;
        const inlines = sanitizeInlineNodes(block.inlines, options, counts);
        const plainText = inlinesToPlainText(inlines).trim();
        if (!hadContent || isMeaningfulPostSanitizeText(plainText)) {
          out.push({ kind: "heading", level: block.level, inlines, plainText });
        }
        break;
      }
      case "paragraph": {
        const hadContent = inlinesToPlainText(block.inlines).trim().length > 0;
        const inlines = sanitizeInlineNodes(block.inlines, options, counts);
        const plainText = inlinesToPlainText(inlines).trim();
        if (!hadContent || isMeaningfulPostSanitizeText(plainText)) {
          out.push({ kind: "paragraph", inlines });
        }
        break;
      }
      case "blockquote": {
        const inner = sanitizeBlockNodes(block.blocks, options, counts);
        if (inner.length === 0) break;
        // 若引用块内穿插了有效 frame-media://<slotKey> 图片，按图片位置拆开以保证 L2 独立图片切片不错位
        let quoteBuf: BlockNode[] = [];
        const flushQuoteBuf = () => {
          if (quoteBuf.length > 0) {
            out.push({ kind: "blockquote", blocks: quoteBuf });
            quoteBuf = [];
          }
        };
        for (const child of inner) {
          const slot = child.kind === "image" ? parseSlotKey(child.src) : null;
          if (slot !== null && options.isValidSlot(slot)) {
            flushQuoteBuf();
            out.push(child);
          } else {
            quoteBuf.push(child);
          }
        }
        flushQuoteBuf();
        break;
      }
      case "list": {
        let pendingItems: ListItemNode[] = [];
        let currentStart = block.start;
        let nextOrderNumber = block.start;
        const flushPendingList = () => {
          if (pendingItems.length > 0) {
            out.push({ kind: "list", ordered: block.ordered, start: currentStart, items: pendingItems });
            pendingItems = [];
          }
        };
        const isBoundSlotImage = (n: InlineNode): n is Extract<InlineNode, { kind: "image" }> => {
          if (n.kind !== "image") return false;
          const sk = parseSlotKey(n.src);
          return sk !== null && options.isValidSlot(sk);
        };
        for (const item of block.items) {
          const hadContent = inlinesToPlainText(item.inlines).trim().length > 0;
          const inlines = sanitizeInlineNodes(item.inlines, options, counts);
          if (!inlines.some(isBoundSlotImage)) {
            const plain = inlinesToPlainText(inlines).trim();
            if (!hadContent || isMeaningfulPostSanitizeText(plain)) {
              if (pendingItems.length === 0) currentStart = nextOrderNumber;
              pendingItems.push({ indent: item.indent, inlines });
              nextOrderNumber += 1;
            }
            continue;
          }
          // 列表项内包含有效已绑定 frame-media://<slotKey> 图片：保留前后文字并提升图片块，确保计入 referencedSlots 且生成安全锚点与 L2 分段
          let inlineBuf: InlineNode[] = [];
          let consumedItemNumber = false;
          const flushInlineBufAsListItem = () => {
            const trimmedBuf = [...inlineBuf];
            while (trimmedBuf.length > 0 && trimmedBuf[0]!.kind === "br") trimmedBuf.shift();
            while (trimmedBuf.length > 0 && trimmedBuf.at(-1)!.kind === "br") trimmedBuf.pop();
            inlineBuf = [];
            const plain = inlinesToPlainText(trimmedBuf).trim();
            if (trimmedBuf.length > 0 && isMeaningfulPostSanitizeText(plain)) {
              if (pendingItems.length === 0) currentStart = nextOrderNumber;
              pendingItems.push({ indent: item.indent, inlines: trimmedBuf });
              if (!consumedItemNumber) {
                nextOrderNumber += 1;
                consumedItemNumber = true;
              }
            }
          };
          for (const node of inlines) {
            if (isBoundSlotImage(node)) {
              flushInlineBufAsListItem();
              flushPendingList();
              if (!consumedItemNumber) {
                nextOrderNumber += 1;
                consumedItemNumber = true;
              }
              out.push({
                kind: "image",
                src: node.src,
                alt: node.alt,
                ...(node.title !== undefined ? { title: node.title } : {}),
              });
            } else {
              inlineBuf.push(node);
            }
          }
          flushInlineBufAsListItem();
        }
        flushPendingList();
        break;
      }
      case "table": {
        const headers = block.headers.map(cell => sanitizeInlineNodes(cell, options, counts));
        const rows = block.rows.map(row => row.map(cell => sanitizeInlineNodes(cell, options, counts)));
        out.push({ kind: "table", alignments: block.alignments, headers, rows });
        break;
      }
    }
  }

  return out;
}

function blockToPlainText(block: BlockNode): string {
  switch (block.kind) {
    case "heading":
      return block.plainText;
    case "paragraph":
      return inlinesToPlainText(block.inlines).trim();
    case "blockquote":
      return block.blocks.map(blockToPlainText).filter(Boolean).join("\n").trim();
    case "list":
      return block.items
        .map((item, idx) => `${block.ordered ? `${block.start + idx}. ` : "• "}${inlinesToPlainText(item.inlines).trim()}`)
        .join("\n")
        .trim();
    case "table": {
      const headerLine = block.headers.map(c => inlinesToPlainText(c).trim()).join(" | ");
      const rowLines = block.rows.map(r => r.map(c => inlinesToPlainText(c).trim()).join(" | "));
      return [headerLine, ...rowLines].filter(Boolean).join("\n").trim();
    }
    case "code_block":
      return block.code.trim();
    case "image":
      return block.alt.trim();
    case "hr":
      return "";
  }
}

function trimSummaryToGeoRange(rawText: string, maxChars = 180, targetMinChars = 80): string {
  const normalized = sanitizeXmlText(rawText)
    .replace(/\s+/g, " ")
    .replace(/^(?:核心摘要|内容摘要|文章摘要|核心结论|摘要|导语)\s*[:：]\s*/i, "")
    .trim();
  if (!normalized) return "";
  const totalLen = countUnicodeChars(normalized);
  if (totalLen <= maxChars) return normalized;

  const cps = [...normalized];
  const windowStr = cps.slice(0, maxChars).join("");
  // 优先在 [targetMinChars, maxChars] 范围内按完整句末标点截断
  let bestCut = -1;
  let cursor = 0;
  for (let idx = 0; idx < cps.length && idx < maxChars; idx++) {
    const ch = cps[idx]!;
    cursor += ch.length;
    const charPos = idx + 1;
    if (charPos >= targetMinChars && /[。！？；.!?;]/.test(ch)) {
      bestCut = cursor;
    }
  }
  if (bestCut > 0) {
    return windowStr.slice(0, bestCut).trim();
  }
  // 次优按分句逗号截断
  for (let idx = Math.min(cps.length, maxChars) - 1; idx >= targetMinChars; idx--) {
    if (/[，,、]/.test(cps[idx]!)) {
      return `${cps.slice(0, idx).join("").trim()}。`;
    }
  }
  return `${cps.slice(0, maxChars - 1).join("").trim()}…`;
}

function extractGeoSummaryLead(
  explicitSummary: string | null | undefined,
  sanitizedBlocks: readonly BlockNode[],
  sanitizeOpts: {
    sanitizeExternalLinks: boolean;
    sanitizeLeadGen: boolean;
    allowedUrlPrefixes: readonly string[];
  },
  counts: RichTextSanitizedCounts,
): string | null {
  if (typeof explicitSummary === "string" && explicitSummary.trim().length > 0) {
    const summaryInlines = sanitizeInlineNodes(parseInlines(explicitSummary.replace(/\r\n?/g, "\n").trim()), sanitizeOpts, counts);
    const cleaned = sanitizeXmlText(inlinesToPlainText(summaryInlines))
      .replace(/\s+/g, " ")
      .replace(/^(?:核心摘要|摘要|导语)\s*[:：]\s*/i, "")
      .trim();
    if (cleaned.length > 0 && isMeaningfulPostSanitizeText(cleaned)) {
      return sliceUnicodeChars(cleaned, 1000);
    }
  }

  // 若首块已是“核心摘要”块，直接复用该块文本，保证幂等
  if (sanitizedBlocks.length > 0) {
    const firstPlain = blockToPlainText(sanitizedBlocks[0]!).replace(/\s+/g, " ").trim();
    if (firstPlain.includes("核心摘要")) {
      const extracted = trimSummaryToGeoRange(firstPlain, 180, 80);
      if (extracted) return extracted;
    }
  }

  // 从首个有效正文段落（必要时拼接紧邻第二段凑满 80..180 字结论区间）提取导语
  const proseChunks: string[] = [];
  let accumulatedChars = 0;
  for (const block of sanitizedBlocks) {
    if (block.kind === "paragraph" || block.kind === "blockquote") {
      const text = blockToPlainText(block).replace(/\s+/g, " ").trim();
      if (!text || !isMeaningfulPostSanitizeText(text)) continue;
      proseChunks.push(text);
      accumulatedChars += countUnicodeChars(text);
      if (accumulatedChars >= 80) break;
    } else if (block.kind === "heading" && proseChunks.length > 0) {
      // 跨入下一章节前停止拼接，避免把小标题后的无关段拼进首段导语
      break;
    } else if (block.kind === "list" && proseChunks.length === 0) {
      const listText = block.items
        .map(item => inlinesToPlainText(item.inlines).replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join("；");
      if (listText && isMeaningfulPostSanitizeText(listText)) {
        proseChunks.push(listText);
        break;
      }
    }
  }

  if (proseChunks.length === 0) return null;
  const combined = proseChunks.join(" ");
  const summary = trimSummaryToGeoRange(combined, 180, 80);
  return summary.length > 0 ? summary : null;
}

/**
 * 编译面向 7 大异构富文本平台（百家号、头条、B站专栏、抖音长文、企鹅号、大鱼号、生活号+、微博头条文章）的
 * 白名单语义 HTML（L1 带插图锚点）与交错图文切片（L2 `[html, image, html]`），并执行确定性外链/私域导流净化。
 */
export function compileRichTextArticlePackage(input: CompileRichTextArticleInput): RichTextArticlePackageResult {
  const sanitizeExternalLinks = input.sanitizeExternalLinks !== false;
  const sanitizeLeadGen = input.sanitizeLeadGen ?? sanitizeExternalLinks;
  const allowedUrlPrefixes = input.allowedUrlPrefixes ?? [];

  const sanitizedCounts: RichTextSanitizedCounts = {
    externalLinks: 0,
    bareUrls: 0,
    leadGenPhrases: 0,
  };

  const isValidSlot = (slotKey: string): boolean => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(slotKey)) return false;
    if (input.imagesBySlot !== undefined) {
      return input.imagesBySlot.has(slotKey);
    }
    return true;
  };

  const fullMarkdown = combineMarkdownAndSections(input.markdown, input.sections);
  const rawBlocks = stripDuplicateLeadingTitleBlock(parseBlocks(fullMarkdown), input.title);
  const sanitizeOpts = {
    sanitizeExternalLinks,
    sanitizeLeadGen,
    allowedUrlPrefixes,
  };

  const blocks = sanitizeBlockNodes(
    rawBlocks,
    {
      ...sanitizeOpts,
      isValidSlot,
    },
    sanitizedCounts,
  );

  const summaryLead = extractGeoSummaryLead(input.summary, blocks, sanitizeOpts, sanitizedCounts);
  const firstBlockHasGeoLead = blocks.length > 0 && blockToPlainText(blocks[0]!).includes("核心摘要");
  const shouldPrependGeoLead = Boolean(input.prependGeoSummaryLead && summaryLead && !firstBlockHasGeoLead);

  const referencedSlots: string[] = [];
  const slotIndexByKey = new Map<string, number>();
  let imageAppearanceIndex = 0;

  const resolveBoundSlotImage = (
    slotKey: string,
    rawAlt: string,
    rawTitle?: string,
  ): {
    slotIndex: number;
    appearanceIndex: number;
    caption: string | null;
    alt: string | null;
    anchorHtml: string;
    anchorPlain: string;
  } | null => {
    if (!isValidSlot(slotKey)) return null;
    let slotIndex = slotIndexByKey.get(slotKey);
    if (slotIndex === undefined) {
      if (referencedSlots.length >= 64) {
        return null;
      }
      slotIndex = referencedSlots.length;
      slotIndexByKey.set(slotKey, slotIndex);
      referencedSlots.push(slotKey);
    }
    imageAppearanceIndex += 1;

    const meta = input.imagesBySlot?.get(slotKey);
    const cleanedAlt = sanitizePlainTextSegment(
      (rawAlt.trim() || meta?.alt?.trim() || "").replace(/\s+/g, " "),
      sanitizeOpts,
      sanitizedCounts,
    ).trim();
    const cleanedCaption = sanitizePlainTextSegment(
      (meta?.caption?.trim() || rawTitle?.trim() || rawAlt.trim() || "").replace(/\s+/g, " "),
      sanitizeOpts,
      sanitizedCounts,
    ).trim();

    const alt = cleanedAlt ? sliceUnicodeChars(cleanedAlt, 300) : null;
    const caption = cleanedCaption ? sliceUnicodeChars(cleanedCaption, 500) : null;
    const label = caption ?? alt ?? slotKey;
    const anchorHtml = `<p data-frame-image-slot="${escapeHtmlAttr(slotKey)}" data-frame-image-index="${imageAppearanceIndex}"><strong>【插图 ${imageAppearanceIndex}：${escapeHtml(label)}】</strong></p>`;
    const anchorPlain = caption ?? alt ?? "";

    return {
      slotIndex,
      appearanceIndex: imageAppearanceIndex,
      caption,
      alt,
      anchorHtml,
      anchorPlain,
    };
  };

  const renderSemanticInlines = (nodes: readonly InlineNode[]): string => {
    let html = "";
    for (const node of nodes) {
      switch (node.kind) {
        case "text":
          html += escapeHtml(node.text);
          break;
        case "code":
          html += `<code>${escapeHtml(node.text)}</code>`;
          break;
        case "br":
          html += "<br />";
          break;
        case "strong":
          html += `<strong>${renderSemanticInlines(node.children)}</strong>`;
          break;
        case "em":
          html += `<em>${renderSemanticInlines(node.children)}</em>`;
          break;
        case "del":
          html += `<del>${renderSemanticInlines(node.children)}</del>`;
          break;
        case "image": {
          const slotKey = parseSlotKey(node.src);
          const resolved = slotKey !== null ? resolveBoundSlotImage(slotKey, node.alt, node.title) : null;
          if (resolved) {
            const label = resolved.caption ?? resolved.alt ?? slotKey!;
            html += `<span data-frame-image-slot="${escapeHtmlAttr(slotKey!)}" data-frame-image-index="${resolved.appearanceIndex}"><strong>【插图 ${resolved.appearanceIndex}：${escapeHtml(label)}】</strong></span>`;
          } else {
            const cleanedAlt = sanitizePlainTextSegment(node.alt.trim(), sanitizeOpts, sanitizedCounts).trim();
            html += escapeHtml(cleanedAlt ? `[配图：${cleanedAlt}]` : "[配图]");
          }
          break;
        }
        case "link": {
          const inner = renderSemanticInlines(node.children);
          const href = node.href.trim();
          if ((!sanitizeExternalLinks || isAllowedExternalUrl(href, allowedUrlPrefixes)) && isSafeHttpUrl(href)) {
            html += `<a href="${escapeHtmlAttr(href)}" rel="noopener noreferrer">${inner}</a>`;
          } else {
            html += inner;
          }
          break;
        }
      }
    }
    return html;
  };

  const renderNonImageBlock = (block: BlockNode): { html: string; plainText: string } => {
    switch (block.kind) {
      case "heading": {
        // 平台富文本正文统一归一至 <h2>..<h4>（主标题填入独立标题框）
        const level = block.level <= 2 ? 2 : block.level === 3 ? 3 : 4;
        const tag = `h${level}`;
        return {
          html: `<${tag}>${renderSemanticInlines(block.inlines)}</${tag}>`,
          plainText: block.plainText,
        };
      }
      case "paragraph":
        return {
          html: `<p>${renderSemanticInlines(block.inlines)}</p>`,
          plainText: inlinesToPlainText(block.inlines).trim(),
        };
      case "code_block":
        return {
          html: `<pre><code>${escapeHtml(block.code)}</code></pre>`,
          plainText: block.code,
        };
      case "blockquote": {
        const innerRendered = block.blocks.map(renderNonImageBlock);
        return {
          html: `<blockquote>${innerRendered.map(item => item.html).join("")}</blockquote>`,
          plainText: innerRendered.map(item => item.plainText).filter(Boolean).join("\n"),
        };
      }
      case "list": {
        const tag = block.ordered ? "ol" : "ul";
        const startAttr = block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
        const itemsHtml = block.items.map(item => `<li>${renderSemanticInlines(item.inlines)}</li>`).join("");
        const itemsPlain = block.items
          .map((item, idx) => `${block.ordered ? `${block.start + idx}. ` : "• "}${inlinesToPlainText(item.inlines).trim()}`)
          .join("\n");
        return {
          html: `<${tag}${startAttr}>${itemsHtml}</${tag}>`,
          plainText: itemsPlain,
        };
      }
      case "table": {
        const ths = block.headers.map(cell => `<th>${renderSemanticInlines(cell)}</th>`).join("");
        const trs = block.rows
          .map(row => `<tr>${row.map(cell => `<td>${renderSemanticInlines(cell)}</td>`).join("")}</tr>`)
          .join("");
        return {
          html: `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`,
          plainText: blockToPlainText(block),
        };
      }
      case "hr":
        return { html: "<hr />", plainText: "" };
      case "image": {
        // 非 frame-media:// 绑定图片安全降级为文字说明，绝不注入外部盗链 <img>
        const cleanedAlt = sanitizePlainTextSegment(block.alt.trim(), sanitizeOpts, sanitizedCounts).trim();
        const fallback = cleanedAlt ? `[配图：${cleanedAlt}]` : "[配图]";
        return {
          html: `<p>${escapeHtml(fallback)}</p>`,
          plainText: fallback,
        };
      }
    }
  };

  const fullHtmlParts: string[] = [];
  const fullPlainParts: string[] = [];
  const segments: RichTextArticleSegment[] = [];

  let currentSegBlocks: Array<{ html: string; plainText: string }> = [];

  const pushSegment = (segment: RichTextArticleSegment) => {
    if (segments.length >= RICH_MAX_SEGMENTS) {
      throw new AgentError(
        "INVALID_INPUT",
        `文章图文分段总数超过契约上限（最多 ${RICH_MAX_SEGMENTS} 段），请精简正文或插图数量。`,
      );
    }
    segments.push(segment);
  };

  const flushHtmlSegment = () => {
    if (currentSegBlocks.length === 0) return;
    let chunkHtmlParts: string[] = [];
    let chunkHtmlLen = 0;
    let chunkPlainParts: string[] = [];
    let chunkPlainLen = 0;

    const emitChunk = () => {
      if (chunkHtmlParts.length === 0) return;
      const html = chunkHtmlParts.join("");
      const plainText = chunkPlainParts.join("\n\n").trim();
      if (html.length > 0) {
        pushSegment({ kind: "html", html, plainText });
      }
      chunkHtmlParts = [];
      chunkHtmlLen = 0;
      chunkPlainParts = [];
      chunkPlainLen = 0;
    };

    for (const blk of currentSegBlocks) {
      if (blk.html.length > RICH_HTML_SEGMENT_HARD_LIMIT || blk.plainText.length > RICH_PLAIN_TEXT_HARD_LIMIT) {
        throw new AgentError(
          "INVALID_INPUT",
          `单个正文块超过 ${RICH_HTML_SEGMENT_HARD_LIMIT} 字符上限，无法在不破坏 HTML 标签的前提下分段，请拆分为多个段落。`,
        );
      }
      const plainSepLen = chunkPlainParts.length > 0 && blk.plainText.length > 0 ? 2 : 0;
      const nextHtmlLen = chunkHtmlLen + blk.html.length;
      const nextPlainLen = chunkPlainLen + (blk.plainText.length > 0 ? plainSepLen + blk.plainText.length : 0);
      if (
        chunkHtmlParts.length > 0
        && (nextHtmlLen >= RICH_HTML_SEGMENT_SOFT_LIMIT || nextPlainLen >= RICH_HTML_SEGMENT_SOFT_LIMIT)
      ) {
        emitChunk();
      }
      chunkHtmlParts.push(blk.html);
      chunkHtmlLen += blk.html.length;
      if (blk.plainText.length > 0) {
        if (chunkPlainParts.length > 0) chunkPlainLen += 2;
        chunkPlainParts.push(blk.plainText);
        chunkPlainLen += blk.plainText.length;
      }
    }

    emitChunk();
    currentSegBlocks = [];
  };

  if (shouldPrependGeoLead && summaryLead) {
    const geoHtml = `<blockquote><p><strong>核心摘要：</strong>${escapeHtml(summaryLead)}</p></blockquote>`;
    const geoPlain = `核心摘要：${summaryLead}`;
    fullHtmlParts.push(geoHtml);
    fullPlainParts.push(geoPlain);
    currentSegBlocks.push({ html: geoHtml, plainText: geoPlain });
  }

  for (const block of blocks) {
    if (block.kind === "image") {
      const slotKey = parseSlotKey(block.src);
      if (slotKey !== null) {
        const resolved = resolveBoundSlotImage(slotKey, block.alt, block.title);
        if (resolved) {
          fullHtmlParts.push(resolved.anchorHtml);
          if (resolved.anchorPlain) fullPlainParts.push(resolved.anchorPlain);
          flushHtmlSegment();
          pushSegment({
            kind: "image",
            slotKey,
            assetKey: `inline:${resolved.slotIndex}`,
            ordinal: resolved.slotIndex,
            caption: resolved.caption,
            alt: resolved.alt,
          });
          continue;
        }
      }
    }

    const rendered = renderNonImageBlock(block);
    fullHtmlParts.push(rendered.html);
    if (rendered.plainText) fullPlainParts.push(rendered.plainText);
    if (
      block.kind === "table"
      && block.rows.length > 1
      && (rendered.html.length >= RICH_HTML_SEGMENT_SOFT_LIMIT || rendered.plainText.length >= RICH_HTML_SEGMENT_SOFT_LIMIT)
    ) {
      // 超大合法表格（如 20,000 单元格）按完整 <tr> 行边界拆分为各自带完整 <table><thead>...</thead><tbody>...</tbody></table> 闭合结构的子块，零标签截断
      const theadHtml = `<thead><tr>${block.headers.map(cell => `<th>${renderSemanticInlines(cell)}</th>`).join("")}</tr></thead>`;
      const headerPlain = block.headers.map(c => inlinesToPlainText(c).trim()).join(" | ");
      const shellLen = `<table>${theadHtml}<tbody></tbody></table>`.length;
      let chunkTrs: string[] = [];
      let chunkPlainRows: string[] = headerPlain ? [headerPlain] : [];
      let chunkHtmlLen = shellLen;
      let chunkPlainLen = headerPlain.length;
      const pushTableSlice = () => {
        if (chunkTrs.length === 0) return;
        currentSegBlocks.push({
          html: `<table>${theadHtml}<tbody>${chunkTrs.join("")}</tbody></table>`,
          plainText: chunkPlainRows.filter(Boolean).join("\n").trim(),
        });
        chunkTrs = [];
        chunkPlainRows = headerPlain ? [headerPlain] : [];
        chunkHtmlLen = shellLen;
        chunkPlainLen = headerPlain.length;
      };
      for (const row of block.rows) {
        const trHtml = `<tr>${row.map(cell => `<td>${renderSemanticInlines(cell)}</td>`).join("")}</tr>`;
        const trPlain = row.map(c => inlinesToPlainText(c).trim()).join(" | ");
        if (
          chunkTrs.length > 0
          && (chunkHtmlLen + trHtml.length >= RICH_HTML_SEGMENT_SOFT_LIMIT || chunkPlainLen + 1 + trPlain.length >= RICH_HTML_SEGMENT_SOFT_LIMIT)
        ) {
          pushTableSlice();
        }
        chunkTrs.push(trHtml);
        chunkHtmlLen += trHtml.length;
        if (trPlain) {
          chunkPlainRows.push(trPlain);
          chunkPlainLen += 1 + trPlain.length;
        }
      }
      pushTableSlice();
    } else if (
      block.kind === "list"
      && block.items.length > 1
      && (rendered.html.length >= RICH_HTML_SEGMENT_SOFT_LIMIT || rendered.plainText.length >= RICH_HTML_SEGMENT_SOFT_LIMIT)
    ) {
      // 超长列表按完整 <li> 项边界拆分为多个闭合 <ul>/<ol> 子块并保持有序序号连续
      const tag = block.ordered ? "ol" : "ul";
      let sliceStart = block.start;
      let chunkLis: string[] = [];
      let chunkPlains: string[] = [];
      let chunkHtmlLen = `<${tag} start="${sliceStart}"></${tag}>`.length;
      let chunkPlainLen = 0;
      const pushListSlice = (nextStart: number) => {
        if (chunkLis.length === 0) return;
        const startAttr = block.ordered && sliceStart !== 1 ? ` start="${sliceStart}"` : "";
        currentSegBlocks.push({
          html: `<${tag}${startAttr}>${chunkLis.join("")}</${tag}>`,
          plainText: chunkPlains.join("\n"),
        });
        sliceStart = nextStart;
        chunkLis = [];
        chunkPlains = [];
        chunkHtmlLen = `<${tag} start="${sliceStart}"></${tag}>`.length;
        chunkPlainLen = 0;
      };
      for (let idx = 0; idx < block.items.length; idx++) {
        const item = block.items[idx]!;
        const ord = block.start + idx;
        const liHtml = `<li>${renderSemanticInlines(item.inlines)}</li>`;
        const liPlain = `${block.ordered ? `${ord}. ` : "• "}${inlinesToPlainText(item.inlines).trim()}`;
        if (
          chunkLis.length > 0
          && (chunkHtmlLen + liHtml.length >= RICH_HTML_SEGMENT_SOFT_LIMIT || chunkPlainLen + 1 + liPlain.length >= RICH_HTML_SEGMENT_SOFT_LIMIT)
        ) {
          pushListSlice(ord);
        }
        chunkLis.push(liHtml);
        chunkHtmlLen += liHtml.length;
        chunkPlains.push(liPlain);
        chunkPlainLen += 1 + liPlain.length;
      }
      pushListSlice(block.start + block.items.length);
    } else {
      currentSegBlocks.push({ html: rendered.html, plainText: rendered.plainText });
    }
  }

  flushHtmlSegment();

  // 确保空输入/纯过滤输入下仍满足契约 fullHtml (minLength: 1) 与 segments (minItems: 1)
  const fallbackText = sanitizePlainTextSegment(
    input.title.replace(/\r\n?/g, " ").trim(),
    sanitizeOpts,
    { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 },
  ).trim() || "正文待补充";
  if (fullHtmlParts.length === 0) {
    const fallbackHtml = `<p>${escapeHtml(fallbackText)}</p>`;
    fullHtmlParts.push(fallbackHtml);
    fullPlainParts.push(fallbackText);
  }
  if (segments.length === 0) {
    pushSegment({
      kind: "html",
      html: `<p>${escapeHtml(fallbackText)}</p>`,
      plainText: fallbackText,
    });
  }

  const fullHtml = fullHtmlParts.join("");
  if (fullHtml.length > RICH_FULL_HTML_HARD_LIMIT) {
    throw new AgentError(
      "INVALID_INPUT",
      `编译后的完整富文本 HTML 长度（${fullHtml.length}）超过契约上限 ${RICH_FULL_HTML_HARD_LIMIT} 字符，请精简正文或分篇发布。`,
    );
  }
  const plainText = sanitizeXmlText(fullPlainParts.join("\n\n")).trim();
  if (plainText.length > RICH_PLAIN_TEXT_HARD_LIMIT) {
    throw new AgentError(
      "INVALID_INPUT",
      `编译后的正文纯文本长度（${plainText.length}）超过契约上限 ${RICH_PLAIN_TEXT_HARD_LIMIT} 字符，请精简正文或分篇发布。`,
    );
  }
  const charCount = countUnicodeChars(plainText);

  return {
    fullHtml,
    plainText,
    summaryLead,
    segments,
    referencedSlots,
    sanitizedCounts,
    charCount,
  };
}

// ============================================================================
// 5. 多候选标题（A/B 测试）确定性生成器（供头条 6 标题 / 百家号双标题使用）
// ============================================================================

function normalizeSingleLineTitle(raw: string): string {
  const counts: RichTextSanitizedCounts = { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 };
  const sanitized = sanitizePlainTextSegment(
    sanitizeXmlText(raw).replace(/[\r\n\t]+/g, " "),
    { sanitizeExternalLinks: true, sanitizeLeadGen: true, allowedUrlPrefixes: [] },
    counts,
  );
  return sanitized
    .replace(/\s+/g, " ")
    .replace(/^[\s：:｜|—\-、，,。·]+|[\s：:｜|—\-、，,]+$/g, "")
    .trim();
}

function stripLeadingSectionIndex(heading: string): string {
  return heading
    .replace(/^(?:第[一二三四五六七八九十百\d]+[章节部分篇条步]|[一二三四五六七八九十]+[、.．]|\d+(?:\.\d+)*[、.．)\s])\s*/u, "")
    .trim();
}

function fitTitleToCharBounds(raw: string, minChars: number, maxChars: number): string | null {
  let candidate = normalizeSingleLineTitle(raw);
  if (!candidate) return null;

  const cps = [...candidate];
  if (cps.length > maxChars) {
    // 优先在 [minChars, maxChars] 之间的自然分句分隔符处截断，避免半截生硬断词
    let cutAt = -1;
    for (let i = Math.min(cps.length, maxChars) - 1; i >= minChars; i--) {
      if (/[：:｜|，,、—？?！!]/.test(cps[i]!)) {
        cutAt = i;
        break;
      }
    }
    candidate = (cutAt >= minChars ? cps.slice(0, cutAt) : cps.slice(0, maxChars)).join("");
    candidate = normalizeSingleLineTitle(candidate);
  }

  const finalLen = countUnicodeChars(candidate);
  if (finalLen < minChars || finalLen > maxChars || candidate.length > 120) {
    return null;
  }
  return candidate;
}

/**
 * 基于主标题、章节 `## H2`/`### H3` 标题与摘要确定性生成 `0..maxCount` 条 A/B 候选标题：
 * - 互不重复且不等于主标题；
 * - 单行无换行；
 * - Unicode 字数严格落在 `[minChars, maxChars]`（且 UTF-16 长度 `<= 120`）。
 */
export function suggestArticleAlternateTitles(input: SuggestArticleAlternateTitlesInput): string[] {
  const maxCount = Math.min(5, Math.max(0, Math.trunc(input.maxCount)));
  const effectiveMin = Math.max(1, Math.trunc(input.minChars));
  const effectiveMax = Math.min(120, Math.trunc(input.maxChars));
  if (maxCount === 0 || effectiveMax < effectiveMin) {
    return [];
  }

  const rawMainTrimmed = input.title.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const baseTitle = normalizeSingleLineTitle(input.title) || "深度专题解析";
  const forbidden = new Set<string>([rawMainTrimmed, baseTitle].filter(Boolean));

  const fullMarkdown = combineMarkdownAndSections(input.markdown, input.sections);
  const blocks = stripDuplicateLeadingTitleBlock(parseBlocks(fullMarkdown), input.title);

  const headings: string[] = [];
  for (const b of blocks) {
    if (b.kind === "heading" && (b.level === 2 || b.level === 3)) {
      const cleaned = normalizeSingleLineTitle(stripLeadingSectionIndex(b.plainText));
      if (cleaned && !headings.includes(cleaned)) {
        headings.push(cleaned);
      }
    }
  }

  // 提炼主标题核心短主题（按冒号/破折号/竖线切分首段）
  const titleParts = baseTitle
    .split(/\s*(?:：|:|｜|\||——|—)\s*/)
    .map(part => normalizeSingleLineTitle(part))
    .filter(Boolean);
  const coreTopic = sliceUnicodeChars(titleParts[0] ?? baseTitle, Math.max(4, Math.min(14, effectiveMax)));

  // 提炼摘要首句钩子
  const summarySource = input.summary?.trim()
    || blocks.find(b => b.kind === "paragraph")?.inlines.map(n => (n.kind === "text" ? n.text : "")).join("")
    || "";
  const summaryClause = normalizeSingleLineTitle(
    summarySource
      .replace(/^(?:核心摘要|摘要|导语)\s*[:：]\s*/i, "")
      .split(/[。！？!?；;\n]/)[0] ?? "",
  );

  const rawCandidates: string[] = [];

  // 1) 主标题双段倒置重组（如 “A：B” -> “B：A”）
  if (titleParts.length >= 2) {
    rawCandidates.push(`${titleParts[1]}：${titleParts[0]}`);
    rawCandidates.push(`${titleParts[0]}怎么做？${titleParts[1]}`);
  }

  // 2) 核心主题 + 章节 H2 痛点/方法论组合
  for (const h of headings) {
    rawCandidates.push(`${coreTopic}：${h}`);
    rawCandidates.push(h);
    rawCandidates.push(`${h}？${coreTopic}实操指南`);
    rawCandidates.push(`${coreTopic}｜${h}`);
  }

  // 3) 摘要结论句提炼
  if (summaryClause) {
    rawCandidates.push(`${coreTopic}：${summaryClause}`);
    rawCandidates.push(summaryClause);
  }

  // 4) 编辑部高点击率信息增益句式（兼顾前置与后置，确保长主标题截断后仍与原题不同）
  const editorialTemplates = [
    `深度解析：${baseTitle}`,
    `一文读懂${baseTitle}`,
    `实战指南：${baseTitle}`,
    `关键对比与避坑：${baseTitle}`,
    `为什么关注${coreTopic}？核心方案全拆解`,
    `${coreTopic}：核心原理与落地实操指南`,
    `${coreTopic}全流程拆解与关键避坑清单`,
    `${coreTopic}怎么选？关键指标与方案对比`,
    `${baseTitle}：核心方案与实操要点`,
    `${baseTitle}（全流程实操指南）`,
  ];
  rawCandidates.push(...editorialTemplates);

  // 5) 针对严苛短字数下限/上限窗口的紧凑兜底模板
  const compactTemplates = [
    `${coreTopic}实操指南`,
    `${coreTopic}深度解析`,
    `${coreTopic}避坑清单`,
    `${coreTopic}方案对比`,
    `${coreTopic}核心要点`,
    `读懂${coreTopic}`,
    `${coreTopic}全解`,
  ];
  rawCandidates.push(...compactTemplates);

  const results: string[] = [];
  for (const raw of rawCandidates) {
    if (results.length >= maxCount) break;
    const fitted = fitTitleToCharBounds(raw, effectiveMin, effectiveMax);
    if (!fitted || forbidden.has(fitted)) continue;
    if (/[\r\n]/.test(fitted)) continue;
    forbidden.add(fitted);
    results.push(fitted);
  }

  return results;
}
