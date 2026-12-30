import { lazy, memo, Suspense, useEffect, useRef, useState, type CSSProperties } from "react";
import type {
  ArtifactHead, ArtifactRevision, AudioSummary, Bootstrap, ContentSource, CreativeProjectContent,
  FileContent, FlowExecutionEvidence, FlowVideoDownloadOption, ImageSetContent, InputRef, MediaContent, ModelBinding,
  OperationSpec, Proposal, ProposalModelLabel, ProviderUsage, RebindProposal, RenderFitMode, RenderParameters, Run, Work,
} from "../../shared/agent/generated/contracts.js";
import { projectFileMime } from "../../shared/agent/project-files.js";
import { AudioSummaryView, MediaSourceDetails } from "./AudioSummaryView.js";
import {
  describeAutoEditHint,
  describeProposalAfterRunBadge,
  getProposalAutoEdit,
  getProposalAutoEditReason,
  resolveUniqueRunningUnknownVideo,
  type ProposalAutoEditReason,
  type ProposalAutoEditState,
  type ProposalWithAutoEdit,
} from "./work-workbench-model.js";
import { runEnded } from "./workspace-state.js";
import { blobUrl, useNearViewport } from "./review-content.js";
import {
  isRetryableRebindError,
  proposalDraftKey,
  proposalRuntimeMeta,
  useProposalClock,
  type ProposalCardData,
  type ProposalRebindBlockKind,
  type ProposalUiDraft,
  type ProposalUiDraftStore,
} from "./proposal-state.js";
export type { ProposalCardData, ProposalUiDraft, ProposalUiDraftStore };
import { RevisionExports } from "./RevisionExports.js";
import { MarkdownBody } from "./markdown.js";

import { subtitleDownloadUrl, type ReviewBuffers } from "./review-edits.js";
import type { RevisionRef } from "../../shared/agent/generated/contracts.js";
const SubtitleTrackPanel = lazy(() => import("./SubtitleTrackPanel.js").then(module => ({ default: module.SubtitleTrackPanel })));


const money = (amount: number) => `¥${(amount / 100).toFixed(2)}`;
const COLAB_CU_BASIS = "按显卡与实际运行时长核算，暂无实测范围";

const RUN_STATE_LABEL = {
  queued: "等待制作", running: "后台制作中", unknown: "结果待核实", cancel_requested: "正在确认取消",
  succeeded: "已完成", failed: "未完成", cancelled: "已停止",
} as const;

const KINDS = { video: "视频", music: "音乐", image: "图片", speech: "配音", render: "合成" };
const FLOW_ORIGINAL_SECONDS = 15;
const MAX_FLOW_ORIGINALS = 8;
const FLOW_UNIT_LABEL = {
  flow_video_credits: "Flow 视频积分",
  flow_music_credits: "Flow Music 积分",
} as const;
const flowUnitLabel = (unit: keyof typeof FLOW_UNIT_LABEL) => FLOW_UNIT_LABEL[unit];
const FIT_LABEL = { contain_pad: "完整画面留边", cover_crop: "居中裁切", blur_backdrop: "模糊背景" } satisfies Record<RenderFitMode, string>;
const MOTION_LABEL = { zoom_in: "推近", zoom_out: "拉远", pan: "平移" };
const OP_STATE_LABEL = { pending: "等待中", running: "进行中", succeeded: "已完成", failed: "未完成", cancelled: "已停止" } as const;

// 步骤命名与冻结规格同序：同 kind 依次编号（如“视频 2”），与 HTTP/SSE/read_run 同一事实。
function operationLabel(operation: Run["operations"][number], all: Run["operations"], originals = false, candidates = false): string {
  if (candidates) return `候选 ${all.indexOf(operation) + 1}`;
  if (originals) return `原片 ${all.indexOf(operation) + 1}`;
  const peers = all.filter(item => item.kind === operation.kind);
  return peers.length > 1 ? `${KINDS[operation.kind]} ${peers.indexOf(operation) + 1}` : KINDS[operation.kind];
}
type RevisionCache = Record<string, ArtifactRevision>;
interface ScopeProps {
  artifacts?: ArtifactHead[] | undefined;
  revisions?: RevisionCache | undefined;
  works?: Work[] | undefined;
  onOpen?: ((id: string, revisionId: string) => void) | undefined;
}

// 交付位置一行（B6）：existing 从当前作品投影读组/事项标签，create 按声明读；不露原始 ID。
// 目标已不存在时返回 null，可否受理仍由服务端 blocker 说明。
function outputTargetLabel(spec: Proposal["spec"], works: Work[]): string | null {
  const declared = "outputTarget" in spec ? spec.outputTarget ?? null : null;
  if (!declared) return null;
  if (declared.group.mode === "existing") {
    const groupId = declared.group.groupId;
    const group = works.find(work => work.id === spec.workId)?.reviewGroups.find(group => group.id === groupId);
    if (!group) return null;
    if (declared.item.mode === "existing") {
      const itemId = declared.item.itemId;
      const item = group.items.find(item => item.id === itemId);
      return item ? `${group.title} · ${item.label}` : null;
    }
    return `${group.title} · ${declared.item.label}`;
  }
  return `${declared.group.title} · ${declared.item.label}`;
}

function revisionLabel(ref: { artifactId: string; revisionId: string }, artifacts: ArtifactHead[], revisions: RevisionCache): string {
  const artifact = artifacts.find(item => item.id === ref.artifactId);
  const revision = revisions[`${ref.artifactId}:${ref.revisionId}`];
  const number = revision?.revisionNumber ?? (artifact?.revisionId === ref.revisionId ? artifact.revisionNumber : null);
  return `${artifact?.title ?? "已选内容"} · ${number ? `v${number}` : "绑定修订待读取"}`;
}
// final render 的视觉槽位：ordered 按 inputs；narrated 按 videoInputSlots；timed/mixed 按 segments。
// code_project 从冻结工程解析，不走输入槽；音乐/配音不计作画面；同一源文件两次引用仍是两个时间线片段。
function finalVisualInputs(spec: Proposal["spec"]): InputRef[] {
  const final = spec.operations.find(op => op.operationId === spec.finalOutput.operationId);
  if (final?.kind !== "render" || final.parameters.assembly === "code_project" || final.parameters.assembly === "audio_podcast") return [];
  const parameters = final.parameters;
  const slots = parameters.assembly === "narrated_concat" ? parameters.videoInputSlots
    : parameters.assembly === "timed_narrated_concat" || parameters.assembly === "mixed_concat" ? parameters.segments.map(segment => segment.inputSlot)
    : final.inputs.map((_, index) => index);
  return slots.map(slot => final.inputs[slot]).filter((ref): ref is InputRef => ref != null && ref.kind !== "text");
}

function inputLabel(ref: InputRef, spec: Proposal["spec"], artifacts: ArtifactHead[], revisions: RevisionCache): string {
  if (ref.kind === "text") return ref.text;
  if (ref.kind === "artifact_revision") {
    // final 视觉槽上的媒体修订也是保留输入（E3）：标签同样标出，与 blob 一致。
    const kept = finalVisualInputs(spec).some(item => item.kind === "artifact_revision"
      && item.artifactId === ref.artifactId && item.revisionId === ref.revisionId);
    return `${kept ? "保留 · " : ""}${revisionLabel(ref, artifacts, revisions)}`;
  }
  if (ref.kind === "operation_output") {
    const op = spec.operations.find(item => item.operationId === ref.producerOperationId);
    const peers = spec.operations.filter(item => item.kind === op?.kind);
    return `${specReusesMedia(spec) ? "重做 · " : ""}本次${op ? KINDS[op.kind] : "生成"}${peers.length > 1 ? ` ${peers.indexOf(op!) + 1}` : ""}产出`;
  }
  if (ref.kind === "project_revision") return `保留 · 工程 · ${revisionLabel(ref.projectRevision, artifacts, revisions)}`;
  const blobs = spec.operations.flatMap(op => op.inputs).filter(input => input.kind === "blob");
  const ids = [...new Set(blobs.map(input => input.kind === "blob" ? input.blobId : null))];
  return `保留 · 已有素材 ${ids.indexOf(ref.blobId) + 1}`;
}

function renderNarrationInput(op: Extract<OperationSpec, { kind: "render" }>): InputRef | undefined {
  const parameters = op.parameters;
  const slot = parameters.assembly === "mixed_concat" ? parameters.narration?.inputSlot
    : parameters.assembly === "ordered_concat" || parameters.assembly === "code_project" || parameters.assembly === "audio_podcast" ? undefined : parameters.narrationInputSlot;
  return slot === undefined ? undefined : op.inputs[slot];
}

// 只按冻结规格区分本次生成与已有媒体，不从客户端递归推导声音内容。
const specReusesMedia = (spec: Proposal["spec"]) => {
  const final = spec.operations.find(op => op.operationId === spec.finalOutput.operationId);
  const narration = final?.kind === "render" ? renderNarrationInput(final) : undefined;
  return finalVisualInputs(spec).some(ref => ref.kind === "blob" || ref.kind === "artifact_revision" || ref.kind === "project_revision")
    || narration?.kind === "blob" || narration?.kind === "artifact_revision" || narration?.kind === "project_revision";
};

interface SourceVideoPlanInfo {
  mode: "edit" | "extend";
  sourceSeconds: number;
  count: number;
}

function sourceVideoPlan(spec: Proposal["spec"]): SourceVideoPlanInfo | null {
  if (spec.operations.length === 0 || spec.operations.length > MAX_FLOW_ORIGINALS) return null;
  if (!spec.operations.every(op =>
    op.kind === "video"
    && op.model.providerId === "flow-browser"
    && (op.parameters.sourceVideoSlot !== undefined || op.parameters.videoMode !== undefined)
    && (op.parameters.videoMode === "edit" || op.parameters.videoMode === "extend")
    && Number.isInteger(op.parameters.durationSeconds)
    && op.parameters.durationSeconds >= 1
    && op.parameters.durationSeconds <= FLOW_ORIGINAL_SECONDS)) {
    return null;
  }
  const videos = spec.operations as Extract<OperationSpec, { kind: "video" }>[];
  const mode = videos[0]!.parameters.videoMode!;
  const sourceSeconds = videos[0]!.parameters.durationSeconds;
  if (!videos.every(op => op.parameters.videoMode === mode && op.parameters.durationSeconds === sourceSeconds)) return null;
  return { mode, sourceSeconds, count: videos.length };
}

function isFlowOriginalPlan(spec: Proposal["spec"]) {
  if (sourceVideoPlan(spec) !== null) return true;
  return spec.operations.length > 0 && spec.operations.length <= MAX_FLOW_ORIGINALS && spec.operations.every(op =>
    op.kind === "video" && op.model.providerId === "flow-browser" && op.parameters.durationSeconds === FLOW_ORIGINAL_SECONDS);
}

function singleShotCandidatePlan(spec: Proposal["spec"]): {
  count: number;
  shotSeconds: number;
  sourceVideoMode: "edit" | "extend" | null;
} | null {
  if (spec.operations.length < 2 || spec.operations.length > 4) return null;
  if (!spec.operations.every(op => op.kind === "video")) return null;
  const videos = spec.operations as Extract<OperationSpec, { kind: "video" }>[];
  const shotSeconds = videos[0]!.parameters.durationSeconds;
  if (!videos.every(op => op.parameters.durationSeconds === shotSeconds)) return null;
  const hasCandidateOpId = videos.some(op => op.operationId.startsWith("flow-cand-") || op.operationId.startsWith("cand-"));
  const scopeText = "scope" in spec ? spec.scope : "";
  const hasCandidateNote = /单镜(?:生成)?\s*\d+\s*个候选版本/u.test(`${scopeText}\n${spec.title}`);
  const srcPlan = sourceVideoPlan(spec);
  if (!hasCandidateOpId && !hasCandidateNote && !srcPlan) return null;
  return { count: videos.length, shotSeconds, sourceVideoMode: srcPlan?.mode ?? null };
}

function singleShotCandidateRun(
  run: Run,
  proposal: Proposal | null | undefined,
): { count: number; shotSeconds: number | null; sourceVideoMode: "edit" | "extend" | null } | null {
  if (proposal) {
    const plan = singleShotCandidatePlan(proposal.spec);
    if (plan && plan.count === run.operations.length) return plan;
    return null;
  }
  const ops = run.operations;
  if (run.origin.kind !== "proposal" || ops.length < 2 || ops.length > 4 || !ops.every(op => op.kind === "video")) return null;
  if (!ops.some(op => op.operationId.startsWith("flow-cand-") || op.operationId.startsWith("cand-"))) return null;
  const durations = ops
    .map(op => op.media?.durationMs ?? op.usage?.mediaDurationMs)
    .filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms > 0)
    .map(ms => Math.round(ms / 1000));
  const distinct = [...new Set(durations)];
  // 刷新缺原提案时，仅当全部已实测候选均为标准 15s 才标“每版 15 秒”；延伸等超 15s 产出不推算固定每版时长。
  const fixedSeconds = distinct.length === 1 && distinct[0] === FLOW_ORIGINAL_SECONDS ? distinct[0]! : null;
  return { count: ops.length, shotSeconds: fixedSeconds, sourceVideoMode: null };
}

function FlowOriginalSummary({
  count,
  showHint = true,
  autoEdit = null,
  autoEditReason = null,
  context = "proposal",
  proposalAccepted = false,
  hasSucceededOriginals = false,
  isCandidate = false,
  candidateSeconds = null,
  sourceVideoMode = null,
  sourceSeconds = null,
  actualDurationOnly = false,
}: {
  count: number;
  showHint?: boolean;
  autoEdit?: ProposalAutoEditState | null;
  autoEditReason?: ProposalAutoEditReason | null;
  context?: "proposal" | "run";
  proposalAccepted?: boolean;
  hasSucceededOriginals?: boolean;
  isCandidate?: boolean;
  candidateSeconds?: number | null;
  sourceVideoMode?: "edit" | "extend" | null;
  sourceSeconds?: number | null;
  actualDurationOnly?: boolean;
}) {
  let headline: string;
  if (isCandidate || candidateSeconds !== null) {
    if (sourceVideoMode === "edit") {
      headline = `单镜生成 ${count} 个候选版本 · 基于同一条${sourceSeconds !== null ? ` ${sourceSeconds} 秒` : ""}源片编辑（各独立报价与回执，不累加为总时长）`;
    } else if (sourceVideoMode === "extend") {
      headline = `单镜生成 ${count} 个候选版本 · 基于同一条${sourceSeconds !== null ? ` ${sourceSeconds} 秒` : ""}源片延伸（延伸后按各版实际产出时长，独立报价与回执，不累加为总时长）`;
    } else {
      headline = `单镜生成 ${count} 个候选版本${candidateSeconds !== null ? ` · 每版 ${candidateSeconds} 秒` : ""}（独立报价与回执，不累加为总时长）`;
    }
  } else if (sourceVideoMode === "edit") {
    headline = `源视频编辑${sourceSeconds !== null ? ` · 源片 ${sourceSeconds} 秒` : ""}（产出 ${count} 条原片）`;
  } else if (sourceVideoMode === "extend") {
    headline = `源视频延伸${sourceSeconds !== null ? ` · 源片 ${sourceSeconds} 秒` : ""}（延伸后按实际产出时长）`;
  } else if (actualDurationOnly) {
    headline = `生成 ${count} 条原片（按实际产出时长）`;
  } else {
    headline = `生成 ${count} 条原片 · 每条 ${FLOW_ORIGINAL_SECONDS} 秒`;
  }
  return <>
    <p className="agent-proposal-final">{headline}</p>
    {showHint ? <p className="agent-operation-order">{describeAutoEditHint(autoEdit, context, { proposalAccepted, hasSucceededOriginals, reason: autoEditReason })}</p> : null}
  </>;
}

