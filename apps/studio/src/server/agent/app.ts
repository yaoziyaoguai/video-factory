import type { Writable } from "node:stream";
import Fastify, {
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import { StudioAuthenticator, type StudioAuthOptions } from "../auth.js";
import { agentRoutes, mutationOriginError, type AgentPluginOptions } from "./routes.js";

const SOCIAL_PUBLISH_TICKET_URL_RE = /(\/api\/agent\/v1\/social-publish\/tickets\/)[^/?#\s'"]+/g;
const PODCAST_FEED_TOKEN_URL_RE = /(\/api\/agent\/v1\/podcasts\/feeds\/)[^/?#\s'"]+/g;

/** 脱敏日志中的短效分发能力票据与自托管播客 RSS feedToken 路径段，防止能力 URL 泄漏进生产日志。 */
export function redactSocialPublishTicketUrl(value: string): string {
  return value
    .replace(SOCIAL_PUBLISH_TICKET_URL_RE, "$1[REDACTED]")
    .replace(PODCAST_FEED_TOKEN_URL_RE, "$1[REDACTED]");
}

function isLoopback(ip: string | undefined): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

export function buildFrameApp(options: {
  agent: AgentPluginOptions;
  auth?: StudioAuthOptions;
  logger?: boolean | { stream?: Writable; level?: string };
}) {
  // 反代场景只信任显式配置的代理追加的 X-Forwarded-For，使 request.ip 是真实客户端地址，
  // 避免外部扫描者用伪造头把管理员锁出登录限流。默认按裸机/systemd 直反代取环回；
  // Docker Compose 发布端口时容器内对端是网桥网关，需经 STUDIO_TRUST_PROXY 显式放行对应网段。
  const trustProxy = process.env.STUDIO_TRUST_PROXY?.trim() || "127.0.0.1";
  const loggerConfig: NonNullable<FastifyServerOptions["logger"]> = options.logger
    ? {
        ...(typeof options.logger === "object" && options.logger.stream ? { stream: options.logger.stream } : {}),
        ...(typeof options.logger === "object" && options.logger.level ? { level: options.logger.level } : {}),
        serializers: {
          req(request: FastifyRequest) {
            const pathname = request.url.split("?", 1)[0] ?? request.url;
            return {
              method: request.method,
              url: redactSocialPublishTicketUrl(pathname),
              hostname: request.hostname,
              remoteAddress: request.ip,
              remotePort: request.socket?.remotePort ?? 0,
            };
          },
          err(error: Error) {
            return {
              type: error.name,
              message: redactSocialPublishTicketUrl(error.message),
              stack: typeof error.stack === "string" ? redactSocialPublishTicketUrl(error.stack) : "",
            };
          },
        },
      }
    : false;
  const app = Fastify({ logger: loggerConfig, trustProxy });
  const accounts=options.agent.service.accounts;
  if(options.auth) accounts.bootstrap(options.auth.username,options.auth.passwordHash);
  const auth=options.auth ? new StudioAuthenticator({...options.auth,findAccount:name=>accounts.find(name)}) : undefined;
  const readBootstrap = (ownerId: string) => {
    const info = options.agent.service.bootstrap(ownerId);
    const admin = !auth || options.agent.service.accounts.isAdmin(ownerId);
    return {
      ...info,
      accountRole: admin ? ("admin" as const) : ("creator" as const),
      models: admin ? info.models : info.models.filter(model => model.availability === "configured"),
    };
  };
  app.get("/api/auth/session", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!auth) {
      // 本地单用户模式仅向环回请求附带 bootstrap，避免把本地配置暴露到非环回来源。
      const ownerId = isLoopback(request.ip) ? options.agent.resolveOwner(request) : undefined;
      return ownerId
        ? { enabled: false, authenticated: true, bootstrap: readBootstrap(ownerId) }
        : { enabled: false, authenticated: true };
    }
    const account = auth.authenticatedAccount(request.headers.cookie);
    if (account) {
      const refreshed = auth.maybeRefreshSessionCookie(request.headers.cookie);
      if (refreshed) reply.header("set-cookie", refreshed);
    }
    return account
      ? { enabled: true, authenticated: true, username: account.username, ownerId: account.id, bootstrap: readBootstrap(account.id) }
      : { enabled: true, authenticated: false };
  });
  const publicUrl = new URL(options.agent.uiOrigin);
  const publicHosts = new Set([publicUrl.host]);
  if (!publicUrl.port) publicHosts.add(publicUrl.hostname + (publicUrl.protocol === "https:" ? ":443" : ":80"));
  const checkOrigin = async (request: FastifyRequest, reply: FastifyReply) => {
    const rejection = mutationOriginError(request, options.agent.uiOrigin);
    if (rejection) return reply.code(rejection.statusCode).send({ code: rejection.code, error: rejection.message });
    const host = request.headers.host;
    if (!host || !publicHosts.has(host.toLowerCase())) return reply.code(403).send({ code: "FORBIDDEN", error: "请从已配置的工作台地址登录或退出。" });
  };
  app.post("/api/auth/login", { onRequest: checkOrigin }, async (request, reply) => {
    if (!auth) return { enabled: false, authenticated: true };
    const input = request.body as { username?: unknown; password?: unknown } | null;
    if (!input || typeof input.username !== "string" || typeof input.password !== "string" || !input.username.trim() || !input.password || input.username.length > 128 || input.password.length > 512) {
      return reply.code(400).send({ error: "请输入有效的用户名和密码。" });
    }
    const result = await auth.authenticate(input.username.trim(), input.password, request.ip);
    if (result === "limited") return reply.code(429).send({ error: "登录尝试过多，请稍后再试。" });
    if (result === "rejected") return reply.code(401).send({ error: "用户名或密码不正确。" });
    reply.header("set-cookie", auth.createSessionCookie(result));
    return { enabled: true, authenticated: true, username: result.username, ownerId: result.id };
  });
  app.post("/api/auth/logout", { onRequest: checkOrigin }, async (request, reply) => {
    if (auth && !auth.authenticatedAccount(request.headers.cookie)) return reply.code(401).send({ error: "请先登录。" });
    if (auth) {
      auth.revokeSession(request.headers.cookie);
      reply.header("set-cookie", auth.clearSessionCookie());
    }
    return reply.code(204).send();
  });
  if (auth) {
    // 活跃普通 API 请求在会话剩余有效期 <=50% 时自动滑动续签 Cookie，避免长时段创作中途突然 401；
    // 跳过 SSE 长连接（/events）、公开可缓存播客 RSS/媒体路由及免 Cookie 分发票据路由，杜绝公开响应附带 Set-Cookie。
    app.addHook("onRequest", async (request, reply) => {
      const rawPath = request.url.split("?", 1)[0] ?? request.url;
      if (
        !rawPath.startsWith("/api/agent/v1/")
        || rawPath.includes("/events")
        || rawPath.startsWith("/api/agent/v1/podcasts/feeds/")
        || rawPath.startsWith("/api/agent/v1/social-publish/tickets/")
      ) {
        return;
      }
      const refreshed = auth.maybeRefreshSessionCookie(request.headers.cookie);
      if (refreshed) reply.header("set-cookie", refreshed);
    });
  }
  app.register(agentRoutes, { prefix: "/api/agent/v1", ...options.agent,
    resolveOwner: request => {
      if(!auth) return options.agent.resolveOwner(request);
      return auth.authenticatedAccount(request.headers.cookie)?.id;
    },isAdmin:ownerId=>!auth || options.agent.service.accounts.isAdmin(ownerId), localOwnerOnly: !auth,
    sessionAuthorization: auth ? { expiresAtMs: request => auth.sessionExpiryMs(request.headers.cookie), nowMs: () => auth.nowMs() } : undefined,
  });
  app.get("/api/health", { logLevel: "silent" }, async (_request, reply) => {
    const health = await options.agent.service.health();
    return reply.code(health.status === "ok" ? 200 : 503).send(health);
  });
  return app;
}
