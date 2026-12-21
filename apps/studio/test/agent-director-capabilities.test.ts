import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import {
  proactiveMemoryBudgetChars,
  readDirectorContextForTurn,
  readWorkDirectorMemoryRow,
  readWorkDirectorView,
  resolveRequestedVideoProviders,
  upsertWorkDirectorMemory,
} from "../src/server/agent/director/work-memory.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
} from "../src/server/agent/flow-browser-media.js";
import { saveKeyedServiceSettings } from "../src/server/agent/free-service-settings.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { recordBlobSources } from "../src/server/agent/material-store.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { FauxMediaPort } from "../src/server/agent/faux-media.js";
import { validateVideoImages } from "../src/server/agent/video-image-inputs.js";
import type { ModelBinding, ModelEntry } from "../src/shared/agent/generated/contracts.js";
import type { QuoteCatalog } from "../src/server/agent/artifact-store.js";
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
const speechModel = OFFLINE_QUOTE_CATALOG["speech:faux-speech"].binding;

let seq = 0;
const cmd = () => `cmd-cap-${++seq}`;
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

function createMockFlowClient(dir: string): FlowBrowserClient {
  let q = 0;
  let d = 0;
  return {
    async quote(req) {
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

async function openCapabilityRuntime(
  dir: string,
  clock: () => string,
  options: {
    fauxResponses?: FauxResponseStep[];
    stockFetch?: typeof fetch;
    flowClient?: FlowBrowserClient;
  } = {},
): Promise<AgentRuntime> {
  const workRoot = path.join(dir, "worker");
  const flowClient = options.flowClient ?? createMockFlowClient(dir);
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
    { binding: speechModel, kind: "speech", name: "Faux Speech", features: ["tts"], availability: "configured", verificationNote: "tts", isDefault: true },
  ];
  return createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "cap" },
      name: "Faux Text",
      kind: "text",
      features: ["chat", "tools"],
      availability: "configured",
      verificationNote: "fixture",
      isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    ...(options.stockFetch ? { materials: { stockFetch: options.stockFetch, cacheRoot: null } } : {}),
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
    onHostReady: host => {
      if (options.fauxResponses && host.faux) host.faux.setResponses(options.fauxResponses);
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
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id };
}

async function seedUploadedVideo(runtime: AgentRuntime, dir: string, convId: string, clock: () => string, durationSec: number, color: string, name: string) {
  const file = path.join(dir, name);
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=1280x720:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", "sine=frequency=440:duration=" + durationSec,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
  ]);
  const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convId, file, "video/mp4", durationSec * 1000);
  const artifactId = `art-vid-${++seq}`;
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',NULL,0,?,?,?)",
  ).run(artifactId, convId, ownerId, name, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
  const rev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, artifactId)!, null, {
    title: name,
    kind: "video",
    content: { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: durationSec * 1000 },
  }, null, "user_upload");
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, file };
}

// —— 1. 同作品精简记忆跨轮/跨重启复用 + 固定人物衣着与对白校验 + 跨作品隔离 ——

test("同作品记忆跨轮和重启自动注入并隔离跨作品；固定人物衣着与固定对白缺失被拦、保留放行", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cap-mem-"));
  let nowMs = Date.parse("2026-12-15T13:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  let runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "记忆与约束" }).conversation;

  let workA = "";
  let workB = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "灯塔宣传片" })]),
    ctx => {
      workA = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId: workA,
        goal: { targetDurationSeconds: 20, aspectRatio: "16:9", audioPreference: "原声+旁白" },
        characters: [{ name: "林小雨", wardrobe: "红色冲锋衣、黑色帆布包", appearance: "短发" }],
        dialogues: [{ shotLabel: "镜头1", speaker: "林小雨", line: "雨停之前，我们一定能赶到灯塔。" }],
        shots: [
          { label: "港口出发", durationSeconds: 15, sourceKind: "existing" },
          { label: "灯塔远景缺口", durationSeconds: 5, sourceKind: "gap" },
        ],
        constraints: ["保留主角红冲锋衣与固定对白"],
      }))]);
    },
    () => fauxAssistantMessage("已记录灯塔宣传片的固定人物衣着、对白和 5 秒镜头缺口。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("记住主角林小雨穿红色冲锋衣背黑色帆布包，台词是雨停之前我们一定能赶到灯塔，总长20秒"));
  await waitIdle(runtime, conv.id);

  // 重启后不要求用户重复描述：Pi 回合自动收到 directorContext
  await runtime.close();
  runtime = await openCapabilityRuntime(dir, clock);
  let seenDirectorCtx: Record<string, unknown> | undefined;
  let wardrobeBlocked = "";
  let dialogueBlocked = "";
  runtime.host.faux!.setResponses([
    ctx => {
      seenDirectorCtx = parseFrameState(ctx)!.directorContext as Record<string, unknown> | undefined;
      // 1) 故意漏掉固定衣着 -> 必须拦截
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: workA, title: "漏衣着测试", purpose: "draft", scope: "补缺镜",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 2000 },
            operations: [{
              operationId: "v1", outputSlot: "out", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "林小雨穿着白色风衣沿着海边跑步。" }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
        // 2) 故意篡改固定对白 -> 必须拦截
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: workA, title: "改对白测试", purpose: "draft", scope: "配音",
            inputSources: [], reviewInputs: [],
            maxSpend: { currency: "CNY", amountMinor: 2000 },
            operations: [{
              operationId: "sp1", outputSlot: "aud", kind: "speech", model: speechModel,
              inputs: [{ kind: "text", text: "今天天气真不错，我们去喝咖啡吧。" }],
              parameters: { voiceId: "narrator-main", format: "mp3" },
            }],
            finalOutput: { operationId: "sp1", outputSlot: "aud" },
          },
        })),
      ]);
    },
    ctx => {
      const errs = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(errs[0]!.isError, true);
      assert.equal(errs[1]!.isError, true);
      wardrobeBlocked = (errs[0]!.content[0] as { text: string }).text;
      dialogueBlocked = (errs[1]!.content[0] as { text: string }).text;
      // 3) 按记忆原样保留衣着与对白 -> 成功生成提案
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: workA, title: "保留衣着与对白", purpose: "draft", scope: "补齐5秒缺口镜",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 2000 },
            operations: [
              {
                operationId: "v1", outputSlot: "out", kind: "video", model: arkModel,
                inputs: [{ kind: "text", text: "林小雨穿着红色冲锋衣、背着黑色帆布包跑向白色灯塔。" }],
                parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
              },
              {
                operationId: "sp1", outputSlot: "aud", kind: "speech", model: speechModel,
                inputs: [{ kind: "text", text: "雨停之前，我们一定能赶到灯塔。" }],
                parameters: { voiceId: "narrator-main", format: "mp3" },
              },
            ],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
      ]);
    },
    () => fauxAssistantMessage("已按原人物衣着和固定对白准备好 5 秒缺口提案。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("继续补拍那个缺口镜头"));
  await waitIdle(runtime, conv.id);

  assert.ok(seenDirectorCtx, "重启后应自动注入 directorContext");
  assert.match(wardrobeBlocked, /固定衣着.*红色冲锋衣/);
  assert.match(dialogueBlocked, /固定对白.*雨停之前/);
  assert.equal(runtime.service.listProposals(ownerId, conv.id, undefined, 10).items.length, 1);

  // 新建作品 B：验证跨作品记忆隔离（B 看不到 A 的林小雨衣着记忆）
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "咖啡馆短片B" })]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workB = works.find(w => w.title === "咖啡馆短片B")!.id;
      const dirCtx = parseFrameState(ctx)!.directorContext as { activeWork?: { workId: string; memory: { characters: unknown[] } } } | undefined;
      assert.ok(!dirCtx || (dirCtx.activeWork?.workId === workB && dirCtx.activeWork.memory.characters.length === 0));
      return fauxAssistantMessage("作品 B 记忆完全独立。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("新开一条咖啡馆短片B"));
  await waitIdle(runtime, conv.id);
  assert.equal(readWorkDirectorView(runtime.database, ownerId, conv.id, workB).memory.characters.length, 0);
});

// —— 2. 单镜缺口采购、指定模型不可用不丢图、参考图风险先小样、免费素材先检索再补缺 ——

