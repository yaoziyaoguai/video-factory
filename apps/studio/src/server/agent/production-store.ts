import { stmt, type AgentDatabase } from "./db.js";
import type { BillingFact, ExecutionObservation, Finance, LocalCreationSpec, MediaContent, OperationSpec, ProductionSpec, ProviderUsage, Run, RunOrigin, RunSegment } from "../../shared/agent/generated/contracts.js";
import { canonicalJson } from "./util.js";
import { AgentError } from "./errors.js";
import { productionAudioFacts, type ArtifactRevisionRow, type AudioInputs } from "./artifact-store.js";
import { parseFfmpegMemoryGuardReceipt, type FfmpegMemoryGuardReceipt } from "./ffmpeg-memory-guard.js";
import {
  findFinalOutputOperationSpec,
  resolveFinalOutputRecord,
  type FinalOutputResolution,
} from "./run-output-locator.js";

export interface RunRow {
  id: string; owner_id: string; conversation_id: string; work_id: string; snapshot_id: string;
  proposal_id: string | null; source_request_id: string | null; title: string; frozen_target_json: string | null;
  remix_of_run_id: string|null;
  state: Run["state"]; revision: number; created_seq: number;
  issue_json: string | null; lease_owner: string | null; execution_epoch: number; lease_until: string | null;
  created_at: string; updated_at: string;
}
export interface OperationRow {
  run_id: string; id: string; spec_json: string; state: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  output_blob_id: string | null;
  output_revision_id: string | null;
}
export interface AttemptRow {
  id: string; run_id: string; operation_id: string; ordinal: number; request_identity: string;
  phase: "prepared" | "submit_started" | "observed";
  state: "prepared" | ExecutionObservation["state"];
  provider_task_id: string | null; reserve_minor: number; billing_json: string | null;
  billed_minor: number; billing_final: number; billing_conflict: number;
  usage_json?: string | null;
}
export const terminal = (state: string): boolean => ["succeeded", "failed", "cancelled"].includes(state);
export const quoteMinor = (op: OperationSpec): number => op.quotePerAttempt.amountMinor ?? 0;
export function runRow(db: AgentDatabase, id: string): RunRow {
  const row = stmt(db, "SELECT * FROM production_runs WHERE id=?").get(id) as RunRow | undefined;
  if (!row) throw new AgentError("NOT_FOUND", "没有找到这个运行。");
  return row;
}
// 快照双形状读取：旧付费快照无 type（按 paid_production 读）；本地运行是 local_creation。
export type RunSnapshot = { kind: "paid"; spec: ProductionSpec } | { kind: "local"; spec: LocalCreationSpec };
function parseRunSnapshot(specJson: string): RunSnapshot {
  const raw = JSON.parse(specJson);
  if (raw.type === "local_creation") return { kind: "local", spec: raw as LocalCreationSpec };
  return { kind: "paid", spec: raw as ProductionSpec };
}
export function snapshotFor(db: AgentDatabase, run: RunRow): RunSnapshot {
  return parseRunSnapshot((stmt(db, "SELECT spec_json FROM production_snapshots WHERE id=?").get(run.snapshot_id) as { spec_json: string }).spec_json);
}
export function specFor(db: AgentDatabase, run: RunRow): ProductionSpec {
  const snapshot = snapshotFor(db, run);
  if (snapshot.kind !== "paid") throw new AgentError("INVALID_INPUT", "本地运行没有付费制作快照。");
  return snapshot.spec;
}
export function operationsFor(db: AgentDatabase, runId: string): OperationRow[] {
  return stmt(db, "SELECT * FROM production_operations WHERE run_id=? ORDER BY rowid").all(runId) as OperationRow[];
}
// 输出字节可被多操作复用，来源只沿发布事务记录的准确修订，不按 blob 或当前 head 反查。
export function operationOutputRevision(db: AgentDatabase, runId: string, operationId: string): ArtifactRevisionRow | undefined {
  return stmt(db, `SELECT r.* FROM production_operations o JOIN artifact_revisions r ON r.id=o.output_revision_id
    WHERE o.run_id=? AND o.id=?`).get(runId, operationId) as ArtifactRevisionRow | undefined;
}
export function attemptsFor(db: AgentDatabase, runId: string): AttemptRow[] {
  return stmt(db, "SELECT * FROM production_attempts WHERE run_id=? ORDER BY ordinal, rowid").all(runId) as AttemptRow[];
}

