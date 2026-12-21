import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type {
  Bootstrap,
  Message,
  MessageInput,
  Proposal,
  RequestReceipt,
  Run,
} from "../../shared/agent/generated/contracts.js";
import { agentApi, AgentApiError, messageInput, type BusinessEvent } from "./api.js";
import type { TurnClientTimingTracker } from "./turn-timing.js";
import { agentStorageKey, runEnded } from "./workspace-state.js";

export interface PendingTurnRetry {
  conversationId: string;
  failedRequestId: string;
  commandId: string;
  status: "unknown" | "checking";
  note: string;
}

export interface RequestProgressRecovery {
  label: string;
  runId?: string;
  proposalId?: string;
  artifact?: { artifactId: string; revisionId: string };
  pendingRetryStatus?: PendingTurnRetry["status"];
}

export interface ProviderRecoveryHint {
  kind: "balance_exhausted" | "rate_limited" | "quota_429";
  recommended: Bootstrap["models"][number] | null;
}

export const TURN_FAILURE_NOTICE_PREFIX = (text: string): boolean =>
  text.startsWith("本回合执行失败")
  || text.startsWith("文本模型请求超时")
  || text.startsWith("暂时无法连接文本模型");

const BALANCE_NOTICE_RECOMMEND_RE = /可改用「([A-Za-z0-9][A-Za-z0-9._-]{0,79})」。\s*$/u;
const RATE_LIMIT_NOTICE_RECOMMEND_RE = /备选模型「([A-Za-z0-9][A-Za-z0-9._-]{0,79})」。\s*$/u;

const normalizeModelKey = (raw: string): string => raw.normalize("NFKC").toLowerCase().replace(/[\s_-]+/gu, "");

function isProviderBalanceExhaustedNotice(message: Pick<Message, "role" | "text">): boolean {
  return message.role === "system_notice"
    && TURN_FAILURE_NOTICE_PREFIX(message.text)
    && message.text.includes("供应商")
    && message.text.includes("余额不足");
}

function resolveVerifiedRecommendedModel(
  recommendedId: string,
  configuredTextModels: readonly Bootstrap["models"][number][],
): Bootstrap["models"][number] | null {
  const exact = configuredTextModels.filter(item => item.binding.modelId === recommendedId);
  if (exact.length !== 1) return null;
  const reqKey = normalizeModelKey(recommendedId);
  const matchingLabels = configuredTextModels.filter(
    item => normalizeModelKey(item.binding.modelId) === reqKey || normalizeModelKey(item.name) === reqKey,
  );
  if (matchingLabels.length !== 1) return null;
  return exact[0]!;
}

// 仅解析服务端 system_notice 末尾追加的固定推荐尾句，绝不从历史/默认/非系统文本猜测。
export function resolveNoticeRecoveryHint(
  message: Pick<Message, "role" | "text">,
  configuredTextModels: readonly Bootstrap["models"][number][],
): ProviderRecoveryHint | null {
  if (message.role !== "system_notice" || !TURN_FAILURE_NOTICE_PREFIX(message.text)) {
    return null;
  }
  const trimmed = message.text.trimEnd();
  if (isProviderBalanceExhaustedNotice(message)) {
    const match = BALANCE_NOTICE_RECOMMEND_RE.exec(trimmed);
    const recommended = match ? resolveVerifiedRecommendedModel(match[1]!, configuredTextModels) : null;
    return { kind: "balance_exhausted", recommended };
  }
  if (message.text.includes("速率限制 HTTP 429")) {
    const match = RATE_LIMIT_NOTICE_RECOMMEND_RE.exec(trimmed);
    const recommended = match ? resolveVerifiedRecommendedModel(match[1]!, configuredTextModels) : null;
    return { kind: "rate_limited", recommended };
  }
  if (message.text.includes("配额耗尽或仍处于免费层 HTTP 429")) {
    const match = RATE_LIMIT_NOTICE_RECOMMEND_RE.exec(trimmed);
    const recommended = match ? resolveVerifiedRecommendedModel(match[1]!, configuredTextModels) : null;
    return { kind: "quota_429", recommended };
  }
  return null;
}

