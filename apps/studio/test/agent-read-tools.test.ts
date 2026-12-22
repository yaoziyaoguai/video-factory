import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import type { FauxResponseStep, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assembleOfflineAgent, OFFLINE_QUOTE_CATALOG, type OfflineAgentAssembly } from "../src/server/agent/offline.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { toolIntentOf } from "./helpers/tool-args.js";
import type { ArtifactHead, ArtifactRevision, ProductionIntent, ToolListProduction } from "../src/shared/agent/generated/contracts.js";

// T2 只读事实与上下文索引（S1-02 / S1-03）：三个窄只读工具的范围核对、
// 无副作用、分页发现与 detail 事实；prepare 同请求同 args digest 重放。
// 只读调用前后业务表计数必须不变；失败/费用来自持久事实而不是模型猜测。

const origin = "http://127.0.0.1:4396";
let sequence = 0;
const cmd = () => `test-${++sequence}`;
const input = (text: string) => ({ commandId: cmd(), text, target: null, skillId: null, proposalRef: null, mode: "new" as const, steerRequestId: null });

function lastToolResult(context: TranscriptContext): string {
  const found = [...context.messages].reverse().find(message => message.role === "toolResult");
  if (!found) return "";
  const content = (found as { content?: { type: string; text?: string }[] }).content;
  return content ? content.map(block => block.text ?? "").join("\n") : JSON.stringify(found);
}

const deliverStep: FauxResponseStep = () => fauxAssistantMessage([
  fauxToolCall("deliver_artifacts", {
    items: [{ mode: "create", title: "山路", kind: "prompt", content: { format: "markdown", text: "清晨沿山路行进的固定镜头。" } }],
  }, { id: "call-deliver-1" }),
]);

interface Fixture {
  app: OfflineAgentAssembly;
  conversation: { id: string };
  artifact: ArtifactHead;
  revision: ArtifactRevision;
  close(): Promise<void>;
}

