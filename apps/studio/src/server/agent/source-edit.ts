import type {
  EditJob,
  EditSegmentTransform,
  EditSource,
  EditVisualPatch,
  InputRef,
  LocalRenderOperation,
  MixedConcatAudioProtection,
  MixedConcatMusic,
  MixedConcatSegments,
  MixedConcatVisualPatch,
  MixedConcatVisualPatches,
  RemixCommand,
  RevisionRef,
  ToolEditVideo,
  ToolRenderProject,
  VisualTimeAnchors,
} from "../../shared/agent/generated/contracts.js";
import { getWorkRow, requireWork } from "./creative-work.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import {
  projectDataCardsOnRecut,
  validateDataCardsTiming,
} from "./finishing-cards.js";
import {
  projectSubtitleWindowsOnRecut,
  sliceTimeAnchors,
  validateSubtitleWindows,
  validateTimeAnchors,
  validateVisualPatches,
} from "./finishing-transforms.js";
import { projectLipSync, readSkippedImplicitLipSegmentIndices } from "./lip-contract.js";
import { recutMusic, validateMusicTiming } from "./music-timeline.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { frozenEdit, projectEditPatches, remixIntentWithSlots, resolveVerifiedMediaBlob } from "./remix.js";
import { resolvedSubtitle, scopedRevision, validateSubtitleCommand } from "./subtitle-service.js";
import { digestOf } from "./util.js";
import { formatDurationText } from "../../shared/agent/edit-presentation.js";
import { editCanvas, selectionIssue } from "../../shared/agent/edit-selection.js";
import {
  compileEditPlan,
  editOrderIntegrityIssue,
  isEditAssemblyEmpty,
  isFramingPreset,
  sameEditAssembly,
} from "../../shared/agent/edit-assembly.js";

type Scope = { ownerId: string; conversationId: string };
type Direct = Extract<ToolEditVideo, { action: "direct" }>;
type Recut = Extract<ToolEditVideo, { action: "recut" }>;
type Patch = Extract<ToolEditVideo, { action: "patch" }>;
type RunPatch = Extract<Patch, { runId: string }>;
type StandalonePatch = Extract<Patch, { sourceVideo: RevisionRef }>;

/** 运行时防御读取对象自有属性（防止未经 Schema 校验的直接调用绕过互斥约束，同时保留编译期强类型）。 */
function ownDefined(record: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? Reflect.get(record, key)
    : undefined;
}

const RENDER_TITLE_MAX_CODEPOINTS = 120;
const ALLOWED_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_AUDIO_MIMES = new Set(["audio/mpeg", "audio/wav"]);

function clipCodepoints(text: string, maxCodepoints: number): string {
  const chars = [...text];
  if (chars.length <= maxCodepoints) return text;
  if (maxCodepoints <= 1) return "…";
  return `${chars.slice(0, maxCodepoints - 1).join("").trimEnd()}…`;
}

export function formatDirectEditTitle(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  durationMs: number,
): string {
  const work = getWorkRow(db, scope.ownerId, workId);
  const base = work && work.conversation_id === scope.conversationId && work.title.trim()
    ? work.title.trim()
    : "剪辑草稿";
  const suffix = ` · ${formatDurationText(durationMs)}`;
  const budget = Math.max(1, RENDER_TITLE_MAX_CODEPOINTS - [...suffix].length);
  return `${clipCodepoints(base, budget)}${suffix}`;
}

/** 供权限门预先收集 patch 新引入的媒体修订 ID（完整复用与新增输入亦都在编译结果的 op.inputs 内）。 */
export function patchSourceRevisionIds(input: Patch): string[] {
  const ids = new Set<string>();
  if ("sourceVideo" in input && input.sourceVideo) ids.add(input.sourceVideo.revisionId);
  for (const item of input.pictureReplacements ?? []) ids.add(item.source.revisionId);
  if (input.music && input.music.source) ids.add(input.music.source.revisionId);
  for (const patch of input.visualPatches ?? []) {
    if (patch.kind === "image_patch" && patch.source) ids.add(patch.source.revisionId);
  }
  return [...ids];
}

function compileEditVisualPatches(
  patches: readonly EditVisualPatch[],
  durationMs: number,
  resolveImageSlot: (ref: RevisionRef) => number,
  canvas?: { width: number; height: number },
): MixedConcatVisualPatches {
  const compiled: MixedConcatVisualPatch[] = patches.map((patch, idx) => {
    const { source, ...rest } = patch;
    if (patch.kind === "image_patch") {
      if (!source) {
        throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 个画面贴片为图片贴片（image_patch），必须提供本会话图片 source。`);
      }
      const inputSlot = resolveImageSlot(source);
      return { ...rest, inputSlot };
    }
    if (source !== undefined) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 个画面贴片不是图片贴片，不接受 source 字段。`);
    }
    return { ...rest };
  });
  validateVisualPatches(compiled, canvas?.width ?? 640, canvas?.height ?? 360, durationMs);
  return compiled as MixedConcatVisualPatches;
}

function updateById<T extends { id?: string }>(
  prior: readonly T[] | undefined, edits: readonly T[], retain: (item: T) => T,
): [T, ...T[]] {
  const updates = new Map<string, T>();
  for (const item of edits) {
    if (!item.id) continue;
    if (updates.has(item.id) || (prior?.filter(p => p.id === item.id).length ?? 0) > 1) {
      throw new AgentError("INVALID_INPUT", "贴片或字卡标识重复，无法唯一定位。");
    }
    updates.set(item.id, item);
  }
  const merged = (prior ?? []).map(item => (item.id && updates.get(item.id)) || retain(item));
  return [...merged, ...edits.filter(item => !item.id || !prior?.some(p => p.id === item.id))] as [T, ...T[]];
}

function hasTransformPayload(item: EditSegmentTransform): boolean {
  return (
    item.timeAnchors !== undefined
    || item.flipHorizontal !== undefined
    || item.fitMode !== undefined
    || item.framing !== undefined
  );
}

export function videoSource(db: AgentDatabase, blobs: ProductionBlobs, scope: Scope, ref: RevisionRef): EditSource {
  const { artifact, row, content } = scopedRevision(db, scope, ref);
  if (content.format !== "media" || !content.mimeType.startsWith("video/") || content.durationMs === null)
    throw new AgentError("INVALID_INPUT", "请选择这段对话中的视频原件。");
  const blob = resolveVerifiedMediaBlob(
    db,
    blobs,
    scope,
    content.blobId,
    { artifact, row },
    "请选择这段对话中的视频原件。",
    { verifyFile: false },
  );
  return { ref, name: artifact.title, digest: blob.digest, blobId: blob.id,
    previewBlobId: content.upload?.previewBlobId ?? blob.id, durationMs: content.durationMs,
    hasAudio: content.upload?.hasAudio === true };
}

function effectivePicture(segment: Extract<MixedConcatSegments[number], { kind: "video" }>) {
  return segment.pictureSource
    ? { inputSlot: segment.pictureSource.inputSlot, startMs: segment.pictureSource.startMs }
    : { inputSlot: segment.inputSlot, startMs: segment.startMs };
}

/**
 * 统一派生新替视频段（非原视频保原声分支）实际采用的物理 originalGain 与隐式默认标记，供 standalonePatchEdit 与 patchEdit 共用：
 * - 仅当 preserveOriginalAudio=false 且省略 replacementGain 时，物理段实际采用隐式默认满音量 1，唯一派生 implicit=true；
 *   不因全局 originalGain 或旧镜 segmentGains 抑制标记，避免未显式设 replacementGain 的有声替镜绕过校验满音量放行；
 * - 显式传入 replacementGain（含 0 与非零）或原静帧保原声静音（0）均不来自隐式默认，派生 implicit=false。
 */
function resolveReplacementVideoAudioGain(params: {
  preserveOriginalAudio: boolean;
  replacementGain: number | undefined;
}): { gain: number; implicit: boolean } {
  if (params.preserveOriginalAudio) {
    return { gain: 0, implicit: false };
  }
  if (params.replacementGain !== undefined) {
    return { gain: params.replacementGain, implicit: false };
  }
  return { gain: 1, implicit: true };
}

type EditCut = { key: string; segment: MixedConcatSegments[number]; sourceId?: string };

function assemble(
  inputs: InputRef[],
  cuts: EditCut[],
  patchReplacedSegmentIndices?: Set<number>,
  patchImplicitGainSegmentIndices?: Set<number>,
) {
  const inputReplacedIndices = patchReplacedSegmentIndices ? new Set(patchReplacedSegmentIndices) : undefined;
  const inputImplicitIndices = patchImplicitGainSegmentIndices ? new Set(patchImplicitGainSegmentIndices) : undefined;
  patchReplacedSegmentIndices?.clear();
  patchImplicitGainSegmentIndices?.clear();
  const merged: typeof cuts = [];
  for (const [cutIndex, cut] of cuts.entries()) {
    const current = cut.segment, previous = merged.at(-1)?.segment;
    const currentReplaced = Boolean(inputReplacedIndices?.has(cutIndex));
    const previousReplaced = merged.length > 0 && Boolean(patchReplacedSegmentIndices?.has(merged.length - 1));
    const currentImplicit = Boolean(inputImplicitIndices?.has(cutIndex));
    const previousImplicit = merged.length > 0 && Boolean(patchImplicitGainSegmentIndices?.has(merged.length - 1));
    // 物理段仅在音频、画面双连续、无分段重定时且同增益、同画幅适配、同构图、同镜像状态、同替镜属性、同隐式/显式增益属性时合并。
    if (cut.sourceId === merged.at(-1)?.sourceId
      && currentReplaced === previousReplaced
      && currentImplicit === previousImplicit
      && current.kind === "video" && previous?.kind === "video"
      && !current.timeAnchors && !previous.timeAnchors
      && current.inputSlot === previous.inputSlot
      && previous.startMs + previous.durationMs === current.startMs && previous.originalGain === current.originalGain
      && previous.fitMode === current.fitMode && previous.framing === current.framing
      && Boolean(previous.flipHorizontal) === Boolean(current.flipHorizontal)) {
      const prevPic = effectivePicture(previous), curPic = effectivePicture(current);
      if (prevPic.inputSlot === curPic.inputSlot && prevPic.startMs + previous.durationMs === curPic.startMs) {
        previous.durationMs += current.durationMs;
        continue;
      }
    }
    if (currentReplaced) patchReplacedSegmentIndices?.add(merged.length);
    if (currentImplicit) patchImplicitGainSegmentIndices?.add(merged.length);
    merged.push({
      ...cut,
      segment: current.kind === "video"
        ? {
            ...current,
            ...(current.pictureSource ? { pictureSource: { ...current.pictureSource } } : {}),
            ...(current.timeAnchors ? { timeAnchors: current.timeAnchors.map(a => ({ ...a })) as VisualTimeAnchors } : {}),
          }
        : { ...current },
    });
  }
  if (!merged.length) throw new AgentError("INVALID_INPUT", "至少保留一段画面。");
  if (merged.length > 24 || inputs.length > 24) throw new AgentError("INVALID_INPUT", "连续原片已合并，仍超过 24 段或 24 个输入，请减少剪点或改选。");
  const duration = merged.reduce((ms, cut) => ms + cut.segment.durationMs, 0);
  if (duration > 120000) throw new AgentError("INVALID_INPUT", "成片超过 120 秒，请指定要保留的范围或改做精选建议。不会截取前两分钟。");
  return { segments: merged.map(c => c.segment) as MixedConcatSegments,
    segmentIds: merged.map(c => c.key) as [string, ...string[]],
    sourceIds: merged.map(c => c.sourceId ?? null), duration };
}

