import { useEffect, useState } from "react";
import { AudioLines, FileImage, Film, Paperclip, X } from "lucide-react";
import type { UploadAttachment } from "../../shared/agent/generated/contracts.js";
import type { PendingUpload } from "./useComposerUploads.js";
import type { PendingUploadIntent } from "./workspace-state.js";
import type { UploadRecoveryStatus } from "./upload-recovery.js";
import { blobUrl } from "./review-content.js";
import { mediaDuration } from "./RevisionCover.js";
import { formatBytes } from "./format-bytes.js";
import "./upload-chips.css";

const SLOW_UPLOAD_BYTES_THRESHOLD = 2 * 1024 * 1024;
const SLOW_UPLOAD_ELAPSED_MS = 8_000;
const SLOW_UPLOAD_SPEED_BPS = 150 * 1024;

function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${Math.max(1, Math.round(bytesPerSecond))} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${Math.round(bytesPerSecond / 1024)} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  // 先对总秒数取整一次再拆分进位，避免余秒单独四舍五入出现“约 5 分 60 秒”等异常显示。
  const totalSeconds = Math.max(1, Math.round(seconds));
  if (totalSeconds < 60) return `约 ${totalSeconds} 秒`;
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const remain = totalSeconds % 60;
    return remain > 0 ? `约 ${minutes} 分 ${remain} 秒` : `约 ${minutes} 分`;
  }
  return `约 ${(totalSeconds / 3600).toFixed(1)} 小时`;
}

function FileIcon({ type }: { type: string }) {
  const Icon = type.startsWith("audio/") ? AudioLines : type.startsWith("video/") ? Film : type.startsWith("image/") ? FileImage : Paperclip;
  return <Icon aria-hidden="true" />;
}

function ChipBody({ thumbnail, type, name, detail, announce = false }: { announce?: boolean; thumbnail: string | null; type: string; name: string; detail: string }) {
  return <><span className="agent-upload-thumb">{thumbnail ? <img src={thumbnail} loading="lazy" alt="" /> : <FileIcon type={type} />}</span>
    <span className="agent-upload-caption"><strong>{name}</strong><small role={announce ? "status" : undefined}>{detail}</small></span></>;
}

function RemoveUpload({ name, onRemove, cancel = false }: { name: string; onRemove: () => void; cancel?: boolean }) {
  const label = `${cancel ? "取消上传" : "移除"} ${name}`;
  return <button type="button" className="agent-upload-remove" aria-label={label} title={label} onClick={onRemove}><X /></button>;
}

function confirmedBytesLabel(job: PendingUpload): string | null {
  const total = job.totalBytes ?? job.file.size;
  if (total <= 0 || typeof job.confirmedBytes !== "number") return null;
  return `已确认 ${formatBytes(job.confirmedBytes)} / ${formatBytes(total)}`;
}

function uploadingDetail(job: PendingUpload): string {
  if (job.stage === "stored") return "已入库";
  if (job.stage === "verifying" || job.progress === 1) return "已传输，正在检查素材";
  if (job.stage === "preparing") return "准备上传 · 正在建立会话";
  const total = job.totalBytes ?? job.file.size;
  const confirmed = confirmedBytesLabel(job);
  if (job.stage === "reconciling") {
    return ["核对已存分片中", confirmed].filter(Boolean).join(" · ");
  }
  if (job.stage === "retrying") {
    const label = job.retryingChunk && job.totalChunks
      ? `正在重试第 ${job.retryingChunk}/${job.totalChunks} 片`
      : "正在重试分片";
    return [label, confirmed].filter(Boolean).join(" · ");
  }
  if (job.stage === "awaiting_receipt") {
    return ["已发待确认", confirmed].filter(Boolean).join(" · ");
  }
  if (job.progress === null) return "正在上传";
  if (typeof job.confirmedBytes === "number") {
    const pct = total > 0 ? Math.floor((job.confirmedBytes / total) * 100) : 0;
    const parts = [`正在发送 ${pct}%`];
    if (confirmed) parts.push(confirmed);
    if (typeof job.inFlightBytes === "number" && job.inFlightBytes > 0) {
      parts.push(`在途暂估 ${formatBytes(job.inFlightBytes)}`);
    }
    if (typeof job.bytesPerSecond === "number" && job.bytesPerSecond > 0) {
      parts.push(formatSpeed(job.bytesPerSecond));
      const remaining = Math.max(0, total - job.confirmedBytes - (job.inFlightBytes ?? 0));
      if (remaining > 0) {
        const eta = formatEta(remaining / job.bytesPerSecond);
        if (eta) parts.push(eta);
      }
    }
    return parts.join(" · ");
  }
  const parts = [`正在上传 ${Math.floor(job.progress * 100)}%`];
  if (total > 0 && typeof job.loadedBytes === "number") {
    parts.push(`${formatBytes(job.loadedBytes)} / ${formatBytes(total)}`);
  }
  if (typeof job.bytesPerSecond === "number" && job.bytesPerSecond > 0) {
    parts.push(formatSpeed(job.bytesPerSecond));
    if (total > 0 && typeof job.loadedBytes === "number" && total > job.loadedBytes) {
      const eta = formatEta((total - job.loadedBytes) / job.bytesPerSecond);
      if (eta) parts.push(eta);
    }
  }
  return parts.join(" · ");
}

