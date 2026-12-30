import type {
  ArtifactHead,
  ArtifactRevision,
  ContentSource,
  EditJob,
  MediaContent,
  MediaProvenance,
  Proposal,
  ProposalAutoEditReason,
  ProposalAutoEditState,
  Message, RequestProgress,
  ReviewGroup,
  ReviewItem,
  ReviewRole,
  RevisionRef,
  Run,
  SubtitleTrack,
  Work,
} from "../../shared/agent/generated/contracts.js";
import { formatDurationText } from "../../shared/agent/edit-presentation.js";
import { dedupeUnresolvedItems } from "../../shared/agent/unresolved-dedup.js";
import { MATERIAL_PROVIDER_LABELS } from "./material-labels.js";
import { sameSource } from "./review-content.js";
import type { ReviewBuffers } from "./review-edits.js";
import { runEnded } from "./workspace-state.js";

// 工作台前端只读投影与对话引用构建：
// 所有事实来自服务端契约（Work / Run / Proposal / ArtifactRevision），不猜未记录字段，也不触发任何制作或扣费。

export type SourceCategory = "upload" | "free_material" | "generated" | "local_asr";

export interface UnifiedSourceSummary {
  categories: SourceCategory[];
  mixed: boolean;
  /** 面向界面的统一来源标签：上传 / 已采用免费 / 生成 / 混合（…） */
  label: string;
  /** 可核实的具体来源名（文件名、免费素材平台名等），无记录时为空。 */
  details: string[];
}

export interface PlaybackAnchor {
  workId: string | null;
  workTitle: string | null;
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  label: string;
  role: ReviewRole | "artifact";
  /** 当前所看修订归属的 runId；独立上传 MP4 为 null。 */
  runId?: string | null;
  /** 当前所看修订契约记录的媒体总时长（毫秒），用于校验 run.segments 是否完整覆盖成片。 */
  mediaDurationMs?: number | null;
  /** 当前所看媒体主类型，音频预览绝不套用视频 run.segments。 */
  mediaKind?: "video" | "audio" | null;
  currentTimeSec: number;
  durationSec: number | null;
  paused: boolean;
  /** 仅用户显式暂停或暂停状态下拖动时间点后置 true，避免刚加载尚未播放就误抢“这里”。 */
  explicitlyPaused: boolean;
  /** 是否指向该产物当前最新稿（旧版不能绑定会触发过期拒绝的 Target，但文本仍准确指向旧版与秒数）。 */
  isCurrentDraft: boolean;
  updatedAt: number;
}

export interface StageComposeAction {
  text: string;
  target?: {
    artifactId: string;
    revisionId: string;
    workId: string | null;
    segment?: { runId: string; segmentId: string } | null;
  } | null;
  targetLabel?: string | null;
  targetTimeSec?: number | null;
}

export interface DeliveryFacts {
  versionLabel: string;
  aspectRatioLabel: string | null;
  dimensionsLabel: string | null;
  durationMs: number | null;
  durationLabel: string | null;
  /** 画幅与时长合并摘要（例如 `16:9（1920×1080） · 15 秒` 或 `15 秒`）。 */
  frameDurationLabel: string | null;
  source: UnifiedSourceSummary | null;
}

export type ShotVisualState = "ready" | "running" | "pending" | "failed" | "cancelled" | "unknown" | "unexecuted";

export interface WorkStageShot {
  id: string;
  index: number;
  label: string;
  state: ShotVisualState;
  stateLabel: string;
  /** 严格为真才可点击预览：仅已完成且具备未归档可播媒体的分镜。 */
  playable: boolean;
  media: MediaContent | null;
  revisionRef: RevisionRef | null;
  reviewTarget: {
    workId: string;
    groupId: string;
    itemId: string;
    artifactId: string;
    revisionId: string;
  } | null;
  segmentRef: { runId: string; segmentId: string } | null;
  source: UnifiedSourceSummary | null;
  durationMs: number | null;
  startMs: number | null;
}

export type { ProposalAutoEditReason, ProposalAutoEditState };
export type ProposalWithAutoEdit = Proposal;

export interface LatestVideoDeliveryTarget {
  workId: string;
  groupId: string;
  itemId: string;
  artifactId: string;
  revisionId: string;
  label: string;
  revisionNumber: number | null;
  blobId: string | null;
  mimeType: string | null;
}

export interface ReadySubtitleDeliveryTarget {
  workId: string;
  groupId: string;
  itemId: string;
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  cueCount: number;
  approved: boolean;
}

export interface DiscoveredWorkOutput {
  ref: RevisionRef;
  label: string;
  revisionNumber: number | null;
  isVideo: boolean;
}

export interface RankedVideoDelivery {
  group: ReviewGroup;
  item: ReviewItem;
  source: Extract<ContentSource, { kind: "artifact_revision" }>;
  /** 原 reviewGroups 展平顺序下标（仅在可靠信号并列或资料不全时作为确定性回退）。 */
  index: number;
  /** 归档、非可播视频或由失败/未成功运行产出的修订视为无效，不得作为最新成片或有效下载。 */
  eligible: boolean;
  archived: boolean;
  failedProducingRun: boolean;
  fromSucceededRender: boolean;
  renderRunId: string | undefined;
  fromFlowOriginal: boolean;
  revisionTimestampMs: number | null;
  succeededRunTimestampMs: number | null;
  revisionNumber: number | null;
  blobId: string | null;
  mimeType: string | null;
  target: LatestVideoDeliveryTarget;
}

export interface WorkStageStatusSummary {
  deliveryLabel?: string | undefined;
  deliveryNotice?: string | undefined;
  stepLabel: string;
  stepTone: "active" | "warning" | "danger" | "ready" | "idle";
  isUnknown: boolean;
  playableShots: number;
  totalShots: number;
  shots: WorkStageShot[];
  sources: UnifiedSourceSummary | null;
  primaryRun: Run | null;
  hasFlowOriginals: boolean;
  /** 已有经过剪辑/合成渲染的成片交付（区分于纯 Flow 原片）。 */
  hasRenderedFinal: boolean;
  /** 结构化委托自动剪合状态（来自 Proposal.autoEdit；普通无委托提案为 null）。 */
  autoEdit: ProposalAutoEditState | null;
  /** 结构化停止细分原因（来自 Proposal.autoEditReason；无停止原因时为 null）。 */
  autoEditReason: ProposalAutoEditReason | null;
  /** 按真实最新变动与有效性统一排序后的视频审阅项（WorkCenter / WorkStagePanel / 进度条共用单一来源）。 */
  rankedVideos: RankedVideoDelivery[];
  /** 最新有效已渲染/可审阅成片入口（供首页直接预览最新成片与一键下载；归档/失败绝不返回）。 */
  latestVideoTarget: LatestVideoDeliveryTarget | null;
  /** 仅当本次进行中的请求（activeRequestId）对应的本地 render run 已成功且成片可播可审阅时有值。 */
  requestRenderedVideoTarget: LatestVideoDeliveryTarget | null;
  /** 本作品已载入的实时字幕草稿目标（严格按当前 draft 修订读取真实版本与条数，绝不混同成片渲染或覆盖新版）。 */
  readySubtitleTarget: ReadySubtitleDeliveryTarget | null;
  discoveredOutputs: DiscoveredWorkOutput[];
}

export interface CoSourcedSide {
  group: ReviewGroup;
  item: ReviewItem;
  draft: Extract<ContentSource, { kind: "artifact_revision" }>;
  revision: ArtifactRevision;
}

export type CoSourcedTtsResult =
  | { kind: "none" }
  | {
      kind: "loading";
      counterpartGroup: ReviewGroup;
      counterpartItem: ReviewItem;
      counterpartRef: RevisionRef;
    }
  | {
      kind: "blocked";
      reason: string;
      counterpartGroup: ReviewGroup;
      counterpartItem: ReviewItem;
    }
  | {
      kind: "paired";
      sameGroup: boolean;
      voice: CoSourcedSide;
      subtitle: CoSourcedSide;
      voiceApproved: boolean;
      subtitleApproved: boolean;
      bothApproved: boolean;
    };

const SOURCE_CATEGORY_ORDER: readonly SourceCategory[] = ["upload", "free_material", "generated", "local_asr"];
const SOURCE_CATEGORY_LABELS: Record<SourceCategory, string> = {
  upload: "上传",
  free_material: "已采用免费",
  generated: "生成",
  local_asr: "本地语音转写",
};

const FLOW_ORIGINAL_SECONDS = 15;
const MAX_FLOW_ORIGINALS = 8;

const OP_PROGRESS_LABELS: Record<Run["operations"][number]["kind"], string> = {
  video: "正在生成视频",
  music: "正在生成音乐",
  image: "正在生成图片",
  speech: "正在生成配音",
  render: "正在渲染成片",
};

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) [x, y] = [y, x % y];
  return x || 1;
}

export function formatAspectRatio(width: number, height: number): string | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const ratio = width / height;
  const standard: Array<[number, string]> = [
    [16 / 9, "16:9"],
    [9 / 16, "9:16"],
    [1, "1:1"],
    [4 / 3, "4:3"],
    [3 / 4, "3:4"],
    [21 / 9, "21:9"],
    [2.39, "2.39:1"],
  ];
  for (const [target, label] of standard) {
    if (Math.abs(ratio - target) / target <= 0.015) return label;
  }
  const factor = gcd(width, height);
  const w = Math.round(width / factor);
  const h = Math.round(height / factor);
  return w <= 32 && h <= 32 ? `${w}:${h}` : `${Math.round(width)}×${Math.round(height)}`;
}

/**
 * 合并作品名与事项名，避免 itemLabel 已含作品名时出现「晨间咖啡 · 晨间咖啡 · 12 秒」重复前缀。
 */
export function formatScopedItemLabel(workTitle: string | null | undefined, itemLabel: string): string {
  const item = itemLabel.trim();
  const work = workTitle?.trim() ?? "";
  if (!work) return item;
  if (!item) return work;
  const normWork = work.replace(/\s+/g, "");
  const normItem = item.replace(/\s+/g, "");
  if (normItem === normWork || normItem.startsWith(normWork) || normItem.includes(normWork)) return item;
  return `${work} · ${item}`;
}

const normalizeReviewItemTitle = (label: string): string => label.trim().replace(/\s+/g, " ");

/**
 * 仅为同作品、同名、不同 item 的独立视频审阅项（role === "video"）按 work.reviewGroups -> items
 * 原始树序分配稳定前置短标识（如「成片 1」「成片 2」）。
 * 不随审批状态、更新时间排序、切换旧版或未确认/已确认分组而跳动；
 * 单个视频、异名视频、同一 item 的 v1/v2 升版及其他角色均保持原样。
 */
export function buildDuplicateVideoReviewPrefixes(work: Work): ReadonlyMap<string, string> {
  const buckets = new Map<string, string[]>();
  for (const group of work.reviewGroups) {
    for (const item of group.items) {
      if (item.role !== "video") continue;
      const titleKey = normalizeReviewItemTitle(item.label);
      const entryKey = `${group.id}:${item.id}`;
      const list = buckets.get(titleKey);
      if (list) list.push(entryKey);
      else buckets.set(titleKey, [entryKey]);
    }
  }
  const prefixes = new Map<string, string>();
  for (const keys of buckets.values()) {
    if (keys.length < 2) continue;
    keys.forEach((entryKey, index) => {
      prefixes.set(entryKey, `成片 ${index + 1}`);
    });
  }
  return prefixes;
}

export function formatReviewItemDisplayLabel(
  item: Pick<ReviewItem, "label">,
  prefix: string | null | undefined,
): string {
  const title = item.label.trim();
  if (!prefix) return item.label;
  return title ? `${prefix} · ${title}` : prefix;
}

/**
 * 精确到毫秒的时间格式化：绝不把 5.375 舍入成 00:05 或 5.4，绝不把 5.9 误报为 00:05。
 */
export function formatPlaybackTimestamp(seconds: number): {
  ms: number;
  clock: string;
  exactSeconds: string;
  compact: string;
} {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const totalMs = Math.round(safe * 1000);
  const wholeMinutes = Math.floor(totalMs / 60_000);
  const wholeSecs = Math.floor((totalMs % 60_000) / 1000);
  const remMs = totalMs % 1000;
  const baseClock = `${String(wholeMinutes).padStart(2, "0")}:${String(wholeSecs).padStart(2, "0")}`;
  const clock = remMs === 0 ? baseClock : `${baseClock}.${String(remMs).padStart(3, "0")}`;
  const exactSecNum = remMs === 0
    ? String(totalMs / 1000)
    : (totalMs / 1000).toFixed(3).replace(/0+$/, "");
  const exactSeconds = `${exactSecNum} 秒`;
  return { ms: totalMs, clock, exactSeconds, compact: clock };
}

