import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench, isStructuredSystemNotice } from "../AgentWorkbench.js";
import {
  classifyRevisionSources,
  dedupeDeliveryNoticeText,
  dedupeUnresolvedDisplayItems,
} from "../work-workbench-model.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  Bootstrap,
  Conversation,
  MediaProvenance,
  Message,
  ModelEntry,
  Run,
  Snapshot,
  Work,
} from "../../../shared/agent/generated/contracts.js";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener() {}
  close() {
    this.closed = true;
  }
}

const DEFAULT_MODEL: ModelEntry = {
  binding: { providerId: "pi-faux", modelId: "faux-text-1", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
  name: "主对话模型",
  kind: "text",
  features: [],
  availability: "configured",
  verificationNote: "可用",
  isDefault: true,
};

const BOOTSTRAP: Bootstrap = {
  ownerId: "owner-s29",
  displayName: "测试创作者",
  models: [DEFAULT_MODEL],
  skills: [],
};

function makeConv(id: string, title = "S29 测试会话"): Conversation {
  return { id, title, revision: 1, updatedAt: "2026-12-25T10:00:00.000Z" };
}

function makeMessage(partial: Partial<Message> & { id: string; text: string }): Message {
  return {
    requestId: null,
    role: "system_notice",
    kind: "notice",
    state: "completed",
    revision: 1,
    target: null,
    createdAt: "2026-12-25T10:01:00.000Z",
    createdSequence: 1,
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
    execution: null,
    feedback: null,
    librarySelections: [],
    reviewContext: null,
    ...partial,
  };
}

function makeSnapshot(conv: Conversation, overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    conversation: conv,
    eventCursor: "ev-1",
    messages: { items: [], nextCursor: null, watermark: "wm-m" },
    artifacts: { items: [], nextCursor: null, watermark: "wm-a" },
    proposals: { items: [], nextCursor: null, watermark: "wm-p" },
    runs: { items: [], nextCursor: null, watermark: "wm-r" },
    activeRequestId: null,
    works: [],
    worksNextCursor: null,
    materialBatches: [],
    ...overrides,
  };
}

function installRoutes(options: {
  conversations: Conversation[];
  snapshots: Record<string, Snapshot>;
  onRequest?: (url: string, method: string) => { status: number; body: unknown } | null;
}) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method });
    const respond = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const custom = options.onRequest?.(url, method);
    if (custom) return respond(custom.status, custom.body);
    if (url.endsWith("/api/agent/v1/bootstrap")) return respond(200, BOOTSTRAP);
    if (url.includes("/api/agent/v1/conversations?")) {
      return respond(200, { items: options.conversations, nextCursor: null, watermark: "wm-c" });
    }
    const snapMatch = url.match(/\/api\/agent\/v1\/conversations\/([^/?]+)\/snapshot/);
    if (snapMatch) {
      const snap = options.snapshots[decodeURIComponent(snapMatch[1]!)];
      if (snap) return respond(200, snap);
    }
    if (url.includes("/edits?")) return respond(200, { items: [], nextCursor: null, watermark: "wm-e" });
    if (url.includes("/budget")) return respond(200, { currency: "CNY", spentMinor: 0, limitMinor: null });
    return respond(404, { code: "NOT_FOUND", message: `未命中路由 ${url}`, requestId: "req-404", retryAction: "none", currentRevisionId: null });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", FakeEventSource);
  return { calls, fetchMock };
}

