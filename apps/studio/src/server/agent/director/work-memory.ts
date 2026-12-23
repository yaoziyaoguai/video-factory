import type {
  OperationRequest,
  OperationSpec,
  ProductionIntent,
  ProductionSpec,
  ToolProductionIntent,
} from "../../../shared/agent/generated/contracts.js";
import type { QuoteCatalog } from "../artifact-store.js";
import { getMessageRow } from "../conversation-store.js";
import { requireWork } from "../creative-work.js";
import { stmt, type AgentDatabase } from "../db.js";
import { AgentToolError } from "../errors.js";
import { canonicalJson } from "../util.js";
import { attemptsFor, type OperationRow, type RunRow } from "../production-store.js";
import { hasFlowSourceVideo, videoImageFeatures, videoImageSlots } from "../video-image-inputs.js";
import {
  buildDecisionScopeKey,
  canonicalEvidenceReceiptKey,
  hasVerifiablePersistedVisualEvidence,
  hasVerifiableTranscriptEvidenceForWindow,
  hasVisualIssueCodes,
  isFrameTimeWithinReceiptAuth,
  isTimeInDeclaredDecisionWindow,
  mergeShotDecisions,
  normalizeDecisionWindow,
  normalizeEvidenceFrames,
  normalizeReferenceDigests,
  normalizeScriptDigest,
  normalizeShotTimeRange,
  normalizeShotTimeRanges,
  normalizeShotTimesMs,
  replaceShotDecisions,
  resolveDecisionUsageFromReceipt,
  validateDecisionWindow,
  VALID_SHOT_USAGE_PURPOSES,
  VALID_VISUAL_AUTH_MODES,
  type DirectorShotEvidenceFrameEntry,
  type DirectorShotTimeRangeMs,
  type DirectorShotUsagePurpose,
  type DirectorShotVisualAuthMode,
} from "./shot-evidence-scope.js";
import {
  assessOperationStatus,
  capWorkReadySources,
  collectWorkReadySources,
  projectLatestWorkCut,
  readWorkAuthorizationDigests,
  readWorkConfirmations,
  selectSameWorkReplacementCandidates,
  toAlternativePool,
  type OperationSubmissionStatus,
  type WorkAlternativeCandidate,
  type WorkAuthorizationDigest,
  type WorkEditableVersionSummary,
  type WorkReadySourceItem,
} from "./work-assets-projection.js";

// 同作品精简创作记忆 + 实时来源进度投影 + prepare_production 薄护栏。
// 纯数据与只读投影，不建自定义工作流引擎或步骤状态机；执行仍完全沿用现有 Pi 会话与业务工具。
// 注意：本模块严禁顶层导入 stock-providers / free-service-settings，避免与 conversation-store 形成 ESM 循环初始化。

export interface DirectorCharacterMemory {
  name: string;
  wardrobe: string;
  appearance?: string;
  referenceArtifactId?: string;
  referenceRevisionId?: string;
}

export interface DirectorDialogueMemory {
  shotLabel?: string;
  speaker?: string;
  line: string;
}

export interface DirectorShotNote {
  label: string;
  durationSeconds: number;
  sourceKind: "existing" | "free_stock" | "generated" | "gap";
  notes?: string;
}

export interface DirectorReferenceSample {
  referenceKey: string;
  riskNote: string;
  sampleProposalId?: string | null;
  sampleRunId?: string | null;
  status: "pending_sample" | "sample_ready" | "approved";
}

export interface DirectorSubtitleDeliveryMemory {
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  cueCount: number;
  alignment?: "tts_word" | "local_asr" | null;
  sourceArtifactId?: string | null;
  sourceRevisionId?: string | null;
}

export type {
  DirectorShotEvidenceFrameEntry,
  DirectorShotTimeRangeMs,
  DirectorShotUsagePurpose,
  DirectorShotVisualAuthMode,
};

export type DirectorShotDecisionVerdict = "selected" | "rejected" | "needs_replenishment" | "unverifiable";

export type DirectorShotIssueCode =
  | "wrong_person"
  | "wrong_wardrobe"
  | "motion_discontinuity"
  | "stale_dialogue"
  | "missing_shot"
  | "visual_defect"
  | "unverifiable";

export interface DirectorShotDecisionMemory {
  shotLabel: string;
  receiptId: string;
  artifactId?: string;
  revisionId?: string;
  blobId?: string;
  digest: string;
  checkedTimesMs: number[];
  verdict: DirectorShotDecisionVerdict;
  issues?: DirectorShotIssueCode[];
  rationale: string;
  replacedFromRevisionId?: string;
  startMs?: number;
  endMs?: number;
  /** 本条决定所属用途作用域（缺省按 shot_selection 解释）。 */
  usage?: DirectorShotUsagePurpose;
  lockCut?: boolean;
  /** 仅由服务端按真实取帧收据回填，严禁凭模型自称伪造。 */
  visualVerified?: boolean;
  scriptDigest?: string | null;
  referenceDigests?: string[];
  decidedAt?: string;
}

export interface DirectorShotEvidenceReceiptSummary {
  receiptId: string;
  artifactId: string | null;
  revisionId: string | null;
  blobId: string;
  blobDigest: string;
  mediaKind: "video" | "image";
  sampledTimesMs: number[];
  frameDigests: string[];
  /** 持久化结构化成对帧记录（时间、摘要、真实发送时间与授权归属）；缺失代表历史旧摘要，严禁补造。 */
  frames?: DirectorShotEvidenceFrameEntry[];
  /** 持久视觉授权边界模式；缺失代表历史旧摘要未记录授权边界，冷启动绝不视作全片授权。 */
  visualAuthMode?: DirectorShotVisualAuthMode;
  authorizedRangesMs?: DirectorShotTimeRangeMs[];
  authorizedTimesMs?: number[];
  authScope?: string;
  sourceWindowMs?: DirectorShotTimeRangeMs;
  usage?: DirectorShotUsagePurpose;
  visualSentToModel: boolean;
  transcriptExposed: boolean;
  /** 仅记录服务端实际向模型披露口播片段的时间区间（半开 [startMs, endMs)，绝不存原文）；缺失代表历史未知范围。 */
  transcriptRangesMs?: DirectorShotTimeRangeMs[];
  dialogueStatus:
    | "verified_match"
    | "stale_script_match"
    | "mismatch"
    | "no_speech"
    | "not_authorized"
    | "unavailable"
    | "skipped";
  referenceDigests: string[];
  scriptDigest: string | null;
  inspectedAt: string;
}

export interface DirectorWorkMemory {
  goal?: {
    targetDurationSeconds?: number | null;
    aspectRatio?: "16:9" | "9:16" | "1:1" | null;
    audioPreference?: string | null;
    notes?: string | null;
  };
  characters: DirectorCharacterMemory[];
  dialogues: DirectorDialogueMemory[];
  shots: DirectorShotNote[];
  constraints: string[];
  referenceSamples: DirectorReferenceSample[];
  latestSubtitle?: DirectorSubtitleDeliveryMemory;
  /** 关联真实取帧收据与时刻的选镜判定记录（按作品与素材版本/digest 持久化复用）。 */
  shotDecisions?: DirectorShotDecisionMemory[];
  /** 服务端颁发的版本化取帧/对白核验实测收据摘要（只读于模型，不含图像像素）。 */
  evidenceReceipts?: DirectorShotEvidenceReceiptSummary[];
  lastSourceMessageId?: string | null;
}

export interface DirectorWorkMemoryPatch {
  workId: string;
  mode?: "merge" | "replace";
  goal?: DirectorWorkMemory["goal"];
  characters?: DirectorCharacterMemory[];
  dialogues?: DirectorDialogueMemory[];
  shots?: DirectorShotNote[];
  constraints?: string[];
  referenceSamples?: DirectorReferenceSample[];
  shotDecisions?: DirectorShotDecisionMemory[];
}

export type DirectorReadySource = WorkReadySourceItem;

export interface DirectorProductionGap {
  runId: string;
  runState: RunRow["state"];
  operationId: string;
  kind: string;
  providerId: string | null;
  modelId: string | null;
  submissionStatus: OperationSubmissionStatus;
  replaceable: boolean;
  issueCode: string | null;
  issueMessage: string | null;
  requestedDurationSeconds: number | null;
  replacementCandidates: WorkAlternativeCandidate[];
}

export interface DirectorMemoryOmissionSummary {
  fullChars: number;
  shownChars: number;
  budgetChars: number;
  omittedSections: {
    goalText?: boolean;
    characters?: number;
    dialogues?: number;
    shots?: number;
    constraints?: number;
    shotDecisions?: number;
    evidenceReceipts?: number;
  };
  restoreTool: "read_work";
}

export interface DirectorHistorySummary {
  totalRuns: number;
  shownRuns: number;
  olderRunsAvailable: boolean;
  totalReadySources: number;
  omittedReadySources: number;
  deduplicatedAlternatives: number;
  totalEditableVersions: number;
  omittedEditableVersions: number;
  memoryOmitted?: DirectorMemoryOmissionSummary;
  restoreHint: string;
}

