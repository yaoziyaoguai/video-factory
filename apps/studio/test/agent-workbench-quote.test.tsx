import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import {
  applyPausedAnchorQuoteToDraft,
  resolvePausedAnchorChipState,
  resolvePausedAnchorOnSend,
  resolveUniquePlaybackSegment,
  upsertPausedReferenceInText,
  type PlaybackAnchor,
} from "../src/client/agent/work-workbench-model.js";
import { saveReadingView } from "../src/client/agent/workspace-state.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  Bootstrap,
  Conversation,
  Message,
  MessageInput,
  Run,
  RunSegment,
  Snapshot,
  Work,
} from "../src/shared/agent/generated/contracts.js";

type RouteResult = { status: number; body: unknown } | null;

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Set<(event: { data: unknown }) => void>>();
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: { data: unknown }) => void) {
    const existing = this.listeners.get(type) ?? new Set();
    existing.add(listener);
    this.listeners.set(type, existing);
  }
  close() { this.closed = true; }
  emit(type: string, data: unknown) {
    act(() => {
      for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
    });
  }
}

const BOOTSTRAP: Bootstrap = {
  ownerId: "owner-quote",
  displayName: "本地用户",
  models: [{
    binding: { providerId: "pi-faux", modelId: "faux-text-1", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
    name: "本地离线模型（Faux）",
    kind: "text",
    features: [],
    availability: "configured",
    verificationNote: "离线验证。",
    isDefault: true,
  }],
  skills: [],
};

function makeSegment(id: string, title: string, durationMs: number | null, overrides: Partial<RunSegment> = {}): RunSegment {
  return {
    segmentId: id,
    title,
    plan: { artifactId: "plan-1", revisionId: "plan-r1" },
    content: null,
    sourceSectionIds: [],
    media: { format: "media", blobId: `blob-${id}`, mimeType: "video/mp4", durationMs: durationMs ?? 5000 },
    revision: null,
    state: "succeeded",
    startMs: 0,
    durationMs,
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run-v2",
    conversationId: "conv-quote",
    workId: "work-1",
    snapshotId: "snap-1",
    revision: 1,
    state: "succeeded",
    finance: null,
    inputRevisions: [],
    outputRevisions: [{ artifactId: "m1", revisionId: "m1-r2" }],
    operations: [{
      operationId: "op-render",
      kind: "render",
      state: "succeeded",
      media: { format: "media", blobId: "blob-v2", mimeType: "video/mp4", durationMs: 15000 },
      usage: { width: 1920, height: 1080, mediaDurationMs: 15040 },
    }],
    segments: [
      makeSegment("seg-1", "开场镜头", 5000),
      makeSegment("seg-2", "产品特写", 6000),
      makeSegment("seg-3", "收尾空镜", 4000),
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    issue: null,
    title: "混合剪辑",
    origin: { kind: "local_request", requestId: "req-1" },
    ...overrides,
  };
}

function makeAnchor(overrides: Partial<PlaybackAnchor> = {}): PlaybackAnchor {
  return {
    workId: "work-1",
    workTitle: "新品发布",
    artifactId: "m1",
    revisionId: "m1-r2",
    revisionNumber: 2,
    label: "主成片",
    role: "video",
    runId: "run-v2",
    mediaDurationMs: 15000,
    mediaKind: "video",
    currentTimeSec: 7.5,
    durationSec: 15,
    paused: true,
    explicitlyPaused: true,
    isCurrentDraft: true,
    updatedAt: 1000,
    ...overrides,
  };
}

function installWorkbench(options: {
  works?: Work[];
  artifacts?: ArtifactHead[];
  runs?: Run[];
  revisions?: Record<string, ArtifactRevision>;
  messages?: Message[];
} = {}) {
  const conversation: Conversation = { id: "conv-quote", title: "暂停引用回归", revision: 1, updatedAt: "2026-01-01T00:00:00.000Z" };
  const snapshot: Snapshot = {
    conversation,
    eventCursor: "cursor-quote",
    messages: { items: options.messages ?? [], nextCursor: null, watermark: "wm-1" },
    artifacts: { items: options.artifacts ?? [], nextCursor: null, watermark: "wm-1" },
    runs: { items: options.runs ?? [], nextCursor: null, watermark: "wm-1" },
    activeRequestId: null,
    proposals: { items: [], nextCursor: null, watermark: "wm-1" },
    works: options.works ?? [],
    worksNextCursor: null,
    materialBatches: [],
  };
  const revisions = { ...(options.revisions ?? {}) };
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    const call: FetchCall = { url, method: init?.method ?? "GET", body };
    calls.push(call);
    const respond = (result: RouteResult) => {
      if (!result) throw new Error(`未模拟请求：${call.method} ${url}`);
      return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
    };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/bootstrap")) return respond({ status: 200, body: BOOTSTRAP });
    if (call.method === "GET" && url.endsWith("/api/agent/v1/settings/model-connections")) return respond({ status: 200, body: { revision: 0, connections: [], modelStatuses: [] } });
    if (call.method === "GET" && url.endsWith("/api/agent/v1/profile")) return respond({ status: 200, body: { revision: 1, displayName: "本地用户", bio: "" } });
    if (call.method === "GET" && url.endsWith("/api/agent/v1/conversations")) return respond({ status: 200, body: { items: [conversation], nextCursor: null, watermark: "wm-1" } });
    if (call.method === "GET" && url.endsWith(`/conversations/${conversation.id}/snapshot`)) return respond({ status: 200, body: snapshot });
    const workMatch = /\/api\/agent\/v1\/works\/([^/]+)$/.exec(url);
    if (call.method === "GET" && workMatch) {
      const found = snapshot.works.find(item => item.id === workMatch[1]);
      return respond(found ? { status: 200, body: found } : { status: 404, body: { code: "NOT_FOUND", message: "无此作品" } });
    }
    const runMatch = /\/api\/agent\/v1\/runs\/([^/]+)$/.exec(url);
    if (call.method === "GET" && runMatch) {
      const found = snapshot.runs.items.find(item => item.id === runMatch[1]);
      return respond(found ? { status: 200, body: found } : { status: 404, body: { code: "NOT_FOUND", message: "无此制作" } });
    }
    const revMatch = /\/api\/agent\/v1\/artifacts\/([^/]+)\/revisions\/([^/]+)$/.exec(url);
    if (call.method === "GET" && revMatch) {
      const key = `${revMatch[1]}:${revMatch[2]}`;
      return respond(revisions[key] ? { status: 200, body: revisions[key] } : { status: 404, body: { code: "NOT_FOUND", message: "无此修订" } });
    }
    const headMatch = /\/api\/agent\/v1\/artifacts\/([^/]+)$/.exec(url);
    if (call.method === "GET" && headMatch) {
      const found = snapshot.artifacts.items.find(item => item.id === headMatch[1]);
      return respond(found ? { status: 200, body: found } : { status: 404, body: { code: "NOT_FOUND", message: "无此产物" } });
    }
    const msgMatch = /\/api\/agent\/v1\/messages\/([^/]+)$/.exec(url);
    if (call.method === "GET" && msgMatch) {
      const found = snapshot.messages.items.find(item => item.id === msgMatch[1]);
      return respond({
        status: 200,
        body: found ?? {
          id: msgMatch[1]!,
          requestId: null,
          role: "user",
          text: "已提交",
          state: "completed",
          revision: 1,
          target: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          createdSequence: 1,
          references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
          kind: "chat",
          feedback: null,
          librarySelections: [],
        },
      });
    }
    if (call.method === "POST" && url.endsWith("/messages")) {
      const input = call.body as MessageInput;
      const msg: Message = {
        id: `msg-${calls.length}`,
        requestId: `req-${calls.length}`,
        role: "user",
        text: input.text,
        state: "completed",
        revision: 1,
        target: input.target ?? null,
        createdAt: "2026-01-01T00:00:00.000Z",
        createdSequence: snapshot.messages.items.length + 1,
        references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
        kind: "chat",
        feedback: null,
        librarySelections: [],
      };
      snapshot.messages.items.push(msg);
      return respond({ status: 202, body: { requestId: msg.requestId, messageId: msg.id, state: "completed", replayed: false, runId: null } });
    }
    return respond(null);
  }));
  return { calls, snapshot, revisions };
}

