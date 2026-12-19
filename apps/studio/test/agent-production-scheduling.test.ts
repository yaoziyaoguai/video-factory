import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import {
  attemptsFor,
  heldLocalAttemptRuns,
  recordAttemptOutput,
  runRow,
} from "../src/server/agent/production-store.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type {
  ExecutionInput,
  ExecutionObservation,
  LocalCreationSpec,
  LocalRenderOperation,
  ModelBinding,
  OperationSpec,
  ProductionSpec,
  RecoveryQuery,
} from "../src/shared/agent/generated/contracts.js";
import type { MediaExecutionPort } from "../src/shared/agent/ports.js";

const OWNER = "owner-sched";
const CONV = "conv-sched";
const VIDEO_MODEL: ModelBinding = OFFLINE_QUOTE_CATALOG["video:faux-video"].binding;
const FLOW_VIDEO_MODEL: ModelBinding = {
  providerId: "flow-browser",
  modelId: "omni-flash-1.2",
  connectionId: "flow-conn-sched",
  configurationRevisionId: "cfg-flow-sched-1",
};

interface SeedEnv {
  dir: string;
  db: AgentDatabase;
  hub: EventHub;
  blobs: ProductionBlobs;
  clock: () => string;
  nowMs: () => number;
  advanceMs: (ms: number) => void;
  clipBlob: { id: string; digest: string };
  seedLocalRun: (opts: {
    id: string;
    seq: number;
    state?: "queued" | "running" | "unknown" | "cancel_requested";
    leaseUntil?: string | null;
    leaseOwner?: string | null;
    extraRenderOp?: boolean;
    attempt?: {
      id: string;
      phase: "prepared" | "submit_started" | "observed";
      state: "prepared" | "unknown" | "running" | "failed";
      hasReceipt?: boolean;
    };
  }) => { runId: string; workId: string; opId: string; secondOpId?: string; attemptId?: string };
  seedProviderRun: (opts: {
    id: string;
    seq: number;
    state?: "queued" | "running" | "unknown" | "cancel_requested" | "succeeded";
    model?: ModelBinding;
    leaseUntil?: string | null;
    leaseOwner?: string | null;
    withTrailingRender?: boolean;
    firstOpSucceeded?: boolean;
    attempt?: {
      id: string;
      phase: "prepared" | "submit_started" | "observed";
      state: "prepared" | "unknown" | "running" | "succeeded";
      providerTaskId?: string | null;
      billingFinal?: 0 | 1;
    };
  }) => { runId: string; workId: string; opId: string; renderOpId?: string; attemptId?: string };
  insertUnappliedObservation: (attemptId: string, obs: ExecutionObservation) => void;
  close: () => Promise<void>;
}

