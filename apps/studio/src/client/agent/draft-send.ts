import type { MediaOutboundPolicy, MessageInput, ModelEntry } from "../../shared/agent/generated/contracts.js";
import { agentStorageKey } from "./draft-uploads.js";

export interface UploadSendReservation {
  clickedAt: number;
  readyAt: number | null;
}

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

// —— 统一会话继续能力三态判定（单一真源） ——

export type ConversationContinueMode = "direct_ready" | "mention_only" | "unavailable";

export interface ConversationContinueCapability {
  mode: ConversationContinueMode;
  canSendChat: boolean;
  canContinueDirect: boolean;
  defaultTextModel: ModelEntry | undefined;
  configuredTextModels: ModelEntry[];
  /** 仅点名或不可用时的简洁状态提示，direct_ready 时为 null。 */
  reason: string | null;
}

export function resolveConversationContinueCapability(
  models: readonly ModelEntry[] | null | undefined,
): ConversationContinueCapability {
  const list = models ?? [];
  const configuredTextModels = list.filter(entry => entry.kind === "text" && entry.availability === "configured");
  const defaultTextModel = configuredTextModels.find(entry => entry.isDefault)
    ?? list.find(entry => entry.kind === "text" && entry.isDefault);
  if (defaultTextModel?.availability === "configured") {
    return {
      mode: "direct_ready",
      canSendChat: true,
      canContinueDirect: true,
      defaultTextModel,
      configuredTextModels,
      reason: null,
    };
  }
  if (!defaultTextModel && configuredTextModels.length > 0) {
    const sampleNames = configuredTextModels.slice(0, 2).map(item => item.name).join(" / ");
    return {
      mode: "mention_only",
      canSendChat: true,
      canContinueDirect: false,
      defaultTextModel: undefined,
      configuredTextModels,
      reason: sampleNames
        ? `当前未设默认文本模型，仅可在消息中点名可用模型（如 ${sampleNames}）继续。`
        : "当前未设默认文本模型，仅可在消息中点名可用模型继续。",
    };
  }
  return {
    mode: "unavailable",
    canSendChat: false,
    canContinueDirect: false,
    defaultTextModel,
    configuredTextModels,
    reason: "当前无可用文本模型，暂不可发送。",
  };
}

// —— 输入栏本地隐私策略单向收紧契约 ——

export interface ResolvedMediaOutboundPolicy {
  policy: MediaOutboundPolicy;
  lockedLocalOnly: boolean;
}

/**
 * 在途请求已为 local_only 或会话级已锁定 local_only 时，UI 与 steer 均只能维持 local_only，禁止中途放宽；
 * 在途为 allow_bound_model 时，允许通过 toggle 单向收紧为 local_only。
 */
export function resolveEffectiveMediaOutboundPolicy(params: {
  conversationPolicy?: MediaOutboundPolicy | undefined;
  activeRequestId: string | null;
  activeRequestPolicy?: MediaOutboundPolicy | undefined;
  draftPolicy?: MediaOutboundPolicy | undefined;
}): ResolvedMediaOutboundPolicy {
  const lockedLocalOnly = params.conversationPolicy === "local_only"
    || Boolean(params.activeRequestId && params.activeRequestPolicy === "local_only");
  if (lockedLocalOnly) {
    return { policy: "local_only", lockedLocalOnly: true };
  }
  return {
    policy: params.draftPolicy === "local_only" ? "local_only" : "allow_bound_model",
    lockedLocalOnly: false,
  };
}

// —— 分片上传期间“预约发送”严格绑定与安全禁代发红线 ——

export interface AutoSendReservation {
  ownerId: string;
  conversationId: string;
  draftText: string;
  selectionKeys: string[];
  commandId: string;
  mediaOutboundPolicy: MediaOutboundPolicy;
  timing: UploadSendReservation | null;
  blockedReason?: string | null;
}

