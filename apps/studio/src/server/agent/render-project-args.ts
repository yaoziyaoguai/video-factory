import type { ContentSourceInput1, InputRef, ReviewInputInput, ReviewTarget } from "../../shared/agent/generated/contracts.js";
import { validatorFor } from "./validate.js";

// Pi ToolDefinition.prepareArguments 专用的 render_project 最小参数规范化（schema 校验前执行）：
// 仅限 local draft 单操作 mixed_concat 且明确新建目标（group/item 均为 mode:"create"、无 baseRevisionId 覆写）；
// 复用唯一契约校验器（validatorFor），不另造 schema、不补必填项、不删未知键、不查库、不猜修订。

const MAX_RENDER_INPUT_SOURCES = 64;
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

export function prepareRenderProjectArguments(rawArgs: unknown): unknown {
  if (!isPlainObject(rawArgs) || rawArgs.purpose !== "draft") return rawArgs;
  if (!Array.isArray(rawArgs.operations) || rawArgs.operations.length !== 1) return rawArgs;

  const rawOp = rawArgs.operations[0];
  if (!isPlainObject(rawOp) || rawOp.baseRevisionId !== undefined) return rawArgs;
  if (!isPlainObject(rawOp.parameters) || rawOp.parameters.assembly !== "mixed_concat") return rawArgs;

  // 1) 唯一新草稿单操作：仅将误置在根且操作缺少 target 的明确新建 target 移回 operations[0].target。
  const hasRootTarget = Object.hasOwn(rawArgs, "target") && rawArgs.target !== undefined;
  const hasOpTarget = Object.hasOwn(rawOp, "target") && rawOp.target !== undefined;
  let movedRootTarget = false;
  let effectiveTarget: unknown = rawOp.target;
  if (hasRootTarget) {
    if (hasOpTarget || !isCreateTarget(rawArgs.target)) return rawArgs;
    movedRootTarget = true;
    effectiveTarget = rawArgs.target;
  }
  if (!isCreateTarget(effectiveTarget)) return rawArgs;

  // 2) inputSources 派生：必须已显式提供数组，且 operations[0].inputs 全部合法完整、无摘要或修订冲突。
  if (!Array.isArray(rawArgs.inputSources) || !Array.isArray(rawOp.inputs)) return rawArgs;

  const opRevOrder: ArtifactRevisionSource[] = [];
  const opRevByKey = new Map<string, ArtifactRevisionSource>();
  const opRevByArtifact = new Map<string, string>();
  for (const item of rawOp.inputs) {
    if (!validateInputRef(item).ok) return rawArgs;
    const ref = item as InputRef;
    if (ref.kind !== "artifact_revision") continue;
    const key = revKey(ref);
    const existing = opRevByKey.get(key);
    if (existing) {
      if (existing.digest !== ref.digest) return rawArgs;
      continue;
    }
    const existingRev = opRevByArtifact.get(ref.artifactId);
    if (existingRev !== undefined && existingRev !== ref.revisionId) return rawArgs;
    opRevByKey.set(key, ref);
    opRevByArtifact.set(ref.artifactId, ref.revisionId);
    opRevOrder.push(ref);
  }

  const reviewDeclaredRevs = new Map<string, ArtifactRevisionSource>();
  if (Array.isArray(rawArgs.reviewInputs)) {
    for (const entry of rawArgs.reviewInputs) {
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

  const nextInputSources: ContentSourceInput1[] = [];
  const seenSourceByKey = new Map<string, ArtifactRevisionSource>();
  const seenSourceRevByArtifact = new Map<string, string>();
  for (const rawSource of rawArgs.inputSources) {
    if (!validateContentSource(rawSource).ok) return rawArgs;
    const src = rawSource as ContentSourceInput1;
    if (src.kind === "message_text") {
      nextInputSources.push(src);
      continue;
    }
    const key = revKey(src);
    const opMatch = opRevByKey.get(key);
    if (opMatch) {
      if (opMatch.digest !== src.digest) return rawArgs;
    } else {
      const opArtifactRev = opRevByArtifact.get(src.artifactId);
      if (opArtifactRev !== undefined && opArtifactRev !== src.revisionId) return rawArgs;
      const reviewMatch = reviewDeclaredRevs.get(key);
      if (!reviewMatch || reviewMatch.digest !== src.digest) return rawArgs;
    }
    const prevRev = seenSourceRevByArtifact.get(src.artifactId);
    if (prevRev !== undefined && prevRev !== src.revisionId) return rawArgs;
    const prev = seenSourceByKey.get(key);
    if (prev) {
      if (prev.digest !== src.digest) return rawArgs;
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
    if (prevRev !== undefined && prevRev !== opRev.revisionId) return rawArgs;
    seenSourceByKey.set(key, opRev);
    seenSourceRevByArtifact.set(opRev.artifactId, opRev.revisionId);
    nextInputSources.push(opRev);
    derivedInputSources = true;
  }

  if (nextInputSources.length > MAX_RENDER_INPUT_SOURCES) return rawArgs;
  if (!movedRootTarget && !derivedInputSources) return rawArgs;

  const nextArgs: Record<string, unknown> = { ...rawArgs };
  if (movedRootTarget) {
    delete nextArgs.target;
    nextArgs.operations = [{ ...rawOp, target: effectiveTarget }];
  }
  if (derivedInputSources) {
    nextArgs.inputSources = nextInputSources;
  }
  return nextArgs;
}
