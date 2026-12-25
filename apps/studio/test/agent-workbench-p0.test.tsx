import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { ProposalCard, RunCard } from "../src/client/agent/ProductionCards.js";
import { TaskProgress } from "../src/client/agent/TaskProgress.js";
import {
  canManualCutToOriginalGoal,
  classifyRevisionSources,
  describeDeliveryFacts,
  findCoSourcedTtsPair,
  formatPlaybackTimestamp,
  getProposalAutoEdit,
  getProposalAutoEditReason,
  rankWorkVideoDeliveries,
  summarizeWorkStageStatus,
} from "../src/client/agent/work-workbench-model.js";
import { saveReadingView } from "../src/client/agent/workspace-state.js";
import { revisionFileName } from "../src/shared/agent/download-name.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  Bootstrap,
  Conversation,
  Message,
  MessageInput,
  Proposal,
  ProposalAutoEditReason,
  ProposalAutoEditState,
  Run,
  Snapshot,
  SubtitleTrack,
  Work,
} from "../src/shared/agent/generated/contracts.js";

type RouteResult = { status: number; body: unknown } | null;

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

function installFetch(handler: (url: string, call: FetchCall) => RouteResult | Promise<RouteResult>) {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    const call: FetchCall = { url, method: init?.method ?? "GET", body };
    calls.push(call);
    const result = await handler(url, call);
    if (!result) throw new Error(`测试未模拟的请求：${call.method} ${url}`);
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
  }));
  return calls;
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
  hasListener(type: string) {
    return (this.listeners.get(type)?.size ?? 0) > 0;
  }
  close() { this.closed = true; }
  emit(type: string, data: unknown) {
    act(() => {
      for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
    });
  }
}

// SSE 订阅位于 AgentWorkbench 的被动 useEffect；等待对应会话的未关闭连接并确认监听已挂接后再发事件，避免 DOM 已提交但 effect 尚未 flush 的竞态。
async function waitForActiveEventSource(conversationId = "conv-p0"): Promise<FakeEventSource> {
  const pathFragment = `/conversations/${encodeURIComponent(conversationId)}/events?`;
  let active: FakeEventSource | undefined;
  await waitFor(() => {
    active = [...FakeEventSource.instances]
      .reverse()
      .find(source => !source.closed && source.url.includes(pathFragment) && source.hasListener("business"));
    expect(active).toBeDefined();
  });
  return active!;
}

const BOOTSTRAP: Bootstrap = {
  ownerId: "owner-1",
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

function conversationFixture(id: string, title: string): Conversation {
  return { id, title, revision: 1, updatedAt: "2026-01-01T00:00:00.000Z" };
}

function messageFixture(options: Partial<Message> & Pick<Message, "id" | "role" | "text">): Message {
  return {
    requestId: null,
    state: "completed",
    revision: 1,
    target: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    createdSequence: 1,
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
    kind: "chat",
    feedback: null,
    librarySelections: [],
    ...options,
  };
}

function artifactFixture(
  id: string,
  title: string,
  revisionId: string,
  revisionNumber: number,
  kind: ArtifactHead["kind"] = "video",
  workId: string | null = "work-1",
): ArtifactHead {
  return { id, title, kind, revisionId, revisionNumber, workId, updatedAt: "2026-01-01T00:00:00.000Z" };
}

function flowProposalFixture(options: {
  id: string;
  workId: string;
  title?: string;
  count?: number;
  state?: Proposal["state"];
  acceptedRunId?: string | null;
  priceDisclosure?: string;
  autoEdit?: ProposalAutoEditState | undefined;
  autoEditReason?: ProposalAutoEditReason | undefined;
}): Proposal {
  const count = options.count ?? 1;
  const operations = Array.from({ length: count }, (_, idx) => ({
    operationId: `op-${idx + 1}`,
    outputSlot: `shot_${idx + 1}`,
    kind: "video" as const,
    model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "conn-flow", configurationRevisionId: "cfg-flow" },
    inputs: [{ kind: "text" as const, role: "prompt" as const, text: `镜头 ${idx + 1} 咖啡手冲特写` }] as [{ kind: "text"; role: "prompt"; text: string }],
    parameters: { durationSeconds: 15, aspectRatio: "16:9" as const, resolution: "1080p", audioMode: "none" as const, outputCount: 1 },
    maxCreateAttempts: 1,
    quotePerAttempt: { amountMinor: 0, currency: "CNY" as const },
    priceKind: "estimate" as const,
    externalQuote: {
      channel: "flow_video" as const,
      unit: "flow_video_credits" as const,
      credits: 10,
      maxCredits: 10,
      outputCount: 1,
      quotedAt: "2026-01-01T00:00:00.000Z",
      quoteId: `q-${idx + 1}`,
      expiresAt: "2099-01-01T00:00:00.000Z",
      inputDigest: `sha256:in-${idx + 1}`,
    },
  }));
  return {
    id: options.id,
    conversationId: "conv-p0",
    revision: 1,
    state: options.state ?? "accepted",
    digest: `sha256:${options.id}`,
    expiresAt: "2099-01-01T00:00:00.000Z",
    acceptedRunId: options.acceptedRunId ?? "run-1",
    acceptanceBlocker: null,
    ...(options.autoEdit !== undefined ? { autoEdit: options.autoEdit } : {}),
    ...(options.autoEditReason !== undefined ? { autoEditReason: options.autoEditReason } : {}),
    priceDisclosure: options.priceDisclosure ?? "本次生成 1 条 Flow 原片，核价 10 Flow 视频积分。",
    spec: {
      type: "paid_production",
      purpose: "production",
      title: options.title ?? "手冲咖啡原片",
      workId: options.workId,
      scope: "生成 Flow 原片",
      inputSources: [],
      reviewInputs: [],
      requestSource: { requestId: "req-prop", messageId: "msg-user" },
      operations: [operations[0]!, ...operations.slice(1)],
      finalOutput: { operationId: operations[operations.length - 1]!.operationId, outputSlot: operations[operations.length - 1]!.outputSlot },
      maxSpend: { amountMinor: 0, currency: "CNY" },
    },
  };
}

function runFixture(options: Partial<Run> & Pick<Run, "id" | "workId" | "title" | "state" | "operations">): Run {
  return {
    conversationId: "conv-p0",
    snapshotId: "snap-1",
    revision: 1,
    finance: null,
    inputRevisions: [],
    outputRevisions: [],
    segments: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    issue: null,
    origin: { kind: "proposal", proposalId: "prop-1" },
    ...options,
  };
}

function installWorkbench(options: {
  conversation?: Conversation;
  works?: Work[];
  messages?: Message[];
  artifacts?: ArtifactHead[];
  proposals?: Proposal[];
  runs?: Run[];
  revisions?: Record<string, ArtifactRevision>;
  activeRequestId?: string | null;
  onRequest?: (url: string, call: FetchCall) => RouteResult | Promise<RouteResult>;
} = {}) {
  const conversation = options.conversation ?? conversationFixture("conv-p0", "工作台 P0 测试");
  const snapshot: Snapshot = {
    conversation,
    eventCursor: `cursor-${conversation.id}`,
    messages: { items: options.messages ?? [], nextCursor: null, watermark: "wm-1" },
    artifacts: { items: options.artifacts ?? [], nextCursor: null, watermark: "wm-1" },
    runs: { items: options.runs ?? [], nextCursor: null, watermark: "wm-1" },
    activeRequestId: options.activeRequestId ?? null,
    proposals: { items: options.proposals ?? [], nextCursor: null, watermark: "wm-1" },
    works: options.works ?? [],
    worksNextCursor: null,
    materialBatches: [],
  };
  const revisions = options.revisions ?? {};
  const calls = installFetch(async (url, call) => {
    const custom = await options.onRequest?.(url, call);
    if (custom) return custom;
    if (call.method === "GET" && url.endsWith("/api/agent/v1/bootstrap")) return { status: 200, body: BOOTSTRAP };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/settings/model-connections")) return { status: 200, body: { revision: 0, connections: [], modelStatuses: [] } };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/profile")) return { status: 200, body: { revision: 1, displayName: "本地用户", bio: "" } };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/conversations")) return { status: 200, body: { items: [conversation], nextCursor: null, watermark: "wm-1" } };
    if (call.method === "GET" && url.endsWith(`/conversations/${conversation.id}/snapshot`)) return { status: 200, body: snapshot };
    const workMatch = /\/api\/agent\/v1\/works\/([^/]+)$/.exec(url);
    if (call.method === "GET" && workMatch) {
      const found = snapshot.works.find(item => item.id === workMatch[1]);
      return found ? { status: 200, body: found } : { status: 404, body: { code: "NOT_FOUND", message: "无此作品" } };
    }
    const runMatch = /\/api\/agent\/v1\/runs\/([^/]+)$/.exec(url);
    if (call.method === "GET" && runMatch) {
      const found = snapshot.runs.items.find(item => item.id === runMatch[1]);
      return found ? { status: 200, body: found } : { status: 404, body: { code: "NOT_FOUND", message: "无此制作" } };
    }
    const propMatch = /\/api\/agent\/v1\/proposals\/([^/]+)$/.exec(url);
    if (call.method === "GET" && propMatch) {
      const found = snapshot.proposals.items.find(item => item.id === propMatch[1]);
      return found ? { status: 200, body: found } : { status: 404, body: { code: "NOT_FOUND", message: "无此提案" } };
    }
    const revMatch = /\/api\/agent\/v1\/artifacts\/([^/]+)\/revisions\/([^/]+)$/.exec(url);
    if (call.method === "GET" && revMatch) {
      const key = `${revMatch[1]}:${revMatch[2]}`;
      if (revisions[key]) return { status: 200, body: revisions[key] };
      return { status: 404, body: { code: "NOT_FOUND", message: "无此修订" } };
    }
    const headMatch = /\/api\/agent\/v1\/artifacts\/([^/]+)$/.exec(url);
    if (call.method === "GET" && headMatch) {
      const found = snapshot.artifacts.items.find(item => item.id === headMatch[1]);
      return found ? { status: 200, body: found } : { status: 404, body: { code: "NOT_FOUND", message: "无此产物" } };
    }
    const msgMatch = /\/api\/agent\/v1\/messages\/([^/]+)$/.exec(url);
    if (call.method === "GET" && msgMatch) {
      const found = snapshot.messages.items.find(item => item.id === msgMatch[1]);
      return { status: 200, body: found ?? messageFixture({ id: msgMatch[1]!, role: "user", text: "已提交" }) };
    }
    if (call.method === "POST" && url.endsWith("/messages")) {
      const input = call.body as MessageInput;
      const msg = messageFixture({
        id: `msg-sent-${calls.length}`,
        requestId: `req-sent-${calls.length}`,
        role: "user",
        text: input.text,
        state: "completed",
        createdSequence: snapshot.messages.items.length + 1,
      });
      snapshot.messages.items.push(msg);
      return { status: 202, body: { requestId: msg.requestId, messageId: msg.id, state: "completed", replayed: false, runId: null } };
    }
    return null;
  });
  return { calls, snapshot, revisions };
}

function renderWorkbench(path = "/agent/conv-p0") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/agent" element={<AgentWorkbench />} />
        <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
      </Routes>
    </MemoryRouter>,
  );
}

let narrowViewport = false;

beforeAll(async () => {
  await import("../src/client/agent/WorkStageSurface.js");
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("960") ? narrowViewport : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!window.IntersectionObserver) {
    window.IntersectionObserver = class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      unobserve() {}
      disconnect() {}
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds: readonly number[] = [];
      takeRecords() { return []; }
    };
  }
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
});

