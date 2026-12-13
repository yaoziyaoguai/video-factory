import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactHead, ArtifactRevision, EditCommand, EditDecision, EditJob, Run, Work } from "../../shared/agent/generated/contracts.js";
import { describeEditFinishedVersion } from "../../shared/agent/edit-presentation.js";
import { agentApi, AgentApiError } from "./api.js";
import { agentStorageKey } from "./draft-uploads.js";

export type EditActionPayload<T = EditCommand> = T extends EditCommand ? Omit<T, "commandId" | "expectedRevision"> : never;

export interface EditReturnOrigin {
  chatDrawerWasOpen: boolean;
  chatScrollTop: number;
  triggerJobId: string;
}

export interface ActiveEditTarget {
  conversationId: string;
  workId: string;
  jobId: string;
  /** null 表示跟随当前最新选段修订；数字表示固定查看历史 decision.revision。 */
  decisionRevision: number | null;
  /** 进入时直接展开并聚焦核对区（不自动确认剪辑）。 */
  focusConfirm?: boolean;
  /** 进入时定位到首个未核事项或问题。 */
  focusIssue?: boolean;
  /** 进入时聚焦到「继续修改」可执行调整区（不自动派生或渲染）。 */
  focusModify?: boolean;
  /** 手机或对话进入时记录返回上下文，退出时恢复滚动、焦点与抽屉，不清空草稿。 */
  returnOrigin?: EditReturnOrigin;
}

export interface EditTaskEntry {
  jobId: string;
  workId: string;
  workTitle: string;
  versionTag?: string;
  label: string;
  actionLabel: string;
  state: EditJob["state"];
}

export interface EditSession {
  conversationId: string | null;
  jobs: EditJob[];
  loading: boolean;
  listError: string;
  activeTarget: ActiveEditTarget | null;
  activeJob: EditJob | null;
  /** 当前展示的 decision（可能是历史只读版，也可能是当前版）。 */
  activeDecision: EditDecision | null;
  viewingHistorical: boolean;
  readingVersion: boolean;
  versionError: string;
  busyJobId: string | null;
  commandErrorByJob: Record<string, string>;
  commandErrorCodeByJob: Record<string, string>;
  statusLabel: string;
  taskEntries: EditTaskEntry[];
  refresh: () => void;
  openJob: (
    jobId: string,
    options?: {
      workId?: string;
      decisionRevision?: number | null;
      focusConfirm?: boolean;
      focusIssue?: boolean;
      focusModify?: boolean;
      returnOrigin?: EditReturnOrigin;
    },
  ) => void;
  closeJob: () => EditReturnOrigin | undefined;
  selectDecisionRevision: (job: EditJob, revisionNumber: number) => Promise<void>;
  submitCommand: (job: EditJob, action: EditActionPayload) => Promise<EditJob | null>;
  clearCommandError: (jobId: string) => void;
}

interface PersistedEditTarget {
  workId: string;
  jobId: string;
  decisionRevision: number | null;
}

function editTargetStorageKey(conversationId: string, storageOwner?: string): string {
  return agentStorageKey("edit-target", conversationId, storageOwner);
}

function loadPersistedEditTarget(conversationId: string, storageOwner?: string): PersistedEditTarget | null {
  try {
    const raw = window.localStorage.getItem(editTargetStorageKey(conversationId, storageOwner));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedEditTarget>;
    if (typeof parsed.jobId !== "string" || typeof parsed.workId !== "string") return null;
    const rev = parsed.decisionRevision;
    const decisionRevision = typeof rev === "number" && Number.isInteger(rev) && rev >= 1 ? rev : null;
    return { workId: parsed.workId, jobId: parsed.jobId, decisionRevision };
  } catch {
    return null;
  }
}

function savePersistedEditTarget(conversationId: string, target: PersistedEditTarget | null, storageOwner?: string): void {
  try {
    const key = editTargetStorageKey(conversationId, storageOwner);
    if (!target) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(target));
  } catch {
    // 存储不可用时仅在内存保持选中态。
  }
}

