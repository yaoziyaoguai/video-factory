import type { MessageInput } from "../../shared/agent/generated/contracts.js";
import { agentStorageKey } from "./draft-uploads.js";

// 旧格式没有编辑版本。第一次新版编辑会发新 ID；同一旧草稿的并发点击先共用这次命令。
export const legacyDraftSendId = "draft-legacy";

export type DraftSend = { state: "pending"; command: MessageInput } | { state: "accepted" };
export type PendingDraftSend = { command: MessageInput; draftSendId?: string; draftScope?: string };

const keyFor = (conversationId: string, draftSendId: string, ownerId?: string) =>
  agentStorageKey("draft-send", `${conversationId}:${draftSendId}`, ownerId);

export const isDraftSendStorageEvent = (key: string | null, ownerId?: string) => key === null
  || key.startsWith(agentStorageKey("draft-send", "", ownerId)) || key.startsWith(agentStorageKey("send", "", ownerId));

export function welcomeConversation(draftSendId: string, ownerId?: string): string | null {
  return localStorage.getItem(`${keyFor("new", draftSendId, ownerId)}/conversation`);
}

export function bindWelcomeConversation(draftSendId: string, conversationId: string, ownerId?: string): void {
  localStorage.setItem(`${keyFor("new", draftSendId, ownerId)}/conversation`, conversationId);
}

export function draftSendScope(conversationId: string, draftSendId: string, ownerId?: string): string {
  return welcomeConversation(draftSendId, ownerId) === conversationId ? "new" : conversationId;
}

export function nextLegacyDraftSendId(conversationId: string, ownerId?: string): string {
  // 旧页后来写入的无版本内容不是已确认的旧草稿。推进旧格式的本地认领代数，不用文字作身份。
  let id = legacyDraftSendId;
  for (let i = 1; wasDraftAccepted(conversationId, id, ownerId); i++) id = `${legacyDraftSendId}-${i}`;
  return id;
}

export function readLegacySend(conversationId: string, ownerId?: string): MessageInput | null {
  const raw = localStorage.getItem(agentStorageKey("send", conversationId, ownerId));
  if (raw === null) return null;
  const command = JSON.parse(raw) as MessageInput;
  if (!command || typeof command.commandId !== "string") throw new Error("旧版待核对发送记录无效。");
  return command;
}

export function pendingDraftSends(conversationId: string, ownerId?: string): PendingDraftSend[] {
  const prefix = agentStorageKey("draft-send", "", ownerId);
  return Object.keys(localStorage).flatMap(key => {
    if (!key.startsWith(prefix) || key.includes("/")) return [];
    const [scope, id] = key.slice(prefix.length).split(":");
    if (!scope || !id || (scope !== conversationId && !(scope === "new" && welcomeConversation(id, ownerId) === conversationId))) return [];
    const record = readDraftSend(scope, id, ownerId);
    return record?.state === "pending" ? [{ command: record.command, draftSendId: id, draftScope: scope }] : [];
  });
}

export function wasDraftAccepted(conversationId: string, draftSendId: string, ownerId?: string): boolean {
  return localStorage.getItem(`${keyFor(conversationId, draftSendId, ownerId)}/accepted`) !== null;
}

export function readDraftSend(conversationId: string, draftSendId: string, ownerId?: string): DraftSend | null {
  if (wasDraftAccepted(conversationId, draftSendId, ownerId)) return { state: "accepted" };
  const raw = localStorage.getItem(keyFor(conversationId, draftSendId, ownerId));
  if (raw === null) return null;
  const command = JSON.parse(raw) as MessageInput;
  if (!command || command.mode !== "new" || command.commandId !== draftSendId) throw new Error("发送草稿的命令记录无效。");
  return { state: "pending", command };
}

export function claimDraftSend(conversationId: string, draftSendId: string, input: MessageInput, ownerId?: string): DraftSend {
  const prior = readDraftSend(conversationId, draftSendId, ownerId);
  if (prior) return prior;
  // 即使两页恰好在同一瞬间第一次认领，服务端仍以同一个 commandId 幂等受理。
  const command = { ...input, commandId: draftSendId };
  localStorage.setItem(keyFor(conversationId, draftSendId, ownerId), JSON.stringify(command));
  return wasDraftAccepted(conversationId, draftSendId, ownerId) ? { state: "accepted" } : { state: "pending", command };
}

export function acceptDraftSend(conversationId: string, draftSendId: string, ownerId?: string): void {
  const key = keyFor(conversationId, draftSendId, ownerId);
  // 标记独立于请求负载；晚到的重试或失败清理都不能把已受理状态改回待发。
  localStorage.setItem(`${key}/accepted`, "1");
  localStorage.removeItem(key);
}

export function releaseDraftSend(conversationId: string, draftSendId: string, ownerId?: string): void {
  localStorage.removeItem(keyFor(conversationId, draftSendId, ownerId));
}
