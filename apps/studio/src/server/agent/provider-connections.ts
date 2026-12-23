import { providerAdapters, textBaseUrl } from "../../shared/agent/provider-capabilities.js";
import { probeAccountModels, readProviderDirectory } from "./provider-directory.js";
import type { Bootstrap, AvailableProviderModels, ConnectionModel, ImportedSettings, ModelBinding, ProviderConnection, ProviderConnectionSettings, RemoveProviderConnection, RemoveProviderConnectionReceipt, SaveProviderConnection, SaveProviderConnectionReceipt, TextModelIdentity } from "../../shared/agent/generated/contracts.js";
import { canonicalTextBaseUrl, normalizedTextIdentity, preserveTextBaseUrl, textIdentityKey, textModelConfigIssues } from "../../shared/agent/text-model-config.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { validatorFor } from "./validate.js";
import { canonicalJson, newAgentId, systemClock, type AgentClock } from "./util.js";
import { checkCommandReceipt, storeCommandReceipt } from "./conversation-store.js";
import { insertEvent } from "./event-log.js";
import { normalizeApiKey, normalizeBaseUrl, readTextModelView, textBindingOf, textModelsView, type StoredTextExecutionConfig, type TextExecutionConfig, type TextSettingsView } from "./text-model-settings.js";
import { directoryChatModels, findNativeTextModel, googleGeminiNativeBaseUrl, resolveTextModelIdentity, resolveThinkingLevel, textModelCapability, thinkingCapabilityOf } from "./text-model.js";
import { readArkVideoCurrent, arkVideoCatalog, arkVideoModelView } from "./ark-video-settings.js";
import {
  arkVideoCatalogEntry, arkVideoModelEntry, arkVideoUnavailableReason,
  DEFAULT_ARK_VIDEO_PROFILE, mediaBinding, MINIMAX_SPEECH_MODEL_IDS, MINIMAX_VIDEO_MODEL_IDS, WAN_VIDEO_MODEL_IDS, COLAB_VIDEO_MODEL_IDS, FLOW_VIDEO_MODEL_IDS, FLOW_MUSIC_MODEL_IDS, minimaxSpeechCatalogEntry, minimaxSpeechModelView,
  isWanMediaBaseUrl, isColabBaseUrl, isFlowBrowserBaseUrl, flowBrowserSocketPath, flowConfigIssue, minimaxRegionOf, minimaxSpeechBinding, minimaxSpeechProfile, minimaxVideoBinding, minimaxVideoProfile, imageBinding, openaiImageProfile, seedreamImageProfile,
  openaiSpeechBinding, openaiSpeechProfile, OPENAI_IMAGE_MODEL_IDS, OPENAI_SPEECH_MODEL_IDS, wanVideoBinding, wanVideoProfile, colabConfigIssue, colabVideoBinding, colabVideoProfile, colabVideoCatalogEntry, colabVideoModelView,
  flowVideoBinding, flowVideoProfile, flowMusicBinding, flowMusicProfile,
  type MiniMaxSpeechProfile, type MiniMaxVideoProfile, type ImageProfile, type OpenAISpeechProfile, type WanVideoProfile, type ColabVideoProfile, type FlowVideoProfile, type FlowMusicProfile, type LocalRenderFacts,
} from "./media-config.js";
import {
  ADDITIONAL_MEDIA_CHANNEL_KIND, additionalChannelCatalogEntry, additionalChannelModelView, additionalMediaCatalog, additionalMediaModelViews,
  insertAdditionalMediaVersion, readAdditionalMediaCurrent, type AdditionalMediaChannel,
} from "./additional-media-settings.js";
import { captureEdgeTtsConfig, clearEdgeTtsDefaultIfSet, readEdgeTtsExplicitDefault } from "./free-service-settings.js";
import { EDGE_SPEECH_BINDING, edgeSpeechCatalogEntry, edgeSpeechModelView } from "./edge-speech.js";
import type { QuoteCatalog } from "./artifact-store.js";

// 连接保存当前地址与凭据；执行表仅保存不可变快照，已受理请求继续解析原版本。
// credentialConfigured 是 apiKey 的派生只读投影，读取时重算，兼容不含该字段的历史行。
export function readProviderConnections(db: AgentDatabase, includeTextCapabilities = false): ProviderConnectionSettings {
  const row = db.prepare("SELECT revision FROM provider_connection_settings WHERE id=1").get() as { revision: number };
  const flowReady = flowBrowserSocketPath() !== null;
  const connections = (db.prepare("SELECT json_set(configuration_json,'$.apiKey',frame_open(json_extract(configuration_json,'$.apiKey'))) AS configuration_json FROM provider_connections ORDER BY rowid").all() as { configuration_json: string }[])
    .map(item => {
      const connection = JSON.parse(item.configuration_json) as ProviderConnection;
      return {
        ...connection,
        credentialConfigured: connection.protocol === "flow-browser" ? flowReady : connection.apiKey != null,
      };
    });
  const executions = connections.some(connection => connection.models.some(model => model.kind === "text"))
    ? currentTextExecutions(db) : null;
  return { revision: row.revision, connections, modelStatuses: connections.flatMap(connection => connection.models.map(model => {
    const frozen = model.kind === "text" ? executions?.get(model.id) : undefined;
    const identity = model.kind === "text" ? resolveTextModelIdentity(connection, model, frozen) : undefined;
    const unavailableReason = modelUnavailableReason(connection, model, identity);
    const status = { modelEntryId: model.id, unavailableReason, thinking: null };
    if (!identity) return status;
    if (!includeTextCapabilities) return { ...status, thinking: thinkingCapabilityOf(nativeModel(identity)) };
    const capability = textModelCapability(identity);
    const execution = unavailableReason === null ? frozen : undefined;
    return {
      ...status, thinking: capability.thinking, textCapability: capability,
      textExecution: execution ? {
        contextWindowTokens: execution.contextWindowTokens,
        maxOutputTokens: execution.maxOutputTokens,
        thinkingLevel: execution.thinkingLevel ?? "off",
      } : null,
    };
  })) };
}

function currentTextExecutions(db: AgentDatabase): Map<string, StoredTextExecutionConfig> {
  const rows = stmt(db, `SELECT e.id, v.configuration_json FROM text_model_entries e
    JOIN text_model_versions v ON v.configuration_revision_id=e.current_configuration_revision_id`)
    .all() as { id: string; configuration_json: string }[];
  return new Map(rows.map(row => [row.id, JSON.parse(row.configuration_json) as StoredTextExecutionConfig]));
}

// 配置保存和只读能力状态共用协议地址规则；端口只追加自己的正式路径。
function providerEndpointReason(protocol: ProviderConnection["protocol"], baseUrl: string): string | null {
  if (protocol === "minimax" && minimaxRegionOf(baseUrl) === null) {
    return "MiniMax 接口地址应为中国站或国际站 API 根地址，例如 https://api.minimax.cn；不要附加 /v1 或完整端点。";
  }
  if (protocol === "wan" && !isWanMediaBaseUrl(baseUrl)) {
    return "万相接口地址应为工作空间媒体 API 根地址，例如 https://工作空间.cn-beijing.maas.aliyuncs.com；不要附加 /v1 或完整端点。";
  }
  if (protocol === "colab" && !isColabBaseUrl(baseUrl)) {
    return "Google Colab 接口地址应固定为 https://colab.research.google.com。";
  }
  if (protocol === "flow-browser" && !isFlowBrowserBaseUrl(baseUrl)) {
    return "Google Flow 云端浏览器地址应为官方主页 https://flow.google.com 或 https://www.flowmusic.app。";
  }
  return null;
}

function sameTextIdentity(old: ProviderConnection, previous: ConnectionModel, connection: ProviderConnection, model: ConnectionModel): boolean {
  return previous.kind === "text"
    && textIdentityKey(normalizedTextIdentity(old, previous)) === textIdentityKey(normalizedTextIdentity(connection, model));
}

function canPreserveUnavailableDefault(old: ProviderConnection, previous: ConnectionModel | undefined, connection: ProviderConnection, model: ConnectionModel, frozen?: StoredTextExecutionConfig): boolean {
  return Boolean(previous?.isDefault && previous.enabled && old.enabled
    && sameTextIdentity(old, previous, connection, model)
    && previous.contextWindowTokens === model.contextWindowTokens && previous.maxOutputTokens === model.maxOutputTokens
    && (previous.thinkingLevel ?? "default") === (model.thinkingLevel ?? "default")
    && modelUnavailableReason(old, previous, resolveTextModelIdentity(old, previous, frozen)) !== null);
}

