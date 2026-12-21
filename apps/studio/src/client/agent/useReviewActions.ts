import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type {
  ArtifactHead,
  ArtifactRevision,
  EditJob,
  MaterialBatch,
  Message,
  MessageInput,
  Proposal,
  RequestProgress,
  RequestReceipt,
  ReviewConfirmation,
  ReviewGroup,
  Run,
  Work,
} from "../../shared/agent/generated/contracts.js";
import type { AdoptPreview, ReviewAction, ReviewEntry } from "./WorkStagePanel.js";
import { agentApi, AgentApiError, messageInput, type BusinessEvent } from "./api.js";
import { MATERIAL_DEFAULT_TITLES, MATERIAL_UNITS } from "./material-labels.js";
import { proposalRuntimeMeta } from "./proposal-state.js";
import {
  continueStorageKey,
  isContinueStorageEvent,
  matchesContinueTarget,
  readStoredContinueCommand,
  removeStoredContinueCommandIfMatches,
  writeStoredContinueCommand,
  type ContinueReconciliationState,
  type ContinueReviewTarget,
  type StoredContinueCommand,
} from "./review-continue.js";
import type { TurnClientTimingTracker } from "./turn-timing.js";
import { agentStorageKey } from "./workspace-state.js";

export interface UseReviewActionsOptions {
  conversationId: string | null;
  viewConversationId: string;
  storageOwner: string | undefined;
  works: readonly Work[];
  proposals: readonly Proposal[];
  activeRuns: readonly Run[];
  requestMessages: readonly Message[];
  messages: readonly Message[];
  activeRequestId: string | null;
  requestProgress: RequestProgress | null;
  terminalRequestIds: ReadonlySet<string>;
  editJobsRef: MutableRefObject<readonly EditJob[]>;
  activeIdRef: MutableRefObject<string | null>;
  sendingRef: MutableRefObject<Set<string>>;
  materialAdoptDisabled: boolean;
  timingTracker: TurnClientTimingTracker;
  onBindSubmittedTurnTiming: (commandId: string, convId: string, receipt: RequestReceipt) => void;
  onReadEventEntity: (id: string, event: Pick<BusinessEvent, "kind" | "entityId">) => Promise<number | undefined>;
  onRefreshSnapshot: (id: string) => Promise<boolean>;
  onSetActionError: (message: string) => void;
  onSetSendingNow: (sending: boolean) => void;
  onShowChatAndScrollMessage: (messageId: string) => void;
}

/**
 * 审阅认可、一步「认可并继续」、继续制作、素材采用与断线只读对账的单一所有者。
 * 所有继续类动作（continue 与 approve_and_continue）共用同一作用域命令槽，localStorage 仅存 commandId。
 */
