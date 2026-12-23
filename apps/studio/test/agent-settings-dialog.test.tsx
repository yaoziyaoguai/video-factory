import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FrameSettings } from "../src/client/agent/FrameSettings.js";
import type { AvailableProviderModels, ProviderConnectionSettings, SaveProviderConnection, TextModelCapability } from "../src/shared/agent/generated/contracts.js";

// 同一连接可承载多种用途。读取目录不写库，切换默认型号只提交一次。

const fixture = (): ProviderConnectionSettings => ({ revision: 1, connections: [
  { id: "provider-openai", name: "我的 OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "synthetic-shared-key", credentialConfigured: true, enabled: true, models: [
    { id: "first", name: "型号甲", modelId: "alpha", kind: "text", features: ["适合长文"], contextWindowTokens: 32000, maxOutputTokens: 1000, enabled: true, isDefault: true, thinkingLevel: "default" },
    { id: "second", name: "型号乙", modelId: "beta", kind: "text", features: [], contextWindowTokens: 32000, maxOutputTokens: 1000, enabled: true, isDefault: false, thinkingLevel: "default" },
    { id: "third", name: "型号丙", modelId: "gamma", kind: "text", features: [], contextWindowTokens: 64000, maxOutputTokens: 2000, enabled: true, isDefault: false, thinkingLevel: "default" },
  ] },
  { id: "provider-ark", name: "火山引擎", protocol: "ark", baseUrl: "https://ark.example.com/v1", apiKey: "synthetic-ark-key", credentialConfigured: true, enabled: true, models: [
    { id: "video-one", name: "视频甲", modelId: "faux-video", kind: "video", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: false },
  ] },
  { id: "provider-ark2", name: "另一家视频", protocol: "ark", baseUrl: "https://two.example.com/v1", apiKey: "synthetic-ark2-key", credentialConfigured: true, enabled: true, models: [
    { id: "video-two", name: "视频乙", modelId: "faux-video-2", kind: "video", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: false },
  ] },
], modelStatuses: [
  { modelEntryId: "first", unavailableReason: null, thinking: null },
  { modelEntryId: "second", unavailableReason: null, thinking: null },
  { modelEntryId: "third", unavailableReason: null, thinking: null },
  { modelEntryId: "video-one", unavailableReason: null, thinking: null },
  { modelEntryId: "video-two", unavailableReason: null, thinking: null },
] });

function capability(context: number | null, output: number | null, recommendedOutput: number | null): TextModelCapability {
  return {
    contextWindow: { reference: context, source: context === null ? null : "pi_catalog", account: null },
    maxOutput: { reference: output, source: output === null ? null : "pi_catalog", account: null },
    thinking: context === null ? null : { levels: ["off", "low", "medium", "high"], defaultLevel: "medium" },
    thinkingSource: context === null ? null : "pi_catalog",
    recommendation: { contextWindowTokens: context, maxOutputTokens: recommendedOutput, thinkingLevel: "default" },
    unavailableReason: null, requestOutputMinimum: 16, requestOutputUsesProviderDefault: false,
  };
}

const directory = (): AvailableProviderModels => ({ models: [
  { id: "alpha", name: "甲目录名", kinds: ["text"], status: "listed", contextWindowTokens: 32000, maxOutputTokens: 4000, textCapability: capability(32000, 4000, 4000) },
  { id: "from-supplier", name: "来自供应商", kinds: ["text"], status: "listed", contextWindowTokens: 128000, maxOutputTokens: 8000, textCapability: capability(128000, 8000, 8000) },
  { id: "retired-one", name: "已下线", kinds: ["text"], status: "retired", contextWindowTokens: null, maxOutputTokens: null },
  { id: "faux-video-2", name: "视频乙", kinds: ["video"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
], hasMore: false, syncedAt: "2026-10-31T06:00:00Z" });

function routes(options: { directory?: (url: string) => Response | Promise<Response>; probe?: (url: string) => Response; failRead?: boolean; settings?: ProviderConnectionSettings; post?: (body: SaveProviderConnection) => Response | Promise<Response>; capabilities?: (query: URLSearchParams) => Response | Promise<Response> } = {}) {
  let value = options.settings ?? fixture(); const posts: SaveProviderConnection[] = []; let reads = 0; let syncs = 0; const capabilityReads: URLSearchParams[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/text-capability?")) {
      const query = new URL(url, "https://frame.example.test").searchParams;
      capabilityReads.push(query);
      return options.capabilities?.(query) ?? Response.json(capability(null, null, null));
    }
    if (url.endsWith("/probe") && options.probe) return options.probe(url);
    if (url.endsWith("/models")) { syncs++; return options.directory?.(url) ?? Response.json(directory()); }
    if (url.endsWith("/settings/model-connections")) {
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string) as SaveProviderConnection; posts.push(body);
        if (options.post) return options.post(body);
        // 与服务端同语义：跨连接同类默认在同一事务内清掉，原型号仍启用。
        const kinds = body.connection.models.filter(model => model.isDefault).map(model => model.kind);
        value = { ...value, revision: value.revision + 1, connections: [...value.connections
          .filter(item => item.id !== body.connection.id)
          .map(item => ({ ...item, models: item.models.map(model => kinds.includes(model.kind) ? { ...model, isDefault: false } : model) })),
          body.connection] };
        return Response.json({ revision: value.revision, replayed: false });
      }
      reads++;
      if (options.failRead) return Response.json({ code: "TEMPORARILY_UNAVAILABLE", message: "暂不可用" }, { status: 503 });
      return Response.json(value);
    }
    throw new Error(`Unexpected route ${url}`);
  }));
  return { posts, capabilityReads, get reads() { return reads; }, get syncs() { return syncs; }, options };
}
const pool = () => within(screen.getByRole("article", { name: /模型池$/ }));
const rowFor = (name: string) => within(pool().getByRole("group", { name }));
const connectionRow = (name: string) => within(screen.getByRole("group", { name }));
const openAdd = () => userEvent.click(pool().getByRole("button", { name: "添加模型" }));
const readDirectory = async () => {
  await openAdd();
  const panel = within(screen.getByRole("region", { name: /型号目录$/ }));
  await userEvent.click(panel.getByRole("button", { name: "读取目录" }));
};
const apply = (name: string) => pool().getByRole("button", { name: `将 ${name} 设为默认` });
function page(refresh = vi.fn(async () => {})) { return render(<FrameSettings page="models" bootstrap={null} conversations={[]} onConversation={() => {}} onPage={() => {}} onCatalogRefresh={refresh} />); }
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("每类一个默认，页面不明文展示 Key，其他型号按连接标注", async () => {
  routes(); page();
  expect(await screen.findByText(/用于新的请求和方案/)).toBeVisible();
  expect(screen.getByRole("heading", { name: "型号甲" })).toBeTruthy();
  expect(screen.queryByDisplayValue("synthetic-shared-key")).toBeNull();
  expect(screen.getByRole("heading", { name: "文本模型池" })).toBeVisible();
  expect(pool().getByText("3 个已选 · 3 个已配置（未验证调用）")).toBeVisible();
  expect(pool().queryByText(/个可用/)).toBeNull();
  expect(pool().getByText(/在对话中直接点名/)).toBeVisible();
  expect(pool().getAllByRole("group")).toHaveLength(3);
  expect(pool().getAllByText("默认")).toHaveLength(1);
  expect(pool().queryByRole("button", { name: "取消默认" })).toBeNull();
  expect(screen.getByRole("heading", { name: "连接管理" })).toBeVisible();
  expect(screen.queryByText(/备选/)).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.getAllByRole("button", { name: /^将 .* 设为默认$/ })).toHaveLength(2);
  expect(screen.getByText("型号乙").closest(".agent-model-row")!.textContent).toContain("我的 OpenAI");
  expect(screen.getByText("型号丙").closest(".agent-model-row")!.textContent).toContain("我的 OpenAI");
});

it("连接名与协议名忽略首尾空格和大小写后相同只显示一次，别名仍同时显示协议", async () => {
  const settings = fixture();
  settings.connections[0]!.name = "  oPenAI  ";
  settings.connections[1]!.name = "火山方舟";
  routes({ settings }); page();
  await screen.findByRole("heading", { name: "连接管理" });
  const openai = connectionRow("oPenAI");
  expect(openai.getByText("oPenAI")).toBeVisible();
  expect(openai.queryByText("OpenAI")).toBeNull();
  expect(connectionRow("火山方舟").getByText("火山方舟")).toBeVisible();
  const alias = connectionRow("另一家视频");
  expect(alias.getByText("另一家视频")).toBeVisible();
  expect(alias.getByText("火山方舟")).toBeVisible();
});

it("键盘可在设为默认、编辑和移出之间独立移动焦点，浏览不写库", async () => {
  const { posts } = routes(); page();
  await screen.findByText("型号乙");
  const row = rowFor("型号乙 · 我的 OpenAI");
  expect(row.getByText("beta")).toBeVisible();
  apply("型号乙").focus();
  await userEvent.tab();
  expect(row.getByRole("button", { name: "编辑型号 型号乙" })).toHaveFocus();
  await userEvent.tab();
  expect(row.getByRole("button", { name: "移出 型号乙" })).toHaveFocus();
  expect(posts).toHaveLength(0);
});

it("进入与切换用途标记默认型号，MiniMax 与 OpenAI 配音同时可选且浏览不写库", async () => {
  const settings = fixture();
  settings.connections[0]!.models.push({ id: "speech-backup", name: "OpenAI 配音", modelId: "gpt-realtime-2.1-mini", kind: "speech", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: false });
  settings.connections.push({ id: "provider-minimax", name: "我的 MiniMax", protocol: "minimax", baseUrl: "https://api.minimax.cn", apiKey: "synthetic-minimax-key", credentialConfigured: true, enabled: true,
    models: [{ id: "speech-current", name: "MiniMax 当前配音", modelId: "speech-2.8-turbo", kind: "speech", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true }] });
  const { posts } = routes({ settings }); page();
  await screen.findByText(/用于新的请求和方案/);
  expect(rowFor("型号甲 · 我的 OpenAI").getByText("默认")).toBeVisible();
  expect(pool().queryByRole("button", { name: "将 型号甲 设为默认" })).toBeNull();
  await userEvent.click(screen.getByRole("tab", { name: /配音模型/ }));
  expect(screen.getByRole("article", { name: "配音模型池" })).toBeVisible();
  const current = rowFor("MiniMax 当前配音 · 我的 MiniMax");
  expect(current.getByRole("heading", { name: "MiniMax 当前配音" })).toBeVisible();
  expect(current.getByText("默认")).toBeVisible();
  expect(current.queryByRole("button", { name: /设为默认/ })).toBeNull();
  expect(rowFor("OpenAI 配音 · 我的 OpenAI").getByRole("button", { name: /设为默认/ })).toBeEnabled();
  await userEvent.click(screen.getByRole("tab", { name: /视频模型/ }));
  await userEvent.click(screen.getByRole("tab", { name: /配音模型/ }));
  expect(rowFor("MiniMax 当前配音 · 我的 MiniMax").getByText("默认")).toBeVisible();
  expect(pool().getAllByRole("group")).toHaveLength(2);
  expect(posts).toHaveLength(0);
});

