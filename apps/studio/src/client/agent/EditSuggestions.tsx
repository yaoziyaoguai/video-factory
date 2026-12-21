import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Film,
  Lock,
  LockOpen,
  Play,
  Scissors,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type {
  ArtifactHead,
  ArtifactRevision,
  EditCandidate,
  EditDecision,
  EditJob,
  Run,
  Work,
} from "../../shared/agent/generated/contracts.js";
import { agentApi } from "./api.js";
import { blobUrl } from "./review-content.js";
import { captionRows, sentenceIssue } from "../../shared/agent/edit-captions.js";
import { dependencyIssue, sentenceGroups } from "../../shared/agent/edit-evidence.js";
import {
  batchSize,
  editCanvas,
  HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS,
  highlightsDialogueRangeStats,
  maxBatches,
  selectionIssue,
  type HighlightsContentScope,
} from "../../shared/agent/edit-selection.js";
import {
  buildEditTimeline,
  collectSameSourceJumpCuts,
  computeDurationSummary,
  describeEditFinishedVersion,
  formatBudgetCapLabel,
  formatCandidateIdsInText,
  formatCandidateSource,
  formatCanvasDisplay,
  formatClockMs,
  formatDisplayAsrNote,
  formatDurationText,
  formatFramingPresetLabel,
  formatHeroAssemblyFeedback,
  formatOutputPointMs,
  formatSecondsShort,
  formatSourceRangeText,
  isSummaryConsistentWithOrder,
  resolveActiveEditAssembly,
  resolveRunFinishedVideo,
  stripDuplicateAssemblySummary,
  summarizeRemovals,
  summarizeReviewChecks,
  type FinishedVideoResolution,
} from "../../shared/agent/edit-presentation.js";
import { EditProxyPlayer, type SourceInspectRequest } from "./EditProxyPlayer.js";
import { useEditSession, type EditActionPayload, type EditSession } from "./useEditSession.js";
import "./edit-suggestions.css";

const time = (ms: number) => `${String(Math.floor(ms / 60_000)).padStart(2, "0")}:${((ms % 60_000) / 1000).toFixed(3).padStart(6, "0")}`;

function describeSelectionOrigin(
  mode: EditJob["mode"],
  plan: Pick<EditDecision, "semantic" | "semanticScope" | "summary">,
): {
  tag: string;
  tone: "model" | "edited" | "local";
  highlightsNote: string;
} {
  const scopeLabel = plan.semanticScope === "visual_and_dialogue" ? "画面+对白" : "仅画面";
  const isPartialRange = !plan.semantic && plan.summary.includes("本次只分析第");
  const isManualSplit = !plan.semantic && (plan.summary.includes("人工分割") || plan.summary.includes("新切点未经模型重新分析"));

  if (plan.semantic) {
    if (mode === "highlights") {
      return {
        tag: `模型精选 · ${scopeLabel}`,
        tone: "model",
        highlightsNote: plan.semanticScope === "visual_and_dialogue"
          ? "模型结合了缩略图与本次授权范围内的识音文字（未发原音）。请回放核对动作衔接、对白连贯和音量。"
          : "模型仅参考了每段的首、中、尾无声缩略图（未读对白文字）。请回放核对动作衔接、台词连贯和音量。",
      };
    }
    return { tag: "模型语义精选", tone: "model", highlightsNote: "" };
  }

  if (mode === "highlights" && (plan.semanticScope === "visual_only" || plan.semanticScope === "visual_and_dialogue")) {
    if (isPartialRange) {
      return {
        tag: `局部模型精选 · ${scopeLabel}`,
        tone: "edited",
        highlightsNote: `本版已对选定范围执行模型${scopeLabel}精选，范围外沿用之前的选择。请回放核对整片顺序、衔接与时长。`,
      };
    }
    if (isManualSplit) {
      return {
        tag: `人工已改 · 原模型${scopeLabel}精选`,
        tone: "edited",
        highlightsNote: `你已人工分割调整边界（原稿参考模型${scopeLabel}精选，新切点未经模型重新分析）。请回放核对衔接。`,
      };
    }
    return {
      tag: `局部/已改 · 含模型${scopeLabel}精选`,
      tone: "edited",
      highlightsNote: `本版包含模型${scopeLabel}精选结果，且经过局部范围合并或后续人工调整（未整片重算）。请回放核对衔接与时长。`,
    };
  }

  if (mode === "speech" && isPartialRange) {
    return { tag: "局部模型精选 · 语义", tone: "edited", highlightsNote: "" };
  }

  return {
    tag: "本地初筛",
    tone: "local",
    highlightsNote: "画质初筛不会判断具体动作，请回看选段和衔接。",
  };
}

/**
 * ready 态仍保留当前版选段，但带有非默认 stage（如上次模型精选超限/中断回退）时：
 * 若后端已写明未采用/保留原选段则原样展示；若仅为未包装的校验提示且当前保留版实际合规，
 * 明确说明是上次分析未采用且当前版仍可继续使用，避免误导用户以为眼前原版超限或不可确认。
 */
function formatReadyStageNotice(stage: string, revision: number, currentPlanValid: boolean): string {
  const trimmed = stage.trim();
  if (!trimmed || trimmed === "等待确认选段") return "";
  if (!currentPlanValid) return trimmed;
  if (/(?:未采用|已保留(?:原|第)|原选段未变|原建议)/u.test(trimmed)) return trimmed;
  return `上次模型分析结果未采用（${trimmed}），当前仍保留第 ${revision} 版，可直接预览、调整或确认剪辑。`;
}

export interface FinishedVideoFeedback {
  jobId: string;
  runId: string;
  resolution: Extract<FinishedVideoResolution, { kind: "ambiguous" | "cleaned" | "missing" | "error" }>;
}

type StandaloneProps = {
  onStatus?: (status: { conversation: string; label: string }) => void;
  conversation: string;
  revision: string;
  artifacts: ArtifactHead[];
  revisions: Record<string, ArtifactRevision>;
  runs: Run[];
  works?: Work[];
  referenceErrors?: Record<string, string>;
  openArtifact: (id: string, version: string) => void;
  openRun: (id: string) => void;
  onPlayFinished?: (job: EditJob) => void;
};

export interface EditSummaryListProps {
  session: EditSession;
  works: readonly Work[];
  artifacts: readonly ArtifactHead[];
  revisions: Readonly<Record<string, ArtifactRevision>>;
  runs: readonly Run[];
  referenceErrors?: Readonly<Record<string, string>> | undefined;
  finishedFeedback?: FinishedVideoFeedback | null | undefined;
  onOpenJob: (jobId: string, options?: { workId?: string; focusConfirm?: boolean; focusIssue?: boolean; decisionRevision?: number | null }) => void;
  onPlayFinished: (job: EditJob) => void;
  onSelectCandidate?: ((candidate: Extract<FinishedVideoResolution, { kind: "ambiguous" }>["candidates"][number]) => void) | undefined;
  onOpenRun: (runId: string) => void;
  onContinueModify?: ((job: EditJob) => void) | undefined;
}

export interface EditReviewStageProps {
  session: EditSession;
  job: EditJob;
  work?: Work | undefined;
  artifacts: readonly ArtifactHead[];
  revisions: Readonly<Record<string, ArtifactRevision>>;
  runs: readonly Run[];
  referenceErrors?: Readonly<Record<string, string>> | undefined;
  finishedFeedback?: FinishedVideoFeedback | null | undefined;
  narrow?: boolean | undefined;
  onBack?: (() => void) | undefined;
  openArtifact: (id: string, version: string) => void;
  openRun: (id: string) => void;
  onPlayFinished?: ((job: EditJob) => void) | undefined;
  onSelectCandidate?: ((candidate: Extract<FinishedVideoResolution, { kind: "ambiguous" }>["candidates"][number]) => void) | undefined;
  onContinueModify?: ((job: EditJob) => void) | undefined;
  onOpenFinishedRecut?: ((job: EditJob) => void) | undefined;
}

/** 独立挂载入口（兼容单测直接渲染）；工作台主路径使用共享 session 的 EditSummaryList + EditReviewStage。 */
export function EditSuggestions(props: StandaloneProps) {
  const session = useEditSession({
    conversationId: props.conversation,
    enabled: true,
    revisionKey: props.revision,
    works: props.works ?? [],
    runs: props.runs,
    persistTarget: false,
    onStatus: props.onStatus,
  });
  return (
    <>
      {session.listError && (
        <p role="alert">
          剪辑进度未同步：{session.listError}{" "}
          <button type="button" onClick={session.refresh}>重新读取</button>
        </p>
      )}
      {session.jobs.map(job => (
        <EditReviewBody
          key={job.id}
          session={session}
          job={job}
          work={props.works?.find(w => w.id === job.workId)}
          artifacts={props.artifacts}
          revisions={props.revisions}
          runs={props.runs}
          referenceErrors={props.referenceErrors}
          openArtifact={props.openArtifact}
          openRun={props.openRun}
          onPlayFinished={props.onPlayFinished}
          standalone
        />
      ))}
    </>
  );
}

function FinishedVideoFeedbackPanel({
  feedback,
  job,
  onPlayFinished,
  onSelectCandidate,
  onOpenRun,
}: {
  feedback: FinishedVideoFeedback;
  job: EditJob;
  onPlayFinished: (job: EditJob) => void;
  onSelectCandidate?: ((candidate: Extract<FinishedVideoResolution, { kind: "ambiguous" }>["candidates"][number]) => void) | undefined;
  onOpenRun: (runId: string) => void;
}) {
  const { resolution } = feedback;
  if (resolution.kind === "ambiguous") {
    return (
      <div className="edit-finished-feedback" role="region" aria-label="选择要播放的成片视频">
        <p>本次制作产出多条视频，请选择要播放的版本：</p>
        <div className="edit-finished-candidates">
          {resolution.candidates.map((candidate, index) => (
            <button
              key={`${candidate.ref.artifactId}:${candidate.ref.revisionId}`}
              type="button"
              onClick={() => onSelectCandidate?.(candidate)}
            >
              <Play size={13} />
              {candidate.title}
              {candidate.revisionNumber ? ` v${candidate.revisionNumber}` : ` #${index + 1}`}
              {candidate.durationMs != null ? ` · ${formatDurationText(candidate.durationMs)}` : ""}
            </button>
          ))}
        </div>
        <button type="button" className="edit-link-btn" onClick={() => onOpenRun(feedback.runId)}>查看制作记录</button>
      </div>
    );
  }
  return (
    <div className="edit-finished-feedback" role="alert">
      <p>{resolution.message}</p>
      <div className="edit-summary-actions">
        <button type="button" onClick={() => onPlayFinished(job)}>重试读取成片</button>
        <button type="button" className="edit-link-btn" onClick={() => onOpenRun(feedback.runId)}>查看制作记录</button>
      </div>
    </div>
  );
}

/** 对话栏紧凑摘要卡：不重复拉取列表、不重复轮询、不内嵌播放器；仅展示状态事实并精确跳入对应作品任务。 */
export function EditSummaryList({
  session,
  works,
  artifacts,
  revisions,
  runs,
  referenceErrors = {},
  finishedFeedback,
  onOpenJob,
  onPlayFinished,
  onSelectCandidate,
  onOpenRun,
  onContinueModify,
}: EditSummaryListProps) {
  if (!session.listError && session.jobs.length === 0) return null;
  return (
    <div className="frame-edit-summary-list" aria-label="剪辑方案摘要">
      {session.listError && (
        <p className="edit-summary-alert" role="alert">
          剪辑进度未同步：{session.listError}{" "}
          <button type="button" onClick={session.refresh}>重新读取</button>
        </p>
      )}
      {session.jobs.map(job => (
        <EditSummaryCard
          key={job.id}
          session={session}
          job={job}
          work={works.find(item => item.id === job.workId)}
          works={works}
          artifacts={artifacts}
          revisions={revisions}
          runs={runs}
          referenceErrors={referenceErrors}
          finishedFeedback={finishedFeedback?.jobId === job.id ? finishedFeedback : null}
          onOpenJob={onOpenJob}
          onPlayFinished={onPlayFinished}
          onSelectCandidate={onSelectCandidate}
          onOpenRun={onOpenRun}
          onContinueModify={onContinueModify}
        />
      ))}
    </div>
  );
}