function nativeModel({ protocol, baseUrl, modelId }: TextModelIdentity) {
  return findNativeTextModel(providerAdapters[protocol].textApi, modelId, textBaseUrl(protocol, baseUrl));
}

export function readLocalTextModelCapability(input: unknown) {
  const validation = validatorFor("TextModelIdentity")(input);
  if (!validation.ok) throw new AgentError("INVALID_INPUT", validation.message);
  const identity = input as TextModelIdentity;
  const baseUrl = normalizeBaseUrl(identity.baseUrl, "text");
  const modelId = identity.modelId.trim();
  if (!modelId) throw new AgentError("INVALID_INPUT", "型号 ID 不能为空。");
  const capability = textModelCapability({ ...identity, baseUrl, modelId });
  return { ...capability, unavailableReason: providerEndpointReason(identity.protocol, baseUrl) ?? capability.unavailableReason };
}

function modelUnavailableReason(connection: ProviderConnection, model: ConnectionModel, identity?: TextModelIdentity): string | null {
  if (!connection.enabled) return "连接已停用";
  if (!model.enabled) return "型号已停用";
  if (connection.protocol !== "flow-browser" && !connection.apiKey) return "尚未配置 API Key";
  const baseUrl = identity?.baseUrl ?? model.baseUrl ?? connection.baseUrl;
  const endpointReason = providerEndpointReason(connection.protocol, baseUrl);
  if (endpointReason) return endpointReason;
  if (model.kind === "video") {
    // OpenAI 视频服务已官方停用，不为 /models 残留名称接入；视频按协议分发到已适配供应商。
    if (connection.protocol === "openai") return "OpenAI 连接不承载视频；视频保留原供应商连接。";
    if (connection.protocol === "ark") {
      return model.modelId === DEFAULT_ARK_VIDEO_PROFILE.modelId && baseUrl === DEFAULT_ARK_VIDEO_PROFILE.baseUrl
        ? null : "已登记；此型号的媒体执行参数与报价尚未接入";
    }
    if (connection.protocol === "minimax") {
      return MINIMAX_VIDEO_MODEL_IDS.has(model.modelId) && minimaxVideoProfile(model.modelId, baseUrl) !== null
        ? null : "已登记；此型号的媒体执行参数与报价尚未接入";
    }
    if (connection.protocol === "wan") {
      return WAN_VIDEO_MODEL_IDS.has(model.modelId) && wanVideoProfile(model.modelId, baseUrl) !== null
        ? null : "已登记；此型号的媒体执行参数与报价尚未接入";
    }
    if (connection.protocol === "colab") {
      if (!COLAB_VIDEO_MODEL_IDS.has(model.modelId)) return "已登记；此 Colab 视频型号尚未接入执行配置";
      return colabConfigIssue() ?? (colabVideoProfile(model.modelId, baseUrl) !== null
        ? null : "已登记；此 Colab 视频型号尚未接入执行配置");
    }
    if (connection.protocol === "flow-browser") {
      if (!FLOW_VIDEO_MODEL_IDS.has(model.modelId)) return "已登记；此 Flow 视频型号尚未接入执行配置";
      return flowConfigIssue() ?? (flowVideoProfile(model.modelId, baseUrl) !== null
        ? null : "已登记；此 Flow 视频型号尚未接入执行配置");
    }
    // 历史兼容协议连接只读：其视频型号不再接入新执行。
    return "已登记；此型号的媒体执行参数与报价尚未接入";
  }
  if (model.kind === "music") {
    if (connection.protocol !== "flow-browser") return "音乐型号仅支持配置在 Google Flow 云端浏览器连接。";
    if (!FLOW_MUSIC_MODEL_IDS.has(model.modelId)) return "已登记；此 Flow 音乐型号尚未接入执行配置";
    return flowConfigIssue() ?? (flowMusicProfile(model.modelId, baseUrl) !== null
      ? null : "已登记；此 Flow 音乐型号尚未接入执行配置");
  }
  if (model.kind === "image" && connection.protocol === "ark") {
    return seedreamImageProfile(model.modelId, baseUrl) ? null : "此火山图片型号或接口地址尚未接入。";
  }
  if (model.kind === "speech" && connection.protocol === "minimax") {
    // MiniMax 配音只接已核实的 2.8 系列与已核实站点；两地域 Key 不是通用 Key。
    return MINIMAX_SPEECH_MODEL_IDS.has(model.modelId) && minimaxSpeechProfile(model.modelId, baseUrl) !== null
      ? null : "已登记；此配音型号的媒体执行参数与报价尚未接入";
  }
  if (model.kind === "text") {
    const resolved = identity ?? resolveTextModelIdentity(connection, model);
    const known = nativeModel(resolved);
    if (!providerAdapters[connection.protocol].textApi) return "此连接没有文本适配器";
    if (connection.protocol === "openai" && !known) return "此型号在当前 Pi 目录中没有精确能力，暂不支持";
    if (!model.contextWindowTokens || !model.maxOutputTokens) return "请填写型号的上下文窗口和最大输出";
    // 没有匹配的历史快照时，规范化旧地址不能把超限条目直接带入执行。
    if (resolved.baseUrl !== (model.baseUrl ?? connection.baseUrl)) {
      const issue = Object.values(textModelConfigIssues(model, textModelCapability(resolved)))[0];
      if (issue) return issue;
    }
    const capability = thinkingCapabilityOf(known);
    const level = resolveThinkingLevel(known, model.thinkingLevel);
    if (capability && !capability.levels.includes(level)) return `型号不支持“${level}”推理档位；请改回默认或选择支持的档位。`;
    return null;
  }
  if (connection.protocol !== "openai") {
    const kindLabel = model.kind === "image" ? "图片" : "配音";
    return `${kindLabel}型号不能配置在此连接。`;
  }
  // 图片/配音执行按冻结型号集合判定（B1）；未知新型号可登记为备选，不冒充可执行当前型号。
  if (model.kind === "image") {
    return OPENAI_IMAGE_MODEL_IDS.has(model.modelId) ? null : "已登记；此图片型号的媒体执行参数与报价尚未接入";
  }
  return OPENAI_SPEECH_MODEL_IDS.has(model.modelId) ? null : "已登记；此配音型号的媒体执行参数与报价尚未接入";
}

export function connectedTextModels(db: AgentDatabase) {
  const view = readProviderConnections(db);
  const enabled = new Set(view.modelStatuses.filter(item => item.unavailableReason === null).map(item => item.modelEntryId));
  const ids = readTextModelView(db).entries.filter(item => enabled.has(item.entry.id)).map(item => item.version.configuration_revision_id);
  return textModelsView(db).filter(model => ids.includes(model.binding.configurationRevisionId));
}

// 只允许已适配的官方账号目录。型号专用地址、网关或消息正文都不能提供目录入口。
function chatProvider({ protocol, baseUrl }: Pick<ProviderConnection, "protocol" | "baseUrl">) {
  if (!providerAdapters[protocol].accountDirectory) return null;
  if (protocol === "openai" && baseUrl === "https://api.openai.com/v1") return "openai";
  if (protocol === "anthropic-messages" && baseUrl === "https://api.anthropic.com") return "anthropic";
  if (protocol === "openai-chat-completions") {
    if (baseUrl === "https://api.deepseek.com") return "deepseek";
    const native = googleGeminiNativeBaseUrl(baseUrl);
    if (native && baseUrl === native + "/openai") return "google";
  }
  return null;
}

export function chatDirectoryConnection(db: AgentDatabase, providers: Set<string>, connectionId?: string) {
  const rows = db.prepare(`SELECT id, json_extract(configuration_json,'$.protocol') AS protocol,
    json_extract(configuration_json,'$.baseUrl') AS baseUrl FROM provider_connections
    WHERE json_extract(configuration_json,'$.enabled')=1 AND json_extract(configuration_json,'$.apiKey') IS NOT NULL`)
    .all() as Pick<ProviderConnection, "id" | "protocol" | "baseUrl">[];
  const matches = rows.filter(row => (!connectionId || connectionId === row.id) && providers.has(chatProvider(row) ?? ""));
  if (matches.length > 1) throw new AgentError("INVALID_INPUT", "有多个匹配的官方连接，无法确定使用哪个账号。请指定已启用的完整型号或恢复默认。");
  if (!matches.length) return null;
  const config = db.prepare(`SELECT json_set(configuration_json,'$.apiKey',frame_open(json_extract(configuration_json,'$.apiKey')))
    FROM provider_connections WHERE id=?`).pluck().get(matches[0]!.id) as string;
  const connection = JSON.parse(config) as ProviderConnection;
  return connection.apiKey ? { connection, provider: chatProvider(connection) } : null;
}

