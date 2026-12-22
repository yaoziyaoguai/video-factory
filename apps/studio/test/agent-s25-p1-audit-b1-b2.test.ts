import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { auditMixedCutSelection, recordVisualReadReceipt } from "../src/server/agent/director/shot-selection.js";
import { assertPostBindDirectorGuards } from "../src/server/agent/director/work-memory.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import { emptyReferences, insertMessage, nextSeq } from "../src/server/agent/conversation-store.js";
import { FauxMediaPort } from "../src/server/agent/faux-media.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
  type FlowQuoteRequest,
} from "../src/server/agent/flow-browser-media.js";
import { isSingleShotCandidatePlan } from "../src/server/agent/flow-video-plan.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { validateVideoImages, videoImageFeatures } from "../src/server/agent/video-image-inputs.js";
import type { ModelBinding, ModelEntry } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const ownerId = "local-owner";
const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
const flowModel = flowVideoBinding(flowProfile, "test-flow");
const arkModel: ModelBinding = {
  providerId: "ark",
  modelId: "doubao-seedance-2-5-260628",
  connectionId: "test-ark",
  configurationRevisionId: "cfg-ark-1",
};
const legacyTextOnlyModel: ModelBinding = {
  providerId: "ark",
  modelId: "legacy-text-only-v1",
  connectionId: "test-ark",
  configurationRevisionId: "cfg-ark-1",
};
const speechModel = OFFLINE_QUOTE_CATALOG["speech:faux-speech"].binding;

let seq = 0;
const cmd = () => `cmd-b1b2-${++seq}`;
const msgInput = (text: string, overrides: Record<string, unknown> = {}) => ({
  commandId: cmd(),
  text,
  target: null,
  skillId: null,
  proposalRef: null,
  mode: "new" as const,
  steerRequestId: null,
  ...overrides,
});

function parseFrameState(ctx: TranscriptContext): Record<string, unknown> | null {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const msg = ctx.messages[i]!;
    if (msg.role !== "system") continue;
    const text = typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.flatMap(b => (typeof b === "object" && b !== null && "text" in b ? [String((b as { text: unknown }).text)] : [])).join("")
        : "";
    const line = text.split("\n").find(item => item.startsWith("[frame-current-state]"));
    if (line) return JSON.parse(line.slice("[frame-current-state]".length)) as Record<string, unknown>;
  }
  return null;
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const pending = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(10);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function createMockFlowClient(dir: string, quoteRequests: FlowQuoteRequest[]): FlowBrowserClient {
  let q = 0;
  let d = 0;
  return {
    async quote(req) {
      quoteRequests.push(req);
      return {
        channel: req.channel,
        quoteId: `q-${++q}`,
        credits: 60,
        maxCredits: 60,
        unit: "flow_video_credits",
        outputCount: 1,
        inputDigest: flowQuoteInputDigest(req),
      };
    },
    async createTask(req) {
      return { attemptId: req.attemptId, taskId: req.attemptId, channel: req.channel, unit: req.unit, state: "submitted" };
    },
    async getTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "succeeded" };
    },
    async cancelTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
    },
    async downloadMedia(attemptId) {
      const file = path.join(dir, `flow-${attemptId}-${++d}.mp4`);
      await exec("ffmpeg", [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=1280x720:r=24:d=15",
        "-f", "lavfi", "-i", "sine=frequency=660:duration=15",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
      ]);
      const bytes = await readFile(file);
      return {
        finalFile: file,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentType: "video/mp4",
        sizeBytes: bytes.length,
      };
    },
  };
}