function renderSummary(parameters: RenderParameters): string {
  if (parameters.assembly === "code_project") return `工程渲染 · ${parameters.expectedMediaKind === "video"
    ? `${parameters.width}×${parameters.height} · ${parameters.fps} fps · MP4`
    : parameters.expectedMediaKind === "image" ? `${parameters.width}×${parameters.height} · ${parameters.format.toUpperCase()}`
    : parameters.expectedMediaKind === "image_set" ? `${parameters.outputPaths.length} 张套图 · ${parameters.width}×${parameters.height} · ${parameters.format.toUpperCase()}`
    : `${parameters.sampleRate} Hz · ${parameters.channels} 声道 · ${parameters.format.toUpperCase()}`}`;
  if (parameters.assembly === "audio_podcast") {
    return `播客音频合成 · ${parameters.segments.length} 段 · ${parameters.targetLufs ?? -16} LUFS · ${parameters.sampleRate ?? 44100} Hz · ${(parameters.format ?? "mp3").toUpperCase()}`;
  }
  return `${parameters.width}×${parameters.height} · ${parameters.fps} fps · MP4 · ${
    parameters.assembly === "ordered_concat"
      ? `顺序拼接 · ${parameters.audioMode === "preserve" ? "保留镜头原声" : "全片静音"}`
      : parameters.assembly === "mixed_concat" ? "画面与声音混合成片"
      : `${parameters.assembly === "narrated_concat" ? "旁白成片" : "旁白定时成片"} · 旁白替换原声`}`;
}
function operationSummary(op: OperationSpec): string {
  if (op.kind === "video") {
    const p = op.parameters;
    const modeLabel = p.videoMode === "edit"
      ? "源视频编辑"
      : p.videoMode === "extend"
        ? "源视频延伸"
        : p.referenceImageSlots?.length
          ? `参考图 ${p.referenceImageSlots.length} 张`
          : p.firstFrameSlot !== undefined && p.lastFrameSlot !== undefined
            ? "首尾帧"
            : p.firstFrameSlot !== undefined
              ? "首帧图生"
              : p.lastFrameSlot !== undefined
                ? "尾帧图生"
                : undefined;
    const outputCount = op.externalQuote?.outputCount ?? p.outputCount;
    const countLabel = outputCount !== undefined
      ? (outputCount > 1 ? `页面产出 ${outputCount} 条（取 1 条入库）` : "单次产出 1 条")
      : undefined;
    const resolution = op.model.providerId === "flow-browser" && op.model.modelId === "omni-flash-1.2"
      && p.resolution.toLowerCase() === "720p"
      ? p.hdMaxCredits !== undefined
        ? p.hdMaxCredits > 0
          ? `原生720p，优先下载官方1080p（最多另用 ${p.hdMaxCredits} 积分）`
          : "原生720p，优先下载官方1080p（额外 0 积分）"
        : "原生720p，优先下载官方1080p"
      : p.resolution;
    const durationLabel = p.videoMode === "edit"
      ? `源片 ${p.durationSeconds} 秒`
      : p.videoMode === "extend"
        ? `源片 ${p.durationSeconds} 秒（延伸后按实际产出时长）`
        : `${p.durationSeconds} 秒`;
    return [
      modeLabel,
      durationLabel,
      p.aspectRatio,
      resolution,
      p.audioMode === "none" ? "无声" : "原生音频",
      countLabel,
    ].filter(Boolean).join(" · ");
  }
  if (op.kind === "music") {
    const outputCount = op.externalQuote?.outputCount ?? op.parameters.outputCount ?? 1;
    return [
      op.parameters.format.toUpperCase(),
      op.parameters.instrumental ? "纯音乐" : undefined,
      op.parameters.durationSeconds !== undefined
        ? `目标 ${op.parameters.durationSeconds} 秒（可能返回完整曲目）` : undefined,
      outputCount > 1 ? `页面产出 ${outputCount} 首（取 1 首入库）` : "单次产出 1 首",
    ].filter(Boolean).join(" · ");
  }
  if (op.kind === "render") return renderSummary(op.parameters);
  if (op.kind === "image") return `${op.parameters.aspectRatio} · ${op.parameters.resolution}`;
  return `${op.parameters.voiceId} · ${op.parameters.format}`;
}

function canvasLabel(parameters: Exclude<RenderParameters, { assembly: "code_project" | "audio_podcast" }>): string {
  let a = parameters.width, b = parameters.height;
  while (b) [a, b] = [b, a % b];
  return `${parameters.width / a}:${parameters.height / a} · ${parameters.width}×${parameters.height} · ${parameters.fps} fps · ${FIT_LABEL[parameters.fitMode ?? "contain_pad"]}`;
}

// 逐镜覆盖只放在相应镜头之后，成片通用画幅在提案开头展示。
function renderSegmentLabel(segment: Extract<RenderParameters, { assembly: "timed_narrated_concat" | "mixed_concat" }>["segments"][number]): string {
  const timing = segment.kind === "video"
    ? `视频 ${(segment.startMs / 1000).toFixed(1)}s 起 ${(segment.durationMs / 1000).toFixed(1)}s`
    : `静帧 ${(segment.durationMs / 1000).toFixed(1)}s`;
  const motion = segment.kind === "image" && segment.kenBurns && segment.kenBurns !== "none" ? MOTION_LABEL[segment.kenBurns] : null;
  return [timing, segment.fitMode && FIT_LABEL[segment.fitMode], motion].filter(Boolean).join(" · ");
}

function slotFitLabel(parameters: RenderParameters, slot: number): string {
  if (parameters.assembly !== "ordered_concat" && parameters.assembly !== "narrated_concat") return "";
  const style = parameters.visualStyles?.find(item => item.inputSlot === slot);
  return style ? ` · ${FIT_LABEL[style.fitMode]}` : "";
}

function VideoAnchors({ spec, works, artifacts, revisions, onOpen }: {
  spec: Proposal["spec"]; works: Work[]; artifacts: ArtifactHead[]; revisions: RevisionCache; onOpen: ScopeProps["onOpen"];
}) {
  const videos = spec.operations.filter(op => op.kind === "video");
  const candidatePlan = singleShotCandidatePlan(spec);
  const groups = works.find(work => work.id === spec.workId)?.reviewGroups;
  return videos.map((op, index) => {
    const { firstFrameSlot, lastFrameSlot, referenceImageSlots, sourceVideoSlot, videoMode } = op.parameters;
    const anchors: { label: string; slot: number; isImage: boolean }[] = [];
    if (sourceVideoSlot !== undefined) {
      anchors.push({ label: videoMode === "extend" ? "源视频（延伸）" : "源视频（编辑）", slot: sourceVideoSlot, isImage: false });
    }
    if (firstFrameSlot !== undefined) anchors.push({ label: "首帧参考", slot: firstFrameSlot, isImage: true });
    if (lastFrameSlot !== undefined) anchors.push({ label: "尾帧参考", slot: lastFrameSlot, isImage: true });
    for (const slot of referenceImageSlots ?? []) anchors.push({ label: "参考图", slot, isImage: true });
    if (!anchors.length) return null;
    const itemNoun = candidatePlan ? "候选" : "镜头";
    const groupSuffix = sourceVideoSlot !== undefined && anchors.every(a => !a.isImage) ? "源视频" : "参考图";
    return <div className="agent-video-anchors" key={op.operationId} role="group" aria-label={`${itemNoun} ${index + 1} ${groupSuffix}`}>
      {videos.length > 1 ? <strong>{itemNoun} {index + 1}</strong> : null}
      {anchors.map(({ slot, label, isImage }) => {
        const source = op.inputs[slot];
        if (!source) return null;
        const key = `${label}:${slot}`;
        if (source.kind === "artifact_revision") {
          const revision = revisions[`${source.artifactId}:${source.revisionId}`];
          const head = artifacts.find(artifact => artifact.id === source.artifactId);
          const version = revision?.revisionNumber ?? (head?.revisionId === source.revisionId ? head.revisionNumber : null);
          const matches = (ref: ContentSource | null) => ref?.kind === "artifact_revision" && ref.artifactId === source.artifactId && ref.revisionId === source.revisionId;
          const frozen = "reviewInputs" in spec ? spec.reviewInputs.filter(input => matches(input.source)) : [];
          const candidates = groups?.flatMap(group => group.items.filter(item => frozen.length
            ? frozen.some(input => input.groupId === group.id && input.itemId === item.id)
            : matches(item.approved) || matches(item.draft)));
          const item = candidates?.length === 1 ? candidates[0] : undefined;
          const roleLabel = label === "参考图" && item?.role === "character" ? "角色参考" : label === "参考图" && item?.role === "scene" ? "场景参考" : label;
          const content = revision?.content;
          const thumb = isImage && content?.format === "media" && content.mimeType.startsWith("image/")
            ? blobUrl(content.blobId)
            : isImage && content?.format === "image_set" && content.items[0]
              ? blobUrl(content.items[0].blobId)
              : null;
          const caption = `${roleLabel}：${item?.label ?? head?.title ?? (isImage ? "图片" : "视频")} · ${version === null ? "绑定修订待读取" : `v${version}`}`;
          return <button type="button" key={key} disabled={!onOpen} onClick={() => onOpen?.(source.artifactId, source.revisionId)}>
            {thumb ? <img src={thumb} alt="" loading="lazy" /> : null}<span>{caption}</span>
          </button>;
        }
        return <span key={key}>{isImage && source.kind === "blob" ? <img src={blobUrl(source.blobId)} alt="" loading="lazy" /> : null}
          <span>{label}：{inputLabel(source, spec, artifacts, revisions)}</span></span>;
      })}
    </div>;
  });
}

type MediaKind = "image" | "video" | "music" | "speech";
type MediaOperationSpec = Exclude<OperationSpec, { kind: "render" }>;
type PoolModelEntry = Bootstrap["models"][number];

const MEDIA_KIND_ORDER: readonly MediaKind[] = ["video", "music", "image", "speech"];

function sameBinding(a: ModelBinding | null | undefined, b: ModelBinding | null | undefined): boolean {
  if (!a || !b) return false;
  return a.providerId === b.providerId
    && a.modelId === b.modelId
    && a.connectionId === b.connectionId
    && a.configurationRevisionId === b.configurationRevisionId;
}

function modelLabelOf(
  binding: ModelBinding | null | undefined,
  spec: Proposal["spec"],
  poolModels: readonly PoolModelEntry[],
): { connectionName: string; modelName: string; full: string; costSummary?: string; externalUnit?: ProposalModelLabel["externalUnit"]; defaultVoiceId?: string } {
  if (!binding) return { connectionName: "", modelName: "未选定模型", full: "未选定模型" };
  const fromSpec = "modelLabels" in spec
    ? spec.modelLabels?.find(item => item.configurationRevisionId === binding.configurationRevisionId)
    : undefined;
  const fromPool = poolModels.find(item => sameBinding(item.binding, binding));
  const connectionName = fromSpec?.connectionName ?? fromPool?.connectionName ?? (
    binding.providerId === "ark" ? "火山方舟"
      : binding.providerId === "colab" ? "Google Colab"
      : binding.providerId === "flow-browser" ? "Google Flow"
      : binding.providerId === "minimax" ? "MiniMax"
      : binding.providerId === "wan" ? "万相"
      : binding.providerId === "openai" ? "OpenAI"
      : binding.providerId === "edge-tts" ? "免费服务"
      : binding.providerId
  );
  const modelName = fromSpec?.modelName ?? fromPool?.name ?? binding.modelId;
  const costSummary = fromSpec?.costSummary ?? fromPool?.costSummary;
  const externalUnit = fromSpec?.externalUnit ?? fromPool?.externalUnit;
  const defaultVoiceId = fromSpec?.defaultVoiceId ?? fromPool?.defaultVoiceId;
  return {
    connectionName,
    modelName,
    full: connectionName ? `${connectionName} · ${modelName}` : modelName,
    ...(costSummary !== undefined ? { costSummary } : {}),
    ...(externalUnit !== undefined ? { externalUnit } : {}),
    ...(defaultVoiceId !== undefined ? { defaultVoiceId } : {}),
  };
}

function voiceLabelOf(voiceId: string, binding: ModelBinding, poolModels: readonly PoolModelEntry[]): string {
  const poolEntry = poolModels.find(item => sameBinding(item.binding, binding));
  const matched = poolEntry?.voices?.find(v => v.id === voiceId);
  if (matched) return matched.label;
  const fallbackLabels: Record<string, string> = {
    "Chinese (Mandarin)_Gentleman": "温润男声 · 普通话",
    "Chinese (Mandarin)_News_Anchor": "新闻女声 · 普通话",
    "Chinese (Mandarin)_Warm_Bestie": "温暖女声 · 普通话",
    "Chinese (Mandarin)_Radio_Host": "电台男声 · 普通话",
    "zh-CN-XiaoxiaoNeural": "晓晓 · 中文女声",
    "zh-CN-YunxiNeural": "云希 · 中文男声",
    "zh-CN-YunyangNeural": "云扬 · 新闻播报",
    "zh-CN-XiaoyiNeural": "晓伊 · 活泼女声",
    "en-US-AriaNeural": "Aria · 英文女声",
    "en-US-GuyNeural": "Guy · 英文男声",
    marin: "Marin · 自然声线",
  };
  return fallbackLabels[voiceId] ?? voiceId;
}

function operationCompatibilityReason(entry: PoolModelEntry, op: MediaOperationSpec): string | null {
  if (entry.availability !== "configured") return "尚未完成配置";
  if (op.kind === "speech" && op.parameters.rate && op.parameters.rate !== "+0%" && entry.binding.providerId !== "edge-tts") {
    return "自定义语速仅 Edge 免费配音支持 — 请回对话调整";
  }
  if (op.kind === "video") {
    const p = op.parameters;
    const isSourceVideo = p.sourceVideoSlot !== undefined || p.videoMode !== undefined;
    if (isSourceVideo && entry.binding.providerId !== "flow-browser") {
      return "源视频编辑或延伸仅 Google Flow 支持 — 请回对话调整";
    }
    if (entry.binding.providerId === "flow-browser") {
      if (isSourceVideo && (p.firstFrameSlot !== undefined || p.lastFrameSlot !== undefined || p.referenceImageSlots?.length)) {
        return "Flow 源视频不能与首尾帧或参考图混用 — 请回对话调整";
      }
      if ((p.referenceImageSlots?.length ?? 0) > 3) {
        return "Flow 每次最多支持 3 张参考图 — 请回对话调整";
      }
      if (p.lastFrameSlot !== undefined && p.firstFrameSlot === undefined) {
        return "Flow 尾帧须与首帧一起使用 — 请回对话调整";
      }
      if (p.referenceImageSlots?.length && (p.firstFrameSlot !== undefined || p.lastFrameSlot !== undefined)) {
        return "Flow 首尾帧与参考图不能混用 — 请回对话调整";
      }
      const mediaSlots = [
        ...(p.firstFrameSlot !== undefined ? [p.firstFrameSlot] : []),
        ...(p.lastFrameSlot !== undefined ? [p.lastFrameSlot] : []),
        ...(p.referenceImageSlots ?? []),
        ...(p.sourceVideoSlot !== undefined ? [p.sourceVideoSlot] : []),
      ];
      if (mediaSlots.some(slot => op.inputs[slot]?.kind === "operation_output")) {
        return "Flow 仅支持已存在的图片或视频，不支持上游待生成产出 — 请回对话调整";
      }
    } else if (p.lastFrameSlot !== undefined && p.firstFrameSlot === undefined && entry.binding.providerId !== "minimax") {
      return "尾帧须与首帧一起使用 — 请回对话调整";
    }
  }
  const cap = entry.capabilitySummary;
  if (!cap) return null;
  if (op.kind === "video") {
    const p = op.parameters;
    if (cap.requiresFirstFrame && p.firstFrameSlot === undefined) {
      return "需单张首帧图 — 请回对话上传或审阅分镜";
    }
    if (cap.supportsReferenceImages === false && (p.referenceImageSlots?.length || p.lastFrameSlot !== undefined)) {
      return "不支持尾帧或多参考图 — 请回对话调整";
    }
    if (cap.supportsReferenceImages === false && !cap.requiresFirstFrame && p.firstFrameSlot !== undefined && entry.binding.providerId !== "colab") {
      return "不支持参考图或关键帧输入 — 请回对话调整";
    }
    const isFlowSourceVideo = entry.binding.providerId === "flow-browser" && (p.sourceVideoSlot !== undefined || p.videoMode !== undefined);
    const legacyFlow = p.durationSeconds === 8 && op.model.providerId === "flow-browser" && sameBinding(op.model, entry.binding);
    if (isFlowSourceVideo) {
      if (!Number.isInteger(p.durationSeconds) || p.durationSeconds < 1 || p.durationSeconds > FLOW_ORIGINAL_SECONDS) {
        return `Flow 源视频仅支持 1–${FLOW_ORIGINAL_SECONDS}s（当前 ${p.durationSeconds}s）— 请回对话调整`;
      }
    } else if (!legacyFlow && cap.durationSecondsMin !== undefined && cap.durationSecondsMax !== undefined) {
      if (p.durationSeconds < cap.durationSecondsMin || p.durationSeconds > cap.durationSecondsMax) {
        const range = cap.durationSecondsMin === cap.durationSecondsMax
          ? `固定 ${cap.durationSecondsMin}s`
          : `${cap.durationSecondsMin}–${cap.durationSecondsMax}s`;
        return `仅支持 ${range}（当前 ${p.durationSeconds}s）— 请回对话调整`;
      }
    }
    if (cap.resolutions?.length) {
      const normalized = p.resolution.toLowerCase();
      const allowed = cap.resolutions.map(r => r.toLowerCase());
      if (!allowed.includes(normalized)) {
        return `需 ${cap.resolutions.join("/")}（当前 ${p.resolution}）— 请回对话调整`;
      }
    }
    if (cap.aspectRatios?.length && !cap.aspectRatios.includes(p.aspectRatio)) {
      return `不支持 ${p.aspectRatio} 画幅 — 请回对话调整`;
    }
    if (cap.audioModes?.length && !cap.audioModes.includes(p.audioMode)) {
      return `仅支持${cap.audioModes.includes("native") ? "原生音画" : "静音"} — 请回对话调整`;
    }
  }
  if (op.kind === "image" && cap.aspectRatios?.length && !cap.aspectRatios.includes(op.parameters.aspectRatio)) {
    return `不支持 ${op.parameters.aspectRatio} 画幅 — 请回对话调整`;
  }
  if (op.kind === "music" && cap.formats?.length && !cap.formats.includes(op.parameters.format)) {
    return `仅支持 ${cap.formats.map(f => f.toUpperCase()).join("/")}（当前 ${op.parameters.format.toUpperCase()}）— 请回对话调整`;
  }
  return null;
}

function batchCompatibilityReason(entry: PoolModelEntry, ops: readonly MediaOperationSpec[]): string | null {
  for (const op of ops) {
    const reason = operationCompatibilityReason(entry, op);
    if (reason) return reason;
  }
  return null;
}