export function directEdit(db: AgentDatabase, scope: Scope, input: Direct,
  canProbeOriginals?: (project: ToolRenderProject) => boolean): ToolRenderProject {
  const inputs: Extract<InputRef, { kind: "artifact_revision" }>[] = [];
  const slotKinds = new Map<number, "video" | "audio" | "image">();
  const slot = (ref: RevisionRef, kind: "video" | "audio" | "image") => {
    const { row, content } = scopedRevision(db, scope, ref);
    const valid = content.format === "media" && (
      kind === "video" ? ALLOWED_VIDEO_MIMES.has(content.mimeType) && content.durationMs !== null
        : kind === "audio" ? ALLOWED_AUDIO_MIMES.has(content.mimeType) && content.durationMs !== null
        : ALLOWED_IMAGE_MIMES.has(content.mimeType)
    );
    if (!valid) {
      throw new AgentError("INVALID_INPUT", kind === "audio" ? "请选择已提供的音轨。" : kind === "image" ? "请选择本会话中的图片修订。" : "请选择视频原片。");
    }
    const i = inputs.findIndex((source, idx) => source.revisionId === row.id && slotKinds.get(idx) === kind);
    const inputSlot = i < 0 ? inputs.push({ kind: "artifact_revision", ...ref, digest: row.digest }) - 1 : i;
    slotKinds.set(inputSlot, kind);
    return { inputSlot, duration: content.durationMs ?? 0 };
  };
  let overrun: AgentError | undefined;
  const cuts = input.clips.map(({ source, startMs, endMs, gain, fitMode, framing, timeAnchors, flipHorizontal }, i) => {
    const { inputSlot, duration } = slot(source, "video");
    if (startMs >= endMs) {
      throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段超出原片范围。`);
    }
    const clipDuration = endMs - startMs;
    if (timeAnchors) {
      validateTimeAnchors(timeAnchors, clipDuration, 24, {
        sourceAvailableMs: Math.max(0, duration - startMs),
        label: `第 ${i + 1} 段`,
      });
      if ((gain ?? 1) > 0 && endMs > duration) {
        const error = new AgentError("INVALID_INPUT", `第 ${i + 1} 段原声区间超出原片范围。`);
        if (!canProbeOriginals) throw error;
        overrun ??= error;
      }
    } else if (endMs > duration) {
      const error = new AgentError("INVALID_INPUT", `第 ${i + 1} 段超出原片范围。`);
      if (!canProbeOriginals) throw error;
      overrun ??= error;
    }
    if (framing !== undefined && !isFramingPreset(framing)) {
      throw new AgentError("INVALID_INPUT", "视频构图预设不受支持。");
    }
    return {
      key: `s-${digestOf([
        source.revisionId,
        startMs,
        endMs,
        i,
        ...(fitMode ? [fitMode] : []),
        ...(framing ? [framing] : []),
        ...(flipHorizontal ? ["flip"] : []),
        ...(timeAnchors ? [timeAnchors] : []),
      ]).slice(0, 20)}`,
      segment: {
        kind: "video" as const,
        inputSlot,
        startMs,
        durationMs: clipDuration,
        originalGain: gain ?? 1,
        ...(fitMode ? { fitMode } : {}),
        ...(framing ? { framing } : {}),
        ...(flipHorizontal ? { flipHorizontal: true } : {}),
        ...(timeAnchors ? { timeAnchors } : {}),
      },
    };
  });
  const bed = input.music ? slot(input.music, "audio") : null;
  if (!bed && input.musicGain !== undefined) throw new AgentError("INVALID_INPUT", "请指定要调整的音乐。");
  const { segments, segmentIds, duration } = assemble(inputs, cuts);
  const visualPatches = input.visualPatches
    ? compileEditVisualPatches(input.visualPatches, duration, ref => slot(ref, "image").inputSlot)
    : undefined;
  if (inputs.length > 24) throw new AgentError("INVALID_INPUT", "合并后的输入总数超过 24 个上限，请减少片段或贴片素材。");
  if (input.subtitles?.windows) validateSubtitleWindows(input.subtitles.windows, duration);
  if (input.dataCards) validateDataCardsTiming(input.dataCards, { durationMs: duration });
  const title = formatDirectEditTitle(db, scope, input.workId, duration);
  const intent: ToolRenderProject = { workId: input.workId, title, scope: "按指定区间剪辑现有素材", purpose: "draft",
    ...(input.autoQc !== undefined ? { autoQc: input.autoQc } : {}),
    inputSources: [...inputs], reviewInputs: [], operations: [{ operationId: "edit", outputSlot: "video", inputs,
      parameters: { assembly: "mixed_concat", format: "mp4", segmentIds, segments,
        ...(input.subtitles ? { subtitles: input.subtitles } : {}),
        ...(input.audioMix ? { audioMix: input.audioMix } : {}),
        ...(input.dataCards ? { dataCards: input.dataCards } : {}),
        ...(visualPatches ? { visualPatches } : {}),
        ...(input.audioProtection ? { audioProtection: input.audioProtection } : {}),
        ...(bed ? { music: { inputSlot: bed.inputSlot, sourceStartMs: 0, sourceDurationMs: Math.min(bed.duration, duration),
          timelineStartMs: 0, playDurationMs: Math.min(bed.duration, duration), gain: input.musicGain ?? 0.2, repeat: false,
          fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false } } : {}) },
      target: { group: { mode: "create", key: "cut", title: "剪辑", nextIntent: null },
        item: { mode: "create", key: "video", label: title, role: "video", required: false } } }] };
  // 静音封装可能比标称时长少一帧。仅授权的整批原片按原目标合并时，交给视频轨探测校验。
  if (overrun && (segments.length !== input.clips.length || !canProbeOriginals?.(intent))) throw overrun;
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}

export function compileSelection(db: AgentDatabase, scope: Scope, job: EditJob, subtitleMode: "soft" | "burn_in") {
  const decision = job.decision!;
  const orderIssue = editOrderIntegrityIssue(job.sources, decision.items, decision.order);
  if (orderIssue) throw new AgentError("INVALID_INPUT", orderIssue);
  const items = new Map(decision.items.map(item => [item.id, item]));
  const kept = decision.order.map(id => items.get(id)!);
  const hasAssembly = !isEditAssemblyEmpty(decision.assembly);
  if (hasAssembly && (job.mode !== "highlights" || !decision.semantic || decision.semanticScope !== "visual_and_dialogue")) {
    throw new AgentError("INVALID_INPUT", "仅全范围「画面+对白」联合精选允许启用自动声画剪辑。");
  }
  const canvas = editCanvas(job.sources, kept, decision.canvas);
  const [track, ...otherTracks] = decision.captions;
  const subtitles = track
    ? { track, mode: subtitleMode, ...(otherTracks.length ? { otherTracks: otherTracks as [RevisionRef, ...RevisionRef[]] } : {}) }
    : undefined;
  let intent: ToolRenderProject;
  if (!hasAssembly) {
    const duration = kept.reduce((ms, c) => ms + c.endMs - c.startMs, 0);
    if (duration !== decision.durationMs) throw new AgentError("STALE_REVISION", "建议时长已变化，请重新核对。");
    const issue = selectionIssue(kept, duration, decision.budgetMs ?? job.targetMs);
    if (issue) throw new AgentError("INVALID_INPUT", issue);
    const clips = decision.order.map(id => {
      const { slot, startMs, endMs } = items.get(id)!;
      return { source: job.sources[slot]!.ref, startMs, endMs };
    }) as Direct["clips"];
    intent = directEdit(db, scope, { action: "direct", workId: job.workId, clips, ...(subtitles ? { subtitles } : {}) });
  } else {
    const plan = compileEditPlan(job.sources, decision.items, decision.order, decision.assembly, canvas);
    if (!sameEditAssembly(decision.assembly, plan.appliedAssembly)) {
      throw new AgentError("STALE_REVISION", "声画剪辑方案与当前选段不一致，请重新核对。");
    }
    if (plan.totalDurationMs !== decision.durationMs) throw new AgentError("STALE_REVISION", "建议时长已变化，请重新核对。");
    const issue = selectionIssue(kept, plan.totalDurationMs, decision.budgetMs ?? job.targetMs);
    if (issue) throw new AgentError("INVALID_INPUT", issue);
    const keptById = new Map(kept.map(item => [item.id, item]));
    const inputs: Extract<InputRef, { kind: "artifact_revision" }>[] = [];
    const slot = (ref: RevisionRef) => {
      const { row, content } = scopedRevision(db, scope, ref);
      if (content.format !== "media" || !content.mimeType.startsWith("video/") || content.durationMs === null)
        throw new AgentError("INVALID_INPUT", "请选择视频原片。");
      const i = inputs.findIndex(source => source.revisionId === row.id);
      const inputSlot = i < 0 ? inputs.push({ kind: "artifact_revision", ...ref, digest: row.digest }) - 1 : i;
      return { inputSlot, duration: content.durationMs };
    };
    const cuts = plan.segments.map((seg, i) => {
      const audioCand = keptById.get(seg.candidateId);
      if (!audioCand || audioCand.slot !== seg.audioSlot || seg.durationMs <= 0
        || seg.audioEndMs - seg.audioStartMs !== seg.durationMs
        || seg.videoEndMs - seg.videoStartMs !== seg.durationMs
        || seg.audioStartMs < audioCand.startMs || seg.audioEndMs > audioCand.endMs) {
        throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段声画编译结果超出已选区间。`);
      }
      const audioRef = job.sources[seg.audioSlot]?.ref;
      if (!audioRef) throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段原声来源缺失。`);
      const audio = slot(audioRef);
      if (seg.audioStartMs < 0 || seg.audioEndMs > audio.duration) {
        throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段超出原片范围。`);
      }
      const overridesPicture = seg.videoSlot !== seg.audioSlot || seg.videoStartMs !== seg.audioStartMs;
      let pictureSource: { inputSlot: number; startMs: number } | undefined;
      if (overridesPicture) {
        // 仅允许未锁定候选用已选且未锁定的相邻片段画面覆盖，禁止混入未选中区间。
        const picCand = seg.pictureCandidateId ? keptById.get(seg.pictureCandidateId) : undefined;
        if (audioCand.locked || audioCand.requiredRange || !picCand || picCand.locked || picCand.requiredRange
          || picCand.slot !== seg.videoSlot || seg.videoStartMs < picCand.startMs || seg.videoEndMs > picCand.endMs) {
          throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段覆盖画面未落在已选且未锁定的片段内。`);
        }
        const videoRef = job.sources[seg.videoSlot]?.ref;
        if (!videoRef) throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段覆盖画面来源缺失。`);
        const video = slot(videoRef);
        if (seg.videoStartMs < 0 || seg.videoEndMs > video.duration) {
          throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段覆盖画面超出原片范围。`);
        }
        pictureSource = { inputSlot: video.inputSlot, startMs: seg.videoStartMs };
      }
      if (seg.framing !== undefined) {
        if (!isFramingPreset(seg.framing)) throw new AgentError("INVALID_INPUT", "视频构图预设不受支持。");
        const framedCand = overridesPicture ? keptById.get(seg.pictureCandidateId!)! : audioCand;
        if (framedCand.locked || framedCand.requiredRange) {
          throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段已锁定，不能应用自动构图。`);
        }
      }
      const segment: Extract<MixedConcatSegments[number], { kind: "video" }> = {
        kind: "video",
        inputSlot: audio.inputSlot,
        startMs: seg.audioStartMs,
        durationMs: seg.durationMs,
        originalGain: 1,
        ...(pictureSource ? { pictureSource } : {}),
        ...(seg.framing ? { framing: seg.framing } : {}),
      };
      const key = `s-${digestOf([audioRef.revisionId, seg.audioStartMs, seg.audioEndMs, i,
        ...(pictureSource ? [job.sources[seg.videoSlot]!.ref.revisionId, seg.videoStartMs] : []),
        ...(seg.framing ? [seg.framing] : [])]).slice(0, 20)}`;
      return { key, segment };
    });
    const { segments, segmentIds, duration } = assemble(inputs, cuts);
    if (duration !== plan.totalDurationMs) throw new AgentError("STALE_REVISION", "编译时长与建议时长不一致，请重新核对。");
    intent = {
      workId: job.workId, title: "剪辑草稿", scope: "按指定区间剪辑现有素材", purpose: "draft",
      inputSources: inputs, reviewInputs: [], operations: [{
        operationId: "edit", outputSlot: "video", inputs,
        parameters: {
          assembly: "mixed_concat", format: "mp4", segmentIds, segments,
          ...(subtitles ? { subtitles } : {}),
        },
        target: {
          group: { mode: "create", key: "cut", title: "剪辑", nextIntent: null },
          item: { mode: "create", key: "video", label: "剪辑草稿", role: "video", required: false },
        },
      }],
    };
  }
  if (canvas) Object.assign(intent.operations[0].parameters, canvas);
  if (job.derivedFrom) {
    // 续版沿用原视频事项与当前视频基准修订，走引擎 existing 目标与冲突保护，不重复建组。
    intent.operations[0].target = {
      group: { mode: "existing", groupId: job.derivedFrom.target.groupId },
      item: { mode: "existing", itemId: job.derivedFrom.target.itemId },
    };
    intent.operations[0].baseRevisionId = job.derivedFrom.baseVideo.revisionId;
  }
  intent.title = job.mode === "speech" ? "口播剪辑" : "实拍高光";
  intent.scope = `确认选段 v${decision.revision}`;
  intent.purpose = "production";
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}

