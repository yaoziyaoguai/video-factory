import type { EditJob, EditSource, InputRef, RemixCommand, MixedConcatSegments, RevisionRef, ToolEditVideo, ToolRenderProject } from "../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "./db.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { AgentError } from "./errors.js";
import { frozenEdit, remixIntent } from "./remix.js";
import { recutMusic } from "./music-timeline.js";
import { resolvedSubtitle, scopedRevision, validateSubtitleCommand } from "./subtitle-service.js";
import { digestOf } from "./util.js";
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

export function videoSource(db: AgentDatabase, blobs: ProductionBlobs, scope: Scope, ref: RevisionRef): EditSource {
  const { artifact, content } = scopedRevision(db, scope, ref);
  if (content.format !== "media" || !content.mimeType.startsWith("video/") || content.durationMs === null)
    throw new AgentError("INVALID_INPUT", "请选择这段对话中的视频原件。");
  const blob = blobs.get(scope.ownerId, content.blobId);
  return { ref, name: artifact.title, digest: blob.digest, blobId: blob.id,
    previewBlobId: content.upload?.previewBlobId ?? blob.id, durationMs: content.durationMs,
    hasAudio: content.upload?.hasAudio === true };
}

function effectivePicture(segment: Extract<MixedConcatSegments[number], { kind: "video" }>) {
  return segment.pictureSource
    ? { inputSlot: segment.pictureSource.inputSlot, startMs: segment.pictureSource.startMs }
    : { inputSlot: segment.inputSlot, startMs: segment.startMs };
}

function assemble(inputs: InputRef[], cuts: { key: string; segment: MixedConcatSegments[number] }[]) {
  const merged: typeof cuts = [];
  for (const cut of cuts) {
    const current = cut.segment, previous = merged.at(-1)?.segment;
    // 物理段仅在音频、画面双连续且同增益、同画幅适配、同构图时合并。
    if (current.kind === "video" && previous?.kind === "video" && current.inputSlot === previous.inputSlot
      && previous.startMs + previous.durationMs === current.startMs && previous.originalGain === current.originalGain
      && previous.fitMode === current.fitMode && previous.framing === current.framing) {
      const prevPic = effectivePicture(previous), curPic = effectivePicture(current);
      if (prevPic.inputSlot === curPic.inputSlot && prevPic.startMs + previous.durationMs === curPic.startMs) {
        previous.durationMs += current.durationMs;
        continue;
      }
    }
    merged.push({
      key: cut.key,
      segment: current.kind === "video" && current.pictureSource
        ? { ...current, pictureSource: { ...current.pictureSource } }
        : { ...current },
    });
  }
  if (!merged.length) throw new AgentError("INVALID_INPUT", "至少保留一段画面。");
  if (merged.length > 24 || inputs.length > 24) throw new AgentError("INVALID_INPUT", "连续原片已合并，仍超过 24 段或 24 个输入，请减少剪点或改选。");
  const duration = merged.reduce((ms, cut) => ms + cut.segment.durationMs, 0);
  if (duration > 120000) throw new AgentError("INVALID_INPUT", "成片超过 120 秒，请指定要保留的范围或改做精选建议。不会截取前两分钟。");
  return { segments: merged.map(c => c.segment) as MixedConcatSegments,
    segmentIds: merged.map(c => c.key) as [string, ...string[]], duration };
}

