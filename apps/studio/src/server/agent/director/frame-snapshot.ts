import type { MediaContent, MediaProvenance } from "../../../shared/agent/generated/contracts.js";
import type { RequestContext } from "../../../shared/agent/ports.js";
import { maxArtifactSeq } from "../artifact-store.js";
import { getMessageRow, getRequestRow } from "../conversation-store.js";
import { requireWork } from "../creative-work.js";
import type { AgentDatabase } from "../db.js";
import { AgentError, AgentToolError } from "../errors.js";
import { insertEvent } from "../event-log.js";
import { blobSources, mergeSources, recordBlobSources } from "../material-store.js";
import { extractVideoFrames, InvalidImageFile, InvalidVideoFile, probeImageFile, probeVideoFile } from "../media-probe.js";
import type { ProductionBlobs } from "../production-blobs.js";
import { scopedRevision } from "../subtitle-service.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "../util.js";
import {
  inspectMessageWorkBindings,
  inspectStoredWorkBindingJson,
  inspectTargetObjectWorkBinding,
  mergeWorkBindingChecks,
  verifyArtifactTargetWorkId,
} from "./work-binding.js";

const ALLOWED_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime"]);

export interface CaptureVideoFrameInput {
  artifactId: string;
  revisionId: string;
  timeMs: number;
  title?: string;
  workId?: string | null;
}

export interface CaptureVideoFrameResult {
  artifactId: string;
  revisionId: string;
  digest: string;
  blobId: string;
  mimeType: "image/png";
  width: number;
  height: number;
  sizeBytes: number;
  title: string;
  workId: string | null;
  source: {
    artifactId: string;
    revisionId: string;
    digest: string;
    blobId: string;
    timeMs: number;
    actualSeekMs: number;
    videoDurationMs: number;
  };
  outboundSent: false;
  note: string;
}

function defaultSnapshotTitle(sourceTitle: string, timeMs: number): string {
  const sec = (timeMs / 1000).toFixed(timeMs % 1000 === 0 ? 0 : 1);
  const suffix = ` · ${sec}s 截帧`;
  const maxBase = Math.max(1, 80 - [...suffix].length);
  const chars = [...sourceTitle.trim()];
  const base = chars.length > maxBase ? `${chars.slice(0, maxBase - 1).join("")}…` : (chars.join("") || "视频");
  return `${base}${suffix}`;
}

/**
 * 确定性校验本地截帧的前置边界（零自然语言正则）：
 * 1) 关联请求存在时须处于 running、未 stop_requested、会话与执行代次一致；
 * 2) 校验目标作品与源视频归属不越界（复用 work-binding）。
 */
function assertRequestAndWorkBinding(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  context: RequestContext,
  artifactId: string,
  revisionId: string,
  artifactWorkId: string | null,
  targetWorkId: string | null,
): void {
  const request = getRequestRow(db, scope.ownerId, context.requestId);
  if (request) {
    if (request.conversation_id !== scope.conversationId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前请求不属于本会话，不能执行本地截帧。");
    }
    if (request.stop_requested !== 0 || request.state !== "running") {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前请求已停止或不再运行，已中止本地截帧。");
    }
    if (request.execution_epoch !== null && request.execution_epoch !== context.executionEpoch) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前请求执行代次已变更，已中止本地截帧。");
    }
  }

  if (targetWorkId !== null) {
    requireWork(db, scope.ownerId, scope.conversationId, targetWorkId);
    if (artifactWorkId && artifactWorkId !== targetWorkId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "源视频属于其他作品，不能跨作品保存截帧。");
    }
  }

  const artCheck = verifyArtifactTargetWorkId(db, scope, artifactId, revisionId);
  if (artCheck.status === "corrupt_or_conflict") {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "源视频作品归属核验失败，不能保存截帧。");
  }
  const effectiveSourceWorkId = targetWorkId ?? (artCheck.status === "bound" ? artCheck.workId : artifactWorkId);

  const sourceMsg = context.actionSourceMessageId
    ? getMessageRow(db, scope.ownerId, context.actionSourceMessageId)
    : undefined;
  const boundCheck = mergeWorkBindingChecks([
    inspectStoredWorkBindingJson(db, scope, request?.target_json),
    inspectTargetObjectWorkBinding(db, scope, context.target),
    ...inspectMessageWorkBindings(db, scope, sourceMsg),
  ]);
  if (boundCheck.status === "corrupt_or_conflict") {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的作品绑定记录损坏或存在跨作品冲突，已中止本地截帧。");
  }
  if (boundCheck.status === "bound" && effectiveSourceWorkId !== null && effectiveSourceWorkId !== boundCheck.workId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合已绑定其他作品，不能跨作品保存截帧。");
  }
}