// 只有宿主从精确历史修订编译的工程才携带恢复来源。工具 JSON 无法注入这个标记。
const editRestoreSource = Symbol("editRestoreSource");
type EditOperation = ToolRenderProject["operations"][number] & {
  [editRestoreSource]?: LocalRenderOperation["restoreSource"];
};

export function getEditRestoreSource(op: EditOperation) {
  return op[editRestoreSource];
}

function bindEditBase(op: EditOperation, base: NonNullable<ReturnType<typeof frozenEdit>>, source: typeof base) {
  op.baseRevisionId = base.view.base.revisionId;
  if (source !== base) {
    op[editRestoreSource] = { runId: source.run.id, revisionId: source.view.base.revisionId };
  }
}

// keep 在成片坐标上；拆到原始输入槽后再编译，绝不将已混音的成片当作原片重编码。
export function recutEdit(db: AgentDatabase, blobs: ProductionBlobs, scope: Scope, input: Recut | Patch): ToolRenderProject {
  if (input.action === "patch") return patchEdit(db, blobs, scope, input);
  const load = (runId: string, revisionId: string) => {
    const source = frozenEdit(db, blobs, scope.ownerId, runId, revisionId);
    if (!source || source.scope.conversationId !== scope.conversationId) throw new AgentError("NOT_FOUND", "找不到这版剪辑的原始时间线。");
    return source;
  };
  const base = load(input.runId, input.baseRevisionId);
  if ((input.restoreRunId === undefined) !== (input.restoreRevisionId === undefined)) throw new AgentError("INVALID_INPUT", "请指定准确的恢复版本。");
  const source = input.restoreRunId ? load(input.restoreRunId, input.restoreRevisionId!) : base;
  if (source.run.work_id !== base.run.work_id || source.binding.groupId !== base.binding.groupId || source.binding.itemId !== base.binding.itemId)
    throw new AgentError("INVALID_INPUT", "不能用其他作品或事项的版本覆盖当前剪辑。");
  const { intent, slots: baseSlots } = remixIntentWithSlots(source, { commandId: "recut", expectedRevision: source.view.revision, baseRevisionId: source.view.base.revisionId,
    segments: source.view.segments.map(({ id, startMs, durationMs }) => ({ id, startMs, durationMs })) as RemixCommand["segments"],
    ...(input.gain !== undefined ? { originalGain: input.gain } : {}) });
  const op = intent.operations[0];
  bindEditBase(op, base, source);
  const params = op.parameters;
  if (params.assembly !== "mixed_concat") throw new Error("重剪未生成原生时间线");
  const inputs: InputRef[] = [], slots = new Map<number, number>();
  const slot = (i: number) => {
    if (!slots.has(i)) slots.set(i, inputs.push(op.inputs[i]!) - 1);
    return slots.get(i)!;
  };
  const total = params.segments.reduce((sum, s) => sum + s.durationMs, 0);
  if (!input.restoreHeadMs && input.keep.length === 1 && input.keep[0].startMs === 0 && input.keep[0].endMs === total) {
    if (input.autoQc !== undefined) intent.autoQc = input.autoQc;
    return intent;
  }
  const patchRanges: { startMs: number; endMs: number; offset: number }[] = [];
  let patchOffset = input.restoreHeadMs ?? 0;
  const cuts = input.keep.flatMap(({ startMs, endMs }, k) => {
    if (startMs >= endMs || endMs > total) throw new AgentError("INVALID_INPUT", "保留区间超出成片时间线。");
    let at = 0;
    return params.segments.flatMap((seg, i) => {
      const offset = at; at += seg.durationMs;
      const begin = Math.max(offset, startMs), length = Math.min(at, endMs) - begin;
      if (length <= 0) return [];
      patchRanges.push({ startMs: begin, endMs: begin + length, offset: patchOffset });
      patchOffset += length;
      const shift = begin - offset;
      let segment: MixedConcatSegments[number];
      if (seg.kind === "video") {
        const nextAudioStart = seg.startMs + shift;
        const basePicSlot = seg.pictureSource ? seg.pictureSource.inputSlot : seg.inputSlot;
        const basePicStart = seg.pictureSource ? seg.pictureSource.startMs : seg.startMs;
        if (seg.timeAnchors && length !== seg.durationMs) {
          const sliced = sliceTimeAnchors(seg.timeAnchors, shift, shift + length, basePicStart);
          const needsPicSource = Boolean(seg.pictureSource) || sliced.sourceStartMs !== nextAudioStart;
          const nextSeg: Extract<MixedConcatSegments[number], { kind: "video" }> = {
            ...seg,
            durationMs: length,
            inputSlot: slot(seg.inputSlot),
            startMs: nextAudioStart,
            ...(needsPicSource ? { pictureSource: { inputSlot: slot(basePicSlot), startMs: sliced.sourceStartMs } } : {}),
          };
          if (!needsPicSource) delete nextSeg.pictureSource;
          if (sliced.timeAnchors) nextSeg.timeAnchors = sliced.timeAnchors;
          else delete nextSeg.timeAnchors;
          segment = nextSeg;
        } else {
          segment = {
            ...seg,
            durationMs: length,
            inputSlot: slot(seg.inputSlot),
            startMs: nextAudioStart,
            ...(seg.pictureSource
              ? { pictureSource: { inputSlot: slot(seg.pictureSource.inputSlot), startMs: seg.pictureSource.startMs + shift } }
              : {}),
          };
        }
      } else {
        segment = { ...seg, durationMs: length, inputSlot: slot(seg.inputSlot) };
      }
      const sourceId = params.segmentIds[i]!;
      const whole = length === seg.durationMs && input.keep.filter(range => range.startMs < at && range.endMs > offset).length === 1;
      return [{ segment, sourceId, key: whole ? sourceId : `r-${digestOf([sourceId, k, begin, length]).slice(0, 20)}` }];
    });
  });
  if (input.restoreHeadMs !== undefined) {
    const first = cuts[0]!.segment;
    if (first.kind === "video" && first.timeAnchors) {
      throw new AgentError("INVALID_INPUT", "首段启用了分段重定时，不能直接使用 restoreHeadMs 向前回推。");
    }
    if (first.kind !== "video" || first.startMs < input.restoreHeadMs
      || (first.pictureSource && first.pictureSource.startMs < input.restoreHeadMs))
      throw new AgentError("INVALID_INPUT", "这一段之前没有足够的原片可恢复。");
    first.startMs -= input.restoreHeadMs;
    if (first.pictureSource) {
      first.pictureSource = { ...first.pictureSource, startMs: first.pictureSource.startMs - input.restoreHeadMs };
    }
    first.durationMs += input.restoreHeadMs;
  }
  const { segments, segmentIds, sourceIds } = assemble(inputs, cuts);
  const excludedParentSegmentIndices = readSkippedImplicitLipSegmentIndices(db, source.run.id);
  const lipSync = projectLipSync(params, sourceIds, excludedParentSegmentIndices ? { excludedParentSegmentIndices } : undefined);
  if (lipSync !== undefined) params.lipSync = lipSync;
  if (params.narration) {
    const voice = params.narration;
    const length = blobs.get(scope.ownerId, baseSlots.get(voice.inputSlot)!).duration_ms;
    if (length === null) throw new AgentError("INVALID_INPUT", "无法核对独立旁白的实际时长。");
    let at = input.restoreHeadMs ?? 0;
    const positions: number[] = [];
    for (const { startMs, endMs } of input.keep) {
      if (startMs < voice.timelineStartMs + length && endMs > voice.timelineStartMs) {
        if (startMs > voice.timelineStartMs || endMs < voice.timelineStartMs + length || positions.length)
          throw new AgentError("INVALID_INPUT", "这次剪辑会截断或重复独立旁白，请保留完整旁白后再剪。");
        positions.push(at + voice.timelineStartMs - startMs);
      }
      at += endMs - startMs;
    }
    if (!positions.length) throw new AgentError("INVALID_INPUT", "这次剪辑会移除完整旁白，请调整保留区间。");
    voice.timelineStartMs = positions[0]!;
    voice.inputSlot = slot(voice.inputSlot);
  }
  if (params.music) {
    const music = recutMusic(params.music, input.keep, input.restoreHeadMs ?? 0);
    if (music) params.music = { ...music, inputSlot: slot(music.inputSlot) };
    else delete params.music;
  }
  if (params.dataCards) {
    const projectedCards = projectDataCardsOnRecut(params.dataCards, input.keep, input.restoreHeadMs ?? 0);
    if (projectedCards) params.dataCards = projectedCards;
    else delete params.dataCards;
  }
  if (params.visualPatches) {
    const projectedPatches = projectEditPatches(params.visualPatches, patchRanges, params.fps ?? 24);
    if (projectedPatches) {
      params.visualPatches = projectedPatches.map(patch =>
        patch.kind === "image_patch" && typeof patch.inputSlot === "number"
          ? { ...patch, inputSlot: slot(patch.inputSlot) }
          : patch,
      ) as MixedConcatVisualPatches;
    } else {
      delete params.visualPatches;
    }
  }
  if (params.subtitles) {
    const { track, otherTracks = [], windows, ...settings } = params.subtitles;
    // 字幕仅绑定原声/旁白槽位；只留桥接段时，仅作覆盖画面的槽位不保留其字幕轨。
    const audioSlots = new Set<number>();
    for (const seg of segments) {
      if (seg.kind === "video") audioSlots.add(seg.inputSlot);
    }
    if (params.narration) audioSlots.add(params.narration.inputSlot);
    const reverseSlot = new Map(Array.from(slots.entries(), ([oldSlot, newSlot]) => [newSlot, oldSlot]));
    const retainedBlobs = new Set(Array.from(audioSlots, newSlot => baseSlots.get(reverseSlot.get(newSlot)!)!));
    const [first, ...others] = [track, ...otherTracks].filter(ref => {
      const { sourceBlob } = resolvedSubtitle(db, scope, source.run.work_id, { track: ref, mode: settings.mode }, { allowUnapprovedHeadDraft: true });
      return retainedBlobs.has(sourceBlob);
    });
    const projectedWindows = windows ? projectSubtitleWindowsOnRecut(windows, input.keep, input.restoreHeadMs ?? 0) : undefined;
    if (first && (!windows || projectedWindows)) {
      params.subtitles = {
        ...settings, track: first,
        ...(others.length ? { otherTracks: others as [RevisionRef, ...RevisionRef[]] } : {}),
        ...(projectedWindows ? { windows: projectedWindows } : {}),
      };
    } else delete params.subtitles;
  }
  if (inputs.length > 24) throw new AgentError("INVALID_INPUT", "合并后的输入总数超过 24 个上限，请精简素材。");
  op.inputs = inputs;
  intent.inputSources = inputs.filter(ref => ref.kind === "artifact_revision");
  op.parameters = { ...params, segments, segmentIds };
  if (input.autoQc !== undefined) intent.autoQc = input.autoQc;
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}

/**
 * 独立上传/单条视频（无 Frame 原始分镜工程与底稿）的局部换画：
 * 仅允许按明确毫秒区间 startMs+endMs 替换画面（默认保留原声）、整体调原声或加新音乐/字幕/字卡；
 * 保留原视频文件与全部来源，生成新的剪辑草稿，绝不宣称找回原始分镜底稿。
 */
