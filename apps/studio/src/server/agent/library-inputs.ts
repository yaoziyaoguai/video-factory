import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { AgentDatabase } from "./db.js";
import { newAgentId, type AgentClock } from "./util.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { MEDIA_INPUT_EXTENSION, type CreativeRunner, type CreativeWorkspace } from "./creative-runner.js";
import { getArtifactRow, getRevisionRow } from "./artifact-store.js";
import type { CreativeProjectContent, LibrarySelection, MediaContent } from "../../shared/agent/generated/contracts.js";

// §11.7 来源6/7：把会话里已发送、入口已验证的作品库选材，以及本作品显式落库的本地 library_import 媒体修订
// 按独立原字节副本放进当前作品的输入位置，再由 Pi 原生 read/bash 使用。
// 严格禁止：1) 默认复制全账号素材；2) 跨作品或跨账号准备输入；3) 用硬链接把 production_blobs 挂进可写创作目录。
// library_input_preparations 保证每个（作品, 来源）只准备一次——不覆盖用户已编辑文件，并发/重启幂等。
export async function ensureLibraryInputs(
  db: AgentDatabase, blobs: ProductionBlobs, clock: AgentClock,
  creative: { runner: CreativeRunner; workspace: (conversationId: string, workId: string) => CreativeWorkspace },
  ownerId: string, conversationId: string, workId: string,
): Promise<void> {
  const selections = db.prepare(
    "SELECT library_selections_json FROM messages WHERE conversation_id=? AND owner_id=? AND library_selections_json IS NOT NULL ORDER BY created_seq",
  ).all(conversationId, ownerId) as { library_selections_json: string }[];
  const prepared = new Set((db.prepare("SELECT source_key FROM library_input_preparations WHERE work_id=?")
    .all(workId) as { source_key: string }[]).map(row => row.source_key));
  const workspace = creative.workspace(conversationId, workId);

  const stageItem = async (item: { sourceKey: string; path: string; blobId: string }) => {
    if (prepared.has(item.sourceKey)) return;
    // 先通过 runner.transferFile 复制字节进容器工作区再记行（runner-host 端做字节流复制，不向可写工作区建立硬链接）。
    const blob = blobs.get(ownerId, item.blobId);
    blobs.verify(blob);
    await creative.runner.transferFile(workspace, "import_file", item.path, blobs.filePath(blob.digest), blobs.transferRoot);
    db.prepare("INSERT OR IGNORE INTO library_input_preparations(work_id, source_key, path, prepared_at) VALUES(?,?,?,?)")
      .run(workId, item.sourceKey, item.path, clock());
    prepared.add(item.sourceKey);
  };

  for (const row of selections) {
    for (const selection of JSON.parse(row.library_selections_json) as LibrarySelection[]) {
      const item = libraryInputItem(db, ownerId, selection);
      if (!item) continue;
      await stageItem(item);
    }
  }

  // 仅补充当前作品显式绑定的本地 library_import 媒体修订（不拉取 work_id IS NULL 或其他作品/账号素材）。
  const workImports = db.prepare(`
    SELECT a.id AS artifact_id, r.id AS revision_id, r.content_json
    FROM artifacts a
    JOIN artifact_revisions r ON r.id = a.head_revision_id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
      AND r.origin_kind = 'library_import'
      AND json_extract(r.content_json, '$.format') = 'media'
    ORDER BY a.created_seq ASC
    LIMIT 64
  `).all(ownerId, conversationId, workId) as Array<{
    artifact_id: string;
    revision_id: string;
    content_json: string;
  }>;

  for (const imp of workImports) {
    const content = JSON.parse(imp.content_json) as { format?: string; blobId?: string; mimeType?: MediaContent["mimeType"] };
    const extension = content.format === "media" && content.mimeType ? MEDIA_INPUT_EXTENSION[content.mimeType] : undefined;
    if (content.format !== "media" || !content.blobId || !extension) continue;
    const blobRow = db.prepare("SELECT id, mime_type, purged_at FROM production_blobs WHERE id=? AND owner_id=?")
      .get(content.blobId, ownerId) as { id: string; mime_type: string; purged_at: string | null } | undefined;
    if (!blobRow || blobRow.purged_at !== null || blobRow.mime_type !== content.mimeType) continue;
    await stageItem({
      sourceKey: `work-lib-import:${imp.artifact_id}:${imp.revision_id}`,
      path: `inputs/library/import-${imp.revision_id}${extension}`,
      blobId: content.blobId,
    });
  }
}

/**
 * 将不可变 blob 按独立字节副本原子写入目标可写创作路径：
 * 绝不使用硬链接（link/linkSync），防止可写目录原地修改污染 production_blobs 内容寻址存储。
 */
