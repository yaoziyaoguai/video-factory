import { execFile, type ExecFileException } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  ContentSource,
  CreateSubtitleTrack,
  CreationBinding,
  MediaContent,
  MessageReferences,
  OperationSpec,
  RenderSubtitles,
  RevisionRef,
  SaveSubtitleRevision,
  SpeechBoundary,
  SubtitleCues,
  SubtitleReceipt,
  SubtitleTrack,
  Target,
  ToolRenderProject,
  UploadAttachment,
} from "../../shared/agent/generated/contracts.js";
import { speechText } from "../../shared/agent/markdown.js";
import {
  getArtifactRow,
  getRevisionRow,
  insertRevision,
  rowToArtifactRevision,
  type ArtifactRevisionRow,
  type ArtifactRow,
  type RenderFileProbe,
} from "./artifact-store.js";
import {
  checkCommandReceipt,
  nextSeq,
  requireActiveConversation,
  storeCommandReceipt,
  type MessageRow,
} from "./conversation-store.js";
import {
  getWorkRow,
  parseCreationState,
  requireWork,
  sameContentSource,
  setReviewItemDraft,
  writeWorkState,
  type StoredReviewGroup,
  type StoredReviewItem,
  type WorkRow,
} from "./creative-work.js";
import type { AgentDatabase } from "./db.js";
import { extractAuthoritativeTurnInlineScript } from "./director/inline-script.js";
import {
  hasCorruptOrConflictingWorkBinding,
  resolveAuthoritativeTurnUserMessages,
  verifyArtifactTargetWorkId,
} from "./director/turn-work-scope.js";
import { AgentError } from "./errors.js";
import { insertEvent } from "./event-log.js";
import { hasExtendedInstructionFacts, readInstructionFacts } from "./instruction-facts.js";
import { probeVideoFile } from "./media-probe.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { snapshotFor, type RunRow } from "./production-store.js";
import {
  calibratePaidSpeechSubtitles,
  SPEECH_CALIBRATION_NOTICE_PREFIX,
} from "./speech-subtitle-calibration.js";
import {
  projectCues,
  speechCues,
  validateCues,
  type CutParameters,
  type SpeechTiming,
} from "./subtitle-track.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "./util.js";
import { validatorFor } from "./validate.js";

type Scope = { ownerId: string; conversationId: string };
const runAsr = promisify(execFile);
// 识音子进程（faster-whisper + ffmpeg 解码）峰值约 0.5~0.65GB，且需与其他任务共享主机内存（含
// Node、SQLite 与本地渲染）：同一时刻只放行一个识音任务，多出来的请求当场得到可重试的答复，而不是叠加后触发 OOM。
let activeAsrCount = 0;
export function validateSubtitleCommand(schema: string, input: unknown) {
  const result = validatorFor(schema)(input);
  if (!result.ok) throw new AgentError("INVALID_INPUT", result.message);
}
export function scopedRevision(
  db: AgentDatabase,
  scope: Scope,
  ref: RevisionRef,
) {
  const artifact = getArtifactRow(db, scope.ownerId, ref.artifactId);
  const row =
    artifact?.conversation_id === scope.conversationId
      ? getRevisionRow(db, ref.artifactId, ref.revisionId)
      : undefined;
  if (!artifact || !row)
    throw new AgentError("NOT_FOUND", "没有找到当前会话中的这一版素材。");
  return { artifact, row, content: rowToArtifactRevision(row).content };
}
export function subtitleMedia(
  db: AgentDatabase,
  scope: Scope,
  ref: RevisionRef,
) {
  const { artifact, content, row } = scopedRevision(db, scope, ref);
  if (
    content.format !== "media" ||
    !(
      content.mimeType.startsWith("audio/") ||
      content.mimeType.startsWith("video/")
    ) ||
    content.durationMs === null
  )
    throw new AgentError("INVALID_INPUT", "请选择有时长的原声视频或配音修订。");
  return { artifact, content, duration: content.durationMs, row };
}

export interface ResolvedSubtitleOptions {
  /**
   * 仅限零外部费用的纯本地渲染/局改/时间线读取/字幕导出场景显式开启：
   * 允许读取当前作品字幕审阅项最新头版待审草稿（draft_pending_approval）用于直出本地初剪视频草稿，
   * 绝不覆盖已有已认可或用户手改版本，也绝不伪造 work_review_confirmations 认可记录。
   */
  allowUnapprovedHeadDraft?: boolean;
}

export function resolvedSubtitle(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  config: RenderSubtitles,
  options?: ResolvedSubtitleOptions,
) {
  const { artifact, content, row } = scopedRevision(db, scope, config.track);
  if (
    content.format !== "subtitles" ||
    artifact.work_id !== workId ||
    !row.creation_binding_json
  )
    throw new AgentError("INVALID_INPUT", "请选择这件作品内已认可的字幕修订。");
  const binding: CreationBinding = JSON.parse(row.creation_binding_json);
  const subject = {
    kind: "artifact_revision",
    ...config.track,
    digest: row.digest,
  };
  const approved = db
    .prepare(
      "SELECT 1 FROM work_review_confirmations WHERE owner_id=? AND conversation_id=? AND work_id=? AND group_id=? AND item_id=? AND subject_json=? AND action IN ('approve','approve_and_continue')",
    )
    .get(
      scope.ownerId,
      scope.conversationId,
      workId,
      binding.groupId,
      binding.itemId,
      canonicalJson(subject),
    );
  if (!approved) {
    let allowedHeadDraft = false;
    if (options?.allowUnapprovedHeadDraft === true && binding.workId === workId && artifact.head_revision_id === row.id) {
      const work = getWorkRow(db, scope.ownerId, workId);
      if (work && work.conversation_id === scope.conversationId) {
        const state = parseCreationState(work);
        const item = state.groups
          .find(group => group.id === binding.groupId)
          ?.items.find(entry => entry.id === binding.itemId);
        const matchesActiveDraft =
          item?.role === "subtitle"
          && item.draft?.kind === "artifact_revision"
          && item.draft.artifactId === artifact.id
          && item.draft.revisionId === row.id
          && item.draft.digest === row.digest;
        const noOtherApprovedInState =
          !item?.approved
          || (item.approved.kind === "artifact_revision" && item.approved.artifactId === artifact.id && item.approved.revisionId === row.id);
        if (matchesActiveDraft && noOtherApprovedInState) {
          // 复核确认表与修订历史：绝不绕过该审阅项已有已认可版本，也绝不绕过更新或已存在的用户手改修订。
          const hasAnyApprovedConfirmation = Boolean(
            db
              .prepare(
                "SELECT 1 FROM work_review_confirmations WHERE owner_id=? AND conversation_id=? AND work_id=? AND group_id=? AND item_id=? AND action IN ('approve','approve_and_continue') LIMIT 1",
              )
              .get(scope.ownerId, scope.conversationId, workId, binding.groupId, binding.itemId),
          );
          const hasNewerManualRevision = Boolean(
            db
              .prepare(
                "SELECT 1 FROM artifact_revisions WHERE artifact_id=? AND revision_number > ? AND base_revision_id IS NOT NULL AND origin_kind='delivered' LIMIT 1",
              )
              .get(artifact.id, row.revision_number),
          );
          const hasOtherManualRevisionWhileAuto =
            !isManualSubtitleRevision(db, row)
            && Boolean(
              db
                .prepare(
                  "SELECT 1 FROM artifact_revisions WHERE artifact_id=? AND id <> ? AND base_revision_id IS NOT NULL AND origin_kind='delivered' LIMIT 1",
                )
                .get(artifact.id, row.id),
            );
          if (!hasAnyApprovedConfirmation && !hasNewerManualRevision && !hasOtherManualRevisionWhileAuto) {
            allowedHeadDraft = true;
          }
        }
      }
    }
    if (!allowedHeadDraft) {
      throw new AgentError(
        "INVALID_INPUT",
        "这一版字幕尚未认可，请先在字幕审阅项认可这一版。",
      );
    }
  }
  return {
    track: content,
    sourceBlob: subtitleMedia(db, scope, content.source).content.blobId,
    subject,
    artifact,
    binding,
  };
}

export type SubtitleWaitUnlockCheck =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * 仅用于解锁“仅等字幕确认”的渲染等待门（普通请求沿用原规则）：
 * 复用 resolvedSubtitle 与 scopedRevision，额外核对：最终输出操作引用字幕、头版与当前草稿/认可一致、
 * 认可来源消息晚于等待指令、字幕源为本次最终渲染实际采用的有声音轨、且同作品无其他待审字幕。
 */
export function verifyApprovedSubtitlesForRenderWaitUnlock(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  input: Pick<ToolRenderProject, "operations">,
  waitMessageSeq: number,
  probes?: ReadonlyMap<string, RenderFileProbe>,
): SubtitleWaitUnlockCheck {
  const work = getWorkRow(db, scope.ownerId, workId);
  if (!work || work.conversation_id !== scope.conversationId) {
    return { ok: false, reason: "目标作品不存在或不属于当前会话。" };
  }
  const finalOp = input.operations[input.operations.length - 1];
  const params = finalOp?.parameters;
  if (!finalOp || (params?.assembly !== "mixed_concat" && params?.assembly !== "timed_narrated_concat") || !params.subtitles) {
    return { ok: false, reason: "最终渲染输出未绑定已认可字幕。" };
  }

  // 解析最终操作实际采用的有声音源 blob（复用 scopedRevision，不重复校验物理文件与归属）。
  const slotBlobs = new Map<number, string>();
  const slotNoAudio = new Set<number>();
  for (const [slot, opInput] of finalOp.inputs.entries()) {
    if (opInput.kind === "blob") {
      slotBlobs.set(slot, opInput.blobId);
      continue;
    }
    if (opInput.kind !== "artifact_revision") continue;
    try {
      const { artifact, row, content } = scopedRevision(db, scope, opInput);
      if ((artifact.work_id !== null && artifact.work_id !== workId) || row.digest !== opInput.digest || content.format !== "media") {
        continue;
      }
      slotBlobs.set(slot, content.blobId);
      if (content.mimeType.startsWith("video/") && content.upload?.hasAudio === false) slotNoAudio.add(slot);
    } catch (error) {
      if (!(error instanceof AgentError)) throw error;
      return { ok: false, reason: `最终渲染引用的媒体输入无效或已失效：${error.message}` };
    }
  }

  const activeAudioBlobs = new Set<string>();
  if (params.assembly === "timed_narrated_concat") {
    const narrationBlob = slotBlobs.get(params.narrationInputSlot);
    if (narrationBlob) activeAudioBlobs.add(narrationBlob);
  } else {
    if (params.narration && (params.narration.gain ?? 1) > 0) {
      const narrationBlob = slotBlobs.get(params.narration.inputSlot);
      if (narrationBlob) activeAudioBlobs.add(narrationBlob);
    }
    for (const segment of params.segments) {
      if (segment.kind !== "video" || (segment.originalGain ?? 1) <= 0 || slotNoAudio.has(segment.inputSlot)) continue;
      const blobId = slotBlobs.get(segment.inputSlot);
      if (!blobId) continue;
      const probe = probes?.get(blobId);
      if (probe && (!probe.ok || (probe.kind === "video" && !probe.hasAudio))) continue;
      activeAudioBlobs.add(blobId);
    }
  }

  const state = parseCreationState(work);
  const refs = [params.subtitles.track, ...(params.subtitles.otherTracks ?? [])];
  const timingQuery = db.prepare(
    `SELECT c.source_kind, m.created_seq AS source_seq
     FROM work_review_confirmations c
     LEFT JOIN messages m
       ON c.source_kind = 'user_message'
      AND m.id = c.source_id
      AND m.owner_id = c.owner_id
      AND m.conversation_id = c.conversation_id
      AND m.role = 'user'
     WHERE c.id = ? AND c.owner_id = ? AND c.conversation_id = ?
       AND c.subject_scope = 'work_item' AND c.work_id = ? AND c.group_id = ? AND c.item_id = ?
       AND c.subject_json = ? AND c.action IN ('approve', 'approve_and_continue')
     LIMIT 1`,
  );

  for (const ref of refs) {
    let resolved: ReturnType<typeof resolvedSubtitle>;
    try {
      resolved = resolvedSubtitle(db, scope, workId, { track: ref, mode: params.subtitles.mode });
    } catch (error) {
      if (!(error instanceof AgentError)) throw error;
      return { ok: false, reason: `最终渲染引用的字幕待审或已失效：${error.message}` };
    }
    if (resolved.binding.workId !== workId) {
      return { ok: false, reason: "字幕绑定归属其他作品。" };
    }
    if (resolved.artifact.head_revision_id !== ref.revisionId) {
      return { ok: false, reason: "引用的不是最新头版字幕。" };
    }
    const group = state.groups.find(g => g.id === resolved.binding.groupId);
    const item = group?.items.find(i => i.id === resolved.binding.itemId);
    if (!group || !item || item.role !== "subtitle" || !sameContentSource(item.draft, resolved.subject as ContentSource)) {
      return { ok: false, reason: "引用的字幕不是该审阅项的当前草稿。" };
    }
    if (!sameContentSource(item.approved, resolved.subject as ContentSource) || !item.confirmationId) {
      return { ok: false, reason: "当前最新版字幕尚未认可。" };
    }
    const confirmed = timingQuery.get(
      item.confirmationId,
      scope.ownerId,
      scope.conversationId,
      workId,
      resolved.binding.groupId,
      resolved.binding.itemId,
      canonicalJson(resolved.subject),
    ) as { source_kind: string; source_seq: number | null } | undefined;
    if (!confirmed || confirmed.source_kind !== "user_message" || typeof confirmed.source_seq !== "number" || confirmed.source_seq <= waitMessageSeq) {
      return { ok: false, reason: "字幕认可记录不晚于本轮字幕确认要求。" };
    }
    if (!activeAudioBlobs.has(resolved.sourceBlob)) {
      return { ok: false, reason: "字幕音源不是本次最终渲染实际采用的声音。" };
    }
  }

  // 同作品所有字幕审阅项均须为最新头版且草稿与认可一致，复用 resolvedSubtitle 核实真实认可行。
  for (const group of state.groups) {
    for (const item of group.items) {
      if (item.role !== "subtitle") continue;
      if (!item.draft || !item.approved || !sameContentSource(item.draft, item.approved) || !item.confirmationId) {
        return { ok: false, reason: "同一作品仍有其他待审或未认可的字幕。" };
      }
      if (item.draft.kind !== "artifact_revision") {
        return { ok: false, reason: "同一作品存在无效字幕审阅项。" };
      }
      try {
        const checked = resolvedSubtitle(db, scope, workId, {
          track: { artifactId: item.draft.artifactId, revisionId: item.draft.revisionId },
          mode: params.subtitles.mode,
        });
        if (checked.artifact.head_revision_id !== item.draft.revisionId) {
          return { ok: false, reason: "同一作品存在未认可最新头版的字幕。" };
        }
      } catch (error) {
        if (!(error instanceof AgentError)) throw error;
        return { ok: false, reason: `同一作品仍有待审或失效字幕：${error.message}` };
      }
    }
  }

  return { ok: true };
}

