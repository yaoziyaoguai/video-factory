import type {
  CreationBinding,
  InputRef,
  MixedConcatSegments,
  RemixCommand,
  RemixTimeline,
  RenderParameters,
  ToolRenderProject,
} from "../../shared/agent/generated/contracts.js";
import { rowToArtifactRevision } from "./artifact-store.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { clampDataCardsToDuration } from "./finishing-cards.js";
import { recutMusic } from "./music-timeline.js";
import type { ProductionBlobs } from "./production-blobs.js";
import {
  operationOutputRevision,
  operationsFor,
  runRow,
  snapshotFor,
} from "./production-store.js";
import { scopedRevision, validateSubtitleCommand } from "./subtitle-service.js";

const REMIX_LABEL_MAX_LENGTH = 240;

function clipRemixLabelPart(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return "…";
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > maxLength - 1) break;
    out += ch;
  }
  return `${out}…`;
}

// 仅在声画分离段（含 pictureSource）拼装双来源标签，均分预算防超 240 字契约上限。
function bridgeSegmentLabel(pictureLabel: string, audioLabel: string): string {
  const prefix = "画面：";
  const separator = " · 声音：";
  const budget = REMIX_LABEL_MAX_LENGTH - prefix.length - separator.length;
  const half = Math.floor(budget / 2);
  let picLimit: number;
  let audLimit: number;
  if (pictureLabel.length <= half) {
    picLimit = pictureLabel.length;
    audLimit = budget - picLimit;
  } else if (audioLabel.length <= half) {
    audLimit = audioLabel.length;
    picLimit = budget - audLimit;
  } else {
    picLimit = half;
    audLimit = budget - half;
  }
  return `${prefix}${clipRemixLabelPart(pictureLabel, picLimit)}${separator}${clipRemixLabelPart(audioLabel, audLimit)}`;
}