// 修订和权限一致时只按主键检查本会话的执行版本，历史快照不能代替当前连接授权。
export function reuseChatBinding(db: AgentDatabase, connectionId: string, modelId: string, revisionId: string): ModelBinding | null {
  const row = stmt(db, `SELECT v.binding_json, json_extract(c.configuration_json,'$.protocol') AS protocol,
    json_extract(c.configuration_json,'$.baseUrl') AS baseUrl
    FROM provider_connections c JOIN text_model_versions v ON v.configuration_revision_id=?
    WHERE c.id=? AND json_extract(c.configuration_json,'$.enabled')=1 AND v.binding_format=2
      AND json_extract(v.configuration_json,'$.modelId')=?
      AND json_extract(v.configuration_json,'$.baseUrl')=json_extract(c.configuration_json,'$.baseUrl')
      AND frame_open(v.api_key)=frame_open(json_extract(c.configuration_json,'$.apiKey'))`)
    .get(revisionId, connectionId, modelId) as (Pick<ProviderConnection, "protocol" | "baseUrl"> & { binding_json: string }) | undefined;
  if (!row) return null;
  const provider = chatProvider(row);
  if (!directoryChatModels.some(item => item.provider === provider && item.modelId === modelId)) return null;
  return JSON.parse(row.binding_json) as ModelBinding;
}

// 只签发不可变执行版本，不写备选条目、默认项或连接修订。调用方已核对本次账号目录和连接修订。
export function freezeChatBinding(db: AgentDatabase, connection: ProviderConnection, modelId: string, now: string): ModelBinding {
  const protocol = providerAdapters[connection.protocol].textApi;
  const model = findNativeTextModel(protocol, modelId, connection.baseUrl);
  if (!model || !protocol || !connection.enabled || !connection.apiKey || model.provider !== chatProvider(connection)
    || connection.models.some(item => item.kind === "text" && item.modelId === modelId)
    || !directoryChatModels.some(item => item.provider === model.provider && item.modelId === modelId)) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "该型号没有可用的文本执行配置，请换用已启用的文本模型或恢复默认。");
  }
  const execution: TextExecutionConfig = {
    protocol, baseUrl: connection.baseUrl, modelId: model.id, thinkingLevel: resolveThinkingLevel(model, "default"),
    contextWindowTokens: model.contextWindow, maxOutputTokens: model.maxTokens,
  };
  const previous = db.prepare(`SELECT binding_json FROM text_model_versions
    WHERE binding_format=2 AND configuration_json=? AND frame_open(api_key)=? LIMIT 1`)
    .pluck().get(canonicalJson(execution), connection.apiKey) as string | undefined;
  return previous ? JSON.parse(previous) as ModelBinding : insertTextVersion(db, execution, connection.apiKey, now);
}

export function connectedMediaEnabled(db: AgentDatabase, kind: "video" | "image" | "speech" | "music"): boolean {
  if (kind === "speech" && captureEdgeTtsConfig(db) !== null) return true;
  return readProviderConnections(db).connections.some(connection =>
    connection.models.some(model => model.kind === kind && modelUnavailableReason(connection, model) === null));
}

export interface ConnectedMediaPool {
  catalog: QuoteCatalog;
  models: Bootstrap["models"];
  defaultsByKind: Record<"image" | "video" | "speech" | "music", ModelBinding | null>;
}

// 多活媒体模型池投影（0.1.61）：同类别所有已启用且适配的连接×型号并列进入目录，最多一项标默认；
// 目录主键采用 ${kind}:${configurationRevisionId} 防止同型号双账号碰撞，免费配音启用时并入 speech 池。
export function connectedMediaPool(db: AgentDatabase, render: LocalRenderFacts): ConnectedMediaPool {
  const catalog: QuoteCatalog = { ...arkVideoCatalog(null, render) };
  const models: Bootstrap["models"] = [];
  const defaultsByKind: Record<"image" | "video" | "speech" | "music", ModelBinding | null> = {
    image: null,
    video: null,
    speech: null,
    music: null,
  };
  if (!render.probeAvailable) return { catalog, models, defaultsByKind };

  const unifiedConfigured = Boolean(db.prepare("SELECT 1 FROM provider_connection_settings WHERE id=1").get());
  let paidSpeechCount = 0;

  if (!unifiedConfigured) {
    const legacyArk = readArkVideoCurrent(db);
    if (legacyArk?.version.api_key) {
      const view = arkVideoModelView(legacyArk, render);
      view.isDefault = true;
      view.connectionName = "火山方舟";
      defaultsByKind.video = view.binding;
      const entry = arkVideoCatalog(legacyArk, render)[`video:${view.binding.modelId}`];
      if (entry) {
        const enriched = {
          ...entry,
          poolMeta: {
            kind: "video" as const,
            isDefault: true,
            connectionName: "火山方舟",
            modelName: view.name,
            ...(view.costSummary ? { costSummary: view.costSummary } : {}),
          },
        };
        catalog[`video:${view.binding.configurationRevisionId}`] = enriched;
        catalog[`video:${view.binding.modelId}`] = enriched;
      }
      models.push(view);
    }
    const extraCatalog = additionalMediaCatalog(db, true);
    for (const view of additionalMediaModelViews(db, true)) {
      const mediaKind = view.kind as "image" | "video" | "speech" | "music";
      view.isDefault = true;
      defaultsByKind[mediaKind] = view.binding;
      if (mediaKind === "speech") paidSpeechCount += 1;
      const entry = extraCatalog[`${mediaKind}:${view.binding.modelId}`];
      if (entry) {
        const enriched = {
          ...entry,
          poolMeta: {
            kind: mediaKind,
            isDefault: true,
            connectionName: view.connectionName ?? view.binding.providerId,
            modelName: view.name,
            ...(view.costSummary ? { costSummary: view.costSummary } : {}),
            ...(view.externalUnit ? { externalUnit: view.externalUnit } : {}),
            ...(view.defaultVoiceId ? { defaultVoiceId: view.defaultVoiceId } : {}),
          },
        };
        catalog[`${mediaKind}:${view.binding.configurationRevisionId}`] = enriched;
        catalog[`${mediaKind}:${view.binding.modelId}`] = enriched;
      }
      models.push(view);
    }
  } else {
    const connections = (
      db
        .prepare(
          `SELECT json_set(configuration_json,'$.apiKey',frame_open(json_extract(configuration_json,'$.apiKey'))) AS configuration_json
           FROM provider_connections
           WHERE json_extract(configuration_json,'$.enabled')=1
             AND (json_extract(configuration_json,'$.apiKey') IS NOT NULL
                  OR json_extract(configuration_json,'$.protocol')='flow-browser')
           ORDER BY rowid`,
        )
        .all() as { configuration_json: string }[]
    ).map(row => JSON.parse(row.configuration_json) as ProviderConnection);

    for (const connection of connections) {
      if (!connection.enabled || (connection.protocol !== "flow-browser" && !connection.apiKey)) continue;
      for (const model of connection.models) {
        if (model.kind === "text" || !model.enabled) continue;
        if (modelUnavailableReason(connection, model) !== null) continue;
        const mediaKind = model.kind;
        if (mediaKind === "video" && connection.protocol === "ark") {
          const profile = DEFAULT_ARK_VIDEO_PROFILE;
          const version = db
            .prepare(
              "SELECT binding_json FROM ark_video_configuration_versions WHERE profile_json=? AND frame_open(api_key) IS ? ORDER BY created_at DESC LIMIT 1",
            )
            .get(canonicalJson(profile), connection.apiKey) as { binding_json: string } | undefined;
          if (!version) continue;
          const binding = JSON.parse(version.binding_json) as ModelBinding;
          const view = arkVideoModelEntry(profile, binding, model.name, true, arkVideoUnavailableReason(true, render));
          view.isDefault = model.isDefault;
          view.connectionName = connection.name;
          view.features.push(model.isDefault ? "当前默认视频" : "可按本次选择");
          const entry = {
            ...arkVideoCatalogEntry(profile, binding),
            poolMeta: {
              kind: "video" as const,
              isDefault: model.isDefault,
              connectionName: connection.name,
              modelName: model.name,
              ...(view.costSummary ? { costSummary: view.costSummary } : {}),
            },
          };
          catalog[`video:${binding.configurationRevisionId}`] = entry;
          if (!catalog[`video:${binding.modelId}`] || model.isDefault) {
            catalog[`video:${binding.modelId}`] = entry;
          }
          if (model.isDefault) defaultsByKind.video = binding;
          models.push(view);
          continue;
        }
        const channel = additionalChannelOf(connection, model);
        if (!channel) continue;
        const baseUrl = model.baseUrl ?? connection.baseUrl;
        const profile =
          channel === "ark-image"
            ? seedreamImageProfile(model.modelId, baseUrl)
            : channel === "openai-image"
              ? openaiImageProfile(model.modelId, baseUrl)
              : mediaKind === "speech"
                ? channel === "minimax-speech"
                  ? minimaxSpeechProfile(model.modelId, baseUrl)
                  : openaiSpeechProfile(model.modelId, baseUrl)
                : channel === "minimax-video"
                  ? minimaxVideoProfile(model.modelId, baseUrl)
                  : channel === "colab-video"
                    ? colabVideoProfile(model.modelId, baseUrl)
                    : channel === "flow-video"
                      ? flowVideoProfile(model.modelId, baseUrl)
                      : channel === "flow-music"
                        ? flowMusicProfile(model.modelId, baseUrl)
                        : wanVideoProfile(model.modelId, baseUrl);
        if (!profile) continue;
        const storedKey = connection.protocol === "flow-browser" ? null : connection.apiKey;
        const version = db
          .prepare(
            "SELECT binding_json FROM additional_media_versions WHERE channel_id=? AND profile_json=? AND frame_open(api_key) IS ? ORDER BY created_at DESC LIMIT 1",
          )
          .get(channel, canonicalJson(profile), storedKey) as { binding_json: string } | undefined;
        if (!version) continue;
        const binding = JSON.parse(version.binding_json) as ModelBinding;
        const view = additionalChannelModelView(channel, profile, binding, model.name);
        view.isDefault = model.isDefault;
        view.connectionName = connection.name;
        const kindCn = mediaKind === "image" ? "图片" : mediaKind === "video" ? "视频" : mediaKind === "music" ? "音乐" : "配音";
        view.features.push(model.isDefault ? `当前默认${kindCn}` : "可按本次选择");
        const entry = {
          ...additionalChannelCatalogEntry(channel, profile, binding),
          poolMeta: {
            kind: mediaKind,
            isDefault: model.isDefault,
            connectionName: connection.name,
            modelName: model.name,
            ...(view.costSummary ? { costSummary: view.costSummary } : {}),
            ...(view.externalUnit ? { externalUnit: view.externalUnit } : {}),
            ...(view.defaultVoiceId ? { defaultVoiceId: view.defaultVoiceId } : {}),
          },
        };
        catalog[`${mediaKind}:${binding.configurationRevisionId}`] = entry;
        if (!catalog[`${mediaKind}:${binding.modelId}`] || model.isDefault) {
          catalog[`${mediaKind}:${binding.modelId}`] = entry;
        }
        if (mediaKind === "speech") paidSpeechCount += 1;
        if (model.isDefault) defaultsByKind[mediaKind] = binding;
        models.push(view);
      }
    }
  }

  const edge = captureEdgeTtsConfig(db);
  if (edge) {
    // 支持付费默认 / Edge 免费默认 / 无默认手动选三态闭环：显式 isDefault 优先，历史未显式设置时仅在无付费配音时作默认。
    const explicitEdgeDefault = readEdgeTtsExplicitDefault(db);
    const edgeIsDefault =
      defaultsByKind.speech === null &&
      (explicitEdgeDefault === true || (explicitEdgeDefault === undefined && paidSpeechCount === 0));
    const entry = edgeSpeechCatalogEntry(edge.voice, edgeIsDefault);
    catalog[`speech:${EDGE_SPEECH_BINDING.configurationRevisionId}`] = entry;
    catalog[`speech:${EDGE_SPEECH_BINDING.modelId}`] = entry;
    if (edgeIsDefault) defaultsByKind.speech = EDGE_SPEECH_BINDING;
    models.push(edgeSpeechModelView(edge.voice, edgeIsDefault));
  }

  return { catalog, models, defaultsByKind };
}