export type WorkSourceSubtitleStatus =
  | {
      status: "approved";
      trackRef: RevisionRef;
      revisionNumber: number;
      cueCount: number;
      cues: SubtitleTrack["cues"];
      words: SpeechBoundary[];
      manualEdited: boolean;
    }
  | {
      status: "draft_pending_approval";
      trackRef: RevisionRef;
      revisionNumber: number;
      cueCount: number;
      cues: SubtitleTrack["cues"];
      manualEdited: boolean;
    }
  | { status: "none" };

/**
 * 仅在当前用户、当前会话、当前作品内只读查找绑定到指定音源 blob 的字幕审阅项状态：
 * - 优先返回已认可的最新头版（经 resolvedSubtitle 核实真实认可行，绝不改动已校对轨）；
 * - 若无已认可版但存在待审草稿（含用户手改稿），如实标明 draft_pending_approval；
 * - 绝不跨作品/跨会话猜测或绕过审阅门。
 */
export function findWorkSubtitleStatusForSourceBlob(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  sourceBlobId: string,
): WorkSourceSubtitleStatus {
  const work = getWorkRow(db, scope.ownerId, workId);
  if (!work || work.conversation_id !== scope.conversationId) return { status: "none" };
  const state = parseCreationState(work);

  let pendingDraft: Extract<WorkSourceSubtitleStatus, { status: "draft_pending_approval" }> | null = null;
  for (const group of state.groups) {
    for (const item of group.items) {
      if (item.role !== "subtitle") continue;
      // 1) 优先核对当前草稿与认可一致的已认可字幕项
      if (
        item.approved?.kind === "artifact_revision"
        && item.draft?.kind === "artifact_revision"
        && sameContentSource(item.approved, item.draft)
      ) {
        const ref: RevisionRef = { artifactId: item.approved.artifactId, revisionId: item.approved.revisionId };
        try {
          const resolved = resolvedSubtitle(db, scope, workId, { track: ref, mode: "burn_in" });
          if (resolved.sourceBlob === sourceBlobId && resolved.artifact.head_revision_id === ref.revisionId) {
            const rev = getRevisionRow(db, ref.artifactId, ref.revisionId)!;
            const mediaContent = subtitleMedia(db, scope, resolved.track.source).content;
            const words = resolved.track.words?.length
              ? resolved.track.words
              : (mediaContent.dub?.boundaries ?? []);
            return {
              status: "approved",
              trackRef: ref,
              revisionNumber: rev.revision_number,
              cueCount: resolved.track.cues.length,
              cues: resolved.track.cues,
              words,
              manualEdited: isManualSubtitleRevision(db, rev),
            };
          }
        } catch (error) {
          if (!(error instanceof AgentError)) throw error;
        }
      }
      // 2) 记录同音源未认可草稿（保留人工手改标记）
      if (!pendingDraft && item.draft?.kind === "artifact_revision") {
        const ref: RevisionRef = { artifactId: item.draft.artifactId, revisionId: item.draft.revisionId };
        try {
          const { artifact, row, content } = scopedRevision(db, scope, ref);
          if (artifact.work_id === workId && content.format === "subtitles") {
            const media = subtitleMedia(db, scope, content.source);
            if (media.content.blobId === sourceBlobId) {
              pendingDraft = {
                status: "draft_pending_approval",
                trackRef: ref,
                revisionNumber: row.revision_number,
                cueCount: content.cues.length,
                cues: content.cues,
                manualEdited: isManualSubtitleRevision(db, row),
              };
            }
          }
        } catch (error) {
          if (!(error instanceof AgentError)) throw error;
        }
      }
    }
  }
  return pendingDraft ?? { status: "none" };
}

export function renderedCues(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  parameters: Pick<CutParameters, "assembly" | "segments" | "subtitles"> & { narrationInputSlot?: number; narration?: { inputSlot: number; timelineStartMs: number } },
  slots: ReadonlyMap<number, string>,
  options?: ResolvedSubtitleOptions,
) {
  if (!parameters.subtitles)
    throw new AgentError("NOT_FOUND", "这版成片没有字幕轨。");
  const { track, otherTracks = [] } = parameters.subtitles;
  const tracks = [track, ...otherTracks].map(ref =>
    resolvedSubtitle(db, scope, workId, { track: ref, mode: parameters.subtitles!.mode }, options),
  );
  const cues = tracks.flatMap(({ track, sourceBlob }, i) => {
    const words = track.words?.length
      ? track.words
      : (subtitleMedia(db, scope, track.source).content.dub?.boundaries ?? []);
    return projectCues(track.cues, sourceBlob, parameters, slots, words)
      .map(cue => ({ ...cue, id: `${i}-${cue.id}` }));
  }).sort((a, b) => a.startMs - b.startMs);
  validateCues(cues, parameters.segments.reduce((sum, s) => sum + s.durationMs, 0));
  return { style: tracks[0]!.track.stylePreset, layout: parameters.subtitles.layout, cues };
}

/** 本地离线识音缓存版本；识音脚本解码或局部复查策略变更时统一递增，供所有识音缓存方共享。 */
export const ASR_CACHE_VERSION = "words-vad-v7";

/** 构建统一的本地识音缓存键（涵盖源摘要、音轨、模型/版本/语种配置、音频前导偏移与脚本版本）。 */
export function asrCacheKey(
  blobDigest: string,
  audioLeadMs: number | undefined,
  version = ASR_CACHE_VERSION,
): string {
  return digestOf([
    blobDigest,
    "a:0",
    process.env.FRAME_ASR_MODEL_ID ?? "Systran/faster-whisper-base",
    process.env.FRAME_ASR_MODEL_REVISION ?? "default",
    process.env.FRAME_ASR_LANGUAGE ?? "auto",
    audioLeadMs,
    version,
  ]);
}

export async function transcribeSource(file: string, signal?: AbortSignal, progress?: (ms: number) => void, audioLeadMs = 0): Promise<SpeechTiming> {
  const home = process.env.FRAME_ASR_HOME ?? "/opt/frame-asr";
  if (activeAsrCount >= 1)
    throw new AgentError(
      "QUEUE_FULL",
      "当前已有语音识别任务正在进行，请稍候再试。",
    );
  activeAsrCount += 1;
  let stdout: string;
  try {
    const transcription = runAsr(
      join(home, "bin", "python"),
      ["-I", join(home, "transcribe.py"), join(home, "model"), file],
      { signal, timeout: 15 * 60_000, maxBuffer: 20 * 1024 * 1024 },
    );
    if (progress) {
      let lines = "";
      transcription.child.stderr!.on("data", (chunk: Buffer) => {
        const records = (lines + chunk.toString()).split("\n");
        lines = records.pop()!;
        for (const line of records) if (/^processed=\d+$/.test(line)) progress(Number(line.slice(10)));
      });
    }
    ({ stdout } = await transcription);
  } catch (error) {
    const e = error as ExecFileException;
    if (e.code === "ENOENT")
      throw new AgentError("CAPABILITY_UNAVAILABLE", "本地识音模型尚未安装。");
    // 客户端断开或请求被停止：子进程已被 signal 结束，原样上抛，不当作识音故障。
    if (signal?.aborted) throw error;
    // 进程被信号结束时 code 为 null、signal 是信号名。OOM Killer 用 SIGKILL；超时由 Node 自己发信号结束，killed 为真。
    if (e.signal === "SIGKILL")
      throw new AgentError(
        "TEMPORARILY_UNAVAILABLE",
        "本地语音识别未完成：识音进程被系统强制中止，通常是服务内存不足，请稍后重试。",
      );
    if (typeof e.code === "number" || e.code === "ETIMEDOUT")
      throw new AgentError(
        "TEMPORARILY_UNAVAILABLE",
        "本地语音识别未完成。识别进程退出：" + String(e.code),
      );
    if (typeof e.signal === "string")
      throw new AgentError(
        "TEMPORARILY_UNAVAILABLE",
        `本地语音识别未完成。识别进程${e.killed ? "超过 15 分钟上限被结束" : `异常中止（${e.signal}）`}。`,
      );
    throw error;
  } finally {
    activeAsrCount -= 1;
  }
  const timing: SpeechTiming = JSON.parse(stdout);
  if (
    !Array.isArray(timing.words) ||
    !Array.isArray(timing.starts) ||
    !Array.isArray(timing.ends) ||
    (timing.uncertainMs !== undefined && (!Array.isArray(timing.uncertainMs) || !timing.uncertainMs.every(Number.isInteger))) ||
    !timing.words.every(
      (w) =>
        typeof w.text === "string" &&
        Number.isInteger(w.offsetMs) &&
        Number.isInteger(w.durationMs),
    )
  )
    throw new Error("本地转录器返回了不完整的词边界。");
  return alignSpeechToPicture(timing, audioLeadMs);
}

