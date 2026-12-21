import { MediaRetention, mediaRetentionDays } from "./media-retention.js";
import { initializeProviderConnections } from "./provider-connections.js";
import { initializeTextModelSettings } from "./text-model-settings.js";
import { SkillPackages } from "./skill-packages.js";
import path from "node:path";
import { BillingStatements } from "./billing-statements.js";
import { openAgentDatabase, type AgentDatabase } from "./db.js";
import { EventHub } from "./event-log.js";
import { PiRuntimeHost, type PiHostOptions } from "./pi-runtime.js";
import { EditService } from "./edit-service.js";
import { BusinessTools, buildAgentTools, buildOrderedCutDomainTools, type CrashPointHook } from "./pi-tools.js";
import { AgentService } from "./agent-service.js";
import { ConversationRunnerRegistry, type TransientRetryPolicy } from "./executor.js";
import { systemClock, type AgentClock } from "./util.js";
import type { ModelBinding, Bootstrap, ImportedSettings } from "../../shared/agent/generated/contracts.js";
import type { PiTextRegistration } from "./text-model-settings.js";
import type { QuoteCatalog } from "./artifact-store.js";
import type { MediaExecutionPort } from "../../shared/agent/ports.js";
import type { FlowBrowserClient } from "./flow-browser-media.js";
import { ProductionBlobs } from "./production-blobs.js";
import { ProductionService } from "./production-service.js";
import { ProductionWorker, type ProductionWorkerOptions } from "./production-worker.js";
import { CreativeRunner, editingWorkspace } from "./creative-runner.js";
import { ensureLibraryInputs } from "./library-inputs.js";
import { reconcileDirectorContinuations } from "./director/continuation.js";

export interface AgentRuntimeOptions {
  providerConnections?: boolean;
  importedSettings?: ImportedSettings;
  dataDir: string;
  skillsRoot: string;
  host: Pick<PiHostOptions, "faux" | "fauxContextWindow" | "compaction">;
  /** 隔离/离线装配的静态目录（Faux 文本条目等）；真实文本目录由文本工厂动态提供。 */
  models: Bootstrap["models"];
  /** 静态默认型号（Faux 装配）；有文本工厂时新请求绑定由工厂提供。 */
  defaultModelId: string;
  /** 无媒体工厂时的执行目录；有媒体工厂时目录由工厂提供。每次读取时调用（Bootstrap/每回合 context/prepare/受理共用同一事实）。 */
  catalog?: () => QuoteCatalog;
  clock?: AgentClock;
  crashPoint?: CrashPointHook;
  limits?: { turnMs: number; maxToolCalls: number };
  /** 上游零输出瞬时 5xx / 限流自动退避策略；仅测试覆盖退避时长。 */
  transientRetry?: TransientRetryPolicy;
  /** 实例级单行脱敏诊断日志回调；默认不输出，避免测试刷屏。 */
  diagnosticLog?: (line: string) => void;
  /** 免费素材替身 fetch 注入口；仅测试用于完整 Pi 链的可控回源。 */
  materials?: { stockFetch?: typeof fetch; cacheRoot?: string | null };
  /** 隔离创作环境（原生创作工具与 publish_project）；缺省时两者不可用。 */
  creative?: { runner: CreativeRunner };
  displayName?: string;
  transcribe?: typeof import("./subtitle-service.js").transcribeSource;
  onHostReady?: (host: PiRuntimeHost) => void;
  /** 文本工厂：在已有 db 上先完成设置初始化（先于 worker 与 Pi 恢复），再返回动态目录与绑定解析。 */
  text?: {
    factory: (db: AgentDatabase) => TextChannel | Promise<TextChannel>;
    /** 离线测试仅替换账户目录传输。 */
    directoryFetch?: typeof fetch;
  };
  media?: {
    /** 媒体工厂：在已有 db/blobs 上先完成设置初始化（先于 worker 与 Pi 恢复），再返回执行端口与同步 current 读取函数。 */
    factory: (db: AgentDatabase, blobs: ProductionBlobs) => MediaChannel;
    pollMs?: number;
    leaseMs?: number;
    crash?: ProductionWorkerOptions["crash"];
    autoStart?: boolean;
  };
}

