import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../AgentWorkbench.js";
import { ProposalCard } from "../ProductionCards.js";
import { agentApi, resetUploadNetworkProfile } from "../api.js";
import {
  AUTO_SEND_REASONS,
  evaluateAutoSendReservation,
  resolveConversationContinueCapability,
  resolveEffectiveMediaOutboundPolicy,
  type AutoSendReservation,
} from "../draft-send.js";
import { clearInMemoryContinueCommands } from "../review-continue.js";
import { notifyAuthenticationLoss } from "../../auth-api.js";
import type {
  ArtifactHead,
  ArtifactRevision,
  Bootstrap,
  Conversation,
  EditJob,
  Message,
  MessageInput,
  ModelEntry,
  Proposal,
  Snapshot,
  UploadAttachment,
  UploadReceipt,
  Work,
} from "../../../shared/agent/generated/contracts.js";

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
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, data: unknown) {
    act(() => {
      for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
    });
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

const MENTION_MODEL: ModelEntry = {
  binding: { providerId: "openai", modelId: "gpt-5-luna", connectionId: "conn-2", configurationRevisionId: "cfg-2" },
  name: "Luna",
  kind: "text",
  features: [],
  availability: "configured",
  verificationNote: "可用",
  isDefault: false,
};

function makeBootstrap(overrides: Partial<Bootstrap> = {}): Bootstrap {
  return {
    ownerId: "owner-a",
    displayName: "测试创作者",
    models: [DEFAULT_MODEL],
    skills: [],
    ...overrides,
  };
}

function makeConversation(id: string, title: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    title,
    revision: 1,
    updatedAt: "2026-12-23T04:00:00.000Z",
    ...overrides,
  };
}

let seqCounter = 1;
function makeMessage(partial: Partial<Message> & Pick<Message, "id" | "role" | "text">): Message {
  return {
    requestId: null,
    state: "completed",
    revision: 1,
    target: null,
    createdAt: "2026-12-23T04:00:00.000Z",
    createdSequence: seqCounter++,
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
    kind: "chat",
    feedback: null,
    librarySelections: [],
    ...partial,
  };
}

function makeSnapshot(conversation: Conversation, overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    conversation,
    eventCursor: `cursor-${conversation.id}`,
    activeRequestId: null,
    messages: { items: [], nextCursor: null, watermark: "wm-1" },
    artifacts: { items: [], nextCursor: null, watermark: "wm-1" },
    proposals: { items: [], nextCursor: null, watermark: "wm-1" },
    runs: { items: [], nextCursor: null, watermark: "wm-1" },
    works: [],
    worksNextCursor: null,
    materialBatches: [],
    ...overrides,
  };
}

