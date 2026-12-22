import type {
  InputRef,
  LocalCreationSpec,
  LocalRenderOperation,
  MixedConcatAudioMix,
  MixedConcatAudioProtection,
  MixedConcatDataCards,
  MixedConcatMusic,
  MixedConcatNarration,
  MixedConcatSegments,
  MixedConcatVisualPatches,
  OperationSpec,
  ProductionSpec,
  RenderFitMode,
  RenderParameters,
  RenderSubtitles,
} from "../../shared/agent/generated/contracts.js";
import { resolveAudioMixConfig } from "./finishing-rhythm.js";
import { MAX_VISUAL_PATCHES } from "./finishing-transforms.js";
import { canonicalJson } from "./util.js";

/** 快照冻结操作的统一联合类型（覆盖付费 ProductionSpec.OperationSpec 与本地 LocalCreationSpec.LocalRenderOperation）。 */
export type SnapshotOperation = OperationSpec | LocalRenderOperation;

export interface MinimalOperationRow {
  id: string;
  state: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  output_blob_id: string | null;
  output_revision_id: string | null;
}

export interface MinimalAttemptRow {
  id: string;
  run_id: string;
  operation_id: string;
  ordinal: number;
  state: string;
}

export interface MinimalAttemptOutputRow {
  attempt_id: string;
  blob_id: string | null;
  digest: string | null;
  exit_kind: "completed" | "failed" | "terminated" | null;
  detail: string | null;
}

export interface MatchedSucceededAttempt<TAttempt extends MinimalAttemptRow = MinimalAttemptRow> {
  attempt: TAttempt | null;
  attemptOutput: MinimalAttemptOutputRow | undefined;
  /** true 表示 attemptOutput 严格满足 exit_kind=completed 且 blob_id/digest 与当前输出唯一匹配。 */
  receiptVerified: boolean;
}

export interface FinalOutputResolution<
  TOpRow extends MinimalOperationRow = MinimalOperationRow,
  TAttempt extends MinimalAttemptRow = MinimalAttemptRow,
> {
  ok: boolean;
  reason?: string;
  opSpec: SnapshotOperation | null;
  opRow: TOpRow | null;
  succeeded: boolean;
  outputBlobId: string | null;
  outputBlobDigest: string | null;
  outputRevision: { artifactId: string; revisionId: string } | null;
  attempt: TAttempt | null;
  attemptOutput: MinimalAttemptOutputRow | undefined;
  receiptVerified: boolean;
}

export type SegmentIdsResolution =
  | { ok: true; segmentIds: [string, ...string[]]; hasExplicitSegmentIds: boolean; legacySegmentIdsByIndex: string[][] }
  | { ok: false; reason: string };

export type CanonicalRenderMode = "trace_source" | "flatten_edit";

export type CanonicalRenderResolution =
  | { kind: "not_editable_assembly" }
  | { kind: "ambiguous"; reason: string }
  | { kind: "not_flattenable"; reason: string }
  | {
      kind: "resolved";
      inputs: InputRef[];
      parameters: Extract<RenderParameters, { assembly: "mixed_concat" }>;
      hasExplicitSegmentIds: boolean;
      legacySegmentIdsByIndex: string[][];
      unwrappedFromOperationIds: string[];
      sourceAssembly: "mixed_concat" | "timed_narrated_concat";
    };

/** 按 spec.finalOutput 唯一匹配冻结操作规格，杜绝首/末位置猜测或重名歧义。 */
export function findFinalOutputOperationSpec(
  spec: ProductionSpec | LocalCreationSpec,
): SnapshotOperation | null {
  const targetOpId = spec.finalOutput?.operationId;
  const targetSlot = spec.finalOutput?.outputSlot;
  if (!targetOpId) return null;
  const matches = spec.operations.filter(
    op => op.operationId === targetOpId && (targetSlot === undefined || op.outputSlot === targetSlot),
  );
  return matches.length === 1 ? (matches[0] as SnapshotOperation) : null;
}

/**
 * 为指定成功操作匹配唯一的成功 attempt 与收据：
 * - 只看同 runId + 同 operationId + state='succeeded'；
 * - 优先要求 exit_kind='completed' 且 blob_id/digest 与当前输出精确匹配；
 * - 缺 blob 佐证的旧单仅在唯一且非冲突时只读兼容（receiptVerified=false）；多条无唯一证据绝不猜最后一条。
 */
