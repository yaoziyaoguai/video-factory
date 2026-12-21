import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  getSystemMessageText,
  validateToolArguments,
  type JsonObject,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { CreativeRunner, CREATIVE_TOOL_NAMES } from "../src/server/agent/creative-runner.js";
import { createWork, parseCreationState, recordWorkReviewConfirmation, requireWork, writeWorkState } from "../src/server/agent/creative-work.js";
import type { AgentDatabase } from "../src/server/agent/db.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import { savePexelsServiceSettings } from "../src/server/agent/free-service-settings.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { assembleOfflineAgent, defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import {
  PiRuntimeHost,
  resolvePiExecutionDomain,
  type PiTurnDiagnosticHooks,
} from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, buildTextDraftDeliveryTool, BusinessTools } from "../src/server/agent/pi-tools.js";
import {
  assessPureTextRoute,
  DELIVER_TEXT_DRAFT_TOOL_NAME,
  hasOmittedReviewGroupWorkId,
  normalizeTextDraftDeliveryPlan,
  resolveTextCreationDomain,
  TEXT_CREATION_TOOLS,
  type OmittedWorkIdBinding,
  type TextCreationDomain,
  type TextCreationResolution,
  type ToolDeliverTextDraft,
} from "../src/server/agent/text-creation-domain.js";
import type { ContentSource, MessageInput, Work } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";

const OWNER_ID = "local-owner";
const NOW = "2026-12-21T12:00:00.000Z";

