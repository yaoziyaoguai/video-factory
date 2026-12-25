import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { clearInMemoryContinueCommands, continueStorageKey } from "../src/client/agent/review-continue.js";
import { loadReadingView, saveReadingView } from "../src/client/agent/workspace-state.js";
import { MarkdownBody, MarkdownText } from "../src/client/agent/markdown.js";
import { isDuplicatePlainNarration, markdownFullText, speechText } from "../src/shared/agent/markdown.js";
import { ProposalCard, RunCard } from "../src/client/agent/ProductionCards.js";
import { describeReplyProposalBlock, matchProposalFocusTarget } from "../src/client/agent/proposal-state.js";
import type {
  ArtifactHead, ArtifactRevision, AudioSummary, Bootstrap, ContentSource, Conversation, EditJob, InputRef, LibraryVideo, MarkdownContent, MaterialBatch, MaterialBatchIndexItem, Message, MessageInput, Proposal, ReviewItem, Run, RunSegment, Snapshot, Work,
} from "../src/shared/agent/generated/contracts.js";

// R2 组审阅工作台：works.reviewGroups 的组页签与事项卡、认可按钮走 MessageInput.reviewConfirmation、
// 素材批次按原始顺序展示。API 与 SSE 打桩；完整真实旅程留给正式 /agent 浏览器验收。

type RouteResult = { status: number; body: unknown } | null;

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function installFetch(handler: (url: string, call: FetchCall) => RouteResult | Promise<RouteResult>) {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    const call: FetchCall = { url, method: init?.method ?? "GET", headers, body };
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
  close() { this.closed = true; }
  emit(type: string, data: unknown) {
    act(() => {
      for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
    });
  }
}

// —— 夹具 ——

const BOOTSTRAP: Bootstrap = {
  ownerId: "owner-1",
  displayName: "本地用户",
  models: [{
    binding: { providerId: "pi-faux", modelId: "faux-text-1", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
    name: "本地离线模型（Faux）", kind: "text", features: [], availability: "configured",
    verificationNote: "离线验证。", isDefault: true,
  }],
  skills: [],
};

const MUSIC_SOUND_SUMMARY: AudioSummary = {
  original: [
    { segmentId: "scene-a", gain: 0.5, sourceText: "可追溯的原声 L1。", textCoverage: "unknown" },
    { segmentId: "scene-b", gain: 0, sourceText: "静音片段的来源文字", textCoverage: "muted" },
    { segmentId: "scene-c", gain: 0.4, sourceText: "源片段 L1 的完整台词。", textCoverage: "source_excerpt" },
  ],
  music: {
    source: { provider: "freetouse", assetId: "frozen-track", title: "雨停主题曲", creatorName: "作者甲、作者乙", creatorUrl: null,
      sourceUrl: "https://freetouse.com/music/frozen-track", licenseUrl: "https://freetouse.com/license", licenseName: "FreeToUse Non-Premium",
      licenseVersion: null, acquiredAt: "2026-01-01T00:00:00Z", usageScope: "个人社交平台 UGC，需署名",
      attributionText: "雨停主题曲 by 作者甲、作者乙 — https://freetouse.com/music" },
    sourceStartMs: 10000, sourceDurationMs: 20000, timelineStartMs: 0, playDurationMs: 9000,
    repeat: false, gain: 0.2, fadeInMs: 500, fadeOutMs: 1000, duckUnderNarration: true,
  },
  narration: { text: "独立配音 L2。", providerName: "MiniMax", modelName: "speech-2.8-turbo", voiceName: "温润男声", timelineStartMs: 1000, gain: 1 },
};

// 文本模型未配置：继续下一组需要文本模型，但纯认可仍可用。
const NO_TEXT_BOOTSTRAP: Bootstrap = {
  ...BOOTSTRAP,
  models: [{ ...BOOTSTRAP.models[0]!, availability: "unverified" }],
};

function conversationFixture(id: string, title: string): Conversation {
  return { id, title, revision: 1, updatedAt: "2026-01-01T00:00:00.000Z" };
}

function messageFixture(options: Partial<Message> & Pick<Message, "id" | "role" | "text">): Message {
  return {
    requestId: null, state: "completed", revision: 1, target: null, createdAt: "2026-01-01T00:00:00.000Z", createdSequence: 1,
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] }, kind: "chat", feedback: null, librarySelections: [], ...options,
  };
}

// 旧固定三阶段的夹具入口映射为审阅组：content/plan/video 各成一组，组名沿用原页签名；
// stage 表示默认活动组（排在第一），与旧“当前阶段”语义一致。
const GROUP_META = {
  content: { groupId: "group-content", title: "内容草稿", itemId: "item-content", label: "内容草稿", role: "content" },
  plan: { groupId: "group-plan", title: "画面与声音", itemId: "item-plan", label: "画面与声音", role: "plan" },
  video: { groupId: "group-video", title: "视频初稿", itemId: "item-video", label: "视频初稿", role: "video" },
} as const;
type StageName = keyof typeof GROUP_META;

interface ItemOptions {
  draft?: ContentSource | null;
  approved?: ContentSource | null;
  finalizedSource?: ContentSource | null;
  approvedAt?: string | null;
  confirmationId?: string | null;
}

function workFixture(options: {
  id: string; title: string; stage?: StageName; revision?: number; updatedAt?: string;
  content?: ItemOptions; plan?: ItemOptions; video?: ItemOptions;
}): Work {
  const provided = (["content", "plan", "video"] as const).filter(name => options[name] != null);
  const ordered = options.stage && provided.includes(options.stage)
    ? [options.stage, ...provided.filter(name => name !== options.stage)] : provided;
  return {
    id: options.id, title: options.title, revision: options.revision ?? 1,
    reviewGroups: ordered.map(name => {
      const meta = GROUP_META[name];
      const item = options[name]!;
      return {
        id: meta.groupId, title: meta.title, revision: 1, nextIntent: null,
        items: [{
          id: meta.itemId, label: meta.label, role: meta.role, required: true,
          draft: item.draft ?? null, approved: item.approved ?? null,
          finalizedSource: item.finalizedSource ?? null,
          confirmationId: item.confirmationId ?? null, approvedAt: item.approvedAt ?? null,
        }],
      };
    }),
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: options.updatedAt ?? "2026-01-01T00:00:00.000Z",
  };
}

function artifactFixture(id: string, title: string, revisionId: string, revisionNumber: number, kind: ArtifactHead["kind"] = "script", workId: string | null = "work-1"): ArtifactHead {
  return { id, title, kind, revisionId, revisionNumber, workId, updatedAt: "2026-01-01T00:00:00.000Z" };
}

function revisionFixture(artifactId: string, revisionId: string, revisionNumber: number, text: string, baseRevisionId: string | null = null): ArtifactRevision {
  return { artifactId, revisionId, revisionNumber, baseRevisionId, requestId: "req-1", runId: null, digest: `sha256:${revisionId}`, content: { format: "markdown", text }, createdAt: "2026-01-01T00:00:00.000Z" };
}

function batchIndexFixture(batchId: string, query: string, kind: "image" | "video", resultCount: number): MaterialBatchIndexItem {
  return { batchId, requestId: "req-1", messageId: "msg-search", query: { provider: "pexels", kind, query, limit: 10 }, retrievedAt: "2026-01-01T00:00:00.000Z", resultCount };
}

function batchFixture(batchId: string, query: string, results: MaterialBatch["results"]): MaterialBatch {
  return { batchId, revision: 1, requestId: "req-1", toolCallId: "call-1", query: { provider: "pexels", kind: "video", query, limit: 10 }, retrievedAt: "2026-01-01T00:00:00.000Z", results, messageId: "msg-search" };
}

function candidateFixture(candidateId: string, title: string, kind: "image" | "video"): MaterialBatch["results"][number] {
  return {
    candidateId, provider: "pexels", providerAssetId: `px-${candidateId}`, kind, title,
    sourceUrl: `https://www.pexels.com/video/${candidateId}/`, creatorName: "作者甲", creatorUrl: "https://www.pexels.com/@author/",
    previewUrl: `https://images.pexels.com/${candidateId}.jpg`, width: 1920, height: 1080, durationMs: kind === "video" ? 8300 : null,
    licenseUrl: `https://www.pexels.com/license/${candidateId}/`,
  };
}

function proposalFixture(id: string, title: string, workId: string | null): Proposal {
  return {
    id, conversationId: "conv-w", digest: "a".repeat(64), revision: 1, state: "ready", acceptedRunId: null, acceptanceBlocker: null,
    expiresAt: "2099-01-01T00:00:00Z", priceDisclosure: "模拟媒体 12 元，无真实扣费",
    spec: {
      workId, title, inputRevisions: [{ artifactId: "art-script", revisionId: "art-script-rev-2" }],
      operations: [{
        operationId: "op-1", outputSlot: "video", inputs: [{ kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "a".repeat(64) }],
        kind: "video", model: BOOTSTRAP.models[0]!.binding, parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" }, maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 1200 }, priceKind: "bounded",
      }],
      finalOutput: { operationId: "op-1", outputSlot: "video" }, maxSpend: { currency: "CNY", amountMinor: 1200 },
    },
  };
}

// E1 片段阅读身份：run 的 segments 按冻结方案顺序给出，video 修订经 runId 绑定产出它的制作。
function runFixture(id: string, title: string, videoArtifactId: string, videoRevisionId: string, segments: RunSegment[], state: Run["state"] = "succeeded"): Run {
  return {
    id, conversationId: "conv-w", workId: "work-1", snapshotId: `snap-${id}`, origin: { kind: "proposal", proposalId: `proposal-${id}` }, revision: 1, state, title,
    finance: { state: "settled", currency: "CNY", reservedMinor: 0, pendingUnknownMinor: 0, settledMinor: 0, priceKind: "bounded" },
    inputRevisions: [], outputRevisions: [{ artifactId: videoArtifactId, revisionId: videoRevisionId }], operations: [],
    segments, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", issue: null,
  };
}

function emitRunState(run: Run, state: Run["state"]) {
  run.state = state;
  run.revision++;
  FakeEventSource.instances.find(source => !source.closed)!.emit("business",
    { eventId: state, kind: "run.changed", entityId: run.id, entityVersion: run.revision });
}

function segmentFixture(segmentId: string, title: string, blobId: string | null, state: RunSegment["state"] = "succeeded"): RunSegment {
  return {
    segmentId, title, plan: { artifactId: "art-plan", revisionId: "plan-rev-2" }, content: null, sourceSectionIds: [],
    media: blobId ? { format: "media", blobId, mimeType: "video/mp4", durationMs: 3000 } : null,
    revision: null, state, startMs: null, durationMs: null,
  };
}

function videoRevisionFixture(artifactId: string, revisionId: string, runId: string, wholeBlobId: string): ArtifactRevision {
  return { ...revisionFixture(artifactId, revisionId, 1, ""), runId, content: { format: "media", blobId: wholeBlobId, mimeType: "video/mp4", durationMs: 3000 } };
}

// 方案稿按段落给出：片段意见的 segmentStillCurrent 对照这里的段 id。
function planRevisionFixture(artifactId: string, revisionId: string, sectionIds: [string, ...string[]]): ArtifactRevision {
  const sections = sectionIds.map((id, index) => ({ id, title: `段${index + 1}`, text: "段正文" }));
  return { ...revisionFixture(artifactId, revisionId, Number(/(\d+)$/.exec(revisionId)![1]), ""),
    content: { format: "markdown", text: "方案正文", sections: [sections[0]!, ...sections.slice(1)] } };
}

// 组审阅工作台路由：snapshot 提供 works/materialBatches；works 与批次按 id 读取。
function installStageRoutes(options: {
  conversation?: Conversation;
  works?: Work[];
  materialBatches?: MaterialBatchIndexItem[];
  batchDetails?: Record<string, MaterialBatch>;
  messages?: Message[];
  artifacts?: ArtifactHead[];
  proposals?: Proposal[];
  bootstrap?: Bootstrap;
  onRequest?: (url: string, call: FetchCall) => RouteResult | Promise<RouteResult>;
} = {}) {
  const conversation = options.conversation ?? conversationFixture("conv-w", "创作对话");
  const snapshot: Snapshot = {
    conversation,
    eventCursor: `cursor-${conversation.id}`,
    messages: { items: options.messages ?? [], nextCursor: null, watermark: "wm-1" },
    artifacts: { items: options.artifacts ?? [], nextCursor: null, watermark: "wm-1" },
    runs: { items: [], nextCursor: null, watermark: "wm-1" },
    activeRequestId: null,
    proposals: { items: options.proposals ?? [], nextCursor: null, watermark: "wm-1" },
    works: options.works ?? [],
    worksNextCursor: null,
    materialBatches: options.materialBatches ?? [],
  };
  // 本套件覆盖单件审阅，从该作品的持久阅读位置进入；首次进入的多作品总览单独覆盖。
  if (options.works?.[0] && !loadReadingView(conversation.id)) saveReadingView(conversation.id, { entry: "work", workId: options.works[0].id, artifactId: null, revisionId: null, runId: null, batchId: null });
  const batchDetails = options.batchDetails ?? {};
  const calls = installFetch(async (url, call) => {
    const intercepted = await options.onRequest?.(url, call);
    if (intercepted) return intercepted;
    if (call.method === "GET" && url.endsWith("/api/agent/v1/bootstrap")) return { status: 200, body: options.bootstrap ?? BOOTSTRAP };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/settings/model-connections")) return { status: 200, body: { revision: 0, connections: [], modelStatuses: [] } };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/profile")) return { status: 200, body: { revision: 1, displayName: "本地用户", bio: "" } };
    if (call.method === "GET" && url.endsWith("/api/agent/v1/conversations")) return { status: 200, body: { items: [conversation], nextCursor: null, watermark: "wm-1" } };
    if (call.method === "GET" && url.endsWith(`/conversations/${conversation.id}/snapshot`)) return { status: 200, body: snapshot };
    const workMatch = /\/api\/agent\/v1\/works\/([^/]+)$/.exec(url);
    if (call.method === "GET" && workMatch) return { status: 200, body: snapshot.works.find(item => item.id === workMatch[1]) ?? null };
    const batchMatch = /\/api\/agent\/v1\/material-batches\/([^/]+)$/.exec(url);
    if (call.method === "GET" && batchMatch) return { status: 200, body: batchDetails[batchMatch[1]!] ?? null };
    const revisionMatch = /\/api\/agent\/v1\/artifacts\/([^/]+)\/revisions\/([^/]+)$/.exec(url);
    if (call.method === "GET" && revisionMatch) {
      const artifactId = revisionMatch[1]!, revisionId = revisionMatch[2]!;
      const number = Number(/(\d+)$/.exec(revisionId)?.[1] ?? 1);
      return { status: 200, body: revisionFixture(artifactId, revisionId, number, `${artifactId} 正文 ${revisionId}`, number > 1 ? `${artifactId}-rev-${number - 1}` : null) };
    }
    const headMatch = /\/api\/agent\/v1\/artifacts\/([^/]+)$/.exec(url);
    if (call.method === "GET" && headMatch) return { status: 200, body: artifactFixture(headMatch[1]!, `作品 ${headMatch[1]!}`, `${headMatch[1]!}-rev-2`, 2) };
    if (call.method === "GET" && url.includes("/messages/commands/")) {
      return { status: 404, body: { code: "NOT_FOUND", message: "尚未查到该命令的受理记录。", requestId: "req-404", retryAction: "none", currentRevisionId: null } };
    }
    if (call.method === "GET" && url.endsWith("/messages/msg-search")) return { status: 200, body: options.messages?.find(item => item.id === "msg-search") ?? null };
    if (call.method === "POST" && url.endsWith("/messages")) return { status: 202, body: { requestId: "req-confirm", messageId: "msg-confirm", state: "completed", replayed: false, runId: null } };
    return null;
  });
  return { calls, snapshot };
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/agent" element={<AgentWorkbench />} />
        <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeAll(async () => {
  // 预热懒加载分块的 Vitest 转译，避免多文件并行执行时首条用例触发 Testing Library 1s findBy 超时。
  await import("../src/client/agent/WorkStageSurface.js");
});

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

const workPane = () => document.querySelector(".agent-work") as HTMLElement;
const canvas = () => within(screen.getByRole("region", { name: "草稿与修改" }));
const findCanvasText = async (text: string) => within(await screen.findByRole("region", { name: "草稿与修改" })).findByText(text);
const switchWork = async (title: string) => {
  const select = await screen.findByRole("combobox", { name: "切换作品" });
  await userEvent.selectOptions(select, within(select).getByRole("option", { name: title }));
};

it("PC 首次打开定位待审组，后续交付不会抢走未点击过页签的阅读位置", async () => {
  const draft = { kind: "message_text" as const, messageId: "source", text: "当前脚本", author: "user" as const };
  const harness = installStageRoutes({ works: [workFixture({ id: "reading-work", title: "阅读位置", content: { draft } })] });
  renderAt("/agent/conv-w");
  await findCanvasText("当前脚本");
  harness.snapshot.works[0] = workFixture({ id: "reading-work", title: "阅读位置", stage: "plan", revision: 2,
    content: { draft, approved: draft }, plan: { draft: { ...draft, messageId: "new-plan", text: "新方案" } } });
  FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "next-group", kind: "work.changed", entityId: "reading-work", entityVersion: 2 });
  await screen.findByRole("option", { name: /画面与声音/ });
  expect(screen.getByRole("option", { name: /内容草稿/ })).toHaveProperty("selected", true);
  expect(canvas().queryByText("新方案")).toBeNull();
});

it("PC 继续在排队期间不再重复派发，刷新恢复处理状态且不锁另一作品", async () => {
  const source = { kind: "message_text" as const, messageId: "approved-message", text: "已认可脚本", author: "user" as const };
  const a = workFixture({ id: "work-a", title: "作品 A", content: { draft: source, approved: source } });
  const b = workFixture({ id: "work-b", title: "作品 B", content: { draft: source, approved: source } });
  let accepted = false;
  const harness = installStageRoutes({ works: [a, b], onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) {
      accepted = true;
      harness.snapshot.messages.items = [messageFixture({ id: "continue-message", requestId: "continue-request", role: "user", state: "queued", text: "继续作品 A", reviewContext: { workId: a.id, groupId: "group-content", intent: "continue" } })];
      return { status: 202, body: { requestId: "continue-request", messageId: "continue-message", state: "queued", replayed: false, runId: null } };
    }
    return null;
  } });
  const first = renderAt("/agent/conv-w");
  await userEvent.click(await screen.findByRole("button", { name: "用这版脚本继续制作" }));
  await waitFor(() => expect(accepted).toBe(true));
  expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
  expect(await screen.findByText("已加入队列，等待前面的请求完成。")).toBeInTheDocument();
  first.unmount(); renderAt("/agent/conv-w");
  expect(await screen.findByText("已加入队列，等待前面的请求完成。")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
  await switchWork("作品 B");
  expect(await screen.findByRole("button", { name: "用这版脚本继续制作" })).toBeEnabled();
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
});

it("PC 比较准确两版，选择审阅组不发送命令，聚焦审片保留聊天与稿旁意见", async () => {
  const draft = { kind: "artifact_revision" as const, artifactId: "script", revisionId: "script-rev-2", digest: "sha256:v2" };
  const harness = installStageRoutes({ works: [workFixture({ id: "work-compare", title: "山路", content: { draft }, plan: { draft: null } })] });
  renderAt("/agent/conv-w");
  await findCanvasText("script 正文 script-rev-2");
  await userEvent.click(screen.getByRole("button", { name: "比较版本" }));
  expect(await within(screen.getByRole("region", { name: "上一版内容" })).findByText("script 正文 script-rev-1")).toBeInTheDocument();
  expect(within(screen.getByRole("region", { name: "当前查看版本" })).getByText("script 正文 script-rev-2")).toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "聊天草稿");
  await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
  await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "稿旁意见");
  await userEvent.click(screen.getByRole("button", { name: "展开作品区" }));
  // B12-BUG-05 命名统一：聚焦按钮双向命名对称，返回方向即「展开对话」。
  await userEvent.click(await screen.findByRole("button", { name: "展开对话" }));
  expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("聊天草稿");
  expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("稿旁意见");
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "审阅组" }), screen.getByRole("option", { name: /画面与声音/ }));
  expect(screen.getByRole("option", { name: /画面与声音/ })).toHaveProperty("selected", true);
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
});

it("DECISION-01 舞台「在对话中改这版」只预填草稿不发送；随后的消息携带作品与版本目标", async () => {
  const draft = { kind: "artifact_revision" as const, artifactId: "script", revisionId: "script-rev-2", digest: "sha256:v2" };
  const harness = installStageRoutes({ works: [workFixture({ id: "work-revise", title: "山路", content: { draft } })],
    artifacts: [artifactFixture("script", "山路脚本", "script-rev-2", 2)] });
  renderAt("/agent/conv-w");
  await findCanvasText("script 正文 script-rev-2");
  // 绑定动作本身不产生任何请求，只把目标写进聊天草稿并亮出针对条。
  await userEvent.click(screen.getByRole("button", { name: "↗ 在对话中改这版" }));
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
  expect(screen.getByText(/针对：山路 · 山路脚本/)).toBeInTheDocument();
  const composer = screen.getByRole("textbox", { name: "消息输入" });
  expect(composer).toHaveValue("");
  expect(composer).toHaveFocus();
  await userEvent.type(composer, "保留意思，语气安静一点");
  await userEvent.click(screen.getByRole("button", { name: "发送" }));
  const command = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as MessageInput;
  expect(command).toMatchObject({ text: "保留意思，语气安静一点", target: { artifactId: "script", revisionId: "script-rev-2", workId: "work-revise" }, mode: "new" });
  // 发送完成后针对条随草稿一起清空。
  await waitFor(() => expect(screen.queryByText(/针对：/)).toBeNull());
});

describe("R2 组审阅工作台", () => {
  it("DG-R1 独立脚本只认当前准确版且保留聊天草稿；v2 草稿与已认 v1 在刷新后各自读取", async () => {
    const v1: ArtifactRevision = { ...revisionFixture("standalone", "script-v1", 1, ""), content: {
      format: "markdown", text: "", sections: [
        { id: "opening", title: "开场", text: "独立脚本第一版" },
        { id: "middle", title: "发展", text: "第一版中段：雨落在窗台。" },
        { id: "ending", title: "结尾", text: "第一版结尾：灯还亮着。" },
      ],
    } };
    const v2: ArtifactRevision = { ...revisionFixture("standalone", "script-v2", 2, "", "script-v1"), content: {
      format: "markdown", text: "", sections: [
        { id: "opening", title: "开场", text: "独立脚本第二版" },
        { id: "middle", title: "发展", text: "第二版中段：风吹开了门。" },
        { id: "ending", title: "结尾", text: "第二版结尾：天色渐明。" },
      ],
    } };
    const script = artifactFixture("standalone", "独立脚本文稿", "script-v1", 1, "script", null);
    const prompt = artifactFixture("prompt", "普通提示词", "prompt-v1", 1, "prompt", null);
    let headOutsidePage: ArtifactHead | null = null;
    const confirmationMessage = messageFixture({ id: "approved-script", role: "user", text: "认可独立脚本这一版。",
      references: { artifacts: [{ artifactId: "standalone", revisionId: "script-v1" }], proposalIds: [], runIds: [], materialBatchIds: [] } });
    const harness = installStageRoutes({ artifacts: [script, prompt], bootstrap: NO_TEXT_BOOTSTRAP,
      onRequest: (url, call) => {
        if (url.endsWith("/artifacts/standalone/revisions/script-v1")) return { status: 200, body: v1 };
        if (url.endsWith("/artifacts/standalone/revisions/script-v2")) return { status: 200, body: v2 };
        if (url.endsWith("/artifacts/standalone")) return { status: 200, body: harness.snapshot.artifacts.items[0] ?? headOutsidePage };
        if (url.endsWith("/messages/approved-script")) return { status: 200, body: harness.snapshot.messages.items[0] ?? confirmationMessage };
        if (call.method === "POST" && url.endsWith("/messages")) {
          const command = call.body as MessageInput;
          expect(command.reviewConfirmation).toEqual({ kind: "standalone_artifact", artifactId: "standalone",
            revisionId: harness.snapshot.artifacts.items[0]!.revisionId, action: "approve" });
          return { status: 202, body: { requestId: "approve-script", messageId: "approved-script", state: "completed", replayed: false, runId: null } };
        }
        return null;
      } });
    let page = renderAt("/agent/conv-w");
    await userEvent.click(await screen.findByRole("button", { name: "普通提示词" }));
    expect(screen.queryByRole("button", { name: "认可 v1" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "独立脚本文稿" }));
    await within(screen.getByRole("region", { name: "草稿与修改" })).findByText("独立脚本第一版");
    expect(screen.queryByRole("region", { name: "已确认成果" })).toBeNull();
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "先留着我的聊天草稿");
    await userEvent.click(screen.getByRole("button", { name: "认可 v1" }));
    const command = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as MessageInput;
    expect(command).toMatchObject({ target: null, skillId: null, proposalRef: null, mode: "new", reviewContext: null });
    expect(command.librarySelections).toBeUndefined();
    await waitFor(() => expect(screen.getByRole("button", { name: "认可 v1" })).toBeEnabled());

    harness.snapshot.artifacts.items[0] = { ...script, standaloneApproval: { confirmationId: "confirm-v1", revisionId: "script-v1", approvedAt: "2026-01-02T00:00:00Z" } };
    harness.snapshot.messages.items = [confirmationMessage];
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "approve-v1", kind: "message.changed", entityId: "approved-script", entityVersion: 1 });
    await within(await screen.findByRole("region", { name: "已确认成果" })).findByText("独立脚本第一版");
    expect(screen.queryByText("有更新")).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先留着我的聊天草稿");

    harness.snapshot.artifacts.items[0] = { ...harness.snapshot.artifacts.items[0]!, revisionId: "script-v2", revisionNumber: 2 };
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "draft-v2", kind: "artifact.delivered", notification: "new_output", entityId: "standalone", entityVersion: 2 });
    await waitFor(() => expect(screen.getByRole("button", { name: "独立脚本文稿", pressed: true })).toHaveTextContent("有更新"));
    expect(screen.queryByRole("button", { name: "认可 v2" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "独立脚本文稿", pressed: true }));
    await within(screen.getByRole("region", { name: "草稿与修改" })).findByText("独立脚本第二版");
    expect(within(screen.getByRole("region", { name: "已确认成果" })).getByText("独立脚本第一版")).toBeInTheDocument();
    page.unmount();
    page = renderAt("/agent/conv-w");
    const draftAfterReload = within(await screen.findByRole("region", { name: "草稿与修改" }));
    expect(await draftAfterReload.findByText("独立脚本第二版")).toBeVisible();
    expect(draftAfterReload.getByText("第二版中段：风吹开了门。")).toBeVisible();
    expect(draftAfterReload.queryByText("第一版中段：雨落在窗台。")).toBeNull();
    const approvedAfterReload = within(screen.getByRole("region", { name: "已确认成果" }));
    expect(await approvedAfterReload.findByText("独立脚本第一版")).toBeVisible();
    expect(approvedAfterReload.getByText("第一版中段：雨落在窗台。")).toBeVisible();
    expect(approvedAfterReload.getByText("第一版结尾：灯还亮着。")).toBeVisible();
    expect(approvedAfterReload.queryByText("独立脚本第二版")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "认可 v2" }));
    headOutsidePage = { ...harness.snapshot.artifacts.items[0]!, standaloneApproval: { confirmationId: "confirm-v2", revisionId: "script-v2", approvedAt: "2026-01-03T00:00:00Z" } };
    harness.snapshot.artifacts.items = [];
    harness.snapshot.messages.items = [{ ...confirmationMessage, revision: 2, references: { ...confirmationMessage.references, artifacts: [{ artifactId: "standalone", revisionId: "script-v2" }] } }];
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "approve-v2", kind: "message.changed", entityId: "approved-script", entityVersion: 2 });
    await within(screen.getByRole("region", { name: "已确认成果" })).findByText("独立脚本第二版");
    expect(approvedAfterReload.getByText("第二版中段：风吹开了门。")).toBeVisible();
    expect(approvedAfterReload.getByText("第二版结尾：天色渐明。")).toBeVisible();
    expect(approvedAfterReload.queryByText("第一版中段：雨落在窗台。")).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先留着我的聊天草稿");
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(2);
    expect(harness.snapshot.works).toEqual([]);
    expect(harness.snapshot.proposals.items).toEqual([]);
    expect(harness.snapshot.runs.items).toEqual([]);
  });

  it("DG-R1 当前视频预览一次提交准确 adopt_preview，旧版不可采用且普通 clip 认可仍独立", async () => {
    const oldSource = { kind: "artifact_revision" as const, artifactId: "clip", revisionId: "clip-v1", digest: "old" };
    const source = { ...oldSource, revisionId: "clip-v2", digest: "current" };
    const work = workFixture({ id: "work-1", title: "溪流短片", content: { draft: source, approved: oldSource } });
    const item = work.reviewGroups[0]!.items[0]!;
    item.role = "clip"; item.label = "流水预览"; item.required = false;
    let finishAdoption: (() => void) | undefined;
    const harness = installStageRoutes({ works: [work], artifacts: [artifactFixture("clip", "流水预览", "clip-v2", 2, "video")],
      onRequest: async (url, call) => {
        if (url.endsWith("/revisions/clip-v2")) return { status: 200, body: { ...videoRevisionFixture("clip", "clip-v2", "original-run", "original-blob"), revisionNumber: 2, baseRevisionId: "clip-v1" } };
        if (url.endsWith("/revisions/clip-v1")) return { status: 200, body: videoRevisionFixture("clip", "clip-v1", "old-run", "old-blob") };
        if (call.method === "POST" && url.endsWith("/messages")) {
          const confirmation = (call.body as MessageInput).reviewConfirmation;
          if (confirmation && "kind" in confirmation && confirmation.kind === "adopt_preview") {
            await new Promise<void>(resolve => { finishAdoption = resolve; });
            return { status: 202, body: { requestId: "adopt-preview", messageId: "adopted-preview", state: "completed", replayed: false, runId: null } };
          }
        }
        return null;
      } });
    renderAt("/agent/conv-w");
    const draft = within(await screen.findByRole("region", { name: "草稿与修改" }));
    await draft.findByLabelText("视频预览");
    await userEvent.click(draft.getByRole("button", { name: "看上一版" }));
    await waitFor(() => expect(draft.getByLabelText("视频预览")).toHaveAttribute("src", "/api/agent/v1/blobs/old-blob/content"));
    expect(draft.queryByRole("button", { name: "以这版「流水预览」定稿并入库" })).toBeNull();
    await userEvent.click(draft.getByRole("button", { name: "查看最新稿" }));
    await waitFor(() => expect(draft.getByLabelText("视频预览")).toHaveAttribute("src", "/api/agent/v1/blobs/original-blob/content"));
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "保留这段没发送的想法");
    const adopt = draft.getByRole("button", { name: "以这版「流水预览」定稿并入库" });
    await userEvent.click(adopt);
    expect(adopt).toBeDisabled();
    await userEvent.click(adopt);
    const posts = harness.calls.filter(call => call.method === "POST");
    expect(posts).toHaveLength(1);
    expect((posts[0]!.body as MessageInput).reviewConfirmation).toEqual({ kind: "adopt_preview", workId: "work-1", groupId: "group-content", itemId: "item-content",
      source: { artifactId: "clip", revisionId: "clip-v2" }, action: "finalize_video" });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留这段没发送的想法");
    expect(screen.queryByText(/后台制作中|等待制作|正在处理/)).toBeNull();
    finishAdoption!();
    await waitFor(() => expect(adopt).toBeEnabled());
    expect(work.reviewGroups[0]!.items[0]!.approved).toEqual(oldSource);
    await userEvent.click(draft.getByRole("button", { name: /^(?:认可 v\d+ · 流水预览|认可「流水预览」)$/ }));
    const approval = harness.calls.filter(call => call.method === "POST").at(-1)!.body as MessageInput;
    expect(approval.reviewConfirmation).toEqual({ workId: "work-1", groupId: "group-content", action: "approve", items: [{ itemId: "item-content", source }] });
  });

  it("组页签呈现当前稿与组级认可；认可走 reviewConfirmation 且不动聊天草稿", async () => {
    const work = workFixture({
      id: "work-1", title: "城市短片", stage: "content",
      content: { draft: { kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" } },
    });
    const harness = installStageRoutes({ works: [work], artifacts: [artifactFixture("art-script", "城市短片脚本", "art-script-rev-2", 2)] });
    renderAt("/agent/conv-w");
    expect(await screen.findByRole("heading", { name: "城市短片" })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "未确认" })).getByText("1 项")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "审阅组" })).toBeNull();
    await findCanvasText("art-script 正文 art-script-rev-2");
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "我还没想好，先留着");
    await userEvent.click(screen.getByRole("button", { name: "认可整组" }));
    const command = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as Record<string, unknown>;
    // subject 只按输入合同组装：artifact_revision 变体按输入合同组 subject，不展开服务端输出对象。
    expect(command.reviewConfirmation).toEqual({
      workId: "work-1", groupId: "group-content", action: "approve",
      items: [{ itemId: "item-content", source: { kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" } }],
    });
    expect(command.mode).toBe("new");
    // 认可按钮独立构造请求，不清空用户未发送的聊天草稿
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("我还没想好，先留着");
  });

  it("整组认可后空闲中间稿保留明确对象继续入口：不带认可命令且不动聊天草稿，底部无重复已认可徽标", async () => {
    const source = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" };
    const work = workFixture({
      id: "work-1", title: "城市短片", stage: "content",
      content: { draft: source, approved: source, approvedAt: "2026-01-01T00:00:00.000Z", confirmationId: "conf-1" },
    });
    const harness = installStageRoutes({ works: [work], artifacts: [artifactFixture("art-script", "城市短片脚本", "art-script-rev-2", 2)] });
    renderAt("/agent/conv-w");
    expect(await screen.findByRole("button", { name: "用这版脚本继续制作" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续下一步" })).toBeNull();
    expect(screen.queryByRole("button", { name: "认可整组" })).toBeNull();
    expect(screen.queryByRole("button", { name: "认可并继续" })).toBeNull();
    expect(document.querySelector(".agent-approval-plate")).toBeNull();
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "先聊两句别的");
    await userEvent.click(screen.getByRole("button", { name: "用这版脚本继续制作" }));
    const command = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).at(-1)!.body as Record<string, unknown>;
    expect(command.reviewConfirmation).toBeNull();
    expect(command.mode).toBe("new");
    expect(command.text).toContain("请继续");
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("先聊两句别的");
  });

  it("V1 认可与定稿分离：已认可未定稿显示可定稿并一键入库；定稿后才标已定稿，新 v2 不继承定稿", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "video", revisionId: "video-rev-1", digest: "v1" };
    const v2 = { kind: "artifact_revision" as const, artifactId: "video", revisionId: "video-rev-2", digest: "v2" };
    const harness = installStageRoutes({ works: [workFixture({ id: "work-1", title: "城市短片", stage: "video",
      video: { draft: v1, approved: v1, approvedAt: "2026-01-01T00:00:00.000Z", confirmationId: "conf-approve" } })],
      artifacts: [artifactFixture("video", "视频初稿", "video-rev-1", 1, "video")] });
    renderAt("/agent/conv-w");
    // 普通认可不等于定稿：状态如实说“已认可，可定稿”，仍保留一键定稿入口。
    expect(await screen.findByText("已认可，可定稿")).toBeInTheDocument();
    expect(screen.queryByText("已定稿")).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "以这版「视频初稿」定稿并入库" }));
    let command = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).at(-1)!.body as Record<string, unknown>;
    expect(command.reviewConfirmation).toMatchObject({ action: "finalize_video",
      items: [{ itemId: "item-video", source: { kind: "artifact_revision", artifactId: "video", revisionId: "video-rev-1", digest: "v1" } }] });

    // 定稿记录到达（finalizedSource 投影指向该版）：才显示已定稿，入口收起。
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "城市短片", stage: "video", revision: 2,
      video: { draft: v1, approved: v1, finalizedSource: v1, approvedAt: "2026-01-01T00:00:00.000Z", confirmationId: "conf-approve" } });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "finalized", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    expect(await screen.findByText("已定稿并入库")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "以这版「视频初稿」定稿并入库" })).toBeNull();

    // 新 v2 草稿到达：定稿不继承，回到待认可并重新给出一键定稿。
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "城市短片", stage: "video", revision: 3,
      video: { draft: v2, approved: v1, finalizedSource: v1, approvedAt: "2026-01-01T00:00:00.000Z", confirmationId: "conf-approve" } });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "v2", kind: "work.changed", entityId: "work-1", entityVersion: 3 });
    await userEvent.click(await screen.findByRole("button", { name: "查看最新稿" }));
    expect(await screen.findByText("新稿待确认")).toBeInTheDocument();
    // v1 仍留在右侧已确认区；新的待确认 v2 在左侧独立出现。
    expect(within(screen.getByRole("region", { name: "已确认成果" })).getByText("video 正文 video-rev-1")).toBeInTheDocument();
    await findCanvasText("video 正文 video-rev-2");
    await waitFor(() => expect(screen.getByRole("button", { name: "以这版「视频初稿」定稿并入库" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "以这版「视频初稿」定稿并入库" }));
    command = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).at(-1)!.body as Record<string, unknown>;
    expect(command.reviewConfirmation).toMatchObject({ action: "finalize_video",
      items: [{ itemId: "item-video", source: { kind: "artifact_revision", revisionId: "video-rev-2", digest: "v2" } }] });
  });

  it("UIUX-08 成片已认可未定稿时底部仅保留主按钮「定稿并入库」，不显示泛继续与重复已认可；双击不重复提交", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "video", revisionId: "video-rev-1", digest: "v1" };
    const harness = installStageRoutes({ works: [workFixture({ id: "work-1", title: "城市短片", stage: "video",
      video: { draft: v1, approved: v1, approvedAt: "2026-01-01T00:00:00.000Z", confirmationId: "conf-approve" } })],
      artifacts: [artifactFixture("video", "视频初稿", "video-rev-1", 1, "video")] });
    renderAt("/agent/conv-w");
    await screen.findByText("已认可，可定稿");
    const finalize = await screen.findByRole("button", { name: "以 v1 定稿并入库 · 视频初稿" });
    expect(finalize).toHaveClass("agent-stage-primary");
    const actionBar = finalize.closest(".agent-review-actions") as HTMLElement;
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(actionBar.querySelector(".agent-approval-plate")).toBeNull();
    // 同一连击的第二次点击不重复发送定稿命令。
    fireEvent.click(finalize, { detail: 2 });
    expect(harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))).toHaveLength(0);
    await userEvent.click(finalize);
    const command = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).at(-1)!.body as Record<string, unknown>;
    expect(command.reviewConfirmation).toMatchObject({ action: "finalize_video",
      items: [{ itemId: "item-video", source: { kind: "artifact_revision", artifactId: "video", revisionId: "video-rev-1" } }] });
  });

  it("UIUX-08 成片组带 nextIntent 时定稿仍保持唯一主按钮且不复读旧提示；已有下游成片的上游方案不显示继续与定稿", async () => {
    const nextIntent = "定稿后我会整理入库信息";
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video", revisionId: "video-rev-1", digest: "sha256:v1" };
    const base = workFixture({ id: "work-1", title: "意图节奏" });
    const approved = (artifactId: string, revisionId: string, digest: string) => ({ kind: "artifact_revision" as const, artifactId, revisionId, digest });
    installStageRoutes({
      works: [{ ...base, reviewGroups: [
        { id: "group-video", title: "视频初稿", revision: 1, nextIntent,
          items: [{ id: "item-video", label: "视频初稿", role: "video" as const, required: true,
            draft: v1, approved: v1, finalizedSource: null, confirmationId: "conf-v", approvedAt: "2026-01-02T00:00:00.000Z" }] },
        { id: "group-plan", title: "画面与声音", revision: 1, nextIntent: null,
          items: [{ id: "item-plan", label: "画面与声音", role: "plan" as const, required: true,
            draft: approved("art-plan", "plan-rev-1", "p1"), approved: approved("art-plan", "plan-rev-1", "p1"),
            finalizedSource: null, confirmationId: "conf-p", approvedAt: "2026-01-02T00:00:00.000Z" }] },
      ] }],
      artifacts: [artifactFixture("art-video", "成片", "video-rev-1", 1, "video"), artifactFixture("art-plan", "方案", "plan-rev-1", 1, "script")] });
    renderAt("/agent/conv-w");
    await screen.findByText("已认可，可定稿");
    const finalize = await screen.findByRole("button", { name: "以 v1 定稿并入库 · 视频初稿" });
    expect(finalize).toHaveClass("agent-stage-primary");
    const actionBar = finalize.closest(".agent-review-actions") as HTMLElement;
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(screen.queryByText(nextIntent)).toBeNull();
    // 切到已认可的上游方案组：已有下游成片，底部不出现继续也不出现定稿入口。
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "审阅组" }), screen.getByRole("option", { name: /画面与声音/ }));
    await findCanvasText("art-plan 正文 plan-rev-1");
    const planBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(within(planBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(within(planBar).queryByRole("button", { name: /定稿并入库/ })).toBeNull();
  });

  it("UIUX-08 对照试听与历史版本视图收起底部定稿入口，回到当前稿后恢复", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "video", revisionId: "video-rev-1", digest: "v1" };
    const v2 = { kind: "artifact_revision" as const, artifactId: "video", revisionId: "video-rev-2", digest: "v2" };
    const media = (revisionId: string, version: number) => ({ ...videoRevisionFixture("video", revisionId, `run-${version}`, `blob-${version}`),
      revisionNumber: version, baseRevisionId: version > 1 ? "video-rev-1" : null });
    const harness = installStageRoutes({ works: [workFixture({ id: "work-1", title: "城市短片", stage: "video",
      video: { draft: v2, approved: v2, approvedAt: "2026-01-01T00:00:00.000Z", confirmationId: "conf-approve" } })],
      artifacts: [artifactFixture("video", "视频初稿", "video-rev-2", 2, "video")],
      onRequest: url => url.endsWith("/revisions/video-rev-2") ? { status: 200, body: media("video-rev-2", 2) }
        : url.endsWith("/revisions/video-rev-1") ? { status: 200, body: media("video-rev-1", 1) } : null });
    renderAt("/agent/conv-w");
    const finalize = await screen.findByRole("button", { name: "以 v2 定稿并入库 · 视频初稿" });
    await userEvent.click(screen.getByRole("button", { name: "比较版本" }));
    await userEvent.click(await screen.findByRole("button", { name: "上一版 v1（0:03）" }));
    expect(document.querySelector('[data-cut="previous"] video')).toHaveAttribute("preload", "metadata");
    const compareBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(within(compareBar).getByRole("button", { name: "回到 v2" })).toBeInTheDocument();
    expect(within(compareBar).queryByRole("button", { name: /定稿并入库/ })).toBeNull();
    await userEvent.click(within(compareBar).getByRole("button", { name: "回到 v2" }));
    expect(await screen.findByRole("button", { name: "以 v2 定稿并入库 · 视频初稿" })).toBeEnabled();
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("V1 出背景新稿时继续看旧稿：整组认可被禁用并指出原因，单项仍可认；回最新稿后整组只提交准确当前稿", async () => {
    const char = { kind: "artifact_revision" as const, artifactId: "art-char", revisionId: "char-rev-1", digest: "c1" };
    const sceneV1 = { kind: "artifact_revision" as const, artifactId: "art-scene", revisionId: "scene-rev-1", digest: "s1" };
    const sceneV2 = { kind: "artifact_revision" as const, artifactId: "art-scene", revisionId: "scene-rev-2", digest: "s2" };
    const work: Work = {
      id: "work-1", title: "城市短片", revision: 1,
      reviewGroups: [{
        id: "group-visual", title: "视觉方向", revision: 1, nextIntent: null,
        items: [
          { id: "item-char", label: "人物", role: "character", required: true, draft: char, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
          { id: "item-scene", label: "背景", role: "scene", required: true, draft: sceneV2, approved: sceneV1, finalizedSource: null, confirmationId: "conf-scene-old", approvedAt: "2026-01-01T00:00:00.000Z" },
        ],
      }],
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const harness = installStageRoutes({ works: [work],
      artifacts: [artifactFixture("art-char", "人物", "char-rev-1", 1), artifactFixture("art-scene", "背景", "scene-rev-2", 2)] });
    renderAt("/agent/conv-w");
    await userEvent.click(await screen.findByRole("button", { name: "审阅背景 v2" }));
    await findCanvasText("art-scene 正文 scene-rev-2");
    // 背景停留在旧版阅读：整组动作禁用并说明原因，人物单项认可不受影响。
    await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
    await findCanvasText("art-scene 正文 art-scene-rev-1");
    expect(screen.getByText("「背景」正在看旧版")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "认可整组" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "认可并继续" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "审阅人物 v1" }));
    expect(screen.getByRole("button", { name: /^(?:认可 v\d+ · 人物|认可「人物」)$/ })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: /^(?:认可 v\d+ · 人物|认可「人物」)$/ }));
    await waitFor(() => expect(harness.calls.some(call => call.method === "POST" && call.url.endsWith("/messages"))).toBe(true));

    // 人物认可落库、背景回到最新稿后：整组恢复，且只提交背景的准确当前稿 v2。
    harness.snapshot.works[0] = { ...work, revision: 2, reviewGroups: [{ ...work.reviewGroups[0]!, revision: 2,
      items: [
        { ...work.reviewGroups[0]!.items[0]!, approved: char, confirmationId: "conf-char", approvedAt: "2026-01-01T00:00:00.000Z" },
        work.reviewGroups[0]!.items[1]!,
      ] }] };
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "char-ok", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await userEvent.click(screen.getByRole("button", { name: "审阅背景 v2" }));
    await findCanvasText("art-scene 正文 scene-rev-2");
    expect(screen.getByRole("button", { name: "认可整组" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "认可整组" }));
    const command = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).at(-1)!.body as Record<string, unknown>;
    expect(command.reviewConfirmation).toMatchObject({ action: "approve",
      items: [{ itemId: "item-scene", source: { kind: "artifact_revision", revisionId: "scene-rev-2", digest: "s2" } }] });
  });

  it("V1 当前稿未加载时整组认可同样被禁用；单项路径不依赖整组", async () => {
    const char = { kind: "artifact_revision" as const, artifactId: "art-char", revisionId: "char-rev-1", digest: "c1" };
    const sceneV2 = { kind: "artifact_revision" as const, artifactId: "art-scene", revisionId: "scene-rev-2", digest: "s2" };
    const work: Work = {
      id: "work-1", title: "城市短片", revision: 1,
      reviewGroups: [{
        id: "group-visual", title: "视觉方向", revision: 1, nextIntent: null,
        items: [
          { id: "item-char", label: "人物", role: "character", required: true, draft: char, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
          { id: "item-scene", label: "背景", role: "scene", required: true, draft: sceneV2, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
        ],
      }],
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    };
    installStageRoutes({ works: [work],
      artifacts: [artifactFixture("art-char", "人物", "char-rev-1", 1)],
      onRequest: url => url.endsWith("/revisions/scene-rev-2")
        ? new Promise<RouteResult>(() => { /* 当前稿悬停未加载 */ }) : null });
    renderAt("/agent/conv-w");
    await findCanvasText("art-char 正文 char-rev-1");
    expect(screen.getByText("「背景」的最新稿还没打开")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "认可整组" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^(?:认可 v\d+ · 人物|认可「人物」)$/ })).toBeEnabled();
  });

  it("无可用文本模型时：纯认可仍可用，继续禁用并给出受控说明", async () => {
    const work = workFixture({
      id: "work-1", title: "城市短片", stage: "content",
      content: { draft: { kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" } },
    });
    const harness = installStageRoutes({
      works: [work], bootstrap: NO_TEXT_BOOTSTRAP,
      artifacts: [artifactFixture("art-script", "城市短片脚本", "art-script-rev-2", 2)],
    });
    renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 art-script-rev-2");
    expect(screen.getByRole("button", { name: "认可整组" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "认可整组" }));
    await waitFor(() => expect(harness.calls.some(call => call.method === "POST" && call.url.endsWith("/messages"))).toBe(true));
    const item = work.reviewGroups[0]!.items[0]!;
    harness.snapshot.works[0] = { ...work, revision: 2, reviewGroups: [{ ...work.reviewGroups[0]!, items: [{ ...item, approved: item.draft }] }] };
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "approval", kind: "work.changed", entityId: work.id, entityVersion: 2 });
    expect(await screen.findByRole("button", { name: "用这版脚本继续制作" })).toBeDisabled();
    expect(screen.getByText("继续需要可用的文本模型")).toBeInTheDocument();
  });

  it("查看旧版本时不能确认；回到最新稿后恢复确认入口", async () => {
    const work = workFixture({
      id: "work-1", title: "城市短片", stage: "content",
      content: { draft: { kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" } },
    });
    installStageRoutes({ works: [work], artifacts: [artifactFixture("art-script", "城市短片脚本", "art-script-rev-2", 2)] });
    renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 art-script-rev-2");
    await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
    await findCanvasText("art-script 正文 art-script-rev-1");
    expect(screen.getByText("正在看旧版本，不能在这里确认；请回到最新稿。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ })).toBeNull();
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveAttribute("readonly");
    expect(screen.getByText("旧稿意见仅供查看，可以复制后继续讨论。")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
    await findCanvasText("art-script 正文 art-script-rev-2");
    expect(screen.getByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ })).toBeEnabled();
  });

  it("读稿失败有重试；新组到达和 A/B 切换保留阅读组与未发送意见", async () => {
    const draft = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" };
    const a = workFixture({ id: "work-1", title: "城市短片", content: { draft } });
    const b = workFixture({ id: "work-2", title: "咖啡短片" });
    let failRead = true;
    const harness = installStageRoutes({ works: [a, b], artifacts: [artifactFixture("art-script", "城市内容", draft.revisionId, 2)],
      onRequest: url => url.endsWith(`/revisions/${draft.revisionId}`) && failRead
        ? { status: 503, body: { code: "UNAVAILABLE", message: "暂不可读" } } : null });
    renderAt("/agent/conv-w");
    await switchWork("城市短片");
    await screen.findByText("草稿读取失败。");
    failRead = false;
    await userEvent.click(screen.getByRole("button", { name: "重试读取草稿" }));
    await findCanvasText("art-script 正文 art-script-rev-2");
    expect(screen.getByRole("region", { name: "已确认成果" })).toBeVisible();
    // 唯一组无需选择器；新组到达也不能抢走正在看的事项。
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "结尾我还在想");
    harness.snapshot.works[0] = workFixture({ id: a.id, title: a.title, revision: 2, stage: "plan",
      content: { draft, approved: draft, confirmationId: "conf-content" },
      plan: { draft: { kind: "artifact_revision", artifactId: "art-plan", revisionId: "plan-rev-1", digest: "p" } } });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "plan-arrived", kind: "work.changed", entityId: a.id, entityVersion: 2 });
    await waitFor(() => expect(screen.getByRole("option", { name: /画面与声音/ })).toBeInTheDocument());
    expect(screen.getByRole("option", { name: /内容草稿/ })).toHaveProperty("selected", true);
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("结尾我还在想");
    await switchWork("咖啡短片");
    await switchWork("城市短片");
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("结尾我还在想");
    await userEvent.click(screen.getByRole("button", { name: "全部作品 2 件" }));
    await userEvent.click(screen.getByRole("button", { name: "审阅城市短片" }));
    expect(screen.queryByRole("button", { name: "回到创作" })).toBeNull();
    expect(screen.getByRole("region", { name: "草稿与修改" })).toBeVisible();
    expect(screen.getByRole("region", { name: "已确认成果" })).toBeVisible();
    expect(screen.getByRole("option", { name: /内容草稿/ })).toHaveProperty("selected", true);
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("结尾我还在想");
  });

  it("旧版成品保留在成果区；未定稿的新视频只在草稿区预览", async () => {
    const source = { kind: "message_text" as const, messageId: "old-user-message", text: "采用的确切内容，不需要重新读取原消息", author: "user" as const };
    const video = { kind: "artifact_revision" as const, artifactId: "video", revisionId: "video-rev-2", digest: "v2" };
    installStageRoutes({ works: [workFixture({ id: "work-1", title: "城市短片", stage: "video",
      content: { draft: source, approved: source },
      video: { draft: video, approved: { ...video, revisionId: "video-rev-1", digest: "v1" } } })],
      artifacts: [artifactFixture("video", "视频初稿", "video-rev-2", 2, "video")],
      onRequest: url => /revisions\/video-rev-[12]$/.test(url) ? { status: 200, body: {
        ...revisionFixture("video", url.endsWith("1") ? "video-rev-1" : "video-rev-2", url.endsWith("1") ? 1 : 2, "", null),
        content: { format: "media", blobId: url.endsWith("1") ? "file-approved" : "file-real", mimeType: "video/mp4", durationMs: 3000, width: 640, height: 360, sources: [] },
      } } : null });
    renderAt("/agent/conv-w");
    await waitFor(() => expect(screen.getByRole("button", { name: "以这版「视频初稿」定稿并入库" })).toBeEnabled());
    await waitFor(() => expect(within(screen.getByRole("region", { name: "草稿与修改" })).getByLabelText("视频预览")).toHaveAttribute("src", "/api/agent/v1/blobs/file-real/content"));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "审阅组" }), screen.getByRole("option", { name: /内容草稿/ }));
    expect(await within(screen.getByRole("region", { name: "已确认成果" })).findByText(source.text)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("region", { name: "已确认成果" }).querySelector("img")).toBeInTheDocument());
    // 成果区保留已认可内容与上一版定稿视频；新版未定稿不进成果区
    expect(screen.getByRole("region", { name: "已确认成果" }).querySelector("img")).toHaveAttribute("src", "/api/agent/v1/blobs/file-approved/poster");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "审阅组" }), screen.getByRole("option", { name: /视频初稿/ }));
    expect(within(screen.getByRole("region", { name: "草稿与修改" })).getByLabelText("视频预览")).toHaveAttribute("src", "/api/agent/v1/blobs/file-real/content");
    expect(screen.getByRole("region", { name: "已确认成果" }).querySelector("img")).toHaveAttribute("src", "/api/agent/v1/blobs/file-approved/poster");
  });

  it("受理门槛由服务端推导：受阻提案只显示原因，不出现确认入口", async () => {
    const source = { kind: "message_text" as const, messageId: "m", text: "内容", author: "user" as const };
    const blocked = { ...proposalFixture("proposal-blocked", "等待认可的制作", "work-1"),
      acceptanceBlocker: { code: "INPUT_APPROVAL_REQUIRED" as const, message: "还需认可「画面与声音」后才能开始制作。", action: "review_inputs" as const } };
    installStageRoutes({ works: [workFixture({ id: "work-1", title: "城市短片", stage: "plan",
      content: { draft: source, approved: source } })],
      proposals: [blocked], messages: [messageFixture({ id: "m-plan", role: "assistant", text: "先准备了提案。",
        references: { artifacts: [], proposalIds: [blocked.id], runIds: [], materialBatchIds: [] } })] });
    renderAt("/agent/conv-w");
    await screen.findByText("先准备了提案。");
    expect(screen.getByText("还需认可「画面与声音」后才能开始制作。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认制作" })).toBeNull();
  });

  it("认可后新组可查看但不抢阅读位置；有跨组待审时优先本地审阅下一项，全审完才发明确继续命令", async () => {
    const source = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" };
    const planSource = { kind: "artifact_revision" as const, artifactId: "art-plan", revisionId: "art-plan-rev-1", digest: "sha256:art-plan-rev-1" };
    const work = workFixture({
      id: "work-1", title: "城市短片", stage: "content",
      content: { draft: source },
    });
    const harness = installStageRoutes({
      works: [work], artifacts: [artifactFixture("art-script", "城市短片脚本", "art-script-rev-2", 2), artifactFixture("art-plan", "画面方案", "art-plan-rev-1", 1)],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          const confirmation = (call.body as MessageInput).reviewConfirmation;
          if (confirmation && !("kind" in confirmation) && confirmation.groupId === "group-content") {
            harness.snapshot.works = [workFixture({
              id: "work-1", title: "城市短片", stage: "plan", revision: 2, updatedAt: "2026-01-02T00:00:00.000Z",
              content: { draft: source, approved: source, approvedAt: "2026-01-02T00:00:00.000Z", confirmationId: "conf-2" },
              plan: { draft: planSource },
            })];
          } else if (confirmation && !("kind" in confirmation) && confirmation.groupId === "group-plan") {
            harness.snapshot.works = [workFixture({
              id: "work-1", title: "城市短片", stage: "plan", revision: 3, updatedAt: "2026-01-03T00:00:00.000Z",
              content: { draft: source, approved: source, approvedAt: "2026-01-02T00:00:00.000Z", confirmationId: "conf-2" },
              plan: { draft: planSource, approved: planSource, approvedAt: "2026-01-03T00:00:00.000Z", confirmationId: "conf-3" },
            })];
          }
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 art-script-rev-2");
    await userEvent.click(screen.getByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ }));
    const command = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as Record<string, unknown>;
    expect(command.reviewConfirmation).toMatchObject({
      workId: "work-1", groupId: "group-content", action: "approve",
      items: [{ itemId: "item-content", source: { kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" } }],
    });
    // 新组到达后仍保留原内容，认可不隐式发起制作，且有跨组待审时优先本地「审阅下一项」。
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
    await waitFor(() => expect(within(screen.getByRole("region", { name: "未确认" })).getByText("1 项")).toBeInTheDocument());
    expect(screen.getByRole("option", { name: /内容草稿/ })).toHaveProperty("selected", true);
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    const reviewNext = await screen.findByRole("button", { name: "审阅下一项" });
    await waitFor(() => expect(reviewNext).toBeEnabled());
    await userEvent.click(reviewNext);
    await findCanvasText("art-plan 正文 art-plan-rev-1");
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: /^(?:认可 v\d+ · 画面与声音|认可「画面与声音」)$/ }));
    const continuePlan = await screen.findByRole("button", { name: "用这版方案继续制作" });
    await waitFor(() => expect(continuePlan).toBeEnabled());
    await userEvent.click(continuePlan);
    const continued = harness.calls.filter(call => call.method === "POST").at(-1)!.body as MessageInput;
    expect(continued.reviewConfirmation).toBeNull();
    expect(continued.reviewContext).toEqual({
      workId: "work-1", groupId: "group-plan", intent: "continue", itemId: "item-plan", source: planSource,
    });
    expect(window.localStorage.getItem("vf:agent-review:conv-w:work-1:group-content:approve_and_continue:art-script:art-script-rev-2")).toBeNull();
  });

  it("同作品旧制作结果待核实时，两处配音提案都能查看旧记录，终态后才恢复确认", async () => {
    const run = runFixture("colab", "片头镜头", "video", "v1", [], "unknown");
    run.outputRevisions = [];
    const accepted: Proposal = { ...proposalFixture("proposal-colab", "片头提案", run.workId), state: "accepted", acceptedRunId: run.id };
    const speech: Proposal = { ...proposalFixture("speech", "旁白", run.workId), spec: {
      type: "paid_production", requestSource: { requestId: "request", messageId: "message" }, purpose: "production",
      workId: run.workId, title: "旁白", scope: "配音", inputSources: [], reviewInputs: [],
      operations: [{ operationId: "voice", kind: "speech", outputSlot: "audio", inputs: [{ kind: "text", text: "清晨" }],
        model: BOOTSTRAP.models[0]!.binding, parameters: { voiceId: "test", format: "mp3" }, maxCreateAttempts: 1,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded" }],
      finalOutput: { operationId: "voice", outputSlot: "audio" }, maxSpend: { currency: "CNY", amountMinor: 0 },
    } };
    const proposals = [speech, accepted, proposalFixture("other", "另一作品提案", "work-2"), proposalFixture("free", "独立提案", null)];
    const { snapshot, calls } = installStageRoutes({
      works: [workFixture({ id: "work-2", title: "同名作品" }), workFixture({ id: run.workId, title: "同名作品" })],
      proposals, messages: [messageFixture({ id: "m-voice", role: "assistant", text: "待审提案",
        references: { artifacts: [], proposalIds: proposals.map(p => p.id), runIds: [], materialBatchIds: [] } })],
      onRequest: url => url.endsWith("/runs/colab") ? { status: 200, body: run } : null,
    });
    snapshot.runs.items = [run];
    renderAt("/agent/conv-w");
    const cards = (title: string) => screen.getAllByText(title, { selector: ".frame-production-proposal > header > strong" })
      .map(node => within(node.closest<HTMLElement>(".frame-production-proposal")!));
    // 右栏关闭时，对话流承载唯一完整卡并具备完整阻塞保护
    await waitFor(() => expect(cards("旁白")).toHaveLength(1));
    expect(cards("旁白")[0]!.getByText("暂不可确认")).toBeVisible();
    expect(cards("旁白")[0]!.getByRole("button", { name: "确认制作" })).toBeDisabled();
    expect(cards("旁白")[0]!.getByText(/片头镜头.*结果待核实/)).toBeVisible();
    expect(cards("旁白")[0]!.getByRole("button", { name: "查看制作记录" })).toBeEnabled();
    expect(cards("旁白")[0]!.getByRole("button", { name: "回复这份提案" })).toBeEnabled();

    // 展开右栏提案面板：同一提案仍只留 1 张完整卡（右栏），对话流收起为状态摘要与定位/记录入口
    await userEvent.click(await screen.findByText("制作提案 · 4"));
    await waitFor(() => expect(document.querySelectorAll('.agent-proposals-list .frame-production-proposal')).toHaveLength(4));
    expect(cards("旁白")).toHaveLength(1);
    const chatRef = document.querySelector<HTMLElement>('.agent-messages [data-proposal-ref="speech"]')!;
    expect(chatRef).toHaveTextContent("关联提案：旁白 · 暂不可确认");
    expect(within(chatRef).getByRole("button", { name: "查看制作记录" })).toBeEnabled();
    const stageCard = cards("旁白")[0]!;
    expect(stageCard.getByText("暂不可确认")).toBeVisible();
    expect(stageCard.getByRole("button", { name: "确认制作" })).toBeDisabled();
    expect(stageCard.getByText(/片头镜头.*结果待核实/)).toBeVisible();
    expect(stageCard.getByRole("button", { name: "查看制作记录" })).toBeEnabled();
    expect(stageCard.getByRole("button", { name: "回复这份提案" })).toBeEnabled();
    for (const title of ["另一作品提案", "独立提案"]) {
      expect(cards(title)).toHaveLength(1);
      expect(cards(title)[0]!.getByRole("button", { name: "确认制作" })).toBeEnabled();
    }
    expect(cards("片头提案")).toHaveLength(1);
    expect(cards("片头提案")[0]!.getByRole("button", { name: "已受理" })).toBeDisabled();
    expect(cards("片头提案")[0]!.queryByText(/片头镜头.*结果待核实/)).toBeNull();
    await userEvent.click(stageCard.getByRole("button", { name: "回复这份提案" }));
    expect(screen.getByText(/可继续讨论.*片头镜头/)).toBeVisible();
    const input = screen.getByRole("textbox", { name: "消息输入" });
    const send = screen.getByRole("button", { name: "发送" });
    fireEvent.change(input, { target: { value: "确认制作前先改一下语速" } });
    expect(send).toBeEnabled();
    for (const value of ["开始制作", " 按这份开始．", "确认制作。"]) {
      fireEvent.change(input, { target: { value } });
      expect(send).toBeDisabled();
    }
    fireEvent.keyDown(input, { key: "Enter" });
    await userEvent.click(stageCard.getByRole("button", { name: "查看制作记录" }));
    await screen.findByRole("heading", { name: "制作记录" });
    expect(document.querySelector(".agent-run > header")).toHaveTextContent(run.title);
    emitRunState(run, "cancel_requested");
    await waitFor(() => expect(cards("旁白")[0]!.getByText(/片头镜头.*正在确认取消/)).toBeVisible());
    expect(cards("旁白")[0]!.getByRole("button", { name: "确认制作" })).toBeDisabled();
    emitRunState(run, "cancelled");
    await waitFor(() => expect(cards("旁白")[0]!.getByRole("button", { name: "确认制作" })).toBeEnabled());
    expect(cards("旁白")).toHaveLength(1);
    expect(cards("旁白")[0]!.queryByRole("button", { name: "查看制作记录" })).toBeNull();
    expect(chatRef).toHaveTextContent("关联提案：旁白");
    expect(chatRef).not.toHaveTextContent("暂不可确认");
    expect(chatRef).not.toHaveTextContent("待确认");
    expect(within(chatRef).queryByRole("button", { name: "查看制作记录" })).toBeNull();

    // 关闭右栏提案面板：对话流恢复唯一完整卡，确认入口同样已恢复可用
    await userEvent.click(screen.getByText("制作提案 · 4"));
    await waitFor(() => expect(document.querySelectorAll(".agent-proposals-list .frame-production-proposal")).toHaveLength(0));
    expect(cards("旁白")).toHaveLength(1);
    expect(cards("旁白")[0]!.getByRole("button", { name: "确认制作" })).toBeEnabled();
    expect(cards("旁白")[0]!.queryByRole("button", { name: "查看制作记录" })).toBeNull();
    expect(input).toHaveValue("确认制作。");
    expect(send).toBeEnabled();
    expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it.each([
    ["queued", "等待制作", "succeeded"],
    ["running", "后台制作中", "failed"],
  ] as const)("提案确认遇到 409 RUN_BUSY 时说明未受理，刷新到 %s 后等待终态，不重发", async (state, label, end) => {
    const proposal = proposalFixture("voice", "新增配音", "work-1");
    const run: Run = { ...runFixture("other-run", "已有合成", "video", "v1", [], state),
      outputRevisions: [], origin: { kind: "local_request", requestId: "local" } };
    let release!: () => void;
    const refreshing = new Promise<void>(resolve => { release = resolve; });
    const { snapshot, calls } = installStageRoutes({
      proposals: [proposal], messages: [messageFixture({ id: "m-race", role: "assistant", text: "提案就绪",
        references: { artifacts: [], proposalIds: [proposal.id], runIds: [], materialBatchIds: [] } })],
      onRequest: async url => {
        if (url.endsWith("/acceptances")) {
          snapshot.runs.items = [run];
          return { status: 409, body: { code: "RUN_BUSY", message: "这件作品已经在制作中。" } };
        }
        if (url.endsWith("/runs/other-run")) return { status: 200, body: run };
        if (url.endsWith("/snapshot") && snapshot.runs.items.length) await refreshing;
        return null;
      },
    });
    renderAt("/agent/conv-w");
    const confirm = await screen.findByRole("button", { name: "确认制作" });
    await userEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent(/未受理.*制作记录/);
    expect(confirm).toBeDisabled();
    expect(calls.filter(call => call.url.endsWith("/snapshot"))).toHaveLength(2);
    release();
    await screen.findByText(new RegExp(`已有合成.*${label}`));
    expect(screen.getByRole("button", { name: "确认制作" })).toBeDisabled();
    await userEvent.click(confirm);
    emitRunState(run, end);
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(calls.filter(call => call.url.endsWith("/acceptances"))).toHaveLength(1);
  });

  it("提案确认走准确受理端点；已受理提案不再出现确认入口", async () => {
    const source = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" };
    const ready = proposalFixture("proposal-bound", "城市短片制作", "work-1");
    const accepted = { ...proposalFixture("proposal-done", "旧一次制作", "work-1"), digest: "c".repeat(64), state: "accepted" as const, acceptedRunId: "run-done" };
    const harness = installStageRoutes({
      works: [workFixture({ id: "work-1", title: "城市短片", stage: "plan",
        content: { draft: source, approved: source },
        plan: { draft: { kind: "artifact_revision", artifactId: "art-plan", revisionId: "art-plan-rev-2", digest: "sha256:art-plan-rev-2" } } })],
      proposals: [ready, accepted],
      bootstrap: { ...BOOTSTRAP, models: [...BOOTSTRAP.models, { ...BOOTSTRAP.models[0]!, kind: "video", features: ["offline-fixture"] }] },
      artifacts: [artifactFixture("art-script", "城市短片脚本", "art-script-rev-2", 2), artifactFixture("art-plan", "画面方案", "art-plan-rev-2", 2)],
      messages: [messageFixture({ id: "m-proposals", role: "assistant", text: "独立提案与旧提案保留各自引用。",
        references: { artifacts: [], proposalIds: [ready.id, accepted.id], runIds: [], materialBatchIds: [] } })],
      onRequest: (url, call) => call.method === "POST" && url.endsWith("/acceptances")
        ? { status: 409, body: { code: "PROPOSAL_STALE", message: "已捕获本次提案引用，测试不启动制作。" } } : null,
    });
    renderAt("/agent/conv-w");
    await screen.findByText("独立提案与旧提案保留各自引用。");
    const chat = document.querySelector(".agent-messages") as HTMLElement;
    const readyCard = within(chat).getByText(ready.spec.title).closest(".frame-production-proposal") as HTMLElement;
    expect(within(readyCard).getByRole("button", { name: "确认制作" })).toBeEnabled();
    const doneCard = within(chat).getByText(accepted.spec.title).closest(".frame-production-proposal") as HTMLElement;
    expect(within(doneCard).queryByRole("button", { name: "确认制作" })).toBeNull();
    expect(within(doneCard).getByRole("button", { name: "已受理" })).toBeDisabled();
    expect(harness.calls.filter(call => call.url.endsWith("/acceptances"))).toHaveLength(0);
    await userEvent.click(within(readyCard).getByRole("button", { name: "确认制作" }));
    await screen.findByRole("alert");
    const accepts = harness.calls.filter(call => call.url.endsWith("/acceptances"));
    expect(accepts).toHaveLength(1);
    expect(accepts[0]!.url).toContain(`/proposals/${ready.id}/acceptances`);
    expect(accepts[0]!.body).toMatchObject({ proposalDigest: ready.digest });
  });

  it("整组认可立即进入成果区，且不动聊天草稿", async () => {
    const source = { kind: "message_text" as const, messageId: "content-message", text: "已确认的内容", author: "user" as const };
    const plan = { kind: "artifact_revision" as const, artifactId: "plan", revisionId: "plan-rev-1", digest: "sha256:plan-rev-1" };
    const harness = installStageRoutes({ works: [workFixture({ id: "work-1", title: "城市短片", stage: "plan",
      content: { draft: source, approved: source }, plan: { draft: plan } })],
      artifacts: [artifactFixture("plan", "画面与声音方案", plan.revisionId, 1)],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          const body = call.body as MessageInput;
          if (body.reviewConfirmation) {
            harness.snapshot.works[0] = workFixture({ id: "work-1", title: "城市短片", stage: "plan", revision: 2,
              content: { draft: source, approved: source }, plan: { draft: plan, approved: plan, approvedAt: "2026-01-02T00:00:00.000Z", confirmationId: "plan-confirmed" } });
          }
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("plan 正文 plan-rev-1");
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "这句先不发送");
    await userEvent.click(screen.getByRole("button", { name: "认可整组" }));
    const result = screen.getByRole("region", { name: "已确认成果" });
    expect(await within(result).findByText("plan 正文 plan-rev-1")).toBeInTheDocument();
    const commands = harness.calls.filter(call => call.method === "POST").map(call => call.body as MessageInput);
    expect(commands).toHaveLength(1);
    expect(commands[0]!.reviewConfirmation).toMatchObject({ action: "approve", groupId: "group-plan" });
    expect(commands[0]!.target).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("这句先不发送");

    const nextPlan = { ...plan, revisionId: "plan-rev-2", digest: "sha256:plan-rev-2" };
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "城市短片", stage: "plan", revision: 3,
      content: { draft: source, approved: source }, plan: { draft: nextPlan, approved: plan, confirmationId: "plan-confirmed" } });
    harness.snapshot.artifacts.items[0] = artifactFixture("plan", "画面与声音方案", nextPlan.revisionId, 2);
    FakeEventSource.instances.find(eventSource => !eventSource.closed)!.emit("business", { eventId: "narration-updated", kind: "work.changed", entityId: "work-1", entityVersion: 3 });
    await userEvent.click(await screen.findByRole("button", { name: "查看最新稿" }));
    expect(await within(screen.getByRole("region", { name: "草稿与修改" })).findByText("plan 正文 plan-rev-2")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "已确认成果" })).getByText("plan 正文 plan-rev-1")).toBeInTheDocument();
  });

  it("认可结果未知重试沿用原命令，成功后明确继续使用独立命令", async () => {
    const source = { kind: "message_text" as const, messageId: "content-message", text: "已确认的内容", author: "user" as const };
    const plan = { kind: "artifact_revision" as const, artifactId: "plan", revisionId: "plan-rev-1", digest: "sha256:plan-rev-1" };
    let postCount = 0;
    const harness = installStageRoutes({ works: [workFixture({ id: "work-1", title: "城市短片", stage: "plan",
      content: { draft: source, approved: source }, plan: { draft: plan } })],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          postCount += 1;
          if (postCount < 3) return { status: 502, body: { code: "UNAVAILABLE", message: "结果未知" } };
          if ((call.body as MessageInput).reviewConfirmation) harness.snapshot.works[0] = workFixture({ id: "work-1", title: "城市短片", stage: "plan", revision: 2,
            content: { draft: source, approved: source }, plan: { draft: plan, approved: plan } });
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("plan 正文 plan-rev-1");
    const approve = () => screen.getByRole("button", { name: /^(?:认可 v\d+ · 画面与声音|认可「画面与声音」)$/ });
    await userEvent.click(approve());
    await screen.findByRole("alert");
    const first = harness.calls.filter(call => call.method === "POST").at(-1)!.body as MessageInput;
    expect(first.reviewConfirmation).toMatchObject({ action: "approve", workId: "work-1", groupId: "group-plan" });
    await waitFor(() => expect(approve()).toBeEnabled());
    await userEvent.click(approve());
    await waitFor(() => expect(postCount).toBe(2));
    expect((harness.calls.filter(call => call.method === "POST").at(-1)!.body as MessageInput).commandId).toBe(first.commandId);
    await waitFor(() => expect(approve()).toBeEnabled());
    await userEvent.click(approve());
    const next = await screen.findByRole("button", { name: "用这版方案继续制作" });
    await waitFor(() => expect(next).toBeEnabled());
    await userEvent.click(next);
    const continued = harness.calls.filter(call => call.method === "POST").at(-1)!.body as MessageInput;
    expect(continued.commandId).not.toBe(first.commandId);
    expect(continued.reviewConfirmation).toBeNull();
    expect(continued.reviewContext).toEqual({
      workId: "work-1", groupId: "group-plan", intent: "continue", itemId: "item-plan", source: plan,
    });
    expect(postCount).toBe(4);
  });

  it("素材批次按消息引用点开：原始顺序、署名来源许可、空批次如实说明", async () => {
    const work = workFixture({
      id: "work-1", title: "城市短片", stage: "plan",
      content: { draft: { kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" } },
    });
    const searchMessage = messageFixture({
      id: "msg-search", role: "assistant", text: "按第二镜找了夜景素材。",
      references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: ["batch-1", "batch-2"] },
    });
    const harness = installStageRoutes({
      works: [work], messages: [searchMessage],
      materialBatches: [batchIndexFixture("batch-1", "城市夜景", "video", 3), batchIndexFixture("batch-2", "雨后街道", "image", 0)],
      batchDetails: {
        "batch-1": batchFixture("batch-1", "城市夜景", [
          { ...candidateFixture("c-2", "夜景天桥", "video"), width: 1920, height: 1080, dimensionsKind: "download" },
          { ...candidateFixture("c-1", "路灯人流", "image"), provider: "pixabay", width: 2883, height: 1754, dimensionsKind: "source" },
          { ...candidateFixture("c-0", "未知尺寸", "image"), width: null, height: null },
        ]),
        "batch-2": batchFixture("batch-2", "雨后街道", []),
      },
    });
    renderAt("/agent/conv-w");
    await screen.findByText("按第二镜找了夜景素材。");
    const row = document.querySelector('[data-message-id="msg-search"]')! as HTMLElement;
    const chip = within(row).getByRole("button", { name: /城市夜景/ });
    expect(chip).toHaveTextContent("素材批次 · 3 项");
    await userEvent.click(chip);
    // 详情按批次原始顺序展示，不按标题重排
    const items = await screen.findAllByRole("listitem");
    const titles = items.map(item => item.textContent ?? "");
    expect(titles.findIndex(value => value.includes("夜景天桥"))).toBeLessThan(titles.findIndex(value => value.includes("路灯人流")));
    expect(screen.getByText(/可采用尺寸 1920×1080/)).toBeInTheDocument();
    expect(screen.getByText(/来源图 2883×1754/)).toBeInTheDocument();
    expect(items.find(item => item.textContent?.includes("未知尺寸"))).not.toHaveTextContent("×");
    expect(screen.getAllByText(/作者甲/).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: "原素材" }).some(link => link.getAttribute("href")?.includes("pexels.com/video/c-2"))).toBe(true);
    expect(screen.getAllByRole("link", { name: "许可" }).some(link => link.getAttribute("href")?.includes("pexels.com/license"))).toBe(true);
    // 空批次保留并如实说明
    await userEvent.click(within(row).getByRole("button", { name: /雨后街道/ }));
    await screen.findByText("这次搜索没有结果，批次仍保留在这里。");
    expect(harness.calls.filter(call => call.url.endsWith("/material-batches/batch-1")).length).toBeGreaterThanOrEqual(1);
  });

  // —— R7：阅读位置、素材详情与意见草稿（审计 B01/B02/B03 + A10 剩余）——

  it("U01/B01 不先点击作品：B 的后台更新把排序换到第一，仍在看最初的 A，输入与意见不丢", async () => {
    const draft = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" };
    const a = workFixture({ id: "work-a", title: "事项A", updatedAt: "2026-01-03T00:00:00.000Z", content: { draft } });
    const b = workFixture({ id: "work-b", title: "事项B", updatedAt: "2026-01-01T00:00:00.000Z" });
    const harness = installStageRoutes({ works: [a, b], artifacts: [artifactFixture("art-script", "城市内容", draft.revisionId, 2)] });
    renderAt("/agent/conv-w");
    await waitFor(() => expect(screen.getByRole("region", { name: "创作：事项A" })).toBeInTheDocument());
    await findCanvasText("art-script 正文 art-script-rev-2");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "A 的意见");
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "聊天草稿还在");
    harness.snapshot.works[1] = workFixture({ id: "work-b", title: "事项B", revision: 2, updatedAt: "2026-01-04T00:00:00.000Z" });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "b-updated", kind: "work.changed", entityId: "work-b", entityVersion: 2 });
    // 页签顺序确实换成了 B 在前，但正在看的仍是 A。
    await waitFor(() => {
      const tabs = within(screen.getByRole("combobox", { name: "切换作品" })).getAllByRole("option");
      expect(tabs[0]?.textContent ?? "").toContain("事项B");
    });
    expect(screen.getByRole("region", { name: "创作：事项A" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("A 的意见");
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("聊天草稿还在");
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("U02 正在看 A 内容 v2；新稿 v3 到达、切 B 再回 A：仍看原修订，明确点击最新才跟随", async () => {
    const draft = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" };
    const a = workFixture({ id: "work-a", title: "事项A", updatedAt: "2026-01-03T00:00:00.000Z", content: { draft } });
    const b = workFixture({ id: "work-b", title: "事项B", updatedAt: "2026-01-01T00:00:00.000Z" });
    const harness = installStageRoutes({ works: [a, b], artifacts: [artifactFixture("art-script", "城市内容", draft.revisionId, 2)] });
    renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 art-script-rev-2");
    harness.snapshot.works[0] = workFixture({ id: "work-a", title: "事项A", revision: 2,
      content: { draft: { ...draft, revisionId: "art-script-rev-3", digest: "sha256:art-script-rev-3" } } });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "a-new-draft", kind: "work.changed", entityId: "work-a", entityVersion: 2 });
    await screen.findByText("待认可");
    expect(await screen.findByText("正在看旧版本，不能在这里确认；请回到最新稿。")).toBeInTheDocument();
    expect(canvas().getByText("art-script 正文 art-script-rev-2")).toBeInTheDocument();
    await switchWork("事项B");
    await switchWork("事项A");
    expect(canvas().getByText("art-script 正文 art-script-rev-2")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
    await findCanvasText("art-script 正文 art-script-rev-3");
  });

  it("U02b 跨产物新稿（新制作输出是新产物）：仍读旧产物修订，不出现读取失败；明确点击才跟新产物", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video-1", revisionId: "video-rev-1", digest: "sha256:v1" };
    const work = workFixture({ id: "work-1", title: "夜景短片", stage: "video", video: { draft: v1 } });
    const known: Record<string, string> = { "art-video-1/video-rev-1": "art-video-1 正文 video-rev-1", "art-video-2/video-rev-2": "art-video-2 正文 video-rev-2" };
    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-video-1", "夜景成片 v1", "video-rev-1", 1, "video"), artifactFixture("art-video-2", "夜景成片 v2", "video-rev-2", 1, "video")],
      // 真实服务端只认“产物＋修订”对：错误配对应 404，不用万能回放掩盖。
      onRequest: (url, call) => {
        const match = /\/api\/agent\/v1\/artifacts\/([^/]+)\/revisions\/([^/]+)$/.exec(url);
        if (call.method === "GET" && match) {
          const text = known[`${match[1]}/${match[2]}`];
          return text ? { status: 200, body: revisionFixture(match[1]!, match[2]!, Number(/(\d+)$/.exec(match[2]!)![1]), text) }
            : { status: 404, body: { code: "NOT_FOUND", message: "没有这份修订。" } };
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("art-video-1 正文 video-rev-1");
    // 新一版制作输出是另一个产物：正在看的 v1 不被抢走，也不把旧修订号配到新产物上。
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "夜景短片", stage: "video", revision: 2,
      video: { draft: { kind: "artifact_revision", artifactId: "art-video-2", revisionId: "video-rev-2", digest: "sha256:v2" } } });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "v-new-output", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await screen.findByText("正在看旧版本，不能在这里确认；请回到最新稿。");
    expect(canvas().getByText("art-video-1 正文 video-rev-1")).toBeInTheDocument();
    expect(screen.queryByText(/草稿读取失败|视频读取失败/)).not.toBeInTheDocument();
    expect(harness.calls.some(call => call.url.endsWith("/artifacts/art-video-2/revisions/video-rev-1"))).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
    await findCanvasText("art-video-2 正文 video-rev-2");
  });

  it("U05/B03 A/B 各自的稿旁意见跨刷新保留；未发送不产生服务端反馈记录", async () => {
    const draftA = { kind: "artifact_revision" as const, artifactId: "art-a", revisionId: "art-a-rev-2", digest: "sha256:a2" };
    const draftB = { kind: "artifact_revision" as const, artifactId: "art-b", revisionId: "art-b-rev-1", digest: "sha256:b1" };
    const a = workFixture({ id: "work-a", title: "事项A", updatedAt: "2026-01-03T00:00:00.000Z", content: { draft: draftA } });
    const b = workFixture({ id: "work-b", title: "事项B", updatedAt: "2026-01-02T00:00:00.000Z", content: { draft: draftB } });
    const harness = installStageRoutes({ works: [a, b],
      artifacts: [artifactFixture("art-a", "A 内容", "art-a-rev-2", 2), artifactFixture("art-b", "B 内容", "art-b-rev-1", 1)] });
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "A 的意见：结尾留两秒");
    await switchWork("事项B");
    await findCanvasText("art-b 正文 art-b-rev-1");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "B 的意见：换配乐");
    // 刷新（卸载重挂载，localStorage 保留）：恢复到最后在看的 B，再回 A；各自文字与准确目标仍在。
    cleanup(); renderAt("/agent/conv-w");
    await findCanvasText("art-b 正文 art-b-rev-1");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("B 的意见：换配乐");
    await switchWork("事项A");
    await findCanvasText("art-a 正文 art-a-rev-2");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("A 的意见：结尾留两秒");
    expect(harness.calls.filter(call => call.url.endsWith("/feedback"))).toHaveLength(0);
  });

  it("U08/B03 成功只清对应意见；失败保留文本与原命令，重试沿用同一 commandId", async () => {
    const draftA = { kind: "artifact_revision" as const, artifactId: "art-a", revisionId: "art-a-rev-2", digest: "sha256:a2" };
    const draftB = { kind: "artifact_revision" as const, artifactId: "art-b", revisionId: "art-b-rev-1", digest: "sha256:b1" };
    const a = workFixture({ id: "work-a", title: "事项A", updatedAt: "2026-01-03T00:00:00.000Z", content: { draft: draftA } });
    const b = workFixture({ id: "work-b", title: "事项B", updatedAt: "2026-01-02T00:00:00.000Z", content: { draft: draftB } });
    let failFirst = true;
    const harness = installStageRoutes({ works: [a, b],
      artifacts: [artifactFixture("art-a", "A 内容", "art-a-rev-2", 2), artifactFixture("art-b", "B 内容", "art-b-rev-1", 1)],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/feedback")) {
          if (failFirst) { failFirst = false; return { status: 500, body: { code: "INTERNAL", message: "保存失败" } }; }
          return { status: 201, body: { disposition: "noted" } };
        }
        return null;
      } });
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "A 的意见");
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    await screen.findByRole("alert");
    // A 失败保留；期间 B 的意见成功：只清 B。
    await switchWork("事项B");
    await findCanvasText("art-b 正文 art-b-rev-1");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "B 的意见");
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue(""));
    // 回到 A：意见框仍开着，失败后的文字原样保留；重试沿用原命令。
    await switchWork("事项A");
    await findCanvasText("art-a 正文 art-a-rev-2");
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("A 的意见");
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue(""));
    const posts = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/feedback"));
    expect(posts).toHaveLength(3);
    expect((posts[0]!.body as { commandId: string }).commandId).toBe((posts[2]!.body as { commandId: string }).commandId);
  });

  it("U06/B03 事项卡不离开双区，明确选择旧稿后刷新保留原修订", async () => {
    const draft = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" };
    const work = workFixture({ id: "work-1", title: "城市短片", content: { draft } });
    installStageRoutes({ works: [work], artifacts: [artifactFixture("art-script", "城市内容", draft.revisionId, 2)] });
    renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 art-script-rev-2");
    await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
    await findCanvasText("art-script 正文 art-script-rev-1");
    await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
    await findCanvasText("art-script 正文 art-script-rev-2");
    expect(screen.queryByRole("button", { name: "回到创作" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
    await findCanvasText("art-script 正文 art-script-rev-1");
    expect(screen.getByRole("region", { name: "创作：城市短片" })).toBeInTheDocument();
    // 刷新：回到最后真实视图（组审阅工作台 + 原修订），不重新弹出独立产物。
    cleanup(); renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 art-script-rev-1");
    expect(screen.queryByRole("heading", { name: "城市内容" })).toBeNull();
    expect(screen.getByText("正在看旧版本，不能在这里确认；请回到最新稿。")).toBeInTheDocument();
  });

  it("U04/B02 索引外历史批次点开仍按 ID 读取渲染；失败重试只读同批次", async () => {
    const work = workFixture({ id: "work-1", title: "城市短片", stage: "plan",
      content: { draft: { kind: "artifact_revision", artifactId: "art-script", revisionId: "art-script-rev-2", digest: "sha256:art-script-rev-2" } } });
    const searchMessage = messageFixture({ id: "msg-old-search", role: "assistant", text: "这是当时的素材。",
      references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: ["batch-old"] } });
    let fail = true;
    const harness = installStageRoutes({ works: [work], messages: [searchMessage],
      materialBatches: [batchIndexFixture("batch-new", "新搜索", "video", 1)],
      batchDetails: { "batch-old": batchFixture("batch-old", "当时的搜索", [candidateFixture("c-old", "旧素材甲", "video")]) },
      onRequest: url => url.endsWith("/material-batches/batch-old") && fail
        ? { status: 503, body: { code: "UNAVAILABLE", message: "暂不可读" } } : null });
    renderAt("/agent/conv-w");
    await screen.findByText("这是当时的素材。");
    const row = document.querySelector('[data-message-id="msg-old-search"]')! as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: /素材/ }));
    await screen.findByText("读取失败");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("旧素材甲");
    const batchReads = harness.calls.filter(call => call.url.includes("/material-batches/"));
    expect(batchReads.map(call => call.url)).toEqual(["/api/agent/v1/material-batches/batch-old", "/api/agent/v1/material-batches/batch-old"]);
  });
});

describe("E1 片段阅读身份（AUD-01）", () => {
  it("DD-12 历史采用稿按实际播放版本补读制作，可重试且 A/B 不串片段", async () => {
    const artifactId = "adopted-video";
    const draft = { kind: "artifact_revision" as const, artifactId, revisionId: "adopted-v3", digest: "sha256:adopted-v3" };
    const work = workFixture({ id: "work-1", title: "采用后审片", stage: "video", video: { draft } });
    const group = work.reviewGroups[0]!;
    const item = group.items[0]!;
    const oldRun = runFixture("original-run-2", "第二版的真实制作", "producer-2", "produced-2",
      [segmentFixture("same-segment", "第二版实际片段", "segment-2")]);
    const currentRun = runFixture("original-run-3", "第三版的真实制作", "producer-3", "produced-3",
      [segmentFixture("same-segment", "第三版实际片段", "segment-3")]);
    const adopted = (revisionNumber: number, run: Run, baseRevisionId: string): ArtifactRevision => ({
      ...videoRevisionFixture(artifactId, `adopted-v${revisionNumber}`, run.id, `whole-${revisionNumber}`),
      revisionNumber, baseRevisionId, runId: null,
      creationBinding: {
        workId: work.id, groupId: group.id, itemId: item.id, purpose: "draft",
        inputSources: [], reviewInputs: [], runId: run.id, adoptedFrom: run.outputRevisions[0]!,
      },
    });
    let readFailed = true;
    const harness = installStageRoutes({ works: [work], onRequest: url => {
      if (url.endsWith("/revisions/adopted-v3")) return { status: 200, body: adopted(3, currentRun, "adopted-v2") };
      if (url.endsWith("/revisions/adopted-v2")) return { status: 200, body: adopted(2, oldRun, "adopted-v1") };
      if (url.endsWith("/runs/original-run-2")) return { status: 200, body: oldRun };
      if (url.endsWith("/runs/original-run-3")) return readFailed
        ? { status: 503, body: { code: "UNAVAILABLE", message: "暂不可读" } } : { status: 200, body: currentRun };
      return null;
    } });
    const runReads = () => harness.calls.filter(call => call.method === "GET" && call.url.includes("/runs/")).map(call => call.url.split("/").at(-1));
    renderAt("/agent/conv-w");
    await screen.findByText(/这份制作的片段读取失败/);
    expect(runReads()).toEqual(["original-run-3"]);
    readFailed = false;
    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("第三版实际片段");
    const activeVideo = () => document.querySelector(".agent-stage-body:not([hidden]) video");
    const currentPlayer = activeVideo();
    await userEvent.click(screen.getByRole("button", { name: "比较版本" }));
    await userEvent.click(await screen.findByRole("button", { name: "上一版 v2（0:03）" }));
    const previousPlayer = activeVideo();
    expect(previousPlayer?.getAttribute("src")).toContain("whole-2");
    await screen.findByText("第二版实际片段");
    expect(screen.queryByText("第三版实际片段")).toBeNull();
    expect(runReads()).toEqual(["original-run-3", "original-run-3", "original-run-2"]);
    await userEvent.click(screen.getByRole("button", { name: "当前版 v3（0:03）" }));
    await screen.findByText("第三版实际片段");
    expect(activeVideo()?.getAttribute("src")).toContain("whole-3");
    expect(activeVideo()).toBe(currentPlayer);
    expect(runReads()).toEqual(["original-run-3", "original-run-3", "original-run-2"]);
    await userEvent.click(screen.getByRole("button", { name: "上一版 v2（0:03）" }));
    expect(activeVideo()).toBe(previousPlayer);
    await userEvent.click(screen.getByRole("button", { name: "查看制作记录" }));
    await screen.findByRole("heading", { name: "制作记录" });
    const selectedRun = within(document.querySelector<HTMLElement>(".agent-paper .agent-run")!);
    expect(selectedRun.getByText("第二版的真实制作")).toBeInTheDocument();
    expect(selectedRun.queryByText("第三版的真实制作")).toBeNull();
  });

  it("UIUX-04 对照试听显示两版时长，片长差异给出同时间码提示", async () => {
    const video = { kind: "artifact_revision" as const, artifactId: "cut-video", revisionId: "cut-v3", digest: "v3" };
    const media = (revisionId: string, version: number, durationMs: number, blob: string) => ({
      ...videoRevisionFixture(video.artifactId, revisionId, "same-run", blob), revisionNumber: version,
      baseRevisionId: version > 1 ? `cut-v${version - 1}` : null,
      content: { format: "media" as const, blobId: blob, mimeType: "video/mp4", durationMs },
    });
    installStageRoutes({ works: [workFixture({ id: "cut-work", title: "时长对比", stage: "video", video: { draft: video } })],
      onRequest: url => url.endsWith("/revisions/cut-v3") ? { status: 200, body: media("cut-v3", 3, 8000, "blob-3") }
        : url.endsWith("/revisions/cut-v2") ? { status: 200, body: media("cut-v2", 2, 6000, "blob-2") } : null });
    renderAt("/agent/conv-w");
    await screen.findByLabelText<HTMLVideoElement>("视频预览");
    await userEvent.click(screen.getByRole("button", { name: "比较版本" }));
    expect(await screen.findByRole("button", { name: "上一版 v2（0:06）" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "当前版 v3（0:08）" })).toBeInTheDocument();
    expect(screen.getByText("两版片长有调整，同一时间码未必对应同一画面。")).toBeVisible();
    expect(screen.queryByText(/不同制作生成/)).toBeNull();
  });

  it("UIUX-04 仅制作来源不同时提示同时间码可能对应不同画面，不报片长差", async () => {
    const video = { kind: "artifact_revision" as const, artifactId: "runs-video", revisionId: "runs-v3", digest: "v3" };
    const media = (revisionId: string, version: number, run: string) => ({
      ...videoRevisionFixture(video.artifactId, revisionId, run, `runs-blob-${version}`), revisionNumber: version,
      baseRevisionId: version > 1 ? `runs-v${version - 1}` : null,
    });
    installStageRoutes({ works: [workFixture({ id: "runs-work", title: "制作对比", stage: "video", video: { draft: video } })],
      onRequest: url => url.endsWith("/revisions/runs-v3") ? { status: 200, body: media("runs-v3", 3, "run-three") }
        : url.endsWith("/revisions/runs-v2") ? { status: 200, body: media("runs-v2", 2, "run-two") } : null });
    renderAt("/agent/conv-w");
    await screen.findByLabelText<HTMLVideoElement>("视频预览");
    await userEvent.click(screen.getByRole("button", { name: "比较版本" }));
    expect(await screen.findByRole("button", { name: "上一版 v2（0:03）" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "当前版 v3（0:03）" })).toBeInTheDocument();
    expect(screen.getByText("两版由不同制作生成，同一时间码可能对应不同画面。")).toBeVisible();
    expect(screen.queryByText(/片长有调整/)).toBeNull();
  });

  it("UIUX-04 对照试听上一版时意见仍可编辑并绑定当前版，时间码前缀标注对照版本", async () => {
    const video = { kind: "artifact_revision" as const, artifactId: "cmp-video", revisionId: "cmp-v3", digest: "v3" };
    const media = (revisionId: string, version: number) => ({
      ...videoRevisionFixture(video.artifactId, revisionId, `run-${version}`, `cmp-blob-${version}`), revisionNumber: version,
      baseRevisionId: version > 1 ? `cmp-v${version - 1}` : null,
    });
    const harness = installStageRoutes({ works: [workFixture({ id: "cmp-work", title: "对照试听", stage: "video", video: { draft: video } })],
      onRequest: (url, call) => call.method === "POST" && url.endsWith("/feedback") ? { status: 201, body: { messageId: "feedback-cmp", disposition: "recorded", replayed: false } }
        : url.endsWith("/revisions/cmp-v3") ? { status: 200, body: media("cmp-v3", 3) }
        : url.endsWith("/revisions/cmp-v2") ? { status: 200, body: media("cmp-v2", 2) } : null });
    renderAt("/agent/conv-w");
    await screen.findByLabelText<HTMLVideoElement>("视频预览");
    await userEvent.click(screen.getByRole("button", { name: "比较版本" }));
    await userEvent.click(await screen.findByRole("button", { name: "上一版 v2（0:03）" }));
    expect(screen.getByText("上一版 · 对照试听")).toBeVisible();
    // 上一版播放器是活跃画面：意见取它的时间码，但草稿键与提交目标仍是当前版。
    const previousPlayer = document.querySelector<HTMLVideoElement>('[data-cut="previous"] video')!;
    act(() => { previousPlayer.currentTime = 47; });
    await userEvent.click(screen.getByRole("button", { name: "对此时刻提意见" }));
    const textarea = screen.getByRole("textbox", { name: "意见" });
    expect(textarea).not.toHaveAttribute("readonly");
    expect(textarea).toHaveValue("[00:47 对照 v2] ");
    expect(screen.getByText("正在对照 v2 试听，意见将绑定到当前版 v3")).toBeInTheDocument();
    await userEvent.type(textarea, "这版转场更顺");
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    await screen.findByText("意见已记录。");
    expect(harness.calls.find(call => call.url.endsWith("/feedback"))?.body).toMatchObject({
      text: "[00:47 对照 v2] 这版转场更顺",
      target: { artifactId: "cmp-video", revisionId: "cmp-v3", workId: "cmp-work" },
    });
  });

  it("DD-12 无制作来源的历史视频保留预览，既不显示其他运行也不补读", async () => {
    const draft = { kind: "artifact_revision" as const, artifactId: "legacy", revisionId: "legacy-v1", digest: "sha256:legacy-v1" };
    const work = workFixture({ id: "work-1", title: "早期成片", stage: "video", video: { draft } });
    const revision = { ...videoRevisionFixture(draft.artifactId, draft.revisionId, "unused", "legacy-blob"), runId: null };
    const harness = installStageRoutes({ works: [work], onRequest: url => url.endsWith("/revisions/legacy-v1")
      ? { status: 200, body: revision } : null });
    harness.snapshot.runs.items = [runFixture("unrelated", "另一份制作", "other", "other-v1", [])];
    renderAt("/agent/conv-w");
    await waitFor(() => expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("legacy-blob"));
    expect(screen.queryByRole("button", { name: "查看制作记录" })).toBeNull();
    expect(harness.calls.filter(call => call.method === "GET" && call.url.includes("/runs/"))).toEqual([]);
  });

  it("阅读旧成片时新版到达：整片、片段条、制作记录仍为所看修订的那次制作；查看最新稿后一起切换", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video-1", revisionId: "video-rev-1", digest: "sha256:v1" };
    const v2 = { kind: "artifact_revision" as const, artifactId: "art-video-2", revisionId: "video-rev-2", digest: "sha256:v2" };
    const work = workFixture({ id: "work-1", title: "片段阅读", stage: "video", video: { draft: v1 } });
    const run1 = runFixture("run-1", "第一次制作", "art-video-1", "video-rev-1", [segmentFixture("seg-1", "旧版片段", "clip-1")]);
    const run2 = runFixture("run-2", "第二次制作", "art-video-2", "video-rev-2", [segmentFixture("seg-1", "新版片段", "clip-2")]);
    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-video-1", "夜景成片 v1", "video-rev-1", 1, "video"), artifactFixture("art-video-2", "夜景成片 v2", "video-rev-2", 1, "video")],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/runs/run-1")) return { status: 200, body: run1 };
        if (call.method === "GET" && url.endsWith("/runs/run-2")) return { status: 200, body: run2 };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-1/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("art-video-1", "video-rev-1", "run-1", "whole-1") };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-2/revisions/video-rev-2")) return { status: 200, body: videoRevisionFixture("art-video-2", "video-rev-2", "run-2", "whole-2") };
        return null;
      },
    });
    harness.snapshot.runs.items = [run1];
    renderAt("/agent/conv-w");
    // 回归等的是正确的那次制作的片段，不是“新版片段出现”。
    await screen.findByRole("button", { name: /旧版片段/ });
    expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("whole-1");
    expect(document.querySelector(".agent-segment-card video")?.getAttribute("src")).toContain("clip-1");
    // 第二版成片到达：整片与片段的阅读身份仍是 v1 修订绑定的 run-1。
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "片段阅读", stage: "video", revision: 2, video: { draft: v2 } });
    harness.snapshot.runs.items = [run1, run2];
    const source = await waitFor(() => {
      const current = FakeEventSource.instances.find(item => !item.closed);
      expect(current).toBeDefined();
      return current!;
    });
    source.emit("business", { eventId: "v2-done", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await screen.findByText("正在看旧版本，不能在这里确认；请回到最新稿。");
    expect(screen.queryByRole("button", { name: /新版片段/ })).not.toBeInTheDocument();
    expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("whole-1");
    expect(document.querySelector(".agent-segment-card video")?.getAttribute("src")).toContain("clip-1");
    // 制作记录打开的是所看 v1 对应的那次制作，不是最新 run。
    await userEvent.click(screen.getByRole("button", { name: "查看制作记录" }));
    await screen.findByRole("heading", { name: "制作记录" });
    expect(screen.getByText("第一次制作")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "回到作品" }));
    await screen.findByRole("button", { name: /旧版片段/ });
    // 明确查看最新稿后，整片与片段一起切到 v2。
    await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
    await screen.findByRole("button", { name: /新版片段/ });
    expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("whole-2");
    expect(document.querySelector(".agent-segment-card video")?.getAttribute("src")).toContain("clip-2");
    expect(screen.queryByRole("button", { name: /旧版片段/ })).not.toBeInTheDocument();
  });

  it("所看 run 不在已加载列表：按 ID 补读合入且不跳页；失败一次停住，重试后仍回同一次制作", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video-1", revisionId: "video-rev-1", digest: "sha256:v1" };
    // 快照只带回最新 run-2；正在看的 v1 修订属于更早的 run-1，不在任何消息引用里。
    const work = workFixture({ id: "work-1", title: "片段补读", stage: "video", video: { draft: v1 } });
    const run1 = runFixture("run-1", "第一次制作", "art-video-1", "video-rev-1", [segmentFixture("seg-1", "旧版片段", "clip-1")]);
    const run2 = runFixture("run-2", "第二次制作", "art-video-2", "video-rev-2", [segmentFixture("seg-1", "最新片段", "clip-2")]);
    let runReadFails = true;
    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-video-1", "夜景成片 v1", "video-rev-1", 1, "video"), artifactFixture("art-video-2", "夜景成片 v2", "video-rev-2", 1, "video")],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/runs/run-1")) {
          return runReadFails ? { status: 503, body: { code: "UNAVAILABLE", message: "暂不可读" } } : { status: 200, body: run1 };
        }
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-1/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("art-video-1", "video-rev-1", "run-1", "whole-1") };
        return null;
      },
    });
    harness.snapshot.runs.items = [run2];
    renderAt("/agent/conv-w");
    await screen.findByText("这份制作的片段读取失败，视频本身不受影响。");
    // 失败后不自动循环重试，也不拿别次运行的片段顶替，页面仍在作品工作台。
    expect(screen.queryByRole("button", { name: /最新片段|旧版片段/ })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "创作：片段补读" })).toBeInTheDocument();
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "nudge", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await waitFor(() => expect(harness.calls.filter(call => call.url.endsWith("/works/work-1"))).toHaveLength(1));
    expect(harness.calls.filter(call => call.url.endsWith("/runs/run-1"))).toHaveLength(1);
    runReadFails = false;
    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("button", { name: /旧版片段/ });
    expect(document.querySelector(".agent-stage-body video")?.getAttribute("src")).toContain("whole-1");
    expect(screen.queryByRole("button", { name: /最新片段/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "制作记录" })).not.toBeInTheDocument();
  });

  it("旧画面上的片段意见仍可记录：主目标是该事项当前稿，片段指旧 run；整稿意见维持只读", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video-1", revisionId: "video-rev-1", digest: "sha256:v1" };
    const v2 = { kind: "artifact_revision" as const, artifactId: "art-video-2", revisionId: "video-rev-2", digest: "sha256:v2" };
    const plan = { kind: "artifact_revision" as const, artifactId: "art-plan", revisionId: "plan-rev-2", digest: "sha256:p2" };
    const work = workFixture({ id: "work-1", title: "片段意见", stage: "video", plan: { draft: plan }, video: { draft: v1 } });
    const run1 = runFixture("run-1", "第一次制作", "art-video-1", "video-rev-1", [segmentFixture("seg-1", "旧版片段", "clip-1")]);
    const run2 = runFixture("run-2", "第二次制作", "art-video-2", "video-rev-2", [segmentFixture("seg-1", "新版片段", "clip-2")]);
    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-video-1", "夜景成片 v1", "video-rev-1", 1, "video"), artifactFixture("art-video-2", "夜景成片 v2", "video-rev-2", 1, "video"), artifactFixture("art-plan", "画面方案", "plan-rev-2", 2, "script")],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/runs/run-1")) return { status: 200, body: run1 };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-1/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("art-video-1", "video-rev-1", "run-1", "whole-1") };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-2/revisions/video-rev-2")) return { status: 200, body: videoRevisionFixture("art-video-2", "video-rev-2", "run-2", "whole-2") };
        if (call.method === "GET" && url.endsWith("/artifacts/art-plan/revisions/plan-rev-2")) return { status: 200, body: planRevisionFixture("art-plan", "plan-rev-2", ["seg-1"]) };
        if (call.method === "POST" && url.endsWith("/feedback")) return { status: 201, body: { disposition: "noted" } };
        return null;
      },
    });
    harness.snapshot.runs.items = [run1];
    renderAt("/agent/conv-w");
    await screen.findByRole("button", { name: /旧版片段/ });
    const stream = await waitFor(() => {
      const current = FakeEventSource.instances.find(source => !source.closed);
      expect(current).toBeDefined();
      return current!;
    });
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "片段意见", stage: "video", revision: 2, plan: { draft: plan }, video: { draft: v2 } });
    harness.snapshot.runs.items = [run1, run2];
    stream.emit("business", { eventId: "v2-done", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await screen.findByText("正在看旧版本，不能在这里确认；请回到最新稿。");
    // 在旧画面上点片段提意见：意见框可用，不因 viewingOld 整体只读。
    await userEvent.click(screen.getByRole("button", { name: /旧版片段/ }));
    const box = screen.getByRole("textbox", { name: "意见" });
    expect(box).not.toHaveAttribute("readonly");
    await userEvent.type(box, "第二段节奏太慢");
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    const posted = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/feedback"))!.body as { target: unknown };
    // 主目标是该事项当前稿（新制作输出），不是正在看的旧视频修订；片段指正在看的那次运行。
    expect(posted.target).toEqual({ workId: "work-1", artifactId: "art-video-2", revisionId: "video-rev-2", segment: { runId: "run-1", segmentId: "seg-1" } });
    // 取消针对后：整稿意见在旧稿上维持只读，不给旧稿确认入口。
    await userEvent.click(screen.getByRole("button", { name: "取消针对该片段" }));
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "记录意见" })).toBeDisabled();
    expect(screen.getByText("旧稿意见仅供查看，可以复制后继续讨论。")).toBeInTheDocument();
  });

  it("视频事项草稿前进时，未发送的片段意见文字带到新稿；提交主目标为新稿、片段为原 run", async () => {
    // 同一视频产物的修订前进（重做交付新修订）：carryForward 仅覆盖同作品同片段；
    // 跨产物新稿的迁移由下方 D1 用例单独覆盖。
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video-1", revisionId: "video-rev-1", digest: "sha256:v1" };
    const v2 = { kind: "artifact_revision" as const, artifactId: "art-video-1", revisionId: "video-rev-2", digest: "sha256:v2" };
    const work = workFixture({ id: "work-1", title: "意见跟随", stage: "video", video: { draft: v1 } });
    const run1 = runFixture("run-1", "第一次制作", "art-video-1", "video-rev-1", [segmentFixture("seg-1", "旧版片段", "clip-1")]);
    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-video-1", "夜景成片", "video-rev-2", 2, "video")],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-1/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("art-video-1", "video-rev-1", "run-1", "whole-1") };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-1/revisions/video-rev-2")) return { status: 200, body: videoRevisionFixture("art-video-1", "video-rev-2", "run-1", "whole-2") };
        if (call.method === "POST" && url.endsWith("/feedback")) return { status: 201, body: { disposition: "next_version" } };
        return null;
      },
    });
    harness.snapshot.runs.items = [run1];
    renderAt("/agent/conv-w");
    await screen.findByRole("button", { name: /旧版片段/ });
    await userEvent.click(screen.getByRole("button", { name: /旧版片段/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "换一个更亮的结尾镜头");
    // 视频事项草稿前进（重做交付同产物新修订）：未发送文字保留到新稿键，不留在旧键里丢失。
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "意见跟随", stage: "video", revision: 2, video: { draft: v2 } });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "video-new", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    // 先等只存在于更新后的锚点：SSE 监听是异步的，直接等输入框值会被更新前的旧 DOM 空洞满足。
    await screen.findByText("旧版画面不能认可；片段意见会记录到当前稿。");
    expect(screen.getByText(/正在查看 v.*的片段，意见记录到/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("换一个更亮的结尾镜头"));
    expect(screen.getByRole("button", { name: "记录意见" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    const posted = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/feedback"))!.body as { target: unknown };
    expect(posted.target).toEqual({ workId: "work-1", artifactId: "art-video-1", revisionId: "video-rev-2", segment: { runId: "run-1", segmentId: "seg-1" } });
  });

  it("D1 跨产物新稿：未发送的片段意见文字带到新产物的当前稿；提交主目标为新产物、片段为原 run", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video-1", revisionId: "video-rev-1", digest: "sha256:v1" };
    const v2 = { kind: "artifact_revision" as const, artifactId: "art-video-2", revisionId: "video-rev-2", digest: "sha256:v2" };
    const work = workFixture({ id: "work-1", title: "跨产物意见", stage: "video", video: { draft: v1 } });
    const run1 = runFixture("run-1", "第一次制作", "art-video-1", "video-rev-1", [segmentFixture("seg-1", "旧版片段", "clip-1")]);
    const run2 = runFixture("run-2", "第二次制作", "art-video-2", "video-rev-2", [segmentFixture("seg-1", "新版片段", "clip-2")]);
    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-video-1", "夜景成片 v1", "video-rev-1", 1, "video"), artifactFixture("art-video-2", "夜景成片 v2", "video-rev-2", 1, "video")],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/runs/run-1")) return { status: 200, body: run1 };
        if (call.method === "GET" && url.endsWith("/runs/run-2")) return { status: 200, body: run2 };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-1/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("art-video-1", "video-rev-1", "run-1", "whole-1") };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video-2/revisions/video-rev-2")) return { status: 200, body: videoRevisionFixture("art-video-2", "video-rev-2", "run-2", "whole-2") };
        if (call.method === "POST" && url.endsWith("/feedback")) return { status: 201, body: { disposition: "next_version" } };
        return null;
      },
    });
    harness.snapshot.runs.items = [run1];
    renderAt("/agent/conv-w");
    await screen.findByRole("button", { name: /旧版片段/ });
    await userEvent.click(screen.getByRole("button", { name: /旧版片段/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "结尾换一个更亮的镜头");
    // 新制作输出是另一条产物（art-video-2）：同作品同片段的未发送意见仍带到新稿键。
    harness.snapshot.works[0] = workFixture({ id: "work-1", title: "跨产物意见", stage: "video", revision: 2, video: { draft: v2 } });
    harness.snapshot.runs.items = [run1, run2];
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "video-new-artifact", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await screen.findByText("旧版画面不能认可；片段意见会记录到当前稿。");
    expect(screen.getByText(/正在查看 v.*的片段，意见记录到/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("结尾换一个更亮的镜头"));
    expect(screen.getByRole("button", { name: "记录意见" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    const posted = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/feedback"))!.body as { target: unknown };
    expect(posted.target).toEqual({ workId: "work-1", artifactId: "art-video-2", revisionId: "video-rev-2", segment: { runId: "run-1", segmentId: "seg-1" } });
  });

  it("D1 片段针对按作品/组/事项隔离：切到另一作品不开片段框；回来仍可提交原片段意见", async () => {
    const videoDraft = { kind: "artifact_revision" as const, artifactId: "art-va", revisionId: "va-rev-1", digest: "sha256:va1" };
    const contentDraft = { kind: "artifact_revision" as const, artifactId: "art-cb", revisionId: "cb-rev-1", digest: "sha256:cb1" };
    const a = workFixture({ id: "work-a", title: "视频创作", updatedAt: "2026-01-03T00:00:00.000Z", video: { draft: videoDraft } });
    const b = workFixture({ id: "work-b", title: "图文创作", updatedAt: "2026-01-02T00:00:00.000Z", content: { draft: contentDraft } });
    const runA = runFixture("run-a", "视频制作", "art-va", "va-rev-1", [segmentFixture("seg-1", "开场片段", "clip-a")]);
    const harness = installStageRoutes({
      works: [a, b],
      artifacts: [artifactFixture("art-va", "视频成片", "va-rev-1", 1, "video", "work-a"), artifactFixture("art-cb", "图文稿", "cb-rev-1", 1, "script", "work-b")],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/runs/run-a")) return { status: 200, body: runA };
        if (call.method === "GET" && url.endsWith("/artifacts/art-va/revisions/va-rev-1")) return { status: 200, body: videoRevisionFixture("art-va", "va-rev-1", "run-a", "whole-a") };
        if (call.method === "POST" && url.endsWith("/feedback")) return { status: 201, body: { disposition: "noted" } };
        return null;
      },
    });
    harness.snapshot.runs.items = [runA];
    renderAt("/agent/conv-w");
    await screen.findByRole("button", { name: /开场片段/ });
    // A：针对片段提意见并留有未发送文字。
    await userEvent.click(screen.getByRole("button", { name: /开场片段/ }));
    expect(screen.getByText(/针对：片段 1/)).toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "开场太暗");
    // 切到 B：B 的意见框不带 A 的片段针对。
    await switchWork("图文创作");
    await findCanvasText("art-cb 正文 cb-rev-1");
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    expect(screen.queryByText(/针对：片段/)).toBeNull();
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "B 的整稿意见");
    // 回到 A：片段针对仍在，文字保留，可直接提交原片段意见。
    await switchWork("视频创作");
    await screen.findByRole("button", { name: /开场片段/ });
    expect(screen.getByText(/针对：片段 1/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("开场太暗");
    await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
    const posted = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/feedback")).at(-1)!.body as { target: unknown };
    expect(posted.target).toEqual({ workId: "work-a", artifactId: "art-va", revisionId: "va-rev-1", segment: { runId: "run-a", segmentId: "seg-1" } });
  });

  it("D2 组在途只禁本组：A 认可在途时 A 的动作禁用、B 照常；完成后恢复", async () => {
    const draftA = { kind: "artifact_revision" as const, artifactId: "art-a", revisionId: "art-a-rev-2", digest: "sha256:a2" };
    const draftB = { kind: "artifact_revision" as const, artifactId: "art-b", revisionId: "art-b-rev-1", digest: "sha256:b1" };
    const a = workFixture({ id: "work-a", title: "事项A", updatedAt: "2026-01-03T00:00:00.000Z", content: { draft: draftA } });
    const b = workFixture({ id: "work-b", title: "事项B", updatedAt: "2026-01-02T00:00:00.000Z", content: { draft: draftB } });
    let release!: (value: RouteResult) => void;
    const gate = new Promise<RouteResult>(resolve => { release = resolve; });
    const harness = installStageRoutes({
      works: [a, b],
      artifacts: [artifactFixture("art-a", "A 内容", "art-a-rev-2", 2), artifactFixture("art-b", "B 内容", "art-b-rev-1", 1)],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          const body = call.body as { reviewConfirmation?: { workId: string } | null };
          if (body.reviewConfirmation?.workId === "work-a") return gate;
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    await userEvent.click(screen.getByRole("button", { name: "认可整组" }));
    // A 在途：A 的单项认可禁用。
    await waitFor(() => expect(screen.getByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ })).toBeDisabled());
    // B 不受影响：其单项认可可用并成功提交。
    await switchWork("事项B");
    await findCanvasText("art-b 正文 art-b-rev-1");
    expect(screen.getByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ }));
    await waitFor(() => {
      const bCall = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages"))
        .find(call => (call.body as { reviewConfirmation?: { workId: string } }).reviewConfirmation?.workId === "work-b");
      expect(bCall).toBeTruthy();
    });
    release({ status: 202, body: { requestId: "req-a", messageId: "msg-a", state: "completed", replayed: false, runId: null } });
    // A 完成：动作恢复。
    await switchWork("事项A");
    await waitFor(() => expect(screen.getByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ })).toBeEnabled());
  });

  it("D3 组指引在未认可时显示；认可后收起旧指引不复读，仅提供明确衔接操作且不自动推进", async () => {
    const nextIntent = "认可后我会准备画面与声音方案";
    const pending = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "rev-1", digest: "sha256:r1" };
    const approved = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "rev-1", digest: "sha256:r1" };
    const base = workFixture({ id: "work-1", title: "指引节奏" });
    const groupOf = (item: typeof pending | null, extra: Partial<ReviewItem> = {}) => [{
      id: "group-content", title: "内容草稿", revision: 1, nextIntent,
      items: [{ id: "item-content", label: "内容草稿", role: "content" as const, required: true,
        draft: item, approved: extra.approved ?? null, finalizedSource: extra.finalizedSource ?? null,
        confirmationId: extra.confirmationId ?? null, approvedAt: extra.approvedAt ?? null }],
    }];
    const harness = installStageRoutes({
      works: [{ ...base, reviewGroups: groupOf(pending) }],
      artifacts: [artifactFixture("art-script", "脚本", "rev-1", 1)],
    });
    renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 rev-1");
    expect(screen.getByText(nextIntent)).toBeInTheDocument();
    // 全部认可后不再复读过期的“认可后…”旧指引；等待用户主动点击明确衔接按钮，绝不自动派发。
    harness.snapshot.works[0] = { ...base, revision: 2, reviewGroups: groupOf(pending, { approved, approvedAt: "2026-01-02T00:00:00.000Z", confirmationId: "conf-1" }) };
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "approved", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await screen.findByRole("button", { name: "用这版脚本继续制作" });
    expect(screen.queryByText(nextIntent)).toBeNull();
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("D3 视频定稿后指引隐藏并标已定稿；新未认可稿到达后指引恢复", async () => {
    const nextIntent = "定稿后我会整理入库信息";
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-video", revisionId: "video-rev-1", digest: "sha256:v1" };
    const v2 = { kind: "artifact_revision" as const, artifactId: "art-video", revisionId: "video-rev-2", digest: "sha256:v2" };
    const base = workFixture({ id: "work-1", title: "定稿节奏" });
    const videoGroup = (draft: typeof v1 | null, approved: typeof v1 | null, finalizedSource: typeof v1 | null) => [{
      id: "group-video", title: "视频初稿", revision: 1, nextIntent,
      items: [{ id: "item-video", label: "视频初稿", role: "video" as const, required: true,
        draft, approved, finalizedSource, confirmationId: approved ? "conf-v" : null, approvedAt: approved ? "2026-01-02T00:00:00.000Z" : null }],
    }];
    const run1 = runFixture("run-1", "视频制作", "art-video", "video-rev-1", []);
    const run2 = runFixture("run-2", "视频重制", "art-video", "video-rev-2", []);
    const harness = installStageRoutes({
      works: [{ ...base, reviewGroups: videoGroup(v1, v1, v1) }],
      artifacts: [artifactFixture("art-video", "成片", "video-rev-1", 1, "video")],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/runs/run-1")) return { status: 200, body: run1 };
        if (call.method === "GET" && url.endsWith("/runs/run-2")) return { status: 200, body: run2 };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("art-video", "video-rev-1", "run-1", "whole-1") };
        if (call.method === "GET" && url.endsWith("/artifacts/art-video/revisions/video-rev-2")) return { status: 200, body: videoRevisionFixture("art-video", "video-rev-2", "run-2", "whole-2") };
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await screen.findByText("已定稿");
    expect(screen.getByText("已定稿并入库")).toBeInTheDocument();
    expect(screen.queryByText(nextIntent)).toBeNull();
    // 定稿后出现新的未认可草稿：指引恢复，状态回到新稿待确认。
    harness.snapshot.works[0] = { ...base, revision: 2, reviewGroups: videoGroup(v2, v1, v1) };
    harness.snapshot.runs.items = [run1, run2];
    // 首屏内容可先于 SSE effect 出现；等订阅建立后再模拟新稿事件。
    const source = await waitFor(() => {
      const current = FakeEventSource.instances.find(item => !item.closed);
      expect(current).toBeDefined();
      return current!;
    });
    source.emit("business", { eventId: "video-v2", kind: "work.changed", entityId: "work-1", entityVersion: 2 });
    await userEvent.click(await screen.findByRole("button", { name: "查看最新稿" }));
    await screen.findByText(nextIntent);
    expect(screen.getByText("新稿待确认")).toBeInTheDocument();
  });

  it("C2 继续按钮随消息带准确 reviewContext：点B继续发B的组；认可命令不带 reviewContext", async () => {
    const source = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "rev-1", digest: "sha256:r1" };
    const a = workFixture({ id: "work-a", title: "山路短片", updatedAt: "2026-01-03T00:00:00.000Z", content: { draft: source } });
    const b = workFixture({ id: "work-b", title: "城市动画", updatedAt: "2026-01-02T00:00:00.000Z",
      content: { draft: source, approved: source, approvedAt: "2026-01-02T00:00:00.000Z", confirmationId: "conf-b" } });
    const harness = installStageRoutes({ works: [a, b], artifacts: [artifactFixture("art-script", "脚本", "rev-1", 1)] });
    renderAt("/agent/conv-w");
    await findCanvasText("art-script 正文 rev-1");
    // 双作品同名组：点 B 的继续，消息必须指向 B 的（作品, 组），不靠服务端猜。
    await switchWork("城市动画");
    await screen.findByRole("button", { name: "用这版脚本继续制作" });
    await userEvent.click(screen.getByRole("button", { name: "用这版脚本继续制作" }));
    const continued = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).at(-1)!.body as Record<string, unknown>;
    expect(continued.reviewContext).toEqual({
      workId: "work-b", groupId: "group-content", intent: "continue", itemId: "item-content", source,
    });
    expect(continued.reviewConfirmation).toBeNull();
    // 认可命令走互斥的另一侧：带确认、不带 reviewContext。
    await switchWork("山路短片");
    await findCanvasText("art-script 正文 rev-1");
    await userEvent.click(screen.getByRole("button", { name: "认可整组" }));
    const confirmed = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).at(-1)!.body as Record<string, unknown>;
    expect((confirmed.reviewConfirmation as { workId: string }).workId).toBe("work-a");
    expect(confirmed.reviewContext).toBeNull();
  });

  // R4：标签里的版本样文字是模型生成内容，只能原样保留；真实版本由独立徽标与 aria-label 追加，二者分开识别。
  it("R4 标签自带 v1 文字时：徽标独立显示准确 v3，aria-label 独立追加版本，不剥改用户文字", async () => {
    const draft = { kind: "artifact_revision" as const, artifactId: "art-basis", revisionId: "art-basis-rev-3", digest: "sha256:art-basis-rev-3" };
    const work = workFixture({ id: "work-1", title: "城市短片", stage: "content", content: { draft } });
    work.reviewGroups[0]!.items[0]!.label = "内容依据 v1";
    let releaseRevision!: () => void;
    const readingRevision = new Promise<void>(resolve => { releaseRevision = resolve; });
    installStageRoutes({
      works: [work], artifacts: [artifactFixture("art-basis", "内容依据", "art-basis-rev-3", 3)],
      onRequest: async url => {
        if (url.endsWith(`/artifacts/${draft.artifactId}/revisions/${draft.revisionId}`)) await readingRevision;
        return null;
      },
    });
    renderAt("/agent/conv-w");
    // 事项卡头：h4 原样保留标签文字，准确版本在独立元素里显示。
    const heading = await within(await screen.findByRole("region", { name: "草稿与修改" })).findByRole("heading", { level: 4, name: "内容依据 v1" });
    expect(within(heading.parentElement!).queryByText("v3")).toBeNull();
    releaseRevision();
    expect(await within(heading.parentElement!).findByText("v3")).toBeInTheDocument();
    // 待确认卡：可访问名 = 动词 + 标签原文 + 独立追加的准确版本；strong 不剥掉标签里的 v1。
    const pendingCard = await within(screen.getByRole("region", { name: "未确认" })).findByRole("button", { name: "审阅内容依据 v1 v3" });
    const strong = within(pendingCard).getByText("内容依据 v1");
    expect(strong.tagName).toBe("STRONG");
    expect(within(pendingCard).getByText("v3")).not.toBe(strong);
    expect(within(pendingCard).queryByText("内容依据")).toBeNull();
  });
});

describe("R2 制作范围与 Markdown", () => {
  it("分镜表逐段流入时，未完成的管道行先按正文显示而不阻塞", () => {
    const ui = render(<MarkdownText text="|" />);
    expect(screen.getByText("|")).toBeInTheDocument();
    for (const text of ["| 镜头 | 时长 |", "| 镜头 | 时长 |\n| -", "前言\n| 镜头 | 时长 |\n| --- | --- |\n| 1 | 3s |"] ) {
      ui.rerender(<MarkdownText text={text} />);
      expect(ui.container.textContent).toContain("镜头");
    }
    expect(ui.container.querySelectorAll("td")).toHaveLength(2);
    expect(screen.getByText("前言")).toBeInTheDocument();
  });
  it("timed 分支按 segments 表达镜头区间与静帧时长，旁白单独标注", () => {
    render(<ProposalCard proposal={{
      id: "proposal-timed", conversationId: "conv-w", digest: "b".repeat(64), revision: 1, state: "ready", acceptedRunId: null, acceptanceBlocker: null,
      expiresAt: "2099-01-01T00:00:00Z", priceDisclosure: "模拟媒体 12 元",
      spec: {
        workId: "work-1", title: "定时成片", inputRevisions: [],
        operations: [
          { operationId: "seg-a", outputSlot: "video", inputs: [{ kind: "artifact_revision", artifactId: "art-1", revisionId: "rev-1", digest: "a".repeat(64) }], kind: "video", model: BOOTSTRAP.models[0]!.binding, parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" }, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded" },
          { operationId: "join", outputSlot: "final",
            inputs: [{ kind: "operation_output", producerOperationId: "seg-a", outputSlot: "video" }, { kind: "artifact_revision", artifactId: "art-still", revisionId: "rev-1", digest: "a".repeat(64) }, { kind: "text", text: "夜色慢慢压下来。" }],
            kind: "render", model: null, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
            parameters: { format: "mp4", width: 1280, height: 720, fps: 24, assembly: "timed_narrated_concat", segments: [{ kind: "video", inputSlot: 0, startMs: 1000, durationMs: 2500 }, { kind: "image", inputSlot: 1, durationMs: 3000 }], narrationInputSlot: 2 } },
        ],
        finalOutput: { operationId: "join", outputSlot: "final" }, maxSpend: { currency: "CNY", amountMinor: 0 },
      },
    }} artifacts={[artifactFixture("art-1", "夜景片段", "rev-1", 1), artifactFixture("art-still", "静帧图", "rev-1", 1, "image")]} />);
    const order = screen.getByText(/镜头顺序/);
    expect(order).toHaveTextContent("视频 1.0s 起 2.5s（重做 · 本次视频产出）");
    expect(order).toHaveTextContent("静帧 3.0s（保留 · 静帧图 · v1）");
    expect(order).toHaveTextContent("旁白：夜色慢慢压下来。");
    expect(screen.getByText("1280×720 · 24 fps · MP4 · 旁白定时成片 · 旁白替换原声")).toBeInTheDocument();
    // 静帧图是视觉槽上的已有画面修订：timed 按 segments 出现读取，算保留段。
    expect(screen.getByText("保留 1 段 · 重做 1 段")).toBeInTheDocument();
  });

  it("分镜稿中双重转义的字段换行只影响阅读排版，原文和代码照旧", () => {
    const heading = "**主角**：摊主\\n**时长**：八秒";
    const detail = "【画面】咖啡杯\\n【运镜】慢推\\n【声音】水声";
    const narrationText = "早安\\n【保留读音】";
    const content: MarkdownContent = { format: "markdown", text: heading, narrationText, sections: [
      { id: "shot-1", title: "开场", text: [detail, "", "路径 C:\\new\\notes", "", "`" + detail + "`", "", "```", detail, "```"].join("\n") },
    ] };
    const original = JSON.stringify(content);
    const { container, rerender } = render(<MarkdownBody content={content} />);
    expect(container.querySelectorAll("p > br")).toHaveLength(3);
    expect(container.querySelector("p")!.textContent).toBe("主角：摊主时长：八秒");
    expect(container.querySelector(".agent-md-section p")!.textContent).toBe("【画面】咖啡杯【运镜】慢推【声音】水声");
    expect(Array.from(container.querySelectorAll("code"), el => el.textContent)).toEqual([detail, detail]);
    expect(screen.getByText(narrationText)).toBeVisible();
    expect(screen.getByText("路径 C:\\new\\notes")).toBeVisible();
    expect(JSON.stringify(content)).toBe(original);
    rerender(<MarkdownText text={detail} />);
    expect(screen.getByText(detail)).toBeVisible();
  });

  it("Markdown 表格按行列渲染；图片只放行 http(s) 直链", () => {
    const { container } = render(<MarkdownText text={[
      "| 镜头 | 时长 | 说明 |",
      "| --- | --- | --- |",
      "| 1 | 2.5s | 夜景天桥 |",
      "| 2 | 3s | 路灯人流 |",
      "",
      "![安全图](https://img.example.com/a.png)",
      "",
      "![危险图](data:text/html;base64,xx)",
    ].join("\n")} />);
    const table = container.querySelector("table")!;
    expect(Array.from(table.querySelectorAll("th"), cell => cell.textContent)).toEqual(["镜头", "时长", "说明"]);
    expect(Array.from(table.querySelectorAll("td"), cell => cell.textContent)).toEqual(["1", "2.5s", "夜景天桥", "2", "3s", "路灯人流"]);
    const image = container.querySelector("img");
    expect(image).toHaveAttribute("src", "https://img.example.com/a.png");
    expect(image).toHaveAttribute("alt", "安全图");
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(screen.getByText("危险图")).toBeInTheDocument();
  });

  it("纯旁白未分段且正文与旁白逐字相同仅显示一份逐字原文，避免 Markdown 误读；复合与不同稿原样保留", () => {
    const raw = "*轻声* 1. 第一句\n- 第二句\n> 停顿\n#3 出口\n---";
    const identical: MarkdownContent = { format: "markdown", text: `  ${raw}\n`, narrationText: raw };
    expect(isDuplicatePlainNarration(identical)).toBe(true);
    // 保留 speechText 与既有 markdownFullText（避免改动在途生产提示词与授权摘要）。
    expect(speechText(identical)).toBe(raw);
    expect(markdownFullText(identical)).toBe(`  ${raw}\n\n\n## 旁白原文\n\n${raw}`);

    const { container, rerender } = render(<MarkdownBody content={identical} />);
    const narration = container.querySelector(".agent-md-narration");
    expect(narration).not.toBeNull();
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(narration!.querySelector("p")!.textContent).toBe(raw);
    expect(container.querySelector("em, strong, ul, ol, blockquote, hr, h4, h6")).toBeNull();
    expect(container.textContent!.split(raw).length - 1).toBe(1);

    // 不同文字、带标题/说明、前缀截断、中间空白差异、有分段复合稿均不得猜测折叠。
    const keepBothCases: MarkdownContent[] = [
      { format: "markdown", text: "# 口播稿\n\n早安。", narrationText: "早安。" },
      { format: "markdown", text: "舒缓口吻，15 秒内说完。", narrationText: "早安。" },
      { format: "markdown", text: "早安。晚安。", narrationText: "早安。" },
      { format: "markdown", text: "早安  晚安", narrationText: "早安 晚安" },
      { format: "markdown", text: "早安。", sections: [{ id: "s1", title: "镜 1", text: "窗边晨光。" }], narrationText: "早安。" },
    ];
    for (const content of keepBothCases) {
      expect(isDuplicatePlainNarration(content)).toBe(false);
      rerender(<MarkdownBody content={content} />);
      expect(container.querySelector(".agent-md-narration p")!.textContent).toBe(content.narrationText);
      expect(container.querySelectorAll("p").length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("E3 复用画面判定（AUD-03）", () => {
  function proposalWith(spec: Proposal["spec"], artifacts: ArtifactHead[] = []) {
    return <ProposalCard proposal={{
      id: "proposal-e3", conversationId: "conv-w", digest: "c".repeat(64), revision: 1, state: "ready", acceptedRunId: null, acceptanceBlocker: null,
      expiresAt: "2099-01-01T00:00:00Z", priceDisclosure: "模拟媒体", spec,
    }} artifacts={artifacts} />;
  }
  // 只重做第 2 段：final render 视觉槽依次为 保留输入 / 重做的视频产出 / 保留输入。
  function orderedSpec(keptFirst: InputRef, keptLast: InputRef): Proposal["spec"] {
    return {
      workId: "work-1", title: "只重做第 2 段", inputRevisions: [],
      operations: [
        { operationId: "seg-b", outputSlot: "video", inputs: [{ kind: "text", text: "雨夜路口的第二版镜头" }], kind: "video", model: BOOTSTRAP.models[0]!.binding, parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" }, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 120 }, priceKind: "bounded" },
        { operationId: "join", outputSlot: "final",
          inputs: [keptFirst, { kind: "operation_output", producerOperationId: "seg-b", outputSlot: "video" }, keptLast],
          kind: "render", model: null, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
          parameters: { format: "mp4", width: 1280, height: 720, fps: 24, assembly: "ordered_concat", audioMode: "none" } },
      ],
      finalOutput: { operationId: "join", outputSlot: "final" }, maxSpend: { currency: "CNY", amountMinor: 120 },
    };
  }

  it.each([
    ["blob", { kind: "blob" as const, blobId: "clip-a", digest: "a".repeat(64) }, { kind: "blob" as const, blobId: "clip-c", digest: "c".repeat(64) }, [] as ArtifactHead[], "保留 · 已有素材 1 → 重做 · 本次视频产出 → 保留 · 已有素材 2"],
    ["媒体修订", { kind: "artifact_revision" as const, artifactId: "art-clip-a", revisionId: "clip-rev-1", digest: "a".repeat(64) }, { kind: "artifact_revision" as const, artifactId: "art-clip-c", revisionId: "clip-rev-1", digest: "c".repeat(64) },
      [artifactFixture("art-clip-a", "夜景片段", "clip-rev-1", 2, "video"), artifactFixture("art-clip-c", "路灯人流", "clip-rev-1", 3, "video")], "保留 · 夜景片段 · v2 → 重做 · 本次视频产出 → 保留 · 路灯人流 · v3"],
  ])("final 视觉槽上是 %s 时：摘要“保留 2 段 · 重做 1 段”，标签逐段如实", (_name, keptFirst, keptLast, artifacts, orderText) => {
    render(proposalWith(orderedSpec(keptFirst, keptLast), artifacts));
    expect(screen.getByText("保留 2 段 · 重做 1 段")).toBeInTheDocument();
    expect(screen.getByText(/最终产出：视频成片 · 重新合成/)).toBeInTheDocument();
    expect(screen.getByText(content => content.includes(orderText))).toBeInTheDocument();
  });

  it("同一 blob 两次引用仍是两个时间线片段，不去重", () => {
    const sameBlob = { kind: "blob" as const, blobId: "clip-a", digest: "a".repeat(64) };
    render(proposalWith({
      workId: "work-1", title: "同素材重复使用", inputRevisions: [],
      operations: [
        { operationId: "join", outputSlot: "final",
          inputs: [sameBlob, { ...sameBlob }],
          kind: "render", model: null, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
          parameters: { format: "mp4", width: 1280, height: 720, fps: 24, assembly: "ordered_concat", audioMode: "none" } },
      ],
      finalOutput: { operationId: "join", outputSlot: "final" }, maxSpend: { currency: "CNY", amountMinor: 0 },
    }));
    expect(screen.getByText("保留 2 段 · 重做 0 段")).toBeInTheDocument();
    expect(screen.getByText(/保留 · 已有素材 1 → 保留 · 已有素材 1/)).toBeInTheDocument();
  });

  it("视频生成操作引用脚本文稿不算复用画面：无摘要行、无“重新合成”", () => {
    render(proposalWith({
      workId: "work-1", title: "全新三段", inputRevisions: [],
      operations: [
        { operationId: "seg-a", outputSlot: "video", inputs: [{ kind: "artifact_revision", artifactId: "art-script", revisionId: "script-rev-1", digest: "s".repeat(64) }], kind: "video", model: BOOTSTRAP.models[0]!.binding, parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" }, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 120 }, priceKind: "bounded" },
        { operationId: "join", outputSlot: "final",
          inputs: [{ kind: "operation_output", producerOperationId: "seg-a", outputSlot: "video" }],
          kind: "render", model: null, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
          parameters: { format: "mp4", width: 1280, height: 720, fps: 24, assembly: "ordered_concat", audioMode: "none" } },
      ],
      finalOutput: { operationId: "join", outputSlot: "final" }, maxSpend: { currency: "CNY", amountMinor: 120 },
    }, [artifactFixture("art-script", "三段脚本", "script-rev-1", 1)]));
    expect(screen.getByText(/最终产出：视频成片/)).not.toHaveTextContent("重新合成");
    expect(screen.queryByText(/保留 \d+ 段/)).toBeNull();
    expect(screen.queryByText(/重新合成/)).toBeNull();
    expect(screen.getByText(/拼接顺序：本次视频产出/)).toBeInTheDocument();
  });

  it("画面全部重做但保留旁白时，仍单列复用旁白", () => {
    const generated = { kind: "operation_output" as const, producerOperationId: "seg-b", outputSlot: "video" };
    const spec = orderedSpec(generated, generated);
    spec.operations = [spec.operations[0]!, {
      ...spec.operations[1]!, kind: "render", model: null,
      maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
      inputs: [generated, { kind: "blob", blobId: "prior-narration", digest: "d".repeat(64) }],
      parameters: { format: "mp4", width: 1280, height: 720, fps: 24,
        assembly: "narrated_concat", videoInputSlots: [0], narrationInputSlot: 1, durationPolicy: "preserve_all" },
    }];
    render(proposalWith(spec));
    expect(screen.getByText("保留 0 段 · 重做 1 段 · 复用旁白")).toBeInTheDocument();
  });

  it("narrated 按 videoInputSlots 读视觉槽：旁白槽的配音产出不算画面段，计为重做旁白", () => {
    render(proposalWith({
      workId: "work-1", title: "旁白成片", inputRevisions: [],
      operations: [
        { operationId: "narration", outputSlot: "audio", inputs: [{ kind: "text", text: "新的旁白" }], kind: "speech", model: BOOTSTRAP.models[0]!.binding, parameters: { voiceId: "zh-anchor", format: "mp3" }, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 20 }, priceKind: "bounded" },
        { operationId: "seg-b", outputSlot: "video", inputs: [{ kind: "text", text: "第二段重做" }], kind: "video", model: BOOTSTRAP.models[0]!.binding, parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" }, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 120 }, priceKind: "bounded" },
        { operationId: "join", outputSlot: "final",
          inputs: [{ kind: "operation_output", producerOperationId: "narration", outputSlot: "audio" }, { kind: "blob", blobId: "clip-a", digest: "a".repeat(64) }, { kind: "operation_output", producerOperationId: "seg-b", outputSlot: "video" }],
          kind: "render", model: null, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
          parameters: { format: "mp4", width: 1280, height: 720, fps: 24, assembly: "narrated_concat", videoInputSlots: [1, 2], narrationInputSlot: 0, durationPolicy: "preserve_all" } },
      ],
      finalOutput: { operationId: "join", outputSlot: "final" }, maxSpend: { currency: "CNY", amountMinor: 140 },
    }));
    expect(screen.getByText("保留 1 段 · 重做 1 段 · 重做旁白")).toBeInTheDocument();
    expect(screen.getByText(/画面顺序：保留 · 已有素材 1 → 重做 · 本次视频产出/)).toBeInTheDocument();
  });
});

it("mixed 制作区分复用画面/配音与新配音费用，提案和运行只读声音摘要", async () => {
  const renderOperation: Extract<Proposal["spec"]["operations"][number], { kind: "render" }> = {
    operationId: "mixed-final", outputSlot: "video", kind: "render", model: null,
    inputs: [
      { kind: "blob", blobId: "music-blob", digest: "m".repeat(64) },
      { kind: "blob", blobId: "visual-blob", digest: "v".repeat(64) },
      { kind: "blob", blobId: "image-blob", digest: "i".repeat(64) },
      { kind: "blob", blobId: "speech-blob", digest: "s".repeat(64) },
    ],
    maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded",
    parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, fps: 24,
      segments: [{ kind: "video", inputSlot: 1, startMs: 0, durationMs: 3000, originalGain: 0.5 },
        { kind: "image", inputSlot: 2, durationMs: 3000 }, { kind: "video", inputSlot: 1, startMs: 3000, durationMs: 3000, originalGain: 0.4 }],
      segmentIds: ["scene-a", "scene-b", "scene-c"],
      music: { inputSlot: 0, candidateId: "frozen-candidate", sourceStartMs: 10000, sourceDurationMs: 20000, timelineStartMs: 0, playDurationMs: 9000,
        repeat: false, gain: 0.2, fadeInMs: 500, fadeOutMs: 1000, duckUnderNarration: true },
      narration: { inputSlot: 3, timelineStartMs: 1000, gain: 1 } },
  };
  const proposal: Proposal = { ...proposalFixture("mixed-proposal", "只换音乐", null), audioSummary: MUSIC_SOUND_SUMMARY,
    spec: { workId: null, title: "只换音乐", inputRevisions: [], operations: [renderOperation], finalOutput: { operationId: "mixed-final", outputSlot: "video" }, maxSpend: { currency: "CNY", amountMinor: 0 } } };
  const ui = render(<ProposalCard proposal={proposal} onAccept={vi.fn()} />);
  expect(screen.getByText("保留 3 段 · 重做 0 段 · 复用配音 · 本地重合成")).toBeInTheDocument();
  expect(screen.getByText(/本地合成 ¥0.00 仅指该操作无媒体供应商费用/)).toBeInTheDocument();
  expect(screen.queryByText(/旁白替换原声/)).toBeNull();
  const summary = screen.getByRole("region", { name: "声音方案" });
  await userEvent.click(within(summary).getByText("片段原声 · 保留 2 段 · 静音 1 段"));
  expect(within(summary).getByText("已知来源台词（其余原声未知）：可追溯的原声 L1。")).toBeVisible();
  expect(within(summary).getByText("来源台词（仅采用其中片段）：源片段 L1 的完整台词。")).toBeVisible();
  expect(within(summary).queryByText("静音片段的来源文字")).toBeNull();
  expect(within(summary).getByText("配音原文：独立配音 L2。")).toBeVisible();
  expect(within(summary).getByText("MiniMax · speech-2.8-turbo · 温润男声")).toBeVisible();
  expect(within(summary).getByText(/选用原曲 10–30 秒；成片 0–9 秒 · 不循环/)).toBeVisible();
  expect(within(summary).getByText(/配音时降低音乐/)).toBeVisible();
  expect(within(summary).getByRole("textbox", { name: "发布署名" })).toHaveValue(MUSIC_SOUND_SUMMARY.music!.source!.attributionText);
  const recut: Proposal = { ...proposal, audioSummary: { ...MUSIC_SOUND_SUMMARY, music: { ...MUSIC_SOUND_SUMMARY.music!,
    windows: [{ offsetMs: 0, timelineStartMs: 0, durationMs: 2000 }, { offsetMs: 6000, timelineStartMs: 2000, durationMs: 3000 }] } } };
  ui.rerender(<ProposalCard proposal={recut} onAccept={vi.fn()} />);
  expect(screen.getByText("配乐 6–9 秒 → 成片 2–5 秒")).toBeInTheDocument();
  expect(screen.queryByText(/成片 0–9 秒/)).not.toBeInTheDocument();
  expect(summary).not.toHaveTextContent("frozen-candidate");
  expect(screen.getAllByRole("button", { name: "确认制作" })).toHaveLength(1);

  const newProposal: Proposal = { ...proposal, spec: { ...proposal.spec, maxSpend: { currency: "CNY", amountMinor: 50 }, operations: [
    { operationId: "new-speech", outputSlot: "audio", kind: "speech", model: BOOTSTRAP.models[0]!.binding, inputs: [{ kind: "text", text: "独立配音 L2。" }],
      parameters: { voiceId: "voice-1", format: "mp3" }, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 50 }, priceKind: "estimate" },
    { ...renderOperation, inputs: [renderOperation.inputs[0]!, renderOperation.inputs[1]!, renderOperation.inputs[2]!, { kind: "operation_output", producerOperationId: "new-speech", outputSlot: "audio" }] },
  ] } };
  ui.rerender(<ProposalCard proposal={newProposal} onAccept={vi.fn()} />);
  expect(screen.getByText("保留 3 段 · 重做 0 段 · 新配音 · 本地重合成")).toBeInTheDocument();
  expect(screen.getByText(/本次新配音 ¥0.50；本地合成 ¥0.00/)).toBeInTheDocument();

  const run = { ...runFixture("mixed-run", "只换音乐", "video", "video-rev-1", []), origin: { kind: "proposal" as const, proposalId: proposal.id }, audioSummary: MUSIC_SOUND_SUMMARY };
  ui.rerender(<RunCard run={run} proposals={[proposal]} simulated={false} onCancel={vi.fn()} onOpen={vi.fn()} />);
  const actual = screen.getByRole("region", { name: "本次制作的声音" });
  expect(within(actual).getByText("雨停主题曲")).toBeVisible();
  expect(within(actual).getByText("配音原文：独立配音 L2。")).toBeVisible();
});

describe("独立验收反例", () => {
  it.each([
    ["image", "张图片", "海边的树"],
    ["video", "段视频", "海边长镜头"],
    ["audio", "首音乐", "海边钢琴"],
  ] as const)("ISS-06 %s 候选在原批次内直接预览并采用第二项", async (kind, unit, title) => {
    const visualKind = kind === "video" ? "video" : "image";
    const batch: MaterialBatch = { ...batchFixture("batch-coast", "海边", []),
      query: { provider: kind === "audio" ? "incompetech" : "pexels", kind, query: "海边", limit: 2 },
      results: ["第一件", title].map((name, i) => ({ ...candidateFixture(`coast-${i + 1}`, name, visualKind),
        provider: kind === "audio" ? "incompetech" : "pexels", kind,
        previewUrl: `https://cdn.example.com/preview-${i + 1}.${kind === "audio" ? "mp3" : "jpg"}` })) };
    const { calls } = installStageRoutes({ messages: [messageFixture({ id: "source", role: "assistant", text: "原始选材",
      references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [batch.batchId] } })], batchDetails: { [batch.batchId]: batch } });
    renderAt("/agent/conv-w");
    const row = (await screen.findByText("原始选材")).closest("[data-message-id]") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: /素材/ }));
    const pane = within(await screen.findByTestId("standalone-batch"));
    const li = (await pane.findByText(title)).closest("li")!;
    if (kind === "video") {
      const player = within(li).getByLabelText(`预览 ${title}`);
      expect(player).toHaveAttribute("src", "/api/agent/v1/material-batches/batch-coast/candidates/coast-2/preview");
      expect(player).toHaveAttribute("poster", batch.results[1]!.previewUrl);
      expect(player).toHaveAttribute("preload", "none");
      expect(player).toHaveAttribute("controls");
      expect(player).not.toHaveAttribute("autoplay");
    } else if (kind === "image") expect(li.querySelector("img")).toHaveAttribute("src", batch.results[1]!.previewUrl);
    else {
      const player = within(li).getByLabelText(`试听 ${title}`);
      expect(player).toHaveAttribute("src", "/api/agent/v1/material-batches/batch-coast/candidates/coast-2/preview");
      expect(player.getAttribute("src")).not.toContain("cdn.example.com");
      expect(player).toHaveAttribute("preload", "none");
      expect(player).toHaveAttribute("controls");
      expect(player).not.toHaveAttribute("autoplay");
    }
    const adopt = within(li).getByRole("button", { name: `采用「${title}」` });
    expect(adopt).toHaveTextContent(`采用这${unit}`);
    expect(calls.filter(c => c.method === "POST")).toEqual([]);
    await userEvent.click(adopt);
    const write = calls.filter(c => c.method === "POST");
    expect(write).toHaveLength(1);
    expect(write[0]!.url).toMatch(/\/messages$/);
    const command = write[0]!.body as MessageInput;
    expect(command.text).toContain(`原批次第 2 ${unit}「${title}」`);
    expect(command.text).toContain("/material-batches/batch-coast#candidate=coast-2");
    expect(command.reviewConfirmation).toBeUndefined();
  });

  it("工作台侧栏音乐候选收起不挂载播放器，展开走同源预览并处理失败/无 URL/收起停播且不采用", async () => {
    const batchId = "batch/bgm#2";
    const candidateId = "inc:beachfront celebration#2";
    const encodedBatchId = encodeURIComponent(batchId);
    const encodedCandidateId = encodeURIComponent(candidateId);
    const draft = { kind: "message_text" as const, messageId: "m-script", text: "海边短片脚本", author: "user" as const };
    const work = workFixture({ id: "work-bgm", title: "海边短片", content: { draft } });
    const audioBatchIndex: MaterialBatchIndexItem = {
      batchId, requestId: "req-bgm", messageId: "msg-bgm",
      query: { provider: "incompetech", kind: "audio", query: "beachfront", limit: 2 },
      retrievedAt: "2026-01-01T00:00:00.000Z", resultCount: 2,
    };
    const audioBatch: MaterialBatch = {
      batchId, revision: 1, requestId: "req-bgm", toolCallId: "call-bgm", messageId: "msg-bgm",
      query: { provider: "incompetech", kind: "audio", query: "beachfront", limit: 2 },
      retrievedAt: "2026-01-01T00:00:00.000Z",
      results: [
        {
          candidateId, provider: "incompetech", providerAssetId: "beachfront", kind: "audio", title: "Beachfront Celebration",
          creatorName: "Kevin MacLeod", creatorUrl: "https://incompetech.com",
          sourceUrl: "https://incompetech.com/music/royalty-free/music.html",
          previewUrl: "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Beachfront%20Celebration.mp3",
          width: null, height: null, durationMs: 187000,
          licenseUrl: "https://creativecommons.org/licenses/by/4.0/", licenseName: "CC BY 4.0",
          attributionText: "Beachfront Celebration by Kevin MacLeod", vocalKind: "instrumental",
        },
        {
          candidateId: "inc:no-preview", provider: "incompetech", providerAssetId: "no-preview", kind: "audio", title: "无试听地址曲目",
          creatorName: null, creatorUrl: null,
          sourceUrl: "https://incompetech.com/music/royalty-free/music.html",
          previewUrl: null, width: null, height: null, durationMs: null,
          licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
        },
      ],
    };
    const { calls } = installStageRoutes({
      works: [work],
      materialBatches: [audioBatchIndex],
      batchDetails: { [encodedBatchId]: audioBatch },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("海边短片脚本");

    // 默认收起时不读取批次、不挂载任何 <audio>。
    const materialsDrawer = document.querySelector("details.agent-draft-materials") as HTMLDetailsElement;
    expect(materialsDrawer).not.toBeNull();
    expect(materialsDrawer.open).toBe(false);
    expect(materialsDrawer.querySelector("audio")).toBeNull();
    expect(calls.filter(call => call.url.includes("/material-batches/"))).toEqual([]);

    // 打开外层“会话参考素材”，批次仍收起时依然不挂载 <audio>。
    materialsDrawer.open = true;
    fireEvent(materialsDrawer, new Event("toggle"));
    const batchDetails = materialsDrawer.querySelector("details.agent-batch") as HTMLDetailsElement;
    expect(batchDetails.open).toBe(false);
    expect(batchDetails.querySelector("audio")).toBeNull();

    // 展开该音乐批次：仅真实 previewUrl 挂载同源 <audio>，null 保持“采用后试听”。
    batchDetails.open = true;
    fireEvent(batchDetails, new Event("toggle"));
    await within(batchDetails).findByText("Beachfront Celebration");
    const expectedSrc = `/api/agent/v1/material-batches/${encodedBatchId}/candidates/${encodedCandidateId}/preview`;
    const audio = within(batchDetails).getByLabelText("试听 Beachfront Celebration") as HTMLAudioElement;
    expect(batchDetails.querySelectorAll("audio")).toHaveLength(1);
    expect(audio).toHaveAttribute("src", expectedSrc);
    expect(audio.getAttribute("src")).not.toContain("incompetech.com");
    expect(audio).toHaveAttribute("controls");
    expect(audio).toHaveAttribute("preload", "none");
    expect(audio).not.toHaveAttribute("autoplay");
    const nullLi = within(batchDetails).getByText("无试听地址曲目").closest("li")!;
    expect(nullLi.querySelector("audio")).toBeNull();
    expect(within(nullLi).getByText("采用后试听，完整下载成功后可播放。")).toBeInTheDocument();

    // 预览失败给出明确提示。
    fireEvent.error(audio);
    expect(within(batchDetails).getByRole("status")).toHaveTextContent("音频预览加载失败");

    // 收起外层“会话参考素材”时立即停止并卸载音频播放器。
    Object.defineProperty(audio, "paused", { value: false, configurable: true });
    const outerPause = vi.spyOn(audio, "pause").mockImplementation(() => {});
    materialsDrawer.open = false;
    fireEvent(materialsDrawer, new Event("toggle"));
    await waitFor(() => expect(materialsDrawer.querySelector("audio")).toBeNull());
    expect(outerPause).toHaveBeenCalledTimes(1);

    // 重新展开外层并再收起单个批次时同样停播并卸载。
    materialsDrawer.open = true;
    fireEvent(materialsDrawer, new Event("toggle"));
    const reopenedAudio = await within(batchDetails).findByLabelText("试听 Beachfront Celebration") as HTMLAudioElement;
    expect(reopenedAudio).toHaveAttribute("src", expectedSrc);
    Object.defineProperty(reopenedAudio, "paused", { value: false, configurable: true });
    const innerPause = vi.spyOn(reopenedAudio, "pause").mockImplementation(() => {});
    batchDetails.open = false;
    fireEvent(batchDetails, new Event("toggle"));
    await waitFor(() => expect(batchDetails.querySelector("audio")).toBeNull());
    expect(innerPause).toHaveBeenCalledTimes(1);

    // 全程仅只读试听，零 POST 写入/采用。
    expect(calls.filter(call => call.method === "POST")).toEqual([]);
  });

  it("CAP-01 提案显示冻结的竖屏画幅，逐镜覆盖和静帧动效对应实际镜头", () => {
    const proposal = proposalFixture("vertical", "竖屏短片", null);
    const base = { operationId: "render", outputSlot: "out", kind: "render" as const, model: null,
      inputs: [{ kind: "blob" as const, blobId: "clip", digest: "a".repeat(64) }, { kind: "blob" as const, blobId: "still", digest: "b".repeat(64) }] as const,
      maxCreateAttempts: 1 as const, quotePerAttempt: { currency: "CNY" as const, amountMinor: 0 as const }, priceKind: "bounded" as const };
    const frozen: Proposal = { ...proposal, spec: { ...proposal.spec, finalOutput: { operationId: "render", outputSlot: "out" }, operations: [{
      ...base, inputs: [...base.inputs], parameters: { assembly: "mixed_concat", format: "mp4", width: 1080, height: 1920, fps: 30,
        fitMode: "blur_backdrop", segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, fitMode: "cover_crop" },
          { kind: "image", inputSlot: 1, durationMs: 1000, kenBurns: "zoom_in" }], segmentIds: ["A","B"] },
    }] } };
    const ui = render(<ProposalCard proposal={frozen} />);
    expect(screen.getByText("9:16 · 1080×1920 · 30 fps · 模糊背景")).toBeVisible();
    expect(screen.getByText(/镜头顺序/)).toHaveTextContent(/视频 0.0s 起 2.0s · 居中裁切.*静帧 1.0s · 推近/);
    ui.rerender(<ProposalCard proposal={{ ...frozen, spec: { ...frozen.spec, operations: [{...base, inputs: [...base.inputs],
      parameters: { assembly: "ordered_concat", format: "mp4", width: 720, height: 720, fps: 25, visualStyles: [{ inputSlot: 1, fitMode: "cover_crop" }] } }] } }} />);
    expect(screen.getByText("1:1 · 720×720 · 25 fps · 完整画面留边")).toBeVisible();
    expect(screen.getByText(/拼接顺序/)).toHaveTextContent(/已有素材 1 → 保留 · 已有素材 2 · 居中裁切/);
  });

  it("查看 B 时采用 A 的旧音乐候选，消息仍指向 A", async () => {
    const draft = { kind: "artifact_revision" as const, artifactId: "script-a", revisionId: "script-a-1", digest: "sha256:a1" };
    const batch: MaterialBatch = { ...batchFixture("a-music", "piano", []), workId: "work-a",
      query: { kind: "audio", provider: "incompetech", query: "piano", limit: 1 },
      results: [{ ...candidateFixture("music-a", "钢琴曲", "image"), provider: "incompetech", kind: "audio", width: null, height: null }] };
    const { calls } = installStageRoutes({ works: [workFixture({ id: "work-b", title: "作品 B" }), workFixture({ id: "work-a", title: "作品 A", content: { draft } })],
      messages: [messageFixture({ id: "msg-a", role: "assistant", text: "A 的配乐", references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [batch.batchId] } })],
      batchDetails: { [batch.batchId]: batch } });
    renderAt("/agent/conv-w");
    const row = (await screen.findByText("A 的配乐")).closest("[data-message-id]") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: /素材/ }));
    expect(await screen.findByText("所属作品：作品 A")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "作品 B" })).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "采用「钢琴曲」" }));
    const sent = calls.find(item => item.method === "POST" && item.url.endsWith("/messages"))?.body as MessageInput;
    expect(sent.target).toEqual({ workId: "work-a", artifactId: draft.artifactId, revisionId: draft.revisionId });
    expect(sent.text).toContain("/works/work-a");
    expect(sent.text).not.toContain("用途不明");
  });

  it("Q1 连续打开两个独立素材批次应显示第二批候选", async () => {
    const refs=(id:string)=>({artifacts:[],proposalIds:[],runIds:[],materialBatchIds:[id]});
    const harness=installStageRoutes({
      messages:[messageFixture({id:"msg-a",role:"assistant",text:"第一批",references:refs("batch-a")}),
        messageFixture({id:"msg-b",role:"assistant",text:"第二批",createdSequence:2,references:refs("batch-b")})],
      materialBatches:[batchIndexFixture("batch-a","森林素材","video",1),batchIndexFixture("batch-b","海洋素材","video",1)],
      batchDetails:{"batch-a":batchFixture("batch-a","森林素材",[candidateFixture("candidate-a","森林候选甲","video")]),
        "batch-b":batchFixture("batch-b","海洋素材",[candidateFixture("candidate-b","海洋候选乙","video")])},
    });
    renderAt("/agent/conv-w");
    await screen.findByText("第一批");
    await userEvent.click(within(document.querySelector('[data-message-id="msg-a"]')! as HTMLElement).getByRole("button",{name:/素材/}));
    await screen.findByText("森林候选甲");
    await userEvent.click(within(document.querySelector('[data-message-id="msg-b"]')! as HTMLElement).getByRole("button",{name:/素材/}));
    expect(within(screen.getByTestId("standalone-batch")).getByText("海洋素材")).toBeInTheDocument();
    await waitFor(()=>expect(screen.queryByText("海洋候选乙")).toBeInTheDocument());
    expect(screen.queryByText("森林候选甲")).toBeNull();
    expect(harness.calls.filter(c=>c.url.endsWith("/material-batches/batch-b"))).toHaveLength(1);
  });

  it("Q2 意见保存期间同一输入框的新文字不能被成功回执清空", async () => {
    const draft={kind:"artifact_revision" as const,artifactId:"art-a",revisionId:"art-a-rev-2",digest:"sha256:a2"};
    let complete!: (result:RouteResult)=>void;
    const deferred=new Promise<RouteResult>(resolve=>{complete=resolve;});
    installStageRoutes({works:[workFixture({id:"work-a",title:"事项A",content:{draft}})],
      artifacts:[artifactFixture("art-a","A 内容","art-a-rev-2",2)],
      onRequest:(url,call)=>call.method==="POST"&&url.endsWith("/feedback")?deferred:null});
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    await userEvent.click(screen.getByRole("textbox",{name:"意见"}));
    const textbox=screen.getByRole("textbox",{name:"意见"});
    await userEvent.type(textbox,"已发送的意见");
    await userEvent.click(screen.getByRole("button",{name:"记录意见"}));
    await screen.findByRole("button",{name:"正在保存…"});
    await userEvent.clear(textbox);
    await userEvent.type(textbox,"保存期间补充的新意见");
    await act(async()=>{complete({status:201,body:{disposition:"noted"}});});
    await screen.findByText("意见已记录。");
    expect(textbox).toHaveValue("保存期间补充的新意见");
  });

  it("Q3 点B的事项产物后刷新，仍在B的双区", async () => {
    const draftA={kind:"artifact_revision" as const,artifactId:"art-a",revisionId:"art-a-rev-2",digest:"sha256:a2"};
    const draftB={kind:"artifact_revision" as const,artifactId:"art-b",revisionId:"art-b-rev-2",digest:"sha256:b2"};
    installStageRoutes({works:[workFixture({id:"work-a",title:"事项A",updatedAt:"2026-01-03T00:00:00.000Z",content:{draft:draftA}}),
      workFixture({id:"work-b",title:"事项B",updatedAt:"2026-01-01T00:00:00.000Z",content:{draft:draftB}})],
      artifacts:[artifactFixture("art-a","A 内容","art-a-rev-2",2),artifactFixture("art-b","B 内容","art-b-rev-2",2)]});
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    await switchWork("事项B");
    await findCanvasText("art-b 正文 art-b-rev-2");
    await userEvent.click(screen.getByRole("button",{name:"全部作品 2 件"}));
    await userEvent.click(screen.getByRole("button",{name:"审阅事项B"}));
    await findCanvasText("art-b 正文 art-b-rev-2");
    cleanup();renderAt("/agent/conv-w");
    await findCanvasText("art-b 正文 art-b-rev-2");
    expect(screen.queryByRole("button",{name:"回到创作"})).toBeNull();
    expect(screen.getByRole("region",{name:"创作：事项B"})).toBeInTheDocument();
  });

  it("Q4 旧稿的未发送意见刷新后仍能看见并复制", async () => {
    const draft={kind:"artifact_revision" as const,artifactId:"art-a",revisionId:"art-a-rev-2",digest:"sha256:a2"};
    const harness=installStageRoutes({works:[workFixture({id:"work-a",title:"事项A",content:{draft}})],
      artifacts:[artifactFixture("art-a","A 内容","art-a-rev-2",2)]});
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    await userEvent.click(screen.getByRole("textbox",{name:"意见"}));
    await userEvent.type(screen.getByRole("textbox",{name:"意见"}),"未发送的旧稿意见");
    harness.snapshot.works[0]=workFixture({id:"work-a",title:"事项A",revision:2,content:{draft:{...draft,revisionId:"art-a-rev-3",digest:"sha256:a3"}}});
    FakeEventSource.instances.find(x=>!x.closed)!.emit("business",{eventId:"new-head",kind:"work.changed",entityId:"work-a",entityVersion:2});
    await screen.findByText("正在看旧版本，不能在这里确认；请回到最新稿。");
    cleanup();renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    const box=screen.queryByRole("textbox",{name:"意见"});
    if(!box){
      const trigger=screen.getByRole("textbox",{name:"意见"});
      expect(trigger).toBeEnabled();
      await userEvent.click(trigger);
    }
    expect(screen.getByRole("textbox",{name:"意见"})).toHaveValue("未发送的旧稿意见");
  });

  it("Q5 读稿后离开期间出新稿，恢复仍应读原准确修订", async () => {
    const draft={kind:"artifact_revision" as const,artifactId:"art-a",revisionId:"art-a-rev-2",digest:"sha256:a2"};
    const harness=installStageRoutes({works:[workFixture({id:"work-a",title:"事项A",content:{draft}})],
      artifacts:[artifactFixture("art-a","A 内容","art-a-rev-2",2)]});
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");
    cleanup();
    harness.snapshot.works[0]=workFixture({id:"work-a",title:"事项A",revision:2,content:{draft:{...draft,revisionId:"art-a-rev-3",digest:"sha256:a3"}}});
    renderAt("/agent/conv-w");
    await waitFor(()=>expect(canvas().queryByText("art-a 正文 art-a-rev-2")).toBeInTheDocument());
  });
});


describe("草稿成为成果", () => {
  it("未确认的脚本只在草稿区；确认后的准确版本进入成果区，新草稿不替换成果", async () => {
    const v1 = { kind: "artifact_revision" as const, artifactId: "art-a", revisionId: "art-a-rev-1", digest: "sha256:a1" };
    const harness = installStageRoutes({works:[workFixture({id:"work-a",title:"城市短片",content:{draft:v1}})],
      artifacts:[artifactFixture("art-a","脚本",v1.revisionId,1)]});
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-1");
    expect(within(screen.getByRole("region",{name:"已确认成果"})).queryByText("art-a 正文 art-a-rev-1")).toBeNull();
    harness.snapshot.works[0]=workFixture({id:"work-a",title:"城市短片",revision:2,content:{draft:v1,approved:v1,confirmationId:"conf-1"}});
    FakeEventSource.instances.find(x=>!x.closed)!.emit("business",{eventId:"approve",kind:"work.changed",entityId:"work-a",entityVersion:2});
    await waitFor(()=>expect(within(screen.getByRole("region",{name:"已确认成果"})).getByText("art-a 正文 art-a-rev-1")).toBeInTheDocument());
    const v2={...v1,revisionId:"art-a-rev-2",digest:"sha256:a2"};
    harness.snapshot.works[0]=workFixture({id:"work-a",title:"城市短片",revision:3,content:{draft:v2,approved:v1,confirmationId:"conf-1"}});
    FakeEventSource.instances.find(x=>!x.closed)!.emit("business",{eventId:"revise",kind:"work.changed",entityId:"work-a",entityVersion:3});
    await screen.findByRole("button",{name:"查看最新稿"});
    await userEvent.click(screen.getByRole("button",{name:"查看最新稿"}));
    expect(await within(screen.getByRole("region",{name:"草稿与修改"})).findByText("art-a 正文 art-a-rev-2")).toBeInTheDocument();
    expect(within(screen.getByRole("region",{name:"已确认成果"})).getByText("art-a 正文 art-a-rev-1")).toBeInTheDocument();
    expect(harness.calls.filter(c=>c.method==="POST")).toHaveLength(0);
  });
});


it("未定稿的视频可在草稿区播放，成果区不冒充成品", async () => {
  const video = { kind: "artifact_revision" as const, artifactId:"art-video",revisionId:"video-rev-1",digest:"v1" };
  installStageRoutes({works:[workFixture({id:"work-video",title:"徒步",stage:"video",video:{draft:video}})],
    onRequest:url=>url.endsWith("/revisions/video-rev-1") ? {status:200,body:{...revisionFixture("art-video","video-rev-1",1,""),content:{format:"media",blobId:"file-video",mimeType:"video/mp4",durationMs:3000,width:1280,height:720,sources:[]}}} : null});
  renderAt("/agent/conv-w");
  await waitFor(()=>expect(within(screen.getByRole("region",{name:"草稿与修改"})).getByLabelText("视频预览")).toBeInTheDocument());
  expect(within(screen.getByRole("region",{name:"已确认成果"})).queryByLabelText("视频预览")).toBeNull();
});

it("PC 时间点意见绑定当前准确视频，记录意见不会自动定稿", async () => {
  const video = { kind: "artifact_revision" as const, artifactId: "timed-video", revisionId: "timed-rev-1", digest: "timed" };
  const harness = installStageRoutes({ works: [workFixture({ id: "timed-work", title: "审片意见", stage: "video", video: { draft: video } })],
    onRequest: (url, call) => call.method === "POST" && url.endsWith("/feedback") ? { status: 201, body: { messageId: "feedback-time", disposition: "recorded", replayed: false } }
      : url.endsWith("/revisions/timed-rev-1") ? { status: 200, body: { ...revisionFixture(video.artifactId, video.revisionId, 1, ""),
      content: { format: "media", blobId: "timed-blob", mimeType: "video/mp4", durationMs: 90000 } } } : null });
  renderAt("/agent/conv-w");
  const player = await screen.findByLabelText<HTMLVideoElement>("视频预览");
  act(() => { player.currentTime = 65.2; player.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
  await userEvent.click(screen.getByRole("button", { name: "对此时刻提意见" }));
  expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("[01:05] ");
  await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "转场慢一点");
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
  await screen.findByText("意见已记录。");
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
  expect(harness.calls.find(call => call.url.endsWith("/feedback"))?.body).toMatchObject({ text: "[01:05] 转场慢一点", target: { artifactId: video.artifactId, revisionId: video.revisionId, workId: "timed-work" } });
});

it("Oracle P1-01 已认可视频的历史阅读经过总览和刷新仍可回到准确最新稿定稿", async () => {
  const source = { kind: "artifact_revision" as const, artifactId: "movie", revisionId: "movie-rev-3", digest: "v3" };
  installStageRoutes({ works: [workFixture({ id: "history-work", title: "历史审片", video: { draft: source, approved: source } })] });
  let ui = renderAt("/agent/conv-w");
  await userEvent.click(await screen.findByRole("button", { name: "审阅已确认视频初稿" }));
  await userEvent.click(await screen.findByRole("button", { name: "看上一版" }));
  await within(screen.getByRole("region", { name: "草稿与修改" })).findByText("movie 正文 movie-rev-2");
  await userEvent.click(screen.getByRole("button", { name: "全部作品 1 件" }));
  await userEvent.click(screen.getByRole("button", { name: "审阅历史审片" }));
  expect(screen.getByRole("button", { name: "查看最新稿" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "以这版「视频初稿」定稿并入库" })).toBeDisabled();
  ui.unmount(); ui = renderAt("/agent/conv-w");
  await screen.findByRole("button", { name: "查看最新稿" });
  await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "以这版「视频初稿」定稿并入库" })).toBeEnabled());
  expect(within(screen.getByRole("region", { name: "已确认成果" })).getByText("movie 正文 movie-rev-3")).toBeVisible();
});

it("Oracle P1-01 混合组第四项已确认视频可精确打开并定稿，未读取前不发送", async () => {
  const work = workFixture({ id: "mixed", title: "混合交付", content: {} });
  work.reviewGroups[0]!.items = Array.from({ length: 4 }, (_, index) => {
    const source = { kind: "artifact_revision" as const, artifactId: `mix-${index}`, revisionId: `mix-${index}-rev-1`, digest: `v${index}` };
    return { id: `mix-item-${index}`, label: index === 3 ? "第四项视频" : `文字${index}`, role: index === 3 ? "video" as const : "content" as const,
      required: true, draft: source, approved: source, finalizedSource: null, approvedAt: "2026-01-01T00:00:00Z", confirmationId: `confirm-${index}` };
  });
  const harness = installStageRoutes({ works: [work] });
  renderAt("/agent/conv-w");
  await userEvent.click(await screen.findByRole("button", { name: "审阅已确认第四项视频" }));
  const finalize = await screen.findByRole("button", { name: "以这版「第四项视频」定稿并入库" });
  await waitFor(() => expect(finalize).toBeEnabled());
  await waitFor(() => expect(document.getElementById("review-item-mixed-group-content-mix-item-3")).toHaveFocus());
  await userEvent.click(finalize);
  const command = harness.calls.find(call => call.method === "POST")!.body as MessageInput;
  expect(command.reviewConfirmation).toMatchObject({ workId: "mixed", groupId: "group-content", action: "finalize_video", items: [{ itemId: "mix-item-3", source: { artifactId: "mix-3", revisionId: "mix-3-rev-1" } }] });
});

it("Oracle P2-02 隐藏详情不读取新增事项或提前固定版本，重新打开使用最新稿", async () => {
  const harness = installStageRoutes({ works: [workFixture({ id: "hidden-a", title: "作品甲", content: {} }), workFixture({ id: "shown-b", title: "作品乙", content: {} })] });
  renderAt("/agent/conv-w");
  await screen.findByRole("heading", { name: "作品甲" });
  await userEvent.click(screen.getByRole("button", { name: "全部作品 2 件" }));
  await userEvent.type(screen.getByRole("textbox", { name: "搜索作品和交付内容" }), "作品乙");
  const update = (version: number) => {
    harness.snapshot.works[0] = workFixture({ id: "hidden-a", title: "作品甲", revision: version + 1, content: { draft: {
      kind: "artifact_revision", artifactId: "unseen", revisionId: `unseen-rev-${version}`, digest: `v${version}` } } });
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: `hidden-${version}`, kind: "work.changed", entityId: "hidden-a", entityVersion: version + 1 });
  };
  update(1);
  await waitFor(() => expect(harness.calls.some(call => call.url.endsWith("/works/hidden-a"))).toBe(true));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)); });
  update(2);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 160)); });
  expect(harness.calls.some(call => call.url.includes("/revisions/unseen-rev-"))).toBe(false);
  await userEvent.clear(screen.getByRole("textbox", { name: "搜索作品和交付内容" }));
  await userEvent.click(screen.getByRole("button", { name: "审阅作品甲" }));
  expect(await findCanvasText("unseen 正文 unseen-rev-2")).toBeVisible();
  expect(harness.calls.some(call => call.url.endsWith("/revisions/unseen-rev-1"))).toBe(false);
});

it("Oracle 隐藏审片暂停播放，保留播放位置及稿旁意见", async () => {
  const source = { kind: "artifact_revision" as const, artifactId: "pause-video", revisionId: "pause-rev-1", digest: "v1" };
  installStageRoutes({ works: [workFixture({ id: "pause-work", title: "暂停审片", video: { draft: source } })], onRequest: url => url.endsWith("/revisions/pause-rev-1")
    ? { status: 200, body: { ...revisionFixture(source.artifactId, source.revisionId, 1, ""), content: { format: "media", blobId: "pause-blob", mimeType: "video/mp4", durationMs: 90000 } } } : null });
  renderAt("/agent/conv-w");
  const player = await screen.findByLabelText<HTMLVideoElement>("视频预览");
  let playing = true;
  Object.defineProperty(player, "paused", { configurable: true, get: () => !playing });
  vi.spyOn(player, "pause").mockImplementation(() => { playing = false; });
  player.currentTime = 12;
  await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
  await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "保持这条草稿");
  await userEvent.click(screen.getByRole("button", { name: "全部作品 1 件" }));
  expect(player.paused).toBe(true); expect(player.isConnected).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "审阅暂停审片" }));
  expect(player.currentTime).toBe(12); expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("保持这条草稿");
  playing = true;
  await userEvent.click(screen.getByRole("button", { name: "打开模型配置" }));
  expect(player.paused).toBe(true);
});

it.each([true, false])("Oracle P1-03 片段意见完整恢复并沿用丢失响应的命令（先写文字=%s）", async textFirst => {
  const source = { kind: "artifact_revision" as const, artifactId: "feedback-video", revisionId: "feedback-rev-1", digest: "v1" };
  const run = runFixture("feedback-run", "片段制作", source.artifactId, source.revisionId, [segmentFixture("segment-one", "开场片段", "clip-feedback")]);
  let loseResponse = true;
  const harness = installStageRoutes({ works: [workFixture({ id: "work-1", title: "意见恢复", video: { draft: source } })], onRequest: (url, call) => {
    if (url.endsWith(`/revisions/${source.revisionId}`)) return { status: 200, body: videoRevisionFixture(source.artifactId, source.revisionId, run.id, "video-feedback") };
    if (call.method === "POST" && url.endsWith("/feedback")) {
      if (loseResponse) { loseResponse = false; throw new TypeError("accepted, response lost"); }
      return { status: 201, body: { messageId: "feedback-receipt", disposition: "recorded", replayed: true } };
    }
    return null;
  } });
  harness.snapshot.runs.items = [run];
  let ui = renderAt("/agent/conv-w");
  await screen.findByRole("button", { name: /开场片段/ });
  if (textFirst) {
    await userEvent.click(screen.getByRole("textbox", { name: "意见" }));
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "开场留白再长一点");
  }
  await userEvent.click(screen.getByRole("button", { name: /开场片段/ }));
  if (!textFirst) await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "开场留白再长一点");
  ui.unmount(); ui = renderAt("/agent/conv-w");
  await userEvent.click(await screen.findByRole("textbox", { name: "意见" }));
  expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("开场留白再长一点");
  expect(screen.getByRole("button", { name: "取消针对该片段" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
  await screen.findByRole("alert");
  await userEvent.click(screen.getByRole("button", { name: "记录意见" }));
  await screen.findByText("意见已记录。");
  const posts = harness.calls.filter(call => call.method === "POST" && call.url.endsWith("/feedback"));
  expect(posts).toHaveLength(2);
  expect(posts[1]!.body).toEqual(posts[0]!.body);
  expect(posts[0]!.body).toMatchObject({ text: "开场留白再长一点", target: { artifactId: source.artifactId, revisionId: source.revisionId, workId: "work-1", segment: { runId: run.id, segmentId: "segment-one" } } });
});

it("Oracle P2-06 当前修订读取失败时单项认可和混合组定稿都不可用", async () => {
  const work = workFixture({ id: "guard-work", title: "读取守卫", content: {} });
  work.reviewGroups[0]!.items = ["content", "video"].map((role, index) => ({ id: `guard-${index}`, label: `待审${index}`, role: role as "content" | "video", required: true,
    draft: { kind: "artifact_revision", artifactId: `guard-art-${index}`, revisionId: `guard-rev-${index}`, digest: "v1" }, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }));
  let fail = true;
  const harness = installStageRoutes({ works: [work], onRequest: url => fail && url.includes("/revisions/guard-rev-") ? { status: 503, body: { code: "UNAVAILABLE", message: "读取失败" } } : null });
  renderAt("/agent/conv-w");
  await screen.findAllByText("草稿读取失败。");
  const approve = screen.getByRole("button", { name: /^(?:认可 v\d+ · 待审0|认可「待审0」)$/ });
  expect(approve).toBeDisabled();
  await userEvent.click(approve);
  await userEvent.click(screen.getByRole("button", { name: "审阅待审1" }));
  await screen.findByText("草稿读取失败。");
  const finalize = screen.getByRole("button", { name: "以这版「待审1」定稿并入库" });
  expect(finalize).toBeDisabled();
  await userEvent.click(finalize);
  expect(harness.calls.some(call => call.method === "POST")).toBe(false);
  fail = false;
  for (const retry of screen.getAllByRole("button", { name: "重试读取草稿" })) await userEvent.click(retry);
  await waitFor(() => expect(finalize).toBeEnabled());
  await userEvent.click(screen.getByRole("button", { name: "审阅待审0" }));
  await waitFor(() => expect(screen.getByRole("button", { name: /^(?:认可 v\d+ · 待审0|认可「待审0」)$/ })).toBeEnabled());
});

it.each(["completed", "failed", "stopped"] as const)("Oracle P1-02 历史消息窗口的继续在 %s 后解除忙态，不移动阅读窗口", async state => {
  const source = { kind: "message_text" as const, messageId: "anchor", text: "已确认的文案", author: "assistant" as const };
  const anchor = messageFixture({ id: "anchor", role: "assistant", text: "这是历史阅读位置", createdSequence: 1 });
  const continuing = messageFixture({ id: "later-request", role: "user", requestId: "later", text: "窗口之后的继续请求", state: "queued", createdSequence: 2,
    reviewContext: { workId: "anchor-work", groupId: "group-content", intent: "continue" } });
  const harness = installStageRoutes({ works: [workFixture({ id: "anchor-work", title: "窗口中的作品", content: { draft: source, approved: source } })], messages: [anchor], onRequest: (url, call) => {
    if (url.includes("anchorMessageId=")) return { status: 200, body: { items: [anchor], nextCursor: null, watermark: "anchor" } };
    if (url.endsWith("/messages/later-request")) return { status: 200, body: continuing };
    if (call.method === "POST" && url.endsWith("/messages")) {
      harness.snapshot.messages.items = [anchor, continuing]; harness.snapshot.activeRequestId = "later";
      return { status: 202, body: { requestId: "later", messageId: "later-request", state: "queued", replayed: false, runId: null } };
    }
    return null;
  } });
  renderAt("/agent/conv-w?anchor=anchor");
  await userEvent.click(await screen.findByRole("button", { name: "用这版脚本继续制作" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "用这版脚本继续制作" })).toBeNull());
  expect(await screen.findByText("已加入队列，等待前面的请求完成。")).toBeInTheDocument();
  continuing.state = state; continuing.revision = 2; harness.snapshot.activeRequestId = null;
  FakeEventSource.instances.find(item => !item.closed)!.emit("business", { eventId: `finish-${state}`, kind: "message.changed", entityId: continuing.id, entityVersion: 2 });
  await waitFor(() => expect(screen.getByRole("button", { name: "用这版脚本继续制作" })).toBeEnabled());
  expect(screen.getByText("这是历史阅读位置")).toBeVisible();
  expect(screen.queryByText("窗口之后的继续请求")).toBeNull();
  expect(screen.getByRole("button", { name: "回到最新消息" })).toBeVisible();
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
});

it.each([true, false])("Flow 原片从制作记录按准确修订只读播放和下载，保留正式审阅入口（末镜已绑定=%s）", async bound => {
  const first = { artifactId: "shot-a", revisionId: "shot-a-rev-1" };
  const second = { artifactId: "shot-b", revisionId: "shot-b-rev-1" };
  const run = runFixture("flow-run", "海上日出", first.artifactId, first.revisionId, []);
  const proposal = proposalFixture("proposal-flow-run", run.title, run.workId);
  const shot = (operationId: string): Proposal["spec"]["operations"][number] => ({
    operationId, kind: "video", outputSlot: operationId, inputs: [{ kind: "text", text: "海上日出" }],
    model: { ...BOOTSTRAP.models[0]!.binding, providerId: "flow-browser", modelId: "omni-flash-1.2" },
    parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
    maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "estimate",
  });
  proposal.state = "accepted";
  proposal.acceptedRunId = run.id;
  proposal.spec = {
    type: "paid_production", workId: run.workId, title: run.title, purpose: "production", scope: "目标 20 秒",
    inputSources: [], reviewInputs: [], requestSource: { requestId: "req", messageId: "msg" },
    operations: [shot("a"), shot("b")], finalOutput: { operationId: "b", outputSlot: "b" }, maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  run.outputRevisions = [second, first];
  run.operations = proposal.spec.operations.map(({ operationId }) => ({
    operationId, kind: "video", state: "succeeded", usage: { externalUnit: "flow_video_credits", mediaDurationMs: 15000 },
    media: { format: "media", blobId: `blob-${operationId}`, mimeType: "video/mp4", durationMs: 15000 },
  }));
  const other = { artifactId: "other", revisionId: "other-rev-1" };
  const harness = installStageRoutes({
    messages: [messageFixture({ id: "flow-done", role: "system_notice", kind: "notice", text: "海上日出已完成。",
      references: { artifacts: run.outputRevisions, runIds: [run.id], materialBatchIds: [], proposalIds: [] } })],
    works: [workFixture({ id: run.workId, title: run.title, video: { draft: { kind: "artifact_revision", ...(bound ? second : other), digest: "v1" } } })],
    artifacts: [artifactFixture(first.artifactId, "视频片段 1", "shot-a-rev-2", 2, "video"),
      artifactFixture(second.artifactId, run.title, second.revisionId, 1, "video")],
    proposals: bound ? [proposal] : [],
    onRequest: url => {
      if (url.endsWith(`/proposals/${proposal.id}`)) return { status: 503, body: { code: "UNAVAILABLE", message: "提案暂不可读" } };
      if (url.endsWith(`/runs/${run.id}`)) return { status: 200, body: run };
      for (const [index, ref] of [first, second].entries()) {
        if (url.endsWith(`/revisions/${ref.revisionId}`)) return { status: 200, body: {
          ...revisionFixture(ref.artifactId, ref.revisionId, 1, ""), runId: run.id, content: run.operations[index]!.media,
        } };
      }
      if (url.endsWith("/revisions/shot-a-rev-2")) return { status: 200, body: videoRevisionFixture(first.artifactId, "shot-a-rev-2", run.id, "blob-a") };
      return null;
    },
  });
  harness.snapshot.runs.items = [run];
  renderAt("/agent/conv-w");
  for (const number of [1, 2]) {
    await userEvent.click(await screen.findByRole("button", { name: "制作记录 · 1" }));
    await userEvent.click(await screen.findByRole("button", { name: `查看原片 ${number}` }));
    if (bound && number === 2) {
      expect(await screen.findByRole("button", { name: "以这版「视频初稿」定稿并入库" })).toBeEnabled();
      continue;
    }
    const preview = document.querySelector(".agent-paper") as HTMLElement;
    const src = `/api/agent/v1/blobs/blob-${number === 1 ? "a" : "b"}/content`;
    const notice = document.querySelector('[data-message-id="flow-done"]');
    expect(notice).not.toHaveTextContent("成片");
    expect(notice).toHaveTextContent(/原片 2 · v1.*原片 1 · v1/);
    expect(document.querySelector(".agent-artifact-tabs")).not.toHaveTextContent("成片");
    expect(within(preview).getByLabelText("视频预览")).toHaveAttribute("src", src);
    expect(within(preview).getByLabelText("视频预览")).toHaveAttribute("controls");
    expect(preview).not.toHaveTextContent(/未定位审阅事项|未能唯一定位|成片|定稿并入库|提意见|只记录意见/);
    expect(preview).toHaveTextContent(`原片 ${number}`);
    expect(preview).toHaveTextContent(/只读/);
    expect(preview).toHaveTextContent(/对话.*剪.*合并/);
    const download = within(preview).getByRole("link", { name: /下载/ });
    expect(download).toHaveAttribute("href", `${src}?download=1`);
    expect(download).toHaveAttribute("download");
    if (number === 1) {
      await userEvent.click(within(preview).getByText("视频 v1"));
      await userEvent.click(within(preview).getByRole("button", { name: "查看最新 v2" }));
      expect(await screen.findByText("未定位审阅事项 · 只读")).toBeVisible();
    }
  }
  expect(harness.calls.some(call => call.method === "POST")).toBe(false);
});

it("Oracle P1-04 未定位的历史视频保持只读，不挂到最后一个视频事项", async () => {
  const work = workFixture({ id: "work-1", title: "多视频事项", video: { draft: { kind: "artifact_revision", artifactId: "current-one", revisionId: "current-one-rev-1", digest: "v1" } } });
  work.reviewGroups.push({ id: "second-group", title: "另一个视频", revision: 1, nextIntent: null, items: [{ ...work.reviewGroups[0]!.items[0]!, id: "second-video", label: "另一视频事项",
    draft: { kind: "artifact_revision", artifactId: "current-two", revisionId: "current-two-rev-1", digest: "v1" } }] });
  const harness = installStageRoutes({ works: [work], artifacts: [artifactFixture("orphan-video", "历史输出", "orphan-video-rev-1", 1, "video", "work-1")], messages: [messageFixture({ id: "old-output", role: "assistant", text: "早先的第一项视频", references: { artifacts: [{ artifactId: "orphan-video", revisionId: "orphan-video-rev-1" }], proposalIds: [], runIds: [], materialBatchIds: [] } })] });
  renderAt("/agent/conv-w");
  const row = (await screen.findByText("早先的第一项视频")).closest("[data-message-id]") as HTMLElement;
  await userEvent.click(within(row).getByRole("button", { name: /历史输出/ }));
  expect(await screen.findByText("未能唯一定位这版视频的审阅事项，当前仅供查看。请从作品中选择要讨论的事项。")).toBeVisible();
  expect(screen.queryByRole("button", { name: /定稿并入库/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "只记录意见" })).toBeNull();
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
});

it("Oracle P2-04 刷新恢复旧制作记录可重试，离开后迟到响应不抢回视图", async () => {
  const run = runFixture("old-audit-run", "以前的制作", "old-audit-video", "old-audit-video-rev-1", []);
  let fail = true, delay = false, resolve!: (value: RouteResult) => void;
  installStageRoutes({ works: [workFixture({ id: "work-1", title: "当前作品", content: {} })], onRequest: url => {
    if (url.endsWith(`/runs/${run.id}`)) return fail ? { status: 503, body: { code: "UNAVAILABLE", message: "暂时读不到" } }
      : delay ? new Promise<RouteResult>(done => { resolve = done; }) : { status: 200, body: run };
    if (url.endsWith(`/proposals/proposal-${run.id}`)) return { status: 200, body: proposalFixture(`proposal-${run.id}`, "以前的提案", "work-1") };
    return null;
  } });
  const restore = () => saveReadingView("conv-w", { entry: "run", workId: "work-1", runId: run.id, artifactId: null, revisionId: null, batchId: null });
  restore(); let ui = renderAt("/agent/conv-w");
  const retry = await screen.findByRole("button", { name: "重试读取制作记录" }); fail = false;
  await userEvent.click(retry);
  await screen.findByText("以前的制作");
  ui.unmount(); delay = true; restore(); ui = renderAt("/agent/conv-w");
  await screen.findByText("正在恢复制作记录…");
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  await userEvent.click(screen.getByRole("button", { name: "回到作品" }));
  await act(async () => resolve({ status: 200, body: run }));
  expect(screen.queryByRole("heading", { name: "制作记录" })).toBeNull();
  expect(screen.getByRole("heading", { name: "当前作品" })).toBeVisible();
});

it("Oracle P2-05 作品中心可直接打开旧提案并翻页，不依赖历史聊天引用", async () => {
  const source = { kind: "artifact_revision" as const, artifactId: "bound-script", revisionId: "bound-script-rev-1", digest: "v1" };
  const harness = installStageRoutes({ works: [workFixture({ id: "work-1", title: "作品", content: { draft: source } })], artifacts: [artifactFixture(source.artifactId, "绑定文稿", source.revisionId, 1)],
    proposals: [proposalFixture("old-proposal-1", "第一份制作提案", "work-1")], onRequest: url => url.includes("/proposals?cursor=")
      ? { status: 200, body: { items: [proposalFixture("old-proposal-2", "第二份制作提案", "work-1")], nextCursor: null, watermark: "p2" } } : null });
  harness.snapshot.proposals.nextCursor = "next-proposal";
  renderAt("/agent/conv-w");
  await userEvent.click(await screen.findByText("制作提案 · 1"));
  expect(await screen.findByText("第一份制作提案")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "更多提案" }));
  expect(await screen.findByText("第二份制作提案")).toBeVisible();
  expect(harness.calls.some(call => call.method === "POST")).toBe(false);
});

it("F2 作品库显示服务端提供的冻结旁白，历史方案不替代它并返回各自原消息", async () => {
  const lines = ["雨停之前，先喝一杯咖啡。", "窗外下雨，杯里回暖。"];
  const entries: LibraryVideo[] = ["初版", "换词版"].map((label, index) => ({
    video: { artifactId: `video-${index}`, revisionId: `video-rev-${index}` }, workId: "work-1", conversationId: "conv-w",
    title: `雨窗${label}`, finalizedAt: "2026-01-01T00:00:00.000Z", plan: { artifactId: "plan", revisionId: "plan-rev-2" },
    content: null, originMessageId: `origin-${index}`, narrationText: lines[index]!,
    project: null, projectFiles: [], materials: [], reviewSources: [], provenanceStatus: "not_recorded",
  }));
  const harness = installStageRoutes({ onRequest: url => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: entries, nextCursor: null } };
    const index = entries.findIndex(entry => url.endsWith(`/revisions/${entry.video.revisionId}`));
    if (index >= 0) {
      const entry = entries[index]!;
      return { status: 200, body: videoRevisionFixture(entry.video.artifactId, entry.video.revisionId, `run-${index}`, `output-${index}`) };
    }
    if (url.endsWith("/revisions/plan-rev-2")) return { status: 200, body: revisionFixture("plan", "plan-rev-2", 2, `旧方案记录：${lines[0]}`) };
    if (url.includes("messages?anchorMessageId=")) return { status: 200, body: {
      items: [messageFixture({ id: url.endsWith("origin-1") ? "origin-1" : "origin-0", role: "assistant", text: url.endsWith("origin-1") ? "换词版原始成片消息" : "初版原始成片消息" })], nextCursor: null, watermark: "wm-anchor",
    } };
    return null;
  } });
  renderAt("/agent/conv-w?page=library");
  for (const index of [1, 0]) {
    if (index === 0) await userEvent.click(screen.getByRole("button", { name: "打开作品库" }));
    await userEvent.click(await screen.findByRole("button", { name: new RegExp(entries[index]!.title) }));
    await screen.findByLabelText("定稿视频");
    await userEvent.click(screen.getByText("采用的画面与声音方案"));
    const actual = (await screen.findByText("本次制作旁白")).parentElement!;
    expect(within(actual).getByText(lines[index]!)).toBeInTheDocument();
    expect(within(actual).queryByText(lines[1 - index]!)).toBeNull();
    expect(screen.getByText(`旧方案记录：${lines[0]}`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "回到来源对话" }));
    expect(await screen.findByText(index === 1 ? "换词版原始成片消息" : "初版原始成片消息")).toBeInTheDocument();
    expect(harness.calls.some(call => call.url.endsWith(`messages?anchorMessageId=origin-${index}`))).toBe(true);
  }
  expect(harness.calls.filter(call => /\/(runs|proposals)\//.test(call.url))).toHaveLength(0);
});

it("作品库声音与署名绑定定稿 revision，沿冻结方案与原消息读取", async () => {
  const entry: LibraryVideo = {
    video: { artifactId: "final-video", revisionId: "video-frozen-r1" }, workId: "work-1", conversationId: "conv-w",
    title: "混音定稿", finalizedAt: "2026-01-01T00:00:00Z", plan: { artifactId: "plan", revisionId: "plan-frozen-r2" },
    content: { kind: "message_text", messageId: "approved-script", author: "assistant", text: "这版采用的脚本。" },
    originMessageId: "frozen-origin", narrationText: MUSIC_SOUND_SUMMARY.narration!.text, audioSummary: MUSIC_SOUND_SUMMARY,
    project: null, projectFiles: [], materials: [], reviewSources: [], provenanceStatus: "not_recorded",
  };
  const harness = installStageRoutes({ onRequest: url => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: [entry], nextCursor: null } };
    if (url.endsWith("/revisions/video-frozen-r1")) return { status: 200, body: videoRevisionFixture("final-video", "video-frozen-r1", "frozen-run", "frozen-output") };
    if (url.endsWith("/revisions/plan-frozen-r2")) return { status: 200, body: revisionFixture("plan", "plan-frozen-r2", 2, "这份方案冻结采用旧画面，音乐以本次制作记录为准。") };
    if (url.endsWith("messages?anchorMessageId=frozen-origin")) return { status: 200, body: { items: [messageFixture({ id: "frozen-origin", role: "assistant", text: "这份混音初稿的原消息。" })], nextCursor: null, watermark: "wm-origin" } };
    return null;
  } });
  renderAt("/agent/conv-w?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /混音定稿/ }));
  expect(await screen.findByLabelText("定稿视频")).toHaveAttribute("src", "/api/agent/v1/blobs/frozen-output/content");
  const actual = screen.getByRole("region", { name: "定稿视频的声音" });
  expect(within(actual).getByText("雨停主题曲")).toBeVisible();
  expect(within(actual).getByRole("link", { name: "原素材" })).toHaveAttribute("href", "https://freetouse.com/music/frozen-track");
  expect(within(actual).getByRole("textbox", { name: "发布署名" })).toHaveValue(MUSIC_SOUND_SUMMARY.music!.source!.attributionText);
  expect(within(actual).getByText("配音原文：独立配音 L2。")).toBeVisible();
  await userEvent.click(screen.getByText("采用的画面与声音方案"));
  expect(await screen.findByText("这份方案冻结采用旧画面，音乐以本次制作记录为准。")).toBeVisible();
  expect(screen.queryByText("本次制作旁白")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "回到来源对话" }));
  expect(await screen.findByText("这份混音初稿的原消息。")).toBeInTheDocument();
  expect(harness.calls.some(call => call.url.endsWith("/artifacts/plan/revisions/plan-frozen-r2"))).toBe(true);
  expect(harness.calls.filter(call => /\/(runs|proposals)\//.test(call.url))).toHaveLength(0);
});

it("F2 作品库未知音频不从旧方案猜测实际旁白", async () => {
  const entry: LibraryVideo = { video: { artifactId: "video", revisionId: "video-rev-1" }, workId: "work-1", conversationId: "conv-w",
    title: "现成音频成片", finalizedAt: "2026-01-01T00:00:00.000Z", plan: { artifactId: "plan", revisionId: "plan-rev-1" }, content: null, originMessageId: null, narrationText: null,
    project: null, projectFiles: [], materials: [], reviewSources: [], provenanceStatus: "not_recorded" };
  installStageRoutes({ onRequest: url => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: [entry], nextCursor: null } };
    if (url.endsWith("/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("video", "video-rev-1", "run-audio", "output") };
    if (url.endsWith("/revisions/plan-rev-1")) return { status: 200, body: revisionFixture("plan", "plan-rev-1", 1, "旧方案写了台词，不能当作现成音频的逐字证据。") };
    return null;
  } });
  renderAt("/agent/conv-w?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /现成音频成片/ }));
  await userEvent.click(screen.getByText("采用的画面与声音方案"));
  expect(await screen.findByText("这次制作没有可核对的逐字旁白记录。")).toBeInTheDocument();
  expect(screen.queryByText("本次制作旁白")).toBeNull();
});

// R5/A08：新组模型的定稿来源冻结在 reviewSources（服务端已证 recorded 且非空、legacy plan/content 为 null）。
// 库详情须逐项展示这些认可依据，读取失败如实报错，不再把“已记录”显示成“未记录”。
it("R5 库详情展示冻结的制作依据：认可修订逐项可读、消息原文直显，legacy 区块保留", async () => {
  const entry: LibraryVideo = {
    video: { artifactId: "video", revisionId: "video-rev-1" }, workId: "work-1", conversationId: "conv-w",
    title: "正式成片", finalizedAt: "2026-01-01T00:00:00.000Z", plan: null, content: null, originMessageId: null, narrationText: null,
    project: null, projectFiles: [], materials: [], provenanceStatus: "recorded",
    reviewSources: [
      { groupId: "grp-basis", itemId: "item-basis", confirmationId: "conf-basis",
        source: { kind: "artifact_revision", artifactId: "art-basis", revisionId: "rev-basis-2", digest: "sha256:rev-basis-2" } },
      { groupId: "grp-brief", itemId: "item-brief", confirmationId: "conf-brief",
        source: { kind: "message_text", messageId: "msg-brief", author: "user", text: "要突出雨停后的天桥。" } },
    ],
  };
  const harness = installStageRoutes({ onRequest: url => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: [entry], nextCursor: null } };
    if (url.endsWith("/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("video", "video-rev-1", "run-final", "final-output") };
    if (url.endsWith("/artifacts/art-basis/revisions/rev-basis-2")) return { status: 200, body: revisionFixture("art-basis", "rev-basis-2", 2, "雨停之前，先走一遍天桥。") };
    return null;
  } });
  renderAt("/agent/conv-w?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /正式成片/ }));
  await expect(await screen.findByLabelText("定稿视频")).toBeTruthy();
  // legacy 区块仍在，且如实标未记录（这类定稿没有付费方案链）。
  expect(screen.getByText("采用的文稿 · 未记录")).toBeInTheDocument();
  expect(screen.getByText("采用的画面与声音方案 · 未记录")).toBeInTheDocument();
  await userEvent.click(screen.getByText("本次制作依据"));
  expect(await screen.findByText("依据 1 · 已认可 · v2")).toBeInTheDocument();
  expect(await screen.findByText("雨停之前，先走一遍天桥。")).toBeInTheDocument();
  expect(screen.getByText("依据 2 · 已认可 · 来自用户消息")).toBeInTheDocument();
  expect(screen.getByText("要突出雨停后的天桥。")).toBeInTheDocument();
  expect(screen.queryByText("这条定稿没有记录制作依据。")).toBeNull();
  expect(harness.calls.filter(call => call.url.endsWith("/artifacts/art-basis/revisions/rev-basis-2"))).toHaveLength(1);
  expect(harness.calls.some(call => call.url.endsWith("/artifacts/art-basis"))).toBe(false);
  expect(harness.calls.some(call => call.method === "POST")).toBe(false);
});

it("R5 库详情依据空态区分：未记录与无必选依据不互相冒充", async () => {
  const entries: LibraryVideo[] = [
    { video: { artifactId: "video-a", revisionId: "video-rev-a" }, workId: "work-1", conversationId: "conv-w",
      title: "旧阶段定稿", finalizedAt: "2026-01-01T00:00:00.000Z", plan: null, content: null, originMessageId: null, narrationText: null,
      project: null, projectFiles: [], materials: [], reviewSources: [], provenanceStatus: "not_recorded" },
    { video: { artifactId: "video-b", revisionId: "video-rev-b" }, workId: "work-1", conversationId: "conv-w",
      title: "无必选依据定稿", finalizedAt: "2026-01-02T00:00:00.000Z", plan: null, content: null, originMessageId: null, narrationText: null,
      project: null, projectFiles: [], materials: [], reviewSources: [], provenanceStatus: "recorded" },
  ];
  installStageRoutes({ onRequest: url => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: entries, nextCursor: null } };
    if (url.endsWith("/revisions/video-rev-a")) return { status: 200, body: videoRevisionFixture("video-a", "video-rev-a", "run-a", "out-a") };
    if (url.endsWith("/revisions/video-rev-b")) return { status: 200, body: videoRevisionFixture("video-b", "video-rev-b", "run-b", "out-b") };
    return null;
  } });
  renderAt("/agent/conv-w?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /旧阶段定稿/ }));
  await expect(await screen.findByLabelText("定稿视频")).toBeTruthy();
  expect(screen.getByText("本次制作依据 · 未记录")).toBeInTheDocument();
  await userEvent.click(screen.getByText("本次制作依据 · 未记录"));
  expect(await screen.findByText("这条定稿没有记录制作依据。")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "返回作品库" }));
  await userEvent.click(await screen.findByRole("button", { name: /无必选依据定稿/ }));
  await expect(await screen.findByLabelText("定稿视频")).toBeTruthy();
  const summary = screen.getByText("本次制作依据");
  expect(summary.textContent).toBe("本次制作依据");
  await userEvent.click(summary);
  expect(await screen.findByText("这次制作没有需要逐项认可的制作依据。")).toBeInTheDocument();
  expect(screen.queryByText("这条定稿没有记录制作依据。")).toBeNull();
});

it("R5 库详情依据读取失败如实报错，不显示成未记录", async () => {
  const entry: LibraryVideo = {
    video: { artifactId: "video", revisionId: "video-rev-1" }, workId: "work-1", conversationId: "conv-w",
    title: "依据读取失败定稿", finalizedAt: "2026-01-01T00:00:00.000Z", plan: null, content: null, originMessageId: null, narrationText: null,
    project: null, projectFiles: [], materials: [], provenanceStatus: "recorded",
    reviewSources: [{ groupId: "grp-basis", itemId: "item-basis", confirmationId: "conf-basis",
      source: { kind: "artifact_revision", artifactId: "art-basis", revisionId: "rev-basis-2", digest: "sha256:rev-basis-2" } }],
  };
  installStageRoutes({ onRequest: url => {
    if (url.endsWith("/library/videos")) return { status: 200, body: { items: [entry], nextCursor: null } };
    if (url.endsWith("/revisions/video-rev-1")) return { status: 200, body: videoRevisionFixture("video", "video-rev-1", "run-final", "final-output") };
    if (url.endsWith("/artifacts/art-basis/revisions/rev-basis-2")) return { status: 500, body: { error: "READ_FAILED" } };
    return null;
  } });
  renderAt("/agent/conv-w?page=library");
  await userEvent.click(await screen.findByRole("button", { name: /依据读取失败定稿/ }));
  await expect(await screen.findByLabelText("定稿视频")).toBeTruthy();
  await userEvent.click(screen.getByText("本次制作依据"));
  expect(await screen.findByRole("alert")).toHaveTextContent("这条制作依据读取失败。");
  expect(screen.queryByText("这条定稿没有记录制作依据。")).toBeNull();
});

it("稳定画布：双击认可只记录一次，保留播放器与意见，成片认可后仅保留定稿主操作", async () => {
  const source: ContentSource = { kind: "artifact_revision", artifactId: "stable-video", revisionId: "stable-v3", digest: "v3" };
  const work = workFixture({ id: "stable-work", title: "稳定审片", stage: "video", video: { draft: source } });
  const harness = installStageRoutes({ works: [work, workFixture({ id: "other-stable-work", title: "另一件作品" })], onRequest: (url, call) => {
    if (url.endsWith("/revisions/stable-v3")) return { status: 200, body: { ...videoRevisionFixture("stable-video", "stable-v3", "unused-run", "stable-file"), runId: null } };
    if (call.method === "POST" && url.endsWith("/messages") && (call.body as MessageInput).reviewConfirmation) {
      harness.snapshot.works[0] = { ...work, revision: 2, reviewGroups: work.reviewGroups.map(group => ({ ...group, items: group.items.map(item => ({ ...item, approved: item.draft, confirmationId: "stable-approved" })) })) };
    }
    return null;
  } });
  renderAt("/agent/conv-w");
  const video = await within(await screen.findByRole("region", { name: "草稿与修改" })).findByLabelText("视频预览") as HTMLVideoElement;
  video.currentTime = 1.25;
  await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "这句留着，稍后再讨论");
  await userEvent.dblClick(screen.getByRole("button", { name: /^(?:认可 v\d+ · 视频初稿|认可「视频初稿」)$/ }));
  const finalize = await screen.findByRole("button", { name: /以 v1 定稿并入库/ });
  expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
  expect(document.querySelector(".agent-approval-plate")).toBeNull();
  await waitFor(() => expect(finalize).toBeEnabled());
  expect(canvas().getByLabelText("视频预览")).toBe(video);
  expect(video.currentTime).toBe(1.25);
  expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("这句留着，稍后再讨论");
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
  expect(within(screen.getByRole("region", { name: "未确认" })).getByText("暂无待确认内容")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "已确认成果" })).getByRole("button", { name: "审阅已确认视频初稿" })).toBeVisible();
  await userEvent.click(finalize);
  const commands = harness.calls.filter(call => call.method === "POST").map(call => call.body as MessageInput);
  expect(commands).toHaveLength(2);
  expect(commands[1]!.reviewConfirmation).toMatchObject({ workId: work.id, groupId: "group-video", action: "finalize_video" });
  expect(commands[1]!.text).not.toContain("这句留着");
  fireEvent.timeUpdate(video);
  await switchWork("另一件作品");
  await switchWork("稳定审片");
  const returned = await canvas().findByLabelText("视频预览") as HTMLVideoElement;
  Object.defineProperty(returned, "duration", { value: 3, configurable: true });
  fireEvent.loadedMetadata(returned);
  expect(returned.currentTime).toBe(1.25);
});

it("此前认可的聊天原文按准确来源打开，刷新仍保留旧版且不会认可当前新稿", async () => {
  const current: ContentSource = { kind: "message_text", messageId: "current-source", text: "目前的第三版原文", author: "assistant" };
  const prior: ContentSource = { kind: "message_text", messageId: "prior-source", text: "此前实际认可的原文", author: "user" };
  const work = workFixture({ id: "history-work", title: "原文审阅", content: { draft: current, approved: current, confirmationId: "current-approved" } });
  const harness = installStageRoutes({ works: [work], onRequest: (url, call) => call.method === "GET" && url.endsWith("/approvals") ? { status: 200, body: { items: [
    { confirmationId: "current-approved", source: current, revisionNumber: null, action: "approve", approvedAt: "2026-11-17T00:00:00.000Z" },
    { confirmationId: "prior-approved", source: prior, revisionNumber: null, action: "approve", approvedAt: "2026-11-16T00:00:00.000Z" },
  ], nextCursor: null } } : null });
  const first = renderAt("/agent/conv-w");
  await findCanvasText(current.text);
  await userEvent.click(screen.getByText("此前认可记录"));
  await userEvent.click(await screen.findByRole("button", { name: /此前认可 聊天原文/ }));
  expect(await findCanvasText(prior.text)).toBeVisible();
  expect(canvas().queryByText(current.text)).toBeNull();
  expect(screen.queryByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ })).toBeNull();
  first.unmount(); renderAt("/agent/conv-w");
  expect(await findCanvasText(prior.text)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "查看最新稿" }));
  expect(await findCanvasText(current.text)).toBeVisible();
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
});

it("同版本的较早认可保留；历史上一版始终沿所读产物读取", async () => {
  const current: ContentSource = { kind: "artifact_revision", artifactId: "new-video", revisionId: "new-video-rev-2", digest: "new-v2" };
  const prior: ContentSource = { kind: "artifact_revision", artifactId: "old-video", revisionId: "old-video-rev-2", digest: "old-v2" };
  const work = workFixture({ id: "history-video", title: "跨产物历史", stage: "video", video: { draft: current, approved: current, finalizedSource: current, confirmationId: "finalized-current" } });
  const harness = installStageRoutes({ works: [work], onRequest: (url, call) => call.method === "GET" && url.endsWith("/approvals") ? { status: 200, body: { items: [
    { confirmationId: "finalized-current", source: current, revisionNumber: 2, action: "finalize_video", approvedAt: "2026-11-17T00:00:00.000Z" },
    { confirmationId: "approved-current", source: current, revisionNumber: 2, action: "approve", approvedAt: "2026-11-16T00:00:00.000Z" },
    { confirmationId: "approved-prior", source: prior, revisionNumber: 2, action: "approve", approvedAt: "2026-11-15T00:00:00.000Z" },
  ], nextCursor: null } } : null });
  renderAt("/agent/conv-w");
  await findCanvasText("new-video 正文 new-video-rev-2");
  await userEvent.click(screen.getByText("此前认可记录"));
  const entries = await screen.findAllByRole("button", { name: /此前认可 v2/ });
  expect(entries).toHaveLength(2);
  await userEvent.click(entries[1]!);
  await findCanvasText("old-video 正文 old-video-rev-2");
  await userEvent.click(screen.getByRole("button", { name: "看上一版" }));
  await findCanvasText("old-video 正文 old-video-rev-1");
  expect(harness.calls.some(call => call.url.endsWith("/artifacts/new-video/revisions/old-video-rev-1"))).toBe(false);
});

it("双击认可不会跨到另一个待审事项，须单独点击审阅下一项", async () => {
  const source: ContentSource = { kind: "message_text", messageId: "first-item", text: "先查看这一项", author: "assistant" };
  const work = workFixture({ id: "two-items", title: "两个事项", content: { draft: source } });
  const item = work.reviewGroups[0]!.items[0]!;
  work.reviewGroups[0]!.items.push({ ...item, id: "second-item", label: "第二项", draft: { ...source, messageId: "second-source", text: "需要单独查看的另一项" } });
  const harness = installStageRoutes({ works: [work], onRequest: (url, call) => {
    if (call.method === "POST" && url.endsWith("/messages")) harness.snapshot.works[0] = { ...work, revision: 2, reviewGroups: [{ ...work.reviewGroups[0]!, items: [{ ...item, approved: source }, work.reviewGroups[0]!.items[1]!] }] };
    return null;
  } });
  renderAt("/agent/conv-w");
  await findCanvasText(source.text);
  await userEvent.dblClick(screen.getByRole("button", { name: /^(?:认可 v\d+ · 内容草稿|认可「内容草稿」)$/ }));
  const next = await screen.findByRole("button", { name: "审阅下一项" });
  await waitFor(() => expect(next).toBeEnabled());
  expect(canvas().getByText(source.text)).toBeVisible();
  expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
  await userEvent.click(next);
  expect(await findCanvasText("需要单独查看的另一项")).toBeVisible();
});

it("P1-8 回归：针对片段写完意见再点『对此时刻提意见』保留原意见文字并追加时间码", async () => {
  const video = { kind: "artifact_revision" as const, artifactId: "seg-video", revisionId: "seg-rev-1", digest: "seg-v1" };
  const run = runFixture("run-seg", "分镜成片", video.artifactId, video.revisionId, [
    segmentFixture("s1", "第一镜开场", null, "succeeded"),
  ]);
  const harness = installStageRoutes({
    works: [workFixture({ id: "seg-work", title: "片段意见保留", stage: "video", video: { draft: video } })],
    onRequest: url => url.endsWith("/revisions/seg-rev-1")
      ? { status: 200, body: { ...videoRevisionFixture(video.artifactId, video.revisionId, run.id, "seg-blob-1") } } : null,
  });
  harness.snapshot.runs.items = [run];
  renderAt("/agent/conv-w");
  const player = await screen.findByLabelText<HTMLVideoElement>("视频预览");
  await userEvent.click(screen.getByText(/声音与片段/));
  await userEvent.click(await screen.findByRole("button", { name: /第一镜开场/ }));
  const textarea = screen.getByRole("textbox", { name: "意见" });
  await userEvent.type(textarea, "开场镜头曝光偏暗");
  act(() => { player.currentTime = 12; player.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
  await userEvent.click(screen.getByRole("button", { name: "对此时刻提意见" }));
  expect(textarea).toHaveValue("开场镜头曝光偏暗\n\n[00:12] ");
});

it("P2-6 回归：收起单个素材批次不会联动关闭外层『会话参考素材』折叠区", async () => {
  const work = workFixture({ id: "mat-work", title: "参考素材折叠", content: { draft: { kind: "message_text", messageId: "m1", text: "正文", author: "assistant" } } });
  const batch = batchFixture("batch-outer-1", "海边灯塔", []);
  installStageRoutes({
    works: [work],
    materialBatches: [batchIndexFixture("batch-outer-1", "海边灯塔", "video", 0)],
    batchDetails: { "batch-outer-1": batch },
  });
  renderAt("/agent/conv-w");
  const outerSummary = await screen.findByText("会话参考素材");
  const outerDetails = outerSummary.closest("details")!;
  await userEvent.click(outerSummary);
  expect(outerDetails.open).toBe(true);
  const innerSummary = screen.getByText("海边灯塔");
  await userEvent.click(innerSummary);
  await screen.findByText("这次搜索没有结果，批次仍保留在这里。");
  // 收起内层批次后，外层「会话参考素材」仍保持展开
  await userEvent.click(innerSummary);
  expect(outerDetails.open).toBe(true);
});

describe("审阅认可与后续动作收敛回归", () => {
  it("同作品制作运行中时顶部单一已认可、底部不并列继续且显示真实状态与查看制作记录；同名另一空闲作品不受误伤", async () => {
    const sourceA: ContentSource = { kind: "artifact_revision", artifactId: "art-a", revisionId: "art-a-rev-2", digest: "sha256:a2" };
    const sourceB: ContentSource = { kind: "artifact_revision", artifactId: "art-b", revisionId: "art-b-rev-2", digest: "sha256:b2" };
    const workA = workFixture({
      id: "work-same-a",
      title: "同名导览",
      stage: "content",
      content: { draft: sourceA, approved: sourceA, confirmationId: "conf-a", approvedAt: "2026-01-01T00:00:00.000Z" },
    });
    const workB = workFixture({
      id: "work-same-b",
      title: "同名导览",
      stage: "content",
      content: { draft: sourceB, approved: sourceB, confirmationId: "conf-b", approvedAt: "2026-01-01T00:00:00.000Z" },
    });
    const activeRun: Run = {
      ...runFixture("run-live-a", "画面制作", "art-v", "art-v-rev-1", [], "running"),
      workId: workA.id,
      outputRevisions: [],
      operations: [{ operationId: "op-v1", kind: "video", state: "running", media: null }],
    };
    const harness = installStageRoutes({
      works: [workA, workB],
      artifacts: [
        artifactFixture("art-a", "导览脚本 A", "art-a-rev-2", 2, "script", workA.id),
        artifactFixture("art-b", "导览脚本 B", "art-b-rev-2", 2, "script", workB.id),
      ],
      onRequest: url => url.endsWith(`/runs/${activeRun.id}`) ? { status: 200, body: activeRun } : null,
    });
    harness.snapshot.runs.items = [activeRun];
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-2");

    // 单一认可标识只在头部，底部不重复显示 v2 已认可，也不出现任何继续派发按钮。
    const header = document.querySelector(".agent-review-item > header") as HTMLElement;
    expect(within(header).getByText("已认可")).toBeInTheDocument();
    const actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(actionBar.querySelector(".agent-approval-plate")).toBeNull();
    expect(within(actionBar).queryByText(/已认可/)).toBeNull();
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(within(actionBar).getByText("正在生成视频")).toBeInTheDocument();
    const viewRunButton = within(actionBar).getByRole("button", { name: "查看制作记录" });
    await userEvent.click(viewRunButton);
    await screen.findByRole("heading", { name: "制作记录" });
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);

    // 返回作品并按精确 ID 切到同名作品 B：不受 A 运行态误伤，可正常主动衔接。
    await userEvent.click(screen.getByRole("button", { name: "回到作品" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "切换作品" }), workB.id);
    await findCanvasText("art-b 正文 art-b-rev-2");
    const continueB = await screen.findByRole("button", { name: "用这版脚本继续制作" });
    expect(continueB).toBeEnabled();
    await userEvent.click(continueB);
    const post = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as MessageInput;
    expect(post.reviewContext).toEqual({
      workId: workB.id, groupId: "group-content", intent: "continue", itemId: "item-content", source: sourceB,
    });
    expect(post.reviewConfirmation).toBeNull();
  });

  it("同作品存在待确认提案、待确认剪辑、剪辑分析中或进行中请求时均不派发继续，其他空闲作品不受阻塞", async () => {
    const scriptA: ContentSource = { kind: "artifact_revision", artifactId: "art-prop-a", revisionId: "art-prop-a-rev-1", digest: "sha256:pa1" };
    const scriptB: ContentSource = { kind: "artifact_revision", artifactId: "art-prop-b", revisionId: "art-prop-b-rev-1", digest: "sha256:pb1" };
    const workA: Work = {
      ...workFixture({
        id: "work-busy-a",
        title: "作品甲",
        stage: "content",
        content: { draft: scriptA, approved: scriptA, confirmationId: "conf-a" },
      }),
      editJobId: "edit-a",
    };
    const workB = workFixture({
      id: "work-idle-b",
      title: "作品乙",
      stage: "content",
      content: { draft: scriptB, approved: scriptB, confirmationId: "conf-b" },
    });
    const readyProposal = proposalFixture("prop-a", "作品甲制作提案", workA.id);
    let editJobsBody: EditJob[] = [];

    const harness = installStageRoutes({
      works: [workA, workB],
      proposals: [readyProposal],
      artifacts: [
        artifactFixture("art-prop-a", "脚本甲", "art-prop-a-rev-1", 1, "script", workA.id),
        artifactFixture("art-prop-b", "脚本乙", "art-prop-b-rev-1", 1, "script", workB.id),
      ],
      onRequest: url => {
        if (url.endsWith("/edits")) return { status: 200, body: { items: editJobsBody } };
        return null;
      },
    });
    const view = renderAt("/agent/conv-w");
    await findCanvasText("art-prop-a 正文 art-prop-a-rev-1");

    // 1) 同作品待确认提案：不显示继续，给出真实状态与查看制作提案入口。
    let actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(within(actionBar).getByText("有制作提案待确认")).toBeInTheDocument();
    await userEvent.click(within(actionBar).getByRole("button", { name: "查看制作提案" }));
    expect(document.querySelector<HTMLDetailsElement>(".agent-proposals-list")?.open).toBe(true);

    // 切到空闲作品乙：不受作品甲待提案影响。
    await switchWork("作品乙");
    await findCanvasText("art-prop-b 正文 art-prop-b-rev-1");
    expect(screen.getByRole("button", { name: "用这版脚本继续制作" })).toBeEnabled();

    // 2) 同作品有待确认剪辑任务（ready）与分析中剪辑任务（running）
    const makeEdit = (state: "ready" | "running", stage: string): EditJob => ({
      id: "edit-a",
      workId: workA.id,
      revision: 1,
      mode: "highlights",
      goal: "12 秒旅行短片",
      targetMs: 12000,
      sources: [{
        ref: { artifactId: "art-src", revisionId: "rev-src" },
        name: "溪水原片.mp4",
        blobId: "blob-src",
        previewBlobId: "blob-preview-src",
        digest: "sha256:src",
        durationMs: 15000,
        width: 1280,
        height: 720,
        hasAudio: true,
      }],
      state,
      stage,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    view.unmount();
    harness.snapshot.proposals.items = [];
    editJobsBody = [makeEdit("ready", "选段等待确认")];
    const viewEditReady = renderAt("/agent/conv-w");
    await switchWork("作品甲");
    await findCanvasText("art-prop-a 正文 art-prop-a-rev-1");
    actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(await within(actionBar).findByRole("button", { name: "查看并确认剪辑" })).toBeEnabled();
    expect(within(actionBar).getByText("选段方案待确认")).toBeInTheDocument();
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();

    viewEditReady.unmount();
    editJobsBody = [makeEdit("running", "正在分析镜头节奏")];
    const viewEditRunning = renderAt("/agent/conv-w");
    await findCanvasText("art-prop-a 正文 art-prop-a-rev-1");
    actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(await within(actionBar).findByText("正在分析镜头节奏")).toBeInTheDocument();
    expect(within(actionBar).getByRole("button", { name: "查看剪辑进度" })).toBeEnabled();
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();

    // 3) 同作品进行中普通请求（按 target.workId 结构化归属）阻断甲，但乙仍可继续并仅在乙上提示将排队。
    viewEditRunning.unmount();
    editJobsBody = [];
    harness.snapshot.activeRequestId = "req-target-a";
    harness.snapshot.messages.items = [
      messageFixture({
        id: "msg-target-a",
        requestId: "req-target-a",
        role: "user",
        state: "running",
        text: "按原脚本继续整理分镜",
        target: { artifactId: "art-prop-a", revisionId: "art-prop-a-rev-1", workId: workA.id },
      }),
    ];
    renderAt("/agent/conv-w");
    await findCanvasText("art-prop-a 正文 art-prop-a-rev-1");
    actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(within(actionBar).getByText("正在处理本作品")).toBeInTheDocument();
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();

    await switchWork("作品乙");
    await findCanvasText("art-prop-b 正文 art-prop-b-rev-1");
    actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(within(actionBar).getByText("继续「作品乙」将排队")).toBeInTheDocument();
    expect(within(actionBar).getByRole("button", { name: "用这版脚本继续制作" })).toBeEnabled();
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("跨组配音与字幕：已认可配音优先本地审阅待审字幕；校对提示仅未认可时显示，认可后收起且双击不误发，下游成片到达后收敛", async () => {
    const voiceSource: ContentSource = { kind: "artifact_revision", artifactId: "art-voice", revisionId: "voice-rev-1", digest: "sha256:v1" };
    const subSource: ContentSource = { kind: "artifact_revision", artifactId: "art-sub", revisionId: "sub-rev-1", digest: "sha256:s1" };
    const videoSource: ContentSource = { kind: "artifact_revision", artifactId: "art-final", revisionId: "final-rev-1", digest: "sha256:f1" };
    const calibrationNotice = "配音字幕校对提示：第 2 句 00:04–00:07 转写「2021」↔ 原稿「2011」。系统未核听实际读音，本草稿尚未认可；请试听本组配音核实，按需点「校对字幕」修改保存后再「认可 vN」。";
    const makeWork = (opts: { subApproved: boolean; withVideo?: boolean; revision?: number }): Work => ({
      id: "work-vs",
      title: "跨组口播短片",
      revision: opts.revision ?? 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [
        {
          id: "grp-voice",
          title: "配音",
          revision: 1,
          nextIntent: null,
          items: [{
            id: "item-voice",
            label: "普通话配音",
            role: "voice",
            required: true,
            draft: voiceSource,
            approved: voiceSource,
            finalizedSource: null,
            confirmationId: "conf-voice",
            approvedAt: "2026-01-01T00:00:00.000Z",
          }],
        },
        {
          id: "grp-sub",
          title: "字幕",
          revision: 1,
          nextIntent: calibrationNotice,
          items: [{
            id: "item-sub",
            label: "同步字幕",
            role: "subtitle",
            required: true,
            draft: subSource,
            approved: opts.subApproved ? subSource : null,
            finalizedSource: null,
            confirmationId: opts.subApproved ? "conf-sub" : null,
            approvedAt: opts.subApproved ? "2026-01-02T00:00:00.000Z" : null,
          }],
        },
        ...(opts.withVideo ? [{
          id: "grp-video",
          title: "成片",
          revision: 1,
          nextIntent: null,
          items: [{
            id: "item-video",
            label: "横屏成片",
            role: "video" as const,
            required: true,
            draft: videoSource,
            approved: videoSource,
            finalizedSource: null,
            confirmationId: "conf-video",
            approvedAt: "2026-01-03T00:00:00.000Z",
          }],
        }] : []),
      ],
    });

    const subRevision: ArtifactRevision = {
      ...revisionFixture("art-sub", "sub-rev-1", 1, ""),
      content: {
        format: "subtitles",
        source: { artifactId: "art-voice", revisionId: "voice-rev-1" },
        alignment: "local_asr",
        stylePreset: "clean_bottom",
        cues: [{ id: "c1", startMs: 0, endMs: 3000, text: "二〇一一年建厂至今。" }],
      },
    };
    const voiceRevision: ArtifactRevision = {
      ...revisionFixture("art-voice", "voice-rev-1", 1, ""),
      content: { format: "media", blobId: "blob-voice-1", mimeType: "audio/mpeg", durationMs: 8000 },
    };

    const harness = installStageRoutes({
      works: [makeWork({ subApproved: false })],
      artifacts: [
        artifactFixture("art-voice", "普通话配音", "voice-rev-1", 1, "audio", "work-vs"),
        artifactFixture("art-sub", "同步字幕", "sub-rev-1", 1, "file", "work-vs"),
      ],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/voice-rev-1")) return { status: 200, body: voiceRevision };
        if (url.endsWith("/revisions/sub-rev-1")) return { status: 200, body: subRevision };
        if (url.endsWith("/revisions/final-rev-1")) return { status: 200, body: videoRevisionFixture("art-final", "final-rev-1", "run-final", "blob-final") };
        if (call.method === "POST" && url.endsWith("/messages")) {
          const confirmation = (call.body as MessageInput).reviewConfirmation;
          if (confirmation && !("kind" in confirmation) && confirmation.groupId === "grp-sub") {
            harness.snapshot.works = [makeWork({ subApproved: true, revision: 2 })];
          }
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    // 初始落在待审字幕组；手动切到已认可的配音组验证跨组优先「审阅下一项」。
    await screen.findByText(calibrationNotice);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "审阅组" }), "grp-voice");
    const voiceBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(await within(voiceBar).findByText("还有「同步字幕」待确认")).toBeInTheDocument();
    expect(within(voiceBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(voiceBar.querySelector(".agent-approval-plate")).toBeNull();

    // 点击「审阅下一项」本地切回组 2 字幕，零请求。
    await userEvent.click(within(voiceBar).getByRole("button", { name: "审阅下一项" }));
    expect(await screen.findByText(calibrationNotice)).toBeInTheDocument();
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(0);

    // 双击「认可 v1」只记录一次 approve，认可后收起过期校对提示，不自动派发；等 500ms 防连击期后「用这版字幕继续制作」才可用。
    await userEvent.dblClick(screen.getByRole("button", { name: "认可 v1 · 同步字幕" }));
    const continueSub = await screen.findByRole("button", { name: "用这版字幕继续制作" });
    expect(screen.queryByText(/配音字幕校对提示/)).toBeNull();
    expect(screen.queryByText(/本草稿尚未认可/)).toBeNull();
    expect(document.querySelector(".agent-approval-plate")).toBeNull();
    expect(harness.calls.filter(call => call.method === "POST")).toHaveLength(1);
    await waitFor(() => expect(continueSub).toBeEnabled());
    await userEvent.click(continueSub);
    const posts = harness.calls.filter(call => call.method === "POST").map(call => call.body as MessageInput);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.reviewConfirmation).toBeNull();
    expect(posts[1]!.reviewContext).toEqual({
      workId: "work-vs", groupId: "grp-sub", intent: "continue", itemId: "item-sub", source: subSource,
    });

    // 下游成片到达并认可后：字幕与配音均不再显示继续按钮；成片仅保留唯一主操作「定稿并入库」。
    harness.snapshot.works = [makeWork({ subApproved: true, withVideo: true, revision: 3 })];
    harness.snapshot.artifacts.items.push(artifactFixture("art-final", "横屏成片", "final-rev-1", 1, "video", "work-vs"));
    FakeEventSource.instances.find(source => !source.closed)!.emit("business", { eventId: "video-arrived", kind: "work.changed", entityId: "work-vs", entityVersion: 3 });
    await waitFor(() => expect(screen.queryByRole("button", { name: /继续/ })).toBeNull());
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "审阅组" }), "grp-voice");
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "审阅组" }), "grp-video");
    const finalize = await screen.findByRole("button", { name: "以 v1 定稿并入库 · 横屏成片" });
    expect(finalize).toHaveClass("agent-stage-primary");
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
  });

  it("同组可选待审项优先审阅下一项；独立片段 clip 与已定稿成片在无模型与他作品忙碌时均不出现继续或虚假提示", async () => {
    const voiceSrc: ContentSource = { kind: "message_text", messageId: "m-v", text: "已认可配音", author: "assistant" };
    const optSubSrc: ContentSource = { kind: "message_text", messageId: "m-s", text: "同组可选待审字幕", author: "assistant" };
    const clipSrc: ContentSource = { kind: "artifact_revision", artifactId: "art-clip", revisionId: "clip-rev-1", digest: "sha256:c1" };
    const finalSrc: ContentSource = { kind: "artifact_revision", artifactId: "art-done", revisionId: "done-rev-1", digest: "sha256:d1" };

    const optionalGroupWork: Work = {
      id: "work-opt",
      title: "同组可选字幕",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [{
        id: "grp-vs",
        title: "配音与字幕",
        revision: 1,
        nextIntent: null,
        items: [
          { id: "item-v", label: "配音", role: "voice", required: true, draft: voiceSrc, approved: voiceSrc, finalizedSource: null, confirmationId: "cv", approvedAt: "2026-01-01T00:00:00.000Z" },
          { id: "item-s", label: "可选字幕", role: "subtitle", required: false, draft: optSubSrc, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
        ],
      }],
    };
    const clipWork: Work = {
      id: "work-clip",
      title: "独立片段预览",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [{
        id: "grp-clip",
        title: "原片预览",
        revision: 1,
        nextIntent: null,
        items: [{ id: "item-clip", label: "开场片段", role: "clip", required: true, draft: clipSrc, approved: clipSrc, finalizedSource: null, confirmationId: "cc", approvedAt: "2026-01-01T00:00:00.000Z" }],
      }],
    };
    const finalizedWork = workFixture({
      id: "work-done",
      title: "已定稿短片",
      stage: "video",
      video: { draft: finalSrc, approved: finalSrc, finalizedSource: finalSrc, confirmationId: "cf", approvedAt: "2026-01-01T00:00:00.000Z" },
    });

    const harness = installStageRoutes({
      works: [optionalGroupWork, clipWork, finalizedWork],
      bootstrap: NO_TEXT_BOOTSTRAP,
      artifacts: [
        artifactFixture("art-clip", "开场片段", "clip-rev-1", 1, "video", clipWork.id),
        artifactFixture("art-done", "定稿成片", "done-rev-1", 1, "video", finalizedWork.id),
      ],
      onRequest: url => {
        if (url.endsWith("/revisions/clip-rev-1")) return { status: 200, body: videoRevisionFixture("art-clip", "clip-rev-1", "run-clip", "blob-clip") };
        if (url.endsWith("/revisions/done-rev-1")) return { status: 200, body: videoRevisionFixture("art-done", "done-rev-1", "run-done", "blob-done") };
        return null;
      },
    });
    // 模拟会话中另一未知归属请求活跃，验证 clip 与 finalized 绝不漏出虚假排队提示或“继续需要可用的文本模型”。
    harness.snapshot.activeRequestId = "req-other";
    renderAt("/agent/conv-w");

    // 1) 同组可选字幕未认可：切换到已认可配音时优先「审阅下一项」，不跳到继续。
    await userEvent.click(await screen.findByRole("button", { name: "审阅已确认配音" }));
    expect(await screen.findByText("本组还有「可选字幕」待确认")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "审阅下一项" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();

    // 2) 独立已认可片段 clip：无继续、无重复已认可、无虚假排队/无模型提示。
    await switchWork("独立片段预览");
    await screen.findByLabelText("视频预览");
    let actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(actionBar.querySelector(".agent-approval-plate")).toBeNull();
    expect(screen.queryByText("继续需要可用的文本模型")).toBeNull();
    expect(screen.queryByText(/将排队/)).toBeNull();

    // 3) 已定稿视频：仅显示「已定稿并入库」，无继续、无定稿按钮、无虚假排队/无模型提示。
    await switchWork("已定稿短片");
    await screen.findByText("已定稿并入库");
    actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    expect(within(actionBar).queryByRole("button", { name: /继续/ })).toBeNull();
    expect(within(actionBar).queryByRole("button", { name: /定稿并入库/ })).toBeNull();
    expect(actionBar.querySelector(".agent-approval-plate")).toBeNull();
    expect(screen.queryByText("继续需要可用的文本模型")).toBeNull();
    expect(screen.queryByText(/将排队/)).toBeNull();
  });

  it("同作品同名独立视频项按原树序固定标出「成片 1」「成片 2」，不随排序/审批/升版/看旧版跳号且不改发往服务端的载荷与业务文案", async () => {
    const longTitle = "透明工厂全景导览横屏高清成片（含字幕配音完整交付版）";
    const vid1v1: ContentSource = { kind: "artifact_revision", artifactId: "art-dup-1", revisionId: "dup-1-rev-1", digest: "sha256:d1v1" };
    const vid1v2: ContentSource = { kind: "artifact_revision", artifactId: "art-dup-1", revisionId: "dup-1-rev-2", digest: "sha256:d1v2" };
    const vid2v1: ContentSource = { kind: "artifact_revision", artifactId: "art-dup-2", revisionId: "dup-2-rev-1", digest: "sha256:d2v1" };
    const clipA: ContentSource = { kind: "artifact_revision", artifactId: "art-clip-a", revisionId: "clip-a-rev-1", digest: "sha256:ca1" };
    const clipB: ContentSource = { kind: "artifact_revision", artifactId: "art-clip-b", revisionId: "clip-b-rev-1", digest: "sha256:cb1" };

    // 同作品下两条同名 role=video 独立项（均 v1），且第 2 条时间更新（rankedVideos 会将其排在上方）；
    // 另附两条同名 role=clip 与一个单视频对照作品，验证只有同名独立 video 才出现「成片 1」「成片 2」。
    let dupWork: Work = {
      id: "work-dup-video",
      title: "导览成片返修",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
      reviewGroups: [{
        id: "grp-video",
        title: "成片审阅",
        revision: 1,
        nextIntent: null,
        items: [
          { id: "item-vid-1", label: longTitle, role: "video", required: true, draft: vid1v1, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
          { id: "item-vid-2", label: longTitle, role: "video", required: true, draft: vid2v1, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
          { id: "item-clip-1", label: "开场原片", role: "clip", required: false, draft: clipA, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
          { id: "item-clip-2", label: "开场原片", role: "clip", required: false, draft: clipB, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
        ],
      }],
    };
    const singleVideoWork: Work = {
      id: "work-single-video",
      title: "单成片对照",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reviewGroups: [{
        id: "grp-single",
        title: "成片审阅",
        revision: 1,
        nextIntent: null,
        items: [
          { id: "item-single", label: longTitle, role: "video", required: true, draft: vid1v2, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null },
        ],
      }],
    };

    const rev1v1: ArtifactRevision = { ...videoRevisionFixture("art-dup-1", "dup-1-rev-1", "run-dup-1", "blob-dup-1v1"), revisionNumber: 1, createdAt: "2026-01-01T00:01:00.000Z" };
    const rev1v2: ArtifactRevision = { ...videoRevisionFixture("art-dup-1", "dup-1-rev-2", "run-dup-1b", "blob-dup-1v2"), revisionNumber: 2, baseRevisionId: "dup-1-rev-1", createdAt: "2026-01-01T00:03:00.000Z" };
    const rev2v1: ArtifactRevision = { ...videoRevisionFixture("art-dup-2", "dup-2-rev-1", "run-dup-2", "blob-dup-2v1"), revisionNumber: 1, createdAt: "2026-01-01T00:02:00.000Z" };
    const revClipA: ArtifactRevision = { ...videoRevisionFixture("art-clip-a", "clip-a-rev-1", "run-clip-a", "blob-ca"), revisionNumber: 1 };
    const revClipB: ArtifactRevision = { ...videoRevisionFixture("art-clip-b", "clip-b-rev-1", "run-clip-b", "blob-cb"), revisionNumber: 1 };

    const harness = installStageRoutes({
      works: [dupWork, singleVideoWork],
      artifacts: [
        { ...artifactFixture("art-dup-1", longTitle, "dup-1-rev-1", 1, "video", dupWork.id), updatedAt: "2026-01-01T00:01:00.000Z" },
        { ...artifactFixture("art-dup-2", longTitle, "dup-2-rev-1", 1, "video", dupWork.id), updatedAt: "2026-01-01T00:02:00.000Z" },
        artifactFixture("art-clip-a", "开场原片", "clip-a-rev-1", 1, "video", dupWork.id),
        artifactFixture("art-clip-b", "开场原片", "clip-b-rev-1", 1, "video", dupWork.id),
      ],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/dup-1-rev-1")) return { status: 200, body: rev1v1 };
        if (url.endsWith("/revisions/dup-1-rev-2")) return { status: 200, body: rev1v2 };
        if (url.endsWith("/revisions/dup-2-rev-1")) return { status: 200, body: rev2v1 };
        if (url.endsWith("/revisions/clip-a-rev-1")) return { status: 200, body: revClipA };
        if (url.endsWith("/revisions/clip-b-rev-1")) return { status: 200, body: revClipB };
        if (call.method === "POST" && url.endsWith("/messages")) {
          const payload = call.body as MessageInput;
          const confirmation = payload.reviewConfirmation;
          if (confirmation && !("kind" in confirmation) && confirmation.action === "approve" && confirmation.items.some(entry => entry.itemId === "item-vid-1")) {
            dupWork = {
              ...dupWork,
              revision: dupWork.revision + 1,
              reviewGroups: dupWork.reviewGroups.map(g => ({
                ...g,
                items: g.items.map(it => it.id === "item-vid-1"
                  ? { ...it, approved: it.draft, confirmationId: "conf-dup-1", approvedAt: "2026-01-01T00:02:30.000Z" }
                  : it),
              })),
            };
            harness.snapshot.works = [dupWork, singleVideoWork];
          }
        }
        return null;
      },
    });

    const view = renderAt("/agent/conv-w");
    // 较新的 item-vid-2 会被 rankedVideos 排在首位并自动打开，但按原始树序仍固定是「成片 2」。
    await screen.findByRole("heading", { level: 4, name: `成片 2 ${longTitle}` });
    const pendingLane = screen.getByRole("region", { name: "未确认" });
    const openVid2 = within(pendingLane).getByRole("button", { name: new RegExp(`审阅成片 2 · ${longTitle}`) });
    const openVid1 = within(pendingLane).getByRole("button", { name: new RegExp(`审阅成片 1 · ${longTitle}`) });
    expect(openVid2).toBeInTheDocument();
    expect(openVid1).toBeInTheDocument();
    // 确认 clip 角色同名项不加「成片 N」前缀。
    expect(within(pendingLane).queryByText("成片 3")).toBeNull();
    expect(within(pendingLane).getAllByText("开场原片")).toHaveLength(2);
    // 底部确认按钮清晰指向「成片 2 v1」。
    expect(await screen.findByRole("button", { name: `认可 成片 2 v1 · ${longTitle}` })).toHaveTextContent("认可 成片 2 v1");

    // 实点切到「成片 1」，核对标题、认可按钮与发往服务端的精确载荷/原业务文案。
    await userEvent.click(openVid1);
    await screen.findByRole("heading", { level: 4, name: `成片 1 ${longTitle}` });
    const approveBtn1 = await screen.findByRole("button", { name: `认可 成片 1 v1 · ${longTitle}` });
    expect(approveBtn1).toHaveTextContent("认可 成片 1 v1");
    await userEvent.click(approveBtn1);

    const approvePost = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as MessageInput;
    expect(approvePost.text).toBe(`认可「${longTitle}」这一版。`);
    expect(approvePost.reviewConfirmation).toEqual({
      workId: dupWork.id,
      groupId: "grp-video",
      action: "approve",
      items: [{ itemId: "item-vid-1", source: { kind: "artifact_revision", artifactId: "art-dup-1", revisionId: "dup-1-rev-1", digest: "sha256:d1v1" } }],
    });

    // 认可后：成片 1 进入「已确认」仍为「成片 1」，成片 2 留在「未确认」仍为「成片 2」，不跳号；底部提示明确指向成片 2。
    const approvedLane = screen.getByRole("region", { name: "已确认成果" });
    expect(await within(approvedLane).findByRole("button", { name: `审阅已确认成片 1 · ${longTitle}` })).toBeInTheDocument();
    expect(within(pendingLane).getByRole("button", { name: new RegExp(`审阅成片 2 · ${longTitle}`) })).toBeInTheDocument();
    expect(screen.getByText(`本组还有「成片 2 · ${longTitle}」待确认`)).toBeInTheDocument();

    // 成片 1 升版至 v2 且在 v1/v2 间切换：同一 item 升版不增号、不跳号，始终是「成片 1」。
    view.unmount();
    dupWork = {
      ...dupWork,
      revision: dupWork.revision + 1,
      reviewGroups: dupWork.reviewGroups.map(g => ({
        ...g,
        items: g.items.map(it => it.id === "item-vid-1" ? { ...it, draft: vid1v2 } : it),
      })),
    };
    harness.snapshot.works = [dupWork, singleVideoWork];
    harness.snapshot.artifacts.items[0] = { ...artifactFixture("art-dup-1", longTitle, "dup-1-rev-2", 2, "video", dupWork.id), updatedAt: "2026-01-01T00:03:00.000Z" };
    renderAt("/agent/conv-w");
    await screen.findByRole("heading", { level: 4, name: `成片 1 ${longTitle}` });
    await userEvent.click(await screen.findByRole("button", { name: "查看最新稿" }));
    expect(await screen.findByRole("button", { name: `认可 成片 1 v2 · ${longTitle}` })).toHaveTextContent("认可 成片 1 v2");
    // 在已确认区点回成片 1 的旧认可版 v1，标题仍为「成片 1」。
    await userEvent.click(within(screen.getByRole("region", { name: "已确认成果" })).getByRole("button", { name: `审阅已确认成片 1 · ${longTitle}` }));
    expect(await screen.findByRole("heading", { level: 4, name: `成片 1 ${longTitle}` })).toBeInTheDocument();
    expect(screen.getByText("历史版本 · 只读")).toBeInTheDocument();

    // 切到单视频对照作品：单个视频保持原样，不显示「成片 1」。
    await switchWork("单成片对照");
    await screen.findByRole("heading", { level: 4, name: longTitle });
    expect(screen.queryByText("成片 1")).toBeNull();
    expect(await screen.findByRole("button", { name: `认可 v2 · ${longTitle}` })).toHaveTextContent("认可 v2");
  });

  it("已认可当前字幕且其他待审仅剩早于它、已加载且未引用它的旧视频稿：处理中显示进展、闲置给「用这版字幕继续制作」且旧视频仍可看", async () => {
    const oldVideoSrc: ContentSource = { kind: "artifact_revision", artifactId: "art-old-vid", revisionId: "old-vid-rev-1", digest: "sha256:oldv1" };
    const subV2Src: ContentSource = { kind: "artifact_revision", artifactId: "art-sub-cur", revisionId: "sub-cur-rev-2", digest: "sha256:subv2" };
    const work: Work = {
      id: "work-sub-resume",
      title: "字幕续作验证",
      revision: 2,
      createdAt: "2026-01-01T10:00:00.000Z",
      updatedAt: "2026-01-01T10:05:00.000Z",
      reviewGroups: [
        {
          id: "grp-old-vid",
          title: "成片审阅",
          revision: 1,
          nextIntent: null,
          items: [{
            id: "item-old-vid",
            label: "旧版横屏草稿",
            role: "video",
            required: true,
            draft: oldVideoSrc,
            approved: null,
            finalizedSource: null,
            confirmationId: null,
            approvedAt: null,
          }],
        },
        {
          id: "grp-sub-cur",
          title: "字幕",
          revision: 2,
          nextIntent: null,
          items: [{
            id: "item-sub-cur",
            label: "同步字幕",
            role: "subtitle",
            required: true,
            draft: subV2Src,
            approved: subV2Src,
            finalizedSource: null,
            confirmationId: "conf-sub-v2",
            approvedAt: "2026-01-01T10:05:10.000Z",
          }],
        },
      ],
    };
    const oldVideoRev: ArtifactRevision = {
      ...videoRevisionFixture("art-old-vid", "old-vid-rev-1", "run-old-vid", "blob-old-vid"),
      createdAt: "2026-01-01T10:00:00.000Z",
    };
    const subV2Rev: ArtifactRevision = {
      ...revisionFixture("art-sub-cur", "sub-cur-rev-2", 2, "", "sub-cur-rev-1"),
      createdAt: "2026-01-01T10:05:00.000Z",
      content: {
        format: "subtitles",
        source: { artifactId: "art-voice-new", revisionId: "voice-new-rev-1" },
        alignment: "local_asr",
        stylePreset: "clean_bottom",
        cues: [{ id: "c1", startMs: 0, endMs: 3000, text: "已校对后的新版字幕。" }],
      },
    };
    const harness = installStageRoutes({
      works: [work],
      artifacts: [
        { ...artifactFixture("art-old-vid", "旧版横屏草稿", "old-vid-rev-1", 1, "video", work.id), updatedAt: oldVideoRev.createdAt },
        { ...artifactFixture("art-sub-cur", "同步字幕", "sub-cur-rev-2", 2, "file", work.id), updatedAt: subV2Rev.createdAt },
      ],
      messages: [
        messageFixture({
          id: "msg-busy",
          role: "user",
          requestId: "req-busy",
          state: "running",
          text: "重剪并生成新版字幕",
          target: { artifactId: "art-sub-cur", revisionId: "sub-cur-rev-2", workId: work.id },
        }),
      ],
      onRequest: url => {
        if (url.endsWith("/revisions/old-vid-rev-1")) return { status: 200, body: oldVideoRev };
        if (url.endsWith("/revisions/sub-cur-rev-2")) return { status: 200, body: subV2Rev };
        return null;
      },
    });
    const view = renderAt("/agent/conv-w");
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "审阅组" }), "grp-sub-cur");
    await screen.findByRole("heading", { level: 4, name: "同步字幕" });
    await waitFor(() => expect(screen.getAllByText("已校对后的新版字幕。").length).toBeGreaterThan(0));

    // 1) 在途处理中：显示既有进展，不导向「审阅下一项」旧视频，也不允许重复提交「继续制作」
    const actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    await waitFor(() => expect(within(actionBar).getByText("正在处理本作品")).toBeInTheDocument());
    expect(within(actionBar).queryByRole("button", { name: "审阅下一项" })).toBeNull();
    expect(within(actionBar).queryByRole("button", { name: "用这版字幕继续制作" })).toBeNull();

    // 2) 请求完成后闲置：给出唯一动作「用这版字幕继续制作」，明确带上当前字幕对象与版本号，不触发 approve
    view.unmount();
    harness.snapshot.messages.items = [
      messageFixture({
        id: "msg-busy",
        role: "user",
        requestId: "req-busy",
        state: "completed",
        text: "重剪并生成新版字幕",
        target: { artifactId: "art-sub-cur", revisionId: "sub-cur-rev-2", workId: work.id },
      }),
    ];
    renderAt("/agent/conv-w");
    await screen.findByRole("heading", { level: 4, name: "同步字幕" });
    await waitFor(() => expect(screen.getAllByText("已校对后的新版字幕。").length).toBeGreaterThan(0));
    const continueBtn = await screen.findByRole("button", { name: "用这版字幕继续制作" });
    expect(screen.queryByRole("button", { name: "审阅下一项" })).toBeNull();
    await userEvent.click(continueBtn);

    const post = harness.calls.find(call => call.method === "POST" && call.url.endsWith("/messages"))!.body as MessageInput;
    expect(post.reviewConfirmation).toBeNull();
    expect(post.reviewContext).toEqual({
      workId: work.id, groupId: "grp-sub-cur", intent: "continue", itemId: "item-sub-cur", source: subV2Src,
    });
    expect(post.text).toMatch(/同步字幕.*v2.*用这版字幕继续制作/);

    // 3) 侧栏「未确认」仍保留旧视频入口且可点击查看
    const pendingLane = screen.getByRole("region", { name: "未确认" });
    const oldVideoEntry = within(pendingLane).getByRole("button", { name: /审阅旧版横屏草稿/ });
    await userEvent.click(oldVideoEntry);
    await screen.findByRole("heading", { level: 4, name: "旧版横屏草稿" });
  });

  it("字幕续作保守边界：视频更新、已引用当前字幕或修订未加载时一律保守保留「审阅下一项」不出继续按钮", async () => {
    const subV2Src: ContentSource = { kind: "artifact_revision", artifactId: "art-sub-b", revisionId: "sub-b-rev-2", digest: "sha256:sb2" };
    const vidSrc: ContentSource = { kind: "artifact_revision", artifactId: "art-vid-b", revisionId: "vid-b-rev-1", digest: "sha256:vb1" };
    const subV2Rev: ArtifactRevision = {
      ...revisionFixture("art-sub-b", "sub-b-rev-2", 2, "", "sub-b-rev-1"),
      createdAt: "2026-01-01T10:05:00.000Z",
      content: {
        format: "subtitles",
        source: { artifactId: "art-voice-b", revisionId: "voice-b-rev-1" },
        alignment: "local_asr",
        stylePreset: "clean_bottom",
        cues: [{ id: "c1", startMs: 0, endMs: 2000, text: "保守边界测试字幕。" }],
      },
    };
    const makeBoundaryWork = (): Work => ({
      id: "work-sub-guard",
      title: "保守边界作品",
      revision: 1,
      createdAt: "2026-01-01T10:00:00.000Z",
      updatedAt: "2026-01-01T10:05:00.000Z",
      reviewGroups: [
        {
          id: "grp-sub-b",
          title: "字幕",
          revision: 1,
          nextIntent: null,
          items: [{
            id: "item-sub-b", label: "同步字幕", role: "subtitle", required: true,
            draft: subV2Src, approved: subV2Src, finalizedSource: null, confirmationId: "conf-sb2", approvedAt: "2026-01-01T10:05:05.000Z",
          }],
        },
        {
          id: "grp-vid-b",
          title: "成片",
          revision: 1,
          nextIntent: null,
          items: [{
            id: "item-vid-b", label: "候选成片", role: "video", required: true,
            draft: vidSrc, approved: null, finalizedSource: null, confirmationId: null, approvedAt: null,
          }],
        },
      ],
    });

    const cases: Array<{ label: string; videoReply: { status: number; body: unknown } }> = [
      {
        label: "更新视频（createdAt 晚于字幕）",
        videoReply: {
          status: 200,
          body: { ...videoRevisionFixture("art-vid-b", "vid-b-rev-1", "run-vb", "blob-vb"), createdAt: "2026-01-01T10:06:00.000Z" },
        },
      },
      {
        label: "早于字幕但已引用该字幕产物",
        videoReply: {
          status: 200,
          body: {
            ...videoRevisionFixture("art-vid-b", "vid-b-rev-1", "run-vb", "blob-vb"),
            createdAt: "2026-01-01T10:02:00.000Z",
            content: {
              format: "media" as const,
              blobId: "blob-vb",
              mimeType: "video/mp4" as const,
              durationMs: 3000,
              subtitles: { track: { artifactId: "art-sub-b", revisionId: "sub-b-rev-1" }, mode: "burn_in" as const },
            },
          },
        },
      },
      {
        label: "视频修订未加载/读取失败（时序未知）",
        videoReply: { status: 503, body: { code: "UNAVAILABLE", message: "暂不可读" } },
      },
    ];

    for (const scenario of cases) {
      window.localStorage.clear();
      installStageRoutes({
        works: [makeBoundaryWork()],
        artifacts: [
          artifactFixture("art-sub-b", "同步字幕", "sub-b-rev-2", 2, "file", "work-sub-guard"),
          artifactFixture("art-vid-b", "候选成片", "vid-b-rev-1", 1, "video", "work-sub-guard"),
        ],
        onRequest: url => {
          if (url.endsWith("/revisions/sub-b-rev-2")) return { status: 200, body: subV2Rev };
          if (url.endsWith("/revisions/vid-b-rev-1")) return scenario.videoReply;
          return null;
        },
      });
      const view = renderAt("/agent/conv-w");
      await userEvent.selectOptions(await screen.findByRole("combobox", { name: "审阅组" }), "grp-sub-b");
      await screen.findByRole("heading", { level: 4, name: "同步字幕" });
      await waitFor(() => expect(screen.getAllByText("保守边界测试字幕。").length).toBeGreaterThan(0));
      expect(await screen.findByRole("button", { name: "审阅下一项" }), scenario.label).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "用这版字幕继续制作" }), scenario.label).toBeNull();
      view.unmount();
    }
  });
});

describe("修复 A：用这版继续的来源绑定、仅存 commandId、跨刷新与跨标签页核对", () => {
  const makeSubtitleWork = (version: 1 | 2): { work: Work; source: ContentSource; rev: ArtifactRevision } => {
    const source: ContentSource = {
      kind: "artifact_revision",
      artifactId: "art-sub-a",
      revisionId: `sub-rev-${version}`,
      digest: `sha256:sub-a-${version}`,
    };
    const work: Work = {
      id: "work-a",
      title: "导览字幕",
      revision: version,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: `2026-01-01T01:0${version}:00.000Z`,
      reviewGroups: [{
        id: "grp-sub-a",
        title: "字幕",
        revision: version,
        nextIntent: null,
        items: [{
          id: "item-sub-a",
          label: "同步字幕",
          role: "subtitle",
          required: true,
          draft: source,
          approved: source,
          finalizedSource: null,
          confirmationId: `conf-sub-${version}`,
          approvedAt: `2026-01-01T01:0${version}:00.000Z`,
        }],
      }],
    };
    const rev: ArtifactRevision = {
      ...revisionFixture("art-sub-a", `sub-rev-${version}`, version, "", version === 2 ? "sub-rev-1" : null),
      content: {
        format: "subtitles",
        source: { artifactId: "art-voice-a", revisionId: "voice-rev-1" },
        alignment: "local_asr",
        stylePreset: "clean_bottom",
        cues: [{ id: "c1", startMs: 0, endMs: 2000, text: `校对字幕正文 v${version}。` }],
      },
    };
    return { work, source, rev };
  };

  it("localStorage 仅存 commandId：message_text 私密稿件、文案与标题绝不落盘，断网仍保 commandId", async () => {
    const secretText = "内部保密脚本台词——绝不能写入浏览器持久化存储";
    const msgSource: ContentSource = { kind: "message_text", messageId: "msg-script-1", text: secretText, author: "assistant" };
    const work: Work = {
      id: "work-msg",
      title: "私密脚本作品",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T01:00:00.000Z",
      reviewGroups: [{
        id: "grp-script",
        title: "脚本文稿",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-script",
          label: "保密讲解稿",
          role: "content",
          required: true,
          draft: msgSource,
          approved: msgSource,
          finalizedSource: null,
          confirmationId: "conf-msg-1",
          approvedAt: "2026-01-01T01:00:00.000Z",
        }],
      }],
    };
    const storageKey = continueStorageKey("conv-w", work.id, "grp-script");
    const harness = installStageRoutes({
      works: [work],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.includes("/approvals")) {
          if (url.includes("cursor=page-2")) {
            return { status: 200, body: { items: [{ confirmationId: "conf-page-2", source: { kind: "message_text", messageId: "msg-history-p2", text: "第2页认可历史原文", author: "user" }, revisionNumber: null, action: "approve", approvedAt: "2026-01-01T00:00:00.000Z" }], nextCursor: null } };
          }
          return { status: 200, body: { items: [{ confirmationId: "conf-msg-1", source: msgSource, revisionNumber: null, action: "approve", approvedAt: "2026-01-01T01:00:00.000Z" }], nextCursor: "page-2" } };
        }
        if (call.method === "POST" && url.endsWith("/messages")) {
          return { status: 502, body: { code: "UNAVAILABLE", message: "网络中断" } };
        }
        return null;
      },
    });
    const view = renderAt("/agent/conv-w");
    await findCanvasText(secretText);
    const btn = await screen.findByRole("button", { name: "用这版脚本继续制作" });
    await userEvent.click(btn);
    await screen.findByRole("alert");

    const posted = harness.calls.filter(c => c.method === "POST" && c.url.endsWith("/messages")).at(-1)!.body as MessageInput;
    expect(posted.reviewContext).toEqual({
      workId: work.id,
      groupId: "grp-script",
      intent: "continue",
      itemId: "item-script",
      source: { kind: "message_text", messageId: "msg-script-1", text: secretText },
    });
    const persisted = window.localStorage.getItem(storageKey);
    expect(persisted).toBe(posted.commandId);
    for (const key of Object.keys(window.localStorage)) {
      const value = window.localStorage.getItem(key) ?? "";
      expect(value).not.toContain(secretText);
      expect(value).not.toContain("保密讲解稿");
      expect(value).not.toContain("reviewContext");
    }

    // 刷新后：stage-reading 仅凭消息 ID 从服务端当前稿恢复正文；跨页历史认可从 /approvals 分页恢复；查无此项时给安全提示并可回到最新稿。
    view.unmount();
    const viewReloaded = renderAt("/agent/conv-w");
    await findCanvasText(secretText);
    viewReloaded.unmount();

    const readingKey = "vf:agent-stage-reading:conv-w";
    const readingObj = JSON.parse(window.localStorage.getItem(readingKey)!) as { revisionByItem: Record<string, unknown> };
    readingObj.revisionByItem[`${work.id}:grp-script:item-script`] = { kind: "message_text", messageId: "msg-history-p2" };
    window.localStorage.setItem(readingKey, JSON.stringify(readingObj));
    const viewPaged = renderAt("/agent/conv-w");
    await findCanvasText("第2页认可历史原文");
    viewPaged.unmount();

    readingObj.revisionByItem[`${work.id}:grp-script:item-script`] = { kind: "message_text", messageId: "msg-archived-old" };
    window.localStorage.setItem(readingKey, JSON.stringify(readingObj));
    const viewHistorical = renderAt("/agent/conv-w");
    expect(await screen.findByText(/这条历史聊天原文未能从认可记录恢复/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "查看最新稿" }));
    await findCanvasText(secretText);
    viewHistorical.unmount();
  });

  it("同页断网后同版重试复用原 commandId；切到 v2 先只读核对再按 404 带 supersedesCommandId 用 v2 继续", async () => {
    const v1 = makeSubtitleWork(1);
    const v2 = makeSubtitleWork(2);
    const storageKey = continueStorageKey("conv-w", v1.work.id, "grp-sub-a");
    let resolveCheck!: (result: RouteResult) => void;
    let checkStarted = false;
    const harness = installStageRoutes({
      works: [v1.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-1", 1, "file", v1.work.id)],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/sub-rev-1")) return { status: 200, body: v1.rev };
        if (url.endsWith("/revisions/sub-rev-2")) return { status: 200, body: v2.rev };
        if (call.method === "POST" && url.endsWith("/messages")) {
          const body = call.body as MessageInput;
          if (body.reviewContext?.source?.kind === "artifact_revision" && body.reviewContext.source.revisionId === "sub-rev-1") {
            return { status: 502, body: { code: "UNAVAILABLE", message: "连接断开" } };
          }
          return { status: 202, body: { requestId: "req-v2", messageId: "msg-v2", state: "queued", replayed: false, runId: null } };
        }
        if (call.method === "GET" && url.includes("/messages/commands/")) {
          checkStarted = true;
          return new Promise<RouteResult>(resolve => { resolveCheck = resolve; });
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await waitFor(() => expect(screen.getAllByText("校对字幕正文 v1。").length).toBeGreaterThan(0));

    // 1) v1 首次点击 502 -> 同页再次点击必须复用完全相同的 commandId 和 body
    const v1Btn = await screen.findByRole("button", { name: "用这版字幕继续制作" });
    await userEvent.click(v1Btn);
    await screen.findByRole("alert");
    const firstPost = harness.calls.filter(c => c.method === "POST").at(-1)!.body as MessageInput;
    expect(window.localStorage.getItem(storageKey)).toBe(firstPost.commandId);

    await waitFor(() => expect(screen.getByRole("button", { name: "用这版字幕继续制作" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "用这版字幕继续制作" }));
    await waitFor(() => expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(2));
    const retryPost = harness.calls.filter(c => c.method === "POST").at(-1)!.body as MessageInput;
    expect(retryPost.commandId).toBe(firstPost.commandId);
    expect(retryPost.reviewContext).toEqual(firstPost.reviewContext);

    // 2) 外部更新到已认可 v2 -> 不得静默重发 POST，只发 GET 核对并展示准确文案
    harness.snapshot.works = [v2.work];
    harness.snapshot.artifacts.items = [artifactFixture("art-sub-a", "同步字幕", "sub-rev-2", 2, "file", v2.work.id)];
    FakeEventSource.instances.find(s => !s.closed)!.emit("business", { eventId: "e-v2", kind: "work.changed", entityId: v2.work.id, entityVersion: 2 });
    await userEvent.click(await screen.findByRole("button", { name: "查看最新稿" }));
    await waitFor(() => expect(checkStarted).toBe(true));
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(2);
    expect(await screen.findByText("正在核对上次按 v1 继续的请求。当前选中 v2。")).toBeInTheDocument();

    // 3) GET 404 -> 暂不删 localStorage；点击「用 v2 继续」发新 commandId + supersedesCommandId
    resolveCheck({ status: 404, body: { code: "NOT_FOUND", message: "未查到", requestId: "req-404", retryAction: "none", currentRevisionId: null } });
    const continueV2Btn = await screen.findByRole("button", { name: "用 v2 继续" });
    expect(window.localStorage.getItem(storageKey)).toBe(firstPost.commandId);
    await userEvent.click(continueV2Btn);
    await waitFor(() => expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(3));
    const v2Post = harness.calls.filter(c => c.method === "POST").at(-1)!.body as MessageInput;
    expect(v2Post.commandId).not.toBe(firstPost.commandId);
    expect(v2Post.reviewContext).toEqual({
      workId: v2.work.id,
      groupId: "grp-sub-a",
      intent: "continue",
      itemId: "item-sub-a",
      source: v2.source,
      supersedesCommandId: firstPost.commandId,
    });
    await waitFor(() => expect(window.localStorage.getItem(storageKey)).toBeNull());
  });

  it("跨页面刷新与旧格式 JSON 缓存绝不重放持久化请求体，一律走只读核对并按服务端事实响应", async () => {
    const v1 = makeSubtitleWork(1);
    const v2 = makeSubtitleWork(2);
    const storageKey = continueStorageKey("conv-w", v1.work.id, "grp-sub-a");

    // 场景 1：模拟刷新后（内存清空，localStorage 仅剩纯 commandId），GET 返回 200 running -> 只显「查看上次进度」，不出继续按钮
    window.localStorage.setItem(storageKey, "cmd-after-reload");
    clearInMemoryContinueCommands();
    let harness = installStageRoutes({
      works: [v1.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-1", 1, "file", v1.work.id)],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/sub-rev-1")) return { status: 200, body: v1.rev };
        if (call.method === "GET" && url.endsWith("/messages/commands/cmd-after-reload")) {
          return { status: 200, body: { requestId: "req-running-1", messageId: "msg-running-1", state: "running", replayed: false, runId: null } };
        }
        return null;
      },
    });
    let view = renderAt("/agent/conv-w");
    await screen.findByRole("button", { name: "查看上次进度" });
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(0);
    await waitFor(() => expect(window.localStorage.getItem(storageKey)).toBeNull());
    view.unmount();

    // 场景 2：刷新后 GET 返回 200 completed -> 同时给「查看上次进度」和「用 v2 继续」
    window.localStorage.clear();
    window.localStorage.setItem(storageKey, "cmd-done-1");
    clearInMemoryContinueCommands();
    harness = installStageRoutes({
      works: [v2.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-2", 2, "file", v2.work.id)],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/sub-rev-2")) return { status: 200, body: v2.rev };
        if (call.method === "GET" && url.endsWith("/messages/commands/cmd-done-1")) {
          return { status: 200, body: { requestId: "req-done-1", messageId: "msg-done-1", state: "completed", replayed: false, runId: null } };
        }
        return null;
      },
    });
    view = renderAt("/agent/conv-w");
    expect(await screen.findByRole("button", { name: "查看上次进度" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "用 v2 继续" })).toBeInTheDocument();
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(0);
    view.unmount();

    // 场景 3：刷新后 GET 失败（503）-> 只给「重新核对」，不出继续按钮，不删缓存
    window.localStorage.clear();
    window.localStorage.setItem(storageKey, "cmd-offline-1");
    clearInMemoryContinueCommands();
    harness = installStageRoutes({
      works: [v2.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-2", 2, "file", v2.work.id)],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/sub-rev-2")) return { status: 200, body: v2.rev };
        if (call.method === "GET" && url.endsWith("/messages/commands/cmd-offline-1")) {
          return { status: 503, body: { code: "UNAVAILABLE", message: "服务暂不可用" } };
        }
        return null;
      },
    });
    view = renderAt("/agent/conv-w");
    expect(await screen.findByRole("button", { name: "重新核对" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    expect(window.localStorage.getItem(storageKey)).toBe("cmd-offline-1");
    view.unmount();

    // 场景 4：旧版 JSON 格式缓存（即使包含完整旧字段）也绝不重放，仅提 commandId 走只读核对
    window.localStorage.clear();
    window.localStorage.setItem(storageKey, JSON.stringify({
      commandId: "cmd-legacy-json",
      text: "被篡改或旧版的请求体",
      reviewContext: { workId: v2.work.id, groupId: "grp-sub-a", intent: "continue", itemId: "item-sub-a", source: v2.source },
    }));
    clearInMemoryContinueCommands();
    harness = installStageRoutes({
      works: [v2.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-2", 2, "file", v2.work.id)],
      onRequest: url => (url.endsWith("/revisions/sub-rev-2") ? { status: 200, body: v2.rev } : null),
    });
    view = renderAt("/agent/conv-w");
    const continueAfterLegacy = await screen.findByRole("button", { name: "用 v2 继续" });
    expect(harness.calls.some(c => c.method === "GET" && c.url.endsWith("/messages/commands/cmd-legacy-json"))).toBe(true);
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(0);
    await userEvent.click(continueAfterLegacy);
    await waitFor(() => expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(1));
    const postAfterLegacy = harness.calls.filter(c => c.method === "POST")[0]!.body as MessageInput;
    expect(postAfterLegacy.commandId).not.toBe("cmd-legacy-json");
    expect(postAfterLegacy.text).not.toBe("被篡改或旧版的请求体");
    expect(postAfterLegacy.reviewContext?.supersedesCommandId).toBe("cmd-legacy-json");
    view.unmount();
  });

  it("跨标签页竞态：v1 的 409 / GET 200 响应迟到绝不能删掉另一页写入的 cmd-new-tab，且不同账号缓存严格隔离", async () => {
    const v1 = makeSubtitleWork(1);
    const storageKey = continueStorageKey("conv-w", v1.work.id, "grp-sub-a");

    // 1) POST v1 在途期间，另一标签页写入 cmd-new-tab，随后 v1 返回 409 -> cmd-new-tab 必须完好保留
    let postCount = 0;
    const harness = installStageRoutes({
      works: [v1.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-1", 1, "file", v1.work.id)],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/sub-rev-1")) return { status: 200, body: v1.rev };
        if (call.method === "POST" && url.endsWith("/messages")) {
          postCount += 1;
          const sent = call.body as MessageInput;
          expect(window.localStorage.getItem(storageKey)).toBe(sent.commandId);
          window.localStorage.setItem(storageKey, "cmd-new-tab");
          return { status: 409, body: { code: "STALE_REVISION", message: "版本已更新", status: 409, retryAction: "reload" } };
        }
        return null;
      },
    });
    const view1 = renderAt("/agent/conv-w");
    await waitFor(() => expect(screen.getAllByText("校对字幕正文 v1。").length).toBeGreaterThan(0));
    await userEvent.click(await screen.findByRole("button", { name: "用这版字幕继续制作" }));
    await waitFor(() => expect(postCount).toBe(1));
    await screen.findByRole("alert");
    expect(window.localStorage.getItem(storageKey)).toBe("cmd-new-tab");
    expect(harness.calls.some(c => c.method === "GET" && c.url.endsWith("/messages/commands/cmd-new-tab"))).toBe(true);
    view1.unmount();

    // 2) GET 核对 cmd-old-tab 在途期间，另一页覆写为 cmd-tab-2，随后 GET 返回 200 -> 不能删 cmd-tab-2
    window.localStorage.setItem(storageKey, "cmd-old-tab");
    clearInMemoryContinueCommands();
    let finishGet!: (res: RouteResult) => void;
    installStageRoutes({
      works: [v1.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-1", 1, "file", v1.work.id)],
      onRequest: (url, call) => {
        if (url.endsWith("/revisions/sub-rev-1")) return { status: 200, body: v1.rev };
        if (call.method === "GET" && url.endsWith("/messages/commands/cmd-old-tab")) {
          return new Promise<RouteResult>(resolve => { finishGet = resolve; });
        }
        return null;
      },
    });
    const view2 = renderAt("/agent/conv-w");
    await waitFor(() => expect(finishGet).toBeDefined());
    window.localStorage.setItem(storageKey, "cmd-tab-2");
    finishGet({ status: 200, body: { requestId: "req-old", messageId: "msg-old", state: "completed", replayed: false, runId: null } });
    await waitFor(() => expect(window.localStorage.getItem(storageKey)).toBe("cmd-tab-2"));
    view2.unmount();

    // 3) 跨账号隔离：owner-1 的待核对命令不能干扰 owner-2 的工作台
    window.localStorage.clear();
    clearInMemoryContinueCommands();
    window.localStorage.setItem(continueStorageKey("conv-w", v1.work.id, "grp-sub-a", "owner-1"), "cmd-owner-1");
    saveReadingView("conv-w", { entry: "work", workId: v1.work.id, artifactId: null, revisionId: null, runId: null, batchId: null }, "owner-2");
    const owner2Harness = installStageRoutes({
      bootstrap: { ...BOOTSTRAP, ownerId: "owner-2" },
      works: [v1.work],
      artifacts: [artifactFixture("art-sub-a", "同步字幕", "sub-rev-1", 1, "file", v1.work.id)],
      onRequest: url => (url.endsWith("/revisions/sub-rev-1") ? { status: 200, body: v1.rev } : null),
    });
    const view3 = render(
      <MemoryRouter initialEntries={["/agent/conv-w"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench storageOwner="owner-2" />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getAllByText("校对字幕正文 v1。").length).toBeGreaterThan(0));
    expect(await screen.findByRole("button", { name: "用这版字幕继续制作" })).toBeEnabled();
    expect(owner2Harness.calls.some(c => c.url.includes("/messages/commands/cmd-owner-1"))).toBe(false);
    view3.unmount();
  });

  it("同组两项均叫 v1 互不串用；A 断网切到 B 时不盲发 A 的继续命令而走核对", async () => {
    const srcA: ContentSource = { kind: "artifact_revision", artifactId: "art-a", revisionId: "art-a-rev-1", digest: "sha256:da1" };
    const srcB: ContentSource = { kind: "artifact_revision", artifactId: "art-b", revisionId: "art-b-rev-1", digest: "sha256:db1" };
    const work: Work = {
      id: "work-dual-v1",
      title: "双项同组作品",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T01:00:00.000Z",
      reviewGroups: [{
        id: "grp-dual",
        title: "脚本组",
        revision: 1,
        nextIntent: null,
        items: [
          { id: "item-a", label: "脚本甲", role: "content", required: true, draft: srcA, approved: srcA, finalizedSource: null, confirmationId: "ca", approvedAt: "2026-01-01T01:00:00.000Z" },
          { id: "item-b", label: "脚本乙", role: "content", required: true, draft: srcB, approved: srcB, finalizedSource: null, confirmationId: "cb", approvedAt: "2026-01-01T01:00:00.000Z" },
        ],
      }],
    };
    const harness = installStageRoutes({
      works: [work],
      artifacts: [
        artifactFixture("art-a", "脚本甲", "art-a-rev-1", 1, "script", work.id),
        artifactFixture("art-b", "脚本乙", "art-b-rev-1", 1, "script", work.id),
      ],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          return { status: 502, body: { code: "UNAVAILABLE", message: "请求超时" } };
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("art-a 正文 art-a-rev-1");
    await userEvent.click(await screen.findByRole("button", { name: "用这版脚本继续制作" }));
    await screen.findByRole("alert");
    const cmdA = (harness.calls.filter(c => c.method === "POST")[0]!.body as MessageInput).commandId;

    // 切换到同组同样叫 v1 的脚本乙：必须触发 GET 核对 cmdA，绝不能把 cmdA 盲发给脚本乙
    await userEvent.click(screen.getByRole("button", { name: /审阅已确认脚本乙/ }));
    await findCanvasText("art-b 正文 art-b-rev-1");
    await waitFor(() => expect(harness.calls.some(c => c.method === "GET" && c.url.endsWith(`/messages/commands/${cmdA}`))).toBe(true));
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(1);
    expect(await screen.findByText(/未查到上次按「脚本甲」v1 继续的受理记录/)).toBeInTheDocument();
  });

  it("S21-2 同一提案仅留一处可操作完整卡：展开右栏收起对话卡、定位并关闭恢复且不丢换模型草稿", async () => {
    const modelA = { providerId: "ark", modelId: "seedance-a", connectionId: "conn-a", configurationRevisionId: "cfg-a" };
    const modelB = { providerId: "ark", modelId: "seedance-b", connectionId: "conn-b", configurationRevisionId: "cfg-b" };
    const poolBootstrap: Bootstrap = {
      ...BOOTSTRAP,
      models: [
        ...BOOTSTRAP.models,
        { binding: modelA, name: "模型甲", connectionName: "火山方舟", kind: "video", features: [], availability: "configured", verificationNote: "ok", isDefault: true, costSummary: "¥1.00" },
        { binding: modelB, name: "模型乙", connectionName: "火山方舟", kind: "video", features: [], availability: "configured", verificationNote: "ok", isDefault: false, costSummary: "¥2.00" },
      ],
    };
    const proposal: Proposal = {
      ...proposalFixture("prop-single", "单卡验证提案", "work-single"),
      spec: {
        type: "paid_production",
        requestSource: { requestId: "req-1", messageId: "msg-1" },
        purpose: "production",
        workId: "work-single",
        title: "单卡验证提案",
        scope: "生成 1 条视频",
        inputSources: [],
        reviewInputs: [],
        defaultsAtPrepare: { video: modelA },
        selectionSources: [{ operationId: "op-v1", source: "default" }],
        operations: [{
          operationId: "op-v1",
          outputSlot: "video",
          kind: "video",
          model: modelA,
          inputs: [{ kind: "text", text: "海边日出" }],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 100 },
          priceKind: "estimate",
        }],
        finalOutput: { operationId: "op-v1", outputSlot: "video" },
        maxSpend: { currency: "CNY", amountMinor: 100 },
      },
    };
    const scriptRef: ContentSource = { kind: "artifact_revision", artifactId: "art-single", revisionId: "art-single-rev-1", digest: "sha256:s1" };
    installStageRoutes({
      bootstrap: poolBootstrap,
      works: [workFixture({ id: "work-single", title: "海边短片", stage: "content", content: { draft: scriptRef, approved: scriptRef, confirmationId: "conf-s" } })],
      artifacts: [artifactFixture("art-single", "海边脚本", "art-single-rev-1", 1, "script", "work-single")],
      proposals: [proposal],
      messages: [messageFixture({
        id: "msg-1",
        role: "assistant",
        text: "提案已准备好。",
        references: { artifacts: [], proposalIds: [proposal.id], runIds: [], materialBatchIds: [] },
      })],
    });
    renderAt("/agent/conv-w");

    // 默认在对话流原地确认，只有 1 个「使用默认模型并开始制作」
    await screen.findByRole("button", { name: "使用默认模型并开始制作" });
    expect(screen.getAllByRole("button", { name: "使用默认模型并开始制作" })).toHaveLength(1);
    expect(document.querySelectorAll(".frame-production-proposal")).toHaveLength(1);

    // 在对话卡展开「调整模型」，再展开右栏「制作提案 · 1」：页面仍仅 1 张完整卡，换模型编辑态完整保留
    await userEvent.click(screen.getByRole("button", { name: "调整模型" }));
    expect(screen.getByLabelText("选择本次视频模型")).toBeVisible();
    await userEvent.click(screen.getByText("制作提案 · 1"));
    expect(screen.getAllByRole("button", { name: "使用默认模型并开始制作" })).toHaveLength(1);
    expect(document.querySelectorAll(".frame-production-proposal")).toHaveLength(1);
    expect(document.querySelectorAll(".agent-proposals-list .frame-production-proposal")).toHaveLength(1);
    expect(screen.getByLabelText("选择本次视频模型")).toBeVisible();

    // 对话流改为简短摘要与定位入口（不复述会随时间过期的「待确认」），点击后聚焦右栏对应提案卡
    const chatRef = document.querySelector<HTMLElement>(`.agent-messages [data-proposal-ref="${proposal.id}"]`)!;
    expect(chatRef).toHaveTextContent("关联提案：单卡验证提案");
    expect(chatRef).not.toHaveTextContent("待确认");
    await userEvent.click(within(chatRef).getByRole("button", { name: "查看右侧提案" }));
    const stageItem = document.querySelector<HTMLElement>(`[data-proposal-item-id="${proposal.id}"]`)!;
    await waitFor(() => {
      expect(stageItem).toHaveAttribute("data-proposal-targeted", "true");
      expect(document.activeElement).toBe(stageItem);
    });

    // 关闭右栏「制作提案 · 1」：清理定位高亮，对话流恢复唯一完整卡与换模型编辑态
    await userEvent.click(screen.getByText("制作提案 · 1"));
    await waitFor(() => expect(document.querySelectorAll(".agent-proposals-list .frame-production-proposal")).toHaveLength(0));
    expect(screen.getAllByRole("button", { name: "使用默认模型并开始制作" })).toHaveLength(1);
    expect(document.querySelector(`.agent-messages [data-proposal-primary="${proposal.id}"]`)).not.toBeNull();
    expect(screen.getByLabelText("选择本次视频模型")).toBeVisible();
  });

  it("S21-2 多作品从 WorkStagePanel 精确定位 work+proposal.id 并键盘聚焦；切作品/关闭清理，缺失不指到第一张", async () => {
    const srcA: ContentSource = { kind: "artifact_revision", artifactId: "art-ma", revisionId: "art-ma-rev-1", digest: "sha256:ma1" };
    const srcB: ContentSource = { kind: "artifact_revision", artifactId: "art-mb", revisionId: "art-mb-rev-1", digest: "sha256:mb1" };
    const workA = workFixture({ id: "work-a", title: "作品甲", stage: "content", content: { draft: srcA, approved: srcA, confirmationId: "ca" } });
    const workB = workFixture({ id: "work-b", title: "作品乙", stage: "content", content: { draft: srcB, approved: srcB, confirmationId: "cb" } });
    // 故意让作品甲提案排第一、作品乙提案排第二，验证不会错指第一张
    const propA: Proposal = { ...proposalFixture("prop-a", "作品甲提案", workA.id), expiresAt: "2099-01-02T00:00:00.000Z" };
    const propB: Proposal = { ...proposalFixture("prop-b", "作品乙提案", workB.id), expiresAt: "2099-01-01T00:00:00.000Z" };
    const otherConvProposal = proposalFixture("prop-c2", "另一会话提案", "work-c2");
    const conv2: Conversation = { id: "conv-2", title: "第二会话", revision: 1, updatedAt: "2026-01-03T00:00:00.000Z" };
    const harness = installStageRoutes({
      works: [workA, workB],
      artifacts: [
        artifactFixture("art-ma", "脚本甲", "art-ma-rev-1", 1, "script", workA.id),
        artifactFixture("art-mb", "脚本乙", "art-mb-rev-1", 1, "script", workB.id),
      ],
      proposals: [propA, propB],
      messages: [messageFixture({
        id: "msg-multi",
        role: "assistant",
        text: "两件作品均有提案。",
        references: { artifacts: [], proposalIds: [propA.id, propB.id], runIds: [], materialBatchIds: [] },
      })],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/api/agent/v1/conversations")) {
          return { status: 200, body: { items: [conversationFixture("conv-w", "创作对话"), conv2], nextCursor: null, watermark: "wm-1" } };
        }
        if (call.method === "GET" && url.endsWith(`/conversations/${conv2.id}/snapshot`)) {
          return {
            status: 200,
            body: {
              conversation: conv2,
              eventCursor: `cursor-${conv2.id}`,
              activeRequestId: null,
              messages: { items: [messageFixture({ id: "msg-c2", role: "assistant", text: "新会话提案", references: { artifacts: [], proposalIds: [otherConvProposal.id], runIds: [], materialBatchIds: [] } })], nextCursor: null, watermark: "w2" },
              artifacts: { items: [], nextCursor: null, watermark: "w2" },
              proposals: { items: [otherConvProposal], nextCursor: null, watermark: "w2" },
              runs: { items: [], nextCursor: null, watermark: "w2" },
              works: [workFixture({ id: "work-c2", title: "第二会话作品" })],
              worksNextCursor: null,
              materialBatches: [],
            },
          };
        }
        if (call.method === "GET" && url.endsWith(`/conversations/${conv2.id}/edits`)) {
          return { status: 200, body: { items: [] } };
        }
        return null;
      },
    });
    renderAt("/agent/conv-w");
    await findCanvasText("art-ma 正文 art-ma-rev-1");

    // 切到作品乙并点击「查看制作提案」：精确高亮并键盘聚焦作品乙提案（而非排第一的作品甲提案），且滚动到卡片顶部以避开 sticky 顶栏
    await switchWork("作品乙");
    await findCanvasText("art-mb 正文 art-mb-rev-1");
    const scrollIntoViewSpy = vi.fn();
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;
    try {
      await userEvent.click(within(document.querySelector(".agent-review-actions") as HTMLElement).getByRole("button", { name: "查看制作提案" }));
      const itemA = document.querySelector<HTMLElement>('[data-proposal-item-id="prop-a"]')!;
      const itemB = document.querySelector<HTMLElement>('[data-proposal-item-id="prop-b"]')!;
      await waitFor(() => {
        expect(itemB).toHaveAttribute("data-proposal-targeted", "true");
        expect(document.activeElement).toBe(itemB);
      });
      expect(scrollIntoViewSpy).toHaveBeenCalledWith(expect.objectContaining({ block: "start" }));
      expect(itemA).not.toHaveAttribute("data-proposal-targeted");
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
    const itemA = document.querySelector<HTMLElement>('[data-proposal-item-id="prop-a"]')!;
    const itemB = document.querySelector<HTMLElement>('[data-proposal-item-id="prop-b"]')!;
    expect(document.querySelectorAll(".frame-production-proposal")).toHaveLength(2);

    // 切回作品甲：自动清理作品乙的定位高亮
    await switchWork("作品甲");
    await waitFor(() => expect(itemB).not.toHaveAttribute("data-proposal-targeted"));
    expect(itemA).not.toHaveAttribute("data-proposal-targeted");

    // 作品甲点击「查看制作提案」后关闭再重开：关闭清理高亮，手动重开不会残留旧目标
    await userEvent.click(within(document.querySelector(".agent-review-actions") as HTMLElement).getByRole("button", { name: "查看制作提案" }));
    await waitFor(() => expect(itemA).toHaveAttribute("data-proposal-targeted", "true"));
    await userEvent.click(screen.getByText("制作提案 · 2"));
    await userEvent.click(screen.getByText("制作提案 · 2"));
    expect(document.querySelector("[data-proposal-targeted='true']")).toBeNull();

    // 缺失目标或 workId 不匹配时精确返回 null，绝不回退第一张
    expect(matchProposalFocusTarget([propA, propB], { workId: workA.id, proposalId: "prop-missing" })).toBeNull();
    expect(matchProposalFocusTarget([propA, propB], { workId: workB.id, proposalId: propA.id })).toBeNull();
    expect(matchProposalFocusTarget([propA, propB], { workId: workB.id, proposalId: propB.id })).toBe(propB.id);

    // blockingRun 与到期/报价过期/digestChanged/换模未知同源优先级一致：跨过 expiresAt 后不再提示「等任务结束后再确认」
    const blockedProposal = {
      ...propA,
      expiresAt: "2026-06-01T02:00:00.000Z",
      blockingRun: { id: "run-1", title: "片头镜头", state: "running" as const },
    };
    const beforeExp = Date.parse("2026-06-01T01:00:00.000Z");
    const afterExp = Date.parse("2026-06-01T02:01:00.000Z");
    expect(describeReplyProposalBlock({ proposalId: blockedProposal.id, proposalDigest: blockedProposal.digest, proposal: blockedProposal, rebinding: false, rebindBlockKind: null, now: beforeExp }).notice)
      .toBe("可继续讨论，等「片头镜头」结束后再确认");
    expect(describeReplyProposalBlock({ proposalId: blockedProposal.id, proposalDigest: blockedProposal.digest, proposal: blockedProposal, rebinding: false, rebindBlockKind: null, now: afterExp }).notice)
      .toBe("提案已过期，不可确认；可继续讨论");
    expect(describeReplyProposalBlock({ proposalId: blockedProposal.id, proposalDigest: "old-digest", proposal: blockedProposal, rebinding: false, rebindBlockKind: null, now: afterExp }))
      .toMatchObject({ digestChanged: true, blocksAllSend: true });
    expect(describeReplyProposalBlock({ proposalId: blockedProposal.id, proposalDigest: blockedProposal.digest, proposal: blockedProposal, rebinding: false, rebindBlockKind: "unknown", now: afterExp }).notice)
      .toContain("报价更新结果未确认");

    // 切会话自动清理展开态与定位目标
    await userEvent.click(within(document.querySelector(".agent-review-actions") as HTMLElement).getByRole("button", { name: "查看制作提案" }));
    await waitFor(() => expect(document.querySelector('[data-proposal-item-id="prop-a"]')).toHaveAttribute("data-proposal-targeted", "true"));
    await userEvent.click(screen.getByRole("button", { name: "展开会话列表" }));
    await userEvent.click(await screen.findByText("第二会话"));
    await screen.findByText("新会话提案");
    expect(document.querySelector<HTMLDetailsElement>(".agent-proposals-list")?.open).toBe(false);
    expect(document.querySelector("[data-proposal-targeted='true']")).toBeNull();
    expect(document.querySelectorAll(".agent-messages .frame-production-proposal")).toHaveLength(1);
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(0);
  });

  it("S21-2 窄屏纯对话与抽屉收起/展开不失联；停留跨过到期时刻后完整卡过期且摘要/审阅不误导；普通认可仅发 approve", async () => {
    const listeners: Array<() => void> = [];
    let isNarrow = false;
    const matchSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      get matches() { return query.includes("960px") ? isNarrow : false; },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: (_type: string, cb: () => void) => { if (query.includes("960px")) listeners.push(cb); },
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    try {
      // 1) 窄屏无作品（#agent-preview 隐藏）：桌面展开右栏后缩为窄屏，对话立即恢复唯一完整卡
      const chatOnlyProp: Proposal = {
        ...proposalFixture("prop-narrow-chat", "纯对话提案", null),
        spec: {
          workId: null,
          title: "纯对话提案",
          inputRevisions: [],
          operations: [{
            operationId: "op-nc",
            outputSlot: "video",
            inputs: [{ kind: "text", text: "雨夜街景" }],
            kind: "video",
            model: BOOTSTRAP.models[0]!.binding,
            parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" },
            maxCreateAttempts: 1,
            quotePerAttempt: { currency: "CNY", amountMinor: 1200 },
            priceKind: "bounded",
          }],
          finalOutput: { operationId: "op-nc", outputSlot: "video" },
          maxSpend: { currency: "CNY", amountMinor: 1200 },
        },
      };
      installStageRoutes({
        works: [],
        proposals: [chatOnlyProp],
        messages: [messageFixture({
          id: "msg-nc",
          role: "assistant",
          text: "无作品纯对话提案",
          references: { artifacts: [], proposalIds: [chatOnlyProp.id], runIds: [], materialBatchIds: [] },
        })],
      });
      const narrowOnlyView = renderAt("/agent/conv-w");
      await screen.findByText("无作品纯对话提案");
      await userEvent.click(screen.getByText("制作提案 · 1"));
      expect(document.querySelectorAll(".agent-proposals-list .frame-production-proposal")).toHaveLength(1);
      expect(document.querySelectorAll(".agent-messages .frame-production-proposal")).toHaveLength(0);
      await act(async () => {
        isNarrow = true;
        for (const cb of listeners) cb();
      });
      await waitFor(() => expect(document.querySelectorAll(".agent-messages .frame-production-proposal")).toHaveLength(1));
      expect(document.querySelectorAll(".agent-proposals-list .frame-production-proposal")).toHaveLength(0);
      expect(screen.getByRole("button", { name: "确认制作" })).toBeEnabled();
      narrowOnlyView.unmount();

      // 2) 窄屏有作品抽屉收起/展开 + 确定性时钟跨过 Flow 实时报价到期(+10m)与 proposal.expiresAt(+120m)：
      // 先在右栏验证已过期卡，再显式展开对话抽屉并在抽屉内点「回复这份提案」验证双时点拦截与讨论放行，
      // 最后关闭抽屉重新查 DOM 核对右栏过期与摘要，兼容单树与自动开抽屉组合树。
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
      const flush = (ms = 20) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const srcDraft: ContentSource = { kind: "artifact_revision", artifactId: "art-exp", revisionId: "art-exp-rev-1", digest: "sha256:exp1" };
      const soonQuoteExpiresAt = "2026-06-01T00:10:00.000Z";
      const soonExpiresAt = "2026-06-01T02:00:00.000Z";
      const baseReadyProp = proposalFixture("prop-narrow", "即将过期提案", "work-narrow");
      const readyProp: Proposal = {
        ...baseReadyProp,
        expiresAt: soonExpiresAt,
        spec: {
          ...baseReadyProp.spec,
          operations: [{
            operationId: "op-flow-1",
            outputSlot: "video",
            inputs: [{ kind: "text", text: "海边风车" }],
            kind: "video",
            model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "flow", configurationRevisionId: "cfg-flow" },
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            maxCreateAttempts: 1,
            quotePerAttempt: { currency: "CNY", amountMinor: 0 },
            externalQuote: {
              channel: "flow_video",
              quoteId: "qt-narrow-1",
              unit: "flow_video_credits",
              credits: 10,
              maxCredits: 10,
              outputCount: 1,
              inputDigest: "dig-narrow-1",
              expiresAt: soonQuoteExpiresAt,
            },
            priceKind: "bounded",
          }],
          finalOutput: { operationId: "op-flow-1", outputSlot: "video" },
          maxSpend: { currency: "CNY", amountMinor: 0 },
        },
      };
      const expiredProp: Proposal = {
        ...proposalFixture("prop-expired", "超时过期提案", "work-expired"),
        state: "ready",
        expiresAt: "2020-01-01T00:00:00.000Z",
      };
      const workNarrow = workFixture({ id: "work-narrow", title: "窄屏作品", stage: "content", content: { draft: srcDraft, approved: srcDraft, confirmationId: "cn" } });
      const workExpired = workFixture({ id: "work-expired", title: "过期作品", stage: "content", content: { draft: srcDraft } });
      const harness = installStageRoutes({
        works: [workNarrow, workExpired],
        artifacts: [artifactFixture("art-exp", "脚本稿", "art-exp-rev-1", 1, "script", workNarrow.id)],
        proposals: [readyProp, expiredProp],
        messages: [messageFixture({
          id: "msg-narrow",
          role: "assistant",
          text: "提案消息。",
          references: { artifacts: [], proposalIds: [readyProp.id, expiredProp.id], runIds: [], materialBatchIds: [] },
        })],
      });
      renderAt("/agent/conv-w");
      await flush(30);
      expect(within(screen.getByRole("region", { name: "草稿与修改" })).getByText("art-exp 正文 art-exp-rev-1")).toBeVisible();

      // 先在右栏验证待确认定位与已过期卡，不依赖点回复是否自动开抽屉
      const narrowActionBar = document.querySelector(".agent-review-actions") as HTMLElement;
      expect(within(narrowActionBar).getByText("有制作提案待确认")).toBeVisible();
      fireEvent.click(within(narrowActionBar).getByRole("button", { name: "查看制作提案" }));
      await flush(30);
      expect(document.querySelector('[data-proposal-item-id="prop-narrow"]')).toHaveAttribute("data-proposal-targeted", "true");
      const expiredStageItem = document.querySelector<HTMLElement>('[data-proposal-item-id="prop-expired"]')!;
      expect(within(expiredStageItem).getByText("已过期")).toBeVisible();
      expect(within(expiredStageItem).queryByRole("button", { name: "确认制作" })).toBeNull();
      expect(document.querySelector('.agent-messages [data-proposal-ref="prop-expired"]')).toHaveTextContent("关联提案：超时过期提案 · 已过期");

      // 显式展开对话抽屉：抽屉接管 2 张完整卡，右栏不保留重复卡；在抽屉内点「回复这份提案」并输入「确认制作」
      fireEvent.click(screen.getByRole("button", { name: "展开对话" }));
      await flush(30);
      expect(document.querySelectorAll(".agent-messages .frame-production-proposal")).toHaveLength(2);
      expect(document.querySelectorAll(".agent-proposals-list .frame-production-proposal")).toHaveLength(0);
      const chatPrimaryNarrow = document.querySelector<HTMLElement>('.agent-messages [data-proposal-primary="prop-narrow"]')!;
      fireEvent.click(within(chatPrimaryNarrow).getByRole("button", { name: "回复这份提案" }));
      const chatInput = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息输入"]')!;
      const chatSend = document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      fireEvent.change(chatInput, { target: { value: "确认制作" } });
      expect(chatSend).toBeEnabled();

      // 推进时钟 +10m1s：跨过更早的 Flow externalQuote.expiresAt，审阅区与抽屉内回复提示即时转为「报价已过期」并禁用确认
      await flush(10 * 60 * 1000 + 1000);
      expect(within(narrowActionBar).getByText("制作提案报价已过期")).toBeVisible();
      expect(document.querySelector(".agent-chat .agent-target-chip")).toHaveTextContent("实时报价已过期");
      expect(chatSend).toBeDisabled();

      // 再推进 +111m（累计 +121m）：跨过 proposal.expiresAt，回复提示转为「提案已过期」且确认禁用，普通讨论仍放行
      await flush(111 * 60 * 1000);
      expect(document.querySelector(".agent-chat .agent-target-chip")).toHaveTextContent("提案已过期，不可确认");
      expect(chatSend).toBeDisabled();
      fireEvent.change(chatInput, { target: { value: "重新准备一份" } });
      expect(chatSend).toBeEnabled();
      fireEvent.change(chatInput, { target: { value: "" } });

      // 关闭抽屉回到右栏并重新查 DOM：右栏恢复完整卡且标「已过期」无开始按钮，聊天摘要不含过时「待确认」，审阅区清除待确认提示
      fireEvent.click(screen.getByRole("button", { name: "关闭对话" }));
      await flush(30);
      expect(document.querySelectorAll(".agent-proposals-list .frame-production-proposal")).toHaveLength(2);
      const reopenedNarrowStageItem = document.querySelector<HTMLElement>('[data-proposal-item-id="prop-narrow"]')!;
      expect(within(reopenedNarrowStageItem).getByText("已过期")).toBeVisible();
      expect(within(reopenedNarrowStageItem).queryByRole("button", { name: "确认制作" })).toBeNull();
      expect(document.querySelector('.agent-messages [data-proposal-ref="prop-narrow"]')).not.toHaveTextContent("待确认");
      expect(within(narrowActionBar).queryByText("有制作提案待确认")).toBeNull();
      expect(within(narrowActionBar).queryByText("制作提案报价已过期")).toBeNull();

      // 切到过期作品：提案已过期不再展示待确认提案提示，合资格中间稿提供「认可并继续 v1」与可发现的「仅认可 v1」且不矛盾提示；点「仅认可 v1」仅发 approve
      const workSelect = screen.getByRole("combobox", { name: "切换作品" });
      fireEvent.change(workSelect, { target: { value: workExpired.id } });
      await flush(30);
      const actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
      expect(within(actionBar).queryByText("仅认可，不自动制作")).toBeNull();
      expect(within(actionBar).queryByText("有制作提案待确认")).toBeNull();
      expect(within(actionBar).getByRole("button", { name: "认可并继续 内容草稿 v1" })).toBeVisible();
      const plainApprove = within(actionBar).getByRole("button", { name: /^认可 v1/ });
      expect(plainApprove).toHaveTextContent("仅认可 v1");
      fireEvent.click(plainApprove);
      await flush(30);
      expect(harness.calls.some(c => c.method === "POST" && c.url.endsWith("/messages"))).toBe(true);
      const post = harness.calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body as MessageInput;
      expect(post.reviewConfirmation).toMatchObject({ workId: workExpired.id, action: "approve" });
    } finally {
      vi.useRealTimers();
      matchSpy.mockRestore();
    }
  });
});

describe("S22 一步认可并继续与手机窄屏聚焦", () => {
  it("合资格中间稿显式一步「认可并继续」仅提交 1 次 approve_and_continue，保留草稿/意见、防重复点击且跨栏与刷新恢复不锁他作", async () => {
    const srcA: ContentSource = { kind: "artifact_revision", artifactId: "art-s22-a", revisionId: "art-s22-a-rev-2", digest: "sha256:s22-a2" };
    const srcB: ContentSource = { kind: "artifact_revision", artifactId: "art-s22-b", revisionId: "art-s22-b-rev-1", digest: "sha256:s22-b1" };
    const workA = workFixture({ id: "work-s22-a", title: "作品甲", stage: "content", content: { draft: srcA } });
    const workB = workFixture({ id: "work-s22-b", title: "作品乙", stage: "content", content: { draft: srcB } });
    let releasePost: (() => void) | null = null;
    const postBodies: MessageInput[] = [];
    const harness = installStageRoutes({
      works: [workA, workB],
      artifacts: [
        artifactFixture("art-s22-a", "作品甲脚本", "art-s22-a-rev-2", 2, "script", workA.id),
        artifactFixture("art-s22-b", "作品乙脚本", "art-s22-b-rev-1", 1, "script", workB.id),
      ],
      onRequest: async (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          const input = call.body as MessageInput;
          postBodies.push(input);
          await new Promise<void>(resolve => { releasePost = resolve; });
          const queuedMsg = messageFixture({
            id: "msg-ac-1",
            requestId: "req-ac-1",
            role: "user",
            state: "queued",
            text: input.text,
            // 对齐真实 conversation-store.ts rowToMessage 投影
            reviewContext: { workId: workA.id, groupId: "group-content", intent: "continue", itemId: "item-content", source: srcA },
          });
          harness.snapshot.messages.items = [queuedMsg];
          harness.snapshot.works[0] = workFixture({
            id: workA.id,
            title: workA.title,
            stage: "content",
            revision: 2,
            content: { draft: srcA, approved: srcA, confirmationId: "conf-ac-1", approvedAt: "2026-01-02T00:00:00.000Z" },
          });
          return { status: 202, body: { requestId: "req-ac-1", messageId: "msg-ac-1", state: "queued", replayed: false, runId: null } };
        }
        if (call.method === "GET" && url.endsWith("/messages/msg-ac-1")) {
          return { status: 200, body: harness.snapshot.messages.items[0] ?? null };
        }
        return null;
      },
    });

    const first = renderAt("/agent/conv-w");
    await findCanvasText("art-s22-a 正文 art-s22-a-rev-2");
    const actionBar = document.querySelector(".agent-review-actions") as HTMLElement;
    const approveOnlyBtn = within(actionBar).getByRole("button", { name: "认可 v2 · 内容草稿" });
    const approveContinueBtn = within(actionBar).getByRole("button", { name: "认可并继续 内容草稿 v2" });
    expect(approveOnlyBtn).toHaveTextContent("仅认可 v2");
    expect(approveContinueBtn).toHaveTextContent("认可并继续 v2");
    expect(approveContinueBtn).toHaveClass("agent-stage-primary");
    expect(within(actionBar).queryByText("仅认可，不自动制作")).toBeNull();

    // 输入未发送聊天草稿与稿旁意见，验证按钮提交绝不清空或代发
    await userEvent.type(screen.getByRole("textbox", { name: "消息输入" }), "保留我的聊天草稿");
    await userEvent.type(screen.getByRole("textbox", { name: "意见" }), "留给下一版的备忘");

    // 首次点击进入在途，紧接着连点与双击均不得重复提交
    const clickPromise = userEvent.click(approveContinueBtn);
    await waitFor(() => expect(postBodies).toHaveLength(1));
    expect(approveContinueBtn).toBeDisabled();
    expect(approveOnlyBtn).toBeDisabled();
    fireEvent.click(approveContinueBtn, { detail: 2 });
    await userEvent.click(approveContinueBtn);
    expect(postBodies).toHaveLength(1);

    // 跨栏切到作品乙：在途不锁其他作品
    await switchWork("作品乙");
    await findCanvasText("art-s22-b 正文 art-s22-b-rev-1");
    expect(screen.getByRole("button", { name: "认可并继续 内容草稿 v1" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "认可 v1 · 内容草稿" })).toBeEnabled();

    // 切回作品甲并放行回执
    await switchWork("作品甲");
    releasePost!();
    await clickPromise;

    expect(await screen.findByText("已加入队列，等待前面的请求完成。")).toBeVisible();
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留我的聊天草稿");
    expect(screen.getByRole("textbox", { name: "意见" })).toHaveValue("留给下一版的备忘");
    expect(postBodies[0]!.reviewConfirmation).toEqual({
      workId: workA.id,
      groupId: "group-content",
      action: "approve_and_continue",
      items: [{ itemId: "item-content", source: srcA }],
    });
    expect(postBodies[0]!.reviewContext).toBeNull();

    // 模拟刷新恢复：服务端快照中的排队消息继续维持在途提示，不重复亮出继续按钮
    first.unmount();
    renderAt("/agent/conv-w");
    expect(await screen.findByText("已加入队列，等待前面的请求完成。")).toBeVisible();
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(1);
  });

  it("合资格中间稿点「仅认可」严格只发 approve（0 次继续），不悄悄推进且本地不留继续槽", async () => {
    const src: ContentSource = { kind: "artifact_revision", artifactId: "art-only", revisionId: "art-only-rev-1", digest: "sha256:only1" };
    const work = workFixture({ id: "work-only", title: "仅认可测试", stage: "content", content: { draft: src } });
    const postBodies: MessageInput[] = [];
    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-only", "仅认可脚本", "art-only-rev-1", 1, "script", work.id)],
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith("/messages")) {
          const input = call.body as MessageInput;
          postBodies.push(input);
          harness.snapshot.works[0] = workFixture({
            id: work.id,
            title: work.title,
            stage: "content",
            revision: 2,
            content: { draft: src, approved: src, confirmationId: "conf-only-1", approvedAt: "2026-01-02T00:00:00.000Z" },
          });
          return { status: 202, body: { requestId: "req-only", messageId: "msg-only", state: "completed", replayed: false, runId: null } };
        }
        return null;
      },
    });

    renderAt("/agent/conv-w");
    await findCanvasText("art-only 正文 art-only-rev-1");
    expect(screen.getByRole("button", { name: "认可并继续 内容草稿 v1" })).toBeVisible();
    const onlyBtn = screen.getByRole("button", { name: "认可 v1 · 内容草稿" });
    expect(onlyBtn).toHaveTextContent("仅认可 v1");
    await userEvent.click(onlyBtn);

    await screen.findByRole("button", { name: "用这版脚本继续制作" });
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]!.reviewConfirmation).toEqual({
      workId: work.id,
      groupId: "group-content",
      action: "approve",
      items: [{ itemId: "item-content", source: src }],
    });
    expect(postBodies[0]!.reviewContext).toBeNull();
    expect(window.localStorage.getItem(continueStorageKey("conv-w", work.id, "group-content"))).toBeNull();
    expect(harness.calls.filter(c => c.method === "POST")).toHaveLength(1);
  });

  it("一步继续资格门槛、未读禁用与失败恢复/断线对账：503 立即回滚恢复，502 仅存 commandId 同版幂等重试，刷新/换版先只读核对", async () => {
    const v1: ContentSource = { kind: "artifact_revision", artifactId: "art-rec", revisionId: "art-rec-rev-1", digest: "sha256:rec1" };
    const v2: ContentSource = { kind: "artifact_revision", artifactId: "art-rec", revisionId: "art-rec-rev-2", digest: "sha256:rec2" };
    const work = workFixture({ id: "work-rec", title: "恢复对账", stage: "content", content: { draft: v1 } });
    let failReadV1 = true;
    let postBehavior: "503_no_model" | "502_unknown" | "ok" = "503_no_model";
    let receiptStatus: "503" | "404" | "200_failed" | "200_queued" = "503";
    const postBodies: MessageInput[] = [];
    const receiptGets: string[] = [];

    const harness = installStageRoutes({
      works: [work],
      artifacts: [artifactFixture("art-rec", "脚本", "art-rec-rev-1", 1, "script", work.id)],
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith("/revisions/art-rec-rev-1") && failReadV1) {
          return { status: 503, body: { code: "UNAVAILABLE", message: "暂不可读" } };
        }
        if (call.method === "GET" && url.includes("/messages/commands/")) {
          const cmdId = decodeURIComponent(url.split("/messages/commands/")[1]!);
          receiptGets.push(cmdId);
          if (receiptStatus === "503") return { status: 503, body: { code: "UNAVAILABLE", message: "核对暂不可用" } };
          if (receiptStatus === "404") return { status: 404, body: { code: "NOT_FOUND", message: "未找到受理记录" } };
          if (receiptStatus === "200_failed") {
            return { status: 200, body: { requestId: "req-old-failed", messageId: "msg-old-failed", state: "failed", replayed: false, runId: null } };
          }
          return { status: 200, body: { requestId: "req-reconciled", messageId: "msg-reconciled", state: "queued", replayed: false, runId: null } };
        }
        if (call.method === "POST" && url.endsWith("/messages")) {
          const input = call.body as MessageInput;
          postBodies.push(input);
          if (postBehavior === "503_no_model") {
            return { status: 503, body: { code: "CAPABILITY_UNAVAILABLE", message: "尚未配置可用的文本模型，暂不能继续后续工作；认可未写入。" } };
          }
          if (postBehavior === "502_unknown") {
            return { status: 502, body: { code: "UNAVAILABLE", message: "网络中断，结果未确认" } };
          }
          if (input.reviewConfirmation && !("kind" in input.reviewConfirmation) && input.reviewConfirmation.action === "approve") {
            harness.snapshot.works[0] = workFixture({
              id: work.id,
              title: work.title,
              stage: "content",
              revision: 3,
              content: { draft: v2, approved: v2, confirmationId: "conf-v2-only", approvedAt: "2026-01-03T00:00:00.000Z" },
            });
            return { status: 202, body: { requestId: "req-approve-v2", messageId: "msg-approve-v2", state: "completed", replayed: false, runId: null } };
          }
          return { status: 202, body: { requestId: "req-ok-v2", messageId: "msg-ok-v2", state: "queued", replayed: false, runId: null } };
        }
        return null;
      },
    });

    const first = renderAt("/agent/conv-w");
    // 1) 当前版读取失败（未读当前版）：绝不提供一步继续，普通认可禁用且保留「仅认可，不自动制作」
    await screen.findByText("草稿读取失败。");
    expect(screen.queryByRole("button", { name: /认可并继续/ })).toBeNull();
    expect(screen.getByRole("button", { name: "认可「内容草稿」" })).toBeDisabled();
    expect(screen.getByText("仅认可，不自动制作")).toBeVisible();

    // 重试读取成功后恢复一步继续与仅认可
    failReadV1 = false;
    await userEvent.click(screen.getByRole("button", { name: "重试读取草稿" }));
    await findCanvasText("art-rec 正文 art-rec-rev-1");
    const stepBtn = await screen.findByRole("button", { name: "认可并继续 内容草稿 v1" });
    expect(stepBtn).toBeEnabled();

    // 2) 503 CAPABILITY_UNAVAILABLE（明确拒绝回滚）：立即清槽恢复可用，不残留假缓存
    await userEvent.click(stepBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(/认可未写入/);
    expect(window.localStorage.getItem(continueStorageKey("conv-w", work.id, "group-content"))).toBeNull();
    await waitFor(() => expect(stepBtn).toBeEnabled());

    // 3) 502 结果未知：localStorage 仅存纯 commandId 字符串，同页同版重试严格复用同一 commandId
    postBehavior = "502_unknown";
    await userEvent.click(stepBtn);
    await waitFor(() => expect(postBodies).toHaveLength(2));
    const storedKey = continueStorageKey("conv-w", work.id, "group-content");
    const oldCommandId = postBodies[1]!.commandId;
    const storedRaw = window.localStorage.getItem(storedKey);
    expect(storedRaw).toBe(oldCommandId);
    expect(storedRaw).not.toContain("{");
    await waitFor(() => expect(stepBtn).toBeEnabled());
    await userEvent.click(stepBtn);
    await waitFor(() => expect(postBodies).toHaveLength(3));
    expect(postBodies[2]!.commandId).toBe(oldCommandId);

    // 4) 模拟刷新且稿件外部更新为 v2：绝不盲发旧 v1，先只读 GET 核对；
    // 503 核对失败禁止一步继续但保留单独认可与重新核对；
    // 核对 404（旧命令仍可能晚到）依然禁止一步推进、保留原旧槽，仅允许先单独认可，再由普通继续携带 supersedesCommandId 原子作废旧请求。
    clearInMemoryContinueCommands();
    first.unmount();
    harness.snapshot.works[0] = workFixture({ id: work.id, title: work.title, stage: "content", revision: 2, content: { draft: v2 } });
    harness.snapshot.artifacts.items[0] = artifactFixture("art-rec", "脚本", "art-rec-rev-2", 2, "script", work.id);

    const second = renderAt("/agent/conv-w");
    await userEvent.click(await screen.findByRole("button", { name: "查看最新稿" }));
    await findCanvasText("art-rec 正文 art-rec-rev-2");
    await waitFor(() => expect(receiptGets).toEqual([oldCommandId]));
    expect(await screen.findByRole("button", { name: "重新核对" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /认可并继续/ })).toBeNull();
    expect(screen.getByRole("button", { name: "认可 v2 · 内容草稿" })).toBeEnabled();
    expect(postBodies).toHaveLength(3);

    receiptStatus = "404";
    await userEvent.click(screen.getByRole("button", { name: "重新核对" }));
    expect(await screen.findByText(/未查到上次.*请先认可 v2/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /认可并继续/ })).toBeNull();
    expect(window.localStorage.getItem(storedKey)).toBe(oldCommandId);

    postBehavior = "ok";
    await userEvent.click(screen.getByRole("button", { name: "认可 v2 · 内容草稿" }));
    await waitFor(() => expect(postBodies).toHaveLength(4));
    expect(postBodies[3]!.reviewConfirmation).toEqual({
      workId: work.id,
      groupId: "group-content",
      action: "approve",
      items: [{ itemId: "item-content", source: v2 }],
    });
    // 单独认可绝不覆盖或清空未核销的旧继续槽
    expect(window.localStorage.getItem(storedKey)).toBe(oldCommandId);

    const continueV2Btn = await screen.findByRole("button", { name: "用 v2 继续" });
    await waitFor(() => expect(continueV2Btn).toBeEnabled());
    await userEvent.click(continueV2Btn);
    await waitFor(() => expect(postBodies).toHaveLength(5));
    expect(postBodies[4]!.commandId).not.toBe(oldCommandId);
    expect(postBodies[4]!.reviewConfirmation).toBeNull();
    expect(postBodies[4]!.reviewContext).toEqual({
      workId: work.id,
      groupId: "group-content",
      intent: "continue",
      itemId: "item-content",
      source: v2,
      supersedesCommandId: oldCommandId,
    });
    expect(window.localStorage.getItem(storedKey)).toBeNull();

    // 5) 已确认终态经 CAS 清除旧槽后，当前未认可新版重新开放一步「认可并继续 v2」并保留「查看上次进度」
    second.unmount();
    clearInMemoryContinueCommands();
    const terminalCmdId = "cmd-old-terminal-1";
    window.localStorage.setItem(storedKey, terminalCmdId);
    receiptStatus = "200_failed";
    harness.snapshot.works[0] = workFixture({ id: work.id, title: work.title, stage: "content", revision: 4, content: { draft: v2 } });
    renderAt("/agent/conv-w");
    await findCanvasText("art-rec 正文 art-rec-rev-2");
    await waitFor(() => expect(window.localStorage.getItem(storedKey)).toBeNull());
    expect(await screen.findByRole("button", { name: "查看上次进度" })).toBeVisible();
    const reopenedStepBtn = await screen.findByRole("button", { name: "认可并继续 内容草稿 v2" });
    expect(reopenedStepBtn).toBeEnabled();
    await userEvent.click(reopenedStepBtn);
    await waitFor(() => expect(postBodies).toHaveLength(6));
    expect(postBodies[5]!.reviewConfirmation).toEqual({
      workId: work.id,
      groupId: "group-content",
      action: "approve_and_continue",
      items: [{ itemId: "item-content", source: v2 }],
    });
  });

  it("手机窄屏聚焦当前稿与唯一下一步：审阅清单/素材/提案按需展开，数目状态、访问所有项目、Escape 与返回原位不丢，桌面常驻", async () => {
    const listeners: Array<() => void> = [];
    let isNarrow = true;
    const matchSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      get matches() { return query.includes("960px") ? isNarrow : false; },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: (_type: string, cb: () => void) => { if (query.includes("960px")) listeners.push(cb); },
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));

    try {
      const pendingSrc: ContentSource = { kind: "artifact_revision", artifactId: "art-m-plan", revisionId: "art-m-plan-rev-1", digest: "sha256:mp1" };
      const approvedSrc: ContentSource = { kind: "artifact_revision", artifactId: "art-m-script", revisionId: "art-m-script-rev-1", digest: "sha256:ms1" };
      const work: Work = {
        id: "work-mobile",
        title: "手机聚焦作品",
        revision: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        reviewGroups: [
          {
            id: "grp-script",
            title: "内容脚本",
            revision: 1,
            nextIntent: null,
            items: [{
              id: "item-script",
              label: "已认脚本",
              role: "content",
              required: true,
              draft: approvedSrc,
              approved: approvedSrc,
              finalizedSource: null,
              confirmationId: "conf-ms1",
              approvedAt: "2026-01-01T00:00:00.000Z",
            }],
          },
          {
            id: "grp-plan",
            title: "画面方案",
            revision: 1,
            nextIntent: null,
            items: [
              {
                id: "item-plan",
                label: "分镜方案",
                role: "plan",
                required: true,
                draft: pendingSrc,
                approved: null,
                finalizedSource: null,
                confirmationId: null,
                approvedAt: null,
              },
              {
                id: "item-wait",
                label: "配乐草稿",
                role: "music",
                required: false,
                draft: null,
                approved: null,
                finalizedSource: null,
                confirmationId: null,
                approvedAt: null,
              },
            ],
          },
        ],
      };
      const expiredProposal: Proposal = {
        ...proposalFixture("prop-mobile-1", "旧版制作提案", work.id),
        expiresAt: "2020-01-01T00:00:00.000Z",
      };
      installStageRoutes({
        works: [work],
        artifacts: [
          artifactFixture("art-m-script", "已认脚本", "art-m-script-rev-1", 1, "script", work.id),
          artifactFixture("art-m-plan", "分镜方案", "art-m-plan-rev-1", 1, "script", work.id),
        ],
        proposals: [expiredProposal],
        materialBatches: [batchIndexFixture("batch-m-1", "海边日落", "video", 1)],
        batchDetails: { "batch-m-1": batchFixture("batch-m-1", "海边日落", [candidateFixture("c-m-1", "浪花慢镜", "video")]) },
      });

      renderAt("/agent/conv-w");
      await findCanvasText("art-m-plan 正文 art-m-plan-rev-1");

      // 1) 手机首屏聚焦当前稿与主下一步，待审列表与素材默认折叠，底部轻量条准确显示数目状态；
      // 「仅认可」与主按钮「认可并继续」成对归组（主动作在右），且反馈入口「提意见」仍可达。
      const decisionPair = document.querySelector<HTMLElement>(".agent-review-actions .agent-review-decision-pair");
      expect(decisionPair).not.toBeNull();
      const pairButtons = within(decisionPair!).getAllByRole("button");
      expect(pairButtons.map(btn => btn.textContent?.trim())).toEqual(["仅认可 v1", "认可并继续 v1"]);
      expect(pairButtons[1]).toHaveClass("agent-stage-primary");
      expect(screen.getByRole("button", { name: "认可并继续 分镜方案 v1" })).toBeVisible();
      expect(screen.getByRole("button", { name: "认可 v1 · 分镜方案" })).toHaveTextContent("仅认可 v1");
      expect(screen.getByRole("button", { name: /提意见/ })).toBeEnabled();
      expect(document.querySelector(".agent-review-index-mobile-sheet")).toBeNull();
      const itemsTrigger = screen.getByRole("button", { name: /审阅清单.*待确认 1 · 等待 1 · 已确认 1/ });
      const materialsTrigger = screen.getByRole("button", { name: /素材.*1 批/ });
      expect(itemsTrigger).toHaveAttribute("aria-expanded", "false");
      expect(materialsTrigger).toHaveAttribute("aria-expanded", "false");
      expect(document.querySelector<HTMLDetailsElement>(".agent-proposals-list")?.open).toBe(false);

      // 2) 记录当前稿滚动位置，展开审阅清单查看全部项目，再按 Escape 回到当前稿并恢复滚动位置与焦点
      const draftScroll = document.querySelector<HTMLElement>(".agent-work-draft-scroll")!;
      draftScroll.scrollTop = 180;
      await userEvent.click(itemsTrigger);
      expect(document.querySelector(".agent-review-index-mobile-sheet")).not.toBeNull();
      expect(within(screen.getByRole("region", { name: "未确认" })).getByText("1 项")).toBeVisible();
      expect(within(screen.getByRole("region", { name: "未确认" })).getByRole("button", { name: /配乐草稿/ })).toBeVisible();
      expect(within(screen.getByRole("region", { name: "已确认成果" })).getByText("1 项")).toBeVisible();
      expect(within(screen.getByRole("region", { name: "已确认成果" })).getByRole("button", { name: "审阅已确认已认脚本" })).toBeVisible();

      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(document.querySelector(".agent-review-index-mobile-sheet")).toBeNull());
      await waitFor(() => {
        expect(draftScroll.scrollTop).toBe(180);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: /审阅清单/ }));
      });

      // 3) 展开素材按需查看并点击「返回当前稿」恢复焦点
      await userEvent.click(screen.getByRole("button", { name: /素材.*1 批/ }));
      expect(await screen.findByText("海边日落")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "返回当前稿" }));
      await waitFor(() => expect(document.querySelector(".agent-review-index-mobile-sheet")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /素材.*1 批/ })));

      // 4) 展开审阅清单并选择「已确认脚本」：自动收起清单并直达目标稿件
      await userEvent.click(screen.getByRole("button", { name: /审阅清单/ }));
      await userEvent.click(within(screen.getByRole("region", { name: "已确认成果" })).getByRole("button", { name: "审阅已确认已认脚本" }));
      await waitFor(() => expect(document.querySelector(".agent-review-index-mobile-sheet")).toBeNull());
      await findCanvasText("art-m-script 正文 art-m-script-rev-1");

      // 5) 提案按需展开并提供一键「收起提案，返回当前稿」
      await userEvent.click(screen.getByText("制作提案 · 1"));
      const collapseProposal = await screen.findByRole("button", { name: /收起提案，返回当前稿/ });
      await userEvent.click(collapseProposal);
      await waitFor(() => expect(document.querySelector<HTMLDetailsElement>(".agent-proposals-list")?.open).toBe(false));

      // 6) 切回桌面视口：恢复右侧常驻双区确认索引，隐藏手机底部触发栏
      await act(async () => {
        isNarrow = false;
        for (const cb of listeners) cb();
      });
      await waitFor(() => expect(document.querySelector(".agent-mobile-stage-bar")).toBeNull());
      expect(screen.getByRole("region", { name: "未确认" })).toBeVisible();
      expect(screen.getByRole("region", { name: "已确认成果" })).toBeVisible();
    } finally {
      matchSpy.mockRestore();
    }
  });
});
