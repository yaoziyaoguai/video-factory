import { useState } from "react";
import { Captions, Check, Clock3, Download, Film, Play, Scissors, Sparkles, TriangleAlert, X } from "lucide-react";
import type { ArtifactRevision, RevisionRef, Work } from "../../shared/agent/generated/contracts.js";
import { formatDurationText } from "../../shared/agent/edit-presentation.js";
import { revisionFileName } from "../../shared/agent/download-name.js";
import { blobUrl, useStageRevision } from "./review-content.js";
import { runEnded } from "./workspace-state.js";
import {
  buildNaturalChatAction,
  canManualCutToOriginalGoal,
  type StageComposeAction,
  type WorkStageShot,
  type WorkStageStatusSummary,
} from "./work-workbench-model.js";
import type { ReviewNavigation } from "./WorkStagePanel.js";

function ShotInlinePreview({
  work,
  shot,
  revisions,
  onRevisionLoaded,
  onClose,
  onOpenReview,
  onOpenArtifact,
  onComposeAction,
  currentDraftRef,
}: {
  work: Work;
  shot: WorkStageShot;
  revisions: Record<string, ArtifactRevision>;
  onRevisionLoaded?: ((revision: ArtifactRevision) => void) | undefined;
  onClose: () => void;
  onOpenReview?: ((target: ReviewNavigation) => void) | undefined;
  onOpenArtifact?: ((artifactId: string, revisionId?: string) => void) | undefined;
  onComposeAction?: ((action: StageComposeAction) => void) | undefined;
  currentDraftRef?: RevisionRef | null | undefined;
}) {
  const { revision, error, retry } = useStageRevision(
    shot.media ? null : shot.revisionRef,
    revisions,
    onRevisionLoaded,
    true,
  );
  const media = shot.media ?? (revision?.content.format === "media" && !revision.archivedAt ? revision.content : null);
  const endMs = shot.startMs != null && shot.durationMs != null ? shot.startMs + shot.durationMs : null;
  const originalSrc = media ? blobUrl(media.blobId) : null;
  const previewSrc = media ? blobUrl(media.upload?.previewBlobId ?? media.blobId) : null;
  const posterSrc = media ? (media.upload?.firstFrame?.blobId ? blobUrl(media.upload.firstFrame.blobId) : blobUrl(media.blobId, "poster")) : undefined;
  const durationLabel = shot.durationMs != null ? formatDurationText(shot.durationMs) : null;

  return (
    <div className="agent-shot-inline-preview" role="region" aria-label={`预览 ${shot.label}`}>
      <header className="agent-shot-inline-header">
        <strong>{shot.label}</strong>
        {revision ? <span className="agent-review-version">v{revision.revisionNumber}</span> : null}
        {shot.source ? <span className="agent-source-pill" data-mixed={shot.source.mixed || undefined}>{shot.source.label}</span> : null}
        {durationLabel ? <small>{durationLabel}</small> : null}
        <button type="button" className="agent-shot-inline-close" aria-label="收起分镜预览" onClick={onClose}>
          <X aria-hidden="true" />
        </button>
      </header>
      {previewSrc && media?.mimeType.startsWith("video/") ? (
        <video
          key={previewSrc}
          controls
          playsInline
          preload="none"
          src={previewSrc}
          poster={posterSrc}
          aria-label={`${shot.label} 视频预览`}
          onLoadedMetadata={event => {
            if (shot.startMs != null && Number.isFinite(event.currentTarget.duration)) {
              event.currentTarget.currentTime = Math.min(shot.startMs / 1000, event.currentTarget.duration);
            }
          }}
          onTimeUpdate={event => {
            if (endMs != null && event.currentTarget.currentTime * 1000 >= endMs) {
              event.currentTarget.pause();
            }
          }}
        />
      ) : originalSrc && media?.mimeType.startsWith("image/") ? (
        <img src={originalSrc} alt={`${shot.label} 画面预览`} loading="lazy" />
      ) : error ? (
        <p className="agent-stage-muted" role="status">
          分镜媒体读取失败。<button type="button" className="agent-text-link" onClick={retry}>重试</button>
        </p>
      ) : (
        <p className="agent-stage-muted" role="status">正在读取分镜预览…</p>
      )}
      <div className="agent-shot-inline-actions">
        {originalSrc ? (
          <a className="agent-inline-action-link" href={`${originalSrc}?download=1`} download>
            <Download aria-hidden="true" />下载分镜
          </a>
        ) : null}
        {shot.reviewTarget && onOpenReview ? (
          <button type="button" className="agent-inline-action-btn" onClick={() => onOpenReview(shot.reviewTarget!)}>
            打开审阅项
          </button>
        ) : shot.revisionRef && onOpenArtifact ? (
          <button type="button" className="agent-inline-action-btn" onClick={() => onOpenArtifact(shot.revisionRef!.artifactId, shot.revisionRef!.revisionId)}>
            打开修订
          </button>
        ) : null}
        {onComposeAction ? (
          <button
            type="button"
            className="agent-inline-action-btn"
            onClick={() => onComposeAction(buildNaturalChatAction({ kind: "replace_shot", work, shot, currentDraftRef }))}
          >
            <Sparkles aria-hidden="true" />只换这镜
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function WorkRunProgressStrip({
  work,
  status,
  revisions,
  onRevisionLoaded,
  onOpenRun,
  onOpenReview,
  onOpenArtifact,
  onComposeAction,
  currentDraftRef,
  compact = false,
  hideReadySubtitleAction = false,
}: {
  work: Work;
  status: WorkStageStatusSummary;
  revisions: Record<string, ArtifactRevision>;
  onRevisionLoaded?: ((revision: ArtifactRevision) => void) | undefined;
  onOpenRun?: ((runId: string) => void) | undefined;
  onOpenReview?: ((target: ReviewNavigation) => void) | undefined;
  onOpenArtifact?: ((artifactId: string, revisionId?: string) => void) | undefined;
  onComposeAction?: ((action: StageComposeAction) => void) | undefined;
  currentDraftRef?: RevisionRef | null | undefined;
  compact?: boolean;
  hideReadySubtitleAction?: boolean;
}) {
  const [previewShotId, setPreviewShotId] = useState<string | null>(null);
  const readyUnapprovedSubtitle = status.readySubtitleTarget && !status.readySubtitleTarget.approved
    ? status.readySubtitleTarget
    : null;
  const showStrip = Boolean(
    status.primaryRun
    || status.totalShots > 0
    || status.stepTone === "active"
    || status.isUnknown
    || (readyUnapprovedSubtitle && !hideReadySubtitleAction)
    || (status.sources && !compact),
  );
  if (!showStrip) return null;

  const previewedShot = status.shots.find(shot => shot.id === previewShotId && shot.playable) ?? null;
  const readyShots = status.shots.filter(shot => shot.playable);
  const hasLiveExecution = Boolean(
    status.isUnknown
    || status.stepTone === "active"
    || status.stepTone === "danger"
    || (status.primaryRun && !runEnded(status.primaryRun.state)),
  );
  // 已渲染出成片且当前无进行中/失败制作时，首页总览只展示最新成片直达与下载（不再重复“待审阅确认”状态或原片剪合动作）。
  // 若本轮请求仍在整理回复但本轮渲染成片已可播放，则保留“成片可播放 · 正在整理回复”步骤条并同步给出直达预览与下载。
  const settledFinalOverview = Boolean(
    compact
    && status.hasRenderedFinal
    && !hasLiveExecution
    && !status.requestRenderedVideoTarget
    && status.latestVideoTarget,
  );
  const previewFinalTarget = status.requestRenderedVideoTarget ?? (settledFinalOverview ? status.latestVideoTarget : null);
  const selectedEarlier = previewFinalTarget && status.primaryRun?.state === "succeeded"
    && status.primaryRun.outputRevisions.some(ref => ref.artifactId === previewFinalTarget.artifactId
      && ref.revisionId !== previewFinalTarget.revisionId);
  const previewFinalRev = previewFinalTarget
    ? revisions[`${previewFinalTarget.artifactId}:${previewFinalTarget.revisionId}`]
    : undefined;
  const previewFinalRevMedia = previewFinalRev?.content.format === "media" ? previewFinalRev.content : null;
  const previewFinalMime = previewFinalRevMedia?.mimeType ?? previewFinalTarget?.mimeType ?? null;
  const previewFinalRevNumber = previewFinalRev?.revisionNumber ?? previewFinalTarget?.revisionNumber ?? null;
  const previewFinalDownloadName = previewFinalTarget && previewFinalRevNumber !== null && previewFinalMime
    ? revisionFileName(
        previewFinalRevMedia?.upload?.fileName ?? work.title ?? "Frame",
        { revisionNumber: previewFinalRevNumber, revisionId: previewFinalTarget.revisionId },
        previewFinalMime,
      )
    : undefined;
  // 原片动作只对原片：已有成片、自动剪合在途/已提交、或要求已变更时不展示“按原目标剪合”。
  const canCutToGoal = Boolean(
    onComposeAction
    && !status.hasRenderedFinal
    && canManualCutToOriginalGoal(status.autoEdit, status.autoEditReason)
    && (status.playableShots > 0 || status.discoveredOutputs.length > 0)
    && (status.hasFlowOriginals || status.totalShots > 1),
  );
  const readyRefsForCut = status.discoveredOutputs.length
    ? status.discoveredOutputs.map(output => ({ label: output.label, versionNumber: output.revisionNumber }))
    : readyShots.map(shot => ({
        label: shot.label,
        versionNumber: shot.revisionRef ? revisions[`${shot.revisionRef.artifactId}:${shot.revisionRef.revisionId}`]?.revisionNumber ?? null : null,
      }));

  return (
    <section
      className={`agent-work-live-strip${compact ? " compact" : ""}`}
      data-tone={status.stepTone}
      data-unknown={status.isUnknown || undefined}
      aria-label={`${work.title} 当前制作进度`}
    >
      <div className="agent-work-live-head">
        {!settledFinalOverview ? (
          <span className="agent-work-step-pill" data-tone={status.stepTone} role="status">
            {status.isUnknown || status.stepTone === "danger" ? (
              <TriangleAlert aria-hidden="true" />
            ) : status.stepTone === "ready" ? (
              <Check aria-hidden="true" />
            ) : (
              <Clock3 aria-hidden="true" />
            )}
            <span>{status.stepLabel.startsWith("字幕 v") ? status.stepLabel : `当前步骤：${status.stepLabel}`}</span>
          </span>
        ) : null}
        {!settledFinalOverview && status.totalShots > 0 ? (
          <span className="agent-work-shot-counter" data-unknown={status.isUnknown || undefined}>
            <Film aria-hidden="true" />已可播放 {status.playableShots} / {status.totalShots} 镜
          </span>
        ) : null}
        {status.sources ? (
          <span className="agent-source-pill" data-mixed={status.sources.mixed || undefined}>
            来源：{status.sources.label}
          </span>
        ) : null}
        <div className="agent-work-live-tools">
          {previewFinalTarget && onOpenReview ? (
            <button
              type="button"
              className="agent-inline-action-btn agent-inline-primary"
              onClick={() => onOpenReview({
                workId: previewFinalTarget.workId,
                groupId: previewFinalTarget.groupId,
                itemId: previewFinalTarget.itemId,
                artifactId: previewFinalTarget.artifactId,
                revisionId: previewFinalTarget.revisionId,
              })}
            >
              <Play aria-hidden="true" />{selectedEarlier ? "查看当前成片" : "查看最新成片"}{previewFinalTarget.revisionNumber ? ` v${previewFinalTarget.revisionNumber}` : ""}
            </button>
          ) : null}
          {previewFinalTarget?.blobId ? (
            <a className="agent-inline-action-link" href={`${blobUrl(previewFinalTarget.blobId)}?download=1`} download={previewFinalDownloadName ?? true}>
              <Download aria-hidden="true" />下载成片
            </a>
          ) : null}
          {!previewFinalTarget && readyUnapprovedSubtitle && !hideReadySubtitleAction && onOpenReview ? (
            <button
              type="button"
              className="agent-inline-action-btn agent-inline-primary"
              onClick={() => onOpenReview({
                workId: readyUnapprovedSubtitle.workId,
                groupId: readyUnapprovedSubtitle.groupId,
                itemId: readyUnapprovedSubtitle.itemId,
                artifactId: readyUnapprovedSubtitle.artifactId,
                revisionId: readyUnapprovedSubtitle.revisionId,
                editSubtitle: true,
              })}
            >
              <Captions aria-hidden="true" />校对字幕
            </button>
          ) : null}
          {canCutToGoal ? (
            <button
              type="button"
              className="agent-inline-action-btn"
              onClick={() => onComposeAction?.(buildNaturalChatAction({
                kind: "cut_to_goal",
                workTitle: work.title,
                workId: work.id,
                readyRefs: readyRefsForCut,
                targetRef: currentDraftRef ?? status.discoveredOutputs[0]?.ref ?? null,
              }))}
            >
              <Scissors aria-hidden="true" />按原目标剪合
            </button>
          ) : null}
          {status.primaryRun && onOpenRun ? (
            <button type="button" className="agent-inline-action-btn" onClick={() => onOpenRun(status.primaryRun!.id)}>
              查看制作记录
            </button>
          ) : null}
        </div>
      </div>

      {!settledFinalOverview && status.shots.length > 0 ? (
        <ul className="agent-work-shot-rail" aria-label={`${work.title} 分镜状态`}>
          {status.shots.map(shot => {
            const active = previewedShot?.id === shot.id;
            const durationText = shot.durationMs != null ? formatDurationText(shot.durationMs) : null;
            return (
              <li key={shot.id} className="agent-work-shot-chip" data-state={shot.state} data-active={active || undefined}>
                {shot.playable ? (
                  <button
                    type="button"
                    className="agent-shot-preview-trigger"
                    aria-pressed={active}
                    aria-label={`预览 ${shot.label}${durationText ? `（${durationText}）` : ""}`}
                    onClick={() => setPreviewShotId(current => current === shot.id ? null : shot.id)}
                  >
                    <Play aria-hidden="true" />
                    <strong>{shot.label}</strong>
                    <small>{durationText ? `${shot.stateLabel} · ${durationText}` : shot.stateLabel}</small>
                    {shot.source ? <span className="agent-shot-source-tag">{shot.source.label}</span> : null}
                  </button>
                ) : (
                  <span className="agent-shot-static-chip">
                    <strong>{shot.label}</strong>
                    <small>{shot.stateLabel}</small>
                  </span>
                )}
                {!shot.playable && (shot.state === "failed" || shot.state === "cancelled" || shot.state === "unexecuted") && onComposeAction ? (
                  <button
                    type="button"
                    className="agent-shot-fix-trigger"
                    aria-label={`补做 ${shot.label}`}
                    onClick={() => onComposeAction(buildNaturalChatAction({ kind: "fill_shot", work, shot, currentDraftRef }))}
                  >
                    补这镜
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {previewedShot ? (
        <ShotInlinePreview
          key={previewedShot.id}
          work={work}
          shot={previewedShot}
          revisions={revisions}
          onRevisionLoaded={onRevisionLoaded}
          onClose={() => setPreviewShotId(null)}
          onOpenReview={onOpenReview}
          onOpenArtifact={onOpenArtifact}
          onComposeAction={onComposeAction}
          currentDraftRef={currentDraftRef}
        />
      ) : null}
    </section>
  );
}