// 识音从第一份 PCM 样本计时，原片剪点从第一帧画面计时。保留前导音频中跨过画面起点的词尾。
export function alignSpeechToPicture(timing: SpeechTiming, audioLeadMs: number): SpeechTiming {
  if (!audioLeadMs) return timing;
  const edge = (ms: number) => Math.max(0, ms - audioLeadMs);
  return {
    words: timing.words.flatMap(word => {
      const offsetMs = edge(word.offsetMs), durationMs = edge(word.offsetMs + word.durationMs) - offsetMs;
      return durationMs > 0 ? [{ text: word.text, offsetMs, durationMs }] : [];
    }),
    starts: timing.starts.map(edge), ends: timing.ends.map(edge),
    ...(timing.uncertainMs ? { uncertainMs: timing.uncertainMs.map(edge) } : {}),
  };
}

// 仅短上传配音单句字幕在真实 ASR 可靠匹配时套用用户指定原文，保留真实 ASR 全跨度时码。
const SHORT_AUDIO_REFERENCE_MAX_MS = 5200;
const SHORT_AUDIO_REFERENCE_MAX_CHARS = 66;
const SHORT_AUDIO_REFERENCE_MIN_SIMILARITY = 0.65;
const SHORT_AUDIO_REFERENCE_MIN_LENGTH_RATIO = 0.75;
const NUMERIC_TOKEN_RE = /(?:[+\-\u2212]|负)\s*\d+(?:\.\d+)?%?|负\s*[零〇一二两三四五六七八九十百千万亿]+|\d+(?:\.\d+)?%?|[零〇一二两三四五六七八九十百千万亿]+/gu;
const ZH_PLAIN_DIGITS = "零一二三四五六七八九";
const NEGATION_MARKER_RE = /(?:[不没别勿非未无否禁]|(?<![a-z])(?:no|not|never|cannot)(?![a-z])|(?<![a-z])[a-z]+n't(?![a-z]))/gu;

function canonicalizeNumbersAndExtract(text: string): { canonical: string; numbers: string[] } {
  const numbers: string[] = [];
  // 保留明确正负号/负字与百分比，仅将纯逐字中文数字（不含十百千万亿）映射为阿拉伯数字，绝不推测换算口语单位。
  const canonical = text.normalize("NFKC").toLowerCase().replace(NUMERIC_TOKEN_RE, (raw) => {
    const compact = raw.replace(/\s+/g, "");
    let sign = "";
    let body = compact;
    if (body.startsWith("+")) {
      sign = "+";
      body = body.slice(1);
    } else if (body.startsWith("-") || body.startsWith("\u2212") || body.startsWith("负")) {
      sign = "-";
      body = body.slice(1);
    }
    const normalizedBody = /^[零〇一二两三四五六七八九]+$/u.test(body)
      ? Array.from(body.replace(/〇/g, "零").replace(/两/g, "二"), (c) => String(ZH_PLAIN_DIGITS.indexOf(c))).join("")
      : body;
    const token = `${sign}${normalizedBody}`;
    numbers.push(token);
    return token;
  });
  return { canonical, numbers };
}

function editDistance(a: readonly string[], b: readonly string[]): number {
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ai = a[i - 1]!;
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (ai === b[j - 1] ? 0 : 1));
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length]!;
}

