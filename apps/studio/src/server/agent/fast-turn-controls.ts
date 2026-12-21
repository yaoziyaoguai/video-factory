import type { AgentDatabase } from "./db.js";
import { stmt } from "./db.js";
import { operationsFor, snapshotFor, type OperationRow, type RunRow } from "./production-store.js";
import {
  COMPOSE_SUBTITLED_AUDIO_TOOL_NAME,
  SUBTITLE_FROM_UPLOAD_TOOL_NAME,
  type SubtitleShortcutResolution,
} from "./subtitle-shortcut.js";
import {
  EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
  SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
} from "./ordered-cut-plan-domain.js";
import { DELIVER_TEXT_DRAFT_TOOL_NAME } from "./text-creation-domain.js";
import type { LocalCreationSpec, Run } from "../../shared/agent/generated/contracts.js";

export type SubtitleShortcutKind = SubtitleShortcutResolution["kind"];

export const SUBTITLE_SHORTCUT_TOOLS: Readonly<Record<SubtitleShortcutKind, readonly string[]>> = {
  upload: [SUBTITLE_FROM_UPLOAD_TOOL_NAME],
  continue: ["search_materials", COMPOSE_SUBTITLED_AUDIO_TOOL_NAME],
};

export const SHORTCUT_ONLY_TOOL_NAMES = new Set<string>([
  SUBTITLE_FROM_UPLOAD_TOOL_NAME,
  COMPOSE_SUBTITLED_AUDIO_TOOL_NAME,
  DELIVER_TEXT_DRAFT_TOOL_NAME,
  SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
  EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
]);

// —— 受控下载进度解析、脱敏格式化与节流（仅限 import_material / compose_subtitled_audio） ——

export const DOWNLOAD_PROGRESS_TOOL_NAMES = new Set<string>([
  "import_material",
  COMPOSE_SUBTITLED_AUDIO_TOOL_NAME,
]);

export interface VerifiedDownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

const DOWNLOAD_PROGRESS_THROTTLE_MS = 250;

/**
 * 严格校验下载进度字节数：
 * - 仅接受非负安全整数（拒绝 0.1/0.5 浮点、NaN、Infinity、负数及越界不安全整数）；
 * - 携带 totalBytes 时须为正安全整数且 receivedBytes <= totalBytes，绝不把超量字节夹成 100% 误示完成。
 */
