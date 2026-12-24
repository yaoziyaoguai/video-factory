import type {
  InputRef,
  MixedConcatAudioMix,
  MixedConcatDataCards,
  MixedConcatMusic,
  MixedConcatLipSync,
  NormalizedCropBox,
  OperationSpec,
  ProviderUsage,
  RenderSubtitles,
} from "../../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "../db.js";
import { AgentError } from "../errors.js";
import { MAX_VISUAL_PATCHES } from "../finishing-transforms.js";
import { parseFinishingQcReceipt } from "../finishing-qc.js";
import { isSingleShotCandidatePlan } from "../flow-video-plan.js";
import type { ProductionBlobs } from "../production-blobs.js";
import {
  attemptOutput,
  attemptsFor,
  completedUsage,
  operationOutputRevision,
  operationsFor,
  runRow,
  snapshotFor,
} from "../production-store.js";
import { readDeliveryReview } from "./continuation.js";
import { frozenEdit } from "../remix.js";
import {
  findFinalOutputOperationSpec,
  findMatchingSucceededAttempt,
  resolveCanonicalRenderOperation,
} from "../run-output-locator.js";
import {
  assessOperationStatus,
  classifyAssetUsageStatus,
  collectWorkReadySources,
  projectLatestWorkCut,
  readRunAuthorizationSummary,
  readWorkConfirmations,
  selectSameWorkReplacementCandidates,
  toAlternativePool,
  type AssetUsageStatus,
  type OperationSubmissionStatus,
  type WorkAlternativeCandidate,
  type WorkAuthorizationSummary,
} from "./work-assets-projection.js";

export interface ContinuitySourceRef {
  kind: "artifact_revision" | "blob";
  artifactId?: string;
  revisionId?: string;
  blobId?: string;
  title?: string;
}

export interface ContinuityOperationOutput {
  operationId: string;
  kind: string;
  state: string;
  providerId: string | null;
  modelId: string | null;
  sourceCategory: "flow" | "colab" | "generated" | "local_render" | "unknown";
  requestedDurationSeconds: number | null;
  submissionStatus: OperationSubmissionStatus;
  usageStatus: AssetUsageStatus;
  replaceable: boolean;
  artifactId: string | null;
  revisionId: string | null;
  blobId: string | null;
  mimeType: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  resolution: string | null;
  downloadOption: string | null;
  promptExcerpt: string | null;
  dubText?: string;
  qcWarnings?: string[];
  issueCode?: string;
  issueMessage?: string;
  duplicateOfOperationId?: string;
}

export interface ContinuityPreservedOutput {
  operationId: string;
  kind: string;
  providerId: string | null;
  artifactId: string | null;
  revisionId: string | null;
  blobId: string;
  mimeType: string | null;
  durationMs: number | null;
  usageStatus: AssetUsageStatus;
}

export interface ContinuityReplaceableGap {
  operationId: string;
  kind: string;
  providerId: string | null;
  modelId: string | null;
  submissionStatus: OperationSubmissionStatus;
  replaceable: boolean;
  issueCode: string | null;
  issueMessage: string | null;
  requestedDurationSeconds: number | null;
  sameWorkAlternatives: WorkAlternativeCandidate[];
  nextSteps: string[];
}

export interface ContinuityQualityWarning {
  operationId: string;
  artifactId: string | null;
  revisionId: string | null;
  warnings: string[];
}

export interface ContinuityVisualTimeAnchor {
  sourceMs: number;
  targetMs: number;
}

export interface ContinuityVisualPatchKeyframe {
  timeMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg?: number;
}