function isSingleSentenceSubtitleReference(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > SHORT_AUDIO_REFERENCE_MAX_CHARS || /[\r\n]/.test(trimmed)) {
    return false;
  }
  const body = trimmed.replace(/[。！？.!?…]+[”’"'」』》）)]*\s*$/u, "");
  if (!body || /[。！？!?]/u.test(body)) {
    return false;
  }
  const withoutAbbrev = body.replace(/\b(?:Mr|Ms|Mrs|Dr)\./gi, "");
  if (/(?<!\d)\.(?!\d)\s+\p{L}/u.test(withoutAbbrev)) {
    return false;
  }
  return normalizeSubtitleText(trimmed).length > 0;
}

function matchesShortAudioSubtitleReference(asrText: string, reference: string): boolean {
  const asr = canonicalizeNumbersAndExtract(asrText);
  const ref = canonicalizeNumbersAndExtract(reference);
  // 数字事实必须一致，防止把 19/99、三点/五点、30%/20% 等错配成另一事实。
  if (asr.numbers.length !== ref.numbers.length || asr.numbers.some((value, index) => value !== ref.numbers[index])) {
    return false;
  }
  const asrNegations = asr.canonical.match(NEGATION_MARKER_RE) ?? [];
  const refNegations = ref.canonical.match(NEGATION_MARKER_RE) ?? [];
  if (
    asrNegations.length !== refNegations.length ||
    asrNegations.some((value, index) => value !== refNegations[index])
  ) {
    return false;
  }
  const asrNorm = normalizeSubtitleText(asr.canonical);
  const refNorm = normalizeSubtitleText(ref.canonical);
  const asrChars = Array.from(asrNorm);
  const refChars = Array.from(refNorm);
  const maxLen = Math.max(asrChars.length, refChars.length);
  const minLen = Math.min(asrChars.length, refChars.length);
  if (minLen === 0 || minLen / maxLen < SHORT_AUDIO_REFERENCE_MIN_LENGTH_RATIO) {
    return false;
  }
  if (maxLen <= 3) {
    return asrNorm === refNorm;
  }
  const similarity = 1 - editDistance(asrChars, refChars) / maxLen;
  return similarity >= SHORT_AUDIO_REFERENCE_MIN_SIMILARITY;
}

/**
 * 仅用于短上传音频（<= 5.2s、无 TTS 词边界）：在真实 ASR 产物与用户指定单句可靠匹配时，
 * 以正常 ASR 首末 cues 全跨度合并为 1 条并保留用户原文标点，绕开错字/逗号停顿下 originalWords 丢字或跨句。
 */
export function applyShortAudioSubtitleReference(
  cues: SubtitleCues,
  durationMs: number,
  subtitleReference?: string,
): SubtitleCues {
  const reference = subtitleReference?.trim();
  if (!reference || durationMs <= 0 || durationMs > SHORT_AUDIO_REFERENCE_MAX_MS) {
    return cues;
  }
  if (!cues.length || !isSingleSentenceSubtitleReference(reference)) {
    return cues;
  }
  const first = cues[0]!;
  const last = cues.at(-1)!;
  if (last.endMs <= first.startMs || last.endMs > durationMs) {
    return cues;
  }
  const asrText = cues.map((cue) => cue.text).join(" ");
  if (!matchesShortAudioSubtitleReference(asrText, reference)) {
    return cues;
  }
  const merged: SubtitleCues = [
    {
      id: "cue-1",
      startMs: first.startMs,
      endMs: last.endMs,
      text: reference,
    },
  ];
  validateCues(merged, durationMs);
  return merged;
}

function isUploadedAudioRevision(
  db: AgentDatabase,
  revisionId: string,
  content: MediaContent,
): boolean {
  if (!content.mimeType.startsWith("audio/") || content.dub) {
    return false;
  }
  const originKind = db
    .prepare("SELECT origin_kind FROM artifact_revisions WHERE id=?")
    .pluck()
    .get(revisionId);
  return originKind === "user_upload" || (originKind === "library_import" && Boolean(content.upload));
}

interface VerifiedPaidSpeechSource {
  frozenScript: string;
  runId: string;
  standaloneFinal: boolean;
  title: string;
  inputSources: ContentSource[];
  reviewInputs: CreationBinding["reviewInputs"];
  purpose: CreationBinding["purpose"];
}

function extractFrozenSpeechScript(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  op: Extract<OperationSpec, { kind: "speech" }>,
): string | null {
  if (op.inputs.length !== 1) return null;
  const input = op.inputs[0]!;
  if (input.kind === "text") {
    const trimmed = input.text.trim();
    return trimmed || null;
  }
  if (input.kind === "artifact_revision") {
    const refArtifact = getArtifactRow(db, scope.ownerId, input.artifactId);
    if (!refArtifact || refArtifact.conversation_id !== scope.conversationId) {
      return null;
    }
    if (refArtifact.work_id !== null && refArtifact.work_id !== workId) {
      return null;
    }
    const refRow = getRevisionRow(db, input.artifactId, input.revisionId);
    if (!refRow || refRow.digest !== input.digest) {
      return null;
    }
    const content = rowToArtifactRevision(refRow).content;
    if (content.format !== "markdown") return null;
    const trimmed = speechText(content).trim();
    return trimmed || null;
  }
  return null;
}

/**
 * 仅当目标音频严格绑定到本用户、本会话、本作品中真实成功的付费 speech 操作的确切 revision 与 blob 时，
 * 从原付费快照读取冻结旁白稿；绝不改写 dub、不凭时长猜测、不跨作品/上传/草稿串用。
 */
function resolveVerifiedPaidSpeechSource(
  db: AgentDatabase,
  scope: Scope,
  work: WorkRow,
  media: {
    artifact: ArtifactRow;
    row: ArtifactRevisionRow;
    content: MediaContent;
    duration: number;
  },
): VerifiedPaidSpeechSource | null {
  if (
    !media.content.mimeType.startsWith("audio/") ||
    media.content.dub?.boundaries.length ||
    media.content.upload
  ) {
    return null;
  }
  const originKind = db
    .prepare("SELECT origin_kind FROM artifact_revisions WHERE id=?")
    .pluck()
    .get(media.row.id);
  if (
    media.artifact.owner_id !== scope.ownerId ||
    media.artifact.conversation_id !== scope.conversationId ||
    media.artifact.work_id !== work.id ||
    originKind !== "production_output" ||
    !media.row.run_id
  ) {
    return null;
  }
  const run = db
    .prepare(
      "SELECT * FROM production_runs WHERE id=? AND owner_id=? AND conversation_id=? AND work_id=? AND proposal_id IS NOT NULL",
    )
    .get(media.row.run_id, scope.ownerId, scope.conversationId, work.id) as
    | RunRow
    | undefined;
  if (!run) return null;
  const matchedOps = db
    .prepare(
      "SELECT id, spec_json FROM production_operations WHERE run_id=? AND state='succeeded' AND output_revision_id=? AND output_blob_id=?",
    )
    .all(run.id, media.row.id, media.content.blobId) as Array<{
    id: string;
    spec_json: string;
  }>;
  if (matchedOps.length !== 1) return null;
  const opRow = matchedOps[0]!;
  const opSpec = JSON.parse(opRow.spec_json) as OperationSpec;
  if (opSpec.kind !== "speech") return null;
  const snapshot = snapshotFor(db, run);
  if (snapshot.kind !== "paid" || snapshot.spec.workId !== work.id) {
    return null;
  }
  const frozenOp = snapshot.spec.operations.find(
    (item): item is Extract<OperationSpec, { kind: "speech" }> =>
      item.operationId === opRow.id && item.kind === "speech",
  );
  if (!frozenOp) return null;
  const rawScript = extractFrozenSpeechScript(db, scope, work.id, frozenOp);
  if (!rawScript) return null;
  const frozenScript = reviewedNarration(db, work, rawScript);
  const inputSources: ContentSource[] = [];
  const seen = new Set<string>();
  for (const inp of frozenOp.inputs) {
    if (inp.kind === "artifact_revision") {
      const key = `${inp.artifactId}:${inp.revisionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      inputSources.push({
        kind: "artifact_revision",
        artifactId: inp.artifactId,
        revisionId: inp.revisionId,
        digest: inp.digest,
      });
    }
  }
  return {
    frozenScript,
    runId: run.id,
    standaloneFinal: snapshot.spec.finalOutput.operationId === frozenOp.operationId,
    title: media.artifact.title,
    inputSources,
    reviewInputs: snapshot.spec.reviewInputs ?? [],
    purpose: snapshot.spec.purpose ?? "production",
  };
}

function restoreVerbatimInlineScript(
  messages: readonly MessageRow[],
  extracted: string,
): string {
  const target = extracted.replace(/\r\n?/g, "\n");
  for (const msg of messages) {
    const raw = msg.text.replace(/\r\n?/g, "\n");
    if (raw.includes(target)) return target;
    let nfkc = "";
    const rawStarts: number[] = [];
    const rawEnds: number[] = [];
    for (let i = 0; i < raw.length; ) {
      const cp = raw.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      const piece = raw.slice(i, i + step).normalize("NFKC");
      nfkc += piece;
      for (let k = 0; k < piece.length; k++) {
        rawStarts.push(i);
        rawEnds.push(i + step);
      }
      i += step;
    }
    const pos = nfkc.indexOf(target);
    if (pos >= 0 && pos + target.length <= rawEnds.length) {
      const restored = raw.slice(rawStarts[pos]!, rawEnds[pos + target.length - 1]!).trim();
      if (restored.normalize("NFKC") === target.normalize("NFKC")) {
        return restored;
      }
    }
  }
  return extracted;
}

function parseStoredJsonSafe(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * 复用既有权威回合消息/作品边界检查、本轮冻结指令事实（requiresSubtitles / subtitleGoal）与唯一 inline-script 提取：
 * - 允许合法目标作品复用先前在别的作品用过的共享上传（work_id=null），私有来源（含旧 run 归属）严格不可跨作；
 * - 支持同轮附带音频（含配音+主题乐）及前序上传后本轮空附件委托（uploads_json=[]、refs=[]）；
 * - 绝不凭文件名赋权、绝不构造假句或重复词典解析正文；
 * - 严格禁止跨作品、多稿冲突、显式音频引用错配、排队未消费插话、自动接续、停手与损坏事实；
 * - 最终仅在真实 ASR 与新稿达到高置信逐句强锚点匹配时才校准（主题乐或弱匹配保守保留原 ASR）。
 */
function resolveVerifiedUploadedSpeechScript(
  db: AgentDatabase,
  scope: Scope,
  work: WorkRow,
  media: {
    artifact: ArtifactRow;
    row: ArtifactRevisionRow;
    content: MediaContent;
    duration: number;
  },
  request?: { id: string; actionSourceMessageId?: string },
): string | null {
  if (!request?.id) return null;
  if (
    !media.content.mimeType.startsWith("audio/") ||
    media.content.dub ||
    !media.content.upload ||
    media.duration <= 0
  ) {
    return null;
  }
  if (
    media.artifact.owner_id !== scope.ownerId ||
    media.artifact.conversation_id !== scope.conversationId
  ) {
    return null;
  }
  const sourceWorkBinding = verifyArtifactTargetWorkId(db, scope, media.artifact.id, media.row.id);
  if (hasCorruptOrConflictingWorkBinding(work.id, [sourceWorkBinding])) {
    return null;
  }
  const originKind = db
    .prepare("SELECT origin_kind FROM artifact_revisions WHERE id=?")
    .pluck()
    .get(media.row.id);
  if (originKind !== "user_upload") return null;

  const activeBlob = db
    .prepare(
      "SELECT 1 FROM production_blobs WHERE id=? AND owner_id=? AND conversation_id=? AND purged_at IS NULL",
    )
    .get(media.content.blobId, scope.ownerId, scope.conversationId);
  if (!activeBlob) return null;

  const turn = resolveAuthoritativeTurnUserMessages(db, scope, work.id, {
    requestId: request.id,
    ...(request.actionSourceMessageId ? { actionSourceMessageId: request.actionSourceMessageId } : {}),
  });
  if (
    !turn.ok ||
    turn.isContinuation ||
    !turn.request ||
    turn.request.state !== "running" ||
    turn.request.stop_requested !== 0 ||
    turn.request.delivery_closed !== 0 ||
    turn.messages.length === 0 ||
    turn.newerUnconsumed.length > 0
  ) {
    return null;
  }
  if (
    !request.actionSourceMessageId &&
    (turn.messages.length !== 1 || turn.messages[0]!.id !== turn.request.message_id)
  ) {
    return null;
  }

  const inputKey = `${media.artifact.id}:${media.row.id}`;
  const explicitAudioKeys = new Set<string>();
  const addTargetAudioKey = (rawTargetJson: string | null) => {
    if (!rawTargetJson) return;
    const target = parseStoredJsonSafe(rawTargetJson) as Partial<Target> | undefined;
    if (!target || typeof target.artifactId !== "string") return;
    const targetArt = getArtifactRow(db, scope.ownerId, target.artifactId);
    const revId = typeof target.revisionId === "string" ? target.revisionId : targetArt?.head_revision_id;
    if (!targetArt || targetArt.conversation_id !== scope.conversationId || !revId) return;
    const targetRev = getRevisionRow(db, target.artifactId, revId);
    if (!targetRev) return;
    const targetContent = rowToArtifactRevision(targetRev).content;
    if (targetContent.format === "media" && targetContent.mimeType.startsWith("audio/")) {
      explicitAudioKeys.add(`${target.artifactId}:${revId}`);
    }
  };
  addTargetAudioKey(turn.request.target_json);

  const referencedMarkdownNorms: string[] = [];
  let hasSubtitleRequest = false;

  for (const msg of turn.messages) {
    if (
      msg.kind !== "chat" ||
      msg.feedback_json !== null ||
      msg.review_confirmation_json !== null
    ) {
      return null;
    }

    const facts = readInstructionFacts(msg);
    if (!facts || facts.pureStatusInquiry) return null;
    if (hasExtendedInstructionFacts(facts) && (facts.explicitStopOrCancel || facts.watchOnly)) {
      return null;
    }
    if (turn.messages.length > 1 && msg.id === request.actionSourceMessageId && !facts.requiresSubtitles && facts.explicitInstructionChange) {
      return null;
    }
    if (facts.requiresSubtitles || facts.subtitleGoal === "positive") {
      hasSubtitleRequest = true;
    }

    addTargetAudioKey(msg.target_json);

    if (msg.uploads_json !== null) {
      const parsedUploads = parseStoredJsonSafe(msg.uploads_json);
      if (!Array.isArray(parsedUploads)) return null;
      for (const rawUpload of parsedUploads as Partial<UploadAttachment>[]) {
        const upArtId = rawUpload?.source?.artifactId;
        const upRevId = rawUpload?.source?.revisionId;
        const upBlobId = rawUpload?.blobId;
        const upMime = rawUpload?.mimeType;
        if (typeof upArtId !== "string" || typeof upRevId !== "string" || typeof upBlobId !== "string" || typeof upMime !== "string") {
          return null;
        }
        const upArt = getArtifactRow(db, scope.ownerId, upArtId);
        const upRev = upArt && upArt.conversation_id === scope.conversationId
          ? getRevisionRow(db, upArtId, upRevId)
          : undefined;
        if (!upArt || !upRev) return null;
        const upContent = rowToArtifactRevision(upRev).content;
        const isAudioUpload =
          upMime.startsWith("audio/") ||
          (upContent.format === "media" && upContent.mimeType.startsWith("audio/"));
        if (!isAudioUpload) continue;
        if (upContent.format !== "media" || upContent.blobId !== upBlobId || upContent.mimeType !== upMime) {
          return null;
        }
        explicitAudioKeys.add(`${upArtId}:${upRevId}`);
      }
    }

    const parsedRefs = parseStoredJsonSafe(msg.references_json);
    if (!parsedRefs || typeof parsedRefs !== "object" || Array.isArray(parsedRefs)) return null;
    const refArtifacts = (parsedRefs as Partial<MessageReferences>).artifacts;
    if (refArtifacts !== undefined && !Array.isArray(refArtifacts)) return null;
    for (const ref of refArtifacts ?? []) {
      if (!ref || typeof ref.artifactId !== "string" || typeof ref.revisionId !== "string") {
        return null;
      }
      const refArt = getArtifactRow(db, scope.ownerId, ref.artifactId);
      const refRev = refArt && refArt.conversation_id === scope.conversationId
        ? getRevisionRow(db, ref.artifactId, ref.revisionId)
        : undefined;
      if (!refArt || !refRev) continue;
      const refContent = rowToArtifactRevision(refRev).content;
      if (refContent.format === "media" && refContent.mimeType.startsWith("audio/")) {
        explicitAudioKeys.add(`${ref.artifactId}:${ref.revisionId}`);
      } else if (refContent.format === "markdown") {
        const refNorm = normalizeSubtitleText(speechText(refContent));
        if (refNorm) referencedMarkdownNorms.push(refNorm);
      } else if (
        refContent.format === "subtitles" &&
        (refContent.source.artifactId !== media.artifact.id ||
          refContent.source.revisionId !== media.row.id)
      ) {
        return null;
      }
    }
  }

  // 阶段 1B 零自然语言正则：调用 create_subtitles 本身即明确字幕操作，
  // 配合权威内嵌新稿提取、音频集合隔离与强锚点 ASR 核验即可防串稿，不再依赖已停用的文本 requiresSubtitles 正则。
  void hasSubtitleRequest;

  // 若本轮显式上传/引用了音频，则目标音频必须在其中（禁止显式引用硬冲突/错配旧源）；
  // 若本轮空附件（前序已上传配音+主题乐），目标音频已在上文核验为同会话同作品真实 user_upload，
  // 后续由强锚点逐句 ASR 校验区分真实配音与主题乐。
  if (explicitAudioKeys.size > 0 && !explicitAudioKeys.has(inputKey)) {
    return null;
  }

  const extractedScript = extractAuthoritativeTurnInlineScript(turn.messages.map((m) => m.text));
  if (!extractedScript) return null;
  const rawScript = restoreVerbatimInlineScript(turn.messages, extractedScript);

  const rawScriptNorm = normalizeSubtitleText(rawScript);
  if (!rawScriptNorm || referencedMarkdownNorms.some((norm) => norm !== rawScriptNorm)) {
    return null;
  }

  return reviewedNarration(db, work, rawScript);
}

function applySpeechCalibrationNotice(
  group: StoredReviewGroup,
  reviewNotice?: string,
): void {
  if (reviewNotice) {
    if (
      !group.nextIntent ||
      group.nextIntent.startsWith(SPEECH_CALIBRATION_NOTICE_PREFIX)
    ) {
      group.nextIntent = reviewNotice;
    }
  } else if (group.nextIntent?.startsWith(SPEECH_CALIBRATION_NOTICE_PREFIX)) {
    group.nextIntent = null;
  }
}

function workHasVoiceItemForSource(work: WorkRow, source: RevisionRef): boolean {
  const matches = (entry: ContentSource | null) =>
    entry?.kind === "artifact_revision" &&
    entry.artifactId === source.artifactId &&
    entry.revisionId === source.revisionId;
  return parseCreationState(work).groups.some((group) =>
    group.items.some(
      (item) =>
        item.role === "voice" &&
        (matches(item.draft) || matches(item.approved)),
    ),
  );
}

function findManualUnapprovedSubtitleForSource(
  db: AgentDatabase,
  scope: Scope,
  work: WorkRow,
  source: RevisionRef,
): SubtitleReceipt | null {
  for (const group of parseCreationState(work).groups) {
    if (!isVoiceSubtitleGroup(group)) continue;
    for (const item of group.items) {
      if (
        item.role !== "subtitle" ||
        item.approved !== null ||
        item.draft?.kind !== "artifact_revision"
      ) {
        continue;
      }
      const art = getArtifactRow(db, scope.ownerId, item.draft.artifactId);
      const rev = art
        ? getRevisionRow(db, item.draft.artifactId, item.draft.revisionId)
        : undefined;
      if (!art || !rev) continue;
      const parsed = rowToArtifactRevision(rev).content;
      if (
        parsed.format === "subtitles" &&
        parsed.source.artifactId === source.artifactId &&
        parsed.source.revisionId === source.revisionId &&
        isManualSubtitleRevision(db, rev)
      ) {
        return {
          artifact: { artifactId: art.id, revisionId: rev.id },
          revisionNumber: rev.revision_number,
          workId: work.id,
          cueCount: parsed.cues.length,
        };
      }
    }
  }
  return null;
}

/**
 * 重校同一已核实付费配音时，优先复用本作品已有未手改同源 local_asr 修订记录的真实词边界（track.words），
 * 避免重复启动本地 Whisper 识音；先读未认可草稿，其次仅只读已认可机器稿，绝不改动已认可项或用户手改稿。
 */
function findReusableAsrWordsForSource(
  db: AgentDatabase,
  scope: Scope,
  work: WorkRow,
  source: RevisionRef,
  durationMs: number,
): SpeechBoundary[] | null {
  let approvedFallbackWords: SpeechBoundary[] | null = null;
  for (const group of parseCreationState(work).groups) {
    if (!isVoiceSubtitleGroup(group)) continue;
    for (const item of group.items) {
      if (item.role !== "subtitle") continue;
      const candidates: Array<{ ref: ContentSource | null; unapproved: boolean }> = [
        { ref: item.draft, unapproved: item.approved === null },
        { ref: item.approved, unapproved: false },
      ];
      for (const candidate of candidates) {
        if (candidate.ref?.kind !== "artifact_revision") continue;
        const art = getArtifactRow(db, scope.ownerId, candidate.ref.artifactId);
        const rev = art
          ? getRevisionRow(db, candidate.ref.artifactId, candidate.ref.revisionId)
          : undefined;
        if (!art || !rev || isManualSubtitleRevision(db, rev)) continue;
        const parsed = rowToArtifactRevision(rev).content;
        if (
          parsed.format !== "subtitles" ||
          parsed.alignment !== "local_asr" ||
          parsed.source.artifactId !== source.artifactId ||
          parsed.source.revisionId !== source.revisionId ||
          !Array.isArray(parsed.words) ||
          parsed.words.length === 0
        ) {
          continue;
        }
        const valid = parsed.words.filter(
          (w) =>
            typeof w.text === "string" &&
            Number.isInteger(w.offsetMs) &&
            Number.isInteger(w.durationMs) &&
            w.durationMs > 0 &&
            w.offsetMs >= 0 &&
            w.offsetMs < durationMs,
        );
        if (!valid.length) continue;
        if (candidate.unapproved) return valid;
        approvedFallbackWords ??= valid;
      }
    }
  }
  return approvedFallbackWords;
}

async function alignMedia(
  file: string,
  content: MediaContent,
  duration: number,
  approvedText: string | undefined,
  signal?: AbortSignal,
  shortAudioReference?: string,
  paidSpeechScript?: string,
  reusableAsrWords?: SpeechBoundary[] | null,
  requireStrongAnchor = false,
): Promise<
  Pick<SubtitleTrack, "alignment" | "words" | "cues"> & {
    reviewNotice?: string;
  }
> {
  if (content.dub?.boundaries.length)
    return {
      alignment: "tts_word" as const,
      words: content.dub.boundaries,
      cues: speechCues(
        { words: content.dub.boundaries, starts: [], ends: [] },
        duration,
        approvedText ?? content.dub.text,
      ),
    };
  const calOptions = requireStrongAnchor ? { requireStrongAnchor: true } : undefined;
  if (paidSpeechScript && reusableAsrWords && reusableAsrWords.length > 0) {
    const timing: SpeechTiming = { words: reusableAsrWords, starts: [], ends: [] };
    const calibrated = calibratePaidSpeechSubtitles(timing, duration, paidSpeechScript, calOptions);
    return {
      alignment: "local_asr" as const,
      words: reusableAsrWords,
      cues: calibrated.cues,
      ...(calibrated.reviewNotice ? { reviewNotice: calibrated.reviewNotice } : {}),
    };
  }
  const video = content.mimeType.startsWith("video/") ? await probeVideoFile(file, undefined, signal) : null;
  if (video && !video.hasAudio) throw new AgentError("INVALID_INPUT", "这段视频没有可识别的声音轨。");
  const timing = await transcribeSource(file, signal, undefined, video?.audioLeadMs);
  if (paidSpeechScript) {
    const calibrated = calibratePaidSpeechSubtitles(timing, duration, paidSpeechScript, calOptions);
    return {
      alignment: "local_asr" as const,
      words: timing.words,
      cues: calibrated.cues,
      ...(calibrated.reviewNotice ? { reviewNotice: calibrated.reviewNotice } : {}),
    };
  }
  const rawCues = speechCues(timing, duration);
  return {
    alignment: "local_asr" as const,
    words: timing.words,
    cues: shortAudioReference
      ? applyShortAudioSubtitleReference(rawCues, duration, shortAudioReference)
      : rawCues,
  };
}

export function reviewedNarration(
  db: AgentDatabase,
  work: WorkRow | null,
  spoken: string,
): string {
  if (!work) return spoken;
  const normalize = (s: string) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  const normalized = normalize(spoken);
  for (const group of parseCreationState(work).groups)
    for (const item of group.items) {
      if (!item.approved || !["plan", "content", "voice"].includes(item.role))
        continue;
      const source = item.approved;
      let original: string | undefined;
      if (source.kind === "message_text") original = source.text;
      else {
        const revision = scopedRevision(
          db,
          { ownerId: work.owner_id, conversationId: work.conversation_id },
          source,
        );
        if (revision.content.format === "markdown")
          original = revision.content.narrationText ?? revision.content.text;
      }
      if (original && normalize(original) === normalized) return original;
    }
  return spoken;
}

function linkedTtsNarration(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  videoRef: RevisionRef,
  videoRow: { creation_binding_json: string | null; run_id: string | null },
  videoDurationMs: number,
): MediaContent | null {
  const candidateRefs: RevisionRef[] = [];
  const seen = new Set<string>();
  const addRef = (ref: RevisionRef) => {
    const key = `${ref.artifactId}:${ref.revisionId}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidateRefs.push({ artifactId: ref.artifactId, revisionId: ref.revisionId });
  };
  const binding = videoRow.creation_binding_json
    ? (JSON.parse(videoRow.creation_binding_json) as CreationBinding)
    : null;
  if (binding) {
    for (const source of binding.inputSources) {
      if (source.kind === "artifact_revision") addRef(source);
    }
  }
  const runId = videoRow.run_id ?? binding?.runId ?? null;
  if (runId) {
    // 运行冻结输入保存在 production_snapshots.spec_json；同轮产出的配音修订保存在 production_operations.output_revision_id。
    const snap = db
      .prepare(
        "SELECT s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id WHERE r.id = ? AND r.owner_id = ?",
      )
      .get(runId, scope.ownerId) as { spec_json: string } | undefined;
    if (snap) {
      const spec = JSON.parse(snap.spec_json) as {
        inputSources?: ContentSource[];
        inputRevisions?: RevisionRef[];
        operations?: { inputs?: { kind: string; artifactId?: string; revisionId?: string }[] }[];
      };
      for (const source of spec.inputSources ?? []) {
        if (source.kind === "artifact_revision") addRef(source);
      }
      for (const ref of spec.inputRevisions ?? []) addRef(ref);
      for (const op of spec.operations ?? []) {
        for (const input of op.inputs ?? []) {
          if (input.kind === "artifact_revision" && input.artifactId && input.revisionId) {
            addRef({ artifactId: input.artifactId, revisionId: input.revisionId });
          }
        }
      }
    }
    const produced = db
      .prepare(
        "SELECT ar.artifact_id, ar.id AS revision_id FROM production_operations o JOIN artifact_revisions ar ON ar.id = o.output_revision_id WHERE o.run_id = ? AND o.output_revision_id IS NOT NULL",
      )
      .all(runId) as { artifact_id: string; revision_id: string }[];
    for (const row of produced) {
      addRef({ artifactId: row.artifact_id, revisionId: row.revision_id });
    }
  }
  const ttsAudios: MediaContent[] = [];
  for (const ref of candidateRefs) {
    if (ref.artifactId === videoRef.artifactId && ref.revisionId === videoRef.revisionId) continue;
    const artifact = getArtifactRow(db, scope.ownerId, ref.artifactId);
    if (!artifact || artifact.conversation_id !== scope.conversationId) continue;
    if (artifact.work_id !== null && artifact.work_id !== workId) continue;
    const row = getRevisionRow(db, ref.artifactId, ref.revisionId);
    if (!row) continue;
    const content = rowToArtifactRevision(row).content;
    if (
      content.format === "media" &&
      content.mimeType.startsWith("audio/") &&
      content.durationMs !== null &&
      content.dub?.boundaries.length
    ) {
      ttsAudios.push(content);
    }
  }
  // 只有当该成片明确绑定了唯一一条带词边界的 TTS 配音，且配音时长不超过成片时长（含轻量容器尾差）时直接复用。
  if (ttsAudios.length !== 1) return null;
  const audio = ttsAudios[0]!;
  if (audio.durationMs! > videoDurationMs + 1500) return null;
  return audio;
}

function normalizeSubtitleText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function isSubtitleOnlyGroup(group: StoredReviewGroup): boolean {
  return group.title === "字幕" && group.items.every((item) => item.role === "subtitle");
}

function isVoiceSubtitleGroup(group: StoredReviewGroup): boolean {
  return (
    (group.title === "配音与字幕" || group.title === "字幕") &&
    group.items.every((item) => item.role === "voice" || item.role === "subtitle")
  );
}

function isManualSubtitleRevision(
  db: AgentDatabase,
  rev: { id: string; base_revision_id: string | null },
): boolean {
  return (
    rev.base_revision_id !== null &&
    db
      .prepare("SELECT origin_kind FROM artifact_revisions WHERE id=?")
      .pluck()
      .get(rev.id) === "delivered"
  );
}

function sameSubtitleTrack(
  existingContent: SubtitleTrack,
  source: RevisionRef,
  track: SubtitleTrack,
): boolean {
  if (
    existingContent.source.artifactId === source.artifactId &&
    existingContent.source.revisionId === source.revisionId
  ) {
    return true;
  }
  if (track.alignment !== "tts_word" || existingContent.alignment !== "tts_word") {
    return false;
  }
  const existingExact = existingContent.cues.map((c) => c.text).join("\n");
  const nextExact = track.cues.map((c) => c.text).join("\n");
  if (existingExact === nextExact) return true;
  const existingNorm = normalizeSubtitleText(existingContent.cues.map((c) => c.text).join(""));
  const nextNorm = normalizeSubtitleText(track.cues.map((c) => c.text).join(""));
  return existingNorm.length > 0 && existingNorm === nextNorm;
}

export interface TtsVoiceBindingInput {
  work: WorkRow;
  voice: {
    artifactId: string;
    revisionId: string;
    digest: string;
    title: string;
  };
  track: SubtitleTrack;
  requestId: string | null;
  runId: string;
  inputSources: ContentSource[];
  reviewInputs: CreationBinding["reviewInputs"];
  purpose: CreationBinding["purpose"];
  projectFields?: Pick<CreationBinding, "projectRevision" | "projectRevisions">;
}

// 单独配音最终产物与其原词自动字幕落入同一可审阅组（voice/subtitle，均不设 required，绝不假认可）。
// 仅复用未认可且未经手改的同文案自动字幕升版；已认可、手改或旧记录保持原样。
export function registerTtsVoiceAndSubtitle(
  db: AgentDatabase,
  now: string,
  scope: Scope,
  input: TtsVoiceBindingInput,
  reviewNotice?: string,
): SubtitleReceipt {
  const source: RevisionRef = {
    artifactId: input.voice.artifactId,
    revisionId: input.voice.revisionId,
  };
  const media = subtitleMedia(db, scope, source);
  validateCues(input.track.cues, media.duration);
  validateSubtitleCommand("SubtitleTrack", input.track);
  const voiceSource: ContentSource = {
    kind: "artifact_revision",
    artifactId: input.voice.artifactId,
    revisionId: input.voice.revisionId,
    digest: input.voice.digest,
  };
  const voiceLabel = input.voice.title.slice(0, 120);
  const subtitleTitle = `字幕 · ${input.voice.title}`.slice(0, 120);
  const state = parseCreationState(input.work);

  let targetGroup: StoredReviewGroup | undefined;
  let reusableSubItem: StoredReviewItem | undefined;
  let reusableSubArt: ArtifactRow | undefined;
  let reusableSubRev: ArtifactRevisionRow | undefined;
  let reusableVoiceItem: StoredReviewItem | undefined;

  for (const group of state.groups) {
    if (!isVoiceSubtitleGroup(group)) continue;
    for (const item of group.items) {
      if (item.role !== "subtitle" || item.approved !== null || item.draft?.kind !== "artifact_revision") continue;
      const art = getArtifactRow(db, scope.ownerId, item.draft.artifactId);
      const rev = art ? getRevisionRow(db, item.draft.artifactId, item.draft.revisionId) : undefined;
      if (!art || !rev) continue;
      const parsed = rowToArtifactRevision(rev).content;
      if (parsed.format !== "subtitles" || !sameSubtitleTrack(parsed, source, input.track)) continue;
      if (isManualSubtitleRevision(db, rev)) continue;
      // 若同组里指向原配音的 voice 事项已认可或标记为必选，不拆改原有配对，改为新增独立配对。
      const pairedVoice = group.items.find(
        (candidate) =>
          candidate.role === "voice" &&
          candidate.draft?.kind === "artifact_revision" &&
          candidate.draft.artifactId === parsed.source.artifactId,
      );
      if (pairedVoice && (pairedVoice.approved !== null || pairedVoice.required)) continue;
      targetGroup = group;
      reusableSubItem = item;
      reusableSubArt = art;
      reusableSubRev = rev;
      reusableVoiceItem = pairedVoice;
      break;
    }
    if (targetGroup) break;
  }

  let voiceItem: StoredReviewItem;
  let subtitleItem: StoredReviewItem;
  let createdGroup = false;

  if (targetGroup && reusableSubItem && reusableSubArt && reusableSubRev) {
    if (reusableVoiceItem) {
      reusableVoiceItem.label = voiceLabel;
      reusableVoiceItem.draft = voiceSource;
      voiceItem = reusableVoiceItem;
    } else {
      voiceItem = {
        id: newAgentId("item"),
        label: voiceLabel,
        role: "voice",
        required: false,
        draft: voiceSource,
        approved: null,
        confirmationId: null,
        approvedAt: null,
      };
      const subIndex = targetGroup.items.indexOf(reusableSubItem);
      targetGroup.items.splice(subIndex >= 0 ? subIndex : targetGroup.items.length, 0, voiceItem);
    }
    subtitleItem = reusableSubItem;
    targetGroup.revision += 1;
  } else {
    targetGroup = state.groups.find(
      (g) => g.title === "配音与字幕" && isVoiceSubtitleGroup(g),
    );
    if (!targetGroup) {
      targetGroup = {
        id: newAgentId("grp"),
        title: "配音与字幕",
        revision: 1,
        nextIntent: null,
        items: [],
      };
      state.groups.push(targetGroup);
      createdGroup = true;
    } else {
      targetGroup.revision += 1;
    }
    voiceItem = {
      id: newAgentId("item"),
      label: voiceLabel,
      role: "voice",
      required: false,
      draft: voiceSource,
      approved: null,
      confirmationId: null,
      approvedAt: null,
    };
    subtitleItem = {
      id: newAgentId("item"),
      label: subtitleTitle,
      role: "subtitle",
      required: false,
      draft: null,
      approved: null,
      confirmationId: null,
      approvedAt: null,
    };
    targetGroup.items.push(voiceItem, subtitleItem);
  }

  const voiceBinding: CreationBinding = {
    workId: input.work.id,
    groupId: targetGroup.id,
    itemId: voiceItem.id,
    inputSources: input.inputSources,
    reviewInputs: input.reviewInputs,
    purpose: input.purpose,
    runId: input.runId,
    ...(input.projectFields ?? {}),
  };
  validateSubtitleCommand("CreationBinding", voiceBinding);
  db.prepare(
    "UPDATE artifact_revisions SET creation_binding_json = ? WHERE id = ? AND creation_binding_json IS NULL",
  ).run(canonicalJson(voiceBinding), input.voice.revisionId);

  const subtitleBinding: CreationBinding = {
    workId: input.work.id,
    groupId: targetGroup.id,
    itemId: subtitleItem.id,
    inputSources: [voiceSource],
    reviewInputs: [],
    purpose: "draft",
    runId: input.runId,
  };
  validateSubtitleCommand("CreationBinding", subtitleBinding);

  let subtitleArtifactId: string;
  let subtitleRevision: ArtifactRevisionRow;

  if (reusableSubArt && reusableSubRev && !createdGroup) {
    subtitleArtifactId = reusableSubArt.id;
    subtitleRevision = insertRevision(
      db,
      now,
      reusableSubArt,
      reusableSubRev.id,
      { kind: "script", title: reusableSubArt.title, content: input.track },
      input.requestId,
      "tool_auxiliary",
      subtitleBinding,
      input.runId,
    );
  } else {
    subtitleArtifactId = newAgentId("art");
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'script',?,0,?,?,?)",
    ).run(
      subtitleArtifactId,
      scope.conversationId,
      scope.ownerId,
      subtitleTitle,
      input.work.id,
      nextSeq(db, "artifacts", scope.conversationId),
      now,
      now,
    );
    subtitleRevision = insertRevision(
      db,
      now,
      getArtifactRow(db, scope.ownerId, subtitleArtifactId)!,
      null,
      { kind: "script", title: subtitleTitle, content: input.track },
      input.requestId,
      "tool_auxiliary",
      subtitleBinding,
      input.runId,
    );
  }

  subtitleItem.draft = {
    kind: "artifact_revision",
    artifactId: subtitleArtifactId,
    revisionId: subtitleRevision.id,
    digest: subtitleRevision.digest,
  };
  applySpeechCalibrationNotice(targetGroup, reviewNotice);
  writeWorkState(db, now, input.work, state);
  insertEvent(db, now, {
    ...scope,
    kind: "artifact.delivered",
    entityId: subtitleArtifactId,
    entityVersion: subtitleRevision.revision_number,
    notification: "new_output",
  });
  return {
    artifact: { artifactId: subtitleArtifactId, revisionId: subtitleRevision.id },
    revisionNumber: subtitleRevision.revision_number,
    workId: input.work.id,
    cueCount: input.track.cues.length,
  };
}

