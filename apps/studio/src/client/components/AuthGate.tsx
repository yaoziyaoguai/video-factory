import { LoaderCircle } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { authApi, AuthRequestError, clearInitialBootstrap, subscribeToAuthenticationLoss, type StudioAuthSession } from "../auth-api.js";

const LoginScreen = lazy(() => import("./LoginScreen.js"));

interface AuthenticatedStudio {
  username?: string;
  ownerId?: string;
  logout?(): Promise<void>;
}

const LAST_AUTH_OWNER = "vf:last-auth-user";

function clearStudioLocalCache() {
  const storage = window.localStorage;
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index);
    if (key?.startsWith("vf:agent-") || key?.startsWith("vf:agent:")) storage.removeItem(key);
  }
  storage.removeItem(LAST_AUTH_OWNER);
}

export function AuthGate({ children }: { children: (studio: AuthenticatedStudio) => ReactNode }) {
  const [session, setSession] = useState<StudioAuthSession>();
  const [loadError, setLoadError] = useState("");
  const [logoutNotice, setLogoutNotice] = useState("");

  const acceptSession = (next: StudioAuthSession) => {
    if (!next.authenticated) {
      clearInitialBootstrap();
    }
    if (next.enabled) {
      if (!next.authenticated) clearStudioLocalCache();
      else if (window.localStorage.getItem(LAST_AUTH_OWNER) !== next.ownerId) {
        clearStudioLocalCache();
        window.localStorage.setItem(LAST_AUTH_OWNER, next.ownerId);
      }
    }
    setSession(next);
  };
  const load = async (isActive?: () => boolean) => {
    setLoadError("");
    try {
      const next = await authApi.authSession();
      if (!isActive || isActive()) acceptSession(next);
    } catch (error) {
      clearInitialBootstrap();
      if (!isActive || isActive()) setLoadError(error instanceof Error ? error.message : "无法检查登录状态。");
    }
  };
  useEffect(() => {
    let active = true;
    void load(() => active);
    return () => { active = false; };
  }, []);
  useEffect(() => subscribeToAuthenticationLoss(() => {
    setLoadError("");
    acceptSession({ enabled: true, authenticated: false });
  }), []);
  // 子工作台卸载完成后再兜底清理一次本地草稿缓存，防止防抖草稿定时器在卸载阶段回写。
  useEffect(() => {
    if (session?.enabled && !session.authenticated) clearStudioLocalCache();
  }, [session]);

  if (loadError) {
    return (
      <main className="auth-stage">
        <section className="auth-panel auth-error-panel">
          <span className="auth-mark">F</span>
          <h1>暂时无法进入创作台</h1>
          <p>{loadError}</p>
          <button className="button button-primary" type="button" onClick={() => void load()}>重新连接</button>
        </section>
      </main>
    );
  }
  if (!session) {
    return <main className="auth-stage"><span role="status" aria-label="正在检查登录状态"><LoaderCircle className="auth-spinner" aria-hidden="true" /></span></main>;
  }
  if (session.enabled && !session.authenticated) {
    return (
      <Suspense fallback={<main className="auth-stage"><span role="status" aria-label="正在检查登录状态"><LoaderCircle className="auth-spinner" aria-hidden="true" /></span></main>}>
        <LoginScreen notice={logoutNotice} onAuthenticated={authenticated => { if (!authenticated.authenticated || !authenticated.bootstrap) clearInitialBootstrap(); setLogoutNotice(""); acceptSession(authenticated); }} />
      </Suspense>
    );
  }
  if (!session.enabled) return children({});
  return children({
    username: session.username,
    ownerId: session.ownerId,
    logout: async () => {
      clearInitialBootstrap();
      try {
        await authApi.logout();
      } catch (error) {
        if (!(error instanceof AuthRequestError || error instanceof TypeError)) throw error;
        if (!(error instanceof AuthRequestError && error.status === 401)) setLogoutNotice("此设备的草稿已清除。服务器未确认退出。恢复连接后，请刷新页面核对登录状态。");
      } finally {
        acceptSession({ enabled: true, authenticated: false });
      }
    },
  });
}
