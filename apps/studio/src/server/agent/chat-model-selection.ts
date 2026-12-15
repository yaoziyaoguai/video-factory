import type { MessageInput, ModelBinding, ModelEntry } from "../../shared/agent/generated/contracts.js";
import type { AgentServiceOptions } from "./agent-service.js";
import { chatModelIntent, matchingModels, type ModelLabel } from "./chat-model-intent.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { chatDirectoryConnection, freezeChatBinding, reuseChatBinding } from "./provider-connections.js";
import { readProviderDirectory } from "./provider-directory.js";
import { directoryChatModels as catalog } from "./text-model.js";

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
}

// 只读公开标识。停用的名称也要识别，以免将明确点名误作普通聊天，或通过按需查询复活。
function savedLabels(db: AgentDatabase): SavedLabel[] {
  return stmt(db, `SELECT json_extract(m.value,'$.name') AS name, json_extract(m.value,'$.modelId') AS modelId,
    json_extract(m.value,'$.kind') AS kind, json_extract(m.value,'$.id') AS entryId, c.id AS connectionId,
    e.current_configuration_revision_id AS version,
    (json_extract(c.configuration_json,'$.enabled')=1 AND json_extract(c.configuration_json,'$.apiKey') IS NOT NULL
      AND json_extract(m.value,'$.enabled')=1) AS enabled
    FROM provider_connections c, json_each(c.configuration_json,'$.models') m
    LEFT JOIN text_model_entries e ON e.id=json_extract(m.value,'$.id')`).all() as SavedLabel[];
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
  const registered = () => saved ??= connected ? savedLabels(db) : [];
  const models = () => entries ??= [...(options.textModels?.() ?? options.models), ...(options.mediaModels?.() ?? [])];
  const intent = input.reviewConfirmation ? null : chatModelIntent(input.text, () => [
    ...registered(), ...models().map(item => ({ kind: item.kind, modelId: item.binding.modelId, name: item.name })),
  ], catalog);
  const stored = intent ? null : stmt(db, "SELECT text_model_choice_json FROM conversations WHERE id=? AND owner_id=?")
    .pluck().get(conversationId, ownerId) as string | null;
  const previous = stored ? JSON.parse(stored) as Choice : null;
  if (connected && previous?.entryId === null && previous.verified) {
    version ??= accountVersion(db, ownerId);
    if (version.sessionVersion !== null && sameVersion(version, previous.verified.version)) {
      const binding = reuseChatBinding(db, previous.connectionId, previous.modelId, previous.verified.configurationRevisionId);
      if (binding) return { binding, reply: null };
    }
  }
  const local = intent && !intent.hasTask && !input.reviewContext && !input.proposalRef && !input.skillId
    && !input.uploads?.length && !input.librarySelections?.length;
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
  const configured = registered().filter(item => item.kind === "text");
  const sources = new Map(configured.filter(item => item.enabled).map(item => [item.version, item]));
  const active = models().flatMap(({ kind, availability, binding, name }) => {
    if (kind !== "text" || availability !== "configured") return [];
    const source = sources.get(binding.configurationRevisionId);
    if (connected && source?.modelId !== binding.modelId) return [];
    return [{ name, binding, modelId: binding.modelId, entryId: source?.entryId ?? binding.connectionId,
      connectionId: source?.connectionId ?? binding.connectionId }];
  });
  const unavailable = (reason: string): never => { throw new AgentError("CAPABILITY_UNAVAILABLE", reason + choices(active)); };
  const nativeExact = matchingModels(catalog, name, true);
  const savedExact = matchingModels(configured, name, true);
  const enabled = previous
    ? active.filter(item => item.modelId === previous.modelId && item.connectionId === previous.connectionId
      && (previous.entryId === null || item.entryId === previous.entryId))
    : matchingModels(active, name, nativeExact.length > 0 || savedExact.length > 0);
  if (enabled.length > 1) ambiguous(enabled);
  if (enabled.length) {
    const item = enabled[0]!;
    return finish({ modelId: item.modelId, connectionId: item.connectionId, entryId: item.entryId }, item.binding);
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
  if ((!nativeExact.length && matchingModels(configured, name).length)
    || candidates.some(candidate => configured.some(item => item.modelId === candidate.modelId))) {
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
