import { candidates, initialSkills } from "./preview-content.js";
import type { StudioAuthSession } from "../../auth-api.js";
import type {
  AcceptProposal, AdmissionReceipt, ArtifactHead, ArtifactRevision, AvailableProviderModels, Bootstrap, BudgetPeriod,
  BudgetPolicies, BudgetPolicy, BudgetSummary, BudgetUsage, BusinessEvent, CancelReceipt, CancelRun, CleanupStorage,
  ConnectionModel, Conversation, ConversationPage, CreateStudioAccount, Digest, EdgeTtsSettings, Error as ContractError,
  ExternalMembershipQuote, FeedbackInput, FeedbackReceipt, FreeServiceSettingsDirectory, LibraryVideo, LibraryVideoPage,
  MaterialBatch, MaterialBatchIndexItem, Message, MessageInput, MessagePage, ModelBinding, ModelEntry, OperationSelectionSource,
  OperationSpec, ProductionSpec, Proposal, ProposalModelLabel, ProviderConnection, ProviderConnectionProbe,
  ProviderConnectionSettings, ProviderDirectoryModel, RebindProposal, RemixTimeline, RemoveProviderConnection, RemoveProviderConnectionReceipt, RequestProgress, RequestReceipt,
  ReviewApprovalHistoryItem, ReviewApprovalHistoryPage, Run, RunOperation, SaveBudgetPolicy, SaveFreeServiceSettingsReceipt,
  SaveProviderConnection, SaveProviderConnectionReceipt, SaveUserProfile, SaveUserProfileReceipt, SkillPackagesView, Snapshot,
  StorageCleanupReceipt, StorageUsage, StudioAccount, StudioAccounts, TextDelta, TextModelCapability, ThinkingLevel, UpdateStudioAccount, UserProfile,
  Work, WorkPage, EditDecision, EditJob, EditCommand,
} from "../../../shared/agent/generated/contracts.js";
import type { FreeServiceId, FreeServiceSettings, SaveFreeServiceSettingsInput } from "../api.js";

// 预览页的内存 Mock 后端：接管真实工作台的 fetch 与 EventSource，完整模拟 v1.0 多通道目录与交互流程。
// 组件、状态合并与交互全部走生产代码，只有 API 边界在内存中回放；
// 媒体字节不经 fetch（<video>/<audio>/<img> 直连 /api/agent/v1/blobs/*），由 vite.config.ts 的
// 预览中间件按固定 blobId 提供示例文件；文本工程文件在本路由内以 text/plain 返回。

const SEED_TIME = "2026-12-06T09:30:00.000Z";
const PREVIEW_OWNER_ID = "preview-owner";
const PREVIEW_TIME_ZONE = "Asia/Shanghai";

// 符合合同 Digest 约束（^[a-f0-9]{64}$）的确定性摘要，保证换绑与重算结果稳定可复现。
function previewDigest(seed: string): Digest {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < seed.length; i += 1) {
    const code = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (code * 31), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ ((code << 3) ^ i), 0x27d4eb2d) >>> 0;
  }
  const chunk = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `${chunk(h1)}${chunk(h2)}${chunk(h3)}${chunk(h4)}${chunk(h1 ^ h3)}${chunk(h2 ^ h4)}${chunk(h1 ^ h2)}${chunk(h3 ^ h4)}`;
}

// —— v1.0 多通道模型绑定与计费事实 ——

const TEXT_GPT54_BINDING: ModelBinding = {
  providerId: "openai",
  modelId: "gpt-5.4",
  connectionId: "conn-openai",
  configurationRevisionId: "cfg-openai-gpt54",
};
const COLAB_LTX_BINDING: ModelBinding = {
  providerId: "colab",
  modelId: "Lightricks/LTX-2.5-distilled",
  connectionId: "conn-colab",
  configurationRevisionId: "cfg-colab-ltx25",
};
const FLOW_OMNI_BINDING: ModelBinding = {
  providerId: "flow-browser",
  modelId: "omni-flash-1.2",
  connectionId: "conn-flow",
  configurationRevisionId: "cfg-flow-omni12",
};
const SEEDANCE_BINDING: ModelBinding = {
  providerId: "ark",
  modelId: "doubao-seedance-2-0-pro",
  connectionId: "conn-ark",
  configurationRevisionId: "cfg-ark-seedance20",
};
const FLOW_LYRIA_BINDING: ModelBinding = {
  providerId: "flow-browser",
  modelId: "flow-lyria",
  connectionId: "conn-flow",
  configurationRevisionId: "cfg-flow-lyria",
};
const SEEDREAM_BINDING: ModelBinding = {
  providerId: "ark",
  modelId: "doubao-seedream-5-0-pro-260628",
  connectionId: "conn-ark",
  configurationRevisionId: "cfg-ark-seedream",
};
const EDGE_TTS_BINDING: ModelBinding = {
  providerId: "edge-tts",
  modelId: "edge-tts",
  connectionId: "free-service-edge-tts",
  configurationRevisionId: "cfg-edge-tts",
};
const MINIMAX_SPEECH_BINDING: ModelBinding = {
  providerId: "minimax",
  modelId: "speech-2.8-hd",
  connectionId: "conn-minimax",
  configurationRevisionId: "cfg-minimax-speech",
};

const EDGE_VOICES: NonNullable<ModelEntry["voices"]> = [
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓 · 中文女声" },
  { id: "zh-CN-YunxiNeural", label: "云希 · 中文男声" },
  { id: "zh-CN-YunyangNeural", label: "云扬 · 新闻播报" },
  { id: "zh-CN-XiaoyiNeural", label: "晓伊 · 活泼女声" },
];

const MINIMAX_VOICES: NonNullable<ModelEntry["voices"]> = [
  { id: "Chinese (Mandarin)_Gentleman", label: "温润男声 · 普通话" },
  { id: "Chinese (Mandarin)_News_Anchor", label: "新闻女声 · 普通话" },
  { id: "Chinese (Mandarin)_Warm_Bestie", label: "温暖女声 · 普通话" },
  { id: "Chinese (Mandarin)_Radio_Host", label: "电台男声 · 普通话" },
];

interface ConnectionCatalogMeta {
  binding: ModelBinding;
  entryId: string;
  costSummary?: string;
  externalUnit?: ModelEntry["externalUnit"];
  verificationNote: string;
  capabilitySummary?: ModelEntry["capabilitySummary"];
  voices?: NonNullable<ModelEntry["voices"]>;
  defaultVoiceId?: string;
  thinking?: { levels: [ThinkingLevel, ...ThinkingLevel[]]; defaultLevel: ThinkingLevel } | null;
}

const CONNECTION_MODEL_META = new Map<string, ConnectionCatalogMeta>([
  ["model-openai-gpt54", {
    binding: TEXT_GPT54_BINDING,
    entryId: "model-openai-gpt54",
    verificationNote: "OpenAI Responses 接口已核实；承载脚本创作、审阅协作与多通道编排。",
    thinking: { levels: ["off", "low", "medium", "high"], defaultLevel: "medium" },
  }],
  ["model-colab-ltx25", {
    binding: COLAB_LTX_BINDING,
    entryId: "model-colab-ltx25",
    costSummary: "¥0.00 API 费用 + Colab CU（无实测范围）",
    externalUnit: "colab_cu",
    verificationNote: "Google Colab GPU 通道（LTX-2.5 Distilled）：消耗 Colab 计算单元（CU），不计入厂商人民币账单。",
    capabilitySummary: {
      durationSecondsMin: 5,
      durationSecondsMax: 5,
      resolutions: ["720p"],
      aspectRatios: ["16:9", "9:16"],
      requiresFirstFrame: true,
      supportsReferenceImages: false,
      audioModes: ["none", "native"],
    },
    thinking: null,
  }],
  ["model-flow-omni12", {
    binding: FLOW_OMNI_BINDING,
    entryId: "model-flow-omni12",
    costSummary: "会员积分模拟报价（flow_video_credits · 人民币 API ¥0.00）",
    externalUnit: "flow_video_credits",
    verificationNote: "Google Flow 订阅会员视频通道（Omni 1.2 Flash）：示例非真实报价，实际按会员页面核价，与 Flow Music 积分独立。",
    capabilitySummary: {
      durationSecondsMin: 15,
      durationSecondsMax: 15,
      resolutions: ["720p"],
      aspectRatios: ["16:9", "9:16"],
      requiresFirstFrame: false,
      supportsReferenceImages: true,
      audioModes: ["none", "native"],
    },
    thinking: null,
  }],
  ["model-ark-seedance20", {
    binding: SEEDANCE_BINDING,
    entryId: "model-ark-seedance20",
    costSummary: "¥1.51/秒（720p 估价）",
    verificationNote: "火山方舟 Seedance 2.0：720p 按冻结秒数 × ¥1.51/秒 人民币估价，支持无声或原生音频。",
    capabilitySummary: {
      durationSecondsMin: 4,
      durationSecondsMax: 15,
      resolutions: ["720p"],
      aspectRatios: ["16:9", "9:16", "1:1"],
      requiresFirstFrame: false,
      supportsReferenceImages: true,
      audioModes: ["none", "native"],
    },
    thinking: null,
  }],
  ["model-flow-lyria", {
    binding: FLOW_LYRIA_BINDING,
    entryId: "model-flow-lyria",
    costSummary: "会员积分模拟报价（flow_music_credits · 人民币 API ¥0.00）",
    externalUnit: "flow_music_credits",
    verificationNote: "Google Flow 订阅会员独立配乐通道（Lyria）：未读取到本次总价不能下单，产出独立配乐不进字幕管线。",
    capabilitySummary: {
      formats: ["wav", "mp3"],
    },
    thinking: null,
  }],
  ["model-ark-seedream", {
    binding: SEEDREAM_BINDING,
    entryId: "model-ark-seedream",
    costSummary: "¥0.60/张 估价",
    verificationNote: "火山方舟 Seedream 单图文生图：2560×1440 · ¥0.60/张 公开估价。",
    capabilitySummary: {
      resolutions: ["2560x1440"],
      aspectRatios: ["16:9"],
    },
    thinking: null,
  }],
  ["model-minimax-speech", {
    binding: MINIMAX_SPEECH_BINDING,
    entryId: "model-minimax-speech",
    costSummary: "¥350/百万字符 估价",
    verificationNote: "MiniMax Speech 2.8 HD：支持中文普通话系统声线，32kHz MP3，按冻结文本计费字符估价。",
    voices: MINIMAX_VOICES,
    defaultVoiceId: "Chinese (Mandarin)_Gentleman",
    thinking: null,
  }],
]);

let connectionsRevision = 4;
let providerConnections: ProviderConnection[] = [
  {
    id: "conn-openai",
    name: "OpenAI",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: null,
    credentialConfigured: true,
    enabled: true,
    models: [{
      id: "model-openai-gpt54",
      kind: "text",
      name: "GPT-5.4",
      modelId: "gpt-5.4",
      features: ["脚本创作", "工具调用", "多模态审片"],
      contextWindowTokens: 400_000,
      maxOutputTokens: 16_384,
      enabled: true,
      isDefault: true,
      thinkingLevel: "medium",
    }],
  },
  {
    id: "conn-colab",
    name: "Google Colab",
    protocol: "colab",
    baseUrl: "https://colab.research.google.com/",
    apiKey: null,
    credentialConfigured: true,
    enabled: true,
    models: [{
      id: "model-colab-ltx25",
      kind: "video",
      name: "LTX-2.5",
      modelId: "Lightricks/LTX-2.5-distilled",
      features: ["H100 / A100", "首帧 + 提示词 · 固定 5s", "720p", "Colab CU"],
      contextWindowTokens: null,
      maxOutputTokens: null,
      enabled: true,
      isDefault: true,
    }],
  },
  {
    id: "conn-flow",
    name: "Google Flow",
    protocol: "flow-browser",
    baseUrl: "https://flow.google.com/",
    apiKey: null,
    credentialConfigured: true,
    enabled: true,
    models: [
      {
        id: "model-flow-omni12",
        kind: "video",
        name: "Omni 1.2 Flash",
        modelId: "omni-flash-1.2",
        features: ["订阅会员", "15s", "原生 720p", "优先下载官方 1080p", "flow_video_credits"],
        contextWindowTokens: null,
        maxOutputTokens: null,
        enabled: true,
        isDefault: false,
      },
      {
        id: "model-flow-lyria",
        kind: "music",
        name: "Lyria",
        modelId: "flow-lyria",
        features: ["订阅会员", "独立配乐", "MP3 / WAV", "flow_music_credits"],
        contextWindowTokens: null,
        maxOutputTokens: null,
        enabled: true,
        isDefault: true,
      },
    ],
  },
  {
    id: "conn-ark",
    name: "火山方舟",
    protocol: "ark",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    apiKey: null,
    credentialConfigured: true,
    enabled: true,
    models: [
      {
        id: "model-ark-seedance20",
        kind: "video",
        name: "Seedance 2.0",
        modelId: "doubao-seedance-2-0-pro",
        features: ["4–15s", "720p", "无声或原生音画", "人民币按秒估价"],
        contextWindowTokens: null,
        maxOutputTokens: null,
        enabled: true,
        isDefault: false,
      },
      {
        id: "model-ark-seedream",
        kind: "image",
        name: "Seedream",
        modelId: "doubao-seedream-5-0-pro-260628",
        features: ["text-to-image", "2560x1440", "16:9", "JPEG"],
        contextWindowTokens: null,
        maxOutputTokens: null,
        enabled: true,
        isDefault: true,
      },
    ],
  },
  {
    id: "conn-minimax",
    name: "MiniMax",
    protocol: "minimax",
    baseUrl: "https://api.minimax.cn/",
    apiKey: null,
    credentialConfigured: true,
    enabled: true,
    models: [{
      id: "model-minimax-speech",
      kind: "speech",
      name: "MiniMax Speech",
      modelId: "speech-2.8-hd",
      features: ["普通话系统声线", "32kHz MP3", "≤1000 码点"],
      contextWindowTokens: null,
      maxOutputTokens: null,
      enabled: true,
      isDefault: false,
    }],
  },
];

// —— 团队账号、制作预算与存储状态 ——

const profileState: UserProfile = {
  revision: 1,
  displayName: "林序（预览管理员）",
  bio: "在样稿里体验 Frame v1.0 多通道模型池、审阅双区与模拟报价换绑。",
};

let studioAccountsState: StudioAccounts = {
  revision: 2,
  accounts: [
    { id: PREVIEW_OWNER_ID, username: "admin", role: "admin", disabledAt: null },
    { id: "creator-lin", username: "lin.creator", role: "creator", disabledAt: null },
  ],
};

let budgetPoliciesState: BudgetPolicies = {
  currency: "CNY",
  policies: [
    { scope: "workspace", subjectId: "default", revision: 1, conversationLimitMinor: 10_000, dayLimitMinor: 50_000, monthLimitMinor: 300_000 },
    { scope: "user", subjectId: PREVIEW_OWNER_ID, revision: 1, conversationLimitMinor: 5_000, dayLimitMinor: 20_000, monthLimitMinor: 100_000 },
  ],
};

// 记录已花人民币（分），用于 /api/agent/v1/profile/budget 动态演示额度扣减。
let personalDayUsedMinor = 1_360;
let personalMonthUsedMinor = 4_820;
let workspaceDayUsedMinor = 2_450;
let workspaceMonthUsedMinor = 9_640;
const conversationUsedMinor = new Map<string, number>([
  ["conv-trail", 640],
  ["conv-coffee", 120],
]);

let storageUsageState: StorageUsage = {
  revision: 1,
  finalBytes: 24_860_000,
  draftBytes: 68_420_000,
  reclaimableBytes: 41_900_000,
};

const FREE_SERVICE_ORDER: readonly FreeServiceId[] = [
  "pexels", "pixabay", "unsplash", "coverr", "wikimedia", "nasa", "met", "cleveland",
  "archive", "freetouse", "incompetech", "douyin-music", "tiktok-sounds", "newsnow", "edge-tts",
];