test("单镜缺口采购护栏、指定模型不可用不丢图、参考图风险先小样（含小样完成后放行）、免费素材先搜索再补缺", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cap-guards-"));
  let nowMs = Date.parse("2026-12-15T14:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const sampleVideoFile = path.join(dir, "pexels-clip.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=yellow:s=1280x720:r=24:d=5",
    "-f", "lavfi", "-i", "sine=frequency=330:duration=5",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", sampleVideoFile,
  ]);
  const stockFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("api.pexels.com")) {
      return new Response(JSON.stringify({
        videos: [{
          id: 9001, width: 1280, height: 720, duration: 5,
          url: "https://www.pexels.com/video/9001/",
          image: "https://images.pexels.com/videos/9001/thumb.jpg",
          user: { name: "Creator", url: "https://www.pexels.com/@creator" },
          video_files: [{ id: 1, quality: "hd", file_type: "video/mp4", width: 1280, height: 720, link: "https://videos.pexels.com/9001.mp4" }],
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const bytes = await readFile(sampleVideoFile);
    return new Response(bytes, { status: 200, headers: { "content-type": "video/mp4" } });
  };

  const runtime = await openCapabilityRuntime(dir, clock, { stockFetch });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "多源护栏" }).conversation;

  // 启用 Pexels 免费视频素材
  saveKeyedServiceSettings(runtime.database, clock, ownerId, "pexels", {
    commandId: cmd(),
    expectedRevision: 0,
    enabled: true,
    apiKey: "test-pexels-key",
  });

  // 准备一张已上传的参考图 + 一段已上传的 10 秒视频
  const refImg = await seedUploadedImage(runtime, dir, conv.id, clock);
  const uploadedVid = await seedUploadedVideo(runtime, dir, conv.id, clock, 10, "green", "upload-10s.mp4");

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "多源混剪作品" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage("已建作品。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("开始多源混剪作品"));
  await waitIdle(runtime, conv.id);

  // (A) 单镜缺口护栏：只补一个 5 秒缺口，却提交整片 30 秒 Flow 提案 -> 被拦；改交 5 秒单镜 -> 放行
  let gapBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId, title: "错买整片30秒", purpose: "draft", scope: "整片",
        inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "v", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
          inputs: [{ kind: "text", text: "海面日落。\n镜头1：远景。\n镜头2：近景。" }],
          parameters: { durationSeconds: 30, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "v", outputSlot: "out" },
      },
    }))]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      gapBlocked = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "只补5秒单镜", purpose: "draft", scope: "5秒缺口镜",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "海面日落单镜。" }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "v", outputSlot: "out" },
        },
      }))]);
    },
    () => fauxAssistantMessage("已仅按 5 秒单镜缺口准备提案。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("已有15秒素材，用 Flow 只补一个5秒缺口镜头，不要按整条30秒采购"));
  await waitIdle(runtime, conv.id);
  assert.match(gapBlocked, /单个缺口镜头.*5 秒/);
  assert.equal(runtime.service.listProposals(ownerId, conv.id, undefined, 10).items.length, 1);

  // (B) 指定模型不可用不暗换 + 不丢参考图：点名未启用的 Colab 并要求用参考图，试图暗换其他模型或丢图降级 -> 被拦！
  let namedModelBlocked = "";
  let dropImgBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      // 1) 点名 Colab 却暗换 Ark -> 拦
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "暗换模型", purpose: "draft", scope: "暗换",
          inputSources: [{ kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
          reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "v", outputSlot: "out", kind: "video", model: arkModel,
            inputs: [
              { kind: "text", text: "沿用参考图起飞。" },
              { kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest },
            ],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
          }],
          finalOutput: { operationId: "v", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      namedModelBlocked = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage("当前 Colab 未启用，不能偷偷替换其他模型。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用这张参考图，用 Colab LTX-2.5 生成 5 秒镜头"));
  await waitIdle(runtime, conv.id);
  assert.match(namedModelBlocked, /Google Colab.*未启用|不可用/);

  // 要求用参考图却整批丢图调用 Flow 纯文生 -> 被拦！
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "丢图降级Flow", purpose: "draft", scope: "丢图",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "没有图片的纯文生视频。" }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "v", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      dropImgBlocked = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage("不能丢弃参考图转为纯文生视频，请绑定参考图槽位后再准备提案。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("按这张参考图用 Flow 生成一个5秒镜头"));
  await waitIdle(runtime, conv.id);
  assert.match(dropImgBlocked, /整批丢弃图片|拒绝丢图降级/);

  // 要求用参考图却丢图调用不支持参考图的旧纯文生型号 -> 触发「拒绝丢图降级」护栏！
  let unsupportedDropBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "不支持参考图型号丢图降级", purpose: "draft", scope: "不支持参考图丢图",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "v", outputSlot: "out", kind: "video",
            model: { ...arkModel, modelId: "legacy-text-only-v1" },
            inputs: [{ kind: "text", text: "没有图片的纯文生视频。" }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
          }],
          finalOutput: { operationId: "v", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      unsupportedDropBlocked = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage("所选型号不支持参考图，已拒绝丢图降级。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("按这张参考图生成一个5秒镜头"));
  await waitIdle(runtime, conv.id);
  assert.match(unsupportedDropBlocked, /不支持参考图.*拒绝丢图降级/);

  // (C) 参考图风险先小样：带参考图风险时直接发 2 镜 10 秒整批 -> 被拦；先发 1 镜 4 秒 draft 小样 -> 放行并落记忆
  let sampleBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "未小样直接2镜", purpose: "draft", scope: "整批",
          inputSources: [{ kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
          reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 4000 },
          operations: [
            {
              operationId: "v1", outputSlot: "o1", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "镜1" }, { kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
            },
            {
              operationId: "v2", outputSlot: "o2", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "镜2" }, { kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
            },
          ],
          finalOutput: { operationId: "v2", outputSlot: "o2" },
        },
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      sampleBlocked = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "参考图5秒小样", purpose: "draft", scope: "小样验证",
            inputSources: [{ kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
            reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 1500 },
            operations: [{
              operationId: "sample", outputSlot: "out", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "参考图一致性小样测试" }, { kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
            }],
            finalOutput: { operationId: "sample", outputSlot: "out" },
          },
        })),
      ]);
    },
    () => fauxAssistantMessage("已先准备 1 镜 5 秒参考图小样提案，请确认。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Seedance 按这张参考图做镜头，这张人物参考图有风险怕崩，先出小样验证"));
  await waitIdle(runtime, conv.id);
  assert.match(sampleBlocked, /先准备 1 条短小样/);
  const sampleView = readWorkDirectorView(runtime.database, ownerId, conv.id, workId);
  const sampleEntry = sampleView.memory.referenceSamples[0];
  assert.ok(sampleEntry);
  assert.equal(sampleEntry.status, "pending_sample");

  // 确认并跑完参考图小样 -> 自动转为 sample_ready；
  // 先验证防绕过：未认可前自报 approved 或 mode:"replace" 清空样片风险均被 AUTHORIZATION_REQUIRED 拒绝！
  let prematureApproveBlocked = "";
  let replaceClearBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        referenceSamples: [{
          referenceKey: sampleEntry.referenceKey,
          riskNote: sampleEntry.riskNote,
          status: "approved",
        }],
      })),
      fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        mode: "replace",
        referenceSamples: [],
      })),
    ]),
    ctx => {
      const errs = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(errs[0]!.isError, true);
      assert.equal(errs[1]!.isError, true);
      prematureApproveBlocked = (errs[0]!.content[0] as { text: string }).text;
      replaceClearBlocked = (errs[1]!.content[0] as { text: string }).text;
      return fauxAssistantMessage("未完成并获用户认可前不能绕过样片检查。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我看看刚才的小样进度"));
  await waitIdle(runtime, conv.id);
  assert.match(prematureApproveBlocked, /approved|小样/);
  assert.match(replaceClearBlocked, /replace|小样/);

  const sampleProposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items
    .find(p => p.spec.title.includes("参考图5秒小样"))!;
  const sampleRun = runtime.service.acceptProposal(ownerId, sampleProposal.id, {
    commandId: cmd(),
    proposalDigest: sampleProposal.digest,
  }).run;
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(ownerId, sampleRun.id).state, "succeeded");
  const sampleReadyView = readWorkDirectorView(runtime.database, ownerId, conv.id, workId);
  assert.equal(sampleReadyView.memory.referenceSamples[0]?.status, "sample_ready");
  assert.equal(sampleReadyView.memory.referenceSamples[0]?.sampleRunId, sampleRun.id);

  // 即使进入 sample_ready，如果用户没明确认可（只问其他问题）也不能自报 approved
  let unapprovedReadyBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        referenceSamples: [{
          referenceKey: sampleEntry.referenceKey,
          riskNote: sampleEntry.riskNote,
          status: "approved",
        }],
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      unapprovedReadyBlocked = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage("等待用户明确认可小样。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我看看现在状态"));
  await waitIdle(runtime, conv.id);
  assert.match(unapprovedReadyBlocked, /approved|明确认可/);

  let batchProposalId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        referenceSamples: [{
          referenceKey: sampleEntry.referenceKey,
          riskNote: sampleEntry.riskNote,
          status: "approved",
          sampleProposalId: sampleProposal.id,
          sampleRunId: sampleRun.id,
        }],
      })),
    ]),
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "小样认可后2镜整批", purpose: "draft", scope: "正式整批",
          inputSources: [{ kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
          reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 4000 },
          operations: [
            {
              operationId: "v1", outputSlot: "o1", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "镜1" }, { kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
            },
            {
              operationId: "v2", outputSlot: "o2", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "镜2" }, { kind: "artifact_revision", artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
            },
          ],
          finalOutput: { operationId: "v2", outputSlot: "o2" },
        },
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
      const raw = (res.content[0] as { text: string }).text;
      const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId?: string; id?: string };
      batchProposalId = parsed.proposalId ?? parsed.id ?? "";
      return fauxAssistantMessage("小样已确认，已准备好 2 镜正式整批提案。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("小样没崩，可以继续用这张参考图把剩下2镜都做了"));
  await waitIdle(runtime, conv.id);
  assert.ok(batchProposalId, "参考图小样认可后应放行多镜整批提案");

  // (D) 适用范围免费素材先复用和搜索再补缺 + 不同来源免费本地混合成片（上传 10s + Pexels 免费 5s + Flow 5s = 20s）
  let freeSearchBlocked = "";
  let adoptedStockBlobId = "";
  runtime.host.faux!.setResponses([
    // 未先 search_materials 就直接付费生成通用空镜 -> 被拦
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "跳过免费素材直接买", purpose: "draft", scope: "空镜",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "v", outputSlot: "out", kind: "video", model: arkModel,
            inputs: [{ kind: "text", text: "城市日落空镜" }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
          }],
          finalOutput: { operationId: "v", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      freeSearchBlocked = (err.content[0] as { text: string }).text;
      // 先搜索免费素材并采用
      return fauxAssistantMessage([
        fauxToolCall("search_materials", { kind: "video", query: "sunset city", limit: 3, workId }),
      ]);
    },
    ctx => {
      const found = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        results: { candidateId: string }[];
      };
      return fauxAssistantMessage([
        fauxToolCall("import_material", { candidateId: found.results[0]!.candidateId, workId }),
      ]);
    },
    ctx => {
      const imported = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        blobId: string;
      };
      adoptedStockBlobId = imported.blobId;
      return fauxAssistantMessage("已搜索并采用免费空镜素材。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("免费素材优先，先找一段城市日落空镜"));
  await waitIdle(runtime, conv.id);
  assert.match(freeSearchBlocked, /search_materials/);
  assert.ok(adoptedStockBlobId);

  // 把先前的 5 秒 Flow 缺口提案确认跑完，再把 3 种来源（上传视频 + 免费 Pexels 视频 + Flow 原片）混剪成 15 秒多源成片！
  const flowProposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items
    .find(p => p.spec.title.includes("只补5秒单镜"))!;
  const flowRun = runtime.service.acceptProposal(ownerId, flowProposal.id, {
    commandId: cmd(),
    proposalDigest: flowProposal.digest,
  }).run;
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  const completedFlowRun = runtime.service.getRun(ownerId, flowRun.id);
  assert.equal(completedFlowRun.state, "succeeded");
  const flowRev = completedFlowRun.outputRevisions[0]!;

  // 确认 directorView 实时汇总出 3 种来源（user_upload + free_stock + flow-browser）
  const multiView = readWorkDirectorView(runtime.database, ownerId, conv.id, workId);
  assert.ok(multiView.sourceProgress.sourceKindsPresent.includes("user_upload"));
  assert.ok(multiView.sourceProgress.sourceKindsPresent.includes("free_stock"));
  assert.ok(multiView.sourceProgress.sourceKindsPresent.includes("flow-browser"));

  // 本地免费混合 3 个来源：上传(5s) + 免费素材(5s) + Flow 原片(5s) = 15s 成片
  let mixedRunId = "";
  let mixedRenderErr = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("render_project", asJsonArgs({
        workId,
        title: "三源混合成片",
        scope: "混合上传素材、免费素材与Flow原片",
        purpose: "draft",
        inputSources: [
          { kind: "artifact_revision", artifactId: uploadedVid.artifactId, revisionId: uploadedVid.revisionId, digest: uploadedVid.digest },
          { kind: "artifact_revision", artifactId: flowRev.artifactId, revisionId: flowRev.revisionId, digest: runtime.service.readRevision(ownerId, flowRev.artifactId, flowRev.revisionId).digest },
        ],
        reviewInputs: [],
        operations: [{
          operationId: "mix",
          outputSlot: "out",
          target: finalVideoTarget(),
          inputs: [
            { kind: "artifact_revision", artifactId: uploadedVid.artifactId, revisionId: uploadedVid.revisionId, digest: uploadedVid.digest },
            { kind: "blob", blobId: adoptedStockBlobId, digest: runtime.service.readBlob(ownerId, adoptedStockBlobId).digest },
            { kind: "artifact_revision", artifactId: flowRev.artifactId, revisionId: flowRev.revisionId, digest: runtime.service.readRevision(ownerId, flowRev.artifactId, flowRev.revisionId).digest },
          ],
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 1280,
            height: 720,
            segmentIds: ["upload", "stock", "flow"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5000, originalGain: 1 },
              { kind: "video", inputSlot: 2, startMs: 0, durationMs: 5000, originalGain: 1 },
            ],
          },
        }],
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      if (res.isError) {
        mixedRenderErr = raw;
      } else {
        const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { run?: { id?: string }; runId?: string };
        mixedRunId = parsed.runId ?? parsed.run?.id ?? "";
      }
      return fauxAssistantMessage("已混合三种来源提交免费本地成片渲染。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("把上传素材前5秒、免费素材5秒和Flow原片前5秒合并成15秒成片"));
  await waitIdle(runtime, conv.id);
  assert.equal(mixedRenderErr, "", `三源混合 render_project 失败：${mixedRenderErr}`);
  assert.ok(mixedRunId);
  await runtime.worker!.pollOnce();
  const mixedRun = runtime.service.getRun(ownerId, mixedRunId);
  assert.equal(mixedRun.state, "succeeded");
  assert.equal(mixedRun.finance, null);
  const outFacts = await probeVideoFile(runtime.service.readBlob(ownerId, mixedRun.operations[0]!.media!.blobId).path);
  assert.equal(outFacts.videoDurationMs, 15000);
});

// —— 3. 多要素固定衣着与多句分镜固定对白严防 .some 绕过；无关空镜不强求重复；改造型正常放行 ——

test("固定衣着全要素必保（仅留白耳机被拦、无关空镜放行、改造型放行）；多句分镜对白防漏词且分镜独立", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cap-strict-"));
  let nowMs = Date.parse("2026-12-15T15:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "严格衣着台词" }).conversation;

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "街头滑板女孩" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        characters: [{ name: "阿橙", wardrobe: "红色无袖上衣、牛仔短裤、腰系格纹衬衫、白耳机" }],
        dialogues: [
          { shotLabel: "镜头1", speaker: "阿橙", line: "风来了，出发吧。" },
          { shotLabel: "镜头1", speaker: "阿橙", line: "今天一定要滑过那座大桥。" },
          { shotLabel: "镜头2", speaker: "阿橙", line: "落日刚好照在桥面上。" },
        ],
      }))]);
    },
    () => fauxAssistantMessage("已记录阿橙的四项衣着设定和分镜固定台词。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("记住角色衣着与分镜台词"));
  await waitIdle(runtime, conv.id);

  // 1) 衣着只保留白耳机、其他全错 -> 必须拦截；无关纯空镜 -> 放行；全要素保留 -> 放行
  let partialWardrobeErr = "";
  let sceneryOk = false;
  let fullWardrobeOk = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "只留白耳机被拦", purpose: "draft", scope: "错衣着",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: arkModel,
            inputs: [{ kind: "text", text: "阿橙穿着黑色西装、长裤，戴着白耳机在街头奔跑。" }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      partialWardrobeErr = (err.content[0] as { text: string }).text;
      // 无关纯空镜（未提角色）不强求重复衣着
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "城市空镜", purpose: "draft", scope: "空镜",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 2000 },
            operations: [{
              operationId: "v2", outputSlot: "out", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "黄昏大桥高空航拍延时，车流灯光闪烁。" }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
            }],
            finalOutput: { operationId: "v2", outputSlot: "out" },
          },
        })),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
      sceneryOk = true;
      // 保留全部 4 项固定衣着 -> 放行
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "全衣着保留", purpose: "draft", scope: "人物镜",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 2000 },
            operations: [{
              operationId: "v3", outputSlot: "out", kind: "video", model: arkModel,
              inputs: [{ kind: "text", text: "阿橙穿红色无袖上衣、牛仔短裤、腰系格纹衬衫，戴白耳机踩着滑板加速。" }],
              parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
            }],
            finalOutput: { operationId: "v3", outputSlot: "out" },
          },
        })),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
      fullWardrobeOk = true;
      return fauxAssistantMessage("衣着校验已完成。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("先拍一段空镜再拍阿橙滑板镜头"));
  await waitIdle(runtime, conv.id);
  assert.match(partialWardrobeErr, /红色无袖上衣/);
  assert.match(partialWardrobeErr, /牛仔短裤/);
  assert.match(partialWardrobeErr, /腰系格纹衬衫/);
  assert.equal(sceneryOk, true);
  assert.equal(fullWardrobeOk, true);

  // 2) 用户明确修改造型 -> 正常放行
  let restyleOk = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "换造型拍夜戏", purpose: "draft", scope: "换造型",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "v4", outputSlot: "out", kind: "video", model: arkModel,
            inputs: [{ kind: "text", text: "阿橙换穿蓝色连帽卫衣站在桥边。" }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
          }],
          finalOutput: { operationId: "v4", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
      restyleOk = true;
      return fauxAssistantMessage("已按新造型准备提案。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("这镜给阿橙换造型，改穿蓝色连帽卫衣"));
  await waitIdle(runtime, conv.id);
  assert.equal(restyleOk, true);

  // 3) 多句分镜固定台词：镜头1有两句，只保第一句丢第二句 -> 必拦！独立补镜头2完整台词 -> 放行（不强求重复镜头1）！
  let partialDialogueErr = "";
  let shot2DialogueOk = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "镜头1漏第二句", purpose: "draft", scope: "镜头1配音",
          inputSources: [], reviewInputs: [],
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "sp1", outputSlot: "aud", kind: "speech", model: speechModel,
            inputs: [{ kind: "text", text: "风来了，出发吧。" }],
            parameters: { voiceId: "narrator-main", format: "mp3" },
          }],
          finalOutput: { operationId: "sp1", outputSlot: "aud" },
        },
      })),
    ]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      partialDialogueErr = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage("镜头1台词不全被拦截。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我配镜头1的配音"));
  await waitIdle(runtime, conv.id);
  assert.match(partialDialogueErr, /今天一定要滑过那座大桥/);

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "镜头2独立配音", purpose: "draft", scope: "镜头2配音",
          inputSources: [], reviewInputs: [],
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "sp2", outputSlot: "aud", kind: "speech", model: speechModel,
            inputs: [{ kind: "text", text: "落日刚好照在桥面上。" }],
            parameters: { voiceId: "narrator-main", format: "mp3" },
          }],
          finalOutput: { operationId: "sp2", outputSlot: "aud" },
        },
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
      shot2DialogueOk = true;
      return fauxAssistantMessage("已独立配好镜头2台词。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("只补镜头2的配音"));
  await waitIdle(runtime, conv.id);
  assert.equal(shot2DialogueOk, true);
});

