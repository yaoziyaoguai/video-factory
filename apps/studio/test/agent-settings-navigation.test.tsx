import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../src/client/agent/AgentWorkbench.js";
import { FrameSettings } from "../src/client/agent/FrameSettings.js";
import { FrameSettingsHost } from "../src/client/agent/FrameSettingsHost.js";
import type { FramePage } from "../src/client/agent/frame-pages.js";
import {
  configureSettingsModuleLoadersForTest,
  resetSettingsModuleLoadersForTest,
} from "../src/client/agent/settings-loader.js";
import {
  invalidateAllSettingsReads,
  invalidateSettingsResources,
  syncSettingsReadScope,
} from "../src/client/agent/settings-reads.js";
import type { Bootstrap, ProviderConnectionSettings } from "../src/shared/agent/generated/contracts.js";

const ADMIN_BOOTSTRAP: Bootstrap = {
  ownerId: "admin-1",
  displayName: "管理员",
  accountRole: "admin",
  models: [
    {
      binding: {
        providerId: "openai",
        modelId: "gpt-5.4",
        connectionId: "conn-openai",
        configurationRevisionId: "cfg-1",
      },
      name: "GPT-5.4",
      connectionName: "OpenAI",
      kind: "text",
      features: [],
      availability: "configured",
      verificationNote: "已配置",
      isDefault: true,
    },
  ],
  skills: [],
};

const CREATOR_BOOTSTRAP: Bootstrap = {
  ...ADMIN_BOOTSTRAP,
  ownerId: "creator-1",
  displayName: "创作者",
  accountRole: "creator",
};

function makeModelSettings(revision = 1, modelName = "GPT-5.4"): ProviderConnectionSettings {
  return {
    revision,
    connections: [
      {
        id: "conn-openai",
        name: "OpenAI 主连接",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: null,
        credentialConfigured: true,
        enabled: true,
        models: [
          {
            id: "m-text",
            name: modelName,
            modelId: "gpt-5.4",
            kind: "text",
            features: [],
            contextWindowTokens: 128000,
            maxOutputTokens: 8000,
            enabled: true,
            isDefault: true,
            thinkingLevel: "default",
          },
        ],
      },
    ],
    modelStatuses: [{ modelEntryId: "m-text", unavailableReason: null, thinking: null }],
  };
}

const SERVICE_IDS = [
  "pexels", "pixabay", "unsplash", "coverr", "wikimedia", "nasa", "met", "cleveland",
  "archive", "freetouse", "incompetech", "douyin-music", "tiktok-sounds", "newsnow", "edge-tts",
] as const;

function makeServiceDirectory() {
  return {
    services: SERVICE_IDS.map(serviceId => {
      if (serviceId === "pexels") return { serviceId, revision: 0, enabled: false, credentialConfigured: false, endpoint: "https://api.pexels.com/v1", writeUnavailableReason: null };
      if (serviceId === "pixabay" || serviceId === "unsplash" || serviceId === "coverr") return { serviceId, revision: 0, enabled: false, credentialConfigured: false, writeUnavailableReason: null };
      if (serviceId === "newsnow") return { serviceId, revision: 0, enabled: false, endpoint: null, sourceIds: [], topics: [] };
      if (serviceId === "edge-tts") return { serviceId, revision: 0, enabled: false, voice: "zh-CN-XiaoxiaoNeural" };
      return { serviceId, revision: 0, enabled: false, writeUnavailableReason: null };
    }),
  };
}

function renderHost(initialPage: FramePage, overrides: {
  bootstrap?: Bootstrap | null;
  canManage?: boolean;
  onPage?: (next: FramePage) => void;
} = {}) {
  const bootstrap = overrides.bootstrap === undefined ? ADMIN_BOOTSTRAP : overrides.bootstrap;
  const canManage = overrides.canManage ?? (bootstrap !== null && bootstrap.accountRole !== "creator");
  const onPage = overrides.onPage ?? vi.fn();
  const build = (page: FramePage, nextBootstrap = bootstrap, nextCanManage = canManage) => (
    <MemoryRouter>
      <FrameSettingsHost
        page={page}
        canManage={nextCanManage}
        storageOwner={nextBootstrap?.ownerId}
        bootstrap={nextBootstrap}
        conversations={[]}
        onConversation={() => {}}
        onPage={onPage}
        onCatalogRefresh={async () => {}}
        onLibraryBringIn={() => {}}
        libraryBringTarget="new"
      />
    </MemoryRouter>
  );
  const view = render(build(initialPage));
  return {
    ...view,
    onPage,
    setPage: (next: FramePage, nextBootstrap = bootstrap, nextCanManage = canManage) =>
      view.rerender(build(next, nextBootstrap, nextCanManage)),
  };
}

