import "./frame-settings-shell.css";
import "./frame-settings-modals.css";
import "./frame-settings.css";
import { formatBytes } from "./format-bytes.js";
import { MUSIC_CHART_URLS } from "../../shared/agent/music-charts.js";
import { VIDEO_TOPIC_CHARTS, TIKTOK_CREATIVE_CENTER, GOOGLE_TRENDS } from "../../shared/agent/video-topics.js";
import { ModelConnectionsPanel } from "./ModelConnectionsPanel.js";
import { SkillPackagesPanel } from "./SkillPackagesPanel.js";
import { framePageTitle, type FramePage } from "./frame-pages.js";
import type { SkillPackageMutation, CleanupStorage, StorageUsage, BudgetSummary } from "../../shared/agent/generated/contracts.js";
import type { LibraryPick } from "./workspace-state.js";
import { SavedConfigurationDetails } from "./SavedConfigurationDetails.js";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { motion } from "motion/react";
import { ArrowLeft, Check, ChevronRight, Cpu, Film, LoaderCircle, PlugZap, Image, Mic, Music2, Search, Sparkles, TrendingUp, Users, X } from "lucide-react";
import { agentApi, AgentApiError, type UserProfile, type PexelsSettings, type NewsNowSettings, type KeyedMaterialSettings, type EdgeTtsSettings, type SavePexelsSettings, type SaveNewsNowSettings, type SaveEdgeTtsSettings, type FreeServiceSettings, type SaveFreeServiceSettingsInput } from "./api.js";
import type { Bootstrap, Conversation, SaveUserProfile } from "./api.js";
import {
  getLoadedTeamSettings,
  getLoadedWorkLibrary,
  loadTeamSettings,
  loadWorkLibrary,
  preloadTeamSettings,
  type TeamSettingsComponent,
  type WorkLibraryModule,
} from "./settings-loader.js";
import {
  getSettingsResourceGeneration,
  invalidateSettingsResources,
  isSettingsReadTokenCurrent,
  startTrackedSettingsRead,
  syncSettingsReadScope,
} from "./settings-reads.js";

export type { FramePage } from "./frame-pages.js";
export { framePageTitle } from "./frame-pages.js";

function LazyTeamSettings({ onBack }: { onBack: () => void }) {
  const [Component, setComponent] = useState<TeamSettingsComponent | null>(() => getLoadedTeamSettings());
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Component || loadError) return;
    let active = true;
    loadTeamSettings().then(
      resolved => { if (active) setComponent(() => resolved); },
      error => { if (active) setLoadError(error instanceof Error ? error : new Error("无法加载成员与预算页面。")); },
    );
    return () => { active = false; };
  }, [Component, loadError, attempt]);

  if (loadError) {
    return (
      <div className="agent-settings-shell-error" role="alert">
        <p>暂时无法加载成员与预算：{loadError.message || "请检查网络连接后重试。"}</p>
        <div className="agent-settings-shell-actions">
          <button type="button" className="agent-primary-button" onClick={() => { setLoadError(null); setAttempt(count => count + 1); }}>重试加载</button>
          <button type="button" className="agent-secondary-button" onClick={onBack}>回到原对话</button>
        </div>
      </div>
    );
  }
  if (!Component) {
    return (
      <div className="agent-settings-shell-state" role="status" aria-live="polite">
        <LoaderCircle className="agent-settings-spinner" aria-hidden="true" />
        <span>正在加载成员与预算…</span>
      </div>
    );
  }
  return <Component />;
}

function LazyWorkLibrary({ onBringIn, bringTarget, onBack }: {
  onBringIn: (picks: LibraryPick[]) => void; bringTarget: "current" | "new"; onBack: () => void;
}) {
  const [module, setModule] = useState<WorkLibraryModule | null>(() => getLoadedWorkLibrary());
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (module || loadError) return;
    let active = true;
    loadWorkLibrary().then(
      resolved => { if (active) setModule(resolved); },
      error => { if (active) setLoadError(error instanceof Error ? error : new Error("无法加载作品库页面。")); },
    );
    return () => { active = false; };
  }, [module, loadError, attempt]);

  if (loadError) {
    return (
      <div className="agent-settings-shell-error" role="alert">
        <p>暂时无法加载作品库：{loadError.message || "请检查网络连接后重试。"}</p>
        <div className="agent-settings-shell-actions">
          <button type="button" className="agent-primary-button" onClick={() => { setLoadError(null); setAttempt(count => count + 1); }}>重试加载</button>
          <button type="button" className="agent-secondary-button" onClick={onBack}>回到原对话</button>
        </div>
      </div>
    );
  }
  if (!module) {
    return (
      <div className="agent-settings-shell-state" role="status" aria-live="polite">
        <LoaderCircle className="agent-settings-spinner" aria-hidden="true" />
        <span>正在加载作品库…</span>
      </div>
    );
  }
  const LoadedLibrary = module.WorkLibrary;
  return <LoadedLibrary onBringIn={onBringIn} bringTarget={bringTarget} />;
}

export function FrameSettings({ page, bootstrap, conversations, onConversation, onPage, onLogout, onCatalogRefresh, onSkillMutationChange, onLibraryBringIn, libraryBringTarget, onStorageCleaned, budget = null, budgetIssue = "", onBudgetRetry, embedded = false, canManage: canManageProp }: {
  page: FramePage; bootstrap: Bootstrap | null; conversations: Conversation[];
  onConversation: (id: string) => void; onPage: (page: FramePage) => void; onLogout?: (() => Promise<void>) | undefined;
  onCatalogRefresh: () => Promise<void>; onSkillMutationChange?: ((mutation: SkillPackageMutation | null) => void) | undefined;
  onStorageCleaned?: (() => void) | undefined;
  budget?: BudgetSummary | null; budgetIssue?: string; onBudgetRetry?: (() => void) | undefined;
  /** §11.7 来源9：库详情“带入对话”回调——有目标会话并入该会话草稿，无则并入新对话草稿；不猜最近会话。 */
  onLibraryBringIn?: ((picks: LibraryPick[]) => void) | undefined; libraryBringTarget?: "current" | "new" | undefined;
  /** 由 FrameSettingsHost 承载持久页头时为 true，避免重复 section/header 或打断焦点。 */
  embedded?: boolean | undefined;
  /** 覆盖默认管理权限判定（工作台内要求 bootstrap 确认且非 creator；独立单测缺省沿用 bootstrap?.accountRole !== "creator"）。 */
  canManage?: boolean | undefined;
}) {
  const canManage = canManageProp ?? (bootstrap !== null ? bootstrap.accountRole !== "creator" : !embedded);
  // 工作空间管理入口严格默认拒绝：bootstrap 未就绪或为 creator 时绝不暴露。
  const canManageWorkspace = bootstrap !== null && canManage;
  const nextOwnerId = bootstrap?.ownerId ?? null;
  const nextPermissionKey = bootstrap === null ? null : (bootstrap.accountRole ?? "admin");
  if (!embedded) {
    syncSettingsReadScope({
      sessionKey: nextOwnerId,
      permissionKey: nextPermissionKey,
    });
  }
  // 切换账号、bootstrap 权限从 pending 落定或角色变更时重置各子面板实例，防止跨用户/过期响应卡死或降权残留。
  const scopeIdentityRef = useRef<{ ownerId: string | null; permissionKey: string | null; canManage: boolean; generation: number }>({
    ownerId: nextOwnerId,
    permissionKey: nextPermissionKey,
    canManage,
    generation: 0,
  });
  if (
    scopeIdentityRef.current.ownerId !== nextOwnerId
    || scopeIdentityRef.current.permissionKey !== nextPermissionKey
    || scopeIdentityRef.current.canManage !== canManage
  ) {
    scopeIdentityRef.current = {
      ownerId: nextOwnerId,
      permissionKey: nextPermissionKey,
      canManage,
      generation: scopeIdentityRef.current.generation + 1,
    };
  }
  const scopeGeneration = scopeIdentityRef.current.generation;

  const [modelsVisited, setModelsVisited] = useState(page === "models");
  const [skillsVisited, setSkillsVisited] = useState(page === "skills");
  const [servicesVisited, setServicesVisited] = useState(page === "services");
  const [profileVisited, setProfileVisited] = useState(page === "profile");
  useEffect(() => {
    setModelsVisited(page === "models");
    setSkillsVisited(page === "skills");
    setServicesVisited(page === "services");
    setProfileVisited(page === "profile");
  }, [scopeGeneration]);
  useEffect(() => { if (page === "models") setModelsVisited(true); }, [page]);
  useEffect(() => { if (page === "skills") setSkillsVisited(true); }, [page]);
  useEffect(() => { if (page === "services") setServicesVisited(true); }, [page]);
  useEffect(() => { if (page === "profile") setProfileVisited(true); }, [page]);

  const panels = <>
    {canManage && page === "team" ? <LazyTeamSettings key={`team:${scopeGeneration}`} onBack={() => onPage("chat")} />
      : page === "library" && onLibraryBringIn ? <LazyWorkLibrary key={`library:${scopeGeneration}`} onBringIn={onLibraryBringIn} bringTarget={libraryBringTarget ?? "new"} onBack={() => onPage("chat")} /> : null}
    {canManage && (modelsVisited || page === "models") ? <div hidden={page !== "models"}><ModelConnectionsPanel key={`models:${scopeGeneration}`} visible={page === "models"} bootstrap={bootstrap} onPage={onPage} onCatalogRefresh={onCatalogRefresh} /></div> : null}
    {profileVisited || page === "profile" ? <div hidden={page !== "profile"}><ProfileEditor key={`profile:${scopeGeneration}`} visible={page === "profile"} canManage={canManageWorkspace} onStorageCleaned={onStorageCleaned} bootstrap={bootstrap} conversations={conversations} onConversation={onConversation} onPage={onPage} onLogout={onLogout} onCatalogRefresh={onCatalogRefresh} budgetPanel={onBudgetRetry ? <ProfileBudget value={budget} issue={budgetIssue} onRetry={onBudgetRetry} /> : null} /></div> : null}
    {canManage && (servicesVisited || page === "services") ? <div hidden={page !== "services"}><ServicesDirectory key={`services:${scopeGeneration}`} visible={page === "services"} onCatalogRefresh={onCatalogRefresh} /></div> : null}
    {canManage && (skillsVisited || page === "skills") ? <div hidden={page !== "skills"}><SkillPackagesPanel key={`skills:${scopeGeneration}`} visible={page === "skills"} onCatalogRefresh={onCatalogRefresh} onMutationChange={onSkillMutationChange} /></div> : null}
  </>;

  if (embedded) return panels;
  return <section className="agent-settings-page" aria-label={framePageTitle[page]} hidden={page === "chat"} data-page={page}><div className="agent-settings-content">
    <header className="agent-settings-heading"><h1>{framePageTitle[page]}</h1><button type="button" className="agent-settings-back" onClick={() => onPage("chat")}><ArrowLeft aria-hidden="true" />返回对话</button></header>
    {panels}
  </div></section>;
}