export interface DirectorWorkView {
  workId: string;
  revision: number;
  memory: DirectorWorkMemory;
  sourceProgress: {
    targetDurationSeconds: number | null;
    readyVideoMs: number;
    remainingGapSeconds: number | null;
    sourceKindsPresent: string[];
    readySources: DirectorReadySource[];
    unscopedSessionSources: DirectorReadySource[];
    freeSearchKindsDone: string[];
    enabledFreeKinds: string[];
  };
  editableVersions: WorkEditableVersionSummary[];
  productionGaps: DirectorProductionGap[];
  authorizations: WorkAuthorizationDigest[];
  reviewConfirmations: {
    adoptedRevisionIds: string[];
    finalizedRevisionIds: string[];
  };
  historySummary: DirectorHistorySummary;
}

const MAX_ID_LENGTH = 64;
const MAX_REFERENCE_KEY_LENGTH = 120;
export const DEFAULT_PROACTIVE_CONTEXT_WINDOW = 256_000;

/** 仅用于每轮主动注入 [frame-current-state].directorContext 的预算（按模型上下文窗口比例计算），不限制正常写入与读取。 */
export function proactiveMemoryBudgetChars(contextWindow?: number): number {
  const windowTokens = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
    ? contextWindow
    : DEFAULT_PROACTIVE_CONTEXT_WINDOW;
  return Math.max(4_000, Math.floor(windowTokens / 8));
}

const VALID_ASPECT_RATIOS = new Set<string>(["16:9", "9:16", "1:1"]);
const VALID_SHOT_SOURCE_KINDS = new Set<DirectorShotNote["sourceKind"]>(["existing", "free_stock", "generated", "gap"]);
const VALID_SAMPLE_STATUSES = new Set<DirectorReferenceSample["status"]>(["pending_sample", "sample_ready", "approved"]);
const VALID_SHOT_DECISION_VERDICTS = new Set<DirectorShotDecisionVerdict>([
  "selected",
  "rejected",
  "needs_replenishment",
  "unverifiable",
]);
const VALID_SHOT_ISSUE_CODES = new Set<DirectorShotIssueCode>([
  "wrong_person",
  "wrong_wardrobe",
  "motion_discontinuity",
  "stale_dialogue",
  "missing_shot",
  "visual_defect",
  "unverifiable",
]);
const VALID_DIALOGUE_STATUSES = new Set<DirectorShotEvidenceReceiptSummary["dialogueStatus"]>([
  "verified_match",
  "stale_script_match",
  "mismatch",
  "no_speech",
  "not_authorized",
  "unavailable",
  "skipped",
]);

const trimText = (value: string | undefined | null): string => (value ?? "").trim();

function sanitizeEvidenceReceiptSummary(
  r: Partial<DirectorShotEvidenceReceiptSummary>,
): DirectorShotEvidenceReceiptSummary | null {
  const receiptId = trimText(r?.receiptId);
  const blobId = trimText(r?.blobId);
  const blobDigest = trimText(r?.blobDigest);
  if (
    !receiptId
    || !blobId
    || !blobDigest
    || (r.mediaKind !== "video" && r.mediaKind !== "image")
    || !r.dialogueStatus
    || !VALID_DIALOGUE_STATUSES.has(r.dialogueStatus)
  ) {
    return null;
  }
  const normalizedFrames = normalizeEvidenceFrames({
    ...(r.frames !== undefined ? { frames: r.frames } : {}),
    ...(r.sampledTimesMs !== undefined ? { sampledTimesMs: r.sampledTimesMs } : {}),
    ...(r.frameDigests !== undefined ? { frameDigests: r.frameDigests } : {}),
  });
  const visualAuthMode = r.visualAuthMode && VALID_VISUAL_AUTH_MODES.has(r.visualAuthMode)
    ? r.visualAuthMode
    : undefined;
  const authorizedRangesMs = normalizeShotTimeRanges(r.authorizedRangesMs);
  const authorizedTimesMs = normalizeShotTimesMs(r.authorizedTimesMs);
  const authScope = trimText(r.authScope);
  const sourceWindowMs = normalizeShotTimeRange(r.sourceWindowMs);
  const usage = r.usage && VALID_SHOT_USAGE_PURPOSES.has(r.usage) ? r.usage : undefined;
  const transcriptExposed = Boolean(r.transcriptExposed);
  const transcriptRangesMs = transcriptExposed ? normalizeShotTimeRanges(r.transcriptRangesMs) : undefined;
  return {
    receiptId,
    artifactId: r.artifactId ? trimText(r.artifactId) : null,
    revisionId: r.revisionId ? trimText(r.revisionId) : null,
    blobId,
    blobDigest,
    mediaKind: r.mediaKind,
    sampledTimesMs: normalizedFrames.sampledTimesMs,
    frameDigests: normalizedFrames.frameDigests,
    ...(normalizedFrames.frames !== undefined ? { frames: normalizedFrames.frames } : {}),
    ...(visualAuthMode !== undefined ? { visualAuthMode } : {}),
    ...(authorizedRangesMs !== undefined ? { authorizedRangesMs } : {}),
    ...(authorizedTimesMs !== undefined ? { authorizedTimesMs } : {}),
    ...(authScope ? { authScope } : {}),
    ...(sourceWindowMs ? { sourceWindowMs } : {}),
    ...(usage ? { usage } : {}),
    visualSentToModel: Boolean(r.visualSentToModel),
    transcriptExposed,
    ...(transcriptRangesMs !== undefined ? { transcriptRangesMs } : {}),
    dialogueStatus: r.dialogueStatus,
    referenceDigests: normalizeReferenceDigests(r.referenceDigests),
    scriptDigest: normalizeScriptDigest(r.scriptDigest),
    inspectedAt: trimText(r.inspectedAt),
  };
}

function validateOptionalId(value: string | undefined, fieldLabel: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = trimText(value);
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_ID_LENGTH) {
    throw new AgentToolError("INVALID_INPUT", `${fieldLabel} 长度不能超过 ${MAX_ID_LENGTH} 字符。`);
  }
  return trimmed;
}

function validateNullableId(value: string | null | undefined, fieldLabel: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = trimText(value);
  if (!trimmed) return null;
  if (trimmed.length > MAX_ID_LENGTH) {
    throw new AgentToolError("INVALID_INPUT", `${fieldLabel} 长度不能超过 ${MAX_ID_LENGTH} 字符。`);
  }
  return trimmed;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasDirectorWorkMemoryTable(db: AgentDatabase): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'director_work_memory'").get());
}

function emptyMemory(): DirectorWorkMemory {
  return { characters: [], dialogues: [], shots: [], constraints: [], referenceSamples: [], lastSourceMessageId: null };
}