function addProvenanceSources(
  sources: readonly MediaProvenance[] | undefined,
  categories: Set<SourceCategory>,
  details: Set<string>,
): void {
  if (!sources?.length) return;
  for (const source of sources) {
    if (source.provider === "user_upload") {
      categories.add("upload");
      if (source.title) details.add(source.title);
    } else {
      categories.add("free_material");
      const providerLabel = MATERIAL_PROVIDER_LABELS[source.provider];
      if (providerLabel) details.add(providerLabel);
    }
  }
}

function collectMediaCategories(
  media: MediaContent,
  categories: Set<SourceCategory>,
  details: Set<string>,
): void {
  if (media.upload) {
    categories.add("upload");
    if (media.upload.fileName) details.add(media.upload.fileName);
  }
  addProvenanceSources(media.sources, categories, details);
  if (media.dub) {
    categories.add("generated");
    details.add("TTS 配音");
  }
}

function buildSourceSummary(categories: Set<SourceCategory>, details: Set<string>): UnifiedSourceSummary | null {
  const ordered = SOURCE_CATEGORY_ORDER.filter(category => categories.has(category));
  if (!ordered.length) return null;
  const mixed = ordered.length > 1;
  const label = mixed
    ? `混合（${ordered.map(category => SOURCE_CATEGORY_LABELS[category]).join(" + ")}）`
    : SOURCE_CATEGORY_LABELS[ordered[0]!];
  return { categories: ordered, mixed, label, details: [...details] };
}

/**
 * 统一归纳单条修订的真实来源（上传 / 已采用免费 / 生成 / 混合）。
 * 仅依据契约事实判断；纯本地剪合上传素材不会误标为“生成”。
 */
export function classifyRevisionSources(
  revision: ArtifactRevision | null | undefined,
  options: {
    run?: Run | null | undefined;
    proposal?: Proposal | null | undefined;
    revisions?: Readonly<Record<string, ArtifactRevision>> | undefined;
  } = {},
): UnifiedSourceSummary | null {
  if (!revision) return null;
  const categories = new Set<SourceCategory>();
  const details = new Set<string>();
  const visited = new Set<string>();

  const inspectRevision = (rev: ArtifactRevision, depth: number): void => {
    const key = `${rev.artifactId}:${rev.revisionId}`;
    if (visited.has(key) || depth > 2) return;
    visited.add(key);
    if (rev.content.format === "media") {
      const beforeCount = categories.size;
      collectMediaCategories(rev.content, categories, details);
      if (
        depth > 0
        && categories.size === beforeCount
        && !rev.content.upload
        && !rev.content.sources?.length
        && !rev.creationBinding?.inputSources?.length
        && (rev.runId !== null || rev.creationBinding?.runId != null)
      ) {
        categories.add("generated");
      }
    } else if (rev.content.format === "subtitles") {
      if (rev.content.alignment === "tts_word") {
        categories.add("generated");
        details.add("TTS 词边界字幕");
      }
      const sourceRev = options.revisions?.[`${rev.content.source.artifactId}:${rev.content.source.revisionId}`];
      if (sourceRev) inspectRevision(sourceRev, depth + 1);
    }
    if (rev.creationBinding?.inputSources?.length && options.revisions) {
      for (const source of rev.creationBinding.inputSources) {
        if (source.kind !== "artifact_revision") continue;
        const inputRev = options.revisions[`${source.artifactId}:${source.revisionId}`];
        if (inputRev) inspectRevision(inputRev, depth + 1);
      }
    }
  };

  inspectRevision(revision, 0);

  const run = options.run ?? null;
  if (run) {
    if (run.operations.some(op => op.kind === "video" || op.kind === "image" || op.kind === "speech" || op.kind === "music")) {
      categories.add("generated");
    }
    for (const seg of run.segments) {
      if (seg.media) collectMediaCategories(seg.media, categories, details);
      if (seg.revision && options.revisions) {
        const segRev = options.revisions[`${seg.revision.artifactId}:${seg.revision.revisionId}`];
        if (segRev) inspectRevision(segRev, 1);
      }
    }
    if (run.audioSummary?.music?.source) {
      addProvenanceSources([run.audioSummary.music.source], categories, details);
    }
    const nar = run.audioSummary?.narration;
    if (nar && Boolean(nar.providerName || nar.modelName || nar.voiceName)) {
      categories.add("generated");
    }
  }

  const proposal = options.proposal ?? null;
  if (proposal?.spec.operations.some(op => op.kind === "video" || op.kind === "image" || op.kind === "speech" || op.kind === "music")) {
    categories.add("generated");
  }

  // 本地语音转写生成的字幕稿（alignment === "local_asr"）始终保持来源标签语义稳定为「本地语音转写」，
  // 不因上游视频尚未载入或含生成片段而在加载前后跳变；上游未缓存时保底非空 categories。
  if (
    revision.content.format === "subtitles"
    && revision.content.alignment === "local_asr"
  ) {
    const ordered = SOURCE_CATEGORY_ORDER.filter(category => categories.has(category));
    const stableCategories: SourceCategory[] = ordered.length > 0 ? ordered : ["local_asr"];
    const stableDetails = details.size > 0 ? [...details] : ["本地语音转写"];
    return {
      categories: stableCategories,
      mixed: false,
      label: "本地语音转写",
      details: stableDetails,
    };
  }

  // 有制作运行且无任何上传/免费素材来源时，归为生成产出（如独立生成片段/配音/图片）。
  if (
    categories.size === 0
    && revision.content.format === "media"
    && (revision.runId !== null || revision.creationBinding?.runId != null)
  ) {
    categories.add("generated");
  }

  const summary = buildSourceSummary(categories, details);
  if (
    summary
    && !summary.mixed
    && summary.categories.length === 1
    && summary.categories[0] === "upload"
    && revision.content.format === "media"
    && !revision.content.upload
    && (revision.content.mimeType.startsWith("video/") || revision.content.mimeType.startsWith("audio/"))
    && (revision.runId !== null || revision.creationBinding?.runId != null)
  ) {
    return {
      ...summary,
      label: "上传素材精剪",
    };
  }
  return summary;
}

export function classifyMediaSources(
  media: MediaContent | null | undefined,
  options: { generatedFallback?: boolean } = {},
): UnifiedSourceSummary | null {
  if (!media) return null;
  const categories = new Set<SourceCategory>();
  const details = new Set<string>();
  collectMediaCategories(media, categories, details);
  if (categories.size === 0 && options.generatedFallback) categories.add("generated");
  return buildSourceSummary(categories, details);
}

export function summarizeWorkSources(
  work: Work,
  runs: readonly Run[],
  revisions: Readonly<Record<string, ArtifactRevision>>,
  proposals: readonly Proposal[] = [],
): UnifiedSourceSummary | null {
  const categories = new Set<SourceCategory>();
  const details = new Set<string>();
  const workRuns = runs.filter(run => run.workId === work.id);
  const runById = new Map(workRuns.map(run => [run.id, run]));
  const proposalById = new Map(proposals.map(proposal => [proposal.id, proposal]));

  for (const run of workRuns) {
    if (run.operations.some(op => op.kind === "video" || op.kind === "image" || op.kind === "speech" || op.kind === "music")) {
      categories.add("generated");
    }
    for (const op of run.operations) {
      if (op.media) collectMediaCategories(op.media, categories, details);
    }
    for (const seg of run.segments) {
      if (seg.media) collectMediaCategories(seg.media, categories, details);
    }
    if (run.audioSummary?.music?.source) {
      addProvenanceSources([run.audioSummary.music.source], categories, details);
    }
  }

  let hasLocalAsrFallback = false;
  for (const group of work.reviewGroups) {
    for (const item of group.items) {
      const source = item.draft ?? item.approved;
      if (source?.kind !== "artifact_revision") continue;
      const rev = revisions[`${source.artifactId}:${source.revisionId}`];
      if (!rev) continue;
      const runId = rev.runId ?? rev.creationBinding?.runId ?? null;
      const run = runId ? runById.get(runId) ?? null : null;
      const proposal = run?.origin.kind === "proposal" ? proposalById.get(run.origin.proposalId) ?? null : null;
      const classified = classifyRevisionSources(rev, { run, proposal, revisions });
      if (!classified) continue;
      for (const category of classified.categories) {
        if (category === "local_asr") hasLocalAsrFallback = true;
        else categories.add(category);
      }
      for (const detail of classified.details) details.add(detail);
    }
  }
  if (categories.size === 0 && hasLocalAsrFallback) categories.add("local_asr");

  return buildSourceSummary(categories, details);
}

export function describeDeliveryFacts(
  revision: ArtifactRevision | null | undefined,
  options: {
    run?: Run | null | undefined;
    proposal?: Proposal | null | undefined;
    revisions?: Readonly<Record<string, ArtifactRevision>> | undefined;
    measured?: { width?: number | null; height?: number | null; durationSec?: number | null } | null | undefined;
  } = {},
): DeliveryFacts | null {
  if (!revision) return null;
  const media = revision.content.format === "media" ? revision.content : null;
  const run = options.run ?? null;
  const proposal = options.proposal ?? null;

  let width: number | null = options.measured?.width && options.measured.width > 0 ? options.measured.width : null;
  let height: number | null = options.measured?.height && options.measured.height > 0 ? options.measured.height : null;
  let aspectRatioFromSpec: string | null = null;
  let durationMs: number | null = media?.durationMs ?? null;

  if (media?.upload) {
    if (width === null && media.upload.width && media.upload.width > 0) width = media.upload.width;
    if (height === null && media.upload.height && media.upload.height > 0) height = media.upload.height;
  }

  if (run && media) {
    const matchedOp = run.operations.find(op => op.media?.blobId === media.blobId)
      ?? [...run.operations].reverse().find(op => op.kind === "render" && op.state === "succeeded")
      ?? (run.operations.length === 1 ? run.operations[0] : undefined);
    if (matchedOp?.usage) {
      if (width === null && matchedOp.usage.width && matchedOp.usage.width > 0) width = matchedOp.usage.width;
      if (height === null && matchedOp.usage.height && matchedOp.usage.height > 0) height = matchedOp.usage.height;
      if (durationMs === null && matchedOp.usage.mediaDurationMs != null) durationMs = matchedOp.usage.mediaDurationMs;
    }
  }

  if (proposal && media) {
    const finalOp = proposal.spec.operations.find(op => op.operationId === proposal.spec.finalOutput.operationId);
    if (finalOp?.kind === "render" && finalOp.parameters.assembly !== "code_project" && finalOp.parameters.assembly !== "audio_podcast") {
      if (width === null && finalOp.parameters.width > 0) width = finalOp.parameters.width;
      if (height === null && finalOp.parameters.height > 0) height = finalOp.parameters.height;
    } else if (finalOp?.kind === "render" && finalOp.parameters.assembly === "code_project" && finalOp.parameters.expectedMediaKind !== "audio") {
      if (width === null && finalOp.parameters.width > 0) width = finalOp.parameters.width;
      if (height === null && finalOp.parameters.height > 0) height = finalOp.parameters.height;
    } else if (finalOp?.kind === "video") {
      aspectRatioFromSpec = finalOp.parameters.aspectRatio;
    } else if (finalOp?.kind === "image") {
      aspectRatioFromSpec = finalOp.parameters.aspectRatio;
    }
  }

  if (durationMs === null && options.measured?.durationSec != null && Number.isFinite(options.measured.durationSec) && options.measured.durationSec > 0) {
    durationMs = Math.round(options.measured.durationSec * 1000);
  }

  const aspectRatioLabel = width && height ? formatAspectRatio(width, height) : aspectRatioFromSpec;
  const dimensionsLabel = width && height ? `${Math.round(width)}×${Math.round(height)}` : null;
  const durationLabel = durationMs !== null ? formatDurationText(durationMs) : null;
  const framePart = aspectRatioLabel && dimensionsLabel && aspectRatioLabel !== dimensionsLabel
    ? `${aspectRatioLabel}（${dimensionsLabel}）`
    : aspectRatioLabel ?? dimensionsLabel;
  const frameDurationLabel = [framePart, durationLabel].filter(Boolean).join(" · ") || null;

  return {
    versionLabel: `v${revision.revisionNumber}`,
    aspectRatioLabel,
    dimensionsLabel,
    durationMs,
    durationLabel,
    frameDurationLabel,
    source: classifyRevisionSources(revision, { run, proposal, revisions: options.revisions }),
  };
}

