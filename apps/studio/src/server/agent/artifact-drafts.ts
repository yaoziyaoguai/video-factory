import { parseStreamingJson } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ArtifactDraft, ArtifactDraftItem } from "../../shared/agent/generated/contracts.js";
import { isDuplicatePlainNarration } from "../../shared/agent/markdown.js";
import { DELIVER_TEXT_DRAFT_TOOL_NAME } from "./text-creation-domain.js";
import { newAgentId } from "./util.js";

const DRAFT_DELIVERY_TOOL_NAMES = new Set<string>(["deliver_artifacts", DELIVER_TEXT_DRAFT_TOOL_NAME]);

interface DraftStream {
  id: string;
  toolCallId: string;
  raw: string;
  items: ArtifactDraftItem[];
  partial: Record<string, unknown>;
  timer?: ReturnType<typeof setTimeout>;
}

// 每个产品请求一个实例；定时器只捕获这个请求，不能把旧稿送到下一回合。
export class ArtifactDraftStream {
  private sequence = 0;
  private closed = false;
  private readonly blocks = new Map<number, DraftStream>();
  private readonly open = new Set<DraftStream>();

  constructor(private readonly requestId: string, private readonly emit: (draft: ArtifactDraft) => void,
    private readonly parse: (raw: string) => unknown = parseStreamingJson) {}

  accept(event: AgentSessionEvent): void {
    if (this.closed) return;
    if (event.type === "message_start" && event.message.role === "assistant") {
      // 上一次尝试若在 tool_execution_end 前异常结束并进入重试，先清空遗留草稿与定时器，防止脏预览混入新回复。
      this.clearAll();
      return;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      // 中止、报错、截断或未转入工具调用而结束时，tool_execution_end 不会触发，立即清理暂态草稿与定时器。
      if (event.message.stopReason !== "toolUse") this.clearAll();
      return;
    }
    if (event.type === "turn_end") {
      if (this.open.size > 0) this.clearAll();
      return;
    }
    if (event.type === "tool_execution_end" && DRAFT_DELIVERY_TOOL_NAMES.has(event.toolName)) {
      for (const stream of [...this.open]) {
        if (stream.toolCallId === event.toolCallId) this.clear(stream);
      }
      return;
    }
    if (event.type !== "message_update") return;
    const update = event.assistantMessageEvent;
    if (update.type === "error") {
      this.clearAll();
      return;
    }
    if (update.type !== "toolcall_start" && update.type !== "toolcall_delta" && update.type !== "toolcall_end") return;
    const block = update.partial.content[update.contentIndex];
    if (block?.type !== "toolCall" || !DRAFT_DELIVERY_TOOL_NAMES.has(block.name)) return;
    let stream = this.blocks.get(update.contentIndex);
    if (!stream) {
      stream = { id: newAgentId("drf"), toolCallId: block.id, raw: "", items: [], partial: {} };
      this.blocks.set(update.contentIndex, stream);
      this.open.add(stream);
    }
    stream.toolCallId = block.id;
    if (update.type === "toolcall_delta") stream.raw += update.delta;
    if (update.type === "toolcall_end") {
      clearTimeout(stream.timer); delete stream.timer;
      stream.items = projectDraftItems(update.toolCall.arguments);
      this.snapshot(stream, "streaming");
      return;
    }
    stream.partial = block.arguments;
    if (stream.timer) return;
    stream.timer = setTimeout(() => {
      delete stream.timer;
      if (this.closed || !this.open.has(stream)) return;
      const args = Object.keys(stream.partial).length ? stream.partial : this.parse(stream.raw);
      stream.items = projectDraftItems(args);
      this.snapshot(stream, "streaming");
    }, 200);
  }

  close(): void {
    this.closed = true;
    this.clearAll();
  }

  private clearAll(): void {
    for (const stream of [...this.open]) this.clear(stream);
    this.blocks.clear();
  }

  private clear(stream: DraftStream): void {
    clearTimeout(stream.timer);
    delete stream.timer;
    this.open.delete(stream);
    for (const [index, entry] of this.blocks.entries()) {
      if (entry === stream) this.blocks.delete(index);
    }
    this.snapshot(stream, "cleared");
  }

  private snapshot(stream: DraftStream, state: ArtifactDraft["state"]): void {
    this.emit({ requestId: this.requestId, messageId: `msg-${this.requestId.slice(4)}`,
      draftId: stream.id, sequence: this.sequence++, state, items: state === "cleared" ? [] : stream.items });
  }
}

// 展示用的宽松全文：沿用 markdownFullText 的拼接形态并容错半成品流式 JSON（title/text 未到位的段落跳过，不抛错）；
// 未分段且正文与旁白逐字完全相同时，复用共享判断跳过重复正文，只保留一份旁白原文。
function draftFullText(content: Record<string, unknown>): string {
  const parts: string[] = [];
  const skipDuplicateText = isDuplicatePlainNarration(content);
  const intro = !skipDuplicateText && typeof content.text === "string" ? content.text : "";
  if (intro.trim()) parts.push(intro);
  if (Array.isArray(content.sections)) {
    for (const entry of content.sections) {
      if (!entry || typeof entry !== "object") continue;
      const section = entry as Record<string, unknown>;
      if (typeof section.title !== "string" || typeof section.text !== "string") continue;
      parts.push(`## ${section.title}\n\n${section.text}`);
    }
  }
  if (typeof content.narrationText === "string" && content.narrationText.trim()) {
    parts.push(`## 旁白原文\n\n${content.narrationText}`);
  }
  return parts.join("\n\n").slice(0, 128_000);
}

export function projectDraftItems(args: unknown): ArtifactDraftItem[] {
  if (!args || typeof args !== "object" || !("items" in args) || !Array.isArray(args.items)) return [];
  return args.items.slice(0, 8).map((entry: unknown, itemIndex): ArtifactDraftItem => {
    const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    // 兼容 deliver_artifacts（嵌套 item.content）与 deliver_text_draft（扁平 item.text / sections / narrationText）。
    const content = item.content && typeof item.content === "object" && !Array.isArray(item.content)
      ? item.content as Record<string, unknown>
      : item;
    return { itemIndex, title: typeof item.title === "string" ? item.title.slice(0, 120) : null,
      kind: item.kind === "prompt" || item.kind === "script" || item.kind === "analysis" ? item.kind : null,
      text: draftFullText(content) };
  });
}
