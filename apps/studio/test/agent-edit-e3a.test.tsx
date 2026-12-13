import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApi, AgentApiError } from "../src/client/agent/api.js";
import { EditReviewStage } from "../src/client/agent/EditSuggestions.js";
import { ReviewMediaTools } from "../src/client/agent/ReviewMediaTools.js";
import { WorkStagePanel } from "../src/client/agent/WorkStagePanel.js";
import { useEditSession } from "../src/client/agent/useEditSession.js";
import type { FeedbackDrafts } from "../src/client/agent/useFeedbackDrafts.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  EditCandidate,
  EditJob,
  EditSource,
  RemixTimeline,
  Run,
  Work,
} from "../src/shared/agent/generated/contracts.js";

const NOW = "2026-12-13T12:00:00Z";
const DIGEST = "a".repeat(64);

function makeSource(slot: number, durationMs: number, name: string): EditSource {
  return {
    ref: { artifactId: `src-${slot}`, revisionId: `src-${slot}-v1` },
    name,
    blobId: `blob-raw-${slot}`,
    previewBlobId: `blob-preview-${slot}`,
    digest: DIGEST,
    durationMs,
    width: 1080,
    height: 1920,
    hasAudio: true,
  };
}

const B0_SOURCES: [EditSource, ...EditSource[]] = [
  makeSource(0, 10_000, "S1.mp4"),
  makeSource(1, 15_000, "S2.mp4"),
  makeSource(2, 15_000, "S3.mp4"),
  makeSource(3, 15_000, "S4.mp4"),
];

const B0_ITEMS: [EditCandidate, ...EditCandidate[]] = [
  { id: "v0-0", slot: 0, startMs: 0, endMs: 10_000, label: "S1 开场", reason: "保留", kind: "scene", locked: true, requiredRange: true },
  { id: "v1-0", slot: 1, startMs: 0, endMs: 15_000, label: "S2 中段", reason: "保留", kind: "scene", locked: false },
  { id: "v2-0", slot: 2, startMs: 0, endMs: 15_000, label: "S3 备用镜头", reason: "初筛去掉", kind: "scene", locked: false },
  { id: "v3-0", slot: 3, startMs: 0, endMs: 12_000, label: "S4 结尾", reason: "保留", kind: "scene", locked: false },
  { id: "v3-12000", slot: 3, startMs: 12_000, endMs: 15_000, label: "S4 收机", reason: "去掉", kind: "scene", locked: false },
];

const V1_REF = { artifactId: "art-video-1", revisionId: "rev-video-1" };

const SUCCEEDED_JOB: EditJob = {
  id: "edit-parent",
  workId: "work-1",
  revision: 4,
  mode: "highlights",
  goal: "剪出紧凑短片",
  targetMs: 120_000,
  state: "submitted",
  stage: "已确认，正在剪辑",
  runId: "run-1",
  createdAt: NOW,
  updatedAt: NOW,
  sources: B0_SOURCES,
  decision: {
    revision: 2,
    plan: { artifactId: "art-plan-1", revisionId: "rev-plan-2" },
    order: ["v0-0", "v1-0", "v3-0"],
    captions: [],
    semantic: false,
    canvas: "auto",
    durationMs: 37_000,
    budgetMs: 120_000,
    summary: "保留 37 秒精华片段。",
    items: B0_ITEMS,
  },
};

const { runId: _omitRunId, ...SUCCEEDED_JOB_WITHOUT_RUN } = SUCCEEDED_JOB;
const DERIVED_JOB: EditJob = {
  ...SUCCEEDED_JOB_WITHOUT_RUN,
  id: "edit-derived",
  revision: 2,
  state: "ready",
  stage: "等待确认选段",
  derivedFrom: {
    jobId: SUCCEEDED_JOB.id,
    decisionRevision: 2,
    plan: SUCCEEDED_JOB.decision!.plan,
    runId: "run-1",
    baseVideo: V1_REF,
    target: { groupId: "grp-video", itemId: "item-video" },
  },
  decision: {
    ...SUCCEEDED_JOB.decision!,
    revision: 1,
    plan: { artifactId: "art-plan-1", revisionId: "rev-plan-3" },
    summary: "已从第 2 版选段回到原片，保留全部未选片段与必留约束。",
  },
};

