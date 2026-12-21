import type { ContentSourceInput, MessageInput, ReviewItem } from "../../shared/agent/generated/contracts.js";
import { agentStorageKey } from "./workspace-state.js";

/** 前端“用这版继续”动作的准确绑定对象；versionLabel 仅作界面提示，不作来源身份。 */
export interface ContinueReviewTarget {
  item: ReviewItem;
  source: ContentSourceInput;
  versionLabel: string | null;
}

export type ContinueCommandAction = "continue" | "approve_and_continue";

export interface StoredContinueCommand {
  /**
   * - `in_memory`: 当前页面内存持有本次不可变请求体，且与 localStorage 中的 commandId 一致，允许同版同体幂等重试；
   * - `persisted_only`: 跨刷新、跨标签页或旧格式缓存，仅有持久化 commandId，绝不重放持久化请求体，必须先只读核对。
   */
  kind: "in_memory" | "persisted_only";
  action?: ContinueCommandAction | undefined;
  legacyFormat: boolean;
  commandId: string;
  /** 仅当前页内存缓存保留当次不可变请求体；localStorage 绝不存储 MessageInput、正文、文案或标题。 */
  command: MessageInput | null;
  workId: string;
  groupId: string;
  itemId: string | null;
  source: ContentSourceInput | null;
  versionLabel: string | null;
  itemLabel: string | null;
}

export type ContinueReconciliationState =
  | {
      status: "checking";
      commandId: string;
      previousAction?: ContinueCommandAction | undefined;
      previousVersionLabel: string | null;
      previousItemLabel: string | null;
      legacy: boolean;
    }
  | {
      status: "accepted_active";
      commandId: string;
      requestId: string;
      messageId: string;
      state: "queued" | "running";
      previousAction?: ContinueCommandAction | undefined;
      previousVersionLabel: string | null;
      previousItemLabel: string | null;
    }
  | {
      status: "accepted_terminal";
      commandId: string;
      requestId: string;
      messageId: string;
      state: "completed" | "stopped" | "failed";
      previousAction?: ContinueCommandAction | undefined;
      previousVersionLabel: string | null;
      previousItemLabel: string | null;
    }
  | {
      status: "not_found";
      commandId: string;
      previousAction?: ContinueCommandAction | undefined;
      previousVersionLabel: string | null;
      previousItemLabel: string | null;
      legacy: boolean;
    }
  | {
      status: "check_failed";
      commandId: string;
      previousAction?: ContinueCommandAction | undefined;
      previousVersionLabel: string | null;
      previousItemLabel: string | null;
      legacy: boolean;
      error: string;
    };

interface InMemoryContinueEntry {
  action: ContinueCommandAction;
  commandId: string;
  command: MessageInput;
  workId: string;
  groupId: string;
  itemId: string;
  source: ContentSourceInput;
  versionLabel: string | null;
  itemLabel: string;
}

// 仅存当前页面会话内存，用于同页断网后的同版重试与版本号提示；刷新或跨标签页后为空，强制走服务端只读核对。
const inMemoryContinueCommands = new Map<string, InMemoryContinueEntry>();

/** 仅用于测试模拟页面刷新（保留 localStorage，清空内存缓存）。 */
export function clearInMemoryContinueCommands(): void {
  inMemoryContinueCommands.clear();
}

export function continueStorageKey(
  conversationId: string,
  workId: string,
  groupId: string,
  storageOwner?: string,
): string {
  return agentStorageKey("review", `${conversationId}:${workId}:${groupId}:continue`, storageOwner);
}

export function isContinueStorageEvent(key: string | null, storageOwner?: string): boolean {
  if (key === null) return true;
  const prefix = agentStorageKey("review", "", storageOwner);
  return key.startsWith(prefix) && key.endsWith(":continue");
}

export function sameContinueSourceInput(left: ContentSourceInput, right: ContentSourceInput): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "artifact_revision" && right.kind === "artifact_revision") {
    return left.artifactId === right.artifactId
      && left.revisionId === right.revisionId
      && left.digest === right.digest;
  }
  if (left.kind === "message_text" && right.kind === "message_text") {
    return left.messageId === right.messageId && left.text === right.text;
  }
  return false;
}

export function matchesContinueTarget(
  stored: StoredContinueCommand,
  workId: string,
  groupId: string,
  target: ContinueReviewTarget,
  expectedAction: ContinueCommandAction = "continue",
): boolean {
  return stored.kind === "in_memory"
    && (stored.action ?? "continue") === expectedAction
    && stored.command !== null
    && stored.workId === workId
    && stored.groupId === groupId
    && stored.itemId === target.item.id
    && stored.source !== null
    && sameContinueSourceInput(stored.source, target.source);
}

function extractTrackedContinueTarget(command: MessageInput): {
  action: ContinueCommandAction;
  workId: string;
  groupId: string;
  itemId: string;
  source: ContentSourceInput;
} | null {
  const ctx = command.reviewContext;
  if (ctx && ctx.intent === "continue" && ctx.itemId && ctx.source) {
    return { action: "continue", workId: ctx.workId, groupId: ctx.groupId, itemId: ctx.itemId, source: ctx.source };
  }
  const conf = command.reviewConfirmation;
  if (conf && !("kind" in conf) && conf.action === "approve_and_continue" && conf.items.length === 1) {
    const entry = conf.items[0]!;
    return { action: "approve_and_continue", workId: conf.workId, groupId: conf.groupId, itemId: entry.itemId, source: entry.source };
  }
  return null;
}

/**
 * 持久化作用域键下只保存 commandId 纯字符串，绝不落盘整份 MessageInput、message_text 正文、文案或标题；
 * 当次不可变请求体与版本提示仅保存在当前页面内存中（普通继续与一步「认可并继续」共用写入）。
 */
