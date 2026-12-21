import { useEffect, useState } from "react";
import type { OperationSpec, Proposal, RebindProposal, Run } from "../../shared/agent/generated/contracts.js";

export type ProposalCardData = Proposal & { blockingRun?: Pick<Run, "id" | "title" | "state"> };

export interface ProposalFocusTarget {
  workId: string | null;
  proposalId: string;
}

export type ProposalRebindBlockKind = "rejected" | "unknown";

export interface ProposalUiDraft {
  digest: string;
  editingModels: boolean;
  scopeOpen: boolean;
  rebindError: string;
  rebindKind: ProposalRebindBlockKind | null;
  failedChanges: RebindProposal["changes"] | null;
}

export type ProposalUiDraftStore = Map<string, ProposalUiDraft>;

export const PROPOSAL_STATE_LABEL = {
  ready: "待确认",
  stale: "需重新准备",
  expired: "已过期",
  accepted: "已受理",
} as const;

export interface ProposalRuntimeMeta {
  expired: boolean;
  quoteExpired: boolean;
  ready: boolean;
  blockingRun: ProposalCardData["blockingRun"];
  earliestQuoteExpiry: number | null;
  statusLabel: string;
  /** 折叠摘要只展示不会随前端时钟漂移的稳定状态；时效中的 ready 交由唯一完整卡实时展示。 */
  summaryStatusLabel: string | null;
  recordId: string | undefined;
}

export function matchProposalFocusTarget(
  proposals: readonly Pick<Proposal, "id" | "spec">[],
  target: ProposalFocusTarget | null | undefined,
): string | null {
  if (!target) return null;
  return proposals.find(proposal => proposal.id === target.proposalId && proposal.spec.workId === target.workId)?.id ?? null;
}

export function proposalDraftKey(proposal: Pick<Proposal, "conversationId" | "id">): string {
  return `${proposal.conversationId}:${proposal.id}`;
}

export function isRetryableRebindError(error: unknown): boolean {
  if (error && typeof error === "object" && "payload" in error) {
    const status = (error as { payload?: { status?: unknown } }).payload?.status;
    if (typeof status === "number") {
      return status >= 500 || status === 408 || status === 429;
    }
  }
  return true;
}

export function nextProposalDeadline(
  target: ProposalCardData | readonly ProposalCardData[] | null | undefined,
  now = Date.now(),
): number | null {
  const list = !target ? [] : Array.isArray(target) ? target : [target];
  let earliest: number | null = null;
  for (const proposal of list) {
    const { earliestQuoteExpiry } = proposalRuntimeMeta(proposal, now);
    for (const ts of [Date.parse(proposal.expiresAt), earliestQuoteExpiry ?? Number.NaN]) {
      if (Number.isFinite(ts) && ts > now && (earliest === null || ts < earliest)) earliest = ts;
    }
  }
  return earliest;
}