// MiniMax备选沿已有连接与不可变版本进入本次选择，不写当前默认或另造设置服务。
export function connectedSpeechChoices(db: AgentDatabase, probeAvailable: boolean): { catalog: QuoteCatalog; models: Bootstrap["models"] } {
  const catalog: QuoteCatalog = {};
  const models: Bootstrap["models"] = [];
  if (!probeAvailable) return { catalog, models };
  const connections = (db.prepare("SELECT json_set(configuration_json,'$.apiKey',frame_open(json_extract(configuration_json,'$.apiKey'))) AS configuration_json FROM provider_connections ORDER BY rowid").all() as { configuration_json: string }[])
    .map(row => JSON.parse(row.configuration_json) as ProviderConnection);
  for (const connection of connections) {
    if (connection.protocol !== "minimax" || !connection.enabled || !connection.apiKey) continue;
    for (const model of connection.models) {
      if (model.kind !== "speech" || !model.enabled) continue;
      const profile = minimaxSpeechProfile(model.modelId, model.baseUrl ?? connection.baseUrl);
      if (!profile) continue;
      const version = db.prepare("SELECT binding_json FROM additional_media_versions WHERE channel_id='minimax-speech' AND profile_json=? AND frame_open(api_key) IS ? ORDER BY created_at DESC LIMIT 1")
        .get(canonicalJson(profile), connection.apiKey) as { binding_json: string } | undefined;
      if (!version) continue;
      const binding = JSON.parse(version.binding_json) as ModelBinding;
      const key = `speech:${binding.modelId}`;
      // 目录键沿现有kind:model；当前默认优先，其余同型号沿连接顺序，不改变绑定匹配规则。
      if (catalog[key] && !model.isDefault) continue;
      catalog[key] = minimaxSpeechCatalogEntry(profile, binding);
      const entry = minimaxSpeechModelView(profile, binding, model.name);
      entry.features.push(model.isDefault ? "当前默认配音" : "可按本次选择");
      const index = models.findIndex(item => item.binding.modelId === binding.modelId);
      if (index < 0) models.push(entry); else models[index] = entry;
    }
  }
  return { catalog, models };
}

// Colab 视频备选沿已有连接与不可变版本进入本次选择（供选用 colab-ltx-video 技能或对话明确点名调用），不改全局默认视频厂商。
// SQL 限定只读取已启用且带凭据的 colab 连接行，不为列视频型号额外解密无关服务凭据。
export function connectedColabVideoChoices(db: AgentDatabase, probeAvailable: boolean): { catalog: QuoteCatalog; models: Bootstrap["models"] } {
  const catalog: QuoteCatalog = {};
  const models: Bootstrap["models"] = [];
  if (!probeAvailable) return { catalog, models };
  const connections = (
    db
      .prepare(
        `SELECT json_set(configuration_json,'$.apiKey',frame_open(json_extract(configuration_json,'$.apiKey'))) AS configuration_json
         FROM provider_connections
         WHERE json_extract(configuration_json,'$.protocol')='colab'
           AND json_extract(configuration_json,'$.enabled')=1
           AND json_extract(configuration_json,'$.apiKey') IS NOT NULL
         ORDER BY rowid`,
      )
      .all() as { configuration_json: string }[]
  ).map(row => JSON.parse(row.configuration_json) as ProviderConnection);
  for (const connection of connections) {
    if (connection.protocol !== "colab" || !connection.enabled || !connection.apiKey) continue;
    for (const model of connection.models) {
      if (model.kind !== "video" || !model.enabled) continue;
      const profile = colabVideoProfile(model.modelId, model.baseUrl ?? connection.baseUrl);
      if (!profile) continue;
      const version = db.prepare("SELECT binding_json FROM additional_media_versions WHERE channel_id='colab-video' AND profile_json=? AND frame_open(api_key) IS ? ORDER BY created_at DESC LIMIT 1")
        .get(canonicalJson(profile), connection.apiKey) as { binding_json: string } | undefined;
      if (!version) continue;
      const binding = JSON.parse(version.binding_json) as ModelBinding;
      const key = `video:${binding.modelId}`;
      if (catalog[key] && !model.isDefault) continue;
      catalog[key] = colabVideoCatalogEntry(profile, binding);
      const entry = colabVideoModelView(profile, binding, model.name);
      entry.features.push(model.isDefault ? "当前默认视频" : "可按本次选择");
      const index = models.findIndex(item => item.binding.modelId === binding.modelId);
      if (index < 0) models.push(entry); else models[index] = entry;
    }
  }
  return { catalog, models };
}

// 已有供应商的官方接口归属；合并身份还必须同时匹配协议和非空 Key。
// 不按 Key 单独合并任意域名，也不把不同账号合成同一连接。
function providerName(baseUrl: string): string | null {
  const host = new URL(baseUrl).hostname;
  if (host === "dashscope.aliyuncs.com" || host.endsWith(".maas.aliyuncs.com")) return "阿里云百炼";
  if (["api.minimax.cn", "api.minimaxi.com", "api.minimax.io"].includes(host)) return "MiniMax";
  if (host === "api.deepseek.com") return "DeepSeek";
  if (host.startsWith("ark.") && host.endsWith(".volces.com")) return "火山方舟";
  return null;
}