const freeServices = new Map<FreeServiceId, FreeServiceSettings>([
  ["pexels", { serviceId: "pexels", revision: 1, enabled: true, credentialConfigured: true, endpoint: "https://api.pexels.com/v1", writeUnavailableReason: null }],
  ["pixabay", { serviceId: "pixabay", revision: 0, enabled: false, credentialConfigured: false, writeUnavailableReason: null }],
  ["unsplash", { serviceId: "unsplash", revision: 0, enabled: false, credentialConfigured: false, writeUnavailableReason: null }],
  ["coverr", { serviceId: "coverr", revision: 0, enabled: false, credentialConfigured: false, writeUnavailableReason: null }],
  ["wikimedia", { serviceId: "wikimedia", revision: 1, enabled: true, writeUnavailableReason: null }],
  ["nasa", { serviceId: "nasa", revision: 0, enabled: false, writeUnavailableReason: null }],
  ["met", { serviceId: "met", revision: 0, enabled: false, writeUnavailableReason: null }],
  ["cleveland", { serviceId: "cleveland", revision: 0, enabled: false, writeUnavailableReason: null }],
  ["archive", { serviceId: "archive", revision: 0, enabled: false, writeUnavailableReason: null }],
  ["freetouse", { serviceId: "freetouse", revision: 0, enabled: false, writeUnavailableReason: null }],
  ["incompetech", { serviceId: "incompetech", revision: 0, enabled: false, writeUnavailableReason: null }],
  ["douyin-music", { serviceId: "douyin-music", revision: 1, enabled: true, writeUnavailableReason: null }],
  ["tiktok-sounds", { serviceId: "tiktok-sounds", revision: 0, enabled: false, writeUnavailableReason: null }],
  ["newsnow", { serviceId: "newsnow", revision: 0, enabled: false, endpoint: null, sourceIds: [], topics: [] }],
  ["edge-tts", { serviceId: "edge-tts", revision: 1, enabled: true, voice: "zh-CN-XiaoxiaoNeural", isDefault: true }],
]);

function edgeServiceSettings(): EdgeTtsSettings {
  return freeServices.get("edge-tts") as EdgeTtsSettings;
}

function buildModelsCatalog(): ModelEntry[] {
  const entries: ModelEntry[] = [];
  for (const conn of providerConnections) {
    if (!conn.enabled || !conn.credentialConfigured) continue;
    for (const item of conn.models) {
      if (!item.enabled) continue;
      const meta = CONNECTION_MODEL_META.get(item.id);
      const binding: ModelBinding = meta?.binding ?? {
        providerId: conn.protocol,
        modelId: item.modelId,
        connectionId: conn.id,
        configurationRevisionId: `cfg-${item.id}`,
      };
      entries.push({
        binding,
        name: item.name,
        kind: item.kind,
        features: item.features,
        availability: "configured",
        verificationNote: meta?.verificationNote ?? `${conn.name} · ${item.name}`,
        isDefault: item.isDefault,
        connectionName: conn.name,
        ...(meta?.costSummary !== undefined ? { costSummary: meta.costSummary } : {}),
        ...(meta?.externalUnit !== undefined ? { externalUnit: meta.externalUnit } : {}),
        ...(meta?.voices !== undefined ? { voices: meta.voices } : {}),
        ...(meta?.defaultVoiceId !== undefined ? { defaultVoiceId: meta.defaultVoiceId } : {}),
        ...(meta?.capabilitySummary !== undefined ? { capabilitySummary: meta.capabilitySummary } : {}),
      });
    }
  }
  const edge = edgeServiceSettings();
  if (edge.enabled) {
    const voiceEntry = EDGE_VOICES.find(v => v.id === edge.voice);
    const voices: NonNullable<ModelEntry["voices"]> = voiceEntry
      ? EDGE_VOICES
      : [{ id: edge.voice, label: edge.voice }, ...EDGE_VOICES];
    entries.push({
      binding: EDGE_TTS_BINDING,
      name: "Edge 免费配音",
      kind: "speech",
      features: ["免费配音", edge.voice, "词级时间边界", "MP3"],
      availability: "configured",
      verificationNote: `免费配音（edge-tts）：默认音色 ${voiceEntry?.label ?? edge.voice}，输出 MP3 与词级时间边界，费用 ¥0.00。`,
      isDefault: edge.isDefault === true,
      connectionName: "免费服务",
      costSummary: "¥0.00 免费配音",
      defaultVoiceId: edge.voice,
      voices,
    });
  }
  return entries;
}

function buildBootstrap(): Bootstrap {
  return {
    ownerId: PREVIEW_OWNER_ID,
    displayName: profileState.displayName,
    accountRole: "admin",
    models: buildModelsCatalog(),
    skills: initialSkills.map(skill => ({ id: `skill-${skill.id}`, name: skill.name, description: skill.description })),
  };
}

function previewTextCapability(protocol: string, baseUrl: string, modelId: string): TextModelCapability {
  const known = protocol === "openai" && baseUrl === "https://api.openai.com/v1" && modelId === TEXT_GPT54_BINDING.modelId;
  const context = known ? 400_000 : null;
  const output = known ? 16_384 : null;
  const source = known ? "pi_catalog" : null;
  return {
    contextWindow: { reference: context, source, account: null },
    maxOutput: { reference: output, source, account: null },
    thinking: known ? CONNECTION_MODEL_META.get("model-openai-gpt54")?.thinking ?? null : null,
    thinkingSource: source,
    recommendation: { contextWindowTokens: context, maxOutputTokens: output, thinkingLevel: "default" },
    unavailableReason: protocol === "openai" && !known ? "预览目录没有该型号的本地规格。" : null,
    requestOutputMinimum: known ? 16 : null, requestOutputUsesProviderDefault: false,
  };
}

function buildProviderConnectionSettings(): ProviderConnectionSettings {
  const modelStatuses: ProviderConnectionSettings["modelStatuses"] = providerConnections.flatMap(conn =>
    conn.models.map(item => {
      if (item.kind !== "text") return { modelEntryId: item.id, unavailableReason: null, thinking: null };
      const capability = previewTextCapability(conn.protocol, item.baseUrl ?? conn.baseUrl, item.modelId);
      const execution = conn.enabled && conn.credentialConfigured && item.enabled && capability.unavailableReason === null
        && item.contextWindowTokens != null && item.maxOutputTokens != null
        ? { contextWindowTokens: item.contextWindowTokens, maxOutputTokens: item.maxOutputTokens,
          thinkingLevel: item.thinkingLevel && item.thinkingLevel !== "default" ? item.thinkingLevel : capability.thinking?.defaultLevel ?? "off" as const }
        : null;
      return { modelEntryId: item.id, unavailableReason: capability.unavailableReason, thinking: capability.thinking, textCapability: capability, textExecution: execution };
    }),
  );
  return {
    revision: connectionsRevision,
    connections: providerConnections,
    modelStatuses,
  };
}

function buildFreeServicesDirectory(): FreeServiceSettingsDirectory {
  const items = FREE_SERVICE_ORDER.map(id => freeServices.get(id)!);
  const [s0, s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11, s12, s13, s14] = items;
  return {
    services: [s0!, s1!, s2!, s3!, s4!, s5!, s6!, s7!, s8!, s9!, s10!, s11!, s12!, s13!, s14!],
  };
}

function buildBudgetPeriod(limitMinor: number | null, usedMinor: number): BudgetPeriod {
  return {
    limitMinor,
    usedMinor,
    remainingMinor: limitMinor === null ? null : Math.max(0, limitMinor - usedMinor),
  };
}

function buildBudgetSummary(conversationId: string | null): BudgetSummary {
  const userPolicy = budgetPoliciesState.policies.find(p => p.scope === "user" && p.subjectId === PREVIEW_OWNER_ID);
  const wsPolicy = budgetPoliciesState.policies.find(p => p.scope === "workspace" && p.subjectId === "default");
  const convUsed = conversationId === null ? 0 : (conversationUsedMinor.get(conversationId) ?? 0);
  const personal: BudgetUsage = {
    conversation: conversationId === null ? null : buildBudgetPeriod(userPolicy?.conversationLimitMinor ?? null, convUsed),
    day: buildBudgetPeriod(userPolicy?.dayLimitMinor ?? null, personalDayUsedMinor),
    month: buildBudgetPeriod(userPolicy?.monthLimitMinor ?? null, personalMonthUsedMinor),
  };
  const workspace: BudgetUsage = {
    conversation: conversationId === null ? null : buildBudgetPeriod(wsPolicy?.conversationLimitMinor ?? null, convUsed),
    day: buildBudgetPeriod(wsPolicy?.dayLimitMinor ?? null, workspaceDayUsedMinor),
    month: buildBudgetPeriod(wsPolicy?.monthLimitMinor ?? null, workspaceMonthUsedMinor),
  };
  const remainings = [
    personal.conversation?.remainingMinor,
    personal.day.remainingMinor,
    personal.month.remainingMinor,
    workspace.conversation?.remainingMinor,
    workspace.day.remainingMinor,
    workspace.month.remainingMinor,
  ].filter((value): value is number => typeof value === "number");
  return {
    currency: "CNY",
    timeZone: PREVIEW_TIME_ZONE,
    conversationId,
    personal,
    workspace,
    effectiveRemainingMinor: remainings.length > 0 ? Math.min(...remainings) : null,
  };
}

// —— 提案报价计算与换绑逻辑 ——

function modelEntryByRevision(configRevisionId: string): ModelEntry | undefined {
  return buildModelsCatalog().find(entry => entry.binding.configurationRevisionId === configRevisionId);
}

function modelLabelFromEntry(entry: ModelEntry): ProposalModelLabel {
  return {
    configurationRevisionId: entry.binding.configurationRevisionId,
    connectionName: entry.connectionName ?? entry.binding.providerId,
    modelName: entry.name,
    ...(entry.costSummary !== undefined ? { costSummary: entry.costSummary } : {}),
    ...(entry.externalUnit !== undefined ? { externalUnit: entry.externalUnit } : {}),
    ...(entry.defaultVoiceId !== undefined ? { defaultVoiceId: entry.defaultVoiceId } : {}),
  };
}

function collectModelLabels(spec: ProductionSpec): ProposalModelLabel[] {
  const byRev = new Map<string, ProposalModelLabel>();
  const addBinding = (binding: ModelBinding | null | undefined) => {
    if (!binding || byRev.has(binding.configurationRevisionId)) return;
    const entry = modelEntryByRevision(binding.configurationRevisionId);
    if (entry) byRev.set(binding.configurationRevisionId, modelLabelFromEntry(entry));
  };
  for (const op of spec.operations) {
    if (op.model) addBinding(op.model);
  }
  if (spec.defaultsAtPrepare) {
    addBinding(spec.defaultsAtPrepare.video);
    addBinding(spec.defaultsAtPrepare.music);
    addBinding(spec.defaultsAtPrepare.image);
    addBinding(spec.defaultsAtPrepare.speech);
  }
  return [...byRev.values()];
}

function quoteOperationForModel(
  op: Exclude<OperationSpec, { kind: "render" }>,
  targetModel: ModelBinding,
  voiceId?: string,
): Exclude<OperationSpec, { kind: "render" }> {
  const quoteExpires = new Date(Date.now() + 90 * 60 * 1000).toISOString();
  const quotedAt = new Date().toISOString();

  if (op.kind === "video") {
    if (targetModel.providerId === "colab") {
      const { externalQuote: _drop, ...rest } = op;
      return {
        ...rest,
        model: targetModel,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "estimate",
      };
    }
    if (targetModel.providerId === "flow-browser") {
      const credits = op.parameters.durationSeconds === 15 ? 60 : 24;
      const externalQuote: ExternalMembershipQuote = {
        channel: "flow_video",
        quoteId: `flow-vq-${previewDigest(`${op.operationId}:${targetModel.configurationRevisionId}:${op.parameters.durationSeconds}`).slice(0, 10)}`,
        credits,
        maxCredits: credits,
        unit: "flow_video_credits",
        outputCount: 1,
        observedBalance: 1000,
        expiresAt: quoteExpires,
        quotedAt,
        inputDigest: previewDigest(JSON.stringify(op.inputs)),
      };
      return {
        ...op,
        model: targetModel,
        quotePerAttempt: { currency: "CNY", amountMinor: 0 },
        priceKind: "estimate",
        externalQuote,
      };
    }
    // 火山方舟 Seedance 2.0：720p ¥1.51/秒（151 分/秒）确定性估价
    const { externalQuote: _drop, ...rest } = op;
    return {
      ...rest,
      model: targetModel,
      quotePerAttempt: { currency: "CNY", amountMinor: op.parameters.durationSeconds * 151 },
      priceKind: "estimate",
    };
  }

  if (op.kind === "music") {
    const { externalQuote: _drop, ...rest } = op;
    return { ...rest, model: targetModel };
  }

  if (op.kind === "image") {
    return {
      ...op,
      model: targetModel,
      quotePerAttempt: { currency: "CNY", amountMinor: 60 },
      priceKind: "estimate",
    };
  }

  // speech
  const entry = modelEntryByRevision(targetModel.configurationRevisionId);
  const nextVoice = voiceId ?? entry?.defaultVoiceId ?? op.parameters.voiceId;
  if (targetModel.providerId === "edge-tts") {
    return {
      ...op,
      model: targetModel,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      parameters: { ...op.parameters, voiceId: nextVoice },
    };
  }
  const textLen = op.inputs.reduce((sum, ref) => sum + (ref.kind === "text" ? [...ref.text].length : 30), 0);
  const amountMinor = Math.max(2, Math.ceil((textLen * 2 * 350 * 100) / 1_000_000));
  return {
    ...op,
    model: targetModel,
    quotePerAttempt: { currency: "CNY", amountMinor },
    priceKind: "estimate",
    parameters: { format: "mp3", voiceId: nextVoice },
  };
}

function summarizeProposalPricing(spec: ProductionSpec): { maxSpendMinor: number; priceDisclosure: string } {
  const cnyMinor = spec.operations.reduce((sum, op) => sum + (op.quotePerAttempt.amountMinor ?? 0) * op.maxCreateAttempts, 0);
  const parts: string[] = [];
  const colabCount = spec.operations.filter(op => op.model?.providerId === "colab").length;
  const flowVideoCredits = spec.operations.reduce(
    (sum, op) => sum + (op.kind === "video" && op.externalQuote?.unit === "flow_video_credits" ? (op.externalQuote.credits ?? 0) : 0),
    0,
  );
  const flowMusicCredits = spec.operations.reduce(
    (sum, op) => sum + (op.kind === "music" && op.externalQuote?.unit === "flow_music_credits" ? (op.externalQuote.credits ?? 0) : 0),
    0,
  );
  const arkVideoOps = spec.operations.filter(op => op.kind === "video" && op.model?.providerId === "ark").length;
  const seedreamOps = spec.operations.filter(op => op.kind === "image" && op.model?.providerId === "ark").length;
  const minimaxSpeechOps = spec.operations.filter(op => op.kind === "speech" && op.model?.providerId === "minimax").length;
  const edgeSpeechOps = spec.operations.filter(op => op.kind === "speech" && op.model?.providerId === "edge-tts").length;

  if (colabCount > 0) {
    parts.push(`Google Colab LTX-2.5（${colabCount} 镜）消耗账户计算单元（CU），人民币 API 费用为 ¥0.00，阶段估算与余额差分开记录。`);
  }
  if (flowVideoCredits > 0) {
    parts.push(`Google Flow Omni 1.2 Flash 模拟总价 ${flowVideoCredits} Flow 视频积分（与音乐积分独立核算，人民币 API ¥0.00）。`);
  }
  if (flowMusicCredits > 0) {
    parts.push(`Google Flow Lyria 模拟总价 ${flowMusicCredits} Flow Music 积分（独立配乐不进字幕管线，人民币 API ¥0.00）。`);
  }
  if (arkVideoOps > 0) {
    parts.push(`火山方舟 Seedance 2.0 按冻结秒数 × ¥1.51/秒（720p）估价，实际以供应商账单为准。`);
  }
  if (seedreamOps > 0) {
    parts.push(`火山方舟 Seedream 单图 2560×1440 按 ¥0.60/张 估价。`);
  }
  if (minimaxSpeechOps > 0) {
    parts.push(`MiniMax Speech 2.8 HD 按冻结文本计费字符 × ¥350/百万字符 向上取分估价。`);
  }
  if (edgeSpeechOps > 0) {
    parts.push(`Edge 免费配音费用 ¥0.00，输出 MP3 与词级时间边界。`);
  }
  parts.push("本地合成与剪辑封装费用 ¥0.00。");
  if (spec.operations.some(op => op.kind === "music" && !op.externalQuote)) parts.push("Flow Music 未读取到本次总价，不可提交。");
  return { maxSpendMinor: cnyMinor, priceDisclosure: "【模拟报价】" + parts.join(" ") };
}

