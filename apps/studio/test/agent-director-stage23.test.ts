import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
  type FlowCreateTaskRequest,
  type FlowQuoteRequest,
  type FlowTaskReply,
} from "../src/server/agent/flow-browser-media.js";
import { detectMultiCandidateIntent } from "../src/server/agent/flow-video-plan.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { blobSources, recordBlobSources } from "../src/server/agent/material-store.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { getWorkRow, parseCreationState, recordWorkReviewConfirmation } from "../src/server/agent/creative-work.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { validateVideoImages } from "../src/server/agent/video-image-inputs.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { FauxMediaPort } from "../src/server/agent/faux-media.js";
import type { ModelBinding, ModelEntry } from "../src/shared/agent/generated/contracts.js";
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
const cmd = () => `cmd-s23-${++seq}`;
const msgInput = (text: string) => ({
  commandId: cmd(),
  text,
  target: null,
  skillId: null,
  proposalRef: null,
  mode: "new" as const,
  steerRequestId: null,
});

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

async function runUntilTerminal(runtime: AgentRuntime, runId: string) {
  for (let i = 0; i < 80; i++) {
    await runtime.worker!.pollOnce();
    const run = runtime.service.getRun(ownerId, runId);
    if (run.state === "succeeded" || run.state === "failed" || run.state === "cancelled") {
      return run;
    }
    await sleep(15);
  }
  throw new Error(`run ${runId} did not reach terminal state`);
}

function createMockFlowClient(dir: string, quoteRequests: FlowQuoteRequest[] = []): FlowBrowserClient {
  let q = 0;
  let d = 0;
  return {
    async quote(req) {
      quoteRequests.push(req);
      return {
        channel: req.channel,
        quoteId: `qt-${++q}`,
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
      return {
        attemptId,
        taskId: attemptId,
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "succeeded",
        downloadOption: "1080p_credits",
      };
    },
    async cancelTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
    },
    async downloadMedia(attemptId) {
      const idx = ++d;
      const color = idx % 3 === 1 ? "navy" : idx % 3 === 2 ? "teal" : "maroon";
      const file = path.join(dir, `flow-${attemptId}-${idx}.mp4`);
      await exec("ffmpeg", [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", `color=c=${color}:s=1280x720:r=24:d=15`,
        "-f", "lavfi", "-i", `sine=frequency=${440 + idx * 80}:duration=15`,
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

async function openStageRuntime(
  dir: string,
  clock: () => string,
  options: { fauxResponses?: FauxResponseStep[]; quoteRequests?: FlowQuoteRequest[]; flowClient?: FlowBrowserClient } = {},
): Promise<AgentRuntime> {
  const workRoot = path.join(dir, "worker");
  const flowClient = options.flowClient ?? createMockFlowClient(dir, options.quoteRequests);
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
    { binding: flowModel, kind: "video", name: "Google Flow", features: ["t2v", "i2v", "ref-1-3"], availability: "configured", verificationNote: "flow", isDefault: true },
    { binding: arkModel, kind: "video", name: "Seedance 2.5", features: ["t2v", "i2v", "subject-ref"], availability: "configured", verificationNote: "ark", isDefault: false },
    { binding: speechModel, kind: "speech", name: "Faux Speech", features: ["tts"], availability: "configured", verificationNote: "tts", isDefault: true },
  ];
  return createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "s23" },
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
    onHostReady: host => {
      if (options.fauxResponses && host.faux) host.faux.setResponses(options.fauxResponses);
    },
  });
}

async function seedVideo(
  runtime: AgentRuntime,
  dir: string,
  convId: string,
  clock: () => string,
  options: { name: string; durationSec: number; color: string; freqHz?: number; workId?: string | null },
) {
  const file = path.join(dir, options.name);
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${options.color}:s=1280x720:r=24:d=${options.durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${options.freqHz ?? 440}:duration=${options.durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
  ]);
  const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convId, file, "video/mp4", options.durationSec * 1000);
  recordBlobSources(runtime.database, blob.id, [{
    provider: "user_upload",
    assetId: options.name,
    sourceUrl: `local://${options.name}`,
    creatorName: null,
    creatorUrl: null,
    licenseUrl: null,
    licenseName: "用户上传原件",
    acquiredAt: clock(),
    title: options.name,
  }]);
  const artifactId = `art-vid-${++seq}`;
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',?,0,?,?,?)",
  ).run(artifactId, convId, ownerId, options.name, options.workId ?? null, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
  const rev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, artifactId)!, null, {
    title: options.name,
    kind: "video",
    content: {
      format: "media",
      blobId: blob.id,
      mimeType: "video/mp4",
      durationMs: options.durationSec * 1000,
      upload: { fileName: options.name, sizeBytes: blob.size_bytes, rights: "owned_or_licensed", hasAudio: true },
    },
  }, null, "user_upload");
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, file };
}

async function seedAudio(
  runtime: AgentRuntime,
  dir: string,
  convId: string,
  clock: () => string,
  options: { name: string; durationSec: number; freqHz?: number; workId?: string | null },
) {
  const file = path.join(dir, options.name);
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${options.freqHz ?? 260}:duration=${options.durationSec}`,
    "-c:a", "libmp3lame", "-b:a", "128k", file,
  ]);
  const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convId, file, "audio/mpeg", options.durationSec * 1000);
  recordBlobSources(runtime.database, blob.id, [{
    provider: "user_upload",
    assetId: options.name,
    sourceUrl: `local://${options.name}`,
    creatorName: null,
    creatorUrl: null,
    licenseUrl: null,
    licenseName: "用户上传配乐",
    acquiredAt: clock(),
    title: options.name,
  }]);
  const artifactId = `art-aud-${++seq}`;
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,0,?,?,?)",
  ).run(artifactId, convId, ownerId, options.name, options.workId ?? null, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
  const rev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, artifactId)!, null, {
    title: options.name,
    kind: "audio",
    content: { format: "media", blobId: blob.id, mimeType: "audio/mpeg", durationMs: options.durationSec * 1000 },
  }, null, "user_upload");
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, file };
}

function seedSubtitle(
  runtime: AgentRuntime,
  convId: string,
  clock: () => string,
  workId: string,
  source: { artifactId: string; revisionId: string },
) {
  const work = getWorkRow(runtime.database, ownerId, workId)!;
  const receipt = registerSubtitle(
    runtime.database,
    clock(),
    { ownerId, conversationId: convId },
    work,
    source,
    {
      format: "subtitles",
      source,
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [
        { id: "c1", startMs: 300, endMs: 1800, text: "第一镜测试字幕" },
        { id: "c2", startMs: 2000, endMs: 3600, text: "第二镜测试字幕" },
      ],
    },
    null,
  );
  const updatedWork = getWorkRow(runtime.database, ownerId, workId)!;
  const state = parseCreationState(updatedWork);
  for (const group of state.groups) {
    const subItem = group.items.find(item => item.role === "subtitle" && item.draft?.kind === "artifact_revision" && item.draft.revisionId === receipt.artifact.revisionId);
    if (subItem?.draft) {
      recordWorkReviewConfirmation(
        runtime.database,
        clock(),
        { ownerId, conversationId: convId },
        { workId, groupId: group.id, items: [{ itemId: subItem.id, source: subItem.draft }], action: "approve" },
        { kind: "pi_tool", sourceId: `seed-sub-${++seq}` },
      );
      break;
    }
  }
  return receipt.artifact;
}

// —— 阶段 2：单镜多候选（2/3/4 版本）意图门禁 + 防暗重复 + 独立 x1 报价/交付 + read_run 只读视图 ——

