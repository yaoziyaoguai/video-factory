import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type {
  AcceptProposal,
  BudgetSummary,
  Proposal,
  RebindProposal,
  Run,
} from "../../shared/agent/generated/contracts.js";
import type { FramePage } from "./frame-pages.js";
import { agentApi, AgentApiError } from "./api.js";
import {
  describeReplyProposalBlock,
  isExactProposalConfirmationText,
  isRetryableRebindError,
  proposalRuntimeMeta,
  useProposalClock,
  type ProposalCardData,
  type ProposalFocusTarget,
  type ProposalRebindBlockKind,
  type ProposalUiDraftStore,
} from "./proposal-state.js";
import { agentStorageKey, type DraftState } from "./workspace-state.js";

export interface UseProposalControllerOptions {
  conversationId: string | null;
  storageOwner: string | undefined;
  page: FramePage;
  proposals: readonly Proposal[];
  runs: readonly Run[];
  activeRuns: readonly Run[];
  selectedWorkId: string | null;
  currentDraft: Pick<DraftState, "proposalId" | "proposalDigest" | "text">;
  needsWorkStage: boolean;
  narrow: boolean;
  compactWork: boolean;
  chatDrawer: boolean;
  activeIdRef: MutableRefObject<string | null>;
  onProposalUpdated: (conversationId: string, updated: Proposal) => void;
  onSyncEmptyProposalDigest: (conversationId: string, proposalId: string, nextDigest: string) => void;
  onRefreshSnapshot: (conversationId: string) => Promise<boolean>;
  onActionError: (message: string) => void;
}

/**
 * 提案换模、确认受理、断线/未知核对、唯一完整卡归属与预算联动的单一所有者。
 * 沿用 proposal-state.ts 的状态计算，页面只决定卡片呈现位置，不维护第二套换模/过期判断。
 */