/** 统一按冻结 spec.finalOutput 定位该运行的真实最终操作、成功 attempt、输出修订与收据；仅处理快照行缺失或坏 JSON，不吞真实 DB 异常。 */
export function resolveRunFinalOutput(
  db: AgentDatabase,
  run: RunRow,
  preloaded?: {
    snapshot?: RunSnapshot;
    operations?: readonly OperationRow[];
    attempts?: readonly AttemptRow[];
  },
): FinalOutputResolution<OperationRow, AttemptRow> {
  let snapshot = preloaded?.snapshot;
  if (!snapshot) {
    const snapRow = stmt(db, "SELECT spec_json FROM production_snapshots WHERE id=?").get(run.snapshot_id) as { spec_json: string } | undefined;
    if (!snapRow) {
      return {
        ok: false, reason: "snapshot_missing", opSpec: null, opRow: null, succeeded: false,
        outputBlobId: null, outputBlobDigest: null, outputRevision: null,
        attempt: null, attemptOutput: undefined, receiptVerified: false,
      };
    }
    try {
      snapshot = parseRunSnapshot(snapRow.spec_json);
    } catch (err) {
      if (err instanceof SyntaxError) {
        return {
          ok: false, reason: "snapshot_json_corrupt", opSpec: null, opRow: null, succeeded: false,
          outputBlobId: null, outputBlobDigest: null, outputRevision: null,
          attempt: null, attemptOutput: undefined, receiptVerified: false,
        };
      }
      throw err;
    }
  }
  const operations = preloaded?.operations ?? operationsFor(db, run.id);
  const attempts = preloaded?.attempts ?? attemptsFor(db, run.id);
  const revMediaCheck: { value: { revisionId: string; format: string | null; blobId: string | null } | null } = { value: null };
  const resolved = resolveFinalOutputRecord({
    runId: run.id,
    spec: snapshot.spec,
    operations,
    attempts,
    readAttemptOutput: attemptId => attemptOutput(db, attemptId),
    readBlobDigest: blobId =>
      (stmt(db, "SELECT digest FROM production_blobs WHERE id=?").get(blobId) as { digest: string } | undefined)?.digest ?? null,
    readRevision: revisionId => {
      // 仅接受属于本 run 且（若操作记录了 output_blob_id）媒体 blobId 一致的精确修订，拒绝凭任意修订冒充。
      const row = stmt(
        db,
        `SELECT r.artifact_id, r.id, r.run_id, json_extract(r.content_json, '$.format') AS format, json_extract(r.content_json, '$.blobId') AS blob_id
         FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
         WHERE r.id=? AND a.owner_id=? AND a.conversation_id=?`,
      ).get(revisionId, run.owner_id, run.conversation_id) as {
        artifact_id: string; id: string; run_id: string | null; format: string | null; blob_id: string | null;
      } | undefined;
      if (!row) return undefined;
      if (row.run_id !== null && row.run_id !== run.id) return undefined;
      revMediaCheck.value = { revisionId: row.id, format: row.format, blobId: row.blob_id };
      return { artifactId: row.artifact_id, revisionId: row.id };
    },
  });
  // 二次核对：若 opRow 同时记录了 output_blob_id 和 output_revision_id，媒体修订的 blobId 必须匹配（复用同次查询结果）。
  const checkedRev = revMediaCheck.value;
  if (
    resolved.ok
    && resolved.outputBlobId
    && resolved.outputRevision
    && checkedRev?.revisionId === resolved.outputRevision.revisionId
    && checkedRev.format === "media"
    && checkedRev.blobId !== resolved.outputBlobId
  ) {
    return { ...resolved, outputRevision: null, receiptVerified: false };
  }
  return resolved;
}

// —— C1 尝试效果收据 ——

export interface AttemptOutputRow {
  attempt_id: string;
  provider_task_id: string | null;
  blob_id: string | null;
  digest: string | null;
  exit_code: number | null;
  exit_kind: "completed" | "failed" | "terminated" | null;
  detail: string | null;
  created_at: string;
  updated_at: string;
}

export function mergeAttemptUsage(db: AgentDatabase, attemptId: string, usage: ProviderUsage): void {
  // SQLite json_patch 会删除值为 null 的键。音乐未标价是明确的事实，须保留给确认回执和重启恢复。
  const merged = "json_patch(COALESCE(usage_json,'{}'),?)";
  const expression = usage.flow?.creditsQuoted === null
    ? `json_set(${merged}, '$.flow.creditsQuoted', NULL)`
    : merged;
  stmt(db, `UPDATE production_attempts SET usage_json=${expression} WHERE id=?`).run(canonicalJson(usage), attemptId);
}

export function completedUsage(db: AgentDatabase, attemptId: string): Pick<ExecutionObservation,"usage"> {
  const json=stmt(db,"SELECT usage_json FROM production_attempts WHERE id=?").pluck().get(attemptId) as string|null;
  return json ? {usage:JSON.parse(json)} : {};
}

export function attemptOutput(db: AgentDatabase, attemptId: string): AttemptOutputRow | undefined {
  return stmt(db, "SELECT * FROM production_attempt_outputs WHERE attempt_id=?").get(attemptId) as AttemptOutputRow | undefined;
}

const FAILED_RENDER_RECEIPT_FROM = `
  FROM production_runs r
  JOIN production_operations o ON o.run_id = r.id
  JOIN production_attempts a ON a.run_id = o.run_id AND a.operation_id = o.id
  JOIN production_attempt_outputs ao ON ao.attempt_id = a.id
  WHERE r.state = 'failed'
    AND json_extract(o.spec_json, '$.kind') = 'render'
    AND a.state = 'failed'
    AND ao.exit_kind = 'failed'
    AND ao.detail IS NOT NULL
`;

/**
 * 仅按结构化失败回执识别 Linux 本地 ffmpeg 内存熔断：
 * 要求运行与尝试均为明确 failed 终态、操作为本地 render、收据 exit_kind='failed' 且结构化标志有效；
 * 普通失败、用户取消、unknown 无收据或其他通道任务一律返回 null。
 */
