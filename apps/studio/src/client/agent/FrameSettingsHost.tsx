import "./frame-settings-shell.css";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, LoaderCircle } from "lucide-react";
import type { BudgetSummary, SkillPackageMutation } from "../../shared/agent/generated/contracts.js";
import { agentApi, type Bootstrap, type Conversation } from "./api.js";
import { adminPage, framePageTitle, type FramePage } from "./frame-pages.js";
import type { LibraryPick } from "./workspace-state.js";
import {
  getLoadedFrameSettings,
  getLoadedWorkLibrary,
  loadFrameSettings,
  loadTeamSettings,
  loadWorkLibrary,
  type FrameSettingsComponent,
  type WorkLibraryModule,
} from "./settings-loader.js";
import {
  invalidateAllSettingsReads,
  prefetchSettingsForPage,
  syncSettingsReadScope,
} from "./settings-reads.js";

let nextHostToken = 0;
let activeHostToken = 0;

export interface FrameSettingsHostProps {
  page: FramePage;
  canManage: boolean;
  storageOwner?: string | undefined;
  bootstrap: Bootstrap | null;
  bootstrapError?: string | undefined;
  onBootstrapRetry?: (() => void) | undefined;
  conversations: Conversation[];
  onConversation: (id: string) => void;
  onPage: (page: FramePage) => void;
  onLogout?: (() => Promise<void>) | undefined;
  onCatalogRefresh: () => Promise<void>;
  onSkillMutationChange?: ((mutation: SkillPackageMutation | null) => void) | undefined;
  onStorageCleaned?: (() => void) | undefined;
  budget?: BudgetSummary | null;
  budgetIssue?: string;
  onBudgetRetry?: (() => void) | undefined;
  onLibraryBringIn?: ((picks: LibraryPick[]) => void) | undefined;
  libraryBringTarget?: "current" | "new" | undefined;
}

/**
 * S1 设置页即时外壳：
 * 1. 导航到任意非聊天页的首个提交即同步呈现标题、可聚焦的“返回对话”按钮与加载态，彻底消除 fallback={null} 空白帧；
 * 2. 拆开 FrameSettings 与 WorkLibrary 两个懒加载边界，避免进模型/服务/Skill/个人页拉取作品库与制作卡片代码；
 * 3. 模块加载失败时保留“返回对话”与“重试加载”，且底层已清掉失败 Promise，重试会真正重新导入；
 * 4. 仅在确认导航且权限核实后并行预读目标页面数据，并与组件挂载后的读取自动合并。
 */