function finalizeProposalSpec(
  base: Omit<Proposal, "digest" | "priceDisclosure"> & { spec: ProductionSpec },
): Proposal {
  const { maxSpendMinor, priceDisclosure } = summarizeProposalPricing(base.spec);
  const spec: ProductionSpec = {
    ...base.spec,
    maxSpend: { currency: "CNY", amountMinor: maxSpendMinor },
    modelLabels: collectModelLabels(base.spec),
  };
  return {
    ...base,
    acceptanceBlocker: spec.operations.some(op => op.kind === "music" && !op.externalQuote)
      ? { code: "CAPABILITY_UNAVAILABLE", action: "configure_capability", message: "未获得本次音乐积分报价，不能提交。" } : base.acceptanceBlocker,
    spec,
    priceDisclosure,
    digest: previewDigest(JSON.stringify(spec)),
  };
}

// —— 会话、修订、审阅历史与运行态存储 ——

interface MockState {
  conversation: Conversation;
  messages: Message[];
  artifacts: ArtifactHead[];
  works: Work[];
  runs: Run[];
  proposals: Proposal[];
  materialBatches: MaterialBatchIndexItem[];
  activeRequestId: string | null;
}

const states = new Map<string, MockState>();
const revisions = new Map<string, ArtifactRevision>();
const materialBatchBodies = new Map<string, MaterialBatch>();
const approvalHistories = new Map<string, ReviewApprovalHistoryItem[]>();
const latestFeedbackByItem = new Map<string, Message>();
const rebindReceipts = new Map<string, Proposal>();
const acceptReceipts = new Map<string, AdmissionReceipt>();
const blobTexts = new Map<string, string>([
  ["preview-blob-project", "// Frame 预览工程时间线（按原字节读回渲染）\nexport const timeline = { fps: 24, width: 1280, height: 720, shots: [\"ridge\", \"forest\", \"rest\"] };\n"],
]);

let eventSequence = 0;
let commandSequence = 0;
let createdSequence = 40;

const nextId = (prefix: string): string => `${prefix}-${++commandSequence}`;
const approvalKey = (workId: string, groupId: string, itemId: string) => `${workId}:${groupId}:${itemId}`;

const message = (options: Partial<Message> & Pick<Message, "id" | "role" | "text">): Message => ({
  requestId: null,
  state: "completed",
  revision: 1,
  target: null,
  createdAt: SEED_TIME,
  createdSequence: ++createdSequence,
  references: { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] },
  kind: "chat",
  feedback: null,
  librarySelections: [],
  ...options,
});

function registerRevision(
  artifactId: string,
  revisionId: string,
  revisionNumber: number,
  content: ArtifactRevision["content"],
  extra: Partial<Pick<ArtifactRevision, "baseRevisionId" | "requestId" | "runId" | "creationBinding">> = {},
): ArtifactRevision {
  const revision: ArtifactRevision = {
    artifactId,
    revisionId,
    revisionNumber,
    baseRevisionId: extra.baseRevisionId ?? null,
    requestId: extra.requestId ?? "req-seed",
    runId: extra.runId ?? null,
    digest: previewDigest(`${artifactId}:${revisionId}:${revisionNumber}`),
    content,
    createdAt: SEED_TIME,
    ...(extra.creationBinding !== undefined ? { creationBinding: extra.creationBinding } : {}),
  };
  revisions.set(`${artifactId}:${revisionId}`, revision);
  return revision;
}

function sourceOf(revision: ArtifactRevision) {
  return {
    kind: "artifact_revision" as const,
    artifactId: revision.artifactId,
    revisionId: revision.revisionId,
    digest: revision.digest,
  };
}

