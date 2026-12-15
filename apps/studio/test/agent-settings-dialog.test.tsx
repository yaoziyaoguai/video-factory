import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FrameSettings } from "../src/client/agent/FrameSettings.js";
import type { AvailableProviderModels, ProviderConnectionSettings, SaveProviderConnection } from "../src/shared/agent/generated/contracts.js";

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

const directory = (): AvailableProviderModels => ({ models: [
  { id: "alpha", name: "甲目录名", kinds: ["text"], status: "listed", contextWindowTokens: 32000, maxOutputTokens: 4000 },
  { id: "from-supplier", name: "来自供应商", kinds: ["text"], status: "listed", contextWindowTokens: 128000, maxOutputTokens: 8000 },
  { id: "retired-one", name: "已下线", kinds: ["text"], status: "retired", contextWindowTokens: null, maxOutputTokens: null },
  { id: "faux-video-2", name: "视频乙", kinds: ["video"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
], hasMore: false, syncedAt: "2026-10-31T06:00:00Z" });

function routes(options: { directory?: (url: string) => Response | Promise<Response>; probe?: (url: string) => Response; failRead?: boolean; settings?: ProviderConnectionSettings; post?: (body: SaveProviderConnection) => Response | Promise<Response> } = {}) {
  let value = options.settings ?? fixture(); const posts: SaveProviderConnection[] = []; let reads = 0; let syncs = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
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
  return { posts, get reads() { return reads; }, get syncs() { return syncs; }, options };
}
const defaults = () => within(screen.getByRole("article", { name: /^默认/ }));
const connectionRow = (name: string) => within(screen.getByRole("group", { name }));
const readDirectory = () => userEvent.click(defaults().getByRole("button", { name: "读取目录" }));
const apply = () => defaults().getByRole("button", { name: "设为默认" });
function page(refresh = vi.fn(async () => {})) { return render(<FrameSettings page="models" bootstrap={null} conversations={[]} onConversation={() => {}} onPage={() => {}} onCatalogRefresh={refresh} />); }
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("每类一个默认，页面不明文展示 Key，其他型号按连接标注", async () => {
  routes(); page();
  expect(await screen.findByText("用于新的请求和方案")).toBeVisible();
  expect(screen.getByRole("heading", { name: "型号甲" })).toBeTruthy();
  expect(screen.queryByDisplayValue("synthetic-shared-key")).toBeNull();
  expect(screen.getByRole("heading", { name: "默认模型" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "连接管理" })).toBeVisible();
  expect(screen.queryByText(/备选|模型池|池内/)).toBeNull();
  expect(screen.getAllByRole("button", { name: /^将 .* 设为默认$/ })).toHaveLength(2);
  expect(screen.getByText("型号乙").closest(".agent-model-row")!.textContent).toContain("我的 OpenAI");
  expect(screen.getByText("型号丙").closest(".agent-model-row")!.textContent).toContain("我的 OpenAI");
});

it("进入与切换用途预选默认型号，MiniMax 配音与 OpenAI 配音可切换且浏览不写库", async () => {
  const settings = fixture();
  settings.connections[0]!.models.push({ id: "speech-backup", name: "OpenAI 配音", modelId: "gpt-realtime-2.1-mini", kind: "speech", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: false });
  settings.connections.push({ id: "provider-minimax", name: "我的 MiniMax", protocol: "minimax", baseUrl: "https://api.minimax.cn", apiKey: "synthetic-minimax-key", credentialConfigured: true, enabled: true,
    models: [{ id: "speech-current", name: "MiniMax 当前配音", modelId: "speech-2.8-turbo", kind: "speech", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true }] });
  const { posts } = routes({ settings }); page();
  await screen.findByText("用于新的请求和方案");
  expect(screen.getByLabelText("具体型号")).toHaveValue("first");
  expect(apply()).toBeDisabled();
  await userEvent.click(screen.getByRole("tab", { name: /配音模型/ }));
  expect(within(screen.getByRole("article", { name: "默认配音模型" })).getByRole("heading", { name: /MiniMax 当前配音/ })).toBeVisible();
  expect(screen.getByLabelText("供应商连接")).toHaveValue("provider-minimax");
  expect(screen.getByLabelText("具体型号")).toHaveValue("speech-current");
  expect(apply()).toBeDisabled();
  await userEvent.selectOptions(screen.getByLabelText("供应商连接"), "provider-openai");
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "speech-backup");
  expect(apply()).toBeEnabled();
  await userEvent.click(screen.getByRole("tab", { name: /视频模型/ }));
  await userEvent.click(screen.getByRole("tab", { name: /配音模型/ }));
  expect(screen.getByLabelText("供应商连接")).toHaveValue("provider-minimax");
  expect(screen.getByLabelText("具体型号")).toHaveValue("speech-current");
  expect(posts).toHaveLength(0);
});

it("浏览与取消不写库；应用选择才单次保存并切换当前", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "second");
  expect(posts).toHaveLength(0);
  await userEvent.click(screen.getByRole("tab", { name: /图片模型/ }));
  await userEvent.click(screen.getByRole("tab", { name: /文本大模型/ }));
  expect(posts).toHaveLength(0);
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "second");
  await userEvent.click(apply());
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
  await userEvent.selectOptions(screen.getByLabelText("供应商连接"), "provider-ark2");
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "video-two");
  await userEvent.click(apply());
  expect(await screen.findByText(/默认模型已切换到 视频乙/)).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.id).toBe("provider-ark2");
  expect(posts[0]!.connection.models[0]!.isDefault).toBe(true);
  await userEvent.selectOptions(screen.getByLabelText("供应商连接"), "provider-ark");
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "video-one");
  await userEvent.click(apply());
  expect(await screen.findByText(/默认模型已切换到 视频甲/)).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.connection.id).toBe("provider-ark");
});