function preparingDetail(job: PendingUpload): string {
  const total = job.totalBytes ?? job.file.size;
  if (typeof job.loadedBytes === "number" && total > 0 && job.loadedBytes > 0) {
    const pct = Math.min(99, Math.floor((job.loadedBytes / total) * 100));
    return `准备上传 · 正在校验文件 ${pct}% · ${formatBytes(job.loadedBytes)} / ${formatBytes(total)}`;
  }
  return "准备上传 · 正在校验文件";
}

function PendingChip({ job, onRemove }: { job: PendingUpload; onRemove: () => void }) {
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  useEffect(() => {
    if (!job.file.type.startsWith("image/")) return;
    const url = URL.createObjectURL(job.file);
    setThumbnail(url);
    return () => URL.revokeObjectURL(url);
  }, [job.file]);
  const sending = job.phase === "uploading" || job.phase === "queued";
  const detail = job.phase === "failed"
    ? job.error!
    : job.phase === "selected"
      ? formatBytes(job.file.size)
      : job.phase === "queued"
        ? (job.stage === "preparing" ? preparingDetail(job) : "等待上传")
        : uploadingDetail(job);
  const announce = job.phase === "failed" || job.progress === 1 || job.stage === "reconciling" || job.stage === "retrying" || job.stage === "verifying";
  const showProgressBar = (job.phase === "uploading" && job.progress !== 1 && job.stage !== "verifying")
    || (job.phase === "queued" && job.stage === "preparing" && typeof job.progress === "number");
  const showSlowHint = job.phase === "uploading"
    && job.progress !== 1
    && job.stage !== "verifying"
    && job.file.size >= SLOW_UPLOAD_BYTES_THRESHOLD
    && typeof job.startedAt === "number"
    && Date.now() - job.startedAt >= SLOW_UPLOAD_ELAPSED_MS
    && typeof job.bytesPerSecond === "number"
    && job.bytesPerSecond > 0
    && job.bytesPerSecond < SLOW_UPLOAD_SPEED_BPS;
  return <li data-upload-state={job.phase} data-upload-stage={job.stage}><div className="agent-upload-chip">
    <ChipBody name={job.file.name} type={job.file.type} thumbnail={thumbnail} detail={detail} announce={announce} />
    <RemoveUpload name={job.file.name} cancel={sending} onRemove={onRemove} /></div>
    {showProgressBar ? <progress value={job.progress ?? undefined} max={1} aria-label={`${job.file.name} 上传进度`} /> : null}
    {showSlowHint ? <p className="agent-upload-slow-hint" role="status">上传速度偏慢，如开启了系统代理，建议将当前域名加入直连规则。</p> : null}
  </li>;
}