export function useReviewActions(options: UseReviewActionsOptions) {
  const {
    conversationId,
    viewConversationId,
    storageOwner,
    works,
    proposals,
    activeRuns,
    requestMessages,
    messages,
    activeRequestId,
    requestProgress,
    terminalRequestIds,
    editJobsRef,
    activeIdRef,
    sendingRef,
    materialAdoptDisabled,
    timingTracker,
  } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const [reviewBusyKeys, setReviewBusyKeys] = useState<string[]>([]);
  const reviewInFlight = useRef(new Set<string>());
  const [reviewReceipts, setReviewReceipts] = useState<Record<string, string>>({});
  const [continueReconciliations, setContinueReconciliations] = useState<Record<string, ContinueReconciliationState>>({});
  const [continueStorageVersion, setContinueStorageVersion] = useState(0);
  const continueReconInFlight = useRef(new Map<string, { commandId: string; controller: AbortController }>());

  const reviewRequests = useMemo(() => {
    const result: Record<string, "queued" | "running"> = {};
    for (const [key, requestId] of Object.entries(reviewReceipts)) {
      if (terminalRequestIds.has(requestId)) continue;
      const message = requestMessages.find(item => item.role === "user" && item.requestId === requestId);
      if (!message || message.state === "queued" || message.state === "running") {
        result[key] = message?.state === "running" ? "running" : "queued";
      }
    }
    for (const message of requestMessages) {
      if (
        message.role === "user"
        && message.reviewContext?.intent === "continue"
        && (message.state === "queued" || message.state === "running")
        && !(message.requestId && terminalRequestIds.has(message.requestId))
      ) {
        result[`${message.reviewContext.workId}:${message.reviewContext.groupId}`] = message.state;
      }
    }
    return result;
  }, [reviewReceipts, requestMessages, terminalRequestIds]);

  // 仅依据结构化 workId 关联汇总各作品排队/执行中请求，不按标题或自由文本猜测，避免误伤其他作品。
  const workRequests = useMemo(() => {
    const result: Record<string, "queued" | "running"> = {};
    const record = (workId: string | null | undefined, state: "queued" | "running") => {
      if (!workId || result[workId] === "running") return;
      result[workId] = state;
    };
    for (const [key, state] of Object.entries(reviewRequests)) {
      if (key.startsWith("standalone:")) continue;
      const separator = key.indexOf(":");
      if (separator > 0) record(key.slice(0, separator), state);
    }
    for (const message of requestMessages) {
      if (message.role !== "user" || (message.state !== "queued" && message.state !== "running")) continue;
      if (message.requestId && terminalRequestIds.has(message.requestId)) continue;
      const scopedWorkId = message.reviewContext?.workId
        ?? message.target?.workId
        ?? message.execution?.progress?.workId
        ?? null;
      record(scopedWorkId, message.state);
    }
    if (activeRequestId && requestProgress?.requestId === activeRequestId) {
      record(requestProgress.workId ?? requestProgress.steps?.find(step => step.workId)?.workId, "running");
    }
    return result;
  }, [reviewRequests, requestMessages, terminalRequestIds, activeRequestId, requestProgress]);

  useEffect(() => {
    setReviewReceipts(current => {
      const entries = Object.entries(current).filter(([, id]) => !terminalRequestIds.has(id));
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
  }, [terminalRequestIds]);

  useEffect(() => {
    for (const entry of continueReconInFlight.current.values()) entry.controller.abort();
    continueReconInFlight.current.clear();
    setContinueReconciliations({});
    setContinueStorageVersion(v => v + 1);
  }, [conversationId, storageOwner]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (isContinueStorageEvent(event.key, storageOwner)) {
        setContinueStorageVersion(v => v + 1);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageOwner]);

  const effectiveContinueReconciliations = useMemo(() => {
    const next: Record<string, ContinueReconciliationState> = {};
    for (const [key, item] of Object.entries(continueReconciliations)) {
      if (item.status === "accepted_active" && terminalRequestIds.has(item.requestId)) {
        const msg = [...requestMessages, ...messages].find(
          entry => entry.requestId === item.requestId
            && (entry.state === "completed" || entry.state === "stopped" || entry.state === "failed"),
        );
        next[key] = {
          status: "accepted_terminal",
          commandId: item.commandId,
          requestId: item.requestId,
          messageId: item.messageId,
          state: msg?.state === "stopped" || msg?.state === "failed" ? msg.state : "completed",
          previousAction: item.previousAction,
          previousVersionLabel: item.previousVersionLabel,
          previousItemLabel: item.previousItemLabel,
        };
      } else {
        next[key] = item;
      }
    }
    return next;
  }, [continueReconciliations, terminalRequestIds, requestMessages, messages]);

  const resetForConversation = useCallback(() => {
    setReviewReceipts({});
  }, []);

  const isWorkBusyForContinue = useCallback((workId: string) => Boolean(
    workRequests[workId]
    || activeRuns.some(run => run.workId === workId)
    || proposals.some(proposal => proposal.spec.workId === workId && proposalRuntimeMeta(proposal).ready)
    || editJobsRef.current.some(
      job => job.workId === workId && (job.state === "queued" || job.state === "running" || job.state === "ready"),
    ),
  ), [workRequests, activeRuns, proposals, editJobsRef]);

  const reconcilePendingContinue = useCallback((
    workId: string,
    groupId: string,
    stored: StoredContinueCommand,
    force = false,
  ) => {
    const id = activeIdRef.current;
    if (!id) return;
    const busy = `${workId}:${groupId}`;
    if (!stored.commandId) {
      setContinueReconciliations(current => ({
        ...current,
        [busy]: {
          status: "check_failed",
          commandId: "",
          previousAction: stored.action,
          previousVersionLabel: stored.versionLabel,
          previousItemLabel: stored.itemLabel,
          legacy: true,
          error: "这是旧版留下的继续记录，缺少命令编号；请先查看原对话确认是否已经继续，再在聊天中说明要继续的版本。",
        },
      }));
      return;
    }
    const inFlight = continueReconInFlight.current.get(busy);
    if (!force && inFlight && inFlight.commandId === stored.commandId) return;
    inFlight?.controller.abort();
    const controller = new AbortController();
    continueReconInFlight.current.set(busy, { commandId: stored.commandId, controller });
    setContinueReconciliations(current => ({
      ...current,
      [busy]: {
        status: "checking",
        commandId: stored.commandId,
        previousAction: stored.action,
        previousVersionLabel: stored.versionLabel,
        previousItemLabel: stored.itemLabel,
        legacy: stored.legacyFormat,
      },
    }));
    const storageKey = continueStorageKey(id, workId, groupId, storageOwner);
    void agentApi.readMessageCommandReceipt(id, stored.commandId, controller.signal)
      .then(receipt => {
        if (controller.signal.aborted || activeIdRef.current !== id) return;
        const cas = removeStoredContinueCommandIfMatches(storageKey, stored.commandId, { workId, groupId });
        setContinueStorageVersion(v => v + 1);
        if (cas.current && cas.current.commandId !== stored.commandId) {
          // 另一页已写入新继续命令：保留新命令缓存，仅清理已过时的旧核对条目。
          setContinueReconciliations(current => {
            if (current[busy]?.commandId !== stored.commandId) return current;
            const next = { ...current };
            delete next[busy];
            return next;
          });
          void callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
          void callbacksRef.current.onRefreshSnapshot(id);
          return;
        }
        if (receipt.state === "queued" || receipt.state === "running") {
          const activeState = receipt.state;
          setReviewReceipts(current => ({ ...current, [busy]: receipt.requestId }));
          setContinueReconciliations(current => {
            if (current[busy] && current[busy].commandId !== stored.commandId) return current;
            return {
              ...current,
              [busy]: {
                status: "accepted_active",
                commandId: stored.commandId,
                requestId: receipt.requestId,
                messageId: receipt.messageId,
                state: activeState,
                previousAction: stored.action,
                previousVersionLabel: stored.versionLabel,
                previousItemLabel: stored.itemLabel,
              },
            };
          });
        } else {
          const terminalState = receipt.state;
          setContinueReconciliations(current => {
            if (current[busy] && current[busy].commandId !== stored.commandId) return current;
            return {
              ...current,
              [busy]: {
                status: "accepted_terminal",
                commandId: stored.commandId,
                requestId: receipt.requestId,
                messageId: receipt.messageId,
                state: terminalState,
                previousAction: stored.action,
                previousVersionLabel: stored.versionLabel,
                previousItemLabel: stored.itemLabel,
              },
            };
          });
        }
        void callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
        void callbacksRef.current.onRefreshSnapshot(id);
      })
      .catch(error => {
        if (controller.signal.aborted || activeIdRef.current !== id) return;
        const latestStored = readStoredContinueCommand(storageKey, { workId, groupId });
        if (!latestStored || latestStored.commandId !== stored.commandId) {
          setContinueStorageVersion(v => v + 1);
          setContinueReconciliations(current => {
            if (current[busy]?.commandId !== stored.commandId) return current;
            const next = { ...current };
            delete next[busy];
            return next;
          });
          return;
        }
        if (error instanceof AgentApiError && error.payload.status === 404) {
          // 404 时暂不删本地缓存，待新单受理后清理，防止迟到 POST 双受理。
          setContinueReconciliations(current => {
            if (current[busy] && current[busy].commandId !== stored.commandId) return current;
            return {
              ...current,
              [busy]: {
                status: "not_found",
                commandId: stored.commandId,
                previousAction: stored.action,
                previousVersionLabel: stored.versionLabel,
                previousItemLabel: stored.itemLabel,
                legacy: stored.legacyFormat,
              },
            };
          });
          return;
        }
        setContinueReconciliations(current => {
          if (current[busy] && current[busy].commandId !== stored.commandId) return current;
          return {
            ...current,
            [busy]: {
              status: "check_failed",
              commandId: stored.commandId,
              previousAction: stored.action,
              previousVersionLabel: stored.versionLabel,
              previousItemLabel: stored.itemLabel,
              legacy: stored.legacyFormat,
              error: error instanceof Error ? error.message : "核对上次继续请求失败，请恢复连接后重新核对。",
            },
          };
        });
      })
      .finally(() => {
        if (continueReconInFlight.current.get(busy)?.controller === controller) {
          continueReconInFlight.current.delete(busy);
        }
      });
  }, [activeIdRef, storageOwner]);

  const viewContinueProgress = useCallback((messageId: string, _requestId: string) => {
    const id = activeIdRef.current;
    callbacksRef.current.onSetActionError("");
    if (id && !messages.some(item => item.id === messageId)) {
      void callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: messageId });
    }
    callbacksRef.current.onShowChatAndScrollMessage(messageId);
  }, [activeIdRef, messages]);

  // 纯认可、定稿与独立脚本认可共用通道：按组或独立稿保存 commandId，结果未知原请求重试，不动聊天草稿。
  const sendPanelCommand = useCallback(async (
    scope: { workId: string; groupId: string } | { artifactId: string },
    label: string,
    keySuffix: string,
    reviewConfirmation: ReviewConfirmation | null,
    failureHint: string,
  ): Promise<boolean> => {
    const id = viewConversationId;
    const busy = "workId" in scope ? `${scope.workId}:${scope.groupId}` : `standalone:${scope.artifactId}`;
    const continues = !reviewConfirmation || reviewConfirmation.action === "approve_and_continue";
    const sameWorkBusy = continues && "workId" in scope && isWorkBusyForContinue(scope.workId);
    if (!id || reviewInFlight.current.has(busy) || (continues && reviewRequests[busy]) || sameWorkBusy) return false;
    const storageKey = agentStorageKey("review", `${id}:${busy}:${keySuffix}`, storageOwner);
    const buildCommand = (): MessageInput => ({
      commandId: agentApi.newCommandId(),
      text: label,
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
      reviewConfirmation,
      reviewContext: !reviewConfirmation && "workId" in scope ? { ...scope, intent: "continue" } : null,
    });
    let command: MessageInput;
    try {
      const saved = localStorage.getItem(storageKey);
      command = saved ? JSON.parse(saved) as MessageInput : buildCommand();
      if (saved && keySuffix === "continue" && command.reviewConfirmation == null && command.reviewContext == null) {
        callbacksRef.current.onSetActionError(
          "这是旧版留下的继续操作。请先查看原对话，确认是否已经继续；需要接着做时，可在聊天中说明要继续的作品和分组。",
        );
        return false;
      }
      if (!saved) localStorage.setItem(storageKey, JSON.stringify(command));
    } catch {
      command = buildCommand();
    }
    reviewInFlight.current.add(busy);
    setReviewBusyKeys(current => [...current, busy]);
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      callbacksRef.current.onBindSubmittedTurnTiming(command.commandId, id, receipt);
      if (receipt.state === "queued" || receipt.state === "running") {
        setReviewReceipts(current => ({ ...current, [busy]: receipt.requestId }));
      }
      try { localStorage.removeItem(storageKey); } catch { /* 受理成功不因存储不可用变成发送失败。 */ }
      await Promise.all([
        callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: receipt.messageId }),
        callbacksRef.current.onReadEventEntity(
          id,
          "workId" in scope
            ? { kind: "work.changed", entityId: scope.workId }
            : { kind: "artifact.delivered", entityId: scope.artifactId },
        ),
      ]);
      return true;
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      if (error instanceof AgentApiError && error.payload.status < 500) localStorage.removeItem(storageKey);
      if (activeIdRef.current === id) {
        callbacksRef.current.onSetActionError(error instanceof Error ? error.message : failureHint);
      }
      return false;
    } finally {
      reviewInFlight.current.delete(busy);
      setReviewBusyKeys(current => current.filter(key => key !== busy));
    }
  }, [viewConversationId, isWorkBusyForContinue, reviewRequests, storageOwner, timingTracker, activeIdRef]);

  // 继续制作与一步「认可并继续」共用同一条写入/核对/回执/错误清理状态流；
  // 仅各自构造请求体与明确拒绝判定（approve_and_continue 遇缺文本模型 503 整体回滚，可立即清槽恢复）。
  const dispatchTrackedContinueCommand = useCallback(async (params: {
    action: "continue" | "approve_and_continue";
    work: Work;
    group: ReviewGroup;
    target: ContinueReviewTarget;
    supersedesCommandId?: string | undefined;
    buildCommand: (supersedesCommandId?: string) => MessageInput;
    isDefiniteReject: (error: unknown) => boolean;
    failureHint: string;
  }): Promise<boolean> => {
    const { action, work, group, target, supersedesCommandId, buildCommand, isDefiniteReject, failureHint } = params;
    const id = viewConversationId;
    const busy = `${work.id}:${group.id}`;
    if (!id || reviewInFlight.current.has(busy) || reviewRequests[busy] || isWorkBusyForContinue(work.id)) {
      return false;
    }

    const storageKey = continueStorageKey(id, work.id, group.id, storageOwner);
    const stored = readStoredContinueCommand(storageKey, { workId: work.id, groupId: group.id });
    let command: MessageInput;
    let replacedCommandId: string | null = null;
    if (stored && matchesContinueTarget(stored, work.id, group.id, target, action)) {
      // 同页同版重试：沿用完全相同的 commandId 与请求体，确保服务端幂等重放。
      command = stored.command!;
    } else if (stored) {
      // approve_and_continue 契约不携带 supersedesCommandId：存在异版或未知旧槽时严禁覆盖旧槽或放行发送，
      // 必须保持原槽等待只读核对或由后续普通 continue 携带 supersedesCommandId 原子作废，防竞态双受理。
      if (action !== "continue" || !supersedesCommandId || supersedesCommandId !== stored.commandId) {
        reconcilePendingContinue(work.id, group.id, stored, true);
        return false;
      }
      replacedCommandId = supersedesCommandId;
      command = buildCommand(supersedesCommandId);
      try {
        writeStoredContinueCommand(storageKey, command, { versionLabel: target.versionLabel, itemLabel: target.item.label });
        setContinueStorageVersion(v => v + 1);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
      }
    } else {
      command = buildCommand(undefined);
      try {
        writeStoredContinueCommand(storageKey, command, { versionLabel: target.versionLabel, itemLabel: target.item.label });
        setContinueStorageVersion(v => v + 1);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
      }
    }

    reviewInFlight.current.add(busy);
    setReviewBusyKeys(current => [...current, busy]);
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      callbacksRef.current.onBindSubmittedTurnTiming(command.commandId, id, receipt);
      const cas = removeStoredContinueCommandIfMatches(storageKey, command.commandId, { workId: work.id, groupId: group.id });
      if (activeIdRef.current === id) {
        if (receipt.state === "queued" || receipt.state === "running") {
          setReviewReceipts(current => ({ ...current, [busy]: receipt.requestId }));
        }
        setContinueStorageVersion(v => v + 1);
        setContinueReconciliations(current => {
          const existing = current[busy];
          if (!existing) return current;
          const belongsToThis = existing.commandId === command.commandId
            || (replacedCommandId !== null && existing.commandId === replacedCommandId);
          if (!belongsToThis || (cas.current && cas.current.commandId !== command.commandId)) return current;
          const next = { ...current };
          delete next[busy];
          return next;
        });
      }
      await Promise.all([
        callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: receipt.messageId }),
        callbacksRef.current.onReadEventEntity(id, { kind: "work.changed", entityId: work.id }),
      ]);
      return true;
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      if (isDefiniteReject(error)) {
        const cas = removeStoredContinueCommandIfMatches(storageKey, command.commandId, { workId: work.id, groupId: group.id });
        if (activeIdRef.current === id) {
          setContinueStorageVersion(v => v + 1);
          setContinueReconciliations(current => {
            const existing = current[busy];
            if (!existing || existing.commandId !== command.commandId) return current;
            const next = { ...current };
            delete next[busy];
            return next;
          });
          void callbacksRef.current.onRefreshSnapshot(id);
          if (
            error instanceof AgentApiError
            && error.payload.status === 409
            && error.payload.code === "RUN_BUSY"
            && stored
            && replacedCommandId === stored.commandId
            && !cas.current
          ) {
            // 竞态中旧继续命令刚好已受理且无新标签页覆盖：切回只读核对展示「查看上次进度」。
            reconcilePendingContinue(work.id, group.id, stored, true);
          }
        }
      }
      if (activeIdRef.current === id) {
        callbacksRef.current.onSetActionError(error instanceof Error ? error.message : failureHint);
      }
      return false;
    } finally {
      reviewInFlight.current.delete(busy);
      setReviewBusyKeys(current => current.filter(key => key !== busy));
    }
  }, [viewConversationId, reviewRequests, isWorkBusyForContinue, storageOwner, reconcilePendingContinue, timingTracker, activeIdRef]);

  const confirmReview = useCallback((
    work: Work,
    group: ReviewGroup,
    action: ReviewAction,
    entries: readonly ReviewEntry[],
    label: string,
    options?: { versionLabel?: string | null | undefined },
  ): Promise<boolean> => {
    if (action === "approve_and_continue" && entries.length === 1) {
      const entry = entries[0]!;
      const item = group.items.find(candidate => candidate.id === entry.itemId);
      if (!item) return Promise.resolve(false);
      return dispatchTrackedContinueCommand({
        action: "approve_and_continue",
        work,
        group,
        target: { item, source: entry.source, versionLabel: options?.versionLabel ?? null },
        buildCommand: () => ({
          commandId: agentApi.newCommandId(),
          text: label,
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
          reviewConfirmation: {
            workId: work.id,
            groupId: group.id,
            action: "approve_and_continue",
            items: [{ itemId: entry.itemId, source: entry.source }],
          },
          reviewContext: null,
        }),
        isDefiniteReject: error => error instanceof AgentApiError && (
          error.payload.status < 500
          || (error.payload.status === 503 && error.payload.code === "CAPABILITY_UNAVAILABLE")
        ),
        failureHint: "认可并继续结果未确认，可重试。",
      });
    }
    const subjectKey = entries.map(entry => entry.source.kind === "artifact_revision"
      ? `${entry.source.artifactId}:${entry.source.revisionId}` : `msg:${entry.source.messageId}`).join("|");
    const confirmationItems = entries.map(entry => ({ itemId: entry.itemId, source: entry.source }));
    return sendPanelCommand(
      { workId: work.id, groupId: group.id },
      label,
      `${action}:${subjectKey}`,
      { workId: work.id, groupId: group.id, action, items: [confirmationItems[0]!, ...confirmationItems.slice(1)] },
      "认可结果未确认，可重试。",
    );
  }, [dispatchTrackedContinueCommand, sendPanelCommand]);

  // 已认可中间稿的「用这版继续」：复用同一跟踪状态流，请求体走 reviewContext 精确来源绑定。
  const continueReview = useCallback((
    work: Work,
    group: ReviewGroup,
    target: ContinueReviewTarget,
    label: string,
    options?: { supersedesCommandId?: string | undefined },
  ): Promise<boolean> => dispatchTrackedContinueCommand({
    action: "continue",
    work,
    group,
    target,
    supersedesCommandId: options?.supersedesCommandId,
    buildCommand: supersedesId => ({
      commandId: agentApi.newCommandId(),
      text: label,
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
      reviewConfirmation: null,
      reviewContext: {
        workId: work.id,
        groupId: group.id,
        intent: "continue",
        itemId: target.item.id,
        source: target.source,
        ...(supersedesId ? { supersedesCommandId: supersedesId } : {}),
      },
    }),
    isDefiniteReject: error => error instanceof AgentApiError && error.payload.status < 500,
    failureHint: "继续结果未确认，可重试。",
  }), [dispatchTrackedContinueCommand]);

  const adoptPreview: AdoptPreview = useCallback((work, group, item, source) =>
    sendPanelCommand(
      { workId: work.id, groupId: group.id },
      `以这版「${item.label}」定稿并入库。`,
      `adopt_preview:${item.id}:${source.artifactId}:${source.revisionId}`,
      { kind: "adopt_preview", workId: work.id, groupId: group.id, itemId: item.id, source, action: "finalize_video" },
      "定稿结果未确认，可重试。",
    ), [sendPanelCommand]);

  const approveStandalone = useCallback((artifact: ArtifactHead, revision: ArtifactRevision): Promise<boolean> =>
    sendPanelCommand(
      { artifactId: artifact.id },
      `认可「${artifact.title}」这一版。`,
      `approve:${revision.revisionId}`,
      { kind: "standalone_artifact", artifactId: artifact.id, revisionId: revision.revisionId, action: "approve" },
      "认可结果未确认，可重试。",
    ), [sendPanelCommand]);

  const adoptMaterial = useCallback(async (
    batch: MaterialBatch,
    candidate: MaterialBatch["results"][number],
    index: number,
  ): Promise<boolean> => {
    const id = viewConversationId;
    if (!id || materialAdoptDisabled || sendingRef.current.has(id)) return false;
    const work = works.find(item => item.id === batch.workId);
    const workItems = work ? work.reviewGroups.flatMap(group => group.items) : [];
    const source = workItems.find(item => item.role === "plan" && item.draft != null)?.draft
      ?? workItems.find(item => item.role === "content" && item.draft != null)?.draft ?? null;
    const target = work && source?.kind === "artifact_revision"
      ? { artifactId: source.artifactId, revisionId: source.revisionId, workId: work.id }
      : null;
    const linkLabel = (text: string) => text.replaceAll("[", "［").replaceAll("]", "］").replace(/\s+/g, " ");
    const batchUrl = new URL(`/api/agent/v1/material-batches/${encodeURIComponent(batch.batchId)}`, window.location.origin);
    batchUrl.hash = `candidate=${encodeURIComponent(candidate.candidateId)}`;
    const label = linkLabel(`「${batch.query.query || "素材搜索"}」原批次第 ${index + 1} ${MATERIAL_UNITS[candidate.kind]}「${candidate.title || MATERIAL_DEFAULT_TITLES[candidate.kind]}」`);
    const workRef = batch.workId
      ? `，用于[${linkLabel(work?.title ?? "原创作")}](${new URL(`/api/agent/v1/works/${encodeURIComponent(batch.workId)}`, window.location.origin).href})`
      : "，只作为本次对话的独立素材";
    const text = `请采用[${label}](${batchUrl.href})${workRef}。请先读回这个原始批次核对，不重新搜索。${candidate.provider === "freetouse" ? "用途不明且影响许可时请先向我澄清，不代填用途。" : ""}本次仅采用素材，不新建视频事项、不认可方案或开始制作。`;
    const storageKey = agentStorageKey("material", `${id}:${batch.batchId}:${candidate.candidateId}`, storageOwner);
    let command = messageInput(text, target);
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) command = JSON.parse(saved) as MessageInput;
      else localStorage.setItem(storageKey, JSON.stringify(command));
    } catch { /* 存储不可用时仍可发送本次请求。 */ }
    callbacksRef.current.onSetActionError("");
    sendingRef.current.add(id);
    callbacksRef.current.onSetSendingNow(true);
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      callbacksRef.current.onBindSubmittedTurnTiming(command.commandId, id, receipt);
      try { localStorage.removeItem(storageKey); } catch { /* 回执已明确，不改变用户草稿。 */ }
      await callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
      return true;
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      if (error instanceof AgentApiError && error.payload.status < 500) {
        try { localStorage.removeItem(storageKey); } catch { /* 拒绝原因按原样显示。 */ }
      }
      if (activeIdRef.current === id) {
        callbacksRef.current.onSetActionError(
          error instanceof Error ? error.message : "采用请求结果未确认，可再次点击同一候选重试。",
        );
      }
      return false;
    } finally {
      sendingRef.current.delete(id);
      callbacksRef.current.onSetSendingNow(false);
    }
  }, [viewConversationId, materialAdoptDisabled, sendingRef, works, storageOwner, timingTracker, activeIdRef]);

  return {
    reviewBusyKeys,
    reviewRequests,
    workRequests,
    continueReconciliations: effectiveContinueReconciliations,
    continueStorageVersion,
    confirmReview,
    continueReview,
    reconcilePendingContinue,
    viewContinueProgress,
    adoptPreview,
    approveStandalone,
    adoptMaterial,
    resetForConversation,
  };
}