it("浏览与取消不写库；应用选择才单次保存并切换当前", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await openAdd();
  expect(screen.getByLabelText("选择连接")).toHaveValue("provider-openai");
  await userEvent.click(screen.getByRole("button", { name: "关闭目录" }));
  expect(pool().getByRole("button", { name: "添加模型" })).toHaveFocus();
  expect(posts).toHaveLength(0);
  await userEvent.click(screen.getByRole("tab", { name: /图片模型/ }));
  await userEvent.click(screen.getByRole("tab", { name: /文本大模型/ }));
  expect(posts).toHaveLength(0);
  await userEvent.click(apply("型号乙"));
  expect(await screen.findByText(/默认模型已切换到 型号乙/)).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.id).toBe("provider-openai");
  expect(posts[0]!.connection.models.filter(model => model.kind === "text").map(model => model.isDefault)).toEqual([false, true, false]);
  expect(posts[0]!.expectedRevision).toBe(1);
});

it("视频跨连接设当前是一次请求；当前换回同样一次", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(screen.getByRole("tab", { name: /视频模型/ }));
  await userEvent.click(rowFor("视频乙 · 另一家视频").getByRole("button", { name: /设为默认/ }));
  expect(await screen.findByText(/默认模型已切换到 视频乙/)).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.id).toBe("provider-ark2");
  expect(posts[0]!.connection.models[0]!.isDefault).toBe(true);
  await userEvent.click(rowFor("视频甲 · 火山引擎").getByRole("button", { name: /设为默认/ }));
  expect(await screen.findByText(/默认模型已切换到 视频甲/)).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.connection.id).toBe("provider-ark");
});

it("其他型号可直接设为默认或移除，移除不碰其他型号", async () => {
  const { posts } = routes(); page();
  await screen.findByText("型号乙");
  await userEvent.click(screen.getByRole("button", { name: "移出 型号乙" }));
  expect(await screen.findByText("已移除型号，连接和历史记录保留。")).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.id).toBe("provider-openai");
  expect(posts[0]!.connection.models.map(model => model.id)).toEqual(["first", "third"]);
  await userEvent.click(within(screen.getByText("型号丙").closest(".agent-model-row")!).getByRole("button", { name: /设为默认/ }));
  expect(await screen.findByText(/已切换到 型号丙/)).toBeVisible();
  expect(posts[1]!.connection.id).toBe("provider-openai");
  expect(posts[1]!.connection.models.map(model => model.isDefault)).toEqual([false, true]);
});

it("移除当前必须内联确认；保留不写库，确认后清空到 0", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  const current = rowFor("型号甲 · 我的 OpenAI");
  expect(current.getByText("默认")).toBeVisible();
  await userEvent.click(current.getByRole("button", { name: "编辑型号 型号甲" }));
  await userEvent.click(screen.getByRole("button", { name: "移除当前型号" }));
  expect(screen.getByRole("alert").textContent).toContain("移除后不会自动切换到其他型号");
  expect(screen.getByRole("button", { name: "保留" })).toHaveFocus();
  await userEvent.click(screen.getByRole("button", { name: "保留" }));
  expect(posts).toHaveLength(0);
  expect(current.getByRole("button", { name: "编辑型号 型号甲" })).toHaveFocus();
  expect(current.getByText("默认")).toBeVisible();
  await userEvent.click(current.getByRole("button", { name: "移出 型号甲" }));
  expect(screen.getByRole("alert")).toHaveTextContent("移除后不会自动切换到其他型号");
  expect(posts).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "移除并暂不配置" }));
  expect(await screen.findByText("已移除默认型号，其他型号和历史记录保留。")).toBeVisible();
  expect(screen.getByText("未设置默认模型")).toBeTruthy();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.models.map(model => model.id)).toEqual(["second", "third"]);
  expect(posts[0]!.connection.models.some(model => model.isDefault)).toBe(false);
});

it("不可执行的型号留在池中，显示原因并禁止设为默认", async () => {
  const settings = fixture();
  settings.modelStatuses = settings.modelStatuses.map(item => item.modelEntryId === "second"
    ? { ...item, unavailableReason: "请填写型号的上下文窗口和最大输出" } : item);
  routes({ settings }); page();
  await screen.findByText("型号乙");
  expect(pool().getByText("3 个已选 · 2 个已配置（未验证调用）")).toBeVisible();
  expect(rowFor("型号乙 · 我的 OpenAI").getByRole("button", { name: /编辑型号/ })).toBeEnabled();
  const row = screen.getByText("型号乙").closest(".agent-model-row") as HTMLElement;
  expect(within(row).queryByRole("button", { name: /设为默认/ })).toBeNull();
  expect(row.textContent).toContain("请填写型号的上下文窗口和最大输出");
});

it("视频当前在独立供应商连接；设置后文本默认不变", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(screen.getByRole("tab", { name: /视频模型/ }));
  await screen.findByText("未设置默认模型");
  await userEvent.click(rowFor("视频甲 · 火山引擎").getByRole("button", { name: /设为默认/ }));
  expect(await screen.findByText(/默认模型已切换到 视频甲/)).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.id).toBe("provider-ark");
  expect(Object.fromEntries(posts[0]!.connection.models.map(model => [model.id, model.isDefault]))).toEqual({ "video-one": true });
  await userEvent.click(screen.getByRole("tab", { name: /文本大模型/ }));
  expect(screen.getByRole("heading", { name: "型号甲" })).toBeTruthy();
  expect(screen.getByText(/用于新的请求和方案/)).toBeTruthy();
});

it("读取目录只更新可选目录，不写库、不换默认", async () => {
  const state = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  expect(await screen.findByRole("button", { name: "加入并设为默认 来自供应商" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "加入模型池 来自供应商" })).toBeEnabled();
  expect(screen.getByText(/命中 2 个 · 共 4 个/)).toBeVisible();
  expect(screen.getByText("已在池中")).toBeVisible();
  expect(pool().queryByText("来自供应商")).toBeNull();
  expect(screen.getAllByText("型号甲").length).toBeGreaterThan(0);
  expect(screen.getByText(/用于新的请求和方案/)).toBeTruthy();
  await userEvent.type(screen.getByRole("searchbox", { name: "搜索型号" }), "supplier");
  expect(screen.getByText(/命中 1 个 · 共 4 个/)).toBeVisible();
  expect(screen.queryByText("已在池中")).toBeNull();
  expect(rowFor("型号甲 · 我的 OpenAI").getByText("默认")).toBeVisible();
  expect(screen.getByRole("button", { name: "加入模型池 来自供应商" })).toBeVisible();
  expect(state.posts).toHaveLength(0);
  expect(state.syncs).toBe(1);
});

async function pageWithSlowDirectory() {
  let finish!: (response: Response) => void;
  const slow = new Promise<Response>(resolve => { finish = resolve; });
  routes({ directory: () => slow }); page();
  await screen.findByRole("heading", { name: "文本模型池" });
  return (response = Response.json(directory())) => act(async () => { finish(response); await slow; });
}

it("打开目录和读取完成时只在操作区或首行越过设置页边界时定位，输入搜索不滚动", async () => {
  const finish = await pageWithSlowDirectory();
  // 底栏以上可用 744px。读取中提示能放下时，返回的第一行仍可能被底栏截断。
  let top = 610;
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.matches(".agent-settings-page")) return new DOMRect(0, 0, 360, 744);
    if (this.id === "model-directory") return new DOMRect(0, top, 360, this.querySelector("input") ? 590 : 148);
    if (this.matches(".agent-directory-choices > :first-child")) return new DOMRect(0, top + 270, 360, this.matches(".agent-model-row") ? 80 : 20);
    return new DOMRect();
  });
  await openAdd();
  const panel = screen.getByRole("region", { name: /型号目录$/ });
  expect(scroll.mock.contexts).toEqual([panel]);
  expect(scroll).toHaveBeenCalledWith({ block: "start" });
  scroll.mockClear();
  top = 410;
  await userEvent.click(within(panel).getByRole("button", { name: "读取目录" }));
  expect(scroll).not.toHaveBeenCalled();
  await finish();
  expect(scroll.mock.contexts).toEqual([panel]);
  scroll.mockClear();
  await userEvent.type(screen.getByRole("searchbox"), "supplier");
  expect(scroll).not.toHaveBeenCalled();

  const view = connectionRow("我的 OpenAI").getByRole("button", { name: "查看目录" });
  top = 200;
  await userEvent.click(view);
  expect(scroll).not.toHaveBeenCalled();
  top = -30;
  await userEvent.click(view);
  expect(scroll.mock.contexts).toEqual([panel]);
  await userEvent.keyboard("{Escape}");
  expect(view).toHaveFocus();
});

it.each(["移开焦点", "移开焦点后读取失败", "关闭目录"])("读取中%s，迟到的结果不再定位或抢焦点", async action => {
  const finish = await pageWithSlowDirectory();
  const opener = connectionRow("我的 OpenAI").getByRole("button", { name: "读取目录" });
  await userEvent.click(opener);
  const panel = screen.getByRole("region", { name: /型号目录$/ });
  vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -80, 360, 590));
  const scroll = vi.spyOn(panel, "scrollIntoView");
  const outside = apply("型号乙");
  if (action === "关闭目录") await userEvent.keyboard("{Escape}");
  else outside.focus();
  await finish(action === "移开焦点后读取失败" ? Response.json({}, { status: 503 }) : undefined);
  expect(action === "关闭目录" ? opener : outside).toHaveFocus();
  expect(scroll).not.toHaveBeenCalled();
});

it("首次读取失败时仍可按 Esc 回到添加模型", async () => {
  const finish = await pageWithSlowDirectory();
  const opener = pool().getByRole("button", { name: "添加模型" });
  await readDirectory();
  expect(screen.getByRole("searchbox")).toHaveFocus();
  await finish(Response.json({}, { status: 503 }));
  expect(screen.getByLabelText("选择连接")).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(opener).toHaveFocus();
});

