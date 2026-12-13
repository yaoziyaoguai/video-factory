import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditReviewStage, EditSummaryList } from "../src/client/agent/EditSuggestions.js";
import type { EditSession } from "../src/client/agent/useEditSession.js";
import type { EditCandidate, EditJob, EditSource } from "../src/shared/agent/generated/contracts.js";

const now = "2026-12-13T12:00:00Z";
const digest = "a".repeat(64);
const modelBinding = {
  providerId: "vision-provider",
  modelId: "vision-pro",
  configurationRevisionId: "cfg-1",
  connectionId: "conn-1",
};

function makeSource(index: number, durationMs: number): EditSource {
  return {
    ref: { artifactId: `src-${index}`, revisionId: `src-${index}-v1` },
    name: `drama_take_${index + 1}.mp4`,
    blobId: `blob-raw-${index}`,
    previewBlobId: `blob-preview-${index}`,
    digest,
    durationMs,
    width: 720,
    height: 1280,
    hasAudio: true,
  };
}

function makeDramaJob(overrides: Partial<EditJob> = {}): EditJob {
  const sources: [EditSource, ...EditSource[]] = [
    makeSource(0, 12_000),
    makeSource(1, 12_000),
    makeSource(2, 16_000),
  ];
  const items: [EditCandidate, ...EditCandidate[]] = [
    {
      id: "v0-0",
      slot: 0,
      startMs: 0,
      endMs: 12_000,
      frameMs: 6000,
      quality: 90,
      label: "镜头 1",
      reason: "曝光正常，本地检出对白",
      kind: "scene",
      audioState: "speech",
      distinctAudio: true,
      dialogue: "我把备用钥匙藏在门垫下面了。",
      locked: false,
    },
    {
      id: "v1-0",
      slot: 1,
      startMs: 0,
      endMs: 12_000,
      frameMs: 6000,
      quality: 92,
      label: "镜头 2",
      reason: "曝光正常，本地检出对白，与来源 1 · 0–12 秒动作近似但对白不同，不按重复自动删去",
      kind: "scene",
      audioState: "speech",
      distinctAudio: true,
      dialogue: "收到，我拿完文件立刻给你打电话。",
      locked: false,
    },
    {
      id: "v2-0",
      slot: 2,
      startMs: 0,
      endMs: 16_000,
      frameMs: 8000,
      quality: 88,
      label: "镜头 3",
      reason: "曝光正常",
      kind: "scene",
      audioState: "ambient",
      locked: false,
    },
  ];
  return {
    id: "edit-drama-1",
    workId: "work-drama-1",
    revision: 2,
    mode: "highlights",
    goal: "剪成连贯竖屏短剧，去掉重复动作并保留完整对白",
    targetMs: 120_000,
    state: "ready",
    stage: "等待确认选段",
    createdAt: now,
    updatedAt: now,
    model: modelBinding,
    sources,
    decision: {
      revision: 1,
      plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v1" },
      order: ["v0-0", "v1-0", "v2-0"],
      captions: [],
      semantic: false,
      semanticScope: "none",
      asrStatus: "ready",
      canvas: "portrait",
      durationMs: 40_000,
      summary: "初筛全部保留，请按目标精选或手动调整。",
      items,
    },
    ...overrides,
  };
}