const SERVICE_CATALOG = [
  { id: "douyin-music", kind: "keyless", name: "抖音热歌榜", description: "看 DataXAPI 热歌排名，按曲名去抖音找同款", kinds: ["audio"], access: "无需密钥", chart: MUSIC_CHART_URLS["douyin-music"] },
  { id: "tiktok-sounds", kind: "keyless", name: "TikTok 热门原声", description: "看 Kabo 公开榜前五首，打开对应的 TikTok 原声", kinds: ["audio"], access: "无需密钥", chart: MUSIC_CHART_URLS["tiktok-sounds"] },
  { id: "pexels", kind: "keyed", name: "Pexels", description: "人物、生活、城市与自然实拍", kinds: ["image", "video"], access: "API Key" },
  { id: "pixabay", kind: "keyed", name: "Pixabay", description: "补充图库画面与创意素材", kinds: ["image", "video"], access: "API Key" },
  { id: "unsplash", kind: "keyed", name: "Unsplash", description: "摄影图片、氛围参考与封面", kinds: ["image"], access: "Access Key" },
  { id: "coverr", kind: "keyed", name: "Coverr", description: "实拍镜头与环境补画面", kinds: ["video"], access: "API Key" },
  { id: "incompetech", kind: "keyless", name: "Incompetech", description: "按曲名、乐器或氛围找配乐，使用时署名 Kevin MacLeod", kinds: ["audio"], access: "无需密钥" },
  { id: "wikimedia", kind: "keyless", name: "Wikimedia Commons", description: "开放影像、乐曲与演唱录音", kinds: ["image", "video", "audio"], access: "无需密钥" },
  { id: "nasa", kind: "keyless", name: "NASA", description: "航天、科学与地球观测", kinds: ["image", "video"], access: "无需密钥" },
  { id: "met", kind: "keyless", name: "The Met", description: "绘画、器物与开放馆藏", kinds: ["image"], access: "无需密钥" },
  { id: "cleveland", kind: "keyless", name: "Cleveland", description: "克里夫兰艺术博物馆 CC0 馆藏", kinds: ["image"], access: "无需密钥" },
  { id: "archive", kind: "keyless", name: "Internet Archive", description: "公有领域与开放许可的历史影像", kinds: ["video"], access: "无需密钥" },
  { id: "freetouse", kind: "keyless", name: "FreeToUse", description: "个人社交平台自制视频的音乐与歌曲，采用前需确认用途并署名", kinds: ["audio"], access: "无需密钥" },
  { id: "newsnow", kind: "newsnow", name: "国内平台榜单", description: "通过 NewsNow 按需查抖音、快手和 B 站，也可自选来源", kinds: ["trend"], access: "实例地址" },
  { id: "edge-tts", kind: "edgetts", name: "Edge 免费配音", description: "把文字合成为免费配音音频，带词级时间边界", kinds: ["dub"], access: "无需密钥" },
] as const;
const SERVICE_GROUPS = [
  { id: "trend", label: "视频选题", icon: TrendingUp, purpose: "找选题时看平台榜单；核实背景时再联网搜索。", footnote: "" },
  { id: "image", label: "图片素材", icon: Image, purpose: "查找已有图片，补充画面与创作参考。", footnote: "免费来源也有许可和调用限制，采用素材时保留作者与来源；同一来源在各页签共用一份配置。" },
  { id: "video", label: "视频素材", icon: Film, purpose: "查找已有视频，补充镜头与参考。", footnote: "免费来源也有许可和调用限制，采用素材时保留作者与来源；同一来源在各页签共用一份配置。" },
  { id: "audio", label: "音乐素材", icon: Music2, purpose: "查平台热歌，或找有许可、可混入视频的配乐。", footnote: "热歌榜仅提供平台链接。采用曲库音乐时，会保留曲目、作者与许可。" },
  { id: "dub", label: "配音", icon: Mic, purpose: "把文字合成为免费配音，不占用付费配音型号。", footnote: "第三方维护的免费客户端，没有官方 SLA；调用失败会返回真实原因，不会自动改用付费配音。运行依赖由管理员在配置中管理。" },
] as const;
type ServiceGroup = (typeof SERVICE_GROUPS)[number]["id"];
const SERVICE_KIND_LABELS: Record<ServiceGroup, string> = { trend: "热点", image: "图片", video: "视频", audio: "音乐", dub: "配音" };
type ServiceRow = (typeof SERVICE_CATALOG)[number];
type ServiceId = ServiceRow["id"];
type KeyedRow = Extract<ServiceRow, { kind: "keyed" }>;
// Keyed 来源的读写形状：Pexels 与三个新增图库共用 Key + 启停结构，endpoint 只有 Pexels 有。
type KeyedServiceSettings = PexelsSettings | KeyedMaterialSettings;

interface ServiceLoad { phase: "loading" | "ready" | "loadFailed"; settings: FreeServiceSettings | null }