export function directEdit(db: AgentDatabase, scope: Scope, input: Direct,
  canProbeOriginals?: (project: ToolRenderProject) => boolean): ToolRenderProject {
  const inputs: Extract<InputRef, { kind: "artifact_revision" }>[] = [];
  const slot = (ref: RevisionRef, audio: boolean) => {
    const { row, content } = scopedRevision(db, scope, ref);
    if (content.format !== "media" || !content.mimeType.startsWith(audio ? "audio/" : "video/") || content.durationMs === null)
      throw new AgentError("INVALID_INPUT", audio ? "请选择已提供的音轨。" : "请选择视频原片。");
    const i = inputs.findIndex(source => source.revisionId === row.id);
    const inputSlot = i < 0 ? inputs.push({ kind: "artifact_revision", ...ref, digest: row.digest }) - 1 : i;
    return { inputSlot, duration: content.durationMs };
  };
  let overrun: AgentError | undefined;
  const cuts = input.clips.map(({ source, startMs, endMs, gain }, i) => {
    const { inputSlot, duration } = slot(source, false);
    if (startMs >= endMs || endMs > duration) {
      const error = new AgentError("INVALID_INPUT", `第 ${i + 1} 段超出原片范围。`);
      if (startMs >= endMs || !canProbeOriginals) throw error;
      overrun ??= error;
    }
    return { key: `s-${digestOf([source.revisionId, startMs, endMs, i]).slice(0, 20)}`,
      segment: { kind: "video" as const, inputSlot, startMs, durationMs: endMs - startMs, originalGain: gain ?? 1 } };
  });
  const bed = input.music ? slot(input.music, true) : null;
  if (!bed && input.musicGain !== undefined) throw new AgentError("INVALID_INPUT", "请指定要调整的音乐。");
  const { segments, segmentIds, duration } = assemble(inputs, cuts);
  const intent: ToolRenderProject = { workId: input.workId, title: "剪辑草稿", scope: "按指定区间剪辑现有素材", purpose: "draft",
    inputSources: inputs, reviewInputs: [], operations: [{ operationId: "edit", outputSlot: "video", inputs,
      parameters: { assembly: "mixed_concat", format: "mp4", segmentIds, segments,
        ...(input.subtitles ? { subtitles: input.subtitles } : {}),
        ...(bed ? { music: { inputSlot: bed.inputSlot, sourceStartMs: 0, sourceDurationMs: Math.min(bed.duration, duration),
          timelineStartMs: 0, playDurationMs: Math.min(bed.duration, duration), gain: input.musicGain ?? 0.2, repeat: false,
          fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false } } : {}) },
      target: { group: { mode: "create", key: "cut", title: "剪辑", nextIntent: null },
        item: { mode: "create", key: "video", label: "剪辑草稿", role: "video", required: false } } }] };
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

// keep 在成片坐标上；拆到原始输入槽后再编译，绝不将已混音的成片当作原片重编码。
export function recutEdit(db: AgentDatabase, blobs: ProductionBlobs, scope: Scope, input: Recut) {
  const load = (runId: string, revisionId: string) => {
    const source = frozenEdit(db, blobs, scope.ownerId, runId, revisionId);
    if (!source || source.scope.conversationId !== scope.conversationId) throw new AgentError("NOT_FOUND", "找不到这版剪辑的原始时间线。");
    return source;
  };
  const base = load(input.runId, input.baseRevisionId);
  if ((input.restoreRunId === undefined) !== (input.restoreRevisionId === undefined)) throw new AgentError("INVALID_INPUT", "请指定准确的恢复版本。");
  const source = input.restoreRunId ? load(input.restoreRunId, input.restoreRevisionId!) : base;
  if (source.run.work_id !== base.run.work_id || source.binding.itemId !== base.binding.itemId)
    throw new AgentError("INVALID_INPUT", "不能用其他作品或事项的版本覆盖当前剪辑。");
  const intent = remixIntent(source, { commandId: "recut", expectedRevision: source.view.revision, baseRevisionId: source.view.base.revisionId,
    segments: source.view.segments.map(({ id, startMs, durationMs }) => ({ id, startMs, durationMs })) as RemixCommand["segments"],
    ...(input.gain !== undefined ? { originalGain: input.gain } : {}) });
  const op = intent.operations[0];
  op.baseRevisionId = base.view.base.revisionId;
  const params = op.parameters;
  if (params.assembly !== "mixed_concat") throw new Error("重剪未生成原生时间线");
  const inputs: InputRef[] = [], slots = new Map<number, number>();
  const slot = (i: number) => {
    if (!slots.has(i)) slots.set(i, inputs.push(op.inputs[i]!) - 1);
    return slots.get(i)!;
  };
  const total = params.segments.reduce((sum, s) => sum + s.durationMs, 0);
  const cuts = input.keep.flatMap(({ startMs, endMs }, k) => {
    if (startMs >= endMs || endMs > total) throw new AgentError("INVALID_INPUT", "保留区间超出成片时间线。");
    let at = 0;
    return params.segments.flatMap((seg, i) => {
      const offset = at; at += seg.durationMs;
      const begin = Math.max(offset, startMs), length = Math.min(at, endMs) - begin;
      if (length <= 0) return [];
      const shift = begin - offset;
      const segment = seg.kind === "video"
        ? {
            ...seg,
            durationMs: length,
            inputSlot: slot(seg.inputSlot),
            startMs: seg.startMs + shift,
            ...(seg.pictureSource
              ? { pictureSource: { inputSlot: slot(seg.pictureSource.inputSlot), startMs: seg.pictureSource.startMs + shift } }
              : {}),
          }
        : { ...seg, durationMs: length, inputSlot: slot(seg.inputSlot) };
      return [{ segment, key: `r-${digestOf([params.segmentIds[i], k, begin, length]).slice(0, 20)}` }];
    });
  });
  if (input.restoreHeadMs !== undefined) {
    const first = cuts[0]!.segment;
    if (first.kind !== "video" || first.startMs < input.restoreHeadMs
      || (first.pictureSource && first.pictureSource.startMs < input.restoreHeadMs))
      throw new AgentError("INVALID_INPUT", "这一段之前没有足够的原片可恢复。");
    first.startMs -= input.restoreHeadMs;
    if (first.pictureSource) {
      first.pictureSource = { ...first.pictureSource, startMs: first.pictureSource.startMs - input.restoreHeadMs };
    }
    first.durationMs += input.restoreHeadMs;
  }
  const { segments, segmentIds } = assemble(inputs, cuts);
  if (params.narration) {
    const voice = params.narration;
    const length = blobs.get(scope.ownerId, source.slots.get(voice.inputSlot)!).duration_ms;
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
  if (params.subtitles) {
    const { track, otherTracks = [], mode } = params.subtitles;
    // 字幕仅绑定原声/旁白槽位；只留桥接段时，仅作覆盖画面的槽位不保留其字幕轨。
    const audioSlots = new Set<number>();
    for (const seg of segments) {
      if (seg.kind === "video") audioSlots.add(seg.inputSlot);
    }
    if (params.narration) audioSlots.add(params.narration.inputSlot);
    const reverseSlot = new Map(Array.from(slots.entries(), ([oldSlot, newSlot]) => [newSlot, oldSlot]));
    const retainedBlobs = new Set(Array.from(audioSlots, newSlot => source.slots.get(reverseSlot.get(newSlot)!)!));
    const [first, ...others] = [track, ...otherTracks].filter(ref => {
      const { sourceBlob } = resolvedSubtitle(db, scope, source.run.work_id, { track: ref, mode });
      return retainedBlobs.has(sourceBlob);
    });
    if (first) params.subtitles = { track: first, mode, ...(others.length ? { otherTracks: others as [RevisionRef, ...RevisionRef[]] } : {}) };
    else delete params.subtitles;
  }
  op.inputs = inputs;
  intent.inputSources = inputs.filter(ref => ref.kind === "artifact_revision");
  op.parameters = { ...params, segments, segmentIds };
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}
