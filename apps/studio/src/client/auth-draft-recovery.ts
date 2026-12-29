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

type StashedRecoveryEntry = AuthDraftRecoverySnapshot & {
  expiresAt: number;
  /** 同步抓拍同账号其他会话在 localStorage 中的草稿（不含当前激活会话），待同号重登后原位还原。 */
  otherLocalStorageDrafts?: Record<string, string>;
};

const SESSION_STASH_KEY = "vf:auth-recovery-stash";
const NO_ACTIVE_CONVERSATION_SENTINEL = "__none__";

let stashed: StashedRecoveryEntry | null = null;
let activeProvider: Provider | null = null;

function persistStash(entry: StashedRecoveryEntry | null): void {
  stashed = entry;
  if (typeof window === "undefined") return;
  try {
    if (entry) window.sessionStorage.setItem(SESSION_STASH_KEY, JSON.stringify(entry));
    else window.sessionStorage.removeItem(SESSION_STASH_KEY);
  } catch {
    /* sessionStorage 不可用时退回纯内存交接，不阻塞认证恢复。 */
  }
}

function readStash(): StashedRecoveryEntry | null {
  if (stashed) return stashed;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_STASH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StashedRecoveryEntry> | null;
    if (!parsed || typeof parsed.ownerId !== "string" || typeof parsed.conversationId !== "string" || typeof parsed.expiresAt !== "number") {
      window.sessionStorage.removeItem(SESSION_STASH_KEY);
      return null;
    }
    stashed = parsed as StashedRecoveryEntry;
    return stashed;
  } catch {
    return null;
  }
}

function collectOtherOwnerLocalDrafts(ownerId: string, activeConversationId: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (typeof window === "undefined") return result;
  const prefix = `vf:agent:${ownerId}:draft:`;
  try {
    const storage = window.localStorage;
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const convId = key.slice(prefix.length);
      if (!convId || convId === "new" || convId === activeConversationId) continue;
      const value = storage.getItem(key);
      if (value) result[key] = value;
    }
  } catch {
    /* localStorage 不可用时跳过后台草稿抓拍。 */
  }
  return result;
}

export function registerAuthDraftRecoveryProvider(provider: Provider): () => void {
  activeProvider = provider;
  return () => {
    if (activeProvider === provider) activeProvider = null;
  };
}

/** 仅在已认证状态首次被动 401、清理本地缓存之前同步提取一次未提交草稿（含多会话草稿与欢迎页草稿）或待核命令 ID。 */
export function captureAuthDraftRecovery(ownerId: string): boolean {
  const existing = readStash();
  if (existing && existing.ownerId === ownerId && Date.now() <= existing.expiresAt) {
    // 并发多个 401 到达时保留首次清空缓存前抓拍的完整快照，不被清空后的空状态覆写。
    return true;
  }
  const snapshot = activeProvider?.(ownerId) ?? null;
  const validSnapshot = snapshot
    && snapshot.ownerId === ownerId
    && Boolean(snapshot.conversationId)
    && snapshot.conversationId !== "new"
    && (snapshot.kind !== "pending_command" || Boolean(snapshot.commandId.trim()))
    ? snapshot
    : null;
  const otherDrafts = collectOtherOwnerLocalDrafts(ownerId, validSnapshot?.conversationId ?? null);
  const hasOtherDrafts = Object.keys(otherDrafts).length > 0;
  if (!validSnapshot && !hasOtherDrafts) {
    return false;
  }
  const baseSnapshot: AuthDraftRecoverySnapshot = validSnapshot ?? {
    kind: "draft",
    ownerId,
    conversationId: NO_ACTIVE_CONVERSATION_SENTINEL,
    draft: { text: "", targetArtifactId: null, targetRevisionId: null },
    uploads: [],
    hadAutoSend: false,
  };
  persistStash({
    ...baseSnapshot,
    expiresAt: Date.now() + AUTH_DRAFT_RECOVERY_TTL_MS,
    ...(hasOtherDrafts ? { otherLocalStorageDrafts: otherDrafts } : {}),
  });
  return true;
}

/** 重新认证后立即核对归属与时效：换号或已过期直接销毁，绝不进入工作台；同号重登则还原其他会话草稿。 */
export function pruneAuthDraftRecoveryForOwner(ownerId: string | undefined): void {
  const entry = readStash();
  if (!entry) return;
  if (!ownerId || entry.ownerId !== ownerId || Date.now() > entry.expiresAt) {
    persistStash(null);
    return;
  }
  if (entry.otherLocalStorageDrafts && typeof window !== "undefined") {
    try {
      for (const [key, value] of Object.entries(entry.otherLocalStorageDrafts)) {
        if (window.localStorage.getItem(key) === null) {
          window.localStorage.setItem(key, value);
        }
      }
    } catch {
      /* 存储受限时忽略后台草稿写回。 */
    }
    const { otherLocalStorageDrafts: _restored, ...remaining } = entry;
    if (remaining.conversationId === NO_ACTIVE_CONVERSATION_SENTINEL) {
      persistStash(null);
    } else {
      persistStash(remaining);
    }
  }
}

/** 工作台挂载时一次性消费交接：同号同会话（含欢迎页 "new"）且未过期才返回，其余情况立即清空。 */
export function consumeAuthDraftRecovery(
  ownerId: string | undefined,
  conversationId: string | null,
): AuthDraftRecoverySnapshot | null {
  const entry = readStash();
  persistStash(null);
  if (!entry || !ownerId || !conversationId || conversationId === "new" || entry.conversationId === NO_ACTIVE_CONVERSATION_SENTINEL) return null;
  if (entry.ownerId !== ownerId || entry.conversationId !== conversationId || Date.now() > entry.expiresAt) {
    return null;
  }
  if (entry.kind === "pending_command" && !entry.commandId.trim()) {
    return null;
  }
  const { expiresAt: _expiresAt, otherLocalStorageDrafts: _other, ...snapshot } = entry;
  return snapshot;
}

export function clearAuthDraftRecovery(): void {
  persistStash(null);
}