function ServicesDirectory({ visible, onCatalogRefresh }: { visible: boolean; onCatalogRefresh: () => Promise<void> }) {
  const [group, setGroup] = useState<ServiceGroup>("image");
  const [query, setQuery] = useState("");
  const [loads, setLoads] = useState<Partial<Record<ServiceId, ServiceLoad>>>({});
  const [directoryError, setDirectoryError] = useState("");
  const [configTarget, setConfigTarget] = useState<ServiceRow | null>(null);
  const [notice, setNotice] = useState("");
  const configTrigger = useRef<HTMLButtonElement | null>(null);
  const mounted = useRef(true);
  const directoryReadVersion = useRef(0);
  const loadedDirectoryToken = useRef<string | null>(null);
  const serviceReadVersions = useRef<Partial<Record<ServiceId, number>>>({});
  const configTargetRef = useRef(configTarget);
  configTargetRef.current = configTarget;
  const [toggleSaving, setToggleSaving] = useState(false);
  const [togglePending, setTogglePending] = useState<{ row: ServiceRow; body: SaveFreeServiceSettingsInput } | null>(null);
  useEffect(() => { if (!visible) setConfigTarget(null); }, [visible]);

  const loadService = useCallback(async (id: ServiceId, force = false): Promise<boolean> => {
    const version = (serviceReadVersions.current[id] ?? 0) + 1;
    serviceReadVersions.current[id] = version;
    const resource = `service:${id}` as const;
    const { token, promise } = startTrackedSettingsRead(resource, () => agentApi.readFreeServiceSettings(id), { force });
    setLoads(prev => ({ ...prev, [id]: { phase: "loading", settings: null } }));
    try {
      const settings = await promise;
      if (!mounted.current || serviceReadVersions.current[id] !== version || !isSettingsReadTokenCurrent(resource, token)) return false;
      setLoads(prev => ({ ...prev, [id]: { phase: "ready", settings } }));
      return true;
    } catch {
      if (!mounted.current || serviceReadVersions.current[id] !== version || !isSettingsReadTokenCurrent(resource, token)) return false;
      setLoads(prev => ({ ...prev, [id]: { phase: "loadFailed", settings: null } }));
      return false;
    }
  }, []);
  // 挂载只发一次目录快照请求：15 项服务一条响应，替代逐服务 GET；响应缺项即整体视为失败，不逐项兜底。
  // 失败原因原样上报到顶部横幅，可整目录重试，不静默吞错。
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const loadDirectory = useCallback(async (force = false) => {
    const version = ++directoryReadVersion.current;
    const { token, promise } = startTrackedSettingsRead("services-directory", () => agentApi.readFreeServiceSettingsDirectory(), { force });
    setDirectoryError("");
    const freshLoads = (phase: ServiceLoad["phase"]): Partial<Record<ServiceId, ServiceLoad>> => {
      const fresh: Partial<Record<ServiceId, ServiceLoad>> = {};
      for (const row of SERVICE_CATALOG) fresh[row.id] = { phase, settings: null };
      return fresh;
    };
    setLoads(freshLoads("loading"));
    try {
      const directory = await promise;
      const byId = new Map(directory.services.map(settings => [settings.serviceId as ServiceId, settings]));
      for (const row of SERVICE_CATALOG) {
        if (!byId.has(row.id)) throw new Error(`目录快照缺少 ${row.id}`);
      }
      if (!mounted.current || version !== directoryReadVersion.current || !isSettingsReadTokenCurrent("services-directory", token)) return;
      loadedDirectoryToken.current = token;
      setLoads(Object.fromEntries(SERVICE_CATALOG.map(row => [row.id, { phase: "ready", settings: byId.get(row.id)! } satisfies ServiceLoad])));
    } catch (error) {
      if (!mounted.current || version !== directoryReadVersion.current || !isSettingsReadTokenCurrent("services-directory", token)) return;
      setDirectoryError(error instanceof Error && error.message ? error.message : "目录读取失败");
      setLoads(freshLoads("loadFailed"));
    }
  }, []);
  useEffect(() => { void loadDirectory(); }, [loadDirectory]);
  useEffect(() => {
    if (!visible || configTargetRef.current) return;
    if (loadedDirectoryToken.current !== null && loadedDirectoryToken.current !== getSettingsResourceGeneration("services-directory")) {
      void loadDirectory();
    }
  }, [visible, loadDirectory]);

  const loadOf = (id: ServiceId): ServiceLoad => loads[id] ?? { phase: "loading", settings: null };

  const statusOf = (row: ServiceRow): string => {
    const load = loadOf(row.id);
    if (load.phase === "loadFailed") return "读取失败";
    if (load.phase === "loading") return "读取中…";
    return load.settings!.enabled ? "已选用 · 未验证" : load.settings!.revision > 0 ? "已停用" : row.kind === "keyless" ? "未选用" : "未配置";
  };

  // 行开关与配置表单共用既有命令语义：结果未知时保留原体，明确冲突才重读。
  const toggle = async (row: ServiceRow, retry: typeof togglePending = null) => {
    if (toggleSaving) return;
    let request = retry;
    if (!request) {
      const current = loadOf(row.id).settings;
      if (!current) return;
      const enabled = !current.enabled;
      if ("credentialConfigured" in current) {
        if (!current.enabled && !current.credentialConfigured) { setNotice(`首次启用 ${row.name} 需要先在配置里填写 ${row.access}。`); return; }
        request = { row, body: { commandId: agentApi.newCommandId(), expectedRevision: current.revision, enabled, apiKey: null } };
      } else if (current.serviceId === "newsnow") {
        if (!current.enabled && (!current.endpoint || current.sourceIds.length === 0)) { setNotice("启用 NewsNow 需要先在配置里填写实例地址和来源。"); return; }
        request = { row, body: { commandId: agentApi.newCommandId(), expectedRevision: current.revision, enabled, endpoint: current.endpoint, sourceIds: current.sourceIds, topics: current.topics } };
      } else if (current.serviceId === "edge-tts") {
        // 解释器命令由服务端环境变量解析；开关只需回写当前语音选择。
        request = { row, body: { commandId: agentApi.newCommandId(), expectedRevision: current.revision, enabled, voice: current.voice } };
      } else {
        request = { row, body: { commandId: agentApi.newCommandId(), expectedRevision: current.revision, enabled } };
      }
    }
    setToggleSaving(true);
    directoryReadVersion.current += 1;
    serviceReadVersions.current[request.row.id] = (serviceReadVersions.current[request.row.id] ?? 0) + 1;
    invalidateSettingsResources("services-directory", `service:${request.row.id}`, ...(request.row.id === "edge-tts" ? ["model-connections" as const] : []));
    try {
      const receipt = await agentApi.saveFreeServiceSettings(request.row.id, request.body);
      if (!mounted.current) return;
      loadedDirectoryToken.current = getSettingsResourceGeneration("services-directory");
      setLoads(prev => ({ ...prev, [request.row.id]: { phase: "ready", settings: receipt.settings } }));
      setTogglePending(null); setNotice("");
      if (request.row.id === "edge-tts") {
        try { await onCatalogRefresh(); } catch { if (mounted.current) setNotice("配置已保存，但工作台目录刷新失败，请刷新页面。"); }
      }
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof AgentApiError) {
        setTogglePending(null);
        if (error.payload.code === "STALE_REVISION") {
          const loaded = await loadService(row.id, true);
          if (!mounted.current) return;
          setNotice(loaded ? "设置已被其他页面修改，已重新读取最新状态；请再次操作。" : "设置已被其他页面修改，最新状态读取失败，请重试读取。");
        } else setNotice(error.payload.message);
      } else {
        setTogglePending(request);
        setNotice("保存结果未知，请重试同一命令或读取当前状态。");
      }
    } finally { if (mounted.current) setToggleSaving(false); }
  };

  const openConfig = (row: ServiceRow, trigger: HTMLButtonElement) => {
    configTrigger.current = trigger;
    setNotice("");
    setConfigTarget(row);
  };
  const closeConfig = () => {
    setConfigTarget(null);
    configTrigger.current?.focus();
  };

  const inGroup = (row: ServiceRow) => row.kinds.some(kind => kind === group);
  const rows = SERVICE_CATALOG.filter(row => inGroup(row)
    && `${row.name} ${row.description} ${row.kinds.map(kind => SERVICE_KIND_LABELS[kind]).join(" ")}`.toLowerCase().includes(query.trim().toLowerCase()));
  const enabledCount = SERVICE_CATALOG.filter(row => inGroup(row) && loadOf(row.id).settings?.enabled).length;
  const catalog = SERVICE_GROUPS.find(item => item.id === group)!;

  // A06：方向键/Home/End 在页签间移动并即时聚焦（roving tabindex——只有选中页签停靠 Tab 键）。
  const tabRefs = useRef<Partial<Record<ServiceGroup, HTMLButtonElement | null>>>({});
  const switchGroup = (next: ServiceGroup) => { setGroup(next); setQuery(""); tabRefs.current[next]?.focus(); };
  const onTabsKeyDown = (event: ReactKeyboardEvent) => {
    const index = SERVICE_GROUPS.findIndex(item => item.id === group);
    const move = (delta: number) => { event.preventDefault(); switchGroup(SERVICE_GROUPS[(index + delta + SERVICE_GROUPS.length) % SERVICE_GROUPS.length]!.id); };
    if (event.key === "ArrowRight") move(1);
    else if (event.key === "ArrowLeft") move(-1);
    else if (event.key === "Home") { event.preventDefault(); switchGroup(SERVICE_GROUPS[0]!.id); }
    else if (event.key === "End") { event.preventDefault(); switchGroup(SERVICE_GROUPS[SERVICE_GROUPS.length - 1]!.id); }
  };

  const savedDetails = (row: ServiceRow) => {
    const settings = loadOf(row.id).settings;
    if (!settings) return null;
    // 未保存过凭据的行不渲染"已保存配置"卡片：空卡片会伪装成已配置状态。
    if (settings.serviceId === "pexels") return settings.credentialConfigured ? <SavedConfigurationDetails name={row.name} endpoint={settings.endpoint} credentialConfigured={settings.credentialConfigured} /> : null;
    if (settings.serviceId === "newsnow") return settings.endpoint ? <SavedConfigurationDetails name={row.name} endpoint={settings.endpoint} /> : null;
    if (settings.serviceId === "edge-tts") return <dl className="agent-saved-configuration"><dt>语音</dt><dd>{settings.voice}</dd></dl>;
    if ("credentialConfigured" in settings) return settings.credentialConfigured ? <SavedConfigurationDetails name={row.name} credentialConfigured={settings.credentialConfigured} /> : null;
    return null;
  };

  return <>
    {directoryError ? <div className="agent-settings-directory-error" role="alert">
      <span>服务目录读取失败：{directoryError}</span>
      <button type="button" onClick={() => void loadDirectory(true)}>重试读取目录</button>
    </div> : null}
    <div className="agent-settings-toolbar agent-services-toolbar">
      <div className="agent-settings-tabs" role="tablist" aria-label="服务类型" onKeyDown={onTabsKeyDown}>{SERVICE_GROUPS.map(item => <button type="button" role="tab" aria-selected={group === item.id} key={item.id} id={`service-tab-${item.id}`} aria-controls="service-panel" tabIndex={group === item.id ? 0 : -1} ref={element => { tabRefs.current[item.id] = element; }} onClick={() => { setGroup(item.id); setQuery(""); }}>{group === item.id ? <motion.span layoutId="service-group-tab-pill" className="agent-settings-tab-pill" transition={{ type: "spring", stiffness: 520, damping: 38 }} aria-hidden="true" /> : null}<item.icon aria-hidden="true" />{item.label}</button>)}</div>
      <label className="agent-settings-search"><Search aria-hidden="true" /><input aria-label="搜索服务" placeholder="搜索名称或用途" value={query} onChange={event => setQuery(event.target.value)} /></label>
    </div>
    <div id="service-panel" role="tabpanel" aria-labelledby={`service-tab-${group}`}>
    <p className="agent-category-context">{catalog.purpose}<span>{enabledCount} 个来源已选用</span></p>
    {notice ? <p className="agent-field-error" role="alert">{notice}</p> : null}
    {togglePending ? <div className="agent-inline-actions"><button type="button" disabled={toggleSaving} onClick={() => void toggle(togglePending.row, togglePending)}>重试保存</button><button type="button" disabled={toggleSaving} onClick={async () => {
      const loaded = await loadService(togglePending.row.id, true);
      if (loaded) { setTogglePending(null); setNotice(""); }
    }}>读取当前状态</button></div> : null}
    <div className="agent-service-list">
      <div className="agent-service-heading" aria-hidden="true"><span>服务与用途</span><span>内容</span><span>接入方式</span><span>允许 Agent 使用</span><span></span></div>
      {rows.map(row => { const load = loadOf(row.id); return <article className="agent-service-row" key={row.id} data-service-id={row.id}>
        <div className="agent-service-identity"><catalog.icon aria-hidden="true" />
          <div><h3>{row.name}</h3><p>{row.description}</p></div></div>
        <div className="agent-service-types">{row.kinds.map(kind => <span key={kind}>{"chart" in row ? "热歌榜" : SERVICE_KIND_LABELS[kind]}</span>)}</div>
        <span className="agent-service-access">{row.access}</span>
        <div className="agent-service-toggle"><button type="button" role="switch" aria-checked={load.settings?.enabled ?? false} aria-label={`允许 Agent 使用 ${row.name}`} disabled={toggleSaving || Boolean(togglePending) || load.phase !== "ready"} onClick={() => void toggle(row)}><span></span></button></div>
        <div className="agent-service-actions">
          {row.kind !== "keyless" ? <button type="button" className="agent-model-config-button" aria-label={`配置 ${row.name}`} disabled={toggleSaving || Boolean(togglePending)} onClick={event => openConfig(row, event.currentTarget)}>配置<ChevronRight aria-hidden="true" /></button> : null}
          {"chart" in row ? <a className="agent-text-link" href={row.chart} target="_blank" rel="noreferrer" aria-label={`查看${row.name}`}>查看榜单 ↗</a> : null}
          <small>{statusOf(row)}</small>
          {load.phase === "loadFailed" ? <button type="button" className="agent-text-link" onClick={() => void loadService(row.id, true)}>重试读取</button> : null}
        </div>
        {savedDetails(row)}
      </article>; })}
    </div>
    {!rows.length ? <div className="agent-settings-empty"><Search aria-hidden="true" /><h3>没有匹配的服务</h3><button type="button" onClick={() => setQuery("")}>清除搜索</button></div> : null}
    <p className="agent-service-footnote">{group === "trend" ? <>海外选题参考：<a href={TIKTOK_CREATIVE_CENTER} target="_blank" rel="noreferrer">TikTok 热门标签与视频 ↗</a>{" · "}<a href={GOOGLE_TRENDS} target="_blank" rel="noreferrer">Google 地区搜索热度 ↗</a></> : catalog.footnote}</p>
    </div>
    {configTarget?.kind === "newsnow" ? <NewsNowConfigDialog onClose={closeConfig} onSaved={settings => {
      directoryReadVersion.current += 1;
      loadedDirectoryToken.current = getSettingsResourceGeneration("services-directory");
      setLoads(prev => ({ ...prev, newsnow: { phase: "ready", settings } }));
    }} /> : null}
    {configTarget?.kind === "edgetts" ? <EdgeTtsConfigDialog onClose={closeConfig} onSaved={settings => {
      directoryReadVersion.current += 1;
      loadedDirectoryToken.current = getSettingsResourceGeneration("services-directory");
      setLoads(prev => ({ ...prev, "edge-tts": { phase: "ready", settings } }));
      void onCatalogRefresh().catch(() => {
        if (mounted.current) setNotice("配置已保存，但工作台目录刷新失败，请刷新页面。");
      });
    }} /> : null}
    {configTarget?.kind === "keyed" ? <KeyedServiceConfigDialog row={configTarget} onClose={closeConfig} onSaved={saved => {
      directoryReadVersion.current += 1;
      loadedDirectoryToken.current = getSettingsResourceGeneration("services-directory");
      if (saved) setLoads(prev => ({ ...prev, [configTarget.id]: { phase: "ready", settings: saved } }));
      else void loadService(configTarget.id, true);
    }} /> : null}
  </>;
}