it("五个用途只展示已选型号，跨连接的文本池独立于 94 项目录与搜索结果", async () => {
  const settings = fixture();
  const [primary, second] = settings.connections;
  const other = { ...primary!.models.pop()!, modelId: "from-supplier", baseUrl: "https://other.example.test/v1", thinkingLevel: "low" as const };
  second!.models.push(other);
  const listing = directory();
  const entries = (prefix: string, count: number, kinds: AvailableProviderModels["models"][number]["kinds"]) =>
    Array.from({ length: count }, (_, i) => ({ ...listing.models[1]!, id: `${prefix}-${i}`, name: `${prefix} ${i}`, kinds }));
  listing.models = [...listing.models.slice(0, 2), ...entries("text", 20, ["text"]), ...entries("unknown", 68, []), ...entries("image", 4, ["image"])];
  const state = routes({ settings, directory: () => Response.json(listing) });
  page();
  await screen.findByRole("heading", { name: "文本模型池" });
  for (const [tab, title, count] of [
    ["图片模型", "图片模型池", 0], ["视频模型", "视频模型池", 2], ["音乐模型", "音乐模型池", 0],
    ["配音模型", "配音模型池", 0], ["文本大模型", "文本模型池", 3],
  ] as const) {
    await userEvent.click(screen.getByRole("tab", { name: tab }));
    expect(pool().getByRole("heading", { name: title })).toBeVisible();
    expect(pool().queryAllByRole("group")).toHaveLength(count);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("region", { name: /型号目录$/ })).toBeNull();
  }
  expect(rowFor("型号丙 · 火山引擎").getByText("from-supplier")).toBeVisible();
  await openAdd();
  const picker = screen.getByRole("combobox", { name: "选择连接" });
  expect(picker).toHaveFocus();
  await userEvent.selectOptions(picker, second!.id);
  expect(screen.getByRole("button", { name: "手动添加文本型号" })).toBeEnabled();
  await userEvent.selectOptions(picker, primary!.id);
  expect(fetch).toHaveBeenCalledTimes(1);
  const panel = within(screen.getByRole("region", { name: "我的 OpenAI 型号目录" }));
  await userEvent.click(panel.getByRole("button", { name: "读取目录" }));
  expect(panel.getByText(/命中 22 个 · 共 94 个/)).toBeVisible();
  expect(panel.getByRole("button", { name: "加入模型池 来自供应商" })).toBeEnabled();
  expect(panel.queryByText("unknown 0")).toBeNull();
  expect(panel.queryByText("image 0")).toBeNull();
  const search = panel.getByRole("searchbox");
  await userEvent.type(search, "UNKNOWN");
  expect(panel.getByText(/命中 0 个/)).toBeVisible();
  expect(panel.getByText(/没有匹配的型号/)).toBeVisible();
  await userEvent.click(panel.getByRole("checkbox", { name: /显示全部/ }));
  expect(panel.getByText(/命中 68 个/)).toBeVisible();
  expect(panel.queryByRole("button", { name: /加入/ })).toBeNull();
  await userEvent.clear(search);
  expect(panel.getByText(/命中 94 个 · 共 94 个/)).toBeVisible();
  expect(panel.getAllByText(/适用于图片模型/)).toHaveLength(4);
  expect(pool().getAllByRole("group")).toHaveLength(3);
  expect(pool().queryByText("来自供应商")).toBeNull();
  expect(state.posts).toHaveLength(0);
  await userEvent.click(screen.getByRole("tab", { name: "图片模型" }));
  expect(screen.queryByRole("searchbox")).toBeNull();
  await openAdd();
  expect(screen.getByRole("checkbox", { name: /显示全部/ })).not.toBeChecked();
  expect(screen.getByText(/命中 4 个 · 共 94 个/)).toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "文本大模型" }));
  expect(screen.queryByText("image 0")).toBeNull();
  await userEvent.click(apply("型号丙"));
  expect(await screen.findByText(/默认模型已切换到 型号丙/)).toBeVisible();
  expect(pool().getAllByText("默认")).toHaveLength(1);
  expect(rowFor("型号丙 · 火山引擎").getByText("默认")).toBeVisible();
  expect(apply("型号甲")).toBeEnabled();
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.connection.models).toEqual([second!.models[0], { ...other, isDefault: true }]);
  expect(state.syncs).toBe(1);
});

it("切连接时慢目录不会覆盖新连接，返回设置只展示模型池", async () => {
  let finish!: (response: Response) => void;
  const slow = new Promise<Response>(resolve => { finish = resolve; });
  const state = routes({ directory: url => url.endsWith("/provider-openai/models") ? slow
    : Response.json({ ...directory(), models: [{ ...directory().models[1]!, id: "ark-only", name: "方舟专用" }] }) });
  const view = page();
  await screen.findByRole("heading", { name: "文本模型池" });
  await readDirectory();
  await userEvent.selectOptions(screen.getByLabelText("选择连接"), "provider-ark");
  const region = within(screen.getByRole("region", { name: "火山引擎 型号目录" }));
  expect(state.syncs).toBe(1);
  await userEvent.click(region.getByRole("button", { name: "读取目录" }));
  await userEvent.type(region.getByRole("searchbox"), "ark");
  await act(async () => { finish(Response.json(directory())); await slow; });
  expect(region.getByRole("searchbox")).toHaveFocus();
  expect(region.getByText(/命中 1 个 · 共 1 个/)).toBeVisible();
  expect(region.getByText("方舟专用")).toBeVisible();
  const renderPage = (page: "chat" | "models") => <FrameSettings page={page} bootstrap={null} conversations={[]}
    onConversation={() => {}} onPage={() => {}} onCatalogRefresh={async () => {}} />;
  view.rerender(renderPage("chat"));
  view.rerender(renderPage("models"));
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(pool().getAllByRole("group")).toHaveLength(3);
  expect(state.syncs).toBe(2);
  expect(state.posts).toHaveLength(0);
});

it("从目录单独加入不改默认，容量来自目录，已下线条目不可加入", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  await screen.findByRole("button", { name: "加入模型池 来自供应商" });
  expect(screen.queryByText("已下线")).toBeNull();
  await userEvent.click(screen.getByRole("checkbox", { name: /显示全部/ }));
  expect(screen.getByText("已下线")).toBeVisible();
  expect(screen.queryByRole("button", { name: /加入.*已下线/ })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "加入模型池 来自供应商" }));
  expect(await screen.findByText(/来自供应商 已加入模型池，默认模型未更改/)).toBeVisible();
  expect(rowFor("型号甲 · 我的 OpenAI").getByText("默认")).toBeVisible();
  expect(apply("来自供应商")).toBeEnabled();
  expect(screen.getByRole("searchbox")).toHaveFocus();
  expect(screen.getAllByText("已在池中")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: /加入.*来自供应商/ })).toBeNull();
  expect(posts[0]!.connection.models.slice(0, 3)).toEqual(fixture().connections[0]!.models);
  expect(posts).toHaveLength(1);
  const added = posts[0]!.connection.models.at(-1)!;
  // 直接使用该型号支持的输出上限。
  expect(added).toMatchObject({ modelId: "from-supplier", kind: "text", isDefault: false, enabled: true, contextWindowTokens: 128000, maxOutputTokens: 8000 });
});

it("空的视频供应商连接也可读目录，切换连接后可单独启用型号", async () => {
  const settings = fixture();
  settings.connections.push({ id: "provider-fresh", name: "新连接", protocol: "ark", baseUrl: "https://fresh.example.com/v1", apiKey: "synthetic-fresh", credentialConfigured: true, enabled: true, models: [] });
  const state = routes({ settings }); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(screen.getByRole("tab", { name: /视频模型/ }));
  await readDirectory();
  await userEvent.click(connectionRow("新连接").getByRole("button", { name: "读取目录" }));
  const fresh = screen.getByRole("region", { name: "新连接 型号目录" });
  await userEvent.click(await within(fresh).findByRole("button", { name: "加入模型池 视频乙" }));
  expect(await screen.findByText(/视频乙 已加入模型池/)).toBeVisible();
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.connection.id).toBe("provider-fresh");
  expect(state.posts[0]!.connection.models[0]).toMatchObject({ modelId: "faux-video-2", kind: "video", isDefault: false });
  expect(pool().getByText("未设置默认模型")).toBeVisible();
  expect(rowFor("视频乙 · 新连接").getByRole("button", { name: /设为默认/ })).toBeEnabled();
  expect(rowFor("视频乙 · 另一家视频").getByRole("button", { name: /设为默认/ })).toBeEnabled();
  expect(state.syncs).toBe(2);
});

it("保存结果未知保留原命令重试；不重复提交另一份修改", async () => {
  let failures = 0;
  const { posts } = routes({ post: body => { failures++; if (failures === 1) throw new Error("network lost"); return Response.json({ revision: 99, replayed: false, saved: body }); } });
  page(); await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(apply("型号乙"));
  expect(await screen.findByText("保存结果未知，请重试同一命令。")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "重试保存" }));
  expect(await screen.findByText(/默认模型已切换到 型号乙/)).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.commandId).toBe(posts[0]!.commandId);
});

it("版本冲突重读最新状态，可再次操作", async () => {
  const state = routes({ post: () => Response.json({ code: "STALE_REVISION", message: "配置已更新，请重新读取后再保存。" }, { status: 409 }) });
  page(); await screen.findByRole("heading", { name: "型号甲" });
  const before = state.reads;
  await userEvent.click(apply("型号乙"));
  expect(await screen.findByText(/已重新读取最新状态/)).toBeVisible();
  expect(state.reads).toBeGreaterThan(before);
  expect(screen.getAllByText("型号甲").length).toBeGreaterThan(0);
  expect(state.posts).toHaveLength(1);
});

it("连接配置共用一份 Key；改 Key 不重建型号，明文只在弹窗可见", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(connectionRow("我的 OpenAI").getByRole("button", { name: "编辑连接" }));
  const dialog = screen.getByRole("dialog", { name: "连接配置" });
  const key = within(dialog).getByLabelText("API Key") as HTMLInputElement;
  expect(key.value).toBe("synthetic-shared-key");
  await userEvent.clear(key);
  await userEvent.type(key, "synthetic-updated-key");
  await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect(await screen.findByText("配置已保存，未发起生成调用。")).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.apiKey).toBe("synthetic-updated-key");
  expect(posts[0]!.connection.id).toBe("provider-openai");
  expect(posts[0]!.connection.models.map(model => model.id)).toEqual(["first", "second", "third"]);
  expect(screen.queryByDisplayValue("synthetic-updated-key")).toBeNull();
});

it("连接弹窗未保存切换先确认；可新建连接", async () => {
  routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(connectionRow("我的 OpenAI").getByRole("button", { name: "编辑连接" }));
  const dialog = screen.getByRole("dialog", { name: "连接配置" });
  await userEvent.type(within(dialog).getByLabelText("连接名称"), "草稿");
  await userEvent.selectOptions(within(dialog).getByLabelText("使用连接"), "provider-ark");
  expect(within(dialog).getByText(/当前连接有未保存的更改/)).toBeTruthy();
  await userEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
  expect((within(dialog).getByLabelText("连接名称") as HTMLInputElement).value).toBe("我的 OpenAI草稿");
  await userEvent.selectOptions(within(dialog).getByLabelText("使用连接"), "provider-ark");
  await userEvent.click(within(dialog).getByRole("button", { name: "放弃更改并切换" }));
  expect((within(dialog).getByLabelText("连接名称") as HTMLInputElement).value).toBe("火山引擎");
  await userEvent.selectOptions(within(dialog).getByLabelText("使用连接"), "__new__");
  expect((within(dialog).getByLabelText("连接名称") as HTMLInputElement).value).toBe("");
});