// —— 4. work_id IS NULL 素材隔离跨作品 + 重渲染多版本不重复累加 readyVideoMs ——

test("多作品下 work_id IS NULL 上传/图库不污染其他作品缺口与免费检索门；重渲染版本不重复累加时长", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cap-scope-"));
  let nowMs = Date.parse("2026-12-15T16:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "多作品隔离" }).conversation;

  saveKeyedServiceSettings(runtime.database, clock, ownerId, "pexels", {
    commandId: cmd(), expectedRevision: 0, enabled: true, apiKey: "test-pexels-key",
  });

  // 上传一段 work_id IS NULL 的 10 秒视频（供作品 A 使用）
  const sharedUpload = await seedUploadedVideo(runtime, dir, conv.id, clock, 10, "purple", "workA-upload.mp4");

  let workA = "";
  let workB = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("start_work", { title: "作品A" }),
      fauxToolCall("start_work", { title: "作品B" }),
    ]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workA = works.find(w => w.title === "作品A")!.id;
      workB = works.find(w => w.title === "作品B")!.id;
      return fauxAssistantMessage([
        fauxToolCall("update_work_memory", asJsonArgs({ workId: workA, goal: { targetDurationSeconds: 15 } })),
        fauxToolCall("update_work_memory", asJsonArgs({ workId: workB, goal: { targetDurationSeconds: 20 } })),
      ]);
    },
    () => fauxAssistantMessage("已建立作品A与作品B。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("创建作品A和作品B"));
  await waitIdle(runtime, conv.id);

  // 给作品 A 用 sharedUpload 渲染 v1 (5s) 与同目标重渲染 v2 (5s)
  let renderV1Id = "";
  let renderV2Id = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("render_project", asJsonArgs({
        workId: workA, title: "A版v1", scope: "初剪", purpose: "draft",
        inputSources: [{ kind: "artifact_revision", artifactId: sharedUpload.artifactId, revisionId: sharedUpload.revisionId, digest: sharedUpload.digest }],
        reviewInputs: [],
        operations: [{
          operationId: "mix", outputSlot: "out", target: finalVideoTarget(),
          inputs: [{ kind: "artifact_revision", artifactId: sharedUpload.artifactId, revisionId: sharedUpload.revisionId, digest: sharedUpload.digest }],
          parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, segmentIds: ["s1"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 }] },
        }],
      })),
    ]),
    ctx => {
      const raw = (ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text;
      const res = JSON.parse(raw.slice(raw.indexOf("{"))) as { runId: string };
      renderV1Id = res.runId;
      return fauxAssistantMessage("A版v1已提交。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("把素材剪成作品A第一版5秒"));
  await waitIdle(runtime, conv.id);
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(ownerId, renderV1Id).state, "succeeded");
  const v1Rev = runtime.service.getRun(ownerId, renderV1Id).outputRevisions[0]!;

  // 再对作品 A 重渲染 v2（5s）
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("render_project", asJsonArgs({
        workId: workA, title: "A版v2", scope: "重剪", purpose: "draft",
        inputSources: [{ kind: "artifact_revision", artifactId: sharedUpload.artifactId, revisionId: sharedUpload.revisionId, digest: sharedUpload.digest }],
        reviewInputs: [],
        operations: [{
          operationId: "mix2", outputSlot: "out", target: finalVideoTarget(),
          inputs: [{ kind: "artifact_revision", artifactId: sharedUpload.artifactId, revisionId: sharedUpload.revisionId, digest: sharedUpload.digest }],
          parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, segmentIds: ["s1"], segments: [{ kind: "video", inputSlot: 0, startMs: 1000, durationMs: 5000, originalGain: 1 }] },
        }],
      })),
    ]),
    ctx => {
      const raw = (ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text;
      const res = JSON.parse(raw.slice(raw.indexOf("{"))) as { runId: string };
      renderV2Id = res.runId;
      return fauxAssistantMessage("A版v2已提交。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("重剪作品A第二版5秒"));
  await waitIdle(runtime, conv.id);
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(ownerId, renderV2Id).state, "succeeded");
  assert.ok(v1Rev.revisionId);

  // 核验作品 A：sharedUpload 已被作品 A 引用，因此归属作品 A（10s），且两个 render 版本不会叠加为 10s+10s
  const viewA = readWorkDirectorView(runtime.database, ownerId, conv.id, workA, ["video"]);
  assert.equal(viewA.sourceProgress.readyVideoMs, 10000);
  // 核验作品 B：绝不把作品 A 用过的 work_id IS NULL 上传素材算进作品 B 的缺口！
  const viewB = readWorkDirectorView(runtime.database, ownerId, conv.id, workB, ["video"]);
  assert.equal(viewB.sourceProgress.readySources.length, 0);
  assert.equal(viewB.sourceProgress.readyVideoMs, 0);
  assert.equal(viewB.sourceProgress.remainingGapSeconds, 20);
  assert.equal(viewB.sourceProgress.unscopedSessionSources.length, 0);

  // 即使会话里存在一条未绑定任何作品的 8 秒上传素材，在多作品会话下也不能自动算进作品 B 的 readyVideoMs
  const unboundUpload = await seedUploadedVideo(runtime, dir, conv.id, clock, 8, "cyan", "unbound-8s.mp4");
  const viewBAfterUnbound = readWorkDirectorView(runtime.database, ownerId, conv.id, workB, ["video"]);
  assert.equal(viewBAfterUnbound.sourceProgress.readyVideoMs, 0);
  assert.equal(viewBAfterUnbound.sourceProgress.remainingGapSeconds, 20);
  assert.ok(viewBAfterUnbound.sourceProgress.unscopedSessionSources.some(s => s.blobId === unboundUpload.blobId));
});

// —— 5. mixed_concat 实际可见/可听来源聚合回归（Met + 上传 voice.mp3 + 上传 daybreak.wav + pictureSource 替换 + 获许可曲目） ——

