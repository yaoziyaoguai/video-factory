import type { MessageInput, ModelBinding, ModelEntry, ProviderConnection } from "../../shared/agent/generated/contracts.js";
import { providerAdapters, textBaseUrl } from "../../shared/agent/provider-capabilities.js";
import type { AgentServiceOptions } from "./agent-service.js";
import { chatModelIntent, isMediaTaskBody, matchingModels, type ModelLabel } from "./chat-model-intent.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { chatDirectoryConnection, freezeChatBinding, reuseChatBinding } from "./provider-connections.js";
import { readProviderDirectory } from "./provider-directory.js";
import { directoryChatModels as catalog, findNativeTextModel, resolveThinkingLevel, thinkingCapabilityOf } from "./text-model.js";
import { canonicalJson } from "./util.js";

type AccountVersion = { revision: number; textRevision: number; sessionVersion: "local" | number | null };
type Choice = {
  modelId: string; connectionId: string; entryId: string | null;
  verified?: { version: AccountVersion; configurationRevisionId: string };
};
type Selected = { binding: ModelBinding | null; reply: string | null };
export type AccountCheck = {
  connectionId: string;
  version: AccountVersion;
} & ({ visible: Set<string>; incomplete: boolean } | { error: AgentError });
export interface PendingAccountCheck { local: boolean; lookup: () => Promise<AccountCheck> }

// 本地单用户与团队管理员的授权分别记录，团队成员或停用账号没有目录权限。
function accountVersion(db: AgentDatabase, ownerId: string): AccountVersion {
  return stmt(db, `SELECT p.revision, t.revision AS textRevision,
    CASE WHEN NOT EXISTS (SELECT 1 FROM studio_users) THEN 'local' ELSE
      (SELECT session_version FROM studio_users WHERE id=? AND role='admin' AND disabled_at IS NULL)
    END AS sessionVersion
    FROM provider_connection_settings p JOIN text_model_settings t ON t.id=1 WHERE p.id=1`).get(ownerId) as AccountVersion;
}

function sameVersion(a: AccountVersion, b: AccountVersion): boolean {
  return a.revision === b.revision && a.textRevision === b.textRevision && a.sessionVersion === b.sessionVersion;
}

function choices(models: ModelLabel[]): string {
  const labels = models.slice(0, 3).map(item => item.name === item.modelId ? item.modelId : `${item.name}（${item.modelId}）`);
  return labels.length ? `请指定完整型号或名称，如 ${labels.join("、")}，也可以说“恢复默认”。` : "请确认文本连接可用，或说“恢复默认”。";
}

function ambiguous(models: ModelLabel[]): never {
  throw new AgentError("INVALID_INPUT", `匹配到多个文本模型。${choices(models)}`);
}

interface SavedLabel extends ModelLabel {
  kind: ModelEntry["kind"];
  entryId: string;
  connectionId: string;
  version: string | null;
  enabled: number;
  modelBaseUrl: string | null;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
  thinkingLevel: string | null;
}

interface SavedConnection {
  connectionId: string;
  name: string;
  protocol: ProviderConnection["protocol"];
  baseUrl: string;
  enabled: number;
}

interface ActiveTextModel {
  name: string;
  binding: ModelBinding;
  modelId: string;
  entryId: string;
  connectionId: string;
  connectionName: string | null;
  providerIdentity: string;
}

interface ProviderSwitchIntent {
  /** null 表示泛指“换供应商 / 换 provider”，非空表示点名了目标供应商或连接名。 */
  targetProvider: string | null;
  /** 仅当消息明确出现“供应商/服务商/厂商/渠道/provider”时为 true。 */
  explicitProviderWord: boolean;
  persistent: boolean;
  hasTask: boolean;
}

const normKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s_-]+/gu, "");

// 只读公开连接标识与启用状态，绝不触碰或解密 apiKey 密文。
function savedConnections(db: AgentDatabase): SavedConnection[] {
  return stmt(db, `SELECT c.id AS connectionId,
    json_extract(c.configuration_json,'$.name') AS name,
    json_extract(c.configuration_json,'$.protocol') AS protocol,
    json_extract(c.configuration_json,'$.baseUrl') AS baseUrl,
    (json_extract(c.configuration_json,'$.enabled')=1
      AND typeof(json_extract(c.configuration_json,'$.apiKey'))='text'
      AND length(trim(json_extract(c.configuration_json,'$.apiKey')))>0) AS enabled
    FROM provider_connections c ORDER BY c.rowid`).all() as SavedConnection[];
}

// 仅接受真实 HTTP(S) 服务域（含非默认端口）；非法 URL、非 http(s) 协议或空 host 返回 null。
function httpServiceIdentityOf(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.host.toLowerCase();
    return host ? `host:${host}` : null;
  } catch {
    return null;
  }
}

// 泛指“换供应商”时按真实 HTTP 服务域（含非默认端口）区分供应商：
// 同一官方服务同 host 的多条连接（如指向同一 api.openai.com 的两条连接）视为同一家，不充当“另一家”；
// 兼容协议相同但 HTTP 服务域不同（如 Gemini 与 DeepSeek 同用 openai-chat-completions）仍视为不同供应商。
function providerIdentityOf(conn: Pick<SavedConnection, "connectionId" | "baseUrl"> | undefined, fallbackId: string): string {
  return httpServiceIdentityOf(conn?.baseUrl) ?? `conn:${conn?.connectionId ?? fallbackId}`;
}

