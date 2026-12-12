import { execFile, type ExecFileException } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  ContentSource,
  CreateSubtitleTrack,
  CreationBinding,
  MediaContent,
  RenderSubtitles,
  RevisionRef,
  SaveSubtitleRevision,
  SubtitleReceipt,
  SubtitleTrack,
} from "../../shared/agent/generated/contracts.js";
import {
  getArtifactRow,
  getRevisionRow,
  insertRevision,
  rowToArtifactRevision,
  type ArtifactRow,
} from "./artifact-store.js";
import {
  checkCommandReceipt,
  nextSeq,
  requireActiveConversation,
  storeCommandReceipt,
} from "./conversation-store.js";
import {
  getWorkRow,
  parseCreationState,
  requireWork,
  setReviewItemDraft,
  writeWorkState,
  type WorkRow,
} from "./creative-work.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { insertEvent } from "./event-log.js";
import { probeVideoFile } from "./media-probe.js";
import type { ProductionBlobs } from "./production-blobs.js";
import {
  projectCues,
  speechCues,
  validateCues,
  type CutParameters,
  type SpeechTiming,
} from "./subtitle-track.js";
import { canonicalJson, newAgentId, type AgentClock } from "./util.js";
import { validatorFor } from "./validate.js";

type Scope = { ownerId: string; conversationId: string };
const runAsr = promisify(execFile);
// 识音子进程（faster-whisper + ffmpeg 解码）峰值约 0.5~0.65GB，而生产容器的内存上限是 2GB，还要容纳
// Node、SQLite 与本地渲染：同一时刻只放行一个识音任务，多出来的请求当场得到可重试的答复，而不是叠加后触发 OOM。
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
  const { content, row } = scopedRevision(db, scope, ref);
  if (
    content.format !== "media" ||
    !(
      content.mimeType.startsWith("audio/") ||
      content.mimeType.startsWith("video/")
    ) ||
    content.durationMs === null
  )
    throw new AgentError("INVALID_INPUT", "请选择有时长的原声视频或配音修订。");
  return { content, duration: content.durationMs, row };
}

export function resolvedSubtitle(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  config: RenderSubtitles,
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
  if (!approved)
    throw new AgentError(
      "INVALID_INPUT",
      "这一版字幕尚未认可，请先在字幕审阅项认可这一版。",
    );
  return {
    track: content,
    sourceBlob: subtitleMedia(db, scope, content.source).content.blobId,
    subject,
  };
}