const VALID_AUTO_EDIT_STATES: ReadonlySet<string> = new Set<ProposalAutoEditState>([
  "planned",
  "waiting",
  "processing",
  "submitted",
  "completed",
  "failed",
  "stopped",
]);

const VALID_AUTO_EDIT_REASONS: ReadonlySet<string> = new Set<ProposalAutoEditReason>([
  "user_stopped",
  "instruction_changed",
  "proposal_expired",
]);

/**
 * 仅从结构化字段 Proposal.autoEdit 读取完整成片自动接续状态，绝不解析 priceDisclosure 文案，
 * 避免文案截断或用户取消后误报“自动剪成成片”。
 */
export function getProposalAutoEdit(proposal: ProposalWithAutoEdit | null | undefined): ProposalAutoEditState | null {
  const raw = proposal?.autoEdit;
  if (typeof raw === "string" && VALID_AUTO_EDIT_STATES.has(raw)) return raw as ProposalAutoEditState;
  // 阶段 3B：后端尚未附带 autoEdit 投影时，同步尊重结构化 spec.afterRun === "auto_edit_draft" 声明。
  if (proposal && "afterRun" in proposal.spec && proposal.spec.afterRun === "auto_edit_draft") {
    return proposal.state === "accepted" || proposal.acceptedRunId !== null ? "waiting" : "planned";
  }
  return null;
}

export interface ProposalAfterRunBadge {
  mode: "auto_edit_draft" | "deliver_raw_only";
  label: string;
}

export function describeProposalAfterRunBadge(
  proposal: ProposalWithAutoEdit | null | undefined,
): ProposalAfterRunBadge | null {
  if (!proposal) return null;
  const specAfterRun = "afterRun" in proposal.spec ? proposal.spec.afterRun : undefined;
  const autoEdit = getProposalAutoEdit(proposal);
  if (specAfterRun === "auto_edit_draft" || autoEdit === "planned" || autoEdit === "waiting" || autoEdit === "processing") {
    return { mode: "auto_edit_draft", label: "完成后自动本地成片草稿" };
  }
  if (specAfterRun === "deliver_raw_only") {
    return { mode: "deliver_raw_only", label: "完成后仅交付原片" };
  }
  return null;
}

export function getProposalAutoEditReason(proposal: ProposalWithAutoEdit | null | undefined): ProposalAutoEditReason | null {
  const raw = proposal?.autoEditReason;
  return typeof raw === "string" && VALID_AUTO_EDIT_REASONS.has(raw) ? raw as ProposalAutoEditReason : null;
}

/** 只有无委托、用户停手、执行失败或中性结束（未自动提交成片）时允许展示“按原目标剪合”；要求变更或提案更新时绝不推荐按旧目标剪合。 */
export function canManualCutToOriginalGoal(
  state: ProposalAutoEditState | null,
  reason?: ProposalAutoEditReason | null,
): boolean {
  if (state === null || state === "failed" || state === "completed") return true;
  if (state === "stopped") {
    return reason !== "instruction_changed" && reason !== "proposal_expired";
  }
  return false;
}

export function describeAutoEditHint(
  state: ProposalAutoEditState | null,
  context: "proposal" | "run" | "original_preview",
  options?: {
    proposalAccepted?: boolean;
    hasSucceededOriginals?: boolean;
    reason?: ProposalAutoEditReason | null;
  },
): string {
  switch (state) {
    case "planned":
      return "确认后生成原片，取回后会由本对话模型自动接续剪合成片（使用本次素材，不再购买媒体；接续的文本模型调用可能计费；随时发新指令或停止可取消）";
    case "waiting":
      return context === "original_preview"
        ? "原片取回后将由本对话模型自动接续剪合成片（不再购买媒体）；发新指令或停止可取消。"
        : "取回原片后将由本对话模型自动接续剪合成片（使用本次素材，不再购买媒体；发新指令或停止可取消）";
    case "processing":
      return context === "original_preview"
        ? "原片已取回，本对话模型正在接续整理并提交本地剪合（不再购买媒体）。"
        : "原片已取回，本对话模型正在接续整理并提交本地剪合（使用本次素材，不再购买媒体）";
    case "submitted":
      return context === "original_preview"
        ? "已提交本地剪合渲染，本次自动接续已完成，不会重复剪合。"
        : "已提交本地剪合渲染，本次自动接续已完成，不会重复剪合";
    case "completed":
      if (context === "original_preview") {
        return "自动接续已结束，当前原片已保留；请按当前稿件状态核对或手动剪辑。";
      }
      if (context === "proposal") {
        return "自动接续已结束，请按当前工作台稿件状态核对或继续";
      }
      return options?.hasSucceededOriginals
        ? "自动接续已结束，已生成的原片已保留；请按当前工作台状态核对或继续，不会自动重新付费"
        : "自动接续已结束，请查看当前对话与工作台状态";
    case "failed":
      if (context === "original_preview") {
        return "自动剪合未完成，当前原片已保留；查看后可手动本地剪辑或合并，不会自动重新付费。";
      }
      if (context === "proposal") {
        return options?.proposalAccepted
          ? "自动剪合未完成，生成进度请看制作记录，不会自动重新付费"
          : "自动剪合未完成，确认后只生成原片";
      }
      return options?.hasSucceededOriginals
        ? "自动剪合未完成，已生成的原片已保留；查看后可手动要求本地剪辑或合并，不会自动重新付费"
        : "自动剪合未完成，生成进度请看制作记录，不会自动重新付费";
    case "stopped": {
      if (options?.reason === "instruction_changed") {
        if (context === "original_preview") {
          return "已按新要求停止原自动剪合，当前原片已保留；请在对话中按最新要求剪辑或合并。";
        }
        if (context === "proposal") {
          return options.proposalAccepted
            ? "已按新要求停止原自动剪合，生成进度请看制作记录"
            : "已按新要求停止原自动剪合，确认后只生成原片";
        }
        return options.hasSucceededOriginals
          ? "已按新要求停止原自动剪合，已生成的原片已保留；请在对话中按最新要求继续"
          : "已按新要求停止原自动剪合，生成进度请看制作记录";
      }
      if (options?.reason === "proposal_expired") {
        if (context === "proposal") {
          return "原提案已更新或失效，原自动剪合已停止";
        }
        return "原提案已更新，当前原片已保留；需要剪合时请按最新稿发起。";
      }
      if (context === "original_preview") {
        return "自动剪合已取消，当前原片已保留；看完后可手动剪辑或合并。";
      }
      if (context === "proposal") {
        return options?.proposalAccepted
          ? "已取消自动剪合，生成进度请看制作记录"
          : "已取消自动剪合，确认后只生成原片";
      }
      return options?.hasSucceededOriginals
        ? "自动剪合已取消，已生成的原片已保留；查看后可手动要求剪辑或合并"
        : "已取消自动剪合，生成进度请看制作记录";
    }
    default:
      return context === "original_preview"
        ? "看完原片后，回到对话告诉我怎么剪辑或合并。"
        : "看完原片后，告诉我怎么剪或合并";
  }
}

export function isFlowOriginalsRunForWork(run: Run, proposal: Proposal | null | undefined): boolean {
  const ops = run.operations;
  if (run.origin.kind !== "proposal" || !ops.length || ops.length > MAX_FLOW_ORIGINALS || ops.some(op => op.kind !== "video")) {
    return false;
  }
  if (proposal) {
    return proposal.spec.operations.length === ops.length
      && proposal.spec.operations.every((specOp, index) =>
        specOp.operationId === ops[index]!.operationId
        && specOp.kind === "video"
        && specOp.model.providerId === "flow-browser"
        && specOp.parameters.durationSeconds === FLOW_ORIGINAL_SECONDS);
  }
  return ops.some(op => op.state === "succeeded") && ops.every(op => {
    if (op.state !== "succeeded") return !op.usage || op.usage.externalUnit === "flow_video_credits";
    const duration = op.media?.durationMs ?? op.usage?.mediaDurationMs;
    return op.usage?.externalUnit === "flow_video_credits"
      && duration != null
      && Math.round(duration / 1000) === FLOW_ORIGINAL_SECONDS;
  });
}

function findReviewTargetForRef(
  work: Work,
  ref: RevisionRef | null,
): WorkStageShot["reviewTarget"] {
  if (!ref) return null;
  for (const group of work.reviewGroups) {
    for (const item of group.items) {
      const sources = [item.draft, item.approved, item.finalizedSource];
      if (sources.some(src => src?.kind === "artifact_revision" && src.artifactId === ref.artifactId && src.revisionId === ref.revisionId)) {
        return {
          workId: work.id,
          groupId: group.id,
          itemId: item.id,
          artifactId: ref.artifactId,
          revisionId: ref.revisionId,
        };
      }
    }
  }
  return null;
}

export interface ActiveUnknownVideoShot {
  /** 1-based 镜次（仅统计 kind === "video" 操作）。 */
  index: number;
  /** 视频操作总数（严格大于 1）。 */
  total: number;
  /** 在 run.operations 中的 0-based 下标，用于仅放行其后的 pending 步骤保持等待中。 */
  operationIndex: number;
}

/**
 * 仅在 run.state === "unknown"、无失败/取消步骤、存在多个视频步骤且全 run 恰好只有 1 个明确 running 的视频步骤
 * （且此前视频步骤均已 succeeded，无乱序歧义）时返回该镜次；其余情况返回 null，绝不猜测首个 pending。
 */
export function resolveUniqueRunningUnknownVideo(run: Run): ActiveUnknownVideoShot | null {
  if (run.state !== "unknown") return null;
  if (run.operations.some(op => op.state === "failed" || op.state === "cancelled")) return null;
  const videoOps = run.operations.filter(op => op.kind === "video");
  if (videoOps.length <= 1) return null;
  const runningOps = run.operations.filter(op => op.state === "running");
  if (runningOps.length !== 1) return null;
  const runningOp = runningOps[0]!;
  if (runningOp.kind !== "video") return null;
  const videoIndex = videoOps.indexOf(runningOp);
  const operationIndex = run.operations.indexOf(runningOp);
  if (videoIndex < 0 || operationIndex < 0) return null;
  if (!videoOps.slice(0, videoIndex).every(op => op.state === "succeeded")) return null;
  return {
    index: videoIndex + 1,
    total: videoOps.length,
    operationIndex,
  };
}

function mapShotState(
  rawState: "pending" | "running" | "succeeded" | "failed" | "cancelled",
  runState: Run["state"],
  hasPlayableMedia: boolean,
  pendingAfterActiveUnknown = false,
): { state: ShotVisualState; stateLabel: string; playable: boolean } {
  if (rawState === "succeeded") {
    if (hasPlayableMedia) return { state: "ready", stateLabel: "已就绪", playable: true };
    if (runState === "unknown") return { state: "unknown", stateLabel: "结果待核实", playable: false };
    return { state: "pending", stateLabel: "媒体待读取", playable: false };
  }
  if (runState === "unknown") {
    if (rawState === "pending" && pendingAfterActiveUnknown) {
      return { state: "pending", stateLabel: "等待中", playable: false };
    }
    return { state: "unknown", stateLabel: "结果待核实", playable: false };
  }
  if (rawState === "running") return { state: "running", stateLabel: "制作中", playable: false };
  if (rawState === "failed") return { state: "failed", stateLabel: "未完成", playable: false };
  if (rawState === "cancelled") return { state: "cancelled", stateLabel: "已停止", playable: false };
  if (runEnded(runState)) return { state: "unexecuted", stateLabel: "未执行", playable: false };
  return { state: "pending", stateLabel: "等待中", playable: false };
}

function parseIsoTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function runSucceededForVideoRevision(
  run: Run,
  source: Extract<ContentSource, { kind: "artifact_revision" }>,
  revMedia: MediaContent | null,
): boolean {
  if (run.state === "succeeded") return true;
  // 局部失败的纯原片生成（非 render）可能单镜成功并产出可播视频；render 运行仅整体 succeeded 才算有效。
  if (run.operations.some(op => op.kind === "render")) return false;
  return run.operations.some(
    op =>
      op.kind === "video"
      && op.state === "succeeded"
      && Boolean(op.media?.blobId)
      && (revMedia ? op.media?.blobId === revMedia.blobId : run.outputRevisions.some(
        ref => ref.artifactId === source.artifactId && ref.revisionId === source.revisionId,
      )),
  );
}

function succeededRunTimestampOf(run: Run): number | null {
  // 付费运行的对账更新会改写 updatedAt，优先取不可变 createdAt；本地 render 运行无对账写入，取 updatedAt 反映实际成片落盘时间。
  return run.origin.kind === "local_request"
    ? parseIsoTimestampMs(run.updatedAt) ?? parseIsoTimestampMs(run.createdAt)
    : parseIsoTimestampMs(run.createdAt) ?? parseIsoTimestampMs(run.updatedAt);
}

