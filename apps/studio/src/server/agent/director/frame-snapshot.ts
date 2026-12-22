import type { MediaContent, MediaProvenance } from "../../../shared/agent/generated/contracts.js";
import type { RequestContext } from "../../../shared/agent/ports.js";
import { maxArtifactSeq } from "../artifact-store.js";
import { getMessageRow } from "../conversation-store.js";
import { requireWork } from "../creative-work.js";
import type { AgentDatabase } from "../db.js";
import { AgentError, AgentToolError } from "../errors.js";
import { insertEvent } from "../event-log.js";
import { blobSources, mergeSources, recordBlobSources } from "../material-store.js";
import { extractVideoFrames, InvalidImageFile, InvalidVideoFile, probeImageFile, probeVideoFile } from "../media-probe.js";
import type { ProductionBlobs } from "../production-blobs.js";
import { scopedRevision } from "../subtitle-service.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "../util.js";
import { extractExplicitVersionNumbers, loadConversationVersionEvidenceIfNeeded } from "./review-intent.js";

const ALLOWED_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const SNAPSHOT_QUOTED_SPAN_RE =
  /“[^“”\n]*”|‘[^‘’\n]*’|「[^「」\n]*」|『[^『』\n]*』|《[^《》\n]*》|"[^"\n]*"|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/giu;
const SNAPSHOT_REPORTED_PREFIX_RE =
  /(?:^|[，,。！？!?;；\n]\s*)(?:(?:他|她|他们|她们|别人|同事|老板|客户|朋友|导演|产品|文档里?|系统里?|上面|前面)(?:刚才|刚刚|之前|上次|上轮|有|曾)?(?:说|提到|提过|写着|写道|让|叫|建议|要求)|原话是|举例(?:来说|说)?|比如(?:说)?|(?:he|she|they|someone|boss|client|colleague|the\s+doc)\s+(?:said|told|asked|mentioned|wrote|suggested)\b)/iu;

