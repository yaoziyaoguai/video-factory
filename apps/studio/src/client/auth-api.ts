import type { Bootstrap } from "../shared/agent/generated/contracts.js";

const AUTHENTICATION_LOST_EVENT = "video-factory:authentication-lost";
const INITIAL_BOOTSTRAP_TTL_MS = 5_000;

export type StudioAuthSession =
  | { enabled: false; authenticated: true; bootstrap?: Bootstrap }
  | { enabled: true; authenticated: false }
  | { enabled: true; authenticated: true; username: string; ownerId: string; bootstrap?: Bootstrap };

// 冷启动单 RTT 交接槽：authSession 附带的 bootstrap 仅在短窗口内消费一次，登出或鉴权失效立即作废。
let initialBootstrap: { bootstrap: Bootstrap; expiresAt: number } | null = null;
// 在途会话检查去重：防止 StrictMode 双挂载或并发调用发出两条 /api/auth/session 并在首屏触发 ERR_ABORTED。
let pendingSessionRead: Promise<StudioAuthSession> | null = null;
// 认证代际：登录切换或重新认证后递增，拦截旧会话在途请求的晚到 401，避免踢出新会话。
let authGeneration = 0;

export function getAuthGeneration(): number {
  return authGeneration;
}

export function advanceAuthGeneration(): number {
  authGeneration += 1;
  return authGeneration;
}

export function takeInitialBootstrap(): Bootstrap | null {
  const entry = initialBootstrap;
  initialBootstrap = null;
  if (!entry || performance.now() > entry.expiresAt) return null;
  return entry.bootstrap;
}

export function clearInitialBootstrap(): void {
  initialBootstrap = null;
  pendingSessionRead = null;
}

export function subscribeToAuthenticationLoss(listener: () => void): () => void {
  globalThis.addEventListener?.(AUTHENTICATION_LOST_EVENT, listener);
  return () => globalThis.removeEventListener?.(AUTHENTICATION_LOST_EVENT, listener);
}
export function notifyAuthenticationLoss(url: string, status: number, requestGeneration?: number): void {
  if (status !== 401 || url === "/api/auth/login" || url === "/api/auth/logout") return;
  if (requestGeneration !== undefined && requestGeneration !== authGeneration) return;
  clearInitialBootstrap();
  globalThis.dispatchEvent?.(new Event(AUTHENTICATION_LOST_EVENT));
}
export class AuthRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
async function authRequest<T>(url: string, body?: object): Promise<T> {
  const requestGeneration = getAuthGeneration();
  const response = await fetch(url, { method: body ? "POST" : "GET", ...(body ? {
    headers: { "content-type": "application/json", "x-video-factory-request": "studio" }, body: JSON.stringify(body),
  } : {}) });
  notifyAuthenticationLoss(url, response.status, requestGeneration);
  const text = await response.text();
  if (!response.ok) {
    const type = response.headers.get("content-type")?.split(";", 1)[0];
    const message = type === "application/json" && text ? JSON.parse(text).error : type === "text/plain" ? text.trim() : undefined;
    throw new AuthRequestError(response.status, typeof message === "string" && message ? message : `登录服务返回 ${response.status}，请稍后重试。`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}
export const authApi = {
  authSession: (): Promise<StudioAuthSession> => {
    if (pendingSessionRead) return pendingSessionRead;
    const request = authRequest<StudioAuthSession>("/api/auth/session")
      .then(session => {
        if (session.authenticated && session.bootstrap) {
          initialBootstrap = { bootstrap: session.bootstrap, expiresAt: performance.now() + INITIAL_BOOTSTRAP_TTL_MS };
        } else {
          initialBootstrap = null;
        }
        return session;
      })
      .finally(() => {
        if (pendingSessionRead === request) pendingSessionRead = null;
      });
    pendingSessionRead = request;
    return request;
  },
  login: async (username: string, password: string): Promise<StudioAuthSession> => {
    clearInitialBootstrap();
    const session = await authRequest<StudioAuthSession>("/api/auth/login", { username, password });
    if (session.authenticated) advanceAuthGeneration();
    return session;
  },
  logout: async (): Promise<void> => {
    clearInitialBootstrap();
    await authRequest<void>("/api/auth/logout", {});
  },
};