function sanitizeMemory(raw: Partial<DirectorWorkMemory>): DirectorWorkMemory {
  const goal = raw.goal
    ? {
        ...(raw.goal.targetDurationSeconds !== undefined
          ? { targetDurationSeconds: isPositiveFiniteNumber(raw.goal.targetDurationSeconds) ? raw.goal.targetDurationSeconds : null }
          : {}),
        ...(raw.goal.aspectRatio !== undefined
          ? { aspectRatio: raw.goal.aspectRatio !== null && VALID_ASPECT_RATIOS.has(raw.goal.aspectRatio) ? raw.goal.aspectRatio : null }
          : {}),
        ...(raw.goal.audioPreference !== undefined ? { audioPreference: trimText(raw.goal.audioPreference) || null } : {}),
        ...(raw.goal.notes !== undefined ? { notes: trimText(raw.goal.notes) || null } : {}),
      }
    : undefined;
  return {
    ...(goal && Object.keys(goal).length > 0 ? { goal } : {}),
    characters: (raw.characters ?? [])
      .filter(c => c && trimText(c.name) && trimText(c.wardrobe))
      .map(c => {
        const appearance = trimText(c.appearance);
        const referenceArtifactId = trimText(c.referenceArtifactId);
        const referenceRevisionId = trimText(c.referenceRevisionId);
        return {
          name: trimText(c.name),
          wardrobe: trimText(c.wardrobe),
          ...(appearance ? { appearance } : {}),
          ...(referenceArtifactId ? { referenceArtifactId } : {}),
          ...(referenceRevisionId ? { referenceRevisionId } : {}),
        };
      }),
    dialogues: (raw.dialogues ?? [])
      .filter(d => d && trimText(d.line))
      .map(d => {
        const shotLabel = trimText(d.shotLabel);
        const speaker = trimText(d.speaker);
        return {
          ...(shotLabel ? { shotLabel } : {}),
          ...(speaker ? { speaker } : {}),
          line: trimText(d.line),
        };
      }),
    shots: (raw.shots ?? [])
      .filter(s => s && trimText(s.label) && isPositiveFiniteNumber(s.durationSeconds) && VALID_SHOT_SOURCE_KINDS.has(s.sourceKind))
      .map(s => {
        const notes = trimText(s.notes);
        return {
          label: trimText(s.label),
          durationSeconds: s.durationSeconds,
          sourceKind: s.sourceKind,
          ...(notes ? { notes } : {}),
        };
      }),
    constraints: [...new Set((raw.constraints ?? []).map(c => trimText(c)).filter(Boolean))],
    referenceSamples: (raw.referenceSamples ?? [])
      .filter(r => r && trimText(r.referenceKey) && VALID_SAMPLE_STATUSES.has(r.status))
      .map(r => ({
        referenceKey: trimText(r.referenceKey),
        riskNote: trimText(r.riskNote),
        ...(r.sampleProposalId !== undefined ? { sampleProposalId: r.sampleProposalId ? trimText(r.sampleProposalId) : null } : {}),
        ...(r.sampleRunId !== undefined ? { sampleRunId: r.sampleRunId ? trimText(r.sampleRunId) : null } : {}),
        status: r.status,
      })),
    ...(raw.latestSubtitle
      && trimText(raw.latestSubtitle.artifactId)
      && trimText(raw.latestSubtitle.revisionId)
      && Number.isInteger(raw.latestSubtitle.revisionNumber)
      && raw.latestSubtitle.revisionNumber >= 1
      && Number.isInteger(raw.latestSubtitle.cueCount)
      && raw.latestSubtitle.cueCount >= 0
      ? {
          latestSubtitle: {
            artifactId: trimText(raw.latestSubtitle.artifactId),
            revisionId: trimText(raw.latestSubtitle.revisionId),
            revisionNumber: raw.latestSubtitle.revisionNumber,
            cueCount: raw.latestSubtitle.cueCount,
            ...(raw.latestSubtitle.alignment === "tts_word" || raw.latestSubtitle.alignment === "local_asr"
              ? { alignment: raw.latestSubtitle.alignment }
              : {}),
            ...(trimText(raw.latestSubtitle.sourceArtifactId) ? { sourceArtifactId: trimText(raw.latestSubtitle.sourceArtifactId) } : {}),
            ...(trimText(raw.latestSubtitle.sourceRevisionId) ? { sourceRevisionId: trimText(raw.latestSubtitle.sourceRevisionId) } : {}),
          },
        }
      : {}),
    ...(Array.isArray(raw.shotDecisions) && raw.shotDecisions.length > 0
      ? {
          shotDecisions: raw.shotDecisions
            .filter(d => d && trimText(d.shotLabel) && trimText(d.receiptId) && trimText(d.digest) && VALID_SHOT_DECISION_VERDICTS.has(d.verdict) && trimText(d.rationale))
            .map(d => {
              const artifactId = trimText(d.artifactId);
              const revisionId = trimText(d.revisionId);
              const blobId = trimText(d.blobId);
              const replacedFromRevisionId = trimText(d.replacedFromRevisionId);
              const issues = Array.isArray(d.issues)
                ? [...new Set(d.issues.filter((i): i is DirectorShotIssueCode => VALID_SHOT_ISSUE_CODES.has(i)))]
                : [];
              const checkedTimesMs = Array.isArray(d.checkedTimesMs)
                ? [...new Set(d.checkedTimesMs.filter(t => typeof t === "number" && Number.isInteger(t) && t >= 0))].sort((a, b) => a - b)
                : [];
              const referenceDigests = Array.isArray(d.referenceDigests)
                ? normalizeReferenceDigests(d.referenceDigests)
                : undefined;
              const usage = d.usage && VALID_SHOT_USAGE_PURPOSES.has(d.usage) ? d.usage : undefined;
              const normWin = normalizeDecisionWindow(d);
              return {
                shotLabel: trimText(d.shotLabel),
                receiptId: trimText(d.receiptId),
                ...(artifactId ? { artifactId } : {}),
                ...(revisionId ? { revisionId } : {}),
                ...(blobId ? { blobId } : {}),
                digest: trimText(d.digest),
                checkedTimesMs,
                verdict: d.verdict,
                ...(issues.length ? { issues } : {}),
                rationale: trimText(d.rationale),
                ...(replacedFromRevisionId ? { replacedFromRevisionId } : {}),
                ...(normWin.startMs !== undefined ? { startMs: normWin.startMs } : {}),
                ...(normWin.endMs !== undefined ? { endMs: normWin.endMs } : {}),
                ...(usage ? { usage } : {}),
                ...(d.lockCut === true ? { lockCut: true } : {}),
                ...(typeof d.visualVerified === "boolean" ? { visualVerified: d.visualVerified } : {}),
                ...(d.scriptDigest !== undefined ? { scriptDigest: normalizeScriptDigest(d.scriptDigest) } : {}),
                ...(referenceDigests ? { referenceDigests } : {}),
                ...(trimText(d.decidedAt) ? { decidedAt: trimText(d.decidedAt) } : {}),
              };
            }),
        }
      : {}),
    ...(Array.isArray(raw.evidenceReceipts) && raw.evidenceReceipts.length > 0
      ? (() => {
          const receipts = raw.evidenceReceipts
            .map(r => (r ? sanitizeEvidenceReceiptSummary(r) : null))
            .filter((r): r is DirectorShotEvidenceReceiptSummary => r !== null);
          return receipts.length > 0 ? { evidenceReceipts: receipts } : {};
        })()
      : {}),
    lastSourceMessageId: raw.lastSourceMessageId ?? null,
  };
}

/**
 * 仅用于每轮主动注入 [frame-current-state].directorContext 的有界投影：
 * 常规记忆全量注入；仅在超出模型窗口比例预算时整项省略正文列表，始终保留 referenceSamples 审批状态与目标核心字段，
 * 不改动数据库持久化内容，也不影响 read_work 取回完整数据。
 */
function projectMemoryForProactiveContext(
  memory: DirectorWorkMemory,
  budgetChars: number,
): { memory: DirectorWorkMemory; memoryOmitted?: DirectorMemoryOmissionSummary } {
  const fullChars = JSON.stringify(memory).length;
  if (fullChars <= budgetChars) return { memory };

  const projected: DirectorWorkMemory = {
    ...(memory.goal ? { goal: { ...memory.goal } } : {}),
    characters: memory.characters,
    dialogues: memory.dialogues,
    shots: memory.shots,
    constraints: memory.constraints,
    referenceSamples: memory.referenceSamples,
    ...(memory.latestSubtitle ? { latestSubtitle: memory.latestSubtitle } : {}),
    ...(memory.shotDecisions?.length ? { shotDecisions: memory.shotDecisions } : {}),
    ...(memory.evidenceReceipts?.length ? { evidenceReceipts: memory.evidenceReceipts } : {}),
    lastSourceMessageId: memory.lastSourceMessageId ?? null,
  };
  const omittedSections: DirectorMemoryOmissionSummary["omittedSections"] = {};
  if (JSON.stringify(projected).length > budgetChars && projected.evidenceReceipts?.length) {
    omittedSections.evidenceReceipts = projected.evidenceReceipts.length;
    delete projected.evidenceReceipts;
  }
  if (JSON.stringify(projected).length > budgetChars && projected.shotDecisions?.length) {
    omittedSections.shotDecisions = projected.shotDecisions.length;
    delete projected.shotDecisions;
  }
  for (const key of ["shots", "dialogues", "constraints", "characters"] as const) {
    if (JSON.stringify(projected).length <= budgetChars) break;
    if (projected[key].length === 0) continue;
    omittedSections[key] = projected[key].length;
    projected[key] = [];
  }
  if (JSON.stringify(projected).length > budgetChars && projected.goal && (projected.goal.notes || projected.goal.audioPreference)) {
    const { targetDurationSeconds, aspectRatio } = projected.goal;
    projected.goal = {
      ...(targetDurationSeconds !== undefined ? { targetDurationSeconds } : {}),
      ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    };
    if (Object.keys(projected.goal).length === 0) delete projected.goal;
    omittedSections.goalText = true;
  }
  if (Object.keys(omittedSections).length === 0) return { memory };
  return {
    memory: projected,
    memoryOmitted: {
      fullChars,
      shownChars: JSON.stringify(projected).length,
      budgetChars,
      omittedSections,
      restoreTool: "read_work",
    },
  };
}

export function readWorkDirectorMemoryRow(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
): { revision: number; memory: DirectorWorkMemory } | null {
  if (!hasDirectorWorkMemoryTable(db)) return null;
  const row = stmt(db, `
    SELECT revision, memory_json FROM director_work_memory
    WHERE work_id = ? AND owner_id = ? AND conversation_id = ?
  `).get(workId, ownerId, conversationId) as { revision: number; memory_json: string } | undefined;
  return row ? { revision: row.revision, memory: sanitizeMemory(JSON.parse(row.memory_json) as Partial<DirectorWorkMemory>) } : null;
}

