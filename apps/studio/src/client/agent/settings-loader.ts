// S1 设置与作品库懒加载协调器：复用在途动态导入 Promise，失败立即清槽确保重试真正重新拉取。
// WorkLibrary 与 TeamSettings 拆出 FrameSettings 主包，避免打开模型/服务/Skill 时拉取作品库与制作卡片代码。

export type FrameSettingsComponent = typeof import("./FrameSettings.js").FrameSettings;
export type WorkLibraryModule = typeof import("./WorkLibrary.js");
export type TeamSettingsComponent = typeof import("./TeamSettings.js").TeamSettings;

interface ModuleImporters {
  frameSettings: () => Promise<{ FrameSettings: FrameSettingsComponent }>;
  workLibrary: () => Promise<WorkLibraryModule>;
  teamSettings: () => Promise<{ TeamSettings: TeamSettingsComponent }>;
}

const DEFAULT_IMPORTERS: ModuleImporters = {
  frameSettings: () => import("./FrameSettings.js"),
  workLibrary: () => import("./WorkLibrary.js"),
  teamSettings: () => import("./TeamSettings.js"),
};

let importers: ModuleImporters = { ...DEFAULT_IMPORTERS };

let loadedFrameSettings: FrameSettingsComponent | null = null;
let pendingFrameSettings: Promise<FrameSettingsComponent> | null = null;

let loadedWorkLibrary: WorkLibraryModule | null = null;
let pendingWorkLibrary: Promise<WorkLibraryModule> | null = null;

let loadedTeamSettings: TeamSettingsComponent | null = null;
let pendingTeamSettings: Promise<TeamSettingsComponent> | null = null;

export function getLoadedFrameSettings(): FrameSettingsComponent | null {
  return loadedFrameSettings;
}

export function loadFrameSettings(): Promise<FrameSettingsComponent> {
  if (loadedFrameSettings) return Promise.resolve(loadedFrameSettings);
  if (!pendingFrameSettings) {
    const request = importers.frameSettings().then(
      module => {
        loadedFrameSettings = module.FrameSettings;
        if (pendingFrameSettings === request) pendingFrameSettings = null;
        return module.FrameSettings;
      },
      error => {
        if (pendingFrameSettings === request) pendingFrameSettings = null;
        throw error;
      },
    );
    pendingFrameSettings = request;
  }
  return pendingFrameSettings;
}

export function preloadFrameSettings(): void {
  void loadFrameSettings().catch(() => undefined);
}

export function getLoadedWorkLibrary(): WorkLibraryModule | null {
  return loadedWorkLibrary;
}

export function loadWorkLibrary(): Promise<WorkLibraryModule> {
  if (loadedWorkLibrary) return Promise.resolve(loadedWorkLibrary);
  if (!pendingWorkLibrary) {
    const request = importers.workLibrary().then(
      module => {
        loadedWorkLibrary = module;
        if (pendingWorkLibrary === request) pendingWorkLibrary = null;
        return module;
      },
      error => {
        if (pendingWorkLibrary === request) pendingWorkLibrary = null;
        throw error;
      },
    );
    pendingWorkLibrary = request;
  }
  return pendingWorkLibrary;
}

export function preloadWorkLibrary(): void {
  void loadWorkLibrary().catch(() => undefined);
}

export function getLoadedTeamSettings(): TeamSettingsComponent | null {
  return loadedTeamSettings;
}

export function loadTeamSettings(): Promise<TeamSettingsComponent> {
  if (loadedTeamSettings) return Promise.resolve(loadedTeamSettings);
  if (!pendingTeamSettings) {
    const request = importers.teamSettings().then(
      module => {
        loadedTeamSettings = module.TeamSettings;
        if (pendingTeamSettings === request) pendingTeamSettings = null;
        return module.TeamSettings;
      },
      error => {
        if (pendingTeamSettings === request) pendingTeamSettings = null;
        throw error;
      },
    );
    pendingTeamSettings = request;
  }
  return pendingTeamSettings;
}

export function preloadTeamSettings(): void {
  void loadTeamSettings().catch(() => undefined);
}

/** 仅用于自动化测试注入延迟/失败的动态导入桩，不改变生产加载路径。 */
export function configureSettingsModuleLoadersForTest(overrides: Partial<ModuleImporters>): void {
  importers = { ...DEFAULT_IMPORTERS, ...overrides };
  loadedFrameSettings = null;
  pendingFrameSettings = null;
  loadedWorkLibrary = null;
  pendingWorkLibrary = null;
  loadedTeamSettings = null;
  pendingTeamSettings = null;
}

export function resetSettingsModuleLoadersForTest(): void {
  importers = { ...DEFAULT_IMPORTERS };
  loadedFrameSettings = null;
  pendingFrameSettings = null;
  loadedWorkLibrary = null;
  pendingWorkLibrary = null;
  loadedTeamSettings = null;
  pendingTeamSettings = null;
}
