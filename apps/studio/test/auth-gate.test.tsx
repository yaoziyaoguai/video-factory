import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { authApi, clearInitialBootstrap, notifyAuthenticationLoss, takeInitialBootstrap } from "../src/client/auth-api.js";
import { agentApi, type Bootstrap } from "../src/client/agent/api.js";
import { AuthGate } from "../src/client/components/AuthGate.js";
import { loadDraft, saveDraft } from "../src/client/agent/workspace-state.js";

describe("AuthGate", () => {
  // 预热懒加载 LoginScreen（含 motion/react），避免高并发 Vitest 下首条 findByRole 在 1s 默认超时前仍停在 Suspense fallback。
  beforeAll(async () => {
    await import("../src/client/components/LoginScreen.js");
  });

  afterEach(() => {
    clearInitialBootstrap();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("turns a signed-out session into an accessible login and resumes the studio", async () => {
    const user = userEvent.setup();
    vi.spyOn(authApi, "authSession").mockResolvedValue({ enabled: true, authenticated: false });
    const login = vi.spyOn(authApi, "login").mockResolvedValue({ enabled: true, authenticated: true, username: "owner", ownerId: "usr-owner" });

    render(<AuthGate>{({ username }) => <div>创作台 {username}</div>}</AuthGate>);

    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "暗房里投影机映出的光束" })).toHaveAttribute("src", "/media/atelier/projector.webp");

    const passwordInput = screen.getByLabelText("密码");
    expect(passwordInput).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "显示密码" }));
    expect(passwordInput).toHaveAttribute("type", "text");
    await user.click(screen.getByRole("button", { name: "隐藏密码" }));
    expect(passwordInput).toHaveAttribute("type", "password");

    await user.click(screen.getByRole("button", { name: "切换到片头 02：成片定剪" }));
    expect(screen.getByRole("img", { name: "调色台上的胶片底片与监视器微光" })).toHaveAttribute("src", "/media/atelier/grading-desk.webp");
    await user.click(screen.getByRole("button", { name: "切换到片头 01：放映之前" }));
    expect(screen.getByRole("img", { name: "暗房里投影机映出的光束" })).toHaveAttribute("src", "/media/atelier/projector.webp");

    await user.type(screen.getByLabelText("用户名"), "owner");
    await user.type(passwordInput, "correct password");
    await user.click(screen.getByRole("button", { name: "进入工作台" }));

    expect(login).toHaveBeenCalledWith("owner", "correct password");
    expect(await screen.findByText("创作台 owner")).toBeInTheDocument();
  });

  it("does not interrupt local development when authentication is disabled", async () => {
    vi.spyOn(authApi, "authSession").mockResolvedValue({ enabled: false, authenticated: true });
    render(<AuthGate>{({ logout }) => <div>{logout ? "可退出" : "本地创作台"}</div>}</AuthGate>);
    expect(await screen.findByText("本地创作台")).toBeInTheDocument();
  });

  it("returns to login immediately when an authenticated API request reports an expired session", async () => {
    vi.spyOn(authApi, "authSession").mockResolvedValue({ enabled: true, authenticated: true, username: "owner", ownerId: "usr-owner" });
    render(<AuthGate>{({ username }) => <div>创作台 {username}</div>}</AuthGate>);
    expect(await screen.findByText("创作台 owner")).toBeInTheDocument();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ message: "请先登录 Frame。" }),
      { status: 401, headers: { "content-type": "application/json" } },
    )));
    await expect(agentApi.bootstrap()).rejects.toThrow("请先登录 Frame。");

    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
  });

  it("NEW-02 经 401 换号时清理前任的新会话草稿及旧版阅读位置", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    vi.spyOn(authApi, "authSession").mockResolvedValue({ enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" });
    vi.spyOn(authApi, "login").mockResolvedValue({ enabled: true, authenticated: true, username: "bob", ownerId: "usr-bob" });
    render(<AuthGate>{({ ownerId }) => <div>{ownerId} · {loadDraft("new", ownerId)?.text ?? "新草稿"}</div>}</AuthGate>);
    expect(await screen.findByText("usr-alice · 新草稿")).toBeInTheDocument();
    saveDraft("new", { text: "Alice 独立草稿", targetArtifactId: null, targetRevisionId: null }, "usr-alice");
    window.localStorage.setItem("vf:agent-reading:legacy", "private");
    window.localStorage.setItem("other-site-feature", "keep");
    expect(loadDraft("new", "usr-bob")).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: "请先登录。" }), {
      status: 401, headers: { "content-type": "application/json" },
    })));
    await expect(agentApi.bootstrap()).rejects.toThrow("请先登录。");
    await user.type(await screen.findByLabelText("用户名"), "bob");
    await user.type(screen.getByLabelText("密码"), "bob-fixture");
    await user.click(screen.getByRole("button", { name: "进入工作台" }));
    expect(await screen.findByText("usr-bob · 新草稿")).toBeInTheDocument();
    expect(window.localStorage.getItem("vf:agent:usr-alice:draft:new")).toBeNull();
    expect(window.localStorage.getItem("vf:agent-reading:legacy")).toBeNull();
    expect(window.localStorage.getItem("other-site-feature")).toBe("keep");
  });

  it("NEW-02 同一账号刷新保留已隔离草稿", async () => {
    window.localStorage.setItem("vf:last-auth-user", "usr-owner");
    saveDraft("new", { text: "自己没发完的草稿", targetArtifactId: null, targetRevisionId: null }, "usr-owner");
    vi.spyOn(authApi, "authSession").mockResolvedValue({ enabled: true, authenticated: true, username: "owner", ownerId: "usr-owner" });
    render(<AuthGate>{({ ownerId }) => <div>{loadDraft("new", ownerId)?.text}</div>}</AuthGate>);
    expect(await screen.findByText("自己没发完的草稿")).toBeInTheDocument();
  });

  it("returns to login when concurrent artifact reads both report 401", async () => {
    vi.spyOn(authApi, "authSession").mockResolvedValue({ enabled: true, authenticated: true, username: "owner", ownerId: "usr-owner" });
    render(<AuthGate>{({ username }) => <div>制作路由 {username}</div>}</AuthGate>);
    expect(await screen.findByText("制作路由 owner")).toBeInTheDocument();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ message: "请先登录 Frame。" }),
      { status: 401, headers: { "content-type": "application/json" } },
    )));

    await Promise.allSettled([
      agentApi.readRevision("art-a", "rev-a"),
      agentApi.readRevision("art-b", "rev-b"),
    ]);

    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
  });

  it.each([204, 401, 500, 503, "offline"] as const)("clears creative drafts and pending commands after logout %s", async status => {
    const values = new Map<string, string>();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        clear: () => values.clear(),
        get length() { return values.size; },
        getItem: (key: string) => values.get(key) ?? null,
        key: (index: number) => Array.from(values.keys())[index] ?? null,
        removeItem: (key: string) => values.delete(key),
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    const user = userEvent.setup();
    vi.spyOn(authApi, "authSession").mockResolvedValue({ enabled: true, authenticated: true, username: "owner", ownerId: "usr-owner" });
    vi.stubGlobal("fetch", status === "offline" ? vi.fn().mockRejectedValue(new TypeError("Network unavailable")) :
      vi.fn().mockResolvedValue(new Response(status === 204 ? null : status === 503 ? "正在发布，请稍后重试。" : JSON.stringify({ error: "服务端返回错误" }),
        { status, headers: { "content-type": status === 503 ? "text/plain" : "application/json" } })));
    window.localStorage.setItem("vf:last-auth-user", "usr-owner");
    window.localStorage.setItem("vf:agent-draft:conversation-1", "未发送草稿");
    window.localStorage.setItem("vf:agent-send:conversation-1", "待观察命令");
    window.localStorage.setItem("vf:unrelated", "保留");
    render(<AuthGate>{({ logout }) => <button type="button" onClick={() => void logout?.()}>退出</button>}</AuthGate>);

    await user.click(await screen.findByRole("button", { name: "退出" }));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    expect(window.localStorage.getItem("vf:agent-draft:conversation-1")).toBeNull();
    expect(window.localStorage.getItem("vf:agent-send:conversation-1")).toBeNull();
    if (status === 500 || status === 503 || status === "offline") expect(screen.getByRole("status")).toHaveTextContent("服务器未确认退出");
    expect(window.localStorage.getItem("vf:unrelated")).toBe("保留");
  });

  it("consumes piggybacked bootstrap once without extra GET and falls back to network afterwards", async () => {
    const initialBootstrap: Bootstrap = {
      ownerId: "usr-owner",
      displayName: "创作者",
      accountRole: "admin",
      models: [],
      skills: [],
    };
    const freshBootstrap: Bootstrap = {
      ...initialBootstrap,
      displayName: "刷新后的创作者",
    };
    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url === "/api/auth/session") {
        return new Response(JSON.stringify({
          enabled: true,
          authenticated: true,
          username: "owner",
          ownerId: "usr-owner",
          bootstrap: initialBootstrap,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "/api/agent/v1/bootstrap") {
        return new Response(JSON.stringify(freshBootstrap), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await authApi.authSession();
    expect(await agentApi.bootstrap()).toEqual(initialBootstrap);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 一次性交接已被消费，后续调用走真实 GET /api/agent/v1/bootstrap。
    expect(await agentApi.bootstrap()).toEqual(freshBootstrap);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/agent/v1/bootstrap", expect.objectContaining({ method: "GET" }));
  });

  it("expires unused initial bootstrap after TTL and clears it on unauthenticated session, logout, and 401 auth loss", async () => {
    const initialBootstrap: Bootstrap = {
      ownerId: "usr-owner",
      displayName: "创作者",
      accountRole: "admin",
      models: [],
      skills: [],
    };
    const jsonResponse = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ enabled: false, authenticated: true, bootstrap: initialBootstrap }))
      .mockResolvedValueOnce(jsonResponse({ enabled: false, authenticated: true, bootstrap: initialBootstrap }))
      .mockResolvedValueOnce(jsonResponse({ enabled: true, authenticated: false }))
      .mockResolvedValueOnce(jsonResponse({ enabled: true, authenticated: true, username: "owner", ownerId: "usr-owner", bootstrap: initialBootstrap }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ enabled: true, authenticated: true, username: "owner", ownerId: "usr-owner", bootstrap: initialBootstrap })));

    // 超过 5s 窗口后自动作废。
    await authApi.authSession();
    vi.advanceTimersByTime(5_001);
    expect(takeInitialBootstrap()).toBeNull();

    // 未登录会话清理旧交接数据。
    await authApi.authSession();
    await authApi.authSession();
    expect(takeInitialBootstrap()).toBeNull();

    // 主动登出清理未消费的 bootstrap。
    await authApi.authSession();
    await authApi.logout();
    expect(takeInitialBootstrap()).toBeNull();

    // 401 鉴权失效清理未消费的 bootstrap。
    await authApi.authSession();
    notifyAuthenticationLoss("/api/agent/v1/conversations", 401);
    expect(takeInitialBootstrap()).toBeNull();
  });

  it("deduplicates concurrent in-flight bootstrap, first-page conversation list, and snapshot GETs", async () => {
    const bootstrap: Bootstrap = {
      ownerId: "usr-owner",
      displayName: "创作者",
      accountRole: "admin",
      models: [],
      skills: [],
    };
    const resolvers = new Map<string, () => void>();
    const fetchMock = vi.fn<typeof fetch>(input => {
      const url = String(input);
      return new Promise<Response>(resolve => {
        const respond = () => {
          if (url === "/api/agent/v1/bootstrap") {
            resolve(new Response(JSON.stringify(bootstrap), { status: 200, headers: { "content-type": "application/json" } }));
          } else if (url.startsWith("/api/agent/v1/conversations?cursor=")) {
            resolve(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200, headers: { "content-type": "application/json" } }));
          } else if (url === "/api/agent/v1/conversations") {
            resolve(new Response(JSON.stringify({ items: [], nextCursor: "cur-2" }), { status: 200, headers: { "content-type": "application/json" } }));
          } else if (url === "/api/agent/v1/conversations/conv-1/snapshot") {
            resolve(new Response(JSON.stringify({ conversation: { id: "conv-1" } }), { status: 200, headers: { "content-type": "application/json" } }));
          } else {
            throw new Error(`unexpected url: ${url}`);
          }
        };
        resolvers.set(`${url}#${fetchMock.mock.calls.length}`, respond);
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const b1 = agentApi.bootstrap();
    const b2 = agentApi.bootstrap();
    const c1 = agentApi.listConversations();
    const c2 = agentApi.listConversations();
    const cPage2 = agentApi.listConversations("cur-2");
    const s1 = agentApi.snapshot("conv-1");
    const s2 = agentApi.snapshot("conv-1");

    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const resolve of resolvers.values()) resolve();
    const [br1, br2, cr1, cr2, crPage2, sr1, sr2] = await Promise.all([b1, b2, c1, c2, cPage2, s1, s2]);
    expect(br1).toEqual(bootstrap);
    expect(br2).toEqual(bootstrap);
    expect(cr1.nextCursor).toBe("cur-2");
    expect(cr2.nextCursor).toBe("cur-2");
    expect(crPage2.nextCursor).toBeNull();
    expect(sr1).toEqual(sr2);

    // 结清后再次读取会重新发起真实请求，不缓存过期数据。
    resolvers.clear();
    const b3 = agentApi.bootstrap();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const resolve of resolvers.values()) resolve();
    expect(await b3).toEqual(bootstrap);
  });
});
