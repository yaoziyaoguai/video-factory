import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelConnectionsPanel } from "../src/client/agent/ModelConnectionsPanel.js";
import { MediaPreview, ProposalCard, RunCard } from "../src/client/agent/ProductionCards.js";
import type {
  ArtifactRevision,
  Bootstrap,
  ModelBinding,
  ProductionSpec,
  Proposal,
  ProviderConnectionSettings,
  Run,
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
      media: { format: "media", blobId: `blob-${i + 1}`, mimeType: "video/mp4", durationMs: 15040 },
      usage: { externalUnit: "flow_video_credits", resolution: "1080p", width: 1920, height: 1080, mediaDurationMs: 15000 },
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
    run.operations[1]!.usage = { externalUnit: "flow_video_credits", width: 720, height: 1280, resolution: "720p", mediaDurationMs: 15040 };
    const card = render(<RunCard run={run} proposals={[proposal]} revisions={revisions} onCancel={vi.fn()} onOpen={onOpen} simulated={false} />);
    expect(screen.getByText("生成 2 条原片 · 每条 15 秒")).toBeVisible();
    expect(screen.getByText("看完原片后，告诉我怎么剪或合并")).toBeVisible();
    expect(card.container).not.toHaveTextContent(/成片|合成|进行中|后台制作中|等待中/);
    expect(screen.queryByRole("button", { name: "停止制作" })).toBeNull();
    const steps = card.container.querySelectorAll(".agent-run-operations li");
    expect(steps[0]).toHaveTextContent("原片 1 · 实际 15 秒 · 1080p（1920×1080）");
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
});
