import type {
  InputRef,
  MixedConcatAudioMix,
  MixedConcatDataCards,
  MixedConcatMusic,
  ProviderUsage,
  RenderSubtitles,
} from "../../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "../db.js";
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
import { frozenEdit } from "../remix.js";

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
}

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
    }
  | {
      available: false;
      reason: string;
    };

export interface RunContinuityDetail {
  candidatePlan: { count: number; shotSeconds: number } | null;
  operationOutputs: ContinuityOperationOutput[];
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

function toSourceRef(
  db: AgentDatabase,
  ref: InputRef | undefined,
  blobId: string | undefined,
): ContinuitySourceRef {
  if (ref?.kind === "artifact_revision") {
    const title = (
      db.prepare("SELECT title FROM artifacts WHERE id=?").get(ref.artifactId) as { title: string } | undefined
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

/**
 * 为 Pi 的 read_run 组装接续制作只读视图：
 * 暴露每项操作的实测分辨率/时长/产出修订、可局部换画的原始时间线（镜号/segmentId/成片时码/素材修订/音轨/字幕/字卡）
 * 以及明确的“未看画/未听音”核验边界，绝不编造不存在的工程底稿。
 */
export function readRunContinuityDetail(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  runId: string,
): RunContinuityDetail {
  const row = runRow(db, runId);
  const snapshot = snapshotFor(db, row);
  const opRows = operationsFor(db, runId);
  const attempts = attemptsFor(db, runId);
  const opSpecById = new Map(snapshot.spec.operations.map(op => [op.operationId, op]));

  const operationOutputs: ContinuityOperationOutput[] = opRows.map(opRow => {
    const spec = opSpecById.get(opRow.id);
    const outRev = opRow.output_revision_id ? operationOutputRevision(db, runId, opRow.id) : undefined;
    const blob = opRow.output_blob_id
      ? (db.prepare("SELECT id, mime_type, duration_ms FROM production_blobs WHERE id=? AND owner_id=?")
          .get(opRow.output_blob_id, ownerId) as { id: string; mime_type: string; duration_ms: number | null } | undefined)
      : undefined;
    const opAttempts = attempts.filter(a => a.operation_id === opRow.id);
    const latestAttempt = opAttempts.at(-1);
    const usage: ProviderUsage | undefined = latestAttempt ? completedUsage(db, latestAttempt.id).usage : undefined;
    const receipt = latestAttempt ? attemptOutput(db, latestAttempt.id) : undefined;
    const qc = receipt?.detail ? parseFinishingQcReceipt(receipt.detail) : null;
    const qcWarnings = qc?.warnings?.length ? [...qc.warnings] : undefined;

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

    return {
      operationId: opRow.id,
      kind: spec?.kind ?? "unknown",
      state: opRow.state,
      artifactId: outRev?.artifact_id ?? null,
      revisionId: outRev?.id ?? null,
      blobId: blob?.id ?? opRow.output_blob_id ?? null,
      mimeType: blob?.mime_type ?? null,
      durationMs: usage?.mediaDurationMs ?? blob?.duration_ms ?? null,
      width: usage?.width ?? null,
      height: usage?.height ?? null,
      resolution: usage?.resolution ?? null,
      downloadOption: usage?.flow?.downloadOption ?? null,
      promptExcerpt: spec ? summarizePrompt(spec.inputs) : null,
      ...(dubText ? { dubText } : {}),
      ...(qcWarnings ? { qcWarnings } : {}),
    };
  });

  const finalOpId = snapshot.spec.finalOutput.operationId;
  const finalOpSpec = opSpecById.get(finalOpId);
  const finalOpRow = opRows.find(item => item.id === finalOpId);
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
              source: toSourceRef(db, frozen.inputs[seg.inputSlot], frozen.slots.get(seg.inputSlot)),
              ...(picSrc
                ? {
                    pictureSource: {
                      source: toSourceRef(db, frozen.inputs[picSrc.inputSlot], frozen.slots.get(picSrc.inputSlot)),
                      sourceStartMs: picSrc.startMs,
                    },
                  }
                : {}),
              ...(seg.fitMode ? { fitMode: seg.fitMode } : {}),
              ...(seg.kind === "video" && "framing" in seg && seg.framing ? { framing: seg.framing } : {}),
              ...(seg.kind === "image" && "kenBurns" in seg && seg.kenBurns ? { kenBurns: seg.kenBurns } : {}),
            };
          });
          const music = frozen.music
            ? (() => {
                const { inputSlot, ...rest } = frozen.music;
                return { ...rest, source: toSourceRef(db, frozen.inputs[inputSlot], frozen.slots.get(inputSlot)) };
              })()
            : null;
          const narration = frozen.narration
            ? {
                source: toSourceRef(db, frozen.inputs[frozen.narration.inputSlot], frozen.slots.get(frozen.narration.inputSlot)),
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
          };
        }
      } catch {
        editableTimeline = { available: false, reason: "原时间线引用的部分素材已归档或缺失，无法直接续改；请保留旧成片并按需要重新组织可用素材。" };
      }
    }
  } else if (finalOpSpec?.kind === "video") {
    editableTimeline = {
      available: false,
      reason: "本次运行产出的是独立生成的原片（不含混剪时间线）；如获用户明确换画或剪辑指令，可按选定区间使用 edit_video(action=\"patch\", workId, sourceVideo, pictureReplacements=[{startMs,endMs,...}]) 换画保原声，或用 edit_video(action=\"direct\") 新建可编辑剪辑副本。",
    };
  } else if (finalOpSpec?.kind === "render") {
    editableTimeline = {
      available: false,
      reason: `本次运行采用 ${finalOpSpec.parameters.assembly} 渲染，无多轨 mixed_concat 局部修改时间线；若需保留原声按时间段换画，可用 edit_video(action="patch", workId, sourceVideo, pictureReplacements=[{startMs,endMs,...}]) 或先用 edit_video(action="direct") 新建可编辑副本。`,
    };
  }

  return {
    candidatePlan: "scope" in snapshot.spec ? isSingleShotCandidatePlan(snapshot.spec) : null,
    operationOutputs,
    editableTimeline,
    verificationNotice: {
      videoWatched: false,
      audioAudited: false,
      reminder: "以上仅包含元数据、实测分辨率/时长、本地 QC 警告与时间线结构；模型并未观看完整视频画面，也无法听取真实音频读音（尤其是口播数字/多音字），向用户汇报时须如实说明核验范围。",
    },
  };
}