function connectionAliases(conn: Pick<SavedConnection, "name" | "protocol" | "baseUrl">): Set<string> {
  const aliases = new Set<string>();
  if (conn.name) aliases.add(normKey(conn.name));
  // 仅对专属协议保留协议别名；通用兼容协议（openai / openai-chat-completions / anthropic-messages）
  // 严格按真实 HTTP 服务域推断官方厂商别名，避免把不同服务域的中转或异厂误认作同一家。
  switch (conn.protocol) {
    case "ark":
      for (const item of ["ark", "volcengine", "volc", "火山", "火山方舟", "方舟", "豆包"]) aliases.add(item);
      break;
    case "minimax":
      aliases.add("minimax");
      break;
    default:
      break;
  }
  try {
    const host = new URL(conn.baseUrl).hostname.toLowerCase();
    if (host === "api.openai.com") aliases.add("openai");
    else if (host === "generativelanguage.googleapis.com" || host === "aiplatform.googleapis.com") {
      for (const item of ["google", "gemini", "谷歌"]) aliases.add(item);
    } else if (host === "api.anthropic.com") {
      for (const item of ["anthropic", "claude"]) aliases.add(item);
    } else if (host === "api.deepseek.com") {
      for (const item of ["deepseek", "深度求索"]) aliases.add(item);
    } else if (host === "openrouter.ai") {
      aliases.add("openrouter");
    } else if (host === "dashscope.aliyuncs.com" || host === "dashscope-intl.aliyuncs.com") {
      for (const item of ["dashscope", "qwen", "通义", "通义千问", "阿里百炼", "百炼"]) aliases.add(item);
    } else if (host.endsWith(".volces.com")) {
      for (const item of ["ark", "volcengine", "火山", "火山方舟", "方舟"]) aliases.add(item);
    } else if (host === "api.minimax.chat" || host === "api.minimaxi.com" || host === "api.minimax.cn") {
      aliases.add("minimax");
    } else if (host === "api.moonshot.cn" || host === "api.moonshot.ai") {
      for (const item of ["moonshot", "kimi", "月之暗面"]) aliases.add(item);
    } else if (host === "open.bigmodel.cn" || host === "api.z.ai") {
      for (const item of ["zhipu", "glm", "智谱"]) aliases.add(item);
    } else if (host === "api.x.ai") {
      for (const item of ["xai", "grok"]) aliases.add(item);
    }
  } catch {
    // baseUrl 非法时仅按连接显示名与专属协议匹配。
  }
  return aliases;
}

function formatModelWithProvider(item: Pick<ActiveTextModel, "name" | "modelId" | "connectionName">): string {
  const base = item.name === item.modelId ? item.modelId : `${item.name}（${item.modelId}）`;
  return item.connectionName ? `${item.connectionName} / ${base}` : base;
}

function diverseProviderSlice(models: ActiveTextModel[], limit = 5): ActiveTextModel[] {
  // 按供应商轮询采样，避免某家模型较多时挤掉其他已配置供应商的可选项。
  const buckets = new Map<string, ActiveTextModel[]>();
  for (const item of models) {
    const list = buckets.get(item.connectionId) ?? [];
    list.push(item);
    buckets.set(item.connectionId, list);
  }
  const picked: ActiveTextModel[] = [];
  let round = 0;
  while (picked.length < limit) {
    let added = false;
    for (const list of buckets.values()) {
      if (round < list.length && picked.length < limit) {
        picked.push(list[round]!);
        added = true;
      }
    }
    if (!added) break;
    round += 1;
  }
  return picked;
}

function providerChoices(models: ActiveTextModel[]): string {
  const labels = diverseProviderSlice(models, 5).map(formatModelWithProvider);
  return labels.length
    ? `请指定完整型号或名称，如 ${labels.join("、")}，也可以说“恢复默认”。`
    : "请先在模型配置中启用其他供应商的文本模型，或说“恢复默认”。";
}

function matchingProviderConnections(
  connections: SavedConnection[],
  targetName: string,
  allowedConnectionIds?: ReadonlySet<string>,
): SavedConnection[] {
  const requested = normKey(targetName);
  if (!requested) return [];
  return connections.filter(conn => {
    if (providerAdapters[conn.protocol]?.textApi === null) return false;
    if (allowedConnectionIds && !allowedConnectionIds.has(conn.connectionId)) return false;
    return connectionAliases(conn).has(requested);
  });
}