function EditSummaryCard({
  session,
  job,
  work,
  works,
  artifacts,
  revisions,
  runs,
  referenceErrors,
  finishedFeedback,
  onOpenJob,
  onPlayFinished,
  onSelectCandidate,
  onOpenRun,
  onContinueModify,
}: {
  session: EditSession;
  job: EditJob;
  work: Work | undefined;
  works: readonly Work[];
  artifacts: readonly ArtifactHead[];
  revisions: Readonly<Record<string, ArtifactRevision>>;
  runs: readonly Run[];
  referenceErrors: Readonly<Record<string, string>>;
  finishedFeedback: FinishedVideoFeedback | null;
  onOpenJob: EditSummaryListProps["onOpenJob"];
  onPlayFinished: (job: EditJob) => void;
  onSelectCandidate?: EditSummaryListProps["onSelectCandidate"];
  onOpenRun: (runId: string) => void;
  onContinueModify?: ((job: EditJob) => void) | undefined;
}) {
  const modeTitle = job.mode === "speech" ? "口播剪辑" : "实拍选段";
  const heading = work ? `${work.title} · ${modeTitle}` : modeTitle;
  const plan = job.decision;
  const boundRun = job.runId ? runs.find(run => run.id === job.runId) : undefined;
  const busy = session.busyJobId === job.id;
  const cmdError = session.commandErrorByJob[job.id];
  const isSelected = session.activeTarget?.jobId === job.id;
  const viewingOld = isSelected && session.viewingHistorical;

  // 1. 等待 / 分析中 / 模型精选进行中
  if (job.state === "queued" || job.state === "running" || job.contentConsent) {
    return (
      <section className="frame-edit-summary" data-edit-job={job.id} data-state={job.state} data-active={isSelected || undefined}>
        <header className="edit-summary-head">
          <strong>{heading}</strong>
          <span className="edit-status-pill" data-tone="accent">{job.state === "queued" ? "排队中" : "分析中"}</span>
        </header>
        <p className="edit-summary-copy" role="status">{job.stage}，可继续聊天。</p>
        {job.contentConsent && <small className="edit-summary-meta">已发起 {job.sentCalls ?? 0} 次模型请求。取消仅停止后续请求。</small>}
        {cmdError && <p className="edit-summary-alert" role="alert">{cmdError}</p>}
        <div className="edit-summary-actions">
          <button
            type="button"
            className="edit-primary-btn"
            data-edit-trigger={job.id}
            onClick={() => onOpenJob(job.id, { workId: job.workId })}
          >
            查看进度
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void session.submitCommand(job, { action: "cancel" })}
          >
            取消分析
          </button>
        </div>
      </section>
    );
  }

  // 2. 已提交渲染中
  if (job.state === "submitted" && boundRun?.state !== "succeeded" && boundRun?.state !== "failed" && boundRun?.state !== "cancelled") {
    const totalOps = boundRun?.operations.length ?? 0;
    const doneOps = boundRun?.operations.filter(op => op.state === "succeeded").length ?? 0;
    return (
      <section className="frame-edit-summary" data-edit-job={job.id} data-state="rendering" data-active={isSelected || undefined}>
        <header className="edit-summary-head">
          <strong>{heading}{plan ? ` · 第 ${plan.revision} 版` : ""}</strong>
          <span className="edit-status-pill" data-tone="accent">渲染中</span>
        </header>
        <p className="edit-summary-copy" role="status">
          已确认{plan ? `第 ${plan.revision} 版` : "选段"}
          {boundRun
            ? totalOps > 0 ? ` · 已完成 ${doneOps}/${totalOps} 步` : ` · ${job.stage}`
            : " · 正在同步制作进度…"}
        </p>
        <div className="edit-summary-actions">
          <button
            type="button"
            className="edit-primary-btn"
            data-edit-trigger={job.id}
            onClick={() => (job.runId ? (!boundRun ? onPlayFinished(job) : onOpenRun(job.runId)) : onOpenJob(job.id, { workId: job.workId }))}
          >
            {boundRun ? "查看进度" : "查看成片或进度"}
          </button>
          <button type="button" onClick={() => onOpenJob(job.id, { workId: job.workId })}>查看方案</button>
        </div>
      </section>
    );
  }

  // 3. 成片成功（旧会话成功版也必须一眼可见播放入口，同作品多版本通过修订号+时长明确区分）
  if (job.state === "submitted" && boundRun?.state === "succeeded") {
    const resolved = resolveRunFinishedVideo(boundRun, works, artifacts, revisions, referenceErrors);
    const resolvedRev = resolved.kind === "review_target" || resolved.kind === "artifact_revision" ? resolved.revision : null;
    const media = resolvedRev?.content.format === "media" ? resolvedRev.content : null;
    const versionInfo = describeEditFinishedVersion(job, boundRun, works, artifacts, revisions, session.jobs);
    const durationMs = versionInfo.durationMs;
    const posterSrc = media && !resolvedRev?.archivedAt ? blobUrl(media.blobId, "poster") : null;
    const downloadHref = media && !resolvedRev?.archivedAt ? `${blobUrl(media.blobId)}?download=1` : null;
    return (
      <section className="frame-edit-summary" data-edit-job={job.id} data-state="succeeded" data-active={isSelected || undefined}>
        <header className="edit-summary-head">
          <strong>{heading}{versionInfo.versionTag ? ` · ${versionInfo.versionTag}` : plan ? ` · 第 ${plan.revision} 版` : ""}</strong>
          <span className="edit-status-pill" data-tone={versionInfo.isOlderThanCurrent ? "accent" : "green"}>
            {versionInfo.isOlderThanCurrent ? "历史成片" : "已成片"}
          </span>
        </header>
        <div className="edit-summary-succeeded">
          {posterSrc && (
            <img className="edit-summary-poster" src={posterSrc} alt={`${heading}成片封面`} width={72} height={48} loading="lazy" />
          )}
          <div>
            <p className="edit-summary-copy">
              {durationMs != null ? `成片 ${formatDurationText(durationMs)}` : "成片已就绪"}
              {versionInfo.revisionNumber != null ? ` · 视频 v${versionInfo.revisionNumber}` : ""}
            </p>
            {plan && (
              <small className="edit-summary-meta">
                基于选段第 {plan.revision} 版生成
                {versionInfo.isOlderThanCurrent && versionInfo.currentVersionTag ? ` · 最新已更新至 ${versionInfo.currentVersionTag}` : ""}
              </small>
            )}
          </div>
        </div>
        {finishedFeedback && (
          <FinishedVideoFeedbackPanel
            feedback={finishedFeedback}
            job={job}
            onPlayFinished={onPlayFinished}
            onSelectCandidate={onSelectCandidate}
            onOpenRun={onOpenRun}
          />
        )}
        <div className="edit-summary-actions">
          <button
            type="button"
            className="edit-primary-btn"
            data-edit-trigger={job.id}
            onClick={() => onPlayFinished(job)}
          >
            <Play size={13} />播放成片{versionInfo.versionTag ? ` · ${versionInfo.versionTag}` : ""}
          </button>
          {onContinueModify && (
            <button type="button" onClick={() => onContinueModify(job)}>继续修改</button>
          )}
          {downloadHref && (
            <a className="edit-download-link" href={downloadHref} download>
              <Download size={13} />下载
            </a>
          )}
          <button type="button" onClick={() => onOpenJob(job.id, { workId: job.workId })}>查看方案</button>
          {job.runId && (
            <button type="button" className="edit-link-btn" onClick={() => onOpenRun(job.runId!)}>制作记录</button>
          )}
        </div>
      </section>
    );
  }

  // 4. 失败或取消（含渲染失败/取消）
  const renderFailed = job.state === "submitted" && (boundRun?.state === "failed" || boundRun?.state === "cancelled");
  if (job.state === "failed" || job.state === "cancelled" || renderFailed) {
    const reason = renderFailed
      ? boundRun?.issue?.message ?? "本次剪辑未完成。"
      : job.stage || (job.state === "cancelled" ? "分析已取消。" : "分析未完成。");
    return (
      <section className="frame-edit-summary" data-edit-job={job.id} data-state={renderFailed ? "failed" : job.state} data-active={isSelected || undefined}>
        <header className="edit-summary-head">
          <strong>{heading}{plan ? ` · 第 ${plan.revision} 版` : ""}</strong>
          <span className="edit-status-pill" data-tone="amber">{job.state === "cancelled" || boundRun?.state === "cancelled" ? "已取消" : "未完成"}</span>
        </header>
        <p className="edit-summary-copy" role="alert">
          {reason}{plan ? " 原建议仍在，可复核或重开后再确认。" : ""}
        </p>
        {cmdError && <p className="edit-summary-alert" role="alert">{cmdError}</p>}
        <div className="edit-summary-actions">
          {plan ? (
            <button
              type="button"
              className="edit-primary-btn"
              data-edit-trigger={job.id}
              onClick={() => onOpenJob(job.id, { workId: job.workId })}
            >
              原版复核
            </button>
          ) : job.state === "failed" ? (
            <button
              type="button"
              className="edit-primary-btn"
              disabled={busy}
              onClick={() => void session.submitCommand(job, { action: "retry" })}
            >
              重试分析
            </button>
          ) : (
            <button
              type="button"
              className="edit-primary-btn"
              disabled={busy}
              onClick={() => void session.submitCommand(job, { action: "reopen" })}
            >
              重新分析原片
            </button>
          )}
          {plan && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void session.submitCommand(job, { action: "reopen" })}
            >
              重开建议
            </button>
          )}
          {job.runId && (
            <button type="button" className="edit-link-btn" onClick={() => onOpenRun(job.runId!)}>制作记录</button>
          )}
        </div>
      </section>
    );
  }

  // 5. 建议就绪
  if (!plan) return null;
  const byId = new Map(plan.items.map(item => [item.id, item]));
  const kept = plan.order.map(id => byId.get(id)).filter((item): item is EditCandidate => Boolean(item));
  const summaryCanvas = editCanvas(job.sources, kept, plan.canvas);
  const summaryTimeline = buildEditTimeline(job.sources, plan.items, plan.order, {
    assembly: resolveActiveEditAssembly(job.mode, plan),
    canvas: summaryCanvas,
  });
  const stats = computeDurationSummary(job.sources, kept, summaryTimeline.totalDurationMs);
  const chosen = new Set(plan.order);
  const captionChanged = plan.captions.some(ref => {
    const head = artifacts.find(item => item.id === ref.artifactId);
    return Boolean(head && head.revisionId !== ref.revisionId);
  });
  const requirements = plan.coverage ?? [];
  const hasCoverageIssue = requirements.some(
    c => c.state === "missing" || c.state === "omitted" || (c.state === "conflict" && !c.candidates.some(id => chosen.has(id))),
  );
  const overHardDuration = summaryTimeline.totalDurationMs > 120_000
    ? `成片总长 ${formatDurationText(summaryTimeline.totalDurationMs)} 超过 2 分钟上限，请改选后再确认。`
    : null;
  const overSummaryPhysical = summaryTimeline.groups.length > 24
    ? `合并相邻同源区间后仍有 ${summaryTimeline.groups.length} 个物理段（上限 24 段），请减少剪点。`
    : null;
  const selectionProblem = overSummaryPhysical
    ?? overHardDuration
    ?? selectionIssue(kept, summaryTimeline.totalDurationMs, plan.budgetMs ?? job.targetMs);
  const hasBlockingIssue = Boolean(captionChanged || hasCoverageIssue || selectionProblem);
  const stageNotice = formatReadyStageNotice(job.stage, plan.revision, !hasBlockingIssue);
  const hasAudio = kept.some(item => job.sources[item.slot]?.hasAudio);
  const selectionOriginLabel = describeSelectionOrigin(job.mode, plan).tag;
  const oldSummaryDurationMs = viewingOld && session.activeDecision
    ? buildEditTimeline(job.sources, session.activeDecision.items, session.activeDecision.order, {
        assembly: resolveActiveEditAssembly(job.mode, session.activeDecision),
        canvas: editCanvas(
          job.sources,
          session.activeDecision.order
            .map(id => session.activeDecision!.items.find(c => c.id === id))
            .filter((item): item is EditCandidate => Boolean(item)),
          session.activeDecision.canvas,
        ),
      }).totalDurationMs
    : null;

  return (
    <section
      className="frame-edit-summary"
      data-edit-job={job.id}
      data-state="ready"
      data-ready="true"
      data-active={isSelected || undefined}
    >
      <header className="edit-summary-head">
        <strong>{heading} · 第 {plan.revision} 版</strong>
        <span className="edit-status-pill" data-tone="amber">{hasBlockingIssue ? "需核对" : "待确认"}</span>
      </header>
      <p className="edit-summary-metrics">
        原片 {formatDurationText(stats.sourceTotalMs)} → 这版 {formatDurationText(stats.outputDurationMs)}
        {stats.removedDurationMs > 0 ? `，移除 ${formatDurationText(stats.removedDurationMs)}` : "，未删减"}
        {hasAudio ? " · 保留原声" : " · 无声原片"} · {selectionOriginLabel}
      </p>
      <p className="edit-summary-copy" role={!hasBlockingIssue && stageNotice ? "status" : undefined}>
        {captionChanged
          ? "字幕已更新，请先按校对版更新依据再确认剪辑。"
          : hasCoverageIssue
            ? "存在未定位、未保留或说法冲突的核对事项，请定位原声核对。"
            : selectionProblem
              ? selectionProblem
              : stageNotice || summarizeRemovals(job.sources, kept)}
      </p>
      {viewingOld && session.activeDecision && (
        <p className="edit-summary-history-note">
          正在查看历史只读版 v{session.activeDecision.revision}（{formatDurationText(oldSummaryDurationMs ?? session.activeDecision.durationMs)}）
          <button type="button" className="edit-link-btn" onClick={() => onOpenJob(job.id, { workId: job.workId, decisionRevision: null })}>
            回到当前方案
          </button>
        </p>
      )}
      {cmdError && <p className="edit-summary-alert" role="alert">{cmdError}</p>}
      <div className="edit-summary-actions">
        <button
          type="button"
          className="edit-primary-btn"
          data-edit-trigger={job.id}
          onClick={() => onOpenJob(job.id, { workId: job.workId, focusIssue: hasBlockingIssue })}
        >
          {hasBlockingIssue ? "定位核对" : `预览这版 · ${formatDurationText(stats.outputDurationMs)}`}
        </button>
      </div>
    </section>
  );
}

/** 工作台主区/手机全宽审片主体（E1 + E2）。 */
export function EditReviewStage(props: EditReviewStageProps) {
  return <EditReviewBody {...props} standalone={false} />;
}