const QUOTED_SPAN = /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"\n]*"|`[^`\n]*`/gi;
const stripQuoted = (text: string) => text.normalize("NFKC").replace(QUOTED_SPAN, " ").trim();

const EXPLICIT_DROP_IMAGE_WAIVER = /(?:(?:不要|不用|别用|去掉|忽略|放弃|不带)(?:这|那)?(?:张|些)?(?:(?:人物|角色|主角|女主|男主|人像|场景|风格|分镜)?参考图|首帧图?|图片|图)|改(?:为|成|用)?纯文生|纯文生视频|\btext[- ]only\b|\bwithout\s+(?:the\s+)?(?:reference|image)\b)/i;
const EXPLICIT_SKIP_SAMPLE_WAIVER = /(?:跳过小样|不用小样|无需小样|不必小样|直接全量(?:生成|制作)|直接出全片|\bskip\s+sample\b)/i;
const EXPLICIT_SAMPLE_APPROVAL_CUE = /(?:小样[^,。!?;；\n]{0,16}(?:可以|没问题|不错|通过|满意|认可|没崩|一致|稳了?|正常|ok|行|过关|很好)|(?:认可|确认|满意|通过|采纳|接受)(?:这|那|刚才)?(?:个|条|段|份)?(?:的)?小样|按(?:这|那|刚才)?(?:个|条|段)?小样(?:继续|正式|全量|往下|接着|把剩下)|小样(?:没|不|无)(?:崩|变形|跑偏|问题))/i;
const SAMPLE_REJECTION_CUE = /(?:小样[^,。!?;；\n]{0,12}(?:不行|不好|崩了|变形|跑偏|不对|重做|重拍|有问题|不满意|不通过)|(?:不认可|没认可|还没认可|先别认可|别认可)[^,。!?;；\n]{0,8}小样)/i;

function readUserMessageText(db: AgentDatabase, ownerId: string, sourceMessageId?: string | null): string | null {
  if (!sourceMessageId) return null;
  const row = getMessageRow(db, ownerId, sourceMessageId);
  if (!row || row.role !== "user") return null;
  return stripQuoted(row.text);
}

function hasSucceededSampleRun(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  runId: string | null | undefined,
): boolean {
  if (!runId) return false;
  return Boolean(
    stmt(db, `
      SELECT 1 FROM production_runs
      WHERE id = ? AND owner_id = ? AND conversation_id = ? AND work_id = ? AND state = 'succeeded'
      LIMIT 1
    `).get(runId, scope.ownerId, scope.conversationId, workId),
  );
}

export function upsertWorkDirectorMemory(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string },
  patch: DirectorWorkMemoryPatch,
  sourceMessageId?: string | null,
): { workId: string; revision: number; memory: DirectorWorkMemory } {
  if (typeof patch.workId !== "string" || !trimText(patch.workId) || patch.workId.length > MAX_ID_LENGTH) {
    throw new AgentToolError("INVALID_INPUT", `workId 必须为 1–${MAX_ID_LENGTH} 字符的合法标识。`);
  }
  requireWork(db, scope.ownerId, scope.conversationId, patch.workId);
  const existing = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, patch.workId);
  const mode = patch.mode ?? "merge";
  if (mode !== "merge" && mode !== "replace") {
    throw new AgentToolError("INVALID_INPUT", "mode 仅支持 merge 或 replace。");
  }
  const priorSamplesByKey = new Map((existing?.memory.referenceSamples ?? []).map(r => [r.referenceKey, r]));

  // 严格校验入参合法性（ID / 关联键 / 枚举 / 严格正时长 / 必填非空），不对正常描述与条数做截断或静默丢弃。
  let normalizedGoalPatch: DirectorWorkMemory["goal"] | undefined;
  if (patch.goal !== undefined) {
    normalizedGoalPatch = {};
    if (patch.goal.targetDurationSeconds !== undefined) {
      if (patch.goal.targetDurationSeconds !== null && !isPositiveFiniteNumber(patch.goal.targetDurationSeconds)) {
        throw new AgentToolError("INVALID_INPUT", "goal.targetDurationSeconds 必须是大于 0 的有限数字或 null。");
      }
      normalizedGoalPatch.targetDurationSeconds = patch.goal.targetDurationSeconds;
    }
    if (patch.goal.aspectRatio !== undefined) {
      if (patch.goal.aspectRatio !== null && !VALID_ASPECT_RATIOS.has(patch.goal.aspectRatio)) {
        throw new AgentToolError("INVALID_INPUT", "goal.aspectRatio 必须是 16:9、9:16、1:1 或 null。");
      }
      normalizedGoalPatch.aspectRatio = patch.goal.aspectRatio;
    }
    if (patch.goal.audioPreference !== undefined) {
      normalizedGoalPatch.audioPreference = patch.goal.audioPreference === null ? null : (trimText(patch.goal.audioPreference) || null);
    }
    if (patch.goal.notes !== undefined) {
      normalizedGoalPatch.notes = patch.goal.notes === null ? null : (trimText(patch.goal.notes) || null);
    }
  }

  const normalizedIncomingChars: DirectorCharacterMemory[] = [];
  for (const rawChar of patch.characters ?? []) {
    const name = trimText(rawChar?.name);
    const wardrobe = trimText(rawChar?.wardrobe);
    if (!name || !wardrobe) {
      throw new AgentToolError("INVALID_INPUT", "characters 每条记录必须包含非空 name 与 wardrobe。");
    }
    const appearance = trimText(rawChar.appearance);
    const referenceArtifactId = validateOptionalId(rawChar.referenceArtifactId, "characters.referenceArtifactId");
    const referenceRevisionId = validateOptionalId(rawChar.referenceRevisionId, "characters.referenceRevisionId");
    normalizedIncomingChars.push({
      name,
      wardrobe,
      ...(appearance ? { appearance } : {}),
      ...(referenceArtifactId ? { referenceArtifactId } : {}),
      ...(referenceRevisionId ? { referenceRevisionId } : {}),
    });
  }

  const normalizedIncomingDialogues: DirectorDialogueMemory[] = [];
  for (const rawDialogue of patch.dialogues ?? []) {
    const line = trimText(rawDialogue?.line);
    if (!line) {
      throw new AgentToolError("INVALID_INPUT", "dialogues.line 不能为空。");
    }
    const shotLabel = trimText(rawDialogue.shotLabel);
    const speaker = trimText(rawDialogue.speaker);
    normalizedIncomingDialogues.push({
      ...(shotLabel ? { shotLabel } : {}),
      ...(speaker ? { speaker } : {}),
      line,
    });
  }

  const normalizedIncomingShots: DirectorShotNote[] = [];
  for (const rawShot of patch.shots ?? []) {
    const label = trimText(rawShot?.label);
    if (!label) {
      throw new AgentToolError("INVALID_INPUT", "shots.label 不能为空。");
    }
    if (!isPositiveFiniteNumber(rawShot.durationSeconds)) {
      throw new AgentToolError("INVALID_INPUT", `镜头「${label}」的 durationSeconds 必须是大于 0 的有限数字。`);
    }
    if (!VALID_SHOT_SOURCE_KINDS.has(rawShot.sourceKind)) {
      throw new AgentToolError("INVALID_INPUT", `镜头「${label}」的 sourceKind 不合法。`);
    }
    const notes = trimText(rawShot.notes);
    normalizedIncomingShots.push({
      label,
      durationSeconds: rawShot.durationSeconds,
      sourceKind: rawShot.sourceKind,
      ...(notes ? { notes } : {}),
    });
  }

  const normalizedIncomingConstraints: string[] = [];
  for (const rawConstraint of patch.constraints ?? []) {
    const trimmed = trimText(rawConstraint);
    if (!trimmed) {
      throw new AgentToolError("INVALID_INPUT", "constraints 不能包含空白条目。");
    }
    normalizedIncomingConstraints.push(trimmed);
  }

  const cleanedUserText = readUserMessageText(db, scope.ownerId, sourceMessageId);
  const userExplicitlyApprovedSample = cleanedUserText !== null
    && EXPLICIT_SAMPLE_APPROVAL_CUE.test(cleanedUserText)
    && !SAMPLE_REJECTION_CUE.test(cleanedUserText);
  const userExplicitlyWaivedSample = cleanedUserText !== null
    && (EXPLICIT_SKIP_SAMPLE_WAIVER.test(cleanedUserText) || EXPLICIT_DROP_IMAGE_WAIVER.test(cleanedUserText));

  const validatedIncomingSamples: DirectorReferenceSample[] = [];
  for (const rawSample of patch.referenceSamples ?? []) {
    const key = trimText(rawSample?.referenceKey);
    if (!key || key.length > MAX_REFERENCE_KEY_LENGTH) {
      throw new AgentToolError("INVALID_INPUT", `referenceSamples.referenceKey 必须为 1–${MAX_REFERENCE_KEY_LENGTH} 字符的合法关联键。`);
    }
    if (!VALID_SAMPLE_STATUSES.has(rawSample.status)) {
      throw new AgentToolError("INVALID_INPUT", "referenceSamples.status 仅支持 pending_sample、sample_ready 或 approved。");
    }
    const riskNote = trimText(rawSample.riskNote);
    if (!riskNote) {
      throw new AgentToolError("INVALID_INPUT", "referenceSamples.riskNote 不能为空。");
    }
    const validatedProposalId = validateNullableId(rawSample.sampleProposalId, "referenceSamples.sampleProposalId");
    const validatedRunId = validateNullableId(rawSample.sampleRunId, "referenceSamples.sampleRunId");
    const prior = priorSamplesByKey.get(key);
    const effectiveProposalId = validatedProposalId ?? prior?.sampleProposalId ?? null;
    const effectiveRunId = validatedRunId ?? prior?.sampleRunId ?? null;

    if (rawSample.status === "approved") {
      const alreadyApproved = prior?.status === "approved";
      if (!alreadyApproved && !userExplicitlyWaivedSample) {
        const verifiedReadyRunId = prior?.status === "sample_ready" && prior.sampleRunId
          ? prior.sampleRunId
          : effectiveRunId;
        const sampleRunSucceeded = prior?.status === "sample_ready"
          && hasSucceededSampleRun(db, scope, patch.workId, verifiedReadyRunId);
        if (!sampleRunSucceeded || !userExplicitlyApprovedSample) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            "不能自行将参考图小样标记为 approved：必须先完成小样运行（状态达到 sample_ready 且对应运行成功），并由用户在新消息中明确认可小样效果后才可放行。",
          );
        }
      }
    } else if (rawSample.status === "sample_ready") {
      const alreadyReady = prior?.status === "sample_ready" || prior?.status === "approved";
      if (!alreadyReady && !hasSucceededSampleRun(db, scope, patch.workId, effectiveRunId)) {
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          "不能在没有已成功小样运行记录的情况下将参考图小样标记为 sample_ready。",
        );
      }
    }

    validatedIncomingSamples.push({
      ...prior,
      referenceKey: key,
      riskNote,
      sampleProposalId: effectiveProposalId,
      sampleRunId: effectiveRunId,
      status: rawSample.status,
    });
  }

  // 安全防线：不允许通过 replace 静默清空未获认可的样片风险记录，也不允许在无真实成功小样+用户明确认可时自报 approved/sample_ready。
  if (mode === "replace" && existing) {
    const incomingKeys = new Set(validatedIncomingSamples.map(r => r.referenceKey));
    const droppedUnapproved = existing.memory.referenceSamples.filter(
      prior => prior.status !== "approved" && !incomingKeys.has(prior.referenceKey),
    );
    if (droppedUnapproved.length > 0 && !userExplicitlyWaivedSample) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "不能通过 replace 抹去尚未获用户认可的参考图小样风险记录；请先完成小样并由用户明确认可，或改用 merge 模式仅更新其他记忆字段。",
      );
    }
  }

  const priorDecisionsByScope = new Map<string, DirectorShotDecisionMemory[]>();
  for (const prev of existing?.memory.shotDecisions ?? []) {
    const scopeKey = buildDecisionScopeKey(prev);
    const list = priorDecisionsByScope.get(scopeKey);
    if (list) list.push(prev);
    else priorDecisionsByScope.set(scopeKey, [prev]);
  }
  const persistedReceiptsById = new Map(
    (existing?.memory.evidenceReceipts ?? []).map(r => [r.receiptId, r]),
  );

  const normalizedIncomingDecisions: DirectorShotDecisionMemory[] = [];
  for (const rawDecision of patch.shotDecisions ?? []) {
    const shotLabel = trimText(rawDecision?.shotLabel);
    const receiptId = trimText(rawDecision?.receiptId);
    const digest = trimText(rawDecision?.digest);
    const rationale = trimText(rawDecision?.rationale);
    if (!shotLabel) throw new AgentToolError("INVALID_INPUT", "shotDecisions.shotLabel 不能为空。");
    if (!receiptId || receiptId.length > 96) throw new AgentToolError("INVALID_INPUT", "shotDecisions.receiptId 必须为合法的服务端取帧收据标识。");
    if (!digest || digest.length > 128) throw new AgentToolError("INVALID_INPUT", "shotDecisions.digest 必须为合法素材摘要。");
    if (!VALID_SHOT_DECISION_VERDICTS.has(rawDecision.verdict)) {
      throw new AgentToolError("INVALID_INPUT", "shotDecisions.verdict 仅支持 selected、rejected、needs_replenishment 或 unverifiable。");
    }
    if (!rationale) throw new AgentToolError("INVALID_INPUT", "shotDecisions.rationale 不能为空。");
    const artifactId = validateOptionalId(rawDecision.artifactId, "shotDecisions.artifactId");
    const revisionId = validateOptionalId(rawDecision.revisionId, "shotDecisions.revisionId");
    const blobId = validateOptionalId(rawDecision.blobId, "shotDecisions.blobId");
    const replacedFromRevisionId = validateOptionalId(rawDecision.replacedFromRevisionId, "shotDecisions.replacedFromRevisionId");
    const persistedReceipt = persistedReceiptsById.get(receiptId);
    let effectiveUsage: DirectorShotUsagePurpose | undefined = rawDecision.usage;
    if (persistedReceipt) {
      const usageCheck = resolveDecisionUsageFromReceipt(rawDecision.usage, persistedReceipt.usage);
      if (!usageCheck.ok) {
        throw new AgentToolError("INVALID_INPUT", `shotDecisions「${shotLabel}」${usageCheck.error}`);
      }
      effectiveUsage = usageCheck.usage;
    } else if (rawDecision.usage !== undefined && !VALID_SHOT_USAGE_PURPOSES.has(rawDecision.usage)) {
      throw new AgentToolError("INVALID_INPUT", `shotDecisions.usage 包含不支持的用途：${String(rawDecision.usage)}。`);
    }
    const checkedTimesMs = Array.isArray(rawDecision.checkedTimesMs)
      ? [...new Set(rawDecision.checkedTimesMs.map(t => {
          if (typeof t !== "number" || !Number.isInteger(t) || t < 0) {
            throw new AgentToolError("INVALID_INPUT", "shotDecisions.checkedTimesMs 必须是非负整数毫秒数组。");
          }
          return t;
        }))].sort((a, b) => a - b)
      : [];
    const issues: DirectorShotIssueCode[] = [];
    for (const issue of rawDecision.issues ?? []) {
      if (!VALID_SHOT_ISSUE_CODES.has(issue)) {
        throw new AgentToolError("INVALID_INPUT", `shotDecisions.issues 包含不支持的类型：${String(issue)}。`);
      }
      if (!issues.includes(issue)) issues.push(issue);
    }
    const winCheck = validateDecisionWindow(rawDecision);
    if (!winCheck.ok) {
      throw new AgentToolError("INVALID_INPUT", `shotDecisions.${winCheck.error}`);
    }
    const normWin = winCheck.window;
    const normalizedScriptDigest = rawDecision.scriptDigest !== undefined
      ? normalizeScriptDigest(rawDecision.scriptDigest)
      : undefined;
    const normalizedRefDigests = Array.isArray(rawDecision.referenceDigests)
      ? normalizeReferenceDigests(rawDecision.referenceDigests)
      : undefined;
    const incomingScopeKey = buildDecisionScopeKey({
      ...(revisionId !== undefined ? { revisionId } : {}),
      ...(blobId !== undefined ? { blobId } : {}),
      digest,
      ...(normWin.startMs !== undefined ? { startMs: normWin.startMs } : {}),
      ...(normWin.endMs !== undefined ? { endMs: normWin.endMs } : {}),
      ...(effectiveUsage !== undefined ? { usage: effectiveUsage } : {}),
      ...(normalizedScriptDigest !== undefined ? { scriptDigest: normalizedScriptDigest } : {}),
      ...(normalizedRefDigests !== undefined ? { referenceDigests: normalizedRefDigests } : {}),
    });
    const priorSameScope = priorDecisionsByScope.get(incomingScopeKey) ?? [];
    const priorWasLocked = priorSameScope.some(d => d.lockCut === true);
    // 禁止模型经 update_work_memory.shotDecisions 新增或解除任意 lockCut（用户锁点仅由用户消息与渲染切点约束直接生效）。
    if (rawDecision.lockCut === true && !priorWasLocked) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "不能经 update_work_memory.shotDecisions 擅自新增用户切点锁（lockCut）。",
      );
    }
    if (rawDecision.lockCut === false && priorWasLocked) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "不能经 update_work_memory.shotDecisions 擅自解除已有用户切点锁（lockCut）。",
      );
    }
    const effectiveLockCut = priorWasLocked;

    // 防止在无真实可核视觉帧收据或窗外时刻时凭外部入参伪造 visualVerified: true，同时防止绕过校验直写无覆盖纯对白否决或洗白。
    const hasVerifiedVisualByReceipt = Boolean(
      persistedReceipt
      && persistedReceipt.blobDigest === digest
      && checkedTimesMs.length > 0
      && rawDecision.visualVerified !== false
      && hasVerifiablePersistedVisualEvidence(persistedReceipt)
      && checkedTimesMs.every(t =>
        persistedReceipt.frames!.some(f => f.timeMs === t && Boolean(f.sentAt?.trim()))
        && isFrameTimeWithinReceiptAuth(t, persistedReceipt)
        && isTimeInDeclaredDecisionWindow(t, normWin),
      ),
    );
    let effectiveVisualVerified: boolean | undefined = typeof rawDecision.visualVerified === "boolean"
      ? rawDecision.visualVerified
      : undefined;
    if (effectiveVisualVerified === true && !hasVerifiedVisualByReceipt) {
      effectiveVisualVerified = false;
    }
    if (persistedReceipt && !hasVerifiedVisualByReceipt && (rawDecision.verdict === "rejected" || rawDecision.verdict === "selected")) {
      if (hasVisualIssueCodes(issues)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `shotDecisions「${shotLabel}」声称目视缺陷但未绑定声明源窗内的真实核对帧。`,
        );
      }
      if (rawDecision.verdict === "rejected") {
        if (!hasVerifiableTranscriptEvidenceForWindow(persistedReceipt, normWin)) {
          throw new AgentToolError(
            "INVALID_INPUT",
            `shotDecisions「${shotLabel}」为无画面帧的纯对白淘汰，但收据 ${receiptId} 未在声明源窗内真实披露有交集的对白时段。`,
          );
        }
      } else if (
        persistedReceipt.dialogueStatus !== "verified_match"
        || !hasVerifiableTranscriptEvidenceForWindow(persistedReceipt, normWin)
      ) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `shotDecisions「${shotLabel}」为无画面帧的纯对白选定，但收据 ${receiptId} 未覆盖该源窗的真实对白匹配证据。`,
        );
      }
    }

    normalizedIncomingDecisions.push({
      shotLabel,
      receiptId,
      ...(artifactId ? { artifactId } : {}),
      ...(revisionId ? { revisionId } : {}),
      ...(blobId ? { blobId } : {}),
      digest,
      checkedTimesMs,
      verdict: rawDecision.verdict,
      ...(issues.length ? { issues } : {}),
      rationale,
      ...(replacedFromRevisionId ? { replacedFromRevisionId } : {}),
      ...(normWin.startMs !== undefined ? { startMs: normWin.startMs } : {}),
      ...(normWin.endMs !== undefined ? { endMs: normWin.endMs } : {}),
      ...(effectiveUsage !== undefined ? { usage: effectiveUsage } : {}),
      ...(effectiveLockCut ? { lockCut: true } : {}),
      ...(effectiveVisualVerified !== undefined ? { visualVerified: effectiveVisualVerified } : {}),
      ...(normalizedScriptDigest !== undefined ? { scriptDigest: normalizedScriptDigest } : {}),
      ...(normalizedRefDigests !== undefined ? { referenceDigests: normalizedRefDigests } : {}),
      decidedAt: rawDecision.decidedAt ?? now,
    });
  }

  let next: DirectorWorkMemory;
  const preservedReceipts = existing?.memory.evidenceReceipts ?? [];
  if (mode === "replace" || !existing) {
    const combinedDecisions = replaceShotDecisions(
      existing?.memory.shotDecisions ?? [],
      normalizedIncomingDecisions,
    );
    next = sanitizeMemory({
      ...(normalizedGoalPatch ? { goal: normalizedGoalPatch } : {}),
      characters: normalizedIncomingChars,
      dialogues: normalizedIncomingDialogues,
      shots: normalizedIncomingShots,
      constraints: normalizedIncomingConstraints,
      referenceSamples: validatedIncomingSamples,
      ...(existing?.memory.latestSubtitle ? { latestSubtitle: existing.memory.latestSubtitle } : {}),
      ...(combinedDecisions.length ? { shotDecisions: combinedDecisions } : {}),
      ...(preservedReceipts.length ? { evidenceReceipts: preservedReceipts } : {}),
      lastSourceMessageId: sourceMessageId ?? existing?.memory.lastSourceMessageId ?? null,
    });
  } else {
    const base = existing.memory;
    const charsByName = new Map(base.characters.map(c => [c.name, c]));
    for (const c of normalizedIncomingChars) charsByName.set(c.name, c);
    const dialogues = [...base.dialogues];
    for (const d of normalizedIncomingDialogues) {
      const idx = dialogues.findIndex(item => (item.shotLabel ?? "") === (d.shotLabel ?? "") && item.line === d.line);
      if (idx >= 0) dialogues[idx] = d;
      else dialogues.push(d);
    }
    const shotsByLabel = new Map(base.shots.map(s => [s.label, s]));
    for (const s of normalizedIncomingShots) shotsByLabel.set(s.label, s);
    const samplesByKey = new Map(base.referenceSamples.map(r => [r.referenceKey, r]));
    for (const r of validatedIncomingSamples) {
      samplesByKey.set(r.referenceKey, r);
    }
    const mergedDecisions = mergeShotDecisions(
      base.shotDecisions ?? [],
      normalizedIncomingDecisions,
    );
    const mergedGoal = normalizedGoalPatch ? { ...(base.goal ?? {}), ...normalizedGoalPatch } : base.goal;
    next = sanitizeMemory({
      ...(mergedGoal ? { goal: mergedGoal } : {}),
      characters: [...charsByName.values()],
      dialogues,
      shots: [...shotsByLabel.values()],
      constraints: [...base.constraints, ...normalizedIncomingConstraints],
      referenceSamples: [...samplesByKey.values()],
      ...(base.latestSubtitle ? { latestSubtitle: base.latestSubtitle } : {}),
      ...(mergedDecisions.length ? { shotDecisions: mergedDecisions } : {}),
      ...(preservedReceipts.length ? { evidenceReceipts: preservedReceipts } : {}),
      lastSourceMessageId: sourceMessageId ?? base.lastSourceMessageId ?? null,
    });
  }

  const nextRevision = (existing?.revision ?? 0) + 1;
  stmt(db, `
    INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(work_id) DO UPDATE SET
      revision = excluded.revision,
      memory_json = excluded.memory_json,
      updated_at = excluded.updated_at
  `).run(patch.workId, scope.ownerId, scope.conversationId, nextRevision, canonicalJson(next), now);
  return { workId: patch.workId, revision: nextRevision, memory: next };
}

export function syncReferenceSampleOnRunSucceeded(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  proposalId: string | null,
  runId: string,
): void {
  if (!proposalId || !hasDirectorWorkMemoryTable(db)) return;
  const existing = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, scope.workId);
  if (!existing || existing.memory.referenceSamples.length === 0) return;
  let changed = false;
  const updated = existing.memory.referenceSamples.map(sample => {
    if (sample.sampleProposalId === proposalId && sample.status === "pending_sample") {
      changed = true;
      return { ...sample, sampleRunId: runId, status: "sample_ready" as const };
    }
    return sample;
  });
  if (!changed) return;
  stmt(db, "UPDATE director_work_memory SET revision = revision + 1, memory_json = ?, updated_at = ? WHERE work_id = ?")
    .run(canonicalJson(sanitizeMemory({ ...existing.memory, referenceSamples: updated })), now, scope.workId);
}

/**
 * 仅在当前作品已存在导演记忆行时，按字幕确切修订（artifactId + revisionId）去重同步非正文派生元数据；
 * 同一修订重复调用不递增版本，异常不静默吞没以便上层保留失败可见性。
 */
export function syncSubtitleDeliveryMemory(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  delivery: DirectorSubtitleDeliveryMemory,
): { updated: boolean; deduplicated: boolean; revision: number | null } {
  if (!hasDirectorWorkMemoryTable(db)) {
    return { updated: false, deduplicated: false, revision: null };
  }
  const existing = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, scope.workId);
  if (!existing) {
    return { updated: false, deduplicated: false, revision: null };
  }
  const prev = existing.memory.latestSubtitle;
  if (
    prev
    && prev.artifactId === delivery.artifactId
    && prev.revisionId === delivery.revisionId
    && prev.revisionNumber === delivery.revisionNumber
    && prev.cueCount === delivery.cueCount
  ) {
    return { updated: false, deduplicated: true, revision: existing.revision };
  }
  const next = sanitizeMemory({
    ...existing.memory,
    latestSubtitle: delivery,
  });
  const nextRevision = existing.revision + 1;
  stmt(db, `
    UPDATE director_work_memory
    SET revision = ?, memory_json = ?, updated_at = ?
    WHERE work_id = ? AND owner_id = ? AND conversation_id = ?
  `).run(nextRevision, canonicalJson(next), now, scope.workId, scope.ownerId, scope.conversationId);
  return { updated: true, deduplicated: false, revision: nextRevision };
}

/**
 * 仅由服务端在真实取帧或本地实测后同步写入版本化选镜收据摘要（按 receiptId 幂等，不含图像字节），
 * 供跨轮与授权续剪复用上下文并防范伪造或过期收据。
 */
export function syncShotEvidenceReceipt(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  receipt: DirectorShotEvidenceReceiptSummary,
): { updated: boolean; deduplicated: boolean } {
  if (!hasDirectorWorkMemoryTable(db)) return { updated: false, deduplicated: false };
  const workExists = stmt(db, `
    SELECT 1 FROM works WHERE id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1
  `).get(scope.workId, scope.ownerId, scope.conversationId);
  if (!workExists) return { updated: false, deduplicated: false };

  const normalizedIncoming = sanitizeEvidenceReceiptSummary(receipt);
  if (!normalizedIncoming) return { updated: false, deduplicated: false };

  const existing = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, scope.workId);
  const base = existing?.memory ?? emptyMemory();
  const list = [...(base.evidenceReceipts ?? [])];
  const idx = list.findIndex(item => item.receiptId === normalizedIncoming.receiptId);
  if (idx >= 0) {
    const prev = list[idx]!;
    if (canonicalEvidenceReceiptKey(prev) === canonicalEvidenceReceiptKey(normalizedIncoming)) {
      return { updated: false, deduplicated: true };
    }
    list[idx] = normalizedIncoming;
  } else {
    list.push(normalizedIncoming);
  }
  const next = sanitizeMemory({
    ...base,
    evidenceReceipts: list,
  });
  const nextRevision = (existing?.revision ?? 0) + 1;
  stmt(db, `
    INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(work_id) DO UPDATE SET
      revision = excluded.revision,
      memory_json = excluded.memory_json,
      updated_at = excluded.updated_at
  `).run(scope.workId, scope.ownerId, scope.conversationId, nextRevision, canonicalJson(next), now);
  return { updated: true, deduplicated: false };
}

export function readWorkDirectorView(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  enabledFreeKinds: readonly string[] = [],
  options?: { proactiveMemoryBudgetChars?: number },
): DirectorWorkView {
  const stored = readWorkDirectorMemoryRow(db, ownerId, conversationId, workId);
  const fullMemory = stored?.memory ?? emptyMemory();
  const projectedMemory = options?.proactiveMemoryBudgetChars
    ? projectMemoryForProactiveContext(fullMemory, options.proactiveMemoryBudgetChars)
    : { memory: fullMemory, memoryOmitted: undefined };
  const memory = projectedMemory.memory;
  const confirmations = readWorkConfirmations(db, ownerId, conversationId, workId);

  // 1) 最新 1 版成片与使用索引（单次 SQL，不扫 24 版历史）；2) 统一收集当前作品素材与去重统计（与 read_run 共用）。
  const cutProjection = projectLatestWorkCut(db, ownerId, conversationId, workId, confirmations);
  const collected = collectWorkReadySources(
    db,
    ownerId,
    conversationId,
    workId,
    cutProjection.usage,
    confirmations,
    cutProjection.latestCutRows,
  );

  // 3) 仅在存在非成功操作时才读取对应运行的尝试与缺口，普通全成功聊天零额外查询。
  const totalRuns = stmt(db, `
    SELECT COUNT(*) FROM production_runs
    WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
  `).pluck().get(ownerId, conversationId, workId) as number;

  const nonSucceededOpRows = stmt(db, `
    SELECT
      r.id AS run_id,
      r.state AS run_state,
      r.issue_json AS run_issue_json,
      o.id,
      o.spec_json,
      o.state,
      o.output_blob_id,
      o.output_revision_id
    FROM production_runs r
    JOIN production_operations o ON o.run_id = r.id
    WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ?
      AND r.state != 'succeeded'
      AND o.state != 'succeeded'
    ORDER BY r.created_seq DESC, o.rowid DESC
    LIMIT 6
  `).all(ownerId, conversationId, workId) as Array<OperationRow & {
    run_state: RunRow["state"];
    run_issue_json: string | null;
  }>;

  const productionGaps: DirectorProductionGap[] = [];
  if (nonSucceededOpRows.length > 0) {
    const alternativePool = toAlternativePool(collected.readySources);
    const attemptsByRun = new Map<string, ReturnType<typeof attemptsFor>>();
    for (const opRow of nonSucceededOpRows) {
      let runAttempts = attemptsByRun.get(opRow.run_id);
      if (!runAttempts) {
        runAttempts = attemptsFor(db, opRow.run_id);
        attemptsByRun.set(opRow.run_id, runAttempts);
      }
      let spec: OperationSpec | undefined;
      try {
        spec = JSON.parse(opRow.spec_json) as OperationSpec;
      } catch {
        spec = undefined;
      }
      const opAttempts = runAttempts.filter(a => a.operation_id === opRow.id);
      const assessed = assessOperationStatus(db, opRow, spec, opAttempts, opRow.run_issue_json);
      if (assessed.submissionStatus === "succeeded") continue;
      const targetMediaKind: "video" | "image" | "audio" = spec?.kind === "image"
        ? "image"
        : spec?.kind === "speech" || spec?.kind === "music"
          ? "audio"
          : "video";
      productionGaps.push({
        runId: opRow.run_id,
        runState: opRow.run_state,
        operationId: opRow.id,
        kind: spec?.kind ?? "unknown",
        providerId: assessed.providerId,
        modelId: assessed.modelId,
        submissionStatus: assessed.submissionStatus,
        replaceable: assessed.replaceable,
        issueCode: assessed.issueCode,
        issueMessage: assessed.issueMessage,
        requestedDurationSeconds: assessed.requestedDurationSeconds,
        replacementCandidates: assessed.replaceable
          ? selectSameWorkReplacementCandidates(alternativePool, targetMediaKind, opRow.id, opRow.run_id, 2)
          : [],
      });
    }
  }

  // 4) 单次 SQL 读取轻量关联授权摘要（完整账务与余额变动按需通过 read_run 获取）。
  const authorizations = readWorkAuthorizationDigests(db, ownerId, conversationId, workId, 5);

  const freeSearchKindsDone = (stmt(db, collected.conversationWorkCount <= 1
    ? `SELECT DISTINCT json_extract(query_json, '$.kind') AS kind
       FROM material_search_batches
       WHERE owner_id = ? AND conversation_id = ? AND (work_id = ? OR work_id IS NULL)`
    : `SELECT DISTINCT json_extract(query_json, '$.kind') AS kind
       FROM material_search_batches
       WHERE owner_id = ? AND conversation_id = ? AND work_id = ?`,
  ).all(ownerId, conversationId, workId) as { kind: string | null }[])
    .map(r => r.kind)
    .filter((k): k is string => Boolean(k));

  const readyVideoMs = collected.rawVideoMs > 0 ? collected.rawVideoMs : collected.latestRenderedVideoMs;
  const targetDurationSeconds = fullMemory.goal?.targetDurationSeconds ?? null;
  // 分层预算截断：保护原片/候选与最新成片，确保 20+ 素材与多次渲染不会挤走原片。
  const shownReadySources = capWorkReadySources(collected.readySources, 24);
  const omittedReadySources = Math.max(0, collected.readySources.length - shownReadySources.length);
  const editableVersions = cutProjection.latestEditableVersion ? [cutProjection.latestEditableVersion] : [];
  const omittedEditableVersions = Math.max(0, cutProjection.totalEditableVersions - editableVersions.length);
  const shownRuns = Math.min(totalRuns, Math.max(authorizations.length, editableVersions.length));
  const restoreHint = projectedMemory.memoryOmitted
    ? "创作记忆超出当前模型窗口的主动注入比例预算，已按整项明示省略部分记忆段（数据库已完整保存）；需要完整创作记忆请调用 read_work 取回全文。更早运行、旧版本、完整账务或历史备选可按需用 list_production / read_run / read_artifact / list_library_assets 恢复。"
    : "此处仅展示当前作品精简去重摘要与最新成片；更早运行、旧版本、完整账务或历史备选可按需用 list_production / read_run / read_artifact / list_library_assets 恢复。";

  return {
    workId,
    revision: stored?.revision ?? 0,
    memory,
    sourceProgress: {
      targetDurationSeconds,
      readyVideoMs,
      remainingGapSeconds: targetDurationSeconds !== null ? Math.max(0, Math.ceil((targetDurationSeconds * 1000 - readyVideoMs) / 1000)) : null,
      sourceKindsPresent: [...collected.sourceKinds],
      readySources: shownReadySources,
      unscopedSessionSources: collected.unscopedSessionSources.slice(0, 8),
      freeSearchKindsDone,
      enabledFreeKinds: [...new Set(enabledFreeKinds)],
    },
    editableVersions,
    productionGaps,
    authorizations,
    reviewConfirmations: {
      adoptedRevisionIds: confirmations.adoptedRevisionIds,
      finalizedRevisionIds: confirmations.finalizedRevisionIds,
    },
    historySummary: {
      totalRuns,
      shownRuns,
      olderRunsAvailable: totalRuns > shownRuns,
      totalReadySources: collected.readySources.length,
      omittedReadySources,
      deduplicatedAlternatives: collected.deduplicatedAlternatives,
      totalEditableVersions: cutProjection.totalEditableVersions,
      omittedEditableVersions,
      ...(projectedMemory.memoryOmitted ? { memoryOmitted: projectedMemory.memoryOmitted } : {}),
      restoreHint,
    },
  };
}

export function readDirectorContextForTurn(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  editingWorkId: string | null,
  enabledFreeKinds: readonly string[] = [],
  contextWindow?: number,
): { activeWork: DirectorWorkView } | null {
  if (!editingWorkId) return null;
  const view = readWorkDirectorView(db, ownerId, conversationId, editingWorkId, enabledFreeKinds, {
    proactiveMemoryBudgetChars: proactiveMemoryBudgetChars(contextWindow),
  });
  if (
    view.revision === 0
    && view.sourceProgress.readySources.length === 0
    && view.sourceProgress.unscopedSessionSources.length === 0
    && view.sourceProgress.freeSearchKindsDone.length === 0
    && view.productionGaps.length === 0
    && view.authorizations.length === 0
    && view.editableVersions.length === 0
  ) {
    return null;
  }
  return { activeWork: view };
}

// —— prepare_production 结构化薄护栏（零聊天原文正则否决链） ——

export function assertPreExpandDirectorGuards(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  actionSourceMessageId: string,
  rawSpec: ToolProductionIntent,
  _catalog: QuoteCatalog,
): void {
  const message = getMessageRow(db, scope.ownerId, actionSourceMessageId);
  if (!message || message.role !== "user") return;
  const videoOps = rawSpec.operations.filter(
    (op): op is Extract<ToolProductionIntent["operations"][number], { kind: "video" }> => op.kind === "video",
  );
  if (videoOps.length <= 1) return;

  // 仅当同一提案未走 outputCount > 1 时，拦截完全相同的视频操作重复副本（零自然语言正则）。
  const usesOutputCount = videoOps.some(op => (op.parameters.outputCount ?? 1) > 1);
  if (usesOutputCount) return;
  const signatures = new Set(
    videoOps.map(op => canonicalJson({ model: op.model, inputs: op.inputs, parameters: op.parameters })),
  );
  if (signatures.size < videoOps.length) {
    throw new AgentToolError(
      "INVALID_INPUT",
      "检测到同一提案中存在完全重复的视频镜头操作，已拒绝意外重复生成；如需单镜多候选请使用 outputCount（2–4）。",
    );
  }
}

export function assertPostBindDirectorGuards(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  actionSourceMessageId: string,
  intent: ProductionIntent,
  _enabledFreeKinds: readonly string[] = [],
): { trackedRiskKeys: string[]; isSmallSample: boolean } {
  const message = getMessageRow(db, scope.ownerId, actionSourceMessageId);
  if (!message || message.role !== "user") return { trackedRiskKeys: [], isSmallSample: false };
  const videoOps = intent.operations.filter(
    (op): op is Extract<OperationRequest, { kind: "video" }> => op.kind === "video",
  );
  const stored = intent.workId
    ? readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, intent.workId)
    : null;

  // 1) 结构化图片附件防静默丢图：
  // 仅依据本轮消息结构化挂载（uploads_json 图片上传或 references_json 图片制品引用）判定，绝不重扫聊天原文或镜头提示词。
  const nonSourceVideoOps = videoOps.filter(op => !hasFlowSourceVideo(op.parameters));
  if (nonSourceVideoOps.length > 0) {
    let parsedUploads: unknown = [];
    if (message.uploads_json) {
      try {
        parsedUploads = JSON.parse(message.uploads_json);
      } catch {
        parsedUploads = [];
      }
    }
    const uploads = Array.isArray(parsedUploads)
      ? parsedUploads as { kind?: unknown; mimeType?: unknown; blobId?: unknown; source?: { artifactId?: unknown } }[]
      : [];
    const candidateArtifactIds = new Set<string>();
    let hasUploadedImage = false;
    for (const up of uploads) {
      if (!up || typeof up !== "object") continue;
      if (up.kind === "image" || (typeof up.mimeType === "string" && up.mimeType.startsWith("image/"))) {
        hasUploadedImage = true;
        break;
      }
      if (typeof up.source?.artifactId === "string" && up.source.artifactId.length > 0) {
        candidateArtifactIds.add(up.source.artifactId);
      }
      if (typeof up.blobId === "string" && up.blobId.length > 0) {
        const blobRow = stmt(
          db,
          "SELECT mime_type FROM production_blobs WHERE id = ? AND owner_id = ?",
        ).get(up.blobId, scope.ownerId) as { mime_type: string } | undefined;
        if (blobRow?.mime_type?.startsWith("image/")) {
          hasUploadedImage = true;
          break;
        }
      }
    }
    let parsedRefs: unknown = null;
    try {
      parsedRefs = JSON.parse(message.references_json);
    } catch {
      parsedRefs = null;
    }
    const refArtifacts = parsedRefs && typeof parsedRefs === "object" && !Array.isArray(parsedRefs)
      ? (parsedRefs as { artifacts?: { artifactId?: unknown }[] }).artifacts
      : undefined;
    for (const ref of Array.isArray(refArtifacts) ? refArtifacts : []) {
      if (typeof ref?.artifactId === "string" && ref.artifactId.length > 0) {
        candidateArtifactIds.add(ref.artifactId);
      }
    }
    let hasReferencedImage = false;
    if (!hasUploadedImage) {
      for (const artifactId of candidateArtifactIds) {
        const row = stmt(
          db,
          "SELECT kind FROM artifacts WHERE id = ? AND owner_id = ? AND conversation_id = ?",
        ).get(artifactId, scope.ownerId, scope.conversationId) as { kind: string } | undefined;
        if (row?.kind === "image") {
          hasReferencedImage = true;
          break;
        }
      }
    }
    if (hasUploadedImage || hasReferencedImage) {
      const imageProducerIds = new Set(intent.operations.filter(op => op.kind === "image").map(op => op.operationId));
      const hasBoundImage = (op: Extract<OperationRequest, { kind: "video" }>): boolean =>
        videoImageSlots(op.parameters).length > 0
        || op.inputs.some(inp => inp.kind === "operation_output" && imageProducerIds.has(inp.producerOperationId));
      const boundOps = nonSourceVideoOps.filter(hasBoundImage);
      const hasImageOpConsumingAttachment = intent.operations.some(
        op => op.kind === "image" && op.inputs.some(inp => inp.kind === "artifact_revision" || inp.kind === "blob"),
      );
      if (boundOps.length === 0 && !hasImageOpConsumingAttachment) {
        const unsupportedOp = nonSourceVideoOps.find(op => videoImageFeatures(op.model.modelId).length === 0);
        if (unsupportedOp) {
          throw new AgentToolError(
            "CAPABILITY_UNAVAILABLE",
            `本轮消息挂载了图片附件，但所选视频型号（${unsupportedOp.model.modelId}）不支持参考图/首尾帧；已拒绝静默丢图降级为纯文生视频，请改用支持参考图的已启用模型。`,
          );
        }
        throw new AgentToolError(
          "INVALID_INPUT",
          "本轮消息挂载了图片附件，但整批提案没有任何视频或图片操作绑定该图片；请在对应镜头的 inputs 与 firstFrameSlot / referenceImageSlots 中绑定参考图，避免整批静默丢图。",
        );
      }
    }
  }

  // 2) 结构化小样跟踪（只记录，绝不以正则或小样门槛拦截多镜提案）
  const trackedRiskKeys: string[] = [];
  let isSmallSample = false;
  const imageVideoOps = videoOps.filter(op => videoImageSlots(op.parameters).length > 0);
  if (imageVideoOps.length > 0 && stored && stored.memory.referenceSamples.length > 0) {
    const usedKeys = new Set<string>();
    for (const op of imageVideoOps) {
      for (const { slot } of videoImageSlots(op.parameters)) {
        const ref = op.inputs[slot];
        if (ref?.kind === "blob") usedKeys.add(ref.blobId);
        else if (ref?.kind === "artifact_revision") usedKeys.add(`${ref.artifactId}:${ref.revisionId}`);
      }
    }
    const unapprovedRiskKeys = [...usedKeys].filter(key =>
      stored.memory.referenceSamples.some(s => s.status !== "approved" && s.referenceKey === key),
    );
    const singleOp = videoOps.length === 1 ? videoOps[0]! : null;
    const isFlowSingleSample = Boolean(
      singleOp
      && intent.purpose === "draft"
      && singleOp.model.providerId === "flow-browser"
      && (singleOp.parameters.outputCount ?? 1) === 1
      && singleOp.parameters.durationSeconds <= 15,
    );
    const isNonFlowSmallSample = Boolean(
      singleOp
      && intent.purpose === "draft"
      && singleOp.model.providerId !== "flow-browser"
      && (singleOp.parameters.outputCount ?? 1) === 1
      && singleOp.parameters.durationSeconds <= 6,
    );
    if (unapprovedRiskKeys.length > 0 && (isFlowSingleSample || isNonFlowSmallSample)) {
      isSmallSample = true;
      trackedRiskKeys.push(...unapprovedRiskKeys);
    }
  }

  return { trackedRiskKeys, isSmallSample };
}

export function recordReferenceSampleProposal(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  referenceKeys: readonly string[],
  proposalId: string,
  sourceMessageId: string,
): void {
  if (referenceKeys.length === 0) return;
  upsertWorkDirectorMemory(
    db,
    now,
    scope,
    {
      workId: scope.workId,
      mode: "merge",
      referenceSamples: referenceKeys.map(referenceKey => ({
        referenceKey,
        riskNote: "参考图风险小样验证中",
        sampleProposalId: proposalId,
        status: "pending_sample" as const,
      })),
    },
    sourceMessageId,
  );
}