function seedStates(): void {
  states.clear();
  revisions.clear();
  materialBatchBodies.clear();
  approvalHistories.clear();
  latestFeedbackByItem.clear();
  rebindReceipts.clear();
  acceptReceipts.clear();
  const proposalExpiry = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

  // —— 1. 会话一：conv-trail（默认进入页：多作品双区总览 + Colab/Flow/Seedance 可换绑提案） ——
  const trailScriptRev = registerRevision("art-trail-script", "rev-trail-script-1", 1, {
    format: "markdown",
    text: "# 沿山径出发\n\n**镜头一** 晨光从山脊后面漫上来，小径先亮起来。\n\n**镜头二** 走进树林，脚步声和鸟鸣叠在一起，风把光斑吹得晃动。\n\n**旁白**\n> 不必赶路。山把风景留给走得慢的人。",
    narrationText: "不必赶路。山把风景留给走得慢的人。",
  });
  const trailPlanRev1 = registerRevision("art-trail-plan", "rev-trail-plan-1", 1, {
    format: "markdown",
    text: "## 画面与声音方案 v1\n\n- **0–6s 山脊晨光**：远景慢推，保留轻风环境声。\n- **6–12s 树林光斑**：跟拍脚步与叶影。\n- **12–18s 停留收尾**：旁白落句后留白 2 秒。",
    narrationText: "不必赶路。山把风景留给走得慢的人。",
  });
  const trailPlanRev2 = registerRevision("art-trail-plan", "rev-trail-plan-2", 2, {
    format: "markdown",
    text: "## 画面与声音方案 v2（待确认）\n\n- **0–6s 山脊晨光**：改用缓慢侧移镜头，突出清晨薄雾层次。\n- **6–12s 树林光斑**：补一段低饱和林间穿梭镜头，配轻缓木吉他底噪。\n- **12–18s 停留收尾**：旁白放慢 8%，画面定格于远山轮廓。",
    narrationText: "不必赶路。山把风景留给走得慢的人。",
  }, { baseRevisionId: "rev-trail-plan-1" });
  const trailVideoRev = registerRevision("art-trail-video", "rev-trail-video-1", 1, {
    format: "media",
    blobId: "preview-blob-trail-video",
    mimeType: "video/mp4",
    durationMs: 18_000,
    sources: [{
      provider: "pexels",
      assetId: "trail-ridge",
      title: "沿山径出发",
      sourceUrl: "https://www.pexels.com/video/trail-ridge/",
      creatorName: "预览素材作者",
      creatorUrl: null,
      licenseUrl: "https://www.pexels.com/license/",
      acquiredAt: SEED_TIME,
    }],
  }, { runId: "run-trail-1" });
  const trailVoiceRev = registerRevision("art-trail-voice", "rev-trail-voice-1", 1, {
    format: "media",
    blobId: "preview-blob-trail-voice",
    mimeType: "audio/mpeg",
    durationMs: 17_200,
    dub: {
      text: "不必赶路。山把风景留给走得慢的人。",
      voice: "zh-CN-XiaoxiaoNeural",
      rate: "+0%",
      granularity: "sentence",
      boundaries: [
        { text: "不必赶路。", offsetMs: 320, durationMs: 2_100 },
        { text: "山把风景留给走得慢的人。", offsetMs: 2_780, durationMs: 4_850 },
      ],
    },
  });

  const starts = [1, 2].map(i => sourceOf(registerRevision(`art-teaser-start-${i}`, `rev-teaser-start-${i}`, 1,
    { format: "media", blobId: `preview-start-${i}`, mimeType: "image/png", durationMs: null })));
  const teaserScriptRev = registerRevision("art-teaser-script", "rev-teaser-script-1", 1, {
    format: "markdown",
    text: "# 山径双镜开场预告\n\n**开场钩子**：天刚亮时，山径比人先醒来。\n\n**核心旁白**：不必赶路，山把风景留给走得慢的人。",
    narrationText: "不必赶路，山把风景留给走得慢的人。",
  });
  const teaserStoryboardRev = registerRevision("art-teaser-storyboard", "rev-teaser-storyboard-1", 1, {
    format: "markdown",
    text: "## 分镜提示词 v1（待确认）\n\n1. **镜头 1（5s · 16:9 · 720p）**：晨光从山脊背后缓缓升起，薄雾贴着松林流动，电影感慢推镜头。\n2. **镜头 2（5s · 16:9 · 720p）**：林间小径光斑微晃，低机位缓慢跟拍，清晨逆光。\n3. **配音**：Edge 免费配音（晓晓）或按次改选 MiniMax 温润男声。",
  });

  const trailScriptSource = sourceOf(trailScriptRev);
  const trailPlanSource1 = sourceOf(trailPlanRev1);
  const trailPlanSource2 = sourceOf(trailPlanRev2);
  const trailVideoSource = sourceOf(trailVideoRev);
  const trailVoiceSource = sourceOf(trailVoiceRev);
  const teaserScriptSource = sourceOf(teaserScriptRev);
  const teaserStoryboardSource = sourceOf(teaserStoryboardRev);

  const trailProposal = finalizeProposalSpec({
    id: "prop-trail-v2",
    conversationId: "conv-trail",
    state: "ready",
    expiresAt: proposalExpiry,
    acceptedRunId: null,
    revision: 1,
    acceptanceBlocker: null,
    spec: {
      type: "paid_production",
      workId: "work-trail-teaser",
      title: "山径双镜开场预告 · 多通道样片提案",
      purpose: "preview",
      scope: "每张首帧生成 5 秒，配旁白并本地合成 10 秒 720p 样片；不兼容的型号不可换绑",
      requestSource: { requestId: "req-trail-proposal", messageId: "msg-trail-3" },
      inputSources: [teaserScriptSource, ...starts],
      reviewInputs: [{
        groupId: "group-teaser-content",
        itemId: "item-teaser-script",
        source: teaserScriptSource,
        confirmationId: "confirm-teaser-script",
      }],
      outputTarget: {
        group: { mode: "create", key: "teaser-video-group", title: "开场样片", nextIntent: "审片满意后可直接定稿入库" },
        item: { mode: "create", key: "teaser-video-item", label: "开场样片成片", role: "video", required: true },
      },
      operations: [
        quoteOperationForModel({
          operationId: "op-teaser-shot-1",
          outputSlot: "video",
          kind: "video",
          inputs: [{ kind: "text", text: "晨光从山脊背后缓缓升起，薄雾贴着松林流动，电影感慢推镜头，自然暖色调" }, starts[0]!],
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "estimate",
          model: COLAB_LTX_BINDING,
          parameters: { firstFrameSlot: 1, durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        }, COLAB_LTX_BINDING),
        quoteOperationForModel({
          operationId: "op-teaser-shot-2",
          outputSlot: "video",
          kind: "video",
          inputs: [{ kind: "text", text: "林间小径光斑微晃，脚步踩过落叶特写，低机位缓慢跟拍，柔和清晨逆光" }, starts[1]!],
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "estimate",
          model: COLAB_LTX_BINDING,
          parameters: { firstFrameSlot: 1, durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        }, COLAB_LTX_BINDING),
        quoteOperationForModel({
          operationId: "op-teaser-speech",
          outputSlot: "audio",
          kind: "speech",
          inputs: [{ kind: "text", text: "不必赶路，山把风景留给走得慢的人。" }],
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "bounded",
          model: EDGE_TTS_BINDING,
          parameters: { voiceId: "zh-CN-XiaoxiaoNeural", format: "mp3" },
        }, EDGE_TTS_BINDING),
        {
          operationId: "op-teaser-render",
          outputSlot: "final",
          kind: "render",
          inputs: [
            { kind: "operation_output", producerOperationId: "op-teaser-shot-1", outputSlot: "video" },
            { kind: "operation_output", producerOperationId: "op-teaser-shot-2", outputSlot: "video" },
            { kind: "operation_output", producerOperationId: "op-teaser-speech", outputSlot: "audio" },
          ],
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "bounded",
          model: null,
          parameters: {
            format: "mp4",
            width: 1280,
            height: 720,
            fps: 24,
            assembly: "narrated_concat",
            videoInputSlots: [0, 1],
            narrationInputSlot: 2,
            durationPolicy: "preserve_all",
            fitMode: "cover_crop",
          },
        },
      ],
      finalOutput: { operationId: "op-teaser-render", outputSlot: "final" },
      maxSpend: { currency: "CNY", amountMinor: 0 },
      defaultsAtPrepare: {
        video: COLAB_LTX_BINDING,
        music: FLOW_LYRIA_BINDING,
        image: SEEDREAM_BINDING,
        speech: EDGE_TTS_BINDING,
      },
      selectionSources: [
        { operationId: "op-teaser-shot-1", source: "default" },
        { operationId: "op-teaser-shot-2", source: "default" },
        { operationId: "op-teaser-speech", source: "default" },
      ],
    },
  });

  approvalHistories.set(approvalKey("work-trail", "group-trail-content", "item-trail-script"), [{
    confirmationId: "confirm-trail-script",
    source: trailScriptSource,
    action: "approve",
    approvedAt: SEED_TIME,
    revisionNumber: 1,
  }]);
  approvalHistories.set(approvalKey("work-trail", "group-trail-content", "item-trail-plan"), [{
    confirmationId: "confirm-trail-plan-1",
    source: trailPlanSource1,
    action: "approve",
    approvedAt: SEED_TIME,
    revisionNumber: 1,
  }]);
  approvalHistories.set(approvalKey("work-trail", "group-trail-video", "item-trail-video"), [{
    confirmationId: "confirm-trail-video",
    source: trailVideoSource,
    action: "finalize_video",
    approvedAt: SEED_TIME,
    revisionNumber: 1,
  }]);
  approvalHistories.set(approvalKey("work-trail-teaser", "group-teaser-content", "item-teaser-script"), [{
    confirmationId: "confirm-teaser-script",
    source: teaserScriptSource,
    action: "approve",
    approvedAt: SEED_TIME,
    revisionNumber: 1,
  }]);

  states.set("conv-trail", {
    conversation: { id: "conv-trail", title: "山径慢走 · 秋日短片合集", revision: 4, updatedAt: SEED_TIME },
    messages: [
      message({
        id: "msg-trail-1",
        role: "user",
        text: "帮我做一条 18 秒的山径短片，节奏慢一点，旁白从感受出发；再顺手拆一条双镜开场预告做多通道样片比对。",
      }),
      message({
        id: "msg-trail-2",
        role: "assistant",
        text: "主片第一版成片已定稿入库，同时为你更新了「镜头与声音方案 v2」和「旁白配音 v1」放在待确认区。你可以对照已确认版本直接审阅，也可以看右侧新拆出的双镜开场预告。",
        references: {
          artifacts: [
            { artifactId: "art-trail-script", revisionId: "rev-trail-script-1" },
            { artifactId: "art-trail-plan", revisionId: "rev-trail-plan-2" },
            { artifactId: "art-trail-video", revisionId: "rev-trail-video-1" },
          ],
          proposalIds: [],
          runIds: ["run-trail-1"],
          materialBatchIds: ["batch-trail-1"],
        },
      }),
      message({
        id: "msg-trail-3",
        role: "assistant",
        text: "「山径双镜开场预告」的制作提案已准备好：默认预选 Google Colab · LTX-2.5 与 Edge 免费配音。本方案有首帧，每镜 5 秒。Flow 可另做 15 秒纯文本镜头。这里的报价仅作演示。",
        references: {
          artifacts: [{ artifactId: "art-teaser-storyboard", revisionId: "rev-teaser-storyboard-1" }],
          proposalIds: [trailProposal.id],
          runIds: [],
          materialBatchIds: [],
        },
      }),
    ],
    artifacts: [
      { id: "art-trail-script", title: "山径脚本 v1", kind: "script", revisionId: "rev-trail-script-1", revisionNumber: 1, workId: "work-trail", updatedAt: SEED_TIME },
      { id: "art-trail-plan", title: "山径镜头与声音方案", kind: "script", revisionId: "rev-trail-plan-2", revisionNumber: 2, workId: "work-trail", updatedAt: SEED_TIME },
      { id: "art-trail-video", title: "山径成片 v1", kind: "video", revisionId: "rev-trail-video-1", revisionNumber: 1, workId: "work-trail", updatedAt: SEED_TIME },
      { id: "art-trail-voice", title: "山径旁白配音", kind: "audio", revisionId: "rev-trail-voice-1", revisionNumber: 1, workId: "work-trail", updatedAt: SEED_TIME },
      { id: "art-teaser-script", title: "开场预告金句", kind: "script", revisionId: "rev-teaser-script-1", revisionNumber: 1, workId: "work-trail-teaser", updatedAt: SEED_TIME },
      { id: "art-teaser-storyboard", title: "开场分镜提示词", kind: "prompt", revisionId: "rev-teaser-storyboard-1", revisionNumber: 1, workId: "work-trail-teaser", updatedAt: SEED_TIME },
    ],
    works: [
      {
        id: "work-trail",
        title: "山径慢走短片",
        revision: 3,
        createdAt: SEED_TIME,
        updatedAt: SEED_TIME,
        reviewGroups: [
          {
            id: "group-trail-content",
            title: "内容与声音方案",
            revision: 2,
            nextIntent: "确认新版方案与配音后可重新合成",
            items: [
              {
                id: "item-trail-script",
                label: "脚本",
                role: "content",
                required: true,
                draft: trailScriptSource,
                approved: trailScriptSource,
                finalizedSource: null,
                confirmationId: "confirm-trail-script",
                approvedAt: SEED_TIME,
              },
              {
                id: "item-trail-plan",
                label: "镜头与声音方案",
                role: "plan",
                required: true,
                draft: trailPlanSource2,
                approved: trailPlanSource1,
                finalizedSource: null,
                confirmationId: "confirm-trail-plan-1",
                approvedAt: SEED_TIME,
              },
              {
                id: "item-trail-voice",
                label: "旁白配音",
                role: "voice",
                required: false,
                draft: trailVoiceSource,
                approved: null,
                finalizedSource: null,
                confirmationId: null,
                approvedAt: null,
              },
            ],
          },
          {
            id: "group-trail-video",
            title: "成片定稿",
            revision: 1,
            nextIntent: null,
            items: [{
              id: "item-trail-video",
              label: "18 秒山径成片",
              role: "video",
              required: true,
              draft: trailVideoSource,
              approved: trailVideoSource,
              finalizedSource: trailVideoSource,
              confirmationId: "confirm-trail-video",
              approvedAt: SEED_TIME,
            }],
          },
        ],
      },
      {
        id: "work-trail-teaser",
        ...(new URLSearchParams(location.search).has("edit") && new URLSearchParams(location.search).get("edit") !== "direct" ? { editJobId: "preview-cut" } : {}),
        title: "山径双镜开场预告",
        revision: 1,
        createdAt: SEED_TIME,
        updatedAt: SEED_TIME,
        reviewGroups: [{
          id: "group-teaser-content",
          title: "开场文案与分镜",
          revision: 1,
          nextIntent: "认可分镜提示词后即可在左侧提案卡确认制作",
          items: [
            {
              id: "item-teaser-script",
              label: "开场金句",
              role: "content",
              required: true,
              draft: teaserScriptSource,
              approved: teaserScriptSource,
              finalizedSource: null,
              confirmationId: "confirm-teaser-script",
              approvedAt: SEED_TIME,
            },
            {
              id: "item-teaser-storyboard",
              label: "镜头分镜提示词",
              role: "storyboard",
              required: true,
              draft: teaserStoryboardSource,
              approved: null,
              finalizedSource: null,
              confirmationId: null,
              approvedAt: null,
            },
          ],
        }],
      },
    ],
    runs: [{
      id: "run-trail-1",
      conversationId: "conv-trail",
      workId: "work-trail",
      snapshotId: "snap-trail-1",
      revision: 2,
      state: "succeeded",
      finance: null,
      inputRevisions: [{ artifactId: "art-trail-script", revisionId: "rev-trail-script-1" }],
      outputRevisions: [
        { artifactId: "art-trail-video", revisionId: "rev-trail-video-1" },
        { artifactId: "art-trail-voice", revisionId: "rev-trail-voice-1" },
      ],
      colabTiming: { firstPlayableMs: 14_800, allShotsPlayableMs: 28_200, finalOutputPlayableMs: 31_500 },
      operations: [
        {
          operationId: "op-trail-video",
          kind: "video",
          state: "succeeded",
          media: trailVideoRev.content.format === "media" ? trailVideoRev.content : null,
          usage: {
            mediaDurationMs: 18_000,
            width: 1280,
            height: 720,
            resolution: "720p",
            externalUnit: "colab_cu",
            estimatedExternalAmount: 0.42,
            accelerator: "NVIDIA H100 80GB HBM3",
            cacheSource: "drive_cache",
            stageTimingsMs: {
              queueAllocMs: 2_100,
              runtimeSetupMs: 3_400,
              driveMountMs: 1_900,
              weightFetchMs: 900,
              inferenceMs: 7_200,
              encodeMs: 650,
              downloadMs: 550,
              releaseMs: 320,
            },
            colab: {
              requestedGpu: "H100",
              assignedGpu: "H100",
              measurementSource: "remote_worker",
              driveMounted: true,
              driveWeightCache: { resolvedRevision: "69ecadd4932572caf956135d41cbcdbd697aa442", reusedFiles: 5, downloadedFiles: 0 },
              runtimeReleased: true,
              vaeVariant: "diff",
              quantization: "none",
              vramGiB: 80,
            },
          },
        },
        {
          operationId: "op-trail-voice",
          kind: "speech",
          state: "succeeded",
          media: trailVoiceRev.content.format === "media" ? trailVoiceRev.content : null,
        },
        {
          operationId: "op-trail-render",
          kind: "render",
          state: "succeeded",
          media: trailVideoRev.content.format === "media" ? trailVideoRev.content : null,
        },
      ],
      segments: [],
      createdAt: SEED_TIME,
      updatedAt: SEED_TIME,
      issue: null,
      title: "山径慢走短片 · Colab H100 成片",
      origin: { kind: "local_request", requestId: "req-trail-1" },
    }],
    proposals: [trailProposal],
    materialBatches: [{
      batchId: "batch-trail-1",
      requestId: "req-trail-search",
      messageId: "msg-trail-2",
      query: { provider: "pexels", kind: "video", query: "mountain trail forest", limit: 6 },
      retrievedAt: SEED_TIME,
      resultCount: candidates.length,
    }],
    activeRequestId: null,
  });

  materialBatchBodies.set("batch-trail-1", {
    batchId: "batch-trail-1",
    workId: "work-trail",
    revision: 1,
    requestId: "req-trail-search",
    toolCallId: "call-trail-search",
    query: { provider: "pexels", kind: "video", query: "mountain trail forest", limit: 6 },
    retrievedAt: SEED_TIME,
    results: candidates.map((candidate, index) => ({
      candidateId: `cand-${index + 1}`,
      provider: "pexels" as const,
      providerAssetId: `pexels-${index + 1}`,
      kind: candidate.kind,
      title: candidate.name,
      sourceUrl: candidate.image,
      creatorName: "预览素材作者",
      creatorUrl: null,
      previewUrl: candidate.image,
      width: 1280,
      height: 720,
      durationMs: candidate.kind === "video" ? 6_000 : null,
      licenseUrl: "https://www.pexels.com/license/",
      licenseName: "Pexels License",
    })),
    messageId: "msg-trail-2",
  });

  // —— 2. 会话二：conv-coffee（双区审阅 + Google Flow Omni / Lyria + Seedream 混合报价提案） ——
  const coffeeScriptRev1 = registerRevision("art-coffee-script", "rev-coffee-script-1", 1, {
    format: "markdown",
    text: "# 清晨的咖啡\n\n**镜头一** 水流贴着杯壁转圈，声音先醒过来。\n\n**镜头二** 光落在台面上，杯口的气慢慢散。\n\n**旁白**\n> 一天不必从匆忙开始。",
    narrationText: "一天不必从匆忙开始。",
  });
  const coffeeScriptRev2 = registerRevision("art-coffee-script", "rev-coffee-script-2", 2, {
    format: "markdown",
    text: "# 清晨的咖啡（v2 精简版 · 待确认）\n\n**镜头一** 细水流落入滤杯，热气先漫过画面。\n\n**镜头二** 晨光斜照台面，杯沿微颤。\n\n**旁白**\n> 给清晨留三分钟，不必从匆忙开始。",
    narrationText: "给清晨留三分钟，不必从匆忙开始。",
  }, { baseRevisionId: "rev-coffee-script-1" });
  const coffeeVoiceRev = registerRevision("art-coffee-voice", "rev-coffee-voice-1", 1, {
    format: "media",
    blobId: "preview-blob-coffee-voice",
    mimeType: "audio/mpeg",
    durationMs: 16_500,
    dub: {
      text: "一天不必从匆忙开始。",
      voice: "zh-CN-YunxiNeural",
      rate: "+0%",
      granularity: "sentence",
      boundaries: [{ text: "一天不必从匆忙开始。", offsetMs: 240, durationMs: 2_600 }],
    },
  });
  const coffeeVideoRev = registerRevision("art-coffee-video", "rev-coffee-video-1", 1, {
    format: "media",
    blobId: "preview-blob-coffee-video",
    mimeType: "video/mp4",
    durationMs: 20_000,
  });

  const coffeeScriptSource1 = sourceOf(coffeeScriptRev1);
  const coffeeScriptSource2 = sourceOf(coffeeScriptRev2);
  const coffeeVoiceSource = sourceOf(coffeeVoiceRev);
  const coffeeVideoSource = sourceOf(coffeeVideoRev);

  const coffeeProposal = finalizeProposalSpec({
    id: "prop-coffee-v1",
    conversationId: "conv-coffee",
    state: "ready",
    expiresAt: proposalExpiry,
    acceptedRunId: null,
    revision: 1,
    acceptanceBlocker: null,
    spec: {
      type: "paid_production",
      workId: "work-coffee",
      title: "清晨手冲咖啡 · Flow Omni + Lyria 配乐 + Seedream 封面",
      purpose: "preview",
      scope: "使用 Google Flow Omni 1.2 Flash 生成 15 秒手冲特写，Google Flow Lyria 生成独立配乐，火山方舟 Seedream 生成 16:9 封面",
      requestSource: { requestId: "req-coffee-proposal", messageId: "msg-coffee-2" },
      inputSources: [coffeeScriptSource1],
      reviewInputs: [{
        groupId: "group-coffee-content",
        itemId: "item-coffee-script",
        source: coffeeScriptSource1,
        confirmationId: "confirm-coffee-script",
      }],
      outputTarget: {
        group: { mode: "existing", groupId: "group-coffee-preview" },
        item: { mode: "existing", itemId: "item-coffee-video" },
      },
      operations: [
        quoteOperationForModel({
          operationId: "op-coffee-video",
          outputSlot: "video",
          kind: "video",
          inputs: [{ kind: "text", text: "清晨厨房手冲咖啡细水流特写，热气在逆光中缓缓升起，浅景深电影感" }],
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "estimate",
          model: FLOW_OMNI_BINDING,
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
        }, FLOW_OMNI_BINDING),
        quoteOperationForModel({
          operationId: "op-coffee-music",
          outputSlot: "music",
          kind: "music",
          inputs: [{ kind: "text", text: "温暖清晨原声木吉他与轻柔钢琴 Lo-fi 纯音乐，舒缓不抢人声" }],
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "estimate",
          model: FLOW_LYRIA_BINDING,
          parameters: { format: "mp3", instrumental: true, durationSeconds: 20, outputCount: 1 },
        }, FLOW_LYRIA_BINDING),
        quoteOperationForModel({
          operationId: "op-coffee-cover",
          outputSlot: "image",
          kind: "image",
          inputs: [{ kind: "text", text: "清晨阳光斜照的木质咖啡台面，手冲壶与陶瓷杯，极简胶片质感封面" }],
          maxCreateAttempts: 1,
          quotePerAttempt: { currency: "CNY", amountMinor: 60 },
          priceKind: "estimate",
          model: SEEDREAM_BINDING,
          parameters: { aspectRatio: "16:9", resolution: "2560x1440" },
        }, SEEDREAM_BINDING),
      ],
      finalOutput: { operationId: "op-coffee-video", outputSlot: "video" },
      maxSpend: { currency: "CNY", amountMinor: 60 },
      defaultsAtPrepare: {
        video: COLAB_LTX_BINDING,
        music: FLOW_LYRIA_BINDING,
        image: SEEDREAM_BINDING,
        speech: EDGE_TTS_BINDING,
      },
      selectionSources: [
        { operationId: "op-coffee-video", source: "user_named" },
        { operationId: "op-coffee-music", source: "default" },
        { operationId: "op-coffee-cover", source: "default" },
      ],
    },
  });

  approvalHistories.set(approvalKey("work-coffee", "group-coffee-content", "item-coffee-script"), [{
    confirmationId: "confirm-coffee-script",
    source: coffeeScriptSource1,
    action: "approve",
    approvedAt: SEED_TIME,
    revisionNumber: 1,
  }]);
  approvalHistories.set(approvalKey("work-coffee", "group-coffee-content", "item-coffee-voice"), [{
    confirmationId: "confirm-coffee-voice",
    source: coffeeVoiceSource,
    action: "approve",
    approvedAt: SEED_TIME,
    revisionNumber: 1,
  }]);

  states.set("conv-coffee", {
    conversation: { id: "conv-coffee", title: "清晨咖啡小事", revision: 2, updatedAt: SEED_TIME },
    messages: [
      message({ id: "msg-coffee-1", role: "user", text: "想做一条清晨手冲咖啡短视频，试试 Flow Omni 1.2 Flash 画面 + Lyria 配乐，再配一张 Seedream 封面。" }),
      message({
        id: "msg-coffee-2",
        role: "assistant",
        text: "手冲脚本 v2 与样片预览都已放进待确认区。Flow Omni 1.2 Flash + Lyria + Seedream 的混合多通道提案中，音乐缺少单次总价，不能提交。视频是 15 秒纯文本镜头，不能直接换成 Colab。",
        references: {
          artifacts: [
            { artifactId: "art-coffee-script", revisionId: "rev-coffee-script-2" },
            { artifactId: "art-coffee-video", revisionId: "rev-coffee-video-1" },
          ],
          proposalIds: [coffeeProposal.id],
          runIds: [],
          materialBatchIds: [],
        },
      }),
    ],
    artifacts: [
      { id: "art-coffee-script", title: "手冲咖啡脚本", kind: "script", revisionId: "rev-coffee-script-2", revisionNumber: 2, workId: "work-coffee", updatedAt: SEED_TIME },
      { id: "art-coffee-voice", title: "晨间旁白", kind: "audio", revisionId: "rev-coffee-voice-1", revisionNumber: 1, workId: "work-coffee", updatedAt: SEED_TIME },
      { id: "art-coffee-video", title: "手冲成片样片", kind: "video", revisionId: "rev-coffee-video-1", revisionNumber: 1, workId: "work-coffee", updatedAt: SEED_TIME },
    ],
    works: [{
      id: "work-coffee",
      title: "清晨手冲咖啡短片",
      revision: 2,
      createdAt: SEED_TIME,
      updatedAt: SEED_TIME,
      reviewGroups: [
        {
          id: "group-coffee-content",
          title: "脚本与旁白",
          revision: 2,
          nextIntent: "认可 v2 精简脚本后即可确认制作",
          items: [
            {
              id: "item-coffee-script",
              label: "手冲脚本",
              role: "content",
              required: true,
              draft: coffeeScriptSource2,
              approved: coffeeScriptSource1,
              finalizedSource: null,
              confirmationId: "confirm-coffee-script",
              approvedAt: SEED_TIME,
            },
            {
              id: "item-coffee-voice",
              label: "晨间旁白",
              role: "voice",
              required: false,
              draft: coffeeVoiceSource,
              approved: coffeeVoiceSource,
              finalizedSource: null,
              confirmationId: "confirm-coffee-voice",
              approvedAt: SEED_TIME,
            },
          ],
        },
        {
          id: "group-coffee-preview",
          title: "样片预览",
          revision: 1,
          nextIntent: null,
          items: [{
            id: "item-coffee-video",
            label: "手冲成片样片",
            role: "video",
            required: true,
            draft: coffeeVideoSource,
            approved: null,
            finalizedSource: null,
            confirmationId: null,
            approvedAt: null,
          }],
        },
      ],
    }],
    runs: [],
    proposals: [coffeeProposal],
    materialBatches: [],
    activeRequestId: null,
  });
  if (new URLSearchParams(location.search).get("edit") === "direct") {
    const state = states.get("conv-trail")!;
    const upload = { fileName: "山径原片.mp4", sizeBytes: 356445, width: 960, height: 540, rights: "owned_or_licensed" as const, hasAudio: true };
    const original = registerRevision("art-upload", "rev-upload", 1, { format: "media", blobId: "preview-blob-trail-video", mimeType: "video/mp4", durationMs: 20000, upload });
    const draft = registerRevision("art-cut", "rev-cut", 1, { format: "media", blobId: "preview-blob-cut", mimeType: "video/mp4", durationMs: 9417 });
    const work: Work = { id: "work-cut", title: "上传直剪 · 演示", revision: 1, createdAt: SEED_TIME, updatedAt: SEED_TIME, reviewGroups: [{
      id: "group-cut", title: "剪辑", revision: 1, nextIntent: null, items: [{ id: "item-cut", label: "剪辑草稿", role: "video", required: false,
        draft: sourceOf(draft), approved: null, finalizedSource: null, confirmationId: null, approvedAt: null }],
    }] };
    state.works.push(work);
    state.artifacts.push({ id: original.artifactId, title: upload.fileName, kind: "video", revisionId: original.revisionId, revisionNumber: 1, workId: null, updatedAt: SEED_TIME },
      { id: draft.artifactId, title: "剪辑草稿", kind: "video", revisionId: draft.revisionId, revisionNumber: 1, workId: work.id, updatedAt: SEED_TIME });
    state.messages.push(message({ id: "msg-input", role: "user", text: "从山径素材里剪一条九秒左右的静音开场。", uploads: [{
      source: { artifactId: original.artifactId, revisionId: original.revisionId }, blobId: "preview-blob-trail-video", mimeType: "video/mp4", durationMs: 20000, facts: upload,
    }] }), message({ id: "msg-cut", role: "assistant", text: "模拟直剪：打开预录草稿查看效果。原片仍在对话里。", references: {
      artifacts: [{ artifactId: draft.artifactId, revisionId: draft.revisionId }], proposalIds: [], runIds: [], materialBatchIds: [],
    } }));
  }
  const editSampleParam = new URLSearchParams(location.search).get("edit");
  if (editSampleParam === "submitted" || editSampleParam === "submitted-multi") {
    const state = states.get("conv-trail")!;
    const finalRev = registerRevision("art-edit-final-video", "rev-edit-final-1", 1, {
      format: "media",
      blobId: "preview-blob-trail-video",
      mimeType: "video/mp4",
      durationMs: 37000,
    }, { runId: editSampleParam === "submitted-multi" ? "run-edit-multi" : "run-edit-succeeded" });
    const subRev = registerRevision("art-edit-final-sub", "rev-edit-sub-1", 1, {
      format: "subtitles",
      source: { artifactId: "art-edit-final-video", revisionId: "rev-edit-final-1" },
      stylePreset: "clean_bottom",
      alignment: "local_asr",
      cues: [{ id: "c1", startMs: 0, endMs: 4000, text: "预览成片示例字幕。" }],
    }, { runId: "run-edit-multi" });
    state.artifacts.push(
      {
        id: finalRev.artifactId,
        title: "实拍高光 · 37 秒成片",
        kind: "video",
        revisionId: finalRev.revisionId,
        revisionNumber: 1,
        workId: "work-trail-teaser",
        updatedAt: SEED_TIME,
      },
      ...(editSampleParam === "submitted-multi" ? [{
        id: subRev.artifactId,
        title: "实拍高光字幕",
        kind: "file" as const,
        revisionId: subRev.revisionId,
        revisionNumber: 1,
        workId: "work-trail-teaser",
        updatedAt: SEED_TIME,
      }] : []),
    );
    const teaserWork = state.works.find(w => w.id === "work-trail-teaser");
    if (teaserWork) {
      teaserWork.reviewGroups.push({
        id: "group-edit-output",
        title: "剪辑成片",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-edit-video",
          label: "实拍高光 · 37 秒成片",
          role: "video",
          required: false,
          draft: sourceOf(finalRev),
          approved: null,
          finalizedSource: null,
          confirmationId: null,
          approvedAt: null,
        }],
      });
    }
    const runId = editSampleParam === "submitted-multi" ? "run-edit-multi" : "run-edit-succeeded";
    state.runs.unshift({
      id: runId,
      conversationId: "conv-trail",
      workId: "work-trail-teaser",
      snapshotId: "snap-edit-1",
      revision: 2,
      state: "succeeded",
      finance: null,
      inputRevisions: [],
      outputRevisions: editSampleParam === "submitted-multi"
        ? [
            { artifactId: subRev.artifactId, revisionId: subRev.revisionId },
            { artifactId: finalRev.artifactId, revisionId: finalRev.revisionId },
          ]
        : [{ artifactId: finalRev.artifactId, revisionId: finalRev.revisionId }],
      operations: [{
        operationId: "edit",
        kind: "render",
        state: "succeeded",
        media: finalRev.content.format === "media" ? finalRev.content : null,
      }],
      segments: [],
      createdAt: SEED_TIME,
      updatedAt: SEED_TIME,
      issue: null,
      title: "实拍高光 · 37 秒",
      origin: { kind: "local_request", requestId: "req-edit-confirm" },
    });
  }
}