async function setup(media?: Parameters<typeof assembleOfflineAgent>[0]["media"], compaction = false): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-t2-"));
  // 本场景由供应商显式 overflow 触发恢复，窗口需容纳当前工具声明，避免先被 threshold 压缩抢占响应。
  // 与 closeout S1-06 同一校准：窗口放大到不被首轮工具清单（toolsAdded 携带全部 schema）撑破
  // threshold——本测验证的是显式超窗错误的恢复语义，不是容量逼近。
  const app = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, ...(media ? { media } : {}), ...(compaction ? { fauxContextWindow: 40_000, compaction: { reserveTokens: 3000, keepRecentTokens: 200 } } : {}) });
  const conversation = app.service.createConversation("local-owner", { commandId: cmd(), title: "只读工具" }).conversation;
  app.faux!.setResponses([deliverStep, fauxAssistantMessage("已交付。")]);
  await app.service.sendMessage("local-owner", conversation.id, input("给我 prompt"));
  await waitIdle(app, conversation.id);
  const artifact = app.service.snapshot("local-owner", conversation.id).artifacts.items[0]!;
  assert.ok(artifact, "源产物应已交付");
  const revision = app.service.readRevision("local-owner", artifact.id, artifact.revisionId);
  return { app, conversation, artifact, revision,
    close: async () => { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}

function speechSpec(artifact: ArtifactHead, revision: ArtifactRevision, title: string): ProductionIntent {
  return {
    workId: null, title,
    inputSources: [{ kind: "artifact_revision" as const, artifactId: artifact.id, revisionId: artifact.revisionId, digest: revision.digest }],
    reviewInputs: [], purpose: "production", scope: "独立配音提案",
    operations: [{ operationId: "voice", outputSlot: "voice", kind: "speech", model: OFFLINE_QUOTE_CATALOG["speech:faux-speech"].binding,
      inputs: [{ kind: "artifact_revision" as const, artifactId: artifact.id, revisionId: artifact.revisionId, digest: revision.digest }],
      maxCreateAttempts: 1, parameters: { voiceId: "narrator-main", format: "mp3" } }],
    finalOutput: { operationId: "voice", outputSlot: "voice" }, maxSpend: { currency: "CNY", amountMinor: 500 },
  };
}

async function waitIdle(app: OfflineAgentAssembly, conversationId: string) {
  for (let i = 0; i < 300 && app.service.snapshot("local-owner", conversationId).activeRequestId; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(app.service.snapshot("local-owner", conversationId).activeRequestId, null, "回合应已结束");
}

it("S1-02 只读工具：范围核对拒绝、无副作用、翻页发现与 detail 当前事实", async () => {
  const f = await setup(); let release = () => {}; try {
    const { app, conversation, artifact, revision } = f;
    const other = app.service.createConversation("local-owner", { commandId: cmd(), title: "另一会话" }).conversation;
    const tools = new BusinessTools(app.database, () => new Date().toISOString(), () => OFFLINE_QUOTE_CATALOG);
    const held = await holdRequest(app, conversation.id); release = held.release;
    const context = held.context;

    for (let index = 0; index < 12; index++) {
      await app.service.prepareProposal("local-owner", conversation.id, { commandId: cmd(), spec: speechSpec(artifact, revision, `提案 ${index + 1}`) });
    }

    const first = await tools.listProduction(context as never, { kind: "proposals" } as ToolListProduction);
    assert.equal(first.kind, "proposals");
    assert.equal(first.items.length, 10);
    assert.ok(first.nextCursor, "超过一页应有 nextCursor");
    assert.equal(first.items[0]!.title, "提案 12");
    const second = await tools.listProduction(context as never, { kind: "proposals", cursor: first.nextCursor! });
    assert.equal(second.items.length, 2);
    assert.equal(second.items[0]!.title, "提案 2");
    assert.equal(second.nextCursor, null);

    // detail：到期后 state 反映当前事实（不是创建时的快照）。
    const earliestId = second.items[1]!.id;
    app.database.prepare("UPDATE proposals SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(earliestId);
    app.service.sweepProposals();
    const detail = await tools.readProposal(context as never, { proposalId: earliestId });
    assert.equal(detail.state, "expired");

    // 范围拒绝：另一会话的对象、另一用户、不存在的 id、伪造/跨集合游标。
    // 另一会话先真实产出再准备，保持事实合法；跨会话读取必须拒绝。
    app.faux!.setResponses([deliverStep, fauxAssistantMessage("另一会话已交付。")]);
    await app.service.sendMessage("local-owner", other.id, input("再给我一份"));
    await waitIdle(app, other.id);
    const otherArtifact = app.service.snapshot("local-owner", other.id).artifacts.items[0]!;
    const otherProposal = (await app.service.prepareProposal("local-owner", other.id, { commandId: cmd(), spec: speechSpec(otherArtifact, app.service.readRevision("local-owner", otherArtifact.id, otherArtifact.revisionId), "别的会话") })).proposal;
    // 所有事实就绪；从这里开始只读，快照基准移到拒绝断言之前。
    const before = tableCounts(app);
    await assert.rejects(tools.readProposal(context as never, { proposalId: otherProposal.id }), (error: { code?: string }) => error.code === "NOT_FOUND");
    await assert.rejects(tools.readProposal({ ...context, actorId: "someone-else" } as never, { proposalId: earliestId }), (error: { code?: string }) => error.code === "REQUEST_NOT_RUNNING");
    await assert.rejects(tools.readRun(context as never, { runId: "run-does-not-exist" }), (error: { code?: string }) => error.code === "NOT_FOUND");
    await assert.rejects(tools.listProduction(context as never, { kind: "runs", cursor: first.nextCursor! }), (error: { code?: string }) => error.code === "FORBIDDEN");
    await assert.rejects(tools.listProduction(context as never, { kind: "proposals", cursor: "not-a-cursor" }), (error: { code?: string }) => error.code === "INVALID_INPUT");
    await assert.rejects(tools.listProduction({ ...context, actorId: "someone-else" } as never, { kind: "proposals" }), (error: { code?: string }) => error.code === "REQUEST_NOT_RUNNING");
    await assert.rejects(tools.readProposal({ ...context, executionEpoch: context.executionEpoch + 1 } as never, { proposalId: earliestId }), (error: { code?: string }) => error.code === "REQUEST_NOT_RUNNING");

    // 无副作用：所有只读断言（分页/detail/拒绝）前后业务表计数完全不变。
    assert.deepEqual(tableCounts(app), before);
    release(); await waitIdle(app, conversation.id);
    await assert.rejects(tools.listProduction(context as never, { kind: "proposals" }), (error: { code?: string }) => error.code === "REQUEST_NOT_RUNNING");
  } finally { release(); await f.close(); }
});

it("S1-03 已终态运行：Agent 通过 read_run 读到 issue 与费用口径，不猜免费", async () => {
  const f = await setup({ autoStart: true, delayMs: 0, outcome: "failed" }); try {
    const { app, conversation, artifact, revision } = f;
    const proposal = (await app.service.prepareProposal("local-owner", conversation.id, { commandId: cmd(), spec: speechSpec(artifact, revision, "山路配音") })).proposal;
    const admitted = app.service.acceptProposal("local-owner", proposal.id, { commandId: cmd(), proposalDigest: proposal.digest });
    const runId = admitted.run.id;
    for (let i = 0; i < 300; i++) {
      const run = app.service.getRun("local-owner", runId);
      if (["succeeded", "failed", "cancelled"].includes(run.state)) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    const run = app.service.getRun("local-owner", runId);
    assert.equal(run.state, "failed");
    assert.ok(run.issue, "失败运行应有 issue 事实");

    // 下一回合：模型用 read_run 核对事实后回答；回答内容回显工具结果。
    app.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: "call-read-run" })]),
      (context => fauxAssistantMessage(`制作事实：${lastToolResult(context)}`)) as FauxResponseStep,
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("刚才的制作怎么了，花了多少钱"));
    await waitIdle(app, conversation.id);
    const messages = app.service.snapshot("local-owner", conversation.id).messages.items;
    // 列表按创建序倒序：第一条 assistant 即最新回答。
    const answer = messages.find(message => message.role === "assistant");
    assert.ok(answer, "应有助手回答");
    assert.match(answer!.text, /failed/);
    assert.match(answer!.text, /pendingUnknownMinor|pending_reconciliation|issue/, "回答应引用失败/费用事实");
    assert.ok(!/免费/.test(answer!.text), "费用未核实时不能声称免费");
  } finally { await f.close(); }
});

