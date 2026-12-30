import type { ContentSourceInput1, InputRef, ReviewInputInput, ReviewTarget } from "../../shared/agent/generated/contracts.js";
import { AgentError, AgentToolError } from "./errors.js";
import { validatorFor } from "./validate.js";

export const LIP_SYNC_REMOVED_MESSAGE =
  "Frame 已移除本地后期改口型能力。涉及人物口播请先与用户确认并定稿台词，再使用自带原生声音与口型的云端视频生成（如 Google Flow）生成或根据素材重生成；若仅对已有素材换旁白且不重生成视频，请保留原片干净人脸并用空镜衔接。";

// Pi ToolDefinition.prepareArguments 专用的 render_project / edit_video 最小参数规范化（schema 校验前执行）：
// - render_project：仅限 local draft 单操作 mixed_concat 且明确新建目标（group/item 均为 mode:"create"、无 baseRevisionId 覆写），
//   自动补齐可确定性派生的纯结构样板字段（inputSources/reviewInputs/scope/operationId/outputSlot/format/segmentIds）与精确 InputRef->RevisionRef；
// - edit_video：仅将预期为 RevisionRef 的精确 artifact_revision InputRef（无多余未知键）规范化为 { artifactId, revisionId }；
// - 复用唯一契约校验器（validatorFor），不删未知键、不猜宽高帧率/增益/媒体 ID、不转换 blob 或非法类型、不查库。

const MAX_RENDER_INPUT_SOURCES = 64;
const MAX_MIXED_CONCAT_SEGMENTS = 36;
const ALLOWED_ARTIFACT_REVISION_INPUT_REF_KEYS = new Set(["kind", "artifactId", "revisionId", "digest"]);
const validateReviewTarget = validatorFor("ReviewTarget");
const validateInputRef = validatorFor("InputRef");
const validateContentSource = validatorFor("ContentSourceInput");
const validateReviewInput = validatorFor("ReviewInputInput");

type ArtifactRevisionSource = Extract<ContentSourceInput1, { kind: "artifact_revision" }>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCreateTarget(value: unknown): value is ReviewTarget {
  if (!validateReviewTarget(value).ok) return false;
  const target = value as ReviewTarget;
  return target.group.mode === "create" && target.item.mode === "create";
}

function revKey(ref: { artifactId: string; revisionId: string }): string {
  return `${ref.artifactId}:${ref.revisionId}`;
}

function normalizeExactArtifactRevisionInputRef(value: unknown): { changed: boolean; value: unknown } {
  if (!isPlainObject(value) || value.kind !== "artifact_revision") {
    return { changed: false, value };
  }
  if (
    typeof value.artifactId !== "string"
    || value.artifactId.length === 0
    || typeof value.revisionId !== "string"
    || value.revisionId.length === 0
  ) {
    return { changed: false, value };
  }
  if (Object.hasOwn(value, "digest") && value.digest !== undefined && typeof value.digest !== "string") {
    return { changed: false, value };
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_ARTIFACT_REVISION_INPUT_REF_KEYS.has(key)) {
      return { changed: false, value };
    }
  }
  return {
    changed: true,
    value: {
      artifactId: value.artifactId,
      revisionId: value.revisionId,
    },
  };
}

function normalizeSubtitlesRefs(rawSubtitles: unknown): { changed: boolean; value: unknown } {
  if (!isPlainObject(rawSubtitles)) return { changed: false, value: rawSubtitles };
  const trackNorm = Object.hasOwn(rawSubtitles, "track")
    ? normalizeExactArtifactRevisionInputRef(rawSubtitles.track)
    : { changed: false, value: rawSubtitles.track };
  let otherChanged = false;
  let nextOtherTracks: unknown = rawSubtitles.otherTracks;
  if (Array.isArray(rawSubtitles.otherTracks)) {
    const mapped = rawSubtitles.otherTracks.map(item => {
      const res = normalizeExactArtifactRevisionInputRef(item);
      if (res.changed) otherChanged = true;
      return res.value;
    });
    if (otherChanged) nextOtherTracks = mapped;
  }
  if (!trackNorm.changed && !otherChanged) return { changed: false, value: rawSubtitles };
  return {
    changed: true,
    value: {
      ...rawSubtitles,
      ...(trackNorm.changed ? { track: trackNorm.value } : {}),
      ...(otherChanged ? { otherTracks: nextOtherTracks } : {}),
    },
  };
}