export function findRunFfmpegMemoryGuardReceipt(
  db: AgentDatabase,
  runId: string,
): FfmpegMemoryGuardReceipt | null {
  const rows = stmt(db, `
    SELECT ao.detail
    ${FAILED_RENDER_RECEIPT_FROM}
      AND r.id = ?
    ORDER BY a.ordinal DESC, a.rowid DESC
  `).iterate(runId) as IterableIterator<{ detail: string }>;
  for (const row of rows) {
    const receipt = parseFfmpegMemoryGuardReceipt(row.detail);
    if (receipt) return receipt;
  }
  return null;
}

/**
 * 按同作品流式遍历全部触发 Linux 本地 ffmpeg 内存熔断的失败本地渲染运行（不设 LIMIT 截断、不用 LIKE 作证据）；
 * 调用方命中目标委托后提前 return 即可释放游标。
 */
export function* iterateFfmpegMemoryGuardRunsForWork(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string; workId: string },
): Generator<{ run: RunRow; receipt: FfmpegMemoryGuardReceipt }> {
  const seen = new Set<string>();
  const rows = stmt(db, `
    SELECT r.*, ao.detail AS guard_detail
    ${FAILED_RENDER_RECEIPT_FROM}
      AND r.owner_id = ?
      AND r.conversation_id = ?
      AND r.work_id = ?
    ORDER BY r.created_seq DESC, r.rowid DESC, a.ordinal DESC, a.rowid DESC
  `).iterate(scope.ownerId, scope.conversationId, scope.workId) as IterableIterator<RunRow & { guard_detail: string }>;
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    const receipt = parseFfmpegMemoryGuardReceipt(row.guard_detail);
    if (!receipt) continue;
    seen.add(row.id);
    const { guard_detail: _detail, ...run } = row;
    yield { run, receipt };
  }
}

// 收据只前进不后退：已有身份/成品不被空值覆盖；唯一键 attemptId 定位未发布输出。
export function recordAttemptOutput(
  db: AgentDatabase, now: string, attemptId: string,
  patch: {
    providerTaskId?: string; blobId?: string; digest?: string; usage?:import("../../shared/agent/generated/contracts.js").ProviderUsage;
    exitCode?: number; exitKind?: "completed" | "failed" | "terminated"; detail?: string;
  },
): void {
  if (patch.usage) mergeAttemptUsage(db, attemptId, patch.usage);
  stmt(db,
    `INSERT INTO production_attempt_outputs(attempt_id, provider_task_id, blob_id, digest, exit_code, exit_kind, detail, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(attempt_id) DO UPDATE SET
       provider_task_id = COALESCE(provider_task_id, excluded.provider_task_id),
       blob_id = COALESCE(blob_id, excluded.blob_id),
       digest = COALESCE(digest, excluded.digest),
       exit_code = COALESCE(exit_code, excluded.exit_code),
       exit_kind = COALESCE(exit_kind, excluded.exit_kind),
       detail = COALESCE(detail, excluded.detail),
       updated_at = excluded.updated_at`,
  ).run(attemptId, patch.providerTaskId ?? null, patch.blobId ?? null, patch.digest ?? null,
    patch.exitCode ?? null, patch.exitKind ?? null, patch.detail ?? null, now, now);
}

// 尚未确认退出的本地渲染尝试：跨重启继续占用本地并发名额，直到出现退出/成品收据。
export function heldLocalAttemptRuns(db: AgentDatabase): { runId: string }[] {
  return stmt(db,
    `SELECT DISTINCT a.run_id AS runId FROM production_attempts a
     JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
     JOIN production_runs r ON r.id = a.run_id
     WHERE (a.phase = 'submit_started' OR a.state NOT IN ('succeeded','failed','cancelled'))
       AND a.phase <> 'prepared'
       AND r.state NOT IN ('succeeded','failed','cancelled')
       AND json_extract(o.spec_json, '$.kind') = 'render'
       AND NOT EXISTS(SELECT 1 FROM production_attempt_outputs t WHERE t.attempt_id = a.id)`,
  ).all() as { runId: string }[];
}

// 账单是累计净额，不能相加，也不能取 max（金钱更正可以向下）。原始观测另行保留。
export function mergeBilling(db: AgentDatabase, attempt: AttemptRow, billing: BillingFact | null, local: boolean): void {
  if (local) {
    stmt(db, "UPDATE production_attempts SET billing_final=1, billed_minor=0 WHERE id=?").run(attempt.id);
    return;
  }
  if (!billing || billing.kind !== "authoritative") return;
  const prior = attempt.billing_json ? JSON.parse(attempt.billing_json) as Extract<BillingFact, { kind: "authoritative" }> : null;
  if (prior) {
    if (prior.billingFactId !== billing.billingFactId) {
      stmt(db, "UPDATE production_attempts SET billing_conflict=1 WHERE id=?").run(attempt.id); return;
    }
    const order = BigInt(billing.sourceRevision) - BigInt(prior.sourceRevision);
    if (order < 0n) return;
    if (order === 0n) {
      if (prior.netAmount.amountMinor !== billing.netAmount.amountMinor || prior.final !== billing.final) {
        stmt(db, "UPDATE production_attempts SET billing_conflict=1 WHERE id=?").run(attempt.id);
      }
      return;
    }
  }
  // 同一账单的新版本可以更正金额，但不能解释另一个账单身份为何也属于本次尝试。
  const identityConflict = stmt(db, `SELECT 1 FROM ledger_observations WHERE attempt_id=?
    AND json_extract(observation_json,'$.billing.kind')='authoritative'
    AND json_extract(observation_json,'$.billing.billingFactId')<>? LIMIT 1`).get(attempt.id, billing.billingFactId);
  stmt(db, "UPDATE production_attempts SET billing_json=?, billed_minor=?, billing_final=?, billing_conflict=? WHERE id=?")
    .run(canonicalJson(billing), billing.final ? billing.netAmount.amountMinor : attempt.billed_minor, Number(billing.final), Number(!!identityConflict), attempt.id);
}