// 按同一 requestId 关联已产生的提案、受理单、制作记录（含已转终态）或产出，防止模型报错后误导重复提交。
export function resolveRequestProgressRecovery(params: {
  requestId: string | null;
  messages: readonly Message[];
  proposals: readonly Proposal[];
  runs: readonly Run[];
  activeRequestId: string | null;
  hasQueuedRequests: boolean;
  hasPendingComposer: boolean;
  pendingTurnRetry: PendingTurnRetry | null;
}): RequestProgressRecovery | null {
  const { requestId, messages, proposals, runs, activeRequestId, hasQueuedRequests, hasPendingComposer, pendingTurnRetry } = params;
  if (pendingTurnRetry && requestId && pendingTurnRetry.failedRequestId === requestId) {
    return { label: pendingTurnRetry.note, pendingRetryStatus: pendingTurnRetry.status };
  }
  if (requestId) {
    const turnMessages = messages.filter(item => item.requestId === requestId);
    const proposalIds = new Set<string>();
    const runIds = new Set<string>();
    let firstArtifact: { artifactId: string; revisionId: string } | undefined;
    for (const item of turnMessages) {
      for (const pid of item.references.proposalIds) proposalIds.add(pid);
      for (const rid of item.references.runIds) runIds.add(rid);
      if (!firstArtifact && item.references.artifacts[0]) {
        firstArtifact = { artifactId: item.references.artifacts[0].artifactId, revisionId: item.references.artifacts[0].revisionId };
      }
    }
    const linkedProposals = [...proposalIds]
      .map(id => proposals.find(item => item.id === id))
      .filter((item): item is Proposal => Boolean(item));
    for (const proposal of linkedProposals) {
      if (proposal.acceptedRunId) runIds.add(proposal.acceptedRunId);
    }
    if (proposalIds.size > 0) {
      for (const item of messages) {
        if (item.references.proposalIds.some(pid => proposalIds.has(pid))) {
          for (const rid of item.references.runIds) runIds.add(rid);
        }
      }
    }
    const linkedRuns = [...runIds]
      .map(id => runs.find(item => item.id === id))
      .filter((item): item is Run => Boolean(item));
    const priorityRun = linkedRuns.find(run => run.state === "unknown")
      ?? linkedRuns.find(run => !runEnded(run.state))
      ?? linkedRuns[0];
    if (priorityRun) {
      const label = priorityRun.state === "unknown"
        ? "本轮制作结果待核实，请查看制作记录。"
        : !runEnded(priorityRun.state)
          ? "本轮制作进行中，请查看制作记录。"
          : "本轮已有制作记录，请查看结果。";
      return { label, runId: priorityRun.id };
    }
    const fallbackRunId = [...runIds][0];
    if (fallbackRunId) return { label: "本轮提案已受理，请查看制作记录。", runId: fallbackRunId };
    const fallbackProposalId = [...proposalIds][0];
    if (fallbackProposalId) return { label: "本轮已生成提案，请查看原提案。", proposalId: fallbackProposalId };
    if (firstArtifact) return { label: "本轮已有产出，请查看结果。", artifact: firstArtifact };
  }
  if (pendingTurnRetry) return { label: pendingTurnRetry.note };
  if (activeRequestId || hasQueuedRequests) return { label: "当前已有请求在处理中，请查看下方进展。" };
  if (hasPendingComposer) return { label: "上次发送结果待确认，请先核对原请求。" };
  return null;
}

function readStoredRetryCommandId(storageKey: string): string | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { commandId?: unknown };
    return typeof parsed.commandId === "string" && parsed.commandId ? parsed.commandId : null;
  } catch {
    return null;
  }
}

function writeStoredRetryCommandId(storageKey: string, commandId: string) {
  try { localStorage.setItem(storageKey, JSON.stringify({ commandId })); } catch { /* 内存仍保留该 commandId。 */ }
}

function clearStoredRetryCommandId(storageKey: string) {
  try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
}

export interface UseTurnRetryOptions {
  conversationId: string | null;
  viewConversationId: string;
  storageOwner: string | undefined;
  messages: readonly Message[];
  requestMessages: readonly Message[];
  proposals: readonly Proposal[];
  runs: readonly Run[];
  activeRequestId: string | null;
  terminalRequestIds: ReadonlySet<string>;
  configuredTextModels: readonly Bootstrap["models"][number][];
  canSend: boolean;
  sendingNow: boolean;
  hasPendingComposer: boolean;
  mountedRef: MutableRefObject<boolean>;
  activeIdRef: MutableRefObject<string | null>;
  sendingRef: MutableRefObject<Set<string>>;
  timingTracker: TurnClientTimingTracker;
  onBindSubmittedTurnTiming: (commandId: string, convId: string, receipt: RequestReceipt) => void;
  onReadEventEntity: (id: string, event: Pick<BusinessEvent, "kind" | "entityId">) => Promise<number | undefined>;
  onRefreshSnapshot: (id: string) => Promise<boolean>;
  onSetActionError: (message: string) => void;
  onSetSendingNow: (sending: boolean) => void;
}