export function frozenEdit(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  ownerId: string,
  runId: string,
  revisionId: string,
) {
  const run = runRow(db, runId);
  if (run.owner_id !== ownerId)
    throw new AgentError("NOT_FOUND", "没有找到这次制作。");
  const operationRows = operationsFor(db, runId);
  const operation = operationRows.find(
    (op) => op.output_revision_id === revisionId,
  );
  if (!operation || operation.state !== "succeeded") return null;
  const snapshot = snapshotFor(db, run).spec;
  const op = snapshot.operations.find(
    (item) => item.operationId === operation.id,
  );
  const output = operationOutputRevision(db, runId, operation.id);
  if (
    !op ||
    op.kind !== "render" ||
    !output?.creation_binding_json ||
    (op.parameters.assembly !== "mixed_concat" &&
      op.parameters.assembly !== "timed_narrated_concat")
  )
    return null;
  const scope = { ownerId, conversationId: run.conversation_id };
  const binding: CreationBinding = JSON.parse(output.creation_binding_json);
  const parameters = op.parameters;
  const inputs: InputRef[] = [],
    slots = new Map<number, string>(),
    lengths = new Map<number, number | null>(),
    labels = new Map<number, string>();
  for (const [slot, input] of op.inputs.entries()) {
    let ref: InputRef = input,
      blobId: string;
    if (input.kind === "operation_output") {
      const revision = operationOutputRevision(
        db,
        runId,
        input.producerOperationId,
      );
      if (revision) {
        ref = {
          kind: "artifact_revision",
          artifactId: revision.artifact_id,
          revisionId: revision.id,
          digest: revision.digest,
        };
      } else {
        const recorded = operationRows.find(
          (row) => row.id === input.producerOperationId,
        )?.output_blob_id;
        if (!recorded) return null;
        const blob = blobs.get(ownerId, recorded);
        ref = { kind: "blob", blobId: blob.id, digest: blob.digest };
      }
    }
    if (ref.kind === "artifact_revision") {
      const { artifact, content } = scopedRevision(db, scope, ref);
      if (content.format !== "media") return null;
      blobId = content.blobId;
      labels.set(slot, artifact.title);
    } else if (ref.kind === "blob") blobId = ref.blobId;
    else return null;
    const blob = blobs.get(ownerId, blobId);
    if (blob.conversation_id !== run.conversation_id)
      throw new AgentError("NOT_FOUND", "冻结素材不属于这次制作。");
    blobs.verify(blob);
    slots.set(slot, blob.id);
    lengths.set(slot, blob.duration_ms);
    inputs.push(ref);
  }
  const base = { artifactId: output.artifact_id, revisionId: output.id };
  const segments = parameters.segments.map((s, i) => {
    const pictureSource =
      s.kind === "video" && "pictureSource" in s && s.pictureSource
        ? s.pictureSource
        : undefined;
    const label = pictureSource
      ? bridgeSegmentLabel(
          labels.get(pictureSource.inputSlot)?.trim() ||
            `素材 ${pictureSource.inputSlot + 1}`,
          labels.get(s.inputSlot)?.trim() || `素材 ${s.inputSlot + 1}`,
        )
      : (labels.get(s.inputSlot) ?? `镜头 ${i + 1}`);
    return {
      id: parameters.segmentIds?.[i] ?? `cut-${i + 1}`,
      label,
      kind: s.kind,
      startMs: s.kind === "video" ? s.startMs : 0,
      durationMs: s.durationMs,
      sourceDurationMs: lengths.get(s.inputSlot)!,
      originalGain:
        s.kind === "image"
          ? null
          : parameters.assembly === "timed_narrated_concat"
            ? 0
            : "originalGain" in s && typeof s.originalGain === "number"
              ? s.originalGain
              : 1,
    };
  });
  const narration =
    parameters.assembly === "mixed_concat"
      ? parameters.narration
      : {
          inputSlot: parameters.narrationInputSlot,
          timelineStartMs: 0,
          gain: 1,
        };
  const music =
    parameters.assembly === "mixed_concat" ? parameters.music : undefined;
  const audioMix =
    parameters.assembly === "mixed_concat" ? parameters.audioMix : undefined;
  const dataCards =
    parameters.assembly === "mixed_concat" ? parameters.dataCards : undefined;
  const view: Extract<RemixTimeline, { available: true }> = {
    available: true,
    revision: run.revision,
    base,
    segments: segments as Extract<
      RemixTimeline,
      { available: true }
    >["segments"],
    narrationGain: narration?.gain ?? null,
    musicGain: music?.gain ?? null,
    duckUnderNarration: music?.duckUnderNarration ?? false,
    subtitles: parameters.subtitles ?? null,
  };
  return {
    run,
    view,
    scope,
    inputs,
    binding,
    parameters,
    slots,
    lengths,
    narration,
    music,
    audioMix,
    dataCards,
    output: rowToArtifactRevision(output),
  };
}

export function readTimeline(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  ownerId: string,
  runId: string,
  revisionId: string,
): RemixTimeline {
  try {
    return (
      frozenEdit(db, blobs, ownerId, runId, revisionId)?.view ?? {
        available: false,
      }
    );
  } catch (e) {
    if (
      e instanceof AgentError &&
      (e.code === "MEDIA_ARCHIVED" || e.code === "CAPABILITY_UNAVAILABLE")
    )
      return { available: false };
    throw e;
  }
}

