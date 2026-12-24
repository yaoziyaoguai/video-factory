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
import { frame } from "./cut-clock.js";
import { digestOf } from "./util.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { clampDataCardsToDuration } from "./finishing-cards.js";
import {
  clampSubtitleWindowsToDuration,
  clampVisualPatchesToDuration,
  collectVisualPatchSlots,
  projectVisualPatchesOnRecut,
  sliceTimeAnchors,
  timeAnchorsSourceSpanMs,
} from "./finishing-transforms.js";
import { parseFinishingQcReceipt } from "./finishing-qc.js";
import { parseLipSyncConfig, projectLipSync } from "./lip-contract.js";
import { recutMusic } from "./music-timeline.js";
import type { ProductionBlobs } from "./production-blobs.js";
import {
  attemptsFor,
  attemptOutput,
  operationOutputRevision,
  operationsFor,
  runRow,
  snapshotFor,
} from "./production-store.js";
import { findMatchingSucceededAttempt, resolveCanonicalRenderOperation } from "./run-output-locator.js";
import { renderedCues, scopedRevision, validateSubtitleCommand } from "./subtitle-service.js";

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

export function frozenEdit(db: AgentDatabase, blobs: ProductionBlobs, ownerId: string, runId: string, revisionId: string) {
  return readFrozenRender(db, blobs, ownerId, runId, revisionId, "edit");
}

export function frozenSubtitleCues(db: AgentDatabase, blobs: ProductionBlobs, ownerId: string, runId: string, revisionId: string) {
  const source = readFrozenRender(db, blobs, ownerId, runId, revisionId, "subtitles");
  if (!source) throw new AgentError("NOT_FOUND", "无法读取字幕所用的剪辑版本。");
  return renderedCues(db, source.scope, source.run.work_id, source.parameters, source.slots, { allowUnapprovedHeadDraft: true }).cues;
}

function readFrozenRender(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  ownerId: string,
  runId: string,
  revisionId: string,
  purpose: "edit" | "subtitles",
) {
  const run = runRow(db, runId);
  if (run.owner_id !== ownerId)
    throw new AgentError("NOT_FOUND", "没有找到这次制作。");
  const operationRows = operationsFor(db, runId);
  const matchedOps = operationRows.filter(
    (op) => op.output_revision_id === revisionId,
  );
  if (matchedOps.length !== 1) return null;
  const operation = matchedOps[0]!;
  if (operation.state !== "succeeded") return null;
  const snapshot = snapshotFor(db, run).spec;
  const matchedSpecs = snapshot.operations.filter(
    (item) => item.operationId === operation.id,
  );
  if (matchedSpecs.length !== 1) return null;
  const op = matchedSpecs[0]!;
  const output = operationOutputRevision(db, runId, operation.id);
  if (!output?.creation_binding_json) return null;
  const operationStatesById = new Map(operationRows.map(row => [row.id, row.state] as const));
  const canonical = resolveCanonicalRenderOperation({
    targetOp: op,
    allOperations: snapshot.operations,
    operationStatesById,
    mode: "flatten_edit",
  });
  if (canonical.kind !== "resolved") return null;
  const scope = { ownerId, conversationId: run.conversation_id };
  const binding: CreationBinding = JSON.parse(output.creation_binding_json);
  const parameters = canonical.parameters;
  // 历史收据只能否证无损还原，不能反推身份、授权或镜头参数。
  if (purpose === "edit" && !parseLipSyncConfig(parameters.lipSync)) {
    const attempts = attemptsFor(db, runId);
    for (const id of [operation.id, ...canonical.unwrappedFromOperationIds]) {
      const row = operationRows.find(item => item.id === id);
      if (!row?.output_blob_id) continue;
      const digest = db.prepare("SELECT digest FROM production_blobs WHERE id=? AND owner_id=?")
        .pluck().get(row.output_blob_id, ownerId) as string | undefined;
      const matched = findMatchingSucceededAttempt({
        runId, operationId: id, operationState: row.state, outputBlobId: row.output_blob_id,
        outputBlobDigest: digest ?? null, attempts,
        readAttemptOutput: attemptId => attemptOutput(db, attemptId), requireVerifiedReceipt: true,
      });
      if (matched.receiptVerified && parseFinishingQcReceipt(matched.attemptOutput?.detail)?.lipSync?.authorized === true) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "该版本有口型执行记录，冻结时间线却缺少对应配置，无法无损续改。原成片仍保留。");
      }
    }
  }
  const inputs: InputRef[] = [],
    slots = new Map<number, string>(),
    lengths = new Map<number, number | null>(),
    labels = new Map<number, string>();
  for (const [slot, input] of canonical.inputs.entries()) {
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
      id: parameters.segmentIds[i]!,
      label,
      kind: s.kind,
      startMs: s.kind === "video" ? s.startMs : 0,
      durationMs: s.durationMs,
      sourceDurationMs: lengths.get(s.inputSlot)!,
      originalGain:
        s.kind === "image"
          ? null
          : "originalGain" in s && typeof s.originalGain === "number"
            ? s.originalGain
            : 1,
    };
  });
  const narration = parameters.narration;
  const music = parameters.music;
  const audioMix = parameters.audioMix;
  const dataCards = parameters.dataCards;
  const visualPatches = parameters.visualPatches;
  const audioProtection = parameters.audioProtection;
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
    hasExplicitSegmentIds: canonical.hasExplicitSegmentIds,
    legacySegmentIdsByIndex: canonical.legacySegmentIdsByIndex,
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

