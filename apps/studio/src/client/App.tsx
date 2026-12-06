import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { LoaderCircle } from "lucide-react";
import { AuthGate } from "./components/AuthGate.js";

const loadAgentWorkbench = () => import("./agent/AgentWorkbench.js").then(module => ({ default: module.AgentWorkbench }));

// 首屏进入 /agent 时与 GET /api/auth/session 并行拉取工作台主包和样式，消除鉴权后的串行等待。
let initialWorkbenchPromise: ReturnType<typeof loadAgentWorkbench> | null =
  typeof window !== "undefined" && window.location.pathname.startsWith("/agent")
    ? loadAgentWorkbench()
    : null;

if (initialWorkbenchPromise) {
  // 预取在真正挂载工作台前失败时清掉缓存以便后续重试，并避免未消费的预取产生孤立 rejection。
  void initialWorkbenchPromise.catch(() => {
    initialWorkbenchPromise = null;
  });
}

const AgentWorkbench = lazy(() => {
  const preloaded = initialWorkbenchPromise;
  initialWorkbenchPromise = null;
  return preloaded ?? loadAgentWorkbench();
});

// Frame 是新的产品入口；旧页面不再决定导航、对话或制作过程。
export function App() {
  return <AuthGate>{({ logout, ownerId }) => <Suspense fallback={<main className="auth-stage"><span role="status" aria-label="正在加载工作台"><LoaderCircle className="auth-spinner" aria-hidden="true" /></span></main>}><Routes key={ownerId}>
    <Route path="/agent" element={<AgentWorkbench onLogout={logout} storageOwner={ownerId} />} />
    <Route path="/agent/:conversationId" element={<AgentWorkbench onLogout={logout} storageOwner={ownerId} />} />
    <Route path="*" element={<Navigate to="/agent" replace />} />
  </Routes></Suspense>}</AuthGate>;
}