export function renderedCues(
  db: AgentDatabase,
  scope: Scope,
  workId: string,
  parameters: Pick<CutParameters, "assembly" | "segments" | "subtitles"> & { narrationInputSlot?: number; narration?: { inputSlot: number; timelineStartMs: number } },
  slots: ReadonlyMap<number, string>,
) {
  if (!parameters.subtitles)
    throw new AgentError("NOT_FOUND", "这版成片没有字幕轨。");
  const { track, otherTracks = [] } = parameters.subtitles;
  const tracks = [track, ...otherTracks].map(ref => resolvedSubtitle(db, scope, workId, { track: ref, mode: parameters.subtitles!.mode }));
  const cues = tracks.flatMap(({ track, sourceBlob }, i) => projectCues(track.cues, sourceBlob, parameters, slots, track.words)
    .map(cue => ({ ...cue, id: `${i}-${cue.id}` }))).sort((a, b) => a.startMs - b.startMs);
  validateCues(cues, parameters.segments.reduce((sum, s) => sum + s.durationMs, 0));
  return { style: tracks[0]!.track.stylePreset, cues };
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

async function alignMedia(
  file: string,
  content: MediaContent,
  duration: number,
  approvedText: string | undefined,
  signal?: AbortSignal,
) {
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
  const video = content.mimeType.startsWith("video/") ? await probeVideoFile(file, undefined, signal) : null;
  if (video && !video.hasAudio) throw new AgentError("INVALID_INPUT", "这段视频没有可识别的声音轨。");
  const timing = await transcribeSource(file, signal, undefined, video?.audioLeadMs);
  return {
    alignment: "local_asr" as const,
    words: timing.words,
    cues: speechCues(timing, duration),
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

export function registerSubtitle(
  db: AgentDatabase,
  now: string,
  scope: Scope,
  work: WorkRow | null,
  source: RevisionRef,
  track: SubtitleTrack,
  requestId: string | null,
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
    const existingGroup = state.groups.find(
      (g) => g.title === "字幕" && g.items.every((item) => item.role === "subtitle"),
    );
    const sameTrack = (existingContent: SubtitleTrack) =>
      (existingContent.source.artifactId === source.artifactId &&
        existingContent.source.revisionId === source.revisionId) ||
      (track.alignment === "tts_word" &&
        existingContent.alignment === "tts_word" &&
        existingContent.cues.map((c) => c.text).join("\n") ===
          track.cues.map((c) => c.text).join("\n"));
    const reusable = existingGroup?.items.find((item) => {
      if (item.approved !== null || item.draft?.kind !== "artifact_revision") return false;
      const art = getArtifactRow(db, scope.ownerId, item.draft.artifactId);
      const rev = art ? getRevisionRow(db, item.draft.artifactId, item.draft.revisionId) : undefined;
      if (!art || !rev) return false;
      const parsed = rowToArtifactRevision(rev).content;
      return parsed.format === "subtitles" && sameTrack(parsed);
    });
    if (reusable && reusable.draft?.kind === "artifact_revision") {
      const existingArt = getArtifactRow(db, scope.ownerId, reusable.draft.artifactId)!;
      const existingRev = getRevisionRow(db, reusable.draft.artifactId, reusable.draft.revisionId)!;
      // 后续校对是用户的明确文字决定，新的识音请求不能把它换回机器稿。
      if (existingRev.base_revision_id !== null && db.prepare("SELECT origin_kind FROM artifact_revisions WHERE id=?").pluck().get(existingRev.id) === "delivered") {
        return { artifact: { artifactId: existingArt.id, revisionId: existingRev.id }, revisionNumber: existingRev.revision_number, workId: work.id };
      }
      const reuseBinding: CreationBinding = {
        workId: work.id,
        groupId: existingGroup!.id,
        itemId: reusable.id,
        inputSources: [
          { kind: "artifact_revision", ...source, digest: media.row.digest },
        ],
        reviewInputs: [],
        purpose: "draft",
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
      );
      reusable.draft = {
        kind: "artifact_revision",
        artifactId: existingArt.id,
        revisionId: nextRev.id,
        digest: nextRev.digest,
      };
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
    const existing = state.groups.find(
      (g) =>
        g.title === "字幕" && g.items.every((item) => item.role === "subtitle"),
    );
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
  );
  if (work && state && binding) {
    const item = state.groups
      .find((g) => g.id === binding.groupId)!
      .items.find((i) => i.id === binding.itemId)!;
    item.draft = {
      kind: "artifact_revision",
      artifactId: id,
      revisionId: revision.id,
      digest: revision.digest,
    };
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
  };
}

export async function createSubtitle(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  clock: AgentClock,
  ownerId: string,
  workId: string,
  input: CreateSubtitleTrack,
  request?: { id: string; check: () => void },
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
  const commandBody = request
    ? { source: input.source, stylePreset: input.stylePreset }
    : input;
  const prior = checkCommandReceipt<SubtitleReceipt>(db, key, commandBody);
  if (prior.kind === "replay") return prior.receipt;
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
  const blob = blobs.get(ownerId, media.content.blobId);
  blobs.verify(blob);
  const inheritedTts =
    media.content.mimeType.startsWith("video/") && !media.content.dub?.boundaries.length
      ? linkedTtsNarration(db, scope, workId, input.source, media.row, media.duration)
      : null;
  const alignmentMedia = inheritedTts ?? media.content;
  const timing = await alignMedia(
    blobs.filePath(blob.digest),
    alignmentMedia,
    media.duration,
    alignmentMedia.dub
      ? reviewedNarration(db, work, alignmentMedia.dub.text)
      : undefined,
    signal,
  );
  return db.transaction(() => {
    const again = checkCommandReceipt<SubtitleReceipt>(db, key, commandBody);
    if (again.kind === "replay") return again.receipt;
    request?.check();
    const receipt = registerSubtitle(
      db,
      clock(),
      scope,
      current(),
      input.source,
      {
        format: "subtitles",
        source: input.source,
        stylePreset: input.stylePreset,
        ...timing,
      },
      request?.id ?? null,
    );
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
    if (replay.kind === "replay") return replay.receipt;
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
    if (binding)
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
    insertEvent(db, now, {
      ...scope,
      kind: "artifact.delivered",
      entityId: currentArtifact.id,
      entityVersion: revision.revision_number,
      notification: "new_output",
    });
    const receipt = {
      artifact: { artifactId: currentArtifact.id, revisionId: revision.id },
      revisionNumber: revision.revision_number,
      workId: currentArtifact.work_id,
    };
    storeCommandReceipt(db, now, key, input, receipt);
    return receipt;
  }).immediate();
}