type PatchRange = { startMs: number; endMs: number; offset: number };
type ShotFrames = { from: number; to: number; start: number; end: number };

function projectTrackedPatch(
  patch: MixedConcatVisualPatches[number], shots: ShotFrames[], fps: number, duration: number,
) {
  const first = frame(patch.startMs, fps), end = frame(patch.endMs, fps);
  // 与渲染端一致，先在原贴片内确定唯一锚帧。裁掉它后不在切点或下一关键帧重新起跟。
  const anchor = Math.min(end - 1, Math.max(first, frame(patch.keyframes[0].timeMs, fps)));
  const from = Math.max(first, shots[0]!.from), to = Math.min(end, shots.at(-1)!.to);
  if (anchor < from || anchor >= to) return [];

  // 每个切点独立量化。即便原画连续，相邻镜头分到的帧数也可能因前镜时长变化而不同。
  const project = (n: number) => {
    const shot = shots.find(s => n >= s.from && n < s.to)!;
    return Math.min(shot.end - 1, shot.start + n - shot.from);
  };
  // 半开区间终点随切点移动，镜内终点由最后一个可显示帧决定。
  const startFrame = project(from);
  const endFrame = shots.find(s => s.to === to)?.end ?? project(to - 1) + 1;
  const msAt = (n: number) => Math.round(n * 1000 / fps);
  // frame() 四舍五入，落在第 n 帧的整数毫秒恰为 [firstMs(n), firstMs(n + 1))。
  const firstMs = (n: number) => Math.max(0, Math.ceil((n - 0.5) * 1000 / fps));
  const boundary = (n: number, offset: number) =>
    Math.max(firstMs(n), Math.min(msAt(n) + offset, firstMs(n + 1) - 1, duration));
  const startMs = boundary(startFrame, from === first ? patch.startMs - msAt(first) : 0);
  const endMs = boundary(endFrame, to === end ? patch.endMs - msAt(end) : 0);
  // 终点上的关键帧按跟踪器约定归最后一帧。
  const lastMs = (n: number) => Math.min(duration, firstMs(n === endFrame - 1 ? endFrame + 1 : n + 1) - 1);
  const anchorFrame = project(anchor);
  const keyframes = shots.flatMap(shot => {
    const keys = patch.keyframes.flatMap(k => {
      const raw = frame(k.timeMs, fps), source = Math.min(end - 1, raw);
      if (source < shot.from || source >= shot.to) return [];
      const target = project(source);
      const tick = raw === end && target === endFrame - 1 ? endFrame : target;
      const preferred = boundary(tick, k.timeMs - msAt(raw));
      return [{ k, target, preferred, latest: lastMs(target) }];
    });
    if (!keys.length) return [];

    // 从后往前预留整数毫秒，再按原序尽量保留帧内偏移。密集关键帧只可在本镜内让位，首锚不能换帧。
    let next = firstMs(Math.max(anchorFrame, shot.start));
    let limit = lastMs(Math.min(endFrame, shot.end) - 1);
    if (limit - next + 1 < keys.length)
      throw new AgentError("INVALID_INPUT", "保留的原画时间不足以无损容纳跟踪贴片的全部关键帧。");
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i]!;
      key.latest = Math.max(next + i, Math.min(limit, key.latest));
      limit = key.latest - 1;
    }
    return keys.map(({ k, target, latest, preferred }) => {
      const timeMs = Math.min(latest, Math.max(next, firstMs(target), startMs, Math.min(endMs, preferred)));
      next = timeMs + 1;
      return { ...k, timeMs };
    });
  }) as typeof patch.keyframes;
  return [{ ...patch, startMs: Math.min(startMs, keyframes[0].timeMs), endMs: Math.max(endMs, keyframes.at(-1)!.timeMs), keyframes }];
}

