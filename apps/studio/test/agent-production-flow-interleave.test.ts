import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import {
  attemptsFor,
  operationsFor,
  runRow,
} from "../src/server/agent/production-store.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type {
  BillingFact,
  ExecutionInput,
  ExecutionObservation,
  ModelBinding,
  OperationSpec,
  ProductionSpec,
  RecoveryQuery,
  VideoParameters,
} from "../src/shared/agent/generated/contracts.js";
import type { MediaExecutionPort } from "../src/shared/agent/ports.js";

const OWNER = "owner-interleave";
const CONV = "conv-interleave";
const FLOW_MODEL: ModelBinding = {
  providerId: "flow-browser",
  modelId: "omni-flash-1.2",
  connectionId: "flow-conn-1",
  configurationRevisionId: "cfg-flow-1",
};
const BASE_VIDEO_PARAMS: VideoParameters = {
  durationSeconds: 15,
  aspectRatio: "16:9",
  resolution: "720p",
  audioMode: "native",
  outputCount: 1,
  hdMaxCredits: 5,
};

function settledBilling(id: string, amountMinor = 1000): BillingFact {
  return {
    kind: "authoritative",
    billingFactId: `bf-${id}`,
    sourceRevision: "1",
    netAmount: { currency: "CNY", amountMinor },
    final: true,
    evidenceId: `ev-${id}`,
  };
}

interface FlowHarness {
  dir: string;
  db: AgentDatabase;
  hub: EventHub;
  blobs: ProductionBlobs;
  clock: () => string;
  nowMs: () => number;
  advanceMs: (ms: number) => void;
  clipBlob: { id: string; digest: string };
  seedFlowRun: (opts: {
    id: string;
    seq?: number;
    ops?: OperationSpec[];
    shotCount?: number;
    prompts?: string[];
    maxSpendMinor?: number;
    proposalState?: "accepted" | "ready" | "expired" | "stale";
    proposalExpiresAt?: string;
    quoteExpiresAt?: string;
    omitAuthorization?: boolean;
    ownerMismatch?: boolean;
  }) => { runId: string; proposalId: string; opIds: string[] };
  close: () => Promise<void>;
}

