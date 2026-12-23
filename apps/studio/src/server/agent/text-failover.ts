import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type {
  MessageInput, ModelBinding, ModelEntry, ProviderConnection, ReviewConfirmation, ReviewContext,
} from "../../shared/agent/generated/contracts.js";
import { providerAdapters, textBaseUrl } from "../../shared/agent/provider-capabilities.js";
import { stmt, type AgentDatabase } from "./db.js";
import { resolveRequestMediaOutboundPolicy } from "./media-outbound-gateway.js";
import { findNativeTextModel, resolveTextModelIdentity, resolveThinkingLevel, thinkingCapabilityOf } from "./text-model.js";
import { canonicalJson } from "./util.js";

// 默认文本对话跨已启用供应商自动恢复：
// - 统一读取当前已启用、凭据齐全且通过有效投影校验的文本线路池（绝不调用 frame_open，不扫磁盘 JSONL）；
// - 维护按用户 / 真实 HTTP 服务域 / 有效版本隔离的短期冷却（成功、换 Key 或到期自动恢复）；
// - 受理期只冻结原授权池与轻量 DB 风险；真正需改线路时（含规避冷却默认与同请求故障切换）
//   复核已装载 Pi 有效分支/投影消息与当前 DB 范围，风险无法判断则不切、不盲发；
// - 冷却选路与失败提示推荐同源，绝不绕回已失败或冷却中的线路，且不修改全局默认与用户对话偏好。

export type TextRouteCooldownReason =
  | "rate_limited"
  | "quota_exceeded"
  | "balance_exhausted"
  | "upstream_unavailable";

export const TEXT_ROUTE_COOLDOWN_TTL_MS: Readonly<Record<TextRouteCooldownReason, number>> = {
  rate_limited: 60_000,
  quota_exceeded: 300_000,
  balance_exhausted: 600_000,
  upstream_unavailable: 60_000,
};

const COOLDOWN_REASON_PRIORITY: Readonly<Record<TextRouteCooldownReason, number>> = {
  balance_exhausted: 4,
  quota_exceeded: 3,
  rate_limited: 2,
  upstream_unavailable: 1,
};

// 推荐与系统提示外显的 MODEL_ID 严格白名单：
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

