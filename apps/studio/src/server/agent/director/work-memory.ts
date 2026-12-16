import type {
  OperationRequest,
  ProductionIntent,
  ToolProductionIntent,
} from "../../../shared/agent/generated/contracts.js";
import type { QuoteCatalog } from "../artifact-store.js";
import { getMessageRow } from "../conversation-store.js";
import { requireWork } from "../creative-work.js";
import { stmt, type AgentDatabase } from "../db.js";
import { AgentToolError } from "../errors.js";
import { canonicalJson } from "../util.js";
import { detectMultiCandidateIntent } from "../flow-video-plan.js";
import { hasFlowSourceVideo, videoImageFeatures, videoImageSlots } from "../video-image-inputs.js";

// 同作品精简创作记忆 + 实时来源进度投影 + prepare_production 薄护栏。
// 纯数据与只读投影，不建自定义工作流引擎或步骤状态机；执行仍完全沿用现有 Pi 会话与业务工具。
// 注意：本模块严禁顶层导入 stock-providers / free-service-settings，避免与 conversation-store 形成 ESM 循环初始化。

export interface DirectorCharacterMemory {
  name: string;
  wardrobe: string;
  appearance?: string;
  referenceArtifactId?: string;
  referenceRevisionId?: string;
}

export interface DirectorDialogueMemory {
  shotLabel?: string;
  speaker?: string;
  line: string;
}

export interface DirectorShotNote {
  label: string;
  durationSeconds: number;
  sourceKind: "existing" | "free_stock" | "generated" | "gap";
  notes?: string;
}

export interface DirectorReferenceSample {
  referenceKey: string;
  riskNote: string;
  sampleProposalId?: string | null;
  sampleRunId?: string | null;
  status: "pending_sample" | "sample_ready" | "approved";
}

export interface DirectorWorkMemory {
  goal?: {
    targetDurationSeconds?: number | null;
    aspectRatio?: "16:9" | "9:16" | "1:1" | null;
    audioPreference?: string | null;
    notes?: string | null;
  };
  characters: DirectorCharacterMemory[];
  dialogues: DirectorDialogueMemory[];
  shots: DirectorShotNote[];
  constraints: string[];
  referenceSamples: DirectorReferenceSample[];
  lastSourceMessageId?: string | null;
}

export interface DirectorWorkMemoryPatch {
  workId: string;
  mode?: "merge" | "replace";
  goal?: DirectorWorkMemory["goal"];
  characters?: DirectorCharacterMemory[];
  dialogues?: DirectorDialogueMemory[];
  shots?: DirectorShotNote[];
  constraints?: string[];
  referenceSamples?: DirectorReferenceSample[];
}

export interface DirectorReadySource {
  sourceKind: "user_upload" | "library_import" | "free_stock" | "production_output";
  mediaKind: "video" | "image" | "audio";
  provider: string | null;
  artifactId: string | null;
  revisionId: string | null;
  blobId: string;
  durationMs: number | null;
  title: string;
  runId?: string | null;
}

export interface DirectorWorkView {
  workId: string;
  revision: number;
  memory: DirectorWorkMemory;
  sourceProgress: {
    targetDurationSeconds: number | null;
    readyVideoMs: number;
    remainingGapSeconds: number | null;
    sourceKindsPresent: string[];
    readySources: DirectorReadySource[];
    unscopedSessionSources: DirectorReadySource[];
    freeSearchKindsDone: string[];
    enabledFreeKinds: string[];
  };
}

const clamp = (value: string | undefined | null, maxLen: number): string => (value ?? "").trim().slice(0, maxLen);

function hasDirectorWorkMemoryTable(db: AgentDatabase): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'director_work_memory'").get());
}

function emptyMemory(): DirectorWorkMemory {
  return { characters: [], dialogues: [], shots: [], constraints: [], referenceSamples: [], lastSourceMessageId: null };
}

function sanitizeMemory(raw: Partial<DirectorWorkMemory>): DirectorWorkMemory {
  const goal = raw.goal
    ? {
        ...(raw.goal.targetDurationSeconds !== undefined ? { targetDurationSeconds: raw.goal.targetDurationSeconds } : {}),
        ...(raw.goal.aspectRatio !== undefined ? { aspectRatio: raw.goal.aspectRatio } : {}),
        ...(raw.goal.audioPreference !== undefined ? { audioPreference: raw.goal.audioPreference ? clamp(raw.goal.audioPreference, 120) : null } : {}),
        ...(raw.goal.notes !== undefined ? { notes: raw.goal.notes ? clamp(raw.goal.notes, 300) : null } : {}),
      }
    : undefined;
  return {
    ...(goal && Object.keys(goal).length > 0 ? { goal } : {}),
    characters: (raw.characters ?? [])
      .filter(c => c && clamp(c.name, 60) && clamp(c.wardrobe, 200))
      .slice(0, 12)
      .map(c => ({
        name: clamp(c.name, 60),
        wardrobe: clamp(c.wardrobe, 200),
        ...(c.appearance ? { appearance: clamp(c.appearance, 200) } : {}),
        ...(c.referenceArtifactId ? { referenceArtifactId: c.referenceArtifactId } : {}),
        ...(c.referenceRevisionId ? { referenceRevisionId: c.referenceRevisionId } : {}),
      })),
    dialogues: (raw.dialogues ?? [])
      .filter(d => d && clamp(d.line, 400))
      .slice(0, 24)
      .map(d => ({
        ...(d.shotLabel ? { shotLabel: clamp(d.shotLabel, 60) } : {}),
        ...(d.speaker ? { speaker: clamp(d.speaker, 60) } : {}),
        line: clamp(d.line, 400),
      })),
    shots: (raw.shots ?? [])
      .filter(s => s && clamp(s.label, 120) && Number.isFinite(s.durationSeconds) && s.durationSeconds > 0)
      .slice(0, 24)
      .map(s => ({
        label: clamp(s.label, 120),
        durationSeconds: Math.min(120, Math.max(1, Math.round(s.durationSeconds))),
        sourceKind: s.sourceKind,
        ...(s.notes ? { notes: clamp(s.notes, 160) } : {}),
      })),
    constraints: [...new Set((raw.constraints ?? []).map(c => clamp(c, 160)).filter(Boolean))].slice(0, 16),
    referenceSamples: (raw.referenceSamples ?? [])
      .filter(r => r && clamp(r.referenceKey, 120))
      .slice(0, 12)
      .map(r => ({
        referenceKey: clamp(r.referenceKey, 120),
        riskNote: clamp(r.riskNote, 200) || "参考图一致性风险",
        ...(r.sampleProposalId !== undefined ? { sampleProposalId: r.sampleProposalId } : {}),
        ...(r.sampleRunId !== undefined ? { sampleRunId: r.sampleRunId } : {}),
        status: r.status,
      })),
    lastSourceMessageId: raw.lastSourceMessageId ?? null,
  };
}

export function readWorkDirectorMemoryRow(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
): { revision: number; memory: DirectorWorkMemory } | null {
  if (!hasDirectorWorkMemoryTable(db)) return null;
  const row = stmt(db, `
    SELECT revision, memory_json FROM director_work_memory
    WHERE work_id = ? AND owner_id = ? AND conversation_id = ?
  `).get(workId, ownerId, conversationId) as { revision: number; memory_json: string } | undefined;
  return row ? { revision: row.revision, memory: sanitizeMemory(JSON.parse(row.memory_json) as Partial<DirectorWorkMemory>) } : null;
}