function compareRankedVideoDeliveries(a: RankedVideoDelivery, b: RankedVideoDelivery): number {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
  // 仅当双方都具备当前精确修订的可靠时间事实时比较，资料不全一侧绝不按 0 乱猜。
  const timeA = a.revisionTimestampMs ?? a.succeededRunTimestampMs;
  const timeB = b.revisionTimestampMs ?? b.succeededRunTimestampMs;
  if (timeA !== null && timeB !== null && timeA !== timeB) {
    return timeB - timeA;
  }
  if (
    a.succeededRunTimestampMs !== null
    && b.succeededRunTimestampMs !== null
    && a.succeededRunTimestampMs !== b.succeededRunTimestampMs
  ) {
    return b.succeededRunTimestampMs - a.succeededRunTimestampMs;
  }
  if (a.fromSucceededRender !== b.fromSucceededRender && (a.fromFlowOriginal || b.fromFlowOriginal)) {
    return a.fromSucceededRender ? -1 : 1;
  }
  return b.index - a.index;
}

/**
 * 统一对同一作品的多个视频审阅分支排序与有效性判定（WorkCenter / WorkStagePanel / 进度条共用）：
 * - 依据当前精确修订的不可变创建时间、精确匹配 head.updatedAt 与产出该修订的 succeeded 运行时间排序，
 *   解决 A v1 -> B v1 -> A v2 列表下标不挪位却错选旧 B 的问题；
 * - 严格排除归档（archivedAt）、不可播媒体或失败运行产出；
 * - 资料不全不乱猜，无可靠时间差时保持既有确定性顺序。
 */
export function rankWorkVideoDeliveries(params: {
  work: Work;
  runs: readonly Run[];
  proposals: readonly Proposal[];
  artifacts: readonly ArtifactHead[];
  revisions: Readonly<Record<string, ArtifactRevision>>;
  sourceKind?: "current" | "approved";
}): RankedVideoDelivery[] {
  const { work, runs, proposals, artifacts, revisions, sourceKind = "current" } = params;
  const workRuns = runs.filter(run => run.workId === work.id);
  const ranked: RankedVideoDelivery[] = [];
  let flatIndex = 0;

  for (const group of work.reviewGroups) {
    for (const item of group.items) {
      const currentIndex = flatIndex++;
      if (item.role !== "video") continue;
      const source = sourceKind === "approved" ? item.approved : (item.draft ?? item.approved);
      if (!source || source.kind !== "artifact_revision") continue;

      const rev = revisions[`${source.artifactId}:${source.revisionId}`];
      const head = artifacts.find(candidate => candidate.id === source.artifactId);
      const headMatchesSource = Boolean(head && head.revisionId === source.revisionId);
      const archived = Boolean(rev?.archivedAt);
      const revMedia = rev && !archived && rev.content.format === "media" ? rev.content : null;
      const nonPlayableLoaded = Boolean(
        rev && !archived && (rev.content.format !== "media" || !rev.content.mimeType.startsWith("video/") || !rev.content.blobId),
      );

      // 仅绑定产出此精确 { artifactId, revisionId } 的运行；同作品的其他失败尝试绝不串联到本修订。
      const producingRuns: Run[] = [];
      const seenRunIds = new Set<string>();
      for (const run of workRuns) {
        const matchesOutput = run.outputRevisions.some(
          ref => ref.artifactId === source.artifactId && ref.revisionId === source.revisionId,
        );
        const matchesRevRun = rev?.runId === run.id;
        if ((matchesOutput || matchesRevRun) && !seenRunIds.has(run.id)) {
          seenRunIds.add(run.id);
          producingRuns.push(run);
        }
      }

      const succeededRuns = producingRuns
        .filter(run => run.state === "succeeded")
        .sort((a, b) => (succeededRunTimestampOf(b) ?? -1) - (succeededRunTimestampOf(a) ?? -1));
      const bestSucceededRun = succeededRuns[0] ?? null;
      const hasValidProducingOp = producingRuns.some(run => runSucceededForVideoRevision(run, source, revMedia));
      const failedProducingRun = producingRuns.length > 0 && !hasValidProducingOp;

      const renderRun = succeededRuns.find(
        run => run.operations.some(op => op.kind === "render" && op.state === "succeeded"),
      );
      const fromSucceededRender = Boolean(renderRun);
      const runForKindCheck = bestSucceededRun ?? producingRuns[0] ?? null;
      const runProposalId = runForKindCheck?.origin.kind === "proposal" ? runForKindCheck.origin.proposalId : null;
      const runProposal = runProposalId ? proposals.find(p => p.id === runProposalId) ?? null : null;
      const fromFlowOriginal = Boolean(
        !fromSucceededRender && runForKindCheck && isFlowOriginalsRunForWork(runForKindCheck, runProposal),
      );

      // 未读入修订正文时，仅在唯一输出或匹配 render/video 操作存在可播媒体时补齐 blobId/mimeType，不乱猜多路输出。
      let opMediaFallback: MediaContent | null = null;
      if (!revMedia && !archived && bestSucceededRun) {
        const renderOp = bestSucceededRun.operations.find(
          op => op.kind === "render" && op.state === "succeeded" && op.media?.mimeType.startsWith("video/") && Boolean(op.media.blobId),
        );
        if (renderOp?.media && bestSucceededRun.outputRevisions.length === 1) {
          opMediaFallback = renderOp.media;
        } else if (bestSucceededRun.outputRevisions.length === 1) {
          const singleVideoOp = bestSucceededRun.operations.find(
            op => op.kind === "video" && op.state === "succeeded" && op.media?.mimeType.startsWith("video/") && Boolean(op.media.blobId),
          );
          if (singleVideoOp?.media) opMediaFallback = singleVideoOp.media;
        }
      }

      const revisionNumber = rev?.revisionNumber ?? (headMatchesSource ? head!.revisionNumber : null);
      const blobId = archived ? null : (revMedia?.blobId ?? opMediaFallback?.blobId ?? null);
      const mimeType = archived ? null : (revMedia?.mimeType ?? opMediaFallback?.mimeType ?? null);
      const eligible = !archived && !nonPlayableLoaded && !failedProducingRun;

      // 选回父版会移动 head 而不重写修订。加载旧修订正文后仍以当前选定时间排序。
      const headTime = headMatchesSource ? parseIsoTimestampMs(head?.updatedAt) : null;
      const revisionTimestampMs = sourceKind === "current" && headTime !== null
        ? headTime
        : parseIsoTimestampMs(rev?.createdAt) ?? headTime;
      const succeededRunTimestampMs = bestSucceededRun ? succeededRunTimestampOf(bestSucceededRun) : null;

      ranked.push({
        group,
        item,
        source,
        index: currentIndex,
        eligible,
        archived,
        failedProducingRun,
        fromSucceededRender,
        renderRunId: renderRun?.id,
        fromFlowOriginal,
        revisionTimestampMs,
        succeededRunTimestampMs,
        revisionNumber,
        blobId,
        mimeType,
        target: {
          workId: work.id,
          groupId: group.id,
          itemId: item.id,
          artifactId: source.artifactId,
          revisionId: source.revisionId,
          label: item.label,
          revisionNumber,
          blobId,
          mimeType,
        },
      });
    }
  }

  return ranked.sort(compareRankedVideoDeliveries);
}

/**
 * 轻量前端去重「仍待核实」清单（复用 shared/agent/unresolved-dedup.ts 单一真源），
 * 兼顾历史已落库复核通知的整洁展示。
 */
export function dedupeUnresolvedDisplayItems(items: readonly string[]): string[] {
  return dedupeUnresolvedItems(items);
}

/** 对历史已落库通知正文中的「仍待核实（N 项）」多行列表做展示态去重并同步项数。 */
export function dedupeDeliveryNoticeText(text: string): string {
  const match = text.match(/^(.*?\n)(仍待核实(?:（\d+\s*项）)?：)\n((?:[-*•·]\s+[^\n]+(?:\n|$))+)(.*)$/su);
  if (!match) return text;
  const [, prefix, , listBlock, suffix] = match;
  const rawItems = listBlock!.trimEnd().split("\n").map(line => line.replace(/^[-*•·]\s+/u, ""));
  const deduped = dedupeUnresolvedDisplayItems(rawItems);
  if (deduped.length === rawItems.length) return text;
  if (deduped.length === 0) return `${prefix!.trimEnd()}${suffix ?? ""}`;
  return `${prefix}仍待核实（${deduped.length} 项）：\n${deduped.map(item => `- ${item}`).join("\n")}${suffix ? `\n${suffix}` : ""}`;
}