function libraryVideos(): LibraryVideo[] {
  const scriptRev = revisions.get("art-trail-script:rev-trail-script-1");
  return [{
    video: { artifactId: "art-trail-video", revisionId: "rev-trail-video-1" },
    workId: "work-trail",
    conversationId: "conv-trail",
    title: "山径慢走 · 定稿",
    finalizedAt: SEED_TIME,
    plan: { artifactId: "art-trail-plan", revisionId: "rev-trail-plan-1" },
    content: scriptRev ? sourceOf(scriptRev) : null,
    originMessageId: "msg-trail-2",
    narrationText: "不必赶路。山把风景留给走得慢的人。",
    projectFiles: [{
      project: { artifactId: "art-trail-project", revisionId: "rev-trail-project-1" },
      relativePath: "timeline.ts",
      mimeType: "text/plain",
      sizeBytes: blobTexts.get("preview-blob-project")!.length,
      blobId: "preview-blob-project",
    }],
    project: { artifactId: "art-trail-project", revisionId: "rev-trail-project-1" },
    materials: [{
      source: { artifactId: "art-trail-voice", revisionId: "rev-trail-voice-1" },
      label: "山径旁白配音（Edge 免费配音）",
      kind: "audio",
      provenance: [],
    }],
    reviewSources: scriptRev ? [{
      groupId: "group-trail-content",
      itemId: "item-trail-script",
      source: sourceOf(scriptRev),
      confirmationId: "confirm-trail-script",
    }] : [],
    provenanceStatus: "recorded",
  }];
}

function skillView(): SkillPackagesView {
  const bootstrap = buildBootstrap();
  return {
    packages: [{
      id: "pkg-frame-builtin",
      source: "内置创作技能包",
      name: "Frame v1.0 内置技能",
      origin: "builtin",
      skillIds: bootstrap.skills.map(skill => skill.id),
      status: "ready",
      diagnostics: [],
      runtimeStatus: "ready",
      runtimeMissing: [],
    }],
    skills: bootstrap.skills,
    mutation: null,
  };
}

function snapshotOf(state: MockState): Snapshot {
  return {
    conversation: state.conversation,
    eventCursor: `evt-${++eventSequence}`,
    messages: { items: state.messages, nextCursor: null, watermark: "wm-preview" },
    artifacts: { items: state.artifacts, nextCursor: null, watermark: "wm-preview" },
    runs: { items: state.runs, nextCursor: null, watermark: "wm-preview" },
    proposals: { items: state.proposals, nextCursor: null, watermark: "wm-preview" },
    activeRequestId: state.activeRequestId,
    works: state.works,
    worksNextCursor: null,
    materialBatches: state.materialBatches,
  };
}

// —— SSE 剧本与实时事件推送 ——

const REPLY_SCRIPT = "收到。这一版的重点我会放在：先固定你要的节奏，再按画面与声音分别核对通道。你可以直接在右侧审阅双区查看最新草稿，或在提案卡里自由切换 Colab LTX-2.5、Flow Omni 1.2 Flash 与 Seedance 2.0 对比报价。";

const activePreviewDeltaSegments = new Map<string, { requestId: string; messageId: string; lastSequence: number; text: string }>();
const previewClientTimings = new Map<string, unknown>();

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  closed = false;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Set<(event: { data: string }) => void>>();
  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    const existing = this.listeners.get(type) ?? new Set();
    existing.add(listener);
    this.listeners.set(type, existing);
    if (type === "text.delta" && !this.closed) {
      const convMatch = /\/conversations\/([^/]+)\/events/.exec(this.url);
      const active = convMatch ? activePreviewDeltaSegments.get(decodeURIComponent(convMatch[1]!)) : undefined;
      if (active && active.text.length > 0) {
        listener({
          data: JSON.stringify({
            requestId: active.requestId,
            messageId: active.messageId,
            sequence: active.lastSequence,
            text: active.text,
            replace: true,
          } satisfies TextDelta),
        });
      }
    }
  }
  close(): void { this.closed = true; }
  emit(type: string, data: unknown): void {
    if (this.closed) return;
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }
}

const activeStreamFor = (conversationId: string) =>
  MockEventSource.instances.filter(source => !source.closed && source.url.includes(`/conversations/${conversationId}/events`)).at(-1);

const businessEvent = (conversationId: string, kind: BusinessEvent["kind"], entityId: string, entityVersion: number): BusinessEvent => ({
  eventId: `evt-${++eventSequence}`,
  cursor: `evt-${eventSequence}`,
  conversationId,
  kind,
  entityId,
  entityVersion,
  notification: kind === "artifact.delivered" ? "new_output" : "quiet",
  createdAt: new Date().toISOString(),
});

function emitBusiness(conversationId: string, kind: BusinessEvent["kind"], entityId: string, entityVersion: number): void {
  activeStreamFor(conversationId)?.emit("business", businessEvent(conversationId, kind, entityId, entityVersion));
}

function driveReply(conversationId: string, requestId: string, userMessageId: string): void {
  const state = states.get(conversationId);
  if (!state) return;
  const stillRunning = () => state.messages.find(item => item.id === userMessageId)?.state === "running";
  const schedule = (delayMs: number, run: () => void) => {
    window.setTimeout(() => {
      if (!stillRunning()) return;
      run();
    }, delayMs);
  };
  schedule(220, () => {
    const progress: RequestProgress = { requestId, sequence: 1, phase: "thinking", label: "整理你的要求", updatedAt: new Date().toISOString() };
    activeStreamFor(conversationId)?.emit("request.progress", progress);
  });
  const chunks = REPLY_SCRIPT.match(/.{1,14}/gu) ?? [];
  chunks.forEach((chunk, index) => {
    schedule(400 + index * 110, () => {
      const sequence = index;
      const delta: TextDelta = { requestId, messageId: "pending", sequence, text: chunk, replace: index === 0 };
      const existing = activePreviewDeltaSegments.get(conversationId);
      if (index === 0 || !existing || existing.requestId !== requestId) {
        activePreviewDeltaSegments.set(conversationId, { requestId, messageId: "pending", lastSequence: sequence, text: chunk });
      } else {
        existing.text += chunk;
        existing.lastSequence = sequence;
      }
      activeStreamFor(conversationId)?.emit("text.delta", delta);
    });
  });
  schedule(400 + chunks.length * 110 + 220, () => {
    const replyId = nextId("msg");
    const userEntry = state.messages.find(item => item.id === userMessageId);
    if (userEntry) {
      userEntry.state = "completed";
      userEntry.revision = 2;
    }
    state.messages = [...state.messages, message({ id: replyId, role: "assistant", requestId, text: REPLY_SCRIPT, revision: 2 })];
    if (state.activeRequestId === requestId) state.activeRequestId = null;
    if (activePreviewDeltaSegments.get(conversationId)?.requestId === requestId) {
      activePreviewDeltaSegments.delete(conversationId);
    }
    emitBusiness(conversationId, "message.changed", replyId, 2);
    emitBusiness(conversationId, "message.changed", userMessageId, 2);
  });
}

function buildRunOperationsFromSpec(spec: ProductionSpec, state: RunOperation["state"]): RunOperation[] {
  return spec.operations.map(op => {
    if (op.kind === "video") {
      if (op.model.providerId === "colab") {
        return {
          operationId: op.operationId,
          kind: "video",
          state,
          media: state === "succeeded" ? { format: "media", blobId: "preview-blob-trail-video", mimeType: "video/mp4", durationMs: op.parameters.durationSeconds * 1000 } : null,
          ...(state === "succeeded" ? {
            usage: {
              mediaDurationMs: op.parameters.durationSeconds * 1000,
              resolution: op.parameters.resolution,
              externalUnit: "colab_cu" as const,
              estimatedExternalAmount: 0.21,
              accelerator: "NVIDIA H100 80GB HBM3",
              cacheSource: "drive_cache" as const,
              colab: {
                requestedGpu: "H100" as const,
                assignedGpu: "H100" as const,
                measurementSource: "remote_worker" as const,
                driveMounted: true as const,
                driveWeightCache: { resolvedRevision: "69ecadd4932572caf956135d41cbcdbd697aa442", reusedFiles: 5, downloadedFiles: 0 },
                runtimeReleased: true,
              },
            },
          } : {}),
        };
      }
      if (op.model.providerId === "flow-browser") {
        const quoted = op.externalQuote?.credits ?? 20;
        return {
          operationId: op.operationId,
          kind: "video",
          state,
          media: state === "succeeded" ? { format: "media", blobId: "preview-blob-coffee-video", mimeType: "video/mp4", durationMs: op.parameters.durationSeconds * 1000 } : null,
          ...(state === "succeeded" ? {
            usage: {
              mediaDurationMs: op.parameters.durationSeconds * 1000,
              resolution: "1080p",
              width: op.parameters.aspectRatio === "9:16" ? 1080 : 1920,
              height: op.parameters.aspectRatio === "9:16" ? 1920 : 1080,
              externalUnit: "flow_video_credits" as const,
              estimatedExternalAmount: quoted,
              flow: { channel: "flow_video" as const, quoteId: op.externalQuote?.quoteId ?? "flow-vq-preview", creditsQuoted: quoted, outputCount: 1 },
            },
          } : {}),
        };
      }
      return {
        operationId: op.operationId,
        kind: "video",
        state,
        media: state === "succeeded" ? { format: "media", blobId: "preview-blob-trail-video", mimeType: "video/mp4", durationMs: op.parameters.durationSeconds * 1000 } : null,
      };
    }
    if (op.kind === "music") {
      const quoted = op.externalQuote?.credits ?? 10;
      return {
        operationId: op.operationId,
        kind: "music",
        state,
        media: state === "succeeded" ? { format: "media", blobId: "preview-blob-coffee-voice", mimeType: "audio/mpeg", durationMs: (op.parameters.durationSeconds ?? 20) * 1000 } : null,
        ...(state === "succeeded" ? {
          usage: {
            mediaDurationMs: (op.parameters.durationSeconds ?? 20) * 1000,
            externalUnit: "flow_music_credits" as const,
            estimatedExternalAmount: quoted,
            flow: { channel: "flow_music" as const, quoteId: op.externalQuote?.quoteId ?? "flow-mq-preview", creditsQuoted: quoted, outputCount: 1 },
          },
        } : {}),
      };
    }
    if (op.kind === "speech") {
      return {
        operationId: op.operationId,
        kind: "speech",
        state,
        media: state === "succeeded" ? { format: "media", blobId: "preview-blob-trail-voice", mimeType: "audio/mpeg", durationMs: 6_200 } : null,
      };
    }
    return {
      operationId: op.operationId,
      kind: op.kind,
      state,
      media: state === "succeeded" && op.kind === "render"
        ? { format: "media", blobId: "preview-blob-trail-video", mimeType: "video/mp4", durationMs: 10_000 }
        : null,
    };
  });
}