/** 工厂返回的媒体接线：执行端口 + 当前目录/模型投影。 */
export interface MediaChannel {
  port: MediaExecutionPort;
  /** 当前媒体目录（含 render 条目）；有媒体工厂时它就是全部执行目录。 */
  catalog: () => QuoteCatalog;
  /** 当前媒体目录条目（Bootstrap 与每回合 context 用）；空数组表示媒体不出现在公开目录。 */
  models: () => Bootstrap["models"];
  /** 生产装配开启：新生成的免费配音也须经 prepare_production 提案确认门受理。 */
  requireSpeechConfirmation?: boolean;
  /** 可选北京云端 Flow 浏览器 UDS 实时核价客户端（普通未配置部署省略）。 */
  flowClient?: FlowBrowserClient;
}

/** 工厂返回的文本接线：动态目录、新请求默认绑定与冻结绑定解析、设置读写。 */
export interface TextChannel {
  /** 当前文本目录条目（Bootstrap 与设置投影同一事实源）。 */
  models: () => Bootstrap["models"];
  /** 新消息接收事务冻结的默认绑定；null 表示尚未配置可用文本模型。 */
  defaultBinding: () => ModelBinding | null;
  /** 按冻结绑定解析 Pi 注册事实（版本缺失、缺密钥或退役协议返回 null）。 */
  resolve: (binding: ModelBinding) => PiTextRegistration | null;
}

// 单一业务装配：生产 Studio、隔离入口和测试仅注入不同模型/身份，不复制会话逻辑。
export interface AgentRuntime {
  service: AgentService;
  host: PiRuntimeHost;
  database: AgentDatabase;
  retention: MediaRetention;
  registry: ConversationRunnerRegistry;
  production?: ProductionService;
  worker?: ProductionWorker;
  close(): Promise<void>;
}