export function summarizeWorkStageStatus(params: {
  work: Work;
  runs: readonly Run[];
  proposals: readonly Proposal[];
  artifacts: readonly ArtifactHead[];
  revisions: Readonly<Record<string, ArtifactRevision>>;
  editJobs?: readonly EditJob[] | undefined;
  notices?: readonly Message[] | undefined;
  activeRequestId?: string | null | undefined;
  requestProgress?: RequestProgress | null | undefined;
  activeWorkId?: string | null | undefined;
}): WorkStageStatusSummary {
  const {
    work, runs, proposals, artifacts, revisions,
    editJobs = [], notices, activeRequestId = null, requestProgress = null, activeWorkId = null,
  } = params;
  const workRuns = runs.filter(run => run.workId === work.id);
  const activeRun = workRuns.find(run => !runEnded(run.state)) ?? null;
  const primaryRun = activeRun ?? workRuns[0] ?? null;
  const primaryProposalId = primaryRun?.origin.kind === "proposal" ? primaryRun.origin.proposalId : null;
  const workProposals = proposals.filter(item => item.spec.workId === work.id) as ProposalWithAutoEdit[];
  const proposal = (primaryProposalId
    ? proposals.find(item => item.id === primaryProposalId)
    : workProposals.find(item => getProposalAutoEdit(item) !== null) ?? workProposals[0]) as ProposalWithAutoEdit | undefined ?? null;
  const autoEdit = getProposalAutoEdit(proposal);
  const autoEditReason = getProposalAutoEditReason(proposal);
  const hasFlowOriginals = primaryRun ? isFlowOriginalsRunForWork(primaryRun, proposal) : false;
  // 判定作品是否已有剪合/渲染出的有效成片：基于统一排序的有效视频集合，绝不把归档或失败产出当作有效最新成片。
  const hasSucceededRenderRun = workRuns.some(
    run => run.state === "succeeded" && run.operations.some(op => op.kind === "render" && op.state === "succeeded"),
  );
  const rankedVideos = rankWorkVideoDeliveries({ work, runs, proposals, artifacts, revisions, sourceKind: "current" });
  const eligibleVideos = rankedVideos.filter(entry => entry.eligible);
  const latestEligibleVideo = eligibleVideos[0] ?? null;
  const latestVideoTarget: LatestVideoDeliveryTarget | null = latestEligibleVideo?.target ?? null;
  const hasValidRenderedVideo = eligibleVideos.some(
    entry =>
      entry.fromSucceededRender
      || (!entry.fromFlowOriginal && (!hasFlowOriginals || eligibleVideos.length > 1 || (entry.revisionNumber ?? 0) > 1)),
  );
  const hasRenderedFinal = Boolean(
    hasValidRenderedVideo
    || (hasSucceededRenderRun && latestEligibleVideo !== null && !latestEligibleVideo.fromFlowOriginal)
    || (autoEdit === "submitted" && latestEligibleVideo !== null),
  );

  const shots: WorkStageShot[] = [];
  if (primaryRun && primaryRun.segments.length > 0) {
    primaryRun.segments.forEach((segment, index) => {
      const segRev = segment.revision
        ? revisions[`${segment.revision.artifactId}:${segment.revision.revisionId}`]
        : undefined;
      const media = segment.media ?? (segRev?.content.format === "media" && !segRev.archivedAt ? segRev.content : null);
      const playableMedia = Boolean(media?.blobId && !segRev?.archivedAt);
      const mapped = mapShotState(segment.state, primaryRun.state, playableMedia);
      const source = segRev
        ? classifyRevisionSources(segRev, { run: primaryRun, proposal, revisions })
        : classifyMediaSources(media, { generatedFallback: segment.state === "succeeded" });
      shots.push({
        id: `${primaryRun.id}:seg:${segment.segmentId}`,
        index: index + 1,
        label: segment.title || `第 ${index + 1} 镜`,
        ...mapped,
        media,
        revisionRef: segment.revision,
        reviewTarget: findReviewTargetForRef(work, segment.revision),
        segmentRef: { runId: primaryRun.id, segmentId: segment.segmentId },
        source,
        durationMs: segment.durationMs ?? media?.durationMs ?? null,
        startMs: segment.startMs,
      });
    });
  } else if (primaryRun) {
    const videoOps = primaryRun.operations.filter(op => op.kind === "video");
    const usedOutputs = new Set<string>();
    const matchOutputRef = (op: Run["operations"][number]): RevisionRef | null => {
      const blobId = op.media?.blobId;
      if (blobId) {
        const matched = primaryRun.outputRevisions.filter(ref => {
          const key = `${ref.artifactId}:${ref.revisionId}`;
          if (usedOutputs.has(key)) return false;
          const rev = revisions[key];
          return rev?.content.format === "media" && rev.content.blobId === blobId;
        });
        if (matched.length === 1) {
          const hit = matched[0]!;
          usedOutputs.add(`${hit.artifactId}:${hit.revisionId}`);
          return hit;
        }
      }
      return null;
    };
    const primaryUnknownVideo = resolveUniqueRunningUnknownVideo(primaryRun);
    videoOps.forEach((op, index) => {
      const outputRef = op.state === "succeeded" ? matchOutputRef(op) : null;
      const outputRev = outputRef ? revisions[`${outputRef.artifactId}:${outputRef.revisionId}`] : undefined;
      const media = op.media ?? (outputRev?.content.format === "media" && !outputRev.archivedAt ? outputRev.content : null);
      const playableMedia = Boolean((media?.blobId && !outputRev?.archivedAt) || (outputRef && !outputRev?.archivedAt));
      const opIndexInRun = primaryRun.operations.indexOf(op);
      const pendingAfterActiveUnknown = Boolean(
        primaryUnknownVideo
        && op.state === "pending"
        && opIndexInRun > primaryUnknownVideo.operationIndex,
      );
      const mapped = mapShotState(op.state, primaryRun.state, playableMedia, pendingAfterActiveUnknown);
      shots.push({
        id: `${primaryRun.id}:op:${op.operationId}`,
        index: index + 1,
        label: hasFlowOriginals ? `原片 ${index + 1}` : `分镜 ${index + 1}`,
        ...mapped,
        media,
        revisionRef: outputRef,
        reviewTarget: findReviewTargetForRef(work, outputRef),
        segmentRef: null,
        source: classifyMediaSources(media, { generatedFallback: true }),
        durationMs: media?.durationMs ?? op.usage?.mediaDurationMs ?? null,
        startMs: null,
      });
    });
  }

  // 若尚无制作运行（或运行未含分镜），回落到作品审阅组里的片段/分镜事项，保持统一呈现。
  if (shots.length === 0) {
    const clipEntries = work.reviewGroups.flatMap(group =>
      group.items.filter(item => item.role === "clip").map(item => ({ group, item })),
    );
    clipEntries.forEach(({ group, item }, index) => {
      const ref = item.draft ?? item.approved;
      const revRef = ref?.kind === "artifact_revision" ? { artifactId: ref.artifactId, revisionId: ref.revisionId } : null;
      const rev = revRef ? revisions[`${revRef.artifactId}:${revRef.revisionId}`] : undefined;
      const media = rev?.content.format === "media" && !rev.archivedAt ? rev.content : null;
      const playable = Boolean(revRef && (!rev || (rev.content.format === "media" && !rev.archivedAt)));
      shots.push({
        id: `item:${group.id}:${item.id}`,
        index: index + 1,
        label: item.label || `分镜 ${index + 1}`,
        state: playable ? "ready" : "pending",
        stateLabel: playable ? "已就绪" : "等待产出",
        playable,
        media,
        revisionRef: revRef,
        reviewTarget: revRef ? { workId: work.id, groupId: group.id, itemId: item.id, ...revRef } : null,
        segmentRef: null,
        source: rev ? classifyRevisionSources(rev, { revisions }) : null,
        durationMs: media?.durationMs ?? null,
        startMs: null,
      });
    });
  }

  const playableShots = shots.filter(shot => shot.playable).length;
  const totalShots = shots.length;

  const allItems = work.reviewGroups.flatMap(group => group.items);
  const pendingReviewCount = allItems.filter(item => item.draft !== null && !sameSource(item.draft, item.approved)).length;
  const waitingReviewCount = allItems.filter(item => item.draft === null && item.approved === null).length;
  const videoItems = allItems.filter(item => item.role === "video");
  const finalizedVideo = videoItems.some(item => item.draft !== null && sameSource(item.finalizedSource, item.draft));
  const approvedVideo = videoItems.some(item => item.draft !== null && sameSource(item.approved, item.draft));

  let readySubtitleTarget: ReadySubtitleDeliveryTarget | null = null;
  for (const group of work.reviewGroups) {
    for (const item of group.items) {
      if (item.role !== "subtitle" || item.draft?.kind !== "artifact_revision") continue;
      const rev = revisions[`${item.draft.artifactId}:${item.draft.revisionId}`];
      if (!rev || rev.archivedAt || rev.content.format !== "subtitles") continue;
      const candidate: ReadySubtitleDeliveryTarget = {
        workId: work.id,
        groupId: group.id,
        itemId: item.id,
        artifactId: rev.artifactId,
        revisionId: rev.revisionId,
        revisionNumber: rev.revisionNumber,
        cueCount: rev.content.cues.length,
        approved: sameSource(item.approved, item.draft),
      };
      if (!readySubtitleTarget || (readySubtitleTarget.approved && !candidate.approved)) {
        readySubtitleTarget = candidate;
      }
    }
  }

  const activeEdit = editJobs.find(job => job.workId === work.id && (job.state === "running" || job.state === "queued" || job.state === "ready")) ?? null;

  // 仅核实本次进行中请求（activeRequestId）针对本作品发起的本地 render run，
  // 旧运行、跨作品运行或后续无关对话绝不命中；同回合任一渲染失败不得掩盖。
  const sameTurnRenderRuns = activeRequestId
    ? workRuns.filter(
        run =>
          run.origin.kind === "local_request"
          && run.origin.requestId === activeRequestId
          && run.operations.some(op => op.kind === "render"),
      )
    : [];
  const sameTurnRenderFailed = sameTurnRenderRuns.some(
    run => run.state === "failed" || run.operations.some(op => op.kind === "render" && op.state === "failed"),
  );
  const sameTurnRenderUnsettled = sameTurnRenderRuns.some(
    run => run.state === "unknown" || run.state === "cancelled",
  );
  let requestRenderedVideoTarget: LatestVideoDeliveryTarget | null = null;
  if (
    activeRequestId
    && !activeRun
    && !sameTurnRenderFailed
    && !sameTurnRenderUnsettled
    && requestProgress?.phase !== "tool_failed"
  ) {
    const succeededRenderRuns = sameTurnRenderRuns
      .filter(run => run.state === "succeeded" && run.operations.some(op => op.kind === "render" && op.state === "succeeded"))
      .sort((a, b) => (succeededRunTimestampOf(b) ?? -1) - (succeededRunTimestampOf(a) ?? -1));
    for (const renderRun of succeededRenderRuns) {
      const succeededRenderOp = renderRun.operations.find(op => op.kind === "render" && op.state === "succeeded");
      if (!succeededRenderOp) continue;
      const matched = eligibleVideos.find(entry =>
        renderRun.outputRevisions.some(
          ref => ref.artifactId === entry.source.artifactId && ref.revisionId === entry.source.revisionId,
        ),
      );
      if (!matched) continue;
      const rev = revisions[`${matched.source.artifactId}:${matched.source.revisionId}`];
      const revMedia = rev && !rev.archivedAt && rev.content.format === "media" ? rev.content : null;
      const opMedia = succeededRenderOp.media?.mimeType.startsWith("video/") ? succeededRenderOp.media : null;
      const playableVideo = revMedia
        ? Boolean(revMedia.mimeType.startsWith("video/") && revMedia.blobId)
        : Boolean(opMedia?.blobId);
      if (!playableVideo) continue;
      requestRenderedVideoTarget = {
        ...matched.target,
        blobId: matched.blobId ?? opMedia?.blobId ?? null,
        mimeType: matched.mimeType ?? opMedia?.mimeType ?? null,
      };
      break;
    }
  }

  // 复审与最终交付决定分开按运行+修订双重绑定，且按消息末尾（最新）优先匹配，不依赖外部事先 .reverse()：
  // 1) reviewNotice 只认带 requestId 的运行/排队复审通知；
  // 2) decisionNotice 只认阶段二 select_revision 落库的交付结论（推荐 vN / 暂无推荐版本），不把普通运行完成通知误当选版结论。
  const findLastNotice = (predicate: (message: Message) => boolean): Message | undefined => {
    if (!notices?.length) return undefined;
    for (let index = notices.length - 1; index >= 0; index -= 1) {
      const candidate = notices[index]!;
      if (predicate(candidate)) return candidate;
    }
    return undefined;
  };
  const compactDeliveryLabel = (text: string, fallback: string): string => {
    const clause = text.trim().split("。", 1)[0]?.trim() ?? "";
    if (!clause) return fallback;
    return clause.length > 28 ? `${clause.slice(0, 27)}…` : clause;
  };
  const renderRunId = latestEligibleVideo?.renderRunId;
  const matchesCurrentCut = (message: Message) =>
    Boolean(renderRunId && latestVideoTarget)
    && message.role === "system_notice"
    && message.kind === "notice"
    && message.references.runIds.includes(renderRunId!)
    && message.references.artifacts.some(ref => ref.artifactId === latestVideoTarget!.artifactId
      && ref.revisionId === latestVideoTarget!.revisionId);
  const reviewNotice = findLastNotice(message =>
    matchesCurrentCut(message) && message.requestId !== null && (message.state === "running" || message.state === "queued"));
  const decisionNotice = findLastNotice(message =>
    matchesCurrentCut(message) && message.requestId === null && message.state === "completed"
    && /^(?:推荐 v\d+|暂无推荐版本)/u.test(message.text.trim()));
  const decisionIsReject = Boolean(decisionNotice && /^暂无推荐版本/u.test(decisionNotice.text.trim()));
  const version = latestVideoTarget?.revisionNumber;
  const available = version === 1 ? "初版可播放" : version ? `v${version} 可播放` : "成片可播放";
  const adjusting = Boolean(
    latestEligibleVideo?.fromSucceededRender
    && activeRun
    && (activeRun.state === "running" || activeRun.state === "queued")
    && activeRun.operations.some(op => op.kind === "render")
    && (activeRun.remixOf === renderRunId || Boolean(activeRun.remixOf)),
  );
  const reviewGuardOk = !activeRun && !sameTurnRenderFailed && !sameTurnRenderUnsettled && requestProgress?.phase !== "tool_failed";
  const activeReviewTurn = Boolean(reviewGuardOk && activeRequestId && reviewNotice?.requestId === activeRequestId);
  const reviewing = Boolean(activeReviewTurn && !decisionNotice);
  const reviewQueued = Boolean(reviewGuardOk && !activeReviewTurn && !decisionNotice && reviewNotice?.state === "queued");
  const reviewFinishingWithDecision = Boolean(activeReviewTurn && decisionNotice);
  const finalized = Boolean(latestEligibleVideo && sameSource(latestEligibleVideo.item.finalizedSource, latestEligibleVideo.source));
  const approvedCurrentVideo = Boolean(latestEligibleVideo && sameSource(latestEligibleVideo.item.approved, latestEligibleVideo.source));
  let deliveryLabel: string | undefined;
  let deliveryNotice: string | undefined;
  if (adjusting || reviewing || reviewQueued || reviewFinishingWithDecision) requestRenderedVideoTarget = latestVideoTarget;

  let stepLabel = "等待安排";
  let stepTone: WorkStageStatusSummary["stepTone"] = "idle";
  let isUnknown = false;

  if (adjusting || reviewing || reviewQueued) {
    stepTone = "active";
    stepLabel = available + (
      adjusting
        ? (activeRun!.state === "queued" ? " · 局改排队中" : " · 局部调整中")
        : reviewing
          ? " · 复审中"
          : " · 待复审"
    );
  } else if (reviewFinishingWithDecision && decisionNotice) {
    deliveryNotice = finalized ? undefined : dedupeDeliveryNoticeText(decisionNotice.text);
    deliveryLabel = finalized ? "已定稿入库" : compactDeliveryLabel(deliveryNotice ?? decisionNotice.text, available);
    stepLabel = deliveryLabel || available;
    stepTone = finalized ? "ready" : decisionIsReject ? "warning" : "ready";
  } else if (activeRun) {
    if (activeRun.state === "unknown") {
      isUnknown = true;
      stepTone = "warning";
      const unknownVideo = resolveUniqueRunningUnknownVideo(activeRun);
      stepLabel = unknownVideo
        ? `正在核对第 ${unknownVideo.index}/${unknownVideo.total} 镜（结果未确认，保留原任务不重发）`
        : "结果待核实（正在核对原任务，尚未确认成功）";
    } else if (activeRun.state === "cancel_requested") {
      stepTone = "warning";
      stepLabel = "正在确认停止结果";
    } else if (activeRun.state === "queued") {
      stepTone = "active";
      stepLabel = "等待制作";
    } else {
      stepTone = "active";
      const runningOp = activeRun.operations.find(op => op.state === "running");
      if (runningOp) {
        const base = OP_PROGRESS_LABELS[runningOp.kind];
        if (runningOp.kind === "video") {
          const videoOps = activeRun.operations.filter(op => op.kind === "video");
          const runningIdx = videoOps.indexOf(runningOp);
          const countPart = videoOps.length > 1 && runningIdx >= 0
            ? `${base}（第 ${runningIdx + 1}/${videoOps.length} 镜）`
            : base;
          stepLabel = autoEdit === "waiting" ? `${countPart} · 完成后自动剪合` : countPart;
        } else {
          stepLabel = base;
        }
      } else {
        stepLabel = autoEdit === "waiting" ? "后台制作中 · 完成后自动剪合" : "后台制作中";
      }
    }
  } else if (sameTurnRenderFailed) {
    stepTone = "danger";
    stepLabel = requestProgress?.phase === "tool_failed" && requestProgress.label
      ? `${requestProgress.label}未完成，正在处理`
      : "本轮渲染未完成 · 正在整理说明";
  } else if (requestRenderedVideoTarget) {
    const renderedVersion = requestRenderedVideoTarget.revisionNumber;
    const renderedAvailable = renderedVersion === 1
      ? "初版可播放"
      : renderedVersion
        ? `v${renderedVersion} 可播放`
        : available;
    stepTone = "active";
    stepLabel = requestProgress?.phase === "tool_running" && requestProgress.label
      ? `${renderedAvailable} · 正在${requestProgress.label}`
      : `${renderedAvailable} · 正在整理回复`;
  } else if (autoEdit === "processing") {
    stepTone = "active";
    stepLabel = "原片已取回 · 正在自动接续剪合成片";
  } else if (activeRequestId && (requestProgress?.workId === work.id || activeWorkId === work.id)) {
    if (requestProgress?.phase === "tool_completed" && readySubtitleTarget && !readySubtitleTarget.approved) {
      stepTone = "ready";
      stepLabel = `字幕 v${readySubtitleTarget.revisionNumber} 已生成，共 ${readySubtitleTarget.cueCount} 条。`;
    } else {
      stepTone = "active";
      stepLabel = requestProgress?.label
        ? (requestProgress.phase === "tool_failed"
            ? `${requestProgress.label}未完成，正在处理`
            : (/^(?:正在|已)/u.test(requestProgress.label.trim()) ? requestProgress.label : `正在${requestProgress.label}`))
        : "正在处理请求";
    }
  } else if (activeEdit) {
    stepTone = activeEdit.state === "ready" ? "warning" : "active";
    stepLabel = activeEdit.state === "queued"
      ? "剪辑分析排队中"
      : activeEdit.state === "running"
        ? activeEdit.stage
        : "选段等待确认";
  } else if (primaryRun && primaryRun.state === "failed") {
    stepTone = "danger";
    stepLabel = "制作未完成";
  } else if (primaryRun && primaryRun.state === "cancelled") {
    stepTone = "warning";
    stepLabel = "制作已停止";
  } else if (finalized) {
    deliveryLabel = "已定稿入库";
    stepLabel = "已定稿入库";
    stepTone = "ready";
  } else if (decisionNotice && !approvedCurrentVideo) {
    deliveryNotice = dedupeDeliveryNoticeText(decisionNotice.text);
    deliveryLabel = compactDeliveryLabel(deliveryNotice, available);
    stepLabel = deliveryLabel || available;
    stepTone = decisionIsReject ? "warning" : "ready";
  } else if (pendingReviewCount > 0) {
    if (readySubtitleTarget && !readySubtitleTarget.approved && pendingReviewCount === 1) {
      stepTone = "ready";
      stepLabel = `字幕 v${readySubtitleTarget.revisionNumber} 已生成，共 ${readySubtitleTarget.cueCount} 条。`;
    } else {
      stepTone = "warning";
      stepLabel = `待审阅确认（${pendingReviewCount} 项）`;
    }
  } else if (finalizedVideo) {
    stepTone = "ready";
    stepLabel = "已定稿入库";
  } else if (approvedVideo) {
    stepTone = "ready";
    stepLabel = "成片已认可，可定稿";
  } else if (waitingReviewCount > 0) {
    stepTone = "idle";
    stepLabel = `等待产出（${waitingReviewCount} 项）`;
  } else if (primaryRun && primaryRun.state === "succeeded") {
    stepTone = hasFlowOriginals && !hasRenderedFinal && autoEdit === "failed" ? "warning" : "ready";
    stepLabel = hasFlowOriginals && !hasRenderedFinal
      ? autoEdit === "waiting"
        ? "原片已取回 · 等待自动剪合"
        : autoEdit === "submitted"
          ? "已提交本地剪合渲染"
          : autoEdit === "completed"
            ? "原片已保留 · 自动接续已结束"
            : autoEdit === "failed"
              ? "原片已保留 · 自动剪合未完成"
              : autoEdit === "stopped"
                ? autoEditReason === "instruction_changed"
                  ? "原片已保留 · 要求已变更"
                  : autoEditReason === "proposal_expired"
                    ? "原片已保留 · 原自动剪合已停止"
                    : "原片已保留 · 自动剪合已取消"
                : "原片已就绪"
      : hasSucceededRenderRun ? "渲染已结束" : "制作已完成";
  } else if (autoEdit === "planned" && proposal?.state === "ready") {
    stepTone = "warning";
    stepLabel = "提案待确认 · 确认后自动接续剪合";
  } else if (allItems.length > 0) {
    stepTone = "ready";
    stepLabel = "全部已认可";
  }

  const discoveredMap = new Map<string, DiscoveredWorkOutput>();
  if (primaryRun) {
    primaryRun.outputRevisions.forEach((ref, index) => {
      const key = `${ref.artifactId}:${ref.revisionId}`;
      const head = artifacts.find(item => item.id === ref.artifactId);
      const rev = revisions[key];
      const isVideo = head?.kind === "video" || (rev?.content.format === "media" && rev.content.mimeType.startsWith("video/"));
      discoveredMap.set(key, {
        ref,
        label: hasFlowOriginals ? `原片 ${index + 1}` : head?.title ?? `产出 ${index + 1}`,
        revisionNumber: rev?.revisionNumber ?? (head?.revisionId === ref.revisionId ? head.revisionNumber : null),
        isVideo,
      });
    });
  }

  return {
    stepLabel,
    deliveryLabel,
    deliveryNotice,
    stepTone,
    isUnknown,
    playableShots,
    totalShots,
    shots,
    sources: summarizeWorkSources(work, runs, revisions, proposals),
    primaryRun,
    hasFlowOriginals,
    hasRenderedFinal,
    autoEdit,
    autoEditReason,
    rankedVideos,
    latestVideoTarget,
    requestRenderedVideoTarget,
    readySubtitleTarget,
    discoveredOutputs: [...discoveredMap.values()],
  };
}