const PROVIDER_PREAMBLE = /^(?:(?:请你?|麻烦你?|帮我|我想|我要|嗯+|好(?:的)?|行|那(?:就)?|对)(?:[\s,，、!！]+)?|(?:不是|不对)[\s,，、!！]+)*/;
const PROVIDER_SCOPE = /^(?:(仅?这一?(?:次|回|条(?:消息)?|轮)|本(?:次|条|轮))|(后面|之后|以后|后续|接下来|今后|从现在(?:开始|起)|(?:本|这个|当前)(?:会话|对话)(?:里|中)?))(?:都|就|只)?\s*,?\s*/;
const PROVIDER_NOUN = "(?:供应商|服务商|厂商|渠道|provider)";
const PROVIDER_SWITCH_VERB = "(?:切换到|切换为|切换成|切到|换到|换成|改为|改用|换用|换回)";
const PROVIDER_GENERIC_VERB = "(?:切换到|切换为|切换成|切换|切到|切|换到|换成|换|改为|改用|换用)";
const PROVIDER_OBJ_FIRST = new RegExp(`^(?:把|将)?(?:当前)?(?:文本)?${PROVIDER_NOUN}\\s*(${PROVIDER_SWITCH_VERB})\\s*:?\\s*`, "i");
const PROVIDER_VERB_FIRST = new RegExp(
  `^(?:帮我)?(${PROVIDER_GENERIC_VERB})\\s*(?:(?:一个|个|一家|家|另一家|另一个|其他|其它|别的|新的|新)\\s*)*(?:文本)?${PROVIDER_NOUN}(?![a-z0-9_])`,
  "i",
);
const PROVIDER_TARGET_LINK = /^(?:\s*(?:到|为|成|用|:|：)\s*)/;
const PROVIDER_NAME_HEAD = /^(?:帮我)?(?:把|将)?\s*(?:(切换到|切换为|切换成|切到|换到|换成|改为|改用|换用|换回)|(使用|用))\s*:?\s*/;
const PROVIDER_SUFFIX = new RegExp(`^(?:这个|这家)?(?:文本)?${PROVIDER_NOUN}(?![a-z0-9_])`, "i");
const PROVIDER_DISCUSSION = /^(?:吗|么|呢|好吗|好不好|行吗|行不行|可以|可不可以|能|会|有什么|有哪些|有啥|有没有|是|为什么|怎么|如何|怎样|区别|对比|比较|还是|或|和|与|跟|比|时|需要|支持|多少钱|到底|合适|而非|不|别|的)/;
const PROVIDER_QUOTED_CONTENT = /^(?:一词|这(?:句话?|个(?:名字|词|词语|角色|标题)|.{1,3}个字)|作为|当作|做为|(?:做|当|作|为)(?:故事)?(?:主角|标题|题目?|名字|角色|片名|开头|结尾|例子))/;
const PROVIDER_NON_TEXT_ACTION = /^(?:搜|搜索|查|找|打开|访问|登录|下载|上传|看|浏览器|账号|后台|官网)/;
// 紧随厂商名之后的媒体产品/通道/积分词（如 Google Flow / Google Veo / OpenAI Sora / 火山 Seedance / Google 会员积分），
// 属于媒体生产渠道指定而非聊天文本供应商切换。
const MEDIA_CHANNEL_AFTER_PROVIDER_RE =
  /^(?:flow(?:\s+(?:music|video))?|veo|lyria|imagen|colab|sora|dall[\s-]*e|tts|whisper|seedance|seedream|wanx?|kling|ltx|hailuo|midjourney|elevenlabs|海螺|万相|可灵|即梦|会员积分|积分|视频通道|视频渠道|音乐通道|音乐渠道|配音通道|生图通道)(?=$|[\s,，。.!?？;；0-9._-]|[\p{Script=Han}])/iu;