export function writeStoredContinueCommand(
  storageKey: string,
  command: MessageInput,
  meta: { versionLabel: string | null; itemLabel: string },
): void {
  const tracked = extractTrackedContinueTarget(command);
  if (!tracked) {
    throw new Error("继续命令必须绑定完整的作品、分组、事项与来源。");
  }
  localStorage.setItem(storageKey, command.commandId);
  inMemoryContinueCommands.set(storageKey, {
    action: tracked.action,
    commandId: command.commandId,
    command: structuredClone(command),
    workId: tracked.workId,
    groupId: tracked.groupId,
    itemId: tracked.itemId,
    source: structuredClone(tracked.source),
    versionLabel: meta.versionLabel,
    itemLabel: meta.itemLabel,
  });
}

function extractPersistedCommandId(raw: string): { commandId: string; legacyFormat: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { commandId: "", legacyFormat: true };
  // 兼容旧版 JSON 缓存：仅提取 commandId 用于只读核对，绝不信任或重放其中任何持久化请求体。
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const decoded = JSON.parse(trimmed) as unknown;
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
        const obj = decoded as Record<string, unknown>;
        if (typeof obj.commandId === "string" && obj.commandId.trim().length > 0 && !/\s/.test(obj.commandId.trim())) {
          return { commandId: obj.commandId.trim(), legacyFormat: true };
        }
        if (obj.command && typeof obj.command === "object" && !Array.isArray(obj.command)) {
          const nested = obj.command as Record<string, unknown>;
          if (typeof nested.commandId === "string" && nested.commandId.trim().length > 0 && !/\s/.test(nested.commandId.trim())) {
            return { commandId: nested.commandId.trim(), legacyFormat: true };
          }
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return { commandId: "", legacyFormat: true };
  }
  if (/\s/.test(trimmed)) return { commandId: "", legacyFormat: true };
  return { commandId: trimmed, legacyFormat: false };
}

/** 仅当存储槽中仍是当前命令编号时才删除缓存，防止跨标签页旧响应删掉新标签页写下的命令。 */
export function removeStoredContinueCommandIfMatches(
  storageKey: string,
  expectedCommandId: string,
  fallbackScope: { workId: string; groupId: string },
): { removed: boolean; current: StoredContinueCommand | null } {
  const current = readStoredContinueCommand(storageKey, fallbackScope);
  if (inMemoryContinueCommands.get(storageKey)?.commandId === expectedCommandId) {
    inMemoryContinueCommands.delete(storageKey);
  }
  if (!current || !expectedCommandId || current.commandId !== expectedCommandId) {
    return { removed: false, current };
  }
  try {
    localStorage.removeItem(storageKey);
    return { removed: true, current: null };
  } catch (error) {
    if (error instanceof DOMException) return { removed: false, current };
    throw error;
  }
}

export function readStoredContinueCommand(
  storageKey: string,
  fallbackScope: { workId: string; groupId: string },
): StoredContinueCommand | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(storageKey);
  } catch (error) {
    if (error instanceof DOMException) return null;
    throw error;
  }
  if (raw === null) {
    inMemoryContinueCommands.delete(storageKey);
    return null;
  }
  const { commandId, legacyFormat } = extractPersistedCommandId(raw);
  const inMemory = inMemoryContinueCommands.get(storageKey);
  if (!legacyFormat && commandId && inMemory && inMemory.commandId === commandId) {
    return {
      kind: "in_memory",
      action: inMemory.action,
      legacyFormat: false,
      commandId,
      command: inMemory.command,
      workId: inMemory.workId,
      groupId: inMemory.groupId,
      itemId: inMemory.itemId,
      source: inMemory.source,
      versionLabel: inMemory.versionLabel,
      itemLabel: inMemory.itemLabel,
    };
  }
  if (inMemory && inMemory.commandId !== commandId) {
    inMemoryContinueCommands.delete(storageKey);
  }
  return {
    kind: "persisted_only",
    legacyFormat,
    commandId,
    command: null,
    workId: fallbackScope.workId,
    groupId: fallbackScope.groupId,
    itemId: null,
    source: null,
    versionLabel: null,
    itemLabel: null,
  };
}

export function formatContinueMismatchLabels(params: {
  previousAction?: ContinueCommandAction | undefined;
  previousVersionLabel: string | null;
  previousItemLabel: string | null;
  currentVersionLabel: string | null;
  currentItemLabel: string;
}): { previousDesc: string; currentDesc: string } {
  const verb = params.previousAction === "approve_and_continue" ? "认可并继续" : "继续";
  const sameItem = !params.previousItemLabel || params.previousItemLabel === params.currentItemLabel;
  if (sameItem && params.previousVersionLabel && params.currentVersionLabel && params.previousVersionLabel !== params.currentVersionLabel) {
    return {
      previousDesc: `按 ${params.previousVersionLabel} ${verb}`,
      currentDesc: params.currentVersionLabel,
    };
  }
  const previousDesc = params.previousItemLabel && params.previousVersionLabel
    ? `按「${params.previousItemLabel}」${params.previousVersionLabel} ${verb}`
    : params.previousVersionLabel
      ? `按 ${params.previousVersionLabel} ${verb}`
      : params.previousItemLabel
        ? `按「${params.previousItemLabel}」${verb}`
        : verb;
  const currentDesc = params.currentVersionLabel
    ? (sameItem ? params.currentVersionLabel : `「${params.currentItemLabel}」${params.currentVersionLabel}`)
    : `「${params.currentItemLabel}」`;
  return { previousDesc, currentDesc };
}