export interface ContinuityVisualPatch {
  id?: string;
  kind: "blur_mask" | "text_patch" | "image_patch";
  startMs: number;
  endMs: number;
  keyframeCount: number;
  keyframes: ContinuityVisualPatchKeyframe[];
  keyframesTruncated?: boolean;
  trackRegion?: boolean;
  sourceCrop?: NormalizedCropBox;
  opacity?: number;
  blurStrength?: number;
  backdropBlur?: number;
  feather?: number;
  fitMode?: "contain" | "cover" | "stretch";
  textColor?: string;
  backgroundColor?: string;
  backgroundOpacity?: number;
  fontWeight?: "regular" | "bold";
  /** 仅标明文字贴片存在与字数，不向按需读运行视图泄露文字原文。 */
  hasText?: boolean;
  textLength?: number;
  /** image_patch 的可追溯图片资产来源（经冻结 inputSlot 解析）。 */
  source?: ContinuitySourceRef;
}

export type ContinuityAudioProtection = "copy_if_compatible" | "reencode";

export interface ContinuityShot {
  shotIndex: number;
  segmentId: string;
  kind: "video" | "image";
  label: string;
  timelineStartMs: number;
  timelineEndMs: number;
  durationMs: number;
  sourceStartMs: number;
  sourceDurationMs: number | null;
  originalGain: number | null;
  source: ContinuitySourceRef;
  pictureSource?: {
    source: ContinuitySourceRef;
    sourceStartMs: number;
  };
  fitMode?: string;
  framing?: string;
  kenBurns?: string;
  flipHorizontal?: boolean;
  timeAnchors?: ContinuityVisualTimeAnchor[];
}

export type ContinuityEditableTimeline =
  | {
      available: true;
      runId: string;
      baseRevision: { artifactId: string; revisionId: string };
      remixOfRunId: string | null;
      totalDurationMs: number;
      canvas: { width?: number; height?: number; fps?: number; fitMode?: string };
      shots: ContinuityShot[];
      narration: {
        source: ContinuitySourceRef;
        timelineStartMs: number;
        gain: number;
      } | null;
      music: (Omit<MixedConcatMusic, "inputSlot"> & { source: ContinuitySourceRef }) | null;
      audioMix: MixedConcatAudioMix | null;
      subtitles: RenderSubtitles | null;
      dataCards: MixedConcatDataCards | null;
      visualPatches?: ContinuityVisualPatch[];
      audioProtection?: ContinuityAudioProtection;
      lipSync?: MixedConcatLipSync;
    }
  | {
      available: false;
      reason: string;
    };

export interface RunContinuityDetail {
  deliveryReview?: NonNullable<ReturnType<typeof readDeliveryReview>>;
  candidatePlan: { count: number; shotSeconds: number } | null;
  authorization: WorkAuthorizationSummary | null;
  operationOutputs: ContinuityOperationOutput[];
  preservedOutputs: ContinuityPreservedOutput[];
  replaceableGaps: ContinuityReplaceableGap[];
  qualityWarnings: ContinuityQualityWarning[];
  deduplicatedAlternatives: number;
  editableTimeline: ContinuityEditableTimeline;
  verificationNotice: {
    videoWatched: false;
    audioAudited: false;
    reminder: string;
  };
}

function summarizePrompt(inputs: readonly InputRef[]): string | null {
  const textInput = inputs.find(ref => ref.kind === "text");
  if (!textInput || textInput.kind !== "text") return null;
  const normalized = textInput.text.replace(/\s+/gu, " ").trim();
  if (!normalized) return null;
  const chars = [...normalized];
  return chars.length > 160 ? `${chars.slice(0, 159).join("")}…` : normalized;
}

function projectSegmentTimeAnchors(raw: unknown): ContinuityVisualTimeAnchor[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const anchors: ContinuityVisualTimeAnchor[] = [];
  for (const item of raw.slice(0, 16)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { sourceMs?: unknown; targetMs?: unknown };
    if (typeof rec.sourceMs === "number" && Number.isFinite(rec.sourceMs) && typeof rec.targetMs === "number" && Number.isFinite(rec.targetMs)) {
      anchors.push({ sourceMs: rec.sourceMs, targetMs: rec.targetMs });
    }
  }
  return anchors.length > 0 ? anchors : undefined;
}

