import { EventEmitter } from "node:events";
import { checkBudget } from "./studio-accounts.js";
import type {
  AcceptProposal, AdmissionReceipt, CancelReceipt, CancelRun, FrozenReviewTarget,
  LocalCreationReceipt, LocalCreationSpec, LocalRenderOperation, MessageInput, OperationRequest, RequestReceipt, Run,
  ToolRenderProject,
} from "../../shared/agent/generated/contracts.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { type EventHub, insertEvent } from "./event-log.js";
import {
  acceptanceBlockerFor, finalOutputIsVideo, getArtifactRow, getProposalRow, getRevisionRow, missingApprovalText, missingRequiredApprovals,
  normalizeOperationInputs, validateProductionAudio, verifyReviewInput, type QuoteCatalog, type RenderFileProbe,
} from "./artifact-store.js";
import {
  parseCreationState, requireWork, resolveContentSource, workInFlight, writeWorkState,
  type StoredReviewGroup, type StoredReviewItem,
} from "./creative-work.js";
import { checkCommandReceipt, emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq, requireActiveConversation, storeCommandReceipt, touchConversation } from "./conversation-store.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "./util.js";
import { getEditRestoreSource } from "./source-edit.js";
import { validatorFor } from "./validate.js";
import { formatFfmpegMemoryGuardResubmitBlockedMessage } from "./ffmpeg-memory-guard.js";
import { audioPodcastRenderCatalogEntry } from "./media-config.js";
import { ProductionBlobs } from "./production-blobs.js";
import { runRow, terminal, toRun, type RunRow } from "./production-store.js";
import {
  bindContinuationToRun,
  cancelContinuationForRun,
  findSameDelegationFfmpegMemoryGuardTrip,
  hasWaitingContinuationForRun,
} from "./director/continuation.js";
import { readRunContinuityDetail, type RunContinuityDetail } from "./director/run-continuity.js";

export type ProductionCrashPoint = "before-admission-commit" | "after-admission-commit" | "after-attempt-prepared" | "after-submit-started" | "before-result-commit" | "after-result-commit";
export type ProductionCrashHook = (point: ProductionCrashPoint) => void;

const DEFAULT_UNTITLED_CONVERSATION_TITLE = "新的会话";
const MEDIA_FILENAME_EXT_RE = /\.(?:mp4|mov|m4v|mkv|webm|avi|ts|mts|m2ts|png|jpe?g|webp|gif|bmp|heic|heif|wav|mp3|m4a|aac|flac|ogg|opus|srt|vtt|ass)$/iu;
const SENTENCE_PUNCT_RE = /[。！？!?，,；;：:、\n\r]/u;
const NATURAL_REQUEST_PREFIX_RE = /^(?:请|帮我|帮忙|麻烦|把|给|用|将|对|围绕|基于|我想|我要|能否|可以)/u;
const NATURAL_REQUEST_VERB_RE = /(?:帮我|请帮|剪成|剪辑|制作|生成|分析|看看|处理|识别|转写|配音|字幕|换成|替换|改为|改成|修改|调整|合并|拼接|加上|去掉|删除|导出)/u;
const CHINESE_IMPERATIVE_REQUEST_RE = /^(?:请帮我|请帮忙|帮我把|帮我|帮忙把|麻烦帮我|麻烦把|给我把|请把|能否帮我|可以帮我|我想把|我要把)/u;

function sanitizeConversationTitle(text: string, maxChars = 64): string {
  return [...text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim()]
    .slice(0, maxChars)
    .join("");
}

/** 判断标题是否明显是单个上传媒体/字幕文件名占位，避免误覆盖用户输入的自然语言需求。 */
export function isMediaFilenamePlaceholderTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (!MEDIA_FILENAME_EXT_RE.test(trimmed)) return false;
  if (SENTENCE_PUNCT_RE.test(trimmed)) return false;
  // 中文自然语言祈使句通常不含空格（如“请帮我剪辑宣传片.mp4”“帮我把片头换成hostA.mp4”），无论有无空白均不视为文件名占位。
  if (CHINESE_IMPERATIVE_REQUEST_RE.test(trimmed)) return false;
  if (NATURAL_REQUEST_PREFIX_RE.test(trimmed) && NATURAL_REQUEST_VERB_RE.test(trimmed)) return false;
  if (/\s/u.test(trimmed) && (NATURAL_REQUEST_PREFIX_RE.test(trimmed) || NATURAL_REQUEST_VERB_RE.test(trimmed))) {
    return false;
  }
  return true;
}

interface ConversationTitleSyncRow {
  id: string;
  owner_id: string;
  title: string;
  revision: number;
  archived_at?: string | null;
}

function isPlaceholderConversationTitle(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  currentTitle: string,
): boolean {
  if (currentTitle === DEFAULT_UNTITLED_CONVERSATION_TITLE) return true;
  // 若与本会话任一上传附件原始文件名（含 32 字符截断形态）一致，视为上传文件名占位。
  const uploadRows = stmt(
    db,
    `SELECT json_extract(r.content_json, '$.upload.fileName') AS file_name
     FROM artifacts a
     JOIN artifact_revisions r ON r.id = a.head_revision_id
     WHERE a.conversation_id = ? AND a.owner_id = ?
       AND json_extract(r.content_json, '$.upload.fileName') IS NOT NULL`,
  ).all(conversationId, ownerId) as Array<{ file_name: string | null }>;
  for (const row of uploadRows) {
    if (!row.file_name) continue;
    if (
      currentTitle === sanitizeConversationTitle(row.file_name, 32)
      || currentTitle === sanitizeConversationTitle(row.file_name, 64)
    ) {
      return true;
    }
  }
  return isMediaFilenamePlaceholderTitle(currentTitle);
}

