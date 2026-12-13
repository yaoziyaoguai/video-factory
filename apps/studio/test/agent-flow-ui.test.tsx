import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelConnectionsPanel } from "../src/client/agent/ModelConnectionsPanel.js";
import { MediaPreview, ProposalCard, RunCard } from "../src/client/agent/ProductionCards.js";
import type {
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

const FLOW_BOOTSTRAP: Bootstrap = {
  ownerId: "local-owner",
  displayName: "创作者",
  models: [
    {
      binding: FLOW_VIDEO_BINDING,
      name: "Omni 1.2 Flash",
      connectionName: "Google Flow",
      kind: "video",
      features: ["云端浏览器", "720p", "flow_video_credits"],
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
          parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2 },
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
    expect(videoNote?.textContent).toContain("40 Flow 视频积分");
    expect(videoNote?.textContent).toContain("页面产出 2 条");
    expect(videoNote?.textContent).not.toContain("Flow Music 积分");
    expect(musicNote?.textContent).toContain("10 Flow Music 积分");
    expect(musicNote?.textContent).toContain("页面产出 1 首");
    expect(musicNote?.textContent).not.toContain("Flow 视频积分");
    const unpriced = structuredClone(proposal);
    const song = unpriced.spec.operations.find(op => op.kind === "music");
    if (song?.kind !== "music" || !song.externalQuote) throw new Error("Missing song");
    Object.assign(song.externalQuote, { credits: null, maxCredits: null, observedBalance: 30650, expiresAt: unpriced.expiresAt });
    const member = render(<ProposalCard proposal={unpriced} poolModels={FLOW_BOOTSTRAP.models} onAccept={() => {}} />);
    const note = member.container.querySelector(".agent-flow-music-quote-note");
    expect(note).toHaveTextContent("本次扣点未知");
    expect(note).toHaveTextContent("账户余额 30650");
    expect(note).not.toHaveTextContent("总价");
    expect(member.container.textContent).not.toContain("null");
    expect(member.container.textContent).toContain("目标 30 秒（可能返回完整曲目）");
    expect(screen.getByRole("button", { name: "接受音乐扣点未知并开始制作" })).toBeEnabled();
    member.unmount();
    // 纯 Flow 提案不再在首行显示误导性的 ¥0.00 人民币报价头条
    expect(container.textContent).not.toContain("估算 ¥0.00");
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
    expect(container.textContent).toContain("确认总报价 20 Flow 视频积分 · 实扣未知 · 观测余额差 -20 Flow 视频积分");
    expect(container.textContent).toContain("确认总报价 10 Flow Music 积分 · 实扣未知 · 观测余额差 -7 Flow Music 积分");
    expect(container.textContent).not.toMatch(/实扣 \d/);

    delete run.operations[1]!.usage!.flow!.creditsSpent;
    delete run.operations[1]!.usage!.observedBalanceDelta;
    const unknown = render(<RunCard run={run} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    expect(unknown.container.textContent).toContain("确认总报价 10 Flow Music 积分 · 实扣未知 · 余额差未采集");
    const music = run.operations[1]!.usage!;
    music.flow!.creditsQuoted = null;
    delete music.estimatedExternalAmount;
    music.mediaDurationMs = 169557;
    music.observedBalanceDelta = 0;
    const fullSong = render(<RunCard run={run} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    expect(fullSong.container.textContent).toContain("实际时长 169.6 秒");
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
