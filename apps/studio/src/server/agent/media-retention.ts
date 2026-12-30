import type { AgentDatabase } from "./db.js";
import { getRevisionRow } from "./artifact-store.js";
import { parseCreationState } from "./creative-work.js";
import { retainedVideoMaterials } from "./library-materials.js";
import { checkCommandReceipt, storeCommandReceipt } from "./conversation-store.js";
import { AgentError } from "./errors.js";
import { parseAttemptAdditionalOutputs } from "./flow-browser-media.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { AgentClock } from "./util.js";
import type { ArtifactRevision, CleanupStorage, RevisionRef, StorageCleanupReceipt, StorageUsage } from "../../shared/agent/generated/contracts.js";

type LiveBlob = { id: string; digest: string; size_bytes: number; created_at: string; shared: number; conv_archived: number };
const DAY = 86_400_000;

export function mediaRetentionDays(raw: string | undefined): number {
  if (raw === undefined) return 30;
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days < 1 || days > 36_500) throw new Error("FRAME_MEDIA_RETENTION_DAYS 须为 1 至 36500 之间的整数。");
  return days;
}

function protectedBlobs(db: AgentDatabase, ownerId: string, cutoff: string, now: string) {
  const finals = new Set<string>(), drafts = new Set<string>();
  function pin(target: Set<string>) {
    const visited = new Set<string>();
    function revision(ref: RevisionRef) {
      if (visited.has(ref.revisionId)) return;
      visited.add(ref.revisionId);
      const row = getRevisionRow(db, ref.artifactId, ref.revisionId);
      if (!row) return;
      const content = JSON.parse(row.content_json) as ArtifactRevision["content"];
      if (content.format === "file" || content.format === "media") target.add(content.blobId);
      if (content.format === "image_set") {
        for (const card of content.items) {
          target.add(card.blobId);
          if (card.sourceRevision) revision(card.sourceRevision);
        }
      }
      if (content.format === "markdown" && content.embeddedMedia) {
        for (const embedded of content.embeddedMedia) {
          target.add(embedded.blobId);
          revision({ artifactId: embedded.artifactId, revisionId: embedded.revisionId });
        }
      }
      if (content.format === "media" && content.upload?.firstFrame) target.add(content.upload.firstFrame.blobId);
      if (content.format === "media" && content.upload?.previewBlobId) target.add(content.upload.previewBlobId);
      if (content.format === "subtitles") revision(content.source);
      if (content.format === "media" && content.subtitles) {
        revision(content.subtitles.track);
        for (const track of content.subtitles.otherTracks ?? []) revision(track);
      }
      if (content.format === "project") {
        for (const file of content.files) target.add(file.blobId);
        for (const input of content.sourceRevisions) revision(input);
      }
      if (row.creation_binding_json) {
        const binding = JSON.parse(row.creation_binding_json) as Partial<NonNullable<ArtifactRevision["creationBinding"]>>;
        if (binding.adoptedFrom) revision(binding.adoptedFrom);
        if (binding.projectRevision) revision(binding.projectRevision);
        for (const project of binding.projectRevisions ?? []) revision(project);
        for (const source of binding.inputSources ?? []) if (source.kind === "artifact_revision") revision(source);
        for (const input of binding.reviewInputs ?? []) if (input.source.kind === "artifact_revision") revision(input.source);
      }
    }
    return revision;
  }
  const pinFinal = pin(finals), pinDraft = pin(drafts);
  const pendingEdits = db.prepare(`SELECT j.job_json, (SELECT decision_json FROM edit_decisions WHERE job_id=j.id ORDER BY version DESC LIMIT 1) AS decision_json
    FROM edit_jobs j JOIN conversations c ON c.id=j.conversation_id
    WHERE j.owner_id=? AND c.archived_at IS NULL AND j.state IN ('queued','running','ready','failed')`).all(ownerId) as { job_json: string; decision_json: string | null }[];
  for (const row of pendingEdits) {
    const job: import("../../shared/agent/generated/contracts.js").EditJob = JSON.parse(row.job_json);
    for (const source of job.sources) {
      pinDraft(source.ref);
      drafts.add(source.blobId);
      drafts.add(source.previewBlobId);
    }
    if (job.derivedFrom) {
      pinDraft(job.derivedFrom.baseVideo);
      pinDraft(job.derivedFrom.plan);
    }
    if (row.decision_json) {
      const decision: import("../../shared/agent/generated/contracts.js").EditDecision = JSON.parse(row.decision_json);
      for (const caption of decision.captions) pinDraft(caption);
    }
  }
  const confirmations = db.prepare(`SELECT r.action, r.subject_json, (c.archived_at IS NOT NULL) AS conv_archived
      FROM work_review_confirmations r LEFT JOIN conversations c ON c.id = r.conversation_id
     WHERE r.owner_id=?
    UNION ALL
    SELECT s.action, s.subject_json, (c.archived_at IS NOT NULL) AS conv_archived
      FROM work_stage_confirmations s LEFT JOIN conversations c ON c.id = s.conversation_id
     WHERE s.owner_id=?`).all(ownerId, ownerId) as { action: string; subject_json: string; conv_archived: number }[];
  const finalized = new Set<string>();
  for (const row of confirmations) {
    const ref = JSON.parse(row.subject_json) as Partial<RevisionRef>;
    if (!ref.artifactId || !ref.revisionId) continue;
    const revision = { artifactId: ref.artifactId, revisionId: ref.revisionId };
    if (row.action !== "finalize_video") {
      if (!row.conv_archived) pinDraft(revision);
      continue;
    }
    if (finalized.has(ref.revisionId)) continue;
    finalized.add(ref.revisionId);
    pinFinal(revision);
    const { materials, projects } = retainedVideoMaterials(db, ownerId, revision);
    for (const project of projects) pinFinal(project);
    for (const { source } of materials) {
      if ("blobId" in source) finals.add(source.blobId);
      else pinFinal(source);
    }
  }
  const works = db.prepare(`SELECT w.creation_state_json
      FROM works w JOIN conversations c ON c.id = w.conversation_id
     WHERE w.owner_id=? AND c.archived_at IS NULL AND w.creation_state_json IS NOT NULL`).all(ownerId) as { creation_state_json: string }[];
  for (const work of works) for (const group of parseCreationState(work).groups) for (const item of group.items) {
    for (const source of [item.approved, item.draft]) if (source?.kind === "artifact_revision") pinDraft(source);
  }
  // 刚创建的新修订也可能使用一个月前的同字节文件；按两个年龄中较新者保留（已归档/删除的会话不再按近期窗口固定）。
  const recent = db.prepare(`SELECT r.artifact_id AS artifactId,r.id AS revisionId
      FROM artifacts a
      JOIN artifact_revisions r ON r.artifact_id=a.id
      JOIN conversations c ON c.id=a.conversation_id
    WHERE a.owner_id=? AND c.archived_at IS NULL AND (r.created_at>=? OR (a.work_id IS NULL AND a.head_revision_id=r.id))
      AND (a.kind NOT IN ('script','analysis','prompt') OR json_extract(r.content_json, '$.embeddedMedia[0]') IS NOT NULL)`)
    .all(ownerId, cutoff) as RevisionRef[];
  for (const revision of recent) pinDraft(revision);
  // 只有在途运行的冻结输入与产出受保护：账单对账只读写 SQLite、不读这些文件，
  // 未对账状态不应阻止终态运行的超龄草稿释放磁盘。
  const active = db.prepare(`SELECT r.id,s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id=r.snapshot_id
    WHERE r.owner_id=? AND r.state IN ('queued','running','unknown','cancel_requested')`).all(ownerId) as { id: string; spec_json: string }[];
  const frozenRefs = db.prepare("SELECT DISTINCT key,atom FROM json_tree(?) WHERE key IN ('blobId','revisionId') AND type='text'");
  const revisionOwner = db.prepare("SELECT a.id FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id WHERE r.id=? AND a.owner_id=?");
  const outputs = db.prepare(`SELECT output_blob_id AS id FROM production_operations WHERE run_id=? AND output_blob_id IS NOT NULL
    UNION SELECT o.blob_id FROM production_attempt_outputs o JOIN production_attempts a ON a.id=o.attempt_id WHERE a.run_id=? AND o.blob_id IS NOT NULL`);
  const activeAttemptDetails = db.prepare(
    `SELECT o.detail FROM production_attempt_outputs o JOIN production_attempts a ON a.id=o.attempt_id
      WHERE a.run_id=? AND o.detail IS NOT NULL`,
  );
  const liveOwnerMediaBlob = db.prepare(
    `SELECT id FROM production_blobs
      WHERE id = ? AND owner_id = ? AND digest = ? AND purged_at IS NULL
        AND (mime_type LIKE 'video/%' OR mime_type LIKE 'image/%' OR mime_type LIKE 'audio/%')`,
  );
  for (const run of active) {
    for (const row of frozenRefs.all(run.spec_json) as { key: string; atom: string }[]) {
      if (row.key === "blobId") drafts.add(row.atom);
      else {
        const artifact = revisionOwner.get(row.atom, ownerId) as { id: string } | undefined;
        if (artifact) pinDraft({ artifactId: artifact.id, revisionId: row.atom });
      }
    }
    for (const output of outputs.all(run.id, run.id) as { id: string }[]) drafts.add(output.id);
    for (const row of activeAttemptDetails.all(run.id) as { detail: string }[]) {
      for (const extra of parseAttemptAdditionalOutputs(row.detail)) {
        const live = liveOwnerMediaBlob.get(extra.blobId, ownerId, extra.digest) as { id: string } | undefined;
        if (live) drafts.add(live.id);
      }
    }
  }
  // L1 核心创作资产永久受保护（免于超期草稿自动清理；仅已被新版取代的超龄纯本地 FFmpeg 过渡草稿 L2 可释放）：
  // 1) 全部外部生成原片（含旧记录、未选候选、同批 additionalOutputs、部分失败运行已成功单镜与 attempt_outputs 落地结果）；
  // 2) 用户主动上传原片（user_upload，含首帧与预览图）；
  // 3) 截帧参考图（capture_video_frame）；
  // 4) 免费 Edge 配音成稿（dub_free）；
  // 5) 代码动画工程文件与代码动画渲染产物（code_project）。
  const opKindExpr = `COALESCE(
    json_extract(o.spec_json, '$.kind'),
    (SELECT json_extract(op.value, '$.kind')
      FROM production_snapshots s, json_each(s.spec_json, '$.operations') op
      WHERE s.id = r.snapshot_id AND json_extract(op.value, '$.operationId') = o.id
      LIMIT 1)
  )`;
  const opAssemblyExpr = `COALESCE(
    json_extract(o.spec_json, '$.parameters.assembly'),
    (SELECT json_extract(op.value, '$.parameters.assembly')
      FROM production_snapshots s, json_each(s.spec_json, '$.operations') op
      WHERE s.id = r.snapshot_id AND json_extract(op.value, '$.operationId') = o.id
      LIMIT 1)
  )`;
  const externalMediaSql = `
    SELECT o.output_blob_id AS id
      FROM production_operations o
      JOIN production_runs r ON r.id = o.run_id
      JOIN production_blobs b ON b.id = o.output_blob_id AND b.owner_id = r.owner_id AND b.purged_at IS NULL
     WHERE r.owner_id = ?
       AND o.output_blob_id IS NOT NULL
       AND o.state = 'succeeded'
       AND (${opKindExpr} IN ('video', 'image', 'speech', 'music') OR (${opKindExpr} = 'render' AND ${opAssemblyExpr} = 'code_project'))
       AND (b.mime_type LIKE 'video/%' OR b.mime_type LIKE 'image/%' OR b.mime_type LIKE 'audio/%')
    UNION
    SELECT ao.blob_id AS id
      FROM production_attempt_outputs ao
      JOIN production_attempts a ON a.id = ao.attempt_id
      JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
      JOIN production_runs r ON r.id = a.run_id
      JOIN production_blobs b ON b.id = ao.blob_id AND b.owner_id = r.owner_id AND b.purged_at IS NULL
     WHERE r.owner_id = ?
       AND ao.blob_id IS NOT NULL
       AND (ao.digest IS NULL OR ao.digest = b.digest)
       AND (ao.exit_kind IS NULL OR ao.exit_kind = 'completed')
       AND a.state NOT IN ('failed', 'cancelled')
       AND (${opKindExpr} IN ('video', 'image', 'speech', 'music') OR (${opKindExpr} = 'render' AND ${opAssemblyExpr} = 'code_project'))
       AND (b.mime_type LIKE 'video/%' OR b.mime_type LIKE 'image/%' OR b.mime_type LIKE 'audio/%')
    UNION
    SELECT b.id AS id
      FROM ledger_observations l
      JOIN production_attempts a ON a.id = l.attempt_id
      JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
      JOIN production_runs r ON r.id = a.run_id
      JOIN production_blobs b
        ON b.id = json_extract(l.observation_json, '$.blob.id')
       AND b.owner_id = r.owner_id
       AND b.conversation_id = r.conversation_id
       AND b.digest = json_extract(l.observation_json, '$.blob.digest')
       AND b.purged_at IS NULL
     WHERE r.owner_id = ?
       AND json_extract(l.observation_json, '$.state') = 'succeeded'
       AND a.state NOT IN ('failed', 'cancelled')
       AND (${opKindExpr} IN ('video', 'image', 'speech', 'music') OR (${opKindExpr} = 'render' AND ${opAssemblyExpr} = 'code_project'))
       AND (b.mime_type LIKE 'video/%' OR b.mime_type LIKE 'image/%' OR b.mime_type LIKE 'audio/%')
    UNION
    SELECT b.id AS id
      FROM artifact_revisions ar
      JOIN artifacts art ON art.id = ar.artifact_id
      JOIN production_runs r ON r.id = ar.run_id
      JOIN production_snapshots s ON s.id = r.snapshot_id
      JOIN production_blobs b
        ON b.id = json_extract(ar.content_json, '$.blobId')
       AND b.owner_id = r.owner_id
       AND b.purged_at IS NULL
     WHERE r.owner_id = ?
       AND art.owner_id = r.owner_id
       AND r.proposal_id IS NOT NULL
       AND json_extract(ar.content_json, '$.format') = 'media'
       AND (b.mime_type LIKE 'video/%' OR b.mime_type LIKE 'image/%' OR b.mime_type LIKE 'audio/%')
       AND EXISTS (
         SELECT 1 FROM json_each(s.spec_json, '$.operations') op
         WHERE json_extract(op.value, '$.kind') IN ('video', 'image', 'speech', 'music')
       )
       AND NOT EXISTS (
         SELECT 1 FROM json_each(s.spec_json, '$.operations') op
         WHERE json_extract(op.value, '$.kind') IS NULL
            OR json_extract(op.value, '$.kind') NOT IN ('video', 'image', 'speech', 'music')
       )
  `;
  for (const row of db.prepare(externalMediaSql).all(ownerId, ownerId, ownerId, ownerId) as { id: string }[]) {
    drafts.add(row.id);
  }

  // 同批多输出候选（production_attempt_outputs.detail.additionalOutputs）永久受保护，不随超龄草稿回收。
  const additionalOutputDetailRows = db.prepare(`
    SELECT ao.detail
      FROM production_attempt_outputs ao
      JOIN production_attempts a ON a.id = ao.attempt_id
      JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
      JOIN production_runs r ON r.id = a.run_id
     WHERE r.owner_id = ?
       AND ao.detail IS NOT NULL
       AND (ao.exit_kind IS NULL OR ao.exit_kind = 'completed')
       AND a.state NOT IN ('failed', 'cancelled')
       AND (${opKindExpr} IN ('video', 'image', 'speech', 'music') OR (${opKindExpr} = 'render' AND ${opAssemblyExpr} = 'code_project'))
  `).all(ownerId) as { detail: string }[];
  for (const row of additionalOutputDetailRows) {
    for (const extra of parseAttemptAdditionalOutputs(row.detail)) {
      const live = liveOwnerMediaBlob.get(extra.blobId, ownerId, extra.digest) as { id: string } | undefined;
      if (live) drafts.add(live.id);
    }
  }

  // L1 修订本体保护：用户主动上传（user_upload）、截帧参考图（capture_video_frame）、免费 Edge 配音成稿（dub_free）、
  // 代码动画工程（format='project'）及代码动画渲染产物（creation_binding_json.projectRevision 非空）。
  // 仅固定 L1 资产自身关联文件，不级联拉入超龄被取代的纯本地 FFmpeg 合成草稿 L2。
  const l1RevisionRows = db.prepare(`
    SELECT r.content_json, r.origin_kind, r.creation_binding_json, a.kind AS artifact_kind
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      JOIN conversations c ON c.id = a.conversation_id
     WHERE a.owner_id = ?
       AND c.archived_at IS NULL
       AND (
         r.origin_kind = 'user_upload'
         OR (json_extract(r.content_json, '$.format') = 'media' AND json_extract(r.content_json, '$.upload') IS NOT NULL)
         OR (json_extract(r.content_json, '$.format') = 'media' AND a.kind = 'image' AND r.origin_kind = 'tool_auxiliary')
         OR (json_extract(r.content_json, '$.format') = 'media' AND r.content_json LIKE '%"assetId":"frame-%')
         OR (json_extract(r.content_json, '$.format') = 'media' AND json_extract(r.content_json, '$.dub') IS NOT NULL)
         OR json_extract(r.content_json, '$.format') = 'project'
         OR (
           json_extract(r.content_json, '$.format') IN ('media', 'image_set')
           AND r.creation_binding_json IS NOT NULL
           AND json_extract(r.creation_binding_json, '$.projectRevision') IS NOT NULL
         )
       )
  `).all(ownerId) as Array<{
    content_json: string;
    origin_kind: string;
    creation_binding_json: string | null;
    artifact_kind: string;
  }>;
  for (const row of l1RevisionRows) {
    let content: ArtifactRevision["content"];
    try {
      content = JSON.parse(row.content_json) as ArtifactRevision["content"];
    } catch {
      continue;
    }
    if (content.format === "media") {
      drafts.add(content.blobId);
      if (content.upload?.firstFrame) drafts.add(content.upload.firstFrame.blobId);
      if (content.upload?.previewBlobId) drafts.add(content.upload.previewBlobId);
    } else if (content.format === "image_set") {
      for (const card of content.items) drafts.add(card.blobId);
    } else if (content.format === "project") {
      for (const file of content.files) drafts.add(file.blobId);
    }
  }
  // 自托管 Podcast RSS 2.0 永久留存护栏：
  // 已配置的播客专辑封面（podcast_shows.cover_blob_id）以及所有未归档单集（podcast_episodes.archived_at IS NULL）
  // 的主音频（audio_blob_id）与单集封面（cover_blob_id）全部钉入 finals，
  // 确保即使原始创作会话已归档或执行 30 天超期草稿清理，对外订阅源中的音频与封面也绝不会被 GC 回收。
  const hasPodcastShows = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='podcast_shows'").get(),
  );
  if (hasPodcastShows) {
    const showCovers = db.prepare(
      `SELECT cover_blob_id AS id
         FROM podcast_shows
        WHERE owner_id = ? AND cover_blob_id IS NOT NULL`,
    ).all(ownerId) as { id: string }[];
    for (const row of showCovers) {
      finals.add(row.id);
    }
  }
  const hasPodcastEpisodes = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='podcast_episodes'").get(),
  );
  if (hasPodcastEpisodes) {
    const activeEpisodes = db.prepare(
      `SELECT audio_blob_id, cover_blob_id
         FROM podcast_episodes
        WHERE owner_id = ? AND archived_at IS NULL`,
    ).all(ownerId) as Array<{ audio_blob_id: string; cover_blob_id: string | null }>;
    for (const ep of activeEpisodes) {
      finals.add(ep.audio_blob_id);
      if (ep.cover_blob_id) finals.add(ep.cover_blob_id);
    }
  }

  // 正在分发中的未过期短效票据所指向的所有媒体/通用资产 blob（video / poster / asset）受保护，避免在途分发时被存储清理回收。
  const activeSocialTickets = db.prepare(
    `SELECT DISTINCT blob_id AS id
       FROM social_publish_tickets
      WHERE owner_id = ? AND expires_at >= ? AND blob_id IS NOT NULL`,
  ).all(ownerId, now) as { id: string }[];
  for (const row of activeSocialTickets) {
    drafts.add(row.id);
  }
  return { finals, drafts };
}