test("阶段 2：多候选意图严门禁、防暗重复与单镜 3 候选独立 x1 报价、交付及 read_run 视图", async (t: TestContext) => {
  // 1) 正反例意图门禁（覆盖主控黑盒回归全部样本）
  assert.deepEqual(detectMultiCandidateIntent("我要两个版本"), { requested: true, explicitCount: 2, rejected: false });
  assert.deepEqual(detectMultiCandidateIntent("这个镜头给我 2 个版本"), { requested: true, explicitCount: 2, rejected: false });
  assert.deepEqual(detectMultiCandidateIntent("帮我生成 3 个备选版本让我挑"), { requested: true, explicitCount: 3, rejected: false });
  assert.deepEqual(detectMultiCandidateIntent("出4版让我选"), { requested: true, explicitCount: 4, rejected: false });
  assert.deepEqual(detectMultiCandidateIntent("Generate 3 variations of this shot"), { requested: true, explicitCount: 3, rejected: false });
  for (const negative of [
    "用第二版做剪辑",
    "只做一版，别生成两版",
    "换装先一条，不用生成三个版本",
    "昨天的3个版本都不要，拍一条新的",
    "先用两版里第一版，不要重新生成",
    "‘第一版’和‘第2版’哪个好",
    "两三个备选",
    "做2版，改成3版",
    "做一个 15 秒镜头",
    "做一条 45 秒的宣传片",
  ]) {
    const res = detectMultiCandidateIntent(negative);
    assert.equal(res.requested, false, `误将「${negative}」判为多候选: ${JSON.stringify(res)}`);
  }

  // 2) 端到端 Pi -> prepare_production -> accept -> worker -> read_run
  const dir = await mkdtemp(path.join(tmpdir(), "director-s2-cand-"));
  let nowMs = Date.parse("2026-12-16T08:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const quoteRequests: FlowQuoteRequest[] = [];
  const runtime = await openStageRuntime(dir, clock, { quoteRequests });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "阶段2多候选" }).conversation;
  let workId = "";
  let blockedOutputCountMsg = "";
  let blockedDuplicateMsg = "";
  let blockedMismatchMsg = "";
  let proposalId = "";
  let proposalDigest = "";
  let readRunPayload: Record<string, unknown> | undefined;

  // Turn 1: 未要求多候选，尝试 outputCount=2 和暗发 2 个相同 video op -> 必须双双拦截
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "红缆车候选测试" }))]),
    ctx => {
      const startOut = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { id: string };
      workId = startOut.id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "未授权多候选", purpose: "draft", scope: "尝试多候选",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
              inputs: [{ kind: "text", text: "红色缆车穿过松林" }],
              parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2 },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "暗重复操作", purpose: "draft", scope: "尝试暗发两条同镜",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [
              {
                operationId: "v1", outputSlot: "out-1", kind: "video", model: flowModel,
                inputs: [{ kind: "text", text: "红色缆车穿过松林" }],
                parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
              },
              {
                operationId: "v2", outputSlot: "out-2", kind: "video", model: flowModel,
                inputs: [{ kind: "text", text: "红色缆车穿过松林" }],
                parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
              },
            ],
            finalOutput: { operationId: "v2", outputSlot: "out-2" },
          },
        })),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(results[0]!.isError, true);
      assert.equal(results[1]!.isError, true);
      blockedOutputCountMsg = (results[0]!.content[0] as { text: string }).text;
      blockedDuplicateMsg = (results[1]!.content[0] as { text: string }).text;
      return fauxAssistantMessage("未要求多候选时不会暗增版本。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 做一个 15 秒的红缆车镜头"));
  await waitIdle(runtime, conv.id);
  assert.match(blockedOutputCountMsg, /多候选|明确/);
  assert.match(blockedDuplicateMsg, /完全重复的视频镜头操作|暗自重复生成/);
  assert.equal(quoteRequests.length, 0);

  // Turn 2: 明确要求 2 个版本却传 outputCount=3 -> 数量不符拦截
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "错数多候选", purpose: "draft", scope: "传错候选数",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [{ kind: "text", text: "红色缆车穿过松林" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 3 },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, true);
      blockedMismatchMsg = (res.content[0] as { text: string }).text;
      return fauxAssistantMessage("候选数量已按 2 个核对。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 给这个镜头生成 2 个版本"));
  await waitIdle(runtime, conv.id);
  assert.match(blockedMismatchMsg, /2 个候选版本|不一致/);
  assert.equal(quoteRequests.length, 0);

  // Turn 3: 明确要求 3 个版本 -> 拆成 3 个独立 x1 操作并分别报价、交付与回读
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "红缆车单镜候选", purpose: "draft", scope: "单镜多候选",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [{ kind: "text", text: "傍晚薄雾中的红色缆车平稳穿过松林" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 3 },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false);
      const body = JSON.parse((res.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string; digest: string };
      proposalId = body.proposalId;
      proposalDigest = body.digest;
      return fauxAssistantMessage("已准备 3 个独立候选版本提案，请确认。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 给这个镜头生成 3 个版本让我选"));
  await waitIdle(runtime, conv.id);
  assert.ok(proposalId);
  assert.equal(quoteRequests.length, 3, "3 个候选须分别走独立 /quote");
  for (const qr of quoteRequests) assert.equal(qr.outputCount, 1);

  const proposal = runtime.service.readProposal(ownerId, proposalId);
  assert.equal(proposal.spec.operations.length, 3);
  assert.equal(new Set(proposal.spec.operations.map(op => op.operationId)).size, 3);
  assert.equal(new Set(proposal.spec.operations.map(op => op.outputSlot)).size, 3);
  assert.equal(proposal.spec.finalOutput.operationId, "v1");
  for (const [idx, op] of proposal.spec.operations.entries()) {
    assert.equal(op.kind, "video");
    assert.equal(op.parameters.outputCount, 1);
    assert.equal(op.parameters.durationSeconds, 15);
    assert.equal(op.externalQuote?.credits, 60);
    assert.equal(op.externalQuote?.outputCount, 1);
    const txt = op.inputs.find(i => i.kind === "text");
    assert.ok(txt && txt.kind === "text" && txt.text.startsWith(`候选${idx + 1}：`));
  }
  assert.match(proposal.priceDisclosure, /单镜 3 个候选版本（每版 15 秒，各独立计价与回执，不作总时长累加）/);
  assert.doesNotMatch(proposal.priceDisclosure, /45 秒/);

  // 接受提案并由真实 worker 执行完成
  const accepted = runtime.production!.accept(ownerId, proposalId, {
    commandId: cmd(),
    proposalDigest,
  });
  const finished = await runUntilTerminal(runtime, accepted.run.id);
  assert.equal(finished.state, "succeeded");
  assert.equal(finished.outputRevisions.length, 3);
  const titles = finished.outputRevisions.map(ref => getArtifactRow(runtime.database, ownerId, ref.artifactId)!.title);
  assert.deepEqual(titles, ["红缆车单镜候选 · 候选 1", "红缆车单镜候选 · 候选 2", "红缆车单镜候选 · 候选 3"]);

  // Turn 4: Pi 调用 read_run -> 返回 continuity.candidatePlan + 3 条实测分辨率/时长 + verificationNotice
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", asJsonArgs({ runId: finished.id }))]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false);
      readRunPayload = JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
      return fauxAssistantMessage("已核对 3 个候选版本的实际时长与分辨率。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我看下刚才 3 个候选版本的结果"));
  await waitIdle(runtime, conv.id);
  const continuity = (readRunPayload as Record<string, unknown> | undefined)?.continuity as {
    candidatePlan: { count: number; shotSeconds: number } | null;
    operationOutputs: Array<{ operationId: string; width: number | null; height: number | null; durationMs: number | null; artifactId: string | null }>;
    editableTimeline: { available: boolean; reason?: string };
    verificationNotice: { videoWatched: boolean; audioAudited: boolean };
  };
  assert.deepEqual(continuity.candidatePlan, { count: 3, shotSeconds: 15 });
  assert.equal(continuity.operationOutputs.length, 3);
  for (const out of continuity.operationOutputs) {
    assert.ok(out.artifactId);
    assert.ok((out.durationMs ?? 0) > 2500);
    assert.equal(out.width, 1280);
    assert.equal(out.height, 720);
  }
  assert.equal(continuity.editableTimeline.available, false);
  assert.match(continuity.editableTimeline.reason ?? "", /sourceVideo.*startMs,endMs|direct/u);
  assert.equal(continuity.verificationNotice.videoWatched, false);
  assert.equal(continuity.verificationNotice.audioAudited, false);
});

// —— 阶段 3.1：本地显式时刻截帧保存为可引用参考图（不自动外发）+ 严格时刻/否定门禁 + Flow 首帧复用 ——