export function FrameSettingsHost({
  page,
  canManage,
  storageOwner,
  bootstrap,
  bootstrapError = "",
  onBootstrapRetry,
  conversations,
  onConversation,
  onPage,
  onLogout,
  onCatalogRefresh,
  onSkillMutationChange,
  onStorageCleaned,
  budget = null,
  budgetIssue = "",
  onBudgetRetry,
  onLibraryBringIn,
  libraryBringTarget,
}: FrameSettingsHostProps) {
  const hostTokenRef = useRef(0);
  if (hostTokenRef.current === 0) {
    hostTokenRef.current = ++nextHostToken;
  }

  // 同步跟踪登录会话与权限角色，换账号或权限变化立即使所有旧在途与交接值失效。
  const permissionsReady = bootstrap !== null;
  const effectiveCanManage = permissionsReady && canManage;
  const sessionKey = bootstrap?.ownerId ?? storageOwner ?? null;
  const permissionKey = bootstrap === null ? null : (bootstrap.accountRole ?? "admin");
  syncSettingsReadScope({ sessionKey, permissionKey });

  useEffect(() => {
    const token = hostTokenRef.current;
    activeHostToken = token;
    return () => {
      if (activeHostToken === token) {
        invalidateAllSettingsReads();
      }
    };
  }, []);

  const [hasOpenedSettings, setHasOpenedSettings] = useState(() => page !== "chat" && page !== "library");
  const [hasOpenedLibrary, setHasOpenedLibrary] = useState(() => page === "library");
  const isLibrary = page === "library";
  const isSettingsPage = page !== "chat" && !isLibrary;
  const shouldKeepMounted = hasOpenedSettings || hasOpenedLibrary || page !== "chat";

  useEffect(() => {
    if (isSettingsPage) setHasOpenedSettings(true);
    else if (isLibrary) setHasOpenedLibrary(true);
  }, [isLibrary, isSettingsPage]);

  const [settingsComponent, setSettingsComponent] = useState<FrameSettingsComponent | null>(() => getLoadedFrameSettings());
  const [settingsError, setSettingsError] = useState<Error | null>(null);
  const [settingsAttempt, setSettingsAttempt] = useState(0);

  const [libraryModule, setLibraryModule] = useState<WorkLibraryModule | null>(() => getLoadedWorkLibrary());
  const [libraryError, setLibraryError] = useState<Error | null>(null);
  const [libraryAttempt, setLibraryAttempt] = useState(0);

  // 若先前模块加载失败，用户回到对话再次进入该页时自动清错重试。
  const prevPageRef = useRef<FramePage>(page);
  useEffect(() => {
    const previous = prevPageRef.current;
    prevPageRef.current = page;
    if (previous !== page && isSettingsPage && settingsError && !settingsComponent) {
      setSettingsError(null);
      setSettingsAttempt(count => count + 1);
    }
    if (previous !== page && isLibrary && libraryError && !libraryModule) {
      setLibraryError(null);
      setLibraryAttempt(count => count + 1);
    }
  }, [page, isSettingsPage, isLibrary, settingsError, settingsComponent, libraryError, libraryModule]);

  // 加载 FrameSettings 模块（仅在进入非作品库设置页后触发；失败时底层已清除缓存 Promise）。
  useEffect(() => {
    if (!isSettingsPage || settingsComponent || settingsError) return;
    let active = true;
    loadFrameSettings().then(
      resolved => {
        if (active) {
          setSettingsComponent(() => resolved);
          setSettingsError(null);
        }
      },
      error => {
        if (active) {
          setSettingsError(error instanceof Error ? error : new Error("无法加载设置页面模块。"));
        }
      },
    );
    return () => { active = false; };
  }, [isSettingsPage, settingsComponent, settingsError, settingsAttempt]);

  // 团队页按需预热 TeamSettings 子模块（不阻塞其他设置页，严格等待权限确认）。
  useEffect(() => {
    if (page === "team" && effectiveCanManage) {
      void loadTeamSettings().catch(() => undefined);
    }
  }, [page, effectiveCanManage]);

  // 加载 WorkLibrary 模块（仅在进入作品库页时触发，与 FrameSettings 解耦）。
  useEffect(() => {
    if (!isLibrary || libraryModule || libraryError) return;
    let active = true;
    loadWorkLibrary().then(
      resolved => {
        if (active) {
          setLibraryModule(resolved);
          setLibraryError(null);
        }
      },
      error => {
        if (active) {
          setLibraryError(error instanceof Error ? error : new Error("无法加载作品库模块。"));
        }
      },
    );
    return () => { active = false; };
  }, [isLibrary, libraryModule, libraryError, libraryAttempt]);

  // 仅当目标模块尚未就绪且 bootstrap 权限已核实后，并行发起首条设置 GET；
  // 模块一旦就绪，由目标面板直接接管读取（复用在途 Promise 或一次性交接值），避免重复请求。
  useEffect(() => {
    if (page === "chat" || !permissionsReady) return;
    if (adminPage(page) && !effectiveCanManage) return;
    const moduleReady = isLibrary ? Boolean(libraryModule) : Boolean(settingsComponent);
    if (moduleReady) return;
    prefetchSettingsForPage(page, { canManage: effectiveCanManage, authenticated: true }, agentApi);
  }, [page, permissionsReady, effectiveCanManage, isLibrary, libraryModule, settingsComponent]);

  if (!shouldKeepMounted) return null;

  const moduleError = isLibrary ? libraryError : isSettingsPage ? settingsError : null;
  const bootstrapFailure = !permissionsReady && bootstrapError ? bootstrapError : "";
  const hasError = Boolean(bootstrapFailure || moduleError);
  const errorMessage = bootstrapFailure || moduleError?.message || "请检查网络连接后重试。";
  const currentLoading = !hasError && (
    !permissionsReady
    || (isLibrary && !libraryModule)
    || (isSettingsPage && !settingsComponent)
  );

  const retryLoad = () => {
    if (!permissionsReady && bootstrapError && onBootstrapRetry) {
      onBootstrapRetry();
    }
    if (isLibrary && libraryError) {
      setLibraryError(null);
      setLibraryAttempt(count => count + 1);
    } else if (isSettingsPage && settingsError) {
      setSettingsError(null);
      setSettingsAttempt(count => count + 1);
    }
  };

  const LoadedSettings = settingsComponent;
  const LoadedWorkLibrary = libraryModule?.WorkLibrary ?? null;

  return (
    <section
      className="agent-settings-page"
      aria-label={framePageTitle[page]}
      hidden={page === "chat"}
      data-page={page}
    >
      <div className="agent-settings-content">
        <header className="agent-settings-heading">
          <h1>{framePageTitle[page]}</h1>
          <button type="button" className="agent-settings-back" onClick={() => onPage("chat")}>
            <ArrowLeft aria-hidden="true" />
            返回对话
          </button>
        </header>

        {currentLoading ? (
          <div className="agent-settings-shell-state" role="status" aria-live="polite" data-settings-loading="true">
            <LoaderCircle className="agent-settings-spinner" aria-hidden="true" />
            <span>正在加载{framePageTitle[page]}…</span>
          </div>
        ) : null}

        {hasError ? (
          <div className="agent-settings-shell-error" role="alert">
            <p>暂时无法加载{framePageTitle[page]}：{errorMessage}</p>
            <div className="agent-settings-shell-actions">
              <button type="button" className="agent-primary-button" onClick={retryLoad}>
                重试加载
              </button>
              <button type="button" className="agent-secondary-button" onClick={() => onPage("chat")}>
                回到原对话
              </button>
            </div>
          </div>
        ) : null}

        {permissionsReady && LoadedSettings && (hasOpenedSettings || isSettingsPage) ? (
          <div hidden={!isSettingsPage}>
            <LoadedSettings
              embedded
              canManage={effectiveCanManage}
              page={isSettingsPage ? page : "chat"}
              bootstrap={bootstrap}
              conversations={conversations}
              onConversation={onConversation}
              onPage={onPage}
              onLogout={onLogout}
              onCatalogRefresh={onCatalogRefresh}
              onSkillMutationChange={onSkillMutationChange}
              onStorageCleaned={onStorageCleaned}
              budget={budget}
              budgetIssue={budgetIssue}
              onBudgetRetry={onBudgetRetry}
              onLibraryBringIn={onLibraryBringIn}
              libraryBringTarget={libraryBringTarget}
            />
          </div>
        ) : null}

        {permissionsReady && LoadedWorkLibrary && isLibrary && onLibraryBringIn ? (
          <LoadedWorkLibrary
            onBringIn={onLibraryBringIn}
            bringTarget={libraryBringTarget ?? "new"}
          />
        ) : null}
      </div>
    </section>
  );
}
