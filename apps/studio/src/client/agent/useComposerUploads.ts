import { useEffect, useRef, useState } from "react";
import type { Conversation, UploadReceipt } from "../../shared/agent/generated/contracts.js";
import { agentApi, AgentApiError, type UploadProgressMetrics } from "./api.js";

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
}

// 本地 File 只在工作台内存里，只有服务端探测并返回的准确修订才进入可恢复草稿。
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
  const removeFailed = (owner: string) => {
    let changed = false;
    for (const [id, job] of jobs.current.entries()) {
      if (job.owner === owner && job.phase === "failed") {
        job.controller.abort();
        cleanupSession(job);
        jobs.current.delete(id);
        changed = true;
      }
    }
    if (changed) publish();
  };
  const stage = (owner: string, files: File[]) => {
    for (const file of files) {
      const id = agentApi.newCommandId();
      jobs.current.set(id, { id, owner, file, phase: "selected", progress: null, controller: new AbortController() });
    }
    publish();
  };
  const upload = async (owner: string, getConversation: () => Promise<Conversation>, onReceipt: (receipt: UploadReceipt) => void) => {
    const selection = [...jobs.current.values()].filter(job => job.owner === owner);
    if (!selection.length || selection.some(job => job.phase === "queued" || job.phase === "uploading")) return;
    for (const job of selection) {
      update(job.id, { phase: "queued", progress: null, loadedBytes: undefined, totalBytes: job.file.size, bytesPerSecond: null, error: undefined });
    }
    let conversation: Conversation;
    try {
      conversation = await getConversation();
    } catch (error) {
      for (const job of selection) update(job.id, { phase: "failed", error: (error as Error).message });
      return;
    }
    if (owner === "new") {
      for (const job of jobs.current.values()) if (job.owner === owner) update(job.id, { owner: conversation.id });
    }
    for (const [index, job] of selection.entries()) {
      const { signal } = job.controller;
      if (signal.aborted) continue;
      try {
        // 前件回执可能是历史记录，取消也可能发生在提交后。后件首次绑定版本时以服务端当前会话为准。
        // 已尝试的命令保留原版本，直到服务端明确拒绝该版本。
        const expectedRevision = job.expectedRevision ?? (index === 0
          ? conversation.revision
          : (await agentApi.readConversation(conversation.id, signal)).revision);
        signal.throwIfAborted();
        update(job.id, { phase: "uploading", expectedRevision, startedAt: Date.now(), bytesPerSecond: null });
        const receipt = await agentApi.uploadFile(conversation.id, {
          commandId: job.id, expectedRevision, rights: "owned_or_licensed", file: job.file,
        }, signal, (progress, metrics?: UploadProgressMetrics) => update(job.id, {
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
        }));
        if (signal.aborted) {
          update(job.id, { uploadSession: undefined });
          continue;
        }
        onReceipt(receipt);
        jobs.current.delete(job.id);
        publish();
      } catch (error) {
        if (!signal.aborted) update(job.id, { phase: "failed", bytesPerSecond: null, error: (error as Error).message,
          ...(error instanceof AgentApiError && error.payload.code === "STALE_REVISION" ? { expectedRevision: undefined } : {}) });
      }
    }
  };
  return { entries, stage, remove, removeFailed, upload };
}