const WORK: Work = {
  id: "work-1",
  title: "户外实拍",
  revision: 5,
  editJobId: SUCCEEDED_JOB.id,
  createdAt: NOW,
  updatedAt: NOW,
  reviewGroups: [{
    id: "grp-video",
    title: "剪辑",
    revision: 2,
    nextIntent: null,
    items: [{
      id: "item-video",
      label: "剪辑草稿",
      role: "video",
      required: false,
      draft: { kind: "artifact_revision", ...V1_REF, digest: DIGEST },
      approved: { kind: "artifact_revision", ...V1_REF, digest: DIGEST },
      approvedAt: NOW,
      confirmationId: "confirm-v1",
      finalizedSource: { kind: "artifact_revision", ...V1_REF, digest: DIGEST },
    }],
  }],
};

const RUN: Run = {
  id: "run-1",
  conversationId: "conv-1",
  workId: WORK.id,
  snapshotId: "snap-1",
  revision: 2,
  state: "succeeded",
  title: "实拍高光",
  createdAt: NOW,
  updatedAt: NOW,
  issue: null,
  finance: null,
  origin: { kind: "local_request", requestId: "req-1" },
  inputRevisions: [],
  outputRevisions: [V1_REF],
  operations: [],
  segments: [],
};

const ARTIFACT: ArtifactHead = {
  id: V1_REF.artifactId,
  title: "实拍高光",
  kind: "video",
  workId: WORK.id,
  revisionId: V1_REF.revisionId,
  revisionNumber: 1,
  updatedAt: NOW,
};

const VIDEO_REV: ArtifactRevision = {
  ...V1_REF,
  revisionNumber: 1,
  baseRevisionId: null,
  digest: DIGEST,
  requestId: null,
  runId: RUN.id,
  createdAt: NOW,
  content: { format: "media", blobId: "blob-v1", mimeType: "video/mp4", durationMs: 37_000 },
};