it("S1-02 补充：prepare 只在宿主确认的原生恢复中回放，同请求正常新调用仍可新建", async () => {
  const f = await setup(); try {
    const { app, conversation, artifact, revision } = f;
    const tools = new BusinessTools(app.database, () => new Date().toISOString(), () => OFFLINE_QUOTE_CATALOG);
    // 打开一个真实运行中的回合（Faux 响应被门闸挂起），在回合内发起工具调用。
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    app.faux!.setResponses([async () => { await gate; return fauxAssistantMessage("回合收尾。"); }]);
    const { receipt } = await app.service.sendMessage("local-owner", conversation.id, input("占位回合")) as { status: number; receipt: { requestId: string } };
    for (let i = 0; i < 200 && app.service.snapshot("local-owner", conversation.id).activeRequestId !== receipt.requestId; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(app.service.snapshot("local-owner", conversation.id).activeRequestId, receipt.requestId, "回合应处于运行中");
    const epoch = (app.database.prepare("SELECT execution_epoch AS epoch FROM requests WHERE id=?").get(receipt.requestId) as { epoch: number }).epoch;
    const context = { actorId: "local-owner", conversationId: conversation.id, requestId: receipt.requestId, executionEpoch: epoch, target: null, toolCallId: "call-1" };
    const spec = speechSpec(artifact, revision, "重放检查");
    const first = await tools.prepareProduction(context as never, { spec });
    // Pi 重试换了 toolCallId、args 相同：回放原提案，不创建第二份。
    const replayed = await tools.prepareProduction({ ...context, toolCallId: "call-2", nativeRecovery: true } as never, { spec });
    assert.equal(replayed.id, first.id);
    assert.equal((app.database.prepare("SELECT COUNT(*) AS n FROM proposals WHERE conversation_id=?").get(conversation.id) as { n: number }).n, 1);
    const normal = await tools.prepareProduction({ ...context, toolCallId: "call-normal" } as never, { spec });
    assert.notEqual(normal.id, first.id, "普通工具循环不能被全请求去重吞掉");
    // args 不同（标题变化）：生成新的提案，而不是回放。
    const variant = await tools.prepareProduction({ ...context, toolCallId: "call-3" } as never, { spec: speechSpec(artifact, revision, "重放检查·改") });
    assert.notEqual(variant.id, first.id);
    release();
    await waitIdle(app, conversation.id);
  } finally { await f.close(); }
});

function tableCounts(app: OfflineAgentAssembly): Record<string, number> {
  const tables = ["proposals", "production_runs", "artifacts", "artifact_revisions", "tool_invocations", "events", "requests", "messages"];
  return Object.fromEntries(tables.map(table => [table, (app.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n]));
}

async function holdRequest(app: OfflineAgentAssembly, conversationId: string) {
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  app.faux!.setResponses([async () => { entered(); await gate; return fauxAssistantMessage("读取结束"); }]);
  const sent = await app.service.sendMessage("local-owner", conversationId, input("读取事实"));
  await ready;
  const requestId = sent.receipt.requestId;
  const row = app.database.prepare("SELECT execution_epoch FROM requests WHERE id=?").get(requestId) as { execution_epoch: number };
  return { release, context: { actorId: "local-owner", conversationId, requestId, executionEpoch: row.execution_epoch, target: null, toolCallId: "call-read" } };
}

it("S1-07 原生 overflow 恢复换 toolCallId，重复准备回放原提案而不受理制作", async () => {
  const f = await setup(undefined, true); try {
    const { app, conversation, artifact, revision } = f;
    const spec = speechSpec(artifact, revision, "原生恢复中的提案");
    const steps = [
      fauxAssistantMessage([fauxToolCall("prepare_production", { spec: JSON.parse(JSON.stringify(toolIntentOf(spec))) }, { id: "before-overflow" })]),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" }),
      fauxAssistantMessage([fauxToolCall("prepare_production", { spec: JSON.parse(JSON.stringify(toolIntentOf(spec))) }, { id: "after-overflow" })]),
      fauxAssistantMessage("仅准备提案，等待确认。"),
    ];
    let summaries = 0, recovered = false;
    app.service.hub().subscribeContextStatus(conversation.id, e => { if (e.reason === "overflow" && e.phase === "compacted" && e.willRetry) recovered = true; });
    const factory: FauxResponseStep = context => {
      app.faux!.appendResponses([factory]);
      if (!context.messages.some(m => m.role === "system" && JSON.stringify(m).includes("帧间 Frame"))) { summaries++; return fauxAssistantMessage("已准备一份提案，尚未确认制作。"); }
      assert.ok(steps.length); return steps.shift()!;
    };
    app.faux!.setResponses([factory]);
    await app.service.sendMessage("local-owner", conversation.id, input("准备提案后遇到超窗")); await waitIdle(app, conversation.id);
    assert.ok(recovered); assert.ok(summaries > 0);
    const snapshot = app.service.snapshot("local-owner", conversation.id);
    assert.equal(snapshot.proposals.items.length, 1); assert.equal(snapshot.runs.items.length, 0);
    assert.equal(snapshot.messages.items.find(m => m.role === "assistant")!.text, "仅准备提案，等待确认。");
    assert.equal((app.database.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_name='prepare_production'").get() as { n: number }).n, 2);
  } finally { await f.close(); }
});

it("read_run 同轮完全相同未完成运行去重：首次/变化/有产物/终态/未知/另轮仍完整，每次依法鉴权", async () => {
  const f = await setup({ autoStart: false, delayMs: 0 }); try {
    const { app, conversation, artifact, revision } = f;
    const other = app.service.createConversation("local-owner", { commandId: cmd(), title: "隔离会话" }).conversation;
    const proposal = (await app.service.prepareProposal("local-owner", conversation.id, { commandId: cmd(), spec: speechSpec(artifact, revision, "同轮去重测试") })).proposal;
    const runId = app.service.acceptProposal("local-owner", proposal.id, { commandId: cmd(), proposalDigest: proposal.digest }).run.id;
    // 将运行置为 running revision=2（模拟实测同轮本地单段未完成运行）
    app.database.prepare("UPDATE production_runs SET state='running', revision=2 WHERE id=?").run(runId);
    app.database.prepare("UPDATE production_operations SET state='running' WHERE run_id=?").run(runId);

    // 另一会话运行，用于验证去重后每次仍依法鉴权
    app.faux!.setResponses([deliverStep, fauxAssistantMessage("另一会话完成")]);
    await app.service.sendMessage("local-owner", other.id, input("另一会话草稿"));
    await waitIdle(app, other.id);
    const otherArt = app.service.snapshot("local-owner", other.id).artifacts.items[0]!;
    const otherProp = (await app.service.prepareProposal("local-owner", other.id, {
      commandId: cmd(),
      spec: speechSpec(otherArt, app.service.readRevision("local-owner", otherArt.id, otherArt.revisionId), "跨会话运行"),
    })).proposal;
    const otherRunId = app.service.acceptProposal("local-owner", otherProp.id, { commandId: cmd(), proposalDigest: otherProp.digest }).run.id;

    // 1) 同一回合连查 4 次 running revision=2 -> 第 1 次完整，第 2-4 次短状态；随后 revision 变 3 再查完整；跨会话仍拒
    const captured: string[] = [];
    const capturedErrors: boolean[] = [];
    const recordAndCall = (nextRunId: string, id: string): FauxResponseStep => ctx => {
      const tr = [...ctx.messages].reverse().find(m => m.role === "toolResult");
      if (tr) {
        captured.push(lastToolResult(ctx));
        capturedErrors.push(Boolean(tr.isError));
      }
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: nextRunId }, { id })]);
    };
    app.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: "rr-1" })]),
      recordAndCall(runId, "rr-2"),
      recordAndCall(runId, "rr-3"),
      recordAndCall(runId, "rr-4"),
      ctx => {
        captured.push(lastToolResult(ctx));
        capturedErrors.push(false);
        app.database.prepare("UPDATE production_runs SET revision=3 WHERE id=?").run(runId);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: "rr-5-rev3" })]);
      },
      recordAndCall(otherRunId, "rr-6-cross"),
      ctx => {
        const tr = [...ctx.messages].reverse().find(m => m.role === "toolResult");
        captured.push(lastToolResult(ctx));
        capturedErrors.push(Boolean(tr?.isError));
        return fauxAssistantMessage("后台仍在处理中，尚未交付。");
      },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("看看制作进度"));
    await waitIdle(app, conversation.id);

    assert.equal(captured.length, 6);
    const firstFull = captured[0]!;
    assert.ok(firstFull.includes('"continuity"') && firstFull.includes('"revision":2'), "第 1 次必须返回完整运行与 continuity");
    for (const i of [1, 2, 3]) {
      const shortRes = captured[i]!;
      assert.ok(shortRes.length < firstFull.length / 2, `第 ${i + 1} 次重复查询应显著缩短`);
      assert.ok(shortRes.includes(runId), "短状态须包含运行 ID");
      assert.match(shortRes, /running|进行中|0\/1/, "短状态须包含状态与进度");
      assert.match(shortRes, /无需再查/, "短状态须提示无需再查");
      assert.match(shortRes, /未完成.*已交付|严禁.*已交付/, "短状态须明确未完成不许说已交付");
    }
    assert.ok(captured[4]!.includes('"continuity"') && captured[4]!.includes('"revision":3'), "状态变化后必须恢复完整返回");
    assert.equal(capturedErrors[5], true, "同轮后续跨会话 read_run 仍须依法拒绝");

    // 2) 另起一轮：即使仍是 running revision=3，新回合第 1 次仍必须返回完整
    let nextTurnFirst = "";
    app.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: "rr-turn2-1" })]),
      ctx => { nextTurnFirst = lastToolResult(ctx); return fauxAssistantMessage("仍在进行中。"); },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("现在好了吗"));
    await waitIdle(app, conversation.id);
    assert.ok(nextTurnFirst.includes('"continuity"') && nextTurnFirst.includes('"revision":3'), "另轮首次必须返回完整");

    // 3) 有产物（running 但已产出媒体）、失败（failed+issue）、未知态（unknown）与终态（succeeded）同轮连查两次均返回完整，不压缩
    const blob = app.production!.blobs.persist("local-owner", conversation.id, Buffer.from("stub-audio"), "audio/mpeg", 1000);
    app.database.prepare("UPDATE production_runs SET state='running', revision=4 WHERE id=?").run(runId);
    app.database.prepare("UPDATE production_operations SET output_blob_id=? WHERE run_id=?").run(blob.id, runId);
    const withOutputPair: string[] = [];
    app.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: "rr-out-1" })]),
      ctx => { withOutputPair.push(lastToolResult(ctx)); return fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: "rr-out-2" })]); },
      ctx => { withOutputPair.push(lastToolResult(ctx)); return fauxAssistantMessage("已核对产物。"); },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("核对已有产物运行"));
    await waitIdle(app, conversation.id);
    assert.ok(withOutputPair[0]!.includes('"continuity"') && withOutputPair[1]!.includes('"continuity"'), "有产物时同轮重复查仍须完整返回");
    assert.equal(withOutputPair[1], withOutputPair[0]);

    app.database.prepare("UPDATE production_operations SET output_blob_id=NULL WHERE run_id=?").run(runId);
    for (const [state, issueJson, label] of [
      ["failed", JSON.stringify({ code: "PROVIDER_ERROR", message: "模拟失败" }), "失败态"],
      ["unknown", null, "未知态"],
      ["succeeded", null, "终态"],
    ] as const) {
      app.database.prepare("UPDATE production_runs SET state=?, issue_json=?, revision=5 WHERE id=?").run(state, issueJson, runId);
      const pair: string[] = [];
      app.faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: `rr-${state}-1` })]),
        ctx => { pair.push(lastToolResult(ctx)); return fauxAssistantMessage([fauxToolCall("read_run", { runId }, { id: `rr-${state}-2` })]); },
        ctx => { pair.push(lastToolResult(ctx)); return fauxAssistantMessage("已核对。"); },
      ]);
      await app.service.sendMessage("local-owner", conversation.id, input(`核对${label}`));
      await waitIdle(app, conversation.id);
      assert.ok(pair[0]!.includes('"continuity"') && pair[1]!.includes('"continuity"'), `${label} 同轮重复查仍须完整返回`);
      assert.equal(pair[1], pair[0], `${label} 两次均应保持完整`);
    }
  } finally { await f.close(); }
});