function normalizeSpokenText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function subtitleBufferKey(ref: RevisionRef): string {
  return `captions:${ref.artifactId}:${ref.revisionId}`;
}

/**
 * 核准 TTS 原配音与字幕是否“严格完全同源且未经手改”。
 * 任何非同源（如 local_asr、指向旧版配音、跨作品）或手改字幕（saveSubtitleRevision 产生的新修订或未保存草稿）
 * 一律阻断合并，绝不串版、绝不暗认。
 */
export function findCoSourcedTtsPair(params: {
  work: Work;
  currentGroup: ReviewGroup;
  currentItem: ReviewItem;
  revisions: Readonly<Record<string, ArtifactRevision>>;
  buffers?: ReviewBuffers | undefined;
  viewingOld: boolean;
  hearingPrevious: boolean;
}): CoSourcedTtsResult {
  const { work, currentGroup, currentItem, revisions, buffers, viewingOld, hearingPrevious } = params;
  if (viewingOld || hearingPrevious) return { kind: "none" };
  if (currentItem.role !== "voice" && currentItem.role !== "subtitle") return { kind: "none" };
  if (currentItem.draft?.kind !== "artifact_revision") return { kind: "none" };

  const currentRev = revisions[`${currentItem.draft.artifactId}:${currentItem.draft.revisionId}`];
  if (!currentRev || currentRev.archivedAt) return { kind: "none" };

  const allEntries = work.reviewGroups.flatMap(group => group.items.map(item => ({ group, item })));

  if (currentItem.role === "voice") {
    if (currentRev.content.format !== "media" || !currentRev.content.mimeType.startsWith("audio/") || !currentRev.content.dub) {
      return { kind: "none" };
    }
    const voiceSide: CoSourcedSide = { group: currentGroup, item: currentItem, draft: currentItem.draft, revision: currentRev };
    const subtitleCandidates = allEntries.filter(
      (entry): entry is { group: ReviewGroup; item: ReviewItem & { draft: Extract<ContentSource, { kind: "artifact_revision" }> } } =>
        entry.item.role === "subtitle" && entry.item.draft?.kind === "artifact_revision",
    );
    if (!subtitleCandidates.length) return { kind: "none" };

    const unloaded = subtitleCandidates.find(entry => !revisions[`${entry.item.draft.artifactId}:${entry.item.draft.revisionId}`]);
    if (unloaded) {
      return {
        kind: "loading",
        counterpartGroup: unloaded.group,
        counterpartItem: unloaded.item,
        counterpartRef: { artifactId: unloaded.item.draft.artifactId, revisionId: unloaded.item.draft.revisionId },
      };
    }

    const related = subtitleCandidates.filter(entry => {
      const subRev = revisions[`${entry.item.draft.artifactId}:${entry.item.draft.revisionId}`];
      return subRev?.content.format === "subtitles" && subRev.content.source.artifactId === voiceSide.draft.artifactId;
    });
    if (!related.length) return { kind: "none" };
    if (related.length > 1) {
      return {
        kind: "blocked",
        reason: "存在多个字幕项指向同一配音，请分别核对认可。",
        counterpartGroup: related[0]!.group,
        counterpartItem: related[0]!.item,
      };
    }
    const candidate = related[0]!;
    const subRev = revisions[`${candidate.item.draft.artifactId}:${candidate.item.draft.revisionId}`]!;
    return evaluateTtsPair(voiceSide, { group: candidate.group, item: candidate.item, draft: candidate.item.draft, revision: subRev }, buffers);
  }

  // 当前正在查看字幕事项：反向寻找对应的最新 TTS 原配音
  if (currentRev.content.format !== "subtitles") return { kind: "none" };
  const track: SubtitleTrack = currentRev.content;
  const voiceMatches = allEntries.filter(
    (entry): entry is { group: ReviewGroup; item: ReviewItem & { draft: Extract<ContentSource, { kind: "artifact_revision" }> } } =>
      entry.item.role === "voice"
      && entry.item.draft?.kind === "artifact_revision"
      && entry.item.draft.artifactId === track.source.artifactId,
  );
  if (!voiceMatches.length) return { kind: "none" };
  if (voiceMatches.length > 1) {
    return {
      kind: "blocked",
      reason: "存在多个配音项指向同一产物，请分别核对认可。",
      counterpartGroup: voiceMatches[0]!.group,
      counterpartItem: voiceMatches[0]!.item,
    };
  }
  const voiceEntry = voiceMatches[0]!;
  const voiceRev = revisions[`${voiceEntry.item.draft.artifactId}:${voiceEntry.item.draft.revisionId}`];
  if (!voiceRev) {
    return {
      kind: "loading",
      counterpartGroup: voiceEntry.group,
      counterpartItem: voiceEntry.item,
      counterpartRef: { artifactId: voiceEntry.item.draft.artifactId, revisionId: voiceEntry.item.draft.revisionId },
    };
  }
  if (voiceRev.archivedAt || voiceRev.content.format !== "media" || !voiceRev.content.mimeType.startsWith("audio/") || !voiceRev.content.dub) {
    return { kind: "none" };
  }
  const voiceSide: CoSourcedSide = { group: voiceEntry.group, item: voiceEntry.item, draft: voiceEntry.item.draft, revision: voiceRev };
  const subtitleSide: CoSourcedSide = { group: currentGroup, item: currentItem, draft: currentItem.draft, revision: currentRev };
  return evaluateTtsPair(voiceSide, subtitleSide, buffers);
}