export function findMatchingSucceededAttempt<TAttempt extends MinimalAttemptRow>(params: {
  runId: string;
  operationId: string;
  operationState: MinimalOperationRow["state"];
  outputBlobId: string | null;
  outputBlobDigest?: string | null;
  attempts: readonly TAttempt[];
  readAttemptOutput: (attemptId: string) => MinimalAttemptOutputRow | undefined;
  requireVerifiedReceipt?: boolean;
}): MatchedSucceededAttempt<TAttempt> {
  const empty: MatchedSucceededAttempt<TAttempt> = { attempt: null, attemptOutput: undefined, receiptVerified: false };
  if (params.operationState !== "succeeded") return empty;
  const succeeded = params.attempts.filter(
    a => a.run_id === params.runId && a.operation_id === params.operationId && a.state === "succeeded",
  );
  if (succeeded.length === 0) return empty;

  const expectedBlobId = params.outputBlobId;
  const expectedDigest = params.outputBlobDigest ?? null;

  // 严格仅当实际输出 blob_id 与 digest 均存在、且恰好只有唯一一条 completed 收据精确匹配时才授 verified；
  // 多条成功 attempt 即使 detail 相同也拒核准（防止后续写入 localQcContinuation 造成歧义失联）。
  if (expectedBlobId && expectedDigest) {
    const exact = succeeded.flatMap(att => {
      const ao = params.readAttemptOutput(att.id);
      if (!ao || ao.exit_kind !== "completed" || ao.blob_id !== expectedBlobId || ao.digest !== expectedDigest) {
        return [];
      }
      return [{ attempt: att, attemptOutput: ao }];
    });
    if (exact.length === 1) {
      return { ...exact[0]!, receiptVerified: true };
    }
    if (exact.length > 1) {
      return empty;
    }
  }

  if (params.requireVerifiedReceipt) return empty;

  // 旧库/恢复无 blob_id 佐证时，仅允许唯一且与当前输出无冲突的一条成功 attempt 兼容只读，绝不猜多条中的最后一条。
  const nonConflicting: Array<{ attempt: TAttempt; attemptOutput: MinimalAttemptOutputRow | undefined }> = [];
  for (const att of succeeded) {
    const ao = params.readAttemptOutput(att.id);
    if (!ao) {
      nonConflicting.push({ attempt: att, attemptOutput: undefined });
      continue;
    }
    if (ao.exit_kind !== null && ao.exit_kind !== "completed") continue;
    if (expectedBlobId && ao.blob_id !== null && ao.blob_id !== expectedBlobId) continue;
    if (expectedDigest && ao.digest !== null && ao.digest !== expectedDigest) continue;
    nonConflicting.push({ attempt: att, attemptOutput: ao });
  }
  return nonConflicting.length === 1
    ? { attempt: nonConflicting[0]!.attempt, attemptOutput: nonConflicting[0]!.attemptOutput, receiptVerified: false }
    : empty;
}

/** 统一按 spec.finalOutput 定位单次运行的最终操作、成功 attempt、输出 revision 与收据。 */
export function resolveFinalOutputRecord<
  TOpRow extends MinimalOperationRow,
  TAttempt extends MinimalAttemptRow,
>(params: {
  runId: string;
  spec: ProductionSpec | LocalCreationSpec;
  operations: readonly TOpRow[];
  attempts: readonly TAttempt[];
  readAttemptOutput: (attemptId: string) => MinimalAttemptOutputRow | undefined;
  readBlobDigest: (blobId: string) => string | null | undefined;
  readRevision: (revisionId: string) => { artifactId: string; revisionId: string } | undefined;
}): FinalOutputResolution<TOpRow, TAttempt> {
  const fail = (reason: string, opSpec: SnapshotOperation | null = null): FinalOutputResolution<TOpRow, TAttempt> => ({
    ok: false, reason, opSpec, opRow: null, succeeded: false,
    outputBlobId: null, outputBlobDigest: null, outputRevision: null,
    attempt: null, attemptOutput: undefined, receiptVerified: false,
  });
  const opSpec = findFinalOutputOperationSpec(params.spec);
  if (!opSpec) return fail("final_operation_missing_or_ambiguous");
  const matchedRows = params.operations.filter(o => o.id === opSpec.operationId);
  if (matchedRows.length !== 1) return fail("final_operation_row_missing_or_ambiguous", opSpec);

  const opRow = matchedRows[0]!;
  const outputBlobId = opRow.output_blob_id;
  const outputBlobDigest = outputBlobId ? (params.readBlobDigest(outputBlobId) ?? null) : null;
  const outputRevision = opRow.output_revision_id ? (params.readRevision(opRow.output_revision_id) ?? null) : null;
  const matched = findMatchingSucceededAttempt({
    runId: params.runId,
    operationId: opRow.id,
    operationState: opRow.state,
    outputBlobId,
    outputBlobDigest,
    attempts: params.attempts,
    readAttemptOutput: params.readAttemptOutput,
  });
  return {
    ok: true,
    opSpec,
    opRow,
    succeeded: opRow.state === "succeeded",
    outputBlobId,
    outputBlobDigest,
    outputRevision,
    ...matched,
  };
}