export function consolidateProviderConnections(connections: ProviderConnection[]): ProviderConnection[] {
  const grouped: ProviderConnection[] = [];
  for (const source of connections) {
    const name = providerName(source.baseUrl);
    let target = grouped.find(item => item.protocol === source.protocol && item.apiKey === source.apiKey
      && (item.baseUrl === source.baseUrl || Boolean(source.apiKey && name && providerName(item.baseUrl) === name)));
    if (!target) { target = { ...source, name: name ?? source.name, models: [] }; grouped.push(target); }
    target.enabled ||= source.enabled;
    for (const model of source.models) {
      const baseUrl = model.baseUrl ?? source.baseUrl;
      target.models.push({ ...model, enabled: model.enabled && source.enabled, baseUrl: baseUrl === target.baseUrl ? null : baseUrl });
    }
  }
  return grouped;
}

export function initializeProviderConnections(db: AgentDatabase, imported: ImportedSettings, clock: AgentClock = systemClock): void {
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM provider_connection_settings WHERE id=1").get()) {
      const before = currentMediaBindings(db);
      const now = clock();
      projectExecutionVersions(db, readProviderConnections(db).connections, now);
      invalidateRemovedMediaBindings(db, now, before);
      return;
    }
    const connections: ProviderConnection[] = [];
    const add = (protocol: ProviderConnection["protocol"], baseUrl: string, apiKey: string | null, label: string, model: ConnectionModel) => {
      let connection = connections.find(item => item.protocol === protocol && item.baseUrl === baseUrl && item.apiKey === apiKey);
      if (!connection) { connection = { id: newAgentId("provider"), name: label, protocol, baseUrl, apiKey, credentialConfigured: apiKey != null, enabled: true, models: [] }; connections.push(connection); }
      if (!connection.models.some(item => item.kind === model.kind && item.modelId === model.modelId)) connection.models.push(model);
    };
    // 只有已配置的旧视频连接可进入选择器。
    const video = readArkVideoCurrent(db);
    if (video?.version.api_key) {
      const profile = JSON.parse(video.version.profile_json) as { modelId: string; baseUrl: string };
      add("ark", profile.baseUrl, video.version.api_key, "火山方舟", { id: newAgentId("model"), kind: "video", name: video.displayName, modelId: profile.modelId, features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: true });
    }
    for (const entry of imported) {
      // 缺配置或本地服务的历史条目不冒充当前可用连接；源导入文件仍保留。
      // 旧文本/图片/配音不因启动导入复活（B3）；视频条目按原用途保留。
      if (entry.kind !== "video" || !entry.modelId || !entry.apiKey || !entry.endpoint.startsWith("https://")) continue;
      const protocol = entry.endpoint.includes("volces.com") ? "ark" : "openai-chat-completions";
      add(protocol, entry.endpoint.replace(/\/+$/, ""), entry.apiKey, entry.name, { id: newAgentId("model"), kind: "video", name: entry.name, modelId: entry.modelId, features: entry.details, contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: false });
    }
    for (const connection of consolidateProviderConnections(connections)) db.prepare("INSERT INTO provider_connections(id,configuration_json) VALUES(?,json_set(?,'$.apiKey',frame_seal(?)))").run(connection.id, canonicalJson(connection), connection.apiKey);
    db.prepare("INSERT INTO provider_connection_settings(id,revision) VALUES(1,0)").run();
  })();
}

function insertTextVersion(db: AgentDatabase, execution: TextExecutionConfig, apiKey: string | null, now: string): ModelBinding {
  const binding = textBindingOf(execution, newAgentId("conn"));
  db.prepare("INSERT INTO text_model_versions(configuration_revision_id,binding_json,configuration_json,api_key,created_at,binding_format) VALUES(?,?,?,frame_seal(?),?,2)")
    .run(binding.configurationRevisionId, canonicalJson(binding), canonicalJson(execution), apiKey, now);
  return binding;
}

// 单个文本型号的执行投影：地址/Key/型号/推理不变时沿用执行版本；返回当前 revisionId。
// 保存与启动归一共同使用这一段，避免归一调用会递增媒体 revision 的全量投影路径。
function projectTextModel(db: AgentDatabase, text: TextSettingsView, connection: ProviderConnection, model: ConnectionModel, now: string, savedIdentity?: TextModelIdentity): string | null {
  const previous = text.entries.find(item => item.entry.id === model.id);
  const frozen = previous && (JSON.parse(previous.version.configuration_json) as StoredTextExecutionConfig);
  const identity = savedIdentity ?? resolveTextModelIdentity(connection, model, frozen);
  if (modelUnavailableReason(connection, model, identity) !== null) return null;
  const protocol = providerAdapters[connection.protocol].textApi;
  if (!protocol) throw new Error("可执行的文本型号缺少协议适配器");
  const known = nativeModel(identity);
  const execution: TextExecutionConfig = {
    protocol, baseUrl: textBaseUrl(connection.protocol, identity.baseUrl), modelId: model.modelId,
    contextWindowTokens: model.contextWindowTokens!, maxOutputTokens: model.maxOutputTokens!,
    thinkingLevel: resolveThinkingLevel(known, model.thinkingLevel),
  };
  let revisionId = previous?.version.configuration_revision_id;
  if (!previous || previous.version.configuration_json !== canonicalJson(execution) || previous.version.api_key !== connection.apiKey || (previous.version.binding_format === 1 && protocol !== "openai-responses")) {
    revisionId = insertTextVersion(db, execution, connection.apiKey, now).configurationRevisionId;
  }
  db.prepare("INSERT INTO text_model_entries(id,name,features_json,current_configuration_revision_id,created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,features_json=excluded.features_json,current_configuration_revision_id=excluded.current_configuration_revision_id").run(model.id, model.name, canonicalJson(model.features), revisionId!, now);
  return revisionId!;
}

// 模型 → 追加媒体通道：协议与用途共同决定；用途不符或历史协议没有通道
// （modelUnavailableReason 与保存矩阵已拦截，这里只服务投影分发）。
function additionalChannelOf(connection: ProviderConnection, model: ConnectionModel): AdditionalMediaChannel | null {
  if (model.kind === "image") return connection.protocol === "ark" ? "ark-image" : "openai-image";
  if (model.kind === "speech") {
    if (connection.protocol === "openai") return "openai-speech";
    return connection.protocol === "minimax" ? "minimax-speech" : null;
  }
  if (model.kind === "music") {
    return connection.protocol === "flow-browser" ? "flow-music" : null;
  }
  if (model.kind === "video") {
    if (connection.protocol === "minimax") return "minimax-video";
    if (connection.protocol === "colab") return "colab-video";
    if (connection.protocol === "flow-browser") return "flow-video";
    return connection.protocol === "wan" ? "wan-video" : null;
  }
  return null;
}