export function projectEditPatches(
  patches: MixedConcatVisualPatches,
  ranges: readonly PatchRange[],
  fps: number,
  fixedTimelineDuration?: number,
): MixedConcatVisualPatches | undefined {
  const spans: PatchRange[] = [];
  const groups: ShotFrames[][] = [];
  for (const range of ranges) {
    if (range.startMs >= range.endMs) continue;
    const last = spans.at(-1);
    if (last && last.endMs === range.startMs && last.offset + last.endMs - last.startMs === range.offset) {
      last.endMs = range.endMs;
    } else spans.push({ ...range });

    const shot = {
      from: frame(range.startMs, fps), to: frame(range.endMs, fps),
      start: frame(range.offset, fps), end: frame(range.offset + range.endMs - range.startMs, fps),
    };
    if (shot.from >= shot.to || shot.start >= shot.end) continue;
    const group = groups.at(-1), prev = group?.at(-1);
    if (group && prev && prev.to === shot.from && prev.end === shot.start) group.push(shot);
    else groups.push([shot]);
  }
  const last = spans.at(-1);
  const duration = fixedTimelineDuration ?? (last ? last.offset + last.endMs - last.startMs : 0);
  const result = patches.flatMap(patch => {
    if (!patch.trackRegion && fixedTimelineDuration !== undefined) {
      return patch.endMs <= fixedTimelineDuration ? [patch] : clampVisualPatchesToDuration([patch], fixedTimelineDuration) ?? [];
    }
    const parts = patch.trackRegion
      ? groups.flatMap(shots => projectTrackedPatch(patch, shots, fps, duration))
      : spans.flatMap(span => {
          const start = Math.max(span.startMs, patch.startMs), end = Math.min(span.endMs, patch.endMs);
          const delta = span.offset - span.startMs;
          if (frame(start, fps) >= frame(end, fps) || frame(start + delta, fps) >= frame(end + delta, fps)) return [];
          if (start !== patch.startMs || end !== patch.endMs) return projectVisualPatchesOnRecut([patch], [span], span.offset) ?? [];
          if (!delta) return [patch];
          return [{
            ...patch, startMs: start + delta, endMs: end + delta,
            keyframes: patch.keyframes.map(k => ({ ...k, timeMs: k.timeMs + delta })) as typeof patch.keyframes,
          }];
        });
    // 仅真正断开的多段才需子标识，原标识仍能唯一命中首段。
    return parts.map((part, i) => !i || !patch.id ? part : {
      ...part, id: `p-${digestOf([patch.id, part.startMs, part.endMs]).slice(0, 20)}`,
    });
  });
  return result.length ? result as MixedConcatVisualPatches : undefined;
}

