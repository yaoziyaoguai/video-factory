import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authApi, clearInitialBootstrap } from "../src/client/auth-api.js";
import LoginScreen from "../src/client/components/LoginScreen.js";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { WorkLibrary } from "../src/client/agent/WorkLibrary.js";
import type { Bootstrap, Conversation, LibraryVideo, Snapshot } from "../src/shared/agent/generated/contracts.js";

const BOOTSTRAP: Bootstrap = {
  ownerId: "owner-1",
  displayName: "测试创作者",
  accountRole: "admin",
  models: [
    {
      binding: { providerId: "google", modelId: "gemini-2.5-pro", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
      kind: "text",
      name: "Gemini",
      connectionName: "Google",
      availability: "configured",
      verificationNote: "",
      isDefault: true,
      features: [],
    },
  ],
  skills: [],
};

const makeConv = (id: string, title: string, updatedAt = "2026-12-07T04:00:00.000Z"): Conversation => ({
  id, title, revision: 1, updatedAt,
});

const makeSnapshot = (conversation: Conversation): Snapshot => ({
  conversation,
  eventCursor: `cursor-${conversation.id}`,
  messages: { items: [], nextCursor: null, watermark: "wm-1" },
  artifacts: { items: [], nextCursor: null, watermark: "wm-1" },
  runs: { items: [], nextCursor: null, watermark: "wm-1" },
  proposals: { items: [], nextCursor: null, watermark: "wm-1" },
  works: [],
  worksNextCursor: null,
  materialBatches: [],
  activeRequestId: null,
});

class QuietEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  addEventListener() {}
  close() {}
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Dogfood UI/UX & Root-Cause Regressions", () => {
  beforeEach(() => {
    clearInitialBootstrap();
    window.localStorage.clear();
    vi.stubGlobal("EventSource", QuietEventSource);
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    clearInitialBootstrap();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("authApi.authSession 并发调用去重为单次 HTTP 请求，避免首屏 ERR_ABORTED", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchSpy = vi.fn(() => new Promise<Response>(resolve => { resolveFetch = resolve; }));
    vi.stubGlobal("fetch", fetchSpy);

    const p1 = authApi.authSession();
    const p2 = authApi.authSession();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveFetch(jsonResponse({ enabled: true, authenticated: false }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ enabled: true, authenticated: false });
    expect(r2).toEqual({ enabled: true, authenticated: false });
  });

  it("LoginScreen 空提交输出清晰中文内联校验，不发无效登录请求", async () => {
    const user = userEvent.setup();
    const loginSpy = vi.spyOn(authApi, "login");
    render(<LoginScreen notice="" onAuthenticated={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "进入工作台" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请输入用户名和密码。");
    expect(loginSpy).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText("用户名"), "creator@example.com");
    await user.click(screen.getByRole("button", { name: "进入工作台" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请输入密码。");
    expect(loginSpy).not.toHaveBeenCalled();
  });

  it("新建会话竞态护航：异步创建期间敲下的草稿自动迁入新会话，不丢失输入", async () => {
    const user = userEvent.setup();
    let resolveCreate!: (res: Response) => void;
    const created = makeConv("cnv-race-1", "新的会话");

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/agent/v1/bootstrap")) return Promise.resolve(jsonResponse(BOOTSTRAP));
      if (url.endsWith("/api/agent/v1/conversations") && method === "GET") return Promise.resolve(jsonResponse({ items: [], nextCursor: null, watermark: "w" }));
      if (url.endsWith("/api/agent/v1/conversations") && method === "POST") {
        return new Promise<Response>(resolve => { resolveCreate = resolve; });
      }
      if (url.includes("/conversations/cnv-race-1/snapshot")) return Promise.resolve(jsonResponse(makeSnapshot(created)));
      return Promise.resolve(jsonResponse({}));
    }));

    render(
      <MemoryRouter initialEntries={["/agent"]}>
        <Routes>
          <Route path="/agent" element={<AgentWorkbench />} />
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    const textarea = await screen.findByRole("textbox", { name: "消息输入" });
    await user.click(screen.getByRole("button", { name: "新建对话" }));
    // 在 POST /conversations 尚未返回前就打字
    await user.type(textarea, "不要吞掉我刚输入的内容");
    resolveCreate(jsonResponse(created, 201));

    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("不要吞掉我刚输入的内容");
    });
  });

  it("会话抽屉支持即时搜索与两步内联删除（软归档），切换未缓存会话时显示骨架不闪欢迎页", async () => {
    const user = userEvent.setup();
    const convA = makeConv("cnv-a", "日落咖啡短片");
    const convB = makeConv("cnv-b", "轨道之上科普");
    const archived: string[] = [];
    let resolveSnapshotB!: (res: Response) => void;

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/agent/v1/bootstrap")) return Promise.resolve(jsonResponse(BOOTSTRAP));
      if (url.endsWith("/api/agent/v1/conversations") && method === "GET") {
        return Promise.resolve(jsonResponse({ items: [convA, convB].filter(c => !archived.includes(c.id)), nextCursor: null, watermark: "w" }));
      }
      if (url.endsWith("/api/agent/v1/conversations/cnv-a/archive") && method === "POST") {
        archived.push("cnv-a");
        return Promise.resolve(jsonResponse({ id: "cnv-a", archivedAt: "2026-12-07T05:00:00.000Z" }));
      }
      if (url.includes("/conversations/cnv-b/snapshot")) {
        return new Promise<Response>(resolve => { resolveSnapshotB = resolve; });
      }
      return Promise.resolve(jsonResponse({}));
    }));

    render(
      <MemoryRouter initialEntries={["/agent"]}>
        <Routes>
          <Route path="/agent" element={<AgentWorkbench />} />
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByRole("textbox", { name: "消息输入" });
    await user.click(screen.getByRole("button", { name: "切换侧栏" }));

    const list = screen.getByRole("navigation", { name: "会话列表" });
    expect(within(list).getByRole("button", { name: "日落咖啡短片" })).toBeVisible();
    expect(within(list).getByRole("button", { name: "轨道之上科普" })).toBeVisible();

    // 搜索过滤
    const search = screen.getByRole("searchbox", { name: "搜索对话" });
    await user.type(search, "咖啡");
    expect(within(list).getByRole("button", { name: "日落咖啡短片" })).toBeVisible();
    expect(within(list).queryByRole("button", { name: "轨道之上科普" })).toBeNull();

    // 两步删除确认
    await user.click(within(list).getByRole("button", { name: "删除会话" }));
    await user.click(within(list).getByRole("button", { name: "确认" }));
    await waitFor(() => expect(archived).toEqual(["cnv-a"]));

    await user.clear(search);
    expect(within(list).queryByRole("button", { name: "日落咖啡短片" })).toBeNull();

    // 点击未缓存会话 B：在快照返回前应显示骨架而不是空态欢迎标题
    await user.click(within(list).getByRole("button", { name: "轨道之上科普" }));
    expect(await screen.findByRole("status", { name: "正在加载会话内容" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "今天，想一起做些什么？" })).toBeNull();

    resolveSnapshotB(jsonResponse(makeSnapshot(convB)));
    expect(await screen.findByRole("heading", { name: "今天，想一起做些什么？" })).toBeInTheDocument();
  });

  it("WorkLibrary 支持按标题实时搜索与排序切换", async () => {
    const user = userEvent.setup();
    const items: LibraryVideo[] = [
      {
        conversationId: "c1", workId: "w1", title: "竹林微风", finalizedAt: "2026-12-06T12:00:00.000Z",
        video: { artifactId: "a1", revisionId: "r1" }, plan: null, content: null, originMessageId: null,
        narrationText: null, materials: [], project: null, projectFiles: [],
        reviewSources: [], provenanceStatus: "not_recorded",
      },
      {
        conversationId: "c2", workId: "w2", title: "阿尔卑斯日出", finalizedAt: "2026-12-05T12:00:00.000Z",
        video: { artifactId: "a2", revisionId: "r2" }, plan: null, content: null, originMessageId: null,
        narrationText: null, materials: [], project: null, projectFiles: [],
        reviewSources: [], provenanceStatus: "not_recorded",
      },
    ];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/agent/v1/library/videos")) return Promise.resolve(jsonResponse({ items, nextCursor: null }));
      return Promise.resolve(jsonResponse({}));
    }));

    render(
      <MemoryRouter>
        <WorkLibrary onBringIn={vi.fn()} bringTarget="new" />
      </MemoryRouter>,
    );

    expect(await screen.findByText("2 件定稿作品")).toBeVisible();
    await user.selectOptions(screen.getByRole("combobox", { name: "排序方式" }), "title");
    const cards = screen.getAllByRole("button").filter(b => b.className.includes("agent-library-item"));
    expect(cards[0]).toHaveTextContent("阿尔卑斯日出");
    expect(cards[1]).toHaveTextContent("竹林微风");

    await user.type(screen.getByRole("searchbox", { name: "搜索作品库" }), "竹林");
    expect(screen.getByText("显示 1 / 2 件")).toBeVisible();
    expect(screen.queryByText("阿尔卑斯日出")).toBeNull();
  });
});
