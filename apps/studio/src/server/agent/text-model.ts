import { clampThinkingLevel, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { providerAdapters, textBaseUrl, type NativeTextApi } from "../../shared/agent/provider-capabilities.js";
import type { ConnectionModel, ProviderConnection, TextModelCapability, TextModelCapacity, TextModelIdentity, ThinkingLevel } from "../../shared/agent/generated/contracts.js";
import { normalizedTextIdentity } from "../../shared/agent/text-model-config.js";
import type { StoredTextExecutionConfig } from "./text-model-settings.js";

// 型号能力取自 Pi 锁定目录，并严格匹配协议、地址与型号 ID。

/** Pi 运行时实际可用的文本协议：Google 官方 OpenAI 兼容端点透明升级为原生 google-generative-ai。 */
export type ResolvedTextApi = NativeTextApi | "google-generative-ai";

export function resolveTextModelIdentity(
  connection: Pick<ProviderConnection, "protocol" | "baseUrl">,
  model: Pick<ConnectionModel, "modelId" | "baseUrl">,
  frozen?: Pick<StoredTextExecutionConfig, "modelId" | "protocol" | "baseUrl">,
): TextModelIdentity {
  const { protocol } = connection;
  const baseUrl = model.baseUrl ?? connection.baseUrl;
  // 只有该条目的当前执行快照能证明历史地址。新型号一律使用规范地址。
  if (frozen?.modelId === model.modelId && frozen.protocol === providerAdapters[protocol].textApi
    && frozen.baseUrl === textBaseUrl(protocol, baseUrl)) {
    return { protocol, baseUrl, modelId: model.modelId };
  }
  return normalizedTextIdentity(connection, model) ?? { protocol, baseUrl, modelId: model.modelId };
}

/** 精确型号的推理能力；只读投影，不进入保存命令或当前连接 JSON。 */
export interface TextThinkingCapability {
  levels: [ThinkingLevel, ...ThinkingLevel[]];
  defaultLevel: ThinkingLevel;
}

export type OpenAIChatModel = Model<"openai-responses">;

// Pi 1.4.0 原生默认推理档位（pi-coding-agent defaults.js 的 medium，SDK 根入口不导出）。
// 升级 SDK 时用原生 createAgentSession 行为对照复核，不在运行时读取 SDK 源码。
const PI_DEFAULT_THINKING_LEVEL = "medium";

// Realtime 是语音会话出口、Codex 是订阅专用路由，都不是本产品的文本对话型号。
const chatCatalog: ReadonlyMap<string, OpenAIChatModel> = new Map(
  builtinProviders().find(provider => provider.id === "openai")!.getModels()
    .filter(model => model.api === "openai-responses" && !model.id.startsWith("gpt-realtime-") && !model.id.includes("codex"))
    .map(model => [model.id, model as OpenAIChatModel]),
);

const googleCatalog: ReadonlyMap<string, Model<"google-generative-ai">> = new Map(
  (builtinProviders().find(provider => provider.id === "google")?.getModels() ?? [])
    .filter(model => model.api === "google-generative-ai")
    .map(model => [model.id, model as Model<"google-generative-ai">]),
);

/** 供目录同步使用的候选文本型号（Pi 精确事实，不含账号可见性）。 */
export function openaiChatCatalog(): ReadonlyMap<string, OpenAIChatModel> {
  return chatCatalog;
}

/** 唯一能力查询：型号 + 官方有效地址都精确匹配才算已知；网关自定义地址不冒充已核实能力。 */
export function findOpenAIChatModel(modelId: string, baseUrl: string): OpenAIChatModel | null {
  const model = chatCatalog.get(modelId);
  if (!model) return null;
  const official = model.baseUrl ?? "https://api.openai.com/v1";
  return new URL(official).href.replace(/\/$/, "") === new URL(baseUrl).href.replace(/\/$/, "") ? model : null;
}

const nativeCatalog = new Map<string, Model<NativeTextApi>>();
for (const provider of builtinProviders()) {
  for (const model of provider.getModels()) {
    if (model.api !== "anthropic-messages" && model.api !== "openai-completions") continue;
    if (model.baseUrl) nativeCatalog.set(JSON.stringify([model.api, model.baseUrl.replace(/\/$/, ""), model.id]), model as Model<NativeTextApi>);
  }
}

// 对话按需选择仅使用 Pi 精确收录的文本能力。已登记 Gemini 的兼容推断不用于发现新型号。
export const directoryChatModels = [
  ...chatCatalog.values(),
  ...Array.from(googleCatalog.values()).filter(model => /^(?:gemini|gemma)-/.test(model.id)
    && !/-(?:live|image|tts|audio|embedding|computer-use)(?:-|$)/.test(model.id)),
  ...Array.from(nativeCatalog.values()).filter(model => model.provider === "anthropic" || model.provider === "deepseek"),
].filter(model => model.contextWindow > model.maxTokens && model.maxTokens > 0)
  .map(model => ({ provider: model.provider, name: model.name, modelId: model.id }));

/** 识别 Google Gemini 官方端点（含 /v1beta/openai 兼容地址），统一映射到原生 REST 根路径。 */
export function googleGeminiNativeBaseUrl(baseUrl: string): string | null {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "generativelanguage.googleapis.com") return null;
  const match = /^\/(v1beta|v1)(?:\/openai)?\/?$/i.exec(url.pathname);
  return match ? `https://generativelanguage.googleapis.com/${match[1]!.toLowerCase()}` : null;
}

