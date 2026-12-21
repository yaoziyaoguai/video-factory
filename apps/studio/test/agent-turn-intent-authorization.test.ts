import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  buildInstructionFacts,
  effectiveRequestedDurationSeconds,
  hasExtendedInstructionFacts,
  INSTRUCTION_FACTS_EXT_VERSION,
  INSTRUCTION_FACTS_PARSER_VERSION,
  readInstructionFacts,
  type InstructionFactsV1Legacy,
} from "../src/server/agent/instruction-facts.js";
import {
  detectFullFilmDelegation,
  extractRequestedDurationSeconds,
  extractTargetDurationSeconds,
  isExplicitStopOrCancel,
  isRawClipsOnlyIntent,
} from "../src/server/agent/director/delegation-intent.js";
import {
  assessGenerationProhibitions,
  forbidsExtraPaidProduction,
} from "../src/server/agent/director/review-intent.js";
import {
  enqueueContinuationOnRunTerminal,
  getContinuationForProposal,
  listActiveContinuationsForConversation,
  toActiveContinuationContext,
} from "../src/server/agent/director/continuation.js";
import { collectTurnAuthorizationState, readTurnEnvelope } from "../src/server/agent/turn-context.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import {
  emptyReferences,
  getMessageRow,
  getRequestRow,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { digestOf, newAgentId } from "../src/server/agent/util.js";
