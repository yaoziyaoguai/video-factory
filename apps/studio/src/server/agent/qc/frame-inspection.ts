import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { getRevisionRow } from "../artifact-store.js";
import { getRequestRow } from "../conversation-store.js";
import { checkMediaOutboundAccess } from "../media-outbound-gateway.js";
import { stmt, type AgentDatabase } from "../db.js";
import { AgentToolError } from "../errors.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "../local-media-scheduler.js";
import { extractVideoFrames, probeVideoFile } from "../media-probe.js";
import type { ProductionBlobs } from "../production-blobs.js";
import { operationsFor } from "../production-store.js";
import type { AgentClock } from "../util.js";
import {
  assertContinuationToolAllowed,
  getContinuationForRequest,
  isDeliveryQcContinuation,
  recordReceivedDeliveryFrames,
  resolveContinuationAllowSet,
  resolveContinuationQcFrameAuth,
  type ContinuationDelegationPayload,
  type ContinuationQcFrameAuth,
  type ContinuationRow,
} from "../director/continuation.js";
import {
  renderStoryboardContactSheets,
  type StoryboardShotItem,
  type StoryboardSequence,
} from "../director/storyboard-sheet.js";
import type { MediaContent, OperationSpec } from "../../../shared/agent/generated/contracts.js";
import type { PersistedLipMouthRoi } from "../lip-contract.js";
import {
  extractTimelineForRunRevision,
  MAX_QC_INSPECT_FRAMES,
  normalizeAuthorizedMouthRoi,
  type DeliveryQcConstraints,
  type DeliveryQcLipSyncTarget,
} from "./delivery-qc.js";
export { MAX_QC_INSPECT_FRAMES };

// 交付前 QC 回合的授权抽帧入口：
// - 普通续剪与普通对话一律返回 null（绝不借普通续剪放宽）；
// - 交付前 QC 仅放行原委托明确有权的确切成片修订（及显式授权对照的允许清单内参考图）；
// - 严格执行 ambiguousTime / allowedTimesMs / allowedRangesMs / outboundRestricted 边界；
// - framesSent / inspectedTimesMs 仅为兼容旧工具的返回块摘要，不能作为模型接收凭据。

export interface AuthorizedQcFrameResult {
  content: (TextContent | ImageContent)[];
  inspectedTimesMs: number[];
  /** 按图片块顺序标注可登记的全帧；局部特写不替代全帧。 */
  preparedFrameTimesMs?: (number | null)[];
  framesSent: boolean;
  privateEditMedia: boolean;
  artifactId: string;
  revisionId: string;
  mouthCropsSent?: number;
}