export function registerSubtitle(
  db: AgentDatabase,
  now: string,
  scope: Scope,
  work: WorkRow | null,
  source: RevisionRef,
  track: SubtitleTrack,
  requestId: string | null,
  runId: string | null = null,
  reviewNotice?: string,
): SubtitleReceipt {
  const media = subtitleMedia(db, scope, source);
  validateCues(track.cues, media.duration);
  validateSubtitleCommand("SubtitleTrack", track);
  const title =
      `字幕 · ${scopedRevision(db, scope, source).artifact.title}`.slice(
        0,
        120,
      ),
    id = newAgentId("art");
  const state = work ? parseCreationState(work) : null;
  // 若该作品已有一条未认可的字幕审阅项，且来自同一媒体源或同为 TTS 词边界且文本一致，则升版复用而非产生重复字幕项。
  if (work && state) {
    let matchedGroup: StoredReviewGroup | undefined;
    let reusable: StoredReviewItem | undefined;
    for (const candidateGroup of state.groups) {
      if (!isVoiceSubtitleGroup(candidateGroup)) continue;
      const candidateItem = candidateGroup.items.find((item) => {
        if (item.role !== "subtitle" || item.approved !== null || item.draft?.kind !== "artifact_revision") return false;
        const art = getArtifactRow(db, scope.ownerId, item.draft.artifactId);
        const rev = art ? getRevisionRow(db, item.draft.artifactId, item.draft.revisionId) : undefined;
        if (!art || !rev) return false;
        const parsed = rowToArtifactRevision(rev).content;
        if (parsed.format !== "subtitles") return false;
        // 手改字幕仅在源媒体修订精确一致时保护复用，防止拼接了片头或多段的新播客整集错误复用单段配音未平移的旧字幕轨。
        if (
          isManualSubtitleRevision(db, rev) &&
          (parsed.source.artifactId !== source.artifactId ||
            parsed.source.revisionId !== source.revisionId)
        ) {
          return false;
        }
        return sameSubtitleTrack(parsed, source, track);
      });
      if (candidateItem) {
        matchedGroup = candidateGroup;
        reusable = candidateItem;
        break;
      }
    }
    if (matchedGroup && reusable && reusable.draft?.kind === "artifact_revision") {
      const existingArt = getArtifactRow(db, scope.ownerId, reusable.draft.artifactId)!;
      const existingRev = getRevisionRow(db, reusable.draft.artifactId, reusable.draft.revisionId)!;
      // 后续校对是用户的明确文字决定，新的识音请求不能把它换回机器稿。
      if (isManualSubtitleRevision(db, existingRev)) {
        const existingContent = rowToArtifactRevision(existingRev).content;
        return {
          artifact: { artifactId: existingArt.id, revisionId: existingRev.id },
          revisionNumber: existingRev.revision_number,
          workId: work.id,
          ...(existingContent.format === "subtitles" ? { cueCount: existingContent.cues.length } : {}),
        };
      }
      const reuseBinding: CreationBinding = {
        workId: work.id,
        groupId: matchedGroup.id,
        itemId: reusable.id,
        inputSources: [
          { kind: "artifact_revision", ...source, digest: media.row.digest },
        ],
        reviewInputs: [],
        purpose: "draft",
        ...(runId ? { runId } : {}),
      };
      const nextRev = insertRevision(
        db,
        now,
        existingArt,
        existingRev.id,
        { kind: "script", title: existingArt.title, content: track },
        requestId,
        "tool_auxiliary",
        reuseBinding,
        runId,
      );
      reusable.draft = {
        kind: "artifact_revision",
        artifactId: existingArt.id,
        revisionId: nextRev.id,
        digest: nextRev.digest,
      };
      applySpeechCalibrationNotice(matchedGroup, reviewNotice);
      writeWorkState(db, now, work, state);
      insertEvent(db, now, {
        ...scope,
        kind: "artifact.delivered",
        entityId: existingArt.id,
        entityVersion: nextRev.revision_number,
        notification: "new_output",
      });
      return {
        artifact: { artifactId: existingArt.id, revisionId: nextRev.id },
        revisionNumber: nextRev.revision_number,
        workId: work.id,
        cueCount: track.cues.length,
      };
    }
  }
  let binding: CreationBinding | null = null;
  if (work && state) {
    const group = {
      id: newAgentId("grp"),
      title: "字幕",
      revision: 1,
      nextIntent: null,
      items: [
        {
          id: newAgentId("item"),
          label: title,
          role: "subtitle" as const,
          required: false,
          draft: null,
          approved: null,
          confirmationId: null,
          approvedAt: null,
        },
      ],
    };
    const voiceHostGroup = state.groups.find(
      (g) =>
        isVoiceSubtitleGroup(g) &&
        g.items.some(
          (item) =>
            item.role === "voice" &&
            item.draft?.kind === "artifact_revision" &&
            item.draft.artifactId === source.artifactId &&
            item.draft.revisionId === source.revisionId,
        ),
    );
    const existing = voiceHostGroup ?? state.groups.find(isSubtitleOnlyGroup);
    if (existing) {
      existing.items.push(group.items[0]!);
      existing.revision++;
    } else state.groups.push(group);
    binding = {
      workId: work.id,
      groupId: existing?.id ?? group.id,
      itemId: group.items[0]!.id,
      inputSources: [
        { kind: "artifact_revision", ...source, digest: media.row.digest },
      ],
      reviewInputs: [],
      purpose: "draft",
      ...(runId ? { runId } : {}),
    };
  }
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'script',?,0,?,?,?)",
  ).run(
    id,
    scope.conversationId,
    scope.ownerId,
    title,
    work?.id ?? null,
    nextSeq(db, "artifacts", scope.conversationId),
    now,
    now,
  );
  const revision = insertRevision(
    db,
    now,
    getArtifactRow(db, scope.ownerId, id)!,
    null,
    { kind: "script", title, content: track },
    requestId,
    "tool_auxiliary",
    binding,
    runId,
  );
  if (work && state && binding) {
    const boundGroup = state.groups.find((g) => g.id === binding.groupId)!;
    const item = boundGroup.items.find((i) => i.id === binding.itemId)!;
    item.draft = {
      kind: "artifact_revision",
      artifactId: id,
      revisionId: revision.id,
      digest: revision.digest,
    };
    applySpeechCalibrationNotice(boundGroup, reviewNotice);
    writeWorkState(db, now, work, state);
  }
  insertEvent(db, now, {
    ...scope,
    kind: "artifact.delivered",
    entityId: id,
    entityVersion: revision.revision_number,
    notification: "new_output",
  });
  return {
    artifact: { artifactId: id, revisionId: revision.id },
    revisionNumber: revision.revision_number,
    workId: work?.id ?? null,
    cueCount: track.cues.length,
  };
}