function standalonePatchEdit(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: Scope,
  input: StandalonePatch,
  patchReplacedSegmentIndices?: Set<number>,
  patchImplicitGainSegmentIndices?: Set<number>,
): ToolRenderProject {
  patchImplicitGainSegmentIndices?.clear();
  if (!input.workId || !input.sourceVideo) {
    throw new AgentError("INVALID_INPUT", "对独立视频局部换画须同时提供 workId 和 sourceVideo。");
  }
  if (ownDefined(input, "restoreRunId") !== undefined || ownDefined(input, "restoreRevisionId") !== undefined) {
    throw new AgentError("INVALID_INPUT", "独立视频没有可恢复的原始分镜工程版本，不能使用 restoreRunId/restoreRevisionId。");
  }
  const rawSegmentGains = ownDefined(input, "segmentGains");
  if (Array.isArray(rawSegmentGains) && rawSegmentGains.length > 0) {
    throw new AgentError("INVALID_INPUT", "上传的独立视频没有原始分镜工程与底稿，无法按镜号或 segmentId 逐镜调音量；请改用 originalGain 或按时间段换画。");
  }
  if (ownDefined(input, "narrationGain") !== undefined) {
    throw new AgentError("INVALID_INPUT", "上传的独立视频没有可分离的独立旁白工程轨，无法单独调整 narrationGain；请使用 originalGain。");
  }
  requireWork(db, scope.ownerId, scope.conversationId, input.workId);

  const { artifact: baseArtifact, row: baseRow, content: baseContent } = scopedRevision(db, scope, input.sourceVideo);
  if (baseContent.format !== "media" || !ALLOWED_VIDEO_MIMES.has(baseContent.mimeType)) {
    throw new AgentError("INVALID_INPUT", "sourceVideo 必须是本会话中的视频原件（MP4/WebM/MOV）。");
  }
  const baseBlob = resolveVerifiedMediaBlob(
    db,
    blobs,
    { ...scope, workId: input.workId },
    baseContent.blobId,
    { artifact: baseArtifact, row: baseRow },
    "源视频不属于当前会话。",
  );
  const totalDurationMs = baseContent.durationMs ?? baseBlob.duration_ms;
  if (totalDurationMs === null || totalDurationMs <= 0) {
    throw new AgentError("INVALID_INPUT", "无法核对独立视频的实际时长，不能执行局部换画。");
  }
  if (totalDurationMs > 120_000) {
    throw new AgentError("INVALID_INPUT", "独立视频总长超过 120 秒上限，请先用 direct 或 recut 裁出 120 秒以内的范围。");
  }

  const nextInputs: InputRef[] = [
    { kind: "artifact_revision", artifactId: input.sourceVideo.artifactId, revisionId: input.sourceVideo.revisionId, digest: baseRow.digest },
  ];
  const nextSlotKinds = new Map<number, "video" | "image" | "audio">([[0, "video"]]);
  const addMediaRevision = (
    ref: RevisionRef,
    allowedKinds: readonly ("video" | "image" | "audio")[],
  ): { inputSlot: number; kind: "video" | "image" | "audio"; durationMs: number | null } => {
    const { artifact, row, content } = scopedRevision(db, scope, ref);
    if (content.format !== "media") throw new AgentError("INVALID_INPUT", "替换素材必须是本会话中的媒体修订。");
    let kind: "video" | "image" | "audio";
    if (ALLOWED_VIDEO_MIMES.has(content.mimeType)) kind = "video";
    else if (ALLOWED_IMAGE_MIMES.has(content.mimeType)) kind = "image";
    else if (ALLOWED_AUDIO_MIMES.has(content.mimeType)) kind = "audio";
    else throw new AgentError("INVALID_INPUT", `不支持的替换媒体格式：${content.mimeType}。`);
    if (!allowedKinds.includes(kind)) {
      const expected = allowedKinds.includes("audio") ? "音频（MP3/WAV）" : "视频或图片";
      throw new AgentError("INVALID_INPUT", `请选择本会话中的${expected}修订。`);
    }
    const blob = resolveVerifiedMediaBlob(
      db,
      blobs,
      { ...scope, workId: input.workId },
      content.blobId,
      { artifact, row },
      "替换素材不属于当前会话。",
    );
    const durationMs = content.durationMs ?? blob.duration_ms;
    if ((kind === "video" || kind === "audio") && (durationMs === null || durationMs <= 0)) {
      throw new AgentError("INVALID_INPUT", kind === "audio" ? "无法核对替换音乐的实际时长。" : "无法核对替换视频的实际时长。");
    }
    const existingIdx = nextInputs.findIndex(
      (entry, idx) => entry.kind === "artifact_revision" && entry.revisionId === row.id && nextSlotKinds.get(idx) === kind,
    );
    const inputSlot = existingIdx >= 0
      ? existingIdx
      : nextInputs.push({ kind: "artifact_revision", artifactId: ref.artifactId, revisionId: ref.revisionId, digest: row.digest }) - 1;
    nextSlotKinds.set(inputSlot, kind);
    return { inputSlot, kind, durationMs };
  };

  type StandaloneRep = {
    index: number;
    targetStartMs: number;
    targetEndMs: number;
    mediaKind: "video" | "image";
    inputSlot: number;
    sourceStartMs: number;
    preserveOriginalAudio: boolean;
    replacementGain?: number;
    fitMode?: NonNullable<Patch["pictureReplacements"]>[number]["fitMode"];
    framing?: NonNullable<Patch["pictureReplacements"]>[number]["framing"];
    kenBurns?: NonNullable<Patch["pictureReplacements"]>[number]["kenBurns"];
    timeAnchors?: VisualTimeAnchors;
    flipHorizontal?: boolean;
  };
  const replacements: StandaloneRep[] = [];
  for (const [idx, item] of (input.pictureReplacements ?? []).entries()) {
    if (ownDefined(item, "shotIndex") !== undefined || ownDefined(item, "segmentId") !== undefined) {
      throw new AgentError(
        "INVALID_INPUT",
        "上传的独立视频没有原始工程和分镜时间线，无法按镜号（shotIndex）或底稿片段（segmentId）定位；请改用明确的 startMs 和 endMs 时间区间换画面。",
      );
    }
    if (typeof item.startMs !== "number" || typeof item.endMs !== "number") {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项换画面必须同时给出 startMs 与 endMs。`);
    }
    if (item.startMs < 0 || item.startMs >= item.endMs || item.endMs > totalDurationMs) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项换画面区间（${item.startMs}–${item.endMs} ms）超出独立视频总时长 ${totalDurationMs} ms。`);
    }
    if (item.framing !== undefined && !isFramingPreset(item.framing)) {
      throw new AgentError("INVALID_INPUT", "视频构图预设不受支持。");
    }
    const media = addMediaRevision(item.source, ["video", "image"]);
    const targetDuration = item.endMs - item.startMs;
    const sourceStartMs = item.sourceStartMs ?? 0;
    const preserveOriginalAudio = item.preserveOriginalAudio ?? true;
    if (media.kind === "video") {
      if (item.kenBurns !== undefined) throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项替换视频不支持静帧动态预设 kenBurns。`);
      if (sourceStartMs < 0) throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项替换视频起点无效。`);
      if (item.timeAnchors) {
        validateTimeAnchors(item.timeAnchors, targetDuration, 24, {
          sourceAvailableMs: Math.max(0, media.durationMs! - sourceStartMs),
          label: `第 ${idx + 1} 项换画面`,
        });
        if (!preserveOriginalAudio && sourceStartMs + targetDuration > media.durationMs!) {
          throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项替换视频可用时长不足（需 ${targetDuration} ms，自 ${sourceStartMs} ms 起实际仅剩 ${Math.max(0, media.durationMs! - sourceStartMs)} ms）。`);
        }
      } else if (sourceStartMs + targetDuration > media.durationMs!) {
        throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项替换视频可用时长不足（需 ${targetDuration} ms，自 ${sourceStartMs} ms 起实际仅剩 ${Math.max(0, media.durationMs! - sourceStartMs)} ms）。`);
      }
    } else if (item.sourceStartMs !== undefined || item.framing !== undefined || item.replacementGain !== undefined || item.timeAnchors !== undefined) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项替换图片不支持 sourceStartMs、framing、timeAnchors 或 replacementGain。`);
    }
    if (preserveOriginalAudio && item.replacementGain !== undefined) {
      throw new AgentError(
        "INVALID_INPUT",
        `第 ${idx + 1} 项换画面在保留原声时不能设置 replacementGain；若需改用替换素材原声，请设 preserveOriginalAudio=false。`,
      );
    }
    replacements.push({
      index: idx,
      targetStartMs: item.startMs,
      targetEndMs: item.endMs,
      mediaKind: media.kind as "video" | "image",
      inputSlot: media.inputSlot,
      sourceStartMs,
      preserveOriginalAudio,
      ...(item.replacementGain !== undefined ? { replacementGain: item.replacementGain } : {}),
      ...(item.fitMode !== undefined ? { fitMode: item.fitMode } : {}),
      ...(item.framing !== undefined ? { framing: item.framing } : {}),
      ...(item.kenBurns !== undefined ? { kenBurns: item.kenBurns } : {}),
      ...(item.timeAnchors !== undefined ? { timeAnchors: item.timeAnchors } : {}),
      ...(item.flipHorizontal ? { flipHorizontal: true } : {}),
    });
  }
  replacements.sort((a, b) => a.targetStartMs - b.targetStartMs);
  for (let i = 1; i < replacements.length; i++) {
    if (replacements[i]!.targetStartMs < replacements[i - 1]!.targetEndMs) {
      throw new AgentError("INVALID_INPUT", "多个换画面目标区间存在重叠，请使用互不重叠的时间区间。");
    }
  }

  type StandaloneTransform = {
    index: number;
    targetStartMs: number;
    targetEndMs: number;
    timeAnchors?: VisualTimeAnchors | null;
    flipHorizontal?: boolean;
    fitMode?: EditSegmentTransform["fitMode"];
    framing?: EditSegmentTransform["framing"];
  };
  const transforms: StandaloneTransform[] = [];
  for (const [idx, item] of (input.segmentTransforms ?? []).entries()) {
    if (item.shotIndex !== undefined || item.segmentId !== undefined) {
      throw new AgentError(
        "INVALID_INPUT",
        "上传的独立视频没有原始工程和分镜时间线，无法按镜号（shotIndex）或底稿片段（segmentId）定位；请改用明确的 startMs 和 endMs 时间区间。",
      );
    }
    if (!hasTransformPayload(item)) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项画面变换至少须指定 timeAnchors、flipHorizontal、fitMode 或 framing 之一。`);
    }
    if (item.startMs === undefined || item.endMs === undefined) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项画面变换必须同时给出 startMs 与 endMs。`);
    }
    if (item.startMs < 0 || item.startMs >= item.endMs || item.endMs > totalDurationMs) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 项画面变换区间（${item.startMs}–${item.endMs} ms）超出独立视频总时长 ${totalDurationMs} ms。`);
    }
    if (item.framing !== undefined && item.framing !== null && !isFramingPreset(item.framing)) {
      throw new AgentError("INVALID_INPUT", "视频构图预设不受支持。");
    }
    if (item.timeAnchors) {
      validateTimeAnchors(item.timeAnchors, item.endMs - item.startMs, 24, {
        sourceAvailableMs: Math.max(0, totalDurationMs - item.startMs),
        label: `第 ${idx + 1} 项画面变换`,
      });
    }
    transforms.push({
      index: idx,
      targetStartMs: item.startMs,
      targetEndMs: item.endMs,
      ...(item.timeAnchors !== undefined ? { timeAnchors: item.timeAnchors } : {}),
      ...(item.flipHorizontal !== undefined ? { flipHorizontal: item.flipHorizontal } : {}),
      ...(item.fitMode !== undefined ? { fitMode: item.fitMode } : {}),
      ...(item.framing !== undefined ? { framing: item.framing } : {}),
    });
  }
  transforms.sort((a, b) => a.targetStartMs - b.targetStartMs);
  for (let i = 1; i < transforms.length; i++) {
    if (transforms[i]!.targetStartMs < transforms[i - 1]!.targetEndMs) {
      throw new AgentError("INVALID_INPUT", "多个画面变换目标区间存在重叠，请使用互不重叠的时间区间。");
    }
  }
  for (const tr of transforms) {
    if (replacements.some(rep => rep.targetStartMs < tr.targetEndMs && rep.targetEndMs > tr.targetStartMs)) {
      throw new AgentError("INVALID_INPUT", "同一时间区间不能同时指定 pictureReplacements 与 segmentTransforms；替换画面请直接在该替换项上填写 timeAnchors 或 flipHorizontal。");
    }
  }

  const baseGain = input.originalGain ?? 1;
  const points = new Set<number>([0, totalDurationMs]);
  for (const rep of replacements) {
    points.add(rep.targetStartMs);
    points.add(rep.targetEndMs);
  }
  for (const tr of transforms) {
    points.add(tr.targetStartMs);
    points.add(tr.targetEndMs);
  }
  const sortedPoints = [...points].sort((a, b) => a - b);
  const cuts: { key: string; segment: MixedConcatSegments[number] }[] = [];
  // 始终清空并追踪替镜与隐式增益段，确保复用 Set 不残留脏索引且无论是否传出第 6 参都不将隐式段与显式段合并。
  patchReplacedSegmentIndices?.clear();
  const implicitGainIndices = patchImplicitGainSegmentIndices ?? new Set<number>();
  implicitGainIndices.clear();
  for (let p = 0; p < sortedPoints.length - 1; p++) {
    const pieceStart = sortedPoints[p]!;
    const pieceEnd = sortedPoints[p + 1]!;
    const pieceDuration = pieceEnd - pieceStart;
    if (pieceDuration <= 0) continue;
    const rep = replacements.find(item => item.targetStartMs <= pieceStart && item.targetEndMs >= pieceEnd);
    const tr = transforms.find(item => item.targetStartMs <= pieceStart && item.targetEndMs >= pieceEnd);
    if (!rep) {
      cuts.push({
        key: `sp-${digestOf([baseRow.id, pieceStart, pieceEnd, tr ? "tr" : "keep", ...(tr?.flipHorizontal ? ["flip"] : []), ...(tr?.timeAnchors ? [tr.timeAnchors] : [])]).slice(0, 20)}`,
        segment: {
          kind: "video",
          inputSlot: 0,
          startMs: pieceStart,
          durationMs: pieceDuration,
          originalGain: baseGain,
          ...(tr?.fitMode ? { fitMode: tr.fitMode } : {}),
          ...(tr?.framing ? { framing: tr.framing } : {}),
          ...(tr?.flipHorizontal ? { flipHorizontal: true } : {}),
          ...(tr?.timeAnchors ? { timeAnchors: tr.timeAnchors } : {}),
        },
      });
      continue;
    }
    const repShift = pieceStart - rep.targetStartMs;
    if (rep.mediaKind === "video") {
      patchReplacedSegmentIndices?.add(cuts.length);
      if (rep.preserveOriginalAudio) {
        cuts.push({
          key: `sp-${digestOf([baseRow.id, pieceStart, pieceEnd, "pic", rep.inputSlot, rep.sourceStartMs + repShift, ...(rep.flipHorizontal ? ["flip"] : []), ...(rep.timeAnchors ? [rep.timeAnchors] : [])]).slice(0, 20)}`,
          segment: {
            kind: "video",
            inputSlot: 0,
            startMs: pieceStart,
            durationMs: pieceDuration,
            originalGain: baseGain,
            pictureSource: { inputSlot: rep.inputSlot, startMs: rep.sourceStartMs + repShift },
            ...(rep.fitMode ? { fitMode: rep.fitMode } : {}),
            ...(rep.framing ? { framing: rep.framing } : {}),
            ...(rep.flipHorizontal ? { flipHorizontal: true } : {}),
            ...(rep.timeAnchors ? { timeAnchors: rep.timeAnchors } : {}),
          },
        });
      } else {
        const { gain: nextGain, implicit } = resolveReplacementVideoAudioGain({
          preserveOriginalAudio: rep.preserveOriginalAudio,
          replacementGain: rep.replacementGain,
        });
        if (implicit) implicitGainIndices.add(cuts.length);
        cuts.push({
          key: `sp-${digestOf([baseRow.id, pieceStart, pieceEnd, "full", rep.inputSlot, rep.sourceStartMs + repShift, nextGain, ...(rep.flipHorizontal ? ["flip"] : []), ...(rep.timeAnchors ? [rep.timeAnchors] : [])]).slice(0, 20)}`,
          segment: {
            kind: "video",
            inputSlot: rep.inputSlot,
            startMs: rep.sourceStartMs + repShift,
            durationMs: pieceDuration,
            originalGain: nextGain,
            ...(rep.fitMode ? { fitMode: rep.fitMode } : {}),
            ...(rep.framing ? { framing: rep.framing } : {}),
            ...(rep.flipHorizontal ? { flipHorizontal: true } : {}),
            ...(rep.timeAnchors ? { timeAnchors: rep.timeAnchors } : {}),
          },
        });
      }
    } else {
      if (baseGain > 0 && rep.preserveOriginalAudio) {
        throw new AgentError(
          "INVALID_INPUT",
          `第 ${rep.index + 1} 项目标区间需保留独立视频原声，暂不支持直接用静帧图片覆盖有声段；请换用视频素材，或显式设 preserveOriginalAudio=false。`,
        );
      }
      cuts.push({
        key: `sp-${digestOf([baseRow.id, pieceStart, pieceEnd, "img", rep.inputSlot, ...(rep.flipHorizontal ? ["flip"] : [])]).slice(0, 20)}`,
        segment: {
          kind: "image",
          inputSlot: rep.inputSlot,
          durationMs: pieceDuration,
          ...(rep.fitMode ? { fitMode: rep.fitMode } : {}),
          ...(rep.kenBurns ? { kenBurns: rep.kenBurns } : {}),
          ...(rep.flipHorizontal ? { flipHorizontal: true } : {}),
        },
      });
    }
  }

  const { segments, segmentIds, duration } = assemble(nextInputs, cuts, patchReplacedSegmentIndices, implicitGainIndices);
  if (input.music === null) {
    throw new AgentError("INVALID_INPUT", "上传的独立视频没有可分离的工程配乐轨，无法单独移除背景音乐。");
  }
  let music: MixedConcatMusic | undefined;
  if (input.music !== undefined && input.music !== null) {
    if (!input.music.source) {
      throw new AgentError("INVALID_INPUT", "上传的独立视频没有可独立微调的工程配乐轨，添加配乐请提供音频 source。");
    }
    const media = addMediaRevision(input.music.source, ["audio"]);
    const audioLength = media.durationMs!;
    const sourceStartMs = input.music.sourceStartMs ?? 0;
    const timelineStartMs = input.music.timelineStartMs ?? 0;
    if (sourceStartMs >= audioLength) throw new AgentError("INVALID_INPUT", "新音乐的起播位置超出音频实际时长。");
    if (timelineStartMs >= duration) throw new AgentError("INVALID_INPUT", "新音乐的成片入点超出画面总时长。");
    const repeat = input.music.repeat ?? false;
    const availableSource = audioLength - sourceStartMs;
    const remainingTimeline = duration - timelineStartMs;
    const sourceDurationMs = input.music.sourceDurationMs ?? (repeat ? availableSource : Math.min(availableSource, remainingTimeline));
    if (sourceStartMs + sourceDurationMs > audioLength) throw new AgentError("INVALID_INPUT", "新音乐选区超出实际音频时长。");
    const playDurationMs = input.music.playDurationMs ?? (repeat ? remainingTimeline : Math.min(sourceDurationMs, remainingTimeline));
    music = {
      inputSlot: media.inputSlot,
      ...(input.music.candidateId ? { candidateId: input.music.candidateId } : {}),
      sourceStartMs,
      sourceDurationMs,
      timelineStartMs,
      playDurationMs,
      repeat,
      gain: input.music.gain ?? 0.2,
      fadeInMs: input.music.fadeInMs ?? 0,
      fadeOutMs: input.music.fadeOutMs ?? 0,
      duckUnderNarration: input.music.duckUnderNarration ?? false,
    };
    validateMusicTiming(music, duration);
  }
  const visualPatches = input.visualPatches
    ? compileEditVisualPatches(input.visualPatches, duration, ref => addMediaRevision(ref, ["image"]).inputSlot)
    : undefined;
  if (input.subtitles?.windows) validateSubtitleWindows(input.subtitles.windows, duration);
  if (input.dataCards) validateDataCardsTiming(input.dataCards, { durationMs: duration });
  if (nextInputs.length > 24) {
    throw new AgentError("INVALID_INPUT", "合并后的输入总数超过 24 个上限，请减少替换或音轨输入。");
  }
  // 独立上传成片默认开启音轨无损保护（兼容 AAC 全长原声走码流复制，不兼容时回退并在质检披露）。
  const audioProtection: MixedConcatAudioProtection | undefined =
    input.audioProtection === null ? undefined : (input.audioProtection ?? "copy_if_compatible");

  const title = formatDirectEditTitle(db, scope, input.workId, duration);
  const intent: ToolRenderProject = {
    workId: input.workId,
    title,
    scope: "对独立视频（无原始分镜工程）按选定时间段局部换画并保留原文件",
    purpose: "draft",
    ...(input.autoQc !== undefined ? { autoQc: input.autoQc } : {}),
    inputSources: nextInputs.filter(ref => ref.kind === "artifact_revision"),
    reviewInputs: [],
    operations: [{
      operationId: "patch",
      outputSlot: "video",
      inputs: nextInputs as [InputRef, ...InputRef[]],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        segmentIds,
        segments,
        ...(music ? { music } : {}),
        ...(input.audioMix ? { audioMix: input.audioMix } : {}),
        ...(input.subtitles ? { subtitles: input.subtitles } : {}),
        ...(input.dataCards ? { dataCards: input.dataCards } : {}),
        ...(visualPatches ? { visualPatches } : {}),
        ...(audioProtection ? { audioProtection } : {}),
      },
      target: {
        group: { mode: "create", key: "cut", title: "局部换画草稿", nextIntent: null },
        item: { mode: "create", key: "video", label: title, role: "video", required: false },
      },
    }],
  };
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}