async function openAuditRuntime(dir: string, clock: () => string, quoteRequests: FlowQuoteRequest[] = []): Promise<AgentRuntime> {
  const workRoot = path.join(dir, "worker");
  const flowClient = createMockFlowClient(dir, quoteRequests);
  const catalog = (): QuoteCatalog => ({
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    "video:doubao-seedance-2-5-260628": {
      binding: arkModel,
      quoteMinor: 800,
      priceKind: "estimate",
      maxCreateAttempts: 1,
      validate: (op, facts, ctx) => {
        if (op.kind === "video") validateVideoImages(arkModel.modelId, op, facts, ctx);
      },
    },
    "video:legacy-text-only-v1": {
      binding: legacyTextOnlyModel,
      quoteMinor: 500,
      priceKind: "estimate",
      maxCreateAttempts: 1,
    },
    "speech:faux-speech": {
      binding: speechModel,
      quoteMinor: 200,
      priceKind: "bounded",
      maxCreateAttempts: 1,
    },
    "render:mixed_concat": mixedRenderCatalogEntry(),
  });
  const models = (): ModelEntry[] => [
    { binding: flowModel, kind: "video", name: "Google Flow", features: ["t2v"], availability: "configured", verificationNote: "flow", isDefault: false },
    { binding: arkModel, kind: "video", name: "Seedance 2.5", features: ["t2v", "i2v", "subject-ref"], availability: "configured", verificationNote: "ark", isDefault: true },
    { binding: legacyTextOnlyModel, kind: "video", name: "Legacy T2V", features: ["t2v"], availability: "configured", verificationNote: "legacy-t2v", isDefault: false },
    { binding: speechModel, kind: "speech", name: "Faux Speech", features: ["tts"], availability: "configured", verificationNote: "tts", isDefault: true },
  ];
  return createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "b1b2" },
      name: "Faux Text",
      kind: "text",
      features: ["chat", "tools"],
      availability: "configured",
      verificationNote: "fixture",
      isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (db, blobs) => {
        const flow = new FlowMediaPort(db, blobs, clock, {
          client: flowClient,
          workRoot,
          resolveVideo: () => ({ profile: flowProfile }),
          resolveMusic: () => null,
        });
        const fauxMedia = new FauxMediaPort(dir, db, blobs, clock, {
          fixtureRoot: path.join(defaultSkillsRoot, "../fixtures/agent"),
          delayMs: 0,
        });
        const localRender = new LocalRenderPort(db, blobs, clock, { workRoot });
        const port = new RealMediaGateway(localRender, {
          resolveProviderPort: binding => (binding.providerId === "flow-browser" ? flow : fauxMedia),
          clock,
        });
        return { port, catalog, models, flowClient };
      },
    },
  });
}

async function seedUploadedImage(runtime: AgentRuntime, dir: string, convId: string, clock: () => string, name = "hero-ref.png") {
  const file = path.join(dir, name);
  await exec("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=orange:s=1280x720:d=0.1", "-frames:v", "1", file]);
  const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convId, file, "image/png", null);
  const artifactId = `art-img-${++seq}`;
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'image',NULL,0,?,?,?)",
  ).run(artifactId, convId, ownerId, name, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
  const rev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, artifactId)!, null, {
    title: name,
    kind: "image",
    content: {
      format: "media",
      blobId: blob.id,
      mimeType: "image/png",
      durationMs: null,
      upload: { fileName: name, sizeBytes: blob.size_bytes, rights: "owned_or_licensed", width: 1280, height: 720 },
    },
  }, null, "user_upload");
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, blobDigest: blob.digest };
}

async function seedWorkVideo(
  runtime: AgentRuntime,
  dir: string,
  convId: string,
  workId: string,
  clock: () => string,
  durationSec: number,
  color: string,
  name: string,
) {
  const file = path.join(dir, name);
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
  ]);
  const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convId, file, "video/mp4", durationSec * 1000);
  const artifactId = `art-vid-${++seq}`;
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',?,0,?,?,?)",
  ).run(artifactId, convId, ownerId, name, workId, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
  const rev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, artifactId)!, null, {
    title: name,
    kind: "video",
    content: { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: durationSec * 1000 },
  }, null, "user_upload");
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, blobDigest: blob.digest };
}

