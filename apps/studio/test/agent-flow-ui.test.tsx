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
    expect(videoNote?.textContent).toContain("40 flow_video_credits");
    expect(videoNote?.textContent).toContain("页面产出 2 条");
    expect(videoNote?.textContent).not.toContain("flow_music_credits");
    expect(musicNote?.textContent).toContain("10 flow_music_credits");
    expect(musicNote?.textContent).toContain("页面产出 1 首");
    expect(musicNote?.textContent).not.toContain("flow_video_credits");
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
    expect(container.textContent).toContain("确认总报价 20 flow_video_credits · 实扣未知 · 观测余额差 -20");
    expect(container.textContent).toContain("确认总报价 10 flow_music_credits · 实扣未知 · 观测余额差 -7");
    expect(container.textContent).not.toMatch(/实扣 \d/);

    delete run.operations[1]!.usage!.flow!.creditsSpent;
    const unknown = render(<RunCard run={run} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    expect(unknown.container.textContent).toContain("确认总报价 10 flow_music_credits · 实扣未知 · 观测余额差 -7");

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