export async function copyBlobFileToWritableDir(sourceBlobPath: string, targetFilePath: string): Promise<void> {
  const dir = path.dirname(targetFilePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.tmp-${newAgentId("cp")}`);
  try {
    await copyFile(sourceBlobPath, tempPath);
    await rename(tempPath, targetFilePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

// 发送时 planLibrarySelections 已验证选材落在定稿留存清单里；这里按 owner 与冻结修订重新解析
// 输入位置。修订行不存在、归属不符或底层 blob 已清理时跳过该来源，绝不越权读取他人 blob。
function libraryInputItem(
  db: AgentDatabase,
  ownerId: string,
  selection: LibrarySelection,
): { sourceKey: string; path: string; blobId: string } | null {
  if ("kind" in selection) {
    const { ref } = selection;
    if (ref.kind === "artifact_revision") {
      const artifact = getArtifactRow(db, ownerId, ref.artifactId);
      const revision = artifact ? getRevisionRow(db, ref.artifactId, ref.revisionId) : undefined;
      if (!revision) return null;
      const content = JSON.parse(revision.content_json) as { format?: string; blobId?: string; mimeType?: MediaContent["mimeType"] };
      const extension = content.format === "media" && content.mimeType ? MEDIA_INPUT_EXTENSION[content.mimeType] : undefined;
      if (content.format !== "media" || !content.blobId || !extension) return null;
      const blob = db.prepare("SELECT purged_at FROM production_blobs WHERE id=? AND owner_id=?")
        .get(content.blobId, ownerId) as { purged_at: string | null } | undefined;
      if (!blob || blob.purged_at !== null) return null;
      return {
        sourceKey: `asset-rev:${ref.artifactId}:${ref.revisionId}`,
        path: `inputs/library/asset-${ref.revisionId}${extension}`,
        blobId: content.blobId,
      };
    }
    const blob = db.prepare("SELECT mime_type, purged_at FROM production_blobs WHERE id=? AND owner_id=?")
      .get(ref.blobId, ownerId) as { mime_type: MediaContent["mimeType"]; purged_at: string | null } | undefined;
    const extension = blob && blob.purged_at === null ? MEDIA_INPUT_EXTENSION[blob.mime_type] : undefined;
    if (!extension) return null;
    if (ref.kind === "attempt_output") {
      return {
        sourceKey: `asset-attempt:${ref.runId}:${ref.operationId}:${ref.attemptId}:${ref.blobId}`,
        path: `inputs/library/attempt-${ref.attemptId}${extension}`,
        blobId: ref.blobId,
      };
    }
    return {
      sourceKey: `asset-op:${ref.runId}:${ref.operationId}:${ref.blobId}`,
      path: `inputs/library/op-${ref.runId}-${ref.operationId}${extension}`,
      blobId: ref.blobId,
    };
  }
  const source = selection.source.kind === "finalized_video" ? { kind: "artifact_revision" as const, ...selection.sourceVideo } : selection.source;
  if (source.kind === "run_input") {
    const blob = db.prepare("SELECT mime_type, purged_at FROM production_blobs WHERE id=? AND owner_id=?")
      .get(source.blobId, ownerId) as { mime_type: MediaContent["mimeType"]; purged_at: string | null } | undefined;
    const extension = blob && blob.purged_at === null ? MEDIA_INPUT_EXTENSION[blob.mime_type] : undefined;
    if (!extension) return null;
    return { sourceKey: `run-input:${source.runId}:${source.operationId}:${source.inputIndex}:${source.blobId}`,
      path: `inputs/library/${source.runId}/${source.operationId}/${source.inputIndex}${extension}`, blobId: source.blobId };
  }
  if (source.kind === "project_file") {
    const artifact = getArtifactRow(db, ownerId, source.project.artifactId);
    const revision = artifact ? getRevisionRow(db, source.project.artifactId, source.project.revisionId) : undefined;
    if (!revision) return null;
    const content = JSON.parse(revision.content_json) as CreativeProjectContent;
    const file = content.format === "project" ? content.files.find(item => item.relativePath === source.relativePath) : undefined;
    if (!file) return null;
    const blob = db.prepare("SELECT purged_at FROM production_blobs WHERE id=? AND owner_id=?")
      .get(file.blobId, ownerId) as { purged_at: string | null } | undefined;
    if (!blob || blob.purged_at !== null) return null;
    return {
      sourceKey: `project:${source.project.artifactId}:${source.project.revisionId}:${source.relativePath}`,
      path: `inputs/library/${source.project.revisionId}/${source.relativePath}`,
      blobId: file.blobId,
    };
  }
  const artifact = getArtifactRow(db, ownerId, source.artifactId);
  const revision = artifact ? getRevisionRow(db, source.artifactId, source.revisionId) : undefined;
  if (!revision) return null;
  const content = JSON.parse(revision.content_json) as { format?: string; blobId?: string; mimeType?: MediaContent["mimeType"] };
  const extension = content.format === "media" && content.mimeType ? MEDIA_INPUT_EXTENSION[content.mimeType] : undefined;
  if (content.format !== "media" || !content.blobId || !extension) return null;
  const blob = db.prepare("SELECT purged_at FROM production_blobs WHERE id=? AND owner_id=?")
    .get(content.blobId, ownerId) as { purged_at: string | null } | undefined;
  if (!blob || blob.purged_at !== null) return null;
  return {
    sourceKey: `material:${source.artifactId}:${source.revisionId}`,
    path: `inputs/library/${source.revisionId}${extension}`,
    blobId: content.blobId,
  };
}