import type { ToolPrepareProposal, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import type { QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const OWNER = "local-owner";
const NOW = "2026-12-21T10:00:00.000Z";
const clock = () => NOW;
const SAMPLE_MP4_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/agent/sample.mp4");

function seedConversationAndWork(db: AgentDatabase, convId: string, title = "S22 意图验收") {
  db.prepare(
    `INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(convId, OWNER, title, nextSeq(db, "conversations", convId), `pi-${convId}`, NOW, NOW);
  return createWork(db, NOW, { ownerId: OWNER, conversationId: convId }, title);
}

function seedRunningUserTurn(
  db: AgentDatabase,
  convId: string,
  text: string,
  options?: {
    overrideFactsJson?: string | null;
    reviewConfirmation?: Record<string, unknown> | null;
    deliveryClosed?: boolean;
  },
): { requestId: string; messageId: string; nextContext: (sourceMessageId?: string) => RequestContext } {
  const requestId = newAgentId("req");
  const messageId = newAgentId("msg");
  const seq = nextSeq(db, "messages", convId);
  insertMessage(db, NOW, {
    id: messageId,
    conversationId: convId,
    ownerId: OWNER,
    requestId,
    role: "user",
    kind: "chat",
    state: "running",
    text,
    target: null,
    references: emptyReferences(),
    reviewConfirmation: (options?.reviewConfirmation ?? null) as never,
    createdSeq: seq,
  });
  if (options && "overrideFactsJson" in options) {
    db.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?").run(options.overrideFactsJson, messageId);
  }
  insertQueuedRequest(db, NOW, {
    id: requestId,
    conversationId: convId,
    ownerId: OWNER,
    commandId: `cmd-${requestId}`,
    text,
    target: null,
    skillId: null,
    modelId: "faux",
    queueSeq: nextQueueSeq(db, convId),
    messageId,
  });
  db.prepare(
    "UPDATE requests SET state = 'running', execution_epoch = 1, delivery_closed = ?, model_binding_json = ? WHERE id = ?",
  ).run(options?.deliveryClosed ? 1 : 0, JSON.stringify({ providerId: "faux", modelId: "faux-text" }), requestId);
  return {
    requestId,
    messageId,
    nextContext: (sourceMessageId?: string): RequestContext => ({
      actorId: OWNER,
      conversationId: convId,
      requestId,
      executionEpoch: 1,
      toolCallId: newAgentId("tc"),
      target: null,
      actionSourceMessageId: sourceMessageId ?? messageId,
    } as unknown as RequestContext),
  };
}

function appendSteerMessage(
  db: AgentDatabase,
  convId: string,
  requestId: string,
  text: string,
  options?: { overrideFactsJson?: string | null; reviewConfirmation?: Record<string, unknown> | null },
): string {
  const messageId = newAgentId("msg");
  insertMessage(db, NOW, {
    id: messageId,
    conversationId: convId,
    ownerId: OWNER,
    requestId,
    role: "user",
    kind: "chat",
    state: "running",
    text,
    target: null,
    references: emptyReferences(),
    reviewConfirmation: (options?.reviewConfirmation ?? null) as never,
    createdSeq: nextSeq(db, "messages", convId),
  });
  if (options && "overrideFactsJson" in options) {
    db.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?").run(options.overrideFactsJson, messageId);
  }
  return messageId;
}

const VIDEO_BINDING = {
  providerId: "ark",
  modelId: "seedance",
  connectionId: "conn-ark",
  configurationRevisionId: "cfg-ark",
};
const SPEECH_BINDING = {
  providerId: "edge-tts",
  modelId: "zh-CN-XiaoxiaoNeural",
  connectionId: "free-edge",
  configurationRevisionId: "cfg-edge",
};
const MUSIC_BINDING = {
  providerId: "suno",
  modelId: "music-v1",
  connectionId: "conn-suno",
  configurationRevisionId: "cfg-suno",
};

const TEST_CATALOG: QuoteCatalog = {
  "video:cfg-ark": {
    binding: VIDEO_BINDING,
    quoteMinor: 500,
    priceKind: "bounded",
    maxCreateAttempts: 1,
  },
  "speech:cfg-edge": {
    binding: SPEECH_BINDING,
    quoteMinor: 0,
    priceKind: "bounded",
    maxCreateAttempts: 1,
  },
  "music:cfg-suno": {
    binding: MUSIC_BINDING,
    quoteMinor: 300,
    priceKind: "bounded",
    maxCreateAttempts: 1,
  },
};

function buildProposalInput(
  workId: string,
  kind: "video" | "speech" | "music",
): ToolPrepareProposal {
  const quoteMinor = kind === "video" ? 500 : kind === "speech" ? 0 : 300;
  const op: ToolPrepareProposal["spec"]["operations"][number] = kind === "video"
    ? {
        operationId: "op_v1",
        outputSlot: "v1",
        kind: "video",
        model: VIDEO_BINDING,
        inputs: [{ kind: "text", text: "工厂外景航拍" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      }
    : kind === "speech"
      ? {
          operationId: "op_s1",
          outputSlot: "s1",
          kind: "speech",
          model: SPEECH_BINDING,
          inputs: [{ kind: "text", text: "欢迎参观智能车间。" }],
          parameters: { voiceId: "zh-CN-XiaoxiaoNeural", format: "mp3" },
        }
      : {
          operationId: "op_m1",
          outputSlot: "m1",
          kind: "music",
          model: MUSIC_BINDING,
          inputs: [{ kind: "text", text: "轻快企业背景音乐" }],
          parameters: { durationSeconds: 30, format: "wav" },
        };
  return {
    spec: {
      workId,
      title: `测试${kind}提案`,
      purpose: "draft",
      scope: `测试${kind}`,
      maxSpend: { currency: "CNY", amountMinor: quoteMinor },
      inputSources: [],
      reviewInputs: [],
      ...(kind === "video" ? { outputTarget: finalVideoTarget(workId) } : {}),
      finalOutput: { operationId: op.operationId, outputSlot: op.outputSlot },
      operations: [op],
    },
  };
}

describe("S22-1：统一用户意图、兼容冻结事实、120/121/3分钟总长、停点共享与单轨排除", () => {
  it("120 / 121 / 3分钟总长：v1 targetDurationSeconds 仍限 <=120 或 null，requestedDurationSeconds 保留真实总长且无 86400 人为上限", () => {
    const t120 = "全权交给你做成一条120秒的完整成片，不用等我。";
    const t121 = "全权交给你做成一条121秒的完整成片，不用等我。";
    const t3m = "全权交给你做成一条3分钟的完整成片，配音和同步字幕一起搞定。";
    const t3mZh = "全权委托你做成一条三分钟的完整导览成片。";
    const tLong = "全权交给你做成一条100000秒的完整成片。";
    const tNonDelegated3m = "请把带入的90秒导览改成约3分钟的成片，先不渲染。";

    assert.equal(extractTargetDurationSeconds(t120), 120);
    assert.equal(extractRequestedDurationSeconds(t120), 120);

    assert.equal(extractTargetDurationSeconds(t121), null);
    assert.equal(extractRequestedDurationSeconds(t121), 121);

    assert.equal(extractTargetDurationSeconds(t3m), null);
    assert.equal(extractRequestedDurationSeconds(t3m), 180);

    assert.equal(extractTargetDurationSeconds(t3mZh), null);
    assert.equal(extractRequestedDurationSeconds(t3mZh), 180);

    assert.equal(extractTargetDurationSeconds(tLong), null);
    assert.equal(extractRequestedDurationSeconds(tLong), 100_000);

    assert.equal(extractTargetDurationSeconds(tNonDelegated3m), null);
    assert.equal(extractRequestedDurationSeconds(tNonDelegated3m), 180);

    const f120 = buildInstructionFacts(t120);
    const f121 = buildInstructionFacts(t121);
    const f3m = buildInstructionFacts(t3m);
    const fNonDelegated = buildInstructionFacts(tNonDelegated3m);

    assert.equal(f120.delegated, true);
    assert.equal(f120.targetDurationSeconds, 120);
    assert.equal(f120.requestedDurationSeconds, 120);

    assert.equal(f121.delegated, true);
    assert.equal(f121.targetDurationSeconds, null);
    assert.equal(f121.requestedDurationSeconds, 121);

    assert.equal(f3m.delegated, true);
    assert.equal(f3m.targetDurationSeconds, null);
    assert.equal(f3m.requestedDurationSeconds, 180);
    assert.equal(f3m.requiresSubtitles, true);

    assert.equal(fNonDelegated.delegated, false);
    assert.equal(fNonDelegated.targetDurationSeconds, null);
    assert.equal(fNonDelegated.requestedDurationSeconds, 180);

    // 委托判定返回与冻结事实一致
    assert.equal(detectFullFilmDelegation(t121).targetDurationSeconds, null);
    assert.equal(detectFullFilmDelegation(t121).requestedDurationSeconds, 121);
    assert.equal(detectFullFilmDelegation(t3m).requestedDurationSeconds, 180);

    // 持久化回读保持一致
    assert.deepEqual(readInstructionFacts({ text: t3m, instruction_facts_json: JSON.stringify(f3m) }), f3m);
    assert.equal(effectiveRequestedDurationSeconds(f3m), 180);
    assert.equal(effectiveRequestedDurationSeconds(f121), 121);
  });

  it("兼容与损坏：旧读 v1 可回滚，旧消息纯 v1 照读且不重解历史放权，损坏/未知扩展版本保守拒绝", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-compat-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = openAgentDatabase(dir);
    t.after(() => db.close());

    const convId = "conv-compat";
    const work = seedConversationAndWork(db, convId);

    // 1) 模拟旧版 v1 读取器（只验 10 基础字段与 targetDurationSeconds<=120）读取新版 3分钟 JSON：可安全回滚
    const text3m = "全权交给你做成一条3分钟的完整成片。";
    const newFacts = buildInstructionFacts(text3m);
    assert.equal(newFacts.parserVersion, INSTRUCTION_FACTS_PARSER_VERSION);
    assert.equal(newFacts.extVersion, INSTRUCTION_FACTS_EXT_VERSION);
    assert.equal(newFacts.targetDurationSeconds, null);
    assert.equal(newFacts.requestedDurationSeconds, 180);
    const serialized = JSON.parse(JSON.stringify(newFacts)) as Record<string, unknown>;
    assert.equal(serialized.parserVersion, 1);
    assert.equal(serialized.textDigest, digestOf(text3m));
    assert.equal(serialized.targetDurationSeconds, null);

    // 2) 纯旧版 v1 行（仅有 10 个基础字段，无 extVersion）：照读旧值，且绝不重解原文放行 Flow 剪辑或纯配音例外
    const legacyText = "把这条 Flow 原片剪成 20 秒成片。";
    const legacyV1: InstructionFactsV1Legacy = {
      parserVersion: 1,
      textDigest: digestOf(legacyText),
      delegated: false,
      targetDurationSeconds: null,
      requiresSubtitles: false,
      recentUploadBackReference: false,
      cancelOrDefer: false,
      explicitInstructionChange: false,
      pureStatusInquiry: false,
      subtitleGoal: "blocked",
    };
    const parsedLegacy = readInstructionFacts({ text: legacyText, instruction_facts_json: JSON.stringify(legacyV1) });
    assert.ok(parsedLegacy);
    assert.equal(hasExtendedInstructionFacts(parsedLegacy), false);
    assert.equal(effectiveRequestedDurationSeconds(parsedLegacy), null);

    const legacyTurn = seedRunningUserTurn(db, convId, legacyText, {
      overrideFactsJson: JSON.stringify(legacyV1),
    });
    const legacyReq = getRequestRow(db, OWNER, legacyTurn.requestId)!;
    const legacyAuth = collectTurnAuthorizationState(db, legacyReq, legacyTurn.messageId);
    assert.equal(legacyAuth.factsCorrupt, false);
    assert.equal(legacyAuth.explicitFlowEdit, false, "旧 v1 历史行不得重解原文放行 Flow 剪辑");
    assert.equal(legacyAuth.allowPureSpeechProposal, false, "旧 v1 历史行不得重解原文放行提案例外");

    // 3) 扩展损坏/未知版本/缺字段/不变量冲突：readInstructionFacts 返回 null，回合状态保守拒绝且拦提案
    const badExtCases: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: "未知 extVersion=2", payload: { ...newFacts, extVersion: 2 } },
      { label: "缺少 extVersion 但带扩展字段", payload: (() => { const o = { ...newFacts } as Record<string, unknown>; delete o.extVersion; return o; })() },
      { label: "requestedDurationSeconds=0", payload: { ...newFacts, requestedDurationSeconds: 0 } },
      { label: "requestedDurationSeconds 非整数", payload: { ...newFacts, requestedDurationSeconds: 121.5 } },
      { label: "watchOnly 与 explicitFlowEdit 同真", payload: { ...newFacts, watchOnly: true, explicitFlowEdit: true } },
      { label: "delegated 与 rawClipsOnly 同真", payload: { ...newFacts, delegated: true, rawClipsOnly: true } },
      { label: "缺少 explicitStopOrCancel", payload: (() => { const o = { ...newFacts } as Record<string, unknown>; delete o.explicitStopOrCancel; return o; })() },
      { label: "explicitStopOrCancel 与 delegated 同真", payload: { ...newFacts, explicitStopOrCancel: true, cancelOrDefer: true, delegated: true } },
      { label: "explicitStopOrCancel 与 explicitFlowEdit 同真", payload: { ...newFacts, explicitStopOrCancel: true, cancelOrDefer: true, explicitFlowEdit: true } },
      { label: "explicitStopOrCancel 为真但 cancelOrDefer 为假", payload: { ...newFacts, explicitStopOrCancel: true, cancelOrDefer: false, delegated: false } },
      { label: "非 subtitle_only 却 delegatesRenderAfterSubtitle=true", payload: { ...newFacts, renderWaitKind: "none", delegatesRenderAfterSubtitle: true } },
      { label: "重复 excludedGenerationTracks", payload: { ...newFacts, excludedGenerationTracks: ["music", "music"] } },
      { label: "非法 excludedGenerationTracks", payload: { ...newFacts, excludedGenerationTracks: ["subtitles"] } },
    ];
    for (const c of badExtCases) {
      assert.equal(
        readInstructionFacts({ text: text3m, instruction_facts_json: JSON.stringify(c.payload) }),
        null,
        `损坏扩展应保守返回 null: ${c.label}`,
      );
    }

    const corruptTurn = seedRunningUserTurn(db, convId, "帮我生成一段视频", {
      overrideFactsJson: "{broken-json",
    });
    const corruptReq = getRequestRow(db, OWNER, corruptTurn.requestId)!;
    const corruptAuth = collectTurnAuthorizationState(db, corruptReq, corruptTurn.messageId);
    assert.equal(corruptAuth.factsCorrupt, true);
    assert.equal(corruptAuth.guidance.stopPoint, "corrupt_facts_blocked");
    assert.equal(corruptAuth.explicitFlowEdit, false);

    const tools = new BusinessTools(db, clock, () => TEST_CATALOG);
    await assert.rejects(
      () => tools.prepareProduction(corruptTurn.nextContext(), buildProposalInput(work.id, "video")),
      /损坏|不可验证|保守|只看/,
      "损坏冻结事实时 prepareProduction 必须保守拒绝",
    );
  });

  it("只剪不要生成与单轨排除：只剪旧片拦生成，单轨排除仅拦对应轨道不误伤其他轨道，禁付费仍放行 0 元免费配音", async t => {
    // 纯函数分类验证
    assert.deepEqual(assessGenerationProhibitions("只剪旧片，不要生成"), {
      forbidPaid: false,
      forbidNewGeneration: true,
      excludedTracks: [],
    });
    assert.equal(forbidsExtraPaidProduction("只剪旧片，不要生成"), true);
    assert.equal(forbidsExtraPaidProduction("只剪旧片"), true);

    assert.deepEqual(assessGenerationProhibitions("不要生成配音，帮我用 Flow 生成一条 10 秒视频"), {
      forbidPaid: false,
      forbidNewGeneration: false,
      excludedTracks: ["speech"],
    });
    assert.equal(forbidsExtraPaidProduction("不要生成配音，帮我用 Flow 生成一条 10 秒视频"), false);

    assert.deepEqual(assessGenerationProhibitions("不要重新生成配乐，帮我生成视频"), {
      forbidPaid: false,
      forbidNewGeneration: false,
      excludedTracks: ["music"],
    });
    assert.equal(forbidsExtraPaidProduction("不要重新生成配乐，帮我生成视频"), false);

    assert.deepEqual(assessGenerationProhibitions("不要生成视频，先帮我做一条免费配音"), {
      forbidPaid: false,
      forbidNewGeneration: false,
      excludedTracks: ["video"],
    });

    const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-prohibitions-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = openAgentDatabase(dir);
    t.after(() => db.close());

    const convId = "conv-prohibitions";
    const work = seedConversationAndWork(db, convId);
    const tools = new BusinessTools(db, clock, () => TEST_CATALOG);

    // 1) 只剪旧片不要生成：拦视频与配音提案
    const cutOnlyTurn = seedRunningUserTurn(db, convId, "只剪旧片，不要生成，帮我把第 1 镜和第 2 镜接起来。");
    const cutOnlyAuth = collectTurnAuthorizationState(db, getRequestRow(db, OWNER, cutOnlyTurn.requestId)!, cutOnlyTurn.messageId);
    assert.equal(cutOnlyAuth.forbidNewGeneration, true);
    assert.equal(cutOnlyAuth.guidance.forbidNewGeneration, true);
    await assert.rejects(
      () => tools.prepareProduction(cutOnlyTurn.nextContext(), buildProposalInput(work.id, "video")),
      /仅剪旧片|禁止追加付费或消耗额外积分/,
    );
    await assert.rejects(
      () => tools.prepareProduction(cutOnlyTurn.nextContext(), buildProposalInput(work.id, "speech")),
      /仅剪旧片|禁止追加付费或消耗额外积分/,
    );

    // 2) 单轨排除配音：拦 speech 提案，放行 video 提案
    const noSpeechTurn = seedRunningUserTurn(db, convId, "不要生成配音，帮我生成一条工厂外景视频。");
    const noSpeechAuth = collectTurnAuthorizationState(db, getRequestRow(db, OWNER, noSpeechTurn.requestId)!, noSpeechTurn.messageId);
    assert.deepEqual(noSpeechAuth.excludedGenerationTracks, ["speech"]);
    assert.equal(noSpeechAuth.forbidNewGeneration, false);
    await assert.rejects(
      () => tools.prepareProduction(noSpeechTurn.nextContext(), buildProposalInput(work.id, "speech")),
      /排除生成配音/,
    );
    const allowedVideoProposal = await tools.prepareProduction(noSpeechTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(allowedVideoProposal.id);

    // 3) 单轨排除配乐：拦 music 提案，放行 video 提案
    const noMusicTurn = seedRunningUserTurn(db, convId, "不要重新生成配乐，帮我生成一条工厂外景视频。");
    await assert.rejects(
      () => tools.prepareProduction(noMusicTurn.nextContext(), buildProposalInput(work.id, "music")),
      /排除生成配乐/,
    );
    const allowedVideo2 = await tools.prepareProduction(noMusicTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(allowedVideo2.id);

    // 4) 单轨排除视频：拦 video 提案，放行 0 元 speech 提案
    const noVideoTurn = seedRunningUserTurn(db, convId, "不要生成视频，先帮我做一条免费配音。");
    await assert.rejects(
      () => tools.prepareProduction(noVideoTurn.nextContext(), buildProposalInput(work.id, "video")),
      /排除生成视频/,
    );
    const allowedSpeech = await tools.prepareProduction(noVideoTurn.nextContext(), buildProposalInput(work.id, "speech"));
    assert.ok(allowedSpeech.id);

    // 5) 明确禁止追加付费（非禁新生成）：拦付费视频，放行 0 元免费配音
    const noPaidTurn = seedRunningUserTurn(db, convId, "不要追加付费，不要花钱，只用现有素材和免费工具。");
    await assert.rejects(
      () => tools.prepareProduction(noPaidTurn.nextContext(), buildProposalInput(work.id, "video")),
      /禁止追加付费或消耗额外积分/,
    );
    const freeSpeech = await tools.prepareProduction(noPaidTurn.nextContext(), buildProposalInput(work.id, "speech"));
    assert.ok(freeSpeech.id);
  });

  it("停点统一覆盖：看 / 只出原片 / 先配音先不渲染 / 先看字幕待继续 / 明确委托 / 普通认可与推进 / 新到停止 / 交付关窗", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-stops-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = openAgentDatabase(dir);
    t.after(() => db.close());

    const convId = "conv-stops";
    const work = seedConversationAndWork(db, convId);
    const tools = new BusinessTools(db, clock, () => TEST_CATALOG);

    // 1) 纯看 / 只看
    const watchTurn = seedRunningUserTurn(db, convId, "先只帮我看看原片，别生成。");
    const watchEnv = readTurnEnvelope(db, watchTurn.requestId, watchTurn.messageId, 1)!;
    assert.equal(watchEnv.turnAuthorization.guidance.stopPoint, "watch_only");
    await assert.rejects(
      () => tools.prepareProduction(watchTurn.nextContext(), buildProposalInput(work.id, "video")),
      /只看/,
    );

    // 2) 只出原片（不被 wait_general_confirmation 掩盖，放行原片提案且不挂续剪）
    assert.equal(isRawClipsOnlyIntent("用 Flow 只出两段原片，不要自动剪辑。"), true);
    const rawOnlyText = "只出两段原片，不要自动剪辑。";
    assert.equal(isRawClipsOnlyIntent(rawOnlyText), true);
    const rawTurn = seedRunningUserTurn(db, convId, rawOnlyText);
    const rawEnv = readTurnEnvelope(db, rawTurn.requestId, rawTurn.messageId, 1)!;
    assert.equal(rawEnv.turnAuthorization.guidance.stopPoint, "raw_clips_only");
    assert.equal(rawEnv.turnAuthorization.guidance.delegatedFullFilm, false);
    assert.equal(rawEnv.turnAuthorization.guidance.explicitFlowEdit, false);
    const rawProposal = await tools.prepareProduction(rawTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.equal(getContinuationForProposal(db, rawProposal.id), undefined, "只出原片绝不挂载自动续剪");

    // 3) 先配音先不渲染
    const speechOnlyTurn = seedRunningUserTurn(db, convId, "先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。");
    const speechOnlyEnv = readTurnEnvelope(db, speechOnlyTurn.requestId, speechOnlyTurn.messageId, 1)!;
    assert.equal(speechOnlyEnv.turnAuthorization.guidance.stopPoint, "speech_proposal_only");
    assert.equal(speechOnlyEnv.turnAuthorization.allowPureSpeechProposal, true);
    const speechProposal = await tools.prepareProduction(speechOnlyTurn.nextContext(), buildProposalInput(work.id, "speech"));
    assert.ok(speechProposal.id, "先配音先不渲染应放行纯 speech 提案");
    await assert.rejects(
      () => tools.prepareProduction(speechOnlyTurn.nextContext(), buildProposalInput(work.id, "video")),
      /只看|暂不|停/,
      "先配音先不渲染不得放行视频提案",
    );

    // 4) 先看字幕待继续
    const subWaitTurn = seedRunningUserTurn(db, convId, "把原来那条约90秒的1080p导览片做完。需要我确认字幕时就给我看。");
    const subWaitEnv = readTurnEnvelope(db, subWaitTurn.requestId, subWaitTurn.messageId, 1)!;
    assert.equal(subWaitEnv.turnAuthorization.guidance.stopPoint, "wait_subtitle_confirmation");
    assert.equal(subWaitEnv.turnAuthorization.renderWaitDecision.kind, "subtitle_only");
    assert.equal(
      subWaitEnv.turnAuthorization.renderWaitDecision.kind === "subtitle_only"
        && subWaitEnv.turnAuthorization.renderWaitDecision.renderContinuationAuthorized,
      false,
    );

    // 5) 普通认可（暂停）vs 认可并推进
    const plainApproveTurn = seedRunningUserTurn(db, convId, "认可这版脚本", {
      reviewConfirmation: { workId: work.id, groupId: "g1", action: "approve", items: [] },
    });
    const plainApproveEnv = readTurnEnvelope(db, plainApproveTurn.requestId, plainApproveTurn.messageId, 1)!;
    assert.equal(plainApproveEnv.turnAuthorization.guidance.stopPoint, "plain_review_approval_pause");

    const approveContinueTurn = seedRunningUserTurn(db, convId, "认可并继续制作", {
      reviewConfirmation: { workId: work.id, groupId: "g1", action: "approve_and_continue", items: [] },
    });
    const approveContinueEnv = readTurnEnvelope(db, approveContinueTurn.requestId, approveContinueTurn.messageId, 1)!;
    assert.equal(approveContinueEnv.turnAuthorization.guidance.stopPoint, "none");

    // 6) 明确委托 + 交付关窗（A17/A18）
    const delegatedTurn = seedRunningUserTurn(db, convId, "全权交给你做成一条3分钟的完整成片，不用等我。");
    const delegatedEnv = readTurnEnvelope(db, delegatedTurn.requestId, delegatedTurn.messageId, 1)!;
    assert.equal(delegatedEnv.turnAuthorization.guidance.stopPoint, "none");
    assert.equal(delegatedEnv.turnAuthorization.guidance.delegatedFullFilm, true);
    assert.equal(delegatedEnv.turnAuthorization.guidance.requestedDurationSeconds, 180);
    assert.equal(delegatedEnv.turnAuthorization.guidance.singleRenderMaxSeconds, 120);
    assert.match(delegatedEnv.turnAuthorization.guidance.reason ?? "", /勿重复索要已授权限/);
    assert.match(delegatedEnv.turnAuthorization.guidance.reason ?? "", /120\s*秒硬上限/);

    const closedTurn = seedRunningUserTurn(db, convId, "全权交给你做成一条30秒的完整成片。", { deliveryClosed: true });
    const closedEnv = readTurnEnvelope(db, closedTurn.requestId, closedTurn.messageId, 1)!;
    assert.equal(closedEnv.turnAuthorization.guidance.stopPoint, "delivery_closed");
    await assert.rejects(
      () => tools.prepareProduction(closedTurn.nextContext(), buildProposalInput(work.id, "video")),
      /正式交付|DELIVERY_CLOSED/,
    );

    // 7) 新到未消费停止：只可收紧，绝不放宽
    const tighteningTurn = seedRunningUserTurn(db, convId, "先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。");
    appendSteerMessage(db, convId, tighteningTurn.requestId, "先停一下，不要做了");
    const tightenedEnv = readTurnEnvelope(db, tighteningTurn.requestId, tighteningTurn.messageId, 1)!;
    assert.equal(tightenedEnv.turnAuthorization.guidance.tightenedByNewerUnconsumed, true);
    assert.equal(tightenedEnv.turnAuthorization.guidance.stopPoint, "newer_stop_or_tightened");
    assert.equal(tightenedEnv.turnAuthorization.allowPureSpeechProposal, false);
    await assert.rejects(
      () => tools.prepareProduction(tighteningTurn.nextContext(), buildProposalInput(work.id, "speech")),
      /停止|只看|暂缓/,
      "新到未消费停止消息必须立即收紧并拦截提案",
    );

    // 反方向：初始等待字幕，新到未消费消息要求直接出片，绝不得未消费解锁
    const noLoosenTurn = seedRunningUserTurn(db, convId, "把导览片做完，需要我确认字幕时就给我看。");
    appendSteerMessage(db, convId, noLoosenTurn.requestId, "直接剪辑渲染并交付成片");
    const noLoosenEnv = readTurnEnvelope(db, noLoosenTurn.requestId, noLoosenTurn.messageId, 1)!;
    assert.equal(noLoosenEnv.turnAuthorization.renderWaitDecision.kind, "subtitle_only");
    assert.equal(
      noLoosenEnv.turnAuthorization.renderWaitDecision.kind === "subtitle_only"
        && noLoosenEnv.turnAuthorization.renderWaitDecision.renderContinuationAuthorized,
      false,
      "新到未消费消息绝不得提前解锁字幕等待",
    );

    // 8) C2 多条新到未消费优先级：先“先出字幕/先确认字幕”再“先停一下” -> 绝对停手必须胜出并拦截提案
    const subThenStopTurn = seedRunningUserTurn(db, convId, "帮我生成一段工厂开场视频和配音。");
    appendSteerMessage(db, convId, subThenStopTurn.requestId, "先给我看字幕");
    appendSteerMessage(db, convId, subThenStopTurn.requestId, "先停一下");
    const subThenStopEnv = readTurnEnvelope(db, subThenStopTurn.requestId, subThenStopTurn.messageId, 1)!;
    assert.equal(subThenStopEnv.turnAuthorization.newerTightenReason, "stop_or_cancel", "后到的绝对停手不得被先到的 wait_subtitle 掩盖");
    assert.equal(subThenStopEnv.turnAuthorization.guidance.stopPoint, "newer_stop_or_tightened");
    await assert.rejects(
      () => tools.prepareProduction(subThenStopTurn.nextContext(), buildProposalInput(work.id, "video")),
      /停止|取消|暂缓/,
      "先字幕后停止时 prepareProduction 必须因绝对停手被拦截",
    );
    await assert.rejects(
      () => tools.prepareProduction(subThenStopTurn.nextContext(), buildProposalInput(work.id, "speech")),
      /停止|取消|暂缓/,
      "先字幕后停止时纯配音提案也必须被绝对停手拦截",
    );

    // 9) 保留新到仅要原片 vs 仅缓渲染单做配音 vs 再停手的授权差异
    const newerRawOnlyTurn = seedRunningUserTurn(db, convId, "全权委托你做一条 20 秒完整成片，不用等我。");
    appendSteerMessage(db, convId, newerRawOnlyTurn.requestId, "先只要原片，不要自动剪辑");
    const newerRawOnlyEnv = readTurnEnvelope(db, newerRawOnlyTurn.requestId, newerRawOnlyTurn.messageId, 1)!;
    assert.equal(newerRawOnlyEnv.turnAuthorization.newerTightenReason, "raw_clips_only");
    assert.equal(newerRawOnlyEnv.turnAuthorization.guidance.stopPoint, "raw_clips_only");
    assert.equal(newerRawOnlyEnv.turnAuthorization.guidance.delegatedFullFilm, false);
    const newerRawProp = await tools.prepareProduction(newerRawOnlyTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(newerRawProp.id, "新到仅要原片时仍应允许准备原片提案");

    // 随后再补“先停一下” -> 绝对停手胜出，连原片提案也拦截
    appendSteerMessage(db, convId, newerRawOnlyTurn.requestId, "先停一下");
    const rawThenStopEnv = readTurnEnvelope(db, newerRawOnlyTurn.requestId, newerRawOnlyTurn.messageId, 1)!;
    assert.equal(rawThenStopEnv.turnAuthorization.newerTightenReason, "stop_or_cancel");
    await assert.rejects(
      () => tools.prepareProduction(newerRawOnlyTurn.nextContext(), buildProposalInput(work.id, "video")),
      /停止|取消|暂缓/,
    );

    // 初始明确要求做普通话配音，新到仅补“先不渲染” -> 保留单做纯配音提案放行，拦视频提案
    const speechThenDeferTurn = seedRunningUserTurn(db, convId, "请做一条完整普通话配音和同步字幕。");
    appendSteerMessage(db, convId, speechThenDeferTurn.requestId, "先不渲染");
    const speechThenDeferEnv = readTurnEnvelope(db, speechThenDeferTurn.requestId, speechThenDeferTurn.messageId, 1)!;
    assert.equal(speechThenDeferEnv.turnAuthorization.newerTightenReason, "wait_general");
    assert.equal(speechThenDeferEnv.turnAuthorization.guidance.stopPoint, "speech_proposal_only");
    assert.equal(speechThenDeferEnv.turnAuthorization.allowPureSpeechProposal, true);
    const deferredSpeechProp = await tools.prepareProduction(speechThenDeferTurn.nextContext(), buildProposalInput(work.id, "speech"));
    assert.ok(deferredSpeechProp.id, "新到仅缓渲染时仍应放行纯配音提案");
    await assert.rejects(
      () => tools.prepareProduction(speechThenDeferTurn.nextContext(), buildProposalInput(work.id, "video")),
      /只看|停止|暂/,
      "新到仅缓渲染时不得放行视频提案",
    );
  });

  it("续剪与 Pi [frame-current-state] 传递真实 3分钟总长、披露单次 120s 硬边界且绝不外泄原文或内部摘要字段", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-pi-state-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const app = await assembleOfflineAgent({
      dataDir: dir,
      uiOrigin: "http://127.0.0.1:4398",
      media: { autoStart: false, delayMs: 0 },
    });
    t.after(() => app.close());

    const conv = app.service.createConversation(OWNER, { commandId: "c-s22-state", title: "Pi状态共享" }).conversation;
    const secretPhrase = "内部客户代号X99绝不外泄到状态摘要";
    const capturedFrames: string[] = [];
    app.faux!.setResponses([
      (ctx: TranscriptContext) => {
        for (const msg of ctx.messages) {
          const text = typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content.flatMap(b => (typeof b === "object" && b !== null && "text" in b ? [String((b as { text: unknown }).text)] : [])).join("")
              : "";
          if (text.includes("[frame-current-state]")) capturedFrames.push(text);
        }
        return fauxAssistantMessage("收到，我已了解目标总长与 120 秒单次渲染边界。");
      },
    ]);

    await app.service.sendMessage(OWNER, conv.id, {
      commandId: "cmd-s22-3min",
      text: `全权交给你做成一条3分钟的完整成片，不用等我。${secretPhrase}`,
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
    });

    for (let i = 0; i < 200 && app.service.snapshot(OWNER, conv.id).activeRequestId; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    assert.ok(capturedFrames.length >= 1, "应向 Pi 注入 [frame-current-state]");
    const frameText = capturedFrames.at(-1)!;
    const jsonLine = frameText.slice(frameText.indexOf("[frame-current-state]") + "[frame-current-state]".length).split("\n")[0]!;
    const stateObj = JSON.parse(jsonLine) as {
      turnAuthorization?: {
        stopPoint: string;
        reason: string | null;
        delegatedFullFilm: boolean;
        requestedDurationSeconds: number | null;
        singleRenderMaxSeconds: number;
      };
    };

    assert.ok(stateObj.turnAuthorization, "[frame-current-state] 应包含 turnAuthorization");
    assert.equal(stateObj.turnAuthorization.stopPoint, "none");
    assert.equal(stateObj.turnAuthorization.delegatedFullFilm, true);
    assert.equal(stateObj.turnAuthorization.requestedDurationSeconds, 180);
    assert.equal(stateObj.turnAuthorization.singleRenderMaxSeconds, 120);
    assert.match(stateObj.turnAuthorization.reason ?? "", /180\s*秒/);
    assert.match(stateObj.turnAuthorization.reason ?? "", /120\s*秒硬上限/);

    // 严禁外泄原文、敏感片段、textDigest、parserVersion 或 instruction_facts_json
    const turnAuthJson = JSON.stringify(stateObj.turnAuthorization);
    assert.ok(!turnAuthJson.includes(secretPhrase), "turnAuthorization 严禁外泄原文/敏感内容");
    assert.ok(!turnAuthJson.includes("parserVersion"), "turnAuthorization 严禁外泄内部解析版本");
    assert.ok(!turnAuthJson.includes("textDigest"), "turnAuthorization 严禁外泄原文摘要");
    assert.ok(!frameText.includes("instruction_facts_json"));

    // 验证续剪载荷与唤醒提示同样传递真实 180s 总长并如实披露单次 120s 硬边界（经真实 prepareProduction + authorizeProposal 路径，不手写假表结构）
    const db = app.database;
    const work = createWork(db, NOW, { ownerId: OWNER, conversationId: conv.id }, "3分钟续剪测试");
    const longTurn = seedRunningUserTurn(db, conv.id, "全权交给你做成一条3分钟的完整成片，不用等我。");
    const tools = new BusinessTools(db, clock, () => TEST_CATALOG);
    const prepared = await tools.prepareProduction(longTurn.nextContext(), buildProposalInput(work.id, "speech"));
    const proposalId = prepared.id;

    const contRow = getContinuationForProposal(db, proposalId)!;
    assert.ok(contRow, "3分钟明确委托准备提案后应自动挂载续剪");
    const activeCtx = toActiveContinuationContext({ ...contRow, run_id: "run-stub" });
    assert.equal(activeCtx.delegation.targetDurationSeconds, null, "旧 v1 字段对 3 分钟保持 null");
    assert.equal(activeCtx.delegation.requestedDurationSeconds, 180, "续剪载荷必须传递真实总长 180s");

    const listed = listActiveContinuationsForConversation(db, OWNER, conv.id);
    const hit = listed.find(item => item.proposalId === proposalId)!;
    assert.equal(hit.targetDurationSeconds, null);
    assert.equal(hit.requestedDurationSeconds, 180);

    // 经真实表结构模拟绑定运行成功并唤醒续剪：检查入队提示包含真实 180 秒总长与单次 120 秒硬上限披露
    const propRow = db.prepare("SELECT spec_json, digest FROM proposals WHERE id = ?").get(proposalId) as { spec_json: string; digest: string };
    const runId = newAgentId("run");
    const snapId = newAgentId("snap");
    const actionId = newAgentId("act");
    db.prepare(
      "INSERT INTO user_actions(id, owner_id, proposal_id, source, body_json, created_at) VALUES (?, ?, ?, 'button', '{}', ?)",
    ).run(actionId, OWNER, proposalId, NOW);
    db.prepare(
      "INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES (?, ?, ?, ?)",
    ).run(snapId, propRow.spec_json, propRow.digest, NOW);
    const runSeq = (
      db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM production_runs WHERE conversation_id = ?").get(conv.id) as { n: number }
    ).n;
    db.prepare(
      `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, source_request_id, title, state, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '测试speech提案', 'succeeded', ?, ?, ?)`,
    ).run(runId, OWNER, conv.id, work.id, snapId, proposalId, longTurn.requestId, runSeq, NOW, NOW);
    db.prepare(
      `INSERT INTO authorizations(id, proposal_id, action_id, run_id, max_minor)
       VALUES (?, ?, ?, ?, 0)`,
    ).run(newAgentId("auth"), proposalId, actionId, runId);
    db.prepare(
      "UPDATE director_continuations SET state = 'waiting_for_run', run_id = ? WHERE id = ?",
    ).run(runId, contRow.id);

    const runRow = db.prepare("SELECT * FROM production_runs WHERE id = ?").get(runId) as Parameters<typeof enqueueContinuationOnRunTerminal>[2];
    const enqueued = enqueueContinuationOnRunTerminal(db, NOW, runRow, []);
    assert.ok(enqueued, "3分钟明确委托在运行完成后应正常唤醒续剪");
    const contReq = getRequestRow(db, OWNER, enqueued.requestId)!;
    assert.match(contReq.text, /原委托明确目标总长：180 秒/);
    assert.match(contReq.text, /单次本地渲染硬上限为 120 秒/);
    assert.match(contReq.text, /严禁虚称单次渲染可产出超 120 秒成片/);

    // 验证源消息原文摘要完整
    const srcMsg = getMessageRow(db, OWNER, longTurn.messageId)!;
    assert.equal(readInstructionFacts(srcMsg)?.targetDurationSeconds, null);
    assert.equal(effectiveRequestedDurationSeconds(readInstructionFacts(srcMsg)), 180);
  });

  it("真实门控：rawClipsOnly 已消费生效、纯原片暂缓剪辑不误杀提案、先停一下 steer 切换前后对称拦截且显式新回合可继续、明确等待正反例", async t => {
    // 1) 明确停手/取消 vs 纯原片/暂缓剪辑/引用/免等待 纯函数正反例
    for (const stopText of ["先停一下", "先停一下，不要做了", "停止制作", "取消制作", "别做了", "先别动", "算了", "先停一下，只要原片", "stop now", "cancel this"]) {
      assert.equal(isExplicitStopOrCancel(stopText), true, `应识别为明确停手/取消: ${stopText}`);
      const f = buildInstructionFacts(stopText);
      assert.equal(f.explicitStopOrCancel, true);
      assert.equal(f.cancelOrDefer, true);
      assert.equal(f.delegated, false);
      assert.equal(f.explicitFlowEdit, false);
    }
    for (const nonStopText of [
      "只出原片",
      "只要原片",
      "先出原片",
      "只要原片，等我确认后再剪",
      "先只要原片，不要自动剪辑",
      "撤销委托，只出原片",
      "取消自动剪辑，只要原片",
      "先不渲染",
      "等等，字幕第 2 句有错，需要我确认字幕时就给我看。",
      "不用等我，直接剪辑出片",
      "“先停一下”是刚才说的，现在直接出片",
      "上次说先停一下，这次直接做成片",
      "同事说先停一下，你按最新要求直接剪",
      "我只要看方案",
      "这个版本先别做",
    ]) {
      assert.equal(isExplicitStopOrCancel(nonStopText), false, `不得误判为绝对停手: ${nonStopText}`);
    }

    // 2) 明确等待核心用例与反例事实核对
    const fRaw = buildInstructionFacts("只出原片");
    assert.equal(fRaw.rawClipsOnly, true);
    assert.equal(fRaw.renderWaitKind, "none");
    assert.equal(fRaw.watchOnly, false);
    assert.equal(fRaw.explicitStopOrCancel, false);

    const fShowRawLater = buildInstructionFacts("先给我看原片，稍后再剪");
    assert.equal(fShowRawLater.rawClipsOnly, true);
    assert.equal(fShowRawLater.explicitStopOrCancel, false);
    assert.equal(buildInstructionFacts("先帮我看原片第 3 秒画面，然后把前 3 秒剪掉").rawClipsOnly, false);
    assert.equal(buildInstructionFacts("“先给我看原片”是之前说的，现在直接剪").rawClipsOnly, false);

    // 日常短语单轨排除正反例（不扩大为全局禁生成或禁旧片合并，防否定范围误判）
    const fNoSpeechBare = buildInstructionFacts("不要配音，但剪辑和合成照做。");
    assert.deepEqual(fNoSpeechBare.excludedGenerationTracks, ["speech"]);
    assert.equal(fNoSpeechBare.forbidNewGeneration, false);
    assert.equal(fNoSpeechBare.forbidPaid, false);
    assert.equal(fNoSpeechBare.watchOnly, false);
    assert.equal(fNoSpeechBare.renderWaitKind, "none");

    const fNoMusicBare = buildInstructionFacts("不要配乐");
    assert.deepEqual(fNoMusicBare.excludedGenerationTracks, ["music"]);
    assert.equal(fNoMusicBare.forbidNewGeneration, false);
    assert.equal(fNoMusicBare.forbidPaid, false);

    for (const nonExcludeText of [
      "不要配音太快",
      "不要配乐太大声",
      "不要配音版，换成另一条配音",
      "不要这版配音，换成另一条配音",
      "不要旧配乐，换一首轻快的配乐",
      "不要配音，换成另一条女声配音",
    ]) {
      assert.deepEqual(
        assessGenerationProhibitions(nonExcludeText).excludedTracks,
        [],
        `否定属性或替换旧版不得误排单轨: ${nonExcludeText}`,
      );
    }

    const fRawWait = buildInstructionFacts("只要原片，等我确认后再剪");
    assert.equal(fRawWait.rawClipsOnly, true);
    assert.equal(fRawWait.renderWaitKind, "general");
    assert.equal(fRawWait.explicitStopOrCancel, false);

    const fPlan = buildInstructionFacts("我只要看方案");
    assert.equal(fPlan.renderWaitKind, "general");
    assert.equal(fPlan.explicitStopOrCancel, false);

    const fHoldVer = buildInstructionFacts("这个版本先别做");
    assert.equal(fHoldVer.renderWaitKind, "general");
    assert.equal(fHoldVer.explicitStopOrCancel, false);

    for (const allowEditText of [
      "不用等我，直接剪掉前 1 秒出片",
      "“我只要看方案”是之前说的，现在直接出片",
      "上次说这个版本先别做，这次直接剪出来",
      "配乐先别做，直接出片",
      "只要看方案没问题就直接剪",
    ]) {
      const f = buildInstructionFacts(allowEditText);
      assert.equal(f.renderWaitKind, "none", `反例不得误拦等待: ${allowEditText}`);
      assert.equal(f.explicitStopOrCancel, false, `反例不得误判停手: ${allowEditText}`);
      assert.equal(f.rawClipsOnly, false, `反例不得误判只出原片: ${allowEditText}`);
    }

    // 3) 真实离线装配：注入普通上传 sample.mp4、真实 blobs、production 与 creative 通道，端到端验证门控
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-real-gates-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const app = await assembleOfflineAgent({
      dataDir: dir,
      uiOrigin: "http://127.0.0.1:4397",
      media: { autoStart: false, delayMs: 0 },
    });
    t.after(() => app.close());

    const db = app.database;
    const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
    const conv = app.service.createConversation(OWNER, { commandId: "c-real-gates", title: "S22门控实测" }).conversation;
    const work = createWork(db, NOW, { ownerId: OWNER, conversationId: conv.id }, "普通上传门控测试");

    // 写入普通上传视频（非 Flow 原片），避免 Flow 权限门遮盖普通上传边界
    const mp4Bytes = await readFile(SAMPLE_MP4_PATH);
    const uploadedBlob = blobs.persist(OWNER, conv.id, mp4Bytes, "video/mp4", 4000);
    const uploadedArtifactId = newAgentId("art");
    const uploadedRevId = newAgentId("rev");
    const uploadedRevDigest = digestOf({ blobId: uploadedBlob.id });
    db.prepare(
      `INSERT INTO artifacts(id, owner_id, conversation_id, work_id, title, kind, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'upload.mp4', 'video', ?, 1, ?, ?, ?)`,
    ).run(uploadedArtifactId, OWNER, conv.id, work.id, uploadedRevId, nextSeq(db, "artifacts", conv.id), NOW, NOW);
    db.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, origin_kind, digest, content_json, created_at)
       VALUES (?, ?, 1, 'user_upload', ?, ?, ?)`,
    ).run(
      uploadedRevId,
      uploadedArtifactId,
      uploadedRevDigest,
      JSON.stringify({ format: "media", blobId: uploadedBlob.id, mimeType: "video/mp4", durationMs: 4000 }),
      NOW,
    );

    const creativeStub = {
      workspace: {
        readFile: async () => new Uint8Array(),
        listFiles: async () => [],
        writeFile: async () => {},
        deleteFile: async () => {},
        ensureWorkDir: async () => dir,
        workDir: () => dir,
        stat: async () => null,
      },
      runner: { execute: async () => { throw new Error("stub"); } },
    } as unknown as ConstructorParameters<typeof BusinessTools>[7];
    const edits = new EditService(db, clock, new EventHub(), app.production!);
    const tools = new BusinessTools(db, clock, () => TEST_CATALOG, undefined, blobs, undefined, app.production, creativeStub, false, undefined, edits);

    const uploadedInputRef = {
      kind: "artifact_revision" as const,
      artifactId: uploadedArtifactId,
      revisionId: uploadedRevId,
      digest: uploadedRevDigest,
    };

    const buildRenderInput = (): ToolRenderProject => ({
      workId: work.id,
      title: "普通上传本地渲染",
      purpose: "draft",
      scope: "裁剪普通上传片段",
      inputSources: [uploadedInputRef],
      reviewInputs: [],
      operations: [{
        operationId: "op_r1",
        outputSlot: "out",
        inputs: [uploadedInputRef],
        target: finalVideoTarget(work.id),
        parameters: {
          format: "mp4",
          assembly: "ordered_concat",
          width: 1280,
          height: 720,
        },
      }],
    });

    const buildDirectEditInput = () => ({
      action: "direct" as const,
      workId: work.id,
      clips: [{
        source: { artifactId: uploadedArtifactId, revisionId: uploadedRevId },
        startMs: 0,
        endMs: 2000,
      }] as [{ source: { artifactId: string; revisionId: string }; startMs: number; endMs: number }],
    });

    const buildPublishInput = () => ({
      workId: work.id,
      title: "测试工程",
      files: ["index.mjs"] as [string, ...string[]],
      entrypoint: { argv: ["node", "index.mjs"] as [string, ...string[]] },
      dependencyLocks: [] as string[],
      timelineFiles: [] as string[],
      sourceRevisions: [] as { artifactId: string; revisionId: string }[],
    });

    const buildDeliveryInput = () => ({
      items: [{
        mode: "create" as const,
        kind: "analysis" as const,
        title: "说明",
        content: { format: "markdown" as const, text: "已交付原片说明" },
      }] as [
        {
          mode: "create";
          kind: "analysis";
          title: string;
          content: { format: "markdown"; text: string };
        },
      ],
    });

    const buildPlanMixedCutInput = () => ({
      workId: work.id,
      inputs: [uploadedInputRef],
      segments: [{ kind: "video" as const, inputSlot: 0, startMs: 0, durationMs: 2000 }],
    });

    // A) 已消费原始指令“只出原片”：原片视频提案可准备且不挂续剪，但 edit_video / render_project / publish_project 全部被拦，且可正常交付原片
    const rawOnlyTurn = seedRunningUserTurn(db, conv.id, "只出原片");
    const rawOnlyEnv = readTurnEnvelope(db, rawOnlyTurn.requestId, rawOnlyTurn.messageId, 1)!;
    assert.equal(rawOnlyEnv.turnAuthorization.rawClipsOnly, true);
    assert.equal(rawOnlyEnv.turnAuthorization.explicitStopOrCancel, false);
    assert.equal(rawOnlyEnv.turnAuthorization.guidance.stopPoint, "raw_clips_only");

    const rawOnlyVideoProp = await tools.prepareProduction(rawOnlyTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(rawOnlyVideoProp.id, "只出原片必须仍可准备原片视频提案");
    assert.equal(getContinuationForProposal(db, rawOnlyVideoProp.id), undefined, "只出原片不得挂载自动续剪");

    await assert.rejects(
      () => tools.editVideo(rawOnlyTurn.nextContext(), buildDirectEditInput()),
      /只出原片/,
      "已消费“只出原片”必须拦截 edit_video direct",
    );
    await assert.rejects(
      () => tools.editVideo(rawOnlyTurn.nextContext(), {
        action: "suggest",
        workId: work.id,
        mode: "highlights",
        goal: "挑片段",
        targetMs: 2000,
        sources: [{ artifactId: uploadedArtifactId, revisionId: uploadedRevId }],
      }),
      /只出原片/,
      "已消费“只出原片”必须拦截 edit_video suggest",
    );
    await assert.rejects(
      () => tools.renderProject(rawOnlyTurn.nextContext(), buildRenderInput()),
      /只出原片/,
      "已消费“只出原片”必须拦截 render_project",
    );
    await assert.rejects(
      () => tools.publishProject(rawOnlyTurn.nextContext(), buildPublishInput()),
      /只出原片/,
      "已消费“只出原片”必须拦截 publish_project",
    );
    const rawDelivery = await tools.deliverArtifacts(rawOnlyTurn.nextContext(), buildDeliveryInput());
    assert.ok(rawDelivery.receiptId && rawDelivery.revisions.length === 1, "只出原片仍应允许交付原片");

    // A2) 日常短语“先给我看原片，稍后再剪”：同样原片视频提案可准备，本地剪辑/渲染拦截
    const showRawLaterTurn = seedRunningUserTurn(db, conv.id, "先给我看原片，稍后再剪");
    const showRawLaterProp = await tools.prepareProduction(showRawLaterTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(showRawLaterProp.id, "“先给我看原片，稍后再剪”仍可准备原片视频提案");
    assert.equal(getContinuationForProposal(db, showRawLaterProp.id), undefined);
    await assert.rejects(() => tools.editVideo(showRawLaterTurn.nextContext(), buildDirectEditInput()), /只出原片/);
    await assert.rejects(() => tools.renderProject(showRawLaterTurn.nextContext(), buildRenderInput()), /只出原片/);

    // A3) 日常短语“不要配音，但剪辑和合成照做。”与“不要配乐”：仅拦被排除轨道，放行本地剪辑与其他轨道提案
    const noSpeechEditTurn = seedRunningUserTurn(db, conv.id, "不要配音，但剪辑和合成照做。");
    await assert.rejects(() => tools.prepareProduction(noSpeechEditTurn.nextContext(), buildProposalInput(work.id, "speech")), /排除生成配音/);
    const noSpeechVideoProp = await tools.prepareProduction(noSpeechEditTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(noSpeechVideoProp.id, "“不要配音，但剪辑和合成照做。”不得拦截视频提案");
    const noSpeechEditRes = await tools.editVideo(noSpeechEditTurn.nextContext(), buildDirectEditInput());
    assert.ok("runId" in noSpeechEditRes && noSpeechEditRes.runId, "“不要配音，但剪辑和合成照做。”必须放行本地剪辑合成");
    db.prepare("UPDATE production_runs SET state = 'succeeded' WHERE id = ?").run(noSpeechEditRes.runId);

    const noMusicTurn2 = seedRunningUserTurn(db, conv.id, "不要配乐");
    await assert.rejects(() => tools.prepareProduction(noMusicTurn2.nextContext(), buildProposalInput(work.id, "music")), /排除生成配乐/);
    const noMusicVideoProp = await tools.prepareProduction(noMusicTurn2.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(noMusicVideoProp.id, "“不要配乐”不得拦截视频提案");

    // B) 未消费与已消费的“只要原片，等我确认后再剪”：均不得因 speechSignal=block 误判为绝对停手，原片提案放行，剪辑/渲染/封存拦截
    const rawWaitTurn = seedRunningUserTurn(db, conv.id, "全权交给你做成一条 30 秒的完整成片，不用等我。");
    const rawWaitSteerId = appendSteerMessage(db, conv.id, rawWaitTurn.requestId, "只要原片，等我确认后再剪");

    // B1) actionSourceMessageId 切换前（未消费 steer）
    const rawWaitBeforeEnv = readTurnEnvelope(db, rawWaitTurn.requestId, rawWaitTurn.messageId, 1)!;
    assert.equal(rawWaitBeforeEnv.turnAuthorization.explicitStopOrCancel, false);
    assert.equal(rawWaitBeforeEnv.turnAuthorization.rawClipsOnly, true);
    assert.equal(rawWaitBeforeEnv.turnAuthorization.newerTightenReason, "raw_clips_only");
    assert.equal(rawWaitBeforeEnv.turnAuthorization.guidance.stopPoint, "raw_clips_only");
    const rawWaitPropBefore = await tools.prepareProduction(rawWaitTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(rawWaitPropBefore.id, "未消费“只要原片，等我确认后再剪”不得误杀原片视频提案");
    assert.equal(getContinuationForProposal(db, rawWaitPropBefore.id), undefined);
    await assert.rejects(() => tools.editVideo(rawWaitTurn.nextContext(), buildDirectEditInput()), /只出原片/);
    await assert.rejects(() => tools.renderProject(rawWaitTurn.nextContext(), buildRenderInput()), /只出原片/);
    await assert.rejects(() => tools.publishProject(rawWaitTurn.nextContext(), buildPublishInput()), /只出原片/);

    // B2) actionSourceMessageId 切换到 steer 后（已消费 steer）
    const rawWaitAfterEnv = readTurnEnvelope(db, rawWaitTurn.requestId, rawWaitSteerId, 1)!;
    assert.equal(rawWaitAfterEnv.turnAuthorization.explicitStopOrCancel, false);
    assert.equal(rawWaitAfterEnv.turnAuthorization.rawClipsOnly, true);
    assert.equal(rawWaitAfterEnv.turnAuthorization.newerTightenReason, null);
    assert.equal(rawWaitAfterEnv.turnAuthorization.guidance.stopPoint, "raw_clips_only");
    const rawWaitPropAfter = await tools.prepareProduction(rawWaitTurn.nextContext(rawWaitSteerId), buildProposalInput(work.id, "video"));
    assert.ok(rawWaitPropAfter.id, "已消费“只要原片，等我确认后再剪”必须仍可准备原片视频提案");
    assert.equal(getContinuationForProposal(db, rawWaitPropAfter.id), undefined);
    await assert.rejects(() => tools.editVideo(rawWaitTurn.nextContext(rawWaitSteerId), buildDirectEditInput()), /只出原片/);
    await assert.rejects(() => tools.renderProject(rawWaitTurn.nextContext(rawWaitSteerId), buildRenderInput()), /只出原片/);
    await assert.rejects(() => tools.publishProject(rawWaitTurn.nextContext(rawWaitSteerId), buildPublishInput()), /只出原片/);

    // C) 明确停手“先停一下”：初始消息、未消费 steer（切换前）、已消费 steer（切换 actionSourceMessageId 后）全对称拦截全部写入/渲染/提案
    const assertAllStopped = async (label: string, ctxFactory: () => RequestContext) => {
      await assert.rejects(() => tools.prepareProduction(ctxFactory(), buildProposalInput(work.id, "video")), /停止|取消|暂缓/, `${label}: 视频提案必须被拦`);
      await assert.rejects(() => tools.prepareProduction(ctxFactory(), buildProposalInput(work.id, "speech")), /停止|取消|暂缓/, `${label}: 配音提案必须被拦`);
      await assert.rejects(() => tools.editVideo(ctxFactory(), buildDirectEditInput()), /停止|取消|暂缓/, `${label}: edit_video direct 必须被拦`);
      await assert.rejects(() => tools.renderProject(ctxFactory(), buildRenderInput()), /停止|取消|暂缓/, `${label}: render_project 必须被拦`);
      await assert.rejects(() => tools.publishProject(ctxFactory(), buildPublishInput()), /停止|取消|暂缓/, `${label}: publish_project 必须被拦`);
      await assert.rejects(() => tools.dubFree(ctxFactory(), { workId: work.id, text: "欢迎参观" }), /停止|只看/, `${label}: dub_free 必须被拦`);
      await assert.rejects(() => tools.deliverArtifacts(ctxFactory(), buildDeliveryInput()), /停止|取消|暂缓/, `${label}: deliver_artifacts 必须被拦`);
      await assert.rejects(() => tools.planMixedCut(ctxFactory(), buildPlanMixedCutInput()), /停止|取消|暂缓/, `${label}: plan_mixed_cut 必须被拦`);
    };

    // C1) 初始消息就是“先停一下”
    const initStopTurn = seedRunningUserTurn(db, conv.id, "先停一下");
    const initStopEnv = readTurnEnvelope(db, initStopTurn.requestId, initStopTurn.messageId, 1)!;
    assert.equal(initStopEnv.turnAuthorization.explicitStopOrCancel, true);
    assert.equal(initStopEnv.turnAuthorization.guidance.stopPoint, "stopped_or_cancelled");
    await assertAllStopped("初始先停一下", () => initStopTurn.nextContext());

    // C2) 全权委托后追加“先停一下” steer：切换 actionSourceMessageId 前后各验一次
    const steerStopTurn = seedRunningUserTurn(db, conv.id, "全权交给你做成一条 30 秒的完整成片，不用等我。");
    const stopSteerId = appendSteerMessage(db, conv.id, steerStopTurn.requestId, "先停一下");

    const stopBeforeEnv = readTurnEnvelope(db, steerStopTurn.requestId, steerStopTurn.messageId, 1)!;
    assert.equal(stopBeforeEnv.turnAuthorization.explicitStopOrCancel, true);
    assert.equal(stopBeforeEnv.turnAuthorization.newerTightenReason, "stop_or_cancel");
    assert.equal(stopBeforeEnv.turnAuthorization.guidance.stopPoint, "newer_stop_or_tightened");
    await assertAllStopped("steer切换前(未消费)", () => steerStopTurn.nextContext());

    // 模拟 executor.ts:960 Pi 接收 steer 后把 actionSourceMessageId 切换到 stopSteerId
    const stopAfterEnv = readTurnEnvelope(db, steerStopTurn.requestId, stopSteerId, 1)!;
    assert.equal(stopAfterEnv.turnAuthorization.explicitStopOrCancel, true);
    assert.equal(stopAfterEnv.turnAuthorization.newerTightenReason, null);
    assert.equal(stopAfterEnv.turnAuthorization.guidance.stopPoint, "stopped_or_cancelled");
    assert.notEqual(stopAfterEnv.turnAuthorization.guidance.stopPoint, "none");
    await assertAllStopped("steer切换后(已消费)", () => steerStopTurn.nextContext(stopSteerId));

    // C3) 旧 v1 历史行含“先停一下”：仍保持可读且保守拦截，不放权
    const legacyStopV1: InstructionFactsV1Legacy = {
      parserVersion: 1,
      textDigest: digestOf("先停一下"),
      delegated: false,
      targetDurationSeconds: null,
      requiresSubtitles: false,
      recentUploadBackReference: false,
      cancelOrDefer: true,
      explicitInstructionChange: false,
      pureStatusInquiry: false,
      subtitleGoal: "blocked",
    };
    const legacyStopTurn = seedRunningUserTurn(db, conv.id, "先停一下", {
      overrideFactsJson: JSON.stringify(legacyStopV1),
    });
    const legacyStopEnv = readTurnEnvelope(db, legacyStopTurn.requestId, legacyStopTurn.messageId, 1)!;
    assert.equal(legacyStopEnv.turnAuthorization.factsCorrupt, false);
    assert.equal(legacyStopEnv.turnAuthorization.explicitStopOrCancel, true);
    assert.equal(legacyStopEnv.turnAuthorization.guidance.stopPoint, "stopped_or_cancelled");
    await assertAllStopped("旧v1先停一下", () => legacyStopTurn.nextContext());

    // D) 明确等待“我只要看方案”“这个版本先别做”：真实拦截本地剪辑/渲染
    for (const waitText of ["我只要看方案", "这个版本先别做"]) {
      const waitTurn = seedRunningUserTurn(db, conv.id, waitText);
      const waitEnv = readTurnEnvelope(db, waitTurn.requestId, waitTurn.messageId, 1)!;
      assert.equal(waitEnv.turnAuthorization.renderWaitDecision.kind, "general", `${waitText} 应判为 general 等待`);
      assert.equal(waitEnv.turnAuthorization.guidance.stopPoint, "wait_general_confirmation");
      await assert.rejects(() => tools.editVideo(waitTurn.nextContext(), buildDirectEditInput()), /先确认方案或暂不出片/, `${waitText}: edit_video direct 必须被拦`);
      await assert.rejects(() => tools.renderProject(waitTurn.nextContext(), buildRenderInput()), /先确认方案或暂不出片/, `${waitText}: render_project 必须被拦`);
    }

    // E) 显式新回合（常规普通上传剪辑、引文/历史/免等待/单轨排除）真实放行且不增加用户操作
    for (const allowedText of [
      "把片头剪掉 1 秒，保留原声，直接出片。",
      "不用等我，直接剪掉前 1 秒出片",
      "“我只要看方案”是之前说的，现在直接出片",
      "上次说这个版本先别做，这次直接剪出来",
      "配乐先别做，直接出片",
    ]) {
      const resumeTurn = seedRunningUserTurn(db, conv.id, allowedText);
      const resumeEnv = readTurnEnvelope(db, resumeTurn.requestId, resumeTurn.messageId, 1)!;
      assert.equal(resumeEnv.turnAuthorization.explicitStopOrCancel, false);
      assert.equal(resumeEnv.turnAuthorization.rawClipsOnly, false);
      assert.equal(resumeEnv.turnAuthorization.guidance.stopPoint, "none", `显式新回合放行例不应有停点: ${allowedText}`);
      const edited = await tools.editVideo(resumeTurn.nextContext(), buildDirectEditInput());
      assert.ok("runId" in edited && edited.runId, `显式新回合普通上传应直接受理本地剪辑: ${allowedText}`);
      db.prepare("UPDATE production_runs SET state = 'succeeded' WHERE id = ?").run(edited.runId);
    }
    const resumedPropTurn = seedRunningUserTurn(db, conv.id, "全权交给你做成一条 20 秒的完整成片，不用等我。");
    const resumedProp = await tools.prepareProduction(resumedPropTurn.nextContext(), buildProposalInput(work.id, "video"));
    assert.ok(resumedProp.id, "显式新回合应恢复允许准备制作提案");
  });
});