/**
 * Google Gemini 官方端点经 OpenAI 兼容层在多轮工具调用时会丢失 thought_signature 且剥离多模态工具帧；
 * 命中官方地址的 Gemini/Gemma 型号直接映射为 Pi 原生 google-generative-ai 能力描述。
 */
export function findGoogleGeminiModel(modelId: string, baseUrl: string): Model<"google-generative-ai"> | null {
  const nativeBase = googleGeminiNativeBaseUrl(baseUrl);
  if (!nativeBase) return null;
  const exact = googleCatalog.get(modelId);
  if (exact) return { ...exact, baseUrl: nativeBase };
  if (!/^(?:gemini-(?:[2-9]|[1-9]\d)|gemma-?4)/i.test(modelId)) return null;
  if (/(?:^|-)(?:tts|image|embedding|native-audio|live|robotics)(?:-|$)/i.test(modelId)) return null;
  const lower = modelId.toLowerCase();
  const isGemma4 = /^gemma-?4/.test(lower);
  const reasoning = !/^gemini-2\.0/.test(lower);
  const thinkingLevelMap = /^gemini-(?:[4-9]|[1-9]\d)|^gemini-3(?:\.\d+)?-pro/.test(lower)
    ? { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } as const
    : /^gemini-3(?:\.\d+)?-flash/.test(lower)
      ? { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null } as const
      : isGemma4
        ? { off: null, minimal: "minimal", low: null, medium: null, high: "high", xhigh: null, max: null } as const
        : undefined;
  return {
    id: modelId,
    name: modelId,
    api: "google-generative-ai",
    provider: "google",
    baseUrl: nativeBase,
    reasoning,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: isGemma4 ? 262_144 : 1_048_576,
    maxTokens: isGemma4 ? 32_768 : 65_536,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
  };
}

const ARK_OFFICIAL_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

// 精确官方火山方舟已核型号：仅认精确官方地址与已核型号 ID，不猜其他型号或网关、不编造价格、不进账号目录自动扩权。
const VOLCENGINE_ARK_VERIFIED_MODELS: ReadonlyMap<string, Model<"openai-completions">> = new Map([
  [
    "doubao-seed-2-1-pro-260915",
    {
      id: "doubao-seed-2-1-pro-260915",
      name: "doubao-seed-2-1-pro-260915",
      api: "openai-completions",
      provider: "ark",
      baseUrl: ARK_OFFICIAL_BASE_URL,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 256_000,
      maxTokens: 128_000,
      compat: {
        maxTokensField: "max_tokens",
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: true,
        supportsLongCacheRetention: false,
        thinkingFormat: "deepseek",
      },
    },
  ],
]);