/** 纯只读判定当前会话是否需要将占位标题同步为首个作品标题；无须更新时返回 null。 */
function findPendingFirstWorkTitleSync(
  db: AgentDatabase,
  conv: ConversationTitleSyncRow,
  workTitleOverride?: string,
): string | null {
  if (conv.archived_at) return null;

  // 若用户曾显式重命名过会话，严禁自动覆盖。
  const renamed = stmt(
    db,
    "SELECT 1 FROM command_receipts WHERE owner_id = ? AND target_id = ? AND operation = 'renameConversation' LIMIT 1",
  ).get(conv.owner_id, conv.id);
  if (renamed) return null;

  const firstWork = stmt(
    db,
    "SELECT title FROM works WHERE conversation_id = ? AND owner_id = ? ORDER BY rowid ASC LIMIT 1",
  ).get(conv.id, conv.owner_id) as { title: string } | undefined;
  const rawWorkTitle = firstWork?.title ?? workTitleOverride ?? "";
  const nextTitle = sanitizeConversationTitle(rawWorkTitle, 64);
  if (!nextTitle || nextTitle === DEFAULT_UNTITLED_CONVERSATION_TITLE || nextTitle === conv.title) {
    return null;
  }
  if (isMediaFilenamePlaceholderTitle(nextTitle)) return null;
  if (!isPlaceholderConversationTitle(db, conv.owner_id, conv.id, conv.title)) return null;
  return nextTitle;
}

/**
 * 首个作品定名后联动更新“默认/文件名占位”会话标题（供已处于写事务内的调用点直接调用）：
 * - 仅当会话未归档、从未调用过 renameConversation、当前标题仍为「新的会话」或上传文件名占位时生效；
 * - 始终锚定本会话首个有意义的作品标题，递增 conversations.revision 并写入 conversation.changed 事件；
 * - 绝不覆盖用户手工重命名或有意义首句需求形成的会话标题。
 */
export function syncConversationTitleFromFirstWork(
  db: AgentDatabase,
  now: string,
  ownerId: string,
  conversationId: string,
  workTitleOverride?: string,
): boolean {
  const conv = stmt(
    db,
    "SELECT id, owner_id, title, revision, archived_at FROM conversations WHERE id = ? AND owner_id = ?",
  ).get(conversationId, ownerId) as ConversationTitleSyncRow | undefined;
  if (!conv) return false;

  const nextTitle = findPendingFirstWorkTitleSync(db, conv, workTitleOverride);
  if (!nextTitle) return false;

  const info = stmt(
    db,
    `UPDATE conversations
     SET title = ?, revision = revision + 1, updated_at = ?
     WHERE id = ? AND owner_id = ? AND revision = ?
       AND NOT EXISTS (
         SELECT 1 FROM command_receipts
         WHERE owner_id = ? AND target_id = ? AND operation = 'renameConversation'
       )`,
  ).run(nextTitle, now, conversationId, ownerId, conv.revision, ownerId, conversationId);
  if (info.changes !== 1) return false;

  insertEvent(db, now, {
    ownerId,
    conversationId,
    kind: "conversation.changed",
    entityId: conversationId,
    entityVersion: conv.revision + 1,
  });
  return true;
}

/**
 * 按需同步占位会话标题：先执行纯只读 SELECT 快速短路（零写锁、零 BEGIN IMMEDIATE），
 * 仅确认确需更新时才开启 .immediate() 写事务复核并原子更新与发事件。
 */
export function syncConversationTitleForFirstWorkIfNeeded(
  db: AgentDatabase,
  clock: AgentClock,
  conversationId: string,
): boolean {
  if (!db.open || db.inTransaction) return false;
  const conv = stmt(
    db,
    "SELECT id, owner_id, title, revision, archived_at FROM conversations WHERE id = ?",
  ).get(conversationId) as ConversationTitleSyncRow | undefined;
  if (!conv) return false;
  if (!findPendingFirstWorkTitleSync(db, conv)) return false;
  return db.transaction(() =>
    syncConversationTitleFromFirstWork(db, clock(), conv.owner_id, conversationId),
  ).immediate();
}

export class ProductionService extends EventEmitter<{ work: [] }> {
  constructor(private readonly db: AgentDatabase, private readonly clock: AgentClock, private readonly hub: EventHub,
    private readonly catalog: () => QuoteCatalog, readonly blobs: ProductionBlobs,
    private readonly crash: ProductionCrashHook = () => {}, private readonly enabled = true) { super(); }

  accept(ownerId: string, proposalId: string, input: AcceptProposal): AdmissionReceipt {
    const check = validatorFor("AcceptProposal")(input);
    if (!check.ok) throw new AgentError("INVALID_INPUT", check.message);
    const result = this.db.transaction(() => {
      this.requireProposal(ownerId, proposalId);
      const key = { ownerId, operation: "acceptProposal", targetId: proposalId, commandId: input.commandId };
      const prior = checkCommandReceipt<AdmissionReceipt>(this.db, key, input);
      if (prior.kind === "replay") return { ...prior.receipt, replayed: true };
      const { run, replayed } = this.admit(ownerId, proposalId, input.proposalDigest, "proposal_button", input);
      if (!replayed) this.announceAdmission(run);
      const receipt: AdmissionReceipt = { receiptId: newAgentId("rcp"), replayed, run: toRun(this.db, run) };
      storeCommandReceipt(this.db, this.clock(), key, input, receipt);
      this.crash("before-admission-commit");
      return receipt;
    }).immediate();
    this.crash("after-admission-commit");
    if (!result.replayed) this.emit("work");
    this.hub.notifyCommitted(result.run.conversationId);
    return result;
  }