it("其他型号可直接设为默认或移除，移除不碰其他型号", async () => {
  const { posts } = routes(); page();
  await screen.findByText("型号乙");
  await userEvent.click(screen.getByRole("button", { name: "移除 型号乙" }));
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
  expect(screen.getByRole("button", { name: "已是默认 型号甲" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "编辑型号" }));
  await userEvent.click(screen.getByRole("button", { name: "移除当前型号" }));
  expect(screen.getByRole("alert").textContent).toContain("移除后不会自动切换到其他型号");
  await userEvent.click(screen.getByRole("button", { name: "保留" }));
  expect(posts).toHaveLength(0);
  expect(screen.getByRole("button", { name: "已是默认 型号甲" })).toBeDisabled();
  expect(screen.getByLabelText("具体型号")).toHaveValue("first");
  await userEvent.click(screen.getByRole("button", { name: "编辑型号" }));
  await userEvent.click(screen.getByRole("button", { name: "移除当前型号" }));
  await userEvent.click(screen.getByRole("button", { name: "移除并暂不配置" }));
  expect(await screen.findByText("已移除默认型号，其他型号和历史记录保留。")).toBeVisible();
  expect(screen.getByText("未设置默认模型")).toBeTruthy();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.models.map(model => model.id)).toEqual(["second", "third"]);
  expect(posts[0]!.connection.models.some(model => model.isDefault)).toBe(false);
});

it("不可执行的型号如实展示：选择器禁用，其他型号行不能设为默认", async () => {
  const settings = fixture();
  settings.modelStatuses = settings.modelStatuses.map(item => item.modelEntryId === "second"
    ? { ...item, unavailableReason: "请填写型号的上下文窗口和最大输出" } : item);
  routes({ settings }); page();
  await screen.findByText("型号乙");
  const option = within(screen.getByLabelText("具体型号") as HTMLSelectElement).getByRole("option", { name: /型号乙/ }) as HTMLOptionElement;
  expect(option.disabled).toBe(true);
  expect(option.textContent).toContain("请填写型号的上下文窗口和最大输出");
  const row = screen.getByText("型号乙").closest(".agent-model-row") as HTMLElement;
  expect(within(row).queryByRole("button", { name: /设为默认/ })).toBeNull();
  expect(row.textContent).toContain("请填写型号的上下文窗口和最大输出");
});

it("视频当前在独立供应商连接；设置后文本默认不变", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(screen.getByRole("tab", { name: /视频模型/ }));
  await screen.findByText("未设置默认模型");
  await userEvent.selectOptions(screen.getByLabelText("供应商连接"), "provider-ark");
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "video-one");
  await userEvent.click(apply());
  expect(await screen.findByText(/默认模型已切换到 视频甲/)).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.connection.id).toBe("provider-ark");
  expect(Object.fromEntries(posts[0]!.connection.models.map(model => [model.id, model.isDefault]))).toEqual({ "video-one": true });
  await userEvent.click(screen.getByRole("tab", { name: /文本大模型/ }));
  expect(screen.getByRole("heading", { name: "型号甲" })).toBeTruthy();
  expect(screen.getByText("用于新的请求和方案")).toBeTruthy();
});