function normalizeArrayItemFieldRefs(
  rawItems: unknown,
  fields: readonly string[],
): { changed: boolean; value: unknown } {
  if (!Array.isArray(rawItems)) return { changed: false, value: rawItems };
  let anyChanged = false;
  const nextItems = rawItems.map(item => {
    if (!isPlainObject(item)) return item;
    let itemChanged = false;
    let nextItem: Record<string, unknown> | null = null;
    for (const field of fields) {
      if (!Object.hasOwn(item, field)) continue;
      const res = normalizeExactArtifactRevisionInputRef(item[field]);
      if (!res.changed) continue;
      if (!nextItem) nextItem = { ...item };
      nextItem[field] = res.value;
      itemChanged = true;
    }
    if (itemChanged) anyChanged = true;
    return nextItem ?? item;
  });
  return anyChanged ? { changed: true, value: nextItems } : { changed: false, value: rawItems };
}

const LEGACY_DISABLED_LIP_SYNC_KEYS = new Set(["enabled", "speakerName", "identityReference", "segmentIndices"]);

function isDisabledLegacyLipSyncValue(rawLip: unknown): boolean {
  if (rawLip === undefined || rawLip === null || rawLip === false) return true;
  if (!isPlainObject(rawLip) || rawLip.enabled !== false) return false;
  return Object.keys(rawLip).every(k => LEGACY_DISABLED_LIP_SYNC_KEYS.has(k));
}

function throwLegacyLipSyncRemoved(throwAs: "tool" | "service"): never {
  if (throwAs === "service") {
    throw new AgentError("CAPABILITY_UNAVAILABLE", LIP_SYNC_REMOVED_MESSAGE);
  }
  throw new AgentToolError("CAPABILITY_UNAVAILABLE", LIP_SYNC_REMOVED_MESSAGE);
}

function stripDirectLegacyLipSyncKey(
  obj: Record<string, unknown>,
  throwAs: "tool" | "service",
): { changed: boolean; value: Record<string, unknown> } {
  if (!Object.hasOwn(obj, "lipSync")) return { changed: false, value: obj };
  if (!isDisabledLegacyLipSyncValue(obj.lipSync)) {
    throwLegacyLipSyncRemoved(throwAs);
  }
  const next = { ...obj };
  delete next.lipSync;
  return { changed: true, value: next };
}

function inspectOrStripTargetLipSync(
  rawTarget: unknown,
  throwAs: "tool" | "service",
): { changed: boolean; value: unknown } {
  if (!isPlainObject(rawTarget)) return { changed: false, value: rawTarget };
  const top = stripDirectLegacyLipSyncKey(rawTarget, throwAs);
  const base = top.value;
  if (!isPlainObject(base.parameters)) return top;
  const params = stripDirectLegacyLipSyncKey(base.parameters, throwAs);
  if (!params.changed) return top;
  return {
    changed: true,
    value: {
      ...(top.changed ? base : { ...base }),
      parameters: params.value,
    },
  };
}

function inspectOrStripOperationLipSync(
  rawOp: unknown,
  throwAs: "tool" | "service",
): { changed: boolean; value: unknown } {
  if (!isPlainObject(rawOp)) return { changed: false, value: rawOp };
  const top = stripDirectLegacyLipSyncKey(rawOp, throwAs);
  let cur = top.value;
  let changed = top.changed;

  if (isPlainObject(cur.parameters)) {
    const params = stripDirectLegacyLipSyncKey(cur.parameters, throwAs);
    if (params.changed) {
      cur = changed ? cur : { ...cur };
      cur.parameters = params.value;
      changed = true;
    }
  }
  if (isPlainObject(cur.target)) {
    const target = inspectOrStripTargetLipSync(cur.target, throwAs);
    if (target.changed) {
      cur = changed ? cur : { ...cur };
      cur.target = target.value;
      changed = true;
    }
  }
  return { changed, value: cur };
}