export function remixIntent(
  frozen: NonNullable<ReturnType<typeof frozenEdit>>,
  input: RemixCommand,
): ToolRenderProject {
  const { view, parameters, inputs, binding, narration, music } = frozen;
  if (view.revision !== input.expectedRevision)
    throw new AgentError(
      "STALE_REVISION",
      "原制作状态已变化，请重新读取时间线。",
    );
  if (
    input.baseRevisionId !== view.base.revisionId ||
    input.segments.length !== view.segments.length ||
    new Set(input.segments.map((s) => s.id)).size !== view.segments.length
  )
    throw new AgentError("INVALID_INPUT", "请按新顺序提交每个原始镜头一次。");
  const segments = input.segments.map((cut) => {
    const i = view.segments.findIndex((s) => s.id === cut.id);
    if (i < 0) throw new AgentError("INVALID_INPUT", "剪点不属于这版时间线。");
    const was = view.segments[i]!,
      segment = parameters.segments[i]!;
    if (segment.kind === "image") {
      if (cut.startMs !== 0)
        throw new AgentError("INVALID_INPUT", "静帧从零开始计时。");
      return { ...segment, durationMs: cut.durationMs };
    }
    if (
      was.sourceDurationMs === null ||
      cut.startMs + cut.durationMs > was.sourceDurationMs
    )
      throw new AgentError("INVALID_INPUT", "入点和片长超出了原始视频。");
    let pictureSource = "pictureSource" in segment && segment.pictureSource ? segment.pictureSource : undefined;
    if (pictureSource) {
      const picDurationMs = frozen.lengths.get(pictureSource.inputSlot) ?? null;
      const shift = cut.startMs - segment.startMs;
      const nextPicStart = pictureSource.startMs + shift;
      if (picDurationMs === null || nextPicStart < 0 || nextPicStart + cut.durationMs > picDurationMs) {
        throw new AgentError("INVALID_INPUT", "调整后的入点或片长超出了覆盖画面的原始视频。");
      }
      pictureSource = { inputSlot: pictureSource.inputSlot, startMs: nextPicStart };
    }
    return {
      ...segment,
      startMs: cut.startMs,
      durationMs: cut.durationMs,
      originalGain: input.originalGain ?? was.originalGain!,
      ...(pictureSource ? { pictureSource } : {}),
    };
  }) as MixedConcatSegments;
  if (
    (input.narrationGain !== undefined && !narration) ||
    ((input.musicGain !== undefined || input.duckUnderNarration === true) &&
      !music)
  )
    throw new AgentError("INVALID_INPUT", "这版成片没有对应的独立音轨。");
  const duration = segments.reduce((sum, s) => sum + s.durationMs, 0);
  const timedMusic = music?.windows ? recutMusic(music, [{ startMs: 0, endMs: duration }], 0) : music;
  const playMs = timedMusic?.windows ? timedMusic.playDurationMs : timedMusic
    ? Math.min(timedMusic.playDurationMs, duration - timedMusic.timelineStartMs)
    : 0;
  if (music && (!timedMusic || playMs <= 0))
    throw new AgentError("INVALID_INPUT", "剪辑后音乐入点已超出画面。");
  const subtitles =
    input.subtitles === undefined ? parameters.subtitles : input.subtitles;
  const dataCards = clampDataCardsToDuration(frozen.dataCards, duration);
  const render: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
    assembly: "mixed_concat",
    format: "mp4",
    width: parameters.width,
    height: parameters.height,
    fps: parameters.fps,
    ...(parameters.fitMode ? { fitMode: parameters.fitMode } : {}),
    segments,
    segmentIds: input.segments.map((s) => s.id) as [string, ...string[]],
    ...(narration
      ? {
          narration: {
            ...narration,
            gain: input.narrationGain ?? narration.gain,
          },
        }
      : {}),
    ...(timedMusic
      ? {
          music: {
            ...timedMusic,
            playDurationMs: playMs,
            gain: input.musicGain ?? timedMusic.gain,
            duckUnderNarration:
              input.duckUnderNarration ?? timedMusic.duckUnderNarration,
            fadeInMs: Math.min(timedMusic.fadeInMs, playMs),
            fadeOutMs: Math.min(
              timedMusic.fadeOutMs,
              playMs - Math.min(timedMusic.fadeInMs, playMs),
            ),
          },
        }
      : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(frozen.audioMix ? { audioMix: frozen.audioMix } : {}),
    ...(dataCards ? { dataCards } : {}),
  };
  const intent: ToolRenderProject = {
    workId: frozen.run.work_id,
    title: frozen.run.title,
    scope: "基于已冻结的片段和音轨微调",
    purpose: "draft",
    inputSources: inputs.filter((ref) => ref.kind === "artifact_revision"),
    reviewInputs: binding.reviewInputs,
    operations: [
      {
        operationId: "remix",
        outputSlot: "video",
        inputs,
        parameters: render,
        baseRevisionId: view.base.revisionId,
        target: {
          group: { mode: "existing", groupId: binding.groupId },
          item: { mode: "existing", itemId: binding.itemId },
        },
      },
    ],
  };
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}