/**
 * 基于已剪的 mixed_concat / timed_narrated_concat 受理版（或独立视频按时间段）做局部补丁：
 * 支持准确成片时点或指定镜号/segmentId 换画面（默认保留原声/旁白/配乐/字幕）、
 * 只换音乐或微调配乐、调原声/旁白增益、配置混音/字幕布局与数据字卡。
 * 严格校验归属/时长/越界，复用未变原素材，沿同一审阅事项续版不覆盖历史版本。
 */
export function patchEdit(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: Scope,
  input: Patch,
  patchReplacedSegmentIndices?: Set<number>,
  patchImplicitGainSegmentIndices?: Set<number>,
): ToolRenderProject {
  patchImplicitGainSegmentIndices?.clear();
  const hasChange = Boolean(
    input.pictureReplacements?.length
    || input.segmentTransforms?.length
    || input.music !== undefined
    || input.originalGain !== undefined
    || ("segmentGains" in input && input.segmentGains?.length)
    || ("narrationGain" in input && input.narrationGain !== undefined)
    || input.audioMix !== undefined
    || input.subtitles !== undefined
    || input.dataCards !== undefined
    || input.visualPatches !== undefined
    || input.audioProtection !== undefined
    || ("restoreRunId" in input && input.restoreRunId !== undefined),
  );
  if (!hasChange) {
    throw new AgentError("INVALID_INPUT", "请至少指定一项要调整的画面、画面变换、贴片、音乐、音量、混音、字幕、数据字卡或音轨保护。");
  }
  const hasRunTarget = ownDefined(input, "runId") !== undefined || ownDefined(input, "baseRevisionId") !== undefined;
  const hasStandaloneTarget = ownDefined(input, "sourceVideo") !== undefined || ownDefined(input, "workId") !== undefined;
  if (hasRunTarget === hasStandaloneTarget) {
    throw new AgentError("INVALID_INPUT", "局部修改请二选一：已有剪辑成片传 runId + baseRevisionId，上传的独立视频传 workId + sourceVideo。");
  }
  if ("sourceVideo" in input) {
    return standalonePatchEdit(db, blobs, scope, input, patchReplacedSegmentIndices, patchImplicitGainSegmentIndices);
  }
  if (hasStandaloneTarget) {
    throw new AgentError("INVALID_INPUT", "对独立视频局部换画须同时提供 workId 和 sourceVideo。");
  }
  const runInput: RunPatch = input;
  if (!runInput.runId || !runInput.baseRevisionId) {
    throw new AgentError("INVALID_INPUT", "请同时提供成片的 runId 与 baseRevisionId。");
  }
  if ((runInput.restoreRunId === undefined) !== (runInput.restoreRevisionId === undefined)) {
    throw new AgentError("INVALID_INPUT", "请成对指定要恢复的制作运行与修订版本。");
  }
  const load = (runId: string, revisionId: string) => {
    const frozen = frozenEdit(db, blobs, scope.ownerId, runId, revisionId);
    if (!frozen || frozen.scope.conversationId !== scope.conversationId) {
      throw new AgentError(
        "NOT_FOUND",
        "找不到这版剪辑的可局部修改原始时间线（若为独立上传视频或未走混剪工程的单条视频，没有原始分镜底稿，请改传 workId + sourceVideo 按选定 startMs+endMs 时间段替换画面）。",
      );
    }
    return frozen;
  };
  const base = load(input.runId, input.baseRevisionId);
  const source = input.restoreRunId ? load(input.restoreRunId, input.restoreRevisionId!) : base;
  if (source.run.work_id !== base.run.work_id || source.binding.groupId !== base.binding.groupId || source.binding.itemId !== base.binding.itemId) {
    throw new AgentError("INVALID_INPUT", "不能用其他作品或事项的版本覆盖当前剪辑。");
  }

  const { intent, slots: baseSlots, lengths: baseLengths } = remixIntentWithSlots(source, {
    commandId: "patch",
    expectedRevision: source.view.revision,
    baseRevisionId: source.view.base.revisionId,
    segments: source.view.segments.map(({ id, startMs, durationMs }) => ({ id, startMs, durationMs })) as RemixCommand["segments"],
    ...(input.originalGain !== undefined ? { originalGain: input.originalGain } : {}),
    ...(input.narrationGain !== undefined ? { narrationGain: input.narrationGain } : {}),
  });
  const op = intent.operations[0];
  op.operationId = "patch";
  bindEditBase(op, base, source);
  op.target = {
    group: { mode: "existing", groupId: base.binding.groupId },
    item: { mode: "existing", itemId: base.binding.itemId },
  };
  const params = op.parameters;
  if (params.assembly !== "mixed_concat") throw new Error("局部修改未生成原生 mixed_concat 时间线");

  const origSegments = params.segments.map(seg =>
    seg.kind === "video" && seg.pictureSource
      ? { ...seg, pictureSource: { ...seg.pictureSource } }
      : { ...seg },
  );
  const origSegmentIds = [...params.segmentIds];
  const findSegmentIndexById = (segmentId: string): number => {
    const exact = origSegmentIds.indexOf(segmentId);
    if (exact >= 0) return exact;
    // 仅在旧版省略自定义 segmentIds 时兼容历史默认标识（如 seg-1/seg-2）；有自定义 ID 时绝不模糊替代。
    if (!source.hasExplicitSegmentIds && source.legacySegmentIdsByIndex) {
      const matched: number[] = [];
      for (let i = 0; i < source.legacySegmentIdsByIndex.length; i += 1) {
        if (source.legacySegmentIdsByIndex[i]?.includes(segmentId)) matched.push(i);
      }
      if (matched.length === 1) return matched[0]!;
    }
    return -1;
  };

  // 先应用逐镜原声增益（在时间区间拆分之前生效，确保拆分后的同镜子段继承同一音量）。
  if (input.segmentGains?.length) {
    const touched = new Set<number>();
    for (const entry of input.segmentGains) {
      if ((entry.shotIndex !== undefined) === (entry.segmentId !== undefined)) {
        throw new AgentError("INVALID_INPUT", "逐镜调音量请二选一指定 shotIndex（镜号）或 segmentId（镜头编号）。");
      }
      const idx = entry.shotIndex !== undefined
        ? entry.shotIndex - 1
        : findSegmentIndexById(entry.segmentId!);
      if (idx < 0 || idx >= origSegments.length) {
        throw new AgentError("INVALID_INPUT", "指定的镜头不在当前成片时间线内。");
      }
      if (touched.has(idx)) {
        throw new AgentError("INVALID_INPUT", "同一镜头不能重复指定原声音量。");
      }
      touched.add(idx);
      const targetSeg = origSegments[idx]!;
      if (targetSeg.kind !== "video") {
        throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 镜是静帧图片，没有原声可调。`);
      }
      targetSeg.originalGain = entry.gain;
    }
  }

  // 计算每镜在成片时间轴上的起止坐标。
  const segBounds: { startMs: number; endMs: number }[] = [];
  let totalDurationMs = 0;
  for (const seg of origSegments) {
    segBounds.push({ startMs: totalDurationMs, endMs: totalDurationMs + seg.durationMs });
    totalDurationMs += seg.durationMs;
  }

  // 输入槽重映射器：按需复用未变原素材，紧缩掉不再使用的旧槽位，避免输入数膨胀或残留旧曲署名。
  const nextInputs: InputRef[] = [];
  const nextSlotKinds = new Map<number, "video" | "image" | "audio">();
  const nextSlotBlobs = new Map<number, string>();
  const oldToNewSlot = new Map<number, number>();

  const reuseOldSlot = (oldSlot: number, kind: "video" | "image" | "audio"): number => {
    const existing = oldToNewSlot.get(oldSlot);
    if (existing !== undefined) {
      if (nextSlotKinds.get(existing) !== kind) {
        throw new AgentError("INVALID_INPUT", "输入槽位媒体类型冲突。");
      }
      return existing;
    }
    const ref = op.inputs[oldSlot];
    const blobId = baseSlots.get(oldSlot);
    if (!ref || !blobId) throw new AgentError("INVALID_INPUT", "原时间线素材槽位缺失。");
    const newSlot = nextInputs.push(ref) - 1;
    oldToNewSlot.set(oldSlot, newSlot);
    nextSlotKinds.set(newSlot, kind);
    nextSlotBlobs.set(newSlot, blobId);
    return newSlot;
  };

  const addMediaRevision = (
    ref: RevisionRef,
    allowedKinds: readonly ("video" | "image" | "audio")[],
  ): { inputSlot: number; kind: "video" | "image" | "audio"; durationMs: number | null; blobId: string } => {
    const { artifact, row, content } = scopedRevision(db, scope, ref);
    if (content.format !== "media") {
      throw new AgentError("INVALID_INPUT", "替换素材必须是本会话中的媒体修订。");
    }
    let kind: "video" | "image" | "audio";
    if (ALLOWED_VIDEO_MIMES.has(content.mimeType)) kind = "video";
    else if (ALLOWED_IMAGE_MIMES.has(content.mimeType)) kind = "image";
    else if (ALLOWED_AUDIO_MIMES.has(content.mimeType)) kind = "audio";
    else throw new AgentError("INVALID_INPUT", `不支持的替换媒体格式：${content.mimeType}。`);
    if (!allowedKinds.includes(kind)) {
      const expected = allowedKinds.includes("audio") ? "音频（MP3/WAV）" : "视频或图片";
      throw new AgentError("INVALID_INPUT", `请选择本会话中的${expected}修订。`);
    }
    const blob = resolveVerifiedMediaBlob(
      db,
      blobs,
      { ...scope, workId: source.run.work_id },
      content.blobId,
      { artifact, row },
      "替换素材不属于当前会话。",
    );
    const durationMs = content.durationMs ?? blob.duration_ms;
    if ((kind === "video" || kind === "audio") && (durationMs === null || durationMs <= 0)) {
      throw new AgentError("INVALID_INPUT", kind === "audio" ? "无法核对替换音乐的实际时长。" : "无法核对替换视频的实际时长。");
    }
    const existingIdx = nextInputs.findIndex(
      (entry, idx) => entry.kind === "artifact_revision" && entry.revisionId === row.id && nextSlotKinds.get(idx) === kind,
    );
    const inputSlot = existingIdx >= 0
      ? existingIdx
      : nextInputs.push({ kind: "artifact_revision", artifactId: ref.artifactId, revisionId: ref.revisionId, digest: row.digest }) - 1;
    nextSlotKinds.set(inputSlot, kind);
    nextSlotBlobs.set(inputSlot, blob.id);
    return { inputSlot, kind, durationMs, blobId: blob.id };
  };

  // 解析并校验所有换画面请求（支持精确成片区间 startMs/endMs、镜号 shotIndex、镜头编号 segmentId）。
  const resolveTargetRange = (
    item: { startMs?: number; endMs?: number; shotIndex?: number; segmentId?: string },
    label: string,
  ): { targetStartMs: number; targetEndMs: number } => {
    const hasRange = item.startMs !== undefined || item.endMs !== undefined;
    const hasShot = item.shotIndex !== undefined;
    const hasSegId = item.segmentId !== undefined;
    const selectorCount = Number(hasRange) + Number(hasShot) + Number(hasSegId);
    if (selectorCount !== 1) {
      throw new AgentError("INVALID_INPUT", `${label}须准确指定 startMs+endMs、shotIndex 或 segmentId 其中之一。`);
    }
    if (hasRange) {
      if (item.startMs === undefined || item.endMs === undefined) {
        throw new AgentError("INVALID_INPUT", `${label}必须同时给出 startMs 与 endMs。`);
      }
      if (item.startMs < 0 || item.startMs >= item.endMs || item.endMs > totalDurationMs) {
        throw new AgentError("INVALID_INPUT", `${label}区间（${item.startMs}–${item.endMs} ms）超出成片总时长 ${totalDurationMs} ms。`);
      }
      return { targetStartMs: item.startMs, targetEndMs: item.endMs };
    }
    if (hasShot) {
      const segIdx = item.shotIndex! - 1;
      const bound = segBounds[segIdx];
      if (!bound) {
        throw new AgentError("INVALID_INPUT", `${label}指定的第 ${item.shotIndex} 镜超出当前镜头数（共 ${origSegments.length} 镜）。`);
      }
      return { targetStartMs: bound.startMs, targetEndMs: bound.endMs };
    }
    const segIdx = findSegmentIndexById(item.segmentId!);
    const bound = segIdx >= 0 ? segBounds[segIdx] : undefined;
    if (!bound) {
      throw new AgentError("INVALID_INPUT", `${label}指定的镜头编号「${item.segmentId}」不在当前时间线内。`);
    }
    return { targetStartMs: bound.startMs, targetEndMs: bound.endMs };
  };

  type ResolvedReplacement = {
    index: number;
    targetStartMs: number;
    targetEndMs: number;
    mediaKind: "video" | "image";
    inputSlot: number;
    sourceStartMs: number;
    preserveOriginalAudio: boolean;
    replacementGain?: number;
    fitMode?: NonNullable<Patch["pictureReplacements"]>[number]["fitMode"];
    framing?: NonNullable<Patch["pictureReplacements"]>[number]["framing"];
    kenBurns?: NonNullable<Patch["pictureReplacements"]>[number]["kenBurns"];
    timeAnchors?: VisualTimeAnchors;
    flipHorizontal?: boolean;
  };
  const replacements: ResolvedReplacement[] = [];
  const targetFps = params.fps ?? 24;
  for (const [idx, item] of (input.pictureReplacements ?? []).entries()) {
    const label = `第 ${idx + 1} 项换画面`;
    const { targetStartMs, targetEndMs } = resolveTargetRange(item, label);
    const preserveOriginalAudio = item.preserveOriginalAudio ?? true;
    if (preserveOriginalAudio && item.replacementGain !== undefined) {
      throw new AgentError(
        "INVALID_INPUT",
        `${label}在保留原声时不能设置 replacementGain；若需改用替换素材原声，请设 preserveOriginalAudio=false。`,
      );
    }
    const media = addMediaRevision(item.source, ["video", "image"]);
    const spanMs = targetEndMs - targetStartMs;
    const sourceStartMs = item.sourceStartMs ?? 0;
    if (media.kind === "video") {
      if (item.kenBurns !== undefined) {
        throw new AgentError("INVALID_INPUT", `${label}是视频素材，不支持静帧运动（kenBurns）。`);
      }
      if (item.framing !== undefined && !isFramingPreset(item.framing)) {
        throw new AgentError("INVALID_INPUT", "视频构图预设不受支持。");
      }
      if (sourceStartMs < 0) {
        throw new AgentError("INVALID_INPUT", `${label}替换视频起点无效。`);
      }
      if (item.timeAnchors) {
        validateTimeAnchors(item.timeAnchors, spanMs, targetFps, {
          sourceAvailableMs: Math.max(0, media.durationMs! - sourceStartMs),
          label,
        });
        if (!preserveOriginalAudio && sourceStartMs + spanMs > media.durationMs!) {
          throw new AgentError("INVALID_INPUT", `${label}替换视频从 ${sourceStartMs} ms 起需要 ${spanMs} ms，超出可用时长 ${media.durationMs} ms。`);
        }
      } else if (sourceStartMs + spanMs > media.durationMs!) {
        throw new AgentError(
          "INVALID_INPUT",
          `${label}替换视频从 ${sourceStartMs} ms 起需要 ${spanMs} ms，超出可用时长 ${media.durationMs} ms。`,
        );
      }
    } else {
      if (sourceStartMs !== 0) {
        throw new AgentError("INVALID_INPUT", `${label}是图片素材，sourceStartMs 必须为 0 或省略。`);
      }
      if (item.framing !== undefined) {
        throw new AgentError("INVALID_INPUT", `${label}是图片素材，不支持视频构图预设（framing）。`);
      }
      if (item.timeAnchors !== undefined) {
        throw new AgentError("INVALID_INPUT", `${label}是图片素材，不支持分段重定时（timeAnchors）。`);
      }
      if (item.replacementGain !== undefined) {
        throw new AgentError("INVALID_INPUT", `${label}是图片素材，没有原声音量可设置。`);
      }
    }
    replacements.push({
      index: idx,
      targetStartMs,
      targetEndMs,
      mediaKind: media.kind as "video" | "image",
      inputSlot: media.inputSlot,
      sourceStartMs,
      preserveOriginalAudio,
      ...(item.replacementGain !== undefined ? { replacementGain: item.replacementGain } : {}),
      ...(item.fitMode !== undefined ? { fitMode: item.fitMode } : {}),
      ...(item.framing !== undefined ? { framing: item.framing } : {}),
      ...(item.kenBurns !== undefined ? { kenBurns: item.kenBurns } : {}),
      ...(item.timeAnchors !== undefined ? { timeAnchors: item.timeAnchors } : {}),
      ...(item.flipHorizontal ? { flipHorizontal: true } : {}),
    });
  }

  replacements.sort((a, b) => a.targetStartMs - b.targetStartMs);
  for (let i = 1; i < replacements.length; i++) {
    if (replacements[i]!.targetStartMs < replacements[i - 1]!.targetEndMs) {
      throw new AgentError("INVALID_INPUT", "多个换画面目标区间存在重叠，请使用互不重叠的时间区间或镜头。");
    }
  }

  // 解析并校验所有镜头级画面变换（分段重定时 / 水平镜像 / 画幅适配 / 构图预设，不更换素材）。
  type ResolvedTransform = {
    index: number;
    targetStartMs: number;
    targetEndMs: number;
    timeAnchors?: VisualTimeAnchors | null;
    flipHorizontal?: boolean;
    fitMode?: EditSegmentTransform["fitMode"];
    framing?: EditSegmentTransform["framing"];
  };
  const transforms: ResolvedTransform[] = [];
  for (const [idx, item] of (input.segmentTransforms ?? []).entries()) {
    const label = `第 ${idx + 1} 项画面变换`;
    if (!hasTransformPayload(item)) {
      throw new AgentError("INVALID_INPUT", `${label}至少须指定 timeAnchors、flipHorizontal、fitMode 或 framing 之一。`);
    }
    const { targetStartMs, targetEndMs } = resolveTargetRange(item, label);
    if (item.framing !== undefined && item.framing !== null && !isFramingPreset(item.framing)) {
      throw new AgentError("INVALID_INPUT", "视频构图预设不受支持。");
    }
    if (item.timeAnchors) {
      validateTimeAnchors(item.timeAnchors, targetEndMs - targetStartMs, targetFps, { label });
    }
    transforms.push({
      index: idx,
      targetStartMs,
      targetEndMs,
      ...(item.timeAnchors !== undefined ? { timeAnchors: item.timeAnchors } : {}),
      ...(item.flipHorizontal !== undefined ? { flipHorizontal: item.flipHorizontal } : {}),
      ...(item.fitMode !== undefined ? { fitMode: item.fitMode } : {}),
      ...(item.framing !== undefined ? { framing: item.framing } : {}),
    });
  }
  transforms.sort((a, b) => a.targetStartMs - b.targetStartMs);
  for (let i = 1; i < transforms.length; i++) {
    if (transforms[i]!.targetStartMs < transforms[i - 1]!.targetEndMs) {
      throw new AgentError("INVALID_INPUT", "多个画面变换目标区间存在重叠，请使用互不重叠的时间区间或镜头。");
    }
  }
  for (const tr of transforms) {
    if (replacements.some(rep => rep.targetStartMs < tr.targetEndMs && rep.targetEndMs > tr.targetStartMs)) {
      throw new AgentError("INVALID_INPUT", "同一区间不能同时指定 pictureReplacements 与 segmentTransforms；替换画面请直接在替换项上填写 timeAnchors 或 flipHorizontal。");
    }
  }

  // 按换画面及画面变换边界切分原始时间线并拼装新物理段。
  const cuts: EditCut[] = [];
  // 始终清空并追踪替镜与隐式增益段，确保复用 Set 不残留脏索引且无论是否传出第 6 参都不将隐式段与显式段合并。
  patchReplacedSegmentIndices?.clear();
  const implicitGainIndices = patchImplicitGainSegmentIndices ?? new Set<number>();
  implicitGainIndices.clear();
  for (const [segIdx, seg] of origSegments.entries()) {
    const segBound = segBounds[segIdx]!;
    const overlappingReps = replacements.filter(
      rep => rep.targetStartMs < segBound.endMs && rep.targetEndMs > segBound.startMs,
    );
    const overlappingTrs = transforms.filter(
      tr => tr.targetStartMs < segBound.endMs && tr.targetEndMs > segBound.startMs,
    );
    const points = new Set<number>([segBound.startMs, segBound.endMs]);
    for (const rep of overlappingReps) {
      points.add(Math.max(segBound.startMs, rep.targetStartMs));
      points.add(Math.min(segBound.endMs, rep.targetEndMs));
    }
    for (const tr of overlappingTrs) {
      points.add(Math.max(segBound.startMs, tr.targetStartMs));
      points.add(Math.min(segBound.endMs, tr.targetEndMs));
    }
    const sortedPoints = [...points].sort((a, b) => a - b);
    // 整段未拆分时保留原 segmentId（保持自定义标识与既有 segmentId 锁点稳定），拆分出多子段时生成唯一子标识。
    const keepWholeSegmentId = sortedPoints.length === 2;
    for (let p = 0; p < sortedPoints.length - 1; p++) {
      const pieceStart = sortedPoints[p]!;
      const pieceEnd = sortedPoints[p + 1]!;
      const pieceDuration = pieceEnd - pieceStart;
      if (pieceDuration <= 0) continue;
      const shift = pieceStart - segBound.startMs;
      const rep = overlappingReps.find(item => item.targetStartMs <= pieceStart && item.targetEndMs >= pieceEnd);
      const tr = overlappingTrs.find(item => item.targetStartMs <= pieceStart && item.targetEndMs >= pieceEnd);

      if (!rep) {
        const sourceId = origSegmentIds[segIdx]!;
        if (keepWholeSegmentId && !tr) {
          cuts.push({
            sourceId, key: sourceId,
            segment: {
              ...seg, inputSlot: reuseOldSlot(seg.inputSlot, seg.kind),
              ...(seg.kind === "video" && seg.pictureSource
                ? { pictureSource: { ...seg.pictureSource, inputSlot: reuseOldSlot(seg.pictureSource.inputSlot, "video") } }
                : {}),
            },
          });
          continue;
        }
        if (seg.kind === "video") {
          const nextAudioStart = seg.startMs + shift;
          const basePicOldSlot = seg.pictureSource ? seg.pictureSource.inputSlot : seg.inputSlot;
          const basePicStart = seg.pictureSource ? seg.pictureSource.startMs : seg.startMs;
          let nextPicStart = basePicStart + shift;
          let nextAnchors: VisualTimeAnchors | undefined;
          let needsPicSource = Boolean(seg.pictureSource);

          if (tr && tr.timeAnchors !== undefined) {
            if (tr.timeAnchors === null) {
              nextAnchors = undefined;
            } else {
              const trShift = pieceStart - tr.targetStartMs;
              const sliced = sliceTimeAnchors(tr.timeAnchors, trShift, trShift + pieceDuration, basePicStart + shift);
              nextPicStart = sliced.sourceStartMs;
              nextAnchors = sliced.timeAnchors;
              if (nextPicStart !== nextAudioStart) needsPicSource = true;
              const picAvailable = baseLengths.get(basePicOldSlot);
              if (picAvailable !== null && picAvailable !== undefined && nextAnchors) {
                validateTimeAnchors(nextAnchors, pieceDuration, targetFps, {
                  sourceAvailableMs: Math.max(0, picAvailable - nextPicStart),
                  label: `第 ${tr.index + 1} 项画面变换`,
                });
              }
            }
          } else if (keepWholeSegmentId) {
            nextAnchors = seg.timeAnchors;
          } else if (seg.timeAnchors) {
            const sliced = sliceTimeAnchors(seg.timeAnchors, shift, shift + pieceDuration, basePicStart);
            nextPicStart = sliced.sourceStartMs;
            nextAnchors = sliced.timeAnchors;
            if (nextPicStart !== nextAudioStart) needsPicSource = true;
          }

          const nextFlip = tr?.flipHorizontal !== undefined ? tr.flipHorizontal : seg.flipHorizontal;
          const nextFit = tr?.fitMode ?? seg.fitMode;
          const nextFraming = tr?.framing === null ? undefined : (tr?.framing ?? seg.framing);
          const segment: Extract<MixedConcatSegments[number], { kind: "video" }> = {
            ...seg,
            inputSlot: reuseOldSlot(seg.inputSlot, "video"),
            startMs: nextAudioStart,
            durationMs: pieceDuration,
            ...(needsPicSource
              ? { pictureSource: { inputSlot: reuseOldSlot(basePicOldSlot, "video"), startMs: nextPicStart } }
              : {}),
          };
          if (!needsPicSource) delete segment.pictureSource;
          if (nextAnchors) segment.timeAnchors = nextAnchors;
          else delete segment.timeAnchors;
          if (nextFlip) segment.flipHorizontal = true;
          else delete segment.flipHorizontal;
          if (nextFit) segment.fitMode = nextFit;
          else delete segment.fitMode;
          if (nextFraming) segment.framing = nextFraming;
          else delete segment.framing;
          cuts.push({
            sourceId,
            key: keepWholeSegmentId
              ? origSegmentIds[segIdx]!
              : `p-${digestOf([origSegmentIds[segIdx], pieceStart, pieceEnd, tr ? "tr" : "keep", ...(nextFlip ? ["flip"] : []), ...(nextAnchors ? [nextAnchors] : [])]).slice(0, 20)}`,
            segment,
          });
        } else {
          if (tr?.timeAnchors) {
            throw new AgentError("INVALID_INPUT", `第 ${tr.index + 1} 项画面变换指向静帧图片，不支持分段重定时（timeAnchors）。`);
          }
          if (tr?.framing) {
            throw new AgentError("INVALID_INPUT", `第 ${tr.index + 1} 项画面变换指向静帧图片，不支持视频构图预设（framing）。`);
          }
          const nextFlip = tr?.flipHorizontal !== undefined ? tr.flipHorizontal : seg.flipHorizontal;
          const nextFit = tr?.fitMode ?? seg.fitMode;
          const segment: Extract<MixedConcatSegments[number], { kind: "image" }> = {
            ...seg,
            inputSlot: reuseOldSlot(seg.inputSlot, "image"),
            durationMs: pieceDuration,
          };
          if (nextFlip) segment.flipHorizontal = true;
          else delete segment.flipHorizontal;
          if (nextFit) segment.fitMode = nextFit;
          else delete segment.fitMode;
          cuts.push({
            sourceId,
            key: keepWholeSegmentId
              ? origSegmentIds[segIdx]!
              : `p-${digestOf([origSegmentIds[segIdx], pieceStart, pieceEnd, tr ? "tr" : "keep", ...(nextFlip ? ["flip"] : [])]).slice(0, 20)}`,
            segment,
          });
        }
        continue;
      }

      const repShift = pieceStart - rep.targetStartMs;
      if (rep.mediaKind === "video") {
        patchReplacedSegmentIndices?.add(cuts.length);
        const slicedRep = rep.timeAnchors
          ? sliceTimeAnchors(rep.timeAnchors, repShift, repShift + pieceDuration, rep.sourceStartMs)
          : { sourceStartMs: rep.sourceStartMs + repShift };
        if (seg.kind === "video" && rep.preserveOriginalAudio) {
          const segment: Extract<MixedConcatSegments[number], { kind: "video" }> = {
            kind: "video",
            inputSlot: reuseOldSlot(seg.inputSlot, "video"),
            startMs: seg.startMs + shift,
            durationMs: pieceDuration,
            originalGain: seg.originalGain ?? 1,
            pictureSource: {
              inputSlot: rep.inputSlot,
              startMs: slicedRep.sourceStartMs,
            },
            ...((rep.fitMode ?? seg.fitMode) ? { fitMode: rep.fitMode ?? seg.fitMode } : {}),
            ...(rep.framing ? { framing: rep.framing } : {}),
            ...(rep.flipHorizontal ? { flipHorizontal: true } : {}),
            ...(slicedRep.timeAnchors ? { timeAnchors: slicedRep.timeAnchors } : {}),
          };
          cuts.push({
            key: keepWholeSegmentId
              ? origSegmentIds[segIdx]!
              : `p-${digestOf([origSegmentIds[segIdx], pieceStart, pieceEnd, "pic", rep.inputSlot, slicedRep.sourceStartMs, ...(rep.flipHorizontal ? ["flip"] : []), ...(slicedRep.timeAnchors ? [slicedRep.timeAnchors] : [])]).slice(0, 20)}`,
            segment,
          });
        } else {
          const { gain: nextGain, implicit } = resolveReplacementVideoAudioGain({
            preserveOriginalAudio: rep.preserveOriginalAudio,
            replacementGain: rep.replacementGain,
          });
          if (implicit) implicitGainIndices.add(cuts.length);
          const needsPicSource = slicedRep.sourceStartMs !== rep.sourceStartMs + repShift;
          const segment: Extract<MixedConcatSegments[number], { kind: "video" }> = {
            kind: "video",
            inputSlot: rep.inputSlot,
            startMs: rep.sourceStartMs + repShift,
            durationMs: pieceDuration,
            originalGain: nextGain,
            ...(needsPicSource ? { pictureSource: { inputSlot: rep.inputSlot, startMs: slicedRep.sourceStartMs } } : {}),
            ...((rep.fitMode ?? seg.fitMode) ? { fitMode: rep.fitMode ?? seg.fitMode } : {}),
            ...(rep.framing ? { framing: rep.framing } : {}),
            ...(rep.flipHorizontal ? { flipHorizontal: true } : {}),
            ...(slicedRep.timeAnchors ? { timeAnchors: slicedRep.timeAnchors } : {}),
          };
          cuts.push({
            key: keepWholeSegmentId
              ? origSegmentIds[segIdx]!
              : `p-${digestOf([origSegmentIds[segIdx], pieceStart, pieceEnd, "full", rep.inputSlot, slicedRep.sourceStartMs, nextGain, ...(rep.flipHorizontal ? ["flip"] : []), ...(slicedRep.timeAnchors ? [slicedRep.timeAnchors] : [])]).slice(0, 20)}`,
            segment,
          });
        }
      } else {
        // 图片替换：有声原片且要求保留原声时，明确拒绝而不是悄悄丢失原声。
        if (seg.kind === "video" && (seg.originalGain ?? 1) > 0 && rep.preserveOriginalAudio) {
          throw new AgentError(
            "INVALID_INPUT",
            `第 ${rep.index + 1} 项目标区间保留了视频原声，暂不支持直接用静帧图片覆盖有声段；请换用视频素材，或显式设 preserveOriginalAudio=false。`,
          );
        }
        const segment: Extract<MixedConcatSegments[number], { kind: "image" }> = {
          kind: "image",
          inputSlot: rep.inputSlot,
          durationMs: pieceDuration,
          ...((rep.fitMode ?? seg.fitMode) ? { fitMode: rep.fitMode ?? seg.fitMode } : {}),
          ...(rep.kenBurns ? { kenBurns: rep.kenBurns } : {}),
          ...(rep.flipHorizontal ? { flipHorizontal: true } : {}),
        };
        cuts.push({
          key: keepWholeSegmentId
            ? origSegmentIds[segIdx]!
            : `p-${digestOf([origSegmentIds[segIdx], pieceStart, pieceEnd, "img", rep.inputSlot, ...(rep.flipHorizontal ? ["flip"] : [])]).slice(0, 20)}`,
          segment,
        });
      }
    }
  }

  const { segments, segmentIds, duration, sourceIds } = assemble(nextInputs, cuts, patchReplacedSegmentIndices, implicitGainIndices);
  const excludedParentSegmentIndices = readSkippedImplicitLipSegmentIndices(db, source.run.id);
  const lipSync = projectLipSync(params, sourceIds, excludedParentSegmentIndices ? { excludedParentSegmentIndices } : undefined);
  if (lipSync !== undefined) params.lipSync = lipSync;

  // 独立旁白原样保留（仅重映射槽位与可选音量）。
  if (params.narration) {
    params.narration = {
      ...params.narration,
      inputSlot: reuseOldSlot(params.narration.inputSlot, "audio"),
    };
  }

  // 配乐处理：未传则原样保留，传 null 移除，传对象则替换新曲或微调原曲。
  if (input.music === null) {
    delete params.music;
  } else if (input.music === undefined) {
    if (params.music) {
      params.music = {
        ...params.music,
        inputSlot: reuseOldSlot(params.music.inputSlot, "audio"),
      };
    }
  } else {
    const patchMusic = input.music;
    if (patchMusic.source) {
      const media = addMediaRevision(patchMusic.source, ["audio"]);
      const audioLength = media.durationMs!;
      const sourceStartMs = patchMusic.sourceStartMs ?? 0;
      const timelineStartMs = patchMusic.timelineStartMs ?? 0;
      if (sourceStartMs >= audioLength) {
        throw new AgentError("INVALID_INPUT", "新音乐的起播位置超出音频实际时长。");
      }
      if (timelineStartMs >= duration) {
        throw new AgentError("INVALID_INPUT", "新音乐的成片入点超出画面总时长。");
      }
      const repeat = patchMusic.repeat ?? false;
      const availableSource = audioLength - sourceStartMs;
      const remainingTimeline = duration - timelineStartMs;
      const sourceDurationMs = patchMusic.sourceDurationMs
        ?? (repeat ? availableSource : Math.min(availableSource, remainingTimeline));
      if (sourceStartMs + sourceDurationMs > audioLength) {
        throw new AgentError("INVALID_INPUT", "新音乐选区超出实际音频时长。");
      }
      const playDurationMs = patchMusic.playDurationMs
        ?? (repeat ? remainingTimeline : Math.min(sourceDurationMs, remainingTimeline));
      const nextMusic: MixedConcatMusic = {
        inputSlot: media.inputSlot,
        ...(patchMusic.candidateId ? { candidateId: patchMusic.candidateId } : {}),
        sourceStartMs,
        sourceDurationMs,
        timelineStartMs,
        playDurationMs,
        repeat,
        gain: patchMusic.gain ?? params.music?.gain ?? 0.2,
        fadeInMs: patchMusic.fadeInMs ?? 0,
        fadeOutMs: patchMusic.fadeOutMs ?? 0,
        duckUnderNarration: patchMusic.duckUnderNarration ?? Boolean(params.narration && params.narration.gain > 0),
      };
      validateMusicTiming(nextMusic, duration);
      params.music = nextMusic;
    } else {
      if (!params.music) {
        throw new AgentError("INVALID_INPUT", "这版成片没有可调整的配乐，请先提供新音乐修订。");
      }
      const oldSlot = params.music.inputSlot;
      const oldLength = baseLengths.get(oldSlot);
      if (oldLength === null || oldLength === undefined) {
        throw new AgentError("INVALID_INPUT", "无法核对原配乐的实际时长。");
      }
      const timingChanged =
        patchMusic.sourceStartMs !== undefined
        || patchMusic.sourceDurationMs !== undefined
        || patchMusic.timelineStartMs !== undefined
        || patchMusic.playDurationMs !== undefined
        || patchMusic.repeat !== undefined;
      const nextMusic: MixedConcatMusic = {
        ...params.music,
        inputSlot: reuseOldSlot(oldSlot, "audio"),
        ...(patchMusic.candidateId !== undefined ? { candidateId: patchMusic.candidateId } : {}),
        ...(patchMusic.sourceStartMs !== undefined ? { sourceStartMs: patchMusic.sourceStartMs } : {}),
        ...(patchMusic.sourceDurationMs !== undefined ? { sourceDurationMs: patchMusic.sourceDurationMs } : {}),
        ...(patchMusic.timelineStartMs !== undefined ? { timelineStartMs: patchMusic.timelineStartMs } : {}),
        ...(patchMusic.playDurationMs !== undefined ? { playDurationMs: patchMusic.playDurationMs } : {}),
        ...(patchMusic.repeat !== undefined ? { repeat: patchMusic.repeat } : {}),
        ...(patchMusic.gain !== undefined ? { gain: patchMusic.gain } : {}),
        ...(patchMusic.fadeInMs !== undefined ? { fadeInMs: patchMusic.fadeInMs } : {}),
        ...(patchMusic.fadeOutMs !== undefined ? { fadeOutMs: patchMusic.fadeOutMs } : {}),
        ...(patchMusic.duckUnderNarration !== undefined ? { duckUnderNarration: patchMusic.duckUnderNarration } : {}),
      };
      if (timingChanged) delete nextMusic.windows;
      if (nextMusic.sourceStartMs + nextMusic.sourceDurationMs > oldLength) {
        throw new AgentError("INVALID_INPUT", "调整后的配乐选区超出实际音频时长。");
      }
      validateMusicTiming(nextMusic, duration);
      params.music = nextMusic;
    }
  }

  // 混音参数处理。
  if (input.audioMix === null) {
    delete params.audioMix;
  } else if (input.audioMix !== undefined) {
    params.audioMix = { ...params.audioMix, ...input.audioMix };
  }

  // 字幕处理：默认保留原版字幕；如显式替换了唯一原声轨导致某字幕轨失去音源，则自动剔除失效轨。
  if (input.subtitles === null) {
    delete params.subtitles;
  } else if (input.subtitles !== undefined) {
    if (input.subtitles.windows) {
      validateSubtitleWindows(input.subtitles.windows, duration, params.fps);
    }
    params.subtitles = input.subtitles;
  } else if (params.subtitles) {
    const { track, otherTracks = [], windows, ...settings } = params.subtitles;
    const retainedBlobs = new Set<string>();
    for (const seg of segments) {
      if (seg.kind === "video") {
        const b = nextSlotBlobs.get(seg.inputSlot);
        if (b) retainedBlobs.add(b);
      }
    }
    if (params.narration) {
      const b = nextSlotBlobs.get(params.narration.inputSlot);
      if (b) retainedBlobs.add(b);
    }
    const [first, ...others] = [track, ...otherTracks].filter(ref => {
      const { sourceBlob } = resolvedSubtitle(db, scope, source.run.work_id, { track: ref, mode: settings.mode }, { allowUnapprovedHeadDraft: true });
      return retainedBlobs.has(sourceBlob);
    });
    if (first) {
      params.subtitles = {
        ...settings, track: first,
        ...(others.length ? { otherTracks: others as [RevisionRef, ...RevisionRef[]] } : {}),
        ...(windows ? { windows } : {}),
      };
    } else {
      delete params.subtitles;
    }
  }

  if (input.dataCards === null) {
    delete params.dataCards;
  } else if (input.dataCards !== undefined) {
    const cards = updateById(params.dataCards, input.dataCards, card => card);
    validateDataCardsTiming(cards, { durationMs: duration, ...(params.fps !== undefined ? { fps: params.fps } : {}) });
    params.dataCards = cards;
  }

  if (input.visualPatches === null) {
    delete params.visualPatches;
  } else {
    if (params.visualPatches?.some(p => p.trackRegion) && sourceIds.includes(null)) {
      let endMs = 0;
      const kept = segments.flatMap((seg, i) => {
        const startMs = endMs;
        endMs += seg.durationMs;
        return sourceIds[i] === null ? [] : [{ startMs, endMs, offset: startMs }];
      });
      const projected = projectEditPatches(params.visualPatches, kept, params.fps ?? 24, duration);
      if (projected) params.visualPatches = projected;
      else delete params.visualPatches;
    }
    const reusePatch = (patch: MixedConcatVisualPatch) =>
      patch.kind === "image_patch" && patch.inputSlot !== undefined
        ? { ...patch, inputSlot: reuseOldSlot(patch.inputSlot, "image") }
        : patch;
    if (input.visualPatches) {
      const edits = compileEditVisualPatches(
        input.visualPatches, duration, ref => addMediaRevision(ref, ["image"]).inputSlot,
        params.width !== undefined && params.height !== undefined ? { width: params.width, height: params.height } : undefined,
      );
      // 兼容旧工具无 ID 的整轨替换。具名修改只覆盖对应贴片，保留其余图层与顺序。
      params.visualPatches = edits.some(p => p.id) ? updateById(params.visualPatches, edits, reusePatch) : edits;
      validateVisualPatches(params.visualPatches, params.width ?? 640, params.height ?? 360, duration);
    } else if (params.visualPatches) {
      params.visualPatches = params.visualPatches.map(reusePatch) as MixedConcatVisualPatches;
    }
  }

  // 音轨保护策略处理：支持显式覆盖或 null 清空。
  if (input.audioProtection === null) {
    delete params.audioProtection;
  } else if (input.audioProtection !== undefined) {
    params.audioProtection = input.audioProtection;
  }

  if (nextInputs.length > 24) {
    throw new AgentError("INVALID_INPUT", "合并后的输入总数超过 24 个上限，请减少替换或音轨输入。");
  }
  op.inputs = nextInputs;
  intent.inputSources = nextInputs.filter(ref => ref.kind === "artifact_revision");
  intent.scope = "局部调整已剪成片的画面、音乐或后期参数";
  op.parameters = { ...params, segments, segmentIds };
  if (input.autoQc !== undefined) intent.autoQc = input.autoQc;
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}