// 仅校验“保存本地视频帧快照为图片素材”的显式请求（100% 本地 ffmpeg 落库，不外发给模型）；
// 与 read_artifact 的外发读帧门控完全独立，互不干扰。
const SNAPSHOT_FORBIDDEN_RE =
  /(?:(?:不要|不用|不需要|别|请勿|勿|禁止|先不(?:要)?|没让你)[^。！？!?\n，,；;]{0,14}(?:截(?!掉|去|断|除|短)(?:取|下|出|成|第|这|那|一?帧|一?张?图|图|快照|画面)?|抓帧|抽帧|定格|(?:保存|存(?:成|为)|导出)(?:成|为)?(?:这?一?帧|那一?帧|画面|快照|截图|静态图|参考图|图片))|\b(?:do\s+not|don't|never|stop|no\s+need\s+to)\b[^.!?\n,;]{0,20}\b(?:capture|snapshot|extract|save)\b[^.!?\n,;]{0,20}\b(?:frame|still|snapshot|image|keyframe)\b)/iu;
const SNAPSHOT_REQUEST_RE =
  /(?:(?:截(?!掉|去|断|除|短)|抓|抽|定格)[^。！？!?\n，,；;]{0,16}(?:帧|画面|一?张?图|快照|静帧|静态图|截图|首帧|尾帧|参考图)|(?:保存|存成|存为|导出|另存|留成|留作)[^。！？!?\n，,；;]{0,14}(?:这一?帧|那一?帧|静帧|静态图|快照|截图|参考图|首帧|尾帧)|(?:保存|存|另存)(?:成|为)(?:一?张)?(?:图片|静帧|静态图|快照|截图|参考图)|(?:首帧|尾帧|静帧|静态图|快照|截图|参考图)[^。！？!?\n，,；;]{0,12}(?:截(?!掉|去|断|除|短)|抓|抽|定格|保存|存下来|存成|存为|另存|导出)|(?:这一?帧|那一?帧|画面)[^。！？!?\n，,；;]{0,10}(?:截(?!掉|去|断|除|短)(?:取|下|出|成|图|帧)|抓帧|抽帧|定格成?图|(?:保存|存)(?:成|为)(?:图|图片|参考图|快照|静帧|静态图))|\b(?:capture|snapshot|extract|save)\b[^.!?\n,;]{0,24}\b(?:frame|still|snapshot|image|keyframe)\b)/iu;

const SNAPSHOT_ASPECT_RATIO_RE =
  /(?<![\d:：])(?:(?:2\.35|2\.39|2\.40?|1\.85)\s*[:：]\s*1|16\s*[:：]\s*9|9\s*[:：]\s*16|4\s*[:：]\s*3|3\s*[:：]\s*4|1\s*[:：]\s*1|21\s*[:：]\s*9)(?!\s*[:：]|\d)/gu;
const SNAPSHOT_DURATION_PREFIX_RE =
  /(?<!第\s*)(?<!在\s*)(?<!从\s*)\d+(?:\.\d+)?\s*(?:分钟?|秒钟?|s(?![A-Za-z0-9_]))\s*(?:长|左右)?\s*(?:的\s*)?(?:短?视频|原视频|样片|成片|原片|短片|片子|片段|镜头|素材|mp4|mov|webm|video|clip)/giu;
const SNAPSHOT_RANGE_RE =
  /(?<!\d)\d+(?:\.\d+)?\s*(?:毫秒|秒钟?|分钟?|ms|s)?\s*(?:[-–—~～]|到|至)\s*第?\s*\d+(?:\.\d+)?\s*(?:毫秒|秒钟?|分钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))|\d{1,2}\s*[:：]\s*[0-5]\d\s*(?:[-–—~～]|到|至)\s*\d{1,2}\s*[:：]\s*[0-5]\d/iu;
const SNAPSHOT_TIMECODE_RE = /(?<![\d:：])(\d{1,2})[:：]([0-5]\d)(?:[:：]([0-5]\d))?(?:\.(\d{1,3}))?(?![\d:：])/gu;
const SNAPSHOT_MIN_SEC_RE = /(?<!\d)(\d+)\s*分(?:钟)?\s*(\d+(?:\.\d+)?)\s*秒钟?/gu;
const SNAPSHOT_SEC_MS_RE = /(?<!\d)(\d+(?:\.\d+)?)\s*(毫秒|秒钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))/giu;
const SNAPSHOT_ZH_SEC_RE = /第\s*([零一二两三四五六七八九十]{1,3})\s*秒钟?/gu;
const SNAPSHOT_FIRST_FRAME_RE = /(?:截(?:取|下)?|抓|抽|保存|存成|存为|定格)[^。！？!?\n]{0,8}(?:首帧|开头(?:第?一?帧|画面)?|片头(?:第一?帧)?|第一帧)|(?:首帧|开头第一帧)[^。！？!?\n]{0,8}(?:截|抓|抽|保存|存成|存为)/u;
const SNAPSHOT_LAST_FRAME_RE = /(?:截(?:取|下)?|抓|抽|保存|存成|存为|定格)[^。！？!?\n]{0,8}(?:尾帧|最后一帧|结尾(?:最后)?一?帧|片尾(?:最后)?一?帧)|(?:尾帧|最后一帧)[^。！？!?\n]{0,8}(?:截|抓|抽|保存|存成|存为)/u;

const ZH_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function parseSimpleZhSeconds(raw: string): number | null {
  if (raw.length === 1 && raw in ZH_DIGIT) return ZH_DIGIT[raw]!;
  if (raw === "十") return 10;
  if (raw.startsWith("十") && raw.length === 2 && raw[1]! in ZH_DIGIT) return 10 + ZH_DIGIT[raw[1]!]!;
  if (raw.endsWith("十") && raw.length === 2 && raw[0]! in ZH_DIGIT) return ZH_DIGIT[raw[0]!]! * 10;
  if (raw.length === 3 && raw[1] === "十" && raw[0]! in ZH_DIGIT && raw[2]! in ZH_DIGIT) {
    return ZH_DIGIT[raw[0]!]! * 10 + ZH_DIGIT[raw[2]!]!;
  }
  return null;
}