it("read_run 真实空转治理：本轮本地渲染重复未变事件短等减少上游请求，终态/steer/stop/lease丢失立即唤醒并重验授权，其他/未知不阻塞无限额", async () => {
  const f = await setup({ autoStart: false, delayMs: 0 }); try {
    const { app, conversation } = f;
    const seedInTurnLocalRun = (requestId: string, opts: { state?: string; revision?: number; leaseOwner?: string | null; leaseUntil?: string | null } = {}) => {
      const work = createWork(app.database, new Date().toISOString(), { ownerId: "local-owner", conversationId: conversation.id }, `本轮本地混剪作品-${++sequence}`);
      const runId = `run-local-${sequence}`;
      const snapId = `snp-local-${sequence}`;
      const now = new Date().toISOString();
      const spec = {
        type: "local_creation",
        workId: work.id,
        title: "本轮本地混剪",
        requestSource: { requestId, messageId: "msg-src" },
        scope: "本轮本地混剪",
        purpose: "draft",
        inputSources: [],
        reviewInputs: [],
        operations: [{
          operationId: "op-1",
          outputSlot: "final",
          inputs: [],
          kind: "render",
          model: null,
          parameters: { assembly: "ordered_concat", format: "mp4", width: 640, height: 360, fps: 24, audioMode: "none" },
          target: { groupId: "grp-1", itemId: "item-1", baseRevisionId: null },
        }],
        finalOutput: { operationId: "op-1", outputSlot: "final" },
      };
      app.database.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
        .run(snapId, JSON.stringify(spec), `dig-${sequence}`, now);
      const seq = (app.database.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM production_runs WHERE conversation_id=?").get(conversation.id) as { n: number }).n;
      app.database.prepare(
        `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,revision,lease_owner,lease_until,created_seq,created_at,updated_at)
         VALUES(?,?,?,?,?,NULL,?,?,NULL,?,?,?,?,?,?,?)`,
      ).run(
        runId, "local-owner", conversation.id, work.id, snapId, requestId, "本轮本地混剪",
        opts.state ?? "running", opts.revision ?? 2,
        opts.leaseOwner === undefined ? "worker-1" : opts.leaseOwner,
        opts.leaseUntil === undefined ? new Date(Date.now() + 60_000).toISOString() : opts.leaseUntil,
        seq, now, now,
      );
      app.database.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,?)")
        .run(runId, "op-1", JSON.stringify(spec.operations[0]), opts.state ?? "running");
      return runId;
    };

    // 1) 同轮自己受理的本地渲染：首读立即返回 running，重复未变进入事件短等并在真实状态推进到 succeeded 时立即唤醒，
    //    直接拿到终态完整 JSON，无需 4 次空转，上游模型调用仅 3 次（首查 -> 复查即拿终态 -> 终答）。
    let runId1 = "";
    let upstreamCalls1 = 0;
    let firstReadElapsedMs = 0;
    let secondReadStartedAt = 0;
    let secondReadElapsedMs = 0;
    const results1: string[] = [];
    app.faux!.setResponses([
      () => {
        upstreamCalls1 += 1;
        const activeReq = app.service.snapshot("local-owner", conversation.id).activeRequestId!;
        runId1 = seedInTurnLocalRun(activeReq);
        firstReadElapsedMs = Date.now();
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runId1 }, { id: "ev-rr-1" })]);
      },
      ctx => {
        upstreamCalls1 += 1;
        firstReadElapsedMs = Date.now() - firstReadElapsedMs;
        results1.push(lastToolResult(ctx));
        secondReadStartedAt = Date.now();
        setTimeout(() => {
          if (!app.database.open) return;
          app.database.prepare("UPDATE production_runs SET state='succeeded', revision=3 WHERE id=?").run(runId1);
          app.database.prepare("UPDATE production_operations SET state='succeeded' WHERE run_id=?").run(runId1);
          app.service.hub().notifyCommitted(conversation.id);
        }, 60);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runId1 }, { id: "ev-rr-2" })]);
      },
      ctx => {
        upstreamCalls1 += 1;
        secondReadElapsedMs = Date.now() - secondReadStartedAt;
        results1.push(lastToolResult(ctx));
        return fauxAssistantMessage("本地渲染已终态完成。");
      },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("盯着本轮本地渲染直到变化"));
    await waitIdle(app, conversation.id);

    assert.equal(upstreamCalls1, 3, "事件短等应在第二次 read_run 直接拿回终态，不空转多轮上游模型请求");
    assert.equal(results1.length, 2);
    assert.ok(firstReadElapsedMs < 500, `首读必须立即返回，实际 ${firstReadElapsedMs}ms`);
    assert.ok(results1[0]!.includes('"state":"running"') && results1[0]!.includes('"continuity"'), "首读须立即返回完整 running");
    assert.ok(results1[1]!.includes('"state":"succeeded"') && results1[1]!.includes('"revision":3') && results1[1]!.includes('"continuity"'), "复查须在事件唤醒后直接返回完整 succeeded 终态");
    assert.ok(secondReadElapsedMs >= 45 && secondReadElapsedMs < 1500, `复查应事件短等并立即唤醒，实际 ${secondReadElapsedMs}ms`);

    // 2) steer 立即唤醒：等待中收到同轮 steer 必须立刻唤醒，不误称完成，并让 Pi 紧接着处理 steer
    let runIdSteer = "";
    let steerWakeElapsedMs = 0;
    const steerResults: string[] = [];
    let sawSteerText = false;
    app.faux!.setResponses([
      () => {
        const activeReq = app.service.snapshot("local-owner", conversation.id).activeRequestId!;
        runIdSteer = seedInTurnLocalRun(activeReq);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdSteer }, { id: "st-rr-1" })]);
      },
      ctx => {
        steerResults.push(lastToolResult(ctx));
        const activeReq = app.service.snapshot("local-owner", conversation.id).activeRequestId!;
        steerWakeElapsedMs = Date.now();
        setTimeout(() => {
          void app.service.sendMessage("local-owner", conversation.id, {
            commandId: cmd(), text: "先别等了，改一下标题", target: null, skillId: null, proposalRef: null,
            mode: "steer", steerRequestId: activeReq,
          });
        }, 50);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdSteer }, { id: "st-rr-2" })]);
      },
      ctx => {
        steerWakeElapsedMs = Date.now() - steerWakeElapsedMs;
        steerResults.push(lastToolResult(ctx));
        sawSteerText = ctx.messages.some(m => m.role === "user" && JSON.stringify(m).includes("先别等了，改一下标题"));
        return fauxAssistantMessage("收到插话，后台仍在处理中，尚未完成。");
      },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("等渲染时可能会插话"));
    await waitIdle(app, conversation.id);
    assert.ok(steerWakeElapsedMs < 1200, `steer 必须立即唤醒等待，实际 ${steerWakeElapsedMs}ms`);
    assert.ok(sawSteerText, "steer 唤醒后 Pi 必须紧接着收到用户插话");
    assert.ok(steerResults[1]!.includes('"unchangedInTurn":true') && /未完成|仍在处理/.test(steerResults[1]!), "steer 唤醒不得误称已完成");

    // 3) lease 丢失立即唤醒：worker 释放/过期租约且仍 running 时必须立刻唤醒、重验授权，且绝不误称完成
    let runIdLease = "";
    let leaseWakeElapsedMs = 0;
    const leaseResults: string[] = [];
    app.faux!.setResponses([
      () => {
        const activeReq = app.service.snapshot("local-owner", conversation.id).activeRequestId!;
        runIdLease = seedInTurnLocalRun(activeReq);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdLease }, { id: "ls-rr-1" })]);
      },
      ctx => {
        leaseResults.push(lastToolResult(ctx));
        leaseWakeElapsedMs = Date.now();
        setTimeout(() => {
          if (!app.database.open) return;
          app.database.prepare("UPDATE production_runs SET lease_owner=NULL, lease_until='2020-01-01T00:00:00.000Z' WHERE id=?").run(runIdLease);
          app.service.hub().notifyCommitted(conversation.id);
        }, 50);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdLease }, { id: "ls-rr-2" })]);
      },
      ctx => {
        leaseWakeElapsedMs = Date.now() - leaseWakeElapsedMs;
        leaseResults.push(lastToolResult(ctx));
        return fauxAssistantMessage("租约变动，后台状态未终结，不能称已完成。");
      },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("检查租约丢失唤醒"));
    await waitIdle(app, conversation.id);
    assert.ok(leaseWakeElapsedMs < 1200, `lease 丢失必须立即唤醒，实际 ${leaseWakeElapsedMs}ms`);
    assert.ok(leaseResults[1]!.includes('"unchangedInTurn":true') && /严禁宣称已完成|未完成/.test(leaseResults[1]!), "lease 丢失绝不能误称完成");

    // 4) 暂停/停止（stopRequest）立即唤醒并终止请求，不把旧结果继续推进给模型
    let runIdStop = "";
    let stopRequestId = "";
    let stopElapsedMs = 0;
    let calledAfterStop = false;
    app.faux!.setResponses([
      () => {
        stopRequestId = app.service.snapshot("local-owner", conversation.id).activeRequestId!;
        runIdStop = seedInTurnLocalRun(stopRequestId);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdStop }, { id: "sp-rr-1" })]);
      },
      () => {
        stopElapsedMs = Date.now();
        setTimeout(() => {
          if (!app.database.open) return;
          app.service.stopRequest("local-owner", stopRequestId, { commandId: cmd() });
        }, 50);
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdStop }, { id: "sp-rr-2" })]);
      },
      () => {
        calledAfterStop = true;
        return fauxAssistantMessage("不应再执行。");
      },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("等渲染时被停止"));
    await waitIdle(app, conversation.id);
    stopElapsedMs = Date.now() - stopElapsedMs;
    assert.ok(stopElapsedMs < 1200, `停止请求必须立即唤醒并中止等待，实际 ${stopElapsedMs}ms`);
    assert.equal(calledAfterStop, false, "停止后重新校验授权应中止，不再发起后续模型请求");
    const stoppedReq = app.database.prepare("SELECT state FROM requests WHERE id=?").get(stopRequestId) as { state: string };
    assert.equal(stoppedReq.state, "stopped");

    // 5) 另一轮读前序运行（非本轮受理）以及连续多次观测不得阻塞也不得有固定次数硬限额
    const tNonOwnStart = Date.now();
    const prevRunResults: string[] = [];
    app.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdSteer }, { id: "no-1" })]),
      ctx => { prevRunResults.push(lastToolResult(ctx)); return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdSteer }, { id: "no-2" })]); },
      ctx => { prevRunResults.push(lastToolResult(ctx)); return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdSteer }, { id: "no-3" })]); },
      ctx => { prevRunResults.push(lastToolResult(ctx)); return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdSteer }, { id: "no-4" })]); },
      ctx => { prevRunResults.push(lastToolResult(ctx)); return fauxAssistantMessage([fauxToolCall("read_run", { runId: runIdSteer }, { id: "no-5" })]); },
      ctx => { prevRunResults.push(lastToolResult(ctx)); return fauxAssistantMessage("前序运行未完成，不阻塞且无限额。"); },
    ]);
    await app.service.sendMessage("local-owner", conversation.id, input("新回合查询上轮运行"));
    await waitIdle(app, conversation.id);
    const nonOwnElapsedMs = Date.now() - tNonOwnStart;
    assert.equal(prevRunResults.length, 5, "不得设固定次数硬限额，5 次观测均应正常返回");
    assert.ok(prevRunResults[0]!.includes('"continuity"'), "新回合首次必须返回完整");
    assert.ok(nonOwnElapsedMs < 1500, `非本轮受理运行重复查询绝不阻塞等待，实际 ${nonOwnElapsedMs}ms`);
  } finally { await f.close(); }
});
