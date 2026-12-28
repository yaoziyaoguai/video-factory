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
import { AgentApiError, agentApi } from "../api.js";
import { RevisionExports } from "../RevisionExports.js";
import {
  BRIDGE_TIMEOUT_UNKNOWN_MESSAGE,
  BRIDGE_TOKEN_PATTERN,
  detectPublishBridge,
  dispatchViaFrameExtension,
  dispatchViaMultiPost,
  formatPlatformCopyBundle,
  FRAME_EXTENSION_REQUIRED_AUTO_SUBMIT_CAPABILITIES,
  FrameExtensionTimeoutError,
  generateBridgeToken,
  MULTIPOST_ACTION_CHECK_STATUS,
  MULTIPOST_ACTION_PUBLISH,
  MULTIPOST_ACTION_TRUST_DOMAIN,
  requestMultiPostTrustDomain,
  resetActiveBridgeListenersForTests,
} from "../social-publish-bridge.js";
import {
  beijingDatetimeLocalToIso,
  isoToBeijingDatetimeLocal,
  SocialPublishDrawer,
} from "../SocialPublishDrawer.js";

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
  mode?: SocialPublishView["draft"]["mode"];
  scheduledPublishAt?: string | null;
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
      mode: overrides?.mode ?? "prefill_review",
      scheduledPublishAt: overrides?.scheduledPublishAt ?? null,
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

  it("桥接模式 1（Frame CN Publisher）：优先探测、绝对票据 URL 转换、bridgeToken 校验、TARGET_PROGRESS 实时回调与并发去重落库", async () => {
    let capturedDispatchPayload: Record<string, unknown> | null = null;
    let capturedBridgeToken: string | null = null;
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
          capturedBridgeToken = typeof data.bridgeToken === "string" ? data.bridgeToken : null;
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: (data.payload as { dispatchId: string }).dispatchId,
            bridgeToken: capturedBridgeToken,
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
      autoSubmitSupported: false,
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

    // 验证顶层 bridgeToken 满足 24 字节 base64url 规范且相对票据路径已转为带 origin 的完整绝对 URL
    expect(capturedBridgeToken).toBeTruthy();
    expect(capturedBridgeToken!).toMatch(BRIDGE_TOKEN_PATTERN);
    expect(capturedDispatchPayload).toBeTruthy();
    expect(capturedDispatchPayload!.videoUrl).toBe(
      `${window.location.origin}/api/agent/v1/social-publish/tickets/tkt_video_123456/video`,
    );
    const sentTargets = capturedDispatchPayload!.targets as Array<{ posterUrl: string }>;
    expect(sentTargets[0]!.posterUrl).toBe(
      `${window.location.origin}/api/agent/v1/social-publish/tickets/tkt_poster_dy/poster`,
    );

    // 缺失或伪造 bridgeToken 的 TARGET_PROGRESS 必须被严格丢弃，既不触发回调也不写回执
    act(() => {
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        platform: "douyin",
        status: "submitted",
        note: "缺失 bridgeToken 应丢弃",
      });
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        bridgeToken: "forged-invalid-bridge-token-0000",
        platform: "douyin",
        status: "submitted",
        note: "错误 bridgeToken 应丢弃",
      });
    });
    await handle.flushReceipts();
    expect(progressEvents).toHaveLength(0);
    expect(receiptSpy).toHaveBeenCalledTimes(0);

    // 推送合法 bridgeToken 的进度帧，并连续发送两条完全重复的状态帧测试并发去重
    act(() => {
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        bridgeToken: capturedBridgeToken,
        platform: "douyin",
        status: "uploading",
        note: "正在注入视频字节流",
      });
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        bridgeToken: capturedBridgeToken,
        platform: "douyin",
        status: "uploading",
        note: "正在注入视频字节流",
      });
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        bridgeToken: capturedBridgeToken,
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
        bridgeToken: capturedBridgeToken,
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
      autoSubmitSupported: false,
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

    // F02：即使传入 dispatch.mode === "auto_submit"，MultiPost 也必须强制限制为 prefill_review（isAutoPublish: false 且不传定时时间）
    publishedRequests.length = 0;
    await dispatchViaMultiPost(makeDispatch({ mode: "auto_submit", scheduledPublishAt: scheduledIso }));
    expect(publishedRequests[0]!.isAutoPublish).toBe(false);
    expect("scheduledPublishTime" in publishedRequests[0]!).toBe(false);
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
          const bridgeToken = data.bridgeToken;
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: "dsp-001",
            bridgeToken,
            ok: true,
          });
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "TARGET_PROGRESS",
            dispatchId: "dsp-001",
            bridgeToken,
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

    // 5. 官方定时发布：开启后默认填入 +3h 合规北京时间；改为 30 分钟后立即报提前 2 小时错误
    await userEvent.click(screen.getByRole("checkbox", { name: /官方定时发布/ }));
    const dtInput = screen.getByLabelText("定时发布时间（北京时间 UTC+8）");
    expect((dtInput as HTMLInputElement).value).not.toBe("");
    const tooSoonStr = isoToBeijingDatetimeLocal(new Date(Date.now() + 30 * 60 * 1000).toISOString());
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

    // 6. 未装扩展时勾选确认并生成手动投递单：如实提示手动粘贴，投递后自动复位确认勾选
    const confirmCheckbox = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });
    await userEvent.click(confirmCheckbox);
    await userEvent.click(screen.getByRole("button", { name: "生成投递单并手动打开后台" }));
    expect(await screen.findByText(/当前未连接浏览器扩展/)).toBeInTheDocument();
    expect(confirmCheckbox).not.toBeChecked();
    expect(screen.getAllByText("等待打开")).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "复制标题+正文+#话题" })).toHaveLength(2);

    // 7. 模拟用户刚加载好 Frame 国内分发扩展并点击「重新检测」
    extensionConnected = true;
    await userEvent.click(screen.getByRole("button", { name: "重新检测" }));
    expect(await screen.findByText(/已连接 Frame 国内分发扩展 v1\.0\.0/)).toBeInTheDocument();

    // P1-6：投递一次后确认勾选已复位，未重新显式勾选前必须禁用再次外发
    const pushBtn = screen.getByRole("button", { name: "一键推送到 4 个平台" });
    expect(pushBtn).toBeDisabled();

    await userEvent.click(confirmCheckbox);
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
    expect(confirmCheckbox).not.toBeChecked();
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
    let capturedBridgeToken: string | null = null;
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
          capturedBridgeToken = typeof data.bridgeToken === "string" ? data.bridgeToken : null;
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: "dsp-001",
            bridgeToken: capturedBridgeToken,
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
        bridgeToken: capturedBridgeToken,
        platform: "douyin",
        status: "failed",
        note: hugeNote,
      });
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        bridgeToken: capturedBridgeToken,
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

  it("WP-WEB [P1-6]：任意发布参数变更（模式/定时/平台勾选/原创/分区/标题/描述/标签）均强制复位确认勾选", async () => {
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension" && data.type === "PING") {
        dispatchWindowExtensionMessage({
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "from-extension",
          type: "PONG",
          requestId: data.requestId,
          version: "1.1.0",
          capabilities: [...FRAME_EXTENSION_REQUIRED_AUTO_SUBMIT_CAPABILITIES],
        });
      }
    });
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());

    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    await screen.findByText(/已连接 Frame 国内分发扩展 v1\.1\.0/);
    await screen.findByRole("button", { name: "重新检测" });

    const getConfirmBox = () =>
      screen.getByRole("checkbox", {
        name: /确认将本版成片外发至所选创作者后台|高风险自动发布确认/,
      });

    // 1. 切换模式复位确认
    await userEvent.click(getConfirmBox());
    expect(getConfirmBox()).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: /上传填妥后自动点击发布/ }));
    expect(getConfirmBox()).not.toBeChecked();

    // 切回预填模式
    await userEvent.click(screen.getByRole("radio", { name: /预填后由我核对点击发布/ }));

    // 2. 切换定时发布与修改定时时间复位确认
    await userEvent.click(getConfirmBox());
    await userEvent.click(screen.getByRole("checkbox", { name: /官方定时发布/ }));
    expect(getConfirmBox()).not.toBeChecked();

    await userEvent.click(getConfirmBox());
    const scheduleInput = screen.getByLabelText("定时发布时间（北京时间 UTC+8）");
    const validLater = isoToBeijingDatetimeLocal(new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString());
    fireEvent.change(scheduleInput, { target: { value: validLater } });
    expect(getConfirmBox()).not.toBeChecked();

    // 关闭定时恢复后续测试
    await userEvent.click(screen.getByRole("checkbox", { name: /官方定时发布/ }));

    // 3. 切换目标平台勾选复位确认
    await userEvent.click(getConfirmBox());
    const pillsGroup = screen.getByRole("group", { name: "目标平台勾选" });
    await userEvent.click(within(pillsGroup).getByRole("checkbox", { name: "快手" }));
    expect(getConfirmBox()).not.toBeChecked();

    // 4. 修改标题、描述、标签、原创声明与 B站分区均复位确认
    await userEvent.click(screen.getByRole("tab", { name: /哔哩哔哩/ }));

    await userEvent.click(getConfirmBox());
    fireEvent.change(screen.getByLabelText("哔哩哔哩标题"), { target: { value: "更新后的B站标题" } });
    expect(getConfirmBox()).not.toBeChecked();

    await userEvent.click(getConfirmBox());
    fireEvent.change(screen.getByLabelText("哔哩哔哩正文描述"), { target: { value: "更新后的B站简介" } });
    expect(getConfirmBox()).not.toBeChecked();

    await userEvent.click(getConfirmBox());
    await userEvent.type(screen.getByLabelText("添加话题标签"), "新标签{Enter}");
    expect(getConfirmBox()).not.toBeChecked();

    await userEvent.click(getConfirmBox());
    await userEvent.click(screen.getByRole("checkbox", { name: /声明原创/ }));
    expect(getConfirmBox()).not.toBeChecked();

    await userEvent.click(getConfirmBox());
    await userEvent.selectOptions(screen.getByLabelText("B站投稿分区"), "230");
    expect(getConfirmBox()).not.toBeChecked();
  });

  it("WP-WEB [P1-7]：失败重试复用同一 commandId、改载荷或成功后换新 commandId，且同步防连击锁阻止并发双发", async () => {
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    const createDispatchSpy = vi.spyOn(agentApi, "createSocialPublishDispatch");

    let resolveInFlight: ((value: SocialPublishDispatch) => void) | null = null;
    createDispatchSpy
      .mockRejectedValueOnce(new Error("网络瞬断，响应丢失"))
      .mockImplementationOnce(
        () =>
          new Promise<SocialPublishDispatch>(resolve => {
            resolveInFlight = resolve;
          }),
      )
      .mockResolvedValueOnce(makeDispatch({ dispatchId: "dsp-002" }));

    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    const dispatchBtn = await screen.findByRole("button", { name: "生成投递单并手动打开后台" });
    await screen.findByRole("button", { name: "重新检测" });

    const confirmBox = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });
    await userEvent.click(confirmBox);

    // 验证保存草稿期间主推送按钮处于禁用态
    let resolveSave: ((v: SocialPublishView) => void) | null = null;
    vi.spyOn(agentApi, "saveSocialPublishDraft").mockImplementationOnce(
      () =>
        new Promise<SocialPublishView>(resolve => {
          resolveSave = resolve;
        }),
    );
    await userEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(dispatchBtn).toBeDisabled();
    act(() => {
      resolveSave?.(makeSocialPublishView());
    });
    await screen.findByText("五平台分发草稿已保存。");

    // 保存后确认勾选被复位，重新勾选再发起第 1 次投递
    await userEvent.click(confirmBox);

    // 第 1 次点击：模拟响应丢失报错
    await userEvent.click(dispatchBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent("网络瞬断，响应丢失");
    const firstCommandId = createDispatchSpy.mock.calls[0]![2].commandId;

    // 第 2 次点击（完全相同载荷重试）同时连续双击：必须复用同一 commandId 且防连击只发 1 次请求
    fireEvent.click(dispatchBtn);
    fireEvent.click(dispatchBtn);
    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(2));
    expect(createDispatchSpy.mock.calls[1]![2].commandId).toBe(firstCommandId);

    // 放行在途请求完成
    act(() => {
      resolveInFlight?.(makeDispatch({ dispatchId: "dsp-001" }));
    });
    expect(await screen.findByText(/当前未连接浏览器扩展/)).toBeInTheDocument();
    expect(confirmBox).not.toBeChecked();

    // 第 3 次：成功后重新勾选确认再次推送，必须生成全新 commandId
    await userEvent.click(confirmBox);
    await userEvent.click(dispatchBtn);
    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(3));
    const thirdCommandId = createDispatchSpy.mock.calls[2]![2].commandId;
    expect(thirdCommandId).not.toBe(firstCommandId);

    // 第 4 次：模拟失败后修改参数再重试，必须生成新的 commandId
    createDispatchSpy.mockRejectedValueOnce(new Error("临时超时")).mockResolvedValueOnce(makeDispatch({ dispatchId: "dsp-004" }));
    await userEvent.click(confirmBox);
    await userEvent.click(dispatchBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent("临时超时");
    const failedCommandId = createDispatchSpy.mock.calls[3]![2].commandId;

    fireEvent.change(screen.getByLabelText("抖音标题"), { target: { value: "修改标题后生成新命令" } });
    await userEvent.click(confirmBox);
    await userEvent.click(dispatchBtn);
    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(5));
    expect(createDispatchSpy.mock.calls[4]![2].commandId).not.toBe(failedCommandId);
  });

  it("WP-WEB [P1-8]：草稿 mode=auto_submit 打开不自动恢复，需显式切换+高危文案勾选+应用内二次确认面板才发单", async () => {
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension") {
        if (data.type === "PING") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "PONG",
            requestId: data.requestId,
            version: "1.1.0",
            capabilities: [...FRAME_EXTENSION_REQUIRED_AUTO_SUBMIT_CAPABILITIES],
          });
        } else if (data.type === "DISPATCH") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: "dsp-001",
            bridgeToken: data.bridgeToken,
            ok: true,
          });
        }
      }
    });
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(
      makeSocialPublishView({ mode: "auto_submit" }),
    );
    const createDispatchSpy = vi
      .spyOn(agentApi, "createSocialPublishDispatch")
      .mockResolvedValue(makeDispatch({ mode: "auto_submit" }));

    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    await screen.findByText(/已连接 Frame 国内分发扩展 v1\.1\.0/);
    await screen.findByRole("button", { name: "重新检测" });

    // 即使服务端草稿 mode 为 auto_submit，抽屉打开必须强制初始化为 prefill_review
    expect(screen.getByRole("radio", { name: /预填后由我核对点击发布/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /上传填妥后自动点击发布/ })).not.toBeChecked();

    // 显式切换到 auto_submit 后展示高风险确认文案
    await userEvent.click(screen.getByRole("radio", { name: /上传填妥后自动点击发布/ }));
    const dangerConfirm = screen.getByRole("checkbox", {
      name: /高风险自动发布确认.*扩展弹窗确认.*无法撤回/,
    });
    expect(dangerConfirm).not.toBeChecked();

    await userEvent.click(dangerConfirm);
    const primaryBtn = screen.getByRole("button", { name: "一键推送到 4 个平台" });
    await userEvent.click(primaryBtn);

    // 点击主按钮后不得直接发单，而是弹出二次确认面板列出目标平台与发布时机
    expect(createDispatchSpy).not.toHaveBeenCalled();
    const confirmPanel = screen.getByRole("alertdialog", { name: "自动发布二次确认" });
    expect(within(confirmPanel).getByText(/目标平台（4 个）：抖音、微信视频号、小红书、哔哩哔哩/)).toBeInTheDocument();
    expect(within(confirmPanel).getByText(/发布时机：立即公开发布/)).toBeInTheDocument();

    // 点「返回修改」关闭确认面板且不发单
    await userEvent.click(within(confirmPanel).getByRole("button", { name: "返回修改" }));
    expect(screen.queryByRole("alertdialog", { name: "自动发布二次确认" })).toBeNull();
    expect(createDispatchSpy).not.toHaveBeenCalled();

    // 再次点击并选择「确认进入扩展自动发布」后才调用 createSocialPublishDispatch
    await userEvent.click(primaryBtn);
    const confirmPanel2 = screen.getByRole("alertdialog", { name: "自动发布二次确认" });
    await userEvent.click(within(confirmPanel2).getByRole("button", { name: "确认进入扩展自动发布" }));

    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(1));
    expect(createDispatchSpy).toHaveBeenCalledWith(
      "art-video-1",
      "rev-video-3",
      expect.objectContaining({ mode: "auto_submit", confirmExternalPublish: true }),
    );
  });

  it("WP-WEB [P1-9]：MultiPost 与 Frame 扩展在卸载/AbortSignal 中止时不伪造 failed 回执；回执瞬态失败自动重试一次，持续失败显示非阻塞提示", async () => {
    // 1. MultiPost 在途时中止信号触发：绝不调用 recordSocialPublishReceipt 写入 failed
    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(makeDispatch());
    const mpAbort = new AbortController();
    const mpProgress = vi.fn();

    const mpPromise = dispatchViaMultiPost(makeDispatch(), mpProgress, {
      perTargetTimeoutMs: 5_000,
      signal: mpAbort.signal,
    });
    mpAbort.abort();
    await mpPromise;

    expect(mpProgress).not.toHaveBeenCalled();
    expect(receiptSpy).not.toHaveBeenCalled();

    // 2. Frame 扩展等待 DISPATCH_ACK 时中止：不写 failed 回执
    const frameAbort = new AbortController();
    const framePromise = dispatchViaFrameExtension(makeDispatch(), undefined, {
      ackTimeoutMs: 5_000,
      signal: frameAbort.signal,
    });
    frameAbort.abort();
    await expect(framePromise).rejects.toThrow(/已中止/);
    expect(receiptSpy).not.toHaveBeenCalled();

    // 3. 回执持久化瞬态失败自动重试一次（复用同一 commandId）；若重试仍失败在抽屉展示非阻塞警告条
    let activeToken: string | null = null;
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension") {
        if (data.type === "PING") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "PONG",
            requestId: data.requestId,
            version: "1.0.0",
            capabilities: ["douyin"],
          });
        } else if (data.type === "DISPATCH") {
          activeToken = typeof data.bridgeToken === "string" ? data.bridgeToken : null;
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId: "dsp-001",
            bridgeToken: activeToken,
            ok: true,
          });
        }
      }
    });

    // 先验证瞬态失败一次后重试成功且复用 commandId
    receiptSpy.mockReset();
    receiptSpy
      .mockRejectedValueOnce(new Error("503 transient"))
      .mockResolvedValueOnce(makeDispatch());

    const handle = await dispatchViaFrameExtension(makeDispatch(), undefined, {
      receiptRetryDelayMs: 10,
    });
    act(() => {
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        bridgeToken: activeToken,
        platform: "douyin",
        status: "uploading",
        note: "重试验证",
      });
    });
    await handle.flushReceipts();
    expect(receiptSpy).toHaveBeenCalledTimes(2);
    expect(receiptSpy.mock.calls[0]![1].commandId).toBe(receiptSpy.mock.calls[1]![1].commandId);
    handle.unsubscribe();

    // 再验证抽屉中连续两次回执失败时显示非阻塞警告条且可关闭
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    vi.spyOn(agentApi, "createSocialPublishDispatch").mockResolvedValue(makeDispatch());
    receiptSpy.mockReset();
    receiptSpy.mockRejectedValue(new Error("SQLite busy"));

    render(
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

    act(() => {
      dispatchWindowExtensionMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: "dsp-001",
        bridgeToken: activeToken,
        platform: "douyin",
        status: "prefilled",
        note: "已预填",
      });
    });

    expect(
      await screen.findByText(/抖音状态回执持久化失败（已自动重试一次）：SQLite busy/, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(screen.queryByText(/抖音状态回执持久化失败/)).toBeNull();
  });

  it("WP-WEB [P2]：显式北京时间（UTC+8）换算与时区无关、bridgeToken 熵格式校验", async () => {
    // 纯函数校验：2026-12-30T18:30 北京时间精确等于 2026-12-30T10:30:00.000Z
    expect(beijingDatetimeLocalToIso("2026-12-30T18:30")).toBe("2026-12-30T10:30:00.000Z");
    expect(isoToBeijingDatetimeLocal("2026-12-30T10:30:00.000Z")).toBe("2026-12-30T18:30");
    expect(beijingDatetimeLocalToIso("2026-02-31T10:00")).toBe("invalid");

    // bridgeToken 生成校验
    const tokenA = generateBridgeToken();
    const tokenB = generateBridgeToken();
    expect(tokenA).toMatch(BRIDGE_TOKEN_PATTERN);
    expect(tokenB).toMatch(BRIDGE_TOKEN_PATTERN);
    expect(tokenA).not.toBe(tokenB);

    // 抽屉保存草稿端到端验证精确提交 2026-12-30T10:30:00.000Z
    const fixedNow = Date.parse("2026-12-30T00:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const view = makeSocialPublishView({ scheduledPublishAt: "2026-12-30T10:30:00.000Z" });
      vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(view);
      const saveDraftSpy = vi.spyOn(agentApi, "saveSocialPublishDraft").mockResolvedValue(view);

      render(
        <SocialPublishDrawer
          artifactId="art-video-1"
          revisionId="rev-video-3"
          revisionNumber={3}
          onClose={() => undefined}
        />,
      );

      const dtInput = (await screen.findByLabelText("定时发布时间（北京时间 UTC+8）")) as HTMLInputElement;
      expect(dtInput.value).toBe("2026-12-30T18:30");

      fireEvent.change(dtInput, { target: { value: "2026-12-30T18:30" } });
      await userEvent.click(screen.getByRole("button", { name: "保存草稿" }));
      await waitFor(() => expect(saveDraftSpy).toHaveBeenCalledTimes(1));
      expect(saveDraftSpy.mock.calls[0]![2].scheduledPublishAt).toBe("2026-12-30T10:30:00.000Z");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("WP-WEB [P2]：IME 组合键忽略回车、多分隔符拆词、超长/超量标签可见反馈、aria-describedby 与未保存关闭确认", async () => {
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    const onClose = vi.fn();

    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={onClose}
      />,
    );

    const tagInput = await screen.findByLabelText("添加话题标签");
    await screen.findByRole("button", { name: "重新检测" });

    // 1. 中文输入法组合态（keyCode=229 / isComposing）按 Enter 不提交标签
    fireEvent.change(tagInput, { target: { value: "zhengzaishuru" } });
    fireEvent.keyDown(tagInput, { key: "Enter", keyCode: 229, isComposing: true });
    expect(screen.queryByText("#zhengzaishuru")).toBeNull();
    expect((tagInput as HTMLInputElement).value).toBe("zhengzaishuru");

    // 2. 校验统一标签长度（> 20 码点或 > 24 UTF-16 单元如 13 个代理对表情）给出内联可见反馈并关联 aria-describedby
    const thirteenEmoji = "🎬".repeat(13); // 13 个码点但 26 个 UTF-16 编码单元 > 24
    fireEvent.change(tagInput, { target: { value: thirteenEmoji } });
    fireEvent.keyDown(tagInput, { key: "Enter" });
    expect(screen.getByText(/未添加超长标签/)).toBeInTheDocument();
    const describedById = tagInput.getAttribute("aria-describedby");
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)?.textContent).toContain("未添加超长标签");

    // 3. 粘贴含 #, 逗号、中文逗号、空格的多标签字符串：按上限保留 5 个并明确提示超出部分，绝不静默丢弃
    fireEvent.change(tagInput, { target: { value: "" } });
    fireEvent.paste(tagInput, {
      clipboardData: {
        getData: () => "#标签一，标签二,标签三 标签四 #标签五",
      },
    });
    // 抖音原有 2 个标签，最多 5 个 -> 添加前 3 个，余下 2 个在可见内联反馈中列出
    expect(screen.getByText("#标签一")).toBeInTheDocument();
    expect(screen.getByText("#标签二")).toBeInTheDocument();
    expect(screen.getByText("#标签三")).toBeInTheDocument();
    expect(screen.getByText(/抖音最多支持 5 个话题标签，已达上限，未添加：#标签四、#标签五/)).toBeInTheDocument();

    // 4. 校验控件错误通过 aria-describedby 关联（清空抖音标题）
    const titleInput = screen.getByLabelText("抖音标题");
    fireEvent.change(titleInput, { target: { value: "" } });
    const titleDescId = titleInput.getAttribute("aria-describedby");
    expect(titleDescId).toBeTruthy();
    expect(document.getElementById(titleDescId!)?.textContent).toContain("抖音标题不能为空");

    // 5. 未保存更改关闭拦截：点击关闭 / Esc 均弹出内联确认，点「继续编辑」保留抽屉，点「放弃更改并关闭」才调用 onClose
    await userEvent.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    const unsavedDialog = screen.getByRole("alertdialog", { name: "未保存更改确认" });
    await userEvent.click(within(unsavedDialog).getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByRole("alertdialog", { name: "未保存更改确认" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "关闭国内分发面板" }));
    const unsavedDialog2 = screen.getByRole("alertdialog", { name: "未保存更改确认" });
    await userEvent.click(within(unsavedDialog2).getByRole("button", { name: "放弃更改并关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("审计回归 [F02]：仅具备三项安全能力的 Frame 扩展可启用 auto_submit；MultiPost 与旧版 Frame 扩展强制限制 prefill_review 并展示准确提示", async () => {
    // 1. 具备完整三项能力的 Frame 扩展
    let caps: string[] = [...FRAME_EXTENSION_REQUIRED_AUTO_SUBMIT_CAPABILITIES];
    let modeKind: "frame" | "multipost" = "frame";
    const mpRequests: Array<Record<string, unknown>> = [];

    installMockExtensionResponder(data => {
      if (modeKind === "frame" && data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension" && data.type === "PING") {
        dispatchWindowExtensionMessage({
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "from-extension",
          type: "PONG",
          requestId: data.requestId,
          version: "1.2.0",
          capabilities: caps,
        });
      } else if (modeKind === "multipost" && data.type === "request") {
        if (data.action === MULTIPOST_ACTION_CHECK_STATUS) {
          dispatchWindowExtensionMessage({
            type: "response",
            traceId: data.traceId,
            action: MULTIPOST_ACTION_CHECK_STATUS,
            code: 0,
            data: { version: "2.4.0", trusted: true },
          });
        } else if (data.action === MULTIPOST_ACTION_PUBLISH) {
          mpRequests.push(data.data as Record<string, unknown>);
          dispatchWindowExtensionMessage({
            type: "response",
            traceId: data.traceId,
            action: MULTIPOST_ACTION_PUBLISH,
            code: 0,
            data: { ok: true },
          });
        }
      }
    });

    const capable = await detectPublishBridge(80);
    expect(capable.autoSubmitSupported).toBe(true);

    // 缺少任意一项能力（例如缺少 extension_auto_submit_confirm）必须判定为 false
    caps = ["server_authoritative_dispatch", "bridge_token"];
    const legacy = await detectPublishBridge(80);
    expect(legacy.kind).toBe("frame-extension");
    expect(legacy.autoSubmitSupported).toBe(false);

    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    await screen.findByText(/已连接 Frame 国内分发扩展 v1\.2\.0/);
    const autoRadio = screen.getByRole("radio", { name: /上传填妥后自动点击发布/ });
    expect(autoRadio).toBeDisabled();
    expect(screen.getByText(/缺少独立确认与权威投递能力/)).toBeInTheDocument();

    // 切换到 MultiPost（已信任）重新检测：auto_submit 禁用且不再承诺扩展自动发布确认弹窗
    modeKind = "multipost";
    await userEvent.click(screen.getByRole("button", { name: "重新检测" }));
    await screen.findByText(/已连接 MultiPost/);
    expect(autoRadio).toBeDisabled();
    expect(screen.getByText(/MultiPost 桥接仅支持预填后人工核对/)).toBeInTheDocument();

    // dispatchViaMultiPost 强制 isAutoPublish: false 且不传 scheduledPublishTime
    vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(makeDispatch());
    const mpRes = await dispatchViaMultiPost(
      makeDispatch({ mode: "auto_submit", scheduledPublishAt: "2026-12-30T10:30:00.000Z" }),
    );
    expect(mpRes.outcome).toBe("ok");
    expect(mpRequests[0]!.isAutoPublish).toBe(false);
    expect("scheduledPublishTime" in mpRequests[0]!).toBe(false);
  });

  it("审计回归 [F07/F21]：DISPATCH_ACK 严格校验 bridgeToken 与 ok===true；TARGET_PROGRESS 早到不清理 ACK 监听；downgraded 降级后 prefilled 即终态释放", async () => {
    let lastRequestId: string | null = null;
    let lastToken: string | null = null;

    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension" && data.type === "DISPATCH") {
        lastRequestId = data.requestId as string;
        lastToken = data.bridgeToken as string;
      }
    });

    const singleDispatch = makeDispatch({
      mode: "auto_submit",
      targets: [makeDispatch().targets[0]!],
    });
    vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(singleDispatch);

    // 1. 缺失或错误 bridgeToken 的 DISPATCH_ACK 必须被忽略，直到收到正确 token 且 ok === true 才 resolve
    let resolved = false;
    const p = dispatchViaFrameExtension(singleDispatch, undefined, { ackTimeoutMs: 500 }).then(h => {
      resolved = true;
      return h;
    });

    await waitFor(() => expect(lastToken).toBeTruthy());

    // 先发送缺失 token 的 ACK、错误 token 的 ACK、ok: "true" 非布尔 ACK
    dispatchWindowExtensionMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "from-extension",
      type: "DISPATCH_ACK",
      requestId: lastRequestId,
      dispatchId: singleDispatch.dispatchId,
      ok: true,
    });
    dispatchWindowExtensionMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "from-extension",
      type: "DISPATCH_ACK",
      requestId: lastRequestId,
      dispatchId: singleDispatch.dispatchId,
      bridgeToken: "wrong-token-1234567890",
      ok: true,
    });
    // 早到的 TARGET_PROGRESS（带 downgraded: true + prefilled）也不得提前销毁 ACK 监听
    dispatchWindowExtensionMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "from-extension",
      type: "TARGET_PROGRESS",
      dispatchId: singleDispatch.dispatchId,
      bridgeToken: lastToken,
      platform: "douyin",
      status: "prefilled",
      downgraded: true,
      note: "已降级预填",
    });

    await Promise.resolve();
    await new Promise(r => setTimeout(r, 20));
    expect(resolved).toBe(false);

    // 发送合法 ACK（匹配 token + ok === true）
    dispatchWindowExtensionMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "from-extension",
      type: "DISPATCH_ACK",
      requestId: lastRequestId,
      dispatchId: singleDispatch.dispatchId,
      bridgeToken: lastToken,
      ok: true,
    });

    const handle = await p;
    expect(resolved).toBe(true);
    await handle.flushReceipts();

    // 验证 downgraded: true 使 guardian.mode 变为 prefill_review，prefilled 到达后监听器已释放（后续事件不再落库）
    const callsBefore = vi.mocked(agentApi.recordSocialPublishReceipt).mock.calls.length;
    dispatchWindowExtensionMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "from-extension",
      type: "TARGET_PROGRESS",
      dispatchId: singleDispatch.dispatchId,
      bridgeToken: lastToken,
      platform: "douyin",
      status: "submitted",
      note: "释放后应忽略",
    });
    await handle.flushReceipts();
    expect(vi.mocked(agentApi.recordSocialPublishReceipt).mock.calls.length).toBe(callsBefore);
  });

  it("审计回归 [F08]：Frame ACK 超时与 MultiPost 超时按结果未知处理（绝不伪造 failed 回执），抽屉保留已创建投递单与警示横幅", async () => {
    const singleDispatch = makeDispatch({ targets: [makeDispatch().targets[0]!] });
    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(singleDispatch);

    // 1. MultiPost 超时不写 failed 回执，返回 timeout_unknown
    const mpRes = await dispatchViaMultiPost(singleDispatch, undefined, { perTargetTimeoutMs: 60 });
    expect(mpRes.outcome).toBe("timeout_unknown");
    expect(mpRes.timedOutPlatforms).toEqual(["douyin"]);
    expect(receiptSpy).not.toHaveBeenCalled();

    // 2. Frame ACK 超时抛出 FrameExtensionTimeoutError，不写 failed 回执
    await expect(dispatchViaFrameExtension(singleDispatch, undefined, { ackTimeoutMs: 60 })).rejects.toBeInstanceOf(
      FrameExtensionTimeoutError,
    );
    expect(receiptSpy).not.toHaveBeenCalled();

    // 3. 抽屉内 Frame 握手超时：保留已创建投递单并展示结果未知警示横幅
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension" && data.type === "PING") {
        dispatchWindowExtensionMessage({
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "from-extension",
          type: "PONG",
          requestId: data.requestId,
          version: "1.0.0",
          capabilities: ["douyin"],
        });
      }
      // 故意不回复 DISPATCH_ACK 模拟超时
    });

    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    vi.spyOn(agentApi, "createSocialPublishDispatch").mockResolvedValue(singleDispatch);

    render(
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

    expect(await screen.findByText(BRIDGE_TIMEOUT_UNKNOWN_MESSAGE, {}, { timeout: 6500 })).toBeInTheDocument();
    // 已创建投递单仍保留在列表中供核查
    expect(screen.getByText(/最近投递执行（1 个平台）/)).toBeInTheDocument();
    expect(receiptSpy).not.toHaveBeenCalled();
  }, 10_000);

  it("审计回归 [F09]：单平台连续收到 opened 与 prefilled 且末条回执连续失败两次时，pendingReceiptWrites 阻止提前销毁监听并确保 onReceiptError 触发", async () => {
    let activeToken: string | null = null;
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension" && data.type === "DISPATCH") {
        activeToken = data.bridgeToken as string;
        dispatchWindowExtensionMessage({
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "from-extension",
          type: "DISPATCH_ACK",
          requestId: data.requestId,
          dispatchId: "dsp-001",
          bridgeToken: activeToken,
          ok: true,
        });
      }
    });

    const singleDispatch = makeDispatch({ targets: [makeDispatch().targets[0]!] });
    let resolveOpened!: (d: SocialPublishDispatch) => void;
    const receiptSpy = vi
      .spyOn(agentApi, "recordSocialPublishReceipt")
      .mockImplementationOnce(
        () =>
          new Promise<SocialPublishDispatch>(resolve => {
            resolveOpened = resolve;
          }),
      )
      .mockRejectedValue(new Error("prefilled write failed"));

    const onReceiptError = vi.fn();
    const handle = await dispatchViaFrameExtension(singleDispatch, undefined, {
      receiptRetryDelayMs: 5,
      onReceiptError,
    });

    // 背靠背发送 opened 和 prefilled
    dispatchWindowExtensionMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "from-extension",
      type: "TARGET_PROGRESS",
      dispatchId: "dsp-001",
      bridgeToken: activeToken,
      platform: "douyin",
      status: "opened",
      note: "已打开",
    });
    dispatchWindowExtensionMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "from-extension",
      type: "TARGET_PROGRESS",
      dispatchId: "dsp-001",
      bridgeToken: activeToken,
      platform: "douyin",
      status: "prefilled",
      note: "已预填",
    });

    // 等待第一条 opened 的异步回执请求真正发出后，再放行它（此时 prefilled 仍在队列中）
    await waitFor(() => expect(resolveOpened).toBeTypeOf("function"));
    resolveOpened(singleDispatch);
    await handle.flushReceipts();

    // opened 1 次 + prefilled 重试 2 次 = 3 次调用，且 onReceiptError 必须被触发
    expect(receiptSpy).toHaveBeenCalledTimes(3);
    expect(onReceiptError).toHaveBeenCalledTimes(1);
    expect(onReceiptError).toHaveBeenCalledWith("douyin", expect.objectContaining({ message: "prefilled write failed" }));
  });

  it("审计回归 [F28/F29]：MultiPost 手动定时提示固定显示北京时间（10:30Z -> 18:30）；已中止 AbortSignal 调用不抛 TDZ 错误", async () => {
    // F28
    installMockExtensionResponder(data => {
      if (data.type === "request" && data.action === MULTIPOST_ACTION_PUBLISH) {
        dispatchWindowExtensionMessage({
          type: "response",
          traceId: data.traceId,
          action: MULTIPOST_ACTION_PUBLISH,
          code: 0,
          data: { ok: true },
        });
      }
    });
    const scheduledDispatch = makeDispatch({
      mode: "prefill_review",
      scheduledPublishAt: "2026-12-30T10:30:00.000Z",
      targets: [makeDispatch().targets[0]!],
    });
    const receiptSpy = vi.spyOn(agentApi, "recordSocialPublishReceipt").mockResolvedValue(scheduledDispatch);
    await dispatchViaMultiPost(scheduledDispatch);
    expect(receiptSpy.mock.calls[0]![1].note).toContain("北京时间 2026-12-30 18:30");

    // F29：传入预先 aborted 的 AbortSignal 必须干净 reject AbortError，不得抛出 ReferenceError
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      dispatchViaFrameExtension(scheduledDispatch, undefined, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("审计回归 [F30]：createSocialPublishDispatch 返回 409 STALE_REVISION 时清除旧 commandId 并复位确认勾选", async () => {
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());
    const createDispatchSpy = vi
      .spyOn(agentApi, "createSocialPublishDispatch")
      .mockRejectedValueOnce(
        new AgentApiError({
          code: "STALE_REVISION",
          message: "原分发投递票据已过期，请使用新的命令重新发起分发。",
          requestId: "req-exp",
          retryAction: "reload",
          currentRevisionId: null,
          status: 409,
        }),
      )
      .mockResolvedValueOnce(makeDispatch({ dispatchId: "dsp-fresh" }));

    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={() => undefined}
      />,
    );

    const dispatchBtn = await screen.findByRole("button", { name: "生成投递单并手动打开后台" });
    await screen.findByRole("button", { name: "重新检测" });
    const confirmBox = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });

    await userEvent.click(confirmBox);
    await userEvent.click(dispatchBtn);

    expect(await screen.findByRole("alert")).toHaveTextContent(/上一次投递命令已过期/);
    expect(confirmBox).not.toBeChecked();
    const expiredCommandId = createDispatchSpy.mock.calls[0]![2].commandId;

    // 重新勾选后再次发起必须使用全新 commandId
    await userEvent.click(confirmBox);
    await userEvent.click(dispatchBtn);
    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(2));
    expect(createDispatchSpy.mock.calls[1]![2].commandId).not.toBe(expiredCommandId);
  });

  it("审计回归 [F35/F36/F37/F38]：保存期间不覆盖新编辑、投递成功后更新基线不误报未保存、重置初稿跳过非法表单值、禁用平台错误不阻断已启用平台", async () => {
    const baseView = makeSocialPublishView();
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(baseView);

    let resolveSave!: (v: SocialPublishView) => void;
    const saveDraftSpy = vi
      .spyOn(agentApi, "saveSocialPublishDraft")
      .mockImplementationOnce(
        () =>
          new Promise<SocialPublishView>(resolve => {
            resolveSave = resolve;
          }),
      )
      .mockResolvedValueOnce(baseView);
    const createDispatchSpy = vi.spyOn(agentApi, "createSocialPublishDispatch").mockResolvedValue(makeDispatch());

    const onClose = vi.fn();
    render(
      <SocialPublishDrawer
        artifactId="art-video-1"
        revisionId="rev-video-3"
        revisionNumber={3}
        onClose={onClose}
      />,
    );

    const douyinTitle = (await screen.findByLabelText("抖音标题")) as HTMLInputElement;
    await screen.findByRole("button", { name: "重新检测" });

    // F35：修改为标题甲并保存，在保存请求未返回前继续修改为标题乙，响应返回后不得把标题乙覆盖回标题甲
    fireEvent.change(douyinTitle, { target: { value: "标题甲" } });
    await userEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    fireEvent.change(douyinTitle, { target: { value: "标题乙" } });
    act(() => {
      resolveSave({
        ...baseView,
        draft: {
          ...baseView.draft,
          platforms: baseView.draft.platforms.map(p =>
            p.platform === "douyin" ? { ...p, title: "标题甲" } : p,
          ) as SocialPublishView["draft"]["platforms"],
        },
      });
    });
    expect(await screen.findByText(/保存期间的新修改已保留/)).toBeInTheDocument();
    expect(douyinTitle.value).toBe("标题乙");

    // F37：在抖音标题填入 81 字非法值后点击「恢复智能初稿」，请求体必须发送 lastValidPlatformsRef（标题甲）而非 81 字非法值
    fireEvent.change(douyinTitle, { target: { value: "超".repeat(81) } });
    await userEvent.click(screen.getByRole("button", { name: "恢复智能初稿" }));
    expect(await screen.findByText("已恢复服务端智能初稿。")).toBeInTheDocument();
    const resetSubmittedDouyin = saveDraftSpy.mock.calls[1]![2].platforms.find(p => p.platform === "douyin")!;
    expect(resetSubmittedDouyin.title).toBe("标题甲");
    expect(douyinTitle.value).toBe("雾林红缆车穿行记");

    // F38：禁用快手（默认已禁用），在快手填入超长 51 字标题，字符计数标红提示但已启用的抖音等平台主按钮仍可用
    await userEvent.click(screen.getByRole("tab", { name: /快手/ }));
    const ksTitle = screen.getByLabelText("快手标题");
    fireEvent.change(ksTitle, { target: { value: "快".repeat(51) } });
    expect(screen.getByText("51 / 50")).toHaveAttribute("data-invalid", "true");

    const confirmBox = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });
    await userEvent.click(confirmBox);
    const dispatchBtn = screen.getByRole("button", { name: "生成投递单并手动打开后台" });
    expect(dispatchBtn).not.toBeDisabled();

    // F36：恢复快手合法值后修改抖音标题并成功投递，立刻关闭抽屉不应再弹出未保存更改确认框
    fireEvent.change(ksTitle, { target: { value: "雾林红缆车" } });
    await userEvent.click(screen.getByRole("tab", { name: /抖音/ }));
    fireEvent.change(screen.getByLabelText("抖音标题"), { target: { value: "发布前最终标题" } });
    await userEvent.click(confirmBox);
    await userEvent.click(dispatchBtn);
    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(1));
    await screen.findByText(/当前未连接浏览器扩展/);

    await userEvent.click(screen.getByRole("button", { name: "关闭国内分发面板" }));
    expect(screen.queryByRole("alertdialog", { name: "未保存更改确认" })).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
