import type { EditJob, EditSource, InputRef, RemixCommand, MixedConcatSegments, RevisionRef, ToolEditVideo, ToolRenderProject } from "../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "./db.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { AgentError } from "./errors.js";
import { frozenEdit, remixIntent } from "./remix.js";
import { recutMusic } from "./music-timeline.js";
import { resolvedSubtitle, scopedRevision, validateSubtitleCommand } from "./subtitle-service.js";
import { digestOf } from "./util.js";
import { editCanvas, selectionIssue } from "../../shared/agent/edit-selection.js";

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

function assemble(inputs: InputRef[], cuts: { key: string; segment: MixedConcatSegments[number] }[]) {
  const merged: typeof cuts = [];
  for (const cut of cuts) {
    const current = cut.segment, previous = merged.at(-1)?.segment;
    if (current.kind === "video" && previous?.kind === "video" && current.inputSlot === previous.inputSlot
      && previous.startMs + previous.durationMs === current.startMs && previous.originalGain === current.originalGain && previous.fitMode === current.fitMode) {
      previous.durationMs += current.durationMs;
    } else merged.push(cut);
  }
  if (!merged.length) throw new AgentError("INVALID_INPUT", "至少保留一段画面。");
  if (merged.length > 24 || inputs.length > 24) throw new AgentError("INVALID_INPUT", "连续原片已合并，仍超过 24 段或 24 个输入，请减少剪点或改选。");
  const duration = merged.reduce((ms, cut) => ms + cut.segment.durationMs, 0);
  if (duration > 120000) throw new AgentError("INVALID_INPUT", "成片超过 120 秒，请指定要保留的范围或改做精选建议。不会截取前两分钟。");
  return { segments: merged.map(c => c.segment) as MixedConcatSegments,
    segmentIds: merged.map(c => c.key) as [string, ...string[]], duration };
}

export function directEdit(db: AgentDatabase, scope: Scope, input: Direct): ToolRenderProject {
  const inputs: Extract<InputRef, { kind: "artifact_revision" }>[] = [];
  const slot = (ref: RevisionRef, audio: boolean) => {
    const { row, content } = scopedRevision(db, scope, ref);
    if (content.format !== "media" || !content.mimeType.startsWith(audio ? "audio/" : "video/") || content.durationMs === null)
      throw new AgentError("INVALID_INPUT", audio ? "请选择已提供的音轨。" : "请选择视频原片。");
    const i = inputs.findIndex(source => source.revisionId === row.id);
    const inputSlot = i < 0 ? inputs.push({ kind: "artifact_revision", ...ref, digest: row.digest }) - 1 : i;
    return { inputSlot, duration: content.durationMs };
  };
  const cuts = input.clips.map(({ source, startMs, endMs, gain }, i) => {
    const { inputSlot, duration } = slot(source, false);
    if (startMs >= endMs || endMs > duration) throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段超出原片范围。`);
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
  validateSubtitleCommand("ToolRenderProject", intent);
  return intent;
}

export function compileSelection(db: AgentDatabase, scope: Scope, job: EditJob, subtitleMode: "soft" | "burn_in") {
  const decision = job.decision!;
  const items = new Map(decision.items.map(item => [item.id, item]));
  const kept = decision.order.map(id => items.get(id)!);
  const duration = kept.reduce((ms,c) => ms + c.endMs - c.startMs, 0);
  if (duration !== decision.durationMs) throw new AgentError("STALE_REVISION", "建议时长已变化，请重新核对。");
  const issue = selectionIssue(kept, duration, decision.budgetMs ?? job.targetMs);
  if (issue) throw new AgentError("INVALID_INPUT", issue);
  const clips = decision.order.map(id => {
    const { slot, startMs, endMs } = items.get(id)!;
    return { source: job.sources[slot]!.ref, startMs, endMs };
  }) as Direct["clips"];
  const [track, ...otherTracks] = decision.captions;
  const intent = directEdit(db, scope, { action: "direct", workId: job.workId, clips,
    ...(track ? { subtitles: { track, mode: subtitleMode, ...(otherTracks.length ? { otherTracks: otherTracks as [RevisionRef, ...RevisionRef[]] } : {}) } } : {}) });
  const canvas = editCanvas(job.sources, kept, decision.canvas);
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
      const segment = { ...seg, durationMs: length, inputSlot: slot(seg.inputSlot) };
      if (segment.kind === "video") segment.startMs += begin - offset;
      return [{ segment, key: `r-${digestOf([params.segmentIds[i], k, begin, length]).slice(0, 20)}` }];
    });
  });
  if (input.restoreHeadMs !== undefined) {
    const first = cuts[0]!.segment;
    if (first.kind !== "video" || first.startMs < input.restoreHeadMs)
      throw new AgentError("INVALID_INPUT", "这一段之前没有足够的原片可恢复。");
    first.startMs -= input.restoreHeadMs;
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
    const retainedBlobs = new Set(Array.from(slots.keys(), i => source.slots.get(i)!));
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
