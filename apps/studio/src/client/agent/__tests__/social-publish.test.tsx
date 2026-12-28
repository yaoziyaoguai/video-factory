import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ArtifactRevision,
  SocialPublishDispatch,
  SocialPublishPlatformCopy,
  SocialPublishView,
} from "../../../shared/agent/generated/contracts.js";
import { FRAME_CN_PUBLISHER_CHANNEL } from "../../../shared/agent/social-publish-rules.js";
import { agentApi } from "../api.js";
import { RevisionExports } from "../RevisionExports.js";
import {
  detectPublishBridge,
  dispatchViaFrameExtension,
  dispatchViaMultiPost,
  formatPlatformCopyBundle,
  MULTIPOST_ACTION_CHECK_STATUS,
  MULTIPOST_ACTION_PUBLISH,
  MULTIPOST_ACTION_TRUST_DOMAIN,
  requestMultiPostTrustDomain,
  resetActiveBridgeListenersForTests,
} from "../social-publish-bridge.js";
import { SocialPublishDrawer } from "../SocialPublishDrawer.js";

function makePlatformCopies(): [
  SocialPublishPlatformCopy,
  SocialPublishPlatformCopy,
  SocialPublishPlatformCopy,
  SocialPublishPlatformCopy,
  SocialPublishPlatformCopy,
] {
  return [
    {
      platform: "douyin",
      enabled: true,
      title: "雾林红缆车穿行记",
      description: "二十秒看穿山雾里的红缆车。",
      tags: ["旅行短片", "雾林"],
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: 1000,
    },
    {
      platform: "weixin_channels",
      enabled: true,
      title: "雾林红缆车二十秒实录",
      description: "穿过山雾的那一刻太安静了。",
      tags: ["视频号旅行", "自然风景"],
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: 1000,
    },
    {
      platform: "xiaohongshu",
      enabled: true,
      title: "雾林里的红缆车太出片",
      description: "整理了机位与光线时间。",
      tags: ["小众旅行地", "摄影日常"],
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    {
      platform: "bilibili",
      enabled: true,
      title: "【4K短片】穿过浓雾的红色山谷缆车 20秒混剪成片",
      description: "00:00 山谷远景\n00:08 缆车穿雾",
      tags: ["旅行", "短片", "混剪"],
      declareOriginal: true,
      bilibiliTid: 21,
      posterAtMs: 1500,
    },
    {
      platform: "kuaishou",
      enabled: false,
      title: "雾林红缆车",
      description: "山谷缆车实拍混剪",
      tags: ["旅行", "风景"],
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
  ];
}

function makeSocialPublishView(overrides?: {
  finalized?: boolean;
  recentDispatches?: SocialPublishDispatch[];
}): SocialPublishView {
  return {
    draft: {
      artifactId: "art-video-1",
      revisionId: "rev-video-3",
      revisionNumber: 3,
      videoTitle: "雾林红缆车",
      blobId: "blob-video-3",
      mimeType: "video/mp4",
      sizeBytes: 12 * 1024 * 1024,
      durationMs: 20_000,
      width: 1080,
      height: 1920,
      finalized: overrides?.finalized ?? true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: makePlatformCopies(),
      updatedAt: "2026-12-27T01:00:00.000Z",
    },
    recentDispatches: overrides?.recentDispatches ?? [],
  };
}

function makeDispatch(overrides?: Partial<SocialPublishDispatch>): SocialPublishDispatch {
  return {
    dispatchId: "dsp-001",
    artifactId: "art-video-1",
    revisionId: "rev-video-3",
    mode: "prefill_review",
    scheduledPublishAt: null,
    videoUrl: "/api/agent/v1/social-publish/tickets/tkt_video_123456/video",
    videoFileName: "雾林红缆车-v3.mp4",
    mimeType: "video/mp4",
    sizeBytes: 12 * 1024 * 1024,
    ticketExpiresAt: "2026-12-27T01:15:00.000Z",
    targets: [
      {
        platform: "douyin",
        creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/upload",
        title: "雾林红缆车穿行记",
        description: "二十秒看穿山雾里的红缆车。",
        tags: ["旅行短片", "雾林"],
        declareOriginal: true,
        bilibiliTid: null,
        posterUrl: "/api/agent/v1/social-publish/tickets/tkt_poster_dy/poster",
        status: "pending",
        note: null,
        updatedAt: "2026-12-27T01:00:00.000Z",
      },
      {
        platform: "weixin_channels",
        creatorUploadUrl: "https://channels.weixin.qq.com/platform/post/create",
        title: "雾林红缆车二十秒实录",
        description: "穿过山雾的那一刻太安静了。",
        tags: ["视频号旅行", "自然风景"],
        declareOriginal: true,
        bilibiliTid: null,
        posterUrl: "/api/agent/v1/social-publish/tickets/tkt_poster_wx/poster",
        status: "pending",
        note: null,
        updatedAt: "2026-12-27T01:00:00.000Z",
      },
    ],
    createdAt: "2026-12-27T01:00:00.000Z",
    ...overrides,
  };
}

function makeVideoRevision(overrides?: Partial<ArtifactRevision>): ArtifactRevision {
  return {
    artifactId: "art-video-1",
    revisionId: "rev-video-3",
    revisionNumber: 3,
    baseRevisionId: "rev-video-2",
    requestId: null,
    runId: "run-render-3",
    digest: "c".repeat(64),
    createdAt: "2026-12-27T01:00:00.000Z",
    content: {
      format: "media",
      mimeType: "video/mp4",
      blobId: "blob-video-3",
      durationMs: 20_000,
    },
    ...overrides,
  };
}

/** 在 jsdom 中模拟同源 window.postMessage 扩展侧回包（保留 event.source === window 与同源 origin）。 */
function dispatchWindowExtensionMessage(data: unknown, origin = window.location.origin, source: Window | null = window) {
  const event = new MessageEvent("message", {
    data,
    origin,
    source,
  });
  window.dispatchEvent(event);
}

describe("0.1.70 国内五平台一键分发抽屉与双模扩展桥接", () => {
  const activeListeners: Array<(event: MessageEvent) => void> = [];

  function installMockExtensionResponder(handler: (data: Record<string, unknown>) => void) {
    const listener = (event: MessageEvent) => {
      if (!event.data || typeof event.data !== "object") return;
      handler(event.data as Record<string, unknown>);
    };
    window.addEventListener("message", listener);
    activeListeners.push(listener);
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    resetActiveBridgeListenersForTests();
    for (const listener of activeListeners.splice(0)) {
      window.removeEventListener("message", listener);
    }
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("api.ts 四个国内分发 HTTP 方法命中契约端点并按读写语义附带 studio 安全头", async () => {
    const view = makeSocialPublishView();
    const dispatch = makeDispatch();
    const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        calls.push({ url, method, headers, body });

        if (url.endsWith("/social-publish") && method === "GET") {
          return new Response(JSON.stringify(view), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/social-publish/draft") && method === "POST") {
          return new Response(JSON.stringify(view), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/social-publish/dispatches") && method === "POST") {
          return new Response(JSON.stringify(dispatch), { status: 201, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/social-publish/dispatches/dsp-001/receipts") && method === "POST") {
          return new Response(JSON.stringify(dispatch), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    await agentApi.getSocialPublishView("art-video-1", "rev-video-3");
    await agentApi.saveSocialPublishDraft("art-video-1", "rev-video-3", {
      commandId: "cmd-draft-1",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: makePlatformCopies(),
    });
    await agentApi.createSocialPublishDispatch("art-video-1", "rev-video-3", {
      commandId: "cmd-disp-1",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: makePlatformCopies(),
    });
    await agentApi.recordSocialPublishReceipt("dsp-001", {
      commandId: "cmd-rcpt-1",
      platform: "douyin",
      status: "prefilled",
      note: "已填入抖音投稿页",
    });

    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      "GET /api/agent/v1/artifacts/art-video-1/revisions/rev-video-3/social-publish",
      "POST /api/agent/v1/artifacts/art-video-1/revisions/rev-video-3/social-publish/draft",
      "POST /api/agent/v1/artifacts/art-video-1/revisions/rev-video-3/social-publish/dispatches",
      "POST /api/agent/v1/social-publish/dispatches/dsp-001/receipts",
    ]);
    expect(calls[0]!.headers.get("x-video-factory-request")).toBeNull();
    expect(calls[1]!.headers.get("x-video-factory-request")).toBe("studio");
    expect(calls[2]!.headers.get("x-video-factory-request")).toBe("studio");
    expect(calls[3]!.headers.get("x-video-factory-request")).toBe("studio");
  });

  it("RevisionExports 仅对未归档 video/* 修订展示「国内分发」，并用 Portal 挂载对话框且不破坏既有下载链接", async () => {
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());

    // 1. 音频与已归档视频不显示「国内分发」
    const audioRevision = makeVideoRevision({
      content: { format: "media", mimeType: "audio/wav", blobId: "blob-audio-1", durationMs: 5000 },
    });
    const archivedVideo = makeVideoRevision({ archivedAt: "2026-12-20T00:00:00.000Z" });

    const { rerender } = render(<RevisionExports revision={audioRevision} />);
    expect(screen.getByRole("link", { name: "下载文件" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "国内分发" })).toBeNull();

    rerender(<RevisionExports revision={archivedVideo} finalized />);
    expect(screen.queryByRole("button", { name: "国内分发" })).toBeNull();

    // 2. 未定稿无工程简单视频保留「下载文件」精确链接名，同时提供「国内分发」
    const rawClip = makeVideoRevision({ runId: null });
    rerender(<RevisionExports revision={rawClip} />);
    expect(screen.getByRole("link", { name: "下载文件" })).toHaveAttribute(
      "href",
      "/api/agent/v1/blobs/blob-video-3/content?download=1",
    );
    expect(screen.getByRole("button", { name: "国内分发" })).toBeInTheDocument();

    // 3. 审片舞台 hideDirectDownload=true 时仍显示「国内分发」并支持 Portal 打开与 Escape 关闭
    rerender(<RevisionExports title="雾林红缆车" revision={makeVideoRevision()} finalized hideDirectDownload />);
    const trigger = screen.getByRole("button", { name: "国内分发" });
    await userEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "雾林红缆车" });
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(within(dialog).getByText("已定稿版本")).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("桥接模式 1（Frame CN Publisher）：优先探测、绝对票据 URL 转换、TARGET_PROGRESS 实时回调与并发去重落库", async () => {
    let capturedDispatchPayload: Record<string, unknown> | null = null;
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension") {
        if (data.type === "PING") {
          // 先注入一条跨源伪造消息，确认桥接器严格拦截非同源消息
          dispatchWindowExtensionMessage(
            {
              channel: FRAME_CN_PUBLISHER_CHANNEL,
              direction: "from-extension",
              type: "PONG",
              requestId: data.requestId,
              version: "9.9.9-spoofed",
              capabilities: [],
            },
            "https://evil.example.com",
          );
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "PONG",
            requestId: data.requestId,
            version: "1.0.0",
            capabilities: ["douyin", "weixin_channels"],
          });
        } else if (data.type === "DISPATCH") {
          capturedDispatchPayload = data.payload as Record<string, unknown>;
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: (data.payload as { dispatchId: string }).dispatchId,
            ok: true,
          });
        }
      }
    });

    const detected = await detectPublishBridge(100);
    expect(detected).toEqual({
      kind: "frame-extension",
      version: "1.0.0",
      capabilities: ["douyin", "weixin_channels"],
      multipostTrusted: false,
    });

    const baseDispatch = makeDispatch();
    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockImplementation(async (_id, input) => ({
      ...baseDispatch,
      targets: [
        ...baseDispatch.targets.map(t =>
          t.platform === input.platform ? { ...t, status: input.status, note: input.note } : t,
        ),
      ] as SocialPublishDispatch["targets"],
    }));

    const progressEvents: Array<{ platform: string; status: string; note: string | null; synced: boolean }> = [];
    const handle = await dispatchViaFrameExtension(baseDispatch, progress => {
      progressEvents.push({
        platform: progress.platform,
        status: progress.status,
        note: progress.note,
        synced: Boolean(progress.syncedDispatch),
      });
    });

    // 验证相对票据路径已转为带 origin 的完整绝对 URL
    expect(capturedDispatchPayload).toBeTruthy();
    expect(capturedDispatchPayload!.videoUrl).toBe(
      `${window.location.origin}/api/agent/v1/social-publish/tickets/tkt_video_123456/video`,
    );
    const sentTargets = capturedDispatchPayload!.targets as Array<{ posterUrl: string }>;
    expect(sentTargets[0]!.posterUrl).toBe(
      `${window.location.origin}/api/agent/v1/social-publish/tickets/tkt_poster_dy/poster`,
    );

    // 推送进度帧，并连续发送两条完全重复的状态帧测试并发去重
    act(() => {
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        platform: "douyin",
        status: "uploading",
        note: "正在注入视频字节流",
      });
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        platform: "douyin",
        status: "uploading",
        note: "正在注入视频字节流",
      });
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        platform: "douyin",
        status: "prefilled",
        note: "已填入抖音投稿表单，等待人工点击发布",
      });
    });

    await handle.flushReceipts();
    expect(receiptSpy).toHaveBeenCalledTimes(2);
    expect(receiptSpy.mock.calls[0]![1]).toMatchObject({
      platform: "douyin",
      status: "uploading",
      note: "正在注入视频字节流",
    });
    expect(receiptSpy.mock.calls[1]![1]).toMatchObject({
      platform: "douyin",
      status: "prefilled",
      note: "已填入抖音投稿表单，等待人工点击发布",
    });

    // 解除订阅后不再处理新消息
    handle.unsubscribe();
    act(() => {
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        platform: "douyin",
        status: "submitted",
        note: "不应在退订后触发",
      });
    });
    await handle.flushReceipts();
    expect(receiptSpy).toHaveBeenCalledTimes(2);
  });

  it("桥接模式 2（MultiPost）：探测降级、域名信任请求、逐平台独立拆分投递与 prefill_review 防直发保护", async () => {
    const publishedRequests: Array<Record<string, unknown>> = [];

    installMockExtensionResponder(data => {
      if (data.type !== "request") return;
      if (data.action === MULTIPOST_ACTION_CHECK_STATUS) {
        dispatchWindowExtensionMessage({
          type: "response",
          traceId: data.traceId,
          action: MULTIPOST_ACTION_CHECK_STATUS,
          code: 0,
          data: { version: "2.4.0", trusted: false },
        });
      } else if (data.action === MULTIPOST_ACTION_TRUST_DOMAIN) {
        dispatchWindowExtensionMessage({
          type: "response",
          traceId: data.traceId,
          action: MULTIPOST_ACTION_TRUST_DOMAIN,
          code: 0,
          data: { trusted: true },
        });
      } else if (data.action === MULTIPOST_ACTION_PUBLISH) {
        publishedRequests.push(data.data as Record<string, unknown>);
        dispatchWindowExtensionMessage({
          type: "response",
          traceId: data.traceId,
          action: MULTIPOST_ACTION_PUBLISH,
          code: 0,
          data: { ok: true },
        });
      }
    });

    const detected = await detectPublishBridge(80);
    expect(detected).toEqual({
      kind: "multipost",
      version: "2.4.0",
      capabilities: [],
      multipostTrusted: false,
    });

    const trustResult = await requestMultiPostTrustDomain(500);
    expect(trustResult).toEqual({ trusted: true, message: null });

    const scheduledIso = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
    const prefillScheduledDispatch = makeDispatch({
      mode: "prefill_review",
      scheduledPublishAt: scheduledIso,
    });

    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(prefillScheduledDispatch);

    await dispatchViaMultiPost(prefillScheduledDispatch);

    // 两个启用平台必须拆分为 2 条独立的 MULTIPOST_EXTENSION_PUBLISH 请求
    expect(publishedRequests).toHaveLength(2);
    expect(publishedRequests[0]!.platforms).toEqual([
      {
        name: "VIDEO_DOUYIN",
        injectUrl: "https://creator.douyin.com/creator-micro/content/upload",
        extraConfig: {},
      },
    ]);
    expect(publishedRequests[1]!.platforms).toEqual([
      {
        name: "VIDEO_WEIXINCHANNEL",
        injectUrl: "https://channels.weixin.qq.com/platform/post/create",
        extraConfig: {},
      },
    ]);

    // prefill_review 模式下严禁向 MultiPost 传 scheduledPublishTime 且 isAutoPublish 必为 false
    for (const req of publishedRequests) {
      expect(req.isAutoPublish).toBe(false);
      expect("scheduledPublishTime" in req).toBe(false);
    }
    // 回执 note 中如实提示用户需手动勾选定时时间
    expect(receiptSpy).toHaveBeenCalledTimes(2);
    expect(receiptSpy.mock.calls[0]![1].note).toContain("未自动传入定时时间");

    // auto_submit 且无定时发布时 isAutoPublish 为 true
    publishedRequests.length = 0;
    await dispatchViaMultiPost(makeDispatch({ mode: "auto_submit", scheduledPublishAt: null }));
    expect(publishedRequests[0]!.isAutoPublish).toBe(true);
  });

  it("SocialPublishDrawer 全链路交互：视频号短标题整形、标签去 # 与上限、B站分区、定时窗口校验、草稿保存与显式外发推送", async () => {
    const initialView = makeSocialPublishView({ finalized: false });
    const getViewSpy = vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(initialView);
    const saveDraftSpy = vi.spyOn(agentApi, "saveSocialPublishDraft").mockImplementation(async (_a, _r, input) => ({
      ...initialView,
      draft: {
        ...initialView.draft,
        mode: input.mode,
        scheduledPublishAt: input.scheduledPublishAt,
        platforms: input.resetToGenerated ? makePlatformCopies() : input.platforms,
      },
    }));
    const createDispatchSpy = vi.spyOn(agentApi, "createSocialPublishDispatch").mockResolvedValue(makeDispatch());
    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockImplementation(async (_id, input) => {
      const base = makeDispatch();
      return {
        ...base,
        targets: base.targets.map(t =>
          t.platform === input.platform ? { ...t, status: input.status, note: input.note } : t,
        ) as SocialPublishDispatch["targets"],
      };
    });

    const writeTextSpy = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    let extensionConnected = false;
    installMockExtensionResponder(data => {
      if (!extensionConnected) return;
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension") {
        if (data.type === "PING") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "PONG",
            requestId: data.requestId,
            version: "1.0.0",
            capabilities: ["douyin", "weixin_channels"],
          });
        } else if (data.type === "DISPATCH") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: "dsp-001",
            ok: true,
          });
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "TARGET_PROGRESS",
            dispatchId: "dsp-001",
            platform: "weixin_channels",
            status: "prefilled",
            note: "视频号短标题与视频已填妥，请核对发表",
          });
        }
      }
    });

    const onClose = vi.fn();
    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={onClose}
      />,
    );

    expect(await screen.findByText("草稿版本 · 尚未定稿入库")).toBeInTheDocument();
    expect(getViewSpy).toHaveBeenCalledTimes(1);

    // 1. 草稿即时渲染零阻塞，未装扩展时展示安装说明，主按钮如实显示「生成投递单并手动打开后台」
    expect(await screen.findByRole("button", { name: "生成投递单并手动打开后台" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: /未检测到扩展/ }));
    expect(screen.getByText(/extensions\/frame-cn-publisher/)).toBeInTheDocument();
    // 等待初次扩展后台探测收尾，以便后续点击「重新检测」稳定可点
    await screen.findByRole("button", { name: "重新检测" });

    // 2. 切到微信视频号 Tab，输入违规短标题后 Tab 出现校验圆点并拦截推送，点击一键整形立即恢复合规
    const wxTab = screen.getByRole("tab", { name: /微信视频号/ });
    await userEvent.click(wxTab);
    const wxTitleInput = screen.getByLabelText("微信视频号标题");
    await userEvent.clear(wxTitleInput);
    await userEvent.type(wxTitleInput, "太短！");
    expect(wxTab).toHaveAttribute("data-invalid", "true");
    expect(screen.getByText(/微信视频号短标题需为 6–16 个字/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /一键整形为 6–16 字合规短标题/ }));
    expect(wxTab).toHaveAttribute("data-invalid", "false");
    const normalizedVal = (wxTitleInput as HTMLInputElement).value;
    expect([...normalizedVal].length).toBeGreaterThanOrEqual(6);
    expect([...normalizedVal].length).toBeLessThanOrEqual(16);

    // 3. 话题标签输入自动去 # 号，支持逗号/回车添加
    const tagInput = screen.getByLabelText("添加话题标签");
    await userEvent.type(tagInput, "#航拍实录,");
    expect(screen.getByText("#航拍实录")).toBeInTheDocument();
    expect(formatPlatformCopyBundle({ title: "标题", description: "描述", tags: ["#航拍实录"] })).toBe(
      "标题\n\n描述\n\n#航拍实录",
    );

    // 一键复制本平台完整文案
    await userEvent.click(screen.getByRole("button", { name: "一键复制本平台完整文案" }));
    expect(writeTextSpy).toHaveBeenCalledTimes(1);
    expect(writeTextSpy.mock.calls[0]![0]).toContain("#航拍实录");

    // 4. 切换到 B站 Tab 修改分区与自定义封面秒数，实时更新封面预览 URL
    await userEvent.click(screen.getByRole("tab", { name: /哔哩哔哩/ }));
    await userEvent.selectOptions(screen.getByLabelText("B站投稿分区"), "230");
    const secInput = screen.getByLabelText("封面关键帧秒数");
    fireEvent.change(secInput, { target: { value: "2.5" } });
    expect(screen.getByAltText("哔哩哔哩封面预览")).toHaveAttribute(
      "src",
      "/api/agent/v1/blobs/blob-video-3/poster?atMs=2500",
    );

    // 5. 官方定时发布：开启后默认填入 +3h 合规时间；改为 30 分钟后立即报提前 2 小时错误
    await userEvent.click(screen.getByRole("checkbox", { name: /官方定时发布/ }));
    const dtInput = screen.getByLabelText("定时发布时间");
    expect((dtInput as HTMLInputElement).value).not.toBe("");
    const tooSoon = new Date(Date.now() + 30 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const tooSoonStr = `${tooSoon.getFullYear()}-${pad(tooSoon.getMonth() + 1)}-${pad(tooSoon.getDate())}T${pad(tooSoon.getHours())}:${pad(tooSoon.getMinutes())}`;
    fireEvent.change(dtInput, { target: { value: tooSoonStr } });
    expect(screen.getByText("国内各平台定时发布需至少提前 2 小时。")).toBeInTheDocument();

    // 关闭定时发布后保存草稿与恢复智能初稿
    await userEvent.click(screen.getByRole("checkbox", { name: /官方定时发布/ }));
    await userEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(await screen.findByText("五平台分发草稿已保存。")).toBeInTheDocument();
    expect(saveDraftSpy).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "恢复智能初稿" }));
    expect(await screen.findByText("已恢复服务端智能初稿。")).toBeInTheDocument();
    expect(saveDraftSpy).toHaveBeenLastCalledWith(
      "art-video-1",
      "rev-video-3",
      expect.objectContaining({ resetToGenerated: true }),
    );

    // 6. 未装扩展时勾选确认并生成手动投递单：如实提示手动粘贴，不伪造已自动填表
    await userEvent.click(screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ }));
    await userEvent.click(screen.getByRole("button", { name: "生成投递单并手动打开后台" }));
    expect(await screen.findByText(/当前未连接浏览器扩展/)).toBeInTheDocument();
    expect(screen.getAllByText("等待打开")).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "复制标题+正文+#话题" })).toHaveLength(2);

    // 7. 模拟用户刚加载好 Frame 国内分发扩展并点击「重新检测」
    extensionConnected = true;
    await userEvent.click(screen.getByRole("button", { name: "重新检测" }));
    expect(await screen.findByText(/已连接 Frame 国内分发扩展 v1\.0\.0/)).toBeInTheDocument();

    // 主按钮切换为「一键推送到 4 个平台」
    const pushBtn = screen.getByRole("button", { name: "一键推送到 4 个平台" });
    expect(pushBtn).not.toBeDisabled();

    await userEvent.click(pushBtn);

    expect(createDispatchSpy).toHaveBeenCalledWith(
      "art-video-1",
      "rev-video-3",
      expect.objectContaining({
        confirmExternalPublish: true,
        mode: "prefill_review",
      }),
    );
    expect(await screen.findByText("已填妥待核对")).toBeInTheDocument();
    expect(screen.getByText("视频号短标题与视频已填妥，请核对发表")).toBeInTheDocument();
    await waitFor(() => expect(receiptSpy).toHaveBeenCalledTimes(1));
  });

  it("审计回归 [P1-3]：MultiPost 无 code 错误回包严禁误判成功、content 不重复拼接 #标签、未信任域名门控禁用推送", async () => {
    let allowTrust = false;
    const publishedPayloads: Array<Record<string, unknown>> = [];

    installMockExtensionResponder(data => {
      if (data.type !== "request") return;
      if (data.action === MULTIPOST_ACTION_CHECK_STATUS) {
        // 无 code 字段、仅含 error: "Untrusted"
        dispatchWindowExtensionMessage({
          type: "response",
          traceId: data.traceId,
          error: "Untrusted",
        });
      } else if (data.action === MULTIPOST_ACTION_TRUST_DOMAIN) {
        if (!allowTrust) {
          dispatchWindowExtensionMessage({
            type: "response",
            traceId: data.traceId,
            error: "Untrusted",
          });
        } else {
          dispatchWindowExtensionMessage({
            type: "response",
            traceId: data.traceId,
            code: 0,
            data: { trusted: true },
          });
        }
      } else if (data.action === MULTIPOST_ACTION_PUBLISH) {
        publishedPayloads.push(data.data as Record<string, unknown>);
        if (!allowTrust) {
          dispatchWindowExtensionMessage({
            type: "response",
            traceId: data.traceId,
            error: "Untrusted",
          });
        } else {
          dispatchWindowExtensionMessage({
            type: "response",
            traceId: data.traceId,
            ok: true,
          });
        }
      }
    });

    // 1. 无 code 字段的 error: "Untrusted" 严禁在探测、信任授权与发布中误判为成功
    const detected = await detectPublishBridge(80);
    expect(detected.kind).toBe("multipost");
    expect(detected.multipostTrusted).toBe(false);

    const deniedTrust = await requestMultiPostTrustDomain(200);
    expect(deniedTrust).toEqual({ trusted: false, message: "Untrusted" });

    const singleDispatch = makeDispatch({ targets: [makeDispatch().targets[0]!] });
    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(singleDispatch);
    await dispatchViaMultiPost(singleDispatch);
    expect(receiptSpy).toHaveBeenCalledWith(
      "dsp-001",
      expect.objectContaining({
        platform: "douyin",
        status: "failed",
        note: "MultiPost 投递失败：Untrusted",
      }),
    );

    // 验证发送给 MultiPost 的 data.content 仅为纯描述，不拼接 #标签 造成双倍标签
    const innerData = publishedPayloads[0]!.data as { content: string; tags: string[] };
    expect(innerData.content).toBe("二十秒看穿山雾里的红缆车。");
    expect(innerData.content).not.toContain("#");
    expect(innerData.tags).toEqual(["旅行短片", "雾林"]);

    // 2. 抽屉 UI 未信任门控：即使勾选确认外发，主按钮仍禁用并提示先授权信任域名
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText(/已连接 MultiPost（待信任当前域名）/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ }));
    const gatedBtn = screen.getByRole("button", { name: "请先授权信任域名后推送" });
    expect(gatedBtn).toBeDisabled();

    // 允许信任后点击「授权信任当前域名」，主按钮解锁为「一键推送到 4 个平台」
    allowTrust = true;
    await userEvent.click(screen.getByRole("button", { name: "授权信任当前域名" }));
    expect(await screen.findByRole("button", { name: "一键推送到 4 个平台" })).not.toBeDisabled();
  });

  it("审计回归 [P1-4, P1-5, P2-5, P2-6]：79 字末尾空格自动 trim、durationMs 为 null 禁用自定义封面、北京时间预览与实时定时复核", async () => {
    const baseView = makeSocialPublishView();
    const viewWithoutDuration: SocialPublishView = {
      ...baseView,
      draft: {
        ...baseView.draft,
        durationMs: null,
      },
    };

    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(viewWithoutDuration);
    const saveDraftSpy = vi.spyOn(agentApi, "saveSocialPublishDraft").mockImplementation(async (_a, _r, input) => ({
      ...viewWithoutDuration,
      draft: {
        ...viewWithoutDuration.draft,
        scheduledPublishAt: input.scheduledPublishAt,
        platforms: input.platforms,
      },
    }));

    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    // 1. durationMs === null 时自定义秒数按钮禁用，提示默认首帧封面且 img src 不带 ?atMs
    expect(await screen.findByText("当前成片无可用时长信息，使用默认首帧封面")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "自定义秒数" })).toBeDisabled();
    expect(screen.getByAltText("抖音封面预览")).toHaveAttribute(
      "src",
      "/api/agent/v1/blobs/blob-video-3/poster",
    );

    // 2. 切到 B站输入 79 字 + 末尾 2 空格（总长 81 > maxLength 80），保存草稿时自动 trim 为 79 字提交
    await userEvent.click(screen.getByRole("tab", { name: /哔哩哔哩/ }));
    const biliTitleInput = screen.getByLabelText("哔哩哔哩标题");
    const title79WithSpaces = `${"雾".repeat(79)}  `;
    fireEvent.change(biliTitleInput, { target: { value: title79WithSpaces } });
    expect(screen.getByText("79 / 80")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(await screen.findByText("五平台分发草稿已保存。")).toBeInTheDocument();
    const submittedBili = saveDraftSpy.mock.calls[0]![2].platforms.find(p => p.platform === "bilibili")!;
    expect(submittedBili.title).toBe("雾".repeat(79));
    expect(submittedBili.title.length).toBe(79);

    // 3. 开启定时发布展示北京时间（UTC+8），且若提交瞬间时钟推进跨过 +2h 临界线会被现场拦截
    await userEvent.click(screen.getByRole("checkbox", { name: /官方定时发布/ }));
    expect(screen.getByText(/北京时间（UTC\+8）：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)).toBeInTheDocument();

    const futureNow = Date.now() + 2 * 60 * 60 * 1000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(futureNow);
    await userEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("国内各平台定时发布需至少提前 2 小时。");
    expect(saveDraftSpy).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
  });

  it("审计回归 [P1-6]：推送后立即关闭抽屉不中断后台 TARGET_PROGRESS 落库，且超 600 字 note 安全截断至 <= 500 字", async () => {
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension") {
        if (data.type === "PING") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "PONG",
            requestId: data.requestId,
            version: "1.0.0",
            capabilities: ["douyin", "weixin_channels"],
          });
        } else if (data.type === "DISPATCH") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: "dsp-001",
            ok: true,
          });
        }
      }
    });

    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    vi.spyOn(agentApi, "createSocialPublishDispatch").mockResolvedValue(makeDispatch());
    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(makeDispatch());

    const { unmount } = render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    const pushBtn = await screen.findByRole("button", { name: "一键推送到 4 个平台" });
    await userEvent.click(screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ }));
    await userEvent.click(pushBtn);
    await screen.findByText(/已向 Frame 国内分发扩展投递 2 个平台任务/);

    // 用户发起推送后立即关闭抽屉（组件卸载）
    unmount();

    // 抽屉关闭后扩展陆续发回超 600 字报错说明与视频号预填完成进度
    const hugeNote = `异常堆栈：${"超长日志片段".repeat(110)}`; // > 660 字
    act(() => {
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        platform: "douyin",
        status: "failed",
        note: hugeNote,
      });
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        platform: "weixin_channels",
        status: "prefilled",
        note: "抽屉关闭后后台仍成功落库视频号预填状态",
      });
    });

    await waitFor(() => expect(receiptSpy).toHaveBeenCalledTimes(2));
    const firstNote = receiptSpy.mock.calls[0]![1].note!;
    expect([...firstNote].length).toBeLessThanOrEqual(500);
    expect(firstNote.length).toBeLessThanOrEqual(500);
    expect(receiptSpy.mock.calls[1]![1]).toMatchObject({
      platform: "weixin_channels",
      status: "prefilled",
      note: "抽屉关闭后后台仍成功落库视频号预填状态",
    });
  });

  it("审计回归 [P1-10]：抽屉打开聚焦内部、Tab/Shift+Tab 首尾焦点陷阱循环、Tablist 方向键与 ARIA 关联、捕获阶段 Escape 关闭归还焦点", async () => {
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());

    // 在页面外部放置一个普通工作台按钮，检验焦点绝不会逃逸到抽屉之外
    render(
      <div>
        <button type="button">背景工作台按钮</button>
        <RevisionExports title="雾林红缆车" revision={makeVideoRevision()} finalized hideDirectDownload />
      </div>,
    );

    const triggerBtn = screen.getByRole("button", { name: "国内分发" });
    await userEvent.click(triggerBtn);

    const dialog = await screen.findByRole("dialog", { name: "雾林红缆车" });
    await within(dialog).findByRole("button", { name: "生成投递单并手动打开后台" });

    // 1. 打开抽屉后焦点在抽屉内部的关闭按钮上
    const closeBtn = within(dialog).getByRole("button", { name: "关闭国内分发面板" });
    const cancelBtn = within(dialog).getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(closeBtn);

    // 2. Shift+Tab 从首个可聚焦控件跳到抽屉末尾「取消」按钮，再按 Tab 循环回到首个「关闭国内分发面板」按钮
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(cancelBtn);
    await userEvent.tab();
    expect(document.activeElement).toBe(closeBtn);

    // 3. Tablist ARIA 关联（id / aria-controls / aria-labelledby）与 ArrowRight / ArrowLeft 键盘切换
    const douyinTab = within(dialog).getByRole("tab", { name: /抖音/ });
    const panel = within(dialog).getByRole("tabpanel");
    expect(douyinTab.getAttribute("aria-controls")).toBe(panel.getAttribute("id"));
    expect(panel.getAttribute("aria-labelledby")).toBe(douyinTab.getAttribute("id"));

    douyinTab.focus();
    await userEvent.keyboard("{ArrowRight}");
    const wxTab = within(dialog).getByRole("tab", { name: /微信视频号/ });
    expect(wxTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(wxTab);

    await userEvent.keyboard("{ArrowLeft}");
    expect(douyinTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(douyinTab);

    // 4. 捕获阶段 Escape 拦截（阻止事件向父层传播）关闭抽屉并将焦点归还触发按钮
    const bubbleEscapeSpy = vi.fn();
    window.addEventListener("keydown", bubbleEscapeSpy, false);
    try {
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(bubbleEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(triggerBtn);
    } finally {
      window.removeEventListener("keydown", bubbleEscapeSpy, false);
    }
  });
});