/**
 * 使用本机既有 ffmpeg 从当前会话的视频修订在指定时间点截单帧 PNG，
 * 落入 ProductionBlobs 并建可引用图片产物修订与可追溯来源，仅本地落库、绝不外发给任何云端模型。
 */
export async function captureVideoFrameSnapshot(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  clock: AgentClock,
  context: RequestContext,
  input: CaptureVideoFrameInput,
  signal?: AbortSignal,
): Promise<CaptureVideoFrameResult> {
  const scope = { ownerId: context.actorId, conversationId: context.conversationId };
  if (!Number.isInteger(input.timeMs) || input.timeMs < 0 || input.timeMs > 86_400_000) {
    throw new AgentError("INVALID_INPUT", "截帧时间点 timeMs 必须为非负整数毫秒。");
  }

  const { artifact, row: sourceRow, content } = scopedRevision(db, scope, {
    artifactId: input.artifactId,
    revisionId: input.revisionId,
  });
  if (content.format !== "media" || !ALLOWED_VIDEO_MIMES.has(content.mimeType)) {
    throw new AgentError("INVALID_INPUT", "只能从本会话已有的视频修订（MP4/WebM/MOV）截取静态帧。");
  }

  const targetWorkId = input.workId === undefined ? artifact.work_id : input.workId;
  assertRequestAndWorkBinding(db, scope, context, artifact.id, sourceRow.id, artifact.work_id, targetWorkId);

  const sourceBlob = blobs.get(scope.ownerId, content.blobId);
  if (sourceBlob.conversation_id !== scope.conversationId) {
    const linked = db.prepare("SELECT 1 FROM revision_blob_links WHERE revision_id=? AND blob_id=? LIMIT 1")
      .get(sourceRow.id, sourceBlob.id);
    if (!linked) throw new AgentError("NOT_FOUND", "源视频媒体不属于当前会话。");
  }
  blobs.verify(sourceBlob);
  const sourceFile = blobs.filePath(sourceBlob.digest);

  let videoFacts;
  try {
    videoFacts = await probeVideoFile(sourceFile);
  } catch (error) {
    if (error instanceof InvalidVideoFile) throw new AgentError("INVALID_INPUT", `源视频无法解码：${error.message}`);
    throw error;
  }
  if (input.timeMs > videoFacts.videoDurationMs) {
    throw new AgentError(
      "INVALID_INPUT",
      `截帧时间点 ${input.timeMs} ms 超出源视频实际时长 ${videoFacts.videoDurationMs} ms，请指定有效时间点。`,
    );
  }
  const lastFrameMs = videoFacts.frameRate
    ? Math.max(0, Math.floor((Math.round((videoFacts.videoDurationMs * videoFacts.frameRate) / 1000) - 1) * 1000 / videoFacts.frameRate))
    : Math.max(0, videoFacts.videoDurationMs - 40);
  const actualSeekMs = Math.min(input.timeMs, lastFrameMs);

  let framePng: Buffer;
  try {
    const [extracted] = await extractVideoFrames(sourceFile, [actualSeekMs], signal, "analysis");
    if (!extracted?.length) throw new InvalidVideoFile("指定时间点未提取到有效画面帧。");
    framePng = extracted;
  } catch (error) {
    if (error instanceof InvalidVideoFile) throw new AgentError("INVALID_INPUT", error.message);
    throw error;
  }

  const now = clock();
  const title = input.title?.trim() || defaultSnapshotTitle(artifact.title, input.timeMs);
  if ([...title].length > 80) {
    throw new AgentError("INVALID_INPUT", "截帧素材标题不能超过 80 个字符。");
  }

  const savedBlob = blobs.persist(scope.ownerId, scope.conversationId, framePng, "image/png", null);
  let imageFacts;
  try {
    imageFacts = await probeImageFile(blobs.filePath(savedBlob.digest), signal);
  } catch (error) {
    if (error instanceof InvalidImageFile) throw new AgentError("INVALID_INPUT", `截帧图片校验失败：${error.message}`);
    throw error;
  }
  if (imageFacts.mimeType !== "image/png") {
    throw new AgentError("INVALID_INPUT", "截帧产物不是有效的 PNG 静态图片。");
  }

  const snapshotProvenance: MediaProvenance = {
    provider: "user_upload",
    assetId: `frame-${sourceBlob.digest.slice(0, 16)}-${input.timeMs}ms`,
    sourceUrl: `/api/agent/v1/blobs/${sourceBlob.id}/content#t=${input.timeMs}ms`,
    creatorName: null,
    creatorUrl: null,
    licenseUrl: null,
    licenseName: `本地视频截帧（${artifact.title} · ${(input.timeMs / 1000).toFixed(3)}s · ${sourceRow.id}）`,
    acquiredAt: now,
    title,
  };

  const persisted = db.transaction(() => {
    const combinedSources = recordBlobSources(
      db,
      savedBlob.id,
      mergeSources([blobSources(db, sourceBlob.id), [snapshotProvenance]]),
    );
    const imageContent: MediaContent = {
      format: "media",
      blobId: savedBlob.id,
      mimeType: "image/png",
      durationMs: null,
      sources: combinedSources,
    };
    const artifactId = newAgentId("art");
    const revisionId = newAgentId("rev");
    const digest = digestOf(imageContent);
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)",
    ).run(
      artifactId,
      scope.conversationId,
      scope.ownerId,
      title,
      "image",
      targetWorkId,
      revisionId,
      maxArtifactSeq(db, scope.conversationId) + 1,
      now,
      now,
    );
    db.prepare(
      "INSERT INTO artifact_revisions(id,artifact_id,revision_number,request_id,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,?,NULL,'tool_auxiliary',?,?,NULL,?)",
    ).run(revisionId, artifactId, context.requestId, digest, canonicalJson(imageContent), now);
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revisionId, savedBlob.id);
    insertEvent(db, now, {
      ownerId: scope.ownerId,
      conversationId: scope.conversationId,
      kind: "artifact.delivered",
      entityId: artifactId,
      entityVersion: 1,
      notification: "new_output",
    });
    return { artifactId, revisionId, digest };
  })();

  return {
    artifactId: persisted.artifactId,
    revisionId: persisted.revisionId,
    digest: persisted.digest,
    blobId: savedBlob.id,
    mimeType: "image/png",
    width: imageFacts.width,
    height: imageFacts.height,
    sizeBytes: savedBlob.size_bytes,
    title,
    workId: targetWorkId,
    source: {
      artifactId: artifact.id,
      revisionId: sourceRow.id,
      digest: sourceRow.digest,
      blobId: sourceBlob.id,
      timeMs: input.timeMs,
      actualSeekMs,
      videoDurationMs: videoFacts.videoDurationMs,
    },
    outboundSent: false,
    note: "已在本地使用 ffmpeg 截取静态 PNG 并保存为可引用图片素材（未自动外发给任何云端模型）；后续可用于 prepare_production 的参考图或首尾帧，经提案确认后才会发送。",
  };
}