test("阶段 3.1：capture_video_frame 严守用户显式时刻与否定拦截、仅本地落库不外发并可直接用于 Flow 首帧", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-s3-snap-"));
  let nowMs = Date.parse("2026-12-16T09:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const quoteRequests: FlowQuoteRequest[] = [];
  const runtime = await openStageRuntime(dir, clock, { quoteRequests });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "阶段3截帧" }).conversation;
  const work = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "跨会话" }).conversation;
  const srcVideo = await seedVideo(runtime, dir, conv.id, clock, { name: "cablecar-6s.mp4", durationSec: 6, color: "forestgreen" });
  const otherConvVideo = await seedVideo(runtime, dir, work.id, clock, { name: "other-conv.mp4", durationSec: 5, color: "gray" });

  let workId = "";
  const errTexts: Record<string, string> = {};
  interface SnapshotReceipt {
    artifactId: string;
    revisionId: string;
    digest: string;
    blobId: string;
    width: number;
    height: number;
    outboundSent: boolean;
    source: { timeMs: number; videoDurationMs: number; revisionId: string };
  }
  const snapshotBox: { current: SnapshotReceipt | null } = { current: null };
  let snapshotToolContentTypes: string[] = [];

  // 启动作品 + 负例 1：「截第 3 秒」却传 9000ms -> 必须拒绝
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "缆车截帧续拍" }))]),
    ctx => {
      workId = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { id: string }).id;
      return fauxAssistantMessage([
        fauxToolCall("capture_video_frame", asJsonArgs({
          artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: 9000, workId,
        })),
      ]);
    },
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, true);
      errTexts.wrongTime = (r.content[0] as { text: string }).text;
      return fauxAssistantMessage("时刻不符未截帧。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我截第 3 秒的画面保存成参考图"));
  await waitIdle(runtime, conv.id);
  assert.match(errTexts.wrongTime!, /9000 ms.*3000 ms|不一致/);

  // 负例 2：否定截帧 -> 拒绝
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: 3000, workId,
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, true);
      errTexts.negated = (r.content[0] as { text: string }).text;
      return fauxAssistantMessage("已按要求不截帧。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("不要截第 3 秒的画面，先看看就行"));
  await waitIdle(runtime, conv.id);
  assert.match(errTexts.negated!, /未明确要求/);

  // 负例 3：剪辑语「把前 3 秒截掉，保留剩下的全部画面和原声」绝不能误判成截帧授权
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: 3000, workId,
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, true);
      errTexts.trimNotSnapshot = (r.content[0] as { text: string }).text;
      return fauxAssistantMessage("这是裁切而非截帧。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("把前 3 秒截掉，保留剩下的全部画面和原声"));
  await waitIdle(runtime, conv.id);
  assert.match(errTexts.trimNotSnapshot!, /未明确要求/);

  // 负例 4：时间区间 -> 拒绝；超视频时长 -> 拒绝；跨会话视频 -> 拒绝
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: 3000, workId,
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, true);
      errTexts.range = (r.content[0] as { text: string }).text;
      return fauxAssistantMessage("请指定单个时刻。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我截 2 到 4 秒的画面保存成参考图"));
  await waitIdle(runtime, conv.id);
  assert.match(errTexts.range!, /不能是区间/);

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: 10000, workId,
      })),
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: otherConvVideo.artifactId, revisionId: otherConvVideo.revisionId, timeMs: 3000, workId,
      })),
    ]),
    ctx => {
      const rs = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(rs[0]!.isError, true);
      assert.equal(rs[1]!.isError, true);
      errTexts.outOfBounds = (rs[0]!.content[0] as { text: string }).text;
      errTexts.crossConv = (rs[1]!.content[0] as { text: string }).text;
      return fauxAssistantMessage("超界和跨会话视频均被拦截。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我截第 10 秒和第 3 秒的画面保存成参考图"));
  await waitIdle(runtime, conv.id);
  assert.match(errTexts.outOfBounds!, /超出源视频实际时长/);
  assert.match(errTexts.crossConv!, /没有找到|找不到|不属于当前会话/);

  // 正例 1：「从这条 6 秒 MP4 里截第三秒的画面保存成参考图」-> 真实 ffmpeg 落库，不外发图片字节给模型
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: 3000, workId,
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false);
      snapshotToolContentTypes = r.content.map(block => block.type);
      snapshotBox.current = JSON.parse((r.content[0] as { text: string }).text) as SnapshotReceipt;
      return fauxAssistantMessage("已在本地截取第 3 秒 PNG 保存为参考图，未外发。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("请从这条 6 秒 MP4 里截第三秒的画面保存成参考图"));
  await waitIdle(runtime, conv.id);
  const snapshotResult = snapshotBox.current;
  assert.ok(snapshotResult);
  assert.deepEqual(snapshotToolContentTypes, ["text"], "截帧工具结果绝不能向模型自动外发 image 块");
  assert.equal(snapshotResult.outboundSent, false);
  assert.equal(snapshotResult.width, 1280);
  assert.equal(snapshotResult.height, 720);
  assert.equal(snapshotResult.source.timeMs, 3000);
  assert.equal(snapshotResult.source.revisionId, srcVideo.revisionId);
  assert.ok(snapshotResult.source.videoDurationMs >= 5900);
  const revRow = runtime.database.prepare("SELECT origin_kind FROM artifact_revisions WHERE id=?").get(snapshotResult.revisionId) as { origin_kind: string };
  assert.equal(revRow.origin_kind, "tool_auxiliary");
  const sources = blobSources(runtime.database, snapshotResult.blobId);
  assert.ok(sources.some(s => s.provider === "user_upload" && (s.licenseName ?? "").includes("3.000s") && (s.licenseName ?? "").includes(srcVideo.revisionId)));

  // 正例 2：尾帧授权（错传 1000ms 拒绝，传 videoDurationMs 通过）
  let endFrameWrongErr = "";
  let endFrameOk = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: 1000, workId,
      })),
      fauxToolCall("capture_video_frame", asJsonArgs({
        artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, timeMs: snapshotResult!.source.videoDurationMs, workId,
      })),
    ]),
    ctx => {
      const rs = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(rs[0]!.isError, true);
      assert.equal(rs[1]!.isError, false);
      endFrameWrongErr = (rs[0]!.content[0] as { text: string }).text;
      endFrameOk = true;
      return fauxAssistantMessage("尾帧已保存。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我把这条视频的尾帧存成参考图"));
  await waitIdle(runtime, conv.id);
  assert.match(endFrameWrongErr, /尾帧|不一致/);
  assert.equal(endFrameOk, true);

  // 正例 3：截出的本地快照直接作为 Flow 首帧发起 prepare_production（透传 PNG sha256 给 Flow quote）
  let flowProposalId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "用截帧续拍", purpose: "draft", scope: "首帧续拍",
          inputSources: [{ kind: "artifact_revision", artifactId: snapshotResult!.artifactId, revisionId: snapshotResult!.revisionId, digest: snapshotResult!.digest }],
          reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [
              { kind: "artifact_revision", artifactId: snapshotResult!.artifactId, revisionId: snapshotResult!.revisionId, digest: snapshotResult!.digest },
              { kind: "text", text: "镜头从刚才的红缆车静帧缓缓推近，薄雾流动" },
            ],
            parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native", firstFrameSlot: 0 },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false, (r.content[0] as { text: string }).text);
      flowProposalId = (JSON.parse((r.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("已用本地截帧作为首帧准备好 Flow 提案，确认后才会外发。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用刚才截出的参考图作为首帧，用 Flow 生成 8 秒视频"));
  await waitIdle(runtime, conv.id);
  assert.ok(flowProposalId);
  assert.equal(quoteRequests.length, 1);
  const imgInputs = quoteRequests[0]!.parameters.imageInputs as Array<{ role: string; sha256: string }> | undefined;
  assert.equal(imgInputs?.length, 1);
  assert.equal(imgInputs?.[0]?.role, "first_frame");
  assert.match(imgInputs?.[0]?.sha256 ?? "", /^[0-9a-f]{64}$/);
});

// —— 阶段 3.2A：已有 Frame 混剪成片 read_run 读取完整时间线 + edit_video.patch 按 1 基 shotIndex 局部换画保原声/配乐/字幕/字卡 ——