function projectVisualPatches(
  db: AgentDatabase,
  ownerId: string,
  rawPatches: unknown,
  inputs: readonly InputRef[],
  slots: ReadonlyMap<number, string>,
): ContinuityVisualPatch[] | undefined {
  if (!Array.isArray(rawPatches) || rawPatches.length === 0) return undefined;
  const result: ContinuityVisualPatch[] = [];
  for (const item of rawPatches.slice(0, MAX_VISUAL_PATCHES)) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    if (p.kind !== "blur_mask" && p.kind !== "text_patch" && p.kind !== "image_patch") continue;
    if (typeof p.startMs !== "number" || typeof p.endMs !== "number" || !Array.isArray(p.keyframes)) continue;

    const allFrames: ContinuityVisualPatchKeyframe[] = [];
    for (const kf of p.keyframes) {
      if (!kf || typeof kf !== "object") continue;
      const k = kf as Record<string, unknown>;
      if (
        typeof k.timeMs === "number"
        && typeof k.x === "number"
        && typeof k.y === "number"
        && typeof k.width === "number"
        && typeof k.height === "number"
      ) {
        allFrames.push({
          timeMs: k.timeMs,
          x: k.x,
          y: k.y,
          width: k.width,
          height: k.height,
          ...(typeof k.rotationDeg === "number" ? { rotationDeg: k.rotationDeg } : {}),
        });
      }
    }
    const maxKeyframes = 16;
    const patchOut: ContinuityVisualPatch = {
      ...(typeof p.id === "string" && p.id ? { id: p.id } : {}),
      kind: p.kind,
      startMs: p.startMs,
      endMs: p.endMs,
      keyframeCount: allFrames.length,
      keyframes: allFrames.slice(0, maxKeyframes),
      ...(allFrames.length > maxKeyframes ? { keyframesTruncated: true } : {}),
      ...(typeof p.opacity === "number" ? { opacity: p.opacity } : {}),
      ...(typeof p.blurStrength === "number" ? { blurStrength: p.blurStrength } : {}),
      ...(typeof p.backdropBlur === "number" ? { backdropBlur: p.backdropBlur } : {}),
      ...(typeof p.feather === "number" ? { feather: p.feather } : {}),
      ...(p.fitMode === "contain" || p.fitMode === "cover" || p.fitMode === "stretch" ? { fitMode: p.fitMode } : {}),
      ...(typeof p.textColor === "string" ? { textColor: p.textColor } : {}),
      ...(typeof p.backgroundColor === "string" ? { backgroundColor: p.backgroundColor } : {}),
      ...(typeof p.backgroundOpacity === "number" ? { backgroundOpacity: p.backgroundOpacity } : {}),
      ...(p.fontWeight === "regular" || p.fontWeight === "bold" ? { fontWeight: p.fontWeight } : {}),
    };
    if (p.kind === "image_patch") {
      if (typeof p.trackRegion === "boolean") patchOut.trackRegion = p.trackRegion;
      const crop = p.sourceCrop as NormalizedCropBox | undefined;
      if (crop && [crop.x, crop.y, crop.width, crop.height].every(Number.isFinite)) {
        const { x, y, width, height } = crop;
        patchOut.sourceCrop = { x, y, width, height };
      }
    }
    if (typeof p.text === "string" && p.text.length > 0) {
      // 严禁把文字贴片原文直接回传给模型；仅回传有限元信息供二次修改判断是否已有文字贴片。
      patchOut.hasText = true;
      patchOut.textLength = [...p.text].length;
    }
    if (typeof p.inputSlot === "number" && Number.isInteger(p.inputSlot) && p.inputSlot >= 0) {
      patchOut.source = toSourceRef(db, ownerId, inputs[p.inputSlot], slots.get(p.inputSlot));
    }
    result.push(patchOut);
  }
  return result.length > 0 ? result : undefined;
}

function projectAudioProtection(raw: unknown): ContinuityAudioProtection | undefined {
  return raw === "copy_if_compatible" || raw === "reencode" ? raw : undefined;
}

