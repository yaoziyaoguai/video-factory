import { subscribeToAuthenticationLoss } from "../auth-api.js";
import type { FramePage } from "./frame-pages.js";

// S1 设置读协调器：按「登录会话 × 权限 × 资源 × 刷新代次」合并在途 GET，
// 并在确认导航且有权限时支持一次性短窗交接（绝不持久化、绝不缓存密钥、跨账号/登出/变更立即失效）。

export type SettingsResourceKey =
  | "model-connections"
  | "services-directory"
  | `service:${string}`
  | "skills"
  | "profile"
  | "storage"
  | "team-accounts"
  | "team-budgets"
  | `budget:${string}`
  | "library-first";

export interface SettingsReadScope {
  sessionKey: string | null;
  permissionKey: string | null;
}

export interface CoalescedReadOptions {
  /** 显式重试/刷新/冲突重读：强制开启新代次，绝不复用旧在途或预取交接值。 */
  force?: boolean;
  /** 仅用于确认导航后的模块并行预读：若早于面板挂载返回，允许保留一次短窗交接值。 */
  handoff?: boolean;
  /** 若响应携带任何凭据明文，拒绝进入交接槽，仅复用当前在途 Promise。 */
  containsSecret?: (value: unknown) => boolean;
}

interface InFlightEntry {
  token: string;
  fetchRef: typeof globalThis.fetch;
  handoffRequested: boolean;
  consumerJoined: boolean;
  promise: Promise<unknown>;
}

interface HandoffEntry {
  token: string;
  fetchRef: typeof globalThis.fetch;
  value: unknown;
  expiresAt: number;
}

const HANDOFF_TTL_MS = 15_000;

let epoch = 0;
let currentSessionKey: string | null = null;
let currentPermissionKey: string | null = null;
let activeReadOptions: CoalescedReadOptions | undefined;

const prefixGenerations = new Map<string, number>();
const resourceGenerations = new Map<string, number>();
const inFlight = new Map<string, InFlightEntry>();
const handoffs = new Map<string, HandoffEntry>();

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function prefixOf(resource: string): string | null {
  const index = resource.indexOf(":");
  return index > 0 ? resource.slice(0, index + 1) : null;
}

function bumpResourceGeneration(resource: string): void {
  resourceGenerations.set(resource, (resourceGenerations.get(resource) ?? 0) + 1);
  inFlight.delete(resource);
  handoffs.delete(resource);
}

/** 当前资源读取代次令牌：消费者在响应返回后比对，防止过期响应覆盖新值。 */
export function getSettingsResourceGeneration(resource: SettingsResourceKey): string {
  const prefix = prefixOf(resource);
  const prefixGen = prefix ? (prefixGenerations.get(prefix) ?? 0) : 0;
  return `${epoch}|${currentSessionKey ?? "_"}|${currentPermissionKey ?? "_"}|${prefixGen}|${resourceGenerations.get(resource) ?? 0}`;
}

export function isSettingsReadTokenCurrent(resource: SettingsResourceKey, token: string): boolean {
  return getSettingsResourceGeneration(resource) === token;
}

/** 同步当前已确认的登录会话与权限角色；会话或权限变更（含 null → 已确认角色）立即作废旧在途与交接值。 */
export function syncSettingsReadScope(next: SettingsReadScope): void {
  const scopeChanged = next.sessionKey !== currentSessionKey || next.permissionKey !== currentPermissionKey;
  if (scopeChanged) {
    if (currentSessionKey !== null || currentPermissionKey !== null || inFlight.size > 0 || handoffs.size > 0) {
      epoch += 1;
    }
    inFlight.clear();
    handoffs.clear();
    prefixGenerations.clear();
    resourceGenerations.clear();
  }
  currentSessionKey = next.sessionKey;
  currentPermissionKey = next.permissionKey;
}

/** 登出、401 鉴权失效或工作台卸载时清空全部内存读取状态与代次。 */
export function invalidateAllSettingsReads(): void {
  epoch += 1;
  currentSessionKey = null;
  currentPermissionKey = null;
  inFlight.clear();
  handoffs.clear();
  prefixGenerations.clear();
  resourceGenerations.clear();
}

/** 写操作（保存/删除）或显式重试时使指定资源失效，阻止旧在途请求复用或回写。 */
export function invalidateSettingsResources(...resources: SettingsResourceKey[]): void {
  for (const resource of resources) bumpResourceGeneration(resource);
}

export function invalidateSettingsPrefix(prefix: "service:" | "budget:"): void {
  prefixGenerations.set(prefix, (prefixGenerations.get(prefix) ?? 0) + 1);
  for (const key of [...inFlight.keys()]) if (key.startsWith(prefix)) inFlight.delete(key);
  for (const key of [...handoffs.keys()]) if (key.startsWith(prefix)) handoffs.delete(key);
}

/** 在同步调用栈内为紧随其后的 settings GET 附加读取选项（force / handoff）。 */
export function withSettingsReadOptions<T>(options: CoalescedReadOptions, fn: () => T): T {
  const previous = activeReadOptions;
  activeReadOptions = options;
  try {
    return fn();
  } finally {
    activeReadOptions = previous;
  }
}

/** 发起带代次令牌追踪的设置读取；force=true 时先作废旧代次，避免二次作废错位。 */
export function startTrackedSettingsRead<T>(
  resource: SettingsResourceKey,
  readFn: () => Promise<T>,
  options?: { force?: boolean },
): { token: string; promise: Promise<T> } {
  if (options?.force) invalidateSettingsResources(resource);
  const token = getSettingsResourceGeneration(resource);
  const promise = readFn();
  return { token, promise };
}

