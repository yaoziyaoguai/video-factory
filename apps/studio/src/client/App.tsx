import { useEffect, useState, type ComponentProps } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { LoaderCircle } from "lucide-react";
import { MotionConfig } from "motion/react";
import { AuthGate } from "./components/AuthGate.js";
import "./theme.js";

type AgentWorkbenchComponent = typeof import("./agent/AgentWorkbench.js").AgentWorkbench;

let loadedWorkbench: AgentWorkbenchComponent | null = null;
let pendingWorkbench: Promise<AgentWorkbenchComponent> | null = null;

function loadAgentWorkbench(): Promise<AgentWorkbenchComponent> {
  if (loadedWorkbench) return Promise.resolve(loadedWorkbench);
  if (!pendingWorkbench) {
    pendingWorkbench = import("./agent/AgentWorkbench.js").then(
      module => {
        loadedWorkbench = module.AgentWorkbench;
        return module.AgentWorkbench;
      },
      error => {
        pendingWorkbench = null;
        throw error;
      },
    );
  }
  return pendingWorkbench;
}

// 首屏进入 /agent 时与 GET /api/auth/session 并行拉取工作台主包和样式，消除鉴权后的串行等待。
if (typeof window !== "undefined" && window.location.pathname.startsWith("/agent")) {
  // 预取失败时 loader 内已重置 pendingWorkbench 以便后续重试，此处避免未挂载前的孤立 rejection。
  void loadAgentWorkbench().catch(() => undefined);
}

// 绕开 React.lazy + Suspense：React 19 在 fallback 提交后会施加 300ms reveal 节流，
// 当 AuthGate 先于工作台主包返回时会白白延迟渲染 ~220ms。改用状态承接动态导入，主包一到即渲染。
function AgentWorkbenchSlot(props: ComponentProps<AgentWorkbenchComponent>) {
  const [Component, setComponent] = useState<AgentWorkbenchComponent | null>(() => loadedWorkbench);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Component) return;
    let active = true;
    loadAgentWorkbench().then(
      resolved => {
        if (active) setComponent(() => resolved);
      },
      error => {
        if (active) setLoadError(error instanceof Error ? error : new Error("无法加载工作台。"));
      },
    );
    return () => { active = false; };
  }, [Component, attempt]);

  if (loadError) {
    return (
      <main className="auth-stage">
        <section className="auth-panel auth-error-panel">
          <span className="auth-mark" aria-hidden="true">F</span>
          <h1>暂时无法加载工作台</h1>
          <p>{loadError.message}</p>
          <button
            className="button button-primary"
            type="button"
            onClick={() => { setLoadError(null); setAttempt(count => count + 1); }}
          >
            重新加载
          </button>
        </section>
      </main>
    );
  }
  if (!Component) {
    return <main className="auth-stage"><span role="status" aria-label="正在加载工作台"><LoaderCircle className="auth-spinner" aria-hidden="true" /></span></main>;
  }
  return <Component {...props} />;
}

// Frame 是新的产品入口；MotionConfig 全局服从系统 prefers-reduced-motion 偏好。
export function App() {
  return <MotionConfig reducedMotion="user"><AuthGate>{({ logout, ownerId }) => <Routes key={ownerId}>
    <Route path="/agent" element={<AgentWorkbenchSlot onLogout={logout} storageOwner={ownerId} />} />
    <Route path="/agent/:conversationId" element={<AgentWorkbenchSlot onLogout={logout} storageOwner={ownerId} />} />
    <Route path="*" element={<Navigate to="/agent" replace />} />
  </Routes>}</AuthGate></MotionConfig>;
}