// 多镜头平局时（如双镜头单改第 1 镜为 1:1），优先把未被卡片单独覆盖（非 card_selected）或匹配原默认的修订判为主选。
function choosePrimaryRevision(
  ops: readonly MediaOperationSpec[],
  selectionSources: ReadonlyMap<string, string>,
  defaultBinding: ModelBinding | null | undefined,
): string {
  const stats = new Map<string, { count: number; nonOverridden: number; isDefault: number }>();
  for (const op of ops) {
    const rev = op.model.configurationRevisionId;
    const prev = stats.get(rev) ?? { count: 0, nonOverridden: 0, isDefault: defaultBinding && sameBinding(op.model, defaultBinding) ? 1 : 0 };
    prev.count += 1;
    if (selectionSources.get(op.operationId) !== "card_selected") prev.nonOverridden += 1;
    stats.set(rev, prev);
  }
  return [...stats.entries()].sort((a, b) =>
    b[1].count - a[1].count
    || b[1].nonOverridden - a[1].nonOverridden
    || b[1].isDefault - a[1].isDefault,
  )[0]![0];
}

function operationDisplayName(op: OperationSpec, all: readonly OperationSpec[], reuses: boolean): string {
  if (op.kind === "render") return reuses ? "重新合成" : KINDS.render;
  const peers = all.filter(item => item.kind === op.kind);
  return peers.length > 1 ? `${KINDS[op.kind]} ${peers.indexOf(op) + 1}` : KINDS[op.kind];
}

function ModelPoolSelect({
  id,
  label,
  currentBinding,
  isPendingSelection,
  defaultBinding,
  poolOptions,
  targetOps,
  disabled,
  spec,
  allPoolModels,
  onSelect,
}: {
  id: string;
  label: string;
  currentBinding: ModelBinding | null;
  isPendingSelection: boolean;
  defaultBinding: ModelBinding | null | undefined;
  poolOptions: readonly PoolModelEntry[];
  targetOps: readonly MediaOperationSpec[];
  disabled: boolean;
  spec: Proposal["spec"];
  allPoolModels: readonly PoolModelEntry[];
  onSelect: (entry: PoolModelEntry) => void;
}) {
  const currentInPool = currentBinding ? poolOptions.some(item => sameBinding(item.binding, currentBinding)) : false;
  const selectValue = isPendingSelection || !currentBinding ? "" : currentBinding.configurationRevisionId;
  const currentLabel = modelLabelOf(currentBinding, spec, allPoolModels);
  return <label className="agent-pool-select-field" htmlFor={id}>
    <span>{label}</span>
    <select
      id={id}
      aria-label={label}
      value={selectValue}
      disabled={disabled || poolOptions.length === 0}
      onChange={event => {
        const chosen = poolOptions.find(item => item.binding.configurationRevisionId === event.target.value);
        if (chosen) onSelect(chosen);
      }}
    >
      {isPendingSelection ? <option value="" disabled>请选择本次使用的模型…</option> : null}
      {!isPendingSelection && currentBinding && !currentInPool ? (
        <option value={currentBinding.configurationRevisionId} disabled>
          {currentLabel.full}（已停用 · 请改选可用模型）
        </option>
      ) : null}
      {poolOptions.map(entry => {
        const reason = batchCompatibilityReason(entry, targetOps);
        const isDef = defaultBinding ? sameBinding(entry.binding, defaultBinding) : entry.isDefault;
        const connPrefix = entry.connectionName ? `${entry.connectionName} · ` : "";
        const costSuffix = entry.costSummary ? ` · ${entry.costSummary}` : "";
        const badgeSuffix = isDef ? " [默认]" : "";
        return (
          <option
            key={entry.binding.configurationRevisionId}
            value={entry.binding.configurationRevisionId}
            disabled={Boolean(reason)}
          >
            {connPrefix}{entry.name}{costSuffix}{badgeSuffix}{reason ? `（不可用：${reason}）` : ""}
          </option>
        );
      })}
    </select>
  </label>;
}