function recoveringDetail(
  intent: PendingUploadIntent,
  status?: UploadRecoveryStatus,
  verifying?: { loadedBytes: number; totalBytes: number } | null,
): string {
  if (verifying && verifying.totalBytes > 0) {
    const pct = Math.min(99, Math.floor((verifying.loadedBytes / verifying.totalBytes) * 100));
    return `正在校验原文件 ${pct}% · ${formatBytes(verifying.loadedBytes)} / ${formatBytes(verifying.totalBytes)}`;
  }
  if (intent.error) return `${formatBytes(intent.sizeBytes)} · ${intent.error}`;
  if (intent.digest === undefined) return `${formatBytes(intent.sizeBytes)} · 尚未完成校验，需重新选择`;
  const confirmedBytes = status && status.kind !== "done" && status.confirmedBytes !== undefined
    ? status.confirmedBytes
    : intent.confirmedBytes;
  const confirmedChunks = status && status.kind !== "done" && status.confirmedChunks !== undefined
    ? status.confirmedChunks
    : intent.confirmedChunks;
  const totalChunks = status && status.kind !== "done" && status.totalChunks !== undefined
    ? status.totalChunks
    : intent.totalChunks;
  if (status?.kind === "incomplete" || intent.uploadStage === "uploading") {
    const confirmedPart = typeof confirmedBytes === "number"
      ? `已确认 ${formatBytes(confirmedBytes)} / ${formatBytes(intent.sizeBytes)}${confirmedChunks !== undefined && totalChunks !== undefined ? `（${confirmedChunks}/${totalChunks} 片）` : ""}`
      : formatBytes(intent.sizeBytes);
    return `${confirmedPart} · 仍有未传分片，选择原文件继续`;
  }
  if (status?.kind === "stopped" && status.reason === "exhausted") {
    const prefix = typeof confirmedBytes === "number" && confirmedBytes >= intent.sizeBytes
      ? `已确认 ${formatBytes(intent.sizeBytes)} / ${formatBytes(intent.sizeBytes)}`
      : formatBytes(intent.sizeBytes);
    return `${prefix} · 尚未查到上次上传回执，选择原文件继续或移除`;
  }
  if (typeof confirmedBytes === "number" && confirmedBytes >= intent.sizeBytes) {
    return `已确认 ${formatBytes(intent.sizeBytes)} / ${formatBytes(intent.sizeBytes)} · 上次上传结果待核对`;
  }
  return `${formatBytes(intent.sizeBytes)} · 上次上传结果待核对`;
}

function RecoveringChip({ intent, status, verifying, selected, onResume, onRemove, onConfirmReselection }: {
  intent: PendingUploadIntent;
  status?: UploadRecoveryStatus | undefined;
  verifying?: { loadedBytes: number; totalBytes: number } | null;
  selected: File | null; onResume: () => void; onRemove: () => void; onConfirmReselection: () => void;
}) {
  const detail = recoveringDetail(intent, status, verifying);
  return <li data-upload-state="recovering" data-recovery-kind={status?.kind}><div className="agent-upload-chip">
    <ChipBody name={intent.fileName} type={intent.mimeType} thumbnail={null} detail={detail} announce={Boolean(intent.error || status?.kind === "stopped")} />
    <button type="button" className="agent-upload-secondary agent-upload-resume" disabled={Boolean(verifying)} onClick={onResume}>{verifying ? "校验中…" : intent.digest === undefined ? "重新选择文件" : "选择原文件继续"}</button>
    <RemoveUpload name={intent.fileName} onRemove={onRemove} /></div>
    {verifying && verifying.totalBytes > 0 ? <progress value={Math.min(0.999, verifying.loadedBytes / verifying.totalBytes)} max={1} aria-label={`${intent.fileName} 校验进度`} /> : null}
    {selected ? <div className="agent-upload-actions">
      <span>将使用：{selected.name} · {formatBytes(selected.size)}</span>
      <button type="button" className="agent-upload-consent" onClick={onConfirmReselection}>确认使用这个文件</button>
    </div> : null}
  </li>;
}

