import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type {
  ArtifactHead,
  ArtifactRevision,
  Bootstrap,
  Proposal,
  Run,
  Work,
} from "../../shared/agent/generated/contracts.js";
import type { FramePage } from "./frame-pages.js";
import type { StageChatTarget } from "./WorkStagePanel.js";
import { agentApi } from "./api.js";
import {
  EMPTY_DRAFT_TARGET,
  evaluateComposerBind,
  extractInlinePausedRef,
  hasUserDraftContent,
  isConflictSnapshotCurrent,
  normalizeTargetTimeClock,
  proposalReplyBind,
  stageComposeBind,
  stageTargetBind,
  type ComposerBindConflictSnapshot,
  type ComposerBindPrefillFact,
  type DraftTargetFields,
  type NormalizedComposerBind,
} from "./composer-bind.js";
import { legacyDraftSendId } from "./draft-send.js";
import {
  applyPausedAnchorQuoteToDraft,
  formatScopedItemLabel,
  type PlaybackAnchor,
  type StageComposeAction,
} from "./work-workbench-model.js";
import {
  clearDraft,
  loadDraftText,
  loadEditableDraft,
  mergeLibraryPicks,
  saveComposerDraft,
  type DraftState,
  type LibraryPick,
} from "./workspace-state.js";

const EMPTY_DRAFT: DraftState = { text: "", targetArtifactId: null, targetRevisionId: null };

export interface UseComposerDraftOptions {
  conversationId: string | null;
  storageOwner: string | undefined;
  page: FramePage;
  works: readonly Work[];
  artifacts: readonly ArtifactHead[];
  proposals: readonly Proposal[];
  runs: readonly Run[];
  revisionCache: Readonly<Record<string, ArtifactRevision>>;
  skills: readonly Bootstrap["skills"][number][];
  skillMutationActive: boolean;
  authLostRef: MutableRefObject<boolean>;
  /** 仅当 composer 归属当前路由且未处于建会话过渡期时允许写入。 */
  ownsComposer: () => boolean;
  /** 欢迎页上传刚绑定新会话、路由尚未提交前，将输入直接落到目标会话草稿，避免粘贴丢字。 */
  resolveDraftId?: () => string;
  /** 检查当前是否有首页已确认排队上传仍需沿用其 draftSendId。 */
  hasQueuedWelcomeUpload: () => boolean;
  isCompactWork: () => boolean;
  isChatHidden: () => boolean;
  onShowChat: () => void;
  onScheduleComposerFocus: () => void;
  onSetPage: (page: FramePage) => void;
  onSelectSkill: (skillId: string | null) => void;
  onClearSkillNotice: () => void;
  onSetActionError: (message: string) => void;
}

/**
 * 聊天草稿、目标绑定、冲突快照与暂停锚点的唯一所有者。
 * 沿用 composer-bind.ts 的纯判定，消除主组件多处分散写草稿的重复路径与双状态。
 */