async function createSeedEnv(startIso = "2026-12-01T00:00:00.000Z"): Promise<SeedEnv> {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-sched-"));
  let currentMs = Date.parse(startIso);
  const clock = () => new Date(currentMs).toISOString();
  const db = openAgentDatabase(dir);
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, dir, clock);
  db.prepare(
    `INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at)
     VALUES(?,?,'调度测试',1,'pi-sched',?,?)`,
  ).run(CONV, OWNER, clock(), clock());
  const clipBlob = blobs.persist(OWNER, CONV, Buffer.from("fixture-mp4-bytes"), "video/mp4", 3000);

  const makeWork = (id: string) => {
    const workId = `work-${id}`;
    db.prepare(
      `INSERT INTO works(id,owner_id,conversation_id,title,creation_state_json,revision,created_at,updated_at)
       VALUES(?,?,?,?,?,1,?,?)`,
    ).run(workId, OWNER, CONV, `作品-${id}`, JSON.stringify({ groups: [] }), clock(), clock());
    return workId;
  };

  const makeRenderOp = (
    operationId: string,
    outputSlot: string,
    inputs: LocalRenderOperation["inputs"],
    groupId: string,
    itemId: string,
  ): LocalRenderOperation => ({
    operationId,
    outputSlot,
    kind: "render",
    model: null,
    inputs,
    parameters: {
      assembly: "ordered_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
    },
    target: { groupId, itemId, baseRevisionId: null },
  });

  const seedLocalRun: SeedEnv["seedLocalRun"] = opts => {
    const workId = makeWork(opts.id);
    const op1 = makeRenderOp(
      "op-render-1",
      "out-1",
      [{ kind: "blob", blobId: clipBlob.id, digest: clipBlob.digest }],
      "grp-video",
      "item-video",
    );
    const op2 = opts.extraRenderOp
      ? makeRenderOp(
          "op-render-2",
          "out-2",
          [{ kind: "operation_output", producerOperationId: op1.operationId, outputSlot: op1.outputSlot }],
          "grp-video",
          "item-video-2",
        )
      : null;
    const ops: [LocalRenderOperation, ...LocalRenderOperation[]] = op2 ? [op1, op2] : [op1];
    const snapshotSpec: LocalCreationSpec = {
      type: "local_creation",
      workId,
      title: `本地-${opts.id}`,
      requestSource: { requestId: `req-${opts.id}`, messageId: `msg-${opts.id}` },
      scope: "调度测试",
      inputSources: [],
      reviewInputs: [],
      purpose: "production",
      operations: ops,
      finalOutput: { operationId: ops.at(-1)!.operationId, outputSlot: ops.at(-1)!.outputSlot },
    };
    const snapshotId = `snap-${opts.id}`;
    const createdAt = clock();
    db.transaction(() => {
      db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
        .run(snapshotId, canonicalJson(snapshotSpec), digestOf(snapshotSpec), createdAt);
      db.prepare(
        `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,revision,created_seq,lease_owner,lease_until,created_at,updated_at)
         VALUES(?,?,?,?,?,NULL,?,?,?,1,?,?,?,?,?)`,
      ).run(
        opts.id,
        OWNER,
        CONV,
        workId,
        snapshotId,
        `req-${opts.id}`,
        snapshotSpec.title,
        opts.state ?? "queued",
        opts.seq,
        opts.leaseOwner ?? null,
        opts.leaseUntil ?? null,
        createdAt,
        createdAt,
      );
      for (const [index, op] of ops.entries()) {
        const opState = index === 0 && opts.attempt && opts.attempt.phase !== "prepared" ? "running" : "pending";
        const storedOp = { ...op, maxCreateAttempts: 1, quotePerAttempt: { currency: "CNY", amountMinor: 0 }, priceKind: "bounded" };
        db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES(?,?,?,?,NULL)")
          .run(opts.id, op.operationId, canonicalJson(storedOp), opState);
      }
      if (opts.attempt) {
        db.prepare(
          `INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,provider_task_id,reserve_minor,billing_final,billing_conflict)
           VALUES(?,?,?,1,?,?,?,NULL,0,1,0)`,
        ).run(opts.attempt.id, opts.id, op1.operationId, `reqid-${opts.attempt.id}`, opts.attempt.phase, opts.attempt.state);
        if (opts.attempt.hasReceipt) {
          recordAttemptOutput(db, createdAt, opts.attempt.id, {
            blobId: clipBlob.id,
            digest: clipBlob.digest,
            exitKind: "completed",
          });
        }
      }
    })();
    return {
      runId: opts.id,
      workId,
      opId: op1.operationId,
      ...(op2 ? { secondOpId: op2.operationId } : {}),
      ...(opts.attempt ? { attemptId: opts.attempt.id } : {}),
    };
  };

  const seedProviderRun: SeedEnv["seedProviderRun"] = opts => {
    const workId = makeWork(opts.id);
    const model = opts.model ?? VIDEO_MODEL;
    const videoOp: OperationSpec = {
      operationId: "op-video",
      outputSlot: "clip",
      kind: "video",
      model,
      inputs: [{ kind: "text", text: `镜头 ${opts.id}` }],
      maxCreateAttempts: 1,
      parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" },
      quotePerAttempt: { currency: "CNY", amountMinor: 1200 },
      priceKind: "bounded",
    };
    const renderOp: OperationSpec | null = opts.withTrailingRender
      ? {
          operationId: "op-render",
          outputSlot: "final",
          kind: "render",
          model: null,
          inputs: [{ kind: "operation_output", producerOperationId: videoOp.operationId, outputSlot: videoOp.outputSlot }],
          maxCreateAttempts: 1,
          parameters: { assembly: "ordered_concat", format: "mp4", width: 640, height: 360, fps: 24 },
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          priceKind: "bounded",
        }
      : null;
    const ops: [OperationSpec, ...OperationSpec[]] = renderOp ? [videoOp, renderOp] : [videoOp];
    const snapshotSpec: ProductionSpec = {
      type: "paid_production",
      workId,
      title: `供应商-${opts.id}`,
      requestSource: { requestId: `req-${opts.id}`, messageId: `msg-${opts.id}` },
      inputSources: [],
      reviewInputs: [],
      purpose: "production",
      scope: "调度测试",
      operations: ops,
      finalOutput: { operationId: ops.at(-1)!.operationId, outputSlot: ops.at(-1)!.outputSlot },
      maxSpend: { currency: "CNY", amountMinor: 2400 },
    };
    const proposalId = `prop-${opts.id}`;
    const snapshotId = `snap-${opts.id}`;
    const createdAt = clock();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at)
         VALUES(?,?,?,?,?,'accepted','测试报价',?,?,1,?,?,?)`,
      ).run(proposalId, CONV, OWNER, digestOf(snapshotSpec), canonicalJson(snapshotSpec), "2099-01-01T00:00:00.000Z", opts.id, opts.seq, createdAt, createdAt);
      db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
        .run(snapshotId, canonicalJson(snapshotSpec), digestOf(snapshotSpec), createdAt);
      db.prepare(
        `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,revision,created_seq,lease_owner,lease_until,created_at,updated_at)
         VALUES(?,?,?,?,?,?,NULL,?,?,1,?,?,?,?,?)`,
      ).run(
        opts.id,
        OWNER,
        CONV,
        workId,
        snapshotId,
        proposalId,
        snapshotSpec.title,
        opts.state ?? "queued",
        opts.seq,
        opts.leaseOwner ?? null,
        opts.leaseUntil ?? null,
        createdAt,
        createdAt,
      );
      const videoState = opts.firstOpSucceeded
        ? "succeeded"
        : opts.attempt && opts.attempt.phase !== "prepared"
          ? "running"
          : "pending";
      db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES(?,?,?,?,?)")
        .run(opts.id, videoOp.operationId, canonicalJson(videoOp), videoState, opts.firstOpSucceeded ? clipBlob.id : null);
      if (renderOp) {
        db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES(?,?,?,'pending',NULL)")
          .run(opts.id, renderOp.operationId, canonicalJson(renderOp));
      }
      if (opts.attempt) {
        db.prepare(
          `INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,provider_task_id,reserve_minor,billing_final,billing_conflict)
           VALUES(?,?,?,1,?,?,?,?,1200,?,0)`,
        ).run(
          opts.attempt.id,
          opts.id,
          videoOp.operationId,
          `reqid-${opts.attempt.id}`,
          opts.attempt.phase,
          opts.attempt.state,
          opts.attempt.providerTaskId ?? null,
          opts.attempt.billingFinal ?? 0,
        );
      }
    })();
    return {
      runId: opts.id,
      workId,
      opId: videoOp.operationId,
      ...(renderOp ? { renderOpId: renderOp.operationId } : {}),
      ...(opts.attempt ? { attemptId: opts.attempt.id } : {}),
    };
  };

  const insertUnappliedObservation = (attemptId: string, obs: ExecutionObservation) => {
    db.prepare("INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES(?,?,?,0)")
      .run(attemptId, digestOf(obs), canonicalJson(obs));
  };

  return {
    dir,
    db,
    hub,
    blobs,
    clock,
    nowMs: () => currentMs,
    advanceMs: ms => { currentMs += ms; },
    clipBlob: { id: clipBlob.id, digest: clipBlob.digest },
    seedLocalRun,
    seedProviderRun,
    insertUnappliedObservation,
    close: async () => {
      hub.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function settledBilling(evidenceId: string) {
  return {
    kind: "authoritative" as const,
    billingFactId: `bill-${evidenceId}`,
    sourceRevision: "1",
    netAmount: { currency: "CNY" as const, amountMinor: 1200 },
    final: true,
    evidenceId,
  };
}

it("B-调度：31/32/33 及多页（70 条）排队本地单与混合单不堵持有占用核对和队尾供应商单，供应商不重复执行", async () => {
  for (const queuedCount of [31, 32, 33, 70] as const) {
    const env = await createSeedEnv();
    try {
      const held = env.seedLocalRun({
        id: "past",
        seq: 1,
        state: "unknown",
        attempt: { id: "att-past", phase: "observed", state: "unknown" },
      });
      for (let i = 0; i < queuedCount; i++) {
        if (queuedCount === 70) {
          // 多页场景专门使用“首步 video 已完成、真实下一步是 render”的混合单，
          // 迫使通道预筛无法在 SQL 跳过，实证 keyset 分页能跨越多页 32 批找到队尾供应商单。
          env.seedProviderRun({
            id: `mix-${i}`,
            seq: i + 2,
            state: "running",
            withTrailingRender: true,
            firstOpSucceeded: true,
          });
        } else {
          env.seedLocalRun({ id: `q-${i}`, seq: i + 2, state: "queued" });
        }
      }
      const remote = env.seedProviderRun({ id: "remote", seq: queuedCount + 2, state: "queued" });

      const submits: string[] = [];
      const queries: string[] = [];
      const port: MediaExecutionPort = {
        reconcileTerminalBilling: false,
        queryRequiresProviderTaskId: true,
        async submit(input: ExecutionInput): Promise<ExecutionObservation> {
          submits.push(`${input.runId}:${input.operation.kind}`);
          if (input.operation.kind === "render") {
            throw new Error(`不应在持有占用未释放时启动本地渲染：${input.runId}`);
          }
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "running",
            providerTaskId: `task-${input.runId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
          };
        },
        async query(query: RecoveryQuery): Promise<ExecutionObservation> {
          queries.push(`${query.runId}:${query.kind}`);
          if (query.kind === "local") {
            return {
              observationId: `obs-stable-${query.attemptId}`,
              attemptId: query.attemptId,
              state: "unknown",
              providerTaskId: null,
              blob: null,
              observedAt: env.clock(),
              message: "本地执行没有退出证据；保留本地执行占用，不会重新渲染或重新提交。",
              billing: null,
            };
          }
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: query.providerTaskId,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        },
        async cancel(query: RecoveryQuery): Promise<ExecutionObservation> {
          throw new Error(`unexpected cancel: ${query.runId}`);
        },
      };

      const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
      try {
        env.advanceMs(60_000);
        await worker.pollOnce(); // Wave 1: past 获核对，remote 首次 submit -> running
        assert.equal(runRow(env.db, remote.runId).state, "running", `queued=${queuedCount} 首轮应推进供应商单`);
        assert.deepEqual(submits, ["remote:video"]);
        assert.deepEqual(queries, ["past:local"]);

        env.advanceMs(65_000);
        await worker.pollOnce(); // Wave 2: past 续核对，remote query -> succeeded
        assert.equal(runRow(env.db, remote.runId).state, "succeeded");
        assert.deepEqual(submits, ["remote:video"], "供应商单只提交一次");
        assert.deepEqual(queries, ["past:local", "past:local", "remote:provider"]);

        env.advanceMs(65_000);
        await worker.pollOnce(); // Wave 3: remote 已终态，不得再次执行；past 继续按轮次核对
        assert.deepEqual(submits, ["remote:video"], "完成后不得再次提交供应商单");
        assert.deepEqual(queries, ["past:local", "past:local", "remote:provider", "past:local"]);

        assert.equal(attemptsFor(env.db, held.runId).length, 1, "旧本地单绝不重提");
        assert.equal(heldLocalAttemptRuns(env.db).length, 1, "缺退出证据不得释放本地占用");
        for (let i = 0; i < queuedCount; i++) {
          const id = queuedCount === 70 ? `mix-${i}` : `q-${i}`;
          assert.equal(attemptsFor(env.db, id).length, 0, `持有占用期间 ${id} 不得新建渲染尝试`);
        }
      } finally {
        await worker.close();
      }
    } finally {
      await env.close();
    }
  }
});