it("空状态从添加连接开始", async () => {
  const { posts } = routes({ settings: { revision: 0, connections: [], modelStatuses: [] } });
  page();
  expect(await screen.findByText("添加你的第一个模型连接")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "添加连接" }));
  const dialog = screen.getByRole("dialog", { name: "添加连接" });
  await userEvent.type(within(dialog).getByLabelText("连接名称"), "新供应商");
  await userEvent.type(within(dialog).getByLabelText("接口地址"), "https://new.example.com/v1");
  await userEvent.type(within(dialog).getByLabelText("API Key"), "synthetic-new-key");
  await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect(await screen.findByText("配置已保存，未发起生成调用。")).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection).toMatchObject({ name: "新供应商", baseUrl: "https://new.example.com/v1", apiKey: "synthetic-new-key", models: [] });
});

it("未核实身份不显示假档位，只说明使用默认", async () => {
  routes(); page();
  expect(await screen.findByText("推理能力未核实，使用默认档位。")).toBeVisible();
  expect(screen.queryByLabelText("推理强度")).toBeNull();
});

it("R12 已核实推理档位可保存；已知非推理不显示假档位", async () => {
  const settings = fixture();
  settings.modelStatuses = settings.modelStatuses.map(item => item.modelEntryId === "first"
    ? { ...item, thinking: { levels: ["off", "low", "high", "max"], defaultLevel: "high" } } : item);
  const { posts } = routes({ settings });
  page();
  const select = await screen.findByLabelText("推理强度") as HTMLSelectElement;
  expect(select.value).toBe("default");
  expect(within(select).getByRole("option", { name: "跟随模型默认（高）" })).toBeTruthy();
  await userEvent.selectOptions(select, "high");
  expect(await screen.findByText(/推理档位已保存为“高”/)).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.models[0]!.thinkingLevel).toBe("high");
});

it("读取失败不出可编辑配置；重试后恢复；弹窗 Escape 关闭返回焦点", async () => {
  const state = routes({ failRead: true }); page();
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "编辑连接" })).toBeNull();
  state.options.failRead = false;
  await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
  expect(await screen.findByRole("heading", { name: "型号甲" })).toBeVisible();
  await userEvent.click(connectionRow("我的 OpenAI").getByRole("button", { name: "编辑连接" }));
  const dialog = screen.getByRole("dialog", { name: "连接配置" });
  expect(within(dialog).getByLabelText("API Key")).toBeTruthy();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(connectionRow("我的 OpenAI").getByRole("button", { name: "编辑连接" })));
});

it("工作台状态刷新失败不再写配置", async () => {
  const { posts } = routes(); page(vi.fn(async () => { throw new Error("refresh failed"); }));
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(apply("型号乙"));
  expect(await screen.findByText("配置已保存，但工作台状态刷新失败，请刷新页面。")).toBeVisible();
  expect(posts).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
  expect(posts).toHaveLength(1);
});

// R4/A06：模型页页签同服务页键盘约定——方向键/Home/End 切换并聚焦，roving tabindex，tabpanel 与页签互相指向。
it("R4 模型页页签支持方向键/Home/End 与 roving tabindex，tabpanel 与选中页签互相关联", async () => {
  routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  const tablist = within(screen.getByRole("tablist", { name: "模型用途" }));
  const names = ["文本大模型", "图片模型", "视频模型", "音乐模型", "配音模型"];
  const tabs = names.map(name => tablist.getByRole("tab", { name }));
  expect(tablist.getAllByRole("tab")).toEqual(tabs);

  function expectSelection(name: string) {
    const selected = tablist.getByRole("tab", { name, selected: true });
    const panel = screen.getByRole("tabpanel", { name });
    expect(panel).toHaveAttribute("aria-labelledby", selected.id);
    for (const tab of tabs) {
      expect(tab).toHaveAttribute("aria-controls", panel.id);
      expect(tab).toHaveAttribute("aria-selected", String(tab === selected));
      expect(tab.tabIndex).toBe(tab === selected ? 0 : -1);
    }
    return selected;
  }

  await userEvent.click(expectSelection("文本大模型"));
  for (const name of [...names.slice(1), "文本大模型"]) {
    await userEvent.keyboard("{ArrowRight}");
    expect(expectSelection(name)).toHaveFocus();
  }
  for (const name of [...names].reverse()) {
    await userEvent.keyboard("{ArrowLeft}");
    expect(expectSelection(name)).toHaveFocus();
  }
  await userEvent.keyboard("{End}");
  expect(expectSelection("配音模型")).toHaveFocus();
  await userEvent.keyboard("{Home}");
  expect(expectSelection("文本大模型")).toHaveFocus();
});

it("个人设置显示真实分类用量，响应中断后以同一清理命令取回结果", async () => {
  const commands: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url=String(input);
    if (url.endsWith("/profile")) return Response.json({displayName:"创作者",bio:"",revision:1});
    if (url.endsWith("/storage")) return Response.json({revision:3,finalBytes:8192,draftBytes:4096,reclaimableBytes:2048});
    if (url.endsWith("/storage/cleanup")) {
      commands.push(JSON.parse(init!.body as string));
      if (commands.length===1) throw new TypeError("connection closed");
      return Response.json({usage:{revision:4,finalBytes:8192,draftBytes:2048,reclaimableBytes:0},freedBytes:2048,freedFiles:2});
    }
    throw new Error("Unexpected route "+url);
  }));
  render(<FrameSettings page="profile" bootstrap={null} conversations={[]} onConversation={()=>{}} onPage={()=>{}} onCatalogRefresh={async()=>{}} />);
  const panel=within(await screen.findByRole("region",{name:"媒体存储"}));
  expect(await panel.findByText("8 KiB")).toBeInTheDocument();
  await userEvent.click(panel.getByRole("button",{name:"清理过期草稿"}));
  await userEvent.click(await panel.findByRole("button",{name:"重试本次清理"}));
  expect(commands).toHaveLength(2);expect(commands[0]).toEqual(commands[1]);
  expect(await panel.findByText("已清理 2 个文件，释放 2 KiB。")).toBeInTheDocument();
  expect(panel.getByRole("button",{name:"清理过期草稿"})).toBeDisabled();
});

it("ISS-16 探活只从已保存连接发出，输入修改后需先保存", async () => {
  const probe = vi.fn(() => Response.json({checkedAt:"2026-11-22T02:00:00Z"}));
  const api = routes({probe}); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(connectionRow("我的 OpenAI").getByRole("button", { name: "编辑连接" }));
  const dialog = screen.getByRole("dialog", {name:"连接配置"});
  expect(probe).toHaveBeenCalledTimes(0);
  await userEvent.click(within(dialog).getByRole("button",{name:"测试连接"}));
  expect(await within(dialog).findByText(/账户型号接口已响应/)).toBeVisible();
  expect(probe).toHaveBeenCalledTimes(1);
  expect(api.posts).toHaveLength(0);
  await userEvent.type(within(dialog).getByLabelText("连接名称"), "2");
  expect(within(dialog).getByRole("button",{name:"测试连接"})).toBeDisabled();
  expect(within(dialog).queryByText(/账户型号接口已响应/)).toBeNull();
});

it("ISS-16 兼容连接可手动登记供应商部署 ID 与真实容量", async () => {
  const settings = fixture();
  const gateway = { ...settings.connections[0]!, protocol: "openai-chat-completions" as const,
    id:"provider-gateway",name:"方舟兼容端点",baseUrl:"https://gateway.example.test/v1",models:[] };
  const api = routes({settings:{ ...settings, connections:[gateway], modelStatuses:[] }});
  page();
  await screen.findByRole("heading", { name: "文本模型池" });
  await openAdd();
  expect(screen.getByRole("combobox", { name: "选择连接" })).toHaveValue(gateway.id);
  await userEvent.click(screen.getByRole("button",{name:"手动添加文本型号"}));
  const dialog = screen.getByRole("dialog",{name:"配置型号"});
  await userEvent.type(within(dialog).getByLabelText("型号名称"),"分镜助手");
  await userEvent.type(within(dialog).getByLabelText("型号 ID"),"ep-director");
  await userEvent.click(within(dialog).getByText("高级设置"));
  await userEvent.type(within(dialog).getByLabelText("上下文窗口（tokens）"),"32000");
  await userEvent.type(within(dialog).getByLabelText("最大输出（tokens）"),"4096");
  await userEvent.click(within(dialog).getByRole("button",{name:"保存"}));
  await waitFor(()=>expect(api.posts).toHaveLength(1));
  expect(api.syncs).toBe(0);
  expect(await screen.findByRole("button", { name: "将 分镜助手 设为默认" })).toBeEnabled();
  expect(api.posts[0]!.connection.models).toMatchObject([{modelId:"ep-director",contextWindowTokens:32000,maxOutputTokens:4096,isDefault:false}]);
});

it("Colab 原生视频连接在设置面板与厂商连接共存，自动填充官方地址并可切换为当前视频模型", async () => {
  const settings = fixture();
  settings.connections.push({
    id: "provider-colab",
    name: "Google Colab",
    protocol: "colab",
    baseUrl: "https://colab.research.google.com",
    apiKey: "hf_synthetic",
    credentialConfigured: true,
    enabled: true,
    models: [
      {
        id: "colab-ltx-1",
        name: "LTX-2.5 Distilled (Colab)",
        modelId: "Lightricks/LTX-2.5-distilled",
        kind: "video",
        features: ["首帧生视频", "Colab CU"],
        contextWindowTokens: null,
        maxOutputTokens: null,
        enabled: true,
        isDefault: false,
      },
    ],
  });
  settings.modelStatuses.push({ modelEntryId: "colab-ltx-1", unavailableReason: null, thinking: null });
  const api = routes({
    settings,
    directory: () =>
      Response.json({
        models: [
          {
            id: "Lightricks/LTX-2.5-distilled",
            name: "Lightricks/LTX-2.5-distilled",
            kinds: ["video"],
            status: "listed",
            contextWindowTokens: null,
            maxOutputTokens: null,
          },
        ],
        hasMore: false,
        syncedAt: "2026-11-25T16:00:00Z",
      }),
  });
  page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(screen.getByRole("tab", { name: /视频模型/ }));
  await userEvent.click(rowFor("LTX-2.5 Distilled (Colab) · Google Colab").getByRole("button", { name: /设为默认/ }));
  expect(await screen.findByText(/默认模型已切换到 LTX-2.5 Distilled \(Colab\)/)).toBeVisible();
  expect(api.posts).toHaveLength(1);
  expect(api.posts[0]!.connection.protocol).toBe("colab");
  expect(api.posts[0]!.connection.models[0]!.isDefault).toBe(true);
});