type BlobFacts = { id: string; mime_type: string; duration_ms: number | null };
type SegmentRevisionFacts = { artifact_id: string; content_json: string; creation_binding_json: string | null };
interface RunBatchContext {
  blobs?: ReadonlyMap<string, BlobFacts>;
  attempts?: readonly AttemptRow[];
  revisionCreatedAt?: ReadonlyMap<string, string>;
  proposals?: ReadonlyMap<string, string | null>;
  revisions?: ReadonlyMap<string, SegmentRevisionFacts>;
  audioInputs?: AudioInputs;
}

export function finances(db: AgentDatabase, run: RunRow, preloadedSpec?: ProductionSpec, preloadedAttempts?: readonly AttemptRow[]): Finance {
  const spec = preloadedSpec ?? specFor(db, run), attempts = preloadedAttempts ?? attemptsFor(db, run.id);
  const settled = attempts.reduce((sum, a) => sum + a.billed_minor, 0);
  let reserved = 0, unknown = 0, needsReconciliation = false;
  for (const a of attempts) {
    if (a.billing_final && !a.billing_conflict) continue;
    if (a.phase === "prepared" && terminal(a.state)) continue;
    const remaining = Math.max(0, a.reserve_minor - a.billed_minor);
    if (a.state === "unknown" || a.billing_conflict || (terminal(a.state) && a.phase !== "prepared")) {
      unknown += remaining; needsReconciliation = true;
    } else reserved += remaining;
  }
  // 运行封套只是一次占用，prepared 是内部划拨；执行结束释放没有提交的剩余份额。
  if (!terminal(run.state)) reserved += Math.max(0, spec.maxSpend.amountMinor - settled - reserved - unknown);
  return {
    state: needsReconciliation ? "pending_reconciliation" : terminal(run.state) && !reserved && !unknown ? "settled" : "reserved",
    currency: "CNY", reservedMinor: reserved, pendingUnknownMinor: unknown, settledMinor: settled,
    priceKind: spec.operations.some(op => op.priceKind === "estimate") ? "estimate" : "bounded",
  };
}

// 操作步骤的只读投影：顺序即冻结规格顺序（production_operations 按插入序），
// media 只在输出落盘（output_blob_id）后给出真实媒体事实，不猜 RevisionRef。
// mime_type 在写入 production_blobs 时已按合同校验，这里只做类型还原。
function runOperations(
  db: AgentDatabase,
  run: RunRow,
  finalOperationId: string,
  preloadedOperations?: OperationRow[],
  batch?: RunBatchContext,
): Pick<Run, "operations" | "colabTiming"> {
  const operations = preloadedOperations ?? operationsFor(db, run.id);
  const blobs = batch?.blobs ?? (operations.some(op => op.output_blob_id !== null)
    ? new Map((stmt(db, "SELECT id, mime_type, duration_ms FROM production_blobs WHERE id IN (SELECT output_blob_id FROM production_operations WHERE run_id=? AND output_blob_id IS NOT NULL)").all(run.id) as BlobFacts[]).map(row => [row.id, row]))
    : new Map<string, BlobFacts>());
  const colabIds: string[] = [];
  const projection = operations.map(operation => {
    const spec = JSON.parse(operation.spec_json) as OperationSpec;
    const blob = operation.output_blob_id ? blobs.get(operation.output_blob_id) : undefined;
    let usage: ProviderUsage | undefined;
    if ((spec.kind === "video" && (spec.model.providerId === "colab" || spec.model.providerId === "flow-browser"))
      || (spec.kind === "music" && spec.model.providerId === "flow-browser")) {
      if (spec.kind === "video" && spec.model.providerId === "colab") colabIds.push(operation.id);
      let json: string | null | undefined;
      if (batch?.attempts !== undefined) {
        // batch.attempts 按 ordinal, rowid 升序；倒序首条即 ordinal 最大的一条尝试。
        for (let i = batch.attempts.length - 1; i >= 0; i--) {
          const candidate = batch.attempts[i]!;
          if (candidate.operation_id === operation.id) {
            json = candidate.usage_json;
            break;
          }
        }
      } else {
        json = stmt(db, "SELECT usage_json FROM production_attempts WHERE run_id=? AND operation_id=? ORDER BY ordinal DESC LIMIT 1")
          .pluck().get(run.id, operation.id) as string | null | undefined;
      }
      if (json) {
        const { providerReceiptId: _internal, ...publicUsage } = JSON.parse(json) as ProviderUsage;
        if (publicUsage.externalUnit === "colab_cu"
          || publicUsage.externalUnit === "flow_video_credits"
          || publicUsage.externalUnit === "flow_music_credits") {
          usage = publicUsage;
        }
      }
    }
    return {
      operationId: operation.id,
      kind: spec.kind,
      state: operation.state,
      media: blob ? { format: "media" as const, blobId: blob.id, mimeType: blob.mime_type as MediaContent["mimeType"], durationMs: blob.duration_ms } : null,
      ...(usage ? { usage } : {}),
    };
  });
  if (!colabIds.length) return { operations: projection };
  const published = batch?.revisionCreatedAt !== undefined
    ? operations.flatMap(op => {
      if (!op.output_revision_id) return [];
      const createdAt = batch.revisionCreatedAt!.get(op.output_revision_id);
      return createdAt !== undefined ? [{ id: op.id, created_at: createdAt }] : [];
    })
    : stmt(db, `SELECT o.id, r.created_at FROM production_operations o
      JOIN artifact_revisions r ON r.id=o.output_revision_id WHERE o.run_id=?`).all(run.id) as { id: string; created_at: string }[];
  const elapsed = new Map(published.map(row => [row.id, Date.parse(row.created_at) - Date.parse(run.created_at)] as const)
    .filter(([, ms]) => Number.isSafeInteger(ms) && ms >= 0));
  const shotTimes = colabIds.flatMap(id => elapsed.has(id) ? [elapsed.get(id)!] : []);
  if (!shotTimes.length) return { operations: projection };
  const finalOutputPlayableMs = elapsed.get(finalOperationId);
  return { operations: projection, colabTiming: {
    firstPlayableMs: Math.min(...shotTimes),
    ...(shotTimes.length === colabIds.length ? { allShotsPlayableMs: Math.max(...shotTimes) } : {}),
    ...(finalOutputPlayableMs !== undefined ? { finalOutputPlayableMs } : {}),
  } };
}

