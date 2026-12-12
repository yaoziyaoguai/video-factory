import { useEffect, useRef, useState } from "react";
import type { Conversation, UploadReceipt } from "../../shared/agent/generated/contracts.js";
import { agentApi, AgentApiError, type UploadProgressMetrics } from "./api.js";
import type { HashedUploadIntent, PendingUploadIntent } from "./draft-uploads.js";

export interface PendingUpload {
  id: string;
  owner: string;
  file: File;
  phase: "selected" | "queued" | "uploading" | "failed";
  progress: number | null;
  loadedBytes?: number | undefined;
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

// File 只在当前页内存里；权利确认一整批后立刻保存元数据，摘要和回执再逐项补齐。
export function useComposerUploads() {
  const jobs = useRef(new Map<string, PendingUpload>());
  const [entries, setEntries] = useState<PendingUpload[]>([]);
  const publish = () => setEntries([...jobs.current.values()]);
  const update = (id: string, patch: Partial<PendingUpload>) => {
    const job = jobs.current.get(id);
    if (job) { jobs.current.set(id, { ...job, ...patch }); publish(); }
  };
  const cleanupSession = (job: PendingUpload) => {
    if (job.uploadSession) {
      agentApi.cancelUploadSession(job.uploadSession.conversationId, job.uploadSession.uploadId);
    }
  };
  useEffect(() => {
    const tasks = jobs.current;
    return () => {
      for (const job of tasks.values()) {
        job.controller.abort();
        if (job.phase === "failed") cleanupSession(job);
      }
      tasks.clear();
    };
  }, []);
  const remove = (id: string) => {
    const job = jobs.current.get(id);
    if (job) {
      const wasActive = job.phase === "uploading" || job.phase === "queued";
      job.controller.abort();
      // 活跃上传由 abort 监听器发 DELETE；失败态监听器已卸下，移除时主动清理服务端分片目录。
      if (!wasActive) cleanupSession(job);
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
  ) => {
    const selection = [...jobs.current.values()].filter(job => job.owner === owner && (onlyCommandId === undefined || job.id === onlyCommandId));
    if (!selection.length || selection.some(job => job.phase === "queued" || job.phase === "uploading")) return;
    const confirmedAt = Date.now();
    const metadata = (job: PendingUpload): PendingUploadIntent => ({
      commandId: job.id, fileName: job.file.name, mimeType: job.file.type || "application/octet-stream", sizeBytes: job.file.size,
      rights: "owned_or_licensed", createdAt: job.confirmedAt ?? confirmedAt,
    });
    const choices = selection.filter(job => job.confirmedAt === null).map(metadata);
    if (choices.length && confirmBatch?.(owner, choices) === false) return;
    for (const job of selection) {
      update(job.id, { confirmedAt: metadata(job).createdAt, phase: "queued", progress: null, loadedBytes: undefined,
        totalBytes: job.file.size, bytesPerSecond: null, error: undefined });
    }
    const intents = new Map<string, HashedUploadIntent>();
    for (const job of selection) {
      if (job.controller.signal.aborted) continue;
      try {
        const digest = await agentApi.hashFile(job.file, job.controller.signal);
        job.controller.signal.throwIfAborted();
        const intent = { ...metadata(job), digest,
          ...(job.expectedRevision !== undefined ? { expectedRevision: job.expectedRevision } : {}),
          ...(job.uploadSession ? { uploadId: job.uploadSession.uploadId } : {}),
        };
        if (onIntent?.(job.owner, intent) === false) { jobs.current.delete(job.id); publish(); continue; }
        intents.set(job.id, intent);
      } catch (error) {
        if (!job.controller.signal.aborted) update(job.id, { phase: "failed", error: (error as Error).message });
      }
    }
    if (!selection.some(job => intents.has(job.id) && !job.controller.signal.aborted)) return;
    let conversation: Conversation;
    try {
      conversation = await getConversation();
    } catch (error) {
      for (const job of selection) {
        if (job.controller.signal.aborted) continue;
        update(job.id, { phase: "failed", error: (error as Error).message });
        const intent = intents.get(job.id);
        if (intent) onIntent?.(job.owner, { ...intent, error: (error as Error).message });
      }
      return;
    }
    if (owner === "new") {
      for (const job of jobs.current.values()) if (job.owner === owner) update(job.id, { owner: conversation.id });
    }
    for (const [index, job] of selection.entries()) {
      const { signal } = job.controller;
      if (signal.aborted) continue;
      let intent = intents.get(job.id);
      if (!intent) continue;
      try {
        // 前件回执可能是历史记录，取消也可能发生在提交后。后件首次绑定版本时以服务端当前会话为准。
        // 已尝试的命令保留原版本，直到服务端明确拒绝该版本。
        const expectedRevision = job.expectedRevision ?? (index === 0
          ? conversation.revision
          : (await agentApi.readConversation(conversation.id, signal)).revision);
        signal.throwIfAborted();
        let bound: HashedUploadIntent = { ...intent, expectedRevision };
        intent = bound;
        if (onIntent?.(conversation.id, bound) === false) { jobs.current.delete(job.id); publish(); continue; }
        update(job.id, { phase: "uploading", expectedRevision, startedAt: Date.now(), bytesPerSecond: null });
        const receipt = await agentApi.uploadFile(conversation.id, {
          commandId: job.id, expectedRevision, rights: bound.rights, file: job.file,
        }, signal, (progress, metrics?: UploadProgressMetrics) => {
          if (signal.aborted) return;
          update(job.id, {
            progress,
            ...(metrics ? {
              loadedBytes: metrics.loadedBytes,
              totalBytes: metrics.totalBytes,
              bytesPerSecond: metrics.bytesPerSecond,
              ...(metrics.uploadId
                ? { uploadSession: { conversationId: conversation.id, uploadId: metrics.uploadId } }
                : progress === 1
                  ? { uploadSession: undefined }
                  : {}),
            } : {}),
          });
          if (metrics?.uploadId && metrics.uploadId !== bound.uploadId) {
            bound = { ...bound, uploadId: metrics.uploadId };
            intent = bound;
            onIntent?.(conversation.id, bound);
          }
        });
        if (signal.aborted) continue;
        onReceipt(receipt, bound, conversation.id);
        jobs.current.delete(job.id);
        publish();
      } catch (error) {
        if (!signal.aborted) {
          const staleRevision = error instanceof AgentApiError && error.payload.code === "STALE_REVISION";
          update(job.id, { phase: "failed", bytesPerSecond: null, error: (error as Error).message,
            ...(staleRevision ? { expectedRevision: undefined } : {}) });
          const { expectedRevision: _expectedRevision, ...unbound } = intent;
          onIntent?.(conversation.id, {
            ...(staleRevision ? unbound : intent),
            error: (error as Error).message,
          });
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
  ) => {
    jobs.current.set(intent.commandId, {
      id: intent.commandId, owner, file, phase: "selected", progress: null,
      expectedRevision: intent.expectedRevision,
      ...(intent.uploadId ? { uploadSession: { conversationId: owner, uploadId: intent.uploadId } } : {}),
      controller: new AbortController(), confirmedAt: intent.createdAt,
    });
    return upload(owner, getConversation, onReceipt, onIntent, undefined, intent.commandId);
  };
  const bindSelection = (from: string, to: string) => {
    for (const job of jobs.current.values()) if (job.owner === from && job.confirmedAt === null) update(job.id, { owner: to });
  };
  return { entries, stage, remove, upload, resume, bindSelection };
}