// Keyed 素材来源配置面板：只编辑启用与 Key；endpoint 仅 Pexels 且固定只读。读取失败不出表单；
// 冲突重读不覆盖输入；响应不明同命令重试；关闭清 Key。
function KeyedServiceConfigDialog({ row, onClose, onSaved }: { row: KeyedRow; onClose: () => void; onSaved: (settings?: KeyedServiceSettings) => void }) {
  const [phase, setPhase] = useState<"loading" | "loadFailed" | "editing">("loading");
  const [settings, setSettings] = useState<KeyedServiceSettings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [keyError, setKeyError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<SavePexelsSettings | null>(null);
  const [saving, setSaving] = useState(false);
  // A06/P3：有未保存编辑时关闭先确认，避免 Esc/点背景无声丢弃；saving/结果未知维持既有语义直接关闭。
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [conflictReadFailed, setConflictReadFailed] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const keyInput = useRef<HTMLInputElement>(null);

  const readVersion = useRef(0);
  const load = useCallback(async (force = false) => {
    const version = ++readVersion.current;
    const resource = `service:${row.id}` as const;
    const { token, promise } = startTrackedSettingsRead(resource, () => agentApi.readFreeServiceSettings(row.id) as Promise<KeyedServiceSettings>, { force });
    setPhase("loading"); setNotice(""); setPending(null);
    try {
      const value = await promise;
      if (!active.current || version !== readVersion.current || !isSettingsReadTokenCurrent(resource, token)) return;
      setSettings(value); setEnabled(value.enabled); setApiKey(""); setKeyError("");
      setPhase("editing");
    } catch { if (active.current && version === readVersion.current) setPhase("loadFailed"); }
  }, [row.id]);
  useEffect(() => { void load(); }, [load]);
  // 编辑表单挂载后聚焦首字段；microtask 会在 React 提交前执行而取不到 ref。
  useEffect(() => { if (phase === "editing") keyInput.current?.focus(); }, [phase]);

  const close = () => { active.current = false; setApiKey(""); setPending(null); onClose(); };
  // Key 只写不回显：输入框相对“空”的差异即视为有新 Key 待保存。
  const dirty = phase === "editing" && settings !== null && (enabled !== settings.enabled || apiKey !== "");
  const requestClose = () => {
    if (saving) return;
    if (!pending && dirty) { setConfirmDiscard(true); setNotice(""); return; }
    close();
  };
  const escapeRef = useRef<() => void>(() => {});
  escapeRef.current = () => {
    if (saving) return;
    if (confirmDiscard) setConfirmDiscard(false);
    else requestClose();
  };
  // 全局监听 Escape：避免焦点停在弹窗外或加载态时 Esc 失效。
  useEffect(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      escapeRef.current();
    };
    window.addEventListener("keydown", handleWindowKeyDown, true);
    return () => window.removeEventListener("keydown", handleWindowKeyDown, true);
  }, []);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); escapeRef.current(); return; }
    if (event.key !== "Tab") return;
    const focusables = dialog.current?.querySelectorAll<HTMLElement>('a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
    if (!focusables?.length) return;
    const first = focusables[0]!, last = focusables[focusables.length - 1]!;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first.focus(); }
  };

  const editKey = (value: string) => { setApiKey(value); setPending(null); setNotice(""); setKeyError(""); setConfirmDiscard(false); };
  const readConflict = async () => {
    setConflict(true);
    const version = ++readVersion.current;
    const resource = `service:${row.id}` as const;
    const { token, promise } = startTrackedSettingsRead(resource, () => agentApi.readFreeServiceSettings(row.id) as Promise<KeyedServiceSettings>, { force: true });
    try {
      const fresh = await promise;
      if (!active.current || version !== readVersion.current || !isSettingsReadTokenCurrent(resource, token)) return;
      setSettings(fresh); setConflictReadFailed(false);
      setNotice("设置已被其他页面修改；你的输入已保留，请对照当前配置后再次保存。");
    } catch { if (active.current && version === readVersion.current) { setConflictReadFailed(true); setNotice("设置已被其他页面修改，但最新状态读取失败。"); } }
  };

  const submit = async (retry: typeof pending) => {
    if (!settings || saving || conflictReadFailed) return;
    if (enabled && !settings.credentialConfigured && !apiKey.trim()) { setKeyError(`首次启用 ${row.name} 必须填写 ${row.access}。`); return; }
    const body = retry ?? { commandId: agentApi.newCommandId(), expectedRevision: settings.revision, enabled, apiKey: apiKey.trim() || null };
    setSaving(true);
    invalidateSettingsResources("services-directory", `service:${row.id}`);
    dialog.current?.focus();
    try {
      const receipt = await agentApi.saveFreeServiceSettings(row.id, body);
      if (!active.current) return;
      setPending(null); setApiKey("");
      onSaved(receipt.settings as KeyedServiceSettings);
      onClose();
    } catch (error) {
      if (!active.current) return;
      if (error instanceof AgentApiError) {
        setPending(null);
        if (error.payload.code === "STALE_REVISION") await readConflict();
        else setNotice(error.payload.message);
      } else {
        setPending(body);
        setNotice("保存结果未知，可重试同一命令；修改表单将生成新命令。");
      }
    } finally { setSaving(false); }
  };

  return <div className="agent-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) requestClose(); }}>
    <motion.div className="agent-modal agent-config-dialog" initial={{ scale: 0.975, y: 8 }} animate={{ scale: 1, y: 0 }} transition={{ type: "spring", stiffness: 520, damping: 38 }} role="dialog" aria-modal="true" aria-labelledby={`${row.id}-config-title`} tabIndex={-1} ref={dialog} onKeyDown={onKeyDown}>
      <header className="agent-modal-header">
        <div><h3 id={`${row.id}-config-title`}>配置 {row.name}</h3><p>Key 只写不回显，留空保持已保存的 Key · 保存不发起调用</p></div>
        <button type="button" className="agent-icon-button" aria-label="关闭配置" disabled={saving} onClick={requestClose}><X aria-hidden="true" /></button>
      </header>
      {phase === "loading" ? <p className="agent-config-note">正在读取配置…</p> : phase === "loadFailed" ? <div className="agent-config-note">
        <p>配置读取失败，无法编辑。</p><button type="button" onClick={() => void load(true)}>重试读取</button>
      </div> : <form onSubmit={event => { event.preventDefault(); void submit(pending); }}>
        <label className="agent-config-check"><input disabled={saving} type="checkbox" checked={enabled} onChange={event => { setEnabled(event.target.checked); setPending(null); setNotice(""); setConfirmDiscard(false); }} /><span>允许 Agent 使用这个来源</span></label>
        <div className="agent-config-field">
          <label htmlFor={`${row.id}-config-key`}>{row.access}</label>
          <input disabled={saving} id={`${row.id}-config-key`} type="text" value={apiKey} onChange={event => editKey(event.target.value)} autoComplete="off" spellCheck={false} ref={keyInput}
            placeholder={settings?.credentialConfigured ? "已保存，留空保持不变" : "必填"} aria-invalid={Boolean(keyError)} aria-describedby={keyError ? `${row.id}-config-key-error` : undefined} />
          {keyError ? <span className="agent-field-error" id={`${row.id}-config-key-error`} role="alert">{keyError}</span> : null}
        </div>
        {settings?.serviceId === "pexels" ? <div className="agent-config-field">
          <label htmlFor={`${row.id}-config-endpoint`}>服务地址（固定）</label>
          <input disabled={saving} id={`${row.id}-config-endpoint`} value={settings.endpoint ?? "https://api.pexels.com/v1"} readOnly aria-readonly="true" />
        </div> : null}
        <p className="agent-config-summary">停用只阻止新的检索与采用，历史产物仍可查看；保存不搜索、不测试连接。采用素材时保留作者与来源。</p>
        {notice ? <p className="agent-field-error" role="alert">{notice}</p> : null}
        {conflict && !conflictReadFailed ? <aside className="agent-config-note" aria-label={`当前已保存 ${row.name} 配置`}><strong>当前已保存</strong><p>{settings?.enabled ? "已选用" : "已停用"} · {settings?.credentialConfigured ? "Key 已保存" : "未配置 Key"}</p></aside> : null}
        {conflictReadFailed ? <button type="button" onClick={() => void readConflict()}>重试读取最新配置</button> : null}
        {confirmDiscard ? <p role="status" className="agent-config-note">本次编辑尚未保存，关闭会放弃这些修改。
          <button type="button" disabled={saving} onClick={() => { setConfirmDiscard(false); close(); }}>放弃本次编辑并关闭</button>
          <button type="button" disabled={saving} onClick={() => setConfirmDiscard(false)}>继续编辑</button>
        </p> : null}
        <footer className="agent-modal-actions">
          <button type="button" className="agent-secondary-button" disabled={saving} onClick={requestClose}>取消</button>
          <button type="submit" className="agent-primary-button" disabled={saving || conflictReadFailed}>{pending ? "重试保存" : saving ? "保存中…" : "保存"}</button>
        </footer>
      </form>}
    </motion.div>
  </div>;
}

