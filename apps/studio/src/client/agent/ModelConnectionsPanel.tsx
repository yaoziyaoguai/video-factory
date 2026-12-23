import { providerAdapters } from "../../shared/agent/provider-capabilities.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "motion/react";
import { AudioLines, Check, Cpu, Film, Image, Music, Plus, RefreshCw, X } from "lucide-react";
import type { AvailableProviderModels, Bootstrap, ConnectionModel, ProviderConnection, ProviderConnectionSettings, ProviderDirectoryModel, RemoveProviderConnection, SaveProviderConnection, TextModelCapability, ThinkingLevel } from "../../shared/agent/generated/contracts.js";
import { normalizedTextIdentity, preserveTextBaseUrl, textIdentityKey, textModelConfigIssues } from "../../shared/agent/text-model-config.js";
import type { FramePage } from "./frame-pages.js";
import { agentApi, AgentApiError } from "./api.js";
import { capacityFields, hasCapacityConflict, recommendationSummary, TextModelFields, textOutputBudgetNote, thinkingLabels, useTextCapability, type CapacityField } from "./TextModelFields.js";
import {
  getSettingsResourceGeneration,
  invalidateSettingsResources,
  isSettingsReadTokenCurrent,
  startTrackedSettingsRead,
} from "./settings-reads.js";

type Kind = ConnectionModel["kind"];
const kinds = [{ id: "text", label: "文本大模型", icon: Cpu }, { id: "image", label: "图片模型", icon: Image }, { id: "video", label: "视频模型", icon: Film }, { id: "music", label: "音乐模型", icon: Music }, { id: "speech", label: "配音模型", icon: AudioLines }] as const;
const protocols = { openai: "OpenAI", "openai-chat-completions": "OpenAI 兼容", "anthropic-messages": "Anthropic", ark: "火山方舟", minimax: "MiniMax", wan: "万相", colab: "Google Colab (LTX-2.5)", "flow-browser": "Google Flow (云端浏览器)" } as const;
const NEW_CONNECTION = "__new__";
type EditorSelection = { mode: "connection" | "model"; connectionId: string | null; modelId: string | null; entry?: ProviderDirectoryModel };

interface DirectoryState {
  listing: AvailableProviderModels | null;
  entries: Map<string, ProviderDirectoryModel>;
  loading: boolean;
  error: string;
}

function isValidProtocolBaseUrl(protocol: ProviderConnection["protocol"], raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (protocol === "colab") return url.hostname === "colab.research.google.com";
    if (protocol === "flow-browser") return url.hostname === "flow.google.com" || url.hostname === "www.flowmusic.app";
    return true;
  } catch {
    return false;
  }
}

function connectionIssue(connection: ProviderConnection) {
  if (!connection.enabled) return "已停用";
  if (connection.credentialConfigured) return null;
  return connection.protocol === "flow-browser" ? "未就绪 · 请检查云端浏览器服务" : "未配置凭据";
}

function kindNames(ids: readonly Kind[]) {
  return kinds.filter(item => ids.includes(item.id)).map(item => item.label).join("、");
}

// 目录只说明供应商列出了哪些型号。已保存型号另有执行能力状态，不按名称猜测用途或容量。
function directoryIssue(entry: ProviderDirectoryModel, kind: Kind, connection: ProviderConnection) {
  if (entry.status === "retired") return "厂商已标记下线";
  const supported = entry.kinds.filter(id => providerAdapters[connection.protocol].supportedKinds.includes(id));
  if (!supported.length) return "尚未适配此型号，无法确认可执行的用途";
  if (!supported.includes(kind)) return `适用于${kindNames(supported)}，请切换用途`;
  if (kind === "text") {
    if (entry.textCapability?.unavailableReason) return entry.textCapability.unavailableReason;
    const recommendation = entry.textCapability?.recommendation;
    if (!recommendation?.contextWindowTokens || !recommendation.maxOutputTokens) return "请补充上下文窗口或最大输出";
  }
  return null;
}

function directoryModel(entry: ProviderDirectoryModel, kind: Kind): ConnectionModel {
  const recommendation = kind === "text" ? entry.textCapability?.recommendation : undefined;
  return {
    id: `model-${crypto.randomUUID()}`, kind,
    name: kind === "text" ? textModelName(entry.name, entry.id) : entry.name || entry.id, modelId: entry.id, features: [],
    contextWindowTokens: recommendation?.contextWindowTokens ?? null,
    maxOutputTokens: recommendation?.maxOutputTokens ?? null,
    ...(recommendation && { thinkingLevel: recommendation.thinkingLevel }),
    enabled: true, isDefault: false,
  };
}

function textModelName(name: string, modelId: string) {
  return Array.from(name.trim() || modelId.trim()).slice(0, 100).join("");
}

function usesDirectoryAddress(connection: ProviderConnection, model: ConnectionModel) {
  const identity = normalizedTextIdentity(connection, model);
  return identity !== null && identity.baseUrl === normalizedTextIdentity(connection, { modelId: model.modelId, baseUrl: null })?.baseUrl;
}

function editorControls(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>('a[href], summary, :is(button, input, select, textarea):not(:disabled)')]
    .filter(control => {
      const collapsed = control.closest("details:not([open])");
      return !collapsed || control === collapsed.querySelector("summary");
    });
}

function ConnectionTest({ connection, disabled }: { connection: ProviderConnection; disabled: boolean }) {
  const [probing, setProbing] = useState(false);
  const [result, setResult] = useState<{ message: string; failed: boolean } | null>(null);
  const probe = async () => {
    setProbing(true);
    setResult(null);
    try {
      const { checkedAt } = await agentApi.probeProviderConnection(connection.id);
      setResult({ message: `账户型号接口已响应 · ${new Date(checkedAt).toLocaleTimeString("zh-CN")}`, failed: false });
    } catch (error) {
      setResult({ message: error instanceof AgentApiError ? error.payload.message : "连接测试失败，请重试。", failed: true });
    } finally { setProbing(false); }
  };
  return <>
    <button type="button" className="agent-model-config-button" disabled={disabled || probing} onClick={() => void probe()}>{probing ? "测试中…" : result?.failed ? "重试测试" : "测试连接"}</button>
    {result && <span role={result.failed ? "alert" : "status"} className={result.failed ? "agent-field-error" : "agent-config-note"}>{result.message}</span>}
  </>;
}