/** 识别精确官方火山方舟北京 v3 端点，不放宽自定义网关、其他路径或非 HTTPS。 */
export function volcengineArkOfficialBaseUrl(baseUrl: string): string | null {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "ark.cn-beijing.volces.com" || url.port !== "") return null;
  if (url.search || url.hash) return null;
  return url.pathname.replace(/\/$/, "") === "/api/v3" ? ARK_OFFICIAL_BASE_URL : null;
}

/** 精确官方火山方舟已核文本视觉型号查询；未知型号与非官方地址一律返回 null。 */
export function findVolcengineArkModel(modelId: string, baseUrl: string): Model<"openai-completions"> | null {
  if (!volcengineArkOfficialBaseUrl(baseUrl)) return null;
  return VOLCENGINE_ARK_VERIFIED_MODELS.get(modelId) ?? null;
}

export function findNativeTextModel(api: NativeTextApi | null, modelId: string, baseUrl: string): Model<ResolvedTextApi> | null {
  return resolveTextSpecification(api, modelId, baseUrl).model;
}

/**
 * 仅用于自定义/聚合 OpenAI Chat Completions 网关上的未知型号（known === null）：
 * 1) 对明确属于多模态/视觉系列的型号推断支持图片输入，避免被一刀切降级成纯文本；
 * 2) 对经由兼容网关转发的 OpenAI o1/o3/o4 与 gpt-5/6 系列使用 max_completion_tokens，避免 400 参数拒绝。
 * 官方 openai-responses 路径与精确已收录型号均不走此推断。
 */
export function inferUnknownOpenAICompletionsCompat(modelId: string): {
  input: ["text"] | ["text", "image"];
  maxTokensField: "max_tokens" | "max_completion_tokens";
} {
  const id = modelId.trim();
  const isNonChat = /(?:^|[-_/.:])(?:embedding|rerank|tts|whisper|asr|speech|moderation)(?:$|[-_/.:])/i.test(id);
  const isVision = !isNonChat && (
    /(?:^|[-_/.:])(?:vl|vision|omni|pixtral)(?:$|[-_/.:\d])|gemini-(?:1\.5|[2-9])|gemma-?[34]|gpt-4o|gpt-4\.1|gpt-[56]|claude-(?:3|sonnet-4|opus-4|haiku-4)|qwen(?:2(?:\.5)?|3(?:\.\d+)?)-(?:vl|omni)|doubao-.*(?:vision|seed-[12])|glm-4(?:\.\d+)?v|kimi-(?:vl|k2\.5)|step-1v/i.test(id)
  );
  const usesMaxCompletionTokens = /(?:^|\/)(?:o[134](?:$|[-_])|gpt-[56](?:$|[._-]))/i.test(id);
  return {
    input: isVision ? ["text", "image"] : ["text"],
    maxTokensField: usesMaxCompletionTokens ? "max_completion_tokens" : "max_tokens",
  };
}

function resolveTextSpecification(api: NativeTextApi | null, modelId: string, baseUrl: string): {
  model: Model<ResolvedTextApi> | null;
  source: TextModelCapacity["source"];
} {
  if (api === "openai-responses") {
    const model = findOpenAIChatModel(modelId, baseUrl);
    return { model, source: model ? "pi_catalog" : null };
  }
  if (api === "openai-completions") {
    const google = findGoogleGeminiModel(modelId, baseUrl);
    if (google) return { model: google, source: googleCatalog.has(modelId) ? "pi_catalog" : "compatibility" };
    const ark = findVolcengineArkModel(modelId, baseUrl);
    if (ark) return { model: ark, source: "verified_spec" };
  }
  const model = nativeCatalog.get(JSON.stringify([api, baseUrl.replace(/\/$/, ""), modelId])) ?? null;
  return { model, source: model ? "pi_catalog" : null };
}