function storagePlan(db: AgentDatabase, ownerId: string, cutoff: string, now: string) {
  const { finals, drafts } = protectedBlobs(db, ownerId, cutoff, now);
  const rows = db.prepare(`SELECT b.id,b.digest,b.size_bytes,b.created_at,
    EXISTS(SELECT 1 FROM production_blobs other WHERE other.digest=b.digest AND other.owner_id<>b.owner_id AND other.purged_at IS NULL) AS shared,
    EXISTS(SELECT 1 FROM conversations c WHERE c.id=b.conversation_id AND c.archived_at IS NOT NULL) AS conv_archived
    FROM production_blobs b WHERE b.owner_id=? AND b.purged_at IS NULL`).all(ownerId) as LiveBlob[];
  const groups = new Map<string, { bytes: number; final: boolean; keep: boolean; shared: boolean }>();
  const candidates: string[] = [];
  for (const row of rows) {
    const group = groups.get(row.digest) ?? { bytes: row.size_bytes, final: false, keep: false, shared: Boolean(row.shared) };
    group.final ||= finals.has(row.id);
    if (finals.has(row.id) || drafts.has(row.id) || (!row.conv_archived && row.created_at >= cutoff)) group.keep = true;
    else candidates.push(row.id);
    groups.set(row.digest, group);
  }
  const revision = db.prepare("SELECT revision FROM storage_cleanups WHERE owner_id=?").pluck().get(ownerId) as number | undefined;
  const usage: StorageUsage = { revision: revision ?? 0, finalBytes: 0, draftBytes: 0, reclaimableBytes: 0 };
  const files: string[] = [];
  for (const [digest, group] of groups) {
    if (group.final) usage.finalBytes += group.bytes;
    else usage.draftBytes += group.bytes;
    if (!group.keep && !group.shared) { usage.reclaimableBytes += group.bytes; files.push(digest); }
  }
  return { usage, candidates, files };
}