// 运行来源：付费提案或本地免费请求；本地运行 finance 必须为 null。
export function runOrigin(row: RunRow): RunOrigin {
  return row.proposal_id
    ? { kind: "proposal", proposalId: row.proposal_id }
    : { kind: "local_request", requestId: row.source_request_id! };
}

// 快照里的实际输入修订：新付费 spec 取 inputSources 的 artifact_revision，旧快照读 inputRevisions。
export function runInputRevisions(db: AgentDatabase, run: RunRow, preloadedSnapshot?: RunSnapshot): Run["inputRevisions"] {
  const raw = preloadedSnapshot
    ? preloadedSnapshot.spec as ProductionSpec | { inputRevisions: Run["inputRevisions"] }
    : JSON.parse((stmt(db, "SELECT spec_json FROM production_snapshots WHERE id=?").get(run.snapshot_id) as { spec_json: string }).spec_json) as ProductionSpec | { inputRevisions: Run["inputRevisions"] };
  if ("type" in raw) {
    return raw.inputSources.flatMap(source => source.kind === "artifact_revision" ? [{ artifactId: source.artifactId, revisionId: source.revisionId }] : []);
  }
  return raw.inputRevisions;
}

// productionAudioFacts 仅在终产物为 mixed_concat 渲染时产出 audioSummary。
function needsAudioSummary(spec: ProductionSpec | LocalCreationSpec): boolean {
  const finalOp = findFinalOutputOperationSpec(spec);
  return finalOp?.kind === "render" && finalOp.parameters.assembly === "mixed_concat";
}

function cachedAudioInputs(db: AgentDatabase): AudioInputs {
  const revisions = new Map<string, Pick<ArtifactRevisionRow, "content_json" | "run_id"> | undefined>();
  const producers = new Map<string, { id: string; run_order: number; spec_json: string }[]>();
  const durations = new Map<string, number | null>();
  return {
    revision: (artifactId, revisionId) => {
      const key = `${artifactId}\0${revisionId}`;
      if (!revisions.has(key)) {
        revisions.set(key, stmt(db, "SELECT content_json, run_id FROM artifact_revisions WHERE artifact_id=? AND id=?")
          .get(artifactId, revisionId) as Pick<ArtifactRevisionRow, "content_json" | "run_id"> | undefined);
      }
      return revisions.get(key);
    },
    producers: (blobId, before, runId) => {
      const key = `${blobId}\0${before}\0${runId ?? ""}`;
      let cached = producers.get(key);
      if (!cached) {
        cached = stmt(db, `SELECT o.id,r.rowid AS run_order,s.spec_json FROM production_operations o
          JOIN production_runs r ON r.id=o.run_id JOIN production_snapshots s ON s.id=r.snapshot_id
          WHERE o.output_blob_id=? AND r.rowid<? AND (? IS NULL OR r.id=?)`).all(blobId, before, runId, runId) as { id: string; run_order: number; spec_json: string }[];
        producers.set(key, cached);
      }
      return cached;
    },
    duration: blobId => {
      if (!durations.has(blobId)) {
        const row = stmt(db, "SELECT duration_ms FROM production_blobs WHERE id=?").get(blobId) as { duration_ms: number | null } | undefined;
        durations.set(blobId, row?.duration_ms ?? null);
      }
      return durations.get(blobId)!;
    },
  };
}