function ProposalScope({
  spec,
  simulated,
  audioSummary,
  artifacts = [],
  revisions = {},
  works = [],
  onOpen,
  canEditModels = false,
  rebinding = false,
  poolModels = [],
  onRebindOperation,
  initialScopeOpen = false,
  onScopeOpenChange,
}: ScopeProps & {
  spec: Proposal["spec"];
  simulated: boolean;
  audioSummary?: AudioSummary | undefined;
  canEditModels?: boolean;
  rebinding?: boolean;
  poolModels?: readonly PoolModelEntry[];
  onRebindOperation?: ((op: MediaOperationSpec, model: ModelBinding, voiceId?: string) => void) | undefined;
  initialScopeOpen?: boolean;
  onScopeOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const final = spec.operations.find(item => item.operationId === spec.finalOutput.operationId);
  const originals = isFlowOriginalPlan(spec);
  const candidatePlan = singleShotCandidatePlan(spec);
  const [scopeOpen, setScopeOpen] = useState(initialScopeOpen);
  const reuses = specReusesMedia(spec);
  const targetLine = outputTargetLabel(spec, works);
  const defaultsMap = "defaultsAtPrepare" in spec ? spec.defaultsAtPrepare : undefined;
  const sourceMap = new Map(
    ("selectionSources" in spec ? spec.selectionSources ?? [] : []).map(item => [item.operationId, item.source]),
  );
  // 保留/重做摘要（B4/E3）：只统计 final render 的视觉输入与旁白，从冻结规格直接数出来。
  let keptLine: string | null = null;
  if (final?.kind === "render" && reuses && final.parameters.assembly !== "code_project") {
    const visual = finalVisualInputs(spec);
    const kept = visual.filter(ref => ref.kind !== "operation_output").length;
    const redone = visual.length - kept;
    const narration = renderNarrationInput(final);
    const parts = [`保留 ${kept} 段`, `重做 ${redone} 段`];
    if (narration && narration.kind !== "text") parts.push(final.parameters.assembly === "mixed_concat"
      ? narration.kind === "operation_output" ? "新配音" : "复用配音"
      : narration.kind === "operation_output" ? "重做旁白" : "复用旁白");
    if (final.parameters.assembly === "mixed_concat") parts.push("本地重合成");
    keptLine = parts.join(" · ");
  }
  return <>
    {!originals && !candidatePlan ? <p className="agent-proposal-final">最终产出：{final?.kind === "render"
      ? final.parameters.assembly === "code_project" ? `工程产出${reuses ? " · 重新渲染" : ""}`
      : `视频成片${reuses ? " · 重新合成" : ""}` : final ? KINDS[final.kind] : "作品"}</p> : null}
    {final?.kind === "render" && final.parameters.assembly !== "code_project" && final.parameters.assembly !== "audio_podcast" ? <p className="agent-operation-order">{canvasLabel(final.parameters)}</p> : null}
    {!originals && !candidatePlan && targetLine ? <p className="agent-operation-order">交付到：{targetLine}</p> : null}
    <VideoAnchors spec={spec} works={works} artifacts={artifacts} revisions={revisions} onOpen={onOpen} />
    {keptLine ? <p className="agent-operation-order">{keptLine}</p> : null}
    {audioSummary ? <AudioSummaryView summary={audioSummary} />
      : final?.kind === "render" && final.parameters.assembly === "code_project" ? null
      : final?.kind === "render" && final.parameters.assembly === "audio_podcast" ? <p className="agent-operation-order">声音：{final.parameters.segments.length} 段播客音频拼接 · {final.parameters.targetLufs ?? -16} LUFS 响度标准化{final.parameters.music ? " · 含背景配乐" : ""}</p>
      : final?.kind === "render" && final.parameters.assembly === "mixed_concat" ? <p className="agent-model-note">本次声音摘要暂不可读。</p>
      : final?.kind === "render" ? <p className="agent-operation-order">声音：{final.parameters.assembly === "ordered_concat"
        ? final.parameters.audioMode === "preserve" ? "保留镜头原声，无音轨片段补等长静音" : "全片静音，不保留镜头原声"
        : final.parameters.assembly === "timed_narrated_concat" ? "旁白替换原声；旁白不足补静音，超出画面时长则不生成"
        : "旁白替换原声；保留完整内容，必要时停留尾帧或补静音"}</p>
      : final?.kind === "video" && !originals && !candidatePlan ? <p className="agent-operation-order">声音：{final.parameters.audioMode === "native" ? "原生音频" : "全片静音"}</p> : null}
    {spec.operations.filter(op => op.kind === "render").map(op => <p className="agent-operation-order" key={op.operationId}>
      {op.parameters.assembly === "code_project" ? <>工程渲染：输出 {op.parameters.expectedMediaKind === "image_set" ? `${op.parameters.outputPaths.length} 张套图（${op.parameters.outputPaths[0]}${op.parameters.outputPaths.length > 1 ? " 等" : ""}）` : op.parameters.outputPath} · {op.parameters.expectedMediaKind === "video" ? "视频" : op.parameters.expectedMediaKind === "image" ? "图片" : op.parameters.expectedMediaKind === "image_set" ? "套图" : "音频"}</>
        : op.parameters.assembly === "audio_podcast" ? <>播客拼接：{op.parameters.segments.map(seg => `${seg.speaker ? `${seg.speaker}：` : ""}${inputLabel(op.inputs[seg.inputSlot]!, spec, artifacts, revisions)}`).join(" → ")}{op.parameters.music ? ` · 配乐：${inputLabel(op.inputs[op.parameters.music.inputSlot]!, spec, artifacts, revisions)}` : null}</>
        : op.parameters.assembly === "mixed_concat" || op.parameters.assembly === "timed_narrated_concat"
        ? <>镜头顺序：{op.parameters.segments.map(segment =>
          `${renderSegmentLabel(segment)}（${inputLabel(op.inputs[segment.inputSlot]!, spec, artifacts, revisions)}）`).join(" → ")}{op.parameters.assembly === "timed_narrated_concat" ? ` · 旁白：${inputLabel(op.inputs[op.parameters.narrationInputSlot]!, spec, artifacts, revisions)}` : null}</>
        : op.parameters.assembly === "narrated_concat"
        ? <>画面顺序：{op.parameters.videoInputSlots.map(slot => inputLabel(op.inputs[slot]!, spec, artifacts, revisions) + slotFitLabel(op.parameters, slot)).join(" → ")} · 旁白：{inputLabel(op.inputs[op.parameters.narrationInputSlot]!, spec, artifacts, revisions)}</>
        : <>拼接顺序：{op.inputs.map((ref, slot) => inputLabel(ref, spec, artifacts, revisions) + slotFitLabel(op.parameters, slot)).join(" → ")}</>}
    </p>)}
    <details className="agent-scope-details" open={scopeOpen} onToggle={event => {
      if (event.target !== event.currentTarget) return;
      const open = event.currentTarget.open;
      setScopeOpen(open);
      onScopeOpenChange?.(open);
    }}><summary>查看制作范围 · {spec.operations.length} 项操作</summary>
      <ul className="agent-proposal-operations">{spec.operations.map((op, index) => {
        const opTitle = candidatePlan && op.kind === "video"
          ? `候选 ${index + 1}`
          : originals ? `原片 ${index + 1}` : operationDisplayName(op, spec.operations, reuses);
        const hdUnit = candidatePlan && op.kind === "video" ? "本版" : "本镜";
        const kindPool = op.kind !== "render" ? poolModels.filter(m => m.kind === op.kind && m.availability === "configured") : [];
        const modelInfo = op.model ? modelLabelOf(op.model, spec, poolModels) : null;
        const isColabOp = op.model?.providerId === "colab" || modelInfo?.externalUnit === "colab_cu";
        const isFlowOp = op.model?.providerId === "flow-browser";
        const flowQuote = (op.kind === "video" || op.kind === "music") ? op.externalQuote : undefined;
        return <li key={op.operationId}>
          <strong>{opTitle}</strong><span className="agent-operation-line">{operationSummary(op)}</span>
          {(originals || candidatePlan) && op === final && targetLine ? <span className="agent-operation-line">交付到：{targetLine}</span> : null}
          <span className="agent-operation-line">
            {flowQuote
              ? flowQuote.credits === null ? "会员未标价 · 本次扣点未知 · 仅提交一次"
              : `本次${simulated ? "模拟" : "实时"}总价 ${flowQuote.credits} ${flowUnitLabel(flowQuote.unit)}${
                op.kind === "video" && op.parameters.hdMaxCredits !== undefined
                  ? op.parameters.hdMaxCredits > 0
                    ? ` · 优先 1080p ${hdUnit}最多另用 ${op.parameters.hdMaxCredits} 积分`
                    : ` · 优先 1080p ${hdUnit}额外 0 积分`
                  : ""
              } · 最多 ${op.maxCreateAttempts} 次`
              : isFlowOp
              ? `实时积分报价缺失 · 最多 ${op.maxCreateAttempts} 次`
              : isColabOp
              ? `每次 ¥0.00 + Colab CU（${COLAB_CU_BASIS}） · 最多 ${op.maxCreateAttempts} 次`
              : `每次 ${money(op.quotePerAttempt.amountMinor ?? 0)}（${op.priceKind === "estimate" ? "估价" : "封顶"}） · 最多 ${op.maxCreateAttempts} 次`}
          </span>
          <ol className="agent-operation-inputs" aria-label={`${op.operationId} 的输入`}>{op.inputs.map((ref, index) => <li key={index}>
            {ref.kind === "text" ? <span className="agent-production-text"><small>本次使用的文字</small><span>{ref.text}</span></span> : ref.kind === "artifact_revision" && onOpen ? <button type="button" onClick={() => onOpen(ref.artifactId, ref.revisionId)}>{inputLabel(ref, spec, artifacts, revisions)}</button> : inputLabel(ref, spec, artifacts, revisions)}
          </li>)}</ol>
          {op.model ? <dl className="agent-model-binding"><dt>模型</dt><dd>{modelInfo ? `${modelInfo.full}（${op.model.modelId}）` : `${op.model.providerId} / ${op.model.modelId}`}</dd></dl> : null}
          {scopeOpen && canEditModels && op.kind !== "render" && onRebindOperation && kindPool.length > 0 ? <div className="agent-op-model-picker">
            <ModelPoolSelect
              id={`op-model-${op.operationId}`}
              label={`更换 ${opTitle} 的模型`}
              currentBinding={op.model}
              isPendingSelection={sourceMap.get(op.operationId) === "pending_selection"}
              defaultBinding={defaultsMap?.[op.kind]}
              poolOptions={kindPool}
              targetOps={[op]}
              disabled={rebinding}
              spec={spec}
              allPoolModels={poolModels}
              onSelect={chosen => onRebindOperation(op, chosen.binding, chosen.defaultVoiceId)}
            />
          </div> : null}
        </li>;
      })}</ul>
    </details>
  </>;
}

function flowOutputSummary(ops: readonly Extract<OperationSpec, { kind: "video" | "music" }>[], unit: "条" | "首") {
  const outputs = ops.reduce((sum, op) => sum + op.externalQuote!.outputCount, 0);
  if (ops.length === 1) {
    const page = `页面产出 ${outputs} ${unit}`;
    return outputs > 1 ? `提交一次，${page}，取 1 ${unit}入库` : page;
  }
  const selection = ops.some(op => op.externalQuote!.outputCount > 1) ? `，产出多${unit}的操作各取 1 ${unit}入库` : "";
  return `${ops.length} 项各生成一次，页面共产出 ${outputs} ${unit}${selection}`;
}

function ProposalPrice({ proposal }: { proposal: Proposal }) {
  const totalMinor = proposal.spec.operations.reduce((sum, op) => sum + (op.quotePerAttempt.amountMinor ?? 0) * op.maxCreateAttempts, 0);
  const estimated = proposal.spec.operations.some(op => op.priceKind === "estimate");
  const simulated = proposal.priceDisclosure.startsWith("【模拟报价】") || proposal.spec.operations.some(op => op.model?.providerId === "fixture-text");
  const speech = proposal.spec.operations.filter(op => op.kind === "speech");
  const speechMinor = speech.reduce((sum, op) => sum + (op.quotePerAttempt.amountMinor ?? 0) * op.maxCreateAttempts, 0);
  const colabCount = proposal.spec.operations.filter(op => op.model?.providerId === "colab").length;
  const allFlowOps = proposal.spec.operations.filter(op => op.model?.providerId === "flow-browser");
  const candidatePlan = singleShotCandidatePlan(proposal.spec);
  const hdUnit = candidatePlan ? "版" : "镜";
  const flowVideoOps = proposal.spec.operations.filter(
    (op): op is Extract<OperationSpec, { kind: "video" }> => op.kind === "video" && op.externalQuote?.unit === "flow_video_credits",
  );
  const flowVideoCredits = flowVideoOps.reduce((sum, op) => sum + (op.externalQuote!.credits ?? 0), 0);
  const flowVideoHdOps = flowVideoOps.filter(op => op.parameters.hdMaxCredits !== undefined);
  const flowVideoHdPerShot = flowVideoHdOps.map(op => (op.parameters.hdMaxCredits ?? 0) * op.maxCreateAttempts);
  const flowVideoHdMaxCredits = flowVideoHdPerShot.reduce((sum, credits) => sum + credits, 0);
  const flowVideoHdMultiOutput = flowVideoHdOps.some(op => (op.externalQuote?.outputCount ?? op.parameters.outputCount ?? 1) > 1);
  const flowVideoHdDistinct = [...new Set(flowVideoHdPerShot)];
  const flowVideoHdScopeText = flowVideoHdOps.length === 1 && flowVideoOps.length === 1
    ? `本${hdUnit}最多另用 ${flowVideoHdMaxCredits} Flow 视频积分`
    : flowVideoHdDistinct.length === 1
      ? `每${hdUnit}最多另用 ${flowVideoHdDistinct[0]} Flow 视频积分，共 ${flowVideoHdOps.length} ${hdUnit}合计最多另用 ${flowVideoHdMaxCredits} Flow 视频积分`
      : `各${hdUnit}最多另用 ${flowVideoHdPerShot.join(" / ")} 积分，共 ${flowVideoHdOps.length} ${hdUnit}合计最多另用 ${flowVideoHdMaxCredits} Flow 视频积分`;
  const flowMusicOps = proposal.spec.operations.filter(
    (op): op is Extract<OperationSpec, { kind: "music" }> => op.kind === "music" && op.externalQuote?.unit === "flow_music_credits",
  );
  const unpricedCount = flowMusicOps.filter(op => op.externalQuote?.credits === null).length;
  const flowMusicCredits = flowMusicOps.reduce((sum, op) => sum + (op.externalQuote!.credits ?? 0), 0);
  const observedBalanceOf = (ops: readonly Extract<OperationSpec, { kind: "video" | "music" }>[]) => {
    const balances = ops.map(op => op.externalQuote?.observedBalance).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return balances.length ? Math.min(...balances) : undefined;
  };
  const flowVideoBalance = observedBalanceOf(flowVideoOps);
  const flowMusicBalance = observedBalanceOf(flowMusicOps);
  const flowVideoInsufficient = flowVideoBalance !== undefined && flowVideoCredits > flowVideoBalance;
  const flowVideoHdBalanceTight = flowVideoBalance !== undefined
    && !flowVideoInsufficient
    && flowVideoHdMaxCredits > 0
    && flowVideoCredits + flowVideoHdMaxCredits > flowVideoBalance;
  const flowMusicInsufficient = flowMusicBalance !== undefined && flowMusicCredits > flowMusicBalance;
  const flowMissingQuote = allFlowOps.some(op => (op.kind !== "video" && op.kind !== "music") || !op.externalQuote);
  const multiCandidate = Boolean(candidatePlan) && !flowMissingQuote && flowVideoOps.length === candidatePlan!.count
    && flowVideoOps.every(op => op.externalQuote!.outputCount === 1);
  const multiShot = !multiCandidate && isFlowOriginalPlan(proposal.spec) && !flowMissingQuote && flowVideoOps.length > 1
    && flowVideoOps.every(op => op.externalQuote!.outputCount === 1);
  const hasCnyPaidOps = proposal.spec.maxSpend.amountMinor > 0 || proposal.spec.operations.some(
    op => op.model?.providerId !== "flow-browser" && op.model?.providerId !== "colab" && (op.quotePerAttempt.amountMinor ?? 0) > 0,
  );
  const pureFlowProposal = allFlowOps.length > 0 && !hasCnyPaidOps && colabCount === 0;
  const zeroLocalRender = proposal.spec.operations.some(op => op.kind === "render" && op.quotePerAttempt.amountMinor === 0);
  return <>
    {!pureFlowProposal ? (
      <p className="agent-proposal-price-headline">{estimated ? "估算" : "报价"} {money(totalMinor)} · 本次授权 {money(proposal.spec.maxSpend.amountMinor)}。{estimated ? "估算不代表实际账单或供应商账单封顶。" : "报价不代表实际账单。"}</p>
    ) : null}
    {flowVideoOps.length > 0 ? <p className={`agent-model-note agent-flow-video-quote-note${pureFlowProposal ? " agent-proposal-price-headline" : ""}`}>
      Flow 视频{simulated ? "模拟" : "实时"}总价：{flowVideoCredits} Flow 视频积分（{multiCandidate
        ? candidatePlan?.sourceVideoMode
          ? `确认一次，基于同一条源片生成 ${flowVideoOps.length} 个候选（各独立生成一次）`
          : `确认一次，单镜 ${flowVideoOps.length} 个候选各生成一次`
        : multiShot
          ? `确认一次，分 ${flowVideoOps.length} 镜各生成一次`
          : flowOutputSummary(flowVideoOps, "条")}）
      {flowVideoBalance !== undefined ? ` · 账户余额 ${flowVideoBalance} 积分` : ""}
    </p> : null}
    {flowVideoHdOps.length > 0 ? <p className="agent-model-note agent-flow-hd-budget-note">
      {flowVideoHdMaxCredits > 0
        ? `优先官方 1080p 高清预算：${flowVideoHdScopeText}（与生成报价分开核算，每次按最高可用交付单文件，原片保留在官方项目${flowVideoHdMultiOutput ? "；单次页面产出多条时仅对选定入库的 1 条尝试 1080p" : ""}）`
        : `优先官方 1080p：${flowVideoHdOps.length > 1 ? `每${hdUnit}额外预算上限 0 Flow 视频积分（共 ${flowVideoHdOps.length} ${hdUnit}）` : "额外预算上限 0 Flow 视频积分"}（原片保留在官方项目${flowVideoHdMultiOutput ? "；单次页面产出多条时仅对选定入库的 1 条尝试 1080p" : ""}）`}
    </p> : null}
    {flowVideoHdBalanceTight ? <p className="agent-model-note agent-flow-hd-balance-note">
      当前余额 {flowVideoBalance} 积分够生成原片，可能不足以覆盖全部 1080p 高清预算（最多另用 {flowVideoHdMaxCredits} 积分），不足时按 720p 原片交付。
    </p> : null}
    {flowVideoInsufficient ? <p className="agent-field-error agent-flow-balance-warning" role="alert">
      Flow 视频积分余额不足（需 {flowVideoCredits}，当前余额 {flowVideoBalance}）。
    </p> : null}
    {flowMusicOps.length > 0 ? <p className={`agent-model-note agent-flow-music-quote-note${pureFlowProposal ? " agent-proposal-price-headline" : ""}`}>
      {unpricedCount ? <>Flow Music 会员未标价，本次扣点未知。{unpricedCount === 1 ? "仅提交一次" : `${unpricedCount} 项各提交一次`}，完成后核对余额差。
        {unpricedCount < flowMusicOps.length ? `另有已标价项目合计 ${flowMusicCredits} 积分。` : ""}</>
        : <>Flow Music {simulated ? "模拟" : "实时"}总价：{flowMusicCredits} Flow Music 积分（{flowOutputSummary(flowMusicOps, "首")}）</>}
      {flowMusicBalance !== undefined ? ` · 账户余额 ${flowMusicBalance} 积分` : ""}
    </p> : null}
    {flowMusicInsufficient ? <p className="agent-field-error agent-flow-balance-warning" role="alert">
      Flow Music 积分余额不足（需 {flowMusicCredits}，当前余额 {flowMusicBalance}）。
    </p> : null}
    {flowMissingQuote ? <p className="agent-field-error" role="status">部分 Flow 操作缺少实时积分报价，请刷新实时报价或重新准备。</p> : null}
    {colabCount > 0 ? <p className="agent-model-note agent-colab-cu-note">算力分开核算：含 {colabCount} 镜 Google Colab 计算单元（{COLAB_CU_BASIS}；不计入厂商人民币账单）。</p> : null}
    {zeroLocalRender ? <p className="agent-model-note">{speech.length ? `本次新配音 ${money(speechMinor)}；` : ""}本地合成 ¥0.00 仅指该操作无媒体供应商费用，其他制作操作与运行成本需分别核对。</p> : null}
    {simulated ? <p className="agent-model-note">模拟媒体，仅验证流程，不发生真实扣费。</p> : null}
    <details className="agent-scope-details"><summary>费用说明</summary>
      <p>{proposal.priceDisclosure}</p>
      {allFlowOps.length > 0 && !(/独立核算/.test(proposal.priceDisclosure) && /人民币 API 账单/.test(proposal.priceDisclosure))
        ? <p className="agent-stage-muted">Flow 视频积分与 Flow Music 积分独立核算，不计入人民币 API 账单。</p>
        : null}
    </details>
  </>;
}

export const ProposalCard = memo(function ProposalCard({
  proposal,
  budgetRemaining,
  onAccept,
  onReply,
  busy = false,
  rebinding: externalRebinding = false,
  artifacts,
  revisions,
  works = [],
  onOpen,
  onOpenRun,
  poolModels = [],
  onRebind,
  onClearRebindError,
  onReconcileRebind,
  onOpenModelsSettings,
  draftStore,
}: ScopeProps & {
  proposal: ProposalCardData;
  onAccept?: ((proposal: Proposal) => void) | undefined;
  onReply?: (proposal: Proposal) => void;
  budgetRemaining?: number | null | undefined;
  busy?: boolean;
  rebinding?: boolean | undefined;
  onOpenRun?: ((runId: string) => void) | undefined;
  poolModels?: readonly PoolModelEntry[] | undefined;
  onRebind?: ((proposal: Proposal, changes: RebindProposal["changes"]) => Promise<Proposal>) | undefined;
  onClearRebindError?: ((proposalId: string) => void) | undefined;
  onReconcileRebind?: ((proposal: Proposal) => Promise<boolean>) | undefined;
  onOpenModelsSettings?: (() => void) | undefined;
  draftStore?: ProposalUiDraftStore | undefined;
}) {
  const draftKey = proposalDraftKey(proposal);
  const initialDraft = draftStore?.get(draftKey);
  const initialDraftMatchesDigest = initialDraft?.digest === proposal.digest;
  const now = useProposalClock(proposal);
  const [editingModels, setEditingModels] = useState(() => initialDraft?.editingModels ?? false);
  const [scopeOpenDraft, setScopeOpenDraft] = useState(() => initialDraft?.scopeOpen ?? false);
  const [localRebinding, setLocalRebinding] = useState(false);
  const [reconcilingRebind, setReconcilingRebind] = useState(false);
  const [rebindError, setRebindError] = useState(() => initialDraftMatchesDigest ? initialDraft.rebindError : "");
  const [rebindKind, setRebindKind] = useState<ProposalRebindBlockKind | null>(() => initialDraftMatchesDigest ? initialDraft.rebindKind : null);
  const [failedChanges, setFailedChanges] = useState<RebindProposal["changes"] | null>(() => initialDraftMatchesDigest ? initialDraft.failedChanges : null);
  const rebinding = Boolean(externalRebinding || localRebinding || reconcilingRebind);

  const flowOpsInSpec = proposal.spec.operations.filter(
    (op): op is Extract<OperationSpec, { kind: "video" | "music" }> =>
      (op.kind === "video" || op.kind === "music") && op.model.providerId === "flow-browser",
  );
  const { expired, quoteExpired, ready, blockingRun, statusLabel, recordId } = proposalRuntimeMeta(proposal, now);

  useEffect(() => {
    const cached = draftStore?.get(draftKey);
    if (cached && cached.digest !== proposal.digest) {
      draftStore?.set(draftKey, { ...cached, digest: proposal.digest, rebindError: "", rebindKind: null, failedChanges: null });
    }
    setRebindError(cached && cached.digest === proposal.digest ? cached.rebindError : "");
    setRebindKind(cached && cached.digest === proposal.digest ? cached.rebindKind : null);
    setFailedChanges(cached && cached.digest === proposal.digest ? cached.failedChanges : null);
  }, [proposal.digest, draftKey, draftStore]);

  // 跨对话/右栏唯一卡片切换时按「会话+提案」保留换模型展开态与同版重试草稿，不跨会话或旧版串用。
  useEffect(() => {
    if (!draftStore) return;
    if (!editingModels && !scopeOpenDraft && !rebindError && !failedChanges) {
      draftStore.delete(draftKey);
      return;
    }
    draftStore.set(draftKey, { digest: proposal.digest, editingModels, scopeOpen: scopeOpenDraft, rebindError, rebindKind, failedChanges });
  }, [draftStore, draftKey, proposal.digest, editingModels, scopeOpenDraft, rebindError, rebindKind, failedChanges]);

  // 在途换模若在旧卡卸载后失败，新挂卡在 externalRebinding 结束时同步补读同版错误与重试载荷。
  useEffect(() => {
    if (!draftStore || externalRebinding || localRebinding) return;
    const cached = draftStore.get(draftKey);
    if (cached && cached.digest === proposal.digest && cached.rebindError && !rebindError) {
      setRebindError(cached.rebindError);
      setRebindKind(cached.rebindKind);
      setFailedChanges(cached.failedChanges);
    }
  }, [draftStore, externalRebinding, localRebinding, draftKey, proposal.digest, rebindError]);
  const mediaOps = proposal.spec.operations.filter((op): op is MediaOperationSpec => op.kind !== "render");
  const involvedKinds = MEDIA_KIND_ORDER.filter(kind => mediaOps.some(op => op.kind === kind));
  const emptyPoolKinds = involvedKinds.filter(kind => poolModels.filter(m => m.kind === kind && m.availability === "configured").length === 0);
  const modernSpec = "type" in proposal.spec ? proposal.spec : null;
  const hasPoolSnapshot = Boolean(modernSpec?.defaultsAtPrepare);
  const defaultsAtPrepare = modernSpec?.defaultsAtPrepare;
  const selectionSources = new Map((modernSpec?.selectionSources ?? []).map(item => [item.operationId, item.source]));

  // 检查是否因绑定停用而变为 stale（仍未受理且未过期，允许在卡内换绑恢复就绪）。
  const hasDisabledBoundModel = involvedKinds.some(kind => {
    const kindPool = poolModels.filter(m => m.kind === kind && m.availability === "configured");
    if (kindPool.length === 0) return false;
    return mediaOps.filter(op => op.kind === kind).some(op => !kindPool.some(m => sameBinding(m.binding, op.model)));
  });
  const canEditModels = Boolean(
    onRebind
    && modernSpec
    && involvedKinds.length > 0
    && proposal.acceptedRunId === null
    && proposal.state !== "accepted"
    && !expired
    && (proposal.state === "ready" || hasDisabledBoundModel),
  );

  const needsInitialSelection = proposal.acceptanceBlocker?.code === "MODEL_SELECTION_REQUIRED";
  const drawerForcedOpen = canEditModels && (needsInitialSelection || hasDisabledBoundModel);
  const drawerOpen = editingModels || drawerForcedOpen;

  const isOpMatchingDefault = (op: MediaOperationSpec): boolean => {
    if (!defaultsAtPrepare) return true;
    const defBinding = defaultsAtPrepare[op.kind] ?? null;
    if (!defBinding || !sameBinding(op.model, defBinding)) return false;
    if (sourceMapHasPending(op.operationId)) return false;
    if (op.kind === "speech") {
      const defLabel = modelLabelOf(defBinding, proposal.spec, poolModels);
      if (defLabel.defaultVoiceId && op.parameters.voiceId !== defLabel.defaultVoiceId) return false;
    }
    return true;
  };
  function sourceMapHasPending(operationId: string): boolean {
    return selectionSources.get(operationId) === "pending_selection";
  }

  const allMatchingDefault = hasPoolSnapshot && mediaOps.length > 0 && mediaOps.every(isOpMatchingDefault);
  const hasOverriddenOps = hasPoolSnapshot && mediaOps.some(op => !isOpMatchingDefault(op) && !sourceMapHasPending(op.operationId));
  const canRestoreDefaults = Boolean(
    canEditModels
    && hasOverriddenOps
    && defaultsAtPrepare
    && mediaOps.every(op => {
      if (isOpMatchingDefault(op)) return true;
      const binding = defaultsAtPrepare[op.kind];
      const entry = binding && poolModels.find(model => sameBinding(model.binding, binding));
      return entry && operationCompatibilityReason(entry, op) === null;
    }),
  );

  const submitRebind = async (changes: RebindProposal["changes"]) => {
    if (!onRebind || rebinding || !changes.length) return;
    setLocalRebinding(true);
    setRebindError("");
    setRebindKind(null);
    setFailedChanges(null);
    try {
      await onRebind(proposal, changes);
      setFailedChanges(null);
      setRebindKind(null);
      if (draftStore) {
        const cached = draftStore.get(draftKey);
        if (cached) draftStore.set(draftKey, { ...cached, rebindError: "", rebindKind: null, failedChanges: null });
      }
    } catch (error) {
      const retryable = isRetryableRebindError(error);
      const nextKind: ProposalRebindBlockKind = retryable ? "unknown" : "rejected";
      const rawMsg = error instanceof Error ? error.message : "报价更新结果未确认，请重试更新报价。";
      const msg = retryable
        ? (rawMsg.includes("未确认") ? rawMsg : `${rawMsg}（结果未确认，请重试更新报价或刷新核对）`)
        : (rawMsg.includes("保留原模型") ? rawMsg : `未能切换模型，当前仍保留原模型：${rawMsg}`);
      const nextFailedChanges = retryable ? changes : null;
      setFailedChanges(nextFailedChanges);
      setRebindKind(nextKind);
      if (draftStore) {
        const cached = draftStore.get(draftKey);
        draftStore.set(draftKey, {
          digest: proposal.digest,
          editingModels: cached?.editingModels ?? editingModels,
          scopeOpen: cached?.scopeOpen ?? scopeOpenDraft,
          rebindError: msg,
          rebindKind: nextKind,
          failedChanges: nextFailedChanges,
        });
      }
      setRebindError(msg);
    } finally {
      setLocalRebinding(false);
    }
  };

  const keepOriginalModel = () => {
    setRebindError("");
    setRebindKind(null);
    setFailedChanges(null);
    if (draftStore) {
      const cached = draftStore.get(draftKey);
      if (cached) draftStore.set(draftKey, { ...cached, rebindError: "", rebindKind: null, failedChanges: null });
    }
    onClearRebindError?.(proposal.id);
  };

  const reconcileUnknownRebind = async () => {
    if (!onReconcileRebind || rebinding) return;
    setReconcilingRebind(true);
    try {
      const ok = await onReconcileRebind(proposal);
      if (ok) {
        setRebindError("");
        setRebindKind(null);
        setFailedChanges(null);
        if (draftStore) {
          const cached = draftStore.get(draftKey);
          if (cached) draftStore.set(draftKey, { ...cached, rebindError: "", rebindKind: null, failedChanges: null });
        }
      }
    } finally {
      setReconcilingRebind(false);
    }
  };

  const refreshFlowQuotes = () => {
    if (!flowOpsInSpec.length) return;
    void submitRebind(
      flowOpsInSpec.map(op => ({ operationId: op.operationId, model: op.model })) as RebindProposal["changes"],
    );
  };

  const restoreProposalDefaults = () => {
    if (!defaultsAtPrepare) return;
    const changes = mediaOps
      .filter(op => !isOpMatchingDefault(op) && defaultsAtPrepare[op.kind])
      .map(op => {
        const defBinding = defaultsAtPrepare[op.kind]!;
        const defInfo = modelLabelOf(defBinding, proposal.spec, poolModels);
        return {
          operationId: op.operationId,
          model: defBinding,
          ...(op.kind === "speech" && defInfo.defaultVoiceId ? { voiceId: defInfo.defaultVoiceId } : {}),
        };
      });
    if (changes.length) {
      void submitRebind(changes as RebindProposal["changes"]);
    }
  };

  const proposalAutoEdit = getProposalAutoEdit(proposal);
  const proposalAutoEditReason = getProposalAutoEditReason(proposal);
  const hasPlannedAutoEdit = proposalAutoEdit === "planned" || proposalAutoEdit === "waiting" || proposalAutoEdit === "processing";
  const offerReady = ready && !quoteExpired && proposal.acceptanceBlocker === null && !rebinding;
  const startable = offerReady && !blockingRun && !rebindError;
  const confirmButtonLabel = proposal.state === "accepted"
    ? (proposalAutoEdit === "waiting"
      ? "已受理 · 等待自动剪合"
      : proposalAutoEdit === "processing"
      ? "已受理 · 正在自动剪合"
      : proposalAutoEdit === "submitted"
      ? "已受理 · 已交本地剪合"
      : proposalAutoEdit === "completed"
      ? "已受理 · 接续已结束"
      : proposalAutoEdit === "failed"
      ? "已受理 · 自动剪合未完成"
      : proposalAutoEdit === "stopped"
      ? (proposalAutoEditReason === "instruction_changed"
        ? "已受理 · 要求已变更"
        : proposalAutoEditReason === "proposal_expired"
        ? "已受理 · 自动剪合已停止"
        : "已受理 · 自动剪合已取消")
      : "已受理")
    : rebinding
    ? "正在更新报价…"
    : busy
    ? "正在确认…"
    : needsInitialSelection
    ? "请先选择模型"
    : mediaOps.some(op => op.kind === "music" && op.externalQuote?.credits === null)
    ? (hasPlannedAutoEdit ? "接受音乐扣点未知并自动剪合" : "接受音乐扣点未知并开始制作")
    : hasPlannedAutoEdit
    ? (hasPoolSnapshot && mediaOps.length > 0
      ? allMatchingDefault
        ? "使用默认模型生成并自动剪合"
        : "按本次选择生成并自动剪合"
      : "确认生成并自动剪合")
    : hasPoolSnapshot && mediaOps.length > 0
    ? allMatchingDefault
      ? "使用默认模型并开始制作"
      : "按本次选择开始制作"
    : "确认制作";

  const candidatePlan = singleShotCandidatePlan(proposal.spec);
  const srcVideoPlan = sourceVideoPlan(proposal.spec);
  const showPrimaryButton = offerReady || proposal.state === "accepted" || rebinding || (ready && (needsInitialSelection || quoteExpired));
  const showRefreshQuoteButton = Boolean(
    onRebind
    && flowOpsInSpec.length > 0
    && proposal.acceptedRunId === null
    && proposal.state !== "accepted"
    && !expired
    && quoteExpired,
  );

  const afterRunBadge = describeProposalAfterRunBadge(proposal);
  return <div className="frame-production-proposal" data-state={proposal.state}>
    <header>
      <strong>{proposal.spec.title}</strong>
      <div className="agent-proposal-header-meta">
        {afterRunBadge ? (
          <span className="agent-proposal-after-run" data-mode={afterRunBadge.mode}>{afterRunBadge.label}</span>
        ) : null}
        <span>{statusLabel}</span>
      </div>
    </header>
    {(() => {
      if (candidatePlan) {
        return <FlowOriginalSummary
          count={candidatePlan.count}
          isCandidate
          candidateSeconds={candidatePlan.sourceVideoMode ? null : candidatePlan.shotSeconds}
          sourceVideoMode={candidatePlan.sourceVideoMode}
          sourceSeconds={candidatePlan.sourceVideoMode ? candidatePlan.shotSeconds : null}
          showHint={isFlowOriginalPlan(proposal.spec)}
          autoEdit={proposalAutoEdit}
          autoEditReason={proposalAutoEditReason}
          context="proposal"
          proposalAccepted={proposal.state === "accepted" || proposal.acceptedRunId !== null}
        />;
      }
      if (srcVideoPlan) {
        return <FlowOriginalSummary
          count={srcVideoPlan.count}
          sourceVideoMode={srcVideoPlan.mode}
          sourceSeconds={srcVideoPlan.sourceSeconds}
          autoEdit={proposalAutoEdit}
          autoEditReason={proposalAutoEditReason}
          context="proposal"
          proposalAccepted={proposal.state === "accepted" || proposal.acceptedRunId !== null}
        />;
      }
      if (isFlowOriginalPlan(proposal.spec)) {
        return <FlowOriginalSummary count={proposal.spec.operations.length} autoEdit={proposalAutoEdit} autoEditReason={proposalAutoEditReason} context="proposal" proposalAccepted={proposal.state === "accepted" || proposal.acceptedRunId !== null} />;
      }
      if (proposalAutoEdit !== null) {
        return <p className="agent-model-note" role="note">{describeAutoEditHint(proposalAutoEdit, "proposal", { proposalAccepted: proposal.state === "accepted" || proposal.acceptedRunId !== null, reason: proposalAutoEditReason })}</p>;
      }
      return null;
    })()}
    <ProposalScope
      simulated={proposal.priceDisclosure.startsWith("【模拟报价】")} spec={proposal.spec}
      audioSummary={proposal.audioSummary}
      artifacts={artifacts}
      revisions={revisions}
      works={works}
      onOpen={onOpen}
      canEditModels={canEditModels}
      rebinding={rebinding}
      poolModels={poolModels}
      initialScopeOpen={scopeOpenDraft}
      onScopeOpenChange={setScopeOpenDraft}
      onRebindOperation={(op, model, defaultVoiceId) => {
        const voiceId = op.kind === "speech"
          ? (sameBinding(op.model, model) ? op.parameters.voiceId : defaultVoiceId)
          : undefined;
        void submitRebind([{ operationId: op.operationId, model, ...(voiceId ? { voiceId } : {}) }]);
      }}
    />

    {involvedKinds.length > 0 && (hasPoolSnapshot || poolModels.some(m => m.kind !== "text")) ? (
      <section className="agent-proposal-models" aria-label="本次生成模型与费用摘要">
        <div className="agent-proposal-models-header">
          <strong>本次生成模型</strong>
          <div className="agent-proposal-models-tools">
            {canRestoreDefaults ? (
              <button type="button" className="agent-text-link" disabled={rebinding || busy} onClick={restoreProposalDefaults}>
                恢复本方案默认
              </button>
            ) : null}
            {canEditModels && !drawerForcedOpen ? (
              <button
                type="button"
                className="agent-proposal-adjust-btn"
                aria-expanded={drawerOpen}
                disabled={rebinding || busy}
                onClick={() => { setEditingModels(open => !open); setRebindError(""); }}
              >
                {drawerOpen ? "收起调整" : "调整模型"}
              </button>
            ) : null}
          </div>
        </div>

        <ul className="agent-proposal-model-rows">
          {involvedKinds.map(kind => {
            const ops = mediaOps.filter(op => op.kind === kind);
            const distinctRevs = [...new Set(ops.map(op => op.model.configurationRevisionId))];
            const primaryOp = ops[0]!;
            const primaryInfo = modelLabelOf(primaryOp.model, proposal.spec, poolModels);
            const defBinding = defaultsAtPrepare?.[kind];
            const defInfo = defBinding !== undefined ? (defBinding ? modelLabelOf(defBinding, proposal.spec, poolModels) : null) : undefined;
            const kindPending = ops.some(op => sourceMapHasPending(op.operationId));
            const kindAllDefault = hasPoolSnapshot && ops.every(isOpMatchingDefault);
            const cnyMinor = ops
              .filter(op => op.model.providerId !== "colab" && op.model.providerId !== "flow-browser")
              .reduce((sum, op) => sum + (op.quotePerAttempt.amountMinor ?? 0) * op.maxCreateAttempts, 0);
            const colabOpsCount = ops.filter(op => op.model.providerId === "colab").length;
            const allFlowOpsOfKind = ops.filter(op => op.model.providerId === "flow-browser");
            const flowOps = allFlowOpsOfKind.filter(
              (op): op is Extract<MediaOperationSpec, { kind: "video" | "music" }> =>
                (op.kind === "video" || op.kind === "music") && Boolean(op.externalQuote),
            );
            const flowMissingQuoteCount = allFlowOpsOfKind.length - flowOps.length;
            const flowCredits = flowOps.reduce((sum, op) => sum + (op.externalQuote!.credits ?? 0), 0);
            const flowOutputs = flowOps.reduce((sum, op) => sum + op.externalQuote!.outputCount, 0);
            const flowUnit = flowOps[0]?.externalQuote?.unit;
            const costParts: string[] = [];
            if (cnyMinor > 0 || (colabOpsCount === 0 && allFlowOpsOfKind.length === 0)) {
              costParts.push(
                primaryOp.model.providerId === "edge-tts" && ops.every(op => op.model.providerId === "edge-tts")
                  ? "¥0.00 免费配音"
                  : `${money(cnyMinor)}${ops.some(op => op.model.providerId !== "colab" && op.model.providerId !== "flow-browser" && op.priceKind === "estimate") ? " 估价" : ""}`,
              );
            }
            if (flowOps.length > 0 && flowUnit) {
              const unitNoun = kind === "video" ? "条" : "首";
              const unpricedFlowOps = flowOps.filter(op => op.externalQuote?.credits === null);
              if (unpricedFlowOps.length > 0) {
                const pricedFlowOps = flowOps.filter(op => op.externalQuote?.credits !== null);
                const pricedCredits = pricedFlowOps.reduce((sum, op) => sum + (op.externalQuote!.credits ?? 0), 0);
                costParts.push(pricedFlowOps.length > 0
                  ? `已标价 ${pricedCredits} ${flowUnitLabel(flowUnit)} + 另有扣点未知`
                  : "音乐扣点未知");
              } else {
                const hdOps = kind === "video"
                  ? flowOps.filter((op): op is Extract<MediaOperationSpec, { kind: "video" }> =>
                    op.kind === "video" && op.parameters.hdMaxCredits !== undefined)
                  : [];
                const hdPerShot = hdOps.map(op => (op.parameters.hdMaxCredits ?? 0) * op.maxCreateAttempts);
                const hdExtra = hdPerShot.reduce((sum, credits) => sum + credits, 0);
                const hdDistinct = [...new Set(hdPerShot)];
                const hdUnit = candidatePlan ? "版" : "镜";
                const hdSuffix = hdExtra > 0
                  ? hdOps.length === 1
                    ? ` + 1080p 本${hdUnit}最多另用 ${hdExtra} 积分`
                    : hdDistinct.length === 1
                      ? ` + 1080p 每${hdUnit}最多另用 ${hdDistinct[0]} 积分（共 ${hdOps.length} ${hdUnit}合计 ${hdExtra} 积分）`
                      : ` + 1080p 各${hdUnit}最多另用 ${hdPerShot.join(" / ")} 积分（合计 ${hdExtra} 积分）`
                  : "";
                costParts.push(`${flowCredits} ${flowUnitLabel(flowUnit)}（产出 ${flowOutputs} ${unitNoun}）${hdSuffix}`);
              }
            }
            if (flowMissingQuoteCount > 0) {
              costParts.push("实时积分报价缺失");
            }
            if (colabOpsCount > 0) {
              costParts.push(
                colabOpsCount === ops.length
                  ? `¥0.00 + Colab CU（${ops.length > 1 ? `${ops.length} 镜，` : ""}${COLAB_CU_BASIS}）`
                  : `${colabOpsCount} 镜 Colab CU`,
              );
            }
            const costText = costParts.join(" + ");

            // 统计同类多镜中的逐镜例外，收起态也常显每个例外的具体连接与型号。
            const baseRev = choosePrimaryRevision(ops, selectionSources, defBinding);
            const baseOp = ops.find(op => op.model.configurationRevisionId === baseRev)!;
            const baseInfo = modelLabelOf(baseOp.model, proposal.spec, poolModels);
            const exceptionOps = distinctRevs.length > 1
              ? ops.filter(op => op.model.configurationRevisionId !== baseRev)
              : [];
            const isVideoCandidate = kind === "video" && Boolean(candidatePlan);
            const unitKindNoun = isVideoCandidate ? "版" : kind === "video" ? "镜" : "项";
            const unitItemLabel = isVideoCandidate ? "候选" : kind === "video" ? "镜头" : KINDS[kind];

            return <li key={kind} className="agent-proposal-model-row">
              <div className="agent-proposal-model-main">
                <span className="agent-proposal-kind-pill">
                  {KINDS[kind]}{ops.length > 1 ? ` · ${ops.length} ${unitKindNoun}` : ""}
                </span>
                <span className="agent-proposal-model-identity">
                  {kindPending ? (
                    <span className="agent-model-pending-text">待选择模型（候选：{primaryInfo.full}）</span>
                  ) : distinctRevs.length === 1 ? (
                    <>
                      <strong>{primaryInfo.full}</strong>
                      {kind === "speech" && primaryOp.kind === "speech" ? (
                        <span className="agent-proposal-voice-tag">
                          音色：{voiceLabelOf(primaryOp.parameters.voiceId, primaryOp.model, poolModels)}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <strong>主选：{baseInfo.full}</strong>
                      <span className="agent-proposal-shot-exceptions">
                        {isVideoCandidate ? "单版例外" : kind === "video" ? "单镜例外" : "单项例外"}：{exceptionOps.map(ex => {
                          const idx = ops.indexOf(ex) + 1;
                          return `${unitItemLabel} ${idx} 用 ${modelLabelOf(ex.model, proposal.spec, poolModels).full}`;
                        }).join("；")}
                      </span>
                    </>
                  )}
                </span>
                {hasPoolSnapshot ? (
                  <span
                    className="agent-proposal-source-badge"
                    data-source={kindPending ? "pending" : kindAllDefault ? "default" : "selected"}
                  >
                    {kindPending ? "待选" : kindAllDefault ? "默认" : "本次选用"}
                  </span>
                ) : null}
              </div>
              <div className="agent-proposal-model-meta">
                <span className="agent-proposal-model-cost">{costText}</span>
                {hasPoolSnapshot && !kindAllDefault && !kindPending ? (
                  <small className="agent-proposal-original-default">
                    方案原默认：{defInfo ? defInfo.full : "未设默认"}
                  </small>
                ) : null}
              </div>
            </li>;
          })}
        </ul>

        {drawerOpen && canEditModels ? (
          <div className="agent-proposal-model-editor" role="group" aria-label="调整本次模型">
            {involvedKinds.map(kind => {
              const ops = mediaOps.filter(op => op.kind === kind);
              const kindPool = poolModels.filter(m => m.kind === kind && m.availability === "configured");
              const defBinding = defaultsAtPrepare?.[kind];
              // 批量切换保留已单独钉住的例外镜头（除非全部相同），平局时优先保留单改镜头不动。
              const counts = new Map<string, number>();
              for (const op of ops) counts.set(op.model.configurationRevisionId, (counts.get(op.model.configurationRevisionId) ?? 0) + 1);
              const majorityRev = choosePrimaryRevision(ops, selectionSources, defBinding);
              const batchTargetOps = ops.length > 1 && counts.size > 1
                ? ops.filter(op => op.model.configurationRevisionId === majorityRev)
                : ops;
              const representativeOp = batchTargetOps[0]!;
              const speechEntry = kind === "speech"
                ? kindPool.find(m => sameBinding(m.binding, representativeOp.model))
                : undefined;
              const unifyChosen = kindPool.find(m => sameBinding(m.binding, representativeOp.model));
              const unifyReason = unifyChosen ? batchCompatibilityReason(unifyChosen, ops) : "当前型号不可用";
              const hasIncompatibleOption = kindPool.some(entry => batchCompatibilityReason(entry, batchTargetOps) !== null);
              const isVideoCandidate = kind === "video" && Boolean(candidatePlan);
              const unitShort = isVideoCandidate ? "版" : kind === "video" ? "镜" : "项";
              const unitNoun = isVideoCandidate ? "候选" : kind === "video" ? "镜头" : "项目";

              if (kindPool.length === 0) {
                return <div key={kind} className="agent-proposal-empty-pool">
                  <span>当前无可用模型（{KINDS[kind]}）。</span>
                  {onOpenModelsSettings ? <button type="button" className="agent-text-link" onClick={onOpenModelsSettings}>前往模型配置</button> : null}
                </div>;
              }

              return <div key={kind} className="agent-proposal-editor-group">
                <ModelPoolSelect
                  id={`proposal-${proposal.id}-kind-${kind}`}
                  label={ops.length > 1 ? `整批${KINDS[kind]}模型` : `选择本次${KINDS[kind]}模型`}
                  currentBinding={representativeOp.model}
                  isPendingSelection={ops.some(op => sourceMapHasPending(op.operationId))}
                  defaultBinding={defBinding}
                  poolOptions={kindPool}
                  targetOps={batchTargetOps}
                  disabled={rebinding || busy}
                  spec={proposal.spec}
                  allPoolModels={poolModels}
                  onSelect={chosen => {
                    const changes = batchTargetOps.map(op => ({
                      operationId: op.operationId,
                      model: chosen.binding,
                      ...(op.kind === "speech" && chosen.defaultVoiceId ? { voiceId: chosen.defaultVoiceId } : {}),
                    }));
                    void submitRebind(changes as RebindProposal["changes"]);
                  }}
                />
                {ops.length > 1 && counts.size > 1 ? (
                  <div className="agent-proposal-batch-note">
                    <span>已保留 {ops.length - batchTargetOps.length} 个单独调整的{unitNoun}；</span>
                    <button
                      type="button"
                      className="agent-text-link"
                      disabled={rebinding || busy || unifyReason !== null}
                      title={unifyReason ?? undefined}
                      onClick={() => {
                        if (!unifyChosen || unifyReason !== null) return;
                        void submitRebind(
                          ops.map(op => ({
                            operationId: op.operationId,
                            model: unifyChosen.binding,
                            ...(op.kind === "speech" && unifyChosen.defaultVoiceId ? { voiceId: unifyChosen.defaultVoiceId } : {}),
                          })) as RebindProposal["changes"],
                        );
                      }}
                    >
                      全部 {ops.length} {unitShort}统一为此型号
                    </button>
                    {unifyReason ? <small className="agent-proposal-editor-hint">（不可统一：{unifyReason}）</small> : null}
                  </div>
                ) : ops.length > 1 ? (
                  <small className="agent-proposal-editor-hint">只需改单{unitShort}？展开上方「查看制作范围」可在指定{unitNoun}旁单独更换。</small>
                ) : null}
                {kind === "speech" && representativeOp.kind === "speech" && speechEntry?.voices && speechEntry.voices.length > 0 ? (
                  <label className="agent-pool-select-field" htmlFor={`proposal-${proposal.id}-voice`}>
                    <span>配音音色</span>
                    <select
                      id={`proposal-${proposal.id}-voice`}
                      aria-label="选择本次配音音色"
                      value={representativeOp.parameters.voiceId}
                      disabled={rebinding || busy}
                      onChange={event => {
                        const nextVoice = event.target.value;
                        void submitRebind(
                          batchTargetOps.map(op => ({ operationId: op.operationId, model: op.model, voiceId: nextVoice })) as RebindProposal["changes"],
                        );
                      }}
                    >
                      {speechEntry.voices.map(voice => (
                        <option key={voice.id} value={voice.id}>
                          {voice.label}{speechEntry.defaultVoiceId === voice.id ? " [默认音色]" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {hasIncompatibleOption ? (
                  <small className="agent-proposal-editor-hint">
                    不可选型号需单张首帧图或不同时长/画幅，可点下方「回复这份提案」回对话调整或先完成分镜审阅。
                  </small>
                ) : null}
              </div>;
            })}
          </div>
        ) : null}

        {rebindError ? (
          <div className="agent-proposal-rebind-error" role="alert">
            <span>{rebindError}</span>
            {failedChanges ? (
              <button type="button" className="agent-text-link" disabled={rebinding} onClick={() => void submitRebind(failedChanges)}>
                重试更新报价
              </button>
            ) : null}
            {rebindKind === "unknown" && onReconcileRebind ? (
              <button type="button" className="agent-text-link" disabled={rebinding} onClick={() => void reconcileUnknownRebind()}>
                {reconcilingRebind ? "正在核对…" : "刷新核对状态"}
              </button>
            ) : null}
            {rebindKind === "rejected" && offerReady && !blockingRun ? (
              <button type="button" className="agent-text-link" disabled={rebinding} onClick={keepOriginalModel}>
                继续使用原模型
              </button>
            ) : null}
          </div>
        ) : null}
      </section>
    ) : null}

    <ProposalPrice proposal={proposal} />
    {ready && proposal.spec.maxSpend.amountMinor > 0 && budgetRemaining !== undefined
      ? <p className="agent-model-note">{budgetRemaining === null ? "当前未设额度上限" : "当前可用额度 " + money(budgetRemaining)}</p> : null}
    {blockingRun ? <p className="agent-model-note" role="status">同一作品的「{blockingRun.title}」（{RUN_STATE_LABEL[blockingRun.state]}）结束后，才能确认这份提案。</p> : null}
    {startable ? <p className="agent-model-note">确认后锁定本次输入，意见留给下一版。</p> : null}
    {quoteExpired ? <p className="agent-model-note agent-flow-quote-expired" role="status">实时报价已过期，请刷新实时报价后再确认制作。</p> : null}
    {ready && !startable && !quoteExpired && proposal.acceptanceBlocker ? <p className="agent-model-note" role="status">{proposal.acceptanceBlocker.message}</p> : null}
    {hasDisabledBoundModel && !ready && canEditModels ? (
      <p className="agent-model-note" role="status">原选模型已停用，请在上方改选池内其他可用模型以更新报价。</p>
    ) : null}
    {proposal.state === "stale" && !expired && emptyPoolKinds.length > 0 && !(drawerOpen && canEditModels) ? (
      <div className="agent-proposal-empty-pool" role="status">
        <span>当前无可用模型（{emptyPoolKinds.map(k => KINDS[k]).join("、")}）。</span>
        {onOpenModelsSettings ? <button type="button" className="agent-text-link" onClick={onOpenModelsSettings}>前往模型配置</button> : null}
      </div>
    ) : null}
    <div className="agent-production-actions">
      {showPrimaryButton ? (
        <button
          type="button"
          disabled={!startable || !onAccept || busy}
          onClick={event => { if (event.detail < 2) onAccept?.(proposal); }}
          onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
          title={!onAccept ? "制作能力尚未接入" : undefined}
        >
          {confirmButtonLabel}
        </button>
      ) : null}
      {showRefreshQuoteButton ? (
        <button
          type="button"
          className="agent-flow-refresh-quote-btn"
          disabled={rebinding || busy}
          onClick={refreshFlowQuotes}
        >
          {rebinding ? "正在刷新报价…" : "刷新实时报价"}
        </button>
      ) : null}
      {recordId && onOpenRun ? <button type="button" onClick={() => onOpenRun(recordId)}>查看制作记录</button> : null}
      {(ready || (canEditModels && !expired)) && onReply ? <button type="button" onClick={() => onReply(proposal)}>回复这份提案</button> : null}
    </div>
  </div>;
});

const COLAB_TIMINGS = {
  queueAllocMs: "调度／分配", runtimeSetupMs: "远端准备", driveMountMs: "其中 Drive 挂载", envSetupMs: "环境准备",
  weightFetchMs: "权重校验／取回", modelLoadMs: "管线构造", inferenceMs: "生成（含按需权重加载）",
  encodeMs: "编码", downloadMs: "取回并校验", encodeTransferMs: "编码与传输（旧记录）", releaseMs: "释放",
} satisfies Record<keyof NonNullable<ProviderUsage["stageTimingsMs"]>, string>;
const COLAB_CACHES = {
  drive_cache: "Drive 权重完整命中", drive_download: "Drive 权重下载", warm_memory: "驻留管线复用", ephemeral_warm: "实例本地缓存",
  ephemeral_download: "冷下载", sample_replay: "离线样片",
} satisfies Record<NonNullable<ProviderUsage["cacheSource"]>, string>;
const elapsed = (ms: number) => ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} 秒`;

function ColabRunEvidence({ run }: { run: Run }) {
  const timing = run.colabTiming;
  const shots = run.operations.filter(op => op.usage?.externalUnit === "colab_cu");
  if (!timing && !shots.length) return null;
  return <details className="agent-run-scope"><summary>Colab 执行证据</summary>
    {timing ? <p>{`首镜可播放 ${elapsed(timing.firstPlayableMs)}`}
      {timing.allShotsPlayableMs !== undefined ? ` · 整批镜头 ${elapsed(timing.allShotsPlayableMs)}` : ""}
      {timing.finalOutputPlayableMs !== undefined && timing.finalOutputPlayableMs !== timing.allShotsPlayableMs
        ? ` · 成片 ${elapsed(timing.finalOutputPlayableMs)}` : ""}</p> : null}
    {shots.map(op => {
      const usage = op.usage!;
      const evidence = usage.colab;
      const stages = usage.stageTimingsMs;
      const allocation = evidence?.requestedGpu ? `请求 ${evidence.requestedGpu}` : null;
      const gpu = usage.accelerator ?? (evidence?.assignedGpu ? `分配 ${evidence.assignedGpu}` : null);
      const weightCache = evidence?.driveWeightCache;
      const cacheLabel = usage.cacheSource === "drive_cache" && !(weightCache?.reusedFiles === 5 && weightCache.downloadedFiles === 0)
        ? "Drive 权重（未证实完整命中）" : usage.cacheSource && COLAB_CACHES[usage.cacheSource];
      return <div key={op.operationId}>
        <p>{[operationLabel(op, run.operations), allocation, gpu, cacheLabel,
          evidence?.measurementSource === "offline_fixture" && "离线模拟",
          evidence?.driveMounted && "Drive 已挂载", evidence?.runtimeReleased && "实例已释放"].filter(Boolean).join(" · ")}</p>
        {weightCache ? <p>权重文件：复用 {weightCache.reusedFiles}，下载 {weightCache.downloadedFiles}</p> : null}
        {evidence?.refusals?.length ? <p>{evidence.refusals.map(({ gpu, reason }) =>
          `${gpu}：${reason === "accelerator_rejected" ? "卡型未获分配（400）" : "分配前置条件未通过（412）"}`).join("；")}</p> : null}
        {stages ? <p>{(Object.keys(COLAB_TIMINGS) as (keyof typeof COLAB_TIMINGS)[]).flatMap(key => {
          const ms = stages[key];
          return ms === undefined ? [] : [`${COLAB_TIMINGS[key]} ${elapsed(ms)}`];
        }).join(" · ")}</p> : null}
        {usage.estimatedExternalAmount !== undefined ? <p>阶段估算 {usage.estimatedExternalAmount} CU</p> : null}
        {usage.observedBalanceDelta !== undefined ? <p>账户余额差（{evidence?.batchSize ? "批次" : "实例"}区间，非逐笔）{usage.observedBalanceDelta} CU</p>
          : evidence?.runtimeReleased && evidence.measurementSource === "remote_worker" ? <p>账户余额差未观测</p> : null}
      </div>;
    })}
  </details>;
}

const FLOW_DOWNLOAD_OPTION_LABELS: Record<FlowVideoDownloadOption, string> = {
  "720p_original": "720p 原片",
  "1080p_zero_credits": "官方重塑 1080p（0 积分）",
  "1080p_free": "官方重塑 1080p（免费）",
  "1080p_included": "官方重塑 1080p（会员已含）",
  "1080p_credits": "官方重塑 1080p（积分授权）",
};

function formatActualVideoDimensions(usage: ProviderUsage | null | undefined): string | null {
  if (!usage) return null;
  const hasDims = typeof usage.width === "number" && usage.width > 0 && typeof usage.height === "number" && usage.height > 0;
  const dims = hasDims ? `${usage.width}×${usage.height}` : null;
  if (dims && usage.resolution) {
    // 实测宽高为准：仅当 resolution 与实测短边吻合时拼接，避免把实际 720p 误标为 1080p。
    const shortSide = Math.min(usage.width!, usage.height!);
    return usage.resolution.toLowerCase() === `${shortSide}p` ? `${usage.resolution}（${dims}）` : dims;
  }
  return dims ?? usage.resolution ?? null;
}

function formatFlowDownloadOptionTag(usage: ProviderUsage | null | undefined): string | null {
  const option = usage?.flow?.downloadOption;
  if (!option) return null;
  const label = FLOW_DOWNLOAD_OPTION_LABELS[option];
  const hasDims = typeof usage.width === "number" && usage.width > 0 && typeof usage.height === "number" && usage.height > 0;
  if (hasDims) {
    const shortSide = Math.min(usage.width!, usage.height!);
    const expects1080 = option !== "720p_original";
    if ((expects1080 && shortSide < 1080) || (!expects1080 && shortSide !== 720)) {
      return `下载项：${label}`;
    }
  }
  return label;
}

function formatFlowObservedBalances(flow: FlowExecutionEvidence | undefined, unitLabel: string): string | null {
  if (!flow) return null;
  const parts: string[] = [];
  // 0 也是有效观测余额，仅在字段存在且为有限数字时展示，绝不依据余额推算单次扣费。
  if (typeof flow.observedBalanceBefore === "number" && Number.isFinite(flow.observedBalanceBefore)) {
    parts.push(`生成前 ${flow.observedBalanceBefore}`);
  }
  if (typeof flow.downloadBalanceBefore === "number" && Number.isFinite(flow.downloadBalanceBefore)) {
    parts.push(`下载前 ${flow.downloadBalanceBefore}`);
  }
  if (typeof flow.observedBalanceAfter === "number" && Number.isFinite(flow.observedBalanceAfter)) {
    parts.push(`结束后 ${flow.observedBalanceAfter}`);
  }
  if (!parts.length) return null;
  return `观测余额（不推算单次扣费）：${parts.join(" · ")} ${unitLabel}`;
}

function FlowRunEvidence({ run, proposal, originals, candidates = false }: {
  run: Run; proposal: Proposal | null | undefined; originals: boolean; candidates?: boolean;
}) {
  const ops = run.operations.filter(
    op => op.usage?.externalUnit === "flow_video_credits" || op.usage?.externalUnit === "flow_music_credits",
  );
  if (!ops.length) return null;
  const videoOps = ops.filter(op => op.usage?.externalUnit === "flow_video_credits");
  const musicOps = ops.filter(op => op.usage?.externalUnit === "flow_music_credits");
  const terminal = runEnded(run.state);
  return <details className="agent-run-scope"><summary>Flow 会员积分执行证据</summary>
    {videoOps.length > 0 && musicOps.length > 0
      ? <p>Flow 视频积分：{videoOps.length} 项操作 · Flow Music 积分：{musicOps.length} 项操作（两类积分独立核算）。</p>
      : videoOps.length > 0
        ? <p>Flow 视频积分：{videoOps.length} 项操作（与音乐积分独立核算）。</p>
        : <p>Flow Music 积分：{musicOps.length} 项操作（与视频积分独立核算）。</p>}
    {ops.map(op => {
      const usage = op.usage!;
      const unit = usage.externalUnit as keyof typeof FLOW_UNIT_LABEL;
      const unitLabel = flowUnitLabel(unit);
      const flow = usage.flow;
      const channelLabel = flow?.channel === "flow_music" || unit === "flow_music_credits" ? "Flow Music" : "Flow 视频";
      const countLabel = flow ? `页面产出 ${flow.outputCount} ${flow.channel === "flow_music" ? "首" : "条"}` : null;
      const original = proposal?.spec.operations.find(item => item.operationId === op.operationId);
      const confirmedId = original?.kind === "video" ? original.externalQuote?.quoteId : undefined;
      const quoteLabel = confirmedId && confirmedId !== flow?.quoteId ? "重核总报价"
        : originals && !confirmedId ? "执行时报价" : "确认总报价";
      // 已持久化的旧操作可能带有推算的 creditsSpent，当前协议没有逐单账单凭证。
      const quoted = flow?.creditsQuoted === null ? "确认时未标价"
        : flow ? `${quoteLabel} ${flow.creditsQuoted} ${unitLabel}`
        : usage.estimatedExternalAmount !== undefined ? `估算 ${usage.estimatedExternalAmount} ${unitLabel}` : null;
      const hdCap = original?.kind === "video" && original.parameters.hdMaxCredits !== undefined
        ? `高清预算上限 ${original.parameters.hdMaxCredits} ${unitLabel}`
        : null;
      const balances = formatFlowObservedBalances(flow, unitLabel);
      const delta = usage.observedBalanceDelta !== undefined
        ? `观测余额差 ${usage.observedBalanceDelta} ${unitLabel}`
        : terminal ? "余额差未采集" : null;
      const actualDurationMs = op.media?.durationMs ?? usage.mediaDurationMs;
      const actualDims = op.kind === "video" ? formatActualVideoDimensions(usage) : null;
      const downloadTag = op.kind === "video" && flow?.downloadOption
        ? `下载选项：${FLOW_DOWNLOAD_OPTION_LABELS[flow.downloadOption]}`
        : null;
      const media = actualDurationMs !== undefined || actualDims
        ? [
            actualDurationMs !== undefined ? `${op.kind === "music" ? "实际时长 " : ""}${(actualDurationMs / 1000).toFixed(1)} 秒` : null,
            actualDims,
          ].filter(Boolean).join(" · ")
        : null;
      const receipt = usage.providerReceiptId ? `回执 ${usage.providerReceiptId}` : null;
      return <div key={op.operationId}>
        <p>{[operationLabel(op, run.operations, originals, candidates), channelLabel, countLabel, downloadTag, media].filter(Boolean).join(" · ")}</p>
        <p>{[quoted, hdCap, "实扣未知", delta, balances, receipt].filter(Boolean).join(" · ")}</p>
      </div>;
    })}
  </details>;
}

function isFlowOriginalRun(run: Run, proposal: Proposal | null | undefined) {
  const ops = run.operations;
  if (run.origin.kind !== "proposal" || !ops.length || ops.length > MAX_FLOW_ORIGINALS || ops.some(op => op.kind !== "video")) return false;
  if (proposal) {
    return isFlowOriginalPlan(proposal.spec) && proposal.spec.operations.length === ops.length
      && ops.every((op, i) => op.operationId === proposal.spec.operations[i]!.operationId);
  }
  // 刷新时提案可能尚未读到：识别 15s 标准 Flow 原片与超 15s 延伸原片；旧 8 秒任务沿用原展示不误认。
  return ops.some(op => op.state === "succeeded") && ops.every(op => {
    if (op.state !== "succeeded") return !op.usage || op.usage.externalUnit === "flow_video_credits";
    const duration = op.media?.durationMs ?? op.usage?.mediaDurationMs;
    if (op.usage?.externalUnit !== "flow_video_credits" || duration == null) return false;
    return Math.round(duration / 1000) === FLOW_ORIGINAL_SECONDS || duration > 15_500;
  });
}

function flowOriginalFacts(op: Run["operations"][number], simulated: boolean) {
  if (op.state !== "succeeded") return null;
  const { usage, media } = op;
  const duration = media?.durationMs ?? usage?.mediaDurationMs;
  const dims = formatActualVideoDimensions(usage);
  const downloadTag = formatFlowDownloadOptionTag(usage);
  const facts = [duration != null && `${duration / 1000} 秒`, dims, downloadTag].filter(Boolean).join(" · ");
  return facts ? ` · ${simulated ? "模拟" : "实际"} ${facts}` : null;
}

function flowVideoOutputFacts(op: Run["operations"][number], simulated: boolean) {
  if (op.kind !== "video" || op.state !== "succeeded" || op.usage?.externalUnit !== "flow_video_credits") return null;
  const dims = formatActualVideoDimensions(op.usage);
  const downloadTag = formatFlowDownloadOptionTag(op.usage);
  const parts = [dims, downloadTag].filter(Boolean).join(" · ");
  return parts ? ` · ${simulated ? "模拟" : "实际"}输出 ${parts}` : null;
}

function flowOriginalOutputs(run: Run, revisions: RevisionCache | undefined) {
  const shots = run.operations.flatMap((op, i) =>
    op.state === "succeeded" ? [{ number: i + 1, blobId: op.media?.blobId }] : []);
  // 只匹配本次输出的准确修订，不跟随产物的最新版本。每条修订、每个镜次只用一次。
  const outputs = run.outputRevisions.map(ref => {
    const content = revisions?.[`${ref.artifactId}:${ref.revisionId}`]?.content;
    const blobId = content?.format === "media" ? content.blobId : undefined;
    const matches = blobId ? shots.filter(shot => shot.blobId === blobId) : [];
    const match = matches.length === 1 ? matches[0] : undefined;
    if (match) shots.splice(shots.indexOf(match), 1);
    return { ref, blobId, number: match?.number };
  });
  // Flow 逐镜串行发布。缓存不全或多镜共用同一文件时，只在数量和已有证据吻合时按发布顺序补号。
  const unnumbered = outputs.filter(output => output.number === undefined);
  if (unnumbered.length === shots.length && unnumbered.every(({ blobId }, i) =>
    !blobId || !shots[i]!.blobId || blobId === shots[i]!.blobId)) {
    unnumbered.forEach((output, i) => { output.number = shots[i]!.number; });
  }
  const tail = run.operations.length + 1;
  return outputs.sort((a, b) => (a.number ?? tail) - (b.number ?? tail));
}

export function RunCard({ run, onCancel, onOpen, simulated, proposals = [], artifacts, revisions, works = [], onRetry }: ScopeProps & {
  run: Run; onCancel: (run: Run) => void; onOpen: (id: string, revisionId: string) => void; simulated: boolean; proposals?: Proposal[]; onRetry?: () => void;
}) {
  // 本地请求直接受理的制作没有提案事实；提案来源的 run 才有原提案可回看。
  const originProposalId = run.origin.kind === "proposal" ? run.origin.proposalId : null;
  const proposal = originProposalId ? proposals.find(item => item.id === originProposalId) : null;
  const originals = isFlowOriginalRun(run, proposal);
  const candidateRun = singleShotCandidateRun(run, proposal);
  const srcVideoRun = proposal ? sourceVideoPlan(proposal.spec) : null;
  const isCandidate = candidateRun !== null;
  const hasExtendedOriginal = !proposal && originals && run.operations.some(op => {
    const ms = op.media?.durationMs ?? op.usage?.mediaDurationMs;
    return typeof ms === "number" && ms > 15_500;
  });
  const outputs = originals || isCandidate ? flowOriginalOutputs(run, revisions) : run.outputRevisions.map(ref => ({ ref, number: undefined }));
  const finished = run.operations.filter(op => op.state === "succeeded").length;
  const ended = runEnded(run.state);
  const videoOps = run.operations.filter(op => op.kind === "video");
  const playableShots = videoOps.filter(op => op.state === "succeeded" && Boolean(op.media?.blobId)).length;
  const percent = run.state === "succeeded" ? 100
    : run.state === "unknown" ? null
    : finished < run.operations.length ? Math.round((finished / run.operations.length) * 100) : null;
  const activeUnknownVideo = resolveUniqueRunningUnknownVideo(run);
  const runHeaderStateLabel = activeUnknownVideo
    ? `正在核对第 ${activeUnknownVideo.index}/${activeUnknownVideo.total} 镜`
    : RUN_STATE_LABEL[run.state];
  // unknown 单行提示优先展示后端具体说明原文（避免叠加前缀或与底部 issue 重复两遍警告），无具体说明时回退默认核对提示。
  const unknownNote = run.state === "unknown"
    ? (run.issue?.message.trim() || "执行结果待核实，尚未确认成功；核对完成前请勿重复提交制作。")
    : null;
  return <div className="agent-run" data-state={run.state}>
    <header><strong>{run.title}</strong><span>{runHeaderStateLabel}</span></header>
    {unknownNote ? <p className="agent-run-unknown-note" role="status">{unknownNote}</p> : null}
    {(() => {
      const runAutoEdit = getProposalAutoEdit(proposal as ProposalWithAutoEdit);
      const runAutoEditReason = getProposalAutoEditReason(proposal as ProposalWithAutoEdit);
      if (candidateRun) {
        return <FlowOriginalSummary
          count={candidateRun.count}
          isCandidate
          candidateSeconds={candidateRun.sourceVideoMode ? null : candidateRun.shotSeconds}
          sourceVideoMode={candidateRun.sourceVideoMode}
          sourceSeconds={candidateRun.sourceVideoMode ? candidateRun.shotSeconds : null}
          showHint={originals && (!ended || finished > 0 || runAutoEdit !== null)}
          autoEdit={runAutoEdit}
          autoEditReason={runAutoEditReason}
          context="run"
          hasSucceededOriginals={finished > 0}
        />;
      }
      if (srcVideoRun && srcVideoRun.count === run.operations.length) {
        return <FlowOriginalSummary
          count={srcVideoRun.count}
          sourceVideoMode={srcVideoRun.mode}
          sourceSeconds={srcVideoRun.sourceSeconds}
          showHint={!ended || finished > 0 || runAutoEdit !== null}
          autoEdit={runAutoEdit}
          autoEditReason={runAutoEditReason}
          context="run"
          hasSucceededOriginals={finished > 0}
        />;
      }
      if (originals) {
        return <FlowOriginalSummary
          count={run.operations.length}
          actualDurationOnly={hasExtendedOriginal}
          showHint={!ended || finished > 0 || runAutoEdit !== null}
          autoEdit={runAutoEdit}
          autoEditReason={runAutoEditReason}
          context="run"
          hasSucceededOriginals={finished > 0}
        />;
      }
      return null;
    })()}
    <p>{run.operations.length} 个制作步骤 · 已完成 {finished}{percent !== null ? `（${percent}%）` : ""}
      {videoOps.length > 0 ? ` · 已可播放 ${playableShots}/${videoOps.length} ${isCandidate ? "版" : "镜"}` : null}
      {(originals || isCandidate) && finished > outputs.length ? ` · ${finished - outputs.length} ${isCandidate ? "个候选" : "条原片"}暂不可查看` : null}</p>
    <ol className="agent-run-operations">{run.operations.map((op, index) => {
      const pendingAfterActiveUnknown = Boolean(
        activeUnknownVideo
        && op.state === "pending"
        && index > activeUnknownVideo.operationIndex,
      );
      const isUnknownOp = run.state === "unknown" && op.state !== "succeeded" && !pendingAfterActiveUnknown;
      const opStateLabel = op.state === "pending" && ended ? "未执行"
        : isUnknownOp ? "结果待核实"
        : OP_STATE_LABEL[op.state];
      return <li key={op.operationId} data-state={isUnknownOp ? "unknown" : op.state}>
      <span>{operationLabel(op, run.operations, originals, isCandidate)}{originals || isCandidate ? flowOriginalFacts(op, simulated) : flowVideoOutputFacts(op, simulated)}</span><small>{opStateLabel}</small>
    </li>;
    })}</ol>
    {simulated ? <p className="agent-model-note">模拟执行 · 无真实媒体扣费</p> : null}
    {run.issue && run.state !== "unknown" ? <p role="status">{run.issue.message}</p> : null}
    {run.audioSummary ? <AudioSummaryView summary={run.audioSummary} title="本次制作的声音" /> : null}
    <ColabRunEvidence run={run} />
    <FlowRunEvidence run={run} proposal={proposal} originals={originals} candidates={isCandidate} />
    <p>{run.finance == null ? "本次制作无供应商费用记账。"
      : run.finance.state === "settled" ? `费用已核对 · ${money(run.finance.settledMinor)}`
      : run.finance.state === "pending_reconciliation"
      ? `供应商账单待核对（${run.finance.settledMinor > 0 ? `已核对 ${money(run.finance.settledMinor)}，` : ""}待核对部分估算 ${money(run.finance.pendingUnknownMinor)}）`
      : `已授权制作 · 本次预留 ${money(run.finance.reservedMinor)}`}</p>
    {run.origin.kind === "proposal" ? (proposal ? <details className="agent-run-scope"><summary>回看原提案：{proposal.spec.title}</summary>
        <ProposalPrice proposal={proposal} /><ProposalScope simulated={proposal.priceDisclosure.startsWith("【模拟报价】")} spec={proposal.spec} audioSummary={proposal.audioSummary} artifacts={artifacts} revisions={revisions} works={works} onOpen={onOpen} />
      </details> : <p>原提案暂不可读。<button type="button" onClick={onRetry}>重试读取</button></p>) : null}
    <div className="agent-production-actions">
      {outputs.map(({ ref, number }, index) => {
        const artifact = artifacts?.find(item => item.id === ref.artifactId);
        const rev = revisions?.[`${ref.artifactId}:${ref.revisionId}`];
        const isVideo = artifact?.kind === "video" || (rev?.content.format === "media" && rev.content.mimeType.startsWith("video/"));
        const versionTag = rev ? ` v${rev.revisionNumber}` : "";
        const label = isCandidate ? (number === undefined ? `查看候选 ${index + 1}` : `查看候选 ${number}`)
          : originals ? number === undefined ? `查看产出 ${index + 1}` : `查看原片 ${number}`
          : run.outputRevisions.length > 1
          ? artifact
            ? `查看${isVideo ? "成片视频" : artifact.title}${versionTag}`
            : `查看产出 ${index + 1}`
          : isVideo
            ? `播放成片${versionTag}`
            : "查看产出";
        return <button type="button" key={`${ref.artifactId}:${ref.revisionId}`} onClick={() => onOpen(ref.artifactId, ref.revisionId)}>{label}</button>;
      })}
      {!runEnded(run.state) ? <button type="button" disabled={run.state === "cancel_requested"} onClick={() => onCancel(run)}>停止制作</button> : null}
    </div>
  </div>;
}

// T3 来源署名：按实际 sources 数组展示作者/来源/许可；无来源不造署名，旧记录缺省视为空。
// 托盘收拢为单行摘要（舞台纵向预算按此计提）：完整署名与适用范围折叠在详情内，展开时由舞台滚动承接。
function MediaSources({ sources }: { sources: MediaContent["sources"] }) {
  if (!sources?.length) return null;
  const needsAttribution = sources.some(source => source.attributionText || source.usageScope);
  return <details className="agent-media-sources" aria-label="素材来源">
    <summary>素材来源 · {sources.length} 项{needsAttribution ? " · 发布需保留署名" : ""}</summary>
    {sources.map(source => <div key={`${source.provider}:${source.assetId}`}>
      {source.title ? <strong>{source.title}</strong> : null}
      <MediaSourceDetails source={source} />
    </div>)}
  </details>;
}

export interface MediaPlaybackState {
  currentTime: number;
  duration: number | null;
  paused: boolean;
  event: "pause" | "play" | "seeked" | "timeupdate" | "metadata";
}

export function MediaPreview({ title, content, simulated, onTimeUpdate, onPlaybackChange, onDimensionsChange, initialTime, revision, finalized, mainProject, projects, hideDirectDownload = false, preload = "none", eagerMedia = false }: {
  title?: string | undefined; content: MediaContent; revision?: ArtifactRevision; finalized?: boolean; mainProject?: RevisionRef | null; projects?: RevisionRef[]; simulated: boolean;
  onTimeUpdate?: ((seconds: number) => void) | undefined;
  onPlaybackChange?: ((state: MediaPlaybackState) => void) | undefined;
  onDimensionsChange?: ((dims: { width: number; height: number; durationSec: number | null }) => void) | undefined;
  initialTime?: number | undefined;
  hideDirectDownload?: boolean | undefined;
  preload?: "none" | "metadata" | undefined;
  eagerMedia?: boolean | undefined;
}) {
  const url = blobUrl(content.blobId);
  const [container, visible] = useNearViewport<HTMLDivElement>();
  const mediaVisible = eagerMedia || visible;
  const preview = content.upload?.previewBlobId ? blobUrl(content.upload.previewBlobId) : url;
  const poster = content.upload?.firstFrame?.blobId ? blobUrl(content.upload.firstFrame.blobId) : blobUrl(content.blobId, "poster");
  const [dimensions, setDimensions] = useState<{ blobId: string; width: number; height: number } | null>(null);
  const size = dimensions?.blobId === content.blobId ? dimensions : null;
  const emitPlayback = (element: HTMLMediaElement, event: MediaPlaybackState["event"]) => {
    const duration = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : null;
    onPlaybackChange?.({ currentTime: element.currentTime, duration, paused: element.paused, event });
  };
  return <div ref={container} className="agent-preview-media">
    {content.mimeType.startsWith("video/") ? <video key={preview} controls playsInline preload={preload} src={mediaVisible ? preview : undefined} poster={mediaVisible ? poster : undefined} aria-label={finalized ? "定稿视频" : "视频预览"}
      onTimeUpdate={event => { onTimeUpdate?.(event.currentTarget.currentTime); emitPlayback(event.currentTarget, "timeupdate"); }}
      onPause={event => emitPlayback(event.currentTarget, "pause")}
      onPlay={event => emitPlayback(event.currentTarget, "play")}
      onSeeked={event => emitPlayback(event.currentTarget, "seeked")}
      style={size ? { "--frame-video-ratio": size.width / size.height, aspectRatio: `${size.width} / ${size.height}` } as CSSProperties : undefined}
      onLoadedMetadata={event => {
        const video = event.currentTarget;
        const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
        if (video.videoWidth && video.videoHeight) {
          setDimensions({ blobId: content.blobId, width: video.videoWidth, height: video.videoHeight });
          onDimensionsChange?.({ width: video.videoWidth, height: video.videoHeight, durationSec });
        } else if (durationSec !== null) {
          onDimensionsChange?.({ width: 0, height: 0, durationSec });
        }
        if (initialTime && Number.isFinite(video.duration)) video.currentTime = Math.min(initialTime, video.duration);
        emitPlayback(video, "metadata");
      }}>{revision && content.subtitles?.mode === "soft" ? <track default kind="captions" label="作品字幕" src={subtitleDownloadUrl(revision, "vtt")} /> : null}</video>
      : content.mimeType.startsWith("image/") ? <img src={url} alt={content.upload?.fileName ?? "图片产出"} onLoad={event => {
        const image = event.currentTarget;
        setDimensions({ blobId: content.blobId, width: image.naturalWidth, height: image.naturalHeight });
        if (image.naturalWidth && image.naturalHeight) onDimensionsChange?.({ width: image.naturalWidth, height: image.naturalHeight, durationSec: null });
      }} /> : <audio key={url} controls preload={preload} src={mediaVisible ? url : undefined} aria-label={content.dub ? "配音预览" : content.upload || !content.sources?.length ? "音频预览" : "音乐预览"}
        onTimeUpdate={event => { onTimeUpdate?.(event.currentTarget.currentTime); emitPlayback(event.currentTarget, "timeupdate"); }}
        onPause={event => emitPlayback(event.currentTarget, "pause")}
        onPlay={event => emitPlayback(event.currentTarget, "play")}
        onSeeked={event => emitPlayback(event.currentTarget, "seeked")}
        onLoadedMetadata={event => {
          const audio = event.currentTarget;
          const durationSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
          if (durationSec !== null) onDimensionsChange?.({ width: 0, height: 0, durationSec });
          if (initialTime && Number.isFinite(audio.duration)) audio.currentTime = Math.min(initialTime, audio.duration);
          emitPlayback(audio, "metadata");
        }} />}
    {content.mimeType.startsWith("image/") && dimensions?.blobId === content.blobId && dimensions.width > 0 && dimensions.height > 0
      ? <span className="agent-stage-muted">实际尺寸 {dimensions.width}×{dimensions.height}</span> : null}
    {/* B13-POLISH-02 放映信息托条：连接说明/导出/来源收进同一条带，舞台内呈现为暖灰托盘（见 review-workspace.css）。 */}
    <div className="agent-stage-plinth">
      {simulated && !content.upload ? <small className="agent-stage-muted">模拟媒体连接</small> : null}
      {revision ? <RevisionExports title={title} key={revision.revisionId} revision={revision} mainProject={mainProject} projects={projects} finalized={finalized} hideDirectDownload={hideDirectDownload} /> : !hideDirectDownload ? <a href={`${url}?download=1`} download>下载文件</a> : null}
      <MediaSources sources={content.sources} />
    </div>
  </div>;
}

const TEXT_PREVIEW_BYTES = 256 * 1024;

async function readTextPreview(url: string, signal: AbortSignal): Promise<{ value: string; truncated: boolean }> {
  // 多取一字节才能区分恰好达到上限和仍有后文。即使服务器忽略 Range，也及时停止读取。
  const response = await fetch(url, { headers: { Range: `bytes=0-${TEXT_PREVIEW_BYTES}` }, signal });
  if (response.status === 416 && response.headers.get("content-range") === "bytes */0") return { value: "", truncated: false };
  if (!response.ok || !response.body) throw new Error(`工程文件读取失败（${response.status}）`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let value = "", remaining = TEXT_PREVIEW_BYTES;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return { value: value + decoder.decode(), truncated: false };
      value += decoder.decode(chunk.value.subarray(0, remaining), { stream: true });
      remaining -= chunk.value.byteLength;
      if (remaining < 0) {
        await reader.cancel();
        return { value, truncated: true };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function FilePreview({ content, showPath = true }: { content: FileContent; showPath?: boolean }) {
  const url = blobUrl(content.blobId);
  const textual = content.mimeType.startsWith("text/") || ["application/json", "application/javascript", "application/xml", "image/svg+xml"].includes(content.mimeType);
  const [read, setRead] = useState<{ url: string; value: string; truncated: boolean } | { url: string; error: true } | null>(null);
  useEffect(() => {
    if (!textual || content.sizeBytes === 0) return;
    const controller = new AbortController();
    readTextPreview(url, controller.signal).then(result => {
      if (!controller.signal.aborted) setRead({ url, ...result });
    }, () => {
      if (!controller.signal.aborted) setRead({ url, error: true });
    });
    return () => controller.abort();
  }, [textual, url, content.sizeBytes]);
  const result = content.sizeBytes === 0 ? { value: "", truncated: false } : read?.url === url ? read : null;
  return <div className="agent-preview-file">
    {showPath ? <p className="agent-file-facts">{content.path}<small>{content.mimeType}</small></p> : null}
    <a href={url + "?download=1"} download={content.path.split("/").at(-1)}>下载文件</a>
    {textual ? result && "error" in result ? <p className="agent-stage-muted" role="status">文本读取失败，可下载原文件。</p>
      : result ? <>{result.value.length || result.truncated ? <pre className="agent-file-text">{result.value}</pre> : <p className="agent-stage-muted">空文件</p>}
        {result.truncated ? <p className="agent-stage-muted">内容较长，仅显示前 256 KiB。</p> : null}</> : <p className="agent-stage-muted">正在读取…</p>
      : <p className="agent-stage-muted">二进制文件不在页面内解释，请下载原字节使用。</p>}
  </div>;
}

export function ProjectFileDisclosure({ file, label, purpose }: {
  file: Pick<CreativeProjectContent["files"][number], "relativePath" | "blobId" | "mimeType" | "sizeBytes">;
  label?: string; purpose?: string;
}) {
  const [open, setOpen] = useState(false);
  // 早期封存的 TSX 等源码统一登记为 octet-stream，展示时按该版清单的文件名读取为纯文本。
  const mimeType = file.mimeType === undefined || file.mimeType === "application/octet-stream" ? projectFileMime(file.relativePath) : file.mimeType;
  return <details className="agent-project-file" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{label ?? file.relativePath}{purpose ? <small>{purpose === "source" ? "源文件" : purpose}</small> : null}</summary>
    {open ? <FilePreview key={file.blobId} showPath={false} content={{ format: "file", path: file.relativePath, blobId: file.blobId, ...(file.sizeBytes === undefined ? {} : { sizeBytes: file.sizeBytes }),
      mimeType }} /> : null}
  </details>;
}

export function ProjectPreview({ content, revision }: { content: CreativeProjectContent; revision?: ArtifactRevision }) {
  return <div className="agent-preview-project">
    <p>{content.files.length} 个文件{content.timelineFiles.length ? ` · ${content.timelineFiles.length} 个时间线文件` : ""}{content.dependencyLocks.length ? ` · ${content.dependencyLocks.length} 个锁定依赖` : ""}</p>
    <ul>{content.files.map(file => <li key={file.relativePath}><ProjectFileDisclosure file={file} purpose={file.purpose} /></li>)}</ul>
    <p className="agent-stage-muted">入口 {content.entrypoint.argv.join(" ")} · 运行镜像 {content.runtimeImage}</p>
    {revision ? <RevisionExports revision={revision} /> : null}
  </div>;
}

export function ImageSetPreview({
  title,
  revision,
  content,
  simulated = false,
  hideDirectDownload = false,
  onDimensionsChange,
}: {
  title?: string | undefined;
  revision?: ArtifactRevision | undefined;
  content: ImageSetContent;
  simulated?: boolean | undefined;
  hideDirectDownload?: boolean | undefined;
  onDimensionsChange?: ((dims: { width: number; height: number; durationSec: number | null }) => void) | undefined;
}) {
  const items = content.items;
  const [activeIndex, setActiveIndex] = useState(0);
  const [viewMode, setViewMode] = useState<"slide" | "grid">("slide");
  const safeIndex = items.length === 0 ? 0 : Math.min(activeIndex, items.length - 1);
  const activeItem = items[safeIndex] ?? items[0]!;
  const padOrdinal = (n: number) => String(n).padStart(2, "0");

  const onDimensionsChangeRef = useRef(onDimensionsChange);
  onDimensionsChangeRef.current = onDimensionsChange;
  const lastReportedDimsKeyRef = useRef("");
  const revisionIdKey = revision?.revisionId ?? "";
  const activeWidth = activeItem?.width ?? 0;
  const activeHeight = activeItem?.height ?? 0;

  useEffect(() => {
    if (activeWidth > 0 && activeHeight > 0) {
      const nextKey = `${revisionIdKey}:${activeWidth}x${activeHeight}`;
      if (lastReportedDimsKeyRef.current !== nextKey) {
        lastReportedDimsKeyRef.current = nextKey;
        onDimensionsChangeRef.current?.({ width: activeWidth, height: activeHeight, durationSec: null });
      }
    }
  }, [revisionIdKey, activeWidth, activeHeight]);

  return (
    <div
      className="agent-preview-media agent-preview-image-set"
      aria-label={`套图预览（共 ${items.length} 张）`}
      onKeyDown={event => {
        if (viewMode !== "slide" || items.length <= 1) return;
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          setActiveIndex(idx => Math.max(0, Math.min(idx, items.length - 1) - 1));
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          setActiveIndex(idx => Math.min(items.length - 1, idx + 1));
        }
      }}
      style={{ display: "flex", flexDirection: "column", gap: "12px" }}
    >
      <div
        className="agent-image-set-toolbar"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
          flexWrap: "wrap",
          padding: "6px 10px",
          border: "1px solid var(--frame-line)",
          background: "var(--frame-surface)",
          borderRadius: "8px",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        <span className="agent-stage-muted" style={{ fontSize: "13px" }}>
          套图 · 共 {items.length} 张
          {content.aspectRatio ? ` · ${content.aspectRatio}` : ""}
          {activeItem ? ` · ${activeItem.width}×${activeItem.height}` : ""}
        </span>
        {items.length > 1 ? (
          <div role="group" aria-label="套图视图模式" style={{ display: "inline-flex", gap: "6px" }}>
            <button
              type="button"
              aria-pressed={viewMode === "slide"}
              onClick={() => setViewMode("slide")}
              style={{
                padding: "3px 10px",
                borderRadius: "999px",
                fontSize: "12px",
                border: "1px solid var(--frame-line-strong)",
                background: viewMode === "slide" ? "var(--frame-active)" : "transparent",
                color: "var(--frame-ink)",
                cursor: "pointer",
              }}
            >
              单张翻页
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "grid"}
              onClick={() => setViewMode("grid")}
              style={{
                padding: "3px 10px",
                borderRadius: "999px",
                fontSize: "12px",
                border: "1px solid var(--frame-line-strong)",
                background: viewMode === "grid" ? "var(--frame-active)" : "transparent",
                color: "var(--frame-ink)",
                cursor: "pointer",
              }}
            >
              网格总览
            </button>
          </div>
        ) : null}
      </div>

      {viewMode === "slide" ? (
        <>
          <div
            className="agent-image-set-stage"
            style={{
              position: "relative",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "10px",
              padding: "12px",
              background: "var(--frame-plinth)",
              border: "1px solid var(--frame-line)",
              borderRadius: "10px",
            }}
          >
            <img
              key={activeItem.blobId}
              src={blobUrl(activeItem.blobId)}
              alt={activeItem.caption || `套图第 ${safeIndex + 1} 张`}
              style={{
                maxWidth: "100%",
                maxHeight: "68vh",
                width: "auto",
                height: "auto",
                objectFit: "contain",
                borderRadius: "4px",
              }}
            />
            <div
              className="agent-image-set-nav"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                width: "100%",
                gap: "12px",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              <button
                type="button"
                aria-label="上一张卡片"
                disabled={safeIndex === 0}
                onClick={() => setActiveIndex(Math.max(0, safeIndex - 1))}
                style={{
                  padding: "4px 12px",
                  borderRadius: "999px",
                  fontSize: "12px",
                  border: "1px solid var(--frame-line-strong)",
                  background: "var(--frame-surface)",
                  color: "var(--frame-ink)",
                  cursor: safeIndex === 0 ? "not-allowed" : "pointer",
                  opacity: safeIndex === 0 ? 0.38 : 1,
                }}
              >
                上一张
              </button>
              <span
                className="agent-image-set-page-indicator"
                aria-live="polite"
                style={{ fontSize: "13px", color: "var(--frame-ink)", letterSpacing: "0.04em" }}
              >
                {padOrdinal(safeIndex + 1)} / {padOrdinal(items.length)}
              </span>
              <button
                type="button"
                aria-label="下一张卡片"
                disabled={safeIndex >= items.length - 1}
                onClick={() => setActiveIndex(Math.min(items.length - 1, safeIndex + 1))}
                style={{
                  padding: "4px 12px",
                  borderRadius: "999px",
                  fontSize: "12px",
                  border: "1px solid var(--frame-line-strong)",
                  background: "var(--frame-surface)",
                  color: "var(--frame-ink)",
                  cursor: safeIndex >= items.length - 1 ? "not-allowed" : "pointer",
                  opacity: safeIndex >= items.length - 1 ? 0.38 : 1,
                }}
              >
                下一张
              </button>
            </div>
          </div>

          {activeItem.caption ? (
            <p
              className="agent-image-set-caption"
              style={{
                margin: 0,
                padding: "8px 12px",
                fontSize: "13px",
                lineHeight: 1.55,
                borderLeft: "2px solid var(--frame-line-strong)",
                color: "var(--frame-ink)",
              }}
            >
              {activeItem.caption}
            </p>
          ) : null}

          {items.length > 1 ? (
            <div
              className="agent-image-set-filmstrip"
              role="list"
              aria-label="套图缩略图导航"
              style={{
                display: "flex",
                gap: "8px",
                overflowX: "auto",
                paddingBottom: "4px",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {items.map((card, idx) => {
                const selected = idx === safeIndex;
                return (
                  <button
                    key={`${card.itemId}-${idx}`}
                    type="button"
                    role="listitem"
                    aria-label={`查看第 ${idx + 1} 张卡片${card.caption ? `：${card.caption}` : ""}`}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => setActiveIndex(idx)}
                    style={{
                      flex: "0 0 auto",
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: "4px",
                      padding: "4px",
                      background: selected ? "var(--frame-soft)" : "transparent",
                      border: selected ? "1.5px solid var(--frame-ink)" : "1px solid var(--frame-line)",
                      borderRadius: "6px",
                      color: "var(--frame-ink)",
                      cursor: "pointer",
                      opacity: selected ? 1 : 0.72,
                    }}
                  >
                    <img
                      src={blobUrl(card.blobId)}
                      alt=""
                      loading="lazy"
                      style={{
                        width: "48px",
                        height: "64px",
                        objectFit: "cover",
                        borderRadius: "3px",
                        background: "var(--frame-plinth)",
                      }}
                    />
                    <small style={{ fontSize: "11px" }}>{padOrdinal(idx + 1)}</small>
                  </button>
                );
              })}
            </div>
          ) : null}
        </>
      ) : (
        <div
          className="agent-image-set-grid"
          role="list"
          aria-label="套图网格总览"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(148px, 1fr))",
            gap: "12px",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {items.map((card, idx) => (
            <button
              key={`${card.itemId}-${idx}`}
              type="button"
              role="listitem"
              aria-label={`放大查看第 ${idx + 1} 张卡片${card.caption ? `：${card.caption}` : ""}`}
              onClick={() => {
                setActiveIndex(idx);
                setViewMode("slide");
              }}
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "stretch",
                gap: "6px",
                padding: "8px",
                background: "var(--frame-surface)",
                border: idx === safeIndex ? "1.5px solid var(--frame-ink)" : "1px solid var(--frame-line)",
                borderRadius: "8px",
                color: "var(--frame-ink)",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "11px", color: "var(--frame-muted)" }}>
                <span>#{padOrdinal(idx + 1)}</span>
                <span>{card.width}×{card.height}</span>
              </div>
              <img
                src={blobUrl(card.blobId)}
                alt={card.caption || `第 ${idx + 1} 张卡片`}
                loading="lazy"
                style={{
                  width: "100%",
                  aspectRatio: `${card.width} / ${card.height}`,
                  objectFit: "cover",
                  borderRadius: "4px",
                  background: "var(--frame-plinth)",
                }}
              />
              {card.caption ? (
                <span
                  style={{
                    fontSize: "12px",
                    lineHeight: 1.4,
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    overflow: "hidden",
                  }}
                >
                  {card.caption}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      )}

      <div className="agent-stage-plinth">
        {simulated ? <small className="agent-stage-muted">模拟媒体连接</small> : null}
        {revision ? (
          <RevisionExports
            title={title}
            key={revision.revisionId}
            revision={revision}
            hideDirectDownload={hideDirectDownload}
          />
        ) : null}
      </div>
    </div>
  );
}

// 修订正文按 format 判别渲染；调用方只提供准确修订，不预读内容。
export function RevisionBody({ title, revision, simulated, onTimeUpdate, onPlaybackChange, onDimensionsChange, initialTime, subtitleEditor, hideDirectDownload = false, preload, eagerMedia }: { title?: string; revision: ArtifactRevision; simulated: boolean;
  onTimeUpdate?: ((seconds: number) => void) | undefined;
  onPlaybackChange?: ((state: MediaPlaybackState) => void) | undefined;
  onDimensionsChange?: ((dims: { width: number; height: number; durationSec: number | null }) => void) | undefined;
  initialTime?: number | undefined; subtitleEditor?: { buffers: ReviewBuffers; onSaved: (ref: RevisionRef) => void; onBufferChange?: (() => void) | undefined; autoEdit?: boolean | undefined } | undefined;
  hideDirectDownload?: boolean | undefined;
  preload?: "none" | "metadata" | undefined;
  eagerMedia?: boolean | undefined;
}) {
  const { content, archivedAt } = revision;
  if (archivedAt) return <p className="agent-stage-muted" role="status">这份历史草稿的媒体已超过保留期，现已归档。定稿和已认可版本仍可查看。</p>;
  if (content.format === "subtitles") return <Suspense fallback={<p>正在读取字幕…</p>}><SubtitleTrackPanel key={revision.revisionId} track={content} revision={revision} editor={subtitleEditor} /></Suspense>;
  if (content.format === "markdown") return <>
    <MarkdownBody content={content} />
    <RevisionExports title={title} key={revision.revisionId} revision={revision} hideDirectDownload={hideDirectDownload} />
  </>;
  if (content.format === "image_set") return <ImageSetPreview title={title} revision={revision} content={content} simulated={simulated} hideDirectDownload={hideDirectDownload} onDimensionsChange={onDimensionsChange} />;
  if (content.format === "media") return <MediaPreview title={title} revision={revision} content={content} simulated={simulated} onTimeUpdate={onTimeUpdate} onPlaybackChange={onPlaybackChange} onDimensionsChange={onDimensionsChange} initialTime={initialTime} hideDirectDownload={hideDirectDownload} preload={preload} eagerMedia={eagerMedia} />;
  if (content.format === "file") return <FilePreview content={content} />;
  return <ProjectPreview content={content} revision={revision} />;
}