it("读取目录只更新可选目录，不写库、不换默认", async () => {
  const state = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  expect(await screen.findByRole("button", { name: "将 来自供应商 设为默认" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "仅启用 来自供应商" })).toBeEnabled();
  expect(screen.getByText(/个文本大模型目录条目/).textContent).toContain("2");
  expect(screen.getAllByText("型号甲").length).toBeGreaterThan(0);
  expect(screen.getByText("用于新的请求和方案")).toBeTruthy();
  await userEvent.type(screen.getByRole("searchbox", { name: "搜索型号" }), "supplier");
  expect(screen.queryByRole("button", { name: "已是默认 型号甲" })).toBeNull();
  expect(screen.getByRole("button", { name: "仅启用 来自供应商" })).toBeVisible();
  expect(state.posts).toHaveLength(0);
  expect(state.syncs).toBe(1);
});

it("目录可以只启用，容量来自目录，已下线条目不可启用", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await readDirectory();
  await screen.findByRole("button", { name: "仅启用 来自供应商" });
  expect(screen.queryByRole("button", { name: /启用 已下线/ })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "仅启用 来自供应商" }));
  expect(await screen.findByText(/来自供应商 已启用/)).toBeVisible();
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
  await userEvent.click(await within(fresh).findByRole("button", { name: "仅启用 视频乙" }));
  expect(await screen.findByText(/视频乙 已启用/)).toBeVisible();
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.connection.id).toBe("provider-fresh");
  expect(state.posts[0]!.connection.models[0]).toMatchObject({ modelId: "faux-video-2", kind: "video" });
  expect(state.syncs).toBe(2);
});

it("保存结果未知保留原命令重试；不重复提交另一份修改", async () => {
  let failures = 0;
  const { posts } = routes({ post: body => { failures++; if (failures === 1) throw new Error("network lost"); return Response.json({ revision: 99, replayed: false, saved: body }); } });
  page(); await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "second");
  await userEvent.click(apply());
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
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "second");
  await userEvent.click(apply());
  expect(await screen.findByText(/已重新读取最新状态/)).toBeVisible();
  expect(state.reads).toBeGreaterThan(before);
  expect(screen.getAllByText("型号甲").length).toBeGreaterThan(0);
  expect(state.posts).toHaveLength(1);
});

it("连接配置共用一份 Key；改 Key 不重建型号，明文只在弹窗可见", async () => {
  const { posts } = routes(); page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.click(screen.getByRole("button", { name: "编辑所选连接" }));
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
  await userEvent.click(screen.getByRole("button", { name: "编辑所选连接" }));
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
  expect(screen.queryByRole("button", { name: "编辑所选连接" })).toBeNull();
  state.options.failRead = false;
  await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
  expect(await screen.findByRole("heading", { name: "型号甲" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "编辑所选连接" }));
  const dialog = screen.getByRole("dialog", { name: "连接配置" });
  expect(within(dialog).getByLabelText("API Key")).toBeTruthy();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "编辑所选连接" })));
});