test("阶段 3.2A：read_run 暴露混剪时间线与核验边界，edit_video.patch 按镜号换画保声并保留旧成片与素材", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-s3-patch-"));
  let nowMs = Date.parse("2026-12-16T10:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openStageRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "阶段3时间线续改" }).conversation;
  const clipA = await seedVideo(runtime, dir, conv.id, clock, { name: "shotA.mp4", durationSec: 4, color: "navy", freqHz: 440 });
  const clipB = await seedVideo(runtime, dir, conv.id, clock, { name: "shotB.mp4", durationSec: 4, color: "teal", freqHz: 660 });
  const clipC = await seedVideo(runtime, dir, conv.id, clock, { name: "shotC-new.mp4", durationSec: 4, color: "darkorange", freqHz: 880 });
  const bgm = await seedAudio(runtime, dir, conv.id, clock, { name: "bgm.mp3", durationSec: 8, freqHz: 220 });

  let workId = "";
  let initialRunId = "";
  const readRunBox1: { current: Record<string, unknown> | null } = { current: null };
  let patchRunId = "";
  const readRunBox2: { current: Record<string, unknown> | null } = { current: null };

  // Turn 1: 建作品并用 edit_video(direct) 渲染 8s 含配乐/字幕/字卡的混剪成片
  let initialRunErr = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "混剪续改测试" }))]),
    ctx => {
      workId = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { id: string }).id;
      const sub = seedSubtitle(runtime, conv.id, clock, workId, { artifactId: clipA.artifactId, revisionId: clipA.revisionId });
      return fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs({
          action: "direct",
          workId,
          clips: [
            { source: { artifactId: clipA.artifactId, revisionId: clipA.revisionId }, startMs: 0, endMs: 4000 },
            { source: { artifactId: clipB.artifactId, revisionId: clipB.revisionId }, startMs: 0, endMs: 4000 },
          ],
          music: { artifactId: bgm.artifactId, revisionId: bgm.revisionId },
          musicGain: 0.25,
          subtitles: { track: { artifactId: sub.artifactId, revisionId: sub.revisionId }, mode: "soft" },
          dataCards: [
            { id: "card-1", startMs: 500, endMs: 2500, label: "旅行片头", value: "测试版", tone: "dark" },
          ],
        })),
      ]);
    },
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      if (r.isError) {
        initialRunErr = (r.content[0] as { text: string }).text;
      } else {
        initialRunId = (JSON.parse((r.content[0] as { text: string }).text) as { runId: string }).runId;
      }
      return fauxAssistantMessage("第一版混剪已开始渲染。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("请把 shotA 和 shotB 直接拼成 8 秒，加上 bgm.mp3 配乐、字幕和片头字卡"));
  await waitIdle(runtime, conv.id);
  assert.equal(initialRunErr, "", `edit_video direct failed: ${initialRunErr}`);
  const run1 = await runUntilTerminal(runtime, initialRunId);
  assert.equal(run1.state, "succeeded", `run1 failed: ${JSON.stringify(run1.issue)}`);
  const baseRevision = run1.outputRevisions[0]!;

  // Turn 2: read_run 读取原时间线 -> 调用 edit_video(patch, shotIndex: 2, preserveOriginalAudio: true)
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", asJsonArgs({ runId: run1.id }))]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false);
      readRunBox1.current = JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
      return fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch",
          runId: run1.id,
          baseRevisionId: baseRevision.revisionId,
          pictureReplacements: [{
            shotIndex: 2,
            source: { artifactId: clipC.artifactId, revisionId: clipC.revisionId },
            preserveOriginalAudio: true,
          }],
        })),
      ]);
    },
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false, (r.content[0] as { text: string }).text);
      patchRunId = (JSON.parse((r.content[0] as { text: string }).text) as { runId: string }).runId;
      return fauxAssistantMessage("已仅替换第 2 镜画面并保留原声、配乐、字幕与片头字卡。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("把第 2 镜画面换成 shotC-new.mp4，保留原来的声音、配乐、字幕和字卡"));
  await waitIdle(runtime, conv.id);

  const c1 = readRunBox1.current?.continuity as {
    editableTimeline: {
      available: boolean;
      totalDurationMs: number;
      shots: Array<{ shotIndex: number; segmentId: string; timelineStartMs: number; timelineEndMs: number; source: { revisionId?: string } }>;
      music: { source: { revisionId?: string }; gain: number } | null;
      subtitles: { mode: string } | null;
      dataCards: Array<{ id: string; label: string; value: string }> | null;
    };
    verificationNotice: { videoWatched: boolean; audioAudited: boolean };
  };
  assert.equal(c1.editableTimeline.available, true);
  assert.equal(c1.editableTimeline.totalDurationMs, 8000);
  assert.equal(c1.editableTimeline.shots.length, 2);
  assert.equal(c1.editableTimeline.shots[0]!.shotIndex, 1);
  assert.equal(c1.editableTimeline.shots[0]!.timelineStartMs, 0);
  assert.equal(c1.editableTimeline.shots[0]!.timelineEndMs, 4000);
  assert.equal(c1.editableTimeline.shots[0]!.source.revisionId, clipA.revisionId);
  assert.equal(c1.editableTimeline.shots[1]!.shotIndex, 2);
  assert.equal(c1.editableTimeline.shots[1]!.timelineStartMs, 4000);
  assert.equal(c1.editableTimeline.shots[1]!.timelineEndMs, 8000);
  assert.equal(c1.editableTimeline.shots[1]!.source.revisionId, clipB.revisionId);
  assert.equal(c1.editableTimeline.music?.source.revisionId, bgm.revisionId);
  assert.equal(c1.editableTimeline.subtitles?.mode, "soft");
  assert.equal(c1.editableTimeline.dataCards?.[0]?.label, "旅行片头");
  assert.equal(c1.verificationNotice.videoWatched, false);
  assert.equal(c1.verificationNotice.audioAudited, false);

  const run2 = await runUntilTerminal(runtime, patchRunId);
  assert.equal(run2.state, "succeeded");
  const patchedRev = run2.outputRevisions[0]!;
  assert.equal(patchedRev.artifactId, baseRevision.artifactId, "应沿同一成片事项续版，不覆盖历史版本");
  assert.notEqual(patchedRev.revisionId, baseRevision.revisionId);
  // 旧成片修订仍可读
  assert.ok(runtime.database.prepare("SELECT id FROM artifact_revisions WHERE id=?").get(baseRevision.revisionId));

  // Turn 3: 再次 read_run(run2) -> 第 2 镜显示 pictureSource=clipC 且原声源仍为 clipB，音乐/字幕/字卡均完整保留
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", asJsonArgs({ runId: run2.id }))]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false);
      readRunBox2.current = JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
      return fauxAssistantMessage("新版时间线已核对。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("确认下新版时间线和音轨"));
  await waitIdle(runtime, conv.id);
  const c2 = readRunBox2.current?.continuity as {
    editableTimeline: {
      available: boolean;
      remixOfRunId: string | null;
      shots: Array<{ source: { revisionId?: string }; pictureSource?: { source: { revisionId?: string } } }>;
      music: { source: { revisionId?: string } } | null;
      subtitles: { mode: string } | null;
      dataCards: Array<{ id: string; label: string; value: string }> | null;
    };
  };
  assert.equal(c2.editableTimeline.available, true);
  assert.equal(c2.editableTimeline.remixOfRunId, run1.id);
  assert.equal(c2.editableTimeline.shots[1]!.source.revisionId, clipB.revisionId);
  assert.equal(c2.editableTimeline.shots[1]!.pictureSource?.source.revisionId, clipC.revisionId);
  assert.equal(c2.editableTimeline.music?.source.revisionId, bgm.revisionId);
  assert.equal(c2.editableTimeline.subtitles?.mode, "soft");
  assert.equal(c2.editableTimeline.dataCards?.[0]?.label, "旅行片头");
});

// —— 阶段 3.2B：独立上传 MP4（无工程底稿）按 startMs+endMs 换画保原声 + 如实边界拒收 + Flow 原片防擅剪 ——

test("阶段 3.2B：独立上传 MP4 无工程底稿按区间换画保原声、如实拒绝底稿操作并守住 Flow 原片防擅剪", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-s3-standalone-"));
  let nowMs = Date.parse("2026-12-16T11:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openStageRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "独立MP4局部换画" }).conversation;
  const standalone = await seedVideo(runtime, dir, conv.id, clock, { name: "uploaded-standalone.mp4", durationSec: 6, color: "steelblue", freqHz: 440 });
  const insertClip = await seedVideo(runtime, dir, conv.id, clock, { name: "insert-broll.mp4", durationSec: 3, color: "goldenrod", freqHz: 880 });

  let workId = "";
  const negErrors: Record<string, string> = {};
  interface StandalonePatchReceipt {
    runId: string;
    state: string;
    standaloneSource?: boolean;
    hasEditableProject?: boolean;
    note?: string;
  }
  const patchReceiptBox: { current: StandalonePatchReceipt | null } = { current: null };

  // Turn 1: 对独立 MP4 尝试需要原始工程底稿的参数 -> 全部如实拒绝
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "独立MP4换画" }))]),
    ctx => {
      workId = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { id: string }).id;
      const baseRef = { artifactId: standalone.artifactId, revisionId: standalone.revisionId };
      const repRef = { artifactId: insertClip.artifactId, revisionId: insertClip.revisionId };
      return fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch", workId, sourceVideo: baseRef,
          pictureReplacements: [{ shotIndex: 1, source: repRef }],
        })),
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch", workId, sourceVideo: baseRef,
          segmentGains: [{ shotIndex: 1, gain: 0.5 }],
        })),
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch", workId, sourceVideo: baseRef,
          narrationGain: 0.8,
        })),
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch", workId, sourceVideo: baseRef,
          music: null,
        })),
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch", workId, sourceVideo: baseRef,
          pictureReplacements: [{ startMs: 1000, endMs: 9000, source: repRef }],
        })),
      ]);
    },
    ctx => {
      const rs = ctx.messages.filter(m => m.role === "toolResult").slice(-5);
      for (const r of rs) assert.equal(r.isError, true);
      negErrors.shotIndex = (rs[0]!.content[0] as { text: string }).text;
      negErrors.segmentGains = (rs[1]!.content[0] as { text: string }).text;
      negErrors.narrationGain = (rs[2]!.content[0] as { text: string }).text;
      negErrors.musicNull = (rs[3]!.content[0] as { text: string }).text;
      negErrors.overrun = (rs[4]!.content[0] as { text: string }).text;
      return fauxAssistantMessage("独立上传视频无原始分镜底稿，需按 startMs+endMs 有效区间换画。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我按区间局部修改这条上传的独立 MP4"));
  await waitIdle(runtime, conv.id);
  assert.match(negErrors.shotIndex!, /没有原始工程和分镜时间线/);
  assert.match(negErrors.segmentGains!, /没有原始分镜工程与底稿/);
  assert.match(negErrors.narrationGain!, /没有可分离的独立旁白工程轨/);
  assert.match(negErrors.musicNull!, /没有可分离的工程配乐轨/);
  assert.match(negErrors.overrun!, /超出独立视频总时长/);

  // Turn 2: 正例 — 独立 MP4 按 2000..4000ms 换画面保原声 -> 真实本地渲染并保留原文件
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("edit_video", asJsonArgs({
        action: "patch",
        workId,
        sourceVideo: { artifactId: standalone.artifactId, revisionId: standalone.revisionId },
        pictureReplacements: [{
          startMs: 2000,
          endMs: 4000,
          source: { artifactId: insertClip.artifactId, revisionId: insertClip.revisionId },
          preserveOriginalAudio: true,
        }],
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false, (r.content[0] as { text: string }).text);
      patchReceiptBox.current = JSON.parse((r.content[0] as { text: string }).text) as StandalonePatchReceipt;
      return fauxAssistantMessage("已按 2–4 秒区间换画并保留原声与原视频。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("把 uploaded-standalone.mp4 第 2 到 4 秒的画面换成 insert-broll.mp4，保留原来的声音"));
  await waitIdle(runtime, conv.id);
  const patchReceipt = patchReceiptBox.current;
  assert.ok(patchReceipt);
  assert.equal(patchReceipt.standaloneSource, true);
  assert.equal(patchReceipt.hasEditableProject, false);
  assert.match(patchReceipt.note ?? "", /无原始分镜工程与底稿/);

  const finished = await runUntilTerminal(runtime, patchReceipt.runId);
  assert.equal(finished.state, "succeeded");
  const outRef = finished.outputRevisions[0]!;
  assert.notEqual(outRef.artifactId, standalone.artifactId, "不得覆盖原上传视频");
  // 校验真实渲染 MP4 保留音轨与完整 6s 时长
  const outBlobId = (JSON.parse(
    (runtime.database.prepare("SELECT content_json FROM artifact_revisions WHERE id=?").get(outRef.revisionId) as { content_json: string }).content_json,
  ) as { blobId: string }).blobId;
  const outBlob = runtime.production!.blobs.get(ownerId, outBlobId);
  const probed = await probeVideoFile(runtime.production!.blobs.filePath(outBlob.digest));
  assert.equal(probed.hasAudio, true);
  assert.ok(probed.videoDurationMs >= 5800 && probed.videoDurationMs <= 6200, `意外成片时长 ${probed.videoDurationMs}`);

  // Turn 3: Flow 原片权限门覆盖 standalone patch（未给明确修改指令时拦截）
  let flowProposalId = "";
  let flowProposalDigest = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "Flow 原片保护验证", purpose: "draft", scope: "原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [{ kind: "text", text: "阳光下的海浪" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const body = JSON.parse((r.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string; digest: string };
      flowProposalId = body.proposalId;
      flowProposalDigest = body.digest;
      return fauxAssistantMessage("已准备 Flow 原片提案。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 生成一段海浪原片"));
  await waitIdle(runtime, conv.id);
  const flowAcc = runtime.production!.accept(ownerId, flowProposalId, { commandId: cmd(), proposalDigest: flowProposalDigest });
  const flowRun = await runUntilTerminal(runtime, flowAcc.run.id);
  assert.equal(flowRun.state, "succeeded");
  const flowClip = flowRun.outputRevisions[0]!;

  let flowGuardErr = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("edit_video", asJsonArgs({
        action: "patch",
        workId,
        sourceVideo: { artifactId: flowClip.artifactId, revisionId: flowClip.revisionId },
        pictureReplacements: [{
          startMs: 0,
          endMs: 1000,
          source: { artifactId: insertClip.artifactId, revisionId: insertClip.revisionId },
          preserveOriginalAudio: true,
        }],
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, true);
      flowGuardErr = (r.content[0] as { text: string }).text;
      return fauxAssistantMessage("未获明确后期修改指令前不会改 Flow 原片。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("刚才这条海浪原片感觉怎么样？"));
  await waitIdle(runtime, conv.id);
  assert.match(flowGuardErr, /Flow 原片|剪辑|局部修改|AUTHORIZATION_REQUIRED/);
});

async function seedImage(
  runtime: AgentRuntime,
  dir: string,
  convId: string,
  clock: () => string,
  name: string,
) {
  const file = path.join(dir, name);
  await exec("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=crimson:s=1280x720:d=0.1", "-frames:v", "1", file]);
  const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convId, file, "image/png", null);
  recordBlobSources(runtime.database, blob.id, [{
    provider: "user_upload",
    assetId: name,
    sourceUrl: `local://${name}`,
    creatorName: null,
    creatorUrl: null,
    licenseUrl: null,
    licenseName: "用户上传参考图",
    acquiredAt: clock(),
    title: name,
  }]);
  const artifactId = `art-img-${++seq}`;
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'image',NULL,0,?,?,?)",
  ).run(artifactId, convId, ownerId, name, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
  const rev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, artifactId)!, null, {
    title: name,
    kind: "image",
    content: { format: "media", blobId: blob.id, mimeType: "image/png", durationMs: null },
  }, null, "user_upload");
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id };
}