/** 统一解析自定义 segmentIds 与旧版省略 segmentIds 时的默认主/历史标识，拒绝错长、空串或重复歧义。 */
export function resolveEditableSegmentIds(
  segmentCount: number,
  explicitSegmentIds: readonly string[] | undefined,
): SegmentIdsResolution {
  if (segmentCount <= 0) return { ok: false, reason: "渲染时间线缺少有效片段。" };
  if (explicitSegmentIds === undefined) {
    return {
      ok: true,
      segmentIds: Array.from({ length: segmentCount }, (_, i) => `cut-${i + 1}`) as [string, ...string[]],
      hasExplicitSegmentIds: false,
      legacySegmentIdsByIndex: Array.from({ length: segmentCount }, (_, i) => [`seg-${i + 1}`]),
    };
  }
  if (explicitSegmentIds.length !== segmentCount) {
    return { ok: false, reason: "segmentIds 数量与片段数不一致，存在定位歧义。" };
  }
  const seen = new Set<string>();
  for (const id of explicitSegmentIds) {
    if (typeof id !== "string" || !id.trim() || seen.has(id)) {
      return { ok: false, reason: "segmentIds 存在空标识或重复标识，无法唯一定位片段。" };
    }
    seen.add(id);
  }
  return {
    ok: true,
    segmentIds: [...explicitSegmentIds] as [string, ...string[]],
    hasExplicitSegmentIds: true,
    legacySegmentIdsByIndex: explicitSegmentIds.map(() => []),
  };
}

interface NormalizedLayer {
  operationId: string;
  sourceAssembly: "mixed_concat" | "timed_narrated_concat";
  inputs: InputRef[];
  width: number;
  height: number;
  fps: 24 | 25 | 30 | 60;
  fitMode?: RenderFitMode;
  segments: MixedConcatSegments;
  segmentIds: [string, ...string[]];
  hasExplicitSegmentIds: boolean;
  legacySegmentIdsByIndex: string[][];
  narration?: MixedConcatNarration;
  music?: MixedConcatMusic;
  subtitles?: RenderSubtitles;
  audioMix?: MixedConcatAudioMix;
  dataCards?: MixedConcatDataCards;
  visualPatches?: MixedConcatVisualPatches;
  audioProtection?: MixedConcatAudioProtection;
}

function normalizeRenderLayer(op: SnapshotOperation): NormalizedLayer | { ambiguous: string } | null {
  if (op.kind !== "render") return null;
  const params = op.parameters;
  if (params.assembly !== "mixed_concat" && params.assembly !== "timed_narrated_concat") return null;
  if (!Array.isArray(params.segments) || params.segments.length === 0) {
    return { ambiguous: `操作 ${op.operationId} 缺少有效片段。` };
  }
  for (const seg of params.segments) {
    if (!Number.isFinite(seg.durationMs) || seg.durationMs <= 0 || seg.inputSlot < 0 || seg.inputSlot >= op.inputs.length) {
      return { ambiguous: `操作 ${op.operationId} 片段时长或槽位无效。` };
    }
    if (seg.kind === "video" && "pictureSource" in seg && seg.pictureSource && (seg.pictureSource.inputSlot < 0 || seg.pictureSource.inputSlot >= op.inputs.length)) {
      return { ambiguous: `操作 ${op.operationId} 覆盖画面槽位越界。` };
    }
  }
  const idRes = resolveEditableSegmentIds(params.segments.length, params.segmentIds);
  if (!idRes.ok) return { ambiguous: idRes.reason };

  const base = {
    operationId: op.operationId,
    inputs: [...op.inputs],
    width: params.width,
    height: params.height,
    fps: params.fps,
    ...(params.fitMode ? { fitMode: params.fitMode } : {}),
    segmentIds: idRes.segmentIds,
    hasExplicitSegmentIds: idRes.hasExplicitSegmentIds,
    legacySegmentIdsByIndex: idRes.legacySegmentIdsByIndex,
    ...(params.subtitles ? { subtitles: params.subtitles } : {}),
  };
  if (params.assembly === "timed_narrated_concat") {
    if (params.narrationInputSlot < 0 || params.narrationInputSlot >= op.inputs.length) {
      return { ambiguous: `操作 ${op.operationId} 旁白槽位越界。` };
    }
    return {
      ...base,
      sourceAssembly: "timed_narrated_concat",
      segments: params.segments.map(seg => (seg.kind === "video" ? { ...seg, originalGain: 0 } : { ...seg })) as MixedConcatSegments,
      narration: { inputSlot: params.narrationInputSlot, timelineStartMs: 0, gain: 1 },
    };
  }
  return {
    ...base,
    sourceAssembly: "mixed_concat",
    segments: params.segments.map(seg =>
      seg.kind === "video" && seg.pictureSource ? { ...seg, pictureSource: { ...seg.pictureSource } } : { ...seg },
    ) as MixedConcatSegments,
    ...(params.narration ? { narration: { ...params.narration } } : {}),
    ...(params.music ? { music: { ...params.music } } : {}),
    ...(params.audioMix ? { audioMix: { ...params.audioMix } } : {}),
    ...(params.dataCards ? { dataCards: [...params.dataCards] as MixedConcatDataCards } : {}),
    ...(params.visualPatches ? { visualPatches: [...params.visualPatches] as MixedConcatVisualPatches } : {}),
    ...(params.audioProtection ? { audioProtection: params.audioProtection } : {}),
  };
}