async function extractAuthorizedMouthCloseupJpeg(
  filePath: string,
  timeMs: number,
  mouthRoi: PersistedLipMouthRoi,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, 30_000);
    // 严格按已校验实际成片像素坐标 mouthRoi 裁切嘴部特写，严禁回退中央固定框冒充嘴部证据。
    const child = spawn("ffmpeg", [
      "-nostdin",
      "-v", "error",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-ss", (Math.max(0, timeMs) / 1000).toFixed(3),
      "-i", filePath,
      "-an",
      "-frames:v", "1",
      "-vf", `crop=${mouthRoi.width}:${mouthRoi.height}:${mouthRoi.x}:${mouthRoi.y},scale='min(max(iw*2,160),640)':-2:flags=bicubic`,
      ...LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
      "-f", "image2",
      "-c:v", "mjpeg",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const chunks: Buffer[] = [];
    const readStdout = async () => {
      for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    };
    try {
      const [code] = await Promise.all([closed, readStdout()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (code !== 0) return null;
      const out = Buffer.concat(chunks);
      return out.length > 0 ? out : null;
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

function matchLipSyncFrameTarget(
  timeMs: number,
  targets: readonly DeliveryQcLipSyncTarget[] | undefined,
): { role: string; target?: DeliveryQcLipSyncTarget } | null {
  if (!targets || targets.length === 0) return null;
  for (const target of targets) {
    const inVoiced = (target.voicedTimeMs !== null && Math.abs(timeMs - target.voicedTimeMs) <= 200)
      || target.voicedWindows.some(w => timeMs >= w.startMs - 100 && timeMs <= w.endMs + 100);
    const inSilent = (target.silentTimeMs !== null && Math.abs(timeMs - target.silentTimeMs) <= 200)
      || target.silentWindows.some(w => timeMs >= w.startMs - 100 && timeMs <= w.endMs + 100);
    if (inSilent && !inVoiced) return { role: `口型核查·相邻停顿帧/seg#${target.segmentIndex}`, target };
    if (inVoiced) return { role: `口型核查·发声帧/seg#${target.segmentIndex}`, target };
    if (timeMs >= target.startMs && timeMs <= target.endMs) return { role: `口型核查·段内帧/seg#${target.segmentIndex}`, target };
  }
  return { role: "口型核查·参考帧" };
}

export interface InspectAuthorizedQcArtifactParams {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  clock: AgentClock;
  requestId: string;
  artifactId: string;
  revisionId: string;
  frameTimesMs?: readonly number[];
  viewMode?: "frames" | "storyboard";
  sequence?: StoryboardSequence;
  signal?: AbortSignal;
}

function isTimeAllowedByConstraints(timeMs: number, constraints: DeliveryQcConstraints): boolean {
  const hasPoints = constraints.allowedFrameTimesMs.length > 0;
  const hasRanges = constraints.allowedFrameRangesMs.length > 0;
  if (!hasPoints && !hasRanges) return true;
  if (constraints.allowedFrameTimesMs.includes(timeMs)) return true;
  return constraints.allowedFrameRangesMs.some(range => timeMs >= range.startMs && timeMs <= range.endMs);
}

function resolveAuthorizedFrameTimes(
  durationMs: number,
  requestedTimesMs: readonly number[] | undefined,
  suggestedTimesMs: readonly number[] | undefined,
  constraints: DeliveryQcConstraints,
): number[] {
  if (constraints.ambiguousVisualTime) {
    throw new AgentToolError("INVALID_INPUT", "原委托画面查看时间存在歧义，禁止抽帧外发，请按秒明确指定单帧或时间区间。");
  }
  const hasPoints = constraints.allowedFrameTimesMs.length > 0;
  const hasRanges = constraints.allowedFrameRangesMs.length > 0;
  const maxMs = Math.max(0, durationMs - 40);
  const clamp = (ms: number) => Math.max(0, Math.min(maxMs, Math.round(ms)));

  if (requestedTimesMs && requestedTimesMs.length > 0) {
    const out: number[] = [];
    for (const t of requestedTimesMs) {
      if (!Number.isFinite(t) || t < 0 || t > durationMs + 50) {
        throw new AgentToolError("INVALID_INPUT", `抽帧时刻 ${t}ms 超出视频时长（${durationMs}ms）。`);
      }
      const rounded = Math.round(t);
      if ((hasPoints || hasRanges) && !isTimeAllowedByConstraints(rounded, constraints)) {
        throw new AgentToolError("INVALID_INPUT", `抽帧时刻 ${rounded}ms 超出原委托明确允许的画面时间点或区间，已拒绝外发。`);
      }
      const clamped = clamp(rounded);
      if (!isTimeAllowedByConstraints(clamped, constraints)) {
        throw new AgentToolError("INVALID_INPUT", "片尾调整后抽帧时刻超出授权范围。");
      }
      if (!out.includes(clamped)) out.push(clamped);
      if (out.length >= MAX_QC_INSPECT_FRAMES) break;
    }
    return out.sort((a, b) => a - b);
  }

  // 仅指定离散时间点（无区间）时严禁退回全片头/中/尾抽帧，只允许显式传入或严格落在该离散点集合内。
  if (hasPoints && !hasRanges) {
    throw new AgentToolError("INVALID_INPUT", "原委托仅授权指定离散画面时刻，必须显式提供允许范围内的 frameTimesMs，禁止全片抽帧。");
  }

  if (hasRanges) {
    const filteredSuggested = (suggestedTimesMs ?? []).filter(t => isTimeAllowedByConstraints(Math.round(t), constraints));
    const candidates: number[] = [...filteredSuggested];
    if (candidates.length === 0) {
      for (const r of constraints.allowedFrameRangesMs) {
        const lo = Math.max(0, r.startMs);
        const hi = Math.min(durationMs, r.endMs);
        if (hi <= lo) continue;
        candidates.push(Math.round(lo + Math.min(200, (hi - lo) * 0.15)));
        candidates.push(Math.round((lo + hi) / 2));
        candidates.push(Math.round(hi - Math.min(200, (hi - lo) * 0.15)));
      }
    }
    const out: number[] = [];
    for (const t of candidates) {
      if (t < 0 || t > durationMs + 50) continue;
      if (!isTimeAllowedByConstraints(Math.round(t), constraints)) continue;
      const clamped = clamp(t);
      if (!isTimeAllowedByConstraints(clamped, constraints)) continue;
      if (!out.includes(clamped)) out.push(clamped);
      if (out.length >= MAX_QC_INSPECT_FRAMES) break;
    }
    if (out.length === 0) {
      throw new AgentToolError("INVALID_INPUT", "原委托允许的画面时间区间与当前成片时长无有效交集，拒绝抽帧。");
    }
    return out.sort((a, b) => a - b);
  }

  const fallback = suggestedTimesMs?.length
    ? suggestedTimesMs
    : [0, Math.round(maxMs / 2), maxMs];
  const out: number[] = [];
  for (const t of fallback) {
    const clamped = clamp(t);
    if (!out.includes(clamped)) out.push(clamped);
    if (out.length >= MAX_QC_INSPECT_FRAMES) break;
  }
  return out.sort((a, b) => a - b);
}

export async function readAuthorizedQcArtifactFrames(params: {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  ownerId: string;
  conversationId: string;
  artifactId: string;
  revisionId: string;
  frameTimesMs?: readonly number[];
  viewMode?: "frames" | "storyboard";
  sequence?: StoryboardSequence;
  storyboardShots?: readonly StoryboardShotItem[];
  isPriorComparison?: boolean;
  suggestedTimesMs?: readonly number[];
  lipSyncTargets?: readonly DeliveryQcLipSyncTarget[];
  constraints: DeliveryQcConstraints;
  signal?: AbortSignal;
}): Promise<AuthorizedQcFrameResult> {
  const { db, blobs, ownerId, conversationId, artifactId, revisionId, constraints, signal } = params;
  const viewMode = params.viewMode ?? "frames";
  const revRow = getRevisionRow(db, artifactId, revisionId);
  if (!revRow) {
    throw new AgentToolError("NOT_FOUND", "没有找到该交付复核目标的产物修订。");
  }
  const content = JSON.parse(revRow.content_json) as {
    format?: string;
    blobId?: string;
    mimeType?: string;
    durationMs?: number | null;
  };
  if (content.format !== "media" || !content.blobId || !content.mimeType) {
    throw new AgentToolError("INVALID_INPUT", "该修订不是可抽帧核查的媒体产物。");
  }

  // 故事板模式（viewMode === "storyboard"）安全隔离：
  // 1) 仅支持成片视频，图片或非视频一律抛 INVALID_INPUT；
  // 2) 禁外发（如 local_only）时零图像块返回，仅提供镜头数量与时间轴纯文本摘要；
  // 3) 限时只允许单一授权窗内的连续帧，严禁越窗拼接全片；
  // 4) 正常授权返回故事板网格页，inspectedTimesMs 严格返回 []，绝不冒充 1280px 逐帧或 mouthRoi 口型真帧回执。
  if (viewMode === "storyboard") {
    if (!content.mimeType.startsWith("video/")) {
      throw new AgentToolError("INVALID_INPUT", "storyboard 模式仅支持成片视频，不支持图片或非视频修订。");
    }
    const allowOutboundVisual = constraints.visualFramesAllowed
      && !constraints.outboundRestricted
      && !constraints.forbidsLocalCheck;
    if (!allowOutboundVisual) {
      const timelineSummary = (params.storyboardShots ?? []).map(s => ({
        shotIndex: s.shotIndex,
        outputStartMs: s.outputStartMs,
        outputEndMs: s.outputEndMs,
        ...(s.slotLabel ? { slotLabel: s.slotLabel } : {}),
      }));
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            artifactId,
            revisionId,
            revisionNumber: revRow.revision_number,
            viewMode: "storyboard",
            mimeType: content.mimeType,
            durationMs: content.durationMs ?? null,
            framesSentToModel: false,
            shotCount: timelineSummary.length > 0 ? timelineSummary.length : null,
            timelineSummary,
            verificationBoundary: constraints.outboundRestricted
              ? "用户已禁止向模型外发画面（仅本地处理），storyboard 模式已拒绝发送任何图像块，仅返回时间轴纯文本摘要。"
              : "未获向模型外发画面授权，storyboard 模式不发送任何图像块，仅返回时间轴纯文本摘要。",
          }),
        }],
        inspectedTimesMs: [],
        framesSent: false,
        privateEditMedia: false,
        artifactId,
        revisionId,
      };
    }
    const sequence = params.sequence;
    const limited = constraints.allowedFrameRangesMs?.length || constraints.allowedFrameTimesMs?.length;
    const withinRange = sequence && constraints.allowedFrameRangesMs?.some(range =>
      sequence.startMs >= range.startMs && sequence.endMs <= range.endMs);
    if (constraints.ambiguousVisualTime || (limited && !withinRange)) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "当前用户指令限定了可查看的画面时间窗或时刻，禁止使用 storyboard 模式越窗拼接全片画面；请改用 viewMode=\"frames\" 并在授权时码内抽帧。",
      );
    }

    const blob = blobs.get(ownerId, content.blobId);
    if (blob.conversation_id !== conversationId) {
      const linked = db.prepare("SELECT 1 FROM revision_blob_links WHERE revision_id=? AND blob_id=? LIMIT 1")
        .get(revisionId, blob.id);
      if (!linked) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "媒体文件不属于当前会话允许清单。");
      }
    }
    blobs.verify(blob);
    const filePath = blobs.filePath(blob.digest);
    const facts = await probeVideoFile(filePath, undefined, signal);
    const sheetResult = await renderStoryboardContactSheets({
      videoPath: filePath,
      blobDigest: blob.digest,
      probeFacts: facts,
      revisionId,
      ...(sequence ? { sequence } : {}),
      videoDurationMs: facts.videoDurationMs,
      ...(params.storyboardShots && params.storyboardShots.length > 0 ? { shots: params.storyboardShots } : {}),
      ...(signal ? { signal } : {}),
    });
    const blocks: (TextContent | ImageContent)[] = [
      {
        type: "text",
        text: `${sheetResult.summaryText}（artifactId=${artifactId}, revisionId=${revisionId}, revisionNumber=${revRow.revision_number}${params.isPriorComparison ? ", 历史同成片构件只读对照" : ""}；故事板用于画面审看，不替代 1280px 逐帧或 mouthRoi 口型核验回执）：`,
      },
    ];
    for (const page of sheetResult.pages) {
      blocks.push({
        type: "text",
        text: `故事板第 ${page.pageIndex}/${page.totalPages} 页（${page.width}x${page.height}，覆盖${sequence ? "帧" : "镜头"} #${page.coveredShots.map(s => s.shotIndex).join(",#")}）`,
      });
      blocks.push({
        type: "image",
        data: page.bytes.toString("base64"),
        mimeType: page.mimeType,
      });
    }
    const framesSent = sheetResult.pages.length > 0;
    return {
      content: blocks,
      // 严禁把 storyboard_grid 缩略图冒充为 1280px 逐帧或 mouthRoi 口型真帧核验回执
      inspectedTimesMs: [],
      framesSent,
      privateEditMedia: framesSent,
      artifactId,
      revisionId,
    };
  }

  if (constraints.ambiguousVisualTime) {
    throw new AgentToolError("INVALID_INPUT", "原委托画面查看时间表述模糊，禁止向模型外发视频帧。");
  }

  // 未获外发看帧授权或用户要求仅本地处理时，绝不读取/外发像素，只返回结构化边界说明。
  if (!constraints.visualFramesAllowed || constraints.outboundRestricted || constraints.forbidsLocalCheck) {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          artifactId,
          revisionId,
          revisionNumber: revRow.revision_number,
          format: content.format,
          mimeType: content.mimeType,
          durationMs: content.durationMs ?? null,
          framesSentToModel: false,
          verificationBoundary: constraints.outboundRestricted
            ? "用户已禁止向模型外发画面（仅本地处理），已拒绝发送任何图片或视频帧；汇报时必须如实披露未视觉核对错人/画面语义。"
            : "本委托未明确授权向模型外发查看视频帧，仅返回媒体元数据；汇报时必须如实披露未视觉核对错人/画面语义。",
        }),
      }],
      inspectedTimesMs: [],
      framesSent: false,
      privateEditMedia: false,
      artifactId,
      revisionId,
    };
  }

  const blob = blobs.get(ownerId, content.blobId);
  if (blob.conversation_id !== conversationId) {
    const linked = db.prepare("SELECT 1 FROM revision_blob_links WHERE revision_id=? AND blob_id=? LIMIT 1")
      .get(revisionId, blob.id);
    if (!linked) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "媒体文件不属于当前会话允许清单。");
    }
  }
  blobs.verify(blob);
  const filePath = blobs.filePath(blob.digest);

  // 图片参考素材（仅当真实读到有效字节才返回图片块与 framesSent=true）
  if (content.mimeType.startsWith("image/")) {
    const raw = await readFile(filePath);
    if (raw.length === 0) {
      throw new AgentToolError("INVALID_INPUT", "参考图片文件为空，无法核对。");
    }
    const mimeType = content.mimeType === "image/png" || content.mimeType === "image/webp"
      ? content.mimeType
      : "image/jpeg";
    return {
      content: [
        { type: "text", text: `交付前有权参考图（artifactId=${artifactId}, revisionId=${revisionId}，仅限本轮核对，跨轮自动脱敏）：` },
        { type: "image", data: raw.toString("base64"), mimeType },
      ],
      inspectedTimesMs: [0],
      framesSent: true,
      privateEditMedia: true,
      artifactId,
      revisionId,
    };
  }

  if (!content.mimeType.startsWith("video/")) {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          artifactId,
          revisionId,
          revisionNumber: revRow.revision_number,
          mimeType: content.mimeType,
          durationMs: content.durationMs ?? null,
          framesSentToModel: false,
          note: "音频修订不提供视频帧抽取。",
        }),
      }],
      inspectedTimesMs: [],
      framesSent: false,
      privateEditMedia: false,
      artifactId,
      revisionId,
    };
  }

  const facts = await probeVideoFile(filePath, undefined, signal);
  const times = resolveAuthorizedFrameTimes(
    facts.videoDurationMs,
    params.frameTimesMs,
    params.suggestedTimesMs,
    constraints,
  );
  const buffers = await extractVideoFrames(filePath, times, signal, "reference");
  const hasLipSyncTargets = Boolean(params.lipSyncTargets && params.lipSyncTargets.length > 0);
  const frameW = facts.displayWidth ?? facts.width;
  const frameH = facts.displayHeight ?? facts.height;
  const blocks: (TextContent | ImageContent)[] = [
    {
      type: "text",
      text: hasLipSyncTargets
        ? `交付前有权抽帧结果（artifactId=${artifactId}, revisionId=${revisionId}, 时长=${facts.videoDurationMs}ms；仅对具备合法 mouthRoi 坐标的段附真实嘴部特写，未听审音频，绝不承诺音素认证）：`
        : `交付前有权抽帧结果（artifactId=${artifactId}, revisionId=${revisionId}, 时长=${facts.videoDurationMs}ms；未听审音频，不得虚称唇音认证）：`,
    },
  ];
  const preparedTimes: number[] = [];
  const preparedFrameTimesMs: (number | null)[] = [];
  let mouthCropsSent = 0;
  for (let i = 0; i < times.length; i++) {
    const buf = buffers[i];
    if (!buf || buf.length === 0) continue;
    const tMs = times[i]!;
    preparedTimes.push(tMs);
    preparedFrameTimesMs.push(tMs);
    const matched = hasLipSyncTargets ? matchLipSyncFrameTarget(tMs, params.lipSyncTargets) : null;
    const validRoi = matched?.target
      ? normalizeAuthorizedMouthRoi(matched.target.mouthRoi, frameW, frameH)
      : null;
    blocks.push({ type: "text", text: matched ? `t=${tMs}ms [${matched.role}]` : `t=${tMs}ms` });
    blocks.push({ type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" });
    if (hasLipSyncTargets && matched?.target) {
      if (validRoi) {
        const mouthBuf = await extractAuthorizedMouthCloseupJpeg(filePath, tMs, validRoi, signal);
        if (mouthBuf && mouthBuf.length > 0) {
          mouthCropsSent += 1;
          preparedFrameTimesMs.push(null);
          blocks.push({
            type: "text",
            text: `t=${tMs}ms [${matched.role}·mouthRoi(${validRoi.x},${validRoi.y},${validRoi.width}x${validRoi.height})嘴部局部放大]`,
          });
          blocks.push({ type: "image", data: mouthBuf.toString("base64"), mimeType: "image/jpeg" });
        }
      } else {
        blocks.push({
          type: "text",
          text: `t=${tMs}ms [${matched.role}·缺少合法 mouthRoi 坐标，未裁嘴部特写，严禁假装已核嘴部]`,
        });
      }
    }
  }
  const framesSent = preparedTimes.length > 0;
  return {
    content: blocks,
    inspectedTimesMs: preparedTimes,
    preparedFrameTimesMs,
    framesSent,
    privateEditMedia: framesSent,
    artifactId,
    revisionId,
    ...(hasLipSyncTargets ? { mouthCropsSent } : {}),
  };
}

/** 判断候选修订是否属于同作品同一目标成片构件（qc.currentArtifactId）的历史已成功成片修订（只读对照）。 */
function checkPriorSameArtifactDeliveryCut(
  db: AgentDatabase,
  cont: ContinuationRow,
  delegation: ContinuationDelegationPayload,
  qc: NonNullable<ContinuationDelegationPayload["deliveryQc"]>,
  params: { artifactId: string; revisionId: string },
  revRow: { run_id: string | null },
  content: { format?: string; mimeType?: string },
): boolean {
  if (!qc.currentArtifactId || params.artifactId !== qc.currentArtifactId) return false;
  if (qc.currentRevisionId === params.revisionId) return false;
  if (content.format !== "media" || !content.mimeType?.startsWith("video/")) return false;
  if (!revRow.run_id) return false;

  const artRow = stmt(db, `
    SELECT owner_id, conversation_id, work_id, kind
    FROM artifacts
    WHERE id = ?
  `).get(params.artifactId) as {
    owner_id: string;
    conversation_id: string;
    work_id: string | null;
    kind: string;
  } | undefined;
  if (
    !artRow
    || artRow.owner_id !== cont.owner_id
    || artRow.conversation_id !== cont.conversation_id
    || (artRow.work_id !== null && artRow.work_id !== cont.work_id)
    || artRow.kind === "project"
  ) {
    return false;
  }

  const runRow = stmt(db, `
    SELECT id, owner_id, conversation_id, work_id, state, proposal_id, snapshot_id
    FROM production_runs
    WHERE id = ?
  `).get(revRow.run_id) as {
    id: string;
    owner_id: string;
    conversation_id: string;
    work_id: string;
    state: string;
    proposal_id: string | null;
    snapshot_id: string;
  } | undefined;
  if (
    !runRow
    || runRow.owner_id !== cont.owner_id
    || runRow.conversation_id !== cont.conversation_id
    || runRow.work_id !== cont.work_id
    || runRow.state !== "succeeded"
  ) {
    return false;
  }

  const targetRunId = revRow.run_id;
  // 1) 直接命中当前 QC 历史或本续剪绑定运行
  if (
    qc.runHistory.some(h => h.runId === targetRunId)
    || (qc.checkedRunIds ?? []).includes(targetRunId)
    || qc.lastUsableVersion?.runId === targetRunId
    || cont.run_id === targetRunId
    || cont.delivery_run_id === targetRunId
    || delegation.localQcRootRunId === targetRunId
  ) {
    return true;
  }

  // 2) 从当前/历史 QC 成片运行沿 remix_of_run_id 可追溯的同作品祖先成片运行
  const queue: string[] = [];
  const visited = new Set<string>();
  const enqueue = (rid: string | null | undefined) => {
    if (rid && !visited.has(rid)) {
      visited.add(rid);
      queue.push(rid);
    }
  };
  enqueue(qc.currentRunId);
  enqueue(cont.delivery_run_id);
  enqueue(delegation.localQcRootRunId);
  for (const h of qc.runHistory) enqueue(h.runId);
  let hops = 0;
  while (queue.length > 0 && hops < 64) {
    const curId = queue.shift()!;
    hops += 1;
    const parentRow = stmt(db, `
      SELECT remix_of_run_id
      FROM production_runs
      WHERE id = ? AND owner_id = ? AND conversation_id = ? AND work_id = ?
    `).get(curId, cont.owner_id, cont.conversation_id, cont.work_id) as { remix_of_run_id: string | null } | undefined;
    const parentId = parentRow?.remix_of_run_id;
    if (!parentId) continue;
    if (parentId === targetRunId) return true;
    enqueue(parentId);
  }

  // 3) 同一 qc.currentArtifactId 的同作品本地 render 成功产出运行
  const localRenderHit = stmt(db, `
    SELECT 1
    FROM production_operations o
    JOIN production_runs r ON r.id = o.run_id
    LEFT JOIN production_snapshots s ON s.id = r.snapshot_id
    WHERE o.run_id = ?
      AND o.output_revision_id = ?
      AND o.state = 'succeeded'
      AND json_extract(o.spec_json, '$.kind') = 'render'
      AND (json_extract(s.spec_json, '$.type') = 'local_creation' OR r.proposal_id IS NULL)
    LIMIT 1
  `).get(targetRunId, params.revisionId);
  return Boolean(localRenderHit);
}

function maySendRevision(
  db: AgentDatabase, cont: ContinuationRow, requestId: string, artifactId: string, revisionId: string,
): boolean {
  const request = getRequestRow(db, cont.owner_id, requestId);
  return request?.conversation_id === cont.conversation_id && request.state === "running"
    && !request.stop_requested && !request.delivery_closed && request.media_outbound_policy === "allow_bound_model"
    && checkMediaOutboundAccess(db, {
      ownerId: cont.owner_id, conversationId: cont.conversation_id, boundWorkId: cont.work_id,
      requestId: cont.source_request_id, actionSourceMessageId: cont.source_message_id, artifactId, revisionId,
    }).visualAllowed;
}

/** 只消费 Pi 确认接收的全帧。并行工具可能相隔多次状态变更，事务内重取当前版，绝不回写解码前的快照。 */
export function recordReceivedQcFrames(
  db: AgentDatabase,
  now: string,
  requestId: string,
  frames: readonly { revisionId: string; timeMs?: number | null }[],
): void {
  if (!frames.length) return;
  const append = () => {
    const cont = getContinuationForRequest(db, requestId);
    if (!cont || cont.state !== "running" || !isDeliveryQcContinuation(cont)) return;
    const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
    const qc = delegation.deliveryQc!;
    const { currentArtifactId: artifactId, currentRevisionId, currentRunId } = qc;
    if (!artifactId || !currentRevisionId || !currentRunId || qc.latestReport?.runId !== currentRunId
      || !maySendRevision(db, cont, requestId, artifactId, currentRevisionId)) return;
    const auth = resolveContinuationQcFrameAuth(db, cont);
    if (!auth.visualAllowed || auth.constraints.ambiguousVisualTime) return;

    // 同一时码可同时出现在多个版本，去重必须在各修订内进行。
    const byRevision = new Map<string, Set<number>>();
    for (const { revisionId, timeMs } of frames) {
      if (timeMs == null || !Number.isSafeInteger(timeMs) || timeMs < 0
        || !isTimeAllowedByConstraints(timeMs, auth.constraints)) continue;
      const times = byRevision.get(revisionId) ?? new Set<number>();
      times.add(timeMs);
      byRevision.set(revisionId, times);
    }
    if (!byRevision.size) return;
    assertContinuationToolAllowed(db, requestId, "read_artifact", { artifactId, revisionId: currentRevisionId });
    for (const [revisionId, times] of byRevision) {
      const rev = getRevisionRow(db, artifactId, revisionId);
      if (!rev?.run_id) continue;
      const content = JSON.parse(rev.content_json) as MediaContent;
      if (content.format !== "media" || !content.mimeType.startsWith("video/")) continue;
      if (revisionId === currentRevisionId) {
        if (rev.run_id !== currentRunId) continue;
      } else if (!checkPriorSameArtifactDeliveryCut(db, cont, delegation, qc, { artifactId, revisionId }, rev, content)
        || !maySendRevision(db, cont, requestId, artifactId, revisionId)) {
        continue;
      }
      // 接续层按目标修订自己的成片报告校验时长，不能借用当前版时长裁掉父版的帧。
      recordReceivedDeliveryFrames(db, now, requestId, revisionId, [...times]);
    }
  };
  if (db.inTransaction) append();
  else db.transaction(append).immediate();
}

/** 保留既有调用签名。工具只准备图片，实际接收后的登记由 recordReceivedQcFrames 完成。 */
export async function inspectAuthorizedQcArtifactAndRecord(
  params: InspectAuthorizedQcArtifactParams,
): Promise<AuthorizedQcFrameResult | null> {
  const cont = getContinuationForRequest(params.db, params.requestId);
  if (!cont || !isDeliveryQcContinuation(cont)) return null;

  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const qc = delegation.deliveryQc;
  if (!qc) return null;

  const revRow = getRevisionRow(params.db, params.artifactId, params.revisionId);
  if (!revRow) {
    assertContinuationToolAllowed(params.db, params.requestId, "read_artifact", {
      artifactId: params.artifactId,
      revisionId: params.revisionId,
    });
    throw new AgentToolError("NOT_FOUND", "没有找到该产物修订。");
  }
  const content = JSON.parse(revRow.content_json) as { format?: string; mimeType?: string };
  const isExactCurrentDeliveryCut = qc.currentArtifactId === params.artifactId
    && qc.currentRevisionId === params.revisionId;
  const isPriorSameArtifactDeliveryCut = !isExactCurrentDeliveryCut
    && checkPriorSameArtifactDeliveryCut(params.db, cont, delegation, qc, params, revRow, content);
  const isAllowedReferenceImage = content.format === "media"
    && Boolean(content.mimeType?.startsWith("image/"))
    && (delegation.allowedRevisionIds ?? []).includes(params.revisionId);

  // 同成片构件历史已成功成片修订：仍经 assertContinuationToolAllowed 校验当前续剪存活与工具白名单（按当前成片校验），严禁绕过停手/过期门禁。
  if (isPriorSameArtifactDeliveryCut && qc.currentArtifactId && qc.currentRevisionId) {
    assertContinuationToolAllowed(params.db, params.requestId, "read_artifact", {
      artifactId: qc.currentArtifactId,
      revisionId: qc.currentRevisionId,
    });
  } else {
    assertContinuationToolAllowed(params.db, params.requestId, "read_artifact", {
      artifactId: params.artifactId,
      revisionId: params.revisionId,
    });
  }

  const viewMode = params.viewMode ?? "frames";
  if (viewMode === "storyboard") {
    if (content.format !== "media" || !content.mimeType?.startsWith("video/")) {
      throw new AgentToolError("INVALID_INPUT", "storyboard 模式仅支持成片视频，不支持图片或非视频修订。");
    }
    if (!isExactCurrentDeliveryCut && !isPriorSameArtifactDeliveryCut) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "交付前 QC 阶段仅允许对当前待复校的确切成片修订或同成片构件历史成片生成故事板，禁止外发其他无关视频帧。");
    }
  } else {
    // 交付回看阶段抽帧严格收口：视频仅允许当前待复校的确切成片修订（或同成片构件历史已成功成片修订只读对照），图片仅允许原委托冻结清单内的参考图对照。
    if (
      content.format === "media"
      && content.mimeType?.startsWith("video/")
      && !isExactCurrentDeliveryCut
      && !isPriorSameArtifactDeliveryCut
    ) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "交付前 QC 阶段仅允许对当前待复校的确切成片修订抽帧核查，禁止外发其他无关或上游原片视频帧。");
    }
    if (content.format === "media" && content.mimeType?.startsWith("image/") && !isAllowedReferenceImage) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "交付前 QC 阶段仅允许查看原委托冻结清单内的参考图，禁止外发其他图片。");
    }
    if (content.format !== "media") {
      return null;
    }
  }

  const frameAuth = resolveContinuationQcFrameAuth(params.db, cont);
  const allowed = frameAuth.visualAllowed && maySendRevision(params.db, cont, params.requestId, params.artifactId, params.revisionId);
  let storyboardShots: StoryboardShotItem[] | undefined;
  if (viewMode === "storyboard" && !params.sequence && revRow.run_id) {
    const timeline = extractTimelineForRunRevision(params.db, revRow.run_id, params.revisionId, {
      ownerId: cont.owner_id,
      conversationId: cont.conversation_id,
    });
    const videoSegments = timeline.segments.filter(seg => seg.kind === "video");
    if (videoSegments.length > 0) {
      storyboardShots = videoSegments.map((seg, i) => ({
        shotIndex: seg.shotIndex > 0 ? seg.shotIndex : i + 1,
        outputStartMs: seg.timelineStartMs,
        outputEndMs: seg.timelineEndMs,
        sampleTimeMs: Math.round((seg.timelineStartMs + seg.timelineEndMs) / 2),
        slotLabel: `S${seg.inputSlot + 1}`,
      }));
    }
  }

  const result = await readAuthorizedQcArtifactFrames({
    db: params.db,
    blobs: params.blobs,
    ownerId: cont.owner_id,
    conversationId: cont.conversation_id,
    artifactId: params.artifactId,
    revisionId: params.revisionId,
    viewMode,
    ...(params.sequence ? { sequence: params.sequence } : {}),
    ...(storyboardShots ? { storyboardShots } : {}),
    ...(isPriorSameArtifactDeliveryCut ? { isPriorComparison: true } : {}),
    ...(params.frameTimesMs ? { frameTimesMs: params.frameTimesMs } : {}),
    ...(viewMode === "frames" && isExactCurrentDeliveryCut && qc.latestReport?.suggestedInspectTimesMs?.length
      ? { suggestedTimesMs: qc.latestReport.suggestedInspectTimesMs }
      : {}),
    ...(viewMode === "frames" && isExactCurrentDeliveryCut && qc.latestReport?.lipSyncAudit?.active && qc.latestReport.lipSyncAudit.targets.length > 0
      ? { lipSyncTargets: qc.latestReport.lipSyncAudit.targets }
      : {}),
    constraints: allowed ? frameAuth.constraints : { ...frameAuth.constraints, visualFramesAllowed: false, outboundRestricted: true },
    ...(params.signal ? { signal: params.signal } : {}),
  });

  if (params.signal?.aborted) throw createAbortError(params.signal);
  if (result.framesSent) {
    const live = getContinuationForRequest(params.db, params.requestId);
    const current = live && (JSON.parse(live.delegation_json) as ContinuationDelegationPayload).deliveryQc;
    if (!live || live.id !== cont.id || live.state !== "running" || !isDeliveryQcContinuation(live)
      || current?.currentRevisionId !== qc.currentRevisionId || current?.currentRunId !== qc.currentRunId
      || !maySendRevision(params.db, live, params.requestId, params.artifactId, params.revisionId)
      || !resolveContinuationQcFrameAuth(params.db, live).visualAllowed) {
      return {
        artifactId: params.artifactId, revisionId: params.revisionId,
        content: [{ type: "text", text: "交付状态或授权已变化，未附带画面。" }],
        framesSent: false, privateEditMedia: false, inspectedTimesMs: [],
      };
    }
  }
  return result;
}