test("mixed_concat 成片来源按实际可见/可听聚合与去重：含上传音乐与 pictureSource 换画，排除静音/被替无声源并保留获许可曲目署名", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cap-sources-"));
  let nowMs = Date.parse("2026-12-15T17:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "来源署名回归" }).conversation;

  // 工具辅助：生成无声视频、有声视频、MP3 旁白、WAV 上传音乐、MP3 获许可曲目并登记各自真实来源
  const makeMedia = async (
    name: string,
    kind: "video" | "audio",
    mimeType: "video/mp4" | "audio/mpeg" | "audio/wav",
    ffmpegArgs: string[],
    durationMs: number,
    provenance: {
      provider: "met" | "user_upload" | "freetouse";
      assetId: string;
      title: string;
      creatorName: string | null;
      attributionText: string | null;
    },
  ) => {
    const file = path.join(dir, name);
    await exec("ffmpeg", ["-y", "-v", "error", ...ffmpegArgs, file]);
    const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, conv.id, file, mimeType, durationMs);
    recordBlobSources(runtime.database, blob.id, [{
      provider: provenance.provider,
      assetId: provenance.assetId,
      title: provenance.title,
      creatorName: provenance.creatorName,
      creatorUrl: null,
      sourceUrl: provenance.provider === "met" ? "https://www.metmuseum.org/art/collection/search/436535" : `https://local.test/uploads/${provenance.assetId}`,
      licenseName: provenance.provider === "met" ? "CC0 1.0" : provenance.provider === "freetouse" ? "FreeToUse License" : "用户上传",
      licenseUrl: null,
      ...(provenance.attributionText ? { attributionText: provenance.attributionText } : {}),
      acquiredAt: clock(),
    }]);
    const artifactId = `art-src-${++seq}`;
    runtime.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,0,?,?,?)",
    ).run(artifactId, conv.id, ownerId, name, kind, nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
    const rev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, artifactId)!, null, {
      title: name,
      kind,
      content: { format: "media", blobId: blob.id, mimeType, durationMs },
    }, null, "user_upload");
    return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, blobDigest: blob.digest };
  };

  // Met 无声视频（5s）、替换新画面 coffee-broll（无声 5s）、有声对话原片 flow-dialog（5s）、未使用视频 unused（5s）
  const metVideo = await makeMedia("met-coffee.mp4", "video", "video/mp4",
    ["-f", "lavfi", "-i", "color=c=brown:s=1280x720:r=24:d=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"],
    5000, { provider: "met", assetId: "met-436535", title: "Coffee Cup (Met)", creatorName: "The Met", attributionText: "The Met Open Access" });
  const coffeeBroll = await makeMedia("coffee-broll.mp4", "video", "video/mp4",
    ["-f", "lavfi", "-i", "color=c=green:s=1280x720:r=24:d=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"],
    5000, { provider: "user_upload", assetId: "upload-coffee-broll", title: "coffee-broll.mp4", creatorName: null, attributionText: null });
  const flowDialog = await makeMedia("flow-dialog.mp4", "video", "video/mp4",
    ["-f", "lavfi", "-i", "color=c=navy:s=1280x720:r=24:d=5", "-f", "lavfi", "-i", "sine=frequency=520:duration=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"],
    5000, { provider: "user_upload", assetId: "upload-flow-dialog", title: "flow-dialog.mp4", creatorName: null, attributionText: null });
  const unusedVideo = await makeMedia("unused.mp4", "video", "video/mp4",
    ["-f", "lavfi", "-i", "color=c=black:s=1280x720:r=24:d=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"],
    5000, { provider: "user_upload", assetId: "upload-unused", title: "unused.mp4", creatorName: null, attributionText: null });
  // 用户上传旁白 voice.mp3（3s）与用户上传音乐 daybreak.wav（5s，非素材库候选）
  const voiceMp3 = await makeMedia("voice.mp3", "audio", "audio/mpeg",
    ["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libmp3lame", "-b:a", "128k"],
    3000, { provider: "user_upload", assetId: "upload-voice-mp3", title: "voice.mp3", creatorName: null, attributionText: null });
  const daybreakWav = await makeMedia("daybreak.wav", "audio", "audio/wav",
    ["-f", "lavfi", "-i", "sine=frequency=260:duration=5", "-c:a", "pcm_s16le"],
    5000, { provider: "user_upload", assetId: "upload-daybreak-wav", title: "daybreak.wav", creatorName: null, attributionText: null });
  // 素材库获许可曲目 licensed.mp3（5s，含 material_candidates 与 adoptedSource）
  const licensedMp3 = await makeMedia("licensed.mp3", "audio", "audio/mpeg",
    ["-f", "lavfi", "-i", "sine=frequency=320:duration=5", "-c:a", "libmp3lame", "-b:a", "128k"],
    5000, { provider: "freetouse", assetId: "ftu-8899", title: "Morning Sun", creatorName: "Pufino", attributionText: "Music track: Morning Sun by Pufino" });

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "咖啡来源验证" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage("已建作品。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("创建咖啡来源验证作品"));
  await waitIdle(runtime, conv.id);

  // 为获许可曲目写入 material_candidates 记录，走真实 candidateId + op.musicSource 路径
  const reqId = (runtime.database.prepare("SELECT id FROM requests WHERE conversation_id = ? LIMIT 1").pluck().get(conv.id) as string);
  const licensedCandidateId = "cand-ftu-8899";
  runtime.database.prepare(`
    INSERT INTO material_candidates(id, owner_id, conversation_id, request_id, provider_asset_id, kind, download_url, metadata_json, imported_blob_id, created_at, batch_id)
    VALUES (?, ?, ?, ?, 'ftu-8899', 'audio', 'https://freetouse.com/ftu-8899.mp3', ?, ?, ?, NULL)
  `).run(
    licensedCandidateId, ownerId, conv.id, reqId,
    JSON.stringify({
      provider: "freetouse",
      providerAssetId: "ftu-8899",
      title: "Morning Sun",
      adoptedSource: {
        provider: "freetouse",
        assetId: "ftu-8899",
        title: "Morning Sun",
        creatorName: "Pufino",
        creatorUrl: null,
        sourceUrl: "https://freetouse.com/music/pufino/morning-sun",
        licenseName: "FreeToUse License",
        licenseUrl: null,
        attributionText: "Music track: Morning Sun by Pufino",
        acquiredAt: clock(),
      },
    }),
    licensedMp3.blobId,
    clock(),
  );

  const runRender = async (title: string, opSpec: { inputs: { kind: string; artifactId?: string; revisionId?: string; blobId?: string; digest?: string }[]; [k: string]: unknown }, promptText: string) => {
    let runId = "";
    let renderErr = "";
    const inputSources = opSpec.inputs.filter(inp => inp.kind === "artifact_revision");
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId, title, scope: title, purpose: "draft",
        inputSources, reviewInputs: [],
        operations: [opSpec],
      }))]),
      ctx => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        const raw = (res.content[0] as { text: string }).text;
        if (res.isError) renderErr = raw;
        else runId = (JSON.parse(raw.slice(raw.indexOf("{"))) as { runId: string }).runId;
        return fauxAssistantMessage(`已提交 ${title}`);
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput(promptText));
    await waitIdle(runtime, conv.id);
    assert.equal(renderErr, "", `${title} render_project 失败：${renderErr}`);
    await runtime.worker!.pollOnce();
    const run = runtime.service.getRun(ownerId, runId);
    assert.equal(run.state, "succeeded", `${title} 渲染应成功`);
    const revRef = run.outputRevisions[0]!;
    const rev = runtime.service.readRevision(ownerId, revRef.artifactId, revRef.revisionId);
    assert.equal(rev.content.format, "media");
    return rev.content.sources ?? [];
  };

  // Case 1 (v1): Met + 上传 voice.mp3 + 上传 daybreak.wav（非候选无 op.musicSource）-> 完整包含 Met + voice + daybreak 全部三项！
  void unusedVideo;
  const v1Sources = await runRender("v1-met-voice-daybreak", {
    operationId: "v1", outputSlot: "out", target: finalVideoTarget(),
    inputs: [
      { kind: "artifact_revision", artifactId: metVideo.artifactId, revisionId: metVideo.revisionId, digest: metVideo.digest },
      { kind: "artifact_revision", artifactId: voiceMp3.artifactId, revisionId: voiceMp3.revisionId, digest: voiceMp3.digest },
      { kind: "artifact_revision", artifactId: daybreakWav.artifactId, revisionId: daybreakWav.revisionId, digest: daybreakWav.digest },
    ],
    parameters: {
      assembly: "mixed_concat", format: "mp4", width: 1280, height: 720,
      segmentIds: ["s1"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 }],
      narration: { inputSlot: 1, timelineStartMs: 500, gain: 1 },
      music: { inputSlot: 2, sourceStartMs: 0, sourceDurationMs: 5000, timelineStartMs: 0, playDurationMs: 5000, repeat: false, gain: 0.35, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
    },
  }, "请把 Met 咖啡素材、voice.mp3 旁白和 daybreak.wav 配乐剪辑合并成 5 秒");
  assert.deepEqual(
    v1Sources.map(s => s.assetId),
    ["met-436535", "upload-voice-mp3", "upload-daybreak-wav"],
    "v1 必须同时包含 Met、上传旁白 voice.mp3 和上传音乐 daybreak.wav，并排除未使用槽",
  );

  // Case 2 (v2): 用 coffee-broll.mp4 通过 pictureSource 替掉无声 Met 图库（originalGain=0）-> 排除已替换且无原声的 Met，包含 coffee-broll + voice + daybreak！
  const v2Sources = await runRender("v2-replace-met-silent", {
    operationId: "v2", outputSlot: "out", target: finalVideoTarget(),
    inputs: [
      { kind: "artifact_revision", artifactId: metVideo.artifactId, revisionId: metVideo.revisionId, digest: metVideo.digest },
      { kind: "artifact_revision", artifactId: coffeeBroll.artifactId, revisionId: coffeeBroll.revisionId, digest: coffeeBroll.digest },
      { kind: "artifact_revision", artifactId: voiceMp3.artifactId, revisionId: voiceMp3.revisionId, digest: voiceMp3.digest },
      { kind: "artifact_revision", artifactId: daybreakWav.artifactId, revisionId: daybreakWav.revisionId, digest: daybreakWav.digest },
    ],
    parameters: {
      assembly: "mixed_concat", format: "mp4", width: 1280, height: 720,
      segmentIds: ["s1"],
      segments: [{
        kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0,
        pictureSource: { inputSlot: 1, startMs: 0 },
      }],
      narration: { inputSlot: 2, timelineStartMs: 500, gain: 1 },
      music: { inputSlot: 3, sourceStartMs: 0, sourceDurationMs: 5000, timelineStartMs: 0, playDurationMs: 5000, repeat: false, gain: 0.35, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
    },
  }, "把第1镜画面替换成 coffee-broll，保留 voice.mp3 和 daybreak.wav");
  assert.deepEqual(
    v2Sources.map(s => s.assetId),
    ["upload-coffee-broll", "upload-voice-mp3", "upload-daybreak-wav"],
    "v2 替换掉无声 Met 图库后必须排除 Met，保留新画面、旁白和上传音乐",
  );

  // Case 3 (v2b): pictureSource 换画且保留有声原片 flow-dialog 原声（originalGain=1），同时将音乐静音（gain=0）-> 保留新画面 + 原声源，排除静音音乐！
  const v2bSources = await runRender("v2b-keep-audio-mute-music", {
    operationId: "v2b", outputSlot: "out", target: finalVideoTarget(),
    inputs: [
      { kind: "artifact_revision", artifactId: flowDialog.artifactId, revisionId: flowDialog.revisionId, digest: flowDialog.digest },
      { kind: "artifact_revision", artifactId: coffeeBroll.artifactId, revisionId: coffeeBroll.revisionId, digest: coffeeBroll.digest },
      { kind: "artifact_revision", artifactId: daybreakWav.artifactId, revisionId: daybreakWav.revisionId, digest: daybreakWav.digest },
    ],
    parameters: {
      assembly: "mixed_concat", format: "mp4", width: 1280, height: 720,
      segmentIds: ["s1"],
      segments: [{
        kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1,
        pictureSource: { inputSlot: 1, startMs: 0 },
      }],
      music: { inputSlot: 2, sourceStartMs: 0, sourceDurationMs: 5000, timelineStartMs: 0, playDurationMs: 5000, repeat: false, gain: 0, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
    },
  }, "用 coffee-broll 替换画面但保留 flow-dialog 原声，音乐静音");
  assert.deepEqual(
    v2bSources.map(s => s.assetId),
    ["upload-coffee-broll", "upload-flow-dialog"],
    "换画保原声时同时保留新画面和原声源，且排除 gain=0 的静音音乐",
  );

  // Case 4 (licensed): 获许可曲目（带 candidateId -> op.musicSource）保留平台二次加工署名路径且不重复
  const licensedSources = await runRender("v3-licensed-music", {
    operationId: "v3", outputSlot: "out", target: finalVideoTarget(),
    inputs: [
      { kind: "artifact_revision", artifactId: coffeeBroll.artifactId, revisionId: coffeeBroll.revisionId, digest: coffeeBroll.digest },
      { kind: "blob", blobId: licensedMp3.blobId, digest: licensedMp3.blobDigest },
    ],
    parameters: {
      assembly: "mixed_concat", format: "mp4", width: 1280, height: 720,
      segmentIds: ["s1"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 0 }],
      music: {
        inputSlot: 1, candidateId: licensedCandidateId,
        sourceStartMs: 0, sourceDurationMs: 5000, timelineStartMs: 0, playDurationMs: 5000,
        repeat: false, gain: 0.3, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false,
      },
    },
  }, "用 coffee-broll 搭配获许可曲目 Morning Sun 渲染");
  assert.deepEqual(licensedSources.map(s => s.assetId), ["upload-coffee-broll", "ftu-8899"]);
  assert.match(licensedSources[1]!.attributionText ?? "", /本视频对音乐进行了选段、音量调整与混音。/);
});