test("B1 Case 1：自然口语请求多候选（无候选/备选/版本字眼），prepare_production(outputCount: 3) 正常生成 3 路 x1 就绪提案", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-audit-b1-c1-"));
  let nowMs = Date.parse("2026-12-23T01:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const quoteRequests: FlowQuoteRequest[] = [];
  const runtime = await openAuditRuntime(dir, clock, quoteRequests);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "B1 Case 1" }).conversation;
  let workId = "";
  let proposalId = "";
  let toolErr = "";

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "片头多运镜样片" }))]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId,
            title: "片头三条不同运镜样片",
            purpose: "draft",
            scope: "片头单镜多运镜样片",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v1",
              outputSlot: "out",
              kind: "video",
              model: flowModel,
              inputs: [{ kind: "text", text: "清晨薄雾中的海边白色灯塔，镜头低角度缓慢推近，自然电影光。" }],
              parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 3 },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      if (res.isError) {
        toolErr = raw;
      } else {
        const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string };
        proposalId = parsed.proposalId;
      }
      return fauxAssistantMessage("已为你准备好三条独立运镜样片提案卡片。");
    },
  ]);

  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput("片头这镜很关键，帮我一次多跑三条不同运镜的样片让我挑挑看"),
  );
  await waitIdle(runtime, conv.id);

  assert.equal(toolErr, "", `自然口语多候选不应被正则否决：${toolErr}`);
  assert.ok(proposalId, "应生成就绪提案卡片");
  const proposal = runtime.service.readProposal(ownerId, proposalId);
  assert.equal(proposal.state, "ready");
  assert.ok("operations" in proposal.spec && "scope" in proposal.spec);
  assert.equal(proposal.spec.operations.length, 3);
  assert.deepEqual(isSingleShotCandidatePlan(proposal.spec), { count: 3, shotSeconds: 15 });
  assert.equal(quoteRequests.length, 3);
});

test("B1 Case 2：作品记忆存固定衣着与台词时，自然剧情换装 + 同批未绑图路人空镜 + 自然口语润色配音均放行不抛 INVALID_INPUT", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-audit-b1-c2-"));
  let nowMs = Date.parse("2026-12-23T02:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openAuditRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "B1 Case 2" }).conversation;
  const refImg = await seedUploadedImage(runtime, dir, conv.id, clock, "linxiaoyu.png");
  const imgInput = { kind: "artifact_revision" as const, artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest };

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "都市剧集短片" }))]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([
        fauxToolCall("update_work_memory", asJsonArgs({
          workId,
          characters: [{
            name: "林小雨",
            wardrobe: "白衬衫、牛仔短裤、耳机",
            referenceArtifactId: refImg.artifactId,
            referenceRevisionId: refImg.revisionId,
          }],
          dialogues: [{
            shotLabel: "镜头3",
            speaker: "林小雨",
            line: "城市霓虹倒映在雨夜玻璃之上，微风拂过寂静街角。",
          }],
        })),
      ]);
    },
    () => fauxAssistantMessage("已记录人物默认衣着与台词记忆。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("新建作品并记录林小雨默认衣着与口播"));
  await waitIdle(runtime, conv.id);

  // 1) 自然剧情换装（不提“白衬衫、牛仔短裤、耳机”）+ 同批含路人空镜（含“男孩”但不绑参考图）
  let videoBatchErr = "";
  let videoProposalId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "第二幕居家换装与街角路人空镜",
          purpose: "draft",
          scope: "剧情换装+路人空镜",
          inputSources: [imgInput],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 4000 },
          operations: [
            {
              operationId: "shot-home",
              outputSlot: "out-home",
              kind: "video",
              model: arkModel,
              inputs: [
                { kind: "text", text: "第二幕林小雨回到家里穿上宽松睡衣在窗边看书，暖黄色台灯洒在书页上。" },
                imgInput,
              ],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
            },
            {
              operationId: "shot-passerby",
              outputSlot: "out-passerby",
              kind: "video",
              model: arkModel,
              inputs: [
                { kind: "text", text: "街角路过的男孩抬头看霓虹灯，雨滴顺着屋檐滑落。" },
              ],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
            },
          ],
          finalOutput: { operationId: "shot-passerby", outputSlot: "out-passerby" },
        },
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      if (res.isError) videoBatchErr = raw;
      else videoProposalId = (JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("已准备好换装与路人空镜提案。");
    },
  ]);
  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput(
      "第二幕她回到家里穿上宽松睡衣在窗边看书，再加一个街角路过的男孩抬头看霓虹灯的镜头",
      { uploads: [{ artifactId: refImg.artifactId, revisionId: refImg.revisionId }] },
    ),
  );
  await waitIdle(runtime, conv.id);
  assert.equal(videoBatchErr, "", `剧情换装与同批路人空镜不应抛 INVALID_INPUT：${videoBatchErr}`);
  assert.ok(videoProposalId);

  // 2) 自然口语润色配音（不使用“改台词/调整对白”等固定关键词，正文也不照抄旧台词）
  let speechErr = "";
  let speechProposalId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "自然口语润色配音",
          purpose: "draft",
          scope: "结尾口播配音",
          inputSources: [],
          reviewInputs: [],
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "sp-polish",
            outputSlot: "aud",
            kind: "speech",
            model: speechModel,
            inputs: [{ kind: "text", text: "雨夜的霓虹灯亮在窗外，风一吹，整个街角都安静下来了。" }],
            parameters: { voiceId: "narrator-main", format: "mp3" },
          }],
          finalOutput: { operationId: "sp-polish", outputSlot: "aud" },
        },
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      if (res.isError) speechErr = raw;
      else speechProposalId = (JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("已按润色后的自然口语准备好配音提案。");
    },
  ]);
  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput("最后那句口播有点拗口，帮我顺得自然口语一点再出配音"),
  );
  await waitIdle(runtime, conv.id);
  assert.equal(speechErr, "", `口语润色配音不应抛 INVALID_INPUT：${speechErr}`);
  assert.ok(speechProposalId);
});

