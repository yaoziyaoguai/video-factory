import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelConnectionsPanel } from "../src/client/agent/ModelConnectionsPanel.js";
import { MediaPreview, ProposalCard, RunCard } from "../src/client/agent/ProductionCards.js";
import { TaskProgress } from "../src/client/agent/TaskProgress.js";
import { WorkRunProgressStrip } from "../src/client/agent/WorkRunProgressStrip.js";
import { resolveUniqueRunningUnknownVideo, summarizeWorkStageStatus } from "../src/client/agent/work-workbench-model.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  Bootstrap,
  ModelBinding,
  ProductionSpec,
  Proposal,
  ProviderConnectionSettings,
  Run,
  Work,
} from "../src/shared/agent/generated/contracts.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const FLOW_VIDEO_BINDING: ModelBinding = {
  providerId: "flow-browser",
  modelId: "omni-flash-1.2",
  connectionId: "conn-flow-1",
  configurationRevisionId: "cfg-flow-video-1",
};

const FLOW_MUSIC_BINDING: ModelBinding = {
  providerId: "flow-browser",
  modelId: "flow-lyria",
  connectionId: "conn-flow-1",
  configurationRevisionId: "cfg-flow-music-1",
};

function flowShot(index: number): Extract<ProductionSpec["operations"][number], { kind: "video" }> {
  const credits = index * 10;
  return {
    kind: "video", model: FLOW_VIDEO_BINDING, operationId: `shot-${index}`, outputSlot: `clip-${index}`,
    inputs: [{ kind: "text", text: `海上日出第${index}镜` }],
    parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
    maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "estimate",
    externalQuote: { channel: "flow_video", quoteId: `qt-${index}`, credits, maxCredits: credits,
      unit: "flow_video_credits", outputCount: 1, inputDigest: `dig-${index}` },
  };
}

function flowProposal(count: number): Proposal {
  const operations: ProductionSpec["operations"] = [flowShot(1)];
  for (let i = 2; i <= count; i++) operations.push(flowShot(i));
  const { operationId, outputSlot } = operations.at(-1)!;
  return {
    id: "plan", conversationId: "conv", revision: 1, digest: "digest", state: "ready", priceDisclosure: "实时积分",
    expiresAt: "2099-12-03T14:30:00.000Z", acceptanceBlocker: null, acceptedRunId: null,
    spec: {
      type: "paid_production", requestSource: { requestId: "req", messageId: "msg" }, workId: "work",
      title: "海上日出", purpose: "production", scope: "视频", reviewInputs: [], inputSources: [],
      maxSpend: { currency: "CNY", amountMinor: 0 }, finalOutput: { operationId, outputSlot }, operations,
    },
  };
}

function flowRun(proposal: Proposal): Run {
  return {
    id: "run", conversationId: proposal.conversationId, workId: "work", snapshotId: "snap", revision: 1, title: proposal.spec.title,
    origin: { kind: "proposal", proposalId: proposal.id }, state: "succeeded", finance: null, issue: null,
    inputRevisions: [], segments: [], createdAt: "2026-12-03T14:00:00Z", updatedAt: "2026-12-03T14:01:00Z",
    outputRevisions: proposal.spec.operations.map((_, i) => ({ artifactId: `art-${i + 1}`, revisionId: `rev-${i + 1}` })),
    operations: proposal.spec.operations.map(({ operationId }, i) => ({
      operationId, kind: "video", state: "succeeded",
      media: { format: "media", blobId: `blob-${i + 1}`, mimeType: "video/mp4", durationMs: 15000 },
      usage: { externalUnit: "flow_video_credits", resolution: "1080p", width: 1920, height: 1080, mediaDurationMs: 15040 },
    })),
  };
}

const FLOW_BOOTSTRAP: Bootstrap = {
  ownerId: "local-owner",
  displayName: "创作者",
  models: [
    {
      binding: FLOW_VIDEO_BINDING,
      name: "Omni 1.2 Flash",
      connectionName: "Google Flow",
      kind: "video",
      features: ["云端浏览器", "15s", "原生 720p", "优先下载官方 1080p", "flow_video_credits"],
      availability: "configured",
      verificationNote: "实时网页核价",
      isDefault: true,
      costSummary: "实时页面报价（flow_video_credits）",
      externalUnit: "flow_video_credits",
    },
    {
      binding: FLOW_MUSIC_BINDING,
      name: "Flow Music (Lyria)",
      connectionName: "Google Flow",
      kind: "music",
      features: ["云端浏览器", "flow_music_credits"],
      availability: "configured",
      verificationNote: "实时网页核价",
      isDefault: true,
      costSummary: "实时页面报价（flow_music_credits）",
      externalUnit: "flow_music_credits",
      capabilitySummary: { formats: ["wav", "mp3"] },
    },
  ],
  skills: [],
};

