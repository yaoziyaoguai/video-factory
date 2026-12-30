import multipart from "@fastify/multipart";
import { uploadLimits } from "./conversation-uploads.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AgentService } from "./agent-service.js";
import { AgentError } from "./errors.js";
import { decodeEventCursor } from "./paging.js";
import { maxEventSeq, minEventSeq, type TransientDraft, type TransientContextStatus } from "./event-log.js";
import { activeRequestId, requireConversation } from "./conversation-store.js";
import { newAgentId } from "./util.js";
import { createReadStream, statSync } from "node:fs";
import type { Readable } from "node:stream";
import { extractVideoFrames, InvalidVideoFile } from "./media-probe.js";
import { resolveOwnerBlobDownloadDisposition } from "./library-assets.js";
import {
  isAllowedSocialPublishTicketMutationOrigin,
  isAllowedSocialPublishTicketOrigin,
  resolveVideoDurationMs,
} from "./social-publish.js";
import type { SocialPublishModality } from "../../shared/agent/generated/contracts.js";
import { DRAFT_SEND_HEADER, DRAFT_SEND_VERSION } from "../../shared/agent/draft-send-protocol.js";

// /api/agent/v1 的路由与传输层：自鉴权（不依赖旧 app.ts 的 {error} 钩子）、
// 契约 Error 形状、Origin/安全头校验、SSE 事件流。所有策略都在 AgentService。

export interface AgentPluginOptions {
  service: AgentService;
  /** 认证入口：返回 ownerId；null/undefined 表示未认证。 */
  resolveOwner: (request: FastifyRequest) => string | null | undefined;
  /** 允许发起变更的 UI 来源（Origin 精确匹配）。 */
  uiOrigin: string;
  /** 显式本地单用户模式：仅允许环回地址访问。 */
  localOwnerOnly?: boolean;
  isAdmin?: (ownerId:string)=>boolean;
  /** 切换后，旧版页面在消息入口仅可重放已受理的原命令。 */
  requireDraftSendVersion?: () => boolean;
  /**
   * 已验签会话的过期信息。SSE 握手由 requireOwner 全量验签后，逐帧只做过期时间戳
   * 比对（时钟与会话判定共用），吊销仍由周期性全量复核收敛。本地模式无会话则缺省。
   */
  sessionAuthorization?: {
    expiresAtMs: (request: FastifyRequest) => number | null;
    nowMs: () => number;
  } | undefined;
}

const HEARTBEAT_MS = 15_000;
const POLL_MS = 5_000;
const AUTH_RECHECK_MS = 5_000;
const REPLAY_STALL_MS = 15_000;
const REPLAY_WRITE_BYTES = 4_096;
// SSE 握手期间只保留有限个草稿身份的最新状态，避免重放缓冲无界增长。
const MAX_REPLAY_DRAFTS = 32;
// 仅精确放行已声明的短效能力票据端点，避免未来在 /tickets/ 下新增路由意外绕过会话鉴权。
const SOCIAL_PUBLISH_TICKET_ROUTE_RE =
  /^\/api\/agent\/v1\/social-publish\/tickets\/[^/]+\/(?:video|poster|asset|dispatch|receipts)$/;
const SOCIAL_PUBLISH_TICKET_ROUTE_URLS = new Set([
  "/api/agent/v1/social-publish/tickets/:ticket/video",
  "/api/agent/v1/social-publish/tickets/:ticket/poster",
  "/api/agent/v1/social-publish/tickets/:ticket/asset",
  "/api/agent/v1/social-publish/tickets/:ticket/dispatch",
  "/api/agent/v1/social-publish/tickets/:ticket/receipts",
]);
// 仅精确放行自托管播客公开 RSS XML 与 enclosure 音频/封面路由（由高熵 feedToken SHA-256 恒定时间鉴权，供外部播客平台抓取）。
const PODCAST_PUBLIC_FEED_ROUTE_RE =
  /^\/api\/agent\/v1\/podcasts\/feeds\/[^/]+\/(?:rss\.xml|cover|episodes\/[^/]+\/(?:audio|cover))$/;
const PODCAST_PUBLIC_FEED_ROUTE_URLS = new Set([
  "/api/agent/v1/podcasts/feeds/:feedToken/rss.xml",
  "/api/agent/v1/podcasts/feeds/:feedToken/cover",
  "/api/agent/v1/podcasts/feeds/:feedToken/episodes/:episodeId/audio",
  "/api/agent/v1/podcasts/feeds/:feedToken/episodes/:episodeId/cover",
]);
const ALLOWED_SOCIAL_MODALITIES = new Set<SocialPublishModality>([
  "video",
  "image_set",
  "article",
  "podcast_episode",
  "music_release",
]);
const inlineMedia = new Map([
  ["video/mp4", "mp4"], ["video/webm", "webm"], ["video/quicktime", "mov"],
  ["audio/mpeg", "mp3"], ["audio/wav", "wav"], ["audio/mp4", "m4a"],
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"],
]);

declare module "fastify" {
  interface FastifyContextConfig {
    frameUpload?: boolean;
    frameUploadChunk?: boolean;
    frameUploadDelete?: boolean;
  }
  interface FastifyRequest {
    agentOwnerId?: string;
  }
}

export function mutationOriginError(request: FastifyRequest, uiOrigin: string): AgentError | undefined {
  if (request.headers.origin !== uiOrigin) return new AgentError("FORBIDDEN", "请求来源不受信任，请从工作台页面操作。");
  if (request.headers["x-video-factory-request"] !== "studio") return new AgentError("FORBIDDEN", "请求缺少安全校验，请刷新页面后重试。");
}

