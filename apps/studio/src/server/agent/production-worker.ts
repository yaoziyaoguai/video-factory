import {queueUnsettled} from "./billing-statements.js";
import type { MediaExecutionPort } from "../../shared/agent/ports.js";
import type { ContentSource, CreationBinding, ExecutionInput, ExecutionObservation, FrozenReviewTarget, ImageMime, ImageSetContent, ImageSetItem, LocalRenderOperation, MediaContent, OperationSpec, RecoveryQuery, RevisionRef, Run, SubtitleCue, SubtitleCues, SubtitleTrack } from "../../shared/agent/generated/contracts.js";
import { stmt, type AgentDatabase } from "./db.js";
import { renderSlotRole } from "./render-inputs.js";
import { type EventHub, insertEvent } from "./event-log.js";
import { emptyReferences, insertMessage, nextSeq } from "./conversation-store.js";
import { getArtifactRow, getRevisionRow, insertRevision, maxArtifactSeq, proposalPlanSource, type AuxiliaryCreationBinding } from "./artifact-store.js";
import { AgentError } from "./errors.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "./util.js";
import { ProductionBlobs, type BlobRow } from "./production-blobs.js";
import type { ProductionCrashHook } from "./production-service.js";
import { aggregateSources, mergeSources, recordBlobSources } from "./material-store.js";
import { attemptOutput, attemptsFor, finances, findRunFfmpegMemoryGuardReceipt, heldLocalAttemptRuns, mergeAttemptUsage, mergeBilling, operationsFor, operationOutputRevision, quoteMinor, recordAttemptOutput, runRow, snapshotFor, terminal, toRun, type AttemptRow, type OperationRow, type RunRow } from "./production-store.js";
import { parseFfmpegMemoryGuardReceipt } from "./ffmpeg-memory-guard.js";
import {
  mergeAttemptAdditionalOutputsDetail,
  parseAttemptAdditionalOutputs,
  replaceAttemptAdditionalOutputsDetail,
  type AttemptAdditionalOutputRecord,
} from "./flow-browser-media.js";
import { issueSubmitPermit } from "./submit-permit.js";
import { getWorkRow, parseCreationState, setReviewItemDraft, setVideoOutput, type WorkRow } from "./creative-work.js";
import { parseEdgeAttemptDub } from "./edge-speech.js";
import { parseAudioPodcastReceipt, parseImageSetAttemptReceipt } from "./local-render.js";
import {
  isUnverifiedRecoveryQcReceipt,
  mergeDeliveryQcIntoReceipt,
  parseFinishingQcReceipt,
  type FinalCutQcIssueCode,
  type FinishingQcUnverifiedEvidenceKind,
} from "./finishing-qc.js";
import { isSingleShotCandidatePlan } from "./flow-video-plan.js";
import { inspectMediaSignals, inspectMp4Faststart, probeVideoFile } from "./media-probe.js";
import { registerSubtitle, registerTtsVoiceAndSubtitle, reviewedNarration } from "./subtitle-service.js";
import { speechCues } from "./subtitle-track.js";
import {
  cancelContinuationsOnFfmpegMemoryGuard,
  enqueueContinuationOnRunTerminal,
  enqueueDeliveryQcOnRunTerminal,
  findDeliveryQcContinuationForRun,
  hasWaitingContinuationForRun,
  resolveContinuationQcFrameAuth,
  type ContinuationDelegationPayload,
} from "./director/continuation.js";
import { extractTimelineSegmentsFromRenderOp, inspectDecodedFinalCut } from "./qc/delivery-qc.js";
import { syncReferenceSampleOnRunSucceeded } from "./director/work-memory.js";

interface Lease { runId: string; epoch: number }
export interface ProductionWorkerOptions {
  pollMs?: number;
  leaseMs?: number;
  crash?: ProductionCrashHook;
  /** 获授权生产完成后若已入队主动接续请求，提交事务后回调以唤醒对应会话的 Pi Runner。 */
  onContinuationEnqueued?: (conversationId: string) => void;
}

// 单节点有界后台：一个运行串行处理其操作图，不占 Pi 的前台队列。
// 租约只转移处理权，submit_started 之后永不凭租约重试 create。
// reconcileTerminalBilling=false（Ark）：执行已终态且只剩账务未核的运行不再进入周期供应商查询。
interface FlowUnknownBackoffState {
  attemptId: string;
  fingerprint: string;
  unchangedStreak: number;
  nextAllowedAtMs: number;
}

const FLOW_UNKNOWN_BACKOFF_SCHEDULE_MS = [0, 0, 3_000, 6_000, 12_000, 20_000] as const;
const CANDIDATE_BATCH_SIZE = 32;
const LOCAL_CONCURRENCY = 1;
const PROVIDER_CONCURRENCY = 2;
const FLOW_VIDEO_INTERLEAVE_MAX_IN_FLIGHT = 2;
// 同 run 有限交错前，在途镜 generating_bound 证据允许的最大时钟滞后；超过则须先原单刷新一次。
const FLOW_GENERATING_EVIDENCE_MAX_AGE_MS = 30_000;

type CandidateLane = "cancel" | "unapplied" | "fresh" | "recovery";
type ChannelKind = "local" | "provider";
interface CandidateCursor { time: string; seq: number; id: string }
interface LaneScanner {
  cursor: CandidateCursor | null;
  batch: RunRow[];
  index: number;
  exhausted: boolean;
}
interface DispatchContext {
  nowMs: number;
  hasAnyUnapplied: boolean;
  localHeldRuns: ReadonlySet<string>;
  started: Promise<void>[];
  noteDeferredAt: (atMs: number) => void;
}

