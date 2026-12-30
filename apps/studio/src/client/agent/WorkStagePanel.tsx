import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Captions, Check, Columns2, Download, Ellipsis, FolderOpen, History, ListChecks, Pencil, Scissors, Sparkles, Volume2, X } from "lucide-react";
import { motion } from "motion/react";
import { LastReviewFeedback } from "./LastReviewFeedback.js";
import { ReviewApprovalHistory } from "./ReviewApprovalHistory.js";
import { ReviewContentSummary } from "./ReviewContentSummary.js";
import { agentApi } from "./api.js";
import { blobUrl, sameSource, useNearViewport, useStageRevision } from "./review-content.js";
import { mediaDuration } from "./RevisionCover.js";
export { sameSource, useStageRevision } from "./review-content.js";
import { MATERIAL_DEFAULT_TITLES, MATERIAL_PROVIDER_LABELS, MATERIAL_UNITS } from "./material-labels.js";
import { MarkdownText } from "./markdown.js";
import { RevisionBody, type MediaPlaybackState } from "./ProductionCards.js";
import { proposalRuntimeMeta, useProposalClock } from "./proposal-state.js";
import { AudioSummaryView, MediaSourceDetails } from "./AudioSummaryView.js";
import { WorkRunProgressStrip } from "./WorkRunProgressStrip.js";
import {
  buildDuplicateVideoReviewPrefixes,
  buildNaturalChatAction,
  canManualCutToOriginalGoal,
  describeDeliveryFacts,
  findCoSourcedTtsPair,
  formatPlaybackTimestamp,
  formatReviewItemDisplayLabel,
  isFlowOriginalsRunForWork,
  summarizeWorkStageStatus,
  type PlaybackAnchor,
  type ProposalWithAutoEdit,
  type StageComposeAction,
  type WorkStageStatusSummary,
} from "./work-workbench-model.js";
import { revisionFileName } from "../../shared/agent/download-name.js";
import { loadStageReading, runEnded, saveStageReading, type StageRevisionRef } from "./workspace-state.js";
import {
  continueStorageKey,
  formatContinueMismatchLabels,
  matchesContinueTarget,
  readStoredContinueCommand,
  type ContinueReconciliationState,
  type ContinueReviewTarget,
  type StoredContinueCommand,
} from "./review-continue.js";
export type { ContinueReconciliationState, ContinueReviewTarget, StoredContinueCommand } from "./review-continue.js";
import type { FeedbackDrafts } from "./useFeedbackDrafts.js";
import { describeEditFinishedVersion, formatFrozenPlanMarkdown, matchPendingEditPlan } from "../../shared/agent/edit-presentation.js";
import type {
  ArtifactHead, ArtifactRevision, ContentSource, ContentSourceInput, EditJob, MaterialBatch, MaterialBatchIndexItem,
  Proposal, Message, RequestProgress, ReviewGroup, ReviewItem, ReviewRole, RevisionRef, Run, RunSegment, Work,
} from "../../shared/agent/generated/contracts.js";

// 审阅画布：固定当前作品、事项和准确来源，右侧持续列出未确认与已确认。
// 认可/制作事实一律来自服务端投影，
// 本组件不维护业务状态机，也不自动推进下一组工作。

import type { ReviewBuffers } from "./review-edits.js";
const ReviewMediaTools = lazy(() => import("./ReviewMediaTools.js").then(module => ({ default: module.ReviewMediaTools })));

export interface StageChatTarget {
  artifactId: string;
  revisionId: string;
  workId: string;
  segment?: { runId: string; segmentId: string } | null;
  /** 意见区已有可编辑文字时一并带入聊天草稿；仅预填不自动发、保留原意见。 */
  feedbackText?: string | null;
}

export interface ReviewNavigation { workId: string; groupId: string; itemId: string; artifactId?: string; revisionId?: string; messageSource?: Extract<ContentSource, { kind: "message_text" }>; editSubtitle?: boolean; }

export type ReviewAction = "approve" | "approve_and_continue" | "finalize_video";
export interface ReviewEntry { itemId: string; source: ContentSourceInput; }
export interface ConfirmReviewOptions {
  versionLabel?: string | null | undefined;
}
export type AdoptPreview = (work: Work, group: ReviewGroup, item: ReviewItem, source: RevisionRef) => Promise<boolean>;

const SEGMENT_STATE_LABEL = { pending: "等待中", running: "制作中", succeeded: "已生成", failed: "未完成", cancelled: "已停止" } as const;