export async function agentRoutes(app: FastifyInstance, options: AgentPluginOptions): Promise<void> {
  await app.register(multipart, { limits: uploadLimits });
  // 分片二进制直通流式写盘，不经内存整包缓冲；仅 frameUploadChunk 路由在 onRequest 放行该 MIME。
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
  const streams = new Set<() => void>();
  const posters = new Map<string, Buffer>();
  const pendingPosters = new Map<string, Promise<Buffer>>();
  // 同一个不可变媒体只抽一次，小图逐个生成以给实际渲染留出 CPU。
  let posterQueue = Promise.resolve();
  app.addHook("preClose", async () => { for (const close of [...streams]) close(); });
  const resolveFreshOwner = (request: FastifyRequest): string => {
    const ownerId = options.resolveOwner(request);
    if (!ownerId) throw new AgentError("UNAUTHENTICATED", "请先完成认证再使用工作台。");
    if (options.localOwnerOnly && !isLoopback(request.ip)) {
      throw new AgentError("FORBIDDEN", "本地单用户模式只允许本机访问。");
    }
    return ownerId;
  };
  const requireOwner = (request: FastifyRequest): string => {
    if (request.agentOwnerId !== undefined) return request.agentOwnerId;
    const ownerId = resolveFreshOwner(request);
    request.agentOwnerId = ownerId;
    return ownerId;
  };

  const guardMutation = (request: FastifyRequest): void => {
    if (!request.routeOptions.config.frameUploadDelete) {
      const type = request.routeOptions.config.frameUpload
        ? "multipart/form-data"
        : request.routeOptions.config.frameUploadChunk
          ? "application/octet-stream"
          : "application/json";
      if (request.headers["content-type"]?.split(";")[0]?.trim() !== type) throw new AgentError("INVALID_INPUT", `请使用 ${type} 请求正文。`);
    }
    const rejection = mutationOriginError(request, options.uiOrigin);
    if (rejection) throw rejection;
  };

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    const pathname = request.url.split("?", 1)[0]!;
    const routeUrl = request.routeOptions.url;
    if (
      SOCIAL_PUBLISH_TICKET_ROUTE_RE.test(pathname)
      && (routeUrl === undefined || SOCIAL_PUBLISH_TICKET_ROUTE_URLS.has(routeUrl))
    ) {
      if (options.localOwnerOnly && !isLoopback(request.ip)) {
        throw new AgentError("FORBIDDEN", "本地单用户模式只允许本机访问。");
      }
      const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
      const isReceiptsRoute = pathname.endsWith("/receipts");
      const preflightMethod =
        request.method === "OPTIONS" && typeof request.headers["access-control-request-method"] === "string"
          ? request.headers["access-control-request-method"].trim().toUpperCase()
          : "";
      const isReceiptsWriteOrPreflight =
        isReceiptsRoute
        && (request.method === "POST"
          || (request.method === "OPTIONS" && (preflightMethod === "" || preflightMethod === "POST")));
      if (isReceiptsWriteOrPreflight) {
        if (!isAllowedSocialPublishTicketMutationOrigin(origin, options.uiOrigin)) {
          throw new AgentError("FORBIDDEN", "不允许从非工作台或非浏览器扩展来源回写分发回执。");
        }
      } else if (!isAllowedSocialPublishTicketOrigin(origin, options.uiOrigin)) {
        throw new AgentError("FORBIDDEN", "不允许从未知站点读取分发媒体票据。");
      }
      reply.header("content-security-policy", "default-src 'none'; sandbox");
      reply.header("cache-control", "private, no-store");
      if (origin) {
        reply
          .header("access-control-allow-origin", origin)
          .header(
            "access-control-allow-methods",
            isReceiptsRoute ? "POST, OPTIONS" : "GET, HEAD, POST, OPTIONS",
          )
          .header("access-control-allow-headers", "Range, If-None-Match, Content-Type, X-Video-Factory-Request")
          .header("access-control-expose-headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag")
          .header("access-control-allow-private-network", "true")
          .header("vary", "Origin");
      }
      if (request.method === "OPTIONS") {
        return reply.code(204).send();
      }
      if (!isReceiptsRoute && (request.method === "GET" || request.method === "HEAD")) {
        return;
      }
      if (request.method === "POST" && isReceiptsRoute) {
        if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
          throw new AgentError("INVALID_INPUT", "请使用 application/json 请求正文。");
        }
        if (request.headers["x-video-factory-request"] !== "studio") {
          throw new AgentError("FORBIDDEN", "请求缺少安全校验，请刷新页面后重试。");
        }
        return;
      }
    }
    if (
      PODCAST_PUBLIC_FEED_ROUTE_RE.test(pathname)
      && (routeUrl === undefined || PODCAST_PUBLIC_FEED_ROUTE_URLS.has(routeUrl))
    ) {
      if (options.localOwnerOnly && !isLoopback(request.ip)) {
        throw new AgentError("FORBIDDEN", "本地单用户模式只允许本机访问。");
      }
      reply
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("access-control-allow-origin", "*")
        .header("access-control-allow-methods", "GET, HEAD, OPTIONS")
        .header("access-control-allow-headers", "Range, If-None-Match, If-Range")
        .header("access-control-expose-headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag")
        .header("cross-origin-resource-policy", "cross-origin");
      if (request.method === "OPTIONS") {
        return reply.code(204).send();
      }
      if (request.method === "GET" || request.method === "HEAD") {
        return;
      }
      throw new AgentError("INVALID_INPUT", "播客公开订阅源仅支持只读 GET 与 HEAD 请求。");
    }
    if (pathname.startsWith("/api/agent/v1/blobs/")) {
      reply.header("content-security-policy", "default-src 'none'; sandbox");
      reply.header("vary", "Cookie").header("cache-control", "private, no-store");
    }
    if(request.routeOptions.url?.startsWith("/api/agent/v1/settings/") && options.isAdmin && !options.isAdmin(requireOwner(request))) throw new AgentError("FORBIDDEN","只有管理员可以管理团队设置。");
    if (request.method === "GET" || request.method === "HEAD") {
      requireOwner(request);
      return;
    }
    guardMutation(request);
    requireOwner(request);
  });

  app.setNotFoundHandler(async (request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    requireOwner(request);
    throw new AgentError("NOT_FOUND", "没有找到请求的接口。");
  });

  app.setErrorHandler((error, request, reply) => {
    const isUploadStream = Boolean(request.routeOptions.config.frameUpload || request.routeOptions.config.frameUploadChunk);
    if (isUploadStream && (request.raw.aborted || reply.raw.destroyed)) return reply.hijack();
    const requestId = newAgentId("req");
    if (error instanceof AgentError) {
      return reply.code(error.statusCode).send({ ...error.toPayload(), requestId: error.requestIdField ?? requestId });
    }
    const status = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
    if (status === 400 || status === 413 || status === 415) {
      return reply.code(400).send({ ...new AgentError("INVALID_INPUT", isUploadStream ? "上传字段或文件超出允许范围。" : "请求正文不是有效的 JSON 或超过允许大小。").toPayload(), requestId });
    }
    request.log.error(error, "agent route failure");
    return reply.code(503).send({
      code: "TEMPORARILY_UNAVAILABLE",
      message: "服务暂时不可用，请稍后重试。",
      requestId,
      retryAction: "wait",
      currentRevisionId: null,
    });
  });

  const service = options.service;

  app.get("/bootstrap", async request => {
    const owner=requireOwner(request),info=service.bootstrap(owner);
    const admin=options.isAdmin ? options.isAdmin(owner) : true;
    return {...info,accountRole:admin?"admin":"creator",models:admin?info.models:info.models.filter(model=>model.availability==="configured")};
  });
  // 异步密码派生与长连接 SSE 复核必须绕过单请求缓存，及时感知吊销/停用。
  const stillAdmin = (request: FastifyRequest, ownerId: string) =>
    () => resolveFreshOwner(request) === ownerId && (!options.isAdmin || options.isAdmin(ownerId));
  app.get("/settings/accounts", async (_request, reply) =>
    reply.header("cache-control", "private, no-store").send(service.accounts.list()));
  app.post("/settings/accounts", async (request, reply) => {
    const owner = requireOwner(request);
    return reply.code(201).send(await service.accounts.create(owner, body(request), stillAdmin(request, owner)));
  });
  app.patch<{ Params: { username: string } }>("/settings/accounts/:username", async (request, reply) => {
    const owner = requireOwner(request);
    return reply.header("cache-control", "private, no-store")
      .send(await service.accounts.update(owner, request.params.username, body(request), stillAdmin(request, owner)));
  });
  app.get("/settings/budgets", async (_request, reply) =>
    reply.header("cache-control", "private, no-store").send(service.accounts.budgets()));
  app.post("/settings/budgets",async(request)=>service.accounts.saveBudget(requireOwner(request),body(request)));
  app.get<{ Querystring: { conversationId?: string } }>("/profile/budget", async (request, reply) => {
    const owner = requireOwner(request), { conversationId } = request.query;
    if (conversationId !== undefined) {
      if (typeof conversationId !== "string") throw new AgentError("INVALID_INPUT", "请提供一个会话 ID。");
      requireConversation(service.database(), owner, conversationId);
    }
    return reply.header("cache-control", "private, no-store").send(service.accounts.budgetSummary(owner, conversationId ?? null));
  });

  app.get("/settings/model-connections", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return service.readProviderConnections();
  });
  app.get("/settings/model-connections/text-capability", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.readTextModelCapability(request.query);
  });
  app.post("/settings/model-connections", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.saveProviderConnection(requireOwner(request), request.body);
  });
  app.post("/settings/model-connections/remove", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.removeProviderConnection(requireOwner(request), request.body);
  });
  app.get<{ Params: { connectionId: string } }>("/settings/model-connections/:connectionId/models", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.listAvailableProviderModels(request.params.connectionId);
  });

  app.get<{ Params: { connectionId: string } }>("/settings/model-connections/:connectionId/probe", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.probeProviderConnection(request.params.connectionId);
  });

  app.get("/settings/skills", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return service.readSkillPackages();
  });
  app.post("/settings/skills/install", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.installSkillPackage(body(request));
  });
  app.post("/settings/skills/remove", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.removeSkillPackage(body(request));
  });

  app.get("/settings/imported", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.readImportedSettings(requireOwner(request));
  });

  // 目录快照必须注册在参数路由之前，挂载只发一次请求；单服务读取保留给重试与保存后回读。
  app.get("/settings/services", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.readFreeServiceSettingsDirectory(requireOwner(request));
  });

  app.get("/settings/services/:serviceId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const params = request.params as { serviceId: string };
    return service.readFreeServiceSettingsRow(requireOwner(request), params.serviceId);
  });

  app.patch("/settings/services/:serviceId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const params = request.params as { serviceId: string };
    return service.saveFreeServiceSettings(requireOwner(request), params.serviceId, body(request));
  });

  app.get("/storage", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.storageUsage(requireOwner(request));
  });
  app.post("/storage/cleanup", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.cleanupStorage(requireOwner(request), body(request));
  });

  app.get("/profile", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.readUserProfileRow(requireOwner(request));
  });

  app.patch("/profile", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return service.saveUserProfile(requireOwner(request), body(request));
  });

  app.post("/conversations", async (request, reply) => {
    const result = service.createConversation(requireOwner(request), body(request));
    return reply.code(result.replayed ? 200 : 201).send(result.conversation);
  });

  app.get("/conversations", async request => {
    const query = pageQuery(request);
    return service.listConversations(requireOwner(request), query.cursor, query.limit);
  });

  app.get("/library/videos", async request => {
    const query = pageQuery(request);
    return service.listLibraryVideos(requireOwner(request), query.cursor, query.limit);
  });

  app.get("/library/assets", async request => {
    const page = pageQuery(request);
    const raw = request.query as { q?: string; kind?: string; source?: string; includeLocalDrafts?: string };
    const q = typeof raw.q === "string" && raw.q.trim() ? raw.q.trim() : undefined;
    if (q && q.length > 120) throw new AgentError("INVALID_INPUT", "检索关键词不能超过 120 个字符。");
    const kind = raw.kind === undefined || raw.kind === "" ? undefined : raw.kind;
    if (kind !== undefined && kind !== "video" && kind !== "audio" && kind !== "image") {
      throw new AgentError("INVALID_INPUT", "素材类型筛选只支持 video、audio 或 image。");
    }
    const source = raw.source === undefined || raw.source === "" ? undefined : raw.source;
    if (source !== undefined && source !== "flow" && source !== "colab" && source !== "generated" && source !== "upload" && source !== "stock") {
      throw new AgentError("INVALID_INPUT", "素材来源筛选只支持 flow、colab、generated、upload 或 stock。");
    }
    let includeLocalDrafts: boolean | undefined;
    if (raw.includeLocalDrafts !== undefined && raw.includeLocalDrafts !== "") {
      if (raw.includeLocalDrafts === "true" || raw.includeLocalDrafts === "1") includeLocalDrafts = true;
      else if (raw.includeLocalDrafts === "false" || raw.includeLocalDrafts === "0") includeLocalDrafts = false;
      else throw new AgentError("INVALID_INPUT", "includeLocalDrafts 参数只支持 true、false、1 或 0。");
    }
    return service.listLibraryAssets(requireOwner(request), {
      q,
      kind,
      source,
      includeLocalDrafts,
      cursor: page.cursor,
      limit: page.limit,
    });
  });

  app.patch("/conversations/:conversationId", async (request, reply) => {
    const params = request.params as { conversationId: string };
    return reply.send(service.renameConversation(requireOwner(request), params.conversationId, body(request)));
  });

  app.get<{ Params: { conversationId: string } }>("/conversations/:conversationId/edits", async request =>
    service.edits.list({ ownerId: requireOwner(request), conversationId: request.params.conversationId }));
  app.get<{ Params: { conversationId: string; jobId: string }; Querystring: { revision?: string } }>("/conversations/:conversationId/edits/:jobId", async request =>
    service.edits.read({ ownerId: requireOwner(request), conversationId: request.params.conversationId }, request.params.jobId,
      request.query.revision === undefined ? undefined : Number(request.query.revision)));
  app.get<{ Params: { conversationId: string; jobId: string }; Querystring: { revision: string; right: string } }>("/conversations/:conversationId/edits/:jobId/join", async (request, reply) => {
    const stop = new AbortController();
    const close = () => stop.abort();
    reply.raw.once("close", close);
    try {
      const wav = await service.edits.previewJoin({ ownerId: requireOwner(request), conversationId: request.params.conversationId },
        request.params.jobId, Number(request.query.revision), Number(request.query.right), stop.signal);
      return reply.type("audio/wav").header("cache-control", "private, no-store").send(wav);
    } catch (error) {
      if (stop.signal.aborted) return reply.hijack();
      throw error;
    } finally { reply.raw.off("close", close); }
  });
  app.post<{ Params: { conversationId: string; jobId: string } }>("/conversations/:conversationId/edits/:jobId", async request =>
    service.edits.command({ ownerId: requireOwner(request), conversationId: request.params.conversationId }, request.params.jobId, body(request)));

  app.post("/conversations/:conversationId/archive", async (request, reply) => {
    const params = request.params as { conversationId: string };
    return reply.send(service.archiveConversation(requireOwner(request), params.conversationId));
  });

  app.get<{ Params: { conversationId: string } }>("/conversations/:conversationId", async request =>
    service.readConversation(requireOwner(request), request.params.conversationId));

  app.get("/conversations/:conversationId/snapshot", async request => {
    const params = request.params as { conversationId: string };
    return service.snapshot(requireOwner(request), params.conversationId);
  });

  app.post("/conversations/:conversationId/messages", async (request, reply) => {
    const params = request.params as { conversationId: string };
    const replayOnly = options.requireDraftSendVersion?.() === true && request.headers[DRAFT_SEND_HEADER] !== DRAFT_SEND_VERSION;
    const result = await service.sendMessage(requireOwner(request), params.conversationId, body(request), replayOnly);
    return reply.code(result.status).send(result.receipt);
  });

  app.get<{ Params: { conversationId: string; commandId: string } }>(
    "/conversations/:conversationId/messages/commands/:commandId",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      return reply.send(service.readMessageCommandReceipt(
        requireOwner(request),
        request.params.conversationId,
        request.params.commandId,
      ));
    },
  );

  app.get("/conversations/:conversationId/messages", async request => {
    const params = request.params as { conversationId: string };
    const query = pageQuery(request);
    const anchor = (request.query as { anchorMessageId?: string }).anchorMessageId;
    return service.listMessages(requireOwner(request), params.conversationId, query.cursor, query.limit, anchor);
  });

  app.get("/conversations/:conversationId/artifacts", async request => {
    const params = request.params as { conversationId: string };
    const query = pageQuery(request);
    return service.listArtifacts(requireOwner(request), params.conversationId, query.cursor, query.limit);
  });

  app.get("/conversations/:conversationId/runs", async request => {
    const params = request.params as { conversationId: string };
    const query = pageQuery(request);
    return service.listRuns(requireOwner(request), params.conversationId, query.cursor, query.limit);
  });

  app.get("/conversations/:conversationId/works", async request => {
    const params = request.params as { conversationId: string };
    const query = pageQuery(request);
    return service.listWorks(requireOwner(request), params.conversationId, query.cursor, query.limit);
  });

  app.post<{ Params: { conversationId: string } }>("/conversations/:conversationId/uploads", { config: { frameUpload: true } }, async (request, reply) => {
    const controller = new AbortController();
    const close = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", close);
    try {
      const receipt = await service.uploadMedia(requireOwner(request), request.params.conversationId, request.parts(), controller.signal);
      return reply.code(201).send(receipt);
    } finally { reply.raw.off("close", close); }
  });

  app.get<{ Params: { conversationId: string; commandId: string }; Querystring: { digest?: string } }>(
    "/conversations/:conversationId/uploads/:commandId",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      return reply.send(service.readUploadReceipt(
        requireOwner(request),
        request.params.conversationId,
        request.params.commandId,
        request.query,
      ));
    },
  );

  app.post<{ Params: { conversationId: string } }>("/conversations/:conversationId/upload-sessions", async (request, reply) => {
    const session = await service.initUploadSession(requireOwner(request), request.params.conversationId, body(request));
    return reply.code(201).send(session);
  });

  app.put<{ Params: { conversationId: string; uploadId: string; chunkIndex: string } }>(
    "/conversations/:conversationId/upload-sessions/:uploadId/chunks/:chunkIndex",
    { config: { frameUploadChunk: true } },
    async (request, reply) => {
      const controller = new AbortController();
      const close = () => { if (!reply.raw.writableEnded) controller.abort(); };
      reply.raw.once("close", close);
      request.raw.once("aborted", close);
      try {
        const result = await service.uploadSessionChunk(
          requireOwner(request),
          request.params.conversationId,
          request.params.uploadId,
          request.params.chunkIndex,
          request.body as Readable,
          controller.signal,
        );
        return reply.code(200).send(result);
      } catch (error) {
        if (controller.signal.aborted && (request.raw.aborted || reply.raw.destroyed)) return reply.hijack();
        throw error;
      } finally {
        reply.raw.off("close", close);
        request.raw.off("aborted", close);
      }
    },
  );

  app.post<{ Params: { conversationId: string; uploadId: string } }>(
    "/conversations/:conversationId/upload-sessions/:uploadId/complete",
    async (request, reply) => {
      // 不在客户端或代理超时断连时 abort 合并与预览转码：允许服务端在后台完成落库，
      // 供前端 58s 只读对账接口领回回执；真正取消走 DELETE /upload-sessions/:uploadId。
      const controller = new AbortController();
      const receipt = await service.completeUploadSession(
        requireOwner(request),
        request.params.conversationId,
        request.params.uploadId,
        body(request),
        controller.signal,
      );
      if (request.raw.aborted || reply.raw.destroyed || reply.raw.writableEnded) {
        return reply.hijack();
      }
      return reply.code(201).send(receipt);
    },
  );

  app.delete<{ Params: { conversationId: string; uploadId: string } }>(
    "/conversations/:conversationId/upload-sessions/:uploadId",
    { config: { frameUploadDelete: true } },
    async (request, reply) => {
      await service.cancelUploadSession(requireOwner(request), request.params.conversationId, request.params.uploadId);
      return reply.code(204).send();
    },
  );

  app.post("/requests/:requestId/stop", async (request, reply) => {
    const params = request.params as { requestId: string };
    return reply.send(service.stopRequest(requireOwner(request), params.requestId, body(request)));
  });

  app.post<{ Params: { requestId: string } }>("/requests/:requestId/client-timing", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return reply.send(service.recordClientTiming(requireOwner(request), request.params.requestId, body(request)));
  });

  app.get<{ Params: { requestId: string } }>("/requests/:requestId/diagnostics", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return reply.send(service.readRequestDiagnostics(requireOwner(request), request.params.requestId));
  });

  app.get("/artifacts/:artifactId/revisions/:revisionId", async request => {
    const params = request.params as { artifactId: string; revisionId: string };
    return service.readRevision(requireOwner(request), params.artifactId, params.revisionId);
  });

  app.get("/artifacts/:artifactId", async request => {
    const params = request.params as { artifactId: string };
    return service.readArtifactHead(requireOwner(request), params.artifactId);
  });

  app.post("/conversations/:conversationId/feedback", async (request, reply) => {
    const params = request.params as { conversationId: string };
    const result = service.addFeedback(requireOwner(request), params.conversationId, body(request));
    return reply.code(result.replayed ? 200 : 201).send({ ...result.receipt, replayed: result.replayed });
  });

  app.post("/conversations/:conversationId/proposals", async (request, reply) => {
    const params = request.params as { conversationId: string };
    const result = await service.prepareProposal(requireOwner(request), params.conversationId, body(request));
    return reply.code(result.replayed ? 200 : 201).send(result.proposal);
  });

  app.get("/conversations/:conversationId/proposals", async request => {
    const params = request.params as { conversationId: string };
    const query = pageQuery(request);
    return service.listProposals(requireOwner(request), params.conversationId, query.cursor, query.limit);
  });

  app.get("/proposals/:proposalId", async request => {
    const params = request.params as { proposalId: string };
    return service.readProposal(requireOwner(request), params.proposalId);
  });

  app.post("/proposals/:proposalId/acceptances", async (request, reply) => {
    const params = request.params as { proposalId: string };
    return reply.code(202).send(service.acceptProposal(requireOwner(request), params.proposalId, body(request)));
  });

  app.post("/proposals/:proposalId/rebind", async (request, reply) => {
    const params = request.params as { proposalId: string };
    const result = await service.rebindProposal(requireOwner(request), params.proposalId, body(request));
    return reply.code(200).send(result.proposal);
  });

  // 识音会拉起数百 MB 的 python + ffmpeg 子进程：客户端中途断开（刷新、关页）时立即中止并回收。
  // 断连不是路由故障：连接已不在，不回包也不记错误。
  app.post<{Params:{workId:string}}>("/works/:workId/subtitle-tracks",async(request,reply)=>{
    const controller=new AbortController(),close=()=>{if(!reply.raw.writableEnded)controller.abort();};
    reply.raw.once("close",close);
    try{return reply.code(201).send(await service.createSubtitles(requireOwner(request),request.params.workId,body(request),controller.signal));}
    catch(error){if(controller.signal.aborted)return reply.hijack();throw error;}
    finally{reply.raw.off("close",close);}
  });
  app.post<{Params:{artifactId:string}}>("/artifacts/:artifactId/subtitle-revisions",async(request,reply)=>
    reply.code(201).send(service.saveSubtitleRevision(requireOwner(request),request.params.artifactId,body(request))));
  app.get<{Params:{artifactId:string;revisionId:string};Querystring:{format:string}}>("/artifacts/:artifactId/revisions/:revisionId/subtitles",async(request,reply)=>{
    const ownerId=requireOwner(request);
    const format=request.query.format,source=service.downloadSubtitles(ownerId,request.params.artifactId,request.params.revisionId,format);
    const contentType = format==="vtt" ? "text/vtt; charset=utf-8" : format==="lrc" ? "text/plain; charset=utf-8" : "application/x-subrip; charset=utf-8";
    return reply.type(contentType)
      .header("cache-control", "private, no-store").header("Content-Disposition",service.downloadDisposition(ownerId, request.params.revisionId, format)).send(source);
  });
  app.get<{Params:{runId:string};Querystring:{revisionId:string}}>("/runs/:runId/remix-timeline",async(request)=>service.remixTimeline(requireOwner(request),request.params.runId,request.query.revisionId));
  app.post<{Params:{runId:string}}>("/runs/:runId/remix-proposals",async(request,reply)=>reply.code(201).send(await service.remix(requireOwner(request),request.params.runId,body(request))));
  app.get<{Params:{artifactId:string;revisionId:string};Querystring:{runId?:string}}>("/artifacts/:artifactId/revisions/:revisionId/archive.zip",async(req,reply)=>{
    const {artifactId,revisionId}=req.params;const stream=service.frozenArchive(requireOwner(req),artifactId,revisionId,req.query.runId);
    reply.raw.once("close",()=>{if(!stream.destroyed)stream.destroy();});
    return reply.type("application/zip").header("Cache-Control","private, no-store").header("Content-Disposition",service.downloadDisposition(requireOwner(req), revisionId, "project.zip")).send(stream);
  });
  app.get<{Params:{runId:string};Querystring:{format:string;revisionId?:string}}>("/runs/:runId/export",async(req,reply)=>{
    const stream=await service.editingArchive(requireOwner(req),req.params.runId,req.query.format,req.query.revisionId);
    reply.raw.once("close",()=>{if(!stream.destroyed)stream.destroy();});
    return reply.type("application/zip").header("Cache-Control","private, no-store").header("Content-Disposition",service.downloadDisposition(requireOwner(req), req.query.revisionId, req.query.format + ".zip")).send(stream);
  });
  app.get("/runs/:runId", async (request, reply) => {
    const params = request.params as { runId: string };
    return reply.send(service.getRun(requireOwner(request), params.runId));
  });

  app.post("/runs/:runId/cancellations", async (request, reply) => {
    const params = request.params as { runId: string };
    return reply.code(202).send(service.cancelRun(requireOwner(request), params.runId, body(request)));
  });

  app.get("/blobs/:blobId/poster", async (request, reply) => {
    const ownerId = requireOwner(request);
    const blob = service.readBlob(ownerId, (request.params as { blobId: string }).blobId);
    if (!blob.mime_type.startsWith("video/")) throw new AgentError("NOT_FOUND", "这份媒体没有视频封面。");
    const query = request.query as { atMs?: string; artifactId?: string; revisionId?: string };
    const point = query.atMs;
    const db = service.database();
    let revisionDurationMs: unknown = null;
    if (query.artifactId !== undefined || query.revisionId !== undefined) {
      if (!query.artifactId || !query.revisionId) {
        throw new AgentError("INVALID_INPUT", "查询修订封面时必须同时提供 artifactId 与 revisionId。");
      }
      const revRow = db.prepare(
        `SELECT r.content_json
         FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
         WHERE a.owner_id = ? AND a.id = ? AND r.id = ? AND json_extract(r.content_json, '$.blobId') = ?`,
      ).get(ownerId, query.artifactId, query.revisionId, blob.id) as { content_json: string } | undefined;
      if (!revRow) throw new AgentError("NOT_FOUND", "没有找到匹配的视频修订。");
      try {
        const parsed = JSON.parse(revRow.content_json) as { format?: string; durationMs?: unknown };
        if (parsed.format === "media") revisionDurationMs = parsed.durationMs ?? null;
      } catch {
        // 忽略异常修订 JSON，回退使用 blob.duration_ms。
      }
    } else if (blob.duration_ms === null) {
      // 未传修订身份且 blob 缺时长时，沿用同所有者最新匹配修订的 durationMs，保持与投递单一致。
      const revRow = db.prepare(
        `SELECT r.content_json
         FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
         WHERE a.owner_id = ? AND json_extract(r.content_json, '$.format') = 'media' AND json_extract(r.content_json, '$.blobId') = ?
         ORDER BY r.created_at DESC, r.revision_number DESC
         LIMIT 1`,
      ).get(ownerId, blob.id) as { content_json: string } | undefined;
      if (revRow) {
        try {
          const parsed = JSON.parse(revRow.content_json) as { durationMs?: unknown };
          revisionDurationMs = parsed.durationMs ?? null;
        } catch {
          // 忽略异常修订 JSON，回退使用 blob.duration_ms。
        }
      }
    }
    const durationMs = resolveVideoDurationMs(revisionDurationMs, blob.duration_ms);
    if (point !== undefined) {
      if (typeof point !== "string" || !/^\d{1,8}$/.test(point)) {
        throw new AgentError("INVALID_INPUT", "关键帧时刻超出视频范围。");
      }
      const pointMs = Number(point);
      const allowZeroFirstFrame = pointMs === 0 && (durationMs === null || durationMs === 0);
      if (!allowZeroFirstFrame && (durationMs === null || durationMs <= 0 || pointMs >= durationMs)) {
        throw new AgentError("INVALID_INPUT", "关键帧时刻超出视频范围。");
      }
    }
    const key = point === undefined ? blob.digest : `${blob.digest}-${Number(point)}`;
    const etag = `"poster-1-${key}"`;
    reply.header("cache-control", "private, max-age=86400, immutable").header("etag", etag);
    const posterMatches = request.headers["if-none-match"]?.split(",").some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag);
    if (posterMatches) return reply.code(304).send();
    let frame = posters.get(key);
    if (frame) {
      // 命中刷新 Map 插入序实现真 LRU。
      posters.delete(key);
      posters.set(key, frame);
    } else {
      let pending = pendingPosters.get(key);
      if (!pending) {
        pending = posterQueue.then(async () => {
          const time = point === undefined ? Math.min(1000, Math.floor((durationMs ?? 0) / 4)) : Number(point);
          let frames: Buffer[];
          try { frames = await extractVideoFrames(blob.path, [time], undefined, "poster"); }
          catch (error) {
            if (!(error instanceof InvalidVideoFile)) throw error;
            if (point !== undefined || !time) throw new AgentError("INVALID_INPUT", error.message);
            frames = await extractVideoFrames(blob.path, [0], undefined, "poster");
          }
          const image = frames[0]!;
          if (posters.size >= 64) posters.delete(posters.keys().next().value!);
          posters.set(key, image);
          return image;
        }).finally(() => pendingPosters.delete(key));
        pendingPosters.set(key, pending);
        posterQueue = pending.then(() => {}, () => {});
      }
      frame = await pending;
    }
    return reply.type("image/jpeg").send(frame);
  });

  app.get("/blobs/:blobId/content", async (request, reply) => {
    const ownerId = requireOwner(request);
    const params = request.params as { blobId: string };
    const blob = service.readBlob(ownerId, params.blobId);
    const query = request.query as { download?: string; filename?: string };
    const download = query.download;
    if (download !== undefined && download !== "1") throw new AgentError("INVALID_INPUT", "下载参数只接受 1。");
    if (query.filename !== undefined && (typeof query.filename !== "string" || query.filename.length > 160)) {
      throw new AgentError("INVALID_INPUT", "下载文件名参数无效。");
    }
    let actualSize: number;
    try {
      actualSize = statSync(blob.path).size;
    } catch {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体文件缺失或内容校验失败。");
    }
    if (actualSize !== blob.size_bytes) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体文件缺失或内容校验失败。");
    }
    const mime = blob.mime_type.split(";", 1)[0]!.trim().toLowerCase();
    const extension = inlineMedia.get(mime);
    const script = /(?:java|ecma)script$/.test(mime) || mime === "text/html" || mime === "image/svg+xml";
    reply.type(script ? "text/plain; charset=utf-8" : mime);
    // 非媒体源码文件保持 "attachment"；受控媒体预览返回 inline；显式 ?download=1 自动附带脱敏可读中文/候选文件名（RFC 5987）。
    const contentDisposition = extension && download === undefined
      ? `inline; filename="${blob.id}.${extension}"`
      : download === "1"
        ? resolveOwnerBlobDownloadDisposition(service.database(), ownerId, blob, {
            requestedFilename: query.filename,
            extension,
          })
        : "attachment";
    reply.header("content-disposition", contentDisposition);
    const etag = `"${blob.digest}"`;
    reply.header("accept-ranges", "bytes").header("etag", etag);
    if (extension) reply.header("cache-control", "private, max-age=60, must-revalidate");
    const matches = request.headers["if-none-match"]?.split(",").some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag);
    if (matches) return reply.code(304).send();
    const range = !request.headers["if-range"] || request.headers["if-range"] === etag ? request.headers.range : undefined;
    if (range) {
      const trimmed = range.trim();
      // RFC 9110：未知单位或多段 Range 回退完整 200；仅对单段 bytes= 范围返回 206 或 416。
      if (trimmed.startsWith("bytes=") && !trimmed.includes(",")) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
        const suffixZero = Boolean(match && !match[1] && match[2] && Number(match[2]) === 0);
        const start = match?.[1] ? Number(match[1]) : Math.max(0, blob.size_bytes - Number(match?.[2]));
        const end = match?.[1] && match[2] ? Math.min(Number(match[2]), blob.size_bytes - 1) : blob.size_bytes - 1;
        if (!match || (!match[1] && !match[2]) || suffixZero || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= blob.size_bytes) {
          return reply.code(416).header("content-range", `bytes */${blob.size_bytes}`).send();
        }
        return reply.code(206).header("content-range", `bytes ${start}-${end}/${blob.size_bytes}`).header("content-length", end - start + 1).send(createReadStream(blob.path, { start, end }));
      }
    }
    return reply.header("content-length", blob.size_bytes).send(createReadStream(blob.path));
  });

  app.get("/works/:workId", async request => {
    const params = request.params as { workId: string };
    return service.readWork(requireOwner(request), params.workId);
  });

  app.get("/works/:workId/groups/:groupId/items/:itemId/latest-feedback", async request => {
    const { workId, groupId, itemId } = request.params as { workId: string; groupId: string; itemId: string };
    return { message: service.latestReviewFeedback(requireOwner(request), workId, groupId, itemId) };
  });

  app.get("/works/:workId/groups/:groupId/items/:itemId/approvals", async request => {
    const params = request.params as { workId: string; groupId: string; itemId: string };
    const query = request.query as { cursor?: string };
    return service.listReviewApprovalHistory(requireOwner(request), params.workId, params.groupId, params.itemId, query.cursor);
  });

  app.get("/material-batches/:batchId/candidates/:candidateId/preview", async (request, reply) => {
    const { batchId, candidateId } = request.params as { batchId: string; candidateId: string };
    const controller = new AbortController();
    reply.raw.once("close", () => controller.abort());
    const media = await service.previewMaterialVideo(requireOwner(request), batchId, candidateId, controller.signal);
    return reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox").type(media.mimeType).send(media.stream);
  });

  app.get("/material-batches/:batchId", async request => {
    const params = request.params as { batchId: string };
    return service.readMaterialBatch(requireOwner(request), params.batchId);
  });

  app.get("/messages/:messageId", async request => {
    const params = request.params as { messageId: string };
    return service.readMessage(requireOwner(request), params.messageId);
  });

  app.get("/artifacts/:artifactId/revisions/:revisionId/document", async (request, reply) => {
    const { artifactId, revisionId } = request.params as { artifactId: string; revisionId: string };
    const query = request.query as { format?: string };
    const doc = service.downloadArticleDocument(requireOwner(request), artifactId, revisionId, query.format);
    const safeAscii = doc.fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return reply
      .type(doc.mimeType)
      .header("cache-control", "private, no-store")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header(
        "content-disposition",
        `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`,
      )
      .send(doc.bytes);
  });

  app.get("/artifacts/:artifactId/revisions/:revisionId/images.zip", async (request, reply) => {
    const { artifactId, revisionId } = request.params as { artifactId: string; revisionId: string };
    const archive = service.downloadImageSetZip(requireOwner(request), artifactId, revisionId);
    const safeAscii = archive.fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return reply
      .type(archive.mimeType)
      .header("cache-control", "private, no-store")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header(
        "content-disposition",
        `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(archive.fileName)}`,
      )
      .send(archive.bytes);
  });

  app.get("/social-publish/connections/wechat-mp", async (_request, reply) => {
    reply.header("cache-control", "private, no-store");
    return service.getWechatMpConnection(requireOwner(_request));
  });

  app.put("/social-publish/connections/wechat-mp", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return service.saveWechatMpConnection(requireOwner(request), body(request));
  });

  app.delete("/social-publish/connections/wechat-mp", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return service.deleteWechatMpConnection(requireOwner(request), body(request));
  });

  app.get("/podcasts/show", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return service.getPodcastShow(requireOwner(request), options.uiOrigin);
  });

  app.put("/podcasts/show", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    return service.savePodcastShow(requireOwner(request), body(request), options.uiOrigin);
  });

  const sendPublicPodcastMediaStream = (
    request: FastifyRequest,
    reply: FastifyReply,
    resolved: { blob: { path: string; size_bytes: number; digest: string }; fileName: string; mimeType: string },
  ) => {
    const { blob, fileName, mimeType } = resolved;
    const safeAscii = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const etag = `"${blob.digest}"`;
    reply
      .type(mimeType)
      .header("cache-control", "public, max-age=0, must-revalidate")
      .header("access-control-allow-origin", "*")
      .header("cross-origin-resource-policy", "cross-origin")
      .header("accept-ranges", "bytes")
      .header("etag", etag)
      .header("content-disposition", `inline; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);

    const matches = request.headers["if-none-match"]
      ?.split(",")
      .some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag);
    if (matches) return reply.code(304).send();

    const range = !request.headers["if-range"] || request.headers["if-range"] === etag ? request.headers.range : undefined;
    if (range) {
      const trimmed = range.trim();
      if (trimmed.startsWith("bytes=") && !trimmed.includes(",")) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
        const suffixZero = Boolean(match && !match[1] && match[2] && Number(match[2]) === 0);
        const start = match?.[1] ? Number(match[1]) : Math.max(0, blob.size_bytes - Number(match?.[2]));
        const end = match?.[1] && match[2] ? Math.min(Number(match[2]), blob.size_bytes - 1) : blob.size_bytes - 1;
        if (
          !match
          || (!match[1] && !match[2])
          || suffixZero
          || !Number.isSafeInteger(start)
          || !Number.isSafeInteger(end)
          || start < 0
          || start > end
          || start >= blob.size_bytes
        ) {
          return reply.code(416).header("content-range", `bytes */${blob.size_bytes}`).send();
        }
        const chunkLen = end - start + 1;
        return reply
          .code(206)
          .header("content-range", `bytes ${start}-${end}/${blob.size_bytes}`)
          .header("content-length", chunkLen)
          .send(createReadStream(blob.path, { start, end }));
      }
    }

    return reply.header("content-length", blob.size_bytes).send(createReadStream(blob.path));
  };

  app.options("/podcasts/feeds/:feedToken/rss.xml", async (_request, reply) => reply.code(204).send());
  app.options("/podcasts/feeds/:feedToken/cover", async (_request, reply) => reply.code(204).send());
  app.options("/podcasts/feeds/:feedToken/episodes/:episodeId/audio", async (_request, reply) => reply.code(204).send());
  app.options("/podcasts/feeds/:feedToken/episodes/:episodeId/cover", async (_request, reply) => reply.code(204).send());

  app.get("/podcasts/feeds/:feedToken/rss.xml", async (request, reply) => {
    const { feedToken } = request.params as { feedToken: string };
    const rendered = service.renderPublicPodcastFeedXml(feedToken, options.uiOrigin);
    reply
      .type("application/rss+xml; charset=utf-8")
      .header("cache-control", "public, max-age=0, must-revalidate")
      .header("access-control-allow-origin", "*")
      .header("cross-origin-resource-policy", "cross-origin")
      .header("etag", rendered.etag)
      .header("content-length", rendered.byteLength);
    const matches = request.headers["if-none-match"]
      ?.split(",")
      .some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === rendered.etag);
    if (matches) return reply.code(304).send();
    return reply.send(rendered.xml);
  });

  app.get("/podcasts/feeds/:feedToken/cover", async (request, reply) => {
    const { feedToken } = request.params as { feedToken: string };
    return sendPublicPodcastMediaStream(request, reply, service.resolvePublicPodcastShowCover(feedToken, options.uiOrigin));
  });

  app.get("/podcasts/feeds/:feedToken/episodes/:episodeId/audio", async (request, reply) => {
    const { feedToken, episodeId } = request.params as { feedToken: string; episodeId: string };
    return sendPublicPodcastMediaStream(
      request,
      reply,
      service.resolvePublicPodcastEpisodeAudio(feedToken, episodeId, options.uiOrigin),
    );
  });

  app.get("/podcasts/feeds/:feedToken/episodes/:episodeId/cover", async (request, reply) => {
    const { feedToken, episodeId } = request.params as { feedToken: string; episodeId: string };
    return sendPublicPodcastMediaStream(
      request,
      reply,
      service.resolvePublicPodcastEpisodeCover(feedToken, episodeId, options.uiOrigin),
    );
  });

  app.get("/artifacts/:artifactId/revisions/:revisionId/social-publish", async request => {
    const { artifactId, revisionId } = request.params as { artifactId: string; revisionId: string };
    const rawModality = (request.query as { modality?: string } | undefined)?.modality;
    let requestedModality: SocialPublishModality | undefined;
    if (rawModality !== undefined && rawModality !== "") {
      if (!ALLOWED_SOCIAL_MODALITIES.has(rawModality as SocialPublishModality)) {
        throw new AgentError("INVALID_INPUT", `不支持的分发体裁参数：${rawModality}`);
      }
      requestedModality = rawModality as SocialPublishModality;
    }
    return service.getSocialPublishView(requireOwner(request), artifactId, revisionId, requestedModality, options.uiOrigin);
  });

  app.post("/artifacts/:artifactId/revisions/:revisionId/social-publish/draft", async request => {
    const { artifactId, revisionId } = request.params as { artifactId: string; revisionId: string };
    return service.saveSocialPublishDraft(requireOwner(request), artifactId, revisionId, body(request), options.uiOrigin);
  });

  app.post("/artifacts/:artifactId/revisions/:revisionId/social-publish/dispatches", async request => {
    const { artifactId, revisionId } = request.params as { artifactId: string; revisionId: string };
    return service.createSocialPublishDispatch(
      requireOwner(request),
      artifactId,
      revisionId,
      body(request),
      options.uiOrigin,
    );
  });

  app.post("/social-publish/dispatches/:dispatchId/receipts", async request => {
    const { dispatchId } = request.params as { dispatchId: string };
    return service.recordSocialPublishReceipt(requireOwner(request), dispatchId, body(request));
  });

  const sendTicketBlobStream = (
    request: FastifyRequest,
    reply: FastifyReply,
    resolved: { blob: { path: string; size_bytes: number; digest: string }; fileName: string; mimeType: string },
  ) => {
    const { blob, fileName, mimeType } = resolved;
    let actualSize: number;
    try {
      actualSize = statSync(blob.path).size;
    } catch {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体文件缺失或内容校验失败。");
    }
    if (actualSize !== blob.size_bytes) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体文件缺失或内容校验失败。");
    }
    const safeAscii = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    reply.type(mimeType);
    reply.header("content-disposition", `inline; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    const etag = `"${blob.digest}"`;
    reply.header("accept-ranges", "bytes").header("etag", etag);
    const matches = request.headers["if-none-match"]?.split(",").some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag);
    if (matches) return reply.code(304).send();
    const range = !request.headers["if-range"] || request.headers["if-range"] === etag ? request.headers.range : undefined;
    if (range) {
      const trimmed = range.trim();
      if (trimmed.startsWith("bytes=") && !trimmed.includes(",")) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
        const suffixZero = Boolean(match && !match[1] && match[2] && Number(match[2]) === 0);
        const start = match?.[1] ? Number(match[1]) : Math.max(0, blob.size_bytes - Number(match?.[2]));
        const end = match?.[1] && match[2] ? Math.min(Number(match[2]), blob.size_bytes - 1) : blob.size_bytes - 1;
        if (!match || (!match[1] && !match[2]) || suffixZero || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= blob.size_bytes) {
          return reply.code(416).header("content-range", `bytes */${blob.size_bytes}`).send();
        }
        return reply.code(206).header("content-range", `bytes ${start}-${end}/${blob.size_bytes}`).header("content-length", end - start + 1).send(createReadStream(blob.path, { start, end }));
      }
    }
    return reply.header("content-length", blob.size_bytes).send(createReadStream(blob.path));
  };

  app.options("/social-publish/tickets/:ticket/dispatch", async (_request, reply) => reply.code(204).send());
  app.options("/social-publish/tickets/:ticket/video", async (_request, reply) => reply.code(204).send());
  app.options("/social-publish/tickets/:ticket/poster", async (_request, reply) => reply.code(204).send());
  app.options("/social-publish/tickets/:ticket/asset", async (_request, reply) => reply.code(204).send());
  app.options("/social-publish/tickets/:ticket/receipts", async (_request, reply) => reply.code(204).send());

  app.post("/social-publish/tickets/:ticket/receipts", async request => {
    const { ticket } = request.params as { ticket: string };
    return service.recordSocialPublishTicketReceipt(ticket, body(request));
  });

  app.get("/social-publish/tickets/:ticket/dispatch", async request => {
    const { ticket } = request.params as { ticket: string };
    return service.readSocialPublishTicketDispatch(ticket);
  });

  app.get("/social-publish/tickets/:ticket/video", async (request, reply) => {
    const { ticket } = request.params as { ticket: string };
    return sendTicketBlobStream(request, reply, service.resolveSocialPublishTicketVideo(ticket));
  });

  app.get("/social-publish/tickets/:ticket/asset", async (request, reply) => {
    const { ticket } = request.params as { ticket: string };
    return sendTicketBlobStream(request, reply, service.resolveSocialPublishTicketAsset(ticket));
  });

  app.get("/social-publish/tickets/:ticket/poster", async (request, reply) => {
    const { ticket } = request.params as { ticket: string };
    const { bytes, etag } = await service.readSocialPublishTicketPoster(ticket);
    reply.header("etag", etag);
    const matches = request.headers["if-none-match"]?.split(",").some(value => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag);
    if (matches) return reply.code(304).send();
    return reply.type("image/jpeg").send(bytes);
  });

  app.get<{ Params: { conversationId: string }; Querystring: { cursor?: string; deltaReplay?: string } }>(
    "/conversations/:conversationId/events", async (request, reply) => {
    const ownerId = requireOwner(request);
    const { cursor, deltaReplay } = request.query;
    const cursorParam = request.headers["last-event-id"] as string | undefined ?? cursor;
    if (!cursorParam) throw new AgentError("INVALID_INPUT", "缺少 cursor 查询参数。");
    return streamEvents(service, ownerId, request.params.conversationId, cursorParam, deltaReplay === "continuation", reply,
      () => resolveFreshOwner(request) === ownerId, streams,
      options.sessionAuthorization ? options.sessionAuthorization.expiresAtMs(request) : null,
      options.sessionAuthorization?.nowMs ?? (() => Date.now()));
  });
}