const QUOTED_SPAN = /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"\n]*"|`[^`\n]*`/gi;
const stripQuoted = (text: string) => text.normalize("NFKC").replace(QUOTED_SPAN, " ").trim();

const EXPLICIT_DROP_IMAGE_WAIVER = /(?:(?:不要|不用|别用|去掉|忽略|放弃|不带)(?:这|那)?(?:张|些)?(?:(?:人物|角色|主角|女主|男主|人像|场景|风格|分镜)?参考图|首帧图?|图片|图)|改(?:为|成|用)?纯文生|纯文生视频|\btext[- ]only\b|\bwithout\s+(?:the\s+)?(?:reference|image)\b)/i;
const EXPLICIT_SKIP_SAMPLE_WAIVER = /(?:跳过小样|不用小样|无需小样|不必小样|直接全量(?:生成|制作)|直接出全片|\bskip\s+sample\b)/i;
const EXPLICIT_SAMPLE_APPROVAL_CUE = /(?:小样[^,。!?;；\n]{0,16}(?:可以|没问题|不错|通过|满意|认可|没崩|一致|稳了?|正常|ok|行|过关|很好)|(?:认可|确认|满意|通过|采纳|接受)(?:这|那|刚才)?(?:个|条|段|份)?(?:的)?小样|按(?:这|那|刚才)?(?:个|条|段)?小样(?:继续|正式|全量|往下|接着|把剩下)|小样(?:没|不|无)(?:崩|变形|跑偏|问题))/i;
const SAMPLE_REJECTION_CUE = /(?:小样[^,。!?;；\n]{0,12}(?:不行|不好|崩了|变形|跑偏|不对|重做|重拍|有问题|不满意|不通过)|(?:不认可|没认可|还没认可|先别认可|别认可)[^,。!?;；\n]{0,8}小样)/i;

function readUserMessageText(db: AgentDatabase, ownerId: string, sourceMessageId?: string | null): string | null {
  if (!sourceMessageId) return null;
  const row = getMessageRow(db, ownerId, sourceMessageId);
  if (!row || row.role !== "user") return null;
  return stripQuoted(row.text);
}

function hasSucceededSampleRun(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  runId: string | null | undefined,
): boolean {
  if (!runId) return false;
  return Boolean(
    stmt(db, `
      SELECT 1 FROM production_runs
      WHERE id = ? AND owner_id = ? AND conversation_id = ? AND work_id = ? AND state = 'succeeded'
      LIMIT 1
    `).get(runId, scope.ownerId, scope.conversationId, workId),
  );
}

export function upsertWorkDirectorMemory(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string },
  patch: DirectorWorkMemoryPatch,
  sourceMessageId?: string | null,
): { workId: string; revision: number; memory: DirectorWorkMemory } {
  requireWork(db, scope.ownerId, scope.conversationId, patch.workId);
  const existing = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, patch.workId);
  const mode = patch.mode ?? "merge";
  const priorSamplesByKey = new Map((existing?.memory.referenceSamples ?? []).map(r => [r.referenceKey, r]));

  const cleanedUserText = readUserMessageText(db, scope.ownerId, sourceMessageId);
  const userExplicitlyApprovedSample = cleanedUserText !== null
    && EXPLICIT_SAMPLE_APPROVAL_CUE.test(cleanedUserText)
    && !SAMPLE_REJECTION_CUE.test(cleanedUserText);
  const userExplicitlyWaivedSample = cleanedUserText !== null
    && (EXPLICIT_SKIP_SAMPLE_WAIVER.test(cleanedUserText) || EXPLICIT_DROP_IMAGE_WAIVER.test(cleanedUserText));

  // 安全防线：不允许通过 replace 静默清空未获认可的样片风险记录，也不允许在无真实成功小样+用户明确认可时自报 approved/sample_ready。
  if (mode === "replace" && existing) {
    const incomingKeys = new Set((patch.referenceSamples ?? []).map(r => clamp(r.referenceKey, 120)));
    const droppedUnapproved = existing.memory.referenceSamples.filter(
      prior => prior.status !== "approved" && !incomingKeys.has(prior.referenceKey),
    );
    if (droppedUnapproved.length > 0 && !userExplicitlyWaivedSample) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "不能通过 replace 抹去尚未获用户认可的参考图小样风险记录；请先完成小样并由用户明确认可，或改用 merge 模式仅更新其他记忆字段。",
      );
    }
  }

  const validatedIncomingSamples: DirectorReferenceSample[] = [];
  for (const rawSample of patch.referenceSamples ?? []) {
    const key = clamp(rawSample.referenceKey, 120);
    if (!key) continue;
    const prior = priorSamplesByKey.get(key);
    const effectiveProposalId = rawSample.sampleProposalId ?? prior?.sampleProposalId ?? null;
    const effectiveRunId = rawSample.sampleRunId ?? prior?.sampleRunId ?? null;

    if (rawSample.status === "approved") {
      const alreadyApproved = prior?.status === "approved";
      if (!alreadyApproved && !userExplicitlyWaivedSample) {
        const verifiedReadyRunId = prior?.status === "sample_ready" && prior.sampleRunId
          ? prior.sampleRunId
          : effectiveRunId;
        const sampleRunSucceeded = prior?.status === "sample_ready"
          && hasSucceededSampleRun(db, scope, patch.workId, verifiedReadyRunId);
        if (!sampleRunSucceeded || !userExplicitlyApprovedSample) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            "不能自行将参考图小样标记为 approved：必须先完成小样运行（状态达到 sample_ready 且对应运行成功），并由用户在新消息中明确认可小样效果后才可放行。",
          );
        }
      }
    } else if (rawSample.status === "sample_ready") {
      const alreadyReady = prior?.status === "sample_ready" || prior?.status === "approved";
      if (!alreadyReady && !hasSucceededSampleRun(db, scope, patch.workId, effectiveRunId)) {
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          "不能在没有已成功小样运行记录的情况下将参考图小样标记为 sample_ready。",
        );
      }
    }

    validatedIncomingSamples.push({
      ...prior,
      ...rawSample,
      referenceKey: key,
      sampleProposalId: effectiveProposalId,
      sampleRunId: effectiveRunId,
    });
  }

  let next: DirectorWorkMemory;
  if (mode === "replace" || !existing) {
    next = sanitizeMemory({
      ...(patch.goal ? { goal: patch.goal } : {}),
      characters: patch.characters ?? [],
      dialogues: patch.dialogues ?? [],
      shots: patch.shots ?? [],
      constraints: patch.constraints ?? [],
      referenceSamples: validatedIncomingSamples,
      lastSourceMessageId: sourceMessageId ?? existing?.memory.lastSourceMessageId ?? null,
    });
  } else {
    const base = existing.memory;
    const charsByName = new Map(base.characters.map(c => [c.name, c]));
    for (const c of patch.characters ?? []) charsByName.set(clamp(c.name, 60), c);
    const dialogues = [...base.dialogues];
    for (const d of patch.dialogues ?? []) {
      const idx = dialogues.findIndex(item => (d.shotLabel && item.shotLabel === d.shotLabel && item.line === d.line)
        || (!d.shotLabel && !item.shotLabel && item.line === d.line));
      if (idx >= 0) dialogues[idx] = d;
      else dialogues.push(d);
    }
    const shotsByLabel = new Map(base.shots.map(s => [s.label, s]));
    for (const s of patch.shots ?? []) shotsByLabel.set(clamp(s.label, 120), s);
    const samplesByKey = new Map(base.referenceSamples.map(r => [r.referenceKey, r]));
    for (const r of validatedIncomingSamples) {
      samplesByKey.set(r.referenceKey, r);
    }
    const mergedGoal = patch.goal ? { ...(base.goal ?? {}), ...patch.goal } : base.goal;
    next = sanitizeMemory({
      ...(mergedGoal ? { goal: mergedGoal } : {}),
      characters: [...charsByName.values()],
      dialogues,
      shots: [...shotsByLabel.values()],
      constraints: [...base.constraints, ...(patch.constraints ?? [])],
      referenceSamples: [...samplesByKey.values()],
      lastSourceMessageId: sourceMessageId ?? base.lastSourceMessageId ?? null,
    });
  }

  const nextRevision = (existing?.revision ?? 0) + 1;
  stmt(db, `
    INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(work_id) DO UPDATE SET
      revision = excluded.revision,
      memory_json = excluded.memory_json,
      updated_at = excluded.updated_at
  `).run(patch.workId, scope.ownerId, scope.conversationId, nextRevision, canonicalJson(next), now);
  return { workId: patch.workId, revision: nextRevision, memory: next };
}

export function syncReferenceSampleOnRunSucceeded(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  proposalId: string | null,
  runId: string,
): void {
  if (!proposalId || !hasDirectorWorkMemoryTable(db)) return;
  const existing = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, scope.workId);
  if (!existing || existing.memory.referenceSamples.length === 0) return;
  let changed = false;
  const updated = existing.memory.referenceSamples.map(sample => {
    if (sample.sampleProposalId === proposalId && sample.status === "pending_sample") {
      changed = true;
      return { ...sample, sampleRunId: runId, status: "sample_ready" as const };
    }
    return sample;
  });
  if (!changed) return;
  stmt(db, "UPDATE director_work_memory SET revision = revision + 1, memory_json = ?, updated_at = ? WHERE work_id = ?")
    .run(canonicalJson(sanitizeMemory({ ...existing.memory, referenceSamples: updated })), now, scope.workId);
}

/**
 * 收集本会话中各作品明确引用过的 artifactId / blobId（来自已绑定作品的 proposals 与 production_runs），
 * 用于判断 work_id IS NULL 的上传/采用素材究竟归属当前作品、已被其他作品占用，还是纯未归属会话素材。
 */
function collectWorkScopedUsage(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
): {
  conversationWorkCount: number;
  usedByCurrentArtifacts: Set<string>;
  usedByCurrentBlobs: Set<string>;
  usedByOtherArtifacts: Set<string>;
  usedByOtherBlobs: Set<string>;
} {
  const conversationWorkCount = stmt(
    db,
    "SELECT COUNT(*) FROM works WHERE owner_id = ? AND conversation_id = ?",
  ).pluck().get(ownerId, conversationId) as number;

  const usedByCurrentArtifacts = new Set<string>();
  const usedByCurrentBlobs = new Set<string>();
  const usedByOtherArtifacts = new Set<string>();
  const usedByOtherBlobs = new Set<string>();

  const recordSpec = (targetWorkId: string, specJson: string) => {
    const artSet = targetWorkId === workId ? usedByCurrentArtifacts : usedByOtherArtifacts;
    const blobSet = targetWorkId === workId ? usedByCurrentBlobs : usedByOtherBlobs;
    const parsed = JSON.parse(specJson) as {
      inputSources?: { kind?: string; artifactId?: string; blobId?: string }[];
      operations?: { inputs?: { kind?: string; artifactId?: string; blobId?: string }[] }[];
    };
    for (const src of parsed.inputSources ?? []) {
      if (src.artifactId) artSet.add(src.artifactId);
      if (src.blobId) blobSet.add(src.blobId);
    }
    for (const op of parsed.operations ?? []) {
      for (const inp of op.inputs ?? []) {
        if (inp.artifactId) artSet.add(inp.artifactId);
        if (inp.blobId) blobSet.add(inp.blobId);
      }
    }
  };

  const runRows = stmt(db, `
    SELECT r.work_id, o.spec_json
    FROM production_runs r
    JOIN production_operations o ON o.run_id = r.id
    WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id IS NOT NULL
    ORDER BY r.created_seq DESC, o.rowid DESC LIMIT 96
  `).all(ownerId, conversationId) as { work_id: string; spec_json: string }[];
  for (const row of runRows) {
    const op = JSON.parse(row.spec_json) as { inputs?: { kind?: string; artifactId?: string; blobId?: string }[] };
    const artSet = row.work_id === workId ? usedByCurrentArtifacts : usedByOtherArtifacts;
    const blobSet = row.work_id === workId ? usedByCurrentBlobs : usedByOtherBlobs;
    for (const inp of op.inputs ?? []) {
      if (inp.artifactId) artSet.add(inp.artifactId);
      if (inp.blobId) blobSet.add(inp.blobId);
    }
  }

  const propRows = stmt(db, `
    SELECT json_extract(spec_json, '$.workId') AS work_id, spec_json
    FROM proposals
    WHERE owner_id = ? AND conversation_id = ? AND json_extract(spec_json, '$.workId') IS NOT NULL
    ORDER BY created_seq DESC LIMIT 48
  `).all(ownerId, conversationId) as { work_id: string; spec_json: string }[];
  for (const row of propRows) {
    recordSpec(row.work_id, row.spec_json);
  }

  return {
    conversationWorkCount,
    usedByCurrentArtifacts,
    usedByCurrentBlobs,
    usedByOtherArtifacts,
    usedByOtherBlobs,
  };
}

export function readWorkDirectorView(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  enabledFreeKinds: readonly string[] = [],
): DirectorWorkView {
  const stored = readWorkDirectorMemoryRow(db, ownerId, conversationId, workId);
  const memory = stored?.memory ?? emptyMemory();
  const readySources: DirectorReadySource[] = [];
  const unscopedSessionSources: DirectorReadySource[] = [];
  const seenBlobs = new Set<string>();
  const seenArtifacts = new Set<string>();
  const sourceKinds = new Set<string>();
  let rawVideoMs = 0;
  let latestRenderedVideoMs = 0;

  const usage = collectWorkScopedUsage(db, ownerId, conversationId, workId);

  // 1) 当前作品已成功运行产出：按最新优先（created_seq DESC），同 artifact / blob 只计最近一版，重渲染不重复累加。
  const runOutputs = stmt(db, `
    SELECT r.id AS run_id, o.spec_json, o.output_blob_id AS blob_id, o.output_revision_id AS revision_id,
      ar.artifact_id, a.title, b.mime_type, b.duration_ms
    FROM production_runs r
    JOIN production_operations o ON o.run_id = r.id
    JOIN production_blobs b ON b.id = o.output_blob_id
    LEFT JOIN artifact_revisions ar ON ar.id = o.output_revision_id
    LEFT JOIN artifacts a ON a.id = ar.artifact_id
    WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ?
      AND r.state = 'succeeded' AND o.output_blob_id IS NOT NULL
    ORDER BY r.created_seq DESC, o.rowid DESC LIMIT 64
  `).all(ownerId, conversationId, workId) as {
    run_id: string; spec_json: string; blob_id: string; revision_id: string | null;
    artifact_id: string | null; title: string | null; mime_type: string; duration_ms: number | null;
  }[];
  for (const row of runOutputs) {
    if (seenBlobs.has(row.blob_id)) continue;
    if (row.artifact_id && seenArtifacts.has(row.artifact_id)) continue;
    seenBlobs.add(row.blob_id);
    if (row.artifact_id) seenArtifacts.add(row.artifact_id);
    const op = JSON.parse(row.spec_json) as { kind: string; model?: { providerId?: string } | null };
    const mediaKind: "video" | "image" | "audio" = row.mime_type.startsWith("audio/") ? "audio" : row.mime_type.startsWith("image/") ? "image" : "video";
    const provider = op.kind === "render" ? "local_render" : (op.model?.providerId ?? op.kind);
    readySources.push({
      sourceKind: "production_output", mediaKind, provider,
      artifactId: row.artifact_id, revisionId: row.revision_id, blobId: row.blob_id,
      durationMs: row.duration_ms, title: row.title ?? provider, runId: row.run_id,
    });
    sourceKinds.add(provider);
    if (mediaKind === "video" && row.duration_ms) {
      if (op.kind === "render") {
        // 成片重渲染版本只取最近一版的时长，不把多版成片叠加成虚高时长。
        if (latestRenderedVideoMs === 0) latestRenderedVideoMs = row.duration_ms;
      } else {
        rawVideoMs += row.duration_ms;
      }
    }
  }

  // 2) 上传 / 库导入素材：严格区分归属当前作品 vs 会话级未归属素材；不把其他作品已用或跨作品未绑定素材算入当前作品缺口。
  const uploads = stmt(db, `
    SELECT a.id AS artifact_id, a.work_id, r.id AS revision_id, a.title, r.origin_kind,
      json_extract(r.content_json, '$.blobId') AS blob_id,
      json_extract(r.content_json, '$.mimeType') AS mime_type,
      json_extract(r.content_json, '$.durationMs') AS duration_ms
    FROM artifacts a JOIN artifact_revisions r ON r.id = a.head_revision_id
    WHERE a.owner_id = ? AND a.conversation_id = ?
      AND (a.work_id = ? OR a.work_id IS NULL)
      AND r.origin_kind IN ('user_upload', 'library_import')
      AND json_extract(r.content_json, '$.format') = 'media'
    ORDER BY a.created_seq DESC LIMIT 48
  `).all(ownerId, conversationId, workId) as {
    artifact_id: string; work_id: string | null; revision_id: string; title: string; origin_kind: "user_upload" | "library_import";
    blob_id: string | null; mime_type: string | null; duration_ms: number | null;
  }[];
  for (const row of uploads) {
    if (!row.blob_id || !row.mime_type || seenBlobs.has(row.blob_id) || seenArtifacts.has(row.artifact_id)) continue;
    const mediaKind: "video" | "image" | "audio" = row.mime_type.startsWith("audio/") ? "audio" : row.mime_type.startsWith("image/") ? "image" : "video";
    const entry: DirectorReadySource = {
      sourceKind: row.origin_kind, mediaKind, provider: row.origin_kind,
      artifactId: row.artifact_id, revisionId: row.revision_id, blobId: row.blob_id,
      durationMs: row.duration_ms, title: row.title,
    };
    const belongsToCurrent = row.work_id === workId
      || usage.usedByCurrentArtifacts.has(row.artifact_id)
      || usage.usedByCurrentBlobs.has(row.blob_id)
      || (row.work_id === null && usage.conversationWorkCount <= 1
        && !usage.usedByOtherArtifacts.has(row.artifact_id)
        && !usage.usedByOtherBlobs.has(row.blob_id));
    if (belongsToCurrent) {
      seenBlobs.add(row.blob_id);
      seenArtifacts.add(row.artifact_id);
      readySources.push(entry);
      sourceKinds.add(row.origin_kind);
      if (mediaKind === "video" && row.duration_ms) rawVideoMs += row.duration_ms;
    } else if (
      row.work_id === null
      && !usage.usedByOtherArtifacts.has(row.artifact_id)
      && !usage.usedByOtherBlobs.has(row.blob_id)
    ) {
      // 未绑定任何作品的会话级上传素材仅作提示列出，不计入当前作品的就绪时长与缺口。
      unscopedSessionSources.push(entry);
    }
  }

  // 3) 免费素材采用：同样严格按 work_id 隔离，不把未绑定其他作品的免费图库算进当前作品缺口。
  const adopted = stmt(db, `
    SELECT c.imported_blob_id AS blob_id, c.kind, c.metadata_json, b.duration_ms,
      sb.work_id, json_extract(sb.query_json, '$.provider') AS provider
    FROM material_candidates c
    JOIN production_blobs b ON b.id = c.imported_blob_id
    LEFT JOIN material_search_batches sb ON sb.id = c.batch_id
    WHERE c.owner_id = ? AND c.conversation_id = ? AND c.imported_blob_id IS NOT NULL
      AND (sb.work_id = ? OR sb.work_id IS NULL)
    ORDER BY c.rowid DESC LIMIT 48
  `).all(ownerId, conversationId, workId) as {
    blob_id: string; kind: "video" | "image" | "audio"; metadata_json: string; duration_ms: number | null;
    work_id: string | null; provider: string | null;
  }[];
  for (const row of adopted) {
    if (seenBlobs.has(row.blob_id)) continue;
    const meta = JSON.parse(row.metadata_json) as { title?: string; provider?: string };
    const entry: DirectorReadySource = {
      sourceKind: "free_stock", mediaKind: row.kind, provider: row.provider ?? meta.provider ?? "free_stock",
      artifactId: null, revisionId: null, blobId: row.blob_id,
      durationMs: row.duration_ms, title: meta.title ?? "免费素材",
    };
    const belongsToCurrent = row.work_id === workId
      || usage.usedByCurrentBlobs.has(row.blob_id)
      || (row.work_id === null && usage.conversationWorkCount <= 1 && !usage.usedByOtherBlobs.has(row.blob_id));
    if (belongsToCurrent) {
      seenBlobs.add(row.blob_id);
      readySources.push(entry);
      sourceKinds.add("free_stock");
      if (row.kind === "video" && row.duration_ms) rawVideoMs += row.duration_ms;
    } else if (row.work_id === null && !usage.usedByOtherBlobs.has(row.blob_id)) {
      unscopedSessionSources.push(entry);
    }
  }

  const freeSearchKindsDone = (stmt(db, usage.conversationWorkCount <= 1
    ? `SELECT DISTINCT json_extract(query_json, '$.kind') AS kind
       FROM material_search_batches
       WHERE owner_id = ? AND conversation_id = ? AND (work_id = ? OR work_id IS NULL)`
    : `SELECT DISTINCT json_extract(query_json, '$.kind') AS kind
       FROM material_search_batches
       WHERE owner_id = ? AND conversation_id = ? AND work_id = ?`,
  ).all(ownerId, conversationId, workId) as { kind: string | null }[])
    .map(r => r.kind)
    .filter((k): k is string => Boolean(k));

  const readyVideoMs = rawVideoMs > 0 ? rawVideoMs : latestRenderedVideoMs;
  const targetDurationSeconds = memory.goal?.targetDurationSeconds ?? null;
  return {
    workId,
    revision: stored?.revision ?? 0,
    memory,
    sourceProgress: {
      targetDurationSeconds,
      readyVideoMs,
      remainingGapSeconds: targetDurationSeconds !== null ? Math.max(0, Math.ceil((targetDurationSeconds * 1000 - readyVideoMs) / 1000)) : null,
      sourceKindsPresent: [...sourceKinds],
      readySources: readySources.slice(0, 24),
      unscopedSessionSources: unscopedSessionSources.slice(0, 12),
      freeSearchKindsDone,
      enabledFreeKinds: [...new Set(enabledFreeKinds)],
    },
  };
}

export function readDirectorContextForTurn(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  editingWorkId: string | null,
  enabledFreeKinds: readonly string[] = [],
): { activeWork: DirectorWorkView } | null {
  if (!editingWorkId) return null;
  const view = readWorkDirectorView(db, ownerId, conversationId, editingWorkId, enabledFreeKinds);
  if (
    view.revision === 0
    && view.sourceProgress.readySources.length === 0
    && view.sourceProgress.unscopedSessionSources.length === 0
    && view.sourceProgress.freeSearchKindsDone.length === 0
  ) {
    return null;
  }
  return { activeWork: view };
}

// —— prepare_production 薄护栏 ——

interface ProviderMentionSpec {
  providerId: string;
  label: string;
  /** 明确指向该视频渠道/型号的专有标识（不含常见普通名词裸词）。 */
  explicit: RegExp;
  /** 可能与普通故事/画面名词撞车的裸词（如 flow / 方舟 / 万相），须结合渠道动作或状态语境才认定为渠道指代。 */
  ambiguousBare?: RegExp;
  /** 裸词归属英语词组（如 water flow）还是中文词组（如 诺亚方舟 / 世间万相）。 */
  bareLang?: "en" | "zh";
}

const PROVIDER_SPECS: readonly ProviderMentionSpec[] = [
  {
    providerId: "flow-browser",
    label: "Google Flow (omni-flash-1.2)",
    explicit: /(?:google\s*flow(?!\s*(?:music|音乐|配乐|作曲|音频|原声))|\bomni[- ]?flash(?:\s*1\.2)?\b|(?<![a-z0-9-])flow\s*(?:视频|模型|渠道|通道|网页|侧车|浏览器|video|model|channel))/gi,
    ambiguousBare: /(?<![a-z0-9-])flow(?![a-z0-9-])(?!\s*(?:music|音乐|配乐|作曲|音频|原声))/gi,
    bareLang: "en",
  },
  {
    providerId: "colab",
    label: "Google Colab (LTX-2.5)",
    explicit: /(?:google\s*colab|\bcolab\b|\bltx[- ]?2\.5\b|\blightricks\b)/gi,
  },
  {
    providerId: "minimax",
    label: "MiniMax 视频",
    explicit: /(?:\bminimax(?:\s*h3)?\b|\bh3[- ]?max\b|海螺(?:\s*ai|视频|模型))/gi,
  },
  {
    providerId: "wan",
    label: "阿里万相",
    explicit: /(?:通义万相|阿里万相|万相\s*(?:视频|模型|渠道|通道|3(?:\.0)?)|\bwan[- ]?3(?:\.0)?\b|\bwanx\b)/gi,
    ambiguousBare: /万相/g,
    bareLang: "zh",
  },
  {
    providerId: "ark",
    label: "火山方舟 Seedance",
    explicit: /(?:火山方舟|字节方舟|火山引擎\s*(?:视频|模型|渠道|通道)|方舟\s*(?:视频|模型|渠道|通道)|\bseedance(?:\s*2(?:\.5)?)?\b)/gi,
    ambiguousBare: /方舟/g,
    bareLang: "zh",
  },
];

// 渠道选择/改选/排除与普通词辨析的通用句法规则：
const PROVIDER_SELECT_PREFIX_ZH = /(?:(?:只|仅|全|全部|统一|直接|优先|继续|还是|这次|本轮|先|再)?(?:用|使用|走|选|选择|采用|指定|改用|换成|换用|改走|切到|切换(?:到|为|成)?|交给|让|靠))\s*(?:一下|下)?$/;
const PROVIDER_COLLOQUIAL_DECISION_PREFIX = /(?:^|[\s,，。!！?？;；]|今儿|今天|这次|这回|本轮|那|干脆|还是)(?:就|还是|干脆|直接)\s*$/;
const PROVIDER_COLLOQUIAL_DECISION_SUFFIX = /^\s*(?:吧|好了|行|可以|得了|了)?\s*$/;
const PROVIDER_SELECT_PREFIX_EN = /\b(?:use|using|via|with|choose|pick|select|try|switch\s+to|run\s+on|generate\s+(?:with|via|on))\s+$/i;
const PROVIDER_NEGATE_PREFIX_ZH = /(?:不用|别用|不要用|不要走|别走|不走|不选|别选|放弃|跳过|排除|不再用|先不用|不用再走|不要再走|不要再用)\s*(?:再)?$/;
const PROVIDER_NEGATE_PREFIX_EN = /\b(?:don'?t\s+use|do\s+not\s+use|not\s+use|skip|avoid|drop|instead\s+of|rather\s+than|without)\s+$/i;
const PROVIDER_SUPERSEDED_PREFIX_ZH = /(?:本来|原本|原来|原先|之前)(?:想|打算|准备)?(?:用|走|选)\s*$/;
const PROVIDER_GEN_SUFFIX_ZH = /^\s*(?:来|直接)?(?:生成|出片|出图|出视频|生视频|补拍|补镜|补一个|补一段|补齐|只补|拍一|做一|跑一|渲染)/;
const PROVIDER_GEN_SUFFIX_EN = /^\s+(?:to\s+generate|for\s+(?:video|generation|shot)|model|channel|video|provider)\b/i;
const PROVIDER_MUSIC_ONLY_SUFFIX = /^\s*(?:来|直接)?(?:做|生成|出|配|写)?(?:一段|一首|个)?(?:背景)?(?:音乐|配乐|bgm|作曲|伴奏|音频|soundtrack)/i;
const PROVIDER_UNAVAILABLE_SUFFIX = /^\s*(?:现在|目前|当前|暂时|今天|刚才|这边|那边|老是|总是|一直|实在|真的|好像|似乎)?\s*(?:先)?(?:不用了?|别用了?|不要用了?|不走了?|放弃了?|算了|不可用|用不了|不能用|没启用|未启用|没开通|不支持|太慢|很慢|太贵|报错|挂了|坏了|不行|失败|超时|卡住|不稳定|is\s+(?:currently\s+)?(?:down|(?:too\s+|very\s+)?slow|unavailable|broken|disabled|not\s+available)|too\s+slow|failed|unavailable)/i;
const PROVIDER_CONCESSIVE_SUFFIX = /^[^,。!?;；\n]{0,20}(?:没关系|也行|也可以|也要用|还是用|继续用|照样用|无所谓)/;
const PROVIDER_REPORT_IF_UNAVAILABLE_SUFFIX = /^[^,。!?;；\n]{0,18}(?:就|则|的话|时)(?:直接)?(?:告诉我|跟我说|说一声|提示|通知|汇报|停下|暂停|停止|别换|不要换|别暗换|不要暗换|别偷偷换)/;
const CONDITIONAL_OR_CONCESSIVE_PREFIX = /^(?:如果|要是|若|假如|一旦|万一|当|哪怕|即使|就算|虽然|尽管|if\b|even\s+if\b|although\b)/i;
const EXISTING_CLIP_REF_PREFIX = /(?:已有|刚才|之前|原先|那条|这段|把)\s*$/;
const EXISTING_CLIP_REF_SUFFIX = /^\s*(?:原片|素材|生成的(?:原片|视频|素材|片段))/;
const SWITCH_TO_DEFAULT_CUE = /(?:(?:改用|换成?|换用|改走|切回|切到|切换(?:到|为|成)?|直接用|还是用|先用|走|视频(?:用|走|选))\s*(?:默认|系统默认|当前默认|自动|别的|其他|其它|可用)(?:的)?(?:模型|渠道|通道|视频模型|供应商)?|自动选择(?:可用)?(?:模型|渠道)|随便(?:选|用)(?:个|一个)?(?:别的|其他|可用)?(?:模型|渠道)|\b(?:use|switch\s+to|fall\s*back\s+to)\s+(?:the\s+)?(?:default|other|another|available)\s+(?:model|provider|channel)\b)/i;
const SELF_CORRECTION_SWITCH_CUE = /(?:改用|换成|换用|改走|切到|切换(?:到|为|成)?|而是用|还是用|\bswitch\s+to\b|\binstead\s+use\b)/i;
const SHOT_SCOPED_CLAUSE_CUE = /(?:镜头?\s*\d+|第\s*\d+\s*镜|分镜\s*\d+|shot\s*\d+|空镜|转场|主角镜|人物镜|人像镜|特写镜|远景镜|中景镜|近景镜)/i;

// 在子句边界和中文转折/改选连词前切分，保留粗分句是否限定单镜的标记，避免“无人空镜改用 Flow”丢失单镜语境。
function splitDirectiveClauses(text: string): { text: string; shotScoped: boolean }[] {
  const coarse = text.split(/[。!！?？;；\n,，]+/);
  const clauses: { text: string; shotScoped: boolean }[] = [];
  for (const part of coarse) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const coarseShotScoped = SHOT_SCOPED_CLAUSE_CUE.test(trimmed);
    const subParts = trimmed.split(/(?=(?:但是|不过|而是|改用|换成|换用|改走|切回|切到|切换(?:到|为|成)?|还是用|先不用|(?<!先|也|再|都)不用|别用|不要用|\bbut\b|\binstead\b|\bswitch\s+to\b))/i);
    for (const sub of subParts) {
      const clean = sub.trim();
      if (clean) clauses.push({ text: clean, shotScoped: coarseShotScoped || SHOT_SCOPED_CLAUSE_CUE.test(clean) });
    }
  }
  return clauses;
}

function hasFullBatchDropImageWaiver(text: string): boolean {
  if (!EXPLICIT_DROP_IMAGE_WAIVER.test(text)) return false;
  const clauses = splitDirectiveClauses(text);
  return clauses.some(c => EXPLICIT_DROP_IMAGE_WAIVER.test(c.text) && !c.shotScoped);
}

function isActionableBareMention(
  spec: ProviderMentionSpec,
  before: string,
  after: string,
): boolean {
  if (spec.bareLang === "en") {
    // 排除常见英语复合短语（water flow / traffic flow / cash flow / flow of ...）。
    if (/\s+of\b/i.test(after.slice(0, 8))) return false;
    if (PROVIDER_SELECT_PREFIX_ZH.test(before) || PROVIDER_NEGATE_PREFIX_ZH.test(before) || PROVIDER_SUPERSEDED_PREFIX_ZH.test(before)) {
      return true;
    }
    if (PROVIDER_SELECT_PREFIX_EN.test(before) || PROVIDER_NEGATE_PREFIX_EN.test(before)) {
      return true;
    }
    if (PROVIDER_COLLOQUIAL_DECISION_PREFIX.test(before) && PROVIDER_COLLOQUIAL_DECISION_SUFFIX.test(after)) {
      return true;
    }
    // 裸英语词紧跟在前置英文修饰词之后（如 water / traffic / cash / smooth / camera / the）视为普通词组，不按渠道解释。
    if (/[a-z0-9-]\s*$/i.test(before)) return false;
    return PROVIDER_GEN_SUFFIX_ZH.test(after) || PROVIDER_GEN_SUFFIX_EN.test(after) || PROVIDER_UNAVAILABLE_SUFFIX.test(after);
  }
  // 中文裸词（方舟 / 万相）：直接受渠道选择/排除/改选动词支配，或处于独立边界且紧跟生成/不可用谓语（排除 诺亚方舟 / 世间万相 等名词修饰）。
  if (PROVIDER_SELECT_PREFIX_ZH.test(before) || PROVIDER_NEGATE_PREFIX_ZH.test(before) || PROVIDER_SUPERSEDED_PREFIX_ZH.test(before)) {
    return true;
  }
  if (PROVIDER_COLLOQUIAL_DECISION_PREFIX.test(before) && PROVIDER_COLLOQUIAL_DECISION_SUFFIX.test(after)) {
    return true;
  }
  if (/[\p{Script=Han}a-z0-9]$/u.test(before)) return false;
  return PROVIDER_GEN_SUFFIX_ZH.test(after) || PROVIDER_UNAVAILABLE_SUFFIX.test(after);
}

export function resolveRequestedVideoProviders(text: string): {
  allowed: { providerId: string; label: string }[];
  excluded: { providerId: string; label: string }[];
} {
  const byId = new Map(PROVIDER_SPECS.map(spec => [spec.providerId, { providerId: spec.providerId, label: spec.label }]));
  const selected = new Set<string>();
  const excluded = new Set<string>();

  for (const { text: clause, shotScoped } of splitDirectiveClauses(text)) {
    const conditional = CONDITIONAL_OR_CONCESSIVE_PREFIX.test(clause);
    const clauseSelected = new Set<string>();
    const clauseExcluded = new Set<string>();

    for (const spec of PROVIDER_SPECS) {
      type Hit = { index: number; end: number; explicit: boolean };
      const hits: Hit[] = [];
      for (const m of clause.matchAll(spec.explicit)) {
        hits.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, explicit: true });
      }
      if (spec.ambiguousBare) {
        for (const m of clause.matchAll(spec.ambiguousBare)) {
          const idx = m.index ?? 0;
          const end = idx + m[0].length;
          if (hits.some(h => idx >= h.index && end <= h.end)) continue;
          const before = clause.slice(0, idx);
          const after = clause.slice(end);
          if (isActionableBareMention(spec, before, after)) {
            hits.push({ index: idx, end, explicit: false });
          }
        }
      }
      hits.sort((a, b) => a.index - b.index);
      for (const hit of hits) {
        const before = clause.slice(0, hit.index);
        const after = clause.slice(hit.end);
        // 仅提及已有原片/旧素材（且非生成/选择动词引导）不锁新镜头渠道。
        if (
          EXISTING_CLIP_REF_SUFFIX.test(after)
          && (EXISTING_CLIP_REF_PREFIX.test(before) || (!PROVIDER_SELECT_PREFIX_ZH.test(before) && !PROVIDER_SELECT_PREFIX_EN.test(before)))
        ) {
          continue;
        }
        // Flow 用于纯配乐/背景音乐（如“用 Flow 做背景音乐”或“Flow Music”）时，不锁定视频渠道。
        if (spec.providerId === "flow-browser" && PROVIDER_MUSIC_ONLY_SUFFIX.test(after)) {
          continue;
        }
        const negatedByPrefix = PROVIDER_NEGATE_PREFIX_ZH.test(before)
          || PROVIDER_NEGATE_PREFIX_EN.test(before)
          || PROVIDER_SUPERSEDED_PREFIX_ZH.test(before);
        const reportIfUnavailable = PROVIDER_REPORT_IF_UNAVAILABLE_SUFFIX.test(after);
        const rejectedByStatus = !conditional
          && !reportIfUnavailable
          && PROVIDER_UNAVAILABLE_SUFFIX.test(after)
          && !PROVIDER_CONCESSIVE_SUFFIX.test(after);
        if (negatedByPrefix || rejectedByStatus) {
          clauseExcluded.add(spec.providerId);
          clauseSelected.delete(spec.providerId);
        } else if (!conditional) {
          clauseSelected.add(spec.providerId);
          clauseExcluded.delete(spec.providerId);
        }
      }
    }

    for (const id of clauseExcluded) {
      selected.delete(id);
      excluded.add(id);
    }
    if (clauseSelected.size > 0) {
      // 非分镜限定语境下的明确改选（如“先想用A，还是改用B”），清除此前未分镜的旧锁定。
      if (SELF_CORRECTION_SWITCH_CUE.test(clause) && !shotScoped && clauseExcluded.size === 0) {
        for (const prev of [...selected]) {
          if (!clauseSelected.has(prev)) selected.delete(prev);
        }
      }
      for (const id of clauseSelected) {
        selected.add(id);
        excluded.delete(id);
      }
    } else if (!conditional && SWITCH_TO_DEFAULT_CUE.test(clause)) {
      // 用户明确改用默认/其他可用模型：解除旧正向锁定，但保留已明确排除的渠道。
      selected.clear();
    }
  }

  return {
    allowed: [...selected].map(id => byId.get(id)!),
    excluded: [...excluded].map(id => byId.get(id)!),
  };
}

const EXPLICIT_IMAGE_REQUEST = /(?:(?:用|使用|按|基于|根据|拿着|照着|保留|保持|沿用|延续|带上?|绑定?|挂上?)(?:这|那|上面|刚才)?(?:几|两)?(?:张|幅)?(?:(?:人物|角色|主角|女主|男主|人像|场景|风格|分镜|产品|商品|服装)?参考图|首帧图?|尾帧图?|人物图|角色图|场景图|分镜图|上传的?图片?)|首尾帧|图生视频|\bi2v\b|\breference\s+images?\b|\bfirst[- ]frame\b)/i;
const EXPLICIT_ALL_SHOTS_IMAGE_REQUEST = /(?:(?:每(?:一)?(?:个|条|段)?(?:镜头?|分镜|片段|场景|幕)|(?:所有|全部|整批|每个|各)(?:的)?(?:镜头?|分镜|视频|片段)|全程)[^,。!?;；\n]{0,12}(?:都|均|全部|必须|一律|全)?[^,。!?;；\n]{0,8}(?:用|使用|带|绑|绑定|按|基于|挂|加|保留|保持|沿用|延续|走)(?:上|着)?(?:这|那)?(?:张|些|几张)?(?:(?:人物|角色|主角|女主|男主|人像|场景|风格|分镜|产品|商品|服装)?参考图|首帧图?|尾帧图?|人物图|角色图|场景图|分镜图|图|图生视频|\bi2v\b)|(?:every|all)\s+(?:the\s+)?(?:shots?|clips?|scenes?)\s+(?:must\s+|should\s+)?(?:use|bind|include|keep|follow|with)\s+(?:the\s+)?(?:reference|first[- ]frame|images?))/i;
const OP_PROMPT_IMAGE_CUE = /(?:参考图|首帧图?|尾帧图?|沿用[^,。!?;；\n]{0,4}图|按[^,。!?;；\n]{0,4}图|照着[^,。!?;；\n]{0,4}图|\breference\s+images?\b|\bfirst[- ]frame\b)/i;
const CHARACTER_IMAGE_CONTEXT_CUE = /(?:人物(?:参考)?图|角色(?:参考)?图|主角(?:参考)?图|女主(?:参考)?图|男主(?:参考)?图|人像|肖像|人物一致性|角色一致性|\b(?:character|hero|heroine|protagonist|portrait|person|avatar)\b)/i;
const EXPLICIT_NO_CHARACTER_SHOT = /(?:无人(?:物|空镜|场景|风景)?|无角色|不含(?:人物|角色|主角)|不出现(?:人物|角色|主角)|纯空镜|纯风景|空镜转场|\bno\s+(?:people|person|characters?|humans?)\b)/i;
const GENERIC_CHARACTER_SHOT_CUE = /(?:主角|女主|男主|主人公|(?<!无)人物|(?<!无)角色|女孩|男孩|少女|少年|女子|男子|女人|男人|女生|男生|她|(?<!其)他|\b(?:protagonist|hero|heroine|character|girl|boy|woman|man)\b)/i;
const EXPLICIT_GAP_REQUEST = /(?:(?:只|仅|只需|只要)(?:补|补拍|补生|补齐|生成|采购)(?:这|那)?(?:一|1)?(?:个|条|段|镜)?(?:缺失的?|缺口)?\s*(\d{1,2})\s*(?:秒|s\b)|补(?:拍|齐|一个|一段)?(?:缺失的?|缺口)?(?:镜头|画面|片段)[^,。!?;；\n]{0,10}(\d{1,2})\s*(?:秒|s\b)|不要(?:按|重买|重新买|采购)整(?:片|条)(?:时长)?[^,。!?;；\n]{0,16}(\d{1,2})\s*(?:秒|s\b))/i;
const EXPLICIT_GAP_MEMORY_CUE = /(?:只补(?:缺口|缺失|这?一镜)|补齐缺失的?(?:那一镜|缺口镜头)|单镜缺口|不要按整片(?:时长)?采购)/;
const EXPLICIT_WARDROBE_OVERRIDE = /(?:换装|换(?:一套|件|身|成)?(?:衣服|服装|造型|穿搭)|改(?:一下|变)?(?:衣着|造型|服装|穿搭)|更换(?:服装|造型|衣着)|改穿|换成穿|造型改(?:成|为)|衣着改(?:成|为)|穿别的|去掉[^,。!?;；\n]{0,8}(?:耳机|衬衫|外套|帽子|短裤|上衣|冲锋衣)|不(?:穿|戴)[^,。!?;；\n]{0,8}(?:耳机|衬衫|外套|帽子|短裤|上衣|冲锋衣)|change\s+(?:clothes|outfit|wardrobe|costume))/i;
const EXPLICIT_DIALOGUE_OVERRIDE = /(?:改(?:一下)?(?:台词|对白|旁白)|换(?:一句|一段)?(?:台词|对白|旁白)|重写(?:台词|对白|旁白)|(?:台词|对白|旁白)改(?:成|为)|删(?:掉|除)[^,。!?;；\n]{0,8}(?:台词|对白|旁白)|change\s+(?:dialogue|lines|script))/i;
const EXPLICIT_SAMPLE_RISK_CUE = /(?:参考图(?:有)?风险|参考图[^,。!?;；\n]{0,10}(?:风险|不稳|怕崩|怕变形|怕跑偏|不确定)|(?:人物|主体|角色)一致性(?:有风险|不确定)|先(?:出|跑|做|给)(?:个|一条|一段)?小样|先验证小样|\bsample\s+first\b)/i;
const EXPLICIT_FREE_FIRST_CUE = /(?:免费素材优先|先(?:找|搜|查|检索|复用)(?:免费素材|已有素材)|能用免费素材(?:就)?先用|先复用(?:已有素材)?再补缺|b-?roll(?:先)?用免费素材|\bfree\s+stock\s+first\b)/i;
const EXPLICIT_FREE_EXHAUSTED_WAIVER = /(?:免费素材(?:不够|不合适|没找到|用不上)|没找到合适的?免费素材|跳过免费素材|不用找免费素材|直接(?:付费)?生成)/i;

function normalizeMatchText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。！？、；：“”‘’"'.,!?;:()（）【】[\]·\-—_]+/g, "");
}

function splitWardrobeTokens(wardrobe: string): string[] {
  const byPunct = wardrobe
    .split(/[、,，;；/+\n]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
  if (byPunct.length > 1) return byPunct;
  const bySpace = wardrobe
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
  if (bySpace.length > 1) return bySpace;
  const trimmed = wardrobe.trim();
  return trimmed ? [trimmed] : [];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function promptInvolvesCharacter(
  op: OperationRequest,
  combinedPrompt: string,
  character: DirectorCharacterMemory,
  totalCharacters: number,
): boolean {
  if (
    character.name
    && combinedPrompt.includes(character.name)
    && !new RegExp(`(?:不含|不出现|无|没有)${escapeRegExp(character.name)}`).test(combinedPrompt)
  ) {
    return true;
  }
  if (character.referenceArtifactId || character.referenceRevisionId) {
    const usesCharRef = op.inputs.some(
      inp => inp.kind === "artifact_revision"
        && ((character.referenceArtifactId && inp.artifactId === character.referenceArtifactId)
          || (character.referenceRevisionId && inp.revisionId === character.referenceRevisionId)),
    );
    if (usesCharRef) return true;
  }
  if (totalCharacters === 1 && !EXPLICIT_NO_CHARACTER_SHOT.test(combinedPrompt) && GENERIC_CHARACTER_SHOT_CUE.test(combinedPrompt)) {
    return true;
  }
  return false;
}

function shotLabelAliases(label: string): string[] {
  const trimmed = label.trim();
  if (!trimmed) return [];
  const aliases = new Set<string>([normalizeMatchText(trimmed)]);
  const numMatch = /(?:镜头|分镜|第)\s*(\d+)\s*镜?/.exec(trimmed) ?? /shot\s*[-_ ]?(\d+)/i.exec(trimmed);
  if (numMatch) {
    const n = numMatch[1]!;
    aliases.add(`镜头${n}`);
    aliases.add(`第${n}镜`);
    aliases.add(`分镜${n}`);
    aliases.add(`shot${n}`);
  }
  return [...aliases];
}

export function assertPreExpandDirectorGuards(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  actionSourceMessageId: string,
  rawSpec: ToolProductionIntent,
  catalog: QuoteCatalog,
): void {
  const message = getMessageRow(db, scope.ownerId, actionSourceMessageId);
  if (!message || message.role !== "user") return;
  const cleaned = stripQuoted(message.text);
  const videoOps = rawSpec.operations.filter((op): op is Extract<ToolProductionIntent["operations"][number], { kind: "video" }> => op.kind === "video");
  if (videoOps.length === 0) return;

  // 0) 单镜多候选防暗重复：仅在用户本轮明确要求 2–4 个版本/候选时才允许 outputCount > 1 或同镜重复操作。
  const multiCountOps = videoOps.filter(op => (op.parameters.outputCount ?? 1) > 1);
  const candidateIntent = detectMultiCandidateIntent(cleaned);
  if (multiCountOps.length > 0) {
    if (!candidateIntent.requested) {
      throw new AgentToolError(
        "INVALID_INPUT",
        "本轮未明确要求单镜生成多个候选版本，默认仅生成 1 条（outputCount=1）；严禁暗自重复生成。需要多版本对比时请由用户明确指定 2–4 个版本。",
      );
    }
    const requestedCount = multiCountOps[0]!.parameters.outputCount!;
    if (candidateIntent.explicitCount !== null && requestedCount !== candidateIntent.explicitCount) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `本轮用户明确要求 ${candidateIntent.explicitCount} 个候选版本，但提案传入了 outputCount=${requestedCount}；请严格按用户要求的版本数提交。`,
      );
    }
  } else if (videoOps.length > 1 && !candidateIntent.requested) {
    // 防止绕过 outputCount，暗自提交完全相同的视频操作副本。
    const signatures = new Set(videoOps.map(op => canonicalJson({ model: op.model, inputs: op.inputs, parameters: op.parameters })));
    if (signatures.size < videoOps.length) {
      throw new AgentToolError(
        "INVALID_INPUT",
        "检测到同一提案中存在完全重复的视频镜头操作，且本轮未明确要求多候选版本；已拒绝暗自重复生成。",
      );
    }
  }

  // 1) 单镜缺口而非整片时长采购
  const gapMatch = EXPLICIT_GAP_REQUEST.exec(cleaned);
  let explicitGapSec: number | null = gapMatch ? Number(gapMatch[1] ?? gapMatch[2] ?? gapMatch[3]) : null;
  if (explicitGapSec === null && rawSpec.workId && EXPLICIT_GAP_MEMORY_CUE.test(cleaned)) {
    const stored = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, rawSpec.workId);
    const gaps = stored?.memory.shots.filter(s => s.sourceKind === "gap") ?? [];
    if (gaps.length === 1) explicitGapSec = gaps[0]!.durationSeconds;
    else if (stored?.memory.goal?.targetDurationSeconds) {
      const view = readWorkDirectorView(db, scope.ownerId, scope.conversationId, rawSpec.workId);
      if (view.sourceProgress.readyVideoMs > 0 && view.sourceProgress.remainingGapSeconds
        && view.sourceProgress.remainingGapSeconds < stored.memory.goal.targetDurationSeconds) {
        explicitGapSec = view.sourceProgress.remainingGapSeconds;
      }
    }
  }
  if (explicitGapSec !== null && Number.isFinite(explicitGapSec) && explicitGapSec > 0) {
    const totalRequestedSec = videoOps.reduce((sum, op) => sum + op.parameters.durationSeconds, 0);
    const cap = videoOps.length === 1 && videoOps[0]!.model.providerId === "flow-browser" ? Math.max(15, explicitGapSec) : explicitGapSec;
    if (videoOps.length > 1 || totalRequestedSec > cap) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `当前只需采购单个缺口镜头（目标 ${explicitGapSec} 秒），请仅准备 1 条缺口视频操作并按缺口秒数提交（Flow 单镜可填 ${explicitGapSec} 秒对应 1 条 15 秒原片），不要按整片总时长整批采购。`,
      );
    }
  }

  // 2) 指定模型不可用不暗换（支持明确选择、改选与否定语境，避免普通词如 water flow / 诺亚方舟 / 世间万相误锁）
  const { allowed: named, excluded } = resolveRequestedVideoProviders(cleaned);
  if (excluded.length > 0) {
    const excludedById = new Map(excluded.map(p => [p.providerId, p.label]));
    const forbidden = videoOps.find(op => excludedById.has(op.model.providerId));
    if (forbidden) {
      throw new AgentToolError(
        "CAPABILITY_UNAVAILABLE",
        `本轮已明确排除或放弃视频渠道「${excludedById.get(forbidden.model.providerId)}」，不能继续提交该渠道提案；请改用用户指定或默认可用的视频模型。`,
      );
    }
  }
  if (named.length > 0) {
    const allowedIds = new Set(named.map(p => p.providerId));
    const mismatched = videoOps.find(op => !allowedIds.has(op.model.providerId));
    if (mismatched) {
      const labels = named.map(p => p.label).join(" / ");
      const configuredNamed = Object.values(catalog).some(entry => entry.binding && allowedIds.has(entry.binding.providerId));
      throw new AgentToolError(
        "CAPABILITY_UNAVAILABLE",
        configuredNamed
          ? `本轮已明确指定视频渠道「${labels}」，不能暗自改换为其他厂商（${mismatched.model.providerId}）提交提案；请按指定渠道绑定，或由用户明确改选。`
          : `本轮明确指定的视频渠道「${labels}」当前未启用或不可用，不能暗自替换其他厂商（${mismatched.model.providerId}）或丢弃参考图；请向用户如实说明并列出当前可用通道供改选。`,
      );
    }
  }
}

export function assertPostBindDirectorGuards(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  actionSourceMessageId: string,
  intent: ProductionIntent,
  enabledFreeKinds: readonly string[] = [],
): { trackedRiskKeys: string[]; isSmallSample: boolean } {
  const message = getMessageRow(db, scope.ownerId, actionSourceMessageId);
  if (!message || message.role !== "user") return { trackedRiskKeys: [], isSmallSample: false };
  const cleaned = stripQuoted(message.text);
  const videoOps = intent.operations.filter((op): op is Extract<OperationRequest, { kind: "video" }> => op.kind === "video");
  const speechOps = intent.operations.filter((op): op is Extract<OperationRequest, { kind: "speech" }> => op.kind === "speech");
  const stored = intent.workId ? readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, intent.workId) : null;

  // 1) 不丢图保护：允许同提案内按镜混用（角色/带图镜头已绑图、无人空镜/转场不需图），
  // 但仍严格拦截全批丢图、用户明说每镜绑定时漏图、角色镜头遗漏参考图及不支持参考图模型的丢图降级。
  if (videoOps.length > 0 && !hasFullBatchDropImageWaiver(cleaned)) {
    const uploads = message.uploads_json ? JSON.parse(message.uploads_json) as { mimeType?: string; name?: string; fileName?: string }[] : [];
    const uploadedImages = uploads.filter(u => typeof u.mimeType === "string" && u.mimeType.startsWith("image/"));
    const hasUploadedImage = uploadedImages.length > 0;
    const refs = JSON.parse(message.references_json) as { artifacts?: { artifactId: string }[] };
    const referencedImageTitles: string[] = [];
    for (const ref of refs.artifacts ?? []) {
      const row = stmt(db, "SELECT kind, title FROM artifacts WHERE id = ? AND owner_id = ? AND conversation_id = ?")
        .get(ref.artifactId, scope.ownerId, scope.conversationId) as { kind: string; title: string } | undefined;
      if (row?.kind === "image") referencedImageTitles.push(row.title);
    }
    const hasReferencedImage = referencedImageTitles.length > 0;
    if (hasUploadedImage || hasReferencedImage || EXPLICIT_IMAGE_REQUEST.test(cleaned) || EXPLICIT_ALL_SHOTS_IMAGE_REQUEST.test(cleaned)) {
      const imageProducerIds = new Set(intent.operations.filter(op => op.kind === "image").map(op => op.operationId));
      const hasBoundImage = (op: Extract<OperationRequest, { kind: "video" }>): boolean =>
        videoImageSlots(op.parameters).length > 0
        || op.inputs.some(inp => inp.kind === "operation_output" && imageProducerIds.has(inp.producerOperationId));
      // Flow 源视频编辑/延伸本身以 sourceVideoSlot 作为视觉锚点且协议禁止与图片混用，不得将其原片输入误判为丢图。
      const hasBoundVisual = (op: Extract<OperationRequest, { kind: "video" }>): boolean =>
        hasBoundImage(op) || hasFlowSourceVideo(op.parameters);
      const boundOps = videoOps.filter(hasBoundVisual);
      const unboundOps = videoOps.filter(op => !hasBoundVisual(op));
      const opPrompt = (op: Extract<OperationRequest, { kind: "video" }>): string =>
        op.inputs.flatMap(inp => inp.kind === "text" ? [inp.text] : []).join("\n");

      const throwDroppedImage = (droppedOp: Extract<OperationRequest, { kind: "video" }>, detail: string): never => {
        const supportsImages = videoImageFeatures(droppedOp.model.modelId).length > 0;
        throw new AgentToolError(
          supportsImages ? "INVALID_INPUT" : "CAPABILITY_UNAVAILABLE",
          supportsImages
            ? `${detail}；请在 inputs 与 firstFrameSlot / referenceImageSlots 中绑定对应图片，或等用户明确放弃参考图。`
            : `${detail}，而所选视频型号（${droppedOp.model.modelId}）不支持参考图；已拒绝丢图降级为纯文生视频，请改用支持参考图的已启用模型或由用户明确放弃参考图。`,
        );
      };

      if (boundOps.length === 0 && unboundOps.length > 0) {
        throwDroppedImage(
          unboundOps[0]!,
          "当前消息携带或要求使用参考图/首帧图，视频操作不能整批丢弃图片转为纯文生视频",
        );
      }

      if (unboundOps.length > 0 && EXPLICIT_ALL_SHOTS_IMAGE_REQUEST.test(cleaned)) {
        throwDroppedImage(
          unboundOps[0]!,
          `本轮明确要求每个镜头都绑定参考图/首帧图，镜头（${unboundOps[0]!.operationId}）不能遗漏图片`,
        );
      }

      if (unboundOps.length > 0) {
        const characters = stored?.memory.characters ?? [];
        const imageNames = [
          ...referencedImageTitles,
          ...uploadedImages.flatMap(u => [u.name, u.fileName].filter((s): s is string => typeof s === "string")),
        ];
        const hasCharacterImageContext = characters.length > 0
          || CHARACTER_IMAGE_CONTEXT_CUE.test(cleaned)
          || imageNames.some(name => CHARACTER_IMAGE_CONTEXT_CUE.test(name))
          || boundOps.some(op => {
            const p = opPrompt(op);
            return Boolean(p) && !EXPLICIT_NO_CHARACTER_SHOT.test(p) && GENERIC_CHARACTER_SHOT_CUE.test(p);
          });

        for (const op of unboundOps) {
          const combined = opPrompt(op);
          if (OP_PROMPT_IMAGE_CUE.test(combined)) {
            throwDroppedImage(op, `镜头（${op.operationId}）提示词要求使用参考图/首帧图，但未绑定图片`);
          }
          const hitsKnownCharacter = characters.some(ch => promptInvolvesCharacter(op, combined, ch, characters.length));
          const hitsGenericCharacter = hasCharacterImageContext
            && Boolean(combined)
            && !EXPLICIT_NO_CHARACTER_SHOT.test(combined)
            && GENERIC_CHARACTER_SHOT_CUE.test(combined);
          if (hitsKnownCharacter || hitsGenericCharacter) {
            throwDroppedImage(op, `角色镜头（${op.operationId}）遗漏参考图（同提案仅允许无人空镜或转场不带参考图）`);
          }
        }
      }
    }
  }

  // 2) 参考图风险先小样
  const trackedRiskKeys: string[] = [];
  let isSmallSample = false;
  const imageVideoOps = videoOps.filter(op => videoImageSlots(op.parameters).length > 0);
  if (imageVideoOps.length > 0 && !EXPLICIT_SKIP_SAMPLE_WAIVER.test(cleaned)) {
    const usedKeys = new Set<string>();
    for (const op of imageVideoOps) {
      for (const { slot } of videoImageSlots(op.parameters)) {
        const ref = op.inputs[slot];
        if (ref?.kind === "blob") usedKeys.add(ref.blobId);
        else if (ref?.kind === "artifact_revision") usedKeys.add(`${ref.artifactId}:${ref.revisionId}`);
      }
    }
    const hasRisk = (stored?.memory.referenceSamples ?? []).some(s => s.status !== "approved" && usedKeys.has(s.referenceKey))
      || EXPLICIT_SAMPLE_RISK_CUE.test(cleaned);
    if (hasRisk) {
      const singleOp = videoOps.length === 1 ? videoOps[0]! : null;
      const isFlowSingleSample = Boolean(
        singleOp
        && intent.purpose === "draft"
        && singleOp.model.providerId === "flow-browser"
        && (singleOp.parameters.outputCount ?? 1) === 1
        && singleOp.parameters.durationSeconds <= 15,
      );
      const isNonFlowSmallSample = Boolean(
        singleOp
        && intent.purpose === "draft"
        && singleOp.model.providerId !== "flow-browser"
        && (singleOp.parameters.outputCount ?? 1) === 1
        && singleOp.parameters.durationSeconds <= 6,
      );
      if (!isFlowSingleSample && !isNonFlowSmallSample) {
        const flowOnly = videoOps.every(op => op.model.providerId === "flow-browser");
        throw new AgentToolError(
          "INVALID_INPUT",
          flowOnly
            ? "所选参考图存在一致性/画面风险且尚未通过小样验证：Flow 渠道请先准备 1 条小样（1 镜、单候选、最长 15 秒、purpose=\"draft\"）验证参考图效果，待用户确认小样后再提交多镜、多候选或整批制作；若用户明确要求跳过小样直接全量生成可再提交。"
            : "所选参考图存在一致性/画面风险且尚未通过小样验证：请先准备 1 条短小样（1 镜、≤6 秒、purpose=\"draft\"；若为 Flow 渠道须 1 镜、单候选、最长 15 秒 draft）验证参考图效果，待用户确认小样后再提交整批制作；若用户明确要求跳过小样直接全量生成可再提交。",
        );
      }
      isSmallSample = true;
      trackedRiskKeys.push(...usedKeys);
    }
  }

  // 3) 保留同作品固定人物衣着与固定对白（全要素必保、分镜独立、不强求无关镜头重复）
  if (stored) {
    if (stored.memory.characters.length > 0 && !EXPLICIT_WARDROBE_OVERRIDE.test(cleaned)) {
      for (const op of intent.operations.filter(o => o.kind === "video" || o.kind === "image")) {
        const combined = op.inputs.flatMap(inp => inp.kind === "text" ? [inp.text] : []).join("\n");
        if (!combined) continue;
        const normCombined = normalizeMatchText(combined);
        for (const character of stored.memory.characters) {
          if (!promptInvolvesCharacter(op, combined, character, stored.memory.characters.length)) continue;
          const tokens = splitWardrobeTokens(character.wardrobe);
          const missing = tokens.filter(token => !normCombined.includes(normalizeMatchText(token)));
          if (missing.length > 0) {
            throw new AgentToolError(
              "INVALID_INPUT",
              `本作品已锁定人物「${character.name}」的固定衣着（${character.wardrobe}），当前镜头提示词缺少衣着要素：${missing.join("、")}；请保留全部固定衣着后再提交提案，或先由用户明确变更造型。`,
            );
          }
        }
      }
    }

    if (stored.memory.dialogues.length > 0 && !EXPLICIT_DIALOGUE_OVERRIDE.test(cleaned) && speechOps.length > 0) {
      const opTexts = speechOps.map(op => ({
        opId: op.operationId,
        norm: normalizeMatchText(op.inputs.flatMap(inp => inp.kind === "text" ? [inp.text] : []).join("\n")),
      })).filter(item => item.norm.length > 0);
      if (opTexts.length > 0) {
        const allNormSpeech = opTexts.map(item => item.norm).join("");
        const validDialogues = stored.memory.dialogues
          .map(d => ({ ...d, normLine: normalizeMatchText(d.line) }))
          .filter(d => d.normLine.length > 0);

        if (validDialogues.length > 0) {
          // 按 shotLabel 分组（无 shotLabel 归入默认组 "__default__"），实现分镜独立校验。
          const groups = new Map<string, typeof validDialogues>();
          for (const d of validDialogues) {
            const key = d.shotLabel ? normalizeMatchText(d.shotLabel) : "__default__";
            const list = groups.get(key) ?? [];
            list.push(d);
            groups.set(key, list);
          }

          // 检查本轮用户消息或提案标题/范围是否明确指向特定分镜标签。
          const targetHints = normalizeMatchText(`${cleaned} ${intent.title} ${intent.scope} ${speechOps.map(o => o.operationId).join(" ")}`);
          const targetedKeys = [...groups.keys()].filter(key => {
            if (key === "__default__") return false;
            const sample = groups.get(key)![0]!;
            return shotLabelAliases(sample.shotLabel ?? "").some(alias => targetHints.includes(alias));
          });

          if (targetedKeys.length > 0) {
            // 明确针对指定分镜补配音：该分镜下全部必保台词必须完整保留，不强求无关分镜重复。
            const required = targetedKeys.flatMap(key => groups.get(key)!);
            const missing = required.filter(d => !allNormSpeech.includes(d.normLine));
            if (missing.length > 0) {
              throw new AgentToolError(
                "INVALID_INPUT",
                `当前分镜已锁定固定对白/旁白，缺少必保台词：「${missing.map(d => d.line).join("」；「")}」；请完整保留固定对白或先由用户明确改词。`,
              );
            }
          } else if (groups.size === 1) {
            // 单组/整片必保台词：必须全部保留，不允许只留其中一句而篡改或丢弃其他句。
            const missing = validDialogues.filter(d => !allNormSpeech.includes(d.normLine));
            if (missing.length > 0) {
              throw new AgentToolError(
                "INVALID_INPUT",
                `本作品已锁定固定对白/旁白，当前配音缺少必保台词：「${missing.map(d => d.line).join("」；「")}」；请完整保留全部固定对白或先由用户明确改词。`,
              );
            }
          } else {
            // 多个分镜组且未在文案中显式点名镜号：
            // 1) 若提交的配音条数覆盖全部组数（整片批量配音），要求全部必保台词均完整保留；
            // 2) 若仅补其中局部几镜，则每一条配音都必须完整覆盖对应分镜组的全部必保台词（不能同一分镜只留一半）。
            const allCovered = validDialogues.every(d => allNormSpeech.includes(d.normLine));
            if (!allCovered) {
              if (opTexts.length >= groups.size) {
                const missing = validDialogues.filter(d => !allNormSpeech.includes(d.normLine));
                throw new AgentToolError(
                  "INVALID_INPUT",
                  `本作品已锁定多镜固定对白/旁白，当前配音缺少必保台词：「${missing.map(d => d.line).join("」；「")}」；请完整保留或先由用户明确改词。`,
                );
              }
              const groupValues = [...groups.values()];
              const everyOpMatchesCompleteGroup = opTexts.every(opItem =>
                groupValues.some(groupLines => groupLines.every(d => opItem.norm.includes(d.normLine))),
              );
              if (!everyOpMatchesCompleteGroup) {
                const sampleLines = validDialogues.map(d => `${d.shotLabel ? `[${d.shotLabel}] ` : ""}${d.line}`).join("；");
                throw new AgentToolError(
                  "INVALID_INPUT",
                  `本作品已锁定分镜固定对白/旁白（${sampleLines}），当前配音未完整保留对应分镜的全部必保台词；请保持原台词完整或先由用户明确改词。`,
                );
              }
            }
          }
        }
      }
    }
  }

  // 4) 适用范围免费素材先复用和搜索再补缺（按当前作品隔离，不把其他作品已搜/已采免费素材误算进当前作品）
  const freeFirstActive = EXPLICIT_FREE_FIRST_CUE.test(cleaned)
    || Boolean(stored?.memory.constraints.some(c => /免费素材优先|先复用.*免费|free_stock_first/i.test(c)));
  if (freeFirstActive && !EXPLICIT_FREE_EXHAUSTED_WAIVER.test(cleaned)) {
    const enabledKinds = new Set(enabledFreeKinds);
    const viewForWork = intent.workId
      ? readWorkDirectorView(db, scope.ownerId, scope.conversationId, intent.workId, enabledFreeKinds)
      : null;
    const searchedKinds = viewForWork
      ? new Set(viewForWork.sourceProgress.freeSearchKindsDone)
      : new Set(
          (stmt(db, "SELECT DISTINCT json_extract(query_json, '$.kind') AS kind FROM material_search_batches WHERE owner_id = ? AND conversation_id = ?")
            .all(scope.ownerId, scope.conversationId) as { kind: string | null }[])
            .map(r => r.kind)
            .filter((k): k is string => Boolean(k)),
        );
    const hasReusable = (mediaKind: "video" | "image" | "audio"): boolean => {
      if (intent.operations.some(op => op.inputs.some(inp => inp.kind === "blob" || inp.kind === "artifact_revision"))) {
        return true;
      }
      if (viewForWork) {
        return viewForWork.sourceProgress.readySources.some(s => s.sourceKind === "free_stock" && s.mediaKind === mediaKind);
      }
      return (stmt(db, "SELECT COUNT(*) FROM material_candidates WHERE owner_id = ? AND conversation_id = ? AND kind = ? AND imported_blob_id IS NOT NULL")
        .pluck().get(scope.ownerId, scope.conversationId, mediaKind) as number) > 0;
    };

    for (const op of intent.operations) {
      if (op.kind === "render" || op.kind === "speech") continue;
      if (op.kind === "video" && videoImageSlots(op.parameters).length > 0) continue;
      const targetKind: "video" | "image" | "audio" = op.kind === "music" ? "audio" : op.kind;
      if (!enabledKinds.has(targetKind) || searchedKinds.has(targetKind) || hasReusable(targetKind)) continue;
      throw new AgentToolError(
        "INVALID_INPUT",
        `当前作品启用了适用范围免费素材优先约束，且已配置可用的免费${targetKind === "video" ? "视频" : targetKind === "image" ? "图片" : "音乐"}素材渠道；请先核对复用已有素材或调用 search_materials 检索免费素材，确有缺口后再提交生成提案。`,
      );
    }
  }

  return { trackedRiskKeys, isSmallSample };
}

export function recordReferenceSampleProposal(
  db: AgentDatabase,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  referenceKeys: readonly string[],
  proposalId: string,
  sourceMessageId: string,
): void {
  if (referenceKeys.length === 0) return;
  upsertWorkDirectorMemory(
    db,
    now,
    scope,
    {
      workId: scope.workId,
      mode: "merge",
      referenceSamples: referenceKeys.map(referenceKey => ({
        referenceKey,
        riskNote: "参考图风险小样验证中",
        sampleProposalId: proposalId,
        status: "pending_sample" as const,
      })),
    },
    sourceMessageId,
  );
}