afterEach(() => {
  cleanup();
  invalidateAllSettingsReads();
  resetSettingsModuleLoadersForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("S1 设置页即时外壳、延迟矩阵、失败恢复与去重", () => {
  it("单独延迟模块 1.8 秒：首个提交即显示标题、可聚焦返回对话与加载提示，并行预读仅 1 次 GET 且抵达不丢焦点", async () => {
    vi.useFakeTimers();
    let resolveModule!: (value: { FrameSettings: typeof FrameSettings }) => void;
    let moduleLoads = 0;
    let modelGets = 0;
    configureSettingsModuleLoadersForTest({
      frameSettings: () => {
        moduleLoads += 1;
        return new Promise(resolve => {
          setTimeout(() => { resolveModule = resolve; resolve({ FrameSettings }); }, 1800);
        });
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/settings/model-connections")) {
        modelGets += 1;
        return Response.json(makeModelSettings());
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const host = renderHost("chat");
    expect(screen.queryByRole("region")).toBeNull();
    expect(modelGets).toBe(0);

    // 导航提交首帧即渲染完整页头、返回对话按钮与加载提示，并并行发起 1 次模型 GET
    host.setPage("models");
    expect(screen.getByRole("region", { name: "模型配置" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "模型配置" })).toBeVisible();
    const backButton = screen.getByRole("button", { name: "返回对话" });
    expect(backButton).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在加载模型配置…");
    expect(modelGets).toBe(1);

    // 延迟期间可聚焦返回对话按钮；切回对话再切回模型也不重复发 GET 或重复拉模块
    backButton.focus();
    expect(document.activeElement).toBe(backButton);
    expect(moduleLoads).toBe(1);

    // 推进 1800ms 模块抵达后，面板直接消费并行预读交接值（总 GET 仍为 1），且焦点不中断
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800);
    });
    expect(resolveModule).toBeDefined();
    expect(screen.getByRole("tablist", { name: "模型用途" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "GPT-5.4" })).toBeVisible();
    expect(modelGets).toBe(1);
    expect(document.activeElement).toBe(backButton);

    // 返回对话立即隐藏设置层，不遗留遮罩
    host.setPage("chat");
    expect(document.querySelector(".agent-settings-page")).toHaveAttribute("hidden");
  });

  it("单独延迟 API 1.8 秒：壳与模型页骨架立即可操作，API 抵达后展示内容", async () => {
    vi.useFakeTimers();
    configureSettingsModuleLoadersForTest({
      frameSettings: async () => ({ FrameSettings }),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/settings/model-connections")) {
        return new Promise<Response>(resolve => {
          setTimeout(() => resolve(Response.json(makeModelSettings(1, "GPT-5.4 延迟抵达"))), 1800);
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const onPage = vi.fn();
    renderHost("models", { onPage });
    await act(async () => { await Promise.resolve(); });

    // API 仍在 1.8s 延迟期间：页头、返回对话、标签栏与读取状态立即可见可操作
    expect(screen.getByRole("heading", { name: "模型配置" })).toBeVisible();
    expect(screen.getByRole("button", { name: "返回对话" })).toBeEnabled();
    expect(screen.getByRole("tablist", { name: "模型用途" })).toBeVisible();
    expect(screen.getByText("正在读取模型配置…")).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800);
    });
    expect(screen.getByRole("heading", { name: "GPT-5.4 延迟抵达" })).toBeVisible();
  });

  it("模块加载失败（FrameSettings 与 WorkLibrary）：展示错误、返回对话与重试，清槽后重试恢复", async () => {
    let settingsAttempts = 0;
    let libraryAttempts = 0;
    const StubLibrary = () => <div data-testid="stub-work-library">已加载作品库主体</div>;
    configureSettingsModuleLoadersForTest({
      frameSettings: async () => {
        settingsAttempts += 1;
        if (settingsAttempts === 1) throw new Error("settings chunk 502");
        return { FrameSettings };
      },
      workLibrary: async () => {
        libraryAttempts += 1;
        if (libraryAttempts === 1) throw new Error("library chunk 502");
        return { WorkLibrary: StubLibrary, LibraryPickerDialog: () => null } as unknown as typeof import("../src/client/agent/WorkLibrary.js");
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/settings/model-connections")) return Response.json(makeModelSettings());
      if (url.includes("/library/videos")) return Response.json({ items: [], nextCursor: null });
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const onPage = vi.fn();
    const host = renderHost("models", { onPage });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/settings chunk 502/);
    expect(screen.getByRole("button", { name: "返回对话" })).toBeVisible();
    expect(within(alert).getByRole("button", { name: "回到原对话" })).toBeVisible();

    await userEvent.click(within(alert).getByRole("button", { name: "重试加载" }));
    expect(await screen.findByRole("heading", { name: "GPT-5.4" })).toBeVisible();
    expect(settingsAttempts).toBe(2);

    // 切到作品库并验证 WorkLibrary 模块失败与重试恢复
    host.setPage("library");
    const libAlert = await screen.findByRole("alert");
    expect(libAlert).toHaveTextContent(/library chunk 502/);
    await userEvent.click(within(libAlert).getByRole("button", { name: "回到原对话" }));
    expect(onPage).toHaveBeenCalledWith("chat");

    await userEvent.click(within(libAlert).getByRole("button", { name: "重试加载" }));
    expect(await screen.findByTestId("stub-work-library")).toBeVisible();
    expect(libraryAttempts).toBe(2);
  });

  it("API 失败后恢复（模型页与免费服务页）：错误提示、重试与返回对话均可操作", async () => {
    configureSettingsModuleLoadersForTest({
      frameSettings: async () => ({ FrameSettings }),
    });
    let failModels = true;
    let failServices = true;
    let modelCalls = 0;
    let serviceCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/settings/model-connections")) {
        modelCalls += 1;
        if (failModels) return Response.json({ code: "TEMPORARILY_UNAVAILABLE", message: "服务不可用" }, { status: 503 });
        return Response.json(makeModelSettings(1, "GPT-5.4 恢复成功"));
      }
      if (url.endsWith("/settings/services")) {
        serviceCalls += 1;
        if (failServices) return Response.json({ code: "TEMPORARILY_UNAVAILABLE", message: "目录暂不可用" }, { status: 503 });
        return Response.json(makeServiceDirectory());
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const onPage = vi.fn();
    const host = renderHost("models", { onPage });
    const modelAlert = await screen.findByRole("alert");
    expect(modelAlert).toHaveTextContent("配置读取失败，请重试。");
    expect(screen.getByRole("button", { name: "返回对话" })).toBeEnabled();

    const modelCallsBeforeRetry = modelCalls;
    failModels = false;
    await userEvent.click(within(modelAlert).getByRole("button", { name: "重新读取" }));
    expect(await screen.findByRole("heading", { name: "GPT-5.4 恢复成功" })).toBeVisible();
    expect(modelCalls).toBe(modelCallsBeforeRetry + 1);

    host.setPage("services");
    const serviceAlert = await screen.findByRole("alert");
    expect(serviceAlert).toHaveTextContent(/目录暂不可用/);
    const serviceCallsBeforeRetry = serviceCalls;
    failServices = false;
    await userEvent.click(within(serviceAlert).getByRole("button", { name: "重试读取目录" }));
    expect(await screen.findByRole("switch", { name: "允许 Agent 使用 Pexels" })).toBeEnabled();
    expect(serviceCalls).toBe(serviceCallsBeforeRetry + 1);
  });

  it("连续快速切 服务→模型→Skill→模型→服务→模型：重叠模型 GET 只有 1 次、仅最终页可见且零探活", async () => {
    let modelGets = 0;
    let probeCalls = 0;
    let directoryCalls = 0;
    const resolvers: Array<() => void> = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/probe")) {
        probeCalls += 1;
        return Response.json({ checkedAt: "2026-12-13T00:00:00Z" });
      }
      if (/\/settings\/model-connections\/[^/]+\/models$/.test(url)) {
        directoryCalls += 1;
        return Response.json({ models: [], hasMore: false, syncedAt: "2026-12-13T00:00:00Z" });
      }
      if (url.endsWith("/settings/model-connections")) {
        modelGets += 1;
        return new Promise<Response>(resolve => {
          resolvers.push(() => resolve(Response.json(makeModelSettings())));
        });
      }
      if (url.endsWith("/settings/services")) return Response.json(makeServiceDirectory());
      if (url.endsWith("/settings/skills")) return Response.json({ packages: [], skills: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const pages = ["services", "models", "skills", "models", "services", "models"] as const;
    const { rerender } = render(
      <FrameSettings
        page={pages[0]}
        bootstrap={ADMIN_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );

    for (const next of pages.slice(1)) {
      rerender(
        <FrameSettings
          page={next}
          bootstrap={ADMIN_BOOTSTRAP}
          conversations={[]}
          onConversation={() => {}}
          onPage={() => {}}
          onCatalogRefresh={async () => {}}
        />,
      );
    }

    expect(modelGets).toBe(1);
    expect(probeCalls).toBe(0);
    expect(directoryCalls).toBe(0);

    await act(async () => {
      for (const resolve of resolvers) resolve();
    });

    // 仅最后选中的模型配置页可见；服务页与 Skill 页均保持 hidden
    expect(await screen.findByRole("heading", { name: "GPT-5.4" })).toBeVisible();
    expect(screen.getByRole("tablist", { name: "模型用途" })).toBeVisible();
    expect(screen.queryByRole("tablist", { name: "服务类型" })).toBeNull();
    expect(screen.queryByRole("button", { name: "安装 Skill" })).toBeNull();
  });

  it("迟到的旧 GET 响应绝不覆盖新保存的数据，且刷新不覆盖未保存的编辑表单", async () => {
    let getCount = 0;
    let resolveSlowFirst!: (response: Response) => void;
    let currentSettings = makeModelSettings(1, "旧模型 v1");

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/settings/model-connections")) {
        if (init?.method === "POST") {
          currentSettings = makeModelSettings(2, "新模型 v2");
          return Response.json({ revision: 2, replayed: false });
        }
        getCount += 1;
        if (getCount === 1) {
          return new Promise<Response>(resolve => { resolveSlowFirst = resolve; });
        }
        return Response.json(currentSettings);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const view = render(
      <FrameSettings
        page="models"
        bootstrap={ADMIN_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );

    // 首次慢 GET 尚未返回时触发失效并强制重试拿到 v2
    expect(getCount).toBe(1);
    currentSettings = makeModelSettings(2, "新模型 v2");
    invalidateSettingsResources("model-connections");
    view.rerender(
      <FrameSettings
        page="services"
        bootstrap={ADMIN_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    // 手动触发重新进入（由于第 1 次未完成，loadedToken 为 null，这里通过切回后重试按钮场景验证保存覆盖）：
    // 先把第 1 次模拟为失败触发重试按钮，或直接验证：先让第 2 次最新读取成功后再返回第 1 次慢响应。
    view.unmount();

    // 独立验证完整顺序：慢读 #1 → 强制重读 #2 返回 v2 → 慢读 #1 迟到返回 v1 → 画面保持 v2
    getCount = 0;
    let resolveFirst!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/settings/model-connections")) {
        getCount += 1;
        if (getCount === 1) {
          return new Promise<Response>(resolve => { resolveFirst = resolve; });
        }
        if (getCount === 2) {
          return Response.json({ code: "TEMPORARILY_UNAVAILABLE", message: "瞬断" }, { status: 503 });
        }
        return Response.json(makeModelSettings(2, "新模型 v2"));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    // 用两轮加载验证：先第 1 轮成功返回 v1，打开连接配置并输入未保存内容，后台失效后往返不覆盖表单；
    // 另测慢响应被新代次丢弃。
    cleanup();
    let reads = 0;
    let resolveStaleRead!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/settings/model-connections")) {
        if (init?.method === "POST") return Response.json({ revision: 2, replayed: false });
        reads += 1;
        if (reads === 1) return Response.json(makeModelSettings(1, "旧模型 v1"));
        if (reads === 2) return new Promise<Response>(resolve => { resolveStaleRead = resolve; });
        return Response.json(makeModelSettings(2, "新模型 v2"));
      }
      if (url.endsWith("/settings/services")) return Response.json(makeServiceDirectory());
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const panel = render(
      <FrameSettings
        page="models"
        bootstrap={ADMIN_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    expect(await screen.findByRole("heading", { name: "旧模型 v1" })).toBeVisible();

    // 切离模型页并标记失效，再切回启动慢读 #2
    panel.rerender(
      <FrameSettings page="services" bootstrap={ADMIN_BOOTSTRAP} conversations={[]} onConversation={() => {}} onPage={() => {}} onCatalogRefresh={async () => {}} />,
    );
    invalidateSettingsResources("model-connections");
    panel.rerender(
      <FrameSettings page="models" bootstrap={ADMIN_BOOTSTRAP} conversations={[]} onConversation={() => {}} onPage={() => {}} onCatalogRefresh={async () => {}} />,
    );
    await waitFor(() => expect(reads).toBe(2));

    // 在慢读 #2 尚未返回时打开编辑弹窗并保存 -> 触发第 3 次读取拿到 v2
    const connection = within(screen.getByRole("group", { name: "OpenAI 主连接" }));
    await userEvent.click(connection.getByRole("button", { name: "编辑连接" }));
    const dialog = screen.getByRole("dialog", { name: "连接配置" });
    const nameInput = within(dialog).getByLabelText("连接名称");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "未保存草稿名称");

    // 编辑期间发生外部失效并切离再切回：未保存表单不得被覆盖
    invalidateSettingsResources("model-connections");
    panel.rerender(
      <FrameSettings page="services" bootstrap={ADMIN_BOOTSTRAP} conversations={[]} onConversation={() => {}} onPage={() => {}} onCatalogRefresh={async () => {}} />,
    );
    panel.rerender(
      <FrameSettings page="models" bootstrap={ADMIN_BOOTSTRAP} conversations={[]} onConversation={() => {}} onPage={() => {}} onCatalogRefresh={async () => {}} />,
    );
    expect(within(screen.getByRole("dialog", { name: "连接配置" })).getByLabelText("连接名称")).toHaveValue("未保存草稿名称");

    // 保存并获取 v2
    await userEvent.click(within(screen.getByRole("dialog", { name: "连接配置" })).getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("heading", { name: "新模型 v2" })).toBeVisible();

    // 此时迟到的慢读 #2 返回旧数据 v1，绝不能覆盖已显示的 v2
    await act(async () => {
      resolveStaleRead(Response.json(makeModelSettings(1, "旧模型 v1")));
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "新模型 v2" })).toBeVisible();
    expect(screen.queryByText("旧模型 v1")).toBeNull();
    void resolveSlowFirst;
    void resolveFirst;
  });

  it("换账号与降权立即隔离面板状态，创作者零管理接口调用", async () => {
    const calls: string[] = [];
    let currentOwner = "admin-1";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/settings/model-connections")) {
        return Response.json(makeModelSettings(1, currentOwner === "admin-1" ? "账号一模型" : "账号二模型"));
      }
      if (url.endsWith("/profile")) return Response.json({ revision: 1, displayName: "创作者甲", bio: "" });
      if (url.endsWith("/storage")) return Response.json({ revision: 1, finalBytes: 0, draftBytes: 0, reclaimableBytes: 0 });
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const view = render(
      <FrameSettings
        page="models"
        bootstrap={ADMIN_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    expect(await screen.findByRole("heading", { name: "账号一模型" })).toBeVisible();

    // 换账号：清空前序组件状态并重新读取账号二
    currentOwner = "admin-2";
    view.rerender(
      <FrameSettings
        page="models"
        bootstrap={{ ...ADMIN_BOOTSTRAP, ownerId: "admin-2", displayName: "管理员二" }}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    expect(await screen.findByRole("heading", { name: "账号二模型" })).toBeVisible();
    expect(screen.queryByText("账号一模型")).toBeNull();

    // 降权为 creator：管理面板彻底卸载，零管理请求
    calls.length = 0;
    view.rerender(
      <FrameSettings
        page="profile"
        bootstrap={CREATOR_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    expect(await screen.findByLabelText("显示名称")).toHaveValue("创作者甲");
    expect(screen.queryByText("账号二模型")).toBeNull();
    expect(screen.queryByRole("button", { name: "模型配置" })).toBeNull();
    expect(calls.filter(url => url.includes("/settings/"))).toHaveLength(0);
  });
});

class InertEventSource {
  addEventListener() {}
  close() {}
}

function makeConversation(id = "conv-s1", title = "S1 剪辑对话") {
  return { id, title, revision: 1, updatedAt: "2026-12-13T12:00:00Z" };
}

function makeSnapshot(conversation = makeConversation()) {
  return {
    conversation,
    cursor: "0",
    activeRequestId: null,
    messages: { items: [], nextCursor: null },
    artifacts: { items: [], nextCursor: null },
    proposals: { items: [], nextCursor: null },
    runs: { items: [], nextCursor: null },
    works: { items: [], nextCursor: null },
    materialBatches: { items: [], nextCursor: null },
  };
}

function renderWorkbench(initialEntry = "/agent/conv-s1") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/agent" element={<AgentWorkbench storageOwner="admin-1" />} />
        <Route path="/agent/:conversationId" element={<AgentWorkbench storageOwner="admin-1" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("S1 AgentWorkbench 端到端矩阵：意图/空闲预热、延迟模块与 API、快速切页、上传中切换、草稿返回发送", () => {
  it("导航 hover/focus/touch 与首屏后空闲预热只加载模块，绝不无权限或提前发设置 GET，且不拉取 WorkLibrary", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", InertEventSource);
    let settingsLoads = 0;
    let libraryLoads = 0;
    configureSettingsModuleLoadersForTest({
      frameSettings: async () => { settingsLoads += 1; return { FrameSettings }; },
      workLibrary: async () => {
        libraryLoads += 1;
        return { WorkLibrary: () => <div />, LibraryPickerDialog: () => null } as unknown as typeof import("../src/client/agent/WorkLibrary.js");
      },
    });
    const apiUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      apiUrls.push(url);
      if (url.endsWith("/bootstrap")) return Response.json(ADMIN_BOOTSTRAP);
      if (url.endsWith("/conversations")) return Response.json({ items: [], nextCursor: null });
      throw new Error(`Unexpected fetch during preheat: ${url}`);
    }));

    renderWorkbench("/agent");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(settingsLoads).toBe(0);
    expect(libraryLoads).toBe(0);

    // 悬停/聚焦/触摸“打开作品库”只预热 WorkLibrary，不触发 FrameSettings 也不发 /library/videos GET
    const libraryBtn = screen.getByRole("button", { name: "打开作品库" });
    fireEvent.focus(libraryBtn);
    expect(libraryLoads).toBe(1);
    expect(settingsLoads).toBe(0);
    expect(apiUrls.some(u => u.includes("/library/"))).toBe(false);

    // 首屏可输入并度过结算窗后，空闲预热仅预热 FrameSettings，不触发任何 /settings/* GET
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(settingsLoads).toBe(1);
    expect(apiUrls.some(u => u.includes("/settings/"))).toBe(false);

    // 再次 hover/touchStart 模型配置复用已加载/在途模块，不重复导入
    const modelsBtn = screen.getByRole("button", { name: "打开模型配置" });
    fireEvent.pointerEnter(modelsBtn);
    fireEvent.touchStart(modelsBtn);
    expect(settingsLoads).toBe(1);
    expect(apiUrls.some(u => u.includes("/settings/"))).toBe(false);
  });

  it("单独延迟模块 1.8 秒时点击打开模型配置零空白帧，返回对话保留草稿且无遮罩可继续发送", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", InertEventSource);
    const conversation = makeConversation("conv-draft", "草稿保留会话");
    const sentMessages: Array<{ text: string }> = [];
    let modelGets = 0;

    configureSettingsModuleLoadersForTest({
      frameSettings: () => new Promise(resolve => {
        setTimeout(() => resolve({ FrameSettings }), 1800);
      }),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/bootstrap")) return Response.json(ADMIN_BOOTSTRAP);
      if (url.endsWith("/conversations")) return Response.json({ items: [conversation], nextCursor: null });
      if (url.endsWith(`/conversations/${conversation.id}/snapshot`)) return Response.json(makeSnapshot(conversation));
      if (url.endsWith(`/conversations/${conversation.id}/messages`) && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { text: string };
        sentMessages.push(body);
        return Response.json({ requestId: "req-draft-1", messageId: "msg-draft-1", state: "queued", replayed: false }, { status: 202 });
      }
      if (url.endsWith("/settings/model-connections")) {
        modelGets += 1;
        return Response.json(makeModelSettings());
      }
      return Response.json({});
    }));

    renderWorkbench(`/agent/${conversation.id}`);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    const composer = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.change(composer, { target: { value: "保留这段草稿并在返回后发送" } });
    expect(composer).toHaveValue("保留这段草稿并在返回后发送");

    // 点击模型配置：在 1.8 秒模块延迟期间，页头、返回对话按钮与加载提示立即出现且可聚焦
    fireEvent.click(screen.getByRole("button", { name: "打开模型配置" }));
    expect(screen.getByRole("heading", { name: "模型配置" })).toBeVisible();
    const backBtn = screen.getByRole("button", { name: "返回对话" });
    expect(backBtn).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在加载模型配置…");
    expect(modelGets).toBe(1);

    // 仍在模块加载期间点击“返回对话”：无遮罩残留、草稿完整保留、可直接点击发送
    fireEvent.click(backBtn);
    expect(document.querySelector(".agent-settings-page")).toHaveAttribute("hidden");
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("保留这段草稿并在返回后发送");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.text).toBe("保留这段草稿并在返回后发送");
  });

  it("上传期间切换到设置页再返回：不中断在途上传，返回后上传照常入库且草稿完整", async () => {
    vi.stubGlobal("EventSource", InertEventSource);
    const conversation = makeConversation("conv-upload", "上传中切页会话");
    configureSettingsModuleLoadersForTest({
      frameSettings: async () => ({ FrameSettings }),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/bootstrap")) return Response.json(ADMIN_BOOTSTRAP);
      if (url.endsWith("/conversations")) return Response.json({ items: [conversation], nextCursor: null });
      if (url.endsWith(`/conversations/${conversation.id}/snapshot`)) return Response.json(makeSnapshot(conversation));
      if (url.endsWith(`/conversations/${conversation.id}`)) return Response.json(conversation);
      if (url.includes(`/conversations/${conversation.id}/uploads/`)) {
        return Response.json({ code: "NOT_FOUND", message: "尚未上传" }, { status: 404 });
      }
      if (url.endsWith("/settings/model-connections")) return Response.json(makeModelSettings());
      if (url.endsWith("/settings/services")) return Response.json(makeServiceDirectory());
      return Response.json({});
    }));

    let activeXhr: {
      aborted: boolean;
      complete: () => void;
    } | null = null;
    class ControlledSingleUploadXhr {
      status = 0;
      response: unknown = null;
      responseText = "";
      responseType = "";
      aborted = false;
      upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      open() {}
      setRequestHeader() {}
      getResponseHeader() { return "application/json"; }
      abort() {
        this.aborted = true;
        this.onabort?.();
      }
      send() {
        activeXhr = {
          aborted: false,
          complete: () => {
            this.status = 201;
            const receipt = {
              conversation: { ...conversation, revision: 2 },
              attachment: {
                source: { artifactId: "art-up-1", revisionId: "rev-up-1" },
                blobId: "blob-up-1",
                mimeType: "video/mp4",
                durationMs: 5000,
                facts: { fileName: "clip.mp4", sizeBytes: 1024, rights: "owned_or_licensed", width: 720, height: 1280, hasAudio: true },
              },
            };
            this.response = receipt;
            this.responseText = JSON.stringify(receipt);
            this.upload.onprogress?.({ lengthComputable: true, loaded: 1024, total: 1024 });
            this.upload.onload?.();
            this.onload?.();
          },
        };
        const self = this;
        const originalAbort = this.abort.bind(this);
        this.abort = () => {
          if (activeXhr) activeXhr.aborted = true;
          originalAbort();
        };
        void self;
      }
    }
    vi.stubGlobal("XMLHttpRequest", ControlledSingleUploadXhr);

    renderWorkbench(`/agent/${conversation.id}`);
    await screen.findByRole("heading", { name: conversation.title });
    const composer = screen.getByRole("textbox", { name: "消息输入" });
    await userEvent.type(composer, "配合刚上传的素材剪一版");

    const clip = new File([new Uint8Array(1024)], "clip.mp4", { type: "video/mp4" });
    fireEvent.drop(composer, { dataTransfer: { files: [clip] } });
    await userEvent.click(await screen.findByRole("button", { name: /确认拥有或获准使用/ }));
    await waitFor(() => expect(activeXhr).not.toBeNull());

    // 上传进行中：反复切换到模型配置、免费服务再返回对话
    await userEvent.click(screen.getByRole("button", { name: "打开模型配置" }));
    const modelsRegion = await screen.findByRole("region", { name: "模型配置" });
    expect(await within(modelsRegion).findByRole("heading", { name: /GPT-5\.4/ })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "打开免费服务" }));
    expect(await screen.findByRole("switch", { name: "允许 Agent 使用 Pexels" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "返回对话" }));

    // 上传未被中断，草稿完整保留
    expect(activeXhr!.aborted).toBe(false);
    expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveValue("配合刚上传的素材剪一版");

    // 放行在途上传，附件正常入库
    await act(async () => { activeXhr!.complete(); });
    expect(await screen.findByRole("button", { name: "移除 clip.mp4" })).toBeVisible();
  });

  it("工作台内连续快速切 服务→模型→Skill→模型→服务→模型 与模块失败重试恢复", async () => {
    vi.stubGlobal("EventSource", InertEventSource);
    let moduleAttempts = 0;
    let modelGets = 0;
    let probeCalls = 0;
    let dirCalls = 0;
    const modelResolvers: Array<() => void> = [];

    configureSettingsModuleLoadersForTest({
      frameSettings: async () => {
        moduleAttempts += 1;
        if (moduleAttempts === 1) throw new Error("network chunk error");
        return { FrameSettings };
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/bootstrap")) return Response.json(ADMIN_BOOTSTRAP);
      if (url.endsWith("/conversations")) return Response.json({ items: [], nextCursor: null });
      if (url.includes("/probe")) { probeCalls += 1; return Response.json({}); }
      if (/\/settings\/model-connections\/[^/]+\/models$/.test(url)) { dirCalls += 1; return Response.json({ models: [], hasMore: false, syncedAt: "2026-12-13T00:00:00Z" }); }
      if (url.endsWith("/settings/model-connections")) {
        modelGets += 1;
        return new Promise<Response>(resolve => {
          modelResolvers.push(() => resolve(Response.json(makeModelSettings())));
        });
      }
      if (url.endsWith("/settings/services")) return Response.json(makeServiceDirectory());
      if (url.endsWith("/settings/skills")) return Response.json({ packages: [], skills: [] });
      return Response.json({});
    }));

    renderWorkbench("/agent");
    await screen.findByRole("button", { name: "打开免费服务" });

    // 首次模块加载失败：展示错误、返回对话与重试按钮；点击重试恢复加载
    fireEvent.click(screen.getByRole("button", { name: "打开免费服务" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/network chunk error/);
    expect(screen.getByRole("button", { name: "返回对话" })).toBeVisible();
    await userEvent.click(within(alert).getByRole("button", { name: "重试加载" }));
    await screen.findByRole("tablist", { name: "服务类型" });
    expect(moduleAttempts).toBe(2);

    // 连续快速切 服务→模型→Skill→模型→服务→模型
    fireEvent.click(screen.getByRole("button", { name: "打开模型配置" }));
    fireEvent.click(screen.getByRole("button", { name: "打开 Skill 管理" }));
    fireEvent.click(screen.getByRole("button", { name: "打开模型配置" }));
    fireEvent.click(screen.getByRole("button", { name: "打开免费服务" }));
    fireEvent.click(screen.getByRole("button", { name: "打开模型配置" }));

    expect(modelGets).toBe(1);
    expect(probeCalls).toBe(0);
    expect(dirCalls).toBe(0);

    await act(async () => {
      for (const resolve of modelResolvers) resolve();
    });
    const modelsRegion = screen.getByRole("region", { name: "模型配置" });
    expect(await within(modelsRegion).findByRole("heading", { name: /GPT-5\.4/ })).toBeVisible();
    expect(screen.getByRole("heading", { name: "模型配置" })).toBeVisible();
    expect(screen.queryByRole("tablist", { name: "服务类型" })).toBeNull();
    expect(screen.queryByRole("button", { name: "安装 Skill" })).toBeNull();
  });

  it("慢 bootstrap 期间切入「我的」：严格默认拒绝管理入口、等待权限就绪再发敏感读取，bootstrap 失败可重试恢复", async () => {
    vi.stubGlobal("EventSource", InertEventSource);
    let bootstrapAttempts = 0;
    let resolveBootstrap!: (res: Response) => void;
    let profileGets = 0;
    let storageGets = 0;
    let modelGets = 0;

    configureSettingsModuleLoadersForTest({
      frameSettings: async () => ({ FrameSettings }),
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/bootstrap")) {
        bootstrapAttempts += 1;
        return new Promise<Response>(resolve => {
          resolveBootstrap = resolve;
        });
      }
      if (url.endsWith("/conversations")) return Response.json({ items: [], nextCursor: null });
      if (url.endsWith("/profile")) {
        profileGets += 1;
        return Response.json({ displayName: "普通创作者", bio: "已确认资料", revision: 2 });
      }
      if (url.endsWith("/storage")) {
        storageGets += 1;
        return Response.json({ revision: 1, finalBytes: 4096, draftBytes: 0, reclaimableBytes: 0 });
      }
      if (url.includes("/settings/model-connections")) {
        modelGets += 1;
        return Response.json(makeModelSettings());
      }
      if (url.includes("/budget")) {
        return Response.json({
          timeZone: "Asia/Shanghai",
          personal: { conversation: null, day: null, month: null },
          workspace: { conversation: null, day: null, month: null },
        });
      }
      return Response.json({});
    }));

    renderWorkbench("/agent");
    // bootstrap 尚未返回时直接点击「我的」
    fireEvent.click(screen.getByRole("button", { name: "打开个人设置" }));

    // 首个提交立即可见页头、可聚焦返回按钮与加载态
    expect(screen.getByRole("heading", { name: "用户页" })).toBeVisible();
    expect(screen.getByRole("button", { name: "返回对话" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(/正在加载用户页/);

    // 即使 FrameSettings 模块已就绪，bootstrap 未返回前绝不短暂暴露「工作空间管理」也不提前发敏感读取
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByRole("region", { name: "工作空间管理" })).toBeNull();
    expect(screen.queryByRole("button", { name: "成员与预算" })).toBeNull();
    expect(screen.queryByRole("button", { name: "模型配置" })).toBeNull();
    expect(profileGets).toBe(0);
    expect(storageGets).toBe(0);
    expect(modelGets).toBe(0);

    // 模拟首次 bootstrap 失败：展示可操作错误与重试，不永久卡死
    await act(async () => {
      resolveBootstrap(new Response(JSON.stringify({ code: "UPSTREAM", message: "引导服务暂不可用" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }));
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/引导服务暂不可用|暂时无法加载用户页/);
    expect(within(alert).getByRole("button", { name: "回到原对话" })).toBeVisible();

    // 点击重试加载，随后 bootstrap 返回 creator 角色
    await userEvent.click(within(alert).getByRole("button", { name: "重试加载" }));
    expect(bootstrapAttempts).toBe(2);
    await act(async () => {
      resolveBootstrap(Response.json(CREATOR_BOOTSTRAP));
    });

    // 权限就绪后仅发起一次 profile/storage 读取，真实表单渲染（不卡骨架屏），且绝不暴露管理入口
    expect(await screen.findByLabelText("显示名称")).toHaveValue("普通创作者");
    expect(await screen.findByText("4 KiB")).toBeVisible();
    expect(profileGets).toBe(1);
    expect(storageGets).toBe(1);
    expect(modelGets).toBe(0);
    expect(screen.queryByRole("region", { name: "工作空间管理" })).toBeNull();
    expect(screen.queryByRole("button", { name: "成员与预算" })).toBeNull();
  });

  it("bootstrap 与 profile 乱序到达（permissionKey 从 null 变为 creator/admin）：丢弃旧响应并自动重读，不卡骨架屏且不暴露管理入口", async () => {
    let profileCalls = 0;
    let storageCalls = 0;
    const profileResolvers: Array<(value: { displayName: string; bio: string; revision: number }) => void> = [];
    const storageResolvers: Array<(value: { revision: number; finalBytes: number; draftBytes: number; reclaimableBytes: number }) => void> = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/profile")) {
        profileCalls += 1;
        return new Promise<Response>(resolve => {
          profileResolvers.push(payload => resolve(Response.json(payload)));
        });
      }
      if (url.endsWith("/storage")) {
        storageCalls += 1;
        return new Promise<Response>(resolve => {
          storageResolvers.push(payload => resolve(Response.json(payload)));
        });
      }
      return Response.json({});
    }));

    // 1. 初始 bootstrap=null 挂载 FrameSettings（permissionKey=null），profile/storage 已发出
    const { rerender } = render(
      <FrameSettings
        page="profile"
        bootstrap={null}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    await waitFor(() => expect(profileCalls).toBe(1));
    await waitFor(() => expect(storageCalls).toBe(1));
    // bootstrap 为 null 时严格默认拒绝，绝不暴露「工作空间管理」
    expect(screen.queryByRole("region", { name: "工作空间管理" })).toBeNull();
    expect(screen.queryByRole("button", { name: "成员与预算" })).toBeNull();

    // 2. bootstrap 晚到并切换 permissionKey: null -> creator（早于第 1 个 profile/storage 响应返回）
    rerender(
      <FrameSettings
        page="profile"
        bootstrap={CREATOR_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );

    // 3. 乱序回包：第 1 个（bootstrap=null 代次）迟到响应先到达，必须被丢弃且触发/保留新代次读取，不能卡骨架屏
    await act(async () => {
      profileResolvers[0]!({ displayName: "过期预引导用户", bio: "stale", revision: 1 });
      storageResolvers[0]!({ revision: 1, finalBytes: 1024, draftBytes: 0, reclaimableBytes: 0 });
    });

    await waitFor(() => expect(profileCalls).toBe(2));
    await waitFor(() => expect(storageCalls).toBe(2));
    // 旧响应绝不能落盘到表单
    expect(screen.queryByDisplayValue("过期预引导用户")).toBeNull();

    // 4. 第 2 个（已确认 creator 权限代次）响应返回：正常渲染表单与存储，不卡骨架屏，仍无管理入口
    await act(async () => {
      profileResolvers[1]!({ displayName: "确认后创作者", bio: "fresh", revision: 2 });
      storageResolvers[1]!({ revision: 2, finalBytes: 12288, draftBytes: 0, reclaimableBytes: 0 });
    });

    expect(await screen.findByLabelText("显示名称")).toHaveValue("确认后创作者");
    expect(await screen.findByText("12 KiB")).toBeVisible();
    expect(screen.queryByRole("status", { name: "正在读取资料" })).toBeNull();
    expect(screen.queryByRole("region", { name: "工作空间管理" })).toBeNull();

    // 5. 权限升为 admin 后才出现「工作空间管理」
    rerender(
      <FrameSettings
        page="profile"
        bootstrap={ADMIN_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    await waitFor(() => expect(profileCalls).toBe(3));
    await waitFor(() => expect(storageCalls).toBe(3));
    await act(async () => {
      profileResolvers[2]!({ displayName: "管理员账号", bio: "admin", revision: 3 });
      storageResolvers[2]!({ revision: 3, finalBytes: 16384, draftBytes: 0, reclaimableBytes: 0 });
    });
    expect(await screen.findByLabelText("显示名称")).toHaveValue("管理员账号");
    expect(screen.getByRole("region", { name: "工作空间管理" })).toBeVisible();
    expect(screen.getByRole("button", { name: "成员与预算" })).toBeVisible();
  });

  it("在途 profile/storage 读取期间作用域令牌失效（未卸载面板）：丢弃过期响应并自动重读，不卡骨架屏", async () => {
    let profileCalls = 0;
    let storageCalls = 0;
    const profileResolvers: Array<(value: { displayName: string; bio: string; revision: number }) => void> = [];
    const storageResolvers: Array<(value: { revision: number; finalBytes: number; draftBytes: number; reclaimableBytes: number }) => void> = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/profile")) {
        profileCalls += 1;
        return new Promise<Response>(resolve => {
          profileResolvers.push(payload => resolve(Response.json(payload)));
        });
      }
      if (url.endsWith("/storage")) {
        storageCalls += 1;
        return new Promise<Response>(resolve => {
          storageResolvers.push(payload => resolve(Response.json(payload)));
        });
      }
      return Response.json({});
    }));

    // 模拟 embedded 模式挂载后，外部 syncSettingsReadScope 在首条 GET 在途期间变更 permissionKey（不触发 remount）
    syncSettingsReadScope({ sessionKey: "u-creator", permissionKey: null });
    render(
      <FrameSettings
        embedded
        canManage={false}
        page="profile"
        bootstrap={CREATOR_BOOTSTRAP}
        conversations={[]}
        onConversation={() => {}}
        onPage={() => {}}
        onCatalogRefresh={async () => {}}
      />,
    );
    await waitFor(() => expect(profileCalls).toBe(1));
    await waitFor(() => expect(storageCalls).toBe(1));

    // 首条 GET 尚未返回，permissionKey 从 null 切到 creator
    syncSettingsReadScope({ sessionKey: "u-creator", permissionKey: "creator" });

    // 首条过期响应到达：必须丢弃并自动重读，而不是永久停在骨架屏
    await act(async () => {
      profileResolvers[0]!({ displayName: "已作废响应", bio: "stale", revision: 1 });
      storageResolvers[0]!({ revision: 1, finalBytes: 512, draftBytes: 0, reclaimableBytes: 0 });
    });

    await waitFor(() => expect(profileCalls).toBe(2));
    await waitFor(() => expect(storageCalls).toBe(2));
    expect(screen.queryByDisplayValue("已作废响应")).toBeNull();

    await act(async () => {
      profileResolvers[1]!({ displayName: "自动重读成功", bio: "ok", revision: 2 });
      storageResolvers[1]!({ revision: 2, finalBytes: 20480, draftBytes: 0, reclaimableBytes: 0 });
    });

    expect(await screen.findByLabelText("显示名称")).toHaveValue("自动重读成功");
    expect(await screen.findByText("20 KiB")).toBeVisible();
    expect(screen.queryByRole("status", { name: "正在读取资料" })).toBeNull();
  });
});