function body(request: FastifyRequest): never {
  // 类型安全占位：每个路由按契约类型收窄；这里只负责把 unknown 交给 service 校验。
  return request.body as never;
}

function pageQuery(request: FastifyRequest): { cursor: string | undefined; limit: number | undefined } {
  const query = request.query as { cursor?: string; limit?: string };
  const limit = query.limit === undefined ? undefined : Number(query.limit);
  if (limit !== undefined && !Number.isSafeInteger(limit)) {
    throw new AgentError("INVALID_INPUT", "limit 必须是整数。");
  }
  return { cursor: query.cursor, limit };
}

function isLoopback(ip: string | undefined): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

// —— SSE ——

async function streamEvents(
  service: AgentService, ownerId: string, conversationId: string, cursorParam: string, deltaContinuation: boolean,
  reply: FastifyReply, authorized: () => boolean, streams: Set<() => void>,
  sessionExpiresAtMs: number | null, nowMs: () => number,
): Promise<FastifyReply> {
  // 打开连接前做归属与游标检查；保留缺口返回 410 CURSOR_EXPIRED。
  // 归属核对走 requireConversation 轻量查询——此前这里调 snapshot() 全量组装
  // （P1 重连事件流重复读取作品状态：客户端已取快照，握手又逐作品查 50 次定稿）。
  const afterSeq = decodeEventCursor(cursorParam, conversationId);
  const db = service.database();
  requireConversation(db, ownerId, conversationId);
  const minimum = minEventSeq(db, conversationId);
  if (afterSeq > 0 && minimum !== null && minimum > afterSeq + 1) {
    throw new AgentError("CURSOR_EXPIRED", "事件保留缺口，请重新获取快照。");
  }

  reply.hijack();
  const raw = reply.raw;
  // 关闭 TCP Nagle 合并，避免小 SSE 帧被延迟；inject 环境的虚拟 socket 无此方法。
  raw.socket?.setNoDelay?.(true);
  raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  let flowing = true;

  let current = cursorParam;
  let closed = false;
  const hub = service.hub();
  let replay: ReturnType<typeof hub.replayDeltas> | null = hub.replayDeltas(conversationId, deltaContinuation);
  let replayFrame: { bytes: Buffer; offset: number } | null = null;
  let blockedReplayWrite: { flushed: boolean } | null = null;
  let lastReplayProgressAt = performance.now();
  let replayState: {
    requestId: string;
    drafts: Map<string, { latest: TransientDraft; sentSequence: number | null }>;
    context: TransientContextStatus | null;
    sentContextSequence: number | null;
  } | null = null;

  // 审计第二阶段：帧写路径不再每帧重做 Cookie HMAC 验签与 JSON 解析。
  // 握手由路由层 requireOwner 全量验签后，这里取已验签负载中的过期时间戳逐帧比对
  // （时钟与会话判定共用，过期收敛与逐帧验签等价）；会话吊销（登出）仍由
  // 每 5 秒一次的全量复核收敛，与吊销的最迟收敛窗口同宽。
  const sessionExpired = (): boolean => sessionExpiresAtMs !== null && nowMs() >= sessionExpiresAtMs;
  let authorizationCheckedAt = 0;
  let authorizationValid = true;
  const authorizedRecently = (): boolean => {
    if (sessionExpired()) return false;
    const currentMs = nowMs();
    if (currentMs - authorizationCheckedAt >= AUTH_RECHECK_MS) {
      authorizationCheckedAt = currentMs;
      try { authorizationValid = authorized(); } catch { authorizationValid = false; }
    }
    return authorizationValid;
  };

  // write(false) 已接受当前块。实时推送遇到不可写的下一帧仍按 R6 收流。
  const write = (chunk: string | Buffer, onWritten?: (error?: Error | null) => void): boolean => {
    if (closed || !flowing) return false;
    if (!authorizedRecently()) { closeStream(); return false; }
    try {
      flowing = raw.write(chunk, onWritten);
      return true;
    } catch {
      closeStream();
      return false;
    }
  };

  const flushReplayFrame = (): void => {
    // 按 UTF-8 字节分块，每次写完当前 SSE 帧再取下一帧，避免与暂态或业务事件交织。
    while (replayFrame && flowing) {
      const { bytes, offset } = replayFrame;
      const end = Math.min(offset + REPLAY_WRITE_BYTES, bytes.length);
      replayFrame.offset = end;
      if (end === bytes.length) replayFrame = null;
      const attempt = { flushed: false };
      const accepted = write(bytes.subarray(offset, end), error => {
        // 等 write 返回后认领背压；旧回调仍计入进展，但不能恢复另一块的写入。
        queueMicrotask(() => {
          if (closed) return;
          if (error) { closeStream(); return; }
          lastReplayProgressAt = performance.now();
          if (blockedReplayWrite !== attempt) return;
          attempt.flushed = true;
          resumeIfReplayFlushed();
        });
      });
      if (accepted && !flowing) blockedReplayWrite = attempt;
    }
  };
  const writeReplayFrame = (chunk: string): void => {
    replayFrame = { bytes: Buffer.from(chunk), offset: 0 };
    flushReplayFrame();
  };

  const pump = (): void => {
    if (closed) return;
    try {
      if (!authorizedRecently()) { closeStream(); return; }
      if (replay) {
        if (flowing) resumeReplay();
        else resumeIfReplayFlushed();
        return;
      }
      const minimumNow = minEventSeq(db, conversationId);
      const currentSeq = decodeEventCursor(current, conversationId);
      if (currentSeq > 0 && minimumNow !== null && minimumNow > currentSeq + 1) {
        write(`event: reset_required\ndata: ${JSON.stringify({ reason: "cursor_expired" })}\n\n`);
        closeStream();
        return;
      }
      const batch = service.eventsAfter(ownerId, conversationId, current, 200);
      for (const event of batch.events) {
        if (!write(`id: ${event.cursor}\nevent: business\ndata: ${JSON.stringify(event)}\n\n`)) {
          closeStream();
          return;
        }
        current = event.cursor;
      }
      if (batch.events.length === 200) queueMicrotask(pump);
    } catch { closeStream(); }
  };

  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    replay = null;
    replayFrame = null;
    blockedReplayWrite = null;
    replayState = null;
    raw.off("close", shutdown);
    raw.off("drain", resumeWrites);
    clearInterval(poll);
    clearInterval(heartbeat);
    unsubscribe();
    unsubscribeDeltas();
    unsubscribeDrafts();
    unsubscribeContext();
    unsubscribeProgress();
    streams.delete(closeStream);
  };
  const closeStream = (): void => {
    if (closed) return;
    const abortReplay = replay !== null;
    shutdown();
    if (raw.destroyed) return;
    // 停止回放时直接释放传输，end() 仍需等停读连接排空缓冲。
    if (abortReplay) raw.destroy();
    else raw.end();
  };
  const sendFrame = (event: string, payload: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    if (replay) writeReplayFrame(frame);
    else if (!write(frame)) closeStream();
  };
  const replayStateFor = (requestId: string) => {
    if (replayState?.requestId === requestId) return replayState;
    if (activeRequestId(db, conversationId) !== requestId) return null;
    replayState = { requestId, drafts: new Map(), context: null, sentContextSequence: null };
    return replayState;
  };
  const flushReplayStates = (): void => {
    if (replayState === null) return;
    if (activeRequestId(db, conversationId) !== replayState.requestId) { replayState = null; return; }
    for (const draft of replayState.drafts.values()) {
      const { latest, sentSequence } = draft;
      if (latest.sequence === sentSequence || (latest.state === "cleared" && sentSequence === null)) continue;
      draft.sentSequence = latest.sequence;
      sendFrame("artifact.draft", latest);
      if (!flowing || closed) return;
    }
    const context = replayState.context;
    if (context && context.sequence !== replayState.sentContextSequence) {
      replayState.sentContextSequence = context.sequence;
      sendFrame("context.status", context);
    }
  };
  let sentProgress: ReturnType<typeof hub.currentProgress>;
  const resumeReplay = (): void => {
    flushReplayFrame();
    if (!replay || !flowing) return;
    const progress = hub.currentProgress(conversationId);
    if (progress && progress !== sentProgress) {
      sentProgress = progress;
      sendFrame("request.progress", progress);
    }
    while (replay && flowing) {
      const delta = replay.next().value;
      if (!delta) {
        flushReplayStates();
        if (!flowing || closed) return;
        replay = null;
        replayState = null;
        pump();
        return;
      }
      sendFrame("text.delta", delta);
    }
  };
  const resumeWrites = (): void => {
    blockedReplayWrite = null;
    flowing = true;
    if (replay) pump();
  };
  const resumeIfReplayFlushed = (): void => {
    if (!blockedReplayWrite?.flushed) return;
    const socket = raw.socket;
    // Node 22 的 ServerResponse.uncork() 可能刷空 HTTP 分块后仍保留 writableNeedDrain。
    if (socket?.writable && !raw.writableEnded &&
        raw.writableCorked === 0 && raw.writableLength === 0 &&
        socket.writableCorked === 0 && socket.writableLength === 0 && !socket.writableNeedDrain) {
      resumeWrites();
    }
  };

  const unsubscribeDeltas = hub.subscribeDeltas(conversationId, delta => {
    if (!replay) sendFrame("text.delta", delta);
  }, false);
  // 握手先补齐正文，草稿与上下文仅合并仍有效的快照。转入实时流后仍按 R6 收流。
  const unsubscribeDrafts = hub.subscribeDrafts(conversationId, draft => {
    if (!replay) { sendFrame("artifact.draft", draft); return; }
    const state = replayStateFor(draft.requestId);
    if (!state) return;
    const drafts = state.drafts;
    const prior = drafts.get(draft.draftId);
    if (prior) {
      if (prior.latest.state !== "cleared" && prior.latest.sequence < draft.sequence) prior.latest = draft;
      return;
    }
    if (drafts.size === MAX_REPLAY_DRAFTS) {
      // 优先淘汰从未发出的草稿，已发出的身份保留到能送出清除帧。
      for (const [id, entry] of drafts) {
        if (entry.sentSequence !== null && (entry.latest.state !== "cleared" || entry.sentSequence !== entry.latest.sequence)) continue;
        drafts.delete(id);
        break;
      }
      if (drafts.size === MAX_REPLAY_DRAFTS) return;
    }
    drafts.set(draft.draftId, { latest: draft, sentSequence: null });
  });
  const unsubscribeContext = hub.subscribeContextStatus(conversationId, status => {
    if (!replay) { sendFrame("context.status", status); return; }
    const state = replayStateFor(status.requestId);
    if (state && (state.context === null || state.context.sequence < status.sequence)) state.context = status;
  });
  const unsubscribeProgress = hub.subscribeProgress(conversationId, progress => {
    if (!replay) sendFrame("request.progress", progress);
  });
  const unsubscribe = hub.subscribe(conversationId, pump);
  const poll = setInterval(() => {
    if (replay && performance.now() - lastReplayProgressAt >= REPLAY_STALL_MS) closeStream();
    else pump();
  }, POLL_MS);
  const heartbeat = setInterval(() => {
    if (!replay && !write(`: heartbeat ${Date.now()}\n\n`)) closeStream();
  }, HEARTBEAT_MS);

  streams.add(closeStream);
  raw.once("close", shutdown);
  raw.on("drain", resumeWrites);
  writeReplayFrame("retry: 3000\n\n");
  pump();
  return reply;
}
