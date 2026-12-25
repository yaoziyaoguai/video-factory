import { useEffect, useRef, useState } from "react";
import type { Conversation, UploadReceipt } from "../../shared/agent/generated/contracts.js";
import { agentApi, AgentApiError, CHUNK_UPLOAD_THRESHOLD_BYTES, UPLOAD_PAUSE_ABORT_REASON, type UploadProgressMetrics, type UploadProgressStage } from "./api.js";
import type { HashedUploadIntent, PendingUploadIntent } from "./draft-uploads.js";
import { isUnknownUploadCompletionError } from "./upload-recovery.js";

export interface PendingUpload {
  id: string;
  owner: string;
  file: File;
  phase: "selected" | "queued" | "uploading" | "failed";
  stage?: UploadProgressStage | undefined;
  progress: number | null;
  loadedBytes?: number | undefined;
  confirmedBytes?: number | undefined;
  inFlightBytes?: number | undefined;
  confirmedChunks?: number | undefined;
  totalChunks?: number | undefined;
  retryingChunk?: number | undefined;
  retryAttempt?: number | undefined;
  totalBytes?: number | undefined;
  bytesPerSecond?: number | null | undefined;
  startedAt?: number | undefined;
  error?: string | undefined;
  expectedRevision?: number | undefined;
  uploadSession?: { conversationId: string; uploadId: string } | undefined;
  controller: AbortController;
  confirmedAt: number | null;
}

type OnIntent = (draftId: string, intent: PendingUploadIntent) => boolean;
type OnReceipt = (receipt: UploadReceipt, intent: HashedUploadIntent, conversationId: string) => void;
type OnConfirmBatch = (draftId: string, intents: PendingUploadIntent[]) => boolean;
type OnReconcileReceipt = (conversationId: string, intent: HashedUploadIntent, signal: AbortSignal) => Promise<UploadReceipt | null>;