// NewsNow 配置面板：实例地址 + 已配置来源 + 关注主题 + 启用。停用可保留配置；
// 启用必须有实例和 1–5 个来源；地址是用户明确填写的 http(s) 自托管实例。
function NewsNowConfigDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (settings: NewsNowSettings) => void }) {
  const [phase, setPhase] = useState<"loading" | "loadFailed" | "editing">("loading");
  const [settings, setSettings] = useState<NewsNowSettings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [sourceIds, setSourceIds] = useState("");
  const [topics, setTopics] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<SaveNewsNowSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [conflictReadFailed, setConflictReadFailed] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const endpointInput = useRef<HTMLInputElement>(null);

  const readVersion = useRef(0);
  const load = useCallback(async (force = false) => {
    const version = ++readVersion.current;
    const { token, promise } = startTrackedSettingsRead("service:newsnow", () => agentApi.readFreeServiceSettings("newsnow") as Promise<NewsNowSettings>, { force });
    setPhase("loading"); setNotice(""); setPending(null);
    try {
      const value = await promise;
      if (!active.current || version !== readVersion.current || !isSettingsReadTokenCurrent("service:newsnow", token)) return;
      setSettings(value); setEnabled(value.enabled);
      setEndpoint(value.endpoint ?? ""); setSourceIds(value.sourceIds.join("、")); setTopics(value.topics.join("、")); setErrors({});
      setPhase("editing");
    } catch { if (active.current && version === readVersion.current) setPhase("loadFailed"); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // 编辑表单挂载后聚焦首字段；microtask 会在 React 提交前执行而取不到 ref。
  useEffect(() => { if (phase === "editing") endpointInput.current?.focus(); }, [phase]);

  const close = () => { if (saving) return; active.current = false; setPending(null); onClose(); };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", handleWindowKeyDown, true);
    return () => window.removeEventListener("keydown", handleWindowKeyDown, true);
  }, []);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== "Tab") return;
    const focusables = dialog.current?.querySelectorAll<HTMLElement>('a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
    if (!focusables?.length) return;
    const first = focusables[0]!, last = focusables[focusables.length - 1]!;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first.focus(); }
  };

  const edit = (setter: (value: string) => void) => (value: string) => { setter(value); setPending(null); setNotice(""); };
  const readConflict = async () => {
    setConflict(true);
    const version = ++readVersion.current;
    const { token, promise } = startTrackedSettingsRead("service:newsnow", () => agentApi.readFreeServiceSettings("newsnow") as Promise<NewsNowSettings>, { force: true });
    try {
      const fresh = await promise;
      if (!active.current || version !== readVersion.current || !isSettingsReadTokenCurrent("service:newsnow", token)) return;
      setSettings(fresh); setConflictReadFailed(false);
      setNotice("设置已被其他页面修改；你的输入已保留，请对照当前配置后再次保存。");
    } catch { if (active.current && version === readVersion.current) { setConflictReadFailed(true); setNotice("设置已被其他页面修改，但最新状态读取失败。"); } }
  };

  const submit = async (retry: typeof pending) => {
    if (!settings || saving || conflictReadFailed) return;
    const parsedSources = sourceIds.split(/[、,，\s]+/).map(item => item.trim()).filter(Boolean);
    const parsedTopics: string[] = [];
    for (const item of topics.split(/[、,，]/)) {
      const topic = item.trim();
      if (topic && !parsedTopics.includes(topic)) parsedTopics.push(topic);
    }
    const fieldErrors: Record<string, string> = {};
    if (parsedSources.length > 5) fieldErrors.sourceIds = "来源 ID 最多 5 个。";
    if (parsedSources.some(item => item.length > 80 || !/^[A-Za-z0-9_-]+$/.test(item))) fieldErrors.sourceIds = "来源 ID 只能是字母、数字、下划线或连字符，最长 80。";
    if (parsedTopics.length > 10) fieldErrors.topics = "关注主题最多 10 个。";
    if (parsedTopics.some(item => item.length > 80)) fieldErrors.topics = "每个主题最多 80 个字符。";
    const trimmedEndpoint = endpoint.trim() || null;
    if (trimmedEndpoint) {
      try {
        const url = new URL(trimmedEndpoint);
        if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) {
          fieldErrors.endpoint = "实例地址必须是不带用户名、查询参数或锚点的 http(s) 地址。";
        }
      } catch { fieldErrors.endpoint = "实例地址不是有效的 URL。"; }
    }
    if (enabled && (!trimmedEndpoint || parsedSources.length === 0)) fieldErrors.enabled = "启用 NewsNow 需要实例地址和 1–5 个来源 ID。";
    if (!enabled && trimmedEndpoint === null && parsedSources.length > 0) fieldErrors.sourceIds = "未填写实例地址时不能保留来源列表。";
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length) return;
    const body = retry ?? { commandId: agentApi.newCommandId(), expectedRevision: settings.revision, enabled, endpoint: trimmedEndpoint, sourceIds: parsedSources, topics: parsedTopics };
    setSaving(true);
    invalidateSettingsResources("services-directory", "service:newsnow");
    dialog.current?.focus();
    try {
      const receipt = await agentApi.saveFreeServiceSettings("newsnow", body);
      if (!active.current) return;
      setPending(null);
      onSaved(receipt.settings as NewsNowSettings);
      onClose();
    } catch (error) {
      if (!active.current) return;
      if (error instanceof AgentApiError) {
        setPending(null);
        if (error.payload.code === "STALE_REVISION") await readConflict();
        else setNotice(error.payload.message);
      } else {
        setPending(body);
        setNotice("保存结果未知，可重试同一命令；修改表单将生成新命令。");
      }
    } finally { setSaving(false); }
  };

  return <div className="agent-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <motion.div className="agent-modal agent-config-dialog" initial={{ scale: 0.975, y: 8 }} animate={{ scale: 1, y: 0 }} transition={{ type: "spring", stiffness: 520, damping: 38 }} role="dialog" aria-modal="true" aria-labelledby="newsnow-config-title" tabIndex={-1} ref={dialog} onKeyDown={onKeyDown}>
      <header className="agent-modal-header">
        <div><h3 id="newsnow-config-title">配置 国内平台榜单</h3><p>通过 NewsNow 读取所选榜单，保存时不会抓取。</p></div>
        <button type="button" className="agent-icon-button" aria-label="关闭配置" disabled={saving} onClick={close}><X aria-hidden="true" /></button>
      </header>
      {phase === "loading" ? <p className="agent-config-note">正在读取配置…</p> : phase === "loadFailed" ? <div className="agent-config-note">
        <p>配置读取失败，无法编辑。</p><button type="button" onClick={() => void load(true)}>重试读取</button>
      </div> : <form onSubmit={event => { event.preventDefault(); void submit(pending); }}>
        <label className="agent-config-check"><input disabled={saving} type="checkbox" checked={enabled} onChange={event => { setEnabled(event.target.checked); setPending(null); setNotice(""); }} /><span>允许 Agent 使用这个来源</span></label>
        {errors.enabled ? <span className="agent-field-error" role="alert">{errors.enabled}</span> : null}
        <div className="agent-config-field">
          <label htmlFor="newsnow-config-endpoint">实例地址</label>
          <input disabled={saving} id="newsnow-config-endpoint" value={endpoint} onChange={event => edit(setEndpoint)(event.target.value)} ref={endpointInput} autoComplete="off" placeholder="https://your-newsnow.example" aria-invalid={Boolean(errors.endpoint)} aria-describedby={errors.endpoint ? "newsnow-config-endpoint-error" : undefined} />
          {errors.endpoint ? <span className="agent-field-error" id="newsnow-config-endpoint-error" role="alert">{errors.endpoint}</span> : null}
        </div>
        <div className="agent-config-field">
          <label htmlFor="newsnow-config-sources">已配置来源 ID（顿号分隔，1–5 个）</label>
          <input disabled={saving} id="newsnow-config-sources" value={sourceIds} onChange={event => edit(setSourceIds)(event.target.value)} autoComplete="off" placeholder="例如 douyin" aria-invalid={Boolean(errors.sourceIds)} aria-describedby={errors.sourceIds ? "newsnow-config-sources-error" : undefined} />
          <button type="button" className="agent-text-link" disabled={saving} onClick={() => edit(setSourceIds)(Object.keys(VIDEO_TOPIC_CHARTS).join("、"))}>填入抖音、快手和 B 站榜单</button>
          {errors.sourceIds ? <span className="agent-field-error" id="newsnow-config-sources-error" role="alert">{errors.sourceIds}</span> : null}
        </div>
        <div className="agent-config-field">
          <label htmlFor="newsnow-config-topics">关注主题（顿号分隔，最多 10 个）</label>
          <input disabled={saving} id="newsnow-config-topics" value={topics} onChange={event => edit(setTopics)(event.target.value)} autoComplete="off" placeholder="人工智能、科技、生活方式" aria-invalid={Boolean(errors.topics)} aria-describedby={errors.topics ? "newsnow-config-topics-error" : undefined} />
          {errors.topics ? <span className="agent-field-error" id="newsnow-config-topics-error" role="alert">{errors.topics}</span> : null}
        </div>
        <p className="agent-config-summary">只有你想看趋势时才会读取。榜单保留来源和链接，不能当作已核实的新闻。</p>
        {notice ? <p className="agent-field-error" role="alert">{notice}</p> : null}
        {conflict && !conflictReadFailed ? <aside className="agent-config-note" aria-label="当前已保存 NewsNow 配置"><strong>当前已保存</strong><p>{settings?.enabled ? "已选用" : "已停用"} · {settings?.endpoint ?? "未配置地址"}</p><p>来源：{settings?.sourceIds.join("、") || "未配置"}</p><p>主题：{settings?.topics.join("、") || "未设置"}</p></aside> : null}
        {conflictReadFailed ? <button type="button" onClick={() => void readConflict()}>重试读取最新配置</button> : null}
        <footer className="agent-modal-actions">
          <button type="button" className="agent-secondary-button" disabled={saving} onClick={close}>取消</button>
          <button type="submit" className="agent-primary-button" disabled={saving || conflictReadFailed}>{pending ? "重试保存" : saving ? "保存中…" : "保存"}</button>
        </footer>
      </form>}
    </motion.div>
  </div>;
}