function EditReviewBody({
  session,
  job,
  work,
  artifacts,
  revisions,
  runs,
  referenceErrors = {},
  finishedFeedback,
  narrow = false,
  onBack,
  openArtifact,
  openRun,
  onPlayFinished,
  onSelectCandidate,
  onOpenFinishedRecut,
  standalone = false,
}: EditReviewStageProps & { standalone?: boolean }) {
  const [localOld, setLocalOld] = useState<EditDecision>();
  const [localReading, setLocalReading] = useState(false);
  const [localVersionError, setLocalVersionError] = useState("");
  const localVersionReq = useRef(0);

  const [warning, setWarning] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panelMode, setPanelMode] = useState<"none" | "adjust" | "removed">("none");
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [expandBoundaries, setExpandBoundaries] = useState(false);
  const [playheadOutputMs, setPlayheadOutputMs] = useState(0);
  const [seekRequest, setSeekRequest] = useState<{ outputMs: number; autoplay?: boolean; nonce: number } | null>(null);
  const [inspectRequest, setInspectRequest] = useState<SourceInspectRequest | null>(null);
  const [activeJumpCutIndex, setActiveJumpCutIndex] = useState(0);
  const [dragOrderIndex, setDragOrderIndex] = useState<number | null>(null);

  const [subtitleMode, setSubtitleMode] = useState<"soft" | "burn_in">("soft");
  const [approved, setApproved] = useState("");
  const [checked, setChecked] = useState("");
  const [transfer, setTransfer] = useState("");
  const [part, setPart] = useState(0);
  const [contentScope, setContentScope] = useState<HighlightsContentScope>("visual_only");
  const [split, setSplit] = useState<{ id: string; seconds: string }>();

  const join = useRef<HTMLAudioElement | null>(null);
  const stopJoin = () => {
    const audio = join.current;
    if (!audio) return;
    join.current = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  };

  const stageHeading = useRef<HTMLHeadingElement>(null);
  const modifyPanelRef = useRef<HTMLElement>(null);
  const modifyPrimaryBtnRef = useRef<HTMLButtonElement>(null);
  const comparison = useRef<HTMLDetailsElement>(null);
  const keywords = useRef<HTMLInputElement>(null);
  const confirmArea = useRef<HTMLDivElement>(null);
  const consentDetailsRef = useRef<HTMLDetailsElement>(null);
  const consentSummaryRef = useRef<HTMLElement>(null);
  const timelineStripRef = useRef<HTMLDivElement>(null);
  const nonceRef = useRef(0);
  const pendingJumpAfterInspectRef = useRef<{ outputMs: number; autoplay: boolean } | null>(null);
  // 仅在同 job 分割成功升版后一次性恢复相同源时间（优先右半）；切历史版、换 job 或失败均清空，不套用旧定位。
  const pendingSplitRestoreRef = useRef<{
    jobId: string;
    expectedRevision: number;
    slot: number;
    sourceMs: number;
    rightId: string;
  } | null>(null);

  const usingSharedSelection = !standalone && session.activeTarget?.jobId === job.id;
  const old = usingSharedSelection
    ? (session.viewingHistorical ? session.activeDecision ?? undefined : undefined)
    : localOld;
  const reading = usingSharedSelection ? session.readingVersion : localReading;
  const versionErr = usingSharedSelection ? session.versionError : localVersionError;
  const plan = old ?? job.decision;
  const commandBusy = session.busyJobId === job.id;
  const commandError = session.commandErrorByJob[job.id] ?? "";
  const commandErrorCode = session.commandErrorCodeByJob[job.id] ?? "";
  const existingPendingDraft = session.jobs.find(
    candidate => candidate.id !== job.id
      && candidate.workId === job.workId
      && (candidate.state === "ready" || candidate.state === "queued" || candidate.state === "running"),
  ) ?? null;

  const [trackCache, setTrackCache] = useState<Record<string, ArtifactRevision>>({});
  const [trackAttempt, setTrackAttempt] = useState(0);
  const [trackFailed, setTrackFailed] = useState(false);

  const heads = plan?.captions.map(ref => old ? ref.revisionId :
    job.confirmedCaptions?.find(c => c.artifactId === ref.artifactId)?.revisionId ??
    artifacts.find(a => a.id === ref.artifactId)?.revisionId ?? ref.revisionId) ?? [];
  const trackKey = heads.join(",");

  useEffect(() => {
    let active = true;
    setTrackFailed(false);
    plan?.captions.forEach(({ artifactId }, i) => {
      const id = heads[i]!;
      if (revisions[`${artifactId}:${id}`] || trackCache[id]) return;
      void agentApi.readRevision(artifactId, id).then(rev => {
        if (active) setTrackCache(cache => ({ ...cache, [id]: rev }));
      }, () => { if (active) setTrackFailed(true); });
    });
    return () => { active = false; };
  }, [trackKey, plan?.revision, trackAttempt]);

  // 切换任务、版本、选段顺序或字幕时暂停接点音频、清空本版勾选、重置默认无声模式与原片查看态；
  // 仅同任务分割成功升版时恢复到相同源时间（优先右半），其余场景（换 job/切历史版/失败）全部重置。
  const planOrderKey = plan?.order.join(",") ?? "";
  useEffect(() => {
    const splitRestore = pendingSplitRestoreRef.current;
    if (
      splitRestore
      && !old
      && splitRestore.jobId === job.id
      && plan
      && plan.revision === splitRestore.expectedRevision
    ) {
      pendingSplitRestoreRef.current = null;
      const nextKept = plan.order
        .map(id => plan.items.find(c => c.id === id))
        .filter((item): item is EditCandidate => Boolean(item));
      const nextTimeline = buildEditTimeline(job.sources, plan.items, plan.order, {
        assembly: resolveActiveEditAssembly(job.mode, plan),
        canvas: editCanvas(job.sources, nextKept, plan.canvas),
      });
      const targetSub = nextTimeline.subSegments.find(
        sub => sub.candidate.id === splitRestore.rightId
          || (sub.candidate.slot === splitRestore.slot && sub.candidate.startMs === splitRestore.sourceMs),
      ) ?? nextTimeline.subSegments.find(
        sub => sub.candidate.slot === splitRestore.slot
          && splitRestore.sourceMs >= sub.candidate.startMs
          && splitRestore.sourceMs <= sub.candidate.endMs,
      );
      setChecked("");
      setApproved("");
      setTransfer("");
      setPart(0);
      setContentScope("visual_only");
      setSplit(undefined);
      setWarning("");
      setActiveJumpCutIndex(0);
      pendingJumpAfterInspectRef.current = null;
      setInspectRequest(null);
      if (targetSub) {
        const offsetMs = Math.max(0, Math.min(targetSub.durationMs, splitRestore.sourceMs - targetSub.candidate.startMs));
        const outputMs = targetSub.outputStartMs + offsetMs;
        setSelectedId(targetSub.candidate.id);
        setPlayheadOutputMs(outputMs);
        setSeekRequest({ outputMs, autoplay: false, nonce: ++nonceRef.current });
      } else {
        setSelectedId(null);
        setSeekRequest(null);
        setPlayheadOutputMs(0);
      }
      return () => { stopJoin(); };
    }
    pendingSplitRestoreRef.current = null;
    setSelectedId(null);
    setChecked("");
    setApproved("");
    setTransfer("");
    setPart(0);
    setContentScope("visual_only");
    setSplit(undefined);
    setWarning("");
    setActiveJumpCutIndex(0);
    pendingJumpAfterInspectRef.current = null;
    setInspectRequest(null);
    setSeekRequest(null);
    setPlayheadOutputMs(0);
    return () => { stopJoin(); };
  }, [job.id, job.revision, plan?.revision, planOrderKey, trackKey]);

  // 从原片查看态点击成片时间轴或「看跳切」时，待播放器退回双槽位挂载后再派发整版定位，避免被退出恢复位置覆盖。
  useEffect(() => {
    if (!inspectRequest && pendingJumpAfterInspectRef.current) {
      const pending = pendingJumpAfterInspectRef.current;
      pendingJumpAfterInspectRef.current = null;
      setSeekRequest({ outputMs: pending.outputMs, autoplay: pending.autoplay, nonce: ++nonceRef.current });
    }
  }, [inspectRequest]);

  const run = runs.find(r => r.id === job.runId);
  const focusModify = usingSharedSelection && Boolean(session.activeTarget?.focusModify);

  // 从「查看并确认剪辑」进入时自动展开核对区；从「继续修改」进入时聚焦到可执行调整区（绝不自动派生或渲染）；普通进入聚焦标题不弹键盘。
  useEffect(() => {
    if (standalone) return;
    if (session.activeTarget?.jobId !== job.id) return;
    if (session.activeTarget?.focusConfirm) {
      setVerifyOpen(true);
    }
    const frame = requestAnimationFrame(() => {
      if (session.activeTarget?.focusConfirm && confirmArea.current) {
        confirmArea.current.focus({ preventScroll: true });
        confirmArea.current.scrollIntoView?.({ block: "nearest" });
      } else if (session.activeTarget?.focusModify && (modifyPrimaryBtnRef.current || modifyPanelRef.current)) {
        (modifyPrimaryBtnRef.current ?? modifyPanelRef.current)?.focus({ preventScroll: true });
        modifyPanelRef.current?.scrollIntoView?.({ block: "nearest" });
      } else {
        stageHeading.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [standalone, job.id, session.activeTarget?.focusConfirm, session.activeTarget?.focusModify, job.runId, run?.state]);

  const writable = !old && job.state === "ready" && !commandBusy && !reading;
  const submit = async (action: EditActionPayload) => {
    stopJoin();
    pendingJumpAfterInspectRef.current = null;
    setInspectRequest(null);
    const receipt = await session.submitCommand(job, action);
    if (receipt) {
      setSplit(undefined);
      setTransfer("");
      setApproved("");
      if (receipt.state !== "ready") setVerifyOpen(false);
    }
    return receipt;
  };

  const changeVersion = async (n: number) => {
    stopJoin();
    pendingSplitRestoreRef.current = null;
    setSplit(undefined);
    setTransfer("");
    setContentScope("visual_only");
    setApproved("");
    setWarning("");
    setSelectedId(null);
    setActiveJumpCutIndex(0);
    pendingJumpAfterInspectRef.current = null;
    setInspectRequest(null);
    setVerifyOpen(false);
    if (usingSharedSelection) {
      await session.selectDecisionRevision(job, n);
      return;
    }
    const request = ++localVersionReq.current;
    setLocalReading(true);
    setLocalVersionError("");
    try {
      const snapshot = n === job.decision?.revision
        ? undefined
        : (await agentApi.readEdit(session.conversationId!, job.id, n)).decision;
      if (request === localVersionReq.current) setLocalOld(snapshot);
    } catch (error) {
      if (request === localVersionReq.current) setLocalVersionError(error instanceof Error ? error.message : "读取历史版本失败");
    } finally {
      if (request === localVersionReq.current) setLocalReading(false);
    }
  };

  const title = job.mode === "speech" ? "口播剪辑" : "实拍选段";
  const stageTitle = work ? `${work.title} · ${title}` : title;
  const errors = (
    <>
      {versionErr && <p role="alert">{versionErr}</p>}
      {warning && <p role="alert">{warning}</p>}
      {commandError && (
        <div role="alert" className="edit-command-alert">
          <span>{commandError}</span>
          {commandErrorCode === "STALE_REVISION" && (
            <button type="button" onClick={session.refresh}>刷新当前状态</button>
          )}
          {commandErrorCode === "RUN_BUSY" && existingPendingDraft && (
            <button type="button" onClick={() => session.openJob(existingPendingDraft.id, { workId: existingPendingDraft.workId })}>
              查看已有待确认草稿
            </button>
          )}
        </div>
      )}
    </>
  );

  const stageHeaderBar = !standalone ? (
    <div className="edit-stage-topbar">
      {onBack && (
        <button type="button" className="edit-back-btn" onClick={() => { stopJoin(); setInspectRequest(null); onBack(); }}>
          <ArrowLeft size={15} />
          {narrow ? "返回对话" : "返回作品"}
        </button>
      )}
      <h2
        ref={stageHeading}
        tabIndex={-1}
        className="edit-stage-title"
        title={`${stageTitle}${plan ? ` · 第 ${plan.revision} 版` : ""}`}
      >
        {stageTitle}{plan ? ` · 第 ${plan.revision} 版` : ""}
      </h2>
      <div className="edit-stage-meta">
        {job.decision && job.decision.revision > 1 && (
          <select
            aria-label="选段版本"
            value={plan?.revision ?? job.decision.revision}
            onChange={event => void changeVersion(Number(event.target.value))}
          >
            {Array.from({ length: job.decision.revision }, (_, i) => (
              <option key={i} value={i + 1}>v{i + 1}{i + 1 === job.decision!.revision ? "（当前）" : "（历史）"}</option>
            ))}
          </select>
        )}
        <span
          className="edit-status-pill"
          data-tone={old ? "accent" : job.state === "submitted" && run?.state === "succeeded" ? "green" : "amber"}
        >
          {old ? "历史只读" : job.state === "submitted" ? (run?.state === "succeeded" ? "已成片" : run?.state === "failed" || run?.state === "cancelled" ? "未完成" : "渲染中") : job.state === "cancelled" ? "已取消" : "待确认"}
        </span>
      </div>
    </div>
  ) : null;

  if (!plan || job.contentConsent) {
    return (
      <section className={`frame-edits${standalone ? "" : " frame-edits-stage"}`} data-edit-job={job.id}>
        {stageHeaderBar}
        <header>
          <strong>{title}</strong>
          <button type="button" disabled={commandBusy} onClick={session.refresh}>刷新</button>
        </header>
        <div>{job.goal}</div>
        <p role="status">{job.stage}</p>
        {errors}
        {job.contentConsent && <small>已发起 {job.sentCalls ?? 0} 次模型请求。取消仅停止后续请求。</small>}
        <div className="edit-summary-actions">
          {job.state === "failed" && (
            <button type="button" disabled={commandBusy} onClick={() => void submit({ action: "retry" })}>重试分析</button>
          )}
          {job.state === "cancelled" && (
            <button type="button" disabled={commandBusy} onClick={() => void submit({ action: "reopen" })}>重新分析原片</button>
          )}
          {job.state !== "cancelled" && (
            <button type="button" disabled={commandBusy} onClick={() => void submit({ action: "cancel" })}>取消分析</button>
          )}
        </div>
      </section>
    );
  }

  const tracks = plan.captions.map((ref, slot) => {
    const head = artifacts.find(a => a.id === ref.artifactId);
    const confirmed = job.confirmedCaptions?.find(c => c.artifactId === ref.artifactId);
    const revisionId = old ? ref.revisionId : confirmed?.revisionId ?? head?.revisionId ?? ref.revisionId;
    const revision = revisions[`${ref.artifactId}:${revisionId}`] ?? trackCache[revisionId];
    return {
      artifactId: ref.artifactId,
      revisionId,
      number: head?.revisionId === revisionId ? head.revisionNumber : revision?.revisionNumber,
      slot,
      changed: revisionId !== ref.revisionId,
      content: revision?.content,
    };
  });
  const projection = captionRows(plan.items, tracks.map(t => (t.content?.format === "subtitles" ? t.content : undefined)));
  const byId = new Map(projection.rows.map(item => [item.id, item]));
  const kept = plan.order.map(id => byId.get(id)).filter((item): item is EditCandidate => Boolean(item));
  const missingSourceCandidates = kept.filter(item => !job.sources[item.slot]);
  const chosen = new Set(plan.order);
  const removed = projection.rows.filter(item => !chosen.has(item.id));
  // 禁止在提前 return 之后调用 React Hooks（防 React #300），以下派生数据均为轻量同步计算。
  const canvas = editCanvas(job.sources, kept, plan.canvas);
  const activeAssembly = resolveActiveEditAssembly(job.mode, plan);
  const timeline = buildEditTimeline(job.sources, projection.rows, plan.order, {
    assembly: activeAssembly,
    canvas,
  });
  const jumpCuts = missingSourceCandidates.length > 0 ? [] : collectSameSourceJumpCuts(job.mode, timeline);
  const currentJumpCutIndex = jumpCuts.length > 0 ? Math.min(activeJumpCutIndex, jumpCuts.length - 1) : 0;
  const stats = computeDurationSummary(job.sources, kept, timeline.totalDurationMs);
  const removalSummary = summarizeRemovals(job.sources, kept);
  const hasAudio = kept.some(item => job.sources[item.slot]?.hasAudio);

  const selectedSub = timeline.subSegments.find(
    sub => sub.candidate.id === selectedId
      && playheadOutputMs >= sub.outputStartMs
      && (playheadOutputMs < sub.outputEndMs || (sub.subIndex === timeline.subSegments.length - 1 && playheadOutputMs <= sub.outputEndMs)),
  ) ?? timeline.subSegments.find(sub => sub.candidate.id === selectedId) ?? timeline.subSegments[0] ?? null;
  const selectedGroup = selectedSub
    ? timeline.groups.find(group => group.subSegments.includes(selectedSub)) ?? timeline.groups[0] ?? null
    : timeline.groups[0] ?? null;
  const selectedCandidate = selectedId ? byId.get(selectedId) ?? selectedSub?.candidate : selectedSub?.candidate;

  const reviewChecks = summarizeReviewChecks({
    mode: job.mode,
    timeline,
    kept,
    removed,
    hasCaptions: plan.captions.length > 0,
  });
  const checks = reviewChecks.entries;
  const currentCheck = checks.findIndex(entry => entry.candidate.id === selectedCandidate?.id);
  const nextCheck = checks.length > 0 ? (currentCheck + 1 === checks.length ? 0 : currentCheck + 1) : 0;
  const locked = plan.items.filter(item => item.locked).map(item => item.id);
  const slots = new Set(kept.map(item => item.slot));
  const captions = tracks.filter(t => slots.has(t.slot)).map(({ artifactId, revisionId }) => ({ artifactId, revisionId }));
  const consent = JSON.stringify([job.revision, plan.plan, captions, subtitleMode, plan.budgetMs, plan.coverage, plan.canvas]);
  const analysisCaptions = plan.captions.map(ref => {
    const head = artifacts.find(a => a.id === ref.artifactId);
    return head ? { artifactId: head.id, revisionId: head.revisionId } : ref;
  });
  const changed = tracks.some(t => t.changed);
  const binding = { plan: plan.plan, captions: analysisCaptions };
  const choose = (variant: "target" | "complete" | "refresh") => void submit({ action: "choose", variant, ...binding });
  const canvasDisplay = formatCanvasDisplay(canvas, plan.canvas ?? "auto");
  const budgetCap = formatBudgetCapLabel(job.targetMs, plan.budgetMs);
  const requirements = plan.coverage ?? [];
  const needsCheck = requirements.some(c => /金额|批准/.test(c.requirement) || c.state === "conflict");
  const size = batchSize(job.mode);
  const limit = size * maxBatches;
  const parts = Math.ceil(plan.items.length / limit);
  const clampedPart = Math.min(part, Math.max(0, parts - 1));
  const first = clampedPart * limit;
  const last = Math.min(first + limit, plan.items.length) - 1;
  const range = parts > 1 ? { first, last } : undefined;
  const batches = Math.ceil((last - first + 1) / size);
  const scopedConsentItems = plan.items.slice(first, last + 1);
  const dialogueStats = highlightsDialogueRangeStats(scopedConsentItems);
  const unverifiedNoDialogue = job.mode === "highlights"
    ? scopedConsentItems.filter(item => item.audioState === "speech_unverified" && !item.dialogue?.trim())
    : [];
  const missingDialogueInPlan = job.mode === "highlights"
    ? plan.items.filter(item => item.audioState === "speech_unverified" && !item.dialogue?.trim() && item.reason.includes("未附对白摘录"))
    : [];
  const anyDialogueInPlan = job.mode === "highlights"
    && (plan.items.some(item => Boolean(item.dialogue)) || missingDialogueInPlan.length > 0);
  const effectiveContentScope: HighlightsContentScope =
    job.mode === "highlights" && contentScope === "visual_and_dialogue" && dialogueStats.dialogueCount > 0
      ? "visual_and_dialogue"
      : "visual_only";
  const sendsCraftTimingSignals = job.mode === "highlights" && effectiveContentScope === "visual_and_dialogue" && !range;
  const dialogueOverLimit = effectiveContentScope === "visual_and_dialogue" && dialogueStats.exceedsCharLimit;
  const originInfo = describeSelectionOrigin(job.mode, plan);
  const transferKey = JSON.stringify([job.revision, plan.plan, job.model, analysisCaptions, range, effectiveContentScope]);
  const indices = new Map(plan.items.map((item, index) => [item.id, index + 1]));
  const openConsentSection = () => {
    if (consentDetailsRef.current) {
      consentDetailsRef.current.open = true;
      consentDetailsRef.current.scrollIntoView?.({ block: "nearest" });
      consentSummaryRef.current?.focus({ preventScroll: true });
    }
  };

  const revise = (order: string[], required = locked) => {
    const problem = sentenceIssue(projection.rows, order) ?? dependencyIssue(projection.rows, order);
    if (problem || changed) { setWarning(problem ?? "请先更新字幕依据。"); return; }
    setWarning("");
    void submit({ action: "revise", order, locked: required });
  };
  const moveOrder = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= plan.order.length || toIndex >= plan.order.length) return;
    const order = [...plan.order];
    order.splice(toIndex, 0, ...order.splice(fromIndex, 1));
    revise(order);
  };
  // L-cut 会把同一候选拆为「主体 + 桥接」两个相邻 group；按共享候选合并为不可拆分的整镜候选块，确保前后移与拖拽改序真实调换相邻候选而非被去重静默吞掉。
  const groupOrderBlocks = (() => {
    const blocks: Array<{ candidateIds: string[]; groupIndices: number[] }> = [];
    const blockIndexByGroup = new Map<number, number>();
    const blockIndexByCandidate = new Map<string, number>();
    for (const group of timeline.groups) {
      const groupCandIds: string[] = [];
      for (const sub of group.subSegments) {
        const id = sub.candidate.id;
        if (!groupCandIds.includes(id)) groupCandIds.push(id);
      }
      if (groupCandIds.length === 0) continue;
      const existingBlockIdx = groupCandIds
        .map(id => blockIndexByCandidate.get(id))
        .find((idx): idx is number => idx !== undefined);
      if (existingBlockIdx !== undefined) {
        const block = blocks[existingBlockIdx]!;
        block.groupIndices.push(group.groupIndex);
        for (const id of groupCandIds) {
          if (!block.candidateIds.includes(id)) {
            block.candidateIds.push(id);
            blockIndexByCandidate.set(id, existingBlockIdx);
          }
        }
        blockIndexByGroup.set(group.groupIndex, existingBlockIdx);
      } else {
        const nextIdx = blocks.length;
        blocks.push({ candidateIds: groupCandIds, groupIndices: [group.groupIndex] });
        for (const id of groupCandIds) blockIndexByCandidate.set(id, nextIdx);
        blockIndexByGroup.set(group.groupIndex, nextIdx);
      }
    }
    return { blocks, blockIndexByGroup };
  })();

  const reorderByGroupBlocks = (fromGroupIdx: number, toGroupIdx: number) => {
    const fromBlock = groupOrderBlocks.blockIndexByGroup.get(fromGroupIdx);
    const toBlock = groupOrderBlocks.blockIndexByGroup.get(toGroupIdx);
    if (fromBlock === undefined || toBlock === undefined || fromBlock === toBlock) return;
    const nextBlocks = [...groupOrderBlocks.blocks];
    const [moved] = nextBlocks.splice(fromBlock, 1);
    nextBlocks.splice(toBlock, 0, moved!);
    const nextOrder = nextBlocks.flatMap(block => block.candidateIds);
    if (nextOrder.length !== plan.order.length || nextOrder.join(",") === plan.order.join(",")) return;
    revise(nextOrder);
  };

  const moveGroupRange = (groupIdx: number, direction: -1 | 1) => {
    const fromBlock = groupOrderBlocks.blockIndexByGroup.get(groupIdx);
    if (fromBlock === undefined) return;
    const targetBlock = fromBlock + direction;
    if (targetBlock < 0 || targetBlock >= groupOrderBlocks.blocks.length) return;
    const nextBlocks = [...groupOrderBlocks.blocks];
    const [moved] = nextBlocks.splice(fromBlock, 1);
    nextBlocks.splice(targetBlock, 0, moved!);
    const nextOrder = nextBlocks.flatMap(block => block.candidateIds);
    if (nextOrder.length !== plan.order.length || nextOrder.join(",") === plan.order.join(",")) return;
    revise(nextOrder);
  };

  const inspectSource = (item: EditCandidate, withContext: boolean) => {
    stopJoin();
    pendingJumpAfterInspectRef.current = null;
    const source = job.sources[item.slot];
    if (!source) {
      setWarning(`来源 ${item.slot + 1} 不可用，可能已被删除，请核对素材列表。`);
      return;
    }
    setSelectedId(item.id);
    setWarning("");
    setInspectRequest({ candidate: item, source, withContext, nonce: ++nonceRef.current });
  };

  const jumpToOutput = (outputMs: number, candidateId?: string, autoplay = false) => {
    stopJoin();
    if (candidateId) setSelectedId(candidateId);
    setPlayheadOutputMs(outputMs);
    if (inspectRequest) {
      pendingJumpAfterInspectRef.current = { outputMs, autoplay };
      setInspectRequest(null);
      return;
    }
    setSeekRequest({ outputMs, autoplay, nonce: ++nonceRef.current });
  };

  const hearJoin = (orderIndex: number) => {
    stopJoin();
    setInspectRequest(null);
    const audio = new Audio(
      `/api/agent/v1/conversations/${encodeURIComponent(session.conversationId!)}/edits/${encodeURIComponent(job.id)}/join?revision=${plan.revision}&right=${orderIndex}`,
    );
    join.current = audio;
    const target = kept[orderIndex];
    if (target) setSelectedId(target.id);
    setWarning("正在试听剪后接点 · 两侧各最多 1 秒，使用预览原声，未混音。");
    audio.onended = () => { if (join.current === audio) setWarning(""); };
    void audio.play().catch(() => { if (join.current === audio) setWarning("接点未能播放，请允许播放或检查原片声音。"); });
  };

  const sentences = new Map<string, string[]>();
  for (const group of sentenceGroups(projection.rows, chosen)) {
    const ids = group.map(c => c.id);
    for (const item of group) if (item.kind === "speech" || item.sentence) sentences.set(item.id, ids);
  }

  const startSplitAtPlayhead = (item: EditCandidate) => {
    const minMs = item.startMs + 250;
    const maxMs = item.endMs - 250;
    let defaultMs = item.frameMs ?? Math.floor((item.startMs + item.endMs) / 2);
    // 若播放头当前落在该片段（含编译后裁剪/桥接子段）内，按该子段的真实音频原片起点反算源时刻。
    if (selectedSub?.candidate.id === item.id && playheadOutputMs >= selectedSub.outputStartMs && playheadOutputMs <= selectedSub.outputEndMs) {
      defaultMs = selectedSub.audioStartMs + (playheadOutputMs - selectedSub.outputStartMs);
    }
    const clampedMs = Math.max(minMs, Math.min(maxMs, Math.round(defaultMs)));
    setSplit({ id: item.id, seconds: formatSecondsShort(clampedMs) });
  };

  const readableSummary = formatCandidateIdsInText(plan.summary, plan.items);
  const summaryConsistent = isSummaryConsistentWithOrder(readableSummary, job.sources, kept);
  const heroAssemblyFeedback = formatHeroAssemblyFeedback(timeline);
  const displayReadableSummary = stripDuplicateAssemblySummary(readableSummary, Boolean(timeline.appliedAssembly));
  const displayAsrNote = formatDisplayAsrNote(plan.asrNote, plan.semanticScope);
  const pendingTracks = tracks.some(t => t.content?.format !== "subtitles");
  const overPhysicalLimit = timeline.groups.length > 24;
  const overCompiledHardCap = timeline.totalDurationMs > 120_000
    ? `成片总长 ${formatDurationText(timeline.totalDurationMs)} 超过 2 分钟上限，请改选后再确认。`
    : null;
  const issue = (missingSourceCandidates.length > 0 ? "部分原片来源已不可用，请检查素材是否已删除。" : null)
    ?? (overPhysicalLimit ? `合并相邻同源区间后仍有 ${timeline.groups.length} 个物理段（上限 24 段），请恢复相邻间隙或删去零散片段。` : null)
    ?? overCompiledHardCap
    ?? (pendingTracks ? (trackFailed ? "尚未读取全部字幕。" : "正在核对字幕版本。") : null)
    ?? (changed ? "字幕已更新，请先按校对版更新依据。" : null)
    ?? projection.issue
    ?? sentenceIssue(projection.rows, plan.order)
    ?? dependencyIssue(projection.rows, plan.order)
    ?? selectionIssue(kept, timeline.totalDurationMs, plan.budgetMs ?? job.targetMs)
    ?? (requirements.some(c => c.state === "missing" || c.state === "omitted" || (c.state === "conflict" && !c.candidates.some(id => chosen.has(id))))
      ? "仍有缺项。请恢复原句、调整要求或选择保全版。"
      : null);
  const canConfirm = Boolean(
    writable
      && issue === null
      && (!needsCheck || checked === consent)
      && (captions.length === 0 || approved === consent),
  );
  const missing = requirements.filter(c => c.state === "missing");
  const jumpToKeywords = (keyword: string) => {
    if (!comparison.current || !keywords.current) return;
    comparison.current.open = true;
    const input = keywords.current;
    input.focus();
    const start = input.value.indexOf(keyword);
    if (start !== -1) input.setSelectionRange(start, start + keyword.length);
  };
  const failed = run?.state === "failed" || run?.state === "cancelled";
  const succeededRun = job.state === "submitted" && run?.state === "succeeded";
  const succeeded = !old && succeededRun;
  const resolvedFinished = succeededRun && run ? resolveRunFinishedVideo(run, work ? [work] : [], artifacts, revisions, referenceErrors) : null;
  const finishedMedia = resolvedFinished && (resolvedFinished.kind === "review_target" || resolvedFinished.kind === "artifact_revision")
    && resolvedFinished.revision?.content.format === "media" && !resolvedFinished.revision.archivedAt
    ? resolvedFinished.revision.content
    : null;
  const finishedVersionInfo = describeEditFinishedVersion(job, run, work ? [work] : [], artifacts, revisions, session.jobs);
  const deriveBaseVideo = finishedVersionInfo.currentVideoRef ?? finishedVersionInfo.finishedRef;
  const latestSucceededJobForWork = (() => {
    const candidates = session.jobs.filter(
      candidate => candidate.id !== job.id
        && candidate.workId === job.workId
        && candidate.state === "submitted"
        && Boolean(candidate.runId)
        && runs.some(r => r.id === candidate.runId && r.state === "succeeded"),
    );
    if (!candidates.length) return null;
    if (finishedVersionInfo.currentVideoRef) {
      const exact = candidates.find(candidate => {
        const candidateRun = runs.find(r => r.id === candidate.runId && r.state === "succeeded");
        return candidateRun?.outputRevisions.some(
          ref => ref.artifactId === finishedVersionInfo.currentVideoRef!.artifactId
            && ref.revisionId === finishedVersionInfo.currentVideoRef!.revisionId,
        );
      });
      if (exact) return exact;
    }
    return candidates.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null;
  })();
  const historicalDiff = old && job.decision ? (() => {
    const curSet = new Set(job.decision.order);
    const oldSet = new Set(old.order);
    const curKept = job.decision.order
      .map(id => job.decision!.items.find(c => c.id === id))
      .filter((item): item is EditCandidate => Boolean(item));
    const curCompiledMs = buildEditTimeline(job.sources, job.decision.items, job.decision.order, {
      assembly: resolveActiveEditAssembly(job.mode, job.decision),
      canvas: editCanvas(job.sources, curKept, job.decision.canvas),
    }).totalDurationMs;
    return {
      added: old.order.filter(id => !curSet.has(id)).length,
      removed: job.decision.order.filter(id => !oldSet.has(id)).length,
      fromMs: curCompiledMs,
      toMs: timeline.totalDurationMs,
    };
  })() : null;

  const formatDuplicateHint = (item: EditCandidate) => {
    if (!item.duplicateOf) return null;
    const dup = byId.get(item.duplicateOf);
    return dup ? `与${formatCandidateSource(dup)}画面近似` : null;
  };

  const renderContextualAdjust = () => {
    if (!selectedSub) {
      return <p className="edit-summary-copy">请先在上方时间轴选择一个连续镜头或子段。</p>;
    }
    const item = selectedSub.candidate;
    const source = selectedSub.source;
    const orderIndex = selectedSub.orderIndex;
    const previous = kept[orderIndex - 1];
    const groupIds = sentences.get(item.id) ?? [item.id];
    const moveSentenceGroup = (at: number) => {
      const rest = plan.order.filter(id => !groupIds.includes(id));
      rest.splice(at, 0, ...groupIds);
      revise(rest);
    };
    const splitSecondsNum = split?.id === item.id ? Number(split.seconds) : NaN;
    const splitAtMs = Number.isFinite(splitSecondsNum) ? Math.round(splitSecondsNum * 1000) : NaN;
    const splitValid = Number.isFinite(splitAtMs) && splitAtMs - item.startMs >= 250 && item.endMs - splitAtMs >= 250;
    const dupHint = formatDuplicateHint(item);

    return (
      <section className="edit-contextual-panel" aria-label="调整选中片段">
        <header className="edit-panel-head">
          <div>
            <strong>
              {selectedGroup
                ? `素材 ${selectedGroup.sourceIndex} · 第 ${selectedGroup.groupIndex + 1} 镜（${formatDurationText(selectedGroup.durationMs)}）`
                : formatCandidateSource(item)}
            </strong>
            <small>
              成片位置 {formatClockMs(selectedSub.outputStartMs)}–{formatClockMs(selectedSub.outputEndMs, true)} · {source.name}
              {selectedSub.isSplitAV
                ? ` · 画面取自素材 ${selectedSub.videoSourceIndex}（${formatSourceRangeText(selectedSub.videoStartMs, selectedSub.videoEndMs)}）`
                : ""}
              {selectedSub.framing ? ` · ${formatFramingPresetLabel(selectedSub.framing)}` : ""}
              {parts > 1 ? ` · 原序 ${indices.get(item.id)}` : ""}
            </small>
          </div>
          {writable && selectedGroup && groupOrderBlocks.blocks.length > 1 && (() => {
            const selectedBlockIdx = groupOrderBlocks.blockIndexByGroup.get(selectedGroup.groupIndex) ?? 0;
            return (
              <div className="edit-keyboard-reorder" role="group" aria-label="调整整镜顺序">
                <button
                  type="button"
                  disabled={selectedBlockIdx <= 0}
                  aria-label="镜头前移"
                  onClick={() => moveGroupRange(selectedGroup.groupIndex, -1)}
                >
                  <ArrowUp size={14} />镜头前移
                </button>
                <button
                  type="button"
                  disabled={selectedBlockIdx >= groupOrderBlocks.blocks.length - 1}
                  aria-label="镜头后移"
                  onClick={() => moveGroupRange(selectedGroup.groupIndex, 1)}
                >
                  <ArrowDown size={14} />镜头后移
                </button>
              </div>
            );
          })()}
        </header>

        {selectedGroup && selectedGroup.subSegments.length > 1 && (
          <div className="edit-subseg-tabs" role="group" aria-label="展开连续镜头内的子段">
            {selectedGroup.subSegments.map((sub, idx) => (
              <button
                key={sub.segmentKey}
                type="button"
                aria-pressed={sub.segmentKey === selectedSub.segmentKey}
                onClick={() => jumpToOutput(sub.outputStartMs, sub.candidate.id, false)}
              >
                第 {idx + 1} 段 · {formatSecondsShort(sub.audioStartMs)}–{formatSecondsShort(sub.audioEndMs)} 秒
                {sub.candidate.locked ? "（必留）" : ""}
              </button>
            ))}
          </div>
        )}

        <div className="edit-selected-detail">
          {item.frameMs !== undefined && (
            <span className="edit-strip">
              {[item.startMs, item.frameMs, Math.max(item.startMs, item.endMs - 100)].map((at, j) => (
                <img key={j} loading="lazy" width={60} height={40} alt={["开始", "中间", "结束"][j]} src={`${blobUrl(source.previewBlobId, "poster")}?atMs=${at}`} />
              ))}
            </span>
          )}
          <div className="edit-line">{item.label}</div>
          <small>
            {formatCandidateIdsInText(item.reason, plan.items)}
            {dupHint ? ` · ${dupHint}` : ""}
            {item.modelRecommended && !item.locked ? " · 模型建议保留（未锁定，可直接删去或分割）" : ""}
            {!source.hasAudio ? " · 无声原片" : ""}
          </small>
          {item.dialogue ? (
            <small className="edit-local-dialogue">
              {plan.semanticScope === "visual_and_dialogue" ? "对白摘录（仅发文字，未发原音）" : "本地对白摘录（未授权不外发）"}：{item.dialogue}
            </small>
          ) : item.audioState === "speech_unverified" && item.reason.includes("未附对白摘录") ? (
            <small className="edit-local-dialogue">
              当前未附对白摘录（分割或切分后不复制原段台词，需回听手工复核；重新联合精选时本段不附对白文字）
            </small>
          ) : null}
        </div>

        <nav className="edit-contextual-actions" aria-label="选中片段操作">
          <button type="button" onClick={() => inspectSource(item, false)}>
            <Play size={13} />{formatCandidateSource(item, "source")}
          </button>
          <button type="button" onClick={() => inspectSource(item, true)}>
            {source.hasAudio ? "听原片前后" : "看原片前后"}
          </button>
          {previous && (previous.slot !== item.slot || previous.endMs !== item.startMs) && (
            source.hasAudio && job.sources[previous.slot]?.hasAudio
              ? <button type="button" onClick={() => hearJoin(orderIndex)}>试听剪后接点</button>
              : <small>接点含无声段</small>
          )}
          {writable && item.kind === "speech" && groupIds[0] === item.id && (
            <>
              <button type="button" disabled={!orderIndex} onClick={() => moveSentenceGroup(0)}>整句移到开头</button>
              <label>
                移至{" "}
                <input
                  key={`${plan.revision}-${item.id}`}
                  type="number"
                  aria-label="整句移至"
                  min={1}
                  max={kept.length - groupIds.length + 1}
                  defaultValue={orderIndex + 1}
                  onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                  onBlur={e => {
                    const to = e.currentTarget.valueAsNumber - 1;
                    if (Number.isInteger(to) && e.currentTarget.validity.valid && to !== orderIndex) moveSentenceGroup(to);
                    else e.currentTarget.value = String(orderIndex + 1);
                  }}
                />
              </label>
            </>
          )}
          {writable && item.kind === "scene" && !item.locked && item.endMs - item.startMs >= 500 && (
            <button type="button" onClick={() => startSplitAtPlayhead(item)}>
              <Scissors size={13} />在播放头处分割
            </button>
          )}
          {writable && (
            <>
              <button
                type="button"
                disabled={item.requiredRange}
                aria-label={item.locked ? "解锁" : "锁定必留"}
                onClick={() => revise(plan.order, item.locked ? locked.filter(id => id !== item.id) : [...locked, item.id])}
              >
                {item.locked ? <Lock size={14} /> : <LockOpen size={14} />}
                {item.locked ? "必留" : "锁定"}
              </button>
              <button type="button" disabled={orderIndex === 0} aria-label="上移" onClick={() => moveOrder(orderIndex, orderIndex - 1)}>
                <ArrowUp size={14} />前移
              </button>
              <button type="button" disabled={orderIndex + 1 === kept.length} aria-label="下移" onClick={() => moveOrder(orderIndex, orderIndex + 1)}>
                <ArrowDown size={14} />后移
              </button>
              <button
                type="button"
                disabled={groupIds.some(id => byId.get(id)?.locked) || kept.length <= groupIds.length}
                onClick={() => {
                  const ids = new Set(groupIds);
                  revise(plan.order.filter(id => !ids.has(id)));
                }}
              >
                <Trash2 size={13} />删去{groupIds.length > 1 && "整句"}
              </button>
            </>
          )}
        </nav>

        {writable && kept.length === 1 && <small>至少保留一段。要换掉最后一段，请先恢复其他片段。</small>}

        {writable && split?.id === item.id && (
          <form
            className="edit-split-form"
            onSubmit={event => {
              event.preventDefault();
              if (!splitValid) {
                setWarning("分割位置两侧各需保留至少 0.25 秒。");
                return;
              }
              pendingSplitRestoreRef.current = {
                jobId: job.id,
                expectedRevision: plan.revision + 1,
                slot: item.slot,
                sourceMs: splitAtMs,
                rightId: `v${item.slot}-${splitAtMs}`,
              };
              void submit({ action: "split", candidateId: item.id, atMs: splitAtMs }).then(receipt => {
                if (!receipt || receipt.id !== job.id) {
                  pendingSplitRestoreRef.current = null;
                }
              });
            }}
          >
            <label>
              分割位置（原片秒数）
              <input
                type="range"
                aria-label="拖动选择分割秒数"
                min={(item.startMs + 250) / 1000}
                max={(item.endMs - 250) / 1000}
                step={0.05}
                value={Number.isFinite(splitSecondsNum) ? splitSecondsNum : (item.startMs + item.endMs) / 2000}
                onChange={e => setSplit({ id: item.id, seconds: formatSecondsShort(Number(e.target.value) * 1000) })}
              />
              <input
                required
                type="number"
                aria-label="原片秒数"
                step="0.05"
                min={(item.startMs + 250) / 1000}
                max={(item.endMs - 250) / 1000}
                value={split.seconds}
                onChange={e => setSplit({ id: item.id, seconds: e.target.value })}
              />
            </label>
            <small>
              {splitValid
                ? `前段 ${formatDurationText(splitAtMs - item.startMs)} / 后段 ${formatDurationText(item.endMs - splitAtMs)}`
                : "两侧各需至少保留 0.25 秒（250 ms）"}
            </small>
            <button type="submit" disabled={!splitValid}>确认分割</button>
            <button type="button" onClick={() => setSplit(undefined)}>取消</button>
          </form>
        )}
      </section>
    );
  };

  const renderRemovedPanel = () => (
    <section className="edit-contextual-panel" aria-label="已删减片段">
      <header className="edit-panel-head">
        <strong>已删减片段（{removed.length} 段 · 共移除 {formatDurationText(stats.removedDurationMs)}）</strong>
      </header>
      {removed.length === 0 ? (
        <p className="edit-summary-copy">本版已保留全部原片，没有删减片段。</p>
      ) : (
        <ol className="edit-removed-list">
          {removed.map(item => {
            const source = job.sources[item.slot];
            const groupIds = sentences.get(item.id) ?? [item.id];
            const dupHint = formatDuplicateHint(item);
            return (
              <li key={item.id} aria-current={selectedCandidate?.id === item.id}>
                <div className="edit-line">{item.label}</div>
                <small className="edit-source">
                  {formatCandidateSource(item, "source")}
                  {source ? ` · ${source.name}` : " · 来源不可用"}
                  {source && !source.hasAudio ? " · 无声原片" : ""}
                </small>
                <small>
                  {formatCandidateIdsInText(item.reason, plan.items)}
                  {dupHint ? ` · ${dupHint}` : ""}
                </small>
                {item.dialogue && (
                  <small className="edit-local-dialogue">
                    {plan.semanticScope === "visual_and_dialogue" ? "对白摘录（仅发文字，未发原音）" : "本地对白摘录（未授权不外发）"}：{item.dialogue}
                  </small>
                )}
                <nav>
                  {source && (
                    <button type="button" onClick={() => inspectSource(item, false)}>
                      <Play size={13} />{formatCandidateSource(item, "source")}
                    </button>
                  )}
                  {source && (
                    <button type="button" onClick={() => inspectSource(item, true)}>
                      {source.hasAudio ? "听原片前后" : "看原片前后"}
                    </button>
                  )}
                  {writable && (
                    <button
                      type="button"
                      onClick={() => {
                        const ids = new Set(groupIds);
                        const order = plan.order.filter(id => !ids.has(id));
                        const prev = projection.rows
                          .slice(0, projection.rows.indexOf(byId.get(groupIds[0]!)!))
                          .reverse()
                          .find(c => chosen.has(c.id));
                        order.splice(prev ? order.indexOf(prev.id) + 1 : 0, 0, ...groupIds);
                        revise(order);
                      }}
                    >
                      恢复{groupIds.length > 1 && "整句"}
                    </button>
                  )}
                </nav>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );

  const content = (
    <>
      {stageHeaderBar}
      {old && (
        <div className="edit-history-banner" role="status">
          <span>
            正在查看历史方案 v{plan.revision}（只读 · {formatDurationText(timeline.totalDurationMs)}），不对应当前成片。
            {historicalDiff && (
              <> 相比当前第 {job.decision!.revision} 版（{formatDurationText(historicalDiff.fromMs)}）：
                增加 {historicalDiff.added} 段、去掉 {historicalDiff.removed} 段。
              </>
            )}
          </span>
          <div className="edit-summary-actions">
            <button type="button" onClick={() => void changeVersion(job.decision!.revision)}>回到当前方案</button>
            {succeededRun && deriveBaseVideo && !existingPendingDraft && (
              <button
                type="button"
                disabled={commandBusy}
                onClick={() => void submit({
                  action: "derive",
                  decisionRevision: plan.revision,
                  plan: plan.plan,
                  baseVideo: deriveBaseVideo,
                })}
              >
                基于 v{plan.revision} 回到原片调整
              </button>
            )}
          </div>
        </div>
      )}
      {succeeded && (
        <section
          ref={modifyPanelRef}
          tabIndex={-1}
          className="edit-succeeded-banner"
          aria-label={finishedVersionInfo.isOlderThanCurrent ? "旧版成片续改" : "继续修改当前成片"}
          data-focus-modify={focusModify || undefined}
        >
          <div>
            <strong>
              {finishedVersionInfo.isOlderThanCurrent
                ? `历史成片 · ${finishedVersionInfo.versionTag || formatDurationText(finishedMedia?.durationMs ?? timeline.totalDurationMs)}`
                : `成片已就绪 · ${finishedVersionInfo.versionTag || formatDurationText(finishedMedia?.durationMs ?? timeline.totalDurationMs)}`}
            </strong>
            <small>
              {finishedVersionInfo.isOlderThanCurrent
                ? `当前作品最新成片已是 ${finishedVersionInfo.currentVersionTag || "更新版本"}。你可以基于此旧方案回到原片生成待确认草稿（确认后作为新版追加，不改写旧版本或当前成片），或前往最新成片继续修改。`
                : `基于第 ${plan.revision} 版选段生成。可直接播放、基于当前成片微调，或回到原片找回未入选素材。`}
            </small>
          </div>
          <div className="edit-summary-actions">
            {finishedVersionInfo.isOlderThanCurrent ? (
              <>
                {existingPendingDraft ? (
                  <button
                    ref={modifyPrimaryBtnRef}
                    type="button"
                    className="edit-primary-btn"
                    onClick={() => session.openJob(existingPendingDraft.id, { workId: existingPendingDraft.workId })}
                  >
                    继续调整原片选段
                  </button>
                ) : deriveBaseVideo ? (
                  <button
                    ref={modifyPrimaryBtnRef}
                    type="button"
                    className="edit-primary-btn"
                    disabled={commandBusy}
                    onClick={() => void submit({
                      action: "derive",
                      decisionRevision: plan.revision,
                      plan: plan.plan,
                      baseVideo: deriveBaseVideo,
                    })}
                  >
                    {commandBusy ? "正在打开原片草稿…" : `基于 ${finishedVersionInfo.versionTag || `第 ${plan.revision} 版`} 回到原片调整`}
                  </button>
                ) : null}
                {latestSucceededJobForWork ? (
                  <button
                    type="button"
                    onClick={() => session.openJob(latestSucceededJobForWork.id, { workId: latestSucceededJobForWork.workId, focusModify: true })}
                  >
                    前往最新成片继续修改{finishedVersionInfo.currentVersionTag ? `（${finishedVersionInfo.currentVersionTag}）` : ""}
                  </button>
                ) : finishedVersionInfo.currentVideoRef ? (
                  <button
                    type="button"
                    onClick={() => openArtifact(finishedVersionInfo.currentVideoRef!.artifactId, finishedVersionInfo.currentVideoRef!.revisionId)}
                  >
                    查看最新成片{finishedVersionInfo.currentVersionTag ? `（${finishedVersionInfo.currentVersionTag}）` : ""}
                  </button>
                ) : null}
                {onPlayFinished && (
                  <button type="button" onClick={() => onPlayFinished(job)}>
                    <Play size={14} />播放此旧版成片{finishedVersionInfo.versionTag ? ` · ${finishedVersionInfo.versionTag}` : ""}
                  </button>
                )}
              </>
            ) : (
              <>
                {existingPendingDraft ? (
                  <button
                    ref={modifyPrimaryBtnRef}
                    type="button"
                    className={focusModify ? "edit-primary-btn" : undefined}
                    onClick={() => session.openJob(existingPendingDraft.id, { workId: existingPendingDraft.workId })}
                  >
                    继续调整原片选段
                  </button>
                ) : deriveBaseVideo ? (
                  <button
                    ref={modifyPrimaryBtnRef}
                    type="button"
                    className={focusModify ? "edit-primary-btn" : undefined}
                    disabled={commandBusy}
                    onClick={() => void submit({
                      action: "derive",
                      decisionRevision: plan.revision,
                      plan: plan.plan,
                      baseVideo: deriveBaseVideo,
                    })}
                  >
                    {commandBusy ? "正在打开原片草稿…" : "回到原片调整"}
                  </button>
                ) : null}
                {onOpenFinishedRecut && (
                  <button type="button" onClick={() => onOpenFinishedRecut(job)}>基于当前成片微调</button>
                )}
                {onPlayFinished && (
                  <button type="button" className={focusModify ? undefined : "edit-primary-btn"} onClick={() => onPlayFinished(job)}>
                    <Play size={14} />播放成片{finishedVersionInfo.versionTag ? ` · ${finishedVersionInfo.versionTag}` : ""}
                  </button>
                )}
              </>
            )}
            {finishedMedia && (
              <a className="edit-download-link" href={`${blobUrl(finishedMedia.blobId)}?download=1`} download>
                <Download size={14} />下载
              </a>
            )}
            {job.runId && (
              <button type="button" className="edit-link-btn" onClick={() => openRun(job.runId!)}>
                <Film size={13} />制作记录
              </button>
            )}
          </div>
          {finishedFeedback && onPlayFinished && (
            <FinishedVideoFeedbackPanel
              feedback={finishedFeedback}
              job={job}
              onPlayFinished={onPlayFinished}
              onSelectCandidate={onSelectCandidate}
              onOpenRun={openRun}
            />
          )}
        </section>
      )}

      {/* E2 首屏结构化摘要：主时长永远对应眼前播放器，去掉区间按并集计算 */}
      <section className="edit-hero-summary" aria-label="本版剪辑概览">
        <div className="edit-hero-metrics">
          <strong>
            {formatDurationText(stats.sourceTotalMs)}原片 → {formatDurationText(stats.outputDurationMs)}预览
          </strong>
          <span className="edit-hero-tags">
            <span className="edit-stage-tag" data-tone={originInfo.tone}>{originInfo.tag}</span>
            {job.derivedFrom && <span>基于第 {job.derivedFrom.decisionRevision} 版原片续改</span>}
            <span>{hasAudio ? "保留原声" : "无声原片"}</span>
            {canvasDisplay && <span>{canvasDisplay.shortLabel}</span>}
          </span>
          {standalone && (
            <select aria-label="选段版本" value={plan.revision} onChange={event => void changeVersion(Number(event.target.value))}>
              {Array.from({ length: job.decision!.revision }, (_, i) => <option key={i} value={i + 1}>v{i + 1}</option>)}
            </select>
          )}
        </div>
        <p className="edit-hero-removals">{removalSummary}</p>
        {heroAssemblyFeedback && (
          <small className="edit-summary-meta edit-assembly-note">
            {heroAssemblyFeedback}
          </small>
        )}
        {stats.hasRepeatedCoverage && (
          <small className="edit-summary-meta">
            本版包含重复使用的原片区间；未用原片合计 {formatDurationText(stats.removedDurationMs)}。
          </small>
        )}
      </section>

      {changed && writable && (
        <div role="alert" className="edit-subtitle-drift-alert">
          <span>字幕在出片后已校对更新，当前草稿仍引用旧版字幕依据。请先同步最新字幕，再调整选段或确认剪辑：</span>
          <div className="edit-summary-actions">
            <button type="button" disabled={commandBusy} onClick={() => choose("refresh")}>更新字幕依据，保留选段</button>
            {job.mode === "speech" && (
              <button type="button" disabled={commandBusy} onClick={() => choose("target")}>用校对稿重新选段</button>
            )}
          </div>
        </div>
      )}

      {pendingTracks && trackFailed && (
        <p role="alert">字幕加载失败。<button type="button" onClick={() => setTrackAttempt(n => n + 1)}>重新读取字幕</button></p>
      )}
      {overPhysicalLimit && (
        <p role="alert">
          合并相邻同源区间后仍有 {timeline.groups.length} 个物理段（上限 24 段），当前无法确认剪辑。请恢复相邻间隙或删去零散片段。
        </p>
      )}
      {!old && job.state === "ready" && formatReadyStageNotice(job.stage, plan.revision, issue === null) && (
        <p role="alert">{formatReadyStageNotice(job.stage, plan.revision, issue === null)}</p>
      )}
      {!old && failed && (
        <p role="alert">
          {run?.issue?.message ?? "本次剪辑未完成。"}
          <button type="button" disabled={commandBusy} onClick={() => { setSubtitleMode("soft"); void submit({ action: "reopen" }); }}>
            重开同版建议，改用软字幕后确认
          </button>
        </p>
      )}

      {/* E2 连续代理预览播放器（支持整版连播 + 原片查看往返） */}
      {missingSourceCandidates.length > 0 ? (
        <p role="alert">所选原片已不可用，请检查素材是否已被删除。</p>
      ) : (
        <EditProxyPlayer
          timeline={timeline}
          canvas={canvas}
          versionKey={`${session.conversationId ?? ""}:${job.id}:${job.revision}:${plan.revision}:${plan.order.join(",")}:${JSON.stringify(timeline.appliedAssembly ?? null)}:${canvas ? `${canvas.width}x${canvas.height}` : ""}`}
          seekRequest={seekRequest}
          inspectRequest={inspectRequest}
          onExitInspect={() => setInspectRequest(null)}
          onPlayStart={stopJoin}
          onOutputTimeChange={(ms, subIndex) => {
            setPlayheadOutputMs(ms);
            const activeSub = timeline.subSegments[subIndex];
            if (activeSub && selectedId !== activeSub.candidate.id) {
              setSelectedId(activeSub.candidate.id);
            }
          }}
        />
      )}

      {/* E2 连续镜头时间轴（合并同源相邻等画幅等音量；支持展开全部子段边界与 >12 段滚动导航） */}
      {timeline.groups.length > 0 && (
        <section className="edit-grouped-timeline" aria-label="按成片顺序的连续镜头">
          <div className="edit-timeline-meta">
            <span>
              共 {timeline.groups.length} 个连续镜头
              {timeline.subSegments.length > timeline.groups.length
                ? `（由 ${timeline.subSegments.length} 个选段合并）`
                : ""}
            </span>
            {timeline.subSegments.length > timeline.groups.length && (
              <button
                type="button"
                className="edit-link-btn"
                aria-expanded={expandBoundaries}
                onClick={() => setExpandBoundaries(value => !value)}
              >
                {expandBoundaries ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {expandBoundaries ? `收起为 ${timeline.groups.length} 个连续镜头` : `展开 ${timeline.subSegments.length} 段边界`}
              </button>
            )}
          </div>

          <div ref={timelineStripRef} className="edit-shot-strip" role="group" aria-label="按成片顺序回放选段">
            {!expandBoundaries
              ? timeline.groups.map(group => {
                  const isCurrent = selectedGroup?.groupIndex === group.groupIndex;
                  const firstSub = group.subSegments[0]!;
                  const posterAt = group.isSplitAV
                    ? Math.floor((group.videoStartMs + group.videoEndMs) / 2)
                    : (firstSub.candidate.frameMs ?? firstSub.candidate.startMs);
                  const framingLabel = formatFramingPresetLabel(group.framing);
                  return (
                    <button
                      type="button"
                      key={`g-${group.groupIndex}-${firstSub.segmentKey}`}
                      className="edit-shot-chip"
                      data-craft={group.craftKind || undefined}
                      aria-current={isCurrent ? "true" : undefined}
                      aria-label={`播放第 ${group.groupIndex + 1} 镜，素材 ${group.sourceIndex}，${formatDurationText(group.durationMs)}${group.craftKind === "l_cut" ? `（承接素材 ${group.audioSourceIndex} 尾音）` : group.craftKind === "cover" ? `（覆盖素材 ${group.audioSourceIndex} 原声）` : ""}${framingLabel ? `，${framingLabel}` : ""}`}
                      style={{ flexGrow: Math.max(1000, group.durationMs) }}
                      draggable={writable && groupOrderBlocks.blocks.length > 1}
                      onDragStart={() => setDragOrderIndex(group.groupIndex)}
                      onDragOver={e => { if (writable && dragOrderIndex !== null) e.preventDefault(); }}
                      onDrop={() => {
                        if (writable && dragOrderIndex !== null && dragOrderIndex !== group.groupIndex) {
                          reorderByGroupBlocks(dragOrderIndex, group.groupIndex);
                        }
                        setDragOrderIndex(null);
                      }}
                      onClick={() => jumpToOutput(group.outputStartMs, firstSub.candidate.id, false)}
                    >
                      <img
                        className="edit-shot-thumb"
                        src={`${blobUrl(group.videoSource.previewBlobId, "poster")}?atMs=${posterAt}`}
                        alt=""
                        width={40}
                        height={28}
                        loading="lazy"
                      />
                      <span className="edit-shot-text">
                        <strong>
                          素材 {group.sourceIndex}
                          {group.craftKind === "l_cut" ? " 提前切入" : group.craftKind === "cover" ? " 反应覆盖" : ""}
                          {" · "}
                          {formatDurationText(group.durationMs)}
                        </strong>
                        <small>
                          {group.isSplitAV
                            ? `原声 素材 ${group.audioSourceIndex}（${formatSecondsShort(group.audioStartMs)}–${formatSecondsShort(group.audioEndMs)} 秒）`
                            : group.subSegments.length > 1
                              ? `${group.subSegments.length} 段合并`
                              : formatSecondsShort(group.sourceStartMs) + "–" + formatSecondsShort(group.sourceEndMs) + " 秒"}
                          {framingLabel ? ` · ${framingLabel}` : ""}
                          {group.hasLocked ? " · 必留" : ""}
                        </small>
                      </span>
                    </button>
                  );
                })
              : timeline.subSegments.map(sub => {
                  const isCurrent = selectedSub?.segmentKey === sub.segmentKey;
                  return (
                    <button
                      type="button"
                      key={sub.segmentKey}
                      className="edit-shot-chip edit-sub-chip"
                      aria-current={isCurrent ? "true" : undefined}
                      aria-label={`播放第 ${sub.subIndex + 1} 段，${time(sub.audioStartMs)} 至 ${time(sub.audioEndMs)}`}
                      style={{ flexGrow: Math.max(500, sub.durationMs) }}
                      onClick={() => jumpToOutput(sub.outputStartMs, sub.candidate.id, false)}
                    >
                      <span className="edit-shot-text">
                        <strong>
                          {sub.subIndex + 1}. 素材 {sub.videoSourceIndex}
                          {sub.isSplitAV ? `（原声 ${sub.sourceIndex}）` : ""}
                        </strong>
                        <small>{formatSecondsShort(sub.videoStartMs)}–{formatSecondsShort(sub.videoEndMs)} 秒</small>
                      </span>
                    </button>
                  );
                })}
          </div>

          {jumpCuts.length > 0 && (
            <div className="edit-jump-cuts" role="group" aria-label="同源跳切衔接核对">
              <span className="edit-jump-cuts-hint">同源跳切，请核对动作衔接：</span>
              <div className="edit-jump-cut-strip">
                {jumpCuts.map((cut, idx) => (
                  <button
                    type="button"
                    key={`jump-${cut.prevGroupIndex}-${cut.nextGroupIndex}`}
                    className="edit-jump-cut-chip"
                    aria-current={currentJumpCutIndex === idx ? "true" : undefined}
                    onClick={() => {
                      setActiveJumpCutIndex(idx);
                      jumpToOutput(cut.previewStartOutputMs, cut.leadInCandidateId, true);
                    }}
                  >
                    <Play size={12} aria-hidden="true" />
                    <strong>看跳切 · {formatOutputPointMs(cut.cutOutputMs)}</strong>
                    <small>素材 {cut.sourceIndex} 略过 {formatSourceRangeText(cut.skippedStartMs, cut.skippedEndMs)}</small>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* E2 三个主动作栏：调整片段 / 查看删减 / 核对并剪辑 */}
      <div className="edit-primary-toolbar" role="toolbar" aria-label="剪辑操作">
        <button
          type="button"
          aria-expanded={panelMode === "adjust"}
          data-active={panelMode === "adjust" || undefined}
          onClick={() => setPanelMode(cur => (cur === "adjust" ? "none" : "adjust"))}
        >
          <SlidersHorizontal size={14} />调整片段
        </button>
        <button
          type="button"
          aria-expanded={panelMode === "removed"}
          data-active={panelMode === "removed" || undefined}
          onClick={() => setPanelMode(cur => (cur === "removed" ? "none" : "removed"))}
        >
          查看删减{stats.removedDurationMs > 0 ? ` · ${formatDurationText(stats.removedDurationMs)}` : ""}
        </button>
        {writable && !pendingTracks && job.model && (
          <button type="button" className="edit-consent-jump-btn" onClick={openConsentSection}>
            {originInfo.tone !== "local" ? "重新按目标精选" : "按目标精选（模型）"}
          </button>
        )}
        {writable && (
          <button
            type="button"
            className="edit-primary-btn"
            aria-expanded={verifyOpen}
            onClick={() => {
              setVerifyOpen(true);
              requestAnimationFrame(() => {
                confirmArea.current?.focus({ preventScroll: true });
                confirmArea.current?.scrollIntoView?.({ block: "nearest" });
              });
            }}
          >
            <CheckCircle2 size={14} />核对并剪辑
          </button>
        )}
      </div>

      {/* 上下文调整 / 已删减面板 */}
      {panelMode === "adjust" && renderContextualAdjust()}
      {panelMode === "removed" && renderRemovedPanel()}

      {/* 次要说明与分析提示置于主操作之后，确保 390×844 首屏主播放器、进度条与审核入口不被长文案顶出视口 */}
      {((summaryConsistent && Boolean(displayReadableSummary) && displayReadableSummary !== removalSummary) || job.mode === "highlights" || Boolean(displayAsrNote)) && (
        <div className="edit-secondary-notes">
          {summaryConsistent && Boolean(displayReadableSummary) && displayReadableSummary !== removalSummary && !displayReadableSummary.includes("新切点未经模型重新分析") && (
            <p className="edit-hero-note">{displayReadableSummary}</p>
          )}
          {displayAsrNote && (
            <p className="edit-hero-note" role="status">{displayAsrNote}</p>
          )}
          {job.mode === "highlights" && (
            <p className="edit-hero-note">{originInfo.highlightsNote}</p>
          )}
          {job.mode === "highlights" && missingDialogueInPlan.length > 0 && (
            <p className="edit-hero-note" role="status">
              有 {missingDialogueInPlan.length} 段原含对白的片段分割/切分后未附对白摘录（不复制整段台词以免错位），请回听手工复核；重新联合精选时这些段不会附带对白文字。
            </p>
          )}
        </div>
      )}

      {/* 未核事项与目标/保全版对照：始终可见并支持定位原声 */}
      {!changed && requirements.length > 0 && (
        <div className="edit-facts" aria-label="核对事项">
          {requirements.map(({ requirement, candidates, state }) => {
            const keptHere = candidates.filter(id => chosen.has(id));
            const label = {
              review: !old && job.confirmedReview ? "已保留，已确认回听" : "已保留，待核对",
              missing: "未定位",
              omitted: "本版未保留",
              conflict: "说法有差异，请逐处核对",
            }[state];
            return (
              <div className="edit-fact" data-state={state} key={requirement}>
                <span>{requirement} · {label}</span>
                {writable && state === "missing" && (
                  <button type="button" onClick={() => jumpToKeywords(requirement)}>改用字幕原词</button>
                )}
                {state === "conflict" && `（保留 ${keptHere.length}/${candidates.length}）`}
                {(state === "conflict" ? candidates : [keptHere[0] ?? candidates[0]]).map(id => {
                  const item = id && byId.get(id);
                  return item && (
                    <button type="button" key={id} onClick={() => inspectSource(item, true)}>
                      回听 {formatSecondsShort(item.startMs)} 秒附近{!chosen.has(item.id) && "（未保留）"}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
      {writable && !changed && missing.length > 0 && (
        <p className="edit-next">没找到对应原句。识音有误时先校对字幕，意思相同的说法可以改用字幕里的关键词。</p>
      )}
      {checks.length > 0 && (
        <div className="edit-checks">
          <strong>{reviewChecks.heading}</strong>
          <button type="button" onClick={() => inspectSource(checks[nextCheck]!.candidate, true)}>
            {reviewChecks.actionPrefix}第 {nextCheck + 1} 处
          </button>
          {currentCheck >= 0 && (() => {
            const activeEntry = checks[currentCheck]!;
            const activeItem = activeEntry.candidate;
            const groupIds = sentences.get(activeItem.id) ?? [activeItem.id];
            return (
              <div aria-live="polite" className="edit-check-detail">
                <span>
                  {formatCandidateSource(activeItem, "source")} · {activeItem.label}
                  {!activeEntry.kept && " · 未保留"}
                  {activeItem.dialogue
                    ? ` · 对白：${activeItem.dialogue}`
                    : activeItem.audioState === "speech_unverified" && activeItem.reason.includes("未附对白摘录")
                      ? ` · ${activeItem.reason}`
                      : ""}
                </span>
                {writable && !activeEntry.kept && (
                  <button
                    type="button"
                    onClick={() => {
                      const ids = new Set(groupIds);
                      const order = plan.order.filter(id => !ids.has(id));
                      const prev = projection.rows
                        .slice(0, projection.rows.indexOf(byId.get(groupIds[0]!)!))
                        .reverse()
                        .find(c => chosen.has(c.id));
                      order.splice(prev ? order.indexOf(prev.id) + 1 : 0, 0, ...groupIds);
                      revise(order);
                    }}
                  >
                    恢复此段
                  </button>
                )}
              </div>
            );
          })()}
        </div>
      )}
      {writable && job.mode === "speech" && (
        <details ref={comparison} className="edit-compare">
          <summary>比较两版与调整要求</summary>
          {plan.complete && !changed ? (
            plan.complete.order.join() === plan.order.join() ? (
              <p>{plan.variant === "target" ? "目标版与当前最短候选相同" : "本版已采用当前最短候选"}，保留待听原句。</p>
            ) : (
              <>
                <p>
                  保全版保留全部核对事项的待听原句（{formatDurationText(plan.complete.durationMs)}），
                  相比本版（{formatDurationText(plan.durationMs)}）增加 {plan.complete.order.filter(id => !chosen.has(id)).length} 段，
                  去掉 {plan.order.length - plan.complete.order.filter(id => chosen.has(id)).length} 段。
                </p>
                <button type="button" onClick={() => choose("complete")}>
                  选择保全版 · 当前最短候选 {formatDurationText(plan.complete.durationMs)}
                </button>
              </>
            )
          ) : (
            <p>尚无可核对的保全版。请补充要求、校对或缩小范围。</p>
          )}
          <button type="button" onClick={() => choose("target")}>重选目标版 · {formatDurationText(job.targetMs)}内</button>
          <form
            key={plan.revision}
            onSubmit={e => {
              e.preventDefault();
              const values = String(new FormData(e.currentTarget).get("requirements"))
                .split(/[，,、]/).map(s => s.trim()).filter(Boolean);
              void submit({ action: "requirements", ...binding, requirements: values });
            }}
          >
            <label>
              核对事项，用逗号分开
              <input ref={keywords} name="requirements" defaultValue={requirements.map(c => c.requirement).join("，")} />
            </label>
            <button type="submit">按新要求重选</button>
          </form>
        </details>
      )}

      {/* 次要详情：画幅参数、本版上限、素材说明与按目标精选授权 */}
      <details className="edit-brief">
        <summary>{budgetCap.label}{canvasDisplay ? ` · ${canvasDisplay.shortLabel}` : ""}</summary>
        <p>{job.sourceGoal ?? job.goal}</p>
        {job.sourceGoal && job.sourceGoal !== job.goal && <p>分析目标 · {job.goal}</p>}
        {canvasDisplay && (
          <label className="edit-canvas-picker">
            画幅 · {canvasDisplay.shortLabel}（{canvasDisplay.technicalDetail}）
            <select
              disabled={!writable || changed}
              value={plan.canvas ?? "auto"}
              onChange={e => void submit({ action: "canvas", ...binding, canvas: e.target.value as NonNullable<EditDecision["canvas"]> })}
            >
              <option value="auto">按保留时长（自动）</option>
              <option value="landscape">横屏 16:9</option>
              <option value="portrait">竖屏 9:16</option>
              <option value="source">主素材原比例</option>
            </select>
          </label>
        )}
        <p className="edit-source">
          原片列表：{job.sources.map((s, idx) => `素材 ${idx + 1} ${s.name}（${formatDurationText(s.durationMs)}）`).join(" · ")}
        </p>
        {writable && !job.model && <p>没有可用的精选连接，可以手动改选。</p>}
        {job.sentCalls !== undefined && !old && <p>上次精选已发起 {job.sentCalls} 次模型请求。</p>}
        {!old && job.confirmedReview && <p>确认时已声明回听核对该版原声。</p>}
        {job.mode === "speech" && !plan.coverage && <p>历史建议未核对内容。</p>}
      </details>

      {writable && !pendingTracks && job.model && (
        <details ref={consentDetailsRef} className="edit-consent">
          <summary ref={consentSummaryRef}>
            本次发送范围 · {job.mode === "speech"
              ? "语义"
              : effectiveContentScope === "visual_and_dialogue"
                ? "画面+对白"
                : "仅画面"}
          </summary>
          <p>
            聊天已使用指令和附件信息。本次另发候选编号、时码{sendsCraftTimingSignals ? "（含语音边界与动作强度）" : ""}、音轨状态、锁定情况和所选内容，用于建议取舍。
            共 {last - first + 1} 项{job.mode === "highlights" ? ` · ${(last - first + 1) * 3} 张缩略图` : ""}。
          </p>
          {[...new Set(scopedConsentItems.map(c => c.slot))].map(slot => {
            const rangeItems = scopedConsentItems.filter(c => c.slot === slot);
            return (
              <small key={slot}>
                来源 {slot + 1} · {formatSecondsShort(rangeItems[0]!.startMs)}–{formatSecondsShort(rangeItems.at(-1)!.endMs)} 秒{" "}
              </small>
            );
          })}
          {range && (
            <label>
              本次范围{" "}
              <select
                value={clampedPart}
                onChange={e => {
                  setPart(Number(e.target.value));
                  setContentScope("visual_only");
                  setTransfer("");
                }}
              >
                {Array.from({ length: parts }, (_, i) => (
                  <option key={i} value={i}>原序 {i * limit + 1}–{Math.min((i + 1) * limit, plan.items.length)} / {plan.items.length}</option>
                ))}
              </select>
              范围外保留原选择，每次单独授权。
            </label>
          )}
          {anyDialogueInPlan && (
            <fieldset className="edit-consent-scope" aria-label="选择本次发送内容">
              <legend>本次发送方式（缺省仅发无声缩略图）</legend>
              <label>
                <input
                  type="radio"
                  name={`edit-scope-${job.id}`}
                  checked={effectiveContentScope === "visual_only"}
                  onChange={() => { setContentScope("visual_only"); setTransfer(""); }}
                />
                仅画面缩略图（共 {(last - first + 1) * 3} 张，不发对白文字）
              </label>
              <label>
                <input
                  type="radio"
                  name={`edit-scope-${job.id}`}
                  disabled={dialogueStats.dialogueCount === 0}
                  checked={effectiveContentScope === "visual_and_dialogue"}
                  onChange={() => { setContentScope("visual_and_dialogue"); setTransfer(""); }}
                />
                画面缩略图 + 本范围对白文字（联合精选：{(last - first + 1) * 3} 张图 + {dialogueStats.dialogueCount} 段对白 / {dialogueStats.totalChars} 字
                {unverifiedNoDialogue.length > 0 ? `；另有 ${unverifiedNoDialogue.length} 段未附对白` : ""}）
                {dialogueStats.dialogueCount === 0 ? "（当前范围内无本地对白）" : ""}
              </label>
            </fieldset>
          )}
          {anyDialogueInPlan && effectiveContentScope === "visual_only" && dialogueStats.dialogueCount === 0 && unverifiedNoDialogue.length > 0 && (
            <p role="note" className="edit-dialogue-missing-note">
              当前范围内有 {unverifiedNoDialogue.length} 段（
              {unverifiedNoDialogue.slice(0, 4).map(c => formatCandidateSource(c, "source")).join("、")}
              {unverifiedNoDialogue.length > 4 ? " 等" : ""}
              ）为待核对原声/已分割对白段但未附对白摘录，本次不会随图发送对白文字，请回听并手工复核。
            </p>
          )}
          {effectiveContentScope === "visual_and_dialogue" && (
            <div className="edit-dialogue-preview" role="region" aria-label="本次将发送的对白文字预览">
              <strong>
                本次范围将随 {(last - first + 1) * 3} 张缩略图一并发送以下 {dialogueStats.dialogueCount} 段本地对白（共 {dialogueStats.totalChars} 字，与实际发送一致）：
              </strong>
              <ol>
                {dialogueStats.entries.map(entry => (
                  <li key={entry.id}>
                    <span>{formatCandidateSource(entry, "source")}：</span>
                    {entry.dialogue}
                  </li>
                ))}
              </ol>
              {unverifiedNoDialogue.length > 0 && (
                <p role="note" className="edit-dialogue-missing-note">
                  注意：当前范围内另有 {unverifiedNoDialogue.length} 段（
                  {unverifiedNoDialogue.slice(0, 4).map(c => formatCandidateSource(c, "source")).join("、")}
                  {unverifiedNoDialogue.length > 4 ? " 等" : ""}
                  ）为待核对原声/已分割对白段但未附对白摘录，本次不会随图发送这些段的对白文字，模型可能无法据此判断取舍，请手工回听复核。
                </p>
              )}
              {dialogueOverLimit && (
                <p role="alert">
                  当前范围对白共 {dialogueStats.totalChars} 字，超过单次授权上限（{HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS} 字）。请缩小范围或改选「仅画面缩略图」。
                </p>
              )}
            </div>
          )}
          <p>
            向 {job.model.providerId} · {job.model.modelId} 发送目标、时间位置{sendsCraftTimingSignals ? "（含语音边界与动作强度）" : ""}和
            {job.mode === "speech"
              ? (range ? "范围内当前字幕文本" : "所有原片当前字幕文本")
              : effectiveContentScope === "visual_and_dialogue"
                ? `每段 3 张缩略图（共 ${(last - first + 1) * 3} 张）及上方 ${dialogueStats.dialogueCount} 段本地对白文字（共 ${dialogueStats.totalChars} 字）`
                : `每段 3 张缩略图（共 ${(last - first + 1) * 3} 张），不发送对白文字`}
            。不传原始音视频与文件名。用途：仅用于建议取舍{effectiveContentScope === "visual_and_dialogue" ? "与对白连贯" : ""}，不剪片、不改原片、不生成字幕。最多 {batches + Number(batches > 1)} 次模型请求，可能计费。
          </p>
          <label>
            <input
              type="checkbox"
              disabled={dialogueOverLimit}
              checked={!dialogueOverLimit && transfer === transferKey}
              onChange={e => setTransfer(e.target.checked ? transferKey : "")}
            />
            {effectiveContentScope === "visual_and_dialogue"
              ? "我已核对上方对白文字、张数、用途与费用，允许本次联合发送与分析"
              : "允许本次发送与分析"}
          </label>
          <button
            type="button"
            disabled={dialogueOverLimit || transfer !== transferKey}
            onClick={() => {
              setTransfer("");
              void submit({
                action: "analyze_content",
                model: job.model!,
                plan: plan.plan,
                captions: analysisCaptions,
                allowTransfer: true,
                ...(job.mode === "highlights" ? { contentScope: effectiveContentScope } : {}),
                ...(range ? { range } : {}),
              });
            }}
          >
            开始内容分析
          </button>
        </details>
      )}

      {errors}

      {/* E2 核对与确认抽屉：点「核对并剪辑」才展开；满足全部要求后才显示「确认剪辑 · XX 秒」 */}
      {verifyOpen && !old && job.state === "ready" && (
        <div className="edit-finish edit-verify-drawer" role="region" aria-label="核对并确认剪辑" tabIndex={-1} ref={confirmArea}>
          <header className="edit-panel-head">
            <strong>核对并确认剪辑</strong>
            <button type="button" className="edit-link-btn" disabled={commandBusy} onClick={() => setVerifyOpen(false)}>收起核对区</button>
          </header>
          <p className="edit-verify-summary">
            预计成片 {formatDurationText(timeline.totalDurationMs)} · {timeline.groups.length} 个连续镜头
            {canvasDisplay ? ` · ${canvasDisplay.shortLabel}` : ""} · {hasAudio ? "保留原声" : "无声原片"} · 不消耗生成额度
          </p>
          {tracks.length > 0 && (
            <div className="edit-summary-actions">
              {tracks.map(track => (
                <button type="button" key={track.artifactId} disabled={commandBusy} onClick={() => openArtifact(track.artifactId, track.revisionId)}>
                  校对字幕 · {job.sources[track.slot]?.name ?? `来源 ${track.slot + 1}`}
                  {track.number && ` v${track.number}`}
                  {!slots.has(track.slot) && "（未入选）"}
                </button>
              ))}
            </div>
          )}
          {!reading && (
            <>
              {captions.length > 0 && (
                <div className="edit-caption-mode">
                  <select aria-label="呈现字幕" disabled={commandBusy} value={subtitleMode} onChange={e => setSubtitleMode(e.target.value as typeof subtitleMode)}>
                    <option value="soft">软字幕</option>
                    <option value="burn_in">烧录字幕</option>
                  </select>
                  <label>
                    <input
                      type="checkbox"
                      disabled={commandBusy || pendingTracks}
                      checked={approved === consent}
                      onChange={e => setApproved(e.target.checked ? consent : "")}
                    />
                    认可{tracks.length === captions.length ? "上列" : "入选"}字幕版本
                  </label>
                </div>
              )}
              {needsCheck && (
                <label>
                  <input type="checkbox" disabled={commandBusy} checked={checked === consent} onChange={e => setChecked(e.target.checked ? consent : "")} />
                  我已回听并核对本版所列事实和原声
                </label>
              )}
              {issue && <p role="alert">{issue}</p>}
              {!issue && !canConfirm && !commandBusy && (
                <p className="edit-next">请先勾选上方核对项，满足全部要求后即可确认剪辑。</p>
              )}
              <footer>
                <button type="button" disabled={commandBusy} onClick={() => void submit({ action: "cancel" })}>取消建议</button>
                {(canConfirm || commandBusy) && issue === null && (!needsCheck || checked === consent) && (captions.length === 0 || approved === consent) && (
                  <button
                    type="button"
                    className="edit-confirm"
                    disabled={commandBusy}
                    onClick={() => void submit({
                      action: "confirm",
                      plan: plan.plan,
                      captions,
                      subtitleMode,
                      ...(checked === consent ? { reviewed: true as const } : {}),
                    })}
                  >
                    {commandBusy ? "正在提交剪辑…" : `确认剪辑 · ${formatDurationText(timeline.totalDurationMs)}`}
                  </button>
                )}
              </footer>
            </>
          )}
        </div>
      )}

      {commandBusy && <span role="status">正在保存…</span>}
      {!old && job.state === "cancelled" && (
        <button type="button" disabled={commandBusy} onClick={() => void submit({ action: "reopen" })}>重开建议</button>
      )}
      {!old && job.runId && !succeeded && (
        <button type="button" onClick={() => openRun(job.runId!)}>查看制作进度</button>
      )}
    </>
  );

  if (standalone) {
    return (
      <details className="frame-edits" data-ready={writable || undefined} open={job.state === "ready" || failed}>
        <summary>
          剪辑建议 · 第 {plan.revision} 版 · {formatDurationText(timeline.totalDurationMs)}
          {old
            ? " · 历史"
            : job.state === "submitted"
              ? failed ? " · 剪辑未完成" : run?.state === "succeeded" ? " · 已剪辑" : " · 已提交"
              : job.state === "cancelled" ? " · 已取消" : " · 待确认"}
        </summary>
        {content}
      </details>
    );
  }

  return (
    <article className="frame-edits frame-edits-stage" data-edit-job={job.id} data-ready={writable || undefined} data-narrow={narrow || undefined}>
      {content}
    </article>
  );
}