// File 只在当前页内存里；权利确认一整批后立刻保存元数据，摘要和回执再逐项补齐。
export function useComposerUploads() {
  const jobs = useRef(new Map<string, PendingUpload>());
  // 标记当前活跃 uploadFile 已绑定 abort->DELETE 清理器，避免取消时漏清或双发 DELETE。
  const activeSessionBound = useRef(new Set<string>());
  const [entries, setEntries] = useState<PendingUpload[]>([]);
  const publish = () => setEntries([...jobs.current.values()]);
  const update = (id: string, patch: Partial<PendingUpload>) => {
    const job = jobs.current.get(id);
    if (job) { jobs.current.set(id, { ...job, ...patch }); publish(); }
  };
  const updateFor = (id: string, controller: AbortController, patch: Partial<PendingUpload>) => {
    const job = jobs.current.get(id);
    if (job && job.controller === controller && !controller.signal.aborted) {
      jobs.current.set(id, { ...job, ...patch });
      publish();
    }
  };
  const deleteFor = (id: string, controller: AbortController) => {
    const job = jobs.current.get(id);
    if (job && job.controller === controller) {
      jobs.current.delete(id);
      publish();
    }
  };
  const cleanupSession = (job: PendingUpload) => {
    if (job.uploadSession) {
      agentApi.cancelUploadSession(job.uploadSession.conversationId, job.uploadSession.uploadId);
    }
  };
  useEffect(() => {
    const tasks = jobs.current;
    const bound = activeSessionBound.current;
    return () => {
      // 卸载/刷新仅暂停本地传输，绝不主动发送 DELETE 销毁服务端可续传断点；账号隔离由服务端 owner 校验与 TTL 保障。
      for (const job of tasks.values()) {
        bound.delete(job.id);
        job.controller.abort(UPLOAD_PAUSE_ABORT_REASON);
      }
      tasks.clear();
      bound.clear();
    };
  }, []);
  const remove = (id: string) => {
    const job = jobs.current.get(id);
    if (job) {
      const managedByApi = activeSessionBound.current.has(id);
      activeSessionBound.current.delete(id);
      job.controller.abort();
      // 活跃上传已绑定 uploadId 的由 abort 监听器发 DELETE；其余态（含失败重传未进会话前）主动清理服务端分片目录。
      if (!managedByApi) cleanupSession(job);
      jobs.current.delete(id);
      publish();
    }
  };
  const stage = (owner: string, files: File[]) => {
    for (const file of files) {
      const id = agentApi.newCommandId();
      jobs.current.set(id, { id, owner, file, phase: "selected", progress: null, controller: new AbortController(), confirmedAt: null });
    }
    publish();
  };
  const upload = async (
    owner: string,
    getConversation: () => Promise<Conversation>,
    onReceipt: OnReceipt,
    onIntent?: OnIntent,
    confirmBatch?: OnConfirmBatch,
    onlyCommandId?: string,
    reconcileReceipt?: OnReconcileReceipt,
  ) => {
    const initialSelection = [...jobs.current.values()].filter(job => job.owner === owner && (onlyCommandId === undefined || job.id === onlyCommandId));
    if (!initialSelection.length || initialSelection.some(job => job.phase === "queued" || job.phase === "uploading")) return;
    const confirmedAt = Date.now();
    const metadata = (job: PendingUpload): PendingUploadIntent => ({
      commandId: job.id, fileName: job.file.name, mimeType: job.file.type || "application/octet-stream", sizeBytes: job.file.size,
      rights: "owned_or_licensed", createdAt: job.confirmedAt ?? confirmedAt,
    });
    const choices = initialSelection.filter(job => job.confirmedAt === null).map(metadata);
    if (choices.length && confirmBatch?.(owner, choices) === false) return;
    const selection: PendingUpload[] = [];
    for (const prev of initialSelection) {
      // 每次启动/重试分配独立 AbortController，防止旧尝试迟到响应复活已取消或重选的任务。
      const controller = prev.phase === "failed" ? new AbortController() : prev.controller;
      const nextJob: PendingUpload = {
        ...prev,
        controller,
        confirmedAt: metadata(prev).createdAt,
        phase: "queued",
        stage: undefined,
        progress: null,
        loadedBytes: undefined,
        confirmedBytes: undefined,
        inFlightBytes: undefined,
        confirmedChunks: undefined,
        totalChunks: undefined,
        retryingChunk: undefined,
        retryAttempt: undefined,
        totalBytes: prev.file.size,
        bytesPerSecond: null,
        error: undefined,
      };
      jobs.current.set(prev.id, nextJob);
      selection.push(nextJob);
    }
    publish();
    const prepare = async (job: PendingUpload, draftId: string) => {
      const { controller } = job;
      if (controller.signal.aborted || jobs.current.get(job.id)?.controller !== controller) return;
      updateFor(job.id, controller, { stage: "preparing", progress: 0, loadedBytes: 0, totalBytes: job.file.size });
      let lastHashEmitAt = 0;
      try {
        const digest = await agentApi.hashFile(job.file, controller.signal, (hashedBytes, totalBytes) => {
          if (controller.signal.aborted || jobs.current.get(job.id)?.controller !== controller) return;
          const now = performance.now();
          if (hashedBytes < totalBytes && lastHashEmitAt > 0 && now - lastHashEmitAt < 120) return;
          lastHashEmitAt = now;
          updateFor(job.id, controller, {
            stage: "preparing",
            loadedBytes: hashedBytes,
            totalBytes,
            progress: totalBytes > 0 ? Math.min(0.999, hashedBytes / totalBytes) : 0,
          });
        });
        controller.signal.throwIfAborted();
        if (jobs.current.get(job.id)?.controller !== controller) return;
        const intent: HashedUploadIntent = { ...metadata(job), digest,
          ...(job.expectedRevision !== undefined ? { expectedRevision: job.expectedRevision } : {}),
          ...(job.uploadSession ? { uploadId: job.uploadSession.uploadId } : {}),
          ...(job.confirmedBytes !== undefined ? { confirmedBytes: job.confirmedBytes } : {}),
          ...(job.confirmedChunks !== undefined ? { confirmedChunks: job.confirmedChunks } : {}),
          ...(job.totalChunks !== undefined ? { totalChunks: job.totalChunks } : {}),
        };
        if (onIntent?.(draftId, intent) === false) { deleteFor(job.id, controller); return; }
        updateFor(job.id, controller, { stage: undefined, progress: null, loadedBytes: undefined });
        return intent;
      } catch (error) {
        if (!controller.signal.aborted && jobs.current.get(job.id)?.controller === controller) {
          updateFor(job.id, controller, { phase: "failed", stage: undefined, progress: null, error: (error as Error).message });
        }
      }
    };
    // 只提前校验下一件。首件建会话会迁移整批草稿，迁移后所有摘要写入新归属。
    let conversation: Conversation | undefined;
    let usedInitialConversation = false;
    let preparing = prepare(selection[0]!, owner);
    for (const [index, job] of selection.entries()) {
      const { controller } = job;
      const { signal } = controller;
      let intent = await preparing;
      if (intent && !conversation && !signal.aborted && jobs.current.get(job.id)?.controller === controller) {
        try {
          conversation = await getConversation();
        } catch (error) {
          const message = (error as Error).message;
          for (const pending of selection.slice(index)) {
            updateFor(pending.id, pending.controller, { phase: "failed", stage: undefined, error: message });
          }
          if (!signal.aborted && jobs.current.get(job.id)?.controller === controller) onIntent?.(owner, { ...intent, error: message });
          return;
        }
        if (owner === "new") {
          for (const pending of jobs.current.values()) if (pending.owner === owner) update(pending.id, { owner: conversation.id });
        }
      }
      const next = selection[index + 1];
      if (next) preparing = prepare(next, conversation?.id ?? owner);
      if (!conversation || !intent || signal.aborted || jobs.current.get(job.id)?.controller !== controller) continue;
      const conversationId = conversation.id;
      let enteredCompletionVerify = false;
      try {
        // 前件回执可能是历史记录，取消也可能发生在提交后。后件首次绑定版本时以服务端当前会话为准。
        // 已尝试的命令保留原版本，直到服务端明确拒绝该版本。
        updateFor(job.id, controller, { phase: "uploading", stage: "preparing", startedAt: Date.now(), bytesPerSecond: null });
        const expectedRevision = job.expectedRevision ?? (!usedInitialConversation
          ? conversation.revision
          : (await agentApi.readConversation(conversationId, signal)).revision);
        usedInitialConversation = true;
        signal.throwIfAborted();
        if (jobs.current.get(job.id)?.controller !== controller) continue;
        const isChunkedFile = job.file.size > CHUNK_UPLOAD_THRESHOLD_BYTES;
        let bound: HashedUploadIntent = {
          ...intent,
          expectedRevision,
          // 单文件 <= 4 MiB 发起即可能直达服务端落库，标记为完成阶段待核对；分片文件待会话建立后按分片进度落盘。
          ...(isChunkedFile ? {} : { uploadStage: "completing" as const }),
        };
        intent = bound;
        if (onIntent?.(conversationId, bound) === false) { deleteFor(job.id, controller); continue; }
        updateFor(job.id, controller, { phase: "uploading", stage: "preparing", expectedRevision, bytesPerSecond: null });
        const receipt = await agentApi.uploadFile(conversationId, {
          commandId: job.id, expectedRevision, rights: bound.rights, file: job.file,
        }, signal, (progress, metrics?: UploadProgressMetrics) => {
          if (signal.aborted || jobs.current.get(job.id)?.controller !== controller) return;
          if (metrics?.uploadId) activeSessionBound.current.add(job.id);
          else if (progress === 1) activeSessionBound.current.delete(job.id);
          const nextStage: UploadProgressStage = metrics?.stage ?? (progress === 1 ? "verifying" : "sending");
          if (nextStage === "verifying" || nextStage === "stored" || progress === 1) {
            enteredCompletionVerify = true;
          }
          updateFor(job.id, controller, {
            progress,
            stage: nextStage,
            ...(metrics ? {
              loadedBytes: metrics.loadedBytes,
              confirmedBytes: metrics.confirmedBytes,
              inFlightBytes: metrics.inFlightBytes,
              confirmedChunks: metrics.confirmedChunks,
              totalChunks: metrics.totalChunks,
              retryingChunk: metrics.retryingChunk,
              retryAttempt: metrics.retryAttempt,
              totalBytes: metrics.totalBytes,
              bytesPerSecond: metrics.bytesPerSecond,
              ...(metrics.uploadId
                ? { uploadSession: { conversationId, uploadId: metrics.uploadId } }
                : progress === 1
                  ? { uploadSession: undefined }
                  : {}),
            } : {}),
          });
          const nextUploadStage: HashedUploadIntent["uploadStage"] =
            nextStage === "verifying" || nextStage === "stored" || progress === 1
            || (metrics?.confirmedChunks !== undefined && metrics.totalChunks !== undefined && metrics.confirmedChunks >= metrics.totalChunks)
              ? "completing"
              : metrics?.uploadId || isChunkedFile
                ? "uploading"
                : bound.uploadStage;
          const nextUploadId = metrics?.uploadId ?? bound.uploadId;
          const nextConfirmedBytes = metrics?.confirmedBytes !== undefined ? metrics.confirmedBytes : bound.confirmedBytes;
          const nextConfirmedChunks = metrics?.confirmedChunks !== undefined ? metrics.confirmedChunks : bound.confirmedChunks;
          const nextTotalChunks = metrics?.totalChunks !== undefined ? metrics.totalChunks : bound.totalChunks;
          if (
            nextUploadId !== bound.uploadId
            || nextUploadStage !== bound.uploadStage
            || nextConfirmedBytes !== bound.confirmedBytes
            || nextConfirmedChunks !== bound.confirmedChunks
            || nextTotalChunks !== bound.totalChunks
          ) {
            bound = {
              ...bound,
              ...(nextUploadId !== undefined ? { uploadId: nextUploadId } : {}),
              ...(nextUploadStage !== undefined ? { uploadStage: nextUploadStage } : {}),
              ...(nextConfirmedBytes !== undefined ? { confirmedBytes: nextConfirmedBytes } : {}),
              ...(nextConfirmedChunks !== undefined ? { confirmedChunks: nextConfirmedChunks } : {}),
              ...(nextTotalChunks !== undefined ? { totalChunks: nextTotalChunks } : {}),
            };
            intent = bound;
            onIntent?.(conversationId, bound);
          }
        });
        activeSessionBound.current.delete(job.id);
        if (signal.aborted || jobs.current.get(job.id)?.controller !== controller) continue;
        onReceipt(receipt, bound, conversationId);
        deleteFor(job.id, controller);
      } catch (error) {
        activeSessionBound.current.delete(job.id);
        let failureError: unknown = error;
        // 已进入服务端完成校验但未读到回执时，先按原命令与摘要做只读对账，绝不盲目重传或直接判死。
        if (
          !signal.aborted
          && jobs.current.get(job.id)?.controller === controller
          && enteredCompletionVerify
          && intent.uploadStage === "completing"
          && reconcileReceipt
          && isUnknownUploadCompletionError(error)
        ) {
          updateFor(job.id, controller, {
            stage: "awaiting_receipt",
            bytesPerSecond: null,
            retryingChunk: undefined,
            retryAttempt: undefined,
          });
          try {
            const recovered = await reconcileReceipt(conversationId, intent, signal);
            if (recovered && !signal.aborted && jobs.current.get(job.id)?.controller === controller) {
              onReceipt(recovered, intent, conversationId);
              deleteFor(job.id, controller);
              continue;
            }
          } catch (reconcileError) {
            failureError = reconcileError;
          }
        }
        if (!signal.aborted && jobs.current.get(job.id)?.controller === controller) {
          const staleRevision = failureError instanceof AgentApiError && failureError.payload.code === "STALE_REVISION";
          const sessionExpired = failureError instanceof AgentApiError && failureError.payload.status === 404;
          const message = failureError instanceof Error ? failureError.message : "素材上传失败，请重试。";
          updateFor(job.id, controller, {
            phase: "failed",
            stage: undefined,
            bytesPerSecond: null,
            retryingChunk: undefined,
            retryAttempt: undefined,
            error: message,
            ...(staleRevision ? { expectedRevision: undefined } : {}),
            ...(sessionExpired ? { confirmedBytes: undefined, confirmedChunks: undefined } : {}),
          });
          const nextFailedIntent: HashedUploadIntent = { ...intent, error: message };
          if (staleRevision) delete nextFailedIntent.expectedRevision;
          if (sessionExpired) {
            delete nextFailedIntent.confirmedBytes;
            delete nextFailedIntent.confirmedChunks;
          }
          onIntent?.(conversationId, nextFailedIntent);
        }
      }
    }
  };
  // 工作台核对过摘要后才建立可重试任务，File 始终是原命令绑定的内容。
  const resume = (
    owner: string,
    intent: PendingUploadIntent,
    file: File,
    getConversation: () => Promise<Conversation>,
    onReceipt: OnReceipt,
    onIntent: OnIntent,
    reconcileReceipt?: OnReconcileReceipt,
  ) => {
    const existing = jobs.current.get(intent.commandId);
    if (existing) {
      activeSessionBound.current.delete(intent.commandId);
      // 替换旧尝试控制器仅中止旧传输，绝不发送 DELETE 以免晚到 DELETE 误杀即将续传的同一会话。
      existing.controller.abort(UPLOAD_PAUSE_ABORT_REASON);
    }
    jobs.current.set(intent.commandId, {
      id: intent.commandId, owner, file, phase: "selected", progress: null,
      expectedRevision: intent.expectedRevision,
      ...(intent.uploadId ? { uploadSession: { conversationId: owner, uploadId: intent.uploadId } } : {}),
      ...(intent.confirmedBytes !== undefined ? { confirmedBytes: intent.confirmedBytes } : {}),
      ...(intent.confirmedChunks !== undefined ? { confirmedChunks: intent.confirmedChunks } : {}),
      ...(intent.totalChunks !== undefined ? { totalChunks: intent.totalChunks } : {}),
      controller: new AbortController(), confirmedAt: intent.createdAt,
    });
    return upload(owner, getConversation, onReceipt, onIntent, undefined, intent.commandId, reconcileReceipt);
  };
  const bindSelection = (from: string, to: string) => {
    for (const job of jobs.current.values()) if (job.owner === from && job.confirmedAt === null) update(job.id, { owner: to });
  };
  return { entries, stage, remove, upload, resume, bindSelection };
}