// 常用 Edge 神经语音候选（datalist 提示，不限制其他合法语音 ID）。
const EDGE_TTS_VOICE_OPTIONS = [
  "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-YunyangNeural", "zh-CN-YunjianNeural", "zh-CN-XiaoyiNeural",
  "en-US-AriaNeural", "en-US-GuyNeural", "en-US-JennyNeural",
];

// 免费配音配置面板：语音 + 启用。解释器命令由服务端环境变量管理，不在页面配置；
// 保存不发起外部请求；语音形状由契约校验，这里做同样的先行检查给出行内错误。
function EdgeTtsConfigDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (settings: EdgeTtsSettings) => void }) {
  const [phase, setPhase] = useState<"loading" | "loadFailed" | "editing">("loading");
  const [settings, setSettings] = useState<EdgeTtsSettings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [voice, setVoice] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<SaveEdgeTtsSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [conflictReadFailed, setConflictReadFailed] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const voiceInput = useRef<HTMLInputElement>(null);

  const readVersion = useRef(0);
  const load = useCallback(async (force = false) => {
    const version = ++readVersion.current;
    const { token, promise } = startTrackedSettingsRead("service:edge-tts", () => agentApi.readFreeServiceSettings("edge-tts") as Promise<EdgeTtsSettings>, { force });
    setPhase("loading"); setNotice(""); setPending(null);
    try {
      const value = await promise;
      if (!active.current || version !== readVersion.current || !isSettingsReadTokenCurrent("service:edge-tts", token)) return;
      setSettings(value); setEnabled(value.enabled);
      setVoice(value.voice); setErrors({});
      setPhase("editing");
    } catch { if (active.current && version === readVersion.current) setPhase("loadFailed"); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (phase === "editing") voiceInput.current?.focus(); }, [phase]);

  const close = () => { if (saving) return; active.current = false; setPending(null); onClose(); };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", handleWindowKeyDown, true);
    return () => window.removeEventListener("keydown", handleWindowKeyDown, true);
  }, []);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== "Tab") return;
    const focusables = dialog.current?.querySelectorAll<HTMLElement>('a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
    if (!focusables?.length) return;
    const first = focusables[0]!, last = focusables[focusables.length - 1]!;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first.focus(); }
  };

  const edit = (setter: (value: string) => void) => (value: string) => { setter(value); setPending(null); setNotice(""); };
  const readConflict = async () => {
    setConflict(true);
    const version = ++readVersion.current;
    const { token, promise } = startTrackedSettingsRead("service:edge-tts", () => agentApi.readFreeServiceSettings("edge-tts") as Promise<EdgeTtsSettings>, { force: true });
    try {
      const fresh = await promise;
      if (!active.current || version !== readVersion.current || !isSettingsReadTokenCurrent("service:edge-tts", token)) return;
      setSettings(fresh); setConflictReadFailed(false);
      setNotice("设置已被其他页面修改；你的输入已保留，请对照当前配置后再次保存。");
    } catch { if (active.current && version === readVersion.current) { setConflictReadFailed(true); setNotice("设置已被其他页面修改，但最新状态读取失败。"); } }
  };

  const submit = async (retry: typeof pending) => {
    if (!settings || saving || conflictReadFailed) return;
    const trimmedVoice = voice.trim();
    const fieldErrors: Record<string, string> = {};
    if (!/^[a-z]{2}-[A-Za-z]{2}-[A-Za-z0-9]{1,64}$/.test(trimmedVoice)) fieldErrors.voice = "语音必须是 Edge 神经语音 ID，例如 zh-CN-XiaoxiaoNeural。";
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length) return;
    const body = retry ?? { commandId: agentApi.newCommandId(), expectedRevision: settings.revision, enabled, voice: trimmedVoice };
    setSaving(true);
    invalidateSettingsResources("services-directory", "service:edge-tts", "model-connections");
    dialog.current?.focus();
    try {
      const receipt = await agentApi.saveFreeServiceSettings("edge-tts", body);
      if (!active.current) return;
      setPending(null);
      onSaved(receipt.settings as EdgeTtsSettings);
      onClose();
    } catch (error) {
      if (!active.current) return;
      if (error instanceof AgentApiError) {
        setPending(null);
        if (error.payload.code === "STALE_REVISION") await readConflict();
        else setNotice(error.payload.message);
      } else {
        setPending(body);
        setNotice("保存结果未知，可重试同一命令；修改表单将生成新命令。");
      }
    } finally { setSaving(false); }
  };

  return <div className="agent-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <motion.div className="agent-modal agent-config-dialog" initial={{ scale: 0.975, y: 8 }} animate={{ scale: 1, y: 0 }} transition={{ type: "spring", stiffness: 520, damping: 38 }} role="dialog" aria-modal="true" aria-labelledby="edgetts-config-title" tabIndex={-1} ref={dialog} onKeyDown={onKeyDown}>
      <header className="agent-modal-header">
        <div><h3 id="edgetts-config-title">配置 Edge 免费配音</h3><p>保存后生效，保存时不会发起配音。</p></div>
        <button type="button" className="agent-icon-button" aria-label="关闭配置" disabled={saving} onClick={close}><X aria-hidden="true" /></button>
      </header>
      {phase === "loading" ? <p className="agent-config-note">正在读取配置…</p> : phase === "loadFailed" ? <div className="agent-config-note">
        <p>配置读取失败，无法编辑。</p><button type="button" onClick={() => void load(true)}>重试读取</button>
      </div> : <form onSubmit={event => { event.preventDefault(); void submit(pending); }}>
        <label className="agent-config-check"><input disabled={saving} type="checkbox" checked={enabled} onChange={event => { setEnabled(event.target.checked); setPending(null); setNotice(""); }} /><span>允许 Agent 使用免费配音</span></label>
        <div className="agent-config-field">
          <label htmlFor="edgetts-config-voice">语音</label>
          <input disabled={saving} id="edgetts-config-voice" value={voice} onChange={event => edit(setVoice)(event.target.value)} ref={voiceInput} list="edgetts-voice-options" autoComplete="off" placeholder="zh-CN-XiaoxiaoNeural" aria-invalid={Boolean(errors.voice)} aria-describedby={errors.voice ? "edgetts-config-voice-error" : undefined} />
          <datalist id="edgetts-voice-options">{EDGE_TTS_VOICE_OPTIONS.map(option => <option key={option} value={option} />)}</datalist>
          {errors.voice ? <span className="agent-field-error" id="edgetts-config-voice-error" role="alert">{errors.voice}</span> : null}
        </div>
        <p className="agent-config-summary">第三方维护的免费客户端，没有官方 SLA。配音失败会返回真实原因，不会自动改用付费配音。运行依赖由管理员在服务端配置。</p>
        {notice ? <p className="agent-field-error" role="alert">{notice}</p> : null}
        {conflict && !conflictReadFailed ? <aside className="agent-config-note" aria-label="当前已保存免费配音配置"><strong>当前已保存</strong><p>{settings?.enabled ? "已选用" : "已停用"} · {settings?.voice}</p></aside> : null}
        {conflictReadFailed ? <button type="button" onClick={() => void readConflict()}>重试读取最新配置</button> : null}
        <footer className="agent-modal-actions">
          <button type="button" className="agent-secondary-button" disabled={saving} onClick={close}>取消</button>
          <button type="submit" className="agent-primary-button" disabled={saving || conflictReadFailed}>{pending ? "重试保存" : saving ? "保存中…" : "保存"}</button>
        </footer>
      </form>}
    </motion.div>
  </div>;
}
function ProfileStorage({ visible, onCleaned }: { visible: boolean; onCleaned?: (() => void) | undefined }) {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<CleanupStorage | null>(null);
  const mounted = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const readVersion = useRef(0);
  const loadedToken = useRef<string | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const load = useCallback(async (force = false, staleRetry = 0) => {
    const version = ++readVersion.current;
    const { token, promise } = startTrackedSettingsRead("storage", () => agentApi.storageUsage(), { force });
    setBusy(true);
    try {
      const next = await promise;
      if (!mounted.current || version !== readVersion.current) return;
      if (!isSettingsReadTokenCurrent("storage", token)) {
        if (visibleRef.current && staleRetry < 2) {
          void load(false, staleRetry + 1);
          return;
        }
        setNotice("存储用量读取失败。");
        setBusy(false);
        return;
      }
      loadedToken.current = token;
      setUsage(next); setNotice("");
      setBusy(false);
    } catch {
      if (!mounted.current || version !== readVersion.current) return;
      if (!isSettingsReadTokenCurrent("storage", token) && visibleRef.current && staleRetry < 2) {
        void load(false, staleRetry + 1);
        return;
      }
      setNotice("存储用量读取失败。");
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    if (!visible) return;
    if (loadedToken.current === null || loadedToken.current !== getSettingsResourceGeneration("storage")) {
      void load();
    }
  }, [visible, load]);

  async function clean() {
    if (!usage || busy) return;
    const command = pending ?? { commandId: agentApi.newCommandId(), expectedRevision: usage.revision };
    setPending(command); setBusy(true);
    readVersion.current += 1;
    invalidateSettingsResources("storage");
    try {
      const result = await agentApi.cleanupStorage(command);
      if (!mounted.current) return;
      loadedToken.current = getSettingsResourceGeneration("storage");
      setUsage(result.usage); setPending(null);
      onCleaned?.();
      setNotice(`已清理 ${result.freedFiles} 个文件，释放 ${formatBytes(result.freedBytes)}。`);
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof AgentApiError) {
        setPending(null);
        if (error.payload.code === "STALE_REVISION") await load(true);
        setNotice(error.payload.message);
      } else setNotice("尚未收到清理结果，可重试本次清理。");
    } finally { if (mounted.current) setBusy(false); }
  }

  const totalBytes = usage ? Math.max(1, usage.finalBytes + usage.draftBytes) : 1;
  const finalPct = usage ? Math.min(100, Math.round((usage.finalBytes / totalBytes) * 100)) : 0;

  return <section className="agent-profile-storage" aria-label="媒体存储">
    <h3>媒体存储</h3>
    {usage ? <>
      <div className="agent-storage-meter" aria-hidden="true">
        <span className="agent-storage-meter-final" style={{ width: `${finalPct}%` }} />
      </div>
      <dl>{([["定稿作品", usage.finalBytes], ["会话草稿", usage.draftBytes], ["可清理的过期草稿", usage.reclaimableBytes]] as const)
        .map(([name, bytes]) => <div key={name}><dt>{name}</dt><dd>{formatBytes(bytes)}</dd></div>)}</dl>
      <button type="button" className="agent-secondary-button agent-storage-clean-btn" onClick={() => void clean()} disabled={busy || usage.reclaimableBytes === 0}>
        {busy ? "正在处理…" : pending ? "重试本次清理" : "清理过期草稿"}</button></>
      : busy ? <div className="agent-profile-skeleton" role="status" aria-label="正在读取用量"><span /><span /></div>
        : <button type="button" className="agent-secondary-button" onClick={() => void load(true)}>重新读取存储用量</button>}
    <p role="status">{notice}</p>
  </section>;
}