const REMIX_TIMELINE: Extract<RemixTimeline, { available: true }> = {
  available: true,
  revision: 2,
  base: V1_REF,
  segments: [
    { id: "cut-1", label: "S1 开场", kind: "video", startMs: 0, durationMs: 10_000, sourceDurationMs: 10_000, originalGain: 1 },
    { id: "cut-2", label: "S2 中段", kind: "video", startMs: 0, durationMs: 15_000, sourceDurationMs: 15_000, originalGain: 1 },
    { id: "cut-3", label: "S4 结尾", kind: "video", startMs: 0, durationMs: 12_000, sourceDurationMs: 15_000, originalGain: 1 },
  ],
  narrationGain: null,
  musicGain: null,
  duckUnderNarration: false,
  subtitles: null,
};

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("E3a 客户端交互：成片时间轴基准、毫秒收进高级调整、回到原片调整与冲突恢复", () => {
  it("ReviewMediaTools 明确标示成片时间与原片时间、将毫秒输入收进高级调整，并提供回到原片调整与已有草稿直达", async () => {
    vi.spyOn(agentApi, "remixTimeline").mockResolvedValue(REMIX_TIMELINE);
    const onDerive = vi.fn().mockResolvedValue(DERIVED_JOB);
    const onOpenEditJob = vi.fn();

    const { rerender } = render(
      <ReviewMediaTools
        work={WORK}
        source={V1_REF}
        runId={RUN.id}
        buffers={new Map()}
        onOpen={vi.fn()}
        onRun={vi.fn()}
        revisions={{}}
        sourceEditJob={SUCCEEDED_JOB}
        pendingEditJob={null}
        onOpenEditJob={onOpenEditJob}
        onDeriveSourceEdit={onDerive}
      />,
    );

    await userEvent.click(await screen.findByText("微调时间线与混音"));
    // 明确标明成片时间 vs 原片时间
    expect(screen.getByText(/时间基准：镜头排布位置为/)).toBeInTheDocument();
    expect(screen.getByText("成片 0–10 秒")).toBeInTheDocument();
    expect(screen.getByText("成片 10–25 秒")).toBeInTheDocument();
    expect(screen.getByText("成片 25–37 秒")).toBeInTheDocument();

    // 毫秒精确输入收在「高级调整（毫秒）」的折叠区里
    const advancedSummaries = screen.getAllByText("高级调整（毫秒）");
    expect(advancedSummaries.length).toBeGreaterThanOrEqual(3);
    expect((advancedSummaries[0]!.closest("details") as HTMLDetailsElement).open).toBe(false);

    // 点击「回到原片调整」派生新草稿并直达新草稿审阅页
    await userEvent.click(screen.getByRole("button", { name: "回到原片调整" }));
    expect(onDerive).toHaveBeenCalledWith(SUCCEEDED_JOB, V1_REF);
    await waitFor(() => expect(onOpenEditJob).toHaveBeenCalledWith(DERIVED_JOB.id, { workId: WORK.id }));

    // 当同一作品已有待确认草稿时，改为「继续调整原片选段」防止重复派生
    rerender(
      <ReviewMediaTools
        work={WORK}
        source={V1_REF}
        runId={RUN.id}
        buffers={new Map()}
        onOpen={vi.fn()}
        onRun={vi.fn()}
        revisions={{}}
        sourceEditJob={SUCCEEDED_JOB}
        pendingEditJob={DERIVED_JOB}
        onOpenEditJob={onOpenEditJob}
        onDeriveSourceEdit={onDerive}
      />,
    );
    expect(screen.queryByRole("button", { name: "回到原片调整" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "继续调整原片选段" }));
    expect(onOpenEditJob).toHaveBeenLastCalledWith(DERIVED_JOB.id, { workId: WORK.id });
  });

  it("EditReviewStage 回到原片调整：去重防连点、自动切入 52s 可恢复的新草稿；历史方案先预览差异再派生", async () => {
    const v1HistoricalDecision = {
      ...SUCCEEDED_JOB.decision!,
      revision: 1,
      plan: { artifactId: "art-plan-1", revisionId: "rev-plan-1" },
      order: ["v0-0", "v1-0", "v2-0", "v3-0"],
      durationMs: 52_000,
    };
    let resolveDerive!: (job: EditJob) => void;
    let listedJobs: EditJob[] = [SUCCEEDED_JOB];
    vi.spyOn(agentApi, "listEdits").mockImplementation(async () => ({ items: listedJobs }));
    vi.spyOn(agentApi, "readEdit").mockResolvedValue({ ...SUCCEEDED_JOB, decision: v1HistoricalDecision });
    const changeEdit = vi.spyOn(agentApi, "changeEdit").mockImplementation(
      () => new Promise<EditJob>(resolve => { resolveDerive = resolve; }),
    );

    const Harness = () => {
      const session = useEditSession({
        conversationId: "conv-1",
        enabled: true,
        revisionKey: "1",
        works: [WORK],
        runs: [RUN],
        persistTarget: false,
      });
      const currentJob = session.activeJob ?? session.jobs[0] ?? null;
      return currentJob ? (
        <EditReviewStage
          session={session}
          job={currentJob}
          work={WORK}
          artifacts={[ARTIFACT]}
          revisions={{ [`${V1_REF.artifactId}:${V1_REF.revisionId}`]: VIDEO_REV }}
          runs={[RUN]}
          openArtifact={vi.fn()}
          openRun={vi.fn()}
          onPlayFinished={vi.fn()}
        />
      ) : null;
    };

    render(<Harness />);
    // 先切到历史方案 v1：确认展示与当前第 2 版的明确差异（增加 1 段、去掉 0 段）和派生入口
    const select = await screen.findByLabelText("选段版本");
    await userEvent.selectOptions(select, "1");
    expect(await screen.findByText(/相比当前第 2 版（37 秒）：\s*增加 1 段、去掉 0 段/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "基于 v1 回到原片调整" })).toBeInTheDocument();

    // 切回当前方案 v2，快速连点「回到原片调整」仅发 1 次请求
    await userEvent.click(screen.getByRole("button", { name: "回到当前方案" }));
    const deriveBtn = await screen.findByRole("button", { name: "回到原片调整" });
    await userEvent.click(deriveBtn);
    await userEvent.click(deriveBtn);
    expect(changeEdit).toHaveBeenCalledTimes(1);
    expect(changeEdit).toHaveBeenCalledWith(
      "conv-1",
      SUCCEEDED_JOB.id,
      expect.objectContaining({
        action: "derive",
        expectedRevision: SUCCEEDED_JOB.revision,
        decisionRevision: 2,
        plan: SUCCEEDED_JOB.decision!.plan,
        baseVideo: V1_REF,
      }),
    );

    // 派生响应返回后（后端列表含新草稿 + 旧任务）自动切至新草稿，显示续改来源标记且未选 S3 可见可恢复
    await act(async () => {
      listedJobs = [DERIVED_JOB, SUCCEEDED_JOB];
      resolveDerive(DERIVED_JOB);
      await Promise.resolve();
    });
    expect(await screen.findByText("基于第 2 版原片续改")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看删减 · 18 秒" })).toBeInTheDocument();
  });

  it("双标签旧基准 STALE_REVISION 冲突展示清晰错误与「刷新当前状态」恢复按钮", async () => {
    vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [SUCCEEDED_JOB] });
    vi.spyOn(agentApi, "changeEdit").mockRejectedValue(
      new AgentApiError({
        status: 409,
        code: "STALE_REVISION",
        message: "当前成片已更新为更新的版本，请刷新查看当前成片后再回到原片调整。",
        retryAction: "reload",
        requestId: "req-err",
        currentRevisionId: null,
      }),
    );

    const Harness = () => {
      const session = useEditSession({
        conversationId: "conv-1",
        enabled: true,
        revisionKey: "1",
        works: [WORK],
        runs: [RUN],
        persistTarget: false,
      });
      const currentJob = session.activeJob ?? session.jobs[0] ?? null;
      return currentJob ? (
        <EditReviewStage
          session={session}
          job={currentJob}
          work={WORK}
          artifacts={[ARTIFACT]}
          revisions={{ [`${V1_REF.artifactId}:${V1_REF.revisionId}`]: VIDEO_REV }}
          runs={[RUN]}
          openArtifact={vi.fn()}
          openRun={vi.fn()}
          onPlayFinished={vi.fn()}
        />
      ) : null;
    };

    render(<Harness />);
    await userEvent.click(await screen.findByRole("button", { name: "回到原片调整" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("当前成片已更新为更新的版本");
    const refreshBtn = screen.getByRole("button", { name: "刷新当前状态" });
    await userEvent.click(refreshBtn);
    expect(agentApi.listEdits).toHaveBeenCalledTimes(2);
  });

  it("#52-A2 成片经微调/混音升至 v2 后，WorkStagePanel 不再把 v1 原片方案冒充为当前 v2 的续改", async () => {
    const emptyFeedback: FeedbackDrafts = {
      forTarget: () => ({ text: "", saved: "", busy: false, target: null }),
      edit: vi.fn(),
      submit: vi.fn().mockResolvedValue(true),
      carryForward: vi.fn(),
    };
    const v2Ref = { artifactId: V1_REF.artifactId, revisionId: "rev-video-2" };
    const v2Rev: ArtifactRevision = {
      ...VIDEO_REV,
      revisionId: "rev-video-2",
      revisionNumber: 2,
      baseRevisionId: V1_REF.revisionId,
      runId: "run-remix-v2",
      content: { format: "media", mimeType: "video/mp4", blobId: "blob-v2", durationMs: 35_000 },
    };
    const remixRun: Run = {
      ...RUN,
      id: "run-remix-v2",
      outputRevisions: [v2Ref],
    };
    const workWithV2: Work = {
      ...WORK,
      reviewGroups: [
        {
          ...WORK.reviewGroups[0]!,
          items: [
            {
              ...WORK.reviewGroups[0]!.items[0]!,
              draft: { kind: "artifact_revision", ...v2Ref, digest: DIGEST },
            },
          ],
        },
      ],
    };
    vi.spyOn(agentApi, "remixTimeline").mockResolvedValue({ available: false });

    const view = render(
      <WorkStagePanel
        conversationId="conv-e3a"
        works={[workWithV2]}
        selectedWorkId={workWithV2.id}
        navigation={{ workId: workWithV2.id, groupId: "grp-video", itemId: "item-video", ...v2Ref }}
        onOpenReview={vi.fn()}
        buffers={new Map()}
        onOpenSource={vi.fn()}
        revisions={{
          [`${V1_REF.artifactId}:${V1_REF.revisionId}`]: VIDEO_REV,
          [`${v2Ref.artifactId}:${v2Ref.revisionId}`]: v2Rev,
        }}
        runs={[remixRun, RUN]}
        materialBatches={[]}
        editJobs={[SUCCEEDED_JOB]}
        onOpenEditJob={vi.fn()}
        onDeriveEditJob={vi.fn().mockResolvedValue(null)}
        onAdoptMaterial={vi.fn()}
        adoptDisabled={false}
        onConfirmReview={vi.fn().mockResolvedValue(true)}
        onContinueReview={vi.fn().mockResolvedValue(true)}
        onAdoptPreview={vi.fn().mockResolvedValue(true)}
        reviewBusyKeys={[]}
        reviewRequests={{}}
        canContinueText={true}
        onOpenRun={vi.fn()}
        onEnsureRun={vi.fn()}
        referenceErrors={{}}
        feedback={emptyFeedback}
        simulated={false}
        openBatchId={null}
        onRevisionLoaded={vi.fn()}
        onBindChatTarget={vi.fn()}
      />,
    );

    // 查看经微调/混音产生的 v2 时：明确标出历史原片方案（v1 · 37 秒）并警告 v2 的微调/混音/配音与字幕不会带入
    expect(await screen.findByRole("button", { name: "按历史原片方案（v1 · 37 秒）重开选段" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "回到原片调整" })).toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent(/微调、混音、配音与字幕不会自动带入/);
    view.unmount();

    // 当查看精确匹配 v1 的视频修订时，正常展示「回到原片调整」且无失配警告
    render(
      <WorkStagePanel
        conversationId="conv-e3a"
        works={[WORK]}
        selectedWorkId={WORK.id}
        navigation={{ workId: WORK.id, groupId: "grp-video", itemId: "item-video", ...V1_REF }}
        onOpenReview={vi.fn()}
        buffers={new Map()}
        onOpenSource={vi.fn()}
        revisions={{ [`${V1_REF.artifactId}:${V1_REF.revisionId}`]: VIDEO_REV }}
        runs={[RUN]}
        materialBatches={[]}
        editJobs={[SUCCEEDED_JOB]}
        onOpenEditJob={vi.fn()}
        onDeriveEditJob={vi.fn().mockResolvedValue(null)}
        onAdoptMaterial={vi.fn()}
        adoptDisabled={false}
        onConfirmReview={vi.fn().mockResolvedValue(true)}
        onContinueReview={vi.fn().mockResolvedValue(true)}
        onAdoptPreview={vi.fn().mockResolvedValue(true)}
        reviewBusyKeys={[]}
        reviewRequests={{}}
        canContinueText={true}
        onOpenRun={vi.fn()}
        onEnsureRun={vi.fn()}
        referenceErrors={{}}
        feedback={emptyFeedback}
        simulated={false}
        openBatchId={null}
        onRevisionLoaded={vi.fn()}
        onBindChatTarget={vi.fn()}
      />,
    );
    expect(await screen.findByRole("button", { name: "回到原片调整" })).toBeInTheDocument();
    expect(screen.queryByText(/微调、混音、配音与字幕不会自动带入/)).toBeNull();
  });
});