function formatCompareHourMinute(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

interface CompareVersionOption {
  artifactId: string;
  revisionId: string;
  revisionNumber: number | null;
  createdAt: string | null;
  roleTag: string | null;
  label: string;
}

// 认可按钮的 subject 只按输入合同组装：消息原文去掉服务端派生的 author 字段。
export function contentSubjectInput(source: ContentSource): ContentSourceInput {
  return source.kind === "message_text"
    ? { kind: "message_text", messageId: source.messageId, text: source.text }
    : { kind: "artifact_revision", artifactId: source.artifactId, revisionId: source.revisionId, digest: source.digest };
}

// 事项当前稿是否已按这版认可（认可记录指向当前稿同一来源）。
const approvedCurrent = (item: ReviewItem) => item.draft != null && sameSource(item.approved, item.draft);

// 仅在空闲、无下一待审且无更下游产物时，为明确需要人工衔接的中间稿保留“用这版 X 继续制作”入口；
// clip（片段/预览）、video（成片主操作为定稿并入库）与 other 一律不显示泛继续。
const CONTINUABLE_INTERMEDIATE_ROLE_OBJECT: Partial<Record<ReviewRole, string>> = {
  content: "脚本",
  plan: "方案",
  character: "角色设定",
  scene: "场景设定",
  storyboard: "分镜",
  voice: "配音",
  music: "音乐",
  subtitle: "字幕",
};

function videoReferencesSubtitle(
  videoRev: ArtifactRevision,
  subtitleArtifactId: string,
  runs: readonly Run[],
): boolean {
  if (videoRev.content.format === "media" && videoRev.content.subtitles) {
    if (videoRev.content.subtitles.track.artifactId === subtitleArtifactId) return true;
    if (videoRev.content.subtitles.otherTracks?.some(track => track.artifactId === subtitleArtifactId)) return true;
  }
  const binding = videoRev.creationBinding;
  if (binding) {
    if (binding.inputSources.some(src => src.kind === "artifact_revision" && src.artifactId === subtitleArtifactId)) return true;
    if (binding.reviewInputs.some(ri => ri.source.kind === "artifact_revision" && ri.source.artifactId === subtitleArtifactId)) return true;
  }
  const videoRunId = videoRev.runId ?? binding?.runId ?? null;
  if (videoRunId) {
    const videoRun = runs.find(run => run.id === videoRunId) ?? null;
    if (videoRun?.inputRevisions.some(ref => ref.artifactId === subtitleArtifactId)) return true;
  }
  return false;
}

// 统一保守判定：仅当当前项是“已认可且已加载的字幕修订”，且候选是另一项明确早于该字幕、已加载、未引用该字幕的独立 video 稿
// （非同组必需项、无待确认剪辑计划）时返回 true；其余（含未加载、时序缺失/相同或更新、已引用当前字幕、非 video）一律保守返回 false。
function isPriorIndependentVideoForSubtitle(params: {
  work: Work;
  currentGroup: ReviewGroup;
  currentItem: ReviewItem;
  currentRevision: ArtifactRevision | null;
  candidateGroup: ReviewGroup;
  candidateItem: ReviewItem;
  revisions: Readonly<Record<string, ArtifactRevision>>;
  runs: readonly Run[];
  editJobs: readonly EditJob[];
}): boolean {
  const { work, currentGroup, currentItem, currentRevision, candidateGroup, candidateItem, revisions, runs, editJobs } = params;
  if (currentItem.role !== "subtitle" || !approvedCurrent(currentItem)) return false;
  if (currentItem.draft?.kind !== "artifact_revision") return false;
  if (
    !currentRevision
    || currentRevision.content.format !== "subtitles"
    || currentRevision.artifactId !== currentItem.draft.artifactId
    || currentRevision.revisionId !== currentItem.draft.revisionId
  ) {
    return false;
  }
  if (candidateItem.id === currentItem.id || candidateItem.role !== "video") return false;
  if (candidateGroup.id === currentGroup.id && candidateItem.required) return false;
  if (matchPendingEditPlan(work, candidateItem, editJobs) !== null) return false;

  const videoSource = candidateItem.draft ?? candidateItem.approved;
  if (!videoSource || videoSource.kind !== "artifact_revision") return false;
  const videoRev = revisions[`${videoSource.artifactId}:${videoSource.revisionId}`] ?? null;
  if (!videoRev || videoRev.content.format !== "media") return false;
  if (videoReferencesSubtitle(videoRev, currentRevision.artifactId, runs)) return false;

  const subtitleCreatedMs = Date.parse(currentRevision.createdAt);
  const videoCreatedMs = Date.parse(videoRev.createdAt);
  if (!Number.isFinite(subtitleCreatedMs) || !Number.isFinite(videoCreatedMs)) return false;
  return videoCreatedMs < subtitleCreatedMs;
}

// 严格按契约 ReviewRole 判断同作品是否已有更下游产物（不靠标题或自由文本猜测）：
// content -> plan/设定/声画/片段/成片；plan -> 设定/声画/片段/成片；
// character/scene/storyboard -> clip/video；voice/music -> video；
// subtitle -> 除自身上游来源视频与明确早于当前已认可字幕且未引用它的独立旧 video 稿外的任意 video。
function hasMoreDownstreamArtifact(
  work: Work,
  currentGroup: ReviewGroup,
  currentItem: ReviewItem,
  currentRevision: ArtifactRevision | null,
  revisions: Readonly<Record<string, ArtifactRevision>>,
  runs: readonly Run[],
  editJobs: readonly EditJob[],
): boolean {
  const entries = work.reviewGroups.flatMap(candidateGroup => candidateGroup.items.map(candidate => ({ candidateGroup, candidate })));
  const hasDeliveredOrApproved = (roles: ReadonlySet<ReviewRole>) =>
    entries.some(({ candidate }) => candidate.id !== currentItem.id && roles.has(candidate.role) && (candidate.draft != null || candidate.approved != null));

  if (currentItem.role === "content") {
    return hasDeliveredOrApproved(new Set<ReviewRole>(["plan", "character", "scene", "storyboard", "voice", "music", "subtitle", "clip", "video"]));
  }
  if (currentItem.role === "plan") {
    return hasDeliveredOrApproved(new Set<ReviewRole>(["character", "scene", "storyboard", "voice", "music", "subtitle", "clip", "video"]));
  }
  if (currentItem.role === "character" || currentItem.role === "scene" || currentItem.role === "storyboard") {
    return hasDeliveredOrApproved(new Set<ReviewRole>(["clip", "video"]));
  }
  if (currentItem.role === "voice" || currentItem.role === "music") {
    return hasDeliveredOrApproved(new Set<ReviewRole>(["video"]));
  }
  if (currentItem.role === "subtitle") {
    const sourceRef = currentRevision?.content.format === "subtitles" ? currentRevision.content.source : null;
    return entries.some(({ candidateGroup, candidate }) => {
      if (candidate.id === currentItem.id || candidate.role !== "video") return false;
      const videoSource = candidate.draft ?? candidate.approved;
      if (!videoSource) return false;
      if (
        sourceRef
        && videoSource.kind === "artifact_revision"
        && videoSource.artifactId === sourceRef.artifactId
        && videoSource.revisionId === sourceRef.revisionId
      ) {
        return false;
      }
      if (isPriorIndependentVideoForSubtitle({
        work,
        currentGroup,
        currentItem,
        currentRevision,
        candidateGroup,
        candidateItem: candidate,
        revisions,
        runs,
        editJobs,
      })) {
        return false;
      }
      return true;
    });
  }
  return true;
}

interface WorkExecutionBlockers {
  activeRun: Run | null;
  autoEditActive: boolean;
  readyProposal: Proposal | null;
  readyProposalQuoteExpired?: boolean;
  runningEdit: EditJob | null;
  readyEdit: EditJob | null;
  requestState: "queued" | "running" | null;
  progressLabel: string | null;
}

function sourceMatchesReading(source: ContentSource, reading: StageRevisionRef | null | undefined): boolean {
  if (!reading) return false;
  return source.kind === "message_text"
    ? "messageId" in reading && reading.messageId === source.messageId
    : "artifactId" in reading && reading.artifactId === source.artifactId && reading.revisionId === source.revisionId;
}

export function workReviewLabel(work: Work): string {
  const items = work.reviewGroups.flatMap(group => group.items);
  if (!items.length) return "审阅组";
  const pending = items.filter(item => item.draft != null && !sameSource(item.approved, item.draft)).length;
  if (pending) return `待认可 ${pending} 项`;
  const waiting = items.filter(item => item.draft == null && item.approved == null).length;
  if (waiting) return `等待产出 ${waiting} 项`;
  return "已认可";
}

export function StandaloneScriptApproval({ artifact, revisions, onRevisionLoaded }: {
  artifact: ArtifactHead; revisions: Record<string, ArtifactRevision>;
  onRevisionLoaded: (revision: ArtifactRevision) => void;
}) {
  const approval = artifact.standaloneApproval;
  const { revision, error, retry } = useStageRevision(approval
    ? { artifactId: artifact.id, revisionId: approval.revisionId } : null, revisions, onRevisionLoaded);
  if (!approval) return null;
  return <section aria-label="已确认成果">
    <div className="agent-work-pane-title"><h3>已确认成果</h3>{revision ? <span>v{revision.revisionNumber}</span> : null}</div>
    <article className="agent-confirmed-stage">
      {approval.revisionId !== artifact.revisionId ? <p className="agent-stage-muted">新草稿讨论中，这份成果保持不变。</p> : null}
      {revision ? <RevisionBody revision={revision} simulated={false} />
        : error ? <p role="status">成果读取失败。<button type="button" onClick={retry}>重新读取成果</button></p>
        : <p className="agent-stage-loading">正在读取成果…</p>}
    </article>
  </section>;
}

interface BatchState {
  batch: MaterialBatch | null;
  error: string | null;
}

// 单个素材批次的可复现显示：按 batchId 读取详情，索引项只用于摘要标题；
// 索引外批次（历史消息点开）直接按所读详情渲染，不重发搜索。组审阅与无事项视图共用。
type AdoptMaterial = (batch: MaterialBatch, candidate: MaterialBatch["results"][number], index: number) => void | Promise<boolean>;

function materialCandidatePreviewUrl(batchId: string, candidateId: string): string {
  return `/api/agent/v1/material-batches/${encodeURIComponent(batchId)}/candidates/${encodeURIComponent(candidateId)}/preview`;
}

export function MaterialBatchCard({ batchId, summary, open, onToggle, onAdopt, adoptDisabled = false, works, active = true }: {
  batchId: string;
  summary: MaterialBatchIndexItem | null;
  open: boolean;
  onToggle: (open: boolean) => void;
  onAdopt?: AdoptMaterial | undefined;
  adoptDisabled?: boolean | undefined;
  works?: Work[];
  active?: boolean;
}) {
  const [state, setState] = useState<BatchState>({ batch: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const [detailsOpen, setDetailsOpen] = useState(open);
  const [previewErrors, setPreviewErrors] = useState<Record<string, boolean>>({});
  const [adoptedIds, setAdoptedIds] = useState<Record<string, boolean>>({});
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const batchIdRef = useRef(batchId);
  const mediaNodesRef = useRef(new Set<HTMLMediaElement>());
  batchIdRef.current = batchId;
  useEffect(() => { setDetailsOpen(open); }, [open]);
  const mediaOpen = active && detailsOpen;
  const stopMedia = () => {
    mediaNodesRef.current.forEach(media => { if (!media.paused) media.pause(); });
    mediaNodesRef.current.clear();
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!mediaOpen) {
      stopMedia();
      setPreviewErrors({});
    }
  }, [mediaOpen]);
  useEffect(() => {
    setPreviewErrors({});
    return () => stopMedia();
  }, [batchId]);
  useEffect(() => {
    if (!active || !detailsOpen || (state.batch?.batchId === batchId && !state.error)) return;
    let disposed = false;
    setState({ batch: null, error: null });
    void agentApi.readMaterialBatch(batchId)
      .then(batch => { if (!disposed) setState({ batch, error: null }); })
      .catch(() => { if (!disposed) setState({ batch: null, error: "读取失败" }); });
    return () => { disposed = true; };
  }, [batchId, detailsOpen, attempt, active]);
  const detail = state.batch?.batchId === batchId ? state.batch : null;
  const title = summary?.query.query || detail?.query.query || "（无关键词）";
  const kind = summary?.query.kind ?? detail?.query.kind;
  const resultCount = summary?.resultCount ?? detail?.results.length;
  const isOriginal = (summary?.messageId ?? detail?.messageId) != null;
  const workId = detail?.workId;
  return <details className="agent-batch" open={detailsOpen}
    onToggle={event => {
      if (event.target !== event.currentTarget) return;
      const nextOpen = (event.target as HTMLDetailsElement).open;
      if (!nextOpen) stopMedia();
      setDetailsOpen(nextOpen);
      onToggle(nextOpen);
    }}>
    <summary>
      <span>{title}</span>
      <small>{{ image: "图片", video: "视频", audio: "音乐" }[kind ?? "video"]} · {resultCount ?? "…"} 项{isOriginal ? " · 原始批次" : ""}</small>
    </summary>
    {works && detail ? <p className="agent-stage-muted">{workId ? `所属作品：${works.find(work => work.id === workId)?.title ?? "关联作品"}` : "对话独立素材"}</p> : null}
    {state.error ? <div className="agent-batch-error">{state.error}<button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button></div>
      : !detail ? <div className="agent-batch-loading">正在读取…</div>
      : detail.results.length === 0 ? <div className="agent-batch-empty">这次搜索没有结果，批次仍保留在这里。</div>
      : <ol className="agent-batch-results">{detail.results.map((candidate, index) => {
        const adopted = Boolean(adoptedIds[candidate.candidateId]);
        const adopting = adoptingId === candidate.candidateId;
        const aspect = candidate.width && candidate.height ? `${candidate.width} / ${candidate.height}` : undefined;
        const previewSrc = materialCandidatePreviewUrl(batchId, candidate.candidateId);
        const hasAudioPreview = Boolean(candidate.previewUrl?.trim());
        return <li key={candidate.candidateId}>
        {candidate.kind === "image" && candidate.previewUrl ? <img src={candidate.previewUrl} alt="" loading="lazy" style={aspect ? { aspectRatio: aspect } : undefined} /> : null}
        {candidate.kind === "video" && mediaOpen ? <video ref={node => { if (node) mediaNodesRef.current.add(node); }} controls playsInline preload="none" poster={candidate.previewUrl ?? undefined}
          src={previewSrc}
          aria-label={`预览 ${candidate.title || `第 ${index + 1} 段视频`}`}
          onCanPlay={() => setPreviewErrors(current => current[candidate.candidateId] ? { ...current, [candidate.candidateId]: false } : current)}
          onError={() => setPreviewErrors(current => ({ ...current, [candidate.candidateId]: true }))} /> : null}
        <div>
          <strong>{candidate.title || MATERIAL_DEFAULT_TITLES[candidate.kind]}</strong>
          {candidate.kind === "audio" ? <>
            <small>{candidate.durationMs !== null ? `${(candidate.durationMs / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 秒` : "时长未知"} · {candidate.vocalKind === "instrumental" ? "纯音乐（来源标注）" : candidate.vocalKind === "song" ? "歌曲（来源标注）" : "声乐未知"}{candidate.lyricsLanguage ? ` · 歌词语言：${candidate.lyricsLanguage}` : ""}</small>
            {hasAudioPreview
              ? (mediaOpen ? <audio ref={node => { if (node) mediaNodesRef.current.add(node); }} key={previewSrc} controls preload="none" src={previewSrc} aria-label={`试听 ${candidate.title || `第 ${index + 1} 首音乐`}`}
                  onCanPlay={() => setPreviewErrors(current => current[candidate.candidateId] ? { ...current, [candidate.candidateId]: false } : current)}
                  onError={() => setPreviewErrors(current => ({ ...current, [candidate.candidateId]: true }))} /> : null)
              : <small>采用后试听，完整下载成功后可播放。</small>}
            {mediaOpen && previewErrors[candidate.candidateId] ? <p className="agent-field-error" role="status">音频预览加载失败，请查看来源；采用仍需完整下载。</p> : null}
            <MediaSourceDetails source={candidate} />
            {!candidate.attributionText ? <small>署名内容未记录，请核对来源许可。</small> : null}
          </> : <>
            <small>{candidate.kind === "video" ? "视频" : "图片"}{candidate.durationMs ? ` · ${Math.round(candidate.durationMs / 1000)} 秒` : ""}{candidate.width && candidate.height
              ? ` · ${candidate.dimensionsKind === "download" ? "可采用尺寸" : candidate.dimensionsKind === "source" || ["pixabay", "unsplash"].includes(candidate.provider) ? "来源图" : "来源尺寸"} ${candidate.width}×${candidate.height}` : ""}</small>
            <span className="agent-batch-source">{MATERIAL_PROVIDER_LABELS[candidate.provider] ?? "来源未注明"} · {candidate.creatorName ?? "作者未注明"}
              <a href={candidate.sourceUrl} target="_blank" rel="noreferrer">原素材</a>
              <a href={candidate.licenseUrl} target="_blank" rel="noreferrer">许可</a>
            </span>
            {candidate.kind === "video" && previewErrors[candidate.candidateId] ? <p className="agent-field-error" role="status">视频预览加载失败，可打开原素材查看。</p> : null}
          </>}
          <button type="button" className="agent-batch-adopt" data-adopted={adopted || undefined} aria-label={adopted ? `已采用「${candidate.title || `第 ${index + 1} ${MATERIAL_UNITS[candidate.kind]}`}」` : `采用「${candidate.title || `第 ${index + 1} ${MATERIAL_UNITS[candidate.kind]}`}」`} disabled={!onAdopt || adoptDisabled || adopting || adopted}
            onClick={() => {
              if (!onAdopt || adopting || adopted) return;
              const targetBatchId = batchId;
              const result = onAdopt(detail, candidate, index);
              if (result && typeof (result as Promise<boolean>).then === "function") {
                setAdoptingId(candidate.candidateId);
                void (result as Promise<boolean>).then(ok => {
                  if (!mountedRef.current || batchIdRef.current !== targetBatchId) return;
                  setAdoptingId(cur => cur === candidate.candidateId ? null : cur);
                  if (ok) setAdoptedIds(cur => ({ ...cur, [candidate.candidateId]: true }));
                });
              }
            }}>{adopted ? "✓ 已提交采用" : adopting ? "正在提交采用…" : `采用这${MATERIAL_UNITS[candidate.kind]}`}</button>
        </div>
      </li>; })}
      </ol>}
  </details>;
}

export const WorkStagePanel = memo(function WorkStagePanel({
  conversationId, storageOwner, works, selectedWorkId, revisions, runs, proposals = [], artifacts = [], materialBatches, editJobs = [], editBusyJobId = null, editErrors = {}, autoExpandRemixRevisionId = null, onOpenEditJob, onPlayEditFinished, onDeriveEditJob,
  onConfirmReview, onContinueReview, continueReconciliations = {}, continueStorageVersion = 0, onReconcilePendingContinue, onViewContinueProgress, reviewBusyKeys, reviewRequests = {}, workRequests = {}, canContinueText, onOpenRun, onEnsureRun, onOpenArtifact, onOpenProposals, referenceErrors, feedback, simulated, openBatchId,
  navigation, onOpenReview, buffers, onOpenSource, active = true, narrow = false, onAdoptMaterial, adoptDisabled, onRevisionLoaded, onAdoptPreview, queueHint, onBindChatTarget,
  notices, activeRequestId = null, requestProgress = null, activeWorkId = null, onComposeAction, onPlaybackAnchorChange,
}: {
  buffers: ReviewBuffers; onOpenSource: (ref: RevisionRef) => void;
  conversationId: string; storageOwner?: string | undefined; works: Work[]; selectedWorkId: string | null;
  navigation: ReviewNavigation | null; onOpenReview: (target: ReviewNavigation) => void; active?: boolean; narrow?: boolean | undefined;
  revisions: Record<string, ArtifactRevision>; runs: Run[]; proposals?: Proposal[] | undefined; artifacts?: ArtifactHead[] | undefined; materialBatches: MaterialBatchIndexItem[];
  editJobs?: readonly EditJob[] | undefined;
  editBusyJobId?: string | null | undefined;
  editErrors?: Readonly<Record<string, string>> | undefined;
  autoExpandRemixRevisionId?: string | null | undefined;
  onOpenEditJob?: ((jobId: string, options?: { workId?: string; focusConfirm?: boolean }) => void) | undefined;
  onPlayEditFinished?: ((job: EditJob) => void) | undefined;
  onDeriveEditJob?: ((job: EditJob, baseVideo: RevisionRef) => Promise<EditJob | null>) | undefined;
  onAdoptMaterial?: AdoptMaterial | undefined; adoptDisabled?: boolean | undefined; onAdoptPreview: AdoptPreview;
  onBindChatTarget: (target: StageChatTarget) => void;
  onComposeAction?: ((action: StageComposeAction) => void) | undefined;
  onPlaybackAnchorChange?: ((anchor: PlaybackAnchor | null) => void) | undefined;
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
  reviewBusyKeys: readonly string[]; reviewRequests?: Readonly<Record<string, "queued" | "running">>;
  workRequests?: Readonly<Record<string, "queued" | "running">>;
  canContinueText: boolean; queueHint?: string | undefined;
  notices?: readonly Message[] | undefined;
  activeRequestId?: string | null | undefined; requestProgress?: RequestProgress | null | undefined; activeWorkId?: string | null | undefined;
  onOpenRun: (runId: string) => void; onEnsureRun: (runId: string) => void; onOpenArtifact?: ((artifactId: string, revisionId?: string) => void) | undefined;
  onOpenProposals?: ((target: { workId: string; proposalId: string }) => void) | undefined;
  referenceErrors: Record<string, string>; feedback: FeedbackDrafts; simulated: boolean; openBatchId: string | null;
  onRevisionLoaded?: ((revision: ArtifactRevision) => void) | undefined;
}) {
  const work = works.find(item => item.id === selectedWorkId) ?? works[0] ?? null;
  const [storedReading] = useState(() => loadStageReading(conversationId, storageOwner));
  const [shownGroups, setShownGroups] = useState(storedReading.groupByWork);
  const [shownItems, setShownItems] = useState(storedReading.itemByGroup);
  const [shownRevisions, setShownRevisions] = useState(storedReading.revisionByItem);
  const [autoEditSubtitleRef, setAutoEditSubtitleRef] = useState<{ itemKey: string; revisionId: string } | null>(null);
  const playbackPositions = useRef(new Map<string, number>());
  const [expandedBatch, setExpandedBatch] = useState<string | null>(storedReading.batchId);
  const [materialsOpen, setMaterialsOpen] = useState(() => Boolean(storedReading.batchId));
  const [feedbackSegments, setFeedbackSegments] = useState<Record<string, { runId: string; segmentId: string } | null>>({});
  // 手机窄屏聚焦当前稿与唯一下一步；审阅清单与素材按需展开，收起恢复原滚动位置与触发焦点。
  const [mobileDrawer, setMobileDrawer] = useState<"items" | "materials" | null>(null);
  const draftPaneRef = useRef<HTMLElement>(null);
  const savedDraftScrollTopRef = useRef(0);
  const mobileItemsTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileMaterialsTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileDrawerCloseRef = useRef<HTMLButtonElement>(null);
  const lastMobileDrawerRef = useRef<"items" | "materials" | null>(null);
  const openMobileDrawer = (kind: "items" | "materials") => {
    const scrollEl = draftPaneRef.current?.querySelector<HTMLElement>(".agent-work-draft-scroll");
    if (scrollEl) savedDraftScrollTopRef.current = scrollEl.scrollTop;
    lastMobileDrawerRef.current = kind;
    if (kind === "materials") setMaterialsOpen(true);
    setMobileDrawer(kind);
    requestAnimationFrame(() => mobileDrawerCloseRef.current?.focus({ preventScroll: true }));
  };
  const closeMobileDrawer = (restoreFocus = true) => {
    const previousKind = lastMobileDrawerRef.current;
    setMobileDrawer(null);
    requestAnimationFrame(() => {
      const scrollEl = draftPaneRef.current?.querySelector<HTMLElement>(".agent-work-draft-scroll");
      if (scrollEl) scrollEl.scrollTop = savedDraftScrollTopRef.current;
      if (restoreFocus) {
        const trigger = previousKind === "materials" ? mobileMaterialsTriggerRef.current : mobileItemsTriggerRef.current;
        trigger?.focus({ preventScroll: true });
      }
    });
  };
  useEffect(() => {
    if (!narrow && mobileDrawer !== null) setMobileDrawer(null);
  }, [narrow, mobileDrawer]);
  useEffect(() => {
    setMobileDrawer(null);
  }, [work?.id]);
  useEffect(() => {
    if (!narrow || !mobileDrawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMobileDrawer(true);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [narrow, mobileDrawer]);
  const workReadyCandidates = work
    ? proposals.filter(proposal => proposal.spec.workId === work.id && proposal.state === "ready")
    : [];
  const proposalNow = useProposalClock(workReadyCandidates);
  const activeWorkReadyProposal = workReadyCandidates.find(proposal => proposalRuntimeMeta(proposal, proposalNow).ready) ?? null;
  const activeWorkReadyProposalMeta = activeWorkReadyProposal ? proposalRuntimeMeta(activeWorkReadyProposal, proposalNow) : null;
  const workStatus = useMemo(
    () => work ? summarizeWorkStageStatus({
      work,
      runs,
      proposals,
      artifacts,
      revisions,
      editJobs,
      notices,
      activeRequestId,
      requestProgress,
      activeWorkId,
    }) : null,
    [work, runs, proposals, artifacts, revisions, editJobs, notices, activeRequestId, requestProgress, activeWorkId],
  );
  const videoPrefixes = useMemo(
    () => work ? buildDuplicateVideoReviewPrefixes(work) : new Map<string, string>(),
    [work],
  );
  // 多视频分支复用统一排序事实（workStatus.rankedVideos）：未手工选择时优先真实最新有效视频，
  // 归档/失败绝不冒充有效；一旦用户手工选择某组/事项（shownGroups/shownItems），严格保持不覆盖。
  const rankedVideos = workStatus?.rankedVideos ?? [];
  const totalPendingVideoEntries = rankedVideos.filter(entry => entry.item.draft && !approvedCurrent(entry.item));
  const bestPendingVideo = totalPendingVideoEntries.find(entry => entry.eligible) ?? null;
  const bestEligibleVideo = rankedVideos.find(entry => entry.eligible) ?? null;
  const anyPendingGroup = work?.reviewGroups.find(candidate => candidate.items.some(item => item.draft && !approvedCurrent(item))) ?? null;
  const group = work?.reviewGroups.find(candidate => candidate.id === shownGroups[work.id])
    ?? (totalPendingVideoEntries.length > 1 ? bestPendingVideo?.group ?? null : null)
    ?? anyPendingGroup
    ?? (rankedVideos.length > 1 ? bestEligibleVideo?.group ?? null : null)
    ?? work?.reviewGroups[0] ?? null;
  const groupKey = `${work?.id ?? ""}:${group?.id ?? ""}`;
  const groupPendingVideos = group
    ? rankedVideos.filter(entry => entry.group.id === group.id && entry.item.draft && !approvedCurrent(entry.item))
    : [];
  const bestGroupPendingVideo = groupPendingVideos.find(entry => entry.eligible) ?? null;
  const groupAllVideos = group
    ? rankedVideos.filter(entry => entry.group.id === group.id)
    : [];
  const bestGroupEligibleVideo = groupAllVideos.find(entry => entry.eligible) ?? null;
  const selectedItem = group?.items.find(item => item.id === shownItems[groupKey])
    ?? (groupPendingVideos.length > 1 ? bestGroupPendingVideo?.item ?? null : null)
    ?? group?.items.find(item => item.draft && !approvedCurrent(item))
    ?? (groupAllVideos.length > 1 ? bestGroupEligibleVideo?.item ?? null : null)
    ?? group?.items[0] ?? null;
  // 保存具体事项，而不是“未确认第一项”；认可和后台新稿不会换掉正在看的画面。
  useEffect(() => {
    if (!work || !group || !selectedItem) return;
    if (shownGroups[work.id] !== group.id) setShownGroups(current => ({ ...current, [work.id]: group.id }));
    if (shownItems[groupKey] !== selectedItem.id) setShownItems(current => ({ ...current, [groupKey]: selectedItem.id }));
  }, [work?.id, group?.id, selectedItem?.id, groupKey, shownGroups, shownItems]);
  useEffect(() => {
    if (!navigation) return;
    setShownGroups(current => ({ ...current, [navigation.workId]: navigation.groupId }));
    setShownItems(current => ({ ...current, [`${navigation.workId}:${navigation.groupId}`]: navigation.itemId }));
    setShownRevisions(current => ({ ...current, [`${navigation.workId}:${navigation.groupId}:${navigation.itemId}`]: navigation.artifactId && navigation.revisionId
      ? { artifactId: navigation.artifactId, revisionId: navigation.revisionId } : navigation.messageSource ?? null }));
    if (navigation.editSubtitle && navigation.revisionId) {
      setAutoEditSubtitleRef({ itemKey: `${navigation.workId}:${navigation.groupId}:${navigation.itemId}`, revisionId: navigation.revisionId });
    } else {
      setAutoEditSubtitleRef(null);
    }
  }, [navigation]);
  useEffect(() => {
    saveStageReading(conversationId, { groupByWork: shownGroups, itemByGroup: shownItems, revisionByItem: shownRevisions, batchId: expandedBatch }, storageOwner);
  }, [conversationId, storageOwner, shownGroups, shownItems, shownRevisions, expandedBatch]);
  useEffect(() => { if (openBatchId) { setExpandedBatch(openBatchId); setMaterialsOpen(true); if (narrow) setMobileDrawer("materials"); } }, [openBatchId, narrow]);
  useEffect(() => {
    if (!active || !navigation) return;
    const frame = requestAnimationFrame(() => document.getElementById(`review-item-${navigation.workId}-${navigation.groupId}-${navigation.itemId}`)?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [active, navigation]);
  if (!work || !workStatus) return null;
  const selectedDraftRef = selectedItem?.draft?.kind === "artifact_revision"
    ? { artifactId: selectedItem.draft.artifactId, revisionId: selectedItem.draft.revisionId }
    : null;
  const selectedDraftRevision = selectedDraftRef
    ? revisions[`${selectedDraftRef.artifactId}:${selectedDraftRef.revisionId}`] ?? null
    : null;
  const itemKey = selectedItem ? `${groupKey}:${selectedItem.id}` : "";
  const groupBusy = reviewBusyKeys.includes(groupKey);
  const continuing = reviewRequests[groupKey];
  // 视频项置顶，多个视频项复用统一排序事实（与总览封面、最新成片入口严格一致），旧分支仍保留在下方可手动切换。
  const videoRankByItem = new Map(
    rankedVideos.map((entry, rank) => [`${entry.group.id}:${entry.item.id}`, rank]),
  );
  const allItems = work.reviewGroups.flatMap(group => group.items.map(item => ({ group, item })))
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => {
      const roleDiff = Number(b.item.role === "video") - Number(a.item.role === "video");
      if (roleDiff !== 0) return roleDiff;
      if (a.item.role === "video" && b.item.role === "video") {
        const rankA = videoRankByItem.get(`${a.group.id}:${a.item.id}`);
        const rankB = videoRankByItem.get(`${b.group.id}:${b.item.id}`);
        if (rankA !== undefined && rankB !== undefined && rankA !== rankB) return rankA - rankB;
        return b.index - a.index;
      }
      return a.index - b.index;
    });
  const pending = allItems.filter(({ item }) => item.draft && !approvedCurrent(item));
  const confirmed = allItems.filter(({ item }) => item.approved);
  const waiting = allItems.filter(({ item }) => !item.draft && !item.approved);
  const pendingEditFor = (item: ReviewItem) => matchPendingEditPlan(work, item, editJobs);
  const groupComplete = Boolean(group?.items.length && group.items.filter(item => item.required).every(item => approvedCurrent(item) || (!item.draft && item.approved)));
  const skipPriorVideoForApprovedSubtitle = (candidateGroup: ReviewGroup, candidateItem: ReviewItem) => Boolean(
    group
    && selectedItem
    && isPriorIndependentVideoForSubtitle({
      work,
      currentGroup: group,
      currentItem: selectedItem,
      currentRevision: selectedDraftRevision,
      candidateGroup,
      candidateItem,
      revisions,
      runs,
      editJobs,
    }),
  );
  // 优先定位本组另一条待审项（包含可选待审项），再跨组定位同作品下一条确切待审项，先本地审阅而非盲目继续；
  // 仅已认可当前字幕时，跳过明确早于该字幕、已加载且未引用它的独立旧 video 稿（旧视频仍保留在侧栏可查看）。
  const nextInGroup = group?.items.find(
    item => item.id !== selectedItem?.id && item.draft && !approvedCurrent(item) && !skipPriorVideoForApprovedSubtitle(group, item),
  ) ?? null;
  const nextPendingEntry: { group: ReviewGroup; item: ReviewItem } | null = nextInGroup && group
    ? { group, item: nextInGroup }
    : pending.find(entry => !(entry.group.id === group?.id && entry.item.id === selectedItem?.id)
      && !skipPriorVideoForApprovedSubtitle(entry.group, entry.item)) ?? null;
  const workFinalized = workStatus.rankedVideos.some(
    entry => entry.item.draft != null && sameSource(entry.item.finalizedSource, entry.item.draft),
  );
  // 复用 workStatus（primaryRun/autoEdit）并补充结构化 workId 维度判断当前作品在途状态，绝不误伤其他作品。
  const sameWorkReviewRequest = (() => {
    if (continuing === "running") return "running" as const;
    let state: "queued" | "running" | undefined = continuing;
    for (const [key, value] of Object.entries(reviewRequests)) {
      if (!key.startsWith(`${work.id}:`)) continue;
      if (value === "running") return "running" as const;
      if (value === "queued") state = "queued";
    }
    return state;
  })();
  const sameWorkProgressActive = Boolean(
    activeRequestId
    && (
      activeWorkId === work.id
      || (requestProgress?.requestId === activeRequestId
        && (requestProgress.workId === work.id || Boolean(requestProgress.steps?.some(step => step.workId === work.id))))
    ),
  );
  const sameWorkRequestState: "queued" | "running" | null =
    sameWorkReviewRequest === "running" || workRequests[work.id] === "running" || sameWorkProgressActive
      ? "running"
      : sameWorkReviewRequest === "queued" || workRequests[work.id] === "queued"
        ? "queued"
        : null;
  const sameWorkProgressLabel = activeRequestId
    && requestProgress?.requestId === activeRequestId
    && (requestProgress.workId === work.id || activeWorkId === work.id || requestProgress.steps?.some(step => step.workId === work.id))
    ? requestProgress.label
    : null;
  const workExecution: WorkExecutionBlockers = {
    activeRun: workStatus.primaryRun && !runEnded(workStatus.primaryRun.state) ? workStatus.primaryRun : null,
    autoEditActive: workStatus.autoEdit === "waiting" || workStatus.autoEdit === "processing",
    readyProposal: activeWorkReadyProposal,
    readyProposalQuoteExpired: Boolean(activeWorkReadyProposalMeta?.quoteExpired),
    runningEdit: editJobs.find(job => job.workId === work.id && (job.state === "queued" || job.state === "running")) ?? null,
    readyEdit: editJobs.find(job => job.workId === work.id && job.state === "ready") ?? null,
    requestState: sameWorkRequestState,
    progressLabel: sameWorkProgressLabel,
  };
  // 待确认剪辑方案必须经选段核对确认，绝不并入整组认可，避免误报整组已完成或绕过剪辑确认门。
  const groupExcludedEditItems = group?.items.filter(item => item.draft && !approvedCurrent(item) && pendingEditFor(item) !== null) ?? [];
  const groupEntries = group?.items.filter(item => item.draft && !approvedCurrent(item) && pendingEditFor(item) === null).map(item => ({ itemId: item.id, source: contentSubjectInput(item.draft!) })) ?? [];
  const groupUnread = group?.items.flatMap(item => {
    if (pendingEditFor(item) !== null) return [];
    const label = formatReviewItemDisplayLabel(item, videoPrefixes.get(`${group.id}:${item.id}`));
    if (!item.draft) return item.required && !item.approved ? [`「${label}」还在等待产出`] : [];
    if (approvedCurrent(item)) return [];
    const shown = shownRevisions[`${groupKey}:${item.id}`];
    if (shown && !sourceMatchesReading(item.draft, shown)) return [`「${label}」正在看旧版`];
    if (item.draft.kind !== "artifact_revision") return [];
    return revisions[`${item.draft.artifactId}:${item.draft.revisionId}`] ? [] : [`「${label}」的最新稿还没打开`];
  }) ?? [];
  const openItem = (targetGroup: ReviewGroup, item: ReviewItem, source: ContentSource | null) => {
    if (narrow && mobileDrawer !== null) setMobileDrawer(null);
    onOpenReview({
      workId: work.id, groupId: targetGroup.id, itemId: item.id,
      ...(source?.kind === "artifact_revision" ? { artifactId: source.artifactId, revisionId: source.revisionId } : source ? { messageSource: source } : {}),
    });
  };
  const groupPicker = work.reviewGroups.length > 1 ? <select className="agent-group-picker" aria-label="审阅组" title="切换审阅组" value={group?.id ?? ""} onChange={event => setShownGroups(current => ({ ...current, [work.id]: event.target.value }))}>
    {work.reviewGroups.map(option => <option key={option.id} value={option.id}>{option.title}</option>)}
  </select> : null;
  const viewingReadySubtitleItem = Boolean(
    workStatus.readySubtitleTarget
    && !workStatus.readySubtitleTarget.approved
    && selectedItem?.id === workStatus.readySubtitleTarget.itemId
    && selectedDraftRef?.revisionId === workStatus.readySubtitleTarget.revisionId,
  );
  // 详情区仅在存在进行中/待核实/失败制作、尚无可审阅草稿，或切在别项时存在待校对字幕草稿时展示顶部条；
  // 正在直接查看该字幕稿时由 SubtitleTrackPanel 原位展示版本/条数与「校对字幕」，避免重复按钮。
  const showDetailProgressStrip = Boolean(
    !selectedItem
    || !selectedItem.draft
    || workStatus.isUnknown
    || workStatus.stepTone === "active"
    || Boolean(workStatus.requestRenderedVideoTarget)
    || Boolean(workStatus.readySubtitleTarget && !workStatus.readySubtitleTarget.approved && !viewingReadySubtitleItem)
    || (Boolean(activeRequestId) && workStatus.stepTone === "danger")
    || (workStatus.primaryRun && (!runEnded(workStatus.primaryRun.state) || workStatus.primaryRun.state === "failed")),
  );
  const hasMaterials = Boolean(materialBatches.length || openBatchId);
  const mobileItemsSummary = waiting.length > 0
    ? `待确认 ${pending.length} · 等待 ${waiting.length} · 已确认 ${confirmed.length}`
    : `待确认 ${pending.length} · 已确认 ${confirmed.length}`;
  const reviewIndexSections = <>
    <section className="agent-review-index-section pending" aria-label="未确认" data-empty={!pending.length && !waiting.length || undefined}>
      <header><span className="agent-lane-marker" /><h3>未确认</h3><span>{pending.length} 项</span></header>
      <div className="agent-review-index-scroll">
        {pending.map(({ group, item }) => <ReviewContentSummary key={`${group.id}:${item.id}`} item={item} group={group} source={item.draft!} approved={false} compact active={active}
          prefixBadge={videoPrefixes.get(`${group.id}:${item.id}`) ?? null}
          selected={selectedItem?.id === item.id && sourceMatchesReading(item.draft!, shownRevisions[`${work.id}:${group.id}:${item.id}`])} revisions={revisions} onRevisionLoaded={onRevisionLoaded}
          onOpen={source => openItem(group, item, source)} />)}
        {!pending.length ? <p className="agent-index-empty">暂无待确认内容</p> : null}
        {waiting.map(({ group, item }) => {
          const prefix = videoPrefixes.get(`${group.id}:${item.id}`) ?? null;
          return <button type="button" className="agent-index-waiting" key={`${group.id}:${item.id}`} onClick={() => openItem(group, item, null)}>
            {prefix ? <span className="agent-index-waiting-title"><span className="agent-video-slot-tag">{prefix}</span>{" "}<span className="agent-review-title-text">{item.label}</span></span> : item.label}
            <small>等待产出</small>
          </button>;
        })}
      </div>
    </section>
    <section className="agent-review-index-section approved" aria-label="已确认成果" data-empty={!confirmed.length || undefined}>
      <header><span className="agent-lane-marker"><Check /></span><h3>已确认</h3><span>{confirmed.length} 项</span></header>
      <div className="agent-review-index-scroll">
        {confirmed.map(({ group, item }) => {
          const prefix = videoPrefixes.get(`${group.id}:${item.id}`) ?? null;
          const displayLabel = formatReviewItemDisplayLabel(item, prefix);
          return <ReviewContentSummary key={`${group.id}:${item.id}`} item={item} group={group} source={item.approved!} approved compact active={active}
            prefixBadge={prefix}
            selected={selectedItem?.id === item.id && sourceMatchesReading(item.approved!, shownRevisions[`${work.id}:${group.id}:${item.id}`])}
            accessibleLabel={`审阅已确认${displayLabel}`} revisions={revisions} onRevisionLoaded={onRevisionLoaded} onOpen={source => openItem(group, item, source)} />;
        })}
        {group && selectedItem?.approved ? <ReviewApprovalHistory workId={work.id} groupId={group.id} item={selectedItem} active={active} onOpen={source => openItem(group, selectedItem, source)} /> : null}
        {!confirmed.length ? <p className="agent-index-empty">认可后的内容会保留在这里</p> : null}
      </div>
    </section>
  </>;
  const materialsSection = hasMaterials ? <details className="agent-draft-materials" open={narrow ? mobileDrawer === "materials" : materialsOpen} onToggle={event => {
    if (event.target === event.currentTarget) setMaterialsOpen(event.currentTarget.open);
  }}><summary>会话参考素材</summary>
    <div>{materialBatches.map(batch => <MaterialBatchCard key={batch.batchId} batchId={batch.batchId} summary={batch} works={works} active={active && (narrow ? mobileDrawer === "materials" : materialsOpen)}
      open={expandedBatch === batch.batchId} onAdopt={onAdoptMaterial} adoptDisabled={adoptDisabled} onToggle={open => setExpandedBatch(open ? batch.batchId : null)} />)}
    {openBatchId && !materialBatches.some(batch => batch.batchId === openBatchId) ? <MaterialBatchCard batchId={openBatchId} summary={null} works={works} active={active && (narrow ? mobileDrawer === "materials" : materialsOpen)} open onAdopt={onAdoptMaterial} adoptDisabled={adoptDisabled} onToggle={open => setExpandedBatch(open ? openBatchId : null)} /> : null}</div>
  </details> : null;
  return <section className="agent-work" data-work-id={work.id} data-narrow-stage={narrow || undefined} aria-label={`创作：${work.title}`}>
    <div className="agent-work-canvas">
      <section ref={draftPaneRef} className="agent-work-draft" aria-label="草稿与修改" hidden={narrow && mobileDrawer !== null}>
        {showDetailProgressStrip ? <WorkRunProgressStrip
          work={work}
          status={workStatus}
          revisions={revisions}
          onRevisionLoaded={onRevisionLoaded}
          onOpenRun={onOpenRun}
          onOpenReview={onOpenReview}
          onOpenArtifact={onOpenArtifact ?? (refId => onOpenSource({ artifactId: refId, revisionId: artifacts.find(a => a.id === refId)?.revisionId ?? "" }))}
          onComposeAction={onComposeAction}
          currentDraftRef={selectedDraftRef}
          hideReadySubtitleAction={viewingReadySubtitleItem}
        /> : null}
        {group && selectedItem ? <ReviewItemCard key={`${work.id}:${group.id}:${selectedItem.id}`} conversationId={conversationId} storageOwner={storageOwner} groupPicker={groupPicker} active={active} work={work} group={group} item={selectedItem}
          workStatus={workStatus} videoPrefixes={videoPrefixes} proposals={proposals} artifacts={artifacts}
          autoEditSubtitleRevisionId={autoEditSubtitleRef?.itemKey === itemKey ? autoEditSubtitleRef.revisionId : null}
          revisions={revisions} runs={runs} editJobs={editJobs} editBusyJobId={editBusyJobId} editErrors={editErrors} autoExpandRemixRevisionId={autoExpandRemixRevisionId} onOpenEditJob={onOpenEditJob} onPlayEditFinished={onPlayEditFinished} onDeriveEditJob={onDeriveEditJob} simulated={simulated} feedback={feedback} playbackPositions={playbackPositions.current} buffers={buffers} onOpenSource={onOpenSource}
          feedbackSegment={feedbackSegments[itemKey]} onPickSegment={segment => setFeedbackSegments(current => ({ ...current, [itemKey]: segment }))}
          referenceErrors={referenceErrors} onEnsureRun={onEnsureRun} onOpenRun={onOpenRun}
          onConfirmReview={onConfirmReview} onAdoptPreview={onAdoptPreview} groupBusy={groupBusy} reviewBusyKeys={reviewBusyKeys}
          onRevisionLoaded={onRevisionLoaded} viewingRevision={shownRevisions[itemKey] ?? null}
          onViewingRevision={ref => setShownRevisions(current => ({ ...current, [itemKey]: ref }))}
          onContinueReview={onContinueReview} continueReconciliation={continueReconciliations[`${work.id}:${group.id}`] ?? null} continueStorageVersion={continueStorageVersion} onReconcilePendingContinue={onReconcilePendingContinue} onViewContinueProgress={onViewContinueProgress} canContinueText={canContinueText} workExecution={workExecution}
          onOpenProposals={onOpenProposals}
          queueHint={queueHint} groupComplete={groupComplete} workFinalized={workFinalized} nextPendingEntry={nextPendingEntry}
          groupUnread={groupUnread} hasGroupEntries={Boolean(groupEntries.length)} groupExcludedEditCount={groupExcludedEditItems.length} onBindChatTarget={onBindChatTarget}
          onComposeAction={onComposeAction} onPlaybackAnchorChange={onPlaybackAnchorChange}
          onApproveGroup={() => groupEntries.length && !groupUnread.length
            ? onConfirmReview(work, group, "approve", groupEntries, groupExcludedEditItems.length > 0 ? `「${group.title}」其余待审内容我都认可了（待剪辑方案将单独确认）。` : `「${group.title}」这一组我都认可了。`)
            : Promise.resolve(false)}
          onOpenItem={item => openItem(group, item, item.draft ?? item.approved)}
          onOpenGroupItem={(targetGroup, targetItem, source) => openItem(targetGroup, targetItem, source)} />
          : <div className="agent-stage-empty">{groupPicker}{workStatus.primaryRun ? "制作进行中，上方已展示当前步骤与分镜状态。" : "这里会显示 Frame 为这件作品交付的审阅内容。"}</div>}
      </section>
      {narrow ? (
        mobileDrawer !== null ? (
          <aside className="agent-review-index agent-review-index-mobile-sheet" aria-label={mobileDrawer === "materials" ? "会话参考素材" : "作品确认状态"}>
            <div className="agent-mobile-sheet-header">
              <button
                ref={mobileDrawerCloseRef}
                type="button"
                className="agent-mobile-sheet-back"
                onClick={() => closeMobileDrawer(true)}
              >
                <ArrowLeft aria-hidden="true" />返回当前稿
              </button>
              <span className="agent-mobile-sheet-summary">
                {mobileDrawer === "materials" ? `参考素材 · ${materialBatches.length} 批` : mobileItemsSummary}
              </span>
            </div>
            <div className="agent-mobile-sheet-body">
              {mobileDrawer === "materials" ? materialsSection : reviewIndexSections}
            </div>
          </aside>
        ) : (
          <nav className="agent-mobile-stage-bar" aria-label="当前作品其他内容">
            <button
              ref={mobileItemsTriggerRef}
              type="button"
              className="agent-mobile-stage-trigger"
              aria-expanded={false}
              onClick={() => openMobileDrawer("items")}
            >
              <ListChecks aria-hidden="true" />
              <span>审阅清单</span>
              <small>{mobileItemsSummary}</small>
            </button>
            {hasMaterials ? (
              <button
                ref={mobileMaterialsTriggerRef}
                type="button"
                className="agent-mobile-stage-trigger"
                aria-expanded={false}
                onClick={() => openMobileDrawer("materials")}
              >
                <FolderOpen aria-hidden="true" />
                <span>素材</span>
                <small>{materialBatches.length} 批</small>
              </button>
            ) : null}
          </nav>
        )
      ) : (
        <aside className="agent-review-index" aria-label="作品确认状态">
          {reviewIndexSections}
          {materialsSection}
        </aside>
      )}
    </div>
  </section>;
});

function ReviewItemCard({ conversationId, storageOwner, work, group, item, workStatus, videoPrefixes, proposals = [], artifacts = [], autoEditSubtitleRevisionId = null, buffers, onOpenSource, groupPicker, revisions, runs, editJobs = [], editBusyJobId = null, editErrors = {}, autoExpandRemixRevisionId = null, onOpenEditJob, onPlayEditFinished, onDeriveEditJob, simulated, feedback, active, playbackPositions,
  feedbackSegment: selectedSegment, onPickSegment, referenceErrors, onEnsureRun, onOpenRun, onConfirmReview, onAdoptPreview, groupBusy, reviewBusyKeys = [],
  viewingRevision, onViewingRevision, onRevisionLoaded, onContinueReview, continueReconciliation = null, continueStorageVersion = 0, onReconcilePendingContinue, onViewContinueProgress, canContinueText, workExecution, onOpenProposals, queueHint, groupComplete, workFinalized, nextPendingEntry, onOpenItem, onOpenGroupItem, groupUnread, hasGroupEntries, groupExcludedEditCount = 0, onApproveGroup, onBindChatTarget, onComposeAction, onPlaybackAnchorChange }: {
  conversationId: string; storageOwner?: string | undefined;
  buffers: ReviewBuffers; onOpenSource: (ref: RevisionRef) => void;
  work: Work; group: ReviewGroup; item: ReviewItem;
  workStatus: WorkStageStatusSummary;
  videoPrefixes: ReadonlyMap<string, string>;
  proposals?: Proposal[];
  artifacts?: readonly ArtifactHead[];
  autoEditSubtitleRevisionId?: string | null | undefined;
  active: boolean;
  groupPicker: ReactNode;
  playbackPositions: Map<string, number>;
  revisions: Record<string, ArtifactRevision>; runs: Run[]; simulated: boolean;
  editJobs?: readonly EditJob[];
  editBusyJobId?: string | null | undefined;
  editErrors?: Readonly<Record<string, string>> | undefined;
  autoExpandRemixRevisionId?: string | null | undefined;
  onOpenEditJob?: ((jobId: string, options?: { workId?: string; focusConfirm?: boolean }) => void) | undefined;
  onPlayEditFinished?: ((job: EditJob) => void) | undefined;
  onDeriveEditJob?: ((job: EditJob, baseVideo: RevisionRef) => Promise<EditJob | null>) | undefined;
  feedback: FeedbackDrafts; feedbackSegment: { runId: string; segmentId: string } | null | undefined;
  onPickSegment: (segment: { runId: string; segmentId: string } | null) => void;
  referenceErrors: Record<string, string>;
  onEnsureRun: (runId: string) => void; onOpenRun: (runId: string) => void;
  onConfirmReview: (
    work: Work,
    group: ReviewGroup,
    action: ReviewAction,
    entries: readonly ReviewEntry[],
    label: string,
    options?: ConfirmReviewOptions,
  ) => Promise<boolean>;
  groupBusy: boolean;
  reviewBusyKeys?: readonly string[];
  onContinueReview: (
    work: Work,
    group: ReviewGroup,
    target: ContinueReviewTarget,
    label: string,
    options?: { supersedesCommandId?: string | undefined },
  ) => Promise<boolean>;
  continueReconciliation?: ContinueReconciliationState | null | undefined;
  continueStorageVersion?: number | undefined;
  onReconcilePendingContinue?: ((workId: string, groupId: string, stored: StoredContinueCommand, force?: boolean) => void) | undefined;
  onViewContinueProgress?: ((messageId: string, requestId: string) => void) | undefined;
  canContinueText: boolean; workExecution: WorkExecutionBlockers; onOpenProposals?: ((target: { workId: string; proposalId: string }) => void) | undefined;
  queueHint: string | undefined;
  groupComplete: boolean; workFinalized: boolean; nextPendingEntry: { group: ReviewGroup; item: ReviewItem } | null; onOpenItem: (item: ReviewItem) => void;
  onOpenGroupItem?: (targetGroup: ReviewGroup, targetItem: ReviewItem, source: ContentSource | null) => void;
  groupUnread: string[]; hasGroupEntries: boolean; groupExcludedEditCount?: number; onApproveGroup: () => Promise<boolean>;
  onBindChatTarget: (target: StageChatTarget) => void;
  onComposeAction?: ((action: StageComposeAction) => void) | undefined;
  onPlaybackAnchorChange?: ((anchor: PlaybackAnchor | null) => void) | undefined;
  onAdoptPreview: AdoptPreview;
  viewingRevision: StageRevisionRef | null;
  onViewingRevision: (ref: StageRevisionRef | null) => void;
  onRevisionLoaded?: ((revision: ArtifactRevision) => void) | undefined;
}) {
  const draft = item.draft ?? item.approved;
  // 第一次阅读就保存准确引用；业务更新只用于提示，不决定用户正在看哪版。
  const draftRef = draft?.kind === "artifact_revision" ? { artifactId: draft.artifactId, revisionId: draft.revisionId } : null;
  // 正在制作的输入产物暂不绑定改稿（与独立产物「提意见」同锁）：在途版本落定后再针对新稿说话。
  const reviseTargetLocked = draftRef ? runs.some(run => !runEnded(run.state) && run.inputRevisions.some(ref => ref.artifactId === draftRef.artifactId)) : false;
  const savedFeedback = feedback.forTarget(draftRef ? { ...draftRef, workId: work.id } : null);
  const feedbackSegment = selectedSegment === undefined ? savedFeedback.target?.segment ?? null : selectedSegment;
  useEffect(() => {
    if (active && selectedSegment === undefined && savedFeedback.target?.segment) onPickSegment(savedFeedback.target.segment);
  }, [active, selectedSegment, savedFeedback.target?.segment]);
  useEffect(() => {
    if (active && draft && !viewingRevision) onViewingRevision(draft.kind === "message_text" ? draft : { artifactId: draft.artifactId, revisionId: draft.revisionId });
  }, [draft, viewingRevision, active]);
  const directMessageSource: Extract<ContentSource, { kind: "message_text" }> | null = (() => {
    if (!viewingRevision || !("messageId" in viewingRevision)) return null;
    if ("text" in viewingRevision) return viewingRevision;
    for (const candidate of [item.draft, item.approved, item.finalizedSource]) {
      if (candidate?.kind === "message_text" && candidate.messageId === viewingRevision.messageId) {
        return candidate;
      }
    }
    return null;
  })();
  const unresolvedMessageId = viewingRevision && "messageId" in viewingRevision && !directMessageSource
    ? viewingRevision.messageId
    : null;
  const [restoredApprovalMessage, setRestoredApprovalMessage] = useState<{
    messageId: string;
    status: "loading" | "found" | "missing" | "error";
    source: Extract<ContentSource, { kind: "message_text" }> | null;
  } | null>(null);
  useEffect(() => {
    if (!active || !unresolvedMessageId) return;
    if (restoredApprovalMessage?.messageId === unresolvedMessageId && restoredApprovalMessage.status !== "loading") return;
    let cancelled = false;
    setRestoredApprovalMessage({ messageId: unresolvedMessageId, status: "loading", source: null });
    void (async () => {
      try {
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        while (!cancelled) {
          const page = await agentApi.reviewApprovalHistory(work.id, group.id, item.id, cursor);
          if (cancelled) return;
          const match = page.items.find(
            entry => entry.source.kind === "message_text" && entry.source.messageId === unresolvedMessageId,
          );
          if (match && match.source.kind === "message_text") {
            setRestoredApprovalMessage({ messageId: unresolvedMessageId, status: "found", source: match.source });
            return;
          }
          if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
            setRestoredApprovalMessage({ messageId: unresolvedMessageId, status: "missing", source: null });
            return;
          }
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
        }
      } catch {
        if (!cancelled) setRestoredApprovalMessage({ messageId: unresolvedMessageId, status: "error", source: null });
      }
    })();
    return () => { cancelled = true; };
  }, [active, unresolvedMessageId, work.id, group.id, item.id]);
  const resolvedMessageSource = directMessageSource
    ?? (unresolvedMessageId && restoredApprovalMessage?.messageId === unresolvedMessageId ? restoredApprovalMessage.source : null);
  const unresolvedMessageLoading = Boolean(
    unresolvedMessageId
    && !resolvedMessageSource
    && (restoredApprovalMessage?.messageId !== unresolvedMessageId || restoredApprovalMessage.status === "loading"),
  );
  const unresolvedMessageReading = Boolean(unresolvedMessageId && !resolvedMessageSource && !unresolvedMessageLoading);
  const displayedSource: ContentSource | null = viewingRevision
    ? "artifactId" in viewingRevision
      ? { kind: "artifact_revision", ...viewingRevision, digest: "" }
      : resolvedMessageSource
    : draft;
  const read = useStageRevision(displayedSource, revisions, onRevisionLoaded, active);
  const revision = read.revision;
  const viewingOld = Boolean(draft && viewingRevision && !sourceMatchesReading(draft, viewingRevision));
  const [compareOpen, setCompareOpen] = useState(false);
  const [selectedCompareRevisionId, setSelectedCompareRevisionId] = useState<string | null>(null);
  const currentArtifactId = revision?.artifactId
    ?? (displayedSource?.kind === "artifact_revision" ? displayedSource.artifactId : null)
    ?? draftRef?.artifactId
    ?? null;
  const currentViewingRevisionId = revision?.revisionId
    ?? (displayedSource?.kind === "artifact_revision" ? displayedSource.revisionId : null);
  const artifactHead = currentArtifactId ? artifacts.find(entry => entry.id === currentArtifactId) ?? null : null;
  const defaultCompareTargetRef = viewingOld
    ? (draftRef && (!revision || draftRef.revisionId !== revision.revisionId) ? draftRef : revision?.baseRevisionId ? { artifactId: revision.artifactId, revisionId: revision.baseRevisionId } : null)
    : revision?.baseRevisionId ? { artifactId: revision.artifactId, revisionId: revision.baseRevisionId } : null;
  const compareVersionOptions = useMemo<CompareVersionOption[]>(() => {
    if (!currentArtifactId) return [];
    const candidates = new Map<string, {
      revisionId: string;
      revisionNumber: number | null;
      createdAt: string | null;
      titleHint: string | null;
      orderHint: number;
    }>();
    let order = 0;
    const upsert = (
      revisionId: string,
      patch: { revisionNumber?: number | null; createdAt?: string | null; titleHint?: string | null },
    ) => {
      const existing = candidates.get(revisionId);
      if (!existing) {
        candidates.set(revisionId, {
          revisionId,
          revisionNumber: patch.revisionNumber ?? null,
          createdAt: patch.createdAt ?? null,
          titleHint: patch.titleHint ?? null,
          orderHint: order++,
        });
        return;
      }
      if (existing.revisionNumber == null && patch.revisionNumber != null) existing.revisionNumber = patch.revisionNumber;
      if (!existing.createdAt && patch.createdAt) existing.createdAt = patch.createdAt;
      if (!existing.titleHint && patch.titleHint) existing.titleHint = patch.titleHint;
    };

    // 1) 从已知修订缓存收集全部版本与已知父修订（不触发多余网络请求）。
    const loadedForArtifact: ArtifactRevision[] = [];
    for (const rev of Object.values(revisions)) {
      if (rev.artifactId === currentArtifactId) loadedForArtifact.push(rev);
    }
    if (revision && revision.artifactId === currentArtifactId && !revisions[`${revision.artifactId}:${revision.revisionId}`]) {
      loadedForArtifact.push(revision);
    }
    for (const rev of loadedForArtifact) {
      upsert(rev.revisionId, { revisionNumber: rev.revisionNumber, createdAt: rev.createdAt });
      if (rev.baseRevisionId) {
        upsert(rev.baseRevisionId, {
          revisionNumber: rev.revisionNumber === 2 ? 1 : null,
        });
      }
    }

    // 2) 从同一产物的制作记录收集历史输出修订；若条目数与 head.revisionNumber 严格一致则按时间升序精确映射 v1..vN。
    const matchingRuns = runs
      .filter(run => run.outputRevisions.some(out => out.artifactId === currentArtifactId))
      .sort((a, b) => (a.createdAt || a.updatedAt).localeCompare(b.createdAt || b.updatedAt) || a.id.localeCompare(b.id));
    const uniqueRunOutputs: Array<{ revisionId: string; createdAt: string; title: string }> = [];
    const seenRunRevIds = new Set<string>();
    for (const run of matchingRuns) {
      for (const out of run.outputRevisions) {
        if (out.artifactId !== currentArtifactId || seenRunRevIds.has(out.revisionId)) continue;
        seenRunRevIds.add(out.revisionId);
        uniqueRunOutputs.push({ revisionId: out.revisionId, createdAt: run.updatedAt || run.createdAt, title: run.title });
      }
    }
    const maxKnownVersion = Math.max(
      artifactHead?.revisionNumber ?? 0,
      ...loadedForArtifact.map(rev => rev.revisionNumber),
    );
    const exactRunNumbering = maxKnownVersion >= 2 && uniqueRunOutputs.length === maxKnownVersion;
    uniqueRunOutputs.forEach((entry, index) => {
      upsert(entry.revisionId, {
        revisionNumber: exactRunNumbering ? index + 1 : null,
        createdAt: entry.createdAt,
        titleHint: entry.title,
      });
    });

    // 3) 补齐草稿、已认可、已定稿及默认对比引用。
    const itemRefs = [item.draft, item.approved, item.finalizedSource];
    for (const src of itemRefs) {
      if (src?.kind === "artifact_revision" && src.artifactId === currentArtifactId) {
        upsert(src.revisionId, {
          revisionNumber: artifactHead && artifactHead.revisionId === src.revisionId ? artifactHead.revisionNumber : null,
        });
      }
    }
    if (defaultCompareTargetRef && defaultCompareTargetRef.artifactId === currentArtifactId) {
      upsert(defaultCompareTargetRef.revisionId, {});
    }

    // 4) 排除当前查看侧并按版本倒序生成清晰选项文案。
    const approvedRevId = item.approved?.kind === "artifact_revision" && item.approved.artifactId === currentArtifactId
      ? item.approved.revisionId : null;
    const finalizedRevId = item.finalizedSource?.kind === "artifact_revision" && item.finalizedSource.artifactId === currentArtifactId
      ? item.finalizedSource.revisionId : null;

    return [...candidates.values()]
      .filter(entry => entry.revisionId !== currentViewingRevisionId)
      .sort((a, b) => {
        if (a.revisionNumber != null && b.revisionNumber != null && a.revisionNumber !== b.revisionNumber) {
          return b.revisionNumber - a.revisionNumber;
        }
        if (a.revisionNumber != null && b.revisionNumber == null) return -1;
        if (a.revisionNumber == null && b.revisionNumber != null) return 1;
        if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
        return b.orderHint - a.orderHint;
      })
      .map(entry => {
        const roleTag = draftRef && entry.revisionId === draftRef.revisionId
          ? "当前最新"
          : revision?.baseRevisionId && entry.revisionId === revision.baseRevisionId
            ? "上一版"
            : finalizedRevId && entry.revisionId === finalizedRevId
              ? "已定稿"
              : approvedRevId && entry.revisionId === approvedRevId
                ? "已认可"
                : null;
        const versionPart = entry.revisionNumber != null
          ? `v${entry.revisionNumber}`
          : (roleTag ? "" : (entry.titleHint || "历史版本"));
        const tagPart = roleTag ? (versionPart ? `（${roleTag}）` : roleTag) : "";
        const timePart = formatCompareHourMinute(entry.createdAt);
        const label = `${versionPart}${tagPart}${timePart ? ` · ${timePart}` : ""}`;
        return {
          artifactId: currentArtifactId,
          revisionId: entry.revisionId,
          revisionNumber: entry.revisionNumber,
          createdAt: entry.createdAt,
          roleTag,
          label,
        };
      });
  }, [currentArtifactId, currentViewingRevisionId, revisions, revision, runs, artifactHead, item.draft, item.approved, item.finalizedSource, draftRef, defaultCompareTargetRef]);
  const selectedCompareOption = selectedCompareRevisionId
    ? compareVersionOptions.find(option => option.revisionId === selectedCompareRevisionId) ?? null
    : null;
  const compareTargetRef: RevisionRef | null = selectedCompareOption
    ? { artifactId: selectedCompareOption.artifactId, revisionId: selectedCompareOption.revisionId }
    : defaultCompareTargetRef
      ?? (compareVersionOptions[0] ? { artifactId: compareVersionOptions[0].artifactId, revisionId: compareVersionOptions[0].revisionId } : null);
  const compareAgainstLatest = Boolean(viewingOld && draftRef && compareTargetRef?.revisionId === draftRef.revisionId);
  const compareAgainstDirectBase = Boolean(revision?.baseRevisionId && compareTargetRef?.revisionId === revision.baseRevisionId);
  const compareRoleLabel = compareAgainstLatest ? "当前最新" : compareAgainstDirectBase ? "上一版" : "对比版";
  const compareSource = compareOpen && compareTargetRef ? compareTargetRef : null;
  const previous = useStageRevision(compareSource, revisions, onRevisionLoaded, active);
  const latestDraftRevision = draftRef ? revisions[`${draftRef.artifactId}:${draftRef.revisionId}`] ?? null : null;
  const playbackTime = useRef(0);
  const playbackPausedRef = useRef(false);
  const suppressedPauseRevisionRef = useRef<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const onPlaybackAnchorChangeRef = useRef(onPlaybackAnchorChange);
  onPlaybackAnchorChangeRef.current = onPlaybackAnchorChange;
  const prevPlaybackKeyRef = useRef("");
  const [playbackUiSec, setPlaybackUiSec] = useState<number | null>(null);
  const [measuredMedia, setMeasuredMedia] = useState<{ revisionId: string; width: number; height: number; durationSec: number | null } | null>(null);
  const updateMeasuredMedia = useCallback(
    (targetRevisionId: string | undefined, dims: { width: number; height: number; durationSec: number | null }) => {
      if (!targetRevisionId) return;
      setMeasuredMedia(prev =>
        prev
        && prev.revisionId === targetRevisionId
        && prev.width === dims.width
        && prev.height === dims.height
        && prev.durationSec === dims.durationSec
          ? prev
          : { revisionId: targetRevisionId, width: dims.width, height: dims.height, durationSec: dims.durationSec },
      );
    },
    [],
  );
  const previousRevisionIdForDims = previous.revision?.revisionId;
  const currentRevisionIdForDims = revision?.revisionId;
  const handlePreviousDimensionsChange = useCallback(
    (dims: { width: number; height: number; durationSec: number | null }) => {
      updateMeasuredMedia(previousRevisionIdForDims, dims);
    },
    [previousRevisionIdForDims, updateMeasuredMedia],
  );
  const handleCurrentDimensionsChange = useCallback(
    (dims: { width: number; height: number; durationSec: number | null }) => {
      updateMeasuredMedia(currentRevisionIdForDims, dims);
    },
    [currentRevisionIdForDims, updateMeasuredMedia],
  );
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const [, setSubtitleBufferTick] = useState(0);
  const [coApprovalBusy, setCoApprovalBusy] = useState(false);
  const [coApprovalNotice, setCoApprovalNotice] = useState("");
  const [step2Recovery, setStep2Recovery] = useState<{
    workId: string;
    groupId: string;
    itemId: string;
    artifactId: string;
    revisionId: string;
    revisionNumber: number;
    itemLabel: string;
    voiceLabel: string;
    voiceVersion: number;
  } | null>(null);
  const playbackKey = revision ? `${revision.artifactId}:${revision.revisionId}` : "";
  const feedbackInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setCompareOpen(false);
    setSelectedCompareRevisionId(null);
    setRestoreError("");
    setCoApprovalNotice("");
    setStep2Recovery(null);
    playbackPausedRef.current = false;
    suppressedPauseRevisionRef.current = null;
    if (prevPlaybackKeyRef.current && prevPlaybackKeyRef.current !== playbackKey) {
      onPlaybackAnchorChangeRef.current?.(null);
    }
    prevPlaybackKeyRef.current = playbackKey;
    const savedTime = playbackPositions.get(playbackKey) ?? 0;
    playbackTime.current = savedTime;
    setPlaybackUiSec(savedTime > 0 ? savedTime : null);
  }, [playbackKey, playbackPositions]);
  useEffect(() => () => {
    onPlaybackAnchorChangeRef.current?.(null);
  }, []);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const feedbackTrigger = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDetailsElement>(null);
  const closeMoreMenu = () => { if (moreMenuRef.current) moreMenuRef.current.open = false; };
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const menu = moreMenuRef.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && moreMenuRef.current?.open) {
        event.stopPropagation();
        moreMenuRef.current.open = false;
        moreMenuRef.current.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  const onToggleFeedback = () => { setFeedbackOpen(true); requestAnimationFrame(() => feedbackInput.current?.focus()); };
  const closeFeedback = () => { setFeedbackOpen(false); feedbackTrigger.current?.focus(); };
  const [previousSelected, setPreviousSelected] = useState(false);
  const [comparePreload, setComparePreload] = useState<{ current: "none" | "metadata"; previous: "none" | "metadata" }>({ current: "none", previous: "none" });
  const currentStage = useRef<HTMLElement>(null);
  const switchAt = useRef<{ time: number; playing: boolean; older: boolean } | null>(null);
  useEffect(() => { setPreviousSelected(false); setComparePreload({ current: "none", previous: "none" }); switchAt.current = null; }, [playbackKey]);
  const mediaKind = (r: ArtifactRevision | null | undefined) => r?.content.format === "media" ? r.content.mimeType.split("/")[0] : null;
  const kind = mediaKind(revision);
  const synced = compareOpen && !revision?.archivedAt && !previous.revision?.archivedAt && (kind === "audio" || kind === "video") && kind === mediaKind(previous.revision);
  // 音视频切换到尚未缓存的同产物历史版本时，请求在途期间保持单栏播放器布局，
  // 避免短暂切换为 .agent-version-comparison 双列 Grid 造成闪烁重排。
  const sameArtifactMediaCompareLoading = Boolean(
    compareOpen
    && !revision?.archivedAt
    && (kind === "audio" || kind === "video")
    && compareTargetRef
    && compareTargetRef.artifactId === revision?.artifactId
    && !previous.revision
    && !previous.error,
  );
  const showSplitComparison = compareOpen && !synced && !sameArtifactMediaCompareLoading;
  const hearingPrevious = synced && previousSelected;
  // UIUX-04 对比两版的可证差异：时长来自契约修订（上一版未加载时没有 metadata，不用播放器取值）；
  // runId 沿用 viewingRunId 的双重解析，双方都为 null 视为同源，不误报。
  const cutDurationOf = (r: ArtifactRevision | null | undefined) => r?.content.format === "media" ? r.content.durationMs : null;
  const cutDurationLabel = (r: ArtifactRevision | null | undefined) => { const ms = cutDurationOf(r); return ms == null ? "时长未知" : mediaDuration(ms); };
  const cutRunIdOf = (r: ArtifactRevision | null | undefined) => r?.runId ?? r?.creationBinding?.runId ?? null;
  const currentDurationMs = cutDurationOf(revision), previousDurationMs = cutDurationOf(previous.revision);
  const cutDurationDiff = synced && currentDurationMs != null && previousDurationMs != null && Math.abs(currentDurationMs - previousDurationMs) >= 100;
  const cutRunDiff = synced && cutRunIdOf(revision) !== cutRunIdOf(previous.revision);
  const shown = hearingPrevious ? previous.revision : revision;
  const cutPlayer = (older: boolean) => currentStage.current?.querySelector<HTMLMediaElement>(
    older ? '[data-cut="previous"] :is(video,audio)' : '[data-cut="current"] :is(video,audio)');
  const restoreCut = (player: HTMLMediaElement, position: { time: number; playing: boolean }) => {
    const time = Number.isFinite(player.duration) ? Math.min(position.time, player.duration) : position.time;
    if (Number.isFinite(time) && Math.abs(player.currentTime - time) > 0.001) player.currentTime = time;
    if (position.playing) void player.play().catch(() => { /* 浏览器要求手势时保留原生播放键。 */ });
  };
  const switchCut = (older: boolean) => {
    const from = cutPlayer(!older), to = cutPlayer(older);
    if (from && to) {
      const position = { time: from.currentTime, playing: !from.paused, older };
      if (position.playing) {
        // 对照切换由程序暂停切出侧，不能误记为用户的暂停引用，避免新旧版串位。
        suppressedPauseRevisionRef.current = (older ? revision?.revisionId : previous.revision?.revisionId) ?? null;
        from.pause();
      }
      if (to.readyState >= 1) { switchAt.current = null; restoreCut(to, position); }
      else {
        switchAt.current = position;
        // 明确切版后才按声明式状态请求元数据，避免隐藏节点未绑定 src 时与 IntersectionObserver 竞态。
        setComparePreload(current => older
          ? (current.previous === "metadata" ? current : { ...current, previous: "metadata" })
          : (current.current === "metadata" ? current : { ...current, current: "metadata" }));
      }
    }
    playbackPausedRef.current = false;
    onPlaybackAnchorChangeRef.current?.(null);
    setPreviousSelected(older);
  };
  const handleSelectCompareVersion = (nextRevisionId: string) => {
    if (!nextRevisionId || nextRevisionId === currentViewingRevisionId) return;
    if (hearingPrevious) switchCut(false);
    setComparePreload(current => ({ ...current, previous: "none" }));
    switchAt.current = null;
    setSelectedCompareRevisionId(nextRevisionId);
  };
  const [approvalSettling, setApprovalSettling] = useState(false);
  const approvalCompletedAt = useRef(-Infinity);
  const approvalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (approvalTimer.current) clearTimeout(approvalTimer.current); }, []);
  const draftApproved = sameSource(item.approved, draft);
  const pendingEditJob = matchPendingEditPlan(work, item, editJobs);
  const boundEditJob = work.editJobId && draftRef
    ? editJobs.find(job => job.id === work.editJobId && job.workId === work.id && job.decision?.plan.artifactId === draftRef.artifactId) ?? null
    : null;
  const boundEditRun = boundEditJob?.runId ? runs.find(run => run.id === boundEditJob.runId) ?? null : null;
  const displayRevision = revision
    && revision.content.format === "markdown"
    && boundEditJob?.decision
    && boundEditJob.decision.plan.artifactId === revision.artifactId
    && boundEditJob.decision.plan.revisionId === revision.revisionId
    ? {
        ...revision,
        content: {
          ...revision.content,
          text: formatFrozenPlanMarkdown(revision.content.text, boundEditJob, boundEditJob.decision),
        },
      }
    : revision;
  // 定稿是独立于认可的动作：只有确认表里真实 finalize_video 记录指向的版本才算已定稿，
  // 已认可的视频在新版草稿出现后回到待认可，也不继承旧版定稿。
  const finalizedCurrent = item.role === "video" && sameSource(item.finalizedSource, draft);
  // 所看视频修订决定阅读身份（E1）：整片、片段条、片段针对与制作记录同属该修订的 run。
  const isVideo = item.role === "video";
  const viewingRunId = isVideo ? shown?.runId ?? shown?.creationBinding?.runId ?? null : null;
  const viewingRunLoaded = viewingRunId == null || runs.some(run => run.id === viewingRunId);
  // 回调身份不进依赖：父级每次渲染都会换新箭头，进了依赖会让补读 effect 反复触发。
  const ensureRunRef = useRef(onEnsureRun);
  ensureRunRef.current = onEnsureRun;
  useEffect(() => {
    if (active) return;
    currentStage.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach(media => {
      if (!media.paused) media.pause();
    });
  }, [active]);
  useEffect(() => {
    // 所看 run 不在已加载列表时按 ID 补读进父级会话缓存；失败一次后等用户手动重试，不自动循环。
    if (!active || !viewingRunId || viewingRunLoaded || referenceErrors[`run:${viewingRunId}`]) return;
    ensureRunRef.current(viewingRunId);
  }, [viewingRunId, viewingRunLoaded, referenceErrors, active]);
  const videoRun = viewingRunId ? runs.find(run => run.id === viewingRunId) ?? null : null;
  const segments = isVideo ? videoRun?.segments ?? [] : [];
  // 正在针对的片段按 runId+segmentId 找回标题与序号，不依赖当前停在哪个组。
  const feedbackSegmentRun = feedbackSegment ? runs.find(run => run.id === feedbackSegment.runId) ?? null : null;
  const feedbackSegmentIndex = feedbackSegmentRun && feedbackSegment
    ? feedbackSegmentRun.segments.findIndex(target => target.segmentId === feedbackSegment.segmentId) : -1;
  const feedbackSegmentTitle = feedbackSegmentIndex >= 0 ? feedbackSegmentRun!.segments[feedbackSegmentIndex]!.title : null;
  // 片段意见的主目标是该事项当前稿（E1）：旧画面上仍可记录意见；
  // 整稿意见在旧稿上维持只读，不放开旧稿认可。
  const feedbackTarget = displayedSource?.kind === "artifact_revision"
    ? { artifactId: displayedSource.artifactId, revisionId: displayedSource.revisionId, workId: work.id } : null;
  const segmentLive = feedbackSegment != null && draftRef != null;
  const feedbackSubmitTarget = feedbackSegment && draftRef
    ? { artifactId: draftRef.artifactId, revisionId: draftRef.revisionId, workId: work.id, segment: feedbackSegment }
    : feedbackTarget;
  const { text: feedbackText, saved: feedbackSaved, busy: feedbackBusy } = feedback.forTarget(feedbackSubmitTarget);
  const pickFeedbackSegment = (segment: { runId: string; segmentId: string } | null) => {
    const target = segment && draftRef ? { ...draftRef, workId: work.id, segment } : feedbackTarget;
    if (target) feedback.edit(target, feedbackText);
    onPickSegment(segment);
  };
  const feedbackReadOnly = viewingOld && !segmentLive;
  // 事项草稿前进时，同一打开的片段意见把未发送文字带到新稿键（E1）：仅同事项同片段，
  // 不跨事项、不动整稿意见；已提交的意见不在草稿里，自然不迁移。
  const carriedFeedbackRef = useRef<{ artifactId: string; revisionId: string; segment: { runId: string; segmentId: string } } | null>(null);
  useEffect(() => {
    const revisionId = draftRef?.revisionId ?? null;
    const prior = carriedFeedbackRef.current;
    carriedFeedbackRef.current = draftRef && feedbackSegment ? { artifactId: draftRef.artifactId, revisionId: draftRef.revisionId, segment: feedbackSegment } : null;
    if (!draftRef || !revisionId || !feedbackSegment || !prior
      || (prior.artifactId === draftRef.artifactId && prior.revisionId === revisionId)
      || prior.segment.runId !== feedbackSegment.runId || prior.segment.segmentId !== feedbackSegment.segmentId) return;
    feedback.carryForward(
      { artifactId: prior.artifactId, revisionId: prior.revisionId, workId: work.id, segment: prior.segment },
      { artifactId: draftRef.artifactId, revisionId, workId: work.id, segment: feedbackSegment });
  }, [draftRef?.artifactId, draftRef?.revisionId, feedbackSegment, feedback, work]);
  const statusLabel = viewingOld ? feedbackSegment ? "历史片段" : "历史版本 · 只读" : !draft ? (item.approved ? "已认可" : "等待产出")
    : item.role === "video" ? finalizedCurrent ? "已定稿"
      : draftApproved ? "已认可，可定稿"
      : item.approved ? "新稿待确认" : "待认可"
    : draftApproved ? "已认可"
    : item.approved ? "新稿待确认" : "待认可";
  const confirmEntry = draft ? [{ itemId: item.id, source: contentSubjectInput(draft) }] : null;
  const currentRead = !viewingOld && !hearingPrevious && (draft?.kind === "message_text" || Boolean(revision));
  const confirmItem = async (action: ReviewAction, label: string, options?: ConfirmReviewOptions) => {
    if (!currentRead || !confirmEntry || approvalSettling) return;
    if (action === "approve_and_continue" && (!draft || !sameSource(item.draft, draft))) return;
    setApprovalSettling(true);
    const success = await onConfirmReview(work, group, action, confirmEntry, label, options);
    if (!success) { setApprovalSettling(false); return; }
    // 同一连击不能跨越“认可 → 继续”两个不同动作，键盘长按也不能连发。
    approvalCompletedAt.current = performance.now();
    approvalTimer.current = setTimeout(() => setApprovalSettling(false), 500);
  };
  const videoPrefix = videoPrefixes.get(`${group.id}:${item.id}`) ?? null;
  const itemDisplayLabel = formatReviewItemDisplayLabel(item, videoPrefix);
  // UIUX-08 成片已认可未定稿时，底部原位始终以「定稿并入库」为主操作（不再在旁边堆泛「继续下一步」，
  // 也不受 nextIntent 干扰降级）。修订未载入时按钮禁用，可访问名回退为不带版本号的写法。
  const canFinalize = draft != null && item.role === "video" && draftApproved && !finalizedCurrent && !viewingOld && !hearingPrevious;
  const finalizeEntry = canFinalize ? <button type="button"
    className="agent-stage-primary agent-stage-finalize"
    disabled={groupBusy || approvalSettling || !currentRead}
    aria-label={revision
      ? (videoPrefix ? `以 ${videoPrefix} v${revision.revisionNumber} 定稿并入库 · ${item.label}` : `以 v${revision.revisionNumber} 定稿并入库 · ${item.label}`)
      : `以当前版定稿并入库 · ${itemDisplayLabel}`}
    onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
    onClick={event => { if (event.detail < 2 && !approvalSettling && performance.now() - approvalCompletedAt.current >= 500) void confirmItem("finalize_video", `以这版「${item.label}」定稿。`); }}>{revision ? (videoPrefix ? `以 ${videoPrefix} v${revision.revisionNumber} 定稿并入库` : `以 v${revision.revisionNumber} 定稿并入库`) : (videoPrefix ? `以 ${videoPrefix} 定稿并入库` : "定稿并入库")}</button> : null;

  const feedbackVersionTag = revision && !item.label.includes(`v${revision.revisionNumber}`) ? ` v${revision.revisionNumber}` : "";
  const shownRunId = shown?.runId ?? shown?.creationBinding?.runId ?? null;
  const shownRun = shownRunId ? runs.find(run => run.id === shownRunId) ?? null : null;
  const shownProposalId = shownRun?.origin.kind === "proposal" ? shownRun.origin.proposalId : null;
  const shownProposal = shownProposalId
    ? proposals.find(proposal => proposal.id === shownProposalId) ?? null
    : null;
  const deliveryFacts = describeDeliveryFacts(shown, {
    run: shownRun ?? videoRun ?? boundEditRun,
    proposal: shownProposal,
    revisions,
    measured: shown && measuredMedia?.revisionId === shown.revisionId ? measuredMedia : null,
  });
  const baseRevisions = useMemo(() => {
    if (!read.revision) return revisions;
    const key = `${read.revision.artifactId}:${read.revision.revisionId}`;
    return revisions[key] ? revisions : { ...revisions, [key]: read.revision };
  }, [revisions, read.revision]);
  const initialTtsPair = findCoSourcedTtsPair({
    work,
    currentGroup: group,
    currentItem: item,
    revisions: baseRevisions,
    buffers,
    viewingOld,
    hearingPrevious,
  });
  const counterpartRead = useStageRevision(
    initialTtsPair.kind === "loading" ? initialTtsPair.counterpartRef : null,
    baseRevisions,
    onRevisionLoaded,
    active,
  );
  const effectiveRevisions = useMemo(() => {
    if (!counterpartRead.revision) return baseRevisions;
    const key = `${counterpartRead.revision.artifactId}:${counterpartRead.revision.revisionId}`;
    return baseRevisions[key] ? baseRevisions : { ...baseRevisions, [key]: counterpartRead.revision };
  }, [baseRevisions, counterpartRead.revision]);
  const ttsPair = initialTtsPair.kind === "loading" && counterpartRead.revision
    ? findCoSourcedTtsPair({
        work,
        currentGroup: group,
        currentItem: item,
        revisions: effectiveRevisions,
        buffers,
        viewingOld,
        hearingPrevious,
      })
    : initialTtsPair;

  const reportPlayback = (targetRev: ArtifactRevision | null | undefined, state: MediaPlaybackState) => {
    if (!targetRev) return;
    if (state.event === "pause") {
      if (suppressedPauseRevisionRef.current === targetRev.revisionId) {
        suppressedPauseRevisionRef.current = null;
        return;
      }
      if (!activeRef.current) return;
    } else if (state.event === "play" && suppressedPauseRevisionRef.current === targetRev.revisionId) {
      suppressedPauseRevisionRef.current = null;
    }
    setPlaybackUiSec(state.currentTime);
    const nextExplicitPaused = state.event === "pause"
      ? true
      : state.event === "play"
        ? false
        : state.event === "seeked" && state.paused
          ? true
          : playbackPausedRef.current;
    playbackPausedRef.current = nextExplicitPaused;
    if (!onPlaybackAnchorChange) return;
    const isCurrent = Boolean(draftRef && targetRev.artifactId === draftRef.artifactId && targetRev.revisionId === draftRef.revisionId);
    const revMediaKind = mediaKind(targetRev);
    onPlaybackAnchorChange({
      workId: work.id,
      workTitle: work.title,
      artifactId: targetRev.artifactId,
      revisionId: targetRev.revisionId,
      revisionNumber: targetRev.revisionNumber,
      label: item.label,
      role: item.role,
      runId: cutRunIdOf(targetRev),
      mediaDurationMs: cutDurationOf(targetRev),
      mediaKind: revMediaKind === "video" ? "video" : revMediaKind === "audio" ? "audio" : null,
      currentTimeSec: state.currentTime,
      durationSec: state.duration,
      paused: state.paused,
      explicitlyPaused: nextExplicitPaused && state.paused,
      isCurrentDraft: isCurrent,
      updatedAt: Date.now(),
    });
  };

  const restoreTargetRevision = viewingOld && revision
    ? revision
    : hearingPrevious && previous.revision
      ? previous.revision
      : null;

  const handleRestoreVersion = async () => {
    if (!restoreTargetRevision || restoreBusy) return;
    setRestoreError("");
    if (restoreTargetRevision.content.format === "subtitles" && draftRef && latestDraftRevision && !latestDraftRevision.archivedAt) {
      setRestoreBusy(true);
      try {
        const receipt = await agentApi.saveSubtitleRevision(draftRef.artifactId, {
          commandId: agentApi.newCommandId(),
          expectedRevision: latestDraftRevision.revisionNumber,
          baseRevisionId: latestDraftRevision.revisionId,
          stylePreset: restoreTargetRevision.content.stylePreset,
          cues: restoreTargetRevision.content.cues,
        });
        onViewingRevision(receipt.artifact);
      } catch (error) {
        setRestoreError(error instanceof Error ? error.message : "恢复字幕版本失败，请重试。");
      } finally {
        setRestoreBusy(false);
      }
      return;
    }
    onComposeAction?.(buildNaturalChatAction({
      kind: "restore_version",
      workTitle: work.title,
      workId: work.id,
      itemLabel: item.label,
      targetVersionNumber: restoreTargetRevision.revisionNumber,
      latestVersionNumber: latestDraftRevision?.revisionNumber ?? null,
      latestDraftRef: draftRef,
    }));
  };

  const handleCoApproveTts = async () => {
    if (coApprovalBusy || groupBusy || approvalSettling) return;
    setCoApprovalNotice("");
    // 核准最新修订与同源条件，避免打开后字幕或配音更新导致错认旧版。
    const fresh = findCoSourcedTtsPair({
      work,
      currentGroup: group,
      currentItem: item,
      revisions: effectiveRevisions,
      buffers,
      viewingOld,
      hearingPrevious,
    });
    if (fresh.kind !== "paired") {
      setCoApprovalNotice(fresh.kind === "blocked" ? fresh.reason : "配音或字幕修订已变更，请重新核对后再确认。");
      return;
    }
    const voiceRevNum = fresh.voice.revision.revisionNumber;
    const subRevNum = fresh.subtitle.revision.revisionNumber;
    setCoApprovalBusy(true);
    setApprovalSettling(true);
    try {
      if (fresh.sameGroup) {
        const entries: ReviewEntry[] = [];
        if (!fresh.voiceApproved) entries.push({ itemId: fresh.voice.item.id, source: contentSubjectInput(fresh.voice.draft) });
        if (!fresh.subtitleApproved) entries.push({ itemId: fresh.subtitle.item.id, source: contentSubjectInput(fresh.subtitle.draft) });
        if (!entries.length) return;
        const ok = await onConfirmReview(
          work,
          fresh.voice.group,
          "approve",
          entries,
          `同时认可「${fresh.voice.item.label}」v${voiceRevNum} 与同源字幕「${fresh.subtitle.item.label}」v${subRevNum}。`,
        );
        if (!ok) {
          setCoApprovalNotice("联合认可未完成，请重试。");
          setApprovalSettling(false);
          return;
        }
        setStep2Recovery(null);
        approvalCompletedAt.current = performance.now();
        approvalTimer.current = setTimeout(() => setApprovalSettling(false), 500);
        return;
      }

      // 跨组明确串行：先认配音，再认完全同源字幕；第二步失败保留可恢复重试入口。
      if (!fresh.voiceApproved) {
        const step1Ok = await onConfirmReview(
          work,
          fresh.voice.group,
          "approve",
          [{ itemId: fresh.voice.item.id, source: contentSubjectInput(fresh.voice.draft) }],
          `认可「${fresh.voice.item.label}」v${voiceRevNum}（同源配音与字幕确认第 1 步）。`,
        );
        if (!step1Ok) {
          setCoApprovalNotice("第 1 步（配音认可）未完成，字幕尚未提交，可重试。");
          setApprovalSettling(false);
          return;
        }
      }

      if (!fresh.subtitleApproved) {
        const step2Ok = await onConfirmReview(
          work,
          fresh.subtitle.group,
          "approve",
          [{ itemId: fresh.subtitle.item.id, source: contentSubjectInput(fresh.subtitle.draft) }],
          `认可同源字幕「${fresh.subtitle.item.label}」v${subRevNum}（同源配音与字幕确认第 2 步）。`,
        );
        if (!step2Ok) {
          setStep2Recovery({
            workId: work.id,
            groupId: fresh.subtitle.group.id,
            itemId: fresh.subtitle.item.id,
            artifactId: fresh.subtitle.draft.artifactId,
            revisionId: fresh.subtitle.draft.revisionId,
            revisionNumber: subRevNum,
            itemLabel: fresh.subtitle.item.label,
            voiceLabel: fresh.voice.item.label,
            voiceVersion: voiceRevNum,
          });
          setApprovalSettling(false);
          return;
        }
      }
      setStep2Recovery(null);
      approvalCompletedAt.current = performance.now();
      approvalTimer.current = setTimeout(() => setApprovalSettling(false), 500);
    } finally {
      setCoApprovalBusy(false);
    }
  };

  const handleRetryStep2Subtitle = async () => {
    if (!step2Recovery || coApprovalBusy) return;
    setCoApprovalNotice("");
    const targetGroup = work.reviewGroups.find(candidate => candidate.id === step2Recovery.groupId);
    const targetItem = targetGroup?.items.find(candidate => candidate.id === step2Recovery.itemId);
    if (
      !targetGroup
      || !targetItem
      || targetItem.draft?.kind !== "artifact_revision"
      || targetItem.draft.artifactId !== step2Recovery.artifactId
      || targetItem.draft.revisionId !== step2Recovery.revisionId
    ) {
      setStep2Recovery(null);
      setCoApprovalNotice("同源字幕已有更新修订，已取消旧版重试，请重新核对最新字幕。");
      return;
    }
    setCoApprovalBusy(true);
    try {
      const ok = await onConfirmReview(
        work,
        targetGroup,
        "approve",
        [{ itemId: targetItem.id, source: contentSubjectInput(targetItem.draft) }],
        `重试认可同源字幕「${targetItem.label}」v${step2Recovery.revisionNumber}。`,
      );
      if (ok) {
        setStep2Recovery(null);
        setCoApprovalNotice(`同源字幕「${targetItem.label}」v${step2Recovery.revisionNumber} 已补充认可。`);
      } else {
        setCoApprovalNotice("同源字幕认可仍未完成，可再次重试或前往字幕项单独确认。");
      }
    } finally {
      setCoApprovalBusy(false);
    }
  };

  const canCompare = Boolean(compareTargetRef);
  const shownIsCurrentDraft = Boolean(shown && draftRef && shown.artifactId === draftRef.artifactId && shown.revisionId === draftRef.revisionId);
  const shownMedia = shown?.content.format === "media" ? shown.content : null;
  const activeTimeSec = (kind === "video" || kind === "audio") && playbackUiSec !== null ? playbackUiSec : null;
  const canReplaceMaterial = Boolean(onComposeAction && shown && shownMedia && !shown.archivedAt);
  const shownIsFlowOriginal = Boolean(
    shown && (item.role === "clip" || (shownRun ? isFlowOriginalsRunForWork(shownRun, shownProposal) : false)),
  );
  // 原片动作只对原片显示；已渲染成片（如 v2）、自动剪合在途/已提交或要求已变更时不重复堆“按原目标剪合”。
  const canCutToGoalFromItem = Boolean(
    onComposeAction
    && shown
    && shownIsFlowOriginal
    && canManualCutToOriginalGoal(workStatus.autoEdit, workStatus.autoEditReason),
  );
  const canTopDirectDownload = Boolean(shown && shownMedia && !shown.archivedAt);
  const hasVideoExportBar = Boolean(
    shownMedia?.mimeType.startsWith("video/")
    && (shownMedia.subtitles || shown?.runId || shown?.creationBinding?.projectRevision || shown?.creationBinding?.projectRevisions?.length),
  );
  const topDirectDownloadLabel = !shownMedia
    ? ""
    : hasVideoExportBar
      ? (shownMedia.mimeType === "video/mp4" ? "下载 MP4 成片" : "下载原始文件")
      : "下载文件";
  const topDirectDownloadFile = shown && shownMedia
    ? revisionFileName(shownMedia.upload?.fileName ?? work.title ?? "Frame", shown, shownMedia.mimeType)
    : undefined;

  const sameWorkBusy = Boolean(
    workExecution.activeRun
    || workExecution.autoEditActive
    || workExecution.runningEdit
    || workExecution.readyEdit
    || workExecution.readyProposal
    || workExecution.requestState,
  );
  const nextPendingEditJob = nextPendingEntry ? matchPendingEditPlan(work, nextPendingEntry.item, editJobs) : null;
  const intermediateRoleObject = CONTINUABLE_INTERMEDIATE_ROLE_OBJECT[item.role] ?? null;
  const hasDownstream = intermediateRoleObject
    ? hasMoreDownstreamArtifact(work, group, item, latestDraftRevision ?? revision, effectiveRevisions, runs, editJobs)
    : true;
  const canOfferIntermediateContinue = Boolean(
    draft != null
    && draftApproved
    && !viewingOld
    && !hearingPrevious
    && !pendingEditJob
    && !finalizedCurrent
    && !canFinalize
    && !nextPendingEntry
    && groupComplete
    && !workFinalized
    && !sameWorkBusy
    && intermediateRoleObject
    && !hasDownstream,
  );
  const openNextPending = () => {
    if (!nextPendingEntry) return;
    if (onOpenGroupItem) {
      onOpenGroupItem(nextPendingEntry.group, nextPendingEntry.item, nextPendingEntry.item.draft ?? nextPendingEntry.item.approved);
    } else {
      onOpenItem(nextPendingEntry.item);
    }
  };
  const nextPendingAction: ReactNode = nextPendingEntry
    ? nextPendingEditJob && onOpenEditJob
      ? <button type="button" className="agent-stage-primary" disabled={groupBusy || approvalSettling}
          onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
          onClick={event => { if (event.detail < 2 && !approvalSettling && performance.now() - approvalCompletedAt.current >= 500) onOpenEditJob(nextPendingEditJob.id, { workId: work.id, focusConfirm: true }); }}>查看并确认剪辑</button>
      : <button type="button" className="agent-stage-primary" disabled={groupBusy || approvalSettling}
          onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
          onClick={event => { if (event.detail < 2 && !approvalSettling && performance.now() - approvalCompletedAt.current >= 500) openNextPending(); }}>审阅下一项</button>
    : null;

  const approvedSource = item.approved && draftApproved ? contentSubjectInput(item.approved) : null;
  const draftSourceInput = draft ? contentSubjectInput(draft) : null;
  const currentVersionNumber = (item.approved ?? draft)?.kind === "artifact_revision"
    ? (latestDraftRevision?.revisionNumber ?? revision?.revisionNumber ?? null)
    : null;
  const currentVersionLabel = currentVersionNumber !== null ? `v${currentVersionNumber}` : null;
  const currentContinueTarget = useMemo<ContinueReviewTarget | null>(
    () => (approvedSource ? { item, source: approvedSource, versionLabel: currentVersionLabel } : null),
    [approvedSource, item, currentVersionLabel],
  );
  const currentApproveContinueTarget = useMemo<ContinueReviewTarget | null>(
    () => (!draftApproved && draftSourceInput ? { item, source: draftSourceInput, versionLabel: currentVersionLabel } : null),
    [draftApproved, draftSourceInput, item, currentVersionLabel],
  );
  const storedContinue = useMemo(
    () => readStoredContinueCommand(continueStorageKey(conversationId, work.id, group.id, storageOwner), { workId: work.id, groupId: group.id }),
    [conversationId, work.id, group.id, storageOwner, continueStorageVersion],
  );
  const matchesCurrentStoredContinue = Boolean(
    storedContinue
    && (
      (draftApproved && currentContinueTarget && matchesContinueTarget(storedContinue, work.id, group.id, currentContinueTarget, "continue"))
      || (!draftApproved && currentApproveContinueTarget && matchesContinueTarget(storedContinue, work.id, group.id, currentApproveContinueTarget, "approve_and_continue"))
    ),
  );
  const mismatchedStoredContinue = storedContinue && !matchesCurrentStoredContinue ? storedContinue : null;
  useEffect(() => {
    if (!mismatchedStoredContinue || !onReconcilePendingContinue || viewingOld || hearingPrevious) return;
    if (continueReconciliation && continueReconciliation.commandId === mismatchedStoredContinue.commandId) return;
    onReconcilePendingContinue(work.id, group.id, mismatchedStoredContinue);
  }, [mismatchedStoredContinue, continueReconciliation, onReconcilePendingContinue, work.id, group.id, viewingOld, hearingPrevious]);

  const buildContinueLabel = () => (
    item.role === "subtitle"
      ? (currentVersionLabel
        ? `已认可「${item.label}」${currentVersionLabel} 这版字幕，请用这版字幕继续制作。`
        : `已认可「${item.label}」这版字幕，请用这版字幕继续制作。`)
      : (currentVersionLabel
        ? `已认可「${item.label}」${currentVersionLabel} 这版${intermediateRoleObject}，请继续制作。`
        : `已认可「${group.title}」这版${intermediateRoleObject}，请继续制作。`)
  );
  const buildApproveAndContinueLabel = () => (
    item.role === "subtitle"
      ? (currentVersionLabel
        ? `认可「${item.label}」${currentVersionLabel} 这版字幕并继续制作。`
        : `认可「${item.label}」这版字幕并继续制作。`)
      : (currentVersionLabel
        ? `认可「${item.label}」${currentVersionLabel} 这版${intermediateRoleObject}并继续制作。`
        : `认可「${item.label}」这版${intermediateRoleObject}并继续制作。`)
  );
  const submitCurrentContinue = (supersedesCommandId?: string) => {
    if (!currentContinueTarget || !intermediateRoleObject) return;
    void onContinueReview(
      work,
      group,
      currentContinueTarget,
      buildContinueLabel(),
      supersedesCommandId ? { supersedesCommandId } : undefined,
    );
  };
  const continueReconMatched = mismatchedStoredContinue
    ? (continueReconciliation && continueReconciliation.commandId === mismatchedStoredContinue.commandId ? continueReconciliation : null)
    : (!storedContinue && continueReconciliation && (continueReconciliation.status === "accepted_active" || continueReconciliation.status === "accepted_terminal")
        ? continueReconciliation
        : (continueReconciliation?.status === "accepted_active" ? continueReconciliation : null));
  const mismatchLabels = formatContinueMismatchLabels({
    previousAction: continueReconMatched?.previousAction ?? mismatchedStoredContinue?.action,
    previousVersionLabel: continueReconMatched?.previousVersionLabel ?? mismatchedStoredContinue?.versionLabel ?? null,
    previousItemLabel: continueReconMatched?.previousItemLabel ?? mismatchedStoredContinue?.itemLabel ?? null,
    currentVersionLabel,
    currentItemLabel: item.label,
  });

  // 除当前项外，本组其余必需项已全部认可时，认可当前项即可令整组满足继续前置条件。
  const groupCompleteAfterCurrent = Boolean(
    group.items.length
    && group.items
      .filter(candidate => candidate.required && candidate.id !== item.id)
      .every(candidate => approvedCurrent(candidate) || (!candidate.draft && candidate.approved)),
  );
  // 仅在合资格、已读当前版、有可用文本模型且无在途/待付费/待确认剪辑/其它待审/更下游产物，
  // 且不存在异版或跨刷新未核销旧继续槽的中间稿提供显式一步继续（同页同版内存重放除外）。
  const canOfferApproveAndContinue = Boolean(
    draft != null
    && !draftApproved
    && !viewingOld
    && !hearingPrevious
    && currentRead
    && canContinueText
    && !pendingEditJob
    && !finalizedCurrent
    && !nextPendingEntry
    && groupCompleteAfterCurrent
    && !workFinalized
    && !sameWorkBusy
    && intermediateRoleObject
    && !hasDownstream
    && !mismatchedStoredContinue
    && continueReconMatched?.status !== "accepted_active",
  );
  const approveAccessibleLabel = revision
    ? (videoPrefix ? `认可 ${videoPrefix} v${revision.revisionNumber} · ${item.label}` : `认可 v${revision.revisionNumber} · ${item.label}`)
    : `认可「${itemDisplayLabel}」`;
  const approveContinueAccessibleLabel = revision
    ? `认可并继续 ${item.label} v${revision.revisionNumber}`
    : `认可并继续「${itemDisplayLabel}」`;

  // 单一决策树：确认前保留校对/预审提示，确认后不复读旧 nextIntent 且最多给出一个明确下一操作。
  let footerStatusText = "";
  let footerAction: ReactNode = null;

  if (hearingPrevious) {
    footerStatusText = `对照试听${compareRoleLabel}`;
    footerAction = <button type="button" className="agent-stage-primary" onClick={() => switchCut(false)}>回到 v{revision?.revisionNumber}</button>;
  } else if (viewingOld) {
    footerStatusText = "正在看历史版本";
    footerAction = <button type="button" className="agent-stage-primary" onClick={() => onViewingRevision(draft?.kind === "message_text" ? draft : draftRef)}>查看最新稿</button>;
  } else if (!draft) {
    footerStatusText = item.approved ? "" : (group.nextIntent ?? "等待产出");
    footerAction = <button type="button" className="agent-stage-primary" disabled>等待产出</button>;
  } else if (pendingEditJob && onOpenEditJob) {
    footerStatusText = draftApproved ? "已认可，待确认剪辑" : "请在选段页确认剪辑；认可草稿不会开始渲染。";
    footerAction = <button type="button" className="agent-stage-primary" onClick={() => onOpenEditJob(pendingEditJob.id, { workId: work.id, focusConfirm: true })}>查看并确认剪辑</button>;
  } else if (!draftApproved) {
    const plainApproveButton = <button type="button"
      className={canOfferApproveAndContinue ? "agent-stage-secondary agent-stage-approve-only" : "agent-stage-approve"}
      disabled={groupBusy || approvalSettling || !currentRead}
      aria-label={approveAccessibleLabel}
      title="仅记录认可，不推进后续制作"
      onClick={event => { if (event.detail < 2) void confirmItem("approve", `认可「${item.label}」这一版。`); }}
      onKeyDown={event => { if (event.repeat) event.preventDefault(); }}>
      {groupBusy
        ? "正在认可…"
        : canOfferApproveAndContinue
          ? (revision ? `仅认可 v${revision.revisionNumber}` : "仅认可")
          : revision
            ? (videoPrefix ? `认可 ${videoPrefix} v${revision.revisionNumber}` : `认可 v${revision.revisionNumber}`)
            : (videoPrefix ? `认可 ${videoPrefix}` : "认可这一版")}
    </button>;

    if (continueReconMatched?.status === "accepted_active") {
      footerStatusText = `上次${mismatchLabels.previousDesc}的请求已受理，正在处理。当前选中 ${mismatchLabels.currentDesc}。`;
      footerAction = onViewContinueProgress
        ? <button type="button" className="agent-stage-secondary" onClick={() => onViewContinueProgress(continueReconMatched.messageId, continueReconMatched.requestId)}>查看上次进度</button>
        : null;
    } else if (mismatchedStoredContinue && (!continueReconMatched || continueReconMatched.status === "checking")) {
      footerStatusText = `正在核对上次${mismatchLabels.previousDesc}的请求。当前选中 ${mismatchLabels.currentDesc}。`;
      footerAction = <>
        {plainApproveButton}
        <button type="button" className="agent-stage-secondary" disabled>正在核对…</button>
      </>;
    } else if (mismatchedStoredContinue && continueReconMatched?.status === "check_failed") {
      footerStatusText = continueReconMatched.error || `上次${mismatchLabels.previousDesc}的请求尚未核对成功。当前选中 ${mismatchLabels.currentDesc}。`;
      footerAction = <>
        {plainApproveButton}
        {mismatchedStoredContinue.commandId && onReconcilePendingContinue
          ? <button type="button" className="agent-stage-secondary" onClick={() => onReconcilePendingContinue(work.id, group.id, mismatchedStoredContinue, true)}>重新核对</button>
          : null}
      </>;
    } else if (mismatchedStoredContinue && continueReconMatched?.status === "not_found") {
      // approve_and_continue 契约不携带 supersedesCommandId：存在未核销旧槽时不开放一步推进，
      // 保留单独认可与原旧槽，待认可后由普通继续携带 supersedesCommandId 原子作废旧命令防双受理。
      footerStatusText = `未查到上次${mismatchLabels.previousDesc}的受理记录。请先认可 ${mismatchLabels.currentDesc}，再通过继续作废旧请求。`;
      footerAction = plainApproveButton;
    } else if (canOfferApproveAndContinue && intermediateRoleObject) {
      const terminalText = continueReconMatched?.status === "accepted_terminal"
        ? (continueReconMatched.state === "completed" ? "已完成" : continueReconMatched.state === "stopped" ? "已停止" : "未完成")
        : null;
      footerStatusText = terminalText
        ? `上次${mismatchLabels.previousDesc}的请求已受理（${terminalText}）。当前选中 ${mismatchLabels.currentDesc}。`
        : (group.nextIntent ?? (queueHint ? `继续「${work.title}」将排队` : ""));
      footerAction = <div className="agent-review-decision-pair">
        {continueReconMatched?.status === "accepted_terminal" && onViewContinueProgress
          ? <button type="button" className="agent-stage-secondary" onClick={() => onViewContinueProgress(continueReconMatched.messageId, continueReconMatched.requestId)}>查看上次进度</button>
          : null}
        {plainApproveButton}
        <button type="button"
          className="agent-stage-primary agent-stage-approve-continue"
          disabled={groupBusy || approvalSettling || !currentRead || !canContinueText}
          aria-label={approveContinueAccessibleLabel}
          title={`认可当前这版${intermediateRoleObject}并排队继续后续制作`}
          onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
          onClick={event => {
            if (event.detail < 2) {
              void confirmItem("approve_and_continue", buildApproveAndContinueLabel(), {
                versionLabel: currentVersionLabel,
              });
            }
          }}>{groupBusy ? "正在提交…" : revision ? `认可并继续 v${revision.revisionNumber}` : "认可并继续"}</button>
      </div>;
    } else {
      footerStatusText = group.nextIntent ?? "仅认可，不自动制作";
      footerAction = plainApproveButton;
    }
  } else if (finalizedCurrent) {
    footerStatusText = "已定稿并入库";
    footerAction = nextPendingAction;
  } else if (nextPendingEntry) {
    const nextPendingDisplayLabel = formatReviewItemDisplayLabel(
      nextPendingEntry.item,
      videoPrefixes.get(`${nextPendingEntry.group.id}:${nextPendingEntry.item.id}`),
    );
    footerStatusText = nextPendingEditJob && onOpenEditJob
      ? "选段方案待确认"
      : nextPendingEntry.group.id === group.id
        ? `本组还有「${nextPendingDisplayLabel}」待确认`
        : `还有「${nextPendingDisplayLabel}」待确认`;
    footerAction = nextPendingAction;
  } else if (continueReconMatched?.status === "accepted_active") {
    footerStatusText = `上次${mismatchLabels.previousDesc}的请求已受理，正在处理。当前选中 ${mismatchLabels.currentDesc}。`;
    footerAction = onViewContinueProgress
      ? <button type="button" className="agent-stage-secondary" onClick={() => onViewContinueProgress(continueReconMatched.messageId, continueReconMatched.requestId)}>查看上次进度</button>
      : null;
  } else if (workExecution.activeRun || workExecution.autoEditActive) {
    const runToOpen = workExecution.activeRun ?? workStatus.primaryRun;
    footerStatusText = workStatus.stepLabel;
    footerAction = runToOpen
      ? <button type="button" className="agent-stage-secondary" onClick={() => onOpenRun(runToOpen.id)}>查看制作记录</button>
      : null;
  } else if (workExecution.readyEdit) {
    footerStatusText = "选段方案待确认";
    footerAction = onOpenEditJob
      ? <button type="button" className="agent-stage-primary" onClick={() => onOpenEditJob(workExecution.readyEdit!.id, { workId: work.id, focusConfirm: true })}>查看并确认剪辑</button>
      : null;
  } else if (workExecution.runningEdit) {
    footerStatusText = workExecution.runningEdit.state === "queued"
      ? "剪辑分析排队中"
      : workExecution.runningEdit.stage || "剪辑分析中";
    footerAction = onOpenEditJob
      ? <button type="button" className="agent-stage-secondary" onClick={() => onOpenEditJob(workExecution.runningEdit!.id, { workId: work.id })}>查看剪辑进度</button>
      : null;
  } else if (workExecution.readyProposal) {
    const readyProposal = workExecution.readyProposal;
    footerStatusText = workExecution.readyProposalQuoteExpired ? "制作提案报价已过期" : "有制作提案待确认";
    footerAction = onOpenProposals
      ? <button type="button" className="agent-stage-secondary" onClick={() => onOpenProposals({ workId: work.id, proposalId: readyProposal.id })}>查看制作提案</button>
      : null;
  } else if (workExecution.requestState) {
    footerStatusText = workExecution.requestState === "queued"
      ? "已加入队列，等待前面的请求完成。"
      : workExecution.progressLabel
        ? (/^(?:正在|等待|已)/u.test(workExecution.progressLabel.trim()) ? workExecution.progressLabel : `正在${workExecution.progressLabel}`)
        : "正在处理本作品";
  } else if (!groupComplete) {
    footerStatusText = "等待其余内容产出";
    footerAction = <button type="button" className="agent-stage-primary" disabled>等待其余内容</button>;
  } else if (canFinalize) {
    footerAction = finalizeEntry;
  } else if (canOfferIntermediateContinue && intermediateRoleObject && currentContinueTarget) {
    if (mismatchedStoredContinue) {
      if (!continueReconMatched || continueReconMatched.status === "checking") {
        footerStatusText = `正在核对上次${mismatchLabels.previousDesc}的请求。当前选中 ${mismatchLabels.currentDesc}。`;
        footerAction = <button type="button" className="agent-stage-secondary" disabled>正在核对…</button>;
      } else if (continueReconMatched.status === "check_failed") {
        footerStatusText = continueReconMatched.legacy && mismatchedStoredContinue.commandId
          ? `这是旧版留下的继续操作，核对受理状态失败，暂不重发。请恢复连接后重新核对。`
          : (continueReconMatched.error || `上次${mismatchLabels.previousDesc}的请求尚未核对成功。当前选中 ${mismatchLabels.currentDesc}。`);
        footerAction = mismatchedStoredContinue.commandId && onReconcilePendingContinue
          ? <button type="button" className="agent-stage-secondary" onClick={() => onReconcilePendingContinue(work.id, group.id, mismatchedStoredContinue, true)}>重新核对</button>
          : null;
      } else if (continueReconMatched.status === "not_found") {
        footerStatusText = !canContinueText
          ? "继续需要可用的文本模型"
          : `未查到上次${mismatchLabels.previousDesc}的受理记录。当前选中 ${mismatchLabels.currentDesc}。`;
        footerAction = <button type="button" className="agent-stage-primary" disabled={groupBusy || approvalSettling || !canContinueText}
          onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
          onClick={event => {
            if (event.detail < 2 && !approvalSettling && performance.now() - approvalCompletedAt.current >= 500) {
              submitCurrentContinue(mismatchedStoredContinue.commandId || undefined);
            }
          }}>{currentVersionLabel ? `用 ${currentVersionLabel} 继续` : `用这版${intermediateRoleObject}继续制作`}</button>;
      }
    } else if (continueReconMatched?.status === "accepted_terminal") {
      const terminalText = continueReconMatched.state === "completed" ? "已完成" : continueReconMatched.state === "stopped" ? "已停止" : "未完成";
      footerStatusText = !canContinueText
        ? "继续需要可用的文本模型"
        : `上次${mismatchLabels.previousDesc}的请求已受理（${terminalText}）。当前选中 ${mismatchLabels.currentDesc}。`;
      footerAction = <>
        {onViewContinueProgress ? <button type="button" className="agent-stage-secondary" onClick={() => onViewContinueProgress(continueReconMatched.messageId, continueReconMatched.requestId)}>查看上次进度</button> : null}
        <button type="button" className="agent-stage-primary" disabled={groupBusy || approvalSettling || !canContinueText}
          onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
          onClick={event => {
            if (event.detail < 2 && !approvalSettling && performance.now() - approvalCompletedAt.current >= 500) {
              submitCurrentContinue();
            }
          }}>{currentVersionLabel ? `用 ${currentVersionLabel} 继续` : `用这版${intermediateRoleObject}继续制作`}</button>
      </>;
    } else {
      footerStatusText = !canContinueText
        ? "继续需要可用的文本模型"
        : queueHint
          ? `继续「${work.title}」将排队`
          : "";
      footerAction = <button type="button" className="agent-stage-primary" disabled={groupBusy || approvalSettling || !canContinueText}
        onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
        onClick={event => {
          if (event.detail < 2 && !approvalSettling && performance.now() - approvalCompletedAt.current >= 500) {
            submitCurrentContinue();
          }
        }}>{`用这版${intermediateRoleObject}继续制作`}</button>;
    }
  } else if (workFinalized) {
    footerStatusText = "本作品已定稿并入库";
  }

  const hasActiveTimestamp = activeTimeSec !== null && activeTimeSec > 0;
  // 当前稿已有底部「在对话中改这版 / 带意见到对话」入口，顶部不再重复占一行放无时点「局部修改」；
  // 仅当媒体停在具体时点（局部修改 · 00:xx.xxx）或查看只读历史版本时保留顶部入口。
  const showTopLocalEdit = Boolean(
    onComposeAction
    && shown
    && !shown.archivedAt
    && (hasActiveTimestamp || !shownIsCurrentDraft || !draftRef),
  );
  const showDeliveryNotice = Boolean(
    shown
    && !viewingOld
    && !hearingPrevious
    && workStatus.latestVideoTarget?.revisionId === shown.revisionId
    && workStatus.latestVideoTarget.artifactId === shown.artifactId
    && workStatus.deliveryNotice,
  );
  const hasDeliveryFacts = Boolean(
    deliveryFacts?.source
    || deliveryFacts?.frameDurationLabel
    || (viewingOld && latestDraftRevision),
  );
  const hasDeliveryActions = Boolean(
    (canTopDirectDownload && shownMedia)
    || showTopLocalEdit
    || canReplaceMaterial
    || canCutToGoalFromItem
    || (restoreTargetRevision && (restoreTargetRevision.content.format === "subtitles" || onComposeAction)),
  );
  const canCarryFeedbackToChat = Boolean(!feedbackReadOnly && !viewingOld && !reviseTargetLocked && draftRef && feedbackText.trim());

  return <article className="agent-review-item" id={`review-item-${work.id}-${group.id}-${item.id}`} tabIndex={-1} data-compact-feedback={feedbackOpen || undefined} data-approved={draftApproved || undefined} data-pending={!draftApproved && draft != null || undefined} data-settling={approvalSettling || undefined}>
    <header>
      {videoPrefix
        ? <h4 title={itemDisplayLabel} data-has-slot-tag="true"><span className="agent-video-slot-tag">{videoPrefix}</span>{" "}<span className="agent-review-title-text">{item.label}</span></h4>
        : <h4>{item.label}</h4>}
      {displayedSource?.kind === "artifact_revision" ? <span className="agent-review-version">v{shown?.revisionNumber ?? "…"}</span> : null}
      <span className="agent-stage-state">{hearingPrevious ? `${compareRoleLabel} · 对照试听` : statusLabel}</span>
      {groupPicker}
      <div className="agent-review-header-tools">
        {canCompare ? <button type="button" className="agent-version-compare-toggle" aria-expanded={compareOpen} onClick={() => { if (hearingPrevious) switchCut(false); setCompareOpen(value => !value); }}><Columns2 />{compareOpen ? "收起对比" : "比较版本"}</button> : null}
        <details className="agent-review-more" ref={moreMenuRef}><summary aria-label="更多审阅操作"><Ellipsis /></summary><div>
          {draft && item.role === "video" && !finalizedCurrent ? <button type="button" disabled={groupBusy || approvalSettling || viewingOld || !currentRead} aria-label={`以这版「${itemDisplayLabel}」定稿并入库`} onClick={() => { closeMoreMenu(); void confirmItem("finalize_video", `以这版「${item.label}」定稿。`); }}>{videoPrefix ? `以 ${videoPrefix} 定稿并入库` : "定稿并入库"}</button> : null}
          {item.role === "clip" && !viewingOld && draft?.kind === "artifact_revision" && revision?.content.format === "media" && revision.content.mimeType.startsWith("video/") ? <button type="button" disabled={groupBusy || hearingPrevious} aria-label={`以这版「${item.label}」定稿并入库`} onClick={() => { closeMoreMenu(); void onAdoptPreview(work, group, item, { artifactId: draft.artifactId, revisionId: draft.revisionId }); }}>以这版定稿并入库</button> : null}
          {revision?.baseRevisionId ? <button type="button" onClick={() => { closeMoreMenu(); onViewingRevision({ artifactId: revision.artifactId, revisionId: revision.baseRevisionId! }); }}>看上一版</button> : null}
          {hasGroupEntries ? <button type="button" disabled={groupBusy || hearingPrevious || approvalSettling || Boolean(groupUnread.length)} onClick={async () => {
            closeMoreMenu();
            setApprovalSettling(true);
            if (!await onApproveGroup()) { setApprovalSettling(false); return; }
            approvalCompletedAt.current = performance.now();
            approvalTimer.current = setTimeout(() => setApprovalSettling(false), 500);
          }}>{groupExcludedEditCount > 0 ? "认可其余项" : "认可整组"}</button> : null}
          {groupExcludedEditCount > 0 ? <span className="agent-stage-muted">待剪辑方案需通过「查看并确认剪辑」单独确认</span> : null}
          {groupUnread.length ? <span className="agent-stage-muted">{groupUnread.join("；")}</span> : null}
        </div></details>
      </div>
    </header>
    {shown && (showDeliveryNotice || hasDeliveryFacts || hasDeliveryActions || restoreError) ? (
      <div className="agent-delivery-meta-bar" aria-label="当前交付信息与快捷调整">
        {showDeliveryNotice ? <p className="agent-stage-muted" style={{ whiteSpace: "pre-line" }}>{workStatus.deliveryNotice}</p> : null}
        {hasDeliveryFacts ? <div className="agent-delivery-facts">
          {deliveryFacts?.source ? <span className="agent-source-pill" data-mixed={deliveryFacts.source.mixed || undefined}>来源：{deliveryFacts.source.label}</span> : null}
          {deliveryFacts?.frameDurationLabel ? <span className="agent-delivery-spec">{deliveryFacts.frameDurationLabel}</span> : null}
          {viewingOld && latestDraftRevision ? <span className="agent-delivery-newer">当前最新 v{latestDraftRevision.revisionNumber}</span> : null}
        </div> : null}
        {hasDeliveryActions ? <div className="agent-delivery-natural-actions">
          {canTopDirectDownload && shownMedia ? (
            <a
              className="agent-inline-action-btn agent-delivery-download"
              href={`${blobUrl(shownMedia.blobId)}?download=1`}
              download={topDirectDownloadFile}
            >
              <Download aria-hidden="true" />{topDirectDownloadLabel}
            </a>
          ) : null}
          {showTopLocalEdit ? (
            <button
              type="button"
              className="agent-inline-action-btn"
              disabled={shownIsCurrentDraft && reviseTargetLocked}
              title="将准确版本与当前时点带入可编辑对话，不直接发起制作或扣费"
              onClick={() => onComposeAction?.(buildNaturalChatAction({
                kind: "local_edit",
                workTitle: work.title,
                workId: work.id,
                itemLabel: item.label,
                versionNumber: shown.revisionNumber,
                isCurrentDraft: shownIsCurrentDraft,
                ref: { artifactId: shown.artifactId, revisionId: shown.revisionId },
                timeSec: activeTimeSec,
                segment: feedbackSegment ?? null,
              }))}
            >
              <Pencil aria-hidden="true" />{hasActiveTimestamp ? `局部修改 · ${formatPlaybackTimestamp(activeTimeSec!).clock}` : "局部修改"}
            </button>
          ) : null}
          {canReplaceMaterial ? (
            <button
              type="button"
              className="agent-inline-action-btn"
              disabled={shownIsCurrentDraft && reviseTargetLocked}
              onClick={() => onComposeAction?.(buildNaturalChatAction({
                kind: "replace_material",
                work,
                itemLabel: item.label,
                versionNumber: shown.revisionNumber,
                isCurrentDraft: shownIsCurrentDraft,
                ref: { artifactId: shown.artifactId, revisionId: shown.revisionId },
                timeSec: activeTimeSec,
                segment: feedbackSegment ?? null,
              }))}
            >
              <Sparkles aria-hidden="true" />换素材
            </button>
          ) : null}
          {canCutToGoalFromItem ? (
            <button
              type="button"
              className="agent-inline-action-btn"
              onClick={() => onComposeAction?.(buildNaturalChatAction({
                kind: "cut_to_goal",
                workTitle: work.title,
                workId: work.id,
                readyRefs: [{ label: item.label, versionNumber: shown.revisionNumber }],
                targetRef: shownIsCurrentDraft ? draftRef : null,
              }))}
            >
              <Scissors aria-hidden="true" />按原目标剪合
            </button>
          ) : null}
          {restoreTargetRevision && (restoreTargetRevision.content.format === "subtitles" || onComposeAction) ? (
            <button
              type="button"
              className="agent-inline-action-btn"
              disabled={restoreBusy}
              onClick={() => void handleRestoreVersion()}
            >
              <History aria-hidden="true" />{restoreBusy ? "正在恢复…" : `恢复 v${restoreTargetRevision.revisionNumber}`}
            </button>
          ) : null}
        </div> : null}
        {restoreError ? <p className="agent-field-error" role="alert">{restoreError}</p> : null}
      </div>
    ) : null}
    <div className="agent-review-content agent-work-draft-scroll" data-synced={synced || sameArtifactMediaCompareLoading || undefined} data-history={viewingOld || undefined}>
    {!draft ? <div className="agent-stage-empty">等待 Frame 交付这份内容。</div> : <>
      {viewingOld ? <div className="agent-inline-note">{feedbackSegment ? "旧版画面不能认可；片段意见会记录到当前稿。" : "正在看旧版本，不能在这里确认；请回到最新稿。"}</div> : null}
      {displayedSource?.kind === "message_text" ? <div className="agent-stage-meta"><span>聊天原文 · {displayedSource.author === "user" ? "用户消息" : "Frame 消息"}</span></div> : null}
      {compareOpen && compareVersionOptions.length >= 1 ? (
        <div className="agent-compare-toolbar" role="region" aria-label="版本对比选择">
          <label className="agent-compare-picker">
            <span>对比版本</span>
            <select
              aria-label="选择对比版本"
              value={compareTargetRef?.revisionId ?? ""}
              onChange={event => handleSelectCompareVersion(event.target.value)}
            >
              {compareVersionOptions.map(option => (
                <option key={option.revisionId} value={option.revisionId}>{option.label}</option>
              ))}
            </select>
          </label>
          {sameArtifactMediaCompareLoading ? (
            <span className="agent-compare-status" role="status">正在读取{compareRoleLabel}…</span>
          ) : null}
          <span className="agent-compare-current-tag">
            当前查看：{viewingOld ? "历史版" : "当前版"} v{revision?.revisionNumber ?? "…"}
          </span>
        </div>
      ) : null}
      {synced ? <div className="agent-cut-switch" role="group" aria-label="在同一时间码比较版本">
        <span>同一时间码</span>
        <button type="button" aria-pressed={hearingPrevious} onClick={() => { if (!hearingPrevious) switchCut(true); }}>{hearingPrevious ? <motion.span layoutId={`agent-cut-pill-${item.id}`} className="agent-cut-pill" aria-hidden="true" transition={{ type: "spring", stiffness: 520, damping: 38 }} /> : null}{compareRoleLabel} v{previous.revision!.revisionNumber}（{cutDurationLabel(previous.revision)}）</button>
        <button type="button" aria-pressed={!hearingPrevious} onClick={() => { if (hearingPrevious) switchCut(false); }}>{!hearingPrevious ? <motion.span layoutId={`agent-cut-pill-${item.id}`} className="agent-cut-pill" aria-hidden="true" transition={{ type: "spring", stiffness: 520, damping: 38 }} /> : null}{compareAgainstLatest ? "历史版" : "当前版"} v{revision!.revisionNumber}（{cutDurationLabel(revision)}）</button>
        {cutDurationDiff ? <span className="agent-cut-hint">两版片长有调整，同一时间码未必对应同一画面。</span>
          : cutRunDiff ? <span className="agent-cut-hint">两版由不同制作生成，同一时间码可能对应不同画面。</span> : null}
      </div> : null}
      <div className={showSplitComparison ? "agent-version-comparison" : undefined}>
      {showSplitComparison ? <section aria-label={`${compareRoleLabel}内容`}><h5>{compareRoleLabel} · v{previous.revision?.revisionNumber ?? "…"}</h5>{previous.revision ? <div className="agent-stage-body"><RevisionBody title={work.title} revision={previous.revision} simulated={simulated} /></div>
        : previous.error ? <p role="status">{compareRoleLabel}读取失败。<button type="button" onClick={previous.retry}>重试对比</button></p> : <p>正在读取{compareRoleLabel}…</p>}</section> : null}
      <section key="current-player" ref={currentStage} aria-label={compareOpen ? "当前查看版本" : undefined}
        onLoadedMetadata={event => {
          const player = event.target, position = switchAt.current;
          if (position && player instanceof HTMLMediaElement && player === cutPlayer(position.older)) {
            restoreCut(player, position);
            switchAt.current = null;
          }
        }}>
      {showSplitComparison ? <h5>当前查看 · v{revision?.revisionNumber ?? "…"}</h5> : null}
      {synced && previous.revision ? <div className="agent-stage-body" data-cut="previous" hidden={!hearingPrevious}>
        <RevisionBody title={work.title} key={previous.revision.revisionId} revision={previous.revision} simulated={simulated} hideDirectDownload={canTopDirectDownload} initialTime={playbackTime.current}
          preload={comparePreload.previous} eagerMedia={hearingPrevious}
          onPlaybackChange={state => { if (hearingPrevious) reportPlayback(previous.revision, state); }}
          onDimensionsChange={handlePreviousDimensionsChange} />
      </div> : null}
      {displayedSource?.kind === "artifact_revision"
        ? displayRevision ? <div className="agent-stage-body" data-cut="current" hidden={hearingPrevious}><RevisionBody title={work.title} key={displayRevision.revisionId} revision={displayRevision} subtitleEditor={active && !viewingOld && !hearingPrevious ? { buffers, onSaved: onViewingRevision, onBufferChange: () => setSubtitleBufferTick(v => v + 1), autoEdit: Boolean(autoEditSubtitleRevisionId && autoEditSubtitleRevisionId === displayRevision.revisionId) } : undefined} simulated={simulated} hideDirectDownload={canTopDirectDownload} initialTime={playbackPositions.get(playbackKey)}
          preload={comparePreload.current} eagerMedia={!hearingPrevious && comparePreload.current === "metadata"}
          onPlaybackChange={state => { if (!hearingPrevious) reportPlayback(revision, state); }}
          onDimensionsChange={handleCurrentDimensionsChange}
          onTimeUpdate={time => {
            if (!hearingPrevious) {
              playbackTime.current = time;
              if (playbackKey) {
                playbackPositions.delete(playbackKey);
                playbackPositions.set(playbackKey, time);
                if (playbackPositions.size > 100) {
                  const oldest = playbackPositions.keys().next().value;
                  if (oldest !== undefined) playbackPositions.delete(oldest);
                }
              }
            }
          }} /></div>
          : read.error
            ? <div role="status">草稿读取失败。<button type="button" onClick={read.retry}>重试读取草稿</button></div>
            : <div className="agent-stage-loading">正在读取…</div>
        : unresolvedMessageLoading
          ? <div className="agent-stage-loading">正在读取历史聊天原文…</div>
          : unresolvedMessageReading
            ? <div className="agent-stage-empty" role="status">这条历史聊天原文未能从认可记录恢复，请点击「查看最新稿」或从对话重新打开。</div>
            : <div className="agent-stage-body"><MarkdownText text={displayedSource?.kind === "message_text" ? displayedSource.text : ""} /></div>}
      </section></div>

      {ttsPair.kind === "paired" ? (
        <section className="agent-tts-copreview" aria-label="同源配音与字幕对照">
          <header className="agent-tts-copreview-head">
            <strong>{item.role === "voice" ? <><Captions aria-hidden="true" />配套字幕</> : <><Volume2 aria-hidden="true" />对应原配音</>}</strong>
            <span className="agent-review-version">配音 v{ttsPair.voice.revision.revisionNumber}</span>
            <span className="agent-review-version">字幕 v{ttsPair.subtitle.revision.revisionNumber}</span>
            <span className="agent-source-pill">配音自动生成</span>
            {onOpenGroupItem ? (
              <button
                type="button"
                className="agent-text-link"
                onClick={() => {
                  const counterpart = item.role === "voice" ? ttsPair.subtitle : ttsPair.voice;
                  onOpenGroupItem(counterpart.group, counterpart.item, counterpart.draft);
                }}
              >
                {item.role === "voice" ? "单独打开字幕" : "单独打开配音"}
              </button>
            ) : null}
          </header>
          {item.role === "voice" && ttsPair.subtitle.revision.content.format === "subtitles" ? (
            <div className="agent-tts-copreview-body">
              <p className="agent-stage-muted">共 {ttsPair.subtitle.revision.content.cues.length} 句（与当前配音 v{ttsPair.voice.revision.revisionNumber} 一致，未手动修改）</p>
              <ol className="agent-tts-cues-preview">
                {ttsPair.subtitle.revision.content.cues.slice(0, 6).map(cue => (
                  <li key={cue.id}>
                    <time>{formatPlaybackTimestamp(cue.startMs / 1000).clock}–{formatPlaybackTimestamp(cue.endMs / 1000).clock}</time>
                    <span>{cue.text}</span>
                  </li>
                ))}
              </ol>
              {ttsPair.subtitle.revision.content.cues.length > 6 ? (
                <small className="agent-stage-muted">其余 {ttsPair.subtitle.revision.content.cues.length - 6} 句可在字幕项中查看。</small>
              ) : null}
            </div>
          ) : item.role === "subtitle" && ttsPair.voice.revision.content.format === "media" ? (
            <div className="agent-tts-copreview-body">
              <audio
                controls
                preload="none"
                src={blobUrl(ttsPair.voice.revision.content.blobId)}
                aria-label="同源 TTS 配音预览"
              />
              {ttsPair.voice.revision.content.dub ? (
                <p className="agent-stage-muted">
                  音色：{ttsPair.voice.revision.content.dub.voice}（语速 {ttsPair.voice.revision.content.dub.rate}）
                </p>
              ) : null}
            </div>
          ) : null}

          {step2Recovery ? (
            <div className="agent-tts-recovery" role="alert">
              <p>
                「{step2Recovery.voiceLabel}」v{step2Recovery.voiceVersion} 已认可；同源字幕「{step2Recovery.itemLabel}」v{step2Recovery.revisionNumber} 认可未完成，可直接重试第二步。
              </p>
              <button
                type="button"
                className="agent-stage-approve"
                disabled={coApprovalBusy}
                onClick={() => void handleRetryStep2Subtitle()}
              >
                {coApprovalBusy ? "正在重试…" : `重试认可字幕 v${step2Recovery.revisionNumber}`}
              </button>
            </div>
          ) : !ttsPair.bothApproved ? (
            <div className="agent-tts-coapprove-bar">
              <button
                type="button"
                className="agent-stage-approve"
                disabled={
                  coApprovalBusy
                  || groupBusy
                  || approvalSettling
                  || reviewBusyKeys.includes(`${work.id}:${ttsPair.voice.group.id}`)
                  || reviewBusyKeys.includes(`${work.id}:${ttsPair.subtitle.group.id}`)
                }
                onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
                onClick={event => { if (event.detail < 2) void handleCoApproveTts(); }}
              >
                {coApprovalBusy
                  ? "正在联合认可…"
                  : `同时认可配音 v${ttsPair.voice.revision.revisionNumber} 与同源字幕 v${ttsPair.subtitle.revision.revisionNumber}`}
              </button>
              <small className="agent-stage-muted">
                {ttsPair.sameGroup
                  ? `仅确认配音 v${ttsPair.voice.revision.revisionNumber} 和字幕 v${ttsPair.subtitle.revision.revisionNumber}，不影响其他内容。`
                  : `将依次确认配音 v${ttsPair.voice.revision.revisionNumber} 和字幕 v${ttsPair.subtitle.revision.revisionNumber}，不影响其他内容；若字幕确认失败可单独重试。`}
              </small>
            </div>
          ) : (
            <p className="agent-stage-muted" role="status">
              配音 v{ttsPair.voice.revision.revisionNumber} 与同源字幕 v{ttsPair.subtitle.revision.revisionNumber} 均已认可。
            </p>
          )}
          {coApprovalNotice ? <p className="agent-field-error" role="status">{coApprovalNotice}</p> : null}
        </section>
      ) : ttsPair.kind === "loading" ? (
        <section className="agent-tts-copreview" aria-label="同源配音与字幕对照">
          {counterpartRead.error ? (
            <p className="agent-tts-blocked-note" role="status">
              读取{item.role === "voice" ? "对应字幕" : "对应原配音"}失败，暂无法一起确认。{" "}
              <button type="button" className="agent-text-link" onClick={counterpartRead.retry}>重试读取</button>
            </p>
          ) : (
            <p className="agent-tts-blocked-note" role="status">
              正在加载{item.role === "voice" ? "对应字幕" : "对应原配音"}…
            </p>
          )}
        </section>
      ) : ttsPair.kind === "blocked" ? (
        <p className="agent-tts-blocked-note" role="note">{ttsPair.reason}</p>
      ) : null}

    </>}
    {(kind === "video" || kind === "audio") ? <div className="agent-stage-utility-bar">
    {active && shown && !shown.archivedAt && !viewingOld && !hearingPrevious && shown.content.format === "media"
      ? (() => {
          const pendingWorkEdit = kind === "video"
            ? editJobs.find(candidate => candidate.workId === work.id && (candidate.state === "ready" || candidate.state === "queued" || candidate.state === "running")) ?? null
            : null;
          const exactSourceEdit = kind === "video"
            ? editJobs.find(candidate => {
                if (candidate.workId !== work.id || candidate.state !== "submitted" || !candidate.runId || !candidate.decision) return false;
                const candidateRun = runs.find(r => r.id === candidate.runId);
                return candidateRun?.state === "succeeded"
                  && candidateRun.outputRevisions.some(ref => ref.artifactId === shown.artifactId && ref.revisionId === shown.revisionId);
              }) ?? null
            : null;
          const historicalSourceEdit = !exactSourceEdit && kind === "video"
            ? editJobs
                .filter(candidate => {
                  if (candidate.workId !== work.id || candidate.state !== "submitted" || !candidate.runId || !candidate.decision) return false;
                  const candidateRun = runs.find(r => r.id === candidate.runId);
                  return candidateRun?.state === "succeeded"
                    && candidateRun.outputRevisions.some(ref => ref.artifactId === shown.artifactId);
                })
                .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null
            : null;
          const matchedSourceEdit = exactSourceEdit ?? historicalSourceEdit;
          const historicalSourceTag = historicalSourceEdit
            ? (() => {
                const info = describeEditFinishedVersion(
                  historicalSourceEdit,
                  runs.find(r => r.id === historicalSourceEdit.runId),
                  [work],
                  [],
                  revisions,
                  editJobs,
                );
                return info.versionTag || `选段第 ${historicalSourceEdit.decision?.revision ?? 1} 版`;
              })()
            : null;
          return <Suspense fallback={null}><ReviewMediaTools key={shown.revisionId} work={work} source={{ artifactId: shown.artifactId, revisionId: shown.revisionId }}
            runId={kind === "video" ? shown.runId : null} buffers={buffers} onOpen={onOpenSource} onRun={onOpenRun} revisions={revisions}
            sourceEditJob={matchedSourceEdit}
            sourceEditMatchesCurrentRevision={Boolean(exactSourceEdit)}
            sourceEditHistoricalTag={historicalSourceTag}
            shownRevisionNumber={shown.revisionNumber}
            pendingEditJob={pendingWorkEdit}
            deriveBusy={Boolean(matchedSourceEdit && editBusyJobId === matchedSourceEdit.id)}
            deriveError={matchedSourceEdit ? editErrors[matchedSourceEdit.id] : undefined}
            autoExpandRemix={Boolean(autoExpandRemixRevisionId && autoExpandRemixRevisionId === shown.revisionId)}
            onOpenEditJob={onOpenEditJob}
            onDeriveSourceEdit={onDeriveEditJob}
          /></Suspense>;
        })()
      : null}
    {isVideo && (videoRun?.audioSummary || segments.length) ? <details className="agent-media-context"><summary>{segments.length ? `声音与片段 · ${segments.length} 段` : "声音"}</summary>
    {isVideo && videoRun?.audioSummary ? <AudioSummaryView summary={videoRun.audioSummary} title="这版视频的声音" /> : null}
    {isVideo && segments.length ? <div className="agent-segment-strip" aria-label="按播放顺序的片段">
      {segments.map((segment, index) => <SegmentCard key={segment.segmentId} segment={segment} index={index}
        runHasEnded={Boolean(videoRun && runEnded(videoRun.state))}
        selected={feedbackSegment != null && feedbackSegment.runId === viewingRunId
          && feedbackSegment.segmentId === segment.segmentId}
        onReplace={onComposeAction && viewingRunId ? () => onComposeAction(buildNaturalChatAction({
          kind: "replace_shot",
          work,
          shot: {
            id: `${viewingRunId}:seg:${segment.segmentId}`,
            index: index + 1,
            label: segment.title || `第 ${index + 1} 镜`,
            state: segment.state === "succeeded" ? "ready" : "pending",
            stateLabel: SEGMENT_STATE_LABEL[segment.state],
            playable: Boolean(segment.media?.blobId),
            media: segment.media,
            revisionRef: segment.revision,
            reviewTarget: null,
            segmentRef: { runId: viewingRunId, segmentId: segment.segmentId },
            source: null,
            durationMs: segment.durationMs ?? segment.media?.durationMs ?? null,
            startMs: segment.startMs,
          },
          currentDraftRef: draftRef,
        })) : undefined}
        onSelect={() => {
          if (feedbackSegment != null && feedbackSegment.segmentId === segment.segmentId
            && feedbackSegment.runId === viewingRunId) {
            pickFeedbackSegment(null);
            return;
          }
          pickFeedbackSegment({ runId: viewingRunId!, segmentId: segment.segmentId });
          if (!feedbackOpen) onToggleFeedback();
        }} />)}
    </div> : null}
    </details> : null}
    {isVideo && viewingRunId && !videoRun ? <p className="agent-stage-muted">
      {referenceErrors[`run:${viewingRunId}`]
        ? <>这份制作的片段读取失败，视频本身不受影响。<button type="button" onClick={() => onEnsureRun(viewingRunId)}>重试</button></>
        : "正在读取这份制作的片段…"}
    </p> : null}
    {isVideo && viewingRunId ? <p className="agent-stage-runlink">
      <button type="button" onClick={() => onOpenRun(viewingRunId)}>查看制作记录</button>
    </p> : null}
    </div> : null}
    </div>
    <footer className="agent-review-footer">
      {feedbackTarget ? <div className="agent-work-feedback" onKeyDown={event => { if (event.key === "Escape" && feedbackOpen) { event.stopPropagation(); closeFeedback(); } }}>
        <button type="button" className="agent-close-note" onClick={closeFeedback} aria-label="收起意见编辑"><X /></button>
        {feedbackSegment ? <span className="agent-target-chip">针对：片段 {feedbackSegmentIndex >= 0 ? feedbackSegmentIndex + 1 : ""}{feedbackSegmentTitle ? `「${feedbackSegmentTitle}」` : ""}<button type="button" onClick={() => pickFeedbackSegment(null)} aria-label="取消针对该片段"><X /></button></span> : null}
        <label>{hearingPrevious
          ? `正在对照 v${previous.revision?.revisionNumber ?? "…"} 试听，意见将绑定到当前版 v${revision?.revisionNumber ?? "…"}`
          : viewingOld && feedbackSegment
          ? `正在查看 v${revision?.revisionNumber ?? "…"} 的片段，意见记录到「${work.title}」${itemDisplayLabel}的当前${draftRef && revisions[`${draftRef.artifactId}:${draftRef.revisionId}`] ? ` v${revisions[`${draftRef.artifactId}:${draftRef.revisionId}`]!.revisionNumber}` : "稿"}`
          : `给「${work.title}」${itemDisplayLabel}${feedbackVersionTag} 提意见`}
          <textarea ref={feedbackInput} readOnly={feedbackReadOnly} value={feedbackText} onChange={event => { if (feedbackSubmitTarget && !feedbackReadOnly) feedback.edit(feedbackSubmitTarget, event.target.value); }} placeholder="写下这版需要调整的地方…" aria-label="意见" />
        </label>
        {feedbackReadOnly ? <p>旧稿意见仅供查看，可以复制后继续讨论。</p>
          : reviseTargetLocked ? <p>制作中暂不可改稿；可先记录给下一版。</p>
          : canCarryFeedbackToChat ? <p>「记录意见」仅留备忘；要改稿请点「带意见到对话」（不自动发）。</p>
          : <p>「记录意见」仅留备忘；要改稿请点「在对话中改这版」。</p>}
        <div className="agent-feedback-tools">
          {isVideo && revision?.content.format === "media" && !revision.archivedAt && !viewingOld && feedbackTarget ? <button type="button" className="agent-time-feedback" onClick={() => {
        const player = cutPlayer(hearingPrevious);
        const seconds = Math.floor(player?.currentTime ?? playbackTime.current);
        const stamp = `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
        onPickSegment(null);
        const prior = feedbackText;
        feedback.edit(feedbackTarget, `${prior}${prior.trim() ? "\n\n" : ""}[${stamp}${hearingPrevious ? ` 对照 v${previous.revision!.revisionNumber}` : ""}] `);
        if (!feedbackOpen) onToggleFeedback(); else feedbackInput.current?.focus();
      }}><Pencil />对此时刻提意见</button> : null}
        {draftRef ? <button type="button" className="agent-chat-revise-trigger" disabled={viewingOld || reviseTargetLocked}
          title={viewingOld ? "历史版本仅查看，回到最新稿后可在对话中修改"
            : reviseTargetLocked ? "制作中，完成后可在对话中修改"
            : canCarryFeedbackToChat ? "把这版可编辑意见和目标带到对话输入框，保留原意见，由你确认后发送"
            : "把这版绑定到对话输入框，由你输入修改要求后发送"}
          onClick={() => onBindChatTarget({
            artifactId: draftRef.artifactId,
            revisionId: draftRef.revisionId,
            workId: work.id,
            segment: feedbackSegment ?? null,
            ...(canCarryFeedbackToChat ? { feedbackText: feedbackText.trim() } : {}),
          })}>{canCarryFeedbackToChat ? "↗ 带意见到对话" : "↗ 在对话中改这版"}</button> : null}
        {feedbackTarget ? <button type="button" className="agent-stage-secondary" title="意见只记录，不会自动改稿" onClick={() => { if (feedbackSubmitTarget && !feedbackReadOnly) void feedback.submit(feedbackSubmitTarget); }} disabled={feedbackReadOnly || !feedbackText.trim() || feedbackBusy || (feedbackSegment != null && !segmentLive)}>{feedbackBusy ? "正在保存…" : "记录意见"}</button> : null}</div>
      </div> : null}
      <div className="agent-review-actions">
        <LastReviewFeedback workId={work.id} groupId={group.id} itemId={item.id} refresh={feedbackSaved} />
        <div className="agent-review-action-status" role="status">
          {footerStatusText}
          {feedbackSaved ? <span className="agent-feedback-saved">{feedbackSaved}</span> : null}
        </div>
        {feedbackTarget ? <button type="button" className="agent-note-trigger" ref={feedbackTrigger} aria-expanded={feedbackOpen} onClick={onToggleFeedback}><Pencil />提意见{feedbackText.trim() ? " · 草稿" : ""}</button> : null}
        {footerAction}
        {!pendingEditJob && boundEditJob?.state === "submitted" && boundEditRun?.state === "succeeded" && onPlayEditFinished && !viewingOld && !hearingPrevious
          ? <button type="button" className="agent-stage-secondary" onClick={() => onPlayEditFinished(boundEditJob)}>播放成片</button> : null}
      </div>
    </footer>
  </article>;
}

// 片段卡（B1）：按播放顺序展示该段真实媒体与执行状态；timed 段只播放冻结区间，
// 不把整条源视频冒充已裁切片段。点卡片选中为意见针对，再点取消。
function SegmentCard({ segment, index, selected, onSelect, runHasEnded = false, onReplace }: {
  segment: RunSegment; index: number; selected: boolean; onSelect: () => void; runHasEnded?: boolean; onReplace?: (() => void) | undefined;
}) {
  const [container, visible] = useNearViewport<HTMLDivElement>();
  const url = segment.media ? blobUrl(segment.media.blobId) : null;
  const posterUrl = segment.media ? blobUrl(segment.media.blobId, "poster") : undefined;
  const endMs = segment.startMs != null && segment.durationMs != null ? segment.startMs + segment.durationMs : null;
  const stateLabel = segment.state === "pending" && runHasEnded ? "未执行" : SEGMENT_STATE_LABEL[segment.state];
  const visual = url && segment.media?.mimeType.startsWith("video/")
    ? <video controls playsInline preload="none" src={visible ? url : undefined} poster={visible ? posterUrl : undefined} aria-label={`片段 ${index + 1} 预览`}
      onLoadedMetadata={event => { if (segment.startMs != null && Number.isFinite(event.currentTarget.duration)) event.currentTarget.currentTime = Math.min(segment.startMs / 1000, event.currentTarget.duration); }}
      onTimeUpdate={event => { if (endMs != null && event.currentTarget.currentTime * 1000 >= endMs) event.currentTarget.pause(); }} />
    : url && segment.media?.mimeType.startsWith("image/") ? <img src={url} alt={`片段 ${index + 1} 画面`} loading="lazy" />
    : <div className="agent-segment-placeholder">{segment.state === "succeeded" ? "画面暂不可读" : stateLabel}</div>;
  return <div ref={container} className="agent-segment-card" data-state={segment.state} data-selected={selected}>
    <button type="button" className="agent-segment-pick" aria-pressed={selected} onClick={onSelect}>
      <span className="agent-segment-index">{index + 1}</span>
      <span className="agent-segment-title">{segment.title}</span>
      <small>{stateLabel}</small>
    </button>
    {visual}
    <div className="agent-segment-foot">
      {segment.durationMs != null ? <small className="agent-segment-duration">{(segment.durationMs / 1000).toFixed(1)} 秒</small> : null}
      {onReplace ? <button type="button" className="agent-segment-replace" onClick={onReplace}>换这镜</button> : null}
    </div>
  </div>;
}