it("工作台状态刷新失败不再写配置", async () => {
  const { posts } = routes(); page(vi.fn(async () => { throw new Error("refresh failed"); }));
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "second");
  await userEvent.click(apply());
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
  await userEvent.click(await screen.findByRole("button", {name:"编辑所选连接"}));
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
  expect(await screen.findByRole("combobox",{name:"文本连接"})).toHaveValue(gateway.id);
  await userEvent.click(screen.getByRole("button",{name:"手动添加文本型号"}));
  const dialog = screen.getByRole("dialog",{name:"配置型号"});
  await userEvent.type(within(dialog).getByLabelText("型号名称"),"分镜助手");
  await userEvent.type(within(dialog).getByLabelText("型号 ID"),"ep-director");
  await userEvent.type(within(dialog).getByLabelText("上下文窗口（tokens）"),"32000");
  await userEvent.type(within(dialog).getByLabelText("最大输出（tokens）"),"4096");
  await userEvent.click(within(dialog).getByRole("button",{name:"保存"}));
  await waitFor(()=>expect(api.posts).toHaveLength(1));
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
  await userEvent.selectOptions(screen.getByLabelText("供应商连接"), "provider-colab");
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "colab-ltx-1");
  await userEvent.click(apply());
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
  expect(screen.getByLabelText("供应商连接")).toHaveValue("colab");
  await userEvent.selectOptions(screen.getByLabelText("供应商连接"), "flow");
  const edit = screen.getByRole("button", { name: "编辑所选连接" });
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
  expect(screen.queryByRole("button", { name: "将 云端音乐 设为默认" })).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: "将 云端视频 设为默认" }));
  await screen.findByText(/默认模型已切换到 云端视频/);
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.connection).toMatchObject({ id: "flow", models: [{ modelId: "flow-video", kind: "video", enabled: true, isDefault: true }] });
  await userEvent.click(screen.getByRole("tab", { name: "音乐模型" }));
  expect(screen.getByLabelText("供应商连接")).toHaveValue("flow");
  await userEvent.click(defaults().getByRole("button", { name: "查看目录" }));
  expect(screen.getByRole("button", { name: "将 云端音乐 设为默认" })).toBeEnabled();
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
  await userEvent.click(screen.getByRole("button", { name: "将 来自供应商 设为默认" }));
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
    { ...listing.models[1]!, name: "缺容量", id: "unknown-context", contextWindowTokens: null },
  );
  listing.hasMore = true;
  let fail = false;
  const state = routes({ directory: () => fail
    ? Response.json({ code: "TEMPORARILY_UNAVAILABLE", message: "供应商目录繁忙" }, { status: 503 })
    : Response.json(listing) });
  page();
  await screen.findByRole("heading", { name: "型号甲" });
  await userEvent.selectOptions(screen.getByLabelText("具体型号"), "second");
  await readDirectory();
  const region = within(screen.getByRole("region", { name: "我的 OpenAI 型号目录" }));
  for (const [name, reason] of [
    ["未分类型号", /尚未适配/], ["图片生成", /图片模型/], ["已下线", /厂商已标记下线/], ["缺容量", /上下文窗口/],
  ] as const) {
    const row = region.getByText(name).closest(".agent-model-row") as HTMLElement;
    expect(row).toHaveTextContent(reason);
    expect(within(row).queryByRole("button", { name: /设为默认|启用/ })).toBeNull();
  }
  expect(region.getByText(/还有后续分页/)).toBeVisible();
  await userEvent.type(region.getByRole("searchbox"), "SUPPLIER");
  fail = true;
  await userEvent.click(region.getByRole("button", { name: "刷新目录" }));
  expect(await region.findByRole("alert")).toHaveTextContent(/供应商目录繁忙.*上次/);
  expect(region.getByRole("searchbox")).toHaveValue("SUPPLIER");
  expect(region.getByText("来自供应商")).toBeVisible();
  expect(screen.getByLabelText("具体型号")).toHaveValue("second");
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

it("已读取的目录直接进入型号下拉，不重复登记，不允许把已下线型号设为默认", async () => {
  const listing = directory();
  listing.models.push({ ...listing.models[0]!, id: "beta", status: "retired" });
  const state = routes({ directory: () => Response.json(listing) }); page();
  await screen.findByRole("heading", { name: "型号甲" });
  const opener = defaults().getByRole("button", { name: "读取目录" });
  await userEvent.click(opener);
  const search = screen.getByRole("searchbox");
  expect(search).toHaveFocus();
  await userEvent.type(search, "甲目录名");
  expect(screen.getByRole("button", { name: "已是默认 型号甲" })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(opener).toHaveFocus();
  const choices = screen.getByLabelText("具体型号");
  expect(within(choices).getAllByRole("option", { name: /alpha/ })).toHaveLength(1);
  expect(within(choices).getByRole("option", { name: /型号乙.*厂商已标记下线/ })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "将 型号乙 设为默认" })).toBeNull();
  expect(within(choices).queryByRole("option", { name: /视频乙/ })).toBeNull();
  await userEvent.selectOptions(choices, within(choices).getByRole("option", { name: /from-supplier/ }));
  expect(state.posts).toHaveLength(0);
  await userEvent.click(apply());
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
    expect(screen.getByLabelText("具体型号")).toHaveValue("first");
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
  expect(await screen.findByRole("button", { name: "将 新目录项 设为默认" })).toBeEnabled();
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
  const action = screen.getByRole("button", { name: "将 来自供应商 设为默认" });
  await userEvent.click(action);
  expect(await screen.findByText("此型号尚未接入执行能力")).toBeVisible();
  expect(screen.getByRole("searchbox")).toHaveValue("supplier");
  expect(screen.getByLabelText("具体型号")).toHaveValue("first");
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
  for (const name of ["我的 OpenAI", "火山引擎"]) {
    const row = connectionRow(name);
    expect(row.getByRole("button", { name: "读取目录" })).toBeDisabled();
    expect(row.getByRole("button", { name: "测试连接" })).toBeDisabled();
    await userEvent.click(row.getByRole("button", { name: "编辑连接" }));
    expect(screen.getByLabelText("连接名称")).toHaveValue(name);
    await userEvent.keyboard("{Escape}");
  }
  await userEvent.click(screen.getByRole("tab", { name: "视频模型" }));
  expect(screen.getByLabelText("供应商连接")).toHaveValue("provider-ark2");
  expect(state.posts).toHaveLength(0);
  expect(state.syncs).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
});