it("P1-1: 未就绪或已停用的 Flow 连接在视频与音乐页签仍可见并可直达编辑，不误报无连接", async () => {
  const settings = fixture();
  settings.connections.push({
    id: "provider-flow-unready",
    name: "北京 Flow",
    protocol: "flow-browser",
    baseUrl: "https://flow.google.com",
    apiKey: null,
    credentialConfigured: false,
    enabled: true,
    models: [
      { id: "flow-m1", name: "Flow Music (Lyria)", modelId: "flow-lyria", kind: "music", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: false },
    ],
  });
  routes({ settings });
  page();
  await screen.findByRole("heading", { name: "型号甲" });

  await userEvent.click(screen.getByRole("tab", { name: /音乐模型/ }));
  expect(screen.queryByText("还没有音乐供应商连接")).toBeNull();
  expect(pool().getByText("1 个已选 · 0 个已配置")).toBeVisible();
  const music = rowFor("Flow Music (Lyria) · 北京 Flow");
  expect(music.getByText(/未就绪.*云端浏览器/)).toBeVisible();
  expect(music.queryByRole("button", { name: /设为默认/ })).toBeNull();
  const inactiveRegion = screen.getByRole("group", { name: "北京 Flow" });
  expect(within(inactiveRegion).getByText("北京 Flow")).toBeVisible();
  expect(within(inactiveRegion).getByText(/未就绪/)).toBeVisible();

  await userEvent.click(within(inactiveRegion).getByRole("button", { name: "编辑连接" }));
  const dialog = screen.getByRole("dialog", { name: "连接配置" });
  expect((within(dialog).getByLabelText("连接名称") as HTMLInputElement).value).toBe("北京 Flow");
  expect(dialog.textContent).not.toContain("Unix Socket");
  expect(dialog.textContent).not.toContain("UDS");

  // 切到新建空白连接后直接切回其他连接，不误报未保存更改
  await userEvent.selectOptions(within(dialog).getByLabelText("使用连接"), "__new__");
  await userEvent.selectOptions(within(dialog).getByLabelText("使用连接"), "provider-openai");
  expect(within(dialog).queryByText(/当前连接有未保存的更改/)).toBeNull();

  // 切换协议到 flow-browser 时重置不合法的 OpenAI baseUrl
  await userEvent.selectOptions(within(dialog).getByLabelText("接口协议"), "flow-browser");
  expect((within(dialog).getByLabelText("接口地址") as HTMLInputElement).value).toBe("https://flow.google.com");
});

it("全部连接逐行可编辑，选中 Flow 后编辑和读取目录均不误用视频默认 Colab", async () => {
  const settings = fixture();
  settings.connections.push(
    { id: "colab", name: "云端笔记本", protocol: "colab", baseUrl: "https://colab.research.google.com", apiKey: null,
      credentialConfigured: true, enabled: true, models: [{ ...settings.connections[1]!.models[0]!, id: "ltx", name: "LTX", modelId: "ltx", isDefault: true }] },
    { id: "flow", name: "视频和音乐", protocol: "flow-browser", baseUrl: "https://flow.google.com", apiKey: null,
      credentialConfigured: true, enabled: true, models: [] },
  );
  const listing = vi.fn(() => Response.json({ ...directory(), models: [
    { ...directory().models[3]!, id: "flow-video", name: "云端视频" },
    { ...directory().models[3]!, kinds: ["music"], id: "flow-music", name: "云端音乐" },
  ] }));
  const state = routes({ settings, directory: listing }); page();
  await screen.findByRole("heading", { name: "型号甲" });
  for (const item of settings.connections) {
    expect(connectionRow(item.name).getByRole("button", { name: "编辑连接" })).toBeEnabled();
  }
  expect(screen.getByRole("tab", { name: "视频模型" })).toHaveTextContent("LTX");
  await userEvent.click(screen.getByRole("tab", { name: "视频模型" }));
  expect(rowFor("LTX · 云端笔记本").getByText("默认")).toBeVisible();
  await openAdd();
  expect(screen.getByLabelText("选择连接")).toHaveValue("colab");
  await userEvent.selectOptions(screen.getByLabelText("选择连接"), "flow");
  expect(screen.getByRole("region", { name: "视频和音乐 型号目录" })).toBeVisible();
  const edit = connectionRow("视频和音乐").getByRole("button", { name: "编辑连接" });
  await userEvent.click(edit);
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByLabelText("连接名称")).toHaveValue("视频和音乐");
  expect(dialog.getByLabelText("接口协议")).toHaveValue("flow-browser");
  expect(dialog.queryByLabelText("API Key")).toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(edit).toHaveFocus();
  expect(state.syncs).toBe(0);
  expect(state.posts).toHaveLength(0);
  expect(connectionRow("视频和音乐").queryByRole("button", { name: "测试连接" })).toBeNull();
  await userEvent.click(connectionRow("视频和音乐").getByRole("button", { name: "本地目录" }));
  expect(listing).toHaveBeenCalledWith(expect.stringMatching(/\/flow\/models$/));
  expect(screen.getByText(/账户可用性尚未验证/)).toBeVisible();
  expect(screen.getByRole("searchbox", { name: "搜索型号" })).toHaveFocus();
  expect(screen.queryByRole("button", { name: "加入并设为默认 云端音乐" })).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: "加入并设为默认 云端视频" }));
  await screen.findByText(/默认模型已切换到 云端视频/);
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.connection).toMatchObject({ id: "flow", models: [{ modelId: "flow-video", kind: "video", enabled: true, isDefault: true }] });
  await userEvent.click(screen.getByRole("tab", { name: "音乐模型" }));
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(pool().queryByText("云端视频")).toBeNull();
  await userEvent.click(connectionRow("视频和音乐").getByRole("button", { name: "查看目录" }));
  expect(screen.getByLabelText("选择连接")).toHaveValue("flow");
  expect(screen.getByRole("button", { name: "加入并设为默认 云端音乐" })).toBeEnabled();
  expect(state.syncs).toBe(1);
});

it("账户目录按名称或 ID 搜索，一次保存新默认，保留其他已启用型号、其他用途和参数", async () => {
  const settings = fixture();
  const saved = settings.connections[0]!;
  saved.apiKey = null;
  saved.models.push({ ...saved.models[0]!, id: "image", kind: "image", name: "图片甲", contextWindowTokens: null, maxOutputTokens: null });
  const probe = vi.fn(() => Response.json({ checkedAt: "2026-12-01T00:00:00Z" }));
  const state = routes({ settings, probe }); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(connectionRow(saved.name).getByRole("button", { name: "测试连接" }));
  expect(probe).toHaveBeenCalledWith(expect.stringMatching(/\/provider-openai\/probe$/));
  expect(state.syncs).toBe(0);
  await readDirectory();
  const search = screen.getByRole("searchbox", { name: "搜索型号" });
  await userEvent.type(search, "来自");
  expect(state.posts).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "加入并设为默认 来自供应商" }));
  expect(await screen.findByRole("heading", { name: "来自供应商" })).toBeVisible();
  expect(probe).toHaveBeenCalledTimes(1);
  expect(state.syncs).toBe(1);
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]).toMatchObject({ expectedRevision: 1, connection: { id: saved.id, apiKey: null, models: [
    { ...saved.models[0], isDefault: false }, ...saved.models.slice(1),
    { name: "来自供应商", modelId: "from-supplier", kind: "text", enabled: true, isDefault: true, contextWindowTokens: 128000, maxOutputTokens: 8000 },
  ] } });
});

it("账户可见的未适配、其他用途、下线和容量缺失型号说明原因，读取失败仍能查看上次选择和目录并重试", async () => {
  const listing = directory();
  listing.models.push(
    { ...listing.models[1]!, kinds: [], name: "未分类型号", id: "unclassified" },
    { ...listing.models[1]!, kinds: ["image"], name: "图片生成", id: "new-image" },
    { ...listing.models[1]!, name: "缺容量", id: "unknown-context", contextWindowTokens: null, textCapability: capability(null, 8000, null) },
  );
  listing.hasMore = true;
  let fail = false;
  const state = routes({ directory: () => fail
    ? Response.json({ code: "TEMPORARILY_UNAVAILABLE", message: "供应商目录繁忙" }, { status: 503 })
    : Response.json(listing) });
  page();
  await screen.findByRole("heading", { name: "型号甲" });
  expect(apply("型号乙")).toBeEnabled();
  await readDirectory();
  const region = within(screen.getByRole("region", { name: "我的 OpenAI 型号目录" }));
  expect(region.getByText(/命中 2 个 · 共 7 个/)).toBeVisible();
  expect(region.queryByText("未分类型号")).toBeNull();
  expect(region.queryByText("图片生成")).toBeNull();
  expect(region.queryByText("缺容量")).toBeNull();
  await userEvent.click(region.getByRole("checkbox", { name: /显示全部/ }));
  expect(region.getByText(/命中 7 个 · 共 7 个/)).toBeVisible();
  for (const [name, reason] of [
    ["未分类型号", /尚未适配/], ["图片生成", /图片模型/], ["已下线", /厂商已标记下线/], ["缺容量", /上下文窗口/],
  ] as const) {
    const row = region.getByText(name).closest(".agent-model-row") as HTMLElement;
    expect(row).toHaveTextContent(reason);
    expect(within(row).queryByRole("button", { name: /设为默认|加入/ })).toBeNull();
  }
  expect(region.getByText(/还有后续分页/)).toBeVisible();
  await userEvent.type(region.getByRole("searchbox"), "SUPPLIER");
  fail = true;
  await userEvent.click(region.getByRole("button", { name: "刷新目录" }));
  expect(await region.findByRole("alert")).toHaveTextContent(/供应商目录繁忙.*上次/);
  expect(region.getByRole("searchbox")).toHaveValue("SUPPLIER");
  expect(region.getByText("来自供应商")).toBeVisible();
  expect(region.getByText(/命中 1 个 · 共 7 个/)).toBeVisible();
  expect(region.getByRole("checkbox", { name: /显示全部/ })).toBeChecked();
  expect(apply("型号乙")).toBeEnabled();
  expect(screen.getByRole("heading", { name: "型号甲" })).toBeVisible();
  fail = false;
  await userEvent.click(region.getByRole("button", { name: "重试读取目录" }));
  await waitFor(() => expect(region.queryByRole("alert")).toBeNull());
  expect(state.syncs).toBe(3);
  expect(state.posts).toHaveLength(0);
});