/**
 * 仅从指定修订本身补齐缺失的 cueCount（兼容旧版 command_receipts 回执）；
 * 严禁猜数或跨修订读取，无法核实时保持缺省。
 */
export function hydrateSubtitleReceiptCueCount(
  db: AgentDatabase,
  scope: Scope,
  receipt: SubtitleReceipt,
): SubtitleReceipt {
  if (typeof receipt.cueCount === "number" && Number.isInteger(receipt.cueCount) && receipt.cueCount >= 0) {
    return receipt;
  }
  const art = getArtifactRow(db, scope.ownerId, receipt.artifact.artifactId);
  if (!art || art.conversation_id !== scope.conversationId) return receipt;
  const rev = getRevisionRow(db, receipt.artifact.artifactId, receipt.artifact.revisionId);
  if (!rev) return receipt;
  const content = rowToArtifactRevision(rev).content;
  if (content.format !== "subtitles") return receipt;
  return { ...receipt, cueCount: content.cues.length };
}

export interface SubtitleDeliveryStatus {
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  workId: string | null;
  /** 本次提交所指确切修订的真实字幕条数；绝不猜数、绝不跨修订读取。 */
  cueCount: number | null;
  alignment: "tts_word" | "local_asr" | null;
  source: RevisionRef | null;
  /** 本次直接沿用了用户已手改的未认可字幕稿。 */
  manualPreserved: boolean;
  /** 工作台当前最新头修订（捕获收尾前用户已保存 v2 等并发改动）。 */
  currentRevisionId: string;
  currentRevisionNumber: number;
  currentCueCount: number | null;
  supersededByNewerDraft: boolean;
  reviewState: "pending_review" | "approved" | "superseded_pending" | "superseded_approved" | "standalone";
  approvedRevisionNumber: number | null;
  /** 当前未认可且仍生效的配音字幕校对提示（不泄漏整份字幕正文）；已认可或用户手改清除后为 null。 */
  reviewNotice: string | null;
  /** 同作品内其他尚未认可的待审项数量（不含本字幕项）。 */
  otherPendingCount: number;
}