// 图片/配音/追加视频/音乐执行投影（B2/M1/Flow）：每个可用型号按冻结 profile 建不可变版本（profile/Key/地址不变则复用）；
// 默认型号写 additional_media_settings 当前行，无默认删当前行；版本历史保留，不原地改名。
// 各用途的通道由 additionalChannelOf 决定；每条执行绑定保留供应商与具体型号。
function projectAdditionalMedia(db: AgentDatabase, connection: ProviderConnection, model: ConnectionModel, channel: AdditionalMediaChannel, now: string): void {
  const baseUrl = model.baseUrl ?? connection.baseUrl;
  const profile = channel === "ark-image" ? seedreamImageProfile(model.modelId, baseUrl)
    : channel === "openai-image" ? openaiImageProfile(model.modelId, baseUrl)
    : model.kind === "speech" ? (channel === "minimax-speech" ? minimaxSpeechProfile(model.modelId, baseUrl) : openaiSpeechProfile(model.modelId, baseUrl))
    : channel === "minimax-video" ? minimaxVideoProfile(model.modelId, baseUrl)
    : channel === "colab-video" ? colabVideoProfile(model.modelId, baseUrl)
    : channel === "flow-video" ? flowVideoProfile(model.modelId, baseUrl)
    : channel === "flow-music" ? flowMusicProfile(model.modelId, baseUrl)
    : channel === "wan-video" ? wanVideoProfile(model.modelId, baseUrl) : null;
  if (!profile) return; // 非已核实站点/型号组合：modelUnavailableReason 已拦截，防御不再投影。
  const profileJson = canonicalJson(profile);
  const storedKey = connection.protocol === "flow-browser" ? null : connection.apiKey;
  const existing = db.prepare("SELECT configuration_revision_id, binding_json FROM additional_media_versions WHERE channel_id=? AND profile_json=? AND frame_open(api_key) IS ? ORDER BY created_at DESC LIMIT 1")
    .get(channel, profileJson, storedKey) as { configuration_revision_id: string; binding_json: string } | undefined;
  const binding = existing
    ? JSON.parse(existing.binding_json) as ModelBinding
    : model.kind === "image" ? imageBinding(profile as ImageProfile, newAgentId("conn"))
    : model.kind === "speech" ? (channel === "minimax-speech" ? minimaxSpeechBinding(profile as MiniMaxSpeechProfile, newAgentId("conn")) : openaiSpeechBinding(profile as OpenAISpeechProfile, newAgentId("conn")))
    : channel === "minimax-video" ? minimaxVideoBinding(profile as MiniMaxVideoProfile, newAgentId("conn"))
    : channel === "colab-video" ? colabVideoBinding(profile as ColabVideoProfile, newAgentId("conn"))
    : channel === "flow-video" ? flowVideoBinding(profile as FlowVideoProfile, newAgentId("conn"))
    : channel === "flow-music" ? flowMusicBinding(profile as FlowMusicProfile, newAgentId("conn"))
    : wanVideoBinding(profile as WanVideoProfile, newAgentId("conn"));
  if (!existing) insertAdditionalMediaVersion(db, now, channel, binding, profile, storedKey);
  if (!model.isDefault) return;
  // 名称与当前版本都没变时不递增 revision（与视频投影同一约定）。
  db.prepare(`INSERT INTO additional_media_settings(channel_id,revision,display_name,current_configuration_revision_id,updated_at) VALUES(?,0,?,?,?)
    ON CONFLICT(channel_id) DO UPDATE SET revision=revision+1,display_name=excluded.display_name,current_configuration_revision_id=excluded.current_configuration_revision_id,updated_at=excluded.updated_at
    WHERE additional_media_settings.display_name IS NOT excluded.display_name
       OR additional_media_settings.current_configuration_revision_id IS NOT excluded.current_configuration_revision_id`)
    .run(channel, model.name, binding.configurationRevisionId, now);
}

// 每次保存从连接配置生成执行投影；地址/Key/型号不变时沿用执行版本，名称备注不影响绑定。
// 文本按条目投影；视频/图片/配音按默认型号投影当前行，媒体型号先为每个可用型号补齐版本。
// 同类别全局只有一个当前：切换供应商后清掉旧供应商当前行，不残留可见可执行的旧入口。
function projectExecutionVersions(db: AgentDatabase, connections: ProviderConnection[], now: string, savedTextIdentities?: ReadonlyMap<string, TextModelIdentity>): void {
  let defaultTextId: string | null = null;
  const text = readTextModelView(db);
  let textChanged = false;
  // 当前行按通道跟踪（不是按类别）：配音在 openai-speech/minimax-speech、视频在 ark/minimax/wan
  // 之间切换时，只有通道级事实才能既写新行又清旧行。
  const channelDefaults = new Set<AdditionalMediaChannel>();
  let arkVideoDefault = false;
  for (const connection of connections) for (const model of connection.models) {
    if (model.kind === "text") {
      const revisionId = projectTextModel(db, text, connection, model, now, savedTextIdentities?.get(model.id));
      if (revisionId === null) continue;
      const previous = text.entries.find(item => item.entry.id === model.id)?.entry;
      textChanged ||= !previous || previous.current_configuration_revision_id !== revisionId || previous.name !== model.name || previous.features_json !== canonicalJson(model.features);
      if (model.isDefault) defaultTextId = model.id;
      continue;
    }
    if (modelUnavailableReason(connection, model) !== null) continue;
    if (model.kind === "video" && connection.protocol === "ark") {
      // 每个可用 Ark 视频条目都投影不可变版本（与追加通道同构）；仅默认项写入 ark_video_settings 单行。
      const profile = DEFAULT_ARK_VIDEO_PROFILE;
      const existing = db.prepare("SELECT configuration_revision_id FROM ark_video_configuration_versions WHERE profile_json=? AND frame_open(api_key) IS ? ORDER BY created_at DESC LIMIT 1")
        .get(canonicalJson(profile), connection.apiKey) as { configuration_revision_id: string } | undefined;
      let revisionId: string;
      if (existing) {
        revisionId = existing.configuration_revision_id;
      } else {
        const binding = mediaBinding(profile, newAgentId("conn"));
        revisionId = binding.configurationRevisionId;
        db.prepare("INSERT INTO ark_video_configuration_versions(configuration_revision_id,binding_json,profile_json,api_key,created_at) VALUES(?,?,?,frame_seal(?),?)")
          .run(revisionId, canonicalJson(binding), canonicalJson(profile), connection.apiKey, now);
      }
      if (!model.isDefault) continue;
      // ON CONFLICT 恢复：视频默认从追加通道切回 Ark 时单行可能已被清理，纯 UPDATE 会丢当前入口。
      db.prepare(`INSERT INTO ark_video_settings(id,revision,display_name,current_configuration_revision_id,updated_at) VALUES(1,0,?,?,?)
    ON CONFLICT(id) DO UPDATE SET revision=revision+1,display_name=excluded.display_name,current_configuration_revision_id=excluded.current_configuration_revision_id,updated_at=excluded.updated_at
    WHERE ark_video_settings.display_name IS NOT excluded.display_name
       OR ark_video_settings.current_configuration_revision_id IS NOT excluded.current_configuration_revision_id`)
        .run(model.name, revisionId, now);
      arkVideoDefault = true;
      continue;
    }
    const channel = additionalChannelOf(connection, model);
    if (!channel) continue; // 用途/协议组合不投影（能力判定已拦截）。
    if (model.isDefault) channelDefaults.add(channel);
    projectAdditionalMedia(db, connection, model, channel, now);
  }
  // 该通道没有默认型号时删除当前行（版本历史保留）：用户清空默认、切换供应商
  // （openai↔MiniMax 配音、Ark↔MiniMax/万相 视频）都不残留可见可执行的旧入口，不偷偷回退第一项。
  for (const channel of Object.keys(ADDITIONAL_MEDIA_CHANNEL_KIND) as AdditionalMediaChannel[]) {
    if (channelDefaults.has(channel)) continue;
    db.prepare("DELETE FROM additional_media_settings WHERE channel_id=?").run(channel);
  }
  // 当前视频在追加通道（MiniMax/万相）或没有默认视频时，Ark 单行当前入口一并清空。
  if (!arkVideoDefault) db.prepare("DELETE FROM ark_video_settings WHERE id=1").run();
  if (textChanged || text.defaultEntryId !== defaultTextId) db.prepare("UPDATE text_model_settings SET revision=revision+1,default_entry_id=?,updated_at=? WHERE id=1").run(defaultTextId, now);
}

// 当前池内全部可用媒体执行身份：普通默认切换只要原型号仍在启用池内就不作废 ready 提案；
// 仅在连接/型号实际停用、删除、更换 Key 或免费配音关闭时将引用该失效绑定的未受理提案标 stale。
export function currentMediaBindings(db: AgentDatabase): Set<string> {
  const active = new Set<string>();
  const unifiedConfigured = Boolean(db.prepare("SELECT 1 FROM provider_connection_settings WHERE id=1").get());
  if (!unifiedConfigured) {
    const video = readArkVideoCurrent(db);
    if (video) active.add(video.version.binding_json);
    for (const channel of Object.keys(ADDITIONAL_MEDIA_CHANNEL_KIND) as AdditionalMediaChannel[]) {
      const current = readAdditionalMediaCurrent(db, channel);
      if (current) active.add(current.version.binding_json);
    }
  } else {
    const pool = connectedMediaPool(db, { available: true, aacAvailable: true, probeAvailable: true, reason: "" });
    for (const model of pool.models) {
      active.add(canonicalJson(model.binding));
    }
    // 启动纠偏前可能存在尚未清理的遗留单行（如 F13 检验场景）：若其并不属于当前已启用连接，纠偏后会自然进入差集。
    const legacyArk = readArkVideoCurrent(db);
    if (legacyArk && !active.has(legacyArk.version.binding_json)) {
      // 仅当连接表尚未投影该版本时保留到 before 集合，纠偏清理单行后若池内仍无该连接则转 stale。
      active.add(legacyArk.version.binding_json);
    }
    for (const channel of Object.keys(ADDITIONAL_MEDIA_CHANNEL_KIND) as AdditionalMediaChannel[]) {
      const current = readAdditionalMediaCurrent(db, channel);
      if (current && !active.has(current.version.binding_json)) {
        active.add(current.version.binding_json);
      }
    }
  }
  if (captureEdgeTtsConfig(db)) {
    active.add(canonicalJson(EDGE_SPEECH_BINDING));
  }
  return active;
}