async function createFlowHarness(startIso = "2026-12-01T00:00:00.000Z"): Promise<FlowHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-interleave-"));
  let currentMs = Date.parse(startIso);
  const clock = () => new Date(currentMs).toISOString();
  const db = openAgentDatabase(dir);
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, dir, clock);
  db.prepare(
    `INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at)
     VALUES(?,?,'交错调度测试',1,'pi-interleave',?,?)`,
  ).run(CONV, OWNER, clock(), clock());
  const clipBlob = blobs.persist(OWNER, CONV, Buffer.from("flow-clip-mp4"), "video/mp4", 15_000);

  const makeFlowVideoOp = (idx: number, prompt: string, quoteExpiresAt?: string): OperationSpec => ({
    operationId: `op-s${idx + 1}`,
    outputSlot: `clip-${idx + 1}`,
    kind: "video",
    model: FLOW_MODEL,
    inputs: [{ kind: "text", text: prompt }],
    maxCreateAttempts: 1,
    parameters: { ...BASE_VIDEO_PARAMS },
    quotePerAttempt: { currency: "CNY", amountMinor: 1000 },
    priceKind: "bounded",
    externalQuote: {
      channel: "flow_video",
      quoteId: `qt-${idx + 1}`,
      credits: 45,
      maxCredits: 45,
      unit: "flow_video_credits",
      outputCount: 1,
      observedBalance: 25000,
      quotedAt: startIso,
      expiresAt: quoteExpiresAt ?? "2026-12-01T01:00:00.000Z",
      inputDigest: digestOf({ prompt, idx }),
    },
  });

  const seedFlowRun: FlowHarness["seedFlowRun"] = opts => {
    const workId = `work-${opts.id}`;
    const createdAt = clock();
    db.prepare(
      `INSERT INTO works(id,owner_id,conversation_id,title,creation_state_json,revision,created_at,updated_at)
       VALUES(?,?,?,?,?,1,?,?)`,
    ).run(workId, OWNER, CONV, `作品-${opts.id}`, JSON.stringify({ groups: [] }), createdAt, createdAt);
    const count = opts.shotCount ?? 3;
    const prompts = opts.prompts ?? Array.from({ length: count }, (_, i) => `镜头 ${i + 1}：深夜窗边细雨慢推 ${opts.id}`);
    const ops = (opts.ops ?? prompts.map((p, i) => makeFlowVideoOp(i, p, opts.quoteExpiresAt))) as [OperationSpec, ...OperationSpec[]];
    const maxSpendMinor = opts.maxSpendMinor ?? ops.length * 1000;
    const spec: ProductionSpec = {
      type: "paid_production",
      workId,
      title: `Flow交错-${opts.id}`,
      requestSource: { requestId: `req-${opts.id}`, messageId: `msg-${opts.id}` },
      inputSources: [],
      reviewInputs: [],
      purpose: "production",
      scope: "交错测试",
      operations: ops,
      finalOutput: { operationId: ops.at(-1)!.operationId, outputSlot: ops.at(-1)!.outputSlot },
      maxSpend: { currency: "CNY", amountMinor: maxSpendMinor },
    };
    const proposalId = `prop-${opts.id}`;
    const snapshotId = `snap-${opts.id}`;
    const actionId = `act-${opts.id}`;
    const seq = opts.seq ?? 1;
    db.transaction(() => {
      db.prepare(
        `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at)
         VALUES(?,?,?,?,?,?,'测试报价',?,?,1,?,?,?)`,
      ).run(
        proposalId,
        CONV,
        opts.ownerMismatch ? "other-owner" : OWNER,
        digestOf(spec),
        canonicalJson(spec),
        opts.proposalState ?? "accepted",
        opts.proposalExpiresAt ?? "2026-12-01T01:00:00.000Z",
        opts.id,
        seq,
        createdAt,
        createdAt,
      );
      db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
        .run(snapshotId, canonicalJson(spec), digestOf(spec), createdAt);
      db.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,?,?,?)")
        .run(actionId, OWNER, proposalId, "direct_button", "{}", createdAt);
      if (!opts.omitAuthorization) {
        db.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,?)")
          .run(`auth-${opts.id}`, proposalId, actionId, opts.id, maxSpendMinor);
      }
      db.prepare(
        `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,revision,created_seq,lease_owner,lease_until,created_at,updated_at)
         VALUES(?,?,?,?,?,?,NULL,?,'queued',1,?,NULL,NULL,?,?)`,
      ).run(opts.id, OWNER, CONV, workId, snapshotId, proposalId, spec.title, seq, createdAt, createdAt);
      for (const op of ops) {
        db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES(?,?,?,'pending',NULL)")
          .run(opts.id, op.operationId, canonicalJson(op));
      }
    })();
    return { runId: opts.id, proposalId, opIds: ops.map(o => o.operationId) };
  };

  return {
    dir,
    db,
    hub,
    blobs,
    clock,
    nowMs: () => currentMs,
    advanceMs: ms => { currentMs += ms; },
    clipBlob,
    seedFlowRun,
    close: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function stepPolls(worker: ProductionWorker, env: FlowHarness, count: number, stepMs = 1_000): Promise<void> {
  for (let i = 0; i < count; i++) {
    env.advanceMs(stepMs);
    await worker.pollOnce();
  }
}

it("Flow有限交错-1：S1/S2交错提交、两在途公平轮查（含等摘要观测）、S1完成后续发S3且峰值<=2", async () => {
  const env = await createFlowHarness();
  try {
    const { runId } = env.seedFlowRun({ id: "run-s1s2q", shotCount: 3 });
    const trace: string[] = [];
    const queryCount = new Map<string, number>();
    let peakInFlight = 0;

    const port: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input: ExecutionInput): Promise<ExecutionObservation> {
        trace.push(`S:${input.operationId}`);
        const inFlightNow = attemptsFor(env.db, runId).filter(a => a.phase !== "prepared" && !["succeeded", "failed", "cancelled"].includes(a.state)).length;
        peakInFlight = Math.max(peakInFlight, inFlightNow);
        return {
          observationId: `obs-sub-${input.operationId}`,
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query: RecoveryQuery): Promise<ExecutionObservation> {
        trace.push(`Q:${query.operationId}`);
        const n = (queryCount.get(query.operationId) ?? 0) + 1;
        queryCount.set(query.operationId, n);
        // 第 1 次查询故意返回固定 observationId/时间，验证等摘要观测下仍严格交替轮查 S1/S2。
        if (n === 1) {
          return {
            observationId: `obs-same-${query.operationId}`,
            attemptId: query.attemptId,
            state: "running",
            providerTaskId: `tile-${query.operationId}`,
            blob: null,
            observedAt: "2026-12-01T00:00:05.000Z",
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        }
        if (n === 2 && query.operationId === "op-s1") {
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: `tile-${query.operationId}`,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        }
        if (n === 2 && query.operationId === "op-s2") {
          // S1 完成后原单刷新 S2 一次，返回新的 generating_bound 证据才放行 S3。
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "running",
            providerTaskId: `tile-${query.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        }
        if (n === 3 && query.operationId === "op-s2") {
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "running",
            providerTaskId: `tile-${query.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        }
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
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
      await stepPolls(worker, env, 14);
      assert.equal(runRow(env.db, runId).state, "succeeded");
      assert.equal(peakInFlight, 2, "同 run 在途峰值必须受限于 2 条");
      assert.deepEqual(
        trace.slice(0, 7),
        ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s2", "Q:op-s1", "Q:op-s2", "S:op-s3"],
        `预期 S1 -> S2 -> Q1 -> Q2 -> Q1(完成) -> Q2(刷新) -> S3，实际 ${JSON.stringify(trace)}`,
      );
      // S2 与 S3 在途期间交替轮查，不饿死任何一镜。
      assert.equal(trace[7], "Q:op-s2");
      assert.equal(trace[8], "Q:op-s3");
      assert.equal(trace[9], "Q:op-s2");
      assert.ok(operationsFor(env.db, runId).every(op => op.state === "succeeded" && op.output_blob_id !== null));
    } finally {
      await worker.close();
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-2：高清独占 download_pending 优先只查其本身，不切他镜也不新发镜", async () => {
  const env = await createFlowHarness();
  try {
    const { runId } = env.seedFlowRun({ id: "run-hd-exclusive", shotCount: 3 });
    const trace: string[] = [];
    const qCounts = new Map<string, number>();

    const port: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input: ExecutionInput): Promise<ExecutionObservation> {
        trace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query: RecoveryQuery): Promise<ExecutionObservation> {
        trace.push(`Q:${query.operationId}`);
        const n = (qCounts.get(query.operationId) ?? 0) + 1;
        qCounts.set(query.operationId, n);
        if (query.operationId === "op-s1") {
          if (n <= 3) {
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "running",
              providerTaskId: "tile-op-s1",
              blob: null,
              observedAt: env.clock(),
              message: null,
              billing: null,
              flowVideoStage: "download_pending",
            };
          }
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: "tile-op-s1",
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        }
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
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
      await stepPolls(worker, env, 10);
      assert.equal(runRow(env.db, runId).state, "succeeded");
      // S1 提交、S2 提交、Q1 进入 download_pending 后连续 3 轮只查 Q1；S1 收片后须先原单刷新 Q2，再决定发 S3。
      assert.deepEqual(
        trace.slice(0, 8),
        ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s1", "Q:op-s1", "Q:op-s1", "Q:op-s2", "S:op-s3"],
        `download_pending 期间严禁查 S2 或发 S3，且 S1 完成后须先查 Q2 再发 S3，实际 ${JSON.stringify(trace)}`,
      );
    } finally {
      await worker.close();
    }

    // 单镜在途即进入 download_pending 时亦不得提前发 S2
    const singleRun = env.seedFlowRun({ id: "run-hd-single", seq: 2, shotCount: 2 });
    const trace2: string[] = [];
    let qSingle = 0;
    const port2: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input: ExecutionInput): Promise<ExecutionObservation> {
        trace2.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: input.operationId === "op-s1" ? "download_pending" : "generating_bound",
        };
      },
      async query(query: RecoveryQuery): Promise<ExecutionObservation> {
        trace2.push(`Q:${query.operationId}`);
        qSingle++;
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };
    const worker2 = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port2);
    try {
      await stepPolls(worker2, env, 5);
      assert.equal(runRow(env.db, singleRun.runId).state, "succeeded");
      assert.deepEqual(trace2, ["S:op-s1", "Q:op-s1", "S:op-s2", "Q:op-s2"]);
      assert.equal(qSingle, 2);
    } finally {
      await worker2.close();
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-3：老版侧车无 flowVideoStage 或后续观测丢失信号（新旧不混）时保持原串行", async () => {
  const env = await createFlowHarness();
  try {
    // 1) 老侧车完全不返回 flowVideoStage -> 严格串行 S1 -> Q1 -> S2 -> Q2
    const legacy = env.seedFlowRun({ id: "run-legacy", seq: 1, shotCount: 2 });
    const legacyTrace: string[] = [];
    let qCount = 0;
    const legacyPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        legacyTrace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
        };
      },
      async query(query): Promise<ExecutionObservation> {
        legacyTrace.push(`Q:${query.operationId}`);
        qCount++;
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: qCount % 2 === 1 ? "running" : "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: qCount % 2 === 1 ? null : { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: qCount % 2 === 1 ? null : settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };
    const w1 = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, legacyPort);
    try {
      await stepPolls(w1, env, 8);
      assert.equal(runRow(env.db, legacy.runId).state, "succeeded");
      assert.deepEqual(legacyTrace, ["S:op-s1", "Q:op-s1", "Q:op-s1", "S:op-s2", "Q:op-s2", "Q:op-s2"]);
    } finally {
      await w1.close();
    }

    // 2) 新旧不混：S1 曾返回 generating_bound，但最新已应用观测未带 flowVideoStage -> 不得复用旧观测信号放行 S2
    const mixedObs = env.seedFlowRun({ id: "run-stale-clear", seq: 2, shotCount: 2 });
    const trace2: string[] = [];
    const obsRunPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        trace2.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        trace2.push(`Q:${query.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };
    const w2 = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, obsRunPort);
    try {
      // Turn 1: 提交 S1（generating_bound）
      await stepPolls(w2, env, 1);
      const att1 = attemptsFor(env.db, mixedObs.runId)[0]!;
      // 写入更新的无 stage 观测（applied=1），覆盖掉旧 generating_bound
      env.advanceMs(1_000);
      const newerNoStage: ExecutionObservation = {
        observationId: newAgentId("obs"),
        attemptId: att1.id,
        state: "running",
        providerTaskId: "tile-op-s1",
        blob: null,
        observedAt: env.clock(),
        message: null,
        billing: null,
      };
      env.db.prepare("INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES(?,?,?,1)")
        .run(att1.id, digestOf(newerNoStage), canonicalJson(newerNoStage));
      // Turn 2: 必须查 Q:op-s1，严禁提前发 S:op-s2
      await stepPolls(w2, env, 1);
      assert.deepEqual(trace2, ["S:op-s1", "Q:op-s1"]);
    } finally {
      await w2.close();
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-4：混合/异规格/带依赖/带媒体/x2/无授权 run 均严格保持原串行", async () => {
  const env = await createFlowHarness();
  try {
    const imgBlob = env.blobs.persist(OWNER, CONV, Buffer.from("fake-png"), "image/png", null);
    const baseOp = (id: string, prompt: string, patch: Partial<Extract<OperationSpec, { kind: "video" }>> = {}): OperationSpec => ({
      operationId: id,
      outputSlot: `out-${id}`,
      kind: "video",
      model: FLOW_MODEL,
      inputs: [{ kind: "text", text: prompt }],
      maxCreateAttempts: 1,
      parameters: { ...BASE_VIDEO_PARAMS },
      quotePerAttempt: { currency: "CNY", amountMinor: 1000 },
      priceKind: "bounded",
      externalQuote: {
        channel: "flow_video",
        quoteId: `qt-${id}`,
        credits: 45,
        maxCredits: 45,
        unit: "flow_video_credits",
        outputCount: 1,
        observedBalance: 25000,
        quotedAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2026-12-01T01:00:00.000Z",
        inputDigest: digestOf({ id, prompt }),
      },
      ...patch,
    });

    const cases: { name: string; ops: OperationSpec[]; extra?: { omitAuthorization?: boolean; ownerMismatch?: boolean } }[] = [
      {
        name: "with_trailing_render",
        ops: [
          baseOp("op-1", "镜头一"),
          baseOp("op-2", "镜头二"),
          {
            operationId: "op-render",
            outputSlot: "final",
            kind: "render",
            model: null,
            inputs: [
              { kind: "operation_output", producerOperationId: "op-1", outputSlot: "out-op-1" },
              { kind: "operation_output", producerOperationId: "op-2", outputSlot: "out-op-2" },
            ],
            maxCreateAttempts: 1,
            parameters: { assembly: "ordered_concat", format: "mp4", width: 1280, height: 720, fps: 24 },
            quotePerAttempt: { currency: "CNY", amountMinor: 0 },
            priceKind: "bounded",
          },
        ],
      },
      {
        name: "different_connection",
        ops: [
          baseOp("op-1", "镜头一"),
          baseOp("op-2", "镜头二", { model: { ...FLOW_MODEL, connectionId: "flow-conn-2" } }),
        ],
      },
      {
        name: "different_duration_spec",
        ops: [
          baseOp("op-1", "镜头一"),
          baseOp("op-2", "镜头二", { parameters: { ...BASE_VIDEO_PARAMS, durationSeconds: 8 } }),
        ],
      },
      {
        name: "output_count_x2",
        ops: [
          baseOp("op-1", "镜头一", { parameters: { ...BASE_VIDEO_PARAMS, outputCount: 2 } }),
          baseOp("op-2", "镜头二", { parameters: { ...BASE_VIDEO_PARAMS, outputCount: 2 } }),
        ],
      },
      {
        name: "with_first_frame_image",
        ops: [
          baseOp("op-1", "镜头一", {
            inputs: [{ kind: "text", text: "镜头一" }, { kind: "blob", blobId: imgBlob.id, digest: imgBlob.digest }],
            parameters: { ...BASE_VIDEO_PARAMS, firstFrameSlot: 1 },
          }),
          baseOp("op-2", "镜头二"),
        ],
      },
      {
        name: "with_music_mixed",
        ops: [
          baseOp("op-1", "镜头一"),
          {
            operationId: "op-music",
            outputSlot: "bgm",
            kind: "music",
            model: { ...FLOW_MODEL, modelId: "flow-lyria" },
            inputs: [{ kind: "text", text: "安静钢琴" }],
            maxCreateAttempts: 1,
            parameters: { format: "wav", instrumental: true },
            quotePerAttempt: { currency: "CNY", amountMinor: 500 },
            priceKind: "bounded",
          },
        ],
      },
      {
        name: "missing_authorization_row",
        ops: [baseOp("op-1", "镜头一"), baseOp("op-2", "镜头二")],
        extra: { omitAuthorization: true },
      },
      {
        name: "missing_external_quote",
        ops: [
          (() => { const { externalQuote: _omit, ...rest } = baseOp("op-1", "镜头一") as Extract<OperationSpec, { kind: "video" }>; return rest; })(),
          (() => { const { externalQuote: _omit, ...rest } = baseOp("op-2", "镜头二") as Extract<OperationSpec, { kind: "video" }>; return rest; })(),
        ],
      },
      {
        name: "missing_quote_expires_at",
        ops: [
          baseOp("op-1", "镜头一", {
            externalQuote: {
              channel: "flow_video",
              quoteId: "qt-noexp-1",
              credits: 45,
              maxCredits: 45,
              unit: "flow_video_credits",
              outputCount: 1,
              observedBalance: 25000,
              quotedAt: "2026-12-01T00:00:00.000Z",
              inputDigest: digestOf({ id: "op-1", prompt: "镜头一" }),
            },
          }),
          baseOp("op-2", "镜头二", {
            externalQuote: {
              channel: "flow_video",
              quoteId: "qt-noexp-2",
              credits: 45,
              maxCredits: 45,
              unit: "flow_video_credits",
              outputCount: 1,
              observedBalance: 25000,
              quotedAt: "2026-12-01T00:00:00.000Z",
              inputDigest: digestOf({ id: "op-2", prompt: "镜头二" }),
            },
          }),
        ],
      },
      {
        name: "different_external_quote_credits",
        ops: [
          baseOp("op-1", "镜头一"),
          baseOp("op-2", "镜头二", {
            externalQuote: {
              channel: "flow_video",
              quoteId: "qt-diff-2",
              credits: 20,
              maxCredits: 20,
              unit: "flow_video_credits",
              outputCount: 1,
              observedBalance: 25000,
              quotedAt: "2026-12-01T00:00:00.000Z",
              expiresAt: "2026-12-01T01:00:00.000Z",
              inputDigest: digestOf({ id: "op-2", prompt: "镜头二" }),
            },
          }),
        ],
      },
    ];

    let seq = 1;
    for (const tc of cases) {
      const { runId } = env.seedFlowRun({ id: `mix-${tc.name}`, seq: seq++, ops: tc.ops, ...tc.extra });
      const trace: string[] = [];
      const port: MediaExecutionPort = {
        reconcileTerminalBilling: false,
        queryRequiresProviderTaskId: false,
        async submit(input): Promise<ExecutionObservation> {
          trace.push(`S:${input.operationId}`);
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "running",
            providerTaskId: `tile-${input.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        },
        async query(query): Promise<ExecutionObservation> {
          trace.push(`Q:${query.operationId}`);
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: `tile-${query.operationId}`,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        },
        async cancel() { throw new Error("must not cancel"); },
      };
      const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
      try {
        // 仅推进 2 步：不合资格 run 第 2 步必须是 Q:op-1，绝不能提前发 S:op-2
        await stepPolls(worker, env, 2);
        assert.deepEqual(trace, ["S:op-1", "Q:op-1"], `${tc.name} 必须保持原串行，实际 ${JSON.stringify(trace)}`);
        // 将本 run 标记完成以腾出队列给下一个用例
        env.db.prepare("UPDATE production_runs SET state='succeeded' WHERE id=?").run(runId);
      } finally {
        await worker.close();
      }
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-5：歧义（同名提示词/缺taskId/乱序旧观测）与 unknown 禁新发、不重发且不饿死另镜", async () => {
  const env = await createFlowHarness();
  try {
    // 1) 规范化同名提示词 -> 歧义禁交错
    const dupRun = env.seedFlowRun({ id: "run-dup-prompt", seq: 1, prompts: ["雨夜 街道", "雨夜   街道"] });
    const dupTrace: string[] = [];
    const basePort = (trace: string[], subPatch?: Partial<ExecutionObservation>): MediaExecutionPort => ({
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        trace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
          ...subPatch,
        };
      },
      async query(query): Promise<ExecutionObservation> {
        trace.push(`Q:${query.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    });
    const wDup = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, basePort(dupTrace));
    try {
      await stepPolls(wDup, env, 2);
      assert.deepEqual(dupTrace, ["S:op-s1", "Q:op-s1"], "同名提示词不得交错");
      env.db.prepare("UPDATE production_runs SET state='succeeded' WHERE id=?").run(dupRun.runId);
    } finally {
      await wDup.close();
    }

    // 2) 缺真实 taskId（providerTaskId=null）或 state=accepted -> 禁交错
    for (const [idx, subPatch] of ([{ providerTaskId: null }, { state: "accepted" as const }]).entries()) {
      const r = env.seedFlowRun({ id: `run-unbound-${idx}`, seq: 10 + idx, shotCount: 2 });
      const tr: string[] = [];
      const w = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, basePort(tr, subPatch));
      try {
        await stepPolls(w, env, 2);
        assert.deepEqual(tr, ["S:op-s1", "Q:op-s1"], `unbound(${idx}) 不得交错`);
        env.db.prepare("UPDATE production_runs SET state='succeeded' WHERE id=?").run(r.runId);
      } finally {
        await w.close();
      }
    }

    // 3) S1/S2 在途且 S3 待发 -> S1 变 unknown：不可新发 S3、不可重发 S1，且 S2 不被 Flow unknown 退避饿死
    const unkRun = env.seedFlowRun({ id: "run-unknown", seq: 20, shotCount: 3 });
    const unkTrace: string[] = [];
    const s1SubmitCount = { n: 0 };
    let qS1 = 0;
    let qS2 = 0;
    const unkPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        unkTrace.push(`S:${input.operationId}`);
        if (input.operationId === "op-s1") s1SubmitCount.n++;
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        unkTrace.push(`Q:${query.operationId}`);
        if (query.operationId === "op-s1") {
          qS1++;
          if (qS1 <= 3) {
            return {
              observationId: "obs-s1-unknown-stable",
              attemptId: query.attemptId,
              state: "unknown",
              providerTaskId: "tile-op-s1",
              blob: null,
              observedAt: "2026-12-01T00:00:10.000Z",
              message: "侧车暂未核实。",
              billing: null,
            };
          }
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: "tile-op-s1",
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        }
        qS2++;
        if (qS2 === 1) {
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "running",
            providerTaskId: `tile-${query.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "download_pending",
          };
        }
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };

    const wUnk = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, unkPort);
    try {
      // S1, S2, Q1(unknown), Q2(download_pending), Q2(succeeded) -> 此时 S1 仍 unknown，严禁提交 S3！
      await stepPolls(wUnk, env, 6);
      assert.equal(s1SubmitCount.n, 1, "unknown 尝试绝不可重发");
      assert.ok(!unkTrace.includes("S:op-s3"), `S1 为 unknown 时严禁新发 S3，实际 ${JSON.stringify(unkTrace)}`);
      assert.equal(operationsFor(env.db, unkRun.runId).find(o => o.id === "op-s2")!.state, "succeeded", "S2 不得被 S1 unknown 退避饿死");
      assert.equal(runRow(env.db, unkRun.runId).state, "unknown");
      // S1 最终收敛成功后才提交并完成 S3
      await stepPolls(wUnk, env, 8, 25_000);
      assert.equal(runRow(env.db, unkRun.runId).state, "succeeded");
      assert.equal(s1SubmitCount.n, 1);
      assert.ok(unkTrace.includes("S:op-s3"));
    } finally {
      await wUnk.close();
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-6：任一镜失败即停未发镜（S3），已发镜（S2）继续 query 收敛保留产物后再结失败终态", async () => {
  const env = await createFlowHarness();
  try {
    const { runId } = env.seedFlowRun({ id: "run-fail-converge", shotCount: 3 });
    const trace: string[] = [];
    let qS2 = 0;

    const port: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        trace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        trace.push(`Q:${query.operationId}`);
        if (query.operationId === "op-s1") {
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "failed",
            providerTaskId: "tile-op-s1",
            blob: null,
            observedAt: env.clock(),
            message: "政策拦截导致首镜失败。",
            billing: settledBilling(query.attemptId, 0),
          };
        }
        qS2++;
        if (qS2 === 1) {
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "running",
            providerTaskId: "tile-op-s2",
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "download_pending",
          };
        }
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: "tile-op-s2",
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel(query) {
        trace.push(`C:${query.operationId}`);
        throw new Error("失败收敛已发镜不得调用 cancel 破坏已扣费任务");
      },
    };

    const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
    try {
      // S1, S2, Q1(failed), Q2(download_pending): S2 未收敛前 run 仍为非终态 running
      await stepPolls(worker, env, 4);
      assert.equal(runRow(env.db, runId).state, "running", "已发镜 S2 收敛前不得提前结终态");
      assert.ok(!trace.includes("S:op-s3"), "S1 失败后严禁新发 S3");
      assert.equal(attemptsFor(env.db, runId).filter(a => a.operation_id === "op-s3").length, 0);

      // Q2(succeeded): S2 收敛成功保留成片，run 结 failed 终态，未发 S3 标 cancelled
      await stepPolls(worker, env, 1);
      const finalRun = runRow(env.db, runId);
      assert.equal(finalRun.state, "failed");
      assert.deepEqual(trace, ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s2", "Q:op-s2"]);
      const ops = operationsFor(env.db, runId);
      assert.equal(ops.find(o => o.id === "op-s1")!.state, "failed");
      assert.equal(ops.find(o => o.id === "op-s2")!.state, "succeeded");
      assert.ok(ops.find(o => o.id === "op-s2")!.output_blob_id !== null, "已发成功的 S2 成片必须保留");
      assert.equal(ops.find(o => o.id === "op-s3")!.state, "cancelled");
      assert.match(JSON.parse(finalRun.issue_json!).message, /已保留产生的内容/);
    } finally {
      await worker.close();
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-7：取消（cancel_requested）停未发镜，优先查 download_pending 并收敛全部在途镜", async () => {
  const env = await createFlowHarness();
  try {
    const { runId } = env.seedFlowRun({ id: "run-cancel", shotCount: 3 });
    const trace: string[] = [];

    const port: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        trace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: input.operationId === "op-s2" ? "download_pending" : "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        trace.push(`Q:${query.operationId}`);
        if (query.operationId === "op-s2") {
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: "tile-op-s2",
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        }
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "running",
          providerTaskId: "tile-op-s1",
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async cancel(query): Promise<ExecutionObservation> {
        trace.push(`C:${query.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "cancelled",
          providerTaskId: `tile-${query.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId, 0),
        };
      },
    };

    const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
    try {
      await stepPolls(worker, env, 2); // S1(generating_bound), S2(download_pending)
      env.db.prepare("UPDATE production_runs SET state='cancel_requested' WHERE id=?").run(runId);
      await stepPolls(worker, env, 1);
      assert.equal(runRow(env.db, runId).state, "cancelled");
      // 取消收敛优先消费 download_pending 的 S2 成品，再取消 S1，S3 零提交
      assert.deepEqual(trace, ["S:op-s1", "S:op-s2", "Q:op-s2", "Q:op-s1", "C:op-s1"]);
      assert.equal(operationsFor(env.db, runId).find(o => o.id === "op-s2")!.state, "succeeded");
      assert.equal(operationsFor(env.db, runId).find(o => o.id === "op-s3")!.state, "cancelled");
    } finally {
      await worker.close();
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-8：重启/跨租约交接、prepare 中断恢复、旧租约乱序迟到观测与提交前额度复查", async () => {
  const env = await createFlowHarness();
  try {
    // 1) prepare 中断恢复 + 新 worker 跨租约复用原 prepared attempt（不建重复 attempt），
    //    并在期间注入 S1 的未应用 download_pending 观测验证提交前复查先收敛 S1 再发 S2
    const prepRun = env.seedFlowRun({ id: "run-prep-crash", seq: 1, shotCount: 2 });
    const prepTrace: string[] = [];
    let submitCalls = 0;
    const prepPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        submitCalls++;
        prepTrace.push(`S:${input.operationId}:${input.attemptId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        prepTrace.push(`Q:${query.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };

    const crashWorker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, prepPort, {
      leaseMs: 10_000,
      crash: point => {
        if (point === "after-attempt-prepared" && submitCalls === 1) throw new Error("simulated crash after S2 prepare");
      },
    });
    try {
      await stepPolls(crashWorker, env, 1); // S1 submitted
      env.advanceMs(1_000);
      await assert.rejects(() => crashWorker.pollOnce(), /simulated crash after S2 prepare/);
    } finally {
      await crashWorker.close();
    }

    const attemptsAfterCrash = attemptsFor(env.db, prepRun.runId);
    assert.equal(attemptsAfterCrash.length, 2);
    const att1 = attemptsAfterCrash.find(a => a.operation_id === "op-s1")!;
    const att2 = attemptsAfterCrash.find(a => a.operation_id === "op-s2")!;
    assert.equal(att2.phase, "prepared");

    // 模拟 S1 在崩溃窗口进入 download_pending（未应用观测）+ 旧租约更早时间戳的 generating_bound 乱序迟到
    env.advanceMs(2_000);
    const newerDl: ExecutionObservation = {
      observationId: newAgentId("obs"),
      attemptId: att1.id,
      state: "running",
      providerTaskId: "tile-op-s1",
      blob: null,
      observedAt: env.clock(),
      message: null,
      billing: null,
      flowVideoStage: "download_pending",
    };
    const olderStaleGen: ExecutionObservation = {
      observationId: newAgentId("obs"),
      attemptId: att1.id,
      state: "running",
      providerTaskId: "tile-op-s1",
      blob: null,
      observedAt: "2026-12-01T00:00:00.500Z", // 明显早于 newerDl，但后入库
      message: null,
      billing: null,
      flowVideoStage: "generating_bound",
    };
    env.db.prepare("INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES(?,?,?,0)")
      .run(att1.id, digestOf(newerDl), canonicalJson(newerDl));
    env.db.prepare("INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES(?,?,?,0)")
      .run(att1.id, digestOf(olderStaleGen), canonicalJson(olderStaleGen));

    // 新 worker 跨租约接管（租约过期后 epoch+1）：必须先消费 S1 download_pending 完成 S1，再复用原 att2 提交 S2
    const resumedWorker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, prepPort, { leaseMs: 10_000 });
    try {
      await stepPolls(resumedWorker, env, 4, 15_000);
      assert.equal(runRow(env.db, prepRun.runId).state, "succeeded");
      assert.equal(attemptsFor(env.db, prepRun.runId).length, 2, "prepare 恢复绝不可新建重复 attempt");
      assert.deepEqual(
        prepTrace,
        [`S:op-s1:${att1.id}`, "Q:op-s1", `S:op-s2:${att2.id}`, "Q:op-s2"],
        `乱序迟到观测不得冲掉 download_pending，且须复用原 att2，实际 ${JSON.stringify(prepTrace)}`,
      );
    } finally {
      await resumedWorker.close();
    }

    // 2) 跨租约公平轮查交接：Worker A 提交 S1/S2 并查 S1 后停机；Worker B 接管后依赖持久化 ledger_observations 先查 S2
    const handoffRun = env.seedFlowRun({ id: "run-handoff", seq: 2, shotCount: 2 });
    const hTrace: string[] = [];
    let qH1 = 0;
    let qH2 = 0;
    const hPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        hTrace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        hTrace.push(`Q:${query.operationId}`);
        if (query.operationId === "op-s1") {
          qH1++;
          if (qH1 === 1) {
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "running",
              providerTaskId: "tile-op-s1",
              blob: null,
              observedAt: env.clock(),
              message: null,
              billing: null,
              flowVideoStage: "generating_bound",
            };
          }
        } else {
          qH2++;
        }
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };
    const wA = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, hPort, { leaseMs: 10_000 });
    try {
      await stepPolls(wA, env, 3, 1_000); // S1, S2, Q1
      assert.deepEqual(hTrace, ["S:op-s1", "S:op-s2", "Q:op-s1"]);
    } finally {
      await wA.close();
    }
    const wB = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, hPort, { leaseMs: 10_000 });
    try {
      await stepPolls(wB, env, 3, 15_000); // 跨租约接管：应先查 Q2，再查 Q1 收敛
      assert.equal(runRow(env.db, handoffRun.runId).state, "succeeded");
      assert.deepEqual(hTrace, ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s2", "Q:op-s1"]);
      assert.equal(qH2, 1);
    } finally {
      await wB.close();
    }

    // 3) 提交前预算复查：S1 实际账单超额占满 maxSpend 时，不得交错提交 S2，且等 S1 完成后报 BUDGET_EXHAUSTED
    const budgetRun = env.seedFlowRun({ id: "run-budget-recheck", seq: 3, shotCount: 2, maxSpendMinor: 2000 });
    const bTrace: string[] = [];
    const bPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        bTrace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: {
            kind: "authoritative",
            billingFactId: `bf-over-${input.attemptId}`,
            sourceRevision: "1",
            netAmount: { currency: "CNY", amountMinor: 1500 }, // 剩余仅 500 < S2 的 1000
            final: false,
            evidenceId: `ev-over-${input.attemptId}-1`,
          },
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        bTrace.push(`Q:${query.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: {
            kind: "authoritative",
            billingFactId: `bf-over-${query.attemptId}`,
            sourceRevision: "2",
            netAmount: { currency: "CNY", amountMinor: 1500 },
            final: true,
            evidenceId: `ev-over-${query.attemptId}-2`,
          },
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };
    const wBgt = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, bPort);
    try {
      await stepPolls(wBgt, env, 4, 1_000);
      assert.deepEqual(bTrace, ["S:op-s1", "Q:op-s1"], "剩余额度不足时不得交错或提交 S2");
      assert.equal(operationsFor(env.db, budgetRun.runId).find(o => o.id === "op-s1")!.state, "succeeded");
      const bRun = runRow(env.db, budgetRun.runId);
      assert.equal(bRun.state, "failed");
      assert.equal(JSON.parse(bRun.issue_json!).code, "BUDGET_EXHAUSTED");
    } finally {
      await wBgt.close();
    }

    // 4) after-submit-started 崩溃在 S2：重启后优先查回 S2（不重发 S2、不新发 S3），收敛后全部完成
    const subCrashRun = env.seedFlowRun({ id: "run-sub-started-crash", seq: 4, shotCount: 3 });
    const scTrace: string[] = [];
    let scSubmitN = 0;
    const scPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        scSubmitN++;
        scTrace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        scTrace.push(`Q:${query.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `tile-${query.operationId}`,
          blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
          observedAt: env.clock(),
          message: null,
          billing: settledBilling(query.attemptId),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };
    const scCrashWorker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, scPort, {
      leaseMs: 10_000,
      crash: point => {
        if (point === "after-submit-started" && scSubmitN === 1) throw new Error("crash after S2 submit_started");
      },
    });
    try {
      await stepPolls(scCrashWorker, env, 1, 1_000); // S1 submitted
      env.advanceMs(1_000);
      await assert.rejects(() => scCrashWorker.pollOnce(), /crash after S2 submit_started/);
    } finally {
      await scCrashWorker.close();
    }
    const scResumed = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, scPort, { leaseMs: 10_000 });
    try {
      // 重启首轮必须优先查回无观测的 S2（Q:op-s2），严禁重发 S2 或提前发 S3
      await stepPolls(scResumed, env, 1, 15_000);
      assert.deepEqual(scTrace, ["S:op-s1", "Q:op-s2"]);
      // 随后收尾 S1 与 S3
      await stepPolls(scResumed, env, 5, 15_000);
      assert.equal(runRow(env.db, subCrashRun.runId).state, "succeeded");
      assert.equal(scTrace.filter(x => x === "S:op-s2").length, 0, "submit_started 崩溃后绝不可重发 S2");
      assert.ok(scTrace.includes("S:op-s3"));
    } finally {
      await scResumed.close();
    }

    // 5) prepare 崩溃后若 S1 失败：重启须撤销 prepared S2（永不提交 S2）并结 failed 终态
    const prepFailRun = env.seedFlowRun({ id: "run-prep-fail", seq: 5, shotCount: 2 });
    const pfTrace: string[] = [];
    let pfSubN = 0;
    const pfPort: MediaExecutionPort = {
      reconcileTerminalBilling: false,
      queryRequiresProviderTaskId: false,
      async submit(input): Promise<ExecutionObservation> {
        pfSubN++;
        pfTrace.push(`S:${input.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `tile-${input.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: null,
          billing: null,
          flowVideoStage: "generating_bound",
        };
      },
      async query(query): Promise<ExecutionObservation> {
        pfTrace.push(`Q:${query.operationId}`);
        return {
          observationId: newAgentId("obs"),
          attemptId: query.attemptId,
          state: "failed",
          providerTaskId: `tile-${query.operationId}`,
          blob: null,
          observedAt: env.clock(),
          message: "远端生成失败。",
          billing: settledBilling(query.attemptId, 0),
        };
      },
      async cancel() { throw new Error("must not cancel"); },
    };
    const pfCrash = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, pfPort, {
      leaseMs: 10_000,
      crash: point => {
        if (point === "after-attempt-prepared" && pfSubN === 1) throw new Error("crash after S2 prep");
      },
    });
    try {
      await stepPolls(pfCrash, env, 1, 1_000);
      env.advanceMs(1_000);
      await assert.rejects(() => pfCrash.pollOnce(), /crash after S2 prep/);
    } finally {
      await pfCrash.close();
    }
    // 注入 S1 的失败未应用观测
    const pfAtt1 = attemptsFor(env.db, prepFailRun.runId).find(a => a.operation_id === "op-s1")!;
    const pfFailObs: ExecutionObservation = {
      observationId: newAgentId("obs"),
      attemptId: pfAtt1.id,
      state: "failed",
      providerTaskId: "tile-op-s1",
      blob: null,
      observedAt: env.clock(),
      message: "首镜失败。",
      billing: settledBilling(pfAtt1.id, 0),
    };
    env.db.prepare("INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES(?,?,?,0)")
      .run(pfAtt1.id, digestOf(pfFailObs), canonicalJson(pfFailObs));
    const pfResumed = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, pfPort, { leaseMs: 10_000 });
    try {
      await stepPolls(pfResumed, env, 2, 15_000);
      assert.equal(runRow(env.db, prepFailRun.runId).state, "failed");
      assert.deepEqual(pfTrace, ["S:op-s1"], "S1 失败后 prepared S2 必须被撤销，严禁提交");
      const pfAtt2 = attemptsFor(env.db, prepFailRun.runId).find(a => a.operation_id === "op-s2")!;
      assert.equal(pfAtt2.state, "cancelled");
    } finally {
      await pfResumed.close();
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-9：proposal 过期或下一镜 externalQuote 过期时禁止交错，保持先收敛在途镜", async () => {
  const env = await createFlowHarness("2026-12-01T00:00:00.000Z");
  try {
    const cases = [
      { id: "run-prop-expired", seq: 1, proposalExpiresAt: "2026-12-01T00:00:05.000Z", quoteExpiresAt: "2026-12-01T01:00:00.000Z" },
      { id: "run-quote-expired", seq: 2, proposalExpiresAt: "2026-12-01T01:00:00.000Z", quoteExpiresAt: "2026-12-01T00:00:05.000Z" },
    ];
    for (const tc of cases) {
      const envCase = await createFlowHarness("2026-12-01T00:00:00.000Z");
      try {
        const { runId } = envCase.seedFlowRun({
          id: tc.id,
          seq: tc.seq,
          shotCount: 2,
          proposalExpiresAt: tc.proposalExpiresAt,
          quoteExpiresAt: tc.quoteExpiresAt,
        });
        const trace: string[] = [];
        const port: MediaExecutionPort = {
          reconcileTerminalBilling: false,
          queryRequiresProviderTaskId: false,
          async submit(input): Promise<ExecutionObservation> {
            trace.push(`S:${input.operationId}`);
            return {
              observationId: newAgentId("obs"),
              attemptId: input.attemptId,
              state: "running",
              providerTaskId: `tile-${input.operationId}`,
              blob: null,
              observedAt: envCase.clock(),
              message: null,
              billing: null,
              flowVideoStage: "generating_bound",
            };
          },
          async query(query): Promise<ExecutionObservation> {
            trace.push(`Q:${query.operationId}`);
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "succeeded",
              providerTaskId: `tile-${query.operationId}`,
              blob: { id: envCase.clipBlob.id, digest: envCase.clipBlob.digest, mimeType: "video/mp4" },
              observedAt: envCase.clock(),
              message: null,
              billing: settledBilling(query.attemptId),
            };
          },
          async cancel() { throw new Error("must not cancel"); },
        };
        const worker = new ProductionWorker(envCase.db, envCase.clock, envCase.hub, envCase.blobs, port);
        try {
          // Turn 1 @ +1s（未过期）：提交 S1
          await stepPolls(worker, envCase, 1, 1_000);
          // 推进到 +10s（已超过 00:00:05 有效期）：Turn 2 绝不得交错发 S2，必须查 Q:op-s1
          await stepPolls(worker, envCase, 1, 9_000);
          assert.deepEqual(trace, ["S:op-s1", "Q:op-s1"], `${tc.id} 过期后不得交错提交 S2`);
          assert.equal(operationsFor(envCase.db, runId).find(o => o.id === "op-s1")!.state, "succeeded");
        } finally {
          await worker.close();
        }
      } finally {
        await envCase.close();
      }
    }
  } finally {
    await env.close();
  }
});