describe("Google Flow 网页连接、双会员积分确认卡与音视频回放界面", () => {
  it("ModelConnectionsPanel 显示独立『音乐模型』标签，选择 Google Flow (云端浏览器) 时隐藏 API Key 且自动填地址", async () => {
    const emptySettings: ProviderConnectionSettings = {
      revision: 1,
      connections: [],
      modelStatuses: [],
    };
    const savedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/settings/model-connections") && (!init?.method || init.method === "GET")) {
          return Response.json(emptySettings);
        }
        if (url.endsWith("/settings/model-connections") && init?.method === "POST") {
          savedBodies.push(JSON.parse(String(init.body)));
          return Response.json({ receiptId: "rcp-1", revision: 2, replayed: false });
        }
        return Response.json({});
      }),
    );

    render(<ModelConnectionsPanel onCatalogRefresh={async () => {}} bootstrap={FLOW_BOOTSTRAP} />);

    // 存在独立的『音乐模型』标签
    const musicTab = await screen.findByRole("tab", { name: "音乐模型" });
    expect(musicTab).toBeVisible();

    // 打开添加连接并切换为 Google Flow (云端浏览器)
    await userEvent.click(screen.getByRole("button", { name: "添加连接" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("连接名称"), "北京 Flow 浏览器");
    await userEvent.selectOptions(within(dialog).getByLabelText("接口协议"), "flow-browser");

    // 严禁出现 API Key 输入框，且接口地址自动填入 https://flow.google.com
    expect(within(dialog).queryByLabelText("API Key")).toBeNull();
    expect((within(dialog).getByLabelText("接口地址") as HTMLInputElement).value).toBe("https://flow.google.com");
    expect(dialog.textContent).toContain("无需也不接受 API Key");

    await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(savedBodies).toHaveLength(1);
    const saved = savedBodies[0] as { connection: { protocol: string; apiKey: string | null } };
    expect(saved.connection.protocol).toBe("flow-browser");
    expect(saved.connection.apiKey).toBeNull();
  });

  it("ProposalCard 严格分列显示 flow_video_credits 与 flow_music_credits，并准确展示官方多份总价", () => {
    const spec: ProductionSpec = {
      type: "paid_production",
      requestSource: { requestId: "req-flow-1", messageId: "msg-flow-1" },
      workId: "work-flow-1",
      title: "Flow 音画同出提案",
      purpose: "production",
      scope: "Flow 视频（页面固定 2 条总价）+ Flow Music（1 首 WAV）",
      reviewInputs: [],
      inputSources: [],
      defaultsAtPrepare: {
        video: FLOW_VIDEO_BINDING,
        music: FLOW_MUSIC_BINDING,
      },
      modelLabels: [
        {
          configurationRevisionId: FLOW_VIDEO_BINDING.configurationRevisionId,
          connectionName: "Google Flow",
          modelName: "Omni 1.2 Flash",
          externalUnit: "flow_video_credits",
        },
        {
          configurationRevisionId: FLOW_MUSIC_BINDING.configurationRevisionId,
          connectionName: "Google Flow",
          modelName: "Flow Music (Lyria)",
          externalUnit: "flow_music_credits",
        },
      ],
      selectionSources: [
        { operationId: "op-v1", source: "default" },
        { operationId: "op-m1", source: "default" },
      ],
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [
        {
          operationId: "op-v1",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "山谷日出航拍" }],
          maxCreateAttempts: 1,
          model: FLOW_VIDEO_BINDING,
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2 },
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "estimate",
          externalQuote: {
            channel: "flow_video",
            quoteId: "qt-v1",
            credits: 40,
            maxCredits: 40,
            unit: "flow_video_credits",
            outputCount: 2,
            inputDigest: "dig-v1",
          },
        },
        {
          operationId: "op-m1",
          kind: "music",
          outputSlot: "audio",
          inputs: [{ kind: "text", text: "温暖钢琴纯音乐" }],
          maxCreateAttempts: 1,
          model: FLOW_MUSIC_BINDING,
          parameters: { format: "wav", instrumental: true, durationSeconds: 30, outputCount: 1 },
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "estimate",
          externalQuote: {
            channel: "flow_music",
            quoteId: "qt-m1",
            credits: 10,
            maxCredits: 10,
            unit: "flow_music_credits",
            outputCount: 1,
            inputDigest: "dig-m1",
          },
        },
      ],
      finalOutput: { operationId: "op-v1", outputSlot: "video" },
    };

    const proposal: Proposal = {
      id: "prp-flow-1",
      conversationId: "conv-1",
      revision: 1,
      digest: "digest-flow-1",
      state: "ready",
      spec,
      priceDisclosure: "Flow 视频实时会员总报价 40 flow_video_credits；Flow Music 实时会员总报价 10 flow_music_credits。",
      expiresAt: "2099-12-03T14:30:00.000Z",
      acceptanceBlocker: null,
      acceptedRunId: null,
    };

    const { container } = render(
      <ProposalCard
        proposal={proposal}
        poolModels={FLOW_BOOTSTRAP.models}
        onAccept={() => {}}
      />,
    );

    const videoNote = container.querySelector(".agent-flow-video-quote-note");
    const musicNote = container.querySelector(".agent-flow-music-quote-note");
    expect(container.textContent).toContain("Omni 1.2 Flash");
    expect(container.textContent).toContain("omni-flash-1.2");
    expect(container.querySelector(".agent-proposal-operations")).toHaveTextContent("15 秒 · 16:9 · 原生720p，优先下载官方1080p");
    expect(videoNote?.textContent).toContain("40 Flow 视频积分");
    expect(videoNote?.textContent).toContain("页面产出 2 条");
    expect(videoNote).toHaveTextContent("提交一次，页面产出 2 条，取 1 条入库");
    expect(videoNote?.textContent).not.toContain("Flow Music 积分");
    expect(container).not.toHaveTextContent(/生成 1 条原片|看完原片后/);
    expect(musicNote?.textContent).toContain("10 Flow Music 积分");
    expect(musicNote?.textContent).toContain("页面产出 1 首");
    expect(musicNote).not.toHaveTextContent("取 1");
    expect(musicNote?.textContent).not.toContain("Flow 视频积分");
    const unpriced = structuredClone(proposal);
    const song = unpriced.spec.operations.find(op => op.kind === "music");
    if (song?.kind !== "music" || !song.externalQuote) throw new Error("Missing song");
    Object.assign(song.externalQuote, { credits: null, maxCredits: null, observedBalance: 30650, expiresAt: unpriced.expiresAt });
    const member = render(<ProposalCard proposal={unpriced} poolModels={FLOW_BOOTSTRAP.models} onAccept={() => {}} />);
    const note = member.container.querySelector(".agent-flow-music-quote-note");
    expect(note).toHaveTextContent("本次扣点未知");
    expect(note).toHaveTextContent("仅提交一次，完成后核对余额差");
    expect(note).toHaveTextContent("账户余额 30650");
    expect(note).not.toHaveTextContent("总价");
    expect(member.container.textContent).not.toContain("null");
    expect(member.container.textContent).toContain("目标 30 秒（可能返回完整曲目）");
    expect(screen.getByRole("button", { name: "接受音乐扣点未知并开始制作" })).toBeEnabled();
    member.unmount();
    // 纯 Flow 提案不再在首行显示误导性的 ¥0.00 人民币报价头条
    expect(container.textContent).not.toContain("估算 ¥0.00");
    const run: Run = {
      id: "run-renewed", conversationId: proposal.conversationId, workId: spec.workId!, snapshotId: "snap-renewed",
      origin: { kind: "proposal", proposalId: proposal.id }, title: spec.title, revision: 1, state: "running",
      inputRevisions: [], outputRevisions: [], segments: [], finance: null, issue: null,
      createdAt: "2026-12-03T14:00:00.000Z", updatedAt: "2026-12-03T14:05:00.000Z",
      operations: [{
        operationId: "op-v1", kind: "video", state: "succeeded", media: null,
        usage: { externalUnit: "flow_video_credits", resolution: "1080p", width: 1920, height: 1080, mediaDurationMs: 15000,
          flow: { channel: "flow_video", quoteId: "qt-renewed", creditsQuoted: 39, outputCount: 2 } },
      }],
    };
    const renewed = render(<RunCard run={run} proposals={[proposal]} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    expect(renewed.container).toHaveTextContent("重核总报价 39 Flow 视频积分");
    expect(renewed.container).not.toHaveTextContent("确认总报价 39");
    expect(renewed.container.querySelector(".agent-run-operations")).toHaveTextContent("实际输出 1080p");
  });

  it.each([[1, 10], [2, 30], [3, 60], [8, 360]])("纯 Flow 一次确认生成 %i 条原片，按逐镜实时报价求和，已受理提案保留范围", async (count, total) => {
    const proposal = flowProposal(count);
    const onAccept = vi.fn();
    const onOpenRun = vi.fn();
    const card = render(<ProposalCard proposal={proposal} onAccept={onAccept} />);
    const summary = `生成 ${count} 条原片 · 每条 15 秒`;
    expect(screen.getByText(summary)).toBeVisible();
    expect(screen.getByText("看完原片后，告诉我怎么剪或合并")).toBeVisible();
    expect(card.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent(
      `Flow 视频实时总价：${total} Flow 视频积分`,
    );
    if (count > 1) expect(card.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent(`确认一次，分 ${count} 镜各生成一次`);
    const shots = card.container.querySelectorAll(".agent-proposal-operations > li");
    expect(shots).toHaveLength(count);
    shots.forEach((shot, index) => {
      expect(shot.querySelector("strong")).toHaveTextContent(`原片 ${index + 1}`);
      expect(shot).toHaveTextContent(`本次实时总价 ${(index + 1) * 10} Flow 视频积分 · 最多 1 次`);
      expect(shot).toHaveTextContent(`海上日出第${index + 1}镜`);
    });
    expect(card.container).not.toHaveTextContent(/自动剪辑|成片|合成|截取|剪成|1280×720|取 1 份入库/);
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "确认制作" }));
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith(proposal);
    card.rerender(<ProposalCard proposal={{ ...proposal, state: "accepted", acceptedRunId: "run" }} onOpenRun={onOpenRun} />);
    expect(screen.getByText(summary)).toBeVisible();
    expect(screen.getByRole("button", { name: "已受理" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "查看制作记录" }));
    expect(onOpenRun).toHaveBeenCalledWith("run");
  });

  it("逐镜按媒体匹配本次修订，刷新后仍能查看原片，不误称成片或预读视频", async () => {
    const proposal = flowProposal(2);
    const run = flowRun(proposal);
    const onOpen = vi.fn();
    const revisions: Record<string, ArtifactRevision> = {};
    for (const [index, ref] of run.outputRevisions.entries()) {
      revisions[`${ref.artifactId}:${ref.revisionId}`] = {
        ...ref, revisionNumber: 1, baseRevisionId: null, requestId: null, runId: run.id, digest: "digest",
        content: run.operations[index]!.media!, createdAt: run.updatedAt,
      };
    }
    run.outputRevisions.reverse();
    run.operations[1]!.media = { format: "media", blobId: "blob-2", mimeType: "video/mp4", durationMs: 15040 };
    run.operations[1]!.usage = { externalUnit: "flow_video_credits", width: 720, height: 1280, resolution: "720p", mediaDurationMs: 15000 };
    const card = render(<RunCard run={run} proposals={[proposal]} revisions={revisions} onCancel={vi.fn()} onOpen={onOpen} simulated={false} />);
    expect(screen.getByText("生成 2 条原片 · 每条 15 秒")).toBeVisible();
    expect(screen.getByText("看完原片后，告诉我怎么剪或合并")).toBeVisible();
    expect(card.container).not.toHaveTextContent(/成片|合成|进行中|后台制作中|等待中/);
    expect(screen.queryByRole("button", { name: "停止制作" })).toBeNull();
    const steps = card.container.querySelectorAll(".agent-run-operations li");
    // 优先采用真实产物 media.durationMs（例如静音后 15.000s 而非旧 usage.mediaDurationMs 15.04s）；普通 1080p 未带 downloadOption 时绝不误标原生或重塑。
    expect(steps[0]).toHaveTextContent("原片 1 · 实际 15 秒 · 1080p（1920×1080）");
    expect(steps[0]).not.toHaveTextContent(/原生|官方重塑/);
    expect(steps[1]).toHaveTextContent("原片 2 · 实际 15.04 秒 · 720p（720×1280）");
    expect(card.container.querySelector("video")).toBeNull();
    expect(screen.getAllByRole("button", { name: /查看原片/ }).map(button => button.textContent)).toEqual(["查看原片 1", "查看原片 2"]);
    await userEvent.click(screen.getByRole("button", { name: "查看原片 1" }));
    await userEvent.click(screen.getByRole("button", { name: "查看原片 2" }));
    expect(onOpen.mock.calls).toEqual([["art-1", "rev-1"], ["art-2", "rev-2"]]);
    card.unmount();
    const restored = structuredClone(run);
    restored.outputRevisions = [restored.outputRevisions[0]!];
    render(<RunCard run={restored} revisions={revisions} onCancel={vi.fn()} onOpen={onOpen} simulated={false} />);
    expect(screen.queryByRole("button", { name: "查看原片 1" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "查看原片 2" }));
    expect(onOpen).toHaveBeenLastCalledWith("art-2", "rev-2");
  });

  it("两镜的媒体内容相同时，先读到第二份修订也不对调原片按钮", async () => {
    const proposal = flowProposal(2);
    const run = flowRun(proposal);
    const onOpen = vi.fn();
    run.operations[1]!.media = run.operations[0]!.media;
    const revisions = {
      "art-2:rev-2": {
        ...run.outputRevisions[1]!, revisionNumber: 1, baseRevisionId: null, requestId: null, runId: run.id,
        digest: "digest", content: run.operations[1]!.media!, createdAt: run.updatedAt,
      },
    };
    render(<RunCard run={run} proposals={[proposal]} revisions={revisions} onCancel={vi.fn()} onOpen={onOpen} simulated={false} />);
    await userEvent.click(screen.getByRole("button", { name: "查看原片 1" }));
    await userEvent.click(screen.getByRole("button", { name: "查看原片 2" }));
    expect(onOpen.mock.calls).toEqual([["art-1", "rev-1"], ["art-2", "rev-2"]]);
  });

  it("Flow 部分成功后只打开已发布的原片，刷新不依赖当前版本、提案或修订缓存", async () => {
    const proposal = flowProposal(3);
    const run = flowRun(proposal);
    run.state = "running";
    run.outputRevisions = run.outputRevisions.slice(0, 1);
    run.operations[1] = { operationId: "shot-2", kind: "video", state: "running", media: null };
    run.operations[2] = { operationId: "shot-3", kind: "video", state: "pending", media: null };
    const onOpen = vi.fn();
    const onCancel = vi.fn();
    const card = render(<RunCard run={run} proposals={[proposal]} onOpen={onOpen} onCancel={onCancel} simulated={false} />);
    expect(card.container).toHaveTextContent("3 个制作步骤 · 已完成 1（33%）");
    expect(card.container.querySelector('.agent-run-operations [data-state="running"]')).toHaveTextContent("原片 2进行中");
    expect(card.container.querySelector('.agent-run-operations [data-state="pending"]')).toHaveTextContent("原片 3等待中");
    expect(screen.getByRole("button", { name: "停止制作" })).toBeEnabled();
    expect(screen.getAllByRole("button", { name: /查看原片/ })).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "查看原片 1" }));
    expect(onOpen).toHaveBeenCalledWith("art-1", "rev-1");
    card.unmount();

    const saved = structuredClone(run);
    saved.state = "failed";
    saved.operations[1]!.state = "failed";
    saved.operations[2]!.state = "cancelled";
    saved.operations[0]!.usage!.flow = { channel: "flow_video", quoteId: "runtime", creditsQuoted: 9, outputCount: 1 };
    saved.issue = { code: "PROVIDER_FAILED", message: "第二镜未提交" };
    const artifacts = [{ id: "art-1", kind: "video" as const, title: "新一版", revisionId: "new-rev", revisionNumber: 3,
      workId: saved.workId, updatedAt: saved.updatedAt }];
    const restored = render(<RunCard run={saved} artifacts={artifacts} onOpen={onOpen} onCancel={onCancel} simulated={false} />);
    expect(restored.container).toHaveTextContent("原提案暂不可读");
    expect(restored.container).toHaveTextContent("执行时报价 9 Flow 视频积分 · 实扣未知");
    expect(restored.container).not.toHaveTextContent(/确认总报价|重核总报价/);
    expect(restored.container).toHaveTextContent("第二镜未提交");
    expect(restored.container.querySelector('.agent-run-operations [data-state="failed"]')).toHaveTextContent("原片 2未完成");
    expect(restored.container.querySelector('.agent-run-operations [data-state="cancelled"]')).toHaveTextContent("原片 3已停止");
    expect(restored.container).not.toHaveTextContent(/成片|合成|后台制作中|进行中|停止制作|查看原片 [23]/);
    await userEvent.click(screen.getByRole("button", { name: "查看原片 1" }));
    expect(onOpen.mock.calls).toEqual([["art-1", "rev-1"], ["art-1", "rev-1"]]);
    expect(onCancel).not.toHaveBeenCalled();
    expect(restored.container.querySelector("video")).toBeNull();
  });

  it("原片实测只读各镜的用量和已保存时长，缺少依据时不推断分辨率或补发媒体请求", () => {
    const proposal = flowProposal(1);
    const run = flowRun(proposal);
    const op = run.operations[0]!;
    run.outputRevisions = [];
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const runCard = (simulated = false) =>
      <RunCard run={run} proposals={[proposal]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={simulated} />;
    delete op.usage;
    op.media!.durationMs = 15040;
    const card = render(runCard());
    expect(screen.getByText("看完原片后，告诉我怎么剪或合并")).toBeVisible();
    expect(card.container).toHaveTextContent("1 条原片暂不可查看");
    expect(screen.queryByRole("button", { name: /查看原片/ })).toBeNull();
    const steps = card.container.querySelector(".agent-run-operations");
    expect(steps).toHaveTextContent("原片 1 · 实际 15.04 秒");
    expect(steps).not.toHaveTextContent(/720p|1080p|×/);
    expect(card.container.querySelector("video")).toBeNull();
    op.usage = { width: 1280, height: 720 };
    card.rerender(runCard());
    expect(steps).toHaveTextContent("原片 1 · 实际 15.04 秒 · 1280×720");
    op.media!.durationMs = null;
    delete op.usage;
    card.rerender(runCard());
    expect(steps).not.toHaveTextContent(/实际|720p|1080p|×/);
    expect(card.container.querySelector("video")).toBeNull();
    op.usage = { externalUnit: "flow_video_credits", resolution: "1080p", width: 1080, height: 1920, mediaDurationMs: 15000 };
    card.rerender(runCard(true));
    expect(steps).toHaveTextContent("原片 1 · 模拟 15 秒 · 1080p（1080×1920）");
    expect(card.container.querySelector("video")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("多镜按最早过期报价阻止确认，重核原绑定，不把运行时降价计入已确认授权", async () => {
    const proposal = flowProposal(2);
    const [first, last] = proposal.spec.operations;
    if (first.kind !== "video" || !first.externalQuote || last?.kind !== "video" || !last.externalQuote) throw new Error("Missing quotes");
    first.externalQuote.observedBalance = 50;
    last.externalQuote.observedBalance = 29;
    last.externalQuote.expiresAt = "2020-01-01T00:00:00.000Z";
    const onAccept = vi.fn();
    const onRebind = vi.fn(async () => proposal);
    const card = render(<ProposalCard proposal={proposal} onAccept={onAccept} onRebind={onRebind} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Flow 视频积分余额不足（需 30，当前余额 29）");
    expect(screen.getByRole("button", { name: "确认制作" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "刷新实时报价" }));
    expect(onAccept).not.toHaveBeenCalled();
    expect(onRebind).toHaveBeenCalledExactlyOnceWith(proposal, [
      { operationId: "shot-1", model: FLOW_VIDEO_BINDING }, { operationId: "shot-2", model: FLOW_VIDEO_BINDING },
    ]);
    const run = flowRun(proposal);
    run.operations[0]!.usage!.flow = { channel: "flow_video", quoteId: "qt-1", creditsQuoted: 10, outputCount: 1 };
    run.operations[1]!.usage!.flow = { channel: "flow_video", quoteId: "renewed", creditsQuoted: 0, outputCount: 1 };
    card.rerender(<RunCard run={run} proposals={[proposal]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />);
    expect(card.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent("30 Flow 视频积分");
    expect(card.container).toHaveTextContent("确认总报价 10 Flow 视频积分 · 实扣未知");
    expect(card.container).toHaveTextContent("重核总报价 0 Flow 视频积分 · 实扣未知");
    expect(card.container).not.toHaveTextContent("确认总报价 0");
  });

  it.each(["flow-browser", "ark"])("%s 的既有视频保留原记录和播放入口", async providerId => {
    const proposal = flowProposal(1);
    const video = proposal.spec.operations[0];
    if (video.kind !== "video") throw new Error("Missing video");
    if (providerId === "flow-browser") {
      video.parameters.durationSeconds = 8;
    } else {
      video.model = { providerId, modelId: "seedance", connectionId: "ark", configurationRevisionId: "ark-1" };
      delete video.externalQuote;
    }
    const card = render(<ProposalCard proposal={proposal} onAccept={vi.fn()} />);
    expect(card.container).toHaveTextContent("最终产出：视频");
    expect(card.container).toHaveTextContent(`${video.parameters.durationSeconds} 秒 · 16:9`);
    expect(card.container).not.toHaveTextContent(/条原片|看完原片后/);
    const run = flowRun(proposal);
    const op = run.operations[0]!;
    op.media!.durationMs = video.parameters.durationSeconds * 1000;
    if (providerId === "flow-browser") op.usage = { externalUnit: "flow_video_credits", mediaDurationMs: 8000, resolution: "720p" };
    else delete op.usage;
    const onOpen = vi.fn();
    for (const proposals of [[proposal], []]) {
      card.rerender(<RunCard run={run} proposals={proposals} onCancel={vi.fn()} onOpen={onOpen} simulated={false}
        artifacts={[{ id: "art-1", kind: "video", title: "原记录", revisionId: "newer", revisionNumber: 2,
          workId: run.workId, updatedAt: run.updatedAt }]} />);
      expect(card.container).not.toHaveTextContent(/原片|自动剪辑/);
      await userEvent.click(screen.getByRole("button", { name: "播放成片" }));
      expect(onOpen).toHaveBeenLastCalledWith("art-1", "rev-1");
    }
  });

  it("已冻结的手工混剪保留画布、片段顺序、分镜报价与成片入口", () => {
    const proposal = flowProposal(2);
    const run = flowRun(proposal);
    const first = proposal.spec.operations[0], last = proposal.spec.operations[1]!;
    const finalOutput = { operationId: "video", outputSlot: "final" };
    proposal.spec.finalOutput = finalOutput;
    proposal.spec.operations.push({
      ...finalOutput, kind: "render", model: null, maxCreateAttempts: 1, priceKind: "bounded",
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      inputs: [
        { kind: "operation_output", producerOperationId: first.operationId, outputSlot: first.outputSlot },
        { kind: "operation_output", producerOperationId: last.operationId, outputSlot: last.outputSlot },
      ],
      parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, fps: 24,
        segmentIds: ["manual", last.operationId], segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 15000, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5000, originalGain: 1 },
        ] },
    });
    const card = render(<ProposalCard proposal={proposal} onAccept={vi.fn()} />);
    expect(screen.getByText("费用说明").closest("details")).not.toHaveTextContent("取 1 份入库");
    expect(card.container).toHaveTextContent("镜头顺序：视频 0.0s 起 15.0s（本次视频 1产出） → 视频 0.0s 起 5.0s（本次视频 2产出）");
    expect(card.container).toHaveTextContent("1280×720 · 24 fps · MP4 · 画面与声音混合成片");
    expect(card.container).not.toHaveTextContent("原片均为");
    expect(card.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent("2 项各生成一次，页面共产出 2 条");
    expect(card.container).not.toHaveTextContent("取 1");
    expect(card.container).not.toHaveTextContent("取回 2 条原片");
    const mixed = structuredClone(proposal);
    const video = mixed.spec.operations[0];
    if (video.kind !== "video" || !video.externalQuote) throw new Error("Missing video quote");
    video.parameters.outputCount = video.externalQuote.outputCount = 2;
    card.rerender(<ProposalCard proposal={mixed} onAccept={vi.fn()} />);
    expect(card.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent("2 项各生成一次，页面共产出 3 条，产出多条的操作各取 1 条入库");
    run.operations.push({ operationId: "video", kind: "render", state: "succeeded",
      media: { format: "media", blobId: "final-blob", mimeType: "video/mp4", durationMs: 20040 } });
    run.outputRevisions.push({ artifactId: "art-final", revisionId: "rev-final" });
    card.rerender(<RunCard run={run} proposals={[proposal]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false}
      artifacts={[{ id: "art-final", kind: "video", title: "成片", revisionId: "rev-final", revisionNumber: 1,
        workId: run.workId, updatedAt: run.updatedAt }]} />);
    expect(card.container).not.toHaveTextContent("实际成片");
    expect(card.container).not.toHaveTextContent(/查看原片|看完原片后/);
    expect(screen.getByRole("button", { name: "查看成片视频" })).toBeVisible();
    expect(card.container.querySelector("video")).toBeNull();
  });

  it("P0-1 / P1-3: Flow 实时报价过期时禁用确认并提供『刷新实时报价』，同时展示余额与余额不足红字警告", async () => {
    const onAccept = vi.fn();
    const onRebind = vi.fn(async (proposal: Proposal, _changes: unknown) => ({
      ...proposal,
      revision: proposal.revision + 1,
      digest: "digest-flow-refreshed",
    }));

    const expiredMusicProposal: Proposal = {
      id: "prp-flow-expired",
      conversationId: "conv-1",
      revision: 1,
      digest: "digest-flow-expired",
      state: "ready",
      priceDisclosure: "Flow Music 实时总报价 50 Flow Music 积分。",
      expiresAt: "2099-12-03T14:30:00.000Z",
      acceptanceBlocker: null,
      acceptedRunId: null,
      spec: {
        type: "paid_production",
        requestSource: { requestId: "req-flow-2", messageId: "msg-flow-2" },
        workId: "work-flow-2",
        title: "纯 Flow Music 过期核价提案",
        purpose: "production",
        scope: "纯 Flow Music 提案",
        reviewInputs: [],
        inputSources: [],
        defaultsAtPrepare: { music: FLOW_MUSIC_BINDING },
        modelLabels: [
          {
            configurationRevisionId: FLOW_MUSIC_BINDING.configurationRevisionId,
            connectionName: "Google Flow",
            modelName: "Flow Music (Lyria)",
            externalUnit: "flow_music_credits",
          },
        ],
        selectionSources: [{ operationId: "op-m-exp", source: "default" }],
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [
          {
            operationId: "op-m-exp",
            kind: "music",
            outputSlot: "audio",
            inputs: [{ kind: "text", text: "清晨木吉他纯音乐" }],
            maxCreateAttempts: 1,
            model: FLOW_MUSIC_BINDING,
            parameters: { format: "wav", instrumental: true, durationSeconds: 30, outputCount: 1 },
            quotePerAttempt: { currency: "CNY", amountMinor: 0 },
            priceKind: "estimate",
            externalQuote: {
              channel: "flow_music",
              quoteId: "qt-m-exp",
              credits: 50,
              maxCredits: 50,
              unit: "flow_music_credits",
              outputCount: 1,
              observedBalance: 20,
              expiresAt: "2020-01-01T00:00:00.000Z",
              inputDigest: "dig-m-exp",
            },
          },
        ],
        finalOutput: { operationId: "op-m-exp", outputSlot: "audio" },
      },
    };

    const { container } = render(
      <ProposalCard
        proposal={expiredMusicProposal}
        poolModels={FLOW_BOOTSTRAP.models}
        onAccept={onAccept}
        onRebind={onRebind}
      />,
    );

    expect(container.textContent).toContain("报价已过期");
    expect(container.textContent).toContain("账户余额 20 积分");
    expect(screen.getByRole("alert")).toHaveTextContent("Flow Music 积分余额不足（需 50，当前余额 20）");
    expect(screen.getByRole("button", { name: "使用默认模型并开始制作" })).toBeDisabled();

    const refreshBtn = screen.getByRole("button", { name: "刷新实时报价" });
    expect(refreshBtn).toBeEnabled();
    await userEvent.click(refreshBtn);
    expect(onRebind).toHaveBeenCalledTimes(1);
    expect(onRebind.mock.calls[0]![1]).toEqual([{ operationId: "op-m-exp", model: FLOW_MUSIC_BINDING }]);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("P1-3: flow-browser 操作缺少 externalQuote 时不静默回落为 ¥0.00", () => {
    const missingQuoteProposal: Proposal = {
      id: "prp-flow-missing",
      conversationId: "conv-1",
      revision: 1,
      digest: "digest-flow-missing",
      state: "ready",
      priceDisclosure: "等待实时核价。",
      expiresAt: "2099-12-03T14:30:00.000Z",
      acceptanceBlocker: null,
      acceptedRunId: null,
      spec: {
        type: "paid_production",
        requestSource: { requestId: "req-flow-3", messageId: "msg-flow-3" },
        workId: "work-flow-3",
        title: "缺失报价的 Flow 视频",
        purpose: "production",
        scope: "缺少 externalQuote",
        reviewInputs: [],
        inputSources: [],
        defaultsAtPrepare: { video: FLOW_VIDEO_BINDING },
        selectionSources: [{ operationId: "op-v-miss", source: "default" }],
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [
          {
            operationId: "op-v-miss",
            kind: "video",
            outputSlot: "video",
            inputs: [{ kind: "text", text: "海边落日" }],
            maxCreateAttempts: 2,
            model: FLOW_VIDEO_BINDING,
            parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            quotePerAttempt: { currency: "CNY", amountMinor: 0 },
            priceKind: "estimate",
          },
        ],
        finalOutput: { operationId: "op-v-miss", outputSlot: "video" },
      },
    };

    const { container } = render(
      <ProposalCard proposal={missingQuoteProposal} poolModels={FLOW_BOOTSTRAP.models} onAccept={() => {}} />,
    );
    const modelRow = container.querySelector(".agent-proposal-model-cost");
    expect(modelRow?.textContent).toContain("实时积分报价缺失");
    expect(modelRow?.textContent).not.toContain("¥0.00");
    expect(container.textContent).toContain("最多 2 次");
  });

  it("RunCard 分列展示 Flow 双渠道积分证据，MediaPreview 可播放视频并将无来源署名的独立音乐 WAV 标为音频预览", () => {
    const run: Run = {
      id: "run-flow-1",
      conversationId: "conv-1",
      workId: "work-flow-1",
      snapshotId: "snap-flow-1",
      revision: 1,
      origin: { kind: "proposal", proposalId: "prp-flow-1" },
      title: "Flow 音画执行",
      state: "succeeded",
      operations: [
        {
          operationId: "op-v1",
          kind: "video",
          state: "succeeded",
          media: null,
          usage: {
            externalUnit: "flow_video_credits",
            estimatedExternalAmount: 20,
            observedBalanceDelta: -20,
            mediaDurationMs: 8000,
            resolution: "720p",
            width: 1280,
            height: 720,
            flow: { channel: "flow_video", quoteId: "qt-v1", creditsQuoted: 20, creditsSpent: 20, outputCount: 1 },
          },
        },
        {
          operationId: "op-m1",
          kind: "music",
          state: "succeeded",
          media: null,
          usage: {
            externalUnit: "flow_music_credits",
            estimatedExternalAmount: 10,
            observedBalanceDelta: -7,
            mediaDurationMs: 30000,
            flow: { channel: "flow_music", quoteId: "qt-m1", creditsQuoted: 10, creditsSpent: 7, outputCount: 1 },
          },
        },
      ],
      inputRevisions: [],
      outputRevisions: [],
      segments: [],
      finance: { state: "settled", currency: "CNY", reservedMinor: 0, settledMinor: 0, pendingUnknownMinor: 0, priceKind: "estimate" },
      issue: null,
      createdAt: "2026-12-03T14:00:00.000Z",
      updatedAt: "2026-12-03T14:05:00.000Z",
    };

    const { container } = render(
      <>
        <RunCard run={run} onCancel={() => {}} onOpen={() => {}} simulated={false} />
        <MediaPreview
          simulated={false}
          content={{ format: "media", blobId: "blob-v1", mimeType: "video/mp4", durationMs: 8000 }}
        />
        <MediaPreview
          simulated={false}
          content={{ format: "media", blobId: "blob-m1", mimeType: "audio/wav", durationMs: 30000 }}
        />
      </>,
    );

    expect(container.textContent).toContain("Flow 会员积分执行证据");
    expect(container.querySelector(".agent-run-operations")).toHaveTextContent("实际输出 720p");
    expect(container.textContent).toContain("1280×720");
    expect(container.textContent).not.toContain("1080p");
    expect(container.textContent).toContain("确认总报价 20 Flow 视频积分 · 实扣未知 · 观测余额差 -20 Flow 视频积分");
    expect(container.textContent).toContain("确认总报价 10 Flow Music 积分 · 实扣未知 · 观测余额差 -7 Flow Music 积分");
    expect(container.textContent).not.toMatch(/实扣 \d/);

    delete run.operations[1]!.usage!.flow!.creditsSpent;
    delete run.operations[1]!.usage!.observedBalanceDelta;
    const unknown = render(<RunCard run={run} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    expect(unknown.container.textContent).toContain("确认总报价 10 Flow Music 积分 · 实扣未知 · 余额差未采集");
    const music = run.operations[1]!.usage!;
    Object.assign(run.operations[0]!.usage!, { resolution: "1080p", width: 1080, height: 1920, mediaDurationMs: 15000 });
    music.flow!.creditsQuoted = null;
    delete music.estimatedExternalAmount;
    music.mediaDurationMs = 169557;
    music.observedBalanceDelta = 0;
    const fullSong = render(<RunCard run={run} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    expect(fullSong.container.textContent).toContain("实际时长 169.6 秒");
    expect(fullSong.container.querySelector(".agent-run-operations")).toHaveTextContent("实际输出 1080p");
    expect(fullSong.container.textContent).toContain("1080×1920");
    expect(fullSong.container.textContent).toContain("确认时未标价 · 实扣未知 · 观测余额差 0 Flow Music 积分");

    const videoEl = screen.getByLabelText("视频预览") as HTMLVideoElement;
    expect(videoEl.tagName).toBe("VIDEO");
    expect(videoEl.controls).toBe(true);
    expect(videoEl.getAttribute("src")).toContain("blob-v1");

    const audioEl = screen.getByLabelText("音频预览") as HTMLAudioElement;
    expect(audioEl.tagName).toBe("AUDIO");
    expect(audioEl.controls).toBe(true);
    expect(audioEl.getAttribute("src")).toBe("/api/agent/v1/blobs/blob-m1/content");
  });

  it("RunCard 制作详情短行按 usage.flow.downloadOption 区分官方重塑与 720p 原片，实测宽高为准，余额含 0 有效且不推断单次金额", () => {
    const proposal = flowProposal(5);
    const run = flowRun(proposal);
    run.operations[0]!.usage = {
      externalUnit: "flow_video_credits", width: 1280, height: 720, resolution: "720p", mediaDurationMs: 15000,
      flow: { channel: "flow_video", quoteId: "qt-1", creditsQuoted: 10, outputCount: 1, downloadOption: "720p_original", observedBalanceBefore: 100, downloadBalanceBefore: 90, observedBalanceAfter: 90 },
    };
    run.operations[1]!.usage = {
      externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 15000,
      flow: { channel: "flow_video", quoteId: "qt-2", creditsQuoted: 20, outputCount: 1, downloadOption: "1080p_zero_credits", downloadBalanceBefore: 0, observedBalanceAfter: 0 },
    };
    run.operations[2]!.usage = {
      externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 15000,
      flow: { channel: "flow_video", quoteId: "qt-3", creditsQuoted: 30, outputCount: 1, downloadOption: "1080p_free" },
    };
    // 实测宽高为准：即便下载选项或 resolution 标为 1080p，实测 1280×720 时仍以 1280×720 为准
    run.operations[3]!.usage = {
      externalUnit: "flow_video_credits", width: 1280, height: 720, resolution: "1080p", mediaDurationMs: 15000,
      flow: { channel: "flow_video", quoteId: "qt-4", creditsQuoted: 40, outputCount: 1, downloadOption: "1080p_included" },
    };
    // 普通 1080p（无 downloadOption）：绝不误标“原生”或“官方重塑”，且无余额字段时不展示观测余额行
    run.operations[4]!.usage = {
      externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 15000,
      flow: { channel: "flow_video", quoteId: "qt-5", creditsQuoted: 50, outputCount: 1 },
    };

    const { container } = render(<RunCard run={run} proposals={[proposal]} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    const steps = container.querySelectorAll(".agent-run-operations li");
    expect(steps[0]).toHaveTextContent("原片 1 · 实际 15 秒 · 720p（1280×720） · 720p 原片");
    expect(steps[1]).toHaveTextContent("原片 2 · 实际 15 秒 · 1080p（1920×1080） · 官方重塑 1080p（0 积分）");
    expect(steps[2]).toHaveTextContent("原片 3 · 实际 15 秒 · 1080p（1920×1080） · 官方重塑 1080p（免费）");
    expect(steps[3]).toHaveTextContent("原片 4 · 实际 15 秒 · 1280×720 · 下载项：官方重塑 1080p（会员已含）");
    expect(steps[3]).not.toHaveTextContent("1080p（1280×720）");
    expect(steps[4]).toHaveTextContent("原片 5 · 实际 15 秒 · 1080p（1920×1080）");
    expect(steps[4]).not.toHaveTextContent(/原生|官方重塑|720p 原片/);

    // 余额只在有值时展示，0 有效，绝不推断单次金额
    expect(container.textContent).toContain("观测余额（不推算单次扣费）：生成前 100 · 下载前 90 · 结束后 90 Flow 视频积分");
    expect(container.textContent).toContain("观测余额（不推算单次扣费）：下载前 0 · 结束后 0 Flow 视频积分");
    expect(container.textContent).not.toMatch(/单次扣费 \d|本次实扣 \d|下载花费/);
  });

  it("ProposalCard 与 RunCard 分开披露 Flow 生成报价与高清预算（按每镜与总计），不暴露内部字段名，区分老冻结单、1080p_credits 与混合未标价音乐", () => {
    const poolModels: Bootstrap["models"] = [
      {
        binding: FLOW_VIDEO_BINDING,
        name: "Omni 1.2 Flash",
        kind: "video",
        features: ["云端浏览器", "15s", "原生 720p", "flow_video_credits"],
        availability: "configured",
        verificationNote: "",
        isDefault: true,
        externalUnit: "flow_video_credits",
      },
      {
        binding: FLOW_MUSIC_BINDING,
        name: "Flow Music",
        kind: "music",
        features: ["云端浏览器", "WAV / MP3", "flow_music_credits"],
        availability: "configured",
        verificationNote: "",
        isDefault: true,
        externalUnit: "flow_music_credits",
      },
    ];

    // 1) 新 15s 多镜提案（每镜 hdMaxCredits=5，共 2 镜合计 10 点，含页面产出 2 条）：按每镜与总计展示不低报，余额够生成但不够全高清时给非阻塞提示
    const p15 = flowProposal(2);
    p15.priceDisclosure = "Flow 视频实时会员总报价 30 flow_video_credits（2 次操作，共含页面产出 4 条）。优先官方 1080p 高清预算：每镜最多另用 5 flow_video_credits，共 2 镜合计最多另用 10 flow_video_credits。Flow 视频与音乐积分独立核算，不计入人民币 API 账单，不使用现金、充值或公开付费 API。";
    p15.spec.operations.forEach(op => {
      if (op.kind === "video") {
        op.parameters.hdMaxCredits = 5;
        op.parameters.outputCount = 2;
        op.externalQuote!.outputCount = 2;
        op.externalQuote!.observedBalance = 35; // 生成共需 30，加 10 点高清共 40 > 35
      }
    });
    const view15 = render(<ProposalCard proposal={p15} artifacts={[]} revisions={{}} poolModels={poolModels} />);
    expect(view15.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent("Flow 视频实时总价：30 Flow 视频积分");
    expect(view15.container.querySelector(".agent-flow-hd-budget-note")).toHaveTextContent(
      "优先官方 1080p 高清预算：每镜最多另用 5 Flow 视频积分，共 2 镜合计最多另用 10 Flow 视频积分（与生成报价分开核算，每次按最高可用交付单文件，原片保留在官方项目；单次页面产出多条时仅对选定入库的 1 条尝试 1080p）",
    );
    expect(view15.container.querySelector(".agent-flow-hd-balance-note")).toHaveTextContent("够生成原片");
    expect(view15.container.querySelector(".agent-flow-balance-warning")).toBeNull();
    expect(view15.container.querySelector(".agent-proposal-model-rows")).toHaveTextContent(
      "+ 1080p 每镜最多另用 5 积分（共 2 镜合计 10 积分）",
    );
    expect(view15.container.querySelector(".agent-proposal-operations")).toHaveTextContent("原生720p，优先下载官方1080p（最多另用 5 积分）");
    expect(view15.container.querySelector(".agent-proposal-operations")).toHaveTextContent("优先 1080p 本镜最多另用 5 积分");
    expect(view15.container.textContent).not.toContain("hdMaxCredits");
    // 费用说明已包含独立核算与人民币 API 账单说明时，折叠区不再追加重复尾注
    expect((view15.container.textContent?.match(/不计入人民币 API 账单/g) ?? []).length).toBe(1);
    view15.unmount();

    // 2) 新 8s 提案（hdMaxCredits=0）：明确 0 点额外预算；老冻结单（缺省 hdMaxCredits）不显示新增高清预算
    const p8 = flowProposal(1);
    if (p8.spec.operations[0]?.kind === "video") {
      p8.spec.operations[0].parameters.durationSeconds = 8;
      p8.spec.operations[0].parameters.hdMaxCredits = 0;
    }
    const view8 = render(<ProposalCard proposal={p8} artifacts={[]} revisions={{}} poolModels={poolModels} />);
    expect(view8.container.querySelector(".agent-flow-hd-budget-note")).toHaveTextContent("额外预算上限 0 Flow 视频积分");
    expect(view8.container.querySelector(".agent-proposal-operations")).toHaveTextContent("原生720p，优先下载官方1080p（额外 0 积分）");
    expect(view8.container.textContent).not.toContain("hdMaxCredits");
    view8.unmount();

    const pLegacy = flowProposal(1);
    const viewLegacy = render(<ProposalCard proposal={pLegacy} artifacts={[]} revisions={{}} poolModels={poolModels} />);
    expect(viewLegacy.container.querySelector(".agent-flow-hd-budget-note")).toBeNull();
    viewLegacy.unmount();

    // 3) 混合 Flow Music（1 项未标价 + 1 项已标价）：绝不把未知扣点算成 0 积分
    const mixedMusic: Proposal = {
      ...flowProposal(1),
      id: "plan-music-mixed",
      spec: {
        type: "paid_production",
        requestSource: { requestId: "req-m", messageId: "msg-m" },
        workId: "work",
        title: "混合配乐",
        purpose: "draft",
        scope: "两首配乐",
        reviewInputs: [],
        inputSources: [],
        maxSpend: { currency: "CNY", amountMinor: 0 },
        finalOutput: { operationId: "m-2", outputSlot: "track-2" },
        operations: [
          {
            kind: "music",
            model: FLOW_MUSIC_BINDING,
            operationId: "m-1",
            outputSlot: "track-1",
            inputs: [{ kind: "text", text: "清晨吉他" }],
            parameters: { format: "wav", outputCount: 1 },
            maxCreateAttempts: 1,
            quotePerAttempt: { currency: "CNY", amountMinor: 0 },
            priceKind: "estimate",
            externalQuote: {
              channel: "flow_music",
              quoteId: "qm-1",
              credits: null,
              maxCredits: null,
              unit: "flow_music_credits",
              outputCount: 1,
              observedBalance: 500,
              expiresAt: "2099-12-03T14:30:00.000Z",
              inputDigest: "dig-m1",
            },
          },
          {
            kind: "music",
            model: FLOW_MUSIC_BINDING,
            operationId: "m-2",
            outputSlot: "track-2",
            inputs: [{ kind: "text", text: "午后钢琴" }],
            parameters: { format: "wav", outputCount: 1 },
            maxCreateAttempts: 1,
            quotePerAttempt: { currency: "CNY", amountMinor: 0 },
            priceKind: "estimate",
            externalQuote: {
              channel: "flow_music",
              quoteId: "qm-2",
              credits: 12,
              maxCredits: 12,
              unit: "flow_music_credits",
              outputCount: 1,
              observedBalance: 500,
              inputDigest: "dig-m2",
            },
          },
        ],
      },
    };
    const viewMusic = render(<ProposalCard proposal={mixedMusic} artifacts={[]} revisions={{}} poolModels={poolModels} />);
    expect(viewMusic.container.querySelector(".agent-flow-music-quote-note")).toHaveTextContent("本次扣点未知");
    expect(viewMusic.container.querySelector(".agent-flow-music-quote-note")).toHaveTextContent("另有已标价项目合计 12 积分");
    expect(viewMusic.container.querySelector(".agent-proposal-model-rows")).toHaveTextContent("已标价 12 Flow Music 积分 + 另有扣点未知");
    expect(viewMusic.container.textContent).not.toContain("0 Flow Music 积分");
    viewMusic.unmount();

    // 4) RunCard：1080p_credits 标签、实测宽高优先、高清预算上限与观测余额分开展示，不暴露内部 key
    const run = flowRun(p15);
    run.operations[0]!.usage = {
      externalUnit: "flow_video_credits",
      width: 1920,
      height: 1080,
      resolution: "1080p",
      mediaDurationMs: 15000,
      observedBalanceDelta: -15,
      flow: {
        channel: "flow_video",
        quoteId: "qt-1",
        creditsQuoted: 10,
        outputCount: 1,
        downloadOption: "1080p_credits",
        observedBalanceBefore: 100,
        downloadBalanceBefore: 90,
        observedBalanceAfter: 85,
      },
    };
    // 实测 720p 即使 downloadOption 为 1080p_credits 也不误标 1080p
    run.operations[1]!.usage = {
      externalUnit: "flow_video_credits",
      width: 1280,
      height: 720,
      resolution: "1080p",
      mediaDurationMs: 15000,
      flow: {
        channel: "flow_video",
        quoteId: "qt-2",
        creditsQuoted: 20,
        outputCount: 1,
        downloadOption: "1080p_credits",
      },
    };
    const viewRun = render(<RunCard run={run} proposals={[p15]} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    const steps = viewRun.container.querySelectorAll(".agent-run-operations li");
    expect(steps[0]).toHaveTextContent("1080p（1920×1080） · 官方重塑 1080p（积分授权）");
    expect(steps[1]).toHaveTextContent("1280×720 · 下载项：官方重塑 1080p（积分授权）");
    expect(steps[1]).not.toHaveTextContent("1080p（1280×720）");
    expect(viewRun.container.textContent).toContain("下载选项：官方重塑 1080p（积分授权）");
    expect(viewRun.container.textContent).toContain("确认总报价 10 Flow 视频积分 · 高清预算上限 5 Flow 视频积分 · 实扣未知 · 观测余额差 -15 Flow 视频积分");
    expect(viewRun.container.textContent).toContain("观测余额（不推算单次扣费）：生成前 100 · 下载前 90 · 结束后 85 Flow 视频积分");
    expect(viewRun.container.textContent).not.toContain("hdMaxCredits");
  });

  it("ProposalCard 与 RunCard 区分单镜多候选（2–4 版本）与普通分镜，并严格校验 Flow 参考图/首尾帧/源视频换绑不丢输入", async () => {
    // 1) 单镜 3 个 15s 候选版本（flow-cand-1..3）：提案与运行中/刷新无提案均独立计长并标「候选 1..3」，不与普通 3 镜混同
    const candidateProposal = flowProposal(3);
    if (!("scope" in candidateProposal.spec)) throw new Error("expected paid_production spec");
    candidateProposal.spec.scope = "单镜生成 3 个候选版本（每版 15 秒，各独立生成一次供挑选）";
    candidateProposal.spec.operations.forEach((op, idx) => {
      if (op.kind === "video") {
        op.operationId = `flow-cand-${idx + 1}-abc`;
        op.inputs = [{ kind: "text", text: `候选${idx + 1}：傍晚红缆车穿过松林` }];
        op.parameters.hdMaxCredits = 5;
      }
    });
    candidateProposal.spec.finalOutput.operationId = "flow-cand-3-abc";

    const candView = render(<ProposalCard proposal={candidateProposal} poolModels={FLOW_BOOTSTRAP.models} />);
    expect(candView.container.textContent).toContain("单镜生成 3 个候选版本 · 每版 15 秒（独立报价与回执，不累加为总时长）");
    expect(candView.container.textContent).not.toMatch(/45\s*秒|生成 3 条原片|分 3 镜/);
    expect(candView.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent("确认一次，单镜 3 个候选各生成一次");
    expect(candView.container.querySelector(".agent-flow-hd-budget-note")).toHaveTextContent("每版最多另用 5 Flow 视频积分，共 3 版合计最多另用 15 Flow 视频积分");
    expect(candView.container.querySelector(".agent-proposal-model-rows")).toHaveTextContent("视频 · 3 版");
    expect(candView.container.querySelector(".agent-proposal-model-rows")).toHaveTextContent("+ 1080p 每版最多另用 5 积分（共 3 版合计 15 积分）");
    const items = candView.container.querySelectorAll(".agent-proposal-operations > li");
    expect(items).toHaveLength(3);
    expect(items[0]?.querySelector("strong")).toHaveTextContent("候选 1");
    expect(items[1]?.querySelector("strong")).toHaveTextContent("候选 2");
    expect(items[2]?.querySelector("strong")).toHaveTextContent("候选 3");
    expect(items[0]).toHaveTextContent("15 秒");
    expect(items[0]).toHaveTextContent("优先 1080p 本版最多另用 5 积分");
    candView.unmount();

    // 非 15s 单镜 2 候选（如 8s）：准确展示独立每版 8 秒，不重复出现「最终产出：视频」
    const cand8s = flowProposal(2);
    if (!("scope" in cand8s.spec)) throw new Error("expected paid_production spec");
    cand8s.spec.scope = "单镜生成 2 个候选版本（每版 8 秒）";
    cand8s.spec.operations.forEach((op, idx) => {
      if (op.kind === "video") {
        op.operationId = `flow-cand-${idx + 1}-8s`;
        op.parameters.durationSeconds = 8;
      }
    });
    cand8s.spec.finalOutput.operationId = "flow-cand-2-8s";
    const cand8sView = render(<ProposalCard proposal={cand8s} poolModels={FLOW_BOOTSTRAP.models} />);
    expect(cand8sView.container.querySelectorAll(".agent-proposal-final")).toHaveLength(1);
    expect(cand8sView.container.querySelector(".agent-proposal-final")).toHaveTextContent("单镜生成 2 个候选版本 · 每版 8 秒");
    expect(cand8sView.container.textContent).not.toContain("16 秒");
    cand8sView.unmount();

    // 运行中 RunCard（1 完成 / 1 进行中 / 1 等待中）与刷新无提案态均准确标为「候选 1..3」与「查看候选 1」
    const candRunning = flowRun(candidateProposal);
    candRunning.state = "running";
    candRunning.outputRevisions = candRunning.outputRevisions.slice(0, 1);
    candRunning.operations[1] = { operationId: "flow-cand-2-abc", kind: "video", state: "running", media: null };
    candRunning.operations[2] = { operationId: "flow-cand-3-abc", kind: "video", state: "pending", media: null };
    const onOpenCand = vi.fn();
    const candRunView = render(
      <RunCard run={candRunning} proposals={[candidateProposal]} onCancel={vi.fn()} onOpen={onOpenCand} simulated={false} />,
    );
    expect(candRunView.container.querySelector(".agent-proposal-final")).toHaveTextContent("单镜生成 3 个候选版本 · 每版 15 秒");
    expect(candRunView.container).toHaveTextContent("已可播放 1/3 版");
    const runSteps = candRunView.container.querySelectorAll(".agent-run-operations li");
    expect(runSteps[0]).toHaveTextContent("候选 1 · 实际 15 秒");
    expect(runSteps[1]).toHaveTextContent("候选 2进行中");
    expect(runSteps[2]).toHaveTextContent("候选 3等待中");
    expect(candRunView.container).not.toHaveTextContent(/原片 1|查看原片|45 秒/);
    await userEvent.click(candRunView.getByRole("button", { name: "查看候选 1" }));
    expect(onOpenCand).toHaveBeenCalledWith("art-1", "rev-1");
    candRunView.unmount();

    // 刷新后原提案暂不可读（proposals=[]），仍能凭 flow-cand-* 区分候选而不是退回「原片 1..3」
    const candRestoredView = render(
      <RunCard run={candRunning} proposals={[]} onCancel={vi.fn()} onOpen={onOpenCand} simulated={false} />,
    );
    expect(candRestoredView.container.querySelector(".agent-proposal-final")).toHaveTextContent("单镜生成 3 个候选版本 · 每版 15 秒");
    expect(candRestoredView.container.querySelectorAll(".agent-run-operations li")[1]).toHaveTextContent("候选 2进行中");
    expect(candRestoredView.getByRole("button", { name: "查看候选 1" })).toBeVisible();
    candRestoredView.unmount();

    // 对照：普通 3 镜分镜（非单镜候选）在提案与运行中仍准确显示「生成 3 条原片」「分 3 镜」「原片 1..3」
    const normalThree = flowProposal(3);
    const normalPropView = render(<ProposalCard proposal={normalThree} poolModels={FLOW_BOOTSTRAP.models} />);
    expect(normalPropView.container.querySelector(".agent-proposal-final")).toHaveTextContent("生成 3 条原片 · 每条 15 秒");
    expect(normalPropView.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent("确认一次，分 3 镜各生成一次");
    expect(normalPropView.container.querySelectorAll(".agent-proposal-operations > li")[0]?.querySelector("strong")).toHaveTextContent("原片 1");
    normalPropView.unmount();

    const normalRun = flowRun(normalThree);
    normalRun.state = "running";
    normalRun.outputRevisions = normalRun.outputRevisions.slice(0, 1);
    normalRun.operations[1] = { operationId: "shot-2", kind: "video", state: "running", media: null };
    normalRun.operations[2] = { operationId: "shot-3", kind: "video", state: "pending", media: null };
    const normalRunView = render(<RunCard run={normalRun} proposals={[normalThree]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />);
    expect(normalRunView.container.querySelector(".agent-proposal-final")).toHaveTextContent("生成 3 条原片 · 每条 15 秒");
    expect(normalRunView.container).toHaveTextContent("已可播放 1/3 镜");
    expect(normalRunView.container.querySelectorAll(".agent-run-operations li")[0]).toHaveTextContent("原片 1");
    expect(normalRunView.getByRole("button", { name: "查看原片 1" })).toBeVisible();
    normalRunView.unmount();

    // 2) 参考图 / 首尾帧 / 源视频（edit & extend）兼容规则 + 真实「调整模型」换绑不丢输入
    const flowVideoAltBinding: ModelBinding = {
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      connectionId: "conn-flow-2",
      configurationRevisionId: "cfg-flow-video-2",
    };
    const arkVideoBinding: ModelBinding = {
      providerId: "ark",
      modelId: "doubao-seedance-2-5-260628",
      connectionId: "conn-ark-1",
      configurationRevisionId: "cfg-ark-1",
    };
    const colabVideoBinding: ModelBinding = {
      providerId: "colab",
      modelId: "Lightricks/LTX-2.5-distilled",
      connectionId: "conn-colab-1",
      configurationRevisionId: "cfg-colab-1",
    };
    const poolModels: Bootstrap["models"] = [
      {
        ...FLOW_BOOTSTRAP.models[0]!,
        capabilitySummary: {
          durationSecondsMin: 15,
          durationSecondsMax: 15,
          aspectRatios: ["16:9", "9:16"],
          resolutions: ["720p"],
          audioModes: ["native", "none"],
          supportsReferenceImages: true,
        },
      },
      {
        binding: flowVideoAltBinding,
        name: "Omni 1.2 Flash（备用账号）",
        connectionName: "Google Flow 备用",
        kind: "video",
        features: ["云端浏览器", "15s", "原生 720p", "flow_video_credits"],
        availability: "configured",
        verificationNote: "实时网页核价",
        isDefault: false,
        costSummary: "实时页面报价（flow_video_credits）",
        externalUnit: "flow_video_credits",
        capabilitySummary: {
          durationSecondsMin: 15,
          durationSecondsMax: 15,
          aspectRatios: ["16:9", "9:16"],
          resolutions: ["720p"],
          audioModes: ["native", "none"],
          supportsReferenceImages: true,
        },
      },
      {
        binding: arkVideoBinding,
        name: "Seedance 2.5",
        connectionName: "火山方舟",
        kind: "video",
        features: ["图生视频"],
        availability: "configured",
        verificationNote: "ark",
        isDefault: false,
        capabilitySummary: {
          durationSecondsMin: 5,
          durationSecondsMax: 15,
          aspectRatios: ["16:9", "9:16"],
          resolutions: ["720p"],
          audioModes: ["native", "none"],
          supportsReferenceImages: true,
        },
      },
      {
        binding: colabVideoBinding,
        name: "LTX-2.5 Distilled",
        connectionName: "Google Colab",
        kind: "video",
        features: ["i2v"],
        availability: "configured",
        verificationNote: "colab",
        isDefault: false,
        capabilitySummary: {
          durationSecondsMin: 5,
          durationSecondsMax: 15,
          aspectRatios: ["16:9"],
          resolutions: ["720p"],
          audioModes: ["native", "none"],
          requiresFirstFrame: true,
          supportsReferenceImages: false,
        },
      },
    ];

    // 模拟真实服务端 rebind：仅更新 model（并刷新摘要），严格保留原 inputs 与参考图/首尾帧/源视频槽位。
    const applyRebindPreservingInputs = (p: Proposal, changes: Array<{ operationId: string; model: ModelBinding }>): Proposal => {
      const next = structuredClone(p);
      next.revision += 1;
      next.digest = `${p.digest}-r${next.revision}`;
      for (const ch of changes) {
        const target = next.spec.operations.find(op => op.operationId === ch.operationId);
        if (target && target.kind !== "render") target.model = ch.model;
      }
      return next;
    };

    // 2a) 源视频编辑（edit）：非 Flow 禁选；同渠道换绑 Flow 备用连接后完整保留 sourceVideoSlot/videoMode/源视频输入
    const sourceEditProposal = flowProposal(1);
    const editOp = sourceEditProposal.spec.operations[0]!;
    if (editOp.kind !== "video") throw new Error("expected video op");
    editOp.inputs = [
      { kind: "artifact_revision", artifactId: "art-src", revisionId: "rev-src", digest: "d-src" },
      { kind: "text", text: "去掉耳机，换成红色夹克" },
    ];
    editOp.parameters = {
      durationSeconds: 15,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
      outputCount: 1,
      sourceVideoSlot: 0,
      videoMode: "edit",
    };
    const editArtifacts = [{ id: "art-src", kind: "video" as const, title: "咖啡馆原片.mp4", revisionId: "rev-src", revisionNumber: 1, workId: "work", updatedAt: "2026-12-03T14:00:00Z" }];
    let currentEditProposal = sourceEditProposal;
    const onRebindEdit = vi.fn(async (p: Proposal, changes: Array<{ operationId: string; model: ModelBinding }>) => {
      currentEditProposal = applyRebindPreservingInputs(p, changes);
      return currentEditProposal;
    });
    const editView = render(
      <ProposalCard proposal={currentEditProposal} artifacts={editArtifacts} poolModels={poolModels} onRebind={onRebindEdit} />,
    );
    expect(editView.container.querySelector(".agent-proposal-operations")).toHaveTextContent("源视频编辑");
    expect(editView.getByRole("group", { name: "镜头 1 源视频" })).toHaveTextContent("源视频（编辑）：咖啡馆原片.mp4 · v1");
    await userEvent.click(editView.getByRole("button", { name: "调整模型" }));
    const editSelect = editView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    const arkOption = [...editSelect.options].find(opt => opt.value === arkVideoBinding.configurationRevisionId);
    const flowOption = [...editSelect.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId);
    const flowAltOption = [...editSelect.options].find(opt => opt.value === flowVideoAltBinding.configurationRevisionId);
    expect(flowOption?.disabled).toBe(false);
    expect(flowAltOption?.disabled).toBe(false);
    expect(arkOption?.disabled).toBe(true);
    expect(arkOption?.textContent).toContain("源视频编辑或延伸仅 Google Flow 支持");

    await userEvent.selectOptions(editSelect, flowVideoAltBinding.configurationRevisionId);
    expect(onRebindEdit).toHaveBeenCalledWith(sourceEditProposal, [{ operationId: "shot-1", model: flowVideoAltBinding }]);
    editView.rerender(<ProposalCard proposal={currentEditProposal} artifacts={editArtifacts} poolModels={poolModels} onRebind={onRebindEdit} />);
    const reboundEditOp = currentEditProposal.spec.operations[0]!;
    expect(reboundEditOp.kind === "video" && reboundEditOp.parameters.sourceVideoSlot).toBe(0);
    expect(reboundEditOp.kind === "video" && reboundEditOp.parameters.videoMode).toBe("edit");
    expect(reboundEditOp.inputs).toEqual(editOp.inputs);
    expect(editView.getByRole("group", { name: "镜头 1 源视频" })).toHaveTextContent("源视频（编辑）：咖啡馆原片.mp4 · v1");
    expect(editView.container.querySelector(".agent-proposal-operations")).toHaveTextContent("去掉耳机，换成红色夹克");
    editView.unmount();

    // 2b) 源视频延伸（extend）+ 源视频与参考图混用均受保护
    const extendProposal = structuredClone(sourceEditProposal);
    const extendOp = extendProposal.spec.operations[0]!;
    if (extendOp.kind !== "video") throw new Error("expected video op");
    extendOp.parameters.videoMode = "extend";
    const extendView = render(<ProposalCard proposal={extendProposal} artifacts={editArtifacts} poolModels={poolModels} onRebind={async p => p} />);
    expect(extendView.container.querySelector(".agent-proposal-operations")).toHaveTextContent("源视频延伸");
    expect(extendView.getByRole("group", { name: "镜头 1 源视频" })).toHaveTextContent("源视频（延伸）：咖啡馆原片.mp4 · v1");
    await userEvent.click(extendView.getByRole("button", { name: "调整模型" }));
    const extendSelect = extendView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    expect([...extendSelect.options].find(opt => opt.value === arkVideoBinding.configurationRevisionId)?.disabled).toBe(true);
    extendView.unmount();

    const mixedSourceRef = structuredClone(sourceEditProposal);
    const mixedSrcOp = mixedSourceRef.spec.operations[0]!;
    if (mixedSrcOp.kind !== "video") throw new Error("expected video op");
    mixedSrcOp.parameters.referenceImageSlots = [1];
    const mixedSrcView = render(<ProposalCard proposal={mixedSourceRef} poolModels={poolModels} onRebind={async p => p} />);
    await userEvent.click(mixedSrcView.getByRole("button", { name: "调整模型" }));
    const mixedSrcSelect = mixedSrcView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    const mixedFlowOpt = [...mixedSrcSelect.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId);
    expect(mixedFlowOpt?.disabled).toBe(true);
    expect(mixedFlowOpt?.textContent).toContain("Flow 源视频不能与首尾帧或参考图混用");
    mixedSrcView.unmount();

    // 2c) 参考图 3 张：Flow/Ark 均可换绑，Colab 禁用；Flow -> Ark 换绑后保留全部 3 张参考图与提示词；4 张参考图禁 Flow
    const threeRefProposal = flowProposal(1);
    const refOp = threeRefProposal.spec.operations[0]!;
    if (refOp.kind !== "video") throw new Error("expected video op");
    refOp.inputs = [
      { kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-1", digest: "d1" },
      { kind: "artifact_revision", artifactId: "art-2", revisionId: "rev-2", digest: "d2" },
      { kind: "artifact_revision", artifactId: "art-3", revisionId: "rev-3", digest: "d3" },
      { kind: "text", text: "保持同一人物走过街头" },
    ];
    refOp.parameters = {
      durationSeconds: 15,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
      outputCount: 1,
      referenceImageSlots: [0, 1, 2],
    };
    const refArtifacts = [
      { id: "art-1", kind: "image" as const, title: "角色正脸", revisionId: "rev-1", revisionNumber: 1, workId: "work", updatedAt: "2026-12-03T14:00:00Z" },
      { id: "art-2", kind: "image" as const, title: "服装参考", revisionId: "rev-2", revisionNumber: 1, workId: "work", updatedAt: "2026-12-03T14:00:00Z" },
      { id: "art-3", kind: "image" as const, title: "街景参考", revisionId: "rev-3", revisionNumber: 1, workId: "work", updatedAt: "2026-12-03T14:00:00Z" },
    ];
    let currentRefProposal = threeRefProposal;
    const onRebindRef = vi.fn(async (p: Proposal, changes: Array<{ operationId: string; model: ModelBinding }>) => {
      currentRefProposal = applyRebindPreservingInputs(p, changes);
      return currentRefProposal;
    });
    const refView = render(
      <ProposalCard proposal={currentRefProposal} artifacts={refArtifacts} poolModels={poolModels} onRebind={onRebindRef} />,
    );
    expect(refView.container.querySelector(".agent-proposal-operations")).toHaveTextContent("参考图 3 张");
    await userEvent.click(refView.getByRole("button", { name: "调整模型" }));
    const refSelect = refView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    expect([...refSelect.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId)?.disabled).toBe(false);
    expect([...refSelect.options].find(opt => opt.value === arkVideoBinding.configurationRevisionId)?.disabled).toBe(false);
    expect([...refSelect.options].find(opt => opt.value === colabVideoBinding.configurationRevisionId)?.disabled).toBe(true);

    // 真实换绑 Flow -> Ark，重渲染后验证 3 张参考图槽位、锚点与提示词均未丢失
    await userEvent.selectOptions(refSelect, arkVideoBinding.configurationRevisionId);
    expect(onRebindRef).toHaveBeenCalledWith(threeRefProposal, [{ operationId: "shot-1", model: arkVideoBinding }]);
    refView.rerender(<ProposalCard proposal={currentRefProposal} artifacts={refArtifacts} poolModels={poolModels} onRebind={onRebindRef} />);
    const reboundRefOp = currentRefProposal.spec.operations[0]!;
    expect(reboundRefOp.kind === "video" && reboundRefOp.parameters.referenceImageSlots).toEqual([0, 1, 2]);
    expect(reboundRefOp.inputs).toEqual(refOp.inputs);
    const refAnchorGroup = refView.getByRole("group", { name: "镜头 1 参考图" });
    expect(refAnchorGroup).toHaveTextContent("角色正脸 · v1");
    expect(refAnchorGroup).toHaveTextContent("服装参考 · v1");
    expect(refAnchorGroup).toHaveTextContent("街景参考 · v1");
    expect(refView.container.querySelector(".agent-proposal-operations")).toHaveTextContent("参考图 3 张");
    refView.unmount();

    // 4 张参考图：Flow 禁用（上限 3 张），Ark 仍可选
    const fourRefProposal = structuredClone(threeRefProposal);
    const fourRefOp = fourRefProposal.spec.operations[0]!;
    if (fourRefOp.kind !== "video") throw new Error("expected video op");
    fourRefOp.inputs.splice(3, 0, { kind: "artifact_revision", artifactId: "art-4", revisionId: "rev-4", digest: "d4" });
    fourRefOp.parameters.referenceImageSlots = [0, 1, 2, 3];
    const fourRefView = render(<ProposalCard proposal={fourRefProposal} poolModels={poolModels} onRebind={async p => p} />);
    await userEvent.click(fourRefView.getByRole("button", { name: "调整模型" }));
    const fourRefSelect = fourRefView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    const flowFourOpt = [...fourRefSelect.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId);
    expect(flowFourOpt?.disabled).toBe(true);
    expect(flowFourOpt?.textContent).toContain("Flow 每次最多支持 3 张参考图");
    expect([...fourRefSelect.options].find(opt => opt.value === arkVideoBinding.configurationRevisionId)?.disabled).toBe(false);
    fourRefView.unmount();

    // 2d) 首尾帧：Ark -> Flow 换绑保留首尾帧锚点与输入；Colab 禁用；上游待生成首帧图与首尾帧混参考图禁 Flow
    const flProposal = flowProposal(1);
    const flOp = flProposal.spec.operations[0]!;
    if (flOp.kind !== "video") throw new Error("expected video op");
    flOp.model = arkVideoBinding;
    delete flOp.externalQuote;
    flOp.inputs = [
      { kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-1", digest: "d1" },
      { kind: "artifact_revision", artifactId: "art-2", revisionId: "rev-2", digest: "d2" },
      { kind: "text", text: "从晴天街角平稳过渡到夜景霓虹" },
    ];
    flOp.parameters = {
      durationSeconds: 15,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
      firstFrameSlot: 0,
      lastFrameSlot: 1,
    };
    let currentFlProposal = flProposal;
    const onRebindFl = vi.fn(async (p: Proposal, changes: Array<{ operationId: string; model: ModelBinding }>) => {
      currentFlProposal = applyRebindPreservingInputs(p, changes);
      return currentFlProposal;
    });
    const flView = render(
      <ProposalCard proposal={currentFlProposal} artifacts={refArtifacts} poolModels={poolModels} onRebind={onRebindFl} />,
    );
    expect(flView.container.querySelector(".agent-proposal-operations")).toHaveTextContent("首尾帧");
    await userEvent.click(flView.getByRole("button", { name: "调整模型" }));
    const flSelect = flView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    expect([...flSelect.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId)?.disabled).toBe(false);
    expect([...flSelect.options].find(opt => opt.value === colabVideoBinding.configurationRevisionId)?.disabled).toBe(true);

    await userEvent.selectOptions(flSelect, FLOW_VIDEO_BINDING.configurationRevisionId);
    expect(onRebindFl).toHaveBeenCalledWith(flProposal, [{ operationId: "shot-1", model: FLOW_VIDEO_BINDING }]);
    flView.rerender(<ProposalCard proposal={currentFlProposal} artifacts={refArtifacts} poolModels={poolModels} onRebind={onRebindFl} />);
    const reboundFlOp = currentFlProposal.spec.operations[0]!;
    expect(reboundFlOp.kind === "video" && reboundFlOp.parameters.firstFrameSlot).toBe(0);
    expect(reboundFlOp.kind === "video" && reboundFlOp.parameters.lastFrameSlot).toBe(1);
    expect(reboundFlOp.inputs).toEqual(flOp.inputs);
    const flAnchors = flView.getByRole("group", { name: "镜头 1 参考图" });
    expect(flAnchors).toHaveTextContent("首帧参考：角色正脸 · v1");
    expect(flAnchors).toHaveTextContent("尾帧参考：服装参考 · v1");
    flView.unmount();

    // 上游 operation_output 首帧图不可直接换绑到 Flow
    const upstreamFl = structuredClone(flProposal);
    const upstreamOp = upstreamFl.spec.operations[0]!;
    if (upstreamOp.kind !== "video") throw new Error("expected video op");
    upstreamOp.inputs[0] = { kind: "operation_output", producerOperationId: "img-1", outputSlot: "image" };
    const upstreamView = render(<ProposalCard proposal={upstreamFl} poolModels={poolModels} onRebind={async p => p} />);
    await userEvent.click(upstreamView.getByRole("button", { name: "调整模型" }));
    const upstreamSelect = upstreamView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    const flowUpOpt = [...upstreamSelect.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId);
    expect(flowUpOpt?.disabled).toBe(true);
    expect(flowUpOpt?.textContent).toContain("Flow 仅支持已存在的图片或视频");
    upstreamView.unmount();
  });

  it("源视频 edit/extend 新时长协议：10s 编辑显示源片时长与 0 高清预算、15s 延伸不固定产出 15s 且按实测 23s 展示、多候选标明基于同一条源片", async () => {
    const flowVideoAltBinding: ModelBinding = {
      providerId: "flow-browser",
      modelId: "omni-flash-1.2",
      connectionId: "conn-flow-2",
      configurationRevisionId: "cfg-flow-video-2",
    };
    const arkVideoBinding: ModelBinding = {
      providerId: "ark",
      modelId: "doubao-seedance-2-5-260628",
      connectionId: "conn-ark-1",
      configurationRevisionId: "cfg-ark-1",
    };
    const poolModels: Bootstrap["models"] = [
      {
        ...FLOW_BOOTSTRAP.models[0]!,
        capabilitySummary: {
          durationSecondsMin: 15,
          durationSecondsMax: 15,
          aspectRatios: ["16:9", "9:16"],
          resolutions: ["720p"],
          audioModes: ["native", "none"],
          supportsReferenceImages: true,
        },
      },
      {
        binding: flowVideoAltBinding,
        name: "Omni 1.2 Flash（备用）",
        connectionName: "Google Flow 备用",
        kind: "video",
        features: ["云端浏览器", "15s", "原生 720p", "flow_video_credits"],
        availability: "configured",
        verificationNote: "实时网页核价",
        isDefault: false,
        costSummary: "实时页面报价（flow_video_credits）",
        externalUnit: "flow_video_credits",
        capabilitySummary: {
          durationSecondsMin: 15,
          durationSecondsMax: 15,
          aspectRatios: ["16:9", "9:16"],
          resolutions: ["720p"],
          audioModes: ["native", "none"],
          supportsReferenceImages: true,
        },
      },
      {
        binding: arkVideoBinding,
        name: "Seedance 2.5",
        connectionName: "火山方舟",
        kind: "video",
        features: ["图生视频"],
        availability: "configured",
        verificationNote: "ark",
        isDefault: false,
        capabilitySummary: {
          durationSecondsMin: 5,
          durationSecondsMax: 15,
          aspectRatios: ["16:9", "9:16"],
          resolutions: ["720p"],
          audioModes: ["native", "none"],
          supportsReferenceImages: true,
        },
      },
    ];
    const srcArtifacts = [
      { id: "art-src-10", kind: "video" as const, title: "街角10秒原片.mp4", revisionId: "rev-src-10", revisionNumber: 1, workId: "work", updatedAt: "2026-12-03T14:00:00Z" },
      { id: "art-src-15", kind: "video" as const, title: "海边15秒原片.mp4", revisionId: "rev-src-15", revisionNumber: 1, workId: "work", updatedAt: "2026-12-03T14:00:00Z" },
    ];

    // 1) 10 秒源视频编辑：durationSeconds=10，hdMaxCredits=max(0,10-10)=0，不被 15s 固定时长误拦，也不误标每条 15 秒
    const edit10 = flowProposal(1);
    const edit10Op = edit10.spec.operations[0]!;
    if (edit10Op.kind !== "video") throw new Error("expected video op");
    edit10Op.inputs = [
      { kind: "artifact_revision", artifactId: "art-src-10", revisionId: "rev-src-10", digest: "d-10" },
      { kind: "text", text: "把天色改成黄昏暖光" },
    ];
    edit10Op.parameters = {
      durationSeconds: 10,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
      outputCount: 1,
      hdMaxCredits: 0,
      sourceVideoSlot: 0,
      videoMode: "edit",
    };
    let currentEdit10 = edit10;
    const onRebindEdit10 = vi.fn(async (p: Proposal, changes: Array<{ operationId: string; model: ModelBinding }>) => {
      const next = structuredClone(p);
      next.revision += 1;
      next.digest = `${p.digest}-r${next.revision}`;
      const target = next.spec.operations[0]!;
      if (target.kind === "video") target.model = changes[0]!.model;
      currentEdit10 = next;
      return next;
    });
    const edit10View = render(
      <ProposalCard proposal={currentEdit10} artifacts={srcArtifacts} poolModels={poolModels} onRebind={onRebindEdit10} />,
    );
    expect(edit10View.container.querySelector(".agent-proposal-final")).toHaveTextContent("源视频编辑 · 源片 10 秒（产出 1 条原片）");
    expect(edit10View.container.textContent).not.toMatch(/每条 15 秒|固定 15/);
    expect(edit10View.container.querySelector(".agent-flow-hd-budget-note")).toHaveTextContent("额外预算上限 0 Flow 视频积分");
    expect(edit10View.container.querySelector(".agent-proposal-operations")).toHaveTextContent("源视频编辑 · 源片 10 秒");
    expect(edit10View.container.querySelector(".agent-proposal-operations")).toHaveTextContent("原生720p，优先下载官方1080p（额外 0 积分）");

    // 真实交互：展开「调整模型」，验证 10s 源视频允许保留/切换到 Flow 备用连接（不受 15s 限制误禁用），仍禁用非 Flow
    await userEvent.click(edit10View.getByRole("button", { name: "调整模型" }));
    const edit10Select = edit10View.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    expect([...edit10Select.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId)?.disabled).toBe(false);
    expect([...edit10Select.options].find(opt => opt.value === flowVideoAltBinding.configurationRevisionId)?.disabled).toBe(false);
    expect([...edit10Select.options].find(opt => opt.value === arkVideoBinding.configurationRevisionId)?.disabled).toBe(true);
    await userEvent.selectOptions(edit10Select, flowVideoAltBinding.configurationRevisionId);
    expect(onRebindEdit10).toHaveBeenCalledWith(edit10, [{ operationId: "shot-1", model: flowVideoAltBinding }]);
    edit10View.rerender(<ProposalCard proposal={currentEdit10} artifacts={srcArtifacts} poolModels={poolModels} onRebind={onRebindEdit10} />);
    expect(edit10View.getByRole("group", { name: "镜头 1 源视频" })).toHaveTextContent("源视频（编辑）：街角10秒原片.mp4 · v1");
    edit10View.unmount();

    const edit10Run = flowRun(edit10);
    edit10Run.operations[0]!.media = { format: "media", blobId: "blob-edit-10", mimeType: "video/mp4", durationMs: 10040 };
    edit10Run.operations[0]!.usage = {
      externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 10040,
      flow: { channel: "flow_video", quoteId: "qt-1", creditsQuoted: 10, outputCount: 1, downloadOption: "1080p_zero_credits" },
    };
    const onOpenEdit10 = vi.fn();
    const edit10RunView = render(
      <RunCard run={edit10Run} proposals={[edit10]} onCancel={vi.fn()} onOpen={onOpenEdit10} simulated={false} />,
    );
    expect(edit10RunView.container.querySelector(".agent-proposal-final")).toHaveTextContent("源视频编辑 · 源片 10 秒（产出 1 条原片）");
    expect(edit10RunView.container.querySelector(".agent-run-operations")).toHaveTextContent("原片 1 · 实际 10.04 秒 · 1080p（1920×1080） · 官方重塑 1080p（0 积分）");
    expect(edit10RunView.container.textContent).not.toContain("每条 15 秒");
    await userEvent.click(edit10RunView.getByRole("button", { name: "查看原片 1" }));
    expect(onOpenEdit10).toHaveBeenCalledWith("art-1", "rev-1");
    edit10RunView.unmount();

    // 2) 15 秒源视频延伸：hdMaxCredits=max(0,15-10)=5，提案不标“每条 15 秒”，结束后按实测 23 秒显示（含刷新无提案态）
    const extend15 = flowProposal(1);
    const extend15Op = extend15.spec.operations[0]!;
    if (extend15Op.kind !== "video") throw new Error("expected video op");
    extend15Op.inputs = [
      { kind: "artifact_revision", artifactId: "art-src-15", revisionId: "rev-src-15", digest: "d-15" },
      { kind: "text", text: "镜头继续向前推进，海浪拍岸" },
    ];
    extend15Op.parameters = {
      durationSeconds: 15,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
      outputCount: 1,
      hdMaxCredits: 5,
      sourceVideoSlot: 0,
      videoMode: "extend",
    };
    const extend15View = render(<ProposalCard proposal={extend15} artifacts={srcArtifacts} poolModels={poolModels} />);
    expect(extend15View.container.querySelector(".agent-proposal-final")).toHaveTextContent("源视频延伸 · 源片 15 秒（延伸后按实际产出时长）");
    expect(extend15View.container.textContent).not.toContain("每条 15 秒");
    expect(extend15View.container.querySelector(".agent-proposal-operations")).toHaveTextContent("源视频延伸 · 源片 15 秒（延伸后按实际产出时长）");
    expect(extend15View.container.querySelector(".agent-flow-hd-budget-note")).toHaveTextContent("本镜最多另用 5 Flow 视频积分");
    extend15View.unmount();

    const extend15Run = flowRun(extend15);
    extend15Run.operations[0]!.media = { format: "media", blobId: "blob-ext-23", mimeType: "video/mp4", durationMs: 23000 };
    extend15Run.operations[0]!.usage = {
      externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 23000,
      flow: { channel: "flow_video", quoteId: "qt-1", creditsQuoted: 10, outputCount: 1, downloadOption: "1080p_credits" },
    };
    const extendRunWithProp = render(
      <RunCard run={extend15Run} proposals={[extend15]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />,
    );
    expect(extendRunWithProp.container.querySelector(".agent-proposal-final")).toHaveTextContent("源视频延伸 · 源片 15 秒（延伸后按实际产出时长）");
    expect(extendRunWithProp.container.querySelector(".agent-run-operations")).toHaveTextContent("原片 1 · 实际 23 秒 · 1080p（1920×1080） · 官方重塑 1080p（积分授权）");
    expect(extendRunWithProp.container.textContent).not.toMatch(/每条 15 秒|实际 15 秒/);
    expect(extendRunWithProp.getByRole("button", { name: "查看原片 1" })).toBeVisible();
    extendRunWithProp.unmount();

    // 刷新后原提案暂不可读时，23s 实测产出也不误标「每条 15 秒」
    const extendRunRestored = render(
      <RunCard run={extend15Run} proposals={[]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />,
    );
    expect(extendRunRestored.container.querySelector(".agent-proposal-final")).toHaveTextContent("生成 1 条原片（按实际产出时长）");
    expect(extendRunRestored.container.textContent).not.toContain("每条 15 秒");
    expect(extendRunRestored.container.querySelector(".agent-run-operations")).toHaveTextContent("原片 1 · 实际 23 秒");
    expect(extendRunRestored.getByRole("button", { name: "查看原片 1" })).toBeVisible();
    extendRunRestored.unmount();

    // 3) 源视频多候选：10s 编辑 3 候选 & 15s 延伸 2 候选，明确「基于同一条源片」、不与普通分镜混同、无假合计
    const editCand3 = flowProposal(3);
    editCand3.spec.operations.forEach((op, idx) => {
      if (op.kind === "video") {
        op.operationId = `flow-cand-${idx + 1}-edit10`;
        op.inputs = [
          { kind: "artifact_revision", artifactId: "art-src-10", revisionId: "rev-src-10", digest: "d-10" },
          { kind: "text", text: `编辑候选 ${idx + 1}：改为冷色雨夜` },
        ];
        op.parameters = {
          durationSeconds: 10,
          aspectRatio: "16:9",
          resolution: "720p",
          audioMode: "native",
          outputCount: 1,
          hdMaxCredits: 0,
          sourceVideoSlot: 0,
          videoMode: "edit",
        };
      }
    });
    editCand3.spec.finalOutput.operationId = "flow-cand-3-edit10";
    const editCand3View = render(<ProposalCard proposal={editCand3} artifacts={srcArtifacts} poolModels={poolModels} />);
    expect(editCand3View.container.querySelector(".agent-proposal-final")).toHaveTextContent(
      "单镜生成 3 个候选版本 · 基于同一条 10 秒源片编辑（各独立报价与回执，不累加为总时长）",
    );
    expect(editCand3View.container.querySelector(".agent-flow-video-quote-note")).toHaveTextContent("确认一次，基于同一条源片生成 3 个候选（各独立生成一次）");
    expect(editCand3View.container.querySelector(".agent-flow-hd-budget-note")).toHaveTextContent("每版额外预算上限 0 Flow 视频积分（共 3 版）");
    expect(editCand3View.container.textContent).not.toMatch(/30\s*秒|45\s*秒|每条 15 秒|分 3 镜/);
    const editCandItems = editCand3View.container.querySelectorAll(".agent-proposal-operations > li");
    expect(editCandItems).toHaveLength(3);
    expect(editCandItems[0]?.querySelector("strong")).toHaveTextContent("候选 1");
    editCand3View.unmount();

    const extendCand2 = flowProposal(2);
    extendCand2.spec.operations.forEach((op, idx) => {
      if (op.kind === "video") {
        op.operationId = `flow-cand-${idx + 1}-ext15`;
        op.inputs = [
          { kind: "artifact_revision", artifactId: "art-src-15", revisionId: "rev-src-15", digest: "d-15" },
          { kind: "text", text: `延伸候选 ${idx + 1}：镜头抬升展示海岸线` },
        ];
        op.parameters = {
          durationSeconds: 15,
          aspectRatio: "16:9",
          resolution: "720p",
          audioMode: "native",
          outputCount: 1,
          hdMaxCredits: 5,
          sourceVideoSlot: 0,
          videoMode: "extend",
        };
      }
    });
    extendCand2.spec.finalOutput.operationId = "flow-cand-2-ext15";
    const extendCand2View = render(<ProposalCard proposal={extendCand2} artifacts={srcArtifacts} poolModels={poolModels} />);
    expect(extendCand2View.container.querySelector(".agent-proposal-final")).toHaveTextContent(
      "单镜生成 2 个候选版本 · 基于同一条 15 秒源片延伸（延伸后按各版实际产出时长，独立报价与回执，不累加为总时长）",
    );
    expect(extendCand2View.container.querySelector(".agent-flow-hd-budget-note")).toHaveTextContent("每版最多另用 5 Flow 视频积分，共 2 版合计最多另用 10 Flow 视频积分");
    expect(extendCand2View.container.textContent).not.toMatch(/每版 15 秒|30\s*秒|分 2 镜/);
    extendCand2View.unmount();

    const extendCandRun = flowRun(extendCand2);
    extendCandRun.operations[0]!.media = { format: "media", blobId: "blob-c1", mimeType: "video/mp4", durationMs: 22800 };
    extendCandRun.operations[0]!.usage = { externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 22800 };
    extendCandRun.operations[1]!.media = { format: "media", blobId: "blob-c2", mimeType: "video/mp4", durationMs: 23400 };
    extendCandRun.operations[1]!.usage = { externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 23400 };
    const extendCandRunView = render(
      <RunCard run={extendCandRun} proposals={[extendCand2]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />,
    );
    expect(extendCandRunView.container.querySelector(".agent-proposal-final")).toHaveTextContent("单镜生成 2 个候选版本 · 基于同一条 15 秒源片延伸");
    const candSteps = extendCandRunView.container.querySelectorAll(".agent-run-operations li");
    expect(candSteps[0]).toHaveTextContent("候选 1 · 实际 22.8 秒");
    expect(candSteps[1]).toHaveTextContent("候选 2 · 实际 23.4 秒");
    expect(extendCandRunView.container.textContent).not.toMatch(/每版 15 秒|46\.2\s*秒/);
    expect(extendCandRunView.getByRole("button", { name: "查看候选 1" })).toBeVisible();
    expect(extendCandRunView.getByRole("button", { name: "查看候选 2" })).toBeVisible();
    extendCandRunView.unmount();

    // 刷新无提案的延伸多候选也不伪造固定每版时长
    const extendCandRestored = render(
      <RunCard run={extendCandRun} proposals={[]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />,
    );
    expect(extendCandRestored.container.querySelector(".agent-proposal-final")).toHaveTextContent("单镜生成 2 个候选版本（独立报价与回执，不累加为总时长）");
    expect(extendCandRestored.container.textContent).not.toMatch(/每版 \d+ 秒/);
    extendCandRestored.unmount();

    // 4) 普通文字/图像 10s 不放宽：换绑到 Flow 仍严格受 15s 限制阻断
    const plainText10 = flowProposal(1);
    const plainOp = plainText10.spec.operations[0]!;
    if (plainOp.kind !== "video") throw new Error("expected video op");
    plainOp.model = arkVideoBinding;
    delete plainOp.externalQuote;
    plainOp.parameters.durationSeconds = 10;
    const plainView = render(<ProposalCard proposal={plainText10} poolModels={poolModels} onRebind={async p => p} />);
    await userEvent.click(plainView.getByRole("button", { name: "调整模型" }));
    const plainSelect = plainView.getByLabelText("选择本次视频模型") as HTMLSelectElement;
    const flowPlainOpt = [...plainSelect.options].find(opt => opt.value === FLOW_VIDEO_BINDING.configurationRevisionId);
    expect(flowPlainOpt?.disabled).toBe(true);
    expect(flowPlainOpt?.textContent).toContain("仅支持 固定 15s（当前 10s）");
    plainView.unmount();
  });

  describe("多视频 unknown 逐镜核对显示", () => {
    const proposal3 = flowProposal(3);
    const work: Work = {
      id: "work", title: "导览三镜", revision: 1, reviewGroups: [],
      createdAt: "2026-12-03T14:00:00Z", updatedAt: "2026-12-03T14:01:00Z",
    };
    const art1: ArtifactHead = {
      id: "art-1", kind: "video", title: "导览原片 1", workId: "work",
      revisionId: "rev-1", revisionNumber: 1, updatedAt: "2026-12-03T14:00:40Z",
    };
    const rev1: ArtifactRevision = {
      artifactId: "art-1", revisionId: "rev-1", revisionNumber: 1, baseRevisionId: null, requestId: "req", runId: "run",
      digest: "sha256:rev1", createdAt: "2026-12-03T14:00:40Z",
      content: { format: "media", blobId: "blob-1", mimeType: "video/mp4", durationMs: 15000 },
    };
    const flowUnknownIssue: NonNullable<Run["issue"]> = {
      code: "PROVIDER_UNKNOWN",
      message: "Flow 任务结果尚未核实；保留原任务号继续查询，绝不重新提交。",
    };
    const authIssue: NonNullable<Run["issue"]> = {
      code: "PROVIDER_UNKNOWN",
      message: "Flow 云端浏览器需要重新核查 Google 账号（AUTH_REQUIRED）；未补发生成，完成登录后可继续查询原任务。",
    };
    const makeUnknownRun = (
      states: ReadonlyArray<Run["operations"][number]["state"]>,
      issue: Run["issue"] = flowUnknownIssue,
      proposal: Proposal = proposal3,
    ): Run => {
      const base = flowRun(proposal);
      return {
        ...base,
        state: "unknown",
        issue,
        outputRevisions: states[0] === "succeeded" ? [{ artifactId: "art-1", revisionId: "rev-1" }] : [],
        operations: base.operations.map((op, i) => ({
          ...op,
          state: states[i]!,
          media: states[i] === "succeeded" ? op.media : null,
        })),
      };
    };

    it.each([
      {
        name: "[running,pending,pending] 核对第 1/3 镜且后续保持等待中",
        states: ["running", "pending", "pending"] as const,
        k: 1,
        opStates: ["unknown", "pending", "pending"] as const,
        shotStates: [["unknown", "结果待核实", false], ["pending", "等待中", false], ["pending", "等待中", false]],
        playable: 0,
      },
      {
        name: "[succeeded,running,pending] 核对第 2/3 镜并保留已完成播放入口",
        states: ["succeeded", "running", "pending"] as const,
        k: 2,
        opStates: ["succeeded", "unknown", "pending"] as const,
        shotStates: [["ready", "已就绪", true], ["unknown", "结果待核实", false], ["pending", "等待中", false]],
        playable: 1,
      },
    ])("$name", async ({ states, k, opStates, shotStates, playable }) => {
      const run = makeUnknownRun(states);
      const onOpen = vi.fn();
      const revisions = playable ? { "art-1:rev-1": rev1 } : {};
      const artifacts = playable ? [art1] : [];

      const card = render(<RunCard run={run} proposals={[proposal3]} artifacts={artifacts} revisions={revisions} onCancel={vi.fn()} onOpen={onOpen} simulated={false} />);
      expect(card.container.querySelector(".agent-run > header > span")).toHaveTextContent(`正在核对第 ${k}/3 镜`);
      expect(card.container.textContent?.match(new RegExp(`正在核对第 ${k}/3 镜`, "g"))).toHaveLength(1);
      const notices = card.container.querySelectorAll('[role="status"]');
      expect(notices).toHaveLength(1);
      expect(notices[0]?.textContent).toBe(flowUnknownIssue.message);
      expect(card.container.textContent).not.toContain("已提交");
      expect([...card.container.querySelectorAll(".agent-run-operations li")].map(el => el.getAttribute("data-state"))).toEqual([...opStates]);
      if (playable) {
        await userEvent.click(card.getByRole("button", { name: "查看原片 1" }));
        expect(onOpen).toHaveBeenCalledWith("art-1", "rev-1");
      }
      card.unmount();

      const onOpenRun = vi.fn();
      const onOpenArtifact = vi.fn();
      const prog = render(
        <TaskProgress activeRequestId={null} messages={[]} progress={null} runs={[run]} works={[work]} artifacts={artifacts} revisions={revisions} onStop={async () => true} onOpenRun={onOpenRun} onOpenWork={vi.fn()} onOpenArtifact={onOpenArtifact} />,
      );
      expect(prog.container.querySelector(".agent-task-heading strong")).toHaveTextContent(`正在核对第 ${k}/3 镜（结果未确认）`);
      expect(prog.container.querySelector(".agent-task-run > span")).toHaveTextContent(`正在核对第 ${k}/3 镜（结果未确认）`);
      await userEvent.click(prog.getByRole("button", { name: run.title }));
      expect(onOpenRun).toHaveBeenCalledWith(run.id);
      if (playable) {
        await userEvent.click(prog.getByRole("button", { name: "导览原片 1 v1" }));
        expect(onOpenArtifact).toHaveBeenCalledWith("art-1", "rev-1");
      }
      prog.unmount();

      const status = summarizeWorkStageStatus({ work, runs: [run], proposals: [proposal3], artifacts, revisions });
      expect(status.stepLabel).toBe(`正在核对第 ${k}/3 镜（结果未确认，保留原任务不重发）`);
      expect(status.playableShots).toBe(playable);
      expect(status.shots.map(s => [s.state, s.stateLabel, s.playable])).toEqual(shotStates);
      const strip = render(<WorkRunProgressStrip work={work} status={status} revisions={revisions} onOpenRun={vi.fn()} />);
      expect(strip.container.querySelectorAll('.agent-work-shot-chip[data-state="unknown"]')).toHaveLength(1);
      expect(strip.container.querySelectorAll('.agent-work-shot-chip[data-state="pending"]')).toHaveLength(3 - k);
      strip.unmount();
    });

    it("主卡单行直出 AUTH 登录原文且不叠加重复警告，无 issue 时回退默认待核实提示，进度栏不重复长原因", () => {
      const authRun = makeUnknownRun(["running", "pending", "pending"], authIssue);
      const card = render(<RunCard run={authRun} proposals={[proposal3]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />);
      expect(card.container.querySelector(".agent-run > header > span")).toHaveTextContent("正在核对第 1/3 镜");
      expect(card.container.textContent?.match(/正在核对第 1\/3 镜/g)).toHaveLength(1);
      const notices = card.container.querySelectorAll('[role="status"]');
      expect(notices).toHaveLength(1);
      expect(notices[0]?.textContent).toBe(authIssue.message);
      card.unmount();

      const prog = render(<TaskProgress activeRequestId={null} messages={[]} progress={null} runs={[authRun]} works={[work]} onStop={async () => true} onOpenRun={vi.fn()} onOpenWork={vi.fn()} />);
      expect(prog.container.querySelector(".agent-task-heading strong")).toHaveTextContent("正在核对第 1/3 镜（结果未确认）");
      expect(prog.container.textContent).not.toContain("AUTH_REQUIRED");
      prog.unmount();

      const noIssueCard = render(<RunCard run={makeUnknownRun(["running", "pending", "pending"], null)} proposals={[proposal3]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />);
      expect(noIssueCard.container.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(noIssueCard.container.querySelector('[role="status"]')).toHaveTextContent(/执行结果待核实，尚未确认成功.*请勿重复提交/);
      noIssueCard.unmount();
    });

    it.each([
      { label: "无 running 不猜首个 pending", states: ["pending", "pending", "pending"] as const, proposal: proposal3, issue: flowUnknownIssue },
      { label: "双 running 歧义保留原行为", states: ["running", "running", "pending"] as const, proposal: proposal3, issue: flowUnknownIssue },
      { label: "pending 在 running 前歧义保留原行为", states: ["pending", "running", "pending"] as const, proposal: proposal3, issue: flowUnknownIssue },
      { label: "单步运行保留原行为并直出 AUTH 原因", states: ["running"] as const, proposal: flowProposal(1), issue: authIssue },
      { label: "含失败步骤保留原行为", states: ["failed", "running", "pending"] as const, proposal: proposal3, issue: flowUnknownIssue },
    ])("$label", ({ states, proposal, issue }) => {
      const run = makeUnknownRun(states, issue, proposal);
      expect(resolveUniqueRunningUnknownVideo(run)).toBeNull();
      const card = render(<RunCard run={run} proposals={[proposal]} onCancel={vi.fn()} onOpen={vi.fn()} simulated={false} />);
      expect(card.container.querySelector(".agent-run > header > span")).toHaveTextContent("结果待核实");
      expect(card.container.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(card.container.querySelector('[role="status"]')?.textContent).toBe(issue.message);
      expect(card.container.querySelectorAll('.agent-run-operations li[data-state="unknown"]')).toHaveLength(states.length);
      card.unmount();
      expect(summarizeWorkStageStatus({ work, runs: [run], proposals: [proposal], artifacts: [], revisions: {} }).stepLabel).toBe("结果待核实（正在核对原任务，尚未确认成功）");
    });
  });
});