export async function createAgentRuntime(options: AgentRuntimeOptions): Promise<AgentRuntime> {
  const db = openAgentDatabase(options.dataDir);
  const clock = options.clock ?? systemClock;
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, options.dataDir, clock);
  // 工厂内完成设置初始化：先于 host 初始化与队列恢复，新消息绑定与 Pi 注册都读同一事实。
  const textChannel = options.text ? await options.text.factory(db) : undefined;
  const channel = options.media?.factory(db, blobs);
  if (options.providerConnections) {
    // 无文本工厂的隔离装配也要先建设置行，连接初始化才能读取文本视图（真实装配在文本工厂内完成）。
    if (!options.text) initializeTextModelSettings(db, clock);
    initializeProviderConnections(db, options.importedSettings ?? [], clock);
  }
  const port = channel?.port;
  const catalog = channel?.catalog ?? options.catalog ?? (() => ({}));
  const retention = new MediaRetention(db, blobs, clock, mediaRetentionDays(process.env.FRAME_MEDIA_RETENTION_DAYS));
  const production = new ProductionService(db, clock, hub, catalog, blobs, options.media?.crash, Boolean(port));
  let wakeConversation: ((conversationId: string) => void) | null = null;
  const worker = port ? new ProductionWorker(db, clock, hub, blobs, port, {
    ...(options.media?.pollMs !== undefined ? { pollMs: options.media.pollMs } : {}),
    ...(options.media?.leaseMs !== undefined ? { leaseMs: options.media.leaseMs } : {}),
    ...(options.media?.crash ? { crash: options.media.crash } : {}),
    onContinuationEnqueued: conversationId => wakeConversation?.(conversationId),
  }) : undefined;
  const skillsRoot = options.skillsRoot;
  const skillPackages = new SkillPackages(options.dataDir, skillsRoot, options.creative?.runner);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({ dataDir: options.dataDir, skillsRoot, skillPackages, ...options.host,
    ...(options.creative ? { creativeRunner: options.creative.runner } : {}),
    ...(textChannel ? { textVersions: textChannel.resolve } : {}) });
  await host.init();
  options.onHostReady?.(host);

  // 素材/资讯工具总是装配：未启用时如实 CAPABILITY_UNAVAILABLE，不隐藏工具。
  const edits = new EditService(db, clock, hub, production, options.transcribe, host.judgeEdit.bind(host));
  const businessTools = new BusinessTools(db, clock, catalog, options.crashPoint, blobs, {
    workRoot: path.join(options.dataDir, "material-work"),
    // Pixabay 服务条款要求缓存 API 响应 24h；缓存放在数据目录，不进用户媒体库。
    cacheRoot: options.materials?.cacheRoot ?? path.join(options.dataDir, "stock-cache"),
    ...(options.materials?.stockFetch ? { stockFetch: options.materials.stockFetch } : {}),
  }, production, options.creative ? { runner: options.creative.runner, workspace: editingWorkspace } : undefined, channel?.requireSpeechConfirmation ?? false, channel?.flowClient, edits);
  // §11.7 来源6/7：作品明确后把已发送选材原字节准备到该作品输入位置；与 BusinessTools 同一 runner/blobs 边界。
  const prepareLibraryInputs = options.creative
    ? (ownerId: string, conversationId: string, workId: string) =>
        ensureLibraryInputs(db, blobs, clock, { runner: options.creative!.runner, workspace: editingWorkspace }, ownerId, conversationId, workId)
    : undefined;
  // 媒体型号只在保存供应商配置时变化。生产端口仍按请求的冻结绑定解析。
  let modelView = channel?.models() ?? [];
  const refreshMediaModels = () => { modelView = channel?.models() ?? []; };
  const registry = new ConversationRunnerRegistry({
    db, clock, hub, host, blobs,
    ...(channel ? { mediaModels: () => modelView } : {}),
    productionAvailable: Boolean(port),
    // 离线装配保留 Skill 间接读取；隔离创作环境用原生 read，不注入 read_skill_file。
    toolFactory: holder => buildAgentTools(holder, businessTools, { blobs },
      options.creative ? undefined : { root: skillsRoot, directories: () => skillPackages.resources().skills.map(skill => skill.baseDir) },
      prepareLibraryInputs ? { ensure: prepareLibraryInputs } : undefined),
    ...(businessTools.canUseOrderedCutPlan()
      ? { orderedCutToolsFactory: holder => buildOrderedCutDomainTools(holder, businessTools) }
      : {}),
    ...(options.creative ? { creativeSkills: () => skillPackages.resources().skills.map(skill => ({ id: skill.name, directory: skill.baseDir })) } : {}),
    ...(prepareLibraryInputs ? { prepareLibraryInputs } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.transientRetry ? { transientRetry: options.transientRetry } : {}),
    ...(options.diagnosticLog ? { diagnosticLog: options.diagnosticLog } : {}),
    ...(options.crashPoint ? { crashPoint: options.crashPoint } : {}),
  });

  const service = new AgentService({
    ...(options.materials?.stockFetch ? { stockFetch: options.materials.stockFetch } : {}),
    ...(options.creative ? { runnerReachable: () => options.creative!.runner.reachable() } : {}),
    ...(options.diagnosticLog ? { diagnosticLog: options.diagnosticLog } : {}),
    providerConnections: options.providerConnections ?? false,
    importedSettings: options.importedSettings ?? [], retention,
    db, clock, hub, host, blobs, registry, edits,
    catalog,
    models: options.models,
    defaultTextBinding: textChannel?.defaultBinding
      ?? (() => options.models.find(model => model.kind === "text" && model.availability === "configured" && model.binding.modelId === options.defaultModelId)?.binding ?? null),
    ...(textChannel ? { textModels: textChannel.models } : {}),
    ...(options.text?.directoryFetch ? { chatDirectoryFetch: options.text.directoryFetch } : {}),
    ...(channel ? { mediaModels: () => modelView, refreshMediaModels } : {}),
    ...(channel?.flowClient ? { flowClient: channel.flowClient } : {}),
    skills: () => skillPackages.summaries(),
    skillPackages,
    displayName: options.displayName ?? "本地创作者",
    crashPoint: options.crashPoint,
    ...(production ? { production } : {}),
  });
  const bills=new BillingStatements(db,clock,hub,process.env.FRAME_BILLING_STATEMENT_SOURCE ?? path.join(options.dataDir,"billing-statements.ndjson"));
  wakeConversation = conversationId => registry.kick(conversationId);
  service.recover();
  for (const conversationId of reconcileDirectorContinuations(db, clock)) {
    registry.kick(conversationId);
  }
  service.startBackground();
  edits.start();
  if (worker && options.media?.autoStart !== false) {
    production.on("work", () => worker.poke());
    worker.start();bills.start();
  }

  return { service, host, database: db, retention, registry, ...(production ? { production } : {}), ...(worker ? { worker } : {}),
    close: async () => { await bills.close(); await edits.close(); await worker?.close(); await service.close(); await port?.close?.(); if (db.open) db.close(); },
  };
}