function makeSession(job: EditJob, submitCommand = vi.fn().mockResolvedValue(job)): EditSession {
  return {
    conversationId: "conv-drama-1",
    jobs: [job],
    loading: false,
    listError: "",
    activeTarget: {
      conversationId: "conv-drama-1",
      workId: job.workId,
      jobId: job.id,
      decisionRevision: null,
    },
    activeJob: job,
    activeDecision: job.decision ?? null,
    viewingHistorical: false,
    readingVersion: false,
    versionError: "",
    busyJobId: null,
    commandErrorByJob: {},
    commandErrorCodeByJob: {},
    statusLabel: "",
    taskEntries: [],
    refresh: vi.fn(),
    openJob: vi.fn(),
    closeJob: vi.fn(),
    selectDecisionRevision: vi.fn().mockResolvedValue(undefined),
    submitCommand,
    clearCommandError: vi.fn(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FIELD-P0 白屏 hooks 一致性、联合精选授权与 #5 精修分割回归", () => {
  it("FIELD-P0：同一 EditReviewStage 实例在无 plan -> ready -> running(contentConsent) -> ready(新版/失败) -> cancelled -> submitted 切换无 React #300 白屏", async () => {
    const submitCommand = vi.fn().mockResolvedValue(null);
    const baseJob = makeDramaJob();
    const { decision: _removedDecision, ...queuedBase } = baseJob;
    const queuedNoPlan: EditJob = {
      ...queuedBase,
      revision: 1,
      state: "queued",
      stage: "等待分析",
    };

    const session0 = makeSession(queuedNoPlan, submitCommand);
    const { rerender } = render(
      <EditReviewStage
        session={session0}
        job={queuedNoPlan}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByText("等待分析")).toBeInTheDocument();

    // 1. 无 plan -> ready（同一实例，不换 key）
    rerender(
      <EditReviewStage
        session={makeSession(baseJob, submitCommand)}
        job={baseJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByText(/本地初筛/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按目标精选（模型）" })).toBeInTheDocument();

    // 2. ready -> running(contentConsent)（真实点击「开始内容分析」后的状态切换，此前此处触发 React Error #300 白屏）
    const runningConsent: EditJob = {
      ...baseJob,
      revision: 3,
      state: "running",
      stage: "判断镜头内容 · 第 1/1 批",
      sentCalls: 1,
      contentConsent: {
        commandId: "cmd-analyze-1",
        plan: baseJob.decision!.plan,
        captions: [],
        contentScope: "visual_only",
      },
    };
    rerender(
      <EditReviewStage
        session={makeSession(runningConsent, submitCommand)}
        job={runningConsent}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByText("判断镜头内容 · 第 1/1 批")).toBeInTheDocument();
    expect(screen.getByText(/已发起 1 次模型请求/)).toBeInTheDocument();

    // 3. running(contentConsent) -> ready（新版 v2 模型精选完成）
    const readyV2: EditJob = {
      ...baseJob,
      revision: 4,
      state: "ready",
      stage: "等待确认选段",
      sentCalls: 2,
      decision: {
        ...baseJob.decision!,
        revision: 2,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v2" },
        semantic: true,
        semanticScope: "visual_only",
        summary: "模型按动作完成精选。",
      },
    };
    rerender(
      <EditReviewStage
        session={makeSession(readyV2, submitCommand)}
        job={readyV2}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByText("模型精选 · 仅画面")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /第 2 版/ })).toBeInTheDocument();

    // 4. ready(v2) -> running(contentConsent) -> ready(失败回退保留 v2，不丢版、不重发)
    const runningFail: EditJob = {
      ...readyV2,
      revision: 5,
      state: "running",
      stage: "判断镜头与对白内容 · 第 1/1 批",
      contentConsent: {
        commandId: "cmd-analyze-2",
        plan: readyV2.decision!.plan,
        captions: [],
        contentScope: "visual_and_dialogue",
      },
    };
    rerender(
      <EditReviewStage
        session={makeSession(runningFail, submitCommand)}
        job={runningFail}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    const failedBackToReady: EditJob = {
      ...readyV2,
      revision: 6,
      state: "ready",
      stage: "内容判断未完成，未采用部分结果，也不会自动重发。",
    };
    rerender(
      <EditReviewStage
        session={makeSession(failedBackToReady, submitCommand)}
        job={failedBackToReady}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("内容判断未完成，未采用部分结果，也不会自动重发。");
    expect(screen.getByRole("heading", { name: /第 2 版/ })).toBeInTheDocument();

    // 5. cancelled -> submitted 状态切换同样稳定无 hooks 错序
    const cancelled: EditJob = { ...failedBackToReady, revision: 7, state: "cancelled", stage: "已取消" };
    rerender(
      <EditReviewStage
        session={makeSession(cancelled, submitCommand)}
        job={cancelled}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "重开建议" })).toBeInTheDocument();

    const submitted: EditJob = { ...failedBackToReady, revision: 8, state: "submitted", stage: "已确认，正在剪辑", runId: "run-1" };
    rerender(
      <EditReviewStage
        session={makeSession(submitted, submitCommand)}
        job={submitted}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "查看制作进度" })).toBeInTheDocument();
    expect(submitCommand).not.toHaveBeenCalled();
  });

  it("初筛与模型区分、直达授权入口、精确文字/张数预览，切方式/切范围/切版本均清除已勾选授权", async () => {
    const user = userEvent.setup();
    const submitCommand = vi.fn().mockResolvedValue(null);
    const job = makeDramaJob();
    const session = makeSession(job, submitCommand);

    const { rerender } = render(
      <>
        <EditSummaryList
          session={session}
          works={[]}
          artifacts={[]}
          revisions={{}}
          runs={[]}
          onOpenJob={vi.fn()}
          onPlayFinished={vi.fn()}
          onOpenRun={vi.fn()}
        />
        <EditReviewStage
          session={session}
          job={job}
          artifacts={[]}
          revisions={{}}
          runs={[]}
          openArtifact={vi.fn()}
          openRun={vi.fn()}
        />
      </>,
    );

    // 摘要卡与舞台均清楚标明“本地初筛”，并有直达授权入口按钮。
    expect(screen.getByText(/本地初筛/, { selector: ".edit-stage-tag" })).toBeInTheDocument();
    const jumpBtn = screen.getByRole("button", { name: "按目标精选（模型）" });
    await user.click(jumpBtn);

    const consentDetails = document.querySelector("details.edit-consent") as HTMLDetailsElement;
    expect(consentDetails.open).toBe(true);

    // 默认选中“仅画面缩略图”，不展示对白外发预览框。
    const visualRadio = screen.getByRole("radio", { name: /仅画面缩略图/ }) as HTMLInputElement;
    const jointRadio = screen.getByRole("radio", { name: /画面缩略图 \+ 本范围对白文字/ }) as HTMLInputElement;
    expect(visualRadio.checked).toBe(true);
    expect(jointRadio.checked).toBe(false);
    expect(screen.queryByRole("region", { name: "本次将发送的对白文字预览" })).not.toBeInTheDocument();

    // 勾选仅画面授权后切换为“画面+对白”联合精选 -> 原勾选必须立即清空！
    const consentCheck = within(consentDetails).getByRole("checkbox") as HTMLInputElement;
    await user.click(consentCheck);
    expect(consentCheck.checked).toBe(true);

    await user.click(jointRadio);
    expect(consentCheck.checked).toBe(false);
    const submitBtn = within(consentDetails).getByRole("button", { name: "开始内容分析" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // 联合预览精确列出本次范围的对白文字与张数（3 段 × 3 = 9 张图，2 段对白共 30 字）。
    const preview = screen.getByRole("region", { name: "本次将发送的对白文字预览" });
    expect(preview).toHaveTextContent("9 张缩略图");
    expect(preview).toHaveTextContent("我把备用钥匙藏在门垫下面了。");
    expect(preview).toHaveTextContent("收到，我拿完文件立刻给你打电话。");
    expect(consentDetails).toHaveTextContent("vision-provider · vision-pro");
    expect(consentDetails).toHaveTextContent("可能计费");

    // 再次勾选并提交，确认提交精确的 contentScope="visual_and_dialogue"。
    await user.click(consentCheck);
    expect(submitBtn.disabled).toBe(false);
    await user.click(submitBtn);
    expect(submitCommand).toHaveBeenCalledTimes(1);
    expect(submitCommand.mock.calls[0]![1]).toMatchObject({
      action: "analyze_content",
      allowTransfer: true,
      contentScope: "visual_and_dialogue",
      plan: job.decision!.plan,
    });

    // 多段分页（>66 候选触发 range 下拉）：勾选后切换 range 必须清勾选并重置回仅画面。
    const bigItems = Array.from({ length: 70 }, (_, idx) => ({
      ...job.decision!.items[0]!,
      id: `v0-${idx * 500}`,
      slot: 0,
      startMs: idx * 500,
      endMs: idx * 500 + 500,
      dialogue: idx < 66 ? `第 ${idx + 1} 句` : undefined,
    })) as [EditCandidate, ...EditCandidate[]];
    const bigJob: EditJob = {
      ...job,
      revision: 3,
      decision: {
        ...job.decision!,
        revision: 2,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v2" },
        items: bigItems,
        order: [bigItems[0]!.id],
        durationMs: 500,
      },
    };
    const bigSession = makeSession(bigJob, submitCommand);
    rerender(
      <EditReviewStage
        session={bigSession}
        job={bigJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    const bigConsent = document.querySelector("details.edit-consent") as HTMLDetailsElement;
    bigConsent.open = true;
    await user.click(within(bigConsent).getByRole("radio", { name: /画面缩略图 \+ 本范围对白文字/ }));
    const bigCheck = within(bigConsent).getByRole("checkbox") as HTMLInputElement;
    await user.click(bigCheck);
    expect(bigCheck.checked).toBe(true);
    const rangeSelect = within(bigConsent).getByRole("combobox");
    await user.selectOptions(rangeSelect, "1");
    expect((within(bigConsent).getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect((within(bigConsent).getByRole("radio", { name: /仅画面缩略图/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("模型建议保留非永久锁可直接删去/分割；无声预算淘汰的独特对白可定位回听并一键恢复", async () => {
    const user = userEvent.setup();
    const submitCommand = vi.fn().mockResolvedValue(null);
    const base = makeDramaJob();
    const job: EditJob = {
      ...base,
      decision: {
        ...base.decision!,
        semantic: true,
        semanticScope: "visual_only",
        order: ["v1-0", "v2-0"],
        durationMs: 28_000,
        items: [
          {
            ...base.decision!.items[0]!,
            reviewHint: "fact",
            reason: "无声画面精选未选，但本地检出独特对白，受时长上限未能自动保留",
          },
          {
            ...base.decision!.items[1]!,
            locked: false,
            modelRecommended: true,
          },
          {
            ...base.decision!.items[2]!,
            locked: true,
            requiredRange: true,
          },
        ],
      },
    };
    render(
      <EditReviewStage
        session={makeSession(job, submitCommand)}
        job={job}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );

    // 打开「调整片段」，选中模型建议保留的 v1-0：非锁定，删去与分割均可点击。
    await user.click(screen.getByRole("button", { name: /调整片段/ }));
    expect(screen.getByText(/模型建议保留（未锁定，可直接删去或分割）/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /在播放头处分割/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /删去/ })).toBeEnabled();

    // 核对栏列出未保留的独特对白片段，点击「回听第 1 处」后可见「恢复此段」一键恢复。
    expect(screen.getByText(/对白待回听核对/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /回听第 1 处/ }));
    const restoreBtn = screen.getByRole("button", { name: "恢复此段" });
    await user.click(restoreBtn);
    expect(submitCommand).toHaveBeenCalledWith(job, expect.objectContaining({
      action: "revise",
      order: ["v0-0", "v1-0", "v2-0"],
    }));
  });

  it("#5 精修分割最小修复：40s 模型精选第 3 镜 30200ms 分割成功后落到相同源时间右半并显示“人工已改”，切历史/换 job/失败不套用旧定位", async () => {
    const user = userEvent.setup();
    const base = makeDramaJob();
    const modelJob: EditJob = {
      ...base,
      revision: 3,
      decision: {
        ...base.decision!,
        revision: 2,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v2" },
        semantic: true,
        semanticScope: "visual_only",
        summary: "模型按动作精选 3 镜，共 40 秒。",
      },
    };
    // 40 秒轴：v0-0(0–12s)、v1-0(12–24s)、v2-0(24–40s, 原片 0–16s)。
    // 在第 3 镜原片 6.2s（整版输出 24000+6200 = 30200ms）分割。
    const splitV3: EditJob = {
      ...modelJob,
      revision: 4,
      decision: {
        ...modelJob.decision!,
        revision: 3,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v3" },
        semantic: false,
        semanticScope: "visual_only",
        summary: "已人工分割镜头（原稿来自模型精选，新切点未经模型重新分析），两侧保留原选择，可分别删去或恢复。",
        order: ["v0-0", "v1-0", "v2-0", "v2-6200"],
        items: [
          modelJob.decision!.items[0]!,
          modelJob.decision!.items[1]!,
          { ...modelJob.decision!.items[2]!, id: "v2-0", startMs: 0, endMs: 6200, frameMs: 3100, label: "分割片段 · 镜头 3", reason: "按指定时间分割，请回看片段内容" },
          { ...modelJob.decision!.items[2]!, id: "v2-6200", startMs: 6200, endMs: 16_000, frameMs: 11_100, label: "分割片段 · 镜头 3", reason: "按指定时间分割，请回看片段内容" },
        ],
      },
    };

    const submitCommand = vi.fn().mockResolvedValueOnce(splitV3);
    const { rerender } = render(
      <EditReviewStage
        session={makeSession(modelJob, submitCommand)}
        job={modelJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );

    // 选中第 3 镜并打开「调整片段」-> 在播放头处分割 -> 填入 6.2 秒（对应整版 30200ms）-> 确认分割。
    await user.click(screen.getByRole("button", { name: /播放第 3 镜，素材 3/ }));
    await user.click(screen.getByRole("button", { name: /调整片段/ }));
    await user.click(screen.getByRole("button", { name: /在播放头处分割/ }));
    const secInput = screen.getByRole("spinbutton", { name: "原片秒数" });
    fireEvent.change(secInput, { target: { value: "6.2" } });
    await user.click(screen.getByRole("button", { name: "确认分割" }));
    expect(submitCommand).toHaveBeenCalledWith(modelJob, {
      action: "split",
      candidateId: "v2-0",
      atMs: 6200,
    });

    // 模拟服务端升版回传 v3（同一组件实例 rerender）。
    rerender(
      <EditReviewStage
        session={makeSession(splitV3, submitCommand)}
        job={splitV3}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );

    await waitFor(() => {
      // 选中与播放定位落在第 3 镜右半（6.2–16 秒，整版输出 00:30–00:40），未弹回素材 1 第 1 镜！
      const rightTab = screen.getByRole("button", { name: /第 2 段 · 6\.2–16 秒/ });
      expect(rightTab).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByText(/成片位置 00:30–00:40/)).toBeInTheDocument();
    });
    // 状态标明“人工已改 · 原模型仅画面精选”，绝不退回“本地初筛”或谎称新切点经过模型分析。
    expect(screen.getByText(/人工已改 · 原模型仅画面精选/)).toBeInTheDocument();
    expect(screen.getByText(/你已人工分割调整边界（原稿参考模型仅画面精选，新切点未经模型重新分析）/)).toBeInTheDocument();
    expect(screen.queryByText(/画质初筛无法判断具体动作/)).not.toBeInTheDocument();

    // 反例 1：分割失败后，不套用旧定位。
    const failSubmit = vi.fn().mockResolvedValueOnce(null);
    rerender(
      <EditReviewStage
        session={makeSession(splitV3, failSubmit)}
        job={splitV3}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /在播放头处分割/ }));
    await user.click(screen.getByRole("button", { name: "确认分割" }));
    expect(failSubmit).toHaveBeenCalledTimes(1);

    // 切换至另一 job 时恢复默认第 1 镜，不套用前 job 的定位。
    const otherJob: EditJob = { ...modelJob, id: "edit-drama-other", revision: 1 };
    rerender(
      <EditReviewStage
        session={makeSession(otherJob, failSubmit)}
        job={otherJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/成片位置 00:00–00:12/)).toBeInTheDocument();
    });

    // 反例 2：查看历史只读版不套用分割定位。
    const historicalSession: EditSession = {
      ...makeSession(splitV3, failSubmit),
      activeTarget: {
        conversationId: "conv-drama-1",
        workId: splitV3.workId,
        jobId: splitV3.id,
        decisionRevision: 2,
      },
      activeDecision: modelJob.decision!,
      viewingHistorical: true,
    };
    rerender(
      <EditReviewStage
        session={historicalSession}
        job={splitV3}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/正在查看历史方案 v2/)).toBeInTheDocument();
      expect(screen.getByText(/成片位置 00:00–00:12/)).toBeInTheDocument();
    });
  });

  it("分割后缺对白半段在核对项与联合授权卡片明确提示需手工复核；审计 ③ 局部精选与改画幅 UI 不写未用模型或一概已分割", async () => {
    const user = userEvent.setup();
    const submitCommand = vi.fn().mockResolvedValue(null);
    const base = makeDramaJob();
    const splitMissingJob: EditJob = {
      ...base,
      revision: 3,
      decision: {
        ...base.decision!,
        revision: 2,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v2" },
        semantic: false,
        semanticScope: "visual_and_dialogue",
        summary: "已人工分割镜头（原稿来自模型精选，新切点未经模型重新分析），两侧保留原选择，可分别删去或恢复。原段 44 字本地对白未附到分割后的两半，请回听核对。",
        items: [
          {
            id: "v0-0",
            slot: 0,
            startMs: 0,
            endMs: 3000,
            kind: "scene",
            label: "分割片段 · 镜头 1",
            reason: "原段含 44 字本地对白，人工分割后未附对白摘录，请回听核对新切点与台词完整度",
            quality: 75,
            audioState: "speech_unverified",
            reviewHint: "low_confidence",
            frameMs: 1500,
            locked: false,
          },
          {
            id: "v0-3000",
            slot: 0,
            startMs: 3000,
            endMs: 6000,
            kind: "scene",
            label: "分割片段 · 镜头 1",
            reason: "原段含 44 字本地对白，人工分割后未附对白摘录，请回听核对新切点与台词完整度",
            quality: 75,
            audioState: "speech_unverified",
            reviewHint: "low_confidence",
            frameMs: 4500,
            locked: false,
          },
          base.decision!.items[1]!,
        ],
        order: ["v0-0", "v0-3000", "v1-0"],
        durationMs: 12_000,
      },
    };

    const { rerender } = render(
      <EditReviewStage
        session={makeSession(splitMissingJob, submitCommand)}
        job={splitMissingJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );

    // 1) 核对项与副提示均提醒分割半段未附对白摘录、需手工复核。
    expect(screen.getByText(/对白待回听核对/)).toBeInTheDocument();
    expect(screen.getByText(/有 2 段原含对白的片段分割\/切分后未附对白摘录/)).toBeInTheDocument();

    // 2) 打开联合授权卡片选「画面+对白」，明确告知另有 2 段未附对白摘录、不会随图发送且需手工复核。
    const consent = document.querySelector("details.edit-consent") as HTMLDetailsElement;
    consent.open = true;
    await user.click(within(consent).getByRole("radio", { name: /画面缩略图 \+ 本范围对白文字/ }));
    const preview = within(consent).getByRole("region", { name: "本次将发送的对白文字预览" });
    expect(preview).toHaveTextContent(/另有 2 段.*未附对白摘录/);
    expect(preview).toHaveTextContent(/手工回听复核/);

    // 3) 若范围内全部对白段均被分割清空（仅剩 speech_unverified 无摘录），联合选项禁用且明确提示未附对白。
    const allSplitJob: EditJob = {
      ...splitMissingJob,
      revision: 4,
      decision: {
        ...splitMissingJob.decision!,
        revision: 3,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v3" },
        items: [splitMissingJob.decision!.items[0]!, splitMissingJob.decision!.items[1]!],
        order: ["v0-0", "v0-3000"],
        durationMs: 6000,
      },
    };
    rerender(
      <EditReviewStage
        session={makeSession(allSplitJob, submitCommand)}
        job={allSplitJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    const consentAllSplit = document.querySelector("details.edit-consent") as HTMLDetailsElement;
    consentAllSplit.open = true;
    expect(within(consentAllSplit).getByRole("radio", { name: /画面缩略图 \+ 本范围对白文字/ })).toBeDisabled();
    expect(consentAllSplit).toHaveTextContent(/有 2 段.*未附对白摘录.*手工复核/);

    // 4) 审计 ③：局部范围（>66 合并）UI 明确标“局部模型精选 · 画面+对白”，不写“未用模型”或“已分割”。
    const partialRangeJob: EditJob = {
      ...base,
      revision: 5,
      decision: {
        ...base.decision!,
        revision: 4,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v4" },
        semantic: false,
        semanticScope: "visual_and_dialogue",
        summary: "本次只分析第 1–66 项，范围外保留之前的选择。请核对整片顺序与时长。",
      },
    };
    const partialSession = makeSession(partialRangeJob, submitCommand);
    rerender(
      <>
        <EditSummaryList
          session={partialSession}
          works={[]}
          artifacts={[]}
          revisions={{}}
          runs={[]}
          onOpenJob={vi.fn()}
          onPlayFinished={vi.fn()}
          onOpenRun={vi.fn()}
        />
        <EditReviewStage
          session={partialSession}
          job={partialRangeJob}
          artifacts={[]}
          revisions={{}}
          runs={[]}
          openArtifact={vi.fn()}
          openRun={vi.fn()}
        />
      </>,
    );
    expect(screen.getByText("局部模型精选 · 画面+对白", { selector: ".edit-stage-tag" })).toBeInTheDocument();
    expect(screen.getByText(/本版已对选定范围执行模型画面\+对白精选/)).toBeInTheDocument();
    expect(screen.queryByText(/尚未调用大模型/)).not.toBeInTheDocument();
    expect(screen.queryByText(/人工分割调整边界/)).not.toBeInTheDocument();

    // 5) 审计 ③：改画幅/刷新透传 semanticScope 后，UI 标“局部/已改 · 含模型画面+对白精选”，不写“未用模型”也不一概写“已分割”。
    const canvasAfterPartialJob: EditJob = {
      ...partialRangeJob,
      revision: 6,
      decision: {
        ...partialRangeJob.decision!,
        revision: 5,
        plan: { artifactId: "plan-drama-1", revisionId: "plan-drama-1-v5" },
        canvas: "portrait",
        summary: "已更新，请核对本版字幕和剪点。",
      },
    };
    rerender(
      <EditReviewStage
        session={makeSession(canvasAfterPartialJob, submitCommand)}
        job={canvasAfterPartialJob}
        artifacts={[]}
        revisions={{}}
        runs={[]}
        openArtifact={vi.fn()}
        openRun={vi.fn()}
      />,
    );
    expect(screen.getByText("局部/已改 · 含模型画面+对白精选", { selector: ".edit-stage-tag" })).toBeInTheDocument();
    expect(screen.getByText(/本版包含模型画面\+对白精选结果，且经过局部范围合并或后续人工调整/)).toBeInTheDocument();
    expect(screen.queryByText(/尚未调用大模型/)).not.toBeInTheDocument();
    expect(screen.queryByText(/人工分割调整边界/)).not.toBeInTheDocument();
  });
});