function handleProposalRebind(proposalId: string, input: RebindProposal): RouteResult {
  const receiptKey = `${proposalId}:${input.commandId}`;
  const replayed = rebindReceipts.get(receiptKey);
  if (replayed) return { status: 200, body: replayed };

  for (const state of states.values()) {
    const index = state.proposals.findIndex(item => item.id === proposalId);
    if (index < 0) continue;
    const current = state.proposals[index]!;
    if (current.state === "accepted" || current.acceptedRunId !== null) {
      return errorResult(409, "PROPOSAL_STALE", "该提案已受理，不能再更换模型。");
    }
    if (current.digest !== input.expectedDigest) {
      return errorResult(409, "PROPOSAL_STALE", "提案内容或摘要已更新，请基于最新报价再调整。");
    }
    if (!("type" in current.spec)) {
      return errorResult(400, "INVALID_INPUT", "仅新版多通道提案支持卡片内换绑。");
    }
    const spec = current.spec;
    const changeByOp = new Map(input.changes.map(change => [change.operationId, change]));
    const selectionMap = new Map((spec.selectionSources ?? []).map(item => [item.operationId, item.source]));
    const defaults = spec.defaultsAtPrepare;
    const nextOps: OperationSpec[] = [];

    for (const op of spec.operations) {
      const change = changeByOp.get(op.operationId);
      if (!change) {
        nextOps.push(op);
        continue;
      }
      if (op.kind === "render") {
        return errorResult(400, "INVALID_INPUT", "本地合成操作不绑定外部模型。");
      }
      const catalogEntry = modelEntryByRevision(change.model.configurationRevisionId);
      if (!catalogEntry || catalogEntry.kind !== op.kind || catalogEntry.availability !== "configured") {
        return errorResult(409, "CAPABILITY_UNAVAILABLE", "所选模型在当前目录中不可用，请改选池内其他型号。");
      }
      if (op.kind === "video" && (op.parameters.sourceVideoSlot !== undefined || op.parameters.videoMode !== undefined)
        && catalogEntry.binding.providerId !== "flow-browser") {
        return errorResult(400, "INVALID_INPUT", "源视频编辑或延伸仅 Google Flow 支持。");
      }
      if (op.kind === "video" && catalogEntry.binding.providerId === "flow-browser"
        && (op.parameters.durationSeconds !== 15 || op.parameters.resolution.toLowerCase() !== "720p"
          || (op.parameters.referenceImageSlots?.length ?? 0) > 3
          || (op.parameters.lastFrameSlot !== undefined && op.parameters.firstFrameSlot === undefined)
          || (Boolean(op.parameters.referenceImageSlots?.length) && (op.parameters.firstFrameSlot !== undefined || op.parameters.lastFrameSlot !== undefined))
          || ((op.parameters.sourceVideoSlot !== undefined || op.parameters.videoMode !== undefined)
            && (op.parameters.firstFrameSlot !== undefined || op.parameters.lastFrameSlot !== undefined || Boolean(op.parameters.referenceImageSlots?.length))))) {
        return errorResult(400, "INVALID_INPUT", "Flow 视频要求 15 秒、原生 720p，最多 3 张参考图或首尾帧（不混用），或单独 0 号槽源视频编辑/延伸。");
      }
      if (op.kind === "video" && catalogEntry.binding.providerId === "colab" && (op.parameters.durationSeconds !== 5 || op.parameters.firstFrameSlot === undefined))
        return errorResult(400, "INVALID_INPUT", "Colab 需要固定 5 秒的首帧和提示词。");
      const updatedOp = quoteOperationForModel(op, catalogEntry.binding, change.voiceId);
      nextOps.push(updatedOp);
      const defaultBinding = defaults?.[op.kind] ?? null;
      const matchesDefault = Boolean(
        defaultBinding
        && defaultBinding.configurationRevisionId === catalogEntry.binding.configurationRevisionId
        && (op.kind !== "speech" || !catalogEntry.defaultVoiceId || updatedOp.kind === "speech" && updatedOp.parameters.voiceId === catalogEntry.defaultVoiceId),
      );
      selectionMap.set(op.operationId, matchesDefault ? "default" : "card_selected");
    }

    const nextSelectionSources: OperationSelectionSource[] = spec.operations
      .filter((op): op is Exclude<OperationSpec, { kind: "render" }> => op.kind !== "render")
      .map(op => ({ operationId: op.operationId, source: selectionMap.get(op.operationId) ?? "card_selected" }));

    const updated = finalizeProposalSpec({
      id: current.id,
      conversationId: current.conversationId,
      state: "ready",
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      acceptedRunId: null,
      revision: current.revision + 1,
      acceptanceBlocker: null,
      ...(current.audioSummary !== undefined ? { audioSummary: current.audioSummary } : {}),
      spec: {
        ...spec,
        operations: [nextOps[0]!, ...nextOps.slice(1)],
        selectionSources: nextSelectionSources,
      },
    });
    state.proposals = state.proposals.map((item, idx) => (idx === index ? updated : item));
    rebindReceipts.set(receiptKey, updated);
    emitBusiness(state.conversation.id, "proposal.changed", updated.id, updated.revision);
    return { status: 200, body: updated };
  }
  return errorResult(404, "NOT_FOUND", "预览数据里没有这个提案。");
}

function handleProposalAccept(proposalId: string, input: AcceptProposal): RouteResult {
  const receiptKey = `${proposalId}:${input.commandId}`;
  const replayed = acceptReceipts.get(receiptKey);
  if (replayed) return { status: 202, body: { ...replayed, replayed: true } satisfies AdmissionReceipt };

  for (const state of states.values()) {
    const index = state.proposals.findIndex(item => item.id === proposalId);
    if (index < 0) continue;
    const current = state.proposals[index]!;
    if (current.acceptanceBlocker) return errorResult(409, "PROPOSAL_STALE", current.acceptanceBlocker.message);
    if (current.state !== "ready") {
      return errorResult(409, "PROPOSAL_STALE", "提案当前状态不可受理。");
    }
    if (current.digest !== input.proposalDigest) {
      return errorResult(409, "PROPOSAL_STALE", "提案摘要已变更，请核对最新报价后再确认。");
    }
    const now = new Date().toISOString();
    const runId = nextId("run");
    const spec = current.spec;
    const maxMinor = spec.maxSpend.amountMinor;
    const workId = spec.workId ?? state.works[0]?.id ?? "work-preview";
    const inputRevisions = "inputSources" in spec
      ? spec.inputSources.flatMap(source => source.kind === "artifact_revision"
        ? [{ artifactId: source.artifactId, revisionId: source.revisionId }] : [])
      : spec.inputRevisions;
    const run: Run = {
      id: runId,
      conversationId: state.conversation.id,
      workId,
      snapshotId: nextId("snp"),
      revision: 1,
      state: "running",
      finance: {
        state: maxMinor > 0 ? "reserved" : "settled",
        currency: "CNY",
        reservedMinor: maxMinor,
        pendingUnknownMinor: 0,
        settledMinor: 0,
        priceKind: spec.operations.some(op => op.priceKind === "estimate") ? "estimate" : "bounded",
      },
      inputRevisions,
      outputRevisions: [],
      operations: "type" in spec ? buildRunOperationsFromSpec(spec, "running") : [],
      segments: [],
      createdAt: now,
      updatedAt: now,
      issue: null,
      title: spec.title,
      origin: { kind: "proposal", proposalId: current.id },
    };

    const acceptedProposal: Proposal = {
      ...current,
      state: "accepted",
      acceptedRunId: runId,
      revision: current.revision + 1,
    };
    state.proposals = state.proposals.map((item, idx) => (idx === index ? acceptedProposal : item));
    state.runs = [run, ...state.runs];

    if (maxMinor > 0) {
      personalDayUsedMinor += maxMinor;
      personalMonthUsedMinor += maxMinor;
      workspaceDayUsedMinor += maxMinor;
      workspaceMonthUsedMinor += maxMinor;
      conversationUsedMinor.set(state.conversation.id, (conversationUsedMinor.get(state.conversation.id) ?? 0) + maxMinor);
    }

    const noticeId = nextId("msg");
    state.messages = [
      ...state.messages,
      message({
        id: noticeId,
        role: "system_notice",
        kind: "notice",
        text: `“${spec.title}”已受理，输入版本已锁定。制作在后台继续，你可以聊其他话题。`,
        references: { artifacts: [], proposalIds: [current.id], runIds: [runId], materialBatchIds: [] },
        createdAt: now,
      }),
    ];

    emitBusiness(state.conversation.id, "proposal.changed", acceptedProposal.id, acceptedProposal.revision);
    emitBusiness(state.conversation.id, "run.changed", run.id, run.revision);
    emitBusiness(state.conversation.id, "message.changed", noticeId, 1);

    // 短暂模拟后台完成并回传真实多通道执行证据（Colab CU / Flow 积分 / CNY 结算）。
    window.setTimeout(() => {
      const liveRun = state.runs.find(item => item.id === runId);
      if (!liveRun || liveRun.state !== "running") return;
      const doneAt = new Date().toISOString();
      const finished: Run = {
        ...liveRun,
        state: "succeeded",
        revision: liveRun.revision + 1,
        updatedAt: doneAt,
        finance: liveRun.finance
          ? { ...liveRun.finance, state: "settled", reservedMinor: 0, settledMinor: maxMinor }
          : null,
        outputRevisions: [{ artifactId: "art-trail-video", revisionId: "rev-trail-video-1" }],
        operations: "type" in spec ? buildRunOperationsFromSpec(spec, "succeeded") : liveRun.operations,
      };
      state.runs = state.runs.map(item => (item.id === runId ? finished : item));
      emitBusiness(state.conversation.id, "run.changed", finished.id, finished.revision);
    }, 1200);

    const receipt: AdmissionReceipt = { receiptId: nextId("rcp"), replayed: false, run };
    acceptReceipts.set(receiptKey, receipt);
    return { status: 202, body: receipt };
  }
  return errorResult(404, "NOT_FOUND", "预览数据里没有这个提案。");
}

function applyReviewConfirmation(state: MockState, input: MessageInput): void {
  const confirmation = input.reviewConfirmation;
  if (!confirmation) return;
  const now = new Date().toISOString();
  if ("kind" in confirmation && confirmation.kind === "standalone_artifact") {
    state.artifacts = state.artifacts.map(head => (
      head.id === confirmation.artifactId
        ? { ...head, standaloneApproval: { confirmationId: nextId("cfm"), revisionId: confirmation.revisionId, approvedAt: now } }
        : head
    ));
    emitBusiness(state.conversation.id, "artifact.delivered", confirmation.artifactId, 2);
    return;
  }
  const work = state.works.find(item => item.id === confirmation.workId);
  if (!work) return;
  const group = work.reviewGroups.find(item => item.id === confirmation.groupId);
  if (!group) return;
  if ("kind" in confirmation && confirmation.kind === "adopt_preview") {
    const item = group.items.find(entry => entry.id === confirmation.itemId);
    if (!item || item.draft?.kind !== "artifact_revision") return;
    const confirmId = nextId("cfm");
    item.approved = item.draft;
    item.finalizedSource = item.draft;
    item.confirmationId = confirmId;
    item.approvedAt = now;
  } else {
    for (const entry of confirmation.items) {
      const item = group.items.find(candidate => candidate.id === entry.itemId);
      if (!item || !item.draft) continue;
      const confirmId = nextId("cfm");
      item.approved = item.draft;
      if (confirmation.action === "finalize_video") item.finalizedSource = item.draft;
      item.confirmationId = confirmId;
      item.approvedAt = now;
      const revNumber = item.draft.kind === "artifact_revision"
        ? (revisions.get(`${item.draft.artifactId}:${item.draft.revisionId}`)?.revisionNumber ?? null)
        : null;
      const key = approvalKey(work.id, group.id, item.id);
      const history = approvalHistories.get(key) ?? [];
      approvalHistories.set(key, [{
        confirmationId: confirmId,
        source: item.draft,
        action: confirmation.action,
        approvedAt: now,
        revisionNumber: revNumber,
      }, ...history]);
    }
  }
  group.revision += 1;
  work.revision += 1;
  work.updatedAt = now;
  emitBusiness(state.conversation.id, "work.changed", work.id, work.revision);
}

// —— 路由分发 ——

interface RouteResult {
  status: number;
  body: unknown;
  contentType?: string;
}

function errorResult(status: number, code: ContractError["code"], messageText: string): RouteResult {
  return {
    status,
    body: {
      code,
      message: messageText,
      requestId: "",
      retryAction: status === 409 ? "reload" : "wait",
      currentRevisionId: null,
    } satisfies ContractError,
  };
}