it("新增不能重复保存 OpenAI 或 Flow，改用已存在的连接可直接编辑", async () => {
  const settings = fixture();
  settings.connections.push({ id: "flow", name: "音乐制作", protocol: "flow-browser", baseUrl: "https://flow.google.com",
    apiKey: null, credentialConfigured: true, enabled: true, models: [] });
  const state = routes({ settings }); page();
  for (const item of [settings.connections[0]!, settings.connections.at(-1)!]) {
    await userEvent.click(await screen.findByRole("button", { name: "添加连接" }));
    const dialog = within(screen.getByRole("dialog"));
    await userEvent.selectOptions(dialog.getByLabelText("接口协议"), item.protocol);
    expect(dialog.getByRole("button", { name: "保存" })).toBeDisabled();
    await userEvent.click(dialog.getByRole("button", { name: "编辑已有连接" }));
    expect(dialog.getByLabelText("使用连接")).toHaveValue(item.id);
    expect(dialog.getByLabelText("连接名称")).toHaveValue(item.name);
    await userEvent.keyboard("{Escape}");
  }
  expect(state.posts).toHaveLength(0);
  expect(state.syncs).toBe(0);
});

it("目录缓存按需打开，名称别名均能找到池中条目，已下线型号不可设为默认", async () => {
  const listing = directory();
  listing.models.push({ ...listing.models[0]!, id: "beta", status: "retired" });
  const state = routes({ directory: () => Response.json(listing) }); page();
  await screen.findByRole("heading", { name: "型号甲" });
  const opener = connectionRow("我的 OpenAI").getByRole("button", { name: "读取目录" });
  await userEvent.click(opener);
  const search = screen.getByRole("searchbox");
  expect(search).toHaveFocus();
  const region = within(screen.getByRole("region", { name: "我的 OpenAI 型号目录" }));
  for (const query of ["甲目录名", "型号甲", "alpha"]) {
    await userEvent.clear(search);
    await userEvent.type(search, query);
    expect(region.getByText(/命中 1 个 · 共 5 个/)).toBeVisible();
    expect(region.getByText("已在池中")).toBeVisible();
    expect(region.queryByRole("button", { name: /加入/ })).toBeNull();
  }
  expect(rowFor("型号甲 · 我的 OpenAI").getByText("默认")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(opener).toHaveFocus();
  expect(pool().getAllByText("alpha")).toHaveLength(1);
  expect(rowFor("型号乙 · 我的 OpenAI").getByText("厂商已标记下线")).toBeVisible();
  expect(screen.queryByRole("button", { name: "将 型号乙 设为默认" })).toBeNull();
  expect(pool().queryByText("视频乙")).toBeNull();
  expect(screen.queryByText("来自供应商")).toBeNull();
  expect(screen.queryByLabelText("具体型号")).toBeNull();
  await openAdd();
  expect(screen.getByRole("searchbox")).toHaveValue("");
  expect(state.posts).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "加入并设为默认 来自供应商" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "来自供应商" })).toHaveFocus());
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.connection.models.at(-1)).toMatchObject({ isDefault: true, modelId: "from-supplier" });
  expect(state.syncs).toBe(1);
});

it("编辑其他型号可停用并重新启用，不影响同连接的默认型号，也不触发测试和目录请求", async () => {
  const state = routes(); page();
  for (const enabled of [false, true]) {
    const edit = await screen.findByRole("button", { name: "编辑型号 型号乙" });
    await userEvent.click(edit);
    const dialog = within(screen.getByRole("dialog", { name: "配置型号" }));
    expect(dialog.getByLabelText("型号 ID")).toHaveValue("beta");
    await userEvent.click(dialog.getByLabelText("启用此型号"));
    await userEvent.click(dialog.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(edit).toHaveFocus());
    const saved = state.posts.at(-1)!.connection.models;
    expect(saved.map(model => model.id)).toEqual(["first", "second", "third"]);
    expect(saved[0]).toMatchObject({ enabled: true, isDefault: true });
    expect(saved[1]).toMatchObject({ enabled, isDefault: false });
    expect(rowFor("型号甲 · 我的 OpenAI").getByText("默认")).toBeVisible();
    if (!enabled) {
      expect(screen.getByText("型号已停用")).toBeVisible();
      expect(screen.queryByRole("button", { name: "将 型号乙 设为默认" })).toBeNull();
    }
  }
  expect(screen.getByRole("button", { name: "将 型号乙 设为默认" })).toBeEnabled();
  expect(state.posts).toHaveLength(2);
  expect(state.syncs).toBe(0);
});

it("测试失败不影响读目录，改连接后丢弃已失效的慢目录响应，重新打开只读新目录", async () => {
  let resolveSlow!: (result: Response) => void;
  const slow = new Promise<Response>(resolve => { resolveSlow = resolve; });
  const state = routes({
    probe: () => Response.json({ code: "TEMPORARILY_UNAVAILABLE", message: "探测暂时失败" }, { status: 503 }),
    directory: () => slow,
  });
  page();
  await screen.findByRole("heading", { name: "型号甲" });
  const row = connectionRow("我的 OpenAI");
  await userEvent.click(row.getByRole("button", { name: "测试连接" }));
  expect(await row.findByRole("alert")).toHaveTextContent("探测暂时失败");
  expect(row.getByRole("button", { name: "重试测试" })).toBeEnabled();
  expect(state.syncs).toBe(0);
  await userEvent.click(row.getByRole("button", { name: "读取目录" }));
  expect(screen.getByRole("button", { name: "读取中…" })).toBeDisabled();
  await userEvent.click(row.getByRole("button", { name: "编辑连接" }));
  const dialog = within(screen.getByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("连接名称"), "新版");
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await screen.findByText(/配置已保存/);
  await act(async () => { resolveSlow(Response.json(directory())); await slow; });
  state.options.directory = () => Response.json({ ...directory(), models: [{ ...directory().models[1], id: "new", name: "新目录项" }] });
  await userEvent.click(connectionRow("我的 OpenAI新版").getByRole("button", { name: "读取目录" }));
  expect(await screen.findByRole("button", { name: "加入并设为默认 新目录项" })).toBeEnabled();
  expect(screen.queryByText("来自供应商")).toBeNull();
  expect(state.syncs).toBe(2);
  expect(state.posts).toHaveLength(1);
});