// —— 人物参考图换装 Flow 15s 单镜单候选小样闭环 + 非 Flow ≤6s 保持 + sourceVideo edit/extend 不误判缺参考图 ——

test("Flow 风险参考图小样按单镜单候选 15s draft 放行且未批准仍拦整批，非 Flow 保持 ≤6s，sourceVideo edit/extend 不误判缺参考图", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-flow-sample-"));
  let nowMs = Date.parse("2026-12-16T12:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const quoteRequests: FlowQuoteRequest[] = [];
  const runtime = await openStageRuntime(dir, clock, { quoteRequests });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "人物参考图换装与源视频" }).conversation;
  const heroRef = await seedImage(runtime, dir, conv.id, clock, "hero-outfit-ref.png");
  const yesterdayClip = await seedVideo(runtime, dir, conv.id, clock, { name: "yesterday-clip.mp4", durationSec: 5, color: "navy" });

  let workId = "";
  let blockedMultiShot = "";
  let blockedMultiCand = "";
  let blockedProd = "";
  let flowSampleProposalId = "";
  let flowSampleDigest = "";
  let blockedBeforeApprove = "";
  let approvedBatchProposalId = "";
  let arkOver6Err = "";
  let ark5sProposalId = "";
  let editProposalId = "";
  let extendProposalId = "";

  const refInput = { kind: "artifact_revision" as const, artifactId: heroRef.artifactId, revisionId: heroRef.revisionId, digest: heroRef.digest };
  const videoInput = { kind: "artifact_revision" as const, artifactId: yesterdayClip.artifactId, revisionId: yesterdayClip.revisionId, digest: yesterdayClip.digest };

  // Turn 1: Flow 风险参考图换装 — 30s 两镜、2 候选、production 均拦截；1 镜单候选 15s draft 小样放行
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "人物参考图换装" }))]),
    ctx => {
      workId = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { id: string }).id;
      return fauxAssistantMessage([
        // 1) 30s 两镜未验小样 -> 拒绝
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "未验小样两镜", purpose: "draft", scope: "两镜换装",
            inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
              inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
              parameters: { durationSeconds: 30, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
        // 2) production 正式单未验小样 -> 拒绝
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "未验小样正式单", purpose: "production", scope: "正式换装",
            inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
              inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
              parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
        // 3) 合法 Flow 单镜单候选 15s draft 小样（先经 expandToolIntent 展开为 15s）-> 必须放行！
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "Flow 人物换装首条小样", purpose: "draft", scope: "首条小样",
            inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
              inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
              parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1, referenceImageSlots: [0] },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
      ]);
    },
    ctx => {
      const rs = ctx.messages.filter(m => m.role === "toolResult").slice(-3);
      assert.equal(rs[0]!.isError, true);
      assert.equal(rs[1]!.isError, true);
      assert.equal(rs[2]!.isError, false, (rs[2]!.content[0] as { text: string }).text);
      blockedMultiShot = (rs[0]!.content[0] as { text: string }).text;
      blockedProd = (rs[1]!.content[0] as { text: string }).text;
      const body = JSON.parse((rs[2]!.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string; digest: string };
      flowSampleProposalId = body.proposalId;
      flowSampleDigest = body.digest;
      return fauxAssistantMessage("已为 Flow 准备 1 镜单候选 15 秒 draft 小样。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 和这张人物参考图做换装，参考图有风险，先验证小样"));
  await waitIdle(runtime, conv.id);
  assert.match(blockedMultiShot, /Flow 渠道.*1 镜、单候选、最长 15 秒/);
  assert.match(blockedProd, /Flow 渠道.*1 镜、单候选、最长 15 秒/);
  assert.ok(flowSampleProposalId);

  // Turn 2: 未批准小样时，即便本轮明确要 2 个版本，Flow 风险图也不允许绕过单候选小样直接出 2 候选
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "未批准绕过出两版", purpose: "draft", scope: "两候选",
          inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2, referenceImageSlots: [0] },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, true);
      blockedMultiCand = (r.content[0] as { text: string }).text;
      return fauxAssistantMessage("未批准小样前不能直接出多候选。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 给这个换装镜头生成 2 个版本"));
  await waitIdle(runtime, conv.id);
  assert.match(blockedMultiCand, /1 镜、单候选、最长 15 秒/);

  // 跑完小样，但用户尚未认可前仍禁止绕过提交 30s 整批
  const sampleAcc = runtime.production!.accept(ownerId, flowSampleProposalId, { commandId: cmd(), proposalDigest: flowSampleDigest });
  const sampleRun = await runUntilTerminal(runtime, sampleAcc.run.id);
  assert.equal(sampleRun.state, "succeeded");

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "未认可前扩整批", purpose: "draft", scope: "扩整批",
          inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
            parameters: { durationSeconds: 30, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, true);
      blockedBeforeApprove = (r.content[0] as { text: string }).text;
      return fauxAssistantMessage("请先明确认可小样效果后再扩整批。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 帮我继续把 30 秒两镜做出来"));
  await waitIdle(runtime, conv.id);
  assert.match(blockedBeforeApprove, /尚未通过小样验证/);

  // Turn 3: 用户明确认可小样后 -> 标记 approved 并成功准备 30s 两镜整批提案
  const sampleKey = `${heroRef.artifactId}:${heroRef.revisionId}`;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        mode: "merge",
        referenceSamples: [{ referenceKey: sampleKey, riskNote: "换装小样已确认", sampleRunId: sampleRun.id, status: "approved" }],
      })),
    ]),
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "认可后两镜整批", purpose: "draft", scope: "两镜换装整批",
          inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
            parameters: { durationSeconds: 30, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false, (r.content[0] as { text: string }).text);
      approvedBatchProposalId = (JSON.parse((r.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("小样已认可，已准备好 30 秒两镜提案。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("小样通过，效果很好，用 Flow 继续生成 30 秒两镜"));
  await waitIdle(runtime, conv.id);
  assert.ok(approvedBatchProposalId);

  // Turn 4: 非 Flow 型号（Seedance）保持原 ≤6 秒小样硬约束（10s 拒绝，5s 放行）
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "非Flow超6秒小样", purpose: "draft", scope: "10秒",
          inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: arkModel,
            inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
            parameters: { durationSeconds: 10, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "非Flow5秒小样", purpose: "draft", scope: "5秒",
          inputSources: [refInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 2000 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: arkModel,
            inputs: [refInput, { kind: "text", text: "主角换成红夹克走在街上" }],
            parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const rs = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(rs[0]!.isError, true);
      assert.equal(rs[1]!.isError, false, (rs[1]!.content[0] as { text: string }).text);
      arkOver6Err = (rs[0]!.content[0] as { text: string }).text;
      ark5sProposalId = (JSON.parse((rs[1]!.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("非 Flow 渠道仍保持 ≤6 秒小样规则。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("换 Seedance 试试这张参考图，参考图有风险先出个小样"));
  await waitIdle(runtime, conv.id);
  assert.match(arkOver6Err, /≤6 秒/);
  assert.ok(ark5sProposalId);

  // Turn 5: Flow sourceVideo edit / extend（即使作品有固定人物参考图记忆且消息提及首帧/人物参考，也不得把原片误判为缺参考图）
  const quotesBeforeSrc = quoteRequests.length;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("update_work_memory", asJsonArgs({
        workId,
        mode: "merge",
        characters: [{ name: "小美", wardrobe: "白色T恤、白色耳机", referenceArtifactId: heroRef.artifactId, referenceRevisionId: heroRef.revisionId }],
      })),
    ]),
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "源视频编辑换装", purpose: "draft", scope: "编辑原片",
          inputSources: [videoInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [videoInput, { kind: "text", text: "保留人物小美，去掉白色耳机，换成红色夹克" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: "edit" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "源视频延伸镜头", purpose: "draft", scope: "延伸原片",
          inputSources: [videoInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [videoInput, { kind: "text", text: "小美穿着红色夹克继续沿街走向咖啡馆" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: "extend" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const rs = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(rs[0]!.isError, false, (rs[0]!.content[0] as { text: string }).text);
      assert.equal(rs[1]!.isError, false, (rs[1]!.content[0] as { text: string }).text);
      editProposalId = (JSON.parse((rs[0]!.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
      extendProposalId = (JSON.parse((rs[1]!.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("已为原片编辑与延伸分别准备好 Flow 提案。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 基于原片首帧和人物参考图设定，把昨天这条原片换装去掉耳机并再延伸一段"));
  await waitIdle(runtime, conv.id);
  assert.ok(editProposalId);
  assert.ok(extendProposalId);
  const srcQuotes = quoteRequests.slice(quotesBeforeSrc);
  assert.equal(srcQuotes.length, 2);
  assert.deepEqual(new Set(srcQuotes.map(q => q.parameters.videoMode)), new Set(["edit", "extend"]));
  for (const q of srcQuotes) {
    assert.match(String(q.parameters.sourceVideoSha256 ?? ""), /^[0-9a-f]{64}$/);
    // yesterdayClip 实测 5 秒：Pi 误传 15 秒时必须由本地实测纠正为 5 秒且高清预算 0 点。
    assert.equal(q.parameters.durationSeconds, 5);
    assert.equal(q.parameters.hdMaxCredits, 0);
  }
  const extendProposal = runtime.service.readProposal(ownerId, extendProposalId);
  assert.ok("scope" in extendProposal.spec);
  assert.match(extendProposal.spec.scope, /基于约 5 秒源片向后延伸，成品时长以实测为准/);
  assert.doesNotMatch(extendProposal.spec.scope, /每条 15 秒/);
});

// —— Flow 多候选同名卡防呆：文稿修订多候选先拒后指引直接文本（单候选兼容），手写多镜同提示词核价前拦截 ——

test("Flow 多候选禁止冻结文稿修订导致同名卡冲突（单候选保持兼容），且核价前拦截同提案重复提示词", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-flow-dupcard-"));
  let nowMs = Date.parse("2026-12-16T13:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const quoteRequests: FlowQuoteRequest[] = [];
  const runtime = await openStageRuntime(dir, clock, { quoteRequests });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "Flow同名卡防护" }).conversation;
  const scriptArtId = `art-script-${++seq}`;
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'script',NULL,0,?,?,?)",
  ).run(scriptArtId, conv.id, ownerId, "缆车分镜文案", nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
  const scriptRev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, scriptArtId)!, null, {
    title: "缆车分镜文案",
    kind: "script",
    content: { format: "markdown", text: "薄雾松林中的红色缆车平稳向右滑行，写实自然光。" },
  }, null, "tool_auxiliary");
  const scriptInput = { kind: "artifact_revision" as const, artifactId: scriptArtId, revisionId: scriptRev.id, digest: scriptRev.digest };

  let workId = "";
  let multiRevErr = "";
  let dupMultiOpErr = "";
  let singleRevProposalId = "";

  // Turn 1: 多候选传 artifact_revision + 手写多镜同文稿修订 -> 必须在首次 /quote 前双双拦住，零核价零扣分
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "同名卡防护作品" }))]),
    ctx => {
      workId = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { id: string }).id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "文稿修订多候选", purpose: "draft", scope: "两版",
            inputSources: [scriptInput], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
              inputs: [scriptInput],
              parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2 },
            }],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId, title: "手写两镜同提示词", purpose: "draft", scope: "单镜 2 个候选版本（每版 15 秒）",
            inputSources: [scriptInput], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [
              {
                operationId: "flow-cand-1-test", outputSlot: "clip-1", kind: "video", model: flowModel,
                inputs: [scriptInput],
                parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
              },
              {
                operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
                inputs: [{ kind: "text", text: "薄雾松林中的红色缆车平稳向右滑行，写实自然光。  " }],
                parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
              },
            ],
            finalOutput: { operationId: "v1", outputSlot: "out" },
          },
        })),
      ]);
    },
    ctx => {
      const rs = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(rs[0]!.isError, true);
      assert.equal(rs[1]!.isError, true);
      multiRevErr = (rs[0]!.content[0] as { text: string }).text;
      dupMultiOpErr = (rs[1]!.content[0] as { text: string }).text;
      return fauxAssistantMessage("多候选需读回正文后以直接文本输入区分各候选，避免同名卡冲突。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("按这份文稿用 Flow 给这个镜头生成 2 个版本"));
  await waitIdle(runtime, conv.id);
  assert.match(multiRevErr, /Frame 在 Flow 里无法准确区分同名结果.*直接文字描述/);
  assert.match(dupMultiOpErr, /第 1 镜和第 2 镜的描述相同，Frame 在 Flow 里无法准确区分同名结果/);
  assert.doesNotMatch(dupMultiOpErr, /flow-cand-|operationId|slot|kind=/i);
  assert.equal(quoteRequests.length, 0, "核价前即拦截，不能触发任何 /quote");

  // Turn 2: 单候选（outputCount=1）直接引用同一 artifact_revision -> 仍完全兼容
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "文稿修订单候选", purpose: "draft", scope: "单镜原片",
          inputSources: [scriptInput], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
            inputs: [scriptInput],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      })),
    ]),
    ctx => {
      const r = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(r.isError, false, (r.content[0] as { text: string }).text);
      singleRevProposalId = (JSON.parse((r.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("单候选引用文稿修订已就绪。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("按这份文稿用 Flow 生成一条 15 秒原片"));
  await waitIdle(runtime, conv.id);
  assert.ok(singleRevProposalId);
  assert.equal(quoteRequests.length, 1);
  assert.equal(quoteRequests[0]!.prompt, "薄雾松林中的红色缆车平稳向右滑行，写实自然光。");
});

// —— P0 源视频实测时长、高清预算与收片边界端到端回归（Pi prepare_production -> accept -> 取片入库） ——

test("P0 Flow 源视频实测时长与收片边界：Pi prepare_production → accept → 入库（10s edit/hd=0、15s extend→23s 1080p/720p/无声、多候选、负例拒收、普通15s不放宽、原单恢复）", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-flow-p0-dur-"));
  let nowMs = Date.parse("2026-12-16T14:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  // 一次并行生成真实 FFmpeg 测试素材（24fps H.264 + AAC）
  async function makeClip(name: string, size: "1280x720" | "1920x1080", durationSec: number, color: string) {
    const file = path.join(dir, name);
    await exec("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", `color=c=${color}:s=${size}:r=24:d=${durationSec}`,
      "-f", "lavfi", "-i", `sine=frequency=440:duration=${durationSec}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
    ]);
    const bytes = await readFile(file);
    return { file, sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.byteLength };
  }

  const [out10s720, out15s720, out23s1080, out23s720, out31s720] = await Promise.all([
    makeClip("out-10s-720.mp4", "1280x720", 10, "steelblue"),
    makeClip("out-15s-720.mp4", "1280x720", 15, "seagreen"),
    makeClip("out-23s-1080.mp4", "1920x1080", 23, "slateblue"),
    makeClip("out-23s-720.mp4", "1280x720", 23, "darkcyan"),
    makeClip("out-31s-720.mp4", "1280x720", 31, "firebrick"),
  ]);

  interface OutputPlan {
    clip: { file: string; sha256: string; sizeBytes: number };
    downloadOption: "720p_original" | "1080p_credits";
    failDownloadOnce?: boolean;
  }

  const quoteRequests: FlowQuoteRequest[] = [];
  const createRequests: FlowCreateTaskRequest[] = [];
  const getTaskCalls: string[] = [];
  const nextPlans: OutputPlan[] = [];
  const planByAttempt = new Map<string, OutputPlan>();
  const failedOnceAttempts = new Set<string>();
  let quoteSeq = 0;

  const programmableClient: FlowBrowserClient = {
    async quote(req) {
      quoteRequests.push(req);
      return {
        channel: req.channel,
        quoteId: `qt-p0-${++quoteSeq}`,
        credits: 60,
        maxCredits: 60,
        unit: "flow_video_credits",
        outputCount: 1,
        inputDigest: flowQuoteInputDigest(req),
      };
    },
    async createTask(req) {
      createRequests.push(req);
      const plan = nextPlans.shift();
      assert.ok(plan, `未配置 createTask 输出夹具（attemptId=${req.attemptId}）`);
      planByAttempt.set(req.attemptId, plan);
      return {
        attemptId: req.attemptId,
        taskId: `flow-p0-${req.attemptId.slice(-8)}`,
        channel: req.channel,
        unit: req.unit,
        state: "submitted",
      };
    },
    async getTask(attemptId) {
      getTaskCalls.push(attemptId);
      const plan = planByAttempt.get(attemptId);
      assert.ok(plan, `未知 attemptId=${attemptId}`);
      return {
        attemptId,
        taskId: `flow-p0-${attemptId.slice(-8)}`,
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "succeeded",
        creditsQuoted: 60,
        downloadOption: plan.downloadOption,
        mediaSha256: plan.clip.sha256,
        contentType: "video/mp4",
      };
    },
    async cancelTask(attemptId) {
      return { attemptId, taskId: `flow-p0-${attemptId.slice(-8)}`, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
    },
    async downloadMedia(attemptId, attemptDir) {
      const plan = planByAttempt.get(attemptId);
      assert.ok(plan, `未知下载 attemptId=${attemptId}`);
      if (plan.failDownloadOnce && !failedOnceAttempts.has(attemptId)) {
        failedOnceAttempts.add(attemptId);
        throw new Error("ECONNRESET transient download error");
      }
      await mkdir(attemptDir, { recursive: true });
      const dest = path.join(attemptDir, "media.mp4");
      await copyFile(plan.clip.file, dest);
      return {
        finalFile: dest,
        sha256: plan.clip.sha256,
        contentType: "video/mp4",
        sizeBytes: plan.clip.sizeBytes,
      };
    },
  };

  const runtime = await openStageRuntime(dir, clock, { flowClient: programmableClient });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "P0源视频时长与收片验证" }).conversation;

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "P0源视频测试作品" }))]),
    ctx => {
      workId = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { id: string }).id;
      return fauxAssistantMessage("作品已创建。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("创建一部作品用于测试源视频编辑和延伸"));
  await waitIdle(runtime, conv.id);
  assert.ok(workId);

  const clip10 = await seedVideo(runtime, dir, conv.id, clock, { name: "src-10s.mp4", durationSec: 10, color: "navy", workId });
  const clip15 = await seedVideo(runtime, dir, conv.id, clock, { name: "src-15s.mp4", durationSec: 15, color: "teal", workId });
  const ref10 = { kind: "artifact_revision" as const, artifactId: clip10.artifactId, revisionId: clip10.revisionId, digest: clip10.digest };
  const ref15 = { kind: "artifact_revision" as const, artifactId: clip15.artifactId, revisionId: clip15.revisionId, digest: clip15.digest };

  // 辅助：通过 Pi prepare_production 准备提案 -> accept -> worker 执行到终态
  async function piPrepareAndRun(
    userText: string,
    toolSpec: Record<string, unknown>,
    plans: OutputPlan[],
  ) {
    let proposalId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: toolSpec }))]),
      ctx => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
        proposalId = (JSON.parse((res.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
        return fauxAssistantMessage("提案已就绪。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput(userText));
    await waitIdle(runtime, conv.id);
    assert.ok(proposalId);
    const proposal = runtime.service.readProposal(ownerId, proposalId);
    for (const p of plans) nextPlans.push(p);
    const { run } = runtime.service.acceptProposal(ownerId, proposal.id, {
      commandId: cmd(),
      proposalDigest: proposal.digest,
    });
    const settled = await runUntilTerminal(runtime, run.id);
    return { proposal, settled };
  }

  // 1) 10s edit：Pi 误传 durationSeconds=15 -> 按本地实测纠正为 10s / hdMaxCredits=0，返回 10s MP4 入库
  const qBefore1 = quoteRequests.length;
  const r1 = await piPrepareAndRun(
    "把这段 10 秒原片的人物换成米白风衣",
    {
      workId, title: "10秒换装编辑", purpose: "draft", scope: "编辑10秒原片",
      inputSources: [ref10], reviewInputs: [], outputTarget: finalVideoTarget("10秒编辑"),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
        inputs: [ref10, { kind: "text", text: "人物换穿米白风衣，保留原街景与动作" }],
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: "edit" },
      }],
      finalOutput: { operationId: "v1", outputSlot: "out" },
    },
    [{ clip: out10s720, downloadOption: "720p_original" }],
  );
  assert.equal(quoteRequests[qBefore1]!.parameters.durationSeconds, 10);
  assert.equal(quoteRequests[qBefore1]!.parameters.hdMaxCredits, 0);
  assert.equal(r1.proposal.spec.operations[0]!.kind, "video");
  assert.equal(r1.proposal.spec.operations[0]!.parameters.durationSeconds, 10);
  assert.equal(r1.proposal.spec.operations[0]!.parameters.hdMaxCredits, 0);
  assert.equal(r1.settled.state, "succeeded", r1.settled.issue?.message);
  const r1Usage = r1.settled.operations[0]!.usage!;
  assert.ok(Math.abs((r1Usage.mediaDurationMs ?? 0) - 10_000) <= 250, `10s edit 实测时长偏差过大：${r1Usage.mediaDurationMs}`);
  const r1Media = r1.settled.operations[0]!.media;
  assert.ok(r1Media, "10s edit 成功后应记录媒体内容");
  const r1Blob = runtime.production!.blobs.get(ownerId, r1Media.blobId);
  assert.ok(Math.abs((r1Blob.duration_ms ?? 0) - 10_000) <= 250);
  assert.equal(r1Media.durationMs, r1Blob.duration_ms);

  // 2a) 15s extend -> 23s 1080p（hdMaxCredits=5，Pi 传延伸目标 23s 自动按源片 15s 报价，提案不误称固定 15s）
  const qBefore2a = quoteRequests.length;
  const r2a = await piPrepareAndRun(
    "把这段 15 秒原片向后延伸到约 23 秒",
    {
      workId, title: "15秒延伸1080p", purpose: "draft", scope: "延伸15秒原片",
      inputSources: [ref15], reviewInputs: [], outputTarget: finalVideoTarget("15秒延伸HD"),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
        inputs: [ref15, { kind: "text", text: "镜头顺着公路继续向前推进，夕阳落在远山" }],
        parameters: { durationSeconds: 23, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: "extend" },
      }],
      finalOutput: { operationId: "v1", outputSlot: "out" },
    },
    [{ clip: out23s1080, downloadOption: "1080p_credits" }],
  );
  assert.equal(quoteRequests[qBefore2a]!.parameters.durationSeconds, 15);
  assert.equal(quoteRequests[qBefore2a]!.parameters.hdMaxCredits, 5);
  assert.ok("scope" in r2a.proposal.spec);
  assert.match(r2a.proposal.spec.scope, /基于约 15 秒源片向后延伸，成品时长以实测为准/);
  assert.doesNotMatch(r2a.proposal.spec.scope, /每条 15 秒/);
  assert.equal(r2a.settled.state, "succeeded", r2a.settled.issue?.message);
  const r2aUsage = r2a.settled.operations[0]!.usage!;
  assert.equal(r2aUsage.resolution, "1080p");
  assert.equal(r2aUsage.width, 1920);
  assert.equal(r2aUsage.height, 1080);
  assert.equal(r2aUsage.flow?.downloadOption, "1080p_credits");
  assert.ok((r2aUsage.mediaDurationMs ?? 0) >= 22_750 && (r2aUsage.mediaDurationMs ?? 0) <= 23_250);

  // 2b) 15s extend -> 23s 720p 且 audioMode="none"（覆盖 copySilentVideo 第二收片口，并验证实测时长与去音后一致）
  const r2b = await piPrepareAndRun(
    "再把这段 15 秒原片做一条无声延伸版",
    {
      workId, title: "15秒延伸720p无声", purpose: "draft", scope: "无声延伸15秒原片",
      inputSources: [ref15], reviewInputs: [], outputTarget: finalVideoTarget("15秒延伸720无声"),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
        inputs: [ref15, { kind: "text", text: "镜头平稳拉远展现整个海湾与灯塔" }],
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "none", sourceVideoSlot: 0, videoMode: "extend" },
      }],
      finalOutput: { operationId: "v1", outputSlot: "out" },
    },
    [{ clip: out23s720, downloadOption: "720p_original" }],
  );
  assert.equal(r2b.settled.state, "succeeded", r2b.settled.issue?.message);
  const r2bUsage = r2b.settled.operations[0]!.usage!;
  assert.equal(r2bUsage.resolution, "720p");
  assert.equal(r2bUsage.width, 1280);
  assert.equal(r2bUsage.height, 720);
  assert.ok((r2bUsage.mediaDurationMs ?? 0) >= 22_750 && (r2bUsage.mediaDurationMs ?? 0) <= 23_250);
  const r2bMedia = r2b.settled.operations[0]!.media;
  assert.ok(r2bMedia, "15s 无声延伸成功后应记录媒体内容");
  const r2bBlob = runtime.production!.blobs.get(ownerId, r2bMedia.blobId);
  const r2bFacts = await probeVideoFile(runtime.production!.blobs.filePath(r2bBlob.digest));
  assert.equal(r2bFacts.hasAudio, false, "audioMode=none 必须去除音轨");
  assert.ok((r2bBlob.duration_ms ?? 0) >= 22_750 && (r2bBlob.duration_ms ?? 0) <= 23_250);
  assert.equal(r2bMedia.durationMs, r2bBlob.duration_ms);

  // 3a) 多候选 10s edit（2 版本，hdMaxCredits=0）-> 均返回 10s MP4 并独立入库
  const r3a = await piPrepareAndRun(
    "这段 10 秒原片换装给我 2 个版本",
    {
      workId, title: "10秒编辑2候选", purpose: "draft", scope: "10秒编辑两版",
      inputSources: [ref10], reviewInputs: [], outputTarget: finalVideoTarget("10秒编辑两版"),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
        inputs: [ref10, { kind: "text", text: "把人物深蓝外套换成浅灰风衣" }],
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2, sourceVideoSlot: 0, videoMode: "edit" },
      }],
      finalOutput: { operationId: "v1", outputSlot: "out" },
    },
    [
      { clip: out10s720, downloadOption: "720p_original" },
      { clip: out10s720, downloadOption: "720p_original" },
    ],
  );
  assert.equal(r3a.proposal.spec.operations.length, 2);
  for (const op of r3a.proposal.spec.operations) {
    assert.equal(op.kind, "video");
    assert.equal(op.parameters.durationSeconds, 10);
    assert.equal(op.parameters.hdMaxCredits, 0);
  }
  assert.equal(r3a.settled.state, "succeeded", r3a.settled.issue?.message);
  assert.equal(r3a.settled.operations.length, 2);
  assert.ok(r3a.settled.operations.every(o => o.state === "succeeded" && Math.abs((o.usage?.mediaDurationMs ?? 0) - 10_000) <= 250));

  // 3b) 多候选 15s extend（2 版本，hdMaxCredits=5，1080p 与 720p 均通过，披露不称每版 15 秒）
  const r3b = await piPrepareAndRun(
    "这段 15 秒原片向后延伸给我 2 个版本",
    {
      workId, title: "15秒延伸2候选", purpose: "draft", scope: "15秒延伸两版",
      inputSources: [ref15], reviewInputs: [], outputTarget: finalVideoTarget("15秒延伸两版"),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
        inputs: [ref15, { kind: "text", text: "镜头顺着松林缆车继续平稳滑行" }],
        parameters: { durationSeconds: 23, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2, sourceVideoSlot: 0, videoMode: "extend" },
      }],
      finalOutput: { operationId: "v1", outputSlot: "out" },
    },
    [
      { clip: out23s1080, downloadOption: "1080p_credits" },
      { clip: out23s720, downloadOption: "720p_original" },
    ],
  );
  assert.equal(r3b.proposal.spec.operations.length, 2);
  assert.match(r3b.proposal.priceDisclosure, /单镜 2 个延伸候选版本（基于约 15 秒源片向后延伸，成品时长以实测为准/);
  assert.doesNotMatch(r3b.proposal.priceDisclosure, /每版 15 秒/);
  assert.equal(r3b.settled.state, "succeeded", r3b.settled.issue?.message);
  assert.deepEqual(r3b.settled.operations.map(o => o.usage?.resolution), ["1080p", "720p"]);
  assert.ok(r3b.settled.operations.every(o => (o.usage?.mediaDurationMs ?? 0) >= 22_750 && (o.usage?.mediaDurationMs ?? 0) <= 23_250));

  // 4) 负例：同长 extend（15s 源片返回 15s）、超长 extend（31s > 30250ms）、错长 edit（10s 源片返回 15s）均须判定失败，且不重发
  for (const neg of [
    {
      label: "same-length-extend",
      userText: "延伸 15 秒原片（测试同长拒收）",
      src: ref15,
      mode: "extend" as const,
      returned: out15s720,
      pattern: /未明显长于源片实测时长/,
    },
    {
      label: "over-30250-extend",
      userText: "延伸 15 秒原片（测试超长拒收）",
      src: ref15,
      mode: "extend" as const,
      returned: out31s720,
      pattern: /超过 30\.25 秒上限/,
    },
    {
      label: "wrong-length-edit",
      userText: "编辑 10 秒原片（测试错长拒收）",
      src: ref10,
      mode: "edit" as const,
      returned: out15s720,
      pattern: /与源片实测时长.*不符/,
    },
  ]) {
    const createsBefore = createRequests.length;
    const { settled } = await piPrepareAndRun(
      neg.userText,
      {
        workId, title: `负例-${neg.label}`, purpose: "draft", scope: `负例 ${neg.label}`,
        inputSources: [neg.src], reviewInputs: [], outputTarget: finalVideoTarget(`负例-${neg.label}`),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
          inputs: [neg.src, { kind: "text", text: `测试负例 ${neg.label}` }],
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: neg.mode },
        }],
        finalOutput: { operationId: "v1", outputSlot: "out" },
      },
      [{ clip: neg.returned, downloadOption: "720p_original" }],
    );
    assert.equal(settled.state, "failed", `${neg.label} 错误时长绝不可判成功`);
    assert.match(settled.issue?.message ?? "", neg.pattern);
    assert.equal(settled.operations[0]!.media, null, `${neg.label} 不得登记输出媒体`);
    assert.equal(
      runtime.database.prepare("SELECT COUNT(*) FROM artifact_revisions WHERE run_id = ?").pluck().get(settled.id),
      0,
      `${neg.label} 不得产出修订`,
    );
    assert.equal(createRequests.length, createsBefore + 1, `${neg.label} 绝不可重发提交`);
  }

  // 5) 普通 15s 文生视频绝不放宽：返回 23s 或 10s 仍严格拒收
  for (const badNormal of [
    { label: "normal-15s-got-23s", clip: out23s720 },
    { label: "normal-15s-got-10s", clip: out10s720 },
  ]) {
    const createsBefore = createRequests.length;
    const { settled } = await piPrepareAndRun(
      `用 Flow 生成一条 15 秒普通镜头（${badNormal.label}）`,
      {
        workId, title: badNormal.label, purpose: "draft", scope: "普通15秒",
        inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(badNormal.label),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
          inputs: [{ kind: "text", text: `晴空下帆船驶过海湾 ${badNormal.label}` }],
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "v1", outputSlot: "out" },
      },
      [{ clip: badNormal.clip, downloadOption: "720p_original" }],
    );
    assert.equal(settled.state, "failed", `${badNormal.label} 普通 15s 绝不可放宽收片`);
    assert.equal(createRequests.length, createsBefore + 1, `${badNormal.label} 绝不重发`);
  }

  // 6) 原单恢复：23s 延伸合规原片首次下载瞬断 -> 进入 unknown，下一次轮询仅 GET 原单不重发 createTask，最终成功入库
  const createsBeforeRecovery = createRequests.length;
  const getsBeforeRecovery = getTaskCalls.length;
  let recoveryProposalId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId, title: "延伸原单恢复", purpose: "draft", scope: "延伸原单恢复",
        inputSources: [ref15], reviewInputs: [], outputTarget: finalVideoTarget("延伸恢复"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "v1", outputSlot: "out", kind: "video", model: flowModel,
          inputs: [ref15, { kind: "text", text: "镜头顺着山路继续向前滑行至观景台" }],
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: "extend" },
        }],
        finalOutput: { operationId: "v1", outputSlot: "out" },
      },
    }))]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
      recoveryProposalId = (JSON.parse((res.content[0] as { text: string }).text.replace(/^提案已准备：/, "")) as { proposalId: string }).proposalId;
      return fauxAssistantMessage("恢复测试提案已就绪。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("把这段 15 秒原片向后延伸一段（测试原单恢复）"));
  await waitIdle(runtime, conv.id);
  const recoveryProposal = runtime.service.readProposal(ownerId, recoveryProposalId);
  nextPlans.push({ clip: out23s1080, downloadOption: "1080p_credits", failDownloadOnce: true });
  const { run: recoveryRun } = runtime.service.acceptProposal(ownerId, recoveryProposal.id, {
    commandId: cmd(),
    proposalDigest: recoveryProposal.digest,
  });
  // 第 1 次 poll：submit -> submitted；第 2 次 poll：getTask succeeded -> downloadMedia 首次瞬断 -> unknown
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  const midState = runtime.service.getRun(ownerId, recoveryRun.id);
  assert.equal(midState.state, "unknown", "下载瞬断应保留原单进入 unknown，不误丢合规原片");
  assert.equal(createRequests.length, createsBeforeRecovery + 1);
  // 后续 poll 凭原单恢复成功，createTask 次数绝对不增加
  const recovered = await runUntilTerminal(runtime, recoveryRun.id);
  assert.equal(recovered.state, "succeeded", recovered.issue?.message);
  assert.equal(createRequests.length, createsBeforeRecovery + 1, "恢复核查绝不可重发 createTask");
  assert.ok(getTaskCalls.length >= getsBeforeRecovery + 2, "恢复必须通过原任务 getTask 完成取片");
  assert.equal(recovered.operations[0]!.usage?.resolution, "1080p");
  assert.ok((recovered.operations[0]!.usage?.mediaDurationMs ?? 0) >= 22_750 && (recovered.operations[0]!.usage?.mediaDurationMs ?? 0) <= 23_250);
});