/**
 * 统一在 Ajv Schema 校验及业务执行前拦截或剥离所有入参形态的遗留 lipSync 字段：
 * - 覆盖顶层 lipSync、parameters.lipSync、target(.parameters).lipSync、operations[i](.parameters|.target).lipSync（任意 assembly 或缺省）及 spec.*；
 * - true / { enabled: true, ... } / 非法非空值 -> 抛 CAPABILITY_UNAVAILABLE（Pi 工具侧 AgentToolError 带错误码前缀，HTTP/服务侧 AgentError）；
 * - false / { enabled: false } / null / undefined -> 静默剥离；无 lipSync 键时严格保持原引用不变。
 */
export function inspectOrStripLegacyLipSync(
  rawValue: unknown,
  options: { throwAs?: "tool" | "service" } = {},
): { changed: boolean; value: unknown } {
  if (!isPlainObject(rawValue)) return { changed: false, value: rawValue };
  const throwAs = options.throwAs ?? "tool";
  const top = stripDirectLegacyLipSyncKey(rawValue, throwAs);
  let cur = top.value;
  let changed = top.changed;

  if (isPlainObject(cur.parameters)) {
    const params = stripDirectLegacyLipSyncKey(cur.parameters, throwAs);
    if (params.changed) {
      cur = changed ? cur : { ...cur };
      cur.parameters = params.value;
      changed = true;
    }
  }
  if (isPlainObject(cur.target)) {
    const target = inspectOrStripTargetLipSync(cur.target, throwAs);
    if (target.changed) {
      cur = changed ? cur : { ...cur };
      cur.target = target.value;
      changed = true;
    }
  }
  if (Array.isArray(cur.operations)) {
    let opsChanged = false;
    const nextOps = cur.operations.map(op => {
      const res = inspectOrStripOperationLipSync(op, throwAs);
      if (res.changed) opsChanged = true;
      return res.value;
    });
    if (opsChanged) {
      cur = changed ? cur : { ...cur };
      cur.operations = nextOps;
      changed = true;
    }
  }
  if (isPlainObject(cur.spec)) {
    const specRes = inspectOrStripLegacyLipSync(cur.spec, { throwAs });
    if (specRes.changed) {
      cur = changed ? cur : { ...cur };
      cur.spec = specRes.value;
      changed = true;
    }
  }
  return { changed, value: cur };
}

export function normalizeMixedConcatOperation(
  rawOp: unknown,
  options: { throwAs?: "tool" | "service" } = {},
): { changed: boolean; value: unknown } {
  return inspectOrStripOperationLipSync(rawOp, options.throwAs ?? "tool");
}

