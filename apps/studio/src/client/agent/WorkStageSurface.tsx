import "./review-workspace.css";
import { lazy, Suspense, useEffect, useRef, type ReactNode } from "react";
import { Film, MessageSquare, Pencil } from "lucide-react";
import { motion } from "motion/react";
import type {
  ArtifactHead, ArtifactRevision, Bootstrap, EditJob, MaterialBatch, MaterialBatchIndexItem,
  Proposal, RebindProposal, Message, RequestProgress, ReviewGroup, Run, Work,
} from "../../shared/agent/generated/contracts.js";
import type { FinishedVideoResolution } from "../../shared/agent/edit-presentation.js";
import type { FramePage } from "./frame-pages.js";
import type { ReviewBuffers } from "./review-edits.js";
import type { FeedbackDrafts } from "./useFeedbackDrafts.js";
import type { EditSession } from "./useEditSession.js";
import type { FinishedVideoFeedback } from "./EditSuggestions.js";
import { ArtifactIcon, FrameEmptyPreview, StageSkeleton, stageOwnedLabel } from "./FramePresentation.js";
import { MediaPreview, ProposalCard, RevisionBody, RunCard, type MediaPlaybackState } from "./ProductionCards.js";
import { matchProposalFocusTarget, type ProposalFocusTarget, type ProposalUiDraftStore } from "./proposal-state.js";
export type { ProposalFocusTarget };
import { WorkCenter } from "./WorkCenter.js";
import {
  MaterialBatchCard, StandaloneScriptApproval, WorkStagePanel,
  type AdoptPreview, type ConfirmReviewOptions, type ContinueReconciliationState, type ContinueReviewTarget, type ReviewAction, type ReviewEntry, type ReviewNavigation, type StageChatTarget, type StoredContinueCommand,
} from "./WorkStagePanel.js";
import {
  buildNaturalChatAction,
  canManualCutToOriginalGoal,
  describeAutoEditHint,
  describeDeliveryFacts,
  getProposalAutoEdit,
  getProposalAutoEditReason,
  type PlaybackAnchor,
  type ProposalWithAutoEdit,
  type StageComposeAction,
} from "./work-workbench-model.js";

const EditReviewStage = lazy(() => import("./EditSuggestions.js").then(module => ({ default: module.EditReviewStage })));

