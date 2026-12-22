import type { UploadReceipt, UploadSessionState } from "../../shared/agent/generated/contracts.js";
import {
  agentApi,
  AgentApiError,
  CHUNK_UPLOAD_THRESHOLD_BYTES,
  computeConfirmedSessionBytes,
} from "./api.js";
import type { HashedUploadIntent, PendingUploadIntent } from "./draft-uploads.js";

/** 完成结果不明时的有界退避序列（首次核对后最多再查 4 次，总跨度约 57 秒后停止）。 */
export const RECEIPT_RECOVERY_BACKOFF_MS = [4_000, 8_000, 15_000, 30_000] as const;
/** 在途上传进入完成校验后失回执时的有界只读对账退避（联网立即唤醒，总跨度约 58 秒，覆盖慢 /complete 入库）。 */
export const IN_FLIGHT_RECEIPT_RECONCILE_BACKOFF_MS = [1_000, 4_000, 8_000, 15_000, 30_000] as const;

export function isUnknownUploadCompletionError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return false;
  if (error instanceof AgentApiError) {
    const status = error.payload.status;
    return status === 408 || status >= 500 || (status >= 200 && status < 300);
  }
  return true;
}

function waitReconcileDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException("已取消上传", "AbortError")); return; }
    const hasWindowEvents = typeof window !== "undefined" && typeof window.addEventListener === "function";
    const cleanup = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (hasWindowEvents) window.removeEventListener("online", onOnline);
    };
    const timer = window.setTimeout(() => { cleanup(); resolve(); }, ms);
    const onOnline = () => { cleanup(); resolve(); };
    const onAbort = () => { cleanup(); reject(new DOMException("已取消上传", "AbortError")); };
    signal.addEventListener("abort", onAbort, { once: true });
    if (hasWindowEvents) window.addEventListener("online", onOnline, { once: true });
  });
}