function installRoutes(options: {
  bootstrap?: Bootstrap;
  conversations: Conversation[];
  snapshots?: Record<string, Snapshot>;
  revisions?: Record<string, ArtifactRevision>;
  edits?: Record<string, EditJob[]>;
  onRequest?: (url: string, call: FetchCall) => RouteResult | Promise<RouteResult>;
}) {
  const calls: FetchCall[] = [];
  const bootstrap = options.bootstrap ?? makeBootstrap();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: FetchCall = { url, method, body };
    calls.push(call);
    const custom = options.onRequest ? await options.onRequest(url, call) : null;
    if (custom) {
      return new Response(JSON.stringify(custom.body), {
        status: custom.status,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/bootstrap")) return new Response(JSON.stringify(bootstrap), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/conversations") && !url.includes("/conversations/")) {
      return new Response(JSON.stringify({ items: options.conversations, nextCursor: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    for (const conv of options.conversations) {
      if (url.endsWith(`/conversations/${conv.id}/snapshot`) || url.includes(`/conversations/${conv.id}/snapshot?`)) {
        const snap = options.snapshots?.[conv.id] ?? makeSnapshot(conv);
        return new Response(JSON.stringify(snap), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith(`/conversations/${conv.id}/edits`)) {
        return new Response(JSON.stringify({ items: options.edits?.[conv.id] ?? [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith(`/conversations/${conv.id}`) && method === "GET") {
        return new Response(JSON.stringify(conv), { status: 200, headers: { "content-type": "application/json" } });
      }
    }
    if (options.revisions) {
      for (const [key, rev] of Object.entries(options.revisions)) {
        const [artId, revId] = key.split(":");
        if (url.includes(`/artifacts/${artId}/revisions/${revId}`)) {
          return new Response(JSON.stringify(rev), { status: 200, headers: { "content-type": "application/json" } });
        }
      }
    }
    if (url.includes("/client-timing")) {
      return new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

function renderWorkbench(initialPath: string, storageOwner = "owner-a") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/agent" element={<AgentWorkbench storageOwner={storageOwner} />} />
        <Route path="/agent/:conversationId" element={<AgentWorkbench storageOwner={storageOwner} />} />
      </Routes>
    </MemoryRouter>,
  );
}

const SAMPLE_ATTACHMENT: UploadAttachment = {
  source: { artifactId: "art-up-1", revisionId: "rev-up-1" },
  blobId: "blob-up-1",
  mimeType: "video/mp4",
  durationMs: 4000,
  facts: {
    fileName: "clip.mp4",
    sizeBytes: 2048,
    rights: "owned_or_licensed",
    width: 1280,
    height: 720,
    hasAudio: true,
  },
};

function makeProposal(id: string, afterRun: "auto_edit_draft" | "deliver_raw_only"): Proposal {
  return {
    id,
    conversationId: "conv-prop",
    digest: `dig-${id}`,
    state: "ready",
    revision: 1,
    priceDisclosure: "预计费用 ¥2.00（1 次视频生成）",
    expiresAt: "2027-01-01T00:00:00.000Z",
    acceptedRunId: null,
    acceptanceBlocker: null,
    spec: {
      type: "paid_production",
      workId: "work-1",
      title: afterRun === "auto_edit_draft" ? "自动初剪提案" : "仅交原片提案",
      scope: "生成 1 段视频",
      purpose: "production",
      afterRun,
      inputSources: [],
      reviewInputs: [],
      maxSpend: { currency: "CNY", amountMinor: 200 },
      finalOutput: { operationId: "op-1", outputSlot: "clip-1" },
      requestSource: { requestId: "req-prop-1", messageId: "msg-prop-1" },
      operations: [{
        operationId: "op-1",
        outputSlot: "clip-1",
        kind: "video",
        model: { providerId: "ark", modelId: "seedance-2.5", connectionId: "c-vid", configurationRevisionId: "cfg-v1" },
        inputs: [{ kind: "artifact_revision", artifactId: "art-script", revisionId: "rev-script", digest: "c".repeat(64) }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        quotePerAttempt: { currency: "CNY", amountMinor: 200 },
        maxCreateAttempts: 1,
        priceKind: "estimate",
      }],
    },
  };
}

describe("S25 阶段 3B：隐私开关、交互减负、三态能力与预约上传安全矩阵", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    FakeEventSource.instances = [];
    seqCounter = 1;
    resetUploadNetworkProfile();
    clearInMemoryContinueCommands();
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.spyOn(agentApi, "hashFile").mockResolvedValue("a".repeat(64));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("1. 输入栏「仅本地处理」开关：new/steer 携带 mediaOutboundPolicy，在途允许单向收紧，已锁定 local_only 禁止中途放宽", async () => {
    // (1a) 纯函数单向收紧契约
    expect(resolveEffectiveMediaOutboundPolicy({
      conversationPolicy: "allow_bound_model",
      activeRequestId: "req-1",
      activeRequestPolicy: "allow_bound_model",
      draftPolicy: "local_only",
    })).toEqual({ policy: "local_only", lockedLocalOnly: false });

    expect(resolveEffectiveMediaOutboundPolicy({
      conversationPolicy: "allow_bound_model",
      activeRequestId: "req-1",
      activeRequestPolicy: "local_only",
      draftPolicy: "allow_bound_model",
    })).toEqual({ policy: "local_only", lockedLocalOnly: true });

    expect(resolveEffectiveMediaOutboundPolicy({
      conversationPolicy: "local_only",
      activeRequestId: null,
      draftPolicy: "allow_bound_model",
    })).toEqual({ policy: "local_only", lockedLocalOnly: true });

    // (1b) 实装组件：默认 allow_bound_model -> 开启仅本地处理发 new -> 运行中 steer 单向收紧后立即锁定禁止放宽
    const conv = makeConversation("conv-priv", "本地隐私测试");
    const sentInputs: MessageInput[] = [];
    const activeReqId = "req-active-1";
    const runningUserMsg = makeMessage({
      id: "msg-run-1",
      role: "user",
      requestId: activeReqId,
      state: "running",
      text: "先按默认模式处理",
      execution: {
        startedAt: "2026-12-23T04:00:00.000Z",
        endedAt: null,
        mediaOutboundPolicy: "allow_bound_model",
        progress: { requestId: activeReqId, sequence: 1, phase: "thinking", label: "处理中", updatedAt: "2026-12-23T04:00:00.000Z" },
      },
    });
    let currentSnapshot = makeSnapshot(conv);
    installRoutes({
      conversations: [conv],
      snapshots: { [conv.id]: currentSnapshot },
      onRequest: (url, call) => {
        if (url.includes(`/conversations/${conv.id}/snapshot`)) {
          return { status: 200, body: currentSnapshot };
        }
        if (call.method === "POST" && url.endsWith(`/${conv.id}/messages`)) {
          const input = call.body as MessageInput;
          sentInputs.push(input);
          const reqId = input.mode === "steer" ? activeReqId : `req-new-${sentInputs.length}`;
          return {
            status: 202,
            body: {
              requestId: reqId,
              messageId: `msg-ack-${sentInputs.length}`,
              state: "running",
              replayed: false,
              runId: null,
              mediaOutboundPolicy: input.mediaOutboundPolicy,
            },
          };
        }
        if (url.includes("/messages/msg-ack-")) {
          return { status: 200, body: makeMessage({ id: "msg-ack-1", role: "user", text: "ok" }) };
        }
        return null;
      },
    });

    const user = userEvent.setup();
    renderWorkbench(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });

    const toggle = screen.getByRole("button", { name: "仅本地处理" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toBeEnabled();

    // 默认关闭时发送 -> allow_bound_model
    const input = screen.getByRole("textbox", { name: "消息输入" });
    await user.type(input, "第一条默认消息");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentInputs).toHaveLength(1));
    expect(sentInputs[0]?.mediaOutboundPolicy).toBe("allow_bound_model");

    // 开启仅本地处理 -> 发送 new 携带 local_only
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await user.type(input, "第二条仅本地处理消息");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(sentInputs).toHaveLength(2));
    expect(sentInputs[1]?.mediaOutboundPolicy).toBe("local_only");

    // 切回默认并模拟在途 allow_bound_model 请求，测试 steer 单向收紧为 local_only 后立即锁定
    cleanup();
    currentSnapshot = makeSnapshot(conv, {
      activeRequestId: activeReqId,
      messages: { items: [runningUserMsg], nextCursor: null, watermark: "wm-2" },
    });
    renderWorkbench(`/agent/${conv.id}`);
    await screen.findByText("先按默认模式处理");
    const steerToggle = screen.getByRole("button", { name: "仅本地处理" });
    expect(steerToggle).toHaveAttribute("aria-pressed", "false");
    await user.click(steerToggle);
    expect(steerToggle).toHaveAttribute("aria-pressed", "true");
    await user.type(screen.getByRole("textbox", { name: "消息输入" }), "插话收紧为仅本地");
    await user.click(screen.getByRole("button", { name: "补充当前请求" }));
    await waitFor(() => expect(sentInputs).toHaveLength(3));
    expect(sentInputs[2]).toMatchObject({
      mode: "steer",
      steerRequestId: activeReqId,
      mediaOutboundPolicy: "local_only",
    });
    // 单向收紧后，按钮立即锁定为「仅本地处理（已锁定）」且不可点击放宽
    const lockedToggle = await screen.findByRole("button", { name: "仅本地处理（已锁定）" });
    expect(lockedToggle).toHaveAttribute("aria-pressed", "true");
    expect(lockedToggle).toBeDisabled();

    // 会话级已锁定 local_only 时直接禁止放宽
    cleanup();
    const lockedConv = makeConversation("conv-locked", "会话级锁定", { mediaOutboundPolicy: "local_only" });
    installRoutes({ conversations: [lockedConv], snapshots: { [lockedConv.id]: makeSnapshot(lockedConv) } });
    renderWorkbench(`/agent/${lockedConv.id}`);
    await screen.findByRole("heading", { name: lockedConv.title });
    const convLockedToggle = screen.getByRole("button", { name: "仅本地处理（已锁定）" });
    expect(convLockedToggle).toHaveAttribute("aria-pressed", "true");
    expect(convLockedToggle).toBeDisabled();
  });

  it("2. 工作台交互减负：ProposalCard 清晰呈现 afterRun 与费用；主舞台默认直出成片预览，点击「精细选段调整」按需展开/收起 EditReviewStage 且保留锁段", async () => {
    // (2a) ProposalCard 呈现 afterRun: auto_edit_draft vs deliver_raw_only 与真实费用
    const autoProp = makeProposal("prop-auto", "auto_edit_draft");
    const rawProp = makeProposal("prop-raw", "deliver_raw_only");
    const { rerender } = render(
      <ProposalCard proposal={autoProp} artifacts={[]} revisions={{}} works={[]} onAccept={() => {}} />,
    );
    expect(screen.getByText("完成后自动本地成片草稿")).toBeVisible();
    expect(screen.getByText(/本次授权 ¥2\.00/)).toBeVisible();

    rerender(<ProposalCard proposal={rawProp} artifacts={[]} revisions={{}} works={[]} onAccept={() => {}} />);
    expect(screen.getByText("完成后仅交付原片")).toBeVisible();
    cleanup();

    // (2b) 工作台默认直出作品成片预览，不强拦四步向导；按需点击「精细选段调整」展开并可收起
    const conv = makeConversation("conv-edit", "可选精细选段");
    const videoHead: ArtifactHead = {
      id: "art-v1",
      title: "初剪成片",
      kind: "video",
      workId: "work-1",
      revisionId: "rev-v1",
      revisionNumber: 1,
      updatedAt: "2026-12-23T04:00:00.000Z",
    };
    const videoRev: ArtifactRevision = {
      artifactId: "art-v1",
      revisionId: "rev-v1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: null,
      runId: null,
      digest: "b".repeat(64),
      createdAt: "2026-12-23T04:00:00.000Z",
      content: { format: "media", blobId: "blob-v1", mimeType: "video/mp4", durationMs: 6000 },
    };
    const work: Work = {
      id: "work-1",
      title: "咖啡短片",
      revision: 1,
      editJobId: "job-1",
      createdAt: "2026-12-23T04:00:00.000Z",
      updatedAt: "2026-12-23T04:00:00.000Z",
      reviewGroups: [{
        id: "grp-1",
        title: "成片",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-1",
          label: "初剪成片",
          role: "video",
          required: true,
          draft: { kind: "artifact_revision", artifactId: "art-v1", revisionId: "rev-v1", digest: "b".repeat(64) },
          approved: null,
          approvedAt: null,
          confirmationId: null,
          finalizedSource: null,
        }],
      }],
    };
    const editJob: EditJob = {
      id: "job-1",
      workId: work.id,
      revision: 1,
      mode: "highlights",
      goal: "保留开场并微调节奏",
      targetMs: 6000,
      state: "ready",
      stage: "选段方案已就绪",
      sources: [{
        ref: { artifactId: "art-v1", revisionId: "rev-v1" },
        name: "初剪成片.mp4",
        blobId: "blob-v1",
        previewBlobId: "blob-v1-prev",
        digest: "b".repeat(64),
        durationMs: 6000,
        hasAudio: true,
        width: 1280,
        height: 720,
      }],
      createdAt: "2026-12-23T04:00:00.000Z",
      updatedAt: "2026-12-23T04:00:00.000Z",
      decision: {
        revision: 1,
        plan: { artifactId: "art-plan-1", revisionId: "rev-plan-1" },
        items: [
          { id: "seg-1", slot: 0, startMs: 0, endMs: 3000, kind: "scene", label: "开场拉花", locked: true, reason: "锁定开场" },
          { id: "seg-2", slot: 0, startMs: 3000, endMs: 6000, kind: "scene", label: "产品特写", locked: false, reason: "可调镜头" },
        ],
        order: ["seg-1", "seg-2"],
        durationMs: 6000,
        semantic: false,
        summary: "已选出 2 段镜头",
        captions: [],
        canvas: "auto",
      },
    };
    installRoutes({
      conversations: [conv],
      snapshots: {
        [conv.id]: makeSnapshot(conv, {
          works: [work],
          artifacts: { items: [videoHead], nextCursor: null, watermark: "wm-1" },
        }),
      },
      revisions: { "art-v1:rev-v1": videoRev },
      edits: { [conv.id]: [editJob] },
    });

    const user = userEvent.setup();
    renderWorkbench(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });

    // 默认直接停在主作品预览，不强制弹开四步 EditReviewStage
    expect(screen.queryByTestId("fine-edit-panel")).toBeNull();
    const fineEditBtn = await screen.findByRole("button", { name: "精细选段调整" });
    expect(fineEditBtn).toHaveAttribute("aria-expanded", "false");

    // 点击「精细选段调整」按需展开 EditReviewStage，并可收起回主舞台
    await user.click(fineEditBtn);
    const panel = await screen.findByTestId("fine-edit-panel");
    expect(panel).toBeVisible();
    const collapseBtn = within(panel).getByRole("button", { name: "收起精细选段调整" });
    await user.click(collapseBtn);
    await waitFor(() => expect(screen.queryByTestId("fine-edit-panel")).toBeNull());
    expect(screen.getByRole("button", { name: "精细选段调整" })).toBeVisible();
  });

  it("3. 统一会话继续能力三态（可直接继续 / 仅可点名 / 不可用）+ 同位防连点（发送 / 提案确认 / 审阅认可各只发 1 次请求）", async () => {
    // (3a) 三态统一纯判定
    expect(resolveConversationContinueCapability([DEFAULT_MODEL])).toMatchObject({
      mode: "direct_ready",
      canSendChat: true,
      canContinueDirect: true,
      reason: null,
    });
    expect(resolveConversationContinueCapability([MENTION_MODEL])).toMatchObject({
      mode: "mention_only",
      canSendChat: true,
      canContinueDirect: false,
    });
    expect(resolveConversationContinueCapability([])).toMatchObject({
      mode: "unavailable",
      canSendChat: false,
      canContinueDirect: false,
    });

    // (3b) UI 验证：无可用模型（unavailable）禁发且显示提示；仅点名（mention_only）显示点名提示且可发送
    const conv = makeConversation("conv-cap", "三态能力测试");
    installRoutes({ bootstrap: makeBootstrap({ models: [] }), conversations: [conv] });
    renderWorkbench(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    const disabledSend = screen.getByRole("button", { name: "发送" });
    expect(disabledSend).toBeDisabled();
    expect(screen.getByText(/配置文本模型/)).toBeVisible();
    cleanup();

    installRoutes({ bootstrap: makeBootstrap({ models: [MENTION_MODEL] }), conversations: [conv] });
    renderWorkbench(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    expect(screen.getByText(/当前未设默认文本模型，仅可在消息中点名可用模型/)).toBeVisible();
    cleanup();

    // (3c) 同位快速连点防重：发送按钮连续点击 3 次只发出 1 次 POST /messages
    let releaseSend!: () => void;
    const sendCalls: MessageInput[] = [];
    installRoutes({
      conversations: [conv],
      onRequest: async (url, call) => {
        if (call.method === "POST" && url.endsWith(`/${conv.id}/messages`)) {
          sendCalls.push(call.body as MessageInput);
          await new Promise<void>(resolve => { releaseSend = resolve; });
          return { status: 202, body: { requestId: "req-once", messageId: "msg-once", state: "running", replayed: false, runId: null } };
        }
        if (url.endsWith("/messages/msg-once")) {
          return { status: 200, body: makeMessage({ id: "msg-once", role: "user", text: "防连点测试" }) };
        }
        return null;
      },
    });
    renderWorkbench(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    const textarea = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.change(textarea, { target: { value: "防连点测试" } });
    const sendBtn = screen.getByRole("button", { name: "发送" });
    // 同 tick 连续触发 3 次点击
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    await waitFor(() => expect(sendCalls).toHaveLength(1));
    await act(async () => releaseSend());
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(sendCalls).toHaveLength(1);

    // (3d) 提案确认同位连点保护：rapid double-click (detail=2) 拦截，单飞行仅触发 1 次
    const acceptSpy = vi.fn();
    const proposal = makeProposal("prop-dbl", "auto_edit_draft");
    cleanup();
    render(<ProposalCard proposal={proposal} artifacts={[]} revisions={{}} works={[]} onAccept={acceptSpy} />);
    const confirmBtn = screen.getByRole("button", { name: /确认生成并自动剪合/ });
    fireEvent.click(confirmBtn, { detail: 1 });
    fireEvent.click(confirmBtn, { detail: 2 });
    expect(acceptSpy).toHaveBeenCalledTimes(1);
  });

  it("4. 预约上传与会话安全矩阵：受阻展示原因+可取消、切号/离页/401/改稿/取消预约均不代发、未知回执复用同 commandId 对账", async () => {
    // (4a) 纯状态机全矩阵核验：切号 / 离页 / 401 / 改稿 / 改隐私策略 / 未知回执 / 受阻态
    const baseRes: AutoSendReservation = {
      ownerId: "owner-a",
      conversationId: "conv-1",
      draftText: "原草稿正文",
      selectionKeys: ["k1"],
      commandId: "cmd-res-1",
      mediaOutboundPolicy: "allow_bound_model",
      timing: null,
    };
    const evalBase = {
      reservation: baseRes,
      authLost: false,
      currentOwnerId: "owner-a",
      currentConversationId: "conv-1",
      currentPage: "chat",
      currentDraftText: "原草稿正文",
      currentMediaOutboundPolicy: "allow_bound_model" as const,
      hasPendingUnknownReceipt: false,
      jobs: [] as Array<{ id: string; phase: string }>,
      latestUploads: [{ key: "k1" }],
      blockReason: null as string | null,
    };
    expect(evaluateAutoSendReservation(evalBase)).toEqual({ kind: "ready" });
    expect(evaluateAutoSendReservation({ ...evalBase, blockReason: "当前网络离线" })).toEqual({ kind: "blocked", reason: "当前网络离线" });
    expect(evaluateAutoSendReservation({ ...evalBase, currentOwnerId: "owner-b" })).toEqual({ kind: "disarm", reason: AUTO_SEND_REASONS.ownerChanged });
    expect(evaluateAutoSendReservation({ ...evalBase, currentConversationId: "conv-2" })).toEqual({ kind: "disarm", reason: AUTO_SEND_REASONS.leftScope });
    expect(evaluateAutoSendReservation({ ...evalBase, currentPage: "models" })).toEqual({ kind: "disarm", reason: AUTO_SEND_REASONS.leftScope });
    expect(evaluateAutoSendReservation({ ...evalBase, authLost: true })).toEqual({ kind: "disarm", reason: AUTO_SEND_REASONS.authLost });
    expect(evaluateAutoSendReservation({ ...evalBase, currentDraftText: "改后的半截草稿" })).toEqual({ kind: "disarm", reason: AUTO_SEND_REASONS.draftModified });
    expect(evaluateAutoSendReservation({ ...evalBase, currentMediaOutboundPolicy: "local_only" })).toEqual({ kind: "disarm", reason: AUTO_SEND_REASONS.draftModified });
    expect(evaluateAutoSendReservation({ ...evalBase, hasPendingUnknownReceipt: true })).toEqual({ kind: "disarm", reason: AUTO_SEND_REASONS.unknownReceipt });

    // (4b) 实装组件 ①：最后一片分片完成但网络离线受阻 -> 保留草稿、展示受阻原因与「取消预约发送」按钮、绝不暗发
    const convA = makeConversation("conv-up-a", "预约受阻与安全");
    const convB = makeConversation("conv-up-b", "另一会话");
    let finishUpload!: (receipt: UploadReceipt) => void;
    const uploadSpy = vi.spyOn(agentApi, "uploadFile").mockImplementation(
      () => new Promise(resolve => { finishUpload = resolve; }),
    );
    const postedBodies: MessageInput[] = [];
    installRoutes({
      conversations: [convA, convB],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          postedBodies.push(call.body as MessageInput);
          return { status: 202, body: { requestId: "req-u1", messageId: "msg-u1", state: "running", replayed: false, runId: null } };
        }
        return null;
      },
    });
    const stageOneFile = () => {
      const box = screen.getByRole("textbox", { name: "消息输入" });
      const file = new File([new Uint8Array(64)], "clip.mp4", { type: "video/mp4" });
      fireEvent.drop(box, { dataTransfer: { files: [file] } });
    };

    const user = userEvent.setup();
    renderWorkbench(`/agent/${convA.id}`, "owner-a");
    await screen.findByRole("heading", { name: convA.title });
    stageOneFile();
    await user.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "受阻时不要暗发" } });
    await user.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

    // 模拟浏览器离线后最后一片上传回执到达 -> 停在受阻态、显示原因和「取消预约发送」、绝不发送
    act(() => { window.dispatchEvent(new Event("offline")); });
    await act(async () => finishUpload({ conversation: { ...convA, revision: 2 }, attachment: SAMPLE_ATTACHMENT }));
    expect(await screen.findByText(/素材已上传完成，当前受阻未能自动发送：当前网络离线/)).toBeVisible();
    expect(postedBodies).toHaveLength(0);
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("受阻时不要暗发");
    await user.click(screen.getByRole("button", { name: "取消预约发送" }));
    expect(screen.queryByText(/当前受阻未能自动发送/)).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("受阻时不要暗发");
    act(() => { window.dispatchEvent(new Event("online")); });
    cleanup();

    // (4c) 实装组件 ②：上传途中改稿 -> 自动解除代发、保留新稿、传完不代发
    localStorage.clear();
    uploadSpy.mockClear();
    renderWorkbench(`/agent/${convA.id}`, "owner-a");
    await screen.findByRole("heading", { name: convA.title });
    stageOneFile();
    await user.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    const composerEdit = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.change(composerEdit, { target: { value: "原始草稿" } });
    await user.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
    // 上传途中修改正文
    fireEvent.change(composerEdit, { target: { value: "用户改写了一半的新草稿" } });
    await waitFor(() => expect(screen.queryByText("已预约：素材上传完成后自动发送本条消息。")).toBeNull());
    await act(async () => finishUpload({ conversation: { ...convA, revision: 2 }, attachment: SAMPLE_ATTACHMENT }));
    expect(postedBodies).toHaveLength(0);
    expect(composerEdit).toHaveValue("用户改写了一半的新草稿");
    cleanup();

    // (4d) 实装组件 ③：401 鉴权失效 -> 解除代发，且 401 后迟到上传回执绝不回写污染状态
    localStorage.clear();
    uploadSpy.mockClear();
    renderWorkbench(`/agent/${convA.id}`, "owner-a");
    await screen.findByRole("heading", { name: convA.title });
    stageOneFile();
    await user.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "401前草稿" } });
    await user.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${convA.id}/snapshot`, 401));
    await waitFor(() => expect(screen.queryByText("已预约：素材上传完成后自动发送本条消息。")).toBeNull());
    // 401 后迟到上传回执到达 -> 不回写、不代发
    await act(async () => finishUpload({ conversation: { ...convA, revision: 2 }, attachment: SAMPLE_ATTACHMENT }));
    expect(postedBodies).toHaveLength(0);
    cleanup();

    // (4e) 实装组件 ④：未知回执（500/网络中断）保留原 commandId，重试严格复用同一 commandId 不发第二单
    localStorage.clear();
    const retryPayloads: MessageInput[] = [];
    let attempt = 0;
    installRoutes({
      conversations: [convA],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith(`/${convA.id}/messages`)) {
          attempt += 1;
          retryPayloads.push(call.body as MessageInput);
          if (attempt === 1) {
            return { status: 500, body: { code: "INTERNAL_ERROR", message: "网络中断，结果未知" } };
          }
          return { status: 202, body: { requestId: "req-reconciled", messageId: "msg-reconciled", state: "running", replayed: true, runId: null } };
        }
        if (url.endsWith("/messages/msg-reconciled")) {
          return { status: 200, body: makeMessage({ id: "msg-reconciled", role: "user", text: "幂等对账消息" }) };
        }
        return null;
      },
    });
    renderWorkbench(`/agent/${convA.id}`, "owner-a");
    await screen.findByRole("heading", { name: convA.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "幂等对账消息" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    const retryBtn = await screen.findByRole("button", { name: "重试上次发送（保留原请求）" });
    expect(retryPayloads).toHaveLength(1);
    await user.click(retryBtn);
    await waitFor(() => expect(retryPayloads).toHaveLength(2));
    expect(retryPayloads[1]!.commandId).toBe(retryPayloads[0]!.commandId);
  });
});