// T2 用户页：资料保存在服务端（owner 一张），保存后 Bootstrap 展示名同步；不重建聊天。
function ProfileBudget({ value, issue, onRetry }: { value: BudgetSummary | null; issue: string; onRetry: () => void }) {
  const currency = (minor: number) => "¥" + (minor / 100).toFixed(2);
  return <section className="frame-own-budget" aria-label="制作额度">
    <header><h3>制作额度</h3>
      {value ? <span className="agent-stage-muted">{value.timeZone === "Asia/Shanghai" ? "北京时间" : value.timeZone}</span> : null}
    </header>
    {issue ? <div role="status" className="agent-config-note">{issue} <button type="button" onClick={onRetry}>重试读取额度</button></div>
      : value ? ([["个人", value.personal], ["共享空间", value.workspace]] as const).map(([scope, usage]) => <div key={scope}>
        <h4>{scope}</h4>
        <dl>{([["本会话", usage.conversation], ["今日", usage.day], ["本月", usage.month]] as const).map(([label, period]) =>
          period !== null ? <div key={label}>
            <dt>{label}</dt><dd>{period.remainingMinor !== null && period.limitMinor !== null
              ? <>剩 {currency(period.remainingMinor)} <small>· 已用 {currency(period.usedMinor)}／{currency(period.limitMinor)}</small></>
              : <>已用 {currency(period.usedMinor)} <small>· 不限额</small></>}</dd>
          </div> : null)}</dl>
      </div>) : <p className="agent-stage-muted" role="status">正在读取制作额度…</p>}
  </section>;
}

