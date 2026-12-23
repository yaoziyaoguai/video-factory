import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AgentService } from "../src/server/agent/agent-service.js";
import { getRequestRow } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import {
  ConversationRunnerRegistry,
  DEFAULT_LOCAL_RENDER_WAIT_MS,
} from "../src/server/agent/executor.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools, type ActiveRequestContext } from "../src/server/agent/pi-tools.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { MessageInput } from "../src/shared/agent/generated/contracts.js";

const OWNER_ID = "local-owner";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function chatInput(text: string): MessageInput {
  return {
    commandId: newAgentId("cmd"),
    text,
    mode: "new",
    target: null,
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
  };
}

async function waitIdle(db: AgentDatabase, conversationId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = db.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (busy === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function seedLocalRunningRun(
  db: AgentDatabase,
  params: {
    ownerId: string;
    conversationId: string;
    workId: string;
    requestId: string;
    runId: string;
    now: string;
    leaseOwner: string;
    leaseUntil: string;
  },
): void {
  const snapshotId = newAgentId("snp");
  const spec = {
    type: "local_creation",
    workId: params.workId,
    title: "本地渲染测试片",
    scope: "P6 read_run 事件等待与续租验收",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [],
    finalOutput: { operationId: "op-1", outputSlot: "final" },
    requestSource: { requestId: params.requestId, messageId: "msg-src" },
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapshotId, JSON.stringify(spec), `dig-${params.runId}`, params.now);
  const seq = db.prepare(
    "SELECT COALESCE(MAX(created_seq), 0) + 1 FROM production_runs WHERE conversation_id = ?",
  ).pluck().get(params.conversationId) as number;
  db.prepare(
    `INSERT INTO production_runs(
      id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,
      frozen_target_json,state,lease_owner,lease_until,execution_epoch,created_seq,created_at,updated_at
    ) VALUES(?,?,?,?,?,NULL,?,?,NULL,'running',?,?,1,?,?,?)`,
  ).run(
    params.runId,
    params.ownerId,
    params.conversationId,
    params.workId,
    snapshotId,
    params.requestId,
    "本地渲染测试片",
    params.leaseOwner,
    params.leaseUntil,
    seq,
    params.now,
    params.now,
  );
}

function extractLastReadRunText(messages: readonly { role?: string; toolName?: string; content?: unknown }[]): string {
  const msg = [...messages].reverse().find(m => m.role === "toolResult" && m.toolName === "read_run");
  assert.ok(msg && Array.isArray(msg.content), "预期存在 read_run toolResult");
  return (msg.content as Array<{ type?: string; text?: string }>)
    .filter(b => b.type === "text" && typeof b.text === "string")
    .map(b => b.text!)
    .join("");
}

test("S25-P6-S1-C1: read_run 本轮本地渲染首读事件等待、worker 心跳续租静默续等、真过期 lease_lost 唤醒与总预算严格递减", { timeout: 30_000 }, async t => {
  assert.equal(DEFAULT_LOCAL_RENDER_WAIT_MS, 600_000);

  const root = await mkdtemp(path.join(tmpdir(), "s25-p6-read-run-wait-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = openAgentDatabase(root);
  const clock = () => new Date().toISOString();
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, root, clock);
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, () => OFFLINE_QUOTE_CATALOG, blobs, undefined, true);
  const skillPackages = new SkillPackages(root, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: root,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));
  const businessTools = new BusinessTools(
    db, clock, () => OFFLINE_QUOTE_CATALOG, undefined, blobs, undefined, production, undefined, false, undefined, edits,
  );

  let currentConvId = "";
  let currentWorkId = "";
  let activeRunId = "";
  let initialLeaseMs = 180;
  let overrideMaxWaitMs: number | undefined;
  let onFirstReadRunEnter: (() => void) | null = null;
  let readRunCallCount = 0;
  const observedWaitResults: Array<{ wokeBy: string; waitedMs: number }> = [];

  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const built = buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(s => s.baseDir),
    });
    return built.map(tool => {
      if (tool.name !== "read_run") return tool;
      return {
        ...tool,
        execute: async (id, params, sig, onUpd, ctx) => {
          readRunCallCount += 1;
          const callNo = readRunCallCount;
          if (callNo === 1 && holder.current) {
            const nowMs = Date.now();
            seedLocalRunningRun(db, {
              ownerId: OWNER_ID,
              conversationId: currentConvId,
              workId: currentWorkId,
              requestId: holder.current.requestId,
              runId: activeRunId,
              now: new Date(nowMs).toISOString(),
              leaseOwner: "worker-p6",
              leaseUntil: new Date(nowMs + initialLeaseMs).toISOString(),
            });
          }
          // 透传并记录真实 waitForLocalRenderRunChange 的唤醒原因与耗时（必要时注入测试短 maxWaitMs）
          const active = holder.current;
          const originalWaiter = active?.waitForLocalRenderRunChange;
          if (active && originalWaiter) {
            active.waitForLocalRenderRunChange = async opts => {
              const res = await originalWaiter({
                ...opts,
                ...(overrideMaxWaitMs !== undefined ? { maxWaitMs: overrideMaxWaitMs } : {}),
              });
              observedWaitResults.push(res);
              return res;
            };
          }
          if (callNo === 1 && onFirstReadRunEnter) {
            const trigger = onFirstReadRunEnter;
            onFirstReadRunEnter = null;
            trigger();
          }
          try {
            return await tool.execute(id, params, sig, onUpd, ctx);
          } finally {
            if (active && originalWaiter) {
              active.waitForLocalRenderRunChange = originalWaiter;
            }
          }
        },
      } satisfies ToolDefinition;
    });
  };

  const registry = new ConversationRunnerRegistry({
    db,
    clock,
    hub,
    host,
    blobs,
    productionAvailable: true,
    toolFactory,
    limits: { turnMs: 60_000 },
  });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p6-s1-c1" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false, importedSettings: [], retention, db, clock, hub, host, blobs, registry, edits,
    catalog: () => OFFLINE_QUOTE_CATALOG, models: models as never, defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(), skillPackages, displayName: "测试", production,
  });
  service.recover();
  t.after(async () => { await edits.close(); await service.close(); host.dispose(); if (db.open) db.close(); });

  // 核心回归 1：worker 心跳续租不误触发首个租约点假超时，单次 read_run 全程静默续等直出 succeeded 终态
  {
    const conv = service.createConversation(OWNER_ID, { commandId: "cmd-p6-renew", title: "心跳续租静默续等" }).conversation;
    const work = createWork(db, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "续租测试作品");
    currentConvId = conv.id;
    currentWorkId = work.id;
    activeRunId = "run-p6-renew";
    initialLeaseMs = 180;
    overrideMaxWaitMs = undefined;
    readRunCallCount = 0;
    observedWaitResults.length = 0;

    const timers: ReturnType<typeof setTimeout>[] = [];
    t.after(() => { for (const timer of timers) clearTimeout(timer); });

    onFirstReadRunEnter = () => {
      // 90ms 与 220ms 两次正常续租 lease_until（不改 state/revision），340ms 完成并广播
      timers.push(setTimeout(() => {
        if (!db.open) return;
        db.prepare("UPDATE production_runs SET lease_until = ? WHERE id = ?")
          .run(new Date(Date.now() + 260).toISOString(), activeRunId);
      }, 90));
      timers.push(setTimeout(() => {
        if (!db.open) return;
        db.prepare("UPDATE production_runs SET lease_until = ? WHERE id = ?")
          .run(new Date(Date.now() + 300).toISOString(), activeRunId);
      }, 220));
      timers.push(setTimeout(() => {
        if (!db.open) return;
        db.prepare("UPDATE production_runs SET state = 'succeeded', revision = revision + 1, updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), activeRunId);
        hub.notifyCommitted(conv.id);
      }, 340));
    };

    let readRunPayloadText = "";
    host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId }, { id: "tc-renew-1" })]),
      ctx => {
        readRunPayloadText = extractLastReadRunText(ctx.messages);
        return fauxAssistantMessage("单次 read_run 在两次心跳续租后直出 succeeded 终态。");
      },
    ]);

    const sent = await service.sendMessage(OWNER_ID, conv.id, chatInput("等待本地渲染完成"));
    await waitIdle(db, conv.id);
    assert.equal(getRequestRow(db, OWNER_ID, sent.receipt.requestId)?.state, "completed");
    assert.equal(readRunCallCount, 1, "单次 read_run 必须直接拿到终态，不允许在 180ms 租约点误报假超时");
    assert.equal(observedWaitResults.length, 1);
    assert.equal(observedWaitResults[0]?.wokeBy, "changed");
    assert.ok(
      observedWaitResults[0]!.waitedMs >= 300 && observedWaitResults[0]!.waitedMs < 1500,
      `应跨过 180ms 首个租约点并在 ~340ms 完成瞬间唤醒，实测=${observedWaitResults[0]!.waitedMs}ms`,
    );
    const parsed = JSON.parse(readRunPayloadText) as { state?: string; continuity?: unknown };
    assert.equal(parsed.state, "succeeded");
    assert.ok("continuity" in parsed, "终态必须返回完整快照含 continuity");
  }

  // 核心回归 2：worker 真正停止续租导致 lease_until 过期时立即以 lease_lost 唤醒，首读未变返完整快照、复查返压缩短文本
  {
    const conv = service.createConversation(OWNER_ID, { commandId: "cmd-p6-expire", title: "真过期租约立即唤醒" }).conversation;
    const work = createWork(db, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "过期租约作品");
    currentConvId = conv.id;
    currentWorkId = work.id;
    activeRunId = "run-p6-expire";
    initialLeaseMs = 120;
    overrideMaxWaitMs = undefined;
    readRunCallCount = 0;
    observedWaitResults.length = 0;
    onFirstReadRunEnter = null;

    let firstReadText = "";
    let secondReadText = "";
    host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId }, { id: "tc-exp-1" })]),
      ctx => {
        firstReadText = extractLastReadRunText(ctx.messages);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId }, { id: "tc-exp-2" })]);
      },
      ctx => {
        secondReadText = extractLastReadRunText(ctx.messages);
        return fauxAssistantMessage("检测到 worker 租约已过期，已及时唤醒汇报。");
      },
    ]);

    const sent = await service.sendMessage(OWNER_ID, conv.id, chatInput("检查无续租租约过期唤醒"));
    await waitIdle(db, conv.id);
    assert.equal(getRequestRow(db, OWNER_ID, sent.receipt.requestId)?.state, "completed");
    assert.equal(readRunCallCount, 2);
    assert.equal(observedWaitResults[0]?.wokeBy, "lease_lost");
    assert.ok(
      observedWaitResults[0]!.waitedMs >= 110 && observedWaitResults[0]!.waitedMs < 600,
      `未续租过期应在 ~120-350ms 内以 lease_lost 唤醒，实测=${observedWaitResults[0]!.waitedMs}ms`,
    );
    // 独审 P6-MUST-FIX-1：首读提前唤醒未变必须返回完整 JSON 快照，严禁缺字段短文本
    const firstParsed = JSON.parse(firstReadText) as { state?: string; continuity?: unknown; unchangedInTurn?: unknown };
    assert.equal(firstParsed.state, "running");
    assert.ok("continuity" in firstParsed, "首读未变提前唤醒必须返回完整快照含 continuity");
    assert.equal(firstParsed.unchangedInTurn, undefined, "首读未变严禁返回压缩短文本");
    // 第 2 次复查仍未变则走压缩短文本并携带 lease_lost 提示
    assert.equal(observedWaitResults[1]?.wokeBy, "lease_lost");
    const secondParsed = JSON.parse(secondReadText) as { unchangedInTurn?: boolean; wakeReason?: string };
    assert.equal(secondParsed.unchangedInTurn, true);
    assert.equal(secondParsed.wakeReason, "lease_lost");
  }

  // 核心回归 3：总预算 maxWaitMs 严格递减，即使 worker 每 80ms 持续续租也在总预算到期时准时 timeout 唤醒
  {
    const conv = service.createConversation(OWNER_ID, { commandId: "cmd-p6-budget", title: "总预算严格递减不重置" }).conversation;
    const work = createWork(db, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "预算封顶作品");
    currentConvId = conv.id;
    currentWorkId = work.id;
    activeRunId = "run-p6-budget";
    initialLeaseMs = 120;
    overrideMaxWaitMs = 260;
    readRunCallCount = 0;
    observedWaitResults.length = 0;

    let renewInterval: ReturnType<typeof setInterval> | null = null;
    t.after(() => { if (renewInterval) clearInterval(renewInterval); });
    onFirstReadRunEnter = () => {
      renewInterval = setInterval(() => {
        if (!db.open) return;
        db.prepare("UPDATE production_runs SET lease_until = ? WHERE id = ?")
          .run(new Date(Date.now() + 180).toISOString(), activeRunId);
      }, 80);
    };

    let firstReadText = "";
    host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId }, { id: "tc-bud-1" })]),
      ctx => {
        if (renewInterval) { clearInterval(renewInterval); renewInterval = null; }
        firstReadText = extractLastReadRunText(ctx.messages);
        return fauxAssistantMessage("已达单次等待预算上限，当前仍在后台渲染中。");
      },
    ]);

    const sent = await service.sendMessage(OWNER_ID, conv.id, chatInput("测试持续续租下总预算封顶"));
    await waitIdle(db, conv.id);
    assert.equal(getRequestRow(db, OWNER_ID, sent.receipt.requestId)?.state, "completed");
    assert.equal(readRunCallCount, 1);
    assert.equal(observedWaitResults.length, 1);
    assert.equal(observedWaitResults[0]?.wokeBy, "timeout", "持续续租时必须在总预算到期后以 timeout 唤醒");
    assert.ok(
      observedWaitResults[0]!.waitedMs >= 240 && observedWaitResults[0]!.waitedMs < 600,
      `总预算 260ms 不得因续租被无限延长，实测=${observedWaitResults[0]!.waitedMs}ms`,
    );
    const parsed = JSON.parse(firstReadText) as { state?: string; continuity?: unknown; unchangedInTurn?: unknown };
    assert.equal(parsed.state, "running");
    assert.ok("continuity" in parsed, "首读因预算 timeout 唤醒未变时同样必须返回完整快照");
    assert.equal(parsed.unchangedInTurn, undefined);
  }
});