export function useProposalController(options: UseProposalControllerOptions) {
  const {
    conversationId,
    storageOwner,
    page,
    proposals,
    runs,
    activeRuns,
    selectedWorkId,
    currentDraft,
    needsWorkStage,
    narrow,
    compactWork,
    chatDrawer,
    activeIdRef,
  } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [proposalTarget, setProposalTarget] = useState<ProposalFocusTarget | null>(null);
  const proposalDraftsRef = useRef<ProposalUiDraftStore>(new Map());

  const [accepting, setAccepting] = useState<string[]>([]);
  const acceptanceInFlight = useRef(new Set<string>());

  const [rebindingIds, setRebindingIds] = useState<string[]>([]);
  const [rebindBlockedByProposal, setRebindBlockedByProposal] = useState<
    Record<string, { digest: string; kind: ProposalRebindBlockKind }>
  >({});
  const rebindInFlight = useRef(new Set<string>());
  const rebindCommands = useRef(new Map<string, string>());

  const needsBudget = page === "profile" || proposals.some(
    proposal => proposal.state === "ready" && proposal.spec.maxSpend.amountMinor > 0,
  );
  const [budgetRead, setBudgetRead] = useState<{
    id: string | null;
    value: BudgetSummary | null;
    issue: string;
  } | null>(null);
  const [budgetAttempt, setBudgetAttempt] = useState(0);
  const budget = budgetRead && budgetRead.id === conversationId ? budgetRead : null;
  const budgetRemaining = budget?.value?.effectiveRemainingMinor;

  // 预算读取只跟踪财务终态摘要，避免普通快照更新重复查询预算接口。
  const runsFinanceKey = runs.map(run =>
    `${run.id}:${run.finance?.state ?? "-"}:${run.finance?.reservedMinor ?? 0}:${run.finance?.pendingUnknownMinor ?? 0}:${run.finance?.settledMinor ?? 0}`,
  ).join("|");

  useEffect(() => {
    if (!needsBudget) return;
    let current = true;
    agentApi.readBudgetSummary(conversationId).then(
      value => { if (current) setBudgetRead({ id: conversationId, value, issue: "" }); },
      (error: Error) => { if (current) setBudgetRead({ id: conversationId, value: null, issue: error.message }); },
    );
    return () => { current = false; };
  }, [needsBudget, conversationId, runsFinanceKey, budgetAttempt, page]);

  // 切作品时清理右栏提案定位高亮，避免沿用上一作品的焦点目标。
  useEffect(() => {
    setProposalTarget(null);
  }, [selectedWorkId]);

  const handleProposalsOpenChange = useCallback((open: boolean) => {
    setProposalsOpen(open);
    if (!open) setProposalTarget(null);
  }, []);

  const openProposalTarget = useCallback((target: ProposalFocusTarget) => {
    setProposalsOpen(true);
    setProposalTarget({ workId: target.workId, proposalId: target.proposalId });
  }, []);

  const resetForConversation = useCallback(() => {
    setProposalsOpen(false);
    setProposalTarget(null);
    setRebindBlockedByProposal({});
    proposalDraftsRef.current.clear();
  }, []);

  const retryBudget = useCallback(() => setBudgetAttempt(n => n + 1), []);

  // 对话和作品中心共用本次渲染的在途阻塞关系，不写入提案缓存或改变服务端受理条件。
  const cardProposals = useMemo(() => {
    const byWork = new Map(activeRuns.map(run => [run.workId, run]));
    return proposals.map((proposal): ProposalCardData => {
      const blockingRun = proposalRuntimeMeta(proposal).ready && proposal.spec.workId !== null
        ? byWork.get(proposal.spec.workId)
        : undefined;
      return blockingRun ? { ...proposal, blockingRun } : proposal;
    });
  }, [proposals, activeRuns]);

  const replyProposal = currentDraft.proposalId
    ? cardProposals.find(item => item.id === currentDraft.proposalId)
    : undefined;
  const replyProposalNow = useProposalClock(replyProposal);

  // 渲染期提示与发送前复核共用同一套判定逻辑，杜绝重复路径和口径漂移。
  const evaluateReplyProposalBlock = useCallback((
    draft: Pick<DraftState, "proposalId" | "proposalDigest" | "text">,
    now = Date.now(),
  ) => {
    const proposal = draft.proposalId ? cardProposals.find(item => item.id === draft.proposalId) : undefined;
    const rebindBlock = proposal ? rebindBlockedByProposal[proposal.id] : undefined;
    const block = describeReplyProposalBlock({
      proposalId: draft.proposalId,
      proposalDigest: draft.proposalDigest,
      proposal,
      rebinding: Boolean(draft.proposalId && rebindingIds.includes(draft.proposalId)),
      rebindBlockKind: proposal && rebindBlock?.digest === proposal.digest ? rebindBlock.kind : null,
      now,
    });
    const blocked = Boolean(
      draft.proposalId
      && block.notice
      && (block.blocksAllSend || isExactProposalConfirmationText(draft.text)),
    );
    return { proposal, block, blocked };
  }, [cardProposals, rebindingIds, rebindBlockedByProposal]);

  const { block: replyProposalBlock, blocked: confirmationBlocked } = evaluateReplyProposalBlock(
    currentDraft,
    replyProposalNow,
  );

  // 同一提案只在右栏提案区可见展开时由右栏承载唯一完整卡；窄屏纯对话或抽屉覆盖舞台时交回对话流。
  const stageProposalsActive = page === "chat"
    && needsWorkStage
    && proposalsOpen
    && !(narrow && !compactWork)
    && !(compactWork && chatDrawer);

  const stageHostedProposalIds = useMemo(
    () => stageProposalsActive ? new Set(cardProposals.map(proposal => proposal.id)) : new Set<string>(),
    [stageProposalsActive, cardProposals],
  );

  const locateRef = useRef({ stageProposalsActive, cardProposals });
  locateRef.current = { stageProposalsActive, cardProposals };

  const locateProposal = useCallback((proposalId: string) => {
    const { stageProposalsActive: active, cardProposals: current } = locateRef.current;
    const matched = active ? current.find(item => item.id === proposalId) : undefined;
    if (matched) {
      setProposalTarget({ workId: matched.spec.workId, proposalId: matched.id });
      return;
    }
    const node = document.querySelector<HTMLElement>(`[data-proposal-primary="${CSS.escape(proposalId)}"]`);
    node?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    node?.focus?.({ preventScroll: true });
  }, []);

  const acceptProposal = useCallback(async (proposal: Proposal) => {
    if (acceptanceInFlight.current.has(proposal.id)) return;
    acceptanceInFlight.current.add(proposal.id);
    setAccepting([...acceptanceInFlight.current]);
    const key = agentStorageKey("accept", proposal.id, storageOwner);
    let command: AcceptProposal = { commandId: agentApi.newCommandId(), proposalDigest: proposal.digest };
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved) as AcceptProposal;
        if (parsed.proposalDigest === proposal.digest) command = parsed;
        else localStorage.setItem(key, JSON.stringify(command));
      } else {
        localStorage.setItem(key, JSON.stringify(command));
      }
    } catch { /* 本次内存请求仍有命令身份。 */ }
    try {
      await agentApi.acceptProposal(proposal.id, command);
      localStorage.removeItem(key);
      await callbacksRef.current.onRefreshSnapshot(proposal.conversationId);
    } catch (error) {
      if (error instanceof AgentApiError && error.payload.status < 500) {
        localStorage.removeItem(key);
        if (error.payload.status === 409 && error.payload.code === "RUN_BUSY") {
          if (activeIdRef.current === proposal.conversationId) {
            callbacksRef.current.onActionError("这次确认未受理。提交时同一作品还有制作未结束，请先查看制作记录。");
          }
          await callbacksRef.current.onRefreshSnapshot(proposal.conversationId);
          return;
        }
        void callbacksRef.current.onRefreshSnapshot(proposal.conversationId);
      }
      if (activeIdRef.current === proposal.conversationId) {
        callbacksRef.current.onActionError(
          error instanceof Error ? error.message : "确认结果未返回，可用原请求重试。",
        );
      }
    } finally {
      acceptanceInFlight.current.delete(proposal.id);
      setAccepting([...acceptanceInFlight.current]);
    }
  }, [storageOwner, activeIdRef]);

  const rebindProposal = useCallback(async (
    proposal: Proposal,
    changes: RebindProposal["changes"],
  ): Promise<Proposal> => {
    if (rebindInFlight.current.has(proposal.id)) {
      throw new Error("正在更新该提案的报价，请稍候。");
    }
    const cmdKey = `${proposal.id}:${proposal.digest}:${JSON.stringify(changes)}`;
    const commandId = rebindCommands.current.get(cmdKey) ?? agentApi.newCommandId();
    rebindCommands.current.set(cmdKey, commandId);
    rebindInFlight.current.add(proposal.id);
    setRebindingIds([...rebindInFlight.current]);
    setRebindBlockedByProposal(current => {
      if (!(proposal.id in current)) return current;
      const next = { ...current };
      delete next[proposal.id];
      return next;
    });
    try {
      const updated = await agentApi.rebindProposal(proposal.id, {
        commandId,
        expectedDigest: proposal.digest,
        changes,
      });
      for (const key of [...rebindCommands.current.keys()]) {
        if (key.startsWith(`${proposal.id}:`)) rebindCommands.current.delete(key);
      }
      callbacksRef.current.onProposalUpdated(proposal.conversationId, updated);
      // 非空草稿保留原绑定 digest，防止未发送的「确认制作」被静默套用到新模型与新报价；空草稿可安全同步。
      callbacksRef.current.onSyncEmptyProposalDigest(proposal.conversationId, proposal.id, updated.digest);
      setBudgetAttempt(n => n + 1);
      return updated;
    } catch (error) {
      if (activeIdRef.current === proposal.conversationId) {
        const kind: ProposalRebindBlockKind = isRetryableRebindError(error) ? "unknown" : "rejected";
        setRebindBlockedByProposal(current => ({ ...current, [proposal.id]: { digest: proposal.digest, kind } }));
      }
      if (error instanceof AgentApiError && error.payload.status < 500) {
        rebindCommands.current.delete(cmdKey);
        void callbacksRef.current.onRefreshSnapshot(proposal.conversationId);
      }
      throw error;
    } finally {
      rebindInFlight.current.delete(proposal.id);
      setRebindingIds([...rebindInFlight.current]);
    }
  }, [activeIdRef]);

  const clearRebindError = useCallback((proposalId: string) => {
    setRebindBlockedByProposal(current => {
      if (!(proposalId in current)) return current;
      const next = { ...current };
      delete next[proposalId];
      return next;
    });
  }, []);

  const reconcileRebind = useCallback(async (proposal: Proposal): Promise<boolean> => {
    const ok = await callbacksRef.current.onRefreshSnapshot(proposal.conversationId);
    if (ok) clearRebindError(proposal.id);
    return ok;
  }, [clearRebindError]);

  return {
    proposalsOpen,
    proposalTarget,
    proposalDrafts: proposalDraftsRef.current,
    cardProposals,
    replyProposal,
    replyProposalBlock,
    confirmationBlocked,
    stageProposalsActive,
    stageHostedProposalIds,
    accepting,
    rebindingIds,
    budget,
    budgetRemaining,
    setProposalsOpen: handleProposalsOpenChange,
    openProposalTarget,
    locateProposal,
    evaluateReplyProposalBlock,
    acceptProposal,
    rebindProposal,
    clearRebindError,
    reconcileRebind,
    retryBudget,
    resetForConversation,
  };
}