// 保存和启动纠偏共用同一失效规则；派生投影与 ready 提案在调用方事务中一起提交。
export function invalidateRemovedMediaBindings(db: AgentDatabase, now: string, before: Set<string>): string[] {
  const after = currentMediaBindings(db);
  const removed = [...before].filter(binding => !after.has(binding));
  const changedConversations: string[] = [];
  if (!removed.length) return changedConversations;
  const ready = db.prepare("SELECT id,owner_id,revision,conversation_id,spec_json FROM proposals WHERE state='ready' AND accepted_run_id IS NULL")
    .all() as { id: string; owner_id: string; revision: number; conversation_id: string; spec_json: string }[];
  for (const proposal of ready) {
    const spec = JSON.parse(proposal.spec_json) as { operations: { model?: ModelBinding | null }[] };
    if (!spec.operations.some(op => op.model && removed.includes(canonicalJson(op.model)))) continue;
    db.prepare("UPDATE proposals SET state='stale',revision=revision+1,updated_at=? WHERE id=?").run(now, proposal.id);
    insertEvent(db, now, { ownerId: proposal.owner_id, conversationId: proposal.conversation_id, kind: "proposal.changed", entityId: proposal.id, entityVersion: proposal.revision + 1 });
    changedConversations.push(proposal.conversation_id);
  }
  return changedConversations;
}

export function saveProviderConnection(db: AgentDatabase, clock: AgentClock, ownerId: string, input: unknown): { receipt: SaveProviderConnectionReceipt; changedConversations: string[] } {
  const valid = validatorFor("SaveProviderConnection")(input);
  if (!valid.ok) throw new AgentError("INVALID_INPUT", valid.message);
  const body = input as SaveProviderConnection;
  const key = { ownerId, operation: "saveProviderConnection", targetId: body.connection.id, commandId: body.commandId };
  return db.transaction(() => {
    const replay = checkCommandReceipt<SaveProviderConnectionReceipt>(db, key, body);
    if (replay.kind === "replay") return { receipt: { ...replay.receipt, replayed: true }, changedConversations: [] };
    const state = readProviderConnections(db);
    if (body.expectedRevision !== state.revision) throw new AgentError("STALE_REVISION", "配置已更新，请重新读取后再保存。");
    const old = state.connections.find(item => item.id === body.connection.id);
    if (body.connection.protocol === "flow-browser" && body.connection.apiKey !== null && body.connection.apiKey.trim() !== "") {
      throw new AgentError("INVALID_INPUT", "Google Flow 云端浏览器通过北京本机受限 Unix Socket 绑定会话，不允许填写或伪造 API Key。");
    }
    const resolvedApiKey = body.connection.protocol === "flow-browser"
      ? null
      : body.connection.apiKey === null ? old?.apiKey ?? null : normalizeApiKey(body.connection.apiKey);
    const oldModels = new Map(old?.models.map(model => [model.id, model]));
    const previousExecutions = old?.models.some(model => model.kind === "text") ? currentTextExecutions(db) : null;
    const sameProtocol = old?.protocol === body.connection.protocol;
    const adapter = providerAdapters[body.connection.protocol];
    const inheritsMediaAddress = body.connection.models.some(model => model.kind !== "text" && !model.baseUrl);
    const addressPurpose = adapter.textApi && !inheritsMediaAddress ? "text" : undefined;
    const saveAddress = (address: string, purpose?: "text", previous?: string | null) =>
      preserveTextBaseUrl(address, normalizeBaseUrl(address, purpose), sameProtocol ? previous : undefined);
    // credentialConfigured 由服务端按生效凭据（或 flow-browser 本机 UDS 绑定状态）重算；客户端传值只用于回显，不作为事实。
    const connection: ProviderConnection = {
      ...body.connection,
      name: body.connection.name.trim(),
      baseUrl: saveAddress(body.connection.baseUrl, addressPurpose, old?.baseUrl),
      apiKey: resolvedApiKey,
      credentialConfigured: body.connection.protocol === "flow-browser" ? flowBrowserSocketPath() !== null : resolvedApiKey != null,
      models: body.connection.models.map(model => {
        const previous = oldModels.get(model.id);
        const address = model.baseUrl;
        const baseUrl = address ? saveAddress(address, model.kind === "text" ? "text" : undefined,
          previous?.kind === model.kind ? previous.baseUrl : undefined) : null;
        return { ...model, baseUrl, name: model.name.trim(), modelId: model.modelId.trim(), features: model.features.map(item => item.trim()).filter(Boolean) };
      }),
    };
    if (!connection.name || connection.models.some(model => !model.name || !model.modelId)) throw new AgentError("INVALID_INPUT", "连接名称、型号名称与型号 ID 不能为空。");
    for (const baseUrl of new Set([connection.baseUrl, ...connection.models.flatMap(model => model.baseUrl ? [model.baseUrl] : [])])) {
      const reason = providerEndpointReason(connection.protocol, baseUrl);
      if (reason) throw new AgentError("INVALID_INPUT", reason);
    }
    // 一条 OpenAI 连接共享 Key。火山另承载图片，MiniMax 另承载配音。
    // 换 Key 是编辑该连接，不是第二个连接。
    if (connection.protocol === "openai") {
      const existing = state.connections.find(item => item.id !== connection.id && item.protocol === "openai");
      if (existing) throw new AgentError("INVALID_INPUT", `已存在 OpenAI 连接「${existing.name}」；更换 Key 请在该连接里编辑，不能新建第二个。`);
      if (connection.models.some(model => model.kind === "video")) throw new AgentError("INVALID_INPUT", "OpenAI 连接不承载视频；视频保留原供应商连接。");
    }
    if (connection.protocol === "flow-browser") {
      const existing = state.connections.find(item => item.id !== connection.id && item.protocol === "flow-browser");
      if (existing) throw new AgentError("INVALID_INPUT", `已存在 Google Flow 云端浏览器连接「${existing.name}」；单账号云端浏览器请在该连接里编辑，不能新建第二个。`);
    }
    for (const model of connection.models) {
      if (providerAdapters[connection.protocol].supportedKinds.includes(model.kind)) continue;
      // 旧版导入的网关视频可留在目录中追溯，但不能新增或转为当前。
      if (old?.protocol === connection.protocol && model.kind === "video" && !model.isDefault
        && old.models.some(entry => entry.id === model.id && entry.kind === model.kind && entry.modelId === model.modelId)) continue;
      throw new AgentError("INVALID_INPUT", "此连接尚未接入该用途的执行适配器。");
    }
    const seenTextIdentities = new Map<string, boolean>();
    const savedTextIdentities = new Map<string, TextModelIdentity>();
    for (const model of connection.models) {
      if (model.kind !== "text") {
        if (model.thinkingLevel !== undefined && model.thinkingLevel !== "default") {
          throw new AgentError("INVALID_INPUT", `型号“${model.name}”不是文本型号，不能设置推理档位。`);
        }
        delete model.thinkingLevel;
        continue;
      }
      const previous = oldModels.get(model.id);
      const frozen = previous?.kind === "text" ? previousExecutions?.get(model.id) : undefined;
      const sameIdentity = old && previous && sameTextIdentity(old, previous, connection, model);
      const unchangedAddress = sameIdentity && (previous.baseUrl ?? old.baseUrl) === (model.baseUrl ?? connection.baseUrl);
      const identity = resolveTextModelIdentity(connection, model, unchangedAddress ? frozen : undefined);
      savedTextIdentities.set(model.id, identity);
      const previousIdentity = old && previous?.kind === "text" ? resolveTextModelIdentity(old, previous, frozen) : undefined;
      const canonicalIdentity = { ...identity, baseUrl: canonicalTextBaseUrl(new URL(identity.baseUrl)) };
      const identityKey = textIdentityKey(canonicalIdentity);
      const unchangedMatch = seenTextIdentities.get(identityKey);
      // 仅保留原本就在同一身份下的重复条目，拒绝新增条目或改址造成的重复。
      if (unchangedMatch !== undefined && (!unchangedMatch || !sameIdentity)) {
        throw new AgentError("INVALID_INPUT", "此连接已登记相同接口地址和型号 ID 的文本型号。");
      }
      seenTextIdentities.set(identityKey, Boolean(sameIdentity));
      const activating = sameIdentity && (
        (model.isDefault && !previous.isDefault)
        || (model.enabled && !previous.enabled)
        || (connection.enabled && !old.enabled && model.enabled)
        || (modelUnavailableReason(old, previous, previousIdentity) !== null && modelUnavailableReason(connection, model, identity) === null)
      );
      const sameExecutionAddress = sameIdentity && previousIdentity?.baseUrl === identity.baseUrl;
      const capability = textModelCapability(canonicalIdentity);
      // 保留历史地址时仍核对可靠容量，推理档位按实际注册的地址判定。
      if (identity.baseUrl !== canonicalIdentity.baseUrl) capability.thinking = thinkingCapabilityOf(nativeModel(identity));
      const issues = textModelConfigIssues(model, capability, sameExecutionAddress && !activating ? previous : null);
      const issue = Object.values(issues)[0];
      if (issue) throw new AgentError("INVALID_INPUT", `型号“${model.name}”${issue}`);
      // 原样保留历史配置（包括省略的 default），不随其他条目的保存改写。
      if (!sameIdentity || model.thinkingLevel !== previous.thinkingLevel) model.thinkingLevel ??= "default";
    }
    // 同协议 + 同 Key +（同地址或同一已知官方服务商）视为同一入口；空 Key 不跨官方域合并，
    // 不同账号/协议/自定义网关仍可并存。提示复用已有连接，不自动合并或删除用户数据。
    const duplicate = state.connections.find(item => item.id !== connection.id
      && item.protocol === connection.protocol && item.apiKey === connection.apiKey
      && (item.baseUrl === connection.baseUrl
        || (connection.apiKey !== null && providerName(item.baseUrl) !== null && providerName(item.baseUrl) === providerName(connection.baseUrl))));
    if (duplicate) throw new AgentError("INVALID_INPUT", `已存在同一 Key 的连接「${duplicate.name}」，请在那个连接里“选择型号”，不要重复创建入口。`);
    const allIds = state.connections.filter(item => item.id !== connection.id).flatMap(item => item.models.map(model => model.id));
    const seenModelKeys = new Set<string>();
    for (const model of connection.models) {
      if (allIds.includes(model.id)) throw new AgentError("INVALID_INPUT", "型号条目标识重复。");
      allIds.push(model.id);
      if (model.kind !== "text") {
        const modelKey = `${model.kind}\0${model.modelId}\0${model.baseUrl ?? ""}`;
        if (seenModelKeys.has(modelKey)) throw new AgentError("INVALID_INPUT", "同一连接内不能重复添加相同用途与型号 ID。");
        seenModelKeys.add(modelKey);
        if (model.contextWindowTokens !== null && model.maxOutputTokens !== null && model.maxOutputTokens >= model.contextWindowTokens) {
          throw new AgentError("INVALID_INPUT", "最大输出必须小于上下文窗口。");
        }
      }
      if (model.isDefault && modelUnavailableReason(connection, model, savedTextIdentities.get(model.id)) !== null) {
        // 停用可清除默认，不强迫自动换用另一个收费型号。
        if (!connection.enabled || !model.enabled) model.isDefault = false;
        else if (model.kind !== "text" || !old || !canPreserveUnavailableDefault(old, oldModels.get(model.id), connection, model, previousExecutions?.get(model.id))) {
          throw new AgentError("INVALID_INPUT", "默认型号需要完整配置且已接入执行能力。");
        }
      }
    }
    const defaults = connection.models.filter(model => model.isDefault).map(model => model.kind);
    if (new Set(defaults).size !== defaults.length) throw new AgentError("INVALID_INPUT", "同一类型只能指定一个默认型号。");
    const before = currentMediaBindings(db);
    const connections = state.connections.filter(item => item.id !== connection.id).map(item => ({ ...item, models: item.models.map(model => defaults.includes(model.kind) ? { ...model, isDefault: false } : model) }));
    connections.push(connection);
    for (const item of connections) db.prepare("INSERT INTO provider_connections(id,configuration_json) VALUES(?,json_set(?,'$.apiKey',frame_seal(?))) ON CONFLICT(id) DO UPDATE SET configuration_json=excluded.configuration_json").run(item.id, canonicalJson(item), item.apiKey);
    const now = clock();
    if (defaults.includes("speech")) clearEdgeTtsDefaultIfSet(db, now);
    projectExecutionVersions(db, connections, now, savedTextIdentities);
    const changedConversations = invalidateRemovedMediaBindings(db, now, before);
    db.prepare("UPDATE provider_connection_settings SET revision=revision+1 WHERE id=1").run();
    const receipt = { revision: state.revision + 1, replayed: false };
    storeCommandReceipt(db, now, key, body, receipt);
    return { receipt, changedConversations };
  })();
}