/** 卡片、审阅入口与聊天回复共用的轻量到期时钟：每次渲染按实际 Date.now() 判定，仅针对最近将到期时点单次唤醒。 */
export function useProposalClock(
  target: ProposalCardData | readonly ProposalCardData[] | null | undefined,
): number {
  const [, setTick] = useState(0);
  const now = Date.now();
  const nextDeadline = nextProposalDeadline(target, now);
  useEffect(() => {
    if (nextDeadline === null) return;
    const delay = Math.max(0, nextDeadline - Date.now()) + 50;
    const timer = window.setTimeout(() => setTick(n => n + 1), Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [nextDeadline]);
  return now;
}

export function isExactProposalConfirmationText(text: string): boolean {
  return ["开始制作", "按这份开始", "确认制作"].includes(text.normalize("NFKC").trim().replace(/[。.]$/, ""));
}

export function describeReplyProposalBlock(params: {
  proposalId: string | null | undefined;
  proposalDigest: string | null | undefined;
  proposal: ProposalCardData | undefined;
  rebinding: boolean;
  rebindBlockKind: ProposalRebindBlockKind | null;
  now?: number;
}): { notice: string | null; needsReview: boolean; digestChanged: boolean; blocksAllSend: boolean } {
  const { proposalId, proposalDigest, proposal, rebinding, rebindBlockKind, now = Date.now() } = params;
  if (!proposalId) return { notice: null, needsReview: false, digestChanged: false, blocksAllSend: false };
  if (rebinding) return { notice: "报价更新中，暂不可确认；可继续讨论", needsReview: false, digestChanged: false, blocksAllSend: false };
  if (!proposal) return { notice: "提案状态待核实，暂不可确认；可继续讨论", needsReview: false, digestChanged: false, blocksAllSend: false };
  if (proposalDigest && proposal.digest !== proposalDigest) {
    return {
      notice: "提案已变更，原草稿绑定旧版",
      needsReview: true,
      digestChanged: true,
      blocksAllSend: true,
    };
  }
  if (rebindBlockKind === "unknown") {
    return {
      notice: "报价更新结果未确认；可继续讨论",
      needsReview: true,
      digestChanged: false,
      blocksAllSend: false,
    };
  }
  const meta = proposalRuntimeMeta(proposal, now);
  if (meta.expired) return { notice: "提案已过期，不可确认；可继续讨论", needsReview: false, digestChanged: false, blocksAllSend: false };
  if (proposal.state === "accepted") return { notice: "提案已受理，无需重复确认；可继续讨论", needsReview: false, digestChanged: false, blocksAllSend: false };
  if (proposal.state === "stale") return { notice: "提案需重新准备，不可确认；可继续讨论", needsReview: false, digestChanged: false, blocksAllSend: false };
  if (meta.quoteExpired) return { notice: "实时报价已过期；可继续讨论", needsReview: true, digestChanged: false, blocksAllSend: false };
  if (meta.blockingRun) {
    return { notice: `可继续讨论，等「${meta.blockingRun.title}」结束后再确认`, needsReview: false, digestChanged: false, blocksAllSend: false };
  }
  if (rebindBlockKind === "rejected") {
    return {
      notice: "模型未切换，仍保留原模型；可继续讨论",
      needsReview: true,
      digestChanged: false,
      blocksAllSend: false,
    };
  }
  if (proposal.acceptanceBlocker !== null) return { notice: "提案暂不可确认，请核对卡片提示；可继续讨论", needsReview: false, digestChanged: false, blocksAllSend: false };
  return { notice: null, needsReview: false, digestChanged: false, blocksAllSend: false };
}

export function proposalRuntimeMeta(proposal: ProposalCardData, now = Date.now()): ProposalRuntimeMeta {
  const quoteExpiries = proposal.spec.operations
    .filter((op): op is Extract<OperationSpec, { kind: "video" | "music" }> =>
      (op.kind === "video" || op.kind === "music") && op.model.providerId === "flow-browser")
    .map(op => op.externalQuote?.expiresAt ? Date.parse(op.externalQuote.expiresAt) : Number.NaN)
    .filter(Number.isFinite);
  const earliestQuoteExpiry = quoteExpiries.length ? Math.min(...quoteExpiries) : null;
  const expired = proposal.state === "expired" || (Date.parse(proposal.expiresAt) <= now && proposal.state !== "accepted");
  const quoteExpired = earliestQuoteExpiry !== null && earliestQuoteExpiry <= now && !expired && proposal.state !== "accepted";
  const ready = proposal.state === "ready" && !expired;
  const blockingRun = ready ? proposal.blockingRun : undefined;
  const statusLabel = expired
    ? "已过期"
    : quoteExpired
      ? "报价已过期"
      : blockingRun
        ? "暂不可确认"
        : PROPOSAL_STATE_LABEL[proposal.state];
  const summaryStatusLabel = expired
    ? "已过期"
    : proposal.state === "accepted" || proposal.state === "stale"
      ? PROPOSAL_STATE_LABEL[proposal.state]
      : blockingRun
        ? "暂不可确认"
        : null;
  return {
    expired,
    quoteExpired,
    ready,
    blockingRun,
    earliestQuoteExpiry,
    statusLabel,
    summaryStatusLabel,
    recordId: proposal.acceptedRunId ?? blockingRun?.id,
  };
}