export function normalizeRenderProjectInput(rawArgs: unknown): unknown {
  if (!isPlainObject(rawArgs)) return rawArgs;

  const lipChecked = inspectOrStripLegacyLipSync(rawArgs, { throwAs: "tool" });
  const strippedArgs = lipChecked.value as Record<string, unknown>;
  const operationsStripped = lipChecked.changed;

  // 仅当未显式指定 purpose 且未传非空 reviewInputs 时缺省补 "draft"；显式传入 purpose:"production" 等值绝不改写。
  const purposeDefaulted =
    strippedArgs.purpose === undefined
    && (strippedArgs.reviewInputs === undefined || (Array.isArray(strippedArgs.reviewInputs) && strippedArgs.reviewInputs.length === 0));
  const workingArgs: Record<string, unknown> = purposeDefaulted
    ? { ...strippedArgs, purpose: "draft" }
    : strippedArgs;
  if (workingArgs.purpose !== "draft") return strippedArgs;
  if (!Array.isArray(workingArgs.operations) || workingArgs.operations.length !== 1) return workingArgs;

  const rawOp = workingArgs.operations[0];
  if (!isPlainObject(rawOp) || rawOp.baseRevisionId !== undefined) return workingArgs;
  const rawParams = rawOp.parameters;
  if (
    !isPlainObject(rawParams)
    || (rawParams.assembly !== "mixed_concat" && rawParams.assembly !== "code_project" && rawParams.assembly !== "audio_podcast")
  ) {
    return workingArgs;
  }
  const isCodeProject = rawParams.assembly === "code_project";
  const isAudioPodcast = rawParams.assembly === "audio_podcast";

  // 1) 唯一新草稿单操作：仅将误置在根且操作缺少 target 的明确新建 target 移回 operations[0].target。
  const hasRootTarget = Object.hasOwn(workingArgs, "target") && workingArgs.target !== undefined;
  const hasOpTarget = Object.hasOwn(rawOp, "target") && rawOp.target !== undefined;
  let movedRootTarget = false;
  let effectiveTarget: unknown = rawOp.target;
  if (hasRootTarget) {
    if (hasOpTarget || !isCreateTarget(workingArgs.target)) return workingArgs;
    movedRootTarget = true;
    effectiveTarget = workingArgs.target;
  }
  if (!isCreateTarget(effectiveTarget)) return workingArgs;

  // 2) inputSources / reviewInputs 类型保护：显式传入非数组非法类型时原样保留让 Schema 拒绝；仅 undefined 时按空数组派生。
  if (workingArgs.inputSources !== undefined && !Array.isArray(workingArgs.inputSources)) return workingArgs;
  if (workingArgs.reviewInputs !== undefined && !Array.isArray(workingArgs.reviewInputs)) return workingArgs;
  if (!Array.isArray(rawOp.inputs)) return workingArgs;

  const opRevOrder: ArtifactRevisionSource[] = [];
  const opRevByKey = new Map<string, ArtifactRevisionSource>();
  const opRevByArtifact = new Map<string, string>();
  for (const item of rawOp.inputs) {
    if (!validateInputRef(item).ok) return workingArgs;
    const ref = item as InputRef;
    if (ref.kind !== "artifact_revision") continue;
    const key = revKey(ref);
    const existing = opRevByKey.get(key);
    if (existing) {
      if (existing.digest !== ref.digest) return workingArgs;
      continue;
    }
    const existingRev = opRevByArtifact.get(ref.artifactId);
    if (existingRev !== undefined && existingRev !== ref.revisionId) return workingArgs;
    opRevByKey.set(key, ref);
    opRevByArtifact.set(ref.artifactId, ref.revisionId);
    opRevOrder.push(ref);
  }

  const reviewDeclaredRevs = new Map<string, ArtifactRevisionSource>();
  if (Array.isArray(workingArgs.reviewInputs)) {
    for (const entry of workingArgs.reviewInputs) {
      if (!validateReviewInput(entry).ok) continue;
      const src = (entry as ReviewInputInput).source;
      if (src.kind !== "artifact_revision") continue;
      const key = revKey(src);
      const prev = reviewDeclaredRevs.get(key);
      if (prev && prev.digest !== src.digest) {
        reviewDeclaredRevs.delete(key);
        continue;
      }
      reviewDeclaredRevs.set(key, src);
    }
  }

  const rawInputSources: readonly unknown[] = workingArgs.inputSources ?? [];
  const nextInputSources: ContentSourceInput1[] = [];
  const seenSourceByKey = new Map<string, ArtifactRevisionSource>();
  const seenSourceRevByArtifact = new Map<string, string>();
  for (const rawSource of rawInputSources) {
    if (!validateContentSource(rawSource).ok) return workingArgs;
    const src = rawSource as ContentSourceInput1;
    if (src.kind === "message_text") {
      nextInputSources.push(src);
      continue;
    }
    const key = revKey(src);
    const opMatch = opRevByKey.get(key);
    if (opMatch) {
      if (opMatch.digest !== src.digest) return workingArgs;
    } else {
      const opArtifactRev = opRevByArtifact.get(src.artifactId);
      if (opArtifactRev !== undefined && opArtifactRev !== src.revisionId) return workingArgs;
      const reviewMatch = reviewDeclaredRevs.get(key);
      if (!reviewMatch || reviewMatch.digest !== src.digest) return workingArgs;
    }
    const prevRev = seenSourceRevByArtifact.get(src.artifactId);
    if (prevRev !== undefined && prevRev !== src.revisionId) return workingArgs;
    const prev = seenSourceByKey.get(key);
    if (prev) {
      if (prev.digest !== src.digest) return workingArgs;
      continue;
    }
    seenSourceByKey.set(key, src);
    seenSourceRevByArtifact.set(src.artifactId, src.revisionId);
    nextInputSources.push(src);
  }

  let derivedInputSources = false;
  for (const opRev of opRevOrder) {
    const key = revKey(opRev);
    if (seenSourceByKey.has(key)) continue;
    const prevRev = seenSourceRevByArtifact.get(opRev.artifactId);
    if (prevRev !== undefined && prevRev !== opRev.revisionId) return workingArgs;
    seenSourceByKey.set(key, opRev);
    seenSourceRevByArtifact.set(opRev.artifactId, opRev.revisionId);
    nextInputSources.push(opRev);
    derivedInputSources = true;
  }

  if (nextInputSources.length > MAX_RENDER_INPUT_SOURCES) return workingArgs;

  // 3) 确定性纯结构默认值与 RevisionRef 位置精确 InputRef 规范化（不删未知键、不猜媒体或画幅参数）。
  const inputSourcesChanged = workingArgs.inputSources === undefined || derivedInputSources;
  const reviewInputsChanged = workingArgs.reviewInputs === undefined;
  const derivedScope =
    workingArgs.scope === undefined && typeof workingArgs.title === "string" && workingArgs.title.trim().length > 0
      ? workingArgs.title.trim()
      : undefined;
  const operationIdChanged = rawOp.operationId === undefined;
  const outputSlotChanged = rawOp.outputSlot === undefined;
  const formatChanged = !isCodeProject && !isAudioPodcast && rawParams.format === undefined;
  const derivedSegmentIds =
    !isCodeProject
    && !isAudioPodcast
    && rawParams.segmentIds === undefined
    && Array.isArray(rawParams.segments)
    && rawParams.segments.length >= 1
    && rawParams.segments.length <= MAX_MIXED_CONCAT_SEGMENTS
      ? Array.from({ length: rawParams.segments.length }, (_, idx) => `seg_${idx + 1}`)
      : undefined;

  const projectRevisionNorm = isCodeProject && Object.hasOwn(rawParams, "projectRevision")
    ? normalizeExactArtifactRevisionInputRef(rawParams.projectRevision)
    : { changed: false, value: rawParams.projectRevision };
  const subtitlesNorm = !isCodeProject && !isAudioPodcast && Object.hasOwn(rawParams, "subtitles")
    ? normalizeSubtitlesRefs(rawParams.subtitles)
    : { changed: false, value: rawParams.subtitles };
  const visualPatchesNorm = !isCodeProject && !isAudioPodcast && Object.hasOwn(rawParams, "visualPatches")
    ? normalizeArrayItemFieldRefs(rawParams.visualPatches, ["image"])
    : { changed: false, value: rawParams.visualPatches };

  const paramsChanged =
    formatChanged
    || derivedSegmentIds !== undefined
    || projectRevisionNorm.changed
    || subtitlesNorm.changed
    || visualPatchesNorm.changed;
  const opChanged = movedRootTarget || operationIdChanged || outputSlotChanged || paramsChanged;

  if (!operationsStripped && !purposeDefaulted && !opChanged && !inputSourcesChanged && !reviewInputsChanged && derivedScope === undefined) {
    return rawArgs;
  }

  const nextArgs: Record<string, unknown> = { ...workingArgs };
  if (movedRootTarget) {
    delete nextArgs.target;
  }
  if (inputSourcesChanged) {
    nextArgs.inputSources = nextInputSources;
  }
  if (reviewInputsChanged) {
    nextArgs.reviewInputs = [];
  }
  if (derivedScope !== undefined) {
    nextArgs.scope = derivedScope;
  }
  if (opChanged) {
    const nextOp: Record<string, unknown> = { ...rawOp };
    if (movedRootTarget) nextOp.target = effectiveTarget;
    if (operationIdChanged) nextOp.operationId = "op_render_1";
    if (outputSlotChanged) {
      nextOp.outputSlot = isCodeProject
        ? (rawParams.expectedMediaKind === "image_set" ? "cards" : "output")
        : isAudioPodcast
          ? "podcast_audio"
          : "video";
    }
    if (paramsChanged) {
      const nextParams: Record<string, unknown> = { ...rawParams };
      if (formatChanged) nextParams.format = "mp4";
      if (derivedSegmentIds !== undefined) nextParams.segmentIds = derivedSegmentIds;
      if (projectRevisionNorm.changed) nextParams.projectRevision = projectRevisionNorm.value;
      if (subtitlesNorm.changed) nextParams.subtitles = subtitlesNorm.value;
      if (visualPatchesNorm.changed) nextParams.visualPatches = visualPatchesNorm.value;
      nextOp.parameters = nextParams;
    }
    nextArgs.operations = [nextOp];
  }
  return nextArgs;
}