function extractProviderToken(rest: string, connectionNames: readonly string[]): string | null {
  if (!rest || /^[“”"'‘’「『《(\[<>\x60]/.test(rest)) return null;
  const lower = rest.toLowerCase();
  const byDisplay = connectionNames
    .map(name => name.normalize("NFKC"))
    .filter(name => name.length > 0 && lower.startsWith(name.toLowerCase()))
    .sort((a, b) => b.length - a.length)[0];
  const latin = /^[a-z0-9][a-z0-9_.+:/-]*/i.exec(rest)?.[0].replace(/[.:]+$/, "");
  if (byDisplay && byDisplay.length >= (latin?.length ?? 0)) return byDisplay;
  if (latin) return latin;
  const token = rest.split(/[\s,，。!?？;；:：]|(?:帮我|给我|来写|写|生成|继续|重新|这个|这家|供应商|服务商|厂商|渠道|provider|模型)/iu, 1)[0]!;
  return token || null;
}

// 解析消息开头的“换供应商”或按供应商名称切换意图；严格排斥询问、否定、引文和媒体生成任务。
function parseProviderSwitchIntent(
  text: string,
  connections: readonly SavedConnection[],
  textConnectionIds: ReadonlySet<string>,
): ProviderSwitchIntent | null {
  const line = text.normalize("NFKC").trim();
  const preamble = PROVIDER_PREAMBLE.exec(line);
  const afterPreamble = line.slice(preamble?.[0].length ?? 0);
  const scope = PROVIDER_SCOPE.exec(afterPreamble);
  const cursor = afterPreamble.slice(scope?.[0].length ?? 0);
  if (!cursor) return null;

  const textNames = connections
    .filter(conn => providerAdapters[conn.protocol]?.textApi !== null)
    .map(conn => conn.name);

  let targetProvider: string | null = null;
  let explicitProviderWord = false;
  let switching = true;
  let tail = "";

  const objFirst = PROVIDER_OBJ_FIRST.exec(cursor);
  const verbFirst = objFirst ? null : PROVIDER_VERB_FIRST.exec(cursor);
  if (objFirst) {
    explicitProviderWord = true;
    const rest = cursor.slice(objFirst[0].length);
    const token = extractProviderToken(rest, textNames);
    if (!token) return null;
    const afterToken = rest.slice(token.length).trimStart();
    if (MEDIA_CHANNEL_AFTER_PROVIDER_RE.test(afterToken)) return null;
    targetProvider = token;
    tail = afterToken.replace(PROVIDER_SUFFIX, "");
  } else if (verbFirst) {
    explicitProviderWord = true;
    const afterNoun = cursor.slice(verbFirst[0].length);
    const link = PROVIDER_TARGET_LINK.exec(afterNoun);
    if (link) {
      const rest = afterNoun.slice(link[0].length);
      const token = extractProviderToken(rest, textNames);
      if (!token) return null;
      const afterToken = rest.slice(token.length).trimStart();
      if (MEDIA_CHANNEL_AFTER_PROVIDER_RE.test(afterToken)) return null;
      targetProvider = token;
      tail = afterToken.replace(PROVIDER_SUFFIX, "");
    } else {
      tail = afterNoun;
    }
  } else {
    const head = PROVIDER_NAME_HEAD.exec(cursor);
    if (!head) return null;
    switching = Boolean(head[1]);
    const rest = cursor.slice(head[0].length);
    const token = extractProviderToken(rest, textNames);
    if (!token) return null;
    const suffix = rest.slice(token.length).trimStart();
    if (MEDIA_CHANNEL_AFTER_PROVIDER_RE.test(suffix)) return null;
    const withoutNoun = suffix.replace(PROVIDER_SUFFIX, "");
    explicitProviderWord = withoutNoun !== suffix;
    if (!explicitProviderWord) {
      // 未明说“供应商/provider”时，仅当命中已配置文本模型的连接名或官方供应商别名才拦截，不误伤普通词或素材格式。
      if (matchingProviderConnections([...connections], token, textConnectionIds).length === 0) return null;
    }
    targetProvider = token;
    tail = withoutNoun;
  }

  const rawTail = tail.trim();
  const hasClauseSeparator = /^[,，;；。\n]|^(?:然后|再|并|并且|接着|随后)\s*/u.test(rawTail);
  const body = rawTail.replace(/^[,，、;:；。!.]+\s*/, "");
  const explicitSwitchWithTask = explicitProviderWord || (switching && hasClauseSeparator);
  if (PROVIDER_DISCUSSION.test(body) || PROVIDER_QUOTED_CONTENT.test(body) || (!explicitSwitchWithTask && isMediaTaskBody(body))) return null;
  if (!explicitProviderWord && !switching && !scope && PROVIDER_NON_TEXT_ACTION.test(body)) return null;
  const unquoted = body
    .replace(/“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"]*"|'[^']*'/g, "")
    .split(/(?<!\d):/, 1)[0]!;
  const delegated = /^(?:请|帮我|给我)?(?:回答|翻译|解释)(?!\?)/.test(unquoted);
  const instruction = (delegated ? unquoted.split("\n", 1)[0]! : unquoted).trimEnd();
  if (/(?:别|不(?:要|用|必)?)(?:切换|换)(?:模型|供应商|服务商|厂商|渠道|provider|了|吧|[\s,。.!?;]|$)/i.test(instruction)) return null;
  if (/吗|会不会|能不能|可不可以|好不好|行不行|要不要|(?:怎么样|如何|么|呢)[。!]*$/.test(instruction)) return null;
  if (instruction.includes("?") && !delegated) return null;

  const hasTask = !/^(?:吧|好了|就行|即可|就好|(?:以后|后面|接下来)都用它)?[。.!]*$/.test(body);
  const persistent = !scope?.[1] && (Boolean(scope?.[2]) || switching || !hasTask);
  return { targetProvider, explicitProviderWord, persistent, hasTask };
}

// 只读公开标识。停用的名称也要识别，以免将明确点名误作普通聊天，或通过按需查询复活；绝不读取或解密 apiKey。
function savedLabels(db: AgentDatabase): SavedLabel[] {
  return stmt(db, `SELECT json_extract(m.value,'$.name') AS name, json_extract(m.value,'$.modelId') AS modelId,
    json_extract(m.value,'$.kind') AS kind, json_extract(m.value,'$.id') AS entryId, c.id AS connectionId,
    e.current_configuration_revision_id AS version,
    (json_extract(c.configuration_json,'$.enabled')=1
      AND typeof(json_extract(c.configuration_json,'$.apiKey'))='text'
      AND length(trim(json_extract(c.configuration_json,'$.apiKey')))>0
      AND json_extract(m.value,'$.enabled')=1) AS enabled,
    json_extract(m.value,'$.baseUrl') AS modelBaseUrl,
    json_extract(m.value,'$.contextWindowTokens') AS contextWindowTokens,
    json_extract(m.value,'$.maxOutputTokens') AS maxOutputTokens,
    json_extract(m.value,'$.thinkingLevel') AS thinkingLevel
    FROM provider_connections c, json_each(c.configuration_json,'$.models') m
    LEFT JOIN text_model_entries e ON e.id=json_extract(m.value,'$.id')`).all() as SavedLabel[];
}

// 推荐给余额不足系统通知的 MODEL_ID 严格白名单：
// 仅允许 ASCII 字母数字起始、后续字母数字与 ._-、总长 <= 80 且不以句点结尾；
// 明确剔除疑似密钥/令牌、内部配置 ID、域名样式与敏感词，绝不外泄凭据/URL/别名。
const SAFE_RECOMMENDED_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SUSPICIOUS_RECOMMENDED_MODEL_RE = new RegExp(
  [
    "^(?:cfg|conn|provider|enc)[-_]",
    "^(?:sk|pk|rk|ak|aklt|api|key|tok|token|secret|bearer|passwd|password|auth|cred|credential|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[baprs]|hf|r8|gsk|pplx|csk)[-_]",
    "^(?:AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,})",
    "(?:api[_-]?key|secret|token|password|passwd|bearer|private[_-]?key|access[_-]?key)",
    "^(?:https?|www)\\.",
    "\\.(?:com|cn|net|org|io|gov|edu|local|internal|test)$",
    "^[0-9a-f]{32,}$",
  ].join("|"),
  "i",
);

export function isSafeRecommendedModelId(modelId: unknown): modelId is string {
  if (typeof modelId !== "string") return false;
  if (!SAFE_RECOMMENDED_MODEL_ID_RE.test(modelId)) return false;
  if (modelId.endsWith(".")) return false;
  if (SUSPICIOUS_RECOMMENDED_MODEL_RE.test(modelId)) return false;
  return true;
}

interface ProjectedTextVersionRow {
  entryId: string;
  entryName: string;
  versionId: string;
  bindingFormat: 1 | 2;
  bindingJson: string;
  configurationJson: string;
  hasKey: number;
}

/**
 * 依据本次请求冻结的 model_binding_json（configurationRevisionId）与当前有效文本投影视图，
 * 在无需管理员权限、绝不读取或解密 apiKey 的前提下，推导可安全切换的备选文本型号：
 * - excludeSameProviderDomain=true（余额不足）：严格排除同一真实 HTTP 服务域下的所有型号；
 * - excludeSameProviderDomain=false（429 限流/免费层配额）：排除当前失败型号，优先其他真实 HTTP 服务域，其次同域其他可用型号。
 * 无法安全确认旧冻结归属、无满足条件的可用模型、存在同型号歧义或未通过白名单时一律返回 null。
 */
function recommendAlternativeTextModel(
  db: AgentDatabase,
  frozenBinding: ModelBinding | null | undefined,
  options: { excludeSameProviderDomain: boolean },
): string | null {
  if (!frozenBinding
    || typeof frozenBinding.configurationRevisionId !== "string" || !frozenBinding.configurationRevisionId
    || typeof frozenBinding.providerId !== "string" || !frozenBinding.providerId
    || typeof frozenBinding.connectionId !== "string" || !frozenBinding.connectionId
    || typeof frozenBinding.modelId !== "string" || !frozenBinding.modelId) {
    return null;
  }

  const hasConnections = Boolean(stmt(db, "SELECT 1 FROM provider_connection_settings WHERE id=1").get());
  if (!hasConnections) return null;
  const settings = stmt(db, "SELECT default_entry_id AS defaultEntryId FROM text_model_settings WHERE id=1").get() as
    { defaultEntryId: string | null } | undefined;
  if (!settings) return null;

  // 1) 从不可变冻结版本表确认本次失败请求的真实 HTTP 服务域（绝不读 api_key，不从当前默认或历史猜测）。
  const frozenVersion = stmt(db, `SELECT binding_json AS bindingJson, configuration_json AS configurationJson
    FROM text_model_versions WHERE configuration_revision_id=?`)
    .get(frozenBinding.configurationRevisionId) as { bindingJson: string; configurationJson: string } | undefined;
  if (!frozenVersion || frozenVersion.bindingJson !== canonicalJson(frozenBinding)) return null;

  let frozenBaseUrl: string | null = null;
  try {
    const frozenExec = JSON.parse(frozenVersion.configurationJson) as { baseUrl?: unknown; modelId?: unknown };
    if (frozenExec.modelId !== frozenBinding.modelId || typeof frozenExec.baseUrl !== "string") return null;
    frozenBaseUrl = frozenExec.baseUrl;
  } catch {
    return null;
  }
  const failedIdentity = httpServiceIdentityOf(frozenBaseUrl);
  if (!failedIdentity) return null;

  // 2) 结合当前已启用连接、已启用文本条目与真实有效投影版本，构建可靠的激活文本列表（保持稳定投影顺序）。
  const connections = savedConnections(db);
  const labels = savedLabels(db);
  const connById = new Map(connections.map(conn => [conn.connectionId, conn]));
  const textLabelsByEntryId = new Map<string, SavedLabel>();
  const duplicateEntryIds = new Set<string>();
  const nonTextLabels: ModelLabel[] = [];
  for (const label of labels) {
    if (label.kind !== "text") {
      nonTextLabels.push(label);
      continue;
    }
    if (textLabelsByEntryId.has(label.entryId)) {
      duplicateEntryIds.add(label.entryId);
    } else {
      textLabelsByEntryId.set(label.entryId, label);
    }
  }

  const projectedRows = stmt(db, `SELECT e.id AS entryId, e.name AS entryName,
    e.current_configuration_revision_id AS versionId,
    v.binding_format AS bindingFormat, v.binding_json AS bindingJson,
    v.configuration_json AS configurationJson,
    (typeof(v.api_key)='text' AND length(trim(v.api_key))>0) AS hasKey
    FROM text_model_entries e
    JOIN text_model_versions v ON v.configuration_revision_id = e.current_configuration_revision_id
    ORDER BY e.created_at ASC, e.id ASC`).all() as ProjectedTextVersionRow[];

  const active: Array<{ entryId: string; modelId: string; name: string; providerIdentity: string }> = [];
  for (const row of projectedRows) {
    if (row.hasKey !== 1 || duplicateEntryIds.has(row.entryId)) continue;
    const label = textLabelsByEntryId.get(row.entryId);
    if (!label || !label.enabled || label.version !== row.versionId) continue;
    const conn = connById.get(label.connectionId);
    if (!conn || !conn.enabled) continue;
    const textApi = providerAdapters[conn.protocol]?.textApi;
    if (!textApi) continue;
    if (typeof label.contextWindowTokens !== "number" || label.contextWindowTokens <= 0
      || typeof label.maxOutputTokens !== "number" || label.maxOutputTokens <= 0) continue;

    let binding: ModelBinding;
    let execution: {
      protocol?: unknown;
      baseUrl?: unknown;
      modelId?: unknown;
      contextWindowTokens?: unknown;
      maxOutputTokens?: unknown;
    };
    try {
      binding = JSON.parse(row.bindingJson) as ModelBinding;
      execution = JSON.parse(row.configurationJson) as typeof execution;
    } catch {
      continue;
    }
    if (binding.configurationRevisionId !== row.versionId || binding.modelId !== label.modelId) continue;
    if (execution.modelId !== label.modelId || execution.protocol !== textApi) continue;
    if (execution.protocol !== "openai-responses"
      && (row.bindingFormat === 1
        || (execution.protocol !== "anthropic-messages" && execution.protocol !== "openai-completions"))) {
      continue;
    }
    if (typeof execution.contextWindowTokens !== "number" || execution.contextWindowTokens <= 0
      || typeof execution.maxOutputTokens !== "number" || execution.maxOutputTokens <= 0) {
      continue;
    }
    const effectiveUrl = label.modelBaseUrl ?? conn.baseUrl;
    if (!effectiveUrl || typeof execution.baseUrl !== "string") continue;
    if (execution.baseUrl !== textBaseUrl(conn.protocol, effectiveUrl)) continue;

    const known = findNativeTextModel(textApi, label.modelId, execution.baseUrl);
    if (conn.protocol === "openai" && !known) continue;
    const capability = thinkingCapabilityOf(known);
    const level = resolveThinkingLevel(known, label.thinkingLevel as Parameters<typeof resolveThinkingLevel>[1]);
    if (capability && !capability.levels.includes(level)) continue;

    const identity = providerIdentityOf({ connectionId: conn.connectionId, baseUrl: execution.baseUrl }, conn.connectionId);
    if (!identity.startsWith("host:")) continue;

    active.push({
      entryId: row.entryId,
      modelId: label.modelId,
      name: row.entryName || label.name,
      providerIdentity: identity,
    });
  }

  // 3) 仅保留通过白名单、且可凭 MODEL_ID 唯一选中的候选。
  const safeUnique = (cand: { modelId: string }): boolean =>
    isSafeRecommendedModelId(cand.modelId)
    && active.filter(item => item.modelId === cand.modelId).length === 1
    && matchingModels(active, cand.modelId, true).length === 1
    && matchingModels(nonTextLabels, cand.modelId, true).length === 0;

  const pickPreferred = (candidates: typeof active): string | null => {
    if (!candidates.length) return null;
    if (settings.defaultEntryId) {
      const preferred = candidates.find(item => item.entryId === settings.defaultEntryId);
      if (preferred) return preferred.modelId;
    }
    return candidates[0]!.modelId;
  };

  // 优先其他真实 HTTP 服务域的可用型号。
  const crossDomain = active.filter(cand => cand.providerIdentity !== failedIdentity && safeUnique(cand));
  if (crossDomain.length > 0 || options.excludeSameProviderDomain) {
    return pickPreferred(crossDomain);
  }

  // 仅限 429 场景且无其他服务域可用时，退而推荐同服务域下不同于失败型号的唯一可用型号。
  const sameDomainOtherModel = active.filter(
    cand => cand.providerIdentity === failedIdentity
      && cand.modelId !== frozenBinding.modelId
      && safeUnique(cand),
  );
  return pickPreferred(sameDomainOtherModel);
}

/** 余额不足恢复推荐：严格排除同一真实 HTTP 服务域下的所有型号。 */
export function recommendCrossProviderTextModel(
  db: AgentDatabase,
  frozenBinding: ModelBinding | null | undefined,
): string | null {
  return recommendAlternativeTextModel(db, frozenBinding, { excludeSameProviderDomain: true });
}

/** HTTP 429（速率限制 / 免费层或单模型配额）恢复推荐：排除失败原型号，优先异域、其次同域其他可用型号。 */
export function recommendRateLimitFallbackTextModel(
  db: AgentDatabase,
  frozenBinding: ModelBinding | null | undefined,
): string | null {
  return recommendAlternativeTextModel(db, frozenBinding, { excludeSameProviderDomain: false });
}

// 只在新请求的接收事务内调用。目录查询返回给调用方在事务外执行，返回后从头复核。
export function selectChatModel(options: AgentServiceOptions, ownerId: string, conversationId: string, input: MessageInput,
  checked?: AccountCheck): Selected | PendingAccountCheck {
  const { db } = options;
  let version = checked ? accountVersion(db, ownerId) : undefined;
  if (checked && version && !sameVersion(version, checked.version)) {
    throw new AgentError("STALE_REVISION", "核对型号期间配置或权限已更新，请重新发送。");
  }
  const connected = Boolean(options.providerConnections && options.textModels);
  let entries: ModelEntry[] | undefined;
  let saved: SavedLabel[] | undefined;
  let savedConns: SavedConnection[] | undefined;
  const registered = () => saved ??= connected ? savedLabels(db) : [];
  const connections = () => savedConns ??= connected ? savedConnections(db) : [];
  const models = () => entries ??= [...(options.textModels?.() ?? options.models), ...(options.mediaModels?.() ?? [])];
  const intent = input.reviewConfirmation ? null : chatModelIntent(input.text, () => [
    ...registered(), ...models().map(item => ({ kind: item.kind, modelId: item.binding.modelId, name: item.name })),
  ], catalog);
  const configured = () => registered().filter(item => item.kind === "text");
  const providerIntent = !intent && !input.reviewConfirmation
    ? parseProviderSwitchIntent(input.text, connections(), new Set(configured().map(item => item.connectionId)))
    : null;
  const stored = intent ? null : stmt(db, "SELECT text_model_choice_json FROM conversations WHERE id=? AND owner_id=?")
    .pluck().get(conversationId, ownerId) as string | null;
  const currentChoice = stored ? JSON.parse(stored) as Choice : null;
  const previous = providerIntent ? null : currentChoice;
  if (connected && previous?.entryId === null && previous.verified) {
    version ??= accountVersion(db, ownerId);
    if (version.sessionVersion !== null && sameVersion(version, previous.verified.version)) {
      const binding = reuseChatBinding(db, previous.connectionId, previous.modelId, previous.verified.configurationRevisionId);
      if (binding) return { binding, reply: null };
    }
  }
  const hasMaterialsOrContext = Boolean(input.reviewContext || input.proposalRef || input.skillId
    || input.uploads?.length || input.librarySelections?.length);
  const buildActive = (): ActiveTextModel[] => {
    const connById = new Map(connections().map(conn => [conn.connectionId, conn]));
    const sources = new Map(configured().filter(item => item.enabled).map(item => [item.version, item]));
    return models().flatMap(({ kind, availability, binding, name }) => {
      if (kind !== "text" || availability !== "configured") return [];
      const source = sources.get(binding.configurationRevisionId);
      if (connected && source?.modelId !== binding.modelId) return [];
      const connectionId = source?.connectionId ?? binding.connectionId;
      const conn = connById.get(connectionId);
      return [{
        name,
        binding,
        modelId: binding.modelId,
        entryId: source?.entryId ?? binding.connectionId,
        connectionId,
        connectionName: conn?.name ?? null,
        providerIdentity: providerIdentityOf(conn, connectionId),
      }];
    });
  };

  if (providerIntent) {
    const active = buildActive();
    const connById = new Map(connections().map(conn => [conn.connectionId, conn]));
    const defaultBinding = options.defaultTextBinding();
    const currentConnectionId = currentChoice?.connectionId
      ?? (defaultBinding
        ? active.find(item =>
          item.binding.configurationRevisionId === defaultBinding.configurationRevisionId
          || item.connectionId === defaultBinding.connectionId
          || item.entryId === defaultBinding.connectionId)?.connectionId
          ?? defaultBinding.connectionId
        : null);
    const currentProviderIdentity = currentConnectionId
      ? providerIdentityOf(connById.get(currentConnectionId), currentConnectionId)
      : null;
    const otherProvider = currentProviderIdentity
      ? active.filter(item => item.providerIdentity !== currentProviderIdentity)
      : active;
    const localSwitch = !providerIntent.hasTask && !hasMaterialsOrContext;
    if (providerIntent.targetProvider === null) {
      if (!otherProvider.length) {
        throw new AgentError(
          "CAPABILITY_UNAVAILABLE",
          "当前没有其他已配置且启用的供应商文本模型；请先在模型配置中启用另一家供应商的文本模型，或为当前供应商充值后重试。",
        );
      }
      if (!localSwitch) {
        // 未明确点名目标供应商/型号时，禁止把任务或素材自动跨供应商发送。
        throw new AgentError(
          "INVALID_INPUT",
          "未指定具体目标供应商或型号，不会自动跨供应商发送当前消息或素材。" + providerChoices(otherProvider),
        );
      }
      if (!providerIntent.persistent) {
        throw new AgentError(
          "INVALID_INPUT",
          "仅本条切换需要同时指定具体型号和任务，不会自动跨供应商发送。" + providerChoices(otherProvider),
        );
      }
      if (otherProvider.length > 1) {
        throw new AgentError("INVALID_INPUT", "匹配到多个其他供应商的文本模型。" + providerChoices(otherProvider));
      }
      const item = otherProvider[0]!;
      stmt(db, "UPDATE conversations SET text_model_choice_json=? WHERE id=? AND owner_id=?")
        .run(JSON.stringify({ modelId: item.modelId, connectionId: item.connectionId, entryId: item.entryId } satisfies Choice), conversationId, ownerId);
      const label = item.connectionName ? `${item.connectionName} / ${item.modelId}` : item.modelId;
      return {
        binding: null,
        reply: `本对话后续将使用另一家供应商（${label}）。未发送任何消息或素材，请重新发送要继续的任务。`,
      };
    }

    const matchedConns = matchingProviderConnections(
      connections(),
      providerIntent.targetProvider,
      providerIntent.explicitProviderWord ? undefined : new Set(configured().map(item => item.connectionId)),
    );
    const fallbackChoices = otherProvider.length ? otherProvider : active;
    if (!matchedConns.length) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "未找到匹配的已配置供应商。" + providerChoices(fallbackChoices));
    }
    const matchedIds = new Set(matchedConns.map(conn => conn.connectionId));
    const matchedActive = active.filter(item => matchedIds.has(item.connectionId));
    if (!matchedActive.length) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "指定的供应商已停用或没有可用的文本模型。" + providerChoices(fallbackChoices));
    }
    if (matchedActive.length > 1) {
      throw new AgentError("INVALID_INPUT", "该供应商下匹配到多个文本模型。" + providerChoices(matchedActive));
    }
    const item = matchedActive[0]!;
    if (providerIntent.persistent) {
      stmt(db, "UPDATE conversations SET text_model_choice_json=? WHERE id=? AND owner_id=?")
        .run(JSON.stringify({ modelId: item.modelId, connectionId: item.connectionId, entryId: item.entryId } satisfies Choice), conversationId, ownerId);
    }
    if (!localSwitch) return { binding: item.binding, reply: null };
    if (!providerIntent.persistent) {
      return { binding: null, reply: "仅本条指定模型。请把任务和型号写在同一条消息里，后续选择未改变。" };
    }
    return {
      binding: null,
      reply: `本对话后续将使用文本模型 ${item.modelId}${item.connectionName ? `（${item.connectionName}）` : ""}。`,
    };
  }

  const local = intent && !intent.hasTask && !hasMaterialsOrContext;
  function finish(choice: Choice | null, binding: ModelBinding | null): Selected {
    if (intent?.persistent || previous?.entryId === null) {
      stmt(db, "UPDATE conversations SET text_model_choice_json=? WHERE id=? AND owner_id=?")
        .run(choice ? JSON.stringify(choice) : null, conversationId, ownerId);
    }
    if (!local) return { binding, reply: null };
    const label = choice?.modelId ?? binding?.modelId;
    const reply = !intent.persistent ? "仅本条指定模型。请把任务和型号写在同一条消息里，后续选择未改变。"
      : choice ? `本对话后续将使用文本模型 ${label}。${choice.verified ? "账号目录已列出该型号，未核验额度。" : ""}`
      : `本对话已恢复默认文本模型${label ? `（${label}）` : "，当前没有可用的默认型号"}。`;
    return { binding: null, reply };
  }
  const name = previous?.modelId ?? intent?.name;
  if (!name) return finish(null, options.defaultTextBinding());

  // 使用稳定的条目身份跟随换 Key，不沿用旧版本，也不在删除后改投同名连接。
  const configuredText = configured();
  const active = buildActive();
  const unavailable = (reason: string): never => { throw new AgentError("CAPABILITY_UNAVAILABLE", reason + choices(active)); };
  const nativeExact = matchingModels(catalog, name, true);
  const savedExact = matchingModels(configuredText, name, true);
  const enabled = previous
    ? active.filter(item => item.modelId === previous.modelId && item.connectionId === previous.connectionId
      && (previous.entryId === null || item.entryId === previous.entryId))
    : matchingModels(active, name, nativeExact.length > 0 || savedExact.length > 0);
  if (enabled.length > 1) ambiguous(enabled);
  if (enabled.length) {
    const item = enabled[0]!;
    return finish({ modelId: item.modelId, connectionId: item.connectionId, entryId: item.entryId }, item.binding);
  }
  if (!previous && !savedExact.length) {
    // 若明确说“把模型切换到 OpenAI / Google”等供应商名，按该供应商下的已配置文本模型解析。
    const matchedConns = matchingProviderConnections(connections(), name);
    if (matchedConns.length) {
      const matchedIds = new Set(matchedConns.map(conn => conn.connectionId));
      const matchedActive = active.filter(item => matchedIds.has(item.connectionId));
      if (!matchedActive.length) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "指定的供应商已停用或没有可用的文本模型。" + providerChoices(active));
      }
      if (matchedActive.length > 1) {
        throw new AgentError("INVALID_INPUT", "该供应商下匹配到多个文本模型。" + providerChoices(matchedActive));
      }
      const item = matchedActive[0]!;
      return finish({ modelId: item.modelId, connectionId: item.connectionId, entryId: item.entryId }, item.binding);
    }
  }
  if (previous?.entryId || savedExact.length) return unavailable("选择的文本型号已停用或不可用。");
  const matches = nativeExact.length ? nativeExact : matchingModels(catalog, name);
  if (!connected || !matches.length) return unavailable("未找到匹配的可用文本模型。");

  // 有团队账号时，创作者只能使用管理员已启用的型号，不能借聊天探测账号目录。
  version ??= accountVersion(db, ownerId);
  if (version.sessionVersion === null) {
    throw new AgentError("FORBIDDEN", "未登记的文本型号仅管理员可按需选择。" + choices(active));
  }
  const source = chatDirectoryConnection(db, new Set(matches.map(item => item.provider)), previous?.connectionId);
  if (!source) return unavailable("没有可用于此型号的已启用官方连接。");
  const { connection, provider } = source;
  const candidates = matches.filter(item => item.provider === provider);
  if ((!nativeExact.length && matchingModels(configuredText, name).length)
    || candidates.some(candidate => configuredText.some(item => item.modelId === candidate.modelId))) {
    return unavailable("指定的文本型号已停用或配置不可用。");
  }
  if (!checked) {
    const identity = { connectionId: connection.id, version };
    return { local: Boolean(local), lookup: async () => {
      try {
        const directory = await readProviderDirectory(connection, options.chatDirectoryFetch);
        const listed = directory.models.filter(item => item.status === "listed" && item.kinds.includes("text"));
        return { ...identity, visible: new Set(listed.map(item => item.id)), incomplete: directory.hasMore };
      } catch (error) {
        // 目录适配器的业务错误已经脱敏。其他异常不能回显，重入后先核对并发提交的回执。
        const failure = error instanceof AgentError ? error : new AgentError("TEMPORARILY_UNAVAILABLE", "读取账号目录失败，请稍后重试。");
        return { ...identity, error: failure };
      }
    } };
  }
  if (checked.connectionId !== connection.id) {
    throw new AgentError("STALE_REVISION", "核对型号期间连接已更新，请重新发送。");
  }
  if ("error" in checked) {
    throw new AgentError(checked.error.code, "未能核实账号目录中的型号。" + checked.error.message + choices(active),
      { retryAction: checked.error.retryAction });
  }
  const available = candidates.filter(item => checked.visible.has(item.modelId));
  if (checked.incomplete && (candidates.length > 1 || !available.length)) {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", "账号目录不完整，未能核实指定的唯一型号。" + choices(active));
  }
  if (!available.length) return unavailable("当前账号目录未列出该文本型号。");
  if (available.length > 1) ambiguous(available);
  const modelId = available[0]!.modelId;
  const binding = freezeChatBinding(db, connection, modelId, options.clock());
  return finish({ modelId, connectionId: connection.id, entryId: null,
    verified: { version, configurationRevisionId: binding.configurationRevisionId } }, binding);
}