function mergeWrappedLayers(
  upstream: NormalizedLayer,
  wrapper: NormalizedLayer,
  wrapSeg: Extract<MixedConcatSegments[number], { kind: "video" }>,
  mode: CanonicalRenderMode,
): NormalizedLayer | { ambiguous: string } | { notFlattenable: string } {
  const wrapGain = wrapper.sourceAssembly === "timed_narrated_concat" ? 0 : (wrapSeg.originalGain ?? 1);
  if (!Number.isFinite(wrapGain) || wrapGain < 0 || wrapGain > 2) {
    return { ambiguous: "包装段音频增益超出合法范围。" };
  }

  const upNar = wrapGain > 0 ? upstream.narration : undefined;
  const upMusic = wrapGain > 0 ? upstream.music : undefined;
  const upMix = wrapGain > 0 ? upstream.audioMix : undefined;
  if (wrapGain === 0 && upstream.subtitles && (upstream.narration || upstream.segments.some(s => s.kind === "video" && (s.originalGain ?? 1) > 0))) {
    return { ambiguous: "包装步骤静音了上游含字幕音轨，无法无损追溯。" };
  }
  if ((upNar && wrapper.narration) || (upMusic && wrapper.music)) {
    return { ambiguous: "上下游同时包含独立旁白或配乐轨，存在轨道歧义。" };
  }
  if (upstream.subtitles && wrapper.subtitles && canonicalJson(upstream.subtitles) !== canonicalJson(wrapper.subtitles)) {
    return { ambiguous: "上下游字幕配置冲突，无法无损合并。" };
  }

  let mergedDataCards: MixedConcatDataCards | undefined = wrapper.dataCards ?? upstream.dataCards;
  if (upstream.dataCards && wrapper.dataCards) {
    const seen = new Set(upstream.dataCards.map(c => c.id));
    if (wrapper.dataCards.some(c => seen.has(c.id))) return { ambiguous: "上下游数据字卡标识重复。" };
    mergedDataCards = [...upstream.dataCards, ...wrapper.dataCards] as MixedConcatDataCards;
  }

  if (mode === "flatten_edit") {
    // 1) 画幅与帧率必须一致：跨画幅/适配包装（如 640x360 cover_crop → 360x640 contain_pad）扁平重编会改写未改片段裁切。
    if (upstream.width !== wrapper.width || upstream.height !== wrapper.height || upstream.fps !== wrapper.fps) {
      return {
        notFlattenable: `上下游画幅或帧率不同（${upstream.width}x${upstream.height}@${upstream.fps} → ${wrapper.width}x${wrapper.height}@${wrapper.fps}），不可扁平重编。`,
      };
    }

    // 2) 上下游叠层（贴片/字卡/烧录字幕）与镜像/构图/绘制层级顺序必须可证明等价。
    const upstreamHasPixelOverlay = Boolean(
      upstream.visualPatches?.length || upstream.dataCards?.length || upstream.subtitles?.mode === "burn_in",
    );
    if (wrapSeg.flipHorizontal && upstreamHasPixelOverlay) {
      return { notFlattenable: "下游镜像变换作用于上游贴片/字卡/烧录字幕之后，扁平重编不等价。" };
    }
    if (wrapSeg.framing) {
      if (upstreamHasPixelOverlay || upstream.segments.some(s => s.kind === "image" || s.flipHorizontal || (s.kind === "video" && s.framing))) {
        return { notFlattenable: "下游构图裁剪作用于上游叠层、镜像或既有构图之后，扁平重编不等价。" };
      }
    }
    if (upstreamHasPixelOverlay && wrapper.visualPatches?.some(p => p.kind === "image_patch" && p.trackRegion)) {
      return { notFlattenable: "下游局部跟踪贴片依赖含上游叠层的画面，扁平重编跟踪输入不等价。" };
    }
    if (upstream.dataCards?.length && wrapper.dataCards?.length) {
      return { notFlattenable: "上下游均含数据字卡，单步合并会重排自动避让布局，拒绝扁平重编。" };
    }
    // 单步 mixed_concat 固定渲染层级：segments -> visualPatches -> dataCards -> burn_in subtitles。
    if (upstream.dataCards?.length && wrapper.visualPatches?.length) {
      return { notFlattenable: "上游字卡与下游贴片的叠层绘制顺序在单步混剪中会反转，拒绝扁平重编。" };
    }
    if (upstream.subtitles?.mode === "burn_in" && (wrapper.visualPatches?.length || wrapper.dataCards?.length)) {
      return { notFlattenable: "上游烧录字幕与下游贴片/字卡的叠层顺序或避让布局在扁平重编中不等价，拒绝扁平重编。" };
    }

    // 3) 音频混音、闪避与非线性动态处理（dialogueEnhance / targetLufs / cutCrossfadeMs）必须可证明等价。
    if (upMix && wrapper.audioMix && canonicalJson(upMix) !== canonicalJson(wrapper.audioMix)) {
      return { notFlattenable: "上下游混音参数不同，扁平重编不等价。" };
    }
    const upMixCfg = resolveAudioMixConfig(upMix);
    const wrapMixCfg = resolveAudioMixConfig(wrapper.audioMix);
    const mergedMixCfg = resolveAudioMixConfig(wrapper.audioMix ?? upMix);
    const sameDuckParams = (a: typeof upMixCfg, b: typeof upMixCfg) =>
      a.duckThreshold === b.duckThreshold
      && a.duckRatio === b.duckRatio
      && a.duckAttackMs === b.duckAttackMs
      && a.duckReleaseMs === b.duckReleaseMs;
    const upHasOrigAudio = upstream.segments.some(s => s.kind === "video" && (s.originalGain ?? 1) > 0);
    const upHasNar = Boolean(upNar && upNar.gain > 0);
    const upHasMusic = Boolean(upMusic && upMusic.gain > 0);
    const wrapHasNar = Boolean(wrapper.narration && wrapper.narration.gain > 0);
    const wrapHasMusic = Boolean(wrapper.music && wrapper.music.gain > 0);
    const upHasAnyAudio = wrapGain > 0 && (upHasOrigAudio || upHasNar || upHasMusic);
    const effectiveMusicDuckNar = Boolean((wrapper.music ?? upMusic)?.duckUnderNarration);

    const upDuckByNar = upHasMusic && Boolean(upMusic?.duckUnderNarration) && upHasNar;
    const upDuckByOrig = upHasMusic && upMixCfg.duckMusicUnderOriginal && upHasOrigAudio;
    const wrapDuckByNar = wrapHasMusic && Boolean(wrapper.music?.duckUnderNarration) && wrapHasNar;
    const wrapDuckByOrig = wrapHasMusic && wrapMixCfg.duckMusicUnderOriginal && upHasAnyAudio;
    const flatDuckByNar = (upHasMusic || wrapHasMusic) && effectiveMusicDuckNar && (upHasNar || wrapHasNar);
    const flatDuckByOrig = (upHasMusic || wrapHasMusic) && mergedMixCfg.duckMusicUnderOriginal && (wrapGain > 0 && upHasOrigAudio);

    if (upHasMusic && (flatDuckByNar !== upDuckByNar || flatDuckByOrig !== upDuckByOrig)) {
      return { notFlattenable: "扁平合并后上游配乐的闪避触发条件发生变化，拒绝扁平重编。" };
    }
    if ((upDuckByNar || upDuckByOrig) && !sameDuckParams(upMixCfg, mergedMixCfg)) {
      return { notFlattenable: "扁平合并后上游配乐的闪避参数被下游混音配置改写，拒绝扁平重编。" };
    }
    if (wrapHasMusic) {
      if (flatDuckByNar !== wrapDuckByNar) {
        return { notFlattenable: "下游配乐的 duckUnderNarration 在扁平合并后会改变闪避行为（如上游独立旁白触发原包装未触发的闪避），拒绝扁平重编。" };
      }
      if (wrapDuckByOrig && (upHasNar || wrapGain !== 1 || flatDuckByOrig !== wrapDuckByOrig)) {
        return { notFlattenable: "下游按原声闪避的控制轨在扁平合并后与原上游混出音轨不一致，拒绝扁平重编。" };
      }
      if (!wrapDuckByOrig && flatDuckByOrig) {
        return { notFlattenable: "扁平合并后下游配乐会新增原声闪避，拒绝扁平重编。" };
      }
      if ((wrapDuckByNar || wrapDuckByOrig) && !sameDuckParams(wrapMixCfg, mergedMixCfg)) {
        return { notFlattenable: "扁平合并后下游配乐的闪避参数被上游混音配置改写，拒绝扁平重编。" };
      }
    }

    const upEnhance = upMixCfg.dialogueEnhance && (upHasOrigAudio || upHasNar);
    const wrapEnhance = wrapMixCfg.dialogueEnhance && (upHasAnyAudio || wrapHasNar);
    const upLoudnorm = upMixCfg.targetLufs !== null && (upHasOrigAudio || upHasNar || upHasMusic);
    const wrapLoudnorm = wrapMixCfg.targetLufs !== null && (upHasAnyAudio || wrapHasNar || wrapHasMusic);
    if (upEnhance && (wrapEnhance || wrapHasMusic || wrapHasNar || wrapGain !== 1)) {
      return { notFlattenable: "上游启用对白增强且存在跨层混音或增益变化，扁平重编不等价。" };
    }
    if (wrapEnhance && (upHasMusic || wrapGain !== 1 || (upHasNar && (upHasOrigAudio || upNar!.gain !== 1)))) {
      return { notFlattenable: "下游启用对白增强作用于上游配乐、多轨混音或增益缩放后音轨，扁平重编不等价。" };
    }
    if (upLoudnorm && (wrapLoudnorm || wrapHasMusic || wrapHasNar || wrapGain !== 1)) {
      return { notFlattenable: "上游启用响度归一且存在跨层叠加或增益变化，扁平重编不等价。" };
    }
    if (wrapGain !== 1 && wrapGain !== 0 && (upDuckByNar || upDuckByOrig || upEnhance || upLoudnorm)) {
      return { notFlattenable: "包装段缩放了带闪避/非线性混音的上游音频，扁平重编不等价。" };
    }
    if (mergedMixCfg.cutCrossfadeMs !== upMixCfg.cutCrossfadeMs && upstream.segments.length > 1 && upHasOrigAudio) {
      return { notFlattenable: "扁平合并后切点淡化参数相对上游发生变化，会改变镜头接缝音轨。" };
    }
  }

  const mergedInputs: InputRef[] = [];
  const makeMapper = (srcInputs: readonly InputRef[]) => {
    const map = new Map<number, number>();
    return (oldSlot: number): number => {
      const hit = map.get(oldSlot);
      if (hit !== undefined) return hit;
      const ref = srcInputs[oldSlot];
      if (!ref) throw new Error("slot_missing");
      const next = mergedInputs.push(ref) - 1;
      map.set(oldSlot, next);
      return next;
    };
  };
  const mapUp = makeMapper(upstream.inputs);
  const mapWrap = makeMapper(wrapper.inputs);
  const scaleGain = (g: number) => (wrapGain === 0 ? 0 : wrapGain === 1 ? g : Number((g * wrapGain).toFixed(4)));

  let mergedSegments: MixedConcatSegments;
  try {
    mergedSegments = upstream.segments.map(seg => {
      const nextFlip = wrapSeg.flipHorizontal ? !seg.flipHorizontal : seg.flipHorizontal;
      if (seg.kind === "video") {
        const nextGain = scaleGain(seg.originalGain ?? 1);
        if (nextGain > 2) throw new Error("gain_overflow");
        const out: Extract<MixedConcatSegments[number], { kind: "video" }> = {
          ...seg,
          inputSlot: mapUp(seg.inputSlot),
          originalGain: nextGain,
          ...(seg.pictureSource ? { pictureSource: { ...seg.pictureSource, inputSlot: mapUp(seg.pictureSource.inputSlot) } } : {}),
          ...(wrapSeg.framing && !seg.framing ? { framing: wrapSeg.framing } : {}),
        };
        if (nextFlip) out.flipHorizontal = true;
        else delete out.flipHorizontal;
        return out;
      }
      const out: Extract<MixedConcatSegments[number], { kind: "image" }> = { ...seg, inputSlot: mapUp(seg.inputSlot) };
      if (nextFlip) out.flipHorizontal = true;
      else delete out.flipHorizontal;
      return out;
    }) as MixedConcatSegments;
  } catch (err) {
    return { ambiguous: err instanceof Error && err.message === "gain_overflow" ? "包装增益叠加超出合法上限。" : "包装槽位映射失败。" };
  }

  let mergedNarration: MixedConcatNarration | undefined;
  if (wrapper.narration) {
    mergedNarration = { ...wrapper.narration, inputSlot: mapWrap(wrapper.narration.inputSlot) };
  } else if (upNar) {
    const gain = scaleGain(upNar.gain);
    if (gain > 2) return { ambiguous: "包装旁白增益叠加超出上限。" };
    mergedNarration = { ...upNar, gain, inputSlot: mapUp(upNar.inputSlot) };
  }

  let mergedMusic: MixedConcatMusic | undefined;
  if (wrapper.music) {
    mergedMusic = { ...wrapper.music, inputSlot: mapWrap(wrapper.music.inputSlot) };
  } else if (upMusic) {
    const gain = scaleGain(upMusic.gain);
    if (gain > 2) return { ambiguous: "包装配乐增益叠加超出上限。" };
    mergedMusic = { ...upMusic, gain, inputSlot: mapUp(upMusic.inputSlot) };
  }

  const remapPatches = (patches: MixedConcatVisualPatches | undefined, mapper: (slot: number) => number) =>
    patches?.map(p => (p.kind === "image_patch" && typeof p.inputSlot === "number" ? { ...p, inputSlot: mapper(p.inputSlot) } : { ...p }));
  const upPatches = remapPatches(upstream.visualPatches, mapUp);
  const wrapPatches = remapPatches(wrapper.visualPatches, mapWrap);
  let mergedVisualPatches: MixedConcatVisualPatches | undefined = (wrapPatches ?? upPatches) as MixedConcatVisualPatches | undefined;
  if (upPatches && wrapPatches) {
    const seenIds = new Set(upPatches.map(p => p.id).filter((id): id is string => Boolean(id)));
    if (wrapPatches.some(p => p.id && seenIds.has(p.id)) || upPatches.length + wrapPatches.length > MAX_VISUAL_PATCHES) {
      return { ambiguous: "上下游画面贴片标识冲突或超出契约上限。" };
    }
    mergedVisualPatches = [...upPatches, ...wrapPatches] as MixedConcatVisualPatches;
  }

  const mergedAudioProtection: MixedConcatAudioProtection | undefined =
    upstream.audioProtection && wrapper.audioProtection
      ? (upstream.audioProtection === wrapper.audioProtection ? wrapper.audioProtection : "reencode")
      : (wrapper.audioProtection ?? upstream.audioProtection);

  // 同尺寸扁平下保留上游画布 fitMode，避免下游 fitMode 篡改未显式设 fitMode 的上游源段裁剪；trace_source 保留时间轴。
  const mergedFitMode = mode === "flatten_edit" ? upstream.fitMode : (wrapper.fitMode ?? upstream.fitMode);
  const mergedSubtitles = wrapper.subtitles ?? upstream.subtitles;
  const mergedAudioMix = wrapper.audioMix ?? upMix;

  return {
    operationId: upstream.operationId,
    sourceAssembly: upstream.sourceAssembly,
    inputs: mergedInputs,
    width: wrapper.width,
    height: wrapper.height,
    fps: wrapper.fps,
    ...(mergedFitMode !== undefined ? { fitMode: mergedFitMode } : {}),
    segments: mergedSegments,
    segmentIds: upstream.segmentIds,
    hasExplicitSegmentIds: upstream.hasExplicitSegmentIds,
    legacySegmentIdsByIndex: upstream.legacySegmentIdsByIndex,
    ...(mergedNarration !== undefined ? { narration: mergedNarration } : {}),
    ...(mergedMusic !== undefined ? { music: mergedMusic } : {}),
    ...(mergedSubtitles !== undefined ? { subtitles: mergedSubtitles } : {}),
    ...(mergedAudioMix !== undefined ? { audioMix: mergedAudioMix } : {}),
    ...(mergedDataCards !== undefined ? { dataCards: mergedDataCards } : {}),
    ...(mergedVisualPatches !== undefined ? { visualPatches: mergedVisualPatches } : {}),
    ...(mergedAudioProtection !== undefined ? { audioProtection: mergedAudioProtection } : {}),
  };
}