function toSourceRef(
  db: AgentDatabase,
  ownerId: string,
  ref: InputRef | undefined,
  blobId: string | undefined,
): ContinuitySourceRef {
  if (ref?.kind === "artifact_revision") {
    const title = (
      db.prepare("SELECT title FROM artifacts WHERE id=? AND owner_id=?")
        .get(ref.artifactId, ownerId) as { title: string } | undefined
    )?.title;
    return {
      kind: "artifact_revision",
      artifactId: ref.artifactId,
      revisionId: ref.revisionId,
      ...(blobId ? { blobId } : {}),
      ...(title ? { title } : {}),
    };
  }
  return {
    kind: "blob",
    ...(blobId ? { blobId } : ref?.kind === "blob" ? { blobId: ref.blobId } : {}),
  };
}

function gapNextSteps(
  submissionStatus: OperationSubmissionStatus,
  replaceable: boolean,
  hasAlternatives: boolean,
  hasPreservedOutputs: boolean,
): string[] {
  if (!replaceable) {
    if (submissionStatus === "submitted_unknown") {
      return [
        "该操作已提交但结果待核实，严禁静默重发或重复扣费；请先保留原片并等待或查询原任务结果。",
      ];
    }
    return [
      "该操作处于已提交后停止或在途状态，暂不自动替换或重发；已保留本批其他成功产出。",
    ];
  }
  const steps: string[] = [];
  if (hasAlternatives) {
    steps.push("优先从 sameWorkAlternatives 选择本作品已有/预先授权候选进行免费本地剪辑或换画，不额外产生费用。");
  }
  if (hasPreservedOutputs) {
    steps.push("本批已成功的原片均已完整保留，可在获授权范围内直接剪辑已有原片，绝不用空白画面填补缺口。");
  }
  steps.push("如需补拍或改换文案/渠道重新生成，请向用户说明失败或未提交原因并等待明确指令后再准备新提案，不能悄悄重发。");
  return steps;
}

function positiveIntOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function positiveFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 为 Pi 的 read_run 组装接续制作只读视图：
 * 暴露关联授权、每项操作的来源/提交状态/实测分辨率与时长/使用状态/失败与未提交缺口、
 * 同批保留原片与同作品去重可替换候选、可局部换画的原始时间线，以及明确的“未看画/未听音”核验边界。
 */