function evaluateTtsPair(
  voice: CoSourcedSide,
  subtitle: CoSourcedSide,
  buffers: ReviewBuffers | undefined,
): CoSourcedTtsResult {
  const voiceMedia = voice.revision.content;
  const subTrack = subtitle.revision.content;
  if (voiceMedia.format !== "media" || !voiceMedia.dub || subTrack.format !== "subtitles") {
    return { kind: "none" };
  }
  if (subtitle.revision.archivedAt || voice.revision.archivedAt) {
    return { kind: "none" };
  }
  if (voice.draft.digest && voice.revision.digest !== voice.draft.digest) {
    return {
      kind: "blocked",
      reason: "配音修订摘要与当前最新稿不一致，请刷新后核对。",
      counterpartGroup: subtitle.group,
      counterpartItem: subtitle.item,
    };
  }
  if (subtitle.draft.digest && subtitle.revision.digest !== subtitle.draft.digest) {
    return {
      kind: "blocked",
      reason: "字幕修订摘要与当前最新稿不一致，请刷新后核对。",
      counterpartGroup: subtitle.group,
      counterpartItem: subtitle.item,
    };
  }
  if (subTrack.alignment !== "tts_word") {
    return {
      kind: "blocked",
      reason: "字幕来自语音识别（非 TTS 原配音词边界），请分别核对认可。",
      counterpartGroup: subtitle.group,
      counterpartItem: subtitle.item,
    };
  }
  if (
    subTrack.source.artifactId !== voice.draft.artifactId
    || subTrack.source.revisionId !== voice.draft.revisionId
  ) {
    return {
      kind: "blocked",
      reason: "字幕引用的不是当前最新版配音（版本不同源），请分别核对认可。",
      counterpartGroup: subtitle.group,
      counterpartItem: subtitle.item,
    };
  }
  // 手工校对保存（saveSubtitleRevision）一定会生成 baseRevisionId !== null 且 requestId === null 的后继修订。
  // 为防误把用户手改字幕混入同认，此类修订一律禁止合并同认。
  if (subtitle.revision.baseRevisionId !== null && subtitle.revision.requestId === null) {
    return {
      kind: "blocked",
      reason: "字幕已包含手工校对修订，不与原配音合并同认，请分别确认。",
      counterpartGroup: subtitle.group,
      counterpartItem: subtitle.item,
    };
  }
  const normalizedDub = normalizeSpokenText(voiceMedia.dub.text);
  const normalizedCues = normalizeSpokenText(subTrack.cues.map(cue => cue.text).join(""));
  if (!normalizedDub || normalizedDub !== normalizedCues) {
    return {
      kind: "blocked",
      reason: "字幕文字与 TTS 原配音原文不一致，不合并同认，请分别确认。",
      counterpartGroup: subtitle.group,
      counterpartItem: subtitle.item,
    };
  }
  if (buffers?.has(subtitleBufferKey({ artifactId: subtitle.draft.artifactId, revisionId: subtitle.draft.revisionId }))) {
    return {
      kind: "blocked",
      reason: "字幕存在未保存的校对草稿，请先保存或收起后再分别确认。",
      counterpartGroup: subtitle.group,
      counterpartItem: subtitle.item,
    };
  }

  const voiceApproved = sameSource(voice.item.approved, voice.draft);
  const subtitleApproved = sameSource(subtitle.item.approved, subtitle.draft);
  return {
    kind: "paired",
    sameGroup: voice.group.id === subtitle.group.id,
    voice,
    subtitle,
    voiceApproved,
    subtitleApproved,
    bothApproved: voiceApproved && subtitleApproved,
  };
}

const DEICTIC_HERE_PATTERN = /(?:这里|这儿|此处|这一帧|这个画面|这个位置|这个地方|这一秒|这秒|当前这处|停在这)/;
const LEADING_PAUSED_REFERENCE_PATTERN = /^\[定位引用：[^\n\]]+\](?:\r?\n)?/;
const INLINE_PAUSED_REFERENCE_PATTERN = /\[定位引用：[^\n\]]+\]/;
const SEGMENT_TOTAL_DURATION_TOLERANCE_MS = 120;

export interface PlaybackAnchorContext {
  artifacts: readonly ArtifactHead[];
  works: readonly Work[];
  runs: readonly Run[];
}

export interface DraftTargetSnapshot {
  text: string;
  targetArtifactId: string | null;
  targetRevisionId: string | null;
  targetWorkId?: string | null;
  targetSegment?: { runId: string; segmentId: string } | null;
  targetLabel?: string | null;
  targetTimeSec?: number | null;
  proposalId?: string | null;
  proposalDigest?: string | null;
}

export interface ResolvedPlaybackSegment {
  ref: { runId: string; segmentId: string };
  title: string;
  index: number;
}

export interface ResolvedPlaybackTarget {
  artifactId: string;
  revisionId: string;
  workId: string | null;
  segment?: { runId: string; segmentId: string };
}

export interface ResolvedPlaybackAnchor {
  anchor: PlaybackAnchor;
  /** 结合实时 artifacts/works 核验后的有效锚点；暂停后版本若已前进，自动降为只读历史态。 */
  effectiveAnchor: PlaybackAnchor;
  /** 是否仍指向当前可修改最新稿；旧版或暂停后换版一律为 false。 */
  editable: boolean;
  /** 暂停时曾是最新稿，但在那之后已有新版本出现。 */
  staleAfterPause: boolean;
  summary: string;
  /** 仅当 editable 且 run.segments 唯一可证覆盖完整成片区间时返回；否则一律为 null。 */
  segment: ResolvedPlaybackSegment | null;
  /** 可用于消息发送的 Target；旧版与过期版一律为 null。 */
  target: ResolvedPlaybackTarget | null;
}

export interface PausedAnchorChipState {
  visible: boolean;
  resolved: ResolvedPlaybackAnchor;
  sameEditableTarget: boolean;
  autoAttachOnSend: boolean;
}

export function hasDeicticHereReference(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.includes("[定位引用：")) return false;
  return DEICTIC_HERE_PATTERN.test(trimmed);
}

export function formatPlaybackAnchorSummary(anchor: PlaybackAnchor): string {
  const stamp = formatPlaybackTimestamp(anchor.currentTimeSec);
  const title = formatScopedItemLabel(anchor.workTitle, anchor.label);
  const historyTag = anchor.isCurrentDraft ? "" : "，历史版本";
  return `${title} v${anchor.revisionNumber} · ${stamp.clock}${historyTag}`;
}

export function upsertPausedReferenceInText(text: string, anchor: PlaybackAnchor, emptyFallback = ""): string {
  const trimmed = text.trim();
  const header = `[定位引用：${formatPlaybackAnchorSummary(anchor)}]`;
  if (!trimmed) return emptyFallback ? `${header}\n${emptyFallback}` : "";
  if (LEADING_PAUSED_REFERENCE_PATTERN.test(trimmed)) {
    const body = trimmed.replace(LEADING_PAUSED_REFERENCE_PATTERN, "").trim();
    const effectiveBody = body || emptyFallback;
    return effectiveBody ? `${header}\n${effectiveBody}` : header;
  }
  if (INLINE_PAUSED_REFERENCE_PATTERN.test(trimmed)) {
    return trimmed.replace(INLINE_PAUSED_REFERENCE_PATTERN, header);
  }
  return `${header}\n${trimmed}`;
}

export function applyPausedReferenceToMessage(text: string, anchor: PlaybackAnchor): string {
  return upsertPausedReferenceInText(text, anchor);
}

/**
 * 校验修订是否仍为当前可修改最新稿：同时核对 artifacts head 与 work 审阅事项当前 draft，
 * 防止暂停后新版本已发布却仍按最新稿误改旧版或静默改到新版。
 */
export function isRevisionCurrentHead(
  ref: { artifactId: string; revisionId: string; workId?: string | null },
  artifacts: readonly ArtifactHead[],
  works: readonly Work[],
): boolean {
  const head = artifacts.find(item => item.id === ref.artifactId);
  if (head && head.revisionId !== ref.revisionId) return false;
  if (ref.workId) {
    const work = works.find(item => item.id === ref.workId);
    if (work) {
      const matchedItems = work.reviewGroups
        .flatMap(group => group.items)
        .filter(item =>
          (item.draft?.kind === "artifact_revision" && item.draft.artifactId === ref.artifactId)
          || (item.approved?.kind === "artifact_revision" && item.approved.artifactId === ref.artifactId),
        );
      if (matchedItems.length > 0) {
        const matchesCurrentDraft = matchedItems.some(item =>
          item.draft?.kind === "artifact_revision"
          && item.draft.artifactId === ref.artifactId
          && item.draft.revisionId === ref.revisionId,
        );
        if (!matchesCurrentDraft) return false;
      }
    }
  }
  return true;
}

/**
 * 仅在有唯一可证的 run.segments 完整顺序区间时才返回 targetSegment：
 * - 独立上传 MP4（无 runId）、单镜原片（clip）或音频预览一律返回 null；
 * - 任一段未完成、缺少正有限 durationMs、segmentId 重复，或当前修订本身是输入切片/不在输出列表时返回 null；
 * - 各段时长之和与成片已知总时长偏差超过容差（如缺段、转场缩时或短切片）时返回 null，绝不猜段。
 */
export function resolveUniquePlaybackSegment(
  anchor: PlaybackAnchor,
  runs: readonly Run[],
): ResolvedPlaybackSegment | null {
  if (!anchor.runId) return null;
  if (anchor.role !== "video" && anchor.role !== "artifact") return null;
  if (anchor.mediaKind === "audio") return null;
  if (!Number.isFinite(anchor.currentTimeSec) || anchor.currentTimeSec < 0) return null;

  const run = runs.find(item => item.id === anchor.runId);
  if (!run || run.segments.length === 0) return null;

  if (run.segments.some(seg =>
    seg.revision?.artifactId === anchor.artifactId && seg.revision?.revisionId === anchor.revisionId,
  )) {
    return null;
  }
  if (run.outputRevisions.length > 0 && !run.outputRevisions.some(ref =>
    ref.artifactId === anchor.artifactId && ref.revisionId === anchor.revisionId,
  )) {
    return null;
  }

  const seenIds = new Set<string>();
  let totalSegmentsMs = 0;
  for (const seg of run.segments) {
    if (seg.state !== "succeeded") return null;
    if (typeof seg.durationMs !== "number" || !Number.isFinite(seg.durationMs) || seg.durationMs <= 0) return null;
    if (!seg.segmentId || seenIds.has(seg.segmentId)) return null;
    seenIds.add(seg.segmentId);
    totalSegmentsMs += seg.durationMs;
  }

  const knownDurationMs = typeof anchor.mediaDurationMs === "number" && Number.isFinite(anchor.mediaDurationMs) && anchor.mediaDurationMs > 0
    ? anchor.mediaDurationMs
    : typeof anchor.durationSec === "number" && Number.isFinite(anchor.durationSec) && anchor.durationSec > 0
      ? Math.round(anchor.durationSec * 1000)
      : null;
  if (knownDurationMs === null) return null;
  if (Math.abs(totalSegmentsMs - knownDurationMs) > SEGMENT_TOTAL_DURATION_TOLERANCE_MS) return null;

  const timeMs = Math.round(anchor.currentTimeSec * 1000);
  if (timeMs > totalSegmentsMs) return null;

  let cursorMs = 0;
  for (let index = 0; index < run.segments.length; index++) {
    const seg = run.segments[index]!;
    const endMs = cursorMs + seg.durationMs!;
    const isLast = index === run.segments.length - 1;
    if (timeMs >= cursorMs && (timeMs < endMs || (isLast && timeMs === endMs))) {
      return {
        ref: { runId: run.id, segmentId: seg.segmentId },
        title: seg.title,
        index,
      };
    }
    cursorMs = endMs;
  }
  return null;
}