// 已知型号给 Pi 实际支持列表与原生默认有效档位；未知身份返回 null，不冒充“不支持推理”。
export function thinkingCapabilityOf(known: Model<ResolvedTextApi> | null): TextThinkingCapability | null {
  if (!known) return null;
  if (!known.reasoning) return { levels: ["off"], defaultLevel: "off" };
  // Pi 对 reasoning 型号至少保留一个原生档位（off 或更高），合同要求非空列表。
  return {
    levels: getSupportedThinkingLevels(known) as [ThinkingLevel, ...ThinkingLevel[]],
    defaultLevel: clampThinkingLevel(known, PI_DEFAULT_THINKING_LEVEL),
  };
}

/** 配置档位转本请求实际档位：default 走 Pi 原生夹取；未知型号只能落到 off。 */
export function resolveThinkingLevel(
  known: Model<ResolvedTextApi> | null,
  requested: ThinkingLevel | "default" | undefined,
): ThinkingLevel {
  if (requested !== undefined && requested !== "default") return requested;
  return thinkingCapabilityOf(known)?.defaultLevel ?? "off";
}

const RECOMMENDED_OUTPUT_LIMIT = 16_384;
// Pi 1.4.0 的 OpenAI Responses 序列化下限，与保存的模型上限分开展示。
const RESPONSES_REQUEST_OUTPUT_MINIMUM = 16;

export function textModelCapability(
  { protocol, baseUrl, modelId }: TextModelIdentity,
  account?: { contextWindowTokens: number | null; maxOutputTokens: number | null },
): TextModelCapability {
  const api = providerAdapters[protocol].textApi;
  const { model, source } = resolveTextSpecification(api, modelId, textBaseUrl(protocol, baseUrl));
  const positive = (value: number | null | undefined) => value != null && Number.isSafeInteger(value) && value > 0 ? value : null;
  const capacity = (value: number | undefined, declared: number | null | undefined): TextModelCapacity => {
    const reference = positive(value);
    return {
      reference, source: reference === null ? null : source,
      account: positive(declared),
    };
  };
  const contextWindow = capacity(model?.contextWindow, account?.contextWindowTokens);
  const maxOutput = capacity(model?.maxTokens, account?.maxOutputTokens);
  const usableLimit = (field: TextModelCapacity): number | null => {
    const reference = field.source === "compatibility" ? null : field.reference;
    return reference === null ? field.account
      : field.account === null ? reference : Math.min(reference, field.account);
  };
  const windowLimit = usableLimit(contextWindow);
  const outputLimit = usableLimit(maxOutput);
  const contextWindowTokens = windowLimit !== null && windowLimit > 1 ? windowLimit : null;
  const outputShare = contextWindowTokens === null ? 0 : Math.floor(contextWindowTokens / 4);
  const maxOutputTokens = outputShare === 0 || outputLimit === null
    ? null : Math.min(outputLimit, RECOMMENDED_OUTPUT_LIMIT, outputShare);
  const requestOutputUsesProviderDefault = model?.api === "openai-responses" && !!model.compat
    && "supportsMaxOutputTokens" in model.compat && model.compat.supportsMaxOutputTokens === false;
  return {
    contextWindow, maxOutput, thinking: thinkingCapabilityOf(model), thinkingSource: source,
    recommendation: { contextWindowTokens, maxOutputTokens, thinkingLevel: "default" },
    unavailableReason: api === null ? "此连接没有文本适配器"
      : protocol === "openai" && !model ? "此型号在当前 Pi 目录中没有精确能力，暂不支持" : null,
    requestOutputMinimum: model?.api === "openai-responses" && !requestOutputUsesProviderDefault
      ? RESPONSES_REQUEST_OUTPUT_MINIMUM : null,
    requestOutputUsesProviderDefault,
  };
}