// —— 6. Carbon 审计返修 1：参考图按镜混用放行无人空镜/转场，仍防全批丢图、每镜必绑漏图、角色镜遗漏、不支持模型暗换与风险小样 ——

test("参考图按镜混用：角色镜绑图+无人空镜/转场放行；全批丢图、每镜必绑漏图、角色镜遗漏、不支持模型与风险小样仍拦截", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cap-mixed-ref-"));
  let nowMs = Date.parse("2026-12-15T18:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "参考图按镜混用" }).conversation;

  const refImg = await seedUploadedImage(runtime, dir, conv.id, clock, "hero-linxiaoyu.png");
  const imgInput = { kind: "artifact_revision" as const, artifactId: refImg.artifactId, revisionId: refImg.revisionId, digest: refImg.digest };

  let workId = "";
  let workNoMemId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("start_work", { title: "灯塔混镜作品" }),
      fauxToolCall("start_work", { title: "无记忆角色图作品" }),
    ]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workId = works.find(w => w.title === "灯塔混镜作品")!.id;
      workNoMemId = works.find(w => w.title === "无记忆角色图作品")!.id;
      return fauxAssistantMessage([
        fauxToolCall("update_work_memory", asJsonArgs({
          workId,
          characters: [{
            name: "林小雨",
            wardrobe: "红色冲锋衣、黑色帆布包",
            referenceArtifactId: refImg.artifactId,
            referenceRevisionId: refImg.revisionId,
          }],
        })),
      ]);
    },
    () => fauxAssistantMessage("已建立作品与角色记忆。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("创建两件作品并记录林小雨角色"));
  await waitIdle(runtime, conv.id);

  async function tryPrepare(userText: string, spec: Record<string, unknown>, extraMsg: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string }> {
    let outcome = { ok: false, text: "" };
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec }))]),
      ctx => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        outcome = { ok: !res.isError, text: (res.content[0] as { text: string }).text };
        return fauxAssistantMessage("收到。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput(userText, extraMsg));
    await waitIdle(runtime, conv.id);
    return outcome;
  }

  const charBoundOp = (id: string) => ({
    operationId: id, outputSlot: `${id}-out`, kind: "video", model: arkModel,
    inputs: [{ kind: "text", text: "林小雨穿着红色冲锋衣、背着黑色帆布包在海边行走。" }, imgInput],
    parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
  });

  // 1) 正例：角色镜已绑图 + 同提案无人空镜/转场不带图（且含“其他”不误触“他”）-> 放行
  const mixedOk = await tryPrepare("用这张人物参考图做2镜：镜1林小雨港口出发，镜2无人空镜转场", {
    workId, title: "角色绑图+空镜转场", purpose: "draft", scope: "2镜混用",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      charBoundOp("s1"),
      {
        operationId: "s2", outputSlot: "s2-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "黄昏灯塔外景高空航拍延时，其他船只缓缓驶离，空镜转场。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    finalOutput: { operationId: "s2", outputSlot: "s2-out" },
  });
  assert.equal(mixedOk.ok, true, mixedOk.text);

  // 2) 正例：显式指定多渠道（主角镜用 Seedance 绑图，无人空镜改用 Flow 不带图）-> 放行
  const multiModelMixedOk = await tryPrepare("用这张人物参考图，主角镜用 Seedance，无人空镜改用 Flow", {
    workId, title: "多模型角色绑图+Flow空镜", purpose: "draft", scope: "2镜多模型",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      charBoundOp("m1"),
      {
        operationId: "m2", outputSlot: "m2-out", kind: "video", model: flowModel, modelSource: "user_named",
        inputs: [{ kind: "text", text: "清晨海面与白色灯塔远景，海浪翻涌，纯空镜转场。" }],
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
    ],
    finalOutput: { operationId: "m2", outputSlot: "m2-out" },
  });
  assert.equal(multiModelMixedOk.ok, true, multiModelMixedOk.text);

  // 3) 反例：角色镜头遗漏参考图（即使镜1已绑图，镜2含林小雨却没绑图）-> 拦截
  const missedCharOp = await tryPrepare("用这张人物参考图做2镜：镜1海边行走，镜2林小雨回眸特写", {
    workId, title: "角色镜2漏图", purpose: "draft", scope: "角色漏图",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      charBoundOp("c1"),
      {
        operationId: "c2", outputSlot: "c2-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "林小雨穿着红色冲锋衣、背着黑色帆布包在灯塔下回头微笑特写。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    finalOutput: { operationId: "c2", outputSlot: "c2-out" },
  });
  assert.equal(missedCharOp.ok, false);
  assert.match(missedCharOp.text, /角色镜头.*遗漏参考图/);

  // 4) 反例：无角色记忆时，依靠消息/上传图人物语境仍拦截角色镜遗漏，同时放行无人空镜
  const noMemCharDropped = await tryPrepare("用这张人物参考图做2镜", {
    workId: workNoMemId, title: "无记忆角色漏图", purpose: "draft", scope: "无记忆角色漏图",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      {
        operationId: "nm1", outputSlot: "nm1-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "女孩在街角奔跑。" }, imgInput],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", firstFrameSlot: 1 },
      },
      {
        operationId: "nm2", outputSlot: "nm2-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "女孩抬头望向天空特写。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    finalOutput: { operationId: "nm2", outputSlot: "nm2-out" },
  });
  assert.equal(noMemCharDropped.ok, false);
  assert.match(noMemCharDropped.text, /角色镜头.*遗漏参考图/);

  // 5) 反例：全批丢图（0 镜绑图）-> 拦截；且单镜“空镜不带图”不能当作整批放弃参考图
  const allDropped = await tryPrepare("用这张参考图做2镜，镜2空镜不带图", {
    workId, title: "全批丢图", purpose: "draft", scope: "全批丢图",
    inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      {
        operationId: "ad1", outputSlot: "ad1-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "海边空镜。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
      {
        operationId: "ad2", outputSlot: "ad2-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "灯塔远景空镜。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    finalOutput: { operationId: "ad2", outputSlot: "ad2-out" },
  });
  assert.equal(allDropped.ok, false);
  assert.match(allDropped.text, /整批丢弃图片/);

  // 6) 反例：用户明说所有镜头/每镜都要绑定参考图，空镜未绑图 -> 拦截
  const allRequiredDropped = await tryPrepare("所有镜头都要绑定这张参考图生成2镜", {
    workId, title: "每镜必绑却漏空镜", purpose: "draft", scope: "每镜必绑",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      charBoundOp("ar1"),
      {
        operationId: "ar2", outputSlot: "ar2-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "海面日落纯空镜。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    finalOutput: { operationId: "ar2", outputSlot: "ar2-out" },
  });
  assert.equal(allRequiredDropped.ok, false);
  assert.match(allRequiredDropped.text, /每个镜头都绑定参考图/);

  const allFollowDropped = await tryPrepare("每镜都要沿用参考图，做2镜", {
    workId, title: "每镜沿用却漏空镜", purpose: "draft", scope: "每镜沿用",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      charBoundOp("af1"),
      {
        operationId: "af2", outputSlot: "af2-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "灯塔远景纯空镜。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    finalOutput: { operationId: "af2", outputSlot: "af2-out" },
  });
  assert.equal(allFollowDropped.ok, false);
  assert.match(allFollowDropped.text, /每个镜头都绑定参考图/);

  // 7) 反例：明确指定全用 Flow 时不能暗换 Ark 偷跑，也不能整批丢图降级
  const sneakySwap = await tryPrepare("用这张参考图，全用 Flow 生成2镜", {
    workId, title: "指定Flow却暗换Ark", purpose: "draft", scope: "暗换",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      charBoundOp("sw1"),
      {
        operationId: "sw2", outputSlot: "sw2-out", kind: "video", model: flowModel, modelSource: "user_named",
        inputs: [{ kind: "text", text: "海边空镜。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
    ],
    finalOutput: { operationId: "sw2", outputSlot: "sw2-out" },
  });
  assert.equal(sneakySwap.ok, false);
  assert.match(sneakySwap.text, /明确指定视频渠道.*Google Flow.*不能暗自改换/);

  // 8) 反例：风险参考图在未小样确认前，混用批次（1角色绑图+1空镜）仍被小样护栏拦截
  const riskyMixed = await tryPrepare("这张人物参考图有风险怕崩，先出小样验证，做1镜角色和1镜空镜", {
    workId, title: "风险图偷跑混批", purpose: "draft", scope: "风险混批",
    inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 4000 },
    operations: [
      charBoundOp("rk1"),
      {
        operationId: "rk2", outputSlot: "rk2-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "海边远景纯空镜。" }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    finalOutput: { operationId: "rk2", outputSlot: "rk2-out" },
  });
  assert.equal(riskyMixed.ok, false);
  assert.match(riskyMixed.text, /先准备 1 条短小样/);

  // 9) 正例：纯文生英文运镜描述无图时不得误当要求引用首帧图（覆盖 First frame / from / with / keep ... still / across first and last frame）
  for (const enMotionPrompt of [
    "First frame extreme close-up: a bright circle. Then slow pull-back into a dark room.",
    "Camera pulls back from the first frame to reveal a quiet street at dawn.",
    "Open with a first frame of morning mist drifting over a dark lake.",
    "Keep the first frame still for 1s, then slowly dolly forward.",
    "Smooth transition across first and last frame under soft moonlight.",
  ]) {
    const enCameraMotionTextOnly = await tryPrepare(
      `请生成一段视频原片：${enMotionPrompt}`,
      {
        workId, title: "英文运镜纯文生", purpose: "draft", scope: "英文运镜纯文生",
        inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 4000 },
        operations: [{
          operationId: "t2v-ff-desc", outputSlot: "t2v-out", kind: "video", model: arkModel,
          inputs: [{ kind: "text", text: enMotionPrompt }],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        }],
        finalOutput: { operationId: "t2v-ff-desc", outputSlot: "t2v-out" },
      },
    );
    assert.equal(enCameraMotionTextOnly.ok, true, `纯文生英文运镜描述不应误判首帧图引用(${enMotionPrompt}): ${enCameraMotionTextOnly.text}`);
  }

  // 10) 正例：同提案按镜混用（角色镜已绑图 + 纯文生空镜 prompt 含英文 "Keep the first frame still for 1s" 运镜描述）仍允许放行
  const mixedEnMotionEmptyShot = await tryPrepare(
    "林晚镜头用这张人物参考图，再加一个无人空镜",
    {
      workId, title: "混用含英文运镜空镜", purpose: "draft", scope: "混用英文运镜",
      inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
      maxSpend: { currency: "CNY", amountMinor: 4000 },
      operations: [
        charBoundOp("mff1"),
        {
          operationId: "mff2", outputSlot: "mff2-out", kind: "video", model: arkModel,
          inputs: [{ kind: "text", text: "First frame extreme close-up: a bright circle on dark water. Keep the first frame still for 1s, no people." }],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        },
      ],
      finalOutput: { operationId: "mff2", outputSlot: "mff2-out" },
    },
  );
  assert.equal(mixedEnMotionEmptyShot.ok, true, `混用中空镜英文运镜描述不应误报首帧图: ${mixedEnMotionEmptyShot.text}`);

  // 10b) 反例：混用中空镜 prompt 若明确要求绑定首帧图文件（如 first-frame image）却未绑图 -> 必须拦截
  const mixedEnShotDemandsImage = await tryPrepare(
    "林晚镜头用这张人物参考图，再加一个无人空镜",
    {
      workId, title: "混用中空镜要求首帧图却漏图", purpose: "draft", scope: "混用空镜漏首帧图",
      inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
      maxSpend: { currency: "CNY", amountMinor: 4000 },
      operations: [
        charBoundOp("mff3"),
        {
          operationId: "mff4", outputSlot: "mff4-out", kind: "video", model: arkModel,
          inputs: [{ kind: "text", text: "Open with the first-frame image on dark water, no people." }],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        },
      ],
      finalOutput: { operationId: "mff4", outputSlot: "mff4-out" },
    },
  );
  assert.equal(mixedEnShotDemandsImage.ok, false, "混用空镜 prompt 明确要求 first-frame image 却未绑图必须拦截");
  assert.match(mixedEnShotDemandsImage.text, /提示词要求使用参考图\/首帧图，但未绑定图片/);

  // 11) 反例：明确要求使用/绑定英文首帧图（use/bind/attach、uploaded/attached/provided、first frame image/photo/ref/file、first and last frame images）且未绑图 -> 必须拦截
  for (const enImgReq of [
    "Please use the uploaded first frame to generate this shot.",
    "Bind the first frame to shot 1.",
    "Attach the first frame for this clip.",
    "Generate from the provided first frame.",
    "Keep the attached first frame at the start.",
    "Generate shot 1 with the first-frame image attached.",
    "Start from the first frame photo.",
    "Use the first-frame ref file.",
    "Use the first and last frames to generate this transition.",
    "Generate with the first and last frame images.",
  ]) {
    const enDropped = await tryPrepare(
      enImgReq,
      {
        workId, title: "英文要求首帧图却丢图", purpose: "draft", scope: "英文首帧图丢图",
        inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 4000 },
        operations: [{
          operationId: "en-drop", outputSlot: "en-drop-out", kind: "video", model: arkModel,
          inputs: [{ kind: "text", text: "A bright circle glowing in the dark." }],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        }],
        finalOutput: { operationId: "en-drop", outputSlot: "en-drop-out" },
      },
    );
    assert.equal(enDropped.ok, false, `要求首帧图却丢图必须拦截: ${enImgReq}`);
    assert.match(enDropped.text, /整批丢弃图片/);
  }

  // 12) 反例：消息实际上传/引用了图片，即使文案含“纯文生”也绝不覆盖已引用图片语义（须明确放弃参考图才可免绑）
  const pureTextDoesNotOverrideRefImage = await tryPrepare(
    "纯文生生成一段新镜头：First frame extreme close-up: a bright circle.",
    {
      workId, title: "有图引用不能靠纯文生覆盖", purpose: "draft", scope: "保留已引用图语义",
      inputSources: [imgInput], reviewInputs: [], outputTarget: finalVideoTarget(),
      maxSpend: { currency: "CNY", amountMinor: 4000 },
      operations: [{
        operationId: "ref-keep", outputSlot: "ref-keep-out", kind: "video", model: arkModel,
        inputs: [{ kind: "text", text: "First frame extreme close-up: a bright circle." }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      }],
      finalOutput: { operationId: "ref-keep", outputSlot: "ref-keep-out" },
    },
    { uploads: [{ artifactId: refImg.artifactId, revisionId: refImg.revisionId }] },
  );
  assert.equal(pureTextDoesNotOverrideRefImage.ok, false, "存在真实图片引用时，不能靠“纯文生”二字绕过丢图保护");
  assert.match(pureTextDoesNotOverrideRefImage.text, /整批丢弃图片/);
});

// —— 7. Carbon 审计返修 2：裸词防误锁、否定与改选语境支持、明确指定渠道仍严格防暗换 ——

test("视频渠道识别与锁渠：裸词 water/traffic/cash flow、诺亚方舟、世间万相与不可用改默认不误锁；显式指定与排除严格生效", async (t: TestContext) => {
  // (A) 通用规则正反例矩阵
  const resolveIds = (text: string) => {
    const res = resolveRequestedVideoProviders(text);
    return {
      allowed: res.allowed.map(p => p.providerId),
      excluded: res.excluded.map(p => p.providerId),
    };
  };

  // 普通名词/裸词/已有原片/纯 Flow Music 配乐：零误锁视频渠道
  for (const text of [
    "拍一段 water flow 的慢动作特写镜头",
    "拍摄城市夜间 traffic flow 延时摄影",
    "做一条讲解 cash flow 逻辑的财经科普短片",
    "smooth camera flow across the misty valley",
    "拍一部关于诺亚方舟起航的科幻短片",
    "展现世间万相与人间烟火的纪录短片",
    "已有 Flow 原片 15 秒，再补拍一段 5 秒城市空镜",
    "用 Flow Music 做背景音乐，视频用默认的",
    "用 Google Flow Music 做配乐，视频用默认的",
    "用 Flow 做背景音乐，视频用默认的",
    "今儿就 Flow Music 吧",
  ]) {
    assert.deepEqual(resolveIds(text), { allowed: [], excluded: [] }, `不应误锁视频渠道：${text}`);
  }
  assert.deepEqual(resolveIds("用 Google Flow Music 配乐，视频用 Seedance"), { allowed: ["ark"], excluded: [] });

  // 不可用/抱怨 + 改用默认模型：不误锁原渠道，且记录排除
  for (const text of [
    "Flow 现在不可用，改用默认模型生成",
    "Flow 太慢了，改用默认模型生成",
    "Flow 现在不可用/太慢了，改用默认模型生成",
    "Google Flow 用不了了，换默认模型生成",
    "不用 Flow 了，自动选个可用模型吧",
    "Flow is too slow, switch to the default model",
  ]) {
    assert.deepEqual(resolveIds(text), { allowed: [], excluded: ["flow-browser"] }, `改用默认模型不应误锁 Flow：${text}`);
  }

  // 否定/抱怨 + 明确改选另一渠道：锁目标渠道、排除旧渠道
  assert.deepEqual(resolveIds("Flow 太慢了，改用 Seedance 生成"), { allowed: ["ark"], excluded: ["flow-browser"] });
  assert.deepEqual(resolveIds("不用方舟，改用 Flow 生成"), { allowed: ["flow-browser"], excluded: ["ark"] });
  assert.deepEqual(resolveIds("本来想用 Flow，现在改用方舟"), { allowed: ["ark"], excluded: ["flow-browser"] });
  assert.deepEqual(resolveIds("拍诺亚方舟故事，别用方舟，改用 Google Flow"), { allowed: ["flow-browser"], excluded: ["ark"] });

  // 明确正向指定（含与裸词同句、Flow 视频+Flow Music 混用、口语指定、条件汇报、让步、按镜双渠道）：不放松锁定
  assert.deepEqual(resolveIds("用 Flow 拍一段 water flow 慢动作"), { allowed: ["flow-browser"], excluded: [] });
  assert.deepEqual(resolveIds("用 Flow 生成视频，另用 Flow Music 配乐"), { allowed: ["flow-browser"], excluded: [] });
  assert.deepEqual(resolveIds("Flow Music 不可用，视频用 Flow 生成"), { allowed: ["flow-browser"], excluded: [] });
  assert.deepEqual(resolveIds("只用Flow，不可用就告诉我"), { allowed: ["flow-browser"], excluded: [] });
  assert.deepEqual(resolveIds("只用 Flow，Flow 不可用就告诉我"), { allowed: ["flow-browser"], excluded: [] });
  assert.deepEqual(resolveIds("今儿就Flow吧"), { allowed: ["flow-browser"], excluded: [] });
  assert.deepEqual(resolveIds("那就方舟吧"), { allowed: ["ark"], excluded: [] });
  assert.deepEqual(resolveIds("用方舟拍诺亚方舟起航"), { allowed: ["ark"], excluded: [] });
  assert.deepEqual(resolveIds("用万相拍世间万相"), { allowed: ["wan"], excluded: [] });
  assert.deepEqual(resolveIds("用通义万相生成 5 秒镜头"), { allowed: ["wan"], excluded: [] });
  assert.deepEqual(resolveIds("用 Colab LTX-2.5 生成，如果 Colab 不可用就告诉我"), { allowed: ["colab"], excluded: [] });
  assert.deepEqual(resolveIds("用 Flow 生成，慢一点没关系"), { allowed: ["flow-browser"], excluded: [] });
  assert.deepEqual(resolveIds("主角镜用 Seedance，无人空镜改用 Flow"), { allowed: ["ark", "flow-browser"], excluded: [] });

  // (B) 端到端 prepare_production 实测
  const dir = await mkdtemp(path.join(tmpdir(), "director-cap-channel-"));
  let nowMs = Date.parse("2026-12-15T19:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "渠道误判与指定回归" }).conversation;

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "渠道回归作品" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage("已建作品。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("新建渠道回归作品"));
  await waitIdle(runtime, conv.id);

  async function trySingleVideo(userText: string, model: ModelBinding, promptText: string): Promise<{ ok: boolean; text: string }> {
    let outcome = { ok: false, text: "" };
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "渠道测试", purpose: "draft", scope: "5秒镜头",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: model.providerId === "flow-browser" ? 0 : 2000 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model,
            ...(model.providerId === "flow-browser" ? { modelSource: "user_named" } : {}),
            inputs: [{ kind: "text", text: promptText }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: model.providerId === "flow-browser" ? "native" : "none" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      }))]),
      ctx => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        outcome = { ok: !res.isError, text: (res.content[0] as { text: string }).text };
        return fauxAssistantMessage("完成。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput(userText));
    await waitIdle(runtime, conv.id);
    return outcome;
  }

  // 1) 裸词 water flow / traffic flow / cash flow / 诺亚方舟 / 世间万相：走默认 Ark 或 Flow 都不误锁
  const bareArk = await trySingleVideo(
    "拍一段融合 water flow、traffic flow、cash flow 与诺亚方舟穿越世间万相的 5 秒概念镜头",
    arkModel,
    "水波光轨与宏大航船穿越都市光影的概念画面。",
  );
  assert.equal(bareArk.ok, true, bareArk.text);

  // 2) “Flow 现在不可用/太慢了，改用默认模型生成”：走默认 Ark 放行，硬交 Flow 反而拦截
  const fallbackArk = await trySingleVideo("Flow 现在不可用/太慢了，改用默认模型生成 5 秒日落镜头", arkModel, "海面日落远景。");
  assert.equal(fallbackArk.ok, true, fallbackArk.text);
  const stubbornFlow = await trySingleVideo("Flow 现在不可用/太慢了，改用默认模型生成 5 秒日落镜头", flowModel, "海面日落远景。");
  assert.equal(stubbornFlow.ok, false);
  assert.match(stubbornFlow.text, /已明确排除或放弃视频渠道.*Google Flow/);

  // 3) 明确指定未启用的通义万相：绝不能暗换 Ark
  const wanLocked = await trySingleVideo("用通义万相生成一个 5 秒山水镜头", arkModel, "水墨山水日出。");
  assert.equal(wanLocked.ok, false);
  assert.match(wanLocked.text, /阿里万相.*未启用|不可用/);

  // 4) 明确指定 Flow：绝不能暗换 Ark；明确指定方舟：绝不能暗换 Flow
  const flowLocked = await trySingleVideo("用 Flow 生成一段 water flow 的 5 秒慢动作", arkModel, "清澈溪水慢动作流动。");
  assert.equal(flowLocked.ok, false);
  assert.match(flowLocked.text, /Google Flow.*不能暗自改换/);

  const arkLocked = await trySingleVideo("用方舟拍诺亚方舟起航 5 秒镜头", flowModel, "宏伟古船起航。");
  assert.equal(arkLocked.ok, false);
  assert.match(arkLocked.text, /火山方舟.*不能暗自改换/);

  // 5) Flow Music 与 Flow 视频区分 + “只用Flow，不可用就告诉我” + 口语“今儿就Flow吧” 端到端回归
  const musicOnlyDefaultVideo = await trySingleVideo("用 Flow Music 做背景音乐，视频用默认的", arkModel, "清晨阳光洒进咖啡馆。");
  assert.equal(musicOnlyDefaultVideo.ok, true, musicOnlyDefaultVideo.text);

  const flowVideoAndMusicLocked = await trySingleVideo("用 Flow 生成视频，另用 Flow Music 配乐", arkModel, "海浪轻拍礁石。");
  assert.equal(flowVideoAndMusicLocked.ok, false);
  assert.match(flowVideoAndMusicLocked.text, /Google Flow.*不能暗自改换/);

  const onlyFlowReportLocked = await trySingleVideo("只用Flow，不可用就告诉我", arkModel, "城市夜景延时。");
  assert.equal(onlyFlowReportLocked.ok, false);
  assert.match(onlyFlowReportLocked.text, /Google Flow.*不能暗自改换/);

  const colloquialFlowLocked = await trySingleVideo("今儿就Flow吧", arkModel, "山谷晨雾航拍。");
  assert.equal(colloquialFlowLocked.ok, false);
  assert.match(colloquialFlowLocked.text, /Google Flow.*不能暗自改换/);
  const colloquialFlowOk = await trySingleVideo("今儿就Flow吧", flowModel, "山谷晨雾航拍。");
  assert.equal(colloquialFlowOk.ok, true, colloquialFlowOk.text);
});

// —— 9. 创作记忆撤销人工文本/条数/120秒封顶：同前缀、亚秒与超长时长、merge/replace、审批与超量明示省略 + read_work 全文 ——

test("update_work_memory 撤销人工文本/条数/120秒整数封顶：长备注、同前缀、亚秒与超120秒在 merge/replace 全量持久", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-mem-nolimit-"));
  let nowMs = Date.parse("2026-12-17T11:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "创作记忆无人工上限" }).conversation;

  const longAudioPref = `保留全片原声并同步自然环境底噪与轻柔配乐铺底，细节要求：${"音色清澈不压人声、转场自然过渡。".repeat(12)}`;
  const longGoalNotes = `全片创作目标说明：${"镜头衔接平滑、光线统一、人物朝向与景别连续。".repeat(22)}`;
  assert.ok(longAudioPref.length > 120 && longGoalNotes.length > 300);

  const charPrefix = "核心人物设定统一长前缀".repeat(7); // > 60 字
  const shotPrefix = "分镜序列统一场景长前缀".repeat(12); // > 120 字
  const constraintPrefix = "跨镜创作约束统一长前缀".repeat(16); // > 160 字
  const dialoguePrefix = "标准完整口播稿统一长前缀".repeat(36); // > 400 字
  assert.ok(charPrefix.length > 60 && shotPrefix.length > 120 && constraintPrefix.length > 160 && dialoguePrefix.length > 400);

  const shot7Notes = `第8镜详细调度与连续性备注：${"核对人物朝向、随身配件位置、景别比例及字幕角标样式，避免可见文字反字。".repeat(10)}`;
  assert.ok(shot7Notes.length > 300);

  let workId = "";
  let firstSaveOk = false;
  let mergeSaveOk = false;
  let replaceSaveOk = false;

  // 1) 首轮写入超过原全部文本与条数上限（含 shots[7].notes > 160、亚秒 0.5/2.75、>120s 150.5/240）
  const longWardrobe = `固定服装细节-${"浅灰西装外套配深蓝内搭与银色徽章。".repeat(13)}`;
  const longAppearance = `固定外观细节-${"利落中长发、自然淡妆、平视镜头。".repeat(14)}`;
  const longRiskNote = `参考图一致性风险说明-${"复杂衣领纹理与侧面轮廓须先小样验证。".repeat(13)}`;
  assert.ok(longWardrobe.length > 200 && longAppearance.length > 200 && longRiskNote.length > 200);
  const initialChars = Array.from({ length: 13 }, (_, i) => ({
    name: i === 0 ? `${charPrefix}-甲` : `角色-${i + 1}`,
    wardrobe: i === 0 ? longWardrobe : `固定服装-${i + 1}`,
    ...(i === 0 ? { appearance: longAppearance } : {}),
  }));
  const initialDialogues = Array.from({ length: 25 }, (_, i) => ({
    shotLabel: i === 0 ? `${charPrefix}-镜甲` : `分镜-${i + 1}`,
    speaker: i === 0 ? `${charPrefix}-讲述者` : `讲述者-${i + 1}`,
    line: i === 0 ? `${dialoguePrefix}-结尾甲` : `第${i + 1}句台词。`,
  }));
  const initialShots = Array.from({ length: 26 }, (_, i) => ({
    label: i === 0 ? `${shotPrefix}-镜甲` : `镜次-${i + 1}`,
    durationSeconds: i === 0 ? 0.5 : i === 1 ? 2.75 : i === 2 ? 150.5 : i === 3 ? 240 : 4 + (i % 5) * 0.25,
    sourceKind: (i % 4 === 0 ? "existing" : i % 4 === 1 ? "free_stock" : i % 4 === 2 ? "generated" : "gap") as "existing" | "free_stock" | "generated" | "gap",
    ...(i === 7 ? { notes: shot7Notes } : { notes: `镜${i + 1}备注` }),
  }));
  const initialConstraints = Array.from({ length: 17 }, (_, i) =>
    i === 0 ? `${constraintPrefix}-条款甲` : `创作约束-${i + 1}`,
  );
  const initialSamples = Array.from({ length: 13 }, (_, i) => ({
    referenceKey: `ref-key-${i + 1}`,
    riskNote: i === 0 ? longRiskNote : `样片风险-${i + 1}`,
    status: "pending_sample" as const,
  }));

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "长片创作记忆验证" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        goal: { targetDurationSeconds: 185.5, aspectRatio: "16:9", audioPreference: longAudioPref, notes: longGoalNotes },
        characters: initialChars,
        dialogues: initialDialogues,
        shots: initialShots,
        constraints: initialConstraints,
        referenceSamples: initialSamples,
      }))]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      firstSaveOk = !res.isError;
      // 2) 同前缀 merge：字符名/镜次标签/约束/台词均共享超长前缀但结尾不同，不得碰撞覆盖或丢条
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        mode: "merge",
        characters: [{ name: `${charPrefix}-乙`, wardrobe: "藏青风衣、白色衬衣" }],
        dialogues: [{ shotLabel: `${charPrefix}-镜甲`, speaker: "讲述者乙", line: `${dialoguePrefix}-结尾乙` }],
        shots: [{ label: `${shotPrefix}-镜乙`, durationSeconds: 0.75, sourceKind: "existing", notes: "同前缀第二镜亚秒时长" }],
        constraints: [`${constraintPrefix}-条款乙`],
        referenceSamples: [{ referenceKey: "ref-key-14", riskNote: `第14条样本风险-${"细节".repeat(120)}`, status: "pending_sample" }],
      }))]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      mergeSaveOk = !res.isError;
      return fauxAssistantMessage("已全量保存并合并同前缀条目。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我新建作品并记录完整长分镜记忆"));
  await waitIdle(runtime, conv.id);

  assert.equal(firstSaveOk, true, "超过原 160/200/400 字、条数和 120 秒限制的写入必须通过 Pi 工具校验");
  assert.equal(mergeSaveOk, true, "同前缀 merge 必须成功");

  const storedAfterMerge = readWorkDirectorMemoryRow(runtime.database, ownerId, conv.id, workId);
  assert.ok(storedAfterMerge);
  assert.equal(storedAfterMerge.memory.goal?.targetDurationSeconds, 185.5);
  assert.equal(storedAfterMerge.memory.goal?.audioPreference, longAudioPref);
  assert.equal(storedAfterMerge.memory.goal?.notes, longGoalNotes);
  assert.equal(storedAfterMerge.memory.characters.length, 14, "13 + 1 同前缀角色均保留，无 12 条截断");
  assert.ok(storedAfterMerge.memory.characters.some(c => c.name === `${charPrefix}-甲`));
  assert.ok(storedAfterMerge.memory.characters.some(c => c.name === `${charPrefix}-乙`));
  assert.equal(storedAfterMerge.memory.dialogues.length, 26, "25 + 1 同前缀对白均保留，无 24 条截断");
  assert.ok(storedAfterMerge.memory.dialogues.some(d => d.line === `${dialoguePrefix}-结尾甲`));
  assert.ok(storedAfterMerge.memory.dialogues.some(d => d.line === `${dialoguePrefix}-结尾乙`));
  assert.equal(storedAfterMerge.memory.shots.length, 27, "26 + 1 同前缀分镜均保留，无 24 条截断");
  assert.equal(storedAfterMerge.memory.shots[0]!.durationSeconds, 0.5, "亚秒时长原样保存");
  assert.equal(storedAfterMerge.memory.shots[1]!.durationSeconds, 2.75, "小数时长原样保存");
  assert.equal(storedAfterMerge.memory.shots[2]!.durationSeconds, 150.5, "超过 120 秒时长原样保存");
  assert.equal(storedAfterMerge.memory.shots[3]!.durationSeconds, 240, "超过 120 秒整数时长原样保存");
  assert.equal(storedAfterMerge.memory.shots[7]!.notes, shot7Notes, "shots[7].notes 原样保存不截断");
  assert.equal(storedAfterMerge.memory.shots.at(-1)!.label, `${shotPrefix}-镜乙`);
  assert.equal(storedAfterMerge.memory.shots.at(-1)!.durationSeconds, 0.75);
  assert.equal(storedAfterMerge.memory.constraints.length, 18, "17 + 1 同前缀约束均保留，无 16 条截断");
  assert.ok(storedAfterMerge.memory.constraints.includes(`${constraintPrefix}-条款甲`));
  assert.ok(storedAfterMerge.memory.constraints.includes(`${constraintPrefix}-条款乙`));
  assert.equal(storedAfterMerge.memory.referenceSamples.length, 14, "14 条小样风险记录均保留，无 12 条截断");
  assert.equal(storedAfterMerge.memory.referenceSamples[0]!.riskNote, initialSamples[0]!.riskNote);

  // 3) mode="replace" 保留全部未认可小样记录时，可完整替换 >24 条分镜与亚秒/超120秒目标时长
  const replaceShots = Array.from({ length: 28 }, (_, i) => ({
    label: `替换镜-${i + 1}`,
    durationSeconds: i === 0 ? 0.25 : 130.5,
    sourceKind: "existing" as const,
    notes: i === 27 ? `替换备注-${i + 1}-${"完整说明".repeat(60)}` : `替换备注-${i + 1}`,
  }));
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
      workId,
      mode: "replace",
      goal: { targetDurationSeconds: 0.75, aspectRatio: "9:16" },
      shots: replaceShots,
      referenceSamples: storedAfterMerge.memory.referenceSamples,
    }))]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      replaceSaveOk = !res.isError;
      return fauxAssistantMessage("已完成 replace。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("替换分镜表为 28 镜版本"));
  await waitIdle(runtime, conv.id);

  assert.equal(replaceSaveOk, true);
  const storedAfterReplace = readWorkDirectorMemoryRow(runtime.database, ownerId, conv.id, workId)!;
  assert.equal(storedAfterReplace.memory.goal?.targetDurationSeconds, 0.75);
  assert.equal(storedAfterReplace.memory.shots.length, 28);
  assert.equal(storedAfterReplace.memory.shots[0]!.durationSeconds, 0.25);
  assert.equal(storedAfterReplace.memory.shots[27]!.durationSeconds, 130.5);
  assert.equal(storedAfterReplace.memory.shots[27]!.notes, replaceShots[27]!.notes);
  assert.equal(storedAfterReplace.memory.referenceSamples.length, 14);
});