test("B1 Case 3：本轮消息结构化携带图片附件（uploads / references）时，误选不支持参考图的纯文生模型必报 CAPABILITY_UNAVAILABLE，绝不静默丢图", async (t: TestContext) => {
  assert.deepEqual(videoImageFeatures(legacyTextOnlyModel.modelId), []);
  const dir = await mkdtemp(path.join(tmpdir(), "s25-audit-b1-c3-"));
  let nowMs = Date.parse("2026-12-23T03:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openAuditRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "B1 Case 3" }).conversation;
  const refImg = await seedUploadedImage(runtime, dir, conv.id, clock, "attached-hero.png");

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "防静默丢图校验" }))]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage("已建作品。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("新建作品"));
  await waitIdle(runtime, conv.id);

  async function runDroppedLegacy(extraMsg: Record<string, unknown>, model: ModelBinding): Promise<{ isError: boolean; text: string }> {
    let result = { isError: false, text: "" };
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId,
            title: "误选纯文生模型测试",
            purpose: "draft",
            scope: "单镜测试",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 2000 },
            operations: [{
              operationId: "v1",
              outputSlot: "out",
              kind: "video",
              model,
              inputs: [{ kind: "text", text: "女孩在霓虹街头漫步，镜头跟拍。" }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
      ]),
      ctx => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        result = { isError: Boolean(res.isError), text: (res.content[0] as { text: string }).text };
        return fauxAssistantMessage("已拦截。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我生成一段 5 秒镜头", extraMsg));
    await waitIdle(runtime, conv.id);
    return result;
  }

  // 3a) uploads 携带图片附件 + 误选纯文生模型 -> CAPABILITY_UNAVAILABLE
  const byUpload = await runDroppedLegacy(
    { uploads: [{ artifactId: refImg.artifactId, revisionId: refImg.revisionId }] },
    legacyTextOnlyModel,
  );
  assert.equal(byUpload.isError, true);
  assert.match(byUpload.text, /CAPABILITY_UNAVAILABLE/);
  assert.match(byUpload.text, /不支持参考图\/首尾帧/);

  // 3b) librarySelections 携带图片制品（写入 references_json 且 uploads_json 为空）+ 误选纯文生模型 -> CAPABILITY_UNAVAILABLE
  const byLibrarySelection = await runDroppedLegacy(
    {
      librarySelections: [{
        kind: "library_asset",
        ref: { kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId },
      }],
    },
    legacyTextOnlyModel,
  );
  assert.equal(byLibrarySelection.isError, true);
  assert.match(byLibrarySelection.text, /CAPABILITY_UNAVAILABLE/);
  assert.match(byLibrarySelection.text, /不支持参考图\/首尾帧/);

  // 3b-direct) 直接对仅含 references_json（uploads_json=NULL）的用户消息调用 assertPostBindDirectorGuards -> 精确抛 AgentToolError("CAPABILITY_UNAVAILABLE")
  const refOnlyMsgId = `msg-ref-only-${++seq}`;
  insertMessage(runtime.database, clock(), {
    id: refOnlyMsgId,
    conversationId: conv.id,
    ownerId,
    requestId: null,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "生成 5 秒镜头",
    target: null,
    createdSeq: nextSeq(runtime.database, "messages", conv.id),
    references: { ...emptyReferences(), artifacts: [{ artifactId: refImg.artifactId, revisionId: refImg.revisionId }] },
  });
  assert.throws(
    () => assertPostBindDirectorGuards(
      runtime.database,
      { ownerId, conversationId: conv.id },
      refOnlyMsgId,
      {
        workId,
        title: "仅references纯文生",
        purpose: "draft",
        scope: "单镜",
        inputSources: [],
        reviewInputs: [],
        outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 2000 },
        operations: [{
          operationId: "v1",
          outputSlot: "out",
          kind: "video",
          model: legacyTextOnlyModel,
          maxCreateAttempts: 1,
          inputs: [{ kind: "text", text: "女孩在霓虹街头漫步。" }],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        }],
        finalOutput: { operationId: "v1", outputSlot: "out" },
      },
    ),
    (err: unknown) => err instanceof AgentToolError && err.code === "CAPABILITY_UNAVAILABLE",
  );

  // 3c) uploads 携带图片附件 + 选支持图模型但整批 0 绑图 -> INVALID_INPUT
  const byZeroBind = await runDroppedLegacy(
    { uploads: [{ artifactId: refImg.artifactId, revisionId: refImg.revisionId }] },
    arkModel,
  );
  assert.equal(byZeroBind.isError, true);
  assert.match(byZeroBind.text, /INVALID_INPUT/);
  assert.match(byZeroBind.text, /整批静默丢图/);

  assert.equal(runtime.service.listProposals(ownerId, conv.id, undefined, 10).items.length, 0, "被拦提案不得落库");
});