export function hasProviderConnectionSecret(value: unknown): boolean {
  if (!value || typeof value !== "object" || !("connections" in value)) return false;
  const connections = (value as { connections?: unknown }).connections;
  if (!Array.isArray(connections)) return false;
  return connections.some(item =>
    Boolean(item && typeof item === "object" && typeof (item as { apiKey?: unknown }).apiKey === "string" && ((item as { apiKey: string }).apiKey.length > 0)),
  );
}

export function hasFreeServiceSecret(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if ("apiKey" in value && typeof (value as { apiKey?: unknown }).apiKey === "string" && (value as { apiKey: string }).apiKey.length > 0) {
    return true;
  }
  if ("services" in value && Array.isArray((value as { services?: unknown }).services)) {
    return (value as { services: unknown[] }).services.some(item => hasFreeServiceSecret(item));
  }
  return false;
}

export function coalesceSettingsRead<T>(
  resource: SettingsResourceKey,
  loader: () => Promise<T>,
  explicitOptions?: CoalescedReadOptions,
): Promise<T> {
  const options = activeReadOptions
    ? { ...explicitOptions, ...activeReadOptions }
    : explicitOptions;
  const force = Boolean(options?.force);
  const handoff = Boolean(options?.handoff);
  if (force) invalidateSettingsResources(resource);

  const token = getSettingsResourceGeneration(resource);
  const fetchRef = globalThis.fetch;

  const existingHandoff = handoffs.get(resource);
  if (existingHandoff) {
    const valid = !force
      && existingHandoff.token === token
      && existingHandoff.fetchRef === fetchRef
      && nowMs() <= existingHandoff.expiresAt;
    if (valid) {
      // 真实组件挂载消费后即清槽；重复确认导航预读保留该一次性槽位给即将挂载的面板。
      if (!handoff) handoffs.delete(resource);
      return Promise.resolve(existingHandoff.value as T);
    }
    handoffs.delete(resource);
  }

  const existingInFlight = inFlight.get(resource);
  if (existingInFlight) {
    if (!force && existingInFlight.token === token && existingInFlight.fetchRef === fetchRef) {
      if (handoff) existingInFlight.handoffRequested = true;
      else existingInFlight.consumerJoined = true;
      return existingInFlight.promise as Promise<T>;
    }
    inFlight.delete(resource);
  }

  const entry: InFlightEntry = {
    token,
    fetchRef,
    handoffRequested: handoff,
    consumerJoined: !handoff,
    promise: Promise.resolve(),
  };

  const promise = loader().then(
    value => {
      if (inFlight.get(resource) === entry) inFlight.delete(resource);
      if (
        entry.handoffRequested
        && !entry.consumerJoined
        && isSettingsReadTokenCurrent(resource, token)
        && globalThis.fetch === fetchRef
        && !options?.containsSecret?.(value)
      ) {
        handoffs.set(resource, {
          token,
          fetchRef,
          value,
          expiresAt: nowMs() + HANDOFF_TTL_MS,
        });
      }
      return value;
    },
    error => {
      if (inFlight.get(resource) === entry) inFlight.delete(resource);
      throw error;
    },
  );

  entry.promise = promise;
  inFlight.set(resource, entry);
  return promise;
}

export interface SettingsPrefetchApi {
  readProviderConnections: () => Promise<unknown>;
  readFreeServiceSettingsDirectory: () => Promise<unknown>;
  readSkillPackages: () => Promise<unknown>;
  readUserProfile: () => Promise<unknown>;
  storageUsage: () => Promise<unknown>;
  studioAccounts: () => Promise<unknown>;
  budgetPolicies: () => Promise<unknown>;
  listLibraryVideos: () => Promise<unknown>;
}

/** 仅在确认导航且权限已核实后并行发起对应页面的设置 GET，避免无权限预取与自动试连。 */
export function prefetchSettingsForPage(
  page: FramePage,
  permission: { canManage: boolean; authenticated: boolean },
  api: SettingsPrefetchApi,
): void {
  if (page === "chat") return;
  const trigger = (fn: () => Promise<unknown>) => {
    void withSettingsReadOptions({ handoff: true }, fn).catch(() => undefined);
  };
  if (page === "models") {
    if (permission.authenticated && permission.canManage) trigger(() => api.readProviderConnections());
    return;
  }
  if (page === "services") {
    if (permission.authenticated && permission.canManage) trigger(() => api.readFreeServiceSettingsDirectory());
    return;
  }
  if (page === "skills") {
    if (permission.authenticated && permission.canManage) trigger(() => api.readSkillPackages());
    return;
  }
  if (page === "team") {
    if (permission.authenticated && permission.canManage) {
      trigger(() => api.studioAccounts());
      trigger(() => api.budgetPolicies());
    }
    return;
  }
  if (page === "profile") {
    if (permission.authenticated) {
      trigger(() => api.readUserProfile());
      trigger(() => api.storageUsage());
    }
    return;
  }
  if (page === "library") {
    if (permission.authenticated) trigger(() => api.listLibraryVideos());
  }
}

// 401 鉴权失效自动作废全部内存读取与交接值，避免重新登录或切账号复用旧数据。
subscribeToAuthenticationLoss(() => {
  invalidateAllSettingsReads();
});