/** 仅按原命令与摘要做只读回执对账，绝不重传文件或分片；命中终态 4xx 立即停止，耗尽后交由上层报可恢复失败。 */
export async function reconcileCompletedUploadReceipt(
  conversationId: string,
  intent: HashedUploadIntent,
  signal: AbortSignal,
  options: {
    readReceipt?: typeof agentApi.readUploadReceipt;
    backoffMs?: readonly number[];
    shouldStop?: () => boolean;
  } = {},
): Promise<UploadReceipt | null> {
  const readReceipt = options.readReceipt ?? agentApi.readUploadReceipt;
  const backoffMs = options.backoffMs ?? IN_FLIGHT_RECEIPT_RECONCILE_BACKOFF_MS;
  for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
    if (signal.aborted || options.shouldStop?.()) return null;
    try {
      return await readReceipt(conversationId, intent.commandId, intent.digest, signal);
    } catch (error) {
      if (signal.aborted || options.shouldStop?.()) return null;
      if (error instanceof AgentApiError && isTerminalClientStatus(error.payload.status)) {
        throw error;
      }
      if (attempt >= backoffMs.length) return null;
      try {
        await waitReconcileDelay(backoffMs[attempt]!, signal);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export type UploadRecoveryStatus =
  | { kind: "checking"; confirmedBytes?: number | undefined; confirmedChunks?: number | undefined; totalChunks?: number | undefined }
  | { kind: "incomplete"; confirmedBytes: number; confirmedChunks?: number | undefined; totalChunks?: number | undefined; serverVerified: boolean }
  | { kind: "awaiting_receipt"; attempts: number; confirmedBytes?: number | undefined; confirmedChunks?: number | undefined; totalChunks?: number | undefined }
  | { kind: "stopped"; reason: "exhausted" | "terminal_error" | "network_error"; confirmedBytes?: number | undefined; confirmedChunks?: number | undefined; totalChunks?: number | undefined }
  | { kind: "done" };

export function canQueryChunkSession(intent: HashedUploadIntent): boolean {
  return intent.uploadId !== undefined
    && intent.expectedRevision !== undefined
    && intent.sizeBytes > CHUNK_UPLOAD_THRESHOLD_BYTES;
}

export function isKnownIncompleteUpload(intent: PendingUploadIntent): boolean {
  return intent.uploadStage === "uploading"
    && (intent.confirmedBytes === undefined || intent.confirmedBytes < intent.sizeBytes);
}

interface RecoveryEntry {
  intent: HashedUploadIntent;
  controller: AbortController;
  inFlight: boolean;
  sessionChecked: boolean;
  attempts: number;
  paused: boolean;
  timer: number | undefined;
  status: UploadRecoveryStatus;
}

export interface UploadRecoveryOptions {
  conversationId: string;
  isSkipped: (commandId: string) => boolean;
  onReceipt: (receipt: UploadReceipt, intent: HashedUploadIntent) => void;
  onUpdateIntent: (intent: HashedUploadIntent) => void;
  onError: (intent: HashedUploadIntent, message: string) => void;
  onStatusChange: (statuses: Record<string, UploadRecoveryStatus>) => void;
  readReceipt?: typeof agentApi.readUploadReceipt;
  querySession?: typeof agentApi.queryUploadSession;
}

function isTabVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function isTerminalClientStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 409;
}

function sameProgress(a: HashedUploadIntent, b: HashedUploadIntent): boolean {
  return a.uploadId === b.uploadId
    && a.uploadStage === b.uploadStage
    && a.confirmedBytes === b.confirmedBytes
    && a.confirmedChunks === b.confirmedChunks
    && a.totalChunks === b.totalChunks;
}

export function createUploadRecoveryManager(options: UploadRecoveryOptions) {
  const entries = new Map<string, RecoveryEntry>();
  let disposed = false;

  const emitStatuses = () => {
    if (disposed) return;
    const snapshot: Record<string, UploadRecoveryStatus> = {};
    for (const [id, entry] of entries) snapshot[id] = entry.status;
    options.onStatusChange(snapshot);
  };

  const clearEntryTimer = (entry: RecoveryEntry) => {
    if (entry.timer !== undefined) {
      window.clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  };

  const setStatus = (entry: RecoveryEntry, status: UploadRecoveryStatus) => {
    entry.status = status;
    emitStatuses();
  };

  const applySessionState = (entry: RecoveryEntry, session: UploadSessionState): "done" | "incomplete" | "complete_pending" => {
    const { intent } = entry;
    if (session.completedReceipt) {
      setStatus(entry, { kind: "done" });
      if (!options.isSkipped(intent.commandId)) options.onReceipt(session.completedReceipt, intent);
      return "done";
    }
    const confirmedBytes = computeConfirmedSessionBytes(session, intent.sizeBytes);
    const confirmedChunks = session.uploadedChunks.length;
    const totalChunks = session.totalChunks;
    if (confirmedChunks < totalChunks) {
      const nextIntent: HashedUploadIntent = {
        ...intent,
        uploadId: session.uploadId,
        uploadStage: "uploading",
        confirmedBytes,
        confirmedChunks,
        totalChunks,
      };
      entry.intent = nextIntent;
      if (!sameProgress(intent, nextIntent)) options.onUpdateIntent(nextIntent);
      setStatus(entry, { kind: "incomplete", confirmedBytes, confirmedChunks, totalChunks, serverVerified: true });
      return "incomplete";
    }
    const nextIntent: HashedUploadIntent = {
      ...intent,
      uploadId: session.uploadId,
      uploadStage: "completing",
      confirmedBytes: intent.sizeBytes,
      confirmedChunks: totalChunks,
      totalChunks,
    };
    entry.intent = nextIntent;
    if (!sameProgress(intent, nextIntent)) options.onUpdateIntent(nextIntent);
    return "complete_pending";
  };

  const scheduleReceiptRetry = (entry: RecoveryEntry) => {
    if (disposed || entry.controller.signal.aborted) return;
    if (entry.attempts >= RECEIPT_RECOVERY_BACKOFF_MS.length) {
      setStatus(entry, {
        kind: "stopped",
        reason: "exhausted",
        confirmedBytes: entry.intent.confirmedBytes,
        confirmedChunks: entry.intent.confirmedChunks,
        totalChunks: entry.intent.totalChunks,
      });
      return;
    }
    const delayMs = RECEIPT_RECOVERY_BACKOFF_MS[entry.attempts]!;
    entry.attempts += 1;
    setStatus(entry, {
      kind: "awaiting_receipt",
      attempts: entry.attempts,
      confirmedBytes: entry.intent.confirmedBytes,
      confirmedChunks: entry.intent.confirmedChunks,
      totalChunks: entry.intent.totalChunks,
    });
    if (!isTabVisible() || !isOnline()) {
      entry.paused = true;
      return;
    }
    entry.paused = false;
    clearEntryTimer(entry);
    entry.timer = window.setTimeout(() => {
      entry.timer = undefined;
      void probeReceipt(entry);
    }, delayMs);
  };

  const probeSessionOnce = async (entry: RecoveryEntry): Promise<"done" | "incomplete" | "complete_pending" | "failed"> => {
    const { intent } = entry;
    if (!canQueryChunkSession(intent)) return "failed";
    entry.sessionChecked = true;
    const querySession = options.querySession ?? agentApi.queryUploadSession;
    try {
      const session = await querySession(options.conversationId, {
        commandId: intent.commandId,
        expectedRevision: intent.expectedRevision!,
        rights: intent.rights,
        fileName: intent.fileName,
        mimeType: intent.mimeType,
        sizeBytes: intent.sizeBytes,
        digest: intent.digest,
      }, entry.controller.signal);
      if (disposed || entry.controller.signal.aborted || options.isSkipped(intent.commandId)) return "done";
      return applySessionState(entry, session);
    } catch (error) {
      if (disposed || entry.controller.signal.aborted) return "done";
      if (error instanceof AgentApiError) {
        if (error.payload.status === 409) {
          options.onError(intent, error.message);
          setStatus(entry, { kind: "stopped", reason: "terminal_error" });
          return "done";
        }
        if (isTerminalClientStatus(error.payload.status)) {
          setStatus(entry, { kind: "stopped", reason: "terminal_error" });
          return "done";
        }
      }
      return "failed";
    }
  };

  const probeReceipt = async (entry: RecoveryEntry): Promise<void> => {
    const { intent } = entry;
    if (disposed || entry.controller.signal.aborted || entry.inFlight || options.isSkipped(intent.commandId)) return;
    clearEntryTimer(entry);
    entry.inFlight = true;
    const readReceipt = options.readReceipt ?? agentApi.readUploadReceipt;
    try {
      const receipt = await readReceipt(options.conversationId, intent.commandId, intent.digest, entry.controller.signal);
      if (disposed || entry.controller.signal.aborted || options.isSkipped(intent.commandId)) return;
      setStatus(entry, { kind: "done" });
      options.onReceipt(receipt, intent);
    } catch (error) {
      if (disposed || entry.controller.signal.aborted) return;
      if (error instanceof AgentApiError) {
        if (error.payload.status === 409) {
          options.onError(intent, error.message);
          setStatus(entry, { kind: "stopped", reason: "terminal_error" });
          return;
        }
        if (isTerminalClientStatus(error.payload.status)) {
          setStatus(entry, { kind: "stopped", reason: "terminal_error" });
          return;
        }
        if (error.payload.status === 404 && !entry.sessionChecked && canQueryChunkSession(intent)) {
          const outcome = await probeSessionOnce(entry);
          if (outcome === "done" || outcome === "incomplete") return;
        }
      }
      scheduleReceiptRetry(entry);
    } finally {
      entry.inFlight = false;
    }
  };

  const startEntry = async (entry: RecoveryEntry): Promise<void> => {
    const { intent } = entry;
    if (disposed || entry.controller.signal.aborted || entry.inFlight || options.isSkipped(intent.commandId)) return;
    // 已知仍有未传分片的分片上传：优先单次查现有 session 获取服务端已确认字节，不轮询 404 回执。
    if (canQueryChunkSession(intent) && isKnownIncompleteUpload(intent)) {
      entry.inFlight = true;
      setStatus(entry, {
        kind: "checking",
        confirmedBytes: intent.confirmedBytes,
        confirmedChunks: intent.confirmedChunks,
        totalChunks: intent.totalChunks,
      });
      let outcome: "done" | "incomplete" | "complete_pending" | "failed" = "failed";
      try {
        outcome = await probeSessionOnce(entry);
      } finally {
        entry.inFlight = false;
      }
      if (outcome === "done" || outcome === "incomplete") return;
      if (outcome === "complete_pending") {
        await probeReceipt(entry);
        return;
      }
      // 网络瞬断导致 session 查询失败：保留上次已确认字节，不退化成 4s 404 轮询；等恢复联网或重选文件再核对。
      setStatus(entry, {
        kind: "incomplete",
        confirmedBytes: entry.intent.confirmedBytes ?? 0,
        confirmedChunks: entry.intent.confirmedChunks,
        totalChunks: entry.intent.totalChunks,
        serverVerified: false,
      });
      return;
    }
    setStatus(entry, {
      kind: "checking",
      confirmedBytes: intent.confirmedBytes,
      confirmedChunks: intent.confirmedChunks,
      totalChunks: intent.totalChunks,
    });
    await probeReceipt(entry);
  };

  const sync = (intents: readonly HashedUploadIntent[]) => {
    if (disposed) return;
    const activeIds = new Set(intents.map(item => item.commandId));
    let removed = false;
    for (const [id, entry] of entries) {
      if (activeIds.has(id)) continue;
      clearEntryTimer(entry);
      entry.controller.abort();
      entries.delete(id);
      removed = true;
    }
    const newlyAdded: RecoveryEntry[] = [];
    for (const intent of intents) {
      const existing = entries.get(intent.commandId);
      if (existing) {
        existing.intent = intent;
        continue;
      }
      const initialStatus: UploadRecoveryStatus = isKnownIncompleteUpload(intent)
        ? {
            kind: "incomplete",
            confirmedBytes: intent.confirmedBytes ?? 0,
            confirmedChunks: intent.confirmedChunks,
            totalChunks: intent.totalChunks,
            serverVerified: false,
          }
        : {
            kind: "checking",
            confirmedBytes: intent.confirmedBytes,
            confirmedChunks: intent.confirmedChunks,
            totalChunks: intent.totalChunks,
          };
      const entry: RecoveryEntry = {
        intent,
        controller: new AbortController(),
        inFlight: false,
        sessionChecked: false,
        attempts: 0,
        paused: false,
        timer: undefined,
        status: initialStatus,
      };
      entries.set(intent.commandId, entry);
      newlyAdded.push(entry);
    }
    if (removed || newlyAdded.length > 0) emitStatuses();
    for (const entry of newlyAdded) void startEntry(entry);
  };

  const handleOnline = () => {
    if (disposed) return;
    for (const entry of entries.values()) {
      if (entry.inFlight || options.isSkipped(entry.intent.commandId)) continue;
      if (entry.status.kind === "done") continue;
      if (entry.status.kind === "stopped" && entry.status.reason === "terminal_error") continue;
      if (entry.status.kind === "incomplete") {
        if (!entry.status.serverVerified) void startEntry(entry);
        continue;
      }
      if (entry.status.kind === "stopped" && entry.status.reason === "exhausted") {
        // 断网重连后给一次新鲜核对，不恢复无限轮询。
        void probeReceipt(entry);
        continue;
      }
      if (entry.status.kind === "awaiting_receipt") {
        clearEntryTimer(entry);
        entry.paused = false;
        void probeReceipt(entry);
      }
    }
  };

  const handleVisibilityChange = () => {
    if (disposed) return;
    if (!isTabVisible()) {
      for (const entry of entries.values()) {
        if (entry.status.kind === "awaiting_receipt" && entry.timer !== undefined) {
          clearEntryTimer(entry);
          entry.paused = true;
        }
      }
      return;
    }
    for (const entry of entries.values()) {
      if (entry.inFlight || options.isSkipped(entry.intent.commandId)) continue;
      if (entry.status.kind === "awaiting_receipt" && entry.paused && isOnline()) {
        entry.paused = false;
        void probeReceipt(entry);
      }
    }
  };

  const dispose = () => {
    disposed = true;
    for (const entry of entries.values()) {
      clearEntryTimer(entry);
      entry.controller.abort();
    }
    entries.clear();
  };

  return { sync, handleOnline, handleVisibilityChange, dispose };
}