it("B-恢复与租约：未过期租约受保护；跨重启缺证据不启第二本地渲染；补合法完成收据后释放并继续", async () => {
  const env = await createSeedEnv();
  try {
    const futureLease = new Date(env.nowMs() + 120_000).toISOString();
    const held = env.seedLocalRun({
      id: "past",
      seq: 1,
      state: "unknown",
      leaseOwner: "other-worker",
      leaseUntil: futureLease,
      attempt: { id: "att-past", phase: "observed", state: "unknown" },
    });
    for (let i = 0; i < 35; i++) {
      env.seedLocalRun({ id: `q-${i}`, seq: i + 2, state: "queued" });
    }
    const remote = env.seedProviderRun({ id: "remote", seq: 40, state: "queued" });

    const localWorkRoot = path.join(env.dir, "render-work");
    const realLocalPort = new LocalRenderPort(env.db, env.blobs, env.clock, { workRoot: localWorkRoot });
    const renderSubmits: string[] = [];
    const providerSubmits: string[] = [];
    const makeHybridPort = (): MediaExecutionPort => ({
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: true,
      async submit(input: ExecutionInput) {
        if (input.operation.kind === "render") {
          renderSubmits.push(input.runId);
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "succeeded",
            providerTaskId: null,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: null,
          };
        }
        providerSubmits.push(input.runId);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "succeeded",
          providerTaskId: `prov-${input.runId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(input.attemptId),
        };
      },
      async query(query: RecoveryQuery) {
        if (query.kind === "local") return realLocalPort.query(query);
        throw new Error(`unexpected provider query: ${query.runId}`);
      },
      async cancel(query: RecoveryQuery) {
        if (query.kind === "local") return realLocalPort.cancel(query);
        throw new Error(`unexpected provider cancel: ${query.runId}`);
      },
    });

    // 1) 未过期租约：不得抢占 past 租约，也不得启动任何排队本地渲染；供应商单照常执行。
    const firstWorker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, makeHybridPort());
    try {
      await firstWorker.pollOnce();
      assert.equal(runRow(env.db, held.runId).lease_owner, "other-worker", "未过期租约不得被抢占");
      assert.equal(runRow(env.db, held.runId).execution_epoch, 0);
      assert.deepEqual(renderSubmits, [], "未过期持有占用期间不得启动新本地渲染");
      assert.deepEqual(providerSubmits, [remote.runId], "独立供应商单应正常执行");
      assert.equal(runRow(env.db, remote.runId).state, "succeeded");
    } finally {
      await firstWorker.close();
    }

    // 2) 模拟进程重启且租约到期：仍无退出收据时，真实 LocalRenderPort 返回稳定 unknown 并保持占用。
    env.advanceMs(125_000);
    const restartedWorker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, makeHybridPort());
    try {
      await restartedWorker.pollOnce();
      const stillUnknown = runRow(env.db, held.runId);
      assert.equal(stillUnknown.state, "unknown");
      assert.match(stillUnknown.issue_json ?? "", /退出证据|本地执行占用/);
      assert.equal(attemptsFor(env.db, held.runId).length, 1, "重启恢复不得重提旧本地尝试");
      assert.deepEqual(renderSubmits, [], "缺退出证据绝不启动第二个本地渲染");
      assert.equal(heldLocalAttemptRuns(env.db).length, 1);

      // 3) 补入合法完成收据（真实验证过的持久化 blob + completed 收据）：释放占用，旧单收敛并继续排队新单。
      recordAttemptOutput(env.db, env.clock(), held.attemptId!, {
        blobId: env.clipBlob.id,
        digest: env.clipBlob.digest,
        exitKind: "completed",
      });
      assert.equal(heldLocalAttemptRuns(env.db).length, 0, "补入合法收据后不再视为未确认占用");

      env.advanceMs(5_000);
      await restartedWorker.pollOnce();
      assert.equal(runRow(env.db, held.runId).state, "succeeded", "旧单应优先收敛其已完成收据");
      assert.equal(attemptsFor(env.db, held.runId).length, 1);

      env.advanceMs(5_000);
      await restartedWorker.pollOnce();
      assert.deepEqual(renderSubmits, ["q-0"], "占用释放后排队中的新本地渲染恢复推进");
      assert.equal(runRow(env.db, "q-0").state, "succeeded");
    } finally {
      await restartedWorker.close();
    }
  } finally {
    await env.close();
  }
});

it("B-双持有单待应用观测与步间切换防新提交：两个持有占用均可对账且严格禁止同轮切换启动新渲染", async () => {
  const env = await createSeedEnv();
  try {
    // 两个持有占用的旧本地单各自携带 applied=0 观测：
    // - past1 的未应用观测让 op-render-1 成功，同时它还有待执行的第二步 op-render-2；
    // - past2 仍缺退出收据（未应用观测为 unknown），继续持有本地占用。
    const past1 = env.seedLocalRun({
      id: "past1",
      seq: 1,
      state: "unknown",
      extraRenderOp: true,
      attempt: { id: "att-past1", phase: "observed", state: "unknown" },
    });
    for (let i = 0; i < 35; i++) {
      env.seedLocalRun({ id: `q-${i}`, seq: i + 2, state: "queued" });
    }
    const past2 = env.seedLocalRun({
      id: "past2",
      seq: 500,
      state: "unknown",
      attempt: { id: "att-past2", phase: "observed", state: "unknown" },
    });
    // 另加一条多步混合单 mix（op-video -> op-render），op-video 带未应用 succeeded 观测，
    // 验证供应商通道应用观测后同轮切换到 render 时同样被本地持有占用严格拦截。
    const mix = env.seedProviderRun({
      id: "mix",
      seq: 501,
      state: "unknown",
      withTrailingRender: true,
      attempt: { id: "att-mix-video", phase: "observed", state: "unknown", providerTaskId: "task-mix" },
    });
    const remote = env.seedProviderRun({ id: "remote", seq: 502, state: "queued" });

    env.insertUnappliedObservation(past1.attemptId!, {
      observationId: "obs-past1-done",
      attemptId: past1.attemptId!,
      state: "succeeded",
      providerTaskId: null,
      blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
      observedAt: env.clock(),
      message: null,
      billing: null,
    });
    env.insertUnappliedObservation(past2.attemptId!, {
      observationId: "obs-past2-still-unknown",
      attemptId: past2.attemptId!,
      state: "unknown",
      providerTaskId: null,
      blob: null,
      observedAt: env.clock(),
      message: "仍未取得退出证据。",
      billing: null,
    });
    env.insertUnappliedObservation(mix.attemptId!, {
      observationId: "obs-mix-video-done",
      attemptId: mix.attemptId!,
      state: "succeeded",
      providerTaskId: "task-mix",
      blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
      observedAt: env.clock(),
      message: null,
      billing: settledBilling("mix-video"),
    });

    const renderSubmits: string[] = [];
    const providerSubmits: string[] = [];
    const localQueries: string[] = [];
    const port: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: true,
      async submit(input: ExecutionInput) {
        if (input.operation.kind === "render") {
          renderSubmits.push(`${input.runId}:${input.operation.operationId}`);
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "succeeded",
            providerTaskId: null,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: null,
          };
        }
        providerSubmits.push(input.runId);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "succeeded",
          providerTaskId: `task-${input.runId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(input.attemptId),
        };
      },
      async query(query: RecoveryQuery) {
        localQueries.push(query.runId);
        const hasReceipt = Boolean(
          env.db.prepare("SELECT 1 FROM production_attempt_outputs WHERE attempt_id=?").get(query.attemptId),
        );
        if (hasReceipt) {
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: null,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: null,
          };
        }
        return {
          observationId: `obs-stable-${query.attemptId}`,
          attemptId: query.attemptId,
          state: "unknown",
          providerTaskId: null,
          blob: null,
          observedAt: env.clock(),
          message: "本地执行没有退出证据；保留本地执行占用，不会重新渲染或重新提交。",
          billing: null,
        };
      },
      async cancel() {
        throw new Error("unexpected cancel");
      },
    };

    const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
    try {
      // Wave 1: past1 应用观测（op-render-1 成功），但 past2 仍持有占用 -> past1.op-render-2 严禁新提交！
      //         同时 mix 应用 op-video 观测并切到 op-render -> 同样严禁在持有占用期间新提交！
      //         remote 在供应商空槽正常完成。
      env.advanceMs(60_000);
      await worker.pollOnce();
      assert.equal(
        env.db.prepare("SELECT state FROM production_operations WHERE run_id=? AND id=?").pluck().get(past1.runId, past1.opId),
        "succeeded",
        "双持有占用下 past1 必须能应用待处理观测",
      );
      assert.equal(
        env.db.prepare("SELECT applied FROM ledger_observations WHERE attempt_id=?").pluck().get(past1.attemptId!),
        1,
      );
      assert.equal(
        env.db.prepare("SELECT state FROM production_operations WHERE run_id=? AND id=?").pluck().get(mix.runId, mix.opId),
        "succeeded",
        "mix 应应用 op-video 观测",
      );
      assert.equal(renderSubmits.length, 0, "past2 仍持占用时，past1 第二步和 mix 切换后的 render 均不得新提交");
      assert.equal(attemptsFor(env.db, past1.runId).length, 1, "past1 不得为 op-render-2 新建 prepared/submit 尝试");
      assert.equal(attemptsFor(env.db, mix.runId).length, 1, "mix 不得为 op-render 新建 prepared/submit 尝试");
      assert.deepEqual(providerSubmits, [remote.runId]);

      // Wave 2: past2 也必须能获得恢复机会，应用其待处理观测并只读核对，不启动任何新渲染。
      env.advanceMs(65_000);
      await worker.pollOnce();
      assert.equal(
        env.db.prepare("SELECT applied FROM ledger_observations WHERE attempt_id=?").pluck().get(past2.attemptId!),
        1,
        "双持有占用下 past2 必须能应用待处理观测并完成核对",
      );
      assert.deepEqual(localQueries, [past2.runId]);
      assert.equal(renderSubmits.length, 0, "past2 仍缺收据，绝不启动任何新本地渲染");
      assert.deepEqual(heldLocalAttemptRuns(env.db).map(r => r.runId), [past2.runId]);

      // 补齐 past2 合法完成收据后，past2 收敛释放占用；随后排队本地单、past1 第二步与 mix 的 render 依次推进。
      recordAttemptOutput(env.db, env.clock(), past2.attemptId!, {
        blobId: env.clipBlob.id,
        digest: env.clipBlob.digest,
        exitKind: "completed",
      });
      env.advanceMs(65_000);
      await worker.pollOnce();
      assert.equal(runRow(env.db, past2.runId).state, "succeeded");

      // 占用释放后，q-0 立即推进；继续轮询直到 past1 第二步与 mix.op-render 全部收敛，严守本地并发 1。
      env.advanceMs(65_000);
      await worker.pollOnce();
      assert.equal(runRow(env.db, "q-0").state, "succeeded", "占用释放后排队本地单应恢复推进");
      for (let step = 0; step < 40 && (runRow(env.db, past1.runId).state !== "succeeded" || runRow(env.db, mix.runId).state !== "succeeded"); step++) {
        env.advanceMs(5_000);
        await worker.pollOnce();
      }
      assert.equal(runRow(env.db, past1.runId).state, "succeeded");
      assert.equal(runRow(env.db, mix.runId).state, "succeeded");
      assert.ok(renderSubmits.includes(`${past1.runId}:${past1.secondOpId}`));
      assert.ok(renderSubmits.includes(`${mix.runId}:${mix.renderOpId}`));
    } finally {
      await worker.close();
    }
  } finally {
    await env.close();
  }
});

