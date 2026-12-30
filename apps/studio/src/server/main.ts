import { connectedTextModels, connectedMediaPool } from "./agent/provider-connections.js";
import { access } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import { createAgentRuntime } from "./agent/assembly.js";
import { buildFrameApp } from "./agent/app.js";
import {
  defaultTextBindingOf, initializeTextModelSettings, textRegistrationOf, } from "./agent/text-model-settings.js";
import { ArkMediaPort, RealMediaGateway } from "./agent/ark-media.js";
import { MiniMaxSpeechPort } from "./agent/minimax-speech.js";
import { MiniMaxVideoPort } from "./agent/minimax-video.js";
import { WanVideoPort } from "./agent/wan-video.js";
import { COLAB_EXECUTOR_RELATIVE_PATH, ColabLtxVideoPort } from "./agent/colab-ltx-video.js";
import { FlowBrowserUdsClient, FlowMediaPort } from "./agent/flow-browser-media.js";
import { flowBrowserSocketPath } from "./agent/media-config.js";
import { localRenderAvailability, LocalRenderPort } from "./agent/local-render.js";
import {
  initializeArkVideoSettings,
  readLegacyArkConfig, resolveArkBinding,
} from "./agent/ark-video-settings.js";
import {
  resolveMinimaxSpeechBinding, resolveMinimaxVideoBinding,
  resolveImageBinding, resolveOpenAISpeechBinding, resolveWanVideoBinding, resolveColabVideoBinding,
  resolveFlowVideoBinding, resolveFlowMusicBinding,
} from "./agent/additional-media-settings.js";
import { ImageGenerationPort } from "./agent/image-generation.js";
import { OpenAISpeechPort } from "./agent/openai-speech.js";
import { EdgeSpeechPort, isEdgeSpeechBinding } from "./agent/edge-speech.js";
import { CreativeRunner } from "./agent/creative-runner.js";
import { sweepAttemptFiles } from "./agent/media-port-support.js";
import { scheduleHistoryTrim } from "./agent/history-trim.js";
import { validatorFor } from "./agent/validate.js";
import type { ImportedSettings } from "../shared/agent/generated/contracts.js";
import { systemClock } from "./agent/util.js";
import type { AgentDatabase } from "./agent/db.js";
import type { ProductionBlobs } from "./agent/production-blobs.js";
import { readStudioAuthEnvironment } from "./auth.js";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

// Pi 的网络依赖会替换 Node 启动时的 dispatcher，因此在全部导入后应用环境代理。
// 未配置 HTTP(S) 代理时保持直连，由宿主 VPN/路由分流；NO_PROXY 交给 Undici。
if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy) {
  setGlobalDispatcher(new EnvHttpProxyAgent());
}