export function parseVerifiedDownloadProgress(partialResult: unknown): VerifiedDownloadProgress | null {
  if (!partialResult || typeof partialResult !== "object" || Array.isArray(partialResult)) return null;
  const details = (partialResult as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const raw = (details as { downloadProgress?: unknown }).downloadProgress;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const progress = raw as { receivedBytes?: unknown; totalBytes?: unknown };
  if (
    typeof progress.receivedBytes !== "number"
    || !Number.isSafeInteger(progress.receivedBytes)
    || progress.receivedBytes < 0
  ) {
    return null;
  }
  const receivedBytes = progress.receivedBytes;
  let totalBytes: number | null = null;
  if (progress.totalBytes !== undefined && progress.totalBytes !== null) {
    if (
      typeof progress.totalBytes !== "number"
      || !Number.isSafeInteger(progress.totalBytes)
      || progress.totalBytes <= 0
      || receivedBytes > progress.totalBytes
    ) {
      return null;
    }
    totalBytes = progress.totalBytes;
  }
  const percent = totalBytes !== null
    ? Math.floor((receivedBytes / totalBytes) * 100)
    : null;
  return { receivedBytes, totalBytes, percent };
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

/**
 * 生成不含任何 URL、路径、文件名或凭据的简洁中文下载进度文案。
 * 不带“正在”前缀，以匹配 TaskProgress（`正在${scope}${label}`）与 WorkStagePanel（`正在${label}`）的既有拼接规则。
 */
export function formatDownloadProgressLabel(toolName: string, progress: VerifiedDownloadProgress): string {
  const prefix = toolName === COMPOSE_SUBTITLED_AUDIO_TOOL_NAME ? "下载素材并准备合成" : "导入素材";
  if (progress.totalBytes !== null && progress.percent !== null) {
    return `${prefix}（${progress.percent}%，${formatByteSize(progress.receivedBytes)} / ${formatByteSize(progress.totalBytes)}）`;
  }
  if (progress.receivedBytes === 0) {
    return `${prefix}（已连接）`;
  }
  return `${prefix}（已下载 ${formatByteSize(progress.receivedBytes)}）`;
}

export interface DownloadProgressThrottleState {
  lastEmittedAtMs: number;
  lastReceivedBytes: number;
  lastPercent: number | null;
  lastLabel: string;
}

export function shouldEmitDownloadProgress(
  prev: DownloadProgressThrottleState | undefined,
  next: VerifiedDownloadProgress,
  label: string,
  nowMs: number,
  throttleMs = DOWNLOAD_PROGRESS_THROTTLE_MS,
): boolean {
  if (!prev) return true;
  if (label === prev.lastLabel) return false;
  // 防乱序回退：同一工具调用内仅接受非递减字节，避免乱序事件让进度倒走。
  if (next.receivedBytes < prev.lastReceivedBytes) return false;
  const reachedExactTotal = next.totalBytes !== null && next.receivedBytes === next.totalBytes;
  if (reachedExactTotal) return true;
  if (nowMs - prev.lastEmittedAtMs >= throttleMs) return true;
  if (next.percent !== null && prev.lastPercent !== null && next.percent - prev.lastPercent >= 10) {
    return true;
  }
  return false;
}

// —— 本地渲染交付实时状态查询与确定性收尾 ——

export interface RenderDeliveryOutputSummary {
  artifactId: string;
  revisionId: string;
  title: string;
  kind: string;
  revisionNumber: number;
  durationMs: number | null;
}

export interface RenderDeliveryStatus {
  runId: string;
  workId: string;
  title: string;
  state: Run["state"];
  purpose: LocalCreationSpec["purpose"];
  issueCode: NonNullable<Run["issue"]>["code"] | null;
  /** 仅当最终输出操作明确记录了 output_revision_id 时才存在，绝不把缺失输出或中间素材当成最终成片。 */
  finalOutput: RenderDeliveryOutputSummary | null;
}

export function verifyLocalRenderRunForFastFinish(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string; requestId: string },
  runId: string,
  expectedWorkId: string,
): { runId: string; workId: string } | null {
  if (!db.open || !runId || !expectedWorkId) return null;
  const row = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(runId) as RunRow | undefined;
  if (
    !row
    || row.owner_id !== scope.ownerId
    || row.conversation_id !== scope.conversationId
    || row.proposal_id !== null
    || row.source_request_id !== scope.requestId
    || row.work_id !== expectedWorkId
  ) {
    return null;
  }
  const snapshot = snapshotFor(db, row);
  if (snapshot.kind !== "local" || snapshot.spec.purpose !== "production") return null;
  return { runId: row.id, workId: row.work_id };
}

interface FinalRevisionRow {
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  title: string;
  kind: string;
  contentJson: string;
}

function buildFinalOutputSummary(rev: FinalRevisionRow | undefined): RenderDeliveryOutputSummary | null {
  if (!rev) return null;
  const content = JSON.parse(rev.contentJson) as { format?: unknown; durationMs?: unknown };
  const durationMs = content.format === "media"
    && typeof content.durationMs === "number"
    && Number.isFinite(content.durationMs)
    && content.durationMs > 0
    ? Math.round(content.durationMs)
    : null;
  return {
    artifactId: rev.artifactId,
    revisionId: rev.revisionId,
    title: rev.title,
    kind: rev.kind,
    revisionNumber: rev.revisionNumber,
    durationMs,
  };
}

function parseIssueCode(issueJson: string | null): NonNullable<Run["issue"]>["code"] | null {
  if (!issueJson) return null;
  const parsed = JSON.parse(issueJson) as { code?: unknown };
  return typeof parsed.code === "string" ? (parsed.code as NonNullable<Run["issue"]>["code"]) : null;
}

export function inspectRenderDeliveryStatus(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  runId: string,
): RenderDeliveryStatus | null {
  if (!db.open) return null;
  const row = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(runId) as RunRow | undefined;
  if (!row || row.owner_id !== scope.ownerId || row.conversation_id !== scope.conversationId) {
    return null;
  }
  const snapshot = snapshotFor(db, row);
  if (snapshot.kind !== "local") return null;
  const ops = operationsFor(db, row.id);
  const finalOp = ops.find(op => op.id === snapshot.spec.finalOutput.operationId);
  const finalRev = finalOp && finalOp.state === "succeeded" && finalOp.output_revision_id
    ? (stmt(
      db,
      `SELECT r.artifact_id AS artifactId, r.id AS revisionId, r.revision_number AS revisionNumber,
              a.title AS title, a.kind AS kind, r.content_json AS contentJson
       FROM artifact_revisions r
       JOIN artifacts a ON a.id = r.artifact_id
       WHERE r.id = ? AND r.run_id = ? AND a.owner_id = ? AND a.conversation_id = ?`,
    ).get(finalOp.output_revision_id, row.id, scope.ownerId, scope.conversationId) as FinalRevisionRow | undefined)
    : undefined;

  return {
    runId: row.id,
    workId: row.work_id,
    title: row.title,
    state: row.state,
    purpose: snapshot.spec.purpose,
    issueCode: parseIssueCode(row.issue_json),
    finalOutput: buildFinalOutputSummary(finalRev),
  };
}

/**
 * 批量读取本回合已受理本地渲染运行的实时状态投影（常数次查询，无 N+1），
 * 仅在本回合确实受理了本地渲染时调用，避免影响普通对话。
 */
export function inspectRequestLocalRenderStatuses(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string; requestId: string },
  runIds: readonly string[],
): RenderDeliveryStatus[] {
  if (!db.open || runIds.length === 0) return [];
  const uniqueIds = [...new Set(runIds)];
  const idsJson = JSON.stringify(uniqueIds);
  const rows = stmt(
    db,
    `SELECT * FROM production_runs
     WHERE owner_id = ? AND conversation_id = ? AND source_request_id = ? AND proposal_id IS NULL
       AND id IN (SELECT value FROM json_each(?))
     ORDER BY created_seq ASC`,
  ).all(scope.ownerId, scope.conversationId, scope.requestId, idsJson) as RunRow[];
  if (rows.length === 0) return [];

  const matchedRunIdsJson = JSON.stringify(rows.map(r => r.id));
  const snapshotIdsJson = JSON.stringify([...new Set(rows.map(r => r.snapshot_id))]);
  const snapshots = new Map<string, LocalCreationSpec>();
  for (const s of stmt(db, "SELECT id, spec_json FROM production_snapshots WHERE id IN (SELECT value FROM json_each(?))").all(snapshotIdsJson) as Array<{ id: string; spec_json: string }>) {
    const parsed = JSON.parse(s.spec_json) as { type?: unknown };
    if (parsed.type === "local_creation") snapshots.set(s.id, parsed as LocalCreationSpec);
  }

  const opsByRun = new Map<string, OperationRow[]>();
  for (const op of stmt(db, "SELECT * FROM production_operations WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(matchedRunIdsJson) as OperationRow[]) {
    const list = opsByRun.get(op.run_id);
    if (list) list.push(op);
    else opsByRun.set(op.run_id, [op]);
  }

  const finalRevIds: string[] = [];
  const finalRevIdByRun = new Map<string, string>();
  for (const row of rows) {
    const spec = snapshots.get(row.snapshot_id);
    if (!spec) continue;
    const finalOp = (opsByRun.get(row.id) ?? []).find(op => op.id === spec.finalOutput.operationId);
    if (finalOp && finalOp.state === "succeeded" && finalOp.output_revision_id) {
      finalRevIds.push(finalOp.output_revision_id);
      finalRevIdByRun.set(row.id, finalOp.output_revision_id);
    }
  }

  const revById = new Map<string, FinalRevisionRow & { runId: string }>();
  if (finalRevIds.length > 0) {
    const revRows = stmt(
      db,
      `SELECT r.run_id AS runId, r.artifact_id AS artifactId, r.id AS revisionId, r.revision_number AS revisionNumber,
              a.title AS title, a.kind AS kind, r.content_json AS contentJson
       FROM artifact_revisions r
       JOIN artifacts a ON a.id = r.artifact_id
       WHERE r.id IN (SELECT value FROM json_each(?)) AND a.owner_id = ? AND a.conversation_id = ?`,
    ).all(JSON.stringify(finalRevIds), scope.ownerId, scope.conversationId) as Array<FinalRevisionRow & { runId: string }>;
    for (const rev of revRows) revById.set(rev.revisionId, rev);
  }

  const results: RenderDeliveryStatus[] = [];
  for (const row of rows) {
    const spec = snapshots.get(row.snapshot_id);
    if (!spec) continue;
    const revId = finalRevIdByRun.get(row.id);
    const rev = revId ? revById.get(revId) : undefined;
    const matchedRev = rev && rev.runId === row.id ? rev : undefined;
    results.push({
      runId: row.id,
      workId: row.work_id,
      title: row.title,
      state: row.state,
      purpose: spec.purpose,
      issueCode: parseIssueCode(row.issue_json),
      finalOutput: buildFinalOutputSummary(matchedRev),
    });
  }
  return results;
}

function formatDurationLabel(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) return "";
  const seconds = Math.round(durationMs / 100) / 10;
  return Number.isInteger(seconds) ? `（约 ${seconds} 秒）` : `（约 ${seconds.toFixed(1)} 秒）`;
}

