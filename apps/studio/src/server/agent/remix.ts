import type {
  CreationBinding,
  InputRef,
  MixedConcatSegments,
  MixedConcatVisualPatches,
  RemixCommand,
  RemixTimeline,
  RenderParameters,
  ToolRenderProject,
} from "../../shared/agent/generated/contracts.js";
import { rowToArtifactRevision } from "./artifact-store.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { clampDataCardsToDuration } from "./finishing-cards.js";
import {
  clampSubtitleWindowsToDuration,
  clampVisualPatchesToDuration,
  collectVisualPatchSlots,
  sliceTimeAnchors,
  timeAnchorsSourceSpanMs,
} from "./finishing-transforms.js";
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

export interface VerifiedBlobRevisionContext {
  artifact: { id: string; owner_id: string; conversation_id: string; work_id: string | null };
  row: { id: string; artifact_id: string; digest: string };
  expectedDigest?: string;
}

/**
 * 核实续改/回读所用的媒体 blob 归属、完整度与合法跨会话复用边界：
 * - 强制按 verified owner 读取未归档活体 blob，默认校验物理文件摘要完整；
 * - 跨会话 blob 严禁裸 blob 引用，仅在绑定到当前 owner + 当前会话（且若限定作品则 work_id 为空或同作品）的
 *   真实 library_import 修订、修订/摘要/content_json.blobId 一致且存在 revision_blob_links 登记时放行。
 */
