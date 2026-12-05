import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { LoaderCircle } from "lucide-react";
import { AuthGate } from "./components/AuthGate.js";

const AgentWorkbench = lazy(() => import("./agent/AgentWorkbench.js").then(module => ({ default: module.AgentWorkbench })));

// Frame 是新的产品入口；旧页面不再决定导航、对话或制作过程。
export function App() {
  return <AuthGate>{({ logout, ownerId }) => <Suspense fallback={<main className="auth-stage"><span role="status" aria-label="正在加载工作台"><LoaderCircle className="auth-spinner" aria-hidden="true" /></span></main>}><Routes key={ownerId}>
    <Route path="/agent" element={<AgentWorkbench onLogout={logout} storageOwner={ownerId} />} />
    <Route path="/agent/:conversationId" element={<AgentWorkbench onLogout={logout} storageOwner={ownerId} />} />
    <Route path="*" element={<Navigate to="/agent" replace />} />
  </Routes></Suspense>}</AuthGate>;
}