/**
 * 解析可编辑 render 操作的真实源镜时间线：
 * - mode="trace_source"：仅证明时间恒等映射，供 QC 定位与锁点保护；
 * - mode="flatten_edit"（默认）：额外证明画幅/适配、叠层与镜像顺序、混音/闪避顺序物理等价，才允许扁平重编；
 * - 对截短、偏移、变速、多段混装、异源盖画、轨道冲突、缺来源或重名/重复 ID 一律返回 ambiguous 拒绝。
 */
export function resolveCanonicalRenderOperation(params: {
  targetOp: SnapshotOperation;
  allOperations?: readonly SnapshotOperation[];
  operationStatesById?: ReadonlyMap<string, MinimalOperationRow["state"]>;
  mode?: CanonicalRenderMode;
}): CanonicalRenderResolution {
  const mode: CanonicalRenderMode = params.mode ?? "flatten_edit";
  const initial = normalizeRenderLayer(params.targetOp);
  if (initial === null) return { kind: "not_editable_assembly" };
  if ("ambiguous" in initial) return { kind: "ambiguous", reason: initial.ambiguous };

  const unwrappedFromOperationIds: string[] = [];
  let current = initial;

  if (params.allOperations) {
    const opsById = new Map<string, SnapshotOperation[]>();
    for (const op of params.allOperations) {
      const list = opsById.get(op.operationId);
      if (list) list.push(op);
      else opsById.set(op.operationId, [op]);
    }
    const visited = new Set<string>([params.targetOp.operationId]);
    const lookupProducer = (ref: Extract<InputRef, { kind: "operation_output" }>): SnapshotOperation | { ambiguous: string } => {
      const candidates = opsById.get(ref.producerOperationId) ?? [];
      if (candidates.length !== 1) return { ambiguous: `上游操作 ${ref.producerOperationId} 缺失或存在重复定义。` };
      const producer = candidates[0]!;
      if (producer.outputSlot !== ref.outputSlot) return { ambiguous: `上游操作 ${ref.producerOperationId} 输出槽不匹配。` };
      if (params.operationStatesById && params.operationStatesById.get(producer.operationId) !== "succeeded") {
        return { ambiguous: `上游操作 ${producer.operationId} 尚未成功完成。` };
      }
      return producer;
    };

    // 有限操作图配合 visited 集合天然终止，不引入额外深度上限。
    while (true) {
      let referencesRenderProducer = false;
      for (const seg of current.segments) {
        const refs = [
          current.inputs[seg.inputSlot],
          ...(seg.kind === "video" && seg.pictureSource ? [current.inputs[seg.pictureSource.inputSlot]] : []),
        ];
        for (const ref of refs) {
          if (ref?.kind !== "operation_output") continue;
          const found = lookupProducer(ref);
          if ("ambiguous" in found) return { kind: "ambiguous", reason: found.ambiguous };
          if (found.kind === "render") referencesRenderProducer = true;
        }
      }
      if (!referencesRenderProducer) break;

      const wrapSeg = current.segments.length === 1 ? current.segments[0]! : null;
      if (!wrapSeg || wrapSeg.kind !== "video" || wrapSeg.startMs !== 0 || wrapSeg.pictureSource !== undefined || (wrapSeg.timeAnchors && wrapSeg.timeAnchors.length > 0)) {
        return { kind: "ambiguous", reason: "下游渲染存在多段混装、偏移、盖画或非等速重定时，无法唯一追溯源镜。" };
      }
      const wrapRef = current.inputs[wrapSeg.inputSlot];
      if (wrapRef?.kind !== "operation_output") return { kind: "ambiguous", reason: "包装段未指向唯一上游操作输出。" };
      const found = lookupProducer(wrapRef);
      if ("ambiguous" in found) return { kind: "ambiguous", reason: found.ambiguous };
      if (visited.has(found.operationId)) return { kind: "ambiguous", reason: `检测到循环包装引用（${found.operationId}）。` };
      visited.add(found.operationId);

      const upstreamLayer = normalizeRenderLayer(found);
      if (upstreamLayer === null) return { kind: "ambiguous", reason: `上游渲染 ${found.operationId} 非分镜时间线装配，无法追溯源镜。` };
      if ("ambiguous" in upstreamLayer) return { kind: "ambiguous", reason: upstreamLayer.ambiguous };

      const upstreamTotalMs = upstreamLayer.segments.reduce((sum, s) => sum + s.durationMs, 0);
      if (upstreamTotalMs <= 0 || wrapSeg.durationMs !== upstreamTotalMs) {
        return { kind: "ambiguous", reason: `下游包装时长（${wrapSeg.durationMs}ms）与上游总时长（${upstreamTotalMs}ms）不等，拒绝追溯。` };
      }

      const merged = mergeWrappedLayers(upstreamLayer, current, wrapSeg, mode);
      if ("ambiguous" in merged) return { kind: "ambiguous", reason: merged.ambiguous };
      if ("notFlattenable" in merged) return { kind: "not_flattenable", reason: merged.notFlattenable };
      unwrappedFromOperationIds.push(found.operationId);
      current = merged;
    }
  }

  return {
    kind: "resolved",
    inputs: current.inputs,
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: current.width,
      height: current.height,
      fps: current.fps,
      ...(current.fitMode ? { fitMode: current.fitMode } : {}),
      segments: current.segments,
      segmentIds: current.segmentIds,
      ...(current.narration ? { narration: current.narration } : {}),
      ...(current.music ? { music: current.music } : {}),
      ...(current.subtitles ? { subtitles: current.subtitles } : {}),
      ...(current.audioMix ? { audioMix: current.audioMix } : {}),
      ...(current.dataCards ? { dataCards: current.dataCards } : {}),
      ...(current.visualPatches ? { visualPatches: current.visualPatches } : {}),
      ...(current.audioProtection ? { audioProtection: current.audioProtection } : {}),
    },
    hasExplicitSegmentIds: current.hasExplicitSegmentIds,
    legacySegmentIdsByIndex: current.legacySegmentIdsByIndex,
    unwrappedFromOperationIds,
    sourceAssembly: current.sourceAssembly,
  };
}