function hasSubtitleRevisionApproval(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  ref: RevisionRef,
): boolean {
  return Boolean(
    db.prepare(`
      SELECT 1 FROM work_review_confirmations
      WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
        AND action IN ('approve', 'approve_and_continue')
        AND json_extract(subject_json, '$.kind') = 'artifact_revision'
        AND json_extract(subject_json, '$.artifactId') = ?
        AND json_extract(subject_json, '$.revisionId') = ?
      LIMIT 1
    `).get(scope.ownerId, scope.conversationId, workId, ref.artifactId, ref.revisionId),
  );
}

/**
 * 基于数据库实时状态核对已提交字幕修订的真实条数、最新草稿版本与审阅状态；
 * 不读取、不返回任何字幕正文，不扩大回读授权。
 */
export function inspectSubtitleDeliveryStatus(
  db: AgentDatabase,
  scope: Scope,
  receipt: SubtitleReceipt,
): SubtitleDeliveryStatus {
  const art = getArtifactRow(db, scope.ownerId, receipt.artifact.artifactId);
  const scopedArt = art && art.conversation_id === scope.conversationId ? art : undefined;
  const committedRev = scopedArt
    ? getRevisionRow(db, receipt.artifact.artifactId, receipt.artifact.revisionId)
    : undefined;
  const committedContent = committedRev ? rowToArtifactRevision(committedRev).content : null;
  const committedTrack = committedContent?.format === "subtitles" ? committedContent : null;

  const committedCueCount = committedTrack
    ? committedTrack.cues.length
    : (typeof receipt.cueCount === "number" && Number.isInteger(receipt.cueCount) && receipt.cueCount >= 0
      ? receipt.cueCount
      : null);
  const committedRevisionNumber = committedRev?.revision_number ?? receipt.revisionNumber;
  const manualPreserved = committedRev ? isManualSubtitleRevision(db, committedRev) : false;

  const base: SubtitleDeliveryStatus = {
    artifactId: receipt.artifact.artifactId,
    revisionId: receipt.artifact.revisionId,
    revisionNumber: committedRevisionNumber,
    workId: receipt.workId,
    cueCount: committedCueCount,
    alignment: committedTrack?.alignment ?? null,
    source: committedTrack?.source ?? null,
    manualPreserved,
    currentRevisionId: receipt.artifact.revisionId,
    currentRevisionNumber: committedRevisionNumber,
    currentCueCount: committedCueCount,
    supersededByNewerDraft: false,
    reviewState: "standalone",
    approvedRevisionNumber: null,
    reviewNotice: null,
    otherPendingCount: 0,
  };

  if (!receipt.workId || !scopedArt) return base;
  const work = getWorkRow(db, scope.ownerId, receipt.workId);
  if (!work || work.conversation_id !== scope.conversationId) return base;
  const state = parseCreationState(work);
  const binding = committedRev?.creation_binding_json
    ? (JSON.parse(committedRev.creation_binding_json) as CreationBinding)
    : null;

  let boundGroup: StoredReviewGroup | undefined;
  let boundItem: StoredReviewItem | undefined;
  if (binding) {
    boundGroup = state.groups.find((g) => g.id === binding.groupId);
    boundItem = boundGroup?.items.find((i) => i.id === binding.itemId);
  }
  if (!boundItem) {
    for (const candidateGroup of state.groups) {
      const hit = candidateGroup.items.find((i) =>
        i.role === "subtitle" && (
          (i.draft?.kind === "artifact_revision" && i.draft.artifactId === receipt.artifact.artifactId)
          || (i.approved?.kind === "artifact_revision" && i.approved.artifactId === receipt.artifact.artifactId)
        ),
      );
      if (hit) {
        boundGroup = candidateGroup;
        boundItem = hit;
        break;
      }
    }
  }
  if (!boundGroup || !boundItem) return base;

  const otherPendingCount = state.groups
    .flatMap((g) => g.items)
    .filter((item) => item.id !== boundItem.id && item.draft !== null && !sameContentSource(item.approved, item.draft))
    .length;

  const liveDraftRef: RevisionRef | null =
    boundItem.draft?.kind === "artifact_revision" && boundItem.draft.artifactId === receipt.artifact.artifactId
      ? { artifactId: boundItem.draft.artifactId, revisionId: boundItem.draft.revisionId }
      : scopedArt.head_revision_id
        ? { artifactId: scopedArt.id, revisionId: scopedArt.head_revision_id }
        : null;

  let currentRevisionId = receipt.artifact.revisionId;
  let currentRevisionNumber = committedRevisionNumber;
  let currentCueCount = committedCueCount;
  let supersededByNewerDraft = false;

  if (liveDraftRef && liveDraftRef.revisionId !== receipt.artifact.revisionId) {
    const liveRev = getRevisionRow(db, liveDraftRef.artifactId, liveDraftRef.revisionId);
    const liveContent = liveRev ? rowToArtifactRevision(liveRev).content : null;
    if (liveRev && liveContent?.format === "subtitles") {
      currentRevisionId = liveRev.id;
      currentRevisionNumber = liveRev.revision_number;
      currentCueCount = liveContent.cues.length;
      supersededByNewerDraft = true;
    }
  }

  const liveTargetRef: RevisionRef = { artifactId: receipt.artifact.artifactId, revisionId: currentRevisionId };
  const liveApproved =
    (boundItem.draft !== null && sameContentSource(boundItem.approved, boundItem.draft))
    || hasSubtitleRevisionApproval(db, scope, work.id, liveTargetRef);

  let approvedRevisionNumber: number | null = null;
  if (boundItem.approved?.kind === "artifact_revision") {
    const approvedRev = getRevisionRow(db, boundItem.approved.artifactId, boundItem.approved.revisionId);
    approvedRevisionNumber = approvedRev?.revision_number ?? (liveApproved ? currentRevisionNumber : null);
  } else if (liveApproved) {
    approvedRevisionNumber = currentRevisionNumber;
  }

  const reviewState: SubtitleDeliveryStatus["reviewState"] = supersededByNewerDraft
    ? (liveApproved ? "superseded_approved" : "superseded_pending")
    : (liveApproved ? "approved" : "pending_review");

  const reviewNotice = !liveApproved && boundGroup.nextIntent?.startsWith(SPEECH_CALIBRATION_NOTICE_PREFIX)
    ? boundGroup.nextIntent
    : null;

  return {
    ...base,
    currentRevisionId,
    currentRevisionNumber,
    currentCueCount,
    supersededByNewerDraft,
    reviewState,
    approvedRevisionNumber,
    reviewNotice,
    otherPendingCount,
  };
}

/**
 * 基于数据库实时状态生成确定性字幕交付说明（普通单目标快收尾与原生配音接续共用）；
 * 严禁编造条数、暴露正文或提示不存在的按钮。
 * includeReviewNotice=false 供写入 Pi 历史消息使用，避免把可能含转写摘录的校对提示带入模型上下文。
 */
export function formatSubtitleDeliveryReply(
  status: SubtitleDeliveryStatus,
  options: { mode: "direct" | "continuation"; existingDraft?: boolean; includeReviewNotice?: boolean } = { mode: "direct" },
): string {
  const countText = (count: number | null) => (count !== null ? `，共 ${count} 条` : "");
  const includeNotice = options.includeReviewNotice !== false;
  const noticeLine = status.reviewNotice
    ? (includeNotice ? `\n${status.reviewNotice}` : "\n工作台附有配音字幕校对提示，请以工作台审阅为准。")
    : "";

  if (options.mode === "continuation") {
    const pendingClause = status.otherPendingCount > 0
      ? `本作品还有 ${status.otherPendingCount} 个其他待审项请先完成审阅，`
      : "如本作品还有其他待审项请先完成审阅，";
    if (status.reviewState === "superseded_approved") {
      return `配音已完成，工作台当前字幕已更新并认可为 v${status.currentRevisionNumber}${countText(status.currentCueCount)}（早先生成的 v${status.revisionNumber}${countText(status.cueCount)} 已被替代），无需重复认可。${pendingClause}全部确认且空闲后可点「用这版字幕继续制作」或在对话中明确要求出片。`;
    }
    if (status.reviewState === "superseded_pending") {
      return `配音已完成，工作台当前已是更新后的字幕草稿 v${status.currentRevisionNumber}${countText(status.currentCueCount)}（已替代刚生成的 v${status.revisionNumber}${countText(status.cueCount)}）。${noticeLine}请在工作台以 v${status.currentRevisionNumber} 为准按需点击「校对字幕」修改保存，再点击「认可 v${status.currentRevisionNumber}」；${pendingClause}处理中无需重复提交，全部确认且空闲后可点「用这版字幕继续制作」或在对话中明确要求出片。`;
    }
    if (status.reviewState === "approved") {
      return `配音已完成，同步字幕 v${status.currentRevisionNumber}${countText(status.currentCueCount)} 已在工作台认可，无需重复认可。${pendingClause}全部确认且空闲后可点「用这版字幕继续制作」或在对话中明确要求出片。`;
    }
    const headline = status.manualPreserved
      ? `配音已完成，已保留你校对过的字幕草稿 v${status.currentRevisionNumber}${countText(status.currentCueCount)}，未覆盖人工修改。`
      : options.existingDraft
        ? `配音已完成，同步字幕草稿 v${status.currentRevisionNumber}${countText(status.currentCueCount)} 已就绪。`
        : `配音已完成，已基于本次配音生成同步字幕草稿 v${status.currentRevisionNumber}${countText(status.currentCueCount)}。`;
    return `${headline}${noticeLine}请在工作台按需点击「校对字幕」修改保存，再点击「认可 v${status.currentRevisionNumber}」；${pendingClause}处理中无需重复提交，全部确认且空闲后可点「用这版字幕继续制作」或在对话中明确要求出片。`;
  }

  const extraPending = status.otherPendingCount > 0 ? `本作品另有 ${status.otherPendingCount} 项待审内容。` : "";
  if (status.reviewState === "superseded_approved") {
    return `工作台当前字幕已更新并认可为 v${status.currentRevisionNumber}${countText(status.currentCueCount)}（早先生成的 v${status.revisionNumber}${countText(status.cueCount)} 已被替代），无需重复认可。${extraPending}`;
  }
  if (status.reviewState === "superseded_pending") {
    return `工作台当前已是更新后的字幕草稿 v${status.currentRevisionNumber}${countText(status.currentCueCount)}（已替代刚生成的 v${status.revisionNumber}${countText(status.cueCount)}）。可在工作台以 v${status.currentRevisionNumber} 为准点击「校对字幕」并认可 v${status.currentRevisionNumber}。${extraPending}${noticeLine}`;
  }
  if (status.reviewState === "approved") {
    return `字幕 v${status.currentRevisionNumber}${countText(status.currentCueCount)} 已在工作台认可，无需重复认可。${extraPending}`;
  }
  if (status.reviewState === "standalone") {
    return `字幕 v${status.currentRevisionNumber} 已生成${countText(status.currentCueCount)}。可在工作台校对。`;
  }
  if (status.manualPreserved) {
    return `已保留你校对过的字幕草稿 v${status.currentRevisionNumber}${countText(status.currentCueCount)}，未覆盖人工修改。可在工作台继续点击「校对字幕」或认可 v${status.currentRevisionNumber}。${extraPending}${noticeLine}`;
  }
  return `字幕 v${status.currentRevisionNumber} 已生成${countText(status.currentCueCount)}。可在工作台点击「校对字幕」校对并认可 v${status.currentRevisionNumber}。${extraPending}${noticeLine}`;
}

