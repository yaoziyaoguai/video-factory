import type { HashedUploadIntent } from "./agent/draft-uploads.js";
import type { PlaybackAnchor } from "./agent/work-workbench-model.js";
import type { DraftState } from "./agent/workspace-state.js";

/** 同页被动 401 内存草稿交接有效期：超过窗口后晚到重登直接作废，不恢复陈旧草稿。 */
export const AUTH_DRAFT_RECOVERY_TTL_MS = 30 * 60 * 1000;

export interface AuthDraftRecoveryDraftSnapshot {
  kind?: "draft";
  ownerId: string;
  conversationId: string;
  draft: DraftState;
  uploads: HashedUploadIntent[];
  hadAutoSend: boolean;
  skillId?: string | null;
  playbackAnchor?: PlaybackAnchor | null;
}

/** 发送已在途或结果未知遇被动 401 时，仅在内存留存一次待核命令 ID（不存正文与附件）。 */
export interface AuthPendingCommandCheckSnapshot {
  kind: "pending_command";
  ownerId: string;
  conversationId: string;
  commandId: string;
}

export type AuthDraftRecoverySnapshot =
  | AuthDraftRecoveryDraftSnapshot
  | AuthPendingCommandCheckSnapshot;

type Provider = (ownerId: string) => AuthDraftRecoverySnapshot | null;

let stashed: (AuthDraftRecoverySnapshot & { expiresAt: number }) | null = null;
let activeProvider: Provider | null = null;

export function registerAuthDraftRecoveryProvider(provider: Provider): () => void {
  activeProvider = provider;
  return () => {
    if (activeProvider === provider) activeProvider = null;
  };
}

/** 仅在已认证状态首次被动 401、清理本地缓存之前同步提取一次未提交草稿或待核命令 ID 到内存。 */
export function captureAuthDraftRecovery(ownerId: string): boolean {
  const snapshot = activeProvider?.(ownerId) ?? null;
  if (!snapshot || snapshot.ownerId !== ownerId || !snapshot.conversationId || snapshot.conversationId === "new") {
    return false;
  }
  if (snapshot.kind === "pending_command" && !snapshot.commandId.trim()) {
    return false;
  }
  stashed = { ...snapshot, expiresAt: Date.now() + AUTH_DRAFT_RECOVERY_TTL_MS };
  return true;
}

/** 重新认证后立即核对归属与时效：换号或已过期直接销毁，绝不进入工作台。 */
export function pruneAuthDraftRecoveryForOwner(ownerId: string | undefined): void {
  if (!stashed) return;
  if (!ownerId || stashed.ownerId !== ownerId || Date.now() > stashed.expiresAt) {
    stashed = null;
  }
}

/** 工作台挂载时一次性消费内存交接：同号同会话且未过期才返回，其余情况立即清空。 */
export function consumeAuthDraftRecovery(
  ownerId: string | undefined,
  conversationId: string | null,
): AuthDraftRecoverySnapshot | null {
  const entry = stashed;
  stashed = null;
  if (!entry || !ownerId || !conversationId || conversationId === "new") return null;
  if (entry.ownerId !== ownerId || entry.conversationId !== conversationId || Date.now() > entry.expiresAt) {
    return null;
  }
  if (entry.kind === "pending_command" && !entry.commandId.trim()) {
    return null;
  }
  const { expiresAt: _expiresAt, ...snapshot } = entry;
  return snapshot;
}

export function clearAuthDraftRecovery(): void {
  stashed = null;
}