beforeEach(() => {
  narrowViewport = false;
  localStorage.clear();
  sessionStorage.clear();
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("EXEC2 P0 工作台体验验收", () => {
  it("重载已受理单条 Flow 原片：左栏提案正文只展开一次，主区显示当前步骤与 0/1 镜而非暂无交付内容", async () => {
    const work: Work = {
      id: "work-coffee",
      title: "手冲咖啡原片",
      revision: 1,
      reviewGroups: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const proposal = flowProposalFixture({ id: "prop-coffee", workId: work.id, title: "手冲咖啡原片", count: 1, state: "accepted", acceptedRunId: "run-coffee" });
    const run = runFixture({
      id: "run-coffee",
      workId: work.id,
      title: "手冲咖啡原片",
      state: "running",
      origin: { kind: "proposal", proposalId: proposal.id },
      operations: [{
        operationId: "op-1",
        kind: "video",
        state: "running",
        media: null,
      }],
    });
    installWorkbench({
      works: [work],
      proposals: [proposal],
      runs: [run],
      messages: [
        messageFixture({
          id: "msg-prop",
          role: "assistant",
          text: "已为你准备好单条手冲咖啡原片提案，请确认后开始制作。",
          createdSequence: 1,
          references: { artifacts: [], proposalIds: [proposal.id], runIds: [], materialBatchIds: [] },
        }),
        messageFixture({
          id: "msg-admit",
          role: "system_notice",
          kind: "notice",
          text: "“手冲咖啡原片”已受理，输入版本已锁定。制作在后台继续，你可以聊其他话题。",
          createdSequence: 2,
          references: { artifacts: [], proposalIds: [proposal.id], runIds: [run.id], materialBatchIds: [] },
        }),
      ],
    });

    renderWorkbench();

    // 主区可见真实步骤和 0/1 镜，而不是“暂无交付内容”
    await waitFor(() => {
      expect(screen.getByText("当前步骤：正在生成视频")).toBeVisible();
      expect(screen.getByText(/已可播放 0 \/ 1 镜/)).toBeVisible();
    }, { timeout: 3000 });
    expect(screen.queryByText("暂无交付内容")).not.toBeInTheDocument();

    // 左栏同一已受理提案正文仅渲染一次，受理通知以紧凑引用条展示
    await waitFor(() => {
      expect(document.querySelectorAll(`[data-proposal-primary="${proposal.id}"]`)).toHaveLength(1);
      expect(document.querySelectorAll(".agent-messages .frame-production-proposal")).toHaveLength(1);
    });
    expect(document.querySelector(`[data-proposal-ref="${proposal.id}"]`)?.textContent).toContain("关联提案：手冲咖啡原片 · 已受理");
  });

  it("结构化 Proposal.autoEdit 全状态与真实产物时长对齐：不靠 priceDisclosure 猜状态，时长优先 media.durationMs", () => {
    // 1. 无 autoEdit 字段的普通提案：即使 priceDisclosure 含相关词也不得误判为自动剪合
    const ordinaryWithMisleadingText = flowProposalFixture({
      id: "prop-plain",
      workId: "work-auto",
      title: "普通提案",
      count: 1,
      state: "ready",
      acceptedRunId: null,
      priceDisclosure: "本次生成 1 条原片（说明中提及自动剪成成片但未开启委托）。",
    });
    expect(getProposalAutoEdit(ordinaryWithMisleadingText)).toBeNull();
    const { rerender } = render(
      <ProposalCard proposal={ordinaryWithMisleadingText} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByText("看完原片后，告诉我怎么剪或合并")).toBeVisible();
    expect(screen.getByRole("button", { name: "确认制作" })).toBeEnabled();

    // 2. planned（待确认）：主按钮明确写出「确认生成并自动剪合」，同时提示本对话模型接续、文本计费、不再购买媒体
    const plannedProposal = flowProposalFixture({
      id: "prop-auto",
      workId: "work-auto",
      title: "海湾 20 秒全委托",
      count: 2,
      state: "ready",
      acceptedRunId: null,
      autoEdit: "planned",
      priceDisclosure: "本次生成 2 条 Flow 原片，核价 20 Flow 视频积分。",
    });
    rerender(
      <ProposalCard proposal={plannedProposal} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.queryByText("看完原片后，告诉我怎么剪或合并")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认生成并自动剪合" })).toBeEnabled();
    expect(screen.getByText(/由本对话模型自动接续剪合成片.*不再购买媒体.*文本模型调用可能计费/)).toBeVisible();

    // 2b. 未受理但取消自动剪合（state=ready, acceptedRunId=null, autoEdit=stopped）：保持「确认制作」可用，不虚构「原片已保留」
    rerender(
      <ProposalCard proposal={{ ...plannedProposal, state: "ready", acceptedRunId: null, autoEdit: "stopped" }} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "确认制作" })).toBeEnabled();
    expect(screen.getByText("已取消自动剪合，确认后只生成原片")).toBeVisible();
    expect(screen.queryByText(/原片已保留/)).not.toBeInTheDocument();

    // 2c. 已受理各状态与取消后按钮按实际状态显示；已受理无成功证据时不虚构已出片
    rerender(
      <ProposalCard proposal={{ ...plannedProposal, state: "accepted", acceptedRunId: "run-dur", autoEdit: "waiting" }} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "已受理 · 等待自动剪合" })).toBeDisabled();
    rerender(
      <ProposalCard proposal={{ ...plannedProposal, state: "accepted", acceptedRunId: "run-dur", autoEdit: "processing" }} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "已受理 · 正在自动剪合" })).toBeDisabled();
    rerender(
      <ProposalCard proposal={{ ...plannedProposal, state: "accepted", acceptedRunId: "run-dur", autoEdit: "submitted" }} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "已受理 · 已交本地剪合" })).toBeDisabled();
    rerender(
      <ProposalCard proposal={{ ...plannedProposal, state: "accepted", acceptedRunId: "run-dur", autoEdit: "stopped" }} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "已受理 · 自动剪合已取消" })).toBeDisabled();
    expect(screen.getByText("已取消自动剪合，生成进度请看制作记录")).toBeVisible();
    expect(screen.queryByText(/原片已保留/)).not.toBeInTheDocument();

    // 3. waiting / processing / submitted / stopped 在 RunCard 分别给出清晰自然中文提示，且时长优先 media.durationMs
    const runWithMutedMedia = runFixture({
      id: "run-dur",
      workId: "work-auto",
      title: "海湾原片",
      state: "succeeded",
      origin: { kind: "proposal", proposalId: plannedProposal.id },
      operations: [
        {
          operationId: "op-1",
          kind: "video",
          state: "succeeded",
          media: { format: "media", blobId: "blob-15s-1", mimeType: "video/mp4", durationMs: 15000 },
          usage: { externalUnit: "flow_video_credits", mediaDurationMs: 15040, width: 1920, height: 1080, resolution: "1080p" },
        },
        {
          operationId: "op-2",
          kind: "video",
          state: "succeeded",
          media: { format: "media", blobId: "blob-15s-2", mimeType: "video/mp4", durationMs: 15000 },
          usage: { externalUnit: "flow_video_credits", mediaDurationMs: 15040, width: 1920, height: 1080, resolution: "1080p" },
        },
      ],
    });
    rerender(
      <RunCard run={runWithMutedMedia} proposals={[{ ...plannedProposal, autoEdit: "waiting" }]} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getAllByText(/实际 15 秒/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/15\.04/)).not.toBeInTheDocument();
    expect(screen.getByText(/取回原片后将由本对话模型自动接续剪合成片/)).toBeVisible();

    rerender(
      <RunCard run={runWithMutedMedia} proposals={[{ ...plannedProposal, autoEdit: "processing" }]} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getByText(/本对话模型正在接续整理并提交本地剪合/)).toBeVisible();

    rerender(
      <RunCard run={runWithMutedMedia} proposals={[{ ...plannedProposal, autoEdit: "submitted" }]} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getByText(/已提交本地剪合渲染，本次自动接续已完成，不会重复剪合/)).toBeVisible();

    // RunCard 无成功原片时（running/failed 且 finished=0）不虚构已保留原片；确有成功原片时才说明原片已保留
    const runningZeroOutput = runFixture({
      ...runWithMutedMedia,
      id: "run-dur-running",
      state: "running",
      operations: [
        { operationId: "op-1", kind: "video", state: "running", media: null },
        { operationId: "op-2", kind: "video", state: "pending", media: null },
      ],
    });
    rerender(
      <RunCard run={runningZeroOutput} proposals={[{ ...plannedProposal, state: "accepted", acceptedRunId: runningZeroOutput.id, autoEdit: "stopped" }]} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getByText("已取消自动剪合，生成进度请看制作记录")).toBeVisible();
    expect(screen.queryByText(/原片已保留/)).not.toBeInTheDocument();

    rerender(
      <RunCard run={runWithMutedMedia} proposals={[{ ...plannedProposal, autoEdit: "stopped" }]} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getByText(/自动剪合已取消，已生成的原片已保留；查看后可手动要求剪辑或合并/)).toBeVisible();

    // 4. 细分反馈区分用户停手、要求变更、执行失败与中性结束（不统一报“自动剪合已取消”，也不虚构已交付草稿）
    const changedProposal = { ...plannedProposal, state: "accepted" as const, acceptedRunId: "run-dur", autoEdit: "stopped" as const, autoEditReason: "instruction_changed" as const };
    expect(getProposalAutoEditReason(changedProposal)).toBe("instruction_changed");
    expect(canManualCutToOriginalGoal("stopped", "instruction_changed")).toBe(false);
    expect(canManualCutToOriginalGoal("stopped", "user_stopped")).toBe(true);
    expect(canManualCutToOriginalGoal("failed", null)).toBe(true);
    expect(canManualCutToOriginalGoal("completed", null)).toBe(true);

    rerender(
      <ProposalCard proposal={changedProposal} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "已受理 · 要求已变更" })).toBeDisabled();
    expect(screen.getByText("已按新要求停止原自动剪合，生成进度请看制作记录")).toBeVisible();

    rerender(
      <RunCard run={runWithMutedMedia} proposals={[changedProposal]} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getByText(/已按新要求停止原自动剪合，已生成的原片已保留/)).toBeVisible();

    const failedProposal = { ...plannedProposal, state: "accepted" as const, acceptedRunId: "run-dur", autoEdit: "failed" as const };
    rerender(
      <ProposalCard proposal={failedProposal} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "已受理 · 自动剪合未完成" })).toBeDisabled();
    expect(screen.getByText(/自动剪合未完成.*不会自动重新付费/)).toBeVisible();

    rerender(
      <RunCard run={runWithMutedMedia} proposals={[failedProposal]} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getByText(/自动剪合未完成，已生成的原片已保留.*不会自动重新付费/)).toBeVisible();

    const completedProposal = { ...plannedProposal, state: "accepted" as const, acceptedRunId: "run-dur", autoEdit: "completed" as const };
    rerender(
      <ProposalCard proposal={completedProposal} onAccept={() => {}} onReply={() => {}} busy={false} onOpen={() => {}} onOpenRun={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "已受理 · 接续已结束" })).toBeDisabled();
    expect(screen.queryByText(/自动剪合已取消/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已交付草稿/)).not.toBeInTheDocument();

    const baseWork: Work = {
      id: "work-auto",
      title: "海湾 20 秒",
      revision: 1,
      reviewGroups: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const statusChanged = summarizeWorkStageStatus({ work: baseWork, runs: [runWithMutedMedia], proposals: [changedProposal], artifacts: [], revisions: {} });
    expect(statusChanged.stepLabel).toBe("原片已保留 · 要求已变更");
    const statusFailed = summarizeWorkStageStatus({ work: baseWork, runs: [runWithMutedMedia], proposals: [failedProposal], artifacts: [], revisions: {} });
    expect(statusFailed.stepLabel).toBe("原片已保留 · 自动剪合未完成");
    expect(statusFailed.stepTone).toBe("warning");
    const statusCompleted = summarizeWorkStageStatus({ work: baseWork, runs: [runWithMutedMedia], proposals: [completedProposal], artifacts: [], revisions: {} });
    expect(statusCompleted.stepLabel).toBe("原片已保留 · 自动接续已结束");
  });

  it("多镜部分就绪可点内联预览 + 换/补一镜与按原目标剪合进入可编辑对话且零 POST", async () => {
    const work: Work = {
      id: "work-multi",
      title: "城市清晨三镜",
      revision: 1,
      reviewGroups: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const proposal = flowProposalFixture({ id: "prop-multi", workId: work.id, title: "城市清晨三镜", count: 3, state: "accepted", acceptedRunId: "run-multi" });
    const run = runFixture({
      id: "run-multi",
      workId: work.id,
      title: "城市清晨三镜",
      state: "running",
      origin: { kind: "proposal", proposalId: proposal.id },
      outputRevisions: [{ artifactId: "art-shot-1", revisionId: "rev-shot-1" }],
      operations: [
        {
          operationId: "op-1",
          kind: "video",
          state: "succeeded",
          media: { format: "media", blobId: "blob-shot-1", mimeType: "video/mp4", durationMs: 15000 },
          usage: { externalUnit: "flow_video_credits", mediaDurationMs: 15040 },
        },
        { operationId: "op-2", kind: "video", state: "running", media: null },
        { operationId: "op-3", kind: "video", state: "failed", media: null },
      ],
    });
    const harness = installWorkbench({
      works: [work],
      proposals: [proposal],
      runs: [run],
      artifacts: [artifactFixture("art-shot-1", "原片 1", "rev-shot-1", 1, "video", work.id)],
      revisions: {
        "art-shot-1:rev-shot-1": {
          artifactId: "art-shot-1",
          revisionId: "rev-shot-1",
          revisionNumber: 1,
          baseRevisionId: null,
          requestId: null,
          runId: run.id,
          digest: "sha256:shot1",
          content: { format: "media", blobId: "blob-shot-1", mimeType: "video/mp4", durationMs: 15000 },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });

    renderWorkbench();

    await waitFor(() => {
      expect(screen.getByText(/已可播放 1 \/ 3 镜/)).toBeVisible();
    });

    // 点开就绪第 1 镜内联预览，带 playsInline；进行中的第 2 镜不可点
    const shot1Btn = screen.getByRole("button", { name: /预览 原片 1/ });
    expect(screen.queryByRole("button", { name: /预览 原片 2/ })).not.toBeInTheDocument();
    await userEvent.click(shot1Btn);
    const previewVideo = await screen.findByLabelText<HTMLVideoElement>("原片 1 视频预览");
    expect(previewVideo.hasAttribute("playsinline") || previewVideo.playsInline).toBe(true);
    expect(previewVideo.getAttribute("src")).toContain("blob-shot-1");

    // 点击「只换这镜」和「补这镜」以及「按原目标剪合」均只填入可编辑输入框，不含多余二次拦截文案，绝不自动 POST / 触发扣费
    await userEvent.click(screen.getByRole("button", { name: "只换这镜" }));
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" });
    expect(composer.value).toContain("只替换「城市清晨三镜」第 1 镜");
    expect(composer.value).not.toContain("确认后再开始渲染");

    await userEvent.click(screen.getByRole("button", { name: "补做 原片 3" }));
    expect(composer.value).toContain("只补做「城市清晨三镜」第 3 镜");

    await userEvent.click(screen.getByRole("button", { name: "按原目标剪合" }));
    expect(composer.value).toContain("请按原目标剪辑合并「城市清晨三镜」");
    expect(composer.value).toContain("只用现有素材");
    expect(composer.value).not.toContain("确认后再开始渲染");

    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("unknown 绝不显示为成功，结束请求与结束运行移除排队残留", () => {
    const unknownRun = runFixture({
      id: "run-unk",
      workId: "work-1",
      title: "待核实生成",
      state: "unknown",
      operations: [
        { operationId: "op-1", kind: "video", state: "succeeded", media: { format: "media", blobId: "b1", mimeType: "video/mp4", durationMs: 5000 } },
        { operationId: "op-2", kind: "video", state: "pending", media: null },
      ],
    });
    const endedRequestMessages: Message[] = [
      messageFixture({ id: "u1", requestId: "req-done", role: "user", text: "旧排队消息", state: "queued", createdSequence: 1 }),
      messageFixture({ id: "a1", requestId: "req-done", role: "assistant", text: "已完成回复", state: "completed", createdSequence: 2 }),
    ];

    const { container, rerender } = render(
      <TaskProgress
        activeRequestId={null}
        messages={endedRequestMessages}
        progress={null}
        runs={[unknownRun]}
        onStop={async () => true}
        onOpenRun={() => {}}
        onOpenWork={() => {}}
      />,
    );

    // 结束请求不残留排队计数；unknown 标记 data-unknown 且绝不报成功
    expect(screen.queryByText(/排队/)).not.toBeInTheDocument();
    expect(container.querySelector(".agent-task-progress[data-unknown]")).not.toBeNull();
    expect(screen.getByText("正在核对原任务")).toBeVisible();
    expect(container.querySelector('.agent-task-run[data-state="unknown"]')).not.toBeNull();

    rerender(
      <RunCard run={unknownRun} onCancel={() => {}} onOpen={() => {}} simulated={false} />,
    );
    expect(screen.getByText(/执行结果待核实，尚未确认成功/)).toBeVisible();
    expect(screen.queryByText(/100%/)).not.toBeInTheDocument();
    expect(container.querySelectorAll('.agent-run-operations li[data-state="unknown"]')).toHaveLength(1);

    // 失败结束的 run 中 pending 步骤应显示“未执行”，不再残留“等待中”
    const failedRun = runFixture({
      id: "run-fail",
      workId: "work-1",
      title: "中途失败任务",
      state: "failed",
      operations: [
        { operationId: "op-1", kind: "video", state: "failed", media: null },
        { operationId: "op-2", kind: "render", state: "pending", media: null },
      ],
    });
    rerender(<RunCard run={failedRun} onCancel={() => {}} onOpen={() => {}} simulated={false} />);
    expect(screen.getByText("未执行")).toBeVisible();
    expect(screen.queryByText("等待中")).not.toBeInTheDocument();
  });

  it("多作品与旧版本：状态事件发现新产物 head 与修订，但不抢走当前所选作品与旧版本", async () => {
    const rev1Ref = { kind: "artifact_revision" as const, artifactId: "art-a", revisionId: "art-a-rev-1", digest: "sha256:a1" };
    const rev2Ref = { kind: "artifact_revision" as const, artifactId: "art-a", revisionId: "art-a-rev-2", digest: "sha256:a2" };
    const workA: Work = {
      id: "work-a",
      title: "作品甲",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      reviewGroups: [{
        id: "g-a",
        title: "视频交付",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-a",
          label: "主成片",
          role: "video",
          required: true,
          draft: rev1Ref,
          approved: null,
          finalizedSource: null,
          confirmationId: null,
          approvedAt: null,
        }],
      }],
    };
    const workB: Work = {
      id: "work-b",
      title: "作品乙",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [],
    };
    saveReadingView("conv-p0", { entry: "work", workId: "work-a", artifactId: null, revisionId: null, runId: null, batchId: null });
    const harness = installWorkbench({
      works: [workA, workB],
      artifacts: [artifactFixture("art-a", "主成片", "art-a-rev-1", 1, "video", "work-a")],
      revisions: {
        "art-a:art-a-rev-1": {
          artifactId: "art-a",
          revisionId: "art-a-rev-1",
          revisionNumber: 1,
          baseRevisionId: null,
          requestId: null,
          runId: "run-a1",
          digest: "sha256:a1",
          content: { format: "media", blobId: "blob-a-v1", mimeType: "video/mp4", durationMs: 15000 },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        "art-a:art-a-rev-2": {
          artifactId: "art-a",
          revisionId: "art-a-rev-2",
          revisionNumber: 2,
          baseRevisionId: "art-a-rev-1",
          requestId: null,
          runId: "run-a2",
          digest: "sha256:a2",
          content: { format: "media", blobId: "blob-a-v2", mimeType: "video/mp4", durationMs: 18000 },
          createdAt: "2026-01-02T00:00:00.000Z",
        },
      },
      runs: [
        runFixture({ id: "run-a1", workId: "work-a", title: "甲 v1", state: "succeeded", outputRevisions: [{ artifactId: "art-a", revisionId: "art-a-rev-1" }], operations: [{ operationId: "op-1", kind: "render", state: "succeeded", media: { format: "media", blobId: "blob-a-v1", mimeType: "video/mp4", durationMs: 15000 } }] }),
      ],
    });

    renderWorkbench();

    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-a-v1");
    });
    const sse = await waitForActiveEventSource();

    // 后台同时发生：作品甲 run-a2 产出 v2，作品乙新增 art-b 产物
    harness.snapshot.artifacts.items = [
      artifactFixture("art-a", "主成片", "art-a-rev-2", 2, "video", "work-a"),
      artifactFixture("art-b", "乙视频", "art-b-rev-1", 1, "video", "work-b"),
    ];
    harness.snapshot.runs.items.push(runFixture({
      id: "run-a2",
      workId: "work-a",
      title: "甲 v2",
      state: "succeeded",
      revision: 2,
      outputRevisions: [{ artifactId: "art-a", revisionId: "art-a-rev-2" }],
      operations: [{ operationId: "op-1", kind: "render", state: "succeeded", media: { format: "media", blobId: "blob-a-v2", mimeType: "video/mp4", durationMs: 18000 } }],
    }));
    harness.snapshot.works[0] = {
      ...workA,
      revision: 2,
      reviewGroups: [{
        ...workA.reviewGroups[0]!,
        revision: 2,
        items: [{ ...workA.reviewGroups[0]!.items[0]!, draft: rev2Ref }],
      }],
    };
    harness.snapshot.works[1] = {
      ...workB,
      revision: 2,
      updatedAt: "2026-01-03T00:00:00.000Z",
      reviewGroups: [{
        id: "g-b",
        title: "交付",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-b",
          label: "乙成片",
          role: "video",
          required: true,
          draft: { kind: "artifact_revision", artifactId: "art-b", revisionId: "art-b-rev-1", digest: "sha256:b1" },
          approved: null,
          finalizedSource: null,
          confirmationId: null,
          approvedAt: null,
        }],
      }],
    };

    sse.emit("business", { eventId: "e-run-a2", kind: "run.changed", entityId: "run-a2", entityVersion: 2 });
    sse.emit("business", { eventId: "e-work-a", kind: "work.changed", entityId: "work-a", entityVersion: 2 });
    sse.emit("business", { eventId: "e-work-b", kind: "work.changed", entityId: "work-b", entityVersion: 2 });

    // 发现了 art-b head 与 art-a-rev-2，且当前仍停留在作品甲的旧版 v1，并支持旧版对比最新版 v2！
    await waitFor(() => {
      expect(harness.calls.some(call => call.url.endsWith("/artifacts/art-b"))).toBe(true);
      expect(harness.calls.some(call => call.url.endsWith("/artifacts/art-a/revisions/art-a-rev-2"))).toBe(true);
      expect(screen.getByText("正在看旧版本，不能在这里确认；请回到最新稿。")).toBeVisible();
    });
    expect(screen.getByRole("region", { name: "创作：作品甲" })).toBeInTheDocument();
    expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-a-v1");
    expect(screen.getByRole("button", { name: "比较版本" })).toBeVisible();
    expect(screen.getByRole("button", { name: "恢复 v1" })).toBeVisible();
  });

  it("统一来源（上传/已采用免费/生成/混合）、交付信息、窄屏暂停说“这里”准确指向版本与秒数", async () => {
    // 1. 纯投影验证四种统一来源分类 + 画幅时长
    const uploadRev: ArtifactRevision = {
      artifactId: "u1", revisionId: "u1-r1", revisionNumber: 1, baseRevisionId: null, requestId: null, runId: null, digest: "d1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: { format: "media", blobId: "bu1", mimeType: "video/mp4", durationMs: 12000, upload: { fileName: "实拍.mp4", sizeBytes: 1000, width: 1920, height: 1080, rights: "owned_or_licensed" } },
    };
    const freeRev: ArtifactRevision = {
      artifactId: "f1", revisionId: "f1-r1", revisionNumber: 1, baseRevisionId: null, requestId: null, runId: null, digest: "d2",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: {
        format: "media", blobId: "bf1", mimeType: "video/mp4", durationMs: 8000,
        sources: [{ provider: "pexels", assetId: "p1", title: "海浪", creatorName: "摄影师", creatorUrl: null, sourceUrl: "https://pexels.com/1", licenseUrl: "https://pexels.com/license", licenseName: "Pexels", licenseVersion: null, acquiredAt: "2026-01-01T00:00:00.000Z", attributionText: "Pexels" }],
      },
    };
    const genRev: ArtifactRevision = {
      artifactId: "g1", revisionId: "g1-r1", revisionNumber: 1, baseRevisionId: null, requestId: null, runId: "run-gen", digest: "d3",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: { format: "media", blobId: "bg1", mimeType: "video/mp4", durationMs: 15000 },
    };
    const mixedRev: ArtifactRevision = {
      artifactId: "m1", revisionId: "m1-r2", revisionNumber: 2, baseRevisionId: "m1-r1", requestId: null, runId: "run-mix", digest: "d4",
      createdAt: "2026-01-01T00:00:00.000Z",
      creationBinding: {
        runId: "run-mix",
        workId: "work-mix",
        groupId: "g-v",
        itemId: "item-v",
        purpose: "production",
        inputSources: [
          { kind: "artifact_revision", artifactId: "u1", revisionId: "u1-r1", digest: "d1" },
          { kind: "artifact_revision", artifactId: "f1", revisionId: "f1-r1", digest: "d2" },
          { kind: "artifact_revision", artifactId: "g1", revisionId: "g1-r1", digest: "d3" },
        ],
        reviewInputs: [],
      },
      content: { format: "media", blobId: "bm1", mimeType: "video/mp4", durationMs: 15000 },
    };
    expect(classifyRevisionSources(uploadRev)?.label).toBe("上传");
    expect(classifyRevisionSources(freeRev)?.label).toBe("已采用免费");
    expect(classifyRevisionSources(genRev)?.label).toBe("生成");
    const mixedSummary = classifyRevisionSources(mixedRev, {
      revisions: { "u1:u1-r1": uploadRev, "f1:f1-r1": freeRev, "g1:g1-r1": genRev },
    });
    expect(mixedSummary?.mixed).toBe(true);
    expect(mixedSummary?.label).toBe("混合（上传 + 已采用免费 + 生成）");
    expect(describeDeliveryFacts(uploadRev)?.frameDurationLabel).toBe("16:9（1920×1080） · 12 秒");

    // 2. 窄屏移动端：交付展示 + 一键下载 + 暂停视频说“这里”准确附带版本与秒数 + 旧版暂停不触发过期拒绝
    narrowViewport = true;
    const rev1Ref = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r1", digest: "sha256:m1" };
    const rev2Ref = { kind: "artifact_revision" as const, artifactId: "m1", revisionId: "m1-r2", digest: "sha256:m2" };
    const work: Work = {
      id: "work-mix",
      title: "海风旅拍",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [{
        id: "g-v",
        title: "视频成片",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-v",
          label: "主成片",
          role: "video",
          required: true,
          draft: rev2Ref,
          approved: null,
          finalizedSource: null,
          confirmationId: null,
          approvedAt: null,
        }],
      }],
    };
    const mixRun = runFixture({
      id: "run-mix",
      workId: "work-mix",
      title: "混合渲染",
      state: "succeeded",
      segments: [
        {
          segmentId: "seg-up",
          title: "实拍开场",
          plan: { artifactId: "art-plan", revisionId: "plan-r1" },
          content: null,
          sourceSectionIds: [],
          media: { format: "media", blobId: "bu1", mimeType: "video/mp4", durationMs: 5000, upload: { fileName: "实拍.mp4", sizeBytes: 1000, width: 1920, height: 1080, rights: "owned_or_licensed" } },
          revision: null,
          state: "succeeded",
          startMs: 0,
          durationMs: 5000,
        },
        {
          segmentId: "seg-free",
          title: "免费海浪",
          plan: { artifactId: "art-plan", revisionId: "plan-r1" },
          content: null,
          sourceSectionIds: [],
          media: { format: "media", blobId: "bf1", mimeType: "video/mp4", durationMs: 5000, sources: [{ provider: "pexels", assetId: "p1", title: "海浪", creatorName: "摄影师", creatorUrl: null, sourceUrl: "https://pexels.com/1", licenseUrl: "https://pexels.com/license", licenseName: "Pexels", licenseVersion: null, acquiredAt: "2026-01-01T00:00:00.000Z", attributionText: "Pexels" }] },
          revision: null,
          state: "succeeded",
          startMs: 5000,
          durationMs: 5000,
        },
      ],
      operations: [
        {
          operationId: "op-gen",
          kind: "video",
          state: "succeeded",
          media: { format: "media", blobId: "bg1", mimeType: "video/mp4", durationMs: 5000 },
        },
        {
          operationId: "op-render",
          kind: "render",
          state: "succeeded",
          media: { format: "media", blobId: "bm1", mimeType: "video/mp4", durationMs: 15000 },
          usage: { width: 1920, height: 1080, mediaDurationMs: 15040 },
        },
      ],
    });
    saveReadingView("conv-p0", { entry: "work", workId: "work-mix", artifactId: null, revisionId: null, runId: null, batchId: null });
    const harness = installWorkbench({
      works: [work],
      artifacts: [artifactFixture("m1", "主成片", "m1-r2", 2, "video", "work-mix")],
      runs: [mixRun],
      revisions: {
        "u1:u1-r1": uploadRev,
        "f1:f1-r1": freeRev,
        "g1:g1-r1": genRev,
        "m1:m1-r1": { ...mixedRev, revisionId: "m1-r1", revisionNumber: 1, baseRevisionId: null, content: { format: "media", blobId: "bm1-v1", mimeType: "video/mp4", durationMs: 14000 } },
        "m1:m1-r2": mixedRev,
      },
    });

    renderWorkbench();

    // 毫秒级时间精度核对：不截断 5.9 -> 05，不把 5.375 粗略舍入为 5.4 秒
    expect(formatPlaybackTimestamp(5.375).clock).toBe("00:05.375");
    expect(formatPlaybackTimestamp(5.9).clock).toBe("00:05.900");
    expect(formatPlaybackTimestamp(15).clock).toBe("00:15");

    // 交付信息 bar 展现混合来源、画幅时长与移动端首屏 1-tap 直接下载链接（位于播放器上方、不重复渲染底部下载，且不重复主标题）
    await waitFor(() => {
      expect(screen.getByText(/来源：混合（上传 \+ 已采用免费 \+ 生成）/)).toBeVisible();
      expect(screen.getByText("16:9（1920×1080） · 15 秒")).toBeVisible();
    });
    const metaBar = document.querySelector(".agent-delivery-meta-bar") as HTMLElement;
    const downloadLinks = screen.getAllByRole("link", { name: /下载 MP4 成片/ });
    expect(downloadLinks).toHaveLength(1);
    expect(metaBar.contains(downloadLinks[0]!)).toBe(true);
    expect(downloadLinks[0]!.getAttribute("href")).toContain("/blobs/bm1/content?download=1");
    // 已渲染成片不再堆砌原片动作「按原目标剪合」
    expect(within(metaBar).queryByRole("button", { name: /按原目标剪合/ })).not.toBeInTheDocument();

    // 暂停 v2 在 5.375 秒 -> 点「局部修改」：仅显示单一清晰目标条（不再叠加 paused-anchor-chip），时间精确到 00:05.375，绝不自动发
    const video = await screen.findByLabelText<HTMLVideoElement>("视频预览");
    expect(video.hasAttribute("playsinline") || video.playsInline).toBe(true);
    Object.defineProperty(video, "paused", { configurable: true, get: () => true });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 15 });
    video.currentTime = 5.375;
    fireEvent.pause(video);

    const localEditBtn = await screen.findByRole("button", { name: "局部修改 · 00:05.375" });
    await userEvent.click(localEditBtn);
    expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument();
    const targetChip = document.querySelector(".agent-target-chip") as HTMLElement;
    expect(targetChip).toHaveTextContent("针对：海风旅拍 · 主成片 v2 · 00:05.375");
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" });
    expect(composer.value).toBe("修改「海风旅拍 · 主成片」 v2 的 00:05.375 处：");
    expect(harness.calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(0);

    // 清除绑定目标后，恢复展示单一暂停芯片；直接输入“这里画面太暗了”并发送 -> 精确带出 v2 与 00:05.375 及 target
    await userEvent.click(screen.getByRole("button", { name: "清除修改目标" }));
    await userEvent.clear(composer);
    expect(await screen.findByTestId("paused-anchor-chip")).toHaveTextContent("暂停位置：海风旅拍 · 主成片 v2 · 00:05.375");
    await userEvent.type(composer, "这里画面太暗了");
    expect(screen.getByTestId("paused-anchor-chip")).toHaveTextContent("发送自动附带");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(harness.calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1);
    });
    const firstSent = harness.calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body as MessageInput;
    expect(firstSent.text).toContain("[定位引用：海风旅拍 · 主成片 v2 · 00:05.375]");
    expect(firstSent.text).toContain("这里画面太暗了");
    expect(firstSent.target).toEqual({ artifactId: "m1", revisionId: "m1-r2", workId: "work-mix" });

    // 关闭对话抽屉，切到历史版本 v1，暂停在 5.9 秒再说“这里更好”：准确指向 v1 与 00:05.900（绝不截断为 00:05）且不报过期目标错误
    await userEvent.click(screen.getByRole("button", { name: "关闭对话" }));
    const moreSummary = document.querySelector<HTMLElement>(".agent-review-more > summary")!;
    await userEvent.click(moreSummary);
    await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("bm1-v1");
    });
    const oldVideo = screen.getByLabelText<HTMLVideoElement>("视频预览");
    Object.defineProperty(oldVideo, "paused", { configurable: true, get: () => true });
    Object.defineProperty(oldVideo, "duration", { configurable: true, get: () => 14 });
    oldVideo.currentTime = 5.9;
    fireEvent.pause(oldVideo);

    await userEvent.click(screen.getByRole("button", { name: "展开对话" }));
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "这里节奏更好");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(harness.calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(2);
    });
    const secondSent = harness.calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))[1]!.body as MessageInput;
    expect(secondSent.text).toContain("[定位引用：海风旅拍 · 主成片 v1 · 00:05.900，历史版本]");
    expect(secondSent.target).toBeNull();
    expect(screen.queryByText(/绑定的修改目标已过期/)).not.toBeInTheDocument();
  });

  it("TTS 原配音与完全同源字幕：同组一次显式同认、单点不暗认、跨组串行第二步失败可恢复、非同源与手改严禁串联", async () => {
    const voiceRef = { kind: "artifact_revision" as const, artifactId: "art-voice", revisionId: "voice-r1", digest: "sha256:v1" };
    const subRef = { kind: "artifact_revision" as const, artifactId: "art-sub", revisionId: "sub-r1", digest: "sha256:s1" };
    const voiceRev: ArtifactRevision = {
      artifactId: "art-voice",
      revisionId: "voice-r1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-v",
      runId: null,
      digest: "sha256:v1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: {
        format: "media",
        blobId: "blob-voice",
        mimeType: "audio/mpeg",
        durationMs: 4200,
        dub: {
          voice: "zh-CN-XiaoxiaoNeural",
          text: "清晨第一杯手冲咖啡。",
          rate: "+0%",
          granularity: "word",
          boundaries: [],
        },
      },
    };
    const validSubTrack: SubtitleTrack = {
      format: "subtitles",
      source: { artifactId: "art-voice", revisionId: "voice-r1" },
      alignment: "tts_word",
      stylePreset: "clean_bottom",
      cues: [{ id: "c1", startMs: 0, endMs: 4200, text: "清晨第一杯手冲咖啡。" }],
    };
    const validSubRev: ArtifactRevision = {
      artifactId: "art-sub",
      revisionId: "sub-r1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-s",
      runId: null,
      digest: "sha256:s1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: validSubTrack,
    };

    // 1. 纯逻辑验证非同源/手改/脏草稿均严格拦截（不串）
    const makeWork = (sameGroup: boolean): Work => ({
      id: "work-tts",
      title: "旁白配音作品",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: sameGroup
        ? [{
            id: "g-audio",
            title: "配音与字幕",
            revision: 1,
            nextIntent: null,
            items: [
              { id: "it-voice", label: "配音", role: "voice", required: true, draft: voiceRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
              { id: "it-sub", label: "字幕", role: "subtitle", required: true, draft: subRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
            ],
          }]
        : [
            {
              id: "g-voice",
              title: "配音",
              revision: 1,
              nextIntent: null,
              items: [{ id: "it-voice", label: "配音", role: "voice", required: true, draft: voiceRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
            },
            {
              id: "g-sub",
              title: "字幕",
              revision: 1,
              nextIntent: null,
              items: [{ id: "it-sub", label: "字幕", role: "subtitle", required: true, draft: subRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
            },
          ],
    });

    const sameWork = makeWork(true);
    const voiceGroup = sameWork.reviewGroups[0]!;
    const voiceItem = voiceGroup.items[0]!;

    // ASR 字幕不串
    const asrBlocked = findCoSourcedTtsPair({
      work: sameWork,
      currentGroup: voiceGroup,
      currentItem: voiceItem,
      viewingOld: false,
      hearingPrevious: false,
      revisions: {
        "art-voice:voice-r1": voiceRev,
        "art-sub:sub-r1": { ...validSubRev, content: { ...validSubTrack, alignment: "local_asr" } },
      },
    });
    expect(asrBlocked.kind).toBe("blocked");

    // 指向旧版配音的字幕不串
    const staleSourceBlocked = findCoSourcedTtsPair({
      work: sameWork,
      currentGroup: voiceGroup,
      currentItem: voiceItem,
      viewingOld: false,
      hearingPrevious: false,
      revisions: {
        "art-voice:voice-r1": voiceRev,
        "art-sub:sub-r1": { ...validSubRev, content: { ...validSubTrack, source: { artifactId: "art-voice", revisionId: "voice-r0" } } },
      },
    });
    expect(staleSourceBlocked.kind).toBe("blocked");

    // 手改保存的字幕（baseRevisionId !== null && requestId === null）不串
    const manualEditBlocked = findCoSourcedTtsPair({
      work: sameWork,
      currentGroup: voiceGroup,
      currentItem: voiceItem,
      viewingOld: false,
      hearingPrevious: false,
      revisions: {
        "art-voice:voice-r1": voiceRev,
        "art-sub:sub-r1": { ...validSubRev, baseRevisionId: "sub-r0", requestId: null },
      },
    });
    expect(manualEditBlocked.kind).toBe("blocked");

    // 文字被改动不串
    const textChangedBlocked = findCoSourcedTtsPair({
      work: sameWork,
      currentGroup: voiceGroup,
      currentItem: voiceItem,
      viewingOld: false,
      hearingPrevious: false,
      revisions: {
        "art-voice:voice-r1": voiceRev,
        "art-sub:sub-r1": { ...validSubRev, content: { ...validSubTrack, cues: [{ id: "c1", startMs: 0, endMs: 4200, text: "改过的字幕文案。" }] } },
      },
    });
    expect(textChangedBlocked.kind).toBe("blocked");

    // 存在未保存校对缓冲不串
    const dirtyBlocked = findCoSourcedTtsPair({
      work: sameWork,
      currentGroup: voiceGroup,
      currentItem: voiceItem,
      viewingOld: false,
      hearingPrevious: false,
      revisions: { "art-voice:voice-r1": voiceRev, "art-sub:sub-r1": validSubRev },
      buffers: new Map([["captions:art-sub:sub-r1", {}]]),
    });
    expect(dirtyBlocked.kind).toBe("blocked");

    // 2. 同组 UI：单击普通「认可 v1」绝不暗认字幕；点击显式「同时认可配音 v1 与同源字幕 v1」一次同组提交两项
    saveReadingView("conv-p0", { entry: "work", workId: "work-tts", artifactId: null, revisionId: null, runId: null, batchId: null });
    const sameHarness = installWorkbench({
      works: [sameWork],
      artifacts: [
        artifactFixture("art-voice", "配音", "voice-r1", 1, "audio", "work-tts"),
        artifactFixture("art-sub", "字幕", "sub-r1", 1, "file", "work-tts"),
      ],
      revisions: {
        "art-voice:voice-r1": voiceRev,
        "art-sub:sub-r1": validSubRev,
      },
    });

    const ui1 = renderWorkbench();
    const coApproveBtn = await screen.findByRole("button", { name: "同时认可配音 v1 与同源字幕 v1" });
    const coPreview = screen.getByRole("region", { name: "同源配音与字幕对照" });
    expect(within(coPreview).getByText("清晨第一杯手冲咖啡。")).toBeVisible();

    // 先点普通单项「认可 v1」，验证只提交配音一项（不暗认字幕）
    await userEvent.click(screen.getByRole("button", { name: /认可 v1 · 配音/ }));
    await waitFor(() => {
      expect(sameHarness.calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1);
    });
    const singleConfirm = (sameHarness.calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body as MessageInput).reviewConfirmation;
    expect(singleConfirm).toMatchObject({ workId: "work-tts", groupId: "g-audio", action: "approve", items: [{ itemId: "it-voice" }] });
    ui1.unmount();

    // 重新挂载测试显式同组一次同认（同时带 voice 与 subtitle 两项）
    localStorage.clear();
    saveReadingView("conv-p0", { entry: "work", workId: "work-tts", artifactId: null, revisionId: null, runId: null, batchId: null });
    const sameHarness2 = installWorkbench({
      works: [makeWork(true)],
      artifacts: [
        artifactFixture("art-voice", "配音", "voice-r1", 1, "audio", "work-tts"),
        artifactFixture("art-sub", "字幕", "sub-r1", 1, "file", "work-tts"),
      ],
      revisions: { "art-voice:voice-r1": voiceRev, "art-sub:sub-r1": validSubRev },
    });
    const ui2 = renderWorkbench();
    const coBtn2 = await screen.findByRole("button", { name: "同时认可配音 v1 与同源字幕 v1" });
    expect(screen.getByText("仅确认配音 v1 和字幕 v1，不影响其他内容。")).toBeVisible();
    await userEvent.click(coBtn2);
    await waitFor(() => {
      expect(sameHarness2.calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1);
    });
    const combined = (sameHarness2.calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body as MessageInput).reviewConfirmation;
    expect(combined).toMatchObject({
      workId: "work-tts",
      groupId: "g-audio",
      action: "approve",
      items: [
        { itemId: "it-voice", source: { artifactId: "art-voice", revisionId: "voice-r1" } },
        { itemId: "it-sub", source: { artifactId: "art-sub", revisionId: "sub-r1" } },
      ],
    });
    ui2.unmount();

    // 3. 跨组串行同认 + 第二步失败可恢复重试（仅重发第二步字幕确认）
    localStorage.clear();
    saveReadingView("conv-p0", { entry: "work", workId: "work-tts", artifactId: null, revisionId: null, runId: null, batchId: null });
    let subConfirmCalls = 0;
    const crossWork = makeWork(false);
    const crossHarness = installWorkbench({
      works: [crossWork],
      artifacts: [
        artifactFixture("art-voice", "配音", "voice-r1", 1, "audio", "work-tts"),
        artifactFixture("art-sub", "字幕", "sub-r1", 1, "file", "work-tts"),
      ],
      revisions: { "art-voice:voice-r1": voiceRev, "art-sub:sub-r1": validSubRev },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          const input = call.body as MessageInput;
          const rc = input.reviewConfirmation;
          if (rc && "groupId" in rc && rc.groupId === "g-voice") {
            crossHarness.snapshot.works[0] = {
              ...crossHarness.snapshot.works[0]!,
              revision: 2,
              reviewGroups: [
                {
                  ...crossHarness.snapshot.works[0]!.reviewGroups[0]!,
                  revision: 2,
                  items: [{ ...crossHarness.snapshot.works[0]!.reviewGroups[0]!.items[0]!, approved: voiceRef }],
                },
                crossHarness.snapshot.works[0]!.reviewGroups[1]!,
              ],
            };
            return { status: 202, body: { requestId: "req-step1", messageId: "msg-step1", state: "completed", replayed: false, runId: null } };
          }
          if (rc && "groupId" in rc && rc.groupId === "g-sub") {
            subConfirmCalls += 1;
            if (subConfirmCalls === 1) {
              return { status: 500, body: { code: "INTERNAL", message: "第二步字幕确认暂时失败" } };
            }
            crossHarness.snapshot.works[0] = {
              ...crossHarness.snapshot.works[0]!,
              revision: 3,
              reviewGroups: [
                crossHarness.snapshot.works[0]!.reviewGroups[0]!,
                {
                  ...crossHarness.snapshot.works[0]!.reviewGroups[1]!,
                  revision: 2,
                  items: [{ ...crossHarness.snapshot.works[0]!.reviewGroups[1]!.items[0]!, approved: subRef }],
                },
              ],
            };
            return { status: 202, body: { requestId: "req-step2", messageId: "msg-step2", state: "completed", replayed: false, runId: null } };
          }
        }
        return null;
      },
    });

    renderWorkbench();
    const serialBtn = await screen.findByRole("button", { name: "同时认可配音 v1 与同源字幕 v1" });
    expect(screen.getByText(/将依次确认配音 v1 和字幕 v1，不影响其他内容/)).toBeVisible();
    await userEvent.click(serialBtn);

    // 第一步成功、第二步失败 -> 显示可恢复重试入口
    const retryBtn = await screen.findByRole("button", { name: "重试认可字幕 v1" });
    expect(screen.getByText(/「配音」v1 已认可；同源字幕「字幕」v1 认可未完成/)).toBeVisible();

    // 点击恢复按钮，仅重发第二步字幕确认并成功
    await userEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.getByText("同源字幕「字幕」v1 已补充认可。")).toBeVisible();
    });
    const postConfirmations = crossHarness.calls
      .filter(c => c.method === "POST" && c.url.endsWith("/messages"))
      .map(c => (c.body as MessageInput).reviewConfirmation);
    expect(postConfirmations).toHaveLength(3);
    expect(postConfirmations[0]).toMatchObject({ groupId: "g-voice" });
    expect(postConfirmations[1]).toMatchObject({ groupId: "g-sub" });
    expect(postConfirmations[2]).toMatchObject({ groupId: "g-sub", items: [{ itemId: "it-sub", source: { artifactId: "art-sub", revisionId: "sub-r1" } }] });
    expect(coApproveBtn).toBeDefined();
  });

  it("字幕历史版本支持直接无损恢复为新修订（POST /subtitles）", async () => {
    const subV1Ref = { kind: "artifact_revision" as const, artifactId: "art-sub", revisionId: "sub-r1", digest: "sha256:s1" };
    const subV2Ref = { kind: "artifact_revision" as const, artifactId: "art-sub", revisionId: "sub-r2", digest: "sha256:s2" };
    const subV1: ArtifactRevision = {
      artifactId: "art-sub",
      revisionId: "sub-r1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-1",
      runId: null,
      digest: "sha256:s1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: { format: "subtitles", source: { artifactId: "art-v", revisionId: "v1" }, alignment: "local_asr", stylePreset: "clean_bottom", cues: [{ id: "c1", startMs: 0, endMs: 2000, text: "第一版字幕" }] },
    };
    const subV2: ArtifactRevision = {
      ...subV1,
      revisionId: "sub-r2",
      revisionNumber: 2,
      baseRevisionId: "sub-r1",
      requestId: null,
      digest: "sha256:s2",
      content: { format: "subtitles", source: { artifactId: "art-v", revisionId: "v1" }, alignment: "local_asr", stylePreset: "clean_bottom", cues: [{ id: "c1", startMs: 0, endMs: 2000, text: "第二版字幕" }] },
    };
    const subV3: ArtifactRevision = {
      ...subV1,
      revisionId: "sub-r3",
      revisionNumber: 3,
      baseRevisionId: "sub-r2",
      requestId: null,
      digest: "sha256:s3",
    };
    const work: Work = {
      id: "work-sub",
      title: "字幕恢复测试",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [{
        id: "g-sub",
        title: "字幕",
        revision: 1,
        nextIntent: null,
        items: [{ id: "it-sub", label: "作品字幕", role: "subtitle", required: true, draft: subV2Ref, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
      }],
    };
    saveReadingView("conv-p0", { entry: "work", workId: "work-sub", artifactId: null, revisionId: null, runId: null, batchId: null });
    const harness = installWorkbench({
      works: [work],
      artifacts: [artifactFixture("art-sub", "作品字幕", "sub-r2", 2, "file", "work-sub")],
      revisions: { "art-sub:sub-r1": subV1, "art-sub:sub-r2": subV2, "art-sub:sub-r3": subV3 },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/api/agent/v1/artifacts/art-sub/subtitle-revisions")) {
          return {
            status: 200,
            body: {
              artifact: artifactFixture("art-sub", "作品字幕", "sub-r3", 3, "file", "work-sub"),
              revision: subV3,
            },
          };
        }
        return null;
      },
    });

    renderWorkbench();
    await waitFor(() => expect(screen.getByText("第二版字幕")).toBeVisible());
    const moreSummary = document.querySelector<HTMLElement>(".agent-review-more > summary")!;
    await userEvent.click(moreSummary);
    await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
    await waitFor(() => expect(screen.getByText("第一版字幕")).toBeVisible());

    await userEvent.click(screen.getByRole("button", { name: "恢复 v1" }));
    await waitFor(() => {
      const saveCall = harness.calls.find(c => c.method === "POST" && c.url.endsWith("/artifacts/art-sub/subtitle-revisions"));
      expect(saveCall).toBeDefined();
      expect(saveCall!.body).toMatchObject({
        baseRevisionId: "sub-r2",
        cues: [{ id: "c1", text: "第一版字幕" }],
      });
    });
    expect(subV1Ref.revisionId).toBe("sub-r1");
  });

  it("已有 12 秒渲染 v2 成片时首页封面与主操作优先最新 v2、v2 详情去重标题且无原片剪合、手动切 v1 仍可看原片", async () => {
    const rawRef = { kind: "artifact_revision" as const, artifactId: "art-raw", revisionId: "raw-r1", digest: "sha256:raw1" };
    const finalRef = { kind: "artifact_revision" as const, artifactId: "art-final", revisionId: "final-r2", digest: "sha256:fin2" };
    const work: Work = {
      id: "work-coffee-v2",
      title: "晨间咖啡",
      revision: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      reviewGroups: [
        {
          id: "g-raw",
          title: "原片交付",
          revision: 1,
          nextIntent: null,
          items: [{ id: "it-raw", label: "晨光咖啡", role: "video", required: true, draft: rawRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
        },
        {
          id: "g-final",
          title: "审片成片",
          revision: 1,
          nextIntent: null,
          items: [{ id: "it-final", label: "晨间咖啡 · 12 秒", role: "video", required: true, draft: finalRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
        },
      ],
    };
    const rawProposal = flowProposalFixture({ id: "prop-raw", workId: work.id, title: "晨间咖啡原片", count: 1, state: "accepted", acceptedRunId: "run-raw" });
    const rawRun = runFixture({
      id: "run-raw",
      workId: work.id,
      title: "晨间咖啡原片",
      state: "succeeded",
      origin: { kind: "proposal", proposalId: rawProposal.id },
      outputRevisions: [{ artifactId: "art-raw", revisionId: "raw-r1" }],
      operations: [{
        operationId: "op-1",
        kind: "video",
        state: "succeeded",
        media: { format: "media", blobId: "blob-raw-15s", mimeType: "video/mp4", durationMs: 15000 },
        usage: { externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 15000 },
      }],
    });
    const renderRun = runFixture({
      id: "run-final",
      workId: work.id,
      title: "晨间咖啡 12 秒成片",
      state: "succeeded",
      origin: { kind: "local_request", requestId: "req-cut" },
      outputRevisions: [{ artifactId: "art-final", revisionId: "final-r2" }],
      operations: [{
        operationId: "op-render",
        kind: "render",
        state: "succeeded",
        media: { format: "media", blobId: "blob-final-12s", mimeType: "video/mp4", durationMs: 12000 },
        usage: { width: 1920, height: 1080, mediaDurationMs: 12000 },
      }],
    });
    installWorkbench({
      works: [work],
      proposals: [rawProposal],
      runs: [renderRun, rawRun],
      artifacts: [
        artifactFixture("art-raw", "晨光咖啡", "raw-r1", 1, "video", work.id),
        artifactFixture("art-final", "晨间咖啡 · 12 秒", "final-r2", 2, "video", work.id),
      ],
      revisions: {
        "art-raw:raw-r1": {
          artifactId: "art-raw", revisionId: "raw-r1", revisionNumber: 1, baseRevisionId: null, requestId: null, runId: rawRun.id, digest: "sha256:raw1",
          createdAt: "2026-01-01T00:00:00.000Z",
          content: { format: "media", blobId: "blob-raw-15s", mimeType: "video/mp4", durationMs: 15000 },
        },
        "art-final:final-r2": {
          artifactId: "art-final", revisionId: "final-r2", revisionNumber: 2, baseRevisionId: null, requestId: null, runId: renderRun.id, digest: "sha256:fin2",
          createdAt: "2026-01-02T00:00:00.000Z",
          content: { format: "media", blobId: "blob-final-12s", mimeType: "video/mp4", durationMs: 12000 },
        },
      },
    });

    renderWorkbench();

    // 1. 首页总览：封面优先 12 秒 v2（而非 15 秒原片 v1），主操作是「查看最新成片 v2」与直接下载，不显示原片「按原目标剪合」和重复「当前步骤：待审阅确认」
    const viewFinalBtn = await screen.findByRole("button", { name: "查看最新成片 v2" });
    expect(viewFinalBtn).toBeVisible();
    const overviewDownload = screen.getByRole("link", { name: "下载成片" });
    expect(overviewDownload.getAttribute("href")).toContain("/blobs/blob-final-12s/content?download=1");
    expect(overviewDownload.getAttribute("download")).toBe(
      revisionFileName("晨间咖啡", { revisionNumber: 2, revisionId: "final-r2" }, "video/mp4"),
    );
    expect(screen.queryByRole("button", { name: /按原目标剪合/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/当前步骤：待审阅确认/)).not.toBeInTheDocument();
    await waitFor(() => {
      const coverDuration = document.querySelector(".agent-work-row .agent-cover-duration");
      expect(coverDuration?.textContent).toBe("0:12");
    });

    // 2. 点击查看最新成片 v2：不出现“晨间咖啡 · 晨间咖啡”重复标题，不显示“按原目标剪合”，直接下载在播放器上方
    await userEvent.click(viewFinalBtn);
    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-final-12s");
    });
    expect(document.body.textContent).not.toContain("晨间咖啡 · 晨间咖啡");
    expect(screen.queryByRole("button", { name: /按原目标剪合/ })).not.toBeInTheDocument();
    const detailDownload = screen.getAllByRole("link", { name: "下载 MP4 成片" });
    expect(detailDownload).toHaveLength(1);
    expect(document.querySelector(".agent-delivery-meta-bar")?.contains(detailDownload[0]!)).toBe(true);

    // 3. 在 v2 暂停 5.375s 点局部修改：草稿与芯片均无“晨间咖啡 · 晨间咖啡”，精准到 00:05.375，单芯片不叠加
    const v2Player = screen.getByLabelText<HTMLVideoElement>("视频预览");
    Object.defineProperty(v2Player, "paused", { configurable: true, get: () => true });
    Object.defineProperty(v2Player, "duration", { configurable: true, get: () => 12 });
    v2Player.currentTime = 5.375;
    fireEvent.pause(v2Player);
    await userEvent.click(await screen.findByRole("button", { name: "局部修改 · 00:05.375" }));
    expect(document.querySelector(".agent-target-chip")?.textContent).toBe("针对：晨间咖啡 · 12 秒 v2 · 00:05.375");
    expect(screen.queryByTestId("paused-anchor-chip")).not.toBeInTheDocument();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" }).value).toBe("修改「晨间咖啡 · 12 秒」 v2 的 00:05.375 处：");

    // 4. 手动切回原片 v1：保持用户手动选择且原片动作「按原目标剪合」仅在原片上出现
    await userEvent.click(screen.getByRole("button", { name: /审阅晨光咖啡/ }));
    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-raw-15s");
    });
    expect(screen.getByRole("button", { name: "按原目标剪合" })).toBeVisible();
  });

  it("直达字幕界面（从未点过配音）：自动拉取同源 TTS 配音可试听、实时校对立即阻断同认、未改同源可直接一次同认两项", async () => {
    const voiceRef = { kind: "artifact_revision" as const, artifactId: "art-edge-v", revisionId: "edge-v1", digest: "sha256:ev1" };
    const subRef = { kind: "artifact_revision" as const, artifactId: "art-edge-s", revisionId: "edge-s1", digest: "sha256:es1" };
    const voiceRev: ArtifactRevision = {
      artifactId: "art-edge-v",
      revisionId: "edge-v1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: null,
      runId: "run-edge",
      digest: "sha256:ev1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: {
        format: "media",
        blobId: "blob-edge-audio",
        mimeType: "audio/mpeg",
        durationMs: 3600,
        dub: {
          voice: "zh-CN-XiaoxiaoNeural",
          rate: "+0%",
          granularity: "word",
          text: "早安，一杯手冲咖啡。",
          boundaries: [
            { text: "早安", offsetMs: 0, durationMs: 800 },
            { text: "一杯手冲咖啡", offsetMs: 900, durationMs: 2400 },
          ],
        },
      },
    };
    const subRev: ArtifactRevision = {
      artifactId: "art-edge-s",
      revisionId: "edge-s1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-edge",
      runId: null,
      digest: "sha256:es1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: {
        format: "subtitles",
        source: { artifactId: "art-edge-v", revisionId: "edge-v1" },
        alignment: "tts_word",
        stylePreset: "clean_bottom",
        cues: [{ id: "cue-1", startMs: 0, endMs: 3300, text: "早安，一杯手冲咖啡。" }],
      },
    };
    const work: Work = {
      id: "work-edge-subfirst",
      title: "Edge 配音与字幕",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [{
        id: "g-audio",
        title: "配音与字幕",
        revision: 1,
        nextIntent: null,
        items: [
          { id: "it-sub", label: "字幕 · 配音", role: "subtitle", required: true, draft: subRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
          { id: "it-voice", label: "配音", role: "voice", required: true, draft: voiceRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
        ],
      }],
    };
    saveReadingView("conv-p0", { entry: "work", workId: work.id, artifactId: null, revisionId: null, runId: null, batchId: null });
    const harness = installWorkbench({
      works: [work],
      artifacts: [
        artifactFixture("art-edge-v", "配音", "edge-v1", 1, "audio", work.id),
        artifactFixture("art-edge-s", "字幕 · 配音", "edge-s1", 1, "file", work.id),
      ],
      revisions: {
        "art-edge-v:edge-v1": voiceRev,
        "art-edge-s:edge-s1": subRev,
      },
    });

    renderWorkbench();

    // 1. 直接落在字幕项（未曾点过配音）：自动拉取配音修订，并直接在字幕页提供同源 TTS 配音试听与联合认可按钮
    const audioEl = await screen.findByLabelText<HTMLAudioElement>("同源 TTS 配音预览");
    expect(audioEl.controls).toBe(true);
    expect(audioEl.getAttribute("src")).toContain("/blobs/blob-edge-audio/content");
    expect(harness.calls.some(c => c.url.endsWith("/artifacts/art-edge-v/revisions/edge-v1"))).toBe(true);
    expect(await screen.findByRole("button", { name: "同时认可配音 v1 与同源字幕 v1" })).toBeEnabled();

    // 2. 在字幕页点击「校对字幕」并做未保存修改 -> 立即实时阻断联合认可，不串认手改字幕
    await userEvent.click(screen.getByRole("button", { name: "校对字幕" }));
    const cueInput = screen.getByRole("textbox", { name: "第 1 句字幕" });
    await userEvent.type(cueInput, "加一句");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "同时认可配音 v1 与同源字幕 v1" })).not.toBeInTheDocument();
      expect(screen.getByText(/字幕存在未保存的校对草稿/)).toBeVisible();
    });

    // 3. 重新渲染干净未手改的同源字幕页：不需点过配音项，直接一键同认提交同组两项
    cleanup();
    renderWorkbench();
    const coBtn = await screen.findByRole("button", { name: "同时认可配音 v1 与同源字幕 v1" });
    await userEvent.click(coBtn);
    await waitFor(() => {
      expect(harness.calls.some(c => c.method === "POST" && c.url.endsWith("/messages"))).toBe(true);
    });
    const sent = harness.calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body as MessageInput;
    expect(sent.reviewConfirmation).toMatchObject({
      workId: work.id,
      groupId: "g-audio",
      action: "approve",
      items: [
        { itemId: "it-voice", source: { artifactId: "art-edge-v", revisionId: "edge-v1" } },
        { itemId: "it-sub", source: { artifactId: "art-edge-s", revisionId: "edge-s1" } },
      ],
    });
  });

  it("自动接续本轮 render 已成功且成片可审阅时优先显示「成片可播放 · 正在整理回复」，不掩盖同回合渲染失败且不误报旧运行/无关对话", async () => {
    const rawRef = { kind: "artifact_revision" as const, artifactId: "art-cable-raw", revisionId: "cable-raw-v1", digest: "sha256:raw" };
    const finalRef = { kind: "artifact_revision" as const, artifactId: "art-cable-final", revisionId: "cable-final-v1", digest: "sha256:fin" };
    const work: Work = {
      id: "work-cable",
      title: "松林缆车回放",
      revision: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
      reviewGroups: [
        {
          id: "g-raw",
          title: "原片",
          revision: 1,
          nextIntent: null,
          items: [{ id: "it-raw", label: "薄雾中的红色缆车", role: "video", required: true, draft: rawRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
        },
        {
          id: "g-final",
          title: "成片",
          revision: 1,
          nextIntent: null,
          items: [{ id: "it-final", label: "松林缆车回放 · 10 秒", role: "video", required: true, draft: finalRef, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
        },
      ],
    };
    const otherWork: Work = {
      id: "work-other",
      title: "另一件作品",
      revision: 1,
      reviewGroups: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const rawProposal = flowProposalFixture({
      id: "prop-cable",
      workId: work.id,
      title: "薄雾中的红色缆车",
      count: 1,
      state: "accepted",
      acceptedRunId: "run-cable-raw",
      autoEdit: "submitted",
    });
    const rawRun = runFixture({
      id: "run-cable-raw",
      workId: work.id,
      title: "薄雾中的红色缆车",
      state: "succeeded",
      origin: { kind: "proposal", proposalId: rawProposal.id },
      outputRevisions: [{ artifactId: rawRef.artifactId, revisionId: rawRef.revisionId }],
      operations: [{
        operationId: "op-raw",
        kind: "video",
        state: "succeeded",
        media: { format: "media", blobId: "blob-cable-15s", mimeType: "video/mp4", durationMs: 15000 },
        usage: { externalUnit: "flow_video_credits", width: 1920, height: 1080, resolution: "1080p", mediaDurationMs: 15000 },
      }],
    });
    const succeededRenderRun = runFixture({
      id: "run-cable-render",
      workId: work.id,
      title: "松林缆车回放 · 10 秒",
      state: "succeeded",
      origin: { kind: "local_request", requestId: "req-auto-cut" },
      outputRevisions: [{ artifactId: finalRef.artifactId, revisionId: finalRef.revisionId }],
      operations: [{
        operationId: "op-render",
        kind: "render",
        state: "succeeded",
        media: { format: "media", blobId: "blob-cable-10s", mimeType: "video/mp4", durationMs: 10000 },
        usage: { width: 1920, height: 1080, mediaDurationMs: 10000 },
      }],
    });
    const artifacts = [
      artifactFixture(rawRef.artifactId, "薄雾中的红色缆车", rawRef.revisionId, 1, "video", work.id),
      artifactFixture(finalRef.artifactId, "松林缆车回放 · 10 秒", finalRef.revisionId, 1, "video", work.id),
    ];
    const revisions: Record<string, ArtifactRevision> = {
      [`${rawRef.artifactId}:${rawRef.revisionId}`]: {
        artifactId: rawRef.artifactId, revisionId: rawRef.revisionId, revisionNumber: 1, baseRevisionId: null, requestId: null, runId: rawRun.id, digest: rawRef.digest,
        createdAt: "2026-01-01T00:01:00.000Z",
        content: { format: "media", blobId: "blob-cable-15s", mimeType: "video/mp4", durationMs: 15000 },
      },
      [`${finalRef.artifactId}:${finalRef.revisionId}`]: {
        artifactId: finalRef.artifactId, revisionId: finalRef.revisionId, revisionNumber: 1, baseRevisionId: null, requestId: null, runId: succeededRenderRun.id, digest: finalRef.digest,
        createdAt: "2026-01-01T00:02:00.000Z",
        content: { format: "media", blobId: "blob-cable-10s", mimeType: "video/mp4", durationMs: 10000 },
      },
    };
    const waitingProgress = {
      requestId: "req-auto-cut",
      sequence: 4,
      phase: "thinking" as const,
      label: "等待模型响应",
      workId: work.id,
      updatedAt: "2026-01-01T00:02:30.000Z",
    };

    const notice = messageFixture({
      role: "system_notice", id: "review", kind: "notice", text: "推荐 v1。保留环境声。",
      references: { runIds: [succeededRenderRun.id], artifacts: [finalRef], proposalIds: [], materialBatchIds: [] },
    });
    const delivered = { work, runs: [succeededRenderRun, rawRun], proposals: [rawProposal], artifacts, revisions };
    const reviewing = summarizeWorkStageStatus({ ...delivered, activeRequestId: "review", notices: [{ ...notice, requestId: "review", state: "running" }] });
    expect(reviewing.stepLabel).toBe("初版可播放 · 复审中");
    expect(reviewing.requestRenderedVideoTarget?.blobId).toBe("blob-cable-10s");
    const patch = runFixture({ ...succeededRenderRun, id: "patch", remixOf: succeededRenderRun.id, state: "running",
      outputRevisions: [], operations: [{ operationId: "patch", kind: "render", state: "running", media: null }] });
    const changing = summarizeWorkStageStatus({ ...delivered, runs: [patch, ...delivered.runs] });
    expect(changing.stepLabel).toBe("初版可播放 · 局部调整中");
    expect(changing.requestRenderedVideoTarget?.revisionId).toBe(finalRef.revisionId);
    expect(summarizeWorkStageStatus({ ...delivered, notices: [notice] }).deliveryLabel).toBe("推荐 v1");
    const reject = { ...notice, text: "暂无推荐版本，已保留原稿。画面遮挡。" };
    expect(summarizeWorkStageStatus({ ...delivered, notices: [reject] }).deliveryNotice).toBe(reject.text);
    expect(summarizeWorkStageStatus({ ...delivered, notices: [{ ...notice, references: { ...notice.references, artifacts: [rawRef] } }] }).deliveryLabel).toBeUndefined();
    const finalized = { ...work, reviewGroups: work.reviewGroups.map(group => ({ ...group,
      items: group.items.map(item => item.id === "it-final" ? { ...item, approved: finalRef, finalizedSource: finalRef } : item) })) };
    expect(summarizeWorkStageStatus({ ...delivered, work: finalized, notices: [notice] }).deliveryLabel).toBe("已定稿入库");

    // 1. 纯模型边界验证：同回合渲染失败绝不掩盖；旧运行/后续无关对话/其他作品绝不误提示「成片可播放 · 正在整理回复」
    const failedSameTurnRun = runFixture({
      ...succeededRenderRun,
      id: "run-cable-render-fail",
      state: "failed",
      outputRevisions: [],
      operations: [{ operationId: "op-render", kind: "render", state: "failed", media: null }],
    });
    const failedStatus = summarizeWorkStageStatus({
      work,
      runs: [failedSameTurnRun, rawRun],
      proposals: [rawProposal],
      artifacts,
      revisions,
      activeRequestId: "req-auto-cut",
      requestProgress: waitingProgress,
      activeWorkId: work.id,
    });
    expect(failedStatus.stepTone).toBe("danger");
    expect(failedStatus.stepLabel).toBe("本轮渲染未完成 · 正在整理说明");
    expect(failedStatus.requestRenderedVideoTarget).toBeNull();

    // 同回合既有成功又有失败渲染时，同样不得掩盖失败
    const mixedSameTurnStatus = summarizeWorkStageStatus({
      work,
      runs: [failedSameTurnRun, succeededRenderRun, rawRun],
      proposals: [rawProposal],
      artifacts,
      revisions,
      activeRequestId: "req-auto-cut",
      requestProgress: waitingProgress,
      activeWorkId: work.id,
    });
    expect(mixedSameTurnStatus.stepTone).toBe("danger");
    expect(mixedSameTurnStatus.requestRenderedVideoTarget).toBeNull();

    // 后续无关对话（新 activeRequestId）尽管存在旧的 succeeded render run，不得误提示「成片可播放 · 正在整理回复」
    const followUpStatus = summarizeWorkStageStatus({
      work,
      runs: [succeededRenderRun, rawRun],
      proposals: [rawProposal],
      artifacts,
      revisions,
      activeRequestId: "req-unrelated-followup",
      requestProgress: { ...waitingProgress, requestId: "req-unrelated-followup" },
      activeWorkId: work.id,
    });
    expect(followUpStatus.stepTone).toBe("active");
    expect(followUpStatus.stepLabel).toBe("正在等待模型响应");
    expect(followUpStatus.requestRenderedVideoTarget).toBeNull();

    // 其他作品不受本作品渲染结果串扰
    const otherWorkStatus = summarizeWorkStageStatus({
      work: otherWork,
      runs: [succeededRenderRun, rawRun],
      proposals: [rawProposal],
      artifacts,
      revisions,
      activeRequestId: "req-auto-cut",
      requestProgress: waitingProgress,
      activeWorkId: work.id,
    });
    expect(otherWorkStatus.requestRenderedVideoTarget).toBeNull();
    expect(otherWorkStatus.stepLabel).not.toContain("可播放");

    // 2. 端到端工作台主区渲染（复现 play-result.png）：自动接续请求仍在等待模型总结，但本轮 10s render 已成功且可审阅
    installWorkbench({
      works: [work],
      proposals: [rawProposal],
      runs: [succeededRenderRun, rawRun],
      artifacts,
      revisions,
      activeRequestId: "req-auto-cut",
      messages: [
        messageFixture({
          id: "msg-auto-req",
          requestId: "req-auto-cut",
          role: "user",
          text: "自动本地剪成成片",
          state: "running",
          createdSequence: 1,
          reviewContext: { workId: work.id, groupId: "g-final", intent: "continue" },
        }),
      ],
    });

    renderWorkbench();

    // 先由 SSE 推送「等待模型响应」进展（与真机截屏一致）
    const sse = await waitForActiveEventSource();
    sse.emit("progress", waitingProgress);

    await waitFor(() => {
      expect(screen.getByText("当前步骤：初版可播放 · 正在整理回复")).toBeVisible();
    });
    const workRow = document.querySelector(".agent-work-row") as HTMLElement;
    expect(workRow.querySelector(".agent-row-progress")?.textContent).toBe("初版可播放 · 正在整理回复");
    expect(within(workRow).queryByText(/正在等待模型响应/)).not.toBeInTheDocument();
    expect(within(workRow).getByRole("button", { name: "查看最新成片 v1" })).toBeVisible();
    const liveDownload = within(workRow).getByRole("link", { name: "下载成片" });
    expect(liveDownload.getAttribute("href")).toContain("/blobs/blob-cable-10s/content?download=1");
    expect(liveDownload.getAttribute("download")).toBe(
      revisionFileName("松林缆车回放", { revisionNumber: 1, revisionId: finalRef.revisionId }, "video/mp4"),
    );
  });

  it("多 video 分支 A v1 -> B v1 -> A v2（列表下标不挪位）：主区最新成片/封面/排序/下载/局部修改统一指向 A v2，不拿旧 B、不覆盖手工选择、归档/失败不作有效", async () => {
    const aV1Ref = { kind: "artifact_revision" as const, artifactId: "art-branch-a", revisionId: "branch-a-rev-1", digest: "sha256:a1" };
    const aV2Ref = { kind: "artifact_revision" as const, artifactId: "art-branch-a", revisionId: "branch-a-rev-2", digest: "sha256:a2" };
    const aV3Ref = { kind: "artifact_revision" as const, artifactId: "art-branch-a", revisionId: "branch-a-rev-3", digest: "sha256:a3" };
    const bV1Ref = { kind: "artifact_revision" as const, artifactId: "art-branch-b", revisionId: "branch-b-rev-1", digest: "sha256:b1" };

    // A 在索引 0，B 在索引 1；A 从 v1 经 patch/recut 升级到 v2，但列表顺序不挪位置
    const makeBranchWork = (aDraft: typeof aV1Ref | typeof aV2Ref | typeof aV3Ref): Work => ({
      id: "work-branches",
      title: "多分支测试",
      revision: 3,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:03:00.000Z",
      reviewGroups: [
        {
          id: "g-branch-a",
          title: "分支 A",
          revision: 2,
          nextIntent: null,
          items: [{ id: "it-a", label: "分支 A 成片", role: "video", required: true, draft: aDraft, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
        },
        {
          id: "g-branch-b",
          title: "分支 B",
          revision: 1,
          nextIntent: null,
          items: [{ id: "it-b", label: "分支 B 成片", role: "video", required: true, draft: bV1Ref, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
        },
      ],
    });

    const runA1 = runFixture({
      id: "run-a-1", workId: "work-branches", title: "分支 A v1", state: "succeeded",
      origin: { kind: "local_request", requestId: "req-a1" },
      createdAt: "2026-01-01T00:01:00.000Z", updatedAt: "2026-01-01T00:01:10.000Z",
      outputRevisions: [{ artifactId: aV1Ref.artifactId, revisionId: aV1Ref.revisionId }],
      operations: [{ operationId: "op-a1", kind: "render", state: "succeeded", media: { format: "media", blobId: "blob-a-v1", mimeType: "video/mp4", durationMs: 12000 } }],
    });
    const runB1 = runFixture({
      id: "run-b-1", workId: "work-branches", title: "分支 B v1", state: "succeeded",
      origin: { kind: "local_request", requestId: "req-b1" },
      createdAt: "2026-01-01T00:02:00.000Z", updatedAt: "2026-01-01T00:02:10.000Z",
      outputRevisions: [{ artifactId: bV1Ref.artifactId, revisionId: bV1Ref.revisionId }],
      operations: [{ operationId: "op-b1", kind: "render", state: "succeeded", media: { format: "media", blobId: "blob-b-v1", mimeType: "video/mp4", durationMs: 9000 } }],
    });
    const runA2 = runFixture({
      id: "run-a-2", workId: "work-branches", title: "分支 A v2 局部重剪", state: "succeeded",
      origin: { kind: "local_request", requestId: "req-a2" },
      createdAt: "2026-01-01T00:03:00.000Z", updatedAt: "2026-01-01T00:03:10.000Z",
      outputRevisions: [{ artifactId: aV2Ref.artifactId, revisionId: aV2Ref.revisionId }],
      operations: [{ operationId: "op-a2", kind: "render", state: "succeeded", media: { format: "media", blobId: "blob-a-v2", mimeType: "video/mp4", durationMs: 14000 } }],
    });
    const runA3 = runFixture({
      id: "run-a-3", workId: "work-branches", title: "分支 A v3", state: "succeeded",
      origin: { kind: "local_request", requestId: "req-a3" },
      createdAt: "2026-01-01T00:05:00.000Z", updatedAt: "2026-01-01T00:05:10.000Z",
      outputRevisions: [{ artifactId: aV3Ref.artifactId, revisionId: aV3Ref.revisionId }],
      operations: [{ operationId: "op-a3", kind: "render", state: "succeeded", media: { format: "media", blobId: "blob-a-v3", mimeType: "video/mp4", durationMs: 16000 } }],
    });

    const artifactsV2: ArtifactHead[] = [
      { ...artifactFixture(aV2Ref.artifactId, "分支 A 成片", aV2Ref.revisionId, 2, "video", "work-branches"), updatedAt: "2026-01-01T00:03:10.000Z" },
      { ...artifactFixture(bV1Ref.artifactId, "分支 B 成片", bV1Ref.revisionId, 1, "video", "work-branches"), updatedAt: "2026-01-01T00:02:10.000Z" },
    ];
    const revisionsV2: Record<string, ArtifactRevision> = {
      [`${aV1Ref.artifactId}:${aV1Ref.revisionId}`]: {
        artifactId: aV1Ref.artifactId, revisionId: aV1Ref.revisionId, revisionNumber: 1, baseRevisionId: null, requestId: null, runId: runA1.id, digest: aV1Ref.digest,
        createdAt: "2026-01-01T00:01:10.000Z",
        content: { format: "media", blobId: "blob-a-v1", mimeType: "video/mp4", durationMs: 12000 },
      },
      [`${bV1Ref.artifactId}:${bV1Ref.revisionId}`]: {
        artifactId: bV1Ref.artifactId, revisionId: bV1Ref.revisionId, revisionNumber: 1, baseRevisionId: null, requestId: null, runId: runB1.id, digest: bV1Ref.digest,
        createdAt: "2026-01-01T00:02:10.000Z",
        content: { format: "media", blobId: "blob-b-v1", mimeType: "video/mp4", durationMs: 9000 },
      },
      [`${aV2Ref.artifactId}:${aV2Ref.revisionId}`]: {
        artifactId: aV2Ref.artifactId, revisionId: aV2Ref.revisionId, revisionNumber: 2, baseRevisionId: aV1Ref.revisionId, requestId: null, runId: runA2.id, digest: aV2Ref.digest,
        createdAt: "2026-01-01T00:03:10.000Z",
        content: { format: "media", blobId: "blob-a-v2", mimeType: "video/mp4", durationMs: 14000 },
      },
      [`${aV3Ref.artifactId}:${aV3Ref.revisionId}`]: {
        artifactId: aV3Ref.artifactId, revisionId: aV3Ref.revisionId, revisionNumber: 3, baseRevisionId: aV2Ref.revisionId, requestId: null, runId: runA3.id, digest: aV3Ref.digest,
        createdAt: "2026-01-01T00:05:10.000Z",
        content: { format: "media", blobId: "blob-a-v3", mimeType: "video/mp4", durationMs: 16000 },
      },
    };
    const workV2 = makeBranchWork(aV2Ref);

    // 1. 纯模型验证：未载入 revisions 前（依赖 head.updatedAt / runA2）与载入后均统一选中 A v2
    const unloadedStatus = summarizeWorkStageStatus({
      work: workV2, runs: [runA2, runB1, runA1], proposals: [], artifacts: artifactsV2, revisions: {},
    });
    expect(unloadedStatus.latestVideoTarget?.artifactId).toBe(aV2Ref.artifactId);
    expect(unloadedStatus.latestVideoTarget?.revisionId).toBe(aV2Ref.revisionId);
    expect(unloadedStatus.latestVideoTarget?.blobId).toBe("blob-a-v2");
    expect(unloadedStatus.rankedVideos.map(v => v.item.id)).toEqual(["it-a", "it-b"]);

    // 1b. A v2 已归档 -> 不得当作有效最新成片，回退选中有效 B v1
    const archivedStatus = summarizeWorkStageStatus({
      work: workV2,
      runs: [runA2, runB1, runA1],
      proposals: [],
      artifacts: artifactsV2,
      revisions: {
        ...revisionsV2,
        [`${aV2Ref.artifactId}:${aV2Ref.revisionId}`]: {
          ...revisionsV2[`${aV2Ref.artifactId}:${aV2Ref.revisionId}`]!,
          archivedAt: "2026-01-01T00:04:00.000Z",
        },
      },
    });
    expect(archivedStatus.latestVideoTarget?.artifactId).toBe(bV1Ref.artifactId);
    expect(archivedStatus.latestVideoTarget?.revisionId).toBe(bV1Ref.revisionId);
    expect(archivedStatus.rankedVideos[0]!.item.id).toBe("it-b");
    expect(archivedStatus.rankedVideos[1]!.eligible).toBe(false);

    // 1c. A 的后续失败渲染（未升版或失败产出）绝不压过有效 B v1
    const failedRecutRun = runFixture({
      id: "run-a-fail", workId: "work-branches", title: "分支 A 失败重剪", state: "failed",
      origin: { kind: "local_request", requestId: "req-a-fail" },
      createdAt: "2026-01-01T00:04:00.000Z", updatedAt: "2026-01-01T00:04:05.000Z",
      outputRevisions: [],
      operations: [{ operationId: "op-af", kind: "render", state: "failed", media: null }],
    });
    const afterFailedAttempt = summarizeWorkStageStatus({
      work: makeBranchWork(aV1Ref),
      runs: [failedRecutRun, runB1, runA1],
      proposals: [],
      artifacts: [
        { ...artifactFixture(aV1Ref.artifactId, "分支 A 成片", aV1Ref.revisionId, 1, "video", "work-branches"), updatedAt: "2026-01-01T00:01:10.000Z" },
        artifactsV2[1]!,
      ],
      revisions: revisionsV2,
    });
    expect(afterFailedAttempt.latestVideoTarget?.artifactId).toBe(bV1Ref.artifactId);

    const failedBoundA2 = runFixture({
      ...failedRecutRun,
      id: "run-a2-failed-output",
      outputRevisions: [{ artifactId: aV2Ref.artifactId, revisionId: aV2Ref.revisionId }],
    });
    const failedBoundStatus = summarizeWorkStageStatus({
      work: workV2, runs: [failedBoundA2, runB1, runA1], proposals: [], artifacts: artifactsV2,
      revisions: {
        ...revisionsV2,
        [`${aV2Ref.artifactId}:${aV2Ref.revisionId}`]: {
          ...revisionsV2[`${aV2Ref.artifactId}:${aV2Ref.revisionId}`]!,
          runId: failedBoundA2.id,
        },
      },
    });
    expect(failedBoundStatus.latestVideoTarget?.artifactId).toBe(bV1Ref.artifactId);

    // 1d. 资料不全不乱猜：A 无 rev/head/run 时不凭空按 0 比较，保持确定性既有回退顺序
    const incompleteRanked = rankWorkVideoDeliveries({
      work: workV2, runs: [runB1], proposals: [], artifacts: [artifactsV2[1]!], revisions: { [`${bV1Ref.artifactId}:${bV1Ref.revisionId}`]: revisionsV2[`${bV1Ref.artifactId}:${bV1Ref.revisionId}`]! },
    });
    expect(incompleteRanked.map(v => v.item.id)).toEqual(["it-b", "it-a"]);

    // 2. 端到端 UI 验证：总览封面、待审顺序、查看最新成片、下载命名、默认详情进入与局部修改全部统一指向 A v2
    const harness = installWorkbench({
      works: [workV2],
      runs: [runA2, runB1, runA1],
      artifacts: artifactsV2,
      revisions: revisionsV2,
    });

    renderWorkbench();

    const viewLatestBtn = await screen.findByRole("button", { name: "查看最新成片 v2" });
    expect(viewLatestBtn).toBeVisible();
    const overviewDownload = screen.getByRole("link", { name: "下载成片" });
    expect(overviewDownload.getAttribute("href")).toContain("/blobs/blob-a-v2/content?download=1");
    expect(overviewDownload.getAttribute("download")).toBe(
      revisionFileName("多分支测试", { revisionNumber: 2, revisionId: aV2Ref.revisionId }, "video/mp4"),
    );
    await waitFor(() => {
      expect(document.querySelector(".agent-work-row .agent-cover-duration")?.textContent).toBe("0:14");
    });
    const overviewPendingButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".agent-work-deliveries.pending .agent-delivery-open"),
    ).map(btn => btn.textContent ?? "");
    expect(overviewPendingButtons[0]).toContain("分支 A 成片");
    expect(overviewPendingButtons[1]).toContain("分支 B 成片");

    // 点作品行直接进入详情（未曾手工选过分支）：默认打开 A v2，侧栏排序 A v2 在 B v1 前
    await userEvent.click(screen.getByRole("button", { name: "审阅多分支测试" }));
    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-a-v2");
    });
    const detailPendingButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".agent-review-index-section.pending .agent-delivery-open"),
    ).map(btn => btn.textContent ?? "");
    expect(detailPendingButtons[0]).toContain("分支 A 成片");
    expect(detailPendingButtons[1]).toContain("分支 B 成片");

    // 在 A v2 上暂停 4.125s 点击「局部修改」：精准绑定 A v2，绝不指向旧 B v1
    const aPlayer = screen.getByLabelText<HTMLVideoElement>("视频预览");
    Object.defineProperty(aPlayer, "paused", { configurable: true, get: () => true });
    Object.defineProperty(aPlayer, "duration", { configurable: true, get: () => 14 });
    aPlayer.currentTime = 4.125;
    fireEvent.pause(aPlayer);
    await userEvent.click(await screen.findByRole("button", { name: "局部修改 · 00:04.125" }));
    expect(document.querySelector(".agent-target-chip")?.textContent).toBe("针对：多分支测试 · 分支 A 成片 v2 · 00:04.125");
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息输入" }).value).toBe("修改「多分支测试 · 分支 A 成片」 v2 的 00:04.125 处：");

    // 3. 手工切到分支 B v1 后，后台 A 升版到 v3：绝不覆盖手工选择，局部修改仍精准针对 B v1
    await userEvent.click(screen.getByRole("button", { name: /审阅分支 B 成片/ }));
    await waitFor(() => {
      expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-b-v1");
    });
    const sse = await waitForActiveEventSource();
    harness.snapshot.works[0] = makeBranchWork(aV3Ref);
    harness.snapshot.runs.items.unshift(runA3);
    harness.snapshot.artifacts.items[0] = {
      ...artifactFixture(aV3Ref.artifactId, "分支 A 成片", aV3Ref.revisionId, 3, "video", "work-branches"),
      updatedAt: "2026-01-01T00:05:10.000Z",
    };
    sse.emit("business", { eventId: "ev-a3-work", kind: "work.changed", entityId: "work-branches", entityVersion: 4 });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /审阅分支 A 成片 v3/ })).toBeVisible();
    });
    // 当前播放器仍稳停在手工选择的分支 B v1
    expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("blob-b-v1");
    const bPlayer = screen.getByLabelText<HTMLVideoElement>("视频预览");
    Object.defineProperty(bPlayer, "paused", { configurable: true, get: () => true });
    Object.defineProperty(bPlayer, "duration", { configurable: true, get: () => 9 });
    bPlayer.currentTime = 2.5;
    fireEvent.pause(bPlayer);
    await userEvent.click(await screen.findByRole("button", { name: "局部修改 · 00:02.500" }));
    expect(document.querySelector(".agent-target-chip")?.textContent).toBe("针对：多分支测试 · 分支 B 成片 v1 · 00:02.500");
  });
});