function renderWorkbench(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  FakeEventSource.instances = [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("S29 WP-C: 工作台审阅体验与通知质量收口", () => {
  it("目标 1（前端兜底）：历史已落库多行「仍待核实」通知展示时自动语义去重并同步项数", () => {
    const rawItems = [
      "第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
      "第 4 镜人物工牌文字细节需人眼复核",
      "模型未直接听审音频波形与多音字读音",
      "第 8 镜服装色调与参考图存在轻微差异",
      "片尾字幕安全区建议人眼抽查",
      "第 11 镜（38.10–41.20s）口型段 #9 因侧脸遮挡保护回退 6 帧",
      "53.92s–59.88s（口型段 #14）触发多人同框保护并回退 14 帧，仅部分帧完成口型合成",
      "模型未直接听审音频波形，未核听多音字、逐音素对齐精度、口播停顿语感或背景音乐审美（不承诺音素认证）",
      "第 15 镜口型段 #14 多人同框保护回退 14 帧",
    ];
    const deduped = dedupeUnresolvedDisplayItems(rawItems);
    expect(deduped).toHaveLength(6);
    expect(deduped.filter(item => item.includes("#14"))).toHaveLength(1);
    expect(deduped.filter(item => item.includes("听审"))).toHaveLength(1);
    expect(deduped.some(item => item.includes("#9"))).toBe(true);
    expect(deduped.some(item => item.includes("工牌"))).toBe(true);

    const legacyNotice = `推荐 v4。整体画面衔接自然。\n仍待核实（9 项）：\n${rawItems.map(i => `- ${i}`).join("\n")}`;
    const cleanedNotice = dedupeDeliveryNoticeText(legacyNotice);
    expect(cleanedNotice).toContain("仍待核实（6 项）：");
    expect(cleanedNotice.split("\n").filter(line => line.startsWith("- "))).toHaveLength(6);

    // 审计回归 [P1-2]：前后端共享单一真源，反例 1（3 镜 + 15 镜概括句）与反例 2（数字边界子串）不互吞
    const multiShotDeduped = dedupeUnresolvedDisplayItems([
      "第 3 镜（9.58–14.08s）口型段 #2 因遮挡保护回退 5 帧",
      "第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
      "第 3 镜与第 15 镜均存在部分帧口型回退原画面",
    ]);
    expect(multiShotDeduped).toHaveLength(2);
    expect(multiShotDeduped.some(item => item.includes("第 3 镜") && item.includes("遮挡"))).toBe(true);
    expect(multiShotDeduped.some(item => item.includes("第 15 镜") && item.includes("多人同框"))).toBe(true);

    const digitBoundaryItems = [
      "5.0s 处画面出现花屏损坏",
      "15.0s 处画面出现花屏损坏",
      "4.50–18.00s 配乐盖过人声",
      "14.50–18.00s 配乐盖过人声",
    ];
    expect(dedupeUnresolvedDisplayItems(digitBoundaryItems)).toEqual(digitBoundaryItems);

    const distinctReasonsSameShot = dedupeUnresolvedDisplayItems([
      "第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
      "第 15 镜（53.92–59.88s）口型段 #14 因遮挡保护回退 5 帧",
    ]);
    expect(distinctReasonsSameShot).toHaveLength(2);
  });

  it("目标 2：左侧对话流多行/清单 system_notice 渲染左对齐卡片，短单行系统提示保持居中轻提示", async () => {
    expect(isStructuredSystemNotice("正在接续制作")).toBe(false);
    expect(isStructuredSystemNotice("推荐 v2。整体顺滑。\n仍待核实（2 项）：\n- 项 A\n- 项 B")).toBe(true);

    const conv = makeConv("conv-notice");
    const shortMsg = makeMessage({
      id: "msg-short",
      createdSequence: 1,
      text: "正在接续制作",
    });
    const listMsg = makeMessage({
      id: "msg-list",
      createdSequence: 2,
      text: [
        "推荐 v3。画面与字幕衔接稳定。",
        "仍待核实（3 项）：",
        "- 第 15 镜（53.92–59.88s）口型段 #14 因多人同框保护回退 14 帧",
        "- 53.92s–59.88s（口型段 #14）触发多人同框保护并回退 14 帧，仅部分帧完成口型合成",
        "- 模型未直接听审音频波形与多音字读音",
      ].join("\n"),
    });
    installRoutes({
      conversations: [conv],
      snapshots: {
        [conv.id]: makeSnapshot(conv, {
          messages: { items: [shortMsg, listMsg], nextCursor: null, watermark: "wm-m" },
        }),
      },
    });

    renderWorkbench(`/agent/${conv.id}`);
    await screen.findByText("正在接续制作");

    const shortEl = document.querySelector('[data-message-id="msg-short"]') as HTMLElement;
    const listEl = document.querySelector('[data-message-id="msg-list"]') as HTMLElement;
    expect(shortEl).toHaveAttribute("data-notice-layout", "inline");
    expect(shortEl).toHaveClass("agent-message", "notice");
    expect(shortEl).not.toHaveClass("notice-card");

    expect(listEl).toHaveAttribute("data-notice-layout", "card");
    expect(listEl).toHaveClass("agent-message", "notice", "notice-card");
    // 展示态同步去重：3 条中重复的 #14 合并为 1 条，最终渲染 2 个列表项。
    expect(within(listEl).getByText(/仍待核实（2 项）/)).toBeInTheDocument();
    expect(within(listEl).getAllByRole("listitem")).toHaveLength(2);
  });

  it("目标 3：衍生作品与本地转写字幕来源标签细分（上传 / 上传素材精剪 / 本地语音转写 / 混合）", () => {
    const uploadProv: MediaProvenance = {
      provider: "user_upload",
      assetId: "blob-up",
      title: "工厂实拍.mp4",
      sourceUrl: "upload://blob-up",
      licenseName: "用户上传",
      creatorName: null,
      creatorUrl: null,
      licenseUrl: null,
      acquiredAt: "2026-12-25T08:00:00.000Z",
    };

    const rawUploadVideo: ArtifactRevision = {
      artifactId: "art-raw",
      revisionId: "rev-raw-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: null,
      runId: null,
      digest: "d-raw",
      createdAt: "2026-12-25T08:00:00.000Z",
      content: {
        format: "media",
        blobId: "blob-up",
        mimeType: "video/mp4",
        durationMs: 10000,
        upload: { fileName: "工厂实拍.mp4", sizeBytes: 1024, rights: "owned_or_licensed" },
        sources: [uploadProv],
      },
    };
    expect(classifyRevisionSources(rawUploadVideo)?.label).toBe("上传");
    expect(classifyRevisionSources(rawUploadVideo)?.mixed).toBe(false);

    const rawUploadAudio: ArtifactRevision = {
      artifactId: "art-audio",
      revisionId: "rev-audio-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: null,
      runId: null,
      digest: "d-audio",
      createdAt: "2026-12-25T08:01:00.000Z",
      content: {
        format: "media",
        blobId: "blob-audio",
        mimeType: "audio/mpeg",
        durationMs: 6000,
        upload: { fileName: "口播录音.mp3", sizeBytes: 256, rights: "owned_or_licensed" },
      },
    };
    expect(classifyRevisionSources(rawUploadAudio)?.label).toBe("上传");

    const derivedCut: ArtifactRevision = {
      artifactId: "art-cut",
      revisionId: "rev-cut-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-1",
      runId: "run-1",
      digest: "d-cut",
      createdAt: "2026-12-25T08:10:00.000Z",
      creationBinding: {
        workId: "work-1",
        groupId: "grp-1",
        itemId: "item-1",
        runId: "run-1",
        purpose: "draft",
        reviewInputs: [],
        inputSources: [{ kind: "artifact_revision", artifactId: "art-raw", revisionId: "rev-raw-1", digest: "d-raw" }],
      },
      content: { format: "media", blobId: "blob-cut", mimeType: "video/mp4", durationMs: 8000 },
    };
    const cutSummary = classifyRevisionSources(derivedCut, {
      revisions: { "art-raw:rev-raw-1": rawUploadVideo },
    });
    expect(cutSummary?.label).toBe("上传素材精剪");
    expect(cutSummary?.mixed).toBe(false);
    expect(cutSummary?.categories).toEqual(["upload"]);

    const localAsrContent: Extract<ArtifactRevision["content"], { format: "subtitles" }> = {
      format: "subtitles",
      source: { artifactId: "art-raw", revisionId: "rev-raw-1" },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [{ id: "c1", startMs: 0, endMs: 2000, text: "欢迎来到透明工厂" }],
    };
    const localAsrSubtitle: ArtifactRevision = {
      artifactId: "art-sub",
      revisionId: "rev-sub-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-2",
      runId: null,
      digest: "d-sub",
      createdAt: "2026-12-25T08:12:00.000Z",
      content: localAsrContent,
    };
    const asrSummary = classifyRevisionSources(localAsrSubtitle, {
      revisions: { "art-raw:rev-raw-1": rawUploadVideo },
    });
    expect(asrSummary?.label).toBe("本地语音转写");
    expect(asrSummary?.mixed).toBe(false);
    expect(asrSummary?.categories).toEqual(["upload"]);

    // 审计回归 [P2-7]：源视频尚未缓存时 categories 非空且标签稳定为「本地语音转写」；
    // 上游含生成镜头或混合媒体的视频载入后，标签仍稳定保持「本地语音转写」不发生跳变。
    const asrUncached = classifyRevisionSources(localAsrSubtitle);
    expect(asrUncached?.label).toBe("本地语音转写");
    expect(asrUncached?.mixed).toBe(false);
    expect(asrUncached?.categories.length).toBeGreaterThan(0);

    const generatedUpstreamVideo: ArtifactRevision = {
      artifactId: "art-gen-cut",
      revisionId: "rev-gen-cut-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-gen",
      runId: "run-gen",
      digest: "d-gen-cut",
      createdAt: "2026-12-25T08:11:00.000Z",
      content: { format: "media", blobId: "blob-gen-cut", mimeType: "video/mp4", durationMs: 9000 },
    };
    const mixedUpstreamVideo: ArtifactRevision = {
      artifactId: "art-mix-cut",
      revisionId: "rev-mix-cut-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-mix",
      runId: "run-mix",
      digest: "d-mix-cut",
      createdAt: "2026-12-25T08:11:30.000Z",
      content: {
        format: "media",
        blobId: "blob-mix-cut",
        mimeType: "video/mp4",
        durationMs: 9000,
        sources: [uploadProv],
        dub: { text: "测试旁白", voice: "zh-CN-XiaoxiaoNeural", rate: "+0%", granularity: "word", boundaries: [] },
      },
    };
    const asrOnGenerated: ArtifactRevision = {
      ...localAsrSubtitle,
      revisionId: "rev-sub-gen",
      content: { ...localAsrContent, source: { artifactId: "art-gen-cut", revisionId: "rev-gen-cut-1" } },
    };
    const asrOnMixed: ArtifactRevision = {
      ...localAsrSubtitle,
      revisionId: "rev-sub-mix",
      content: { ...localAsrContent, source: { artifactId: "art-mix-cut", revisionId: "rev-mix-cut-1" } },
    };
    const asrGenUncached = classifyRevisionSources(asrOnGenerated);
    const asrGenLoaded = classifyRevisionSources(asrOnGenerated, {
      revisions: { "art-gen-cut:rev-gen-cut-1": generatedUpstreamVideo },
    });
    expect(asrGenUncached?.label).toBe("本地语音转写");
    expect(asrGenUncached?.categories.length).toBeGreaterThan(0);
    expect(asrGenLoaded?.label).toBe("本地语音转写");
    expect(asrGenLoaded?.mixed).toBe(false);
    expect(asrGenLoaded?.categories).toEqual(["generated"]);

    const asrMixLoaded = classifyRevisionSources(asrOnMixed, {
      revisions: { "art-mix-cut:rev-mix-cut-1": mixedUpstreamVideo },
    });
    expect(asrMixLoaded?.label).toBe("本地语音转写");
    expect(asrMixLoaded?.mixed).toBe(false);
    expect(asrMixLoaded?.categories).toEqual(["upload", "generated"]);

    // tts_word 字幕不走 local_asr 分支：基于上传源保持「混合（上传 + 生成）」，基于生成配音保持「生成」
    const ttsWordSubtitleOnGenerated: ArtifactRevision = {
      ...localAsrSubtitle,
      revisionId: "rev-sub-tts-gen",
      content: { ...localAsrContent, source: { artifactId: "art-gen-cut", revisionId: "rev-gen-cut-1" }, alignment: "tts_word" },
    };
    const ttsGen = classifyRevisionSources(ttsWordSubtitleOnGenerated, {
      revisions: { "art-gen-cut:rev-gen-cut-1": generatedUpstreamVideo },
    });
    expect(ttsGen?.label).toBe("生成");
    expect(ttsGen?.mixed).toBe(false);

    const ttsWordSubtitleOnUpload: ArtifactRevision = {
      ...localAsrSubtitle,
      revisionId: "rev-sub-tts",
      content: { ...localAsrContent, alignment: "tts_word" },
    };
    const ttsMixed = classifyRevisionSources(ttsWordSubtitleOnUpload, {
      revisions: { "art-raw:rev-raw-1": rawUploadVideo },
    });
    expect(ttsMixed?.label).toBe("混合（上传 + 生成）");
    expect(ttsMixed?.mixed).toBe(true);
  });

  it("目标 5：审阅页版本比较器支持在 v1..v4 间任意下拉切换并按需加载，不重复请求且支持失败重试", async () => {
    const conv = makeConv("conv-compare");
    const makeVideoRev = (n: number, baseId: string | null, durationMs: number, createdAt: string): ArtifactRevision => ({
      artifactId: "art-v",
      revisionId: `rev-v${n}`,
      revisionNumber: n,
      baseRevisionId: baseId,
      requestId: `req-${n}`,
      runId: `run-${n}`,
      digest: `sha256:v${n}`,
      createdAt,
      content: { format: "media", blobId: `blob-v${n}`, mimeType: "video/mp4", durationMs },
    });
    const makeRun = (n: number, createdAt: string): Run => ({
      id: `run-${n}`,
      conversationId: conv.id,
      workId: "work-cmp",
      snapshotId: `snap-${n}`,
      title: `工厂精剪 v${n}`,
      state: "succeeded",
      revision: 1,
      finance: null,
      inputRevisions: [],
      origin: { kind: "local_request", requestId: `req-${n}` },
      createdAt,
      updatedAt: createdAt,
      operations: [{ operationId: `op-${n}`, kind: "render", state: "succeeded", media: null }],
      outputRevisions: [{ artifactId: "art-v", revisionId: `rev-v${n}` }],
      segments: [],
      issue: null,
    });

    const revs: Record<string, ArtifactRevision> = {
      "rev-v1": makeVideoRev(1, null, 11000, "2026-12-25T10:00:00.000Z"),
      "rev-v2": makeVideoRev(2, "rev-v1", 12000, "2026-12-25T10:05:00.000Z"),
      "rev-v3": makeVideoRev(3, "rev-v2", 13000, "2026-12-25T10:10:00.000Z"),
      "rev-v4": makeVideoRev(4, "rev-v3", 14000, "2026-12-25T10:15:00.000Z"),
    };
    const runs: Run[] = [
      makeRun(4, "2026-12-25T10:15:00.000Z"),
      makeRun(3, "2026-12-25T10:10:00.000Z"),
      makeRun(2, "2026-12-25T10:05:00.000Z"),
      makeRun(1, "2026-12-25T10:00:00.000Z"),
    ];
    const work: Work = {
      id: "work-cmp",
      title: "工厂 60 秒精剪",
      revision: 1,
      createdAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T10:15:00.000Z",
      reviewGroups: [{
        id: "grp-video",
        title: "视频成片",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-video",
          label: "主成片",
          role: "video",
          required: true,
          draft: { kind: "artifact_revision", artifactId: "art-v", revisionId: "rev-v4", digest: "sha256:v4" },
          approved: null,
          approvedAt: null,
          confirmationId: null,
          finalizedSource: null,
        }],
      }],
    };
    const head: ArtifactHead = {
      id: "art-v",
      workId: "work-cmp",
      title: "工厂 60 秒精剪",
      kind: "video",
      revisionId: "rev-v4",
      revisionNumber: 4,
      updatedAt: "2026-12-25T10:15:00.000Z",
    };

    let failV2Attempts = 2; // 首次快照预热失败 1 次 + 首次选中按需加载失败 1 次，以验证未缓存加载与错误兜底重试。
    const revFetchCount: Record<string, number> = {};
    installRoutes({
      conversations: [conv],
      snapshots: {
        [conv.id]: makeSnapshot(conv, {
          works: [work],
          artifacts: { items: [head], nextCursor: null, watermark: "wm-a" },
          runs: { items: runs, nextCursor: null, watermark: "wm-r" },
        }),
      },
      onRequest: url => {
        const match = url.match(/\/artifacts\/art-v\/revisions\/([^/?]+)$/);
        if (!match) return null;
        const rid = decodeURIComponent(match[1]!);
        revFetchCount[rid] = (revFetchCount[rid] ?? 0) + 1;
        if (rid === "rev-v2" && failV2Attempts > 0) {
          failV2Attempts -= 1;
          return { status: 503, body: { code: "TEMPORARILY_UNAVAILABLE", message: "暂不可读", requestId: "r-err", retryAction: "retry", currentRevisionId: null } };
        }
        const rev = revs[rid];
        return rev ? { status: 200, body: rev } : null;
      },
    });

    const user = userEvent.setup();
    renderWorkbench(`/agent/${conv.id}`);
    await user.click(await screen.findByRole("button", { name: "查看最新成片 v4" }));
    const countBeforeCompare = { ...revFetchCount };
    await user.click(await screen.findByRole("button", { name: "比较版本" }));

    // 默认对比上一版 v3 vs 当前版 v4，且已缓存修订不发重复请求。
    await waitFor(() => expect(screen.getByRole("button", { name: "上一版 v3（0:13）" })).toBeVisible());
    expect(screen.getByRole("button", { name: "当前版 v4（0:14）" })).toBeVisible();
    expect(revFetchCount["rev-v3"]).toBe(countBeforeCompare["rev-v3"]);

    // 下拉框排除当前查看版 v4，包含 v3 / v2 / v1。
    const select = screen.getByRole("combobox", { name: "选择对比版本" }) as HTMLSelectElement;
    const optionValues = [...select.options].map(opt => opt.value);
    expect(optionValues).toEqual(["rev-v3", "rev-v2", "rev-v1"]);
    expect(select.value).toBe("rev-v3");

    // 任意切换到 v1：更新对比按钮为「对比版 v1（0:11）」，复用缓存不发重复请求。
    const v1CountBefore = revFetchCount["rev-v1"] ?? 0;
    await user.selectOptions(select, "rev-v1");
    await waitFor(() => expect(screen.getByRole("button", { name: "对比版 v1（0:11）" })).toBeVisible());
    expect(revFetchCount["rev-v1"]).toBe(v1CountBefore);

    // 切回 v3：同样不发重复 GET 请求。
    await user.selectOptions(select, "rev-v3");
    await waitFor(() => expect(screen.getByRole("button", { name: "上一版 v3（0:13）" })).toBeVisible());
    expect(revFetchCount["rev-v3"]).toBe(countBeforeCompare["rev-v3"]);

    // 切换到尚未成功缓存的 v2：触发按需加载并在失败后展示错误兜底，点「重试对比」后成功切换且之后复用缓存。
    const v2CountBeforeSelect = revFetchCount["rev-v2"] ?? 0;
    await user.selectOptions(select, "rev-v2");
    const retryBtn = await screen.findByRole("button", { name: "重试对比" });
    expect(revFetchCount["rev-v2"]).toBe(v2CountBeforeSelect + 1);
    await user.click(retryBtn);
    await waitFor(() => expect(screen.getByRole("button", { name: "对比版 v2（0:12）" })).toBeVisible());
    expect(revFetchCount["rev-v2"]).toBe(v2CountBeforeSelect + 2);
    // 再次切走并切回 v2：命中缓存，不再发起网络请求。
    await user.selectOptions(select, "rev-v1");
    await waitFor(() => expect(screen.getByRole("button", { name: "对比版 v1（0:11）" })).toBeVisible());
    await user.selectOptions(select, "rev-v2");
    await waitFor(() => expect(screen.getByRole("button", { name: "对比版 v2（0:12）" })).toBeVisible());
    expect(revFetchCount["rev-v2"]).toBe(v2CountBeforeSelect + 2);

    // 审计回归 [P2-8]：对照试听底部 footerStatusText 跟随所选版本角色（上一版 / 对比版）变化
    await user.click(screen.getByRole("button", { name: "对比版 v2（0:12）" }));
    await waitFor(() => expect(screen.getByText("对照试听对比版")).toBeVisible());
    expect(screen.queryByText("对照试听上一版")).not.toBeInTheDocument();

    await user.selectOptions(select, "rev-v3");
    await waitFor(() => expect(screen.getByRole("button", { name: "上一版 v3（0:13）" })).toBeVisible());
    await user.click(screen.getByRole("button", { name: "上一版 v3（0:13）" }));
    await waitFor(() => expect(screen.getByText("对照试听上一版")).toBeVisible());
  });

  it("审计回归 [P2-8]：未缓存历史视频版本加载期间保持单栏播放器不闪切双栏 Grid，且顶部与底部对比角色文案一致", async () => {
    const conv = makeConv("conv-compare-loading");
    const makeVideoRev = (n: number, baseId: string | null, durationMs: number, createdAt: string): ArtifactRevision => ({
      artifactId: "art-v",
      revisionId: `rev-v${n}`,
      revisionNumber: n,
      baseRevisionId: baseId,
      requestId: `req-${n}`,
      runId: `run-${n}`,
      digest: `sha256:v${n}`,
      createdAt,
      content: { format: "media", blobId: `blob-v${n}`, mimeType: "video/mp4", durationMs },
    });
    const makeRun = (n: number, createdAt: string): Run => ({
      id: `run-${n}`,
      conversationId: conv.id,
      workId: "work-cmp-load",
      snapshotId: `snap-${n}`,
      title: `工厂精剪 v${n}`,
      state: "succeeded",
      revision: 1,
      finance: null,
      inputRevisions: [],
      origin: { kind: "local_request", requestId: `req-${n}` },
      createdAt,
      updatedAt: createdAt,
      operations: [{ operationId: `op-${n}`, kind: "render", state: "succeeded", media: null }],
      outputRevisions: [{ artifactId: "art-v", revisionId: `rev-v${n}` }],
      segments: [],
      issue: null,
    });
    const revs: Record<string, ArtifactRevision> = {
      "rev-v1": makeVideoRev(1, null, 11000, "2026-12-25T10:00:00.000Z"),
      "rev-v2": makeVideoRev(2, "rev-v1", 12000, "2026-12-25T10:05:00.000Z"),
      "rev-v3": makeVideoRev(3, "rev-v2", 13000, "2026-12-25T10:10:00.000Z"),
    };
    const work: Work = {
      id: "work-cmp-load",
      title: "工厂精剪",
      revision: 1,
      createdAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T10:10:00.000Z",
      reviewGroups: [{
        id: "grp-video",
        title: "视频成片",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-video",
          label: "主成片",
          role: "video",
          required: true,
          draft: { kind: "artifact_revision", artifactId: "art-v", revisionId: "rev-v3", digest: "sha256:v3" },
          approved: null,
          approvedAt: null,
          confirmationId: null,
          finalizedSource: null,
        }],
      }],
    };
    const head: ArtifactHead = {
      id: "art-v",
      workId: "work-cmp-load",
      title: "工厂精剪",
      kind: "video",
      revisionId: "rev-v3",
      revisionNumber: 3,
      updatedAt: "2026-12-25T10:10:00.000Z",
    };

    let resolvePendingV1: ((res: Response) => void) | null = null;
    let v1FetchCalls = 0;
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const respond = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.endsWith("/api/agent/v1/bootstrap")) return respond(200, BOOTSTRAP);
      if (url.includes("/api/agent/v1/conversations?")) return respond(200, { items: [conv], nextCursor: null, watermark: "wm-c" });
      if (url.includes(`/conversations/${conv.id}/snapshot`)) {
        return respond(200, makeSnapshot(conv, {
          works: [work],
          artifacts: { items: [head], nextCursor: null, watermark: "wm-a" },
          runs: {
            items: [
              makeRun(3, "2026-12-25T10:10:00.000Z"),
              makeRun(2, "2026-12-25T10:05:00.000Z"),
              makeRun(1, "2026-12-25T10:00:00.000Z"),
            ],
            nextCursor: null,
            watermark: "wm-r",
          },
        }));
      }
      if (url.includes("/edits?")) return respond(200, { items: [], nextCursor: null, watermark: "wm-e" });
      if (url.includes("/budget")) return respond(200, { currency: "CNY", spentMinor: 0, limitMinor: null });
      const match = url.match(/\/artifacts\/art-v\/revisions\/([^/?]+)$/);
      if (match) {
        const rid = decodeURIComponent(match[1]!);
        if (rid === "rev-v1") {
          v1FetchCalls += 1;
          // 首次快照预热快速失败（确保 v1 未进入缓存），随后在用户手动下拉选中时挂起模拟加载中。
          if (v1FetchCalls === 1) {
            return respond(503, { code: "TEMPORARILY_UNAVAILABLE", message: "预热跳过", requestId: "r-skip", retryAction: "retry", currentRevisionId: null });
          }
          return await new Promise<Response>(resolve => {
            resolvePendingV1 = resolve;
          });
        }
        const rev = revs[rid];
        if (rev) return respond(200, rev);
      }
      void init;
      return respond(404, { code: "NOT_FOUND", message: url, requestId: "req-404", retryAction: "none", currentRevisionId: null });
    });
    vi.stubGlobal("fetch", baseFetch);
    vi.stubGlobal("EventSource", FakeEventSource);

    const user = userEvent.setup();
    renderWorkbench(`/agent/${conv.id}`);
    await user.click(await screen.findByRole("button", { name: "查看最新成片 v3" }));
    await user.click(await screen.findByRole("button", { name: "比较版本" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "上一版 v2（0:12）" })).toBeVisible());

    const select = screen.getByRole("combobox", { name: "选择对比版本" }) as HTMLSelectElement;
    await user.selectOptions(select, "rev-v1");

    // 加载在途期间：保持单栏播放器布局，绝不切出 .agent-version-comparison 双列 Grid，仅在控制条提示加载态
    await waitFor(() => expect(screen.getByText("正在读取对比版…")).toBeVisible());
    expect(document.querySelector(".agent-version-comparison")).toBeNull();
    expect(document.querySelector(".agent-review-content[data-synced]")).not.toBeNull();

    // 请求返回后平滑进入单栏同步对比态
    await act(async () => {
      resolvePendingV1?.(new Response(JSON.stringify(revs["rev-v1"]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "对比版 v1（0:11）" })).toBeVisible());
    expect(document.querySelector(".agent-version-comparison")).toBeNull();

    // 切到历史版 v2 并对比「当前最新 v3」试听时，底部文案应为「对照试听当前最新」
    await user.click(screen.getByLabelText("更多审阅操作"));
    await user.click(screen.getByRole("button", { name: "看上一版" }));
    await waitFor(() => expect(screen.getByText("正在看历史版本")).toBeVisible());
    await user.click(await screen.findByRole("button", { name: "比较版本" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "当前最新 v3（0:13）" })).toBeVisible());
    await user.click(screen.getByRole("button", { name: "当前最新 v3（0:13）" }));
    await waitFor(() => expect(screen.getByText("对照试听当前最新")).toBeVisible());
  });
});
