import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { agentApi, recoverSnapshot } from "../src/client/agent/api.js";
import { loadDraft, saveDraft } from "../src/client/agent/workspace-state.js";
import { authApi, clearInitialBootstrap, notifyAuthenticationLoss, type StudioAuthSession } from "../src/client/auth-api.js";
import { AuthGate } from "../src/client/components/AuthGate.js";
import type {
  ArtifactHead, Bootstrap, Conversation, Message, Snapshot, UploadAttachment, UploadReceipt,
} from "../src/shared/agent/generated/contracts.js";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
  addEventListener() {}
  close() { this.closed = true; }
}

interface CallRecord {
  method: string;
  url: string;
  body: unknown;
}

const BOOTSTRAP: Bootstrap = {
  ownerId: "usr-alice",
  displayName: "Alice",
  accountRole: "admin",
  models: [{
    binding: { providerId: "pi-faux", modelId: "faux-text-1", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
    name: "Faux",
    kind: "text",
    features: [],
    availability: "configured",
    verificationNote: "ok",
    isDefault: true,
  }],
  skills: [],
};

function convFixture(id: string, title = "测试会话", revision = 1): Conversation {
  return { id, title, revision, updatedAt: "2026-01-01T00:00:00.000Z" };
}

function snapFixture(conv: Conversation, artifacts: ArtifactHead[] = []): Snapshot {
  return {
    conversation: conv,
    eventCursor: `cur-${conv.id}`,
    messages: { items: [], nextCursor: null, watermark: "wm-1" },
    artifacts: { items: artifacts, nextCursor: null, watermark: "wm-1" },
    runs: { items: [], nextCursor: null, watermark: "wm-1" },
    activeRequestId: null,
    proposals: { items: [], nextCursor: null, watermark: "wm-1" },
    works: [],
    worksNextCursor: null,
    materialBatches: [],
  };
}

function msgFixture(id: string, text: string, uploads?: UploadAttachment[]): Message {
  return {
    id,
    role: "user",
    text,
    requestId: "req-1",
    state: "completed",
    revision: 1,
    target: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    createdSequence: 1,
    references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
    kind: "chat",
    feedback: null,
    librarySelections: [],
    ...(uploads ? { uploads } : {}),
  };
}

function makeAttachment(idx: number, fileName: string, sizeBytes: number): UploadAttachment {
  return {
    source: { artifactId: `art-u-${idx}`, revisionId: `rev-u-${idx}` },
    blobId: `blob-u-${idx}`,
    mimeType: "video/mp4",
    durationMs: 2_000,
    facts: { fileName, sizeBytes, rights: "owned_or_licensed", width: 1280, height: 720, hasAudio: true },
  };
}

function installFetchRouter(options: {
  session: () => StudioAuthSession;
  login?: (username: string, password: string) => StudioAuthSession;
  logoutStatus?: number;
  conversations: Conversation[];
  snapshots: Record<string, Snapshot>;
  onRequest?: (url: string, call: CallRecord) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }> | null;
}) {
  const calls: CallRecord[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) as unknown : undefined;
    const call: CallRecord = { method, url, body };
    calls.push(call);
    const custom = await options.onRequest?.(url, call);
    if (custom) {
      return new Response(custom.body === undefined ? null : JSON.stringify(custom.body), {
        status: custom.status,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/auth/session") {
      return Response.json(options.session());
    }
    if (url === "/api/auth/login" && method === "POST") {
      const payload = body as { username: string; password: string };
      const next = options.login
        ? options.login(payload.username, payload.password)
        : { enabled: true as const, authenticated: true as const, username: payload.username, ownerId: `usr-${payload.username}` };
      return Response.json(next);
    }
    if (url === "/api/auth/logout" && method === "POST") {
      const status = options.logoutStatus ?? 204;
      return new Response(status === 204 ? null : JSON.stringify({ error: "expired" }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/agent/v1/bootstrap") {
      const current = options.session();
      const ownerId = current.enabled && current.authenticated ? current.ownerId : BOOTSTRAP.ownerId;
      return Response.json({ ...BOOTSTRAP, ownerId });
    }
    if (url === "/api/agent/v1/conversations") {
      return Response.json({ items: options.conversations, nextCursor: null, watermark: "wm-c" });
    }
    const snapMatch = /^\/api\/agent\/v1\/conversations\/([^/?]+)\/snapshot$/.exec(url);
    if (snapMatch && options.snapshots[snapMatch[1]!]) {
      return Response.json(options.snapshots[snapMatch[1]!]);
    }
    const convMatch = /^\/api\/agent\/v1\/conversations\/([^/?]+)$/.exec(url);
    if (convMatch && method === "GET") {
      const found = options.conversations.find(item => item.id === convMatch[1]);
      if (found) return Response.json(found);
    }
    if (url.startsWith("/api/agent/v1/profile/budget")) {
      return Response.json({
        personal: { conversation: null, day: null, month: null },
        workspace: { conversation: null, day: null, month: null },
      });
    }
    if (url.startsWith("/api/agent/v1/profile")) {
      return Response.json({ displayName: "Alice", accountRole: "admin" });
    }
    throw new Error(`未模拟请求: ${method} ${url}`);
  }));
  return calls;
}

function renderWithAuth(initialPath: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <AuthGate>
        {({ logout, ownerId }) => (
          <Routes key={ownerId}>
            <Route path="/agent" element={<AgentWorkbench onLogout={logout} storageOwner={ownerId} />} />
            <Route path="/agent/:conversationId" element={<AgentWorkbench onLogout={logout} storageOwner={ownerId} />} />
          </Routes>
        )}
      </AuthGate>
    </MemoryRouter>,
  );
}