export async function createSubtitle(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  clock: AgentClock,
  ownerId: string,
  workId: string,
  input: CreateSubtitleTrack,
  request?: {
    id: string;
    check: () => void;
    subtitleReference?: string;
    actionSourceMessageId?: string;
  },
  signal?: AbortSignal,
) {
  validateSubtitleCommand("CreateSubtitleTrack", input);
  const work = getWorkRow(db, ownerId, workId);
  if (!work) throw new AgentError("NOT_FOUND", "没有找到这件作品。");
  const scope = { ownerId, conversationId: work.conversation_id },
    key = {
      ownerId,
      operation: "createSubtitleTrack",
      targetId: workId,
      commandId: input.commandId,
    };
  const subtitleReference = request?.subtitleReference?.trim() || undefined;
  const commandBody = request
    ? {
        source: input.source,
        stylePreset: input.stylePreset,
        ...(subtitleReference !== undefined ? { subtitleReference } : {}),
      }
    : input;
  const prior = checkCommandReceipt<SubtitleReceipt>(db, key, commandBody);
  if (prior.kind === "replay") return hydrateSubtitleReceiptCueCount(db, scope, prior.receipt);
  const current = () => {
    requireActiveConversation(db, ownerId, work.conversation_id);
    const live = requireWork(db, ownerId, work.conversation_id, workId);
    if (live.revision !== input.expectedRevision)
      throw new AgentError(
        "STALE_REVISION",
        "作品已有新版本，请刷新后再生成字幕。",
      );
    return live;
  };
  current();
  const media = subtitleMedia(db, scope, input.source);
  if (media.artifact.work_id !== null && media.artifact.work_id !== workId) {
    throw new AgentError("TARGET_SCOPE_MISMATCH", "源媒体归属于其他作品，不能跨作品生成或挂载字幕。");
  }
  const blob = blobs.get(ownerId, media.content.blobId);
  blobs.verify(blob);
  const inheritedTts =
    media.content.mimeType.startsWith("video/") && !media.content.dub?.boundaries.length
      ? linkedTtsNarration(db, scope, workId, input.source, media.row, media.duration)
      : null;
  const alignmentMedia = inheritedTts ?? media.content;
  const eligibleShortAudioReference =
    subtitleReference !== undefined &&
    media.duration > 0 &&
    media.duration <= SHORT_AUDIO_REFERENCE_MAX_MS &&
    isUploadedAudioRevision(db, media.row.id, media.content)
      ? subtitleReference
      : undefined;
  const verifiedPaidSpeech =
    !alignmentMedia.dub?.boundaries.length && eligibleShortAudioReference === undefined
      ? resolveVerifiedPaidSpeechSource(db, scope, work, media)
      : null;
  const verifiedUploadedSpeechScript =
    !alignmentMedia.dub?.boundaries.length &&
    eligibleShortAudioReference === undefined &&
    verifiedPaidSpeech === null
      ? resolveVerifiedUploadedSpeechScript(db, scope, work, media, request)
      : null;
  const calibrationScript = verifiedPaidSpeech?.frozenScript ?? verifiedUploadedSpeechScript ?? undefined;
  const requireStrongAnchor = verifiedPaidSpeech === null && verifiedUploadedSpeechScript !== null;
  // 若该配音在本作品已有未认可的用户手工校对稿，直接保留人工改稿，不再重复跑 ASR 也不覆盖。
  if (calibrationScript && findManualUnapprovedSubtitleForSource(db, scope, work, input.source)) {
    return db.transaction(() => {
      const again = checkCommandReceipt<SubtitleReceipt>(db, key, commandBody);
      if (again.kind === "replay") return hydrateSubtitleReceiptCueCount(db, scope, again.receipt);
      request?.check();
      const liveWork = current();
      const existing = findManualUnapprovedSubtitleForSource(db, scope, liveWork, input.source);
      if (existing) {
        storeCommandReceipt(db, clock(), key, commandBody, existing);
        return existing;
      }
      throw new AgentError("STALE_REVISION", "作品已有新版本，请刷新后再生成字幕。");
    })();
  }
  const reusableAsrWords = calibrationScript
    ? findReusableAsrWordsForSource(db, scope, work, input.source, media.duration)
    : null;
  const timing = await alignMedia(
    blobs.filePath(blob.digest),
    alignmentMedia,
    media.duration,
    alignmentMedia.dub
      ? reviewedNarration(db, work, alignmentMedia.dub.text)
      : undefined,
    signal,
    eligibleShortAudioReference,
    calibrationScript,
    reusableAsrWords,
    requireStrongAnchor,
  );
  const { reviewNotice, ...trackTiming } = timing;
  const track: SubtitleTrack = {
    format: "subtitles",
    source: input.source,
    stylePreset: input.stylePreset,
    ...trackTiming,
  };
  return db.transaction(() => {
    const again = checkCommandReceipt<SubtitleReceipt>(db, key, commandBody);
    if (again.kind === "replay") return hydrateSubtitleReceiptCueCount(db, scope, again.receipt);
    request?.check();
    const liveWork = current();
    const now = clock();
    let receipt: SubtitleReceipt;
    if (verifiedPaidSpeech?.standaloneFinal) {
      const manualExisting = findManualUnapprovedSubtitleForSource(
        db,
        scope,
        liveWork,
        input.source,
      );
      if (manualExisting) {
        receipt = manualExisting;
      } else {
        const liveVoiceRow = getRevisionRow(
          db,
          input.source.artifactId,
          input.source.revisionId,
        );
        if (
          liveVoiceRow &&
          !liveVoiceRow.creation_binding_json &&
          !workHasVoiceItemForSource(liveWork, input.source)
        ) {
          // 非 Edge 单独付费配音产出时未建 voice 审阅项：沿用既有配音与字幕组能力直达审阅，不改写 dub、不假认可。
          receipt = registerTtsVoiceAndSubtitle(
            db,
            now,
            scope,
            {
              work: liveWork,
              voice: {
                artifactId: input.source.artifactId,
                revisionId: input.source.revisionId,
                digest: liveVoiceRow.digest,
                title: verifiedPaidSpeech.title,
              },
              track,
              requestId: request?.id ?? verifiedPaidSpeech.runId,
              runId: verifiedPaidSpeech.runId,
              inputSources: verifiedPaidSpeech.inputSources,
              reviewInputs: verifiedPaidSpeech.reviewInputs,
              purpose: verifiedPaidSpeech.purpose,
            },
            reviewNotice,
          );
        } else {
          receipt = registerSubtitle(
            db,
            now,
            scope,
            liveWork,
            input.source,
            track,
            request?.id ?? null,
            verifiedPaidSpeech.runId,
            reviewNotice,
          );
        }
      }
    } else {
      receipt = registerSubtitle(
        db,
        now,
        scope,
        liveWork,
        input.source,
        track,
        request?.id ?? null,
        verifiedPaidSpeech?.runId ?? null,
        reviewNotice,
      );
    }
    storeCommandReceipt(db, clock(), key, commandBody, receipt);
    return receipt;
  })();
}

export function editSubtitles(
  db: AgentDatabase,
  clock: AgentClock,
  artifact: ArtifactRow,
  input: SaveSubtitleRevision,
) {
  validateSubtitleCommand("SaveSubtitleRevision", input);
  const scope = {
    ownerId: artifact.owner_id,
    conversationId: artifact.conversation_id,
  };
  const key = {
    ownerId: scope.ownerId,
    operation: "saveSubtitleRevision",
    targetId: artifact.id,
    commandId: input.commandId,
  };
  return db.transaction(() => {
    const replay = checkCommandReceipt<SubtitleReceipt>(db, key, input);
    if (replay.kind === "replay") return hydrateSubtitleReceiptCueCount(db, scope, replay.receipt);
    // 在写事务内重读最新 artifact 头修订并校验活跃会话，避免跨并发编辑使用事务前过期快照破坏 CAS。
    const currentArtifact = getArtifactRow(db, scope.ownerId, artifact.id);
    if (!currentArtifact) throw new AgentError("NOT_FOUND", "没有找到字幕稿。");
    requireActiveConversation(db, scope.ownerId, currentArtifact.conversation_id);
    if (
      currentArtifact.head_revision_number !== input.expectedRevision ||
      currentArtifact.head_revision_id !== input.baseRevisionId
    )
      throw new AgentError(
        "STALE_REVISION",
        "字幕已有后继稿，请基于当前版本校对。",
      );
    const { row, content } = scopedRevision(db, scope, {
      artifactId: currentArtifact.id,
      revisionId: input.baseRevisionId,
    });
    if (content.format !== "subtitles")
      throw new AgentError("INVALID_INPUT", "此修订不是字幕稿。");
    validateCues(input.cues, subtitleMedia(db, scope, content.source).duration);
    const binding: CreationBinding | null = row.creation_binding_json
      ? JSON.parse(row.creation_binding_json)
      : null;
    const now = clock(),
      revision = insertRevision(
        db,
        now,
        currentArtifact,
        row.id,
        {
          title: currentArtifact.title,
          kind: "script",
          content: {
            ...content,
            cues: input.cues,
            stylePreset: input.stylePreset,
          },
        },
        null,
        "delivered",
        binding,
      );
    if (binding) {
      setReviewItemDraft(
        db,
        now,
        requireWork(db, scope.ownerId, scope.conversationId, binding.workId),
        binding,
        {
          kind: "artifact_revision",
          artifactId: currentArtifact.id,
          revisionId: revision.id,
          digest: revision.digest,
        },
      );
      const refreshedWork = requireWork(db, scope.ownerId, scope.conversationId, binding.workId);
      const refreshedState = parseCreationState(refreshedWork);
      const boundGroup = refreshedState.groups.find((g) => g.id === binding.groupId);
      if (boundGroup?.nextIntent?.startsWith(SPEECH_CALIBRATION_NOTICE_PREFIX)) {
        boundGroup.nextIntent = null;
        writeWorkState(db, now, refreshedWork, refreshedState);
      }
    }
    insertEvent(db, now, {
      ...scope,
      kind: "artifact.delivered",
      entityId: currentArtifact.id,
      entityVersion: revision.revision_number,
      notification: "new_output",
    });
    const receipt: SubtitleReceipt = {
      artifact: { artifactId: currentArtifact.id, revisionId: revision.id },
      revisionNumber: revision.revision_number,
      workId: currentArtifact.work_id,
      cueCount: input.cues.length,
    };
    storeCommandReceipt(db, now, key, input, receipt);
    return receipt;
  }).immediate();
}