export function readRunContinuityDetail(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  runId: string,
): RunContinuityDetail {
  const row = runRow(db, runId);
  if (row.owner_id !== ownerId) {
    throw new AgentError("NOT_FOUND", "没有找到这个运行。");
  }
  const snapshot = snapshotFor(db, row);
  const opRows = operationsFor(db, runId);
  const attempts = attemptsFor(db, runId);
  const opSpecById = new Map<string, OperationSpec>(snapshot.spec.operations.map(op => [op.operationId, op as OperationSpec]));
  const confirmations = readWorkConfirmations(db, ownerId, row.conversation_id, row.work_id);
  const { usage: workUsage } = projectLatestWorkCut(db, ownerId, row.conversation_id, row.work_id, confirmations);
  const authorization = readRunAuthorizationSummary(db, row, opRows, attempts);

  const firstOpByDigest = new Map<string, string>();
  const preservedOutputs: ContinuityPreservedOutput[] = [];
  const qualityWarnings: ContinuityQualityWarning[] = [];
  let inRunDuplicates = 0;

  const operationOutputs: ContinuityOperationOutput[] = opRows.map(opRow => {
    const spec = opSpecById.get(opRow.id);
    const outRev = opRow.output_revision_id ? operationOutputRevision(db, runId, opRow.id) : undefined;
    const blob = opRow.output_blob_id
      ? (db.prepare("SELECT id, mime_type, duration_ms, digest, purged_at FROM production_blobs WHERE id=? AND owner_id=?")
          .get(opRow.output_blob_id, ownerId) as {
            id: string; mime_type: string; duration_ms: number | null; digest: string; purged_at: string | null;
          } | undefined)
      : undefined;
    const liveBlob = blob && blob.purged_at === null ? blob : undefined;
    const opAttempts = attempts.filter(a => a.operation_id === opRow.id);
    const matchedSucceeded = opRow.state === "succeeded"
      ? findMatchingSucceededAttempt({
          runId,
          operationId: opRow.id,
          operationState: opRow.state,
          outputBlobId: opRow.output_blob_id,
          outputBlobDigest: blob?.digest ?? null,
          attempts: opAttempts,
          readAttemptOutput: attemptId => attemptOutput(db, attemptId),
        })
      : null;
    const effectiveAttempt = opRow.state === "succeeded" ? matchedSucceeded?.attempt ?? undefined : opAttempts.at(-1);
    const usage: ProviderUsage | undefined = effectiveAttempt ? completedUsage(db, effectiveAttempt.id).usage : undefined;
    const effectiveReceipt = opRow.state === "succeeded"
      ? matchedSucceeded?.attemptOutput
      : (effectiveAttempt ? attemptOutput(db, effectiveAttempt.id) : undefined);
    const parsedReceipt = effectiveReceipt?.detail ? parseFinishingQcReceipt(effectiveReceipt.detail) : null;
    // 复用同一份 findMatchingSucceededAttempt 核验结果：仅当 blob/digest/completed 收据精确唯一匹配且 ok=true 才认可为已核实本地终剪实测。
    const verifiedLocalQc = matchedSucceeded?.receiptVerified && parsedReceipt?.ok ? parsedReceipt : null;
    const qc = verifiedLocalQc ?? parsedReceipt;
    const qcWarnings = qc?.warnings?.length ? [...qc.warnings] : undefined;
    const qcWidth = positiveIntOrNull(verifiedLocalQc?.width);
    const qcHeight = positiveIntOrNull(verifiedLocalQc?.height);
    const hasVerifiedQcDims = qcWidth !== null && qcHeight !== null;
    const qcDurationMs = positiveFiniteOrNull(verifiedLocalQc?.durationMs);
    const usageWidth = positiveIntOrNull(usage?.width);
    const usageHeight = positiveIntOrNull(usage?.height);
    const measuredWidth = usageWidth ?? (hasVerifiedQcDims ? qcWidth : null);
    const measuredHeight = usageHeight ?? (hasVerifiedQcDims ? qcHeight : null);
    const assessed = assessOperationStatus(db, opRow, spec, opAttempts, row.issue_json);

    let dubText: string | undefined;
    if (outRev) {
      try {
        const parsed = JSON.parse(outRev.content_json) as { dub?: { text?: string } };
        if (typeof parsed.dub?.text === "string" && parsed.dub.text.trim()) {
          dubText = parsed.dub.text;
        }
      } catch {
        // 忽略不可解析扩展字段，主元数据照常返回
      }
    }

    const isRenderedCut = spec?.kind === "render" && Boolean(liveBlob?.mime_type.startsWith("video/"));
    const usageStatus: AssetUsageStatus = opRow.state === "succeeded" && liveBlob
      ? classifyAssetUsageStatus(workUsage, {
          revisionId: outRev?.id ?? null,
          blobId: liveBlob.id,
          digest: liveBlob.digest,
          isRenderedCut,
        })
      : "unused";

    let duplicateOfOperationId: string | undefined;
    if (opRow.state === "succeeded" && liveBlob) {
      const priorOp = firstOpByDigest.get(liveBlob.digest);
      if (priorOp) {
        duplicateOfOperationId = priorOp;
        inRunDuplicates += 1;
      } else {
        firstOpByDigest.set(liveBlob.digest, opRow.id);
        preservedOutputs.push({
          operationId: opRow.id,
          kind: spec?.kind ?? "unknown",
          providerId: assessed.providerId,
          artifactId: outRev?.artifact_id ?? null,
          revisionId: outRev?.id ?? null,
          blobId: liveBlob.id,
          mimeType: liveBlob.mime_type,
          durationMs: liveBlob.duration_ms ?? qcDurationMs ?? usage?.mediaDurationMs ?? null,
          usageStatus,
        });
      }
    }

    if (qcWarnings?.length) {
      qualityWarnings.push({
        operationId: opRow.id,
        artifactId: outRev?.artifact_id ?? null,
        revisionId: outRev?.id ?? null,
        warnings: qcWarnings,
      });
    }

    return {
      operationId: opRow.id,
      kind: spec?.kind ?? "unknown",
      state: opRow.state,
      providerId: assessed.providerId,
      modelId: assessed.modelId,
      sourceCategory: assessed.sourceCategory,
      requestedDurationSeconds: assessed.requestedDurationSeconds,
      submissionStatus: assessed.submissionStatus,
      usageStatus,
      replaceable: assessed.replaceable,
      artifactId: outRev?.artifact_id ?? null,
      revisionId: outRev?.id ?? null,
      blobId: liveBlob?.id ?? opRow.output_blob_id ?? null,
      mimeType: liveBlob?.mime_type ?? blob?.mime_type ?? null,
      // 真实落盘媒体时长优先，缺省时复用精确匹配输出的本地终剪实测或供应商实测时长。
      durationMs: liveBlob?.duration_ms ?? blob?.duration_ms ?? qcDurationMs ?? usage?.mediaDurationMs ?? null,
      width: measuredWidth,
      height: measuredHeight,
      resolution: usage?.resolution ?? null,
      downloadOption: usage?.flow?.downloadOption ?? null,
      promptExcerpt: spec ? summarizePrompt(spec.inputs) : null,
      ...(dubText ? { dubText } : {}),
      ...(qcWarnings ? { qcWarnings } : {}),
      ...(assessed.issueCode ? { issueCode: assessed.issueCode } : {}),
      ...(assessed.issueMessage ? { issueMessage: assessed.issueMessage } : {}),
      ...(duplicateOfOperationId ? { duplicateOfOperationId } : {}),
    };
  });

  const nonSucceededOps = operationOutputs.filter(op => op.submissionStatus !== "succeeded");
  let workCandidates: WorkAlternativeCandidate[] = [];
  let workDeduplicated = 0;
  if (nonSucceededOps.length > 0 || qualityWarnings.length > 0) {
    const collected = collectWorkReadySources(db, ownerId, row.conversation_id, row.work_id, workUsage, confirmations);
    workCandidates = toAlternativePool(collected.readySources);
    workDeduplicated = collected.deduplicatedAlternatives;
  }

  const replaceableGaps: ContinuityReplaceableGap[] = nonSucceededOps.map(op => {
    const targetMediaKind: "video" | "image" | "audio" = op.kind === "image"
      ? "image"
      : op.kind === "speech" || op.kind === "music"
        ? "audio"
        : "video";
    const sameWorkAlternatives = op.replaceable
      ? selectSameWorkReplacementCandidates(workCandidates, targetMediaKind, op.operationId, runId, 5)
      : [];
    return {
      operationId: op.operationId,
      kind: op.kind,
      providerId: op.providerId,
      modelId: op.modelId,
      submissionStatus: op.submissionStatus,
      replaceable: op.replaceable,
      issueCode: op.issueCode ?? null,
      issueMessage: op.issueMessage ?? null,
      requestedDurationSeconds: op.requestedDurationSeconds,
      sameWorkAlternatives,
      nextSteps: gapNextSteps(op.submissionStatus, op.replaceable, sameWorkAlternatives.length > 0, preservedOutputs.length > 0),
    };
  });

  const finalOpSpec = findFinalOutputOperationSpec(snapshot.spec);
  const finalOpRow = finalOpSpec ? opRows.find(item => item.id === finalOpSpec.operationId) : undefined;
  let editableTimeline: ContinuityEditableTimeline = {
    available: false,
    reason: "本次运行尚未产出可局部修改的混合剪辑成片时间线。",
  };

  if (finalOpSpec?.kind === "render" && (finalOpSpec.parameters.assembly === "mixed_concat" || finalOpSpec.parameters.assembly === "timed_narrated_concat")) {
    if (!blobs) {
      editableTimeline = { available: false, reason: "当前运行环境未装配本地媒体存储，暂无法读取原时间线。" };
    } else if (!finalOpRow?.output_revision_id || finalOpRow.state !== "succeeded") {
      editableTimeline = { available: false, reason: "混合成片尚未成功交付，暂不可基于该运行局部修改。" };
    } else {
      const canonicalCheck = resolveCanonicalRenderOperation({
        targetOp: finalOpSpec,
        allOperations: snapshot.spec.operations,
        operationStatesById: new Map(opRows.map(r => [r.id, r.state] as const)),
        mode: "flatten_edit",
      });
      if (canonicalCheck.kind === "ambiguous" || canonicalCheck.kind === "not_flattenable") {
        editableTimeline = {
          available: false,
          reason: canonicalCheck.kind === "not_flattenable"
            ? `该成片包装包含无法证明扁平重编物理等价的变换（${canonicalCheck.reason}），已拒绝直接扁平局改以保护未改片段。`
            : `该成片源镜定位存在歧义（${canonicalCheck.reason}），已拒绝直接局部修改。`,
        };
      } else {
      try {
        const frozen = frozenEdit(db, blobs, ownerId, runId, finalOpRow.output_revision_id);
        if (!frozen) {
          editableTimeline = { available: false, reason: "该成片缺少可回溯的完整原素材或绑定信息，无法直接沿原时间线局部修改。" };
        } else {
          let cursorMs = 0;
          const shots: ContinuityShot[] = frozen.parameters.segments.map((seg, idx) => {
            const viewSeg = frozen.view.segments[idx]!;
            const timelineStartMs = cursorMs;
            const timelineEndMs = cursorMs + seg.durationMs;
            cursorMs = timelineEndMs;
            const picSrc = seg.kind === "video" && "pictureSource" in seg && seg.pictureSource ? seg.pictureSource : undefined;
            const segExtras = seg as Record<string, unknown>;
            const flipHorizontal = segExtras.flipHorizontal === true ? true : undefined;
            const timeAnchors = seg.kind === "video" ? projectSegmentTimeAnchors(segExtras.timeAnchors) : undefined;
            return {
              shotIndex: idx + 1,
              segmentId: viewSeg.id,
              kind: seg.kind,
              label: viewSeg.label,
              timelineStartMs,
              timelineEndMs,
              durationMs: seg.durationMs,
              sourceStartMs: seg.kind === "video" ? seg.startMs : 0,
              sourceDurationMs: viewSeg.sourceDurationMs ?? null,
              originalGain: viewSeg.originalGain,
              source: toSourceRef(db, ownerId, frozen.inputs[seg.inputSlot], frozen.slots.get(seg.inputSlot)),
              ...(picSrc
                ? {
                    pictureSource: {
                      source: toSourceRef(db, ownerId, frozen.inputs[picSrc.inputSlot], frozen.slots.get(picSrc.inputSlot)),
                      sourceStartMs: picSrc.startMs,
                    },
                  }
                : {}),
              ...(seg.fitMode ? { fitMode: seg.fitMode } : {}),
              ...(seg.kind === "video" && "framing" in seg && seg.framing ? { framing: seg.framing } : {}),
              ...(seg.kind === "image" && "kenBurns" in seg && seg.kenBurns ? { kenBurns: seg.kenBurns } : {}),
              ...(flipHorizontal ? { flipHorizontal } : {}),
              ...(timeAnchors ? { timeAnchors } : {}),
            };
          });
          const rawParams = frozen.parameters as Record<string, unknown>;
          const visualPatches = projectVisualPatches(db, ownerId, rawParams.visualPatches, frozen.inputs, frozen.slots);
          const audioProtection = projectAudioProtection(rawParams.audioProtection);
          const music = frozen.music
            ? (() => {
                const { inputSlot, ...rest } = frozen.music;
                return { ...rest, source: toSourceRef(db, ownerId, frozen.inputs[inputSlot], frozen.slots.get(inputSlot)) };
              })()
            : null;
          const narration = frozen.narration
            ? {
                source: toSourceRef(db, ownerId, frozen.inputs[frozen.narration.inputSlot], frozen.slots.get(frozen.narration.inputSlot)),
                timelineStartMs: frozen.narration.timelineStartMs,
                gain: frozen.narration.gain,
              }
            : null;
          editableTimeline = {
            available: true,
            runId: row.id,
            baseRevision: frozen.view.base,
            remixOfRunId: row.remix_of_run_id ?? null,
            totalDurationMs: cursorMs,
            canvas: {
              ...(frozen.parameters.width !== undefined ? { width: frozen.parameters.width } : {}),
              ...(frozen.parameters.height !== undefined ? { height: frozen.parameters.height } : {}),
              ...(frozen.parameters.fps !== undefined ? { fps: frozen.parameters.fps } : {}),
              ...(frozen.parameters.fitMode !== undefined ? { fitMode: frozen.parameters.fitMode } : {}),
            },
            shots,
            narration,
            music,
            audioMix: frozen.audioMix ?? null,
            subtitles: frozen.parameters.subtitles ?? null,
            dataCards: frozen.dataCards ?? null,
            ...(visualPatches ? { visualPatches } : {}),
            ...(audioProtection ? { audioProtection } : {}),
            ...(frozen.parameters.lipSync !== undefined ? { lipSync: frozen.parameters.lipSync } : {}),
          };
        }
      } catch (error) {
        if (!(error instanceof AgentError)) throw error;
        editableTimeline = { available: false, reason: error.code === "CAPABILITY_UNAVAILABLE"
          ? error.message : "原时间线引用的部分素材已归档或缺失，无法直接续改；请保留旧成片并按需要重新组织可用素材。" };
      }
      }
    }
  } else if (finalOpSpec?.kind === "video") {
    editableTimeline = {
      available: false,
      reason: preservedOutputs.length > 0 && replaceableGaps.length > 0
        ? `本次批次运行未全部完成，已保留 ${preservedOutputs.length} 项成功原片（见 preservedOutputs）并列出 ${replaceableGaps.length} 项失败/未提交缺口（见 replaceableGaps）；可在获授权范围内使用已有原片或同作品替代候选本地剪辑，不要静默重发或用空白填补。`
        : "本次运行产出的是独立生成的原片（不含混剪时间线）；如获用户明确换画或剪辑指令，可按选定区间使用 edit_video(action=\"patch\", workId, sourceVideo, pictureReplacements=[{startMs,endMs,...}]) 换画保原声，或用 edit_video(action=\"direct\") 新建可编辑剪辑副本。",
    };
  } else if (finalOpSpec?.kind === "render") {
    editableTimeline = {
      available: false,
      reason: `本次运行采用 ${finalOpSpec.parameters.assembly} 渲染，无多轨 mixed_concat 局部修改时间线；若需保留原声按时间段换画，可用 edit_video(action="patch", workId, sourceVideo, pictureReplacements=[{startMs,endMs,...}]) 或先用 edit_video(action="direct") 新建可编辑副本。`,
    };
  }

  const deliveryReview = row.state === "succeeded" ? readDeliveryReview(db, runId) : null;
  return {
    ...(deliveryReview ? { deliveryReview } : {}),
    candidatePlan: "scope" in snapshot.spec ? isSingleShotCandidatePlan(snapshot.spec) : null,
    authorization,
    operationOutputs,
    preservedOutputs,
    replaceableGaps,
    qualityWarnings,
    deduplicatedAlternatives: Math.max(inRunDuplicates, workDeduplicated),
    editableTimeline,
    verificationNotice: {
      videoWatched: false,
      audioAudited: false,
      reminder: "以上仅包含元数据、实测分辨率/时长、本地 QC 警告与时间线结构；模型并未观看完整视频画面，也无法听取真实音频读音（尤其是口播数字/多音字），向用户汇报时须如实说明核验范围。",
    },
  };
}