export function useComposerDraft(options: UseComposerDraftOptions) {
  const {
    conversationId,
    storageOwner,
    page,
    works,
    artifacts,
    proposals,
    runs,
    revisionCache,
    skills,
    skillMutationActive,
    authLostRef,
  } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const draftId = conversationId ?? "new";

  const [drafts, setDrafts] = useState<Record<string, DraftState> & { new: DraftState }>(() => ({
    new: loadEditableDraft("new", storageOwner) ?? EMPTY_DRAFT,
  }));
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  const prefilledDraftRef = useRef<ComposerBindPrefillFact | null>(null);
  const [pendingBindConflict, setPendingBindConflict] = useState<{
    snapshot: ComposerBindConflictSnapshot;
    bind: NormalizedComposerBind;
    message: string;
  } | null>(null);
  const [playbackAnchor, setPlaybackAnchor] = useState<PlaybackAnchor | null>(null);

  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissedText, setSlashDismissedText] = useState<string | null>(null);
  // 部分浏览器/输入法在 keydown preventDefault 后仍补发换行输入，确认斜杠项后屏蔽该次残留换行。
  const suppressNextNewline = useRef(false);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const composerMetrics = useRef<{ text: string; lineCount: number; height: number }>({
    text: "",
    lineCount: 1,
    height: 0,
  });

  const pendingDraftSaves = useRef(
    new Map<string, { draft: DraftState; ownerId: string | undefined; timer: number }>(),
  );

  const cancelAllDraftSaves = useCallback(() => {
    for (const pending of pendingDraftSaves.current.values()) {
      window.clearTimeout(pending.timer);
    }
    pendingDraftSaves.current.clear();
  }, []);

  const cancelDraftSave = useCallback((id: string) => {
    const pending = pendingDraftSaves.current.get(id);
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingDraftSaves.current.delete(id);
  }, []);

  const flushDraftSaves = useCallback((targetId?: string) => {
    if (authLostRef.current) {
      cancelAllDraftSaves();
      return;
    }
    if (targetId !== undefined) {
      const pending = pendingDraftSaves.current.get(targetId);
      if (!pending) return;
      window.clearTimeout(pending.timer);
      pendingDraftSaves.current.delete(targetId);
      saveComposerDraft(targetId, pending.draft, pending.ownerId);
      return;
    }
    for (const [id, pending] of pendingDraftSaves.current) {
      window.clearTimeout(pending.timer);
      saveComposerDraft(id, pending.draft, pending.ownerId);
    }
    pendingDraftSaves.current.clear();
  }, [authLostRef, cancelAllDraftSaves]);

  const scheduleDraftSave = useCallback((id: string, draft: DraftState) => {
    cancelDraftSave(id);
    if (authLostRef.current) return;
    const timer = window.setTimeout(() => {
      pendingDraftSaves.current.delete(id);
      if (!authLostRef.current) saveComposerDraft(id, draft, storageOwner);
    }, 300);
    pendingDraftSaves.current.set(id, { draft, ownerId: storageOwner, timer });
  }, [authLostRef, cancelDraftSave, storageOwner]);

  const readLiveDraft = useCallback((id: string): DraftState | null => (
    pendingDraftSaves.current.get(id)?.draft ?? draftsRef.current[id] ?? loadDraftText(id, storageOwner)
  ), [storageOwner]);

  useEffect(() => {
    if (page !== "chat") flushDraftSaves();
  }, [page, flushDraftSaves]);

  useEffect(() => {
    const flushAll = () => flushDraftSaves();
    window.addEventListener("beforeunload", flushAll);
    window.addEventListener("pagehide", flushAll);
    return () => {
      window.removeEventListener("beforeunload", flushAll);
      window.removeEventListener("pagehide", flushAll);
      flushDraftSaves();
    };
  }, [flushDraftSaves]);

  const currentDraft = drafts[draftId] ?? EMPTY_DRAFT;
  const visibleDraftSendId = currentDraft.draftSendId ?? legacyDraftSendId;

  const updateDraftFor = useCallback((
    id: string,
    update: Partial<DraftState> | ((draft: DraftState) => Partial<DraftState> | null),
    immediate = true,
  ) => {
    const draftSendId = agentApi.newCommandId();
    setDrafts(current => {
      const base = current[id] ?? loadDraftText(id, storageOwner) ?? EMPTY_DRAFT;
      const patch = typeof update === "function" ? update(base) : update;
      if (patch === null) return current;
      // 首页已确认的上传用草稿 ID 建会话；绑定前继续打字沿用这次创建身份。
      const bindingId = id === "new" && callbacksRef.current.hasQueuedWelcomeUpload()
        ? base.draftSendId
        : undefined;
      const next = { ...base, ...patch, draftSendId: bindingId ?? draftSendId };
      if (immediate) {
        cancelDraftSave(id);
        if (!authLostRef.current) saveComposerDraft(id, next, storageOwner);
      } else {
        scheduleDraftSave(id, next);
      }
      return { ...current, [id]: next };
    });
  }, [authLostRef, cancelDraftSave, scheduleDraftSave, storageOwner]);

  const updateDraft = useCallback((
    update: Partial<DraftState> | ((draft: DraftState) => Partial<DraftState> | null),
    immediate = true,
  ) => {
    if (!callbacksRef.current.ownsComposer()) return false;
    updateDraftFor(callbacksRef.current.resolveDraftId?.() ?? draftId, update, immediate);
    return true;
  }, [draftId, updateDraftFor]);

  const updateDraftText = useCallback((text: string) => {
    prefilledDraftRef.current = null;
    setPendingBindConflict(current => (current ? null : current));
    updateDraft({ text }, false);
  }, [updateDraft]);

  const unbindTarget = useCallback(() => {
    setPendingBindConflict(null);
    updateDraft(draft => ({
      ...EMPTY_DRAFT_TARGET,
      proposalId: draft.proposalId ?? null,
      proposalDigest: draft.proposalDigest ?? null,
    }));
  }, [updateDraft]);

  const clearProposalRef = useCallback(() => {
    setPendingBindConflict(null);
    updateDraft({ proposalId: null, proposalDigest: null });
  }, [updateDraft]);

  const removeLibrarySelection = useCallback((index: number) => {
    updateDraft(draft => ({ librarySelections: draft.librarySelections?.filter((_, i) => i !== index) ?? [] }));
  }, [updateDraft]);

  const mergeDraftLibraryPicks = useCallback((picks: LibraryPick[]) => {
    updateDraft(draft => ({ librarySelections: mergeLibraryPicks(draft.librarySelections, picks) }));
  }, [updateDraft]);

  const bringLibraryPicks = useCallback((picks: LibraryPick[]) => {
    if (!callbacksRef.current.ownsComposer() || !picks.length) return;
    updateDraft(draft => ({ librarySelections: mergeLibraryPicks(draft.librarySelections, picks) }));
    callbacksRef.current.onSetPage("chat");
  }, [updateDraft]);

  const formatSegmentSuffix = useCallback((segment: { runId: string; segmentId: string } | null | undefined) => {
    if (!segment) return "";
    const run = runs.find(item => item.id === segment.runId);
    const segTitle = run?.segments.find(item => item.segmentId === segment.segmentId)?.title?.trim();
    return segTitle ? ` · 片段「${segTitle}」` : " · 片段";
  }, [runs]);

  const describeTargetFields = useCallback((fields: DraftTargetFields, fallbackText = ""): string => {
    if (fields.proposalId) {
      const proposal = proposals.find(item => item.id === fields.proposalId);
      return proposal ? `提案《${proposal.spec.title}》` : "已选提案";
    }
    if (fields.targetLabel) return fields.targetLabel;
    if (fields.targetArtifactId) {
      const workTitle = fields.targetWorkId ? works.find(work => work.id === fields.targetWorkId)?.title ?? null : null;
      const artifact = artifacts.find(item => item.id === fields.targetArtifactId);
      const base = formatScopedItemLabel(workTitle, artifact?.title ?? "已选作品");
      const rev = fields.targetRevisionId ? revisionCache[`${fields.targetArtifactId}:${fields.targetRevisionId}`] : undefined;
      const ver = rev ? ` v${rev.revisionNumber}` : "";
      const clock = normalizeTargetTimeClock(fields.targetTimeSec);
      return `${base}${ver}${clock ? ` · ${clock}` : ""}${formatSegmentSuffix(fields.targetSegment)}`;
    }
    return extractInlinePausedRef(fallbackText) ?? "";
  }, [proposals, works, artifacts, revisionCache, formatSegmentSuffix]);

  // 舞台、单产物与提案回复共用的唯一目标绑定入口：冲突时保留原草稿并锁快照，绝不暗换或误清附件/提案/Skill。
  const applyBind = useCallback((
    bind: NormalizedComposerBind,
    bindOptions?: { forceReplace?: boolean; openChat?: boolean; focusComposer?: boolean },
  ) => {
    const cb = callbacksRef.current;
    if (!cb.ownsComposer()) return;
    const activeDraft = draftsRef.current[draftId] ?? EMPTY_DRAFT;
    const result = evaluateComposerBind({
      draft: activeDraft,
      draftId,
      bind,
      prefillFact: prefilledDraftRef.current,
      forceReplace: Boolean(bindOptions?.forceReplace),
    });
    if (result.outcome === "conflict") {
      const currentSummary = describeTargetFields(activeDraft, activeDraft.text);
      const nextSummary = describeTargetFields(bind.target) || bind.incomingText.slice(0, 24);
      setPendingBindConflict({
        snapshot: { draftId, text: activeDraft.text, draftSendId: activeDraft.draftSendId },
        bind,
        message: currentSummary
          ? `输入框已有「${currentSummary}」的草稿，未切换到「${nextSummary}」。`
          : `输入框已有未发送草稿，未切换到「${nextSummary}」。`,
      });
      cb.onShowChat();
      return;
    }
    setPendingBindConflict(null);
    prefilledDraftRef.current = result.nextPrefillText !== null ? { draftId, text: result.nextPrefillText } : null;
    if (Object.keys(result.patch).length > 0) updateDraft(result.patch);
    if (result.clearSkill) cb.onSelectSkill(null);
    if (bindOptions?.openChat) cb.onShowChat();
    if (bindOptions?.focusComposer) {
      if (cb.isChatHidden()) cb.onScheduleComposerFocus();
      else composerInput.current?.focus();
    }
  }, [draftId, describeTargetFields, updateDraft]);

  const bindArtifactTarget = useCallback((
    artifact: ArtifactHead,
    revisionId: string,
    feedbackText?: string | null,
  ) => {
    applyBind(
      stageTargetBind({
        artifactId: artifact.id,
        revisionId,
        workId: artifact.workId ?? null,
        feedbackText: feedbackText ?? null,
      }),
      { openChat: true, focusComposer: !callbacksRef.current.isCompactWork() },
    );
  }, [applyBind]);

  const bindStageTarget = useCallback((target: StageChatTarget) => {
    applyBind(stageTargetBind(target), { openChat: true, focusComposer: !callbacksRef.current.isCompactWork() });
  }, [applyBind]);

  const composeFromStage = useCallback((action: StageComposeAction) => {
    applyBind(stageComposeBind(action), { openChat: true, focusComposer: !callbacksRef.current.isCompactWork() });
  }, [applyBind]);

  const replyToProposal = useCallback((proposal: Proposal) => {
    applyBind(proposalReplyBind(proposal), { openChat: true, focusComposer: !callbacksRef.current.isCompactWork() });
  }, [applyBind]);

  const visibleBindConflict = pendingBindConflict
    && isConflictSnapshotCurrent(pendingBindConflict.snapshot, draftId, currentDraft)
    && hasUserDraftContent(currentDraft, draftId, prefilledDraftRef.current)
    ? pendingBindConflict
    : null;

  useEffect(() => {
    setPendingBindConflict(null);
    if (prefilledDraftRef.current && prefilledDraftRef.current.draftId !== draftId) {
      prefilledDraftRef.current = null;
    }
  }, [draftId]);

  useEffect(() => {
    if (pendingBindConflict && !isConflictSnapshotCurrent(pendingBindConflict.snapshot, draftId, currentDraft)) {
      setPendingBindConflict(null);
    }
  }, [pendingBindConflict, draftId, currentDraft]);

  const confirmPendingBind = useCallback(() => {
    if (!pendingBindConflict) return;
    const liveDraft = draftsRef.current[draftId] ?? EMPTY_DRAFT;
    if (!isConflictSnapshotCurrent(pendingBindConflict.snapshot, draftId, liveDraft)) {
      setPendingBindConflict(null);
      return;
    }
    const { bind } = pendingBindConflict;
    setPendingBindConflict(null);
    applyBind(bind, { forceReplace: true, openChat: true, focusComposer: !callbacksRef.current.isCompactWork() });
  }, [pendingBindConflict, draftId, applyBind]);

  const dismissPendingBind = useCallback(() => setPendingBindConflict(null), []);

  // 显式切到当前版提案引用（绝不代发）：普通讨论保留原文，旧版明确确认清空正文防误发到新报价。
  const adoptCurrentReplyProposal = useCallback((proposal: Proposal, clearConfirmationText: boolean) => {
    updateDraft(draft => {
      if (draft.proposalId !== proposal.id) return null;
      return {
        proposalDigest: proposal.digest,
        ...(clearConfirmationText ? { text: "" } : {}),
      };
    });
    composerInput.current?.focus();
  }, [updateDraft]);

  const syncEmptyProposalDigest = useCallback((targetConversationId: string, proposalId: string, nextDigest: string) => {
    updateDraftFor(
      targetConversationId,
      draft => (draft.proposalId === proposalId && !draft.text.trim() ? { proposalDigest: nextDigest } : null),
      true,
    );
  }, [updateDraftFor]);

  const quotePausedAnchor = useCallback((anchorContext: {
    artifacts: readonly ArtifactHead[];
    works: readonly Work[];
    runs: readonly Run[];
  }) => {
    setPendingBindConflict(null);
    const before = draftsRef.current[draftId] ?? EMPTY_DRAFT;
    const wasEmptyOrPrefill = !hasUserDraftContent(before, draftId, prefilledDraftRef.current);
    const patch = applyPausedAnchorQuoteToDraft(before, playbackAnchor, anchorContext);
    if (!patch) return;
    prefilledDraftRef.current = wasEmptyOrPrefill && typeof patch.text === "string"
      ? { draftId, text: patch.text }
      : null;
    updateDraft(patch);
  }, [draftId, playbackAnchor, updateDraft]);

  const prefillSwitchTextModel = useCallback((modelId: string) => {
    const cleanId = modelId.trim();
    if (!cleanId) return;
    updateDraft(draft => {
      const existing = draft.text;
      const trimmed = existing.trim();
      if (!trimmed || /^切换到\s+[A-Za-z0-9][A-Za-z0-9._-]{0,79}\s*$/u.test(trimmed)) {
        return { text: `切换到 ${cleanId}` };
      }
      const prefixed = /^切换到\s+[A-Za-z0-9][A-Za-z0-9._-]{0,79}，请继续处理：\n([\s\S]*)$/u.exec(existing);
      if (prefixed) {
        return { text: `切换到 ${cleanId}，请继续处理：\n${prefixed[1]}` };
      }
      return { text: `切换到 ${cleanId}，请继续处理：\n${existing}` };
    }, false);
    composerInput.current?.focus();
  }, [updateDraft]);

  const prepareSimulatedProposal = useCallback((artifact: ArtifactHead, revisionId: string) => {
    const activeDraft = draftsRef.current[draftId] ?? EMPTY_DRAFT;
    if (activeDraft.text.trim()) {
      callbacksRef.current.onSetActionError("输入框还有草稿，请先处理这条消息，再准备制作提案。");
      return;
    }
    setPendingBindConflict(null);
    prefilledDraftRef.current = null;
    updateDraft({
      ...EMPTY_DRAFT_TARGET,
      text: "按这份准备制作提案，先不要开始",
      targetArtifactId: artifact.id,
      targetRevisionId: revisionId,
    });
    composerInput.current?.focus();
  }, [draftId, updateDraft]);

  const ensureConversationDraftLoaded = useCallback((id: string) => {
    const stored = loadEditableDraft(id, storageOwner);
    setDrafts(current => ({ ...current, [id]: current[id] ?? stored ?? EMPTY_DRAFT }));
  }, [storageOwner]);

  const clearConversationDraft = useCallback((id: string) => {
    cancelDraftSave(id);
    clearDraft(id, storageOwner);
    setDrafts(current => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, [cancelDraftSave, storageOwner]);

  const replaceConversationDraft = useCallback((
    id: string,
    draft: DraftState,
    options?: { clearWelcome?: boolean; persist?: boolean; preserveExisting?: boolean },
  ) => {
    if (options?.persist && !authLostRef.current) saveComposerDraft(id, draft, storageOwner);
    setDrafts(current => ({
      ...current,
      [id]: options?.preserveExisting ? (current[id] ?? draft) : draft,
      ...(options?.clearWelcome ? { new: EMPTY_DRAFT } : {}),
    }));
  }, [authLostRef, storageOwner]);

  const reloadAcceptedDraft = useCallback((id: string, submittedId: string) => {
    setDrafts(current => {
      const local = current[id];
      if (!local || (local.draftSendId ?? legacyDraftSendId) !== submittedId) return current;
      cancelDraftSave(id);
      return { ...current, [id]: loadEditableDraft(id, storageOwner) ?? EMPTY_DRAFT };
    });
  }, [cancelDraftSave, storageOwner]);

  // 旧格式（无 sharedId）发送完成后的草稿消费，仅当当前输入仍与发出内容一致时清空。
  const consumeLegacySentDraft = useCallback((params: {
    id: string;
    mode: "new" | "steer";
    reusing: boolean;
    commandText: string;
    draftText: string;
    submittedTarget: { artifactId: string; revisionId: string; workId?: string | null; segment?: { runId: string; segmentId: string } | null } | null;
    commandProposalRef: { proposalId: string; digest: string } | null;
    draftLibrarySelections: LibraryPick[] | undefined;
    storedTextAtSubmit: string | undefined;
    hasRemainingUploads: boolean;
  }) => {
    const {
      id, mode, reusing, commandText, draftText, submittedTarget, commandProposalRef,
      draftLibrarySelections, storedTextAtSubmit, hasRemainingUploads,
    } = params;
    setDrafts(current => {
      const pending = current[id];
      const saved = loadDraftText(id, storageOwner);
      if (reusing && mode === "new" && saved?.draftSendId !== undefined) return current;
      if ((pending?.text.trim() !== commandText && pending?.text.trim() !== draftText.trim())
        || pending.targetArtifactId !== (submittedTarget?.artifactId ?? null)
        || pending.targetRevisionId !== (submittedTarget?.revisionId ?? null)
        || (pending.targetWorkId ?? null) !== (submittedTarget?.workId ?? null)
        || JSON.stringify(pending.targetSegment ?? null) !== JSON.stringify(submittedTarget?.segment ?? null)
        || (pending.proposalId ?? null) !== (commandProposalRef?.proposalId ?? null)
        || (pending.proposalDigest ?? null) !== (commandProposalRef?.digest ?? null)
        || JSON.stringify(pending.librarySelections ?? []) !== JSON.stringify(draftLibrarySelections ?? [])) {
        return current;
      }
      const keepPicks = mode === "new" ? [] : pending.librarySelections ?? [];
      const reset: DraftState = { ...EMPTY_DRAFT_TARGET, text: "", librarySelections: keepPicks };
      cancelDraftSave(id);
      if (saved && saved.text !== storedTextAtSubmit && saved.text.trim() !== commandText) return { ...current, [id]: saved };
      if (keepPicks.length || hasRemainingUploads) saveComposerDraft(id, reset, storageOwner);
      else clearDraft(id, storageOwner);
      return { ...current, [id]: reset };
    });
  }, [cancelDraftSave, storageOwner]);

  // 零多余回流的输入区自适应高度：文本/行数未变化或短单行未曾撑高时不读 scrollHeight。
  useEffect(() => {
    const element = composerInput.current;
    const text = currentDraft.text;
    const prev = composerMetrics.current;
    if (!element || text === prev.text) return;
    const lineCount = text.length === 0 ? 1 : text.split("\n").length;
    if (text.length === 0) {
      if (prev.height !== 0) element.style.height = "";
      composerMetrics.current = { text: "", lineCount: 1, height: 0 };
      return;
    }
    if (lineCount === 1 && text.length < 48 && prev.height === 0) {
      composerMetrics.current = { text, lineCount: 1, height: 0 };
      return;
    }
    const shrinking = lineCount < prev.lineCount || text.length < prev.text.length;
    if (!shrinking && lineCount === prev.lineCount && prev.height > 0 && Math.abs(text.length - prev.text.length) < 12) {
      composerMetrics.current = { text, lineCount, height: prev.height };
      return;
    }
    if (shrinking) element.style.height = "auto";
    const scrollHeight = element.scrollHeight;
    const nextHeight = scrollHeight > 62 ? Math.min(160, scrollHeight) : 0;
    if (nextHeight !== prev.height || shrinking) {
      const nextStyle = nextHeight === 0 ? "" : `${nextHeight}px`;
      if (element.style.height !== nextStyle) element.style.height = nextStyle;
    }
    composerMetrics.current = { text, lineCount, height: nextHeight };
  }, [currentDraft.text]);

  const slashMatch = !currentDraft.proposalId && !skillMutationActive && skills.length
    ? /^\/([^\s]*)$/.exec(currentDraft.text)
    : null;
  const slashQuery = slashMatch ? slashMatch[1]!.toLowerCase() : null;
  const matchedSlashSkills = slashQuery !== null && slashDismissedText !== currentDraft.text
    ? skills
      .filter(skill => !slashQuery || skill.name.toLowerCase().includes(slashQuery) || skill.id.toLowerCase().includes(slashQuery))
      .slice(0, 6)
    : [];
  const activeSlashIndex = matchedSlashSkills.length ? Math.min(slashIndex, matchedSlashSkills.length - 1) : 0;

  const selectSlashSkill = useCallback((selectedSkillId: string, viaEnterKey = false) => {
    suppressNextNewline.current = viaEnterKey;
    callbacksRef.current.onSelectSkill(selectedSkillId);
    callbacksRef.current.onClearSkillNotice();
    setSlashIndex(0);
    setSlashDismissedText(null);
    updateDraftText("");
    composerInput.current?.focus();
  }, [updateDraftText]);

  const resetSlashMenu = useCallback(() => {
    setSlashIndex(0);
    setSlashDismissedText(null);
  }, []);

  const targetWorkTitle = currentDraft.targetWorkId
    ? works.find(work => work.id === currentDraft.targetWorkId)?.title ?? null
    : null;
  const targetSegmentLabel = formatSegmentSuffix(currentDraft.targetSegment);

  return {
    draftId,
    draft: currentDraft,
    draftsRef,
    visibleDraftSendId,
    playbackAnchor,
    setPlaybackAnchor,
    visibleBindConflict,
    targetWorkTitle,
    targetSegmentLabel,
    composerInput,
    suppressNextNewline,
    matchedSlashSkills,
    activeSlashIndex,
    setSlashIndex,
    setSlashDismissedText,
    resetSlashMenu,
    selectSlashSkill,
    updateDraftFor,
    updateDraft,
    updateDraftText,
    unbindTarget,
    clearProposalRef,
    removeLibrarySelection,
    mergeDraftLibraryPicks,
    bringLibraryPicks,
    applyBind,
    bindArtifactTarget,
    bindStageTarget,
    composeFromStage,
    replyToProposal,
    confirmPendingBind,
    dismissPendingBind,
    adoptCurrentReplyProposal,
    syncEmptyProposalDigest,
    quotePausedAnchor,
    prefillSwitchTextModel,
    prepareSimulatedProposal,
    ensureConversationDraftLoaded,
    clearConversationDraft,
    replaceConversationDraft,
    reloadAcceptedDraft,
    consumeLegacySentDraft,
    flushDraftSaves,
    cancelDraftSave,
    cancelAllDraftSaves,
    readLiveDraft,
  };
}
