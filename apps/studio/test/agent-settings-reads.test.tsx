import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyAuthenticationLoss } from "../src/client/auth-api.js";
import {
  coalesceSettingsRead,
  getSettingsResourceGeneration,
  hasFreeServiceSecret,
  hasProviderConnectionSecret,
  invalidateAllSettingsReads,
  invalidateSettingsPrefix,
  invalidateSettingsResources,
  isSettingsReadTokenCurrent,
  prefetchSettingsForPage,
  startTrackedSettingsRead,
  syncSettingsReadScope,
  withSettingsReadOptions,
} from "../src/client/agent/settings-reads.js";
import {
  configureSettingsModuleLoadersForTest,
  getLoadedFrameSettings,
  getLoadedWorkLibrary,
  loadFrameSettings,
  loadTeamSettings,
  loadWorkLibrary,
  preloadFrameSettings,
  resetSettingsModuleLoadersForTest,
} from "../src/client/agent/settings-loader.js";

afterEach(() => {
  invalidateAllSettingsReads();
  resetSettingsModuleLoadersForTest();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("S1 settings-reads：在途去重、并行交接、权限边界、密钥禁止缓存与失效隔离", () => {
  it("同会话、同权限、同资源、同代次的并发 GET 合并为 1 次底层请求，失败后不缓存失败 Promise", async () => {
    syncSettingsReadScope({ sessionKey: "admin-1", permissionKey: "admin" });
    let calls = 0;
    let resolveFirst!: (value: { revision: number }) => void;
    const loader = () => {
      calls += 1;
      return new Promise<{ revision: number }>(resolve => {
        resolveFirst = resolve;
      });
    };

    const p1 = coalesceSettingsRead("model-connections", loader);
    const p2 = coalesceSettingsRead("model-connections", loader);
    const p3 = coalesceSettingsRead("model-connections", loader);
    expect(calls).toBe(1);
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);

    resolveFirst({ revision: 7 });
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([{ revision: 7 }, { revision: 7 }, { revision: 7 }]);

    // 失败后立即清槽，下一次请求真实重试
    let failCalls = 0;
    await expect(
      coalesceSettingsRead("skills", async () => {
        failCalls += 1;
        throw new Error("503");
      }),
    ).rejects.toThrow("503");
    await expect(
      coalesceSettingsRead("skills", async () => {
        failCalls += 1;
        return { packages: [], skills: [] };
      }),
    ).resolves.toEqual({ packages: [], skills: [] });
    expect(failCalls).toBe(2);
  });

  it("确认导航预读（handoff）在模块抵达后一次性交接消费，且绝不持久化或缓存密钥", async () => {
    syncSettingsReadScope({ sessionKey: "admin-1", permissionKey: "admin" });
    let calls = 0;
    const publicPayload = {
      revision: 2,
      connections: [{ id: "c1", apiKey: null, credentialConfigured: true }],
      modelStatuses: [],
    };
    const read = () => coalesceSettingsRead(
      "model-connections",
      async () => { calls += 1; return publicPayload; },
      { containsSecret: hasProviderConnectionSecret },
    );

    // 确认导航时并行预读先完成
    await withSettingsReadOptions({ handoff: true }, read);
    expect(calls).toBe(1);
    // 面板挂载后消费一次性交接值，不发二次 GET
    const consumed = await read();
    expect(consumed).toEqual(publicPayload);
    expect(calls).toBe(1);
    // 交接槽已消费清空，后续独立读取按新请求发出
    await read();
    expect(calls).toBe(2);

    // 绝不写入 localStorage / sessionStorage
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    // 若响应含任何非空 apiKey，拒绝进入交接槽
    let secretCalls = 0;
    const readWithSecret = () => coalesceSettingsRead(
      "model-connections",
      async () => {
        secretCalls += 1;
        return { revision: 3, connections: [{ id: "c1", apiKey: "sk-live-secret", credentialConfigured: true }], modelStatuses: [] };
      },
      { containsSecret: hasProviderConnectionSecret },
    );
    await withSettingsReadOptions({ handoff: true }, readWithSecret);
    await readWithSecret();
    expect(secretCalls).toBe(2);

    expect(hasFreeServiceSecret({ serviceId: "pexels", apiKey: "px-secret" })).toBe(true);
    expect(hasFreeServiceSecret({ services: [{ serviceId: "pexels", credentialConfigured: true }] })).toBe(false);
  });

  it("保存、删除、换账号、登出/401、权限变化立即使旧代次与交接值失效，防止跨用户复用与旧响应覆盖", async () => {
    syncSettingsReadScope({ sessionKey: "admin-a", permissionKey: "admin" });
    let calls = 0;
    let resolveSlow!: (value: { revision: number }) => void;

    const tracked = startTrackedSettingsRead("model-connections", () =>
      coalesceSettingsRead("model-connections", () => {
        calls += 1;
        return new Promise<{ revision: number }>(resolve => { resolveSlow = resolve; });
      }),
    );
    expect(isSettingsReadTokenCurrent("model-connections", tracked.token)).toBe(true);

    // 模拟保存触发失效：旧代次立即作废，新读取不复用旧在途 Promise
    invalidateSettingsResources("model-connections");
    expect(isSettingsReadTokenCurrent("model-connections", tracked.token)).toBe(false);
    const fresh = await coalesceSettingsRead("model-connections", async () => {
      calls += 1;
      return { revision: 2 };
    });
    expect(fresh).toEqual({ revision: 2 });
    expect(calls).toBe(2);

    // 迟到的旧响应返回时，调用方通过令牌可准确识别过期
    resolveSlow({ revision: 1 });
    await tracked.promise;
    expect(isSettingsReadTokenCurrent("model-connections", tracked.token)).toBe(false);

    // 确认导航预读生成交接值后，换账号立即失效，User B 绝不复用 User A 数据
    let ownerCalls = 0;
    await withSettingsReadOptions({ handoff: true }, () =>
      coalesceSettingsRead("profile", async () => {
        ownerCalls += 1;
        return { displayName: "用户 A" };
      }),
    );
    const tokenA = getSettingsResourceGeneration("profile");
    syncSettingsReadScope({ sessionKey: "user-b", permissionKey: "admin" });
    expect(isSettingsReadTokenCurrent("profile", tokenA)).toBe(false);
    const profileB = await coalesceSettingsRead("profile", async () => {
      ownerCalls += 1;
      return { displayName: "用户 B" };
    });
    expect(profileB).toEqual({ displayName: "用户 B" });
    expect(ownerCalls).toBe(2);

    // 权限降级（admin → creator）立即失效
    const tokenAdmin = getSettingsResourceGeneration("services-directory");
    syncSettingsReadScope({ sessionKey: "user-b", permissionKey: "creator" });
    expect(isSettingsReadTokenCurrent("services-directory", tokenAdmin)).toBe(false);

    // 401 鉴权失效（登出/吊销）自动清空交接槽与代次
    let authCalls = 0;
    await withSettingsReadOptions({ handoff: true }, () =>
      coalesceSettingsRead("storage", async () => {
        authCalls += 1;
        return { finalBytes: 100 };
      }),
    );
    notifyAuthenticationLoss("/api/agent/v1/bootstrap", 401);
    await coalesceSettingsRead("storage", async () => {
      authCalls += 1;
      return { finalBytes: 0 };
    });
    expect(authCalls).toBe(2);

    // 前缀失效覆盖 budget:*
    const budgetToken = getSettingsResourceGeneration("budget:conv-1");
    invalidateSettingsPrefix("budget:");
    expect(isSettingsReadTokenCurrent("budget:conv-1", budgetToken)).toBe(false);
  });

  it("prefetchSettingsForPage 严格遵守实际权限：创作者与未认证绝不预取管理或受限资源", async () => {
    const api = {
      readProviderConnections: vi.fn(async () => ({})),
      readFreeServiceSettingsDirectory: vi.fn(async () => ({})),
      readSkillPackages: vi.fn(async () => ({})),
      readUserProfile: vi.fn(async () => ({})),
      storageUsage: vi.fn(async () => ({})),
      studioAccounts: vi.fn(async () => ({})),
      budgetPolicies: vi.fn(async () => ({})),
      listLibraryVideos: vi.fn(async () => ({})),
    };

    for (const page of ["models", "services", "skills", "team"] as const) {
      prefetchSettingsForPage(page, { canManage: false, authenticated: true }, api);
    }
    expect(api.readProviderConnections).not.toHaveBeenCalled();
    expect(api.readFreeServiceSettingsDirectory).not.toHaveBeenCalled();
    expect(api.readSkillPackages).not.toHaveBeenCalled();
    expect(api.studioAccounts).not.toHaveBeenCalled();
    expect(api.budgetPolicies).not.toHaveBeenCalled();

    // 未认证时所有页面均不预取（即便误传 canManage: true 也必须拦截）
    prefetchSettingsForPage("profile", { canManage: false, authenticated: false }, api);
    prefetchSettingsForPage("library", { canManage: false, authenticated: false }, api);
    for (const page of ["models", "services", "skills", "team"] as const) {
      prefetchSettingsForPage(page, { canManage: true, authenticated: false }, api);
    }
    expect(api.readUserProfile).not.toHaveBeenCalled();
    expect(api.storageUsage).not.toHaveBeenCalled();
    expect(api.listLibraryVideos).not.toHaveBeenCalled();
    expect(api.readProviderConnections).not.toHaveBeenCalled();
    expect(api.readFreeServiceSettingsDirectory).not.toHaveBeenCalled();
    expect(api.readSkillPackages).not.toHaveBeenCalled();
    expect(api.studioAccounts).not.toHaveBeenCalled();
    expect(api.budgetPolicies).not.toHaveBeenCalled();

    // permissionKey 从 null 切到已确认角色时，立即清空预引导期间的在途与交接槽
    syncSettingsReadScope({ sessionKey: "u-1", permissionKey: null });
    let pendingCalls = 0;
    await withSettingsReadOptions({ handoff: true }, () =>
      coalesceSettingsRead("profile", async () => { pendingCalls += 1; return { displayName: "预引导旧值" }; }),
    );
    const pendingToken = getSettingsResourceGeneration("profile");
    syncSettingsReadScope({ sessionKey: "u-1", permissionKey: "creator" });
    expect(isSettingsReadTokenCurrent("profile", pendingToken)).toBe(false);
    await expect(
      coalesceSettingsRead("profile", async () => { pendingCalls += 1; return { displayName: "已确认新值" }; }),
    ).resolves.toEqual({ displayName: "已确认新值" });
    expect(pendingCalls).toBe(2);

    // 已认证创作者仅预取允许的 profile/library
    prefetchSettingsForPage("profile", { canManage: false, authenticated: true }, api);
    prefetchSettingsForPage("library", { canManage: false, authenticated: true }, api);
    expect(api.readUserProfile).toHaveBeenCalledTimes(1);
    expect(api.storageUsage).toHaveBeenCalledTimes(1);
    expect(api.listLibraryVideos).toHaveBeenCalledTimes(1);

    // 管理员确认导航后可并行预取管理页
    prefetchSettingsForPage("models", { canManage: true, authenticated: true }, api);
    expect(api.readProviderConnections).toHaveBeenCalledTimes(1);
  });
});

describe("S1 settings-loader：共享在途模块 Promise、失败清槽重试恢复与 WorkLibrary 拆包契约", () => {
  it("并发预热与加载共用同一 Promise；失败后清槽，重试能真正重新拉取模块", async () => {
    let attempts = 0;
    let resolveSecond!: (value: { FrameSettings: never }) => void;
    const fakeComponent = (() => null) as unknown as never;

    configureSettingsModuleLoadersForTest({
      frameSettings: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("chunk failed"));
        return new Promise(resolve => { resolveSecond = resolve; });
      },
    });

    // 首次失败：静默预热吞掉未处理异常并清槽
    preloadFrameSettings();
    await Promise.resolve();
    await Promise.resolve();
    expect(attempts).toBe(1);
    expect(getLoadedFrameSettings()).toBeNull();

    // 第二次并发加载共用同一个 Promise
    const a = loadFrameSettings();
    const b = loadFrameSettings();
    expect(a).toBe(b);
    expect(attempts).toBe(2);

    resolveSecond({ FrameSettings: fakeComponent });
    await expect(a).resolves.toBe(fakeComponent);
    expect(getLoadedFrameSettings()).toBe(fakeComponent);
  });

  it("WorkLibrary 与 TeamSettings 失败后同样清除失败 Promise，重试可恢复", async () => {
    let libAttempts = 0;
    let teamAttempts = 0;
    const fakeLib = { WorkLibrary: () => null, LibraryPickerDialog: () => null } as unknown as never;
    const fakeTeam = (() => null) as unknown as never;

    configureSettingsModuleLoadersForTest({
      workLibrary: async () => {
        libAttempts += 1;
        if (libAttempts === 1) throw new Error("library chunk failed");
        return fakeLib;
      },
      teamSettings: async () => {
        teamAttempts += 1;
        if (teamAttempts === 1) throw new Error("team chunk failed");
        return { TeamSettings: fakeTeam };
      },
    });

    await expect(loadWorkLibrary()).rejects.toThrow("library chunk failed");
    expect(getLoadedWorkLibrary()).toBeNull();
    await expect(loadWorkLibrary()).resolves.toBe(fakeLib);
    expect(libAttempts).toBe(2);

    await expect(loadTeamSettings()).rejects.toThrow("team chunk failed");
    await expect(loadTeamSettings()).resolves.toBe(fakeTeam);
    expect(teamAttempts).toBe(2);
  });

  it("拆包静态契约：FrameSettings.tsx 不再静态导入 WorkLibrary 或 TeamSettings", () => {
    const source = readFileSync(path.resolve(process.cwd(), "src/client/agent/FrameSettings.tsx"), "utf8");
    expect(source).not.toMatch(/import\s+\{[^}]*WorkLibrary[^}]*\}\s+from\s+["']\.\/WorkLibrary/);
    expect(source).not.toMatch(/import\s+\{[^}]*TeamSettings[^}]*\}\s+from\s+["']\.\/TeamSettings/);
  });
});