test("B2 Case 4：双素材混剪文本含“只看 1 到 3 秒的画面”及同文案口播词，素材 A [1000,3000) 与素材 B [6000,9000) 各有看帧收据时 render_project 正常通过不误拦", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-audit-b2-c4-"));
  let nowMs = Date.parse("2026-12-23T04:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openAuditRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "B2 Case 4" }).conversation;

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "黄金三秒双素材混剪" }))]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage("已建作品。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("新建双素材混剪作品"));
  await waitIdle(runtime, conv.id);

  const clipA = await seedWorkVideo(runtime, dir, conv.id, workId, clock, 6, "crimson", "clip-a.mp4");
  const clipB = await seedWorkVideo(runtime, dir, conv.id, workId, clock, 10, "navy", "clip-b.mp4");
  const clipARef = { kind: "artifact_revision" as const, artifactId: clipA.artifactId, revisionId: clipA.revisionId, digest: clipA.digest };
  const clipBRef = { kind: "artifact_revision" as const, artifactId: clipB.artifactId, revisionId: clipB.revisionId, digest: clipB.digest };

  // 先为素材 A 登记 [1000, 3000) 看帧收据，为素材 B 登记 [6000, 9000) 看帧收据
  const seedMsgRow = runtime.database.prepare(
    "SELECT id, request_id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1",
  ).get(conv.id) as { id: string; request_id: string };
  const seedCtx = {
    actorId: ownerId,
    conversationId: conv.id,
    requestId: seedMsgRow.request_id,
    executionEpoch: 1,
    actionSourceMessageId: seedMsgRow.id,
    target: null,
    toolCallId: `tc-${++seq}`,
  } as unknown as RequestContext;
  recordVisualReadReceipt(
    runtime.database,
    runtime.production!.blobs,
    clock(),
    seedCtx,
    {
      workId,
      artifactId: clipA.artifactId,
      revisionId: clipA.revisionId,
      revisionNumber: 1,
      blobId: clipA.blobId,
      blobDigest: clipA.blobDigest,
      mediaKind: "video",
      sampledFrames: [
        { timeMs: 1200, role: "uniform", reason: "uniform", frameDigest: "hash-a-1200", width: 640, height: 360, bytes: 1024 },
        { timeMs: 2000, role: "uniform", reason: "uniform", frameDigest: "hash-a-2000", width: 640, height: 360, bytes: 1024 },
        { timeMs: 2800, role: "uniform", reason: "uniform", frameDigest: "hash-a-2800", width: 640, height: 360, bytes: 1024 },
      ],
      authorizedRangesMs: [{ startMs: 1000, endMs: 3000 }],
      sourceWindowMs: { startMs: 1000, endMs: 3000 },
      usage: "shot_selection",
      durationMs: 6000,
      hasAudio: true,
    },
  );
  recordVisualReadReceipt(
    runtime.database,
    runtime.production!.blobs,
    clock(),
    seedCtx,
    {
      workId,
      artifactId: clipB.artifactId,
      revisionId: clipB.revisionId,
      revisionNumber: 1,
      blobId: clipB.blobId,
      blobDigest: clipB.blobDigest,
      mediaKind: "video",
      sampledFrames: [
        { timeMs: 6200, role: "uniform", reason: "uniform", frameDigest: "hash-b-6200", width: 640, height: 360, bytes: 1024 },
        { timeMs: 7500, role: "uniform", reason: "uniform", frameDigest: "hash-b-7500", width: 640, height: 360, bytes: 1024 },
        { timeMs: 8800, role: "uniform", reason: "uniform", frameDigest: "hash-b-8800", width: 640, height: 360, bytes: 1024 },
      ],
      authorizedRangesMs: [{ startMs: 6000, endMs: 9000 }],
      sourceWindowMs: { startMs: 6000, endMs: 9000 },
      usage: "shot_selection",
      durationMs: 10000,
      hasAudio: true,
    },
  );

  const userPrompt = "第一段只看 1 到 3 秒的画面挑特写，第二段取 6 到 9 秒接片尾出片，口播词是：‘短视频黄金三秒很残酷，很多观众只看 1 到 3 秒的画面就划走了’";
  const segments = [
    { kind: "video" as const, inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 1 },
    { kind: "video" as const, inputSlot: 1, startMs: 6000, durationMs: 3000, originalGain: 1 },
  ];

  let renderRunId = "";
  let renderErr = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("render_project", asJsonArgs({
        workId,
        title: "双素材跨窗混剪成片",
        scope: "A[1-3s] + B[6-9s]",
        purpose: "draft",
        inputSources: [clipARef, clipBRef],
        reviewInputs: [],
        operations: [{
          operationId: "mix-ab",
          outputSlot: "out",
          target: finalVideoTarget(),
          inputs: [clipARef, clipBRef],
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 640,
            height: 360,
            segmentIds: ["seg-a", "seg-b"],
            segments,
          },
        }],
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      if (res.isError) renderErr = raw;
      else renderRunId = (JSON.parse(raw.slice(raw.indexOf("{"))) as { runId: string }).runId;
      return fauxAssistantMessage("双素材混剪已提交渲染。");
    },
  ]);

  await runtime.service.sendMessage(ownerId, conv.id, msgInput(userPrompt));
  await waitIdle(runtime, conv.id);

  // 直接校验 auditMixedCutSelection 也不受 userText 中“只看 1 到 3 秒的画面”串台污染
  const renderMsgRow = runtime.database.prepare(
    "SELECT id, request_id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1",
  ).get(conv.id) as { id: string; request_id: string };
  const auditCtx = {
    actorId: ownerId,
    conversationId: conv.id,
    requestId: renderMsgRow.request_id,
    executionEpoch: 1,
    actionSourceMessageId: renderMsgRow.id,
    target: null,
    toolCallId: `tc-${++seq}`,
  } as unknown as RequestContext;
  const audit = auditMixedCutSelection(
    runtime.database,
    runtime.production!.blobs,
    auditCtx,
    { workId, inputs: [clipARef, clipBRef], segments },
    { userText: userPrompt },
  );
  assert.equal(audit.status, "verified", `auditMixedCutSelection 不应误拦素材 B：${JSON.stringify(audit.blockingIssues)}`);
  assert.equal(audit.blockingIssues.length, 0);

  assert.equal(renderErr, "", `render_project 不应被文本 rangeRe 串台误拦：${renderErr}`);
  assert.ok(renderRunId);
  await runtime.worker!.pollOnce();
  const run = runtime.service.getRun(ownerId, renderRunId);
  assert.equal(run.state, "succeeded");
  const probed = await probeVideoFile(runtime.service.readBlob(ownerId, run.operations[0]!.media!.blobId).path);
  assert.equal(probed.videoDurationMs, 5000);
});
