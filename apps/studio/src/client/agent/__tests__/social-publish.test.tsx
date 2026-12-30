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
import { advanceAuthGeneration, authApi, clearInitialBootstrap, getAuthGeneration } from "../../auth-api.js";
import { AuthGate } from "../../components/AuthGate.js";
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

  it("RevisionExports 对未归档 video/* 与 audio/* 修订展示「国内分发」，已归档媒体隐藏入口，并用 Portal 挂载对话框且不破坏既有下载链接", async () => {
    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(makeSocialPublishView());

    // 1. 未归档音频修订现已支持「国内分发」（播客 RSS + 商业音乐双模态），已归档音频/视频不显示「国内分发」
    const audioRevision = makeVideoRevision({
      content: { format: "media", mimeType: "audio/wav", blobId: "blob-audio-1", durationMs: 5000 },
    });
    const archivedAudio = makeVideoRevision({
      content: { format: "media", mimeType: "audio/wav", blobId: "blob-audio-1", durationMs: 5000 },
      archivedAt: "2026-12-20T00:00:00.000Z",
    });
    const archivedVideo = makeVideoRevision({ archivedAt: "2026-12-20T00:00:00.000Z" });

    const { rerender } = render(<RevisionExports revision={audioRevision} />);
    expect(screen.getByRole("link", { name: "下载文件" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "国内分发" })).toBeInTheDocument();

    rerender(<RevisionExports revision={archivedAudio} />);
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

  it("Stage 2 图文双通道：article 体裁隐藏视频关键帧、公众号连接卡未配置门控与免扩展直推草稿箱、已发表链接跨端联动", async () => {
    const articleView: SocialPublishView = {
      draft: {
        artifactId: "art-article-1",
        revisionId: "rev-article-1",
        revisionNumber: 1,
        videoTitle: "个人创作者深度图文分发实录",
        blobId: null,
        mimeType: "text/markdown",
        sizeBytes: 1840,
        durationMs: null,
        width: null,
        height: null,
        finalized: true,
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: [
          {
            platform: "wechat_mp",
            enabled: true,
            title: "个人创作者深度图文分发实录",
            description: "官方草稿箱直推与多端文档流实践摘要",
            tags: [],
            declareOriginal: true,
            bilibiliTid: null,
            posterAtMs: null,
          },
          {
            platform: "zhihu",
            enabled: false,
            title: "个人创作者深度图文分发实录",
            description: "知乎专栏 .docx 导入导读",
            tags: ["内容创作"],
            declareOriginal: true,
            bilibiliTid: null,
            posterAtMs: null,
          },
          {
            platform: "penguin",
            enabled: false,
            title: "个人创作者深度图文分发实录",
            description: "企鹅号原生 Markdown 摘要",
            tags: ["内容创作"],
            declareOriginal: true,
            bilibiliTid: null,
            posterAtMs: null,
          },
          {
            platform: "baidu_wenku",
            enabled: false,
            title: "个人创作者深度图文分发实录",
            description: "百度文库 .docx 上传简介",
            tags: ["内容创作"],
            declareOriginal: true,
            bilibiliTid: null,
            posterAtMs: null,
          },
        ],
        updatedAt: "2026-12-29T08:00:00.000Z",
      },
      recentDispatches: [],
    };

    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(articleView);
    vi.spyOn(agentApi, "getWechatMpConnection").mockResolvedValue({
      configured: false,
      appId: null,
      defaultAuthor: null,
      egressIpHint: "47.100.66.77",
      updatedAt: null,
    });
    const saveConnSpy = vi.spyOn(agentApi, "saveWechatMpConnection").mockResolvedValue({
      configured: true,
      appId: "wx1234567890abcdef",
      defaultAuthor: "Jinkun",
      egressIpHint: "47.100.66.77",
      updatedAt: "2026-12-29T08:05:00.000Z",
    });
    const createDispatchSpy = vi.spyOn(agentApi, "createSocialPublishDispatch").mockResolvedValue({
      dispatchId: "spd-wx-only-1",
      artifactId: "art-article-1",
      revisionId: "rev-article-1",
      modality: "article",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: "",
      videoFileName: "个人创作者深度图文分发实录-v1.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: 4096,
      ticketExpiresAt: "2026-12-29T08:20:00.000Z",
      targets: [
        {
          platform: "wechat_mp",
          channel: "server_api",
          creatorUploadUrl: "https://mp.weixin.qq.com/",
          title: "个人创作者深度图文分发实录",
          description: "官方草稿箱直推与多端文档流实践摘要",
          tags: [],
          declareOriginal: true,
          bilibiliTid: null,
          posterUrl: "",
          customPoster: false,
          status: "prefilled",
          externalDraftId: "wx_media_draft_8899",
          note: "已直推入微信公众号官方草稿箱（media_id=wx_media_draft_8899）",
          updatedAt: "2026-12-29T08:05:02.000Z",
        },
      ],
      createdAt: "2026-12-29T08:05:02.000Z",
    });

    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    render(
      <SocialPublishDrawer
        artifactId="art-article-1"
        revisionId="rev-article-1"
        revisionNumber={1}
        onClose={() => {}}
      />,
    );

    // 1) 渲染图文体裁：无视频关键帧控件、公众号隐藏 0 上限话题标签框、展示出口 IP 白名单提示
    expect(await screen.findByLabelText("微信公众号标题")).toBeInTheDocument();
    await screen.findByRole("button", { name: "重新检测" });
    expect(screen.queryByText(/封面关键帧/)).toBeNull();
    expect(screen.queryByLabelText("添加话题标签")).toBeNull();
    expect(screen.getByText(/47\.100\.66\.77/)).toBeInTheDocument();

    // 2) 未配置公众号连接时主按钮禁用并提示先配置连接
    const confirmBox = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });
    await userEvent.click(confirmBox);
    expect(screen.getByRole("button", { name: "请先配置微信公众号连接" })).toBeDisabled();

    // 3) 保存公众号连接后主按钮切换为「直推微信公众号草稿箱」并解锁，无需连接浏览器扩展即可一键直推并展示 media_id
    fireEvent.change(screen.getByLabelText("微信公众号 AppID"), {
      target: { value: "wx1234567890abcdef" },
    });
    fireEvent.change(screen.getByLabelText("微信公众号 AppSecret"), {
      target: { value: "wxsecret_test_12345678" },
    });
    fireEvent.change(screen.getByLabelText("公众号默认作者"), {
      target: { value: "Jinkun" },
    });
    await userEvent.click(screen.getByRole("button", { name: "保存公众号连接" }));
    await waitFor(() => expect(saveConnSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已连接 wx1234567890abcdef/)).toBeInTheDocument();

    const primaryBtn = screen.getByRole("button", { name: "直推微信公众号草稿箱" });
    expect(primaryBtn).not.toBeDisabled();
    await userEvent.click(primaryBtn);
    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(1));
    expect((await screen.findAllByText(/wx_media_draft_8899/)).length).toBeGreaterThan(0);

    // 4) 已发表微信公众号链接跨端联动：拦截非 mp.weixin.qq.com 链接，放行合法链接打开小红书写长文
    const wxUrlInput = screen.getByLabelText("已发表微信公众号文章链接");
    fireEvent.change(wxUrlInput, { target: { value: "https://example.com/fake" } });
    await userEvent.click(screen.getByRole("button", { name: /复制链接并打开小红书「写长文」/ }));
    expect(openSpy).not.toHaveBeenCalled();
    expect(
      await screen.findByText(/请粘贴以 https:\/\/mp\.weixin\.qq\.com\/ 开头的已发表微信公众号文章链接/),
    ).toBeInTheDocument();

    fireEvent.change(wxUrlInput, { target: { value: "https://mp.weixin.qq.com/s/valid_article_123" } });
    await userEvent.click(screen.getByRole("button", { name: /复制链接并打开小红书「写长文」/ }));
    expect(openSpy).toHaveBeenCalledWith(
      "https://creator.xiaohongshu.com/publish/publish?source=official",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("Stage 3 多图卡片（image_set）：12 张套图总览与 .zip 下载、微博 9 图可视化选图器与 #话题# 双井号、企鹅号逐图图注及公众号小绿书直推", async () => {
    const rawItems = Array.from({ length: 12 }, (_, idx) => ({
      itemId: `card_${String(idx + 1).padStart(2, "0")}`,
      blobId: `blob_card_${idx + 1}`,
      mimeType: "image/png" as const,
      width: 1080,
      height: 1440,
      caption: `第 ${idx + 1} 页核心视觉要点与排版说明`,
      sourceRevision: null,
    }));
    const imageItems: NonNullable<SocialPublishView["draft"]["imageItems"]> = [
      rawItems[0]!,
      ...rawItems.slice(1),
    ];

    const galleryPlatforms: SocialPublishView["draft"]["platforms"][number][] = [
      {
        platform: "xiaohongshu" as const,
        enabled: true,
        title: "多平台杂志卡片实测指南",
        description: "12 张 3:4 杂志卡片一次生成全网预填。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "wechat_mp" as const,
        enabled: true,
        title: "多平台杂志卡片实测指南",
        description: "官方小绿书 newspic 直推草稿箱。",
        tags: [],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "douyin" as const,
        enabled: false,
        title: "多平台杂志卡片实测指南",
        description: "抖音图文 35 图支持。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "bilibili" as const,
        enabled: false,
        title: "多平台杂志卡片实测指南",
        description: "B站图文动态 18 图支持。",
        tags: ["AI工作流"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "weixin_channels" as const,
        enabled: false,
        title: "多平台杂志卡片实测",
        description: "视频号图文 9 图支持。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "weibo" as const,
        enabled: true,
        title: "",
        description: "新浪微博普通 9 图博文实测。",
        tags: ["AI工作流"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "kuaishou" as const,
        enabled: false,
        title: "杂志卡片实测",
        description: "快手图文 9 图。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "toutiao" as const,
        enabled: false,
        title: "",
        description: "微头条 9 图。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "zhihu" as const,
        enabled: false,
        title: "",
        description: "知乎想法 9 图。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "baijiahao" as const,
        enabled: false,
        title: "",
        description: "百家号动态 9 图。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "taobao_guanghe" as const,
        enabled: false,
        title: "杂志卡片实测",
        description: "淘宝光合图文超过十个字的正文描述。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "alipay_life" as const,
        enabled: false,
        title: "杂志卡片实测",
        description: "支付宝生活号+图集。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        selectedImageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 11],
      },
      {
        platform: "dayu" as const,
        enabled: false,
        title: "多平台杂志卡片实测指南",
        description: "大鱼号图集。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "penguin" as const,
        enabled: false,
        title: "多平台杂志卡片实测指南",
        description: "企鹅号组图。",
        tags: ["内容创作"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
        imageCaptions: imageItems.map(i => i.caption ?? ""),
      },
    ];

    const galleryView: SocialPublishView = {
      draft: {
        artifactId: "art-deck-1",
        revisionId: "rev-deck-1",
        revisionNumber: 1,
        videoTitle: "多平台杂志卡片实测指南",
        blobId: "blob_card_1",
        mimeType: "image/png",
        sizeBytes: 3145728,
        durationMs: null,
        width: 1080,
        height: 1440,
        finalized: true,
        modality: "image_set",
        imageItems,
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: [galleryPlatforms[0]!, ...galleryPlatforms.slice(1)],
        updatedAt: "2026-12-29T10:00:00.000Z",
      },
      recentDispatches: [],
    };

    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue(galleryView);
    vi.spyOn(agentApi, "getWechatMpConnection").mockResolvedValue({
      configured: true,
      appId: "wx1234567890abcdef",
      defaultAuthor: "Jinkun",
      egressIpHint: null,
      updatedAt: "2026-12-29T10:00:00.000Z",
    });

    render(
      <SocialPublishDrawer
        artifactId="art-deck-1"
        revisionId="rev-deck-1"
        revisionNumber={1}
        onClose={() => {}}
      />,
    );

    // 1) 套图总览条与 .zip 打包下载链接
    expect(await screen.findByText(/套图卡片总览（共 12 张/)).toBeInTheDocument();
    await screen.findByRole("button", { name: "重新检测" });
    const zipLink = screen.getByRole("link", { name: "打包下载套图 (.zip)" });
    expect(zipLink).toHaveAttribute(
      "href",
      "/api/agent/v1/artifacts/art-deck-1/revisions/rev-deck-1/images.zip",
    );

    // 2) 切换到新浪微博页签：纯动态模式隐藏独立标题框，展示 #AI工作流# 双井号芯片与 9/12 平台选图器
    await userEvent.click(screen.getByRole("tab", { name: /新浪微博/ }));
    expect(screen.queryByLabelText(/新浪微博标题/)).toBeNull();
    expect(screen.getByText("#AI工作流#")).toBeInTheDocument();
    expect(screen.getByText(/平台选图器（已选 9 \/ 12 张，上限 9 张）/)).toBeInTheDocument();

    // 额外点选第 9 张（index=8，原未选）变成 10/12 张 -> 立即实时报错超出 9 张上限
    await userEvent.click(screen.getByRole("button", { name: "选择第 9 张卡片" }));
    expect(await screen.findByText(/最多支持 9 张图片（当前已选 10 张）/)).toBeInTheDocument();

    // 点击「选前 9 张」一键恢复 9/12 合规状态
    await userEvent.click(screen.getByRole("button", { name: "选前 9 张" }));
    expect(screen.queryByText(/最多支持 9 张图片（当前已选 10 张）/)).toBeNull();

    // 3) 切换到企鹅号页签：展示逐图图注编辑列表
    await userEvent.click(screen.getByRole("tab", { name: /企鹅号/ }));
    expect(screen.getByLabelText("第 1 张图注")).toHaveValue("第 1 页核心视觉要点与排版说明");

    // 4) 切换到微信公众号页签并点击「仅选公众号」：主按钮切换为「直推微信公众号小绿书草稿箱」
    await userEvent.click(screen.getByRole("tab", { name: /微信公众号/ }));
    await userEvent.click(screen.getByRole("button", { name: "仅选公众号" }));
    const confirmBox = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });
    await userEvent.click(confirmBox);
    expect(screen.getByRole("button", { name: "直推微信公众号小绿书草稿箱" })).not.toBeDisabled();
  });

  it("Stage 4 双音频分发（podcast_episode & music_release）：Podcast RSS 专辑门控与免扩展四端同步、一键切换商业音乐三件套四槽位与 AIGC 合规预填", async () => {
    const podcastPlatforms: SocialPublishView["draft"]["platforms"] = [
      {
        platform: "xiaoyuzhou",
        enabled: true,
        title: "EP01 AI 创作者的个人多平台工作流",
        description: "00:00 开场导览\n04:20 为什么播客要用 -16 LUFS 响度标准",
        tags: ["AI播客"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "ximalaya",
        enabled: true,
        title: "EP01 AI 创作者的个人多平台工作流",
        description: "00:00 开场导览\n04:20 为什么播客要用 -16 LUFS 响度标准",
        tags: ["AI播客"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "xiaohongshu",
        enabled: true,
        title: "EP01 AI 创作者的多平台工作流",
        description: "00:00 开场导览\n04:20 -16 LUFS 响度标准",
        tags: ["AI播客"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "weibo",
        enabled: true,
        title: "EP01 AI 创作者的个人多平台工作流",
        description: "00:00 开场导览\n04:20 -16 LUFS 响度标准",
        tags: ["AI播客"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "tme_podcast",
        enabled: false,
        title: "EP01 AI 创作者的个人多平台工作流",
        description: "TME 声播闭环预填。",
        tags: ["AI播客"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "netease_creator",
        enabled: false,
        title: "EP01 AI 创作者的个人多平台工作流",
        description: "网易云音乐播客声音预填。",
        tags: ["AI播客"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "tomato_audio",
        enabled: false,
        title: "EP01 AI 创作者的个人多平台工作流",
        description: "番茄音频预填。",
        tags: ["AI播客"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "wechat_mp",
        enabled: false,
        title: "EP01 AI 创作者的个人多平台工作流",
        description: "微信公众号独立音频发表页预填。",
        tags: [],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
    ];

    const podcastView: SocialPublishView = {
      draft: {
        artifactId: "art-audio-1",
        revisionId: "rev-audio-1",
        revisionNumber: 1,
        videoTitle: "EP01 AI 创作者的个人多平台工作流",
        blobId: "blob-podcast-mp3",
        mimeType: "audio/mpeg",
        sizeBytes: 24_000_000,
        durationMs: 1_500_000,
        width: null,
        height: null,
        finalized: true,
        modality: "podcast_episode",
        audioRelease: {
          coverArtifactId: null,
          coverRevisionId: null,
          instrumentalArtifactId: null,
          instrumentalRevisionId: null,
          lyricsArtifactId: "art-lrc-1",
          lyricsRevisionId: "rev-lrc-1",
          lyricsText: null,
          lyricist: null,
          composer: null,
          arranger: null,
          singer: null,
          genre: null,
          isInstrumental: false,
          isAiGenerated: true,
        },
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: podcastPlatforms,
        updatedAt: "2026-12-29T12:00:00.000Z",
      },
      recentDispatches: [],
    };

    const musicView: SocialPublishView = {
      draft: {
        artifactId: "art-audio-1",
        revisionId: "rev-audio-1",
        revisionNumber: 1,
        videoTitle: "星河回响（原创单曲）",
        blobId: "blob-podcast-mp3",
        mimeType: "audio/wav",
        sizeBytes: 48_000_000,
        durationMs: 210_000,
        width: null,
        height: null,
        finalized: true,
        modality: "music_release",
        audioRelease: {
          coverArtifactId: "art-cover-3000",
          coverRevisionId: "rev-cover-3000",
          instrumentalArtifactId: "art-inst-wav",
          instrumentalRevisionId: "rev-inst-wav",
          lyricsArtifactId: "art-lrc-1",
          lyricsRevisionId: "rev-lrc-1",
          lyricsText: "[00:00.00]星河回响第一句",
          lyricist: "Jinkun",
          composer: "Frame Flow",
          arranger: "Frame Studio",
          singer: "Jinkun",
          genre: "独立电子",
          isInstrumental: false,
          isAiGenerated: true,
        },
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: [
          {
            platform: "tencent_musician",
            enabled: true,
            title: "星河回响",
            description: "48kHz 母带与 LRC 时间轴歌词发行包。",
            tags: ["原创音乐"],
            declareOriginal: true,
            bilibiliTid: null,
            posterAtMs: null,
          },
          {
            platform: "netease_creator",
            enabled: true,
            title: "星河回响",
            description: "48kHz 母带与 LRC 时间轴歌词发行包。",
            tags: ["原创音乐"],
            declareOriginal: true,
            bilibiliTid: null,
            posterAtMs: null,
          },
          {
            platform: "douyin_musician",
            enabled: true,
            title: "星河回响",
            description: "炙热星河音乐发行预填。",
            tags: ["原创音乐"],
            declareOriginal: true,
            bilibiliTid: null,
            posterAtMs: null,
          },
        ],
        updatedAt: "2026-12-29T12:05:00.000Z",
      },
      recentDispatches: [],
    };

    const getViewSpy = vi
      .spyOn(agentApi, "getSocialPublishView")
      .mockImplementation(async (_artId, _revId, _sig, modality) =>
        modality === "music_release" ? musicView : podcastView,
      );
    vi.spyOn(agentApi, "getPodcastShow").mockResolvedValue({
      configured: false,
      showId: null,
      title: "",
      subtitle: "",
      description: "",
      authorName: "",
      ownerEmail: "",
      category: "Technology",
      language: "zh-cn",
      coverArtifactId: null,
      coverRevisionId: null,
      feedUrl: null,
      episodeCount: 0,
      updatedAt: null,
    });
    vi.spyOn(agentApi, "listLibraryAssets").mockResolvedValue({
      items: [],
      nextCursor: null,
    });
    const saveShowSpy = vi.spyOn(agentApi, "savePodcastShow").mockImplementation(async input => ({
      configured: true,
      showId: "psh_test_01",
      title: input.title,
      subtitle: input.subtitle ?? "",
      description: input.description,
      authorName: input.authorName,
      ownerEmail: input.ownerEmail ?? "",
      category: input.category ?? "Technology",
      language: input.language ?? "zh-cn",
      coverArtifactId: input.coverArtifactId ?? null,
      coverRevisionId: input.coverRevisionId ?? null,
      feedUrl: input.rotateFeedToken
        ? "https://video.wangjinkun333.me/api/agent/v1/podcasts/feeds/pfd_rotated_token_9999999999999999/rss.xml"
        : "https://video.wangjinkun333.me/api/agent/v1/podcasts/feeds/pfd_initial_token_1111111111111111/rss.xml",
      episodeCount: 1,
      updatedAt: "2026-12-29T12:02:00.000Z",
    }));

    let capturedExtensionDispatch: Record<string, unknown> | null = null;
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension") {
        if (data.type === "PING") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "PONG",
            requestId: data.requestId,
            version: "1.4.0",
            capabilities: ["prefill_review", "bridge_token"],
          });
        } else if (data.type === "DISPATCH") {
          capturedExtensionDispatch = data.payload as Record<string, unknown>;
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            bridgeToken: data.bridgeToken,
            dispatchId: (data.payload as { dispatchId: string }).dispatchId,
            ok: true,
          });
        }
      }
    });

    const createDispatchSpy = vi
      .spyOn(agentApi, "createSocialPublishDispatch")
      .mockImplementation(async (_artId, _revId, input) => {
        if (input.modality === "music_release") {
          return {
            dispatchId: "spd-music-01",
            artifactId: "art-audio-1",
            revisionId: "rev-audio-1",
            modality: "music_release",
            mode: "prefill_review",
            scheduledPublishAt: null,
            videoUrl: "",
            videoFileName: "星河回响-v1.wav",
            mimeType: "audio/wav",
            sizeBytes: 48_000_000,
            ticketExpiresAt: "2026-12-29T12:30:00.000Z",
            dispatchTicketUrl: "/api/agent/v1/social-publish/tickets/tkt_music_dispatch_1234567890123456/dispatch",
            receiptsTicketUrl: "/api/agent/v1/social-publish/tickets/tkt_music_dispatch_1234567890123456/receipts",
            assets: [
              {
                assetKey: "audio_master",
                role: "audio_master",
                ordinal: 0,
                url: "/api/agent/v1/social-publish/tickets/tkt_master_12345678901234567890/asset",
                fileName: "星河回响.wav",
                mimeType: "audio/wav",
                sizeBytes: 48_000_000,
                caption: null,
              },
              {
                assetKey: "audio_instrumental",
                role: "audio_inst",
                ordinal: 1,
                url: "/api/agent/v1/social-publish/tickets/tkt_inst_1234567890123456789012/asset",
                fileName: "星河回响-伴奏.wav",
                mimeType: "audio/wav",
                sizeBytes: 46_000_000,
                caption: null,
              },
            ],
            targets: [
              {
                platform: "douyin_musician",
                channel: "browser_extension",
                creatorUploadUrl: "https://musician.douyin.com",
                title: "星河回响",
                description: "炙热星河音乐发行预填。",
                tags: ["原创音乐"],
                declareOriginal: true,
                bilibiliTid: null,
                posterUrl: "",
                customPoster: false,
                targetAssetKeys: ["audio_master", "audio_instrumental"],
                musicMetadata: {
                  lyricist: input.audioRelease?.lyricist ?? null,
                  composer: input.audioRelease?.composer ?? null,
                  arranger: input.audioRelease?.arranger ?? null,
                  singer: input.audioRelease?.singer ?? null,
                  genre: input.audioRelease?.genre ?? null,
                  isInstrumental: false,
                  isAiGenerated: true,
                  lyricsText: input.audioRelease?.lyricsText ?? null,
                },
                status: "pending",
                note: null,
                updatedAt: "2026-12-29T12:10:00.000Z",
              },
            ],
            createdAt: "2026-12-29T12:10:00.000Z",
          };
        }
        return {
          dispatchId: "spd-podcast-rss-01",
          artifactId: "art-audio-1",
          revisionId: "rev-audio-1",
          modality: "podcast_episode",
          mode: "prefill_review",
          scheduledPublishAt: null,
          videoUrl: "",
          videoFileName: "EP01.mp3",
          mimeType: "audio/mpeg",
          sizeBytes: 24_000_000,
          ticketExpiresAt: "2026-12-29T12:30:00.000Z",
          targets: [
            {
              platform: "xiaoyuzhou",
              channel: "podcast_rss",
              creatorUploadUrl: "https://podcaster.xiaoyuzhoufm.com",
              title: "EP01 AI 创作者的个人多平台工作流",
              description: "00:00 开场导览",
              tags: ["AI播客"],
              declareOriginal: true,
              bilibiliTid: null,
              posterUrl: "",
              customPoster: false,
              rssFeedUrl:
                "https://video.wangjinkun333.me/api/agent/v1/podcasts/feeds/pfd_initial_token_1111111111111111/rss.xml",
              externalDraftId: "pep_01",
              status: "submitted",
              note: "已写入自托管 Podcast RSS 2.0 订阅源",
              updatedAt: "2026-12-29T12:03:00.000Z",
            },
          ],
          createdAt: "2026-12-29T12:03:00.000Z",
        };
      });

    render(
      <SocialPublishDrawer
        artifactId="art-audio-1"
        revisionId="rev-audio-1"
        revisionNumber={1}
        onClose={() => {}}
      />,
    );

    // 1) 默认进入播客单集分发（8 台矩阵：4 RSS 主力 + 4 闭环扩展），未保存播客专辑前门控阻断同步
    expect(await screen.findByText(/播客单集分发（RSS 四端同步 \+ 闭环预填）/)).toBeInTheDocument();
    const confirmBox = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });
    await userEvent.click(confirmBox);
    expect(screen.getByRole("button", { name: "请先保存 Podcast RSS 专辑配置" })).toBeDisabled();

    // 2) 保存播客专辑配置并支持轮换 RSS 链接，同步 RSS 时严禁发给浏览器扩展
    fireEvent.change(screen.getByLabelText("播客专辑名称"), { target: { value: "Frame 创作者电台" } });
    fireEvent.change(screen.getByLabelText("播客作者或主播名"), { target: { value: "Jinkun" } });
    fireEvent.change(screen.getByLabelText("播客专辑简介"), { target: { value: "聚焦 AI 视听创作与多端分发工程。" } });
    await userEvent.click(screen.getByRole("button", { name: "保存播客专辑配置" }));
    await waitFor(() => expect(saveShowSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/pfd_initial_token_1111111111111111/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "轮换 RSS 链接" }));
    await waitFor(() => expect(saveShowSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/pfd_rotated_token_9999999999999999/)).toBeInTheDocument();

    const syncRssBtn = screen.getByRole("button", { name: "同步至 Podcast RSS 订阅源（4 平台）" });
    expect(syncRssBtn).not.toBeDisabled();
    await userEvent.click(syncRssBtn);
    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(1));
    expect(capturedExtensionDispatch).toBeNull();
    expect(await screen.findByText("RSS 已同步就绪")).toBeInTheDocument();

    // 3) 一键切换至「商业音乐发行（三大音乐人三件套）」，展示四槽位、AIGC 合规声明并向扩展透传 musicMetadata
    await userEvent.click(screen.getByRole("button", { name: /商业音乐发行（三大音乐人三件套）/ }));
    await waitFor(() =>
      expect(getViewSpy).toHaveBeenCalledWith("art-audio-1", "rev-audio-1", expect.anything(), "music_release"),
    );
    expect(await screen.findByText(/商业音乐发行四件套槽位与词曲元数据/)).toBeInTheDocument();
    expect(screen.getByText(/绝不伪造假 DAW 分轨工程/)).toBeInTheDocument();
    expect(screen.getAllByText(/musician\.douyin\.com/).length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText("作词"), { target: { value: "Jinkun Wang" } });
    const musicConfirm = screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ });
    await userEvent.click(musicConfirm);
    await userEvent.click(screen.getByRole("button", { name: "一键推送到 3 个平台" }));

    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(capturedExtensionDispatch).not.toBeNull());
    const extTargets = (
      capturedExtensionDispatch as unknown as {
        targets: Array<{ platform: string; musicMetadata?: { lyricist?: string } }>;
      }
    ).targets;
    expect(extTargets[0]?.platform).toBe("douyin_musician");
    expect(extTargets[0]?.musicMetadata?.lyricist).toBe("Jinkun Wang");
  });

  it("Stage 5：支持 11 台长文（article）抽屉、通道分类徽章、头条 6 标题与百家号双标题 A/B 编辑、GEO 摘要与合规净化提示，并向扩展完整透传 alternateTitles 与 articleRich", async () => {
    const articlePlatforms: SocialPublishView["draft"]["platforms"] = [
      {
        platform: "wechat_mp",
        enabled: true,
        title: "个人创作者 23 平台自动化分发实战",
        description: "面向个人创作者的本地优先多模态分发架构。",
        tags: [],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "zhihu",
        enabled: true,
        title: "个人创作者 23 平台自动化分发实战指南",
        description: "完整架构拆解与工程分级实践。",
        tags: ["独立开发", "内容工程"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "baijiahao",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        alternateTitles: ["异构富文本带图预填与搜索 GEO 优化指南"],
        geoSummaryLead: true,
        description: "面向百度搜索与文心 AI 问答优化的结构化图文实践。",
        tags: ["技术架构"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "toutiao",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        alternateTitles: [
          "为什么个人创作者应该用扩展预填替代静默发布？",
          "一套本地优先的 23 平台多模态分发方案拆解",
        ],
        description: "支持多标题 A/B 分发测试与富文本交错贴图。",
        tags: ["独立开发"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "bilibili",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        description: "B站 Opus 专栏富文本带图预填。",
        tags: ["技术专栏"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "douyin",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        description: "抖音 8000 字长文富文本带图预填。",
        tags: ["独立开发"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "penguin",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        description: "企鹅号富文本带本地多图升级预填。",
        tags: ["技术架构"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "dayu",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        description: "大鱼号图文富文本预填。",
        tags: ["技术架构"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "alipay_life",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        description: "支付宝生活号+图文富文本预填。",
        tags: ["技术架构"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "weibo",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        description: "新浪微博头条文章 card.weibo.com 富文本预填。",
        tags: ["独立开发"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
      {
        platform: "baidu_wenku",
        enabled: false,
        title: "个人创作者 23 平台自动化分发实战",
        description: "百度文库 .docx 原生文档导入。",
        tags: ["技术文档"],
        declareOriginal: true,
        bilibiliTid: null,
        posterAtMs: null,
      },
    ];

    vi.spyOn(agentApi, "getSocialPublishView").mockResolvedValue({
      draft: {
        artifactId: "art-md-stage5",
        revisionId: "rev-md-stage5",
        revisionNumber: 2,
        videoTitle: "个人创作者 23 平台自动化分发实战",
        blobId: null,
        mimeType: "text/markdown",
        sizeBytes: 6400,
        durationMs: null,
        width: null,
        height: null,
        finalized: true,
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: articlePlatforms,
        updatedAt: "2026-12-29T14:30:00.000Z",
      },
      recentDispatches: [],
    });
    vi.spyOn(agentApi, "getWechatMpConnection").mockResolvedValue({
      configured: true,
      appId: "wx1234567890abcdef",
      defaultAuthor: "Jinkun",
      egressIpHint: null,
      updatedAt: "2026-12-29T14:00:00.000Z",
    });

    let capturedExtensionDispatch: Record<string, unknown> | null = null;
    installMockExtensionResponder(data => {
      if (data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "to-extension") {
        if (data.type === "PING") {
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "PONG",
            requestId: data.requestId,
            version: "1.5.0",
            capabilities: ["prefill_review", "bridge_token"],
          });
        } else if (data.type === "DISPATCH") {
          capturedExtensionDispatch = data.payload as Record<string, unknown>;
          dispatchWindowExtensionMessage({
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            bridgeToken: data.bridgeToken,
            dispatchId: (data.payload as { dispatchId: string }).dispatchId,
            ok: true,
          });
        }
      }
    });

    const createDispatchSpy = vi
      .spyOn(agentApi, "createSocialPublishDispatch")
      .mockImplementation(async (_artId, _revId, input) => {
        const toutiaoInput = input.platforms.find(p => p.platform === "toutiao")!;
        const bjhInput = input.platforms.find(p => p.platform === "baijiahao")!;
        return {
          dispatchId: "spd-stage5-art-01",
          artifactId: "art-md-stage5",
          revisionId: "rev-md-stage5",
          modality: "article",
          mode: "prefill_review",
          scheduledPublishAt: null,
          videoUrl: "",
          videoFileName: "分发实战-v2.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: 18432,
          ticketExpiresAt: "2026-12-29T15:00:00.000Z",
          dispatchTicketUrl: "/api/agent/v1/social-publish/tickets/tkt_art5_dispatch_1234567890123456/dispatch",
          receiptsTicketUrl: "/api/agent/v1/social-publish/tickets/tkt_art5_dispatch_1234567890123456/receipts",
          assets: [
            {
              assetKey: "poster",
              role: "poster",
              ordinal: 2,
              url: "/api/agent/v1/social-publish/tickets/tkt_art5_poster_123456789012345678/asset",
              fileName: "cover.png",
              mimeType: "image/png",
              sizeBytes: 4096,
              caption: "封面",
            },
            {
              assetKey: "inline:0",
              role: "inline_image",
              ordinal: 10,
              url: "/api/agent/v1/social-publish/tickets/tkt_art5_inline0_12345678901234567/asset",
              fileName: "inline-01-fig-arch.png",
              mimeType: "image/png",
              sizeBytes: 4096,
              caption: "架构图",
            },
          ],
          targets: [
            {
              platform: "baijiahao",
              channel: "browser_extension",
              creatorUploadUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=news",
              title: bjhInput.title,
              ...(bjhInput.alternateTitles ? { alternateTitles: bjhInput.alternateTitles } : {}),
              description: bjhInput.description,
              tags: bjhInput.tags,
              declareOriginal: true,
              bilibiliTid: null,
              posterUrl: "",
              customPoster: false,
              targetAssetKeys: ["poster", "inline:0"],
              articleRich: {
                fullHtml: "<blockquote><p><strong>核心摘要：</strong>结构化摘要导读。</p></blockquote><p>正文</p>",
                plainText: "核心摘要：结构化摘要导读。\n\n正文",
                summaryLead: "结构化摘要导读。",
                segments: [
                  {
                    kind: "html",
                    html: "<blockquote><p><strong>核心摘要：</strong>结构化摘要导读。</p></blockquote>",
                    plainText: "核心摘要：结构化摘要导读。",
                  },
                  {
                    kind: "image",
                    slotKey: "fig-arch",
                    assetKey: "inline:0",
                    ordinal: 0,
                    caption: "架构图",
                    alt: "架构图",
                  },
                ],
                sanitizedCounts: { externalLinks: 1, bareUrls: 0, leadGenPhrases: 1 },
              },
              status: "pending",
              note: "已自动净化合规风险项（1 处外部链接、1 处私域导流词），等待扩展打开后台预填。",
              updatedAt: "2026-12-29T14:35:00.000Z",
            },
            {
              platform: "toutiao",
              channel: "browser_extension",
              creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
              title: toutiaoInput.title,
              ...(toutiaoInput.alternateTitles ? { alternateTitles: toutiaoInput.alternateTitles } : {}),
              description: toutiaoInput.description,
              tags: toutiaoInput.tags,
              declareOriginal: true,
              bilibiliTid: null,
              posterUrl: "",
              customPoster: false,
              targetAssetKeys: ["poster", "inline:0"],
              articleRich: {
                fullHtml: "<p>头条正文</p>",
                plainText: "头条正文",
                summaryLead: "头条摘要",
                segments: [{ kind: "html", html: "<p>头条正文</p>", plainText: "头条正文" }],
                sanitizedCounts: { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 },
              },
              status: "pending",
              note: null,
              updatedAt: "2026-12-29T14:35:00.000Z",
            },
          ],
          createdAt: "2026-12-29T14:35:00.000Z",
        };
      });

    render(
      <SocialPublishDrawer
        artifactId="art-md-stage5"
        revisionId="rev-md-stage5"
        revisionNumber={2}
        onClose={() => {}}
      />,
    );

    // 1) 11 台长文矩阵（主力 2 + 扩展 9）及三类长文投递通道分类徽章清晰可见
    expect(await screen.findByText("主力平台（2）")).toBeInTheDocument();
    expect(screen.getByText("扩展矩阵（9）")).toBeInTheDocument();
    expect(screen.getAllByText("官方草稿 API").length).toBeGreaterThan(0);
    expect(screen.getAllByText("原生文档导入").length).toBeGreaterThan(0);
    expect(screen.getAllByText("富文本带图预填 L2+L1").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("tab")).toHaveLength(11);

    // 2) 勾选并进入百家号：展示双标题 A/B（上限 +1 已满时禁用继续添加）、外链导流净化说明与默认开启的 GEO 核心摘要导语
    const matrixGroup = screen.getByRole("group", { name: "目标平台勾选" });
    await userEvent.click(within(matrixGroup).getByRole("checkbox", { name: "百家号" }));
    expect(screen.getByText(/双标题 A\/B 候选（最多 \+1 条候选标题）/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加候选标题" })).toBeDisabled();
    expect(screen.getByText(/自动剥离非白名单外链与私域导流词（保护代码块）/)).toBeInTheDocument();
    const bjhGeoCheckbox = screen.getByRole("checkbox", { name: /前置 GEO 核心摘要导语/ });
    expect(bjhGeoCheckbox).toBeChecked();

    // 3) 勾选并进入今日头条：支持最多 +5 条 A/B 候选标题增删改与 GEO 开关切换
    await userEvent.click(within(matrixGroup).getByRole("checkbox", { name: "头条" }));
    expect(screen.getByText(/多标题 A\/B 候选（最多 \+5 条，含主标题共 6 条）/)).toBeInTheDocument();
    expect(screen.getByLabelText("候选标题 1")).toBeInTheDocument();
    expect(screen.getByLabelText("候选标题 2")).toBeInTheDocument();

    // 新增第 3 条候选标题并自定义修改，同时勾选前置 GEO 核心摘要导语
    await userEvent.click(screen.getByRole("button", { name: "添加候选标题" }));
    const thirdCandidateInput = screen.getByLabelText("候选标题 3");
    fireEvent.change(thirdCandidateInput, {
      target: { value: "异构富文本编辑器 L2 交错贴图实战" },
    });
    const toutiaoGeoCheckbox = screen.getByRole("checkbox", { name: /前置 GEO 核心摘要导语/ });
    expect(toutiaoGeoCheckbox).not.toBeChecked();
    await userEvent.click(toutiaoGeoCheckbox);
    expect(toutiaoGeoCheckbox).toBeChecked();

    // 取消公众号与知乎，仅投递百家号 + 今日头条至浏览器扩展
    await userEvent.click(within(matrixGroup).getByRole("checkbox", { name: "公众号" }));
    await userEvent.click(within(matrixGroup).getByRole("checkbox", { name: "知乎" }));

    await userEvent.click(screen.getByRole("checkbox", { name: /确认将本版成片外发至所选创作者后台/ }));
    await userEvent.click(screen.getByRole("button", { name: "一键推送到 2 个平台" }));

    await waitFor(() => expect(createDispatchSpy).toHaveBeenCalledTimes(1));
    const submittedInput = createDispatchSpy.mock.calls[0]![2];
    const submittedToutiao = submittedInput.platforms.find(p => p.platform === "toutiao")!;
    expect(submittedToutiao.geoSummaryLead).toBe(true);
    expect(submittedToutiao.alternateTitles).toHaveLength(3);
    expect(submittedToutiao.alternateTitles?.[2]).toBe("异构富文本编辑器 L2 交错贴图实战");

    await waitFor(() => expect(capturedExtensionDispatch).not.toBeNull());
    const extTargets = (
      capturedExtensionDispatch as unknown as {
        targets: Array<{
          platform: string;
          alternateTitles?: string[];
          targetAssetKeys?: string[];
          articleRich?: { segments: Array<{ kind: string; assetKey?: string }> };
        }>;
      }
    ).targets;
    expect(extTargets).toHaveLength(2);
    const bjhExtTarget = extTargets.find(t => t.platform === "baijiahao")!;
    const toutiaoExtTarget = extTargets.find(t => t.platform === "toutiao")!;
    expect(bjhExtTarget.alternateTitles).toEqual(["异构富文本带图预填与搜索 GEO 优化指南"]);
    expect(bjhExtTarget.targetAssetKeys).toEqual(["poster", "inline:0"]);
    expect(bjhExtTarget.articleRich?.segments[1]?.assetKey).toBe("inline:0");
    expect(toutiaoExtTarget.alternateTitles).toHaveLength(3);
  });

  it("Codex 审计回归 [F-08, F-09, F-33, F-34]：在途读缓存按 authGeneration 隔离、跨标签 storage 换号卸载旧工作台、MultiPost 仅限 video 体裁、音频双模态未保存确认与请求序号防乱序", async () => {
    // —— 1) F-08: revisionReads / bootstrapReads / conversationFirstPageReads / snapshotReads 按 authGeneration 隔离 ——
    clearInitialBootstrap();
    const fetchResolvers: Array<(resp: Response) => void> = [];
    const fetchUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(input => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchUrls.push(url);
      return new Promise<Response>(resolve => {
        fetchResolvers.push(resolve);
      });
    });

    const pRevA1 = agentApi.readRevision("art-iso", "rev-iso");
    const pRevA2 = agentApi.readRevision("art-iso", "rev-iso");
    expect(pRevA1).toBe(pRevA2);
    const pBootA = agentApi.bootstrap();
    const pConvA = agentApi.listConversations();
    const pSnapA = agentApi.snapshot("conv-iso");
    expect(fetchUrls).toHaveLength(4);

    // 账号切换递增 authGeneration：即使旧会话的 4 条 GET 仍在途未决，新会话也绝不能复用旧 Promise！
    const genBefore = getAuthGeneration();
    advanceAuthGeneration();
    expect(getAuthGeneration()).toBe(genBefore + 1);

    const pRevB = agentApi.readRevision("art-iso", "rev-iso");
    const pBootB = agentApi.bootstrap();
    const pConvB = agentApi.listConversations();
    const pSnapB = agentApi.snapshot("conv-iso");
    expect(pRevB).not.toBe(pRevA1);
    expect(pBootB).not.toBe(pBootA);
    expect(pConvB).not.toBe(pConvA);
    expect(pSnapB).not.toBe(pSnapA);
    expect(fetchUrls).toHaveLength(8);

    for (const resolve of fetchResolvers) {
      resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    await Promise.allSettled([pRevA1, pBootA, pConvA, pSnapA, pRevB, pBootB, pConvB, pSnapB]);
    fetchSpy.mockRestore();

    // —— 2) F-09: AuthGate 监听跨标签 storage vf:last-auth-user 变化，立即递增 authGeneration 并重验会话卸载旧工作台 ——
    let activeServerOwner: "user-alpha" | "user-beta" | null = "user-alpha";
    const authSessionSpy = vi.spyOn(authApi, "authSession").mockImplementation(async () => {
      if (!activeServerOwner) {
        return { enabled: true, authenticated: false };
      }
      return {
        enabled: true,
        authenticated: true,
        username: activeServerOwner,
        ownerId: activeServerOwner,
      };
    });

    const { unmount: unmountAuth } = render(
      <AuthGate>
        {studio => <div data-testid="active-studio-owner">{studio.ownerId ?? "anon"}</div>}
      </AuthGate>,
    );
    expect(await screen.findByTestId("active-studio-owner")).toHaveTextContent("user-alpha");
    const genWhileAlpha = getAuthGeneration();

    // 另一标签页登录为 user-beta 并写入 localStorage("vf:last-auth-user", "user-beta")
    activeServerOwner = "user-beta";
    window.localStorage.setItem("vf:last-auth-user", "user-beta");
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "vf:last-auth-user",
          oldValue: "user-alpha",
          newValue: "user-beta",
          storageArea: window.localStorage,
        }),
      );
    });
    expect(getAuthGeneration()).toBeGreaterThan(genWhileAlpha);
    await waitFor(() => expect(screen.getByTestId("active-studio-owner")).toHaveTextContent("user-beta"));
    expect(authSessionSpy).toHaveBeenCalledTimes(2);
    unmountAuth();
    cleanup();

    // —— 3) F-33: MultiPost 兼容桥接降级严格仅限 modality === "video"，非视频模态绝不启用 MultiPost ——
    installMockExtensionResponder(data => {
      if (data.type === "request" && data.action === MULTIPOST_ACTION_CHECK_STATUS) {
        dispatchWindowExtensionMessage({
          type: "response",
          traceId: data.traceId,
          action: MULTIPOST_ACTION_CHECK_STATUS,
          code: 0,
          data: { status: "ok", trusted: true, version: "1.9.0" },
        });
      }
    });

    const videoBridge = await detectPublishBridge(80, { modality: "video" });
    expect(videoBridge.kind).toBe("multipost");
    const articleBridge = await detectPublishBridge(80, { modality: "article" });
    expect(articleBridge.kind).toBe("none");
    const imageSetBridge = await detectPublishBridge(80, { modality: "image_set" });
    expect(imageSetBridge.kind).toBe("none");

    await expect(
      dispatchViaMultiPost({
        dispatchId: "spd-non-video-mp",
        artifactId: "art-1",
        revisionId: "rev-1",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: "",
        videoFileName: "doc.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: 1024,
        ticketExpiresAt: "2026-12-30T12:00:00.000Z",
        targets: [
          {
            platform: "zhihu",
            channel: "browser_extension",
            creatorUploadUrl: "https://zhuanlan.zhihu.com/write",
            title: "文章标题",
            description: "摘要",
            tags: [],
            declareOriginal: true,
            bilibiliTid: null,
            posterUrl: "",
            status: "pending",
            note: null,
            updatedAt: "2026-12-30T11:30:00.000Z",
          },
        ],
        createdAt: "2026-12-30T11:30:00.000Z",
      }),
    ).rejects.toThrow(/仅支持视频/);

    // —— 4) F-34: SocialPublishDrawer 在 isDirty 时切换音频模态先弹确认，且并发切换按请求序号防慢响应乱序覆盖 ——
    const makeAudioView = (modality: "podcast_episode" | "music_release", titleLabel: string): SocialPublishView => ({
      draft: {
        artifactId: "art-aud-f34",
        revisionId: "rev-aud-f34",
        revisionNumber: 1,
        videoTitle: titleLabel,
        blobId: "blob-aud-f34",
        mimeType: "audio/wav",
        sizeBytes: 12_000_000,
        durationMs: 180_000,
        width: null,
        height: null,
        finalized: true,
        modality,
        audioRelease: {
          coverArtifactId: null,
          coverRevisionId: null,
          instrumentalArtifactId: null,
          instrumentalRevisionId: null,
          lyricsArtifactId: null,
          lyricsRevisionId: null,
          lyricsText: null,
          lyricist: null,
          composer: null,
          arranger: null,
          singer: null,
          genre: null,
          isInstrumental: false,
          isAiGenerated: true,
        },
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms:
          modality === "music_release"
            ? [
                {
                  platform: "tencent_musician",
                  enabled: true,
                  title: titleLabel,
                  description: "音乐发行简介",
                  tags: ["原创音乐"],
                  declareOriginal: true,
                  bilibiliTid: null,
                  posterAtMs: null,
                },
              ]
            : [
                {
                  platform: "xiaoyuzhou",
                  enabled: true,
                  title: titleLabel,
                  description: "播客 Shownotes",
                  tags: ["技术播客"],
                  declareOriginal: true,
                  bilibiliTid: null,
                  posterAtMs: null,
                },
              ],
        updatedAt: "2026-12-30T11:30:00.000Z",
      },
      recentDispatches: [],
    });

    let resolveSlowMusicReq: ((view: SocialPublishView) => void) | null = null;
    let musicCallCount = 0;
    const getAudioViewSpy = vi
      .spyOn(agentApi, "getSocialPublishView")
      .mockImplementation((_art, _rev, _sig, modality) => {
        if (modality === "music_release") {
          musicCallCount += 1;
          if (musicCallCount === 1) {
            return Promise.resolve(makeAudioView("music_release", "首次音乐发行草稿"));
          }
          // 第 2 次切音乐模拟慢响应，测试乱序竞争
          return new Promise<SocialPublishView>(resolve => {
            resolveSlowMusicReq = resolve;
          });
        }
        return Promise.resolve(makeAudioView("podcast_episode", "播客单集草稿"));
      });
    vi.spyOn(agentApi, "getPodcastShow").mockResolvedValue({
      configured: true,
      showId: "psh-1",
      title: "测试电台",
      subtitle: "",
      description: "简介",
      authorName: "Jinkun",
      ownerEmail: "",
      category: "Technology",
      language: "zh-cn",
      coverArtifactId: null,
      coverRevisionId: null,
      feedUrl: "https://video.wangjinkun333.me/api/agent/v1/podcasts/feeds/pfd_test_token_12345678901234567890/rss.xml",
      episodeCount: 1,
      updatedAt: "2026-12-30T11:00:00.000Z",
    });
    vi.spyOn(agentApi, "listLibraryAssets").mockResolvedValue({ items: [], nextCursor: null });

    render(
      <SocialPublishDrawer
        artifactId="art-aud-f34"
        revisionId="rev-aud-f34"
        revisionNumber={1}
        onClose={() => {}}
      />,
    );

    // 音频模态下即使宿主机响应了 MultiPost，抽屉也必须按 F-33 屏蔽 MultiPost（显示「未检测到扩展」）
    expect(await screen.findByText(/未检测到扩展/)).toBeInTheDocument();
    expect(screen.queryByText(/已连接 MultiPost/)).toBeNull();

    // 修改当前播客标题制造 isDirty -> 点击「商业音乐发行」必须先弹未保存确认，不直接发请求
    fireEvent.change(screen.getByLabelText("小宇宙播客标题"), {
      target: { value: "未保存的播客新标题修改" },
    });
    await userEvent.click(screen.getByRole("button", { name: /商业音乐发行（三大音乐人三件套）/ }));
    const switchDialog = screen.getByRole("alertdialog", { name: "切换音频模式未保存确认" });
    expect(switchDialog).toBeInTheDocument();
    expect(musicCallCount).toBe(0);

    // 点击「继续编辑」保留未保存草稿
    await userEvent.click(within(switchDialog).getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByRole("alertdialog", { name: "切换音频模式未保存确认" })).toBeNull();
    expect(screen.getByLabelText("小宇宙播客标题")).toHaveValue("未保存的播客新标题修改");

    // 再次点击切换并选择「放弃修改并切换」-> 成功切至商业音乐发行
    await userEvent.click(screen.getByRole("button", { name: /商业音乐发行（三大音乐人三件套）/ }));
    await userEvent.click(screen.getByRole("button", { name: "放弃修改并切换" }));
    expect(await screen.findByLabelText("腾讯音乐人标题")).toHaveValue("首次音乐发行草稿");

    // 切回播客后，连续触发「商业音乐发行（慢请求 #1）」再立刻点回「播客单集分发（快请求 #2）」：
    // 慢返回的音乐请求 #1 绝不能覆盖较新的播客状态！
    await userEvent.click(screen.getByRole("button", { name: /播客单集分发（RSS 四端同步 \+ 闭环预填）/ }));
    expect(await screen.findByLabelText("小宇宙播客标题")).toHaveValue("播客单集草稿");

    await userEvent.click(screen.getByRole("button", { name: /商业音乐发行（三大音乐人三件套）/ }));
    expect(resolveSlowMusicReq).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /播客单集分发（RSS 四端同步 \+ 闭环预填）/ }));
    expect(await screen.findByLabelText("小宇宙播客标题")).toHaveValue("播客单集草稿");

    await act(async () => {
      resolveSlowMusicReq?.(makeAudioView("music_release", "过期慢响应绝不覆盖"));
    });
    expect(screen.getByLabelText("小宇宙播客标题")).toHaveValue("播客单集草稿");
    expect(screen.queryByLabelText("腾讯音乐人标题")).toBeNull();
    expect(getAudioViewSpy).toHaveBeenCalled();
  });

  it("Codex 二轮审计回归 [R2-03, R2-15]：AuthGate 刷新在途连续跨标签换号不漏监听且按 loadSeqRef 丢弃旧会话、音频模态切换在途禁用编辑/保存/重置并按 editVersionRef 防覆盖新编辑", async () => {
    // —— 1) R2-03: AuthGate 在刷新期间（sessionRef.current 置空）再次收到跨标签 storage 事件仍继续发起最新核验，且旧慢响应被 loadSeqRef 丢弃 ——
    clearInitialBootstrap();
    const pendingSessionResolvers: Array<(s: Awaited<ReturnType<typeof authApi.authSession>>) => void> = [];
    let authCallIndex = 0;
    vi.spyOn(authApi, "authSession").mockImplementation(() => {
      authCallIndex += 1;
      if (authCallIndex === 1) {
        return Promise.resolve({
          enabled: true,
          authenticated: true,
          username: "user-alpha",
          ownerId: "user-alpha",
        });
      }
      return new Promise(resolve => {
        pendingSessionResolvers.push(resolve);
      });
    });

    const { unmount: unmountAuth } = render(
      <AuthGate>
        {studio => <div data-testid="r2-03-studio-owner">{studio.ownerId ?? "anon"}</div>}
      </AuthGate>,
    );
    expect(await screen.findByTestId("r2-03-studio-owner")).toHaveTextContent("user-alpha");

    // 第一次跨标签换号（user-beta）：AuthGate 将 sessionRef.current 置为 undefined 并发起请求 #2（慢请求挂起）
    window.localStorage.setItem("vf:last-auth-user", "user-beta");
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "vf:last-auth-user",
          oldValue: "user-alpha",
          newValue: "user-beta",
          storageArea: window.localStorage,
        }),
      );
    });
    expect(pendingSessionResolvers).toHaveLength(1);

    // 请求 #2 仍在途、sessionRef.current 仍为 undefined 时，再次发生第二次跨标签换号（user-gamma）！
    // R2-03: authEnabledRef 保持 true，绝不漏掉第二次事件，立即发起请求 #3
    const genAfterBeta = getAuthGeneration();
    window.localStorage.setItem("vf:last-auth-user", "user-gamma");
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "vf:last-auth-user",
          oldValue: "user-beta",
          newValue: "user-gamma",
          storageArea: window.localStorage,
        }),
      );
    });
    expect(getAuthGeneration()).toBeGreaterThan(genAfterBeta);
    expect(pendingSessionResolvers).toHaveLength(2);

    // 请求 #3（user-gamma）先返回，随后旧请求 #2（user-beta）晚返回 -> loadSeqRef 必须只接受 #3 并丢弃 #2！
    await act(async () => {
      pendingSessionResolvers[1]!({
        enabled: true,
        authenticated: true,
        username: "user-gamma",
        ownerId: "user-gamma",
      });
    });
    expect(await screen.findByTestId("r2-03-studio-owner")).toHaveTextContent("user-gamma");

    await act(async () => {
      pendingSessionResolvers[0]!({
        enabled: true,
        authenticated: true,
        username: "user-beta",
        ownerId: "user-beta",
      });
    });
    expect(screen.getByTestId("r2-03-studio-owner")).toHaveTextContent("user-gamma");
    unmountAuth();
    cleanup();

    // —— 2) R2-15: 双音频模态切换在途时禁用编辑/保存/重置，且 editVersionRef 发生变化时不调用 applyView 覆盖新输入 ——
    let resolveInFlightSwitch: ((view: SocialPublishView) => void) | null = null;
    vi.spyOn(agentApi, "getSocialPublishView").mockImplementation((_art, _rev, _sig, modality) => {
      if (modality === "music_release") {
        return new Promise<SocialPublishView>(resolve => {
          resolveInFlightSwitch = resolve;
        });
      }
      return Promise.resolve({
        draft: {
          artifactId: "art-r2-15",
          revisionId: "rev-r2-15",
          revisionNumber: 1,
          videoTitle: "R2-15 音频切换保护",
          blobId: "blob-r2-15",
          mimeType: "audio/wav",
          sizeBytes: 5_000_000,
          durationMs: 90_000,
          width: null,
          height: null,
          finalized: true,
          modality: "podcast_episode",
          mode: "prefill_review",
          scheduledPublishAt: null,
          platforms: [
            {
              platform: "xiaoyuzhou",
              enabled: true,
              title: "初始播客标题",
              description: "初始播客简介",
              tags: ["播客"],
              declareOriginal: true,
              bilibiliTid: null,
              posterAtMs: null,
            },
          ],
          updatedAt: "2026-12-30T11:30:00.000Z",
        },
        recentDispatches: [],
      });
    });
    vi.spyOn(agentApi, "getPodcastShow").mockResolvedValue({
      configured: true,
      showId: "psh-r2-15",
      title: "R2 电台",
      subtitle: "",
      description: "简介",
      authorName: "Jinkun",
      ownerEmail: "",
      category: "Technology",
      language: "zh-cn",
      coverArtifactId: null,
      coverRevisionId: null,
      feedUrl: "https://video.wangjinkun333.me/api/agent/v1/podcasts/feeds/pfd_r2_15_token_12345678901234567890/rss.xml",
      episodeCount: 1,
      updatedAt: "2026-12-30T11:00:00.000Z",
    });
    vi.spyOn(agentApi, "listLibraryAssets").mockResolvedValue({ items: [], nextCursor: null });

    render(
      <SocialPublishDrawer
        artifactId="art-r2-15"
        revisionId="rev-r2-15"
        revisionNumber={1}
        onClose={() => {}}
      />,
    );

    const titleInput = await screen.findByLabelText("小宇宙播客标题");
    expect(titleInput).not.toBeDisabled();

    // 发起切换至商业音乐发行（GET 挂起在途）
    await userEvent.click(screen.getByRole("button", { name: /商业音乐发行（三大音乐人三件套）/ }));
    expect(resolveInFlightSwitch).not.toBeNull();

    // 切换在途期间：标题编辑框、保存草稿、恢复智能初稿、本期单集封面下拉框全部处于 disabled 态
    expect(screen.getByLabelText("小宇宙播客标题")).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存草稿" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "恢复智能初稿" })).toBeDisabled();
    expect(screen.getByLabelText("本期单集封面")).toBeDisabled();

    // 模拟在途期间输入合成收尾等事件递增了 editVersionRef：GET 返回后核对 editVersionRef 不一致，不得调用 applyView 覆盖最新编辑
    fireEvent.change(screen.getByLabelText("小宇宙播客标题"), {
      target: { value: "在途合成落地的新标题" },
    });
    await act(async () => {
      resolveInFlightSwitch?.({
        draft: {
          artifactId: "art-r2-15",
          revisionId: "rev-r2-15",
          revisionNumber: 1,
          videoTitle: "音乐草稿",
          blobId: "blob-r2-15",
          mimeType: "audio/wav",
          sizeBytes: 5_000_000,
          durationMs: 90_000,
          width: null,
          height: null,
          finalized: true,
          modality: "music_release",
          mode: "prefill_review",
          scheduledPublishAt: null,
          platforms: [
            {
              platform: "tencent_musician",
              enabled: true,
              title: "不应覆盖的音乐标题",
              description: "简介",
              tags: [],
              declareOriginal: true,
              bilibiliTid: null,
              posterAtMs: null,
            },
          ],
          updatedAt: "2026-12-30T11:35:00.000Z",
        },
        recentDispatches: [],
      });
    });

    expect(screen.getByLabelText("小宇宙播客标题")).toHaveValue("在途合成落地的新标题");
    expect(screen.getByLabelText("小宇宙播客标题")).not.toBeDisabled();
  });
});