function renderWorkbench() {
  return render(
    <MemoryRouter initialEntries={["/agent/conv-quote"]}>
      <Routes>
        <Route path="/agent" element={<AgentWorkbench />} />
        <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
      </Routes>
    </MemoryRouter>,
  );
}

function pauseMedia(media: HTMLVideoElement, currentTime: number, duration: number) {
  Object.defineProperty(media, "paused", { configurable: true, get: () => true });
  Object.defineProperty(media, "duration", { configurable: true, get: () => duration });
  media.currentTime = currentTime;
  fireEvent.pause(media);
}

function sentMessages(calls: readonly FetchCall[]): MessageInput[] {
  return calls
    .filter(call => call.method === "POST" && call.url.endsWith("/messages"))
    .map(call => call.body as MessageInput);
}

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("播放暂停引用与目标绑定规则", () => {
  it("resolveUniquePlaybackSegment：仅唯一可证完整区间才绑段，切片/转场缩时/缺段/独立MP4/音频一律为 null", () => {
    const run = makeRun();

    // 正常 3 段 [0,5000), [5000,11000), [11000,15000]（容器实测 15040ms 在 120ms 容差内）
    expect(resolveUniquePlaybackSegment(makeAnchor({ currentTimeSec: 2.4, mediaDurationMs: 15040 }), [run])?.ref)
      .toEqual({ runId: "run-v2", segmentId: "seg-1" });
    expect(resolveUniquePlaybackSegment(makeAnchor({ currentTimeSec: 5.0 }), [run])?.ref)
      .toEqual({ runId: "run-v2", segmentId: "seg-2" });
    expect(resolveUniquePlaybackSegment(makeAnchor({ currentTimeSec: 14.999 }), [run])?.ref)
      .toEqual({ runId: "run-v2", segmentId: "seg-3" });
    expect(resolveUniquePlaybackSegment(makeAnchor({ currentTimeSec: 15.0 }), [run])?.ref)
      .toEqual({ runId: "run-v2", segmentId: "seg-3" });
    expect(resolveUniquePlaybackSegment(makeAnchor({ currentTimeSec: 15.2 }), [run])).toBeNull();

    // 独立上传 MP4（无 runId）、单镜原片（clip）、音频预览：不猜段
    expect(resolveUniquePlaybackSegment(makeAnchor({ runId: null }), [run])).toBeNull();
    expect(resolveUniquePlaybackSegment(makeAnchor({ role: "clip" }), [run])).toBeNull();
    expect(resolveUniquePlaybackSegment(makeAnchor({ mediaKind: "audio" }), [run])).toBeNull();

    // 转场缩时（3 段总和 15000ms，但成片因转场重叠仅 14500ms 或 14800ms）：不串段
    expect(resolveUniquePlaybackSegment(makeAnchor({ mediaDurationMs: 14500, durationSec: 14.5 }), [run])).toBeNull();
    expect(resolveUniquePlaybackSegment(makeAnchor({ mediaDurationMs: 14800, durationSec: 14.8 }), [run])).toBeNull();

    // 缺段或 ordered_concat（durationMs 为 null）或未完成段或重复 segmentId：不猜段
    const shortSegmentsRun = makeRun({ segments: [makeSegment("seg-1", "开场", 5000), makeSegment("seg-2", "中段", 6000)] });
    expect(resolveUniquePlaybackSegment(makeAnchor({ mediaDurationMs: 15000 }), [shortSegmentsRun])).toBeNull();

    const orderedRun = makeRun({ segments: [makeSegment("seg-1", "开场", null), makeSegment("seg-2", "中段", null)] });
    expect(resolveUniquePlaybackSegment(makeAnchor(), [orderedRun])).toBeNull();

    const pendingRun = makeRun({
      segments: [makeSegment("seg-1", "开场", 5000), makeSegment("seg-2", "中段", 6000, { state: "running" }), makeSegment("seg-3", "结尾", 4000)],
    });
    expect(resolveUniquePlaybackSegment(makeAnchor(), [pendingRun])).toBeNull();

    const dupIdRun = makeRun({
      segments: [makeSegment("seg-1", "开场", 5000), makeSegment("seg-1", "重复", 10000)],
    });
    expect(resolveUniquePlaybackSegment(makeAnchor(), [dupIdRun])).toBeNull();

    // 当前修订本身是输入切片或不在 outputRevisions：切片不串整片
    const inputSliceRun = makeRun({
      segments: [
        makeSegment("seg-1", "开场", 5000, { revision: { artifactId: "m1", revisionId: "m1-r2" } }),
        makeSegment("seg-2", "中段", 10000),
      ],
    });
    expect(resolveUniquePlaybackSegment(makeAnchor(), [inputSliceRun])).toBeNull();

    const otherOutputRun = makeRun({ outputRevisions: [{ artifactId: "m-other", revisionId: "m-other-r1" }] });
    expect(resolveUniquePlaybackSegment(makeAnchor(), [otherOutputRun])).toBeNull();
  });

  it("纯函数预填与发送遵守同一规则：连续引用不重复、不覆盖其他草稿、不暗改已锁定目标", () => {
    const run = makeRun();
    const head: ArtifactHead = { id: "m1", title: "主成片", kind: "video", revisionId: "m1-r2", revisionNumber: 2, workId: "work-1", updatedAt: "2026-01-01T00:00:00.000Z" };
    const ctx = { artifacts: [head], works: [], runs: [run] };
    const t1 = makeAnchor({ currentTimeSec: 2.5 });
    const t2 = makeAnchor({ currentTimeSec: 8.25 });

    // 连续引用：原地替换，绝不产生重复 [定位引用：...]
    const quoted1 = upsertPausedReferenceInText("把字幕字体放大", t1);
    const quoted2 = upsertPausedReferenceInText(quoted1, t2);
    expect(quoted2).toBe("[定位引用：新品发布 · 主成片 v2 · 00:08.250]\n把字幕字体放大");
    expect(quoted2.match(/\[定位引用：/g)).toHaveLength(1);

    // 已有另一草稿目标（script-1）或提案：芯片隐藏、点引用返回 null、发“这里”绝不覆盖或混入视频锚点
    const otherDraft = {
      text: "这里改短两句",
      targetArtifactId: "script-1",
      targetRevisionId: "script-r1",
      targetWorkId: "work-1",
      targetSegment: null,
      targetLabel: null,
      targetTimeSec: null,
      proposalId: null,
    };
    expect(resolvePausedAnchorChipState(otherDraft, t1, ctx)?.visible).toBe(false);
    expect(applyPausedAnchorQuoteToDraft(otherDraft, t1, ctx)).toBeNull();
    const otherSend = resolvePausedAnchorOnSend({ draft: otherDraft, anchor: t1, mode: "new", reusing: false, context: ctx });
    expect(otherSend.text).toBe("这里改短两句");
    expect(otherSend.target).toEqual({ artifactId: "script-1", revisionId: "script-r1", workId: "work-1" });

    // 不带“这里”的显式时间：芯片不提示自动附带，发送不附带暂停锚点
    const explicitTimeDraft = {
      text: "把 00:11 到 00:14 换掉",
      targetArtifactId: null,
      targetRevisionId: null,
      targetWorkId: null,
      targetSegment: null,
      targetLabel: null,
      targetTimeSec: null,
      proposalId: null,
    };
    expect(resolvePausedAnchorChipState(explicitTimeDraft, t1, ctx)?.autoAttachOnSend).toBe(false);
    const explicitSend = resolvePausedAnchorOnSend({ draft: explicitTimeDraft, anchor: t1, mode: "new", reusing: false, context: ctx });
    expect(explicitSend.text).toBe("把 00:11 到 00:14 换掉");
    expect(explicitSend.target).toBeNull();
  });

  it("真实工作台：点「引用」同步绑定版本/时点/唯一段、连续引用更新不重复、直接说「这里」与显式时间规则一致", async () => {
    const rev1Ref = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r1", digest: "sha256:r1" };
    const rev2Ref = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r2", digest: "sha256:r2" };
    const rev1: ArtifactRevision = {
      artifactId: "m1", revisionId: "m1-r1", revisionNumber: 1, baseRevisionId: null, requestId: "req-1", runId: null,
      digest: "sha256:r1", createdAt: "2026-01-01T00:00:00.000Z",
      content: { format: "media", blobId: "blob-v1", mimeType: "video/mp4", durationMs: 14000 },
    };
    const rev2: ArtifactRevision = {
      artifactId: "m1", revisionId: "m1-r2", revisionNumber: 2, baseRevisionId: "m1-r1", requestId: "req-2", runId: "run-v2",
      digest: "sha256:r2", createdAt: "2026-01-01T00:01:00.000Z",
      content: { format: "media", blobId: "blob-v2", mimeType: "video/mp4", durationMs: 15000 },
    };
    const work: Work = {
      id: "work-1", title: "新品发布", revision: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z",
      reviewGroups: [{
        id: "grp-1", title: "成片审阅", revision: 1, nextIntent: null,
        items: [{
          id: "item-v", label: "主成片", role: "video", required: true,
          draft: rev2Ref, approved: rev1Ref, finalizedSource: null, confirmationId: null, approvedAt: null,
        }],
      }],
    };
    saveReadingView("conv-quote", { entry: "work", workId: "work-1", artifactId: null, revisionId: null, runId: null, batchId: null });
    const harness = installWorkbench({
      works: [work],
      artifacts: [{ id: "m1", title: "主成片", kind: "video", revisionId: "m1-r2", revisionNumber: 2, workId: "work-1", updatedAt: "2026-01-01T00:01:00.000Z" }],
      runs: [makeRun()],
      revisions: { "m1:m1-r1": rev1, "m1:m1-r2": rev2 },
    });
    renderWorkbench();

    const video = await screen.findByLabelText<HTMLVideoElement>("视频预览", {}, { timeout: 5000 });
    pauseMedia(video, 2.4, 15);

    // 1. 点击「引用」：立即绑定 target（含唯一 segment seg-1），且收起 paused-anchor-chip 防止重复
    const pausedChip = await screen.findByTestId("paused-anchor-chip");
    expect(pausedChip).toHaveTextContent("暂停位置：新品发布 · 主成片 v2 · 00:02.400");
    await userEvent.click(within(pausedChip).getByRole("button", { name: "引用" }));
    expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument();
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：新品发布 · 主成片 v2 · 00:02.400 · 片段「开场镜头」");

    // 2. 改正文去掉“这里”，拖动到 7.5s（seg-2）再暂停并点击「引用」：同目标更新定位且 [定位引用：...] 绝不重复
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" });
    fireEvent.change(composer, { target: { value: "[定位引用：新品发布 · 主成片 v2 · 00:02.400]\n把背景光调暖" } });
    pauseMedia(video, 7.5, 15);
    const updatedPausedChip = await screen.findByTestId("paused-anchor-chip");
    expect(updatedPausedChip).toHaveTextContent("暂停位置：新品发布 · 主成片 v2 · 00:07.500");
    expect(updatedPausedChip).not.toHaveTextContent("发送自动附带");
    await userEvent.click(within(updatedPausedChip).getByRole("button", { name: "引用" }));
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：新品发布 · 主成片 v2 · 00:07.500 · 片段「产品特写」");
    expect(composer.value).toBe("[定位引用：新品发布 · 主成片 v2 · 00:07.500]\n把背景光调暖");
    expect(composer.value.match(/\[定位引用：/g)).toHaveLength(1);

    // 发送时即便正文不含“这里”，仍严格携带绑定好的 v2 + seg-2
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(1));
    expect(sentMessages(harness.calls)[0]!.target).toEqual({
      artifactId: "m1",
      revisionId: "m1-r2",
      workId: "work-1",
      segment: { runId: "run-v2", segmentId: "seg-2" },
    });
    expect(sentMessages(harness.calls)[0]!.text).toBe("[定位引用：新品发布 · 主成片 v2 · 00:07.500]\n把背景光调暖");

    // 3. 直接说“这里”：与点击「引用」遵守完全相同规则，自动绑定 v2 + seg-3
    pauseMedia(video, 12.3, 15);
    await userEvent.type(composer, "这里加一段收尾音");
    expect(screen.getByTestId("paused-anchor-chip")).toHaveTextContent("发送自动附带");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(2));
    expect(sentMessages(harness.calls)[1]!.target).toEqual({
      artifactId: "m1",
      revisionId: "m1-r2",
      workId: "work-1",
      segment: { runId: "run-v2", segmentId: "seg-3" },
    });
    expect(sentMessages(harness.calls)[1]!.text).toContain("[定位引用：新品发布 · 主成片 v2 · 00:12.300]");

    // 4. 不带“这里”的显式时间：绝不附带当前停在 00:12.300 的暂停锚点或 seg-3
    await userEvent.type(composer, "把 00:01 到 00:04 节奏加快一点");
    expect(screen.getByTestId("paused-anchor-chip")).not.toHaveTextContent("发送自动附带");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(3));
    expect(sentMessages(harness.calls)[2]!.target).toBeNull();
    expect(sentMessages(harness.calls)[2]!.text).toBe("把 00:01 到 00:04 节奏加快一点");
  });

  it("真实工作台：已点「在对话中改这版」可同目标更新定位，不暗改已锁定时点，也不覆盖另一份草稿目标", async () => {
    const videoRef = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r2", digest: "sha256:r2" };
    const scriptRef = { kind: "artifact_revision" as const, artifactId: "s1", revisionId: "s1-r1", digest: "sha256:s1" };
    const videoRev: ArtifactRevision = {
      artifactId: "m1", revisionId: "m1-r2", revisionNumber: 2, baseRevisionId: null, requestId: "req-2", runId: "run-v2",
      digest: "sha256:r2", createdAt: "2026-01-01T00:01:00.000Z",
      content: { format: "media", blobId: "blob-v2", mimeType: "video/mp4", durationMs: 15000 },
    };
    const scriptRev: ArtifactRevision = {
      artifactId: "s1", revisionId: "s1-r1", revisionNumber: 1, baseRevisionId: null, requestId: "req-1", runId: null,
      digest: "sha256:s1", createdAt: "2026-01-01T00:00:00.000Z",
      content: { format: "markdown", text: "# 脚本\n第一句台词。", sections: [{ id: "sec-1", title: "脚本", text: "第一句台词。" }] },
    };
    const work: Work = {
      id: "work-1", title: "新品发布", revision: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z",
      reviewGroups: [{
        id: "grp-1", title: "成片审阅", revision: 1, nextIntent: null,
        items: [
          { id: "item-v", label: "主成片", role: "video", required: true, draft: videoRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
          { id: "item-s", label: "解说脚本", role: "content", required: true, draft: scriptRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
        ],
      }],
    };
    saveReadingView("conv-quote", { entry: "work", workId: "work-1", artifactId: null, revisionId: null, runId: null, batchId: null });
    const harness = installWorkbench({
      works: [work],
      artifacts: [
        { id: "m1", title: "主成片", kind: "video", revisionId: "m1-r2", revisionNumber: 2, workId: "work-1", updatedAt: "2026-01-01T00:01:00.000Z" },
        { id: "s1", title: "解说脚本", kind: "script", revisionId: "s1-r1", revisionNumber: 1, workId: "work-1", updatedAt: "2026-01-01T00:00:00.000Z" },
      ],
      runs: [makeRun()],
      revisions: { "m1:m1-r2": videoRev, "s1:s1-r1": scriptRev },
    });
    renderWorkbench();

    // 1. 先点「提意见」->「在对话中改这版」绑定主成片 v2（无 targetTimeSec）
    const video = await screen.findByLabelText<HTMLVideoElement>("视频预览", {}, { timeout: 5000 });
    await userEvent.click(screen.getByRole("button", { name: "提意见" }));
    await userEvent.click(screen.getByRole("button", { name: /在对话中改这版/ }));
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：新品发布 · 主成片");

    // 2. 暂停在 7.5s：同一目标仍展示暂停芯片，点「引用」同步补充时点与 seg-2
    pauseMedia(video, 7.5, 15);
    const chipAt75 = await screen.findByTestId("paused-anchor-chip");
    await userEvent.click(within(chipAt75).getByRole("button", { name: "引用" }));
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：新品发布 · 主成片 v2 · 00:07.500 · 片段「产品特写」");

    // 3. 拖动到 12.8s 暂停但不点「引用」，直接发送：绝不暗改已锁定的 00:07.500 / seg-2
    pauseMedia(video, 12.8, 15);
    expect(await screen.findByTestId("paused-anchor-chip")).not.toHaveTextContent("发送自动附带");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(1));
    expect(sentMessages(harness.calls)[0]!.target).toEqual({
      artifactId: "m1",
      revisionId: "m1-r2",
      workId: "work-1",
      segment: { runId: "run-v2", segmentId: "seg-2" },
    });
    expect(sentMessages(harness.calls)[0]!.text).toContain("00:07.500");
    expect(sentMessages(harness.calls)[0]!.text).not.toContain("00:12.800");

    // 3b. 再点「在对话中改这版」并暂停在 7.5s，输入不带“这里”的显式时间发送：保留 v2 目标，但不附带 00:07.500 与 seg-2
    await userEvent.click(screen.getByRole("button", { name: /在对话中改这版/ }));
    pauseMedia(video, 7.5, 15);
    const composerForExplicit = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" });
    await userEvent.type(composerForExplicit, "把 00:01 到 00:04 调亮");
    expect(screen.getByTestId("paused-anchor-chip")).not.toHaveTextContent("发送自动附带");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(2));
    expect(sentMessages(harness.calls)[1]!.target).toEqual({
      artifactId: "m1",
      revisionId: "m1-r2",
      workId: "work-1",
    });
    expect(sentMessages(harness.calls)[1]!.text).toBe("把 00:01 到 00:04 调亮");

    // 4. 切到「解说脚本」点「在对话中改这版」，再切回视频暂停：绝不覆盖脚本目标，也不把视频引用混入脚本消息
    await userEvent.click(screen.getByRole("button", { name: /解说脚本/ }));
    await waitFor(() => expect(document.querySelector(".agent-stage-body")).toHaveTextContent("第一句台词"));
    await userEvent.click(screen.getByRole("button", { name: "提意见" }));
    await userEvent.click(screen.getByRole("button", { name: /在对话中改这版/ }));
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：新品发布 · 解说脚本");

    await userEvent.click(screen.getByRole("button", { name: /主成片/ }));
    const videoAgain = await screen.findByLabelText<HTMLVideoElement>("视频预览");
    pauseMedia(videoAgain, 3.2, 15);
    expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument();
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" });
    await userEvent.type(composer, "这里台词改精炼一点");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(3));
    expect(sentMessages(harness.calls)[2]!.target).toEqual({
      artifactId: "s1",
      revisionId: "s1-r1",
      workId: "work-1",
    });
    expect(sentMessages(harness.calls)[2]!.text).toBe("这里台词改精炼一点");
  });

  it("真实工作台：独立上传 MP4 可精确引用绑定且不猜段，继续播放立即收起暂停芯片", async () => {
    const uploadRev: ArtifactRevision = {
      artifactId: "up-1",
      revisionId: "up-1-r1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: null,
      runId: null,
      digest: "sha256:up1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: {
        format: "media",
        blobId: "blob-up1",
        mimeType: "video/mp4",
        durationMs: 12000,
        upload: { fileName: "实拍成片.mp4", sizeBytes: 4096, width: 1920, height: 1080, rights: "owned_or_licensed" },
      },
    };
    saveReadingView("conv-quote", { entry: "artifact", workId: null, artifactId: "up-1", revisionId: "up-1-r1", runId: null, batchId: null });
    const harness = installWorkbench({
      works: [],
      artifacts: [{ id: "up-1", title: "实拍成片.mp4", kind: "video", revisionId: "up-1-r1", revisionNumber: 1, workId: null, updatedAt: "2026-01-01T00:00:00.000Z" }],
      revisions: { "up-1:up-1-r1": uploadRev },
    });
    renderWorkbench();

    const video = await screen.findByLabelText<HTMLVideoElement>("视频预览", {}, { timeout: 5000 });
    pauseMedia(video, 4.25, 12);
    const chip = await screen.findByTestId("paused-anchor-chip");
    expect(chip).toHaveTextContent("暂停位置：实拍成片.mp4 v1 · 00:04.250");
    await userEvent.click(within(chip).getByRole("button", { name: "引用" }));
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：实拍成片.mp4 v1 · 00:04.250");

    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" });
    fireEvent.change(composer, { target: { value: "[定位引用：实拍成片.mp4 v1 · 00:04.250]\n把右下角角标遮住" } });
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(1));
    expect(sentMessages(harness.calls)[0]!.target).toEqual({
      artifactId: "up-1",
      revisionId: "up-1-r1",
      workId: null,
    });
    expect(sentMessages(harness.calls)[0]!.text).toBe("[定位引用：实拍成片.mp4 v1 · 00:04.250]\n把右下角角标遮住");

    // 独立 MP4 恢复播放后，暂停芯片立刻消失
    pauseMedia(video, 6.0, 12);
    expect(await screen.findByTestId("paused-anchor-chip")).toBeVisible();
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    fireEvent.play(video);
    await waitFor(() => expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument());
  });

  it("真实工作台：换版（暂停后新版本到达）禁止按最新误改、旧版只读引用、局部修改后对照/MP4与SRT下载/继续编辑完整可用", async () => {
    const rev1Ref = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r1", digest: "sha256:r1" };
    const rev2Ref = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r2", digest: "sha256:r2" };
    const rev3Ref = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r3", digest: "sha256:r3" };
    const rev1: ArtifactRevision = {
      artifactId: "m1", revisionId: "m1-r1", revisionNumber: 1, baseRevisionId: null, requestId: "req-1", runId: null,
      digest: "sha256:r1", createdAt: "2026-01-01T00:00:00.000Z",
      content: {
        format: "media", blobId: "blob-v1", mimeType: "video/mp4", durationMs: 14000,
        subtitles: { mode: "burn_in", track: { artifactId: "sub-1", revisionId: "sub-r1" } },
      },
    };
    const rev2: ArtifactRevision = {
      artifactId: "m1", revisionId: "m1-r2", revisionNumber: 2, baseRevisionId: "m1-r1", requestId: "req-2", runId: "run-v2",
      digest: "sha256:r2", createdAt: "2026-01-01T00:01:00.000Z",
      content: {
        format: "media", blobId: "blob-v2", mimeType: "video/mp4", durationMs: 15000,
        subtitles: { mode: "burn_in", track: { artifactId: "sub-1", revisionId: "sub-r2" } },
      },
    };
    const rev3: ArtifactRevision = {
      artifactId: "m1", revisionId: "m1-r3", revisionNumber: 3, baseRevisionId: "m1-r2", requestId: "req-3", runId: null,
      digest: "sha256:r3", createdAt: "2026-01-01T00:02:00.000Z",
      content: {
        format: "media", blobId: "blob-v3", mimeType: "video/mp4", durationMs: 15000,
        subtitles: { mode: "burn_in", track: { artifactId: "sub-1", revisionId: "sub-r2" } },
      },
    };
    const work: Work = {
      id: "work-1", title: "新品发布", revision: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z",
      reviewGroups: [{
        id: "grp-1", title: "成片审阅", revision: 1, nextIntent: null,
        items: [{
          id: "item-v", label: "主成片", role: "video", required: true,
          draft: rev2Ref, approved: rev1Ref, finalizedSource: null, confirmationId: null, approvedAt: null,
        }],
      }],
    };
    saveReadingView("conv-quote", { entry: "work", workId: "work-1", artifactId: null, revisionId: null, runId: null, batchId: null });
    const harness = installWorkbench({
      works: [work],
      artifacts: [{ id: "m1", title: "主成片", kind: "video", revisionId: "m1-r2", revisionNumber: 2, workId: "work-1", updatedAt: "2026-01-01T00:01:00.000Z" }],
      runs: [makeRun()],
      revisions: { "m1:m1-r1": rev1, "m1:m1-r2": rev2, "m1:m1-r3": rev3 },
    });
    renderWorkbench();

    // 1. 局部修改后 v2 的下载（MP4 + 导出菜单 SRT）与比较版本（v1/v2 对照）验证
    const v2Video = await screen.findByLabelText<HTMLVideoElement>("视频预览", {}, { timeout: 5000 });
    const mp4Link = screen.getByRole("link", { name: "下载 MP4 成片" });
    expect(mp4Link.getAttribute("href")).toContain("/blobs/blob-v2/content?download=1");
    const exportSummary = document.querySelector<HTMLElement>(".frame-export-menu > summary")!;
    await userEvent.click(exportSummary);
    const srtLink = screen.getByRole("link", { name: "下载 SRT" });
    expect(srtLink.getAttribute("href")).toContain("/artifacts/m1/revisions/m1-r2/subtitles?format=srt");

    // 比较版本：打开同一时间码对照，切到上一版 v1 时程序触发的 pause 绝不能误生成 v2 暂停锚点
    await userEvent.click(screen.getByRole("button", { name: "比较版本" }));
    await waitFor(() => expect(screen.getByRole("group", { name: "在同一时间码比较版本" })).toBeVisible());
    Object.defineProperty(v2Video, "paused", { configurable: true, get: () => false });
    v2Video.currentTime = 4.0;
    vi.spyOn(v2Video, "pause").mockImplementation(() => {
      Object.defineProperty(v2Video, "paused", { configurable: true, get: () => true });
      fireEvent.pause(v2Video);
    });
    await userEvent.click(screen.getByRole("button", { name: /上一版 v1/ }));
    expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument();
    // 切回当前版 v2 并收起对比
    await userEvent.click(screen.getByRole("button", { name: /当前版 v2/ }));
    await userEvent.click(screen.getByRole("button", { name: "收起对比" }));

    // 2. 先在 v2 暂停在 5.5s 并点击「引用」绑定 v2，接着 SSE 推送 v3（暂停/引用后版本变化）
    pauseMedia(v2Video, 5.5, 15);
    await userEvent.click(within(await screen.findByTestId("paused-anchor-chip")).getByRole("button", { name: "引用" }));
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：新品发布 · 主成片 v2 · 00:05.500");

    // 更新模拟服务端状态到 v3，并通过 SSE 通知工作台
    harness.snapshot.artifacts.items[0] = {
      id: "m1", title: "主成片", kind: "video", revisionId: "m1-r3", revisionNumber: 3, workId: "work-1", updatedAt: "2026-01-01T00:02:00.000Z",
    };
    harness.snapshot.works[0] = {
      ...work,
      revision: 3,
      updatedAt: "2026-01-01T00:02:00.000Z",
      reviewGroups: [{
        ...work.reviewGroups[0]!,
        items: [{ ...work.reviewGroups[0]!.items[0]!, draft: rev3Ref }],
      }],
    };
    const sse = FakeEventSource.instances[FakeEventSource.instances.length - 1]!;
    sse.emit("business", { kind: "artifact.changed", entityId: "m1", cursor: "cursor-v3-a" });
    sse.emit("business", { kind: "work.changed", entityId: "work-1", cursor: "cursor-v3-w" });
    await waitFor(() => expect(screen.getByText(/当前最新 v3/)).toBeVisible());

    // 发送已绑定的过期 v2 目标：必须拦下报错，不能静默改到 v3，零 POST
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText(/绑定的修改目标已过期/)).toBeVisible();
    expect(sentMessages(harness.calls)).toHaveLength(0);

    // 清除过期目标并清空输入框后：仍在 v2 画面暂停的锚点立刻自动降为“历史版本”（只读），再点「引用」绝不按最新误改或改到 v3
    await userEvent.click(screen.getByRole("button", { name: "清除修改目标" }));
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" });
    await userEvent.clear(composer);
    const staleChip = await screen.findByTestId("paused-anchor-chip");
    expect(staleChip).toHaveTextContent("暂停位置：新品发布 · 主成片 v2 · 00:05.500，历史版本");
    await userEvent.click(within(staleChip).getByRole("button", { name: "引用" }));
    expect(document.querySelector(".agent-target-chip")).toBeNull();
    expect(composer.value).toContain("[定位引用：新品发布 · 主成片 v2 · 00:05.500，历史版本]");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(1));
    expect(sentMessages(harness.calls)[0]!.target).toBeNull();
    expect(sentMessages(harness.calls)[0]!.text).toContain("v2 · 00:05.500，历史版本");

    // 3. 点「查看最新稿」切到 v3（切换版本立即清理旧 v2 暂停锚点），继续在 v3 上正常对话编辑
    await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-v3");
    });
    expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument();
    const v3Video = screen.getByLabelText<HTMLVideoElement>("视频预览");
    pauseMedia(v3Video, 9.1, 15);
    await userEvent.click(within(await screen.findByTestId("paused-anchor-chip")).getByRole("button", { name: "引用" }));
    expect(document.querySelector(".agent-target-chip")).toHaveTextContent("针对：新品发布 · 主成片 v3 · 00:09.100");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(2));
    expect(sentMessages(harness.calls)[1]!.target).toEqual({
      artifactId: "m1",
      revisionId: "m1-r3",
      workId: "work-1",
    });

    // 4. 点「看上一版」看只读历史版 v2，暂停后点击「引用」：严格只读 target: null，且换点连续引用不重复
    const moreSummary = document.querySelector<HTMLElement>(".agent-review-more > summary")!;
    await userEvent.click(moreSummary);
    await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-v2");
    });
    expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument();
    const oldV2Video = screen.getByLabelText<HTMLVideoElement>("视频预览");
    pauseMedia(oldV2Video, 3.3, 15);
    await userEvent.click(within(await screen.findByTestId("paused-anchor-chip")).getByRole("button", { name: "引用" }));
    expect(document.querySelector(".agent-target-chip")).toBeNull();
    expect(composer.value).toContain("[定位引用：新品发布 · 主成片 v2 · 00:03.300，历史版本]");
    pauseMedia(oldV2Video, 6.6, 15);
    await userEvent.click(within(await screen.findByTestId("paused-anchor-chip")).getByRole("button", { name: "引用" }));
    expect(composer.value).toBe("[定位引用：新品发布 · 主成片 v2 · 00:06.600，历史版本]\n这里需要调整：");
    expect(composer.value.match(/\[定位引用：/g)).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentMessages(harness.calls)).toHaveLength(3));
    expect(sentMessages(harness.calls)[2]!.target).toBeNull();
    expect(sentMessages(harness.calls)[2]!.text).toContain("v2 · 00:06.600，历史版本");
  });
});