export function useEditSession(options: {
  conversationId: string | null;
  enabled: boolean;
  revisionKey: string;
  works?: readonly Work[];
  runs?: readonly Run[];
  artifacts?: readonly ArtifactHead[];
  revisions?: Readonly<Record<string, ArtifactRevision>>;
  storageOwner?: string | undefined;
  persistTarget?: boolean;
  deepLinkJobId?: string | null;
  deepLinkRevision?: number | null;
  onStatus?: ((status: { conversation: string; label: string }) => void) | undefined;
}): EditSession {
  const {
    conversationId,
    enabled,
    revisionKey,
    works = [],
    runs = [],
    artifacts = [],
    revisions = {},
    storageOwner,
    persistTarget = true,
    deepLinkJobId = null,
    deepLinkRevision = null,
    onStatus,
  } = options;

  const [state, setState] = useState<{
    conversationId: string | null;
    jobs: EditJob[];
    loaded: boolean;
    error: string;
  }>({ conversationId, jobs: [], loaded: false, error: "" });
  const [reload, setReload] = useState(0);
  const [activeTarget, setActiveTarget] = useState<ActiveEditTarget | null>(null);
  const [historical, setHistorical] = useState<{ key: string; decision: EditDecision } | null>(null);
  const [readingVersion, setReadingVersion] = useState(false);
  const [versionError, setVersionError] = useState("");
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [commandErrorByJob, setCommandErrorByJob] = useState<Record<string, string>>({});
  const [commandErrorCodeByJob, setCommandErrorCodeByJob] = useState<Record<string, string>>({});

  const mountedRef = useRef(true);
  const conversationRef = useRef(conversationId);
  conversationRef.current = conversationId;
  const versionReqRef = useRef(0);
  const activeTargetRef = useRef<ActiveEditTarget | null>(activeTarget);
  activeTargetRef.current = activeTarget;
  const inFlightCommands = useRef(new Set<string>());
  const pendingCommands = useRef(new Map<string, { body: string; id: string; expectedRevision: number }>());
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // 切换会话时取消旧版本请求、清空旧勾选与状态，并在需要时按深链接/本地存储恢复。
  useEffect(() => {
    versionReqRef.current++;
    setHistorical(null);
    setReadingVersion(false);
    setVersionError("");
    setBusyJobId(null);
    setCommandErrorByJob({});
    setCommandErrorCodeByJob({});
    pendingCommands.current.clear();
    inFlightCommands.current.clear();

    if (!conversationId) {
      setActiveTarget(null);
      setState({ conversationId: null, jobs: [], loaded: false, error: "" });
      return;
    }

    setState(current => current.conversationId === conversationId
      ? current
      : { conversationId, jobs: [], loaded: false, error: "" });

    if (deepLinkJobId) {
      setActiveTarget({
        conversationId,
        workId: "",
        jobId: deepLinkJobId,
        decisionRevision: deepLinkRevision && deepLinkRevision >= 1 ? deepLinkRevision : null,
      });
    } else if (persistTarget) {
      const restored = loadPersistedEditTarget(conversationId, storageOwner);
      setActiveTarget(restored ? { conversationId, ...restored } : null);
    } else {
      setActiveTarget(null);
    }
  }, [conversationId, storageOwner, persistTarget, deepLinkJobId, deepLinkRevision]);

  const refresh = useCallback(() => setReload(n => n + 1), []);

  // 单一 listEdits 拉取与轮询：只查一次任务列表，摘要与审片主体共用。
  useEffect(() => {
    if (!conversationId || !enabled) {
      if (conversationId) {
        setState({ conversationId, jobs: [], loaded: false, error: "" });
        onStatusRef.current?.({ conversation: conversationId, label: "" });
      }
      return;
    }

    const controller = new AbortController();
    let timer: number | undefined;
    const targetConversation = conversationId;

    const load = async () => {
      try {
        const { items } = await agentApi.listEdits(targetConversation, controller.signal);
        if (controller.signal.aborted || !mountedRef.current || conversationRef.current !== targetConversation) return;
        setState({ conversationId: targetConversation, jobs: items, loaded: true, error: "" });
        const working = items.find(job => job.state === "running" || job.state === "queued");
        const label = working
          ? (working.state === "queued" ? "分析排队中" : working.stage) + "，可继续聊天"
          : items.some(job => job.state === "ready") ? "选段等待确认" : "";
        onStatusRef.current?.({ conversation: targetConversation, label });
        if (
          items.some(item => item.state === "running" || item.state === "queued")
          && document.visibilityState !== "hidden"
        ) {
          timer = window.setTimeout(() => { void load(); }, 1500);
        }
      } catch (failure) {
        if (controller.signal.aborted || !mountedRef.current || conversationRef.current !== targetConversation) return;
        setState(current => ({
          conversationId: targetConversation,
          jobs: current.conversationId === targetConversation ? current.jobs : [],
          loaded: true,
          error: failure instanceof Error ? failure.message : "剪辑进度读取失败",
        }));
        onStatusRef.current?.({ conversation: targetConversation, label: "剪辑进度未同步" });
      }
    };

    void load();
    const onFocusOrVisible = () => {
      if (document.visibilityState === "hidden") return;
      refresh();
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [conversationId, enabled, revisionKey, reload, refresh]);

  const jobs = state.conversationId === conversationId ? state.jobs : [];
  const listError = state.conversationId === conversationId ? state.error : "";
  const loading = Boolean(conversationId && enabled && (state.conversationId !== conversationId || !state.loaded));

  // 刷新或深链接恢复后，按已加载任务列表校验匹配关系；任务不存在时自动清理，不滞留坏引用。
  useEffect(() => {
    if (!enabled || !conversationId || !state.loaded || state.conversationId !== conversationId) return;
    if (!activeTarget || activeTarget.conversationId !== conversationId) return;
    const matched = jobs.find(job => job.id === activeTarget.jobId);
    if (!matched) {
      setActiveTarget(null);
      if (persistTarget) savePersistedEditTarget(conversationId, null, storageOwner);
      return;
    }
    if (activeTarget.workId !== matched.workId) {
      setActiveTarget(current => current && current.jobId === matched.id
        ? { ...current, workId: matched.workId }
        : current);
    }
  }, [conversationId, state.loaded, state.conversationId, jobs, activeTarget, persistTarget, storageOwner]);

  // 持久化当前审片选中态，供刷新恢复。
  useEffect(() => {
    if (!persistTarget || !conversationId) return;
    if (activeTarget && activeTarget.conversationId === conversationId && activeTarget.workId) {
      savePersistedEditTarget(
        conversationId,
        { workId: activeTarget.workId, jobId: activeTarget.jobId, decisionRevision: activeTarget.decisionRevision },
        storageOwner,
      );
    } else if (!activeTarget) {
      savePersistedEditTarget(conversationId, null, storageOwner);
    }
  }, [persistTarget, conversationId, activeTarget, storageOwner]);

  const activeJob = useMemo(() => {
    if (!activeTarget || activeTarget.conversationId !== conversationId) return null;
    return jobs.find(job => job.id === activeTarget.jobId) ?? null;
  }, [activeTarget, conversationId, jobs]);

  const historicalKey = activeTarget && activeTarget.decisionRevision !== null
    ? `${activeTarget.conversationId}:${activeTarget.jobId}:${activeTarget.decisionRevision}`
    : null;

  // 若选中的是历史版本且尚未读取（含刷新/深链接恢复），按准确 revision 补读一次。
  useEffect(() => {
    if (!conversationId || !activeTarget || activeTarget.conversationId !== conversationId) return;
    if (activeTarget.decisionRevision === null || !activeJob) return;
    if (activeJob.decision?.revision === activeTarget.decisionRevision) {
      setHistorical(null);
      setVersionError("");
      setReadingVersion(false);
      return;
    }
    const key = `${conversationId}:${activeTarget.jobId}:${activeTarget.decisionRevision}`;
    if (historical?.key === key) return;
    const req = ++versionReqRef.current;
    setReadingVersion(true);
    setVersionError("");
    void agentApi.readEdit(conversationId, activeTarget.jobId, activeTarget.decisionRevision).then(
      snapshot => {
        if (!mountedRef.current || req !== versionReqRef.current || conversationRef.current !== conversationId) return;
        if (snapshot.decision) {
          setHistorical({ key, decision: snapshot.decision });
        } else {
          setVersionError("未找到该历史版本的选段快照。");
        }
      },
      error => {
        if (!mountedRef.current || req !== versionReqRef.current || conversationRef.current !== conversationId) return;
        setVersionError(error instanceof Error ? error.message : "读取历史版本失败");
      },
    ).finally(() => {
      if (mountedRef.current && req === versionReqRef.current) setReadingVersion(false);
    });
  }, [conversationId, activeTarget, activeJob, historical?.key]);

  const activeDecision = useMemo(() => {
    if (!activeJob) return null;
    if (activeTarget?.decisionRevision != null && activeTarget.decisionRevision !== activeJob.decision?.revision) {
      return historicalKey && historical?.key === historicalKey ? historical.decision : null;
    }
    return activeJob.decision ?? null;
  }, [activeJob, activeTarget?.decisionRevision, historical, historicalKey]);

  const viewingHistorical = Boolean(
    activeJob
      && activeTarget?.decisionRevision != null
      && activeJob.decision
      && activeTarget.decisionRevision !== activeJob.decision.revision,
  );

  const openJob: EditSession["openJob"] = useCallback((jobId, opts) => {
    if (!conversationId) return;
    const job = jobs.find(item => item.id === jobId);
    const workId = opts?.workId ?? job?.workId ?? "";
    const nextRevision = opts?.decisionRevision ?? null;
    versionReqRef.current++;
    setVersionError("");
    setReadingVersion(false);
    if (nextRevision === null) setHistorical(null);
    setActiveTarget(current => {
      const existingOrigin = current && current.conversationId === conversationId ? current.returnOrigin : undefined;
      // 已在审片视图内跳转任务/版本时保留进入审片前的返回上下文，仅在退出审片时清空。
      const nextOrigin = existingOrigin ?? opts?.returnOrigin;
      return {
        conversationId,
        workId,
        jobId,
        decisionRevision: nextRevision,
        ...(opts?.focusConfirm ? { focusConfirm: true } : {}),
        ...(opts?.focusIssue ? { focusIssue: true } : {}),
        ...(opts?.focusModify ? { focusModify: true } : {}),
        ...(nextOrigin ? { returnOrigin: nextOrigin } : {}),
      };
    });
  }, [conversationId, jobs]);

  const closeJob = useCallback(() => {
    const origin = activeTargetRef.current?.returnOrigin;
    versionReqRef.current++;
    setReadingVersion(false);
    setVersionError("");
    setHistorical(null);
    setActiveTarget(null);
    if (persistTarget && conversationRef.current) {
      savePersistedEditTarget(conversationRef.current, null, storageOwner);
    }
    return origin;
  }, [persistTarget, storageOwner]);

  const selectDecisionRevision = useCallback(async (job: EditJob, revisionNumber: number) => {
    if (!conversationId) return;
    const req = ++versionReqRef.current;
    setVersionError("");
    if (job.decision?.revision === revisionNumber) {
      setHistorical(null);
      setReadingVersion(false);
      setActiveTarget(current => current && current.jobId === job.id
        ? { ...current, decisionRevision: null, focusConfirm: false, focusIssue: false }
        : { conversationId, workId: job.workId, jobId: job.id, decisionRevision: null });
      return;
    }
    setActiveTarget(current => current && current.jobId === job.id
      ? { ...current, decisionRevision: revisionNumber, focusConfirm: false, focusIssue: false }
      : { conversationId, workId: job.workId, jobId: job.id, decisionRevision: revisionNumber });
    setReadingVersion(true);
    try {
      const snapshot = await agentApi.readEdit(conversationId, job.id, revisionNumber);
      if (!mountedRef.current || req !== versionReqRef.current || conversationRef.current !== conversationId) return;
      if (snapshot.decision) {
        setHistorical({ key: `${conversationId}:${job.id}:${revisionNumber}`, decision: snapshot.decision });
      } else {
        setVersionError("未找到该历史版本的选段内容。");
      }
    } catch (error) {
      if (!mountedRef.current || req !== versionReqRef.current || conversationRef.current !== conversationId) return;
      setVersionError(error instanceof Error ? error.message : "读取历史版本失败");
    } finally {
      if (mountedRef.current && req === versionReqRef.current) setReadingVersion(false);
    }
  }, [conversationId]);

  const submitCommand = useCallback(async (job: EditJob, action: EditActionPayload): Promise<EditJob | null> => {
    const cid = conversationRef.current;
    if (!cid || inFlightCommands.current.has(job.id)) return null;
    const serialized = JSON.stringify(action);
    const existing = pendingCommands.current.get(job.id);
    const entry = existing && existing.body === serialized
      ? existing
      : { body: serialized, id: agentApi.newCommandId(), expectedRevision: job.revision };
    pendingCommands.current.set(job.id, entry);
    inFlightCommands.current.add(job.id);
    setBusyJobId(job.id);
    setCommandErrorByJob(current => {
      if (!(job.id in current)) return current;
      const next = { ...current };
      delete next[job.id];
      return next;
    });
    setCommandErrorCodeByJob(current => {
      if (!(job.id in current)) return current;
      const next = { ...current };
      delete next[job.id];
      return next;
    });

    try {
      const result = await agentApi.changeEdit(cid, job.id, {
        ...action,
        commandId: entry.id,
        expectedRevision: entry.expectedRevision,
      } as EditCommand);
      pendingCommands.current.delete(job.id);
      if (!mountedRef.current || conversationRef.current !== cid) return null;
      // 立即更新本地匹配任务，并触发一次统一刷新同步工作台状态。
      setState(current => {
        if (current.conversationId !== cid) return current;
        const exists = current.jobs.some(item => item.id === result.id);
        return {
          ...current,
          jobs: exists
            ? current.jobs.map(item => (item.id === result.id ? result : item))
            : [result, ...current.jobs],
        };
      });
      if (action.action === "derive" && result.id !== job.id) {
        // 派生新草稿后直接切换到新草稿，旧任务与历史快照保持原样不变。
        versionReqRef.current++;
        setHistorical(null);
        setVersionError("");
        setReadingVersion(false);
        setActiveTarget({
          conversationId: cid,
          workId: result.workId,
          jobId: result.id,
          decisionRevision: null,
        });
      }
      refresh();
      return result;
    } catch (failure) {
      if (failure instanceof AgentApiError && failure.payload.status < 500) {
        pendingCommands.current.delete(job.id);
      }
      if (mountedRef.current && conversationRef.current === cid) {
        setCommandErrorByJob(current => ({
          ...current,
          [job.id]: failure instanceof Error ? failure.message : "保存失败，请重试。",
        }));
        if (failure instanceof AgentApiError && failure.payload.code) {
          setCommandErrorCodeByJob(current => ({
            ...current,
            [job.id]: failure.payload.code,
          }));
        }
      }
      return null;
    } finally {
      inFlightCommands.current.delete(job.id);
      if (mountedRef.current) {
        setBusyJobId(current => (current === job.id ? null : current));
      }
    }
  }, [refresh]);

  const clearCommandError = useCallback((jobId: string) => {
    setCommandErrorByJob(current => {
      if (!(jobId in current)) return current;
      const next = { ...current };
      delete next[jobId];
      return next;
    });
    setCommandErrorCodeByJob(current => {
      if (!(jobId in current)) return current;
      const next = { ...current };
      delete next[jobId];
      return next;
    });
  }, []);

  const taskEntries = useMemo<EditTaskEntry[]>(() => {
    const entries: EditTaskEntry[] = [];
    for (const job of jobs) {
      const workTitle = works.find(work => work.id === job.workId)?.title ?? (job.mode === "speech" ? "口播剪辑" : "实拍选段");
      const boundRun = job.runId ? runs.find(run => run.id === job.runId) : undefined;
      if (job.state === "queued" || job.state === "running") {
        entries.push({
          jobId: job.id,
          workId: job.workId,
          workTitle,
          label: `${workTitle} · ${job.state === "queued" ? "分析排队中" : job.stage}`,
          actionLabel: "查看进度",
          state: job.state,
        });
      } else if (job.state === "ready") {
        entries.push({
          jobId: job.id,
          workId: job.workId,
          workTitle,
          label: `${workTitle} · 选段等待确认`,
          actionLabel: "查看选段",
          state: job.state,
        });
      } else if (job.state === "submitted" && boundRun?.state === "succeeded") {
        const info = describeEditFinishedVersion(job, boundRun, works, artifacts, revisions, jobs);
        const tag = info.versionTag;
        entries.push({
          jobId: job.id,
          workId: job.workId,
          workTitle,
          ...(tag ? { versionTag: tag } : {}),
          label: tag ? `${workTitle} · ${tag} · 成片已就绪` : `${workTitle} · 成片已就绪`,
          actionLabel: tag ? `播放成片 · ${tag}` : "播放成片",
          state: job.state,
        });
      }
    }
    return entries;
  }, [jobs, works, runs, artifacts, revisions]);

  const statusLabel = useMemo(() => {
    if (listError) return "剪辑进度未同步";
    const working = jobs.find(job => job.state === "running" || job.state === "queued");
    if (working) return (working.state === "queued" ? "分析排队中" : working.stage) + "，可继续聊天";
    if (jobs.some(job => job.state === "ready")) return "选段等待确认";
    return "";
  }, [jobs, listError]);

  return {
    conversationId,
    jobs,
    loading,
    listError,
    activeTarget: activeTarget?.conversationId === conversationId ? activeTarget : null,
    activeJob,
    activeDecision,
    viewingHistorical,
    readingVersion,
    versionError,
    busyJobId,
    commandErrorByJob,
    commandErrorCodeByJob,
    statusLabel,
    taskEntries,
    refresh,
    openJob,
    closeJob,
    selectDecisionRevision,
    submitCommand,
    clearCommandError,
  };
}