function directoryModelsFor(connection: ProviderConnection): ProviderDirectoryModel[] {
  if (connection.protocol === "openai") {
    return [
      { id: "gpt-5.4", name: "GPT-5.4", kinds: ["text"], status: "listed", contextWindowTokens: 400_000, maxOutputTokens: 16_384,
        textCapability: previewTextCapability(connection.protocol, connection.baseUrl, "gpt-5.4") },
      { id: "gpt-image-2.5-flare", name: "GPT Image 2.5 Flare", kinds: ["image"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
    ];
  }
  if (connection.protocol === "colab") {
    return [
      { id: "Lightricks/LTX-2.5-distilled", name: "LTX-2.5", kinds: ["video"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
    ];
  }
  if (connection.protocol === "flow-browser") {
    return [
      { id: "omni-flash-1.2", name: "Omni 1.2 Flash", kinds: ["video"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
      { id: "flow-lyria", name: "Lyria", kinds: ["music"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
    ];
  }
  if (connection.protocol === "ark") {
    return [
      { id: "doubao-seedance-2-0-pro", name: "Seedance 2.0", kinds: ["video"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
      { id: "doubao-seedream-5-0-pro-260628", name: "Seedream", kinds: ["image"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
    ];
  }
  if (connection.protocol === "minimax") {
    return [
      { id: "speech-2.8-hd", name: "MiniMax Speech", kinds: ["speech"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
      { id: "speech-2.8-turbo", name: "MiniMax Speech Turbo", kinds: ["speech"], status: "listed", contextWindowTokens: null, maxOutputTokens: null },
    ];
  }
  return [];
}

function saveConnectionInMemory(input: SaveProviderConnection): RouteResult {
  if (input.expectedRevision !== connectionsRevision) {
    return errorResult(409, "STALE_REVISION", "模型配置已被更新，请重新读取。");
  }
  const incoming = input.connection;
  const defaultKinds = new Set<ConnectionModel["kind"]>(incoming.models.filter(m => m.isDefault).map(m => m.kind));
  const sanitized: ProviderConnection = {
    ...incoming,
    apiKey: null,
    credentialConfigured: incoming.credentialConfigured || Boolean(incoming.apiKey),
  };
  const exists = providerConnections.some(item => item.id === sanitized.id);
  providerConnections = (exists
    ? providerConnections.map(item => (item.id === sanitized.id ? sanitized : item))
    : [...providerConnections, sanitized]
  ).map(conn => {
    if (conn.id === sanitized.id) return conn;
    return {
      ...conn,
      models: conn.models.map(model => (defaultKinds.has(model.kind) ? { ...model, isDefault: false } : model)),
    };
  });
  if (defaultKinds.has("speech")) {
    const edge = edgeServiceSettings();
    freeServices.set("edge-tts", { ...edge, isDefault: false });
  }
  connectionsRevision += 1;
  return { status: 200, body: { revision: connectionsRevision, replayed: false } satisfies SaveProviderConnectionReceipt };
}

function removeConnectionInMemory(input: RemoveProviderConnection): RouteResult {
  if (input.expectedRevision !== connectionsRevision) {
    return errorResult(409, "STALE_REVISION", "模型配置已被更新，请重新读取。");
  }
  const exists = providerConnections.some(item => item.id === input.connectionId);
  if (!exists) {
    return errorResult(404, "NOT_FOUND", "连接不存在。");
  }
  providerConnections = providerConnections.filter(item => item.id !== input.connectionId);
  connectionsRevision += 1;
  return { status: 200, body: { revision: connectionsRevision, replayed: false } satisfies RemoveProviderConnectionReceipt };
}

const previewVersions: EditDecision[] = [];
let editSample: EditJob | undefined;
function buildSixSecondCandidates(durationsMs: readonly number[]) {
  const items: EditDecision["items"][number][] = [];
  durationsMs.forEach((duration, slot) => {
    let start = 0;
    let index = 1;
    while (start < duration) {
      const end = Math.min(duration, start + 6000);
      items.push({
        id: `v${slot}-${start}`,
        kind: "scene",
        slot,
        startMs: start,
        endMs: end,
        frameMs: Math.floor((start + end) / 2),
        label: `素材 ${slot + 1} · 镜头 ${index}`,
        reason: slot === 2 ? "画面与前段相似，可按需恢复" : slot === 3 && start >= 12000 ? "结尾静止留白，建议去掉" : "构图稳定，保留原声",
        locked: false,
      });
      start = end;
      index++;
    }
  });
  return items as EditDecision["items"];
}

function previewEdit(sample: string): EditJob {
  if (editSample) return editSample;
  const speech = sample === "speech";
  if (speech) {
    const sources = [{
      ref: { artifactId: "art-trail-video", revisionId: "rev-trail-video-1" },
      name: "山径口播.mp4",
      durationMs: 6000,
      blobId: "preview-blob-trail-video",
      previewBlobId: "preview-blob-trail-video",
      digest: previewDigest("trail"),
      hasAudio: true,
      width: 1280,
      height: 720,
    }] as EditJob["sources"];
    const plan: EditDecision = {
      revision: 1,
      plan: { artifactId: "preview-plan", revisionId: "preview-v1" },
      durationMs: 4000,
      summary: "交互示例，选段与台词均为演示数据，不产生制作或费用。",
      order: ["a", "c"],
      semantic: false,
      captions: [],
      canvas: "auto",
      items: [
        { id: "a", kind: "speech", slot: 0, startMs: 0, endMs: 2000, label: "我们沿山径出发。", reason: "保留开场", locked: true },
        { id: "b", kind: "pause", slot: 0, startMs: 2000, endMs: 4000, label: "停顿", reason: "可恢复", locked: false },
        { id: "c", kind: "speech", slot: 0, startMs: 4000, endMs: 6000, label: "不必赶路。", reason: "保留结尾", locked: false },
      ],
    };
    previewVersions.push(plan);
    editSample = {
      id: "preview-cut",
      revision: 1,
      workId: "work-trail-teaser",
      mode: "speech",
      sources,
      goal: "模拟 · 保留口播结论",
      targetMs: 12000,
      state: "ready",
      stage: "等待确认选段",
      decision: plan,
      createdAt: SEED_TIME,
      updatedAt: SEED_TIME,
    };
    return editSample;
  }

  // V1 固定四源 B0 夹具：10s / 15s / 15s / 15s（共 55s），按 6s 分窗产生 2/3/3/3 = 11 个候选；
  // 当前精选版保留 7 个候选（合并为 3 个连续镜头 10s / 15s / 12s = 37s），targetMs = 120000，历史 v1 保留 55s。
  const durations = [10000, 15000, 15000, 15000] as const;
  const blobIds = [
    "preview-blob-trail-video",
    "preview-blob-coffee-video",
    "preview-blob-trail-video",
    "preview-blob-coffee-video",
  ] as const;
  const sources = durations.map((durationMs, index) => ({
    ref: { artifactId: `art-sample-s${index + 1}`, revisionId: `rev-sample-s${index + 1}-1` },
    name: `S${index + 1}.mp4`,
    durationMs,
    blobId: blobIds[index]!,
    previewBlobId: blobIds[index]!,
    digest: previewDigest(`sample-s${index + 1}`),
    hasAudio: true,
    width: 720,
    height: 1280,
  })) as EditJob["sources"];
  const items = buildSixSecondCandidates(durations);
  const allOrder = items.map(item => item.id);
  const b0Order = items.filter(item => item.slot < 2 || (item.slot === 3 && item.endMs <= 12000)).map(item => item.id);
  const v1: EditDecision = {
    revision: 1,
    plan: { artifactId: "preview-plan", revisionId: "preview-v1" },
    durationMs: 55000,
    summary: "本地初筛完整保留全部四段素材，共 55 秒。",
    order: allOrder,
    semantic: false,
    captions: [],
    canvas: "auto",
    items,
  };
  const v2: EditDecision = {
    ...v1,
    revision: 2,
    plan: { artifactId: "preview-plan", revisionId: "preview-v2" },
    summary: "第二版调整顺序，仍保留 55 秒。",
  };
  const v3: EditDecision = {
    ...v1,
    revision: 3,
    plan: { artifactId: "preview-plan", revisionId: "preview-v3" },
    durationMs: 37000,
    order: b0Order,
    summary: "去掉了素材 3 的 15 秒，以及素材 4 最后 3 秒。",
  };
  if (sample === "history" || sample === "submitted" || sample === "submitted-multi") {
    previewVersions.push(v1, v2, v3);
  } else {
    previewVersions.push({ ...v3, revision: 1, plan: { artifactId: "preview-plan", revisionId: "preview-v1" } });
  }
  const submitted = sample === "submitted" || sample === "submitted-multi";
  editSample = {
    id: "preview-cut",
    revision: previewVersions.length,
    workId: "work-trail-teaser",
    mode: "highlights",
    sources,
    goal: "剪得紧凑些，保留原声",
    targetMs: 120000,
    state: sample === "failure" ? "failed" : submitted ? "submitted" : "ready",
    stage: sample === "failure" ? "模拟分析失败，原件未改" : submitted ? "已确认，正在剪辑" : "等待确认选段",
    ...(submitted ? { runId: sample === "submitted-multi" ? "run-edit-multi" : "run-edit-succeeded" } : {}),
    decision: previewVersions.at(-1)!,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME,
  };
  return editSample;
}

function route(method: string, url: string, body: unknown): RouteResult | null {
  const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0]!;
  const query = new URLSearchParams(url.split("?")[1] ?? "");
  const stateOf = (id: string): MockState | undefined => states.get(id);
  const ok = (payload: unknown): RouteResult => ({ status: 200, body: payload });
  const notFound = (): RouteResult => errorResult(404, "NOT_FOUND", "预览数据里没有这个对象。");
  const emptyPage = <T,>(items: T[]): { items: T[]; nextCursor: null; watermark: "wm-preview" } => ({
    items, nextCursor: null, watermark: "wm-preview",
  });

  // Auth
  if (method === "GET" && path === "/api/auth/session") {
    return ok({ enabled: false, authenticated: true } satisfies StudioAuthSession);
  }
  if (method === "POST" && path === "/api/auth/logout") {
    return ok({});
  }

  // Bootstrap & Profile & Budget & Storage
  if (method === "GET" && path === "/api/agent/v1/bootstrap") return ok(buildBootstrap());
  if (path === "/api/agent/v1/profile") {
    if (method === "GET") return ok(profileState);
    if (method === "PATCH") {
      const input = body as SaveUserProfile;
      profileState.displayName = input.displayName;
      profileState.bio = input.bio;
      profileState.revision += 1;
      return ok({ profile: profileState, replayed: false } satisfies SaveUserProfileReceipt);
    }
  }
  if (method === "GET" && path === "/api/agent/v1/profile/budget") {
    const conversationId = query.get("conversationId");
    return ok(buildBudgetSummary(conversationId));
  }
  if (method === "GET" && path === "/api/agent/v1/storage") {
    return ok(storageUsageState);
  }
  if (method === "POST" && path === "/api/agent/v1/storage/cleanup") {
    const input = body as CleanupStorage;
    if (input.expectedRevision !== storageUsageState.revision) {
      return errorResult(409, "STALE_REVISION", "存储状态已变化，请重新读取。");
    }
    const freedBytes = storageUsageState.reclaimableBytes;
    const freedFiles = freedBytes > 0 ? 12 : 0;
    storageUsageState = {
      revision: storageUsageState.revision + 1,
      finalBytes: storageUsageState.finalBytes,
      draftBytes: Math.max(0, storageUsageState.draftBytes - freedBytes),
      reclaimableBytes: 0,
    };
    return ok({ usage: storageUsageState, freedBytes, freedFiles } satisfies StorageCleanupReceipt);
  }

  // Team accounts & budget policies
  if (path === "/api/agent/v1/settings/accounts") {
    if (method === "GET") return ok(studioAccountsState);
    if (method === "POST") {
      const input = body as CreateStudioAccount;
      if (input.expectedRevision !== studioAccountsState.revision) {
        return errorResult(409, "STALE_REVISION", "成员列表已更新，请重新读取最新设置。");
      }
      if (studioAccountsState.accounts.some(acc => acc.username === input.username)) {
        return errorResult(409, "IDEMPOTENCY_CONFLICT", `账号 ${input.username} 已存在。`);
      }
      const created: StudioAccount = {
        id: nextId("acct"),
        username: input.username,
        role: input.role,
        disabledAt: null,
      };
      studioAccountsState = {
        revision: studioAccountsState.revision + 1,
        accounts: [...studioAccountsState.accounts, created],
      };
      return { status: 201, body: studioAccountsState };
    }
  }
  const accountMatch = /^\/api\/agent\/v1\/settings\/accounts\/([^/]+)$/.exec(path);
  if (method === "PATCH" && accountMatch) {
    const username = decodeURIComponent(accountMatch[1]!);
    const input = body as UpdateStudioAccount;
    if (input.expectedRevision !== studioAccountsState.revision) {
      return errorResult(409, "STALE_REVISION", "成员列表已更新，请重新读取最新设置。");
    }
    const existing = studioAccountsState.accounts.find(acc => acc.username === username);
    if (!existing) return notFound();
    const updated: StudioAccount = {
      ...existing,
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.disabled !== undefined ? { disabledAt: input.disabled ? new Date().toISOString() : null } : {}),
    };
    studioAccountsState = {
      revision: studioAccountsState.revision + 1,
      accounts: studioAccountsState.accounts.map(acc => (acc.username === username ? updated : acc)),
    };
    return ok(studioAccountsState);
  }
  if (path === "/api/agent/v1/settings/budgets") {
    if (method === "GET") return ok(budgetPoliciesState);
    if (method === "POST") {
      const input = body as SaveBudgetPolicy;
      const existing = budgetPoliciesState.policies.find(p => p.scope === input.scope && p.subjectId === input.subjectId);
      const currentRev = existing?.revision ?? 0;
      if (input.expectedRevision !== currentRev) {
        return errorResult(409, "STALE_REVISION", "预算策略已更新，请重新读取。");
      }
      const saved: BudgetPolicy = {
        scope: input.scope,
        subjectId: input.subjectId,
        revision: currentRev + 1,
        conversationLimitMinor: input.conversationLimitMinor,
        dayLimitMinor: input.dayLimitMinor,
        monthLimitMinor: input.monthLimitMinor,
      };
      budgetPoliciesState = {
        currency: "CNY",
        policies: [
          ...budgetPoliciesState.policies.filter(p => p.scope !== saved.scope || p.subjectId !== saved.subjectId),
          saved,
        ],
      };
      return ok(saved);
    }
  }

  // Model connections
  if (method === "GET" && path === "/api/agent/v1/settings/model-connections") {
    return ok(buildProviderConnectionSettings());
  }
  if (method === "GET" && path === "/api/agent/v1/settings/model-connections/text-capability") {
    return ok(previewTextCapability(query.get("protocol") ?? "", query.get("baseUrl") ?? "", query.get("modelId") ?? ""));
  }
  if (method === "POST" && path === "/api/agent/v1/settings/model-connections") {
    return saveConnectionInMemory(body as SaveProviderConnection);
  }
  if (method === "POST" && path === "/api/agent/v1/settings/model-connections/remove") {
    return removeConnectionInMemory(body as RemoveProviderConnection);
  }
  const connModelsMatch = /^\/api\/agent\/v1\/settings\/model-connections\/([^/]+)\/models$/.exec(path);
  if (method === "GET" && connModelsMatch) {
    const conn = providerConnections.find(item => item.id === decodeURIComponent(connModelsMatch[1]!));
    if (!conn) return notFound();
    return ok({
      models: directoryModelsFor(conn),
      hasMore: false,
      syncedAt: new Date().toISOString(),
    } satisfies AvailableProviderModels);
  }
  const connProbeMatch = /^\/api\/agent\/v1\/settings\/model-connections\/([^/]+)\/probe$/.exec(path);
  if (method === "GET" && connProbeMatch) {
    const conn = providerConnections.find(item => item.id === decodeURIComponent(connProbeMatch[1]!));
    if (!conn) return notFound();
    return ok({ checkedAt: new Date().toISOString() } satisfies ProviderConnectionProbe);
  }

  // Skills
  if (method === "GET" && path === "/api/agent/v1/settings/skills") return ok(skillView());
  if (method === "POST" && (path.endsWith("/settings/skills/install") || path.endsWith("/settings/skills/remove"))) {
    return ok(skillView());
  }

  // Free services (directory + individual)
  if (method === "GET" && path === "/api/agent/v1/settings/services") {
    return ok(buildFreeServicesDirectory());
  }
  const serviceMatch = /^\/api\/agent\/v1\/settings\/services\/([^/]+)$/.exec(path);
  if (serviceMatch) {
    const serviceId = decodeURIComponent(serviceMatch[1]!) as FreeServiceId;
    const current = freeServices.get(serviceId);
    if (!current) return notFound();
    if (method === "GET") return ok(current);
    if (method === "PATCH") {
      const input = body as Partial<SaveFreeServiceSettingsInput>;
      const updated = { ...current, ...input, serviceId: current.serviceId, revision: current.revision + 1 } as FreeServiceSettings;
      freeServices.set(current.serviceId, updated);
      if (updated.serviceId === "edge-tts" && updated.isDefault === true) {
        providerConnections = providerConnections.map(conn => ({
          ...conn,
          models: conn.models.map(model => (model.kind === "speech" ? { ...model, isDefault: false } : model)),
        }));
        connectionsRevision += 1;
      }
      return ok({ settings: updated, replayed: false } satisfies SaveFreeServiceSettingsReceipt);
    }
  }

  // Conversations
  if (method === "GET" && path === "/api/agent/v1/conversations") {
    return ok({
      items: [...states.values()].map(item => item.conversation),
      nextCursor: null,
      watermark: "wm-preview",
    } satisfies ConversationPage);
  }
  if (method === "POST" && path === "/api/agent/v1/conversations") {
    const id = nextId("conv");
    const rawTitle = (body as { title?: string }).title?.trim();
    states.set(id, {
      conversation: { id, title: rawTitle ? rawTitle : "新的会话", revision: 1, updatedAt: new Date().toISOString() },
      messages: [],
      artifacts: [],
      works: [],
      runs: [],
      proposals: [],
      materialBatches: [],
      activeRequestId: null,
    });
    return { status: 201, body: states.get(id)!.conversation };
  }
  const conversationMatch = /^\/api\/agent\/v1\/conversations\/([^/]+)$/.exec(path);
  if (conversationMatch) {
    const state = stateOf(decodeURIComponent(conversationMatch[1]!));
    if (!state) return notFound();
    if (method === "GET") return ok(state.conversation);
    if (method === "PATCH") {
      const input = body as { title: string; expectedRevision: number };
      state.conversation = {
        ...state.conversation,
        title: input.title,
        revision: input.expectedRevision + 1,
        updatedAt: new Date().toISOString(),
      };
      return ok(state.conversation);
    }
  }

  const editRoute = /^\/api\/agent\/v1\/conversations\/([^/]+)\/edits(?:\/([^/]+))?$/.exec(path);
  if (editRoute) {
    const sample = new URLSearchParams(location.search).get("edit");
    if (editRoute[1] !== "conv-trail" || !sample) return ok({ items: [] });
    const job = previewEdit(sample);
    if (!editRoute[2]) return ok({ items: [{ ...job, decision: job.state === "failed" ? undefined : job.decision }] });
    if (method === "POST") {
      const command = body as EditCommand;
      if (command.action === "confirm") return errorResult(400, "INVALID_INPUT", "原型仅演示改选，不会提交真实渲染。");
      if (command.action === "derive" && job.decision) {
        const sourceDecision = previewVersions[command.decisionRevision - 1] ?? job.decision;
        const derived: EditJob = {
          ...structuredClone(job),
          id: `${job.id}-derived`,
          revision: 2,
          state: "ready",
          stage: "等待确认选段",
          derivedFrom: {
            jobId: job.id,
            decisionRevision: sourceDecision.revision,
            plan: sourceDecision.plan,
            ...(job.runId ? { runId: job.runId } : {}),
            baseVideo: command.baseVideo,
            target: { groupId: "group-cut", itemId: "item-video" },
          },
          decision: {
            ...structuredClone(sourceDecision),
            revision: 1,
            summary: `已从第 ${sourceDecision.revision} 版选段回到原片，保留全部未选片段与必留约束。`,
          },
        };
        delete derived.runId;
        delete derived.confirmedCaptions;
        delete derived.confirmedMode;
        delete derived.confirmedReview;
        return ok(derived);
      }
      if (command.action === "cancel") job.state = "cancelled";
      if (command.action === "retry" || command.action === "reopen") {
        job.state = "ready";
        job.stage = "等待确认选段";
      }
      if (command.action === "canvas" && job.decision) {
        job.decision = { ...job.decision, revision: job.decision.revision + 1, canvas: command.canvas };
        previewVersions.push(job.decision);
      }
      if (command.action === "split" && job.decision) {
        const prior = job.decision;
        const target = prior.items.find(item => item.id === command.candidateId);
        if (target && command.atMs - target.startMs >= 250 && target.endMs - command.atMs >= 250) {
          const left = { ...target, id: `v${target.slot}-${target.startMs}`, endMs: command.atMs, frameMs: Math.floor((target.startMs + command.atMs) / 2) };
          const right = { ...target, id: `v${target.slot}-${command.atMs}`, startMs: command.atMs, frameMs: Math.floor((command.atMs + target.endMs) / 2) };
          const items = prior.items.flatMap(item => (item === target ? [left, right] : [item])) as EditDecision["items"];
          const order = prior.order.flatMap(id => (id === target.id ? [left.id, right.id] : [id]));
          job.decision = { ...prior, revision: prior.revision + 1, items, order };
          previewVersions.push(job.decision);
        }
      }
      if (command.action === "revise" && job.decision) {
        const prior = job.decision;
        const items = prior.items.map(item => ({ ...item, locked: command.locked.includes(item.id) })) as EditDecision["items"];
        const byId = new Map(items.map(item => [item.id, item]));
        job.decision = { ...prior, revision: prior.revision + 1, items, order: command.order,
          durationMs: command.order.reduce((ms, id) => { const item = byId.get(id); return ms + (item ? item.endMs - item.startMs : 0); }, 0) };
        previewVersions.push(job.decision);
      }
      job.revision++;
    }
    return ok(query.has("revision") ? { ...job, decision: previewVersions[Number(query.get("revision")) - 1] } : job);
  }
  const msgCommandMatch = /^\/api\/agent\/v1\/conversations\/([^/]+)\/messages\/commands\/([^/]+)$/.exec(path);
  if (msgCommandMatch && method === "GET") {
    const id = decodeURIComponent(msgCommandMatch[1]!);
    if (!stateOf(id)) return notFound();
    return notFound();
  }
  // Conversation sub-resources
  const subMatch = /^\/api\/agent\/v1\/conversations\/([^/]+)\/(snapshot|messages|events|runs|artifacts|proposals|works|feedback)$/.exec(path);
  if (subMatch) {
    const id = decodeURIComponent(subMatch[1]!);
    const action = subMatch[2]!;
    const state = stateOf(id);
    if (!state) return notFound();
    if (action === "snapshot" && method === "GET") return ok(snapshotOf(state));
    if (action === "messages" && method === "GET") {
      const anchor = query.get("anchorMessageId");
      if (anchor) {
        const index = state.messages.findIndex(item => item.id === anchor);
        return ok({
          items: index >= 0 ? state.messages.slice(0, index + 1) : state.messages,
          nextCursor: null,
          watermark: "wm-preview",
        } satisfies MessagePage);
      }
      return ok(emptyPage(state.messages));
    }
    if (action === "messages" && method === "POST") {
      const input = body as MessageInput;
      const requestId = nextId("req");
      const userMessageId = nextId("msg");
      const hasConfirmation = Boolean(input.reviewConfirmation);
      const approveOnly = hasConfirmation
        && input.reviewConfirmation !== null
        && input.reviewConfirmation !== undefined
        && (
          ("kind" in input.reviewConfirmation && (input.reviewConfirmation.kind === "standalone_artifact" || input.reviewConfirmation.kind === "adopt_preview"))
          || (!("kind" in input.reviewConfirmation) && input.reviewConfirmation.action !== "approve_and_continue")
        );
      if (hasConfirmation) applyReviewConfirmation(state, input);
      const nextState: Message["state"] = approveOnly ? "completed" : "running";
      state.messages = [
        ...state.messages,
        message({
          id: userMessageId,
          role: "user",
          text: input.text,
          requestId,
          state: nextState,
          target: input.target,
          reviewContext: input.reviewContext ?? null,
          createdAt: new Date().toISOString(),
        }),
      ];
      if (!approveOnly) {
        state.activeRequestId = requestId;
        driveReply(id, requestId, userMessageId);
      }
      return {
        status: 202,
        body: {
          receiptId: nextId("receipt"),
          requestId,
          messageId: userMessageId,
          state: nextState,
          replayed: false,
          runId: null,
        } satisfies RequestReceipt,
      };
    }
    if (action === "feedback" && method === "POST") {
      const input = body as FeedbackInput;
      const msgId = nextId("msg");
      const feedbackMsg = message({
        id: msgId,
        role: "user",
        kind: "feedback",
        text: input.text,
        target: input.target,
        feedback: { applied: false, disposition: "next_version", workId: input.target.workId, contentSource: null },
        createdAt: new Date().toISOString(),
      });
      state.messages = [...state.messages, feedbackMsg];
      if (input.target.workId) {
        const work = state.works.find(item => item.id === input.target.workId);
        for (const group of work?.reviewGroups ?? []) {
          for (const item of group.items) {
            if (item.draft?.kind === "artifact_revision" && item.draft.artifactId === input.target.artifactId) {
              latestFeedbackByItem.set(approvalKey(work!.id, group.id, item.id), feedbackMsg);
            }
          }
        }
      }
      return {
        status: 201,
        body: {
          target: input.target,
          applied: false,
          disposition: "next_version",
          replayed: false,
          messageId: msgId,
          messageRevision: 1,
          workId: input.target.workId,
          contentSource: null,
        } satisfies FeedbackReceipt,
      };
    }
    if (action === "runs" && method === "GET") return ok(emptyPage(state.runs));
    if (action === "artifacts" && method === "GET") return ok(emptyPage(state.artifacts));
    if (action === "proposals" && method === "GET") return ok(emptyPage(state.proposals));
    if (action === "works" && method === "GET") return ok(emptyPage(state.works) satisfies WorkPage);
  }

  // Stop request & request diagnostics
  const stopMatch = /^\/api\/agent\/v1\/requests\/([^/]+)\/stop$/.exec(path);
  if (method === "POST" && stopMatch) {
    const requestId = decodeURIComponent(stopMatch[1]!);
    for (const [convId, state] of states.entries()) {
      const target = state.messages.find(item => item.requestId === requestId);
      if (target) {
        target.state = "stopped";
        target.revision += 1;
        state.activeRequestId = null;
        if (activePreviewDeltaSegments.get(convId)?.requestId === requestId) {
          activePreviewDeltaSegments.delete(convId);
        }
        return {
          status: 202,
          body: {
            receiptId: nextId("receipt"),
            requestId,
            messageId: target.id,
            state: "stopped",
            replayed: false,
            runId: null,
          } satisfies RequestReceipt,
        };
      }
    }
    return notFound();
  }
  const clientTimingMatch = /^\/api\/agent\/v1\/requests\/([^/]+)\/client-timing$/.exec(path);
  if (method === "POST" && clientTimingMatch) {
    const requestId = decodeURIComponent(clientTimingMatch[1]!);
    if (!previewClientTimings.has(requestId)) {
      previewClientTimings.set(requestId, body);
    }
    return ok({ recorded: true });
  }
  const requestDiagMatch = /^\/api\/agent\/v1\/requests\/([^/]+)\/diagnostics$/.exec(path);
  if (method === "GET" && requestDiagMatch) {
    const requestId = decodeURIComponent(requestDiagMatch[1]!);
    for (const state of states.values()) {
      const target = state.messages.find(item => item.requestId === requestId);
      if (target) {
        return ok({
          diagnostic: {
            requestId,
            conversationId: state.conversation.id,
            messageId: target.id,
            epoch: 1,
            outcome: target.state === "stopped" ? "stopped" : target.state === "failed" ? "failed" : "completed",
            client: previewClientTimings.get(requestId) ?? null,
          },
          readable: `[frame.turn.diagnostic] req=${requestId} conv=${state.conversation.id} outcome=${target.state}`,
        });
      }
    }
    return notFound();
  }

  // Revisions & text blobs
  const revisionMatch = /^\/api\/agent\/v1\/artifacts\/([^/]+)\/revisions\/([^/]+)$/.exec(path);
  if (method === "GET" && revisionMatch) {
    const revision = revisions.get(`${decodeURIComponent(revisionMatch[1]!)}:${decodeURIComponent(revisionMatch[2]!)}`);
    return revision ? ok(revision) : notFound();
  }
  const blobMatch = /^\/api\/agent\/v1\/blobs\/([^/]+)\/(content|poster)$/.exec(path);
  if (method === "GET" && blobMatch && blobTexts.has(blobMatch[1]!)) {
    return { status: 200, body: blobTexts.get(blobMatch[1]!)!, contentType: "text/plain; charset=utf-8" };
  }

  // Library & material batches
  if (method === "GET" && path === "/api/agent/v1/library/videos") {
    return ok({ items: libraryVideos(), nextCursor: null } satisfies LibraryVideoPage);
  }
  const materialMatch = /^\/api\/agent\/v1\/material-batches\/([^/]+)$/.exec(path);
  if (method === "GET" && materialMatch) {
    const batch = materialBatchBodies.get(decodeURIComponent(materialMatch[1]!));
    return batch ? ok(batch) : notFound();
  }

  // Proposals rebind & acceptance
  const rebindMatch = /^\/api\/agent\/v1\/proposals\/([^/]+)\/rebind$/.exec(path);
  if (method === "POST" && rebindMatch) {
    return handleProposalRebind(decodeURIComponent(rebindMatch[1]!), body as RebindProposal);
  }
  const acceptMatch = /^\/api\/agent\/v1\/proposals\/([^/]+)\/acceptances$/.exec(path);
  if (method === "POST" && acceptMatch) {
    return handleProposalAccept(decodeURIComponent(acceptMatch[1]!), body as AcceptProposal);
  }

  // Runs cancellation & remix timeline
  const remixTimelineMatch = /^\/api\/agent\/v1\/runs\/([^/]+)\/remix-timeline$/.exec(path);
  if (method === "GET" && remixTimelineMatch) {
    return ok({ available: false } satisfies RemixTimeline);
  }
  const cancelMatch = /^\/api\/agent\/v1\/runs\/([^/]+)\/cancellations$/.exec(path);
  if (method === "POST" && cancelMatch) {
    const runId = decodeURIComponent(cancelMatch[1]!);
    const input = body as CancelRun;
    for (const state of states.values()) {
      const run = state.runs.find(item => item.id === runId);
      if (!run) continue;
      if (input.expectedRevision !== run.revision) {
        return errorResult(409, "STALE_REVISION", "制作状态已更新，请刷新后重试。");
      }
      const ended = run.state === "succeeded" || run.state === "failed" || run.state === "cancelled";
      if (!ended) {
        run.state = "cancelled";
        run.revision += 1;
        run.updatedAt = new Date().toISOString();
        emitBusiness(state.conversation.id, "run.changed", run.id, run.revision);
      }
      return {
        status: 202,
        body: {
          receiptId: nextId("rcp"),
          replayed: false,
          run,
          cancellation: ended ? "already_terminal" : "requested",
        } satisfies CancelReceipt,
      };
    }
    return notFound();
  }

  // Review approval history & latest feedback
  const approvalMatch = /^\/api\/agent\/v1\/works\/([^/]+)\/groups\/([^/]+)\/items\/([^/]+)\/(latest-feedback|approvals)$/.exec(path);
  if (method === "GET" && approvalMatch) {
    const key = approvalKey(
      decodeURIComponent(approvalMatch[1]!),
      decodeURIComponent(approvalMatch[2]!),
      decodeURIComponent(approvalMatch[3]!),
    );
    if (approvalMatch[4] === "latest-feedback") {
      return ok({ message: latestFeedbackByItem.get(key) ?? null });
    }
    return ok({ items: approvalHistories.get(key) ?? [], nextCursor: null } satisfies ReviewApprovalHistoryPage);
  }

  // Single entity readback
  const entityMatch = /^\/api\/agent\/v1\/(messages|artifacts|proposals|runs|works)\/([^/]+)$/.exec(path);
  if (method === "GET" && entityMatch) {
    const kind = entityMatch[1]!;
    const id = decodeURIComponent(entityMatch[2]!);
    for (const state of states.values()) {
      const found = kind === "messages" ? state.messages.find(item => item.id === id)
        : kind === "artifacts" ? state.artifacts.find(item => item.id === id)
        : kind === "proposals" ? state.proposals.find(item => item.id === id)
        : kind === "runs" ? state.runs.find(item => item.id === id)
        : state.works.find(item => item.id === id);
      if (found) return ok(found);
    }
    return notFound();
  }

  return null;
}

/** 安装内存 Mock 后端：接管 window.fetch 与 window.EventSource。预览页只装一次。 */
export function installMockBackend(): void {
  seedStates();
  const originalFetch = window.fetch.bind(window);
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const result = route(method, url, body);
    if (result) {
      if (result.contentType !== undefined) {
        return new Response(String(result.body), { status: result.status, headers: { "content-type": result.contentType } });
      }
      return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/api/agent/") || url.includes("/api/auth/")) {
      return new Response(
        JSON.stringify({
          code: "TEMPORARILY_UNAVAILABLE",
          message: "预览剧本未覆盖这个请求。",
          requestId: "",
          retryAction: "wait",
          currentRevisionId: null,
        } satisfies ContractError),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    }
    return originalFetch(input, init);
  }) as typeof window.fetch;
  window.EventSource = MockEventSource as unknown as typeof EventSource;
}