it("保存已确认但重读失败只重试读取，不重复写入", async () => {
  const state = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  state.options.failRead = true;
  await userEvent.click(screen.getByRole("button", { name: "将 型号乙 设为默认" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("配置已保存，读取最新配置失败");
  expect(screen.queryByRole("button", { name: "重试保存" })).toBeNull();
  state.options.failRead = false;
  await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
  expect(await screen.findByRole("heading", { name: "型号乙" })).toBeVisible();
  expect(state.posts).toHaveLength(1);
  expect(state.reads).toBe(3);
});

it("从目录保存被拒保留搜索和默认，版本冲突重读失败保留恢复入口", async () => {
  const state = routes({
    post: () => Response.json({ code: "INVALID_INPUT", message: "此型号尚未接入执行能力" }, { status: 400 }),
  }); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  await userEvent.type(screen.getByRole("searchbox"), "supplier");
  const action = screen.getByRole("button", { name: "加入并设为默认 来自供应商" });
  await userEvent.click(action);
  expect(await screen.findByText("此型号尚未接入执行能力")).toBeVisible();
  expect(screen.getByRole("searchbox")).toHaveValue("supplier");
  expect(rowFor("型号甲 · 我的 OpenAI").getByText("默认")).toBeVisible();
  state.options.failRead = true;
  state.options.post = () => Response.json({ code: "STALE_REVISION", message: "配置已更新" }, { status: 409 });
  await userEvent.click(action);
  expect(await screen.findByRole("alert")).toHaveTextContent("配置读取失败");
  state.options.failRead = false;
  await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(screen.getByRole("heading", { name: "型号甲" })).toBeVisible();
  expect(state.posts).toHaveLength(2);
  expect(state.syncs).toBe(1);
});

it("从连接列表编辑时 Tab 正反循环，冲突保留草稿并阻止覆盖，关闭重读并返回原按钮", async () => {
  const state = routes({ post: () => Response.json({ code: "STALE_REVISION", message: "其他页面已保存更改" }, { status: 409 }) });
  page(); await screen.findByRole("heading", { name: "型号甲" });
  const edit = connectionRow("另一家视频").getByRole("button", { name: "编辑连接" });
  await userEvent.click(edit);
  const dialog = within(screen.getByRole("dialog", { name: "连接配置" }));
  const input = dialog.getByLabelText("连接名称");
  expect(input).toHaveFocus();
  const close = dialog.getByRole("button", { name: "关闭配置" });
  const save = dialog.getByRole("button", { name: "保存" });
  close.focus();
  await userEvent.tab({ shift: true });
  expect(save).toHaveFocus();
  await userEvent.tab();
  expect(close).toHaveFocus();
  await userEvent.type(input, "草稿");
  await userEvent.click(save);
  expect(await dialog.findByRole("alert")).toHaveTextContent("其他页面已保存更改");
  expect(input).toHaveValue("另一家视频草稿");
  expect(save).toBeDisabled();
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]).toMatchObject({ expectedRevision: 1, connection: { id: "provider-ark2" } });
  expect(state.reads).toBe(1);
  await userEvent.keyboard("{Escape}");
  expect(edit).toHaveFocus();
  await waitFor(() => expect(state.reads).toBe(2));
  expect(state.syncs).toBe(0);
});

it("未保存凭据、停用和可用连接均可编辑，浏览和切换不批量读取目录", async () => {
  const settings = fixture();
  settings.connections[0]!.credentialConfigured = false;
  settings.connections[0]!.apiKey = null;
  settings.connections[1]!.enabled = false;
  const state = routes({ settings }); page();
  await screen.findByRole("heading", { name: "未设置默认模型" });
  expect(connectionRow("我的 OpenAI").getByText("未配置凭据")).toBeVisible();
  expect(connectionRow("火山引擎").getByText("已停用")).toBeVisible();
  expect(pool().getByText("3 个已选 · 0 个已配置")).toBeVisible();
  expect(pool().queryByText("默认")).toBeNull();
  expect(pool().queryByRole("button", { name: /设为默认/ })).toBeNull();
  const missing = rowFor("型号甲 · 我的 OpenAI");
  expect(missing.getByText(/未配置凭据/)).toBeVisible();
  await userEvent.click(missing.getByRole("button", { name: "编辑连接" }));
  expect(screen.getByLabelText("使用连接")).toHaveValue("provider-openai");
  await userEvent.keyboard("{Escape}");
  for (const name of ["我的 OpenAI", "火山引擎"]) {
    const row = connectionRow(name);
    expect(row.getByRole("button", { name: "读取目录" })).toBeDisabled();
    expect(row.getByRole("button", { name: "测试连接" })).toBeDisabled();
    await userEvent.click(row.getByRole("button", { name: "编辑连接" }));
    expect(screen.getByLabelText("连接名称")).toHaveValue(name);
    await userEvent.keyboard("{Escape}");
  }
  await userEvent.click(screen.getByRole("tab", { name: "视频模型" }));
  expect(pool().getByText("2 个已选 · 1 个已配置（未验证调用）")).toBeVisible();
  const disabled = rowFor("视频甲 · 火山引擎");
  expect(disabled.getByText(/已停用/)).toBeVisible();
  expect(disabled.queryByRole("button", { name: /设为默认/ })).toBeNull();
  await userEvent.click(disabled.getByRole("button", { name: "编辑连接" }));
  expect(screen.getByLabelText("使用连接")).toHaveValue("provider-ark");
  await userEvent.keyboard("{Escape}");
  expect(rowFor("视频乙 · 另一家视频").getByRole("button", { name: /设为默认/ })).toBeEnabled();
  await openAdd();
  expect(screen.getByLabelText("选择连接")).toHaveValue("provider-ark2");
  expect(screen.queryByRole("option", { name: "火山引擎" })).toBeNull();
  expect(state.posts).toHaveLength(0);
  expect(state.syncs).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("S26 手输复用同一连接目录的推荐，显式关闭可保存，取消恢复焦点且不写入", async () => {
  const api = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  expect(await screen.findByRole("button", { name: "加入模型池 来自供应商" })).toBeEnabled();
  const add = screen.getByRole("button", { name: "手动添加文本型号" });
  await userEvent.click(add);
  let dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByLabelText("型号 ID")).toHaveFocus();
  await userEvent.type(dialog.getByLabelText("型号 ID"), "from-supplier");
  await userEvent.tab();
  expect(dialog.getByText(/推荐 · 上下文窗口 128,000 · 最大输出 8,000/)).toBeVisible();
  expect(dialog.getByText("高级设置").closest("details")).not.toHaveAttribute("open");
  await userEvent.keyboard("{Escape}");
  expect(add).toHaveFocus();
  expect(api.posts).toHaveLength(0);
  await userEvent.click(add);
  dialog = within(screen.getByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("型号 ID"), "from-supplier");
  await userEvent.selectOptions(dialog.getByLabelText("推理强度"), "off");
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.capabilityReads).toHaveLength(0);
  expect(api.posts[0]!.connection.models.at(-1)).toMatchObject({
    modelId: "from-supplier", name: "from-supplier", contextWindowTokens: 128_000, maxOutputTokens: 8000,
    thinkingLevel: "off", isDefault: false,
  });
});

it("S26 编辑回读实际注册值，允许调 OpenAI 窗口并且只主动采用推荐", async () => {
  const settings = fixture();
  settings.modelStatuses[0] = {
    ...settings.modelStatuses[0]!, textCapability: capability(272_000, 128_000, 16_384),
    textExecution: { contextWindowTokens: 32_000, maxOutputTokens: 1000, thinkingLevel: "medium" },
  };
  const api = routes({ settings }); page();
  await userEvent.click(await screen.findByRole("button", { name: "编辑型号 型号甲" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/当前执行配置 · 上下文窗口 32,000 · 最大输出 1,000 · 推理中/)).toBeVisible();
  expect(dialog.getByRole("option", { name: "跟随模型默认（中）" })).toBeVisible();
  await userEvent.click(dialog.getByText("高级设置"));
  const window = dialog.getByLabelText("上下文窗口（tokens）");
  const output = dialog.getByLabelText("最大输出（tokens）");
  expect(window).toHaveValue(32_000);
  expect(output).toHaveValue(1000);
  await userEvent.clear(window);
  await userEvent.type(window, "272001");
  expect(dialog.getByText(/超过该型号上限 272000/)).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  expect(api.posts).toHaveLength(0);
  await userEvent.click(dialog.getByRole("button", { name: "采用推荐" }));
  expect(window).toHaveValue(272_000);
  expect(output).toHaveValue(16_384);
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.posts[0]!.connection.models[0]).toMatchObject({
    contextWindowTokens: 272_000, maxOutputTokens: 16_384, thinkingLevel: "default", isDefault: true,
  });
  expect(api.capabilityReads).toHaveLength(0);
});

it("S26 文本身份失焦读取去重，改址保留手填值并隔离迟到的旧推荐", async () => {
  let answerFirst!: (response: Response) => void;
  const oldResponse = new Promise<Response>(resolve => { answerFirst = resolve; });
  const settings = fixture();
  settings.connections[0] = { ...settings.connections[0]!, protocol: "openai-chat-completions", models: [] };
  const api = routes({ settings, capabilities: query => query.get("baseUrl")?.includes("api.openai.com")
    ? oldResponse : Response.json(capability(null, null, null)) });
  page();
  await screen.findByRole("heading", { name: "文本模型池" });
  await openAdd();
  await userEvent.click(screen.getByRole("button", { name: "手动添加文本型号" }));
  const dialog = within(screen.getByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("型号 ID"), "changed-target");
  expect(api.capabilityReads).toHaveLength(0);
  await userEvent.keyboard("{Enter}{Enter}");
  expect(api.capabilityReads).toHaveLength(1);
  await userEvent.click(dialog.getByText("高级设置"));
  await userEvent.type(dialog.getByLabelText("上下文窗口（tokens）"), "14000");
  await userEvent.type(dialog.getByLabelText("最大输出（tokens）"), "1234");
  const address = dialog.getByLabelText("此型号接口地址（可选）");
  await userEvent.type(address, "https://gateway.example.test/v2");
  expect(api.capabilityReads).toHaveLength(1);
  await userEvent.tab();
  expect(await dialog.findByText("推理能力未核实，当前适配按关闭执行。")).toBeVisible();
  await act(async () => { answerFirst(Response.json(capability(272_000, 128_000, 16_384))); await oldResponse; });
  expect(api.capabilityReads.map(query => Object.fromEntries(query))).toEqual([
    { protocol: "openai-chat-completions", baseUrl: "https://api.openai.com/v1", modelId: "changed-target" },
    { protocol: "openai-chat-completions", baseUrl: "https://gateway.example.test/v2", modelId: "changed-target" },
  ]);
  expect(dialog.queryByText(/推荐 · 上下文窗口 272,000/)).toBeNull();
  expect(dialog.getByLabelText("上下文窗口（tokens）")).toHaveValue(14_000);
  expect(dialog.getByLabelText("最大输出（tokens）")).toHaveValue(1234);
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.posts[0]!.connection.models[0]).toMatchObject({ contextWindowTokens: 14_000, maxOutputTokens: 1234, baseUrl: "https://gateway.example.test/v2" });
});

it("S26 只支持高档的型号仍提供推理选项，已核不支持才显示原生关闭", async () => {
  const settings = fixture();
  settings.modelStatuses[0] = { ...settings.modelStatuses[0]!, thinking: { levels: ["high"], defaultLevel: "high" } };
  settings.modelStatuses[1] = { ...settings.modelStatuses[1]!, textCapability: {
    ...capability(32_000, 1000, 1000), thinking: { levels: ["off"], defaultLevel: "off" },
  } };
  routes({ settings }); page();
  const select = await screen.findByLabelText("推理强度");
  expect(within(select).getByRole("option", { name: "跟随模型默认（高）" })).toBeVisible();
  expect(within(select).queryByRole("option", { name: "关闭" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "编辑型号 型号乙" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("此型号原生不支持推理，按关闭执行。")).toBeVisible();
  expect(dialog.queryByLabelText("推理强度")).toBeNull();
});

it.each([
  ["gpt-6-luna", null, "gpt-6.1-sol"],
  ["夜间助手", null, "夜间助手"],
  ["gpt-6-luna", "我的编剧", "我的编剧"],
] as const)("S26 RC2 改型号 ID 时保留自定义名称，自动名称随 ID 更新（%s / %s）", async (original, manual, expected) => {
  const settings = fixture();
  const model = settings.connections[0]!.models[0]!;
  model.modelId = "gpt-6-luna";
  model.name = original;
  const api = routes({ settings, capabilities: () => Response.json(capability(272_000, 128_000, 16_384)) });
  page();
  await userEvent.click(await screen.findByRole("button", { name: `编辑型号 ${original}` }));
  const dialog = within(screen.getByRole("dialog"));
  const id = dialog.getByLabelText("型号 ID");
  const name = dialog.getByLabelText("型号名称");
  if (manual) {
    await userEvent.clear(name);
    await userEvent.type(name, manual);
  }
  await userEvent.clear(id);
  await userEvent.type(id, "gpt-6.1-sol");
  expect(name).toHaveValue(expected);
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.posts[0]!.connection.models[0]).toMatchObject({ modelId: "gpt-6.1-sol", name: expected, isDefault: true, maxOutputTokens: 1000 });
});

it.each(["修正容量", "停用型号"] as const)("S26 RC2 连接停用时仍可编辑旧型号并%s", async action => {
  const settings = fixture();
  const connection = settings.connections[0]!;
  connection.enabled = false;
  connection.models[0]!.isDefault = false;
  connection.models[1]!.contextWindowTokens = 500_000;
  settings.modelStatuses[1] = {
    ...settings.modelStatuses[1]!, unavailableReason: "连接已停用",
    textCapability: capability(272_000, 128_000, 16_384), textExecution: null,
  };
  const api = routes({ settings });
  page();
  await userEvent.click(await screen.findByRole("button", { name: "编辑型号 型号乙" }));
  const dialog = within(screen.getByRole("dialog"));
  await userEvent.click(dialog.getByText("高级设置"));
  expect(dialog.getByLabelText("上下文窗口（tokens）")).toHaveValue(500_000);
  expect(dialog.getByText(/上下文窗口 500000 超过该型号上限 272000/)).toBeVisible();
  if (action === "修正容量") {
    const window = dialog.getByLabelText("上下文窗口（tokens）");
    await userEvent.clear(window);
    await userEvent.type(window, "272000");
  } else {
    await userEvent.click(dialog.getByLabelText("启用此型号"));
  }
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.posts[0]!.connection.enabled).toBe(false);
  expect(api.posts[0]!.connection.models).toEqual(connection.models.map(model => model.id === "second"
    ? action === "修正容量" ? { ...model, contextWindowTokens: 272_000 } : { ...model, enabled: false }
    : model));
  expect(api.capabilityReads).toHaveLength(0);
});