it("B-在途切换防重叠：本地渲染在途时，供应商通道应用观测切到 render 严禁同轮启动第二本地渲染", async () => {
  const env = await createSeedEnv();
  try {
    const activeLocal = env.seedLocalRun({ id: "active-local", seq: 1, state: "queued" });
    const mix = env.seedProviderRun({
      id: "mix-switch",
      seq: 2,
      state: "unknown",
      withTrailingRender: true,
      attempt: { id: "att-mix-switch", phase: "observed", state: "unknown", providerTaskId: "task-mix-switch" },
    });
    env.insertUnappliedObservation(mix.attemptId!, {
      observationId: "obs-mix-switch-done",
      attemptId: mix.attemptId!,
      state: "succeeded",
      providerTaskId: "task-mix-switch",
      blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
      observedAt: env.clock(),
      message: null,
      billing: settledBilling("mix-switch"),
    });

    let activeRenders = 0;
    let peakRenders = 0;
    const renderOrder: string[] = [];
    let releaseFirstRender = () => {};
    const firstRenderGate = new Promise<void>(resolve => { releaseFirstRender = resolve; });
    const port: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: true,
      async submit(input: ExecutionInput) {
        if (input.operation.kind === "render") {
          activeRenders++;
          peakRenders = Math.max(peakRenders, activeRenders);
          renderOrder.push(input.runId);
          try {
            if (input.runId === activeLocal.runId) await firstRenderGate;
            return {
              observationId: newAgentId("obs"),
              attemptId: input.attemptId,
              state: "succeeded",
              providerTaskId: null,
              blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
              observedAt: env.clock(),
              message: null,
              billing: null,
            };
          } finally {
            activeRenders--;
          }
        }
        throw new Error(`unexpected provider submit: ${input.runId}`);
      },
      async query(query: RecoveryQuery) {
        throw new Error(`unexpected query: ${query.runId}`);
      },
      async cancel(query: RecoveryQuery) {
        throw new Error(`unexpected cancel: ${query.runId}`);
      },
    };

    const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
    try {
      // 同轮 pollOnce 中 active-local 占住本地通道、mix-switch 在供应商通道应用 op-video 成功观测并切到 op-render。
      const wave1 = worker.pollOnce();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(
        env.db.prepare("SELECT state FROM production_operations WHERE run_id=? AND id=?").pluck().get(mix.runId, mix.opId),
        "succeeded",
      );
      assert.equal(attemptsFor(env.db, mix.runId).length, 1, "本地渲染在途期间，mix-switch 切步后不得新建 render 尝试");
      assert.deepEqual(renderOrder, [activeLocal.runId]);
      releaseFirstRender();
      await wave1;
      assert.equal(runRow(env.db, activeLocal.runId).state, "succeeded");
      assert.equal(peakRenders, 1, "任何时候本地渲染并发峰值为 1");

      // active-local 完成后，下一轮 mix-switch 通过本地通道正常完成 op-render。
      env.advanceMs(5_000);
      await worker.pollOnce();
      assert.equal(runRow(env.db, mix.runId).state, "succeeded");
      assert.deepEqual(renderOrder, [activeLocal.runId, mix.runId]);
      assert.equal(peakRenders, 1);
    } finally {
      releaseFirstRender();
      await worker.close();
    }
  } finally {
    await env.close();
  }
});