export type AutoSendGuardEvaluation =
  | { kind: "uploading" }
  | { kind: "ready" }
  | { kind: "blocked"; reason: string }
  | { kind: "disarm"; reason: string };

export const AUTO_SEND_REASONS = {
  changed: "素材选择已变更，自动发送已取消。请核对附件后重新发送。",
  draftModified: "原草稿内容或隐私设置已修改，自动发送已取消，最新草稿已保留。",
  failed: "部分素材上传失败，自动发送已取消。请重试或移除失败文件后重新发送。",
  pendingRecovery: "有素材上传结果待核对，自动发送已取消。请先核对或移除待恢复素材后重新发送。",
  storageUnreadable: "无法读取附件草稿，自动发送已取消。请恢复浏览器本地存储并核对附件后重新发送。",
  authLost: "登录状态已失效，自动发送已取消，原草稿已保留。",
  ownerChanged: "账号已切换，自动发送已取消。",
  leftScope: "已切换离开当前会话，自动发送已取消，原草稿已保留。",
  unknownReceipt: "前序发送结果待核对，自动发送已取消，原草稿已保留。",
} as const;

export function matchesSelectionKeys(
  records: readonly { key: string }[],
  selectionKeys: readonly string[],
): boolean {
  return records.length === selectionKeys.length
    && records.every((record, index) => record.key === selectionKeys[index]);
}

export function evaluateAutoSendReservation(params: {
  reservation: AutoSendReservation;
  authLost: boolean;
  currentOwnerId: string | undefined;
  currentConversationId: string;
  currentPage: string;
  currentDraftText: string;
  currentMediaOutboundPolicy: MediaOutboundPolicy;
  hasPendingUnknownReceipt: boolean;
  jobs: readonly { id: string; phase: string }[];
  latestUploads: readonly { key: string; intent?: { commandId: string } }[] | null;
  blockReason: string | null;
}): AutoSendGuardEvaluation {
  const {
    reservation,
    authLost,
    currentOwnerId,
    currentConversationId,
    currentPage,
    currentDraftText,
    currentMediaOutboundPolicy,
    hasPendingUnknownReceipt,
    jobs,
    latestUploads,
    blockReason,
  } = params;

  if (authLost) return { kind: "disarm", reason: AUTO_SEND_REASONS.authLost };
  if (reservation.ownerId !== (currentOwnerId ?? "")) {
    return { kind: "disarm", reason: AUTO_SEND_REASONS.ownerChanged };
  }
  if (currentPage !== "chat" || currentConversationId !== reservation.conversationId) {
    return { kind: "disarm", reason: AUTO_SEND_REASONS.leftScope };
  }
  if (hasPendingUnknownReceipt) {
    return { kind: "disarm", reason: AUTO_SEND_REASONS.unknownReceipt };
  }
  if (!latestUploads) return { kind: "disarm", reason: AUTO_SEND_REASONS.storageUnreadable };
  if (jobs.some(job => job.phase === "failed")) return { kind: "disarm", reason: AUTO_SEND_REASONS.failed };
  if (latestUploads.some(({ intent }) => intent && !jobs.some(job => job.id === intent.commandId))) {
    return { kind: "disarm", reason: AUTO_SEND_REASONS.pendingRecovery };
  }
  if (!matchesSelectionKeys(latestUploads, reservation.selectionKeys) || jobs.some(job => job.phase === "selected")) {
    return { kind: "disarm", reason: AUTO_SEND_REASONS.changed };
  }
  if (
    currentDraftText !== reservation.draftText
    || currentMediaOutboundPolicy !== reservation.mediaOutboundPolicy
  ) {
    return { kind: "disarm", reason: AUTO_SEND_REASONS.draftModified };
  }
  if (jobs.length > 0) return { kind: "uploading" };
  if (blockReason) return { kind: "blocked", reason: blockReason };
  return { kind: "ready" };
}