export class MediaRetention {
  constructor(private readonly db: AgentDatabase, private readonly blobs: ProductionBlobs, private readonly clock: AgentClock,
    private readonly days: number) {}

  usage(ownerId: string): StorageUsage {
    const now = this.clock();
    return this.db.transaction(() => storagePlan(this.db, ownerId, this.cutoff(now), now).usage)();
  }

  sweepUnpinnedDraftBlobs(ownerId: string, command?: CleanupStorage): StorageCleanupReceipt {
    const db = this.db, now = this.clock(), cutoff = this.cutoff(now);
    const key = command ? { ownerId, operation: "cleanupStorage", targetId: ownerId, commandId: command.commandId } : null;
    return this.blobs.withArchive(stage => {
      if (key && command) {
        const replay = checkCommandReceipt<StorageCleanupReceipt>(db, key, command);
        if (replay.kind === "replay") return replay.receipt;
      }
      const plan = storagePlan(db, ownerId, cutoff, now);
      if (command && command.expectedRevision !== plan.usage.revision) throw new AgentError("STALE_REVISION", "清理记录已更新，请刷新存储用量。");
      const mark = db.prepare("UPDATE production_blobs SET purged_at=? WHERE owner_id=? AND id=? AND purged_at IS NULL");
      for (const id of plan.candidates) mark.run(now, ownerId, id);
      let freedBytes = 0, freedFiles = 0;
      for (const digest of plan.files) {
        const bytes = stage(digest);
        if (bytes !== null) { freedFiles++; freedBytes += bytes; }
      }
      if (command || plan.candidates.length) db.prepare(`INSERT INTO storage_cleanups(owner_id,revision) VALUES(?,1)
        ON CONFLICT(owner_id) DO UPDATE SET revision=revision+1`).run(ownerId);
      const result = { usage: storagePlan(db, ownerId, cutoff, now).usage, freedBytes, freedFiles };
      if (key && command) storeCommandReceipt(db, now, key, command, result);
      return result;
    });
  }

  private cutoff(now: string) { return new Date(Date.parse(now) - this.days * DAY).toISOString(); }
}