it("B-公平调度：取消优先、多页退避不误删、未应用观测唤醒、及持续新单下旧单不饿死且严守并发上限", async () => {
  const env = await createSeedEnv();
  try {
    // 1) 取消请求埋在 35 条排队本地单与持有占用之后，仍立即收敛。
    env.seedLocalRun({
      id: "held-local",
      seq: 1,
      state: "unknown",
      attempt: { id: "att-held", phase: "observed", state: "unknown" },
    });
    for (let i = 0; i < 35; i++) {
      env.seedLocalRun({ id: `ql-${i}`, seq: i + 2, state: "queued" });
    }
    const cancelQueuedLocal = env.seedLocalRun({ id: "cancel-local-queued", seq: 40, state: "cancel_requested" });
    const cancelProvider = env.seedProviderRun({
      id: "cancel-provider",
      seq: 41,
      state: "cancel_requested",
      attempt: { id: "att-cancel-prov", phase: "observed", state: "running", providerTaskId: "task-cancel" },
    });

    // 2) 40 条 Flow unknown（跨两页 32 批）+ 1 条队尾到期非 Flow unknown（seq=200）。
    const flowRuns: { runId: string; attemptId: string }[] = [];
    for (let i = 0; i < 40; i++) {
      const seeded = env.seedProviderRun({
        id: `flow-u-${i}`,
        seq: 100 + i,
        state: "unknown",
        model: FLOW_VIDEO_MODEL,
        attempt: { id: `att-flow-${i}`, phase: "observed", state: "unknown", providerTaskId: `tile-${i}` },
      });
      flowRuns.push({ runId: seeded.runId, attemptId: seeded.attemptId! });
    }
    const tailDue = env.seedProviderRun({
      id: "tail-due-unknown",
      seq: 200,
      state: "unknown",
      attempt: { id: "att-tail-due", phase: "observed", state: "unknown", providerTaskId: "task-tail" },
    });

    const cancelledIds: string[] = [];
    const queriedIds: string[] = [];
    let activeProvider = 0;
    let peakProvider = 0;
    const port: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input: ExecutionInput) {
        activeProvider++;
        peakProvider = Math.max(peakProvider, activeProvider);
        try {
          await new Promise(resolve => setTimeout(resolve, 5));
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "succeeded",
            providerTaskId: `task-${input.runId}`,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(input.attemptId),
          };
        } finally {
          activeProvider--;
        }
      },
      async query(query: RecoveryQuery) {
        queriedIds.push(query.runId);
        if (query.kind === "provider") {
          activeProvider++;
          peakProvider = Math.max(peakProvider, activeProvider);
          try {
            await new Promise(resolve => setTimeout(resolve, 2));
          } finally {
            activeProvider--;
          }
        }
        return {
          observationId: `obs-q-${query.attemptId}`,
          attemptId: query.attemptId,
          state: "unknown",
          providerTaskId: query.kind === "provider" ? query.providerTaskId : null,
          blob: null,
          observedAt: env.clock(),
          message: "仍在核对。",
          billing: null,
        };
      },
      async cancel(query: RecoveryQuery) {
        cancelledIds.push(query.runId);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "cancelled",
          providerTaskId: query.kind === "provider" ? query.providerTaskId : null,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
    };

    const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
    try {
      // Wave 1: 两条取消请求（含被本地占用挡住的排队本地取消单）立即抢占供应商双槽收敛。
      env.advanceMs(60_000);
      await worker.pollOnce();
      assert.equal(runRow(env.db, cancelQueuedLocal.runId).state, "cancelled");
      assert.equal(runRow(env.db, cancelProvider.runId).state, "cancelled");
      assert.deepEqual(cancelledIds, [cancelProvider.runId]);

      // 将 40 条 Flow unknown 全部置入未到期的进程内退避窗（+20s），验证跨页跳过且退避状态不被误清。
      const backoffMap = (worker as unknown as { flowUnknownBackoff: Map<string, { attemptId: string; fingerprint: string; unchangedStreak: number; nextAllowedAtMs: number }> }).flowUnknownBackoff;
      for (const fr of flowRuns) {
        backoffMap.set(fr.runId, {
          attemptId: fr.attemptId,
          fingerprint: "same",
          unchangedStreak: 5,
          nextAllowedAtMs: env.nowMs() + 20_000,
        });
      }

      queriedIds.length = 0;
      env.advanceMs(1_000);
      await worker.pollOnce();
      assert.ok(queriedIds.includes(tailDue.runId), "应跨越多页 40 条退避中的 Flow unknown 找到队尾到期旧单");
      assert.equal(backoffMap.size, 40, "分页调度不得误删仍在退避窗内的 Flow unknown 退避状态");
      assert.equal(queriedIds.filter(id => id.startsWith("flow-u-")).length, 0, "退避窗内的 Flow unknown 不得被提前查询");

      // 给第 39 条退避中的 Flow unknown 写入未应用观测，应立刻绕过退避并唤醒应用。
      const wakeTarget = flowRuns[38]!;
      env.insertUnappliedObservation(wakeTarget.attemptId, {
        observationId: "obs-wake-38",
        attemptId: wakeTarget.attemptId,
        state: "succeeded",
        providerTaskId: "tile-38",
        blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
        observedAt: env.clock(),
        message: null,
        billing: settledBilling("wake-38"),
      });
      env.advanceMs(1_000);
      await worker.pollOnce();
      assert.equal(runRow(env.db, wakeTarget.runId).state, "succeeded", "未应用观测应立刻绕过退避并跨页生效");

      // 持续新供应商单涌入时，到期旧单 tail-due-unknown 与新单公平轮换，均不饿死且并发 <= 2。
      const tailOld2 = env.seedProviderRun({
        id: "tail-due-unknown-2",
        seq: 201,
        state: "unknown",
        attempt: { id: "att-tail-due-2", phase: "observed", state: "unknown", providerTaskId: "task-tail-2" },
      });
      for (let wave = 0; wave < 4; wave++) {
        env.seedProviderRun({ id: `stream-q-${wave}-a`, seq: 300 + wave * 2, state: "queued" });
        env.seedProviderRun({ id: `stream-q-${wave}-b`, seq: 301 + wave * 2, state: "queued" });
        env.advanceMs(1_000);
        await worker.pollOnce();
      }
      const completedStream = [0, 1, 2, 3]
        .flatMap(w => [`stream-q-${w}-a`, `stream-q-${w}-b`])
        .filter(id => runRow(env.db, id).state === "succeeded");
      assert.ok(completedStream.length >= 4, `持续新单应每轮推进，实际完成 ${completedStream.length}`);
      assert.ok(queriedIds.filter(id => id === tailDue.runId).length >= 2, "持续新单不得饿死旧 unknown 单 1");
      assert.ok(queriedIds.filter(id => id === tailOld2.runId).length >= 2, "持续新单不得饿死旧 unknown 单 2");
      assert.ok(peakProvider <= 2, `供应商并发必须维持上限 2，实际峰值 ${peakProvider}`);
    } finally {
      await worker.close();
    }
  } finally {
    await env.close();
  }
});