// 线上对照原话（严格做 A/B 实测对照；实现逻辑不特判该句，下方同步测多组无关改写与反例）。
const ONLINE_BENCHMARK_TURN1 =
  "我想做一条关于雨天骑车的小短片。先写两句口播，放到作品里让我审稿。等我认可并继续后，再按这版脚本给我两个分镜，给完分镜就停。这次只做文字，不生成画面、声音或视频。";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitIdle(db: AgentDatabase, conversationId: string): Promise<void> {
  for (let i = 0; i < 800; i++) {
    const pending = db.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function chatInput(text: string, extra: Partial<MessageInput> = {}): MessageInput {
  return {
    commandId: `cmd-${randomUUID().slice(0, 8)}`,
    text,
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    ...extra,
  };
}

interface UpstreamCallMetrics {
  activeToolNames: string[];
  toolsJsonChars: number;
  systemPromptChars: number;
  frameStateChars: number;
  messagesChars: number;
  totalChars: number;
  frameState: Record<string, unknown> | null;
}

function measureUpstreamContext(ctx: TranscriptContext): UpstreamCallMetrics {
  const tools = getCurrentTools(ctx.messages);
  const toolsJsonChars = JSON.stringify(tools).length;
  const first = ctx.messages[0];
  const systemPromptChars = first?.role === "system" ? getSystemMessageText(first).length : 0;
  let frameStateChars = 0;
  let frameState: Record<string, unknown> | null = null;
  for (const msg of ctx.messages) {
    if (msg.role === "system" && typeof msg.content === "string" && msg.content.startsWith("[frame-current-state]")) {
      frameStateChars = msg.content.length;
      const nl = msg.content.indexOf("\n");
      const rawJson = nl >= 0 ? msg.content.slice("[frame-current-state]".length, nl) : msg.content.slice("[frame-current-state]".length);
      frameState = JSON.parse(rawJson) as Record<string, unknown>;
    }
  }
  const messagesChars = JSON.stringify(ctx.messages).length;
  return {
    activeToolNames: tools.map(tool => tool.name),
    toolsJsonChars,
    systemPromptChars,
    frameStateChars,
    messagesChars,
    totalChars: toolsJsonChars + messagesChars,
    frameState,
  };
}

function sumMetrics(list: readonly UpstreamCallMetrics[]) {
  return {
    rounds: list.length,
    toolsJsonCharsTotal: list.reduce((s, m) => s + m.toolsJsonChars, 0),
    systemPromptCharsTotal: list.reduce((s, m) => s + m.systemPromptChars, 0),
    frameStateCharsTotal: list.reduce((s, m) => s + m.frameStateChars, 0),
    messagesCharsTotal: list.reduce((s, m) => s + m.messagesChars, 0),
    totalChars: list.reduce((s, m) => s + m.totalChars, 0),
    firstRoundToolsChars: list[0]?.toolsJsonChars ?? 0,
    firstRoundSystemChars: list[0]?.systemPromptChars ?? 0,
    firstRoundFrameStateChars: list[0]?.frameStateChars ?? 0,
    firstRoundMessagesChars: list[0]?.messagesChars ?? 0,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("S23 A：纯文字创作受限域 A/B 实测、无关改写、反例、原子交付与同会话恢复", () => {
  test("A/B 实测：线上对照原话首轮口播 3→1 轮、按认可稿续两分镜 2→1 轮，且同会话第三轮恢复全能力", { timeout: 60_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-ab-"));
    t.after(() => rm(root, { recursive: true, force: true }));

    // A 组基线：正常全能力域（含 mediaModels + Pexels + 全量业务工具 + start_work -> deliver_artifacts -> 答复 3 轮；续分镜 deliver_artifacts -> 答复 2 轮）
    const baselineAssembly = await assembleOfflineAgent({
      dataDir: path.join(root, "baseline-a"),
      uiOrigin: "http://localhost:5173",
      media: {},
    });
    t.after(() => baselineAssembly.close());
    savePexelsServiceSettings(baselineAssembly.database, () => NOW, OWNER_ID, { commandId: "cmd-pexels-a", expectedRevision: 0, enabled: true, apiKey: "pexels-test-key" });
    const convA = baselineAssembly.service.createConversation(OWNER_ID, { commandId: "cmd-conv-a", title: "基线 A" }).conversation.id;

    const baselineTurn1Calls: UpstreamCallMetrics[] = [];
    let baselineWorkId = "";
    baselineAssembly.faux!.setResponses([
      ctx => {
        baselineTurn1Calls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage([fauxToolCall("start_work", { title: "雨天骑车小短片" })]);
      },
      ctx => {
        const m = measureUpstreamContext(ctx);
        baselineTurn1Calls.push(m);
        const works = (m.frameState?.works as Work[] | undefined) ?? [];
        baselineWorkId = works[0]!.id;
        return fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
          items: [{
            mode: "create",
            title: "口播脚本",
            kind: "script",
            content: {
              format: "markdown",
              text: "雨滴砸在车把上，整条街只剩下轮胎切开积水的声音。\n别急着躲雨，踩稳这一程，风里都是清醒的味道。",
              narrationText: "雨滴砸在车把上，整条街只剩下轮胎切开积水的声音。别急着躲雨，踩稳这一程，风里都是清醒的味道。",
            },
          }],
          reviewGroups: [{
            workId: baselineWorkId,
            group: { mode: "create", key: "grp_script", title: "口播脚本", nextIntent: "按这版脚本写两个文字分镜" },
            items: [{
              item: { mode: "create", key: "item_script", label: "口播脚本", role: "content", required: true },
              itemIndex: 0,
              inputSources: [],
              reviewInputs: [],
              purpose: "draft",
            }],
          }],
        })]);
      },
      ctx => {
        baselineTurn1Calls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("已将两句雨天骑车口播放入作品审阅区，请你审稿确认。");
      },
    ]);
    // A 组用无纯文字限定但执行相同 3 轮工具链的普通委托，测量真实全能力基线工具 schema 与上下文体积。
    await baselineAssembly.service.sendMessage(OWNER_ID, convA, chatInput("帮我开始雨天骑车小短片，先写两句口播并顺便准备后续制作。"));
    await waitIdle(baselineAssembly.database, convA);

    const workA = baselineAssembly.service.snapshot(OWNER_ID, convA).works[0]!;
    const groupA = workA.reviewGroups[0]!;
    const itemA = groupA.items[0]!;
    const approvedSourceA = itemA.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
    const baselineTurn2Calls: UpstreamCallMetrics[] = [];
    baselineAssembly.faux!.setResponses([
      ctx => {
        const m = measureUpstreamContext(ctx);
        baselineTurn2Calls.push(m);
        const w = ((m.frameState?.works as Work[] | undefined) ?? [])[0]!;
        const confirmedId = w.reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
          items: [
            { mode: "create", title: "分镜 1", kind: "script", content: { format: "markdown", text: "镜头1：低机位特写雨滴拍打车把与轮胎压过水洼。" } },
            { mode: "create", title: "分镜 2", kind: "script", content: { format: "markdown", text: "镜头2：侧跟拍骑行者穿行雨幕霓虹，表情松弛笃定。" } },
          ],
          reviewGroups: [{
            workId: w.id,
            group: { mode: "create", key: "grp_sb", title: "文字分镜", nextIntent: null },
            items: [
              { item: { mode: "create", key: "sb_1", label: "分镜 1", role: "storyboard", required: true }, itemIndex: 0, inputSources: [approvedSourceA], reviewInputs: [{ groupId: groupA.id, itemId: itemA.id, source: approvedSourceA, confirmationId: confirmedId }], purpose: "draft" },
              { item: { mode: "create", key: "sb_2", label: "分镜 2", role: "storyboard", required: true }, itemIndex: 1, inputSources: [approvedSourceA], reviewInputs: [{ groupId: groupA.id, itemId: itemA.id, source: approvedSourceA, confirmationId: confirmedId }], purpose: "draft" },
            ],
          }],
        })]);
      },
      ctx => {
        baselineTurn2Calls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("已按这版口播交付两个文字分镜，先停在这里等你审稿。");
      },
    ]);
    await baselineAssembly.service.sendMessage(OWNER_ID, convA, chatInput("认可「口播脚本」v1 这版脚本并继续制作。", {
      reviewConfirmation: {
        workId: workA.id,
        groupId: groupA.id,
        items: [{ itemId: itemA.id, source: approvedSourceA }],
        action: "approve_and_continue",
      },
    }));
    await waitIdle(baselineAssembly.database, convA);

    // B 组优化：同一装配（含 mediaModels + Pexels），运行线上对照原话 Turn 1 -> UI「认可并继续」Turn 2 -> 同会话全能力恢复 Turn 3
    const optAssembly = await assembleOfflineAgent({
      dataDir: path.join(root, "optimized-b"),
      uiOrigin: "http://localhost:5173",
      media: {},
    });
    t.after(() => optAssembly.close());
    savePexelsServiceSettings(optAssembly.database, () => NOW, OWNER_ID, { commandId: "cmd-pexels-b", expectedRevision: 0, enabled: true, apiKey: "pexels-test-key" });
    const convB = optAssembly.service.createConversation(OWNER_ID, { commandId: "cmd-conv-b", title: "优化 B" }).conversation.id;

    const optTurn1Calls: UpstreamCallMetrics[] = [];
    const expectedNarration = "雨滴砸在车把上，整条街只剩下轮胎切开积水的声音。别急着躲雨，踩稳这一程，风里都是清醒的味道。";
    optAssembly.faux!.setResponses([
      ctx => {
        optTurn1Calls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          newWorkTitle: "雨天骑车小短片",
          items: [{
            title: "口播脚本",
            kind: "script",
            text: "1. 雨滴砸在车把上，整条街只剩下轮胎切开积水的声音。\n2. 别急着躲雨，踩稳这一程，风里都是清醒的味道。",
            narrationText: expectedNarration,
          }],
          reviewGroups: [{
            group: { key: "grp_script", title: "口播审稿", nextIntent: "等用户认可并继续后按这版脚本写两个文字分镜" },
            items: [{ itemIndex: 0, key: "item_script", label: "口播脚本", role: "content", required: true, purpose: "draft" }],
          }],
        })]);
      },
      // 若快收尾失效才会落到第二条，断言下面 rounds === 1 即可证伪。
      () => fauxAssistantMessage("不应该触发第二次模型往返"),
    ]);
    await optAssembly.service.sendMessage(OWNER_ID, convB, chatInput(ONLINE_BENCHMARK_TURN1));
    await waitIdle(optAssembly.database, convB);

    // 验证 Turn 1：1 次模型往返、1 个工具、原子建作品 + 审阅组 + 原旁白完整保留、精简状态帧
    assert.equal(optTurn1Calls.length, 1, "纯文字首次请求应为 1 次模型往返");
    assert.deepEqual(optTurn1Calls[0]!.activeToolNames, [DELIVER_TEXT_DRAFT_TOOL_NAME]);
    assert.equal(optTurn1Calls[0]!.frameState?.mediaModels, undefined, "纯文字受限域 [frame-current-state] 不得携带 mediaModels");
    assert.equal(optTurn1Calls[0]!.frameState?.materialServices, undefined, "纯文字受限域 [frame-current-state] 不得携带 materialServices");
    assert.equal(optTurn1Calls[0]!.frameState?.productionIndex, undefined, "纯文字受限域 [frame-current-state] 不得携带 productionIndex");
    assert.ok(optTurn1Calls[0]!.frameState?.turnAuthorization, "保留 turnAuthorization 边界");

    const snapB1 = optAssembly.service.snapshot(OWNER_ID, convB);
    assert.equal(snapB1.works.length, 1);
    const workB = snapB1.works[0]!;
    assert.equal(workB.title, "雨天骑车小短片");
    assert.equal(workB.reviewGroups.length, 1);
    const scriptGroupB = workB.reviewGroups[0]!;
    const scriptItemB = scriptGroupB.items[0]!;
    assert.equal(scriptItemB.role, "content");
    assert.equal(scriptItemB.approved, null, "交付草稿不等于认可");
    const scriptSourceB = scriptItemB.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
    assert.equal(scriptSourceB.kind, "artifact_revision");
    const scriptRevB = optAssembly.service.readRevision(OWNER_ID, scriptSourceB.artifactId, scriptSourceB.revisionId);
    assert.equal(scriptRevB.content.format, "markdown");
    if (scriptRevB.content.format === "markdown") {
      assert.equal(scriptRevB.content.narrationText, expectedNarration, "逐字原旁白必须完整保留");
    }
    const turn1Assistant = snapB1.messages.items.filter(m => m.role === "assistant")[0]!;
    assert.match(turn1Assistant.text, /雨天骑车小短片/);
    assert.match(turn1Assistant.text, /口播脚本.*v1/);
    assert.match(turn1Assistant.text, /先停在这里/);

    // Turn 2：UI 一步「认可并继续 v1」-> 按认可稿输出两个分镜，1 次模型往返
    const optTurn2Calls: UpstreamCallMetrics[] = [];
    optAssembly.faux!.setResponses([
      ctx => {
        const m = measureUpstreamContext(ctx);
        optTurn2Calls.push(m);
        const w = ((m.frameState?.works as Work[] | undefined) ?? [])[0]!;
        const approvedItem = w.reviewGroups[0]!.items[0]!;
        const confId = approvedItem.confirmationId!;
        const src = approvedItem.approved as Extract<ContentSource, { kind: "artifact_revision" }>;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          items: [
            { title: "分镜 1", kind: "script", text: "镜头 1（0-4s）：低角度近景，雨滴打在黑色车把与车灯反光上，对应第一句口播。" },
            { title: "分镜 2", kind: "script", text: "镜头 2（4-8s）：侧跟拍骑行者迎着细雨穿过梧桐街角，对应第二句口播。" },
          ],
          reviewGroups: [{
            workId: w.id,
            group: { key: "grp_storyboard", title: "分镜审稿", nextIntent: null },
            items: [
              {
                itemIndex: 0,
                key: "sb_1",
                label: "分镜 1",
                role: "storyboard",
                required: true,
                purpose: "draft",
                inputSources: [src],
                reviewInputs: [{ groupId: scriptGroupB.id, itemId: scriptItemB.id, source: src, confirmationId: confId }],
              },
              {
                itemIndex: 1,
                key: "sb_2",
                label: "分镜 2",
                role: "storyboard",
                required: true,
                purpose: "draft",
                inputSources: [src],
                reviewInputs: [{ groupId: scriptGroupB.id, itemId: scriptItemB.id, source: src, confirmationId: confId }],
              },
            ],
          }],
        })]);
      },
      () => fauxAssistantMessage("不应该触发第二次模型往返"),
    ]);
    await optAssembly.service.sendMessage(OWNER_ID, convB, chatInput("认可「口播脚本」v1 这版脚本并继续制作。", {
      reviewConfirmation: {
        workId: workB.id,
        groupId: scriptGroupB.id,
        items: [{ itemId: scriptItemB.id, source: scriptSourceB }],
        action: "approve_and_continue",
      },
    }));
    await waitIdle(optAssembly.database, convB);

    assert.equal(optTurn2Calls.length, 1, "按认可稿续分镜应为 1 次模型往返");
    assert.deepEqual([...optTurn2Calls[0]!.activeToolNames].sort(), [...TEXT_CREATION_TOOLS.text_continue].sort());
    assert.equal(optTurn2Calls[0]!.frameState?.mediaModels, undefined);

    const snapB2 = optAssembly.service.snapshot(OWNER_ID, convB);
    assert.equal(snapB2.works.length, 1, "续分镜不得另建新作品");
    const workB2 = snapB2.works[0]!;
    assert.equal(workB2.reviewGroups.length, 2);
    const sbGroup = workB2.reviewGroups[1]!;
    assert.equal(sbGroup.items.length, 2);
    const realConfId = workB2.reviewGroups[0]!.items[0]!.confirmationId!;
    for (const sbItem of sbGroup.items) {
      assert.equal(sbItem.role, "storyboard");
      const sbSrc = sbItem.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
      const sbRev = optAssembly.service.readRevision(OWNER_ID, sbSrc.artifactId, sbSrc.revisionId);
      assert.equal(sbRev.creationBinding?.workId, workB2.id);
      assert.deepEqual(sbRev.creationBinding?.inputSources, [scriptSourceB]);
      assert.equal(sbRev.creationBinding?.reviewInputs[0]?.confirmationId, realConfId);
    }
    const turn2Assistant = snapB2.messages.items.filter(m => m.role === "assistant")[0]!;
    assert.match(turn2Assistant.text, /分镜 1.*v1.*分镜 2.*v1/);
    assert.match(turn2Assistant.text, /先停在这里/);

    // Turn 3：同一 session 发出非文字制作/素材检索请求，立刻完整恢复普通全能力，无需重发
    const optTurn3Calls: UpstreamCallMetrics[] = [];
    optAssembly.faux!.setResponses([
      ctx => {
        optTurn3Calls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("已恢复全能力，我可以为你检索雨天素材或准备制作提案。");
      },
    ]);
    await optAssembly.service.sendMessage(OWNER_ID, convB, chatInput("现在按这两个分镜帮我搜两个雨天骑车的免费视频素材，再准备配音提案。"));
    await waitIdle(optAssembly.database, convB);

    assert.equal(optTurn3Calls.length, 1);
    assert.ok(optTurn3Calls[0]!.activeToolNames.includes("search_materials"));
    assert.ok(optTurn3Calls[0]!.activeToolNames.includes("prepare_production"));
    assert.ok(optTurn3Calls[0]!.activeToolNames.includes("deliver_artifacts"));
    assert.equal(optTurn3Calls[0]!.activeToolNames.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), false, "恢复普通域后窄工具必须隐藏");
    assert.ok(Array.isArray(optTurn3Calls[0]!.frameState?.mediaModels) && (optTurn3Calls[0]!.frameState!.mediaModels as unknown[]).length > 0, "恢复普通域后 mediaModels 完整还原");
    assert.ok(Array.isArray(optTurn3Calls[0]!.frameState?.materialServices) && (optTurn3Calls[0]!.frameState!.materialServices as unknown[]).length > 0, "恢复普通域后 materialServices 完整还原");

    // A/B 实测数值汇总与严格断言
    const a1 = sumMetrics(baselineTurn1Calls);
    const b1 = sumMetrics(optTurn1Calls);
    const a2 = sumMetrics(baselineTurn2Calls);
    const b2 = sumMetrics(optTurn2Calls);
    console.log("S23_AB_METRICS", JSON.stringify({
      turn1: { baselineA: a1, optimizedB: b1, savedTotalPct: Number(((1 - b1.totalChars / a1.totalChars) * 100).toFixed(1)) },
      turn2: { baselineA: a2, optimizedB: b2, savedTotalPct: Number(((1 - b2.totalChars / a2.totalChars) * 100).toFixed(1)) },
      combined: {
        baselineRounds: a1.rounds + a2.rounds,
        optimizedRounds: b1.rounds + b2.rounds,
        baselineTotalChars: a1.totalChars + a2.totalChars,
        optimizedTotalChars: b1.totalChars + b2.totalChars,
        savedTotalPct: Number(((1 - (b1.totalChars + b2.totalChars) / (a1.totalChars + a2.totalChars)) * 100).toFixed(1)),
      },
    }));

    assert.equal(a1.rounds, 3);
    assert.equal(b1.rounds, 1);
    assert.equal(a2.rounds, 2);
    assert.equal(b2.rounds, 1);
    assert.ok(b1.firstRoundToolsChars < a1.firstRoundToolsChars * 0.1, `Turn 1 工具 schema 应下降 >90% (${b1.firstRoundToolsChars} vs ${a1.firstRoundToolsChars})`);
    assert.ok(b1.firstRoundSystemChars < a1.firstRoundSystemChars * 0.25, `Turn 1 系统提示应大幅下降 (${b1.firstRoundSystemChars} vs ${a1.firstRoundSystemChars})`);
    assert.ok(b1.firstRoundFrameStateChars < a1.firstRoundFrameStateChars * 0.5, `Turn 1 状态帧应明显缩短 (${b1.firstRoundFrameStateChars} vs ${a1.firstRoundFrameStateChars})`);
    assert.ok(b2.firstRoundToolsChars < a2.firstRoundToolsChars * 0.1, `Turn 2 工具 schema 应下降 >90% (${b2.firstRoundToolsChars} vs ${a2.firstRoundToolsChars})`);
    assert.ok(b1.totalChars + b2.totalChars < (a1.totalChars + a2.totalChars) * 0.1, "两轮累计上游字符量应下降 >90%");
  });

  test("无关改写、两步继续、用户手改 v2 后继续及自然语言认可续作（非特判）", { timeout: 60_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-rewrites-"));
    t.after(() => rm(root, { recursive: true, force: true }));

    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => assembly.close());

    // 1) 无关改写（咖啡手冲教程）Turn 1 -> 两步 approve + continue Turn 2
    const conv1 = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-rw-1", title: "咖啡手冲" }).conversation.id;
    const t1Metrics: UpstreamCallMetrics[] = [];
    assembly.faux!.setResponses([
      ctx => {
        t1Metrics.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          newWorkTitle: "咖啡手冲教程",
          items: [{
            title: "口播文案",
            kind: "script",
            text: "九十二度的热水沿中心画圈，闷蒸三十秒让香气先醒来。",
            narrationText: "九十二度的热水沿中心画圈，闷蒸三十秒让香气先醒来。",
          }],
          reviewGroups: [{
            group: { title: "口播文案" },
            items: [{ itemIndex: 0, label: "口播文案", role: "content" }],
          }],
        })]);
      },
    ]);
    await assembly.service.sendMessage(
      OWNER_ID,
      conv1,
      chatInput("准备拍一个咖啡手冲教程，帮我先拟一段口播文案，语气温暖克制一点，存到作品里给我审，审完我同意后再出三个文字分镜。只写文字，不要生成图片、配音和视频。"),
    );
    await waitIdle(assembly.database, conv1);
    assert.equal(t1Metrics.length, 1);
    assert.deepEqual(t1Metrics[0]!.activeToolNames, [DELIVER_TEXT_DRAFT_TOOL_NAME]);

    // 用户手改 v1 -> v2（模拟 UI 手动编辑）后再两步认可并继续：必须带 approvedEditedByUser:true 且允许先 read_artifact 再交付
    const work1 = assembly.service.snapshot(OWNER_ID, conv1).works[0]!;
    const grp1 = work1.reviewGroups[0]!;
    const itm1 = grp1.items[0]!;
    const v1Src = itm1.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
    const art1 = getArtifactRow(assembly.database, OWNER_ID, v1Src.artifactId)!;
    const rev2 = insertRevision(
      assembly.database,
      "2026-12-21T12:05:00.000Z",
      art1,
      v1Src.revisionId,
      {
        title: "口播文案",
        kind: "script",
        content: {
          format: "markdown",
          text: "九十度热水沿中心慢注，闷蒸二十五秒，花果香慢慢散开。",
          narrationText: "九十度热水沿中心慢注，闷蒸二十五秒，花果香慢慢散开。",
        },
      },
      null,
      "delivered",
    );
    const v2Src: Extract<ContentSource, { kind: "artifact_revision" }> = {
      kind: "artifact_revision",
      artifactId: art1.id,
      revisionId: rev2.id,
      digest: rev2.digest,
    };
    const wRow = requireWork(assembly.database, OWNER_ID, conv1, work1.id);
    const wState = parseCreationState(wRow);
    wState.groups[0]!.items[0]!.draft = v2Src;
    writeWorkState(assembly.database, "2026-12-21T12:05:01.000Z", wRow, wState);

    await assembly.service.sendMessage(OWNER_ID, conv1, chatInput("认可 v2", {
      reviewConfirmation: { workId: work1.id, groupId: grp1.id, items: [{ itemId: itm1.id, source: v2Src }], action: "approve" },
    }));

    const t2Metrics: UpstreamCallMetrics[] = [];
    let sawEditedHint = false;
    assembly.faux!.setResponses([
      ctx => {
        t2Metrics.push(measureUpstreamContext(ctx));
        const stateMsg = ctx.messages.filter(m => m.role === "system" && typeof m.content === "string" && m.content.includes("[frame-turn-guidance]")).at(-1);
        sawEditedHint = Boolean(stateMsg && typeof stateMsg.content === "string" && stateMsg.content.includes("approvedEditedByUser:true"));
        return fauxAssistantMessage([fauxToolCall("read_artifact", { artifactId: v2Src.artifactId, revisionId: v2Src.revisionId })]);
      },
      ctx => {
        const m = measureUpstreamContext(ctx);
        t2Metrics.push(m);
        const w = ((m.frameState?.works as Work[] | undefined) ?? [])[0]!;
        const confId = w.reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          items: [
            { title: "分镜 1", kind: "script", text: "俯拍 90 度细水流注入滤杯中心。" },
            { title: "分镜 2", kind: "script", text: "微距特写咖啡粉层鼓泡闷蒸 25 秒。" },
            { title: "分镜 3", kind: "script", text: "玻璃分享壶接住琥珀色咖啡液与升腾热气。" },
          ],
          reviewGroups: [{
            workId: work1.id,
            group: { title: "分镜审稿" },
            items: [
              { itemIndex: 0, label: "分镜 1", role: "storyboard", inputSources: [v2Src], reviewInputs: [{ groupId: grp1.id, itemId: itm1.id, source: v2Src, confirmationId: confId }] },
              { itemIndex: 1, label: "分镜 2", role: "storyboard", inputSources: [v2Src], reviewInputs: [{ groupId: grp1.id, itemId: itm1.id, source: v2Src, confirmationId: confId }] },
              { itemIndex: 2, label: "分镜 3", role: "storyboard", inputSources: [v2Src], reviewInputs: [{ groupId: grp1.id, itemId: itm1.id, source: v2Src, confirmationId: confId }] },
            ],
          }],
        })]);
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, conv1, chatInput("已认可「口播文案」v2 这版脚本，请继续制作。", {
      reviewContext: { workId: work1.id, groupId: grp1.id, intent: "continue", itemId: itm1.id, source: v2Src },
    }));
    await waitIdle(assembly.database, conv1);
    assert.equal(sawEditedHint, true, "用户手改 v2 后应在 guidance 标记 approvedEditedByUser:true");
    assert.equal(t2Metrics.length, 2, "先 read_artifact 核对 v2 再 deliver_text_draft 并在交付后快收尾，无第 3 轮");
    assert.equal(assembly.service.snapshot(OWNER_ID, conv1).works[0]!.reviewGroups[1]!.items.length, 3);

    // 2) 未经按钮认可的自然语言认可续作：保守放回 normal 全能力（不另建第三受限域，仍可正常 confirm_review + deliver_artifacts）
    const conv2 = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-rw-2", title: "自然语言认可" }).conversation.id;
    assembly.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
        newWorkTitle: "深夜书店",
        items: [{ title: "开场旁白", kind: "script", text: "打烊前的半小时，书页翻动比霓虹更安静。", narrationText: "打烊前的半小时，书页翻动比霓虹更安静。" }],
        reviewGroups: [{ group: { title: "旁白审稿" }, items: [{ itemIndex: 0, label: "开场旁白", role: "content" }] }],
      })]),
    ]);
    await assembly.service.sendMessage(OWNER_ID, conv2, chatInput("帮我写一份深夜书店主题的旁白脚本草稿，放进作品让我审稿，写完就停。"));
    await waitIdle(assembly.database, conv2);

    const w2 = assembly.service.snapshot(OWNER_ID, conv2).works[0]!;
    const g2 = w2.reviewGroups[0]!;
    const i2 = g2.items[0]!;
    const src2 = i2.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
    const nlCalls: UpstreamCallMetrics[] = [];
    assembly.faux!.setResponses([
      ctx => {
        nlCalls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage([fauxToolCall("confirm_review", {
          workId: w2.id,
          groupId: g2.id,
          items: [{ itemId: i2.id, source: src2 }],
          action: "approve",
        })]);
      },
      ctx => {
        const m = measureUpstreamContext(ctx);
        nlCalls.push(m);
        return fauxAssistantMessage("已记录你对这版旁白的认可。");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, conv2, chatInput("这版旁白我认可，按这版脚本给我两个文字分镜放到作品里，给完分镜就停，这次只做文字。"));
    await waitIdle(assembly.database, conv2);
    assert.ok(nlCalls[0]!.activeToolNames.includes("confirm_review"), "未认可草稿的自然语言认可续作保守放回 normal 全能力");
    assert.ok(nlCalls[0]!.activeToolNames.includes("deliver_artifacts"));
    assert.equal(nlCalls[0]!.activeToolNames.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), false);
    assert.ok(assembly.service.snapshot(OWNER_ID, conv2).works[0]!.reviewGroups[0]!.items[0]!.confirmationId, "必须写入真实认可记录");

    // 3) 英文改写同样生效
    const enCheck = assessPureTextRoute("Draft a 2-line voiceover script for a bookstore short and put it in a work for review. Text only, no video, images, or audio.");
    assert.equal(enCheck.eligible, true);
  });

  test("反例门禁：混合目标、额外提问、附件、技能、停手、坏事实与不明确续作全部留在 normal 全能力且不吞问题", { timeout: 60_000 }, async (t: TestContext) => {
    // 1) 纯语义反例矩阵（含普通独立脚本先交付、混合目标、额外提问、停手与技能）
    const rejectedTexts = [
      "我想做一条关于雨天骑车的小短片。",
      "只写脚本，暂不做视频。",
      "写一份提示词和独立脚本，暂不做视频。",
      "先写两句口播放作品里，顺便帮我搜两个雨天免费视频素材。",
      "先写两句口播，再直接生成配音和视频。",
      "先写两句口播放作品里，然后帮我做配音和同步字幕，先不渲染。",
      "先写两句口播放作品里让我审稿，这次只做文字。顺便问一下，雨天骑车用什么胎压更安全？",
      "先写两句口播放作品里让我审稿，这次只做文字，另外给我三条起标题的建议。",
      "先写两句口播放作品里让我审稿，等我认可并继续后，直接按这版脚本生成配音和视频。",
      "给我写两个分镜脚本，顺便生成两张参考图。",
      "先查一下今天抖音热榜，再按热点写两句口播。",
      "从作品库里找一下我上次的视频风格，再写两句口播。",
      "先看一下视频第 3 秒画面，再按画面写两句口播，只做文字。",
      "帮我写一段口播，再用代码工程做一个文字动画。",
      "先写两句口播，不要生成视频，停手吧，先别做了。",
      "不要写口播了，先停手。",
      "按 /skill:flow-video 帮我写两句口播，只做文字。",
    ];
    for (const sample of rejectedTexts) {
      assert.equal(assessPureTextRoute(sample).eligible, false, `反例必须留在 normal 域：${sample}`);
    }

    // 2) 端到端实测：额外提问不吞问题 + 技能保留全能力 + 不明确续作回退 normal + 坏 instruction_facts 回退 normal + 介入媒体消息阻断 text_continue
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-neg-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => assembly.close());

    // 2a) 带额外问题：走 normal 域，不触发快收尾，模型两轮正常回答额外问题
    const convQ = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-neg-q", title: "带额外问题" }).conversation.id;
    const qCalls: UpstreamCallMetrics[] = [];
    assembly.faux!.setResponses([
      ctx => {
        qCalls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
          items: [{ mode: "create", title: "口播脚本", kind: "script", content: { format: "markdown", text: "两句雨天骑车口播。" } }],
        })]);
      },
      ctx => {
        qCalls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("口播已交付；另外回答你的问题：雨天骑车建议把胎压略降 5-10 psi 提升抓地力。");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convQ, chatInput("先写两句口播放作品里让我审稿，这次只做文字。顺便问一下，雨天骑车用什么胎压更安全？"));
    await waitIdle(assembly.database, convQ);
    assert.equal(qCalls.length, 2, "带额外问题不得快收尾吞掉回答");
    assert.ok(qCalls[0]!.activeToolNames.includes("deliver_artifacts"));
    assert.equal(qCalls[0]!.activeToolNames.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), false);
    assert.match(assembly.service.snapshot(OWNER_ID, convQ).messages.items.filter(m => m.role === "assistant").at(-1)!.text, /胎压略降/);

    // 2b) Turn 1 未约定认可后仍是文字 -> Turn 2「认可并继续」必须保守回退 normal
    const convAmb = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-neg-amb", title: "未约定续作" }).conversation.id;
    assembly.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
        newWorkTitle: "雨天测试",
        items: [{ title: "口播", kind: "script", text: "第一句。第二句。", narrationText: "第一句。第二句。" }],
        reviewGroups: [{ group: { title: "口播" }, items: [{ itemIndex: 0, label: "口播", role: "content" }] }],
      })]),
    ]);
    await assembly.service.sendMessage(OWNER_ID, convAmb, chatInput("帮我写两句雨天骑车口播，放到作品里让我审稿。这次只做文字，不生成画面、声音或视频。"));
    await waitIdle(assembly.database, convAmb);
    const wAmb = assembly.service.snapshot(OWNER_ID, convAmb).works[0]!;
    const gAmb = wAmb.reviewGroups[0]!;
    const iAmb = gAmb.items[0]!;
    const sAmb = iAmb.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
    const ambTurn2Calls: UpstreamCallMetrics[] = [];
    assembly.faux!.setResponses([
      ctx => {
        ambTurn2Calls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("你已认可这版口播，接下来希望我继续写分镜还是准备配音与视频制作？");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convAmb, chatInput("认可「口播」v1 这版脚本并继续制作。", {
      reviewConfirmation: { workId: wAmb.id, groupId: gAmb.id, items: [{ itemId: iAmb.id, source: sAmb }], action: "approve_and_continue" },
    }));
    await waitIdle(assembly.database, convAmb);
    assert.ok(ambTurn2Calls[0]!.activeToolNames.includes("prepare_production"), "无法确定后续是否仍是纯文字时必须保留全能力");
    assert.equal(ambTurn2Calls[0]!.activeToolNames.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), false);

    // 2c) 指定 skillId 时必须保留全能力（含技能读取）
    const convSkill = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-neg-skill", title: "带技能" }).conversation.id;
    const skills = await assembly.host.listSkills();
    assert.ok(skills.length > 0);
    const skillCalls: UpstreamCallMetrics[] = [];
    assembly.faux!.setResponses([
      ctx => {
        skillCalls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("已按技能保留全能力。");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convSkill, chatInput(ONLINE_BENCHMARK_TURN1, { skillId: skills[0]!.id }));
    await waitIdle(assembly.database, convSkill);
    assert.ok(skillCalls[0]!.activeToolNames.includes("deliver_artifacts"));
    assert.equal(skillCalls[0]!.activeToolNames.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), false);

    // 2d) 篡改 instruction_facts_json 后必须保守回退 normal
    const convCorrupt = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-neg-corrupt", title: "坏事实" }).conversation.id;
    const corruptCalls: UpstreamCallMetrics[] = [];
    let blockedResolve!: () => void;
    const blocker = new Promise<void>(r => { blockedResolve = r; });
    assembly.faux!.setResponses([
      async () => { await blocker; return fauxAssistantMessage("先占住队列。"); },
      ctx => {
        corruptCalls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("坏事实已回退普通域。");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convCorrupt, chatInput("占位消息"));
    const queued = await assembly.service.sendMessage(OWNER_ID, convCorrupt, chatInput(ONLINE_BENCHMARK_TURN1));
    assembly.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
      .run('{"parserVersion":1,"textDigest":"0000"}', queued.receipt.messageId);
    blockedResolve();
    await waitIdle(assembly.database, convCorrupt);
    assert.equal(corruptCalls.length, 1);
    assert.ok(corruptCalls[0]!.activeToolNames.includes("deliver_artifacts"));
    assert.equal(corruptCalls[0]!.activeToolNames.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), false);
  });

  test("同会话中途 steer（补话）立即恢复全能力且取消快收尾，无需重发", { timeout: 60_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-steer-"));
    t.after(() => rm(root, { recursive: true, force: true }));

    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => assembly.close());
    const convId = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-steer-conv", title: "中途补话" }).conversation.id;

    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>(r => { enteredFirst = r; });
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>(r => { releaseFirst = r; });
    const calls: UpstreamCallMetrics[] = [];

    assembly.faux!.setResponses([
      async ctx => {
        calls.push(measureUpstreamContext(ctx));
        enteredFirst();
        await firstReleased;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          newWorkTitle: "雨天骑车",
          items: [{ title: "口播脚本", kind: "script", text: "第一句。第二句。", narrationText: "第一句。第二句。" }],
          reviewGroups: [{ group: { title: "口播" }, items: [{ itemIndex: 0, label: "口播脚本", role: "content" }] }],
        })]);
      },
      ctx => {
        calls.push(measureUpstreamContext(ctx));
        return fauxAssistantMessage("已收到你的补话并恢复全能力，可以为你检索免费雨天视频素材。");
      },
    ]);

    const sent = await assembly.service.sendMessage(OWNER_ID, convId, chatInput(ONLINE_BENCHMARK_TURN1));
    await firstEntered;
    await assembly.service.sendMessage(OWNER_ID, convId, chatInput("对了，顺便帮我搜两个雨天免费视频素材", {
      mode: "steer",
      steerRequestId: sent.receipt.requestId,
    }));
    releaseFirst();
    await waitIdle(assembly.database, convId);

    assert.equal(calls.length, 2, "中途补话必须取消快收尾并继续第二轮响应补话");
    assert.deepEqual(calls[0]!.activeToolNames, [DELIVER_TEXT_DRAFT_TOOL_NAME]);
    assert.ok(calls[1]!.activeToolNames.includes("search_materials"), "补话后必须立即恢复 search_materials 等全量工具");
    assert.ok(calls[1]!.activeToolNames.includes("prepare_production"));
    assert.equal(calls[1]!.activeToolNames.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), false, "恢复普通域后应移除窄工具");
    assert.ok(Array.isArray(calls[1]!.frameState?.mediaModels), "补话后必须恢复完整 [frame-current-state]");
  });

  test("原子事务与防空建/防双交付/防续作建新作品/严格 beforeToolCall 门禁与绝不降推理档位", { timeout: 60_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-atomic-"));
    t.after(() => rm(root, { recursive: true, force: true }));

    // 1) 原子回滚：newWorkTitle + 缺失 reviewGroups / 无效 confirmationId 均不得留下空作品；同请求二次交付被拒
    const assembly = await assembleOfflineAgent({ dataDir: path.join(root, "atomic"), uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => assembly.close());
    const convId = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-atomic-conv", title: "原子校验" }).conversation.id;

    const toolErrors: string[] = [];
    assembly.faux!.setResponses([
      // 尝试 1：带 newWorkTitle 但缺少 reviewGroups -> 必须拒绝且 0 作品
      () => fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
        newWorkTitle: "空作品尝试",
        items: [{ title: "脚本", kind: "script", text: "正文内容" }],
      })]),
      // 尝试 2：带 newWorkTitle + 不存在的 confirmationId -> applyDelivery 失败必须连同 createWork 一起回滚，0 作品
      ctx => {
        const lastTr = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        assert.equal(lastTr.isError, true);
        toolErrors.push(lastTr.content.map(b => b.type === "text" ? b.text : "").join(""));
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          newWorkTitle: "应回滚的作品",
          items: [{ title: "脚本", kind: "script", text: "正文内容" }],
          reviewGroups: [{
            group: { title: "脚本" },
            items: [{
              itemIndex: 0,
              label: "脚本",
              role: "content",
              reviewInputs: [{
                groupId: "grp_fake",
                itemId: "item_fake",
                confirmationId: "confirm_nonexistent",
                source: { kind: "message_text", messageId: "msg_fake", text: "fake" },
              }],
            }],
          }],
        })]);
      },
      // 尝试 3：合法内联交付 + 同批再试二次交付 -> 必须只落 1 件作品与 1 次交付
      ctx => {
        const lastTr = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        assert.equal(lastTr.isError, true);
        toolErrors.push(lastTr.content.map(b => b.type === "text" ? b.text : "").join(""));
        assert.equal(assembly.service.snapshot(OWNER_ID, convId).works.length, 0, "两次失败后数据库中必须为 0 作品（绝不空建）");
        const workEvents = assembly.database.prepare("SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'work.changed'").pluck().get(convId) as number;
        assert.equal(workEvents, 0, "回滚后不得残留 work.changed 事件");
        return fauxAssistantMessage([
          fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
            newWorkTitle: "正式雨天作品",
            items: [{ title: "口播脚本", kind: "script", text: "两句雨天口播。", narrationText: "两句雨天口播。" }],
            reviewGroups: [{ group: { title: "口播" }, items: [{ itemIndex: 0, label: "口播脚本", role: "content" }] }],
          }),
          fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
            newWorkTitle: "重复交付作品",
            items: [{ title: "重复脚本", kind: "script", text: "不应落库。" }],
            reviewGroups: [{ group: { title: "重复" }, items: [{ itemIndex: 0, label: "重复", role: "content" }] }],
          }),
        ]);
      },
      ctx => {
        const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
        assert.equal(results[0]!.isError, false);
        assert.equal(results[1]!.isError, true, "同请求第二次交付必须拒绝，绝不双交付");
        return fauxAssistantMessage("正式稿已交付，重复提交已被拦截。");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convId, chatInput(ONLINE_BENCHMARK_TURN1));
    await waitIdle(assembly.database, convId);
    assert.equal(toolErrors.length, 2);
    assert.equal(assembly.service.snapshot(OWNER_ID, convId).works.length, 1, "最终仅存在 1 件合法作品");
    assert.equal(assembly.service.snapshot(OWNER_ID, convId).artifacts.items.length, 1, "最终仅存在 1 份合法产物");

    // 2) PiRuntimeHost：三纯文字域无停用工具词/技能注入、beforeToolCall 门禁、runner 兼容、且推理档位绝不降级
    const allNames = [
      "read_artifact", "deliver_artifacts", "prepare_production", "publish_project", "render_project", "edit_video",
      "read_proposal", "read_run", "list_production", "list_library_assets", "import_library_asset",
      "search_materials", "read_material_batch", "read_trends", "import_material", "dub_free", "create_subtitles",
      "subtitle_from_upload", "compose_subtitled_audio", DELIVER_TEXT_DRAFT_TOOL_NAME,
      "start_work", "read_work", "confirm_review", "record_work_feedback", "update_work_memory",
      "capture_video_frame", "review_media", "inspect_shot_candidates", "read_skill_file", "plan_mixed_cut", "web_search",
      ...CREATIVE_TOOL_NAMES,
    ] as const;
    const stubTool = (name: string): ToolDefinition => ({
      name,
      label: name,
      description: `stub ${name}`,
      parameters: Type.Object({ value: Type.Optional(Type.String()) }, { additionalProperties: false }),
      execute: async () => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], details: undefined }),
    });
    const host = new PiRuntimeHost({
      dataDir: path.join(root, "pi-host"),
      skillsRoot: defaultSkillsRoot,
      creativeRunner: new CreativeRunner({ socketPath: path.join(root, "unused.sock") }),
      faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
    });
    await host.init();
    t.after(() => host.dispose());

    const baseSel = await host.modelForBinding({
      providerId: FAUX_PROVIDER,
      modelId: FAUX_TEXT_MODEL,
      connectionId: "c1",
      configurationRevisionId: "r1",
    });
    let textDomain: TextCreationDomain | null = null;
    const hooks: PiTurnDiagnosticHooks = { activeTextCreationDomain: () => textDomain };
    const businessNames = allNames.filter(n => !(CREATIVE_TOOL_NAMES as readonly string[]).includes(n) && n !== "web_search");
    const { session, sessionDir } = await host.openConversationSession(
      "conv-text-domain-host",
      "s1",
      businessNames.map(stubTool),
      [...businessNames],
      baseSel,
      undefined,
      () => `[frame-current-state]{"domain":"${textDomain ?? "normal"}"}`,
      () => null,
      hooks,
    );
    t.after(() => session.dispose());

    for (const domain of ["text_draft", "text_continue"] as const) {
      textDomain = domain;
      const allowed = TEXT_CREATION_TOOLS[domain];
      session.setActiveToolsByName([...allowed]);
      assert.equal(resolvePiExecutionDomain(hooks), domain);
      let lead = "";
      let blockedErr = false;
      host.faux!.setResponses([
        ctx => {
          lead = getSystemMessageText(ctx.messages[0]! as Extract<typeof ctx.messages[number], { role: "system" }>);
          return fauxAssistantMessage([fauxToolCall("prepare_production", { value: "blocked" })]);
        },
        ctx => {
          const tr = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
          blockedErr = Boolean(tr.isError);
          return fauxAssistantMessage(`done ${domain}`);
        },
      ]);
      await session.prompt(`测试 ${domain}`);
      assert.equal(blockedErr, true, `${domain} 下 beforeToolCall 必须拦截非白名单工具`);
      for (const toolName of allNames) {
        if ((allowed as readonly string[]).includes(toolName)) continue;
        const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(toolName)}(?![A-Za-z0-9_])`);
        assert.equal(re.test(lead), false, `${domain} 系统提示不得提及停用工具 ${toolName}`);
      }
      assert.equal(lead.includes("<available_skills>"), false);
      assert.equal(lead.includes("/workspace"), false);
    }

    // 切回 normal 后 deliver_text_draft 必须被 beforeToolCall 拦截
    textDomain = null;
    session.setActiveToolsByName(businessNames.filter(n => n !== DELIVER_TEXT_DRAFT_TOOL_NAME && n !== "subtitle_from_upload" && n !== "compose_subtitled_audio"));
    let normalBlocked = false;
    host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, { value: "blocked" })]),
      ctx => {
        normalBlocked = Boolean(ctx.messages.filter(m => m.role === "toolResult").at(-1)!.isError);
        return fauxAssistantMessage("done normal");
      },
    ]);
    await session.prompt("回到普通域");
    assert.equal(normalBlocked, true, "普通域下 beforeToolCall 必须拦截 deliver_text_draft");

    // 验证受限域提示未污染持久 JSONL
    const jsonlFile = (await readdir(sessionDir)).find(f => f.endsWith(".jsonl"))!;
    const rawJsonl = await readFile(path.join(sessionDir, jsonlFile), "utf8");
    assert.equal(rawJsonl.includes("当前为纯文字创作受控通道"), false, "受限域提示不得写入持久 JSONL");

    // 3) 支持推理的真实原生模型配置（gpt-5.4 high）：进出 text_draft / text_continue / normal 绝不降推理档位，且受限域跳过托管 web_search
    const reasoningHost = new PiRuntimeHost({
      dataDir: path.join(root, "reasoning-host"),
      skillsRoot: defaultSkillsRoot,
      textVersions: () => ({
        providerId: "openai-reasoning-test",
        modelId: "gpt-5.4",
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        thinkingLevel: "high",
      }),
    });
    await reasoningHost.init();
    t.after(() => reasoningHost.dispose());
    const highSel = await reasoningHost.modelForBinding({
      providerId: "openai-reasoning-test",
      modelId: "gpt-5.4",
      connectionId: "conn-r",
      configurationRevisionId: "rev-r",
    });
    assert.equal(highSel.thinkingLevel, "high");
    let reasoningTextDomain: TextCreationDomain | null = null;
    const { session: reasoningSession } = await reasoningHost.openConversationSession(
      "conv-reasoning-text-domain",
      "s1",
      businessNames.map(stubTool),
      [...businessNames],
      highSel,
      undefined,
      () => null,
      () => null,
      { activeTextCreationDomain: () => reasoningTextDomain },
    );
    t.after(() => reasoningSession.dispose());
    for (const domain of ["text_draft", "text_continue", null] as const) {
      reasoningTextDomain = domain;
      reasoningSession.setActiveToolsByName(domain ? [...TEXT_CREATION_TOOLS[domain]] : businessNames.filter(n => n !== DELIVER_TEXT_DRAFT_TOOL_NAME));
      await reasoningHost.applySessionModel(reasoningSession, highSel);
      assert.equal(reasoningSession.thinkingLevel, "high", `domain=${domain ?? "normal"} 绝不得降推理档位`);
      const out = await reasoningSession.extensionRunner!.emitBeforeProviderRequest({
        reasoning: { effort: "high" },
        tools: [{ type: "function", name: DELIVER_TEXT_DRAFT_TOOL_NAME }],
      }) as { reasoning?: { effort?: string }; tools?: { type?: string }[] };
      assert.equal(out.reasoning?.effort, "high", `domain=${domain ?? "normal"} 请求载荷推理档位必须保持 high`);
      assert.equal((out.tools ?? []).some(t => t.type === "web_search"), domain === null, `domain=${domain ?? "normal"} 托管 web_search 开关不符`);
    }
  });

  test("非候选普通聊天零忙态捷径查询，真正候选仍完整保留忙态门禁保护", { timeout: 30_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-precheck-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const asm = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173" });
    t.after(() => asm.close());
    const convId = asm.service.createConversation(OWNER_ID, { commandId: "cmd-conv-precheck", title: "预筛零查询" }).conversation.id;

    const origPrepare = asm.database.prepare.bind(asm.database);
    let busyQueryExecutions = 0;
    const isTextDomainBusySql = (sql: string): boolean => (
      (sql.includes("FROM director_continuations") && sql.includes("continuation_request_id = ?") && sql.includes("armed_on_proposal"))
      || (sql.includes("FROM production_runs") && sql.includes("state IN ('queued','running','unknown','cancel_requested')"))
      || (sql.includes("FROM proposals") && sql.includes("state = 'ready'"))
      || (sql.includes("FROM edit_jobs") && sql.includes("state IN ('queued','running','ready')"))
    );
    asm.database.prepare = ((sql: string) => {
      const prepared = origPrepare(sql);
      if (isTextDomainBusySql(sql)) {
        const origGet = prepared.get.bind(prepared);
        prepared.get = ((...args: unknown[]) => {
          busyQueryExecutions += 1;
          return origGet(...args);
        }) as typeof prepared.get;
      }
      return prepared;
    }) as typeof asm.database.prepare;

    let normalTools: string[] = [];
    let busyCandidateTools: string[] = [];
    try {
      // 1) 普通聊天：执行路径与直接调用 resolveTextCreationDomain 均不得触发任何忙态查询
      asm.faux!.setResponses([
        ctx => {
          normalTools = getCurrentTools(ctx.messages).map(tool => tool.name);
          return fauxAssistantMessage("我们可以先定节奏骨架，再拆镜头。");
        },
      ]);
      const normalSent = await asm.service.sendMessage(OWNER_ID, convId, chatInput("接下来帮我聊聊视频节奏怎么安排。"));
      await waitIdle(asm.database, convId);
      assert.equal(busyQueryExecutions, 0, "普通聊天经 Executor 不得触发任何纯文字忙态查询");
      assert.ok(normalTools.includes("start_work") && !normalTools.includes(DELIVER_TEXT_DRAFT_TOOL_NAME));

      // 直接调用 resolveTextCreationDomain 对普通聊天（即使请求处于 queued）也必须零忙态查询返回 null
      asm.database.prepare("UPDATE requests SET state = 'queued' WHERE id = ?").run(normalSent.receipt.requestId);
      assert.equal(resolveTextCreationDomain(asm.database, normalSent.receipt.requestId, normalSent.receipt.messageId), null);
      assert.equal(busyQueryExecutions, 0, "直接调用 resolveTextCreationDomain 对非候选普通聊天亦不得触发忙态查询");
      asm.database.prepare("UPDATE requests SET state = 'completed' WHERE id = ?").run(normalSent.receipt.requestId);

      // 2) 真正纯文字候选在会话存在待确认提案（busy）时：必须执行忙态核验并回退 normal 全能力
      asm.database.prepare(
        `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, created_seq, created_at, updated_at)
         VALUES('prop-busy-1', ?, ?, 'dig-busy-1', '{}', 'ready', '免费', '2026-12-22T12:00:00.000Z', 1, ?, ?)`,
      ).run(convId, OWNER_ID, NOW, NOW);
      asm.faux!.setResponses([
        ctx => {
          busyCandidateTools = getCurrentTools(ctx.messages).map(tool => tool.name);
          return fauxAssistantMessage("检测到会话存在待确认提案，已在普通全能力域处理。");
        },
      ]);
      await asm.service.sendMessage(OWNER_ID, convId, chatInput(ONLINE_BENCHMARK_TURN1));
      await waitIdle(asm.database, convId);
      assert.ok(busyQueryExecutions > 0, "真正纯文字候选必须执行忙态核验查询");
      assert.ok(busyCandidateTools.includes("start_work") && !busyCandidateTools.includes(DELIVER_TEXT_DRAFT_TOOL_NAME), "会话处于忙态时必须保守退回 normal 全能力");
    } finally {
      asm.database.prepare = origPrepare;
    }
  });

  const makeOmittedTwoStoryboards = (
    groupId: string,
    itemId: string,
    source: Extract<ContentSource, { kind: "artifact_revision" }>,
    confirmationId: string,
  ): ToolDeliverTextDraft => ({
    items: [
      { title: "分镜 1", kind: "script", text: "镜头 1（0-4s）：低角度特写雨滴拍打黑色车把与积水反光。" },
      { title: "分镜 2", kind: "script", text: "镜头 2（4-8s）：侧跟拍骑行者迎着细雨穿过梧桐街角。" },
    ],
    reviewGroups: [{
      group: { key: "grp_storyboard", title: "分镜审稿", nextIntent: null },
      items: [
        { itemIndex: 0, key: "sb_1", label: "分镜 1", role: "storyboard", required: true, purpose: "draft", inputSources: [source], reviewInputs: [{ groupId, itemId, source, confirmationId }] },
        { itemIndex: 1, key: "sb_2", label: "分镜 2", role: "storyboard", required: true, purpose: "draft", inputSources: [source], reviewInputs: [{ groupId, itemId, source, confirmationId }] },
      ],
    }],
  });

  const createTurn1Work = async (asm: Awaited<ReturnType<typeof assembleOfflineAgent>>, title: string) => {
    const convId = asm.service.createConversation(OWNER_ID, { commandId: `cmd-${randomUUID().slice(0, 8)}`, title }).conversation.id;
    asm.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
        newWorkTitle: title,
        items: [{ title: "口播脚本", kind: "script", text: "两句雨天骑车口播。", narrationText: "两句雨天骑车口播。" }],
        reviewGroups: [{ group: { key: "grp_script", title: "口播", nextIntent: "按这版脚本写两个分镜" }, items: [{ itemIndex: 0, key: "item_script", label: "口播脚本", role: "content" }] }],
      })]),
    ]);
    await asm.service.sendMessage(OWNER_ID, convId, chatInput(ONLINE_BENCHMARK_TURN1));
    await waitIdle(asm.database, convId);
    const work = asm.service.snapshot(OWNER_ID, convId).works[0]!;
    const group = work.reviewGroups[0]!;
    const item = group.items[0]!;
    return { convId, work, group, item, source: item.draft as Extract<ContentSource, { kind: "artifact_revision" }> };
  };

  test("省略 workId 契约与正规化边界：公共必填保留、逐组防跨组顶替与表驱动负例", () => {
    const fakeTools = Object.create(BusinessTools.prototype) as BusinessTools;
    const publicDeliver = buildAgentTools({ current: null }, fakeTools, { blobs: {} as never }).find(d => d.name === "deliver_artifacts")!;
    const textTool = buildTextDraftDeliveryTool({ current: null }, {} as never, () => NOW);
    const unitSrc: Extract<ContentSource, { kind: "artifact_revision" }> = {
      kind: "artifact_revision", artifactId: "art_1", revisionId: "rev_1", digest: "a".repeat(64),
    };
    const unitBinding: OmittedWorkIdBinding = {
      source: "text_continue_unique_approved_binding",
      binding: { workId: "work_1", groupId: "grp_1", itemId: "item_1", confirmationId: "confirm_1", source: unitSrc },
    };

    // 公共 deliver_artifacts 依然必填 workId
    assert.throws(
      () => validateToolArguments(publicDeliver as never, {
        type: "toolCall", id: "tc-pub", name: "deliver_artifacts",
        arguments: {
          items: [{ mode: "create", title: "分镜 1", kind: "script", content: { format: "markdown", text: "正文" } }],
          reviewGroups: [{
            group: { mode: "create", key: "g1", title: "分镜", nextIntent: null },
            items: [{ item: { mode: "create", key: "i1", label: "分镜 1", role: "storyboard", required: true }, itemIndex: 0, inputSources: [unitSrc], reviewInputs: [{ groupId: "grp_1", itemId: "item_1", source: unitSrc, confirmationId: "confirm_1" }], purpose: "draft" }],
          }],
        },
      }),
      /workId/,
    );

    const validatedOmitted = validateToolArguments(textTool as never, {
      type: "toolCall", id: "tc-omit", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
      arguments: makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1") as unknown as JsonObject,
    }) as ToolDeliverTextDraft;
    assert.equal(Object.prototype.hasOwnProperty.call(validatedOmitted.reviewGroups![0], "workId"), false);
    assert.equal(hasOmittedReviewGroupWorkId(validatedOmitted), true);
    assert.throws(() => normalizeTextDraftDeliveryPlan(validatedOmitted), /未提供 newWorkTitle 时，reviewGroups 必须提供既有 workId/);
    assert.equal(normalizeTextDraftDeliveryPlan(validatedOmitted, unitBinding).reviewGroups?.[0]?.workId, "work_1");

    // 显式空/空白/null/显式 undefined 键绝不回填；显式错误 workId 原样保留绝不静默覆盖
    for (const badWorkId of ["", "   ", null, undefined] as unknown[]) {
      const p = makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1");
      (p.reviewGroups![0] as unknown as Record<string, unknown>).workId = badWorkId;
      assert.equal(hasOmittedReviewGroupWorkId(p), false);
      assert.throws(() => normalizeTextDraftDeliveryPlan(p, unitBinding), /reviewGroups 必须提供既有 workId/);
    }
    const explicitWrong = makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1");
    explicitWrong.reviewGroups![0]!.workId = "work_wrong";
    assert.equal(normalizeTextDraftDeliveryPlan(explicitWrong, unitBinding).reviewGroups?.[0]?.workId, "work_wrong");

    // 表驱动负例：防跨组顶替、缺来源、缺确认、错凭据、旧修订、跨作品多组、空正文
    const negativeCases: Array<{ name: string; build: () => ToolDeliverTextDraft; match: RegExp }> = [
      {
        name: "第2组省略workId借第1组inputSources顶替",
        build: () => {
          const p = makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1");
          p.reviewGroups = [
            { workId: "work_1", group: { key: "g1", title: "组1" }, items: [p.reviewGroups![0]!.items[0]!] },
            { group: { key: "g2", title: "组2" }, items: [{ ...p.reviewGroups![0]!.items[1]!, inputSources: [] }] },
          ];
          return p;
        },
        match: /第 2 组.*inputSources/,
      },
      {
        name: "第2组省略workId拿另一组reviewInputs顶替",
        build: () => {
          const p = makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1");
          p.reviewGroups = [
            { group: { key: "g1", title: "组1" }, items: [p.reviewGroups![0]!.items[0]!] },
            {
              group: { key: "g2", title: "组2" },
              items: [{ ...p.reviewGroups![0]!.items[1]!, reviewInputs: [{ groupId: "grp_other", itemId: "item_other", source: unitSrc, confirmationId: "confirm_other" }] }],
            },
          ];
          return p;
        },
        match: /第 2 组.*reviewInputs/,
      },
      {
        name: "同组第2项缺inputSources",
        build: () => {
          const p = makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1");
          delete p.reviewGroups![0]!.items[1]!.inputSources;
          return p;
        },
        match: /inputSources/,
      },
      {
        name: "错误confirmationId",
        build: () => makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_wrong"),
        match: /reviewInputs/,
      },
      {
        name: "旧修订来源",
        build: () => makeOmittedTwoStoryboards("grp_1", "item_1", { ...unitSrc, revisionId: "rev_old" }, "confirm_1"),
        match: /inputSources/,
      },
      {
        name: "同批跨作品多组",
        build: () => {
          const p = makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1");
          p.reviewGroups = [
            { group: { key: "g1", title: "组1" }, items: [p.reviewGroups![0]!.items[0]!] },
            { workId: "work_other", group: { key: "g2", title: "组2" }, items: [p.reviewGroups![0]!.items[1]!] },
          ];
          return p;
        },
        match: /跨目标歧义/,
      },
      {
        name: "空正文绝不补正文",
        build: () => {
          const p = makeOmittedTwoStoryboards("grp_1", "item_1", unitSrc, "confirm_1");
          p.items[0]!.text = "  ";
          return p;
        },
        match: /正文不能为空/,
      },
    ];
    for (const c of negativeCases) {
      assert.throws(() => normalizeTextDraftDeliveryPlan(c.build(), unitBinding), c.match, `负例必须拒绝：${c.name}`);
    }

    // message_text 绑定精确匹配（复用 sourceMatchesBound，忽略 author 差异）
    const msgBinding: OmittedWorkIdBinding = {
      source: "text_continue_unique_approved_binding",
      binding: { workId: "work_1", groupId: "grp_1", itemId: "item_1", confirmationId: "confirm_1", source: { kind: "message_text", messageId: "m1", author: "user", text: "原文" } },
    };
    assert.equal(normalizeTextDraftDeliveryPlan({
      items: [{ title: "分镜", kind: "script", text: "正文" }],
      reviewGroups: [{
        group: { title: "分镜" },
        items: [{ itemIndex: 0, label: "分镜", role: "storyboard", inputSources: [{ kind: "message_text", messageId: "m1", text: "原文" }], reviewInputs: [{ groupId: "grp_1", itemId: "item_1", source: { kind: "message_text", messageId: "m1", text: "原文" }, confirmationId: "confirm_1" }] }],
      }],
    }, msgBinding).reviewGroups?.[0]?.workId, "work_1");
  });

  test("真实 Pi 复现：一步「认可并继续」与手改 v2 两步继续漏 workId 一轮落库零额外模型", { timeout: 30_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-omit-ok-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const asm = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => asm.close());

    // 一步「认可并继续」：inputSources 与 reviewInputs 已齐，仅漏 workId -> 1 轮落库 + 快收尾
    const s1 = await createTurn1Work(asm, "雨天骑车小短片");
    const turn2Calls: UpstreamCallMetrics[] = [];
    asm.faux!.setResponses([
      ctx => {
        const m = measureUpstreamContext(ctx);
        turn2Calls.push(m);
        const confId = (((m.frameState?.works as Work[] | undefined) ?? [])[0]!).reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, makeOmittedTwoStoryboards(s1.group.id, s1.item.id, s1.source, confId) as unknown as JsonObject)]);
      },
      () => fauxAssistantMessage("不应触发第二次模型往返"),
    ]);
    const sent = await asm.service.sendMessage(OWNER_ID, s1.convId, chatInput("认可「口播脚本」v1 这版脚本并继续制作。", {
      reviewConfirmation: { workId: s1.work.id, groupId: s1.group.id, items: [{ itemId: s1.item.id, source: s1.source }], action: "approve_and_continue" },
    }));
    await waitIdle(asm.database, s1.convId);

    assert.equal(turn2Calls.length, 1);
    assert.deepEqual([...turn2Calls[0]!.activeToolNames].sort(), [...TEXT_CREATION_TOOLS.text_continue].sort());
    const snap1 = asm.service.snapshot(OWNER_ID, s1.convId);
    assert.equal(snap1.works.length, 1);
    assert.equal(snap1.works[0]!.reviewGroups.length, 2);
    const sbItems = snap1.works[0]!.reviewGroups[1]!.items;
    assert.equal(sbItems.length, 2);
    const realConfId = snap1.works[0]!.reviewGroups[0]!.items[0]!.confirmationId!;
    for (const sb of sbItems) {
      const sbSrc = sb.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
      const rev = asm.service.readRevision(OWNER_ID, sbSrc.artifactId, sbSrc.revisionId);
      assert.equal(rev.creationBinding?.workId, s1.work.id);
      assert.deepEqual(rev.creationBinding?.inputSources, [s1.source]);
      assert.deepEqual(rev.creationBinding?.reviewInputs, [{ groupId: s1.group.id, itemId: s1.item.id, source: s1.source, confirmationId: realConfId }]);
    }
    assert.equal((asm.database.prepare("SELECT delivery_closed FROM requests WHERE id = ?").get(sent.receipt.requestId) as { delivery_closed: number }).delivery_closed, 1);
    assert.match(snap1.messages.items.filter(m => m.role === "assistant")[0]!.text, /分镜 1.*v1.*分镜 2.*v1/);

    // 手改 v2 后两步「用这版继续」：read_artifact + 漏 workId deliver_text_draft 共 2 轮快收尾
    const s2 = await createTurn1Work(asm, "雨天手改v2");
    const art2 = getArtifactRow(asm.database, OWNER_ID, s2.source.artifactId)!;
    const rev2 = insertRevision(asm.database, "2026-12-21T12:05:00.000Z", art2, s2.source.revisionId, {
      title: "口播脚本", kind: "script", content: { format: "markdown", text: "手改 v2 口播。", narrationText: "手改 v2 口播。" },
    }, null, "delivered");
    const s2v2: Extract<ContentSource, { kind: "artifact_revision" }> = { kind: "artifact_revision", artifactId: art2.id, revisionId: rev2.id, digest: rev2.digest };
    const w2Row = requireWork(asm.database, OWNER_ID, s2.convId, s2.work.id);
    const w2State = parseCreationState(w2Row);
    w2State.groups[0]!.items[0]!.draft = s2v2;
    writeWorkState(asm.database, "2026-12-21T12:05:01.000Z", w2Row, w2State);
    await asm.service.sendMessage(OWNER_ID, s2.convId, chatInput("认可 v2", {
      reviewConfirmation: { workId: s2.work.id, groupId: s2.group.id, items: [{ itemId: s2.item.id, source: s2v2 }], action: "approve" },
    }));
    let v2Rounds = 0;
    asm.faux!.setResponses([
      () => { v2Rounds += 1; return fauxAssistantMessage([fauxToolCall("read_artifact", { artifactId: s2v2.artifactId, revisionId: s2v2.revisionId })]); },
      ctx => {
        v2Rounds += 1;
        const confId = (((measureUpstreamContext(ctx).frameState?.works as Work[] | undefined) ?? [])[0]!).reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, makeOmittedTwoStoryboards(s2.group.id, s2.item.id, s2v2, confId) as unknown as JsonObject)]);
      },
      () => fauxAssistantMessage("不应触发第 3 轮"),
    ]);
    await asm.service.sendMessage(OWNER_ID, s2.convId, chatInput("已认可「口播脚本」v2 这版脚本，请继续制作。", {
      reviewContext: { workId: s2.work.id, groupId: s2.group.id, intent: "continue", itemId: s2.item.id, source: s2v2 },
    }));
    await waitIdle(asm.database, s2.convId);
    assert.equal(v2Rounds, 2);
    assert.equal(asm.service.snapshot(OWNER_ID, s2.convId).works[0]!.reviewGroups[1]!.items.length, 2);
  });

  test("省略 workId 端到端负例：无绑定自然语言续作、显式错误/空/新建/缺来源、失败保护与插话暂停", { timeout: 30_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-omit-e2e-neg-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const asm = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => asm.close());

    // 1) 无绑定自然语言 text_continue（分支 2，approvedBinding === null）漏 workId 必拒
    const nl = await createTurn1Work(asm, "自然语言无绑定");
    await asm.service.sendMessage(OWNER_ID, nl.convId, chatInput("认可这版口播", {
      reviewConfirmation: { workId: nl.work.id, groupId: nl.group.id, items: [{ itemId: nl.item.id, source: nl.source }], action: "approve" },
    }));
    await waitIdle(asm.database, nl.convId);
    const nlConfId = asm.service.snapshot(OWNER_ID, nl.convId).works[0]!.reviewGroups[0]!.items[0]!.confirmationId!;
    let nlTools: string[] = [];
    let nlErr = "";
    asm.faux!.setResponses([
      ctx => {
        nlTools = getCurrentTools(ctx.messages).map(tool => tool.name);
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, makeOmittedTwoStoryboards(nl.group.id, nl.item.id, nl.source, nlConfId) as unknown as JsonObject)]);
      },
      ctx => {
        const tr = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        assert.equal(tr.isError, true);
        nlErr = tr.content.map(b => b.type === "text" ? b.text : "").join("");
        return fauxAssistantMessage("无绑定续作需显式 workId。");
      },
    ]);
    await asm.service.sendMessage(OWNER_ID, nl.convId, chatInput("请按已认可脚本写两个文字分镜放进作品里给我审稿，给完就停。只做文字，不要生成视频。"));
    await waitIdle(asm.database, nl.convId);
    assert.deepEqual([...nlTools].sort(), [...TEXT_CREATION_TOOLS.text_continue].sort(), "必须真实进入无绑定 text_continue 受限域");
    assert.match(nlErr, /reviewGroups 必须提供既有 workId/);
    assert.equal(asm.service.snapshot(OWNER_ID, nl.convId).works[0]!.reviewGroups.length, 1);

    // 2) 绑定续作内依次表驱动试：显式错误 workId / 显式空 / 新建 newWorkTitle / 缺来源，随后补全验证失败保护不跳过回复
    const neg = await createTurn1Work(asm, "端到端负例");
    const mutateSteps: Array<(p: ToolDeliverTextDraft) => void> = [
      p => { p.reviewGroups![0]!.workId = "work_wrong"; },
      p => { p.reviewGroups![0]!.workId = ""; },
      p => { p.newWorkTitle = "非法另建"; },
      p => { p.reviewGroups![0]!.items[1]!.inputSources = []; },
    ];
    let stepIdx = 0;
    const stepErrors: boolean[] = [];
    asm.faux!.setResponses([
      ...mutateSteps.map(mutate => (ctx: TranscriptContext) => {
        if (stepIdx > 0) stepErrors.push(Boolean(ctx.messages.filter(m => m.role === "toolResult").at(-1)?.isError));
        stepIdx += 1;
        const confId = (((measureUpstreamContext(ctx).frameState?.works as Work[] | undefined) ?? [])[0]!).reviewGroups[0]!.items[0]!.confirmationId!;
        const p = makeOmittedTwoStoryboards(neg.group.id, neg.item.id, neg.source, confId);
        mutate(p);
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, p as unknown as JsonObject)]);
      }),
      ctx => {
        stepErrors.push(Boolean(ctx.messages.filter(m => m.role === "toolResult").at(-1)?.isError));
        const confId = (((measureUpstreamContext(ctx).frameState?.works as Work[] | undefined) ?? [])[0]!).reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, makeOmittedTwoStoryboards(neg.group.id, neg.item.id, neg.source, confId) as unknown as JsonObject)]);
      },
      ctx => {
        assert.equal(ctx.messages.filter(m => m.role === "toolResult").at(-1)?.isError, false);
        return fauxAssistantMessage("补全后已交付两分镜。");
      },
    ]);
    await asm.service.sendMessage(OWNER_ID, neg.convId, chatInput("认可「口播脚本」v1 这版脚本并继续制作。", {
      reviewConfirmation: { workId: neg.work.id, groupId: neg.group.id, items: [{ itemId: neg.item.id, source: neg.source }], action: "approve_and_continue" },
    }));
    await waitIdle(asm.database, neg.convId);
    assert.deepEqual(stepErrors, [true, true, true, true]);
    assert.equal(asm.service.snapshot(OWNER_ID, neg.convId).works.length, 1);

    // 3) 中途插话暂停（steer 暂停/停手）：拒绝省略 workId 交付，零新分镜落库
    const st = await createTurn1Work(asm, "插话暂停");
    let entered!: () => void;
    const enteredP = new Promise<void>(r => { entered = r; });
    let release!: () => void;
    const releaseP = new Promise<void>(r => { release = r; });
    let blocked = false;
    asm.faux!.setResponses([
      async ctx => {
        entered();
        await releaseP;
        const confId = (((measureUpstreamContext(ctx).frameState?.works as Work[] | undefined) ?? [])[0]!).reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, makeOmittedTwoStoryboards(st.group.id, st.item.id, st.source, confId) as unknown as JsonObject)]);
      },
      ctx => {
        blocked = Boolean(ctx.messages.filter(m => m.role === "toolResult").at(-1)?.isError);
        return fauxAssistantMessage("已按你的插话暂停。");
      },
    ]);
    const sent = await asm.service.sendMessage(OWNER_ID, st.convId, chatInput("认可「口播脚本」v1 这版脚本并继续制作。", {
      reviewConfirmation: { workId: st.work.id, groupId: st.group.id, items: [{ itemId: st.item.id, source: st.source }], action: "approve_and_continue" },
    }));
    await enteredP;
    await asm.service.sendMessage(OWNER_ID, st.convId, chatInput("先停手，暂停一下别生成分镜了。", {
      mode: "steer", steerRequestId: sent.receipt.requestId,
    }));
    release();
    await waitIdle(asm.database, st.convId);
    assert.equal(blocked, true);
    assert.equal(asm.service.snapshot(OWNER_ID, st.convId).works[0]!.reviewGroups.length, 1);
  });

  test("省略 workId 服务端核验负例表、F7 重放与显式 workId 零额外核验", { timeout: 30_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-omit-srv-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const asm = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => asm.close());

    const { convId, work, group, item, source } = await createTurn1Work(asm, "服务端矩阵与重放");
    let entered!: () => void;
    const enteredP = new Promise<void>(r => { entered = r; });
    let release!: () => void;
    const releaseP = new Promise<void>(r => { release = r; });
    asm.faux!.setResponses([async () => { entered(); await releaseP; return fauxAssistantMessage("done"); }]);
    const sent = await asm.service.sendMessage(OWNER_ID, convId, chatInput("认可「口播脚本」v1 这版脚本并继续制作。", {
      reviewConfirmation: { workId: work.id, groupId: group.id, items: [{ itemId: item.id, source }], action: "approve_and_continue" },
    }));
    await enteredP;
    try {

    const req = asm.database.prepare("SELECT id, message_id, execution_epoch FROM requests WHERE id = ?")
      .get(sent.receipt.requestId) as { id: string; message_id: string; execution_epoch: number };
    const textCreation = resolveTextCreationDomain(asm.database, req.id, req.message_id)!;
    assert.ok(textCreation?.domain === "text_continue" && textCreation.approvedBinding !== null);
    const confId = textCreation.approvedBinding!.confirmationId;
    const validOmitted = makeOmittedTwoStoryboards(group.id, item.id, source, confId);
    const makeCtx = (toolCallId: string, actionSourceMessageId = req.message_id) => ({
      actorId: OWNER_ID, conversationId: convId, requestId: req.id, executionEpoch: req.execution_epoch,
      target: null, toolCallId, actionSourceMessageId,
    }) as unknown as RequestContext;
    const tools = new BusinessTools(asm.database, () => NOW, () => ({}));

    // 服务端表驱动负例（每次 setup 后立刻 teardown，保持单次请求状态干净）
    const serverCases: Array<{
      name: string;
      run: () => Promise<unknown>;
      check: RegExp | ((err: unknown) => boolean);
    }> = [
      { name: "无textCreation直接调用", run: () => tools.deliverTextDraft(makeCtx("tc-n1"), validOmitted), check: /reviewGroups 必须提供既有 workId/ },
      { name: "text_draft域", run: () => tools.deliverTextDraft(makeCtx("tc-n2"), validOmitted, { textCreation: { ...textCreation, domain: "text_draft", workId: null, approvedBinding: null } }), check: /reviewGroups 必须提供既有 workId/ },
      {
        name: "假已有组groupId",
        run: () => {
          const p = makeOmittedTwoStoryboards(group.id, item.id, source, confId);
          p.reviewGroups![0]!.group = { groupId: "grp_other_work" };
          return tools.deliverTextDraft(makeCtx("tc-n3"), p, { textCreation });
        },
        check: /没有找到审阅组/,
      },
      { name: "插话替换actionSourceMessageId", run: () => tools.deliverTextDraft(makeCtx("tc-n4", "msg_steered"), validOmitted, { textCreation }), check: /reviewGroups 必须提供既有 workId/ },
      {
        name: "同请求未消费暂停插话消息",
        run: async () => {
          const steerId = `msg-steer-${randomUUID().slice(0, 8)}`;
          const steerText = "先等等，换个方向再写";
          asm.database.prepare(
            `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, text, state, revision, created_seq, references_json, instruction_facts_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'user', 'chat', ?, 'completed', 1, ?, '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
          ).run(steerId, convId, OWNER_ID, req.id, steerText, nextSeq(asm.database, "messages", convId), JSON.stringify(buildInstructionFacts(steerText)), NOW, NOW);
          try { return await tools.deliverTextDraft(makeCtx("tc-n5"), validOmitted, { textCreation }); }
          finally { asm.database.prepare("DELETE FROM messages WHERE id = ?").run(steerId); }
        },
        check: /reviewGroups 必须提供既有 workId/,
      },
      {
        name: "跨目标target_json",
        run: async () => {
          asm.database.prepare("UPDATE requests SET target_json = ? WHERE id = ?")
            .run(JSON.stringify({ artifactId: source.artifactId, revisionId: source.revisionId, workId: "work_other" }), req.id);
          try { return await tools.deliverTextDraft(makeCtx("tc-n6"), validOmitted, { textCreation }); }
          finally { asm.database.prepare("UPDATE requests SET target_json = NULL WHERE id = ?").run(req.id); }
        },
        check: /reviewGroups 必须提供既有 workId/,
      },
      {
        name: "多作品不唯一",
        run: async () => {
          const second = createWork(asm.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "第二件作品");
          try { return await tools.deliverTextDraft(makeCtx("tc-n7"), validOmitted, { textCreation }); }
          finally { asm.database.prepare("DELETE FROM works WHERE id = ?").run(second.id); }
        },
        check: /reviewGroups 必须提供既有 workId/,
      },
      {
        name: "DB旧修订漂移",
        run: async () => {
          const artRow = getArtifactRow(asm.database, OWNER_ID, source.artifactId)!;
          const driftedRev = insertRevision(asm.database, "2026-12-21T12:10:00.000Z", artRow, source.revisionId, {
            title: "口播脚本", kind: "script", content: { format: "markdown", text: "已更新的 v2。" },
          }, null, "delivered");
          const wDrifted = requireWork(asm.database, OWNER_ID, convId, work.id);
          const stDrifted = parseCreationState(wDrifted);
          const origDraft = stDrifted.groups[0]!.items[0]!.draft;
          stDrifted.groups[0]!.items[0]!.draft = { kind: "artifact_revision", artifactId: artRow.id, revisionId: driftedRev.id, digest: driftedRev.digest };
          writeWorkState(asm.database, "2026-12-21T12:10:01.000Z", wDrifted, stDrifted);
          try { return await tools.deliverTextDraft(makeCtx("tc-n8"), validOmitted, { textCreation }); }
          finally {
            stDrifted.groups[0]!.items[0]!.draft = origDraft;
            writeWorkState(asm.database, "2026-12-21T12:10:02.000Z", requireWork(asm.database, OWNER_ID, convId, work.id), stDrifted);
            asm.database.prepare("UPDATE artifacts SET head_revision_id = ? WHERE id = ?").run(source.revisionId, artRow.id);
            asm.database.prepare("DELETE FROM artifact_revisions WHERE id = ?").run(driftedRev.id);
          }
        },
        check: (err: unknown) => err instanceof AgentToolError && err.code === "STALE_REVISION",
      },
      {
        name: "请求stop_requested",
        run: async () => {
          asm.database.prepare("UPDATE requests SET stop_requested = 1 WHERE id = ?").run(req.id);
          try { return await tools.deliverTextDraft(makeCtx("tc-n9"), validOmitted, { textCreation }); }
          finally { asm.database.prepare("UPDATE requests SET stop_requested = 0 WHERE id = ?").run(req.id); }
        },
        check: /reviewGroups 必须提供既有 workId|已停止/,
      },
      {
        name: "多项非唯一绑定",
        run: async () => {
          const rawConf = (asm.database.prepare("SELECT review_confirmation_json FROM messages WHERE id = ?").get(req.message_id) as { review_confirmation_json: string }).review_confirmation_json;
          const multiConf = JSON.parse(rawConf) as { items: unknown[] };
          multiConf.items.push(multiConf.items[0]);
          asm.database.prepare("UPDATE messages SET review_confirmation_json = ? WHERE id = ?").run(JSON.stringify(multiConf), req.message_id);
          try { return await tools.deliverTextDraft(makeCtx("tc-n10"), validOmitted, { textCreation }); }
          finally { asm.database.prepare("UPDATE messages SET review_confirmation_json = ? WHERE id = ?").run(rawConf, req.message_id); }
        },
        check: /reviewGroups 必须提供既有 workId/,
      },
    ];
    for (const c of serverCases) {
      await assert.rejects(c.run, c.check, `服务端负例必须拒绝：${c.name}`);
    }

    // F7 崩溃窗口落库 + 同/跨 toolCallId 重放 + 篡改拒重放 + 显式 workId 零额外域核验
    const crashTools = new BusinessTools(asm.database, () => NOW, () => ({}), pt => {
      if (pt === "after-deliver-commit") throw new Error("SIMULATED_F7_CRASH");
    });
    await assert.rejects(() => crashTools.deliverTextDraft(makeCtx("tc-f7-1"), validOmitted, { textCreation }), /SIMULATED_F7_CRASH/);
    const rSame = await tools.deliverTextDraft(makeCtx("tc-f7-1"), validOmitted);
    assert.equal(rSame.replayed, true);
    const rDiffOmit = await tools.deliverTextDraft(makeCtx("tc-f7-2"), validOmitted, { textCreation });
    assert.equal(rDiffOmit.replayed, true);
    assert.equal(rDiffOmit.receiptId, rSame.receiptId);
    const explicitSame = makeOmittedTwoStoryboards(group.id, item.id, source, confId);
    explicitSame.reviewGroups![0]!.workId = work.id;
    const rDiffExplicit = await tools.deliverTextDraft(makeCtx("tc-f7-3"), explicitSame, { textCreation });
    assert.equal(rDiffExplicit.replayed, true);
    assert.equal(rDiffExplicit.receiptId, rSame.receiptId);
    const tampered = makeOmittedTwoStoryboards(group.id, item.id, source, confId);
    tampered.items[0]!.text = "篡改正文";
    await assert.rejects(() => tools.deliverTextDraft(makeCtx("tc-f7-4"), tampered, { textCreation }), /已交付其他内容|DELIVERY_CLOSED/);

    const origPrepare = asm.database.prepare.bind(asm.database);
    let extraDomainCheck = 0;
    asm.database.prepare = ((sql: string) => {
      const prepared = origPrepare(sql);
      if (sql.includes("FROM director_continuations") && sql.includes("armed_on_proposal")) {
        const origGet = prepared.get.bind(prepared);
        prepared.get = ((...args: unknown[]) => { extraDomainCheck += 1; return origGet(...args); }) as typeof prepared.get;
      }
      return prepared;
    }) as typeof asm.database.prepare;
    try {
      assert.equal((await tools.deliverTextDraft(makeCtx("tc-f7-5"), explicitSame, { textCreation })).replayed, true);
      assert.equal(extraDomainCheck, 0, "显式传 workId 不得触发省略路径的额外域核验");
    } finally {
      asm.database.prepare = origPrepare;
    }

    assert.equal(asm.service.snapshot(OWNER_ID, convId).works.length, 1);
    assert.equal(asm.service.snapshot(OWNER_ID, convId).works[0]!.reviewGroups.length, 2);
    assert.equal(asm.service.snapshot(OWNER_ID, convId).artifacts.items.length, 3);
    } finally {
      release();
      await waitIdle(asm.database, convId);
    }
  });

  test("单字段交付映射、复合稿/旧载荷兼容、显式空值硬拒与真实形状回归（纯口播省 text + 续分镜不重输出 sections）", { timeout: 30_000 }, async (t: TestContext) => {
    // 1) 正规化契约：省略 text 映射完整原句/合法空引言、复合稿不裁字、旧载荷与修订保留、显式空/空白/类型异常硬拒
    const pureNarration = normalizeTextDraftDeliveryPlan({
      items: [{ title: "口播", kind: "script", narrationText: "雨滴砸在车把上。踩稳这一程。" }],
    });
    assert.deepEqual(pureNarration.items[0]!.content, {
      format: "markdown",
      text: "雨滴砸在车把上。踩稳这一程。",
      narrationText: "雨滴砸在车把上。踩稳这一程。",
    });

    const pureSections = normalizeTextDraftDeliveryPlan({
      items: [{ title: "分段稿", kind: "script", sections: [{ id: "sec_1", title: "第一段", text: "段正文", sourceSectionIds: ["src_1"] }] }],
    });
    assert.deepEqual(pureSections.items[0]!.content, {
      format: "markdown",
      text: "",
      sections: [{ id: "sec_1", title: "第一段", text: "段正文", sourceSectionIds: ["src_1"] }],
    });

    const sectionsWithNarrationOmitText = normalizeTextDraftDeliveryPlan({
      items: [{ title: "分段配音稿", kind: "script", narrationText: "整条逐字旁白。", sections: [{ id: "sec_1", title: "镜1", text: "画面说明" }] }],
    });
    assert.deepEqual(sectionsWithNarrationOmitText.items[0]!.content, {
      format: "markdown",
      text: "",
      narrationText: "整条逐字旁白。",
      sections: [{ id: "sec_1", title: "镜1", text: "画面说明" }],
    });

    const compoundAndRevise = normalizeTextDraftDeliveryPlan({
      items: [
        { title: "复合稿", kind: "script", text: "全局说明不裁剪", narrationText: "逐字旁白", sections: [{ id: "sec_1", title: "镜1", text: "内容" }] },
        { mode: "revise", artifactId: "art_1", baseRevisionId: "rev_1", title: "修订纯口播", kind: "script", narrationText: "修订后原句。" },
      ],
    });
    assert.equal(compoundAndRevise.items[0]!.content.format, "markdown");
    if (compoundAndRevise.items[0]!.content.format === "markdown") {
      assert.equal(compoundAndRevise.items[0]!.content.text, "全局说明不裁剪");
      assert.equal(compoundAndRevise.items[0]!.content.narrationText, "逐字旁白");
      assert.equal(compoundAndRevise.items[0]!.content.sections?.length, 1);
    }
    assert.equal(compoundAndRevise.items[1]!.mode, "revise");
    assert.deepEqual(compoundAndRevise.items[1]!.content, {
      format: "markdown",
      text: "修订后原句。",
      narrationText: "修订后原句。",
    });

    const badItems: Array<{ name: string; item: Record<string, unknown>; match: RegExp }> = [
      { name: "无任何正文", item: { title: "空稿", kind: "script" }, match: /正文不能为空/ },
      { name: "显式空text+口播", item: { title: "空text", kind: "script", text: "", narrationText: "原句" }, match: /正文不能为空/ },
      { name: "显式空白text+口播", item: { title: "空白text", kind: "script", text: "  ", narrationText: "原句" }, match: /正文不能为空/ },
      { name: "text类型异常null", item: { title: "null", kind: "script", text: null, narrationText: "原句" }, match: /text 必须为字符串/ },
      { name: "显式undefined text键", item: { title: "undef", kind: "script", text: undefined, narrationText: "原句" }, match: /text 必须为字符串/ },
      { name: "narrationText空白", item: { title: "空白口播", kind: "script", narrationText: "   " }, match: /narrationText 不能为空白/ },
      { name: "narrationText空串", item: { title: "空口播", kind: "script", text: "正文", narrationText: "" }, match: /narrationText 不能为空白/ },
      { name: "sections空数组", item: { title: "空段", kind: "script", text: "正文", sections: [] }, match: /sections 必须为非空数组/ },
      { name: "sourceSectionIds空数组", item: { title: "空引用", kind: "script", sections: [{ id: "s1", title: "段", text: "文", sourceSectionIds: [] }] }, match: /sourceSectionIds/ },
    ];
    for (const c of badItems) {
      assert.throws(
        () => normalizeTextDraftDeliveryPlan({ items: [c.item as unknown as ToolDeliverTextDraft["items"][number]] }),
        c.match,
        `非法项必须硬拒：${c.name}`,
      );
    }

    // 2) 真实端到端形状回归：Turn 1 纯口播仅交 narrationText（省 text/groupId/itemId/key）-> Turn 2 自编新组 groupId 仍被拒，正确省略后纯 Markdown 分镜不重复 sections 落库
    const root = await mkdtemp(path.join(tmpdir(), "frame-s23-single-field-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const asm = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(() => asm.close());
    const convId = asm.service.createConversation(OWNER_ID, { commandId: "cmd-single-field", title: "雨天单字段回归" }).conversation.id;

    const line = "雨滴砸在车把上，整条街只剩下轮胎切开积水的声音。别急着躲雨，踩稳这一程，风里都是清醒的味道。";
    asm.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
        newWorkTitle: "雨天骑车小短片",
        items: [{ title: "口播脚本", kind: "script", narrationText: line }],
        reviewGroups: [{ group: { title: "口播脚本", nextIntent: "按这版脚本写两个分镜" }, items: [{ itemIndex: 0, label: "口播脚本", role: "content" }] }],
      })]),
    ]);
    await asm.service.sendMessage(OWNER_ID, convId, chatInput(ONLINE_BENCHMARK_TURN1));
    await waitIdle(asm.database, convId);

    const w1 = asm.service.snapshot(OWNER_ID, convId).works[0]!;
    const g1 = w1.reviewGroups[0]!;
    const i1 = g1.items[0]!;
    const src1 = i1.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
    const rev1 = asm.service.readRevision(OWNER_ID, src1.artifactId, src1.revisionId);
    assert.deepEqual(rev1.content, { format: "markdown", text: line, narrationText: line });

    let fakeGroupRejected = false;
    asm.faux!.setResponses([
      ctx => {
        const w = (((measureUpstreamContext(ctx).frameState?.works as Work[] | undefined) ?? [])[0]!);
        const confId = w.reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          items: [{ title: "分镜 1", kind: "script", text: "### 镜头 1\n雨滴特写打在车把上。" }],
          reviewGroups: [{
            workId: w.id,
            group: { groupId: "grp-rain-ride-storyboard-v1", title: "文字分镜" },
            items: [{ itemIndex: 0, label: "分镜 1", role: "storyboard", inputSources: [src1], reviewInputs: [{ groupId: g1.id, itemId: i1.id, source: src1, confirmationId: confId }] }],
          }],
        })]);
      },
      ctx => {
        const lastTr = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        fakeGroupRejected = Boolean(lastTr.isError) && lastTr.content.some(b => b.type === "text" && /没有找到审阅组/.test(b.text));
        const w = (((measureUpstreamContext(ctx).frameState?.works as Work[] | undefined) ?? [])[0]!);
        const confId = w.reviewGroups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          items: [
            { title: "分镜 1", kind: "script", text: "### 镜头 1（0-4s）\n低角度特写雨滴拍打黑色车把与积水反光。" },
            { title: "分镜 2", kind: "script", text: "### 镜头 2（4-8s）\n侧跟拍骑行者穿行细雨与霓虹街角。" },
          ],
          reviewGroups: [{
            workId: w.id,
            group: { title: "文字分镜", nextIntent: null },
            items: [
              { itemIndex: 0, label: "分镜 1", role: "storyboard", inputSources: [src1], reviewInputs: [{ groupId: g1.id, itemId: i1.id, source: src1, confirmationId: confId }] },
              { itemIndex: 1, label: "分镜 2", role: "storyboard", inputSources: [src1], reviewInputs: [{ groupId: g1.id, itemId: i1.id, source: src1, confirmationId: confId }] },
            ],
          }],
        })]);
      },
      () => fauxAssistantMessage("已交付两个纯 Markdown 分镜。"),
    ]);
    await asm.service.sendMessage(OWNER_ID, convId, chatInput("认可「口播脚本」v1 这版脚本并继续制作。", {
      reviewConfirmation: { workId: w1.id, groupId: g1.id, items: [{ itemId: i1.id, source: src1 }], action: "approve_and_continue" },
    }));
    await waitIdle(asm.database, convId);

    assert.equal(fakeGroupRejected, true, "自编新组 group.groupId 必须被服务端硬拒");
    const w2 = asm.service.snapshot(OWNER_ID, convId).works[0]!;
    assert.equal(w2.reviewGroups.length, 2);
    assert.equal(w2.reviewGroups[1]!.items.length, 2);
    for (const sbItem of w2.reviewGroups[1]!.items) {
      const sbSrc = sbItem.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
      const sbRev = asm.service.readRevision(OWNER_ID, sbSrc.artifactId, sbSrc.revisionId);
      assert.equal(sbRev.content.format, "markdown");
      if (sbRev.content.format === "markdown") {
        assert.equal(sbRev.content.sections, undefined, "普通/短分镜纯 Markdown 不应带重复 sections");
        assert.match(sbRev.content.text, /镜头/);
      }
    }
  });
});
