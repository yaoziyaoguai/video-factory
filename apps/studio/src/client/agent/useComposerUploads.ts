import { useEffect, useRef, useState } from "react";
import type { Conversation, UploadReceipt } from "../../shared/agent/generated/contracts.js";
import { agentApi, AgentApiError, type UploadProgressMetrics } from "./api.js";
import type { PendingUploadIntent } from "./workspace-state.js";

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

type OnIntent = (draftId: string, intent: PendingUploadIntent, beforeTransfer?: boolean) => void;
type OnReceipt = (receipt: UploadReceipt, intent: PendingUploadIntent, conversationId: string) => void;

// 本地 File 只在工作台内存里；上传命令与文件摘要在传输前先写入草稿，
// 刷新后凭原命令向服务端核对回执，已入库就零正文恢复，未入库保留待核对状态。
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
  const upload = async (
    owner: string,
    getConversation: () => Promise<Conversation>,
    onReceipt: OnReceipt,
    onIntent?: OnIntent,
    onlyCommandId?: string,
  ) => {
    const selection = [...jobs.current.values()].filter(job => job.owner === owner && (onlyCommandId === undefined || job.id === onlyCommandId));
    if (!selection.length || selection.some(job => job.phase === "queued" || job.phase === "uploading")) return;
    for (const job of selection) {
      update(job.id, { phase: "queued", progress: null, loadedBytes: undefined, totalBytes: job.file.size, bytesPerSecond: null, error: undefined });
    }
    // 传输前先把命令身份与摘要写入草稿：此后任意刷新都能凭原命令找回服务端回执。
    const intents = new Map<string, PendingUploadIntent>();
    for (const job of selection) {
      if (job.controller.signal.aborted) continue;
      try {
        const digest = await agentApi.hashFile(job.file, job.controller.signal);
        job.controller.signal.throwIfAborted();
        const intent: PendingUploadIntent = {
          commandId: job.id,
          fileName: job.file.name,
          mimeType: job.file.type || "application/octet-stream",
          sizeBytes: job.file.size,
          digest,
          rights: "owned_or_licensed",
          ...(job.expectedRevision !== undefined ? { expectedRevision: job.expectedRevision } : {}),
          ...(job.uploadSession ? { uploadId: job.uploadSession.uploadId } : {}),
          createdAt: Date.now(),
        };
        intents.set(job.id, intent);
        onIntent?.(job.owner, intent);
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
        let bound: PendingUploadIntent = { ...intent, expectedRevision };
        intent = bound;
        onIntent?.(conversation.id, bound, true);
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
      controller: new AbortController(),
    });
    return upload(owner, getConversation, onReceipt, onIntent, intent.commandId);
  };
  return { entries, stage, remove, removeFailed, upload, resume };
}