export function prepareRenderProjectArguments(rawArgs: unknown): unknown {
  return normalizeRenderProjectInput(rawArgs);
}

export function preparePlanMixedCutArguments(rawArgs: unknown): unknown {
  return inspectOrStripLegacyLipSync(rawArgs, { throwAs: "tool" }).value;
}

export function preparePrepareProductionArguments(rawArgs: unknown): unknown {
  return inspectOrStripLegacyLipSync(rawArgs, { throwAs: "tool" }).value;
}

export function prepareEditVideoArguments(rawArgs: unknown): unknown {
  if (!isPlainObject(rawArgs)) return rawArgs;
  const lipChecked = inspectOrStripLegacyLipSync(rawArgs, { throwAs: "tool" });
  const baseArgs = lipChecked.value as Record<string, unknown>;

  const clipsNorm = Object.hasOwn(baseArgs, "clips")
    ? normalizeArrayItemFieldRefs(baseArgs.clips, ["source"])
    : { changed: false, value: baseArgs.clips };
  const sourceVideoNorm = Object.hasOwn(baseArgs, "sourceVideo")
    ? normalizeExactArtifactRevisionInputRef(baseArgs.sourceVideo)
    : { changed: false, value: baseArgs.sourceVideo };
  const pictureReplacementsNorm = Object.hasOwn(baseArgs, "pictureReplacements")
    ? normalizeArrayItemFieldRefs(baseArgs.pictureReplacements, ["source"])
    : { changed: false, value: baseArgs.pictureReplacements };

  let musicChanged = false;
  let nextMusic: unknown = baseArgs.music;
  if (Object.hasOwn(baseArgs, "music")) {
    const topMusicNorm = normalizeExactArtifactRevisionInputRef(baseArgs.music);
    if (topMusicNorm.changed) {
      musicChanged = true;
      nextMusic = topMusicNorm.value;
    } else if (isPlainObject(baseArgs.music) && Object.hasOwn(baseArgs.music, "source")) {
      const musicSourceNorm = normalizeExactArtifactRevisionInputRef(baseArgs.music.source);
      if (musicSourceNorm.changed) {
        musicChanged = true;
        nextMusic = { ...baseArgs.music, source: musicSourceNorm.value };
      }
    }
  }

  const subtitlesNorm = Object.hasOwn(baseArgs, "subtitles")
    ? normalizeSubtitlesRefs(baseArgs.subtitles)
    : { changed: false, value: baseArgs.subtitles };
  // 覆盖契约实际字段 visualPatches[].source 以及兼容调用侧可能传入的 visualPatches[].image（保留原键名，不删未知键）。
  const visualPatchesNorm = Object.hasOwn(baseArgs, "visualPatches")
    ? normalizeArrayItemFieldRefs(baseArgs.visualPatches, ["source", "image"])
    : { changed: false, value: baseArgs.visualPatches };

  let sourcesChanged = false;
  let nextSources: unknown = baseArgs.sources;
  if (baseArgs.action === "suggest" && Array.isArray(baseArgs.sources)) {
    const mapped = baseArgs.sources.map(item => {
      const res = normalizeExactArtifactRevisionInputRef(item);
      if (res.changed) sourcesChanged = true;
      return res.value;
    });
    if (sourcesChanged) nextSources = mapped;
  }

  if (
    !clipsNorm.changed
    && !sourceVideoNorm.changed
    && !pictureReplacementsNorm.changed
    && !musicChanged
    && !subtitlesNorm.changed
    && !visualPatchesNorm.changed
    && !sourcesChanged
  ) {
    return lipChecked.changed ? baseArgs : rawArgs;
  }

  const nextArgs: Record<string, unknown> = { ...baseArgs };
  if (clipsNorm.changed) nextArgs.clips = clipsNorm.value;
  if (sourceVideoNorm.changed) nextArgs.sourceVideo = sourceVideoNorm.value;
  if (pictureReplacementsNorm.changed) nextArgs.pictureReplacements = pictureReplacementsNorm.value;
  if (musicChanged) nextArgs.music = nextMusic;
  if (subtitlesNorm.changed) nextArgs.subtitles = subtitlesNorm.value;
  if (visualPatchesNorm.changed) nextArgs.visualPatches = visualPatchesNorm.value;
  if (sourcesChanged) nextArgs.sources = nextSources;
  return nextArgs;
}
