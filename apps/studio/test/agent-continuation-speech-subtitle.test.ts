import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { parseCreationState, requireWork } from "../src/server/agent/creative-work.js";
import {
  CONTINUATION_ACTIVE_TOOLS,
  armProposalContinuation,
  bindContinuationToRun,
  enqueueContinuationOnRunTerminal,
  getContinuationForProposal,
  getContinuationForRun,
  readContinuationAllowedAssets,
  reconcileDirectorContinuations,
  resolveContinuationSpeechSubtitleTarget,
  startContinuationTurn,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import {
  detectFullFilmDelegation,
  hasExplicitRecentUploadBackReference,
  hasExplicitSubtitleDelegation,
} from "../src/server/agent/director/delegation-intent.js";
import { buildInstructionFacts, type InstructionFacts } from "../src/server/agent/instruction-facts.js";
import { assembleOfflineAgent, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { digestOf } from "../src/server/agent/util.js";
import type { MessageInput, ProductionSpec, RevisionRef } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const ownerId = "local-owner";
const ASR_SENTINEL = "ASR_SENTINEL_WOODSHOP_8841";

const STUB_ASR_PYTHON = `#!/bin/sh
echo "$$ $4" >> "$FRAME_TEST_SUB_CONT_DIR/asr_calls.log"
echo '{"words":[{"text":"${ASR_SENTINEL}","offsetMs":120,"durationMs":480},{"text":"木工坊导览","offsetMs":620,"durationMs":540}],"starts":[120],"ends":[1160]}'
`;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitIdle(db: ReturnType<typeof Object>, conversationId: string): Promise<void> {
  const database = db as { prepare: (sql: string) => { pluck: () => { get: (id: string) => number } } };
  for (let i = 0; i < 600; i++) {
    const pending = database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId);
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

async function setupStubAsr(t: TestContext, root: string): Promise<{ readCalls: () => Promise<string[]> }> {
  const asrHome = path.join(root, "asr-home");
  const records = path.join(root, "asr-records");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await mkdir(records, { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  await writeFile(path.join(asrHome, "bin", "python"), STUB_ASR_PYTHON, { mode: 0o755 });
  const saved = {
    FRAME_ASR_HOME: process.env.FRAME_ASR_HOME,
    FRAME_TEST_SUB_CONT_DIR: process.env.FRAME_TEST_SUB_CONT_DIR,
  };
  process.env.FRAME_ASR_HOME = asrHome;
  process.env.FRAME_TEST_SUB_CONT_DIR = records;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return {
    readCalls: async () => {
      try {
        return (await readFile(path.join(records, "asr_calls.log"), "utf8")).split("\n").filter(Boolean);
      } catch {
        return [];
      }
    },
  };
}

async function seedUploadArtifact(
  assembly: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  root: string,
  conversationId: string,
  title: string,
  fileName: string,
  workId: string | null = null,
): Promise<{ artifactId: string; revisionId: string; blobId: string; digest: string }> {
  const filePath = path.join(root, fileName);
  await writeFile(filePath, `dummy-media-${fileName}`);
  const blob = await assembly.production!.blobs.persistFromFileAsync(ownerId, conversationId, filePath, "video/mp4", 4000);
  const now = "2026-12-17T08:00:00.000Z";
  const artifactId = `art-up-${randomUUID().slice(0, 8)}`;
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(artifactId, conversationId, ownerId, title, "video", workId, nextSeq(assembly.database, "artifacts", conversationId), now, now);
  const rev = insertRevision(
    assembly.database,
    now,
    getArtifactRow(assembly.database, ownerId, artifactId)!,
    null,
    {
      title,
      kind: "video",
      content: { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: 4000 },
    },
    null,
    "user_upload",
  );
  return { artifactId, revisionId: rev.id, blobId: blob.id, digest: rev.digest };
}

function insertUserMsg(
  assembly: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    conversationId: string;
    text: string;
    requestId?: string;
    modelBindingJson?: string | null;
    requestState?: "queued" | "running" | "completed" | "failed" | "stopped";
    uploads?: Array<{ artifactId: string; revisionId: string; blobId: string }>;
    targetWorkId?: string | null;
    instructionFactsJson?: string | null | undefined;
  },
): { messageId: string; requestId: string } {
  const now = "2026-12-17T08:01:00.000Z";
  const requestId = params.requestId ?? `req-${randomUUID().slice(0, 8)}`;
  const messageId = `msg-${randomUUID().slice(0, 8)}`;
  const seq = nextSeq(assembly.database, "messages", params.conversationId);
  const qSeq = ((assembly.database.prepare("SELECT COALESCE(MAX(queue_seq), 0) FROM requests WHERE conversation_id = ?").pluck().get(params.conversationId) as number) ?? 0) + 1;
  const uploadsJson = params.uploads?.length
    ? JSON.stringify(params.uploads.map(item => ({
      blobId: item.blobId,
      source: { artifactId: item.artifactId, revisionId: item.revisionId },
      fileName: `${item.artifactId}.mp4`,
      mimeType: "video/mp4",
      mediaKind: "video",
      sizeBytes: 32,
    })))
    : null;
  const refsJson = JSON.stringify({
    artifacts: (params.uploads ?? []).map(item => ({ artifactId: item.artifactId, revisionId: item.revisionId })),
    proposalIds: [],
    runIds: [],
  });
  const targetJson = params.targetWorkId ? JSON.stringify({ artifactId: "art-target", revisionId: "rev-target", workId: params.targetWorkId }) : null;
  const instructionFactsJson = params.instructionFactsJson !== undefined
    ? params.instructionFactsJson
    : JSON.stringify(buildInstructionFacts(params.text));
  assembly.database.prepare(`
    INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,target_json,references_json,uploads_json,instruction_facts_json,created_seq,created_at,updated_at)
    VALUES(?,?,?,?,'user','chat','completed',1,?,?,?,?,?,?,?,?)
  `).run(messageId, params.conversationId, ownerId, requestId, params.text, targetJson, refsJson, uploadsJson, instructionFactsJson, seq, now, now);
  assembly.database.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,target_json,skill_id,model_id,model_binding_json,mode,queue_seq,state,execution_epoch,stop_requested,delivery_closed,message_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,NULL,?,?, 'new', ?, ?, 1, 0, ?, ?, ?, ?)
  `).run(
    requestId,
    params.conversationId,
    ownerId,
    `cmd-${requestId}`,
    params.text,
    targetJson,
    params.modelBindingJson === null ? null : "faux-text",
    params.modelBindingJson === undefined ? JSON.stringify({ providerId: "faux", modelId: "faux-text", connectionId: "offline-fixture", configurationRevisionId: "rev-1" }) : params.modelBindingJson,
    qSeq,
    params.requestState ?? "completed",
    params.modelBindingJson === null ? 1 : 0,
    messageId,
    now,
    now,
  );
  return { messageId, requestId };
}

function makeSpeechSpec(
  workId: string,
  scriptRef: { artifactId: string; revisionId: string; digest: string },
  requestSource: { requestId: string; messageId: string } = { requestId: "req-spec", messageId: "msg-spec" },
): ProductionSpec {
  const speechModel = OFFLINE_QUOTE_CATALOG["speech:faux-speech"]!.binding!;
  return {
    type: "paid_production",
    requestSource,
    workId,
    title: "木工坊导览统一配音",
    purpose: "draft",
    scope: "按完整委托生成普通话女声配音",
    inputSources: [{ kind: "artifact_revision", ...scriptRef }],
    reviewInputs: [],
    outputTarget: null,
    maxSpend: { currency: "CNY", amountMinor: 500 },
    operations: [{
      operationId: "voice-1",
      outputSlot: "audio",
      kind: "speech",
      model: speechModel,
      inputs: [{ kind: "artifact_revision", ...scriptRef }],
      parameters: { voiceId: "female_mandarin", format: "mp3" },
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 200 },
      priceKind: "bounded",
    }],
    finalOutput: { operationId: "voice-1", outputSlot: "audio" },
  };
}

function makeToolSpeechSpec(workId: string) {
  return {
    workId,
    title: "木工坊导览统一配音",
    purpose: "draft" as const,
    scope: "按完整委托生成普通话女声配音",
    inputSources: [],
    reviewInputs: [],
    outputTarget: null,
    maxSpend: { currency: "CNY", amountMinor: 500 },
    operations: [{
      operationId: "voice-1",
      outputSlot: "audio",
      kind: "speech" as const,
      model: OFFLINE_QUOTE_CATALOG["speech:faux-speech"]!.binding!,
      modelSource: "default" as const,
      inputs: [{ kind: "text" as const, text: "海港木工坊保留了传统榫卯工艺。" }],
      parameters: { voiceId: "female_mandarin", format: "mp3" as const },
    }],
    finalOutput: { operationId: "voice-1", outputSlot: "audio" },
  };
}

test("detectFullFilmDelegation 放行跨供应商延续祈使与同步字幕授权，严拦单独回忆、转述、只配音与暂缓", () => {
  const crossProviderContinue =
    "这次用 gemini-4-carbon 继续制作刚才上传的海港木工坊导览。沿用第一条里的完整讲解稿、参考造型和交付要求，把这批已备好的素材剪成约90秒1080p完整成片。允许用这批素材必要的缩略图和对白片段给当前模型核对选镜。能复用的检查直接复用，可以先做统一普通话女声配音、同步字幕，然后接着剪完。";
  const verdict = detectFullFilmDelegation(crossProviderContinue);
  assert.equal(verdict.delegated, true, `unexpected rejection: ${verdict.reason}`);
  assert.equal(verdict.targetDurationSeconds, 90);
  assert.equal(hasExplicitRecentUploadBackReference(crossProviderContinue), true);
  assert.equal(hasExplicitSubtitleDelegation(crossProviderContinue), true);

  const continueNoSub = "这次继续制作刚才上传的烘焙工坊短片，按上一条稿件把这批素材剪成60秒完整成片。";
  assert.equal(detectFullFilmDelegation(continueNoSub).delegated, true);
  assert.equal(detectFullFilmDelegation(continueNoSub).targetDurationSeconds, 60);
  assert.equal(hasExplicitRecentUploadBackReference(continueNoSub), true);
  assert.equal(hasExplicitSubtitleDelegation(continueNoSub), false);

  const stepToFinish = "用前面传上来的素材做一条45秒完整成片，先做配音、加同步字幕再接着剪完。";
  assert.equal(detectFullFilmDelegation(stepToFinish).delegated, true);
  assert.equal(hasExplicitRecentUploadBackReference(stepToFinish), true);
  assert.equal(hasExplicitSubtitleDelegation(stepToFinish), true);

  // 严格拒绝：单独回忆、转述、仅原片、只做配音、等确认、含否定
  for (const text of [
    "上次全权委托你做成完整成片",
    "刚才全权委托你把上传素材剪成完整成片",
    "上次你把刚才上传的片子剪成完整成片了",
    "同事刚才说把这批素材剪成90秒完整成片",
    "文档里写着把这批素材剪成完整成片",
    "只做统一普通话女声配音，不要剪辑",
    "先只做统一普通话女声配音和同步字幕",
    "只要刚才上传素材生成的两条原片",
    "先做统一普通话女声配音、同步字幕，等我确认后再接着剪完",
    "把这批素材剪成90秒视频",
  ]) {
    const neg = detectFullFilmDelegation(text);
    assert.equal(neg.delegated, false, `must reject: ${text}`);
  }

  // 字幕授权边界：否定字幕、仅保留既有字幕、未提及字幕、正文内嵌脚本均不得启用同步字幕自动生成
  for (const text of [
    "把这批素材剪成90秒完整成片，不要字幕",
    "把第2镜换掉，保留原配音和字幕",
    "配音和字幕别动，只修第10秒画面",
    "全权委托你用Flow做一条20秒完整成片",
    "把这批素材做成完整成片。\n讲解稿\n屏幕下方会出现同步字幕。",
  ]) {
    assert.equal(hasExplicitSubtitleDelegation(text), false, `must not authorize subtitles: ${text}`);
  }
  assert.equal(hasExplicitRecentUploadBackReference("全权委托你用Flow做一条20秒完整成片"), false);
});

test("跨供应商续做冻结最近同作品上传批次（跳过纯设置消息），绝不越界跨越无关指令或异作品、不恢复旧额外许可", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-cont-uploads-"));
  const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
  t.after(async () => {
    await assembly.close();
    await rm(root, { recursive: true, force: true });
  });

  // 场景 A：首条上传 2 份素材（同作品）→ 隔一条纯模型切换设置消息 → 新供应商完整委托回指最近上传
  const convA = assembly.service.createConversation(ownerId, { commandId: "conv-a", title: "跨供应商冻结" }).conversation.id;
  const workA = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: convA }).workId;
  const up1 = await seedUploadArtifact(assembly, root, convA, "工坊入口镜头", "entry.mp4");
  const up2 = await seedUploadArtifact(assembly, root, convA, "木雕特写镜头", "carve.mp4");
  // 同会话一个未认可的私有草稿（绝不能被全会话放开卷入白名单）
  const privateDraftId = "art-priv-draft";
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(privateDraftId, convA, ownerId, "未认可私有草稿", "video", workA, nextSeq(assembly.database, "artifacts", convA), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
  const privateDraftRev = insertRevision(
    assembly.database,
    "2026-12-17T08:00:00.000Z",
    getArtifactRow(assembly.database, ownerId, privateDraftId)!,
    null,
    { title: "未认可私有草稿", kind: "video", content: { format: "media", blobId: up1.blobId, mimeType: "video/mp4", durationMs: 4000 } },
    null,
    "delivered",
  );
  // 首条带上传并附带旧额外许可（验证续做不会恢复旧许可）
  insertUserMsg(assembly, {
    conversationId: convA,
    text: "把这两段做成90秒木工坊导览，允许额外付费补拍三个新镜头。",
    requestState: "failed",
    uploads: [up1, up2],
    targetWorkId: workA,
  });
  // 纯本地设置消息（model_binding_json IS NULL, state='completed'）
  insertUserMsg(assembly, {
    conversationId: convA,
    text: "切换到 gemini-4-carbon",
    modelBindingJson: null,
    requestState: "completed",
  });
  const contText =
    "这次用 gemini-4-carbon 继续制作刚才上传的木工坊导览。沿用第一条里的讲解稿，把这批已备好的素材剪成约90秒完整成片，先做普通话女声配音、同步字幕，然后接着剪完。";
  const newTurn = insertUserMsg(assembly, { conversationId: convA, text: contText });

  const scriptArtId = "art-script-a";
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(scriptArtId, convA, ownerId, "讲解稿", "script", workA, nextSeq(assembly.database, "artifacts", convA), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
  const scriptRev = insertRevision(
    assembly.database,
    "2026-12-17T08:00:00.000Z",
    getArtifactRow(assembly.database, ownerId, scriptArtId)!,
    null,
    { title: "讲解稿", kind: "script", content: { format: "markdown", text: "欢迎来到海港木工坊。" } },
    null,
    "delivered",
  );
  const specA = makeSpeechSpec(workA, { artifactId: scriptArtId, revisionId: scriptRev.id, digest: scriptRev.digest });
  const propA = "prp-cross-a";
  assembly.database.prepare(
    "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','预计 2 元','2099-01-01T00:00:00.000Z',1,1,'2026-12-17T08:01:00.000Z','2026-12-17T08:01:00.000Z')",
  ).run(propA, convA, ownerId, "dig-a", JSON.stringify(specA));

  const armedA = armProposalContinuation(assembly.database, "2026-12-17T08:01:00.000Z", {
    ownerId,
    conversationId: convA,
    requestId: newTurn.requestId,
    actionSourceMessageId: newTurn.messageId,
    proposalId: propA,
    proposalState: "ready",
    priceDisclosure: "预计 2 元",
    spec: specA,
  });
  assert.equal(armedA.armed, true);
  const rowA = getContinuationForProposal(assembly.database, propA)!;
  const payloadA = JSON.parse(rowA.delegation_json) as ContinuationDelegationPayload;
  assert.equal(payloadA.requiresSubtitles, true);
  assert.equal(payloadA.originalText, contText, "不得恢复首条旧消息里的额外付费补拍许可");
  assert.ok(payloadA.allowedRevisionIds.includes(up1.revisionId));
  assert.ok(payloadA.allowedRevisionIds.includes(up2.revisionId));
  assert.ok(!payloadA.allowedRevisionIds.includes(privateDraftRev.id), "不得全会话放开未认可私有草稿");

  // 场景 B：中间隔了一条无关实质用户指令（非纯设置）→ 保守不跨指令抓取更早上传
  const convB = assembly.service.createConversation(ownerId, { commandId: "conv-b", title: "不跨无关指令" }).conversation.id;
  const workB = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: convB }).workId;
  const upB = await seedUploadArtifact(assembly, root, convB, "旧上传", "old-b.mp4");
  insertUserMsg(assembly, { conversationId: convB, text: "上传了素材", uploads: [upB], targetWorkId: workB });
  insertUserMsg(assembly, { conversationId: convB, text: "先帮我写三句品牌口号" }); // 真实模型请求（非纯设置）
  const turnB = insertUserMsg(assembly, { conversationId: convB, text: contText });
  const scriptB = "art-script-b";
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(scriptB, convB, ownerId, "讲解稿B", "script", workB, nextSeq(assembly.database, "artifacts", convB), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
  const scriptRevB = insertRevision(
    assembly.database,
    "2026-12-17T08:00:00.000Z",
    getArtifactRow(assembly.database, ownerId, scriptB)!,
    null,
    { title: "讲解稿B", kind: "script", content: { format: "markdown", text: "正文B" } },
    null,
    "delivered",
  );
  const specB = makeSpeechSpec(workB, { artifactId: scriptB, revisionId: scriptRevB.id, digest: scriptRevB.digest });
  const propB = "prp-cross-b";
  assembly.database.prepare(
    "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','预计 2 元','2099-01-01T00:00:00.000Z',1,1,'2026-12-17T08:01:00.000Z','2026-12-17T08:01:00.000Z')",
  ).run(propB, convB, ownerId, "dig-b", JSON.stringify(specB));
  armProposalContinuation(assembly.database, "2026-12-17T08:01:00.000Z", {
    ownerId,
    conversationId: convB,
    requestId: turnB.requestId,
    actionSourceMessageId: turnB.messageId,
    proposalId: propB,
    proposalState: "ready",
    priceDisclosure: "预计 2 元",
    spec: specB,
  });
  const payloadB = JSON.parse(getContinuationForProposal(assembly.database, propB)!.delegation_json) as ContinuationDelegationPayload;
  assert.ok(!payloadB.allowedRevisionIds.includes(upB.revisionId), "绝不能跨越无关实质指令冻结更早上传");

  // 场景 C：多作品同会话下，上传归属 work1，新提案绑定 work2 → 绝不跨作品冻结 work1 上传
  const convC = assembly.service.createConversation(ownerId, { commandId: "conv-c", title: "不跨作品" }).conversation.id;
  const workC1 = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: convC }, "作品1").workId;
  const workC2 = seedConfirmedWork(assembly.database, "2026-12-17T08:00:01.000Z", { ownerId, conversationId: convC }, "作品2").workId;
  const upC = await seedUploadArtifact(assembly, root, convC, "作品1素材", "c1.mp4", workC1);
  insertUserMsg(assembly, { conversationId: convC, text: "上传作品1素材", uploads: [upC], targetWorkId: workC1 });
  const turnC = insertUserMsg(assembly, { conversationId: convC, text: contText, targetWorkId: workC2 });
  const scriptC = "art-script-c";
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(scriptC, convC, ownerId, "讲解稿C", "script", workC2, nextSeq(assembly.database, "artifacts", convC), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
  const scriptRevC = insertRevision(
    assembly.database,
    "2026-12-17T08:00:00.000Z",
    getArtifactRow(assembly.database, ownerId, scriptC)!,
    null,
    { title: "讲解稿C", kind: "script", content: { format: "markdown", text: "正文C" } },
    null,
    "delivered",
  );
  const specC = makeSpeechSpec(workC2, { artifactId: scriptC, revisionId: scriptRevC.id, digest: scriptRevC.digest });
  const propC = "prp-cross-c";
  assembly.database.prepare(
    "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','预计 2 元','2099-01-01T00:00:00.000Z',1,1,'2026-12-17T08:01:00.000Z','2026-12-17T08:01:00.000Z')",
  ).run(propC, convC, ownerId, "dig-c", JSON.stringify(specC));
  armProposalContinuation(assembly.database, "2026-12-17T08:01:00.000Z", {
    ownerId,
    conversationId: convC,
    requestId: turnC.requestId,
    actionSourceMessageId: turnC.messageId,
    proposalId: propC,
    proposalState: "ready",
    priceDisclosure: "预计 2 元",
    spec: specC,
  });
  const payloadC = JSON.parse(getContinuationForProposal(assembly.database, propC)!.delegation_json) as ContinuationDelegationPayload;
  assert.ok(!payloadC.allowedRevisionIds.includes(upC.revisionId), "绝不能把作品1的上传混入作品2接续白名单");
});

test("端到端配音成功→原生同源自动生成未认可同步字幕草稿：不扩 Pi 工具、零外发 ASR 原词、零重复付费配音、至多一次幂等", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-speech-sub-e2e-"));
  const asr = await setupStubAsr(t, root);
  const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
  t.after(async () => {
    await assembly.close();
    await rm(root, { recursive: true, force: true });
  });

  // 验证 Pi 接续白名单未扩大（仍保持最小 6 工具）
  assert.deepEqual([...CONTINUATION_ACTIVE_TOOLS], [
    "read_run",
    "read_proposal",
    "read_work",
    "read_artifact",
    "edit_video",
    "render_project",
  ]);

  const convId = assembly.service.createConversation(ownerId, { commandId: "conv-e2e", title: "木工坊导览" }).conversation.id;
  const workId = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: convId }, "海港木工坊导览").workId;
  const uploadedClip = await seedUploadArtifact(assembly, root, convId, "工坊原片", "shop.mp4");

  // 首条带上传（模拟旧供应商欠费失败）+ 中间隔纯切换设置消息
  insertUserMsg(assembly, {
    conversationId: convId,
    text: "帮我把这段素材做成90秒木工坊导览。",
    requestState: "failed",
    uploads: [uploadedClip],
    targetWorkId: workId,
  });
  insertUserMsg(assembly, {
    conversationId: convId,
    text: "换供应商",
    modelBindingJson: null,
    requestState: "completed",
  });

  // 讲解稿修订作为配音输入
  const scriptArtId = "art-script-e2e";
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(scriptArtId, convId, ownerId, "导览讲解稿", "script", workId, nextSeq(assembly.database, "artifacts", convId), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
  const scriptRev = insertRevision(
    assembly.database,
    "2026-12-17T08:00:00.000Z",
    getArtifactRow(assembly.database, ownerId, scriptArtId)!,
    null,
    { title: "导览讲解稿", kind: "script", content: { format: "markdown", text: "海港木工坊保留了传统榫卯工艺。" } },
    null,
    "delivered",
  );

  let llmCalls = 0;
  assembly.faux!.setResponses([
    () => {
      llmCalls += 1;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", {
          spec: makeToolSpeechSpec(workId),
        } as unknown as Record<string, never>),
      ]);
    },
    () => {
      llmCalls += 1;
      return fauxAssistantMessage("已准备好统一普通话女声配音提案，请确认制作。");
    },
    () => {
      llmCalls += 1;
      return fauxAssistantMessage("绝不应在原生同步字幕接续阶段调用文本模型");
    },
  ]);

  const delegationMsg: MessageInput = {
    commandId: "cmd-e2e-delegation",
    text: "这次继续制作刚才上传的海港木工坊导览。沿用第一条里的完整讲解稿和交付要求，把这批已备好的素材剪成约90秒1080p完整成片，可以先做统一普通话女声配音、同步字幕，然后接着剪完。",
    mode: "new",
    target: { artifactId: scriptArtId, revisionId: scriptRev.id, workId },
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
  };
  await assembly.service.sendMessage(ownerId, convId, delegationMsg);
  await waitIdle(assembly.database, convId);
  assert.equal(llmCalls, 2);

  // 确认提案已自动绑定接续并冻结了首条上传素材
  const proposalRow = assembly.database.prepare("SELECT id, digest FROM proposals WHERE conversation_id = ?").get(convId) as { id: string; digest: string };
  const contBeforeAccept = getContinuationForProposal(assembly.database, proposalRow.id)!;
  assert.equal(contBeforeAccept.state, "armed_on_proposal");
  const frozenAssets = readContinuationAllowedAssets(assembly.database, contBeforeAccept);
  assert.ok(frozenAssets.revisions.some(r => r.revisionId === uploadedClip.revisionId), "必须冻结首条上传的精确修订");

  // 用户在工作台确认配音提案 → 配音运行成功（无 TTS 词边界）→ 自动唤醒原生同步字幕接续
  const accepted = assembly.service.acceptProposal(ownerId, proposalRow.id, {
    commandId: "cmd-accept-speech",
    proposalDigest: proposalRow.digest,
  });
  const runId = accepted.run.id;
  for (let i = 0; i < 600; i++) {
    const runState = assembly.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(runId) as string;
    if (runState === "succeeded" || runState === "failed") break;
    await sleep(15);
  }
  assert.equal(assembly.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(runId), "succeeded");
  await waitIdle(assembly.database, convId);

  // 1) 付费配音运行仅执行一次，绝不重复发起新 run
  const runCount = assembly.database.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convId) as number;
  assert.equal(runCount, 1, "已完成的付费配音绝不得再次调用");

  // 2) 原生同源接续直接调用 createSubtitle，不消耗额外 LLM 回合，绝不把 ASR 原词发给模型
  assert.equal(llmCalls, 2, "原生同步字幕接续不得触发额外文本模型调用");
  const asrCalls = await asr.readCalls();
  assert.equal(asrCalls.length, 1, "本地 ASR 仅执行一次");

  // 3) 已基于触发运行的唯一配音修订落库未认可同步字幕草稿 v1
  const speechOut = assembly.database.prepare(`
    SELECT o.output_revision_id, ar.artifact_id
    FROM production_operations o
    JOIN artifact_revisions ar ON ar.id = o.output_revision_id
    WHERE o.run_id = ? AND o.state = 'succeeded'
  `).get(runId) as { output_revision_id: string; artifact_id: string };
  const subRow = assembly.database.prepare(`
    SELECT a.id AS artifact_id, r.id AS revision_id, r.revision_number, r.content_json
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
      AND json_extract(r.content_json, '$.format') = 'subtitles'
  `).get(ownerId, convId, workId) as { artifact_id: string; revision_id: string; revision_number: number; content_json: string } | undefined;
  assert.ok(subRow, "配音完成后必须自动落库同步字幕草稿");
  assert.equal(subRow.revision_number, 1);
  const subContent = JSON.parse(subRow.content_json) as { alignment: string; source: RevisionRef };
  assert.equal(subContent.alignment, "local_asr");
  assert.deepEqual(subContent.source, { artifactId: speechOut.artifact_id, revisionId: speechOut.output_revision_id });

  // 4) 必须停在用户认可一步（绝不伪造确认）
  const approvedCount = assembly.database.prepare(`
    SELECT COUNT(*) FROM work_review_confirmations
    WHERE owner_id = ? AND work_id = ? AND json_extract(subject_json, '$.artifactId') = ?
  `).pluck().get(ownerId, workId, subRow.artifact_id) as number;
  assert.equal(approvedCount, 0, "自动接续绝不能伪造字幕认可");
  const workState = parseCreationState(requireWork(assembly.database, ownerId, convId, workId));
  const subReviewItem = workState.groups.flatMap(g => g.items).find(item => item.role === "subtitle");
  assert.ok(subReviewItem?.draft && subReviewItem.approved === null);

  // 5) 助手回复指引用户校对/认可 v1，空闲时「用这版字幕继续制作」或对话明确要求出片，不再引导旧「继续下一步」，且零泄露 ASR 哨兵原词
  const contFinal = getContinuationForRun(assembly.database, runId)!;
  assert.equal(contFinal.state, "completed");
  const allMessages = assembly.database.prepare("SELECT role, text FROM messages WHERE conversation_id = ? ORDER BY created_seq ASC")
    .all(convId) as Array<{ role: string; text: string }>;
  const lastAssistant = [...allMessages].reverse().find(m => m.role === "assistant")!;
  assert.match(lastAssistant.text, /校对字幕/);
  assert.match(lastAssistant.text, /认可 v1/);
  assert.match(lastAssistant.text, /待审项/);
  assert.match(lastAssistant.text, /无需重复提交/);
  assert.match(lastAssistant.text, /用这版字幕继续制作/);
  assert.match(lastAssistant.text, /对话中明确要求出片/);
  assert.doesNotMatch(lastAssistant.text, /继续下一步/);
  assert.ok(allMessages.every(m => !m.text.includes(ASR_SENTINEL)), "不得向对话或模型外发 ASR 原词");

  // 6) 重启恢复/重放严格幂等：不重复唤醒、不重跑 ASR
  const kicked = reconcileDirectorContinuations(assembly.database, () => "2026-12-17T08:05:00.000Z");
  assert.deepEqual(kicked, []);
  assert.equal((await asr.readCalls()).length, 1);
});

test("接续 createSubtitles 门禁：同源配音至多一次幂等，错源/错作品/无字幕授权/已认可/已取消一律安全拒绝", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-sub-guard-"));
  const asr = await setupStubAsr(t, root);
  const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
  t.after(async () => {
    await assembly.close();
    await rm(root, { recursive: true, force: true });
  });

  const makeRunningSpeechContinuation = async (opts: {
    delegationText: string;
    sourceFactsJson?: string | null;
    seedPreApprovedSub?: boolean;
    seedExternalDraftSub?: boolean;
  }) => {
    const convId = assembly.service.createConversation(ownerId, { commandId: `c-${randomUUID().slice(0, 6)}`, title: "门禁" }).conversation.id;
    const workId = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: convId }).workId;
    const otherWorkId = seedConfirmedWork(assembly.database, "2026-12-17T08:00:01.000Z", { ownerId, conversationId: convId }, "另一作品").workId;
    const wrongSource = await seedUploadArtifact(assembly, root, convId, "无关视频", `wrong-${randomUUID().slice(0, 6)}.mp4`, workId);
    const scriptId = `art-sc-${randomUUID().slice(0, 6)}`;
    assembly.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(scriptId, convId, ownerId, "稿件", "script", workId, nextSeq(assembly.database, "artifacts", convId), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
    const scriptRev = insertRevision(
      assembly.database,
      "2026-12-17T08:00:00.000Z",
      getArtifactRow(assembly.database, ownerId, scriptId)!,
      null,
      { title: "稿件", kind: "script", content: { format: "markdown", text: "测试配音文案" } },
      null,
      "delivered",
    );
    const userTurn = insertUserMsg(assembly, {
      conversationId: convId,
      text: opts.delegationText,
      targetWorkId: workId,
      instructionFactsJson: opts.sourceFactsJson,
    });
    const spec = makeSpeechSpec(workId, { artifactId: scriptId, revisionId: scriptRev.id, digest: scriptRev.digest });
    const proposalId = `prp-${randomUUID().slice(0, 6)}`;
    assembly.database.prepare(
      "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','预计 2 元','2099-01-01T00:00:00.000Z',1,1,'2026-12-17T08:01:00.000Z','2026-12-17T08:01:00.000Z')",
    ).run(proposalId, convId, ownerId, `dig-${proposalId}`, JSON.stringify(spec));
    armProposalContinuation(assembly.database, "2026-12-17T08:01:00.000Z", {
      ownerId,
      conversationId: convId,
      requestId: userTurn.requestId,
      actionSourceMessageId: userTurn.messageId,
      proposalId,
      proposalState: "ready",
      priceDisclosure: "预计 2 元",
      spec,
    });
    const runId = `run-${randomUUID().slice(0, 6)}`;
    const snapId = `snp-${randomUUID().slice(0, 6)}`;
    const actId = `act-${randomUUID().slice(0, 6)}`;
    const authId = `aut-${randomUUID().slice(0, 6)}`;
    const audioFile = path.join(root, `${runId}.wav`);
    await writeFile(audioFile, "RIFF....WAVEfmt ");
    const audioBlob = await assembly.production!.blobs.persistFromFileAsync(ownerId, convId, audioFile, "audio/wav", 3200);
    const speechArtId = `art-sp-${randomUUID().slice(0, 6)}`;
    assembly.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(speechArtId, convId, ownerId, "配音", "audio", workId, nextSeq(assembly.database, "artifacts", convId), "2026-12-17T08:01:10.000Z", "2026-12-17T08:01:10.000Z");
    const speechRev = insertRevision(
      assembly.database,
      "2026-12-17T08:01:10.000Z",
      getArtifactRow(assembly.database, ownerId, speechArtId)!,
      null,
      { title: "配音", kind: "audio", content: { format: "media", blobId: audioBlob.id, mimeType: "audio/wav", durationMs: 3200 } },
      null,
      "production_output",
      null,
      runId,
    );
    assembly.database.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, JSON.stringify(spec), `sdig-${snapId}`, "2026-12-17T08:01:10.000Z");
    assembly.database.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,proposal_id,snapshot_id,title,state,source_request_id,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'succeeded',?,1,1,?,?)")
      .run(runId, ownerId, convId, workId, proposalId, snapId, "木工坊配音", userTurn.requestId, "2026-12-17T08:01:10.000Z", "2026-12-17T08:01:10.000Z");
    assembly.database.prepare("INSERT INTO user_actions(id,owner_id,proposal_id,source,body_json,created_at) VALUES(?,?,?,'ui','{}',?)")
      .run(actId, ownerId, proposalId, "2026-12-17T08:01:10.000Z");
    assembly.database.prepare("INSERT INTO authorizations(id,proposal_id,action_id,run_id,max_minor) VALUES(?,?,?,?,500)")
      .run(authId, proposalId, actId, runId);
    assembly.database.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(runId, "voice-1", JSON.stringify(spec.operations[0]!), audioBlob.id, speechRev.id);

    bindContinuationToRun(assembly.database, "2026-12-17T08:01:11.000Z", {
      ownerId, conversationId: convId, workId, proposalId, runId, actionId: actId,
    });
    const runRow = assembly.database.prepare("SELECT * FROM production_runs WHERE id = ?").get(runId) as Parameters<typeof enqueueContinuationOnRunTerminal>[2];
    const enq = enqueueContinuationOnRunTerminal(assembly.database, "2026-12-17T08:01:12.000Z", runRow, [{ artifactId: speechArtId, revisionId: speechRev.id }])!;
    assert.ok(enq);
    assembly.database.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(enq.requestId);
    startContinuationTurn(assembly.database, "2026-12-17T08:01:13.000Z", enq.requestId);

    const speechRef: RevisionRef = { artifactId: speechArtId, revisionId: speechRev.id };
    if (opts.seedPreApprovedSub || opts.seedExternalDraftSub) {
      const work = requireWork(assembly.database, ownerId, convId, workId);
      const reg = registerSubtitle(assembly.database, "2026-12-17T08:01:11.000Z", { ownerId, conversationId: convId }, work, speechRef, {
        format: "subtitles",
        source: speechRef,
        alignment: "tts_word",
        stylePreset: "clean_bottom",
        cues: [{ id: "c1", startMs: 0, endMs: 2000, text: "已有字幕" }],
      }, null, runId);
      if (opts.seedPreApprovedSub) {
        const subRevRow = assembly.database.prepare("SELECT digest, creation_binding_json FROM artifact_revisions WHERE id = ?").get(reg.artifact.revisionId) as { digest: string; creation_binding_json: string };
        const binding = JSON.parse(subRevRow.creation_binding_json) as { groupId: string; itemId: string };
        const subjectJson = JSON.stringify({
          artifactId: reg.artifact.artifactId,
          digest: subRevRow.digest,
          kind: "artifact_revision",
          revisionId: reg.artifact.revisionId,
        });
        assembly.database.prepare(`
          INSERT INTO work_review_confirmations(id,owner_id,conversation_id,subject_scope,work_id,group_id,item_id,action,subject_json,source_kind,source_id,created_at)
          VALUES(?,?,?,'work_item',?,?,?,'approve',?,'user_message',?,?)
        `).run(
          `conf-${randomUUID().slice(0, 6)}`,
          ownerId,
          convId,
          workId,
          binding.groupId,
          binding.itemId,
          subjectJson,
          userTurn.messageId,
          "2026-12-17T08:01:12.000Z",
        );
      }
    }

    const reqRow = assembly.database.prepare("SELECT message_id FROM requests WHERE id = ?").get(enq.requestId) as { message_id: string };
    const ctx = {
      actorId: ownerId,
      conversationId: convId,
      requestId: enq.requestId,
      executionEpoch: 1,
      toolCallId: `tc-${randomUUID().slice(0, 6)}`,
      target: null,
      actionSourceMessageId: reqRow.message_id,
    } as unknown as RequestContext;
    const tools = new BusinessTools(assembly.database, () => "2026-12-17T08:02:00.000Z", () => OFFLINE_QUOTE_CATALOG, undefined, assembly.production!.blobs);
    return { convId, workId, otherWorkId, wrongSource, speechRef, ctx, tools, contRequestId: enq.requestId, runId, sourceMessageId: userTurn.messageId };
  };

  // 1) 正例 + 至多一次幂等 + 错源/错作品拒绝
  const ok = await makeRunningSpeechContinuation({
    delegationText: "把这批已备好的素材剪成约60秒完整成片，先做普通话女声配音、同步字幕，然后接着剪完。",
  });
  await assert.rejects(
    ok.tools.createSubtitles(ok.ctx, { workId: ok.otherWorkId, source: ok.speechRef, stylePreset: "clean_bottom" }),
    { code: "TARGET_SCOPE_MISMATCH" },
  );
  await assert.rejects(
    ok.tools.createSubtitles(ok.ctx, { workId: ok.workId, source: { artifactId: ok.wrongSource.artifactId, revisionId: ok.wrongSource.revisionId }, stylePreset: "clean_bottom" }),
    { code: "TARGET_SCOPE_MISMATCH" },
  );
  assert.equal((await asr.readCalls()).length, 0);

  const firstSub = await ok.tools.createSubtitles(ok.ctx, { workId: ok.workId, source: ok.speechRef, stylePreset: "clean_bottom" });
  assert.equal(firstSub.revisionNumber, 1);
  assert.equal((await asr.readCalls()).length, 1);
  // 用新 toolCallId 重复同一接续字幕调用：按确定性 commandId 幂等回放，绝不二次识音或升版
  const replayedSub = await ok.tools.createSubtitles(
    { ...ok.ctx, toolCallId: "tc-second-attempt" } as unknown as RequestContext,
    { workId: ok.workId, source: ok.speechRef, stylePreset: "clean_bottom" },
  );
  assert.deepEqual(replayedSub, firstSub);
  assert.equal((await asr.readCalls()).length, 1);

  // 2) 未含字幕授权的完整委托（明确不要字幕）→ 拒绝
  const noSub = await makeRunningSpeechContinuation({
    delegationText: "把这批已备好的素材剪成约60秒完整成片，不要字幕，直接交完整成片。",
  });
  await assert.rejects(
    noSub.tools.createSubtitles(noSub.ctx, { workId: noSub.workId, source: noSub.speechRef, stylePreset: "clean_bottom" }),
    { code: "AUTHORIZATION_REQUIRED" },
  );

  // 3) 已有已认可字幕 → 拒绝覆盖或重生成
  const approved = await makeRunningSpeechContinuation({
    delegationText: "把这批已备好的素材剪成约60秒完整成片，先做配音、同步字幕，然后接着剪完。",
    seedPreApprovedSub: true,
  });
  await assert.rejects(
    approved.tools.createSubtitles(approved.ctx, { workId: approved.workId, source: approved.speechRef, stylePreset: "clean_bottom" }),
    { code: "AUTHORIZATION_REQUIRED" },
  );

  // 4) 已有外部未认可字幕草稿（如词边界自动生成）→ 不重复生成
  const preDraft = await makeRunningSpeechContinuation({
    delegationText: "把这批已备好的素材剪成约60秒完整成片，先做配音、同步字幕，然后接着剪完。",
    seedExternalDraftSub: true,
  });
  await assert.rejects(
    preDraft.tools.createSubtitles(preDraft.ctx, { workId: preDraft.workId, source: preDraft.speechRef, stylePreset: "clean_bottom" }),
    { code: "AUTHORIZATION_REQUIRED" },
  );

  // 5) 用户取消后 → 立刻拒绝
  const cancelled = await makeRunningSpeechContinuation({
    delegationText: "把这批已备好的素材剪成约60秒完整成片，先做配音、同步字幕，然后接着剪完。",
  });
  insertUserMsg(assembly, { conversationId: cancelled.convId, text: "取消自动接续" });
  await assert.rejects(
    cancelled.tools.createSubtitles(cancelled.ctx, { workId: cancelled.workId, source: cancelled.speechRef, stylePreset: "clean_bottom" }),
    { code: "AUTHORIZATION_REQUIRED" },
  );

  // 6) 冻结事实门禁：历史缺省 requiresSubtitles 不新增授权、冻结真/假优先于今天正则、源消息篡改与后到坏事实一律拒绝
  const makeFacts = (text: string, overrides: Partial<InstructionFacts>) => JSON.stringify({
    ...buildInstructionFacts(text),
    ...overrides,
    parserVersion: 1,
    textDigest: digestOf(text),
  } satisfies InstructionFacts);

  // 6a) 新非字幕委托显式写入 requiresSubtitles: false
  const noSubPayload = JSON.parse(getContinuationForRun(assembly.database, noSub.runId)!.delegation_json) as ContinuationDelegationPayload;
  assert.strictEqual(noSubPayload.requiresSubtitles, false);

  // 6b) 历史冻结 delegated+requiresSubtitles=true（正文不命中今天正则）-> 放行；删除 delegation.requiresSubtitles（历史缺省）-> 拒绝
  const nonRegexText = "按旧版冻结委托推进本片制作。";
  assert.equal(detectFullFilmDelegation(nonRegexText).delegated, false);
  assert.equal(hasExplicitSubtitleDelegation(nonRegexText), false);
  const frozenSubOk = await makeRunningSpeechContinuation({
    delegationText: nonRegexText,
    sourceFactsJson: makeFacts(nonRegexText, { delegated: true, requiresSubtitles: true }),
  });
  const frozenCont = getContinuationForRun(assembly.database, frozenSubOk.runId)!;
  assert.equal(resolveContinuationSpeechSubtitleTarget(assembly.database, frozenCont)?.kind, "needs_create");
  const legacyPayload = JSON.parse(frozenCont.delegation_json) as Record<string, unknown>;
  delete legacyPayload.requiresSubtitles;
  assembly.database.prepare("UPDATE director_continuations SET delegation_json = ? WHERE id = ?")
    .run(JSON.stringify(legacyPayload), frozenCont.id);
  assert.equal(resolveContinuationSpeechSubtitleTarget(assembly.database, getContinuationForRun(assembly.database, frozenSubOk.runId)!), null);
  await assert.rejects(
    frozenSubOk.tools.createSubtitles(frozenSubOk.ctx, { workId: frozenSubOk.workId, source: frozenSubOk.speechRef, stylePreset: "clean_bottom" }),
    { code: "AUTHORIZATION_REQUIRED" },
  );

  // 6c) delegation.requiresSubtitles=true 但来源冻结 requiresSubtitles=false（即便正文命中今天正则）-> 拒绝
  const regexSubText = "把这批已备好的素材剪成约60秒完整成片，先做普通话女声配音、同步字幕，然后接着剪完。";
  const frozenSubNo = await makeRunningSpeechContinuation({
    delegationText: regexSubText,
    sourceFactsJson: makeFacts(regexSubText, { delegated: true, requiresSubtitles: false }),
  });
  const contNo = getContinuationForRun(assembly.database, frozenSubNo.runId)!;
  assembly.database.prepare("UPDATE director_continuations SET delegation_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...(JSON.parse(contNo.delegation_json) as Record<string, unknown>), requiresSubtitles: true }), contNo.id);
  assert.equal(resolveContinuationSpeechSubtitleTarget(assembly.database, getContinuationForRun(assembly.database, frozenSubNo.runId)!), null);

  // 6d) 源消息原文篡改（破坏 textDigest）与后到用户消息坏事实 -> 均立即拒绝
  const tampered = await makeRunningSpeechContinuation({ delegationText: regexSubText });
  assembly.database.prepare("UPDATE messages SET text = ? WHERE id = ?").run(`${regexSubText} `, tampered.sourceMessageId);
  assert.equal(resolveContinuationSpeechSubtitleTarget(assembly.database, getContinuationForRun(assembly.database, tampered.runId)!), null);
  await assert.rejects(
    tampered.tools.createSubtitles(tampered.ctx, { workId: tampered.workId, source: tampered.speechRef, stylePreset: "clean_bottom" }),
    { code: "AUTHORIZATION_REQUIRED" },
  );

  const badLater = await makeRunningSpeechContinuation({ delegationText: regexSubText });
  insertUserMsg(assembly, { conversationId: badLater.convId, text: "先停手", instructionFactsJson: "{corrupt" });
  assert.equal(resolveContinuationSpeechSubtitleTarget(assembly.database, getContinuationForRun(assembly.database, badLater.runId)!), null);
  await assert.rejects(
    badLater.tools.createSubtitles(badLater.ctx, { workId: badLater.workId, source: badLater.speechRef, stylePreset: "clean_bottom" }),
    { code: "AUTHORIZATION_REQUIRED" },
  );

  assert.equal((await asr.readCalls()).length, 1, "全部安全拒绝分支均不得触发任何 ASR 执行");
});

test("只做配音与用户中途取消均不触发自动接续和本地识音", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-speech-no-cont-"));
  const asr = await setupStubAsr(t, root);
  const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
  t.after(async () => {
    await assembly.close();
    await rm(root, { recursive: true, force: true });
  });

  // 场景 1：只做配音，不做剪辑 → 不绑定接续
  const conv1 = assembly.service.createConversation(ownerId, { commandId: "conv-vo-1", title: "只做配音" }).conversation.id;
  const work1 = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: conv1 }).workId;
  const sc1 = "art-sc-vo1";
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(sc1, conv1, ownerId, "配音稿", "script", work1, nextSeq(assembly.database, "artifacts", conv1), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
  const scRev1 = insertRevision(
    assembly.database,
    "2026-12-17T08:00:00.000Z",
    getArtifactRow(assembly.database, ownerId, sc1)!,
    null,
    { title: "配音稿", kind: "script", content: { format: "markdown", text: "这是一段测试配音。" } },
    null,
    "delivered",
  );
  const voTurn = insertUserMsg(assembly, { conversationId: conv1, text: "先只做统一普通话女声配音和同步字幕，不要剪辑。", targetWorkId: work1 });
  const voSpec = makeSpeechSpec(work1, { artifactId: sc1, revisionId: scRev1.id, digest: scRev1.digest });
  const voProp = "prp-vo-only";
  assembly.database.prepare(
    "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','预计 2 元','2099-01-01T00:00:00.000Z',1,1,'2026-12-17T08:01:00.000Z','2026-12-17T08:01:00.000Z')",
  ).run(voProp, conv1, ownerId, "dig-vo", JSON.stringify(voSpec));
  const voArmed = armProposalContinuation(assembly.database, "2026-12-17T08:01:00.000Z", {
    ownerId,
    conversationId: conv1,
    requestId: voTurn.requestId,
    actionSourceMessageId: voTurn.messageId,
    proposalId: voProp,
    proposalState: "ready",
    priceDisclosure: "预计 2 元",
    spec: voSpec,
  });
  assert.equal(voArmed.armed, false);

  // 场景 2：先完整委托，配音确认后、完成前用户取消自动接续 → 完成时不入队接续、不跑 ASR
  const conv2 = assembly.service.createConversation(ownerId, { commandId: "conv-vo-2", title: "取消接续" }).conversation.id;
  const work2 = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: conv2 }).workId;
  const sc2 = "art-sc-vo2";
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(sc2, conv2, ownerId, "配音稿2", "script", work2, nextSeq(assembly.database, "artifacts", conv2), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
  const scRev2 = insertRevision(
    assembly.database,
    "2026-12-17T08:00:00.000Z",
    getArtifactRow(assembly.database, ownerId, sc2)!,
    null,
    { title: "配音稿2", kind: "script", content: { format: "markdown", text: "取消接续测试配音。" } },
    null,
    "delivered",
  );
  assembly.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("prepare_production", { spec: makeToolSpeechSpec(work2) } as unknown as Record<string, never>)]),
    () => fauxAssistantMessage("配音提案已准备好。"),
    () => fauxAssistantMessage("好的，已取消自动接续。"),
  ]);
  await assembly.service.sendMessage(ownerId, conv2, {
    commandId: "cmd-cancel-del",
    text: "把这批已备好的素材剪成约60秒完整成片，先做普通话女声配音、同步字幕，然后接着剪完。",
    mode: "new",
    target: { artifactId: sc2, revisionId: scRev2.id, workId: work2 },
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
  });
  await waitIdle(assembly.database, conv2);
  const prop2 = assembly.database.prepare("SELECT id, revision FROM proposals WHERE conversation_id = ?").get(conv2) as { id: string; revision: number };
  assert.equal(getContinuationForProposal(assembly.database, prop2.id)?.state, "armed_on_proposal");
  // 确认前/后用户发取消消息
  await assembly.service.sendMessage(ownerId, conv2, {
    commandId: "cmd-cancel-msg",
    text: "取消自动接续",
    mode: "new",
    target: null,
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
  });
  await waitIdle(assembly.database, conv2);
  assert.equal(getContinuationForProposal(assembly.database, prop2.id)?.state, "cancelled");
  assert.equal((await asr.readCalls()).length, 0);
});

test("冻结事实控制回指最近上传与跳过纯进度：区分冻结值与今天正则，坏事实保守不越过", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-speech-frozen-upload-"));
  const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
  t.after(async () => {
    await assembly.close();
    await rm(root, { recursive: true, force: true });
  });

  const makeFacts = (text: string, overrides: Partial<InstructionFacts>) => JSON.stringify({
    ...buildInstructionFacts(text),
    ...overrides,
    parserVersion: 1,
    textDigest: digestOf(text),
  } satisfies InstructionFacts);

  const checkUploadPull = async (opts: {
    priorText?: string;
    priorFacts?: string | null;
    sourceText: string;
    sourceFacts: string | null;
  }) => {
    const convId = assembly.service.createConversation(ownerId, { commandId: `c-${randomUUID().slice(0, 6)}`, title: "冻结回指" }).conversation.id;
    const workId = seedConfirmedWork(assembly.database, "2026-12-17T08:00:00.000Z", { ownerId, conversationId: convId }).workId;
    const uploaded = await seedUploadArtifact(assembly, root, convId, "早期上传", `${randomUUID().slice(0, 6)}.mp4`, workId);
    insertUserMsg(assembly, { conversationId: convId, text: "上传原始素材", uploads: [uploaded], targetWorkId: workId });
    if (opts.priorText !== undefined) {
      insertUserMsg(assembly, { conversationId: convId, text: opts.priorText, instructionFactsJson: opts.priorFacts });
    }
    const turn = insertUserMsg(assembly, { conversationId: convId, text: opts.sourceText, targetWorkId: workId, instructionFactsJson: opts.sourceFacts });
    const scriptId = `art-sc-${randomUUID().slice(0, 6)}`;
    assembly.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(scriptId, convId, ownerId, "稿件", "script", workId, nextSeq(assembly.database, "artifacts", convId), "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z");
    const scriptRev = insertRevision(
      assembly.database, "2026-12-17T08:00:00.000Z", getArtifactRow(assembly.database, ownerId, scriptId)!,
      null, { title: "稿件", kind: "script", content: { format: "markdown", text: "测试文案" } }, null, "delivered",
    );
    const spec = makeSpeechSpec(workId, { artifactId: scriptId, revisionId: scriptRev.id, digest: scriptRev.digest });
    const propId = `prp-${randomUUID().slice(0, 6)}`;
    assembly.database.prepare(
      "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','预计 2 元','2099-01-01T00:00:00.000Z',1,1,'2026-12-17T08:01:00.000Z','2026-12-17T08:01:00.000Z')",
    ).run(propId, convId, ownerId, `dig-${propId}`, JSON.stringify(spec));
    const armed = armProposalContinuation(assembly.database, "2026-12-17T08:01:00.000Z", {
      ownerId, conversationId: convId, requestId: turn.requestId, actionSourceMessageId: turn.messageId,
      proposalId: propId, proposalState: "ready", priceDisclosure: "预计 2 元", spec,
    });
    const payload = armed.armed
      ? JSON.parse(getContinuationForProposal(assembly.database, propId)!.delegation_json) as ContinuationDelegationPayload
      : null;
    return { armed: armed.armed, payload, pulled: Boolean(payload?.allowedRevisionIds.includes(uploaded.revisionId)) };
  };

  // 正向：非今天回指/纯进度正文，按冻结 recentUploadBackReference=true 与 pureStatusInquiry=true 生效
  const plainText = "按旧版冻结委托推进制作。";
  assert.equal(hasExplicitRecentUploadBackReference(plainText), false);
  const pulled = await checkUploadPull({
    priorText: "旧版纯进度占位句",
    priorFacts: makeFacts("旧版纯进度占位句", { pureStatusInquiry: true }),
    sourceText: plainText,
    sourceFacts: makeFacts(plainText, { delegated: true, targetDurationSeconds: 45, requiresSubtitles: false, recentUploadBackReference: true }),
  });
  assert.equal(pulled.armed, true);
  assert.strictEqual(pulled.payload?.requiresSubtitles, false);
  assert.equal(pulled.pulled, true);

  // 反向：今天命中回指正则但冻结 recentUploadBackReference=false -> 不抓取
  const regexBackRef = "这次继续制作刚才上传的木工坊导览，把这批素材剪成60秒完整成片，不要字幕。";
  assert.equal(hasExplicitRecentUploadBackReference(regexBackRef), true);
  assert.equal((await checkUploadPull({
    sourceText: regexBackRef,
    sourceFacts: makeFacts(regexBackRef, { delegated: true, requiresSubtitles: false, recentUploadBackReference: false }),
  })).pulled, false);

  // 中间消息为“还要多久啊”但冻结 false / NULL / 损坏JSON / 未知版本 / 摘要不符 -> 均保守不跳过
  for (const priorFacts of [
    makeFacts("还要多久啊", { pureStatusInquiry: false }),
    null,
    "{broken",
    JSON.stringify({ ...buildInstructionFacts("还要多久啊"), parserVersion: 99 }),
    JSON.stringify({ ...buildInstructionFacts("别的正文"), parserVersion: 1 }),
  ]) {
    assert.equal((await checkUploadPull({
      priorText: "还要多久啊",
      priorFacts,
      sourceText: regexBackRef,
      sourceFacts: makeFacts(regexBackRef, { delegated: true, requiresSubtitles: false, recentUploadBackReference: true }),
    })).pulled, false);
  }
});