export function ModelConnectionsPanel({
  onCatalogRefresh,
  bootstrap = null,
  onPage,
  visible = true,
}: {
  onCatalogRefresh: () => Promise<void>;
  bootstrap?: Bootstrap | null | undefined;
  onPage?: ((page: FramePage) => void) | undefined;
  visible?: boolean | undefined;
}) {
  const [settings, setSettings] = useState<ProviderConnectionSettings | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ message: string; failed?: boolean } | null>(null);
  const [kind, setKind] = useState<Kind>("text");
  const [pickConnectionId, setPickConnectionId] = useState("");
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const currentHeading = useRef<HTMLHeadingElement | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const directoryTrigger = useRef<HTMLButtonElement | null>(null);
  const directoryPanel = useRef<HTMLElement | null>(null);
  const directoryRead = useRef<{ id: string; request: DirectoryState } | null>(null);
  const connectionField = useRef<HTMLSelectElement | null>(null);
  const searchField = useRef<HTMLInputElement | null>(null);
  const [removing, setRemoving] = useState<ConnectionModel | null>(null);
  const [removingConnection, setRemovingConnection] = useState<ProviderConnection | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ body: SaveProviderConnection; note: string } | null>(null);
  const [pendingRemove, setPendingRemove] = useState<{ body: RemoveProviderConnection; name: string } | null>(null);
  const [directories, setDirectories] = useState<Record<string, DirectoryState>>({});
  const [editing, setEditing] = useState<EditorSelection | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const removeConnectionTrigger = useRef<HTMLButtonElement | null>(null);
  const removeDialogRef = useRef<HTMLDivElement | null>(null);
  const connectionsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const active = useRef(true);
  const loadVersion = useRef(0);
  const loadedToken = useRef<string | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  const load = useCallback(async (force = false, afterSave = false) => {
    const version = ++loadVersion.current;
    const { token, promise } = startTrackedSettingsRead(
      "model-connections",
      () => agentApi.readProviderConnections(),
      { force },
    );
    setError("");
    try {
      const next = await promise;
      if (!active.current || version !== loadVersion.current || !isSettingsReadTokenCurrent("model-connections", token)) return false;
      loadedToken.current = token;
      setSettings(next);
      if (!afterSave) setDirectories({});
      return true;
    } catch {
      if (active.current && version === loadVersion.current && isSettingsReadTokenCurrent("model-connections", token)) {
        setError(afterSave ? "配置已保存，读取最新配置失败。" : "配置读取失败，请重试。");
      }
      return false;
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // 再次切回模型页时，仅在底层资源已因写操作或权限变化失效且无未保存弹窗时刷新，绝不覆盖未保存表单。
  useEffect(() => {
    if (editingRef.current) return;
    if (!visible) { setDirectoryOpen(false); return; }
    if (loadedToken.current !== null && loadedToken.current !== getSettingsResourceGeneration("model-connections")) {
      void load();
    }
  }, [visible, load]);

  const connections = settings?.connections ?? [];
  const ready = connections.filter(connection => !connectionIssue(connection));
  const kindConnections = ready.filter(connection => providerAdapters[connection.protocol].supportedKinds.includes(kind));
  const saved = connections.flatMap(connection => connection.models.map(model => ({ connection, model })));
  const defaults = new Map(saved.filter(item => item.model.isDefault && !connectionIssue(item.connection)).map(item => [item.model.kind, item]));
  const current = defaults.get(kind);
  const pool = saved.filter(item => item.model.kind === kind);
  const statuses = new Map(settings?.modelStatuses.map(item => [item.modelEntryId, item]));
  const directoryEntryFor = (connection: ProviderConnection, model: ConnectionModel) =>
    model.kind !== "text" || usesDirectoryAddress(connection, model) ? directories[connection.id]?.entries.get(model.modelId) : undefined;
  const reasonFor = (connection: ProviderConnection, model: ConnectionModel) => {
    const issue = connectionIssue(connection);
    if (issue) return `连接${issue}`;
    if (!model.enabled) return "型号已停用";
    const entry = directoryEntryFor(connection, model);
    // 兼容端点手填的部署 ID 可能没有目录分类，已验证的执行状态仍以配置响应为准。
    return statuses.get(model.id)?.unavailableReason ?? (entry?.status === "retired" ? "厂商已标记下线" : null);
  };
  const edge = bootstrap?.models.find(item => item.kind === "speech" && item.binding.providerId === "edge-tts" && item.availability === "configured");
  const edgeSpeechEntry = kind === "speech" ? edge : undefined;
  const edgeDefault = !current && edgeSpeechEntry?.isDefault;
  const hasConfiguredDefault = current ? !reasonFor(current.connection, current.model) : edgeDefault;
  const pickConnection = kindConnections.find(item => item.id === pickConnectionId)
    ?? kindConnections.find(item => item.id === current?.connection.id) ?? kindConnections[0];

  const selectConnection = (id: string) => {
    setPickConnectionId(id); setModelSearch(""); setShowAll(false);
  };
  const switchKind = (next: Kind) => {
    setKind(next); selectConnection(""); setDirectoryOpen(false); setRemoving(null);
    if (!pending) setNotice(null);
  };
  const refreshSaved = async (note: string) => {
    const refreshed = await load(true, true);
    if (refreshed) setNotice({ message: note });
    if (!active.current) return false;
    try { await onCatalogRefresh(); } catch { setError("配置已保存，但工作台状态刷新失败，请刷新页面。"); }
    return refreshed;
  };

  // 保存结果未知时保留同一份命令和 revision，已收到回执后只重试读取。
  const commit = async (draft: ProviderConnection, note: string, retry?: SaveProviderConnection): Promise<boolean> => {
    if (!settings || busy || ((pending || pendingRemove) && !retry)) return false;
    const body = retry ?? { commandId: agentApi.newCommandId(), expectedRevision: settings.revision, connection: draft };
    setBusy(true); setNotice(null);
    loadVersion.current += 1;
    invalidateSettingsResources("model-connections");
    try {
      await agentApi.saveProviderConnection(body);
      if (!active.current) return false;
      setPending(null);
      setRemoving(null);
      return await refreshSaved(note);
    } catch (fault) {
      if (!active.current) return false;
      if (fault instanceof AgentApiError) {
        setPending(null);
        if (fault.payload.code === "STALE_REVISION") {
          setRemoving(null);
          if (await load(true)) setNotice({ message: "配置已被其他页面修改，已重新读取最新状态，请再次操作。", failed: true });
        } else setNotice({ message: fault.payload.message, failed: true });
      } else {
        setPending({ body, note });
        setNotice({ message: "保存结果未知，请重试同一命令。", failed: true });
      }
      return false;
    } finally { if (active.current) setBusy(false); }
  };

  // 物理移除整条供应商连接（含其已保存型号与封存凭据），结果未知时保留原 commandId 供幂等重试。
  const commitRemoveConnection = async (target: Pick<ProviderConnection, "id" | "name">, retry?: RemoveProviderConnection): Promise<boolean> => {
    if (!settings || busy || ((pending || pendingRemove) && !retry)) return false;
    const body = retry ?? { commandId: agentApi.newCommandId(), expectedRevision: settings.revision, connectionId: target.id };
    const remainingAfter = settings.connections.filter(item => item.id !== target.id);
    setBusy(true); setNotice(null);
    loadVersion.current += 1;
    invalidateSettingsResources("model-connections");
    try {
      await agentApi.removeProviderConnection(body);
      if (!active.current) return false;
      setPendingRemove(null);
      setRemovingConnection(null);
      setEditing(currentEdit => currentEdit?.connectionId === target.id ? null : currentEdit);
      setDirectories(state => {
        if (!(target.id in state)) return state;
        const next = { ...state };
        delete next[target.id];
        return next;
      });
      if (pickConnectionId === target.id) {
        const nextConn = remainingAfter.find(item => !connectionIssue(item) && providerAdapters[item.protocol].supportedKinds.includes(kind));
        selectConnection(nextConn?.id ?? "");
        if (!nextConn) setDirectoryOpen(false);
      }
      const ok = await refreshSaved(`已移除连接「${target.name}」及其凭据。历史作品与已生成素材已保留。`);
      if (active.current) {
        if (connectionsHeadingRef.current?.isConnected) connectionsHeadingRef.current.focus();
        else currentHeading.current?.focus();
      }
      return ok;
    } catch (fault) {
      if (!active.current) return false;
      if (fault instanceof AgentApiError) {
        setPendingRemove(null);
        setRemovingConnection(null);
        if (fault.payload.code === "STALE_REVISION") {
          if (await load(true)) setNotice({ message: "配置已被其他页面修改，已重新读取最新状态，请再次操作。", failed: true });
        } else setNotice({ message: fault.payload.message, failed: true });
      } else {
        setPendingRemove({ body, name: target.name });
        setRemovingConnection(null);
        setNotice({ message: "移除连接结果未知，请重试同一命令。", failed: true });
      }
      return false;
    } finally { if (active.current) setBusy(false); }
  };

  useEffect(() => {
    if (!removingConnection) return;
    removeDialogRef.current?.focus();
  }, [removingConnection]);

  // 新型号和同用途默认标记随连接一次写入。跨连接的旧默认由服务端在同一事务中清除。
  const setDefault = async (connection: ProviderConnection, model: ConnectionModel) => {
    const models = connection.models.some(item => item.id === model.id) ? connection.models : [...connection.models, model];
    const draft = { ...connection, models: models.map(item => item.kind === model.kind ? { ...item, isDefault: item.id === model.id } : item) };
    const heading = currentHeading.current;
    if (await commit(draft, `默认模型已切换到 ${model.name}。已有制作保持原方案。`) && heading === currentHeading.current) {
      setDirectoryOpen(false);
      selectConnection("");
      heading?.focus();
    }
  };

  const clearDefault = async () => {
    if (!current || kind === "text") return;
    const draft = {
      ...current.connection,
      models: current.connection.models.map(item => item.kind === kind ? { ...item, isDefault: false } : item),
    };
    await commit(draft, `已取消默认${kindLabel}，制作时仍可按需选择。`);
  };

  const setEdgeDefault = async (makeDefault: boolean) => {
    if (busy || kind !== "speech") return;
    setBusy(true); setNotice(null); setError("");
    try {
      const edgeCurrent = await startTrackedSettingsRead("service:edge-tts", () => agentApi.readFreeServiceSettings("edge-tts"), { force: true }).promise;
      if (!active.current) return;
      if (edgeCurrent.serviceId !== "edge-tts" || !edgeCurrent.enabled) {
        setNotice({ message: "免费配音已停用，请先在免费服务中启用。", failed: true });
        return;
      }
      loadVersion.current += 1;
      invalidateSettingsResources("model-connections", "services-directory", "service:edge-tts");
      await agentApi.saveFreeServiceSettings("edge-tts", {
        commandId: agentApi.newCommandId(),
        expectedRevision: edgeCurrent.revision,
        enabled: true,
        voice: edgeCurrent.voice,
        isDefault: makeDefault,
      });
      if (!active.current) return;
      await refreshSaved(makeDefault ? "默认模型已切换到 Edge 免费配音。" : "已取消默认配音模型，制作时仍可按需选择。");
    } catch (fault) {
      if (!active.current) return;
      if (fault instanceof AgentApiError && fault.payload.code === "STALE_REVISION") await load(true);
      setNotice({ message: fault instanceof AgentApiError ? fault.payload.message : "免费配音默认状态保存失败，请重试。", failed: true });
    } finally {
      if (active.current) setBusy(false);
    }
  };

  const removeModel = (connection: ProviderConnection, model: ConnectionModel) => {
    void commit({ ...connection, models: connection.models.filter(item => item.id !== model.id) },
      model.isDefault ? "已移除默认型号，其他型号和历史记录保留。" : "已移除型号，连接和历史记录保留。");
  };

  const changeThinking = async (level: ThinkingLevel | "default") => {
    if (!current) return;
    const draft = { ...current.connection, models: current.connection.models.map(item => item.id === current.model.id ? { ...item, thinkingLevel: level } : item) };
    await commit(draft, `推理档位已保存为“${level === "default" ? "跟随模型默认" : thinkingLabels[level]}”。`);
  };

  const syncDirectory = async (id: string) => {
    if (directories[id]?.loading) return;
    const request = {
      listing: directories[id]?.listing ?? null,
      entries: directories[id]?.entries ?? new Map<string, ProviderDirectoryModel>(),
      loading: true, error: "",
    };
    setDirectories(state => ({ ...state, [id]: request }));
    const finish = (next: DirectoryState) => {
      // 编辑连接或重读新版本后，原账户的在途目录不能写回。
      if (active.current) setDirectories(state => state[id] === request ? { ...state, [id]: next } : state);
    };
    try {
      const listing = await agentApi.listAvailableProviderModels(id);
      finish({ listing, entries: new Map(listing.models.map(entry => [entry.id, entry])), loading: false, error: "" });
    } catch (fault) {
      // 首次读取失败会卸载搜索框，仅在焦点仍留在该请求的搜索框时保留 Esc 路径。
      if (!request.listing && directoryRead.current?.request === request && document.activeElement === searchField.current) {
        connectionField.current?.focus({ preventScroll: true });
      }
      finish({ ...request, loading: false, error: fault instanceof AgentApiError ? fault.payload.message : "读取目录失败，请检查连接后重试。" });
    }
  };

  const revealDirectory = useCallback((focus: boolean) => {
    const panel = directoryPanel.current;
    if (!panel || editingRef.current) return;
    const field = searchField.current ?? connectionField.current;
    if (focus) field?.focus({ preventScroll: true });
    else if (document.activeElement !== field) return;

    // 设置页的滚动区域不含移动底栏，只需露出操作区和首行，不要求整个列表都可见。
    const viewport = panel.closest(".agent-settings-page")?.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const first = panel.querySelector(".agent-directory-choices > :first-child");
    const bottom = first?.getBoundingClientRect().bottom ?? bounds.bottom;
    if (bounds.top < (viewport?.top ?? 0) || bottom > (viewport?.bottom ?? window.innerHeight)) {
      panel.scrollIntoView?.({ block: "start" });
    }
  }, []);

  const showDirectory = (button: HTMLButtonElement, connection: ProviderConnection, read: boolean) => {
    const supported = providerAdapters[connection.protocol].supportedKinds;
    if (!supported.includes(kind)) switchKind(supported[0]!);
    if (!directoryOpen || connection.id !== pickConnection?.id) selectConnection(connection.id);
    directoryTrigger.current = button;
    setDirectoryOpen(true);
    if (read && !directories[connection.id]?.listing && !directories[connection.id]?.loading) void syncDirectory(connection.id);
    else if (directoryOpen && connection.id === pickConnection?.id) revealDirectory(true);
  };
  const directory = directoryOpen && pickConnection ? directories[pickConnection.id] : undefined;
  const listing = directory?.listing;
  const searching = Boolean(listing || directory?.loading);
  useLayoutEffect(() => {
    const id = pickConnection?.id;
    const finished = directoryRead.current?.id === id && !directory?.loading;
    directoryRead.current = directory?.loading && id !== undefined ? { id, request: directory } : null;
    if (visible && directoryOpen) revealDirectory(!finished);
  }, [visible, directoryOpen, pickConnection?.id, directory, revealDirectory]);

  const closeDirectory = () => {
    setDirectoryOpen(false);
    directoryTrigger.current?.focus();
  };

  const openEditor = (button: HTMLButtonElement, target: EditorSelection) => {
    // 固定打开表单时的版本，迟到的后台读取不能把旧草稿配上新 revision。
    loadVersion.current += 1;
    trigger.current = button; setNotice(null); setEditing(target);
  };

  const capability = current ? statuses.get(current.model.id)?.thinking : null;
  const kindLabel = kinds.find(item => item.id === kind)!.label;
  const poolName = kind === "text" ? "文本模型池" : `${kindLabel}池`;
  // A06：方向键/Home/End 在用途页签间移动并即时聚焦（roving tabindex）；鼠标点击行为不变。
  const tabRefs = useRef<Partial<Record<ConnectionModel["kind"], HTMLButtonElement | null>>>({});
  const onTabsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = kinds.findIndex(item => item.id === kind);
    const move = (delta: number) => {
      event.preventDefault();
      const next = kinds[(index + delta + kinds.length) % kinds.length]!;
      switchKind(next.id);
      tabRefs.current[next.id]?.focus();
    };
    if (event.key === "ArrowRight") move(1);
    else if (event.key === "ArrowLeft") move(-1);
    else if (event.key === "Home") { event.preventDefault(); switchKind(kinds[0]!.id); tabRefs.current[kinds[0]!.id]?.focus(); }
    else if (event.key === "End") { event.preventDefault(); const last = kinds[kinds.length - 1]!; switchKind(last.id); tabRefs.current[last.id]?.focus(); }
  };
  const actionsDisabled = busy || pending !== null || pendingRemove !== null || Boolean(error);
  const registered = new Map(pickConnection?.models.filter(model => model.kind === kind
    && (kind !== "text" || usesDirectoryAddress(pickConnection, model))).map(model => [model.modelId, model]));
  const query = modelSearch.trim().toLowerCase();
  const entries = listing && pickConnection ? listing.models.map(entry => {
    const model = registered.get(entry.id);
    const reason = directoryIssue(entry, kind, pickConnection) ?? (model ? reasonFor(pickConnection, model) : null);
    return { entry, model, reason };
  }) : [];
  const results = entries.filter(({ entry, model, reason }) => (showAll || !reason)
    && (!query || [entry.name, entry.id, model?.name].some(value => value?.toLowerCase().includes(query))));
  const configuredCount = pool.filter(({ connection, model }) => !reasonFor(connection, model)).length + (edgeSpeechEntry ? 1 : 0);
  const editConnection = (button: HTMLButtonElement, connection: ProviderConnection | null) =>
    openEditor(button, { mode: "connection", connectionId: connection?.id ?? null, modelId: null });
  const directoryButton = (connection: ProviderConnection) => {
    const expanded = directoryOpen && pickConnection?.id === connection.id;
    return <button type="button" className="agent-model-config-button" disabled={actionsDisabled || Boolean(connectionIssue(connection))}
      aria-expanded={expanded} aria-controls={expanded ? "model-directory" : undefined}
      onClick={event => showDirectory(event.currentTarget, connection, true)}>
      {directories[connection.id]?.listing ? "查看目录" : providerAdapters[connection.protocol].accountDirectory ? "读取目录" : "本地目录"}
    </button>;
  };

  const defaultBadge = <span className="agent-current-status"><Check aria-hidden="true" />默认</span>;
  const clearButton = kind !== "text" && <button type="button" className="agent-model-config-button agent-model-quiet" disabled={actionsDisabled}
    onClick={() => current ? void clearDefault() : void setEdgeDefault(false)}>取消默认</button>;
  const savedRow = (connection: ProviderConnection, model: ConnectionModel) => {
    const entry = directoryEntryFor(connection, model);
    const reason = reasonFor(connection, model);
    const needsConnectionEdit = connectionIssue(connection) !== null;
    const isDefault = current?.model === model;
    const textCapability = statuses.get(model.id)?.textCapability;
    const defaultIssue = model.kind === "text" && !model.isDefault && textCapability && !reason
      ? Object.values(textModelConfigIssues(model, textCapability))[0] : undefined;
    return <div key={isDefault ? kind : model.id} className="agent-model-row" role="group" aria-label={`${model.name} · ${connection.name}`}>
      <div>
        {isDefault ? <><h3 tabIndex={-1} ref={currentHeading}>{model.name}</h3>{defaultBadge}</> : <strong>{model.name}</strong>}
        <span>{connection.name}</span>
        {!model.name.includes(model.modelId) && <code>{model.modelId}</code>}
        {model.features.length > 0 && <p>{model.features.join(" · ")}</p>}
        {reason && <p className="agent-connection-unavailable">{reason}</p>}
        {defaultIssue && <p className="agent-connection-unavailable">{defaultIssue}请编辑后再设为默认。</p>}
        {listing && pickConnection?.id === connection.id && !entry && <p>未在本次目录中列出</p>}
        {directoryOpen && pickConnection?.id === connection.id && entry && !reason && !entry.kinds.includes(kind) && <p>目录未确认此用途</p>}
        {entry?.status === "retiring" && <p>厂商标记即将下线</p>}
        {kind === "text" && isDefault && (capability
          ? capability.levels.some(level => level !== "off")
            ? <label className="agent-current-reasoning">推理强度
              <select value={model.thinkingLevel ?? "default"} disabled={actionsDisabled} onChange={event => void changeThinking(event.target.value as ThinkingLevel | "default")}>
                <option value="default">跟随模型默认（{thinkingLabels[capability.defaultLevel]}）</option>
                {capability.levels.map(level => <option key={level} value={level}>{thinkingLabels[level]}</option>)}
                {model.thinkingLevel && model.thinkingLevel !== "default" && !capability.levels.includes(model.thinkingLevel) &&
                  <option value={model.thinkingLevel}>{thinkingLabels[model.thinkingLevel]}（已选）</option>}
              </select>
            </label>
            : <p className="agent-config-note">此型号原生不支持推理，按关闭执行。</p>
          : <p className="agent-config-note">{statuses.get(model.id)?.textExecution?.thinkingLevel === "off"
            ? "推理能力未核实，当前按关闭执行。" : "推理能力未核实，使用默认档位。"}</p>)}
      </div>
      <div className="agent-model-actions">
        {needsConnectionEdit
          ? <button type="button" className="agent-model-config-button" disabled={actionsDisabled} onClick={event => editConnection(event.currentTarget, connection)}>编辑连接</button>
          : model.isDefault ? clearButton : !reason && !defaultIssue && <button type="button" className="agent-model-config-button agent-model-default" disabled={actionsDisabled}
          aria-label={`将 ${model.name} 设为默认`} onClick={() => void setDefault(connection, model)}>设为默认</button>}
        {(!needsConnectionEdit || model.kind === "text") && <button type="button" className="agent-model-config-button" aria-label={`编辑型号 ${model.name}`} title="编辑或停用型号" disabled={actionsDisabled}
          onClick={event => openEditor(event.currentTarget, { mode: "model", connectionId: connection.id, modelId: model.id })}>编辑</button>}
        {!needsConnectionEdit && <button type="button" className="agent-model-config-button agent-model-quiet agent-model-remove" aria-label={`移出 ${model.name}`} disabled={actionsDisabled}
          onClick={event => {
            if (!model.isDefault) return removeModel(connection, model);
            trigger.current = event.currentTarget;
            setRemoving(model);
          }}>移出</button>}
      </div>
    </div>;
  };

  const directoryRow = (connection: ProviderConnection, { entry, model, reason }: typeof entries[number]) => {
    const name = entry.name || entry.id;
    const textCapability = kind === "text" ? entry.textCapability : undefined;
    const summary = recommendationSummary(textCapability?.recommendation);
    const budgetNote = textCapability ? textOutputBudgetNote(textCapability.recommendation, textCapability) : null;
    const needsConfig = !model && textCapability && reason && entry.status !== "retired" && !textCapability.unavailableReason;
    const add = async () => {
      const search = searchField.current;
      const draft = { ...connection, models: [...connection.models, directoryModel(entry, kind)] };
      if (await commit(draft, `${name} 已加入模型池，默认模型未更改。`) && search === searchField.current) search?.focus();
    };
    return <div key={entry.id} className="agent-model-row">
      <div>
        <strong>{name}</strong>
        {!name.includes(entry.id) && <code>{entry.id}</code>}
        {model && <span>已在池中</span>}
        {reason && <p className="agent-connection-unavailable">{reason}</p>}
        {!model && summary && <p>推荐 · {summary} tokens</p>}
        {!model && budgetNote && <p className="agent-connection-unavailable">{budgetNote}</p>}
        {!model && (hasCapacityConflict(textCapability?.contextWindow) || hasCapacityConflict(textCapability?.maxOutput))
          && <p>账户目录与本地规格的容量数值不同。</p>}
        {entry.status === "retiring" && <p>厂商标记即将下线</p>}
      </div>
      {!reason && !model && <div className="agent-model-actions">
        <button type="button" className="agent-model-config-button" disabled={actionsDisabled || directory?.loading}
          aria-label={`加入模型池 ${name}`} onClick={() => void add()}>加入模型池</button>
        <button type="button" className="agent-text-link" disabled={actionsDisabled || directory?.loading} aria-label={`加入并设为默认 ${name}`}
          onClick={() => void setDefault(connection, directoryModel(entry, kind))}>加入并设为默认</button>
      </div>}
      {needsConfig && <button type="button" className="agent-model-config-button" disabled={actionsDisabled || directory?.loading}
        aria-label={`配置型号 ${name}`} onClick={event => openEditor(event.currentTarget, { mode: "model", connectionId: connection.id, modelId: null, entry })}>配置型号</button>}
    </div>;
  };

  return <>
    <div className="agent-settings-tabs agent-model-tabs" role="tablist" aria-label="模型用途" onKeyDown={onTabsKeyDown}>
      {kinds.map(item => {
        const name = defaults.get(item.id)?.model.name ?? (item.id === "speech" && edge?.isDefault ? edge.name : null);
        return <button key={item.id} type="button" role="tab" aria-label={item.label} aria-selected={kind === item.id} id={`model-tab-${item.id}`}
          aria-describedby={settings ? `model-name-${item.id}` : undefined} aria-controls="model-panel" tabIndex={kind === item.id ? 0 : -1}
          ref={element => { tabRefs.current[item.id] = element; }} onClick={() => switchKind(item.id)}>
          {kind === item.id ? <motion.span layoutId="model-kind-tab-pill" className="agent-settings-tab-pill" transition={{ type: "spring", stiffness: 520, damping: 38 }} aria-hidden="true" /> : null}
          <span><item.icon aria-hidden="true" />{item.label}</span>
          {settings && <span className="agent-model-summary" id={`model-name-${item.id}`} title={name ?? undefined}>{name ?? "未设置"}</span>}
        </button>;
      })}
    </div>
    <div id="model-panel" role="tabpanel" aria-labelledby={`model-tab-${kind}`}>
      {error && <p role="alert" className="agent-settings-directory-error">{error}<button type="button" disabled={busy} onClick={() => void load(true)}>重新读取</button></p>}
      {!settings && !error && <p className="agent-settings-note" role="status">正在读取模型配置…</p>}
      {notice && <p role={notice.failed ? "alert" : "status"} className={notice.failed ? "agent-settings-directory-error" : "agent-settings-note"}>{notice.message}
        {pending && <button type="button" className="agent-model-config-button" disabled={busy} onClick={() => void commit(pending.body.connection, pending.note, pending.body)}>重试保存</button>}
        {pendingRemove && <button type="button" className="agent-model-config-button" disabled={busy} onClick={() => void commitRemoveConnection({ id: pendingRemove.body.connectionId, name: pendingRemove.name }, pendingRemove.body)}>重试移除</button>}
      </p>}
      {settings && <article className="agent-current-model" aria-labelledby="model-pool-title">
        <div className="agent-models-heading">
          <h2 id="model-pool-title">{poolName}</h2>
          <span className="agent-model-count">{pool.length + (edgeSpeechEntry ? 1 : 0)} 个已选 · {configuredCount} 个已配置{configuredCount > 0 ? "（未验证调用）" : ""}</span>
          <button type="button" className="agent-primary-button" disabled={actionsDisabled}
            aria-expanded={directoryOpen} aria-controls={directoryOpen ? "model-directory" : undefined}
            onClick={event => pickConnection ? showDirectory(event.currentTarget, pickConnection, false) : editConnection(event.currentTarget, null)}>
            <Plus aria-hidden="true" />添加模型
          </button>
        </div>
        {current ? savedRow(current.connection, current.model) : !edgeDefault && <div key={kind} className="agent-model-empty">
          <div><h3 tabIndex={-1} ref={currentHeading}>未设置默认模型</h3></div>
          {!pickConnection && !edgeSpeechEntry ? <p>请先添加或启用支持{kindLabel}的连接。</p>
            : kind !== "text" && <p>可以不设默认，制作时再选择已启用的型号。</p>}
        </div>}
        {removing && current?.model.id === removing.id && <div className="agent-inline-confirm" role="alert">
          <p>确定移除默认型号“{removing.name}”？移除后不会自动切换到其他型号。</p>
          <div className="agent-inline-actions">
            <button type="button" className="agent-model-config-button" disabled={actionsDisabled} autoFocus onClick={() => { setRemoving(null); trigger.current?.focus(); }}>保留</button>
            <button type="button" className="agent-model-config-button" disabled={actionsDisabled} onClick={() => removeModel(current.connection, removing)}>移除并暂不配置</button>
          </div>
        </div>}
        {edgeSpeechEntry && <div className="agent-model-row" role="group" aria-label={edgeSpeechEntry.name}>
          <div>
            {edgeDefault ? <><h3 tabIndex={-1} ref={currentHeading}>{edgeSpeechEntry.name}</h3>{defaultBadge}</>
              : <strong>{edgeSpeechEntry.name}</strong>}
            <span>免费服务</span>
            <p>默认音色 {edgeSpeechEntry.defaultVoiceId ?? "zh-CN-XiaoxiaoNeural"} · {edgeSpeechEntry.costSummary ?? "¥0.00 免费配音"} · 生成 MP3 与词级时间边界</p>
          </div>
          <div className="agent-model-actions">
            {edgeDefault ? clearButton
              : <button type="button" className="agent-model-config-button agent-model-default" disabled={actionsDisabled} onClick={() => void setEdgeDefault(true)}>设为默认</button>}
            {onPage && <button type="button" className="agent-model-config-button" onClick={() => onPage("services")}>
              {edgeDefault ? "配置默认音色" : "免费服务设置"}
            </button>}
          </div>
        </div>}
        {pool.filter(item => item !== current).map(({ connection, model }) => savedRow(connection, model))}
        {kind === "text" ? <p>{hasConfiguredDefault && "默认模型用于新的请求和方案。"}在对话中直接点名型号和任务，即可临时切换。</p>
          : hasConfiguredDefault && <p>新制作提案默认预选，可按次更换</p>}
      </article>}

      {directoryOpen && pickConnection && <section ref={directoryPanel} id="model-directory" className="agent-directory" aria-label={`${pickConnection.name} 型号目录`}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeDirectory(); } }}>
        <div className="agent-directory-filters agent-model-picker">
          <h3>{providerAdapters[pickConnection.protocol].accountDirectory ? "账户目录" : "本地适配目录"}</h3>
          <select aria-label="选择连接" ref={connectionField} value={pickConnection.id} disabled={actionsDisabled} onChange={event => selectConnection(event.target.value)}>
            {kindConnections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <button type="button" className="agent-model-config-button" disabled={directory?.loading || actionsDisabled} onClick={() => void syncDirectory(pickConnection.id)}>
            <RefreshCw aria-hidden="true" />{directory?.loading ? "读取中…" : directory?.error ? "重试读取目录" : listing ? "刷新目录" : "读取目录"}
          </button>
          {kind === "text" && <button type="button" className="agent-text-link" disabled={actionsDisabled}
            onClick={event => openEditor(event.currentTarget, { mode: "model", connectionId: pickConnection.id, modelId: null })}>手动添加文本型号</button>}
          <button type="button" className="agent-icon-button" aria-label="关闭目录" onClick={closeDirectory}><X aria-hidden="true" /></button>
        </div>
        {directory?.error && <p className="agent-field-error" role="alert">{directory.error}{listing && " 仍显示上次读取的目录。"}</p>}
        {searching && <>
          <div className="agent-directory-filters">
            <input type="search" aria-label="搜索型号" ref={searchField} value={modelSearch} onChange={event => setModelSearch(event.target.value)} placeholder="搜索型号名称或 ID" />
            <label><input type="checkbox" checked={showAll} onChange={event => setShowAll(event.target.checked)} />显示全部（含不可选）</label>
          </div>
          {listing && <p className="agent-config-note" role="status">
            命中 {results.length} 个 · 共 {entries.length} 个 · {new Date(listing.syncedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 读取{listing.hasMore && " · 厂商目录还有后续分页"}
          </p>}
          <div key={pickConnection.id} className="agent-directory-choices" aria-busy={directory?.loading}>
            {results.map(item => directoryRow(pickConnection, item))}
            {!results.length && <p className="agent-config-note" role="status">
              {directory?.loading ? "正在读取型号…" : query ? "没有匹配的型号，试试更短的名称或 ID。"
                : entries.length ? "没有适用于当前用途的型号，可显示全部查看原因。" : "暂无型号，请重新读取目录。"}
            </p>}
          </div>
          <p className="agent-config-note">{providerAdapters[pickConnection.protocol].accountDirectory
            ? "账户目录仅列出可见型号，实际权限以调用为准。"
            : "本地已适配型号，账户可用性尚未验证。"}</p>
        </>}
      </section>}
    </div>

    {settings && <section className="agent-model-connections" aria-labelledby="connections-title">
      <div className="agent-models-heading">
        <h2 id="connections-title" tabIndex={-1} ref={connectionsHeadingRef}>连接管理</h2>
        <button type="button" className="agent-model-config-button" disabled={actionsDisabled} onClick={event => editConnection(event.currentTarget, null)}><Plus aria-hidden="true" />添加连接</button>
      </div>
      {connections.length ? connections.map(connection => {
        const issue = connectionIssue(connection);
        const adapter = providerAdapters[connection.protocol];
        const protocolName = protocols[connection.protocol];
        return <div key={connection.id} role="group" aria-label={connection.name} className="agent-model-row">
          <div>
            <strong>{connection.name}</strong>
            {connection.name.trim().toLowerCase() !== protocolName.toLowerCase() && <span>{protocolName}</span>}
            {!issue && <span>{connection.protocol === "flow-browser" ? "已配置云端浏览器" : "凭据已保存"}</span>}
            <p>{kindNames(adapter.supportedKinds)} · {connection.models.length} 个已保存型号</p>
            {issue ? <p className="agent-connection-unavailable">{issue}</p> : null}
          </div>
          <div className="agent-model-actions">
            <button type="button" className="agent-model-config-button" disabled={actionsDisabled} onClick={event => editConnection(event.currentTarget, connection)}>编辑连接</button>
            {adapter.accountDirectory && <ConnectionTest key={settings.revision} connection={connection} disabled={actionsDisabled || Boolean(issue)} />}
            {directoryButton(connection)}
            <button type="button" className="agent-text-link" disabled={actionsDisabled} aria-label={`移除连接 ${connection.name}`} onClick={event => { removeConnectionTrigger.current = event.currentTarget; setRemovingConnection(connection); }}>移除连接</button>
          </div>
        </div>;
      }) : <div className="agent-settings-empty">
        <Cpu aria-hidden="true" /><h3>添加你的第一个模型连接</h3>
        <p>添加一次即可为多个用途选择型号。</p>
      </div>}
    </section>}
    {removingConnection && settings ? <div className="agent-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) { setRemovingConnection(null); removeConnectionTrigger.current?.focus(); } }}>
      <motion.div className="agent-modal agent-config-dialog" initial={{ scale: 0.975, y: 8 }} animate={{ scale: 1, y: 0 }} transition={{ type: "spring", stiffness: 520, damping: 38 }} role="dialog" aria-modal="true" aria-labelledby="remove-connection-title" tabIndex={-1} ref={removeDialogRef}
        onKeyDown={event => {
          if (event.key === "Escape" && !busy) {
            event.preventDefault();
            event.stopPropagation();
            setRemovingConnection(null);
            removeConnectionTrigger.current?.focus();
          }
        }}>
        <header className="agent-modal-header">
          <div><h3 id="remove-connection-title">移除连接「{removingConnection.name}」？</h3></div>
          <button type="button" className="agent-icon-button" aria-label="关闭移除确认" disabled={busy} onClick={() => { setRemovingConnection(null); removeConnectionTrigger.current?.focus(); }}><X aria-hidden="true" /></button>
        </header>
        <p className="agent-config-note">将移除该连接及其下已保存的 {removingConnection.models.length} 个型号与已保存凭据；不会影响历史作品与已生成素材。</p>
        <footer className="agent-modal-actions">
          <button type="button" className="agent-secondary-button" disabled={busy} onClick={() => { setRemovingConnection(null); removeConnectionTrigger.current?.focus(); }}>取消</button>
          <button type="button" className="agent-primary-button" disabled={busy} onClick={() => void commitRemoveConnection(removingConnection)}>{busy ? "移除中…" : "确认移除连接"}</button>
        </footer>
      </motion.div>
    </div> : null}
    {editing && settings ? <ConnectionEditor visible={visible} {...editing} directoryEntries={editing.connectionId ? directories[editing.connectionId]?.entries : undefined}
      onRemoveCurrent={current && editing.modelId === current.model.id ? () => { setEditing(null); trigger.current?.focus(); setRemoving(current.model); } : undefined}
      onRemoveConnection={editing.mode === "connection" && editing.connectionId ? (conn) => { setEditing(null); removeConnectionTrigger.current = trigger.current; setRemovingConnection(conn); } : undefined}
      settings={settings} onSaved={async id => {
        if (editing.mode === "connection") {
          setDirectories(state => {
            const next = { ...state };
            delete next[id];
            return next;
          });
          selectConnection(id);
          setDirectoryOpen(false);
        }
        await refreshSaved("配置已保存，未发起生成调用。");
        setEditing(null);
        if (trigger.current?.isConnected) trigger.current.focus();
        else if (searchField.current?.isConnected) searchField.current.focus();
        else currentHeading.current?.focus();
      }}
      onClose={shouldReload => { setEditing(null); trigger.current?.focus(); if (shouldReload || (loadedToken.current !== null && loadedToken.current !== getSettingsResourceGeneration("model-connections"))) void load(true); }} /> : null}
  </>;
}

// 连接编辑（含新建）与型号能力编辑：Key 共用一份，型号级字段按身份校验推理档位。
// 默认型号由面板主视图管理。
function ConnectionEditor({ visible, mode, connectionId, modelId, entry, directoryEntries, settings, onSaved, onClose, onRemoveCurrent, onRemoveConnection }: EditorSelection & {
  visible: boolean;
  directoryEntries: Map<string, ProviderDirectoryModel> | undefined;
  settings: ProviderConnectionSettings; onSaved: (id: string) => Promise<void>; onClose: (shouldReload: boolean) => void; onRemoveCurrent?: (() => void) | undefined; onRemoveConnection?: ((connection: ProviderConnection) => void) | undefined;
}) {
  const initialProtocol = settings.connections.some(item => item.protocol === "openai") ? "openai-chat-completions" : "openai";
  const blank = (): ProviderConnection => ({ id: `provider-${crypto.randomUUID()}`, name: "", protocol: initialProtocol, baseUrl: "", apiKey: null, credentialConfigured: false, enabled: true, models: [] });
  const [manualId] = useState(() => `model-${crypto.randomUUID()}`);
  const [connection, setConnection] = useState<ProviderConnection>(() => {
    const saved = settings.connections.find(item => item.id === connectionId);
    if (!saved) return blank();
    if (mode !== "model" || modelId !== null) return saved;
    return { ...saved, models: [...saved.models, { id: manualId, kind: "text", modelId: entry?.id ?? "", name: entry ? textModelName(entry.name, entry.id) : "", features: [],
      enabled: true, isDefault: false, contextWindowTokens: null, maxOutputTokens: null }] };
  });
  const [creating, setCreating] = useState(!connectionId);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState<SaveProviderConnection | null>(null);
  const [switchRequest, setSwitchRequest] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement | null>(null);
  const active = useRef(true);
  useEffect(() => { active.current = true; dialog.current?.querySelector<HTMLInputElement>("input")?.focus(); return () => { active.current = false; }; }, []);
  const model = mode === "model" ? connection.models.find(item => item.id === (modelId ?? manualId)) ?? null : null;
  const savedConnection = settings.connections.find(item => item.id === connection.id) ?? null;
  const dirty = savedConnection !== null && JSON.stringify(connection) !== JSON.stringify(savedConnection);
  const existing = mode === "connection" && (connection.protocol === "openai" || connection.protocol === "flow-browser")
    ? settings.connections.find(item => item.id !== connection.id && item.protocol === connection.protocol) : undefined;
  const creatingDirty = creating && (
    connection.name.trim() !== ""
    || (connection.baseUrl.trim() !== "" && !(existing && connection.baseUrl === "https://flow.google.com"))
    || (connection.apiKey !== null && connection.apiKey !== "")
    || (!existing && connection.protocol !== initialProtocol)
    || !connection.enabled
    || connection.models.length > 0
  );
  const hasUnsavedChanges = dirty || creatingDirty;
  const modelUnavailable = modelId ? settings.modelStatuses.find(item => item.modelEntryId === modelId)?.unavailableReason ?? null : null;
  const selectable = modelUnavailable === null;
  const textModel = model?.kind === "text" ? model : null;
  const savedModel = savedConnection?.models.find(item => item.id === modelId) ?? null;
  const identity = textModel ? normalizedTextIdentity(connection, textModel) : null;
  const identityKey = textIdentityKey(identity);
  const savedIdentity = savedConnection && savedModel ? normalizedTextIdentity(savedConnection, savedModel) : null;
  const sameIdentity = savedIdentity !== null && identityKey === textIdentityKey(savedIdentity);
  const executionAddress = identity && textModel && sameIdentity ? preserveTextBaseUrl(
    textModel.baseUrl ?? connection.baseUrl, identity.baseUrl, textModel.baseUrl ? savedModel?.baseUrl : savedConnection?.baseUrl,
  ) : identity?.baseUrl;
  const sameExecutionAddress = sameIdentity && executionAddress === (savedModel?.baseUrl ?? savedConnection?.baseUrl);
  const followsModelId = savedModel ? savedModel.name === savedModel.modelId
    : entry && (!entry.name.trim() || entry.name.trim() === entry.id.trim());
  const status = savedModel ? settings.modelStatuses.find(item => item.modelEntryId === savedModel.id) : undefined;
  const duplicate = identity && savedConnection?.models.find(item => item.kind === "text" && item.id !== model?.id
    && identityKey === textIdentityKey(normalizedTextIdentity(savedConnection, item)));
  const duplicateStatus = duplicate && executionAddress === (duplicate.baseUrl ?? savedConnection?.baseUrl)
    ? settings.modelStatuses.find(item => item.modelEntryId === duplicate.id) : undefined;
  const duplicateIssue = duplicate && !sameIdentity ? "此连接已登记相同接口地址和型号 ID 的文本型号。" : null;
  const directoryCapability = identity && textModel && executionAddress === identity.baseUrl && usesDirectoryAddress(connection, textModel)
    ? directoryEntries?.get(identity.modelId)?.textCapability : undefined;
  const lookup = useTextCapability(identity, directoryCapability ?? (sameExecutionAddress ? status?.textCapability : undefined) ?? duplicateStatus?.textCapability ?? null);
  const advanced = useRef<HTMLDetailsElement>(null);
  const nameEdited = useRef(false);
  const touchedCapacity = useRef(new Set<CapacityField>());
  const [adopted, setAdopted] = useState<Partial<ConnectionModel>>({});
  const withRecommendation = (draft: ConnectionModel, capability: TextModelCapability | null): ConnectionModel => {
    const result = { ...draft, ...adopted };
    if (!savedModel) for (const field of capacityFields) {
      if (!touchedCapacity.current.has(field) && adopted[field] === undefined) {
        result[field] = capability?.recommendation[field] ?? null;
      }
    }
    return result;
  };
  const configuredTextModel = textModel ? withRecommendation(textModel, lookup.capability) : null;
  const previousConfig = sameExecutionAddress && savedModel && (!textModel?.enabled || savedModel.enabled) ? savedModel : null;
  const change = (patch: Partial<ProviderConnection>) => { setConnection(value => ({ ...value, ...patch })); setPending(null); setNotice(""); };
  const changeModel = (patch: Partial<ConnectionModel>) => {
    if (!model) return;
    const next = { ...model, ...patch };
    if (textModel) {
      if (patch.name !== undefined) nameEdited.current = true;
      if (patch.modelId !== undefined && followsModelId && !nameEdited.current) {
        next.name = textModelName("", patch.modelId);
      }
      if (textIdentityKey(normalizedTextIdentity(connection, next)) !== lookup.key) setAdopted({});
      else if (Object.keys(adopted).some(field => Object.hasOwn(patch, field))) {
        setAdopted(Object.fromEntries(Object.entries(adopted).filter(([field]) => !Object.hasOwn(patch, field))));
      }
    }
    change({ models: connection.models.map(item => item.id === model.id ? next : item) });
  };
  const finishTextIdentity = () => {
    if (!duplicate && !lookup.capability && !lookup.failed) void lookup.load();
  };
  const switchTo = (id: string) => {
    const next = settings.connections.find(item => item.id === id);
    if (!next) return;
    setSwitchRequest(null); setNotice(""); setCreating(false);
    setConnection(next);
  };
  const requestSwitch = (id: string) => {
    if (id === connection.id && !creating) return;
    if (id === NEW_CONNECTION) {
      if (creating && !creatingDirty) return;
      if (hasUnsavedChanges) { setSwitchRequest(id); setNotice(""); return; }
      setCreating(true); setConnection(blank()); setNotice("");
      return;
    }
    if (hasUnsavedChanges) { setSwitchRequest(id); setNotice(""); return; }
    switchTo(id);
  };
  const close = () => { if (!busy) onClose(conflict); };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!visible) return;
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key === "Tab" && dialog.current && !dialog.current.contains(document.activeElement)) {
        const controls = editorControls(dialog.current);
        if (controls.length) {
          event.preventDefault();
          (event.shiftKey ? controls[controls.length - 1] : controls[0])?.focus();
        }
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown, true);
    return () => window.removeEventListener("keydown", handleWindowKeyDown, true);
  }, [visible]);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.stopPropagation(); close(); }
    if (event.key !== "Tab") return;
    const controls = editorControls(event.currentTarget);
    const first = controls[0], last = controls[controls.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first?.focus(); }
  };
  const submit = async () => {
    if (busy || conflict || existing || duplicateIssue) return;
    setBusy(true); setNotice("");
    try {
      let draft = connection;
      if (!pending && textModel) {
        if (!identity) {
          setNotice("请填写型号 ID 和有效的 HTTPS 接口地址，地址不能包含用户名、密码或查询参数。");
          return;
        }
        const shouldLookup = !sameExecutionAddress && !lookup.failed && !lookup.capability;
        const capability = shouldLookup ? await lookup.load() : lookup.capability;
        if (!active.current) return;
        if (shouldLookup && !capability) {
          setNotice("本地规格读取失败。可重试，或核对手填值后保存。");
          return;
        }
        const configured = withRecommendation(textModel, capability);
        const validation = textModelConfigIssues(configured, capability, previousConfig);
        if (Object.keys(validation).length > 0) {
          if (validation.contextWindowTokens || validation.maxOutputTokens) {
            if (advanced.current) advanced.current.open = true;
          }
          setNotice("请检查标出的型号设置。");
          return;
        }
        if (capability?.unavailableReason && configured.isDefault && !sameExecutionAddress && configured.enabled) {
          setNotice(capability.unavailableReason);
          return;
        }
        draft = { ...connection, models: connection.models.map(item => item.id === configured.id
          ? { ...configured, name: textModelName(configured.name, configured.modelId) } : item) };
      }
      const body = pending ?? { commandId: agentApi.newCommandId(), expectedRevision: settings.revision, connection: draft };
      invalidateSettingsResources("model-connections");
      dialog.current?.focus();
      try { await agentApi.saveProviderConnection(body); if (active.current) await onSaved(connection.id); }
      catch (fault) {
        if (!active.current) return;
        if (fault instanceof AgentApiError) { setPending(null); setConflict(fault.payload.code === "STALE_REVISION"); setNotice(fault.message); }
        else { setPending(body); setNotice("保存结果未知，请重试同一命令。"); }
      }
    } finally { if (active.current) setBusy(false); }
  };
  return <div className="agent-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}><motion.div className="agent-modal agent-config-dialog" initial={{ scale: 0.975, y: 8 }} animate={{ scale: 1, y: 0 }} transition={{ type: "spring", stiffness: 520, damping: 38 }} role="dialog" aria-modal="true" aria-labelledby="connection-editor-title" tabIndex={-1} ref={dialog} onKeyDown={keys}>
    <header className="agent-modal-header"><div><h3 id="connection-editor-title">{mode === "model" ? "配置型号" : creating ? "添加连接" : "连接配置"}</h3>
      {mode === "model" ? <p>{connection.protocol === "flow-browser" ? `${connection.name} · 云端浏览器` : `共用 ${connection.name} 的 Key`}</p>
        : <p>{connection.protocol === "flow-browser" ? "云端浏览器连接 · 无需 API Key" : "同一连接的型号共用 Key · 保存不发起调用"}</p>}</div>
      <button className="agent-icon-button" aria-label="关闭配置" disabled={busy} onClick={close}><X aria-hidden="true" /></button></header>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}><fieldset disabled={busy || conflict || pending !== null} className="agent-connection-fields">
      {mode === "model" && model ? <>
        {configuredTextModel ? <>
          <label className="agent-config-field">型号 ID<input required maxLength={200} value={model.modelId} onBlur={finishTextIdentity}
            aria-invalid={Boolean(duplicateIssue)} aria-describedby={duplicateIssue ? "text-model-duplicate" : undefined}
            onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); finishTextIdentity(); } }}
            onChange={event => changeModel({ modelId: event.target.value })} /></label>
          {duplicateIssue && <p id="text-model-duplicate" role="alert" className="agent-field-error">{duplicateIssue}</p>}
          <label className="agent-config-field">型号名称<input maxLength={100} placeholder={model.modelId || "可选，默认使用型号 ID"} value={model.name} onChange={event => changeModel({ name: event.target.value })} /></label>
          <TextModelFields model={configuredTextModel} previous={previousConfig} existing={savedModel !== null} execution={status?.textExecution ?? null}
            capability={lookup.capability} loading={lookup.loading} failed={lookup.failed} load={lookup.load} advanced={advanced}
            change={changeModel} adopt={setAdopted} touchCapacity={field => touchedCapacity.current.add(field)} />
        </> : <>
          <label className="agent-config-field">型号名称<input required maxLength={100} value={model.name} onChange={event => changeModel({ name: event.target.value })} /></label>
          <label className="agent-config-field">型号 ID<input required value={model.modelId} readOnly={modelId !== null} onChange={event => changeModel({ modelId: event.target.value })} /></label>
          {!selectable && <p className="agent-config-note">{modelUnavailable}，暂不能设为默认。</p>}
        </>}
        {connection.protocol !== "flow-browser" ? <label className="agent-config-field">此型号接口地址（可选）
          <input type="url" value={model.baseUrl ?? ""} placeholder={connection.baseUrl} onBlur={configuredTextModel ? finishTextIdentity : undefined}
            onChange={event => changeModel({ baseUrl: event.target.value || null })} />
        </label> : null}
        <label className="agent-config-field">特点与用途<textarea rows={2} value={model.features.join("\n")} onChange={event => changeModel({ features: event.target.value.split("\n") })} placeholder="例如：适合长文、支持工具调用" /></label>
        <label className="agent-config-check"><input type="checkbox" checked={model.enabled} onChange={event => changeModel({ enabled: event.target.checked })} />启用此型号</label>
      </> : <>
        <label className="agent-config-field">使用连接<select value={creating ? NEW_CONNECTION : connection.id} onChange={event => requestSwitch(event.target.value)}>
          {settings.connections.map(item => <option key={item.id} value={item.id}>{item.name}{item.enabled ? "" : "（已停用）"}</option>)}
          <option value={NEW_CONNECTION}>新建连接…</option>
        </select></label>
        <label className="agent-config-field">连接名称<input required maxLength={100} value={connection.name} onChange={event => change({ name: event.target.value })} placeholder="例如：通义千问、我的中转服务" /></label>
        <label className="agent-config-field">接口协议<select value={connection.protocol} onChange={event => {
          const nextProtocol = event.target.value as ProviderConnection["protocol"];
          change({
            protocol: nextProtocol,
            ...(nextProtocol === "colab" && !isValidProtocolBaseUrl("colab", connection.baseUrl) ? { baseUrl: "https://colab.research.google.com" } : {}),
            ...(nextProtocol === "flow-browser" ? {
              apiKey: null,
              ...(!isValidProtocolBaseUrl("flow-browser", connection.baseUrl) ? { baseUrl: "https://flow.google.com" } : {}),
            } : {}),
          });
        }}>{(Object.keys(providerAdapters) as ProviderConnection["protocol"][]).map(id => <option key={id} value={id}>{protocols[id]}</option>)}</select></label>
        {existing && <p className="agent-config-summary" role="status">
          已有连接“{existing.name}”，请在原连接中更改设置。
          <button type="button" className="agent-text-link" onClick={() => requestSwitch(existing.id)}>编辑已有连接</button>
        </p>}
        <label className="agent-config-field">接口地址<input required type="url" value={connection.baseUrl} onChange={event => change({ baseUrl: event.target.value })} placeholder={connection.protocol === "openai" ? "https://api.openai.com/v1" : connection.protocol === "ark" ? "https://ark.cn-beijing.volces.com/api/v3" : connection.protocol === "minimax" ? "https://api.minimax.cn" : connection.protocol === "wan" ? "https://ws.cn-beijing.maas.aliyuncs.com" : connection.protocol === "colab" ? "https://colab.research.google.com" : connection.protocol === "flow-browser" ? "https://flow.google.com" : "https://供应商地址"} /></label>
        {connection.protocol === "flow-browser"
          ? <p className="agent-config-note">Google Flow 通过云端浏览器服务驱动，无需也不接受 API Key；提交前按官方网页实时核价，视频积分与音乐积分独立核算。</p>
          : <label className="agent-config-field">API Key<input type="text" value={connection.apiKey ?? ""} onChange={event => change({ apiKey: event.target.value || null })} autoComplete="off" spellCheck={false} placeholder={connection.credentialConfigured ? "已保存，不回显；留空保持不变" : connection.protocol === "colab" ? "填写 Hugging Face Read Token（hf_...），或填 host 复用宿主机凭据" : "填写一次，所有已选型号共用"} /></label>}
        {connection.protocol === "colab" ? <p className="agent-config-note">Google Colab 原生通道按实例时长消耗计算单元（CU），与厂商 API 视频型号共存，不产生人民币 API 扣费。</p> : null}
        {connection.protocol === "openai" ? <p className="agent-config-note">OpenAI 连接承载文本、图片和配音，三类共用这一份 Key。</p> : null}
        {!creating && connection.credentialConfigured && providerAdapters[connection.protocol].accountDirectory &&
          <ConnectionTest key={`${connection.id}-${dirty}`} connection={connection} disabled={dirty} />}
        <label className="agent-config-check"><input type="checkbox" checked={connection.enabled} onChange={event => change({ enabled: event.target.checked })} />启用此连接</label>
        {connection.models.length ? <p className="agent-config-note">关联 {connection.models.length} 个型号。修改影响后续调用，已开始的制作保留原版本。</p> : null}
      </>}
    </fieldset>
    {notice ? <p role="alert" className="agent-field-error">{notice}</p> : null}
    {switchRequest ? <p role="status" className="agent-config-note">当前连接有未保存的更改。先保存当前编辑，或放弃后切换。
      <button type="button" disabled={busy || conflict || pending !== null} onClick={() => { if (switchRequest === NEW_CONNECTION) { setCreating(true); setConnection(blank()); } else switchTo(switchRequest); setSwitchRequest(null); }}>放弃更改并切换</button>
      <button type="button" disabled={busy || conflict || pending !== null} onClick={() => setSwitchRequest(null)}>继续编辑</button>
    </p> : null}
    {conflict ? <p className="agent-config-note">输入已保留。关闭面板会重新读取配置，再编辑即可，避免覆盖其他页面的改动。</p> : null}
    <footer className="agent-modal-actions">
      {onRemoveCurrent && <button type="button" className="agent-text-link" disabled={busy || conflict || pending !== null} onClick={onRemoveCurrent}>移除当前型号</button>}
      {mode === "connection" && !creating && savedConnection && onRemoveConnection && <button type="button" className="agent-text-link" disabled={busy || conflict || pending !== null} onClick={() => onRemoveConnection(savedConnection)}>移除此连接</button>}
      <button type="button" className="agent-secondary-button" disabled={busy} onClick={close}>取消</button><button type="submit" className="agent-primary-button" disabled={busy || conflict || Boolean(existing || duplicateIssue)}>{busy ? "保存中…" : pending ? "重试保存" : "保存"}</button></footer>
    </form>
  </motion.div></div>;
}