it("Flow有限交错-10：他镜HD/收片后须先原单刷新剩余镜（失败停发保原片、新证据可续发、时钟陈旧与重复摘要防死循环）", async () => {
  // 1) 真实失败序列：S0, S1, Q0(HD 90s..157s), Q0(succeeded + 1080p入库) -> 必须先查 Q1 -> Q1 失败 -> 严禁发 S2，原片 S0 完整保留
  {
    const env = await createFlowHarness("2026-12-01T00:00:00.000Z");
    try {
      const mp4Shot1 = env.blobs.persist(OWNER, CONV, Buffer.from("shot-1-real-1080p-mp4"), "video/mp4", 15_000);
      const { runId } = env.seedFlowRun({ id: "run-hd-then-s1-fail", seq: 1, shotCount: 3 });
      const trace: string[] = [];
      let qS1 = 0;

      const port: MediaExecutionPort = {
        reconcileTerminalBilling: false,
        queryRequiresProviderTaskId: false,
        async submit(input): Promise<ExecutionObservation> {
          trace.push(`S:${input.operationId}`);
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "running",
            providerTaskId: `tile-${input.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        },
        async query(query): Promise<ExecutionObservation> {
          trace.push(`Q:${query.operationId}`);
          if (query.operationId === "op-s1") {
            qS1++;
            if (qS1 <= 2) {
              return {
                observationId: newAgentId("obs"),
                attemptId: query.attemptId,
                state: "running",
                providerTaskId: "tile-op-s1",
                blob: null,
                observedAt: env.clock(),
                message: null,
                billing: null,
                flowVideoStage: "download_pending",
              };
            }
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "succeeded",
              providerTaskId: "tile-op-s1",
              blob: { id: mp4Shot1.id, digest: mp4Shot1.digest, mimeType: "video/mp4" },
              observedAt: env.clock(),
              message: null,
              billing: settledBilling(query.attemptId),
            };
          }
          // Q1 刷新发现 S1 在高清期间已失败/拒单
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "failed",
            providerTaskId: "tile-op-s2",
            blob: null,
            observedAt: env.clock(),
            message: "高清期间另一镜已拒单。",
            billing: settledBilling(query.attemptId, 0),
          };
        },
        async cancel() { throw new Error("must not cancel"); },
      };

      const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
      try {
        await stepPolls(worker, env, 2, 1_000); // S0, S1
        await stepPolls(worker, env, 1, 8_000); // Q0(download_pending @ +10s)
        await stepPolls(worker, env, 1, 90_000); // Q0(download_pending @ +100s)
        await stepPolls(worker, env, 1, 57_000); // Q0(succeeded + MP4入库 @ +157s)
        await stepPolls(worker, env, 2, 1_000); // 必须先 Q1(failed)，绝不发 S2
        assert.deepEqual(
          trace,
          ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s1", "Q:op-s1", "Q:op-s2"],
          `S0 高清入库后必须先刷新 S1；发现失败后严禁新发 S2，实际 ${JSON.stringify(trace)}`,
        );
        assert.equal(runRow(env.db, runId).state, "failed");
        const ops = operationsFor(env.db, runId);
        assert.equal(ops.find(o => o.id === "op-s1")!.state, "succeeded");
        assert.equal(ops.find(o => o.id === "op-s1")!.output_blob_id, mp4Shot1.id, "已入库原片必须保留");
        assert.ok(ops.find(o => o.id === "op-s1")!.output_revision_id !== null);
        assert.equal(ops.find(o => o.id === "op-s2")!.state, "failed");
        assert.equal(ops.find(o => o.id === "op-s3")!.state, "cancelled");
        assert.equal(attemptsFor(env.db, runId).filter(a => a.operation_id === "op-s3").length, 0);
      } finally {
        await worker.close();
      }
    } finally {
      await env.close();
    }
  }

  // 2) 正例 + 跨重启持久化：S0 HD(157s)入库后重启 worker -> 仍须先刷新 S1，获新 generating_bound 后才续发 S2，三镜各异 MP4 全部入库
  {
    const env = await createFlowHarness("2026-12-01T00:00:00.000Z");
    try {
      const mp4s = [
        env.blobs.persist(OWNER, CONV, Buffer.from("mp4-shot-1-hd"), "video/mp4", 15_000),
        env.blobs.persist(OWNER, CONV, Buffer.from("mp4-shot-2-hd"), "video/mp4", 15_000),
        env.blobs.persist(OWNER, CONV, Buffer.from("mp4-shot-3-hd"), "video/mp4", 15_000),
      ];
      const blobByOp: Record<string, { id: string; digest: string }> = {
        "op-s1": mp4s[0]!,
        "op-s2": mp4s[1]!,
        "op-s3": mp4s[2]!,
      };
      const { runId } = env.seedFlowRun({ id: "run-hd-refresh-continue", seq: 2, shotCount: 3 });
      const trace: string[] = [];
      const qCount = new Map<string, number>();

      const port: MediaExecutionPort = {
        reconcileTerminalBilling: false,
        queryRequiresProviderTaskId: false,
        async submit(input): Promise<ExecutionObservation> {
          trace.push(`S:${input.operationId}`);
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "running",
            providerTaskId: `tile-${input.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        },
        async query(query): Promise<ExecutionObservation> {
          trace.push(`Q:${query.operationId}`);
          const n = (qCount.get(query.operationId) ?? 0) + 1;
          qCount.set(query.operationId, n);
          if (query.operationId === "op-s1" && n === 1) {
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "running",
              providerTaskId: "tile-op-s1",
              blob: null,
              observedAt: env.clock(),
              message: null,
              billing: null,
              flowVideoStage: "download_pending",
            };
          }
          if (query.operationId === "op-s2" && n === 1) {
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "running",
              providerTaskId: "tile-op-s2",
              blob: null,
              observedAt: env.clock(),
              message: null,
              billing: null,
              flowVideoStage: "generating_bound",
            };
          }
          const b = blobByOp[query.operationId]!;
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: `tile-${query.operationId}`,
            blob: { id: b.id, digest: b.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        },
        async cancel() { throw new Error("must not cancel"); },
      };

      const w1 = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port, { leaseMs: 10_000 });
      try {
        await stepPolls(w1, env, 2, 1_000); // S0, S1
        await stepPolls(w1, env, 1, 90_000); // Q0(download_pending)
        await stepPolls(w1, env, 1, 67_000); // Q0(succeeded)
      } finally {
        await w1.close();
      }
      // 重启换新 worker 接管，验证结构化持久化判定不依赖进程内存
      const w2 = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port, { leaseMs: 10_000 });
      try {
        await stepPolls(w2, env, 1, 15_000); // 必须先刷新 Q1(fresh generating_bound)
        assert.deepEqual(trace, ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s1", "Q:op-s2"]);
        await stepPolls(w2, env, 5, 1_000); // 新证据确认后才发 S2，随后全部收敛成功
        assert.deepEqual(
          trace.slice(0, 6),
          ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s1", "Q:op-s2", "S:op-s3"],
        );
        assert.equal(runRow(env.db, runId).state, "succeeded");
        const ops = operationsFor(env.db, runId);
        assert.equal(ops.find(o => o.id === "op-s1")!.output_blob_id, mp4s[0]!.id);
        assert.equal(ops.find(o => o.id === "op-s2")!.output_blob_id, mp4s[1]!.id);
        assert.equal(ops.find(o => o.id === "op-s3")!.output_blob_id, mp4s[2]!.id);
      } finally {
        await w2.close();
      }
    } finally {
      await env.close();
    }
  }

  // 3) 刷新剩余镜发现其已进入 download_pending -> 严禁发 S2，先独占完成 S1 再发 S2
  {
    const env = await createFlowHarness("2026-12-01T00:00:00.000Z");
    try {
      const { runId } = env.seedFlowRun({ id: "run-hd-then-s1-hd", seq: 3, shotCount: 3 });
      const trace: string[] = [];
      const qCount = new Map<string, number>();

      const port: MediaExecutionPort = {
        reconcileTerminalBilling: false,
        queryRequiresProviderTaskId: false,
        async submit(input): Promise<ExecutionObservation> {
          trace.push(`S:${input.operationId}`);
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "running",
            providerTaskId: `tile-${input.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        },
        async query(query): Promise<ExecutionObservation> {
          trace.push(`Q:${query.operationId}`);
          const n = (qCount.get(query.operationId) ?? 0) + 1;
          qCount.set(query.operationId, n);
          if ((query.operationId === "op-s1" || query.operationId === "op-s2") && n === 1) {
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "running",
              providerTaskId: `tile-${query.operationId}`,
              blob: null,
              observedAt: env.clock(),
              message: null,
              billing: null,
              flowVideoStage: "download_pending",
            };
          }
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: `tile-${query.operationId}`,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        },
        async cancel() { throw new Error("must not cancel"); },
      };

      const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
      try {
        await stepPolls(worker, env, 9, 1_000);
        assert.equal(runRow(env.db, runId).state, "succeeded");
        assert.deepEqual(
          trace,
          ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s1", "Q:op-s2", "Q:op-s2", "S:op-s3", "Q:op-s3"],
          `S1 刷新观察到 download_pending 后绝不能发 S2，须等 S1 收片后再发 S2，实际 ${JSON.stringify(trace)}`,
        );
      } finally {
        await worker.close();
      }
    } finally {
      await env.close();
    }
  }

  // 4) 无他镜 HD 但当前证据比时钟明显陈旧（>30s）-> 先刷新一次确认 generating_bound 再发下一镜
  {
    const env = await createFlowHarness("2026-12-01T00:00:00.000Z");
    try {
      const { runId } = env.seedFlowRun({ id: "run-clock-stale", seq: 4, shotCount: 2 });
      const trace: string[] = [];
      const qCount = new Map<string, number>();

      const port: MediaExecutionPort = {
        reconcileTerminalBilling: false,
        queryRequiresProviderTaskId: false,
        async submit(input): Promise<ExecutionObservation> {
          trace.push(`S:${input.operationId}`);
          return {
            observationId: newAgentId("obs"),
            attemptId: input.attemptId,
            state: "running",
            providerTaskId: `tile-${input.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
        },
        async query(query): Promise<ExecutionObservation> {
          trace.push(`Q:${query.operationId}`);
          const n = (qCount.get(query.operationId) ?? 0) + 1;
          qCount.set(query.operationId, n);
          if (query.operationId === "op-s1" && n === 1) {
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "running",
              providerTaskId: "tile-op-s1",
              blob: null,
              observedAt: env.clock(),
              message: null,
              billing: null,
              flowVideoStage: "generating_bound",
            };
          }
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: `tile-${query.operationId}`,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        },
        async cancel() { throw new Error("must not cancel"); },
      };

      const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
      try {
        await stepPolls(worker, env, 1, 1_000); // S0 @ +1s
        await stepPolls(worker, env, 1, 35_000); // +36s：证据陈旧 >30s，必须先刷新 Q0
        assert.deepEqual(trace, ["S:op-s1", "Q:op-s1"]);
        await stepPolls(worker, env, 1, 1_000); // 新证据确认后才发 S1
        assert.deepEqual(trace, ["S:op-s1", "Q:op-s1", "S:op-s2"]);
        await stepPolls(worker, env, 3, 1_000);
        assert.equal(runRow(env.db, runId).state, "succeeded");
      } finally {
        await worker.close();
      }
    } finally {
      await env.close();
    }
  }

  // 5) 重复无变化观测防死循环：若刷新返回完全相同的陈旧摘要观测，单轮仅查询一次不死循环，亦不误放行 S2，直至收敛
  {
    const env = await createFlowHarness("2026-12-01T00:00:00.000Z");
    try {
      const { runId } = env.seedFlowRun({ id: "run-dup-obs-no-loop", seq: 5, shotCount: 3 });
      const trace: string[] = [];
      let qS1 = 0;
      let qS2 = 0;
      let s2InitialObs: ExecutionObservation | null = null;

      const port: MediaExecutionPort = {
        reconcileTerminalBilling: false,
        queryRequiresProviderTaskId: false,
        async submit(input): Promise<ExecutionObservation> {
          trace.push(`S:${input.operationId}`);
          const obs: ExecutionObservation = {
            observationId: `obs-fixed-sub-${input.operationId}`,
            attemptId: input.attemptId,
            state: "running",
            providerTaskId: `tile-${input.operationId}`,
            blob: null,
            observedAt: env.clock(),
            message: null,
            billing: null,
            flowVideoStage: "generating_bound",
          };
          if (input.operationId === "op-s2") s2InitialObs = obs;
          return obs;
        },
        async query(query): Promise<ExecutionObservation> {
          trace.push(`Q:${query.operationId}`);
          if (query.operationId === "op-s1") {
            qS1++;
            if (qS1 === 1) {
              return {
                observationId: newAgentId("obs"),
                attemptId: query.attemptId,
                state: "running",
                providerTaskId: "tile-op-s1",
                blob: null,
                observedAt: env.clock(),
                message: null,
                billing: null,
                flowVideoStage: "download_pending",
              };
            }
            return {
              observationId: newAgentId("obs"),
              attemptId: query.attemptId,
              state: "succeeded",
              providerTaskId: "tile-op-s1",
              blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
              observedAt: env.clock(),
              message: null,
              billing: settledBilling(query.attemptId),
            };
          }
          if (query.operationId === "op-s2") {
            qS2++;
            if (qS2 <= 3) {
              // 连续 3 轮回放与提交时完全一致的陈旧摘要观测（INSERT OR IGNORE 不新增行）
              return s2InitialObs!;
            }
          }
          return {
            observationId: newAgentId("obs"),
            attemptId: query.attemptId,
            state: "succeeded",
            providerTaskId: `tile-${query.operationId}`,
            blob: { id: env.clipBlob.id, digest: env.clipBlob.digest, mimeType: "video/mp4" },
            observedAt: env.clock(),
            message: null,
            billing: settledBilling(query.attemptId),
          };
        },
        async cancel() { throw new Error("must not cancel"); },
      };

      const worker = new ProductionWorker(env.db, env.clock, env.hub, env.blobs, port);
      try {
        await stepPolls(worker, env, 4, 1_000); // S0, S1, Q0(HD), Q0(succeeded)
        await stepPolls(worker, env, 3, 1_000); // 3 轮各自恰查一次 Q1（无同步死循环），严禁发 S2
        assert.deepEqual(
          trace,
          ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s1", "Q:op-s2", "Q:op-s2", "Q:op-s2"],
          `重复陈旧观测不得死循环亦不得凭旧证据发 S2，实际 ${JSON.stringify(trace)}`,
        );
        // 第 4 次 Q1 返回 succeeded -> 随后正常提交并完成 S2
        await stepPolls(worker, env, 4, 1_000);
        assert.equal(runRow(env.db, runId).state, "succeeded");
        assert.deepEqual(
          trace,
          ["S:op-s1", "S:op-s2", "Q:op-s1", "Q:op-s1", "Q:op-s2", "Q:op-s2", "Q:op-s2", "Q:op-s2", "S:op-s3", "Q:op-s3"],
        );
      } finally {
        await worker.close();
      }
    } finally {
      await env.close();
    }
  }
});