  acceptMessage(ownerId: string, conversationId: string, input: MessageInput): RequestReceipt {
    const result = this.db.transaction(() => {
      requireActiveConversation(this.db, ownerId, conversationId);
      const proposal = this.requireProposal(ownerId, input.proposalRef!.proposalId);
      if (proposal.conversation_id !== conversationId) throw new AgentError("NOT_FOUND", "当前会话中没有这个提案。");
      const key = { ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.commandId };
      const prior = checkCommandReceipt<RequestReceipt>(this.db, key, input);
      if (prior.kind === "replay") return { ...prior.receipt, replayed: true };
      const { run, replayed } = this.admit(ownerId, proposal.id, input.proposalRef!.digest, "bound_confirmation_message", input);
      const now = this.clock(), requestId = newAgentId("req"), messageId = newAgentId("msg");
      insertMessage(this.db, now, { id: messageId, ownerId, conversationId, requestId, role: "user", kind: "chat", state: "completed",
        text: input.text, target: null, createdSeq: nextSeq(this.db, "messages", conversationId),
        references: { ...emptyReferences(), proposalIds: [proposal.id], runIds: [run.id] } });
      insertQueuedRequest(this.db, now, { id: requestId, ownerId, conversationId, commandId: input.commandId, text: input.text,
        target: null, skillId: null, modelId: null, queueSeq: nextQueueSeq(this.db, conversationId), messageId });
      this.db.prepare("UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(requestId);
      if (!replayed) this.announceAdmission(run);
      const receipt: RequestReceipt = { receiptId: newAgentId("rcp"), requestId, messageId, state: "completed", replayed: false, runId: run.id };
      storeCommandReceipt(this.db, now, key, input, receipt);
      this.crash("before-admission-commit");
      return receipt;
    }).immediate();
    this.crash("after-admission-commit");
    if (!result.replayed) this.emit("work");
    this.hub.notifyCommitted(conversationId);
    return result;
  }

  // 两种可信用户入口共用这个事务内核。Pi 只有 prepare 工具，拿不到此受理入口。
  private admit(ownerId: string, proposalId: string, digest: string, source: string, action: unknown): { run: RunRow; replayed: boolean } {
    const proposal = this.requireProposal(ownerId, proposalId);
    requireActiveConversation(this.db, ownerId, proposal.conversation_id);
    if (proposal.digest !== digest) throw new AgentError("PROPOSAL_STALE", "提案内容不一致，请重新查看。");
    if (proposal.accepted_run_id) return { run: this.requireRun(ownerId, proposal.accepted_run_id), replayed: true };
    if (!this.enabled) throw new AgentError("CAPABILITY_UNAVAILABLE", "制作能力尚未接入，暂不能受理这份提案。");
    const now = this.clock();
    if (proposal.state !== "ready" || proposal.expires_at <= now) throw new AgentError("PROPOSAL_STALE", "提案已失效，请重新准备。");
    const spec = JSON.parse(proposal.spec_json) as import("../../shared/agent/generated/contracts.js").ProductionSpec
      | import("../../shared/agent/generated/contracts.js").LegacyProductionSpec;
    // 受理前置条件与投影同一推导（G1-1）：能力/报价漂移、输入漂移、必要认可缺口在此拒绝；
    // blob 存在性、预算复核与目标冻结仍属本受理事务。
    const blocker = acceptanceBlockerFor(this.db, ownerId, proposal, this.catalog(), now);
    if (blocker) throw new AgentError("PROPOSAL_STALE", blocker.message);
    const modern = "type" in spec;
    const final = spec.operations.find(op => op.operationId === spec.finalOutput.operationId && op.outputSlot === spec.finalOutput.outputSlot);
    if (!final) throw new AgentError("PROPOSAL_STALE", "提案的最终输出已失效，请重新准备。");
    const finalIsVideo = finalOutputIsVideo(final);
    if (spec.workId && spec.operations.some(op => op.kind === "render") && this.db.prepare("SELECT 1 FROM edit_jobs WHERE work_id=? AND state IN ('queued','running','ready')").get(spec.workId))
      throw new AgentError("AUTHORIZATION_REQUIRED", "剪辑建议尚未受理，不能以付费提案替代选段确认。");
    // 快照里声明的实际输入修订与媒体 blob：受理只复核仍可用的冻结事实，不读最新稿。
    // 新付费 spec 核对准确修订的 digest（冻结版本可用即可，新稿不阻断在途运行）；
    // 旧 spec 沿原 head 一致性（其受理语义建立在“内容仍是最新版”上）。
    if (modern) {
      for (const source of spec.inputSources) {
        if (source.kind !== "artifact_revision") continue;
        const artifact = getArtifactRow(this.db, ownerId, source.artifactId);
        const revision = artifact ? getRevisionRow(this.db, source.artifactId, source.revisionId) : undefined;
        if (!artifact || artifact.conversation_id !== proposal.conversation_id || !revision || revision.digest !== source.digest) {
          throw new AgentError("PROPOSAL_STALE", "输入内容已更新，请重新准备提案。");
        }
        const content = JSON.parse(revision.content_json) as import("../../shared/agent/generated/contracts.js").ArtifactRevision["content"];
        if (content.format === "media") this.blobs.verify(this.blobs.get(ownerId, content.blobId));
      }
    } else {
      for (const ref of spec.inputRevisions) {
        const artifact = getArtifactRow(this.db, ownerId, ref.artifactId);
        if (!artifact || artifact.conversation_id !== proposal.conversation_id || artifact.head_revision_id !== ref.revisionId) throw new AgentError("PROPOSAL_STALE", "输入内容已更新，请重新准备提案。");
        const revision = getRevisionRow(this.db, ref.artifactId, ref.revisionId)!;
        const content = JSON.parse(revision.content_json) as import("../../shared/agent/generated/contracts.js").ArtifactRevision["content"];
        if (content.format === "media") this.blobs.verify(this.blobs.get(ownerId, content.blobId));
      }
    }
    for (const op of spec.operations) {
      if (op.kind === "render" && op.parameters.assembly === "code_project") {
        const projArtifact = getArtifactRow(this.db, ownerId, op.parameters.projectRevision.artifactId);
        const projRevision = projArtifact
          ? getRevisionRow(this.db, op.parameters.projectRevision.artifactId, op.parameters.projectRevision.revisionId)
          : undefined;
        if (!projArtifact || projArtifact.conversation_id !== proposal.conversation_id || !projRevision) {
          throw new AgentError("PROPOSAL_STALE", "工程输入已更新，请重新准备提案。");
        }
        if (projArtifact.work_id !== null && projArtifact.work_id !== spec.workId) {
          throw new AgentError("TARGET_SCOPE_MISMATCH", "不能把其他作品的专属工程混入当前作品制作。");
        }
      }
      if (op.kind === "render" && op.parameters.assembly === "audio_podcast" && op.inputs.some(inp => inp.kind === "project_revision")) {
        throw new AgentError("INVALID_INPUT", "播客音频拼接槽位只接受真实音频输入，不支持 project_revision。");
      }
      for (const input of op.inputs) {
        if (input.kind === "project_revision") {
          // code_project 的工程数据输入：核对冻结修订仍可用且未跨作品越界；执行语义在端口内展开。
          const projArtifact = getArtifactRow(this.db, ownerId, input.projectRevision.artifactId);
          const revision = projArtifact
            ? getRevisionRow(this.db, input.projectRevision.artifactId, input.projectRevision.revisionId)
            : undefined;
          if (!projArtifact || projArtifact.conversation_id !== proposal.conversation_id || !revision || revision.digest !== input.digest) {
            throw new AgentError("PROPOSAL_STALE", "工程输入已更新，请重新准备提案。");
          }
          if (projArtifact.work_id !== null && projArtifact.work_id !== spec.workId) {
            throw new AgentError("TARGET_SCOPE_MISMATCH", "不能把其他作品的专属工程混入当前作品制作。");
          }
          continue;
        }
        if (input.kind !== "blob") continue;
        const blob = this.blobs.get(ownerId, input.blobId);
        if (blob.digest !== input.digest || blob.conversation_id !== proposal.conversation_id) throw new AgentError("PROPOSAL_STALE", "媒体输入已失效。");
        this.blobs.verify(blob);
      }
    }
    const total = spec.operations.reduce((sum, op) => sum + (op.quotePerAttempt.amountMinor ?? 0) * op.maxCreateAttempts, 0);
    if (total > spec.maxSpend.amountMinor) throw new AgentError("BUDGET_INSUFFICIENT", "授权金额不足以覆盖提案内的操作与尝试次数。");
    // 视频制作只能受理已正式开始的视频创作；新组模型的认可依据在 prepare 已核对（blocker）。
    if (finalIsVideo && spec.workId === null) throw new AgentError("PROPOSAL_STALE", "视频制作必须关联已正式开始的视频创作，请重新准备提案。");
    // 独立图片/配音只保留既有运行归属，不创建审阅事项。
    const workId = spec.workId ?? newAgentId("work");
    if (!spec.workId) {
      this.db.prepare("INSERT INTO works(id,owner_id,conversation_id,title,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run(workId, ownerId, proposal.conversation_id, spec.title, now, now);
      syncConversationTitleFromFirstWork(this.db, now, ownerId, proposal.conversation_id, spec.title);
    }
    let frozenTarget: FrozenReviewTarget | null = null;
    if (spec.workId) {
      const work = requireWork(this.db, ownerId, proposal.conversation_id, workId);
      if (workInFlight(this.db, workId)) throw new AgentError("RUN_BUSY", "这件作品已经在制作中。");
      // 输出目标按提案声明在受理时冻结（F02）：existing 读受理时真实当前 draft 作基准；
      // create 在本事务一次分配身份（不写占位草稿）；非视频输出不冻结任何审阅事项，
      // 后继草稿不因受理被覆盖（§4.2.1）。目标存在性在本事务复核一次，不重验整份声明。
      if (modern && finalIsVideo) {
        const declared = spec.outputTarget ?? null;
        if (!declared) throw new AgentError("PROPOSAL_STALE", "需要明确交付位置，请重新准备。");
        const state = parseCreationState(work);
        const existingGroupId = declared.group.mode === "existing" ? declared.group.groupId : null;
        let group = existingGroupId != null
          ? state.groups.find(entry => entry.id === existingGroupId) : undefined;
        if (declared.group.mode === "create") {
          group = { id: newAgentId("grp"), title: declared.group.title, revision: 1, items: [], nextIntent: declared.group.nextIntent ?? null };
          state.groups.push(group);
        }
        if (!group) throw new AgentError("PROPOSAL_STALE", "报价的交付目标组已不存在，请重新准备提案。");
        let itemId = declared.item.mode === "existing" ? declared.item.itemId : null;
        if (declared.item.mode === "create") {
          const item: StoredReviewItem = { id: newAgentId("item"), label: declared.item.label, role: declared.item.role, required: declared.item.required,
            draft: null, approved: null, confirmationId: null, approvedAt: null };
          group.items.push(item);
          group.revision += 1;
          itemId = item.id;
        }
        const item = group.items.find(item => item.id === itemId);
        if (!item) throw new AgentError("PROPOSAL_STALE", "报价的交付目标事项已不存在，请重新准备提案。");
        if (declared.group.mode === "create" || declared.item.mode === "create") writeWorkState(this.db, now, work, state);
        frozenTarget = { groupId: group.id, itemId: item.id,
          baseRevisionId: item.draft?.kind === "artifact_revision" ? item.draft.revisionId : null };
      }
    }
    checkBudget(this.db,ownerId,proposal.conversation_id,now,spec.maxSpend.amountMinor);
    // 事务顺序：核对 → 本次可信 user_action → 授权/run/locks。后续任何失败整体回滚。
    const runId = newAgentId("run"), snapshotId = newAgentId("snp"), actionId = newAgentId("act");
    this.db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapshotId, proposal.spec_json, digestOf(spec), now);
    this.db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)").run(actionId, ownerId, proposalId, source, canonicalJson(action), now);
    this.db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)").run(newAgentId("auth"), proposalId, actionId, runId, spec.maxSpend.amountMinor);
    const seq = (this.db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM production_runs WHERE conversation_id=?").get(proposal.conversation_id) as { n: number }).n;
    this.db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,NULL,?,?,'queued',?,?,?)")
      .run(runId, ownerId, proposal.conversation_id, workId, snapshotId, proposalId, spec.title, frozenTarget ? canonicalJson(frozenTarget) : null, seq, now, now);
    const lockedArtifacts = modern
      ? spec.inputSources.flatMap(source => source.kind === "artifact_revision" ? [source.artifactId] : [])
      : spec.inputRevisions.map(ref => ref.artifactId);
    for (const op of spec.operations) for (const input of op.inputs) {
      if (input.kind === "project_revision") lockedArtifacts.push(input.projectRevision.artifactId);
    }
    for (const artifactId of lockedArtifacts) this.db.prepare("INSERT OR IGNORE INTO production_input_locks(run_id,artifact_id) VALUES(?,?)").run(runId, artifactId);
    for (const op of spec.operations) this.db.prepare("INSERT INTO production_operations(run_id,id,spec_json) VALUES(?,?,?)").run(runId, op.operationId, canonicalJson(op));
    this.db.prepare("UPDATE proposals SET state='accepted', accepted_run_id=?, revision=revision+1, updated_at=? WHERE id=?").run(runId, now, proposalId);
    bindContinuationToRun(this.db, now, {
      ownerId,
      conversationId: proposal.conversation_id,
      workId,
      proposalId,
      runId,
      actionId,
    });
    insertEvent(this.db, now, { ownerId, conversationId: proposal.conversation_id, kind: "proposal.changed", entityId: proposalId, entityVersion: proposal.revision + 1 });
    insertEvent(this.db, now, { ownerId, conversationId: proposal.conversation_id, kind: "run.changed", entityId: runId, entityVersion: 1 });
    return { run: runRow(this.db, runId), replayed: false };
  }

  // render_project 的本地受理同步写库段（必须在调用方的 SQLite 事务内执行）；
  // 调用方须在事务真正提交后再调用 notifyLocalRenderCommitted，避免回滚后误发 work/SSE 通知。
  admitLocalRenderInTransaction(
    ownerId: string,
    conversationId: string,
    request: { requestId: string; messageId: string },
    intent: ToolRenderProject,
    probes?: Map<string, RenderFileProbe>,
    parent?: string,
    options?: { allowUnapprovedHeadDraft?: boolean },
  ): LocalCreationReceipt {
    if (!this.enabled) throw new AgentError("CAPABILITY_UNAVAILABLE", "制作能力尚未接入，暂不能受理这次本地制作。");
    if (!this.db.inTransaction) throw new Error("admitLocalRenderInTransaction 必须在 SQLite 事务内调用。");
    requireActiveConversation(this.db, ownerId, conversationId);
    const work = requireWork(this.db, ownerId, conversationId, intent.workId);
    if (workInFlight(this.db, work.id)) throw new AgentError("RUN_BUSY", "这件作品已经在制作中。");
    // 同作品 + 同一源用户委托若已触发 Linux 本地 ffmpeg 内存熔断，在共享受理点硬阻断本轮重发（含 direct/patch/续剪/QC）。
    if (findSameDelegationFfmpegMemoryGuardTrip(this.db, { ownerId, conversationId, workId: work.id }, request)) {
      throw new AgentError("AUTHORIZATION_REQUIRED", formatFfmpegMemoryGuardResubmitBlockedMessage());
    }
    if (this.db.prepare("SELECT 1 FROM edit_jobs WHERE (work_id=? OR request_id=?) AND state IN ('queued','running','ready')").get(work.id, request.requestId))
      throw new AgentError("AUTHORIZATION_REQUIRED", "请先确认这版选段或取消建议，不能直接提交渲染。");
    if (parent) {
      const parentRow = runRow(this.db, parent);
      if (parentRow.owner_id !== ownerId || parentRow.conversation_id !== conversationId || parentRow.work_id !== work.id) {
        throw new AgentError("TARGET_SCOPE_MISMATCH", "继承或局部修改的原运行不属于当前作品。");
      }
    }
    const scope = { ownerId, conversationId };
    const inputSources = intent.inputSources.map(source => resolveContentSource(this.db, scope, source));
    // 严禁跨作品误选：绑定到其他作品的媒体修订不得静默混入当前作品的本地渲染（会话级上传/库导入 work_id=NULL 照常放行）。
    const assertSameWorkRevision = (artifactId: string) => {
      const art = getArtifactRow(this.db, ownerId, artifactId);
      if (!art || art.conversation_id !== conversationId) {
        throw new AgentError("NOT_FOUND", "引用的素材修订不存在或不属于当前会话。");
      }
      if (art.work_id !== null && art.work_id !== work.id) {
        throw new AgentError("TARGET_SCOPE_MISMATCH", "不能把其他作品的专属产物直接混入当前作品渲染。");
      }
    };
    for (const source of inputSources) {
      if (source.kind === "artifact_revision") assertSameWorkRevision(source.artifactId);
    }
    // 工程修订若已存在则立即拦截跨会话/跨作品越权；若不存在则留给下方正式视频认可门禁与 normalizeOperationInputs 顺序校验（保持 DGR-03 门禁优先级）。
    const assertSameWorkProjectIfExists = (artifactId: string) => {
      const art = getArtifactRow(this.db, ownerId, artifactId);
      if (!art) return;
      if (art.conversation_id !== conversationId) {
        throw new AgentError("NOT_FOUND", "渲染工程必须引用本会话真实的冻结工程修订。");
      }
      if (art.work_id !== null && art.work_id !== work.id) {
        throw new AgentError("TARGET_SCOPE_MISMATCH", "不能把其他作品的专属工程混入当前作品渲染。");
      }
    };
    for (const op of intent.operations) {
      if (op.parameters.assembly === "code_project") {
        assertSameWorkProjectIfExists(op.parameters.projectRevision.artifactId);
      }
      if (op.parameters.assembly === "audio_podcast" && op.inputs.some(inp => inp.kind === "project_revision")) {
        throw new AgentError("INVALID_INPUT", "播客音频拼接槽位只接受真实音频输入，不支持 project_revision。");
      }
      for (const inp of op.inputs) {
        if (inp.kind === "artifact_revision") assertSameWorkRevision(inp.artifactId);
        else if (inp.kind === "project_revision") assertSameWorkProjectIfExists(inp.projectRevision.artifactId);
      }
    }
    const reviewInputs = intent.reviewInputs.map(input => verifyReviewInput(this.db, scope, input, { workId: work.id }));
    const lastOperation = intent.operations[intent.operations.length - 1]!;
    // 认可门覆盖整个受理批次：视频输出不在最后一项时（如成片后追加封面图）同样受正式认可约束；纯音频播客与非视频代码工程不阻塞。
    if (
      intent.purpose === "production"
      && intent.operations.some(op =>
        op.parameters.assembly === "code_project"
          ? op.parameters.expectedMediaKind === "video"
          : op.parameters.assembly !== "audio_podcast",
      )
    ) {
      if (reviewInputs.length === 0) {
        throw new AgentError("INVALID_INPUT", "正式视频制作需要先获得组审阅认可，再发起这次渲染。");
      }
      // 覆盖核对与付费受理同一推导（§11.5.4）：实际消费的必选依据各要有真实确认行。
      const missing = missingRequiredApprovals(this.db, scope, work.id, {
        revisions: [
          ...inputSources.flatMap(source => source.kind === "artifact_revision" ? [{ artifactId: source.artifactId, revisionId: source.revisionId }] : []),
          ...intent.operations.flatMap(op => op.inputs.flatMap(input =>
            input.kind === "artifact_revision" ? [{ artifactId: input.artifactId, revisionId: input.revisionId }] : [])),
        ],
        projects: intent.operations.flatMap(op => [
          ...(op.parameters.assembly === "code_project" ? [{ artifactId: op.parameters.projectRevision.artifactId, revisionId: op.parameters.projectRevision.revisionId }] : []),
          ...op.inputs.flatMap(input => input.kind === "project_revision"
            ? [{ artifactId: input.projectRevision.artifactId, revisionId: input.projectRevision.revisionId }] : []),
        ]),
      });
      if (missing.length > 0) {
        throw new AgentError("INVALID_INPUT", `正式渲染采用的「${missingApprovalText(missing).join("」「")}」这一版还未获得认可，请先认可实际采用的版本。`);
      }
    }
    // 目标解析/分配：existing 必须已存在；create 的 key 只在本次受理内分配一次并写入作品状态。
    const state = parseCreationState(work);
    const createdGroups = new Map<string, StoredReviewGroup>();
    const createdItems = new Map<string, { groupId: string; itemId: string }>();
    const metadataChanged = new Set<StoredReviewGroup>();
    const resolveTarget = (operation: ToolRenderProject["operations"][number]): FrozenReviewTarget => {
      const groupDecl = operation.target.group;
      let group = groupDecl.mode === "existing"
        ? state.groups.find(group => group.id === groupDecl.groupId)
        : createdGroups.get(groupDecl.key);
      if (!group && groupDecl.mode === "create") {
        group = { id: newAgentId("grp"), title: groupDecl.title, revision: 1, items: [], nextIntent: groupDecl.nextIntent };
        state.groups.push(group);
        createdGroups.set(groupDecl.key, group);
      }
      if (!group) throw new AgentError("NOT_FOUND", "渲染目标所属的审阅组不存在。");
      if (groupDecl.mode === "existing") {
        if (groupDecl.title !== undefined && groupDecl.title !== group.title) { group.title = groupDecl.title; metadataChanged.add(group); }
        if (groupDecl.nextIntent !== undefined && groupDecl.nextIntent !== group.nextIntent) { group.nextIntent = groupDecl.nextIntent; metadataChanged.add(group); }
      }
      const itemDecl = operation.target.item;
      let itemId = itemDecl.mode === "existing" ? itemDecl.itemId : createdItems.get(itemDecl.key)?.itemId;
      const existingItem = itemId ? group.items.find(item => item.id === itemId) : undefined;
      // 基准从受理时真实 item.draft 冻结（§11.6 S4）：调用者省略 baseRevisionId 不当作“此前无稿”；
      // 显式给出的已读基准与当前事实不同时如实拒绝，不悄悄接受后覆盖后继稿。
      let baseRevisionId: string | null = null;
      if (itemDecl.mode === "existing") {
        if (!existingItem) throw new AgentError("NOT_FOUND", "渲染目标事项不存在。");
        // 事项呈现属性允许同次受理内更新；成员/required 变化随组版本对用户可见。
        if (itemDecl.label !== undefined && itemDecl.label !== existingItem.label) { existingItem.label = itemDecl.label; metadataChanged.add(group); }
        if (itemDecl.role !== undefined && itemDecl.role !== existingItem.role) { existingItem.role = itemDecl.role; metadataChanged.add(group); }
        if (itemDecl.required !== undefined && itemDecl.required !== existingItem.required) { existingItem.required = itemDecl.required; metadataChanged.add(group); }
        baseRevisionId = existingItem.draft?.kind === "artifact_revision" ? existingItem.draft.revisionId : null;
        if (operation.baseRevisionId !== undefined && operation.baseRevisionId !== baseRevisionId) {
          throw new AgentError("STALE_REVISION", `渲染目标「${existingItem.label}」的草稿已不是给出的基准版本，请基于当前版本重新发起渲染。`);
        }
      }
      if (itemDecl.mode === "create" && !itemId) {
        const item: StoredReviewItem = { id: newAgentId("item"), label: itemDecl.label, role: itemDecl.role, required: itemDecl.required,
          draft: null, approved: null, confirmationId: null, approvedAt: null };
        group.items.push(item);
        group.revision += 1;
        itemId = item.id;
        createdItems.set(itemDecl.key, { groupId: group.id, itemId });
      }
      if (!itemId || !group.items.some(item => item.id === itemId)) throw new AgentError("INVALID_INPUT", "渲染目标事项与审阅组不一致。");
      return { groupId: group.id, itemId, baseRevisionId };
    };
    const catalog = this.catalog();
    const requestedOperations: Extract<OperationRequest, { kind: "render" }>[] = intent.operations.map(operation => ({
      operationId: operation.operationId, outputSlot: operation.outputSlot, inputs: operation.inputs,
      kind: "render", model: null, maxCreateAttempts: 1, parameters: operation.parameters,
    }));
    const { validation, renderParameters, musicSources } = normalizeOperationInputs(this.db, scope, inputSources, requestedOperations, catalog, probes, this.blobs, work.id, options);
    const operations: LocalRenderOperation[] = [];
    const projectArtifactIds: string[] = [];
    for (const operation of intent.operations) {
      const parameters = renderParameters.get(operation.operationId)!;
      if (parameters.assembly === "code_project") {
        projectArtifactIds.push(parameters.projectRevision.artifactId);
      } else {
        const entry = catalog[`render:${parameters.assembly}`]
          ?? (parameters.assembly === "audio_podcast" ? audioPodcastRenderCatalogEntry() : undefined);
        if (!entry || entry.binding !== null) throw new AgentError("CAPABILITY_UNAVAILABLE", "本地合成能力尚未启用，不能受理这次渲染。");
        const requested = requestedOperations.find(op => op.operationId === operation.operationId)!;
        entry.validate?.({ ...requested, parameters }, validation.trusted.get(operation.operationId), validation);
      }
      const musicSource = musicSources.get(operation.operationId);
      const restoreSource = getEditRestoreSource(operation);
      operations.push({ operationId: operation.operationId, outputSlot: operation.outputSlot, inputs: operation.inputs,
        kind: "render", model: null, parameters, ...(musicSource ? { musicSource } : {}), target: resolveTarget(operation),
        ...(restoreSource ? { restoreSource } : {}) });
    }
    const spec: LocalCreationSpec = { type: "local_creation", workId: work.id, title: intent.title,
      requestSource: { requestId: request.requestId, messageId: request.messageId },
      scope: intent.scope, purpose: intent.purpose, inputSources, reviewInputs,
      operations: operations as LocalCreationSpec["operations"],
      finalOutput: { operationId: lastOperation.operationId, outputSlot: lastOperation.outputSlot },
      ...(intent.autoQc !== undefined ? { autoQc: intent.autoQc } : {}) };
    validateProductionAudio(this.db, spec);
    // 元数据实际变化才升组版本；同一受理内同组只升一次（新事项沿既有直接提升）。
    for (const changed of metadataChanged) changed.revision += 1;
    writeWorkState(this.db, this.clock(), work, state);
    const now = this.clock();
    syncConversationTitleFromFirstWork(this.db, now, ownerId, conversationId, work.title);
    const runId = newAgentId("run"), snapshotId = newAgentId("snp");
    this.db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapshotId, canonicalJson(spec), digestOf(spec), now);
    const seq = (this.db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM production_runs WHERE conversation_id=?").get(conversationId) as { n: number }).n;
    this.db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?,NULL,'queued',?,?,?)")
      .run(runId, ownerId, conversationId, work.id, snapshotId, request.requestId, intent.title, seq, now, now);
    if (parent) this.db.prepare("UPDATE production_runs SET remix_of_run_id=? WHERE id=?").run(parent, runId);
    for (const source of inputSources) if (source.kind === "artifact_revision") {
      this.db.prepare("INSERT OR IGNORE INTO production_input_locks(run_id,artifact_id) VALUES(?,?)").run(runId, source.artifactId);
    }
    for (const artifactId of projectArtifactIds) this.db.prepare("INSERT OR IGNORE INTO production_input_locks(run_id,artifact_id) VALUES(?,?)")
      .run(runId, artifactId);
    for (const operation of operations) this.db.prepare("INSERT INTO production_operations(run_id,id,spec_json) VALUES(?,?,?)")
      .run(runId, operation.operationId, canonicalJson(operation));
    insertEvent(this.db, now, { ownerId, conversationId, kind: "run.changed", entityId: runId, entityVersion: 1 });
    const run = runRow(this.db, runId);
    return { run: toRun(this.db, run),
      reviewTargets: operations.map(op => ({ operationId: op.operationId, groupId: op.target.groupId, itemId: op.target.itemId })) as LocalCreationReceipt["reviewTargets"] };
  }

  notifyLocalRenderCommitted(conversationId: string): void {
    this.emit("work");
    this.hub.notifyCommitted(conversationId);
  }

  // render_project 的本地受理（§4.2.1）：免费动作不建提案/授权/账单；真实请求来源由调用方从
  // 当前请求注入。目标在同一事务内解析或分配并随操作冻结，新事项尚无草稿、只展示“制作中”。
  admitLocalRender(ownerId: string, conversationId: string, request: { requestId: string; messageId: string }, intent: ToolRenderProject, probes?: Map<string, RenderFileProbe>, parent?: string, options?: { allowUnapprovedHeadDraft?: boolean }): LocalCreationReceipt {
    if (!this.enabled) throw new AgentError("CAPABILITY_UNAVAILABLE", "制作能力尚未接入，暂不能受理这次本地制作。");
    const receipt = this.db.transaction(() =>
      this.admitLocalRenderInTransaction(ownerId, conversationId, request, intent, probes, parent, options),
    ).immediate();
    this.notifyLocalRenderCommitted(conversationId);
    return receipt;
  }

  // 两个入口都在受理事务中发布；绑定确认先保存用户消息，再追加受理通知。
  private announceAdmission(run: RunRow): void {
    const now = this.clock();
    const autoContinue = hasWaitingContinuationForRun(this.db, run.id);
    const text = autoContinue
      ? `“${run.title}”已受理，输入版本已锁定。原片取回后将自动本地剪成成片（不再重新生成素材，本地剪辑免费，对话模型调用按正常计费）；随时发新指令或停止即可取消。`
      : `“${run.title}”已受理，输入版本已锁定。制作在后台继续，你可以聊其他话题。`;
    insertMessage(this.db, now, { id: newAgentId("msg"), ownerId: run.owner_id, conversationId: run.conversation_id, requestId: null,
      role: "system_notice", kind: "notice", state: "completed",
      text, target: null,
      createdSeq: nextSeq(this.db, "messages", run.conversation_id),
      references: { ...emptyReferences(), proposalIds: [run.proposal_id!], runIds: [run.id] } });
    touchConversation(this.db, now, run.conversation_id);
  }

  get(ownerId: string, id: string): Run { return toRun(this.db, this.requireRun(ownerId, id)); }
  readRunContinuity(ownerId: string, id: string): RunContinuityDetail {
    this.requireRun(ownerId, id);
    return readRunContinuityDetail(this.db, this.blobs, ownerId, id);
  }
  requireRun(ownerId: string, id: string): RunRow {
    const row = runRow(this.db, id);
    if (row.owner_id !== ownerId) throw new AgentError("NOT_FOUND", "没有找到这个运行。");
    return row;
  }
  private requireProposal(ownerId: string, id: string) {
    const proposal = getProposalRow(this.db, ownerId, id);
    if (!proposal) throw new AgentError("NOT_FOUND", "没有找到这个提案。");
    return proposal;
  }

  cancel(ownerId: string, id: string, input: CancelRun): CancelReceipt {
    const check = validatorFor("CancelRun")(input);
    if (!check.ok) throw new AgentError("INVALID_INPUT", check.message);
    const receipt = this.db.transaction(() => {
      const run = this.requireRun(ownerId, id);
      const key = { ownerId, operation: "cancelRun", targetId: id, commandId: input.commandId };
      const prior = checkCommandReceipt<CancelReceipt>(this.db, key, input);
      if (prior.kind === "replay") return { ...prior.receipt, replayed: true };
      if (input.expectedRevision !== run.revision) throw new AgentError("STALE_REVISION", "制作状态已更新，请刷新后重试。");
      const ended = terminal(run.state);
      if (!ended && run.state !== "cancel_requested") {
        this.db.prepare("UPDATE production_runs SET state='cancel_requested',revision=revision+1,updated_at=? WHERE id=?").run(this.clock(), id);
        insertEvent(this.db, this.clock(), { ownerId, conversationId: run.conversation_id, kind: "run.changed", entityId: id, entityVersion: run.revision + 1 });
      }
      cancelContinuationForRun(this.db, this.clock(), id, "run_cancelled");
      const result: CancelReceipt = { receiptId: newAgentId("rcp"), replayed: false, run: this.get(ownerId, id), cancellation: ended ? "already_terminal" : "requested" };
      storeCommandReceipt(this.db, this.clock(), key, input, result);
      return result;
    }).immediate();
    if (!receipt.replayed) this.emit("work");
    this.hub.notifyCommitted(receipt.run.conversationId);
    return receipt;
  }
}