/**
 * 失败回合核对与安全重试、同轮进展关联与模型余额/429 恢复建议的单一所有者。
 */
export function useTurnRetry(options: UseTurnRetryOptions) {
  const {
    conversationId,
    viewConversationId,
    storageOwner,
    messages,
    requestMessages,
    proposals,
    runs,
    activeRequestId,
    terminalRequestIds,
    configuredTextModels,
    canSend,
    sendingNow,
    hasPendingComposer,
    mountedRef,
    activeIdRef,
    sendingRef,
    timingTracker,
  } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const [pendingTurnRetry, setPendingTurnRetry] = useState<PendingTurnRetry | null>(null);
  const checkedTurnRetryKeys = useRef(new Set<string>());

  const hasQueuedRequests = useMemo(() => requestMessages.some(
    message => message.role === "user"
      && message.state === "queued"
      && message.requestId !== activeRequestId
      && !(message.requestId && terminalRequestIds.has(message.requestId)),
  ), [requestMessages, activeRequestId, terminalRequestIds]);

  const activePendingTurnRetry = pendingTurnRetry && pendingTurnRetry.conversationId === conversationId
    ? pendingTurnRetry
    : null;
  const canRetryTurn = canSend
    && !sendingNow
    && !activeRequestId
    && !hasQueuedRequests
    && !hasPendingComposer
    && !activePendingTurnRetry;

  const reconcileTurnRetry = useCallback(async (
    id: string,
    failedRequestId: string,
    commandId: string,
  ): Promise<"accepted" | "not_found" | "unknown"> => {
    const storageKey = agentStorageKey("retry-turn", `${id}:${failedRequestId}`, storageOwner);
    setPendingTurnRetry({
      conversationId: id,
      failedRequestId,
      commandId,
      status: "checking",
      note: "正在核对上次重试状态…",
    });
    try {
      const receipt = await agentApi.readMessageCommandReceipt(id, commandId);
      clearStoredRetryCommandId(storageKey);
      if (mountedRef.current && activeIdRef.current === id) {
        setPendingTurnRetry(current => (current?.commandId === commandId ? null : current));
        callbacksRef.current.onSetActionError("");
      }
      await callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
      await callbacksRef.current.onRefreshSnapshot(id);
      return "accepted";
    } catch (error) {
      if (!mountedRef.current || activeIdRef.current !== id) return "unknown";
      if (error instanceof AgentApiError && error.payload.status === 404) {
        clearStoredRetryCommandId(storageKey);
        setPendingTurnRetry(current => (current?.commandId === commandId ? null : current));
        callbacksRef.current.onSetActionError("上次重试尚未送达服务端，可重新点击「重试本轮」。");
        return "not_found";
      }
      setPendingTurnRetry({
        conversationId: id,
        failedRequestId,
        commandId,
        status: "unknown",
        note: "上次重试结果未确认，请先核对状态，勿重复发送。",
      });
      return "unknown";
    }
  }, [storageOwner, mountedRef, activeIdRef]);

  const reconcilePendingTurnRetry = useCallback(async () => {
    if (!pendingTurnRetry || pendingTurnRetry.conversationId !== conversationId || pendingTurnRetry.status === "checking") return;
    await reconcileTurnRetry(pendingTurnRetry.conversationId, pendingTurnRetry.failedRequestId, pendingTurnRetry.commandId);
  }, [pendingTurnRetry, conversationId, reconcileTurnRetry]);

  const retryFailedTurn = useCallback(async (failedRequestId: string | null) => {
    const id = viewConversationId;
    if (!id || !failedRequestId || !canSend || sendingNow || sendingRef.current.has(id) || activeRequestId || hasPendingComposer) return;
    if (hasQueuedRequests) return;
    const activePending = pendingTurnRetry && pendingTurnRetry.conversationId === id ? pendingTurnRetry : null;
    if (activePending) {
      if (activePending.failedRequestId === failedRequestId && activePending.status === "unknown") {
        await reconcileTurnRetry(id, failedRequestId, activePending.commandId);
      }
      return;
    }
    const existingProgress = resolveRequestProgressRecovery({
      requestId: failedRequestId,
      messages,
      proposals,
      runs,
      activeRequestId,
      hasQueuedRequests,
      hasPendingComposer,
      pendingTurnRetry: null,
    });
    if (existingProgress) return;
    const failedUserMsg = [...messages].reverse().find(item => item.role === "user" && item.requestId === failedRequestId);
    if (!failedUserMsg) return;
    const storageKey = agentStorageKey("retry-turn", `${id}:${failedRequestId}`, storageOwner);
    const storedCommandId = readStoredRetryCommandId(storageKey);
    if (storedCommandId) {
      const checked = await reconcileTurnRetry(id, failedRequestId, storedCommandId);
      if (checked !== "not_found") return;
    }
    const retryReviewContext = failedUserMsg.reviewContext
      ? (() => {
          const { supersedesCommandId: _superseded, ...rest } = failedUserMsg.reviewContext;
          return rest;
        })()
      : null;
    const command: MessageInput = {
      ...messageInput(failedUserMsg.text, failedUserMsg.target ?? null),
      ...(failedUserMsg.librarySelections.length ? { librarySelections: failedUserMsg.librarySelections } : {}),
      ...(failedUserMsg.uploads?.length ? { uploads: failedUserMsg.uploads.map(item => item.source) } : {}),
      ...(!failedUserMsg.target && retryReviewContext != null ? { reviewContext: retryReviewContext } : {}),
      skillId: null,
      mode: "new",
      steerRequestId: null,
    };
    writeStoredRetryCommandId(storageKey, command.commandId);
    callbacksRef.current.onSetActionError("");
    sendingRef.current.add(id);
    callbacksRef.current.onSetSendingNow(true);
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      callbacksRef.current.onBindSubmittedTurnTiming(command.commandId, id, receipt);
      clearStoredRetryCommandId(storageKey);
      if (mountedRef.current && activeIdRef.current === id) {
        setPendingTurnRetry(current => (current?.commandId === command.commandId ? null : current));
      }
      await callbacksRef.current.onReadEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
      if (receipt.state === "queued" || receipt.state === "running") {
        await callbacksRef.current.onRefreshSnapshot(id);
      }
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      if (error instanceof AgentApiError && error.payload.status < 500) {
        clearStoredRetryCommandId(storageKey);
        if (mountedRef.current && activeIdRef.current === id) {
          setPendingTurnRetry(current => (current?.commandId === command.commandId ? null : current));
          callbacksRef.current.onSetActionError(error.message);
        }
        return;
      }
      await reconcileTurnRetry(id, failedRequestId, command.commandId);
    } finally {
      sendingRef.current.delete(id);
      callbacksRef.current.onSetSendingNow(false);
    }
  }, [
    viewConversationId, canSend, sendingNow, sendingRef, activeRequestId, hasPendingComposer,
    hasQueuedRequests, pendingTurnRetry, reconcileTurnRetry, messages, proposals, runs,
    storageOwner, timingTracker, mountedRef, activeIdRef,
  ]);

  useEffect(() => {
    if (!conversationId || pendingTurnRetry?.conversationId === conversationId) return;
    const noticeReqIds = messages
      .filter(item => item.role === "system_notice" && TURN_FAILURE_NOTICE_PREFIX(item.text) && item.requestId)
      .map(item => item.requestId!);
    for (const failedRequestId of noticeReqIds) {
      const storageKey = agentStorageKey("retry-turn", `${conversationId}:${failedRequestId}`, storageOwner);
      if (checkedTurnRetryKeys.current.has(storageKey)) continue;
      const storedCommandId = readStoredRetryCommandId(storageKey);
      if (!storedCommandId) continue;
      checkedTurnRetryKeys.current.add(storageKey);
      void reconcileTurnRetry(conversationId, failedRequestId, storedCommandId);
      break;
    }
  }, [conversationId, messages, storageOwner, pendingTurnRetry, reconcileTurnRetry]);

  const requestRecoveryByMessageId = useMemo(() => {
    const map = new Map<string, RequestProgressRecovery>();
    for (const msg of messages) {
      if (msg.role !== "system_notice" || !TURN_FAILURE_NOTICE_PREFIX(msg.text)) continue;
      const recovery = resolveRequestProgressRecovery({
        requestId: msg.requestId,
        messages,
        proposals,
        runs,
        activeRequestId,
        hasQueuedRequests,
        hasPendingComposer,
        pendingTurnRetry: activePendingTurnRetry,
      });
      if (recovery) map.set(msg.id, recovery);
    }
    return map;
  }, [messages, proposals, runs, activeRequestId, hasQueuedRequests, hasPendingComposer, activePendingTurnRetry]);

  const providerRecoveryHintsByMessageId = useMemo(() => {
    const map = new Map<string, ProviderRecoveryHint>();
    for (const msg of messages) {
      const hint = resolveNoticeRecoveryHint(msg, configuredTextModels);
      if (hint) map.set(msg.id, hint);
    }
    return map;
  }, [messages, configuredTextModels]);

  return {
    canRetryTurn,
    requestRecoveryByMessageId,
    providerRecoveryHintsByMessageId,
    retryFailedTurn,
    reconcilePendingTurnRetry,
  };
}