it("B-空闲轻量巡检：无活跃运行时仍唤醒终态未应用观测与待对账条目，完全空闲每轮仅 1 次读", async () => {
  const env = await createSeedEnv();
  try {
    // 1) 仅有终态已成功但未结算账单的运行（hasActive=0, hasBilling=1）与终态带未应用观测的运行（hasUnapplied=1）。
    const billingRun = env.seedProviderRun({
      id: "term-billing",
      seq: 1,
      state: "succeeded",
      firstOpSucceeded: true,
      attempt: { id: "att-term-bill", phase: "observed", state: "succeeded", providerTaskId: "task-bill", billingFinal: 0 },
    });
    const obsRun = env.seedProviderRun({
      id: "term-obs",
      seq: 2,
      state: "succeeded",
      firstOpSucceeded: true,
      attempt: { id: "att-term-obs", phase: "observed", state: "succeeded", providerTaskId: "task-obs", billingFinal: 1 },
    });
    env.insertUnappliedObservation(obsRun.attemptId!, {
      observationId: "obs-term-late",
      attemptId: obsRun.attemptId!,
      state: "succeeded",
      providerTaskId: "task-obs",
      blob: null,
      observedAt: env.clock(),
      message: null,
      billing: null,
    });

    const queried: string[] = [];
    const port: MediaExecutionPort = {
      reconcileTerminalBilling: true,
      queryRequiresProviderTaskId: true,
      async submit() {
        throw new Error("must not submit terminal run");
      },
      async query(query: RecoveryQuery) {
        queried.push(query.runId);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: query.kind === "provider" ? query.providerTaskId : null,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() {
        throw new Error("must not cancel");
      },
    };

    const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
    try {
      env.advanceMs(5_000);
      await worker.pollOnce();
      assert.equal(
        env.db.prepare("SELECT applied FROM ledger_observations WHERE attempt_id=?").pluck().get(obsRun.attemptId!),
        1,
        "无活跃运行时终态未应用观测必须被唤醒并消费",
      );
      assert.equal(
        env.db.prepare("SELECT billing_final FROM production_attempts WHERE id=?").pluck().get(billingRun.attemptId!),
        1,
        "无活跃运行时终态未对账条目必须被唤醒并结清",
      );
      assert.deepEqual(queried, [billingRun.runId]);

      // 2) 全部结清后队列完全空闲：统计 SQLite 读次数，单轮 pollOnce 必须严格等于 1 次读。
      const proto = Object.getPrototypeOf(env.db.prepare("SELECT 1")) as Record<string, (...args: unknown[]) => unknown>;
      const origGet = proto.get!;
      const origAll = proto.all!;
      const origIterate = proto.iterate!;
      let reads = 0;
      proto.get = function(...args: unknown[]) { reads++; return origGet.apply(this, args); };
      proto.all = function(...args: unknown[]) { reads++; return origAll.apply(this, args); };
      proto.iterate = function(...args: unknown[]) { reads++; return origIterate.apply(this, args); };
      try {
        for (let i = 0; i < 5; i++) {
          env.advanceMs(30_000);
          await worker.pollOnce();
        }
      } finally {
        proto.get = origGet;
        proto.all = origAll;
        proto.iterate = origIterate;
      }
      assert.equal(reads, 5, "完全空闲队列 5 轮 pollOnce 应恰好执行 5 次 SQLite 读");
    } finally {
      await worker.close();
    }
  } finally {
    await env.close();
  }
});
