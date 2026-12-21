import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApi } from "../src/client/agent/api.js";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { EditReviewStage, EditSummaryList } from "../src/client/agent/EditSuggestions.js";
import { WorkStagePanel } from "../src/client/agent/WorkStagePanel.js";
import { useEditSession } from "../src/client/agent/useEditSession.js";
import {
  matchPendingEditPlan,
  resolveRunFinishedVideo,
} from "../src/shared/agent/edit-presentation.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  Bootstrap,
  Conversation,
  EditJob,
  Run,
  Snapshot,
  Work,
} from "../src/shared/agent/generated/contracts.js";
import type { FeedbackDrafts } from "../src/client/agent/useFeedbackDrafts.js";

const NOW = "2026-12-13T10:00:00.000Z";
const DIGEST = "a".repeat(64);

const BOOTSTRAP: Bootstrap = {
  ownerId: "owner-e1",
  displayName: "测试剪辑师",
  accountRole: "admin",
  models: [
    {
      binding: {
        providerId: "openai",
        modelId: "gpt-5.4",
        connectionId: "conn-1",
        configurationRevisionId: "cfg-1",
      },
      kind: "text",
      name: "GPT-5.4",
      connectionName: "OpenAI",
      availability: "configured",
      verificationNote: "",
      isDefault: true,
      features: [],
    },
  ],
  skills: [],
};

const EMPTY_FEEDBACK: FeedbackDrafts = {
  forTarget: () => ({ text: "", saved: "", busy: false, target: null }),
  edit: vi.fn(),
  submit: vi.fn().mockResolvedValue(true),
  carryForward: vi.fn(),
};

function makeSource(index: number, durationMs = 10000) {
  return {
    ref: { artifactId: `src-art-${index}`, revisionId: `src-rev-${index}` },
    name: `S${index}.mp4`,
    blobId: `blob-raw-${index}`,
    previewBlobId: `blob-preview-${index}`,
    digest: DIGEST,
    durationMs,
    hasAudio: true,
    width: 720,
    height: 1280,
  };
}

function makeEditJob(overrides: Partial<EditJob> = {}): EditJob {
  const sources = [makeSource(1, 10000), makeSource(2, 15000)] as EditJob["sources"];
  return {
    id: "edit-1",
    workId: "work-1",
    revision: 2,
    mode: "highlights",
    goal: "剪得紧凑些，保留原声",
    targetMs: 120000,
    sources,
    state: "ready",
    stage: "等待确认选段",
    createdAt: NOW,
    updatedAt: NOW,
    decision: {
      revision: 2,
      plan: { artifactId: "art-plan-1", revisionId: "rev-plan-2" },
      items: [
        { id: "v0-0", slot: 0, startMs: 0, endMs: 10000, kind: "scene", label: "开场镜头", reason: "画面清晰", locked: false },
        { id: "v1-0", slot: 1, startMs: 0, endMs: 15000, kind: "scene", label: "中段镜头", reason: "节奏紧凑", locked: false },
      ],
      order: ["v0-0"],
      durationMs: 10000,
      semantic: false,
      summary: "保留素材 1",
      captions: [],
      canvas: "auto",
    },
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run-1",
    conversationId: "conv-1",
    workId: "work-1",
    snapshotId: "snap-1",
    revision: 2,
    state: "succeeded",
    finance: null,
    inputRevisions: [],
    outputRevisions: [{ artifactId: "art-video-1", revisionId: "rev-video-1" }],
    operations: [{ operationId: "edit", kind: "render", state: "succeeded", media: null }],
    segments: [],
    createdAt: NOW,
    updatedAt: NOW,
    issue: null,
    title: "实拍高光",
    origin: { kind: "local_request", requestId: "req-1" },
    ...overrides,
  };
}

function makeVideoArtifact(id = "art-video-1", revisionId = "rev-video-1", revisionNumber = 1, durationMs = 37000) {
  const head: ArtifactHead = {
    id,
    title: "成片视频",
    kind: "video",
    workId: "work-1",
    revisionId,
    revisionNumber,
    updatedAt: NOW,
  };
  const rev: ArtifactRevision = {
    artifactId: id,
    revisionId,
    revisionNumber,
    baseRevisionId: null,
    digest: DIGEST,
    content: {
      format: "media",
      mimeType: "video/mp4",
      blobId: `blob-${revisionId}`,
      durationMs,
    },
    requestId: "req-1",
    runId: "run-1",
    createdAt: NOW,
  };
  return { head, rev };
}

function makePlanArtifact(id = "art-plan-1", revisionId = "rev-plan-2", revisionNumber = 2, text = "剪得紧凑些\n\n保留 v0-0。") {
  const head: ArtifactHead = {
    id,
    title: "实拍选段",
    kind: "analysis",
    workId: "work-1",
    revisionId,
    revisionNumber,
    updatedAt: NOW,
  };
  const rev: ArtifactRevision = {
    artifactId: id,
    revisionId,
    revisionNumber,
    baseRevisionId: null,
    digest: DIGEST,
    content: { format: "markdown", text },
    requestId: "req-1",
    runId: null,
    createdAt: NOW,
  };
  return { head, rev };
}