// 仅接受真实 HTTP(S) 服务域（含非默认端口）；非法 URL、非 http(s) 协议或空 host 返回 null。
export function httpServiceIdentityOf(baseUrl: string | null | undefined): string | null {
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

export interface ActiveTextRoute {
  entryId: string;
  name: string;
  modelId: string;
  connectionId: string;
  connectionName: string;
  domainIdentity: string;
  configurationRevisionId: string;
  binding: ModelBinding;
  isDefault: boolean;
}

export interface AuthorizedRouteSnapshot {
  entryId: string;
  connectionId: string;
  modelId: string;
  domainIdentity: string;
  configurationRevisionId: string;
  binding: ModelBinding;
}

export interface SelectedTextRouting {
  selectionMode: "default" | "explicit";
  failoverEligible: boolean;
  ineligibleReason: string | null;
  authorizedRoutes: AuthorizedRouteSnapshot[];
}

export interface FailoverSwitchRecord {
  kind: "cooldown_avoidance" | "provider_failover";
  fromBinding: ModelBinding;
  toBinding: ModelBinding;
  fromDomain: string | null;
  toDomain: string;
  reason: TextRouteCooldownReason;
  responseStatus: number | null;
  at: string;
}

export interface RequestTextFailoverPlan {
  requestId: string;
  ownerId: string;
  conversationId: string;
  selectionMode: "default" | "explicit";
  failoverEligible: boolean;
  ineligibleReason: string | null;
  initialBinding: ModelBinding;
  activeBinding: ModelBinding;
  authorizedRoutes: AuthorizedRouteSnapshot[];
  failoverEvents: FailoverSwitchRecord[];
}

interface SavedConnectionMeta {
  connectionId: string;
  name: string;
  protocol: ProviderConnection["protocol"];
  baseUrl: string;
  enabled: number;
}

interface SavedLabelMeta {
  name: string;
  modelId: string;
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

interface ProjectedTextVersionRow {
  entryId: string;
  entryName: string;
  versionId: string;
  bindingFormat: 1 | 2;
  bindingJson: string;
  configurationJson: string;
  hasKey: number;
}

export interface ActiveTextPoolSnapshot {
  defaultEntryId: string | null;
  routes: ActiveTextRoute[];
  nonTextLabels: Array<{ modelId: string; name: string }>;
}

/**
 * 唯一文本有效线路池读取：结合已启用连接、已启用文本条目与不可变投影版本构建稳定有序列表。
 * 全程不读取或解密 api_key 密文，供选路、冷却、运行期复核与失败提示共同复用。
 */
export function readActiveTextPool(db: AgentDatabase): ActiveTextPoolSnapshot {
  const hasConnections = Boolean(stmt(db, "SELECT 1 FROM provider_connection_settings WHERE id=1").get());
  if (!hasConnections) return { defaultEntryId: null, routes: [], nonTextLabels: [] };
  const settings = stmt(db, "SELECT default_entry_id AS defaultEntryId FROM text_model_settings WHERE id=1").get() as
    { defaultEntryId: string | null } | undefined;
  if (!settings) return { defaultEntryId: null, routes: [], nonTextLabels: [] };

  const connections = stmt(db, `SELECT c.id AS connectionId,
    json_extract(c.configuration_json,'$.name') AS name,
    json_extract(c.configuration_json,'$.protocol') AS protocol,
    json_extract(c.configuration_json,'$.baseUrl') AS baseUrl,
    (json_extract(c.configuration_json,'$.enabled')=1
      AND typeof(json_extract(c.configuration_json,'$.apiKey'))='text'
      AND length(trim(json_extract(c.configuration_json,'$.apiKey')))>0) AS enabled
    FROM provider_connections c ORDER BY c.rowid`).all() as SavedConnectionMeta[];

  const labels = stmt(db, `SELECT json_extract(m.value,'$.name') AS name, json_extract(m.value,'$.modelId') AS modelId,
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
    LEFT JOIN text_model_entries e ON e.id=json_extract(m.value,'$.id')`).all() as SavedLabelMeta[];

  const connById = new Map(connections.map(conn => [conn.connectionId, conn]));
  const textLabelsByEntryId = new Map<string, SavedLabelMeta>();
  const duplicateEntryIds = new Set<string>();
  const nonTextLabels: Array<{ modelId: string; name: string }> = [];
  for (const label of labels) {
    if (label.kind !== "text") {
      nonTextLabels.push({ modelId: label.modelId, name: label.name });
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

  const routes: ActiveTextRoute[] = [];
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
    if (typeof effectiveUrl !== "string" || !effectiveUrl || typeof label.modelId !== "string"
      || typeof execution.baseUrl !== "string") continue;
    const identity = resolveTextModelIdentity(conn, { modelId: label.modelId, baseUrl: label.modelBaseUrl },
      { protocol: execution.protocol, modelId: label.modelId, baseUrl: execution.baseUrl });
    if (execution.baseUrl !== textBaseUrl(identity.protocol, identity.baseUrl)) continue;

    const known = findNativeTextModel(textApi, label.modelId, execution.baseUrl);
    if (conn.protocol === "openai" && !known) continue;
    const capability = thinkingCapabilityOf(known);
    const level = resolveThinkingLevel(known, label.thinkingLevel as Parameters<typeof resolveThinkingLevel>[1]);
    if (capability && !capability.levels.includes(level)) continue;

    const domainIdentity = httpServiceIdentityOf(execution.baseUrl);
    if (!domainIdentity) continue;

    routes.push({
      entryId: row.entryId,
      name: row.entryName || label.name,
      modelId: label.modelId,
      connectionId: conn.connectionId,
      connectionName: conn.name,
      domainIdentity,
      configurationRevisionId: row.versionId,
      binding,
      isDefault: settings.defaultEntryId === row.entryId,
    });
  }

  return { defaultEntryId: settings.defaultEntryId, routes, nonTextLabels };
}

export function listActiveTextRoutes(db: AgentDatabase): ActiveTextRoute[] {
  return readActiveTextPool(db).routes;
}

/** 从不可变冻结版本表确认某条绑定对应的真实 HTTP 服务域（绝不调用 frame_open）。 */
export function resolveFrozenBindingDomain(db: AgentDatabase, binding: ModelBinding | null | undefined): string | null {
  if (!binding
    || typeof binding.configurationRevisionId !== "string" || !binding.configurationRevisionId
    || typeof binding.providerId !== "string" || !binding.providerId
    || typeof binding.connectionId !== "string" || !binding.connectionId
    || typeof binding.modelId !== "string" || !binding.modelId) {
    return null;
  }
  const row = stmt(db, `SELECT binding_json AS bindingJson, configuration_json AS configurationJson
    FROM text_model_versions WHERE configuration_revision_id=?`)
    .get(binding.configurationRevisionId) as { bindingJson: string; configurationJson: string } | undefined;
  if (!row || row.bindingJson !== canonicalJson(binding)) return null;
  try {
    const exec = JSON.parse(row.configurationJson) as { baseUrl?: unknown; modelId?: unknown };
    if (exec.modelId !== binding.modelId || typeof exec.baseUrl !== "string") return null;
    return httpServiceIdentityOf(exec.baseUrl);
  } catch {
    return null;
  }
}

function toAuthorizedRouteSnapshot(route: ActiveTextRoute): AuthorizedRouteSnapshot {
  return {
    entryId: route.entryId,
    connectionId: route.connectionId,
    modelId: route.modelId,
    domainIdentity: route.domainIdentity,
    configurationRevisionId: route.configurationRevisionId,
    binding: route.binding,
  };
}

// —— 短期冷却（按用户 / 真实服务域 / 有效版本） ——

interface CooldownRow {
  owner_id: string;
  domain_identity: string;
  scope: "domain" | "version";
  effective_version: string;
  connection_id: string;
  domain_revisions_json: string;
  reason: TextRouteCooldownReason;
  recorded_at: string;
  expires_at: string;
}

export interface ActiveCooldownHit {
  scope: "domain" | "version";
  reason: TextRouteCooldownReason;
  expiresAt: string;
}

function parseTimestampMs(iso: string): number {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : 0;
}

export function recordRouteCooldown(
  db: AgentDatabase,
  input: {
    ownerId: string;
    now: string;
    domainIdentity: string;
    configurationRevisionId: string;
    reason: TextRouteCooldownReason;
    activeRoutes?: readonly ActiveTextRoute[];
  },
): void {
  const activeRoutes = input.activeRoutes ?? listActiveTextRoutes(db);
  // 仅对当前仍处于活跃投影的有效版本落冷却；若请求在途期间已完成换 Key 或下线，
  // 绝不能用旧版本的迟到失败污染新 Key 或已更新的有效线路。
  const matchedActive = activeRoutes.find(
    route => route.configurationRevisionId === input.configurationRevisionId
      && route.domainIdentity === input.domainIdentity,
  );
  if (!matchedActive) return;

  const scope: "domain" | "version" = input.reason === "balance_exhausted" ? "domain" : "version";
  const ttlMs = TEXT_ROUTE_COOLDOWN_TTL_MS[input.reason];
  const nowMs = parseTimestampMs(input.now);
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const domainRevisions = [
    ...new Set(
      activeRoutes
        .filter(route => route.domainIdentity === input.domainIdentity)
        .map(route => route.configurationRevisionId),
    ),
  ].sort();

  stmt(
    db,
    `INSERT INTO text_route_cooldowns(
       owner_id, domain_identity, scope, effective_version, connection_id,
       domain_revisions_json, reason, recorded_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_id, domain_identity, scope, effective_version) DO UPDATE SET
       connection_id = excluded.connection_id,
       domain_revisions_json = excluded.domain_revisions_json,
       reason = excluded.reason,
       recorded_at = excluded.recorded_at,
       expires_at = CASE WHEN excluded.expires_at > text_route_cooldowns.expires_at THEN excluded.expires_at ELSE text_route_cooldowns.expires_at END`,
  ).run(
    input.ownerId,
    input.domainIdentity,
    scope,
    matchedActive.configurationRevisionId,
    matchedActive.connectionId,
    JSON.stringify(domainRevisions),
    input.reason,
    input.now,
    expiresAt,
  );
}

/** 线路成功响应后立即恢复对应用户/真实域/有效版本的冷却（域级余额冷却一并解除）。 */
export function clearRouteCooldownOnSuccess(
  db: AgentDatabase,
  input: {
    ownerId: string;
    domainIdentity: string;
    configurationRevisionId: string;
  },
): void {
  stmt(
    db,
    `DELETE FROM text_route_cooldowns
     WHERE owner_id = ? AND domain_identity = ?
       AND (scope = 'domain' OR effective_version = ?)`,
  ).run(input.ownerId, input.domainIdentity, input.configurationRevisionId);
}

/** 在保存连接前捕获各连接当前有效的文本版本集合，供换 Key 或地址变更后精确失效旧冷却。 */
export function snapshotTextRevisionsByConnection(db: AgentDatabase): Map<string, Set<string>> {
  const byConn = new Map<string, Set<string>>();
  for (const route of listActiveTextRoutes(db)) {
    const set = byConn.get(route.connectionId) ?? new Set<string>();
    set.add(route.configurationRevisionId);
    byConn.set(route.connectionId, set);
  }
  return byConn;
}

/**
 * 换 Key / 变更执行版本后立即恢复冷却：
 * - 若连接的文本有效版本集合完全替换为新版本（典型为换 Key），清理该连接相关的旧版本与域级冷却；
 * - 若连接未换 Key（旧有效版本仍活跃），保留原冷却不被无关编辑误清。
 */
export function invalidateCooldownsForChangedConnections(
  db: AgentDatabase,
  beforeByConnection: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  const allRows = stmt(db, "SELECT * FROM text_route_cooldowns").all() as CooldownRow[];
  if (!allRows.length) return;
  const afterByConnection = snapshotTextRevisionsByConnection(db);
  const activeRevisions = new Set<string>();
  for (const set of afterByConnection.values()) {
    for (const rev of set) activeRevisions.add(rev);
  }

  const del = stmt(
    db,
    `DELETE FROM text_route_cooldowns
     WHERE owner_id = ? AND domain_identity = ? AND scope = ? AND effective_version = ?`,
  );

  for (const row of allRows) {
    const before = beforeByConnection.get(row.connection_id);
    const after = afterByConnection.get(row.connection_id);
    if (row.scope === "version") {
      if (!activeRevisions.has(row.effective_version)) {
        del.run(row.owner_id, row.domain_identity, row.scope, row.effective_version);
      }
      continue;
    }
    let recorded: string[] | null = null;
    try {
      const parsed = JSON.parse(row.domain_revisions_json);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(item => typeof item === "string")) {
        recorded = parsed;
      }
    } catch {
      recorded = null;
    }
    if (!recorded) {
      // 损坏的域冷却记录仅在对应连接已换新版本（与原版本集无重叠）时清理，不静默假设可清除。
      if (!after || !after.has(row.effective_version)) {
        del.run(row.owner_id, row.domain_identity, row.scope, row.effective_version);
      }
      continue;
    }
    const recordedSet = new Set(recorded);
    const connStillUsesOldVersion = after ? [...after].some(rev => recordedSet.has(rev)) : false;
    if (!after || !connStillUsesOldVersion) {
      del.run(row.owner_id, row.domain_identity, row.scope, row.effective_version);
    }
  }
}

/**
 * 唯一冷却判定入口（供选路、运行期故障切换与失败提示推荐同源调用）：
 * 严格按 ownerId / domainIdentity / 有效版本判断，且自动忽略已过期或已换 Key 失效的记录。
 */
export function activeCooldownForRoute(
  db: AgentDatabase,
  ownerId: string,
  route: Pick<ActiveTextRoute, "domainIdentity" | "connectionId" | "configurationRevisionId">,
  allActiveRoutes: readonly ActiveTextRoute[],
  nowIso: string,
): ActiveCooldownHit | null {
  const nowMs = parseTimestampMs(nowIso);
  const rows = stmt(
    db,
    `SELECT * FROM text_route_cooldowns WHERE owner_id = ? AND domain_identity = ?`,
  ).all(ownerId, route.domainIdentity) as CooldownRow[];
  if (!rows.length) return null;

  let best: ActiveCooldownHit | null = null;
  for (const row of rows) {
    if (parseTimestampMs(row.expires_at) <= nowMs) continue;
    let matches = false;
    if (row.scope === "version") {
      matches = row.effective_version === route.configurationRevisionId;
    } else {
      let recorded: string[] | null = null;
      try {
        const parsed = JSON.parse(row.domain_revisions_json);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(item => typeof item === "string")) {
          recorded = parsed;
        }
      } catch {
        recorded = null;
      }
      if (!recorded) {
        // 损坏的域冷却 JSON 保守保持冷却生效（fail-closed），绝不吞掉损坏数据放行故障域。
        process.emitWarning(`text-failover: 域冷却记录 JSON 损坏，保守维持冷却 [${row.domain_identity}]`);
        matches = true;
      } else {
        const recordedSet = new Set(recorded);
        if (recordedSet.has(route.configurationRevisionId)) {
          matches = true;
        } else {
          // 同一失败连接若仍有任一旧有效版本存活，说明未换 Key（例如仅新增同连接型号），仍视为该域余额冷却中；
          // 若失败连接全部版本已更新（换 Key），则冷却自动失效。
          matches = allActiveRoutes.some(
            item => item.domainIdentity === route.domainIdentity
              && item.connectionId === row.connection_id
              && recordedSet.has(item.configurationRevisionId),
          );
        }
      }
    }
    if (!matches) continue;
    if (!best || COOLDOWN_REASON_PRIORITY[row.reason] > COOLDOWN_REASON_PRIORITY[best.reason]) {
      best = { scope: row.scope, reason: row.reason, expiresAt: row.expires_at };
    }
  }
  return best;
}

// —— 请求级自动恢复计划与切换留痕 ——

interface RequestFailoverRow {
  request_id: string;
  owner_id: string;
  conversation_id: string;
  selection_mode: "default" | "explicit";
  failover_eligible: number;
  ineligible_reason: string | null;
  initial_binding_json: string;
  active_binding_json: string;
  authorized_routes_json: string;
  failover_events_json: string;
}

export function saveRequestFailoverPlan(
  db: AgentDatabase,
  now: string,
  input: {
    requestId: string;
    ownerId: string;
    conversationId: string;
    binding: ModelBinding;
    routing: SelectedTextRouting;
  },
): void {
  const bindingJson = canonicalJson(input.binding);
  stmt(
    db,
    `INSERT INTO request_text_failover(
       request_id, owner_id, conversation_id, selection_mode, failover_eligible,
       ineligible_reason, initial_binding_json, active_binding_json,
       authorized_routes_json, failover_events_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
  ).run(
    input.requestId,
    input.ownerId,
    input.conversationId,
    input.routing.selectionMode,
    input.routing.failoverEligible ? 1 : 0,
    input.routing.ineligibleReason,
    bindingJson,
    bindingJson,
    JSON.stringify(input.routing.authorizedRoutes),
    now,
  );
}

export function readRequestFailoverPlan(db: AgentDatabase, requestId: string): RequestTextFailoverPlan | null {
  const row = stmt(db, "SELECT * FROM request_text_failover WHERE request_id = ?").get(requestId) as
    | RequestFailoverRow
    | undefined;
  if (!row) return null;
  try {
    const initialBinding = JSON.parse(row.initial_binding_json) as ModelBinding;
    const activeBinding = JSON.parse(row.active_binding_json) as ModelBinding;
    const authorizedRoutes = JSON.parse(row.authorized_routes_json) as unknown;
    const failoverEvents = JSON.parse(row.failover_events_json) as unknown;
    if (!Array.isArray(authorizedRoutes) || !Array.isArray(failoverEvents)) {
      process.emitWarning(`text-failover: 请求 ${requestId} 恢复计划 JSON 结构异常，禁止自动切换`);
      return null;
    }
    return {
      requestId: row.request_id,
      ownerId: row.owner_id,
      conversationId: row.conversation_id,
      selectionMode: row.selection_mode,
      failoverEligible: row.failover_eligible === 1,
      ineligibleReason: row.ineligible_reason,
      initialBinding,
      activeBinding,
      authorizedRoutes: authorizedRoutes as AuthorizedRouteSnapshot[],
      failoverEvents: failoverEvents as FailoverSwitchRecord[],
    };
  } catch {
    process.emitWarning(`text-failover: 请求 ${requestId} 恢复计划 JSON 损坏，禁止自动切换`);
    return null;
  }
}

/**
 * 原子复核候选线路实时有效性并更新在途请求的实际模型绑定与切换审计轨迹：
 * 1) 在 SQLite 事务内对 await 期间可能发生的停用、换 Key、删型号、停用账号或新增冷却做最后核验；
 * 2) 若审计轨迹 JSON 损坏则保守拒绝本次切换，绝不覆盖破坏原审计记录或产生绑定漂移；
 * 3) 按 execution_epoch 与 stop_requested=0 守卫防止过期 runner 覆盖。
 */
export function recordRequestFailoverSwitch(
  db: AgentDatabase,
  now: string,
  input: {
    requestId: string;
    epoch: number;
    ownerId: string;
    candidate: ActiveTextRoute;
    nextBinding: ModelBinding;
    event: FailoverSwitchRecord;
  },
): boolean {
  return db.transaction(() => {
    if (!isOwnerAuthorizedForTextPool(db, input.ownerId)) {
      process.emitWarning(`text-failover: 请求 ${input.requestId} 落库前核验账号已停用，拒绝切换`);
      return false;
    }
    const liveRoutes = listActiveTextRoutes(db);
    const live = liveRoutes.find(route => route.entryId === input.candidate.entryId);
    if (
      !live
      || live.configurationRevisionId !== input.candidate.configurationRevisionId
      || live.connectionId !== input.candidate.connectionId
      || live.modelId !== input.candidate.modelId
      || live.domainIdentity !== input.candidate.domainIdentity
      || canonicalJson(live.binding) !== canonicalJson(input.candidate.binding)
      || canonicalJson(live.binding) !== canonicalJson(input.nextBinding)
    ) {
      process.emitWarning(`text-failover: 请求 ${input.requestId} 候选线路在切换落库前已停用或换版本，拒绝切换`);
      return false;
    }
    if (activeCooldownForRoute(db, input.ownerId, live, liveRoutes, now) !== null) {
      process.emitWarning(`text-failover: 请求 ${input.requestId} 候选线路在切换落库前已进入冷却，拒绝切换`);
      return false;
    }

    const existing = stmt(
      db,
      "SELECT failover_events_json FROM request_text_failover WHERE request_id = ?",
    ).get(input.requestId) as { failover_events_json: string } | undefined;
    if (!existing) return false;
    let events: FailoverSwitchRecord[];
    try {
      const parsed = JSON.parse(existing.failover_events_json) as unknown;
      if (!Array.isArray(parsed)) {
        process.emitWarning(`text-failover: 请求 ${input.requestId} 审计轨迹结构损坏，拒绝切换`);
        return false;
      }
      events = [...(parsed as FailoverSwitchRecord[]), input.event];
    } catch {
      process.emitWarning(`text-failover: 请求 ${input.requestId} 审计轨迹 JSON 损坏，拒绝切换`);
      return false;
    }

    const bindingJson = canonicalJson(input.nextBinding);
    const updated = stmt(
      db,
      `UPDATE requests SET model_id = ?, model_binding_json = ?, updated_at = ?
       WHERE id = ? AND state = 'running' AND execution_epoch = ? AND stop_requested = 0`,
    ).run(input.nextBinding.modelId, bindingJson, now, input.requestId, input.epoch);
    if (updated.changes !== 1) return false;

    stmt(
      db,
      `UPDATE request_text_failover
       SET active_binding_json = ?, failover_events_json = ?, updated_at = ?
       WHERE request_id = ?`,
    ).run(bindingJson, JSON.stringify(events), now, input.requestId);
    return true;
  })();
}

/**
 * 从同会话最近一条已完成的默认模式请求派生恢复粘性版本：
 * 仅用于故障默认仍冷却时优先沿用上次成功线路；用户恢复默认、显式切模或默认恢复成功后自动退位。
 */
function lastCompletedDefaultRevisionId(db: AgentDatabase, ownerId: string, conversationId: string): string | null {
  // 跳过不调用文本模型的纯审阅认可请求（如仅“认可”按钮），保留前序默认恢复线路粘性；
  // 本地“恢复默认”或显式切换仍会终止前序粘性。
  const row = stmt(
    db,
    `SELECT f.selection_mode AS selectionMode, f.active_binding_json AS activeBindingJson
     FROM requests r
     JOIN messages m ON m.id = r.message_id
     LEFT JOIN request_text_failover f ON f.request_id = r.id
     WHERE r.conversation_id = ? AND r.owner_id = ? AND r.state = 'completed'
       AND NOT (r.model_binding_json IS NULL AND m.review_confirmation_json IS NOT NULL)
     ORDER BY r.queue_seq DESC LIMIT 1`,
  ).get(conversationId, ownerId) as { selectionMode: string | null; activeBindingJson: string | null } | undefined;
  if (!row || row.selectionMode !== "default" || !row.activeBindingJson) return null;
  try {
    const parsed = JSON.parse(row.activeBindingJson) as { configurationRevisionId?: unknown };
    return typeof parsed.configurationRevisionId === "string" && parsed.configurationRevisionId
      ? parsed.configurationRevisionId
      : null;
  } catch {
    return null;
  }
}

// —— 外发隐私与授权风险检查（轻量 DB 范围 + 已装载 Pi 有效分支/投影消息） ——

const PURE_TEXT_ARTIFACT_KINDS = new Set(["prompt", "script", "analysis"]);
const PURE_TEXT_REVISION_FORMATS = new Set(["markdown", "text", "json"]);

// 允许留在安全纯文字创作会话 Pi 历史中的最小工具集合：
// 绝不包含任何媒体看帧、审片、素材检索/导入、Skill 读取、代码工作区、配音/字幕或付费制作工具。
const SAFE_PURE_TEXT_HISTORY_TOOLS = new Set([
  "start_work",
  "read_work",
  "deliver_artifacts",
  "deliver_text_draft",
  "confirm_review",
  "record_work_feedback",
  "update_work_memory",
  "read_artifact",
]);

const SAFE_PI_META_TYPES = new Set([
  "session",
  "model_change",
  "thinking_level_change",
  "label",
  "session_info",
]);

const RISKY_READ_ARTIFACT_TEXT_RE =
  /"format"\s*:\s*"(?:media|subtitles|project)"|^(?:已看范围：|t=\d+ms)/mu;

function isRiskyUserPromptText(text: string): boolean {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("/skill:")) return true;
  if (text.includes("[本条消息附带的创作者素材]")) return true;
  return false;
}

function isPureTextArtifactRevision(db: AgentDatabase, ownerId: string, artifactId: string, revisionId: string): boolean {
  const row = stmt(
    db,
    `SELECT a.kind AS kind, json_extract(r.content_json, '$.format') AS format
     FROM artifacts a
     JOIN artifact_revisions r ON r.artifact_id = a.id
     WHERE a.id = ? AND a.owner_id = ? AND r.id = ?`,
  ).get(artifactId, ownerId, revisionId) as { kind: string; format: string | null } | undefined;
  return Boolean(
    row
    && PURE_TEXT_ARTIFACT_KINDS.has(row.kind)
    && typeof row.format === "string"
    && PURE_TEXT_REVISION_FORMATS.has(row.format),
  );
}

function assessReviewConfirmationRisk(db: AgentDatabase, ownerId: string, confirmation: ReviewConfirmation): string | null {
  if ("kind" in confirmation) {
    if (confirmation.kind === "standalone_artifact") {
      return isPureTextArtifactRevision(db, ownerId, confirmation.artifactId, confirmation.revisionId)
        ? null
        : "non_text_review_confirmation";
    }
    return "media_review_confirmation";
  }
  if (!confirmation.items.length) return "empty_review_confirmation";
  for (const item of confirmation.items) {
    if (item.source.kind !== "artifact_revision") return "non_artifact_review_confirmation";
    if (!isPureTextArtifactRevision(db, ownerId, item.source.artifactId, item.source.revisionId)) {
      return "non_text_review_confirmation";
    }
  }
  return null;
}

function assessReviewContextRisk(db: AgentDatabase, ownerId: string, reviewContext: ReviewContext): string | null {
  if (!reviewContext.source) return null;
  if (reviewContext.source.kind !== "artifact_revision") return "non_artifact_review_context";
  return isPureTextArtifactRevision(db, ownerId, reviewContext.source.artifactId, reviewContext.source.revisionId)
    ? null
    : "non_text_review_context";
}

/**
 * 轻量 DB 外发与越权风险检查（仅查本会话轻量 SQL，绝不读磁盘或扫描 Pi JSONL）：
 * - 放行纯文字聊天及纯文字创作续写（prompt/script/analysis + markdown/text/json 修订及其纯文字审阅认可）；
 * - 严格拦截上传附件、作品库选材、Skill、任何媒体/字幕/工程产物、审片/剪辑任务、提案/付费运行与主动续剪。
 */
export function assessDbConversationOutboundRisk(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  currentInput?: Pick<
    MessageInput,
    "uploads" | "librarySelections" | "skillId" | "reviewContext" | "reviewConfirmation" | "proposalRef" | "target"
  >,
  requestId?: string | null,
): string | null {
  // 最高优先级隐私红线：会话或当前请求处于 local_only 时，严禁任何跨供应商故障切换或冷却规避切商。
  const convRow = stmt(db, "SELECT 1 FROM conversations WHERE id = ? AND owner_id = ?")
    .get(conversationId, ownerId);
  if (convRow) {
    if (resolveRequestMediaOutboundPolicy(db, { ownerId, conversationId }) === "local_only") {
      return "media_outbound_local_only";
    }
    if (requestId) {
      const reqRow = stmt(db, "SELECT 1 FROM requests WHERE id = ? AND owner_id = ? AND conversation_id = ?")
        .get(requestId, ownerId, conversationId);
      if (reqRow && resolveRequestMediaOutboundPolicy(db, { ownerId, conversationId, requestId }) === "local_only") {
        return "media_outbound_local_only";
      }
    }
  }

  if (currentInput) {
    if (currentInput.uploads && currentInput.uploads.length > 0) return "current_uploads";
    if (currentInput.librarySelections && currentInput.librarySelections.length > 0) return "current_library_selections";
    if (currentInput.skillId !== null && currentInput.skillId !== undefined) return "current_skill";
    if (currentInput.proposalRef != null) return "current_proposal_ref";
    if (currentInput.reviewConfirmation != null) {
      const risk = assessReviewConfirmationRisk(db, ownerId, currentInput.reviewConfirmation);
      if (risk) return risk;
    }
    if (currentInput.reviewContext != null) {
      const risk = assessReviewContextRisk(db, ownerId, currentInput.reviewContext);
      if (risk) return risk;
    }
    if (currentInput.target != null) {
      const targetArtifact = stmt(db, "SELECT kind FROM artifacts WHERE id = ? AND owner_id = ?")
        .get(currentInput.target.artifactId, ownerId) as { kind: string } | undefined;
      if (!targetArtifact || !PURE_TEXT_ARTIFACT_KINDS.has(targetArtifact.kind)) {
        return "current_non_text_target";
      }
    }
  }

  const riskyMessage = stmt(
    db,
    `SELECT 1 FROM messages
     WHERE conversation_id = ? AND owner_id = ? AND (
       (uploads_json IS NOT NULL AND trim(uploads_json) NOT IN ('', '[]'))
       OR (library_selections_json IS NOT NULL AND trim(library_selections_json) NOT IN ('', '[]'))
       OR json_valid(references_json) = 0
       OR (json_valid(references_json) = 1 AND (
         COALESCE(json_array_length(references_json, '$.proposalIds'), 0) > 0
         OR COALESCE(json_array_length(references_json, '$.runIds'), 0) > 0
         OR COALESCE(json_array_length(references_json, '$.materialBatchIds'), 0) > 0
       ))
     ) LIMIT 1`,
  ).get(conversationId, ownerId);
  if (riskyMessage) return "history_db_message_risk";

  const riskyReviewMsg = stmt(
    db,
    `SELECT review_context_json AS reviewContextJson, review_confirmation_json AS reviewConfirmationJson
     FROM messages
     WHERE conversation_id = ? AND owner_id = ?
       AND (review_context_json IS NOT NULL OR review_confirmation_json IS NOT NULL)`,
  ).all(conversationId, ownerId) as Array<{ reviewContextJson: string | null; reviewConfirmationJson: string | null }>;
  for (const row of riskyReviewMsg) {
    if (row.reviewContextJson) {
      try {
        const risk = assessReviewContextRisk(db, ownerId, JSON.parse(row.reviewContextJson) as ReviewContext);
        if (risk) return risk;
      } catch {
        return "history_db_corrupt_review_context";
      }
    }
    if (row.reviewConfirmationJson) {
      try {
        const risk = assessReviewConfirmationRisk(db, ownerId, JSON.parse(row.reviewConfirmationJson) as ReviewConfirmation);
        if (risk) return risk;
      } catch {
        return "history_db_corrupt_review_confirmation";
      }
    }
  }

  const riskyRequest = stmt(
    db,
    `SELECT 1 FROM requests
     WHERE conversation_id = ? AND owner_id = ? AND skill_id IS NOT NULL
     LIMIT 1`,
  ).get(conversationId, ownerId);
  if (riskyRequest) return "history_db_skill_request";

  const riskyMediaArtifact = stmt(
    db,
    `SELECT 1 WHERE
       EXISTS (
         SELECT 1 FROM artifacts
         WHERE conversation_id = ? AND kind NOT IN ('prompt', 'script', 'analysis')
       )
       OR EXISTS (
         SELECT 1 FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
         WHERE a.conversation_id = ?
           AND (
             json_valid(r.content_json) = 0
             OR COALESCE(json_extract(r.content_json, '$.format'), '') NOT IN ('markdown', 'text', 'json')
           )
       )`,
  ).get(conversationId, conversationId);
  if (riskyMediaArtifact) return "history_db_non_text_artifact";

  const riskyEntity = stmt(
    db,
    `SELECT 1 WHERE
       EXISTS (SELECT 1 FROM proposals WHERE conversation_id = ?)
       OR EXISTS (SELECT 1 FROM production_runs WHERE conversation_id = ?)
       OR EXISTS (SELECT 1 FROM production_blobs WHERE conversation_id = ?)
       OR EXISTS (SELECT 1 FROM material_search_batches WHERE conversation_id = ?)
       OR EXISTS (
         SELECT 1 FROM library_input_preparations lip
         JOIN works w ON w.id = lip.work_id
         WHERE w.conversation_id = ?
       )
       OR EXISTS (SELECT 1 FROM director_continuations WHERE conversation_id = ?)
       OR EXISTS (SELECT 1 FROM edit_jobs WHERE conversation_id = ?)`,
  ).get(
    conversationId,
    conversationId,
    conversationId,
    conversationId,
    conversationId,
    conversationId,
    conversationId,
  );
  if (riskyEntity) return "history_db_media_or_production_entities";

  return null;
}

function assessPiMessageOutboundRisk(message: unknown): string | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return "history_pi_malformed_message";
  }
  const msg = message as { role?: unknown; content?: unknown; details?: unknown; toolName?: unknown };
  if (msg.details && typeof msg.details === "object") {
    const details = msg.details as { privateEditMedia?: unknown; visualEvidence?: unknown };
    if (details.privateEditMedia || details.visualEvidence) {
      return "history_pi_private_media";
    }
  }
  if (msg.role === "system") return null;
  if (msg.role === "user") {
    if (typeof msg.content === "string") {
      return isRiskyUserPromptText(msg.content) ? "history_pi_user_skill_or_upload" : null;
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "text") {
          return "history_pi_user_non_text";
        }
        const text = (block as { text?: unknown }).text;
        if (typeof text !== "string" || isRiskyUserPromptText(text)) {
          return "history_pi_user_skill_or_upload";
        }
      }
      return null;
    }
    return "history_pi_unknown_user_content";
  }
  if (msg.role === "assistant") {
    if (!Array.isArray(msg.content)) return "history_pi_unknown_assistant_content";
    for (const block of msg.content) {
      if (!block || typeof block !== "object") return "history_pi_unknown_assistant_block";
      const kind = (block as { type?: unknown }).type;
      if (kind === "text" || kind === "thinking") continue;
      if (kind === "toolCall") {
        const name = (block as { name?: unknown }).name;
        if (typeof name !== "string" || !SAFE_PURE_TEXT_HISTORY_TOOLS.has(name)) {
          return "history_pi_risky_tool_call";
        }
        continue;
      }
      return "history_pi_assistant_non_text";
    }
    return null;
  }
  if (msg.role === "toolResult") {
    if (typeof msg.toolName !== "string" || !SAFE_PURE_TEXT_HISTORY_TOOLS.has(msg.toolName)) {
      return "history_pi_risky_tool_result";
    }
    if (!Array.isArray(msg.content)) return "history_pi_unknown_tool_content";
    for (const block of msg.content) {
      if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "text") {
        return "history_pi_tool_non_text";
      }
      const text = (block as { text?: unknown }).text;
      if (typeof text !== "string") return "history_pi_tool_non_text";
      if (msg.toolName === "read_artifact" && RISKY_READ_ARTIFACT_TEXT_RE.test(text)) {
        return "history_pi_read_media_artifact";
      }
    }
    return null;
  }
  return "history_pi_special_role";
}

/**
 * 仅核对内存中已装载的 Pi 有效分支与将投影消息（绝不扫描磁盘全量 JSONL）：
 * - 允许纯文字消息与安全纯文字创作工具调用/结果；
 * - 任何图片/非文本块、私密媒体或视觉证据、非白名单工具、Skill、续剪 custom_message、
 *   分支摘要或无法验证的压缩/未知结构一律保守拦截（无法判断则不切，不盲发）。
 */
export function assessLivePiBranchOutboundRisk(session: AgentSession): string | null {
  const manager = session.sessionManager as unknown as {
    getBranch?: () => unknown[];
    buildSessionProjection?: () => { messages?: unknown[] };
  } | undefined;
  if (!manager || typeof manager.getBranch !== "function") {
    return "history_pi_unverifiable";
  }

  let branch: unknown[];
  try {
    branch = manager.getBranch();
  } catch {
    return "history_pi_unverifiable";
  }
  if (!Array.isArray(branch)) return "history_pi_unverifiable";

  let sawVerifiedMessage = false;
  let sawVerifiedCompaction = false;
  for (const raw of branch) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return "history_pi_malformed_entry";
    }
    const entry = raw as { type?: unknown; message?: unknown };
    if (typeof entry.type !== "string") return "history_pi_malformed_entry";
    if (SAFE_PI_META_TYPES.has(entry.type)) continue;
    if (entry.type === "compaction") {
      // 有效分支上若出现压缩节点且前序未见完整已核验消息，无法确认摘要是否混入媒体/私密内容，保守拦截。
      if (!sawVerifiedMessage) return "history_pi_compaction_unverified";
      sawVerifiedCompaction = true;
      continue;
    }
    if (entry.type === "message") {
      const risk = assessPiMessageOutboundRisk(entry.message);
      if (risk) return risk;
      sawVerifiedMessage = true;
      continue;
    }
    return `history_pi_${entry.type}`;
  }

  // 同时核对当前已装载或将要投影的会话消息集合，防止运行期状态与有效分支脱节。
  let projected: unknown[] | null = null;
  if (typeof manager.buildSessionProjection === "function") {
    try {
      const built = manager.buildSessionProjection();
      if (!built || !Array.isArray(built.messages)) return "history_pi_projection_unverifiable";
      projected = built.messages;
    } catch {
      return "history_pi_projection_unverifiable";
    }
  }
  const stateMessages = (session.agent as unknown as { state?: { messages?: unknown } } | undefined)?.state?.messages;
  const toCheck = projected ?? (Array.isArray(stateMessages) ? stateMessages : null);
  if (toCheck) {
    for (const msg of toCheck) {
      if (sawVerifiedCompaction && msg && typeof msg === "object" && (msg as { role?: unknown }).role === "compactionSummary") {
        continue;
      }
      const risk = assessPiMessageOutboundRisk(msg);
      if (risk) return risk;
    }
  }
  return null;
}

/** 团队模式下复核当前用户在执行切换时仍处于有效未停用状态。 */
function isOwnerAuthorizedForTextPool(db: AgentDatabase, ownerId: string): boolean {
  const row = stmt(
    db,
    `SELECT CASE
       WHEN NOT EXISTS (SELECT 1 FROM studio_users) THEN 1
       ELSE EXISTS (SELECT 1 FROM studio_users WHERE id = ? AND disabled_at IS NULL)
     END AS ok`,
  ).get(ownerId) as { ok: number } | undefined;
  return row?.ok === 1;
}

// —— 受理期冻结候选快照 & 执行期使用前复核选路 ——

/**
 * 受理期默认选路冻结（仅在 SQLite 事务内做轻量 DB 风险与原授权池快照，绝不扫磁盘或切换模型）：
 * 真正改线路（含规避冷却默认与同请求故障切换）统一延后到执行期装载 Pi 有效分支核对后执行。
 */
export function buildDefaultAcceptanceRouting(
  db: AgentDatabase,
  input: {
    ownerId: string;
    conversationId: string;
    defaultBinding: ModelBinding | null;
    currentInput: Pick<
      MessageInput,
      "uploads" | "librarySelections" | "skillId" | "reviewContext" | "reviewConfirmation" | "proposalRef" | "target"
    >;
  },
): SelectedTextRouting {
  if (!input.defaultBinding) {
    return {
      selectionMode: "default",
      failoverEligible: false,
      ineligibleReason: "no_default_binding",
      authorizedRoutes: [],
    };
  }
  const dbRisk = assessDbConversationOutboundRisk(db, input.ownerId, input.conversationId, input.currentInput);
  if (dbRisk !== null) {
    return {
      selectionMode: "default",
      failoverEligible: false,
      ineligibleReason: dbRisk,
      authorizedRoutes: [],
    };
  }
  if (!isOwnerAuthorizedForTextPool(db, input.ownerId)) {
    return {
      selectionMode: "default",
      failoverEligible: false,
      ineligibleReason: "owner_not_authorized",
      authorizedRoutes: [],
    };
  }
  const activeRoutes = listActiveTextRoutes(db);
  const bindingJson = canonicalJson(input.defaultBinding);
  const matchedDefault = activeRoutes.find(
    route => route.configurationRevisionId === input.defaultBinding!.configurationRevisionId
      && canonicalJson(route.binding) === bindingJson,
  );
  if (!matchedDefault) {
    return {
      selectionMode: "default",
      failoverEligible: false,
      ineligibleReason: "no_active_pool_default",
      authorizedRoutes: [],
    };
  }
  return {
    selectionMode: "default",
    failoverEligible: true,
    ineligibleReason: null,
    authorizedRoutes: activeRoutes.map(toAuthorizedRouteSnapshot),
  };
}

/**
 * 运行期使用前复核并选择下一条可用异域备选线路：
 * 1) 严格限定在请求受理时原授权的候选池快照内（绝不越权跳到事后新增或换 Key 的未授权版本）；
 * 2) 实时复核当前数据库有效投影与账号状态（已停用/删除/换版本/失密钥的候选立即剔除）；
 * 3) 严格排除已尝试/需规避的真实服务域（无重复域、不回环）与当前处于短期冷却中的线路；
 * 4) 优先沿用同会话最近一次成功完成的默认恢复线路（粘性），其次异域默认，其次稳定投影顺序。
 */
export function selectNextFailoverCandidate(
  db: AgentDatabase,
  input: {
    ownerId: string;
    conversationId: string;
    now: string;
    authorizedRoutes: readonly AuthorizedRouteSnapshot[];
    attemptedDomains: ReadonlySet<string>;
    liveRoutes?: readonly ActiveTextRoute[];
  },
): ActiveTextRoute | null {
  if (!input.authorizedRoutes.length) return null;
  if (!isOwnerAuthorizedForTextPool(db, input.ownerId)) return null;

  const liveRoutes = input.liveRoutes ?? listActiveTextRoutes(db);
  if (!liveRoutes.length) return null;
  const liveByEntryId = new Map(liveRoutes.map(route => [route.entryId, route]));

  const eligible: ActiveTextRoute[] = [];
  const seenDomains = new Set<string>();
  for (const auth of input.authorizedRoutes) {
    const live = liveByEntryId.get(auth.entryId);
    if (!live) continue;
    if (
      live.configurationRevisionId !== auth.configurationRevisionId
      || live.connectionId !== auth.connectionId
      || live.modelId !== auth.modelId
      || live.domainIdentity !== auth.domainIdentity
      || canonicalJson(live.binding) !== canonicalJson(auth.binding)
    ) {
      continue;
    }
    if (input.attemptedDomains.has(live.domainIdentity) || seenDomains.has(live.domainIdentity)) continue;
    if (activeCooldownForRoute(db, input.ownerId, live, liveRoutes, input.now) !== null) continue;
    seenDomains.add(live.domainIdentity);
    eligible.push(live);
  }
  if (!eligible.length) return null;

  const stickyRev = lastCompletedDefaultRevisionId(db, input.ownerId, input.conversationId);
  if (stickyRev) {
    const stickyMatch = eligible.find(route => route.configurationRevisionId === stickyRev);
    if (stickyMatch) return stickyMatch;
  }
  const preferredDefault = eligible.find(route => route.isDefault);
  return preferredDefault ?? eligible[0]!;
}

// —— 用户可见脱敏线路与切换原因说明 ——

export function describeCooldownReason(reason: TextRouteCooldownReason): string {
  switch (reason) {
    case "balance_exhausted":
      return "供应商 API 余额不足";
    case "quota_exceeded":
      return "当前模型配额耗尽 HTTP 429";
    case "rate_limited":
      return "请求速率限制 HTTP 429";
    case "upstream_unavailable":
      return "上游服务暂时不可用 HTTP 5xx";
  }
}

export function formatSafeModelDisclosure(modelId: string | null | undefined): string {
  return isSafeRecommendedModelId(modelId) ? `「${modelId}」` : "备选文本模型";
}

export function formatCompletedFailoverNotice(input: {
  finalModelId: string;
  switches: readonly Pick<FailoverSwitchRecord, "kind" | "reason">[];
}): string | null {
  if (!input.switches.length) return null;
  const finalLabel = formatSafeModelDisclosure(input.finalModelId);
  const failovers = input.switches.filter(item => item.kind === "provider_failover");
  const avoidances = input.switches.filter(item => item.kind === "cooldown_avoidance");
  if (failovers.length > 0) {
    const reasons = [...new Set(failovers.map(hop => describeCooldownReason(hop.reason)))];
    const reasonClause = reasons.length === 1
      ? `原文本线路遇到${reasons[0]}`
      : `原文本线路及中间备选依次遇到${reasons.join("、")}`;
    return `${reasonClause}，本回合已自动切换并改由${finalLabel}完成答复；默认模型与对话偏好未改变。`;
  }
  const reasonText = describeCooldownReason(avoidances[0]!.reason);
  return `默认文本线路正处于短期冷却（${reasonText}），本回合已自动避开故障线路并由${finalLabel}完成答复；默认模型与对话偏好未改变。`;
}