export function resolveVerifiedMediaBlob(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string; workId?: string | null | undefined },
  blobId: string,
  revision?: VerifiedBlobRevisionContext,
  notFoundMessage = "素材不属于当前会话。",
  options: { verifyFile?: boolean } = {},
) {
  const blob = blobs.get(scope.ownerId, blobId);
  if (revision) {
    if (
      revision.artifact.owner_id !== scope.ownerId
      || revision.artifact.conversation_id !== scope.conversationId
      || revision.row.artifact_id !== revision.artifact.id
    ) {
      throw new AgentError("NOT_FOUND", notFoundMessage);
    }
    if (revision.expectedDigest !== undefined && revision.row.digest !== revision.expectedDigest) {
      throw new AgentError("NOT_FOUND", notFoundMessage);
    }
  }
  if (blob.conversation_id !== scope.conversationId) {
    if (!revision) {
      throw new AgentError("NOT_FOUND", notFoundMessage);
    }
    const workId = scope.workId ?? null;
    if (workId !== null && revision.artifact.work_id !== null && revision.artifact.work_id !== workId) {
      throw new AgentError("NOT_FOUND", notFoundMessage);
    }
    const linked = db.prepare(`
      SELECT 1
      FROM revision_blob_links l
      JOIN artifact_revisions r ON r.id = l.revision_id
      JOIN artifacts a ON a.id = r.artifact_id
      JOIN production_blobs b ON b.id = l.blob_id
      WHERE l.revision_id = ?
        AND l.blob_id = ?
        AND r.artifact_id = ?
        AND r.digest = ?
        AND r.origin_kind = 'library_import'
        AND json_extract(r.content_json, '$.format') = 'media'
        AND json_extract(r.content_json, '$.blobId') = l.blob_id
        AND a.owner_id = ?
        AND a.conversation_id = ?
        AND (? IS NULL OR a.work_id IS NULL OR a.work_id = ?)
        AND b.owner_id = ?
        AND b.purged_at IS NULL
      LIMIT 1
    `).get(
      revision.row.id,
      blob.id,
      revision.artifact.id,
      revision.row.digest,
      scope.ownerId,
      scope.conversationId,
      workId,
      workId,
      scope.ownerId,
    );
    if (!linked) {
      throw new AgentError("NOT_FOUND", notFoundMessage);
    }
  }
  if (options.verifyFile !== false) {
    blobs.verify(blob);
  }
  return blob;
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
    let revisionCtx: VerifiedBlobRevisionContext | undefined;
    if (ref.kind === "artifact_revision") {
      const { artifact, row, content } = scopedRevision(db, scope, ref);
      if (content.format !== "media") return null;
      blobId = content.blobId;
      labels.set(slot, artifact.title);
      revisionCtx = { artifact, row, expectedDigest: ref.digest };
    } else if (ref.kind === "blob") blobId = ref.blobId;
    else return null;
    const blob = resolveVerifiedMediaBlob(
      db,
      blobs,
      { ownerId, conversationId: run.conversation_id, workId: run.work_id },
      blobId,
      revisionCtx,
      "冻结素材不属于这次制作。",
    );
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
  const visualPatches =
    parameters.assembly === "mixed_concat" ? parameters.visualPatches : undefined;
  const audioProtection =
    parameters.assembly === "mixed_concat" ? parameters.audioProtection : undefined;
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
    visualPatches,
    audioProtection,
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

export function remixIntentWithSlots(
  frozen: NonNullable<ReturnType<typeof frozenEdit>>,
  input: RemixCommand,
): {
  intent: ToolRenderProject;
  slots: Map<number, string>;
  lengths: Map<number, number | null>;
} {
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
    let timeAnchors = "timeAnchors" in segment ? segment.timeAnchors : undefined;
    const basePicStart = pictureSource ? pictureSource.startMs : segment.startMs;
    const picSlot = pictureSource ? pictureSource.inputSlot : segment.inputSlot;
    const picDurationMs = frozen.lengths.get(picSlot) ?? null;

    if (timeAnchors) {
      if (cut.startMs === segment.startMs && cut.durationMs === segment.durationMs) {
        const spanMs = timeAnchorsSourceSpanMs(timeAnchors, cut.durationMs);
        if (picDurationMs === null || basePicStart + spanMs > picDurationMs) {
          throw new AgentError("INVALID_INPUT", "分段重定时画面源跨度超出原始视频时长。");
        }
      } else {
        const shift = cut.startMs - segment.startMs;
        if (shift < 0 || shift + cut.durationMs > segment.durationMs) {
          throw new AgentError("INVALID_INPUT", "调整后的片段超出原分段重定时范围，请先清除或重设 timeAnchors 后再扩展时长。");
        }
        const sliced = sliceTimeAnchors(timeAnchors, shift, shift + cut.durationMs, basePicStart);
        timeAnchors = sliced.timeAnchors;
        if (pictureSource || sliced.sourceStartMs !== cut.startMs) {
          pictureSource = { inputSlot: picSlot, startMs: sliced.sourceStartMs };
        }
        const spanMs = timeAnchorsSourceSpanMs(timeAnchors, cut.durationMs);
        if (picDurationMs === null || sliced.sourceStartMs + spanMs > picDurationMs) {
          throw new AgentError("INVALID_INPUT", "调整后的重定时画面跨度超出原始视频时长。");
        }
      }
    } else if (pictureSource) {
      const shift = cut.startMs - segment.startMs;
      const nextPicStart = pictureSource.startMs + shift;
      if (picDurationMs === null || nextPicStart < 0 || nextPicStart + cut.durationMs > picDurationMs) {
        throw new AgentError("INVALID_INPUT", "调整后的入点或片长超出了覆盖画面的原始视频。");
      }
      pictureSource = { inputSlot: pictureSource.inputSlot, startMs: nextPicStart };
    }
    const nextSeg: Extract<MixedConcatSegments[number], { kind: "video" }> = {
      ...segment,
      startMs: cut.startMs,
      durationMs: cut.durationMs,
      originalGain: input.originalGain ?? was.originalGain!,
      ...(pictureSource ? { pictureSource } : {}),
    };
    if (timeAnchors) nextSeg.timeAnchors = timeAnchors;
    else delete nextSeg.timeAnchors;
    return nextSeg;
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
  const rawSubtitles =
    input.subtitles === undefined ? parameters.subtitles : input.subtitles;
  let subtitles = rawSubtitles;
  if (subtitles?.windows) {
    const clampedWindows = clampSubtitleWindowsToDuration(subtitles.windows, duration);
    subtitles = clampedWindows ? { ...subtitles, windows: clampedWindows } : null;
  }
  const dataCards = clampDataCardsToDuration(frozen.dataCards, duration);
  let visualPatches = clampVisualPatchesToDuration(frozen.visualPatches, duration);

  // 统一紧缩不再被任何轨道或贴片引用的冗余输入槽，并同步重映射 slots/lengths 供上游 patch/recut 复用。
  let finalInputs = inputs;
  let finalSlots = new Map(frozen.slots);
  let finalLengths = new Map(frozen.lengths);
  let finalSegments = segments;
  let finalNarration = narration
    ? { ...narration, gain: input.narrationGain ?? narration.gain }
    : undefined;
  let finalMusic = timedMusic
    ? {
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
      }
    : undefined;

  const usedSlots = new Set<number>();
  for (const seg of finalSegments) {
    usedSlots.add(seg.inputSlot);
    if (seg.kind === "video" && seg.pictureSource) usedSlots.add(seg.pictureSource.inputSlot);
  }
  if (finalNarration) usedSlots.add(finalNarration.inputSlot);
  if (finalMusic) usedSlots.add(finalMusic.inputSlot);
  for (const s of collectVisualPatchSlots(visualPatches)) usedSlots.add(s);
  if (usedSlots.size < inputs.length) {
    const remap = new Map<number, number>();
    const compacted: InputRef[] = [];
    const nextSlots = new Map<number, string>();
    const nextLengths = new Map<number, number | null>();
    for (let i = 0; i < inputs.length; i++) {
      if (!usedSlots.has(i)) continue;
      const mapped = compacted.push(inputs[i]!) - 1;
      remap.set(i, mapped);
      if (frozen.slots.has(i)) nextSlots.set(mapped, frozen.slots.get(i)!);
      if (frozen.lengths.has(i)) nextLengths.set(mapped, frozen.lengths.get(i)!);
    }
    finalInputs = compacted;
    finalSlots = nextSlots;
    finalLengths = nextLengths;
    finalSegments = finalSegments.map(seg =>
      seg.kind === "video"
        ? {
            ...seg,
            inputSlot: remap.get(seg.inputSlot)!,
            ...(seg.pictureSource
              ? { pictureSource: { ...seg.pictureSource, inputSlot: remap.get(seg.pictureSource.inputSlot)! } }
              : {}),
          }
        : { ...seg, inputSlot: remap.get(seg.inputSlot)! },
    ) as MixedConcatSegments;
    if (finalNarration) finalNarration = { ...finalNarration, inputSlot: remap.get(finalNarration.inputSlot)! };
    if (finalMusic) finalMusic = { ...finalMusic, inputSlot: remap.get(finalMusic.inputSlot)! };
    if (visualPatches) {
      visualPatches = visualPatches.map(patch =>
        patch.kind === "image_patch" && typeof patch.inputSlot === "number"
          ? { ...patch, inputSlot: remap.get(patch.inputSlot)! }
          : patch,
      );
    }
  }

  const render: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
    assembly: "mixed_concat",
    format: "mp4",
    width: parameters.width,
    height: parameters.height,
    fps: parameters.fps,
    ...(parameters.fitMode ? { fitMode: parameters.fitMode } : {}),
    segments: finalSegments,
    segmentIds: input.segments.map((s) => s.id) as [string, ...string[]],
    ...(finalNarration ? { narration: finalNarration } : {}),
    ...(finalMusic ? { music: finalMusic } : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(frozen.audioMix ? { audioMix: frozen.audioMix } : {}),
    ...(dataCards ? { dataCards } : {}),
    ...(visualPatches ? { visualPatches: visualPatches as MixedConcatVisualPatches } : {}),
    ...(frozen.audioProtection ? { audioProtection: frozen.audioProtection } : {}),
  };
  const intent: ToolRenderProject = {
    workId: frozen.run.work_id,
    title: frozen.run.title,
    scope: "基于已冻结的片段和音轨微调",
    purpose: "draft",
    inputSources: finalInputs.filter((ref) => ref.kind === "artifact_revision"),
    reviewInputs: binding.reviewInputs,
    operations: [
      {
        operationId: "remix",
        outputSlot: "video",
        inputs: finalInputs,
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
  return { intent, slots: finalSlots, lengths: finalLengths };
}

export function remixIntent(
  frozen: NonNullable<ReturnType<typeof frozenEdit>>,
  input: RemixCommand,
): ToolRenderProject {
  return remixIntentWithSlots(frozen, input).intent;
}