function makeWork(overrides: Partial<Work> = {}): Work {
  return {
    id: "work-1",
    title: "户外实拍",
    revision: 3,
    editJobId: "edit-1",
    reviewGroups: [
      {
        id: "grp-1",
        title: "实拍选段",
        revision: 2,
        nextIntent: null,
        items: [
          {
            id: "item-plan-1",
            label: "选段建议",
            role: "plan",
            required: true,
            draft: { kind: "artifact_revision", artifactId: "art-plan-1", revisionId: "rev-plan-2", digest: DIGEST },
            approved: null,
            confirmationId: null,
            approvedAt: null,
            finalizedSource: null,
          },
        ],
      },
    ],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function mockMatchMedia(matchesNarrow: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("960px") || query.includes("1180px") ? matchesNarrow : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function setupWorkbenchMocks(options: {
  works: Work[];
  artifacts?: ArtifactHead[];
  revisions?: Record<string, ArtifactRevision>;
  runs?: Run[];
  editJobs?: EditJob[];
  conversationId?: string;
  extraConversations?: Conversation[];
}) {
  const cid = options.conversationId ?? "conv-1";
  const conv: Conversation = { id: cid, title: "剪辑测试对话", revision: 1, updatedAt: NOW };
  const snapshot: Snapshot = {
    conversation: conv,
    eventCursor: "cur-1",
    messages: { items: [], nextCursor: null, watermark: "wm-1" },
    artifacts: { items: options.artifacts ?? [], nextCursor: null, watermark: "wm-1" },
    runs: { items: options.runs ?? [], nextCursor: null, watermark: "wm-1" },
    proposals: { items: [], nextCursor: null, watermark: "wm-1" },
    works: options.works,
    worksNextCursor: null,
    materialBatches: [],
    activeRequestId: null,
  };
  vi.spyOn(agentApi, "bootstrap").mockResolvedValue(BOOTSTRAP);
  vi.spyOn(agentApi, "listConversations").mockResolvedValue({
    items: [conv, ...(options.extraConversations ?? [])],
    nextCursor: null,
    watermark: "wm-1",
  });
  vi.spyOn(agentApi, "snapshot").mockImplementation(async id => ({
    ...snapshot,
    conversation: id === cid ? conv : (options.extraConversations?.find(c => c.id === id) ?? { ...conv, id }),
    works: id === cid ? options.works : [],
    artifacts: { items: id === cid ? (options.artifacts ?? []) : [], nextCursor: null, watermark: "wm-1" },
    runs: { items: id === cid ? (options.runs ?? []) : [], nextCursor: null, watermark: "wm-1" },
  }));
  const listEdits = vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: options.editJobs ?? [] });
  const readRev = vi.spyOn(agentApi, "readRevision").mockImplementation(async (artId, revId) => {
    const found = options.revisions?.[`${artId}:${revId}`];
    if (!found) throw new Error(`missing revision ${artId}:${revId}`);
    return found;
  });
  const readHead = vi.spyOn(agentApi, "readArtifactHead").mockImplementation(async artId => {
    const found = options.artifacts?.find(a => a.id === artId);
    if (!found) throw new Error(`missing artifact ${artId}`);
    return found;
  });
  vi.spyOn(agentApi, "latestReviewFeedback").mockResolvedValue({ message: null });
  vi.spyOn(agentApi, "reviewApprovalHistory").mockResolvedValue({ items: [], nextCursor: null });
  return { listEdits, readRev, readHead };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mockMatchMedia(false);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  // 禁用 EventSource 防止 jsdom 尝试建连
  vi.stubGlobal("EventSource", class {
    close() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("E1 纯逻辑契约：成片视频解析与待剪方案匹配", () => {
  it("视频不在 outputRevisions 第 0 项时精确选出成片视频，不盲取字幕/工程或最新稿", () => {
    const subHead: ArtifactHead = {
      id: "art-sub-1", title: "软字幕", kind: "file",
      workId: "work-1", revisionId: "rev-sub-1", revisionNumber: 1, updatedAt: NOW,
    };
    const { head: videoHead, rev: videoRev } = makeVideoArtifact("art-video-1", "rev-video-1", 1, 37000);
    // head 已推进到 v2，但该 run 绑定的仍然是 rev-video-1
    const advancedHead = { ...videoHead, revisionId: "rev-video-2", revisionNumber: 2 };
    const run = makeRun({
      outputRevisions: [
        { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
        { artifactId: "art-video-1", revisionId: "rev-video-1" },
      ],
    });
    const work = makeWork({
      reviewGroups: [{
        id: "grp-cut", title: "剪辑", revision: 1, nextIntent: null,
        items: [{
          id: "item-vid", label: "成片", role: "video", required: false,
          draft: { kind: "artifact_revision", artifactId: "art-video-1", revisionId: "rev-video-2", digest: DIGEST },
          approved: { kind: "artifact_revision", artifactId: "art-video-1", revisionId: "rev-video-1", digest: DIGEST },
          confirmationId: "c1", approvedAt: NOW, finalizedSource: null,
        }],
      }],
    });

    const resolved = resolveRunFinishedVideo(
      run,
      [work],
      [subHead, advancedHead],
      { "art-video-1:rev-video-1": videoRev },
    );
    expect(resolved.kind).toBe("review_target");
    if (resolved.kind === "review_target") {
      expect(resolved.ref).toEqual({ artifactId: "art-video-1", revisionId: "rev-video-1" });
      expect(resolved.target.revisionId).toBe("rev-video-1");
    }
  });

  it("多视频无法唯一确定时列出全部候选，无输出或已清理时明确提示", () => {
    const v1 = makeVideoArtifact("art-v1", "rev-v1", 1, 12000);
    const v2 = makeVideoArtifact("art-v2", "rev-v2", 1, 20000);
    const ambiguous = resolveRunFinishedVideo(
      makeRun({
        outputRevisions: [
          { artifactId: "art-v1", revisionId: "rev-v1" },
          { artifactId: "art-v2", revisionId: "rev-v2" },
        ],
      }),
      [makeWork()],
      [v1.head, v2.head],
      { "art-v1:rev-v1": v1.rev, "art-v2:rev-v2": v2.rev },
    );
    expect(ambiguous.kind).toBe("ambiguous");
    if (ambiguous.kind === "ambiguous") {
      expect(ambiguous.candidates.map(c => c.ref.artifactId)).toEqual(["art-v1", "art-v2"]);
    }

    const empty = resolveRunFinishedVideo(makeRun({ outputRevisions: [] }), [makeWork()], [], {});
    expect(empty.kind).toBe("missing");

    const cleaned = resolveRunFinishedVideo(
      makeRun(),
      [makeWork()],
      [v1.head],
      { "art-video-1:rev-video-1": { ...v1.rev, artifactId: "art-video-1", revisionId: "rev-video-1", archivedAt: NOW } },
    );
    expect(cleaned.kind).toBe("cleaned");
  });

  it("matchPendingEditPlan 只精确匹配 work.editJobId 与 decision.plan，不误伤其他 plan 项", () => {
    const job = makeEditJob();
    const work = makeWork();
    const planItem = work.reviewGroups[0]!.items[0]!;
    expect(matchPendingEditPlan(work, planItem, [job])?.id).toBe("edit-1");

    // 其他普通方案稿（作品无 editJobId 或 revisionId 不同）绝不误拦截
    const { editJobId: _omit, ...workWithoutEdit } = makeWork({ id: "work-other" });
    expect(matchPendingEditPlan(workWithoutEdit, planItem, [job])).toBeNull();

    const oldRevisionItem = {
      ...planItem,
      draft: { kind: "artifact_revision" as const, artifactId: "art-plan-1", revisionId: "rev-plan-1", digest: DIGEST },
    };
    expect(matchPendingEditPlan(work, oldRevisionItem, [job])).toBeNull();

    // 已提交渲染的不再视为待确认剪辑
    const submittedJob = makeEditJob({ state: "submitted", runId: "run-1" });
    expect(matchPendingEditPlan(work, planItem, [submittedJob])).toBeNull();
  });
});

describe("E1 认可与剪辑确认分离（WorkStagePanel）", () => {
  it("待剪辑方案替换为「查看并确认剪辑」，整组认可排除待剪项且不误报整组完成，普通 plan 与已认可未渲染老记录照常工作", async () => {
    const job = makeEditJob();
    const planArt = makePlanArtifact();
    const scriptHead = { artifactId: "art-script-1", revisionId: "rev-script-1" };
    const scriptRev: ArtifactRevision = {
      ...scriptHead, revisionNumber: 1, baseRevisionId: null, digest: DIGEST,
      content: { format: "markdown", text: "开场台词稿" }, requestId: "req-1", runId: null, createdAt: NOW,
    };
    const work = makeWork({
      reviewGroups: [{
        id: "grp-1", title: "选段与脚本", revision: 2, nextIntent: null,
        items: [
          {
            id: "item-plan-1", label: "选段建议", role: "plan", required: true,
            draft: { kind: "artifact_revision", artifactId: "art-plan-1", revisionId: "rev-plan-2", digest: DIGEST },
            approved: null, confirmationId: null, approvedAt: null, finalizedSource: null,
          },
          {
            id: "item-script-1", label: "口播脚本", role: "content", required: true,
            draft: { kind: "artifact_revision", ...scriptHead, digest: DIGEST },
            approved: null, confirmationId: null, approvedAt: null, finalizedSource: null,
          },
        ],
      }],
    });

    const onConfirmReview = vi.fn().mockResolvedValue(true);
    const onOpenEditJob = vi.fn();

    const { rerender } = render(
      <WorkStagePanel
        conversationId="conv-1"
        works={[work]}
        selectedWorkId="work-1"
        navigation={null}
        onOpenReview={vi.fn()}
        buffers={new Map()}
        onOpenSource={vi.fn()}
        revisions={{ "art-plan-1:rev-plan-2": planArt.rev, "art-script-1:rev-script-1": scriptRev }}
        runs={[]}
        materialBatches={[]}
        editJobs={[job]}
        onOpenEditJob={onOpenEditJob}
        onConfirmReview={onConfirmReview}
        onContinueReview={vi.fn().mockResolvedValue(true)}
        onAdoptPreview={vi.fn().mockResolvedValue(true)}
        reviewBusyKeys={[]}
        canContinueText
        onOpenRun={vi.fn()}
        onEnsureRun={vi.fn()}
        referenceErrors={{}}
        feedback={EMPTY_FEEDBACK}
        simulated={false}
        openBatchId={null}
        onBindChatTarget={vi.fn()}
      />,
    );

    // 1. 待剪辑方案显示「查看并确认剪辑」，绝不显示普通「认可 v2」，点击只打开核对区，绝不调 confirmReview
    expect(screen.queryByRole("button", { name: /认可 v2/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "查看并确认剪辑" }));
    expect(onOpenEditJob).toHaveBeenCalledWith("edit-1", { workId: "work-1", focusConfirm: true });
    expect(onConfirmReview).not.toHaveBeenCalled();

    // 2. 整组动作排除待剪辑方案，只包含普通脚本项
    const moreTrigger = screen.getByLabelText("更多审阅操作");
    await userEvent.click(moreTrigger);
    expect(screen.getByText(/待剪辑方案需通过「查看并确认剪辑」单独确认/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "认可其余项" }));
    expect(onConfirmReview).toHaveBeenCalledTimes(1);
    const [, , action, entries] = onConfirmReview.mock.calls[0]!;
    expect(action).toBe("approve");
    expect(entries).toHaveLength(1);
    expect(entries[0].itemId).toBe("item-script-1");

    // 3. 已认可但未渲染的老记录仍可进入剪辑
    const legacyApprovedWork = makeWork({
      reviewGroups: [{
        id: "grp-1", title: "实拍选段", revision: 2, nextIntent: null,
        items: [{
          id: "item-plan-1", label: "选段建议", role: "plan", required: true,
          draft: { kind: "artifact_revision", artifactId: "art-plan-1", revisionId: "rev-plan-2", digest: DIGEST },
          approved: { kind: "artifact_revision", artifactId: "art-plan-1", revisionId: "rev-plan-2", digest: DIGEST },
          confirmationId: "legacy-confirm", approvedAt: NOW, finalizedSource: null,
        }],
      }],
    });
    rerender(
      <WorkStagePanel
        conversationId="conv-1"
        works={[legacyApprovedWork]}
        selectedWorkId="work-1"
        navigation={null}
        onOpenReview={vi.fn()}
        buffers={new Map()}
        onOpenSource={vi.fn()}
        revisions={{ "art-plan-1:rev-plan-2": planArt.rev }}
        runs={[]}
        materialBatches={[]}
        editJobs={[job]}
        onOpenEditJob={onOpenEditJob}
        onConfirmReview={onConfirmReview}
        onContinueReview={vi.fn().mockResolvedValue(true)}
        onAdoptPreview={vi.fn().mockResolvedValue(true)}
        reviewBusyKeys={[]}
        canContinueText
        onOpenRun={vi.fn()}
        onEnsureRun={vi.fn()}
        referenceErrors={{}}
        feedback={EMPTY_FEEDBACK}
        simulated={false}
        openBatchId={null}
        onBindChatTarget={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "查看并确认剪辑" })).toBeInTheDocument();

    // 4. 普通 role === "plan"（无对应 editJobId）仍走正常「认可 v2」
    const { editJobId: _omitNormal, ...normalPlanWork } = makeWork();
    rerender(
      <WorkStagePanel
        conversationId="conv-1"
        works={[normalPlanWork]}
        selectedWorkId="work-1"
        navigation={null}
        onOpenReview={vi.fn()}
        buffers={new Map()}
        onOpenSource={vi.fn()}
        revisions={{ "art-plan-1:rev-plan-2": planArt.rev }}
        runs={[]}
        materialBatches={[]}
        editJobs={[job]}
        onOpenEditJob={onOpenEditJob}
        onConfirmReview={onConfirmReview}
        onContinueReview={vi.fn().mockResolvedValue(true)}
        onAdoptPreview={vi.fn().mockResolvedValue(true)}
        reviewBusyKeys={[]}
        canContinueText
        onOpenRun={vi.fn()}
        onEnsureRun={vi.fn()}
        referenceErrors={{}}
        feedback={EMPTY_FEEDBACK}
        simulated={false}
        openBatchId={null}
        onBindChatTarget={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /认可 v2/ })).toBeInTheDocument();
  });
});

describe("E1 端到端工作台回归：单一入口、双作品、成片直放、历史不借用最新、刷新恢复、快速切页与手机端抽屉", () => {
  it("旧会话成功版一眼可见「播放成片」，缺失 run 时按 ID 补读后一键直达匹配视频播放器，不经过制作记录", async () => {
    const video = makeVideoArtifact("art-video-1", "rev-video-1", 1, 37000);
    video.rev.runId = "run-bound-1";
    const work = makeWork({
      reviewGroups: [
        ...makeWork().reviewGroups,
        {
          id: "grp-cut", title: "剪辑", revision: 1, nextIntent: null,
          items: [{
            id: "item-video-1", label: "剪辑草稿", role: "video", required: false,
            draft: { kind: "artifact_revision", artifactId: "art-video-1", revisionId: "rev-video-1", digest: DIGEST },
            approved: null, confirmationId: null, approvedAt: null, finalizedSource: null,
          }],
        },
      ],
    });
    const succeededJob = makeEditJob({
      state: "submitted",
      stage: "已确认，正在剪辑",
      runId: "run-bound-1",
    });
    const boundRun = makeRun({
      id: "run-bound-1",
      outputRevisions: [{ artifactId: "art-video-1", revisionId: "rev-video-1" }],
    });
    // 故意不在 snapshot.runs 中下发 boundRun，验证缺失 run 会按 ID 补读并展示一键播放入口
    const { listEdits } = setupWorkbenchMocks({
      works: [work],
      artifacts: [video.head],
      revisions: { "art-video-1:rev-video-1": video.rev },
      runs: [],
      editJobs: [succeededJob],
    });
    const readRun = vi.spyOn(agentApi, "readRun").mockResolvedValue(boundRun);

    render(
      <MemoryRouter initialEntries={["/agent/conv-1"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    // 即使旧数据成功版默认没有展开审片，补读后对话摘要卡即刻出现「播放成片」按钮
    const playButtons = await screen.findAllByRole("button", { name: /播放成片/ });
    expect(playButtons.length).toBeGreaterThanOrEqual(1);
    expect(listEdits).toHaveBeenCalledTimes(1);
    expect(readRun).toHaveBeenCalledWith("run-bound-1");

    // 点一次即打开匹配的成片视频播放器（非制作记录页）
    await userEvent.click(playButtons[0]!);
    const videoEl = await screen.findByLabelText("视频预览");
    expect(videoEl).toHaveAttribute("src", "/api/agent/v1/blobs/blob-rev-video-1/content");
    expect(screen.queryByRole("heading", { name: "制作记录" })).toBeNull();
  });

  it("双作品各自携带目标任务进入对应选段，不共享第一个 .frame-edits[data-ready]，且 listEdits 只查一次", async () => {
    const workA = makeWork({ id: "work-a", title: "作品甲", editJobId: "edit-a" });
    const workB = makeWork({ id: "work-b", title: "作品乙", editJobId: "edit-b" });
    const jobA = makeEditJob({
      id: "edit-a", workId: "work-a",
      decision: { ...makeEditJob().decision!, durationMs: 10000, summary: "甲方案摘要" },
    });
    const jobB = makeEditJob({
      id: "edit-b", workId: "work-b",
      decision: {
        ...makeEditJob().decision!,
        order: ["v0-0", "v1-0"],
        durationMs: 25000,
        summary: "乙方案摘要",
      },
    });
    const { listEdits } = setupWorkbenchMocks({
      works: [workA, workB],
      editJobs: [jobA, jobB],
    });

    render(
      <MemoryRouter initialEntries={["/agent/conv-1"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    const openB = await screen.findByRole("button", { name: "预览这版 · 25 秒" });
    await userEvent.click(openB);
    expect(await screen.findByText("乙方案摘要")).toBeInTheDocument();
    expect(screen.queryByText("甲方案摘要")).toBeNull();
    // 摘要卡与舞台审片主体共用单一拉取
    expect(listEdits).toHaveBeenCalledTimes(1);
  });

  it("历史方案标注只读且不借用最新成片，支持缺源容错与刷新恢复指定历史版本", async () => {
    const v2Job = makeEditJob({
      id: "edit-hist",
      workId: "work-1",
      state: "submitted",
      runId: "run-1",
      decision: {
        ...makeEditJob().decision!,
        revision: 2,
        durationMs: 10000,
      },
    });
    const v1Decision = {
      ...v2Job.decision!,
      revision: 1,
      durationMs: 25000,
      order: ["v0-0", "v1-0"],
      summary: "旧版完整保留",
    };
    const video = makeVideoArtifact("art-video-1", "rev-video-1", 1, 10000);
    const work = makeWork({ editJobId: "edit-hist" });
    setupWorkbenchMocks({
      works: [work],
      artifacts: [video.head],
      revisions: { "art-video-1:rev-video-1": video.rev },
      runs: [makeRun()],
      editJobs: [v2Job],
    });
    const readEdit = vi.spyOn(agentApi, "readEdit").mockResolvedValue({ ...v2Job, decision: v1Decision });

    // 通过深链接/刷新恢复直接进入 v1 历史只读版
    render(
      <MemoryRouter initialEntries={["/agent/conv-1?editJob=edit-hist&editRev=1"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText(/正在查看历史方案 v1（只读 · 25 秒），不对应当前成片/);
    expect(readEdit).toHaveBeenCalledWith("conv-1", "edit-hist", 1);
    // 舞台历史方案内不借用当前成片的「成片已就绪」横幅
    const stage = document.querySelector(".frame-edits-stage")!;
    expect(within(stage as HTMLElement).queryByText(/成片已就绪/)).toBeNull();
    expect(within(stage as HTMLElement).queryByRole("button", { name: /播放成片/ })).toBeNull();
    expect(within(stage as HTMLElement).getByRole("button", { name: "回到当前方案" })).toBeInTheDocument();
  });

  it("来源已删除时不崩溃并展示可恢复提示", async () => {
    const brokenJob = makeEditJob({
      decision: {
        ...makeEditJob().decision!,
        items: [{ id: "v5-0", slot: 5, startMs: 0, endMs: 5000, kind: "scene", label: "缺失源片镜头", reason: "已删除", locked: false }],
        order: ["v5-0"],
        durationMs: 5000,
      },
    });
    const Harness = () => {
      const session = useEditSession({
        conversationId: "conv-1",
        enabled: true,
        revisionKey: "1",
        persistTarget: false,
      });
      return session.jobs[0] ? (
        <EditReviewStage
          session={session}
          job={session.jobs[0]}
          artifacts={[]}
          revisions={{}}
          runs={[]}
          openArtifact={vi.fn()}
          openRun={vi.fn()}
        />
      ) : null;
    };
    vi.spyOn(agentApi, "listEdits").mockResolvedValue({ items: [brokenJob] });
    render(<Harness />);
    expect(await screen.findByText(/所选原片已不可用/)).toBeInTheDocument();
  });

  it("快速切页到设置页时，迟到的成片补读不覆盖当前设置视图；手机端进入关闭抽屉、返回保留草稿且不弹输入焦点", async () => {
    mockMatchMedia(true);
    const work = makeWork({ editJobId: "edit-mob" });
    const job = makeEditJob({ id: "edit-mob", workId: "work-1", state: "ready" });
    const succeededJob = makeEditJob({ id: "edit-done", workId: "work-1", state: "submitted", runId: "run-slow" });
    const video = makeVideoArtifact("art-video-1", "rev-video-1", 1, 37000);
    const slowRun = makeRun({ id: "run-slow", outputRevisions: [{ artifactId: "art-video-1", revisionId: "rev-video-1" }] });
    // 故意不在 snapshot.runs 下发 slowRun，使「查看成片或进度」触发异步按 ID 补读，以便验证切页竞态保护
    setupWorkbenchMocks({
      works: [work],
      artifacts: [],
      revisions: { "art-video-1:rev-video-1": video.rev },
      runs: [],
      editJobs: [job, succeededJob],
    });
    vi.spyOn(agentApi, "readArtifactHead").mockResolvedValue(video.head);

    const runResolvers: Array<(r: Run) => void> = [];
    vi.spyOn(agentApi, "readRun").mockImplementation(
      () => new Promise<Run>(resolve => { runResolvers.push(resolve); }),
    );

    const { container } = render(
      <MemoryRouter initialEntries={["/agent/conv-1"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    // 1. 手机端展开对话抽屉并输入未发送草稿
    const openChatBtn = await screen.findByRole("button", { name: "展开对话" });
    await userEvent.click(openChatBtn);
    const root = container.querySelector(".agent-root")!;
    expect(root).toHaveAttribute("data-chat-drawer", "true");

    const composer = screen.getByLabelText("消息输入") as HTMLTextAreaElement;
    await userEvent.type(composer, "帮我把结尾留长一秒");
    expect(composer.value).toBe("帮我把结尾留长一秒");

    // 2. 点击「预览这版」：先关闭抽屉、进入全宽审片、输入框未获焦（不弹键盘）
    const previewBtn = await screen.findByRole("button", { name: "预览这版 · 10 秒" });
    await userEvent.click(previewBtn);
    expect(root).not.toHaveAttribute("data-chat-drawer");
    expect(document.activeElement).not.toBe(composer);
    expect(await screen.findByRole("heading", { name: /户外实拍 · 实拍选段/ })).toBeInTheDocument();

    // 3. 点击「返回对话」：抽屉恢复打开、未发送草稿完整保留、输入框未被动获焦
    await userEvent.click(screen.getByRole("button", { name: /返回对话/ }));
    expect(root).toHaveAttribute("data-chat-drawer", "true");
    expect(composer.value).toBe("帮我把结尾留长一秒");
    expect(document.activeElement).not.toBe(composer);

    // 4. 点「查看成片或进度」触发异步按 ID 补读，期间快速切到个人设置页，迟到响应不得抢回聊天页或覆盖视图
    const playBtns = screen.getAllByRole("button", { name: /查看成片或进度|播放成片/ });
    await userEvent.click(playBtns[0]!);
    expect(root).not.toHaveAttribute("data-chat-drawer");
    expect(runResolvers.length).toBeGreaterThanOrEqual(1);
    await userEvent.click(screen.getByRole("button", { name: "打开个人设置" }));
    await act(async () => {
      for (const resolve of runResolvers.splice(0)) resolve(slowRun);
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "打开个人设置" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByLabelText("视频预览")).toBeNull();
  });

  it("#38 同作品多版本成片在进展栏与摘要卡中按修订号与时长明确消歧，并各自一键播放精确版本", async () => {
    mockMatchMedia(false);
    const v1 = makeVideoArtifact("art-video-1", "rev-video-1", 1, 37000);
    const v2 = makeVideoArtifact("art-video-1", "rev-video-2", 2, 52000);
    const runV1 = makeRun({
      id: "run-v1",
      outputRevisions: [{ artifactId: "art-video-1", revisionId: "rev-video-1" }],
      createdAt: "2026-12-13T10:00:00.000Z",
      updatedAt: "2026-12-13T10:01:00.000Z",
    });
    const runV2 = makeRun({
      id: "run-v2",
      outputRevisions: [{ artifactId: "art-video-1", revisionId: "rev-video-2" }],
      createdAt: "2026-12-13T10:05:00.000Z",
      updatedAt: "2026-12-13T10:06:00.000Z",
    });
    const jobV1 = makeEditJob({
      id: "edit-v1",
      workId: "work-1",
      state: "submitted",
      stage: "已提交剪辑",
      runId: "run-v1",
      createdAt: "2026-12-13T10:00:00.000Z",
      updatedAt: "2026-12-13T10:01:00.000Z",
      decision: { ...makeEditJob().decision!, revision: 1, durationMs: 37000 },
    });
    const jobV2 = makeEditJob({
      id: "edit-v2",
      workId: "work-1",
      state: "submitted",
      stage: "已提交剪辑",
      runId: "run-v2",
      createdAt: "2026-12-13T10:05:00.000Z",
      updatedAt: "2026-12-13T10:06:00.000Z",
      decision: { ...makeEditJob().decision!, revision: 1, durationMs: 52000 },
    });
    const work = makeWork({
      editJobId: "edit-v2",
      reviewGroups: [
        {
          id: "grp-video",
          title: "成片视频",
          revision: 2,
          nextIntent: null,
          items: [
            {
              id: "item-video-1",
              label: "成片视频",
              role: "video",
              required: true,
              draft: { kind: "artifact_revision", artifactId: "art-video-1", revisionId: "rev-video-2", digest: DIGEST },
              approved: null,
              confirmationId: null,
              approvedAt: null,
              finalizedSource: null,
            },
          ],
        },
      ],
    });
    setupWorkbenchMocks({
      works: [work],
      artifacts: [v2.head],
      revisions: {
        "art-video-1:rev-video-1": v1.rev,
        "art-video-1:rev-video-2": v2.rev,
      },
      runs: [runV2, runV1],
      editJobs: [jobV2, jobV1],
    });
    vi.spyOn(agentApi, "remixTimeline").mockResolvedValue({ available: false });

    const { container } = render(
      <MemoryRouter initialEntries={["/agent/conv-1"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    // 1. 顶部/底部进展条（TaskProgress）展示两个明确区分版本与时长的入口，不出现两个相同文案按钮
    await waitFor(() => {
      const statusBar = container.querySelector(".agent-edit-status");
      expect(statusBar).not.toBeNull();
      const buttons = within(statusBar as HTMLElement).getAllByRole("button");
      expect(buttons).toHaveLength(2);
      const texts = buttons.map(b => b.textContent?.trim() ?? "");
      expect(texts[0]).not.toBe(texts[1]);
      expect(texts.some(t => t.includes("v2 · 52 秒"))).toBe(true);
      expect(texts.some(t => t.includes("v1 · 37 秒"))).toBe(true);
    });

    // 2. 摘要卡明确区分「已成片（v2 · 52 秒）」与「历史成片（v1 · 37 秒）」
    const cardV2 = container.querySelector('[data-edit-job="edit-v2"]') as HTMLElement;
    const cardV1 = container.querySelector('[data-edit-job="edit-v1"]') as HTMLElement;
    expect(within(cardV2).getByText("已成片")).toBeInTheDocument();
    expect(within(cardV2).getByRole("button", { name: /播放成片 · v2 · 52 秒/ })).toBeInTheDocument();
    expect(within(cardV1).getByText("历史成片")).toBeInTheDocument();
    expect(within(cardV1).getByText(/最新已更新至 v2 · 52 秒/)).toBeInTheDocument();
    expect(within(cardV1).getByRole("button", { name: /播放成片 · v1 · 37 秒/ })).toBeInTheDocument();

    // 3. 点击旧版「播放成片 · v1 · 37 秒」直接播放 v1（blob-rev-video-1），不进入继续修改面板
    await userEvent.click(within(cardV1).getByRole("button", { name: /播放成片 · v1 · 37 秒/ }));
    await waitFor(() => {
      const videoEl = container.querySelector("video");
      expect(videoEl?.getAttribute("src")).toContain("blob-rev-video-1");
    });
    expect(container.querySelector(".frame-edits-stage")).toBeNull();

    // 4. 点击进展栏 v2 按钮切换播放 v2（blob-rev-video-2）
    const statusBar = container.querySelector(".agent-edit-status") as HTMLElement;
    await userEvent.click(within(statusBar).getByRole("button", { name: /v2 · 52 秒/ }));
    await waitFor(() => {
      const videoEl = container.querySelector("video");
      expect(videoEl?.getAttribute("src")).toContain("blob-rev-video-2");
    });
  });

  it("#38 「继续修改」与「播放成片」解耦：新版与旧版在 390×844 手机端均直达可见可执行面板且绝不自动派生", async () => {
    mockMatchMedia(true);
    const v1 = makeVideoArtifact("art-video-1", "rev-video-1", 1, 37000);
    const v2 = makeVideoArtifact("art-video-1", "rev-video-2", 2, 52000);
    const runV1 = makeRun({
      id: "run-v1",
      outputRevisions: [{ artifactId: "art-video-1", revisionId: "rev-video-1" }],
      createdAt: "2026-12-13T10:00:00.000Z",
      updatedAt: "2026-12-13T10:01:00.000Z",
    });
    const runV2 = makeRun({
      id: "run-v2",
      outputRevisions: [{ artifactId: "art-video-1", revisionId: "rev-video-2" }],
      createdAt: "2026-12-13T10:05:00.000Z",
      updatedAt: "2026-12-13T10:06:00.000Z",
    });
    const jobV1 = makeEditJob({
      id: "edit-v1",
      workId: "work-1",
      state: "submitted",
      stage: "已提交剪辑",
      runId: "run-v1",
      createdAt: "2026-12-13T10:00:00.000Z",
      updatedAt: "2026-12-13T10:01:00.000Z",
      decision: { ...makeEditJob().decision!, revision: 1, durationMs: 37000 },
    });
    const jobV2 = makeEditJob({
      id: "edit-v2",
      workId: "work-1",
      state: "submitted",
      stage: "已提交剪辑",
      runId: "run-v2",
      createdAt: "2026-12-13T10:05:00.000Z",
      updatedAt: "2026-12-13T10:06:00.000Z",
      decision: { ...makeEditJob().decision!, revision: 1, durationMs: 52000 },
    });
    const work = makeWork({
      editJobId: "edit-v2",
      reviewGroups: [
        {
          id: "grp-video",
          title: "成片视频",
          revision: 2,
          nextIntent: null,
          items: [
            {
              id: "item-video-1",
              label: "成片视频",
              role: "video",
              required: true,
              draft: { kind: "artifact_revision", artifactId: "art-video-1", revisionId: "rev-video-2", digest: DIGEST },
              approved: null,
              confirmationId: null,
              approvedAt: null,
              finalizedSource: null,
            },
          ],
        },
      ],
    });
    setupWorkbenchMocks({
      works: [work],
      artifacts: [v2.head],
      revisions: {
        "art-video-1:rev-video-1": v1.rev,
        "art-video-1:rev-video-2": v2.rev,
      },
      runs: [runV2, runV1],
      editJobs: [jobV2, jobV1],
    });
    const changeEditSpy = vi.spyOn(agentApi, "changeEdit");
    vi.spyOn(agentApi, "remixTimeline").mockResolvedValue({
      available: true,
      revision: 2,
      base: { artifactId: "art-video-1", revisionId: "rev-video-2" },
      segments: [
        { id: "seg-1", label: "开场镜头", kind: "video", startMs: 0, durationMs: 52000, sourceDurationMs: 52000, originalGain: 1 },
      ],
      narrationGain: null,
      musicGain: null,
      duckUnderNarration: false,
      subtitles: null,
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/agent/conv-1"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    const root = container.querySelector(".agent-root") as HTMLElement;
    await userEvent.click(await screen.findByRole("button", { name: "展开对话" }));
    expect(root).toHaveAttribute("data-chat-drawer", "true");
    const composer = screen.getByLabelText("消息输入") as HTMLTextAreaElement;
    await userEvent.type(composer, "保留第二段结尾");

    // 1. 最新版（v2 · 52 秒）点击「继续修改」：关闭抽屉、直达可见可执行面板，不自动派生
    const cardV2 = container.querySelector('[data-edit-job="edit-v2"]') as HTMLElement;
    await userEvent.click(within(cardV2).getByRole("button", { name: "继续修改" }));
    expect(root).not.toHaveAttribute("data-chat-drawer");
    const latestModifyPanel = await screen.findByRole("region", { name: "继续修改当前成片" });
    expect(within(latestModifyPanel).getByRole("button", { name: "回到原片调整" })).toBeInTheDocument();
    expect(within(latestModifyPanel).getByRole("button", { name: "基于当前成片微调" })).toBeInTheDocument();
    expect(changeEditSpy).not.toHaveBeenCalled();

    // 1b. 点击「基于当前成片微调」打开 v2 成片并自动展开「微调时间线与混音」
    await userEvent.click(within(latestModifyPanel).getByRole("button", { name: "基于当前成片微调" }));
    await waitFor(() => {
      const remixDetails = container.querySelector("details.frame-remix") as HTMLDetailsElement | null;
      expect(remixDetails).not.toBeNull();
      expect(remixDetails?.open).toBe(true);
    });

    // 2. 旧版（v1 · 37 秒）点击「继续修改」：停留在可见可执行旧版面板，不掉进只读播放器，后台隐藏的 v2 视频暂停且不可交互，绝不自动派生
    await userEvent.click(screen.getByRole("button", { name: "展开对话" }));
    expect(composer.value).toBe("保留第二段结尾");
    const cardV1 = container.querySelector('[data-edit-job="edit-v1"]') as HTMLElement;
    await userEvent.click(within(cardV1).getByRole("button", { name: "继续修改" }));
    expect(root).not.toHaveAttribute("data-chat-drawer");
    const oldModifyPanel = await screen.findByRole("region", { name: "旧版成片续改" });
    expect(oldModifyPanel.closest("[hidden]")).toBeNull();
    expect(oldModifyPanel).toHaveTextContent("当前作品最新成片已是 v2 · 52 秒");
    expect(within(oldModifyPanel).getByRole("button", { name: "基于 v1 · 37 秒 回到原片调整" })).toBeInTheDocument();
    const goLatestBtn = within(oldModifyPanel).getByRole("button", { name: "前往最新成片继续修改（v2 · 52 秒）" });
    expect(goLatestBtn).toBeInTheDocument();
    expect(within(oldModifyPanel).getByRole("button", { name: /播放此旧版成片 · v1 · 37 秒/ })).toBeInTheDocument();
    // 隐藏保留的 WorkCenter 内旧 v2 播放器必须被隐藏、inert 且处于暂停态，不会跳回视频查看器
    const retainedVideos = screen.queryAllByLabelText("视频预览") as HTMLVideoElement[];
    for (const v of retainedVideos) {
      expect(v.closest("[hidden]")).not.toBeNull();
      expect(v.paused).toBe(true);
    }
    expect(changeEditSpy).not.toHaveBeenCalled();

    // 2b. 用户显式选择「前往最新成片继续修改（v2 · 52 秒）」才切到新版修改面板，且仍不自动派生
    await userEvent.click(goLatestBtn);
    expect(await screen.findByRole("region", { name: "继续修改当前成片" })).toBeInTheDocument();
    expect(changeEditSpy).not.toHaveBeenCalled();

    // 2c. 点击「返回对话」恢复抽屉与未发送草稿，不唤起输入框焦点
    await userEvent.click(screen.getByRole("button", { name: /返回对话/ }));
    expect(root).toHaveAttribute("data-chat-drawer", "true");
    expect(composer.value).toBe("保留第二段结尾");
    expect(document.activeElement).not.toBe(composer);

    // 3. 旧版点击「播放成片 · v1 · 37 秒」仍保持一键直放，不展开微调抽屉
    await userEvent.click(within(cardV1).getByRole("button", { name: /播放成片 · v1 · 37 秒/ }));
    await waitFor(() => {
      const videoEl = container.querySelector("video");
      expect(videoEl?.getAttribute("src")).toContain("blob-rev-video-1");
    });
    const remixAfterPlay = container.querySelector("details.frame-remix") as HTMLDetailsElement | null;
    expect(remixAfterPlay?.open ?? false).toBe(false);
  });

  it("#52-A1 已取消的派生选段任务不再被 matchPendingEditPlan 误判为待确认剪辑", () => {
    const work = makeWork({ editJobId: "edit-cancelled" });
    const cancelledJob = makeEditJob({ id: "edit-cancelled", workId: work.id, state: "cancelled" });
    const planItem = work.reviewGroups[0]!.items[0]!;
    expect(matchPendingEditPlan(work, planItem, [cancelledJob])).toBeNull();
    const readyJob = makeEditJob({ id: "edit-cancelled", workId: work.id, state: "ready" });
    expect(matchPendingEditPlan(work, planItem, [readyJob])?.id).toBe("edit-cancelled");
  });

  it("S23-C 真实工作台端到端按钮状态恢复：上传视频 → 审看方案 → 确认剪辑（含失败恢复与成功提交） → 成片可看可下载", async () => {
    mockMatchMedia(false);
    const cid = "conv-s23c-e2e";
    const conv: Conversation = { id: cid, title: "本地剪辑闭环", revision: 1, updatedAt: NOW };
    const planArt = makePlanArtifact("art-plan-e2e", "rev-plan-e2e", 1, "保留开场 10 秒实拍镜头，直接硬切交付无声 MP4。");
    const videoArt = makeVideoArtifact("art-video-e2e", "rev-video-e2e", 1, 10000);
    const readyWork = makeWork({
      id: "work-e2e",
      title: "本地硬切样片",
      revision: 1,
      editJobId: "edit-e2e",
      reviewGroups: [
        {
          id: "grp-e2e",
          title: "实拍选段",
          revision: 1,
          nextIntent: null,
          items: [
            {
              id: "item-plan-e2e",
              label: "选段方案",
              role: "plan",
              required: true,
              draft: { kind: "artifact_revision", artifactId: planArt.head.id, revisionId: planArt.head.revisionId, digest: DIGEST },
              approved: null,
              confirmationId: null,
              approvedAt: null,
              finalizedSource: null,
            },
          ],
        },
      ],
    });
    const completedWork: Work = {
      ...readyWork,
      revision: 2,
      reviewGroups: [
        ...readyWork.reviewGroups,
        {
          id: "grp-video-e2e",
          title: "成片",
          revision: 1,
          nextIntent: null,
          items: [
            {
              id: "item-video-e2e",
              label: "成片视频",
              role: "video",
              required: true,
              draft: { kind: "artifact_revision", artifactId: videoArt.head.id, revisionId: videoArt.head.revisionId, digest: DIGEST },
              approved: null,
              confirmationId: null,
              approvedAt: null,
              finalizedSource: null,
            },
          ],
        },
      ],
    };
    const readyJob = makeEditJob({
      id: "edit-e2e",
      workId: readyWork.id,
      revision: 1,
      state: "ready",
      stage: "等待确认选段",
      decision: {
        ...makeEditJob().decision!,
        revision: 1,
        plan: { artifactId: planArt.head.id, revisionId: planArt.head.revisionId },
        durationMs: 10000,
      },
    });
    const submittedJob: EditJob = {
      ...readyJob,
      revision: 2,
      state: "submitted",
      stage: "已确认，正在剪辑",
      runId: "run-e2e-1",
    };
    const runningRun = makeRun({
      id: "run-e2e-1",
      conversationId: cid,
      workId: readyWork.id,
      state: "running",
      revision: 1,
      outputRevisions: [],
      operations: [{ operationId: "edit", kind: "render", state: "running", media: null }],
    });
    const succeededRun = makeRun({
      id: "run-e2e-1",
      conversationId: cid,
      workId: readyWork.id,
      state: "succeeded",
      revision: 2,
      outputRevisions: [{ artifactId: videoArt.head.id, revisionId: videoArt.head.revisionId }],
      operations: [{ operationId: "edit", kind: "render", state: "succeeded", media: null }],
    });

    let currentJobs: EditJob[] = [];
    const currentSnapshot: Snapshot = {
      conversation: conv,
      eventCursor: "cur-e2e-1",
      messages: { items: [], nextCursor: null, watermark: "wm-1" },
      artifacts: { items: [], nextCursor: null, watermark: "wm-1" },
      runs: { items: [], nextCursor: null, watermark: "wm-1" },
      proposals: { items: [], nextCursor: null, watermark: "wm-1" },
      works: [],
      worksNextCursor: null,
      materialBatches: [],
      activeRequestId: null,
    };
    const revisionMap: Record<string, ArtifactRevision> = {
      [`${planArt.head.id}:${planArt.head.revisionId}`]: planArt.rev,
      [`${videoArt.head.id}:${videoArt.head.revisionId}`]: videoArt.rev,
    };

    vi.spyOn(agentApi, "bootstrap").mockResolvedValue(BOOTSTRAP);
    vi.spyOn(agentApi, "listConversations").mockResolvedValue({ items: [conv], nextCursor: null, watermark: "wm-1" });
    vi.spyOn(agentApi, "readConversation").mockResolvedValue(conv);
    vi.spyOn(agentApi, "snapshot").mockImplementation(async () => structuredClone(currentSnapshot));
    vi.spyOn(agentApi, "listEdits").mockImplementation(async () => ({ items: currentJobs }));
    vi.spyOn(agentApi, "readArtifactHead").mockImplementation(async id => {
      if (id === planArt.head.id) return planArt.head;
      if (id === videoArt.head.id) return videoArt.head;
      throw new Error(`unexpected artifact ${id}`);
    });
    vi.spyOn(agentApi, "readRevision").mockImplementation(async (id, revId) => {
      const found = revisionMap[`${id}:${revId}`];
      if (!found) throw new Error(`unexpected rev ${id}:${revId}`);
      return found;
    });
    vi.spyOn(agentApi, "readRun").mockImplementation(async id => {
      if (id !== "run-e2e-1") throw new Error(`unexpected run ${id}`);
      return currentSnapshot.runs.items.find(r => r.id === id) ?? runningRun;
    });
    vi.spyOn(agentApi, "readMessage").mockImplementation(async id => {
      const found = currentSnapshot.messages.items.find(m => m.id === id);
      if (!found) throw new Error(`unexpected msg ${id}`);
      return found;
    });
    vi.spyOn(agentApi, "readWork").mockImplementation(async id => {
      const found = currentSnapshot.works.find(w => w.id === id);
      if (!found) throw new Error(`unexpected work ${id}`);
      return found;
    });
    vi.spyOn(agentApi, "remixTimeline").mockResolvedValue({ available: false });

    // 1. 模拟上传视频（受控 resolve 以验证上传中按钮状态，以及完成后发送按钮恢复）
    let resolveUpload: ((v: Awaited<ReturnType<typeof agentApi.uploadFile>>) => void) | undefined;
    vi.spyOn(agentApi, "uploadFile").mockImplementation(() => new Promise(resolve => { resolveUpload = resolve; }));

    // 2. 模拟发消息触发剪辑方案产出
    vi.spyOn(agentApi, "sendMessages").mockImplementation(async (_id, body) => {
      const userMsg = {
        id: "msg-u-e2e-1",
        requestId: "req-e2e-1",
        role: "user" as const,
        text: body.text,
        state: "completed" as const,
        revision: 1,
        target: null,
        createdAt: NOW,
        createdSequence: 1,
        references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
        kind: "chat" as const,
        feedback: null,
        librarySelections: [],
      };
      currentSnapshot.messages.items = [userMsg];
      currentSnapshot.works = [readyWork];
      currentSnapshot.artifacts.items = [planArt.head];
      currentJobs = [readyJob];
      return { receiptId: "rcp-e2e-1", requestId: "req-e2e-1", messageId: userMsg.id, state: "completed", replayed: false, runId: null };
    });

    // 3. 模拟确认剪辑：第一次挂起验证禁用态后失败恢复，第二次成功进入 submitted
    let confirmAttempt = 0;
    let rejectFirstConfirm!: (err: Error) => void;
    const changeEditSpy = vi.spyOn(agentApi, "changeEdit").mockImplementation(async (_cid, _jobId, cmd) => {
      expect(cmd.action).toBe("confirm");
      confirmAttempt += 1;
      if (confirmAttempt === 1) {
        return new Promise((_resolve, reject) => { rejectFirstConfirm = reject; });
      }
      currentJobs = [submittedJob];
      currentSnapshot.runs.items = [runningRun];
      return submittedJob;
    });

    // 捕获取阅事件源以便真实推进本地剪辑完成事件
    const sseInstances: Array<{ emit: (type: string, data: unknown) => void }> = [];
    class ControlledEventSource {
      listeners = new Map<string, Array<(e: MessageEvent) => void>>();
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string) {
        sseInstances.push({
          emit: (type, data) => {
            if (type === "open") { this.onopen?.(); return; }
            const event = new MessageEvent(type, { data: JSON.stringify(data) });
            for (const fn of this.listeners.get(type) ?? []) fn(event);
          },
        });
      }
      addEventListener(type: string, fn: (e: MessageEvent) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener() {}
      close() {}
    }
    vi.stubGlobal("EventSource", ControlledEventSource);

    render(
      <MemoryRouter initialEntries={[`/agent/${cid}`]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    const composer = await screen.findByRole("textbox", { name: "消息输入" });
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][aria-label="选择本地素材"]')!;
    const videoFile = new File([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], "clip-a.mp4", { type: "video/mp4" });
    await userEvent.upload(fileInput, videoFile);

    // 未确认权利上传前，发送按钮禁用
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));

    // 等待进入实际上传并校验上传中发送按钮仍禁用，上传完成后附件就绪且发送按钮恢复可用
    await waitFor(() => expect(resolveUpload).toBeTypeOf("function"));
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    await act(async () => {
      resolveUpload!({
        conversation: { ...conv, revision: 2 },
        attachment: {
          source: { artifactId: "art-up-vid-1", revisionId: "rev-up-vid-1" },
          blobId: "blob-up-vid-1",
          mimeType: "video/mp4",
          durationMs: 10000,
          facts: { fileName: "clip-a.mp4", sizeBytes: 8, rights: "owned_or_licensed", width: 720, height: 1280 },
        },
      });
    });
    expect(await screen.findByText("clip-a.mp4")).toBeVisible();
    await userEvent.type(composer, "先给我看剪辑方案，等我确认再剪");
    const sendBtn = screen.getByRole("button", { name: "发送" });
    expect(sendBtn).toBeEnabled();

    // 发消息 -> 后端推送方案与待确认剪辑任务（通过 SSE work.changed 同步到工作台）
    await userEvent.click(sendBtn);
    await waitFor(() => expect(screen.getByText("先给我看剪辑方案，等我确认再剪")).toBeVisible());
    act(() => {
      sseInstances.at(-1)?.emit("business", {
        eventId: "ev-work-ready",
        kind: "work.changed",
        entityId: readyWork.id,
        entityVersion: 1,
      });
    });

    // 审看方案：对话摘要卡出现「预览这版 · 10 秒」，点击进入审片并点击「核对并剪辑」展开核对抽屉
    const reviewPlanEntry = await screen.findByRole("button", { name: "预览这版 · 10 秒" });
    await userEvent.click(reviewPlanEntry);
    const reviewStage = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.frame-edits-stage[data-edit-job="edit-e2e"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const openVerifyBtn = within(reviewStage).getByRole("button", { name: "核对并剪辑" });
    await userEvent.click(openVerifyBtn);
    const verifyDrawer = await within(reviewStage).findByRole("region", { name: "核对并确认剪辑" });
    const confirmEditBtn = within(verifyDrawer).getByRole("button", { name: "确认剪辑 · 10 秒" });
    expect(confirmEditBtn).toBeEnabled();

    // 首次点击「确认剪辑」：提交中按钮显式禁用且显示「正在提交剪辑…」，失败后审片操作区与摘要卡均正确报错且抽屉确认按钮完整恢复可重提
    await userEvent.click(confirmEditBtn);
    const busyConfirmBtn = await within(verifyDrawer).findByRole("button", { name: "正在提交剪辑…" });
    expect(busyConfirmBtn).toBeDisabled();
    await act(async () => { rejectFirstConfirm(new Error("临时网络抖动，请重试")); });
    const recoveredBtn = await within(verifyDrawer).findByRole("button", { name: "确认剪辑 · 10 秒" });
    expect(recoveredBtn).toBeEnabled();
    expect(within(reviewStage).getByRole("alert")).toHaveTextContent("临时网络抖动，请重试");
    const summaryCard = document.querySelector<HTMLElement>('.frame-edit-summary[data-edit-job="edit-e2e"]')!;
    expect(summaryCard).not.toBeNull();
    expect(within(summaryCard).getByRole("alert")).toHaveTextContent("临时网络抖动，请重试");

    // 第二次点击「确认剪辑」成功：核对抽屉自动收起，审片操作区显示制作进度，随后剪辑运行完成
    await userEvent.click(recoveredBtn);
    await waitFor(() => expect(within(reviewStage).queryByRole("region", { name: "核对并确认剪辑" })).toBeNull());
    expect(changeEditSpy).toHaveBeenCalledTimes(2);
    expect(await within(reviewStage).findByRole("button", { name: "查看制作进度" })).toBeVisible();

    // 推送本地剪辑成片完成：run.changed + artifact.delivered + work.changed
    currentSnapshot.runs.items = [succeededRun];
    currentSnapshot.artifacts.items = [planArt.head, videoArt.head];
    currentSnapshot.works = [completedWork];
    act(() => {
      const sse = sseInstances.at(-1);
      sse?.emit("business", { eventId: "ev-run-ok", kind: "run.changed", entityId: succeededRun.id, entityVersion: 2 });
      sse?.emit("business", { eventId: "ev-art-ok", kind: "artifact.delivered", entityId: videoArt.head.id, entityVersion: 1, notification: "new_output" });
      sse?.emit("business", { eventId: "ev-work-ok", kind: "work.changed", entityId: completedWork.id, entityVersion: 2 });
    });

    // 审片区成片横幅与摘要卡立即可播放与下载，点击审片区「播放成片 · v1 · 10 秒」进入成片审阅播放器，且播放器区可看可下载
    const finishedBanner = await within(reviewStage).findByRole("region", { name: "继续修改当前成片" });
    const stagePlayBtn = within(finishedBanner).getByRole("button", { name: "播放成片 · v1 · 10 秒" });
    expect(stagePlayBtn).toBeEnabled();
    const stageDownload = within(finishedBanner).getByRole("link", { name: "下载" });
    expect(stageDownload).toHaveAttribute("href", "/api/agent/v1/blobs/blob-rev-video-e2e/content?download=1");
    expect(within(summaryCard).getByRole("button", { name: "播放成片 · v1 · 10 秒" })).toBeEnabled();
    expect(within(summaryCard).getByRole("link", { name: "下载" })).toHaveAttribute("href", "/api/agent/v1/blobs/blob-rev-video-e2e/content?download=1");

    await userEvent.click(stagePlayBtn);
    const videoPlayer = await screen.findByLabelText("视频预览");
    expect(videoPlayer).toHaveAttribute("src", "/api/agent/v1/blobs/blob-rev-video-e2e/content");
    const reviewViewer = videoPlayer.closest<HTMLElement>(".agent-review-item");
    expect(reviewViewer).not.toBeNull();
    const deliveryBar = within(reviewViewer!).getByLabelText("当前交付信息与快捷调整");
    const viewerDownload = within(deliveryBar).getByRole("link", { name: /下载/ });
    expect(viewerDownload).toHaveAttribute("href", "/api/agent/v1/blobs/blob-rev-video-e2e/content?download=1");

    // 全流程结束后，对话工作台上传按钮与发送按钮均正常恢复可操作
    expect(screen.getByRole("button", { name: "上传素材" })).toBeEnabled();
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "不错，帮我微调片尾");
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  });
});