it("S26 RC2 小窗口在目录加入前和高级设置折叠时提示空上下文预算，足够时清除提醒", async () => {
  const settings = fixture();
  settings.connections[0]!.protocol = "openai-chat-completions";
  const listing = directory();
  listing.models = [
    { id: "small", name: "小窗口", kinds: ["text"], status: "listed", contextWindowTokens: 4096, maxOutputTokens: 2048,
      textCapability: { ...capability(4096, 2048, 1024), requestOutputMinimum: null } },
    { id: "large", name: "足量窗口", kinds: ["text"], status: "listed", contextWindowTokens: 8192, maxOutputTokens: 1024,
      textCapability: { ...capability(8192, 1024, 1024), requestOutputMinimum: null } },
    { id: "protocol-minimum", name: "协议下限", kinds: ["text"], status: "listed", contextWindowTokens: 4096, maxOutputTokens: 1024,
      textCapability: capability(4096, 1024, 1024) },
    { id: "provider-default", name: "供应商限制", kinds: ["text"], status: "listed", contextWindowTokens: 4096, maxOutputTokens: 1024,
      textCapability: { ...capability(4096, 1024, 1024), requestOutputMinimum: null, requestOutputUsesProviderDefault: true } },
  ];
  routes({ settings, directory: () => Response.json(listing) });
  page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  const budget = /即使上下文为空，输出预算也只有 1 tokens/;
  const directoryRow = (name: string) => within(screen.getByText(name).closest(".agent-model-row") as HTMLElement);
  expect(directoryRow("小窗口").getByText(budget)).toBeVisible();
  expect(directoryRow("小窗口").queryByText(/发给供应商|由供应商决定/)).toBeNull();
  expect(directoryRow("足量窗口").queryByText(budget)).toBeNull();
  expect(directoryRow("协议下限").getByText(/发给供应商的输出上限至少为 16 tokens/)).toBeVisible();
  expect(directoryRow("供应商限制").getByText(/单次请求的输出上限由供应商决定/)).toBeVisible();
  expect(screen.getByRole("button", { name: "加入模型池 小窗口" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "手动添加文本型号" }));
  const dialog = within(screen.getByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("型号 ID"), "small");
  expect(dialog.getByText("高级设置").closest("details")).not.toHaveAttribute("open");
  expect(dialog.getByText(budget)).toBeVisible();
  await userEvent.click(dialog.getByText("高级设置"));
  const window = dialog.getByLabelText("上下文窗口（tokens）");
  await userEvent.clear(window);
  await userEvent.type(window, "8192");
  expect(dialog.getByLabelText("最大输出（tokens）")).toHaveValue(1024);
  expect(dialog.queryByText(budget)).toBeNull();
});

it("S26 RC2 继承和显式同址复用已保存能力且不查询，异址同 ID 请求一次并可保存", async () => {
  const settings = fixture();
  const connection = settings.connections[0]!;
  connection.protocol = "openai-chat-completions";
  settings.modelStatuses[0] = { ...settings.modelStatuses[0]!, textCapability: capability(32_000, 8000, 8000) };
  const api = routes({ settings, capabilities: () => Response.json(capability(64_000, 9000, 9000)) });
  page();
  await screen.findByRole("heading", { name: "型号甲" });
  await openAdd();
  await userEvent.click(screen.getByRole("button", { name: "手动添加文本型号" }));
  const dialog = within(screen.getByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("型号 ID"), "alpha");
  await userEvent.tab();
  const duplicate = /已登记相同接口地址和型号 ID/;
  expect(dialog.getByText(duplicate)).toBeVisible();
  expect(dialog.getByText(/推荐 · 上下文窗口 32,000 · 最大输出 8,000/)).toBeVisible();
  expect(dialog.getByRole("button", { name: "保存" })).toBeDisabled();

  const address = dialog.getByLabelText("此型号接口地址（可选）");
  await userEvent.type(address, connection.baseUrl + "/");
  await userEvent.tab();
  expect(dialog.getByText(duplicate)).toBeVisible();
  expect(dialog.getByText(/推荐 · 上下文窗口 32,000 · 最大输出 8,000/)).toBeVisible();
  expect(api.capabilityReads).toHaveLength(0);
  expect(api.posts).toHaveLength(0);

  await userEvent.clear(address);
  await userEvent.type(address, "https://gateway.example.test/v2");
  await userEvent.tab();
  expect(await dialog.findByText(/推荐 · 上下文窗口 64,000 · 最大输出 9,000/)).toBeVisible();
  expect(dialog.queryByText(duplicate)).toBeNull();
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.capabilityReads.map(query => query.get("baseUrl"))).toEqual(["https://gateway.example.test/v2"]);
  expect(api.posts[0]!.connection.models.at(-1)).toMatchObject({ modelId: "alpha", baseUrl: "https://gateway.example.test/v2" });
});

it.each([
  ["deploy-alpha", null, "deploy-beta"],
  ["供应商展示名称", null, "供应商展示名称"],
  ["deploy-alpha", "我改过的名称", "我改过的名称"],
] as const)("S26 RC3 目录补填改 ID 时只更新自动名称（%s / %s）", async (directoryName, manualName, expected) => {
  const settings = fixture();
  const connection = settings.connections[0]!;
  connection.protocol = "openai-chat-completions";
  const partial = capability(32_000, null, null);
  const unknown = capability(null, null, null);
  const api = routes({
    settings,
    directory: () => Response.json({ ...directory(), models: [{
      id: "deploy-alpha", name: directoryName, status: "listed", kinds: ["text"], contextWindowTokens: 32_000,
      maxOutputTokens: null, textCapability: partial,
    }] }),
    capabilities: () => Response.json(unknown),
  });
  page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  await userEvent.click(screen.getByRole("checkbox", { name: /显示全部/ }));
  await userEvent.click(await screen.findByRole("button", { name: `配置型号 ${directoryName}` }));
  const dialog = within(screen.getByRole("dialog"));
  const id = dialog.getByLabelText("型号 ID");
  const name = dialog.getByLabelText("型号名称");
  expect(id).toHaveValue("deploy-alpha");
  expect(name).toHaveValue(directoryName);
  if (manualName) {
    await userEvent.clear(name);
    await userEvent.type(name, manualName);
  }
  await userEvent.clear(id);
  await userEvent.type(id, "deploy-beta");
  await userEvent.tab();
  expect(name).toHaveValue(expected);
  await dialog.findByText(/推理能力未核实/);
  await userEvent.click(dialog.getByText("高级设置"));
  await userEvent.type(dialog.getByLabelText("上下文窗口（tokens）"), "64000");
  await userEvent.type(dialog.getByLabelText("最大输出（tokens）"), "12000");
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.posts[0]!.connection.models.at(-1)).toMatchObject({
    modelId: "deploy-beta", name: expected, contextWindowTokens: 64_000, maxOutputTokens: 12_000, enabled: true, isDefault: false,
  });
  expect(api.capabilityReads.map(query => query.get("modelId"))).toEqual(["deploy-beta"]);
});

it("S26 RC3 同一规范化身份从历史地址改到官方地址时刷新能力并校验保留值", async () => {
  const official = "https://ark.cn-beijing.volces.com/api/v3";
  const settings = fixture();
  settings.connections[0]!.protocol = "ark";
  const old = settings.connections[0]!.models[0]!;
  Object.assign(old, {
    modelId: "doubao-seed-2-1-pro-260915", baseUrl: official + "//", contextWindowTokens: 500_000, maxOutputTokens: 12_000,
  });
  settings.modelStatuses[0] = { ...settings.modelStatuses[0]!, textCapability: capability(null, null, null) };
  const api = routes({ settings, capabilities: () => Response.json(capability(256_000, 128_000, 16_384)) });
  page();
  await userEvent.click(await screen.findByRole("button", { name: "编辑型号 型号甲" }));
  const dialog = within(screen.getByRole("dialog"));
  const address = dialog.getByLabelText("此型号接口地址（可选）");
  expect(address).toHaveValue(official + "//");
  await userEvent.clear(address);
  await userEvent.type(address, official);
  await userEvent.tab();
  expect(await dialog.findByText(/推荐 · 上下文窗口 256,000/)).toBeVisible();
  expect(api.capabilityReads.map(query => query.get("baseUrl"))).toEqual([official]);
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  expect(await dialog.findByText(/上下文窗口 500000 超过该型号上限 256000/)).toBeVisible();
  expect(api.posts).toHaveLength(0);
  const window = dialog.getByLabelText("上下文窗口（tokens）");
  await userEvent.clear(window);
  await userEvent.type(window, "256000");
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.posts[0]!.connection.models[0]).toMatchObject({
    baseUrl: official, contextWindowTokens: 256_000, maxOutputTokens: 12_000, isDefault: true,
  });
});

it.each(["本地查询", "复用目录"] as const)("S26 RC4 旧空连接新增文本型号时按规范地址%s", async source => {
  const official = "https://ark.cn-beijing.volces.com/api/v3";
  const modelId = "doubao-seed-2-1-pro-260915";
  const settings = fixture();
  settings.connections = [{
    id: "legacy-empty-ark", name: "旧空方舟连接", protocol: "ark", baseUrl: official + "///",
    apiKey: null, credentialConfigured: true, enabled: true, models: [],
  }];
  settings.modelStatuses = [];
  const spec: TextModelCapability = { ...capability(256_000, 128_000, 16_384), thinkingSource: "verified_spec", requestOutputMinimum: null };
  const api = routes({
    settings,
    directory: () => Response.json({ ...directory(), models: [{
      id: modelId, name: modelId, kinds: ["text"], status: "listed",
      contextWindowTokens: 256_000, maxOutputTokens: 128_000, textCapability: spec,
    }] }),
    capabilities: () => Response.json(spec),
  });
  page();
  await screen.findByRole("heading", { name: "文本模型池" });
  if (source === "复用目录") {
    await readDirectory();
    await screen.findByRole("button", { name: `加入模型池 ${modelId}` });
  } else {
    await openAdd();
  }
  await userEvent.click(screen.getByRole("button", { name: "手动添加文本型号" }));
  const dialog = within(screen.getByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("型号 ID"), modelId);
  await userEvent.tab();
  expect(await dialog.findByText(/推荐 · 上下文窗口 256,000 · 最大输出 16,384/)).toBeVisible();
  const thinking = dialog.getByLabelText("推理强度");
  expect(within(thinking).getByRole("option", { name: "跟随模型默认（中）" })).toBeVisible();
  if (source === "复用目录") {
    await userEvent.type(dialog.getByLabelText("此型号接口地址（可选）"), official + "/////");
    const updatedThinking = await dialog.findByLabelText("推理强度");
    await userEvent.selectOptions(updatedThinking, "high");
    expect(updatedThinking).toHaveValue("high");
  }
  await userEvent.click(dialog.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(api.posts).toHaveLength(1));
  expect(api.capabilityReads.map(query => query.get("baseUrl"))).toEqual(source === "复用目录" ? [] : [official]);
  expect(api.posts[0]!.connection.models[0]).toMatchObject({
    modelId, contextWindowTokens: 256_000, maxOutputTokens: 16_384,
    ...(source === "复用目录" && { baseUrl: official + "/////", thinkingLevel: "high" }),
  });
});