async function loginAs(user: ReturnType<typeof userEvent.setup>, username: string, password = "secret") {
  await user.type(await screen.findByLabelText("用户名"), username);
  await user.type(screen.getByLabelText("密码"), password);
  await user.click(screen.getByRole("button", { name: "进入工作台" }));
}

function agentStorageKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const key = window.localStorage.key(i);
    if (key && (key.startsWith("vf:agent-") || key.startsWith("vf:agent:") || key === "vf:last-auth-user")) keys.push(key);
  }
  return keys;
}

describe("AuthGate + AgentWorkbench 同页 401 草稿与附件恢复", () => {
  beforeAll(async () => {
    await import("../src/client/components/LoginScreen.js");
  });

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  });

  afterEach(() => {
    cleanup();
    clearInitialBootstrap();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("被动 401 清理缓存但内存保留未过 300ms 防抖正文与可核实附件，同号重登对账恢复且取消自动发送", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-401-rec", "19件委托恢复");
    const otherConv = convFixture("conv-other", "其他会话");
    let currentRev = 1;
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    const receiptsByCommand = new Map<string, { digest: string; receipt: UploadReceipt }>();
    const file1 = new File([new Uint8Array([1, 2, 3, 4])], "clip-1.mp4", { type: "video/mp4" });
    const file2 = new File([new Uint8Array([5, 6, 7, 8])], "clip-2.mp4", { type: "video/mp4" });
    const digest1 = await agentApi.hashFile(file1);
    const digest2 = await agentApi.hashFile(file2);
    let resolveFile2Upload!: (receipt: UploadReceipt) => void;
    let uploadCallCount = 0;

    const calls = installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [conv, otherConv],
      snapshots: { [conv.id]: snapFixture(conv) },
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith(`/conversations/${conv.id}`)) {
          return { status: 200, body: { ...conv, revision: currentRev } };
        }
        const receiptMatch = /^\/api\/agent\/v1\/conversations\/([^/]+)\/uploads\/([^/?]+)\?digest=([a-f0-9]{64})$/.exec(url);
        if (call.method === "GET" && receiptMatch && receiptMatch[1] === conv.id) {
          const found = receiptsByCommand.get(decodeURIComponent(receiptMatch[2]!));
          if (found && found.digest === receiptMatch[3]) return { status: 200, body: found.receipt };
          return { status: 404, body: { code: "NOT_FOUND", message: "未入库", requestId: "r-404", retryAction: "none", currentRevisionId: null } };
        }
        if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
          const body = call.body as { text: string };
          return { status: 202, body: { receiptId: "rcpt-1", requestId: "req-1", messageId: "msg-restored", state: "completed", replayed: false, runId: null } };
        }
        if (call.method === "GET" && url.endsWith("/messages/msg-restored")) {
          return { status: 200, body: msgFixture("msg-restored", "未过300ms防抖的正文（补充）") };
        }
        return null;
      },
    });

    vi.spyOn(agentApi, "uploadFile").mockImplementation((_id, form) => {
      uploadCallCount += 1;
      if (form.file.name === file1.name) {
        currentRev += 1;
        const receipt: UploadReceipt = {
          conversation: { ...conv, revision: currentRev },
          attachment: makeAttachment(1, file1.name, file1.size),
        };
        receiptsByCommand.set(form.commandId, { digest: digest1, receipt });
        return Promise.resolve(receipt);
      }
      // file2 服务端其实已入库可查回执，但客户端在 401 前尚未收到应答。
      currentRev += 1;
      const receipt2: UploadReceipt = {
        conversation: { ...conv, revision: currentRev },
        attachment: makeAttachment(2, file2.name, file2.size),
      };
      receiptsByCommand.set(form.commandId, { digest: digest2, receipt: receipt2 });
      return new Promise<UploadReceipt>(resolve => { resolveFile2Upload = resolve; });
    });

    renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });

    const composer = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.drop(composer, { dataTransfer: { files: [file1, file2] } });
    await user.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(resolveFile2Upload).toBeTypeOf("function"));

    // 未过 300ms 防抖立即触发 401，且用户曾预约“传完发”。
    fireEvent.change(composer, { target: { value: "未过300ms防抖的正文" } });
    await user.click(screen.getByRole("button", { name: "上传完成后自动发送" }));
    expect(screen.getByText("已预约：素材上传完成后自动发送本条消息。")).toBeVisible();

    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    expect(agentStorageKeys()).toEqual([]);

    // 401 后末件回执晚到：绝不触发自动发送，也不得污染已清理的本地缓存。
    await act(async () => resolveFile2Upload([...receiptsByCommand.values()][1]!.receipt));
    expect(agentStorageKeys()).toEqual([]);
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(0);

    // 同号重登原会话：恢复正文，附件经现有回执接口核实对账（0 重传），不自动发送并明确提示待发送。
    await loginAs(user, "alice");
    const restoredComposer = await screen.findByRole("textbox", { name: "消息输入" });
    await waitFor(() => expect(restoredComposer).toHaveValue("未过300ms防抖的正文"));
    expect(screen.getByText(/已恢复.*待发送/)).toBeVisible();
    expect(screen.queryByText(/已预约/)).toBeNull();

    // 两件附件都经只读 GET /uploads 对账核实为已入库，不重新 uploadFile，也不主动读取其他会话。
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "查看附件 clip-1.mp4" })).toBeVisible();
      expect(screen.getByRole("button", { name: "查看附件 clip-2.mp4" })).toBeVisible();
    });
    expect(uploadCallCount).toBe(2);
    expect(calls.filter(c => c.method === "GET" && c.url.includes(`/conversations/${conv.id}/uploads/`))).toHaveLength(2);
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(0);
    expect(calls.some(c => c.url.includes(otherConv.id))).toBe(false);

    // 恢复后的草稿可编辑并由用户手动发出。
    fireEvent.change(restoredComposer, { target: { value: "未过300ms防抖的正文（补充）" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1));
    expect(calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body).toMatchObject({
      mode: "new",
      text: "未过300ms防抖的正文（补充）",
      uploads: [
        { artifactId: "art-u-1", revisionId: "rev-u-1" },
        { artifactId: "art-u-2", revisionId: "rev-u-2" },
      ],
    });
  });

  it("保留目标引用与锁点（不偷偷改成新作品），且不覆盖重登前已存在的新输入", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-bind", "引用锁点会话");
    const art: ArtifactHead = {
      id: "art-v1", title: "山路成片", kind: "video", revisionId: "rev-v1", revisionNumber: 1, workId: "work-1", updatedAt: "2026-01-01T00:00:00.000Z",
    };
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    window.localStorage.setItem("vf:last-auth-user", "usr-alice");
    saveDraft(conv.id, {
      text: "旧文本",
      targetArtifactId: art.id,
      targetRevisionId: art.revisionId,
      targetWorkId: art.workId,
      targetLabel: "山路成片 v1 · 00:12",
      targetTimeSec: 12,
    }, "usr-alice");

    const calls = installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [conv],
      snapshots: { [conv.id]: snapFixture(conv, [art]) },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
          return { status: 202, body: { receiptId: "rcpt-b", requestId: "req-b", messageId: "msg-b", state: "completed", replayed: false, runId: null } };
        }
        if (call.method === "GET" && url.endsWith("/messages/msg-b")) {
          return { status: 200, body: msgFixture("msg-b", "把 00:12 这里调亮") };
        }
        return null;
      },
    });

    renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    const composer = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.change(composer, { target: { value: "把 00:12 这里调亮" } });

    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();

    await loginAs(user, "alice");
    const restored = await screen.findByRole("textbox", { name: "消息输入" });
    await waitFor(() => expect(restored).toHaveValue("把 00:12 这里调亮"));
    expect(screen.getByText("针对：山路成片 v1 · 00:12")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1));
    expect(calls.find(c => c.method === "POST" && c.url.endsWith("/messages"))!.body).toMatchObject({
      text: "把 00:12 这里调亮",
      target: { artifactId: "art-v1", revisionId: "rev-v1", workId: "work-1" },
    });

    // 再次 401 后，若另一标签已以同号写入新草稿，本页重登不得覆盖新输入。
    fireEvent.change(restored, { target: { value: "本页待过期草稿" } });
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    window.localStorage.setItem("vf:last-auth-user", "usr-alice");
    saveDraft(conv.id, { text: "另一标签的新输入", targetArtifactId: null, targetRevisionId: null }, "usr-alice");

    await loginAs(user, "alice");
    const composerAfter = await screen.findByRole("textbox", { name: "消息输入" });
    await waitFor(() => expect(composerAfter).toHaveValue("另一标签的新输入"));
    expect(screen.queryByText(/已恢复.*待发送/)).toBeNull();
  });

  it("不恢复 pending/结果未知指令，同号重登只读核对 404/回执不明且不阻塞新草稿，无会话首页 /agent 不恢复", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-pending", "待确认指令");
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    let postedCommandId = "";
    let receiptCheckCount = 0;
    const calls = installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [conv],
      snapshots: { [conv.id]: snapFixture(conv) },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
          const body = call.body as { commandId: string; text: string };
          if (body.text === "结果未知的指令") {
            postedCommandId = body.commandId;
            return { status: 500, body: { code: "TEMPORARILY_UNAVAILABLE", message: "服务暂忙", requestId: "r-500", retryAction: "wait", currentRevisionId: null } };
          }
          return { status: 202, body: { receiptId: "rcpt-new", requestId: "req-new", messageId: "msg-new", state: "completed", replayed: false, runId: null } };
        }
        if (call.method === "GET" && url.endsWith("/messages/msg-new")) {
          return { status: 200, body: msgFixture("msg-new", "重登后的普通新草稿") };
        }
        const cmdMatch = /^\/api\/agent\/v1\/conversations\/([^/]+)\/messages\/commands\/([^/?]+)$/.exec(url);
        if (call.method === "GET" && cmdMatch && cmdMatch[1] === conv.id) {
          receiptCheckCount += 1;
          if (receiptCheckCount === 1) {
            return { status: 404, body: { code: "NOT_FOUND", message: "未找到命令回执", requestId: "r-404", retryAction: "none", currentRevisionId: null } };
          }
          return { status: 500, body: { code: "TEMPORARILY_UNAVAILABLE", message: "回执查询暂不可用", requestId: "r-500-chk", retryAction: "wait", currentRevisionId: null } };
        }
        return null;
      },
    });

    const view1 = renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "结果未知的指令" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByRole("button", { name: /重试上次发送/ })).toBeVisible();
    expect(postedCommandId).not.toBe("");

    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    expect(agentStorageKeys()).toEqual([]);

    await loginAs(user, "alice");
    await screen.findByRole("heading", { name: conv.title });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
    expect(screen.queryByRole("button", { name: /重试上次发送/ })).toBeNull();
    expect(screen.queryByText(/已恢复.*待发送/)).toBeNull();

    // 404 仅表示暂未查到受理回执，不得判定未发，也不静默重发。
    const notFoundNote = await screen.findByText(/暂未查到.*受理回执.*未确认是否已送达.*不会自动重发/);
    expect(notFoundNote).toBeVisible();
    expect(notFoundNote.textContent).not.toMatch(/尚未送达|未发送成功|确定未发/);
    const receiptCalls = () => calls.filter(c => c.method === "GET" && c.url.includes(`/conversations/${conv.id}/messages/commands/`));
    expect(receiptCalls().map(c => decodeURIComponent(c.url.split("/").at(-1)!))).toEqual([postedCommandId]);
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1);

    // 切后台再切回：不触发静默重发，状态保持稳定。
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1);

    // 点击重新核对：沿用原 commandId 只读复查，500 时展示简洁回执不明状态，不生成新 ID 也不重发。
    await user.click(screen.getByRole("button", { name: "重新核对" }));
    expect(await screen.findByText(/回执状态不明.*不会自动重发/)).toBeVisible();
    expect(receiptCalls().map(c => decodeURIComponent(c.url.split("/").at(-1)!))).toEqual([postedCommandId, postedCommandId]);
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1);

    // 不额外阻塞普通新草稿：用户可直接输入并发送新消息。
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "重登后的普通新草稿" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(2));
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))[1]!.body).toMatchObject({ text: "重登后的普通新草稿" });
    view1.unmount();

    // 无会话首页 /agent 401 后不恢复。
    window.localStorage.clear();
    renderWithAuth("/agent");
    const welcomeComposer = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent.change(welcomeComposer, { target: { value: "首页未建会话草稿" } });
    act(() => notifyAuthenticationLoss("/api/agent/v1/conversations", 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    await loginAs(user, "alice");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue(""));
    expect(screen.queryByText(/已恢复.*待发送/)).toBeNull();
  });

  it("手动退出（含 /api/auth/logout 返回 401）丢弃草稿，同号重登不恢复", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-logout", "手动退出会话");
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      logoutStatus: 401,
      conversations: [conv],
      snapshots: { [conv.id]: snapFixture(conv) },
    });

    renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "主动退出不应保留" } });

    await user.click(screen.getByRole("button", { name: "打开个人设置" }));
    await act(async () => { await vi.dynamicImportSettled(); });
    await user.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    expect(agentStorageKeys()).toEqual([]);

    await loginAs(user, "alice");
    await user.click(await screen.findByRole("button", { name: "返回当前对话" }));
    await screen.findByRole("heading", { name: conv.title });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
    expect(screen.queryByText(/已恢复.*待发送/)).toBeNull();
  });

  it("跨号登录立即丢弃前号内存草稿，新号不可见且后续切回前号亦不复活", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-cross", "跨号会话");
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [conv],
      snapshots: { [conv.id]: snapFixture(conv) },
    });

    renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "Alice 私有草稿" } });

    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();

    await loginAs(user, "bob");
    await screen.findByRole("heading", { name: conv.title });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
    expect(screen.queryByText(/已恢复.*待发送/)).toBeNull();

    // Bob 再次 401 后 Alice 回来，原跨号草稿已被销毁不得复活。
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    await loginAs(user, "alice");
    await screen.findByRole("heading", { name: conv.title });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
  });

  it("过期晚到：重复 401 不覆盖内存草稿、重登前旧请求的晚到 401 不踢出新会话、超 TTL 晚到重登不恢复", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-late", "过期晚到会话");
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    let releaseStale401!: () => void;
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [conv],
      snapshots: { [conv.id]: snapFixture(conv) },
      onRequest: (url, call) => {
        if (call.method === "GET" && url === "/api/agent/v1/artifacts/art-stale-req") {
          return new Promise(resolve => {
            releaseStale401 = () => resolve({
              status: 401,
              body: { code: "UNAUTHENTICATED", message: "旧会话已过期", requestId: "r-old-401", retryAction: "reauthenticate", currentRevisionId: null },
            });
          });
        }
        return null;
      },
    });

    renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "过期后防晚到草稿" } });

    // 发起一个属于旧认证代的在途请求，将在重登后才晚到返回 401。
    const staleReq = agentApi.readArtifactHead("art-stale-req").catch(() => undefined);
    await waitFor(() => expect(releaseStale401).toBeTypeOf("function"));

    // 首次 401 落到登录页，随后重复 401 晚到不得抹掉首次保留的草稿。
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    act(() => notifyAuthenticationLoss("/api/agent/v1/bootstrap", 401));

    await loginAs(user, "alice");
    const restored = await screen.findByRole("textbox", { name: "消息输入" });
    await waitFor(() => expect(restored).toHaveValue("过期后防晚到草稿"));

    // 旧会话请求的 401 在重登成功后晚到：必须被认证代际拦截，不得把新会话踢回登录页。
    await act(async () => { releaseStale401(); await staleReq; });
    expect(screen.queryByRole("heading", { name: "回到创作现场" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("过期后防晚到草稿");

    // 再次被动 401，但超过 TTL 很久后才重登：过期草稿必须丢弃，不得恢复。
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    now += 31 * 60 * 1000;
    await loginAs(user, "alice");
    await screen.findByRole("heading", { name: conv.title });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
    expect(screen.queryByText(/已恢复.*待发送/)).toBeNull();
  });

  it("在途发送遇同页 401：晚到 POST 不污染缓存，同号重登只读查回执 200 已受理后恢复快照进度且不重发", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-inflight", "在途发送对账");
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    let postedCommandId = "";
    let resolveInFlightPost!: (res: { status: number; body: unknown }) => void;
    let serverAccepted = false;

    const acceptedMessage: Message = {
      ...msgFixture("msg-inflight-ok", "在途发出的正式指令"),
      requestId: "req-inflight-1",
      state: "running",
    };

    const calls = installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [conv],
      snapshots: { [conv.id]: snapFixture(conv) },
      onRequest: (url, call) => {
        if (call.method === "GET" && url.endsWith(`/conversations/${conv.id}/snapshot`) && serverAccepted) {
          return {
            status: 200,
            body: {
              ...snapFixture(conv),
              activeRequestId: "req-inflight-1",
              messages: { items: [acceptedMessage], nextCursor: null, watermark: "wm-2" },
            },
          };
        }
        if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
          postedCommandId = (call.body as { commandId: string }).commandId;
          return new Promise(resolve => { resolveInFlightPost = resolve; });
        }
        const cmdMatch = /^\/api\/agent\/v1\/conversations\/([^/]+)\/messages\/commands\/([^/?]+)$/.exec(url);
        if (call.method === "GET" && cmdMatch && cmdMatch[1] === conv.id && decodeURIComponent(cmdMatch[2]!) === postedCommandId) {
          serverAccepted = true;
          return {
            status: 200,
            body: { receiptId: "rcpt-inf", requestId: "req-inflight-1", messageId: acceptedMessage.id, state: "running", replayed: true, runId: null },
          };
        }
        if (call.method === "GET" && url.endsWith(`/messages/${acceptedMessage.id}`)) {
          return { status: 200, body: acceptedMessage };
        }
        return null;
      },
    });

    renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "在途发出的正式指令" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(resolveInFlightPost).toBeTypeOf("function"));
    expect(postedCommandId).not.toBe("");

    // POST 仍在途时触发被动 401：清理缓存，仅在内存留一次待核 commandId（不存正文/附件）。
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    expect(agentStorageKeys()).toEqual([]);

    // 401 后旧在途 POST 晚到返回 202：绝不得回写 localStorage 污染登录态缓存。
    await act(async () => resolveInFlightPost({
      status: 202,
      body: { receiptId: "rcpt-inf", requestId: "req-inflight-1", messageId: acceptedMessage.id, state: "running", replayed: false, runId: null },
    }));
    expect(agentStorageKeys()).toEqual([]);

    // 同号重登：不恢复正文、不重发 POST，只读查 GET /messages/commands/:commandId 命中已受理并恢复快照与消息。
    await loginAs(user, "alice");
    expect(await screen.findByText("在途发出的正式指令")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
    expect(screen.queryByText(/暂未查到|回执状态不明|正在核对重新登录前/)).toBeNull();
    expect(calls.filter(c => c.method === "POST" && c.url.endsWith("/messages"))).toHaveLength(1);
    expect(calls.filter(c => c.method === "GET" && c.url.endsWith(`/messages/commands/${encodeURIComponent(postedCommandId)}`))).toHaveLength(1);
  });

  it("待核命令 ID 防护：换号/手动登出不串号不核对，卸载中止在途对账且晚到回执不触发后续读取", async () => {
    const user = userEvent.setup();
    const conv = convFixture("conv-guard", "对账防护会话");
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    let resolveLateReceipt!: (res: { status: number; body: unknown }) => void;
    let receiptAborted = false;

    const calls = installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [conv],
      snapshots: { [conv.id]: snapFixture(conv) },
      onRequest: (url, call) => {
        if (call.method === "POST" && url.endsWith(`/conversations/${conv.id}/messages`)) {
          return { status: 500, body: { code: "TEMPORARILY_UNAVAILABLE", message: "暂忙", requestId: "r-500", retryAction: "wait", currentRevisionId: null } };
        }
        if (call.method === "GET" && url.includes(`/conversations/${conv.id}/messages/commands/`)) {
          return new Promise(resolve => { resolveLateReceipt = resolve; });
        }
        return null;
      },
    });
    const origFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      if (String(input).includes(`/conversations/${conv.id}/messages/commands/`) && init?.signal) {
        init.signal.addEventListener("abort", () => { receiptAborted = true; });
      }
      return origFetch(input, init);
    }));

    // 1) 换号防护：Alice 待核命令在 401 后 Bob 登录绝不查 Alice 命令，随后 Alice 回来亦不复活。
    const r1 = renderWithAuth(`/agent/${conv.id}`);
    await screen.findByRole("heading", { name: conv.title });
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "Alice待核指令" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByRole("button", { name: /重试上次发送/ })).toBeVisible();
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    await loginAs(user, "bob");
    await screen.findByRole("heading", { name: conv.title });
    expect(calls.filter(c => c.url.includes("/messages/commands/"))).toHaveLength(0);
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    await loginAs(user, "alice");
    await screen.findByRole("heading", { name: conv.title });
    expect(calls.filter(c => c.url.includes("/messages/commands/"))).toHaveLength(0);

    // 2) 手动登出防护：主动退出后同号重登不核对。
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "登出前待核指令" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByRole("button", { name: /重试上次发送/ })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "打开个人设置" }));
    await act(async () => { await vi.dynamicImportSettled(); });
    await user.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    await loginAs(user, "alice");
    await user.click(await screen.findByRole("button", { name: "返回当前对话" }));
    await screen.findByRole("heading", { name: conv.title });
    expect(calls.filter(c => c.url.includes("/messages/commands/"))).toHaveLength(0);

    // 3) 卸载与晚到防护：重登后对账请求尚在途时卸载，立即 abort 且晚到 200 不再发任何后续请求。
    fireEvent.change(screen.getByRole("textbox", { name: "消息输入" }), { target: { value: "卸载晚到指令" } });
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByRole("button", { name: /重试上次发送/ })).toBeVisible();
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${conv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    await loginAs(user, "alice");
    await waitFor(() => expect(resolveLateReceipt).toBeTypeOf("function"));
    const callCountBeforeUnmount = calls.length;
    r1.unmount();
    expect(receiptAborted).toBe(true);
    await act(async () => resolveLateReceipt({
      status: 200,
      body: { receiptId: "rcpt-late", requestId: "req-late", messageId: "msg-late", state: "completed", replayed: true, runId: null },
    }));
    expect(calls.length).toBe(callCountBeforeUnmount);
  });

  it("多会话草稿在被动 401 后经 sessionStorage 同号重登恢复，换号或登出立即销毁", async () => {
    const user = userEvent.setup();
    const activeConv = convFixture("conv-active-draft", "当前草稿会话");
    const otherConv = convFixture("conv-bg-draft", "后台草稿会话");
    let session: StudioAuthSession = { enabled: true, authenticated: true, username: "alice", ownerId: "usr-alice" };
    installFetchRouter({
      session: () => session,
      login: username => {
        session = { enabled: true, authenticated: true, username, ownerId: `usr-${username}` };
        return session;
      },
      conversations: [activeConv, otherConv],
      snapshots: { [activeConv.id]: snapFixture(activeConv), [otherConv.id]: snapFixture(otherConv) },
    });

    // 登录后写入同账号后台会话草稿，同时在当前会话输入未发送正文后触发被动 401。
    renderWithAuth(`/agent/${activeConv.id}`);
    await screen.findByRole("heading", { name: activeConv.title });
    saveDraft(otherConv.id, { text: "后台未发完的脚本构想", targetArtifactId: null, targetRevisionId: null }, "usr-alice");
    const composer = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.change(composer, { target: { value: "当前会话构思" } });

    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${activeConv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    // 401 期间 localStorage 已彻底清空，且 sessionStorage 留存同号短期交接快照。
    expect(agentStorageKeys()).toEqual([]);
    expect(window.sessionStorage.getItem("vf:auth-recovery-stash")).toBeTruthy();

    // 同号重登：同时恢复当前会话草稿与后台其他会话的 localStorage 草稿。
    await loginAs(user, "alice");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("当前会话构思"));
    expect(loadDraft(otherConv.id, "usr-alice")?.text).toBe("后台未发完的脚本构想");

    // 再次 401 后换号为 bob：sessionStorage 交接与后台草稿全部销毁，bob 看不到任何 alice 草稿。
    act(() => notifyAuthenticationLoss(`/api/agent/v1/conversations/${activeConv.id}/snapshot`, 401));
    expect(await screen.findByRole("heading", { name: "回到创作现场" })).toBeInTheDocument();
    await loginAs(user, "bob");
    await screen.findByRole("heading", { name: activeConv.title });
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("");
    expect(loadDraft(otherConv.id, "usr-alice")).toBeNull();
    expect(window.sessionStorage.getItem("vf:auth-recovery-stash")).toBeNull();
  });

  it("recoverSnapshot 在页面可见且在线时超过 12 次后仍按 30s 持续慢重连，恢复成功即停止", async () => {
    vi.useFakeTimers();
    let reads = 0;
    let exhaustedCalls = 0;
    const stop = recoverSnapshot(
      async () => {
        reads += 1;
        return reads >= 15;
      },
      () => { exhaustedCalls += 1; },
    );

    // 6 次快试（1+2+4+8+15=30s）+ 9 次 30s 慢试（270s），第 15 次恢复成功。
    await vi.advanceTimersByTimeAsync(350_000);
    expect(reads).toBe(15);
    expect(exhaustedCalls).toBeGreaterThanOrEqual(1);
    // 恢复成功后不再继续调度。
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(15);
    stop();
  });
});