export interface ResolveAuthorizedQcCandidateVideoParams {
  db: AgentDatabase;
  requestId: string;
  artifactId: string;
  revisionId: string;
  frameTimesMs?: readonly number[];
}

export interface AuthorizedQcCandidateVideo {
  continuation: ContinuationRow;
  frameAuth: ContinuationQcFrameAuth;
  revision: {
    artifactId: string;
    revisionId: string;
    revisionNumber: number;
    content: MediaContent;
  };
  frameTimesMs: readonly number[];
}

/**
 * 交付前 QC 回合的备选原片视频严格筛选（复用原 assertContinuationToolAllowed、resolveContinuationAllowSet(false) 与 QC 授权）：
 * - 仅限同作品原授权清单或本批成功原片的准确视频修订，排除当前及历史交付/返修版；
 * - 必须显式传入非空 frameTimesMs，且通过 resolveContinuationQcFrameAuth（visualAllowed、非禁外发、无歧义、每点在允许范围内）；
 * - 不满足任一条件返回 null，交由原 inspectAuthorizedQcArtifactAndRecord 兜底拒绝。
 */
export function resolveAuthorizedQcCandidateVideo(
  params: ResolveAuthorizedQcCandidateVideoParams,
): AuthorizedQcCandidateVideo | null {
  const existingCont = getContinuationForRequest(params.db, params.requestId);
  if (!existingCont || !isDeliveryQcContinuation(existingCont)) return null;

  // 当前成片构件（含其历史成片修订）绝不走备选原片通道，提前返回 null 交由 inspectAuthorizedQcArtifactAndRecord 统一核验。
  const existingDelegation = JSON.parse(existingCont.delegation_json) as ContinuationDelegationPayload;
  if (existingDelegation.deliveryQc?.currentArtifactId && params.artifactId === existingDelegation.deliveryQc.currentArtifactId) {
    return null;
  }

  const cont = assertContinuationToolAllowed(params.db, params.requestId, "read_artifact", {
    artifactId: params.artifactId,
    revisionId: params.revisionId,
  });
  if (!cont || !isDeliveryQcContinuation(cont)) return null;

  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const qc = delegation.deliveryQc;
  if (!qc) return null;

  if (!params.frameTimesMs || params.frameTimesMs.length === 0) {
    return null;
  }
  if (params.frameTimesMs.some(t => !Number.isFinite(t) || t < 0)) {
    return null;
  }

  const { allowedRevisions } = resolveContinuationAllowSet(params.db, cont, false);
  if (!allowedRevisions.has(params.revisionId)) {
    return null;
  }

  const excludedRunIds = new Set<string>();
  const excludedRevisionIds = new Set<string>();
  const excludedArtifactIds = new Set<string>();
  if (cont.delivery_run_id) excludedRunIds.add(cont.delivery_run_id);
  if (delegation.localQcRootRunId) excludedRunIds.add(delegation.localQcRootRunId);
  if (qc.currentRunId) excludedRunIds.add(qc.currentRunId);
  if (qc.pendingPatchRunId) excludedRunIds.add(qc.pendingPatchRunId);
  if (qc.currentRevisionId) excludedRevisionIds.add(qc.currentRevisionId);
  if (qc.currentArtifactId) excludedArtifactIds.add(qc.currentArtifactId);
  if (qc.lastUsableVersion) {
    if (qc.lastUsableVersion.runId) excludedRunIds.add(qc.lastUsableVersion.runId);
    if (qc.lastUsableVersion.revisionId) excludedRevisionIds.add(qc.lastUsableVersion.revisionId);
    if (qc.lastUsableVersion.artifactId) excludedArtifactIds.add(qc.lastUsableVersion.artifactId);
  }
  for (const rid of qc.checkedRunIds ?? []) {
    if (rid) excludedRunIds.add(rid);
  }
  for (const h of qc.runHistory ?? []) {
    if (h.runId) excludedRunIds.add(h.runId);
    if (h.revisionId) excludedRevisionIds.add(h.revisionId);
    if (h.artifactId) excludedArtifactIds.add(h.artifactId);
  }
  if (excludedRunIds.size > 0) {
    const excludedOutputs = params.db.prepare(`
      SELECT o.output_revision_id, r.artifact_id
      FROM production_operations o
      LEFT JOIN artifact_revisions r ON r.id = o.output_revision_id
      WHERE o.run_id IN (SELECT value FROM json_each(?))
        AND o.output_revision_id IS NOT NULL
    `).all(JSON.stringify([...excludedRunIds])) as Array<{
      output_revision_id: string;
      artifact_id: string | null;
    }>;
    for (const out of excludedOutputs) {
      excludedRevisionIds.add(out.output_revision_id);
      if (out.artifact_id) excludedArtifactIds.add(out.artifact_id);
    }
  }
  if (excludedRevisionIds.has(params.revisionId) || excludedArtifactIds.has(params.artifactId)) {
    return null;
  }

  const row = params.db.prepare(`
    SELECT a.id AS artifact_id, a.owner_id, a.conversation_id, a.work_id, a.kind,
           r.id AS revision_id, r.revision_number, r.content_json
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE r.id = ? AND r.artifact_id = ?
  `).get(params.revisionId, params.artifactId) as {
    artifact_id: string;
    owner_id: string;
    conversation_id: string;
    work_id: string | null;
    kind: string;
    revision_id: string;
    revision_number: number;
    content_json: string;
  } | undefined;
  if (!row) return null;
  if (
    row.owner_id !== cont.owner_id
    || row.conversation_id !== cont.conversation_id
    || (row.work_id !== null && row.work_id !== cont.work_id)
    || row.kind === "project"
  ) {
    return null;
  }

  const parsedContent = JSON.parse(row.content_json) as { format?: string; mimeType?: string; blobId?: string };
  if (
    parsedContent.format !== "media"
    || typeof parsedContent.mimeType !== "string"
    || !parsedContent.mimeType.startsWith("video/")
    || typeof parsedContent.blobId !== "string"
    || !parsedContent.blobId
  ) {
    return null;
  }

  for (const runId of excludedRunIds) {
    for (const opRow of operationsFor(params.db, runId)) {
      let spec: OperationSpec;
      try {
        spec = JSON.parse(opRow.spec_json) as OperationSpec;
      } catch {
        return null;
      }
      if (!spec || typeof spec !== "object" || !Array.isArray(spec.inputs)) return null;
      for (const inp of spec.inputs) {
        if (!inp || typeof inp !== "object" || typeof inp.kind !== "string") return null;
        if (inp.kind === "blob") {
          if (typeof inp.blobId !== "string" || !inp.blobId || inp.blobId === parsedContent.blobId) return null;
        } else if (inp.kind === "artifact_revision") {
          if (
            typeof inp.artifactId !== "string" || !inp.artifactId
            || typeof inp.revisionId !== "string" || !inp.revisionId
            || inp.revisionId === row.revision_id
          ) {
            return null;
          }
          const inputRev = getRevisionRow(params.db, inp.artifactId, inp.revisionId);
          if (!inputRev) return null;
          let inputContent: { format?: string; blobId?: string };
          try {
            inputContent = JSON.parse(inputRev.content_json) as { format?: string; blobId?: string };
          } catch {
            return null;
          }
          if (
            !inputContent || typeof inputContent !== "object"
            || (inputContent.format === "media" && (typeof inputContent.blobId !== "string" || !inputContent.blobId))
            || inputContent.blobId === parsedContent.blobId
          ) {
            return null;
          }
        } else if (inp.kind !== "text" && inp.kind !== "operation_output" && inp.kind !== "project_revision") {
          return null;
        }
      }
    }
  }

  const frameAuth = resolveContinuationQcFrameAuth(params.db, cont);
  if (
    !frameAuth.visualAllowed
    || !maySendRevision(params.db, cont, params.requestId, params.artifactId, params.revisionId)
    || frameAuth.outboundRestricted
    || frameAuth.constraints.outboundRestricted
    || frameAuth.constraints.forbidsLocalCheck
    || frameAuth.constraints.ambiguousVisualTime
    || frameAuth.maxFrames <= 0
  ) {
    return null;
  }
  if (params.frameTimesMs.some(t => !isTimeAllowedByConstraints(t, frameAuth.constraints))) {
    return null;
  }

  return {
    continuation: cont,
    frameAuth,
    revision: {
      artifactId: row.artifact_id,
      revisionId: row.revision_id,
      revisionNumber: row.revision_number,
      content: parsedContent as MediaContent,
    },
    frameTimesMs: params.frameTimesMs,
  };
}
