import { ConversationCache, RevisionCache } from "../src/client/agent/reading-cache.js";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { clearInMemoryContinueCommands } from "../src/client/agent/review-continue.js";
import { agentApi, AgentApiError, resetUploadNetworkProfile } from "../src/client/agent/api.js";
import { notifyAuthenticationLoss } from "../src/client/auth-api.js";
import { TurnClientTimingTracker, reportClientTurnTiming, type ClientFirstDisplayTiming } from "../src/client/agent/turn-timing.js";
import { MarkdownText } from "../src/client/agent/markdown.js";
import { FilePreview, MediaPreview, ProjectPreview, ProposalCard, RunCard } from "../src/client/agent/ProductionCards.js";
import {
  appendNotice, clearDraft, draftStorageKey, loadDraft, loadPanelLayout, mergeArtifacts, mergeLibraryPicks, mergeMessages, mergeProposals, saveComposerDraft, saveDraft, savePanelLayout,
  type LibraryPick,
} from "../src/client/agent/workspace-state.js";
import { draftUploads, moveDraftUploads, retireUploadRecords, sealObservedLegacyUploads, storeUploadReceipt, updateUploadIntent, writeUploadBatch } from "../src/client/agent/draft-uploads.js";
import { acceptDraftSend, claimDraftSend, readDraftSend, releaseDraftSend } from "../src/client/agent/draft-send.js";
import type {
  ArtifactDraft, ArtifactHead, ArtifactRevision, Bootstrap, Conversation, LegacyProductionSpec, LibraryVideo, MaterialBatch, Message, MessageInput, ProductionSpec, Snapshot, Proposal, Run, SkillPackagesView, UploadAttachment, UploadReceipt, Work,
} from "../src/shared/agent/generated/contracts.js";

// 工作台纯逻辑（合并/预览策略/草稿/布局）+ 组件冒烟：API 与 SSE 全部打桩，浏览器端真实交互留给 A6 手工验证。

// —— fetch / EventSource 打桩 ——

type RouteResult = { status: number; body: unknown } | null;

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  cache: RequestCache | undefined;
}

function installFetch(handler: (url: string, call: FetchCall) => RouteResult | Promise<RouteResult>) {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    const call: FetchCall = { url, method: init?.method ?? "GET", headers, body, cache: init?.cache };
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

  close() {
    this.closed = true;
  }

  emit(type: string, data: unknown) {
    act(() => {
      for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
    });
  }
}

// —— 夹具（形状来自生成契约） ——

const BOOTSTRAP: Bootstrap = {
  ownerId: "owner-1",
  displayName: "本地用户",
  models: [{
    binding: { providerId: "pi-faux", modelId: "faux-text-1", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
    name: "本地离线模型（Faux）",
    kind: "text",
    features: [],
    availability: "configured",
    verificationNote: "离线验证：模型响应来自 Faux，不产生真实模型调用。",
    isDefault: true,
  }],
  skills: [],
};

function conversationFixture(id: string, title: string, revision = 1): Conversation {
  return { id, title, revision, updatedAt: "2026-01-01T00:00:00.000Z" };
}

const fixtureMessageSequences = new Map<string, number>();
function messageFixture(options: Partial<Message> & Pick<Message, "id" | "role" | "text">): Message {
  const sequence = fixtureMessageSequences.get(options.id) ?? fixtureMessageSequences.size + 1;
  fixtureMessageSequences.set(options.id, sequence);
  return {
    requestId: null,
    state: "completed",
    revision: 1,
    target: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    createdSequence: sequence,
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
    kind: "chat",
    feedback: null,
    librarySelections: [],
    ...options,
  };
}

function artifactFixture(id: string, title: string, revisionId: string, revisionNumber: number): ArtifactHead {
  return { id, title, kind: "script", revisionId, revisionNumber, workId: null, updatedAt: "2026-01-01T00:00:00.000Z" };
}

function libraryVideoFixture(options: Partial<LibraryVideo> = {}): LibraryVideo {
  return {
    video: { artifactId: "art-lib-video", revisionId: "rev-lib-video" },
    workId: "work-lib",
    conversationId: "conv-lib-src",
    title: "山路定稿",
    finalizedAt: "2026-02-01T00:00:00.000Z",
    plan: null,
    content: null,
    originMessageId: "msg-src",
    narrationText: null,
    projectFiles: [{ project: { artifactId: "art-lib-proj", revisionId: "rev-lib-proj" }, relativePath: "main.cjs", mimeType: "text/javascript", blobId: "blob-lib-code", sizeBytes: 57 }],
    project: { artifactId: "art-lib-proj", revisionId: "rev-lib-proj" },
    materials: [{ source: { artifactId: "art-lib-mat", revisionId: "rev-lib-mat" }, label: "山路", kind: "prompt", provenance: [] }],
    reviewSources: [],
    provenanceStatus: "recorded",
    ...options,
  };
}

function snapshotFixture(conversation: Conversation, options: {
  messages?: Message[];
  artifacts?: ArtifactHead[];
} = {}): Snapshot {
  return {
    conversation,
    eventCursor: `cursor-${conversation.id}`,
    messages: { items: options.messages ?? [], nextCursor: null, watermark: "wm-1" },
    artifacts: { items: options.artifacts ?? [], nextCursor: null, watermark: "wm-1" },
    runs: { items: [], nextCursor: null, watermark: "wm-1" },
    activeRequestId: null,
    proposals: { items: [], nextCursor: null, watermark: "wm-1" },
    works: [],
    worksNextCursor: null,
    materialBatches: [],
  };
}

it("PC 断线补读失败后，网络恢复自动重连并保留草稿", async () => {
  const conversation = conversationFixture("reconnect", "连接恢复");
  let fail = false;
  installWorkbenchRoutes({ conversations: [conversation], onRequest: url => fail && url.endsWith("/snapshot")
    ? { status: 503, body: { code: "UNAVAILABLE", message: "离线中", retryAction: "retry" } } : null });
  const rendered = renderAt("/agent/reconnect");
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "这句还没发");
  fail = true;
  act(() => FakeEventSource.instances.find(source => !source.closed)!.onerror?.());
  await screen.findByText("离线中");
  expect(FakeEventSource.instances.every(source => source.closed)).toBe(true);
  fail = false;
  act(() => window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("这句还没发");
  const count = FakeEventSource.instances.length;
  rendered.unmount(); act(() => window.dispatchEvent(new Event("online")));
  expect(FakeEventSource.instances).toHaveLength(count);
});

it("PC 左侧导航往返设置和当前会话，保留草稿且不新建会话", async () => {
  const conversation = conversationFixture("sidebar-nav", "已有创作对话");
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshotFixture(conversation) } });
  renderAt(`/agent/${conversation.id}`);
  await screen.findByRole("heading", { name: conversation.title });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "先保留这条意见");
  const navigation = within(screen.getByRole("navigation", { name: "主导航" }));
  await userEvent.click(navigation.getByRole("button", { name: "打开模型配置" }));
  // 点击才触发设置模块的动态导入，等待该次导入完成后验证用户看到的页面。
  await act(async () => { await vi.dynamicImportSettled(); });
  await screen.findByRole("region", { name: "模型配置" });
  await userEvent.click(navigation.getByRole("button", { name: "返回当前对话" }));
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先保留这条意见");
  await userEvent.click(navigation.getByRole("button", { name: "展开会话列表" }));
  await userEvent.click(navigation.getByRole("button", { name: "打开个人设置" }));
  await screen.findByRole("region", { name: "用户页" });
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: conversation.title }));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(conversation.title);
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先保留这条意见");
  expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
});

it("Oracle P2-01 SSE 仍连接时局部补读失败不禁用停止", async () => {
  const conversation = conversationFixture("partial-read", "局部同步失败");
  const request = messageFixture({ id: "active-user", role: "user", text: "仍在制作", requestId: "active-request", state: "running" });
  const snapshot = snapshotFixture(conversation, { messages: [request] }); snapshot.activeRequestId = request.requestId;
  let fail = false;
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshot }, onRequest: (url, call) => {
    if (url.endsWith("/messages/active-user")) return fail ? {status:503,body:{code:"UNAVAILABLE",message:"实体读取失败"}} : { status: 200, body: request };
    if (fail && url.endsWith("/snapshot")) return { status: 503, body: { code: "UNAVAILABLE", message: "一次快照读取失败" } };
    if (call.method === "POST" && url.endsWith("/stop")) { fail = false; request.state = "stopped"; request.revision++; snapshot.activeRequestId = null; return { status: 202, body: { requestId: request.requestId, state: "stopped" } }; }
    return null;
  } });
  renderAt(`/agent/${conversation.id}`);
  await screen.findByRole("button", { name: "停止本轮" });
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  const stream = FakeEventSource.instances.find(source => !source.closed)!;
  fail = true;
  stream.emit("business", { eventId: "partial-read", kind: "message.changed", entityId: request.id, entityVersion: 1 });
  await screen.findByText("一次快照读取失败");
  expect(stream.closed).toBe(false);
  expect(screen.getByRole("button", { name: "停止本轮" })).toBeEnabled();
  expect(screen.queryByText("进展暂未同步")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "停止本轮" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "停止本轮" })).toBeNull());
  expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/stop"))).toHaveLength(1);
});

it("PC 多个业务事件合并快照，流式新答复替换前文且进展只显示实际步骤", async () => {
  const conversation = conversationFixture("progress", "制作进展");
  const message = messageFixture({ id: "progress-user", requestId: "progress-request", role: "user", text: "继续制作", state: "running" });
  const snapshot = snapshotFixture(conversation, { messages: [message] }); snapshot.activeRequestId = message.requestId;
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { progress: snapshot }, onRequest: url => url.endsWith(`/messages/${message.id}`)
    ? { status: 200, body: message } : null });
  renderAt("/agent/progress");
  await screen.findByText("继续制作");
  await waitFor(() => expect(FakeEventSource.instances.some(item => !item.closed)).toBe(true));
  const source = FakeEventSource.instances.find(item => !item.closed)!;
  const snapshotsBefore = calls.filter(call => call.url.endsWith("/snapshot")).length;
  for (let index = 0; index < 12; index++) source.emit("business", { eventId: `change-${index}`, kind: "message.changed", entityId: message.id, entityVersion: index + 2 });
  await waitFor(() => expect(calls.filter(call => call.url.endsWith(`/messages/${message.id}`)).length).toBe(12));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)); });
  expect(snapshotsBefore).toBe(1);
  expect(calls.filter(call => call.url.endsWith("/snapshot"))).toHaveLength(1);
  source.emit("request.progress", { requestId: message.requestId, sequence: 1, phase: "tool_running", label: "搜索素材", updatedAt: new Date().toISOString() });
  expect(await screen.findByText("正在搜索素材")).toBeInTheDocument();
  const activity = screen.getByRole("region", { name: "当前进展" });
  expect(activity.closest(".agent-messages")).toBeNull();
  source.emit("request.progress", { requestId: message.requestId, sequence: 2, phase: "thinking", label: "等待模型响应", updatedAt: new Date().toISOString(),
    steps: [{ id: "read", label: "核对作品版本", state: "completed", updatedAt: new Date().toISOString() }] });
  expect(screen.getByText("正在等待模型响应")).toBeInTheDocument();
  const disclosure = activity.querySelector("details")!;
  expect(disclosure.open).toBe(false);
  await userEvent.click(disclosure.querySelector("summary")!);
  expect(disclosure.open).toBe(true);
  expect(within(activity).getByRole("list", { name: "最近执行步骤" })).toHaveTextContent("核对作品版本已完成");
  // JSDOM 不实现 summary 的原生键盘默认动作；Enter/Space 在实际浏览器验证。
  await userEvent.click(disclosure.querySelector("summary")!);
  expect(disclosure.open).toBe(false);
  source.emit("context.status", { requestId: message.requestId, sequence: 0, phase: "compacting", reason: "threshold", willRetry: null });
  expect(within(activity).getByText("正在整理会话历史")).toBeInTheDocument();
  expect(within(activity).getByRole("button", { name: "停止本轮" })).toBeEnabled();
  source.emit("context.status", { requestId: message.requestId, sequence: 1, phase: "compacted", reason: "threshold", willRetry: false });
  expect(within(activity).getByText("正在等待模型响应")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "排队发送" })).toHaveAttribute("title", "等待当前请求完成后处理");
  source.emit("text.delta", { requestId: message.requestId, messageId: "answer", sequence: 1, text: "先前说明", replace: true });
  await within(await screen.findByTestId("streaming-message")).findByText("先前说明");
  source.emit("text.delta", { requestId: message.requestId, messageId: "answer", sequence: 2, text: "最终答复", replace: true });
  await within(screen.getByTestId("streaming-message")).findByText("最终答复");
  expect(screen.queryByText("先前说明")).toBeNull();
  source.emit("request.progress", { requestId: message.requestId, sequence: 0, phase: "thinking", label: "旧步骤", updatedAt: new Date().toISOString() });
  expect(screen.queryByText("正在旧步骤")).toBeNull();
  message.state = "completed"; message.revision = 8; snapshot.activeRequestId = null;
  message.execution = { startedAt: message.createdAt, endedAt: new Date().toISOString(), completionReason: "finished", progress: {
    requestId: message.requestId!, sequence: 3, phase: "thinking", label: "生成回复", updatedAt: new Date().toISOString(),
    steps: [{ id: "read", label: "核对作品版本", state: "completed", updatedAt: new Date().toISOString() }],
  } };
  source.emit("business", { eventId: "request-finished", kind: "message.changed", entityId: message.id, entityVersion: 8 });
  const record = await screen.findByLabelText("查看本轮执行记录：已完成");
  expect(record.closest(".agent-messages")).not.toBeNull();
  await userEvent.click(record);
  expect(screen.getByRole("list", { name: "本轮实际执行步骤" })).toHaveTextContent("核对作品版本已完成");
  await waitFor(() => expect(screen.queryByRole("region", { name: "当前进展" })).toBeNull());
});

const REVISION_FIXTURE: ArtifactRevision = {
  artifactId: "art-1",
  revisionId: "rev-1",
  revisionNumber: 1,
  baseRevisionId: null,
  requestId: "req-1",
  runId: null,
  digest: "sha256:fixture",
  content: { format: "markdown", text: "# 第一版\n\n这是交付内容。" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

it("同一条助手消息连续三次变更共用补读，与交付并行时每份产物只读一次", async () => {
  const conversation = conversationFixture("three-deliveries", "一次交付三份稿件");
  const heads = [1, 2, 3].map(i => artifactFixture(`script-${i}`, `脚本 ${i}`, `script-${i}-v1`, 1));
  const refs = () => heads.map(head => ({ artifactId: head.id, revisionId: head.revisionId }));
  const answer = messageFixture({ id: "three-scripts", role: "assistant", text: "本轮已交付三份稿件", revision: 3,
    references: { artifacts: refs(), proposalIds: [], runIds: [], materialBatchIds: [] } });
  let releaseHeads!: () => void, releaseAnswer!: () => void;
  const headsPending = new Promise<void>(resolve => { releaseHeads = resolve; });
  const answerPending = new Promise<void>(resolve => { releaseAnswer = resolve; });
  const calls = installWorkbenchRoutes({ conversations: [conversation], onRequest: async url => {
    if (url.endsWith("/messages/three-scripts")) { await answerPending; return { status: 200, body: answer }; }
    const head = heads.find(item => url.endsWith("/artifacts/" + item.id));
    if (head) { await headsPending; return { status: 200, body: head }; }
    const exact = heads.find(item => url.endsWith("/revisions/" + item.revisionId));
    if (exact) return { status: 200, body: { ...REVISION_FIXTURE, artifactId: exact.id, revisionId: exact.revisionId, revisionNumber: exact.revisionNumber } };
    return null;
  } });
  renderAt("/agent/" + conversation.id);
  await waitFor(() => expect(FakeEventSource.instances.some(item => !item.closed)).toBe(true));
  const source = FakeEventSource.instances.find(item => !item.closed)!;
  for (const head of heads) source.emit("business", { eventId: head.id, kind: "artifact.delivered", entityId: head.id, entityVersion: 1, notification: "new_output" });
  const change = (version: number) => source.emit("business", { eventId: "answer-" + version, kind: "message.changed", entityId: answer.id, entityVersion: version });
  change(1); change(2); change(3);
  await act(async () => releaseAnswer());
  expect(calls.filter(call => call.url.endsWith("/messages/three-scripts"))).toHaveLength(1);
  for (const head of heads) expect(calls.filter(call => call.url.endsWith("/artifacts/" + head.id))).toHaveLength(1);
  await act(async () => releaseHeads());
  await screen.findByText(answer.text);
  for (const head of heads) expect(calls.filter(call => call.url.endsWith("/revisions/" + head.revisionId))).toHaveLength(1);

  heads[0] = artifactFixture("script-1", "修改后的开场", "script-1-v2", 2);
  answer.text = "开场已更新"; answer.revision = 4; answer.references.artifacts = refs();
  change(4);
  await screen.findByText(answer.text);
  expect(await screen.findByText("现名：修改后的开场", { selector: ".agent-references small" })).toBeInTheDocument();
  expect(calls.filter(call => call.url.endsWith("/messages/three-scripts"))).toHaveLength(2);
  expect(heads.map(head => calls.filter(call => call.url.endsWith("/artifacts/" + head.id)).length)).toEqual([2, 1, 1]);
});

it("助手补读已经取到旧响应时，后到的版本会再读并显示最新正文", async () => {
  const conversation = conversationFixture("later-message", "按消息版本追上");
  const answer = messageFixture({ id: "still-changing", role: "assistant", text: "第一段", revision: 1 });
  const readers: Array<(response: RouteResult) => void> = [];
  installWorkbenchRoutes({ conversations: [conversation], onRequest: url => url.endsWith("/messages/still-changing")
    ? new Promise<RouteResult>(resolve => { readers.push(resolve); }) : null });
  renderAt("/agent/" + conversation.id);
  await waitFor(() => expect(FakeEventSource.instances.some(item => !item.closed)).toBe(true));
  const source = FakeEventSource.instances.find(item => !item.closed)!;
  const change = (version: number) => source.emit("business", { eventId: "answer-" + version, kind: "message.changed", entityId: answer.id, entityVersion: version });
  change(1); change(2); change(3);
  expect(readers).toHaveLength(1);
  await act(async () => readers[0]!({ status: 200, body: answer }));
  await screen.findByText("第一段");
  expect(readers).toHaveLength(2);
  await act(async () => readers[1]!({ status: 200, body: { ...answer, revision: 3, text: "完整第三段" } }));
  await screen.findByText("完整第三段");
  expect(readers).toHaveLength(2);
  source.emit("business", { eventId: "late-version-two", kind: "message.changed", entityId: answer.id, entityVersion: 2 });
  expect(readers).toHaveLength(2);
});

function productionFixture(conversation: Conversation): { proposal: Proposal; run: Run; snapshot: Snapshot; bootstrap: Bootstrap; spec: LegacyProductionSpec } {
  // 旧形状 spec 夹具：专门覆盖 LegacyProductionSpec 读取路径（ProductionSpec 见 read-tools/audit 侧测试）。
  const spec: LegacyProductionSpec = { workId: null, title: "模拟短片", inputRevisions: [{ artifactId: "art-1", revisionId: "rev-1" }],
    operations: [{ operationId: "op-1", outputSlot: "video", inputs: [{ kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-1", digest: "a".repeat(64) }],
      kind: "video", model: BOOTSTRAP.models[0]!.binding, parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" }, maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 1200 }, priceKind: "bounded" }], finalOutput: { operationId: "op-1", outputSlot: "video" }, maxSpend: { currency: "CNY", amountMinor: 1200 } };
  const proposal: Proposal = { id: "proposal-b", conversationId: conversation.id, digest: "a".repeat(64), revision: 1, state: "ready", acceptedRunId: null, acceptanceBlocker: null,
    expiresAt: "2099-01-01T00:00:00Z", priceDisclosure: "模拟媒体 12 元，无真实扣费", spec };
  const run: Run = { id: "run-b", conversationId: conversation.id, workId: "work-b", snapshotId: "snapshot-b", origin: { kind: "proposal", proposalId: proposal.id }, revision: 1, state: "queued", title: "模拟短片",
    finance: { state: "reserved", currency: "CNY", reservedMinor: 1200, pendingUnknownMinor: 0, settledMinor: 0, priceKind: "bounded" }, inputRevisions: spec.inputRevisions,
    outputRevisions: [], operations: [{ operationId: "op-1", kind: "video", state: "pending", media: null }], segments: [],
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", issue: null };
  const snapshot = snapshotFixture(conversation, { artifacts: [artifactFixture("art-1", "原 Prompt", "rev-1", 1)], messages: [messageFixture({ id: "proposal-message", role: "assistant", text: "提案准备好了。", references: { artifacts: [], proposalIds: [proposal.id], runIds: [], materialBatchIds: [] } })] });
  snapshot.proposals.items = [proposal];
  const bootstrap: Bootstrap = { ...BOOTSTRAP, models: [...BOOTSTRAP.models, { ...BOOTSTRAP.models[0]!, kind: "video", features: ["offline-fixture"] }] };
  return { proposal, run, snapshot, bootstrap, spec };
}

it("B 确认响应丢失后使用原 commandId 重试；成功后输入锁定，草稿与阅读保持", async () => {
  const conversation = conversationFixture("conv-b", "制作验收");
  const f = productionFixture(conversation);
  const commands: unknown[] = [];
  let fail = true;
  installWorkbenchRoutes({ conversations: [conversation], snapshots: { "conv-b": f.snapshot }, onRequest: (url, call) => {
    if (url.endsWith("/bootstrap")) return { status: 200, body: f.bootstrap };
    if (url.endsWith("/acceptances")) {
      commands.push(call.body);
      if (fail) { fail = false; throw new Error("lost response"); }
      f.snapshot.proposals.items = [{ ...f.proposal, state: "accepted", revision: 2, acceptedRunId: f.run.id }];
      f.snapshot.runs.items = [f.run];
      return { status: 202, body: { receiptId: "receipt-b", replayed: true, run: f.run } };
    }
    return null;
  } });
  renderAt("/agent/conv-b");
  await userEvent.click(await screen.findByRole("button", { name: "原 Prompt" }));
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "先保留我的草稿");
  await userEvent.click(screen.getAllByRole("button", { name: "确认制作" })[0]!);
  await screen.findByRole("alert");
  await userEvent.click(screen.getAllByRole("button", { name: "确认制作" })[0]!);
  expect(await screen.findByRole("button", { name: "制作中 · 输入已锁定" })).toBeDisabled();
  expect(commands).toHaveLength(2); expect(commands[0]).toEqual(commands[1]);
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先保留我的草稿");
  expect(screen.getByRole("heading", { name: "原 Prompt" })).toBeInTheDocument();
});

it("只有文本模型时仍可确认纯本地混音提案，由服务端核对实际制作能力", async () => {
  const conversation = conversationFixture("conv-local-mix", "本地混音");
  const f = productionFixture(conversation);
  f.bootstrap = BOOTSTRAP;
  f.proposal = { ...f.proposal, priceDisclosure: "仅本地重合成", spec: { ...f.proposal.spec, inputRevisions: [],
    operations: [{ kind: "render", operationId: "mix", outputSlot: "film", model: null, maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded", inputs: [{ kind: "blob", blobId: "visual", digest: "b".repeat(64) }],
      parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, fps: 24,
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }], segmentIds: ["shot"] } }],
    finalOutput: { operationId: "mix", outputSlot: "film" }, maxSpend: { currency: "CNY", amountMinor: 0 } } };
  f.snapshot.proposals.items = [f.proposal];
  const commands: unknown[] = [];
  installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: f.snapshot }, onRequest: (url, call) => {
    if (url.endsWith("/bootstrap")) return { status: 200, body: f.bootstrap };
    if (url.endsWith("/acceptances")) { commands.push(call.body); return { status: 409, body: { code: "CAPABILITY_UNAVAILABLE", message: "本地编码能力已停用，请重新准备。", retryAction: "none" } }; }
    return null;
  } });
  renderAt(`/agent/${conversation.id}`);
  const confirm = (await screen.findAllByRole("button", { name: "确认制作" }))[0]!;
  expect(confirm).toBeEnabled();
  await userEvent.click(confirm);
  await screen.findByText("本地编码能力已停用，请重新准备。");
  expect(commands).toHaveLength(1);
});

it("B 回复提案携带精确引用，保留问号；后台新结果不抢预览或草稿", async () => {
  const conversation = conversationFixture("conv-b", "制作验收");
  const f = productionFixture(conversation);
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { "conv-b": f.snapshot }, onRequest: (url, call) => {
    if (url.endsWith("/bootstrap")) return { status: 200, body: f.bootstrap };
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { receiptId: "reply", requestId: "req-b", messageId: "msg-b", state: "completed", replayed: false, runId: null } };
    if (url.endsWith("/runs/run-b")) return { status: 200, body: f.run };
    if (url.endsWith("/artifacts/video-b")) return { status: 200, body: { ...artifactFixture("video-b", "新视频", "video-rev", 1), kind: "video" } };
    return null;
  } });
  renderAt("/agent/conv-b");
  await userEvent.click(await screen.findByRole("button", { name: "原 Prompt" }));
  await userEvent.click(screen.getAllByRole("button", { name: "回复这份提案" })[0]!);
  expect(screen.getByText(/制作请发送「确认制作」，也可继续讨论/)).toHaveTextContent("模拟短片");
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "开始制作？");
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(""));
  const command = calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body as Record<string, unknown>;
  expect(command.proposalRef).toEqual({ proposalId: f.proposal.id, digest: f.proposal.digest });
  expect(command.text).toBe("开始制作？"); expect(command.target).toBeNull(); expect(command.skillId).toBeNull();
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "我们聊点别的");
  f.run = { ...f.run, revision: 3, state: "succeeded", finance: { state: "settled", currency: "CNY", reservedMinor: 0, pendingUnknownMinor: 0, settledMinor: 1200, priceKind: "bounded" }, outputRevisions: [{ artifactId: "video-b", revisionId: "video-rev" }] };
  f.snapshot.runs.items = [f.run];
  f.snapshot.artifacts.items.push({ ...artifactFixture("video-b", "新视频", "video-rev", 1), kind: "video" });
  FakeEventSource.instances.find(s => !s.closed)!.emit("business", { eventId: "completed", kind: "run.changed", entityId: "run-b", entityVersion: 3, notification: "quiet" });
  await screen.findByRole("button", { name: /新视频/ });
  expect(screen.getByRole("heading", { name: "原 Prompt" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("我们聊点别的");
  expect(screen.getByRole("button", { name: /新视频/ })).toHaveTextContent("有更新");
});

function installWorkbenchRoutes(options: {
  conversations: Conversation[];
  snapshots?: Record<string, Snapshot>;
  onRequest?: (url: string, call: FetchCall) => RouteResult | Promise<RouteResult>;
  onCreate?: (title: string) => { status: number; body: Conversation };
  onRename?: (id: string, call: FetchCall) => { status: number; body: unknown };
}) {
  const calls = installFetch(async (url, call) => {
    const intercepted = await options.onRequest?.(url, call);
    if (intercepted) return intercepted;
    if (call.method === "GET" && url.endsWith("/api/agent/v1/bootstrap")) return { status: 200, body: BOOTSTRAP };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/settings/model-connections")) return { status: 200, body: { revision: 0, connections: [], modelStatuses: [] } };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/profile")) return { status: 200, body: { revision: 1, displayName: "本地用户", bio: "" } };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/conversations")) {
      return { status: 200, body: { items: options.conversations, nextCursor: null, watermark: "wm-1" } };
    }
    if (call.method === "POST" && url.endsWith("/api/agent/v1/conversations")) {
      const title = (call.body as { title: string }).title;
      return options.onCreate?.(title) ?? { status: 201, body: conversationFixture("conv-new", title) };
    }
    const renameMatch = /\/api\/agent\/v1\/conversations\/([^/]+)$/.exec(url);
    if (call.method === "GET" && renameMatch) {
      const value = options.conversations.find(conversation => conversation.id === renameMatch[1]);
      return value ? {status: 200, body: value} : {status: 404, body:{message:"对话不存在"}};
    }
    if (call.method === "PATCH" && renameMatch) {
      return options.onRename?.(renameMatch[1]!, call) ?? { status: 200, body: conversationFixture(renameMatch[1]!, "已改名") };
    }
    const snapshotMatch = /\/api\/agent\/v1\/conversations\/([^/]+)\/snapshot$/.exec(url);
    if (call.method === "GET" && snapshotMatch) {
      const id = snapshotMatch[1]!;
      const snapshot = options.snapshots?.[id] ?? snapshotFixture(conversationFixture(id, "会话"));
      return { status: 200, body: snapshot };
    }
    const revisionMatch = /\/api\/agent\/v1\/artifacts\/([^/]+)\/revisions\/([^/]+)$/.exec(url);
    if (call.method === "GET" && revisionMatch) return { status: 200, body: REVISION_FIXTURE };
    const clientTimingMatch = /\/api\/agent\/v1\/requests\/([^/]+)\/client-timing$/.exec(url);
    if (call.method === "POST" && clientTimingMatch) return { status: 200, body: { recorded: true } };
    return null;
  });
  return calls;
}

function renderAt(path: string, state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[state === undefined ? path : { pathname: path, state }]}>
      <Routes>
        <Route path="/agent" element={<AgentWorkbench />} />
        <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  window.localStorage.clear();
  clearInMemoryContinueCommands();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  clearInMemoryContinueCommands();
});

it("R45-CLOSE-1 旧继续缓存缺少组目标时不发送，先只读 GET 核对，核对失败保留原缓存并清晰提示", async () => {
  const conversation = conversationFixture("legacy-continue", "创作对话");
  const snapshot = snapshotFixture(conversation);
  const source = { kind: "artifact_revision" as const, artifactId: "art-1", revisionId: "rev-1", digest: "sha256:fixture" };
  snapshot.artifacts.items = [artifactFixture("art-1", "脚本", "rev-1", 1)];
  snapshot.works = [{
    id: "work-b", title: "城市动画", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    reviewGroups: [{ id: "group-content", title: "内容草稿", revision: 1, nextIntent: null,
      items: [{ id: "item-content", label: "脚本", role: "content", required: true,
        draft: source, approved: source, finalizedSource: null, confirmationId: "conf-b", approvedAt: "2026-01-01T00:00:00Z" }] }],
  }];
  let receiptChecks = 0;
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshot }, onRequest: (url, call) => {
    if (call.method === "GET" && url.endsWith("/messages/commands/pre-r45-pending-continue")) {
      receiptChecks += 1;
      return { status: 503, body: { code: "UNAVAILABLE", message: "服务暂不可用" } };
    }
    if (call.method === "POST" && url.endsWith("/messages")) {
      return { status: 202, body: { requestId: "req-continue", messageId: "msg-continue", state: "completed", replayed: false, runId: null } };
    }
    return null;
  } });
  const storageKey = `vf:agent-review:${conversation.id}:work-b:group-content:continue`;
  const saved = JSON.stringify({ commandId: "pre-r45-pending-continue", text: "「内容草稿」这一组可以了，请继续。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null, reviewConfirmation: null }, null, 2);
  localStorage.setItem(storageKey, saved);
  renderAt(`/agent/${conversation.id}`);
  await userEvent.click(await screen.findByRole("button", { name: `审阅${snapshot.works[0]!.title}` }));
  const retryCheck = await screen.findByRole("button", { name: "重新核对" });
  expect(receiptChecks).toBe(1);
  expect(calls.some(call => call.method === "GET" && call.url.endsWith("/messages/commands/pre-r45-pending-continue"))).toBe(true);
  expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(0);
  expect(localStorage.getItem(storageKey)).toBe(saved);
  expect(await screen.findByText(/这是旧版留下的继续操作.*核对受理状态失败.*暂不重发/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "用这版脚本继续制作" })).toBeNull();
  await userEvent.click(retryCheck);
  await waitFor(() => expect(receiptChecks).toBe(2));
  expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(0);
  expect(localStorage.getItem(storageKey)).toBe(saved);
});

// —— 纯逻辑 ——

describe("workspace 状态合并与预览策略", () => {
  it("Markdown 不产生脚本节点，只放行 http(s) 链接", () => {
    const { container } = render(
      <MarkdownText text={"<script>alert(1)</script>\n\n[危险](javascript:alert(1)) 与 [安全](https://example.com/a?b=1)"} />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("link", { name: "危险" })).toBeNull();
    // script 标签被整段按纯文本呈现（DOM 里是转义文本，不是元素）
    expect(screen.getByText("<script>alert(1)</script>")).toBeInTheDocument();
    const safe = screen.getByRole("link", { name: "安全" });
    expect(safe).toHaveAttribute("href", "https://example.com/a?b=1");
    expect(safe).toHaveAttribute("rel", "noreferrer noopener");
  });

  it("消息按 id+revision 合并：旧版本晚到不覆盖新版本", () => {
    const newer = messageFixture({ id: "m1", role: "assistant", text: "第二版内容", revision: 2 });
    const older = messageFixture({ id: "m1", role: "assistant", text: "第一版内容", revision: 1 });
    const merged = mergeMessages([newer], [older, messageFixture({ id: "m2", role: "user", text: "新消息" })]);
    const m1 = merged.find(message => message.id === "m1")!;
    expect(m1.text).toBe("第二版内容");
    expect(merged.some(message => message.id === "m2")).toBe(true);
    // 相同 revision 的重复投递不产生重复条目
    expect(mergeMessages(merged, [older])).toHaveLength(2);
  });

  it("同一毫秒的消息按服务端创建顺序排列，旧页晚到不反转对话", () => {
    const first = { ...messageFixture({ id: "msg-z", role: "user", text: "先发的消息" }), createdSequence: 1 };
    const second = { ...messageFixture({ id: "msg-a", role: "assistant", text: "后面的回复" }), createdSequence: 2 };
    expect(first.createdAt).toBe(second.createdAt);
    expect(mergeMessages([second], [first]).map(message => message.id)).toEqual(["msg-z", "msg-a"]);
    expect(mergeMessages([first, second], [{ ...first, revision: 2 }]).map(message => message.id)).toEqual(["msg-z", "msg-a"]);
  });

  it("产物与提案各自按版本合并", () => {
    const merged = mergeArtifacts(
      [artifactFixture("a1", "旧标题", "rev-1", 1)],
      [artifactFixture("a1", "新标题", "rev-2", 2)],
    );
    expect(merged[0]!.revisionNumber).toBe(2);
    const staleFirst = mergeArtifacts([artifactFixture("a1", "新标题", "rev-2", 2)], [artifactFixture("a1", "旧标题", "rev-1", 1)]);
    expect(staleFirst[0]!.revisionNumber).toBe(2);
  });

  it("新产出提示按会话去重累积", () => {
    let notices = { byConversation: new Map<string, string[]>() };
    notices = appendNotice(notices, "c1", "art-9");
    notices = appendNotice(notices, "c1", "art-9"); // 去重
    notices = appendNotice(notices, "c1", "art-10");
    notices = appendNotice(notices, "c2", "art-11");
    expect(notices.byConversation.get("c1")).toEqual(["art-9", "art-10"]);
    expect(notices.byConversation.get("c2")).toEqual(["art-11"]);
  });

  it("草稿持久化：文本与修改目标一起保存、可恢复、可清除，坏数据返回 null", () => {
    expect(loadDraft("c1")).toBeNull();
    saveDraft("c1", { text: "再短一点", targetArtifactId: "art-1", targetRevisionId: "rev-1" });
    expect(loadDraft("c1")).toEqual({ text: "再短一点", targetArtifactId: "art-1", targetRevisionId: "rev-1", targetWorkId: null, targetSegment: null });
    window.localStorage.setItem(draftStorageKey("c2"), "{oops");
    expect(loadDraft("c2")).toBeNull();
    clearDraft("c1");
    expect(loadDraft("c1")).toBeNull();
  });

  it("G4-2 库选材草稿持久化与合并：坏条目丢弃，同一定稿下同一素材/文件去重", () => {
    const pick = (label: string, selection: LibraryPick["selection"]): LibraryPick => ({ label, selection });
    const material = pick("山路（Prompt）", { sourceVideo: { artifactId: "art-v", revisionId: "rev-v" }, source: { kind: "artifact_revision", artifactId: "art-src", revisionId: "rev-src" } });
    const file = pick("main.cjs", { sourceVideo: { artifactId: "art-v", revisionId: "rev-v" }, source: { kind: "project_file", project: { artifactId: "art-p", revisionId: "rev-p" }, relativePath: "main.cjs" } });
    saveDraft("c1", { text: "改编", targetArtifactId: null, targetRevisionId: null, librarySelections: [material] });
    expect(loadDraft("c1")?.librarySelections).toEqual([material]);
    // 同一素材重复带入不重复；同一定稿下另一文件、另一条定稿下的同名素材都保留
    expect(mergeLibraryPicks([material], [material, file])).toEqual([material, file]);
    const otherVideo = pick("山路（Prompt）", { sourceVideo: { artifactId: "art-v", revisionId: "rev-v2" }, source: { kind: "artifact_revision", artifactId: "art-src", revisionId: "rev-src" } });
    expect(mergeLibraryPicks([material], [otherVideo])).toEqual([material, otherVideo]);
    // 旧草稿无字段照常读出；坏条目（缺 label/selection 结构）只丢弃该条
    expect(loadDraft("c-noold")?.librarySelections).toBeUndefined();
    window.localStorage.setItem(draftStorageKey("c3"), JSON.stringify({ text: "x", targetArtifactId: null, targetRevisionId: null, librarySelections: [material, { label: "坏" }, { label: 1 }] }));
    expect(loadDraft("c3")?.librarySelections).toEqual([material]);
  });

  it("面板布局持久化：存取往返，非法值被过滤", () => {
    expect(loadPanelLayout()).toBeNull();
    savePanelLayout({ "agent-chat": 62.5, "agent-preview": 37.5 });
    expect(loadPanelLayout()).toEqual({ "agent-chat": 62.5, "agent-preview": 37.5 });
    window.localStorage.setItem("vf:agent-panel-layout:frame", JSON.stringify({ "agent-chat": 0, "agent-preview": -3, "bogus": "x", "agent-chat-2": 120 }));
    expect(loadPanelLayout()).toBeNull(); // 全部无效 → 无布局，回到默认
    window.localStorage.setItem("vf:agent-panel-layout:frame", JSON.stringify({ "agent-chat": 40, "bad": 999 }));
    expect(loadPanelLayout()).toEqual({ "agent-chat": 40 }); // 部分无效只丢弃无效项
  });
});

// —— 组件冒烟 ——
// UIUX-01/06 的样式契约断言（读 CSS 文件）已移至 test/agent-static-contracts.test.ts（server 侧工程）。

describe("AgentWorkbench", () => {
  const luna = { ...BOOTSTRAP.models[0]!, name: "Luna", isDefault: false,
    binding: { ...BOOTSTRAP.models[0]!.binding, modelId: "luna" } };

  it("无默认文本模型时，按钮可发送普通消息，沿用会话选择由服务端决定", async () => {
    const conversation = conversationFixture("selected", "已选模型的会话");
    const message = messageFixture({ id: "continued", role: "user", text: "继续写分镜" });
    const calls = installWorkbenchRoutes({ conversations: [conversation], onRequest: (url, call) => {
      if (url.endsWith("/bootstrap")) return { status: 200, body: { ...BOOTSTRAP, accountRole: "creator", models: [luna] } };
      if (url.endsWith("/messages") && call.method === "POST") return { status: 202, body: { requestId: "req-1", messageId: message.id } };
      if (url.endsWith("/messages/continued")) return { status: 200, body: message };
      return null;
    } });
    renderAt("/agent/selected");
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    await userEvent.type(input, message.text);
    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeEnabled();
    expect(screen.queryByText("Luna")).toBeNull();
    expect(screen.queryByRole("button", { name: "打开模型配置" })).toBeNull();
    await userEvent.click(send);
    await waitFor(() => expect(input).toHaveValue(""));
    expect(calls.filter(call => call.method === "POST").map(call => call.body)).toEqual([{
      commandId: expect.any(String), text: message.text, mode: "new", target: null, skillId: null, proposalRef: null, steerRequestId: null,
      mediaOutboundPolicy: "allow_bound_model",
    }]);
  });

  it.each(["/agent/unselected", "/agent"])("无默认文本模型时，%s 回车发送被拒后保留草稿，可补上点名再回车", async path => {
    const fromWelcome = path === "/agent";
    const conversation = conversationFixture(fromWelcome ? "conv-new" : "unselected", "未选模型的会话");
    const message = messageFixture({ id: "named", role: "user", text: "这次用 Luna 写分镜" });
    const calls = installWorkbenchRoutes({ conversations: fromWelcome ? [] : [conversation],
      snapshots: { [conversation.id]: snapshotFixture(conversation) }, onRequest: (url, call) => {
      if (url.endsWith("/bootstrap")) return { status: 200, body: { ...BOOTSTRAP, models: [luna] } };
      if (url.endsWith("/messages") && call.method === "POST") {
        if ((call.body as MessageInput).text === "写分镜") return { status: 503, body: {
          code: "CAPABILITY_UNAVAILABLE", message: "尚未配置可用的文本模型，请先配置后发送。", retryAction: "none",
        } };
        return { status: 202, body: { requestId: "req-2", messageId: message.id } };
      }
      if (url.endsWith("/messages/named")) return { status: 200, body: message };
      return null;
    } });
    renderAt(path);
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    await userEvent.type(input, "写分镜{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(/点名.*设置默认文本模型/);
    expect(input).toHaveValue("写分镜");
    await screen.findByRole("heading", { name: conversation.title });
    expect(screen.getByRole("alert")).toHaveTextContent(/点名.*设置默认文本模型/);
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("写分镜");
    expect(loadDraft(conversation.id)?.text).toBe("写分镜");
    expect(screen.queryByRole("button", { name: /重试上次发送/ })).toBeNull();
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    await userEvent.type(input, "{Home}这次用 Luna {Enter}");
    await waitFor(() => expect(input).toHaveValue(""));
    const sent = calls.filter(call => call.url.endsWith("/messages") && call.method === "POST");
    expect(sent.map(call => (call.body as MessageInput).text)).toEqual(["写分镜", message.text]);
    expect(sent.every(call => call.url.endsWith(`/conversations/${conversation.id}/messages`))).toBe(true);
    expect(loadDraft(conversation.id)).toBeNull();
  });

  it("无默认文本模型时，可用媒体和不可用文本都不能解锁发送", async () => {
    const models: Bootstrap["models"] = [{ ...luna, availability: "unavailable" }, { ...BOOTSTRAP.models[0]!, kind: "video" }];
    const calls = installWorkbenchRoutes({ conversations: [], onRequest: url =>
      url.endsWith("/bootstrap") ? { status: 200, body: { ...BOOTSTRAP, models } } : null });
    renderAt("/agent");
    await screen.findByRole("button", { name: "配置文本模型" });
    const input = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(input, "这次用 Luna 写分镜{Enter}");
    expect(input).toHaveValue("这次用 Luna 写分镜\n");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("没有当前文本模型也能编辑草稿，去配置再回来不会丢失或误发", async () => {
    let models: Bootstrap["models"] = [];
    const calls = installWorkbenchRoutes({ conversations: [], onRequest: url =>
      url.endsWith("/bootstrap") ? { status: 200, body: { ...BOOTSTRAP, models } } : null });
    const page = renderAt("/agent");
    const example = "我想做一条视频，先一起聊聊想法";
    await userEvent.click(screen.getByRole("button", { name: example }));
    const input = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(input, "{End}。{Enter}先聊结尾。");
    const draft = example + "。\n先聊结尾。";
    expect(input).toHaveValue(draft);
    expect(screen.getByRole("button", { name: /^(排队)?发送$/ })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "配置文本模型" }));
    expect(await screen.findByText("添加你的第一个模型连接")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "返回对话" }));
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(draft);
    page.unmount();
    models = BOOTSTRAP.models;
    renderAt("/agent");
    await waitFor(() => expect(screen.getByRole("button", { name: /^(排队)?发送$/ })).toBeEnabled());
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(draft);
    expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("渲染三栏骨架：模型状态如实展示、会话列表来自 API、预览列表列出产物", async () => {
    const snapshot = snapshotFixture(conversationFixture("conv-1", "旅行视频讨论"), {
      messages: [
        messageFixture({ id: "m1", role: "user", text: "帮我写一个开场" }),
        messageFixture({
          id: "m2", role: "assistant", text: "已交付第一版。",
          references: { artifacts: [{ artifactId: "art-1", revisionId: "rev-1" }], proposalIds: [], runIds: [], materialBatchIds: [] },
        }),
      ],
      artifacts: [artifactFixture("art-1", "开场脚本", "rev-1", 1)],
    });
    installWorkbenchRoutes({ conversations: [conversationFixture("conv-1", "旅行视频讨论")], snapshots: { "conv-1": snapshot } });

    renderAt("/agent/conv-1");

    expect(await screen.findByText("本地离线模型（Faux）")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "打开模型配置" }));
    expect(await screen.findByText("添加你的第一个模型连接")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "旅行视频讨论" }));
    expect(screen.getByRole("heading", { name: "旅行视频讨论" })).toBeInTheDocument();
    expect(screen.getByText("帮我写一个开场")).toBeInTheDocument();
    // 没有阅读记录时，已有产出直接展示，不要求再点一次卡片。
    expect(await screen.findByRole("heading", { name: "开场脚本" })).toBeInTheDocument();
    expect(screen.getByText("已交付第一版。")).toBeInTheDocument();
    // 分栏骨架：真实 Group + 两个 Panel + 分隔条
    expect(screen.getByRole("separator", { name: "调整对话与预览的宽度" })).toBeInTheDocument();
  });

  it("UIUX-01 上滚离底后新消息提示悬浮在滚动区内，不侵入输入区", async () => {
    const conversation = conversationFixture("unseen", "新消息提示");
    const first = messageFixture({ id: "m1", role: "user", text: "开头一句" });
    const late = messageFixture({ id: "m2", role: "assistant", text: "稍后到达的答复" });
    installWorkbenchRoutes({
      conversations: [conversation],
      snapshots: { unseen: snapshotFixture(conversation, { messages: [first] }) },
      onRequest: url => url.endsWith("/messages/m2") ? { status: 200, body: late } : null,
    });
    renderAt("/agent/unseen");
    await screen.findByText("开头一句");
    await waitFor(() => expect(FakeEventSource.instances.some(item => !item.closed)).toBe(true));

    // jsdom 无真实布局：直接给定滚动几何，模拟用户滚离底部（>80px 阈值），再投递新消息业务事件。
    const scroller = document.querySelector<HTMLElement>(".agent-messages")!;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 3000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);

    FakeEventSource.instances.find(item => !item.closed)!.emit("business", { eventId: "m2-event", kind: "message.changed", entityId: "m2", entityVersion: 1 });

    const button = await screen.findByRole("button", { name: "回到最新消息 ↓" });
    const anchor = button.closest(".agent-new-messages-anchor");
    expect(anchor).not.toBeNull();
    // 锚点紧跟消息滚动区且先于输入区：按钮只向滚动区内悬浮，输入框再高也不会被盖住。
    expect(anchor!.previousElementSibling).toBe(scroller);
    const composer = document.querySelector(".agent-composer")!;
    expect(anchor!.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(composer.contains(anchor!)).toBe(false);

    await userEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("button", { name: "回到最新消息 ↓" })).toBeNull());
  });

  it("创建会话走变更安全头并导航到新会话；改名冲突如实报错", async () => {
    const conversations = [conversationFixture("conv-1", "旅行视频讨论")];
    const user = userEvent.setup();
    const calls = installWorkbenchRoutes({
      conversations,
      snapshots: { "conv-2": snapshotFixture(conversationFixture("conv-2", "新的会话")) },
      onCreate: title => {
        const created = conversationFixture("conv-2", title);
        conversations.push(created);
        return { status: 201, body: created };
      },
      onRename: () => ({
        status: 409,
        body: { code: "STALE_REVISION", message: "会话已被其他窗口修改，请刷新后重试。", requestId: "req-x", retryAction: "same_command", currentRevisionId: null },
      }),
    });

    renderAt("/agent");

    await userEvent.click(await screen.findByRole("button", { name: "＋ 新的会话" }));
    await screen.findByText("新的会话", { selector: ".agent-conversation-heading h1" });
    // 创建之后会请求新会话快照，证明前端已切换到 /agent/conv-2
    await waitFor(() => {
      expect(calls.some(call => call.url.includes("/conversations/conv-2/snapshot"))).toBe(true);
    });
    // 变更请求携带工作台安全头与 commandId
    const createCall = calls.find(call => call.url.endsWith("/api/agent/v1/conversations") && call.method === "POST");
    expect(createCall).toBeDefined();
    expect(createCall!.headers["x-video-factory-request"]).toBe("studio");
    expect(createCall!.body).toMatchObject({ title: "新的会话", commandId: expect.any(String) });

    // 改名冲突（409 STALE_REVISION）要如实浮出，不静默
    await userEvent.click(screen.getAllByRole("button", { name: "改名" })[0]!);
    const renameInput = screen.getByRole("textbox", { name: "会话名称" });
    await userEvent.clear(renameInput);
    await userEvent.type(renameInput, "被抢先改名{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("会话已被其他窗口修改，请刷新后重试。");
  });

  it("离开的在途会话只提示新产出，不占用第二条 SSE 或切换当前预览（A-34）", async () => {
    const a = conversationFixture("conv-1", "旅行视频讨论"), b = conversationFixture("conv-2", "咖啡闲聊");
    const snapshots = { "conv-1": { ...snapshotFixture(a), activeRequestId: "running" }, "conv-2": snapshotFixture(b) };
    installWorkbenchRoutes({ conversations: [a, b], snapshots });
    renderAt("/agent/conv-1");
    await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
    await userEvent.click(screen.getByRole("button", { name: "咖啡闲聊" }));
    await screen.findByRole("heading", { name: "咖啡闲聊" });
    snapshots["conv-1"] = { ...snapshotFixture(a, { artifacts: [artifactFixture("art-1", "旅行产物", "rev-1", 1)] }), activeRequestId: null! };
    await waitFor(() => expect(screen.getByTitle("有新产出")).toBeInTheDocument(), { timeout: 3500 });
    expect(FakeEventSource.instances.filter(source => !source.closed)).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "旅行产物" })).toBeNull();
    expect(screen.getByRole("heading", { name: "咖啡闲聊" })).toBeInTheDocument();
  });

  it("发送前校验草稿绑定的修改目标是否过期（A-04 客户端守卫）", async () => {
    const user = userEvent.setup();
    const artifact = artifactFixture("art-1", "开场脚本", "rev-1", 1);
    const calls = installWorkbenchRoutes({
      conversations: [conversationFixture("conv-1", "旅行视频讨论")],
      snapshots: { "conv-1": snapshotFixture(conversationFixture("conv-1", "旅行视频讨论"), { artifacts: [artifact] }) },
    });
    // 预置草稿：绑定的是旧 revisionId
    window.localStorage.setItem(draftStorageKey("conv-1"), JSON.stringify({ text: "再改短一点", targetArtifactId: "art-1", targetRevisionId: "rev-stale" }));

    renderAt("/agent/conv-1");
    await screen.findByText("再改短一点");
    expect(screen.getByText(/针对：开场脚本/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("绑定的修改目标已过期");
    expect(calls.some(call => call.url.endsWith("/conversations/conv-1/messages"))).toBe(false);
  });

  it("提案卡在制作能力接入前禁用确认入口", () => {
    const binding = { providerId: "pi-faux", modelId: "faux-speech-1", connectionId: "conn-1", configurationRevisionId: "cfg-1" };
    render(<ProposalCard proposal={{
      id: "prop-1", conversationId: "conv-1", digest: "sha256:x",
      spec: {
        workId: null, title: "开场视频", inputRevisions: [{ artifactId: "art-1", revisionId: "rev-1" }],
        operations: [{
          operationId: "op-1", outputSlot: "voice",
          inputs: [{ kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-1", digest: "sha256:a" }],
          maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
          kind: "speech", model: binding, parameters: { voiceId: "voice-1", format: "mp3" },
        }],
        finalOutput: { operationId: "op-1", outputSlot: "voice" }, maxSpend: { currency: "CNY", amountMinor: 0 },
      },
      state: "ready", priceDisclosure: "预计 0.00 元（离线验证，不产生真实支出）", expiresAt: "2099-01-01T00:00:00.000Z",
      acceptedRunId: null, revision: 1, acceptanceBlocker: null,
    }} />);
    expect(screen.getByRole("button", { name: "确认制作" })).toBeDisabled();
  });
});

it("A-34 A 的迟到快照与旧流不会覆盖 B 的预览和输入", async () => {
  const a = conversationFixture("a", "旅行 A"), b = conversationFixture("b", "咖啡 B");
  let release!: (value: RouteResult) => void;
  const delayed = new Promise<RouteResult>(resolve => { release = resolve; });
  installWorkbenchRoutes({ conversations: [a, b], snapshots: { b: snapshotFixture(b) },
    onRequest: url => url.endsWith("/a/snapshot") ? delayed : null,
  });
  renderAt("/agent/a");
  await userEvent.click(await screen.findByRole("button", { name: "咖啡 B" }));
  await screen.findByRole("heading", { name: "咖啡 B" });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "B 的未发送想法");
  await act(async () => release({ status: 200, body: snapshotFixture(a, { messages: [messageFixture({ id: "late-a", role: "assistant", text: "A 的迟到回复" })] }) }));
  expect(screen.getByRole("heading", { name: "咖啡 B" })).toBeInTheDocument();
  expect(screen.queryByText("A 的迟到回复")).toBeNull();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("B 的未发送想法");
  expect(FakeEventSource.instances.filter(source => !source.closed)).toHaveLength(1);
});

// —— R3 后台补读最小复现矩阵（execution-pack R3 表六行）——
// 观测面：GET /conversations/{id}/snapshot 的调用计数（每 2s interval 一次）；
// 迟到覆盖/单 SSE/断网恢复由既有 A-34(:669/:724)、A-33/35(:1015)、PC(:156) 用例承载。

const snapshotGetCount = (calls: FetchCall[], id: string) =>
  calls.filter(call => call.method === "GET" && call.url.endsWith(`/conversations/${id}/snapshot`)).length;

it("R3-1 静止会话（无 active/queued、run 终态且账务结清）离开后不持续轮询", async () => {
  const a = conversationFixture("quiet", "已收尾"), b = conversationFixture("busy-b", "进行中");
  const f = productionFixture(a);
  f.snapshot.activeRequestId = null;
  f.snapshot.runs.items = [{ ...f.run, state: "succeeded", revision: 2, finance: { state: "settled", currency: "CNY", reservedMinor: 0, pendingUnknownMinor: 0, settledMinor: 1200, priceKind: "bounded" } }];
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { quiet: f.snapshot, "busy-b": snapshotFixture(b) } });
  renderAt("/agent/quiet");
  await screen.findByRole("heading", { name: "已收尾" });
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  await userEvent.click(screen.getByRole("button", { name: "进行中" }));
  await screen.findByRole("heading", { name: "进行中" });
  const initial = snapshotGetCount(calls, "quiet");
  expect(initial).toBeGreaterThanOrEqual(1);
  await new Promise(resolve => setTimeout(resolve, 3500));
  expect(snapshotGetCount(calls, "quiet")).toBe(initial);
}, 15_000);

it("R3-2 真正在途的会话有界跟踪，事实完成后停止", async () => {
  const a = conversationFixture("live", "在途会话"), b = conversationFixture("watch-b", "旁观会话");
  let finished = false;
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { "watch-b": snapshotFixture(b) }, onRequest: url => {
    if (url.endsWith("/live/snapshot")) return { status: 200, body: { ...snapshotFixture(a), activeRequestId: finished ? null : "req-live" } };
    return null;
  } });
  renderAt("/agent/live");
  await screen.findByRole("heading", { name: "在途会话" });
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  finished = true;
  await userEvent.click(screen.getByRole("button", { name: "旁观会话" }));
  await screen.findByRole("heading", { name: "旁观会话" });
  await waitFor(() => expect(snapshotGetCount(calls, "live")).toBeGreaterThanOrEqual(2), { timeout: 3500 });
  const stabilized = snapshotGetCount(calls, "live");
  await new Promise(resolve => setTimeout(resolve, 3500));
  expect(snapshotGetCount(calls, "live")).toBe(stabilized);
}, 15_000);

it("R3-3 终态 run 待账务核实时保留查询，settled 后停止且不靠单实体读刷量", async () => {
  const a = conversationFixture("billing", "待结算"), b = conversationFixture("peer-b", "同伴会话");
  const f = productionFixture(a);
  const unsettled = { ...f.run, state: "succeeded" as const, revision: 1, finance: { state: "pending_reconciliation" as const, currency: "CNY" as const, reservedMinor: 0, pendingUnknownMinor: 1200, settledMinor: 0, priceKind: "bounded" as const } };
  const settled = { ...unsettled, revision: 2, finance: { state: "settled" as const, currency: "CNY" as const, reservedMinor: 0, pendingUnknownMinor: 0, settledMinor: 1200, priceKind: "bounded" as const } };
  let done = false;
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { "peer-b": snapshotFixture(b) }, onRequest: url => {
    if (url.endsWith("/billing/snapshot")) {
      const snapshot = { ...f.snapshot, activeRequestId: null as string | null };
      snapshot.runs.items = [done ? settled : unsettled];
      return { status: 200, body: snapshot };
    }
    return null;
  } });
  renderAt("/agent/billing");
  await screen.findByRole("heading", { name: "待结算" });
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  await userEvent.click(screen.getByRole("button", { name: "同伴会话" }));
  await screen.findByRole("heading", { name: "同伴会话" });
  await waitFor(() => expect(snapshotGetCount(calls, "billing")).toBeGreaterThanOrEqual(2), { timeout: 3500 });
  done = true;
  await waitFor(() => expect(snapshotGetCount(calls, "billing")).toBeGreaterThanOrEqual(3), { timeout: 3500 });
  const stabilized = snapshotGetCount(calls, "billing");
  await new Promise(resolve => setTimeout(resolve, 3500));
  expect(snapshotGetCount(calls, "billing")).toBe(stabilized);
  // 账务事实在快照首页内：不应退化为每 tick 单实体读 run。
  expect(calls.filter(call => call.url.endsWith(`/runs/${f.run.id}`))).toHaveLength(0);
}, 20_000);

it("R3-4 旧 queued 消息离开最新快照页后取得真实终态，不永久轮询（修前缺陷）", async () => {
  const a = conversationFixture("stale", "离页排队"), b = conversationFixture("fresh-b", "新会话");
  const queued = messageFixture({ id: "msg-stale", role: "user", state: "queued", requestId: "req-stale", text: "还在排队" });
  const completed = messageFixture({ id: "msg-stale", role: "user", state: "completed", requestId: "req-stale", text: "还在排队", revision: 2 });
  let left = false;
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { "fresh-b": snapshotFixture(b) }, onRequest: url => {
    if (url.endsWith("/stale/snapshot")) {
      return { status: 200, body: left ? { ...snapshotFixture(a), activeRequestId: null } : { ...snapshotFixture(a, { messages: [queued] }), activeRequestId: "req-stale" } };
    }
    if (url.endsWith("/messages/msg-stale")) return { status: 200, body: completed };
    return null;
  } });
  renderAt("/agent/stale");
  await screen.findByRole("heading", { name: "离页排队" });
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  left = true;
  await userEvent.click(screen.getByRole("button", { name: "新会话" }));
  await screen.findByRole("heading", { name: "新会话" });
  // 离页 queued 只能靠单实体读取取回真实终态（复用 message.changed 的合并缝）。
  await waitFor(() => expect(calls.some(call => call.url.endsWith("/messages/msg-stale"))).toBe(true), { timeout: 6500 });
  const stabilized = snapshotGetCount(calls, "stale");
  await new Promise(resolve => setTimeout(resolve, 3500));
  expect(snapshotGetCount(calls, "stale")).toBe(stabilized);
  expect(calls.filter(call => call.url.endsWith("/messages/msg-stale"))).toHaveLength(1);
}, 20_000);

it("R3-7 A→B→A 快速往返：在途离页补读不被代际守卫吞掉，真实终态回到列表（修前缺陷）", async () => {
  const a = conversationFixture("race", "竞态会话"), b = conversationFixture("race-b", "落脚会话");
  const queued = messageFixture({ id: "msg-race", role: "user", state: "queued", requestId: "req-race", text: "排队中的那句" });
  const completed = messageFixture({ id: "msg-race", role: "user", state: "completed", requestId: "req-race", text: "排队中的那句", revision: 2 });
  type Deferred = (value: RouteResult) => void;
  const deferreds: Deferred[] = [];
  let left = false;
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { "race-b": snapshotFixture(b) }, onRequest: url => {
    if (url.endsWith("/race/snapshot")) {
      return { status: 200, body: left ? { ...snapshotFixture(a), activeRequestId: null } : { ...snapshotFixture(a, { messages: [queued] }), activeRequestId: "req-race" } };
    }
    if (url.endsWith("/messages/msg-race")) return new Promise<RouteResult>(resolve => { deferreds.push(resolve); });
    return null;
  } });
  vi.useFakeTimers();
  // 假时钟下 user-event 的指针延时会挂起；fireEvent 无定时器依赖。
  const click = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  try {
    renderAt("/agent/race");
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(screen.getByRole("heading", { name: "竞态会话" })).toBeInTheDocument();
    expect(screen.getByText("排队中的那句")).toBeInTheDocument();
    left = true;
    await click("落脚会话");
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(screen.getByRole("heading", { name: "落脚会话" })).toBeInTheDocument();
    // 离开后首个 tick：快照显示 msg-race 已离页 → 记录 queuedOffPage 并发起单实体补读（挂起）。
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(deferreds).toHaveLength(1);
    // 补读在途时快速切回 A：latest 重建丢掉 messages 里的 queued 条目，代际 +1。
    // 推进超过一个轮询周期，确保重建落定，尚未返回的补读也没有被重复发出。
    await click(/竞态会话/);
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(screen.getByRole("heading", { name: "竞态会话" })).toBeInTheDocument();
    // 重建后消息列表不再有该条，但请求仍在排队条以「已等待」显示——等待补读给真实终态。
    expect(screen.getByText(/已等待/)).toBeInTheDocument();
    // 补读此刻返回真实终态。修前：代际守卫吞掉合并 → 排队条永久「已等待」，消息不回列表且无重试路径。
    await act(async () => { deferreds[0]!({ status: 200, body: completed }); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText("排队中的那句")).toBeInTheDocument();
    // 合并触发的批量快照（120ms 节流）落定后，排队条消失、无「已排队」状态残留。
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByText(/已等待/)).toBeNull();
    expect(screen.queryByText("已排队")).toBeNull();
    // 终态稳定：不再对该会话轮询或重复补读。
    const stabilized = snapshotGetCount(calls, "race");
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect(snapshotGetCount(calls, "race")).toBe(stabilized);
    expect(deferreds).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
}, 20_000);

it("R3-8 离页消息补读失败后重新出现在快照中仍排队，读到终态才停止补读", async () => {
  const a = conversationFixture("r3-retry-a", "后台重试 A"), b = conversationFixture("r3-retry-b", "当前对话 B");
  const queued = messageFixture({ id: "r3-retry-message", role: "user", requestId: "r3-retry-request", state: "queued", text: "A 的排队请求" });
  const terminal: Message = { ...queued, state: "stopped", revision: 2 };
  const latest = messageFixture({ id: "r3-retry-latest", role: "assistant", text: "A 的最新消息" });
  const bMessage = messageFixture({ id: "r3-retry-peer", role: "assistant", text: "B 的对话消息" });
  const onPage = snapshotFixture(a, { messages: [queued, latest] });
  const snapshots = { [a.id]: onPage, [b.id]: snapshotFixture(b, { messages: [bMessage] }) };
  const messageUrl = `/api/agent/v1/messages/${queued.id}`;
  let attempts = 0;
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots, onRequest: url => {
    if (url !== messageUrl) return null;
    if (++attempts === 1) return { status: 503, body: { code: "UNAVAILABLE", message: "消息暂时不可读取" } };
    return { status: 200, body: terminal };
  } });
  const messageReads = () => calls.filter(call => call.method === "GET" && call.url === messageUrl).length;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const switchTo = (title: string) => act(async () => { fireEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: title })); });

  vi.useFakeTimers();
  try {
    renderAt(`/agent/${a.id}`);
    await advance(0);
    expect(screen.getByText("已排队")).toBeInTheDocument();
    const initialAStream = FakeEventSource.instances[0]!;
    expect(initialAStream.url).toBe(`/api/agent/v1/conversations/${a.id}/events?cursor=cursor-${a.id}&deltaReplay=continuation`);
    await switchTo(b.title);
    const bStream = FakeEventSource.instances.at(-1)!;
    expect(initialAStream.closed).toBe(true);
    expect(bStream.url).toBe(`/api/agent/v1/conversations/${b.id}/events?cursor=cursor-${b.id}&deltaReplay=continuation`);
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "B 的草稿" } });

    snapshots[a.id] = snapshotFixture(a, { messages: [latest] });
    await advance(2000);
    expect(snapshotGetCount(calls, a.id)).toBe(2);
    expect(messageReads()).toBe(1);
    snapshots[a.id] = onPage;
    await advance(2000);
    expect(snapshotGetCount(calls, a.id)).toBe(3);
    expect(messageReads(), "仍然 queued 的快照不能取消上次失败的定向读取").toBe(2);

    await advance(6000);
    expect(messageReads()).toBe(2);
    expect(snapshotGetCount(calls, a.id)).toBe(3);
    expect(FakeEventSource.instances).toEqual([initialAStream, bStream]);
    expect(bStream.closed).toBe(false);
    expect(screen.getByText(bMessage.text)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("B 的草稿");
    expect(screen.queryByText(queued.text)).toBeNull();
    expect(screen.queryByText(latest.text)).toBeNull();
    expect(screen.queryByText("消息暂时不可读取")).toBeNull();

    // 切回 A 时最新窗口重建，返回的快照仍带较旧的 queued 修订。
    await switchTo(a.title);
    expect(snapshotGetCount(calls, a.id)).toBe(4);
    expect(screen.getByRole("region", { name: "本轮结果" })).toHaveTextContent("本轮已停止");
    expect(screen.getByText(queued.text).closest("[data-message-id]")).toHaveTextContent("已停止");
  } finally {
    vi.useRealTimers();
  }
});

it("R3-9 切回后重连采用快照游标，迟到的旧页和消息事件不覆盖补读终态", async () => {
  const a = conversationFixture("r3-cursor-a", "重连对话 A"), b = conversationFixture("r3-cursor-b", "临时对话 B");
  const history = messageFixture({ id: "r3-cursor-history", role: "assistant", text: "A 的更早消息" });
  const queued = messageFixture({ id: "r3-cursor-message", role: "user", requestId: "r3-cursor-request", state: "queued", text: "A 的待处理消息" });
  const running: Message = { ...queued, state: "running", revision: 2 };
  const terminal: Message = { ...queued, state: "stopped", revision: 3 };
  const latest = messageFixture({ id: "r3-cursor-latest", role: "assistant", text: "A 的当前页消息" });
  const offPage = snapshotFixture(a, { messages: [latest] });
  offPage.messages.nextCursor = "history-page / 2";
  let aResponse: RouteResult = { status: 200, body: snapshotFixture(a, { messages: [queued] }) };
  let finishMessage!: (value: RouteResult) => void, finishOldRead!: (value: RouteResult) => void, finishPage!: (value: RouteResult) => void;
  const messageResult = new Promise<RouteResult>(resolve => { finishMessage = resolve; });
  const oldReadResult = new Promise<RouteResult>(resolve => { finishOldRead = resolve; });
  const pageResult = new Promise<RouteResult>(resolve => { finishPage = resolve; });
  const messageUrl = `/api/agent/v1/messages/${queued.id}`;
  const pageUrl = `/api/agent/v1/conversations/${a.id}/messages?cursor=history-page%20%2F%202`;
  let messageReads = 0;
  const calls = installWorkbenchRoutes({ conversations: [a, b], onRequest: url => {
    if (url.endsWith(`/${a.id}/snapshot`)) return aResponse;
    if (url === pageUrl) return pageResult;
    if (url === messageUrl) {
      messageReads++;
      if (messageReads === 1) return messageResult;
      if (messageReads === 2) return oldReadResult;
    }
    return null;
  } });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });

  vi.useFakeTimers();
  try {
    renderAt(`/agent/${a.id}`);
    await advance(0);
    expect(screen.getByText("已排队")).toBeInTheDocument();
    await click(b.title);
    aResponse = { status: 200, body: offPage };
    await advance(2000);
    expect(messageReads).toBe(1);

    await click(a.title);
    const interrupted = FakeEventSource.instances.at(-1)!;
    expect(interrupted.url).toBe(`/api/agent/v1/conversations/${a.id}/events?cursor=cursor-${a.id}&deltaReplay=continuation`);
    expect(screen.getByText(latest.text)).toBeInTheDocument();
    expect(screen.getByText("1 条请求排队")).toBeInTheDocument();
    expect(screen.queryByText("已排队")).toBeNull();
    await click("加载更早的消息");
    expect(calls.filter(call => call.method === "GET" && call.url === pageUrl)).toHaveLength(1);
    aResponse = { status: 503, body: { code: "UNAVAILABLE", message: "SSE 重连暂不可用" } };
    interrupted.emit("reset_required", { reason: "cursor_expired" });
    await advance(0);
    expect(screen.getByText("SSE 重连暂不可用")).toBeInTheDocument();
    expect(FakeEventSource.instances.filter(source => !source.closed)).toHaveLength(0);
    aResponse = { status: 200, body: { ...offPage, eventCursor: "resume/A + 17" } };
    await act(async () => { window.dispatchEvent(new Event("online")); });
    const resumed = FakeEventSource.instances.at(-1)!;
    expect(FakeEventSource.instances.filter(source => !source.closed)).toEqual([resumed]);
    expect(resumed.url).toBe(`/api/agent/v1/conversations/${a.id}/events?cursor=resume%2FA%20%2B%2017&deltaReplay=continuation`);
    const streamCount = FakeEventSource.instances.length;

    const olderEvent = { eventId: "r3-old-event", cursor: "older-event", conversationId: a.id, kind: "message.changed", entityId: queued.id, entityVersion: 1, notification: "quiet", createdAt: queued.createdAt };
    resumed.emit("business", olderEvent);
    expect(messageReads).toBe(2);
    // 当前的 A 流使用真实游标，在 B 发起的补读此时才返回。
    await act(async () => { finishMessage({ status: 200, body: terminal }); });
    expect(screen.getByText("已停止")).toBeInTheDocument();
    expect(FakeEventSource.instances).toHaveLength(streamCount);
    expect(resumed.closed).toBe(false);

    interrupted.emit("business", { ...olderEvent, eventId: "r3-retired-stream-event" });
    expect(messageReads).toBe(2);
    await act(async () => { finishOldRead({ status: 200, body: running }); });
    expect(screen.getByText("已停止")).toBeInTheDocument();
    expect(screen.queryByText("处理中")).toBeNull();

    await act(async () => { finishPage({ status: 200, body: { items: [history, queued], nextCursor: null, watermark: "history-watermark" } }); });
    await advance(120);
    expect(screen.getByText(history.text)).toBeInTheDocument();
    expect(screen.getAllByText(queued.text)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "加载更早的消息" })).toBeNull();
    expect(screen.getByText("已停止")).toBeInTheDocument();
    expect(screen.queryByText("已排队")).toBeNull();
    expect(FakeEventSource.instances).toHaveLength(streamCount);
    expect(resumed.closed).toBe(false);

    await click(b.title);
    const stable = snapshotGetCount(calls, a.id);
    await advance(6000);
    expect(messageReads).toBe(2);
    expect(snapshotGetCount(calls, a.id)).toBe(stable);
  } finally {
    vi.useRealTimers();
  }
});

it("R3-10 切回 A 后在途离页补读失败一次，留在 A 自动取回终态", async () => {
  const a = conversationFixture("retry-return-a", "原对话 A"), b = conversationFixture("retry-return-b", "临时对话 B");
  const queued = messageFixture({ id: "retry-return-message", role: "user", requestId: "retry-return-request", state: "queued", text: "A 留在上一页的请求" });
  const completed: Message = { ...queued, state: "completed", revision: 2 };
  const bMessage = messageFixture({ id: "retry-return-peer", role: "assistant", text: "B 的独立回复" });
  const snapshots = { [a.id]: snapshotFixture(a, { messages: [queued] }), [b.id]: snapshotFixture(b, { messages: [bMessage] }) };
  const messageUrl = `/api/agent/v1/messages/${queued.id}`;
  const responses: ((value: RouteResult) => void)[] = [];
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots, onRequest: url => url === messageUrl
    ? new Promise<RouteResult>(resolve => { responses.push(resolve); }) : null });
  const messageReads = () => calls.filter(call => call.method === "GET" && call.url === messageUrl).length;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const switchTo = (title: string) => act(async () => { fireEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: title })); });

  vi.useFakeTimers();
  try {
    renderAt(`/agent/${a.id}`);
    await advance(0);
    const composer = () => screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.change(composer(), { target: { value: "A 的草稿" } });
    await switchTo(b.title);
    fireEvent.change(composer(), { target: { value: "B 的草稿" } });
    snapshots[a.id] = snapshotFixture(a);
    await advance(2000);
    expect(messageReads()).toBe(1);

    await switchTo(a.title);
    expect(screen.getByText(/已等待/)).toBeInTheDocument();
    expect(composer()).toHaveValue("A 的草稿");
    const stream = FakeEventSource.instances.at(-1)!;
    const snapshotCount = snapshotGetCount(calls, a.id);
    await advance(4000);
    expect(messageReads()).toBe(1);
    await act(async () => { responses[0]!({ status: 503, body: { code: "UNAVAILABLE", message: "暂不可读取" } }); });
    await advance(2000);
    expect(messageReads()).toBe(2);
    expect(snapshotGetCount(calls, a.id)).toBe(snapshotCount);
    await advance(4000);
    expect(messageReads()).toBe(2);
    await act(async () => { responses[1]!({ status: 200, body: completed }); });
    expect(screen.queryByText(/已等待/)).toBeNull();
    expect(screen.getByText(queued.text).closest("[data-message-id]")).toHaveAttribute("data-state", "completed");
    await advance(120);
    const settledSnapshots = snapshotGetCount(calls, a.id);
    await advance(6000);
    expect(messageReads()).toBe(2);
    expect(snapshotGetCount(calls, a.id)).toBe(settledSnapshots);
    expect(FakeEventSource.instances.filter(source => !source.closed)).toEqual([stream]);

    await switchTo(b.title);
    expect(composer()).toHaveValue("B 的草稿");
    expect(screen.getByText(bMessage.text)).toBeInTheDocument();
    expect(screen.queryByText(queued.text)).toBeNull();
    expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("R3-11 刷新直达历史消息时，最新快照游标跨过的终态仍可按消息 ID 补读", async () => {
  const conversation = conversationFixture("retry-anchor", "定位旧请求");
  const queued = messageFixture({ id: "retry-anchor-message", role: "user", requestId: "retry-anchor-request", state: "queued", text: "定位的旧请求" });
  const completed: Message = { ...queued, state: "completed", revision: 2 };
  const newer = messageFixture({ id: "retry-anchor-newer", role: "assistant", text: "定位窗口以后的回复" });
  const messageUrl = `/api/agent/v1/messages/${queued.id}`;
  const anchorUrl = `/api/agent/v1/conversations/${conversation.id}/messages?anchorMessageId=${queued.id}`;
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshotFixture(conversation, { messages: [newer] }) }, onRequest: url => {
    if (url === anchorUrl) return { status: 200, body: { items: [queued], nextCursor: null, watermark: "anchor-before-completion" } };
    if (url === messageUrl) return { status: 200, body: completed };
    return null;
  } });

  vi.useFakeTimers();
  try {
    renderAt(`/agent/${conversation.id}?anchor=${queued.id}`);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const row = screen.getByText(queued.text).closest("[data-message-id]");
    expect(row).toHaveAttribute("data-anchor", "true");
    expect(row).toHaveAttribute("data-state", "queued");
    const stream = FakeEventSource.instances.at(-1)!;
    await act(async () => { await vi.advanceTimersByTimeAsync(2120); });
    expect(row).toHaveAttribute("data-state", "completed");
    expect(screen.queryByText(newer.text)).toBeNull();
    expect(FakeEventSource.instances.filter(source => !source.closed)).toEqual([stream]);
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(calls.filter(call => call.method === "GET" && call.url === messageUrl)).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("R3-5 后台补读单次>2s：不叠加请求、不被序号饿死、最新有效结果进缓存（修前缺陷）", async () => {
  const a = conversationFixture("slow", "慢响应"), b = conversationFixture("fast-b", "快会话");
  type Deferred = (value: RouteResult) => void;
  const deferreds: Deferred[] = [];
  let armed = false;
  const activeSnapshot = () => ({ ...snapshotFixture(a), activeRequestId: "req-slow" as string | null });
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { slow: activeSnapshot(), "fast-b": snapshotFixture(b) }, onRequest: url => {
    if (armed && url.endsWith("/slow/snapshot")) return new Promise<RouteResult>(resolve => { deferreds.push(resolve); });
    return null;
  } });
  vi.useFakeTimers();
  // 假时钟下 user-event 的指针延时会挂起；fireEvent 无定时器依赖。
  const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  try {
    renderAt("/agent/slow");
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(screen.getByRole("heading", { name: "慢响应" })).toBeInTheDocument();
    armed = true;
    await click("快会话");
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(screen.getByRole("heading", { name: "快会话" })).toBeInTheDocument();
    // 4 个 tick 全部在途未返回：同一会话只允许 1 个在途补读（修前：每 tick 叠加到 4）。
    for (let i = 0; i < 4; i++) await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(deferreds).toHaveLength(1);
    // 慢响应携带新产物返回时必须被接受（修前：更新序号已发出，本响应被丢弃，通知永不出现）。
    const art1 = artifactFixture("art-slow-1", "迟到产物一", "rev-1", 1);
    await act(async () => { deferreds[0]!({ status: 200, body: { ...snapshotFixture(a, { artifacts: [art1] }), activeRequestId: "req-slow" } }); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTitle("有新产出")).toBeInTheDocument();
    // 上一响应落地后下一 tick 才补新请求；结果依次进缓存，不饿死。
    const before = snapshotGetCount(calls, "slow");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(snapshotGetCount(calls, "slow")).toBe(before + 1);
    const art2 = artifactFixture("art-slow-2", "迟到产物二", "rev-1", 1);
    await act(async () => { deferreds.at(-1)!({ status: 200, body: { ...snapshotFixture(a, { artifacts: [art1, art2] }), activeRequestId: "req-slow" } }); await vi.advanceTimersByTimeAsync(0); });
    // 终态响应（activeRequestId=null）接受后轮询停止。
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(deferreds.length).toBe(3);
    await act(async () => { deferreds.at(-1)!({ status: 200, body: { ...snapshotFixture(a, { artifacts: [art1, art2] }), activeRequestId: null } }); await vi.advanceTimersByTimeAsync(0); });
    const stopped = snapshotGetCount(calls, "slow");
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect(snapshotGetCount(calls, "slow")).toBe(stopped);
    // 切回后能看到缓存里的最新有效结果（迟到产物已进 cache，由恢复入口重建视图）。
    // 徽标在按钮内部，可访问名变为「慢响应 有新产出」，用部分匹配定位。
    armed = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /慢响应/ })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(screen.getByRole("heading", { name: "迟到产物一" })).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
}, 20_000);

it("R3-6 组件卸载后不再发起后台补读", async () => {
  const a = conversationFixture("gone", "卸载会话"), b = conversationFixture("stay-b", "留守会话");
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: {
    gone: { ...snapshotFixture(a), activeRequestId: "req-gone" }, "stay-b": snapshotFixture(b),
  } });
  const ui = renderAt("/agent/gone");
  await screen.findByRole("heading", { name: "卸载会话" });
  await waitFor(() => expect(FakeEventSource.instances.some(source => !source.closed)).toBe(true));
  await userEvent.click(screen.getByRole("button", { name: "留守会话" }));
  await screen.findByRole("heading", { name: "留守会话" });
  const before = snapshotGetCount(calls, "gone");
  ui.unmount();
  await new Promise(resolve => setTimeout(resolve, 3500));
  expect(snapshotGetCount(calls, "gone")).toBe(before);
}, 15_000);

it("A-07/32 历史引用固定版本；新 head 不改阅读；历史稿只读，意见只对最新稿（B03/A10）", async () => {
  const conversation = conversationFixture("a", "版本讨论");
  let head = artifactFixture("art-1", "脚本", "rev-2", 2);
  const oldMessage = messageFixture({ id: "old-message", role: "assistant", text: "历史交付", references: { artifacts: [{ artifactId: "art-1", revisionId: "rev-1" }], proposalIds: [], runIds: [], materialBatchIds: [] } });
  const calls = installWorkbenchRoutes({ conversations: [conversation], onRequest: (url, call) => {
    if (url.endsWith("/a/snapshot")) return { status: 200, body: snapshotFixture(conversation, { artifacts: [head], messages: [oldMessage] }) };
    if (url.endsWith("/artifacts/art-1")) return { status: 200, body: head };
    if (url.includes("/revisions/")) { const revisionId = url.split("/").at(-1)!; return { status: 200, body: { ...REVISION_FIXTURE, revisionId, revisionNumber: Number(revisionId.at(-1)), content: { format: "markdown", text: `正文 ${revisionId}` } } }; }
    if (call.method === "POST" && url.endsWith("/feedback")) return { status: 201, body: { messageId: "feedback-1" } };
    return null;
  } });
  renderAt("/agent/a");
  await userEvent.click((await screen.findAllByRole("button", { name: "脚本 · v1，现名：脚本" }))[0]!);
  expect(await screen.findByText("正文 rev-1")).toBeInTheDocument();
  // 历史修订统一只读：不暴露会被服务端拒绝的旧稿意见/修改入口。
  expect(screen.getByText("历史版本仅阅读")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "打开新版 v2" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "只记录意见" })).toBeNull();
  expect(screen.queryByRole("button", { name: "提意见" })).toBeNull();
  head = artifactFixture("art-1", "脚本", "rev-3", 3);
  const source = FakeEventSource.instances.find(item => !item.closed)!;
  source.emit("business", { eventId: "event-new", kind: "artifact.delivered", notification: "new_output", entityId: "art-1", entityVersion: 3 });
  await userEvent.click(screen.getByText("脚本 v1", { selector: "summary" }));
  await screen.findByRole("button", { name: "查看最新 v3" });
  expect(screen.getByText("正文 rev-1")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "查看最新 v3" }));
  expect(await screen.findByText("正文 rev-3")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "脚本 · v1，现名：脚本" }));
  expect(await screen.findByText("正文 rev-1")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "打开新版 v3" }));
  expect(await screen.findByText("正文 rev-3")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /打开新版/ })).toBeNull();
  // 最新稿可记录意见；提交目标就是当前最新修订。
  await userEvent.click(screen.getByRole("button", { name: "只记录意见" }));
  await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "对最新版的意见");
  await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
  await waitFor(() => expect(calls.find(call => call.method === "POST" && call.url.endsWith("/feedback"))?.body).toMatchObject({ target: { revisionId: "rev-3" }, text: "对最新版的意见" }));
});

// R4/A11：历史引用卡主识别用「类型·准确版本」；产物改名升版后当前名只作补充说明，点击仍开原修订。
it("R4 产物改名并升到 v3 后：历史引用卡主识别仍是「脚本 · v1」，现名只是补充，点击打开 v1 原文", async () => {
  const conversation = conversationFixture("rename", "改名回看");
  const oldMessage = messageFixture({ id: "old-message", role: "assistant", text: "当时的交付", references: { artifacts: [{ artifactId: "art-1", revisionId: "rev-1" }], proposalIds: [], runIds: [], materialBatchIds: [] } });
  const calls = installWorkbenchRoutes({ conversations: [conversation], onRequest: url => {
    if (url.endsWith("/rename/snapshot")) return { status: 200, body: snapshotFixture(conversation, { artifacts: [artifactFixture("art-1", "定稿方案", "rev-3", 3)], messages: [oldMessage] }) };
    if (url.endsWith("/artifacts/art-1")) return { status: 200, body: artifactFixture("art-1", "定稿方案", "rev-3", 3) };
    if (url.includes("/revisions/")) { const revisionId = url.split("/").at(-1)!; return { status: 200, body: { ...REVISION_FIXTURE, revisionId, revisionNumber: Number(revisionId.at(-1)), content: { format: "markdown", text: `正文 ${revisionId}` } } }; }
    return null;
  } });
  renderAt("/agent/rename");
  const row = (await screen.findByText("当时的交付")).closest("[data-message-id]") as HTMLElement;
  const card = within(row).getByRole("button", { name: "脚本 · v1，现名：定稿方案" });
  expect(within(card).getByText("脚本 · v1").tagName).toBe("STRONG");
  expect(within(card).getByText("现名：定稿方案")).toBeInTheDocument();
  await userEvent.click(card);
  expect(await screen.findByText("正文 rev-1")).toBeInTheDocument();
  expect(screen.queryByText("正文 rev-3")).toBeNull();
  expect(calls.filter(call => call.url.endsWith("/revisions/rev-1"))).toHaveLength(1);
});

it("重新打开已有对话时，保留已阅读的旧版本，不自动换成最新产出", async () => {
  const conversation = conversationFixture("a", "恢复阅读");
  localStorage.setItem("vf:agent-reading:a", JSON.stringify({ artifactId: "art-1", revisionId: "rev-1" }));
  installWorkbenchRoutes({ conversations: [conversation], snapshots: {
    a: snapshotFixture(conversation, { artifacts: [artifactFixture("art-1", "脚本", "rev-2", 2)] }),
  }, onRequest: url => url.includes("/revisions/") ? { status: 200, body: {
    ...REVISION_FIXTURE, revisionId: url.split("/").at(-1)!,
    content: { format: "markdown", text: `恢复正文 ${url.split("/").at(-1)}` },
  } } : null });
  renderAt("/agent/a");
  expect(await screen.findByText("恢复正文 rev-1")).toBeInTheDocument();
  expect(screen.queryByText("恢复正文 rev-2")).toBeNull();
});

it("U03/B02 无创作事项的普通聊天点开素材消息：准确批次独立预览，不建事项不重搜", async () => {
  const conversation = conversationFixture("conv-m", "素材闲聊");
  const message = messageFixture({ id: "msg-m", role: "assistant", text: "帮你找了几张参考。",
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: ["batch-solo"] } });
  const calls = installWorkbenchRoutes({ conversations: [conversation], onRequest: url => {
    if (url.endsWith("/conv-m/snapshot")) return { status: 200, body: snapshotFixture(conversation, { messages: [message] }) };
    if (url.endsWith("/material-batches/batch-solo")) return { status: 200, body: {
      batchId: "batch-solo", revision: 1, requestId: "req-m", toolCallId: "call-m",
      query: { kind: "image", query: "城市街景", limit: 6 }, retrievedAt: "2026-01-01T00:00:00.000Z", messageId: "msg-m",
      results: [{ candidateId: "c-m", provider: "pexels", providerAssetId: "px-c-m", kind: "image", title: "街景参考甲",
        sourceUrl: "https://www.pexels.com/photo/c-m/", creatorName: "作者乙", creatorUrl: "https://www.pexels.com/@b/",
        previewUrl: "https://images.pexels.com/c-m.jpg", width: 1920, height: 1280, durationMs: null,
        licenseUrl: "https://www.pexels.com/license/c-m/" }],
    } };
    return null;
  } });
  renderAt("/agent/conv-m");
  await screen.findByText("帮你找了几张参考。");
  const row = document.querySelector('[data-message-id="msg-m"]')! as HTMLElement;
  await userEvent.click(within(row).getByRole("button", { name: /素材/ }));
  expect(await screen.findByTestId("standalone-batch")).toBeInTheDocument();
  expect(await screen.findByText("街景参考甲")).toBeInTheDocument();
  expect(screen.getByText("城市街景")).toBeInTheDocument();
  // 只读取该批次详情一次；不创建事项、不重发搜索、无任何写请求。
  expect(calls.filter(call => call.method === "GET" && call.url.endsWith("/material-batches/batch-solo"))).toHaveLength(1);
  expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
  expect(calls.filter(call => call.url.includes("/works"))).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "返回" }));
  await waitFor(() => expect(screen.queryByTestId("standalone-batch")).toBeNull());
});

it("音乐候选保留原批次顺序，采用第二首用准确引用且重试不丢聊天草稿", async () => {
  const conversation = conversationFixture("conv-music", "音乐闲聊");
  const snapshot = snapshotFixture(conversation, { messages: [messageFixture({ id: "music-search", role: "assistant", text: "这是先前的两首候选。",
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: ["audio-old"] } })] });
  snapshot.materialBatches = [{ batchId: "audio-new", requestId: "new-search", messageId: null,
    query: { provider: "freetouse", kind: "audio", query: "新的音乐搜索", limit: 2 }, retrievedAt: "2026-01-02T00:00:00Z", resultCount: 2 }];
  const batch: MaterialBatch = {
    batchId: "audio-old", revision: 1, requestId: "old-search", toolCallId: "music-call", messageId: "music-search",
    query: { provider: "freetouse", kind: "audio", query: "雨后音乐", limit: 2 }, retrievedAt: "2026-01-01T00:00:00Z",
    results: [
      { candidateId: "old-song-1", provider: "freetouse", providerAssetId: "track-1", kind: "audio", title: "After Rain", creatorName: "作者甲、作者乙", creatorUrl: null,
        sourceUrl: "https://freetouse.com/music/track-1", previewUrl: "https://cdn.example.com/preview.mp3", width: null, height: null, durationMs: 124000,
        licenseUrl: "https://freetouse.com/license", licenseName: "FreeToUse Non-Premium", usageScope: "个人社交平台 UGC，需署名", attributionText: "After Rain by 作者甲、作者乙 — https://freetouse.com/music", vocalKind: "song", lyricsLanguage: "en" },
      { candidateId: "old-song-2", provider: "freetouse", providerAssetId: "track-2", kind: "audio", title: "未标声乐的曲目", creatorName: null, creatorUrl: null,
        sourceUrl: "https://freetouse.com/music/track-2", previewUrl: null, width: null, height: null, durationMs: null, licenseUrl: "https://freetouse.com/license" },
    ],
  };
  let attempts = 0;
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { "conv-music": snapshot }, onRequest: (url, call) => {
    if (url.endsWith("/material-batches/audio-old")) return { status: 200, body: batch };
    if (call.method === "POST" && url.endsWith("/messages")) {
      if (++attempts === 1) {
        snapshot.messages.items.push(messageFixture({ id: "music-adopt", role: "user", text: (call.body as MessageInput).text }));
        throw new TypeError("response lost");
      }
      return { status: 202, body: { requestId: "music-request", messageId: "music-adopt", state: "completed", replayed: true, runId: null } };
    }
    return null;
  } });
  renderAt("/agent/conv-music");
  const input = await screen.findByRole("textbox", { name: "消息输入" });
  await waitFor(() => expect(input).toBeEnabled());
  await userEvent.type(input, "下一条还没发的想法");
  const message = document.querySelector('[data-message-id="music-search"]') as HTMLElement;
  await userEvent.click(within(message).getByRole("button", { name: /素材/ }));
  const pane = await screen.findByTestId("standalone-batch");
  await within(pane).findByText("After Rain");
  expect(Array.from(pane.querySelectorAll("ol > li strong"), item => item.textContent)).toEqual(["After Rain", "未标声乐的曲目"]);
  expect(within(pane).getByText(/124 秒 · 歌曲（来源标注） · 歌词语言：en/)).toBeInTheDocument();
  expect(within(pane).getByText("时长未知 · 声乐未知")).toBeInTheDocument();
  expect(within(pane).getByText(/采用后试听/)).toBeInTheDocument();
  expect(within(pane).getByRole("textbox", { name: "发布署名" })).toHaveValue(batch.results[0]!.attributionText);
  expect(pane.querySelectorAll("audio")).toHaveLength(1);
  const audio = pane.querySelector("audio");
  expect(audio).toHaveAttribute("src", "/api/agent/v1/material-batches/audio-old/candidates/old-song-1/preview");
  expect(audio?.getAttribute("src")).not.toContain("cdn.example.com");
  expect(audio).toHaveAttribute("controls");
  expect(audio).toHaveAttribute("preload", "none");
  expect(audio).not.toHaveAttribute("autoplay");
  expect(pane.querySelector("img")).toBeNull();
  expect(calls.filter(call => call.method === "POST")).toEqual([]);
  const adopt = within(pane).getByRole("button", { name: "采用「未标声乐的曲目」" });
  await userEvent.click(adopt);
  await screen.findByText("连接暂不可用，请检查服务后重试。");
  expect(input).toHaveValue("下一条还没发的想法");
  await userEvent.click(adopt);
  await waitFor(() => expect(attempts).toBe(2));
  const commands = calls.filter(call => call.method === "POST").map(call => call.body as MessageInput);
  expect(commands[1]).toEqual(commands[0]);
  expect(commands[0]).toMatchObject({ target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null });
  expect(commands[0]!.text).toContain("/material-batches/audio-old#candidate=old-song-2");
  expect(commands[0]!.text).not.toContain("audio-new");
  expect(commands[0]!.text).not.toContain("personal_social_ugc");
  expect(commands[0]!.text).toContain("用途不明且影响许可时请先向我澄清");
  expect(commands[0]!.reviewConfirmation).toBeUndefined();
  const link = await screen.findByRole("link", { name: "「雨后音乐」原批次第 2 首音乐「未标声乐的曲目」" });
  expect(link.getAttribute("href")).toContain("/material-batches/audio-old#candidate=old-song-2");
  expect(document.querySelector('[data-message-id="music-adopt"]')).not.toHaveTextContent("old-song-2");
  expect(input).toHaveValue("下一条还没发的想法");
  expect(screen.queryByRole("tab", { name: /内容草稿/ })).toBeNull();
  expect(calls.filter(call => call.url.includes("/material-batches/")).map(call => call.url)).toEqual(["/api/agent/v1/material-batches/audio-old"]);
});

it("音乐候选同源试听：ID 编码、无外站直连、预览失败提示、收起停播且零采用写入", async () => {
  const batchId = "batch/incompetech#1";
  const candidateId = "track:beachfront 100%#a";
  const encodedBatchId = encodeURIComponent(batchId);
  const encodedCandidateId = encodeURIComponent(candidateId);
  const conversation = conversationFixture("conv-music-preview", "海边配乐");
  const snapshot = snapshotFixture(conversation, {
    messages: [messageFixture({
      id: "msg-incompetech", role: "assistant", text: "找到两首免费配乐。",
      references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [batchId] },
    })],
  });
  const batch: MaterialBatch = {
    batchId, revision: 1, requestId: "req-incompetech", toolCallId: "call-incompetech", messageId: "msg-incompetech",
    query: { provider: "incompetech", kind: "audio", query: "beachfront", limit: 2 }, retrievedAt: "2026-01-01T00:00:00Z",
    results: [
      {
        candidateId, provider: "incompetech", providerAssetId: "beachfront-celebration", kind: "audio", title: "Beachfront Celebration",
        creatorName: "Kevin MacLeod", creatorUrl: "https://incompetech.com",
        sourceUrl: "https://incompetech.com/music/royalty-free/music.html",
        previewUrl: "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Beachfront%20Celebration.mp3",
        width: null, height: null, durationMs: 187000,
        licenseUrl: "https://creativecommons.org/licenses/by/4.0/", licenseName: "CC BY 4.0",
        usageScope: "需署名", attributionText: "Beachfront Celebration by Kevin MacLeod (CC BY 4.0)", vocalKind: "instrumental",
      },
      {
        candidateId: "track:no-preview", provider: "incompetech", providerAssetId: "no-preview", kind: "audio", title: "无试听地址曲目",
        creatorName: "Kevin MacLeod", creatorUrl: null,
        sourceUrl: "https://incompetech.com/music/royalty-free/music.html",
        previewUrl: null, width: null, height: null, durationMs: 95000,
        licenseUrl: "https://creativecommons.org/licenses/by/4.0/", licenseName: "CC BY 4.0",
      },
    ],
  };
  const calls = installWorkbenchRoutes({
    conversations: [conversation],
    snapshots: { "conv-music-preview": snapshot },
    onRequest: url => url.endsWith(`/material-batches/${encodedBatchId}`) ? { status: 200, body: batch } : null,
  });
  renderAt("/agent/conv-music-preview");
  const message = await waitFor(() => {
    const row = document.querySelector('[data-message-id="msg-incompetech"]') as HTMLElement | null;
    expect(row).not.toBeNull();
    return row!;
  });
  await userEvent.click(within(message).getByRole("button", { name: /素材/ }));
  const pane = await screen.findByTestId("standalone-batch");
  await within(pane).findByText("Beachfront Celebration");

  const expectedPreviewSrc = `/api/agent/v1/material-batches/${encodedBatchId}/candidates/${encodedCandidateId}/preview`;
  const playableItem = within(pane).getByText("Beachfront Celebration").closest("li")!;
  const noPreviewItem = within(pane).getByText("无试听地址曲目").closest("li")!;

  const audio = within(playableItem).getByLabelText("试听 Beachfront Celebration") as HTMLAudioElement;
  expect(audio).toHaveAttribute("src", expectedPreviewSrc);
  expect(audio.getAttribute("src")).not.toContain("incompetech.com");
  expect(audio).toHaveAttribute("controls");
  expect(audio).toHaveAttribute("preload", "none");
  expect(audio).not.toHaveAttribute("autoplay");
  expect(within(playableItem).getByRole("link", { name: "原素材" })).toHaveAttribute("href", batch.results[0]!.sourceUrl);
  expect(within(playableItem).getByRole("textbox", { name: "发布署名" })).toHaveValue(batch.results[0]!.attributionText);

  expect(noPreviewItem.querySelector("audio")).toBeNull();
  expect(within(noPreviewItem).getByText(/采用后试听/)).toBeInTheDocument();

  fireEvent.error(audio);
  expect(within(playableItem).getByRole("status")).toHaveTextContent("音频预览加载失败");

  // 收起批次时暂停正在播放的音频并卸载播放器，不继续播放。
  Object.defineProperty(audio, "paused", { value: false, configurable: true });
  const pauseSpy = vi.spyOn(audio, "pause").mockImplementation(() => {});
  const details = pane.querySelector("details.agent-batch") as HTMLDetailsElement;
  details.open = false;
  fireEvent(details, new Event("toggle"));
  await waitFor(() => expect(pane.querySelector("audio")).toBeNull());
  expect(pauseSpy).toHaveBeenCalledTimes(1);
  expect(within(pane).queryByText(/音频预览加载失败/)).toBeNull();

  // 重新展开后按需恢复同源播放器，且不保留陈旧报错。
  details.open = true;
  fireEvent(details, new Event("toggle"));
  const reopenedAudio = await within(pane).findByLabelText("试听 Beachfront Celebration");
  expect(reopenedAudio).toHaveAttribute("src", expectedPreviewSrc);
  expect(within(pane).queryByText(/音频预览加载失败/)).toBeNull();

  // 全程仅只读预览，不触发采用或任何写请求。
  expect(calls.filter(call => call.method === "POST")).toEqual([]);
});

it("S1-08 恢复首页外旧修订时，不能丢弃快于快照的 head 读取", async () => {
  const conv = conversationFixture("restore-old", "分页后恢复阅读");
  localStorage.setItem("vf:agent-reading:restore-old", JSON.stringify({ artifactId: "old-art", revisionId: "old-v1" }));
  let release!: (value: RouteResult) => void;
  const pendingSnapshot = new Promise<RouteResult>(resolve => { release = resolve; });
  installWorkbenchRoutes({ conversations: [conv], onRequest: url => {
    if (url.endsWith("/snapshot")) return pendingSnapshot;
    if (url.endsWith("/artifacts/old-art")) return { status: 200, body: artifactFixture("old-art", "首页之外的旧作品", "old-v3", 3) };
    if (url.endsWith("/revisions/old-v1")) return { status: 200, body: { ...REVISION_FIXTURE, artifactId: "old-art", revisionId: "old-v1", content: { format: "markdown", text: "刷新后仍是第一版正文" } } };
    return null;
  } });
  renderAt("/agent/restore-old");
  await screen.findByRole("button", { name: "分页后恢复阅读" });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { release({ status: 200, body: snapshotFixture(conv, { artifacts: [artifactFixture("new-art", "较新作品", "new-v1", 1)] }) }); });
  expect(await screen.findByRole("heading", { name: "首页之外的旧作品" })).toBeInTheDocument();
  expect(screen.getByText("刷新后仍是第一版正文")).toBeInTheDocument();
  expect(screen.getByText("查看最新 v3")).toBeInTheDocument();
});

it.each([false, true])("同一份共享草稿在通知前点击发送也只能沿用原请求；原请求已确认=%s", async accepted => {
  const a = conversationFixture("shared-send", "共享消息意图");
  const text = "这条草稿只发送一次";
  const draftSendId = "cmd-shared-draft";
  saveDraft(a.id, { text, draftSendId, targetArtifactId: null, targetRevisionId: null });
  const message = messageFixture({ id: "msg-shared-draft", role: "user", text });
  const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "req-shared", messageId: message.id, replayed: true } };
    if (url.endsWith(`/messages/${message.id}`)) return { status: 200, body: message };
    return null;
  } });
  renderAt(`/agent/${a.id}`);
  await screen.findByRole("heading", { name: a.title });
  const original: MessageInput = { commandId: draftSendId, text, target: null, skillId: null, steerRequestId: null, proposalRef: null, mode: "new" };
  claimDraftSend(a.id, draftSendId, original);
  if (accepted) acceptDraftSend(a.id, draftSendId);
  // 不派发 storage 事件，旧画面仍显示普通发送。
  await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(""));
  const posts = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
  expect(posts().map(call => call.body)).toEqual(accepted ? [] : [original]);
  // 用户明确重新输入完全相同的文字，得到另一份草稿和另一个命令。
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), text);
  await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
  expect(posts()).toHaveLength(accepted ? 1 : 2);
  expect(posts().at(-1)?.body).toMatchObject({ text });
  expect((posts().at(-1)?.body as MessageInput).commandId).not.toBe(draftSendId);
});

it("并发认领同一草稿的两页共用命令；明确拒绝后仍可重新尝试，不串到另一会话", () => {
  const id = "simultaneous-send", token = "cmd-same-edit";
  const plan: MessageInput = { commandId: "first-local", text: "正式发送", target: null, mode: "new", skillId: null, proposalRef: null, steerRequestId: null };
  const write = Storage.prototype.setItem;
  let inBetween: ReturnType<typeof claimDraftSend> | undefined;
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key.endsWith(`:${id}:${token}`) && !inBetween) {
      spy.mockRestore();
      inBetween = claimDraftSend(id, token, { ...plan, commandId: "second-local" });
    }
    write.call(this, key, value);
  });
  const first = claimDraftSend(id, token, plan);
  expect(first).toEqual({ state: "pending", command: { ...plan, commandId: token } });
  expect(inBetween).toEqual(first);
  releaseDraftSend(id, token);
  expect(readDraftSend(id, token)).toBeNull();
  expect(claimDraftSend(id, token, plan)).toEqual(first);
  acceptDraftSend(id, token);
  expect(claimDraftSend(id, token, plan)).toEqual({ state: "accepted" });
  expect(readDraftSend("another-conversation", token)).toBeNull();
});

it("已打开的另一页可编辑成新草稿，旧发送被确认时不清除它", async () => {
  const a = conversationFixture("shared-new-edit", "保留后续草稿");
  const token = "cmd-original-only";
  const original: MessageInput = { commandId: token, text: "旧草稿", target: null, mode: "new", skillId: null, proposalRef: null, steerRequestId: null };
  saveDraft(a.id, { text: original.text, draftSendId: token, targetArtifactId: null, targetRevisionId: null });
  claimDraftSend(a.id, token, original);
  const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "req-next", messageId: "next-msg", replayed: false } };
    return null;
  } });
  renderAt(`/agent/${a.id}`);
  await screen.findByRole("button", { name: /重试上次发送/ });
  const composer = screen.getByRole("textbox", { name: "消息输入" });
  fireEvent.change(composer, { target: { value: "B 已编辑的后续草稿" } });
  acceptDraftSend(a.id, token);
  act(() => window.dispatchEvent(new StorageEvent("storage", { key: `vf:agent-draft-send:${a.id}:${token}/accepted` })));
  expect(composer).toHaveValue("B 已编辑的后续草稿");
  expect(screen.queryByRole("button", { name: /重试上次发送/ })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
  const [post] = calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
  expect(post?.body).toMatchObject({ text: "B 已编辑的后续草稿" });
  expect((post?.body as MessageInput).commandId).not.toBe(token);
});

it("事件流失败对成功快照也退避；短暂 open 不清零，稳定后恢复首档且切页取消重连", async () => {
  const a = conversationFixture("sse-paced", "断流退避"), b = conversationFixture("sse-next", "另一会话");
  let snapshots = 0;
  const reply = messageFixture({ id: "sse-recovered", role: "assistant", text: "断流期间已经完成" });
  installWorkbenchRoutes({ conversations: [a, b], snapshots: { [a.id]: snapshotFixture(a), [b.id]: snapshotFixture(b) }, onRequest: url => {
    if (!url.endsWith(`/${a.id}/snapshot`)) return null;
    snapshots++;
    return { status: 200, body: { ...snapshotFixture(a, snapshots > 1 ? { messages: [reply] } : {}), eventCursor: `cursor-paced-${snapshots}` } };
  } });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const last = () => FakeEventSource.instances.at(-1)!;
  const fail = () => act(() => last().onerror?.());
  vi.useFakeTimers();
  try {
    renderAt(`/agent/${a.id}`);
    await advance(0);
    expect(snapshots).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(1);
    fail();
    await advance(299);
    expect(snapshots).toBe(1);
    await advance(1);
    expect(snapshots).toBe(2);
    expect(last().url).toContain("cursor-paced-2");
    expect(screen.getAllByText(reply.text)).toHaveLength(1);
    last().emit("open", null);
    await advance(800);
    fail();
    await advance(599);
    expect(snapshots).toBe(2);
    await advance(1);
    expect(snapshots).toBe(3);
    expect(last().url).toContain("cursor-paced-3");
    last().emit("open", null);
    await advance(1500);
    fail();
    await advance(300);
    expect(snapshots).toBe(4);
    expect(screen.getAllByText(reply.text)).toHaveLength(1);
    expect(FakeEventSource.instances.filter(source => !source.closed)).toEqual([last()]);
    fail();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: b.title })); });
    await advance(5000);
    expect(snapshots).toBe(4);
    expect(last().url).toContain(b.id);
    expect(FakeEventSource.instances.filter(source => !source.closed)).toEqual([last()]);
  } finally { vi.useRealTimers(); }
});

it("欢迎页创建回执丢失，刷新后重试同一创建与发送身份", async () => {
  const a = conversationFixture("conv-replayed-welcome", "原来的欢迎页会话");
  let creates = 0;
  const calls = installWorkbenchRoutes({ conversations: [], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/conversations")) {
      return ++creates === 1 ? { status: 503, body: { code: "UNAVAILABLE", message: "创建回执未到" } } : { status: 201, body: a };
    }
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "req-welcome-replay", messageId: "msg-welcome-replay", replayed: false } };
    return null;
  } });
  const first = renderAt("/agent");
  const text = "从欢迎页开始一件作品";
  fireEvent.change(await screen.findByRole("textbox", { name: "消息输入" }), { target: { value: text } });
  await userEvent.click(await screen.findByRole("button", { name: /^发送$/ }));
  await screen.findByRole("button", { name: /重试上次发送/ });
  first.unmount();
  renderAt("/agent");
  await userEvent.click(await screen.findByRole("button", { name: /重试上次发送/ }));
  const created = calls.filter(call => call.method === "POST" && call.url.endsWith("/conversations"));
  const sent = calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
  expect(created).toHaveLength(2);
  expect(created[0]!.body).toEqual(created[1]!.body);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toContain(a.id);
  expect(sent[0]!.body).toMatchObject({ commandId: (created[0]!.body as { commandId: string }).commandId, text });
});

it("原发送结果未知时编辑下一稿并刷新，仍可恢复原命令且不消费下一稿", async () => {
  const a = conversationFixture("pending-after-reload", "核对原单并保留下一稿");
  let posts = 0;
  const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
    if (call.method !== "POST" || !url.endsWith("/messages")) return null;
    if (++posts === 1) return { status: 503, body: { code: "UNAVAILABLE", message: "首条结果未知" } };
    return { status: 202, body: { requestId: "req-original", messageId: "msg-original", replayed: false } };
  } });
  const first = renderAt(`/agent/${a.id}`);
  await screen.findByRole("heading", { name: a.title });
  const text = screen.getByRole("textbox", { name: "消息输入" });
  fireEvent.change(text, { target: { value: "第一条创作请求" } });
  await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByRole("button", { name: /重试上次发送/ });
  fireEvent.change(text, { target: { value: "未发送的下一稿" } });
  first.unmount();
  renderAt(`/agent/${a.id}`);
  const next = screen.getByRole("textbox", { name: "消息输入" });
  expect(next).toHaveValue("未发送的下一稿");
  await userEvent.click(await screen.findByRole("button", { name: /重试上次发送/ }));
  const requests = calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
  expect(requests).toHaveLength(2);
  expect(requests[0]!.body).toEqual(requests[1]!.body);
  expect(requests[1]!.body).toMatchObject({ text: "第一条创作请求" });
  expect(next).toHaveValue("未发送的下一稿");
});

it("消费一份旧草稿后仍能恢复旧页后来写入的无版本新文字", async () => {
  const a = conversationFixture("later-legacy-edit", "恢复旧页的新文字");
  const initial = { text: "旧写第一稿", targetArtifactId: null, targetRevisionId: null };
  saveDraft(a.id, initial);
  const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "req-legacy-consumed", messageId: "msg-legacy-consumed", replayed: false } };
    return null;
  } });
  const first = renderAt(`/agent/${a.id}`);
  await screen.findByRole("heading", { name: a.title });
  await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(""));
  // d9ab8df 保存的是没有 draftSendId 的草稿，即使先前已被新版认领过。
  const later = "旧页面后来另写的未发送文字";
  saveDraft(a.id, { ...initial, text: later });
  first.unmount();
  renderAt(`/agent/${a.id}`);
  expect(await screen.findByRole("textbox", { name: "消息输入" })).toHaveValue(later);
  await waitFor(() => expect(screen.getByRole("button", { name: /^发送$/ })).toBeEnabled());
  expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(1);
});

it("A-10 HTTP 回执丢失重试原 commandId，保留后来输入的草稿", async () => {
  const a = conversationFixture("a", "重试讨论"); let posts = 0;
  const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { a: snapshotFixture(a) }, onRequest: (url, call) => {
    if (call.method !== "POST" || !url.endsWith("/messages")) return null;
    if (++posts === 1) throw new TypeError("response lost");
    return { status: 200, body: { requestId: "same-request", replayed: true } };
  } });
  renderAt("/agent/a"); await screen.findByRole("heading", { name: "重试讨论" });
  const text = screen.getByRole("textbox", { name: "消息输入" });
  await userEvent.type(text, "原来的要求"); await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  const retry = await screen.findByRole("button", { name: "重试上次发送（保留原请求）" });
  await userEvent.clear(text); await userEvent.type(text, "后来的草稿"); await userEvent.click(retry);
  await waitFor(() => expect(posts).toBe(2));
  const commands = calls.filter(call => call.method === "POST").map(call => call.body);
  expect(commands[1]).toEqual(commands[0]);
  expect(text).toHaveValue("后来的草稿");
});

it.each(["artifact", "proposal"] as const)("审计 F6：旧发送重试不清除同文字但改绑 %s 的新草稿", async kind => {
  const conv = conversationFixture("retry-binding", "重试绑定");
  const f = productionFixture(conv), snap = f.snapshot;
  const originalTarget = { artifactId: "art-1", revisionId: "rev-1", workId: null };
  const old = { commandId: "original-command", text: "把结尾改短一些", mode: "new", steerRequestId: null, skillId: null,
    target: kind === "artifact" ? originalTarget : null, proposalRef: kind === "proposal" ? { proposalId: "previous-proposal", digest: "b".repeat(64) } : null };
  const newArtifact = artifactFixture("art-2", "第二份作品", "rev-2", 1);
  snap.artifacts.items.push(newArtifact);
  localStorage.setItem(`vf:agent-send:${conv.id}`, JSON.stringify(old));
  saveDraft(conv.id, { text: old.text, targetArtifactId: null, targetRevisionId: null });
  const calls = installWorkbenchRoutes({ conversations: [conv], snapshots: { [conv.id]: snap }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 200, body: { replayed: true } };
    return null;
  } });
  renderAt(`/agent/${conv.id}`);
  if (kind === "artifact") {
    await userEvent.click(await screen.findByRole("button", { name: "第二份作品" }));
    await userEvent.click(screen.getByRole("button", { name: "提意见" }));
  } else await userEvent.click((await screen.findAllByRole("button", { name: "回复这份提案" }))[0]!);
  const before = loadDraft(conv.id);
  await userEvent.click(await screen.findByRole("button", { name: "重试上次发送（保留原请求）" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "重试上次发送（保留原请求）" })).toBeNull());
  expect(calls.find(call => call.method === "POST")?.body).toEqual(old);
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(old.text);
  expect(loadDraft(conv.id)).toEqual(before);
});

it("审计 F7：存储清理失败不能把服务端已成功的发送当作失败", async () => {
  const conv = conversationFixture("storage", "存储不可用"); let posts = 0;
  installWorkbenchRoutes({ conversations: [conv], snapshots: { storage: snapshotFixture(conv) }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) { posts++; return { status: 200, body: { replayed: false } }; }
    return null;
  } });
  renderAt("/agent/storage"); await screen.findByRole("heading", { name: "存储不可用" });
  const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("storage denied"); });
  try {
    const text = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(text, "正常发送"); await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
    await waitFor(() => expect(text).toHaveValue(""));
    expect(posts).toBe(1); expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试上次发送（保留原请求）" })).toBeNull();
  } finally { remove.mockRestore(); }
});

it("审计 F6 回归：无显式绑定的首次干预继承当前目标，未改动的草稿正常清空", async () => {
  const conv = conversationFixture("steer-draft", "干预当前制作前的改稿");
  const target = { artifactId: "art-1", revisionId: "rev-1", workId: null };
  const snap = snapshotFixture(conv, { messages: [messageFixture({ id: "active", role: "user", text: "改这份", requestId: "active-request", state: "running", target })] });
  snap.activeRequestId = "active-request";
  const calls = installWorkbenchRoutes({ conversations: [conv], snapshots: { [conv.id]: snap }, onRequest: (url, call) => call.method === "POST" && url.endsWith("/messages") ? { status: 200, body: { replayed: false } } : null });
  renderAt(`/agent/${conv.id}`); await screen.findByRole("heading", { name: conv.title });
  const text = screen.getByRole("textbox", { name: "消息输入" });
  await userEvent.type(text, "结尾再安静一点"); await userEvent.click(screen.getByRole("button", { name: "补充当前请求" }));
  await waitFor(() => expect(text).toHaveValue(""));
  expect(calls.find(call => call.method === "POST")?.body).toMatchObject({ mode: "steer", target, steerRequestId: "active-request" });
});

it.each([false, true])("审计 F5：末次费用事件补读失败保留重连入口，历史页=%s", async outsideFirstPage => {
  const conv = conversationFixture("billing-resync", "费用同步"), f = productionFixture(conv);
  const run = { ...f.run, state: "succeeded" as const, finance: { state: "pending_reconciliation" as const, currency: "CNY" as const, reservedMinor: 0, pendingUnknownMinor: 1200, settledMinor: 0, priceKind: "bounded" as const } };
  f.snapshot.runs.items = [run];
  f.snapshot.messages.items.push(messageFixture({ id: "finished-run", role: "system_notice", text: "执行结束，费用待核", references: { artifacts: [], proposalIds: [], runIds: [run.id], materialBatchIds: [] } }));
  let failReads = false;
  let latest: Run = run;
  installWorkbenchRoutes({ conversations: [conv], snapshots: { [conv.id]: f.snapshot }, onRequest: url => {
    if (url.endsWith(`/runs/${run.id}`)) { if (failReads) throw new TypeError("offline until restored"); return { status: 200, body: latest }; }
    return null;
  } });
  renderAt(`/agent/${conv.id}`); await screen.findByRole("heading", { name: "费用同步" });
  await userEvent.click(screen.getByRole("button", { name: "制作记录 · 1" }));
  await screen.findByText(/供应商账单待核对/);
  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed)).toBe(true));
  // 自动补读与手动重连可交错；按网络状态失败，不假定谁先消耗第几次读取。
  failReads = true;
  latest = { ...run, revision: 2, finance: { state: "settled", currency: "CNY", reservedMinor: 0, pendingUnknownMinor: 0, settledMinor: 1200, priceKind: "bounded" } };
  f.snapshot.runs.items = outsideFirstPage ? [] : [latest];
  FakeEventSource.instances.find(s => !s.closed)!.emit("business", { eventId: "last-billing", kind: "run.changed", entityId: run.id, entityVersion: 2 });
  const reconnect = await screen.findByRole("button", { name: "重新连接" });
  if (!outsideFirstPage) failReads = false;
  await userEvent.click(reconnect);
  if (outsideFirstPage) {
    await screen.findByText(/部分最新状态尚未同步/);
    failReads = false;
    await userEvent.click(screen.getByRole("button", { name: "重新连接" }));
  }
  expect(await screen.findByText(/费用已核对/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
});

it("A-33/35 断流清掉临时字，重新快照且保留草稿，旧连接迟到内容不再进入", async () => {
  const a = conversationFixture("a", "连接恢复");
  let failNextSnapshot = false;
  const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { a: snapshotFixture(a) }, onRequest: url => {
    if (failNextSnapshot && url.endsWith("/snapshot")) { failNextSnapshot = false; throw new TypeError("network offline"); }
    return null;
  } });
  renderAt("/agent/a"); await screen.findByRole("heading", { name: "连接恢复" });
  await waitFor(() => expect(FakeEventSource.instances.filter(source => !source.closed)).toHaveLength(1));
  const source = FakeEventSource.instances[0]!;
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "保留草稿");
  source.emit("text.delta", { requestId: "r1", sequence: 0, text: "临时流式" });
  source.emit("text.delta", { requestId: "r1", sequence: 1, text: "文本" });
  expect(await screen.findByText("临时流式文本")).toBeInTheDocument();
  failNextSnapshot = true;
  act(() => source.onerror?.());
  expect(screen.queryByText("临时流式文本")).toBeNull();
  await screen.findByText("连接暂不可用。已保留当前阅读和草稿。", {}, { timeout: 2500 });
  await userEvent.click(screen.getByRole("button", { name: "重新连接" }));
  await waitFor(() => expect(FakeEventSource.instances.length).toBe(2));
  expect(screen.queryByText("连接暂不可用。已保留当前阅读和草稿。")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  source.emit("text.delta", { requestId: "r1", sequence: 2, text: "已关闭连接的迟到内容" });
  expect(screen.queryByText("已关闭连接的迟到内容")).toBeNull();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留草稿");
  expect(calls.filter(call => call.url.endsWith("/snapshot"))).toHaveLength(3);
});

// R6 慢连接拼错进行中回复的客户端守卫：未见本轮第 0 帧、也非新段开头（replace）的
// 流中段增量不拼接；第 0 帧或 replace 帧到达后正常恢复显示。
it("R6 流中段增量不拼接，第 0 帧或新段开头到达后恢复", async () => {
  const a = conversationFixture("a", "慢读恢复");
  installWorkbenchRoutes({ conversations: [a], snapshots: { a: snapshotFixture(a) } });
  renderAt("/agent/a"); await screen.findByRole("heading", { name: "慢读恢复" });
  await waitFor(() => expect(FakeEventSource.instances.filter(source => !source.closed)).toHaveLength(1));
  const source = FakeEventSource.instances[0]!;
  source.emit("text.delta", { requestId: "r9", sequence: 3, text: "流中段缺上文" });
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(screen.queryByText(/流中段缺上文/)).toBeNull();
  source.emit("text.delta", { requestId: "r9", sequence: 0, text: "从第 0 帧开始" });
  expect(await screen.findByText("从第 0 帧开始")).toBeInTheDocument();
  source.emit("text.delta", { requestId: "r9", sequence: 4, text: "新段开头", replace: true });
  expect(await screen.findByText("新段开头")).toBeInTheDocument();
  expect(screen.queryByText(/从第 0 帧开始/)).toBeNull();
});

it("A-32 首屏之外的产物按事件 ID 读取；旧分页晚到不覆盖新版本", async () => {
  const a = conversationFixture("a", "许多产物");
  const artifacts = Array.from({ length: 50 }, (_, i) => artifactFixture(`art-${i + 1}`, `产物 ${i + 1}`, `rev-${i + 1}`, 1));
  const snapshot = snapshotFixture(a, { artifacts }); snapshot.artifacts.nextCursor = "older-page";
  let resolvePage!: (value: RouteResult) => void;
  const page = new Promise<RouteResult>(resolve => { resolvePage = resolve; });
  const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { a: snapshot }, onRequest: url => {
    if (url.includes("/artifacts?cursor=")) return page;
    if (url.endsWith("/artifacts/old")) return { status: 200, body: artifactFixture("old", "早先的产物", "old-v3", 3) };
    if (url.endsWith("/revisions/old-v3")) return { status: 200, body: { ...REVISION_FIXTURE, artifactId: "old", revisionId: "old-v3", revisionNumber: 3, content: { format: "markdown", text: "旧产物的最新正文" } } };
    return null;
  } });
  renderAt("/agent/a");
  await userEvent.click(await screen.findByRole("button", { name: "产物 1" }));
  await screen.findByRole("heading", { name: "产物 1" });
  await userEvent.click(screen.getByRole("button", { name: "更多产物" }));
  FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "old-update", kind: "artifact.delivered", notification: "new_output", entityId: "old", entityVersion: 3 });
  await waitFor(() => expect(calls.some(call => call.url.endsWith("/artifacts/old"))).toBe(true));
  await screen.findByRole("button", { name: /早先的产物/ });
  await act(async () => resolvePage({ status: 200, body: { items: [artifactFixture("old", "早先的产物", "old-v1", 1)], nextCursor: null, watermark: "old-page-watermark" } }));
  expect(screen.getByRole("heading", { name: "产物 1" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /早先的产物/ }));
  expect(await screen.findByText("旧产物的最新正文")).toBeInTheDocument();
  expect(calls.some(call => call.url.endsWith("/revisions/old-v1"))).toBe(false);
});

it("A-07/32 改名刷新首屏后保留已加载的旧会话和翻页位置", async () => {
  let latest = conversationFixture("a", "最近会话");
  const older = conversationFixture("b", "较早会话");
  installWorkbenchRoutes({ conversations: [], onRequest: (url, call) => {
    if (call.method !== "GET") return null;
    if (url.endsWith("/conversations")) return { status: 200, body: { items: [latest], nextCursor: "older", watermark: "wm" } };
    if (url.includes("/conversations?cursor=")) return { status: 200, body: { items: [older], nextCursor: null, watermark: "wm" } };
    return null;
  }, onRename: () => {
    latest = conversationFixture("a", "改好的会话", 2);
    return { status: 200, body: latest };
  } });
  renderAt("/agent");
  await userEvent.click(await screen.findByRole("button", { name: "更多会话" }));
  await screen.findByRole("button", { name: "较早会话" });
  await userEvent.click(screen.getAllByRole("button", { name: "改名" })[0]!);
  await userEvent.clear(screen.getByRole("textbox", { name: "会话名称" }));
  await userEvent.type(screen.getByRole("textbox", { name: "会话名称" }), "改好的会话{Enter}");
  await screen.findByRole("button", { name: "改好的会话" });
  expect(screen.getByRole("button", { name: "较早会话" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "更多会话" })).toBeNull();
});

it("Frame 首页可直接发送，创建会话后沿用该请求且不自动开始制作", async () => {
  const created = conversationFixture("conv-new", "新的会话");
  const calls = installWorkbenchRoutes({ conversations: [], snapshots: { "conv-new": snapshotFixture(created) }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "new-request" } };
    return null;
  } });
  renderAt("/agent");
  await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toBeEnabled());
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "先聊聊想法，暂时不要制作");
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  await waitFor(() => expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(1));
  expect(calls.find(call => call.url.endsWith("/messages"))?.body).toMatchObject({ text: "先聊聊想法，暂时不要制作", target: null, proposalRef: null });
  await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(""));
  expect(calls.filter(call => call.url.includes("acceptances"))).toHaveLength(0);
});

it("§11.7 来源8/10 输入框“从作品库选择”：勾选并入草稿可移除，new 携带、steer 不消耗，发送后消息可回看", async () => {
  const conversation = conversationFixture("conv-lib", "跨片改编");
  const snap = snapshotFixture(conversation);
  snap.activeRequestId = "req-live";
  const entry = libraryVideoFixture();
  let posted = 0;
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { "conv-lib": snap }, onRequest: (url, call) => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: [entry], nextCursor: null } };
    if (call.method === "POST" && url.endsWith("/messages")) {
      posted += 1;
      if (posted === 2) snap.messages.items.push(messageFixture({ id: "msg-sent", role: "user", text: "用这份方案做改编",
        librarySelections: [{ sourceVideo: entry.video, source: { kind: "artifact_revision", artifactId: "art-lib-mat", revisionId: "rev-lib-mat" } }] }));
      return { status: 202, body: { requestId: "req-back" } };
    }
    return null;
  } });
  renderAt("/agent/conv-lib");
  await screen.findByRole("textbox", { name: "消息输入" });
  // 弹层只并入当前草稿：取消不发送、选择可移除，正文与阅读位置不动。
  await userEvent.click(screen.getByRole("button", { name: "从作品库选择" }));
  await userEvent.click(await screen.findByRole("button", { name: /山路定稿/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /山路/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /main\.cjs/ }));
  await userEvent.click(screen.getByRole("button", { name: /加入输入框（2）/ }));
  expect(await screen.findByText(/作品库 · 山路（Prompt）/)).toBeInTheDocument();
  expect(screen.getByText(/作品库 · main\.cjs/)).toBeInTheDocument();
  expect(loadDraft("conv-lib")?.librarySelections).toHaveLength(2);
  await userEvent.click(screen.getByRole("button", { name: "移除 main.cjs" }));
  expect(screen.queryByText(/main\.cjs/)).toBeNull();
  expect(loadDraft("conv-lib")?.librarySelections).toHaveLength(1);
  // steer 是对在途请求的补充说明：不携带库选材，也不消耗 chips。
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "这轮先保持原方案");
  await userEvent.click(screen.getByRole("button", { name: "补充当前请求" }));
  await waitFor(() => expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(1));
  let command = calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as Record<string, unknown>;
  expect(command.mode).toBe("steer");
  expect(command.librarySelections).toBeUndefined();
  await waitFor(() => expect(screen.getByText(/作品库 · 山路（Prompt）/)).toBeInTheDocument());
  // new 请求携带准确 selection（不含展示 label）；发送成功后 chips 消费、已发送消息可回看来源。
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "用这份方案做改编");
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  await waitFor(() => expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(2));
  command = calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))[1]!.body as Record<string, unknown>;
  expect(command.mode).toBe("new");
  expect(command.librarySelections).toEqual([{ sourceVideo: entry.video, source: { kind: "artifact_revision", artifactId: "art-lib-mat", revisionId: "rev-lib-mat" } }]);
  await waitFor(() => expect(screen.queryByText(/作品库 · 山路（Prompt）/)).toBeNull());
  expect(await screen.findByText("作品库 · 素材")).toBeInTheDocument();
  expect(loadDraft("conv-lib")).toBeNull();
});

it("DG-R1 库中 3 个 raw 视频与旧修订可分别预览下载选择，刷新草稿后仅发送才携带准确来源", async () => {
  const conversation = conversationFixture("conv-raw", "素材讨论");
  const entry = libraryVideoFixture({ project: null, projectFiles: [], materials: [
    { label: "原始片段一", kind: "video", source: { kind: "run_input", runId: "source-run", operationId: "assemble", inputIndex: 0, blobId: "raw-one" }, provenance: [] },
    { label: "原始片段二", kind: "video", source: { kind: "run_input", runId: "source-run", operationId: "assemble", inputIndex: 1, blobId: "raw-two" }, provenance: [] },
    { label: "原始片段三", kind: "video", source: { kind: "run_input", runId: "source-run", operationId: "assemble", inputIndex: 2, blobId: "raw-three" }, provenance: [] },
    { label: "留存视频", kind: "video", source: { artifactId: "retained-video", revisionId: "used-v1" }, provenance: [] },
    { label: "原始文稿", kind: "script", source: { artifactId: "retained-script", revisionId: "text-v1" }, provenance: [] },
  ] });
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshotFixture(conversation) },
    onRequest: (url, call) => {
      if (url.endsWith("/library/videos")) return { status: 200, body: { items: [entry], nextCursor: null } };
      if (url.endsWith("/artifacts/retained-video/revisions/used-v1")) return { status: 200, body: { ...REVISION_FIXTURE, artifactId: "retained-video", revisionId: "used-v1",
        content: { format: "media", blobId: "used-video-v1", mimeType: "video/mp4", durationMs: 3000 } } };
      if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "discuss-raw", messageId: "sent-raw", state: "completed", replayed: false, runId: null } };
      return null;
    } });
  let page = renderAt("/agent/conv-raw?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /山路定稿/ }));
  expect(screen.getAllByRole("checkbox")).toHaveLength(5);
  for (const [label, blob] of [["原始片段一", "raw-one"], ["原始片段二", "raw-two"], ["原始片段三", "raw-three"], ["留存视频", "used-video-v1"]]) {
    const row = within(screen.getByRole("checkbox", { name: new RegExp(label!) }).closest("li")!);
    await userEvent.click(row.getByText("预览与下载"));
    await waitFor(() => expect(row.getByLabelText("视频预览")).toHaveAttribute("src", `/api/agent/v1/blobs/${blob}/content`));
    expect(row.getByRole("link", { name: "下载文件" })).toHaveAttribute("href", `/api/agent/v1/blobs/${blob}/content?download=1`);
  }
  await userEvent.click(screen.getByRole("checkbox", { name: /原始片段二/ }));
  expect(screen.getByRole("checkbox", { name: /原始片段一/ })).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: /原始片段三/ })).not.toBeChecked();
  await userEvent.click(screen.getByRole("checkbox", { name: /留存视频/ }));
  await userEvent.click(screen.getByRole("button", { name: "带入当前对话（2）" }));
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "先看看素材，暂不制作");
  expect(calls.filter(call => call.method === "POST")).toEqual([]);
  page.unmount();
  page = renderAt("/agent/conv-raw");
  expect(await screen.findByText("作品库 · 原始片段二（视频）")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先看看素材，暂不制作");
  await userEvent.click(screen.getByRole("button", { name: "从作品库选择" }));
  await userEvent.click(await screen.findByRole("button", { name: /山路定稿/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /原始片段二/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /原始片段三/ }));
  await userEvent.click(screen.getByRole("button", { name: "加入输入框（2）" }));
  expect(screen.getAllByText("作品库 · 原始片段二（视频）")).toHaveLength(1);
  expect(screen.getByText("作品库 · 原始片段三（视频）")).toBeInTheDocument();
  expect(calls.filter(call => call.method === "POST")).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  await waitFor(() => expect(calls.filter(call => call.method === "POST")).toHaveLength(1));
  const sent = calls.find(call => call.method === "POST")!.body as MessageInput;
  expect(sent.librarySelections).toEqual([
    { sourceVideo: { artifactId: "art-lib-video", revisionId: "rev-lib-video" }, source: { kind: "run_input", runId: "source-run", operationId: "assemble", inputIndex: 1, blobId: "raw-two" } },
    { sourceVideo: { artifactId: "art-lib-video", revisionId: "rev-lib-video" }, source: { kind: "artifact_revision", artifactId: "retained-video", revisionId: "used-v1" } },
    { sourceVideo: { artifactId: "art-lib-video", revisionId: "rev-lib-video" }, source: { kind: "run_input", runId: "source-run", operationId: "assemble", inputIndex: 2, blobId: "raw-three" } },
  ]);
  expect(sent).toMatchObject({ text: "先看看素材，暂不制作", target: null, proposalRef: null });
  expect(sent.reviewConfirmation).toBeUndefined();
  expect(calls.some(call => call.url.endsWith("/artifacts/retained-video"))).toBe(false);
});

it("§11.7 来源9 库详情带入当前对话：并入该会话草稿回到输入框，来源对话保持独立入口", async () => {
  const conversation = conversationFixture("conv-lib9", "正在改编");
  const source = conversationFixture("conv-lib-src", "原片会话");
  const entry = libraryVideoFixture();
  installWorkbenchRoutes({ conversations: [conversation, source], snapshots: { "conv-lib9": snapshotFixture(conversation), "conv-lib-src": snapshotFixture(source) },
    onRequest: url => (url.endsWith("/library/videos") ? { status: 200, body: { items: [entry], nextCursor: null } } : null) });
  renderAt("/agent/conv-lib9?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /山路定稿/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /山路/ }));
  // 回到来源对话是详情页上的独立入口，带入后回输入框，不再依赖该按钮存在。
  expect(screen.getByRole("button", { name: "回到来源对话" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "带入当前对话（1）" }));
  expect(await screen.findByRole("textbox", { name: "消息输入" })).toBeVisible();
  expect(await screen.findByText(/作品库 · 山路（Prompt）/)).toBeInTheDocument();
  expect(loadDraft("conv-lib9")?.librarySelections).toHaveLength(1);
});

it("§11.7 来源9 无当前会话时“带入新对话”：并入新对话草稿，首条消息携带选材", async () => {
  const entry = libraryVideoFixture();
  const created = conversationFixture("conv-lib-new", "新的会话");
  const calls = installWorkbenchRoutes({ conversations: [], snapshots: { "conv-lib-new": snapshotFixture(created) }, onCreate: () => ({ status: 201, body: created }), onRequest: (url, call) => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: [entry], nextCursor: null } };
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "req-new" } };
    return null;
  } });
  renderAt("/agent?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /山路定稿/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /main\.cjs/ }));
  await userEvent.click(screen.getByRole("button", { name: "带入新对话（1）" }));
  expect(await screen.findByText(/作品库 · main\.cjs/)).toBeInTheDocument();
  expect(loadDraft("new")?.librarySelections).toHaveLength(1);
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "用这个工程文件做参考");
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  const sent = await waitFor(() => {
    const call = calls.find(item => item.method === "POST" && item.url.endsWith("/messages"));
    expect(call).toBeTruthy();
    return call!;
  });
  const command = sent.body as Record<string, unknown>;
  expect(command.librarySelections).toEqual([{ sourceVideo: entry.video, source: { kind: "project_file", project: { artifactId: "art-lib-proj", revisionId: "rev-lib-proj" }, relativePath: "main.cjs" } }]);
});

it("§11.7 来源5 文件卡：文本类读回原文渲染，二进制只给事实与下载", async () => {
  installFetch(async url => ({ status: 200, body: url.includes("blob-txt") ? "console.log('hi')" : "" }));
  const textual = render(<FilePreview content={{ format: "file", blobId: "blob-txt", mimeType: "text/javascript", path: "assets/main.js" }} />);
  expect(await within(textual.container).findByText(/console\.log/)).toBeInTheDocument();
  const sourceDownload = within(textual.container).getByRole("link", { name: "下载文件" });
  expect(sourceDownload).toHaveAttribute("href", "/api/agent/v1/blobs/blob-txt/content?download=1");
  expect(sourceDownload).toHaveAttribute("download", "main.js");
  const binary = render(<FilePreview content={{ format: "file", blobId: "blob-bin", mimeType: "application/octet-stream", path: "assets/model.bin" }} />);
  expect(await within(binary.container).findByText("assets/model.bin")).toBeInTheDocument();
  expect(within(binary.container).getByText(/二进制文件不在页面内解释/)).toBeInTheDocument();
  expect(within(binary.container).getByRole("link", { name: "下载文件" })).toHaveAttribute("href", "/api/agent/v1/blobs/blob-bin/content?download=1");
});

it("ISS-06 旧工程仅在展开后取源码，按 UTF-8 字节截断即中止完整响应，标签保持原文", async () => {
  const limit = 256 * 1024;
  const prefix = "<script>example()</script>";
  const source = prefix + "a".repeat(limit - prefix.length - 1) + "汉" + "不得显示";
  const cancelled = vi.fn();
  const fetchFile = vi.fn(async (_url: string, options: RequestInit) => {
    expect(new Headers(options.headers).get("range")).toBe(`bytes=0-${limit}`);
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(source)); }, cancel: cancelled }));
  });
  vi.stubGlobal("fetch", fetchFile);
  const project = render(<ProjectPreview content={{ format: "project", files: [{ relativePath: "src/main.cjs", blobId: "blob-old-source", digest: "a".repeat(64), purpose: "source" }],
    entrypoint: { argv: ["node", "src/main.cjs"] }, runtimeImage: "frame", sourceRevisions: [], timelineFiles: [], dependencyLocks: [] }} />);
  expect(fetchFile).not.toHaveBeenCalled();
  await userEvent.click(within(project.container).getByText("src/main.cjs"));
  await within(project.container).findByText(/仅显示前 256 KiB/);
  expect(fetchFile).toHaveBeenCalledTimes(1);
  expect(fetchFile.mock.calls[0]![0]).toBe("/api/agent/v1/blobs/blob-old-source/content");
  expect(cancelled).toHaveBeenCalledOnce();
  expect(project.container.querySelector("pre")!.textContent).toBe(source.slice(0, limit - 1));
  expect(project.container.querySelector("script")).toBeNull();
  const download = within(project.container).getByRole("link", { name: "下载文件" });
  expect(download).toHaveAttribute("download", "main.cjs");
  expect(download).toHaveAttribute("href", "/api/agent/v1/blobs/blob-old-source/content?download=1");
  await userEvent.click(within(project.container).getByText("src/main.cjs"));
  await waitFor(() => expect(project.container.querySelector("pre")).toBeNull());
  expect(fetchFile.mock.calls[0]![1].signal?.aborted).toBe(true);
});

it("ISS-06 工程关闭时撤销在途源码请求，另一个路径读回自己的原文", async () => {
  let started: AbortSignal | null = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
    if (url.endsWith("/blob-next/content")) return new Response("第二个文件", { status: 206 });
    const signal = options.signal!;
    started = signal;
    return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }));
  const project = render(<ProjectPreview content={{ format: "project", files: [
    { relativePath: "first.py", blobId: "blob-wait", digest: "a".repeat(64), purpose: "source", mimeType: "text/x-python" },
    { relativePath: "next.py", blobId: "blob-next", digest: "b".repeat(64), purpose: "source", mimeType: "text/x-python" },
  ], entrypoint: { argv: ["python3", "first.py"] }, runtimeImage: "frame", sourceRevisions: [], timelineFiles: [], dependencyLocks: [] }} />);
  const first = within(project.container).getByText("first.py");
  await userEvent.click(first);
  await within(project.container).findByText("正在读取…");
  await userEvent.click(first);
  await waitFor(() => expect(started?.aborted).toBe(true));
  await userEvent.click(within(project.container).getByText("next.py"));
  expect(await within(project.container).findByText("第二个文件")).toBeVisible();
});

it("Frame 三个设置入口独立，往返保留预览、目标和草稿，不打开旧资源页", async () => {
  const conversation = conversationFixture("frame-nav", "随时接着聊");
  installWorkbenchRoutes({ conversations: [conversation], snapshots: { "frame-nav": snapshotFixture(conversation, { artifacts: [artifactFixture("art-1", "我的 Prompt", "rev-1", 1)] }) } });
  renderAt("/agent/frame-nav");
  await userEvent.click(await screen.findByRole("button", { name: "我的 Prompt" }));
  await userEvent.click(await screen.findByRole("button", { name: "提意见" }));
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "结尾再安静一点");
  await userEvent.click(screen.getByRole("button", { name: "打开模型配置" }));
  const modelTabs = within(screen.getByRole("tablist", { name: "模型用途" }));
  expect(screen.getAllByRole("tab")).toEqual(
    ["文本大模型", "图片模型", "视频模型", "音乐模型", "配音模型"].map(name => modelTabs.getByRole("tab", { name })),
  );
  await userEvent.click(screen.getByRole("button", { name: "打开免费服务" }));
  expect(screen.getByRole("tab", { name: "视频选题" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "打开个人设置" }));
  expect(screen.getByLabelText("显示名称")).toHaveValue("本地用户");
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: "随时接着聊" }));
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("结尾再安静一点");
  expect(screen.getByText(/针对：我的 Prompt/)).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "我的 Prompt" })).toBeInTheDocument();
  expect(document.querySelector('a[href="/resources"]')).toBeNull();
});

it("S1-13/14 多调用草稿和压缩结束可单独到达；clear、断线、终态后不能复活，不抢旧阅读", async () => {
  // 本用例验证流式草稿与阅读保持，按宽屏布局断言；DECISION-05 起视口基线即 1440×900。
  const conv = conversationFixture("streaming", "边看边聊");
  const snap = snapshotFixture(conv, { artifacts: [artifactFixture("art-1", "正在看的旧稿", "rev-1", 1)], messages: [messageFixture({ id: "msg-live", role: "assistant", text: "", state: "running", requestId: "req-live" })] });
  snap.activeRequestId = "req-live";
  installWorkbenchRoutes({ conversations: [conv], snapshots: { streaming: snap }, onRequest: (url) => url.endsWith("/messages/msg-live") ? { status: 200, body: snap.messages.items[0] } : null });
  renderAt("/agent/streaming");
  await screen.findByRole("heading", { name: "正在看的旧稿" });
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "继续聊别的");
  const source = FakeEventSource.instances.at(-1)!;
  const draft = (draftId: string, sequence: number, text: string): ArtifactDraft => ({ requestId: "req-live", messageId: "msg-live", draftId, sequence, state: "streaming", items: [{ itemIndex: 0, title: "待交付", kind: "prompt", text }] });
  source.emit("artifact.draft", draft("one", 1, "第一份草稿"));
  source.emit("artifact.draft", draft("two", 50, "第二份草稿"));
  expect(screen.getAllByTestId("artifact-draft")).toHaveLength(2);
  source.emit("artifact.draft", { ...draft("one", 2, ""), state: "cleared", items: [] });
  source.emit("artifact.draft", draft("one", 99, "迟到的旧稿"));
  source.emit("artifact.draft", draft("two", 49, "倒序帧"));
  expect(screen.queryByText("迟到的旧稿")).toBeNull(); expect(screen.queryByText("倒序帧")).toBeNull();
  expect(screen.getByText("第二份草稿")).toBeInTheDocument();
  expect(within(screen.getByTestId("artifact-draft")).queryByRole("button", { name: "提意见" })).toBeNull();
  source.emit("context.status", { requestId: "req-live", sequence: 4, phase: "compacted", reason: "threshold", willRetry: false });
  expect(screen.getByTestId("context-status")).toHaveTextContent("上下文已整理");
  expect(screen.getByRole("button", { name: "停止本轮" })).toBeInTheDocument();
  act(() => source.onerror?.());
  source.emit("artifact.draft", draft("three", 51, "断线后的迟到稿"));
  expect(screen.queryByTestId("artifact-draft")).toBeNull();
  expect(screen.queryByTestId("context-status")).toBeNull();
  expect(screen.getByRole("heading", { name: "正在看的旧稿" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("继续聊别的");
  await waitFor(() => expect(FakeEventSource.instances.length).toBe(2), { timeout: 2000 });
  snap.activeRequestId = null; snap.messages.items[0] = { ...snap.messages.items[0]!, state: "completed", revision: 2, text: "完成，等你看。" };
  const current = FakeEventSource.instances.at(-1)!;
  current.emit("business", { eventId: "done", kind: "message.changed", entityId: "msg-live", entityVersion: 2, notification: "quiet" });
  await screen.findByText("完成，等你看。");
  current.emit("artifact.draft", draft("four", 60, "终态后的迟到稿"));
  current.emit("text.delta", { requestId: "req-live", messageId: "msg-live", sequence: 1, text: "过期答复" });
  expect(screen.queryByTestId("artifact-draft")).toBeNull(); expect(screen.queryByText("过期答复")).toBeNull();
});

it("S1-12 草稿随底部阅读位置滚动，用户翻看旧消息后不再跟随", async () => {
  const conv = conversationFixture("follow", "草稿跟随");
  const snap = snapshotFixture(conv, { messages: [messageFixture({ id: "msg-live", requestId: "req-live", role: "user", text: "继续写", state: "running" })] });
  snap.activeRequestId = "req-live";
  installWorkbenchRoutes({ conversations: [conv], snapshots: { follow: snap } });
  renderAt("/agent/follow");
  await screen.findByRole("heading", { name: "草稿跟随" });
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const chat = document.querySelector(".agent-messages")! as HTMLDivElement;
  let height = 1000;
  Object.defineProperty(chat, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(chat, "clientHeight", { configurable: true, value: 300 });
  chat.scrollTop = 700; fireEvent.scroll(chat);
  height = 1300;
  const draft: ArtifactDraft = { requestId: "req-live", messageId: "msg-live", draftId: "draft-1", sequence: 1, state: "streaming", items: [{ itemIndex: 0, kind: "analysis", title: "分析", text: "生成中的正文" }] };
  FakeEventSource.instances[0]!.emit("artifact.draft", draft);
  await waitFor(() => expect(chat.scrollTop).toBeGreaterThanOrEqual(1000));
  chat.scrollTop = 50; fireEvent.scroll(chat);
  height = 1600;
  FakeEventSource.instances[0]!.emit("artifact.draft", { ...draft, sequence: 2, items: [{ ...draft.items[0]!, text: "继续生成正文" }] });
  expect(screen.getByText("继续生成正文")).toBeInTheDocument();
  expect(chat.scrollTop).toBe(50);
});

it("S1-08/09 旧页补齐精确修订及系统通知引用；单项404可重试且不抹掉其他卡片", async () => {
  const conv = conversationFixture("history", "历史引用");
  const f = productionFixture(conv);
  const snap = snapshotFixture(conv, { artifacts: [artifactFixture("art-1", "当前阅读", "rev-1", 1)] });
  snap.messages.nextCursor = "old-page";
  snap.runs.items = [{ ...f.run, id: "newer-run", title: "较新制作", createdAt: "2026-02-01T00:00:00Z" }];
  const oldHead = artifactFixture("old-art", "早前作品", "old-v3", 3);
  const oldRevision = { ...REVISION_FIXTURE, artifactId: "old-art", revisionId: "old-v1", content: { format: "markdown" as const, text: "这是早前第一版正文" } };
  const notice = messageFixture({ id: "old-notice", role: "system_notice", text: "早前已受理", references: { artifacts: [{ artifactId: "old-art", revisionId: "old-v1" }, { artifactId: "old-art", revisionId: "old-v1" }], proposalIds: [f.proposal.id, "missing-proposal"], runIds: [f.run.id], materialBatchIds: [] } });
  let missing = true;
  const calls = installWorkbenchRoutes({ conversations: [conv], snapshots: { history: snap }, onRequest: url => {
    if (url.includes("/messages?")) return { status: 200, body: { items: [notice], nextCursor: null, watermark: "page-watermark-is-not-sse" } };
    if (url.endsWith("/artifacts/old-art")) return { status: 200, body: oldHead };
    if (url.endsWith("/revisions/old-v1")) return { status: 200, body: oldRevision };
    if (url.endsWith(`/proposals/${f.proposal.id}`)) return { status: 200, body: { ...f.proposal, state: "accepted", acceptedRunId: f.run.id } };
    if (url.endsWith(`/runs/${f.run.id}`)) return { status: 200, body: f.run };
    if (url.endsWith("/proposals/missing-proposal")) return missing ? { status: 404, body: { code: "NOT_FOUND", message: "不可读取" } } : { status: 200, body: { ...f.proposal, id: "missing-proposal", spec: { ...f.proposal.spec, title: "重试可见的提案" } } };
    return null;
  } });
  renderAt("/agent/history");
  await userEvent.click(await screen.findByRole("button", { name: "加载更早的消息" }));
  await screen.findByText("制作提案 · 暂不可读");
  expect(screen.getByText("早前已受理")).toBeInTheDocument();
  const row = document.querySelector('[data-message-id="old-notice"]')! as HTMLElement;
  expect(within(row).getAllByRole("button", { name: "脚本 · v1，现名：早前作品" })[0]).toHaveTextContent("v1");
  await userEvent.click(within(row).getAllByRole("button", { name: "脚本 · v1，现名：早前作品" })[0]!);
  await screen.findByText("这是早前第一版正文");
  expect(screen.getByText("查看最新 v3")).toBeInTheDocument();
  expect(calls.filter(call => call.url.endsWith("/artifacts/old-art"))).toHaveLength(1);
  expect(calls.filter(call => call.url.endsWith("/revisions/old-v1"))).toHaveLength(1);
  expect(FakeEventSource.instances[0]!.url).toContain("cursor-history");
  expect(FakeEventSource.instances).toHaveLength(1);
  await userEvent.click(within(row).getByRole("button", { name: /模拟短片\s*制作记录/ }));
  expect(await screen.findByText("回看原提案：模拟短片")).toBeInTheDocument();
  expect(document.querySelectorAll(".agent-paper .agent-run")).toHaveLength(1);
  expect(document.querySelector(".agent-paper .agent-run")).toHaveTextContent("模拟短片");
  missing = false;
  await userEvent.click(within(row).getByRole("button", { name: "重试读取" }));
  await screen.findAllByText("重试可见的提案");
  expect(screen.queryByText("制作提案 · 暂不可读")).toBeNull();
});

it("S1-09 A→B→A 后旧分页响应被丢弃；同一页并发只请求一次", async () => {
  const a = conversationFixture("a", "对话 A"), b = conversationFixture("b", "对话 B");
  const snap = snapshotFixture(a, { artifacts: [artifactFixture("art-1", "保留的阅读", "rev-1", 1)] }); snap.messages.nextCursor = "page-2";
  let finish!: (value: RouteResult) => void;
  const pending = new Promise<RouteResult>(resolve => { finish = resolve; });
  const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { a: snap, b: snapshotFixture(b) }, onRequest: url => url.includes("/messages?") ? pending : null });
  renderAt("/agent/a");
  const load = await screen.findByRole("button", { name: "加载更早的消息" });
  await userEvent.dblClick(load);
  expect(calls.filter(c => c.url.includes("/messages?"))).toHaveLength(1);
  const nav = within(screen.getByRole("navigation", { name: "会话列表" }));
  await userEvent.click(nav.getByRole("button", { name: "对话 B" }));
  await userEvent.click(nav.getByRole("button", { name: "对话 A" }));
  await screen.findByRole("heading", { name: "保留的阅读" });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "保留的输入");
  await act(async () => finish({ status: 200, body: { items: [messageFixture({ id: "late", role: "assistant", text: "上一代的旧响应" })], nextCursor: null, watermark: "late-watermark" } }));
  expect(screen.queryByText("上一代的旧响应")).toBeNull();
  expect(screen.getByRole("button", { name: "加载更早的消息" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "保留的阅读" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留的输入");
});

it("S1-08 旧提案可打开首页之外的受理记录，不依赖对应通知也在消息页里", async () => {
  const conv = conversationFixture("old-proposal", "旧提案");
  const f = productionFixture(conv);
  f.proposal = { ...f.proposal, state: "accepted", revision: 2, acceptedRunId: f.run.id };
  f.snapshot.proposals.items = [f.proposal];
  const calls = installWorkbenchRoutes({ conversations: [conv], snapshots: { "old-proposal": f.snapshot }, onRequest: url => {
    if (url.endsWith(`/runs/${f.run.id}`)) return { status: 200, body: { ...f.run, state: "failed", issue: { code: "PROVIDER_FAILED", message: "这一条制作未完成" } } };
    return null;
  } });
  renderAt("/agent/old-proposal");
  await userEvent.click((await screen.findAllByRole("button", { name: "查看制作记录" }))[0]!);
  expect(await screen.findByRole("heading", { name: "制作记录" })).toBeInTheDocument();
  expect(screen.getByText("这一条制作未完成")).toBeInTheDocument();
  expect(calls.filter(call => call.url.endsWith(`/runs/${f.run.id}`))).toHaveLength(1);
});

it("S1-08/09 重连核对首页之外已加载对象的新状态，同时保留正在读的旧版", async () => {
  const conv = conversationFixture("resync-history", "重连历史");
  const f = productionFixture(conv);
  const snap = snapshotFixture(conv);
  snap.messages.nextCursor = "older";
  let changed = false;
  const oldMessage = messageFixture({ id: "old-delivery", role: "assistant", text: "早前交付", references: { artifacts: [{ artifactId: "art-1", revisionId: "rev-1" }], proposalIds: [f.proposal.id], runIds: [], materialBatchIds: [] } });
  installWorkbenchRoutes({ conversations: [conv], snapshots: { "resync-history": snap }, onRequest: url => {
    if (url.includes("/messages?")) return { status: 200, body: { items: [oldMessage], nextCursor: null, watermark: "old-page" } };
    if (url.endsWith("/artifacts/art-1")) return { status: 200, body: artifactFixture("art-1", "早前作品", changed ? "rev-2" : "rev-1", changed ? 2 : 1) };
    if (url.endsWith(`/proposals/${f.proposal.id}`)) return { status: 200, body: changed ? { ...f.proposal, state: "stale", revision: 2 } : f.proposal };
    return null;
  } });
  renderAt("/agent/resync-history");
  await userEvent.click(await screen.findByRole("button", { name: "加载更早的消息" }));
  const row = document.querySelector('[data-message-id="old-delivery"]')! as HTMLElement;
  await userEvent.click(await within(row).findByRole("button", { name: "脚本 · v1，现名：早前作品" }));
  await screen.findByText("这是交付内容。");
  await screen.findAllByText("待确认");
  changed = true;
  act(() => FakeEventSource.instances.find(source => !source.closed)!.onerror?.());
  await userEvent.click(await screen.findByRole("button", { name: "重新连接" }));
  expect(await screen.findByText("查看最新 v2")).toBeInTheDocument();
  expect(screen.getByText("这是交付内容。")).toBeInTheDocument();
  expect(within(row).getByText("需重新准备")).toBeInTheDocument();
});

it("S1-09 制作记录读取晚到时，不抢回用户新选择的作品", async () => {
  const conv = conversationFixture("run-intent", "阅读选择");
  const f = productionFixture(conv);
  f.snapshot.proposals.items = [{ ...f.proposal, state: "accepted", acceptedRunId: f.run.id }];
  let finish!: (value: RouteResult) => void;
  const pending = new Promise<RouteResult>(resolve => { finish = resolve; });
  installWorkbenchRoutes({ conversations: [conv], snapshots: { "run-intent": f.snapshot }, onRequest: url => url.endsWith(`/runs/${f.run.id}`) ? pending : null });
  renderAt("/agent/run-intent");
  await userEvent.click((await screen.findAllByRole("button", { name: "查看制作记录" }))[0]!);
  await userEvent.click(screen.getByRole("button", { name: "原 Prompt" }));
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "先讨论这一份");
  await act(async () => finish({ status: 200, body: f.run }));
  expect(screen.getByRole("heading", { name: "原 Prompt" })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "制作记录" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先讨论这一份");
});

it("提案展示本次冻结的聊天原文，不要求先打开 Prompt 作品", async () => {
  const f = productionFixture(conversationFixture("chat-text", "从聊天制作"));
  const text = "山谷的清晨。\n缓慢推进，不添加旁白。";
  f.spec.inputRevisions = [];
  f.proposal.spec.operations[0]!.inputs = [{ kind: "text", text }];
  render(<ProposalCard proposal={f.proposal} onAccept={() => {}} />);
  await userEvent.click(screen.getByText("查看制作范围 · 1 项操作"));
  expect(screen.getByText("山谷的清晨。 缓慢推进，不添加旁白。").textContent).toBe(text);
  expect(screen.getByText("本次使用的文字")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /原 Prompt/ })).toBeNull();
});

it("R2 费用摘要来自冻结报价，推导按需展开且声音与模拟事实默认可见", async () => {
  const f = productionFixture(conversationFixture("cost-summary", "费用摘要"));
  const proposal = structuredClone(f.proposal);
  proposal.spec.operations[0]!.model!.providerId = "fixture-text";
  const binding = proposal.spec.operations[0]!.model!;
  proposal.priceDisclosure = "供应商单价与 token 推导，USD→CNY 采价说明；模拟媒体，仅验证流程，不发生真实扣费。";
  proposal.spec.operations.push(
    { kind: "image", operationId: "cover", outputSlot: "image", inputs: [{ kind: "text", text: "清晨" }], model: binding,
      parameters: { aspectRatio: "16:9", resolution: "1536x864" }, quotePerAttempt: { currency: "CNY", amountMinor: 125 }, priceKind: "estimate", maxCreateAttempts: 2 },
    { kind: "speech", operationId: "voice", outputSlot: "audio", inputs: [{ kind: "text", text: "山谷的清晨。" }], model: binding,
      parameters: { voiceId: "marin", format: "mp3" }, quotePerAttempt: { currency: "CNY", amountMinor: 35 }, priceKind: "estimate", maxCreateAttempts: 1 },
    { kind: "render", operationId: "join", outputSlot: "final", inputs: [{ kind: "operation_output", producerOperationId: "op-1", outputSlot: "video" }, { kind: "operation_output", producerOperationId: "voice", outputSlot: "audio" }], model: null,
      parameters: { assembly: "narrated_concat", width: 1280, height: 720, fps: 24, format: "mp4", videoInputSlots: [0], narrationInputSlot: 1, durationPolicy: "preserve_all" }, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded", maxCreateAttempts: 1 },
  );
  proposal.spec.finalOutput = { operationId: "join", outputSlot: "final" };
  proposal.spec.maxSpend.amountMinor = 2000;
  const before = JSON.stringify(proposal);
  const ui = render(<ProposalCard proposal={proposal} onAccept={vi.fn()} />);
  expect(screen.getByText(/估算 ¥14.85/)).toHaveTextContent("本次授权 ¥20.00");
  expect(screen.getByText(/估算不代表实际账单/)).toBeVisible();
  expect(screen.getByText(/声音：/)).toHaveTextContent("旁白替换原声");
  expect(screen.getByText("模拟媒体，仅验证流程，不发生真实扣费。", { exact: true })).toBeVisible();
  const explanation = screen.getByText("费用说明").closest("details")!;
  expect(explanation).not.toHaveAttribute("open");
  expect(within(explanation).getByText(proposal.priceDisclosure)).not.toBeVisible();
  await userEvent.click(screen.getByText("费用说明"));
  expect(within(explanation).getByText(proposal.priceDisclosure)).toBeVisible();
  expect(JSON.stringify(proposal)).toBe(before);
  const preserve = structuredClone(proposal);
  preserve.spec.operations[preserve.spec.operations.length - 1]!.parameters = { assembly: "ordered_concat", format: "mp4", width: 640, height: 360, fps: 24, audioMode: "preserve" };
  ui.rerender(<ProposalCard proposal={preserve} onAccept={vi.fn()} />);
  expect(screen.getByText(/声音：/)).toHaveTextContent("保留镜头原声");
});

it("B6 交付位置来自传入的作品投影，卡内不重复推导也不吞掉目标", () => {
  const f = productionFixture(conversationFixture("target-line", "交付位置"));
  const digest = "a".repeat(64);
  const spec: ProductionSpec = {
    workId: "work-b", title: "城市成片", type: "paid_production", purpose: "production", scope: "成片",
    requestSource: { requestId: "req-1", messageId: "msg-1" },
    inputSources: [{ kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-1", digest }],
    reviewInputs: [{ groupId: "grp-1", itemId: "item-1", source: { kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-1", digest }, confirmationId: "confirm-1" }],
    operations: [f.spec.operations[0]!],
    finalOutput: { operationId: "op-1", outputSlot: "video" }, maxSpend: { currency: "CNY", amountMinor: 1200 },
    outputTarget: { group: { mode: "existing", groupId: "grp-1" }, item: { mode: "create", key: "final", label: "成片", role: "clip", required: true } },
  };
  const works: Work[] = [{ id: "work-b", title: "城市动画", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    reviewGroups: [{ id: "grp-1", title: "脚本与内容", revision: 1, nextIntent: null, items: [] }] }];
  render(<ProposalCard proposal={{ ...f.proposal, spec }} works={works} onAccept={vi.fn()} />);
  expect(screen.getByText(/交付到：/)).toHaveTextContent("脚本与内容 · 成片");
});

it("S1-09 查看制作记录期间，原作品的旧修订仍可完成读取", async () => {
  const conv = conversationFixture("reading-run", "保留原阅读");
  const f = productionFixture(conv);
  const acceptedSpec: LegacyProductionSpec = { ...f.spec, inputRevisions: [{ artifactId: "art-1", revisionId: "rev-2" }], operations: [{ ...f.spec.operations[0]!,
    inputs: [{ kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-2", digest: "a".repeat(64) }],
  }] };
  f.proposal = { ...f.proposal, state: "accepted", acceptedRunId: f.run.id, spec: acceptedSpec };
  f.snapshot.proposals.items = [f.proposal];
  f.snapshot.artifacts.items = [artifactFixture("art-1", "原 Prompt", "rev-2", 2)];
  f.run.inputRevisions = acceptedSpec.inputRevisions;
  localStorage.setItem(`vf:agent-reading:${conv.id}`, JSON.stringify({ artifactId: "art-1", revisionId: "rev-1" }));
  let finish!: (value: RouteResult) => void;
  const pending = new Promise<RouteResult>(resolve => { finish = resolve; });
  const calls = installWorkbenchRoutes({ conversations: [conv], snapshots: { "reading-run": f.snapshot }, onRequest: url => {
    if (url.endsWith("/revisions/rev-1")) return pending;
    if (url.endsWith("/revisions/rev-2")) return { status: 200, body: { ...REVISION_FIXTURE, revisionId: "rev-2", revisionNumber: 2 } };
    if (url.endsWith(`/runs/${f.run.id}`)) return { status: 200, body: f.run };
    return null;
  } });
  renderAt("/agent/reading-run");
  await waitFor(() => expect(calls.some(call => call.url.endsWith("/revisions/rev-1"))).toBe(true));
  await userEvent.click((await screen.findAllByRole("button", { name: "查看制作记录" }))[0]!);
  await screen.findByRole("heading", { name: "制作记录" });
  await act(async () => finish({ status: 200, body: REVISION_FIXTURE }));
  await userEvent.click(screen.getByRole("button", { name: "回到作品" }));
  expect(await screen.findByText("这是交付内容。")).toBeInTheDocument();
  expect(screen.getByText("查看最新 v2")).toBeInTheDocument();
});

it("S1-10/11 制作范围展示真实顺序、全部操作和旧版本；受理及结束仍可回看", async () => {
  const f = productionFixture(conversationFixture("scope", "范围"));
  const proposal = structuredClone(f.proposal);
  const video = proposal.spec.operations[0]!;
  proposal.spec.operations = [
    { ...video, operationId: "A" }, { ...video, operationId: "B" },
    { kind: "render", operationId: "join", outputSlot: "final", inputs: [{ kind: "operation_output", producerOperationId: "A", outputSlot: "video" }, { kind: "operation_output", producerOperationId: "B", outputSlot: "video" }, { kind: "operation_output", producerOperationId: "A", outputSlot: "video" }], model: null,
      parameters: { width: 640, height: 360, fps: 24, format: "mp4", assembly: "ordered_concat" }, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded", maxCreateAttempts: 1 },
  ];
  proposal.spec.finalOutput = { operationId: "join", outputSlot: "final" };
  const props = { artifacts: [artifactFixture("art-1", "确认时的稿", "rev-new", 3)], revisions: { "art-1:rev-1": REVISION_FIXTURE }, onOpen: vi.fn(), onAccept: vi.fn() };
  const ui = render(<ProposalCard proposal={proposal} {...props} />);
  expect(screen.getByText(/拼接顺序/)).toHaveTextContent("本次视频 1产出 → 本次视频 2产出 → 本次视频 1产出");
  expect(screen.getByText(/最终产出/)).toHaveTextContent("视频成片");
  await userEvent.click(screen.getByText("查看制作范围 · 3 项操作"));
  // 输入只在各自操作下列出（A、B 各一次）；不再重复整份 inputRevisions 清单，也不展示原始 JSON。
  expect(screen.getAllByText("确认时的稿 · v1")).toHaveLength(2);
  expect(screen.queryByText("技术详情")).toBeNull();
  expect(screen.getByText("640×360 · 24 fps · MP4 · 顺序拼接 · 全片静音")).toBeInTheDocument();
  const reversed = structuredClone(proposal); reversed.spec.operations[2]!.inputs = [proposal.spec.operations[2]!.inputs[1]!, proposal.spec.operations[2]!.inputs[0]!];
  ui.rerender(<ProposalCard proposal={{ ...reversed, state: "accepted", acceptedRunId: f.run.id }} {...props} />);
  expect(screen.getByText(/拼接顺序/)).toHaveTextContent("本次视频 2产出 → 本次视频 1产出");
  expect(screen.getByRole("button", { name: "已受理" })).toBeDisabled();
  expect(screen.queryByText("已开始")).toBeNull();
  ui.rerender(<RunCard run={{ ...f.run, state: "failed", operations: f.run.operations.map(op => ({ ...op, state: "failed" })), finance: { state: "pending_reconciliation", currency: "CNY", reservedMinor: 0, pendingUnknownMinor: 900, settledMinor: 300, priceKind: "bounded" } }} onCancel={vi.fn()} simulated proposals={[proposal]} {...props} />);
  await userEvent.click(screen.getByText("回看原提案：模拟短片"));
  expect(screen.getByText(/拼接顺序/)).toHaveTextContent("本次视频 1产出 → 本次视频 2产出 → 本次视频 1产出");
  expect(screen.getByText(/供应商账单待核对/)).toHaveTextContent("已核对 ¥3.00，待核对部分估算 ¥9.00");
  expect(screen.queryByText(/100%/)).toBeNull();
  expect(screen.getByText(/已完成 0/)).toBeInTheDocument();
  ui.rerender(<RunCard run={{ ...f.run, state: "succeeded", operations: f.run.operations.map(op => ({ ...op, state: "succeeded" })) }} onCancel={vi.fn()} simulated proposals={[proposal]} {...props} />);
  expect(screen.getByText(/100%/)).toBeInTheDocument();
  ui.rerender(<RunCard run={{ ...f.run, state: "running", operations: f.run.operations.map(op => ({ ...op, state: "succeeded" })), finance: { state: "pending_reconciliation", currency: "CNY", reservedMinor: 0, pendingUnknownMinor: 900, settledMinor: 0, priceKind: "bounded" } }} onCancel={vi.fn()} simulated proposals={[proposal]} {...props} />);
  expect(screen.queryByText(/100%/)).toBeNull();
  expect(screen.getByText(/供应商账单待核对/)).not.toHaveTextContent("已入账 ¥0.00");
});

it("F4 采用图片展示实际来源与加载像素，不把 NASA 标为 Pexels", () => {
  render(<MediaPreview simulated={false} content={{ format: "media", mimeType: "image/jpeg", blobId: "blob-nasa", durationMs: null, sources: [{
    provider: "nasa", assetId: "blue-marble", creatorName: "NASA / GSFC", creatorUrl: null, acquiredAt: "2026-11-05T00:00:00.000Z",
    sourceUrl: "https://images.nasa.gov/details/blue-marble", licenseUrl: "https://www.nasa.gov/nasa-brand-center/images-and-media/",
  }] }} />);
  expect(screen.getByLabelText("素材来源")).toHaveTextContent("NASA · NASA / GSFC");
  expect(screen.getByLabelText("素材来源")).not.toHaveTextContent("Pexels");
  const image = screen.getByAltText("图片产出");
  Object.defineProperties(image, { naturalWidth: { value: 8000 }, naturalHeight: { value: 8000 } });
  fireEvent.load(image);
  expect(screen.getByText("实际尺寸 8000×8000")).toBeInTheDocument();
});

it("K1.2 指定 Skill 只用于下一条：结果未知保留选择与原命令重试，明确接收后恢复自动", async () => {
  const conversation = conversationFixture("conv-skill", "Skill 验收");
  const bootstrap: Bootstrap = { ...BOOTSTRAP, skills: [{ id: "travel-prompt-kit", name: "旅行 Prompt 套件", description: "旅行主题 Prompt" }] };
  const commands: Record<string, unknown>[] = [];
  let unknownResult = true;
  installWorkbenchRoutes({ conversations: [conversation], snapshots: { "conv-skill": snapshotFixture(conversation) }, onRequest: (url, call) => {
    if (url.endsWith("/bootstrap")) return { status: 200, body: bootstrap };
    if (call.method === "POST" && url.endsWith("/messages")) {
      commands.push(call.body as Record<string, unknown>);
      if (unknownResult) { unknownResult = false; return { status: 502, body: { code: "TEMPORARILY_UNAVAILABLE", message: "网关结果未知" } }; }
      return { status: 202, body: { receiptId: "receipt-skill", requestId: "req-skill", messageId: "msg-skill", state: "completed", replayed: false, runId: null } };
    }
    return null;
  } });
  renderAt("/agent/conv-skill");
  const select = await screen.findByRole("combobox", { name: "指定 Skill" });
  await userEvent.selectOptions(select, "travel-prompt-kit");
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "来一份周末城市漫步 Prompt");
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  await screen.findByRole("alert");
  // 结果未知：不消费指定，原 commandId + 原 skillId 可整体重试。
  expect(select).toHaveValue("travel-prompt-kit");
  await userEvent.click(await screen.findByRole("button", { name: /重试上次发送/ }));
  await waitFor(() => expect(commands).toHaveLength(2));
  expect(commands[0]!.skillId).toBe("travel-prompt-kit");
  expect(commands[1]!.commandId).toBe(commands[0]!.commandId);
  expect(commands[1]!.skillId).toBe("travel-prompt-kit");
  // new 被明确接收后恢复自动选择。
  await waitFor(() => expect(select).toHaveValue(""));
  expect(screen.queryByRole("button", { name: /重试上次发送/ })).toBeNull();
});

it("K1.2 steer 只干预当前轮：不带 Skill，也不消费已指定的选择", async () => {
  const conversation = conversationFixture("conv-steer", "干预验收");
  const snapshot = snapshotFixture(conversation, { messages: [messageFixture({ id: "msg-live", role: "user", text: "正在处理的请求", requestId: "req-live", state: "running" })] });
  snapshot.activeRequestId = "req-live";
  const bootstrap: Bootstrap = { ...BOOTSTRAP, skills: [{ id: "travel-prompt-kit", name: "旅行 Prompt 套件", description: "旅行主题 Prompt" }] };
  const commands: Record<string, unknown>[] = [];
  installWorkbenchRoutes({ conversations: [conversation], snapshots: { "conv-steer": snapshot }, onRequest: (url, call) => {
    if (url.endsWith("/bootstrap")) return { status: 200, body: bootstrap };
    if (call.method === "POST" && url.endsWith("/messages")) {
      commands.push(call.body as Record<string, unknown>);
      return { status: 202, body: { receiptId: "receipt-steer", requestId: "req-live", messageId: "msg-live", state: "running", replayed: false, runId: null } };
    }
    return null;
  } });
  renderAt("/agent/conv-steer");
  const select = await screen.findByRole("combobox", { name: "指定 Skill" });
  await userEvent.selectOptions(select, "travel-prompt-kit");
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "语气再克制一点");
  await userEvent.click(screen.getByRole("button", { name: "补充当前请求" }));
  await waitFor(() => expect(commands).toHaveLength(1));
  expect(commands[0]!.mode).toBe("steer");
  expect(commands[0]!.skillId).toBeNull();
  expect(commands[0]!.steerRequestId).toBe("req-live");
  await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(""));
  expect(select).toHaveValue("travel-prompt-kit");
});

// P3c 使用既有工作台装配与 fetch seam；这里只验证 UI 合同和交互，不替代原生安装验收。
const SKILL_PACKAGES: SkillPackagesView = {
  packages: [
    { id: "builtin", source: "builtin", name: "内置创作", origin: "builtin", skillIds: ["builtin-writing"], status: "ready", diagnostics: [], runtimeStatus: "ready", runtimeMissing: [] },
    { id: "local-kit", source: "/srv/skills/travel-kit", name: "周末创作包", origin: "installed", skillIds: ["weekend-prompt", "weekend-script"], status: "ready", diagnostics: [], runtimeStatus: "ready", runtimeMissing: [] },
  ],
  skills: [
    { id: "builtin-writing", name: "内置写作", description: "梳理创作思路" },
    { id: "weekend-prompt", name: "周末 Prompt", description: "为城市漫步整理镜头 Prompt" },
    { id: "weekend-script", name: "周末脚本", description: "把行程写成短旁白" },
  ],
  mutation: null,
};
const BUILTIN_SKILLS: SkillPackagesView = { packages: [SKILL_PACKAGES.packages[0]!], skills: [SKILL_PACKAGES.skills[0]!], mutation: null };

it("P3c 侧栏与 skills 路由：安装后原对话立即指定，一次性复位；整包卸载清选择并保留草稿", async () => {
  const conversation = conversationFixture("skills-flow", "继续原对话");
  let packages = BUILTIN_SKILLS;
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshotFixture(conversation) }, onRequest: (url, call) => {
    if (url.endsWith("/bootstrap")) return { status: 200, body: { ...BOOTSTRAP, skills: packages.skills } };
    if (url.endsWith("/settings/skills")) return { status: 200, body: packages };
    if (url.endsWith("/settings/skills/install")) { packages = SKILL_PACKAGES; return { status: 200, body: packages }; }
    if (url.endsWith("/settings/skills/remove")) { packages = BUILTIN_SKILLS; return { status: 200, body: packages }; }
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "skill-message" } };
    return null;
  } });
  const rendered = renderAt(`/agent/${conversation.id}`);
  await screen.findByRole("heading", { name: conversation.title });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "接着聊旅行");
  await userEvent.click(screen.getByRole("button", { name: "打开 Skill 管理" }));
  await screen.findByRole("article", { name: "内置创作" });
  expect(screen.queryByRole("button", { name: "卸载 内置创作" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "安装 Skill" }));
  const installDialog = screen.getByRole("dialog", { name: "安装 Skill" });
  expect(within(installDialog).getByLabelText("包来源")).toHaveFocus();
  expect(installDialog).toHaveTextContent("本机路径指服务端已有的目录，不会从浏览器上传文件");
  await userEvent.type(within(installDialog).getByLabelText("包来源"), "  /srv/skills/travel-kit  ");
  await userEvent.click(within(installDialog).getByRole("button", { name: "安装" }));
  const installed = await screen.findByRole("article", { name: "周末创作包" });
  expect(installed).toHaveTextContent("周末 Prompt"); expect(installed).toHaveTextContent("周末脚本");
  expect(installed).toHaveTextContent("为城市漫步整理镜头 Prompt");
  expect(within(installed).getByText("可用", { exact: true })).toBeVisible();
  const install = calls.find(call => call.url.endsWith("/skills/install"))!;
  expect(install.body).toEqual({ source: "/srv/skills/travel-kit" });
  expect(install.headers["x-video-factory-request"]).toBe("studio"); expect(install.cache).toBe("no-store");
  await userEvent.click(screen.getByRole("button", { name: conversation.title }));
  const select = screen.getByRole("combobox", { name: "指定 Skill" });
  await waitFor(() => expect(within(select).getByRole("option", { name: "周末 Prompt" })).toBeInTheDocument());
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("接着聊旅行");
  await userEvent.selectOptions(select, "weekend-prompt");
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  await waitFor(() => expect(select).toHaveValue(""));
  expect(calls.find(call => call.url.endsWith("/messages"))?.body).toMatchObject({ skillId: "weekend-prompt", text: "接着聊旅行" });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "保留下一条想法");
  await userEvent.selectOptions(select, "weekend-script");
  await userEvent.click(screen.getByRole("button", { name: "打开 Skill 管理" }));
  await userEvent.click(await screen.findByRole("button", { name: "卸载 周末创作包" }));
  const removeDialog = screen.getByRole("dialog", { name: "卸载 Skill 包" });
  expect(removeDialog).toHaveTextContent("周末 Prompt"); expect(removeDialog).toHaveTextContent("周末脚本");
  expect(removeDialog).toHaveTextContent("仅解除注册，不删除源文件");
  expect(removeDialog).toHaveTextContent("已有聊天、作品与生成记录会保留");
  await userEvent.click(within(removeDialog).getByRole("button", { name: "确认卸载" }));
  await waitFor(() => expect(screen.queryByRole("article", { name: "周末创作包" })).toBeNull());
  await userEvent.click(screen.getByRole("button", { name: conversation.title }));
  expect(select).toHaveValue("");
  expect(within(select).queryByRole("option", { name: "周末脚本" })).toBeNull();
  expect(screen.getByText(/已选 Skill 已不在当前目录/)).toBeVisible();
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留下一条想法");
  expect(loadDraft(conversation.id)?.text).toBe("保留下一条想法");
  expect(calls.find(call => call.url.endsWith("/skills/remove"))?.body).toEqual({ packageId: "local-kit" });
  expect(calls.filter(call => call.url.endsWith("/settings/skills")).every(call => call.cache === "no-store")).toBe(true);
  rendered.unmount();
  renderAt(`/agent/${conversation.id}?page=skills`);
  await screen.findByRole("article", { name: "内置创作" });
  expect(screen.queryByRole("article", { name: "周末创作包" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: conversation.title }));
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留下一条想法");
  expect(screen.getByRole("combobox", { name: "指定 Skill" })).toHaveValue("");
});

it("P3c 目录按服务端状态展示零 Skill、解析诊断与只读内置，不把配置来源视为可用", async () => {
  const packages: SkillPackagesView = {
    ...BUILTIN_SKILLS,
    packages: [...BUILTIN_SKILLS.packages, { ...BUILTIN_SKILLS.packages[0]!, id: "sound-kit", name: "配音工具", origin: "installed", runtimeStatus: "unavailable", runtimeMissing: ["python:wave"] },
      { id: "empty", source: "npm:empty-skill-package", name: "空包", origin: "installed", skillIds: [], status: "no_skills", diagnostics: ["未发现 SKILL.md"], runtimeStatus: "unchecked", runtimeMissing: [] },
      { id: "broken", source: "https://example.test/broken.git", name: "错误包", origin: "installed", skillIds: [], status: "invalid", diagnostics: ["Skill frontmatter 缺少 description"], runtimeStatus: "unchecked", runtimeMissing: [] },
    ],
  };
  installWorkbenchRoutes({ conversations: [], onRequest: url => url.endsWith("/settings/skills") ? { status: 200, body: packages } : null });
  renderAt("/agent?page=skills");
  const empty = await screen.findByRole("article", { name: "空包" });
  expect(screen.getByRole("article", { name: "配音工具" })).toHaveTextContent("运行依赖未就绪");
  expect(screen.getByRole("article", { name: "配音工具" })).toHaveTextContent("python:wave");
  expect(screen.getByRole("article", { name: "内置创作" })).toHaveTextContent("运行依赖已就绪");
  expect(empty).toHaveTextContent("npm:empty-skill-package");
  expect(within(empty).getByText("未发现 Skill", { exact: true })).toBeVisible();
  expect(empty).toHaveTextContent("未发现 SKILL.md");
  expect(within(empty).queryByText("可用", { exact: true })).toBeNull();
  const broken = screen.getByRole("article", { name: "错误包" });
  expect(within(broken).getByText("不可用", { exact: true })).toBeVisible();
  expect(broken).toHaveTextContent("Skill frontmatter 缺少 description");
  expect(screen.getByRole("article", { name: "内置创作" })).toHaveTextContent("内置 · 只读");
});

it("P3c 来源草稿与键盘：空来源不提交，失败后保留草稿，关闭后重新打开仍可修改", async () => {
  const calls = installWorkbenchRoutes({ conversations: [], onRequest: url => {
    if (url.endsWith("/settings/skills")) return { status: 200, body: { packages: [], skills: [], mutation: null } satisfies SkillPackagesView };
    if (url.endsWith("/skills/install")) return { status: 400, body: { code: "INVALID_INPUT", message: "无法解析这个包来源。", requestId: "r", retryAction: "none", currentRevisionId: null } };
    return null;
  } });
  renderAt("/agent?page=skills");
  const trigger = await screen.findByRole("button", { name: "安装第一个 Skill" });
  await userEvent.click(trigger);
  const dialog = screen.getByRole("dialog");
  const close = within(dialog).getByRole("button", { name: "关闭 Skill 面板" });
  const submit = within(dialog).getByRole("button", { name: "安装" });
  close.focus(); await userEvent.tab({ shift: true }); expect(submit).toHaveFocus();
  await userEvent.tab(); expect(close).toHaveFocus();
  await userEvent.click(submit);
  expect(within(dialog).getByRole("alert")).toHaveTextContent("请填写 npm、Git 或服务器本机包目录来源");
  expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
  await userEvent.type(within(dialog).getByLabelText("包来源"), "git:bad-source");
  await userEvent.click(submit);
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("无法解析这个包来源");
  expect(within(dialog).getByLabelText("包来源")).toHaveValue("git:bad-source");
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull(); expect(trigger).toHaveFocus();
  await userEvent.click(trigger);
  expect(screen.getByLabelText("包来源")).toHaveValue("git:bad-source");
  expect(screen.getByLabelText("包来源")).toHaveFocus();
  expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
});

it("P3c 响应丢失只读确认：不自动重发，刷新展示 mutation，完成后来源草稿仍保留", async () => {
  let packages = BUILTIN_SKILLS;
  const calls = installWorkbenchRoutes({ conversations: [], onRequest: url => {
    if (url.endsWith("/settings/skills")) return { status: 200, body: packages };
    if (url.endsWith("/bootstrap")) return { status: 200, body: { ...BOOTSTRAP, skills: packages.skills } };
    if (url.endsWith("/skills/install")) { packages = { ...BUILTIN_SKILLS, mutation: { action: "install", source: "npm:weekend-kit" } }; throw new TypeError("response lost"); }
    return null;
  } });
  renderAt("/agent?page=skills");
  await screen.findByRole("article", { name: "内置创作" });
  await userEvent.click(screen.getByRole("button", { name: "安装 Skill" }));
  const dialog = screen.getByRole("dialog");
  const source = within(dialog).getByLabelText("包来源");
  await userEvent.type(source, "npm:weekend-kit");
  await userEvent.click(within(dialog).getByRole("button", { name: "安装" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("结果待确认");
  expect(source).toHaveValue("npm:weekend-kit"); expect(source).toBeDisabled();
  expect(within(dialog).getByRole("button", { name: "安装" })).toBeDisabled();
  fireEvent.submit(dialog.querySelector("form")!);
  expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
  await userEvent.click(within(dialog).getByRole("button", { name: "刷新列表" }));
  expect(await within(dialog).findByRole("status")).toHaveTextContent("正在安装 Skill 包");
  expect(within(dialog).getByRole("button", { name: "安装" })).toBeDisabled();
  packages = SKILL_PACKAGES;
  await userEvent.click(within(dialog).getByRole("button", { name: "刷新列表" }));
  await waitFor(() => expect(source).toBeEnabled());
  expect(source).toHaveValue("npm:weekend-kit");
  expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  expect(screen.getByRole("article", { name: "周末创作包" })).toBeVisible();
});

it("P3c 503 明确失败先回读，刷新失败继续保留草稿，不能通过提交重发", async () => {
  let failRead = false;
  const calls = installWorkbenchRoutes({ conversations: [], onRequest: url => {
    if (url.endsWith("/settings/skills")) { if (failRead) throw new TypeError("offline"); return { status: 200, body: BUILTIN_SKILLS }; }
    if (url.endsWith("/skills/install")) return { status: 503, body: { code: "TEMPORARILY_UNAVAILABLE", message: "目录刷新失败，配置可能已保存。", retryAction: "reload", requestId: "r", currentRevisionId: null } };
    return null;
  } });
  renderAt("/agent?page=skills");
  await screen.findByRole("article", { name: "内置创作" });
  await userEvent.click(screen.getByRole("button", { name: "安装 Skill" }));
  const dialog = screen.getByRole("dialog");
  await userEvent.type(within(dialog).getByLabelText("包来源"), "/srv/skills/draft");
  await userEvent.click(within(dialog).getByRole("button", { name: "安装" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("目录刷新失败，配置可能已保存");
  expect(within(dialog).getByRole("button", { name: "安装" })).toBeDisabled();
  failRead = true;
  await userEvent.click(within(dialog).getByRole("button", { name: "刷新列表" }));
  await waitFor(() => expect(within(dialog).getAllByRole("alert")).toHaveLength(2));
  fireEvent.submit(dialog.querySelector("form")!);
  expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
  expect(within(dialog).getByLabelText("包来源")).toHaveValue("/srv/skills/draft");
  failRead = false;
  await userEvent.click(within(dialog).getByRole("button", { name: "刷新列表" }));
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "安装" })).toBeEnabled());
  expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
});

it("P3c 安装中可关闭与离页，目录忙态保留聊天草稿，后台完成同步同会话选择", async () => {
  const conversation = conversationFixture("background-skill", "原有聊天");
  let packages = BUILTIN_SKILLS;
  let finish!: (value: RouteResult) => void;
  const pending = new Promise<RouteResult>(resolve => { finish = resolve; });
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshotFixture(conversation) }, onRequest: url => {
    if (url.endsWith("/settings/skills")) return { status: 200, body: packages };
    if (url.endsWith("/bootstrap")) return { status: 200, body: { ...BOOTSTRAP, skills: packages.skills } };
    if (url.endsWith("/skills/install")) { packages = { ...BUILTIN_SKILLS, mutation: { action: "install", source: "/srv/skills/travel-kit" } }; return pending; }
    return null;
  } });
  renderAt(`/agent/${conversation.id}`);
  await screen.findByRole("heading", { name: conversation.title });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "目录更新后再发送");
  await userEvent.click(screen.getByRole("button", { name: "打开 Skill 管理" }));
  await screen.findByRole("article", { name: "内置创作" });
  await userEvent.click(screen.getByRole("button", { name: "安装 Skill" }));
  await userEvent.type(screen.getByLabelText("包来源"), "/srv/skills/travel-kit");
  await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "安装" }));
  expect(await within(screen.getByRole("dialog")).findByRole("status")).toHaveTextContent("关闭面板不会取消操作");
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "刷新列表" })).toHaveFocus();
  await userEvent.click(screen.getByRole("button", { name: "刷新列表" }));
  await userEvent.click(screen.getByRole("button", { name: conversation.title }));
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("目录更新后再发送");
  expect(screen.getByRole("button", { name: /^(排队)?发送$/ })).toBeDisabled();
  fireEvent.keyDown(screen.getByRole("textbox", { name: "消息输入" }), { key: "Enter" });
  expect(await screen.findByRole("alert")).toHaveTextContent("Skill 目录正在更新");
  expect(calls.filter(call => call.url.endsWith("/messages"))).toHaveLength(0);
  packages = SKILL_PACKAGES;
  await act(async () => finish({ status: 200, body: packages }));
  await waitFor(() => expect(screen.getByRole("button", { name: /^(排队)?发送$/ })).toBeEnabled());
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("目录更新后再发送");
  expect(within(screen.getByRole("combobox", { name: "指定 Skill" })).getByRole("option", { name: "周末 Prompt" })).toBeInTheDocument();
  expect(screen.queryByText(/已取消/)).toBeNull();
  expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
});

it("P3c 管理与发送 RUN_BUSY/409/wait：如实显示等待，原来源、消息、Skill 选择均保留", async () => {
  const conversation = conversationFixture("skill-busy", "忙态聊天");
  const busy = { status: 409, body: { code: "RUN_BUSY", message: "当前对话还在处理，完成后再操作。", requestId: "r", retryAction: "wait", currentRevisionId: null } };
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshotFixture(conversation) }, onRequest: (url, call) => {
    if (url.endsWith("/settings/skills")) return { status: 200, body: SKILL_PACKAGES };
    if (url.endsWith("/bootstrap")) return { status: 200, body: { ...BOOTSTRAP, skills: SKILL_PACKAGES.skills } };
    if (call.method === "POST" && (url.endsWith("/skills/install") || url.endsWith("/messages"))) return busy;
    return null;
  } });
  renderAt(`/agent/${conversation.id}`);
  await screen.findByRole("heading", { name: conversation.title });
  const select = screen.getByRole("combobox", { name: "指定 Skill" });
  await userEvent.selectOptions(select, "weekend-script");
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "等目录空闲后发送");
  await userEvent.click(screen.getByRole("button", { name: "打开 Skill 管理" }));
  await screen.findByRole("article", { name: "周末创作包" });
  await userEvent.click(screen.getByRole("button", { name: "安装 Skill" }));
  await userEvent.type(screen.getByLabelText("包来源"), "npm:keep-draft");
  await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "安装" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("请等待完成后再操作");
  expect(screen.getByLabelText("包来源")).toHaveValue("npm:keep-draft");
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: conversation.title }));
  await userEvent.click(screen.getByRole("button", { name: /^(排队)?发送$/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("当前对话还在处理");
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("等目录空闲后发送");
  expect(select).toHaveValue("weekend-script");
  expect(screen.queryByRole("button", { name: /重试上次发送/ })).toBeNull();
  expect(localStorage.getItem(`vf:agent-send:${conversation.id}`)).toBeNull();
  expect(calls.filter(call => call.url.endsWith("/messages"))).toHaveLength(1);
});

it("状态同步断开仍可通过停止接口取消，停止失败可重试", async () => {
  const conversation = conversationFixture("stop-disconnected", "停止仍可用");
  const request = messageFixture({ id: "stoppable-user", role: "user", text: "继续核对", requestId: "stoppable-request", state: "running" });
  const snapshot = snapshotFixture(conversation, { messages: [request] }); snapshot.activeRequestId = request.requestId;
  let attempts = 0;
  installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshot }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/stop")) {
      if (++attempts === 1) return { status: 503, body: { code: "UNAVAILABLE", message: "停止暂未成功" } };
      request.state = "stopped"; request.revision++; snapshot.activeRequestId = null;
      return { status: 202, body: { requestId: request.requestId, state: "stopped" } };
    }
    return null;
  } });
  renderAt(`/agent/${conversation.id}`);
  await screen.findByRole("button", { name: "停止本轮" });
  const stream = await waitFor(() => { const value = FakeEventSource.instances.find(source => !source.closed); expect(value).toBeDefined(); return value!; });
  act(() => stream.onerror?.());
  await screen.findByText("进展暂未同步");
  expect(screen.getByRole("button", { name: "停止本轮" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "停止本轮" }));
  await screen.findByText("停止暂未成功");
  await waitFor(() => expect(screen.getByRole("button", { name: "停止本轮" })).toBeEnabled());
  await userEvent.click(screen.getByRole("button", { name: "停止本轮" }));
  await screen.findByText("本轮已停止，已完成的内容保留。");
  expect(attempts).toBe(2);
});

it("ISS-16 分镜稿的标题、引用、斜体、嵌套链接与语言围栏以安全 React 节点排版", () => {
  const {container} = render(<MarkdownText text={'#### 第一幕\n##### 近景\n###### 景别\n> *缓缓打开*\n---\n**[参考镜头](https://example.test/scene)** 和 _慢推_\n```json\n{"shot":1}\n```\n[不可执行](javascript:denied)'} />);
  for (const [heading, level] of [["第一幕",4],["近景",5],["景别",6]] as const) expect(screen.getByRole("heading",{name:heading,level})).toBeInTheDocument();
  expect(container.querySelector("blockquote em")).toHaveTextContent("缓缓打开");
  expect(container.querySelector("strong a")).toHaveAttribute("href","https://example.test/scene");
  expect(container.querySelectorAll("em")).toHaveLength(2);
  expect(screen.getByRole("separator")).toBeInTheDocument();
  expect(container.querySelector("pre code")).toHaveTextContent('{"shot":1}');
  expect(container.querySelector("pre span")).toHaveTextContent("json");
  expect(container.querySelectorAll("a")).toHaveLength(1);
  expect(container.textContent).not.toMatch(/[#*\x60]/);
});

it("ISS-14 会话 LRU 保留最近十个视图，审阅中的修订与最近两百个跨会话修订可用", () => {
  const views = new ConversationCache<string>();
  views.set("current","当前阅读位置");
  views.activate("current");
  for (let i=0; i<10; i++) views.set(String(i),String(i));
  expect(views.size).toBe(10);
  expect(views.has("0")).toBe(false);
  expect(views.get("current")).toBe("当前阅读位置");
  views.activate("1");
  views.set("10","10");
  expect(views.has("1")).toBe(true);
  const revisions = new RevisionCache();
  revisions.activate("current");
  for (let i=0; i<220; i++) {
    const id = String(i);
    revisions.remember("current", {["current:"+id]: {...REVISION_FIXTURE, revisionId:id}});
    revisions.remember("other", {["other:"+id]: {...REVISION_FIXTURE, revisionId:id}});
    if (i===180) revisions.touch("other:0");
  }
  expect(Object.keys(revisions.values)).toHaveLength(420);
  expect(revisions.values["current:0"]).toBeDefined();
  expect(revisions.values["other:0"]).toBeDefined();
  expect(revisions.values["other:1"]).toBeUndefined();
  revisions.activate("new");
  expect(Object.keys(revisions.values)).toHaveLength(200);
});

describe("本地素材与冻结画面参考", () => {
  const attachment: UploadAttachment = {
    source: { artifactId: "art-upload", revisionId: "rev-upload" }, blobId: "blob-upload", mimeType: "video/mp4", durationMs: 3900,
    facts: { fileName: "实拍.mp4", sizeBytes: 1400, rights: "owned_or_licensed", width: 1280, height: 720,
      firstFrame: { blobId: "blob-first", digest: "2".repeat(64), width: 1280, height: 720 } },
  };
  const stage = (name = attachment.facts.fileName) => fireEvent.change(screen.getByLabelText("选择本地素材"), {
    target: { files: [new File(["camera"], name, { type: "video/mp4" })] },
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["继续输入", "预约发送", "别页改写"] as const)("欢迎页确认上传后，创建回执未到时%s", async scenario => {
    const created = conversationFixture("u-welcome-late", "上传绑定的对话");
    const calls = installWorkbenchRoutes({ conversations: [], snapshots: { [created.id]: snapshotFixture(created) }, onRequest: (url, call) => {
      if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: "sent-file", requestId: "req-file" } };
      return null;
    } });
    let finish!: () => void;
    const create = vi.spyOn(agentApi, "createConversation").mockImplementation(() => new Promise(resolve => { finish = () => resolve(created); }));
    const upload = vi.spyOn(agentApi, "uploadFile").mockResolvedValue({ conversation: { ...created, revision: 2 }, attachment });
    renderAt("/agent");
    const composer = await screen.findByRole("textbox", { name: "消息输入" });
    await userEvent.upload(screen.getByLabelText("选择本地素材"), new File(["camera"], attachment.facts.fileName, { type: attachment.mimeType }));
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    const prompt = "只留倒咖啡的镜头";
    fireEvent.change(composer, { target: { value: "只留" } });
    fireEvent.change(composer, { target: { value: prompt } });
    if (scenario !== "继续输入") {
      await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
      if (scenario === "预约发送") await waitFor(() => expect(loadDraft("new")?.text).toBe(prompt));
    }
    const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
    if (scenario === "别页改写") saveDraft("new", { draftSendId: "from-another-tab", text: "别页草稿", targetRevisionId: null, targetArtifactId: null });
    await act(async () => finish());
    if (scenario === "别页改写") {
      expect(await screen.findByText(/首页草稿已变更/)).toBeVisible();
      fireEvent(window, new Event("pagehide"));
      expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(prompt);
      expect(loadDraft("new")?.text).toBe("别页草稿");
      expect(loadDraft("new")?.pendingUploads).toHaveLength(1);
      expect(upload).not.toHaveBeenCalled();
      expect(sent()).toHaveLength(0);
      return;
    }
    expect(upload).toHaveBeenCalledOnce();
    expect(upload.mock.calls[0]![0]).toBe(created.id);
    if (scenario === "继续输入") {
      expect(sent()).toHaveLength(0);
      expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(prompt);
      expect(loadDraft(created.id)?.uploads).toEqual([attachment]);
      await userEvent.click(screen.getByRole("button", { name: "发送" }));
    }
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ url: `/api/agent/v1/conversations/${created.id}/messages`, body: { text: prompt, uploads: [attachment.source] } });
    expect(create).toHaveBeenCalledOnce();
    expect(loadDraft("new")).toBeNull();
  });

  it("授权前不上传；真实进度、切换会话时的回执、仅附件发送及历史首帧", async () => {
    const a = conversationFixture("u-a", "剪辑会话"), b = conversationFixture("u-b", "另一会话");
    const snap = snapshotFixture(a);
    const message = messageFixture({ id: "msg-up", role: "user", text: "", uploads: [attachment] });
    const calls = installWorkbenchRoutes({ conversations: [a, b], snapshots: { [a.id]: snap, [b.id]: snapshotFixture(b) }, onRequest: (url, call) => {
      if (url.endsWith("/messages") && call.method === "POST") return { status: 202, body: { messageId: message.id, requestId: "req-u" } };
      if (url.endsWith("/messages/msg-up")) return { status: 200, body: message };
      return null;
    } });
    let reply!: (receipt: UploadReceipt) => void;
    let progress!: (value: number) => void;
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation((_id, _form, _signal, notify) => {
      progress = notify; return new Promise(resolve => { reply = resolve; });
    });
    renderAt("/agent/u-a");
    await screen.findByRole("heading", { name: a.title });
    stage();
    const consent = await screen.findByRole("button", { name: /确认拥有或获准使用/ });
    expect(upload).not.toHaveBeenCalled(); expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    await userEvent.click(consent);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]!.slice(0, 2)).toEqual([a.id, expect.objectContaining({ expectedRevision: 1, rights: "owned_or_licensed" })]);
    act(() => progress(.42)); expect(screen.getByRole("progressbar")).toHaveAttribute("value", "0.42");
    act(() => progress(1)); expect(screen.getByText("已传输，正在检查素材")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: b.title }));
    await screen.findByRole("heading", { name: b.title });
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "B 的草稿");
    await act(async () => reply({ conversation: { ...a, revision: 2 }, attachment }));
    expect(screen.queryByText(attachment.facts.fileName)).toBeNull();
    await waitFor(() => expect(loadDraft(b.id)?.text).toBe("B 的草稿"));
    expect(loadDraft(a.id)?.uploads).toEqual([attachment]);
    await userEvent.click(screen.getByRole("button", { name: a.title }));
    await screen.findByRole("heading", { name: a.title });
    expect(await screen.findByRole("button", { name: "移除 实拍.mp4" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    const history = await screen.findByRole("list", { name: "消息附件" });
    expect(within(history).getByRole("button", { name: "查看附件 实拍.mp4" })).toHaveTextContent("1280×720");
    expect(history.querySelector("img")).toHaveAttribute("src", "/api/agent/v1/blobs/blob-first/content");
    expect(calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))?.body).toMatchObject({ mode: "new", text: "", uploads: [attachment.source] });
    expect(loadDraft(a.id)).toBeNull();
  });

  it("补充当前请求只发文本，已上传附件继续留给下一条 new 消息", async () => {
    const a = conversationFixture("u-steer", "补充说明"), snap = snapshotFixture(a);
    snap.activeRequestId = "req-active";
    saveDraft(a.id, { text: "先改一句旁白", targetArtifactId: null, targetRevisionId: null, uploads: [attachment] });
    const msg = messageFixture({ id: "msg-steer", role: "user", text: "先改一句旁白" });
    const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snap }, onRequest: (url, call) => {
      if (url.endsWith("/messages") && call.method === "POST") return { status: 202, body: { messageId: msg.id, requestId: snap.activeRequestId } };
      if (url.endsWith("/messages/msg-steer")) return { status: 200, body: msg };
      return null;
    } });
    renderAt("/agent/u-steer");
    await userEvent.click(await screen.findByRole("button", { name: "补充当前请求" }));
    const body = calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))?.body as MessageInput;
    expect(body.mode).toBe("steer"); expect(body.uploads).toBeUndefined();
    await waitFor(() => expect(loadDraft(a.id)).toMatchObject({ text: "", uploads: [attachment] }));
    expect(screen.getByRole("button", { name: "排队发送" })).toBeEnabled();
  });

  it("空会话粘贴文件先取得授权，创建时保留最新草稿；取消会中止传输且不会留下附件", async () => {
    const a = conversationFixture("conv-new", "新草稿");
    const calls = installWorkbenchRoutes({ conversations: [], snapshots: { [a.id]: snapshotFixture(a) } });
    let signal!: AbortSignal;
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation((_id, _form, s) => {
      signal = s; return new Promise((_resolve, reject) => s.addEventListener("abort", () => reject(s.reason), { once: true }));
    });
    renderAt("/agent");
    const text = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(text, "保留这句");
    fireEvent.paste(text, { clipboardData: { files: [new File(["sample"], "实拍.mp4", { type: "video/mp4" })] } });
    expect(calls.some(call => call.method === "POST")).toBe(false);
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    await userEvent.click(await screen.findByRole("button", { name: "取消上传 实拍.mp4" }));
    expect(signal.aborted).toBe(true); expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留这句");
    expect(loadDraft(a.id)?.uploads).toBeUndefined();
    expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
  });

  it("响应丢失后拖入文件的重试复用原命令与原始版本；移除只改发送草稿", async () => {
    const a = conversationFixture("u-retry", "上传重试");
    installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) } });
    const upload = vi.spyOn(agentApi, "uploadFile").mockRejectedValueOnce(new Error("上传响应丢失")).mockResolvedValue({ conversation: { ...a, revision: 2 }, attachment });
    renderAt("/agent/u-retry"); await screen.findByRole("heading", { name: a.title });
    const target = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.drop(target, { dataTransfer: { files: [new File(["sample"], attachment.facts.fileName, { type: "video/mp4" })] } });
    const consent = await screen.findByRole("button", { name: /确认拥有或获准使用/ });
    await userEvent.click(consent); await screen.findByText("上传响应丢失");
    a.revision = 2;
    await userEvent.click(screen.getByRole("button", { name: "重试上传 1 个失败文件" }));
    await waitFor(() => expect(loadDraft(a.id)?.uploads).toHaveLength(1));
    expect(upload.mock.calls[0]![1]).toEqual(upload.mock.calls[1]![1]);
    await userEvent.click(screen.getByRole("button", { name: "移除 实拍.mp4" }));
    expect(screen.queryByRole("list", { name: "待发送附件" })).toBeNull();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it.each(["普通", "分片", "手动核对"])("移除待核对的%s附件后，迟到的回执不会进入下一条消息", async kind => {
    const a = conversationFixture("u-removed", "移除待核对录音");
    const original = new File(["recording"], "原录音.wav", { type: "audio/wav" });
    const recording = { ...attachment, mimeType: "audio/wav" as const,
      source: { artifactId: "recording", revisionId: "recording-revision" },
      facts: { fileName: "原录音.wav", sizeBytes: kind === "分片" ? 4608044 : 96044, rights: "owned_or_licensed" as const } };
    const uploadId = "a".repeat(32);
    const intent = { commandId: "cmd-removed", fileName: recording.facts.fileName, mimeType: recording.mimeType,
      sizeBytes: recording.facts.sizeBytes, digest: await agentApi.hashFile(original), rights: recording.facts.rights, createdAt: 1,
      ...(kind === "分片" ? { uploadId } : {}) };
    saveDraft(a.id, { text: "只剪实拍", targetArtifactId: null, targetRevisionId: null, uploads: [attachment], pendingUploads: [intent] });
    const message = messageFixture({ id: "msg-kept", role: "user", text: "只剪实拍", uploads: [attachment] });
    const calls = installWorkbenchRoutes({ conversations: [a], onRequest: (url, call) => {
      if (call.method === "DELETE" && url.endsWith(`/upload-sessions/${uploadId}`)) return { status: 200, body: {} };
      if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: message.id, requestId: "req-kept" } };
      if (url.endsWith(`/messages/${message.id}`)) return { status: 200, body: message };
      return null;
    } });
    const replies: Array<(receipt: UploadReceipt) => void> = [];
    const lookup = vi.spyOn(agentApi, "readUploadReceipt").mockImplementation(() => new Promise(resolve => { replies.push(resolve); }));
    renderAt(`/agent/${a.id}`);
    const remove = await screen.findByRole("button", { name: "移除 原录音.wav" });
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    if (kind === "手动核对") {
      await userEvent.click(screen.getByRole("button", { name: "选择原文件继续" }));
      fireEvent.change(screen.getByLabelText("选择原文件继续上传"), { target: { files: [original] } });
      await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    }
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.click(remove);
    expect(loadDraft(a.id)?.pendingUploads).toBeUndefined();
    if (kind === "分片") expect(calls.filter(call => call.method === "DELETE")).toHaveLength(1);
    await act(async () => {
      for (const release of replies) release({ conversation: { ...a, revision: 2 }, attachment: recording });
    });
    expect(loadDraft(a.id)?.uploads).toEqual([attachment]);
    const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
    expect(sent()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(sent().map(call => (call.body as MessageInput).uploads)).toEqual([[attachment.source]]);
  });

  it("拒绝的同名异内容文件不进入重试队列，改名的原件仍可继续原命令", async () => {
    const a = conversationFixture("u-mismatch", "继续原上传");
    const original = new File(["good"], "原录音.wav", { type: "audio/wav" });
    const wrong = new File(["bad!"], original.name, { type: original.type });
    const digest = await agentApi.hashFile(original);
    const intent = { commandId: "cmd-original", fileName: original.name, mimeType: original.type, sizeBytes: original.size,
      digest, rights: "owned_or_licensed" as const, expectedRevision: 1, createdAt: 1 };
    saveDraft(a.id, { text: "用原录音剪片", targetArtifactId: null, targetRevisionId: null, pendingUploads: [intent] });
    installWorkbenchRoutes({ conversations: [a], onRequest: url => {
      if (url.includes(`/uploads/${intent.commandId}?`)) return { status: 404, body: { message: "尚未入库" } };
      return null;
    } });
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation(async (_id, form) => {
      expect(loadDraft(a.id)?.pendingUploads?.[0]).toMatchObject({ commandId: form.commandId, digest, expectedRevision: form.expectedRevision });
      return { conversation: { ...a, revision: 2 }, attachment };
    });
    renderAt(`/agent/${a.id}`);
    const choose = async (file: File) => {
      await userEvent.click(await screen.findByRole("button", { name: "选择原文件继续" }));
      fireEvent.change(screen.getByLabelText("选择原文件继续上传"), { target: { files: [file] } });
    };
    await choose(wrong);
    await screen.findByText(/所选文件与原上传不一致/);
    expect(screen.queryByRole("button", { name: /重试上传/ })).toBeNull();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(upload).not.toHaveBeenCalled();
    expect(loadDraft(a.id)?.pendingUploads?.[0]?.digest).toBe(digest);
    await choose(new File([original], "另一标签里的录音.wav", { type: original.type }));
    await waitFor(() => expect(loadDraft(a.id)?.uploads).toEqual([attachment]));
    expect(upload).toHaveBeenCalledOnce();
    const form = upload.mock.calls[0]![1];
    expect(form).toMatchObject({ commandId: intent.commandId, expectedRevision: intent.expectedRevision });
    expect(form.file.name).toBe(original.name);
    expect(await agentApi.hashFile(form.file)).toBe(digest);
  });

  it("刷新恢复混合三项，只有未入库的原件传输，消息各引用一次", async () => {
    const a = conversationFixture("u-batch-recovery", "恢复三份素材");
    const committed = { ...attachment, source: { artifactId: "committed", revisionId: "rev-committed" },
      facts: { ...attachment.facts, fileName: "已入库.mp4" } };
    const original = new File(["recording"], "待继续.wav", { type: "audio/wav" });
    const resumed = { ...attachment, source: { artifactId: "resumed", revisionId: "rev-resumed" },
      facts: { ...attachment.facts, fileName: original.name }, mimeType: "audio/wav" as const };
    const awaitingReceipt = { commandId: "cmd-committed", fileName: committed.facts.fileName,
      mimeType: committed.mimeType, sizeBytes: committed.facts.sizeBytes, digest: "a".repeat(64),
      rights: "owned_or_licensed" as const, expectedRevision: 1, createdAt: 1 };
    const awaitingFile = { ...awaitingReceipt, commandId: "cmd-incomplete", fileName: original.name, mimeType: original.type,
      sizeBytes: original.size, digest: await agentApi.hashFile(original), expectedRevision: 2 };
    saveDraft(a.id, { text: "合成这三份素材", targetArtifactId: null, targetRevisionId: null,
      uploads: [attachment], pendingUploads: [awaitingReceipt, awaitingFile] });
    const message = messageFixture({ id: "msg-batch-recovery", role: "user", text: "合成这三份素材", uploads: [attachment, committed, resumed] });
    const calls = installWorkbenchRoutes({ conversations: [a], onRequest: (url, call) => {
      if (url.endsWith(`/uploads/${awaitingReceipt.commandId}?digest=${awaitingReceipt.digest}`)) {
        return { status: 200, body: { conversation: { ...a, revision: 2 }, attachment: committed } };
      }
      if (url.endsWith(`/uploads/${awaitingFile.commandId}?digest=${awaitingFile.digest}`)) return { status: 404, body: { message: "尚未入库" } };
      if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: message.id, requestId: "req-batch" } };
      if (url.endsWith(`/messages/${message.id}`)) return { status: 200, body: message };
      return null;
    } });
    const upload = vi.spyOn(agentApi, "uploadFile").mockResolvedValue({ conversation: { ...a, revision: 3 }, attachment: resumed });
    renderAt(`/agent/${a.id}`);
    await waitFor(() => expect(loadDraft(a.id)?.uploads).toEqual([attachment, committed]));
    expect(upload).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    await userEvent.click(await screen.findByRole("button", { name: "选择原文件继续" }));
    fireEvent.change(screen.getByLabelText("选择原文件继续上传"), { target: { files: [original] } });
    await waitFor(() => expect(loadDraft(a.id)?.uploads).toEqual([attachment, committed, resumed]));
    expect(upload).toHaveBeenCalledOnce();
    expect(upload.mock.calls[0]![1].commandId).toBe(awaitingFile.commandId);
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    const sent = calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
    expect(sent.map(call => (call.body as MessageInput).uploads)).toEqual([[attachment.source, committed.source, resumed.source]]);
  });

  it.each([
    { count: 1, remove: false }, { count: 1, remove: true },
    { count: 3, remove: false }, { count: 3, remove: true },
  ])("整批先确认落盘后才算摘要：$count 份，是否移除一项 $remove", async ({ count, remove }) => {
    const a = conversationFixture("upload-hashing", "确认过的录音");
    const prompt = "保留我确认的录音";
    const message = messageFixture({ id: "msg-hash-intake", role: "user", text: prompt });
    const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
      if (call.method === "GET" && url.includes("/uploads/")) return { status: 404, body: { code: "NOT_FOUND", message: "尚未入库" } };
      if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: message.id, requestId: "req-hash-intake" } };
      if (url.endsWith(`/messages/${message.id}`)) return { status: 200, body: message };
      return null;
    } });
    const files = Array.from({ length: count }, (_, index) => new File([`wav-${index}`], `录音-${index}.wav`, { type: "audio/wav" }));
    const digests = await Promise.all(files.map(file => agentApi.hashFile(file)));
    let resolveHash!: (digest: string) => void;
    const delayed = new Promise<string>(resolve => { resolveHash = resolve; });
    const hashing = vi.spyOn(agentApi, "hashFile").mockImplementation(file => {
      expect(loadDraft(a.id)?.pendingUploads?.map(intent => intent.fileName)).toEqual(files.map(item => item.name));
      return count === 3 && file === files[0] ? Promise.resolve(digests[0]!) : delayed;
    });
    const uploaded: UploadAttachment[] = [];
    let holdFirstUpload = count === 3;
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation(async (_id, form, signal) => {
      // 阶段三流水化后首件算完摘要即开始发送（与次件摘要重叠）；这里挂起首件上传以复现刷新恢复。
      if (holdFirstUpload && form.file === files[0]) {
        holdFirstUpload = false;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      const n = files.findIndex(file => file.name === form.file.name);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(await agentApi.hashFile(form.file)).toBe(digests[n]);
      expect(loadDraft(a.id)?.pendingUploads?.find(intent => intent.commandId === form.commandId)?.digest).toBe(digests[n]);
      const audio = { ...attachment, source: { artifactId: `audio-${n}`, revisionId: `audio-rev-${n}` },
        mimeType: "audio/wav" as const, facts: { fileName: form.file.name, sizeBytes: form.file.size, rights: "owned_or_licensed" as const } };
      uploaded.push(audio);
      return { conversation: { ...a, revision: a.revision + n + 1 }, attachment: audio };
    });
    const firstPage = renderAt(`/agent/${a.id}`);
    await screen.findByRole("heading", { name: a.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: prompt } });
    fireEvent.change(screen.getByLabelText("选择本地素材"), { target: { files } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(hashing).toHaveBeenCalledTimes(count === 3 ? 2 : 1));
    if (count === 3) await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    const saved = loadDraft(a.id)!.pendingUploads!;
    expect(saved.map(intent => intent.digest)).toEqual(count === 3 ? [digests[0], undefined, undefined] : [undefined]);
    if (count !== 3) expect(upload).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    firstPage.unmount();
    await act(async () => resolveHash(digests.at(-1)!));
    hashing.mockRestore();
    upload.mockClear();

    renderAt(`/agent/${a.id}`);
    await screen.findByRole("heading", { name: a.title });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(prompt);
    const send = () => screen.getByRole("button", { name: /^发送$/ });
    const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
    const chip = (file: File) => screen.getByText(file.name, { exact: true }).closest("li")!;
    const assertBlocked = () => {
      expect(send()).toBeDisabled();
      fireEvent.click(send());
      fireEvent.keyDown(screen.getByRole("textbox", { name: "消息输入" }), { key: "Enter" });
      expect(sent()).toHaveLength(0);
    };
    await screen.findByText(files.at(-1)!.name, { exact: true });
    expect(within(screen.getByRole("list", { name: "待发送附件" })).getAllByRole("listitem")).toHaveLength(count);
    assertBlocked();
    const removed = remove ? (count === 3 ? 1 : 0) : -1;
    for (const [n, file] of files.entries()) {
      if (n === removed) {
        await userEvent.click(within(chip(file)).getByRole("button", { name: `移除 ${file.name}` }));
      } else {
        const hasDigest = count === 3 && n === 0;
        await userEvent.click(within(chip(file)).getByRole("button", { name: hasDigest ? "选择原文件继续" : "重新选择文件" }));
        fireEvent.change(screen.getByLabelText("选择原文件继续上传"), { target: { files: [file] } });
        if (!hasDigest) {
          expect(upload).toHaveBeenCalledTimes(uploaded.length);
          assertBlocked();
          await userEvent.click(within(chip(file)).getByRole("button", { name: "确认使用这个文件" }));
        }
        await waitFor(() => expect(loadDraft(a.id)?.uploads?.some(item => item.facts.fileName === file.name)).toBe(true));
        const commandId = upload.mock.calls.at(-1)![1].commandId;
        if (hasDigest) expect(commandId).toBe(saved[n]!.commandId);
        else expect(commandId).not.toBe(saved[n]!.commandId);
      }
      if (n < files.length - 1) assertBlocked();
    }
    expect(sent()).toHaveLength(0);
    expect(send()).toBeEnabled();
    await userEvent.click(send());
    const expected = files.flatMap((_, n) => n === removed ? [] : [{ artifactId: `audio-${n}`, revisionId: `audio-rev-${n}` }]);
    expect(sent()).toHaveLength(1);
    expect((sent()[0]!.body as MessageInput).uploads ?? []).toEqual(expected);
  });

  it("本地存储写不了确认批次时提示，并且不开始摘要或上传", async () => {
    const a = conversationFixture("upload-quota", "存储写入失败");
    installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) } });
    saveDraft(a.id, { text: "保留文字", targetArtifactId: null, targetRevisionId: null });
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.includes("upload-batch")) throw new DOMException("quota", "QuotaExceededError");
      write.call(this, key, value);
    });
    const hashing = vi.spyOn(agentApi, "hashFile");
    const upload = vi.spyOn(agentApi, "uploadFile");
    renderAt(`/agent/${a.id}`);
    await screen.findByRole("heading", { name: a.title });
    stage();
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    expect(await screen.findByText(/无法在此浏览器保存附件草稿/)).toBeVisible();
    expect(hashing).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "移除 实拍.mp4" }));
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留文字");
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  });

  it.each([false, true])("回执已读取选择、另一标签随后撤销：是否保留同批的其他选择 %s", keep => {
    const id = "late-receipt-draft", owner = "owner-one";
    const old = { commandId: "cmd-old", fileName: "声.wav", sizeBytes: 8, mimeType: "audio/wav", digest: "a".repeat(64),
      rights: "owned_or_licensed" as const, createdAt: 1 };
    const unrelated = { ...old, commandId: "cmd-keep", fileName: "保留.wav" };
    const pickedAgain = { ...old, commandId: "cmd-new", createdAt: 2 };
    const newerAttachment = { ...attachment, source: { artifactId: "new-source", revisionId: "new-revision" } };
    saveDraft(id, { text: "A 的旧文字", targetArtifactId: null, targetRevisionId: null }, owner);
    writeUploadBatch(id, keep ? [old, unrelated] : [old], owner);
    writeUploadBatch("other", [old], owner);
    writeUploadBatch(id, [old], "owner-two");
    const stale = loadDraft(id, owner)!;
    const writer = Storage.prototype.setItem;
    let interleaved = false;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (!interleaved && key.endsWith("/cmd-old/receipt")) {
        interleaved = true;
        retireUploadRecords(draftUploads(id, owner).filter(record => record.intent?.commandId === old.commandId));
        saveComposerDraft(id, { ...stale, text: "B 的新文字" }, owner);
        writeUploadBatch(id, [pickedAgain], owner);
        storeUploadReceipt(id, pickedAgain, newerAttachment, owner);
      }
      writer.call(this, key, value);
    });
    storeUploadReceipt(id, old, attachment, owner);
    expect(interleaved).toBe(true);
    expect(loadDraft(id, owner)).toMatchObject({ text: "B 的新文字", uploads: [newerAttachment] });
    saveComposerDraft(id, { ...stale, text: "A 延迟保存的文字" }, owner);
    expect(updateUploadIntent(id, { ...old, error: "晚到错误" }, owner)).toBe(false);
    expect(loadDraft(id, owner)?.uploads).toEqual([newerAttachment]);
    expect(loadDraft(id, owner)?.pendingUploads?.map(intent => intent.commandId) ?? []).toEqual(keep ? [unrelated.commandId] : []);
    expect(loadDraft("other", owner)?.pendingUploads).toEqual([old]);
    expect(loadDraft(id, "owner-two")?.pendingUploads).toEqual([old]);
  });

  it("新会话迁移后，旧草稿收到迟回执不能把已撤销的选择带回来", () => {
    const first = { commandId: "cmd-first", fileName: "最初.wav", sizeBytes: 8, mimeType: "audio/wav", digest: "a".repeat(64),
      rights: "owned_or_licensed" as const, createdAt: 1 };
    const second = { ...first, commandId: "cmd-second", fileName: "保留.wav" };
    writeUploadBatch("new", [first, second]);
    const old = draftUploads("new")[0]!;
    moveDraftUploads("new", "resulting-conversation");
    retireUploadRecords([old]);
    expect(storeUploadReceipt("new", first, attachment)).toBe(false);
    expect(storeUploadReceipt("resulting-conversation", first, attachment)).toBe(false);
    expect(draftUploads("new")).toEqual([]);
    expect(loadDraft("resulting-conversation")?.pendingUploads).toEqual([second]);
  });

  it.each([false, true])("另一个标签撤销后，即使没有 storage 通知，旧页也不会随消息带上附件，预约=%s", async armed => {
    const a = conversationFixture("tab-revoked-workbench", "另一个标签已移除");
    const message = messageFixture({ id: "msg-other-tab", role: "user", text: "只发文字" });
    const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
      if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: message.id, requestId: "req-tab-revoked" } };
      if (url.endsWith(`/messages/${message.id}`)) return { status: 200, body: message };
      return null;
    } });
    let resolveReply!: (receipt: UploadReceipt) => void;
    const reply = new Promise<UploadReceipt>(resolve => { resolveReply = resolve; });
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation(() => reply);
    saveDraft(a.id, { text: "只发文字", targetArtifactId: null, targetRevisionId: null });
    renderAt(`/agent/${a.id}`);
    await screen.findByRole("heading", { name: a.title });
    stage();
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    if (armed) await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    else await act(async () => resolveReply({ conversation: { ...a, revision: 2 }, attachment }));
    const beforeRemoval = draftUploads(a.id);
    expect(beforeRemoval).toHaveLength(1);
    retireUploadRecords(beforeRemoval);
    const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).map(call => call.body as MessageInput);
    if (armed) await act(async () => resolveReply({ conversation: { ...a, revision: 2 }, attachment }));
    else expect(screen.getByRole("list", { name: "待发送附件" })).toHaveTextContent("实拍.mp4");
    expect(sent()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(""));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.uploads).toBeUndefined();
    expect(loadDraft(a.id)?.uploads).toBeUndefined();
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "下一条独立消息");
    await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
    expect(sent().map(command => [command.text, command.uploads ?? []])).toEqual([["只发文字", []], ["下一条独立消息", []]]);
  });

  it("另一窗口在预约后确认同名不同内容的文件，旧窗口取消预约并保留两个选择", async () => {
    const a = conversationFixture("u-changed-reservation", "跨页追加附件");
    const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snapshotFixture(a) }, onRequest: (url, call) => {
      if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: "sent-two", requestId: "req-two" } };
      return null;
    } });
    let finish!: (receipt: UploadReceipt) => void;
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    renderAt(`/agent/${a.id}`);
    await screen.findByRole("heading", { name: a.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "读我确认的素材" } });
    stage();
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    const otherIntent = { commandId: "cmd-added-other", fileName: attachment.facts.fileName, mimeType: attachment.mimeType,
      sizeBytes: attachment.facts.sizeBytes, digest: "b".repeat(64), rights: "owned_or_licensed" as const, createdAt: Date.now() + 1 };
    const other = { ...attachment, source: { artifactId: "art-other", revisionId: "rev-other" }, blobId: "blob-other" };
    writeUploadBatch(a.id, [otherIntent]);
    storeUploadReceipt(a.id, otherIntent, other);
    // A 直到收到自己的回执前都不知情；最终组装仍必须比较完整身份集合。
    await act(async () => finish({ conversation: a, attachment }));
    const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
    expect(sent()).toHaveLength(0);
    expect(await screen.findByText(/素材选择已变更，自动发送已取消/)).toBeVisible();
    expect(loadDraft(a.id)?.uploads?.map(item => item.source)).toEqual([attachment.source, other.source]);
    for (const slot of [1,2]) {
      const name = `来源 ${slot} · ${attachment.facts.fileName}`;
      expect(screen.getByRole("button", { name: "查看附件 " + name })).toBeVisible();
      expect(screen.getByRole("button", { name: "移除 " + name })).toBeEnabled();
    }
    await userEvent.click(screen.getByRole("button", { name: /^发送$/ }));
    expect(sent().map(call => (call.body as MessageInput).uploads)).toEqual([[attachment.source, other.source]]);
  });

  it("新版认领旧格式后，d9ab8df 把原 pending 改写为 ready 也不能越过其撤销", () => {
    const draftId = "mixed-release";
    const intent = { commandId: "cmd-old", fileName: attachment.facts.fileName, sizeBytes: 6, mimeType: attachment.mimeType,
      rights: "owned_or_licensed" as const, createdAt: 1, digest: "a".repeat(64) };
    const independent = { ...attachment, source: { artifactId: "keep", revisionId: "rev-keep" } };
    const legacy = { text: "保留草稿", targetArtifactId: null, targetRevisionId: null };
    saveDraft(draftId, { ...legacy, uploads: [independent], pendingUploads: [intent] });
    saveDraft("other-conversation", { ...legacy, uploads: [attachment] });
    const seen = draftUploads(draftId);
    expect(sealObservedLegacyUploads(seen)).toBe(true);
    expect(loadDraft(draftId)?.pendingUploads).toEqual([intent]);
    retireUploadRecords(seen.filter(record => record.intent?.commandId === intent.commandId));
    // 这正是已打开的 d9ab8df 页面收到 201 后写回的形状，不再有旧 commandId。
    saveDraft(draftId, { ...legacy, uploads: [independent, attachment] });
    expect(loadDraft(draftId)?.uploads).toEqual([independent]);
    expect(loadDraft(draftId)?.pendingUploads).toBeUndefined();
    expect(storeUploadReceipt(draftId, intent, attachment)).toBe(false);
    const chosenAgain = { ...intent, commandId: "cmd-new", createdAt: 2 };
    const replacement = { ...attachment, source: { artifactId: "new-file", revisionId: "rev-new-file" } };
    writeUploadBatch(draftId, [chosenAgain]);
    storeUploadReceipt(draftId, chosenAgain, replacement);
    expect(loadDraft(draftId)?.uploads).toEqual([independent, replacement]);
    expect(loadDraft("other-conversation")?.uploads).toEqual([attachment]);
  });

  it("上传中可展示速率、慢代理提示并预约上传完成后自动发送；取消或失败会安全撤回预约", async () => {
    const a = conversationFixture("u-autosend", "大视频上传"), snap = snapshotFixture(a);
    const message = messageFixture({ id: "msg-auto", role: "user", text: "把这个视频里的水印去掉", uploads: [attachment] });
    const calls = installWorkbenchRoutes({ conversations: [a], snapshots: { [a.id]: snap }, onRequest: (url, call) => {
      if (url.endsWith("/messages") && call.method === "POST") return { status: 202, body: { messageId: message.id, requestId: "req-auto" } };
      if (url.endsWith("/messages/msg-auto")) return { status: 200, body: message };
      return null;
    } });
    let reply!: (receipt: UploadReceipt) => void;
    let notifyProgress!: (fraction: number, metrics?: { loadedBytes: number; totalBytes: number; bytesPerSecond: number | null }) => void;
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation((_id, _form, _signal, onProgress) => {
      notifyProgress = onProgress;
      return new Promise(resolve => { reply = resolve; });
    });
    const bigFile = new File(["x"], "谷歌_Antigravity___swarm.mp4", { type: "video/mp4" });
    Object.defineProperty(bigFile, "size", { value: 100 * 1024 * 1024 });

    renderAt("/agent/u-autosend");
    await screen.findByRole("heading", { name: a.title });
    const composer = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.drop(composer, { dataTransfer: { files: [bigFile] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));

    // 上报 28% 低速进度（模拟系统代理绕路），应展示字节数、速率和直连提示。
    const realNow = Date.now;
    const baseNow = realNow();
    vi.spyOn(Date, "now").mockReturnValue(baseNow + 10_000);
    try {
      act(() => notifyProgress(0.28, { loadedBytes: 28 * 1024 * 1024, totalBytes: 100 * 1024 * 1024, bytesPerSecond: 68 * 1024 }));
      expect(screen.getByText(/正在上传 28%.*68 KB\/s/)).toBeVisible();
      expect(screen.getByText(/上传速度偏慢.*直连规则/)).toBeVisible();
    } finally {
      vi.spyOn(Date, "now").mockRestore();
    }

    // 上传中输入文字并按 Enter 预约自动发送，上传结束前不应发出请求。
    await userEvent.type(composer, "把这个视频里的水印去掉");
    const autoSendBtn = screen.getByRole("button", { name: "上传完成后自动发送" });
    expect(autoSendBtn).toBeEnabled();
    await userEvent.click(autoSendBtn);
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
    expect(calls.some(call => call.method === "POST" && call.url.endsWith("/messages"))).toBe(false);

    // 上传完成后自动带文本和附件发送。
    await act(async () => reply({ conversation: { ...a, revision: 2 }, attachment }));
    await waitFor(() => {
      const sent = calls.find(call => call.method === "POST" && call.url.endsWith("/messages"));
      expect(sent?.body).toMatchObject({ mode: "new", text: "把这个视频里的水印去掉", uploads: [attachment.source] });
    });

    // 安全验证：上传失败时自动撤回预约，绝不丢掉附件只发纯文字，且允许一键移除失败文件并清理服务端分片会话。
    const cancelSpy = vi.spyOn(agentApi, "cancelUploadSession").mockImplementation(() => {});
    let failUpload!: (err: Error) => void;
    upload.mockImplementationOnce((_id, _form, _signal, onProgress) => {
      onProgress(0.25, { loadedBytes: 4 * 1024 * 1024, totalBytes: 16 * 1024 * 1024, bytesPerSecond: null, uploadId: "d".repeat(32) });
      return new Promise((_resolve, reject) => { failUpload = reject; });
    });
    fireEvent.drop(composer, { dataTransfer: { files: [new File(["y"], "retry.mp4", { type: "video/mp4" })] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await userEvent.type(composer, "这段需要附件");
    await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
    await act(async () => failUpload(new Error("分片上传长时间无进展")));
    await screen.findByText("分片上传长时间无进展");
    expect(screen.queryByText("已预约：素材上传完成后自动发送本条消息。")).toBeNull();
    expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "移除失败文件" }));
    expect(cancelSpy).toHaveBeenCalledWith(a.id, "d".repeat(32));
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  });

  it.each(["预约", "普通", "预约后断线", "预约后离页", "取消预约后手动发送"] as const)("消息首字使用本页有效的点击时间 · %s", async scenario => {
    const conversation = conversationFixture("conv-upload-time", "附件等待计时");
    const other = conversationFixture("conv-upload-time-away", "另一条对话");
    const requestId = "req-upload-time";
    const user = messageFixture({ id: "msg-upload-time", role: "user", requestId, text: "请看素材", state: "running" });
    const snapshot = snapshotFixture(conversation);
    let finishUpload!: (receipt: UploadReceipt) => void;
    let acknowledge!: () => void;
    let now = 100;
    let postedAt: number | undefined;
    const upload = vi.spyOn(agentApi, "uploadFile").mockImplementation(() => new Promise(resolve => { finishUpload = resolve; }));
    const calls = installWorkbenchRoutes({ conversations: [conversation, other], snapshots: { [conversation.id]: snapshot }, onRequest: async (url, call) => {
      if (call.method === "POST" && url.endsWith(`/${conversation.id}/messages`)) {
        postedAt = now;
        await new Promise<void>(resolve => { acknowledge = resolve; });
        return { status: 202, body: { requestId, messageId: user.id, state: "running", replayed: false } };
      }
      if (url.endsWith(`/messages/${user.id}`)) return { status: 200, body: user };
      return null;
    } });
    const reports = () => calls.filter(call => call.url.endsWith(`/${requestId}/client-timing`));
    const activeStream = () => FakeEventSource.instances.find(stream => !stream.closed)!;
    const visit = async (title: string) => {
      fireEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
      fireEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: title }));
      await screen.findByRole("heading", { name: title });
    };
    renderAt(`/agent/${conversation.id}`);
    await screen.findByRole("heading", { name: conversation.title });
    const composer = screen.getByRole("textbox", { name: "消息输入" });
    if (scenario !== "普通") {
      stage();
      await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    }
    fireEvent.change(composer, { target: { value: user.text } });
    activeStream().emit("open", {});
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      fireEvent.click(screen.getByRole("button", { name: scenario === "普通" ? "发送" : "上传完成后自动发送" }));
      if (scenario !== "普通") {
        expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
        expect(postedAt).toBeUndefined();
        if (scenario === "预约后断线") {
          const original = activeStream();
          await act(async () => original.onerror?.());
          await waitFor(() => expect(activeStream()).toBeDefined());
          expect(activeStream()).not.toBe(original);
          activeStream().emit("open", {});
        }
        if (scenario === "预约后离页") {
          await visit(other.title);
          await visit(conversation.title);
        }
        if (scenario === "取消预约后手动发送") fireEvent.click(screen.getByRole("button", { name: "取消自动发送" }));
        now = 940;
        await act(async () => finishUpload({ conversation: { ...conversation, revision: 2 }, attachment }));
        // 阶段 3B 安全禁代发红线：离页切换会话与主动取消预约均自动解除代发、保留原草稿，需用户手动确认发送。
        if (scenario === "取消预约后手动发送" || scenario === "预约后离页") {
          expect(postedAt).toBeUndefined();
          expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(user.text);
          fireEvent.click(screen.getByRole("button", { name: "发送" }));
        }
        expect(calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))?.body).toMatchObject({ uploads: [attachment.source] });
      }
      expect(postedAt).toBe(now);
      now += 10;
      await act(async () => acknowledge());
      await screen.findByText(user.text);
      now += 220;
      activeStream().emit("text.delta", { requestId, messageId: "msg-upload-reply", sequence: 0, text: "收" });
      await screen.findByText("收");
      await waitFor(() => expect(reports()).toHaveLength(1));
      const timing = reports()[0]!.body as ClientFirstDisplayTiming;
      if (scenario === "预约后断线") {
        expect(timing).toMatchObject({ source: "reconnected", clientTtftMs: null, submitToAckMs: null, ackToFirstDeltaMs: null });
        expect(timing).not.toHaveProperty("attachmentWaitMs");
      } else {
        expect(timing).toMatchObject({ source: "submitted", clientTtftMs: now - (scenario === "取消预约后手动发送" || scenario === "预约后离页" ? 940 : 100),
          submitToAckMs: 10, ackToFirstDeltaMs: 220 });
        if (scenario === "预约") expect(timing).toHaveProperty("attachmentWaitMs", 840);
        else expect(timing).not.toHaveProperty("attachmentWaitMs");
      }
    } finally { clock.mockRestore(); }
  });

  it("首帧和角色取自绑定的 v1，尾帧与上游生成如实展示，编辑中 v3 不替换缩略图", async () => {
    const f = productionFixture(conversationFixture("i2v", "图片参考"));
    const source = { kind: "artifact_revision" as const, artifactId: "art-board", revisionId: "rev-1", digest: "a".repeat(64) };
    const video = f.spec.operations[0]!;
    if (video.kind !== "video") throw new Error("视频提案夹具无效");
    const image = { ...video, operationId: "op-image", kind: "image" as const, outputSlot: "image", parameters: { aspectRatio: "16:9", resolution: "1K" } } as const;
    const spec: ProductionSpec = { workId: "work-b", title: "分镜动起来", type: "paid_production", purpose: "production", scope: "片段",
      requestSource: { requestId: "req-1", messageId: "msg-1" }, inputSources: [source], reviewInputs: [{ groupId: "g", itemId: "i", source, confirmationId: "confirm" }], maxSpend: f.spec.maxSpend, finalOutput: f.spec.finalOutput,
      operations: [image, { ...video, inputs: [source, { kind: "blob", blobId: "blob-tail", digest: source.digest }],
        parameters: { ...video.parameters, firstFrameSlot: 0, lastFrameSlot: 1 } },
        { ...video, operationId: "op-reference", inputs: [{ kind: "operation_output", producerOperationId: image.operationId, outputSlot: "image" }, source],
          parameters: { ...video.parameters, referenceImageSlots: [0, 1] } }] };
    const revision: ArtifactRevision = { ...REVISION_FIXTURE, artifactId: source.artifactId, content: { format: "media", blobId: "frozen-board", mimeType: "image/png", durationMs: null } };
    const head = artifactFixture(source.artifactId, "当前角色设定", "rev-3", 3);
    const works: Work[] = [{ id: "work-b", title: "角色测试", revision: 1, createdAt: head.updatedAt, updatedAt: head.updatedAt,
      reviewGroups: [{ id: "g", title: "角色组", revision: 1, nextIntent: null, items: [{ id: "i", role: "character", label: "分镜 2", required: true,
        draft: { ...source, revisionId: "rev-3" }, approved: source, finalizedSource: null, confirmationId: "confirm", approvedAt: head.updatedAt }] }] }];
    const open = vi.fn();
    render(<ProposalCard proposal={{ ...f.proposal, spec }} artifacts={[head]} revisions={{ "art-board:rev-1": revision }} works={works} onOpen={open} />);
    const first = screen.getByRole("button", { name: "首帧参考：分镜 2 · v1" });
    expect(first.querySelector("img")).toHaveAttribute("src", "/api/agent/v1/blobs/frozen-board/content");
    expect(screen.getByRole("button", { name: "角色参考：分镜 2 · v1" })).toBeVisible();
    const anchors = screen.getByLabelText("镜头 1 参考图");
    expect(anchors).toHaveTextContent("尾帧参考：保留 · 已有素材 1");
    expect(anchors.querySelector('img[src="/api/agent/v1/blobs/blob-tail/content"]')).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "镜头 2 参考图" })).toHaveTextContent("参考图：本次图片产出");
    await userEvent.click(first);
    expect(open).toHaveBeenCalledExactlyOnceWith(source.artifactId, source.revisionId);
  });

  it("回归1：/agent 新页多件确认并预约后切到会话，不误清预约、不误发回执核对，SSE 断连重连后全件入库仅发一次", async () => {
    const created = conversationFixture("conv-welcome-multi", "新页多件预约");
    let currentRev = 1;
    const files = [
      new File(["clip-1"], "clip-1.mp4", { type: "video/mp4" }),
      new File(["clip-2"], "clip-2.mp4", { type: "video/mp4" }),
      new File(["clip-3"], "clip-3.mp4", { type: "video/mp4" }),
    ];
    const attachmentsByName = new Map<string, UploadAttachment>(files.map((file, index) => [
      file.name,
      {
        ...attachment,
        source: { artifactId: `art-m-${index + 1}`, revisionId: `rev-m-${index + 1}` },
        blobId: `blob-m-${index + 1}`,
        facts: { ...attachment.facts, fileName: file.name, sizeBytes: file.size },
      },
    ]));
    const calls = installWorkbenchRoutes({
      conversations: [],
      snapshots: { [created.id]: snapshotFixture(created) },
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith(`/conversations/${created.id}`)) {
          return { status: 200, body: { ...created, revision: currentRev } };
        }
        if (call.method === "GET" && url.includes(`/conversations/${created.id}/uploads/`)) {
          return { status: 404, body: { code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null } };
        }
        if (call.method === "POST" && url.endsWith("/messages")) {
          return { status: 202, body: { messageId: "msg-multi-1", requestId: "req-multi-1", state: "running", replayed: false } };
        }
        if (call.method === "GET" && url.endsWith("/messages/msg-multi-1")) {
          return { status: 200, body: messageFixture({ id: "msg-multi-1", role: "user", text: "帮我自动成片", uploads: [...attachmentsByName.values()] }) };
        }
        return null;
      },
    });
    let resolveCreate!: () => void;
    vi.spyOn(agentApi, "createConversation").mockImplementation(() => new Promise(resolve => {
      resolveCreate = () => resolve(created);
    }));
    const uploadResolvers = new Map<string, () => void>();
    vi.spyOn(agentApi, "uploadFile").mockImplementation((_id, form) => new Promise(resolve => {
      uploadResolvers.set(form.file.name, () => {
        currentRev += 1;
        resolve({ conversation: { ...created, revision: currentRev }, attachment: attachmentsByName.get(form.file.name)! });
      });
    }));

    renderAt("/agent");
    const composer = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent.drop(composer, { dataTransfer: { files } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }, { timeout: 4000 }));
    await waitFor(() => expect(resolveCreate).toBeTypeOf("function"));

    // 建会话回执未到时输入要求并预约「传完发」。
    fireEvent.change(composer, { target: { value: "帮我自动成片" } });
    await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

    // 建会话完成：/agent -> /agent/:id 切换期间各文件仍在异步上传，不得误清预约或触发无效 GET /uploads。
    await act(async () => resolveCreate());
    await waitFor(() => expect(uploadResolvers.has("clip-1.mp4")).toBe(true));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
    expect(calls.filter(call => call.method === "GET" && call.url.includes("/uploads/"))).toEqual([]);

    // 第 1 件完成 -> SSE 断连并重连 -> 第 2、3 件依次完成 -> 自动仅发 1 次且带齐 3 件附件。
    await act(async () => uploadResolvers.get("clip-1.mp4")!());
    await waitFor(() => expect(uploadResolvers.has("clip-2.mp4")).toBe(true));
    const stream = FakeEventSource.instances.find(item => !item.closed);
    if (stream) {
      await act(async () => stream.onerror?.());
      await waitFor(() => expect(FakeEventSource.instances.some(item => !item.closed && item !== stream)).toBe(true));
    }
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();
    await act(async () => uploadResolvers.get("clip-2.mp4")!());
    await waitFor(() => expect(uploadResolvers.has("clip-3.mp4")).toBe(true));
    await act(async () => uploadResolvers.get("clip-3.mp4")!());

    const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]!.body).toMatchObject({
      mode: "new",
      text: "帮我自动成片",
      uploads: [...attachmentsByName.values()].map(item => item.source),
    });
  });

  it("回归2：/agent 多件上传（头件成功后粘贴628字预约、SSE 断连重连、末件分片 /complete 已201但浏览器失联）先原命令只读对账恢复并仅发一次", async () => {
    resetUploadNetworkProfile();
    const originalXhr = globalThis.XMLHttpRequest;
    const created = conversationFixture("conv-prod-lost-complete", "多件末件失联恢复");
    let currentRev = 1;
    const prompt628 = "请把这批素材按节奏剪成一支完整成片。".repeat(36).slice(0, 628);
    expect(prompt628).toHaveLength(628);
    const small1 = new File([new Uint8Array(1024)], "item-1.mp4", { type: "video/mp4" });
    const small2 = new File([new Uint8Array(2048)], "item-2.mp4", { type: "video/mp4" });
    const bigLast = new File([new Uint8Array(5 * 1024 * 1024)], "item-last-64m.mp4", { type: "video/mp4" });
    const uploadId = "a".repeat(32);
    const chunkSize = 4 * 1024 * 1024;
    const committedReceipts = new Map<string, { digest?: string; receipt: UploadReceipt }>();
    const putChunks: string[] = [];
    let networkBlip = false;
    let releaseSmall2!: () => void;
    const small2Gate = new Promise<void>(resolve => { releaseSmall2 = resolve; });
    let markSmall1Done!: () => void;
    const small1Done = new Promise<void>(resolve => { markSmall1Done = resolve; });
    let markCompleteLost!: () => void;
    const completeLost = new Promise<void>(resolve => { markCompleteLost = resolve; });

    const makeReceipt = (fileName: string, sizeBytes: number, idx: number): UploadReceipt => {
      currentRev += 1;
      return {
        conversation: { ...created, revision: currentRev },
        attachment: {
          ...attachment,
          source: { artifactId: `art-p-${idx}`, revisionId: `rev-p-${idx}` },
          blobId: `blob-p-${idx}`,
          facts: { ...attachment.facts, fileName, sizeBytes },
        },
      };
    };

    try {
      const calls = installWorkbenchRoutes({
        conversations: [],
        snapshots: { [created.id]: snapshotFixture(created) },
        onCreate: () => ({ status: 201, body: created }),
        onRequest: (url, call) => {
          if (call.method === "GET" && url.endsWith(`/conversations/${created.id}`)) {
            return { status: 200, body: { ...created, revision: currentRev } };
          }
          if (call.method === "POST" && url.endsWith(`/conversations/${created.id}/upload-sessions`)) {
            if (networkBlip) throw new TypeError("Failed to fetch");
            return { status: 201, body: { uploadId, chunkSize, totalChunks: 2, uploadedChunks: [] } };
          }
          if (call.method === "POST" && url.endsWith(`/upload-sessions/${uploadId}/complete`)) {
            const body = call.body as { commandId: string; digest: string };
            if (!committedReceipts.has(body.commandId)) {
              // 服务端已 201 入库，但恰逢网络瞬断浏览器未读到 /complete 应答。
              committedReceipts.set(body.commandId, { digest: body.digest, receipt: makeReceipt(bigLast.name, bigLast.size, 3) });
              networkBlip = true;
              markCompleteLost();
            }
            if (networkBlip) throw new TypeError("Failed to fetch");
            return { status: 201, body: committedReceipts.get(body.commandId)!.receipt };
          }
          const receiptMatch = /\/conversations\/[^/]+\/uploads\/([^/?]+)\?digest=([a-f0-9]{64})$/.exec(url);
          if (call.method === "GET" && receiptMatch) {
            if (networkBlip) throw new TypeError("Failed to fetch");
            const found = committedReceipts.get(decodeURIComponent(receiptMatch[1]!));
            if (found && (!found.digest || found.digest === receiptMatch[2])) {
              return { status: 200, body: found.receipt };
            }
            return { status: 404, body: { code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null } };
          }
          if (call.method === "POST" && url.endsWith("/messages")) {
            return { status: 202, body: { messageId: "msg-prod-ok", requestId: "req-prod-ok", state: "running", replayed: false } };
          }
          if (call.method === "GET" && url.endsWith("/messages/msg-prod-ok")) {
            return { status: 200, body: messageFixture({ id: "msg-prod-ok", role: "user", text: prompt628 }) };
          }
          return null;
        },
      });

      class ProdSimXhr {
        status = 0;
        response: unknown = null;
        responseType = "";
        upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
        onload?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        onloadend?: () => void;
        private method = "";
        private url = "";
        open(method: string, url: string) { this.method = method; this.url = url; }
        setRequestHeader() {}
        abort() { this.onabort?.(); this.onloadend?.(); }
        async send(body: FormData | Blob) {
          if (this.method === "POST" && this.url.endsWith("/uploads")) {
            const form = body as FormData;
            const file = form.get("file") as File;
            const commandId = String(form.get("commandId"));
            if (file.name === small2.name) await small2Gate;
            const idx = file.name === small1.name ? 1 : 2;
            const receipt = makeReceipt(file.name, file.size, idx);
            committedReceipts.set(commandId, { receipt });
            this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
            this.upload.onload?.();
            this.status = 201;
            this.response = receipt;
            this.onload?.();
            this.onloadend?.();
            if (file.name === small1.name) markSmall1Done();
            return;
          }
          if (this.method === "PUT" && this.url.includes("/chunks/")) {
            putChunks.push(this.url);
            const blob = body as Blob;
            const chunkIndex = Number(this.url.split("/").at(-1));
            queueMicrotask(() => {
              this.upload.onprogress?.({ lengthComputable: true, loaded: blob.size, total: blob.size });
              this.upload.onload?.();
              this.status = 200;
              this.response = { uploadId, chunkIndex, sizeBytes: blob.size };
              this.onload?.();
              this.onloadend?.();
            });
          }
        }
      }
      globalThis.XMLHttpRequest = ProdSimXhr as unknown as typeof XMLHttpRequest;

      renderAt("/agent");
      const composer = await screen.findByRole("textbox", { name: "消息输入" });
      fireEvent.drop(composer, { dataTransfer: { files: [small1, small2, bigLast] } });
      await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }, { timeout: 4000 }));
      await small1Done;

      // 头件成功后（即使路由切换刚完成或尚在过渡帧）粘贴 628 字并预约「传完发」。
      fireEvent.change(composer, { target: { value: prompt628 } });
      await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
      expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

      // SSE 期间发生断开重连，第 2 件继续成功。
      const stream = FakeEventSource.instances.find(item => !item.closed);
      if (stream) {
        await act(async () => stream.onerror?.());
        await waitFor(() => expect(FakeEventSource.instances.some(item => !item.closed && item !== stream)).toBe(true));
      }
      releaseSmall2();

      // 等待末件 /complete 服务端已 201 但浏览器遭遇瞬断丢回执，随后模拟网络恢复（如 online / snapshot 200）。
      await completeLost;
      await new Promise(resolve => setTimeout(resolve, 60));
      networkBlip = false;
      act(() => window.dispatchEvent(new Event("online")));

      const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
      await waitFor(() => expect(sent()).toHaveLength(1), { timeout: 6000 });
      // 只读对账恢复末件回执，0 重复分片，且消息带齐全部 3 件附件和 628 字要求。
      expect(calls.some(call => call.method === "GET" && call.url.includes(`/conversations/${created.id}/uploads/`))).toBe(true);
      expect(putChunks).toHaveLength(2);
      expect(sent()[0]!.body).toMatchObject({
        mode: "new",
        text: prompt628,
        uploads: [
          { artifactId: "art-p-1", revisionId: "rev-p-1" },
          { artifactId: "art-p-2", revisionId: "rev-p-2" },
          { artifactId: "art-p-3", revisionId: "rev-p-3" },
        ],
      });
    } finally {
      releaseSmall2();
      globalThis.XMLHttpRequest = originalXhr;
      resetUploadNetworkProfile();
    }
  }, 15000);

  it("回归3：单文件（<=4 MiB）服务端已 201 入库但浏览器丢失回执，先原命令只读对账恢复（0 重传）并继续自动发送", async () => {
    const originalXhr = globalThis.XMLHttpRequest;
    const conv = conversationFixture("conv-small-lost", "单文件失回执恢复");
    let currentRev = 1;
    const file1 = new File([new Uint8Array(1024)], "small-lost.mp4", { type: "video/mp4" });
    const file2 = new File([new Uint8Array(2048)], "small-ok.mp4", { type: "video/mp4" });
    const committedReceipts = new Map<string, UploadReceipt>();
    let postUploadCount = 0;
    let releaseFile2!: () => void;
    const file2Gate = new Promise<void>(resolve => { releaseFile2 = resolve; });
    let markFile1Started!: () => void;
    const file1Started = new Promise<void>(resolve => { markFile1Started = resolve; });
    let finishFile1Drop!: () => void;
    const file1DropGate = new Promise<void>(resolve => { finishFile1Drop = resolve; });

    try {
      const calls = installWorkbenchRoutes({
        conversations: [conv],
        snapshots: { [conv.id]: snapshotFixture(conv) },
        onRequest: (url, call) => {
          if (call.method === "GET" && url.endsWith(`/conversations/${conv.id}`)) {
            return { status: 200, body: { ...conv, revision: currentRev } };
          }
          const receiptMatch = /\/conversations\/[^/]+\/uploads\/([^/?]+)\?digest=([a-f0-9]{64})$/.exec(url);
          if (call.method === "GET" && receiptMatch) {
            const receipt = committedReceipts.get(decodeURIComponent(receiptMatch[1]!));
            if (receipt) return { status: 200, body: receipt };
            return { status: 404, body: { code: "NOT_FOUND", message: "尚未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null } };
          }
          if (call.method === "POST" && url.endsWith("/messages")) {
            return { status: 202, body: { messageId: "msg-small-both", requestId: "req-small-both", state: "running", replayed: false } };
          }
          if (call.method === "GET" && url.endsWith("/messages/msg-small-both")) {
            return { status: 200, body: messageFixture({ id: "msg-small-both", role: "user", text: "两件一起发" }) };
          }
          return null;
        },
      });

      class SmallLostReceiptXhr {
        status = 0;
        response: unknown = null;
        responseType = "";
        upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
        onload?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        onloadend?: () => void;
        open() {}
        setRequestHeader() {}
        abort() { this.onabort?.(); this.onloadend?.(); }
        async send(body: FormData) {
          postUploadCount += 1;
          const file = body.get("file") as File;
          const commandId = String(body.get("commandId"));
          if (file.name === file1.name) {
            markFile1Started();
            await file1DropGate;
            currentRev += 1;
            committedReceipts.set(commandId, {
              conversation: { ...conv, revision: currentRev },
              attachment: { ...attachment, source: { artifactId: "art-s1", revisionId: "rev-s1" }, blobId: "blob-s1", facts: { ...attachment.facts, fileName: file.name, sizeBytes: file.size } },
            });
            // 服务端已 201 入库，但客户端在 upload.onload 后遭遇连接断开丢回执。
            this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
            this.upload.onload?.();
            this.onerror?.();
            this.onloadend?.();
            return;
          }
          await file2Gate;
          currentRev += 1;
          const receipt: UploadReceipt = {
            conversation: { ...conv, revision: currentRev },
            attachment: { ...attachment, source: { artifactId: "art-s2", revisionId: "rev-s2" }, blobId: "blob-s2", facts: { ...attachment.facts, fileName: file.name, sizeBytes: file.size } },
          };
          committedReceipts.set(commandId, receipt);
          this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
          this.upload.onload?.();
          this.status = 201;
          this.response = receipt;
          this.onload?.();
          this.onloadend?.();
        }
      }
      globalThis.XMLHttpRequest = SmallLostReceiptXhr as unknown as typeof XMLHttpRequest;

      renderAt(`/agent/${conv.id}`);
      await screen.findByRole("heading", { name: conv.title });
      const composer = screen.getByRole("textbox", { name: "消息输入" });
      fireEvent.drop(composer, { dataTransfer: { files: [file1, file2] } });
      await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }, { timeout: 4000 }));
      await file1Started;
      fireEvent.change(composer, { target: { value: "两件一起发" } });
      await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
      expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

      finishFile1Drop();
      releaseFile2();

      const sent = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"));
      await waitFor(() => expect(sent()).toHaveLength(1), { timeout: 5000 });
      expect(postUploadCount).toBe(2); // 第 1 件 0 重传正文，靠原命令只读 GET /uploads 对账恢复！
      expect(calls.some(call => call.method === "GET" && call.url.includes(`/conversations/${conv.id}/uploads/`))).toBe(true);
      expect(sent()[0]!.body).toMatchObject({
        mode: "new",
        text: "两件一起发",
        uploads: [
          { artifactId: "art-s1", revisionId: "rev-s1" },
          { artifactId: "art-s2", revisionId: "rev-s2" },
        ],
      });
    } finally {
      finishFile1Drop();
      releaseFile2();
      globalThis.XMLHttpRequest = originalXhr;
    }
  });

  it("回归4a：不可恢复失败取消预约不得静默，且绝不漏件自动发送", async () => {
    const convA = conversationFixture("conv-fail-notice", "失败反馈测试");
    const callsA = installWorkbenchRoutes({
      conversations: [convA],
      snapshots: { [convA.id]: snapshotFixture(convA) },
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith(`/conversations/${convA.id}`)) return { status: 200, body: convA };
        if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: "m-x", requestId: "r-x" } };
        return null;
      },
    });
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (receipt: UploadReceipt) => void;
    vi.spyOn(agentApi, "uploadFile")
      .mockImplementationOnce(() => new Promise((_r, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }));

    const viewA = renderAt(`/agent/${convA.id}`);
    await screen.findByRole("heading", { name: convA.title });
    const composerA = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.drop(composerA, {
      dataTransfer: { files: [new File(["bad"], "bad.mp4", { type: "video/mp4" }), new File(["good"], "good.mp4", { type: "video/mp4" })] },
    });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }, { timeout: 4000 }));
    await waitFor(() => expect(rejectFirst).toBeTypeOf("function"));
    fireEvent.change(composerA, { target: { value: "缺件绝不能发" } });
    await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

    await act(async () => rejectFirst(new AgentApiError({
      code: "INVALID_INPUT", message: "素材文件已损坏", requestId: "r-400", retryAction: "none", currentRevisionId: null, status: 400,
    })));
    await waitFor(() => expect(resolveSecond).toBeTypeOf("function"));
    await act(async () => resolveSecond({ conversation: { ...convA, revision: 2 }, attachment }));

    expect(screen.queryByText("已预约：素材上传完成后自动发送本条消息。")).toBeNull();
    // 预约取消不得静默：必须向用户明确提示自动发送已取消及恢复方式。
    expect(screen.getByRole("alert")).toHaveTextContent(/自动发送已取消/);
    expect(callsA.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(0);
    viewA.unmount();
  });

  it("回归4b：授权过期（401）后即使末件回执晚到，绝不自动发送", async () => {
    const convB = conversationFixture("conv-auth-401", "授权过期禁发");
    const callsB = installWorkbenchRoutes({
      conversations: [convB],
      snapshots: { [convB.id]: snapshotFixture(convB) },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: "m-401", requestId: "r-401" } };
        return null;
      },
    });
    let resolveAuthUpload!: (receipt: UploadReceipt) => void;
    vi.spyOn(agentApi, "uploadFile").mockImplementationOnce(() => new Promise(resolve => { resolveAuthUpload = resolve; }));
    const viewB = renderAt(`/agent/${convB.id}`);
    await screen.findByRole("heading", { name: convB.title });
    const composerB = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.drop(composerB, { dataTransfer: { files: [new File(["ok"], "clip.mp4", { type: "video/mp4" })] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }, { timeout: 4000 }));
    await waitFor(() => expect(resolveAuthUpload).toBeTypeOf("function"));
    fireEvent.change(composerB, { target: { value: "过期后不准自动发" } });
    await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${convB.id}/snapshot`, 401));
    await act(async () => resolveAuthUpload({ conversation: { ...convB, revision: 2 }, attachment }));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(callsB.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(0);
    viewB.unmount();
  });

  it("回归4c：退出登录在途时末件完成，绝不自动发送", async () => {
    const convC = conversationFixture("conv-logout", "退出登录禁发");
    const callsC = installWorkbenchRoutes({
      conversations: [convC],
      snapshots: { [convC.id]: snapshotFixture(convC) },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { messageId: "m-out", requestId: "r-out" } };
        return null;
      },
    });
    let resolveLogoutUpload!: (receipt: UploadReceipt) => void;
    vi.spyOn(agentApi, "uploadFile").mockImplementationOnce(() => new Promise(resolve => { resolveLogoutUpload = resolve; }));
    let finishLogout!: () => void;
    const onLogout = vi.fn(() => new Promise<void>(resolve => { finishLogout = resolve; }));
    const viewC = render(
      <MemoryRouter initialEntries={[`/agent/${convC.id}`]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench onLogout={onLogout} />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: convC.title });
    const composerC = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.drop(composerC, { dataTransfer: { files: [new File(["ok"], "clip2.mp4", { type: "video/mp4" })] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }, { timeout: 4000 }));
    await waitFor(() => expect(resolveLogoutUpload).toBeTypeOf("function"));
    fireEvent.change(composerC, { target: { value: "退出时不准自动发" } });
    await userEvent.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "打开个人设置" }));
    await act(async () => { await vi.dynamicImportSettled(); });
    await userEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
    await act(async () => resolveLogoutUpload({ conversation: { ...convC, revision: 2 }, attachment }));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(callsC.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(0);
    finishLogout();
    viewC.unmount();
  });
});

it.each(["models", "services", "skills", "team"])("创作者从管理深链 %s 回到自己的资料且不触发管理请求", async page => {
  const calls = installWorkbenchRoutes({ conversations: [], onRequest: url => url.endsWith("/bootstrap")
    ? { status: 200, body: { ...BOOTSTRAP, accountRole: "creator" } } : null });
  renderAt("/agent?page=" + page);
  await screen.findByRole("heading", { name: "用户页" });
  expect(await screen.findByRole("textbox", { name: "显示名称" })).toBeVisible();
  for (const name of ["打开模型配置", "打开免费服务", "打开 Skill 管理", "成员与预算", "模型配置", "Skill 管理"]) expect(screen.queryByRole("button", { name })).toBeNull();
  expect(calls.filter(call => call.url.includes("/settings/"))).toHaveLength(0);
});

it("UIUX-06 窄窗抽屉收起期间的新回复点亮未读：暗栏圆点与顶栏入口一键回到对话", async () => {
  const conv = conversationFixture("conv-unread", "未读提示");
  const work: Work = { id: "work-u", title: "城市动画", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    reviewGroups: [{ id: "grp-u", title: "脚本与内容", revision: 1, nextIntent: null, items: [] }] };
  const snapshot = { ...snapshotFixture(conv), works: [work] };
  const messages: Record<string, Message> = {};
  installWorkbenchRoutes({ conversations: [conv], snapshots: { "conv-unread": snapshot }, onRequest: url => {
    const match = /\/messages\/([^/?]+)$/.exec(url);
    if (match && messages[match[1]!]) return { status: 200, body: messages[match[1]!] };
    return null;
  } });
  // DECISION-05 视口基线 1440×900；本用例显式落到 960px 窄窗档：作品模式即抽屉收起态，顶栏常驻「对话」入口。
  vi.stubGlobal("innerWidth", 960);
  renderAt("/agent/conv-unread");
  const openChat = await screen.findByRole("button", { name: "对话" });
  expect(document.querySelector(".agent-root")!.hasAttribute("data-chat-drawer")).toBe(false);
  const source = () => FakeEventSource.instances.find(item => !item.closed)!;
  await waitFor(() => expect(source()).toBeDefined());
  // 用户自己的回显不点亮未读。
  messages["msg-echo"] = messageFixture({ id: "msg-echo", role: "user", text: "尽快给我初剪" });
  source().emit("business", { eventId: "echo", kind: "message.changed", entityId: "msg-echo", entityVersion: 1 });
  await screen.findByText("尽快给我初剪");
  expect(screen.queryAllByRole("button", { name: "展开对话（有新回复）" })).toHaveLength(0);
  // Frame 的新回复同时点亮暗栏圆点与顶栏入口。
  messages["msg-reply"] = messageFixture({ id: "msg-reply", role: "assistant", text: "初剪好了，请回到对话确认。" });
  source().emit("business", { eventId: "reply", kind: "message.changed", entityId: "msg-reply", entityVersion: 1 });
  await screen.findByText("初剪好了，请回到对话确认。");
  const unread = screen.getAllByRole("button", { name: "展开对话（有新回复）" });
  expect(unread).toHaveLength(2);
  expect(unread.some(button => button.querySelector(".agent-rail-dot") !== null)).toBe(true);
  expect(openChat.querySelector(".agent-chat-dot")).not.toBeNull();
  // 顶栏入口展开抽屉：圆点清零，暗栏回到「收起对话」。
  await userEvent.click(openChat);
  await waitFor(() => expect(document.querySelector(".agent-root")!.hasAttribute("data-chat-drawer")).toBe(true));
  expect(screen.queryAllByRole("button", { name: "展开对话（有新回复）" })).toHaveLength(0);
  expect(screen.getByRole("button", { name: "收起对话" })).toBeInTheDocument();
  // 收起后同一条消息的后续修订不重复点亮。
  fireEvent.keyDown(document.querySelector(".agent-root")!, { key: "Escape" });
  await waitFor(() => expect(document.querySelector(".agent-root")!.hasAttribute("data-chat-drawer")).toBe(false));
  messages["msg-reply"] = { ...messages["msg-reply"]!, revision: 2 };
  source().emit("business", { eventId: "reply-2", kind: "message.changed", entityId: "msg-reply", entityVersion: 2 });
  await waitFor(() => expect(screen.getByText("初剪好了，请回到对话确认。")).toBeVisible());
  expect(screen.queryAllByRole("button", { name: "展开对话（有新回复）" })).toHaveLength(0);
});

it("P0-4 回归：发送遇到目标过期早退或建会话失败均不锁死发送按钮，清除目标后可正常发送", async () => {
  const conv = conversationFixture("conv-early", "目标过期恢复");
  const staleHead = artifactFixture("art-stale", "旧目标", "rev-2", 2);
  const snap = snapshotFixture(conv);
  snap.artifacts.items = [staleHead];
  saveDraft(conv.id, { text: "针对旧版修改", targetArtifactId: staleHead.id, targetRevisionId: "rev-1" });
  const calls = installWorkbenchRoutes({
    conversations: [conv],
    snapshots: { [conv.id]: snap },
    onRequest: (url, call) => {
      if (url.endsWith("/messages") && call.method === "POST") {
        return { status: 202, body: { requestId: "req-ok", messageId: "msg-ok", state: "completed", replayed: false, runId: null } };
      }
      if (url.endsWith("/messages/msg-ok")) {
        return { status: 200, body: messageFixture({ id: "msg-ok", role: "user", text: "针对旧版修改" }) };
      }
      return null;
    },
  });
  renderAt(`/agent/${conv.id}`);
  await screen.findByRole("heading", { name: conv.title });
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(await screen.findByText(/绑定的修改目标已过期/)).toBeVisible();
  expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(0);
  // 早退后 sendingNow 未锁死：清除过期目标后可直接发送
  await userEvent.click(screen.getByRole("button", { name: "清除修改目标" }));
  const sendBtn = screen.getByRole("button", { name: "发送" });
  expect(sendBtn).toBeEnabled();
  await userEvent.click(sendBtn);
  await waitFor(() => expect(calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(1));
});

it("P0-3 回归：rebindProposal 跨双卡片互斥、5xx 复用 commandId 幂等重试、4xx 清缓存并刷新快照", async () => {
  const conv = conversationFixture("conv-rebind", "换模竞态");
  const modelA = { providerId: "ark", modelId: "seedance-a", connectionId: "conn-a", configurationRevisionId: "cfg-a" };
  const modelB = { providerId: "ark", modelId: "seedance-b", connectionId: "conn-b", configurationRevisionId: "cfg-b" };
  const bootstrapWithPool: Bootstrap = {
    ...BOOTSTRAP,
    models: [
      ...BOOTSTRAP.models,
      { binding: modelA, name: "模型甲", connectionName: "方舟", kind: "video", features: [], availability: "configured", verificationNote: "ok", isDefault: true, costSummary: "¥1.00" },
      { binding: modelB, name: "模型乙", connectionName: "方舟", kind: "video", features: [], availability: "configured", verificationNote: "ok", isDefault: false, costSummary: "¥2.00" },
    ],
  };
  let proposal: Proposal = {
    id: "prop-race",
    conversationId: conv.id,
    revision: 1,
    state: "ready",
    digest: "digest-v1",
    expiresAt: "2099-01-01T00:00:00.000Z",
    acceptedRunId: null,
    acceptanceBlocker: null,
    priceDisclosure: "报价 ¥1.00",
    spec: {
      type: "paid_production",
      requestSource: { requestId: "req-1", messageId: "msg-p1" },
      workId: null,
      title: "换模测试提案",
      purpose: "production",
      scope: "生成 1 条视频",
      reviewInputs: [],
      inputSources: [],
      defaultsAtPrepare: { video: modelA },
      selectionSources: [{ operationId: "op-v1", source: "default" }],
      operations: [{
        operationId: "op-v1",
        outputSlot: "video",
        kind: "video",
        model: modelA,
        inputs: [{ kind: "text", text: "海浪" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 100 },
        priceKind: "estimate",
      }],
      finalOutput: { operationId: "op-v1", outputSlot: "video" },
      maxSpend: { currency: "CNY", amountMinor: 100 },
    },
  };
  const snap = snapshotFixture(conv);
  snap.messages.items = [messageFixture({ id: "msg-p1", role: "assistant", text: "请确认方案", references: { artifacts: [], proposalIds: [proposal.id], runIds: [], materialBatchIds: [] } })];
  snap.proposals.items = [proposal];

  const rebindBodies: Array<{ commandId: string; expectedDigest: string }> = [];
  let snapshotReads = 0;
  let mode: "hold" | "503" | "409" | "ok" = "hold";
  let releaseHold!: (res: RouteResult) => void;
  installWorkbenchRoutes({
    conversations: [conv],
    snapshots: { [conv.id]: snap },
    onRequest: (url, call) => {
      if (url.endsWith("/bootstrap")) return { status: 200, body: bootstrapWithPool };
      if (url.endsWith(`/conversations/${conv.id}/snapshot`)) {
        snapshotReads += 1;
        return { status: 200, body: { ...snap, proposals: { items: [proposal], nextCursor: null } } };
      }
      if (url.endsWith(`/proposals/${proposal.id}/rebind`) && call.method === "POST") {
        rebindBodies.push(call.body as { commandId: string; expectedDigest: string });
        if (mode === "hold") {
          return new Promise<RouteResult>(resolve => { releaseHold = resolve; });
        }
        if (mode === "503") {
          return { status: 503, body: { code: "TEMPORARILY_UNAVAILABLE", message: "核价服务繁忙", requestId: "r-503", retryAction: "wait", currentRevisionId: null } };
        }
        if (mode === "409") {
          proposal = { ...proposal, revision: proposal.revision + 1, digest: "digest-server-v2" };
          return { status: 409, body: { code: "STALE_PROPOSAL", message: "提案已更新", requestId: "r-409", retryAction: "refresh", currentRevisionId: null } };
        }
        proposal = {
          ...proposal,
          revision: proposal.revision + 1,
          digest: "digest-v3",
          spec: { ...proposal.spec, operations: [{ ...proposal.spec.operations[0]!, model: modelB } as never] },
        };
        return { status: 200, body: proposal };
      }
      return null;
    },
  });

  renderAt(`/agent/${conv.id}`);
  // 1) 右栏关闭时仅对话流展示 1 张完整卡；展开调整模型并在途发起换绑
  const chatAdjust = await screen.findByRole("button", { name: "调整模型" }, { timeout: 4000 });
  expect(screen.getAllByRole("button", { name: "调整模型" })).toHaveLength(1);
  await userEvent.click(chatAdjust);
  const chatSelect = screen.getByLabelText("选择本次视频模型");
  await userEvent.selectOptions(chatSelect, modelB.configurationRevisionId);
  await waitFor(() => expect(chatSelect).toBeDisabled());

  // 展开右侧「制作提案」面板：同一提案仍只保留 1 张完整卡（转由右栏承载），保留换模型展开态且同样受 rebindingIds 禁用
  await userEvent.click(await screen.findByText("制作提案 · 1"));
  expect(document.querySelectorAll(".frame-production-proposal")).toHaveLength(1);
  expect(document.querySelector(`.agent-messages [data-proposal-ref="${proposal.id}"]`)).not.toBeNull();
  const stageSelect = screen.getByLabelText("选择本次视频模型");
  expect(stageSelect).toBeDisabled();

  // 返回 503，新挂右栏卡补读同版错误与重试按钮，重试应复用同一 commandId
  await act(async () => releaseHold({ status: 503, body: { code: "TEMPORARILY_UNAVAILABLE", message: "核价服务繁忙", requestId: "r-503", retryAction: "wait", currentRevisionId: null } }));
  const retryBtn = await screen.findByRole("button", { name: "重试更新报价" });
  mode = "503";
  await userEvent.click(retryBtn);
  await waitFor(() => expect(rebindBodies).toHaveLength(2));
  expect(rebindBodies[1]!.commandId).toBe(rebindBodies[0]!.commandId);

  // 关闭右栏「制作提案」：对话流恢复唯一完整卡，且保留换模型展开态与 503 重试草稿
  await userEvent.click(screen.getByText("制作提案 · 1"));
  expect(document.querySelectorAll(".frame-production-proposal")).toHaveLength(1);
  expect(screen.getByLabelText("选择本次视频模型")).toBeVisible();

  // 2) 返回 409 时清缓存并刷新快照（新 digest 到达后自动清除旧错误条）
  const readsBefore409 = snapshotReads;
  mode = "409";
  await userEvent.click(screen.getByRole("button", { name: "重试更新报价" }));
  await waitFor(() => expect(snapshotReads).toBeGreaterThan(readsBefore409));
  await waitFor(() => expect(screen.queryByRole("button", { name: "重试更新报价" })).toBeNull());
  expect(rebindBodies).toHaveLength(3);
  expect(rebindBodies[2]!.commandId).toBe(rebindBodies[0]!.commandId);

  // 3) 刷新到新 digest 后再次选择模型乙，应生成全新 commandId 并携带新 digest
  mode = "ok";
  await userEvent.selectOptions(screen.getByLabelText("选择本次视频模型"), modelB.configurationRevisionId);
  await waitFor(() => expect(rebindBodies).toHaveLength(4));
  expect(rebindBodies[3]!.expectedDigest).toBe("digest-server-v2");
  expect(rebindBodies[3]!.commandId).not.toBe(rebindBodies[0]!.commandId);
});

it("S21-2 回归：400 不兼容不展示无效重试且拦误确认；改模成功不代换非空草稿 digest（空草稿同步）；在途/未知状态拦快捷确认", async () => {
  const conv = conversationFixture("conv-rebind-guard", "改模防误确认");
  const modelColab = { providerId: "colab", modelId: "ltx-2.5", connectionId: "conn-colab", configurationRevisionId: "cfg-colab" };
  const modelFlow = { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "conn-flow", configurationRevisionId: "cfg-flow" };
  const modelSeedance = { providerId: "ark", modelId: "seedance-2.0", connectionId: "conn-ark", configurationRevisionId: "cfg-ark" };
  const bootstrapWithPool: Bootstrap = {
    ...BOOTSTRAP,
    models: [
      ...BOOTSTRAP.models,
      { binding: modelColab, name: "Colab LTX", connectionName: "Google Colab", kind: "video", features: [], availability: "configured", verificationNote: "ok", isDefault: true, costSummary: "¥0.00 + Colab CU" },
      { binding: modelFlow, name: "Omni Flash 1.2", connectionName: "Google Flow", kind: "video", features: [], availability: "configured", verificationNote: "ok", isDefault: false, costSummary: "10 积分" },
      { binding: modelSeedance, name: "Seedance 2.0", connectionName: "火山方舟", kind: "video", features: [], availability: "configured", verificationNote: "ok", isDefault: false, costSummary: "¥2.00" },
    ],
  };
  let proposal: Proposal = {
    id: "prop-guard",
    conversationId: conv.id,
    revision: 1,
    state: "ready",
    digest: "digest-colab-v1",
    expiresAt: "2099-01-01T00:00:00.000Z",
    acceptedRunId: null,
    acceptanceBlocker: null,
    priceDisclosure: "Colab ¥0.00 + CU",
    spec: {
      type: "paid_production",
      requestSource: { requestId: "req-1", messageId: "msg-g1" },
      workId: null,
      title: "防误确认提案",
      purpose: "production",
      scope: "生成 1 条 5s 视频",
      reviewInputs: [],
      inputSources: [],
      defaultsAtPrepare: { video: modelColab },
      selectionSources: [{ operationId: "op-v1", source: "default" }],
      operations: [{
        operationId: "op-v1",
        outputSlot: "video",
        kind: "video",
        model: modelColab,
        inputs: [{ kind: "text", text: "海浪" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "estimate",
      }],
      finalOutput: { operationId: "op-v1", outputSlot: "video" },
      maxSpend: { currency: "CNY", amountMinor: 0 },
    },
  };
  const snap = snapshotFixture(conv);
  snap.messages.items = [messageFixture({ id: "msg-g1", role: "assistant", text: "请核对提案", references: { artifacts: [], proposalIds: [proposal.id], runIds: [], materialBatchIds: [] } })];
  snap.proposals.items = [proposal];

  let holdSeedance = false;
  let failSeedance503 = false;
  let releaseSeedance!: (res: RouteResult) => void;
  const sentMessages: MessageInput[] = [];
  installWorkbenchRoutes({
    conversations: [conv],
    snapshots: { [conv.id]: snap },
    onRequest: (url, call) => {
      if (url.endsWith("/bootstrap")) return { status: 200, body: bootstrapWithPool };
      if (url.endsWith(`/conversations/${conv.id}/snapshot`)) {
        return { status: 200, body: { ...snap, proposals: { items: [proposal], nextCursor: null } } };
      }
      if (url.endsWith(`/proposals/${proposal.id}/rebind`) && call.method === "POST") {
        const changes = (call.body as { changes: Array<{ model: { configurationRevisionId: string } }> }).changes;
        const targetCfg = changes[0]?.model.configurationRevisionId;
        if (targetCfg === modelFlow.configurationRevisionId) {
          return { status: 400, body: { code: "INVALID_INPUT", message: "Flow 仅支持 15 秒原片，当前为 5 秒。", requestId: "r-400", retryAction: "none", currentRevisionId: null } };
        }
        if (failSeedance503) {
          return { status: 503, body: { code: "TEMPORARILY_UNAVAILABLE", message: "核价服务繁忙", requestId: "r-503", retryAction: "wait", currentRevisionId: null } };
        }
        const nextModel = targetCfg === modelColab.configurationRevisionId ? modelColab : modelSeedance;
        const nextPrice = nextModel === modelColab ? 0 : 200;
        const nextProposal: Proposal = {
          ...proposal,
          revision: proposal.revision + 1,
          digest: `digest-${nextModel.modelId}-v${proposal.revision + 1}`,
          priceDisclosure: nextPrice ? "报价 ¥2.00" : "Colab ¥0.00 + CU",
          spec: {
            ...proposal.spec,
            maxSpend: { currency: "CNY", amountMinor: nextPrice },
            operations: [{ ...proposal.spec.operations[0]!, model: nextModel, quotePerAttempt: { currency: "CNY", amountMinor: nextPrice } } as never],
          },
        };
        if (holdSeedance) {
          return new Promise<RouteResult>(resolve => {
            releaseSeedance = res => {
              if (res && res.status === 200) proposal = nextProposal;
              resolve(res);
            };
          });
        }
        proposal = nextProposal;
        return { status: 200, body: proposal };
      }
      if (url.endsWith(`/conversations/${conv.id}/messages`) && call.method === "POST") {
        const body = call.body as MessageInput;
        // 对齐真实服务端 visibleProposal：任何 proposalRef 先严格校验 digest 全等
        if (body.proposalRef && body.proposalRef.proposalId === proposal.id && body.proposalRef.digest !== proposal.digest) {
          return { status: 400, body: { code: "INVALID_INPUT", message: "提案摘要不一致，请重新读取提案。", requestId: "r-digest-400", retryAction: "refresh", currentRevisionId: null } };
        }
        sentMessages.push(body);
        return { status: 202, body: { requestId: "req-sent", messageId: "msg-sent", state: "completed", replayed: false, runId: null } };
      }
      if (url.endsWith("/messages/msg-sent")) {
        return { status: 200, body: messageFixture({ id: "msg-sent", role: "user", text: sentMessages.at(-1)?.text ?? "" }) };
      }
      return null;
    },
  });

  renderAt(`/agent/${conv.id}`);
  // 回复提案并输入「确认制作」不发送，展开右栏调整模型
  await userEvent.click(await screen.findByRole("button", { name: "回复这份提案" }, { timeout: 4000 }));
  const input = screen.getByRole("textbox", { name: "消息输入" });
  const send = screen.getByRole("button", { name: "发送" });
  fireEvent.change(input, { target: { value: "确认制作" } });
  expect(send).toBeEnabled();

  await userEvent.click(await screen.findByText("制作提案 · 1", {}, { timeout: 4000 }));
  await userEvent.click(screen.getByRole("button", { name: "调整模型" }));

  // 1) 切 Flow 触发 400 INVALID_INPUT：不出现无效「重试更新报价」，说清保留原模型，卡片主按钮与聊天「确认制作」均被拦；点「继续使用原模型」才恢复
  await userEvent.selectOptions(screen.getByLabelText("选择本次视频模型"), modelFlow.configurationRevisionId);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/未能切换模型，当前仍保留原模型.*Flow 仅支持 15 秒/);
  expect(screen.queryByRole("button", { name: "重试更新报价" })).toBeNull();
  expect(screen.getByRole("button", { name: "使用默认模型并开始制作" })).toBeDisabled();
  expect(send).toBeDisabled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(sentMessages).toHaveLength(0);
  fireEvent.change(input, { target: { value: "改成 15 秒再用 Flow" } });
  expect(send).toBeEnabled();
  fireEvent.change(input, { target: { value: "确认制作" } });
  expect(send).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "继续使用原模型" }));
  expect(screen.getByRole("button", { name: "使用默认模型并开始制作" })).toBeEnabled();
  expect(send).toBeEnabled();

  // 1.5) 503 结果未知：绝不说确定保留原模型、不展示「继续使用原模型」、保留「重试更新报价」与「刷新核对状态」
  failSeedance503 = true;
  await userEvent.selectOptions(screen.getByLabelText("选择本次视频模型"), modelSeedance.configurationRevisionId);
  const unknownAlert = await screen.findByRole("alert");
  expect(unknownAlert).toHaveTextContent(/结果未确认/);
  expect(unknownAlert).not.toHaveTextContent(/仍保留原模型/);
  expect(screen.getByRole("button", { name: "重试更新报价" })).toBeVisible();
  expect(screen.getByRole("button", { name: "刷新核对状态" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "继续使用原模型" })).toBeNull();
  expect(screen.getByRole("button", { name: "使用默认模型并开始制作" })).toBeDisabled();
  expect(send).toBeDisabled();
  expect(screen.getByText(/报价更新结果未确认/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "刷新核对状态" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "使用默认模型并开始制作" })).toBeEnabled());
  failSeedance503 = false;

  // 2) 切 Seedance：报价在途拦聊天确认；成功后非空草稿保留旧 digest，无论确认还是讨论均不可发旧 digest
  holdSeedance = true;
  await userEvent.selectOptions(screen.getByLabelText("选择本次视频模型"), modelSeedance.configurationRevisionId);
  await waitFor(() => expect(send).toBeDisabled());
  expect(screen.getByText(/报价更新中，暂不可确认/)).toBeVisible();
  await act(async () => releaseSeedance({ status: 200, body: { ...proposal, revision: 2, digest: "digest-seedance-2.0-v2", priceDisclosure: "报价 ¥2.00", spec: { ...proposal.spec, maxSpend: { currency: "CNY", amountMinor: 200 }, operations: [{ ...proposal.spec.operations[0]!, model: modelSeedance, quotePerAttempt: { currency: "CNY", amountMinor: 200 } } as never] } } }));
  await waitFor(() => expect(screen.getByRole("button", { name: "按本次选择开始制作" })).toBeEnabled());
  expect(send).toBeDisabled();
  expect(screen.getByText(/提案已变更，原草稿绑定旧版/)).toBeVisible();
  expect(screen.getByRole("button", { name: "核对当前提案" })).toBeVisible();
  expect(screen.getByRole("button", { name: "改为回复当前版" })).toBeVisible();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(sentMessages).toHaveLength(0);

  // 对齐后端 visibleProposal 契约：已知 digest 变更时，即使改成讨论也不允许发送旧 digest
  fireEvent.change(input, { target: { value: "先看下这个价格是否合适" } });
  expect(send).toBeDisabled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(sentMessages).toHaveLength(0);

  // 显式点击「改为回复当前版」：普通讨论保留原文但不代发；用户主动发送时提交最新 digest
  await userEvent.click(screen.getByRole("button", { name: "改为回复当前版" }));
  expect(input).toHaveValue("先看下这个价格是否合适");
  expect(sentMessages).toHaveLength(0);
  expect(send).toBeEnabled();
  await userEvent.click(send);
  await waitFor(() => expect(sentMessages).toHaveLength(1));
  expect(sentMessages[0]!.proposalRef).toEqual({ proposalId: proposal.id, digest: proposal.digest });
  expect(sentMessages[0]!.text).toBe("先看下这个价格是否合适");

  // 旧确认正文点击「改为回复当前版」时必须清空旧「确认制作」正文且不代发，防止套用到新报价
  await userEvent.click(screen.getByRole("button", { name: "回复这份提案" }));
  fireEvent.change(input, { target: { value: "确认制作" } });
  holdSeedance = false;
  await userEvent.selectOptions(screen.getByLabelText("选择本次视频模型"), modelColab.configurationRevisionId);
  await waitFor(() => expect(proposal.revision).toBe(3));
  expect(send).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "改为回复当前版" }));
  expect(input).toHaveValue("");
  expect(sentMessages).toHaveLength(1);

  // 3) 空草稿改模可安全同步新 digest；未加载/未知提案状态按既有契约仅拦明确确认，讨论交服务端核对
  await userEvent.selectOptions(screen.getByLabelText("选择本次视频模型"), modelSeedance.configurationRevisionId);
  await waitFor(() => expect(proposal.revision).toBe(4));
  fireEvent.change(input, { target: { value: "确认制作" } });
  expect(send).toBeEnabled();
  await userEvent.click(send);
  await waitFor(() => expect(sentMessages).toHaveLength(2));
  expect(sentMessages[1]!.proposalRef).toEqual({ proposalId: proposal.id, digest: proposal.digest });

  saveDraft(conv.id, { text: "确认制作", proposalId: "prop-unloaded", proposalDigest: "digest-unknown", targetArtifactId: null, targetRevisionId: null });
  cleanup();
  renderAt(`/agent/${conv.id}`);
  await screen.findByText(/提案状态待核实，暂不可确认/);
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "这份提案还在吗" } });
  expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
});

it("P1-5 / P1-9 回归：requestJson 收到非 JSON 502 抛出规范 AgentApiError；bootError 横幅支持重试与关闭", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } })));
  await expect(agentApi.bootstrap()).rejects.toSatisfy((err: unknown) =>
    err instanceof AgentApiError && err.payload.status === 502 && err.payload.message.includes("502"));

  let failBootstrap = true;
  installWorkbenchRoutes({
    conversations: [],
    onRequest: url => {
      if (url.endsWith("/bootstrap")) {
        if (failBootstrap) return { status: 503, body: { code: "TEMPORARILY_UNAVAILABLE", message: "服务启动中", requestId: "r-boot", retryAction: "wait", currentRevisionId: null } };
        return { status: 200, body: BOOTSTRAP };
      }
      return null;
    },
  });
  renderAt("/agent");
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("服务启动中");
  failBootstrap = false;
  await userEvent.click(within(alert).getByRole("button", { name: "重试" }));
  await waitFor(() => expect(screen.queryByText("服务启动中")).toBeNull());
});

it("P0-1 / P2-5 / P2-6 回归：失败通知重试与切模型；侧栏当前会话原地改名即时同步；新会话上传保留 Skill", async () => {
  let conv = conversationFixture("conv-dogfood", "新的会话", 1);
  const sentBodies: Record<string, unknown>[] = [];
  const snap = snapshotFixture(conv, {
    messages: [
      messageFixture({ id: "msg-u1", requestId: "req-fail-1", role: "user", text: "你好，请开始创作", state: "failed" }),
      messageFixture({
        id: "ntc-fail-1",
        requestId: "req-fail-1",
        role: "system_notice",
        kind: "notice",
        text: "本回合执行失败（当前文本模型配额耗尽或仍处于免费层 HTTP 429），已提交的内容保持不变；请在供应商后台绑定计费额度，或在模型配置中切换文本模型。",
      }),
    ],
  });
  installWorkbenchRoutes({
    conversations: [conv],
    snapshots: { "conv-dogfood": snap },
    onRequest: (url, call) => {
      if (url.endsWith("/conversations/conv-dogfood/messages") && call.method === "POST") {
        sentBodies.push(call.body as Record<string, unknown>);
        return { status: 201, body: { requestId: "req-retry-2", messageId: "msg-u2" } };
      }
      if (url.endsWith("/messages/msg-u2")) {
        return { status: 200, body: messageFixture({ id: "msg-u2", requestId: "req-retry-2", role: "user", text: "你好，请开始创作", state: "completed" }) };
      }
      if (url.endsWith("/conversations/conv-dogfood") && call.method === "PATCH") {
        const body = call.body as { title: string };
        conv = { ...conv, title: body.title, revision: conv.revision + 1 };
        snap.conversation = conv;
        return { status: 200, body: conv };
      }
      if (url.endsWith("/conversations") && call.method === "GET") {
        return { status: 200, body: { items: [conv], nextCursor: null } };
      }
      return null;
    },
  });
  renderAt("/agent/conv-dogfood");
  const retryBtn = await screen.findByRole("button", { name: "重试本轮" });
  expect(screen.getByRole("button", { name: "前往模型配置" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "切换文本模型" })).toBeNull();
  await userEvent.click(retryBtn);
  await waitFor(() => expect(sentBodies).toHaveLength(1));
  expect(sentBodies[0]!.text).toBe("你好，请开始创作");

  // 侧栏展开后点击当前会话的「改名」：输入框落在侧栏内部，回车后顶栏与侧栏即时同步新标题
  await userEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  const sideNav = screen.getByRole("navigation", { name: "会话列表" });
  await userEvent.click(within(sideNav).getByRole("button", { name: "改名" }));
  const sideInput = within(sideNav).getByRole("textbox", { name: "会话名称" });
  expect(sideInput).toHaveFocus();
  await userEvent.clear(sideInput);
  await userEvent.type(sideInput, "Dogfood 复核会话{enter}");
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Dogfood 复核会话" })).toBeVisible());
  expect(within(sideNav).getByText("Dogfood 复核会话")).toBeVisible();
});

it("P2-6 回归：在 /agent 先选 Skill 再确认上传素材创建新会话后保留所选 Skill", async () => {
  const created = conversationFixture("conv-upload-skill", "新的会话", 1);
  const createdSnap = snapshotFixture(created);
  installWorkbenchRoutes({
    conversations: [],
    snapshots: { "conv-upload-skill": createdSnap },
    onCreate: () => ({ status: 201, body: created }),
    onRequest: url => {
      if (url.endsWith("/bootstrap")) {
        return {
          status: 200,
          body: {
            ...BOOTSTRAP,
            skills: [{ id: "video-generation", name: "video-generation", description: "视频创作" }],
          },
        };
      }
      return null;
    },
  });
  vi.spyOn(agentApi, "uploadFile").mockResolvedValue({
    conversation: { ...created, revision: 2 },
    attachment: {
      source: { artifactId: "art-up-1", revisionId: "rev-up-1" },
      blobId: "blob-up-1",
      mimeType: "image/png",
      durationMs: null,
      facts: {
        fileName: "ref.png",
        sizeBytes: 128,
        rights: "owned_or_licensed",
        width: 256,
        height: 144,
      },
    },
  });
  renderAt("/agent");
  await screen.findByRole("option", { name: "video-generation" });
  const skillSelect = screen.getByRole("combobox", { name: "指定 Skill" });
  await userEvent.selectOptions(skillSelect, "video-generation");
  expect(skillSelect).toHaveValue("video-generation");

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][aria-label="选择本地素材"]')!;
  const file = new File([new Uint8Array([137, 80, 78, 71])], "ref.png", { type: "image/png" });
  await userEvent.upload(fileInput, file);
  await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));

  await waitFor(() => expect(screen.getByText("ref.png")).toBeVisible());
  expect(screen.getByRole("combobox", { name: "指定 Skill" })).toHaveValue("video-generation");
});

it("快捷键 Cmd/Ctrl+K 按视图跳转焦点（忽略 IME 合成），Escape 收起抽屉与侧栏并归还焦点", async () => {
  const conv = conversationFixture("conv-kbd", "快捷键体验");
  const work: Work = {
    id: "work-kbd",
    title: "夜景延时",
    revision: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    reviewGroups: [{ id: "grp-kbd", title: "脚本", revision: 1, nextIntent: null, items: [] }],
  };
  const snap = { ...snapshotFixture(conv), works: [work] };
  installWorkbenchRoutes({ conversations: [conv], snapshots: { [conv.id]: snap } });

  // 1) 空 /agent 视图：Ctrl/Meta+K 跳到对话输入框；IME 合成态忽略。
  const emptyRender = renderAt("/agent");
  const emptyComposer = screen.getByRole("textbox", { name: "消息输入" });
  const sidebarBtn = screen.getByRole("button", { name: "切换侧栏" });
  sidebarBtn.focus();
  expect(sidebarBtn).toHaveFocus();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true, isComposing: true });
  expect(sidebarBtn).toHaveFocus();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(emptyComposer).toHaveFocus();

  // 打开浮层侧栏后按 Escape 关闭并把焦点还给触发按钮。
  await userEvent.click(sidebarBtn);
  expect(document.querySelector(".agent-root")!.classList.contains("sidebar-hidden")).toBe(false);
  fireEvent.keyDown(document.querySelector(".agent-root")!, { key: "Escape" });
  await waitFor(() => expect(document.querySelector(".agent-root")!.classList.contains("sidebar-hidden")).toBe(true));
  expect(sidebarBtn).toHaveFocus();
  emptyRender.unmount();

  // 2) 多作品总览 + 窄屏抽屉：Meta+K 跳到作品搜索框；抽屉打开后按 Escape 收起并把焦点还给抽屉切换键。
  vi.stubGlobal("innerWidth", 960);
  renderAt(`/agent/${conv.id}`);
  const workSearch = await screen.findByRole("textbox", { name: "搜索作品和交付内容" });
  const railChatToggle = screen.getByRole("button", { name: "展开对话" });
  railChatToggle.focus();
  expect(railChatToggle).toHaveFocus();
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  expect(workSearch).toHaveFocus();

  await userEvent.click(railChatToggle);
  await waitFor(() => expect(document.querySelector(".agent-root")!.hasAttribute("data-chat-drawer")).toBe(true));
  fireEvent.keyDown(document.querySelector(".agent-root")!, { key: "Escape" });
  await waitFor(() => expect(document.querySelector(".agent-root")!.hasAttribute("data-chat-drawer")).toBe(false));
  expect(screen.getByRole("button", { name: "展开对话" })).toHaveFocus();
});

it("跨块的首个完整句立即显示，后续句子仍合批，替换正文重新计首句", async () => {
  const conv = conversationFixture("conv-sentence", "句末");
  const user = messageFixture({ id: "msg-first", requestId: "req-first", role: "user", text: "剪辑要求", state: "running" });
  const snap = snapshotFixture(conv, { messages: [user] });
  snap.activeRequestId = "req-first";
  installWorkbenchRoutes({ conversations: [conv], snapshots: { [conv.id]: snap } });
  renderAt("/agent/conv-sentence");
  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed)).toBe(true));
  const source = FakeEventSource.instances.find(s => !s.closed)!;
  const push = (sequence: number, text: string, replace = false) => act(() => {
    source.emit("text.delta", { requestId: "req-first", messageId: "msg-first-answer", sequence, text, replace });
    vi.advanceTimersByTime(5);
  });
  vi.useFakeTimers();
  try {
    push(0, "先保留");
    push(1, "现场");
    push(2, "原声。");
    expect(screen.getByTestId("streaming-message")).toHaveTextContent("先保留现场原声。");
    push(3, "然后配字幕。");
    expect(screen.getByTestId("streaming-message")).not.toHaveTextContent("然后配字幕。");
    act(() => vi.advanceTimersByTime(80));
    expect(screen.getByTestId("streaming-message")).toHaveTextContent("然后配字幕。");
    push(4, "换成", true);
    push(5, "软字幕。");
    expect(screen.getByTestId("streaming-message")).toHaveTextContent("换成软字幕。");
    expect(screen.getByTestId("streaming-message")).not.toHaveTextContent("现场");
  } finally { vi.useRealTimers(); }
});

it("T1-4 前端首字上屏双路径计时：覆盖流式气泡首次绘制、<80ms 极快落库消息绘制、重连 clientTtftMs=null 与历史快照零误报", async () => {
  // 1) 单调钟算术与 LRU 上限确定性核对
  let fakeNow = 1_000;
  const unitReports: Array<{ requestId: string; timing: ClientFirstDisplayTiming }> = [];
  const tracker = new TurnClientTimingTracker({
    now: () => fakeNow,
    report: (requestId, timing) => { unitReports.push({ requestId, timing }); },
  });
  tracker.markStreamSubscribed("conv-unit", null);
  fakeNow = 1_010;
  tracker.markSubmitStart("cmd-unit-1", "conv-unit");
  fakeNow = 1_022;
  tracker.bindRequest("cmd-unit-1", "conv-unit", "req-unit-1");
  fakeNow = 1_050;
  tracker.markFirstVisibleArrival("conv-unit", "req-unit-1", 8, "delta");
  fakeNow = 1_138;
  tracker.markFirstPainted("req-unit-1");
  // 重复触发绘制不二次上报
  fakeNow = 1_300;
  tracker.markFirstPainted("req-unit-1");
  expect(unitReports).toEqual([{
    requestId: "req-unit-1",
    timing: {
      source: "submitted",
      clientTtftMs: 128,
      submitToAckMs: 12,
      ackToFirstDeltaMs: 28,
      streamOpenToFirstDeltaMs: null,
      deltaToPaintMs: 88,
      firstBatchChars: 8,
    },
  }]);

  // 2) 真实 AgentWorkbench 双路径与历史快照零误报验收
  const conv = conversationFixture("conv-ttft", "首字计时验收");
  const historyUser = messageFixture({ id: "msg-hist-u", requestId: "req-hist-0", role: "user", text: "历史老问题", state: "completed" });
  const historyAssistant = messageFixture({ id: "msg-hist-a", requestId: "req-hist-0", role: "assistant", text: "历史老回答（绝不能误报计时）", state: "completed" });
  const midFlightUser = messageFixture({ id: "msg-mid-u", requestId: "req-mid-1", role: "user", text: "中途打开的请求", state: "running" });

  const snap = snapshotFixture(conv, { messages: [historyUser, historyAssistant, midFlightUser] });
  snap.activeRequestId = "req-mid-1";

  const timingReports: Array<{ requestId: string; body: ClientFirstDisplayTiming }> = [];
  let submitCount = 0;
  const dynamicMessages = new Map<string, Message>([
    [historyUser.id, historyUser],
    [historyAssistant.id, historyAssistant],
    [midFlightUser.id, midFlightUser],
  ]);

  installWorkbenchRoutes({
    conversations: [conv],
    snapshots: { [conv.id]: snap },
    onRequest: (url, call) => {
      const timingMatch = /\/api\/agent\/v1\/requests\/([^/]+)\/client-timing$/.exec(url);
      if (call.method === "POST" && timingMatch) {
        timingReports.push({ requestId: decodeURIComponent(timingMatch[1]!), body: call.body as ClientFirstDisplayTiming });
        return { status: 200, body: { recorded: true } };
      }
      if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
        submitCount += 1;
        const reqId = submitCount === 1 ? "req-stream-2" : "req-fast-3";
        const msgId = submitCount === 1 ? "msg-u-stream-2" : "msg-u-fast-3";
        const userMsg = messageFixture({
          id: msgId,
          requestId: reqId,
          role: "user",
          text: (call.body as MessageInput).text,
          state: "running",
        });
        dynamicMessages.set(msgId, userMsg);
        snap.messages.items = [...snap.messages.items, userMsg];
        snap.activeRequestId = reqId;
        return {
          status: 202,
          body: { receiptId: `rcp-${submitCount}`, requestId: reqId, messageId: msgId, state: "running", replayed: false, runId: null },
        };
      }
      const msgMatch = /\/api\/agent\/v1\/messages\/([^/]+)$/.exec(url);
      if (call.method === "GET" && msgMatch) {
        const found = dynamicMessages.get(decodeURIComponent(msgMatch[1]!));
        return found ? { status: 200, body: found } : { status: 404, body: { message: "not found" } };
      }
      return null;
    },
  });

  renderAt(`/agent/${conv.id}`);
  await screen.findByText("历史老回答（绝不能误报计时）");
  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed)).toBe(true));
  // 等待至少两帧 rAF，确认打开带历史消息的会话 0 次误报
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  expect(timingReports).toHaveLength(0);

  const stream = FakeEventSource.instances.find(s => !s.closed)!;

  // (A) 重连/中途打开的活跃请求收到回放帧：上报 source="reconnected" 且 clientTtftMs === null
  stream.emit("text.delta", { requestId: "req-mid-1", messageId: "msg-a-mid-1", sequence: 2, text: "中途重连恢复文字", replace: true });
  expect(await screen.findByText("中途重连恢复文字")).toBeInTheDocument();
  await waitFor(() => expect(timingReports.some(r => r.requestId === "req-mid-1")).toBe(true));
  const midReport = timingReports.find(r => r.requestId === "req-mid-1")!.body;
  expect(midReport.source).toBe("reconnected");
  expect(midReport.clientTtftMs).toBeNull();
  expect(midReport.submitToAckMs).toBeNull();
  expect(midReport.ackToFirstDeltaMs).toBeNull();
  expect(midReport.deltaToPaintMs).toBeGreaterThanOrEqual(0);
  expect(midReport.firstBatchChars).toBe("中途重连恢复文字".length);

  // 结束 req-mid-1 以便发起当前标签页主动提交
  const midDoneUser = { ...midFlightUser, state: "completed" as const, revision: 2 };
  const midDoneAssistant = messageFixture({ id: "msg-a-mid-1", requestId: "req-mid-1", role: "assistant", text: "中途重连恢复文字", state: "completed" });
  dynamicMessages.set(midDoneUser.id, midDoneUser);
  dynamicMessages.set(midDoneAssistant.id, midDoneAssistant);
  snap.activeRequestId = null;
  stream.emit("business", { eventId: "ev-mid-a", kind: "message.changed", entityId: midDoneAssistant.id, entityVersion: 1 });
  stream.emit("business", { eventId: "ev-mid-u", kind: "message.changed", entityId: midDoneUser.id, entityVersion: 2 });
  await waitFor(() => expect(screen.queryByTestId("streaming-message")).toBeNull());

  // (B) 路径 1：当前标签页主动提交 -> 流式气泡首次非空绘制上报，后续正式消息落库不重复上报
  const input = screen.getByRole("textbox", { name: "消息输入" });
  await userEvent.type(input, "测试流式首字计时");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(submitCount).toBe(1));

  stream.emit("text.delta", { requestId: "req-stream-2", messageId: "msg-a-stream-2", sequence: 0, text: "流式首段", replace: true });
  stream.emit("text.delta", { requestId: "req-stream-2", messageId: "msg-a-stream-2", sequence: 1, text: "继续追加" });
  expect(await screen.findByText("流式首段继续追加")).toBeInTheDocument();
  await waitFor(() => expect(timingReports.filter(r => r.requestId === "req-stream-2")).toHaveLength(1));
  const streamReport = timingReports.find(r => r.requestId === "req-stream-2")!.body;
  expect(streamReport.source).toBe("submitted");
  expect(streamReport.clientTtftMs).toEqual(expect.any(Number));
  expect(streamReport.submitToAckMs).toEqual(expect.any(Number));
  expect(streamReport.ackToFirstDeltaMs).toEqual(expect.any(Number));
  expect(streamReport.firstBatchChars).toBe("流式首段".length);

  const streamDoneAssistant = messageFixture({ id: "msg-a-stream-2", requestId: "req-stream-2", role: "assistant", text: "流式首段继续追加", state: "completed" });
  const streamDoneUser = { ...dynamicMessages.get("msg-u-stream-2")!, state: "completed" as const, revision: 2 };
  dynamicMessages.set(streamDoneAssistant.id, streamDoneAssistant);
  dynamicMessages.set(streamDoneUser.id, streamDoneUser);
  snap.activeRequestId = null;
  stream.emit("business", { eventId: "ev-s2-a", kind: "message.changed", entityId: streamDoneAssistant.id, entityVersion: 1 });
  stream.emit("business", { eventId: "ev-s2-u", kind: "message.changed", entityId: streamDoneUser.id, entityVersion: 2 });
  await waitFor(() => expect(screen.queryByTestId("streaming-message")).toBeNull());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
  expect(timingReports.filter(r => r.requestId === "req-stream-2")).toHaveLength(1);

  // (C) 路径 2：<80ms 极快完成，StreamingMessage 未挂载直接由落库 assistant 消息触发首字上报
  await userEvent.type(input, "测试极快落库首字计时");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(submitCount).toBe(2));

  const fastAssistant = messageFixture({ id: "msg-a-fast-3", requestId: "req-fast-3", role: "assistant", text: "极快直达正式消息", state: "completed" });
  const fastUser = { ...dynamicMessages.get("msg-u-fast-3")!, state: "completed" as const, revision: 2 };
  dynamicMessages.set(fastAssistant.id, fastAssistant);
  dynamicMessages.set(fastUser.id, fastUser);
  snap.activeRequestId = null;
  stream.emit("business", { eventId: "ev-f3-a", kind: "message.changed", entityId: fastAssistant.id, entityVersion: 1 });
  stream.emit("business", { eventId: "ev-f3-u", kind: "message.changed", entityId: fastUser.id, entityVersion: 2 });

  expect(await screen.findByText("极快直达正式消息")).toBeInTheDocument();
  expect(screen.queryByTestId("streaming-message")).toBeNull();
  await waitFor(() => expect(timingReports.filter(r => r.requestId === "req-fast-3")).toHaveLength(1));
  const fastReport = timingReports.find(r => r.requestId === "req-fast-3")!.body;
  expect(fastReport.source).toBe("submitted");
  expect(fastReport.clientTtftMs).toEqual(expect.any(Number));
  expect(fastReport.firstBatchChars).toBe("极快直达正式消息".length);
  expect(timingReports.some(r => r.requestId === "req-hist-0")).toBe(false);
});

it("T2-1..T2-4 前端流式重连、跨会话往返不串文、工具后新段 replace、旧连接迟到隔离与终态即时收起气泡", async () => {
  const convA = conversationFixture("conv-stream-a", "流式会话甲");
  const convB = conversationFixture("conv-stream-b", "流式会话乙");
  const userA = messageFixture({ id: "msg-ua", requestId: "req-a1", role: "user", text: "甲的创作指令", state: "running" });
  const userB = messageFixture({ id: "msg-ub", requestId: "req-b1", role: "user", text: "乙的独立指令", state: "running" });

  const snapA = snapshotFixture(convA, { messages: [userA] });
  snapA.activeRequestId = "req-a1";
  const snapB = snapshotFixture(convB, { messages: [userB] });
  snapB.activeRequestId = "req-b1";

  let releaseUserARead!: (res: RouteResult) => void;
  const delayedUserARead = new Promise<RouteResult>(resolve => { releaseUserARead = resolve; });
  const assistantAFinal = messageFixture({
    id: "msg-aa",
    requestId: "req-a1",
    role: "assistant",
    text: "第二段工具后正式定稿结论。",
    state: "completed",
  });

  installWorkbenchRoutes({
    conversations: [convA, convB],
    snapshots: { [convA.id]: snapA, [convB.id]: snapB },
    onRequest: url => {
      if (url.endsWith("/messages/msg-aa")) return { status: 200, body: assistantAFinal };
      if (url.endsWith("/messages/msg-ua")) return delayedUserARead;
      return null;
    },
  });

  renderAt(`/agent/${convA.id}`);
  await screen.findByRole("heading", { name: "流式会话甲" });
  await waitFor(() => expect(FakeEventSource.instances.filter(s => !s.closed)).toHaveLength(1));

  // 1) 首次中途打开：收到带 replace=true 的活跃段回放并继续拼接实时帧
  const sseA1 = FakeEventSource.instances.find(s => !s.closed)!;
  sseA1.emit("text.delta", { requestId: "req-a1", messageId: "msg-aa", sequence: 2, text: "甲前半段回放，", replace: true });
  sseA1.emit("text.delta", { requestId: "req-a1", messageId: "msg-aa", sequence: 3, text: "实时追加1；" });
  expect(await screen.findByText("甲前半段回放，实时追加1；")).toBeInTheDocument();

  // 2) 断线重连 + 已关闭旧连接迟到事件不覆盖新连接内容
  act(() => sseA1.onerror?.());
  await waitFor(() => expect(FakeEventSource.instances.filter(s => !s.closed)).toHaveLength(1));
  const sseA2 = FakeEventSource.instances.find(s => !s.closed)!;
  expect(sseA2).not.toBe(sseA1);

  sseA2.emit("text.delta", { requestId: "req-a1", messageId: "msg-aa", sequence: 4, text: "甲前半段回放，实时追加1；断流期生成，", replace: true });
  // 旧连接 sseA1 迟到脏帧：必须被 disposed/disconnected 守卫完全丢弃
  sseA1.emit("text.delta", { requestId: "req-a1", messageId: "msg-aa", sequence: 5, text: "【旧连接脏数据】", replace: true });
  sseA2.emit("text.delta", { requestId: "req-a1", messageId: "msg-aa", sequence: 5, text: "重连后续接。" });
  expect(await screen.findByText("甲前半段回放，实时追加1；断流期生成，重连后续接。")).toBeInTheDocument();
  expect(screen.queryByText(/旧连接脏数据/)).toBeNull();

  // 3) 切换到会话乙再切回会话甲：乙不串入甲的残影，切回甲立即恢复工具后第 2 段（replace=true）
  await userEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: "流式会话乙" }));
  await screen.findByRole("heading", { name: "流式会话乙" });
  expect(screen.queryByText(/甲前半段回放/)).toBeNull();
  expect(screen.queryByTestId("streaming-message")).toBeNull();

  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed && s.url.includes("conv-stream-b"))).toBe(true));
  const sseB = FakeEventSource.instances.find(s => !s.closed && s.url.includes("conv-stream-b"))!;
  sseB.emit("text.delta", { requestId: "req-b1", messageId: "msg-ab", sequence: 0, text: "会话乙独立流式内容", replace: true });
  expect(await screen.findByText("会话乙独立流式内容")).toBeInTheDocument();
  expect(screen.queryByText(/甲前半段回放/)).toBeNull();

  // 切回会话甲：甲此时已完成工具调用并进入第 2 段生成
  await userEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: "流式会话甲" }));
  await screen.findByRole("heading", { name: "流式会话甲" });
  expect(screen.queryByText(/会话乙独立流式内容/)).toBeNull();

  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed && s.url.includes("conv-stream-a"))).toBe(true));
  const sseA3 = FakeEventSource.instances.find(s => !s.closed && s.url.includes("conv-stream-a"))!;
  sseA3.emit("text.delta", { requestId: "req-a1", messageId: "msg-aa", sequence: 7, text: "第二段工具后", replace: true });
  sseA3.emit("text.delta", { requestId: "req-a1", messageId: "msg-aa", sequence: 8, text: "正式定稿结论。" });
  expect(await screen.findByText("第二段工具后正式定稿结论。")).toBeInTheDocument();
  expect(screen.getByTestId("streaming-message")).toBeInTheDocument();

  // 4) 终态 assistant 消息先于 user 消息回读落地时，流式气泡立即收起，绝不与正式消息并存双显
  sseA3.emit("business", { eventId: "ev-aa-done", kind: "message.changed", entityId: "msg-aa", entityVersion: 1 });
  sseA3.emit("business", { eventId: "ev-ua-done", kind: "message.changed", entityId: "msg-ua", entityVersion: 2 });

  await waitFor(() => expect(screen.queryByTestId("streaming-message")).toBeNull());
  expect(screen.getAllByText("第二段工具后正式定稿结论。")).toHaveLength(1);

  // 释放 user 消息终态回读，状态彻底收敛
  await act(async () => {
    releaseUserARead({ status: 200, body: { ...userA, state: "completed", revision: 2 } });
  });
  expect(screen.queryByTestId("streaming-message")).toBeNull();
  expect(screen.getAllByText("第二段工具后正式定稿结论。")).toHaveLength(1);
});

it("审计回归 1：发送后首字前切去会话 B 再切回会话 A——已落库不误报离页耗时，仍在生成按 reconnected(clientTtftMs=null) 上报", async () => {
  const convA = conversationFixture("conv-leave-a", "原会话甲");
  const convB = conversationFixture("conv-leave-b", "停留会话乙");
  const snapA = snapshotFixture(convA);
  const snapB = snapshotFixture(convB);
  const dynamicMessages = new Map<string, Message>();
  const timingReports: Array<{ requestId: string; body: ClientFirstDisplayTiming }> = [];
  let postSeq = 0;
  let releaseAck!: () => void;

  installWorkbenchRoutes({
    conversations: [convA, convB],
    snapshots: { [convA.id]: snapA, [convB.id]: snapB },
    onRequest: async (url, call) => {
      const timingMatch = /\/api\/agent\/v1\/requests\/([^/]+)\/client-timing$/.exec(url);
      if (call.method === "POST" && timingMatch) {
        timingReports.push({ requestId: decodeURIComponent(timingMatch[1]!), body: call.body as ClientFirstDisplayTiming });
        return { status: 200, body: { recorded: true } };
      }
      if (call.method === "POST" && url.endsWith(`/conversations/${convA.id}/messages`)) {
        postSeq += 1;
        const reqId = postSeq === 1 ? "req-leave-finished" : "req-leave-streaming";
        const msgId = `msg-u-leave-${postSeq}`;
        const userMsg = messageFixture({ id: msgId, requestId: reqId, role: "user", text: (call.body as MessageInput).text, state: "running" });
        dynamicMessages.set(msgId, userMsg);
        snapA.messages.items = [...snapA.messages.items, userMsg];
        snapA.activeRequestId = reqId;
        if (postSeq === 2) await new Promise<void>(resolve => { releaseAck = resolve; });
        return {
          status: 202,
          body: { receiptId: `rcp-leave-${postSeq}`, requestId: reqId, messageId: msgId, state: "running", replayed: false, runId: null },
        };
      }
      const msgMatch = /\/api\/agent\/v1\/messages\/([^/]+)$/.exec(url);
      if (call.method === "GET" && msgMatch) {
        const found = dynamicMessages.get(decodeURIComponent(msgMatch[1]!));
        return found ? { status: 200, body: found } : { status: 404, body: { message: "not found" } };
      }
      return null;
    },
  });

  renderAt(`/agent/${convA.id}`);
  await screen.findByRole("heading", { name: "原会话甲" });

  // 场景 1a：发送后首字尚未到达前切去会话 B；离页期间会话 A 请求已完结落库 -> 切回 A 必须 0 次误报
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "切走期间会完成的提问");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(postSeq).toBe(1));

  await userEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: "停留会话乙" }));
  await screen.findByRole("heading", { name: "停留会话乙" });

  // 模拟离页停留期间 req-leave-finished 已在服务端落库完结
  const doneUser1 = { ...dynamicMessages.get("msg-u-leave-1")!, state: "completed" as const, revision: 2 };
  const doneAssistant1 = messageFixture({
    id: "msg-a-leave-1",
    requestId: "req-leave-finished",
    role: "assistant",
    text: "离页期间已完成落库的答复",
    state: "completed",
  });
  dynamicMessages.set(doneUser1.id, doneUser1);
  dynamicMessages.set(doneAssistant1.id, doneAssistant1);
  snapA.messages.items = [doneUser1, doneAssistant1];
  snapA.activeRequestId = null;

  await userEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: "原会话甲" }));
  expect(await screen.findByText("离页期间已完成落库的答复")).toBeInTheDocument();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  expect(timingReports).toHaveLength(0);

  // 场景 1b：第二次发送后同样在首字前切去会话 B，切回会话 A 时仍在流式回放 -> 按 reconnected (clientTtftMs=null) 真实记录
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "切走后仍在流式生成的提问");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(postSeq).toBe(2));

  await userEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: "停留会话乙" }));
  await screen.findByRole("heading", { name: "停留会话乙" });

  await userEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  await userEvent.click(within(screen.getByRole("navigation", { name: "会话列表" })).getByRole("button", { name: "原会话甲" }));
  await screen.findByRole("heading", { name: "原会话甲" });
  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed && s.url.includes(convA.id))).toBe(true));

  await act(async () => releaseAck());
  const latestSseA = FakeEventSource.instances.filter(s => !s.closed && s.url.includes(convA.id)).at(-1)!;
  latestSseA.emit("text.delta", {
    requestId: "req-leave-streaming",
    messageId: "msg-a-leave-2",
    sequence: 2,
    text: "切回时仍在生成的流式正文",
    replace: true,
  });
  expect(await screen.findByText("切回时仍在生成的流式正文")).toBeInTheDocument();
  await waitFor(() => expect(timingReports).toHaveLength(1));
  expect(timingReports[0]!.requestId).toBe("req-leave-streaming");
  expect(timingReports[0]!.body.source).toBe("reconnected");
  expect(timingReports[0]!.body.clientTtftMs).toBeNull();
  expect(timingReports[0]!.body.submitToAckMs).toBeNull();
  expect(timingReports[0]!.body.ackToFirstDeltaMs).toBeNull();
});

it.each([false, true])("审计回归 2：收到首帧 delta 后 80ms 节流未触发前发生 SSE onReset，重连后绘制的 deltaToPaintMs 不包含断网空窗（ACK 在恢复后=%s）", async lateAck => {
  const conv = conversationFixture("conv-reset-80", "节流窗口断流回归");
  const snap = snapshotFixture(conv);
  const dynamicMessages = new Map<string, Message>();
  const timingReports: Array<{ requestId: string; body: ClientFirstDisplayTiming }> = [];
  let releaseAck!: () => void;
  let holdNextSnapshot = false;
  let releaseHeldSnapshot: (() => void) | null = null;

  installWorkbenchRoutes({
    conversations: [conv],
    snapshots: { [conv.id]: snap },
    onRequest: async (url, call) => {
      const timingMatch = /\/api\/agent\/v1\/requests\/([^/]+)\/client-timing$/.exec(url);
      if (call.method === "POST" && timingMatch) {
        timingReports.push({ requestId: decodeURIComponent(timingMatch[1]!), body: call.body as ClientFirstDisplayTiming });
        return { status: 200, body: { recorded: true } };
      }
      if (call.method === "GET" && url.endsWith(`/conversations/${conv.id}/snapshot`) && holdNextSnapshot) {
        holdNextSnapshot = false;
        await new Promise<void>(resolve => { releaseHeldSnapshot = resolve; });
        return { status: 200, body: snap };
      }
      if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
        const userMsg = messageFixture({
          id: "msg-u-r80",
          requestId: "req-r80",
          role: "user",
          text: (call.body as MessageInput).text,
          state: "running",
        });
        dynamicMessages.set(userMsg.id, userMsg);
        snap.messages.items = [userMsg];
        snap.activeRequestId = "req-r80";
        if (lateAck) await new Promise<void>(resolve => { releaseAck = resolve; });
        return {
          status: 202,
          body: { receiptId: "rcp-r80", requestId: "req-r80", messageId: userMsg.id, state: "running", replayed: false, runId: null },
        };
      }
      const msgMatch = /\/api\/agent\/v1\/messages\/([^/]+)$/.exec(url);
      if (call.method === "GET" && msgMatch) {
        const found = dynamicMessages.get(decodeURIComponent(msgMatch[1]!));
        return found ? { status: 200, body: found } : { status: 404, body: { message: "not found" } };
      }
      return null;
    },
  });

  renderAt(`/agent/${conv.id}`);
  await screen.findByRole("heading", { name: "节流窗口断流回归" });
  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed)).toBe(true));
  const sse1 = FakeEventSource.instances.find(s => !s.closed)!;

  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "80ms 内断线测试");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(snap.activeRequestId).toBe("req-r80"));

  // 首帧 delta 抵达后立即（<80ms 节流尚未触发、尚未挂载绘制）触发 SSE 断线，并让断网空窗持续 ~350ms
  sse1.emit("text.delta", { requestId: "req-r80", messageId: "msg-a-r80", sequence: 0, text: "未上屏旧帧", replace: true });
  expect(screen.queryByTestId("streaming-message")).toBeNull();
  holdNextSnapshot = true;
  act(() => sse1.onerror?.());

  await waitFor(() => expect(releaseHeldSnapshot).not.toBeNull());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  act(() => { releaseHeldSnapshot!(); });

  await waitFor(() => expect(FakeEventSource.instances.filter(s => !s.closed)).toHaveLength(1));
  const sse2 = FakeEventSource.instances.find(s => !s.closed)!;
  expect(sse2).not.toBe(sse1);

  sse2.emit("open", {});
  if (lateAck) await act(async () => releaseAck());
  sse2.emit("text.delta", { requestId: "req-r80", messageId: "msg-a-r80", sequence: 1, text: "重连后真正上屏帧", replace: true });
  expect(await screen.findByText("重连后真正上屏帧")).toBeInTheDocument();

  await waitFor(() => expect(timingReports).toHaveLength(1));
  const reported = timingReports[0]!.body;
  expect(reported.source).toBe("reconnected");
  expect(reported.clientTtftMs).toBeNull();
  expect(reported.submitToAckMs).toBeNull();
  expect(reported.ackToFirstDeltaMs).toBeNull();
  // rAF 时点只包含恢复后首帧的前端等待。
  expect(reported.streamOpenToFirstDeltaMs).toEqual(expect.any(Number));
  expect(reported.deltaToPaintMs).toBeLessThan(260);
  expect(reported.firstBatchChars).toBe("重连后真正上屏帧".length);
});

it("审计回归 3：提交返回 replayed=true 或即时 completed 回执时不绑定重试点击时间、不误报假 clientTtftMs", async () => {
  const conv = conversationFixture("conv-replay-filter", "幂等与即时完结过滤");
  const snap = snapshotFixture(conv);
  const dynamicMessages = new Map<string, Message>();
  const timingReports: Array<{ requestId: string; body: ClientFirstDisplayTiming }> = [];
  let postAttempt = 0;

  installWorkbenchRoutes({
    conversations: [conv],
    snapshots: { [conv.id]: snap },
    onRequest: (url, call) => {
      const timingMatch = /\/api\/agent\/v1\/requests\/([^/]+)\/client-timing$/.exec(url);
      if (call.method === "POST" && timingMatch) {
        timingReports.push({ requestId: decodeURIComponent(timingMatch[1]!), body: call.body as ClientFirstDisplayTiming });
        return { status: 200, body: { recorded: true } };
      }
      if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
        postAttempt += 1;
        if (postAttempt === 1) {
          // 模拟首次发送网络丢响应（服务端其实已受理），触发前端保留原 commandId 重试按钮
          throw new TypeError("response lost");
        }
        if (postAttempt === 2) {
          // 用户点击重试上次发送：服务端返回 replayed: true（请求在服务端仍在运行）
          const uMsg = messageFixture({ id: "msg-u-rep", requestId: "req-replayed-live", role: "user", text: (call.body as MessageInput).text, state: "running" });
          dynamicMessages.set(uMsg.id, uMsg);
          snap.messages.items = [uMsg];
          snap.activeRequestId = "req-replayed-live";
          return {
            status: 200,
            body: { receiptId: "rcp-rep", requestId: "req-replayed-live", messageId: uMsg.id, state: "running", replayed: true, runId: null },
          };
        }
        // 第 3 次提交：模拟即时完结（state: "completed", replayed: false）回执
        const uImm = messageFixture({ id: "msg-u-imm", requestId: "req-immediate-done", role: "user", text: (call.body as MessageInput).text, state: "completed" });
        const aImm = messageFixture({ id: "msg-a-imm", requestId: "req-immediate-done", role: "assistant", text: "即时完成无模型回合", state: "completed" });
        dynamicMessages.set(uImm.id, uImm);
        dynamicMessages.set(aImm.id, aImm);
        snap.messages.items = [...snap.messages.items, uImm, aImm];
        snap.activeRequestId = null;
        return {
          status: 202,
          body: { receiptId: "rcp-imm", requestId: "req-immediate-done", messageId: uImm.id, state: "completed", replayed: false, runId: null },
        };
      }
      const msgMatch = /\/api\/agent\/v1\/messages\/([^/]+)$/.exec(url);
      if (call.method === "GET" && msgMatch) {
        const found = dynamicMessages.get(decodeURIComponent(msgMatch[1]!));
        return found ? { status: 200, body: found } : { status: 404, body: { message: "not found" } };
      }
      return null;
    },
  });

  renderAt(`/agent/${conv.id}`);
  await screen.findByRole("heading", { name: "幂等与即时完结过滤" });
  await waitFor(() => expect(FakeEventSource.instances.some(s => !s.closed)).toBe(true));
  const stream = FakeEventSource.instances.find(s => !s.closed)!;

  // 1) 首次发送丢响应 -> 点击重试收到 replayed: true -> 随后收到流式 delta：不得以重试点击时刻伪造 submitted clientTtftMs
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "首次丢响应的请求");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  const retryBtn = await screen.findByRole("button", { name: "重试上次发送（保留原请求）" });
  await userEvent.click(retryBtn);
  await waitFor(() => expect(postAttempt).toBe(2));

  stream.emit("text.delta", { requestId: "req-replayed-live", messageId: "msg-a-rep", sequence: 1, text: "重放回执后的流式输出", replace: true });
  expect(await screen.findByText("重放回执后的流式输出")).toBeInTheDocument();
  await waitFor(() => expect(timingReports.some(r => r.requestId === "req-replayed-live")).toBe(true));
  const replayReport = timingReports.find(r => r.requestId === "req-replayed-live")!.body;
  expect(replayReport.source).toBe("reconnected");
  expect(replayReport.clientTtftMs).toBeNull();

  // 结束 req-replayed-live
  const doneRepUser = { ...dynamicMessages.get("msg-u-rep")!, state: "completed" as const, revision: 2 };
  const doneRepAssistant = messageFixture({ id: "msg-a-rep", requestId: "req-replayed-live", role: "assistant", text: "重放回执后的流式输出", state: "completed" });
  dynamicMessages.set(doneRepUser.id, doneRepUser);
  dynamicMessages.set(doneRepAssistant.id, doneRepAssistant);
  snap.activeRequestId = null;
  stream.emit("business", { eventId: "ev-rep-a", kind: "message.changed", entityId: doneRepAssistant.id, entityVersion: 1 });
  stream.emit("business", { eventId: "ev-rep-u", kind: "message.changed", entityId: doneRepUser.id, entityVersion: 2 });
  await waitFor(() => expect(screen.queryByTestId("streaming-message")).toBeNull());

  // 2) 发送收到 state="completed" 的即时完结回执：即使存在关联 assistant 消息，也不得上报 client-timing
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "即时完结操作");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(postAttempt).toBe(3));
  stream.emit("business", { eventId: "ev-imm-a", kind: "message.changed", entityId: "msg-a-imm", entityVersion: 1 });
  expect(await screen.findByText("即时完成无模型回合")).toBeInTheDocument();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  expect(timingReports.some(r => r.requestId === "req-immediate-done")).toBe(false);
});

it("欢迎页首发计入建会话等待，首字渲染早于 ACK 仍归属本次发送", async () => {
  const conv = conversationFixture("conv-welcome-time", "首发计时");
  const user = messageFixture({ id: "first-user", requestId: "first-turn", role: "user", text: "你好", state: "running" });
  let finishCreate!: () => void, finishAck!: () => void;
  const calls = installWorkbenchRoutes({ conversations: [conv], onRequest: async (url, call) => {
    if (call.method === "POST" && url.endsWith("/conversations")) {
      await new Promise<void>(resolve => { finishCreate = resolve; });
      return { status: 201, body: conv };
    }
    if (call.method === "POST" && url.endsWith(`/${conv.id}/messages`)) {
      await new Promise<void>(resolve => { finishAck = resolve; });
      return { status: 202, body: { requestId: user.requestId, messageId: user.id, state: "queued", replayed: false } };
    }
    if (url.endsWith("/messages/first-user")) return { status: 200, body: user };
    return null;
  } });
  renderAt("/agent");
  const input = screen.getByRole("textbox", { name: "消息输入" });
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { value: "你好" } });
  let now = 100;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(finishCreate).toBeTypeOf("function"));
    now = 600;
    await act(async () => finishCreate());
    await waitFor(() => expect(finishAck).toBeTypeOf("function"));
    await waitFor(() => expect(FakeEventSource.instances.some(stream => !stream.closed && stream.url.includes(conv.id))).toBe(true));
    const sse = FakeEventSource.instances.find(stream => !stream.closed && stream.url.includes(conv.id))!;
    sse.emit("open", {});
    now = 650;
    sse.emit("text.delta", { requestId: user.requestId, messageId: "first-reply", sequence: 0, text: "好" });
    await screen.findByText("好");
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
    const reports = () => calls.filter(call => call.url.endsWith("/first-turn/client-timing"));
    expect(reports()).toHaveLength(0);
    now = 900;
    await act(async () => finishAck());
    await waitFor(() => expect(reports()).toHaveLength(1));
    expect(reports()[0]!.body).toEqual({
      source: "submitted", clientTtftMs: 550, submitToAckMs: 800, ackToFirstDeltaMs: null,
      streamOpenToFirstDeltaMs: 50, deltaToPaintMs: 0, firstBatchChars: 1,
    });
  } finally { clock.mockRestore(); }
});

it.each([
  ["流式", "隐藏"], ["快照", "隐藏"], ["流式", "空正文"], ["快照", "空正文"],
] as const)("首字以可读正文的渲染机会为准 · %s/%s", async (via, scenario) => {
  const conversation = conversationFixture("visible-reply", "查看首字");
  const requestId = "req-visible-reply";
  const user = messageFixture({ id: "visible-user", requestId, role: "user", text: "请回复", state: "running" });
  const oldReply = messageFixture({ id: "historical-reply", requestId: "historical-turn", role: "assistant", text: "以前的回答" });
  const reply = messageFixture({ id: "visible-reply", requestId, role: "assistant", text: "" });
  const snapshot = snapshotFixture(conversation, { messages: [oldReply] });
  const hidden = scenario === "隐藏";
  if (hidden) {
    vi.stubGlobal("innerWidth", 960);
    snapshot.works = [{ id: "review-work", title: "分镜", revision: 1, createdAt: conversation.updatedAt, updatedAt: conversation.updatedAt,
      reviewGroups: [{ id: "review-work-script", title: "脚本", revision: 1, nextIntent: null, items: [] }] }];
  }
  const calls = installWorkbenchRoutes({ conversations: [conversation], snapshots: { [conversation.id]: snapshot }, onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith(`/${conversation.id}/messages`)) {
      return { status: 202, body: { requestId, messageId: user.id, state: "running", replayed: false } };
    }
    if (url.endsWith(`/messages/${user.id}`)) return { status: 200, body: user };
    // 单消息暂不可读时走生产代码的快照补读，保持本次发送与原 SSE。
    if (url.endsWith(`/messages/${reply.id}`)) return { status: 503, body: { code: "UNAVAILABLE", message: "请稍后重读" } };
    return null;
  } });
  renderAt(`/agent/${conversation.id}`);
  await screen.findByText(oldReply.text);
  if (hidden) fireEvent.click(await screen.findByRole("button", { name: "展开对话" }));
  const composer = screen.getByRole("textbox", { name: "消息输入" });
  // 历史消息可先于订阅显示。先确认本会话的连接存在，再冻结计时并发出首帧。
  const stream = await waitFor(() => {
    const active = FakeEventSource.instances.find(item => !item.closed && item.url.includes(conversation.id));
    expect(active).toBeDefined();
    return active!;
  });
  const reports = () => calls.filter(call => call.url.endsWith("/client-timing"));
  const frameOpportunity = () => act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  let sequence = 0;
  let now = 100;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const deliver = (text: string) => {
    if (via === "流式") {
      stream.emit("text.delta", { requestId, messageId: reply.id, sequence: sequence++, text });
    } else {
      const latest = { ...reply, revision: ++sequence, text };
      snapshot.messages.items = [oldReply, { ...user, revision: 2, state: "completed" }, latest];
      stream.emit("business", { eventId: `visible-reply-${sequence}`, kind: "message.changed", entityId: reply.id, entityVersion: sequence });
    }
  };
  try {
    fireEvent.change(composer, { target: { value: user.text } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByText(user.text);
    if (hidden) {
      fireEvent.click(screen.getByRole("button", { name: "关闭对话" }));
      expect(document.querySelector(".agent-chat")).toHaveAttribute("inert");
      now = 150;
      deliver("收");
      await screen.findByText("收");
      await frameOpportunity();
      expect(reports()).toHaveLength(0);
      now = 500;
      fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /展开对话/ }));
      expect(document.querySelector(".agent-chat")).not.toHaveAttribute("inert");
      expect(reports()).toHaveLength(0);
    } else {
      now = 150;
      deliver("\n \t\n");
      if (via === "流式") await screen.findByTestId("streaming-message");
      else await waitFor(() => expect(document.querySelector(`[data-message-id="${reply.id}"]`)).toBeInTheDocument());
      await frameOpportunity();
      expect(reports()).toHaveLength(0);
      now = 200;
      deliver("---\n\n```md\n```\n\n> \n\n");
      await screen.findByText("md", { selector: ".agent-code-language" });
      await frameOpportunity();
      expect(reports()).toHaveLength(0);
      now = 500;
      deliver("收");
    }
    expect(await screen.findByText("收")).toBeInTheDocument();
    await waitFor(() => expect(reports()).toHaveLength(1));
    expect(reports()[0]!.url).toContain(requestId);
    expect(reports()[0]!.body).toMatchObject({ source: "submitted", clientTtftMs: 400, ackToFirstDeltaMs: hidden ? 50 : 400,
      deltaToPaintMs: hidden ? 350 : 0, firstBatchChars: 1 });
    deliver(via === "流式" ? "到" : "收到");
    await screen.findByText("收到");
    await frameOpportunity();
    expect(reports()).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

it.each(["已保存本次成果。", "好"])("工具占位先落库，只有后到的正式答复「%s」获得首字计时", async finalText => {
  const conv = conversationFixture("conv-tool-then-text", "工具与首字");
  const head = artifactFixture("tool-artifact", "工具结果", "rev-tool", 1);
  const user = messageFixture({ id: "tool-user", requestId: "tool-turn", role: "user", text: "生成", state: "running" });
  const assistant = messageFixture({ id: "tool-answer", requestId: user.requestId, role: "assistant", text: "已保存本次成果。", state: "running",
    references: { artifacts: [{ artifactId: head.id, revisionId: head.revisionId }], proposalIds: [], runIds: [], materialBatchIds: [] } });
  let ack!: () => void;
  const calls = installWorkbenchRoutes({ conversations: [conv], snapshots: { [conv.id]: snapshotFixture(conv, { artifacts: [head] }) },
    onRequest: async (url, call) => {
      if (call.method === "POST" && url.endsWith(`/${conv.id}/messages`)) {
        await new Promise<void>(resolve => { ack = resolve; });
        return { status: 202, body: { requestId: user.requestId, messageId: user.id, state: "running", replayed: false } };
      }
      if (url.endsWith("/messages/tool-user")) return { status: 200, body: user };
      if (url.endsWith("/messages/tool-answer")) return { status: 200, body: assistant };
      if (url.endsWith("/artifacts/tool-artifact")) return { status: 200, body: head };
      return null;
    } });
  renderAt(`/agent/${conv.id}`);
  await screen.findByRole("heading", { name: conv.title });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "生成");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  const stream = FakeEventSource.instances.find(s => !s.closed)!;
  const emit = () => stream.emit("business", { eventId: `tool-ev-${assistant.revision}`, kind: "message.changed", entityId: assistant.id, entityVersion: assistant.revision });
  let now = performance.now() + 10;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    emit();
    await screen.findByText("已保存本次成果。");
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
    now += 2000;
    assistant.revision++;
    assistant.state = "completed";
    assistant.text = finalText;
    emit();
    await waitFor(() => expect(document.querySelector('[data-message-id="tool-answer"]')).toHaveAttribute("data-state", "completed"));
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
    now += 10;
    await act(async () => ack());
    const reports = calls.filter(call => call.url.endsWith("/tool-turn/client-timing"));
    expect(reports).toHaveLength(1);
    const timing = reports[0]!.body as ClientFirstDisplayTiming;
    expect(timing).toMatchObject({ source: "submitted", firstBatchChars: finalText.length, ackToFirstDeltaMs: null, deltaToPaintMs: 0 });
    expect(timing.clientTtftMs).toBeGreaterThanOrEqual(2000);
    expect(timing.submitToAckMs! - timing.clientTtftMs!).toBe(10);
  } finally { clock.mockRestore(); }
});

it.each(["replayed", "completed", "error"] as const)("先到的流式渲染不会认领 %s 回执的点击", async kind => {
  const conv = conversationFixture("conv-unclaimed", "回执归属");
  let release!: () => void;
  const calls = installWorkbenchRoutes({ conversations: [conv], snapshots: { [conv.id]: snapshotFixture(conv) }, onRequest: async (url, call) => {
    if (call.method === "POST" && url.endsWith(`/${conv.id}/messages`)) {
      await new Promise<void>(resolve => { release = resolve; });
      if (kind === "error") throw new TypeError("response lost");
      return { status: 200, body: { requestId: "running-turn", messageId: "user-old", state: kind === "completed" ? "completed" : "running", replayed: kind === "replayed" } };
    }
    if (url.endsWith("/messages/user-old")) return { status: 200, body: messageFixture({ id: "user-old", requestId: "running-turn", role: "user", text: "上次请求" }) };
    return null;
  } });
  renderAt(`/agent/${conv.id}`);
  await screen.findByRole("heading", { name: conv.title });
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "当前点击");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  const stream = FakeEventSource.instances.find(s => !s.closed)!;
  stream.emit("text.delta", { requestId: "running-turn", messageId: "old-reply", sequence: 3, replace: true, text: "已有回复" });
  await screen.findByText("已有回复");
  await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  await act(async () => release());
  const reports = calls.filter(call => call.url.endsWith("/running-turn/client-timing"));
  expect(reports).toHaveLength(1);
  expect(reports[0]!.body).toMatchObject({ source: "reconnected", clientTtftMs: null, submitToAckMs: null, ackToFirstDeltaMs: null });
});

it.each([
  ["503 后成功", [503, 200]], ["网络错误后成功", ["network", 200]], ["持续 503", [503, 503]], ["永久 4xx", [403]],
] as const)("首字上报有界重试 · %s", async (_case, statuses) => {
  const sample: ClientFirstDisplayTiming = { source: "reconnected", clientTtftMs: null, submitToAckMs: null, ackToFirstDeltaMs: null,
    streamOpenToFirstDeltaMs: 10, deltaToPaintMs: 15, firstBatchChars: 1 };
  let attempt = 0;
  const calls = installFetch(() => {
    const status = statuses[attempt++];
    if (status === "network") throw new TypeError("network");
    expect(status).toBeDefined();
    return { status: status!, body: {} };
  });
  await reportClientTurnTiming("retry-sample", sample);
  expect(calls.map(call => call.body)).toEqual(statuses.map(() => sample));
});

it("首帧先于 ACK、渲染晚于 ACK 时保留真实回执耗时，复用旧流排除阅读时间", () => {
  let now = 0;
  const reports = vi.fn();
  const tracker = new TurnClientTimingTracker({ now: () => now, report: reports });
  tracker.markStreamSubscribed("conv", null);
  now = 10_000;
  tracker.markSubmitStart("cmd", "conv");
  now += 30;
  tracker.markFirstVisibleArrival("conv", "req", 1, "delta");
  now += 20;
  tracker.bindRequest("cmd", "conv", "req");
  now += 10;
  tracker.markFirstPainted("req");
  expect(reports).toHaveBeenCalledExactlyOnceWith("req", {
    source: "submitted", clientTtftMs: 60, submitToAckMs: 50, ackToFirstDeltaMs: null,
    streamOpenToFirstDeltaMs: null, deltaToPaintMs: 30, firstBatchChars: 1,
  });
});

it("两秒断流跨过未确认命令，恢复样本只计重开到首字与下一帧", () => {
  let now = 0;
  const reports = vi.fn();
  const tracker = new TurnClientTimingTracker({ now: () => now, report: reports });
  tracker.markStreamSubscribed("conv", null);
  tracker.markSubmitStart("cmd", "conv");
  tracker.handleStreamReset("conv");
  now = 2000;
  tracker.markStreamSubscribed("conv", "req");
  now += 10;
  tracker.markFirstVisibleArrival("conv", "req", 2, "delta");
  tracker.bindRequest("cmd", "conv", "req");
  now += 20;
  tracker.markFirstPainted("req");
  expect(reports).toHaveBeenCalledExactlyOnceWith("req", {
    source: "reconnected", clientTtftMs: null, submitToAckMs: null, ackToFirstDeltaMs: null,
    streamOpenToFirstDeltaMs: 10, deltaToPaintMs: 20, firstBatchChars: 2,
  });
});

it("首字上报暂时失败后离页会取消待发重试", async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const tracker = new TurnClientTimingTracker();
    tracker.markFirstVisibleArrival("conv", "req", 1, "delta");
    tracker.markFirstPainted("req");
    await vi.advanceTimersByTimeAsync(1);
    tracker.endPage();
    await vi.advanceTimersByTimeAsync(200);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

describe("SSE 断流有界慢试与业务快照完整重连", () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const snapshotCount = (calls: FetchCall[], id: string) => calls.filter(call => call.url.endsWith(`/${id}/snapshot`)).length;

  function stubPageState() {
    let visibility: DocumentVisibilityState = "visible", online = true;
    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState");
    const origOnline = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
    return {
      setVisibility(next: DocumentVisibilityState) { visibility = next; document.dispatchEvent(new Event("visibilitychange")); },
      setOnline(next: boolean, dispatch = true) { online = next; if (dispatch) window.dispatchEvent(new Event(next ? "online" : "offline")); },
      restore() {
        if (origVis) Object.defineProperty(document, "visibilityState", origVis);
        else delete (document as unknown as Record<string, unknown>).visibilityState;
        if (origOnline) Object.defineProperty(navigator, "onLine", origOnline);
        else delete (navigator as unknown as Record<string, unknown>).onLine;
      },
    };
  }

  it("维护 2 分钟不切页由有界慢试自愈，保留草稿且只订阅一次", async () => {
    const conv = conversationFixture("maint-2m", "维护恢复");
    const f = productionFixture(conv);
    const run: Run = { ...f.run, id: "run-maint", state: "running", revision: 1 };
    f.snapshot.runs.items = [run];
    let maintenance = false, cursor = "cursor-init";
    const calls = installWorkbenchRoutes({
      conversations: [conv],
      snapshots: { [conv.id]: f.snapshot },
      onRequest: url => {
        if (url.endsWith("/bootstrap")) return { status: 200, body: f.bootstrap };
        if (url.endsWith(`/${conv.id}/snapshot`)) {
          return maintenance ? { status: 503, body: { code: "UNAVAILABLE", message: "维护中" } } : { status: 200, body: { ...f.snapshot, eventCursor: cursor } };
        }
        if (url.endsWith(`/runs/${run.id}`)) return { status: 200, body: { ...run, state: "succeeded", revision: 2 } };
        return null;
      },
    });
    const env = stubPageState();
    vi.useFakeTimers();
    try {
      renderAt(`/agent/${conv.id}`);
      await advance(0);
      await act(async () => { await vi.dynamicImportSettled(); });
      fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "保留草稿" } });
      const base = snapshotCount(calls, conv.id);

      maintenance = true;
      act(() => FakeEventSource.instances[0]!.onerror?.());
      expect(screen.getByText("进展暂未同步")).toBeInTheDocument();
      // 300ms 延迟 + 6 次指数快退（30s）后露出耗尽提示与手工重连入口。
      await advance(30_300);
      expect(snapshotCount(calls, conv.id) - base).toBe(6);
      expect(screen.getByText(/连接尚未恢复/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "重新连接" })).toBeInTheDocument();

      // 维护延续至 2 分钟：前两次 30s 慢试仍失败且保持耗尽提示；2 分钟后恢复，第 3 次慢试自动重建单条 SSE。
      await advance(60_000);
      expect(snapshotCount(calls, conv.id) - base).toBe(8);
      expect(screen.getByText(/连接尚未恢复/)).toBeInTheDocument();
      maintenance = false; cursor = "cursor-after-2m";
      await advance(30_000);
      expect(snapshotCount(calls, conv.id) - base).toBe(9);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(FakeEventSource.instances.filter(s => !s.closed)).toEqual([FakeEventSource.instances[1]]);
      expect(FakeEventSource.instances[1]!.url).toContain("cursor=cursor-after-2m");
      expect(screen.queryByText("进展暂未同步")).toBeNull();
      expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留草稿");

      // 恢复后慢试定时器已清，后续 SSE 实时事件正常同步。
      await advance(120_000);
      expect(snapshotCount(calls, conv.id) - base).toBe(9);
      expect(FakeEventSource.instances).toHaveLength(2);
      FakeEventSource.instances[1]!.emit("business", {
        eventId: "ev-maint-done", cursor: "c2", conversationId: conv.id, kind: "run.changed", entityId: run.id, entityVersion: 2, notification: "quiet", createdAt: "2026-01-01T00:02:10Z",
      });
      await advance(0);
      expect(calls.some(call => call.url.endsWith(`/runs/${run.id}`))).toBe(true);
    } finally { vi.useRealTimers(); env.restore(); }
  });

  it("断流时同会话业务快照走完整 reset 并清慢试，正常连接不重连，断流前在途快照不覆盖或空清提示", async () => {
    const conv = conversationFixture("biz-reset", "业务重连");
    const f = productionFixture(conv);
    const offArt = artifactFixture("art-off", "旧页外稿", "rev-off-1", 1);
    const offRun: Run = { ...f.run, id: "run-off", state: "succeeded", revision: 1 };
    f.snapshot.artifacts.items = [...f.snapshot.artifacts.items, offArt];
    f.snapshot.runs.items = [offRun];
    let outage = false, cursor = "cursor-1", omitOffPage = false, rev = conv.revision, title = conv.title;
    let deferNextSnapshot = false;
    let resolveDeferred!: (r: RouteResult) => void;

    const calls = installWorkbenchRoutes({
      conversations: [conv],
      snapshots: { [conv.id]: f.snapshot },
      onRename: (_id, call) => { title = (call.body as { title: string }).title; rev++; return { status: 200, body: { ...conv, title, revision: rev } }; },
      onRequest: (url, call) => {
        if (url.endsWith("/bootstrap")) return { status: 200, body: f.bootstrap };
        if (url.endsWith(`/${conv.id}/snapshot`)) {
          if (deferNextSnapshot) { deferNextSnapshot = false; return new Promise<RouteResult>(resolve => { resolveDeferred = resolve; }); }
          if (outage) return { status: 503, body: { code: "UNAVAILABLE", message: "维护中" } };
          return {
            status: 200,
            body: {
              ...f.snapshot,
              conversation: { ...conv, title, revision: rev },
              artifacts: { ...f.snapshot.artifacts, items: omitOffPage ? f.snapshot.artifacts.items.filter(i => i.id !== offArt.id) : f.snapshot.artifacts.items },
              runs: { ...f.snapshot.runs, items: omitOffPage ? [f.run] : f.snapshot.runs.items },
              eventCursor: cursor,
            },
          };
        }
        if (call.method === "POST" && url.endsWith("/acceptances")) {
          f.snapshot.proposals.items = [{ ...f.proposal, state: "accepted", revision: 2, acceptedRunId: f.run.id }];
          omitOffPage = true; cursor = "cursor-accepted";
          return { status: 202, body: { receiptId: "rec-1", replayed: false, run: f.run } };
        }
        if (url.endsWith(`/artifacts/${offArt.id}`)) return { status: 200, body: { ...offArt, title: "新页外稿", revisionId: "rev-off-2", revisionNumber: 2 } };
        if (url.endsWith(`/runs/${offRun.id}`)) return { status: 200, body: { ...offRun, revision: 2 } };
        return null;
      },
    });
    const env = stubPageState();
    vi.useFakeTimers();
    try {
      renderAt(`/agent/${conv.id}`);
      await advance(0);
      await act(async () => { await vi.dynamicImportSettled(); });
      const rename = (nextTitle: string) => {
        fireEvent.click(screen.getByRole("button", { name: "重命名当前对话" }));
        const input = screen.getByRole("textbox", { name: "会话名称" });
        fireEvent.change(input, { target: { value: nextTitle } });
        fireEvent.keyDown(input, { key: "Enter" });
      };

      // 1) 正常连接时普通业务刷新不重订阅 SSE。
      rename("正常改名");
      await advance(0);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(FakeEventSource.instances[0]!.closed).toBe(false);

      // 2) 断流前已在途的普通快照在断流后返回：不覆盖视图、不重订阅、不空清重连提示。
      fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "保留业务草稿" } });
      deferNextSnapshot = true;
      rename("断流前在途改名");
      await advance(0);
      outage = true;
      act(() => FakeEventSource.instances[0]!.onerror?.());
      await act(async () => {
        resolveDeferred({
          status: 200,
          body: { ...f.snapshot, messages: { ...f.snapshot.messages, items: [messageFixture({ id: "m-stale", role: "assistant", text: "断流前过时内容" })] }, eventCursor: "cursor-stale" },
        });
      });
      expect(screen.queryByText("断流前过时内容")).toBeNull();
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(screen.getByText("进展暂未同步")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "重新连接" })).toBeInTheDocument();

      // 3) 耗尽快退进入慢试后，服务端恢复，点「确认制作」触发普通 refreshSnapshot：补读页外引用、推游标只订阅一次并清慢试。
      await advance(30_300);
      expect(screen.getByText(/连接尚未恢复/)).toBeInTheDocument();
      outage = false;
      const artReads = calls.filter(c => c.url.endsWith(`/artifacts/${offArt.id}`)).length;
      const runReads = calls.filter(c => c.url.endsWith(`/runs/${offRun.id}`)).length;
      fireEvent.click(screen.getAllByRole("button", { name: "确认制作" })[0]!);
      await advance(0);
      expect(calls.filter(c => c.url.endsWith(`/artifacts/${offArt.id}`)).length).toBe(artReads + 1);
      expect(calls.filter(c => c.url.endsWith(`/runs/${offRun.id}`)).length).toBe(runReads + 1);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(FakeEventSource.instances[1]!.url).toContain("cursor=cursor-accepted");
      expect(screen.queryByText("进展暂未同步")).toBeNull();
      expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留业务草稿");

      const afterReset = snapshotCount(calls, conv.id);
      await advance(120_000);
      expect(snapshotCount(calls, conv.id)).toBe(afterReset);
      expect(FakeEventSource.instances).toHaveLength(2);
    } finally { vi.useRealTimers(); env.restore(); }
  });

  it("前台在线持续每 30 秒慢试不放弃，后台与离线暂停、前台与 online 立即恢复，切会话与卸载清理", async () => {
    const convA = conversationFixture("cap-a", "慢试 A"), convB = conversationFixture("cap-b", "慢试 B");
    let failA = false, failB = false, cursorA = "ca-1", cursorB = "cb-1";
    const calls = installWorkbenchRoutes({
      conversations: [convA, convB],
      snapshots: { [convA.id]: snapshotFixture(convA), [convB.id]: snapshotFixture(convB) },
      onRequest: url => {
        if (url.endsWith(`/${convA.id}/snapshot`)) return failA ? { status: 503, body: { code: "UNAVAILABLE", message: "A 维护" } } : { status: 200, body: { ...snapshotFixture(convA), eventCursor: cursorA } };
        if (url.endsWith(`/${convB.id}/snapshot`)) return failB ? { status: 503, body: { code: "UNAVAILABLE", message: "B 维护" } } : { status: 200, body: { ...snapshotFixture(convB), eventCursor: cursorB } };
        return null;
      },
    });
    const stabilize = async () => { FakeEventSource.instances.at(-1)!.emit("open", null); await advance(1500); };
    const env = stubPageState();
    vi.useFakeTimers();
    try {
      const rendered = renderAt(`/agent/${convA.id}`);
      await advance(0);
      await stabilize();

      // 1) 6 次快退后进入每 30 秒可见在线持续慢试（不再因固定次数永久放弃），耗尽提示与手工入口保留。
      failA = true;
      const baseA = snapshotCount(calls, convA.id);
      act(() => FakeEventSource.instances.at(-1)!.onerror?.());
      await advance(30_300);
      expect(snapshotCount(calls, convA.id) - baseA).toBe(6);
      await advance(180_000);
      expect(snapshotCount(calls, convA.id) - baseA).toBe(12);
      expect(screen.getByText(/连接尚未恢复/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "重新连接" })).toBeInTheDocument();
      await advance(180_000);
      expect(snapshotCount(calls, convA.id) - baseA).toBe(18);

      // 2) 慢试期切后台不发请求，回前台立即恢复并只订阅一次。
      await act(async () => { env.setOnline(true, true); });
      await advance(30_000);
      const beforeHidden = snapshotCount(calls, convA.id);
      act(() => { env.setVisibility("hidden"); });
      await advance(120_000);
      expect(snapshotCount(calls, convA.id)).toBe(beforeHidden);
      failA = false; cursorA = "ca-visible";
      const streamsBeforeVis = FakeEventSource.instances.length;
      await act(async () => { env.setVisibility("visible"); });
      expect(snapshotCount(calls, convA.id)).toBe(beforeHidden + 1);
      expect(FakeEventSource.instances).toHaveLength(streamsBeforeVis + 1);
      expect(FakeEventSource.instances.at(-1)!.url).toContain("cursor=ca-visible");
      await stabilize();

      // 3) 慢试期离线不发请求（可见事件也不发），online 立即恢复。
      failA = true;
      act(() => FakeEventSource.instances.at(-1)!.onerror?.());
      await advance(30_300);
      const beforeOffline = snapshotCount(calls, convA.id);
      act(() => { env.setOnline(false, true); });
      await advance(120_000);
      await act(async () => { env.setVisibility("visible"); });
      expect(snapshotCount(calls, convA.id)).toBe(beforeOffline);
      failA = false; cursorA = "ca-online";
      const streamsBeforeOnline = FakeEventSource.instances.length;
      await act(async () => { env.setOnline(true, true); });
      expect(snapshotCount(calls, convA.id)).toBe(beforeOffline + 1);
      expect(FakeEventSource.instances).toHaveLength(streamsBeforeOnline + 1);
      expect(FakeEventSource.instances.at(-1)!.url).toContain("cursor=ca-online");
      await stabilize();

      // 4) 切会话与卸载均彻底清理慢试定时器与事件监听。
      failA = true;
      act(() => FakeEventSource.instances.at(-1)!.onerror?.());
      await advance(30_300);
      const aBeforeSwitch = snapshotCount(calls, convA.id);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: convB.title })); });
      await advance(120_000);
      expect(snapshotCount(calls, convA.id)).toBe(aBeforeSwitch);
      expect(FakeEventSource.instances.filter(s => !s.closed)).toHaveLength(1);
      expect(FakeEventSource.instances.at(-1)!.url).toContain(convB.id);

      failB = true;
      act(() => FakeEventSource.instances.at(-1)!.onerror?.());
      await advance(30_300);
      const bBeforeUnmount = snapshotCount(calls, convB.id);
      const streamsBeforeUnmount = FakeEventSource.instances.length;
      rendered.unmount();
      failB = false;
      await advance(120_000);
      act(() => { env.setOnline(true, true); env.setVisibility("visible"); });
      expect(snapshotCount(calls, convB.id)).toBe(bBeforeUnmount);
      expect(FakeEventSource.instances).toHaveLength(streamsBeforeUnmount);
    } finally { vi.useRealTimers(); env.restore(); }
  });
});

describe("设置页往返保原会话与供应商余额不足跨供应商切换", () => {
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="router-location">{location.pathname}{location.search}</output>;
  }

  function renderTrackedAt(path: string) {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <LocationProbe />
        <Routes>
          <Route path="/agent" element={<AgentWorkbench />} />
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it("从 /agent 新建上传跳 /agent/:id 后，点失败条「切换文本模型」及其他设置页再返回，精准留在原会话并保留已上传与草稿", async () => {
    const created = conversationFixture("conv-upload-stay", "上传后新会话", 1);
    const snap = snapshotFixture(created, {
      messages: [
        messageFixture({ id: "msg-stay-u1", requestId: "req-stay-fail", role: "user", text: "帮我审一下这段素材", state: "failed" }),
        messageFixture({
          id: "ntc-stay-fail",
          requestId: "req-stay-fail",
          role: "system_notice",
          kind: "notice",
          text: "本回合执行失败（当前文本模型供应商余额不足 HTTP 429），已提交的内容保持不变；请切换其他供应商文本模型。",
        }),
      ],
    });
    const calls = installWorkbenchRoutes({
      conversations: [],
      snapshots: { [created.id]: snap },
      onCreate: () => ({ status: 201, body: created }),
    });
    vi.spyOn(agentApi, "uploadFile").mockResolvedValue({
      conversation: { ...created, revision: 2 },
      attachment: {
        source: { artifactId: "art-stay-up1", revisionId: "rev-stay-up1" },
        blobId: "blob-stay-up1",
        mimeType: "image/png",
        durationMs: null,
        facts: {
          fileName: "stay-ref.png",
          sizeBytes: 128,
          rights: "owned_or_licensed",
          width: 256,
          height: 144,
        },
      },
    });

    renderTrackedAt("/agent");
    expect(screen.getByTestId("router-location")).toHaveTextContent("/agent");
    const composer = await screen.findByRole("textbox", { name: "消息输入" });
    await userEvent.type(composer, "保留中的草稿内容");

    // 1) 在 /agent 发起上传并确认，路由跳至 /agent/conv-upload-stay，且加载该会话失败通知
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][aria-label="选择本地素材"]')!;
    await userEvent.upload(fileInput, new File([new Uint8Array([137, 80, 78, 71])], "stay-ref.png", { type: "image/png" }));
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));

    await waitFor(() => expect(screen.getByTestId("router-location")).toHaveTextContent(`/agent/${created.id}`));
    expect(await screen.findByText("stay-ref.png")).toBeVisible();
    const switchBtn = await screen.findByRole("button", { name: "前往模型配置" });

    // 2) 点击失败条「切换文本模型」（修复 openModelsSettings 陈旧空路径闭包）：必须停留在 /agent/:id?page=models
    await userEvent.click(switchBtn);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.getByTestId("router-location")).toHaveTextContent(`/agent/${created.id}?page=models`);
    await screen.findByRole("region", { name: "模型配置" });

    // 3) 点设置页「返回对话」：必须回到 /agent/:id 原会话，保留已上传附件与草稿，不落回 /agent 新对话
    await userEvent.click(screen.getByRole("button", { name: "返回对话" }));
    expect(screen.getByTestId("router-location")).toHaveTextContent(`/agent/${created.id}`);
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留中的草稿内容");
    expect(screen.getByText("stay-ref.png")).toBeVisible();
    expect(screen.getByText("帮我审一下这段素材")).toBeVisible();

    // 4) 核验其他设置页路径（左侧栏「打开免费服务」→「返回当前对话」）同样精准回到 /agent/:id
    const nav = within(screen.getByRole("navigation", { name: "主导航" }));
    await userEvent.click(nav.getByRole("button", { name: "打开免费服务" }));
    expect(screen.getByTestId("router-location")).toHaveTextContent(`/agent/${created.id}?page=services`);
    await userEvent.click(nav.getByRole("button", { name: "返回当前对话" }));
    expect(screen.getByTestId("router-location")).toHaveTextContent(`/agent/${created.id}`);
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留中的草稿内容");
    expect(screen.getByText("stay-ref.png")).toBeVisible();
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/conversations"))).toHaveLength(1);
  });

  it("余额不足系统通知仅依据末尾「可改用『MODEL_ID』。」结合当前可用文本模型预填，不猜测历史/默认、过期不建议、非系统消息只当文本", async () => {
    const cfgAlphaPro = {
      binding: { providerId: "cfg-aaaa11111111111111111111", modelId: "alpha-pro", connectionId: "conn-ephemeral-1", configurationRevisionId: "cfg-aaaa11111111111111111111" },
      name: "Alpha Pro",
      kind: "text" as const,
      features: [],
      availability: "configured" as const,
      verificationNote: "",
      isDefault: true,
    };
    const cfgAlphaMini = {
      binding: { providerId: "cfg-aaaa22222222222222222222", modelId: "alpha-mini", connectionId: "conn-ephemeral-2", configurationRevisionId: "cfg-aaaa22222222222222222222" },
      name: "Alpha Mini",
      kind: "text" as const,
      features: [],
      availability: "configured" as const,
      verificationNote: "",
      isDefault: false,
    };
    const cfgBetaFlash = {
      binding: { providerId: "cfg-bbbb11111111111111111111", modelId: "beta-flash", connectionId: "conn-ephemeral-3", configurationRevisionId: "cfg-bbbb11111111111111111111" },
      name: "Beta Flash",
      kind: "text" as const,
      features: [],
      availability: "configured" as const,
      verificationNote: "",
      isDefault: false,
    };
    const cfgBetaUnavailable = {
      ...cfgBetaFlash,
      binding: { ...cfgBetaFlash.binding, modelId: "retired-beta" },
      name: "Retired Beta",
      availability: "unavailable" as const,
    };

    const noticeWithRec = "本回合执行失败（当前文本模型供应商余额不足 HTTP 429），已提交的内容保持不变。可改用「beta-flash」。";
    const noticeWithoutRec = "本回合执行失败（当前文本模型供应商余额不足 HTTP 429），已提交的内容保持不变；请切换其他供应商文本模型。";

    // 1) 真实余额不足 system_notice 末尾含「可改用「beta-flash」。」且当前唯一可用 -> 展示预填按钮、不发管理员连接查询、不自动发送、保留原草稿、隐藏「重试本轮」
    const convRec = conversationFixture("conv-quota-rec", "余额不足带系统推荐", 1);
    const snapRec = snapshotFixture(convRec, {
      messages: [
        messageFixture({ id: "msg-qr-u1", requestId: "req-qr-1", role: "user", text: "帮我继续改这段镜头", state: "failed" }),
        messageFixture({ id: "ntc-qr-1", requestId: "req-qr-1", role: "system_notice", kind: "notice", text: noticeWithRec }),
      ],
    });
    const callsRec = installWorkbenchRoutes({
      conversations: [convRec],
      snapshots: { [convRec.id]: snapRec },
      onRequest: url => url.endsWith("/bootstrap")
        ? { status: 200, body: { ...BOOTSTRAP, accountRole: "creator", models: [cfgAlphaPro, cfgAlphaMini, cfgBetaFlash] } }
        : null,
    });
    const view1 = renderTrackedAt(`/agent/${convRec.id}`);
    const switchBetaBtn = await screen.findByRole("button", { name: "填入「切换到 Beta Flash」" });
    expect(screen.queryByRole("button", { name: "切到 Beta Flash" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Alpha Mini/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试本轮" })).toBeNull();
    expect(callsRec.some(c => c.url.includes("/settings/model-connections"))).toBe(false);

    const composer1 = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(composer1, "把第3秒换成另一个镜头");
    await userEvent.click(switchBetaBtn);
    expect(composer1).toHaveValue("切换到 beta-flash，请继续处理：\n把第3秒换成另一个镜头");
    expect(screen.getByText("已填入，发送后才切换。")).toBeVisible();
    expect(callsRec.filter(c => c.method === "POST" || c.method === "PUT" || c.method === "PATCH")).toHaveLength(0);

    await userEvent.clear(composer1);
    expect(screen.queryByText("已填入手动换模文案（尚未切换），确认后发送生效。")).toBeNull();
    await userEvent.click(switchBetaBtn);
    expect(composer1).toHaveValue("切换到 beta-flash");
    expect(screen.getByText("已填入，发送后才切换。")).toBeVisible();
    view1.unmount();

    // 2) 无推荐句的余额不足通知（即使全局配置了多型号、默认已变更或有切模型历史）-> 绝不自行猜测推荐任何型号，保留「切换文本模型」入口
    const convNoRec = conversationFixture("conv-quota-norec", "无推荐余额不足", 1);
    const snapNoRec = snapshotFixture(convNoRec, {
      messages: [
        messageFixture({ id: "msg-qnr-u0", requestId: "req-qnr-0", role: "user", text: "切换到 alpha-pro", state: "completed" }),
        messageFixture({ id: "msg-qnr-a0", requestId: "req-qnr-0", role: "assistant", text: "本对话后续将使用文本模型 alpha-pro。", state: "completed" }),
        messageFixture({ id: "msg-qnr-u1", requestId: "req-qnr-1", role: "user", text: "继续剪片", state: "failed" }),
        messageFixture({ id: "ntc-qnr-1", requestId: "req-qnr-1", role: "system_notice", kind: "notice", text: noticeWithoutRec }),
      ],
    });
    installWorkbenchRoutes({
      conversations: [convNoRec],
      snapshots: { [convNoRec.id]: snapNoRec },
      onRequest: url => url.endsWith("/bootstrap")
        ? { status: 200, body: { ...BOOTSTRAP, models: [{ ...cfgAlphaPro, isDefault: false }, cfgAlphaMini, { ...cfgBetaFlash, isDefault: true }] } }
        : null,
    });
    const view2 = renderTrackedAt(`/agent/${convNoRec.id}`);
    expect(await screen.findByRole("button", { name: "前往模型配置" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /切到 |填入「切换到 / })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试本轮" })).toBeNull();
    view2.unmount();

    // 3) 推荐型号已停用/不在当前可用池或同名重复（歧义）-> 过期/歧义不建议
    const convStale = conversationFixture("conv-quota-stale", "过期或同名推荐拦截", 1);
    const snapStale = snapshotFixture(convStale, {
      messages: [
        messageFixture({ id: "msg-qs-u1", requestId: "req-qs-1", role: "user", text: "继续处理", state: "failed" }),
        messageFixture({
          id: "ntc-qs-1",
          requestId: "req-qs-1",
          role: "system_notice",
          kind: "notice",
          text: "本回合执行失败（当前文本模型供应商余额不足 HTTP 429）。可改用「retired-beta」。",
        }),
      ],
    });
    installWorkbenchRoutes({
      conversations: [convStale],
      snapshots: { [convStale.id]: snapStale },
      onRequest: url => url.endsWith("/bootstrap")
        ? { status: 200, body: { ...BOOTSTRAP, models: [cfgAlphaPro, cfgBetaUnavailable] } }
        : null,
    });
    const view3 = renderTrackedAt(`/agent/${convStale.id}`);
    expect(await screen.findByRole("button", { name: "前往模型配置" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /切到 |填入「切换到 / })).toBeNull();
    view3.unmount();

    // 同名重复（两个已配置条目共用 beta-flash）-> 不给有歧义的预填按钮
    const cfgBetaDup = {
      ...cfgBetaFlash,
      binding: { ...cfgBetaFlash.binding, providerId: "cfg-bbbb22222222222222222222", connectionId: "conn-ephemeral-4", configurationRevisionId: "cfg-bbbb22222222222222222222" },
    };
    installWorkbenchRoutes({
      conversations: [convRec],
      snapshots: { [convRec.id]: snapRec },
      onRequest: url => url.endsWith("/bootstrap")
        ? { status: 200, body: { ...BOOTSTRAP, models: [cfgAlphaPro, cfgBetaFlash, cfgBetaDup] } }
        : null,
    });
    const view4 = renderTrackedAt(`/agent/${convRec.id}`);
    expect(await screen.findByRole("button", { name: "前往模型配置" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /切到 |填入「切换到 / })).toBeNull();
    view4.unmount();

    // 4) 非 system_notice 消息（user / assistant 正文含相同字样）-> 严格只当普通文本展示，绝不渲染切换按钮
    const convNonSys = conversationFixture("conv-quota-nonsys", "非系统消息不误触发", 1);
    const snapNonSys = snapshotFixture(convNonSys, {
      messages: [
        messageFixture({ id: "msg-qns-u1", requestId: "req-qns-1", role: "user", text: noticeWithRec, state: "completed" }),
        messageFixture({ id: "msg-qns-a1", requestId: "req-qns-1", role: "assistant", text: noticeWithRec, state: "completed" }),
      ],
    });
    installWorkbenchRoutes({
      conversations: [convNonSys],
      snapshots: { [convNonSys.id]: snapNonSys },
      onRequest: url => url.endsWith("/bootstrap")
        ? { status: 200, body: { ...BOOTSTRAP, models: [cfgAlphaPro, cfgBetaFlash] } }
        : null,
    });
    const view5 = renderTrackedAt(`/agent/${convNonSys.id}`);
    expect(await screen.findAllByText(/可改用「beta-flash」/)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /切到 |填入「切换到 / })).toBeNull();
    expect(screen.queryByRole("button", { name: /前往模型配置|切换文本模型/ })).toBeNull();
    view5.unmount();
  });

  it("⑤ 429 独立恢复路径、同 requestId 已有受理/终态制作只看进度禁重发、重试未知仅存 commandId 只读核对", async () => {
    const cfgAlphaPro = {
      binding: { providerId: "cfg-aaaa11111111111111111111", modelId: "alpha-pro", connectionId: "conn-1", configurationRevisionId: "cfg-aaaa11111111111111111111" },
      name: "Alpha Pro",
      kind: "text" as const,
      features: [],
      availability: "configured" as const,
      verificationNote: "",
      isDefault: true,
    };
    const cfgBetaFlash = {
      binding: { providerId: "cfg-bbbb11111111111111111111", modelId: "beta-flash", connectionId: "conn-2", configurationRevisionId: "cfg-bbbb11111111111111111111" },
      name: "Beta Flash",
      kind: "text" as const,
      features: [],
      availability: "configured" as const,
      verificationNote: "",
      isDefault: false,
    };

    // 1) 纯 429 限流（无同轮提案/制作）带「备选模型「beta-flash」。」：
    //    展示「重试本轮」+ 单一「切到 Beta Flash」（不堆两个切换按钮），点击仅预填不发请求，不查管理员接口。
    const conv429 = conversationFixture("conv-429-rec", "429 备选恢复", 1);
    const snap429 = snapshotFixture(conv429, {
      messages: [
        messageFixture({ id: "msg-429-u1", requestId: "req-429-1", role: "user", text: "请把这段口播整理下", state: "failed" }),
        messageFixture({
          id: "ntc-429-1",
          requestId: "req-429-1",
          role: "system_notice",
          kind: "notice",
          text: "本回合执行失败（文本模型触发请求速率限制 HTTP 429），已提交的内容保持不变；请稍后重试，或在模型配置中切换备选模型。备选模型「beta-flash」。",
        }),
      ],
    });
    const calls429 = installWorkbenchRoutes({
      conversations: [conv429],
      snapshots: { [conv429.id]: snap429 },
      onRequest: url => url.endsWith("/bootstrap")
        ? { status: 200, body: { ...BOOTSTRAP, models: [cfgAlphaPro, cfgBetaFlash] } }
        : null,
    });
    const view1 = renderTrackedAt(`/agent/${conv429.id}`);
    expect(await screen.findByRole("button", { name: "重试本轮" })).toBeVisible();
    const switchBtn = screen.getByRole("button", { name: "填入「切换到 Beta Flash」" });
    expect(screen.queryByRole("button", { name: "前往模型配置" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换文本模型" })).toBeNull();
    await userEvent.click(switchBtn);
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("切换到 beta-flash");
    expect(screen.getByText("已填入，发送后才切换。")).toBeVisible();
    expect(calls429.filter(c => c.method === "POST" || c.method === "PUT" || c.method === "PATCH")).toHaveLength(0);
    view1.unmount();

    // 2) 真实线上顺序回归（提案同轮生成并确认受理 → 模型 429 → 制作已转终态，刷新后 activeRuns 为空）：
    //    按同一 requestId 关联已有受理单与终态制作记录，禁止出现「重试本轮」，首要动作仅「查看制作记录」。
    const convOrder = conversationFixture("conv-order-429", "同轮已受理后 429", 1);
    const prod = productionFixture(convOrder);
    const acceptedProposal: Proposal = { ...prod.proposal, id: "prp-same-req", state: "accepted", revision: 2, acceptedRunId: "run-done-1" };
    const terminalRun: Run = { ...prod.run, id: "run-done-1", state: "succeeded", revision: 3, origin: { kind: "proposal", proposalId: acceptedProposal.id } };
    const snapOrder = snapshotFixture(convOrder, {
      messages: [
        messageFixture({ id: "msg-ord-u1", requestId: "req-same-1", role: "user", text: "先做配音并生成字幕", state: "failed" }),
        messageFixture({
          id: "msg-ord-a1",
          requestId: "req-same-1",
          role: "assistant",
          text: "提案已准备好。",
          references: { artifacts: [], proposalIds: [acceptedProposal.id], runIds: [], materialBatchIds: [] },
        }),
        messageFixture({
          id: "ntc-ord-429",
          requestId: "req-same-1",
          role: "system_notice",
          kind: "notice",
          text: "本回合执行失败（文本模型触发请求速率限制 HTTP 429），已提交的内容保持不变；请稍后重试，或在模型配置中切换备选模型。备选模型「beta-flash」。",
        }),
      ],
    });
    snapOrder.proposals.items = [acceptedProposal];
    snapOrder.runs.items = [terminalRun];
    installWorkbenchRoutes({
      conversations: [convOrder],
      snapshots: { [convOrder.id]: snapOrder },
      onRequest: url => {
        if (url.endsWith("/bootstrap")) return { status: 200, body: { ...BOOTSTRAP, models: [cfgAlphaPro, cfgBetaFlash] } };
        if (url.endsWith(`/runs/${terminalRun.id}`)) return { status: 200, body: terminalRun };
        return null;
      },
    });
    const view2 = renderTrackedAt(`/agent/${convOrder.id}`);
    await screen.findByText("本轮已有制作记录，请查看结果。");
    const noticeRow = document.querySelector<HTMLElement>('[data-message-id="ntc-ord-429"]')!;
    expect(within(noticeRow).getByRole("button", { name: "查看制作记录" })).toBeVisible();
    expect(within(noticeRow).queryByRole("button", { name: "重试本轮" })).toBeNull();
    expect(within(noticeRow).queryByRole("button", { name: /切到 |填入「切换到 / })).toBeNull();
    expect(within(noticeRow).queryByRole("button", { name: /前往模型配置|切换文本模型/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试本轮" })).toBeNull();
    view2.unmount();

    // 3) 重试本轮丢响应（结果未知）：localStorage 只存 commandId（绝不存私有正文），自动只读核对发现服务端已受理即同步进度、绝不重发。
    localStorage.clear();
    const convUnknown = conversationFixture("conv-retry-unknown", "重试核对", 1);
    const secretBody = "私有口播稿内容-不可写入本地缓存";
    let postCount = 0;
    let checkCount = 0;
    let capturedCommandId = "";
    const snapUnknown = snapshotFixture(convUnknown, {
      messages: [
        messageFixture({ id: "msg-unk-u1", requestId: "req-unk-1", role: "user", text: secretBody, state: "failed" }),
        messageFixture({
          id: "ntc-unk-1",
          requestId: "req-unk-1",
          role: "system_notice",
          kind: "notice",
          text: "本回合执行失败（文本模型触发请求速率限制 HTTP 429），已提交的内容保持不变；请稍后重试，或在模型配置中切换备选模型。",
        }),
      ],
    });
    installWorkbenchRoutes({
      conversations: [convUnknown],
      snapshots: { [convUnknown.id]: snapUnknown },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith(`/conversations/${convUnknown.id}/messages`)) {
          postCount += 1;
          capturedCommandId = String((call.body as { commandId?: string }).commandId ?? "");
          throw new TypeError("network lost");
        }
        const cmdMatch = /\/messages\/commands\/([^/]+)$/.exec(url);
        if (call.method === "GET" && cmdMatch) {
          checkCount += 1;
          // 第一次核对也失败（保持未知状态），验证 localStorage 不含私有正文且 UI 不误导重发；第二次核对返回已受理。
          if (checkCount === 1) throw new TypeError("still offline");
          const runningMsg = messageFixture({ id: "msg-unk-u2", requestId: "req-unk-2", role: "user", text: secretBody, state: "running" });
          snapUnknown.messages.items = [...snapUnknown.messages.items, runningMsg];
          snapUnknown.activeRequestId = "req-unk-2";
          return {
            status: 200,
            body: { receiptId: "rcp-unk-2", requestId: "req-unk-2", messageId: runningMsg.id, state: "running", replayed: true, runId: null },
          };
        }
        if (call.method === "GET" && url.endsWith("/messages/msg-unk-u2")) {
          return { status: 200, body: messageFixture({ id: "msg-unk-u2", requestId: "req-unk-2", role: "user", text: secretBody, state: "running" }) };
        }
        return null;
      },
    });
    const view3 = renderTrackedAt(`/agent/${convUnknown.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "重试本轮" }));
    const checkBtn = await screen.findByRole("button", { name: "核对上次重试状态" });
    expect(checkBtn).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试本轮" })).toBeNull();
    // 核验 localStorage 仅保存 commandId，不含任何私有正文。
    const dumpedStorage = Object.keys(localStorage).map(k => localStorage.getItem(k) ?? "").join("\n");
    expect(dumpedStorage).toContain(capturedCommandId);
    expect(dumpedStorage).not.toContain(secretBody);

    // 再次点击「核对上次重试状态」查到 200 已受理 -> 同步进度、零二次 POST、按钮消失。
    await userEvent.click(checkBtn);
    await waitFor(() => expect(screen.queryByRole("button", { name: "核对上次重试状态" })).toBeNull());
    expect(postCount).toBe(1);
    expect(checkCount).toBe(2);
    expect(screen.queryByRole("button", { name: "重试本轮" })).toBeNull();
    view3.unmount();
  });

  it("S22 回归：单项一步认可并继续回合失败后，点「重试本轮」携带服务端投影的精确 itemId/source 继续且不伪造或重发认可", async () => {
    localStorage.clear();
    const conv = conversationFixture("conv-retry-ac-bound", "一步继续失败重试", 1);
    const boundSource = {
      kind: "artifact_revision" as const,
      artifactId: "art-sub-1",
      revisionId: "art-sub-1-rev-2",
      digest: "sha256:sub2digest",
    };
    const projectedReviewContext = {
      workId: "work-sub-1",
      groupId: "grp-sub-1",
      intent: "continue" as const,
      itemId: "item-sub-1",
      source: boundSource,
    };
    const originalText = "认可「字幕」v2 这版字幕并继续制作。";
    const sentBodies: Array<Record<string, unknown>> = [];
    const snap = snapshotFixture(conv, {
      messages: [
        messageFixture({
          id: "msg-ac-fail-1",
          requestId: "req-ac-fail-1",
          role: "user",
          text: originalText,
          state: "failed",
          reviewContext: projectedReviewContext,
        }),
        messageFixture({
          id: "ntc-ac-fail-1",
          requestId: "req-ac-fail-1",
          role: "system_notice",
          kind: "notice",
          text: "文本模型请求超时，已提交的内容保持不变；请稍后重试。",
        }),
      ],
    });
    installWorkbenchRoutes({
      conversations: [conv],
      snapshots: { [conv.id]: snap },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
          sentBodies.push(call.body as Record<string, unknown>);
          const queuedMsg = messageFixture({
            id: "msg-ac-retry-2",
            requestId: "req-ac-retry-2",
            role: "user",
            text: originalText,
            state: "queued",
            reviewContext: projectedReviewContext,
          });
          snap.messages.items = [...snap.messages.items, queuedMsg];
          return {
            status: 202,
            body: {
              receiptId: "rcp-ac-retry-2",
              requestId: "req-ac-retry-2",
              messageId: queuedMsg.id,
              state: "queued",
              replayed: false,
              runId: null,
            },
          };
        }
        if (call.method === "GET" && url.endsWith("/messages/msg-ac-retry-2")) {
          return {
            status: 200,
            body: messageFixture({
              id: "msg-ac-retry-2",
              requestId: "req-ac-retry-2",
              role: "user",
              text: originalText,
              state: "queued",
              reviewContext: projectedReviewContext,
            }),
          };
        }
        return null;
      },
    });
    const view = renderTrackedAt(`/agent/${conv.id}`);
    // 普通超时失败不堆砌「前往模型配置」按钮，仅保留「重试本轮」
    expect(await screen.findByRole("button", { name: "重试本轮" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /前往模型配置|切换文本模型/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "重试本轮" }));
    await waitFor(() => expect(sentBodies).toHaveLength(1));
    expect(sentBodies[0]!.text).toBe(originalText);
    expect(sentBodies[0]!.reviewContext).toEqual(projectedReviewContext);
    expect(sentBodies[0]!.reviewConfirmation).toBeUndefined();
    view.unmount();
  });

  it("S23-C 首字反馈回归 1：前台连续流式 delta 更新不反复取消首帧 rAF", async () => {
    const conv = conversationFixture("conv-raf-stable", "前台 rAF 稳定");
    const requestId = "req-raf-1";
    const userMsg = messageFixture({ id: "u-raf-1", requestId, role: "user", text: "写分镜", state: "running" });
    const snap = snapshotFixture(conv);
    const timingReports: Array<{ requestId: string; body: ClientFirstDisplayTiming }> = [];

    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    let cancelledStreamingRafs = 0;
    const origRaf = window.requestAnimationFrame;
    const origCancel = window.cancelAnimationFrame;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
      const id = nextFrameId++;
      pendingFrames.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => {
      if (pendingFrames.delete(id)) cancelledStreamingRafs += 1;
    });

    try {
      installWorkbenchRoutes({
        conversations: [conv],
        snapshots: { [conv.id]: snap },
        onRequest: (url, call) => {
          const m = /\/api\/agent\/v1\/requests\/([^/]+)\/client-timing$/.exec(url);
          if (call.method === "POST" && m) {
            timingReports.push({ requestId: decodeURIComponent(m[1]!), body: call.body as ClientFirstDisplayTiming });
            return { status: 200, body: { recorded: true } };
          }
          if (call.method === "POST" && url.endsWith(`/${conv.id}/messages`)) {
            snap.messages.items = [userMsg];
            snap.activeRequestId = requestId;
            return { status: 202, body: { receiptId: "rcp-raf", requestId, messageId: userMsg.id, state: "running", replayed: false, runId: null } };
          }
          if (url.endsWith(`/messages/${userMsg.id}`)) return { status: 200, body: userMsg };
          return null;
        },
      });
      const view = renderTrackedAt(`/agent/${conv.id}`);
      await screen.findByRole("heading", { name: conv.title });
      const sse = await waitFor(() => {
        const s = FakeEventSource.instances.find(item => !item.closed && item.url.includes(conv.id));
        expect(s).toBeDefined();
        return s!;
      });
      sse.emit("open", {});

      fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "写分镜" } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await screen.findByText("写分镜");

      // 首帧可读 delta 到达并挂载 <StreamingMessage>，预约首帧 rAF
      now = 2000;
      sse.emit("text.delta", { requestId, messageId: "a-raf-1", sequence: 0, text: "好的" });
      await screen.findByText("好的");
      const cancelsBeforeBurst = cancelledStreamingRafs;
      expect(pendingFrames.size).toBeGreaterThanOrEqual(1);

      // 在首帧 rAF 尚未触发前，连续推入首句与后续 delta 更新（包含 immediate 与后续内容）
      now = 2008;
      sse.emit("text.delta", { requestId, messageId: "a-raf-1", sequence: 1, text: "，先给出分镜方案。\n" });
      await screen.findByText(/先给出分镜方案/);
      now = 2012;
      sse.emit("text.delta", { requestId, messageId: "a-raf-1", sequence: 2, text: "第一镜：海面日出。" });
      await new Promise(resolve => setTimeout(resolve, 90));
      await screen.findByText(/第一镜：海面日出/);

      // 关键断言：流式续帧绝不得取消已经排队的首帧 rAF
      expect(cancelledStreamingRafs).toBe(cancelsBeforeBurst);

      // 首帧 rAF 执行 -> 准确上报第一帧渲染耗时，仅报一次
      now = 2016;
      const toRun = [...pendingFrames.values()];
      pendingFrames.clear();
      act(() => { for (const cb of toRun) cb(now); });
      await waitFor(() => expect(timingReports).toHaveLength(1));
      expect(timingReports[0]!.body).toMatchObject({
        source: "submitted",
        deltaToPaintMs: 16,
        firstBatchChars: 2,
      });
      view.unmount();
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancel;
      clock.mockRestore();
    }
  });

  it("S23-C 首字反馈回归 2：浏览器切后台（visibilityState=hidden）不把后台停留冒充前台卡死，也不伪造提速", () => {
    let now = 0;
    let hidden = false;
    const reports = vi.fn();
    const tracker = new TurnClientTimingTracker({
      now: () => now,
      report: reports,
      isDocumentHidden: () => hidden,
    });

    // 1) 复现 21:17：发送后切后台，46s 首 delta 到达，156s 后切回前台触发 rAF -> 严禁上报 156s 假卡死或后续 persisted 假 0ms
    tracker.markStreamSubscribed("conv-bg", null);
    tracker.markSubmitStart("cmd-1", "conv-bg");
    now = 50;
    tracker.bindRequest("cmd-1", "conv-bg", "req-bg-1");
    hidden = true;
    tracker.handleVisibilityChange();
    now = 46_000;
    tracker.markFirstVisibleArrival("conv-bg", "req-bg-1", 4, "delta");
    expect(tracker.hasPendingPaint("req-bg-1")).toBe(false);
    now = 202_000;
    hidden = false;
    tracker.handleVisibilityChange();
    tracker.markFirstPainted("req-bg-1");
    tracker.markFirstVisibleArrival("conv-bg", "req-bg-1", 120, "persisted");
    tracker.markFirstPainted("req-bg-1");
    expect(reports).not.toHaveBeenCalled();

    // 2) 首字前台抵达后、rAF 尚未触发前切后台，156s 后切回前台 -> 同样抑制上报
    now = 300_000;
    tracker.markSubmitStart("cmd-2", "conv-bg");
    now = 300_050;
    tracker.bindRequest("cmd-2", "conv-bg", "req-bg-2");
    now = 346_000;
    tracker.markFirstVisibleArrival("conv-bg", "req-bg-2", 2, "delta");
    expect(tracker.hasPendingPaint("req-bg-2")).toBe(true);
    hidden = true;
    tracker.handleVisibilityChange();
    expect(tracker.hasPendingPaint("req-bg-2")).toBe(false);
    now = 502_000;
    hidden = false;
    tracker.handleVisibilityChange();
    tracker.markFirstPainted("req-bg-2");
    expect(reports).not.toHaveBeenCalled();

    // 3) 对照：发送后曾短切后台但首字到达前已切回前台 -> 全程前台绘制如实上报
    now = 600_000;
    tracker.markSubmitStart("cmd-3", "conv-bg");
    now = 600_040;
    tracker.bindRequest("cmd-3", "conv-bg", "req-fg-3");
    hidden = true;
    tracker.handleVisibilityChange();
    now = 605_000;
    hidden = false;
    tracker.handleVisibilityChange();
    now = 610_000;
    tracker.markFirstVisibleArrival("conv-bg", "req-fg-3", 3, "delta");
    now = 610_016;
    tracker.markFirstPainted("req-fg-3");
    expect(reports).toHaveBeenCalledExactlyOnceWith("req-fg-3", {
      source: "submitted",
      clientTtftMs: 10_016,
      submitToAckMs: 40,
      ackToFirstDeltaMs: 9_960,
      streamOpenToFirstDeltaMs: null,
      deltaToPaintMs: 16,
      firstBatchChars: 3,
    });
  });
});

describe("S28 WP-C 工作台来源分类、历史版本胶囊与复校通知排版", () => {
  const uploadProv = {
    provider: "user_upload" as const,
    assetId: "up-1",
    sourceUrl: "upload://clip.mp4",
    creatorName: null,
    creatorUrl: null,
    licenseUrl: null,
    acquiredAt: "2026-12-25T05:00:00.000Z",
  };

  it("纯上传配音混剪显示「来源：上传素材精剪」（不误标混合生成），原始上传仍显示「上传」，生成配音仍显示混合", async () => {
    const { classifyRevisionSources } = await import("../src/client/agent/work-workbench-model.js");
    const uploadSegRev: ArtifactRevision = {
      artifactId: "art-up-1",
      revisionId: "rev-up-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: null,
      runId: null,
      digest: "sha256:aaa",
      content: { format: "media", mimeType: "video/mp4", blobId: "blob-up-1", durationMs: 5000, sources: [uploadProv] },
      createdAt: "2026-12-25T05:00:00.000Z",
      creationBinding: null,
    };
    const cutRev: ArtifactRevision = {
      artifactId: "art-cut-1",
      revisionId: "rev-cut-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-cut-1",
      runId: "run-cut-1",
      digest: "sha256:bbb",
      content: { format: "media", mimeType: "video/mp4", blobId: "blob-cut-1", durationMs: 5000 },
      createdAt: "2026-12-25T05:10:00.000Z",
      creationBinding: {
        workId: "work-1",
        groupId: "grp-1",
        itemId: "item-1",
        runId: "run-cut-1",
        purpose: "draft",
        reviewInputs: [],
        inputSources: [{ kind: "artifact_revision", artifactId: "art-up-1", revisionId: "rev-up-1", digest: "sha256:aaa" }],
      },
    };
    const baseRun: Run = {
      id: "run-cut-1",
      conversationId: "conv-s28-src",
      workId: "work-1",
      snapshotId: "snap-1",
      title: "工厂宣传片",
      state: "succeeded",
      revision: 1,
      finance: null,
      inputRevisions: [{ artifactId: "art-up-1", revisionId: "rev-up-1" }],
      origin: { kind: "local_request", requestId: "req-cut-1" },
      createdAt: "2026-12-25T05:08:00.000Z",
      updatedAt: "2026-12-25T05:10:00.000Z",
      operations: [{ operationId: "op_1", kind: "render", state: "succeeded", media: null }],
      outputRevisions: [{ artifactId: "art-cut-1", revisionId: "rev-cut-1" }],
      segments: [],
      audioSummary: {
        original: [],
        music: null,
        narration: {
          text: null,
          providerName: null,
          modelName: null,
          voiceName: null,
          timelineStartMs: 0,
          gain: 1,
        },
      },
      issue: null,
    };

    expect(classifyRevisionSources(uploadSegRev)?.label).toBe("上传");

    const uploadedNarSummary = classifyRevisionSources(cutRev, {
      run: baseRun,
      revisions: { "art-up-1:rev-up-1": uploadSegRev },
    });
    expect(uploadedNarSummary?.label).toBe("上传素材精剪");
    expect(uploadedNarSummary?.mixed).toBe(false);

    const generatedNarSummary = classifyRevisionSources(cutRev, {
      run: {
        ...baseRun,
        audioSummary: {
          ...baseRun.audioSummary!,
          narration: {
            text: "欢迎来到工厂",
            providerName: "edge",
            modelName: "edge-tts",
            voiceName: "zh-CN-XiaoxiaoNeural",
            timelineStartMs: 0,
            gain: 1,
          },
        },
      },
      revisions: { "art-up-1:rev-up-1": uploadSegRev },
    });
    expect(generatedNarSummary?.label).toBe("混合（上传 + 生成）");
    expect(generatedNarSummary?.mixed).toBe(true);
  });

  it("其他制作记录胶囊显示 vN · HH:mm · title，版本选择器直达所有已缓存历史版，且复校多行通知启用 pre-line", async () => {
    const { formatRunHistoryChipLabel } = await import("../src/client/agent/WorkStageSurface.js");
    const conv = conversationFixture("conv-s28-ui", "S28 UI 体验");
    const mkRev = (n: number, baseId: string | null): ArtifactRevision => ({
      artifactId: "art-v",
      revisionId: `rev-v${n}`,
      revisionNumber: n,
      baseRevisionId: baseId,
      requestId: `req-v${n}`,
      runId: `run-v${n}`,
      digest: `sha256:v${n}`,
      content: { format: "media", mimeType: "video/mp4", blobId: `blob-v${n}`, durationMs: 5000, sources: [uploadProv] },
      createdAt: `2026-12-25T0${4 + n}:05:00.000Z`,
      creationBinding: null,
    });
    const rev1 = mkRev(1, null);
    const rev2 = mkRev(2, "rev-v1");
    const rev3 = mkRev(3, "rev-v2");
    const mkRun = (n: number): Run => ({
      id: `run-v${n}`,
      conversationId: conv.id,
      workId: "work-s28",
      snapshotId: `snap-v${n}`,
      title: "产线成片",
      state: "succeeded",
      revision: 1,
      finance: null,
      inputRevisions: [],
      origin: { kind: "local_request", requestId: `req-v${n}` },
      createdAt: `2026-12-25T0${4 + n}:00:00.000Z`,
      updatedAt: `2026-12-25T0${4 + n}:05:00.000Z`,
      operations: [{ operationId: "op_1", kind: "render", state: "succeeded", media: null }],
      outputRevisions: [{ artifactId: "art-v", revisionId: `rev-v${n}` }],
      segments: [],
      issue: null,
    });
    const runs = [mkRun(3), mkRun(2), mkRun(1)];
    const cache = { "art-v:rev-v1": rev1, "art-v:rev-v2": rev2, "art-v:rev-v3": rev3 };
    const chipLabel = formatRunHistoryChipLabel(runs[2]!, cache, runs);
    expect(chipLabel).toMatch(/^v1 · \d{2}:\d{2} · 产线成片$/u);
    // P2-5 分页未尽（runCursor !== null / hasMoreRuns=true）且缓存未命中 revisionNumber 时，绝不用局部数组长度误推 vN
    const uncachedPaginatedLabel = formatRunHistoryChipLabel(runs[2]!, {}, runs, true);
    expect(uncachedPaginatedLabel).toMatch(/^\d{2}:\d{2} · 产线成片$/u);
    expect(uncachedPaginatedLabel).not.toMatch(/^v\d+/u);
    // 分页未尽但 revisionCache 已命中精确 revisionNumber 时，仍显示精确 vN
    const cachedPaginatedLabel = formatRunHistoryChipLabel(runs[2]!, cache, runs, true);
    expect(cachedPaginatedLabel).toMatch(/^v1 · \d{2}:\d{2} · 产线成片$/u);

    const multilineNotice = "推荐 v3。整体口型与画面衔接稳定。\n仍待核实（2 项）：\n- 未听审实际音频读音\n- 请抽查片尾字幕位置";
    const work: Work = {
      id: "work-s28",
      title: "产线成片",
      revision: 1,
      createdAt: "2026-12-25T05:00:00.000Z",
      updatedAt: "2026-12-25T07:05:00.000Z",
      reviewGroups: [{
        id: "grp-cut",
        title: "视频成片",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-cut",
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
      workId: "work-s28",
      title: "产线成片",
      kind: "video",
      revisionId: "rev-v3",
      revisionNumber: 3,
      updatedAt: "2026-12-25T07:05:00.000Z",
    };
    const decisionNotice = messageFixture({
      id: "msg-notice-s28",
      requestId: null,
      role: "system_notice",
      kind: "notice",
      state: "completed",
      text: multilineNotice,
      references: {
        artifacts: [{ artifactId: "art-v", revisionId: "rev-v3" }],
        proposalIds: [],
        runIds: ["run-v3"],
        materialBatchIds: [],
      },
    });
    const snap: Snapshot = {
      ...snapshotFixture(conv, { messages: [decisionNotice], artifacts: [head] }),
      works: [work],
      runs: { items: runs, nextCursor: null, watermark: "wm-1" },
    };
    const revById: Record<string, ArtifactRevision> = { "rev-v1": rev1, "rev-v2": rev2, "rev-v3": rev3 };
    installWorkbenchRoutes({
      conversations: [conv],
      snapshots: { [conv.id]: snap },
      onRequest: url => {
        for (const [rid, rev] of Object.entries(revById)) {
          if (url.endsWith(`/revisions/${rid}`)) return { status: 200, body: rev };
        }
        return null;
      },
    });

    renderAt(`/agent/${conv.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "查看最新成片 v3" }));
    const noticeParagraph = await screen.findByText(/仍待核实（2 项）/, { selector: "p.agent-stage-muted" });
    expect(noticeParagraph).toHaveStyle({ whiteSpace: "pre-line" });
    expect(noticeParagraph.textContent).toContain("推荐 v3");
    expect(noticeParagraph.textContent).toContain("- 未听审实际音频读音");
  });
});