test("创作记忆常规全量主动注入、超量仅主动注入明示省略且 read_work 取回全文，并保留 ID/正时长/审批安全门禁", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-mem-proactive-"));
  let nowMs = Date.parse("2026-12-17T11:30:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openCapabilityRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "主动注入与全文取回" }).conversation;

  // 1) 常规体量但单字段超过旧 160/400 字上限 -> 主动注入全量、无 memoryOmitted
  let workId = "";
  const normalLongNote = `常规长备注：${"需要核对前景光线与机位衔接细节。".repeat(16)}`; // ~260 字 (>160)
  const normalLongLine = `常规长对白：${"这里完整记录超过旧四百字限制的单句口播内容，用于核对节奏与停顿。".repeat(16)}`; // ~520 字 (>400)
  let normalProactiveActiveWork: Record<string, unknown> | undefined;

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "常规与超量注入作品" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        goal: { targetDurationSeconds: 95.5, aspectRatio: "16:9" },
        dialogues: [{ shotLabel: "镜1", line: normalLongLine }],
        shots: [{ label: "镜1", durationSeconds: 3.5, sourceKind: "existing", notes: normalLongNote }],
      }))]);
    },
    () => fauxAssistantMessage("已记录常规长文本记忆。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("创建作品并保存常规长文本记忆"));
  await waitIdle(runtime, conv.id);

  runtime.host.faux!.setResponses([
    ctx => {
      const dc = parseFrameState(ctx)!.directorContext as { activeWork?: Record<string, unknown> } | undefined;
      normalProactiveActiveWork = dc?.activeWork;
      return fauxAssistantMessage("已收到全量记忆。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("核对当前记忆"));
  await waitIdle(runtime, conv.id);

  assert.ok(normalProactiveActiveWork);
  const normalMem = normalProactiveActiveWork.memory as { shots: { notes?: string }[]; dialogues: { line: string }[] };
  const normalHist = normalProactiveActiveWork.historySummary as { memoryOmitted?: unknown };
  assert.equal(normalMem.shots[0]!.notes, normalLongNote, "常规体量主动注入保留超 160 字备注全文");
  assert.equal(normalMem.dialogues[0]!.line, normalLongLine, "常规体量主动注入保留超 400 字对白全文");
  assert.equal(normalHist.memoryOmitted, undefined, "常规体量不触发省略标记");

  // 2) 写入超量记忆（> DIRECTOR_MEMORY_PROACTIVE_BUDGET_CHARS）：主动注入明示省略，但数据库、readWorkDirectorView 与 read_work 返回完整全文
  const hugeTailMarker = "END_MARKER_UNTRUNCATED_DETAIL";
  const hugeShots = Array.from({ length: 30 }, (_, i) => ({
    label: `超量镜-${i + 1}`,
    durationSeconds: 1.5 + i,
    sourceKind: "existing" as const,
    notes: `第${i + 1}镜超长细节说明-${"构图与光影衔接要点。".repeat(45)}-${hugeTailMarker}-${i + 1}`,
  }));
  const hugeSamples = Array.from({ length: 14 }, (_, i) => ({
    referenceKey: `huge-ref-${i + 1}`,
    riskNote: `第${i + 1}条样片风险-${"须核实人物服装与正面特征。".repeat(25)}`,
    status: "pending_sample" as const,
  }));
  upsertWorkDirectorMemory(runtime.database, clock(), { ownerId, conversationId: conv.id }, {
    workId,
    mode: "replace",
    goal: { targetDurationSeconds: 210.5, aspectRatio: "16:9", notes: `总目标超长说明-${"细节".repeat(300)}-${hugeTailMarker}` },
    shots: hugeShots,
    referenceSamples: hugeSamples,
  });

  const fullDirectView = readWorkDirectorView(runtime.database, ownerId, conv.id, workId);
  assert.equal(fullDirectView.historySummary.memoryOmitted, undefined);
  assert.equal(fullDirectView.memory.shots.length, 30);
  assert.equal(fullDirectView.memory.shots[29]!.notes, hugeShots[29]!.notes);

  // 同一 ~16k 记忆：在 64k 窗口触发整项省略，而在 272k / 1M 大窗口下完全全量注入不截短
  const budget64k = proactiveMemoryBudgetChars(64_000);
  const proactive64k = readDirectorContextForTurn(runtime.database, ownerId, conv.id, workId, [], 64_000);
  assert.ok(proactive64k?.activeWork.historySummary.memoryOmitted, "64k 窗口超比例预算时主动注入须明示 memoryOmitted");
  assert.ok(proactive64k.activeWork.historySummary.memoryOmitted.fullChars > budget64k);
  assert.ok(proactive64k.activeWork.historySummary.memoryOmitted.shownChars <= budget64k);
  assert.equal(proactive64k.activeWork.historySummary.memoryOmitted.budgetChars, budget64k);
  assert.equal(proactive64k.activeWork.historySummary.memoryOmitted.omittedSections.shots, 30, "整项省略准确报告被省略的 30 条分镜");
  assert.equal(proactive64k.activeWork.memory.shots.length, 0);
  assert.equal(proactive64k.activeWork.historySummary.memoryOmitted.restoreTool, "read_work");
  assert.match(proactive64k.activeWork.historySummary.restoreHint, /read_work/);
  assert.equal(proactive64k.activeWork.memory.referenceSamples.length, 14, "主动注入省略绝不丢弃未认可小样审批条目");
  assert.equal(proactive64k.activeWork.memory.goal?.targetDurationSeconds, 210.5);

  const proactive272k = readDirectorContextForTurn(runtime.database, ownerId, conv.id, workId, [], 272_000);
  assert.equal(proactive272k?.activeWork.historySummary.memoryOmitted, undefined, "272k 大窗口下常规超万字记忆全量注入不提前省略");
  assert.equal(proactive272k?.activeWork.memory.shots.length, 30);
  assert.equal(proactive272k?.activeWork.memory.shots[29]!.notes, hugeShots[29]!.notes);

  const proactive1M = readDirectorContextForTurn(runtime.database, ownerId, conv.id, workId, [], 1_048_576);
  assert.equal(proactive1M?.activeWork.historySummary.memoryOmitted, undefined, "1M 大窗口下全量注入不提前省略");
  assert.equal(proactive1M?.activeWork.memory.shots.length, 30);

  let injectedMemoryOmitted: unknown;
  let readWorkResultText = "";
  let badCallsErrors: string[] = [];
  runtime.host.faux!.setResponses([
    ctx => {
      const dc = parseFrameState(ctx)!.directorContext as { activeWork?: { historySummary?: { memoryOmitted?: unknown } } } | undefined;
      injectedMemoryOmitted = dc?.activeWork?.historySummary?.memoryOmitted;
      return fauxAssistantMessage([
        fauxToolCall("read_work", asJsonArgs({ workId })),
        // 负例：非正时长、超长 ID / referenceKey、越权 approved、replace 丢弃第 14 条未认可小样均必须拒绝
        fauxToolCall("update_work_memory", asJsonArgs({
          workId, shots: [{ label: "零秒非法", durationSeconds: 0, sourceKind: "gap" }],
        })),
        fauxToolCall("update_work_memory", asJsonArgs({
          workId, goal: { targetDurationSeconds: -5 },
        })),
        fauxToolCall("update_work_memory", asJsonArgs({
          workId, characters: [{ name: "角色", wardrobe: "蓝外套", referenceArtifactId: "a".repeat(65) }],
        })),
        fauxToolCall("update_work_memory", asJsonArgs({
          workId, referenceSamples: [{ referenceKey: "k".repeat(121), riskNote: "超长键", status: "pending_sample" }],
        })),
        fauxToolCall("update_work_memory", asJsonArgs({
          workId, referenceSamples: [{ referenceKey: "huge-ref-14", riskNote: "尝试擅自认可", status: "approved" }],
        })),
        fauxToolCall("update_work_memory", asJsonArgs({
          workId, mode: "replace", shots: [{ label: "清空小样", durationSeconds: 2, sourceKind: "gap" }], referenceSamples: hugeSamples.slice(0, 13),
        })),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-7);
      assert.equal(results[0]!.isError, false, "read_work 取回全文必须成功");
      readWorkResultText = (results[0]!.content[0] as { text: string }).text;
      badCallsErrors = results.slice(1).map(r => {
        assert.equal(r.isError, true, `${r.toolName} 非法/越权参数必须被拦截`);
        return (r.content[0] as { text: string }).text;
      });
      return fauxAssistantMessage("已通过 read_work 取回完整记忆并校验安全边界。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("查看完整创作记忆"));
  await waitIdle(runtime, conv.id);

  assert.ok(injectedMemoryOmitted, "Pi 回合收到的 directorContext 应带明示省略标记");
  const parsedReadWork = JSON.parse(readWorkResultText) as {
    directorMemory?: { revision: number; memory: { goal?: { notes?: string | null }; shots: { notes?: string }[]; referenceSamples: { referenceKey: string }[] } };
  };
  assert.ok(parsedReadWork.directorMemory, "read_work 必须返回完整 directorMemory");
  assert.equal(parsedReadWork.directorMemory.memory.shots.length, 30, "read_work 不丢任何分镜条目");
  assert.equal(parsedReadWork.directorMemory.memory.shots[29]!.notes, hugeShots[29]!.notes, "read_work 完整取回尾部超长备注");
  assert.ok(parsedReadWork.directorMemory.memory.goal?.notes?.endsWith(hugeTailMarker), "read_work 完整取回目标长说明");
  assert.equal(parsedReadWork.directorMemory.memory.referenceSamples.length, 14);
  assert.equal(badCallsErrors.length, 6);
  assert.match(badCallsErrors[4]!, /approved|明确认可/);
  assert.match(badCallsErrors[5]!, /replace|小样/);

  // 3) 直接调用 upsertWorkDirectorMemory 也拒绝 NaN / Infinity / 0 / 超长关联键 / 空白 riskNote，不静默丢弃、截断或填充占位
  for (const invalidDur of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => upsertWorkDirectorMemory(runtime.database, clock(), { ownerId, conversationId: conv.id }, {
      workId, shots: [{ label: "非法时长", durationSeconds: invalidDur, sourceKind: "gap" }],
    }));
  }
  assert.throws(() => upsertWorkDirectorMemory(runtime.database, clock(), { ownerId, conversationId: conv.id }, {
    workId, referenceSamples: [{ referenceKey: "k".repeat(121), riskNote: "超长键", status: "pending_sample" }],
  }));
  assert.throws(() => upsertWorkDirectorMemory(runtime.database, clock(), { ownerId, conversationId: conv.id }, {
    workId, referenceSamples: [{ referenceKey: "valid-key", riskNote: "   ", status: "pending_sample" }],
  }));
});