function formatLocalHourMinute(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function formatRunHistoryChipLabel(
  run: Run,
  revisionCache: Readonly<Record<string, ArtifactRevision>>,
  allRuns: readonly Run[],
  hasMoreRuns = false,
): string {
  const primaryOut = run.outputRevisions[0];
  let versionNumber: number | null = null;
  if (primaryOut) {
    const cached = revisionCache[`${primaryOut.artifactId}:${primaryOut.revisionId}`];
    if (cached && Number.isFinite(cached.revisionNumber) && cached.revisionNumber > 0) {
      versionNumber = cached.revisionNumber;
    } else if (!hasMoreRuns) {
      const siblingRuns = allRuns
        .filter(item => item.outputRevisions.some(out => out.artifactId === primaryOut.artifactId))
        .sort((a, b) =>
          (a.createdAt || a.updatedAt).localeCompare(b.createdAt || b.updatedAt)
          || a.id.localeCompare(b.id));
      const idx = siblingRuns.findIndex(item => item.id === run.id);
      if (idx >= 0) versionNumber = idx + 1;
    }
  }
  const timeLabel = formatLocalHourMinute(run.updatedAt || run.createdAt);
  const parts: string[] = [];
  if (versionNumber !== null) parts.push(`v${versionNumber}`);
  if (timeLabel) parts.push(timeLabel);
  parts.push(run.title);
  return parts.join(" · ");
}

export interface WorkStageSurfaceProps {
  page: FramePage;
  conversationId: string | null;
  conversationLoading?: boolean | undefined;
  storageOwner?: string | undefined;
  workMode: boolean;
  focusPreview: boolean;
  focusButton: ReactNode;
  compactWork: boolean;
  chatHidden: boolean;
  chatUnread: boolean;
  compactProgress: ReactNode;
  emptyStage?: ReactNode;
  works: Work[];
  artifacts: ArtifactHead[];
  runs: Run[];
  proposals: Proposal[];
  materialBatches: MaterialBatchIndexItem[];
  artifactCursor: string | null;
  proposalCursor: string | null;
  runCursor: string | null;
  workCursor: string | null;
  notices?: readonly Message[];
  activeRequestId: string | null;
  activeWorkId?: string | null | undefined;
  requestProgress?: RequestProgress | null | undefined;
  activeWork: Work | undefined;
  selectedRun: Run | undefined;
  inspectedRun: string | null;
  openArtifactHead: ArtifactHead | null;
  openRevision: ArtifactRevision | null;
  originalLabels: ReadonlyMap<string, string>;
  selection: { artifactId: string; revisionId: string } | null;
  standaloneScript: boolean;
  viewingOldRevision: boolean;
  previewReadOnly: boolean;
  unresolvedVideo: boolean;
  lockedArtifacts: Set<string>;
  openBatchId: string | null;
  selectedWorkId: string | null;
  lastSelectedWorkId: string | null;
  reviewNavigation: ReviewNavigation | null;
  reviewBuffers: ReviewBuffers;
  revisionCache: Record<string, ArtifactRevision>;
  referenceErrors: Record<string, string>;
  unreadArtifactIds: readonly string[] | undefined;
  proposalsOpen: boolean;
  proposalsActive?: boolean | undefined;
  proposalTarget?: ProposalFocusTarget | null | undefined;
  proposalDrafts?: ProposalUiDraftStore | undefined;
  onProposalsOpenChange: (open: boolean) => void;
  onOpenProposalTarget?: ((target: { workId: string | null; proposalId: string }) => void) | undefined;
  budgetRemaining: number | null | undefined;
  mediaPoolModels: Bootstrap["models"];
  accepting: string[];
  rebindingIds: string[];
  canSend: boolean;
  isSimulated: boolean;
  materialAdoptDisabled: boolean;
  reviewBusyKeys: string[];
  reviewRequests: Record<string, "queued" | "running">;
  workRequests?: Readonly<Record<string, "queued" | "running">> | undefined;
  feedback: FeedbackDrafts;
  feedbackOpen: boolean;
  onToggleFeedbackOpen: () => void;
  feedbackDraft: string;
  feedbackSaved: string;
  savingFeedback: boolean;
  onUpdateFeedback: (text: string) => void;
  onSaveFeedback: () => void;
  onOpenRun: (runId: string) => void;
  onCloseRun: () => void;
  onRetryRunRead: () => void;
  onRetryRevisionRead?: () => void;
  onCancelRun: (run: Run) => void;
  onOpenArtifact: (artifactId: string, revisionId?: string) => void;
  onLoadMoreOutputs: (kind: "artifacts" | "proposals" | "runs") => void;
  onLoadMoreWorks: () => void;
  onBackToWork: () => void;
  onDiscussArtifact: () => void;
  onApproveStandalone: (artifact: ArtifactHead, revision: ArtifactRevision) => void;
  onPrepareSimulatedProposal: (artifact: ArtifactHead, revisionId: string) => void;
  onCloseBatch: () => void;
  onAdoptMaterial: (batch: MaterialBatch, candidate: MaterialBatch["results"][number], index: number) => Promise<boolean>;
  onShowChat: () => void;
  onSelectWork: (id: string | null) => void;
  onOpenReview: (target: ReviewNavigation) => void;
  onCacheRevision: (revision: ArtifactRevision) => void;
  onBindStageTarget: (target: StageChatTarget) => void;
  onConfirmReview: (
    work: Work,
    group: ReviewGroup,
    action: ReviewAction,
    entries: readonly ReviewEntry[],
    label: string,
    options?: ConfirmReviewOptions,
  ) => Promise<boolean>;
  onContinueReview: (
    work: Work,
    group: ReviewGroup,
    target: ContinueReviewTarget,
    label: string,
    options?: { supersedesCommandId?: string | undefined },
  ) => Promise<boolean>;
  continueReconciliations?: Readonly<Record<string, ContinueReconciliationState>> | undefined;
  continueStorageVersion?: number | undefined;
  onReconcilePendingContinue?: ((workId: string, groupId: string, stored: StoredContinueCommand, force?: boolean) => void) | undefined;
  onViewContinueProgress?: ((messageId: string, requestId: string) => void) | undefined;
  onAdoptPreview: AdoptPreview;
  onEnsureRun: (runId: string) => void;
  onRetryReferences: () => void;
  onAcceptProposal: (proposal: Proposal) => void;
  onRebindProposal: (proposal: Proposal, changes: RebindProposal["changes"]) => Promise<Proposal>;
  onClearRebindError?: ((proposalId: string) => void) | undefined;
  onReconcileRebind?: ((proposal: Proposal) => Promise<boolean>) | undefined;
  onReplyProposal: (proposal: Proposal) => void;
  onOpenModelsSettings: (() => void) | undefined;
  editSession?: EditSession | undefined;
  activeEditJob?: EditJob | null | undefined;
  finishedVideoFeedback?: FinishedVideoFeedback | null | undefined;
  narrow?: boolean | undefined;
  onCloseEdit?: (() => void) | undefined;
  onOpenEditJob?: ((jobId: string, options?: { workId?: string; focusConfirm?: boolean }) => void) | undefined;
  onPlayEditFinished?: ((job: EditJob) => void) | undefined;
  onSelectFinishedCandidate?: ((candidate: Extract<FinishedVideoResolution, { kind: "ambiguous" }>["candidates"][number]) => void) | undefined;
  onContinueEditModify?: ((job: EditJob) => void) | undefined;
  onOpenFinishedRecut?: ((job: EditJob) => void) | undefined;
  autoExpandRemixRevisionId?: string | null | undefined;
  onComposeAction?: ((action: StageComposeAction) => void) | undefined;
  onPlaybackAnchorChange?: ((anchor: PlaybackAnchor | null) => void) | undefined;
}

export function WorkStageSurface({
  page, conversationId, conversationLoading = false, storageOwner, workMode, focusPreview, focusButton, compactWork, chatHidden, chatUnread, compactProgress, emptyStage,
  works, artifacts, runs, proposals, materialBatches, artifactCursor, proposalCursor, runCursor, workCursor,
  notices, activeRequestId, activeWorkId = null, requestProgress = null, activeWork, selectedRun, inspectedRun, openArtifactHead, openRevision, originalLabels, selection, standaloneScript,
  viewingOldRevision, previewReadOnly, unresolvedVideo, lockedArtifacts, openBatchId, selectedWorkId, lastSelectedWorkId,
  reviewNavigation, reviewBuffers, revisionCache, referenceErrors, unreadArtifactIds, proposalsOpen, proposalsActive = true, proposalTarget = null, proposalDrafts, onProposalsOpenChange, onOpenProposalTarget,
  budgetRemaining, mediaPoolModels, accepting, rebindingIds, canSend, isSimulated, materialAdoptDisabled, reviewBusyKeys,
  reviewRequests, workRequests = {}, feedback, feedbackOpen, onToggleFeedbackOpen, feedbackDraft, feedbackSaved, savingFeedback,
  onUpdateFeedback, onSaveFeedback, onOpenRun, onCloseRun, onRetryRunRead, onRetryRevisionRead, onCancelRun, onOpenArtifact,
  onLoadMoreOutputs, onLoadMoreWorks, onBackToWork, onDiscussArtifact, onApproveStandalone, onPrepareSimulatedProposal,
  onCloseBatch, onAdoptMaterial, onShowChat, onSelectWork, onOpenReview, onCacheRevision, onBindStageTarget,
  onConfirmReview, onContinueReview, continueReconciliations, continueStorageVersion, onReconcilePendingContinue, onViewContinueProgress, onAdoptPreview, onEnsureRun, onRetryReferences, onAcceptProposal,
  onRebindProposal, onClearRebindError, onReconcileRebind, onReplyProposal, onOpenModelsSettings,
  editSession, activeEditJob = null, finishedVideoFeedback = null, narrow = false, onCloseEdit, onOpenEditJob,
  onPlayEditFinished, onSelectFinishedCandidate, onContinueEditModify, onOpenFinishedRecut, autoExpandRemixRevisionId = null,
  onComposeAction, onPlaybackAnchorChange,
}: WorkStageSurfaceProps) {
  const original = openArtifactHead && openRevision
    ? originalLabels.get(`${openRevision.artifactId}:${openRevision.revisionId}`) : undefined;
  const openWork = openArtifactHead?.workId ? works.find(item => item.id === openArtifactHead.workId) ?? null : null;
  const openRun = openRevision
    ? runs.find(run => run.id === (openRevision.runId ?? openRevision.creationBinding?.runId)) ?? null
    : null;
  const openProposalId = openRun?.origin.kind === "proposal" ? openRun.origin.proposalId : null;
  const openProposal = openProposalId
    ? (proposals.find(item => item.id === openProposalId) as ProposalWithAutoEdit | undefined) ?? null
    : null;
  const openAutoEdit = getProposalAutoEdit(openProposal);
  const openAutoEditReason = getProposalAutoEditReason(openProposal);
  const openDeliveryFacts = openRevision
    ? describeDeliveryFacts(openRevision, { run: openRun, proposal: openProposal, revisions: revisionCache })
    : null;
  const openArtifactLocked = Boolean(openArtifactHead && lockedArtifacts.has(openArtifactHead.id));
  const canCarryStandaloneFeedback = Boolean(openArtifactHead && !previewReadOnly && !openArtifactLocked && feedbackDraft.trim());
  const standalonePausedRef = useRef(false);
  const proposalItemRefs = useRef(new Map<string, HTMLDivElement>());
  const showProposalCards = proposalsOpen && proposalsActive;
  const matchedProposalTargetId = showProposalCards ? matchProposalFocusTarget(proposals, proposalTarget) : null;
  useEffect(() => {
    if (!matchedProposalTargetId || !proposalTarget) return;
    const frame = requestAnimationFrame(() => {
      const node = proposalItemRefs.current.get(matchedProposalTargetId);
      if (!node || !node.isConnected) return;
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      node.scrollIntoView?.({ behavior: reduceMotion ? "auto" : "smooth", block: "start", inline: "nearest" });
      node.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [matchedProposalTargetId, proposalTarget]);
  const onPlaybackAnchorChangeRef = useRef(onPlaybackAnchorChange);
  onPlaybackAnchorChangeRef.current = onPlaybackAnchorChange;
  const standaloneKey = openArtifactHead && openRevision ? `${openArtifactHead.id}:${openRevision.revisionId}` : "";
  const prevStandaloneKeyRef = useRef("");
  useEffect(() => {
    if (prevStandaloneKeyRef.current && prevStandaloneKeyRef.current !== standaloneKey) {
      standalonePausedRef.current = false;
      onPlaybackAnchorChangeRef.current?.(null);
    }
    prevStandaloneKeyRef.current = standaloneKey;
  }, [standaloneKey]);
  const reportStandalonePlayback = (state: MediaPlaybackState) => {
    if (!onPlaybackAnchorChange || !openArtifactHead || !openRevision) return;
    const nextExplicitPaused = state.event === "pause"
      ? true
      : state.event === "play"
        ? false
        : state.event === "seeked" && state.paused
          ? true
          : standalonePausedRef.current;
    standalonePausedRef.current = nextExplicitPaused;
    if (state.event !== "pause" && state.event !== "play" && !(state.event === "seeked" && state.paused) && !nextExplicitPaused) {
      return;
    }
    const media = openRevision.content.format === "media" ? openRevision.content : null;
    const editableStandalone = !viewingOldRevision && !(unresolvedVideo && !original);
    onPlaybackAnchorChange({
      workId: openArtifactHead.workId,
      workTitle: openWork?.title ?? null,
      artifactId: openArtifactHead.id,
      revisionId: openRevision.revisionId,
      revisionNumber: openRevision.revisionNumber,
      label: original ?? openArtifactHead.title,
      role: "artifact",
      runId: openRevision.runId ?? openRevision.creationBinding?.runId ?? null,
      mediaDurationMs: media?.durationMs ?? null,
      mediaKind: media?.mimeType.startsWith("video/") ? "video" : media?.mimeType.startsWith("audio/") ? "audio" : null,
      currentTimeSec: state.currentTime,
      durationSec: state.duration,
      paused: state.paused,
      explicitlyPaused: nextExplicitPaused && state.paused,
      isCurrentDraft: editableStandalone,
      updatedAt: Date.now(),
    });
  };
  return <>
    {!workMode ? <div className="agent-workspace-status"><Film /><strong>{activeEditJob ? "剪辑建议审片" : focusPreview ? "聚焦审片" : "作品中心"}</strong>{runs.length ? <button type="button" onClick={() => onOpenRun(runs[0]!.id)}>制作记录 · {runs.length}</button> : null}{!compactWork ? focusButton : null}</div> : null}
    {!workMode && !activeEditJob && artifacts.length ? <div className="agent-artifact-tabs" data-work-mode={workMode || undefined} aria-label="当前会话产物">{artifacts.map(artifact => { const activeTab = !inspectedRun && selection?.artifactId === artifact.id; return <button type="button" key={artifact.id} aria-label={artifact.title} title={artifact.title} aria-pressed={activeTab} onClick={() => onOpenArtifact(artifact.id)}>{activeTab ? <motion.span layoutId="agent-artifact-tab-pill" className="agent-artifact-tab-pill" aria-hidden="true" transition={{ type: "spring", stiffness: 520, damping: 38 }} /> : null}<span className="agent-artifact-icon"><ArtifactIcon kind={artifact.kind} /></span><span><strong>{artifact.title}</strong><small>{originalLabels.get(`${artifact.id}:${artifact.revisionId}`) ?? stageOwnedLabel(works, artifact)}就绪</small></span>{unreadArtifactIds?.includes(artifact.id) ? <span className="agent-output-badge">有更新</span> : null}</button>; })}{artifactCursor ? <button type="button" onClick={() => onLoadMoreOutputs("artifacts")}>更多产物</button> : null}</div> : null}
    <div className="agent-workspace-scroll" data-mode={workMode ? "work" : undefined} data-proposals-open={workMode && proposalsOpen || undefined}>
      {activeEditJob && editSession ? <Suspense fallback={<StageSkeleton />}>
        <div className="agent-fine-edit-shell" data-testid="fine-edit-panel">
          <div className="agent-fine-edit-header">
            <strong>精细选段调整</strong>
            <button type="button" className="agent-text-link" onClick={onCloseEdit}>收起精细选段调整</button>
          </div>
          <EditReviewStage
            session={editSession}
            job={activeEditJob}
            work={works.find(item => item.id === activeEditJob.workId)}
            artifacts={artifacts}
            revisions={revisionCache}
            runs={runs}
            referenceErrors={referenceErrors}
            finishedFeedback={finishedVideoFeedback?.jobId === activeEditJob.id ? finishedVideoFeedback : null}
            narrow={narrow}
            onBack={onCloseEdit}
            openArtifact={onOpenArtifact}
            openRun={onOpenRun}
            onPlayFinished={onPlayEditFinished}
            onSelectCandidate={onSelectFinishedCandidate}
            onContinueModify={onContinueEditModify}
            onOpenFinishedRecut={onOpenFinishedRecut}
          />
        </div>
      </Suspense>
      : selectedRun ? <article className="agent-paper"><header className="agent-preview-header"><h2>制作记录</h2><button type="button" onClick={onCloseRun}>回到作品</button></header><RunCard key={selectedRun.id} run={selectedRun} onCancel={onCancelRun} onOpen={onOpenArtifact} simulated={isSimulated} proposals={proposals} artifacts={artifacts} revisions={revisionCache} works={works} onRetry={onRetryReferences} />
        {runs.length > 1 || runCursor ? <details className="agent-run-history"><summary>其他制作记录</summary><div className="agent-production-actions">{runs.filter(run => run.id !== selectedRun.id).map(run => <button key={run.id} type="button" onClick={() => onOpenRun(run.id)}>{formatRunHistoryChipLabel(run, revisionCache, runs, Boolean(runCursor))}</button>)}{runCursor ? <button type="button" onClick={() => onLoadMoreOutputs("runs")}>更早的制作</button> : null}</div></details> : null}</article>
      : inspectedRun ? <article className="agent-paper"><header className="agent-preview-header"><h2>制作记录</h2><button type="button" onClick={onBackToWork}>回到作品</button></header><div className="agent-preview-body" role="status">{referenceErrors[`run:${inspectedRun}`] ? <>制作记录读取失败。<button type="button" onClick={onRetryRunRead}>重试读取制作记录</button></> : "正在恢复制作记录…"}</div></article>
      : openArtifactHead ? <article className="agent-paper">
        <header className="agent-preview-header"><h2>{original ?? openArtifactHead.title}</h2><div className="agent-paper-tools">{works.length ? <button className="agent-text-link" type="button" onClick={onBackToWork}>← 返回作品总览</button> : null}<details className="agent-version-picker"><summary>{stageOwnedLabel(works, openArtifactHead)} v{openRevision?.revisionNumber ?? "…"}</summary><div>{openRevision?.baseRevisionId ? <button type="button" onClick={() => onOpenArtifact(openArtifactHead.id, openRevision.baseRevisionId!)}>上一版</button> : null}{selection?.revisionId !== openArtifactHead.revisionId ? <button type="button" onClick={() => onOpenArtifact(openArtifactHead.id)}>查看最新 v{openArtifactHead.revisionNumber}</button> : <span>当前最新版本</span>}{(() => {
          const readyRevisions = Object.values(revisionCache)
            .filter(rev => rev.artifactId === openArtifactHead.id)
            .sort((a, b) => b.revisionNumber - a.revisionNumber);
          return readyRevisions.length > 1 ? readyRevisions.map(rev => (
            rev.revisionId === openRevision?.revisionId
              ? <button key={rev.revisionId} type="button" disabled aria-current="true">v{rev.revisionNumber}（当前）</button>
              : <button key={rev.revisionId} type="button" onClick={() => onOpenArtifact(openArtifactHead.id, rev.revisionId)}>v{rev.revisionNumber}</button>
          )) : null;
        })()}</div></details>{previewReadOnly
          ? <>
            <span className="agent-stage-muted">{original || !openRevision ? "只读" : unresolvedVideo ? "未定位审阅事项 · 只读" : "历史版本仅阅读"}</span>
            {viewingOldRevision && !unresolvedVideo ? <button className="agent-feedback-trigger" type="button"
              onClick={() => onOpenArtifact(openArtifactHead.id)}>打开新版 v{openArtifactHead.revisionNumber}</button> : null}
          </>
          : <button className="agent-feedback-trigger" type="button" disabled={openArtifactLocked}
            title={openArtifactLocked ? "制作中，暂不可修改"
              : canCarryStandaloneFeedback ? "带到对话后可修改再发送"
              : "绑定到对话后可修改再发送"}
            onClick={onDiscussArtifact}><Pencil />{openArtifactLocked ? "制作中 · 输入已锁定" : canCarryStandaloneFeedback ? "带意见到对话" : "提意见"}</button>}</div></header>
        <div className={standaloneScript ? "agent-standalone-script" : undefined}>
        <section aria-label={standaloneScript ? "草稿与修改" : undefined}>
        {standaloneScript ? <div className="agent-work-pane-title"><h3>草稿与修改</h3>{openRevision ? <span>v{openRevision.revisionNumber}</span> : null}</div> : null}
        {openDeliveryFacts && (openDeliveryFacts.source || openDeliveryFacts.frameDurationLabel) ? <div className="agent-delivery-meta-bar standalone" aria-label="交付信息">
          <div className="agent-delivery-facts">
            {openDeliveryFacts.source ? <span className="agent-source-pill" data-mixed={openDeliveryFacts.source.mixed || undefined}>来源：{openDeliveryFacts.source.label}</span> : null}
            {openDeliveryFacts.frameDurationLabel ? <span className="agent-stage-muted">{openDeliveryFacts.frameDurationLabel}</span> : null}
          </div>
        </div> : null}
        <div className="agent-preview-body">{original && openRevision?.content.format === "media" && !openRevision.archivedAt
          ? <MediaPreview content={openRevision.content} simulated={isSimulated} onPlaybackChange={reportStandalonePlayback} />
          : openRevision ? <RevisionBody title={openArtifactHead.title} revision={openRevision} simulated={isSimulated} onPlaybackChange={reportStandalonePlayback} />
          : selection && referenceErrors[`revision:${selection.artifactId}:${selection.revisionId}`]
            ? <div className="agent-preview-loading" role="alert">产物修订读取失败。{onRetryRevisionRead ? <button type="button" onClick={onRetryRevisionRead}>重试读取</button> : null}</div>
            : <div className="agent-preview-loading">正在读取…</div>}</div>
        <footer className="agent-preview-actions">
          {standaloneScript && !viewingOldRevision && openRevision ? openArtifactHead.standaloneApproval?.revisionId === openRevision.revisionId
            ? <span className="agent-stage-muted">这一版已认可。</span>
            : <button type="button" className="agent-stage-secondary" disabled={reviewBusyKeys.includes(`standalone:${openArtifactHead.id}`)}
                onClick={() => onApproveStandalone(openArtifactHead, openRevision)}>认可 v{openRevision.revisionNumber}</button> : null}
          {original ? <>
            <span className="agent-stage-muted">{describeAutoEditHint(openAutoEdit, "original_preview", { reason: openAutoEditReason })}</span>
            {onComposeAction && openRevision && canManualCutToOriginalGoal(openAutoEdit, openAutoEditReason) ? <button type="button" className="agent-inline-action-btn" onClick={() => onComposeAction(buildNaturalChatAction({
              kind: "cut_to_goal",
              workTitle: openWork?.title ?? openArtifactHead.title,
              workId: openArtifactHead.workId,
              readyRefs: [{ label: original, versionNumber: openRevision.revisionNumber }],
              targetRef: !viewingOldRevision ? { artifactId: openArtifactHead.id, revisionId: openRevision.revisionId } : null,
            }))}>按原目标剪合</button> : null}
            {chatHidden ? <button className="agent-text-link" type="button" onClick={onShowChat}>展开对话</button> : null}
          </> : previewReadOnly ? <>{openRevision && <span className="agent-stage-muted">{unresolvedVideo ? "未能唯一定位这版视频的审阅事项，当前仅供查看。请从作品中选择要讨论的事项。" : "正在看历史版本，意见和修改请回到最新稿。"}</span>}{feedbackDraft ? <label>旧稿的未发送意见<textarea aria-label="意见" readOnly value={feedbackDraft} /></label> : null}</> : <>
            <button className="agent-text-link" type="button" onClick={onToggleFeedbackOpen}>{openArtifactLocked ? "留下下一版意见" : "只记录意见"}</button>
            {isSimulated && openRevision?.content.format === "markdown" && selection ? <button className="agent-text-link" type="button" disabled={openArtifactLocked} onClick={() => onPrepareSimulatedProposal(openArtifactHead, selection.revisionId)}>准备模拟提案</button> : null}
            {feedbackOpen ? <div className="agent-feedback-box"><label>{openArtifactLocked ? "仅记录给下一版，不会改稿" : canCarryStandaloneFeedback ? "仅记录，不会改稿；点上方「带意见到对话」可修改再发送" : "仅记录，不会改稿"}<textarea value={feedbackDraft} onChange={event => onUpdateFeedback(event.target.value)} placeholder="留给这一版的意见…" aria-label="意见" /></label><button type="button" onClick={onSaveFeedback} disabled={!feedbackDraft.trim() || savingFeedback}>记录意见</button></div> : null}
          </>}
          {feedbackSaved ? <span role="status" className="agent-feedback-saved">{feedbackSaved}</span> : null}
        </footer>
        </section>
        {standaloneScript ? <StandaloneScriptApproval artifact={openArtifactHead} revisions={revisionCache}
          onRevisionLoaded={onCacheRevision} /> : null}
        </div>
      </article>
      : openBatchId ? <article className="agent-paper" data-testid="standalone-batch">
        <header className="agent-preview-header"><h2>素材批次</h2><button type="button" className="agent-text-link" onClick={onCloseBatch}>返回</button></header>
        <div className="agent-preview-body">
          <MaterialBatchCard key={openBatchId} batchId={openBatchId} summary={materialBatches.find(batch => batch.batchId === openBatchId) ?? null} works={works} open onToggle={() => {}}
            onAdopt={onAdoptMaterial} adoptDisabled={materialAdoptDisabled} />
        </div>
      </article>
      : !works.length ? (conversationLoading ? <StageSkeleton /> : emptyStage ?? <FrameEmptyPreview />) : null}
      {works.length ? <div style={workMode ? { display: "contents" } : undefined} hidden={!workMode} inert={!workMode || undefined}><WorkCenter key={conversationId} active={page === "chat" && workMode}
        toolbar={<div className="agent-center-tools">
          {compactProgress}
          {(() => {
            const targetWorkId = selectedWorkId ?? lastSelectedWorkId ?? works[0]?.id ?? null;
            const stageEditJob = editSession?.jobs.find(job => job.workId === targetWorkId && job.state === "ready")
              ?? editSession?.jobs.find(job => job.workId === targetWorkId && (job.state === "running" || job.state === "queued"))
              ?? editSession?.jobs.find(job => job.workId === targetWorkId)
              ?? null;
            return stageEditJob && onOpenEditJob ? (
              <button
                type="button"
                className="agent-open-fine-edit"
                aria-expanded={Boolean(activeEditJob)}
                onClick={() => onOpenEditJob(stageEditJob.id, { workId: stageEditJob.workId })}
              >
                精细选段调整
              </button>
            ) : null;
          })()}
          {runs.length ? <button type="button" className="agent-open-runs" title={`制作记录 · ${runs.length}`} aria-label={`制作记录 · ${runs.length}`} onClick={() => onOpenRun(runs[0]!.id)}><Film /><span className="agent-open-runs-label">制作记录</span></button> : null}
          {compactWork && chatHidden ? <button type="button" className="agent-open-chat" aria-label={chatUnread ? "展开对话（有新回复）" : undefined} onClick={onShowChat}><MessageSquare />对话{chatUnread ? <span className="agent-chat-dot" aria-hidden="true" /> : null}</button> : null}
          {!compactWork ? focusButton : null}
        </div>}
        works={works} selectedWorkId={selectedWorkId} onSelectWork={onSelectWork} onOpenReview={onOpenReview}
        revisions={revisionCache} onRevisionLoaded={onCacheRevision} artifacts={artifacts} onOpenArtifact={onOpenArtifact}
        runs={runs} proposals={proposals} editJobs={editSession?.jobs}
        notices={notices} activeRequestId={activeRequestId} requestProgress={requestProgress} activeWorkId={activeWorkId}
        onOpenRun={onOpenRun} onComposeAction={onComposeAction}
        hasMoreArtifacts={Boolean(artifactCursor)} onMoreArtifacts={() => onLoadMoreOutputs("artifacts")}
        hasMoreWorks={Boolean(workCursor)} onMoreWorks={onLoadMoreWorks}>
      <WorkStagePanel key={conversationId} storageOwner={storageOwner}
        active={page === "chat" && workMode && selectedWorkId !== null} narrow={narrow} onOpenReview={onOpenReview}
        onBindChatTarget={onBindStageTarget}
        onComposeAction={onComposeAction}
        onPlaybackAnchorChange={onPlaybackAnchorChange}
        conversationId={conversationId!}
        works={works} selectedWorkId={selectedWorkId ?? lastSelectedWorkId}
        navigation={reviewNavigation} buffers={reviewBuffers} onOpenSource={ref => onOpenArtifact(ref.artifactId, ref.revisionId)}
        revisions={revisionCache}
        runs={runs} proposals={proposals} artifacts={artifacts} materialBatches={materialBatches}
        notices={notices} activeRequestId={activeRequestId} requestProgress={requestProgress} activeWorkId={activeWorkId}
        editJobs={editSession?.jobs}
        editBusyJobId={editSession?.busyJobId}
        editErrors={editSession?.commandErrorByJob}
        autoExpandRemixRevisionId={autoExpandRemixRevisionId}
        onOpenEditJob={onOpenEditJob}
        onPlayEditFinished={onPlayEditFinished}
        onDeriveEditJob={editSession ? (job, baseVideo) => editSession.submitCommand(job, {
          action: "derive",
          decisionRevision: job.decision!.revision,
          plan: job.decision!.plan,
          baseVideo,
        }) : undefined}
        onAdoptMaterial={onAdoptMaterial} adoptDisabled={materialAdoptDisabled}
        onConfirmReview={onConfirmReview}
        onContinueReview={onContinueReview}
        continueReconciliations={continueReconciliations}
        continueStorageVersion={continueStorageVersion}
        onReconcilePendingContinue={onReconcilePendingContinue}
        onViewContinueProgress={onViewContinueProgress}
        onAdoptPreview={onAdoptPreview}
        reviewBusyKeys={reviewBusyKeys} reviewRequests={reviewRequests} workRequests={workRequests} canContinueText={canSend}
        queueHint={activeRequestId && activeWorkId !== (selectedWorkId ?? lastSelectedWorkId)
          ? (activeWork ? `「${activeWork.title}」正在处理` : "当前请求正在处理")
          : undefined}
        onOpenProposals={proposals.length ? target => {
          if (onOpenProposalTarget) onOpenProposalTarget(target);
          else onProposalsOpenChange(true);
        } : undefined}
        onOpenRun={onOpenRun}
        onEnsureRun={onEnsureRun} onOpenArtifact={onOpenArtifact} referenceErrors={referenceErrors}
        feedback={feedback}
        simulated={isSimulated} openBatchId={openBatchId}
        onRevisionLoaded={onCacheRevision}
      /></WorkCenter></div> : null}
      {proposals.length || proposalCursor ? <details className="agent-proposals-list" open={proposalsOpen} onToggle={event => { if (event.target !== event.currentTarget) return; onProposalsOpenChange(event.currentTarget.open); }}><summary>制作提案 · {proposals.length}</summary>{showProposalCards ? <>{narrow && workMode ? <div className="agent-proposals-mobile-return"><button type="button" className="agent-text-link" onClick={() => onProposalsOpenChange(false)}>← 收起提案，返回当前稿</button></div> : null}{proposals.map(proposal => {
        const targeted = matchedProposalTargetId === proposal.id;
        const proposalWork = proposal.spec.workId ? works.find(item => item.id === proposal.spec.workId) : null;
        return <div
          key={proposal.id}
          className="agent-proposal-stage-item"
          data-proposal-primary={proposal.id}
          data-proposal-item-id={proposal.id}
          data-proposal-work-id={proposal.spec.workId ?? ""}
          data-proposal-targeted={targeted || undefined}
          tabIndex={-1}
          ref={node => {
            if (node) proposalItemRefs.current.set(proposal.id, node);
            else proposalItemRefs.current.delete(proposal.id);
          }}
        >
          {works.length > 1 ? <p className="agent-proposal-stage-work">{proposalWork ? `所属作品：${proposalWork.title}` : "独立提案"}</p> : null}
          <ProposalCard budgetRemaining={budgetRemaining} poolModels={mediaPoolModels} onRebind={onRebindProposal} onClearRebindError={onClearRebindError} onReconcileRebind={onReconcileRebind} onOpenModelsSettings={onOpenModelsSettings} proposal={proposal} onAccept={onAcceptProposal} onReply={onReplyProposal} busy={accepting.includes(proposal.id)} rebinding={rebindingIds.includes(proposal.id)} artifacts={artifacts} revisions={revisionCache} works={works} onOpen={onOpenArtifact} onOpenRun={onOpenRun} draftStore={proposalDrafts} />
        </div>;
      })}{proposalCursor ? <button type="button" onClick={() => onLoadMoreOutputs("proposals")}>更多提案</button> : null}</> : null}</details> : null}
    </div>
  </>;
}