export interface FrameSnapshotGate {
  allowedTimesMs: number[];
  allowStartFrame: boolean;
  allowEndFrame: boolean;
}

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

/**
 * 仅允许在当前会话本轮明确要求截帧保存图片素材的用户消息下执行，
 * 并提取用户明确指定的时间点（如“截第3秒”只能截 3000ms，绝不能截 9000ms；拒绝否定与模糊区间）。
 */
export function assertFrameSnapshotAuthorized(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  actionSourceMessageId: string,
  requestedTimeMs: number,
  videoDurationMs?: number,
  lastFrameMs?: number,
): FrameSnapshotGate {
  const message = getMessageRow(db, scope.ownerId, actionSourceMessageId);
  if (!message || message.conversation_id !== scope.conversationId || message.role !== "user" || message.kind !== "chat") {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "缺少本轮明确要求截取视频帧的用户消息，不能自动截帧保存图片。");
  }
  const rawText = message.text.normalize("NFKC");
  const stripped = rawText.replace(SNAPSHOT_QUOTED_SPAN_RE, " ").replace(/\s+/g, " ").trim();
  const activeText = stripped
    .split(/(?<=[。！？!?;；\n])/u)
    .filter(sentence => sentence.trim() && !SNAPSHOT_REPORTED_PREFIX_RE.test(sentence.trim()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!activeText || SNAPSHOT_FORBIDDEN_RE.test(activeText) || !SNAPSHOT_REQUEST_RE.test(activeText)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户未明确要求从视频截取静态帧作为图片素材；请先等用户明确指定截帧时间点。");
  }
  const text = activeText;
  const cleaned = text
    .replace(SNAPSHOT_ASPECT_RATIO_RE, " ")
    .replace(SNAPSHOT_DURATION_PREFIX_RE, " ");
  if (SNAPSHOT_RANGE_RE.test(cleaned)) {
    throw new AgentToolError("INVALID_INPUT", "截帧时间点不能是区间；请明确指定单个时刻（例如第 3 秒或 3000ms）。");
  }
  const times = new Set<number>();
  let rest = cleaned.replace(SNAPSHOT_TIMECODE_RE, (_m, a: string, b: string, c?: string, frac?: string) => {
    const sec = c !== undefined ? Number(a) * 3600 + Number(b) * 60 + Number(c) : Number(a) * 60 + Number(b);
    times.add(sec * 1000 + (frac ? Math.round(Number(frac.padEnd(3, "0"))) : 0));
    return " ";
  });
  rest = rest.replace(SNAPSHOT_MIN_SEC_RE, (_m, m: string, s: string) => {
    times.add(Math.round((Number(m) * 60 + Number(s)) * 1000));
    return " ";
  });
  for (const m of rest.matchAll(SNAPSHOT_SEC_MS_RE)) {
    const value = Number(m[1]);
    const unit = m[2]!;
    if (!Number.isFinite(value)) continue;
    times.add(Math.round(value * (/^(?:ms|毫秒)$/iu.test(unit) ? 1 : 1000)));
  }
  for (const m of rest.matchAll(SNAPSHOT_ZH_SEC_RE)) {
    const sec = parseSimpleZhSeconds(m[1]!);
    if (sec !== null) times.add(sec * 1000);
  }
  const allowStartFrame = SNAPSHOT_FIRST_FRAME_RE.test(text);
  const allowEndFrame = SNAPSHOT_LAST_FRAME_RE.test(text);
  if (allowStartFrame) times.add(0);

  const allowedTimesMs = [...times].sort((a, b) => a - b);
  if (allowedTimesMs.length === 0 && !allowEndFrame) {
    throw new AgentToolError("INVALID_INPUT", "本轮未给出明确的截帧时间点（例如第 3 秒、2.5s 或首/尾帧），请先由用户明确指定时刻。");
  }
  if (videoDurationMs !== undefined) {
    const endAllowed = allowEndFrame && (requestedTimeMs === videoDurationMs || (lastFrameMs !== undefined && requestedTimeMs === lastFrameMs));
    if (!allowedTimesMs.includes(requestedTimeMs) && !endAllowed) {
      const hint = allowedTimesMs.length > 0 ? allowedTimesMs.map(ms => `${ms} ms`).join(" / ") : "尾帧";
      throw new AgentToolError("INVALID_INPUT", `截帧时间点 ${requestedTimeMs} ms 与本轮用户明确指定的时间点（${hint}）不一致。`);
    }
  } else if (!allowEndFrame && !allowedTimesMs.includes(requestedTimeMs)) {
    const hint = allowedTimesMs.map(ms => `${ms} ms`).join(" / ");
    throw new AgentToolError("INVALID_INPUT", `截帧时间点 ${requestedTimeMs} ms 与本轮用户明确指定的时间点（${hint}）不一致。`);
  }
  return { allowedTimesMs, allowStartFrame, allowEndFrame };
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
 * 使用本机既有 ffmpeg 从当前会话已授权的视频修订在明确时间点截单帧 PNG，
 * 落入 ProductionBlobs 并建可引用图片产物修订与可追溯来源，绝不自动外发给任何云端模型。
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
  // 先验本轮用户明确截帧授权与显式时间点（不含尾帧的时刻错配无需探盘即拦截）。
  assertFrameSnapshotAuthorized(db, scope, context.actionSourceMessageId, input.timeMs);

  const { artifact, row: sourceRow, content } = scopedRevision(db, scope, {
    artifactId: input.artifactId,
    revisionId: input.revisionId,
  });
  const sourceMessage = getMessageRow(db, scope.ownerId, context.actionSourceMessageId);
  const versionEvidence = sourceMessage
    ? loadConversationVersionEvidenceIfNeeded(
        db,
        {
          ownerId: scope.ownerId,
          conversationId: scope.conversationId,
          workId: input.workId === undefined ? artifact.work_id : input.workId,
        },
        sourceMessage.text,
      )
    : undefined;
  const mentionedVersions = sourceMessage ? extractExplicitVersionNumbers(sourceMessage.text, versionEvidence) : [];
  if (mentionedVersions.length > 0 && !mentionedVersions.includes(sourceRow.revision_number)) {
    throw new AgentError(
      "INVALID_INPUT",
      `本轮用户明确指向版本 v${mentionedVersions.join("/v")}，当前截帧源修订为 v${sourceRow.revision_number}，请核对版本后再截帧。`,
    );
  }
  if (content.format !== "media" || !ALLOWED_VIDEO_MIMES.has(content.mimeType)) {
    throw new AgentError("INVALID_INPUT", "只能从本会话已有的视频修订（MP4/WebM/MOV）截取静态帧。");
  }
  const targetWorkId = input.workId === undefined ? artifact.work_id : input.workId;
  if (targetWorkId !== null) {
    requireWork(db, scope.ownerId, scope.conversationId, targetWorkId);
    if (artifact.work_id && artifact.work_id !== targetWorkId) {
      throw new AgentError("INVALID_INPUT", "源视频属于其他作品，不能跨作品保存截帧。");
    }
  }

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
  // 拿到真实视频时长后复核尾帧/显式时间点匹配。
  assertFrameSnapshotAuthorized(db, scope, context.actionSourceMessageId, input.timeMs, videoFacts.videoDurationMs, lastFrameMs);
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