function assembleRun(
  db: AgentDatabase,
  row: RunRow & { _rowid?: number },
  snapshot: RunSnapshot,
  operations: OperationRow[],
  outputRevisions: Run["outputRevisions"],
  batch?: RunBatchContext,
): Run {
  const origin = runOrigin(row);
  let audioSummary: Run["audioSummary"];
  if (needsAudioSummary(snapshot.spec)) {
    const runOrder = row._rowid ?? (stmt(db, "SELECT rowid AS ordinal FROM production_runs WHERE id=?").get(row.id) as { ordinal: number }).ordinal;
    audioSummary = productionAudioFacts(db, snapshot.spec, runOrder, batch?.audioInputs).audioSummary;
  }
  return {
    id: row.id, conversationId: row.conversation_id, workId: row.work_id, snapshotId: row.snapshot_id,
    title: row.title, revision: row.revision, state: row.state,
    finance: origin.kind === "local_request" ? null : finances(db, row, snapshot.kind === "paid" ? snapshot.spec : undefined, batch?.attempts),
    inputRevisions: runInputRevisions(db, row, snapshot),
    outputRevisions,
    ...runOperations(db, row, snapshot.spec.finalOutput.operationId, operations, batch),
    segments: runSegments(db, row, snapshot, operations, batch), ...(audioSummary ? { audioSummary } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at, issue: row.issue_json ? JSON.parse(row.issue_json) as Run["issue"] : null,
    origin, ...(row.remix_of_run_id ? { remixOf: row.remix_of_run_id } : {}),
  };
}

export function toRun(db: AgentDatabase, row: RunRow): Run {
  const snapshot = snapshotFor(db, row);
  const operations = operationsFor(db, row.id);
  const outputRevisions = stmt(db, "SELECT artifact_id AS artifactId, id AS revisionId FROM artifact_revisions WHERE run_id=? ORDER BY rowid").all(row.id) as Run["outputRevisions"];
  return assembleRun(db, row, snapshot, operations, outputRevisions);
}

// 批量投影多条运行：以常数次 SQLite 批量查询替代逐 run 的 N+1 读取，结果与 rows.map(r => toRun(db, r)) 逐字节一致。
export function batchToRuns(db: AgentDatabase, rows: readonly (RunRow & { _rowid?: number })[]): Run[] {
  if (rows.length === 0) return [];
  const runIdsJson = JSON.stringify(rows.map(row => row.id));
  const snapshotIdsJson = JSON.stringify([...new Set(rows.map(row => row.snapshot_id))]);

  const snapshotById = new Map<string, RunSnapshot>();
  for (const s of stmt(db, "SELECT id, spec_json FROM production_snapshots WHERE id IN (SELECT value FROM json_each(?))").all(snapshotIdsJson) as { id: string; spec_json: string }[]) {
    snapshotById.set(s.id, parseRunSnapshot(s.spec_json));
  }

  const opsByRun = new Map<string, OperationRow[]>();
  const attemptsByRun = new Map<string, AttemptRow[]>();
  const outputsByRun = new Map<string, Run["outputRevisions"]>();
  for (const row of rows) {
    if (!opsByRun.has(row.id)) opsByRun.set(row.id, []);
    if (!attemptsByRun.has(row.id)) attemptsByRun.set(row.id, []);
    if (!outputsByRun.has(row.id)) outputsByRun.set(row.id, []);
  }

  const blobIds = new Set<string>();
  for (const op of stmt(db, "SELECT * FROM production_operations WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(runIdsJson) as OperationRow[]) {
    opsByRun.get(op.run_id)!.push(op);
    if (op.output_blob_id) blobIds.add(op.output_blob_id);
  }
  for (const attempt of stmt(db, "SELECT * FROM production_attempts WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY ordinal, rowid").all(runIdsJson) as AttemptRow[]) {
    attemptsByRun.get(attempt.run_id)!.push(attempt);
  }
  for (const rev of stmt(db, "SELECT run_id, artifact_id AS artifactId, id AS revisionId FROM artifact_revisions WHERE run_id IS NOT NULL AND run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(runIdsJson) as { run_id: string; artifactId: string; revisionId: string }[]) {
    outputsByRun.get(rev.run_id)!.push({ artifactId: rev.artifactId, revisionId: rev.revisionId });
  }

  const colabRunIds = new Set<string>();
  const legacyProposalIds = new Set<string>();
  const segmentRevisionIds = new Set<string>();
  const missingRowidRunIds = new Set<string>();
  let anyMixedConcat = false;

  for (const row of rows) {
    const snapshot = snapshotById.get(row.snapshot_id);
    if (!snapshot) throw new Error(`Missing production_snapshot ${row.snapshot_id} for run ${row.id}`);
    const spec = snapshot.spec;
    for (const op of spec.operations) {
      if (op.kind === "video" && op.model.providerId === "colab") {
        colabRunIds.add(row.id);
        break;
      }
    }
    const finalOp = findFinalOutputOperationSpec(spec);
    if (finalOp?.kind === "render") {
      if (finalOp.parameters.assembly === "mixed_concat") {
        anyMixedConcat = true;
        if (row._rowid === undefined) missingRowidRunIds.add(row.id);
      }
      if (finalOp.parameters.assembly !== "code_project" && finalOp.parameters.assembly !== "audio_podcast" && finalOp.parameters.segmentIds) {
        if ("type" in spec) {
          for (const input of spec.reviewInputs) {
            if (input.source.kind === "artifact_revision") segmentRevisionIds.add(input.source.revisionId);
          }
        } else if (row.proposal_id) {
          legacyProposalIds.add(row.proposal_id);
        }
        for (const input of finalOp.inputs) {
          if (input.kind === "artifact_revision") segmentRevisionIds.add(input.revisionId);
          else if (input.kind === "blob") blobIds.add(input.blobId);
        }
      }
    }
  }

  const proposalsMap = new Map<string, string | null>();
  if (legacyProposalIds.size > 0) {
    for (const p of stmt(db, "SELECT id, plan_source_json FROM proposals WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...legacyProposalIds])) as { id: string; plan_source_json: string | null }[]) {
      proposalsMap.set(p.id, p.plan_source_json);
      if (p.plan_source_json) {
        const parsed = JSON.parse(p.plan_source_json) as { kind?: string; revisionId?: string };
        if (parsed.kind === "artifact_revision" && parsed.revisionId) segmentRevisionIds.add(parsed.revisionId);
      }
    }
  }

  const blobsMap = new Map<string, BlobFacts>();
  if (blobIds.size > 0) {
    for (const b of stmt(db, "SELECT id, mime_type, duration_ms FROM production_blobs WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...blobIds])) as BlobFacts[]) {
      blobsMap.set(b.id, b);
    }
  }

  const colabRevisionIds = new Set<string>();
  for (const runId of colabRunIds) {
    for (const op of opsByRun.get(runId)!) {
      if (op.output_revision_id) colabRevisionIds.add(op.output_revision_id);
    }
  }
  const revisionCreatedAt = new Map<string, string>();
  if (colabRevisionIds.size > 0) {
    for (const r of stmt(db, "SELECT id, created_at FROM artifact_revisions WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...colabRevisionIds])) as { id: string; created_at: string }[]) {
      revisionCreatedAt.set(r.id, r.created_at);
    }
  }

  const segmentRevisionsMap = new Map<string, SegmentRevisionFacts>();
  if (segmentRevisionIds.size > 0) {
    for (const r of stmt(db, "SELECT id, artifact_id, content_json, creation_binding_json FROM artifact_revisions WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...segmentRevisionIds])) as ({ id: string } & SegmentRevisionFacts)[]) {
      segmentRevisionsMap.set(r.id, { artifact_id: r.artifact_id, content_json: r.content_json, creation_binding_json: r.creation_binding_json });
    }
  }

  const rowidByRun = new Map<string, number>();
  if (missingRowidRunIds.size > 0) {
    for (const r of stmt(db, "SELECT id, rowid AS _rowid FROM production_runs WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...missingRowidRunIds])) as { id: string; _rowid: number }[]) {
      rowidByRun.set(r.id, r._rowid);
    }
  }

  const audioInputs = anyMixedConcat ? cachedAudioInputs(db) : undefined;

  return rows.map(row => {
    const snapshot = snapshotById.get(row.snapshot_id)!;
    const rowWithOrder = row._rowid !== undefined || !rowidByRun.has(row.id)
      ? row
      : { ...row, _rowid: rowidByRun.get(row.id)! };
    return assembleRun(db, rowWithOrder, snapshot, opsByRun.get(row.id)!, outputsByRun.get(row.id)!, {
      blobs: blobsMap,
      attempts: attemptsByRun.get(row.id)!,
      revisionCreatedAt,
      proposals: proposalsMap,
      revisions: segmentRevisionsMap,
      ...(audioInputs ? { audioInputs } : {}),
    });
  });
}

// 片段只读投影（B2.4）：实际片段→冻结 render 输入槽→operation_output 或既有 blob/修订→
// 准确 plan section→内容 section。范围以 finalOutput render 的视觉输入为准；render 未带
// segmentIds 或提案无方案来源时为空数组，不虚构联动。输入是另一项 render 结果时作为一个整体
// 片段（operation_output 解析到那项 render 的输出 blob），不递归展开。
export function runSegments(
  db: AgentDatabase,
  row: RunRow,
  preloadedSnapshot?: RunSnapshot,
  preloadedOperations?: OperationRow[],
  batch?: RunBatchContext,
): RunSegment[] {
  const snapshot = preloadedSnapshot ?? snapshotFor(db, row);
  const spec = snapshot.spec;
  const finalOperation = findFinalOutputOperationSpec(spec);
  if (!finalOperation || finalOperation.kind !== "render") return [];
  const parameters = finalOperation.parameters;
  if (parameters.assembly === "code_project" || parameters.assembly === "audio_podcast") return [];
  const segmentIds = parameters.segmentIds;
  if (!segmentIds) return [];
  const readRevision = (artifactId: string, revisionId: string): SegmentRevisionFacts | undefined => {
    if (batch?.revisions !== undefined) {
      const rev = batch.revisions.get(revisionId);
      return rev && rev.artifact_id === artifactId ? rev : undefined;
    }
    return stmt(db, "SELECT artifact_id, content_json, creation_binding_json FROM artifact_revisions WHERE artifact_id = ? AND id = ?")
      .get(artifactId, revisionId) as SegmentRevisionFacts | undefined;
  };
  // 方案来源：新快照取 reviewInputs 里的分段文稿修订；旧付费提案读 plan_source_json。
  let planRef: { artifactId: string; revisionId: string } | null = null;
  if ("type" in spec) {
    for (const input of spec.reviewInputs) {
      if (input.source.kind !== "artifact_revision") continue;
      const revisionRow0 = readRevision(input.source.artifactId, input.source.revisionId);
      const content = revisionRow0 ? JSON.parse(revisionRow0.content_json) as { format?: string; sections?: unknown[] } : undefined;
      if (content?.format === "markdown" && Array.isArray(content.sections)) {
        planRef = { artifactId: input.source.artifactId, revisionId: input.source.revisionId };
        break;
      }
    }
  } else if (row.proposal_id) {
    const planSourceJson = batch?.proposals !== undefined
      ? (batch.proposals.get(row.proposal_id) ?? null)
      : ((stmt(db, "SELECT plan_source_json FROM proposals WHERE id = ?").get(row.proposal_id) as { plan_source_json: string | null } | undefined)?.plan_source_json ?? null);
    const planSource = planSourceJson ? JSON.parse(planSourceJson) as { kind: string; artifactId?: string; revisionId?: string } : null;
    if (planSource?.kind === "artifact_revision" && planSource.artifactId && planSource.revisionId) {
      planRef = { artifactId: planSource.artifactId, revisionId: planSource.revisionId };
    }
  }
  if (!planRef) return [];
  const planRevision = readRevision(planRef.artifactId, planRef.revisionId);
  if (!planRevision) return [];
  const planContent = JSON.parse(planRevision.content_json) as { format?: string; sections?: { id: string; title: string; sourceSectionIds?: string[] }[] };
  if (planContent.format !== "markdown" || !planContent.sections) return [];
  // 新组模型 binding 带数组 inputSources；旧固定阶段 binding 带单个 source。两字段都按可选读取。
  const planBinding = planRevision.creation_binding_json
    ? JSON.parse(planRevision.creation_binding_json) as {
        inputSources?: { kind: string; artifactId?: string; revisionId?: string; digest?: string }[];
        source?: { kind: string; artifactId?: string; revisionId?: string; digest?: string; messageId?: string; text?: string; author?: string } | null;
      }
    : null;
  const sectionsById = new Map(planContent.sections.map(section => [section.id, section]));
  const operationsById = new Map((preloadedOperations ?? operationsFor(db, row.id)).map(operation => [operation.id, operation]));
  const blobFacts = (blobId: string): { mime_type: string; duration_ms: number | null } | undefined =>
    batch?.blobs !== undefined
      ? batch.blobs.get(blobId)
      : stmt(db, "SELECT mime_type, duration_ms FROM production_blobs WHERE id = ?").get(blobId) as { mime_type: string; duration_ms: number | null } | undefined;

  // 视觉时间线与 renderSlotRole 同一事实来源：ordered=inputs 顺序；narrated=videoInputSlots；timed=segments。
  type SlotEntry = { slot: number; startMs: number | null; durationMs: number | null };
  let timeline: SlotEntry[];
  if (parameters.assembly === "narrated_concat") {
    timeline = parameters.videoInputSlots.map(slot => ({ slot, startMs: null, durationMs: null }));
  } else if (parameters.assembly === "timed_narrated_concat" || parameters.assembly === "mixed_concat") {
    timeline = parameters.segments.map(segment => ({
      slot: segment.inputSlot,
      startMs: segment.kind === "video" ? segment.startMs : null,
      durationMs: segment.durationMs,
    }));
  } else {
    timeline = finalOperation.inputs.map((_, slot) => ({ slot, startMs: null, durationMs: null }));
  }
  if (timeline.length !== segmentIds.length) return [];

  const segments: RunSegment[] = [];
  for (let index = 0; index < timeline.length; index++) {
    const entry = timeline[index]!;
    const segmentId = segmentIds[index]!;
    const section = sectionsById.get(segmentId);
    if (!section) continue;
    const input = finalOperation.inputs[entry.slot];
    if (!input) continue;
    let media: MediaContent | null = null;
    let revision: RunSegment["revision"] = null;
    let state: RunSegment["state"] = "succeeded";
    if (input.kind === "operation_output") {
      const producer = operationsById.get(input.producerOperationId);
      state = producer?.state ?? "pending";
      if (producer?.output_blob_id) {
        const facts = blobFacts(producer.output_blob_id);
        if (facts) media = { format: "media", blobId: producer.output_blob_id, mimeType: facts.mime_type as MediaContent["mimeType"], durationMs: facts.duration_ms };
      }
    } else if (input.kind === "artifact_revision") {
      revision = { artifactId: input.artifactId, revisionId: input.revisionId };
      const revisionRow = readRevision(input.artifactId, input.revisionId);
      const content = revisionRow ? JSON.parse(revisionRow.content_json) as { format?: string; blobId?: string; mimeType?: string; durationMs?: number | null } : undefined;
      if (content?.format === "media" && content.blobId) {
        media = { format: "media", blobId: content.blobId, mimeType: content.mimeType as MediaContent["mimeType"], durationMs: content.durationMs ?? null };
      }
    } else if (input.kind === "blob") {
      const facts = blobFacts(input.blobId);
      if (facts) media = { format: "media", blobId: input.blobId, mimeType: facts.mime_type as MediaContent["mimeType"], durationMs: facts.duration_ms };
    } else {
      continue; // text 输入不在视觉时间线上
    }
    const citesContent = (section.sourceSectionIds?.length ?? 0) > 0;
    let content: RunSegment["content"] = null;
    if (citesContent && planBinding) {
      const bound = planBinding.inputSources?.find(source => source.kind === "artifact_revision") ?? planBinding.source ?? null;
      if (bound && (bound.kind === "artifact_revision" || bound.kind === "message_text")) content = bound as RunSegment["content"];
    }
    segments.push({
      segmentId, title: section.title,
      plan: { artifactId: planRef.artifactId, revisionId: planRef.revisionId },
      content, sourceSectionIds: section.sourceSectionIds ?? [],
      media, revision, state, startMs: entry.startMs, durationMs: entry.durationMs,
    });
  }
  return segments;
}