export function UploadChips({ attachments = [], pending = [], recovering = [], recoveryStatuses, verifyingRecovery, reselection, onOpen, onRemove, onCancel, onClearFailed, onConfirm, onResumeRecovering, onRemoveRecovering, onConfirmReselection }: {
  attachments?: UploadAttachment[] | undefined; pending?: PendingUpload[]; recovering?: PendingUploadIntent[];
  recoveryStatuses?: Record<string, UploadRecoveryStatus> | undefined;
  verifyingRecovery?: { commandId: string; loadedBytes: number; totalBytes: number } | null;
  reselection?: { commandId: string; file: File } | null;
  onOpen?: (id: string, revision: string) => void;
  onRemove?: (attachment: UploadAttachment) => void; onCancel?: (id: string) => void; onClearFailed?: () => void; onConfirm?: () => void;
  onResumeRecovering?: (intent: PendingUploadIntent) => void; onRemoveRecovering?: (intent: PendingUploadIntent) => void; onConfirmReselection?: () => void;
}) {
  const [preview, setPreview] = useState<UploadAttachment>();
  const displayName = (file: UploadAttachment) => {
    const name = file.facts.fileName;
    const index = attachments.findIndex(a => a.source.revisionId === file.source.revisionId);
    return index >= 0 && attachments.some((a, i) => i !== index && a.facts.fileName === name)
      ? `来源 ${index + 1} · ${name}` : name;
  };
  const busy = pending.some(job => job.phase === "uploading" || job.phase === "queued");
  const total = attachments.length + pending.length + recovering.length;
  const allFailed = pending.length > 0 && pending.every(job => job.phase === "failed");
  return <div className="agent-uploads">
    {preview && <dialog className="agent-attachment-preview" ref={dialog => { if (dialog && !dialog.open) dialog.showModal(); }}
      aria-label={displayName(preview)} onClose={() => setPreview(undefined)}>
      <header>{displayName(preview)}<button type="button" onClick={e => e.currentTarget.closest("dialog")!.close()}>关闭预览</button></header>
      {preview.mimeType.startsWith("video/") ? <video controls playsInline preload="none" src={blobUrl(preview.facts.previewBlobId ?? preview.blobId)} /> :
        preview.mimeType.startsWith("audio/") ? <audio controls preload="none" src={blobUrl(preview.blobId)} /> :
        <img alt={preview.facts.fileName} src={blobUrl(preview.blobId)} />}
    </dialog>}
    {busy && total > 1 ? <small role="status">附件已入库 {attachments.length}/{total}</small> : null}
    <ul aria-label={onConfirm ? "待发送附件" : "消息附件"}>{attachments.map(attachment => {
      const { source, facts, mimeType, blobId, durationMs } = attachment;
      const thumb = facts.firstFrame ? blobUrl(facts.firstFrame.blobId) : mimeType.startsWith("image/") ? blobUrl(blobId) : null;
      const detail = [facts.width && facts.height ? `${facts.width}×${facts.height}` : null,
        durationMs === null ? null : durationMs < 60000 ? `${durationMs / 1000} 秒` : mediaDuration(durationMs), formatBytes(facts.sizeBytes), onConfirm ? "已入库" : null].filter(Boolean).join(" · ");
      const name = displayName(attachment);
      const body = <ChipBody type={mimeType} thumbnail={thumb} name={name} detail={detail} />;
      return <li key={source.revisionId} data-upload-state="ready"><div className="agent-upload-chip">
        {onOpen || onConfirm ? <button className="agent-upload-open" type="button" aria-label={`查看附件 ${name}`}
          onClick={() => onOpen ? onOpen(source.artifactId, source.revisionId) : setPreview(attachment)}>{body}</button> : body}
        {onRemove ? <RemoveUpload name={name} onRemove={() => onRemove(attachment)} /> : null}
      </div></li>;
    })}{pending.map(job => <PendingChip key={job.id} job={job} onRemove={() => onCancel!(job.id)} />)}
    {recovering.map(intent => <RecoveringChip key={intent.commandId} intent={intent}
      status={recoveryStatuses?.[intent.commandId]}
      verifying={verifyingRecovery?.commandId === intent.commandId ? verifyingRecovery : null}
      selected={reselection?.commandId === intent.commandId ? reselection.file : null}
      onConfirmReselection={() => onConfirmReselection!()}
      onResume={() => onResumeRecovering!(intent)} onRemove={() => onRemoveRecovering!(intent)} />)}</ul>
    {onConfirm && pending.length && !busy ? <div className="agent-upload-actions">
      <button type="button" className="agent-upload-consent" onClick={onConfirm}>
        {allFailed
          ? `重试上传 ${pending.length} 个失败文件`
          : `确认拥有或获准使用，上传${pending.length > 1 ? ` ${pending.length} 个文件` : ""}`}
      </button>
      {allFailed && onClearFailed ? <button type="button" className="agent-upload-secondary" onClick={onClearFailed}>
        移除失败文件
      </button> : null}
    </div> : null}
  </div>;
}