export function removeProviderConnection(
  db: AgentDatabase,
  clock: AgentClock,
  ownerId: string,
  input: unknown,
): { receipt: RemoveProviderConnectionReceipt; changedConversations: string[] } {
  const valid = validatorFor("RemoveProviderConnection")(input);
  if (!valid.ok) throw new AgentError("INVALID_INPUT", valid.message);
  const body = input as RemoveProviderConnection;
  const key = { ownerId, operation: "removeProviderConnection", targetId: body.connectionId, commandId: body.commandId };
  return db.transaction(() => {
    const replay = checkCommandReceipt<RemoveProviderConnectionReceipt>(db, key, body);
    if (replay.kind === "replay") return { receipt: { ...replay.receipt, replayed: true }, changedConversations: [] };
    const state = readProviderConnections(db);
    if (body.expectedRevision !== state.revision) throw new AgentError("STALE_REVISION", "配置已更新，请重新读取后再操作。");
    const target = state.connections.find(item => item.id === body.connectionId);
    if (!target) throw new AgentError("NOT_FOUND", "连接不存在。");
    const before = currentMediaBindings(db);
    const remaining = state.connections.filter(item => item.id !== body.connectionId);
    const now = clock();
    // 物理删除目标连接行及其封存凭据；历史不可变执行版本、作品、运行与产物完整保留。
    db.prepare("DELETE FROM provider_connections WHERE id = ?").run(body.connectionId);
    projectExecutionVersions(db, remaining, now);
    // 先由 projectExecutionVersions 更新完 default_entry_id，再清理不再属于任何剩余连接的孤立文本型号条目。
    db.prepare(
      "DELETE FROM text_model_entries WHERE id NOT IN (SELECT json_extract(m.value,'$.id') FROM provider_connections c, json_each(c.configuration_json,'$.models') m)",
    ).run();
    const changedConversations = invalidateRemovedMediaBindings(db, now, before);
    db.prepare("UPDATE provider_connection_settings SET revision = revision + 1 WHERE id = 1").run();
    const receipt: RemoveProviderConnectionReceipt = { revision: state.revision + 1, replayed: false };
    storeCommandReceipt(db, now, key, body, receipt);
    return { receipt, changedConversations };
  })();
}

function requireSavedConnection(db: AgentDatabase, connectionId: string) {
  const connection = readProviderConnections(db).connections.find(item => item.id === connectionId);
  if (!connection) throw new AgentError("NOT_FOUND", "连接不存在。");
  if (connection.protocol !== "flow-browser" && !connection.apiKey) throw new AgentError("INVALID_INPUT", "请先保存 API Key。");
  return connection;
}

export function listAvailableProviderModels(db: AgentDatabase, connectionId: string, fetcher: typeof fetch = fetch): Promise<AvailableProviderModels> {
  return readProviderDirectory(requireSavedConnection(db, connectionId), fetcher);
}

export function probeProviderConnection(db: AgentDatabase, connectionId: string, fetcher: typeof fetch = fetch) {
  return probeAccountModels(requireSavedConnection(db, connectionId), fetcher);
}

/** 当 Edge 免费配音被显式设为默认配音时，在同一事务内清除付费配音连接的默认标记（保留 enabled 池内状态）。 */
export function clearSpeechProviderDefault(db: AgentDatabase, now: string): void {
  const settingsRow = db.prepare("SELECT 1 FROM provider_connection_settings WHERE id=1").get();
  if (!settingsRow) return;
  const state = readProviderConnections(db);
  const hasSpeechDefault = state.connections.some(conn => conn.models.some(m => m.kind === "speech" && m.isDefault));
  if (!hasSpeechDefault) return;
  const nextConnections = state.connections.map(conn => ({
    ...conn,
    models: conn.models.map(m => (m.kind === "speech" && m.isDefault ? { ...m, isDefault: false } : m)),
  }));
  for (const item of nextConnections) {
    db.prepare(
      "INSERT INTO provider_connections(id,configuration_json) VALUES(?,json_set(?,'$.apiKey',frame_seal(?))) ON CONFLICT(id) DO UPDATE SET configuration_json=excluded.configuration_json",
    ).run(item.id, canonicalJson(item), item.apiKey);
  }
  projectExecutionVersions(db, nextConnections, now);
  db.prepare("UPDATE provider_connection_settings SET revision=revision+1 WHERE id=1").run();
}
