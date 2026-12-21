import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authApi, clearInitialBootstrap } from "../src/client/auth-api.js";
import { setStudioTheme } from "../src/client/theme.js";
import LoginScreen from "../src/client/components/LoginScreen.js";
import { writeUploadBatch } from "../src/client/agent/draft-uploads.js";
import { agentStorageKey, loadDraftText, saveComposerDraft } from "../src/client/agent/workspace-state.js";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { FrameEmptyPreview, FrameWelcome } from "../src/client/agent/FramePresentation.js";
import { ExecutionRecord, TaskProgress } from "../src/client/agent/TaskProgress.js";

it("作品区键盘和拖入只交给原输入框，切换中不接收素材", async () => {
  const attach = vi.fn();
  const { container, rerender } = render(<FrameEmptyPreview onAttach={attach} />);
  const choose = screen.getByRole("button", { name: "选择素材" });
  choose.focus();
  await userEvent.keyboard("{Enter}");
  expect(attach).toHaveBeenCalledWith();
  const dataTransfer = { files: [new File(["clip"], "test.mov")], types: ["Files"] };
  fireEvent.dragOver(container.firstElementChild!, { dataTransfer });
  expect(screen.getByText("松开，添加到当前对话")).toBeInTheDocument();
  fireEvent.drop(container.firstElementChild!, { dataTransfer });
  expect(attach).toHaveBeenLastCalledWith(dataTransfer.files);
  rerender(<FrameEmptyPreview onAttach={attach} files={1} disabled />);
  fireEvent.drop(container.firstElementChild!, { dataTransfer });
  expect(attach).toHaveBeenCalledTimes(2);
  expect(screen.getByText("已选择 1 件素材")).toBeInTheDocument();
});

it("等待模型与失去同步分开显示，待确认时提供查看选段入口", () => {
  const common = { runs:[], messages:[], onOpenWork:vi.fn(), onOpenRun:vi.fn(), onStop:vi.fn(), onOpenEdit:vi.fn() };
  const waiting = { requestId:"req", sequence:1, phase:"thinking" as const, label:"等待模型响应", updatedAt:new Date(Date.now()-10000).toISOString() };
  const { rerender } = render(<TaskProgress {...common} activeRequestId="req" progress={waiting} />);
  expect(screen.getByText(/这次响应较慢/)).toBeInTheDocument();
  rerender(<TaskProgress {...common} activeRequestId="req" progress={waiting} disconnected />);
  expect(screen.queryByText(/这次响应较慢/)).toBeNull();
  rerender(<TaskProgress {...common} activeRequestId={null} progress={null} editStatus="选段等待确认" />);
  fireEvent.click(screen.getByRole("button",{name:"查看选段"}));
  expect(common.onOpenEdit).toHaveBeenCalledTimes(1);
});