function ProfileEditor({ visible, canManage, bootstrap, conversations, onConversation, onPage, onLogout, onCatalogRefresh, onStorageCleaned, budgetPanel }: {
  visible: boolean;
  canManage: boolean;
  onStorageCleaned?: (() => void) | undefined;
  budgetPanel: React.ReactNode;
  bootstrap: Bootstrap | null; conversations: Conversation[]; onConversation: (id: string) => void;
  onPage: (page: FramePage) => void; onLogout?: (() => Promise<void>) | undefined; onCatalogRefresh: () => Promise<void>;
}) {
  const [phase, setPhase] = useState<"loading" | "loadFailed" | "editing">("loading");
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [name, setName] = useState("");
  const [bio, setBio] = useState("");
  const [nameError, setNameError] = useState("");
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const [pending, setPending] = useState<SaveUserProfile | null>(null);
  const [conflict, setConflict] = useState(false);
  const [conflictReadFailed, setConflictReadFailed] = useState(false);
  const [catalogRefreshFailed, setCatalogRefreshFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const nameInput = useRef<HTMLInputElement | null>(null);
  const mounted = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const readVersion = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async (force = false, staleRetry = 0) => {
    const version = ++readVersion.current;
    const { token, promise } = startTrackedSettingsRead("profile", () => agentApi.readUserProfile(), { force });
    setPhase("loading"); setError(""); setSavedNotice(""); setPending(null);
    try {
      const value = await promise;
      if (!mounted.current || version !== readVersion.current) return;
      if (!isSettingsReadTokenCurrent("profile", token)) {
        if (visibleRef.current && staleRetry < 2) {
          void load(false, staleRetry + 1);
          return;
        }
        setPhase("loadFailed");
        return;
      }
      setProfile(value); setName(value.displayName); setBio(value.bio); setNameError("");
      setPhase("editing");
    } catch {
      if (!mounted.current || version !== readVersion.current) return;
      if (!isSettingsReadTokenCurrent("profile", token) && visibleRef.current && staleRetry < 2) {
        void load(false, staleRetry + 1);
        return;
      }
      setPhase("loadFailed");
    }
  }, []);
  useEffect(() => { if (visible && phase === "loading" && !profile) void load(); }, [visible, phase, profile, load]);
  // 编辑表单挂载后聚焦首字段；microtask 会在 React 提交前执行而取不到 ref。
  useEffect(() => { if (visible && phase === "editing") nameInput.current?.focus(); }, [visible, phase]);

  const readConflict = async () => {
    const version = ++readVersion.current;
    const { token, promise } = startTrackedSettingsRead("profile", () => agentApi.readUserProfile(), { force: true });
    try {
      const fresh = await promise;
      if (!mounted.current || version !== readVersion.current || !isSettingsReadTokenCurrent("profile", token)) return;
      setProfile(fresh); setConflictReadFailed(false);
      setError("资料已被其他页面修改；你的输入已保留，请对照当前资料后再次保存。");
      setSavedNotice("");
    } catch { if (mounted.current && version === readVersion.current) { setConflictReadFailed(true); setError("资料已被其他页面修改，但最新状态读取失败。"); setSavedNotice(""); } }
  };
  const refreshProfileDisplay = async () => {
    try { await onCatalogRefresh(); setCatalogRefreshFailed(false); }
    catch { setCatalogRefreshFailed(true); }
  };

  const editName = (value: string) => { setName(value); setNameError(""); setPending(null); setError(""); setSavedNotice(""); };
  const editBio = (value: string) => { setBio(value); setPending(null); setError(""); setSavedNotice(""); };

  const submit = async (retry: SaveUserProfile | null) => {
    if (!profile || saving || conflictReadFailed || catalogRefreshFailed) return;
    const trimmedName = name.trim();
    if (!trimmedName) { setNameError("请填写显示名称。"); return; }
    if (trimmedName.length > 80) { setNameError("显示名称最多 80 个字符。"); return; }
    if (bio.length > 500) { setError("个人简介最多 500 个字符。"); setSavedNotice(""); return; }
    const body = retry ?? { commandId: agentApi.newCommandId(), expectedRevision: profile.revision, displayName: trimmedName, bio };
    setSaving(true);
    readVersion.current += 1;
    invalidateSettingsResources("profile");
    try {
      const receipt = await agentApi.saveUserProfile(body);
      setProfile(receipt.profile); setPending(null); setConflict(false);
      setError("");
      setSavedNotice("个人资料已保存。");
      await refreshProfileDisplay();
    } catch (fault) {
      setSavedNotice("");
      if (fault instanceof AgentApiError) {
        setPending(null);
        if (fault.payload.code === "STALE_REVISION") {
          setConflict(true);
          await readConflict();
        } else setError(fault.payload.message);
      } else {
        setPending(body);
        setError("保存结果未知，可重试同一命令；修改表单将生成新命令。");
      }
    } finally { setSaving(false); }
  };

  const roleLabel = bootstrap?.accountRole === "creator" ? "创作者" : "管理员";

  return <div className="agent-profile-layout">
    <article className="agent-profile-card">
      <div className="agent-profile-heading">
        <span className="agent-profile-avatar">{(name.trim() || bootstrap?.displayName || "创").slice(0, 1)}</span>
        <div className="agent-profile-identity">
          <div className="agent-profile-title-row">
            <h3>{name.trim() || bootstrap?.displayName || "创作者"}</h3>
            {bootstrap?.accountRole ? <span className="agent-profile-role">{roleLabel}</span> : null}
          </div>
          <p>你的创作空间</p>
        </div>
      </div>
      {phase === "loading" ? <div className="agent-profile-skeleton" role="status" aria-label="正在读取资料"><span /><span /><span /></div> : phase === "loadFailed" ? <div className="agent-config-note"><p>资料读取失败，无法编辑。</p><button type="button" className="agent-secondary-button" onClick={() => void load(true)}>重试读取</button></div>
        : <form onSubmit={event => { event.preventDefault(); void submit(pending); }}>
          <label htmlFor="profile-name">显示名称<input disabled={saving} id="profile-name" value={name} onChange={event => editName(event.target.value)} ref={nameInput} maxLength={80} autoComplete="off" aria-invalid={Boolean(nameError)} aria-describedby={nameError ? "profile-name-error" : undefined} /></label>
          {nameError ? <span className="agent-field-error" id="profile-name-error" role="alert">{nameError}</span> : null}
          <label htmlFor="profile-bio">个人简介<textarea disabled={saving} id="profile-bio" value={bio} onChange={event => editBio(event.target.value)} rows={4} maxLength={500} placeholder="一句话介绍你自己，只显示在用户页" /></label>
          <p className="agent-category-context">显示名称同步到侧栏；简介只在用户页，不进入模型上下文。</p>
          {error ? <p className="agent-field-error" role="alert">{error}</p> : null}
          {savedNotice ? <p className="agent-stage-muted" role="status">{savedNotice}</p> : null}
          {conflict && !conflictReadFailed ? <aside className="agent-config-note" aria-label="当前已保存资料"><strong>当前已保存</strong><p>{profile?.displayName}</p><p>{profile?.bio || "未填写简介"}</p></aside> : null}
          {conflictReadFailed ? <button type="button" onClick={() => void readConflict()}>重试读取最新资料</button> : null}
          {catalogRefreshFailed ? <p className="agent-config-note" role="status">资料已保存，侧栏刷新失败。<button type="button" onClick={() => void refreshProfileDisplay()}>重试读取</button></p> : null}
          <footer className="agent-profile-form-actions">
            {onLogout ? <button className="agent-secondary-button agent-logout-button" type="button" onClick={() => void onLogout()}>退出登录</button> : null}
            <button type="submit" className="agent-primary-button" disabled={saving || conflictReadFailed || catalogRefreshFailed}>{pending ? "重试保存" : saving ? "保存中…" : "保存"}</button>
          </footer>
        </form>}
      {phase !== "editing" && onLogout ? <footer className="agent-profile-form-actions"><button className="agent-secondary-button agent-logout-button" type="button" onClick={() => void onLogout()}>退出登录</button></footer> : null}
    </article>
    <div className="agent-profile-overview">
      {budgetPanel}
      <ProfileStorage visible={visible} onCleaned={onStorageCleaned} />
      {canManage ? <section className="agent-profile-manage" aria-label="工作空间管理">
        <h3>工作空间管理</h3>
        <div className="agent-profile-manage-grid">
          <button type="button" onPointerEnter={preloadTeamSettings} onFocus={preloadTeamSettings} onTouchStart={preloadTeamSettings} onClick={() => onPage("team")}><Users aria-hidden="true" /><span>成员与预算</span><ChevronRight aria-hidden="true" /></button>
          <button type="button" onClick={() => onPage("models")}><Cpu aria-hidden="true" /><span>模型配置</span><ChevronRight aria-hidden="true" /></button>
          <button type="button" onClick={() => onPage("services")}><PlugZap aria-hidden="true" /><span>免费服务</span><ChevronRight aria-hidden="true" /></button>
          <button type="button" onClick={() => onPage("skills")}><Sparkles aria-hidden="true" /><span>Skill 管理</span><ChevronRight aria-hidden="true" /></button>
        </div>
      </section> : null}
      {conversations.length ? <section className="agent-profile-recent" aria-label="接着聊">
        <h3>接着聊</h3>
        {conversations.slice(0, 3).map(conversation => <button type="button" key={conversation.id} onClick={() => onConversation(conversation.id)}><span>{conversation.title}</span><ChevronRight aria-hidden="true" /></button>)}
      </section> : null}
    </div>
  </div>;
}
