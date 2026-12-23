import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelConnectionsPanel } from "../src/client/agent/ModelConnectionsPanel.js";
import { invalidateAllSettingsReads } from "../src/client/agent/settings-reads.js";
import type {
  ProviderConnection,
  ProviderConnectionSettings,
  RemoveProviderConnection,
} from "../src/shared/agent/generated/contracts.js";

function makeConn(overrides: Partial<ProviderConnection> & Pick<ProviderConnection, "id" | "name">): ProviderConnection {
  return {
    protocol: "openai-chat-completions",
    baseUrl: "https://provider.example.test/v1",
    apiKey: null,
    credentialConfigured: true,
    enabled: true,
    models: [],
    ...overrides,
  };
}

describe("ModelConnectionsPanel 物理移除供应商连接交互", () => {
  beforeEach(() => {
    invalidateAllSettingsReads();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("连接管理列表移除连接：二次确认说明影响、取消恢复焦点、确认调用 /settings/model-connections/remove 并刷新空态/剩余连接", async () => {
    let revision = 3;
    let connections: ProviderConnection[] = [
      makeConn({
        id: "conn-active",
        name: "主力文本连接",
        models: [{
          id: "m-1",
          kind: "text",
          name: "主力模型",
          modelId: "model-alpha",
          features: [],
          contextWindowTokens: 128_000,
          maxOutputTokens: 8_192,
          enabled: true,
          isDefault: true,
          thinkingLevel: "default",
        }],
      }),
      makeConn({
        id: "conn-retired-shell",
        name: "停用旧连接壳",
        enabled: false,
        credentialConfigured: true,
        models: [],
      }),
    ];
    const removeBodies: RemoveProviderConnection[] = [];
    const onCatalogRefresh = vi.fn(async () => {});

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/settings/model-connections")) {
        const body: ProviderConnectionSettings = {
          revision,
          connections,
          modelStatuses: connections.flatMap(c => c.models.map(m => ({ modelEntryId: m.id, unavailableReason: null, thinking: null }))),
        };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "POST" && url.endsWith("/settings/model-connections/remove")) {
        const body = JSON.parse(String(init?.body)) as RemoveProviderConnection;
        removeBodies.push(body);
        connections = connections.filter(c => c.id !== body.connectionId);
        revision += 1;
        return new Response(JSON.stringify({ revision, replayed: false }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }));

    const user = userEvent.setup();
    render(<ModelConnectionsPanel onCatalogRefresh={onCatalogRefresh} />);

    // 等待初始连接列表渲染
    await screen.findByText("停用旧连接壳");
    const removeShellBtn = screen.getByRole("button", { name: "移除连接 停用旧连接壳" });

    // 1) 点开二次确认弹窗，校验说明文案并测试取消恢复焦点
    await user.click(removeShellBtn);
    const dialog = await screen.findByRole("dialog", { name: "移除连接「停用旧连接壳」？" });
    expect(within(dialog).getByText(/已保存凭据/)).toBeVisible();
    expect(within(dialog).getByText(/不会影响历史作品与已生成素材/)).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(removeBodies).toHaveLength(0);
    expect(document.activeElement).toBe(removeShellBtn);

    // 2) 再次点击确认移除空停用连接壳 -> 调用新接口、刷新列表与目录，剩余主力连接完好
    await user.click(removeShellBtn);
    const confirmDialog = await screen.findByRole("dialog", { name: "移除连接「停用旧连接壳」？" });
    await user.click(within(confirmDialog).getByRole("button", { name: "确认移除连接" }));

    await waitFor(() => expect(removeBodies).toHaveLength(1));
    expect(removeBodies[0]).toMatchObject({
      commandId: expect.any(String),
      expectedRevision: 3,
      connectionId: "conn-retired-shell",
    });
    await waitFor(() => expect(screen.queryByText("停用旧连接壳")).toBeNull());
    expect(screen.getByRole("group", { name: "主力文本连接" })).toBeVisible();
    expect(onCatalogRefresh).toHaveBeenCalledTimes(1);

    // 3) 从「编辑连接」弹窗内触发「移除此连接」移除最后一个连接 -> 切到空态引导
    await user.click(screen.getByRole("button", { name: "编辑连接" }));
    const editDialog = await screen.findByRole("dialog", { name: "连接配置" });
    await user.click(within(editDialog).getByRole("button", { name: "移除此连接" }));
    const confirmLast = await screen.findByRole("dialog", { name: "移除连接「主力文本连接」？" });
    await user.click(within(confirmLast).getByRole("button", { name: "确认移除连接" }));

    await waitFor(() => expect(removeBodies).toHaveLength(2));
    expect(removeBodies[1]).toMatchObject({
      expectedRevision: 4,
      connectionId: "conn-active",
    });
    expect(await screen.findByText("添加你的第一个模型连接")).toBeVisible();
  });

  it("移除连接遇到网络异常结果未知时保留原 commandId 供幂等重试，STALE_REVISION 时自动重读最新配置", async () => {
    let revision = 1;
    let connections: ProviderConnection[] = [
      makeConn({ id: "conn-retry", name: "重试测试连接", enabled: false, models: [] }),
    ];
    let attempt = 0;
    const removeBodies: RemoveProviderConnection[] = [];
    const onCatalogRefresh = vi.fn(async () => {});

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/settings/model-connections")) {
        return new Response(JSON.stringify({ revision, connections, modelStatuses: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "POST" && url.endsWith("/settings/model-connections/remove")) {
        attempt += 1;
        const body = JSON.parse(String(init?.body)) as RemoveProviderConnection;
        removeBodies.push(body);
        if (attempt === 1) throw new TypeError("network failed");
        connections = [];
        revision += 1;
        return new Response(JSON.stringify({ revision, replayed: false }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }));

    const user = userEvent.setup();
    render(<ModelConnectionsPanel onCatalogRefresh={onCatalogRefresh} />);
    await screen.findByText("重试测试连接");
    await user.click(screen.getByRole("button", { name: "移除连接 重试测试连接" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "确认移除连接" }));

    const retryBtn = await screen.findByRole("button", { name: "重试移除" });
    expect(removeBodies).toHaveLength(1);
    await user.click(retryBtn);

    await waitFor(() => expect(removeBodies).toHaveLength(2));
    expect(removeBodies[1]!.commandId).toBe(removeBodies[0]!.commandId);
    expect(removeBodies[1]!.expectedRevision).toBe(removeBodies[0]!.expectedRevision);
    expect(await screen.findByText("添加你的第一个模型连接")).toBeVisible();
  });
});