export function remixIntentWithSlots(
  frozen: NonNullable<ReturnType<typeof frozenEdit>>,
  input: RemixCommand,
): {
  intent: ToolRenderProject;
  slots: Map<number, string>;
  lengths: Map<number, number | null>;
} {
  const { view, parameters, inputs, binding } = frozen;
  const { narration, music } = parameters;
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
      ((!segment.timeAnchors || segment.pictureSource || (input.originalGain ?? was.originalGain) !== 0)
        && cut.startMs + cut.durationMs > was.sourceDurationMs)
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
      ...(input.originalGain !== undefined ? { originalGain: input.originalGain } : {}),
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
  const shortened = duration < parameters.segments.reduce((sum, seg) => sum + seg.durationMs, 0);
  const timedMusic = shortened && music?.windows ? recutMusic(music, [{ startMs: 0, endMs: duration }], 0) : music;
  const playMs = timedMusic?.windows ? timedMusic.playDurationMs : timedMusic
    ? Math.min(timedMusic.playDurationMs, duration - timedMusic.timelineStartMs)
    : 0;
  if (music && (!timedMusic || playMs <= 0))
    throw new AgentError("INVALID_INPUT", "剪辑后音乐入点已超出画面。");
  const rawSubtitles =
    input.subtitles === undefined ? parameters.subtitles : input.subtitles;
  let subtitles = rawSubtitles;
  if (subtitles?.windows && (shortened || input.subtitles !== undefined)) {
    const clampedWindows = clampSubtitleWindowsToDuration(subtitles.windows, duration);
    subtitles = clampedWindows ? { ...subtitles, windows: clampedWindows } : null;
  }
  const dataCards = shortened ? clampDataCardsToDuration(parameters.dataCards, duration) : parameters.dataCards;
  const segmentIds = input.segments.map(s => s.id) as [string, ...string[]];
  const lipSync = projectLipSync(parameters, segmentIds);
  const moved = input.segments.some((cut, i) => {
    const previous = view.segments[i]!;
    return cut.id !== previous.id || cut.durationMs !== previous.durationMs || cut.startMs !== previous.startMs;
  });
  let visualPatches = parameters.visualPatches;
  if (moved && visualPatches) {
    // 跟踪贴片绑定原画面，按镜头投影。普通贴片和字卡仍使用成片时轴。
    let cursor = 0;
    const windows = new Map(view.segments.map(seg => {
      const startMs = cursor;
      cursor += seg.durationMs;
      return [seg.id, { startMs, endMs: cursor, sourceStartMs: seg.startMs }];
    }));
    let at = 0;
    const ranges = input.segments.map(cut => {
      const old = windows.get(cut.id)!;
      const shift = cut.startMs - old.sourceStartMs;
      const startMs = old.startMs + Math.max(0, shift);
      const endMs = Math.min(old.endMs, old.startMs + shift + cut.durationMs);
      const offset = at + Math.max(0, -shift);
      at += cut.durationMs;
      return { startMs, endMs, offset };
    });
    visualPatches = projectEditPatches(visualPatches, ranges, parameters.fps, duration);
  }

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
      ) as MixedConcatVisualPatches;
    }
  }

  const render: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
    ...parameters, segments: finalSegments, segmentIds,
  };
  if (lipSync !== undefined) render.lipSync = lipSync;
  if (finalNarration) render.narration = finalNarration;
  if (finalMusic) render.music = finalMusic;
  if (subtitles) render.subtitles = subtitles;
  else delete render.subtitles;
  if (dataCards) render.dataCards = dataCards;
  else delete render.dataCards;
  if (visualPatches) render.visualPatches = visualPatches;
  else delete render.visualPatches;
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