/**
 * 基于数据库实时 run 状态与最终输出修订构造确定性收尾答复。
 * 失败与异常沿用生产工作台固定安全措辞，不将原始日志或敏感文本拼进聊天正文，详情交由工作台运行卡片呈现。
 */
export function formatRenderDeliveryReply(status: RenderDeliveryStatus): string {
  const titleLabel = `「${status.title}」`;
  if (status.state === "succeeded") {
    if (status.finalOutput) {
      const durationText = formatDurationLabel(status.finalOutput.durationMs);
      const outputLabel = `「${status.finalOutput.title}」v${status.finalOutput.revisionNumber}${durationText}`;
      return `${outputLabel}已渲染完成，可直接点击工作台播放核对；满意后可定稿入库，或告诉我需要继续调整的地方。`;
    }
    return `${titleLabel}本地渲染已结束，请以当前作品工作台状态卡为准查看最终结果。`;
  }
  if (status.state === "failed") {
    return `${titleLabel}本地渲染未完成，请在工作台运行详情查看失败原因并调整后重试。`;
  }
  if (status.state === "cancelled") {
    return `${titleLabel}本地渲染已停止，未生成新的成片版本。`;
  }
  if (status.state === "cancel_requested") {
    return `${titleLabel}已收到停止本次本地渲染的请求，请以工作台实时状态卡为准。`;
  }
  if (status.state === "unknown") {
    return `${titleLabel}本地渲染状态待核实，请以工作台实时状态卡为准，避免重复提交。`;
  }
  return `${titleLabel}已提交本地渲染任务；实时进度与成片结果请以当前作品工作台状态卡为准。`;
}