export function resolvePlaybackAnchorState(
  anchor: PlaybackAnchor,
  context: PlaybackAnchorContext,
): ResolvedPlaybackAnchor {
  const stillHead = isRevisionCurrentHead(
    { artifactId: anchor.artifactId, revisionId: anchor.revisionId, workId: anchor.workId },
    context.artifacts,
    context.works,
  );
  const editable = Boolean(anchor.isCurrentDraft && stillHead);
  const staleAfterPause = Boolean(anchor.isCurrentDraft && !stillHead);
  const effectiveAnchor: PlaybackAnchor = editable
    ? anchor
    : { ...anchor, isCurrentDraft: false };
  const summary = formatPlaybackAnchorSummary(effectiveAnchor);
  const segment = editable ? resolveUniquePlaybackSegment(anchor, context.runs) : null;
  const target: ResolvedPlaybackTarget | null = editable
    ? {
        artifactId: anchor.artifactId,
        revisionId: anchor.revisionId,
        workId: anchor.workId,
        ...(segment ? { segment: segment.ref } : {}),
      }
    : null;
  return { anchor, effectiveAnchor, editable, staleAfterPause, summary, segment, target };
}

function sameAnchorTimestamp(leftSec: number | null | undefined, rightSec: number): boolean {
  if (leftSec == null || !Number.isFinite(leftSec) || !Number.isFinite(rightSec)) return false;
  return formatPlaybackTimestamp(leftSec).clock === formatPlaybackTimestamp(rightSec).clock;
}

function formatQuotedTargetLabel(resolved: ResolvedPlaybackAnchor): string {
  if (!resolved.segment) return resolved.summary;
  const segTitle = resolved.segment.title.trim();
  return segTitle ? `${resolved.summary} · 片段「${segTitle}」` : `${resolved.summary} · 片段`;
}

function classifyDraftAgainstAnchor(draft: DraftTargetSnapshot, resolved: ResolvedPlaybackAnchor): {
  hasOtherTarget: boolean;
  sameEditableTarget: boolean;
  alreadySameQuote: boolean;
} {
  if (draft.proposalId) {
    return { hasOtherTarget: true, sameEditableTarget: false, alreadySameQuote: false };
  }
  const hasBoundTarget = Boolean(draft.targetArtifactId || draft.targetLabel);
  const matchesTargetIdentity = Boolean(
    draft.targetArtifactId
    && draft.targetRevisionId
    && draft.targetArtifactId === resolved.anchor.artifactId
    && draft.targetRevisionId === resolved.anchor.revisionId
    && (draft.targetWorkId ?? null) === (resolved.anchor.workId ?? null),
  );
  if (hasBoundTarget && !matchesTargetIdentity) {
    return { hasOtherTarget: true, sameEditableTarget: false, alreadySameQuote: false };
  }
  // 草稿已绑定此目标但暂停后已换版：保留原绑定交由发送时过期校验拦截，不暗改目标。
  if (matchesTargetIdentity && !resolved.editable) {
    return { hasOtherTarget: true, sameEditableTarget: false, alreadySameQuote: false };
  }
  const header = `[定位引用：${resolved.summary}]`;
  const hasExactHeader = draft.text.includes(header);
  if (matchesTargetIdentity) {
    const sameTime = sameAnchorTimestamp(draft.targetTimeSec, resolved.anchor.currentTimeSec);
    return {
      hasOtherTarget: false,
      sameEditableTarget: true,
      alreadySameQuote: sameTime,
    };
  }
  return {
    hasOtherTarget: false,
    sameEditableTarget: false,
    alreadySameQuote: !resolved.editable && hasExactHeader,
  };
}

export function resolvePausedAnchorChipState(
  draft: DraftTargetSnapshot,
  anchor: PlaybackAnchor | null,
  context: PlaybackAnchorContext,
): PausedAnchorChipState | null {
  if (!anchor?.explicitlyPaused) return null;
  const resolved = resolvePlaybackAnchorState(anchor, context);
  const relation = classifyDraftAgainstAnchor(draft, resolved);
  if (relation.hasOtherTarget || relation.alreadySameQuote) {
    return {
      visible: false,
      resolved,
      sameEditableTarget: relation.sameEditableTarget,
      autoAttachOnSend: false,
    };
  }
  const autoAttachOnSend = draft.targetTimeSec == null && hasDeicticHereReference(draft.text);
  return {
    visible: true,
    resolved,
    sameEditableTarget: relation.sameEditableTarget,
    autoAttachOnSend,
  };
}

export function applyPausedAnchorQuoteToDraft(
  draft: DraftTargetSnapshot,
  anchor: PlaybackAnchor | null,
  context: PlaybackAnchorContext,
): Partial<DraftTargetSnapshot> | null {
  if (!anchor?.explicitlyPaused) return null;
  const resolved = resolvePlaybackAnchorState(anchor, context);
  const relation = classifyDraftAgainstAnchor(draft, resolved);
  if (relation.hasOtherTarget) return null;
  const nextText = upsertPausedReferenceInText(draft.text, resolved.effectiveAnchor, "这里需要调整：");
  if (!resolved.editable) {
    return { text: nextText };
  }
  return {
    text: nextText,
    targetArtifactId: resolved.anchor.artifactId,
    targetRevisionId: resolved.anchor.revisionId,
    targetWorkId: resolved.anchor.workId,
    targetSegment: resolved.segment?.ref ?? null,
    targetLabel: formatQuotedTargetLabel(resolved),
    targetTimeSec: resolved.anchor.currentTimeSec,
    proposalId: null,
    proposalDigest: null,
  };
}

/**
 * 发送阶段与「引用」预填共用同一套判定规则：
 * - 不带“这里”类指代（例如仅写显式时间“把 00:08 到 00:12 换掉”）绝不附带暂停锚点；
 * - 已有其他草稿目标、提案或已锁定时点（targetTimeSec != null）绝不覆盖或暗改 target；
 * - 仅当当前暂停锚点仍为可改最新稿时才附带 target 与唯一可证 segment；旧版与暂停后已升版保持只读（target: null）。
 */
export function resolvePausedAnchorOnSend(params: {
  draft: DraftTargetSnapshot;
  anchor: PlaybackAnchor | null;
  mode: "new" | "steer";
  reusing: boolean;
  context: PlaybackAnchorContext;
}): {
  text: string;
  target: ResolvedPlaybackTarget | null;
} {
  const { draft, anchor, mode, reusing, context } = params;
  const baseTarget: ResolvedPlaybackTarget | null = draft.targetArtifactId && draft.targetRevisionId
    ? {
        artifactId: draft.targetArtifactId,
        revisionId: draft.targetRevisionId,
        workId: draft.targetWorkId ?? null,
        ...(draft.targetSegment ? { segment: draft.targetSegment } : {}),
      }
    : null;
  if (reusing || mode !== "new" || !anchor?.explicitlyPaused) {
    return { text: draft.text.trim(), target: baseTarget };
  }
  const resolved = resolvePlaybackAnchorState(anchor, context);
  const relation = classifyDraftAgainstAnchor(draft, resolved);
  const shouldAutoAttach = !relation.hasOtherTarget
    && !relation.alreadySameQuote
    && draft.targetTimeSec == null
    && hasDeicticHereReference(draft.text);
  if (!shouldAutoAttach) {
    return { text: draft.text.trim(), target: baseTarget };
  }
  const nextText = upsertPausedReferenceInText(draft.text, resolved.effectiveAnchor);
  const nextTarget = resolved.editable ? resolved.target : null;
  return { text: nextText, target: nextTarget };
}

export function buildNaturalChatAction(params:
  | {
      kind: "replace_shot" | "fill_shot";
      work: Work;
      shot: WorkStageShot;
      currentDraftRef?: RevisionRef | null | undefined;
    }
  | {
      kind: "replace_material";
      work: Work;
      itemLabel: string;
      versionNumber: number | null;
      isCurrentDraft: boolean;
      ref: RevisionRef | null;
      timeSec?: number | null | undefined;
      segment?: { runId: string; segmentId: string } | null | undefined;
    }
  | {
      kind: "cut_to_goal";
      workTitle: string;
      workId: string | null;
      readyRefs: ReadonlyArray<{ label: string; versionNumber: number | null }>;
      targetRef?: RevisionRef | null | undefined;
    }
  | {
      kind: "local_edit";
      workTitle: string | null;
      workId: string | null;
      itemLabel: string;
      versionNumber: number | null;
      isCurrentDraft: boolean;
      ref: RevisionRef | null;
      timeSec?: number | null | undefined;
      segment?: { runId: string; segmentId: string } | null | undefined;
    }
  | {
      kind: "restore_version";
      workTitle: string;
      workId: string;
      itemLabel: string;
      targetVersionNumber: number;
      latestVersionNumber: number | null;
      latestDraftRef: RevisionRef | null;
    },
): StageComposeAction {
  switch (params.kind) {
    case "replace_shot":
    case "fill_shot": {
      const { work, shot, currentDraftRef } = params;
      const sourcePart = shot.source ? `，来源：${shot.source.label}` : "";
      const verb = params.kind === "fill_shot" ? "只补做" : "只替换";
      const text = `${verb}「${work.title}」第 ${shot.index} 镜（${shot.label}${sourcePart}），保留其余镜头不变：`;
      return {
        text,
        target: currentDraftRef
          ? {
              artifactId: currentDraftRef.artifactId,
              revisionId: currentDraftRef.revisionId,
              workId: work.id,
              ...(shot.segmentRef ? { segment: shot.segmentRef } : {}),
            }
          : null,
        targetLabel: `${work.title} · 第 ${shot.index} 镜（${shot.label}）`,
      };
    }
    case "replace_material": {
      const scopedLabel = formatScopedItemLabel(params.work.title, params.itemLabel);
      const versionPart = params.versionNumber ? ` v${params.versionNumber}` : "";
      const stamp = params.timeSec != null && Number.isFinite(params.timeSec) && params.timeSec > 0
        ? formatPlaybackTimestamp(params.timeSec)
        : null;
      const timePart = stamp ? ` ${stamp.clock} 处` : "";
      const historyNote = params.isCurrentDraft ? "" : "（历史版本参考）";
      const text = `基于「${scopedLabel}」${versionPart}${historyNote}${timePart}，只更换这一处的素材：`;
      return {
        text,
        target: params.isCurrentDraft && params.ref
          ? {
              artifactId: params.ref.artifactId,
              revisionId: params.ref.revisionId,
              workId: params.work.id,
              ...(params.segment ? { segment: params.segment } : {}),
            }
          : null,
        targetLabel: `${scopedLabel}${versionPart}${stamp ? ` · ${stamp.clock}` : ""}`,
        targetTimeSec: stamp ? params.timeSec! : null,
      };
    }
    case "cut_to_goal": {
      const refsList = params.readyRefs
        .map(item => `${item.label}${item.versionNumber ? ` v${item.versionNumber}` : ""}`)
        .join("、");
      const text = refsList
        ? `请按原目标剪辑合并「${params.workTitle}」。使用这几段：${refsList}；只用现有素材。`
        : `请按原目标剪辑合并「${params.workTitle}」；只用现有素材。`;
      return {
        text,
        target: params.targetRef
          ? { artifactId: params.targetRef.artifactId, revisionId: params.targetRef.revisionId, workId: params.workId }
          : null,
        targetLabel: `${params.workTitle} · 按原目标剪合`,
      };
    }
    case "restore_version": {
      const scopedLabel = formatScopedItemLabel(params.workTitle, params.itemLabel);
      const latestPart = params.latestVersionNumber ? `（当前最新 v${params.latestVersionNumber}，保留历史不覆盖）` : "";
      const text = `请恢复「${scopedLabel}」v${params.targetVersionNumber} 作为新草稿${latestPart}。`;
      return {
        text,
        target: params.latestDraftRef
          ? { artifactId: params.latestDraftRef.artifactId, revisionId: params.latestDraftRef.revisionId, workId: params.workId }
          : null,
        targetLabel: `恢复 ${scopedLabel} v${params.targetVersionNumber}`,
      };
    }
    case "local_edit": {
      const scopedLabel = formatScopedItemLabel(params.workTitle, params.itemLabel);
      const versionPart = params.versionNumber ? ` v${params.versionNumber}` : "";
      const historyPart = params.isCurrentDraft ? "" : "（历史版本）";
      const hasTime = params.timeSec != null && Number.isFinite(params.timeSec);
      const stamp = hasTime ? formatPlaybackTimestamp(params.timeSec!) : null;
      const text = stamp
        ? `修改「${scopedLabel}」${versionPart}${historyPart} 的 ${stamp.clock} 处：`
        : `局部修改「${scopedLabel}」${versionPart}${historyPart}：`;
      return {
        text,
        target: params.isCurrentDraft && params.ref
          ? {
              artifactId: params.ref.artifactId,
              revisionId: params.ref.revisionId,
              workId: params.workId,
              ...(params.segment ? { segment: params.segment } : {}),
            }
          : null,
        targetLabel: `${scopedLabel}${versionPart}${stamp ? ` · ${stamp.clock}` : ""}`,
        targetTimeSec: hasTime ? params.timeSec! : null,
      };
    }
  }
}