it("S23-C：进度条直接显示服务端状态且避免“正在正在/正在已”重复前缀，纯对话完结不拼接进行中文案", () => {
  const now = new Date().toISOString();
  const common = { runs: [], messages: [], onOpenWork: vi.fn(), onOpenRun: vi.fn(), onStop: vi.fn(), onOpenEdit: vi.fn() };
  // 1) 服务端进度本身已带“正在”或“已”时不重复拼“正在”
  const { rerender } = render(
    <TaskProgress {...common} activeRequestId="req-auto-1" progress={{ requestId: "req-auto-1", sequence: 2, phase: "thinking", label: "正在生成回复", updatedAt: now }} />,
  );
  expect(screen.getByText("正在生成回复")).toBeInTheDocument();
  expect(screen.queryByText(/正在正在/)).toBeNull();

  rerender(
    <TaskProgress {...common} activeRequestId="req-auto-1" progress={{ requestId: "req-auto-1", sequence: 3, phase: "thinking", label: "已切换至 Beta Flash", updatedAt: now }} />,
  );
  expect(screen.getByText("已切换至 Beta Flash")).toBeInTheDocument();
  expect(screen.queryByText(/正在已切换/)).toBeNull();

  // 2) 纯对话完结保持简洁“已完成”，不把最后一条“正在生成回复”拼到完结状态
  const pureChatDone = {
    id: "u-done-1",
    requestId: "req-auto-1",
    role: "user" as const,
    text: "帮我写个开场",
    state: "completed" as const,
    revision: 1,
    target: null,
    createdAt: now,
    createdSequence: 1,
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
    kind: "chat" as const,
    feedback: null,
    librarySelections: [],
    execution: {
      startedAt: now,
      endedAt: now,
      completionReason: "finished" as const,
      progress: {
        requestId: "req-auto-1",
        sequence: 4,
        phase: "thinking" as const,
        label: "正在生成回复",
        updatedAt: now,
        steps: [],
      },
    },
  };
  const doneView = render(<ExecutionRecord message={pureChatDone} works={[]} />);
  expect(doneView.container.textContent).toBe("已完成");
  expect(doneView.container.textContent).not.toContain("正在生成回复");
  doneView.unmount();
});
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
    window.sessionStorage.clear();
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
    cleanup();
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

  it.each([true, false])("从 A 创建 B，回执前的输入和文件不写入 A，创建成功 %s", async success => {
    const a = makeConv("cnv-old", "旧会话"), b = makeConv("cnv-next", "新会话");
    let finish!: (value: Response) => void;
    const writes: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/bootstrap")) return jsonResponse(BOOTSTRAP);
      if (init?.method === "POST" && url.endsWith("/conversations")) return new Promise<Response>(resolve => { finish = resolve; });
      if (init?.method === "POST") writes.push(url);
      if (url.includes("/snapshot")) return jsonResponse(makeSnapshot(url.includes(a.id) ? a : b));
      return jsonResponse({ items: [a], nextCursor: null, watermark: "w" });
    }));
    render(<MemoryRouter initialEntries={["/agent/cnv-old"]}><Routes><Route path="/agent/:conversationId?" element={<AgentWorkbench />} /></Routes></MemoryRouter>);
    const box = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent.change(box, { target: { value: "A 保留" } });
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect(box).toHaveAttribute("readonly");
    fireEvent.change(box, { target: { value: "B 专用" } });
    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.compositionEnd(box, { data: "先别剪" });
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => "，我再看看" } });
    expect(box).toHaveValue("B 专用先别剪，我再看看");
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.drop(box, { dataTransfer: { files: [new File(["clip"], "b.mov")] } });
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /确认拥有/ })).toBeNull();
    finish(jsonResponse(success ? b : { code: "INVALID_INPUT", message: "创建失败" }, success ? 201 : 400));
    await waitFor(() => expect(box).not.toHaveAttribute("readonly"));
    expect(box).toHaveValue(success ? "B 专用先别剪，我再看看" : "A 保留");
    if (success) expect(await screen.findByText("b.mov")).toBeVisible();
    else expect(screen.getByRole("button", { name: "恢复新对话草稿" })).toBeEnabled();
    expect(writes).toEqual([]);
  });

  it("新建回执丢失后从首页恢复 B，不搬走另一次编辑的欢迎页草稿", async () => {
    const created = makeConv("cnv-lost-b", "新的会话");
    sessionStorage.setItem(agentStorageKey("pending-create", "new"), JSON.stringify({ text: "B 单独恢复", draftSendId: "lost-create" }));
    saveComposerDraft("new", { text: "后来在首页写的", draftSendId: "fresh-draft", targetArtifactId: null, targetRevisionId: null });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/bootstrap")) return jsonResponse(BOOTSTRAP);
      if (url.endsWith("/conversations") && init?.method === "POST") return jsonResponse(created, 201);
      if (url.includes("/snapshot")) return jsonResponse(makeSnapshot(created));
      return jsonResponse({ items: [], nextCursor: null, watermark: "w" });
    }));
    render(<MemoryRouter initialEntries={["/agent"]}><Routes><Route path="/agent/:conversationId?" element={<AgentWorkbench />} /></Routes></MemoryRouter>);
    await userEvent.setup().click(await screen.findByRole("button", { name: "恢复新对话草稿" }));
    await waitFor(() => expect(loadDraftText(created.id)?.text).toBe("B 单独恢复"));
    expect(loadDraftText("new")?.text).toBe("后来在首页写的");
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
    await waitFor(() => expect(textarea).not.toHaveAttribute("readonly"));

    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("不要吞掉我刚输入的内容");
    });
  });

  it("新会话地址已写入但原输入框尚未卸载，最后一次输入跟随新会话", async () => {
    const created = makeConv("cnv-transfer", "新的会话");
    const before = window.location.href;
    window.history.replaceState(null, "", "/agent");
    const push = window.history.pushState.bind(window.history);
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/bootstrap")) return jsonResponse(BOOTSTRAP);
      if (url.endsWith("/conversations") && init?.method === "POST") return jsonResponse(created, 201);
      if (url.includes("/snapshot")) return jsonResponse(makeSnapshot(created));
      return jsonResponse({ items: [], nextCursor: null, watermark: "w" });
    }));
    try {
      render(<BrowserRouter><Routes><Route path="/agent/:conversationId?" element={<AgentWorkbench />} /></Routes></BrowserRouter>);
      const composer = await screen.findByRole("textbox", { name: "消息输入" });
      vi.spyOn(window.history, "pushState").mockImplementation((state, unused, url) => {
        push(state, unused, url);
        fireEvent.change(composer, { target: { value: "自动剪辑，保留原声" } });
      });
      await user.click(screen.getByRole("button", { name: "新建对话" }));
      await waitFor(() => expect(window.location.pathname).toBe("/agent/cnv-transfer"));
      await waitFor(() => expect(composer).not.toHaveAttribute("readonly"));
      await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/cnv-transfer/snapshot"), expect.anything()));
      await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("自动剪辑，保留原声"));
    } finally { window.history.replaceState(null, "", before); }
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

  it("斜杠 `/` Skill 菜单支持键盘方向键与 Enter 选中而不误发消息，Esc 关闭后可正常发送", async () => {
    const user = userEvent.setup();
    const conv = makeConv("cnv-slash", "斜杠技能测试");
    const bootstrapWithSkills: Bootstrap = {
      ...BOOTSTRAP,
      skills: [
        { id: "storyboard", name: "分镜脚本", description: "拆解分镜" },
        { id: "short-drama", name: "情感短剧", description: "编排短剧" },
      ],
    };
    const postedMessages: string[] = [];

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/agent/v1/bootstrap")) return Promise.resolve(jsonResponse(bootstrapWithSkills));
      if (url.endsWith("/api/agent/v1/conversations") && method === "GET") return Promise.resolve(jsonResponse({ items: [conv], nextCursor: null, watermark: "w" }));
      if (url.includes("/conversations/cnv-slash/snapshot")) return Promise.resolve(jsonResponse(makeSnapshot(conv)));
      if (url.includes("/conversations/cnv-slash/messages") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        postedMessages.push(body.text ?? "");
        return Promise.resolve(jsonResponse({ requestId: "req-1", messageId: "msg-1", queued: false }, 202));
      }
      return Promise.resolve(jsonResponse({}));
    }));

    render(
      <MemoryRouter initialEntries={["/agent/cnv-slash"]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
        </Routes>
      </MemoryRouter>,
    );

    const textarea = await screen.findByRole("textbox", { name: "消息输入" });
    await user.type(textarea, "/");
    expect(screen.getByRole("listbox", { name: "快捷选择 Skill" })).toBeVisible();

    // 方向键下移到第二项并按 Enter 确认：应选中 Skill 且清空输入框，不触发 POST /messages；
    // 即使浏览器随后紧跟补发一次残留换行输入，也必须被屏蔽，紧接着再键入 / 仍可重新唤起菜单。
    await user.keyboard("{ArrowDown}{Enter}");
    fireEvent.change(textarea, { target: { value: "\n" } });
    expect(screen.getByRole("combobox", { name: "指定 Skill" })).toHaveValue("short-drama");
    expect(textarea).toHaveValue("");
    expect(postedMessages).toEqual([]);

    // Esc 关闭弹层后，按 Enter 可正常发送文本
    await user.type(textarea, "/story");
    expect(screen.getByRole("listbox", { name: "快捷选择 Skill" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "快捷选择 Skill" })).toBeNull();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(postedMessages).toEqual(["/story"]));
  });

  it("双主题切换同步更新 data-theme 与 meta[name=theme-color]", () => {
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.content = "#08090a";
      document.head.appendChild(meta);
    }
    setStudioTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(meta.getAttribute("content")).toBe("#fafafa");

    setStudioTheme("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(meta.getAttribute("content")).toBe("#08090a");
  });

  it("窄屏空对话设置 data-narrow-chat 占满全宽；作品库选材弹层挂载在 chat 外且点选条目后 Esc 仍可关闭", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn((query: string) => ({
        matches: /max-width:\s*960px/.test(query),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      const conv = makeConv("cnv-mobile", "移动端对话");
      const libItems: LibraryVideo[] = [
        {
          conversationId: "c1", workId: "w1", title: "雨夜街角", finalizedAt: "2026-12-06T12:00:00.000Z",
          video: { artifactId: "a1", revisionId: "r1" }, plan: null, content: null, originMessageId: null,
          narrationText: null, materials: [], project: null, projectFiles: [],
          reviewSources: [], provenanceStatus: "not_recorded",
        },
      ];
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/agent/v1/bootstrap")) return Promise.resolve(jsonResponse(BOOTSTRAP));
        if (url.endsWith("/api/agent/v1/conversations")) return Promise.resolve(jsonResponse({ items: [conv], nextCursor: null, watermark: "w" }));
        if (url.includes("/conversations/cnv-mobile/snapshot")) return Promise.resolve(jsonResponse(makeSnapshot(conv)));
        if (url.includes("/api/agent/v1/library/videos")) return Promise.resolve(jsonResponse({ items: libItems, nextCursor: null }));
        return Promise.resolve(jsonResponse({}));
      }));

      const { container } = render(
        <MemoryRouter initialEntries={["/agent/cnv-mobile"]}>
          <Routes>
            <Route path="/agent/:conversationId" element={<AgentWorkbench />} />
          </Routes>
        </MemoryRouter>,
      );

      await screen.findByRole("textbox", { name: "消息输入" });
      const root = container.querySelector(".agent-root");
      expect(root).toHaveAttribute("data-narrow-chat", "true");

      // 打开作品库选材弹窗：不能被困在 .agent-chat 层叠上下文内。
      await user.click(screen.getByRole("button", { name: "从作品库选择" }));
      const dialog = await screen.findByRole("dialog", { name: "从作品库选择" });
      expect(dialog.closest(".agent-chat")).toBeNull();

      // 点击条目触发列表按钮卸载后，按 Escape 仍必须关闭弹窗。
      await user.click(await screen.findByRole("button", { name: /雨夜街角/ }));
      expect(await screen.findByRole("button", { name: "换一个视频" })).toBeVisible();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "从作品库选择" })).toBeNull());
    } finally {
      Object.defineProperty(window, "matchMedia", { writable: true, value: originalMatchMedia });
    }
  });

  it("新对话欢迎区、首项创作示例与空画布图音入口文案", () => {
    const choose = vi.fn();
    const attach = vi.fn();
    const { container: welcomeBox, rerender: rerenderWelcome, unmount: unmountWelcome } = render(
      <FrameWelcome onChoose={choose} />,
    );
    expect(screen.getByRole("heading", { name: "今天，想一起做些什么？" })).toBeInTheDocument();
    expect(screen.getByText("说说你想做的视频，也可以发来素材让我剪。")).toBeInTheDocument();
    const onlineExamples = within(welcomeBox).getAllByRole("button");
    expect(onlineExamples[0]).toHaveTextContent("我想做一条视频，先一起聊聊想法");
    fireEvent.click(onlineExamples[0]!);
    expect(choose).toHaveBeenCalledWith("我想做一条视频，先一起聊聊想法");
    rerenderWelcome(<FrameWelcome simulated onChoose={choose} />);
    expect(within(welcomeBox).getAllByRole("button")[1]).toHaveTextContent("我想做一条视频，先一起聊聊想法");
    unmountWelcome();

    const { container: emptyBox, rerender: rerenderEmpty } = render(<FrameEmptyPreview onAttach={attach} />);
    expect(screen.getByRole("heading", { name: "有个想法就能做视频" })).toBeInTheDocument();
    expect(screen.getByText("在对话里说说想法，或拖入视频、参考图和音频。")).toBeInTheDocument();
    expect(screen.queryByText("有素材想剪？")).toBeNull();
    const mediaFiles = [
      new File(["png"], "ref.png", { type: "image/png" }),
      new File(["mp3"], "bgm.mp3", { type: "audio/mpeg" }),
    ];
    fireEvent.drop(emptyBox.firstElementChild!, { dataTransfer: { files: mediaFiles, types: ["Files"] } });
    expect(attach).toHaveBeenCalledWith(mediaFiles);
    rerenderEmpty(<FrameEmptyPreview onAttach={attach} files={2} />);
    expect(screen.getByText("素材已就绪。在对话里说说想怎么做，发送后开始处理。")).toBeInTheDocument();
  });

  it("FrameEmptyPreview 复用 pending 与派生标志，各状态单句收短、覆盖抽屉隐藏入口且不增设多余按钮", () => {
    const attach = vi.fn();
    const { container, rerender } = render(
      <FrameEmptyPreview onAttach={attach} files={4} pending={[{ phase: "selected" }, { phase: "selected" }]} />,
    );
    expect(screen.getByText("已选择 4 件素材")).toBeInTheDocument();
    expect(screen.getByText("先在对话框上方确认上传。")).toBeInTheDocument();
    expect(within(container.firstElementChild as HTMLElement).getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "继续添加素材" })).toBeInTheDocument();

    // 抽屉隐藏 / 聚焦审片时点明「对话」入口
    rerender(<FrameEmptyPreview onAttach={attach} files={4} pending={[{ phase: "selected" }]} chatHidden />);
    expect(screen.getByText("先展开「对话」，在输入框上方确认上传。")).toBeInTheDocument();

    // 传输中：区分可预约、已预约（不诱导重复点击）、未配置模型与混批态
    rerender(<FrameEmptyPreview onAttach={attach} files={4} pending={[{ phase: "uploading" }]} />);
    expect(screen.getByText("上传中，可以先写要求，点「传完发」。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={4} pending={[{ phase: "queued" }]} chatHidden />);
    expect(screen.getByText("上传中，可展开「对话」先写要求，点「传完发」。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={4} pending={[{ phase: "uploading" }]} autoSendArmed />);
    expect(screen.getByText("传完会自动发送，无需再点。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={4} pending={[{ phase: "uploading" }]} canSend={false} />);
    expect(screen.getByText("上传中，发送前请先配置文本模型。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={3} pending={[{ phase: "uploading" }, { phase: "failed" }]} />);
    expect(screen.getByText("部分素材失败，等传输结束后在对话中重试或移除。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={3} pending={[{ phase: "uploading" }, { phase: "selected" }]} />);
    expect(screen.getByText("上传中，新增素材请等传输结束后在对话框上方确认。")).toBeInTheDocument();

    // 失败、缺片核对与存储异常保持单句可行动提示
    rerender(<FrameEmptyPreview onAttach={attach} files={2} pending={[{ phase: "failed" }]} />);
    expect(screen.getByText("有素材上传失败，请在对话中重试或移除。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={2} pending={[{ phase: "failed" }]} chatHidden />);
    expect(screen.getByText("有素材上传失败，请展开「对话」重试或移除。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={1} hasPendingRecovery />);
    expect(screen.getByText("有素材待核对，请在对话框上方继续或移除。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={1} hasPendingRecovery chatHidden />);
    expect(screen.getByText("有素材待核对，请先展开「对话」继续或移除。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={1} storageUnreadable />);
    expect(screen.getByText("无法读取附件草稿，请恢复浏览器本地存储后重试。")).toBeInTheDocument();

    // 全部入库就绪后提示说说想怎么做、发送后开始处理（对图/音频/视频与折叠态均适用）
    rerender(<FrameEmptyPreview onAttach={attach} files={4} />);
    expect(screen.getByText("素材已就绪。在对话里说说想怎么做，发送后开始处理。")).toBeInTheDocument();

    rerender(<FrameEmptyPreview onAttach={attach} files={4} chatHidden />);
    expect(screen.getByText("素材已就绪。展开「对话」说说想怎么做，发送后开始处理。")).toBeInTheDocument();
  });

  it("一次添加 4 片的全流程状态切换：未确认→上传中可预约→已预约无需再点→失败重试→全部就绪", async () => {
    const user = userEvent.setup();
    let currentConv = makeConv("cnv-four", "四段实拍试用");
    const snapshot = makeSnapshot(currentConv);

    interface PendingXhr {
      fileName: string;
      sizeBytes: number;
      succeed: () => void;
      fail: (status?: number, message?: string) => void;
    }
    const pendingXhrs: PendingXhr[] = [];
    let uploadedSeq = 0;

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/agent/v1/bootstrap")) return Promise.resolve(jsonResponse(BOOTSTRAP));
      if (url.endsWith("/api/agent/v1/conversations") && method === "GET") {
        return Promise.resolve(jsonResponse({ items: [currentConv], nextCursor: null, watermark: "w" }));
      }
      if (url.endsWith(`/api/agent/v1/conversations/${currentConv.id}`) && method === "GET") {
        return Promise.resolve(jsonResponse(currentConv));
      }
      if (url.includes(`/conversations/${currentConv.id}/snapshot`)) {
        return Promise.resolve(jsonResponse({ ...snapshot, conversation: currentConv }));
      }
      return Promise.resolve(jsonResponse({}));
    }));

    vi.stubGlobal("XMLHttpRequest", class {
      upload: { onprogress?: ((e: ProgressEvent) => void) | null; onload?: (() => void) | null } = {};
      status = 0;
      response: unknown = null;
      responseType = "";
      onload: (() => void) | null = null;
      onloadend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {
        this.onabort?.();
        this.onloadend?.();
      }
      send(body: FormData) {
        const file = body.get("file") as File;
        pendingXhrs.push({
          fileName: file.name,
          sizeBytes: file.size,
          succeed: () => {
            uploadedSeq += 1;
            currentConv = { ...currentConv, revision: currentConv.revision + 1 };
            this.upload.onload?.();
            this.status = 201;
            this.response = {
              conversation: currentConv,
              attachment: {
                source: { artifactId: `art-up-${uploadedSeq}`, revisionId: `rev-up-${uploadedSeq}` },
                blobId: `blob-up-${uploadedSeq}`,
                mimeType: "video/mp4",
                durationMs: 15_000,
                facts: {
                  fileName: file.name,
                  sizeBytes: file.size,
                  rights: "owned_or_licensed",
                  width: 1080,
                  height: 1920,
                  hasAudio: true,
                },
              },
            };
            this.onload?.();
            this.onloadend?.();
          },
          fail: (status = 500, message = "模拟网关中断") => {
            this.status = status;
            this.response = {
              code: "TEMPORARILY_UNAVAILABLE",
              message,
              requestId: "req-fail",
              retryAction: "wait",
              currentRevisionId: null,
            };
            this.onload?.();
            this.onloadend?.();
          },
        });
      }
    });

    const { container } = render(
      <MemoryRouter initialEntries={[`/agent/${currentConv.id}`]}>
        <Routes>
          <Route path="/agent/:conversationId" element={<AgentWorkbench storageOwner={BOOTSTRAP.ownerId} />} />
        </Routes>
      </MemoryRouter>,
    );

    const composer = await screen.findByRole("textbox", { name: "消息输入" });
    const fourClips = [
      new File(["clip-1"], "clip1.mp4", { type: "video/mp4" }),
      new File(["clip-2"], "clip2.mp4", { type: "video/mp4" }),
      new File(["clip-3"], "clip3.mp4", { type: "video/mp4" }),
      new File(["clip-4"], "clip4.mp4", { type: "video/mp4" }),
    ];

    // 1. 一次添加 4 片：右侧空舞台提示先确认上传，绝不误导直接发送
    fireEvent.drop(composer, { dataTransfer: { files: fourClips } });
    const stage = () => container.querySelector(".agent-empty-workspace") as HTMLElement;
    await waitFor(() => expect(stage()).not.toBeNull());
    expect(within(stage()).getByRole("heading", { name: "已选择 4 件素材" })).toBeVisible();
    expect(within(stage()).getByText("先在对话框上方确认上传。")).toBeVisible();
    expect(within(stage()).queryByText("素材已就绪。在对话里说说想怎么做，发送后开始处理。")).toBeNull();
    expect(within(stage()).getAllByRole("button")).toHaveLength(1);

    // 2. 点击确认开始上传：提示可以先写要求并点「传完发」
    await user.click(screen.getByRole("button", { name: "确认拥有或获准使用，上传 4 个文件" }));
    await waitFor(() => expect(pendingXhrs).toHaveLength(1));
    expect(within(stage()).getByText("上传中，可以先写要求，点「传完发」。")).toBeVisible();

    // 4. 输入剪辑要求并点击「传完发」预约后，提示传完自动发送无需再点；取消预约后恢复可预约提示
    await user.type(composer, "剪成 20 秒节奏口播");
    await user.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(within(stage()).getByText("传完会自动发送，无需再点。")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "取消自动发送" }));
    expect(within(stage()).getByText("上传中，可以先写要求，点「传完发」。")).toBeVisible();

    // 5. 前 3 片成功、第 4 片失败：提示在对话中重试或移除
    pendingXhrs[0]!.succeed();
    await waitFor(() => expect(pendingXhrs).toHaveLength(2));
    pendingXhrs[1]!.succeed();
    await waitFor(() => expect(pendingXhrs).toHaveLength(3));
    pendingXhrs[2]!.succeed();
    await waitFor(() => expect(pendingXhrs).toHaveLength(4));
    pendingXhrs[3]!.fail(500, "上传网络中断");
    await waitFor(() => {
      expect(within(stage()).getByText("有素材上传失败，请在对话中重试或移除。")).toBeVisible();
    });

    // 6. 点击重试并成功后，4 片全部入库就绪，空舞台才切换为说说想怎么做、发送后开始处理
    await user.click(screen.getByRole("button", { name: "重试上传 1 个失败文件" }));
    await waitFor(() => expect(pendingXhrs).toHaveLength(5));
    pendingXhrs[4]!.succeed();
    await waitFor(() => {
      expect(within(stage()).getByRole("heading", { name: "已选择 4 件素材" })).toBeVisible();
      expect(within(stage()).getByText("素材已就绪。在对话里说说想怎么做，发送后开始处理。")).toBeVisible();
    });
  });

  it("竖屏窄屏与刷新缺片恢复：空舞台计入待核对素材且不诱导直接发送", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn((query: string) => ({
        matches: /max-width:\s*960px/.test(query),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      const conv = makeConv("cnv-portrait-recover", "竖屏实拍恢复");
      writeUploadBatch(conv.id, [{
        commandId: "cmd-orphan-clip",
        fileName: "orphan.mp4",
        mimeType: "video/mp4",
        sizeBytes: 4096,
        rights: "owned_or_licensed",
        createdAt: 1,
      }], BOOTSTRAP.ownerId);

      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/agent/v1/bootstrap")) return Promise.resolve(jsonResponse(BOOTSTRAP));
        if (url.endsWith("/api/agent/v1/conversations")) return Promise.resolve(jsonResponse({ items: [conv], nextCursor: null, watermark: "w" }));
        if (url.includes(`/conversations/${conv.id}/snapshot`)) return Promise.resolve(jsonResponse(makeSnapshot(conv)));
        return Promise.resolve(jsonResponse({}));
      }));

      const { container } = render(
        <MemoryRouter initialEntries={[`/agent/${conv.id}`]}>
          <Routes>
            <Route path="/agent/:conversationId" element={<AgentWorkbench storageOwner={BOOTSTRAP.ownerId} />} />
          </Routes>
        </MemoryRouter>,
      );

      const composer = await screen.findByRole("textbox", { name: "消息输入" });
      const stage = () => container.querySelector(".agent-empty-workspace") as HTMLElement;
      await waitFor(() => expect(stage()).not.toBeNull());
      expect(within(stage()).getByRole("heading", { name: "已选择 1 件素材" })).toBeInTheDocument();
      expect(within(stage()).getByText("有素材待核对，请在对话框上方继续或移除。")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "移除 orphan.mp4" }));
      fireEvent.drop(composer, {
        dataTransfer: {
          files: [
            new File(["1"], "p1.mp4", { type: "video/mp4" }),
            new File(["2"], "p2.mp4", { type: "video/mp4" }),
            new File(["3"], "p3.mp4", { type: "video/mp4" }),
            new File(["4"], "p4.mp4", { type: "video/mp4" }),
          ],
        },
      });
      await waitFor(() => {
        expect(within(stage()).getByRole("heading", { name: "已选择 4 件素材" })).toBeInTheDocument();
        expect(within(stage()).getByText("先在对话框上方确认上传。")).toBeInTheDocument();
      });
    } finally {
      Object.defineProperty(window, "matchMedia", { writable: true, value: originalMatchMedia });
    }
  });
});