export class ProductionWorker {
  private readonly identity = newAgentId("worker");
  private readonly active = new Map<string, { kind: ChannelKind; promise: Promise<void>; stop: AbortController }>();
  private readonly flowUnknownBackoff = new Map<string, FlowUnknownBackoffState>();
  // 同 run 有限交错的进程内单调轮询序，仅作等摘要观测时的公平补充；跨重启与跨租约完全依赖 ledger_observations。
  private interleaveTouchSeq = 0;
  private readonly lastAttemptTouch = new Map<string, number>();
  // 同通道内新建/进行中（queued/running）与旧单恢复（unknown/终态对账）的统一轮换指针：
  // local 无持有占用时先给已释放占用的待收敛旧单 1 次机会再轮换；provider 先给新单再交替，
  // 单槽与双槽共用同一优先级与轮换循环，避免持续新单饿死旧单或旧单挤占新单。
  private readonly nextRegularLane: Record<ChannelKind, "fresh" | "recovery"> = {
    local: "recovery",
    provider: "fresh",
  };
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private started = false;
  private readonly leaseMs: number;
  private readonly crash: ProductionCrashHook;
  private readonly reconcileTerminalBilling: boolean;
  private readonly pendingContinuationWakeups = new Set<string>();
  constructor(private readonly db: AgentDatabase, private readonly clock: AgentClock, private readonly hub: EventHub,
    private readonly blobs: ProductionBlobs, private readonly port: MediaExecutionPort, private readonly options: ProductionWorkerOptions = {}) {
    this.leaseMs = options.leaseMs ?? 60_000;
    this.crash = options.crash ?? (() => {});
    this.reconcileTerminalBilling = port.reconcileTerminalBilling ?? true;
  }
  private flushContinuationWakeups(): void {
    if (this.pendingContinuationWakeups.size === 0) return;
    const ids = [...this.pendingContinuationWakeups];
    this.pendingContinuationWakeups.clear();
    for (const conversationId of ids) {
      this.hub.notifyCommitted(conversationId);
      this.options.onContinuationEnqueued?.(conversationId);
    }
  }
  start(): void {
    if (this.started) return;
    this.started = true;
    this.poke();
  }
  poke(): void {
    if (this.started && !this.stopped) this.schedule(0);
  }
  private schedule(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollOnce().catch(error => {
        console.error("production worker:", error);
        if (!this.stopped && !this.timer) this.schedule(30_000);
      });
    }, delay);
    this.timer.unref();
  }
  async close(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // 服务关闭：先通知本地在途等待退出（渲染进程、图片 HTTP、配音会话），
    // 已取得的事实随各端口既有语义落盘；不伪造用户取消，不打断的事实按重启路径读取。
    for (const active of this.active.values()) active.stop.abort();
    await Promise.all([...this.active.values()].map(a => a.promise));
  }
  async pollOnce(): Promise<void> {
    if (this.stopped) return;
    // submit 等待期间（本地渲染、图片 HTTP、配音会话）都要接收用户停止；复用轮询，不新建调度器。
    for (const [runId, active] of this.active) {
      if (runRow(this.db, runId).state === "cancel_requested") active.stop.abort();
    }
    const now = this.clock();
    const nowMs = Date.parse(now);
    // 单次轻量巡检：空队列只做 1 次 SQLite 读（兼顾活跃运行、未应用观测与仍具渠道的待对账尝试），
    // 命中任意一项后再按通道分批调度，避免空闲巡检放大读次数。
    const probe = this.probeDueWork(now);
    const hasAnyUnapplied = probe.hasUnapplied === 1;
    // 仅清理已离开 unknown 或收到未应用观测的退避状态，避免分页提前结束误删仍在退避中的 Flow 运行。
    if (this.flowUnknownBackoff.size > 0) {
      const trackedIds = [...this.flowUnknownBackoff.keys()];
      const stillUnknown = new Set(
        stmt(this.db, "SELECT id FROM production_runs WHERE state='unknown' AND id IN (SELECT value FROM json_each(?))")
          .pluck().all(JSON.stringify(trackedIds)) as string[],
      );
      for (const runId of trackedIds) {
        if ((!stillUnknown.has(runId) || (hasAnyUnapplied && this.hasUnappliedObservation(runId))) && !this.active.has(runId)) {
          this.flowUnknownBackoff.delete(runId);
        }
      }
    }
    if (!probe.hasActive && !hasAnyUnapplied && !probe.hasBilling) {
      if (this.started) this.schedule(this.active.size ? (this.options.pollMs ?? 1000) : 30_000);
      await this.reconcileRunResources();
      return;
    }
    // 本地并发1同时覆盖：本进程在途的渲染、以及跨重启尚未确认退出的本地尝试（收据缺失即占用）。
    // 占用只计“其他 run”：run 自身的未决尝试必须继续被轮询查询，否则永远轮不到发现其退出证据。
    const localHeldRuns = probe.hasActive
      ? new Set(
          heldLocalAttemptRuns(this.db)
            .filter(row => !this.active.has(row.runId))
            .map(row => row.runId),
        )
      : new Set<string>();
    const started: Promise<void>[] = [];
    let earliestDeferredAtMs: number | null = null;
    const noteDeferredAt = (atMs: number) => {
      if (!Number.isFinite(atMs)) return;
      if (earliestDeferredAtMs === null || atMs < earliestDeferredAtMs) {
        earliestDeferredAtMs = atMs;
      }
    };
    const ctx: DispatchContext = { nowMs, hasAnyUnapplied, localHeldRuns, started, noteDeferredAt };

    // 1) 本地渲染通道（并发 1）与 2) 供应商通道（并发 2）共用同一优先级与轮换规则；
    //    存在本地持有占用时，本地通道仅放行取消、未应用观测与到期持有单核对，严禁启动新的本地渲染。
    if (probe.hasActive) this.fillChannel("local", LOCAL_CONCURRENCY, now, ctx);
    this.fillChannel("provider", PROVIDER_CONCURRENCY, now, ctx, probe.hasActive === 1, probe.hasBilling === 1);

    if (this.started) {
      const pollMs = this.options.pollMs ?? 1000;
      const nextDelay = started.length || this.active.size
        ? pollMs
        : earliestDeferredAtMs !== null && Number.isFinite(nowMs)
          ? Math.max(pollMs, Math.min(30_000, earliestDeferredAtMs - nowMs))
          : 30_000;
      this.schedule(nextDelay);
    }
    if (started.length > 0) await Promise.all(started);
    await this.reconcileRunResources();
  }
  private billingCandidateFilter(): string {
    const requiresIdForAll = this.port.queryRequiresProviderTaskId && !this.port.queryRequiresProviderTaskIdFor;
    const idGate = requiresIdForAll ? "AND NOT (a.state='unknown' AND a.provider_task_id IS NULL)" : "";
    return `a.phase<>'prepared' AND (a.billing_final=0 OR a.billing_conflict=1)
      ${this.reconcileTerminalBilling ? "" : "AND a.state NOT IN ('succeeded','failed','cancelled')"} ${idGate}
      AND NOT (a.state='unknown' AND a.provider_task_id IS NULL AND COALESCE((SELECT json_extract(l.observation_json,'$.recoveryExhausted')
        FROM ledger_observations l WHERE l.attempt_id=a.id AND l.applied=1 ORDER BY l.id DESC LIMIT 1),0)=1)`;
  }
  private probeDueWork(now: string): { hasActive: number; hasUnapplied: number; hasBilling: number } {
    return stmt(this.db, `SELECT
      EXISTS(
        SELECT 1 FROM production_runs
        WHERE state NOT IN ('succeeded','failed','cancelled')
          AND (lease_until IS NULL OR lease_until<=@now)
      ) AS hasActive,
      EXISTS(
        SELECT 1 FROM ledger_observations l
        JOIN production_attempts a ON a.id=l.attempt_id
        JOIN production_runs r ON r.id=a.run_id
        WHERE l.applied=0 AND (r.lease_until IS NULL OR r.lease_until<=@now)
      ) AS hasUnapplied,
      EXISTS(
        SELECT 1 FROM production_attempts a
        JOIN production_runs r ON r.id=a.run_id
        WHERE ${this.billingCandidateFilter()}
          AND (r.lease_until IS NULL OR r.lease_until<=@now)
      ) AS hasBilling`).get({ now }) as { hasActive: number; hasUnapplied: number; hasBilling: number };
  }
  private fillChannel(
    channel: ChannelKind,
    limit: number,
    now: string,
    ctx: DispatchContext,
    hasActive = true,
    hasBilling = true,
  ): void {
    const remaining = () => limit - this.activeCount(channel);
    if (remaining() <= 0) return;
    if (hasActive) this.claimFromLane("cancel", channel, this.createLaneScanner(), remaining(), now, ctx);
    if (remaining() > 0 && ctx.hasAnyUnapplied) {
      this.claimFromLane("unapplied", channel, this.createLaneScanner(), remaining(), now, ctx);
    }
    if (remaining() <= 0) return;
    if (channel === "local" && ctx.localHeldRuns.size > 0) {
      const heldIdsJson = JSON.stringify([...ctx.localHeldRuns]);
      const dueHeld = stmt(this.db, `SELECT r.* FROM production_runs r
        WHERE r.id IN (SELECT value FROM json_each(@heldIds))
          AND (r.lease_until IS NULL OR r.lease_until<=@now)
        ORDER BY COALESCE(r.lease_until,r.created_at,''), r.created_seq, r.id`).all({ heldIds: heldIdsJson, now }) as RunRow[];
      for (const run of dueHeld) {
        if (this.tryStartCandidate(run, "local", ctx)) return;
      }
      const nextHeldLease = stmt(this.db, `SELECT MIN(r.lease_until) FROM production_runs r
        WHERE r.id IN (SELECT value FROM json_each(@heldIds)) AND r.lease_until>@now`).pluck().get({ heldIds: heldIdsJson, now }) as string | null;
      if (nextHeldLease) ctx.noteDeferredAt(Date.parse(nextHeldLease));
      return;
    }
    if (!hasActive && !hasBilling) return;
    const scanners: Record<"fresh" | "recovery", LaneScanner> = {
      fresh: { ...this.createLaneScanner(), exhausted: !hasActive },
      recovery: this.createLaneScanner(),
    };
    while (remaining() > 0) {
      const primary = this.nextRegularLane[channel];
      const fallback = primary === "fresh" ? "recovery" : "fresh";
      if (this.claimFromLane(primary, channel, scanners[primary], 1, now, ctx) > 0) {
        this.nextRegularLane[channel] = fallback;
        continue;
      }
      if (this.claimFromLane(fallback, channel, scanners[fallback], 1, now, ctx) > 0) {
        this.nextRegularLane[channel] = primary;
        continue;
      }
      break;
    }
  }
  private activeCount(kind: ChannelKind, excludeRunId?: string): number {
    let count = 0;
    for (const [runId, entry] of this.active) {
      if (entry.kind === kind && runId !== excludeRunId) count++;
    }
    return count;
  }
  private hasUnappliedObservation(runId: string): boolean {
    return Boolean(stmt(this.db, `SELECT 1 FROM ledger_observations l
      JOIN production_attempts a ON a.id = l.attempt_id
      WHERE a.run_id = ? AND l.applied = 0 LIMIT 1`).get(runId));
  }
  // 新建尝试或准备态提交前的最终并发与占用门禁：防止应用观测后同轮切换到 render/provider 越过本地持有占用或并发上限。
  private canSubmitOnChannel(runId: string, spec: OperationSpec): boolean {
    const targetKind: ChannelKind = spec.kind === "render" ? "local" : "provider";
    const activeEntry = this.active.get(runId);
    if (activeEntry && activeEntry.kind !== targetKind) return false;
    if (targetKind === "local") {
      return this.activeCount("local", runId) < LOCAL_CONCURRENCY
        && heldLocalAttemptRuns(this.db).length === 0;
    }
    return this.activeCount("provider", runId) < PROVIDER_CONCURRENCY;
  }
  private createLaneScanner(): LaneScanner {
    return { cursor: null, batch: [], index: 0, exhausted: false };
  }
  private fetchCandidateBatch(
    lane: CandidateLane,
    channel: ChannelKind,
    now: string,
    cursor: CandidateCursor | null,
  ): RunRow[] {
    // 通道预筛仅跳过不可能落入该通道的行（保留混合运行与异常收敛行），最终通道由 nextOperation 按真实下一操作确认。
    const channelHint = channel === "local"
      ? "AND EXISTS (SELECT 1 FROM production_operations o WHERE o.run_id=r.id AND json_extract(o.spec_json,'$.kind')='render')"
      : lane === "cancel" || lane === "unapplied"
        ? ""
        : `AND (
            EXISTS (SELECT 1 FROM production_operations o WHERE o.run_id=r.id AND json_extract(o.spec_json,'$.kind')<>'render')
            OR NOT EXISTS (SELECT 1 FROM production_operations o WHERE o.run_id=r.id AND o.state NOT IN ('succeeded','failed','cancelled'))
            OR EXISTS (SELECT 1 FROM production_operations o WHERE o.run_id=r.id AND o.state IN ('failed','cancelled'))
          )`;
    let laneFilter: string;
    if (lane === "cancel") {
      laneFilter = "r.state NOT IN ('succeeded','failed','cancelled') AND r.state='cancel_requested'";
    } else if (lane === "unapplied") {
      laneFilter = "r.id IN (SELECT a.run_id FROM ledger_observations l JOIN production_attempts a ON a.id=l.attempt_id WHERE l.applied=0)";
    } else if (lane === "fresh") {
      laneFilter = "r.state NOT IN ('succeeded','failed','cancelled') AND r.state IN ('queued','running')";
    } else if (channel === "local") {
      laneFilter = "r.state NOT IN ('succeeded','failed','cancelled') AND r.state='unknown'";
    } else {
      // 有按冻结绑定分发的端口时，SQL 只做候选筛选；nextOperation 再判断真实查询渠道，不用网关全局值排除旧 Colab 尝试。
      laneFilter = `r.state IN ('unknown','succeeded','failed','cancelled') AND r.id IN (
        SELECT id FROM production_runs
        WHERE state NOT IN ('succeeded','failed','cancelled') AND state='unknown' AND (lease_until IS NULL OR lease_until<=@now)
        UNION
        SELECT a.run_id FROM production_attempts a WHERE ${this.billingCandidateFilter()}
      )`;
    }
    const cursorClause = cursor
      ? "AND (COALESCE(r.lease_until,r.created_at,''), r.created_seq, r.id) > (@cursorTime, @cursorSeq, @cursorId)"
      : "";
    const params = cursor
      ? { now, cursorTime: cursor.time, cursorSeq: cursor.seq, cursorId: cursor.id, limit: CANDIDATE_BATCH_SIZE }
      : { now, limit: CANDIDATE_BATCH_SIZE };
    return stmt(this.db, `SELECT r.* FROM production_runs r
      WHERE ${laneFilter}
        AND (r.lease_until IS NULL OR r.lease_until<=@now)
        ${channelHint}
        ${cursorClause}
      ORDER BY COALESCE(r.lease_until,r.created_at,''), r.created_seq, r.id LIMIT @limit`).all(params) as RunRow[];
  }
  private claimFromLane(
    lane: CandidateLane,
    channel: ChannelKind,
    scanner: LaneScanner,
    maxClaims: number,
    now: string,
    ctx: DispatchContext,
  ): number {
    let claimed = 0;
    while (claimed < maxClaims) {
      if (this.activeCount(channel) >= (channel === "local" ? LOCAL_CONCURRENCY : PROVIDER_CONCURRENCY)) break;
      if (scanner.index >= scanner.batch.length) {
        if (scanner.exhausted) break;
        const nextBatch = this.fetchCandidateBatch(lane, channel, now, scanner.cursor);
        scanner.batch = nextBatch;
        scanner.index = 0;
        if (nextBatch.length < CANDIDATE_BATCH_SIZE) scanner.exhausted = true;
        if (nextBatch.length === 0) break;
        const last = nextBatch[nextBatch.length - 1]!;
        scanner.cursor = {
          time: last.lease_until ?? last.created_at ?? "",
          seq: last.created_seq,
          id: last.id,
        };
      }
      const run = scanner.batch[scanner.index++]!;
      if (this.tryStartCandidate(run, channel, ctx)) claimed++;
    }
    return claimed;
  }
  private tryStartCandidate(run: RunRow, channel: ChannelKind, ctx: DispatchContext): boolean {
    if (this.active.has(run.id)) return false;
    const hasUnapplied = ctx.hasAnyUnapplied && this.hasUnappliedObservation(run.id);
    const operation = this.nextOperation(run);
    // 按冻结绑定过滤掉已终结且不再具备真实查询渠道的候选，避免多通道网关下对无解终态尝试触发 1Hz 空转与无效 epoch 递增。
    if (terminal(run.state) && !hasUnapplied && !operation) return false;
    const kind: ChannelKind = operation && (JSON.parse(operation.spec_json) as OperationSpec).kind === "render"
      ? "local"
      : "provider";
    if (kind !== channel) return false;
    if (run.state !== "unknown" || hasUnapplied) {
      this.flowUnknownBackoff.delete(run.id);
    } else {
      const backoff = this.flowUnknownBackoff.get(run.id);
      if (backoff && Number.isFinite(ctx.nowMs) && ctx.nowMs < backoff.nextAllowedAtMs) {
        ctx.noteDeferredAt(backoff.nextAllowedAtMs);
        return false;
      }
    }
    if (kind === "local") {
      if (this.activeCount("local") >= LOCAL_CONCURRENCY) return false;
      if (ctx.localHeldRuns.size > 0 && !ctx.localHeldRuns.has(run.id) && run.state !== "cancel_requested" && !hasUnapplied) {
        return false;
      }
    } else if (this.activeCount("provider") >= PROVIDER_CONCURRENCY) {
      return false;
    }
    const lease = this.claim(run.id);
    if (!lease) return false;
    const stop = new AbortController();
    const promise = this.execute(lease, stop.signal).finally(() => {
      this.active.delete(run.id);
      // 保留最近释放时间用于公平轮询，长期 unknown 不能一直抢在新运行前面。
      stmt(this.db, "UPDATE production_runs SET lease_owner=NULL,lease_until=? WHERE id=? AND lease_owner=? AND execution_epoch=?")
        .run(this.clock(), run.id, this.identity, lease.epoch);
    });
    this.active.set(run.id, { kind, promise, stop });
    ctx.started.push(promise);
    return true;
  }
  private async reconcileRunResources(): Promise<void> {
    if (this.stopped || !this.port.reconcileRunResources) return;
    for (const id of await this.port.reconcileRunResources()) {
      const run = runRow(this.db, id);
      this.db.transaction(() => {
        this.db.prepare("UPDATE production_runs SET revision=revision+1 WHERE id=?").run(id);
        insertEvent(this.db, this.clock(), { ownerId: run.owner_id, conversationId: run.conversation_id, kind: "run.changed", entityId: id, entityVersion: run.revision + 1 });
      }).immediate();
      this.hub.notifyCommitted(run.conversation_id);
    }
  }
  private claim(runId: string): Lease | null {
    return this.db.transaction(() => {
      const now = this.clock();
      const changed = this.db.prepare("UPDATE production_runs SET lease_owner=?, execution_epoch=execution_epoch+1, lease_until=? WHERE id=? AND (lease_until IS NULL OR lease_until<=?)")
        .run(this.identity, this.expires(), runId, now);
      return changed.changes ? { runId, epoch: runRow(this.db, runId).execution_epoch } : null;
    }).immediate();
  }
  private expires(): string { return new Date(Date.parse(this.clock()) + this.leaseMs).toISOString(); }
  private owns(lease: Lease): boolean {
    const row = runRow(this.db, lease.runId);
    return row.lease_owner === this.identity && row.execution_epoch === lease.epoch && row.lease_until! > this.clock();
  }
  private latestAppliedObservationPair(attemptId: string): {
    byId?: { id: number; obs: ExecutionObservation };
    byObservedAt?: { id: number; obs: ExecutionObservation };
  } {
    const byIdRow = stmt(this.db, `SELECT id, observation_json FROM ledger_observations
      WHERE attempt_id=? AND applied=1 ORDER BY id DESC LIMIT 1`).get(attemptId) as { id: number; observation_json: string } | undefined;
    if (!byIdRow) return {};
    const byTimeRow = stmt(this.db, `SELECT id, observation_json FROM ledger_observations
      WHERE attempt_id=? AND applied=1 ORDER BY json_extract(observation_json,'$.observedAt') DESC, id DESC LIMIT 1`)
      .get(attemptId) as { id: number; observation_json: string } | undefined;
    const byId = { id: byIdRow.id, obs: JSON.parse(byIdRow.observation_json) as ExecutionObservation };
    const byObservedAt = byTimeRow
      ? (byTimeRow.id === byIdRow.id ? byId : { id: byTimeRow.id, obs: JSON.parse(byTimeRow.observation_json) as ExecutionObservation })
      : byId;
    return { byId, byObservedAt };
  }
  private isFlowVideoDownloadPending(attempt: AttemptRow): boolean {
    if (attempt.phase === "prepared" || terminal(attempt.state)) return false;
    const { byObservedAt } = this.latestAppliedObservationPair(attempt.id);
    if (!byObservedAt) return false;
    const obs = byObservedAt.obs;
    if (obs.attemptId !== attempt.id || obs.state !== attempt.state) return false;
    if (obs.providerTaskId && attempt.provider_task_id && obs.providerTaskId !== attempt.provider_task_id) return false;
    return obs.flowVideoStage === "download_pending";
  }
  private latestSiblingFlowProgress(
    runId: string,
    excludeAttemptId: string,
  ): { maxId: number; maxObservedAtMs: number | null } | null {
    const rows = stmt(this.db, `SELECT l.id, json_extract(l.observation_json,'$.observedAt') AS observedAt
      FROM ledger_observations l
      JOIN production_attempts a ON a.id = l.attempt_id
      WHERE a.run_id = ?
        AND a.id <> ?
        AND l.applied = 1
        AND (
          json_extract(l.observation_json,'$.flowVideoStage') = 'download_pending'
          OR json_extract(l.observation_json,'$.state') = 'succeeded'
        )`).all(runId, excludeAttemptId) as { id: number; observedAt: string | null }[];
    if (rows.length === 0) return null;
    let maxId = -1;
    let maxObservedAtMs: number | null = null;
    for (const row of rows) {
      if (row.id > maxId) maxId = row.id;
      const ms = typeof row.observedAt === "string" ? Date.parse(row.observedAt) : Number.NaN;
      if (Number.isFinite(ms) && (maxObservedAtMs === null || ms > maxObservedAtMs)) {
        maxObservedAtMs = ms;
      }
    }
    return { maxId, maxObservedAtMs };
  }
  private isFreshGeneratingBound(run: RunRow, attempt: AttemptRow, now: string): boolean {
    if (attempt.phase !== "observed" || attempt.state !== "running" || attempt.billing_conflict !== 0) return false;
    if (typeof attempt.provider_task_id !== "string" || attempt.provider_task_id.trim().length === 0) return false;
    const { byId, byObservedAt } = this.latestAppliedObservationPair(attempt.id);
    if (!byId || !byObservedAt) return false;
    // 新旧不混：最新入库与最新观测时间必须一致，防止旧租约迟到观测回潮误放行新镜。
    if (byId.id !== byObservedAt.id
      && (byId.obs.observedAt !== byObservedAt.obs.observedAt || byObservedAt.obs.flowVideoStage !== "generating_bound" || byObservedAt.obs.state !== attempt.state)) {
      return false;
    }
    const obs = byId.obs;
    if (obs.attemptId !== attempt.id
      || obs.state !== "running"
      || obs.providerTaskId !== attempt.provider_task_id
      || obs.flowVideoStage !== "generating_bound") {
      return false;
    }
    // 结构化新鲜度判定：证据不得早于本次 run 创建/授权，不得明显陈旧；
    // 若同 run 其他镜在当前绑定证据之后发生过 download_pending 或 succeeded，须先刷新本镜再决定是否续发。
    const obsMs = Date.parse(obs.observedAt);
    const nowMs = Date.parse(now);
    const runCreatedMs = Date.parse(run.created_at);
    if (!Number.isFinite(obsMs) || !Number.isFinite(nowMs) || !Number.isFinite(runCreatedMs)) return false;
    if (obsMs < runCreatedMs || nowMs - obsMs > FLOW_GENERATING_EVIDENCE_MAX_AGE_MS) return false;
    const sibling = this.latestSiblingFlowProgress(run.id, attempt.id);
    if (sibling !== null) {
      if (sibling.maxId > byId.id) return false;
      if (sibling.maxObservedAtMs !== null && sibling.maxObservedAtMs > obsMs) return false;
    }
    return true;
  }
  private submittedInFlightAttempts(
    operations: readonly OperationRow[],
    attempts: readonly AttemptRow[],
  ): { op: OperationRow; attempt: AttemptRow; opIndex: number }[] {
    const out: { op: OperationRow; attempt: AttemptRow; opIndex: number }[] = [];
    for (const [opIndex, op] of operations.entries()) {
      const active = attempts.filter(a => a.operation_id === op.id && a.phase !== "prepared" && !terminal(a.state)).at(-1);
      if (active) out.push({ op, attempt: active, opIndex });
    }
    return out;
  }
  private pickFairInFlightOperation(
    inFlight: readonly { op: OperationRow; attempt: AttemptRow; opIndex: number }[],
  ): OperationRow | undefined {
    if (inFlight.length === 0) return undefined;
    if (inFlight.length === 1) return inFlight[0]!.op;
    const lastIdByAttempt = new Map(
      inFlight.map(item => [item.attempt.id, this.latestAppliedObservationPair(item.attempt.id).byId?.id ?? 0]),
    );
    const ranked = [...inFlight].sort((a, b) => {
      const aObs = lastIdByAttempt.get(a.attempt.id) ?? 0;
      const bObs = lastIdByAttempt.get(b.attempt.id) ?? 0;
      // 刚过 submit_started 尚未落观测的尝试优先恢复。
      if ((aObs === 0) !== (bObs === 0)) return aObs === 0 ? -1 : 1;
      const aTouch = this.lastAttemptTouch.get(a.attempt.id);
      const bTouch = this.lastAttemptTouch.get(b.attempt.id);
      if (aTouch !== undefined && bTouch !== undefined && aTouch !== bTouch) return aTouch - bTouch;
      if (aObs !== bObs) return aObs - bObs;
      return a.opIndex - b.opIndex;
    });
    return ranked[0]!.op;
  }
  private isFlowVideoInterleaveRunEligible(
    run: RunRow,
    operations: readonly OperationRow[],
    specByOpId: ReadonlyMap<string, OperationSpec>,
    now: string,
  ): boolean {
    if (operations.length < 2 || run.proposal_id === null) return false;
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) return false;
    const snapshot = snapshotFor(this.db, run);
    if (snapshot.kind !== "paid") return false;
    const proposal = stmt(this.db, `SELECT state, expires_at, accepted_run_id, owner_id, conversation_id
      FROM proposals WHERE id=?`).get(run.proposal_id) as {
      state: string; expires_at: string; accepted_run_id: string | null; owner_id: string; conversation_id: string;
    } | undefined;
    if (!proposal || proposal.state !== "accepted" || proposal.accepted_run_id !== run.id
      || proposal.owner_id !== run.owner_id || proposal.conversation_id !== run.conversation_id) {
      return false;
    }
    const proposalExpMs = Date.parse(proposal.expires_at);
    if (!Number.isFinite(proposalExpMs) || proposalExpMs <= nowMs) return false;
    const auth = stmt(this.db, "SELECT proposal_id, max_minor FROM authorizations WHERE run_id=?")
      .get(run.id) as { proposal_id: string; max_minor: number } | undefined;
    if (!auth || auth.proposal_id !== run.proposal_id || auth.max_minor !== snapshot.spec.maxSpend.amountMinor) {
      return false;
    }

    let firstBindingKey: string | null = null;
    let firstParamsKey: string | null = null;
    const seenPrompts = new Set<string>();
    for (const op of operations) {
      const spec = specByOpId.get(op.id);
      if (!spec || spec.kind !== "video" || spec.model.providerId !== "flow-browser") return false;
      // 独立纯文本 Flow video x1 无依赖：仅允许单条冻结文本输入且不带任何首尾帧/参考图/源视频槽位。
      if (spec.inputs.length !== 1 || spec.inputs[0].kind !== "text") return false;
      const params = spec.parameters;
      if (params.firstFrameSlot !== undefined || params.lastFrameSlot !== undefined
        || params.referenceImageSlots !== undefined || params.sourceVideoSlot !== undefined
        || params.videoMode !== undefined) {
        return false;
      }
      if ((params.outputCount ?? 1) !== 1) return false;
      const eq = spec.externalQuote;
      if (
        !eq
        || eq.channel !== "flow_video"
        || eq.unit !== "flow_video_credits"
        || eq.outputCount !== 1
        || typeof eq.quoteId !== "string" || eq.quoteId.trim().length === 0
        || typeof eq.inputDigest !== "string" || eq.inputDigest.trim().length === 0
        || typeof eq.credits !== "number" || !Number.isFinite(eq.credits) || eq.credits < 0
        || typeof eq.maxCredits !== "number" || !Number.isFinite(eq.maxCredits) || eq.maxCredits < eq.credits
        || typeof eq.expiresAt !== "string" || !Number.isFinite(Date.parse(eq.expiresAt))
      ) {
        return false;
      }
      const normPrompt = spec.inputs[0].text.trim().split(/\s+/u).join(" ");
      if (!normPrompt || seenPrompts.has(normPrompt)) return false;
      seenPrompts.add(normPrompt);
      const bindingKey = canonicalJson(spec.model);
      const paramsKey = canonicalJson({
        ...params,
        outputCount: 1,
        quotePerAttempt: spec.quotePerAttempt,
        externalCredits: eq.credits,
        externalMaxCredits: eq.maxCredits,
      });
      if (firstBindingKey === null) {
        firstBindingKey = bindingKey;
        firstParamsKey = paramsKey;
      } else if (bindingKey !== firstBindingKey || paramsKey !== firstParamsKey) {
        return false;
      }
    }
    return true;
  }
  private canLaunchInterleavedFlowVideo(
    run: RunRow,
    operations: readonly OperationRow[],
    attempts: readonly AttemptRow[],
    specByOpId: ReadonlyMap<string, OperationSpec>,
    targetOp: OperationRow,
  ): boolean {
    if (this.stopped || run.state !== "running" || run.issue_json !== null) return false;
    if (this.hasUnappliedObservation(run.id)) return false;
    if (operations.some(o => o.state === "failed" || o.state === "cancelled")) return false;
    if (attempts.some(a => a.state === "failed" || a.state === "cancelled" || a.state === "unknown" || a.billing_conflict !== 0)) {
      return false;
    }
    const seenTaskIds = new Set<string>();
    for (const a of attempts) {
      if (!a.provider_task_id) continue;
      if (seenTaskIds.has(a.provider_task_id)) return false;
      seenTaskIds.add(a.provider_task_id);
    }
    const now = this.clock();
    if (!this.isFlowVideoInterleaveRunEligible(run, operations, specByOpId, now)) return false;
    const inFlight = this.submittedInFlightAttempts(operations, attempts);
    if (inFlight.length !== 1 || inFlight.length >= FLOW_VIDEO_INTERLEAVE_MAX_IN_FLIGHT) return false;
    const active = inFlight[0]!;
    if (active.op.id === targetOp.id) return false;
    if (this.isFlowVideoDownloadPending(active.attempt) || !this.isFreshGeneratingBound(run, active.attempt, now)) {
      return false;
    }
    if (targetOp.state !== "pending") return false;
    const targetSpec = specByOpId.get(targetOp.id);
    if (!targetSpec || targetSpec.kind !== "video") return false;
    if (!this.canSubmitOnChannel(run.id, targetSpec)) return false;
    const targetQuoteExpMs = targetSpec.externalQuote?.expiresAt ? Date.parse(targetSpec.externalQuote.expiresAt) : Number.NaN;
    if (!Number.isFinite(targetQuoteExpMs) || targetQuoteExpMs <= Date.parse(now)) return false;
    // 若其他操作已存在未终态 prepared 尝试，禁止越过它启动第三条尝试。
    const preparedOthers = attempts.filter(a => a.operation_id !== targetOp.id && a.phase === "prepared" && !terminal(a.state));
    if (preparedOthers.length > 0) return false;
    const mine = attempts.filter(a => a.operation_id === targetOp.id);
    const activePrepared = mine.filter(a => a.phase === "prepared" && !terminal(a.state));
    if (mine.length > 0 && !(mine.length === 1 && activePrepared.length === 1)) return false;
    const additionalReserve = activePrepared.length === 1 ? 0 : quoteMinor(targetSpec);
    return this.hasBudgetFor(run, additionalReserve);
  }
  private pickNextFlowInterleaveSubmitOp(
    run: RunRow,
    operations: readonly OperationRow[],
    attempts: readonly AttemptRow[],
    specByOpId: ReadonlyMap<string, OperationSpec>,
  ): OperationRow | undefined {
    // 若已有 prepare 中断恢复的待提交尝试，优先复查并续发该镜；否则选取首个未发镜。
    const preparedPending = operations.filter(op =>
      op.state === "pending" && attempts.some(a => a.operation_id === op.id && a.phase === "prepared" && !terminal(a.state)),
    );
    if (preparedPending.length > 1) return undefined;
    const candidate = preparedPending[0]
      ?? operations.find(op => op.state === "pending" && !attempts.some(a => a.operation_id === op.id));
    if (!candidate) return undefined;
    return this.canLaunchInterleavedFlowVideo(run, operations, attempts, specByOpId, candidate)
      ? candidate
      : undefined;
  }
  private nextOperation(run: RunRow): OperationRow | undefined {
    const operations = operationsFor(this.db, run.id), attempts = attemptsFor(this.db, run.id);
    const inFlight = this.submittedInFlightAttempts(operations, attempts);
    if (run.state === "cancel_requested") {
      const dl = inFlight.find(item => this.isFlowVideoDownloadPending(item.attempt));
      return dl?.op ?? inFlight[0]?.op;
    }
    // 无 taskId 只说明没有远端查询渠道，不等于没有本地结果（M0/R1）：在途 unknown 一律交端口
    // 恢复查询——端口先读本地完成收据与落盘文件，无果时返回幂等的稳定 unknown，不会外呼。
    // 纯账务未核的终态尝试才按渠道判断是否续查，避免无意义的周期查询。
    const specByOpId = new Map(operations.map(op => [op.id, JSON.parse(op.spec_json) as OperationSpec]));
    if (!terminal(run.state) && inFlight.length > 0) {
      // download_pending 优先独占查询，绝不切去查他镜或新发镜打断详情页。
      const downloadPending = inFlight.find(item => this.isFlowVideoDownloadPending(item.attempt));
      if (downloadPending) return downloadPending.op;
      const hasStoppedOrUnknown = operations.some(o => o.state === "failed" || o.state === "cancelled")
        || attempts.some(a => a.state === "failed" || a.state === "cancelled" || a.state === "unknown");
      if (!hasStoppedOrUnknown && inFlight.length === 1) {
        const nextToSubmit = this.pickNextFlowInterleaveSubmitOp(run, operations, attempts, specByOpId);
        if (nextToSubmit) return nextToSubmit;
      }
      return this.pickFairInFlightOperation(inFlight);
    }
    // 操作值得继续处理：还没开始、有在途尝试（unknown 交端口核对）、或按次数与账务仍有重试空间。
    const actionable = (op: OperationRow): boolean => {
      const mine = attempts.filter(a => a.operation_id === op.id);
      if (mine.length === 0) return true;
      const maxAttempts = specByOpId.get(op.id)!.maxCreateAttempts;
      return mine.some(a => !terminal(a.state) || a.phase === "prepared")
        || mine.some(a => a.state === "failed" && a.billing_final && !a.billing_conflict && a.ordinal < maxAttempts);
    };
    const incomplete = !terminal(run.state) && operations.find(op => !terminal(op.state) && actionable(op)
      && specByOpId.get(op.id)!.inputs.every(input =>
        input.kind !== "operation_output" || operations.find(p => p.id === input.producerOperationId)?.output_blob_id));
    if (incomplete) return incomplete;
    // 纯账务未核的终态尝试：宿主不支持终态对账或已无查询渠道时不再作为查询理由。
    const outstanding = attempts.find(a => this.billingQueryAlive(a, specByOpId.get(a.operation_id)));
    return outstanding ? operations.find(op => op.id === outstanding.operation_id) : undefined;
  }
  private requiresProviderTaskId(spec?: OperationSpec): boolean {
    if (spec?.kind === "render") return false;
    if (spec && this.port.queryRequiresProviderTaskIdFor) return this.port.queryRequiresProviderTaskIdFor(spec.model);
    return this.port.queryRequiresProviderTaskId ?? false;
  }
  private canRecoverByAttemptId(spec: OperationSpec): boolean {
    if (spec.kind === "render") return false;
    if (this.port.queryRequiresProviderTaskIdFor) return !this.port.queryRequiresProviderTaskIdFor(spec.model);
    return this.port.queryRequiresProviderTaskId === false;
  }
  private recoveryExhausted(attemptId: string): boolean {
    return this.db.prepare(`SELECT json_extract(observation_json,'$.recoveryExhausted') FROM ledger_observations
      WHERE attempt_id=? AND applied=1 ORDER BY id DESC LIMIT 1`).pluck().get(attemptId) === 1;
  }
  // 账务未核且仍有真实查询渠道的尝试（镜像 finances 的待核判定）：不支持终态对账的端口对
  // 终态尝试不再查询；无任务身份且查询必须带身份的 unknown 没有渠道。同一判定既决定 worker
  // 是否继续周期查询，也决定对用户说“费用仍在核对”还是“实际费用未取得”。
  private billingQueryAlive(a: AttemptRow, spec?: OperationSpec): boolean {
    return a.phase !== "prepared" && (a.billing_final === 0 || a.billing_conflict !== 0)
      && (this.reconcileTerminalBilling || !terminal(a.state))
      && !(a.state === "unknown" && a.provider_task_id === null
        && spec?.kind !== "render" && (this.requiresProviderTaskId(spec) || this.recoveryExhausted(a.id)));
  }
  private async execute(lease: Lease, signal: AbortSignal): Promise<void> {
    const renewal = setInterval(() => {
      if (this.owns(lease)) this.db.prepare("UPDATE production_runs SET lease_until=? WHERE id=? AND lease_owner=? AND execution_epoch=?")
        .run(this.expires(), lease.runId, this.identity, lease.epoch);
    }, Math.min(15_000, this.leaseMs / 4));
    renewal.unref();
    try {
      // 旧 epoch 的迟到结果先作为观测保留，新持有者负责应用。
      const saved = this.db.prepare("SELECT id, observation_json FROM ledger_observations WHERE applied=0 AND attempt_id IN (SELECT id FROM production_attempts WHERE run_id=?) ORDER BY id").all(lease.runId) as { id: number; observation_json: string }[];
      for (const row of saved) {
        const savedObs = JSON.parse(row.observation_json) as ExecutionObservation;
        await this.enrichDeliveryQcBeforeObserve(lease.runId, savedObs, signal);
        this.observe(lease, savedObs, false, row.id);
      }
      if (!this.owns(lease)) return;
      if (runRow(this.db, lease.runId).state === "cancel_requested") {
        await this.cancelSubmitted(lease);
        return;
      }
      this.db.transaction(() => this.refresh(lease.runId)).immediate();
      let run = runRow(this.db, lease.runId);
      const operation = this.nextOperation(run);
      if (!operation) return;
      const spec = JSON.parse(operation.spec_json) as OperationSpec;
      let attempt = attemptsFor(this.db, run.id).filter(a => a.operation_id === operation.id).at(-1);
      if (operation.state === "pending" && attempt?.state === "failed" && attempt.billing_final && !attempt.billing_conflict && attempt.ordinal < spec.maxCreateAttempts) attempt = undefined;
      if (terminal(operation.state)) attempt = attemptsFor(this.db, run.id).find(a => a.operation_id === operation.id
        && this.billingQueryAlive(a, spec));
      if (!attempt) {
        if (terminal(run.state) || run.state === "cancel_requested" || !this.canSubmitOnChannel(run.id, spec)) return;
        attempt = this.prepare(lease, spec);
        if (!attempt) return;
        this.crash("after-attempt-prepared");
      }
      run = runRow(this.db, lease.runId);
      if (attempt.phase === "prepared") {
        if (run.state === "cancel_requested") { await this.cancelSubmitted(lease); return; }
        if (!this.canSubmitOnChannel(run.id, spec)) return;
        let input: ExecutionInput;
        try { input = this.executionInput(run, spec, attempt); }
        catch (error) {
          if (!(error instanceof AgentError)) throw error;
          this.db.transaction(() => {
            this.db.prepare("UPDATE production_attempts SET state='cancelled' WHERE id=?").run(attempt!.id);
            const hasOtherInFlight = attemptsFor(this.db, run.id).some(a => a.id !== attempt!.id && a.phase !== "prepared" && !terminal(a.state));
            if (hasOtherInFlight) {
              this.db.prepare("UPDATE production_operations SET state='failed' WHERE run_id=? AND id=?").run(run.id, spec.operationId);
              this.db.prepare("UPDATE production_runs SET issue_json=? WHERE id=?").run(canonicalJson({ code: "INPUT_UNAVAILABLE", message: error.message }), run.id);
              this.refresh(run.id);
            } else {
              this.fail(run.id, "INPUT_UNAVAILABLE", error.message);
            }
          }).immediate(); return;
        }
        const permitted = this.db.transaction(() => {
          const latestRun = runRow(this.db, run.id);
          if (!this.owns(lease) || latestRun.state === "cancel_requested" || terminal(latestRun.state)) return false;
          if (!this.canSubmitOnChannel(run.id, spec)) return false;
          const latestAttempts = attemptsFor(this.db, run.id);
          const hasOtherInFlight = latestAttempts.some(a => a.id !== attempt!.id && a.phase !== "prepared" && !terminal(a.state));
          if (hasOtherInFlight) {
            // 有限交错提交前原子复查：租约、未应用观测、同授权同规格、生成中绑定态、过期与额度缺一不可。
            const latestOps = operationsFor(this.db, run.id);
            const latestSpecByOpId = new Map(latestOps.map(op => [op.id, JSON.parse(op.spec_json) as OperationSpec]));
            const targetOp = latestOps.find(op => op.id === spec.operationId);
            if (!targetOp || !this.canLaunchInterleavedFlowVideo(latestRun, latestOps, latestAttempts, latestSpecByOpId, targetOp)) {
              return false;
            }
          } else {
            // prepared 可能来自上次执行；迟到费用更正必须在真正提交前生效。
            if (!this.withinBudget(latestRun)) return false;
          }
          this.db.prepare("UPDATE production_attempts SET phase='submit_started',state='unknown' WHERE id=? AND phase='prepared'").run(attempt!.id);
          this.db.prepare("UPDATE production_operations SET state='running' WHERE run_id=? AND id=?").run(run.id, spec.operationId);
          this.refresh(run.id, undefined, false, attempt!.id);
          return true;
        }).immediate();
        if (!permitted) return;
        this.hub.notifyCommitted(run.conversation_id);
        this.crash("after-submit-started");
        const observation = await this.call(attempt.id, () => this.port.submit(input, issueSubmitPermit(attempt!.id, lease.epoch), signal));
        await this.enrichDeliveryQcBeforeObserve(run.id, observation, signal);
        this.observe(lease, observation);
        this.lastAttemptTouch.set(attempt.id, ++this.interleaveTouchSeq);
      } else {
        const query = this.recoveryQuery(run.id, spec, attempt);
        const releaseStoppedRun = (run.state === "cancelled" || run.state === "failed")
          && !terminal(attempt.state) && this.canRecoverByAttemptId(spec);
        const observation = await this.call(attempt.id, () => releaseStoppedRun ? this.port.cancel(query) : this.port.query(query));
        if (!releaseStoppedRun) await this.enrichDeliveryQcBeforeObserve(run.id, observation, signal);
        this.observe(lease, observation, releaseStoppedRun);
        this.lastAttemptTouch.set(attempt.id, ++this.interleaveTouchSeq);
        this.updateFlowUnknownBackoff(run.id, spec, attempt.id, observation, releaseStoppedRun);
      }
      // submit 已退出后再核对全部已提交尝试；active 是整段 execute，不能拿它阻断自己的收敛。
      if (this.owns(lease) && runRow(this.db, lease.runId).state === "cancel_requested") await this.cancelSubmitted(lease);
    } finally {
      clearInterval(renewal);
      this.hub.notifyCommitted(runRow(this.db, lease.runId).conversation_id);
      this.flushContinuationWakeups();
    }
  }
  // 仅对连续多次返回同一未变化远端 Flow unknown 的在途运行做进程内有界退避（3s→6s→12s→20s），
  // 释放单账号 Flow 浏览器 UI 锁给新报价与新提交，绝不影响正常任务、取消、重登后的自动恢复或终态账本对账。
  private updateFlowUnknownBackoff(
    runId: string,
    spec: OperationSpec,
    attemptId: string,
    observation: ExecutionObservation,
    releaseStoppedRun: boolean,
  ): void {
    if (releaseStoppedRun || spec.kind === "render" || spec.model.providerId !== "flow-browser") {
      this.flowUnknownBackoff.delete(runId);
      return;
    }
    const latestRun = runRow(this.db, runId);
    const allAttempts = attemptsFor(this.db, runId);
    const latestAttempt = allAttempts.find(a => a.id === attemptId);
    // 若同 run 仍有其他非 unknown 在途镜（例如交错中的另一镜正在生成或下载），不得退避整个 run 饿死活跃镜。
    const hasOtherActiveNonUnknown = allAttempts.some(a =>
      a.id !== attemptId && a.phase !== "prepared" && !terminal(a.state) && a.state !== "unknown",
    );
    if (
      latestRun.state !== "unknown"
      || observation.state !== "unknown"
      || !latestAttempt
      || latestAttempt.state !== "unknown"
      || hasOtherActiveNonUnknown
    ) {
      this.flowUnknownBackoff.delete(runId);
      return;
    }
    const nowMs = Date.parse(this.clock());
    if (!Number.isFinite(nowMs)) {
      this.flowUnknownBackoff.delete(runId);
      return;
    }
    const fingerprint = canonicalJson([
      attemptId,
      latestAttempt.provider_task_id ?? null,
      observation.providerTaskId ?? null,
      observation.message ?? null,
      observation.recoveryExhausted === true,
      observation.billing ?? null,
      observation.usage ?? null,
    ]);
    const prev = this.flowUnknownBackoff.get(runId);
    const unchangedStreak = prev && prev.attemptId === attemptId && prev.fingerprint === fingerprint
      ? prev.unchangedStreak + 1
      : 1;
    const delayMs = FLOW_UNKNOWN_BACKOFF_SCHEDULE_MS[
      Math.min(unchangedStreak - 1, FLOW_UNKNOWN_BACKOFF_SCHEDULE_MS.length - 1)
    ]!;
    this.flowUnknownBackoff.set(runId, {
      attemptId,
      fingerprint,
      unchangedStreak,
      nextAllowedAtMs: nowMs + delayMs,
    });
  }
  // 停止先经 query 消费全部已有完成事实，再考虑远端取消；中途 observe/refresh 不释放输入锁。
  private async cancelSubmitted(lease: Lease): Promise<void> {
    const operations = operationsFor(this.db, lease.runId);
    const cancelUnsupported = runRow(this.db, lease.runId).issue_json
      && JSON.parse(runRow(this.db, lease.runId).issue_json!).code === "CANCEL_UNSUPPORTED";
    const activeAttempts = attemptsFor(this.db, lease.runId)
      .filter(a => a.phase !== "prepared" && !terminal(a.state))
      .sort((a, b) => Number(this.isFlowVideoDownloadPending(b)) - Number(this.isFlowVideoDownloadPending(a)));
    for (const attempt of activeAttempts) {
      const op = JSON.parse(operations.find(row => row.id === attempt.operation_id)!.spec_json) as OperationSpec;
      const query = this.recoveryQuery(lease.runId, op, attempt);
      const observed = await this.call(attempt.id, () => this.port.query(query));
      this.observe(lease, observed);
      if (!this.owns(lease)) return;
      const current = attemptsFor(this.db, lease.runId).find(row => row.id === attempt.id)!;
      if (!terminal(current.state) && (!cancelUnsupported || this.canRecoverByAttemptId(op))
        && (op.kind === "render" || current.provider_task_id !== null || !this.requiresProviderTaskId(op))) {
        this.observe(lease, await this.call(attempt.id, () => this.port.cancel(this.recoveryQuery(lease.runId, op, current))), true);
        if (!this.owns(lease)) return;
      }
    }
    this.db.transaction(() => this.refresh(lease.runId, undefined, true)).immediate();
  }
  private async call(attemptId: string, action: () => Promise<ExecutionObservation>): Promise<ExecutionObservation> {
    try {
      const value = await action();
      if (value.attemptId !== attemptId) throw new Error("execution observation belongs to another attempt");
      return value;
    } catch (error) {
      console.error("production execution:", { attemptId, name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : "非 Error 异常" });
      return { observationId: newAgentId("obs"), attemptId, state: "unknown", providerTaskId: null, blob: null,
        observedAt: this.clock(), message: null, billing: null };
    }
  }
  private prepare(lease: Lease, op: OperationSpec): AttemptRow | undefined {
    return this.db.transaction(() => {
      if (!this.owns(lease)) return;
      const run = runRow(this.db, lease.runId), attempts = attemptsFor(this.db, run.id);
      if (run.state === "cancel_requested" || terminal(run.state) || !this.canSubmitOnChannel(run.id, op)) return;
      const previous = attempts.filter(a => a.operation_id === op.operationId);
      if (previous.some(a => !terminal(a.state) || !a.billing_final || a.billing_conflict) || previous.length >= op.maxCreateAttempts) return;
      const hasOtherInFlight = attempts.some(a => a.operation_id !== op.operationId && a.phase !== "prepared" && !terminal(a.state));
      // 本地免费运行没有报价与额度事实：预留记 0，不进预算门（§4.2.1 不造假账单）。
      const free = snapshotFor(this.db, run).kind === "local";
      const reserve = free ? 0 : quoteMinor(op);
      if (hasOtherInFlight) {
        const ops = operationsFor(this.db, run.id);
        const specByOpId = new Map(ops.map(row => [row.id, JSON.parse(row.spec_json) as OperationSpec]));
        const targetOp = ops.find(row => row.id === op.operationId);
        if (!targetOp || !this.canLaunchInterleavedFlowVideo(run, ops, attempts, specByOpId, targetOp)) return;
      } else if (!free && !this.withinBudget(run, reserve)) return;
      const id = newAgentId("att");
      this.db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,?,?,'prepared','prepared',?)")
        .run(id, run.id, op.operationId, previous.length + 1, newAgentId("submit"), reserve);
      this.refresh(run.id);
      return attemptsFor(this.db, run.id).find(a => a.id === id);
    }).immediate();
  }
  private hasBudgetFor(run: RunRow, additionalReserve = 0): boolean {
    const snapshot = snapshotFor(this.db, run);
    // 本地运行报价与账务为空（§4.2.1），没有额度事实可判，不进预算门。
    if (snapshot.kind === "local") return true;
    const held = attemptsFor(this.db, run.id).reduce((sum, a) => {
      const candidate = a.billing_json ? (JSON.parse(a.billing_json) as { netAmount: { amountMinor: number } }).netAmount.amountMinor : 0;
      const reserved = a.billing_final && !a.billing_conflict || a.phase === "prepared" && terminal(a.state) ? 0 : Math.max(0, a.reserve_minor - a.billed_minor);
      return sum + Math.max(candidate, a.billed_minor + reserved);
    }, 0);
    return held + additionalReserve <= snapshot.spec.maxSpend.amountMinor;
  }
  private withinBudget(run: RunRow, additionalReserve = 0): boolean {
    if (this.hasBudgetFor(run, additionalReserve)) return true;
    this.fail(run.id, "BUDGET_EXHAUSTED", "实际费用已超出剩余额度，没有提交后续操作。");
    return false;
  }
  private executionInput(run: RunRow, op: OperationSpec, attempt: AttemptRow): ExecutionInput {
    // code_project 的执行事实由端口物化：工程本体来自 parameters.projectRevision，
    // 媒体输入按槽位落 inputs/；文本与工程引用输入不产生执行文件。
    const codeProject = op.kind === "render" && op.parameters.assembly === "code_project";
    const resolvedInputs: ExecutionInput["resolvedInputs"] = [];
    for (const [slot, ref] of op.inputs.entries()) {
      if (ref.kind === "text" || ref.kind === "project_revision") continue;
      const role = op.kind === "render" && !codeProject ? renderSlotRole(op.parameters, slot) : "none";
      const audio = role === "audio", image = role === "image";
      // 上传的干声与配乐可以直接采用 WAV 或纯音频 M4A。
      const musicSlot = op.kind === "render" && (op.parameters.assembly === "mixed_concat" || op.parameters.assembly === "audio_podcast")
        ? op.parameters.music?.inputSlot
        : undefined;
      let id: string | undefined;
      if (ref.kind === "blob") id = ref.blobId;
      else if (ref.kind === "operation_output") id = operationsFor(this.db, run.id).find(o => o.id === ref.producerOperationId)?.output_blob_id ?? undefined;
      else {
        const revision = getRevisionRow(this.db, ref.artifactId, ref.revisionId);
        if (!revision || revision.digest !== ref.digest) throw new AgentError("CAPABILITY_UNAVAILABLE", "冻结内容不可用。");
        const content = JSON.parse(revision.content_json) as { format: string; blobId?: string };
        if (content.format === "media") id = content.blobId;
        else if (codeProject) throw new AgentError("INVALID_INPUT", "工程的数据输入必须是媒体修订或工程修订。");
        else if (op.kind === "render") throw new AgentError("INVALID_INPUT", audio ? "旁白槽只接受音频修订。" : image ? "图片片段只接受图片修订。" : "有序拼接只接受视频片段。");
      }
      if (id) {
        const blob = this.blobs.get(run.owner_id, id);
        this.blobs.verify(blob);
        // code_project 的媒体类型由端口按 MEDIA_INPUT_EXTENSION 落位，不支持的类型在执行处确定性失败。
        if (op.kind === "render" && !codeProject) {
          const accepted = audio ? (blob.mime_type === "audio/mpeg" || blob.mime_type === "audio/wav" || blob.mime_type === "audio/mp4") : image ? blob.mime_type.startsWith("image/") : blob.mime_type === "video/mp4" || blob.mime_type === "video/webm" || blob.mime_type === "video/quicktime";
          if (!accepted) throw new AgentError("INVALID_INPUT", audio ? slot === musicSlot ? "音乐槽只接受音频。" : "旁白槽只接受音频。" : image ? "图片片段只接受图片。" : "有序拼接只接受视频片段。");
        }
        resolvedInputs.push({ slot, blobId: id, digest: blob.digest });
      } else if (ref.kind !== "artifact_revision") throw new AgentError("CAPABILITY_UNAVAILABLE", "依赖输出尚未可用。");
    }
    return { runId: run.id, snapshotId: run.snapshot_id, operationId: op.operationId, attemptId: attempt.id,
      requestIdentity: attempt.request_identity, operation: op, resolvedInputs };
  }
  private recoveryQuery(runId: string, op: OperationSpec, a: AttemptRow): RecoveryQuery {
    const base = { runId, operationId: op.operationId, attemptId: a.id, requestIdentity: a.request_identity };
    return op.kind === "render" ? { ...base, kind: "local" } : { ...base, kind: "provider", providerTaskId: a.provider_task_id, accountBinding: op.model };
  }

  /**
   * 交付前真实成片解码回看：
   * 仅对已获明确完整自动剪片委托的本地视频渲染成功产出执行真实解码回看（损坏帧/黑闪/冻结/跳剪/闪尾/音画与口型信号/字幕数字/音乐削波与压人声），
   * 将结构化 DeliveryQcReport 合并写回 production_attempt_outputs.detail，供 observe/refresh 与 read_run 共享。
   */
  private async enrichDeliveryQcBeforeObserve(
    runId: string,
    observation: ExecutionObservation,
    signal?: AbortSignal,
  ): Promise<void> {
    if (observation.state !== "succeeded" || !observation.blob?.mimeType.startsWith("video/")) return;
    try {
      const run = runRow(this.db, runId);
      const attempt = attemptsFor(this.db, run.id).find(a => a.id === observation.attemptId);
      if (!attempt || terminal(attempt.state)) return;
      // 核验要求取自本次操作的冻结输入。授权被拒或执行记录缺失不能让原始要求消失。
      const op = snapshotFor(this.db, run).spec.operations.find(o => o.operationId === attempt.operation_id);
      if (op?.kind !== "render") return;
      const cont = findDeliveryQcContinuationForRun(this.db, run.id);
      if (!cont) return;

      const existingOutput = attemptOutput(this.db, attempt.id);
      const baseReceipt = parseFinishingQcReceipt(existingOutput?.detail);
      if (baseReceipt?.deliveryQc?.runId === run.id) return;

      const blob = this.blobs.get(run.owner_id, observation.blob.id);
      if (blob.conversation_id !== run.conversation_id || blob.digest !== observation.blob.digest) return;
      this.blobs.verify(blob);
      const filePath = this.blobs.filePath(blob.digest);
      const facts = await probeVideoFile(filePath, undefined, signal);
      const frameAuth = resolveContinuationQcFrameAuth(this.db, cont);
      const mixed = op.parameters.assembly === "mixed_concat" ? op.parameters : undefined;
      const qcConstraints = frameAuth.constraints;
      const timeline = extractTimelineSegmentsFromRenderOp(this.db, op);

      // 补充同作品已认可脚本与参考视觉资产线索（仅本地核对，不外发）。
      const expectedTexts = [...timeline.expectedTexts];
      const work = getWorkRow(this.db, run.owner_id, run.work_id);
      if (work) {
        const state = parseCreationState(work);
        for (const group of state.groups) {
          for (const item of group.items) {
            if ((item.role !== "content" && item.role !== "plan") || item.approved?.kind !== "artifact_revision") continue;
            const rev = getRevisionRow(this.db, item.approved.artifactId, item.approved.revisionId);
            if (!rev) continue;
            const content = JSON.parse(rev.content_json) as { format?: string; text?: string };
            if (content.format === "markdown" && content.text?.trim()) {
              expectedTexts.push({ kind: "approved_script", text: content.text });
            }
          }
        }
      }
      const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
      const hasReferenceVisuals = (delegation.allowedRevisionIds ?? []).some(revId => {
        const row = this.db.prepare("SELECT json_extract(content_json, '$.mimeType') AS m FROM artifact_revisions WHERE id = ?")
          .get(revId) as { m: string | null } | undefined;
        return Boolean(row?.m?.startsWith("image/"));
      });

      const expectAudio = op.parameters.assembly === "mixed_concat"
        ? Boolean(
            op.parameters.segments.some(s => s.kind === "video" && (s.originalGain ?? 1) > 0)
            || (op.parameters.narration && op.parameters.narration.gain > 0)
            || isAudibleMixedMusic(op.parameters.music),
          )
        : op.parameters.assembly === "narrated_concat" || op.parameters.assembly === "timed_narrated_concat"
          ? true
          : facts.hasAudio;
      const expectAudibleAudio = expectAudio && (
        op.parameters.assembly === "narrated_concat"
        || op.parameters.assembly === "timed_narrated_concat"
        || (op.parameters.assembly === "mixed_concat" && (
          Boolean(op.parameters.narration && op.parameters.narration.gain > 0)
          || isAudibleMixedMusic(op.parameters.music)
          || timeline.segments.some(s => s.kind === "video" && s.originalGain > 0 && s.sourceHasAudio !== false)
        ))
      );

      // 若缺少既有 finishing_qc 基础回执，或该回执属于崩溃恢复缺失原旁路收据的待核回执，
      // 在未受用户禁查限制的前提下补测真实 faststart 与黑帧/静音基础物理信号；
      // 允许真实测量覆盖可补项，但绝不洗白原证据缺失，并保留口型/配乐待核清单。
      const unverifiedRecovery = isUnverifiedRecoveryQcReceipt(baseReceipt);
      let measuredFallback: Parameters<typeof mergeDeliveryQcIntoReceipt>[2];
      let baseBlackIntervals: import("./media-probe.js").SignalInterval[] = [];
      let baseSilenceIntervals: import("./media-probe.js").SignalInterval[] = [];
      let baseAllSilent = Boolean(baseReceipt?.warningCodes.includes("ALL_SILENT_AUDIO") || baseReceipt?.blockingCodes.includes("ALL_SILENT_AUDIO"));
      if ((!baseReceipt || unverifiedRecovery) && !qcConstraints.forbidsLocalCheck) {
        const faststartFacts = await inspectMp4Faststart(filePath).catch(() => null);
        const signals = await inspectMediaSignals(filePath, facts.videoDurationMs, {
          hasAudio: facts.hasAudio,
          ...(signal ? { signal } : {}),
        }).catch(() => null);
        baseBlackIntervals = signals?.blackIntervals ?? [];
        baseSilenceIntervals = signals?.silenceIntervals ?? [];
        const silentMs = baseSilenceIntervals.reduce((sum, item) => sum + item.durationMs, 0);
        const audioTotalMs = Math.max(1, facts.audioDurationMs ?? facts.videoDurationMs);
        const measuredSilentRatio = facts.hasAudio
          ? (signals ? Math.min(1, Number((silentMs / audioTotalMs).toFixed(3))) : 1)
          : 1;
        baseAllSilent = facts.hasAudio && Boolean(signals) && measuredSilentRatio >= 0.98;
        const measuredFaststart = Boolean(faststartFacts?.validMp4 && faststartFacts.faststart);
        const measuredBlockingCodes: FinalCutQcIssueCode[] = [];
        const measuredWarningCodes: FinalCutQcIssueCode[] = [];
        const measuredWarnings: string[] = [];
        if (!measuredFaststart) {
          measuredBlockingCodes.push("FASTSTART_MISSING");
          measuredWarnings.push("基础补测检出成片缺少 faststart（moov 未位于 mdat 之前），可能影响手机边下边播。");
        }
        if (baseBlackIntervals.length > 0) {
          measuredWarningCodes.push("BLACK_FRAMES");
          measuredWarnings.push(`基础补测检出 ${baseBlackIntervals.length} 段连续黑帧，请核对画面衔接。`);
        }
        if (baseAllSilent && expectAudibleAudio) {
          measuredWarningCodes.push("ALL_SILENT_AUDIO");
          measuredWarnings.push("基础补测检出音轨近乎全程静音，请核对原声/旁白/配乐输出。");
        }
        const unverifiedEvidence: FinishingQcUnverifiedEvidenceKind[] | undefined = unverifiedRecovery
          ? [
              "finishing_qc",
              ...(op.parameters.assembly === "mixed_concat" && isAudibleMixedMusic(op.parameters.music)
                ? ["music" as const]
                : []),
            ]
          : undefined;
        measuredFallback = {
          width: facts.displayWidth ?? facts.width,
          height: facts.displayHeight ?? facts.height,
          fps: facts.frameRate,
          ...(facts.frameCount !== undefined ? { frameCount: facts.frameCount } : {}),
          durationMs: facts.videoDurationMs,
          hasAudio: facts.hasAudio,
          faststart: measuredFaststart,
          silentRatio: measuredSilentRatio,
          blackCount: baseBlackIntervals.length,
          ...(measuredWarningCodes.length ? { warningCodes: measuredWarningCodes } : {}),
          ...(measuredBlockingCodes.length ? { blockingCodes: measuredBlockingCodes } : {}),
          ...(measuredWarnings.length ? { warnings: measuredWarnings } : {}),
          ...(unverifiedEvidence ? { unverifiedEvidence } : {}),
        };
      }

      const report = await inspectDecodedFinalCut({
        filePath,
        runId: run.id,
        facts,
        blackIntervals: baseBlackIntervals,
        silenceIntervals: baseSilenceIntervals,
        allSilent: baseAllSilent,
        expectAudio,
        expectAudibleAudio,
        timelineSegments: timeline.segments,
        ...(timeline.subtitles ? { subtitles: timeline.subtitles } : {}),
        ...(timeline.dataCards ? { dataCards: timeline.dataCards } : {}),
        ...(timeline.music ? { music: timeline.music } : {}),
        ...(timeline.narration ? { narration: timeline.narration } : {}),
        ...(timeline.speechWords?.length ? { speechWords: timeline.speechWords } : {}),
        ...(mixed ? { effectParameters: mixed } : {}),
        ...(baseReceipt?.effectVerification ? { effectVerification: baseReceipt.effectVerification } : {}),
        expectedTexts,
        constraints: qcConstraints,
        hasReferenceVisuals,
        ...(signal ? { signal } : {}),
      });

      const mergedDetail = mergeDeliveryQcIntoReceipt(baseReceipt, report, measuredFallback);
      const existingAdditional = parseAttemptAdditionalOutputs(existingOutput?.detail);
      const finalDetail = existingAdditional.length > 0
        ? (mergeAttemptAdditionalOutputsDetail(mergedDetail, existingAdditional) ?? mergedDetail)
        : mergedDetail;
      if (existingOutput) {
        this.db.prepare("UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?")
          .run(finalDetail, attempt.id);
      } else {
        recordAttemptOutput(this.db, this.clock(), attempt.id, {
          blobId: blob.id,
          digest: blob.digest,
          exitKind: "completed",
          detail: finalDetail,
        });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      // 核实异常不得卡住已成功渲染的真实成片发布：记录告警并放行原成功产物，由后续如实披露未核。
      process.emitWarning(`production-worker 交付前解码核实异常（run ${runId}，已保留成功成片）: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 可供接收迟到的适配器观测；epoch 不匹配只登记证据，不能改运行或再提交。
  observe(lease: Lease, observation: ExecutionObservation, cancelling = false, existingRowId?: number): void {
    this.db.transaction(() => {
      const run = runRow(this.db, lease.runId);
      const attempt = attemptsFor(this.db, run.id).find(a => a.id === observation.attemptId);
      if (!attempt) throw new AgentError("NOT_FOUND", "观测不属于这个运行。");
      const hash = digestOf(observation);
      if (existingRowId === undefined) {
        this.db.prepare("INSERT OR IGNORE INTO ledger_observations(attempt_id,digest,observation_json) VALUES(?,?,?)").run(attempt.id, hash, canonicalJson(observation));
      }
      if (!this.owns(lease)) return;
      const record = existingRowId !== undefined
        ? this.db.prepare("SELECT applied FROM ledger_observations WHERE id=?").get(existingRowId) as { applied: number } | undefined
        : this.db.prepare("SELECT applied FROM ledger_observations WHERE attempt_id=? AND digest=?").get(attempt.id, hash) as { applied: number };
      if (!record) return;
      const markApplied = () => {
        if (existingRowId !== undefined) this.db.prepare("UPDATE ledger_observations SET applied=1 WHERE id=?").run(existingRowId);
        else this.db.prepare("UPDATE ledger_observations SET applied=1 WHERE attempt_id=? AND digest=?").run(attempt.id, hash);
      };
      // 确定性 observationId 的 succeeded 观测若因上次 publish() 抛 AgentError 降为 unknown，
      // 后续只读 query 重放同一观测时允许重试发布，避免因 applied=1 永不收敛。
      const retryUnpublishedSuccess = record.applied === 1 && existingRowId === undefined
        && observation.state === "succeeded" && !terminal(attempt.state);
      if (record.applied && !retryUnpublishedSuccess) return;
      const previous = toRun(this.db, run);
      const op = JSON.parse(operationsFor(this.db, run.id).find(o => o.id === attempt.operation_id)!.spec_json) as OperationSpec;
      if (observation.providerTaskId && attempt.provider_task_id && observation.providerTaskId !== attempt.provider_task_id) {
        // 冲突任务身份的观测直接隔离（标 applied=1），防止 applied=0 毒丸在每次 pollOnce 无限回滚。
        markApplied();
        if (!terminal(attempt.state)) {
          this.db.prepare("UPDATE production_attempts SET phase='observed',state='unknown' WHERE id=?").run(attempt.id);
        }
        this.refresh(run.id, previous, false, undefined, "观测的供应商任务身份冲突，已隔离该异常观测并保留原任务身份。");
        return;
      }
      let state = terminal(attempt.state) ? attempt.state : observation.state;
      let publishIssueMessage: string | undefined;
      if (state === "succeeded" && !terminal(attempt.state)) {
        try {
          if (!observation.blob) throw new AgentError("CAPABILITY_UNAVAILABLE", "输出尚未落盘。");
          const blob = this.blobs.get(run.owner_id, observation.blob.id);
          if (blob.conversation_id !== run.conversation_id || blob.digest !== observation.blob.digest || blob.mime_type !== observation.blob.mimeType) throw new AgentError("INVALID_INPUT", "输出身份不一致。");
          // code_project 与 audio_podcast 的期望输出类型按冻结参数核对；其余 render 仍以视频为准。
          const expected = op.kind === "render" && op.parameters.assembly === "code_project"
            ? (op.parameters.expectedMediaKind === "image" || op.parameters.expectedMediaKind === "image_set") ? "image/" : op.parameters.expectedMediaKind === "audio" ? "audio/" : "video/"
            : op.kind === "render" && op.parameters.assembly === "audio_podcast" ? "audio/"
            : op.kind === "render" || op.kind === "video" ? "video/" : op.kind === "speech" || op.kind === "music" ? "audio/" : "image/";
          if (!blob.mime_type.startsWith(expected)) throw new AgentError("INVALID_INPUT", "输出类型不匹配。");
          this.blobs.verify(blob);
          let imageSetBlobs: BlobRow[] | undefined;
          if (op.kind === "render" && op.parameters.assembly === "code_project" && op.parameters.expectedMediaKind === "image_set") {
            const expectedCardMime = op.parameters.format === "png" ? "image/png" : "image/jpeg";
            const attemptDetail = attemptOutput(this.db, attempt.id)?.detail;
            const ordinalReceipt = parseImageSetAttemptReceipt(attemptDetail);
            const rawDescriptors: Array<{ id: string; digest: string }> = observation.blobs?.length
              ? observation.blobs.map(entry => ({ id: entry.id, digest: entry.digest }))
              : ordinalReceipt
                ? ordinalReceipt.map(entry => ({ id: entry.blobId, digest: entry.digest }))
                : [
                    { id: blob.id, digest: blob.digest },
                    ...parseAttemptAdditionalOutputs(attemptDetail).map(extra => ({
                      id: extra.blobId,
                      digest: extra.digest,
                    })),
                  ];
            if (rawDescriptors.length !== op.parameters.outputPaths.length) {
              throw new AgentError(
                "INVALID_INPUT",
                `套图输出张数 ${rawDescriptors.length} 与冻结声明 ${op.parameters.outputPaths.length} 不一致。`,
              );
            }
            if (rawDescriptors[0]!.id !== blob.id || rawDescriptors[0]!.digest !== blob.digest) {
              throw new AgentError("INVALID_INPUT", "套图首张输出与主输出身份不一致。");
            }
            imageSetBlobs = [];
            for (const desc of rawDescriptors) {
              const cardBlob = this.blobs.get(run.owner_id, desc.id);
              if (
                cardBlob.conversation_id !== run.conversation_id
                || cardBlob.digest !== desc.digest
                || cardBlob.mime_type !== expectedCardMime
              ) {
                throw new AgentError("INVALID_INPUT", "套图卡片输出身份或格式不一致。");
              }
              this.blobs.verify(cardBlob);
              imageSetBlobs.push(cardBlob);
            }
          }
          // 业务错误会在外层转成 unknown，发布写入须先由保存点整体撤回。
          this.db.transaction(() => {
            this.publish(run, op, blob, imageSetBlobs);
            this.verifyAttemptAdditionalOutputs(run, attempt.id, blob.id, expected);
          })();
        } catch (error) {
          if (!(error instanceof AgentError)) throw error;
          state = "unknown";
          publishIssueMessage = error.message;
        }
      }
      this.db.prepare("UPDATE production_attempts SET phase='observed',state=?,provider_task_id=COALESCE(provider_task_id,?) WHERE id=?")
        .run(state, observation.providerTaskId, attempt.id);
      if (observation.usage) mergeAttemptUsage(this.db, attempt.id, observation.usage);
      mergeBilling(this.db, attempt, observation.billing, op.kind === "render");
      if(op.kind!=="render")queueUnsettled(this.db,attempt.id,this.clock());
      if (state === "succeeded") {
        this.db.prepare("UPDATE production_operations SET state='succeeded' WHERE run_id=? AND id=?").run(run.id, op.operationId);
        this.lastAttemptTouch.delete(attempt.id);
      } else if (state === "failed" || state === "cancelled") {
        const current = attemptsFor(this.db, run.id).find(a => a.id === attempt.id)!;
        const siblingFailed = operationsFor(this.db, run.id).some(o => o.id !== op.operationId && (o.state === "failed" || o.state === "cancelled"));
        const memoryGuardTripped = state === "failed"
          && op.kind === "render"
          && Boolean(parseFfmpegMemoryGuardReceipt(attemptOutput(this.db, attempt.id)?.detail));
        const retry = state === "failed" && !memoryGuardTripped && !siblingFailed && !terminal(run.state) && run.state !== "cancel_requested" && current.billing_final && !current.billing_conflict && current.ordinal < op.maxCreateAttempts;
        this.db.prepare("UPDATE production_operations SET state=? WHERE run_id=? AND id=?").run(retry ? "pending" : state, run.id, op.operationId);
        this.lastAttemptTouch.delete(attempt.id);
      }
      if (cancelling && !terminal(state)) this.db.prepare("UPDATE production_runs SET issue_json=? WHERE id=?")
        .run(canonicalJson({ code: "CANCEL_UNSUPPORTED", message: "尚未确认取消，已停止后续步骤，继续核对已提交任务。" }), run.id);
      markApplied();
      this.refresh(run.id, previous, false, undefined, publishIssueMessage);
      this.crash("before-result-commit");
    }).immediate();
    this.crash("after-result-commit");
    this.flushContinuationWakeups();
  }
  /** 核对同批额外候选输出（additionalOutputs）归属、摘要、类型与磁盘完整性，剔除无效条目且不影响主输出发布。 */
  private verifyAttemptAdditionalOutputs(
    run: RunRow,
    attemptId: string,
    primaryBlobId: string,
    expectedMimePrefix: string,
  ): void {
    const existingOutput = attemptOutput(this.db, attemptId);
    if (!existingOutput?.detail) return;
    const rawList = parseAttemptAdditionalOutputs(existingOutput.detail);
    if (rawList.length === 0) return;
    const verified: AttemptAdditionalOutputRecord[] = [];
    const seen = new Set<string>([primaryBlobId]);
    let changed = false;
    for (const entry of rawList) {
      if (seen.has(entry.blobId)) {
        changed = true;
        continue;
      }
      try {
        const extraBlob = this.blobs.get(run.owner_id, entry.blobId);
        if (
          extraBlob.conversation_id !== run.conversation_id
          || extraBlob.digest !== entry.digest
          || !extraBlob.mime_type.startsWith(expectedMimePrefix)
        ) {
          changed = true;
          continue;
        }
        this.blobs.verify(extraBlob);
        seen.add(extraBlob.id);
        const normalizedDuration = entry.durationMs ?? extraBlob.duration_ms;
        if (extraBlob.mime_type !== entry.mimeType || normalizedDuration !== entry.durationMs) {
          changed = true;
        }
        verified.push({
          blobId: extraBlob.id,
          digest: extraBlob.digest,
          mimeType: extraBlob.mime_type,
          durationMs: normalizedDuration,
          ordinal: entry.ordinal,
        });
      } catch {
        changed = true;
      }
    }
    if (changed) {
      const sanitizedDetail = replaceAttemptAdditionalOutputsDetail(existingOutput.detail, verified);
      this.db.prepare("UPDATE production_attempt_outputs SET detail = ?, updated_at = ? WHERE attempt_id = ?")
        .run(sanitizedDetail, this.clock(), attemptId);
    }
  }
  private publish(run: RunRow, op: OperationSpec, blob: BlobRow, imageSetBlobs?: readonly BlobRow[]): void {
    const operation = operationsFor(this.db, run.id).find(o => o.id === op.operationId)!;
    if (operation.output_blob_id) {
      if (operation.output_blob_id !== blob.id) throw new AgentError("INVALID_INPUT", "输出槽位已绑定其他媒体。");
      return;
    }
    const now = this.clock();
    const snapshot = snapshotFor(this.db, run);
    // 旧付费快照缺新组模型字段时在读取边界一次规范化为空集合与默认用途；不改写原 JSON、不补造认可事实。
    const reviewInputs = snapshot.spec.reviewInputs ?? [];
    const purpose = snapshot.spec.purpose ?? "production";
    // §11.7 来源1：来源按本操作实际输入解析——artifact_revision 数据输入、operation_output 沿
    // producer 产物既有 binding 继承、code_project 工程修订的 sourceRevisions（声明提供给工程的资源）。
    // 不把整条 run 的 inputSources 复制到每个产物；工程链去重后随 projectRevisions 留存。
    const sources = operationSources(this.db, run, op);
    const final = snapshot.spec.finalOutput.operationId === op.operationId;
    const kindLabel = op.kind === "speech" ? "配音" : op.kind === "music" ? "音乐" : op.kind === "image" ? "图片" : op.kind === "video" ? "视频片段"
      : op.kind === "render" && op.parameters.assembly === "code_project"
        ? { image: "图片", image_set: "套图", audio: "音频", video: "合成视频" }[op.parameters.expectedMediaKind]
      : op.kind === "render" && op.parameters.assembly === "audio_podcast" ? "播客音频"
      : "合成视频";
    const candidatePlan = "scope" in snapshot.spec ? isSingleShotCandidatePlan(snapshot.spec) : null;
    const peerIndex = snapshot.spec.operations.filter(item => item.kind === op.kind).findIndex(item => item.operationId === op.operationId) + 1;
    const title = candidatePlan && op.kind === "video"
      ? `${run.title} · 候选 ${peerIndex}`
      : final ? run.title : `${run.title} · ${kindLabel} ${peerIndex}`;
    const artifactKind = op.kind === "speech" || op.kind === "music" ? "audio" : op.kind === "image" ? "image" : op.kind === "video" ? "video"
      : op.kind === "render" && op.parameters.assembly === "code_project"
        ? (op.parameters.expectedMediaKind === "image_set" ? "image" : op.parameters.expectedMediaKind)
      : op.kind === "render" && op.parameters.assembly === "audio_podcast" ? "audio"
      : "video";
    let content: MediaContent | ImageSetContent;
    if (op.kind === "render" && op.parameters.assembly === "code_project" && op.parameters.expectedMediaKind === "image_set") {
      const codeSetParams = op.parameters;
      const cards = imageSetBlobs ?? [blob];
      const aggregated = aggregateSources(this.db, renderInputBlobIds(this.db, run.id, op));
      if (aggregated.length > 0) {
        for (const cardBlob of cards) {
          recordBlobSources(this.db, cardBlob.id, aggregated);
        }
      }
      content = {
        format: "image_set",
        ...(codeSetParams.aspectRatio ? { aspectRatio: codeSetParams.aspectRatio } : {}),
        items: cards.map((cardBlob, idx): ImageSetItem => {
          const caption = codeSetParams.captions?.[idx];
          return {
            itemId: `card-${idx + 1}`,
            blobId: cardBlob.id,
            mimeType: cardBlob.mime_type as ImageMime,
            width: codeSetParams.width,
            height: codeSetParams.height,
            ...(typeof caption === "string" ? { caption } : {}),
          };
        }) as [ImageSetItem, ...ImageSetItem[]],
      };
    } else {
      const mediaContent: MediaContent = {
        format: "media",
        blobId: blob.id,
        mimeType: blob.mime_type as MediaContent["mimeType"],
        durationMs: blob.duration_ms,
      };
      if (op.kind === "speech" && op.model.providerId === "edge-tts") {
        const matchedAttempt = [...attemptsFor(this.db, run.id)].reverse().find(item => item.operation_id === op.operationId);
        const dub = matchedAttempt ? parseEdgeAttemptDub(attemptOutput(this.db, matchedAttempt.id)?.detail) : null;
        if (dub) mediaContent.dub = dub;
      }
      if (op.kind === "render") {
        if ((op.parameters.assembly === "mixed_concat" || op.parameters.assembly === "timed_narrated_concat") && op.parameters.subtitles) {
          mediaContent.subtitles = op.parameters.subtitles;
        }
        const licensedMusicSources = op.parameters.assembly === "mixed_concat"
          && isAudibleMixedMusic(op.parameters.music)
          && op.musicSource
          ? [op.musicSource]
          : [];
        const provenance = recordBlobSources(this.db, blob.id, mergeSources([
          aggregateSources(this.db, renderInputBlobIds(this.db, run.id, op)),
          licensedMusicSources,
        ]));
        if (provenance.length > 0) mediaContent.sources = provenance;
      }
      content = mediaContent;
    }
    // 新写入只用新组模型 binding（§4.3）：本地运行按操作冻结目标；付费成片按受理冻结目标，
    // 首个成片（受理时还没有视频事项）按实际落位目标登记来源。旧固定阶段形状不再写。
    // 付费非成片输出保留无绑定修订。
    const localOperation = snapshot.kind === "local" ? JSON.parse(operation.spec_json) as LocalRenderOperation : null;
    const finalVideoDraft = final && (
      op.kind === "video"
      || (op.kind === "render"
        && op.parameters.assembly !== "audio_podcast"
        && (op.parameters.assembly !== "code_project" || op.parameters.expectedMediaKind === "video"))
    );
    // 本操作自己的工程在前，继承工程在后；projectRevision 仍只表示本操作执行的工程（§11.7 来源3）。
    const projectFields: Pick<CreationBinding, "projectRevision" | "projectRevisions"> =
      op.kind === "render" && op.parameters.assembly === "code_project"
        ? { projectRevision: op.parameters.projectRevision, projectRevisions: sources.projectRevisions }
        : sources.projectRevisions.length ? { projectRevisions: sources.projectRevisions } : {};
    let binding: CreationBinding | null = null;
    let videoTarget: FrozenReviewTarget | null = null;
    if (localOperation) {
      binding = {
        workId: run.work_id, groupId: localOperation.target.groupId, itemId: localOperation.target.itemId,
        inputSources: sources.inputSources, reviewInputs, purpose, runId: run.id,
        ...projectFields,
      };
    } else if (finalVideoDraft) {
      // 实际视频初稿只在文件落盘后登记；文本回复不能推进视频状态。
      // 旧付费快照的方案来源读本次已受理提案的固定持久关系（§10.1），不读 work 当前指针；
      // 新组模型提案的受理依据已随快照冻结（reviewInputs），没有方案关系可读。
      if (!("type" in snapshot.spec)) {
        const planDraft = proposalPlanSource(this.db, run.owner_id, run.conversation_id, run.proposal_id!);
        if (!planDraft) {
          // 旧受理门保证视频提案必有方案关系；到这里说明关系事实缺失：保留文件与费用事实，
          // 不创建无绑定成片、不把 run 标成功（observe 按既有失败语义登记）。
          throw new AgentError("CAPABILITY_UNAVAILABLE", "成片发布缺少方案关联事实，已保留输出文件待核对；不登记为视频初稿。");
        }
      }
      videoTarget = run.frozen_target_json ? JSON.parse(run.frozen_target_json) as FrozenReviewTarget : null;
    }
    const work = localOperation || finalVideoDraft
      ? this.db.prepare("SELECT * FROM works WHERE id = ?").get(run.work_id) as WorkRow | undefined
      : undefined;
    const item = localOperation && work?.owner_id === run.owner_id && work.conversation_id === run.conversation_id
      ? parseCreationState(work).groups.find(group => group.id === localOperation.target.groupId)
        ?.items.find(candidate => candidate.id === localOperation.target.itemId)
      : undefined;
    const draft = item?.draft?.kind === "artifact_revision" ? item.draft : null;
    // 草稿仍是受理基准即可落位；续版还要求原产物归属、类型和 head 都与基准一致。
    const canLand = !!localOperation && !!item && (draft?.revisionId ?? null) === localOperation.target.baseRevisionId;
    const artifact = canLand && draft ? getArtifactRow(this.db, run.owner_id, draft.artifactId) : undefined;
    const base = artifact && draft && artifact.conversation_id === run.conversation_id
      && artifact.work_id === run.work_id && artifact.kind === artifactKind && artifact.head_revision_id === draft.revisionId
      ? getRevisionRow(this.db, artifact.id, draft.revisionId) : undefined;
    const continued = op.kind === "render" && artifact && draft && base && base.digest === draft.digest
      ? insertRevision(this.db, now, artifact, base.id, { title, kind: artifactKind, content }, null, "production_output", binding, run.id)
      : null;
    const artifactId = continued?.artifact_id ?? newAgentId("art");
    const revisionId = continued?.id ?? newAgentId("rev");
    const source: ContentSource = { kind: "artifact_revision", artifactId, revisionId, digest: continued?.digest ?? digestOf(content) };
    if (work && localOperation && canLand) {
      setReviewItemDraft(this.db, now, work, localOperation.target, source);
    } else if (work && videoTarget) {
      setVideoOutput(this.db, now, work, source, videoTarget);
      // 归属记录受理冻结的身份：即使未落位，run 产出仍指向原目标可查。
      binding = { workId: run.work_id, groupId: videoTarget.groupId, itemId: videoTarget.itemId,
        inputSources: sources.inputSources, reviewInputs, purpose, runId: run.id, ...projectFields };
    }
    if (!continued) {
      this.db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)")
        .run(artifactId, run.conversation_id, run.owner_id, title, artifactKind, run.work_id, revisionId, maxArtifactSeq(this.db, run.conversation_id) + 1, now, now);
      this.db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,?,'production_output',?,?,?,?)")
        .run(revisionId, artifactId, run.id, source.digest, canonicalJson(content), binding ? canonicalJson(binding) : null, now);
      if (content.format === "image_set") {
        const linkStmt = this.db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)");
        for (const card of content.items) {
          linkStmt.run(revisionId, card.blobId);
        }
      } else {
        this.db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revisionId, blob.id);
      }
    }
    this.db.prepare("UPDATE production_operations SET output_blob_id=?,output_revision_id=? WHERE run_id=? AND id=?").run(blob.id, revisionId, run.id, op.operationId);
    insertEvent(this.db, now, { ownerId: run.owner_id, conversationId: run.conversation_id, kind: "artifact.delivered", entityId: artifactId, entityVersion: continued?.revision_number ?? 1, notification: "new_output" });
    if (op.kind === "render" && op.parameters.assembly === "audio_podcast" && content.format === "media" && blob.duration_ms) {
      const matchedAttempt = [...attemptsFor(this.db, run.id)].reverse().find(item => item.operation_id === op.operationId);
      const podcastReceipt = matchedAttempt ? parseAudioPodcastReceipt(attemptOutput(this.db, matchedAttempt.id)?.detail) : null;
      if (podcastReceipt) {
        const realWork = snapshot.spec.workId ? (getWorkRow(this.db, run.owner_id, snapshot.spec.workId) ?? null) : null;
        const autoRequestId = "requestSource" in snapshot.spec ? snapshot.spec.requestSource.requestId : (run.source_request_id ?? run.id);
        // 1) 若分段输入含 TTS 词边界或已有字幕，按每段真实起始偏移零漂移平移合并为整集多人字幕轨并挂载到音频修订
        const mergedCues: SubtitleCue[] = [];
        let lastEndMs = 0;
        for (const segTiming of podcastReceipt.segments) {
          const inputRef = op.inputs[segTiming.inputSlot];
          let segRevRow: ReturnType<typeof getRevisionRow> | undefined;
          if (inputRef?.kind === "artifact_revision") {
            segRevRow = getRevisionRow(this.db, inputRef.artifactId, inputRef.revisionId);
          } else if (inputRef?.kind === "operation_output") {
            segRevRow = operationOutputRevision(this.db, run.id, inputRef.producerOperationId);
          }
          if (!segRevRow) continue;
          const segContent = JSON.parse(segRevRow.content_json) as MediaContent;
          if (segContent.format !== "media" || !segContent.dub?.boundaries?.length) continue;
          const srcEndLimit = segTiming.sourceStartMs + segTiming.durationMs;
          const clippedWords = segContent.dub.boundaries
            .filter(w => w.durationMs > 0 && w.offsetMs >= segTiming.sourceStartMs && w.offsetMs < srcEndLimit)
            .map(w => ({
              ...w,
              offsetMs: Math.max(0, w.offsetMs - segTiming.sourceStartMs),
              durationMs: Math.min(w.durationMs, srcEndLimit - w.offsetMs),
            }));
          if (clippedWords.length === 0) continue;
          const localCues = speechCues({ words: clippedWords, starts: [], ends: [] }, segTiming.durationMs);
          for (const localCue of localCues) {
            const shiftedStart = Math.max(lastEndMs, segTiming.timelineStartMs + localCue.startMs);
            const shiftedEnd = Math.min(blob.duration_ms, segTiming.timelineStartMs + localCue.endMs);
            if (shiftedEnd <= shiftedStart) continue;
            mergedCues.push({
              id: `pod-cue-${mergedCues.length + 1}`,
              startMs: shiftedStart,
              endMs: shiftedEnd,
              text: localCue.text,
              ...(segTiming.speaker ? { speaker: segTiming.speaker } : localCue.speaker ? { speaker: localCue.speaker } : {}),
            });
            lastEndMs = shiftedEnd;
          }
        }
        let finalAudioDigest = source.digest;
        if (mergedCues.length > 0) {
          const sourceRef = { artifactId, revisionId };
          const podcastSubtitleTrack: SubtitleTrack = {
            format: "subtitles",
            source: sourceRef,
            alignment: "tts_word",
            stylePreset: "clean_bottom",
            cues: mergedCues as SubtitleCues,
          };
          const subReceipt = registerSubtitle(
            this.db,
            now,
            { ownerId: run.owner_id, conversationId: run.conversation_id },
            realWork,
            sourceRef,
            podcastSubtitleTrack,
            autoRequestId,
            run.id,
          );
          const updatedContent: MediaContent = {
            ...content,
            subtitles: { track: subReceipt.artifact, mode: "soft" },
          };
          const updatedDigest = digestOf(updatedContent);
          finalAudioDigest = updatedDigest;
          this.db.prepare("UPDATE artifact_revisions SET digest = ?, content_json = ? WHERE id = ?")
            .run(updatedDigest, canonicalJson(updatedContent), revisionId);
          // 同步刷新刚登记的播客字幕修订 creation_binding_json 中对应音频来源的 digest，防止后续 resolveContentSource 摘要失配。
          const subRevRow = getRevisionRow(this.db, subReceipt.artifact.artifactId, subReceipt.artifact.revisionId);
          if (subRevRow?.creation_binding_json) {
            const subBinding = JSON.parse(subRevRow.creation_binding_json) as CreationBinding;
            if (Array.isArray(subBinding.inputSources)) {
              let subBindingChanged = false;
              const nextSubSources = subBinding.inputSources.map(src => {
                if (
                  src.kind === "artifact_revision"
                  && src.artifactId === artifactId
                  && src.revisionId === revisionId
                  && src.digest !== updatedDigest
                ) {
                  subBindingChanged = true;
                  return { ...src, digest: updatedDigest };
                }
                return src;
              });
              if (subBindingChanged) {
                this.db.prepare("UPDATE artifact_revisions SET creation_binding_json = ? WHERE id = ?")
                  .run(canonicalJson({ ...subBinding, inputSources: nextSubSources }), subRevRow.id);
              }
            }
          }
          if (work && localOperation && canLand) {
            const refreshedWork = getWorkRow(this.db, run.owner_id, work.id);
            if (refreshedWork) {
              setReviewItemDraft(this.db, now, refreshedWork, localOperation.target, {
                kind: "artifact_revision",
                artifactId,
                revisionId,
                digest: updatedDigest,
              });
            }
          }
        }
        // 2) 若含章节标题，自动落盘配套零漂移 01:23 Shownotes 文稿产物修订（kind="script"）
        if (podcastReceipt.chapters.length > 0 && podcastReceipt.shownotes.markdown.trim().length > 0) {
          const notesTitle = `Shownotes · ${title}`.slice(0, 120);
          const notesArtId = newAgentId("art");
          this.db.prepare(
            "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'script',?,NULL,0,?,?,?)",
          ).run(
            notesArtId,
            run.conversation_id,
            run.owner_id,
            notesTitle,
            run.work_id,
            maxArtifactSeq(this.db, run.conversation_id) + 1,
            now,
            now,
          );
          const notesArtRow = getArtifactRow(this.db, run.owner_id, notesArtId)!;
          // 严禁复制原音频的 groupId / itemId，防止后续修订 Shownotes 隐式覆盖原音频审阅项草稿槽位。
          const notesBinding: AuxiliaryCreationBinding | null = binding
            ? {
                workId: binding.workId,
                runId: run.id,
                purpose: binding.purpose,
                inputSources: [{ kind: "artifact_revision", artifactId, revisionId, digest: finalAudioDigest }],
              }
            : null;
          const notesRev = insertRevision(
            this.db,
            now,
            notesArtRow,
            null,
            {
              title: notesTitle,
              kind: "script",
              content: { format: "markdown", text: podcastReceipt.shownotes.markdown },
            },
            autoRequestId,
            "tool_auxiliary",
            notesBinding,
            run.id,
          );
          insertEvent(this.db, now, {
            ownerId: run.owner_id,
            conversationId: run.conversation_id,
            kind: "artifact.delivered",
            entityId: notesArtId,
            entityVersion: notesRev.revision_number,
            notification: "new_output",
          });
        }
      }
    }
    if (op.kind === "speech" && content.format === "media" && content.dub && content.dub.boundaries.length > 0 && blob.duration_ms) {
      const realWork = snapshot.spec.workId ? (getWorkRow(this.db, run.owner_id, snapshot.spec.workId) ?? null) : null;
      const sourceRef = { artifactId, revisionId };
      // 自动字幕与运行关联的非空追溯 ID：升版机器字幕时区分用户手改（baseRevisionId !== null && requestId === null）。
      const autoSubtitleRequestId = "requestSource" in snapshot.spec ? snapshot.spec.requestSource.requestId : (run.source_request_id ?? run.id);
      const subtitleTrack: SubtitleTrack = {
        format: "subtitles",
        source: sourceRef,
        alignment: "tts_word",
        stylePreset: "clean_bottom",
        cues: speechCues(
          { words: content.dub.boundaries, starts: [], ends: [] },
          blob.duration_ms,
          reviewedNarration(this.db, realWork, content.dub.text),
        ),
      };
      if (final && !binding && realWork && realWork.conversation_id === run.conversation_id && realWork.id === run.work_id) {
        registerTtsVoiceAndSubtitle(
          this.db,
          now,
          { ownerId: run.owner_id, conversationId: run.conversation_id },
          {
            work: realWork,
            voice: { artifactId, revisionId, digest: source.digest, title },
            track: subtitleTrack,
            requestId: autoSubtitleRequestId,
            runId: run.id,
            inputSources: sources.inputSources,
            reviewInputs,
            purpose,
            projectFields,
          },
        );
      } else {
        registerSubtitle(
          this.db,
          now,
          { ownerId: run.owner_id, conversationId: run.conversation_id },
          realWork,
          sourceRef,
          subtitleTrack,
          autoSubtitleRequestId,
          run.id,
        );
      }
    }
  }
  // unknown 的用户说明按事实来源区分：本地无退出证据、供应商无任务身份，或仍在正常查询原任务。
  private unknownIssueMessage(runId: string, ops: OperationRow[], attempts: AttemptRow[]): string {
    const specOf = new Map(ops.map(op => [op.id, JSON.parse(op.spec_json) as OperationSpec]));
    for (const attempt of attempts) {
      if (attempt.state !== "unknown") continue;
      const row = this.db.prepare("SELECT observation_json FROM ledger_observations WHERE attempt_id=? AND applied=1 ORDER BY id DESC LIMIT 1")
        .get(attempt.id) as { observation_json: string } | undefined;
      const message = row ? (JSON.parse(row.observation_json) as ExecutionObservation).message : null;
      if (message) return message;
      const spec = specOf.get(attempt.operation_id);
      if (spec?.kind === "render") {
        if (!this.db.prepare("SELECT 1 FROM production_attempt_outputs WHERE attempt_id=?").get(attempt.id)) {
          return "本地渲染尚未取得退出证据，保留本地执行占用；不会重新渲染或重新提交。";
        }
      } else if (!attempt.provider_task_id && this.requiresProviderTaskId(spec)) {
        return "缺少供应商任务身份，无法向供应商查询；结果与实际费用未取得；不会重新提交。";
      }
    }
    return "结果尚未核实，正在查询原任务；不会重复提交。";
  }

  // 失败说明保留供应商/本地的具体原因，不被统一的“制作未完成”吞掉；仅在实际存在已发布产物时声明保留。
  private failureIssueMessage(runId: string, ops: OperationRow[], attempts: AttemptRow[]): string {
    const failedOp = ops.find(o => o.state === "failed" || o.state === "cancelled");
    const failedAttempt = failedOp && attempts.find(a => a.operation_id === failedOp.id && (a.state === "failed" || a.state === "cancelled"));
    const row = failedAttempt ? this.db.prepare("SELECT observation_json FROM ledger_observations WHERE attempt_id=? ORDER BY id DESC LIMIT 1").get(failedAttempt.id) as { observation_json: string } | undefined : undefined;
    const detail = row ? (JSON.parse(row.observation_json) as ExecutionObservation).message : null;
    // 本地执行已保留有界输出尾部，不能再取开头1000字丢掉真正报错；供应商说明沿用原上限。
    const limit = failedOp && (JSON.parse(failedOp.spec_json) as OperationSpec).kind === "render" ? 9000 : 1000;
    const hasPublishedOutput = ops.some(o => o.state === "succeeded" && o.output_revision_id !== null)
      && Boolean(this.db.prepare("SELECT 1 FROM artifact_revisions WHERE run_id=? LIMIT 1").get(runId));
    const suffix = hasPublishedOutput ? "本次制作未完成，已保留产生的内容。" : "本次制作未完成。";
    return [detail?.slice(0, limit), suffix].filter(Boolean).join(" ");
  }

  private fail(runId: string, code: NonNullable<Run["issue"]>["code"], message: string): void {
    const previous = toRun(this.db, runRow(this.db, runId));
    this.db.prepare("UPDATE production_runs SET state='failed',issue_json=? WHERE id=?").run(canonicalJson({ code, message }), runId);
    this.refresh(runId, previous);
  }
  private refresh(runId: string, prior?: Run, submittedConsumed = false, submittingAttemptId?: string, unknownMessageOverride?: string): void {
    let run = runRow(this.db, runId);
    const before = prior ?? toRun(this.db, run);
    if (run.state === "cancel_requested" || terminal(run.state)) {
      this.db.prepare("UPDATE production_attempts SET state='cancelled' WHERE run_id=? AND phase='prepared'").run(runId);
      this.db.prepare(`UPDATE production_operations SET state='cancelled' WHERE run_id=? AND state='pending'
        AND NOT EXISTS(SELECT 1 FROM production_attempts a WHERE a.run_id=production_operations.run_id AND a.operation_id=production_operations.id AND a.phase<>'prepared' AND a.state NOT IN ('succeeded','failed','cancelled'))`).run(runId);
    }
    const ops = operationsFor(this.db, runId), attempts = attemptsFor(this.db, runId);
    let state = run.state, issue = run.issue_json;
    if (!terminal(state)) {
      // 提交屏障保留 unknown 防止崩溃后重复执行；本次调用明确仍在等待时，界面显示制作中。
      // 重启恢复与真实 unknown 观测不带此 ID，继续按结果待核实处理。
      const unknown = attempts.some(a => a.state === "unknown" && a.id !== submittingAttemptId);
      // 取消收敛只等“还能产生新事实”的尝试：本地渲染进程要等停止信号与退出收据；
      // 无任务身份的 unknown（本端口体系查询不到更多证据，如 OpenAI 单次会话）不再永久阻塞。
      const specOf = new Map(ops.map(o => [o.id, JSON.parse(o.spec_json) as OperationSpec]));
      const renderOps = new Set(ops.filter(o => specOf.get(o.id)!.kind === "render").map(o => o.id));
      const resolvable = (a: AttemptRow): boolean => {
        if (renderOps.has(a.operation_id) || a.provider_task_id !== null) return true;
        const spec = specOf.get(a.operation_id)!;
        return !this.requiresProviderTaskId(spec) && (a.phase === "submit_started"
          || (this.canRecoverByAttemptId(spec) && !this.recoveryExhausted(a.id)));
      };
      const inFlight = attempts.some(a => !terminal(a.state) && a.phase !== "prepared" && resolvable(a));
      const unresolvedUnknown = attempts.some(a => a.state === "unknown" && a.phase !== "prepared" && !resolvable(a));
      const hasFailedOp = ops.some(o => o.state === "failed" || o.state === "cancelled");
      if (hasFailedOp && run.state !== "cancel_requested") {
        // 任一镜失败即撤销尚未提交的 prepared 尝试，确保未发镜全部停发。
        this.db.prepare("UPDATE production_attempts SET state='cancelled' WHERE run_id=? AND phase='prepared' AND state='prepared'").run(runId);
      }
      if (run.state === "cancel_requested") {
        if (submittedConsumed && !inFlight) {
          state = ops.every(o => o.state === "succeeded") ? "succeeded" : "cancelled";
          issue = null;
          // 收敛为已停止时仍有无法核实的尝试：如实保留“结果未确认、实际费用未取得”，
          // 不声称供应商已取消或免费；本通道已无再查询的渠道，保留事实待对账。
          if (state === "cancelled" && unresolvedUnknown) {
            issue = canonicalJson({ code: "CANCEL_UNSUPPORTED", message: "用户已停止后续步骤；已提交尝试的结果与实际费用未确认，保留事实待对账。" });
          }
        }
      } else if (unknown) {
        state = "unknown";
        issue = canonicalJson({ code: "PROVIDER_UNKNOWN", message: unknownMessageOverride ?? this.unknownIssueMessage(runId, ops, attempts) });
      } else if (hasFailedOp) {
        const existingCode = issue ? (JSON.parse(issue) as { code?: string }).code : undefined;
        const preserveExistingIssue = existingCode === "INPUT_UNAVAILABLE" || existingCode === "BUDGET_EXHAUSTED";
        if (!preserveExistingIssue) {
          issue = canonicalJson({ code: "PROVIDER_FAILED", message: this.failureIssueMessage(runId, ops, attempts) });
        }
        // 已有操作失败但仍有已提交在途尝试（有限交错中的另一镜）：继续收敛已发镜，收敛后再结失败终态。
        state = inFlight ? "running" : "failed";
      } else if (ops.every(o => o.state === "succeeded")) { state = "succeeded"; issue = null; }
      else { state = attempts.length ? "running" : "queued"; if (issue && JSON.parse(issue).code === "PROVIDER_UNKNOWN") issue = null; }
    }
    this.db.prepare("UPDATE production_runs SET state=?,issue_json=? WHERE id=?").run(state, issue, runId);
    if (terminal(state)) {
      this.db.prepare("DELETE FROM production_input_locks WHERE run_id=?").run(runId);
      this.db.prepare("UPDATE production_operations SET state='cancelled' WHERE run_id=? AND state='pending'").run(runId);
      for (const a of attempts) this.lastAttemptTouch.delete(a.id);
    }
    run = runRow(this.db, runId);
    const after = toRun(this.db, run);
    if (canonicalJson(after) === canonicalJson(before)) return;
    this.db.prepare("UPDATE production_runs SET revision=revision+1,updated_at=? WHERE id=?").run(this.clock(), runId);
    insertEvent(this.db, this.clock(), { ownerId: run.owner_id, conversationId: run.conversation_id, kind: "run.changed", entityId: runId, entityVersion: run.revision + 1 });
    if (terminal(state) && !terminal(before.state)) {
      // 费用说明按真实查询渠道区分（R2）：仍有会继续查询的账务未核尝试才说“正在核对”，
      // 没有渠道时如实说“实际费用未取得”，不把无从核对的待对账说成进行中的核对。
      // 本地免费运行没有付费快照与账务，不谈费用。
      const specByOpId = new Map(ops.map(op => [op.id, JSON.parse(op.spec_json) as OperationSpec]));
      const feeNote = run.proposal_id === null || finances(this.db, run).state !== "pending_reconciliation" ? ""
        : attempts.some(a => this.billingQueryAlive(a, specByOpId.get(a.operation_id))) ? "费用仍在核对。" : "实际费用未取得。";
      const qcNote = state === "succeeded" ? formatFinishingQcWarningNotice(this.db, attempts, specByOpId) : "";
      const willAutoContinue = state === "succeeded" && hasWaitingContinuationForRun(this.db, runId);
      if (state === "succeeded") {
        syncReferenceSampleOnRunSucceeded(
          this.db,
          this.clock(),
          { ownerId: run.owner_id, conversationId: run.conversation_id, workId: run.work_id },
          run.proposal_id,
          run.id,
        );
      }
      if (willAutoContinue) {
        insertMessage(this.db, this.clock(), {
          id: newAgentId("msg"), ownerId: run.owner_id, conversationId: run.conversation_id, requestId: null,
          role: "system_notice", kind: "notice", state: "completed",
          text: `“${run.title}”原片已完成。${feeNote}${qcNote}将自动本地剪成成片（不再重新生成素材，本地剪辑免费，对话模型调用按正常计费）。`,
          target: null, createdSeq: nextSeq(this.db, "messages", run.conversation_id), references: { ...emptyReferences(), runIds: [runId], artifacts: after.outputRevisions },
        });
        const enqueued = enqueueContinuationOnRunTerminal(this.db, this.clock(), run, after.outputRevisions);
        if (enqueued) this.pendingContinuationWakeups.add(enqueued.conversationId);
      } else {
        const memoryGuardReceipt = state === "failed" ? findRunFfmpegMemoryGuardReceipt(this.db, run.id) : null;
        const enqueued = enqueueContinuationOnRunTerminal(this.db, this.clock(), run, after.outputRevisions);
        const deliveryQcOutcome = enqueued
          ? { enqueued: null }
          : enqueueDeliveryQcOnRunTerminal(this.db, this.clock(), run, after.outputRevisions);
        if (memoryGuardReceipt) {
          cancelContinuationsOnFfmpegMemoryGuard(this.db, this.clock(), run);
        }
        const finalEnqueued = enqueued ?? deliveryQcOutcome.enqueued;
        if (finalEnqueued) this.pendingContinuationWakeups.add(finalEnqueued.conversationId);
        // 若交付前 QC 已入队复查请求（enqueueQcTurnRequest 已写入带 run/artifact 引用的 system_notice），避免重复刷屏；
        // 若复校通过/同因停止/受约束停止，写入明确披露；否则保持原有完成通知。
        if (!deliveryQcOutcome.enqueued && !deliveryQcOutcome.suppressCompletion) {
          const noticeText = deliveryQcOutcome.deliveryNotice
            ?? (memoryGuardReceipt
              ? `“${run.title}”未完成：${memoryGuardReceipt.userMessage}`
              : `“${run.title}”${state === "succeeded" ? "已完成" : state === "cancelled" ? "已停止" : "未完成"}。${feeNote}${qcNote}反馈保留，不会自动改稿或重做。`);
          insertMessage(this.db, this.clock(), {
            id: newAgentId("msg"), ownerId: run.owner_id, conversationId: run.conversation_id, requestId: null,
            role: "system_notice", kind: "notice", state: "completed",
            text: noticeText,
            target: null, createdSeq: nextSeq(this.db, "messages", run.conversation_id), references: { ...emptyReferences(), runIds: [runId], artifacts: after.outputRevisions },
          });
        }
      }
    }
  }
}

// §11.7 来源1：本操作的直接来源——artifact_revision 数据输入、operation_output 沿 producer 产物
// 既有 binding 继承（来源与工程）、code_project 工程修订 content.sourceRevisions（声明提供给工程的
// 资源，digest 读冻结行）。工程链含本操作自己的工程（在前）与继承工程，按 revisionId 去重；
// 不另做来源猜测器，历史产出没有 binding 就没有可继承的事实。
function operationSources(db: AgentDatabase, run: RunRow, op: OperationSpec): { inputSources: ContentSource[]; projectRevisions: RevisionRef[] } {
  const inputSources: ContentSource[] = [];
  const projectRevisions: RevisionRef[] = [];
  const seenSources = new Set<string>();
  const seenProjects = new Set<string>();
  const pushSource = (artifactId: string, revisionId: string, digest: string) => {
    const key = `${artifactId}:${revisionId}`;
    if (seenSources.has(key)) return;
    seenSources.add(key);
    inputSources.push({ kind: "artifact_revision", artifactId, revisionId, digest });
  };
  const pushProject = (ref: RevisionRef) => {
    if (seenProjects.has(ref.revisionId)) return;
    seenProjects.add(ref.revisionId);
    projectRevisions.push(ref);
  };
  const projectParameters = op.kind === "render" && op.parameters.assembly === "code_project" ? op.parameters : null;
  if(op.kind==="render" && (op.parameters.assembly==="mixed_concat" || op.parameters.assembly==="timed_narrated_concat") && op.parameters.subtitles){
    const ref=op.parameters.subtitles.track, revision=getRevisionRow(db,ref.artifactId,ref.revisionId)!;
    pushSource(ref.artifactId,ref.revisionId,revision.digest);
  }
  if (projectParameters) pushProject(projectParameters.projectRevision);
  for (const input of op.inputs) {
    if (input.kind === "artifact_revision") {
      pushSource(input.artifactId, input.revisionId, input.digest);
    } else if (input.kind === "project_revision") {
      pushProject(input.projectRevision);
    } else if (input.kind === "operation_output") {
      const producer = operationOutputRevision(db, run.id, input.producerOperationId);
      const producerBinding = producer?.creation_binding_json ? JSON.parse(producer.creation_binding_json) as CreationBinding : null;
      if (!producerBinding) continue;
      for (const source of producerBinding.inputSources) {
        if (source.kind === "artifact_revision") pushSource(source.artifactId, source.revisionId, source.digest);
      }
      if (producerBinding.projectRevision) pushProject(producerBinding.projectRevision);
      for (const ref of producerBinding.projectRevisions ?? []) pushProject(ref);
    }
  }
  if (projectParameters) {
    const projectRevision = getRevisionRow(db, projectParameters.projectRevision.artifactId, projectParameters.projectRevision.revisionId);
    const content = projectRevision ? JSON.parse(projectRevision.content_json) as { sourceRevisions?: RevisionRef[] } : null;
    for (const ref of content?.sourceRevisions ?? []) {
      // 封存时已验证来源修订存在且修订不可变；digest 读冻结行，缺行说明完整性破坏，如实失败。
      const sourceRevision = getRevisionRow(db, ref.artifactId, ref.revisionId);
      if (!sourceRevision) throw new AgentError("CAPABILITY_UNAVAILABLE", "冻结内容不可用。");
      pushSource(ref.artifactId, ref.revisionId, sourceRevision.digest);
    }
  }
  if (inputSources.length > 64 || projectRevisions.length > 64) {
    throw new AgentError("INVALID_INPUT", "本操作来源链超过 64 项，请减少本次使用的素材或工程。");
  }
  return { inputSources, projectRevisions };
}

function formatFinishingQcWarningNotice(
  db: AgentDatabase,
  attempts: readonly AttemptRow[],
  specByOpId: ReadonlyMap<string, OperationSpec>,
): string {
  const seen = new Set<string>();
  const collected: string[] = [];
  for (const attempt of attempts) {
    if (attempt.state !== "succeeded") continue;
    const op = specByOpId.get(attempt.operation_id);
    if (!op || op.kind !== "render") continue;
    const receipt = parseFinishingQcReceipt(attemptOutput(db, attempt.id)?.detail);
    if (!receipt || receipt.warnings.length === 0) continue;
    for (const raw of receipt.warnings) {
      const normalized = raw.replace(/\s+/g, " ").trim().replace(/[。；;]+$/u, "");
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      collected.push(normalized.length > 80 ? `${normalized.slice(0, 79)}…` : normalized);
    }
  }
  if (collected.length === 0) return "";
  const shown = collected.slice(0, 4);
  const more = collected.length > shown.length ? `等 ${collected.length} 项提醒` : "";
  const body = `${shown.join("；")}${more}`;
  const bounded = body.length > 260 ? `${body.slice(0, 259)}…` : body;
  return `终剪检查提示：${bounded}。`;
}

function isAudibleMixedMusic(
  music: Extract<Extract<OperationSpec, { kind: "render" }>["parameters"], { assembly: "mixed_concat" }>["music"],
): boolean {
  if (!music || music.gain <= 0) return false;
  if (music.windows !== undefined) {
    return music.windows.some(window => window.durationMs > 0);
  }
  return music.playDurationMs > 0 && music.sourceDurationMs > 0;
}

function renderInputBlobIds(db: AgentDatabase, runId: string, op: OperationSpec): string[] {
  const bySlot: (string | undefined)[] = [];
  for (const [slot, input] of op.inputs.entries()) {
    if (input.kind === "blob") {
      bySlot[slot] = input.blobId;
    } else if (input.kind === "artifact_revision") {
      const row = db.prepare("SELECT content_json FROM artifact_revisions WHERE artifact_id=? AND id=?")
        .get(input.artifactId, input.revisionId) as { content_json: string } | undefined;
      const parsed = row ? JSON.parse(row.content_json) as { format?: string; blobId?: string } : undefined;
      if (parsed?.format === "media" && parsed.blobId) bySlot[slot] = parsed.blobId;
    } else if (input.kind === "operation_output") {
      const row = db.prepare("SELECT output_blob_id FROM production_operations WHERE run_id=? AND id=?")
        .get(runId, input.producerOperationId) as { output_blob_id: string | null };
      bySlot[slot] = row.output_blob_id ?? undefined;
    }
  }
  const dedupeSlots = (slots: readonly (number | undefined)[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const slot of slots) {
      if (slot === undefined) continue;
      const blobId = bySlot[slot];
      if (!blobId || seen.has(blobId)) continue;
      seen.add(blobId);
      out.push(blobId);
    }
    return out;
  };
  if (op.kind === "render" && op.parameters.assembly === "mixed_concat") {
    const parameters = op.parameters;
    const slots: number[] = [];
    for (const segment of parameters.segments) {
      if (segment.durationMs <= 0) continue;
      if (segment.kind === "video" && segment.pictureSource && segment.pictureSource.inputSlot !== segment.inputSlot) {
        // 画面已被 pictureSource 替换：始终纳入可见的替换画面源；
        // 原 segment.inputSlot 仅在原声实际可听（originalGain > 0）时保留，静音或无声替换则排除。
        slots.push(segment.pictureSource.inputSlot);
        if ((segment.originalGain ?? 1) > 0) {
          slots.push(segment.inputSlot);
        }
      } else {
        slots.push(segment.inputSlot);
      }
    }
    if (parameters.narration && parameters.narration.gain > 0) {
      slots.push(parameters.narration.inputSlot);
    }
    // 独立音乐仅在实际可听时纳入；获许可曲目（op.musicSource 存在）由 publish() 外层保留平台署名，
    // 非候选音频（如用户上传 daybreak.wav / 本地音频）在此按输入 blob 聚合来源。
    if (isAudibleMixedMusic(parameters.music) && !op.musicSource) {
      slots.push(parameters.music!.inputSlot);
    }
    return dedupeSlots(slots);
  }
  if (op.kind === "render" && op.parameters.assembly === "audio_podcast") {
    const slots: number[] = op.parameters.segments.map(seg => seg.inputSlot);
    if (op.parameters.music && (op.parameters.music.gain ?? 0.18) > 0 && !op.musicSource) {
      slots.push(op.parameters.music.inputSlot);
    }
    return dedupeSlots(slots);
  }
  if (op.kind === "render" && op.parameters.assembly === "narrated_concat") {
    return dedupeSlots([...op.parameters.videoInputSlots, op.parameters.narrationInputSlot]);
  }
  if (op.kind === "render" && op.parameters.assembly === "timed_narrated_concat") {
    return dedupeSlots([
      ...op.parameters.segments.filter(segment => segment.durationMs > 0).map(segment => segment.inputSlot),
      op.parameters.narrationInputSlot,
    ]);
  }
  return [...new Set(bySlot.filter(Boolean) as string[])];
}