const repositoryRoot = await findRepositoryRoot(process.cwd());
const development = process.env.STUDIO_DEV === "1";
if (!development && !process.env.FRAME_CREDENTIAL_SECRET) throw new Error("生产工作台需要配置 FRAME_CREDENTIAL_SECRET。");
const port = Number(process.env.STUDIO_PORT ?? (development ? 4318 : 4317));
const defaultUiPort = development ? Number(process.env.STUDIO_WEB_PORT ?? 4317) : port;
const host = process.env.STUDIO_HOST ?? "127.0.0.1";
const workspaceRoot = path.resolve(process.env.VIDEO_FACTORY_WORKSPACE ?? path.join(repositoryRoot, "workspace/factory"));
const auth = readStudioAuthEnvironment(process.env, { required: !development, secureCookie: !development });
// 文本连接由网页设置管理（SQLite）；旧 AGENT_TEXT_CONFIG_FILE 导入已随旧供应商退役移除，
// 不再读取该文件。不扫描个人 Pi 目录或旧项目凭据。
const agentDataDir = process.env.AGENT_DATA_DIR ?? path.join(workspaceRoot, "agent");
const importedFile = path.join(agentDataDir, "imported-settings.json");
const imported: unknown = existsSync(importedFile) ? JSON.parse(readFileSync(importedFile, "utf8")) : [];
if (!validatorFor("ImportedSettings")(imported).ok) throw new Error("导入配置文件格式不符合 ImportedSettings 契约。");
// 供应商端口按已受理的不可变绑定路由；当前能力来自统一连接投影。
// 旧 JSON 仅在统一设置尚未建立时作受控导入源，凭据读取仍须显式授权与精确历史匹配。
const legacyConfigFile = process.env.AGENT_MEDIA_CONFIG_FILE?.trim() || undefined;
const legacyAuthorized = process.env.AGENT_MEDIA_CREDENTIALS_AUTHORIZED === "1";
const render = await localRenderAvailability();
const workRoot = path.join(agentDataDir, "media-work");
// 隔离创作环境（原生创作工具与 code_project 执行）经宿主 UDS 入口装配；未提供时相关工具如实不可用。
const creativeSocket = process.env.AGENT_CREATIVE_RUNNER_SOCKET?.trim();
const creativeRunner = creativeSocket ? new CreativeRunner({ socketPath: creativeSocket }) : undefined;
const flowBrowserSocket = flowBrowserSocketPath();
console.log(`[frame] 媒体通道：视频 Ark Seedance/MiniMax/万相/Google Colab(LTX-2.5)/Google Flow，音乐 Google Flow Music，图片 OpenAI/火山 Seedream，配音 OpenAI/MiniMax（当前能力由统一连接选择）；旧配置${legacyConfigFile ? "已指定，是否导入由数据库资格和凭据授权决定" : "未提供"}；本地拼接${render.available ? `可用${render.aacAvailable ? "" : "（无声；缺少 AAC 编码器，有声拼接未启用）"}` : `不可用：${render.reason}`}；隔离创作环境${creativeSocket ? `已接入（${creativeSocket}）` : "未装配（code_project 与原生创作工具不可用）"}；Flow 云端浏览器侧车${flowBrowserSocket ? `已接入（${flowBrowserSocket}）` : "未配置（非 Flow 部署照常运行）"}`);
const runtime = await createAgentRuntime({
  dataDir: agentDataDir,
  providerConnections: true,
  importedSettings: imported as ImportedSettings,
  skillsRoot: path.join(repositoryRoot, "apps/studio/skills"),
  diagnosticLog: line => console.info(line),
  ...(creativeRunner ? { creative: { runner: creativeRunner } } : {}),
  host: {}, models: [], defaultModelId: "unconfigured",
  text: {
    // 初始化先于 host 与队列恢复；执行版本由统一连接保存投影生成，启动不再读取旧文本配置文件。
    factory: async (db: AgentDatabase) => {
      initializeTextModelSettings(db, systemClock);
      return {
        models: () => connectedTextModels(db),
        defaultBinding: () => defaultTextBindingOf(db),
        resolve: binding => textRegistrationOf(db, binding),
      };
    },
  },
  media: {
    factory: (db: AgentDatabase, blobs: ProductionBlobs) => {
      const legacy = legacyConfigFile ? readLegacyArkConfig(db, legacyConfigFile, legacyAuthorized) : undefined;
      initializeArkVideoSettings(db, { clock: systemClock, ...(legacy ? { legacy } : {}) });
      // B1/B2/M2：图片/配音走 OpenAI 或 MiniMax 通道，视频按 Ark/MiniMax/万相冻结绑定路由；
      // 全部通道由统一连接保存投影 additional_media/ark 版本，网关不做“否则就是 Ark”的默认分支。
      const arkPort = new ArkMediaPort(db, blobs, systemClock, { resolve: binding => resolveArkBinding(db, binding), workRoot });
      const imagePort = new ImageGenerationPort(db, blobs, systemClock, { resolve: binding => resolveImageBinding(db, binding), workRoot });
      const openaiSpeechPort = new OpenAISpeechPort(db, blobs, systemClock, { resolve: binding => resolveOpenAISpeechBinding(db, binding), workRoot });
      const minimaxSpeechPort = new MiniMaxSpeechPort(db, blobs, systemClock, { resolve: binding => resolveMinimaxSpeechBinding(db, binding), workRoot });
      const minimaxVideoPort = new MiniMaxVideoPort(db, blobs, systemClock, { resolve: binding => resolveMinimaxVideoBinding(db, binding), workRoot });
      const wanVideoPort = new WanVideoPort(db, blobs, systemClock, { resolve: binding => resolveWanVideoBinding(db, binding), workRoot });
      const colabVideoPort = new ColabLtxVideoPort(db, blobs, systemClock, {
        resolve: binding => resolveColabVideoBinding(db, binding),
        workRoot,
        stateDir: path.join(agentDataDir, "colab-ltx-state"),
        executorScriptPath: path.join(repositoryRoot, COLAB_EXECUTOR_RELATIVE_PATH),
      });
      const edgeSpeechPort = new EdgeSpeechPort(db, blobs, systemClock, { workRoot });
      const flowClient = flowBrowserSocket ? new FlowBrowserUdsClient({ socketPath: flowBrowserSocket }) : undefined;
      const flowPort = flowClient
        ? new FlowMediaPort(db, blobs, systemClock, {
          client: flowClient,
          resolveVideo: binding => resolveFlowVideoBinding(db, binding),
          resolveMusic: binding => resolveFlowMusicBinding(db, binding),
          workRoot,
        })
        : undefined;
      return {
        requireSpeechConfirmation: true,
        ...(flowClient ? { flowClient } : {}),
        port: new RealMediaGateway(
          new LocalRenderPort(db, blobs, systemClock, { workRoot }, creativeRunner),
          {
            resolveProviderPort: binding => {
              switch (binding.providerId) {
                case "edge-tts": return isEdgeSpeechBinding(binding) ? edgeSpeechPort : null;
                case "openai":
                  if (resolveImageBinding(db, binding)) return imagePort;
                  if (resolveOpenAISpeechBinding(db, binding)) return openaiSpeechPort;
                  return null;
                case "minimax":
                  if (resolveMinimaxSpeechBinding(db, binding)) return minimaxSpeechPort;
                  if (resolveMinimaxVideoBinding(db, binding)) return minimaxVideoPort;
                  return null;
                case "wan": return resolveWanVideoBinding(db, binding) ? wanVideoPort : null;
                case "colab": return resolveColabVideoBinding(db, binding) ? colabVideoPort : null;
                case "flow-browser":
                  return (resolveFlowVideoBinding(db, binding) || resolveFlowMusicBinding(db, binding)) ? (flowPort ?? null) : null;
                case "ark":
                  if (resolveImageBinding(db, binding)) return imagePort;
                  if (resolveArkBinding(db, binding)) return arkPort;
                  return null;
                default:
                  return resolveArkBinding(db, binding) ? arkPort : null;
              }
            },
            clock: systemClock,
            closeables: [colabVideoPort],
          },
        ),
        catalog: () => connectedMediaPool(db, render).catalog,
        models: () => connectedMediaPool(db, render).models,
      };
    },
  },
});
const app = buildFrameApp({ logger: true, ...(auth ? { auth } : {}),
  agent: {
    service: runtime.service, resolveOwner: () => "local-owner", localOwnerOnly: !auth,
    requireDraftSendVersion: () => !development,
    uiOrigin: process.env.AGENT_UI_ORIGIN ?? `http://127.0.0.1:${defaultUiPort}`,
  },
});
// 审计第三阶段：定期裁剪事件与回执，防止 agent.db 无界增长（规则见 history-trim.ts）。
// 定时任务清理钩子必须先于 runtime.close 注册，避免关库瞬间后台定时器再触已关闭句柄。
const stopHistoryTrim = scheduleHistoryTrim(runtime.database, {
  info: message => app.log.info(message),
  warn: message => app.log.warn(message),
});
app.addHook("onClose", async () => stopHistoryTrim());
// 未入库草稿媒体（崩溃遗留的 tmp-* 与无行引用的 digest 文件）按天龄清扫。
const draftBlobs = runtime.production?.blobs;
const sweepDraftBlobs = () => {
  const owners = runtime.database.prepare("SELECT DISTINCT owner_id FROM production_blobs WHERE purged_at IS NULL").pluck().all() as string[];
  void Promise.all([draftBlobs!.sweepOrphans(), draftBlobs!.sweepStaging(), sweepAttemptFiles(runtime.database, workRoot),
    sweepAttemptFiles(runtime.database, path.join(agentDataDir, "material-work"))]).then(([result]) => {
    for (const owner of owners) {
      const archived = runtime.retention.sweepUnpinnedDraftBlobs(owner);
      if (archived.freedFiles) app.log.info(`过期草稿归档 ${archived.freedFiles} 个，释放 ${archived.freedBytes} 字节。`);
    }
    if (result.files > 0) app.log.info(`草稿媒体清扫：删除未入库文件 ${result.files} 个，释放 ${(result.bytes / 1048576).toFixed(1)} MiB。`);
  }).catch(error => app.log.warn(`草稿媒体清扫失败：${error instanceof Error ? error.message : String(error)}`));
};
if (draftBlobs) {
  const firstSweep = setTimeout(sweepDraftBlobs, 60_000);
  firstSweep.unref();
  const draftSweepTimer = setInterval(sweepDraftBlobs, 24 * 60 * 60 * 1000);
  draftSweepTimer.unref();
  app.addHook("onClose", () => { clearTimeout(firstSweep); clearInterval(draftSweepTimer); });
}
app.addHook("onClose", runtime.close);
const distDir = path.join(repositoryRoot, "apps/studio/dist/client");
if (existsSync(distDir)) {
  const assetsPrefix = path.join(distDir, "assets") + path.sep;
  await app.register(fastifyStatic, {
    root: distDir,
    wildcard: false,
    preCompressed: true,
    setHeaders: (reply, filePath) => {
      if (filePath.startsWith(assetsPrefix)) {
        reply.header("Cache-Control", "public, max-age=31536000, immutable");
      }
    },
  });
  app.setNotFoundHandler((request, reply) => {
    if (request.method !== "GET" || request.url.startsWith("/api/")) return reply.code(404).send({ error: "未找到资源。" });
    return reply.sendFile("index.html");
  });
}
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  void app.close().catch(() => { process.exitCode = 1; app.log.error("Frame shutdown failed."); });
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
await app.listen({ port, host });

async function findRepositoryRoot(start: string): Promise<string> {
  let current = path.resolve(start);
  while (true) {
    try { await access(path.join(current, "apps/studio/package.json")); return current; }
    catch {
      const parent = path.dirname(current);
      if (parent === current) throw new Error(`Could not locate the Frame repository above '${start}'.`);
      current = parent;
    }
  }
}
