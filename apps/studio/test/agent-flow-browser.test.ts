import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, before, describe, it, type TestContext } from "node:test";
import { buildFrameApp } from "../src/server/agent/app.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { initializeArkVideoSettings, resolveArkBinding } from "../src/server/agent/ark-video-settings.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { productionAudioFacts, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  insertAdditionalMediaVersion,
  resolveFlowMusicBinding,
  resolveFlowVideoBinding,
} from "../src/server/agent/additional-media-settings.js";
import { AgentError } from "../src/server/agent/errors.js";
import { EventHub } from "../src/server/agent/event-log.js";
import {
  FlowBrowserUdsClient,
  FlowSidecarHttpError,
  FlowMediaPort,
  flowQuoteInputDigest,
  quoteFlowOperations,
  reboundFlowVideoParameters,
  type FlowBrowserClient,
  type FlowChannel,
  type FlowCreateTaskRequest,
  type FlowCreditUnit,
  type FlowQuoteBatchItem,
  type FlowQuoteRequest,
} from "../src/server/agent/flow-browser-media.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { LocalRenderPort, localRenderAvailability } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding as bindFlowVideo,
  flowVideoCatalogEntry,
  flowVideoHdMaxCredits,
  flowVideoProfile,
  flowVideoValidator,
  validateRangedVideoParameters,
} from "../src/server/agent/media-config.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import {
  connectedMediaPool,
  listAvailableProviderModels,
  readProviderConnections,
  saveProviderConnection,
} from "../src/server/agent/provider-connections.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { validatorFor } from "../src/server/agent/validate.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import type {
  ModelBinding,
  OperationRequest,
  ProductionIntent,
  Proposal,
  ProviderConnection,
  RebindProposal,
  Run,
} from "../src/shared/agent/generated/contracts.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

async function makeVideoFixture(dest: string, size = "1280x720", videoSeconds = 8, audioSeconds = 8.043): Promise<string> {
  mkdirSync(path.dirname(dest), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=teal:s=${size}:r=24:d=${videoSeconds}`,
    "-f", "lavfi", "-i", `sine=frequency=262:duration=${audioSeconds}`,
    "-map", "0:v", "-map", "1:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    dest,
  ]);
  return sha256File(dest);
}

async function makeWavFixture(dest: string): Promise<string> {
  mkdirSync(path.dirname(dest), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
    "-ac", "2", "-c:a", "pcm_s16le",
    dest,
  ]);
  return sha256File(dest);
}

interface StoredTask {
  attemptId: string;
  taskId: string;
  channel: FlowChannel;
  unit: FlowCreditUnit;
  state: "queued" | "submitted" | "succeeded" | "failed" | "cancelled" | "unknown" | "auth_required";
  creditsQuoted: number;
  creditsSpent?: number;
  observedBalanceBefore?: number;
  downloadBalanceBefore?: number;
  observedBalanceAfter?: number;
  observedBalanceDelta?: number;
  balanceOverlap?: boolean;
  downloadOption?: string;
  flowVideoStage?: string;
  mediaFile?: string;
  mediaSha256?: string;
  headerSha256?: string;
  contentType?: string;
  code?: string;
  message?: string;
  notSubmitted?: boolean;
}

interface RecordedRawTaskRequest {
  contentType: string;
  contentLength: number | null;
  metadataLength: number | null;
  metadata: Record<string, unknown>;
  binaryBytes: Buffer | null;
  binarySha256: string | null;
}

interface FakeFlowSidecar {
  socketPath: string;
  quoteCalls: Record<string, unknown>[];
  quoteBatchCalls: Record<string, unknown>[];
  createCalls: Record<string, unknown>[];
  createRawCalls: RecordedRawTaskRequest[];
  queryCalls: string[];
  cancelCalls: string[];
  mediaCalls: string[];
  tasks: Map<string, StoredTask>;
  onQuote: (body: Record<string, unknown>) => { status?: number; body: Record<string, unknown> };
  onQuoteBatch?: ((body: Record<string, unknown>) => { status?: number; body: Record<string, unknown> }) | undefined;
  onCreate: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  onCancel?: (attemptId: string, existing: StoredTask | undefined) => { status?: number; body: Record<string, unknown> };
  close: () => Promise<void>;
}

async function startFakeFlowSidecar(
  dir: string,
  fixtures: { videoFile: string; videoSha256: string; wavFile: string; wavSha256: string },
): Promise<FakeFlowSidecar> {
  const socketPath = path.join(dir, "flow.sock");
  const tasks = new Map<string, StoredTask>();
  const quoteCalls: Record<string, unknown>[] = [];
  const quoteBatchCalls: Record<string, unknown>[] = [];
  const createCalls: Record<string, unknown>[] = [];
  const createRawCalls: RecordedRawTaskRequest[] = [];
  const queryCalls: string[] = [];
  const cancelCalls: string[] = [];
  const mediaCalls: string[] = [];
  let seq = 0;

  const sidecar: FakeFlowSidecar = {
    socketPath,
    quoteCalls,
    quoteBatchCalls,
    createCalls,
    createRawCalls,
    queryCalls,
    cancelCalls,
    mediaCalls,
    tasks,
    onQuote: body => {
      seq += 1;
      const channel = body.channel as FlowChannel;
      const isVideo = channel === "flow_video";
      const outputCount = typeof body.outputCount === "number" ? body.outputCount : 1;
      return {
        status: 200,
        body: {
          channel,
          quoteId: `qt-${channel}-${seq}`,
          credits: isVideo ? 20 : 10,
          unit: isVideo ? "flow_video_credits" : "flow_music_credits",
          outputCount,
          parameters: { ...(body.parameters as Record<string, unknown>), outputCount },
          observedBalance: isVideo ? 1000 : 600,
          expiresAt: "2026-12-03T18:00:00.000Z",
        },
      };
    },
    onCreate: (body, _req, res) => {
      const attemptId = String(body.attemptId);
      const channel = body.channel as FlowChannel;
      const isVideo = channel === "flow_video";
      const existing = tasks.get(attemptId);
      const task: StoredTask = existing ?? {
        attemptId,
        taskId: `flow-task-${attemptId.slice(-8)}`,
        channel,
        unit: isVideo ? "flow_video_credits" : "flow_music_credits",
        state: "succeeded",
        creditsQuoted: Number(body.maxCredits),
        creditsSpent: Number(body.maxCredits),
        observedBalanceBefore: isVideo ? 1000 : 600,
        observedBalanceAfter: isVideo ? 1000 - Number(body.maxCredits) : 600 - Number(body.maxCredits),
        observedBalanceDelta: -Number(body.maxCredits),
        mediaFile: isVideo ? fixtures.videoFile : fixtures.wavFile,
        mediaSha256: isVideo ? fixtures.videoSha256 : fixtures.wavSha256,
        headerSha256: isVideo ? fixtures.videoSha256 : fixtures.wavSha256,
        contentType: isVideo ? "video/mp4" : "audio/wav",
      };
      tasks.set(attemptId, task);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(serializeTask(task)));
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close(err => err ? reject(err) : resolve());
    }),
  };

  function serializeTask(task: StoredTask): Record<string, unknown> {
    return {
      attemptId: task.attemptId,
      taskId: task.taskId,
      channel: task.channel,
      state: task.state,
      unit: task.unit,
      creditsQuoted: task.creditsQuoted,
      ...(task.creditsSpent !== undefined ? { creditsSpent: task.creditsSpent } : {}),
      ...(task.observedBalanceBefore !== undefined ? { observedBalanceBefore: task.observedBalanceBefore } : {}),
      ...(task.downloadBalanceBefore !== undefined ? { downloadBalanceBefore: task.downloadBalanceBefore } : {}),
      ...(task.observedBalanceAfter !== undefined ? { observedBalanceAfter: task.observedBalanceAfter } : {}),
      ...(task.observedBalanceDelta !== undefined ? { observedBalanceDelta: task.observedBalanceDelta } : {}),
      ...(task.balanceOverlap !== undefined ? { balanceOverlap: task.balanceOverlap } : {}),
      ...(task.downloadOption !== undefined ? { downloadOption: task.downloadOption } : {}),
      ...(task.flowVideoStage !== undefined ? { flowVideoStage: task.flowVideoStage } : {}),
      ...(task.mediaSha256 ? { mediaSha256: task.mediaSha256 } : {}),
      ...(task.contentType ? { contentType: task.contentType } : {}),
      ...(task.code ? { code: task.code } : {}),
      ...(task.message ? { message: task.message } : {}),
      ...(task.notSubmitted !== undefined ? { notSubmitted: task.notSubmitted } : {}),
    };
  }

  async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw.trim() ? JSON.parse(raw) as Record<string, unknown> : {};
  }

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (req.method === "POST" && url === "/quote") {
      const body = await readJsonBody(req);
      quoteCalls.push(body);
      const reply = sidecar.onQuote(body);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
      return;
    }
    if (req.method === "POST" && url === "/quotes/batch") {
      const body = await readJsonBody(req);
      quoteBatchCalls.push(body);
      if (sidecar.onQuoteBatch) {
        const reply = sidecar.onQuoteBatch(body);
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "INVALID_INPUT" }));
      return;
    }
    if (req.method === "POST" && url === "/tasks") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBuf = Buffer.concat(chunks);
      const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      const contentLength = req.headers["content-length"] ? Number(req.headers["content-length"]) : null;
      let body: Record<string, unknown>;
      if (contentType === "application/octet-stream") {
        const metaLen = Number(req.headers["x-frame-metadata-length"] ?? Number.NaN);
        assert.ok(Number.isInteger(metaLen) && metaLen > 0 && metaLen <= rawBuf.byteLength, "X-Frame-Metadata-Length 无效");
        body = JSON.parse(rawBuf.subarray(0, metaLen).toString("utf8")) as Record<string, unknown>;
        const binaryBytes = rawBuf.subarray(metaLen);
        createRawCalls.push({
          contentType,
          contentLength,
          metadataLength: metaLen,
          metadata: body,
          binaryBytes,
          binarySha256: createHash("sha256").update(binaryBytes).digest("hex"),
        });
      } else {
        const text = rawBuf.toString("utf8");
        body = text.trim() ? JSON.parse(text) as Record<string, unknown> : {};
        createRawCalls.push({
          contentType,
          contentLength,
          metadataLength: null,
          metadata: body,
          binaryBytes: null,
          binarySha256: null,
        });
      }
      createCalls.push(body);
      await sidecar.onCreate(body, req, res);
      return;
    }
    const cancelMatch = /^\/tasks\/([^/]+)\/cancel$/.exec(url);
    if (req.method === "POST" && cancelMatch) {
      const attemptId = decodeURIComponent(cancelMatch[1]!);
      cancelCalls.push(attemptId);
      const existing = tasks.get(attemptId);
      if (sidecar.onCancel) {
        const reply = sidecar.onCancel(attemptId, existing);
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
        return;
      }
      if (!existing) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "TASK_NOT_FOUND" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(serializeTask(existing)));
      return;
    }
    const mediaMatch = /^\/tasks\/([^/]+)\/media$/.exec(url);
    if (req.method === "GET" && mediaMatch) {
      const attemptId = decodeURIComponent(mediaMatch[1]!);
      mediaCalls.push(attemptId);
      const task = tasks.get(attemptId);
      if (!task?.mediaFile || !task.contentType) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "MEDIA_UNAVAILABLE" }));
        return;
      }
      const bytes = readFileSync(task.mediaFile);
      res.writeHead(200, {
        "content-type": task.contentType,
        "content-length": String(bytes.byteLength),
        ...(task.headerSha256 ? { "x-media-sha256": task.headerSha256 } : {}),
      });
      res.end(bytes);
      return;
    }
    const getMatch = /^\/tasks\/([^/]+)$/.exec(url);
    if (req.method === "GET" && getMatch) {
      const attemptId = decodeURIComponent(getMatch[1]!);
      queryCalls.push(attemptId);
      const task = tasks.get(attemptId);
      if (!task) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "TASK_NOT_FOUND" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(serializeTask(task)));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "INVALID_INPUT" }));
  });

  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  return sidecar;
}

async function createFlowRuntime(options: {
  dataDir: string;
  socketPath: string | null;
  clock: () => string;
  includeArk?: boolean;
  flowClient?: FlowBrowserClient;
  legacyCatalog?: QuoteCatalog;
}): Promise<{
  runtime: AgentRuntime;
  flowVideoBinding: ModelBinding;
  flowMusicBinding: ModelBinding;
  arkVideoBinding?: ModelBinding;
  port: RealMediaGateway;
  workRoot: string;
}> {
  const render = await localRenderAvailability();
  const workRoot = path.join(options.dataDir, "media-work");
  let gatewayRef: RealMediaGateway | null = null;
  const runtime = await createAgentRuntime({
    dataDir: options.dataDir,
    providerConnections: true,
    skillsRoot: defaultSkillsRoot,
    clock: options.clock,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [],
    defaultModelId: FAUX_TEXT_MODEL,
    media: {
      autoStart: false,
      factory: (db, blobs) => {
        initializeArkVideoSettings(db, { clock: options.clock });
        const flowClient = options.flowClient ?? (options.socketPath
          ? new FlowBrowserUdsClient({ socketPath: options.socketPath, requestTimeoutMs: 5_000 })
          : undefined);
        const flowPort = flowClient
          ? new FlowMediaPort(db, blobs, options.clock, {
            client: flowClient,
            resolveVideo: binding => resolveFlowVideoBinding(db, binding),
            resolveMusic: binding => resolveFlowMusicBinding(db, binding),
            workRoot,
          })
          : undefined;
        const gateway = new RealMediaGateway(
          new LocalRenderPort(db, blobs, options.clock, { workRoot }),
          {
            resolveProviderPort: binding => {
              if (resolveFlowVideoBinding(db, binding) || resolveFlowMusicBinding(db, binding)) return flowPort ?? null;
              return null;
            },
            clock: options.clock,
          },
        );
        gatewayRef = gateway;
        return {
          requireSpeechConfirmation: true,
          ...(flowClient ? { flowClient } : {}),
          port: gateway,
          catalog: () => ({ ...connectedMediaPool(db, render).catalog, ...options.legacyCatalog }),
          models: () => connectedMediaPool(db, render).models,
        };
      },
    },
  });

  let revision = readProviderConnections(runtime.database).revision;
  let arkVideoBinding: ModelBinding | undefined;
  if (options.includeArk) {
    const arkConn: ProviderConnection = {
      id: "conn-ark-test",
      name: "火山方舟测试",
      protocol: "ark",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      apiKey: "ark-offline-test-key",
      credentialConfigured: true,
      enabled: true,
      models: [{
        id: "model-ark-seedance",
        kind: "video",
        modelId: "doubao-seedance-2-5-260628",
        name: "Seedance 2.5",
        features: [],
        enabled: true,
        isDefault: true,
        contextWindowTokens: null,
        maxOutputTokens: null,
      }],
    };
    const savedArk = runtime.service.saveProviderConnection("owner-1", {
      commandId: "cmd-save-ark",
      expectedRevision: revision,
      connection: arkConn,
    });
    revision = savedArk.revision;
    const pool = connectedMediaPool(runtime.database, render);
    arkVideoBinding = pool.models.find(m => m.kind === "video" && m.binding.providerId === "ark")?.binding;
  }

  const flowConn: ProviderConnection = {
    id: "conn-flow-browser",
    name: "Google Flow 云端",
    protocol: "flow-browser",
    baseUrl: "https://flow.google.com",
    apiKey: null,
    credentialConfigured: false,
    enabled: true,
    models: [
      {
        id: "model-flow-video",
        kind: "video",
        modelId: "omni-flash-1.2",
        name: "Omni 1.2 Flash",
        features: [],
        enabled: true,
        isDefault: Boolean(options.socketPath) && !options.includeArk,
        contextWindowTokens: null,
        maxOutputTokens: null,
      },
      {
        id: "model-flow-music",
        kind: "music",
        modelId: "flow-lyria",
        name: "Flow Music (Lyria)",
        features: [],
        enabled: true,
        isDefault: Boolean(options.socketPath),
        contextWindowTokens: null,
        maxOutputTokens: null,
      },
    ],
  };
  runtime.service.saveProviderConnection("owner-1", {
    commandId: "cmd-save-flow",
    expectedRevision: revision,
    connection: flowConn,
  });

  const pool = connectedMediaPool(runtime.database, render);
  const flowVideoBinding = pool.models.find(m => m.kind === "video" && m.binding.providerId === "flow-browser")?.binding
    ?? { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "conn-flow-browser", configurationRevisionId: "unavailable" };
  const flowMusicBinding = pool.models.find(m => m.kind === "music" && m.binding.providerId === "flow-browser")?.binding
    ?? { providerId: "flow-browser", modelId: "flow-lyria", connectionId: "conn-flow-browser", configurationRevisionId: "unavailable" };
  return {
    runtime,
    flowVideoBinding,
    flowMusicBinding,
    ...(arkVideoBinding ? { arkVideoBinding } : {}),
    port: gatewayRef!,
    workRoot,
  };
}

async function runUntilTerminal(runtime: AgentRuntime, runId: string, ownerId = "owner-1", maxSteps = 20): Promise<Run> {
  for (let i = 0; i < maxSteps; i++) {
    await runtime.worker!.pollOnce();
    const run = runtime.service.getRun(ownerId, runId);
    if (["succeeded", "failed", "cancelled"].includes(run.state)) return run;
  }
  return runtime.service.getRun(ownerId, runId);
}

describe("Google Flow 云端浏览器 UDS 通道与独立会员积分回归", () => {
  let sharedFixtureDir = "";
  let sharedFixtures = { videoFile: "", wavFile: "", videoSha256: "", wavSha256: "" };

  before(async () => {
    sharedFixtureDir = await mkdtemp(path.join(tmpdir(), "frame-flow-fixtures-"));
    const videoFile = path.join(sharedFixtureDir, "sample.mp4");
    const wavFile = path.join(sharedFixtureDir, "sample.wav");
    const videoSha256 = await makeVideoFixture(videoFile);
    const wavSha256 = await makeWavFixture(wavFile);
    sharedFixtures = { videoFile, wavFile, videoSha256, wavSha256 };
  });

  after(async () => {
    if (sharedFixtureDir) await rm(sharedFixtureDir, { recursive: true, force: true });
  });

  async function offlineVideo(t: TestContext, clock = () => "2026-12-03T14:00:00.000Z", legacyCatalog: QuoteCatalog = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-port-"));
    const socketPath = path.join(dir, "unused.sock");
    const priorSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    process.env.AGENT_FLOW_BROWSER_SOCKET = socketPath;
    t.after(async () => {
      if (priorSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = priorSocket;
      await rm(dir, { recursive: true, force: true });
    });
    const prompts: string[] = [];
    const flowClient: FlowBrowserClient = {
      async quote(req) {
        prompts.push(req.prompt);
        return { channel: req.channel, quoteId: "qt-test", credits: 24, maxCredits: 24, unit: "flow_video_credits",
          outputCount: 1, inputDigest: flowQuoteInputDigest(req) };
      },
      async createTask(req) {
        // 旧侧车也会把余额差填进实扣字段，即使该值与已确认报价不同。
        return { attemptId: req.attemptId, channel: req.channel, unit: req.unit, state: "succeeded",
          taskId: "task-test", creditsSpent: 7, observedBalanceDelta: -7 };
      },
      async getTask() { throw new Error("unexpected query"); },
      async cancelTask() { throw new Error("unexpected cancel"); },
      async downloadMedia() { throw new Error("unexpected download"); },
    };
    const { runtime, flowVideoBinding, port } = await createFlowRuntime({ dataDir: dir, clock, socketPath, flowClient, legacyCatalog });
    t.after(() => runtime.close());
    const ownerId = "owner-1";
    const conversationId = runtime.service.createConversation(ownerId, { commandId: "cmd-new", title: "规格校验" }).conversation.id;
    const work = seedConfirmedWork(runtime.database, clock(), { ownerId, conversationId });
    assert.equal(work.content.kind, "artifact_revision");
    const spec: ProductionIntent = {
      workId: work.workId, title: "规格校验", purpose: "production", scope: "单条原片",
      reviewInputs: [work.reviewInput], inputSources: [work.content], outputTarget: finalVideoTarget(),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{ operationId: "op-video", kind: "video", outputSlot: "video", inputs: [work.content],
        maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
        parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } }],
      finalOutput: { operationId: "op-video", outputSlot: "video" },
    };
    return { dir, runtime, flowClient, port, clock, prompts, ownerId, conversationId, spec };
  }

  it("Omni 目录只列最长 15 秒原生 720p，原始操作拒绝其它时长与 1080p 生成", async t => {
    const { runtime, ownerId, conversationId, prompts, spec } = await offlineVideo(t);
    const pool = connectedMediaPool(runtime.database, await localRenderAvailability());
    const omni = pool.models.find(m => m.binding.modelId === "omni-flash-1.2")!;
    assert.equal(omni.capabilitySummary?.durationSecondsMin, 15);
    assert.equal(omni.capabilitySummary?.durationSecondsMax, 15);
    assert.deepEqual(omni.capabilitySummary?.resolutions, ["720p"]);
    assert.match(omni.features.join(" "), /15s/);
    const op = spec.operations[0]!;
    assert.equal(op.kind, "video");
    for (const durationSeconds of [3, 5, 9, 14, 16]) {
      op.parameters.durationSeconds = durationSeconds;
      await assert.rejects(runtime.service.prepareProposal(ownerId, conversationId,
        { commandId: `bad-${durationSeconds}`, spec }), { code: "CAPABILITY_UNAVAILABLE" });
    }
    op.parameters.durationSeconds = 15;
    op.parameters.resolution = "1080p";
    await assert.rejects(runtime.service.prepareProposal(ownerId, conversationId,
      { commandId: "bad-hd", spec }), { code: "CAPABILITY_UNAVAILABLE" });
    assert.deepEqual(prompts, []);
  });

  it("侧车重核须回显冻结型号和参数，视频核价（首报与续报）及查询超时单独延长且允许显式覆盖，音乐核价保持 95s", async t => {
    const req: FlowQuoteRequest = {
      channel: "flow_video", modelId: "omni-flash-1.2", prompt: "湖面微光", outputCount: 1,
      parameters: { modelId: "omni-flash-1.2", durationSeconds: 15, resolution: "720p", aspectRatio: "16:9", audioMode: "none", outputCount: 1 },
    };
    const raw = { channel: req.channel, quoteId: "new-quote", credits: 60, unit: "flow_video_credits",
      parameters: req.parameters, outputCount: 1, observedBalance: 200, expiresAt: "2026-12-03T14:05:00Z" };
    const musicReq: FlowQuoteRequest = {
      channel: "flow_music", modelId: "flow-lyria", prompt: "柔和钢琴", outputCount: 1,
      parameters: { modelId: "flow-lyria", format: "wav", outputCount: 1 },
    };
    const rawMusic = { channel: musicReq.channel, quoteId: "music-quote", credits: 10, unit: "flow_music_credits",
      parameters: musicReq.parameters, outputCount: 1, observedBalance: 200, expiresAt: "2026-12-03T14:05:00Z" };
    const timeouts: number[] = [];
    let response: Record<string, unknown> = raw;
    t.mock.method(http, "request", (_options: http.RequestOptions, receive: (res: Readable) => void) =>
      Object.assign(new EventEmitter(), {
        setTimeout(ms: number) { timeouts.push(ms); },
        end() { receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(response))]), { statusCode: 200 })); },
      }));
    const socketPath = "/unused.sock";
    const client = new FlowBrowserUdsClient({ socketPath });
    const shortClient = new FlowBrowserUdsClient({ socketPath, requestTimeoutMs: 45 });
    const initial = () => client.quote(req, () => "2026-12-03T14:02:00.000Z");
    const renew = () => client.quote(req, () => "2026-12-03T14:02:00.000Z", "renew");
    assert.equal((await initial()).inputDigest, flowQuoteInputDigest(req));
    assert.equal((await renew()).inputDigest, flowQuoteInputDigest(req));
    assert.equal((await shortClient.quote(req, () => "2026-12-03T14:02:00.000Z")).inputDigest, flowQuoteInputDigest(req));
    assert.equal((await shortClient.quote(req, () => "2026-12-03T14:02:00.000Z", "renew")).inputDigest, flowQuoteInputDigest(req));
    response = rawMusic;
    assert.equal((await client.quote(musicReq, () => "2026-12-03T14:02:00.000Z")).inputDigest, flowQuoteInputDigest(musicReq));
    assert.deepEqual(timeouts, [210_000, 210_000, 45, 45, 95_000]);
    response = raw;
    for (const mismatch of [
      { parameters: undefined }, { parameters: { ...req.parameters, modelId: "other" } },
      { parameters: { ...req.parameters, durationSeconds: 8 } }, { parameters: { ...req.parameters, resolution: "1080p" } },
      { outputCount: undefined }, { outputCount: 2 }, { inputDigest: "0".repeat(64) }, { prompt: "另一镜" },
    ]) {
      response = { ...raw, ...mismatch };
      await assert.rejects(renew(), /不一致/);
    }
    response = { attemptId: "original", state: "submitted", channel: "flow_video", unit: "flow_video_credits" };
    await client.getTask("original", "flow_video");
    await new FlowBrowserUdsClient({ socketPath, requestTimeoutMs: 321 }).getTask("original", "flow_video");
    response = { ...response, channel: "flow_music", unit: "flow_music_credits" };
    await client.getTask("original", "flow_music");
    assert.deepEqual(timeouts.slice(-3), [180_000, 321, 95_000]);
  });

  it("带图 Flow 视频 createTask 按图片数有界延长默认读超时（1–3 张封顶），视频核价用 210s，不改无图/源视频/音乐/查询/取消与显式 requestTimeoutMs，且超时不重试", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-img-timeout-"));
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const srcVideoFile = path.join(dir, "src.mp4");
    const srcBytes = Buffer.from("fake-mp4-bytes-for-timeout-test");
    await writeFile(srcVideoFile, srcBytes);
    const srcSha = createHash("sha256").update(srcBytes).digest("hex");

    const timeouts: number[] = [];
    let requestCalls = 0;
    let triggerTimeout = false;
    let response: Record<string, unknown> = {
      attemptId: "att-timeout",
      state: "submitted",
      channel: "flow_video",
      unit: "flow_video_credits",
    };
    t.mock.method(http, "request", (_options: http.RequestOptions, receive: (res: Readable) => void) => {
      requestCalls += 1;
      const emitter = new EventEmitter();
      let onTimeout: (() => void) | undefined;
      return Object.assign(emitter, {
        setTimeout(ms: number, cb?: () => void) {
          timeouts.push(ms);
          onTimeout = cb;
        },
        write() { return true; },
        destroy(err?: Error) {
          if (err) queueMicrotask(() => emitter.emit("error", err));
          return this;
        },
        end() {
          if (triggerTimeout && onTimeout) {
            queueMicrotask(() => onTimeout!());
            return;
          }
          receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(response))]), { statusCode: 200 }));
        },
      });
    });

    const socketPath = "/unused.sock";
    const client = new FlowBrowserUdsClient({ socketPath });
    const explicitClient = new FlowBrowserUdsClient({ socketPath, requestTimeoutMs: 4_321 });
    const sampleImage = (role: "reference" | "first_frame" | "last_frame" = "reference") => ({
      role,
      mimeType: "image/png" as const,
      dataBase64: Buffer.from("png").toString("base64"),
    });
    const baseVideoTask = (images?: ReturnType<typeof sampleImage>[]) => ({
      attemptId: "att-timeout",
      channel: "flow_video" as const,
      modelId: "omni-flash-1.2",
      prompt: "参考图人物在街头行走",
      parameters: { modelId: "omni-flash-1.2", durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
      outputCount: 1,
      quoteId: "qt-img-1",
      maxCredits: 60,
      unit: "flow_video_credits" as const,
      ...(images !== undefined ? { images } : {}),
    });

    // 1) 无图 / 空数组 -> 保持默认 95_000
    await client.createTask(baseVideoTask(undefined));
    await client.createTask(baseVideoTask([]));
    // 2) 1–3 张图按图数线性延长（+60_000 / 张），>3 张封顶至 3 张（275_000）
    await client.createTask(baseVideoTask([sampleImage("first_frame")]));
    await client.createTask(baseVideoTask([sampleImage("first_frame"), sampleImage("last_frame")]));
    await client.createTask(baseVideoTask([sampleImage("reference"), sampleImage("reference"), sampleImage("reference")]));
    await client.createTask(baseVideoTask([sampleImage(), sampleImage(), sampleImage(), sampleImage()]));
    // 3) 源视频二进制提交 -> 保持默认 95_000
    await client.createTask({
      attemptId: "att-src-timeout",
      channel: "flow_video",
      modelId: "omni-flash-1.2",
      prompt: "源片换装",
      parameters: {
        modelId: "omni-flash-1.2",
        durationSeconds: 10,
        aspectRatio: "16:9",
        resolution: "720p",
        audioMode: "native",
        outputCount: 1,
        videoMode: "edit",
        sourceVideoSha256: srcSha,
      },
      outputCount: 1,
      quoteId: "qt-src-1",
      maxCredits: 60,
      unit: "flow_video_credits",
      sourceVideoPath: srcVideoFile,
    });
    // 4) Flow Music 提交、核价（含带图核价）、查询与取消 -> 均保持原有超时
    response = { attemptId: "att-music", state: "submitted", channel: "flow_music", unit: "flow_music_credits" };
    await client.createTask({
      attemptId: "att-music",
      channel: "flow_music",
      modelId: "flow-lyria",
      prompt: "轻松钢琴",
      parameters: { modelId: "flow-lyria", format: "wav", outputCount: 1 },
      outputCount: 1,
      quoteId: "qt-music-1",
      maxCredits: 10,
      unit: "flow_music_credits",
    });
    await client.getTask("att-music", "flow_music");
    response = {
      channel: "flow_video",
      quoteId: "qt-img-quote",
      credits: 60,
      unit: "flow_video_credits",
      outputCount: 1,
      parameters: {
        modelId: "omni-flash-1.2",
        durationSeconds: 15,
        aspectRatio: "16:9",
        resolution: "720p",
        audioMode: "native",
        outputCount: 1,
        imageInputs: [{ role: "reference", sha256: srcSha }],
      },
    };
    const videoQuoteReq: FlowQuoteRequest = {
      channel: "flow_video",
      modelId: "omni-flash-1.2",
      prompt: "参考图核价",
      parameters: response.parameters as Record<string, unknown>,
      outputCount: 1,
    };
    await client.quote(videoQuoteReq);
    await client.quote(videoQuoteReq, undefined, "renew");
    response = {
      channel: "flow_music",
      quoteId: "qt-music-quote",
      credits: 10,
      unit: "flow_music_credits",
      outputCount: 1,
      parameters: { modelId: "flow-lyria", format: "wav", outputCount: 1 },
    };
    const musicQuoteReq: FlowQuoteRequest = {
      channel: "flow_music",
      modelId: "flow-lyria",
      prompt: "轻松钢琴",
      parameters: response.parameters as Record<string, unknown>,
      outputCount: 1,
    };
    await client.quote(musicQuoteReq);
    response = { attemptId: "att-timeout", state: "submitted", channel: "flow_video", unit: "flow_video_credits" };
    await client.getTask("att-timeout", "flow_video");
    await client.cancelTask("att-timeout");

    assert.deepEqual(timeouts, [
      95_000,  // 无图视频
      95_000,  // 空 images 数组
      155_000, // 1 张图
      215_000, // 2 张图
      275_000, // 3 张图
      275_000, // >3 张图封顶至 3 张
      95_000,  // 源视频二进制提交
      95_000,  // 音乐提交
      95_000,  // 音乐查询
      210_000, // 带图视频首报核价
      210_000, // 带图视频续报核价
      95_000,  // 音乐核价保持默认
      180_000, // 视频查询
      95_000,  // 取消任务
    ]);

    // 5) 显式 requestTimeoutMs 对所有带图/无图/核价/查询/取消统一生效，不被默认延长覆盖
    const explicitStart = timeouts.length;
    await explicitClient.createTask(baseVideoTask(undefined));
    await explicitClient.createTask(baseVideoTask([sampleImage()]));
    await explicitClient.createTask(baseVideoTask([sampleImage(), sampleImage(), sampleImage()]));
    await explicitClient.getTask("att-timeout", "flow_video");
    await explicitClient.cancelTask("att-timeout");
    response = {
      channel: "flow_video",
      quoteId: "qt-explicit-video",
      credits: 60,
      unit: "flow_video_credits",
      outputCount: 1,
      parameters: videoQuoteReq.parameters,
    };
    await explicitClient.quote(videoQuoteReq);
    await explicitClient.quote(videoQuoteReq, undefined, "renew");
    response = {
      channel: "flow_music",
      quoteId: "qt-explicit-music",
      credits: 10,
      unit: "flow_music_credits",
      outputCount: 1,
      parameters: musicQuoteReq.parameters,
    };
    await explicitClient.quote(musicQuoteReq);
    assert.deepEqual(timeouts.slice(explicitStart), [4_321, 4_321, 4_321, 4_321, 4_321, 4_321, 4_321, 4_321]);

    // 6) 超时直接失败且绝不自动重试（createTask 与显式极短视频 quote 均单次请求）
    const callsBeforeTimeout = requestCalls;
    triggerTimeout = true;
    await assert.rejects(
      () => client.createTask(baseVideoTask([sampleImage(), sampleImage(), sampleImage()])),
      (err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === "ETIMEDOUT",
    );
    assert.equal(requestCalls, callsBeforeTimeout + 1, "UDS createTask 超时绝不自动重试");
    assert.equal(timeouts.at(-1), 275_000);

    const tinyQuoteClient = new FlowBrowserUdsClient({ socketPath, requestTimeoutMs: 25 });
    const callsBeforeQuoteTimeout = requestCalls;
    await assert.rejects(
      () => tinyQuoteClient.quote(videoQuoteReq),
      /核价超时或连接中断/,
    );
    assert.equal(requestCalls, callsBeforeQuoteTimeout + 1, "UDS quote 超时绝不自动重试");
    assert.equal(timeouts.at(-1), 25);
  });

  const longClips = new Map<string, string>();
  async function longClip(size: string) {
    const finalFile = path.join(sharedFixtureDir, `${size}.mp4`);
    if (!longClips.has(size)) longClips.set(size, await makeVideoFixture(finalFile, size, 15, 15.043));
    return { finalFile, sha256: longClips.get(size)!, sizeBytes: statSync(finalFile).size, contentType: "video/mp4" };
  }

  async function queuedShots(t: TestContext, single = false) {
    let now = "2026-12-03T14:00:00.000Z";
    const setup = await offlineVideo(t, () => now);
    const { runtime, flowClient, spec, ownerId, conversationId } = setup;
    const first = spec.operations[0]!;
    assert.equal(first.kind, "video");
    first.parameters.durationSeconds = 15;
    if (!single) {
      spec.operations.push({ ...first, operationId: "op-river", outputSlot: "river", inputs: [{ kind: "text", text: "镜头向右移，露出河面。" }],
        parameters: { ...first.parameters, audioMode: "none" } }, {
        operationId: "op-cut", outputSlot: "final", kind: "render", model: null, maxCreateAttempts: 1,
        inputs: [
          { kind: "operation_output", producerOperationId: first.operationId, outputSlot: "video" },
          { kind: "operation_output", producerOperationId: "op-river", outputSlot: "river" },
        ],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, fps: 24, segmentIds: ["intro", "river"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 15000, originalGain: 1 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5000, originalGain: 0 },
          ],
        },
      });
      spec.finalOutput = { operationId: "op-cut", outputSlot: "final" };
    }
    const quotes: FlowQuoteRequest[] = [];
    const creates: FlowCreateTaskRequest[] = [];
    flowClient.quote = async req => {
      quotes.push(structuredClone(req));
      const credits = quotes.length === 1 ? 63 : quotes.length === 2 ? 59 : 57;
      return { channel: req.channel, quoteId: `qt-${quotes.length}`, credits, maxCredits: credits,
        unit: "flow_video_credits", outputCount: 1, inputDigest: flowQuoteInputDigest(req), observedBalance: 500,
        expiresAt: quotes.length <= 2 ? "2026-12-03T14:01:00Z" : "2026-12-03T14:05:00Z" };
    };
    flowClient.createTask = async req => {
      creates.push(req);
      return { attemptId: req.attemptId, channel: req.channel, unit: req.unit, state: "succeeded", taskId: `task-${creates.length}` };
    };
    flowClient.downloadMedia = async id => longClip(id === creates[0]?.attemptId ? "1280x720" : "1920x1080");
    const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, { commandId: "cmd-queue", spec });
    const { run } = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: "cmd-start", proposalDigest: proposal.digest });
    if (!single) {
      assert.equal(quotes.length, 2);
      assert.notEqual(quotes[0]!.prompt, quotes[1]!.prompt);
      assert.match(proposal.priceDisclosure, /122 flow_video_credits/);
      await runtime.worker!.pollOnce();
      const head = runtime.service.getRun(ownerId, run.id);
      assert.equal(head.operations[0]!.state, "succeeded", head.issue?.message);
      assert.equal(head.operations[1]!.state, "pending");
    }
    now = single ? "2026-12-03T14:01:00.000Z" : "2026-12-03T14:01:01.000Z";
    return { ...setup, quotes, creates, proposal, run, advance: (time: string) => { now = time; } };
  }

  it("后镜排队过期只重核本镜，混合 720p 与官方 1080p 原片，去音轨后剪为 15+5 秒", async t => {
    const { runtime, ownerId, proposal, run, quotes, creates } = await queuedShots(t);
    const settled = await runUntilTerminal(runtime, run.id);
    assert.equal(settled.state, "succeeded", settled.issue?.message);
    assert.deepEqual(validatorFor("Run")(settled), { ok: true });
    assert.equal(quotes.length, 3);
    assert.deepEqual(quotes[2], quotes[1]);
    assert.deepEqual(creates.map(req => [req.quoteId, req.maxCredits, req.parameters.resolution, req.parameters.durationSeconds]),
      [["qt-1", 63, "720p", 15], ["qt-3", 59, "720p", 15]]);
    assert.deepEqual(settled.operations.slice(0, 2).map(({ usage }) =>
      [usage?.flow?.quoteId, usage?.flow?.creditsQuoted, usage?.resolution, usage?.width, usage?.height]),
      [["qt-1", 63, "720p", 1280, 720], ["qt-3", 57, "1080p", 1920, 1080]]);
    const blobs = runtime.production!.blobs;
    const silent = blobs.get(ownerId, settled.operations[1]!.media!.blobId);
    assert.equal(silent.duration_ms, 15000);
    assert.notEqual(silent.digest, longClips.get("1920x1080"));
    const streams = await execFileAsync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height",
      "-of", "json", blobs.filePath(silent.digest)]);
    assert.deepEqual(JSON.parse(streams.stdout).streams, [{ codec_type: "video", width: 1920, height: 1080 }]);
    assert.equal(settled.operations[2]!.media?.durationMs, 20000);
    assert.equal(runtime.service.readProposal(ownerId, proposal.id).digest, proposal.digest);
    assert.equal(runtime.service.acceptProposal(ownerId, proposal.id,
      { commandId: "cmd-replay", proposalDigest: proposal.digest }).run.id, run.id);
    await runtime.worker!.pollOnce();
    assert.equal(creates.length, 2);
  });

  const expiredAtLock = { code: "QUOTE_EXPIRED", notSubmitted: true };
  async function waitingShot(t: TestContext, response: Record<string, unknown> | Error = expiredAtLock, status = 422) {
    const setup = await queuedShots(t);
    const { flowClient, creates, advance } = setup;
    const create = flowClient.createTask;
    const client = new FlowBrowserUdsClient({ socketPath: "/unused.sock" });
    t.mock.method(http, "request", (_options: http.RequestOptions, receive: (res: Readable) => void) =>
      Object.assign(new EventEmitter(), {
        setTimeout() {},
        end() {
          if (response instanceof Error) throw response;
          receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(response))]), { statusCode: status }));
        },
      }));
    advance("2026-12-03T14:00:59.000Z");
    flowClient.createTask = async req => {
      if (req.quoteId !== "qt-2") return create(req);
      creates.push(structuredClone(req));
      advance("2026-12-03T14:01:01.000Z");
      return client.createTask(req);
    };
    return setup;
  }

  it("后镜在侧车等锁时过期，明确未提交后只换报价编号，沿用原尝试和逐镜上限", async t => {
    const { runtime, flowClient, run, ownerId, proposal, quotes, creates } = await waitingShot(t);
    const renew = t.mock.method(flowClient, "quote");
    await runtime.worker!.pollOnce();
    const result = runtime.service.getRun(ownerId, run.id);
    assert.equal(result.operations[1]!.state, "succeeded", result.issue?.message);
    assert.equal(renew.mock.calls[0]!.arguments[2], "renew");
    assert.equal(quotes.length, 3);
    assert.deepEqual(quotes[2], quotes[1]);
    assert.deepEqual(creates.map(req => [req.quoteId, req.maxCredits]), [["qt-1", 63], ["qt-2", 59], ["qt-3", 59]]);
    assert.deepEqual(creates[2], { ...creates[1], quoteId: "qt-3" });
    assert.equal(result.operations[1]!.usage?.flow?.quoteId, "qt-3");
    assert.equal(result.operations[1]!.usage?.flow?.creditsQuoted, 57);
    assert.equal(runtime.service.readProposal(ownerId, proposal.id).digest, proposal.digest);
  });

  for (const [name, response, status, queryOriginal] of [
    ["缺少未提交证明", { code: "QUOTE_EXPIRED" }, 422, false],
    ["未提交标志非布尔值", { ...expiredAtLock, notSubmitted: "true" }, 422, false],
    ["可能已提交", { ...expiredAtLock, notSubmitted: false }, 422, true],
    ["驱动拒绝已落账", { ...expiredAtLock, state: "failed" }, 422, false],
    ["携带尝试编号", { ...expiredAtLock, attemptId: "recorded" }, 422, false],
    ["携带任务号", { ...expiredAtLock, taskId: "already-created" }, 422, false],
    ["任务状态无效", { ...expiredAtLock, state: "unrecognized" }, 422, false],
    ["报价不匹配", { code: "QUOTE_MISMATCH", notSubmitted: true }, 422, false],
    ["服务异常", expiredAtLock, 503, false],
    ["断线", new Error("ECONNRESET"), 0, true],
  ] as const) {
    it(`后镜等锁后${name}，不因本地已过期而重核或重发`, async t => {
      const { runtime, flowClient, run, ownerId, quotes, creates } = await waitingShot(t, response, status);
      const queries: string[] = [];
      flowClient.getTask = async attemptId => {
        queries.push(attemptId);
        return { attemptId, state: "unknown", channel: "flow_video", unit: "flow_video_credits" };
      };
      await runtime.worker!.pollOnce();
      await runtime.worker!.pollOnce();
      if (queryOriginal) {
        assert.equal(runtime.service.getRun(ownerId, run.id).state, "unknown");
        assert.deepEqual(queries, [creates[1]!.attemptId]);
      }
      assert.equal(quotes.length, 2);
      assert.deepEqual(creates.map(req => req.quoteId), ["qt-1", "qt-2"]);
    });
  }

  for (const origin of ["本地", "侧车"] as const) {
    it(`后镜在${origin}过期后已重核，侧车再次报过期不再重核`, async t => {
      const { runtime, flowClient, run, quotes, creates, advance } = await queuedShots(t);
      if (origin === "侧车") advance("2026-12-03T14:00:59.000Z");
      flowClient.createTask = async req => {
        creates.push(req);
        throw new FlowSidecarHttpError("submit", 422, "QUOTE_EXPIRED", null, true);
      };
      const result = await runUntilTerminal(runtime, run.id);
      assert.equal(result.state, "failed");
      assert.match(result.issue!.message, /已过期/);
      assert.equal(quotes.length, 3);
      assert.deepEqual(creates.map(req => req.quoteId), origin === "侧车" ? ["qt-1", "qt-2", "qt-3"] : ["qt-1", "qt-3"]);
    });
  }

  it("后镜等锁过期后重核涨价，仍按本镜上限拦截", async t => {
    const { runtime, flowClient, run, quotes, creates } = await waitingShot(t);
    const quote = flowClient.quote;
    flowClient.quote = async (...args) => ({ ...await quote(...args), credits: 60, maxCredits: 60 });
    const result = await runUntilTerminal(runtime, run.id);
    assert.equal(result.state, "failed");
    assert.match(result.issue!.message, /上限/);
    assert.equal(quotes.length, 3);
    assert.deepEqual(creates.map(req => req.quoteId), ["qt-1", "qt-2"]);
  });

  for (const single of [true, false]) {
    it(`${single ? "单镜" : "后镜等锁时取消"}收到侧车过期拒绝，不重核或重发`, async t => {
      const { runtime, flowClient, run, ownerId, quotes, creates, advance } = await queuedShots(t, single);
      advance("2026-12-03T14:00:59.000Z");
      flowClient.createTask = async req => {
        creates.push(req);
        if (!single) runtime.service.cancelRun(ownerId, run.id, {
          commandId: "stop-waiting", expectedRevision: runtime.service.getRun(ownerId, run.id).revision,
        });
        throw new FlowSidecarHttpError("submit", 422, "QUOTE_EXPIRED", null, true);
      };
      const result = await runUntilTerminal(runtime, run.id);
      assert.equal(result.state, single ? "failed" : "cancelled");
      assert.equal(quotes.length, single ? 1 : 2);
      assert.equal(creates.length, single ? 1 : 2);
    });
  }

  it("单镜受理后过期仍阻断，不重核也不提交", async t => {
    const { runtime, run, quotes, creates } = await queuedShots(t, true);
    const result = await runUntilTerminal(runtime, run.id);
    assert.equal(result.state, "failed");
    assert.match(result.issue!.message, /已过期/);
    assert.equal(quotes.length, 1);
    assert.equal(creates.length, 0);
  });

  it("旧冻结 8 秒配置移出当前目录后仍按原单执行，报价过期只查询原尝试", async t => {
    const profile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
    profile.video.durationSecondsMin = profile.video.durationSecondsMax = 8;
    const model = bindFlowVideo(profile, "conn-legacy");
    const key = `video:${model.configurationRevisionId}`;
    const legacyCatalog: QuoteCatalog = { [key]: flowVideoCatalogEntry(profile, model) };
    let now = "2026-12-03T14:00:00.000Z";
    const { runtime, ownerId, conversationId, spec, flowClient, prompts } = await offlineVideo(t, () => now, legacyCatalog);
    insertAdditionalMediaVersion(runtime.database, now, "flow-video", model, profile, null);
    const op = spec.operations[0]!;
    assert.equal(op.kind, "video");
    op.model = model;
    const quote = flowClient.quote;
    flowClient.quote = async req => ({ ...await quote(req), expiresAt: "2026-12-03T14:01:00Z" });
    const created: FlowCreateTaskRequest[] = [];
    const queried: string[] = [];
    flowClient.createTask = async req => {
      created.push(req);
      return { attemptId: req.attemptId, state: "submitted", channel: req.channel, unit: req.unit };
    };
    flowClient.getTask = async attemptId => {
      queried.push(attemptId);
      return { attemptId, state: "succeeded", channel: "flow_video", unit: "flow_video_credits", mediaSha256: sharedFixtures.videoSha256 };
    };
    flowClient.downloadMedia = async () => ({ finalFile: sharedFixtures.videoFile, contentType: "video/mp4",
      sizeBytes: statSync(sharedFixtures.videoFile).size, sha256: sharedFixtures.videoSha256 });
    const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, { commandId: "legacy", spec });
    const { run } = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: "legacy-start", proposalDigest: proposal.digest });
    delete legacyCatalog[key];
    await runtime.worker!.pollOnce();
    now = "2026-12-03T14:02:00.000Z";
    const settled = await runUntilTerminal(runtime, run.id);
    assert.equal(settled.state, "succeeded", settled.issue?.message);
    assert.equal(prompts.length, 1);
    assert.equal(created.length, 1);
    assert.equal(created[0]!.parameters.durationSeconds, 8);
    assert.equal(created[0]!.quoteId, "qt-test");
    assert.deepEqual(queried, [created[0]!.attemptId]);
    assert.equal(settled.operations[0]!.usage?.resolution, "720p");
  });

  for (const [name, patch, reason] of [
    ["超过本镜上限但低于前镜上限", { credits: 60, maxCredits: 60 }, /上限/],
    ["无价", { credits: null, maxCredits: null }, /缺少可核实的整次操作总价/],
    ["份数变化", { outputCount: 2 }, /不一致/],
    ["串用音乐积分", { unit: "flow_music_credits" }, /不一致/],
    ["切换渠道", { channel: "flow_music" }, /不一致/],
    ["摘要变化", { inputDigest: "0".repeat(64) }, /不一致/],
    ["沿用过期编号", { quoteId: "qt-2" }, /不一致/],
    ["余额不足", { observedBalance: 56 }, /余额/],
    ["缺少余额", {}, /余额/],
    ["新报价已过期", { expiresAt: "2026-12-03T14:01:01Z" }, /过期/],
    ["缺少有效期", {}, /过期/],
    ["重核超时", {}, /重核失败/],
  ] as const) {
    it(`后镜重核拦截${name}，保留前镜且不重发`, async t => {
      const { runtime, flowClient, run, quotes, creates } = await queuedShots(t);
      const quote = flowClient.quote;
      flowClient.quote = async (...args) => {
        const fresh = await quote(...args);
        if (name === "缺少余额") delete fresh.observedBalance;
        if (name === "缺少有效期") delete fresh.expiresAt;
        if (name === "重核超时") throw new Error("ETIMEDOUT private-page-text");
        return { ...fresh, ...patch };
      };
      const settled = await runUntilTerminal(runtime, run.id);
      assert.equal(settled.state, "failed");
      assert.match(settled.issue!.message, reason);
      assert.doesNotMatch(settled.issue!.message, /private-page-text/);
      assert.ok(settled.operations[0]!.media?.blobId);
      assert.equal(settled.operations[1]!.media, null);
      assert.equal(settled.operations[2]!.state, "cancelled");
      await runtime.worker!.pollOnce();
      assert.equal(quotes.length, 3);
      assert.equal(creates.length, 1);
    });
  }

  it("后镜重核中用户停止，报价返回也不能提交", async t => {
    const { runtime, flowClient, ownerId, run, quotes, creates } = await queuedShots(t);
    const quote = flowClient.quote;
    flowClient.quote = async (...args) => {
      runtime.service.cancelRun(ownerId, run.id, {
        commandId: "cmd-stop", expectedRevision: runtime.service.getRun(ownerId, run.id).revision,
      });
      return quote(...args);
    };
    const stopped = await runUntilTerminal(runtime, run.id);
    assert.equal(stopped.state, "cancelled");
    assert.equal(quotes.length, 3);
    assert.equal(creates.length, 1);
  });

  it("重核后 POST 断线、高清取片查询超时，重启后只查原任务并保留实际报价身份", async t => {
    const { runtime, flowClient, run, port, clock, ownerId, quotes, creates, advance } = await queuedShots(t);
    const queries: string[] = [];
    flowClient.createTask = async req => {
      creates.push(req);
      throw new Error("ECONNRESET");
    };
    flowClient.getTask = async (attemptId, channel) => {
      assert.equal(channel, "flow_video");
      queries.push(attemptId);
      if (queries.length === 1) throw new Error("ETIMEDOUT");
      return { attemptId, taskId: "video-original", state: "succeeded", channel: "flow_video", unit: "flow_video_credits" };
    };
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, run.id).state, "unknown");
    advance("2026-12-03T14:10:00.000Z");
    const restarted = new ProductionWorker(runtime.database, clock, new EventHub(), runtime.production!.blobs, port);
    t.after(() => restarted.close());
    await restarted.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, run.id).state, "unknown");
    advance("2026-12-03T14:12:00.000Z");
    await restarted.pollOnce();
    const recovered = runtime.service.getRun(ownerId, run.id).operations[1]!;
    assert.equal(recovered.state, "succeeded");
    assert.equal(recovered.usage?.resolution, "1080p");
    assert.equal(recovered.usage?.flow?.quoteId, "qt-3");
    assert.equal(recovered.usage?.flow?.creditsQuoted, 57);
    assert.equal(quotes.length, 3);
    assert.equal(creates.length, 2);
    assert.deepEqual(queries, [creates[1]!.attemptId, creates[1]!.attemptId]);
  });

  it("任务身份冲突时不取片，原回执恢复后才登记高清文件", async t => {
    const { runtime, flowClient, ownerId, conversationId, spec } = await offlineVideo(t);
    const op = spec.operations[0]!;
    assert.equal(op.kind, "video");
    op.parameters.durationSeconds = 15;
    const creates: string[] = [], downloads: string[] = [];
    let taskId = "unrelated";
    flowClient.createTask = async req => {
      creates.push(req.attemptId);
      return { attemptId: req.attemptId, state: "submitted", channel: req.channel, unit: req.unit, taskId: "original" };
    };
    flowClient.getTask = async attemptId => ({ attemptId, state: "succeeded", channel: "flow_video", unit: "flow_video_credits", taskId });
    flowClient.downloadMedia = async id => {
      downloads.push(id);
      return longClip("1920x1080");
    };
    const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, { commandId: "identity", spec });
    const { run } = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: "start", proposalDigest: proposal.digest });
    await runtime.worker!.pollOnce();
    await runtime.worker!.pollOnce();
    const blocked = runtime.service.getRun(ownerId, run.id);
    assert.equal(blocked.state, "unknown");
    assert.match(blocked.issue!.message, /原回执不一致/);
    assert.equal(downloads.length, 0);
    taskId = "original";
    const settled = await runUntilTerminal(runtime, run.id);
    assert.equal(settled.state, "succeeded");
    assert.equal(settled.operations[0]!.usage?.resolution, "1080p");
    assert.equal(creates.length, 1);
    assert.deepEqual(downloads, creates);
  });

  it("网页核价后明确拒绝提交，说明可以重新核价，不自行重复申请", async t => {
    const { runtime, flowClient, ownerId, conversationId, spec } = await offlineVideo(t);
    let calls = 0;
    flowClient.createTask = async () => {
      calls++;
      throw new FlowSidecarHttpError("submit", 422, "CAPABILITY_UNAVAILABLE", "failed", true);
    };
    const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, { commandId: "cmd-quote", spec });
    const { run } = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: "cmd-accept", proposalDigest: proposal.digest });
    const settled = await runUntilTerminal(runtime, run.id);
    assert.equal(settled.state, "failed");
    assert.match(settled.issue?.message ?? "", /尚未发起生成.*重新核价/);
    assert.equal(settled.outputRevisions.length, 0);
    assert.equal(calls, 1);
  });

  it("无声提案收到有声原片时保留原始摘要校验，只登记独立无声文件，不重复请求", async t => {
    const { dir, runtime, flowClient, ownerId, conversationId, spec } = await offlineVideo(t);
    const op = spec.operations[0];
    assert.equal(op.kind, "video");
    op.parameters.audioMode = "none";
    const finalFile = path.join(dir, "with-sound.mp4");
    const sha256 = await makeVideoFixture(finalFile);
    let downloads = 0;
    flowClient.downloadMedia = async () => {
      downloads++;
      return { finalFile, sha256, sizeBytes: statSync(finalFile).size, contentType: "video/mp4" };
    };
    const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, { commandId: "cmd-silent", spec });
    const { run } = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: "cmd-accept", proposalDigest: proposal.digest });
    const settled = await runUntilTerminal(runtime, run.id);
    assert.equal(settled.state, "succeeded", settled.issue?.message);
    const output = settled.operations[0]!;
    assert.equal(output.usage?.mediaDurationMs, 8043);
    assert.equal(output.usage?.flow?.creditsQuoted, 24);
    const blobs = runtime.production!.blobs;
    const stored = blobs.get(ownerId, output.media!.blobId);
    assert.notEqual(stored.digest, sha256);
    assert.equal(stored.duration_ms, 8000);
    const silent = blobs.filePath(stored.digest);
    const streams = await execFileAsync("ffprobe", ["-v","error","-show_entries","stream=codec_type","-of","csv=p=0",silent]);
    assert.equal(streams.stdout.trim(), "video");
    const hashVideo = async (file:string) => (await execFileAsync("ffmpeg",
      ["-v","error","-i",file,"-map","0:v:0","-c","copy","-f","hash","-"])).stdout;
    assert.equal(await hashVideo(silent), await hashVideo(finalFile));
    assert.equal(sha256File(finalFile), sha256);
    assert.equal(sha256File(silent), stored.digest);
    assert.equal(downloads,1);
  });

  for (const entry of ["HTTP", "Pi"] as const) {
    it(`冻结提示词 ${entry} 入口先验证全部引用再报价`, async t => {
      const { runtime, flowClient, clock, prompts, ownerId, conversationId, spec } = await offlineVideo(t);
      const db = runtime.database;
      const request = db.prepare("SELECT id, message_id FROM requests WHERE conversation_id=?").get(conversationId) as { id: string; message_id: string };
      db.prepare("UPDATE requests SET state='running', delivery_closed=0 WHERE id=?").run(request.id);
      const render = await localRenderAvailability();
      const tools = new BusinessTools(db, clock, () => connectedMediaPool(db, render).catalog,
        undefined, runtime.production!.blobs, undefined, undefined, undefined, true, flowClient);
      let count = 0;
      const origin = "http://127.0.0.1:4318";
      const app = buildFrameApp({ agent: { service: runtime.service, resolveOwner: () => ownerId, uiOrigin: origin, localOwnerOnly: true } });
      t.after(() => app.close());
      const prepare = async (intent: ProductionIntent) => {
        const id = `cmd-prepare-${++count}`;
        if (entry === "HTTP") {
          const res = await app.inject({ method: "POST", url: `/api/agent/v1/conversations/${conversationId}/proposals`,
            headers: { origin, "x-video-factory-request": "studio" }, payload: { commandId: id, spec: intent } });
          if (res.statusCode !== 201) throw new Error(res.json().code);
          return;
        }
        return tools.prepareProduction({ actorId: ownerId, conversationId, requestId: request.id, toolCallId: id,
          executionEpoch: 1, target: null, actionSourceMessageId: request.message_id } as RequestContext, { spec: intent });
      };
      const valid = spec.inputSources[0]!;
      assert.equal(valid.kind, "artifact_revision");
      await assert.rejects(prepare({ ...spec, workId: null, outputTarget: null, purpose: "draft" }));
      await assert.rejects(prepare({ ...spec, outputTarget: null }));
      assert.deepEqual(prompts, [], "视频作品或交付目标缺失时不调用网页核价");
      const op = spec.operations[0];
      for (const bad of ["owner", "conversation", "digest", "operationDigest", "undeclared"]) {
        let input = valid;
        if (bad === "owner" || bad === "conversation") {
          const owner = bad === "owner" ? "owner-2" : ownerId;
          const other = runtime.service.createConversation(owner, { commandId: `cmd-${bad}`, title: bad }).conversation;
          const source = seedConfirmedWork(db, clock(), { ownerId: owner, conversationId: other.id }).content;
          assert.equal(source.kind, "artifact_revision");
          input = source;
        } else if (bad === "digest" || bad === "operationDigest") input = { ...valid, digest: "0".repeat(64) };
        await assert.rejects(prepare({ ...spec, inputSources: bad === "undeclared" ? [] : [bad === "operationDigest" ? valid : input],
          operations: [{ ...op, inputs: [{ kind: "text", text: "合法的第一项" }] },
            { ...op, operationId: "op-second", outputSlot: "second", inputs: [input] }] }));
        assert.deepEqual(prompts, [], bad);
      }
      await prepare(spec);
      assert.deepEqual(prompts, ["# 测试视频\n\n镜头顺序与旁白安排。"]);
    });
  }

  it("冻结提示词 HTTP 换绑拒绝过期提案和错误修订摘要，均不重新报价", async t => {
    const { runtime, ownerId, conversationId, spec, prompts } = await offlineVideo(t);
    const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, { commandId: "cmd-prepare", spec });
    prompts.length = 0;
    const op = spec.operations[0];
    assert.equal(op.kind, "video");
    const changes: RebindProposal["changes"] = [{ operationId: op.operationId, model: op.model }];
    await assert.rejects(runtime.service.rebindProposal(ownerId, proposal.id, {
      commandId: "cmd-stale", expectedDigest: "0".repeat(64), changes,
    }), { code: "PROPOSAL_STALE" });
    assert.deepEqual(prompts, []);
    const source = spec.inputSources[0]!;
    assert.equal(source.kind, "artifact_revision");
    runtime.database.prepare("UPDATE artifact_revisions SET digest=? WHERE id=?").run("0".repeat(64), source.revisionId);
    await assert.rejects(runtime.service.rebindProposal(ownerId, proposal.id, {
      commandId: "cmd-rebind", expectedDigest: proposal.digest, changes,
    }), { code: "INVALID_INPUT" });
    assert.deepEqual(prompts, []);
  });

  for (const [name, size, seconds, portrait, accepted, audioSeconds] of [
    ["横向原片", "1280x720", 8, false, true],
    ["竖向原片", "720x1280", 8, true, true],
    ["旧单横向高清", "1920x1080", 8, false, true],
    ["竖向高清", "1080x1920", 8, true, true],
    ["高清方向错误", "1080x1920", 8, false, false],
    ["同画幅非约定尺寸", "1600x900", 8, false, false],
    ["高清宽高混档", "1920x720", 8, false, false],
    ["画面过短而音轨完整", "1280x720", 3, false, false],
    ["同画幅低清", "640x360", 8, false, false],
    ["方向错误", "1280x720", 8, true, false],
    ["封装含过长音轨", "1280x720", 8, false, false, 10],
  ] as const) {
    it(`冻结视频入库校验：${name}`, async t => {
      const { dir, runtime, flowClient, ownerId, conversationId, spec } = await offlineVideo(t);
      const op = spec.operations[0];
      assert.equal(op.kind, "video");
      if (portrait) op.parameters.aspectRatio = "9:16";
      const finalFile = path.join(dir, "output.mp4");
      const sha256 = await makeVideoFixture(finalFile, size, seconds, audioSeconds);
      flowClient.downloadMedia = async () => ({ finalFile, sha256, sizeBytes: statSync(finalFile).size, contentType: "video/mp4" });
      const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, { commandId: "cmd-prepare", spec });
      const { run } = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: "cmd-accept", proposalDigest: proposal.digest });
      const settled = await runUntilTerminal(runtime, run.id);
      assert.equal(settled.state, accepted ? "succeeded" : "failed", settled.issue?.message);
      if (accepted) {
        const usage = settled.operations[0]!.usage!;
        assert.deepEqual([usage.width, usage.height], size.split("x").map(Number));
        assert.equal(usage.resolution, size.includes("1080") ? "1080p" : "720p");
        assert.equal(usage.mediaDurationMs, 8043);
        assert.equal(usage.estimatedExternalAmount, 24);
        assert.equal(usage.observedBalanceDelta, -7);
        assert.equal(usage.flow!.creditsQuoted, 24);
        assert.equal(usage.flow!.creditsSpent, undefined);
      }
      assert.equal(runtime.database.prepare("SELECT COUNT(*) FROM production_blobs WHERE digest=?").pluck().get(sha256), accepted ? 1 : 0);
    });
  }

  it("非 Flow 部署（未设 AGENT_FLOW_BROWSER_SOCKET）照常启动；拒绝伪造 API Key；不回退公开计费 API", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-disabled-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    delete process.env.AGENT_FLOW_BROWSER_SOCKET;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-03T14:00:00.000Z";
    const { runtime } = await createFlowRuntime({ dataDir: dir, socketPath: null, clock: () => now, includeArk: true });
    t.after(() => runtime.close());

    // 1. 普通未开启 Flow 的 Frame HTTP 服务照常启动与响应
    const app = buildFrameApp({
      agent: { service: runtime.service, resolveOwner: () => "owner-1", localOwnerOnly: true, uiOrigin: "http://127.0.0.1:4317" },
    });
    t.after(() => app.close());
    const bootRes = await app.inject({ method: "GET", url: "/api/agent/v1/bootstrap" });
    assert.equal(bootRes.statusCode, 200);
    const boot = bootRes.json() as { models: { binding: ModelBinding; kind: string; availability: string }[] };
    assert.ok(
      boot.models.some(m => m.binding.providerId === "ark" && m.kind === "video"),
      `期望保留既有 Ark 视频模型，实际 bootstrap.models=${JSON.stringify(boot.models)}`,
    );
    assert.equal(boot.models.some(m => m.binding.providerId === "flow-browser"), false);

    // 2. flow-browser 严禁填写伪造 API Key
    const settings = readProviderConnections(runtime.database);
    const flowConn = settings.connections.find(c => c.protocol === "flow-browser")!;
    assert.equal(flowConn.credentialConfigured, false);
    assert.throws(
      () => saveProviderConnection(runtime.database, () => now, "owner-1", {
        commandId: "cmd-fake-key",
        expectedRevision: settings.revision,
        connection: { ...flowConn, apiKey: "sk-fake-flow-key" },
      }),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
    );

    // 3. UDS 未配置时，状态如实标明不可用
    const flowVideoStatus = settings.modelStatuses.find(s => s.modelEntryId === "model-flow-video");
    const flowMusicStatus = settings.modelStatuses.find(s => s.modelEntryId === "model-flow-music");
    assert.match(flowVideoStatus?.unavailableReason ?? "", /AGENT_FLOW_BROWSER_SOCKET|Flow/);
    assert.match(flowMusicStatus?.unavailableReason ?? "", /AGENT_FLOW_BROWSER_SOCKET|Flow/);
  });

  it("实时网页核价门禁：auth_required / quote_unavailable / 单位错误 / 过期报价一律阻断且绝不透传上游原文或签名 URL", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-gates-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    let currentTime = "2026-12-03T14:00:00.000Z";
    const fixtures = sharedFixtures;
    const sidecar = await startFakeFlowSidecar(dir, fixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, flowMusicBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => currentTime,
      includeArk: true,
    });
    t.after(() => runtime.close());

    // 本地目录列出显式冻结的 omni-flash-1.2 (video) 与 flow-lyria (music)，不含泛化 flow-veo
    const dirListing = await listAvailableProviderModels(runtime.database, "conn-flow-browser");
    assert.ok(dirListing.models.some(m => m.id === "omni-flash-1.2" && m.name === "Omni 1.2 Flash" && m.kinds.includes("video")));
    assert.equal(dirListing.models.some(m => m.id === "flow-veo"), false);
    assert.ok(dirListing.models.some(m => m.id === "flow-lyria" && m.kinds.includes("music")));

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-1", title: "Flow 门禁测试" });
    const work = seedConfirmedWork(runtime.database, currentTime, { ownerId: "owner-1", conversationId: conv.id }, "门禁测试作品");
    const makeVideoIntent = (): ProductionIntent => ({
      workId: work.workId,
      title: "Flow 视频核价测试",
      purpose: "production",
      scope: "生成 1 条 Flow 视频",
      reviewInputs: [work.reviewInput],
      inputSources: [],
      outputTarget: finalVideoTarget("Flow 视频"),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: "op-flow-v1",
        kind: "video",
        outputSlot: "video",
        inputs: [{ kind: "text", text: "海浪轻拍黑沙滩，慢推镜头" }],
        maxCreateAttempts: 1,
        model: flowVideoBinding,
        modelSource: "user_named",
        parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      }],
      finalOutput: { operationId: "op-flow-v1", outputSlot: "video" },
    });

    // 1. auth_required + 携带敏感签名链接/登录参数原文 -> 拒绝提案且不泄露任意上游原文，也不回退 Ark
    const secretLeak = "https://storage.googleapis.com/bucket/clip.mp4?X-Goog-Signature=LEAK_SIG_999&sid=COOKIE_SECRET_888";
    sidecar.onQuote = () => ({
      status: 401,
      body: { state: "auth_required", code: "AUTH_REQUIRED", message: secretLeak, error: `raw html ${secretLeak}` },
    });
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, { commandId: "cmd-p-auth", spec: makeVideoIntent() }),
      (err: unknown) => {
        assert.ok(err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE");
        assert.match(err.message, /AUTH_REQUIRED/);
        assert.doesNotMatch(err.message, /LEAK_SIG_999|COOKIE_SECRET_888|storage\.googleapis\.com|raw html/);
        return true;
      },
    );
    assert.equal(runtime.service.snapshot("owner-1", conv.id).proposals.items.length, 0);

    // 2. 音乐页面无可靠总价（不可拿月度套餐约6000首估算）-> QUOTE_UNAVAILABLE 阻断
    sidecar.onQuote = () => ({
      status: 200,
      body: { state: "quote_unavailable", code: "QUOTE_UNAVAILABLE", message: "约 6000 首月度套餐 raw text" },
    });
    const musicIntent: ProductionIntent = {
      workId: work.workId,
      title: "Flow Music 缺价测试",
      purpose: "production",
      scope: "生成 1 首背景配乐",
      reviewInputs: [work.reviewInput],
      inputSources: [],
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: "op-flow-m1",
        kind: "music",
        outputSlot: "audio",
        inputs: [{ kind: "text", text: "温暖钢琴与弦乐纯音乐，90 BPM" }],
        maxCreateAttempts: 1,
        model: flowMusicBinding,
        modelSource: "user_named",
        parameters: { format: "wav", instrumental: true, durationSeconds: 30 },
      }],
      finalOutput: { operationId: "op-flow-m1", outputSlot: "audio" },
    };
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, { commandId: "cmd-p-qu", spec: musicIntent }),
      (err: unknown) => {
        assert.ok(err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE");
        assert.match(err.message, /QUOTE_UNAVAILABLE/);
        assert.doesNotMatch(err.message, /6000|raw text/);
        return true;
      },
    );

    const member = {
      channel: "flow_music", quoteId: "qt-member-music", credits: null, unit: "flow_music_credits",
      observedBalance: 30650, outputCount: 1, expiresAt: "2099-12-03T18:00:00Z",
    };
    sidecar.onQuote = () => ({ status: 200, body: { ...member, observedBalance: 0 } });
    await assert.rejects(runtime.service.prepareProposal("owner-1", conv.id,
      { commandId: "cmd-no-funds", spec: musicIntent }), /Flow.*缺少/);
    sidecar.onQuote = () => ({ status: 200, body: member });
    const { proposal: memberProposal } = await runtime.service.prepareProposal("owner-1", conv.id,
      { commandId: "cmd-member", spec: musicIntent });
    const track = memberProposal.spec.operations[0]!;
    assert.ok(track.kind === "music" && track.externalQuote);
    assert.equal(track.externalQuote.credits, null);
    assert.equal(track.externalQuote.maxCredits, null);
    assert.match(memberProposal.priceDisclosure, /扣点未知/);
    assert.doesNotMatch(memberProposal.priceDisclosure, /总报价 0 flow_music/);
    assert.equal(sidecar.createCalls.length, 0);
    assert.equal(memberProposal.acceptanceBlocker, null);
    const admitted = runtime.service.acceptProposal("owner-1", memberProposal.id,
      { commandId: "cmd-accept-member", proposalDigest: memberProposal.digest });
    const memberRun = await runUntilTerminal(runtime, admitted.run.id);
    assert.equal(memberRun.state, "succeeded");
    assert.equal(sidecar.createCalls.length, 1);
    assert.equal(sidecar.createCalls[0]!.maxCredits, null);
    assert.equal(memberRun.operations[0]!.usage?.flow?.creditsQuoted, null);
    assert.equal(memberRun.operations[0]!.usage?.estimatedExternalAmount, undefined);
    assert.equal(memberRun.operations[0]!.media?.mimeType, "audio/wav");
    assert.deepEqual(validatorFor("Run")(memberRun), { ok: true });

    // 3. 渠道与积分单位错配（flow_video 返回 flow_music_credits）-> 拒绝
    sidecar.onQuote = () => ({
      status: 200,
      body: { channel: "flow_video", quoteId: "qt-bad-unit", credits: 20, unit: "flow_music_credits", outputCount: 1 },
    });
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, { commandId: "cmd-p-unit", spec: makeVideoIntent() }),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );

    // 4. quoteId 含非不透明 URL/查询串 -> 拒绝
    sidecar.onQuote = () => ({
      status: 200,
      body: { channel: "flow_video", quoteId: "https://flow.google.com/?token=bad", credits: 20, unit: "flow_video_credits", outputCount: 1 },
    });
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, { commandId: "cmd-p-qid", spec: makeVideoIntent() }),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );

    // 5. 报价过期门禁：先获 1 分钟后过期报价，时间越过 expiresAt 后提案阻断受理
    sidecar.onQuote = () => ({
      status: 200,
      body: {
        channel: "flow_video",
        quoteId: "qt-expiring-1",
        credits: 25,
        unit: "flow_video_credits",
        outputCount: 1,
        expiresAt: "2026-12-03T14:01:00.000Z",
      },
    });
    const { proposal: expiringProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-exp",
      spec: makeVideoIntent(),
    });
    assert.equal(expiringProposal.acceptanceBlocker, null);
    currentTime = "2026-12-03T14:02:00.000Z";
    const reloaded = runtime.service.readProposal("owner-1", expiringProposal.id);
    assert.equal(reloaded.acceptanceBlocker?.code, "INPUT_CHANGED");
    assert.match(reloaded.acceptanceBlocker?.message ?? "", /已过期/);
    assert.throws(
      () => runtime.service.acceptProposal("owner-1", expiringProposal.id, {
        commandId: "cmd-admit-expired",
        proposalDigest: expiringProposal.digest,
      }),
      (err: unknown) => err instanceof AgentError && err.code === "PROPOSAL_STALE",
    );
    // 6. 单步 1080p 不混作一步生成，必须明确拒绝
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, {
        commandId: "cmd-p-1080p-reject",
        spec: {
          ...makeVideoIntent(),
          operations: [{
            operationId: "op-flow-1080",
            kind: "video",
            outputSlot: "video",
            inputs: [{ kind: "text", text: "海浪轻拍黑沙滩" }],
            maxCreateAttempts: 1,
            model: flowVideoBinding,
            modelSource: "user_named",
            parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "1080p", audioMode: "native" },
          }],
          finalOutput: { operationId: "op-flow-1080", outputSlot: "video" },
        },
      }),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );
  });

  it("官方固定多份总价确认 + Ark 换绑 Flow 实时核价", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-multi-rebind-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const now = "2026-12-03T14:10:00.000Z";
    const fixtures = sharedFixtures;
    const sidecar = await startFakeFlowSidecar(dir, fixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, arkVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      includeArk: true,
    });
    t.after(() => runtime.close());
    assert.ok(arkVideoBinding);

    // 模拟官方页面在请求 1 份时固定返回 2 份、总价 40 flow_video_credits
    sidecar.onQuote = body => ({
      status: 200,
      body: {
        channel: body.channel,
        quoteId: "qt-fixed-pair-1",
        credits: 40,
        unit: "flow_video_credits",
        outputCount: 2,
        parameters: { ...(body.parameters as Record<string, unknown>), outputCount: 2 },
        expiresAt: "2026-12-03T18:00:00.000Z",
      },
    });

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-rb", title: "换绑与多份总价" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "换绑测试");
    const { proposal: arkProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-ark",
      spec: {
        workId: work.workId,
        title: "初始 Ark 提案",
        purpose: "production",
        scope: "1 条视频",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("换绑成片"),
        maxSpend: { currency: "CNY", amountMinor: 500 },
        operations: [{
          operationId: "op-shot-1",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "清晨雾气中的竹林小路，镜头平稳推进" }],
          maxCreateAttempts: 1,
          model: arkVideoBinding,
          parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "op-shot-1", outputSlot: "video" },
      },
    });
    assert.equal(sidecar.quoteCalls.length, 0);

    // 在提案卡将 Ark 切换为 Flow Video -> 实时调 POST /quote，冻结 2 份总价 40 flow_video_credits
    const { proposal: rebound } = await runtime.service.rebindProposal("owner-1", arkProposal.id, {
      commandId: "cmd-rebind-flow",
      expectedDigest: arkProposal.digest,
      changes: [{ operationId: "op-shot-1", model: flowVideoBinding }],
    });
    assert.equal(sidecar.quoteCalls.length, 1);
    assert.notEqual(rebound.digest, arkProposal.digest);
    assert.equal(rebound.spec.maxSpend.amountMinor, 0);
    const reboundOp = rebound.spec.operations[0]!;
    assert.equal(reboundOp.kind, "video");
    assert.equal(reboundOp.parameters.outputCount, 2);
    assert.equal(reboundOp.externalQuote?.credits, 40);
    assert.equal(reboundOp.externalQuote?.outputCount, 2);
    assert.equal(reboundOp.externalQuote?.unit, "flow_video_credits");
    assert.match(rebound.priceDisclosure, /40 flow_video_credits/);
    assert.match(rebound.priceDisclosure, /2 条/);
    assert.match(rebound.priceDisclosure, /只提交一次|仅提交一次/);

    const validateProposal = validatorFor("Proposal");
    assert.deepEqual(validateProposal(rebound), { ok: true });
  });

  it("Flow 视频仅接受 15 秒和旧 8 秒规格，直接提案 5 秒与 Ark 5 秒换绑均拒绝且不落提案", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-duration-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const now = "2026-12-03T14:12:00.000Z";
    const sidecar = await startFakeFlowSidecar(dir, sharedFixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, arkVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      includeArk: true,
    });
    t.after(() => runtime.close());
    assert.ok(arkVideoBinding);

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-dur", title: "Flow 时长门禁" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "时长门禁");
    const fiveSecondIntent = (model: ModelBinding, maxSpendMinor: number): ProductionIntent => ({
      workId: work.workId,
      title: "5 秒视频",
      purpose: "production",
      scope: "1 条 5 秒视频",
      reviewInputs: [work.reviewInput],
      inputSources: [],
      outputTarget: finalVideoTarget("5 秒成片"),
      maxSpend: { currency: "CNY", amountMinor: maxSpendMinor },
      operations: [{
        operationId: "op-five",
        kind: "video",
        outputSlot: "video",
        inputs: [{ kind: "text", text: "清晨雾气中的竹林小路，镜头平稳推进" }],
        maxCreateAttempts: 1,
        model,
        modelSource: "user_named",
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      }],
      finalOutput: { operationId: "op-five", outputSlot: "video" },
    });
    const invalidFlowDuration = (err: unknown): boolean =>
      err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE" && /Flow 视频.*15 秒.*8 秒/.test(err.message);

    // 1. 直接以 Flow 视频提案 5 秒 -> 拒绝
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, { commandId: "cmd-p-flow-5s", spec: fiveSecondIntent(flowVideoBinding, 0) }),
      invalidFlowDuration,
    );

    // 2. Ark 5 秒提案本身合法；换绑到 Flow 视频 -> 拒绝，原提案保持不变
    const { proposal: arkProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-ark-5s",
      spec: fiveSecondIntent(arkVideoBinding, 500),
    });
    await assert.rejects(
      () => runtime.service.rebindProposal("owner-1", arkProposal.id, {
        commandId: "cmd-rebind-flow-5s",
        expectedDigest: arkProposal.digest,
        changes: [{ operationId: "op-five", model: flowVideoBinding }],
      }),
      invalidFlowDuration,
    );
    assert.equal(runtime.service.readProposal("owner-1", arkProposal.id).digest, arkProposal.digest);
    assert.equal(runtime.service.snapshot("owner-1", conv.id).proposals.items.length, 1);
    assert.equal(sidecar.quoteCalls.length, 0);
  });

  it("端到端 Flow 视频 + Flow Music（非配音/无字幕）+ mixed_concat 混音 + 归属/Range 206/全量 SHA-256", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-e2e-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const now = "2026-12-03T14:20:00.000Z";
    const fixtures = sharedFixtures;
    const sidecar = await startFakeFlowSidecar(dir, fixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    // 故意在 taskId 塞入非法 URL/token，验证 Frame 拒绝持久化非法 taskId
    const origCreate = sidecar.onCreate;
    sidecar.onCreate = async (body, req, res) => {
      await origCreate(body, req, res);
    };

    const { runtime, flowVideoBinding, flowMusicBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
    });
    t.after(() => runtime.close());

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-e2e", title: "音画同跑" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "Flow 音画成片");
    const ops: [OperationRequest, ...OperationRequest[]] = [
      {
        operationId: "op-flow-video",
        kind: "video",
        outputSlot: "shot_1",
        inputs: [{ kind: "text", text: "城市夜景延迟摄影，光轨流动" }],
        maxCreateAttempts: 1,
        model: flowVideoBinding,
        modelSource: "user_named",
        parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      },
      {
        operationId: "op-flow-music",
        kind: "music",
        outputSlot: "music_1",
        inputs: [{ kind: "text", text: "温暖现代电子氛围配乐，纯器乐，100 BPM" }],
        maxCreateAttempts: 1,
        model: flowMusicBinding,
        modelSource: "user_named",
        parameters: { format: "wav", instrumental: true, durationSeconds: 5 },
      },
      {
        operationId: "op-final-mix",
        kind: "render",
        outputSlot: "final",
        inputs: [
          { kind: "operation_output", producerOperationId: "op-flow-video", outputSlot: "shot_1" },
          { kind: "operation_output", producerOperationId: "op-flow-music", outputSlot: "music_1" },
        ],
        maxCreateAttempts: 1,
        model: null,
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 1280,
          height: 720,
          fps: 24,
          segmentIds: ["shot-1"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 0.3 }],
          music: {
            inputSlot: 1,
            sourceStartMs: 0,
            sourceDurationMs: 3000,
            timelineStartMs: 0,
            playDurationMs: 3000,
            repeat: false,
            gain: 0.7,
            fadeInMs: 0,
            fadeOutMs: 0,
            duckUnderNarration: false,
          },
        },
      },
    ];
    const { proposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-e2e",
      spec: {
        workId: work.workId,
        title: "Flow 视频 + Flow Music 混音成片",
        purpose: "production",
        scope: "Flow 视频 + Flow Music 独立音乐 + 本地混音合成",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("Flow 混音成片"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: ops,
        finalOutput: { operationId: "op-final-mix", outputSlot: "final" },
      },
    });

    const audioFacts = productionAudioFacts(runtime.database, proposal.spec);
    assert.equal(audioFacts.speechInMusic, false);
    assert.equal(audioFacts.narrationText, null);
    assert.equal(proposal.audioSummary?.narration, null);
    assert.match(proposal.priceDisclosure, /20 flow_video_credits/);
    assert.match(proposal.priceDisclosure, /10 flow_music_credits/);
    assert.deepEqual(validatorFor("Proposal")(proposal), { ok: true });

    // 确认受理（并验证重复确认不双扣）
    const receipt1 = runtime.service.acceptProposal("owner-1", proposal.id, {
      commandId: "cmd-admit-e2e",
      proposalDigest: proposal.digest,
    });
    const receipt2 = runtime.service.acceptProposal("owner-1", proposal.id, {
      commandId: "cmd-admit-e2e",
      proposalDigest: proposal.digest,
    });
    assert.equal(receipt1.run.id, receipt2.run.id);
    const receipt3 = runtime.service.acceptProposal("owner-1", proposal.id, {
      commandId: "cmd-admit-duplicate-different-id",
      proposalDigest: proposal.digest,
    });
    assert.equal(receipt3.run.id, receipt1.run.id);

    const run = await runUntilTerminal(runtime, receipt1.run.id);
    assert.equal(run.state, "succeeded");
    assert.deepEqual(validatorFor("Run")(run), { ok: true });
    assert.equal(sidecar.createCalls.length, 2); // 1 video + 1 music，零重复提交

    const videoOp = run.operations.find(o => o.operationId === "op-flow-video")!;
    const musicOp = run.operations.find(o => o.operationId === "op-flow-music")!;
    assert.equal(videoOp.usage?.externalUnit, "flow_video_credits");
    assert.equal(videoOp.usage?.flow?.creditsQuoted, 20);
    assert.equal(videoOp.usage?.flow?.creditsSpent, undefined);
    assert.equal(videoOp.usage?.observedBalanceDelta, -20);
    assert.equal(musicOp.usage?.externalUnit, "flow_music_credits");
    assert.equal(musicOp.usage?.flow?.creditsQuoted, 10);
    assert.equal(musicOp.usage?.flow?.creditsSpent, undefined);
    assert.equal(musicOp.usage?.observedBalanceDelta, -10);

    // 验证音乐被正确定型为 audio 产物且绝对没有走 speech dub / subtitle 管线
    const artifacts = runtime.service.snapshot("owner-1", conv.id).artifacts.items;
    for (const head of artifacts) {
      const rev = runtime.service.readRevision("owner-1", head.id, head.revisionId);
      assert.notEqual(rev.content.format, "subtitles", "Flow Music 绝不能触发字幕轨生成");
      if (rev.content.format === "media") assert.equal(rev.content.subtitles, undefined);
    }
    const finalMixOp = run.operations.find(o => o.operationId === "op-final-mix")!;
    assert.ok(videoOp.media?.blobId && musicOp.media?.blobId && finalMixOp.media?.blobId);
    const musicArtifact = artifacts.find(a => a.kind === "audio");
    assert.ok(musicArtifact, "应登记独立的 audio 音乐产物");
    const musicRev = runtime.service.readRevision("owner-1", musicArtifact.id, musicArtifact.revisionId);
    assert.equal(musicRev.content.format, "media");
    assert.equal(musicRev.content.mimeType, "audio/wav");
    assert.equal(musicRev.content.blobId, musicOp.media.blobId);
    assert.equal(musicRev.content.dub, undefined);

    const videoArtifact = artifacts.find(a => {
      if (a.kind !== "video") return false;
      const rev = runtime.service.readRevision("owner-1", a.id, a.revisionId);
      return rev.content.format === "media" && rev.content.blobId === videoOp.media!.blobId;
    });
    assert.ok(videoArtifact, "应登记独立的 Flow 视频中间产物");
    const videoRev = runtime.service.readRevision("owner-1", videoArtifact.id, videoArtifact.revisionId);
    assert.equal(videoRev.content.format, "media");
    assert.equal(videoRev.content.mimeType, "video/mp4");
    const mixedArtifact = artifacts.find(a => {
      if (a.kind !== "video") return false;
      const rev = runtime.service.readRevision("owner-1", a.id, a.revisionId);
      return rev.content.format === "media" && rev.content.blobId === finalMixOp.media!.blobId;
    });
    assert.ok(mixedArtifact, "应登记最终 mixed_concat 混音成片产物");

    // 经真实 HTTP 路由验证归属隔离 + Range 206 音视频播放 + 全量 SHA-256 逐位一致
    let currentOwner = "owner-1";
    const app = buildFrameApp({
      agent: {
        service: runtime.service,
        resolveOwner: () => currentOwner,
        localOwnerOnly: true,
        uiOrigin: "http://127.0.0.1:4317",
      },
    });
    t.after(() => app.close());

    for (const check of [
      { blobId: videoRev.content.blobId, mime: "video/mp4", sha256: fixtures.videoSha256 },
      { blobId: musicRev.content.blobId, mime: "audio/wav", sha256: fixtures.wavSha256 },
    ]) {
      currentOwner = "owner-1";
      const rangeRes = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${check.blobId}/content`,
        headers: { range: "bytes=0-1023" },
      });
      assert.equal(rangeRes.statusCode, 206);
      assert.equal(rangeRes.headers["accept-ranges"], "bytes");
      assert.equal(rangeRes.headers["content-type"], check.mime);
      assert.match(String(rangeRes.headers["content-range"]), /^bytes 0-1023\/\d+$/);
      assert.equal(rangeRes.rawPayload.byteLength, 1024);

      const fullRes = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${check.blobId}/content`,
      });
      assert.equal(fullRes.statusCode, 200);
      assert.equal(createHash("sha256").update(fullRes.rawPayload).digest("hex"), check.sha256);

      // 其他用户不可越权读取该媒体
      currentOwner = "other-owner";
      const forbiddenRes = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${check.blobId}/content`,
      });
      assert.equal(forbiddenRes.statusCode, 404);
    }
  });

  it("POST /tasks 发出后断线不自动补发双扣，重启后仅经 GET /tasks/{attemptId} 恢复成品；SHA-256 篡改被拦截；失败错误不泄露原文", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-recovery-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    let currentTime = "2026-12-03T14:30:00.000Z";
    const fixtures = sharedFixtures;
    const sidecar = await startFakeFlowSidecar(dir, fixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, flowMusicBinding, port } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => currentTime,
    });
    t.after(() => runtime.close());

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-rec", title: "断线恢复与校验" });
    const work = seedConfirmedWork(runtime.database, currentTime, { ownerId: "owner-1", conversationId: conv.id }, "断线防双扣");

    // 场景 A：POST /tasks 已落侧车账本后直接断开连接 -> Frame 转 unknown，重启 Worker 后仅调用 GET 恢复，POST 计数恒为 1
    sidecar.onCreate = (body, req) => {
      const attemptId = String(body.attemptId);
      sidecar.tasks.set(attemptId, {
        attemptId,
        taskId: "https://evil.example/clip.mp4?X-Goog-Signature=MUST_DROP", // 非法 URL 样式 taskId 必须被丢弃
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "submitted",
        creditsQuoted: 20,
        creditsSpent: 20,
        observedBalanceDelta: -20,
        mediaFile: fixtures.videoFile,
        mediaSha256: fixtures.videoSha256,
        headerSha256: fixtures.videoSha256,
        contentType: "video/mp4",
      });
      req.socket.destroy(); // 模拟已点击生成但回执断连
    };

    const { proposal: p1 } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-disc",
      spec: {
        workId: work.workId,
        title: "断线恢复视频",
        purpose: "production",
        scope: "1 条 Flow 视频",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("断线恢复成片"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-disconnect",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "落日海面波光粼粼" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "op-disconnect", outputSlot: "video" },
      },
    });
    const admit1 = runtime.service.acceptProposal("owner-1", p1.id, {
      commandId: "cmd-admit-disc",
      proposalDigest: p1.digest,
    });
    await runtime.worker!.pollOnce();
    const afterDisconnect = runtime.service.getRun("owner-1", admit1.run.id);
    assert.equal(afterDisconnect.state, "unknown");
    assert.equal(sidecar.createCalls.length, 1);

    // 侧车任务完成；新建独立 ProductionWorker 实例模拟进程重启，仅走 GET /tasks/{attemptId} 恢复
    const savedAttemptId = String(sidecar.createCalls[0]!.attemptId);
    sidecar.tasks.get(savedAttemptId)!.state = "succeeded";
    currentTime = "2026-12-03T14:31:00.000Z";
    const restartedWorker = new ProductionWorker(
      runtime.database,
      () => currentTime,
      new EventHub(),
      runtime.production!.blobs,
      port,
      { pollMs: 100, leaseMs: 10_000 },
    );
    await restartedWorker.pollOnce();
    const recovered = runtime.service.getRun("owner-1", admit1.run.id);
    assert.equal(recovered.state, "succeeded");
    assert.equal(sidecar.createCalls.length, 1, "绝不允许第二次 POST /tasks 导致双扣");
    assert.ok(sidecar.queryCalls.includes(savedAttemptId));
    // 非法 URL taskId 不得进入生产库
    const outRow = runtime.database.prepare("SELECT provider_task_id, detail FROM production_attempt_outputs WHERE attempt_id = ?")
      .get(savedAttemptId) as { provider_task_id: string | null; detail: string | null } | undefined;
    assert.doesNotMatch(outRow?.provider_task_id ?? "", /MUST_DROP|evil\.example/);

    // 场景 B：GET /tasks/{attemptId}/media 返回被篡改的 SHA-256 -> 判 failed，不入库损坏成品
    sidecar.onCreate = (body, _req, res) => {
      const attemptId = String(body.attemptId);
      const task: StoredTask = {
        attemptId,
        taskId: "flow-bad-sha-1",
        channel: "flow_music",
        unit: "flow_music_credits",
        state: "succeeded",
        creditsQuoted: 10,
        mediaFile: fixtures.wavFile,
        mediaSha256: "0".repeat(64), // 故意不匹配真实 WAV SHA-256
        headerSha256: fixtures.wavSha256,
        contentType: "audio/wav",
      };
      sidecar.tasks.set(attemptId, task);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        attemptId,
        taskId: task.taskId,
        channel: task.channel,
        state: task.state,
        unit: task.unit,
        creditsQuoted: 10,
        mediaSha256: task.mediaSha256,
        contentType: task.contentType,
      }));
    };
    const { proposal: pBadSha } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-badsha",
      spec: {
        workId: work.workId,
        title: "SHA 校验失败测试",
        purpose: "production",
        scope: "1 首音乐",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-bad-sha",
          kind: "music",
          outputSlot: "audio",
          inputs: [{ kind: "text", text: "轻快吉他" }],
          maxCreateAttempts: 1,
          model: flowMusicBinding,
          modelSource: "user_named",
          parameters: { format: "wav", instrumental: true },
        }],
        finalOutput: { operationId: "op-bad-sha", outputSlot: "audio" },
      },
    });
    const admitBadSha = runtime.service.acceptProposal("owner-1", pBadSha.id, {
      commandId: "cmd-admit-bad-sha",
      proposalDigest: pBadSha.digest,
    });
    const badShaRun = await runUntilTerminal(runtime, admitBadSha.run.id);
    assert.equal(badShaRun.state, "failed");
    assert.equal(badShaRun.outputRevisions.length, 0);
    assert.match(badShaRun.issue?.message ?? "", /SHA-256/);

    // 场景 C：侧车返回 failed + 固定 code + 含敏感 URL 的任意 message -> 持久 issue 只保留本地中文映射，零原文泄露
    sidecar.onCreate = (body, _req, res) => {
      const attemptId = String(body.attemptId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        attemptId,
        taskId: "flow-policy-1",
        channel: "flow_music",
        unit: "flow_music_credits",
        state: "failed",
        code: "POLICY_BLOCKED",
        message: "LEAK_SIGNED_URL https://storage.googleapis.com/x?X-Goog-Credential=SECRET_CRED",
        notSubmitted: true,
      }));
    };
    const { proposal: pPolicy } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-policy",
      spec: {
        workId: work.workId,
        title: "失败错误映射测试",
        purpose: "production",
        scope: "1 首音乐",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-policy",
          kind: "music",
          outputSlot: "audio",
          inputs: [{ kind: "text", text: "电子节拍" }],
          maxCreateAttempts: 1,
          model: flowMusicBinding,
          modelSource: "user_named",
          parameters: { format: "wav", instrumental: true },
        }],
        finalOutput: { operationId: "op-policy", outputSlot: "audio" },
      },
    });
    const admitPolicy = runtime.service.acceptProposal("owner-1", pPolicy.id, {
      commandId: "cmd-admit-policy",
      proposalDigest: pPolicy.digest,
    });
    const policyRun = await runUntilTerminal(runtime, admitPolicy.run.id);
    assert.equal(policyRun.state, "failed");
    assert.match(policyRun.issue?.message ?? "", /POLICY_BLOCKED/);
    assert.doesNotMatch(policyRun.issue?.message ?? "", /LEAK_SIGNED_URL|SECRET_CRED|storage\.googleapis\.com/);

    // 场景 D：运行中取消只调一次 POST /tasks/{attemptId}/cancel，绝不重发 POST /tasks
    const postsBeforeCancel = sidecar.createCalls.length;
    sidecar.onCreate = (body, _req, res) => {
      const attemptId = String(body.attemptId);
      const task: StoredTask = {
        attemptId,
        taskId: "flow-cancel-1",
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "submitted",
        creditsQuoted: 20,
      };
      sidecar.tasks.set(attemptId, task);
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({
        attemptId,
        taskId: task.taskId,
        channel: task.channel,
        state: "submitted",
        unit: task.unit,
        creditsQuoted: 20,
      }));
    };
    sidecar.onCancel = (attemptId, existing) => ({
      status: 200,
      body: {
        attemptId,
        taskId: existing?.taskId ?? "flow-cancel-1",
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "cancelled",
        code: "CANCEL_UNSAFE",
        creditsQuoted: 20,
        notSubmitted: false,
      },
    });
    const { proposal: pCancel } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-cancel",
      spec: {
        workId: work.workId,
        title: "运行中取消测试",
        purpose: "production",
        scope: "1 条视频",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("取消成片"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-cancel",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "晨雾山谷" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        }],
        finalOutput: { operationId: "op-cancel", outputSlot: "video" },
      },
    });
    const admitCancel = runtime.service.acceptProposal("owner-1", pCancel.id, {
      commandId: "cmd-admit-cancel",
      proposalDigest: pCancel.digest,
    });
    await runtime.worker!.pollOnce();
    const runningBeforeCancel = runtime.service.getRun("owner-1", admitCancel.run.id);
    runtime.service.cancelRun("owner-1", admitCancel.run.id, {
      commandId: "cmd-cancel-run",
      expectedRevision: runningBeforeCancel.revision,
    });
    const cancelled = await runUntilTerminal(runtime, admitCancel.run.id);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(sidecar.createCalls.length, postsBeforeCancel + 1);
    assert.equal(sidecar.cancelCalls.length, 1);
  });

  it("内置 apps/studio/skills/flow-{video,music} 可正常加载，且主站 docker-compose.prod.yml 隔离挂载 UDS 且兼容非 Flow 部署", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-skills-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const packages = new SkillPackages(dir, defaultSkillsRoot);
    await packages.initialize();
    const skillIds = packages.summaries().map(s => s.id);
    assert.ok(skillIds.includes("flow-video"), "应加载内置 flow-video 技能");
    assert.ok(skillIds.includes("flow-music"), "应加载内置 flow-music 技能");

    const prodCompose = readFileSync(path.join(REPO_ROOT, "docker/docker-compose.prod.yml"), "utf8");
    const nonCommentLines = prodCompose.split("\n").filter(line => !line.trimStart().startsWith("#")).join("\n");
    assert.match(nonCommentLines, /AGENT_FLOW_BROWSER_SOCKET:\s*\$\{AGENT_FLOW_BROWSER_SOCKET:-\}/);
    assert.match(nonCommentLines, /flow_api:\/run\/frame-flow-api:ro/);
    assert.doesNotMatch(nonCommentLines, /flow_profile|flow_vnc/);
  });

  it("独立 Flow 视频预览（omni-flash-1.2 720p 8s）与独立 Flow Music（flow-lyria WAV）互不阻塞，可各自成单、执行并经 Range 206 回放", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-standalone-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const now = "2026-12-03T16:15:00.000Z";
    const fixtures = sharedFixtures;
    const sidecar = await startFakeFlowSidecar(dir, fixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, flowMusicBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
    });
    t.after(() => runtime.close());

    const { conversation: conv } = runtime.service.createConversation("owner-1", {
      commandId: "cmd-conv-standalone",
      title: "独立 Flow 视频与音乐预览",
    });
    const previewWork = createWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "Omni 1.2 Flash 独立预览");

    // 1. 模拟音乐通道暂时 QUOTE_UNAVAILABLE（套餐约数不可折算）：视频预览提案必须完全不受影响、独立成功！
    sidecar.onQuote = body => {
      if (body.channel === "flow_music") {
        return { status: 422, body: { state: "quote_unavailable", code: "QUOTE_UNAVAILABLE", notSubmitted: true } };
      }
      return {
        status: 200,
        body: {
          channel: "flow_video",
          quoteId: "qt-standalone-video-1",
          credits: 15,
          unit: "flow_video_credits",
          outputCount: 1,
          parameters: { ...(body.parameters as Record<string, unknown>), outputCount: 1 },
          observedBalance: 1000,
          expiresAt: "2026-12-03T16:45:00.000Z",
        },
      };
    };

    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, {
        commandId: "cmd-music-blocked-1",
        spec: {
          workId: null,
          title: "Flow Music 原创纯音乐 WAV 预览（阻断）",
          purpose: "preview",
          scope: "单首 Flow Music 原创纯音乐 WAV",
          reviewInputs: [],
          inputSources: [],
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "op-standalone-music-blocked",
            kind: "music",
            outputSlot: "music",
            inputs: [{ kind: "text", text: "Warm acoustic guitar instrumental with gentle morning breeze, no vocals." }],
            maxCreateAttempts: 1,
            model: flowMusicBinding,
            modelSource: "user_named",
            parameters: { format: "wav", instrumental: true, durationSeconds: 30, outputCount: 1 },
          }],
          finalOutput: { operationId: "op-standalone-music-blocked", outputSlot: "music" },
        },
      }),
      /缺少可核实的整次操作总价/,
    );

    const { proposal: videoProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-standalone-video-1",
      spec: {
        workId: previewWork.id,
        title: "Flow Omni 1.2 Flash 单产出 720p 8s 独立预览",
        purpose: "preview",
        scope: "1 条 Omni 1.2 Flash 720p 8s 单产出独立视频预览",
        reviewInputs: [],
        inputSources: [],
        outputTarget: finalVideoTarget("Omni 1.2 Flash 独立预览"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-standalone-video",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "Slow steady cinematic pan across a sunlit wooden filmmaker desk, crisp 720p detail." }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
        }],
        finalOutput: { operationId: "op-standalone-video", outputSlot: "video" },
      },
    });
    assert.equal(videoProposal.state, "ready");
    assert.equal(videoProposal.acceptanceBlocker, null);
    assert.match(videoProposal.priceDisclosure, /15 flow_video_credits/);

    const videoAdmit = runtime.service.acceptProposal("owner-1", videoProposal.id, {
      commandId: "cmd-accept-standalone-video",
      proposalDigest: videoProposal.digest,
    });
    const videoRun = await runUntilTerminal(runtime, videoAdmit.run.id);
    assert.equal(videoRun.state, "succeeded");
    assert.equal(videoRun.operations[0]!.usage?.externalUnit, "flow_video_credits");
    assert.equal(videoRun.operations[0]!.usage?.flow?.creditsQuoted, 15);
    assert.equal(videoRun.operations[0]!.media?.mimeType, "video/mp4");

    // 2. 音乐页面出现可核实总价时，常规网页独立音乐预览提案（workId=null，无 outputTarget）独立成单、执行、产出 audio/wav，不走配音/字幕！
    sidecar.onQuote = body => ({
      status: 200,
      body: {
        channel: "flow_music",
        quoteId: "qt-standalone-music-1",
        credits: 10,
        unit: "flow_music_credits",
        outputCount: 1,
        parameters: { ...(body.parameters as Record<string, unknown>), outputCount: 1 },
        observedBalance: 600,
        expiresAt: "2026-12-03T16:45:00.000Z",
      },
    });

    const { proposal: musicProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-standalone-music-1",
      spec: {
        workId: null,
        title: "Flow Music Lyria 原创纯音乐 WAV 独立预览",
        purpose: "preview",
        scope: "1 首 Flow Music Lyria 原创纯音乐（优先 WAV，独立音频产物）",
        reviewInputs: [],
        inputSources: [],
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-standalone-music",
          kind: "music",
          outputSlot: "music",
          inputs: [{ kind: "text", text: "Warm acoustic guitar and soft felt piano instrumental, calm cinematic mood, no vocals." }],
          maxCreateAttempts: 1,
          model: flowMusicBinding,
          modelSource: "user_named",
          parameters: { format: "wav", instrumental: true, durationSeconds: 30, outputCount: 1 },
        }],
        finalOutput: { operationId: "op-standalone-music", outputSlot: "music" },
      },
    });
    assert.equal(musicProposal.state, "ready");
    assert.equal(musicProposal.acceptanceBlocker, null);
    assert.match(musicProposal.priceDisclosure, /10 flow_music_credits/);
    assert.deepEqual(validatorFor("Proposal")(musicProposal), { ok: true });

    const musicAdmit = runtime.service.acceptProposal("owner-1", musicProposal.id, {
      commandId: "cmd-accept-standalone-music",
      proposalDigest: musicProposal.digest,
    });
    const musicRun = await runUntilTerminal(runtime, musicAdmit.run.id);
    assert.equal(musicRun.state, "succeeded");
    assert.equal(musicRun.operations.length, 1);
    assert.equal(musicRun.operations[0]!.kind, "music");
    assert.equal(musicRun.operations[0]!.usage?.externalUnit, "flow_music_credits");
    assert.equal(musicRun.operations[0]!.usage?.flow?.creditsQuoted, 10);
    assert.equal(musicRun.operations[0]!.media?.mimeType, "audio/wav");
    assert.equal(musicRun.outputRevisions.length, 1);

    const musicHead = runtime.service.readArtifactHead("owner-1", musicRun.outputRevisions[0]!.artifactId);
    const musicRev = runtime.service.readRevision(
      "owner-1",
      musicRun.outputRevisions[0]!.artifactId,
      musicRun.outputRevisions[0]!.revisionId,
    );
    assert.equal(musicHead.kind, "audio");
    assert.equal(musicRev.content.format, "media");
    assert.equal(musicRev.content.mimeType, "audio/wav");
    assert.equal(musicRev.content.dub, undefined);
    assert.equal(musicRev.content.subtitles, undefined);

    const app = buildFrameApp({
      agent: {
        service: runtime.service,
        resolveOwner: () => "owner-1",
        localOwnerOnly: true,
        uiOrigin: "http://127.0.0.1:4328",
      },
    });
    t.after(() => app.close());

    for (const check of [
      { blobId: videoRun.operations[0]!.media!.blobId, mime: "video/mp4", sha256: fixtures.videoSha256 },
      { blobId: musicRun.operations[0]!.media!.blobId, mime: "audio/wav", sha256: fixtures.wavSha256 },
    ]) {
      const rangeRes = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${check.blobId}/content`,
        headers: { range: "bytes=0-511" },
      });
      assert.equal(rangeRes.statusCode, 206);
      assert.equal(rangeRes.headers["content-type"], check.mime);
      assert.equal(rangeRes.rawPayload.byteLength, 512);
      const fullRes = await app.inject({
        method: "GET",
        url: `/api/agent/v1/blobs/${check.blobId}/content`,
      });
      assert.equal(fullRes.statusCode, 200);
      assert.equal(createHash("sha256").update(fullRes.rawPayload).digest("hex"), check.sha256);
    }
  });

  it("Flow 延迟绑卡不冲突、nonCompliant 保留积分用量、500 MEDIA_UNAVAILABLE 稳定 unknown、下载复用、quote 错码映射与换绑剥离 outputCount", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-hardening-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    let currentTime = "2026-12-03T15:00:00.000Z";
    const sidecar = await startFakeFlowSidecar(dir, sharedFixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, flowMusicBinding, arkVideoBinding, workRoot } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => currentTime,
      includeArk: true,
    });
    t.after(() => runtime.close());
    assert.ok(arkVideoBinding);

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-h", title: "Flow 加固回归" });
    const work = seedConfirmedWork(runtime.database, currentTime, { ownerId: "owner-1", conversationId: conv.id }, "Flow 加固作品");

    // 1. quote() 精确错码映射：INVALID_INPUT -> INVALID_INPUT，RATE_LIMITED / BROWSER_UNAVAILABLE -> TEMPORARILY_UNAVAILABLE
    const makeVideoIntent = (opId = "op-v"): ProductionIntent => ({
      workId: work.workId,
      title: "Flow 核价错码测试",
      purpose: "production",
      scope: "1 条视频",
      reviewInputs: [work.reviewInput],
      inputSources: [],
      outputTarget: finalVideoTarget("加固成片"),
      maxSpend: { currency: "CNY", amountMinor: 0 },
      operations: [{
        operationId: opId,
        kind: "video",
        outputSlot: "video",
        inputs: [{ kind: "text", text: "海浪慢推镜头" }],
        maxCreateAttempts: 1,
        model: flowVideoBinding,
        modelSource: "user_named",
        parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      }],
      finalOutput: { operationId: opId, outputSlot: "video" },
    });

    sidecar.onQuote = () => ({ status: 400, body: { code: "INVALID_INPUT" } });
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, { commandId: "cmd-q-invalid", spec: makeVideoIntent() }),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
    );
    for (const code of ["RATE_LIMITED", "BROWSER_UNAVAILABLE"] as const) {
      sidecar.onQuote = () => ({ status: 503, body: { code } });
      await assert.rejects(
        () => runtime.service.prepareProposal("owner-1", conv.id, { commandId: `cmd-q-${code}`, spec: makeVideoIntent() }),
        (err: unknown) => err instanceof AgentError && err.code === "TEMPORARILY_UNAVAILABLE",
      );
    }

    // 2. 建卡 TTL 夹取为 min(now + 30m, quote.expiresAt) + 换绑前置校验 + 换绑到 Ark 剥离 Flow 专用 outputCount
    sidecar.onQuote = body => ({
      status: 200,
      body: {
        channel: body.channel,
        quoteId: "qt-ttl-clamp-1",
        credits: 30,
        unit: "flow_video_credits",
        outputCount: 2,
        parameters: { ...(body.parameters as Record<string, unknown>), outputCount: 2 },
        expiresAt: "2026-12-03T15:05:00.000Z", // 早于 now + 30m (15:30)
      },
    });
    const { proposal: clampedProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-clamp",
      spec: makeVideoIntent("op-clamp"),
    });
    assert.equal(clampedProposal.expiresAt, "2026-12-03T15:05:00.000Z", "proposals.expires_at 应夹取为 Flow 报价过期时间");
    assert.equal(clampedProposal.spec.operations[0]!.kind, "video");
    assert.equal(clampedProposal.spec.operations[0]!.parameters.outputCount, 2);

    // 重复 operationId 必须在调 Flow UDS 前被拒绝
    const quotesBeforeDup = sidecar.quoteCalls.length;
    await assert.rejects(
      () => runtime.service.rebindProposal("owner-1", clampedProposal.id, {
        commandId: "cmd-rebind-dup",
        expectedDigest: clampedProposal.digest,
        changes: [
          { operationId: "op-clamp", model: flowVideoBinding },
          { operationId: "op-clamp", model: flowVideoBinding },
        ],
      }),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
    );
    assert.equal(sidecar.quoteCalls.length, quotesBeforeDup, "重复 operationId 不应触发 UDS 核价");

    // 换绑到非 flow-browser 模型（Ark）必须剥离 Flow 专用 parameters.outputCount
    const { proposal: reboundArk } = await runtime.service.rebindProposal("owner-1", clampedProposal.id, {
      commandId: "cmd-rebind-to-ark",
      expectedDigest: clampedProposal.digest,
      changes: [{ operationId: "op-clamp", model: arkVideoBinding }],
    });
    const arkOp = reboundArk.spec.operations[0]!;
    assert.equal(arkOp.kind, "video");
    assert.equal(arkOp.model.providerId, "ark");
    assert.equal("outputCount" in arkOp.parameters, false, "换绑到非 flow-browser 模型时应剥离 parameters.outputCount");

    // 3. 换绑保留未改的 Flow 操作且其旧报价已过期 -> 自动一并重报价，更新 expiresAt
    let multiQuoteSeq = 0;
    sidecar.onQuote = body => {
      multiQuoteSeq += 1;
      const isVideo = body.channel === "flow_video";
      return {
        status: 200,
        body: {
          channel: body.channel,
          quoteId: `qt-multi-${multiQuoteSeq}`,
          credits: isVideo ? 20 : 10,
          unit: isVideo ? "flow_video_credits" : "flow_music_credits",
          outputCount: 1,
          parameters: { ...(body.parameters as Record<string, unknown>), outputCount: 1 },
          expiresAt: multiQuoteSeq <= 1 ? "2026-12-03T15:02:00.000Z" : "2026-12-03T15:25:00.000Z",
        },
      };
    };
    const { proposal: dualProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-dual",
      spec: {
        workId: null,
        title: "双操作换绑重报价",
        purpose: "preview",
        scope: "Ark 视频 + Flow 音乐",
        reviewInputs: [],
        inputSources: [],
        maxSpend: { currency: "CNY", amountMinor: 1000 },
        operations: [
          {
            operationId: "op-music-kept",
            kind: "music",
            outputSlot: "music",
            inputs: [{ kind: "text", text: "柔和钢琴曲" }],
            maxCreateAttempts: 1,
            model: flowMusicBinding,
            modelSource: "user_named",
            parameters: { format: "wav", instrumental: true, durationSeconds: 10 },
          },
          {
            operationId: "op-video-swap",
            kind: "video",
            outputSlot: "video",
            inputs: [{ kind: "text", text: "山谷微风" }],
            maxCreateAttempts: 1,
            model: arkVideoBinding,
            parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          },
        ],
        finalOutput: { operationId: "op-music-kept", outputSlot: "music" },
      },
    });
    // 故意拉长提案自身 expires_at（模拟提案未过期但其中保留的 Flow 报价已过期）
    runtime.database.prepare("UPDATE proposals SET expires_at = '2026-12-03T15:30:00.000Z' WHERE id = ?").run(dualProposal.id);
    currentTime = "2026-12-03T15:03:00.000Z";
    const quotesBeforeRebindDual = sidecar.quoteCalls.length;
    const { proposal: reboundDual } = await runtime.service.rebindProposal("owner-1", dualProposal.id, {
      commandId: "cmd-rebind-dual",
      expectedDigest: dualProposal.digest,
      changes: [{ operationId: "op-video-swap", model: arkVideoBinding }],
    });
    assert.equal(sidecar.quoteCalls.length, quotesBeforeRebindDual + 1, "保留但旧报价已过期的 Flow 操作应在换绑时一并重报价");
    assert.equal(reboundDual.expiresAt, "2026-12-03T15:25:00.000Z");
    const keptOp = reboundDual.spec.operations[0]!;
    assert.equal(keptOp.kind, "music");
    assert.equal(keptOp.externalQuote?.quoteId, "qt-multi-2");

    // 4. 延迟绑卡：POST /tasks 返回 submitted 且不带 taskId -> provider_task_id 保持 null；
    //    随后 GET /tasks/{attemptId} 带真实 taskId + succeeded -> 顺利入库，不发生身份冲突死锁！
    currentTime = "2026-12-03T15:10:00.000Z";
    sidecar.onQuote = body => ({
      status: 200,
      body: {
        channel: body.channel,
        quoteId: "qt-delayed-bind",
        credits: 20,
        unit: "flow_video_credits",
        outputCount: 1,
        parameters: { ...(body.parameters as Record<string, unknown>), outputCount: 1 },
        expiresAt: "2026-12-03T16:00:00.000Z",
      },
    });
    let delayedAttemptId = "";
    sidecar.onCreate = (body, _req, res) => {
      delayedAttemptId = String(body.attemptId);
      sidecar.tasks.set(delayedAttemptId, {
        attemptId: delayedAttemptId,
        taskId: "", // 首轮尚未绑卡，不含 taskId
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "submitted",
        creditsQuoted: 20,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        attemptId: delayedAttemptId,
        channel: "flow_video",
        state: "submitted",
        unit: "flow_video_credits",
        creditsQuoted: 20,
      }));
    };
    const { proposal: pDelayed } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-delayed",
      spec: makeVideoIntent("op-delayed"),
    });
    const admitDelayed = runtime.service.acceptProposal("owner-1", pDelayed.id, {
      commandId: "cmd-admit-delayed",
      proposalDigest: pDelayed.digest,
    });
    await runtime.worker!.pollOnce();
    const midAttempt = runtime.database.prepare("SELECT state, provider_task_id FROM production_attempts WHERE id = ?")
      .get(delayedAttemptId) as { state: string; provider_task_id: string | null };
    assert.equal(midAttempt.state, "running");
    assert.equal(midAttempt.provider_task_id, null, "延迟绑卡前绝不用 attemptId 伪造 provider_task_id");

    // 侧车补齐真实 taskId 与成品；同时提前在 attemptDir 放入匹配的 download.mp4 验证复用不重下载
    const attemptDir = path.join(workRoot, delayedAttemptId);
    mkdirSync(attemptDir, { recursive: true });
    const { copyFileSync } = await import("node:fs");
    copyFileSync(sharedFixtures.videoFile, path.join(attemptDir, "download.mp4"));
    const mediaCallsBeforeReuse = sidecar.mediaCalls.length;
    sidecar.tasks.set(delayedAttemptId, {
      attemptId: delayedAttemptId,
      taskId: "flow-real-card-7788",
      channel: "flow_video",
      unit: "flow_video_credits",
      state: "succeeded",
      creditsQuoted: 20,
      observedBalanceDelta: -20,
      mediaFile: sharedFixtures.videoFile,
      mediaSha256: sharedFixtures.videoSha256,
      headerSha256: sharedFixtures.videoSha256,
      contentType: "video/mp4",
    });
    currentTime = "2026-12-03T15:11:00.000Z";
    const settledDelayed = await runUntilTerminal(runtime, admitDelayed.run.id);
    assert.equal(settledDelayed.state, "succeeded", settledDelayed.issue?.message);
    assert.equal(sidecar.mediaCalls.length, mediaCallsBeforeReuse, "attemptDir 已有 SHA-256 匹配的下载文件应直接复用，不重复拉流");
    const finalAttempt = runtime.database.prepare("SELECT provider_task_id FROM production_attempts WHERE id = ?")
      .get(delayedAttemptId) as { provider_task_id: string | null };
    assert.equal(finalAttempt.provider_task_id, "flow-real-card-7788");

    // 5. nonCompliant 成品落盘并保留 creditsQuoted 与 observedBalanceDelta，绝不丢弃积分扣费证据
    const badClip = path.join(dir, "bad-640x360.mp4");
    const badSha = await makeVideoFixture(badClip, "640x360", 8, 8.043);
    sidecar.onCreate = (body, _req, res) => {
      const attId = String(body.attemptId);
      const task: StoredTask = {
        attemptId: attId,
        taskId: "flow-noncompliant-1",
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "succeeded",
        creditsQuoted: 20,
        observedBalanceDelta: -20,
        mediaFile: badClip,
        mediaSha256: badSha,
        headerSha256: badSha,
        contentType: "video/mp4",
      };
      sidecar.tasks.set(attId, task);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        attemptId: attId, taskId: task.taskId, channel: task.channel, state: task.state,
        unit: task.unit, creditsQuoted: 20, observedBalanceDelta: -20, mediaSha256: badSha, contentType: "video/mp4",
      }));
    };
    const { proposal: pNc } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-nc",
      spec: makeVideoIntent("op-nc"),
    });
    const admitNc = runtime.service.acceptProposal("owner-1", pNc.id, {
      commandId: "cmd-admit-nc",
      proposalDigest: pNc.digest,
    });
    const ncRun = await runUntilTerminal(runtime, admitNc.run.id);
    assert.equal(ncRun.state, "failed");
    assert.equal(ncRun.operations[0]!.usage?.estimatedExternalAmount, 20);
    assert.equal(ncRun.operations[0]!.usage?.observedBalanceDelta, -20);
    assert.equal(ncRun.operations[0]!.usage?.flow?.creditsQuoted, 20);

    // 6. downloadMedia 收到 500 MEDIA_UNAVAILABLE -> 转为 stableUnknown，重复轮询不再刷爆 ledger_observations
    const { FlowBrowserUdsClient: UdsClient } = await import("../src/server/agent/flow-browser-media.js");
    const errSock = path.join(dir, "media-500.sock");
    const errServer = http.createServer((req, res) => {
      if (req.url?.endsWith("/media")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "MEDIA_UNAVAILABLE" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        attemptId: "att-500",
        taskId: "flow-500",
        channel: "flow_video",
        state: "succeeded",
        unit: "flow_video_credits",
        creditsQuoted: 20,
      }));
    });
    await new Promise<void>(resolve => errServer.listen(errSock, resolve));
    t.after(() => new Promise<void>(resolve => errServer.close(() => resolve())));
    const errClient = new UdsClient({ socketPath: errSock, requestTimeoutMs: 5_000 });
    const errPort = new FlowMediaPort(runtime.database, runtime.production!.blobs, () => currentTime, {
      client: errClient,
      resolveVideo: binding => resolveFlowVideoBinding(runtime.database, binding),
      resolveMusic: binding => resolveFlowMusicBinding(runtime.database, binding),
      workRoot,
    });
    // 复用 ncRun 的 op spec 验证确定性 500 MEDIA_UNAVAILABLE 返回稳定 observationId
    const obsA = await errPort.query({
      kind: "provider", runId: ncRun.id, operationId: "op-nc",
      attemptId: "att-500-probe", requestIdentity: "req-500-probe",
      providerTaskId: "flow-500", accountBinding: flowVideoBinding,
    });
    currentTime = "2026-12-03T15:12:00.000Z";
    const obsB = await errPort.query({
      kind: "provider", runId: ncRun.id, operationId: "op-nc",
      attemptId: "att-500-probe", requestIdentity: "req-500-probe",
      providerTaskId: "flow-500", accountBinding: flowVideoBinding,
    });
    assert.equal(obsA.state, "unknown");
    assert.equal(obsA.observationId, obsB.observationId, "500 MEDIA_UNAVAILABLE 应转为 stableUnknown 产出稳定 observationId");
    assert.match(obsA.message ?? "", /MEDIA_UNAVAILABLE/);
  });

  it("Flow 视频支持 1–3 张参考图、首尾帧、已审阅自动绑图与 Ark 换绑，核价前拒绝非法图片组合", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-no-ref-img-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const now = "2026-12-03T12:00:00.000Z";
    const sidecar = await startFakeFlowSidecar(dir, sharedFixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, arkVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      includeArk: true,
    });
    t.after(() => runtime.close());
    assert.ok(arkVideoBinding);

    // Bootstrap 模型列表应如实标明支持参考图、首尾帧和源视频编辑/延伸
    const { conversation: conv } = runtime.service.createConversation("owner-1", {
      commandId: "cmd-conv-img-guard",
      title: "Flow 参考图与源视频全链验证",
    });
    const boot = runtime.service.bootstrap("owner-1");
    const flowModel = boot.models.find(m => m.binding.providerId === "flow-browser" && m.kind === "video");
    assert.ok(flowModel);
    assert.equal(flowModel.capabilitySummary?.supportsReferenceImages, true);
    assert.ok(flowModel.features.includes("文生/图生视频"));
    assert.ok(flowModel.features.includes("参考图(1–3张)"));
    assert.ok(flowModel.features.includes("首尾帧"));
    assert.ok(flowModel.features.includes("源视频编辑/延伸"));

    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "带参考图作品");
    const pngPath = path.join(dir, "char-ref.png");
    await execFileAsync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "color=c=navy:s=1280x720",
      "-frames:v", "1",
      pngPath,
    ]);
    const pngBlob = await runtime.production!.blobs.persistFromFileAsync(
      "owner-1",
      conv.id,
      pngPath,
      "image/png",
      null,
    );
    const { recordBlobSources } = await import("../src/server/agent/material-store.js");
    recordBlobSources(runtime.database, pngBlob.id, [{
      provider: "user_upload",
      assetId: pngBlob.digest,
      sourceUrl: `/api/agent/v1/blobs/${pngBlob.id}/content`,
      creatorName: null,
      creatorUrl: null,
      licenseUrl: null,
      licenseName: "测试上传角色图",
      acquiredAt: now,
      title: "主角设定图",
    }]);
    const seededReqId = (
      runtime.database
        .prepare("SELECT id FROM requests WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(conv.id) as { id: string }
    ).id;
    runtime.database.prepare(
      `INSERT INTO material_candidates(
        id, owner_id, conversation_id, request_id, provider_asset_id, kind, download_url, metadata_json, imported_blob_id, created_at
      ) VALUES (?, 'owner-1', ?, ?, 'char-asset-1', 'image', 'https://images.pexels.com/photos/1/char.png', '{}', ?, ?)`,
    ).run("cand-char-ref-1", conv.id, seededReqId, pngBlob.id, now);
    const { deliverReviewDrafts } = await import("./helpers/creative-work-fixture.js");
    const { parseCreationState, recordReviewConfirmation } = await import("../src/server/agent/creative-work.js");
    const { emptyReferences, insertMessage, nextSeq } = await import("../src/server/agent/conversation-store.js");
    const deliveredImg = deliverReviewDrafts(
      runtime.database,
      now,
      { ownerId: "owner-1", conversationId: conv.id },
      {
        items: [{
          mode: "create",
          title: "主角设定图",
          kind: "image",
          content: { format: "media_reference", blobId: pngBlob.id },
        }],
        reviewGroups: [{
          workId: work.workId,
          group: { mode: "create", key: "visuals", title: "角色设定", nextIntent: null },
          items: [{
            item: { mode: "create", key: "hero", label: "主角", role: "character", required: true },
            itemIndex: 0,
            inputSources: [],
            reviewInputs: [],
            purpose: "production",
          }],
        }],
      },
    );
    const imgRev = deliveredImg.receipt.revisions[0]!;
    const charSource = {
      kind: "artifact_revision" as const,
      artifactId: imgRev.artifactId,
      revisionId: imgRev.revisionId,
      digest: (
        runtime.database
          .prepare("SELECT digest FROM artifact_revisions WHERE artifact_id = ? AND id = ?")
          .get(imgRev.artifactId, imgRev.revisionId) as { digest: string }
      ).digest,
    };
    const workRow = runtime.database.prepare("SELECT * FROM works WHERE id = ?").get(work.workId) as import("../src/server/agent/creative-work.js").WorkRow;
    const charEntry = parseCreationState(workRow)
      .groups.flatMap(g => g.items.map(entry => ({ g, entry })))
      .find(({ entry }) => entry.draft?.kind === "artifact_revision" && entry.draft.revisionId === imgRev.revisionId)!;
    const approveMsgId = "msg-approve-char-ref";
    insertMessage(runtime.database, now, {
      id: approveMsgId,
      conversationId: conv.id,
      ownerId: "owner-1",
      requestId: null,
      role: "user",
      kind: "chat",
      state: "completed",
      text: "认可主角设定图。",
      target: null,
      createdSeq: nextSeq(runtime.database, "messages", conv.id),
      references: { ...emptyReferences(), artifacts: [imgRev] },
    });
    const [charApproved] = recordReviewConfirmation(
      runtime.database,
      now,
      { ownerId: "owner-1", conversationId: conv.id },
      { workId: work.workId, groupId: charEntry.g.id, items: [{ itemId: charEntry.entry.id, source: charSource }], action: "approve" },
      { kind: "user_message", messageId: approveMsgId },
    ).items;
    const charReviewInput = {
      groupId: charEntry.g.id,
      itemId: charEntry.entry.id,
      source: charSource,
      confirmationId: charApproved!.confirmationId,
    };

    // 准备 3 张不同内容的图片和 1 条 <=15.1s MP4 源视频，覆盖三图、首尾帧、换绑、源视频 edit/extend 及全部负例
    const makePngBlob = async (name: string, color: string) => {
      const p = path.join(dir, name);
      await execFileAsync("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", `color=c=${color}:s=640x360`,
        "-frames:v", "1",
        p,
      ]);
      const blob = await runtime.production!.blobs.persistFromFileAsync("owner-1", conv.id, p, "image/png", null);
      recordBlobSources(runtime.database, blob.id, [{
        provider: "user_upload",
        assetId: blob.digest,
        sourceUrl: `/api/agent/v1/blobs/${blob.id}/content`,
        creatorName: null,
        creatorUrl: null,
        licenseUrl: null,
        licenseName: `测试上传参考图-${name}`,
        acquiredAt: now,
        title: name,
      }]);
      return { blob, ref: { kind: "blob" as const, blobId: blob.id, digest: blob.digest } };
    };
    const img2 = await makePngBlob("ref2.png", "crimson");
    const img3 = await makePngBlob("ref3.png", "forestgreen");
    const img4 = await makePngBlob("ref4.png", "gold");

    // 1) 负例：未标槽位传入图片、仅尾帧、4 张参考图、首尾帧与参考图混用、上游 operation_output -> 全部在调 UDS /quote 前拒绝
    const badImageCases: Array<{
      label: string;
      extraParams: Partial<import("../src/shared/agent/generated/contracts.js").VideoParameters>;
      inputs: [import("../src/shared/agent/generated/contracts.js").InputRef, ...import("../src/shared/agent/generated/contracts.js").InputRef[]];
      inputSources: import("../src/shared/agent/generated/contracts.js").ContentSourceInput[];
      expectedCode: "INVALID_INPUT" | "CAPABILITY_UNAVAILABLE";
    }> = [
      { label: "unslottedImage", extraParams: {}, inputs: [{ kind: "text", text: "未标槽位但传入图片" }, charSource], inputSources: [charSource], expectedCode: "INVALID_INPUT" },
      { label: "lastOnly", extraParams: { lastFrameSlot: 1 }, inputs: [{ kind: "text", text: "仅尾帧" }, charSource], inputSources: [charSource], expectedCode: "CAPABILITY_UNAVAILABLE" },
      {
        label: "fourRefs",
        extraParams: { referenceImageSlots: [1, 2, 3, 4] },
        inputs: [{ kind: "text", text: "四张参考图" }, charSource, img2.ref, img3.ref, img4.ref],
        inputSources: [charSource],
        expectedCode: "CAPABILITY_UNAVAILABLE",
      },
      {
        label: "mixFrameAndRef",
        extraParams: { firstFrameSlot: 1, referenceImageSlots: [2] },
        inputs: [{ kind: "text", text: "首帧和参考图混用" }, charSource, img2.ref],
        inputSources: [charSource],
        expectedCode: "INVALID_INPUT",
      },
    ];
    for (const { label, extraParams, inputs, inputSources, expectedCode } of badImageCases) {
      await assert.rejects(
        () => runtime.service.prepareProposal("owner-1", conv.id, {
          commandId: `cmd-flow-img-bad-${label}`,
          spec: {
            workId: work.workId,
            title: `Flow 非法图生-${label}`,
            purpose: "production",
            scope: "1 条视频",
            reviewInputs: [work.reviewInput],
            inputSources,
            outputTarget: finalVideoTarget("成片"),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: `op-bad-${label}`,
              kind: "video",
              outputSlot: "video",
              inputs,
              maxCreateAttempts: 1,
              model: flowVideoBinding,
              modelSource: "user_named",
              parameters: {
                durationSeconds: 8,
                aspectRatio: "16:9",
                resolution: "720p",
                audioMode: "native",
                ...extraParams,
              },
            }],
            finalOutput: { operationId: `op-bad-${label}`, outputSlot: "video" },
          },
        }),
        (err: unknown) => err instanceof AgentError && err.code === expectedCode,
      );
    }
    assert.equal(sidecar.quoteCalls.length, 0, "非法图片组合不得向侧车发出任何 /quote 请求");

    // 2) 正例：3 张参考图全链（quote 只传 parameters.imageInputs 不传 base64，submit 传 images + imageInputs 同顺序同 sha256）
    const { proposal: threeRefProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-flow-3refs",
      spec: {
        workId: work.workId,
        title: "Flow 三图参考生成",
        purpose: "production",
        scope: "1 条 3 图参考视频",
        reviewInputs: [work.reviewInput, charReviewInput],
        inputSources: [charSource],
        outputTarget: finalVideoTarget("三图成片"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-flow-3refs",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "主角穿藏青风衣穿过雨巷" }, charSource, img2.ref, img3.ref],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: {
            durationSeconds: 8,
            aspectRatio: "16:9",
            resolution: "720p",
            audioMode: "native",
            referenceImageSlots: [1, 2, 3],
          },
        }],
        finalOutput: { operationId: "op-flow-3refs", outputSlot: "video" },
      },
    });
    assert.equal(sidecar.quoteCalls.length, 1);
    const threeRefQuote = sidecar.quoteCalls[0]!;
    assert.equal("images" in threeRefQuote, false, "POST /quote 不得携带图片 base64 字节");
    const expectedThreeImageInputs = [
      { role: "reference", sha256: pngBlob.digest },
      { role: "reference", sha256: img2.blob.digest },
      { role: "reference", sha256: img3.blob.digest },
    ];
    assert.deepEqual((threeRefQuote.parameters as Record<string, unknown>).imageInputs, expectedThreeImageInputs);

    const { run: threeRefRun } = runtime.service.acceptProposal("owner-1", threeRefProposal.id, {
      commandId: "cmd-accept-flow-3refs",
      proposalDigest: threeRefProposal.digest,
    });
    const threeRefDone = await runUntilTerminal(runtime, threeRefRun.id);
    assert.equal(threeRefDone.state, "succeeded", threeRefDone.issue?.message);
    assert.equal(sidecar.createRawCalls.length, 1);
    const threeRefTask = sidecar.createRawCalls[0]!;
    assert.equal(threeRefTask.contentType, "application/json");
    assert.deepEqual((threeRefTask.metadata.parameters as Record<string, unknown>).imageInputs, expectedThreeImageInputs);
    const sentImages = threeRefTask.metadata.images as Array<{ role: string; mimeType: string; dataBase64: string }>;
    assert.equal(sentImages.length, 3);
    assert.deepEqual(
      sentImages.map(item => ({
        role: item.role,
        mimeType: item.mimeType,
        sha256: createHash("sha256").update(Buffer.from(item.dataBase64, "base64")).digest("hex"),
      })),
      expectedThreeImageInputs.map(item => ({ role: item.role, mimeType: "image/png", sha256: item.sha256 })),
    );

    // 3) 正例：首尾帧全链（first_frame + last_frame）与已审阅参考图自动绑定（bindReviewedVideoImages）均走通 Flow
    const { proposal: flProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-flow-first-last",
      spec: {
        workId: work.workId,
        title: "Flow 首尾帧生成",
        purpose: "production",
        scope: "1 条首尾帧视频",
        reviewInputs: [work.reviewInput, charReviewInput],
        inputSources: [charSource],
        outputTarget: finalVideoTarget("首尾帧成片"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-flow-fl",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "从起幅平稳推向落幅" }, charSource, img2.ref],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: {
            durationSeconds: 8,
            aspectRatio: "16:9",
            resolution: "720p",
            audioMode: "native",
            firstFrameSlot: 1,
            lastFrameSlot: 2,
          },
        }],
        finalOutput: { operationId: "op-flow-fl", outputSlot: "video" },
      },
    });
    const flQuote = sidecar.quoteCalls.at(-1)!;
    assert.deepEqual((flQuote.parameters as Record<string, unknown>).imageInputs, [
      { role: "first_frame", sha256: pngBlob.digest },
      { role: "last_frame", sha256: img2.blob.digest },
    ]);
    const { run: flRun } = runtime.service.acceptProposal("owner-1", flProposal.id, {
      commandId: "cmd-accept-flow-fl",
      proposalDigest: flProposal.digest,
    });
    const flDone = await runUntilTerminal(runtime, flRun.id);
    assert.equal(flDone.state, "succeeded", flDone.issue?.message);
    const flSentImages = sidecar.createRawCalls.at(-1)!.metadata.images as Array<{ role: string }>;
    assert.deepEqual(flSentImages.map(i => i.role), ["first_frame", "last_frame"]);

    // bindReviewedVideoImages 自动带入已审阅人物参考图并写入 Flow quote.parameters.imageInputs
    const { proposal: reviewedBindProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-flow-reviewed-img",
      spec: {
        workId: work.workId,
        title: "已审阅人物图自动绑定 Flow",
        purpose: "production",
        scope: "1 条视频",
        reviewInputs: [work.reviewInput, charReviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("自动绑图成片"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-reviewed-bind",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "主角在街角回眸" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "op-reviewed-bind", outputSlot: "video" },
      },
    });
    assert.ok(reviewedBindProposal.id);
    assert.deepEqual((sidecar.quoteCalls.at(-1)!.parameters as Record<string, unknown>).imageInputs, [
      { role: "reference", sha256: pngBlob.digest },
    ]);

    // 4) 换绑：Ark 带 1 张参考图可成功 rebindProposal 切到 Flow；Ark 带 4 张参考图切到 Flow 被拒绝且不发 /quote
    const { proposal: arkImgProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-ark-with-ref",
      spec: {
        workId: work.workId,
        title: "Ark 带参考图提案",
        purpose: "production",
        scope: "1 条带参考图视频",
        reviewInputs: [work.reviewInput, charReviewInput],
        inputSources: [charSource],
        outputTarget: finalVideoTarget("Ark 成片"),
        maxSpend: { currency: "CNY", amountMinor: 5000 },
        operations: [{
          operationId: "op-ark-ref",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "主角穿过霓虹雨巷" }, charSource],
          maxCreateAttempts: 1,
          model: arkVideoBinding,
          parameters: {
            durationSeconds: 8,
            aspectRatio: "16:9",
            resolution: "720p",
            audioMode: "native",
            referenceImageSlots: [1],
          },
        }],
        finalOutput: { operationId: "op-ark-ref", outputSlot: "video" },
      },
    });
    const { proposal: reboundFlow } = await runtime.service.rebindProposal("owner-1", arkImgProposal.id, {
      commandId: "cmd-rebind-ark-img-to-flow",
      expectedDigest: arkImgProposal.digest,
      changes: [{ operationId: "op-ark-ref", model: flowVideoBinding }],
    });
    assert.equal(reboundFlow.state, "ready");
    assert.deepEqual((sidecar.quoteCalls.at(-1)!.parameters as Record<string, unknown>).imageInputs, [
      { role: "reference", sha256: pngBlob.digest },
    ]);

    const { proposal: ark4RefProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-ark-with-4refs",
      spec: {
        workId: work.workId,
        title: "Ark 4 图提案",
        purpose: "production",
        scope: "1 条 4 图视频",
        reviewInputs: [work.reviewInput, charReviewInput],
        inputSources: [charSource],
        outputTarget: finalVideoTarget("Ark 4 图成片"),
        maxSpend: { currency: "CNY", amountMinor: 5000 },
        operations: [{
          operationId: "op-ark-4refs",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "四图场景" }, charSource, img2.ref, img3.ref, img4.ref],
          maxCreateAttempts: 1,
          model: arkVideoBinding,
          parameters: {
            durationSeconds: 8,
            aspectRatio: "16:9",
            resolution: "720p",
            audioMode: "native",
            referenceImageSlots: [1, 2, 3, 4],
          },
        }],
        finalOutput: { operationId: "op-ark-4refs", outputSlot: "video" },
      },
    });
    const quotesBefore4RefRebind = sidecar.quoteCalls.length;
    await assert.rejects(
      () => runtime.service.rebindProposal("owner-1", ark4RefProposal.id, {
        commandId: "cmd-rebind-ark-4refs-to-flow",
        expectedDigest: ark4RefProposal.digest,
        changes: [{ operationId: "op-ark-4refs", model: flowVideoBinding }],
      }),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );
    assert.equal(sidecar.quoteCalls.length, quotesBefore4RefRebind, "超 3 张参考图换绑 Flow 必须在 /quote 前拒绝");

    // 5) 负例：图片合计原始大小超 40 MiB -> 在 /quote 前拒绝
    const bigBlobId1 = "blob-big-img-1";
    const bigBlobId2 = "blob-big-img-2";
    const bigDigest1 = "1".repeat(64);
    const bigDigest2 = "2".repeat(64);
    runtime.database.prepare(
      "INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at) VALUES (?, 'owner-1', ?, ?, 'image/png', ?, NULL, ?)",
    ).run(bigBlobId1, conv.id, bigDigest1, 21 * 1024 * 1024, now);
    runtime.database.prepare(
      "INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at) VALUES (?, 'owner-1', ?, ?, 'image/png', ?, NULL, ?)",
    ).run(bigBlobId2, conv.id, bigDigest2, 21 * 1024 * 1024, now);
    const quotesBefore40MiB = sidecar.quoteCalls.length;
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, {
        commandId: "cmd-flow-over-40mib",
        spec: {
          workId: work.workId,
          title: "Flow 超 40MiB 图片拦截",
          purpose: "production",
          scope: "1 条视频",
          reviewInputs: [work.reviewInput],
          inputSources: [],
          outputTarget: finalVideoTarget("超 40MiB"),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "op-over-40mib",
            kind: "video",
            outputSlot: "video",
            inputs: [
              { kind: "text", text: "两张超大参考图" },
              { kind: "blob", blobId: bigBlobId1, digest: bigDigest1 },
              { kind: "blob", blobId: bigBlobId2, digest: bigDigest2 },
            ],
            maxCreateAttempts: 1,
            model: flowVideoBinding,
            modelSource: "user_named",
            parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [1, 2] },
          }],
          finalOutput: { operationId: "op-over-40mib", outputSlot: "video" },
        },
      }),
      (err: unknown) => err instanceof AgentError && (err.code === "CAPABILITY_UNAVAILABLE" || err.code === "INVALID_INPUT"),
    );
    assert.equal(sidecar.quoteCalls.length, quotesBefore40MiB, "超 40 MiB 图片合计必须在 /quote 前拒绝");
  });

  it("Flow 源视频 edit/extend 全链二进制流式 UDS 提交（不含路径与 Base64）、单镜校验、权限隔离与旧协议兼容", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-srcvid-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    let now = "2026-12-03T12:00:00.000Z";
    const outVideo = path.join(dir, "flow-out-8s.mp4");
    const editOutVideo = path.join(dir, "flow-edit-10s.mp4");
    const extendOutVideo = path.join(dir, "flow-extend-18s.mp4");
    const srcMp4 = path.join(dir, "src-10s.mp4");
    const longMp4 = path.join(dir, "src-16s.mp4");
    const srcWebm = path.join(dir, "src-5s.webm");
    const wavFile = path.join(dir, "music.wav");
    const outSha = await makeVideoFixture(outVideo, "1280x720", 8, 8.043);
    const editOutSha = await makeVideoFixture(editOutVideo, "1280x720", 10, 10.04);
    const extendOutSha = await makeVideoFixture(extendOutVideo, "1280x720", 18, 18.04);
    const srcSha = await makeVideoFixture(srcMp4, "1280x720", 10, 10.02);
    await makeVideoFixture(longMp4, "1280x720", 16, 16.02);
    await execFileAsync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "color=c=olive:s=640x360:r=24:d=5",
      "-c:v", "libvpx",
      srcWebm,
    ]);
    const wavSha = await makeWavFixture(wavFile);
    const sidecar = await startFakeFlowSidecar(dir, { videoFile: outVideo, videoSha256: outSha, wavFile, wavSha256: wavSha });
    const defaultCreate = sidecar.onCreate;
    sidecar.onCreate = (body, req, res) => {
      const params = (body.parameters ?? {}) as Record<string, unknown>;
      const attemptId = String(body.attemptId);
      if (body.channel === "flow_video" && (params.videoMode === "edit" || params.videoMode === "extend")) {
        const isExtend = params.videoMode === "extend";
        const mediaFile = isExtend ? extendOutVideo : editOutVideo;
        const mediaSha256 = isExtend ? extendOutSha : editOutSha;
        sidecar.tasks.set(attemptId, {
          attemptId,
          taskId: `flow-task-${attemptId.slice(-8)}`,
          channel: "flow_video",
          unit: "flow_video_credits",
          state: "succeeded",
          creditsQuoted: Number(body.maxCredits),
          creditsSpent: Number(body.maxCredits),
          observedBalanceBefore: 1000,
          observedBalanceAfter: 1000 - Number(body.maxCredits),
          observedBalanceDelta: -Number(body.maxCredits),
          mediaFile,
          mediaSha256,
          headerSha256: mediaSha256,
          contentType: "video/mp4",
        });
      }
      return defaultCreate(body, req, res);
    };
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const { runtime, flowVideoBinding, flowMusicBinding, arkVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      includeArk: true,
    });
    t.after(() => runtime.close());
    assert.ok(arkVideoBinding && flowMusicBinding);

    const { conversation: conv } = runtime.service.createConversation("owner-1", {
      commandId: "cmd-conv-srcvid",
      title: "Flow 源视频编辑延伸",
    });
    const { conversation: otherConv } = runtime.service.createConversation("owner-1", {
      commandId: "cmd-conv-srcvid-other",
      title: "另一会话",
    });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "原镜改装");

    const srcBlob = await runtime.production!.blobs.persistFromFileAsync("owner-1", conv.id, srcMp4, "video/mp4", 10_020);
    const longBlob = await runtime.production!.blobs.persistFromFileAsync("owner-1", conv.id, longMp4, "video/mp4", 16_020);
    const webmBlob = await runtime.production!.blobs.persistFromFileAsync("owner-1", conv.id, srcWebm, "video/webm", 5_000);
    const foreignBlob = await runtime.production!.blobs.persistFromFileAsync("owner-1", otherConv.id, srcMp4, "video/mp4", 10_020);
    const srcRef = { kind: "blob" as const, blobId: srcBlob.id, digest: srcBlob.digest };

    // 1) 正例：edit 与 extend 均完整走通 prepare -> quote (无视频字节) -> accept -> submit (octet-stream 流式+SHA256) -> succeed
    for (const mode of ["edit", "extend"] as const) {
      const promptText = mode === "edit" ? "去掉人物耳机，把深蓝夹克换成米白风衣" : "镜头顺着街道平稳向前延伸";
      const { proposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
        commandId: `cmd-flow-src-${mode}`,
        spec: {
          workId: work.workId,
          title: `源视频-${mode}`,
          purpose: "production",
          scope: `源视频 ${mode}`,
          reviewInputs: [work.reviewInput],
          inputSources: [],
          outputTarget: finalVideoTarget(`原镜-${mode}`),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: `op-src-${mode}`,
            kind: "video",
            outputSlot: "video",
            inputs: [srcRef, { kind: "text", text: promptText }],
            maxCreateAttempts: 1,
            model: flowVideoBinding,
            modelSource: "user_named",
            parameters: {
              durationSeconds: 10,
              aspectRatio: "16:9",
              resolution: "720p",
              audioMode: "native",
              sourceVideoSlot: 0,
              videoMode: mode,
              ...(mode === "edit" ? { hdMaxCredits: 0 } : {}),
            },
          }],
          finalOutput: { operationId: `op-src-${mode}`, outputSlot: "video" },
        },
      });
      const quoteReq = sidecar.quoteCalls.at(-1)!;
      const quoteParams = quoteReq.parameters as Record<string, unknown>;
      assert.equal(quoteParams.durationSeconds, 10);
      assert.equal(quoteParams.videoMode, mode);
      assert.equal(quoteParams.sourceVideoSha256, srcSha);
      if (mode === "edit") assert.equal(quoteParams.hdMaxCredits, 0);
      else assert.equal("hdMaxCredits" in quoteParams, false, "缺省 hdMaxCredits 不隐式补写");
      assert.equal("imageInputs" in quoteParams, false);
      assert.equal("sourceVideoPath" in quoteReq, false);

      const { run } = runtime.service.acceptProposal("owner-1", proposal.id, {
        commandId: `cmd-accept-src-${mode}`,
        proposalDigest: proposal.digest,
      });
      const settled = await runUntilTerminal(runtime, run.id);
      assert.equal(settled.state, "succeeded", settled.issue?.message);
      const settledDuration = settled.operations[0]?.usage?.mediaDurationMs ?? 0;
      if (mode === "edit") {
        assert.ok(Math.abs(settledDuration - 10_000) <= 250, `edit 实测时长应约 10s，实际 ${settledDuration}ms`);
      } else {
        assert.ok(settledDuration > 17_500 && settledDuration <= 18_300, `extend 实测时长应约 18s，实际 ${settledDuration}ms`);
      }

      const rawCall = sidecar.createRawCalls.at(-1)!;
      assert.equal(rawCall.contentType, "application/octet-stream");
      assert.ok(rawCall.metadataLength && rawCall.metadataLength <= 256 * 1024);
      assert.equal(rawCall.contentLength, rawCall.metadataLength + statSync(srcMp4).size);
      assert.equal(rawCall.binarySha256, srcSha);
      assert.deepEqual(rawCall.binaryBytes, readFileSync(srcMp4));
      assert.equal("sourceVideoPath" in rawCall.metadata, false, "绝不能把本地文件路径序列化进元数据");
      assert.equal("images" in rawCall.metadata, false, "源视频提交 JSON 不得包含 images 字段");
      const metaParams = rawCall.metadata.parameters as Record<string, unknown>;
      assert.equal(metaParams.videoMode, mode);
      assert.equal(metaParams.sourceVideoSha256, srcSha);
      assert.equal(JSON.stringify(rawCall.metadata).includes(srcMp4), false);
    }

    // 2) 负例：非 Flow 模型（Ark）直接传或换绑 sourceVideoSlot/videoMode 必须被拒绝
    const quotesBeforeNeg = sidecar.quoteCalls.length;
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, {
        commandId: "cmd-ark-src-reject",
        spec: {
          workId: work.workId,
          title: "Ark 拒绝源视频",
          purpose: "production",
          scope: "1 条视频",
          reviewInputs: [work.reviewInput],
          inputSources: [],
          outputTarget: finalVideoTarget("Ark 拒绝"),
          maxSpend: { currency: "CNY", amountMinor: 5000 },
          operations: [{
            operationId: "op-ark-src",
            kind: "video",
            outputSlot: "video",
            inputs: [srcRef, { kind: "text", text: "换装" }],
            maxCreateAttempts: 1,
            model: arkVideoBinding,
            parameters: {
              durationSeconds: 8,
              aspectRatio: "16:9",
              resolution: "720p",
              audioMode: "native",
              sourceVideoSlot: 0,
              videoMode: "edit",
            },
          }],
          finalOutput: { operationId: "op-ark-src", outputSlot: "video" },
        },
      }),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );

    // 准备一条 Flow 源视频提案，尝试换绑到 Ark -> 拒绝（不可剥离 sourceVideoSlot/videoMode）
    const { proposal: flowSrcForRebind } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-flow-src-rebind-prep",
      spec: {
        workId: work.workId,
        title: "Flow 源视频待换绑",
        purpose: "production",
        scope: "1 条视频",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("换绑测试"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-flow-src-rebind",
          kind: "video",
          outputSlot: "video",
          inputs: [srcRef, { kind: "text", text: "换装测试" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: {
            durationSeconds: 10,
            aspectRatio: "16:9",
            resolution: "720p",
            audioMode: "native",
            sourceVideoSlot: 0,
            videoMode: "edit",
          },
        }],
        finalOutput: { operationId: "op-flow-src-rebind", outputSlot: "video" },
      },
    });
    await assert.rejects(
      () => runtime.service.rebindProposal("owner-1", flowSrcForRebind.id, {
        commandId: "cmd-rebind-src-to-ark",
        expectedDigest: flowSrcForRebind.digest,
        changes: [{ operationId: "op-flow-src-rebind", model: arkVideoBinding }],
      }),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );

    // 3) 负例：>15.1s MP4、非 MP4 (WebM)、跨会话 blob、缺 videoMode/sourceVideoSlot -> 全在调 UDS 前拒绝
    const quotesAfterRebindPrep = sidecar.quoteCalls.length;
    for (const bad of [
      { label: "over15s", ref: { kind: "blob" as const, blobId: longBlob.id, digest: longBlob.digest }, code: "CAPABILITY_UNAVAILABLE" as const },
      { label: "webm", ref: { kind: "blob" as const, blobId: webmBlob.id, digest: webmBlob.digest }, code: "CAPABILITY_UNAVAILABLE" as const },
      { label: "foreignConv", ref: { kind: "blob" as const, blobId: foreignBlob.id, digest: foreignBlob.digest }, code: "INVALID_INPUT" as const },
    ]) {
      await assert.rejects(
        () => runtime.service.prepareProposal("owner-1", conv.id, {
          commandId: `cmd-flow-src-bad-${bad.label}`,
          spec: {
            workId: work.workId,
            title: `源视频拦截-${bad.label}`,
            purpose: "production",
            scope: "1 条视频",
            reviewInputs: [work.reviewInput],
            inputSources: [],
            outputTarget: finalVideoTarget(`拦截-${bad.label}`),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: `op-src-bad-${bad.label}`,
              kind: "video",
              outputSlot: "video",
              inputs: [bad.ref, { kind: "text", text: "编辑" }],
              maxCreateAttempts: 1,
              model: flowVideoBinding,
              modelSource: "user_named",
              parameters: {
                durationSeconds: 10,
                aspectRatio: "16:9",
                resolution: "720p",
                audioMode: "native",
                sourceVideoSlot: 0,
                videoMode: "edit",
              },
            }],
            finalOutput: { operationId: `op-src-bad-${bad.label}`, outputSlot: "video" },
          },
        }),
        (err: unknown) => err instanceof AgentError && err.code === bad.code,
      );
    }
    // 3b) 直接 HTTP 绕过防护：10s 源片伪造 durationSeconds=15 或超额 hdMaxCredits=5 必须在 /quote 前拒绝
    for (const forged of [
      { label: "wrongDur15", durationSeconds: 15, hdMaxCredits: 0 },
      { label: "overHd5", durationSeconds: 10, hdMaxCredits: 5 },
    ]) {
      await assert.rejects(
        () => runtime.service.prepareProposal("owner-1", conv.id, {
          commandId: `cmd-flow-src-forged-${forged.label}`,
          spec: {
            workId: work.workId,
            title: `源视频绕过拦截-${forged.label}`,
            purpose: "production",
            scope: "1 条视频",
            reviewInputs: [work.reviewInput],
            inputSources: [],
            outputTarget: finalVideoTarget(`绕过-${forged.label}`),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: `op-src-forged-${forged.label}`,
              kind: "video",
              outputSlot: "video",
              inputs: [srcRef, { kind: "text", text: "换装" }],
              maxCreateAttempts: 1,
              model: flowVideoBinding,
              modelSource: "user_named",
              parameters: {
                durationSeconds: forged.durationSeconds,
                aspectRatio: "16:9",
                resolution: "720p",
                audioMode: "native",
                sourceVideoSlot: 0,
                videoMode: "edit",
                hdMaxCredits: forged.hdMaxCredits,
              },
            }],
            finalOutput: { operationId: `op-src-forged-${forged.label}`, outputSlot: "video" },
          },
        }),
        (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
      );
    }
    // 普通文生 10s 仍被拒绝（仅源视频放开 1..15 整数秒，普通模式保持 15s / 旧 8s）
    await assert.rejects(
      () => runtime.service.prepareProposal("owner-1", conv.id, {
        commandId: "cmd-flow-t2v-10s-reject",
        spec: {
          workId: work.workId,
          title: "普通文生10s拦截",
          purpose: "production",
          scope: "1 条视频",
          reviewInputs: [work.reviewInput],
          inputSources: [],
          outputTarget: finalVideoTarget("普通10s"),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "op-t2v-10s",
            kind: "video",
            outputSlot: "video",
            inputs: [{ kind: "text", text: "普通文生十秒不得放行" }],
            maxCreateAttempts: 1,
            model: flowVideoBinding,
            modelSource: "user_named",
            parameters: { durationSeconds: 10, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "op-t2v-10s", outputSlot: "video" },
        },
      }),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );
    assert.equal(sidecar.quoteCalls.length, quotesAfterRebindPrep, "超长/非MP4/跨会话/伪造时长或超额高清/普通10s均不得触发任何 /quote");

    // 4) 客户端边界直测：元数据超 256 KiB 或源视频 SHA-256 不匹配均在发往 UDS 前拒绝，绝不建任务
    const directClient = new FlowBrowserUdsClient({ socketPath: sidecar.socketPath });
    const rawCountBeforeDirect = sidecar.createRawCalls.length;
    await assert.rejects(
      () => directClient.createTask({
        attemptId: "att-oversize-meta",
        channel: "flow_video",
        modelId: "omni-flash-1.2",
        prompt: "x".repeat(260 * 1024),
        parameters: { modelId: "omni-flash-1.2", videoMode: "edit", sourceVideoSha256: srcSha },
        outputCount: 1,
        quoteId: "qt-direct-1",
        maxCredits: 20,
        unit: "flow_video_credits",
        sourceVideoPath: srcMp4,
      }),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT" && /256 KiB/.test(err.message),
    );
    await assert.rejects(
      () => directClient.createTask({
        attemptId: "att-sha-mismatch",
        channel: "flow_video",
        modelId: "omni-flash-1.2",
        prompt: "编辑镜头",
        parameters: { modelId: "omni-flash-1.2", videoMode: "edit", sourceVideoSha256: "f".repeat(64) },
        outputCount: 1,
        quoteId: "qt-direct-2",
        maxCredits: 20,
        unit: "flow_video_credits",
        sourceVideoPath: srcMp4,
      }),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT" && /SHA-256/.test(err.message),
    );
    assert.equal(sidecar.createRawCalls.length, rawCountBeforeDirect);

    // 5) 向后兼容：纯文本视频与 Flow Music 沿用原 JSON 协议，不附带 imageInputs/videoMode/sourceVideoSha256/images
    const { proposal: textOnlyProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-flow-text-compat",
      spec: {
        workId: work.workId,
        title: "纯文本兼容",
        purpose: "production",
        scope: "1 条纯文本视频",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("纯文本兼容"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-text-compat",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "清晨雾林红缆车" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "op-text-compat", outputSlot: "video" },
      },
    });
    const textQuoteParams = sidecar.quoteCalls.at(-1)!.parameters as Record<string, unknown>;
    assert.equal("imageInputs" in textQuoteParams, false);
    assert.equal("videoMode" in textQuoteParams, false);
    assert.equal("sourceVideoSha256" in textQuoteParams, false);
    const { run: textRun } = runtime.service.acceptProposal("owner-1", textOnlyProposal.id, {
      commandId: "cmd-accept-text-compat",
      proposalDigest: textOnlyProposal.digest,
    });
    const textDone = await runUntilTerminal(runtime, textRun.id);
    assert.equal(textDone.state, "succeeded", textDone.issue?.message);
    const textRaw = sidecar.createRawCalls.at(-1)!;
    assert.equal(textRaw.contentType, "application/json");
    assert.equal("images" in textRaw.metadata, false);
    assert.equal("sourceVideoPath" in textRaw.metadata, false);
    const textTaskParams = textRaw.metadata.parameters as Record<string, unknown>;
    assert.equal("imageInputs" in textTaskParams, false);
    assert.equal("videoMode" in textTaskParams, false);
    assert.equal("sourceVideoSha256" in textTaskParams, false);
    assert.ok(quotesBeforeNeg >= 0);

    const { proposal: musicProposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-flow-music-compat",
      spec: {
        workId: work.workId,
        title: "音乐兼容",
        purpose: "draft",
        scope: "1 首配乐",
        reviewInputs: [],
        inputSources: [],
        outputTarget: null,
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-music-compat",
          kind: "music",
          outputSlot: "bgm",
          inputs: [{ kind: "text", text: "温暖钢琴轻音乐" }],
          maxCreateAttempts: 1,
          model: flowMusicBinding,
          modelSource: "user_named",
          parameters: { format: "wav", instrumental: true, durationSeconds: 15 },
        }],
        finalOutput: { operationId: "op-music-compat", outputSlot: "bgm" },
      },
    });
    const { run: musicRun } = runtime.service.acceptProposal("owner-1", musicProposal.id, {
      commandId: "cmd-accept-music-compat",
      proposalDigest: musicProposal.digest,
    });
    const musicDone = await runUntilTerminal(runtime, musicRun.id);
    assert.equal(musicDone.state, "succeeded", musicDone.issue?.message);
    const musicRaw = sidecar.createRawCalls.at(-1)!;
    assert.equal(musicRaw.contentType, "application/json");
    assert.equal("images" in musicRaw.metadata, false);
    assert.equal("sourceVideoPath" in musicRaw.metadata, false);
  });

  it("Flow 视频下载选项与前后余额完整透传至 Run.usage.flow，过滤非法选项，且 Flow Music 422 CAPABILITY_UNAVAILABLE 不误报缺少报价", async t => {
    // 1) FlowBrowserUdsClient 任务审计字段解析与非法/跨渠道 downloadOption 过滤
    let mockStatus = 200;
    let mockBody: Record<string, unknown> = {};
    t.mock.method(http, "request", (_options: http.RequestOptions, receive: (res: Readable) => void) =>
      Object.assign(new EventEmitter(), {
        setTimeout() {},
        end() { receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(mockBody))]), { statusCode: mockStatus })); },
      }));
    const client = new FlowBrowserUdsClient({ socketPath: "/unused.sock" });

    mockStatus = 200;
    mockBody = {
      attemptId: "att-audit-1",
      taskId: "tile-audit-1",
      channel: "flow_video",
      unit: "flow_video_credits",
      state: "succeeded",
      creditsQuoted: 60,
      creditsSpent: 65,
      downloadOption: "720p_original",
      observedBalanceBefore: 10000,
      downloadBalanceBefore: 9940,
      observedBalanceAfter: 9935,
      observedBalanceDelta: -65,
    };
    const parsedVideo = await client.getTask("att-audit-1", "flow_video");
    assert.equal(parsedVideo.downloadOption, "720p_original");
    assert.equal(parsedVideo.observedBalanceBefore, 10000);
    assert.equal(parsedVideo.downloadBalanceBefore, 9940);
    assert.equal(parsedVideo.observedBalanceAfter, 9935);
    assert.equal("creditsSpent" in parsedVideo, false, "不得从侧车回执透传猜测扣费 creditsSpent");

    // 非法占位值（已移除的 1080p_authorized_upscale）与音乐渠道 downloadOption 必须被剔除
    mockBody = { ...mockBody, downloadOption: "1080p_authorized_upscale" };
    assert.equal((await client.getTask("att-audit-1", "flow_video")).downloadOption, undefined);
    mockBody = {
      attemptId: "att-music-1",
      channel: "flow_music",
      unit: "flow_music_credits",
      state: "succeeded",
      downloadOption: "720p_original",
    };
    assert.equal((await client.getTask("att-music-1", "flow_music")).downloadOption, undefined);

    // 2) Flow Music Side chat 复现：HTTP 422 CAPABILITY_UNAVAILABLE 返回明确入口未识别与保稿提示，绝不报「没有报价」
    mockStatus = 422;
    mockBody = {
      code: "CAPABILITY_UNAVAILABLE",
      notSubmitted: true,
      message: "Flow Music Side chat view detected; Producer entry unrecognized",
    };
    await assert.rejects(
      () => client.quote({
        channel: "flow_music",
        modelId: "lyria-3-pro",
        prompt: "Warm acoustic coffee morning instrumental",
        parameters: { durationSeconds: 30, format: "wav", sampleRateHz: 48000, instrumental: true },
        outputCount: 1,
      }),
      (err: unknown) => {
        assert.ok(err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE");
        assert.doesNotMatch(err.message, /报价/, `Side chat 未识别入口不得误报缺少报价：${err.message}`);
        assert.match(err.message, /创作入口|Lyria/);
        assert.match(err.message, /已保留页面草稿/);
        assert.match(err.message, /无任何扣费或提交/);
        assert.match(err.message, /Producer|免费/);
        return true;
      },
    );

    // 3) 端到端 Run.usage.flow 透传：保留实测 720p 尺寸、透传 downloadOption 与前后余额，不填猜测 creditsSpent
    const setup = await offlineVideo(t);
    const clip720 = await longClip("1280x720");
    setup.spec.operations[0]!.parameters = {
      durationSeconds: 15,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
    };
    setup.flowClient.quote = async req => ({
      channel: req.channel,
      quoteId: "qt-audit-15s",
      credits: 60,
      maxCredits: 60,
      unit: "flow_video_credits",
      outputCount: 1,
      inputDigest: flowQuoteInputDigest(req),
      observedBalance: 10000,
    });
    setup.flowClient.createTask = async req => ({
      attemptId: req.attemptId,
      taskId: "tile-audit-15s",
      channel: req.channel,
      unit: req.unit,
      state: "succeeded",
      creditsQuoted: 60,
      observedBalanceBefore: 10000,
      downloadBalanceBefore: 9940,
      observedBalanceAfter: 9935,
      observedBalanceDelta: -65,
      downloadOption: "720p_original",
      mediaSha256: clip720.sha256,
      contentType: "video/mp4",
    });
    setup.flowClient.downloadMedia = async () => clip720;
    const { proposal } = await setup.runtime.service.prepareProposal(setup.ownerId, setup.conversationId, {
      commandId: "cmd-prep-audit",
      spec: setup.spec,
    });
    const accepted = setup.runtime.service.acceptProposal(setup.ownerId, proposal.id, {
      commandId: "cmd-accept-audit",
      proposalDigest: proposal.digest,
    });
    for (let i = 0; i < 12 && setup.runtime.service.getRun(setup.ownerId, accepted.run.id).state !== "succeeded"; i++) {
      await setup.runtime.worker!.pollOnce();
    }
    const settled = setup.runtime.service.getRun(setup.ownerId, accepted.run.id);
    assert.equal(settled.state, "succeeded", JSON.stringify(settled.issue));
    assert.equal(validatorFor("Run")(settled).ok, true, "Run 应通过冻结契约校验");
    const usage = settled.operations[0]!.usage!;
    assert.equal(usage.resolution, "720p");
    assert.equal(usage.width, 1280);
    assert.equal(usage.height, 720);
    assert.equal("creditsSpent" in usage, false);
    assert.equal(usage.flow?.downloadOption, "720p_original");
    assert.equal(usage.flow?.observedBalanceBefore, 10000);
    assert.equal(usage.flow?.downloadBalanceBefore, 9940);
    assert.equal(usage.flow?.observedBalanceAfter, 9935);
    assert.equal(usage.observedBalanceDelta, -65);
  });

  it("hdMaxCredits 规则、输入摘要签入、1080p_credits 授权收尾、4K 拒收、老冻结单不隐式扣点与卡内换绑", async t => {
    // 1) 官方 Omni 1.2 Flash 高清预算规则：15s=5, 8s=0，未知型号或时长返回 null；运行时 Schema 守 0..5 与缺省兼容
    assert.equal(flowVideoHdMaxCredits("omni-flash-1.2", 15), 5);
    assert.equal(flowVideoHdMaxCredits("omni-flash-1.2", 8), 0);
    assert.equal(flowVideoHdMaxCredits("omni-flash-1.2", 12), null);
    assert.equal(flowVideoHdMaxCredits("unknown-model", 15), null);
    const validateVideoParams = validatorFor("VideoParameters");
    assert.deepEqual(validateVideoParams({ durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" }), { ok: true });
    assert.deepEqual(validateVideoParams({ durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 0 }), { ok: true });
    assert.deepEqual(validateVideoParams({ durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 }), { ok: true });
    assert.equal(validateVideoParams({ durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 6 }).ok, false);
    assert.equal(validateVideoParams({ durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: -1 }).ok, false);

    // 2) 参数校验器：允许老单缺省、15s=5/0、8s=0；拒绝超额/非法与非 Flow 通道传 hdMaxCredits
    const profile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
    const validateFlow = flowVideoValidator(profile);
    const sampleOp = (durationSeconds: number, hdMaxCredits?: number): OperationRequest => ({
      operationId: "v1",
      outputSlot: "clip",
      kind: "video",
      model: bindFlowVideo(profile, "conn-flow"),
      inputs: [{ kind: "text", text: "海浪拍岸" }],
      maxCreateAttempts: 1,
      parameters: {
        durationSeconds,
        aspectRatio: "16:9",
        resolution: "720p",
        audioMode: "native",
        ...(hdMaxCredits !== undefined ? { hdMaxCredits } : {}),
      },
    });
    validateFlow(sampleOp(15));
    validateFlow(sampleOp(15, 5));
    validateFlow(sampleOp(15, 3));
    validateFlow(sampleOp(15, 0));
    validateFlow(sampleOp(8));
    validateFlow(sampleOp(8, 0));
    assert.throws(
      () => validateFlow(sampleOp(15, 6)),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT" && !err.message.includes("hdMaxCredits"),
    );
    assert.throws(
      () => validateFlow(sampleOp(15, -1)),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT" && !err.message.includes("hdMaxCredits"),
    );
    assert.throws(
      () => validateFlow(sampleOp(8, 1)),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT" && !err.message.includes("hdMaxCredits"),
    );
    assert.throws(
      () => validateRangedVideoParameters(
        { durationSecondsMin: 5, durationSecondsMax: 15, aspectRatio: "16:9", resolution: "720p", audioModes: ["none", "native"] },
        { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 },
        "Seedance",
      ),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT" && !err.message.includes("hdMaxCredits") && /高清额外积分预算/.test(err.message),
    );

    // 3) 输入摘要签入：旧请求缺省 hdMaxCredits 保持原摘要；有值时绑定摘要防篡改
    const baseReq = {
      channel: "flow_video" as const,
      modelId: "omni-flash-1.2",
      prompt: "清晨海岸光线",
      parameters: { modelId: "omni-flash-1.2", durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
    };
    const digestLegacy = flowQuoteInputDigest(baseReq);
    const digestHd5 = flowQuoteInputDigest({ ...baseReq, parameters: { ...baseReq.parameters, hdMaxCredits: 5 } });
    const digestHd0 = flowQuoteInputDigest({ ...baseReq, parameters: { ...baseReq.parameters, hdMaxCredits: 0 } });
    assert.notEqual(digestHd5, digestLegacy);
    assert.notEqual(digestHd0, digestLegacy);
    assert.notEqual(digestHd5, digestHd0);

    // 4) UDS 客户端解析 1080p_credits（视频合法、音乐剔除、非受控枚举剔除）
    let mockBody: Record<string, unknown> = {
      attemptId: "att-hd-1",
      taskId: "tile-hd-1",
      channel: "flow_video",
      unit: "flow_video_credits",
      state: "succeeded",
      downloadOption: "1080p_credits",
    };
    t.mock.method(http, "request", (_options: http.RequestOptions, receive: (res: Readable) => void) =>
      Object.assign(new EventEmitter(), {
        setTimeout() {},
        end() { receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(mockBody))]), { statusCode: 200 })); },
      }));
    const client = new FlowBrowserUdsClient({ socketPath: "/unused.sock" });
    assert.equal((await client.getTask("att-hd-1", "flow_video")).downloadOption, "1080p_credits");
    mockBody = { ...mockBody, channel: "flow_music", unit: "flow_music_credits", downloadOption: "1080p_credits" };
    assert.equal((await client.getTask("att-hd-1", "flow_music")).downloadOption, undefined);

    // 5) 卡内换绑参数投影：非 Flow -> Flow 附 hdMaxCredits；Flow -> 万相剥离；老 Flow 留在 Flow 不隐式加
    const flowModel = bindFlowVideo(profile, "conn-flow");
    const wanModel: ModelBinding = { providerId: "wan", modelId: "wan3.0-video", connectionId: "conn-wan", configurationRevisionId: "cfg-wan" };
    const enteredFlow = reboundFlowVideoParameters("ark", { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" }, flowModel);
    assert.equal(enteredFlow.hdMaxCredits, 5);
    const leftFlow = reboundFlowVideoParameters("flow-browser", { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1, hdMaxCredits: 5 }, wanModel);
    assert.equal("hdMaxCredits" in leftFlow, false);
    assert.equal("outputCount" in leftFlow, false);
    assert.equal(leftFlow.resolution, "720P");
    const legacyStayedFlow = reboundFlowVideoParameters("flow-browser", { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 }, flowModel);
    assert.equal("hdMaxCredits" in legacyStayedFlow, false, "老冻结单留 Flow 时不得隐式新增 hdMaxCredits");

    // 6) 端到端新 15s hdMaxCredits=5：分开披露报价与高清预算、透传 hdMaxCredits、验收 1080p_credits，并拒绝 4K
    const setup = await offlineVideo(t);
    const clip1080 = await longClip("1920x1080");
    const seenQuotes: FlowQuoteRequest[] = [];
    const seenTasks: FlowCreateTaskRequest[] = [];
    setup.spec.operations[0]!.parameters = {
      durationSeconds: 15,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
      hdMaxCredits: 5,
    };
    setup.flowClient.quote = async req => {
      seenQuotes.push(req);
      return {
        channel: req.channel,
        quoteId: `qt-hd-${seenQuotes.length}`,
        credits: 60,
        maxCredits: 60,
        unit: "flow_video_credits",
        outputCount: 1,
        inputDigest: flowQuoteInputDigest(req),
        observedBalance: 1000,
      };
    };
    setup.flowClient.createTask = async req => {
      seenTasks.push(req);
      return {
        attemptId: req.attemptId,
        taskId: `tile-hd-${seenTasks.length}`,
        channel: req.channel,
        unit: req.unit,
        state: "succeeded",
        creditsQuoted: 60,
        observedBalanceBefore: 1000,
        downloadBalanceBefore: 940,
        observedBalanceAfter: 935,
        observedBalanceDelta: -65,
        downloadOption: "1080p_credits",
        mediaSha256: clip1080.sha256,
        contentType: "video/mp4",
      };
    };
    setup.flowClient.downloadMedia = async () => clip1080;

    const { proposal } = await setup.runtime.service.prepareProposal(setup.ownerId, setup.conversationId, {
      commandId: "cmd-prep-hd-5",
      spec: setup.spec,
    });
    assert.equal(seenQuotes[0]?.parameters.hdMaxCredits, 5);
    assert.match(proposal.priceDisclosure, /60 flow_video_credits/);
    assert.match(proposal.priceDisclosure, /本镜最多另用 5 flow_video_credits/);
    assert.match(proposal.priceDisclosure, /原片保留在官方项目/);
    assert.equal(proposal.priceDisclosure.includes("hdMaxCredits"), false, "面向用户的披露文不得暴露 hdMaxCredits");
    assert.equal((proposal.priceDisclosure.match(/独立核算/g) ?? []).length, 1, "Flow 视频披露文不得重复出现独立核算说明");

    // 6a) Flow Music 未标价提案披露去重：保留单位/扣点未知/确认一次/核对余额差，但不逐字重复
    const flowMusicBinding = connectedMediaPool(setup.runtime.database, await localRenderAvailability()).models.find(
      m => m.binding.providerId === "flow-browser" && m.kind === "music",
    )?.binding;
    assert.ok(flowMusicBinding);
    const prevMusicQuote = setup.flowClient.quote;
    setup.flowClient.quote = async req => ({
      channel: "flow_music",
      quoteId: "qt-music-unpriced-dedup",
      credits: null,
      maxCredits: null,
      unit: "flow_music_credits",
      outputCount: 1,
      observedBalance: 500,
      expiresAt: "2026-12-03T18:00:00.000Z",
      inputDigest: flowQuoteInputDigest(req),
    });
    const { proposal: unpricedMusicProposal } = await setup.runtime.service.prepareProposal(setup.ownerId, setup.conversationId, {
      commandId: "cmd-prep-music-unpriced-dedup",
      spec: {
        workId: setup.spec.workId,
        title: "咖啡馆纯音乐",
        purpose: "draft",
        scope: "单曲未标价配乐",
        reviewInputs: [],
        inputSources: [],
        outputTarget: null,
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "music-dedup-1",
          kind: "music",
          outputSlot: "audio",
          model: flowMusicBinding,
          inputs: [{ kind: "text", text: "温暖原声吉他轻音乐" }],
          maxCreateAttempts: 1,
          parameters: { format: "wav", outputCount: 1 },
        }],
        finalOutput: { operationId: "music-dedup-1", outputSlot: "audio" },
      },
    });
    setup.flowClient.quote = prevMusicQuote;
    assert.match(unpricedMusicProposal.priceDisclosure, /flow_music_credits/);
    assert.match(unpricedMusicProposal.priceDisclosure, /本次扣点未知/);
    assert.equal((unpricedMusicProposal.priceDisclosure.match(/核对余额差/g) ?? []).length, 1, "未标价音乐披露文不得重复“核对余额差”");
    assert.equal((unpricedMusicProposal.priceDisclosure.match(/提交一次/g) ?? []).length, 1, "未标价音乐披露文不得重复“提交一次”");
    assert.equal((unpricedMusicProposal.priceDisclosure.match(/独立核算/g) ?? []).length, 1, "未标价音乐披露文不得重复“独立核算”");

    // 6b) 多镜 + 页面固定多份（outputCount=2）：按每镜与全镜总计披露且不低报，保留原有技术 ID flow-lyria 且无无证据 Lyria 版本标示
    const multiSpec = structuredClone(setup.spec);
    const baseVideoOp = multiSpec.operations[0]!;
    assert.equal(baseVideoOp.kind, "video");
    multiSpec.operations = [
      { ...baseVideoOp, operationId: "v-shot-1", outputSlot: "clip-1", parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
      { ...baseVideoOp, operationId: "v-shot-2", outputSlot: "clip-2", inputs: [{ kind: "text", text: "第2镜：红缆车穿过山谷到达站点" }], parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
    ];
    multiSpec.finalOutput = { operationId: "v-shot-2", outputSlot: "clip-2" };
    const prevQuote = setup.flowClient.quote;
    setup.flowClient.quote = async req => ({
      channel: req.channel,
      quoteId: `qt-multi-${seenQuotes.push(req)}`,
      credits: 60,
      maxCredits: 60,
      unit: "flow_video_credits",
      outputCount: 2,
      inputDigest: flowQuoteInputDigest(req),
      observedBalance: 1000,
    });
    const { proposal: multiProposal } = await setup.runtime.service.prepareProposal(setup.ownerId, setup.conversationId, {
      commandId: "cmd-prep-hd-multi-2x2",
      spec: multiSpec,
    });
    // 6b-dup) 同名多镜（复用同一原修订描述）核价前即拦住且零报价，避免首条扣分后第二条无法区分结果，文案不暴露内部字段
    const dupSpec = structuredClone(multiSpec);
    dupSpec.operations[1] = { ...dupSpec.operations[1]!, inputs: structuredClone(baseVideoOp.inputs) };
    const quotesBeforeDup = seenQuotes.length;
    await assert.rejects(
      () => setup.runtime.service.prepareProposal(setup.ownerId, setup.conversationId, {
        commandId: "cmd-prep-hd-multi-dup",
        spec: dupSpec,
      }),
      (err: Error) => {
        assert.match(err.message, /第 1 镜和第 2 镜的描述相同，Frame 在 Flow 里无法准确区分同名结果/);
        assert.doesNotMatch(err.message, /v-shot-|operationId|slot|kind=/i);
        return true;
      },
    );
    assert.equal(seenQuotes.length, quotesBeforeDup, "同名多镜应在首次核价前拦截，零报价调用");
    setup.flowClient.quote = prevQuote;
    assert.match(multiProposal.priceDisclosure, /120 flow_video_credits/);
    assert.match(multiProposal.priceDisclosure, /每镜最多另用 5 flow_video_credits，共 2 镜合计最多另用 10 flow_video_credits/);
    assert.match(multiProposal.priceDisclosure, /单次页面产出多条时仅对选定入库的 1 条尝试 1080p/);
    assert.equal(multiProposal.priceDisclosure.includes("hdMaxCredits"), false);
    const dirListing = await listAvailableProviderModels(setup.runtime.database, "conn-flow-browser");
    const musicEntry = dirListing.models.find(m => m.id === "flow-lyria");
    assert.ok(musicEntry && musicEntry.kinds.includes("music"));
    assert.equal(musicEntry.name, "Flow Music");

    const accepted = setup.runtime.service.acceptProposal(setup.ownerId, proposal.id, {
      commandId: "cmd-accept-hd-5",
      proposalDigest: proposal.digest,
    });
    for (let i = 0; i < 12 && setup.runtime.service.getRun(setup.ownerId, accepted.run.id).state !== "succeeded"; i++) {
      await setup.runtime.worker!.pollOnce();
    }
    const settled = setup.runtime.service.getRun(setup.ownerId, accepted.run.id);
    assert.equal(settled.state, "succeeded", JSON.stringify(settled.issue));
    assert.equal(validatorFor("Run")(settled).ok, true);
    assert.equal(seenTasks[0]?.parameters.hdMaxCredits, 5);
    const usage = settled.operations[0]!.usage!;
    assert.equal(usage.width, 1920);
    assert.equal(usage.height, 1080);
    assert.equal(usage.resolution, "1080p");
    assert.equal(usage.flow?.downloadOption, "1080p_credits");
    assert.equal(usage.flow?.creditsQuoted, 60);
    assert.equal(usage.flow?.downloadBalanceBefore, 940);
    assert.equal(usage.flow?.observedBalanceAfter, 935);
    assert.equal(usage.observedBalanceDelta, -65);

    // 7) 老请求缺省 hdMaxCredits：不向侧车传 hdMaxCredits，不隐式授权，且拒把未授权单标成 1080p_credits
    const legacySpec = structuredClone(setup.spec);
    legacySpec.operations[0]!.parameters = {
      durationSeconds: 15,
      aspectRatio: "16:9",
      resolution: "720p",
      audioMode: "native",
    };
    const { proposal: legacyProposal } = await setup.runtime.service.prepareProposal(setup.ownerId, setup.conversationId, {
      commandId: "cmd-prep-legacy-no-hd",
      spec: legacySpec,
    });
    assert.equal("hdMaxCredits" in seenQuotes[seenQuotes.length - 1]!.parameters, false, "旧请求缺省 hdMaxCredits 时不得传给侧车");
    assert.match(legacyProposal.priceDisclosure, /未授权额外高清积分/);
    const legacyAccepted = setup.runtime.service.acceptProposal(setup.ownerId, legacyProposal.id, {
      commandId: "cmd-accept-legacy-no-hd",
      proposalDigest: legacyProposal.digest,
    });
    for (let i = 0; i < 12 && setup.runtime.service.getRun(setup.ownerId, legacyAccepted.run.id).state !== "succeeded"; i++) {
      await setup.runtime.worker!.pollOnce();
    }
    const legacySettled = setup.runtime.service.getRun(setup.ownerId, legacyAccepted.run.id);
    assert.equal(legacySettled.state, "succeeded", JSON.stringify(legacySettled.issue));
    assert.equal("hdMaxCredits" in seenTasks[1]!.parameters, false);
    assert.equal(legacySettled.operations[0]!.usage?.flow?.downloadOption, undefined, "老冻结单不得标成已授权 1080p_credits");
    assert.equal(legacySettled.operations[0]!.usage?.width, 1920);
    assert.equal(legacySettled.operations[0]!.usage?.height, 1080);

    // 8) 即使带 hdMaxCredits=5，返回 4K（3840x2160）仍严格拒收
    const clip4k = await longClip("3840x2160");
    setup.flowClient.createTask = async req => ({
      attemptId: req.attemptId,
      taskId: "tile-4k-reject",
      channel: req.channel,
      unit: req.unit,
      state: "succeeded",
      creditsQuoted: 60,
      downloadOption: "1080p_credits",
      mediaSha256: clip4k.sha256,
      contentType: "video/mp4",
    });
    setup.flowClient.downloadMedia = async () => clip4k;
    const { proposal: fourKProposal } = await setup.runtime.service.prepareProposal(setup.ownerId, setup.conversationId, {
      commandId: "cmd-prep-4k-reject",
      spec: setup.spec,
    });
    const fourKAccepted = setup.runtime.service.acceptProposal(setup.ownerId, fourKProposal.id, {
      commandId: "cmd-accept-4k-reject",
      proposalDigest: fourKProposal.digest,
    });
    for (let i = 0; i < 12 && setup.runtime.service.getRun(setup.ownerId, fourKAccepted.run.id).state !== "failed"; i++) {
      await setup.runtime.worker!.pollOnce();
    }
    const fourKRun = setup.runtime.service.getRun(setup.ownerId, fourKAccepted.run.id);
    assert.equal(fourKRun.state, "failed");
    assert.match(fourKRun.issue?.message ?? "", /3840×2160|尺寸/);
  });

  it("长期未变化远端 Flow unknown 按有界退避释锁，不抢占新镜且不拖慢正常任务、取消、重登与非 Flow 恢复", async t => {
    let nowMs = Date.parse("2026-12-03T14:00:00.000Z");
    const clock = () => new Date(nowMs).toISOString();
    const stepMs = (deltaMs: number) => { nowMs += deltaMs; };

    const { runtime, flowClient, ownerId, conversationId, spec } = await offlineVideo(t, clock);
    const baseOp = spec.operations[0]!;
    assert.equal(baseOp.kind, "video");
    baseOp.parameters.durationSeconds = 15;
    const clip = await longClip("1920x1080");

    const flowQueryTimes = new Map<string, number[]>();
    const flowCreateOrder: string[] = [];
    const flowCancelIds: string[] = [];
    const runStateByAttempt = new Map<string, "unknown" | "auth_required" | "submitted" | "succeeded">();
    let quoteSeq = 0;

    flowClient.quote = async req => ({
      channel: req.channel,
      quoteId: `qt-backoff-${++quoteSeq}`,
      credits: 24,
      maxCredits: 24,
      unit: "flow_video_credits",
      outputCount: 1,
      inputDigest: flowQuoteInputDigest(req),
    });
    flowClient.createTask = async req => {
      flowCreateOrder.push(req.attemptId);
      const mode = runStateByAttempt.get("next-create") ?? "unknown";
      runStateByAttempt.set(req.attemptId, mode);
      if (mode === "succeeded") {
        return {
          attemptId: req.attemptId,
          taskId: `tile-${req.attemptId}`,
          channel: req.channel,
          unit: req.unit,
          state: "succeeded",
          creditsQuoted: 24,
          mediaSha256: clip.sha256,
          contentType: "video/mp4",
        };
      }
      return {
        attemptId: req.attemptId,
        ...(mode === "submitted" ? { taskId: `tile-${req.attemptId}` } : {}),
        channel: req.channel,
        unit: req.unit,
        state: mode === "submitted" ? "submitted" : "unknown",
        creditsQuoted: 24,
        ...(mode === "auth_required" ? { code: "AUTH_REQUIRED" as const } : {}),
      };
    };
    flowClient.getTask = async (attemptId, channel) => {
      assert.equal(channel, "flow_video");
      const list = flowQueryTimes.get(attemptId) ?? [];
      list.push(nowMs);
      flowQueryTimes.set(attemptId, list);
      const mode = runStateByAttempt.get(attemptId) ?? "unknown";
      if (mode === "succeeded") {
        return {
          attemptId,
          taskId: `tile-${attemptId}`,
          channel,
          unit: "flow_video_credits",
          state: "succeeded",
          creditsQuoted: 24,
          mediaSha256: clip.sha256,
          contentType: "video/mp4",
        };
      }
      if (mode === "submitted") {
        return {
          attemptId,
          taskId: `tile-${attemptId}`,
          channel,
          unit: "flow_video_credits",
          state: "submitted",
          creditsQuoted: 24,
        };
      }
      if (mode === "auth_required") {
        return {
          attemptId,
          channel,
          unit: "flow_video_credits",
          state: "auth_required",
          code: "AUTH_REQUIRED",
          notSubmitted: false,
        };
      }
      return {
        attemptId,
        channel,
        unit: "flow_video_credits",
        state: "unknown",
        code: "MEDIA_UNAVAILABLE",
      };
    };
    flowClient.cancelTask = async attemptId => {
      flowCancelIds.push(attemptId);
      return {
        attemptId,
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "cancelled",
        notSubmitted: false,
      };
    };
    flowClient.downloadMedia = async () => clip;

    const acceptShot = async (cmdSuffix: string, mode: "unknown" | "auth_required" | "submitted" | "succeeded") => {
      const work = seedConfirmedWork(
        runtime.database,
        clock(),
        { ownerId, conversationId },
        `独立镜头 ${cmdSuffix}`,
      );
      assert.equal(work.content.kind, "artifact_revision");
      const shotSpec = structuredClone(spec);
      shotSpec.workId = work.workId;
      shotSpec.reviewInputs = [work.reviewInput];
      shotSpec.inputSources = [work.content];
      shotSpec.operations[0]!.inputs = [work.content];
      const { proposal } = await runtime.service.prepareProposal(ownerId, conversationId, {
        commandId: `cmd-prep-${cmdSuffix}`,
        spec: shotSpec,
      });
      runStateByAttempt.set("next-create", mode);
      return runtime.service.acceptProposal(ownerId, proposal.id, {
        commandId: `cmd-acc-${cmdSuffix}`,
        proposalDigest: proposal.digest,
      }).run;
    };

    // 1) 长期未变化 Flow unknown（auth_required）：前 2 次 query 立即，之后按 3s->6s->12s->20s 有界退避，绝不 1Hz 抢锁
    const stuckRun = await acceptShot("stuck-auth", "auth_required");
    await runtime.worker!.pollOnce(); // submit -> unknown
    const stuckAttemptId = flowCreateOrder[0]!;
    assert.equal(runtime.service.getRun(ownerId, stuckRun.id).state, "unknown");
    const t0 = nowMs;
    for (let sec = 1; sec <= 45; sec++) {
      stepMs(1_000);
      await runtime.worker!.pollOnce();
    }
    const queriedOffsetsSec = (flowQueryTimes.get(stuckAttemptId) ?? []).map(ts => Math.round((ts - t0) / 1000));
    // sec=1 (streak1,0s), sec=2 (streak2,0s), sec=3 (streak3,+3s->6), sec=6 (streak4,+6s->12),
    // sec=12 (streak5,+12s->24), sec=24 (streak6,+20s->44), sec=44 (streak7,+20s->64)
    assert.deepEqual(queriedOffsetsSec, [1, 2, 3, 6, 12, 24, 44], "应按有界退避释锁而非 1Hz 45 次抢锁");
    assert.equal(flowCreateOrder.length, 1, "unknown 期间严禁重复提交");

    // 2) 新镜头 queued 在老 unknown 存在期间立即优先执行并完成，不被老 unknown 抢占
    const freshRun = await acceptShot("fresh-shot", "succeeded");
    stepMs(1_000);
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, freshRun.id).state, "succeeded");

    // 3) 正常 running（submitted）Flow 任务不受退避影响，每次 1Hz 轮询都立即跟进，且完成后收敛
    const runningRun = await acceptShot("normal-running", "submitted");
    stepMs(1_000);
    await runtime.worker!.pollOnce(); // submit -> submitted(running)
    const runningAttemptId = flowCreateOrder.at(-1)!;
    assert.equal(runtime.service.getRun(ownerId, runningRun.id).state, "running");
    for (let i = 0; i < 4; i++) {
      stepMs(1_000);
      await runtime.worker!.pollOnce();
    }
    assert.equal((flowQueryTimes.get(runningAttemptId) ?? []).length, 4, "正常 running 任务不得被退避拖慢");
    runStateByAttempt.set(runningAttemptId, "succeeded");
    stepMs(1_000);
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, runningRun.id).state, "succeeded");

    // 4) 用户重新登录后，原 stuckRun 在下一次到期轮询发现状态恢复（先变 submitted 再 succeeded），立即清空退避并收敛
    const beforeReloginQueries = (flowQueryTimes.get(stuckAttemptId) ?? []).length;
    runStateByAttempt.set(stuckAttemptId, "submitted");
    stepMs(20_000); // 推进到下一次有界退避窗口（<=20s）
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, stuckRun.id).state, "running");
    assert.equal((flowQueryTimes.get(stuckAttemptId) ?? []).length, beforeReloginQueries + 1);
    runStateByAttempt.set(stuckAttemptId, "succeeded");
    stepMs(1_000); // 恢复后 1s 内即收敛，无残留退避
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, stuckRun.id).state, "succeeded");

    // 5) 退避中的 Flow unknown 收到用户 cancel_requested 时，0 延迟立即清除退避执行 query+cancel
    const cancelTarget = await acceptShot("cancel-while-backed-off", "unknown");
    await runtime.worker!.pollOnce(); // submit -> unknown
    const cancelAttemptId = flowCreateOrder.at(-1)!;
    for (let i = 0; i < 4; i++) {
      stepMs(1_000);
      await runtime.worker!.pollOnce();
    }
    const queriesBeforeCancel = (flowQueryTimes.get(cancelAttemptId) ?? []).length;
    // 此时处于 3s 退避窗内，推进 1s 不触发普通轮询
    stepMs(1_000);
    await runtime.worker!.pollOnce();
    assert.equal((flowQueryTimes.get(cancelAttemptId) ?? []).length, queriesBeforeCancel);
    // 发起 cancelRun：无需等待退避到期，下一次 pollOnce 立即响应
    const curRun = runtime.service.getRun(ownerId, cancelTarget.id);
    runtime.service.cancelRun(ownerId, cancelTarget.id, {
      commandId: "cmd-cancel-backed-off",
      expectedRevision: curRun.revision,
    });
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, cancelTarget.id).state, "cancelled");
    assert.deepEqual(flowCancelIds, [cancelAttemptId]);

    // 6) 两个到期可查的旧 Flow unknown 与 1 个新 queued 并存时，新 queued 排在最先拿到并发槽位
    const oldU1 = await acceptShot("old-unk-1", "unknown");
    await runtime.worker!.pollOnce();
    const oldU2 = await acceptShot("old-unk-2", "unknown");
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, oldU1.id).state, "unknown");
    assert.equal(runtime.service.getRun(ownerId, oldU2.id).state, "unknown");
    const prioNew = await acceptShot("prio-queued", "succeeded");
    stepMs(1_000);
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, prioNew.id).state, "succeeded", "新 queued 任务不得被 2 个老 unknown 挤占并发槽");

    // 7) 退避期间写入未应用 ledger_observations（applied=0）时立即唤醒消费，不等待退避到期
    for (let i = 0; i < 4; i++) {
      stepMs(1_000);
      await runtime.worker!.pollOnce();
    }
    const u1Attempt = runtime.database.prepare("SELECT id FROM production_attempts WHERE run_id=? ORDER BY ordinal DESC LIMIT 1")
      .pluck().get(oldU1.id) as string;
    const u1QueriesBeforeObs = (flowQueryTimes.get(u1Attempt) ?? []).length;
    stepMs(1_000);
    await runtime.worker!.pollOnce();
    assert.equal((flowQueryTimes.get(u1Attempt) ?? []).length, u1QueriesBeforeObs, "退避窗内普通 pollOnce 不外呼");
    runStateByAttempt.set(u1Attempt, "submitted");
    runtime.database.prepare(
      "INSERT INTO ledger_observations (attempt_id, digest, observation_json, applied) VALUES (?, ?, ?, 0)",
    ).run(
      u1Attempt,
      "obs-unapplied-wake-digest",
      JSON.stringify({
        observationId: "obs-unapplied-wake",
        attemptId: u1Attempt,
        state: "running",
        providerTaskId: `tile-${u1Attempt}`,
        blob: null,
        observedAt: clock(),
        message: "迟到观测已到达",
        billing: null,
      }),
    );
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(ownerId, oldU1.id).state, "running", "未应用观测应绕过退避立即生效");

    // 8) 非 Flow（ark）unknown 任务不受 Flow 退避影响，每次 pollOnce 都立即查询
    const nonFlowQueries: number[] = [];
    const nonFlowDir = await mkdtemp(path.join(tmpdir(), "frame-nonflow-backoff-"));
    t.after(() => rm(nonFlowDir, { recursive: true, force: true }));
    const { runtime: arkRuntime } = await createFlowRuntime({
      dataDir: nonFlowDir,
      clock,
      socketPath: null,
      includeArk: true,
    });
    t.after(() => arkRuntime.close());
    const arkPort = {
      queryRequiresProviderTaskId: false,
      reconcileTerminalBilling: true,
      async submit(input: { attemptId: string }) {
        return {
          observationId: `obs-ark-sub-${nonFlowQueries.length}`,
          attemptId: input.attemptId,
          state: "unknown" as const,
          providerTaskId: "ark-task-1",
          blob: null,
          observedAt: clock(),
          message: "ark unknown",
          billing: null,
        };
      },
      async query(query: { attemptId: string }) {
        nonFlowQueries.push(nowMs);
        return {
          observationId: `obs-ark-q-${nonFlowQueries.length}`,
          attemptId: query.attemptId,
          state: "unknown" as const,
          providerTaskId: "ark-task-1",
          blob: null,
          observedAt: clock(),
          message: "ark unknown",
          billing: null,
        };
      },
      async cancel(query: { attemptId: string }) {
        return {
          observationId: `obs-ark-c-${nonFlowQueries.length}`,
          attemptId: query.attemptId,
          state: "cancelled" as const,
          providerTaskId: "ark-task-1",
          blob: null,
          observedAt: clock(),
          message: null,
          billing: null,
        };
      },
    };
    const arkConv = arkRuntime.service.createConversation(ownerId, { commandId: "cmd-ark-conv", title: "ark" }).conversation.id;
    const arkWork = seedConfirmedWork(arkRuntime.database, clock(), { ownerId, conversationId: arkConv });
    assert.equal(arkWork.content.kind, "artifact_revision");
    const arkBinding = connectedMediaPool(arkRuntime.database, await localRenderAvailability())
      .models.find(m => m.binding.providerId === "ark" && m.kind === "video")!.binding;
    const { proposal: arkProp } = await arkRuntime.service.prepareProposal(ownerId, arkConv, {
      commandId: "cmd-ark-prep",
      spec: {
        workId: arkWork.workId,
        title: "ark unknown 回归",
        purpose: "production",
        scope: "非 Flow 不受退避",
        reviewInputs: [arkWork.reviewInput],
        inputSources: [arkWork.content],
        outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 5000 },
        operations: [{
          operationId: "op-ark-video",
          kind: "video",
          outputSlot: "video",
          inputs: [arkWork.content],
          maxCreateAttempts: 1,
          model: arkBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "op-ark-video", outputSlot: "video" },
      },
    });
    arkRuntime.service.acceptProposal(ownerId, arkProp.id, {
      commandId: "cmd-ark-acc",
      proposalDigest: arkProp.digest,
    });
    const arkWorker = new ProductionWorker(arkRuntime.database, clock, new EventHub(), arkRuntime.production!.blobs, arkPort as never);
    t.after(() => arkWorker.close());
    await arkWorker.pollOnce(); // submit -> unknown
    for (let i = 0; i < 5; i++) {
      stepMs(1_000);
      await arkWorker.pollOnce();
    }
    assert.equal(nonFlowQueries.length, 5, "非 Flow provider 的 unknown 不得进入 Flow 退避");
  });

  it("Flow 首帧暂缺但参考图可用时在核价与提交前拒绝透传明确提示，非法 hint 不泄露原文", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-ff-hint-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const now = "2026-12-20T12:00:00.000Z";
    const sidecar = await startFakeFlowSidecar(dir, sharedFixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new FlowBrowserUdsClient({ socketPath: sidecar.socketPath });
    const sampleQuoteReq = {
      channel: "flow_video" as const,
      modelId: "omni-flash-1.2",
      prompt: "测试首帧暂缺提示",
      parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
      outputCount: 1,
    };

    // 1) HTTP 422 + capabilityHint="first_frame_slot_unavailable" -> 明确提示首帧槽位暂缺并引导使用 referenceImageSlots
    sidecar.onQuote = () => ({
      status: 422,
      body: {
        code: "CAPABILITY_UNAVAILABLE",
        notSubmitted: true,
        capabilityHint: "first_frame_slot_unavailable",
      },
    });
    await assert.rejects(
      () => client.quote(sampleQuoteReq),
      (err: unknown) => err instanceof AgentError
        && err.code === "CAPABILITY_UNAVAILABLE"
        && /首帧/.test(err.message)
        && /referenceImageSlots/.test(err.message),
    );

    // 2) HTTP 200 body code + capabilityHint="first_frame_slot_unavailable" -> 同样透传提示
    sidecar.onQuote = () => ({
      status: 200,
      body: {
        code: "CAPABILITY_UNAVAILABLE",
        capabilityHint: "first_frame_slot_unavailable",
      },
    });
    await assert.rejects(
      () => client.quote(sampleQuoteReq),
      (err: unknown) => err instanceof AgentError
        && err.code === "CAPABILITY_UNAVAILABLE"
        && /首帧/.test(err.message)
        && /referenceImageSlots/.test(err.message),
    );

    // 3) 未知/非白名单 capabilityHint -> 走既有默认文案，绝不泄露原文
    sidecar.onQuote = () => ({
      status: 422,
      body: {
        code: "CAPABILITY_UNAVAILABLE",
        notSubmitted: true,
        capabilityHint: "RAW_SECRET_HINT_DO_NOT_LEAK",
      },
    });
    await assert.rejects(
      () => client.quote(sampleQuoteReq),
      (err: unknown) => err instanceof AgentError
        && err.code === "CAPABILITY_UNAVAILABLE"
        && !/RAW_SECRET_HINT_DO_NOT_LEAK/.test(err.message)
        && !/referenceImageSlots/.test(err.message),
    );

    // 4) POST /tasks 提交前拒绝（notSubmitted=true + capabilityHint）-> 0 元拒单并明确提示改用 referenceImageSlots
    sidecar.onQuote = () => ({
      status: 200,
      body: {
        channel: "flow_video",
        quoteId: "qt-ff-submit-hint",
        credits: 20,
        unit: "flow_video_credits",
        outputCount: 1,
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", modelId: "omni-flash-1.2", outputCount: 1 },
        observedBalance: 500,
        expiresAt: "2026-12-20T12:15:00.000Z",
      },
    });
    sidecar.onCreate = (_body, _req, res) => {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({
        code: "CAPABILITY_UNAVAILABLE",
        state: "failed",
        notSubmitted: true,
        capabilityHint: "first_frame_slot_unavailable",
      }));
    };
    const { runtime, flowVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
    });
    t.after(() => runtime.close());
    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-ff-hint", title: "首帧提示" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "首帧提示测试");
    const { proposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-p-ff-hint",
      spec: {
        workId: work.workId,
        title: "首帧提交前提示",
        purpose: "production",
        scope: "1 条 15 秒视频",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("首帧提示成片"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "op-ff-hint",
          kind: "video",
          outputSlot: "video",
          inputs: [{ kind: "text", text: "阳光下的展厅镜头" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "op-ff-hint", outputSlot: "video" },
      },
    });
    const admit = runtime.service.acceptProposal("owner-1", proposal.id, {
      commandId: "cmd-admit-ff-hint",
      proposalDigest: proposal.digest,
    });
    const run = await runUntilTerminal(runtime, admit.run.id);
    assert.equal(run.state, "failed");
    const userMsg = run.issue?.message ?? "";
    assert.match(userMsg, /外观参考/);
    assert.match(userMsg, /不能固定第一帧/);
    assert.match(userMsg, /尚未生成/);
    assert.match(userMsg, /改用参考图/);
    assert.doesNotMatch(userMsg, /referenceImageSlots|first_frame_slot_unavailable|槽位/);
  });

  it("同规格6镜纯文本 flow_video x1 只经一次批量读价，独立ID/摘要/单次认领、跨提案价格变化不缓存、生成前涨价拦截与脱敏诊断", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-batch-6-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const clip15 = path.join(dir, "clip15.mp4");
    const clip15Sha = await makeVideoFixture(clip15, "1280x720", 15, 15);
    const sidecar = await startFakeFlowSidecar(dir, {
      videoFile: clip15,
      videoSha256: clip15Sha,
      wavFile: sharedFixtures.wavFile,
      wavSha256: sharedFixtures.wavSha256,
    });
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-20T12:00:00.000Z";
    let liveCredits = 60;
    let liveBalance = 20000;
    let batchSeq = 0;
    const claimedQuoteIds = new Set<string>();
    let failNextCreateWithPriceExceeded = false;
    const diagLines: string[] = [];

    sidecar.onQuoteBatch = body => {
      const items = body.items as FlowQuoteBatchItem[];
      return {
        status: 200,
        body: {
          quotes: items.map(item => ({
            itemId: item.itemId,
            inputDigest: flowQuoteInputDigest(item),
            channel: item.channel,
            quoteId: `qt-batch-${++batchSeq}`,
            credits: liveCredits,
            unit: "flow_video_credits",
            outputCount: 1,
            parameters: { ...item.parameters, outputCount: 1 },
            observedBalance: liveBalance,
            expiresAt: "2026-12-20T12:15:00.000Z",
          })),
          diagnostics: {
            itemCount: items.length,
            groupCount: 1,
            driverCalls: 1,
            sharedHits: Math.max(0, items.length - 1),
            durationMs: 18,
          },
        },
      };
    };

    const defaultCreate = sidecar.onCreate;
    sidecar.onCreate = (body, req, res) => {
      const quoteId = String(body.quoteId ?? "");
      if (claimedQuoteIds.has(quoteId)) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "CONFLICT", notSubmitted: true }));
        return;
      }
      if (failNextCreateWithPriceExceeded) {
        failNextCreateWithPriceExceeded = false;
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "PRICE_EXCEEDED", notSubmitted: true }));
        return;
      }
      claimedQuoteIds.add(quoteId);
      return defaultCreate(body, req, res);
    };

    const udsClient = new FlowBrowserUdsClient({
      socketPath: sidecar.socketPath,
      requestTimeoutMs: 5_000,
      diagnosticLog: line => diagLines.push(line),
    });
    const { runtime, flowVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      flowClient: udsClient,
    });
    t.after(() => runtime.close());

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-batch-6", title: "你睡着的八小时" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "你睡着的八小时");
    const prompts = Array.from({ length: 6 }, (_, idx) => `SECRET_PROMPT_SLEEP8H_${idx + 1}：凌晨三点月光落进卧室镜头 ${idx + 1}`);
    const makeSixShotSpec = (title: string): ProductionIntent => {
      const ops: OperationRequest[] = prompts.map((text, idx) => ({
        operationId: `shot-${idx + 1}`,
        kind: "video" as const,
        outputSlot: `clip-${idx + 1}`,
        inputs: [{ kind: "text" as const, text }],
        maxCreateAttempts: 1,
        model: flowVideoBinding,
        modelSource: "user_named" as const,
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 },
      }));
      return {
        workId: work.workId,
        title,
        purpose: "production",
        scope: "6 镜 15 秒纯文本视频",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget(title),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [ops[0]!, ...ops.slice(1)],
        finalOutput: { operationId: "shot-6", outputSlot: "clip-6" },
      };
    };

    const { proposal: p1 } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-prep-6-p1",
      spec: makeSixShotSpec("八小时-提案1"),
    });
    assert.equal(sidecar.quoteBatchCalls.length, 1, "同规格 6 镜应仅调用 1 次 POST /quotes/batch");
    assert.equal(sidecar.quoteCalls.length, 0, "命中批量核价时不应额外调用 POST /quote");
    assert.match(p1.priceDisclosure, /360 flow_video_credits/);
    assert.match(p1.priceDisclosure, /每镜最多另用 5 flow_video_credits，共 6 镜合计最多另用 30 flow_video_credits/);

    const p1Ops = p1.spec.operations.filter((op): op is Extract<typeof op, { kind: "video" }> => op.kind === "video");
    assert.equal(p1Ops.length, 6);
    const p1QuoteIds = p1Ops.map(op => op.externalQuote!.quoteId);
    const p1Digests = p1Ops.map(op => op.externalQuote!.inputDigest);
    assert.equal(new Set(p1QuoteIds).size, 6, "6 镜必须持有互不相同的 quoteId");
    assert.equal(new Set(p1Digests).size, 6, "不同 prompt 必须生成独立 inputDigest");
    for (const op of p1Ops) {
      assert.equal(op.externalQuote!.credits, 60);
      assert.equal(op.externalQuote!.maxCredits, 60);
      assert.equal(op.externalQuote!.outputCount, 1);
      assert.equal(op.externalQuote!.expiresAt, "2026-12-20T12:15:00.000Z");
    }

    // 脱敏耗时诊断检查：含 stage / duration_ms，绝不泄漏任何 prompt 或 operationId。
    assert.ok(diagLines.some(line => line.includes("stage=quote_batch") && line.includes("status=ok") && line.includes("items=6") && line.includes("duration_ms=")));
    assert.ok(diagLines.some(line => line.includes("stage=proposal") && line.includes("status=ok") && line.includes("batch_calls=1") && line.includes("duration_ms=")));
    for (const line of diagLines) {
      assert.doesNotMatch(line, /SECRET_PROMPT_SLEEP8H|凌晨三点|shot-1/);
    }

    // 执行提案 1：第 1 镜提交前遇实时涨价 PRICE_EXCEEDED，验证原有生成前复验门禁与预算保护不放松。
    failNextCreateWithPriceExceeded = true;
    const admit1 = runtime.service.acceptProposal("owner-1", p1.id, {
      commandId: "cmd-admit-6-p1",
      proposalDigest: p1.digest,
    });
    const run1 = await runUntilTerminal(runtime, admit1.run.id);
    assert.equal(run1.state, "failed");
    assert.match(run1.issue?.message ?? "", /PRICE_EXCEEDED|高于已确认上限/);

    // 提案 2：网页涨价至 75 后再次准备同规格 6 镜提案 -> 绝不跨提案缓存，全部按新价 75 冻结并独立认领执行完成。
    liveCredits = 75;
    liveBalance = 19500;
    const { proposal: p2 } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-prep-6-p2",
      spec: makeSixShotSpec("八小时-提案2"),
    });
    assert.equal(sidecar.quoteBatchCalls.length, 2, "第二提案绝不跨提案复用缓存");
    const p2Ops = p2.spec.operations.filter((op): op is Extract<typeof op, { kind: "video" }> => op.kind === "video");
    const p2QuoteIds = p2Ops.map(op => op.externalQuote!.quoteId);
    assert.equal(new Set(p2QuoteIds).size, 6);
    for (const qid of p2QuoteIds) {
      assert.equal(p1QuoteIds.includes(qid), false, "第二提案必须生成全新 quoteId");
    }
    assert.ok(p2Ops.every(op => op.externalQuote!.credits === 75 && op.externalQuote!.maxCredits === 75));

    const admit2 = runtime.service.acceptProposal("owner-1", p2.id, {
      commandId: "cmd-admit-6-p2",
      proposalDigest: p2.digest,
    });
    const run2 = await runUntilTerminal(runtime, admit2.run.id);
    assert.equal(run2.state, "succeeded", JSON.stringify(run2.issue));
    assert.equal(claimedQuoteIds.size, 6, "6 镜应各自独立单次认领自己的 quoteId");
  });

  it("单镜、异规格、图片引用、源视频 edit、音乐与非 x1 均不复用批量核价", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-batch-isolated-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const sidecar = await startFakeFlowSidecar(dir, sharedFixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-20T12:00:00.000Z";
    let bSeq = 0;
    sidecar.onQuoteBatch = body => {
      const items = body.items as FlowQuoteBatchItem[];
      return {
        status: 200,
        body: {
          quotes: items.map(item => ({
            itemId: item.itemId,
            inputDigest: flowQuoteInputDigest(item),
            channel: item.channel,
            quoteId: `qt-mix-batch-${++bSeq}`,
            credits: 60,
            unit: "flow_video_credits",
            outputCount: 1,
            parameters: { ...item.parameters, outputCount: 1 },
            observedBalance: 5000,
            expiresAt: "2026-12-20T12:15:00.000Z",
          })),
          diagnostics: { itemCount: items.length, groupCount: 1, driverCalls: 1, sharedHits: items.length - 1, durationMs: 5 },
        },
      };
    };

    const udsClient = new FlowBrowserUdsClient({ socketPath: sidecar.socketPath, requestTimeoutMs: 5_000, diagnosticLog: () => {} });
    const { runtime, flowVideoBinding, flowMusicBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      flowClient: udsClient,
    });
    t.after(() => runtime.close());

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-iso", title: "隔离测试" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "隔离测试");

    // 1) 单镜纯文本：直接走 POST /quote，不调用 POST /quotes/batch。
    await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-prep-single",
      spec: {
        workId: work.workId,
        title: "单镜视频",
        purpose: "production",
        scope: "1 镜",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("单镜视频"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "solo-1",
          kind: "video",
          outputSlot: "clip",
          inputs: [{ kind: "text", text: "海边独行者背影" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 },
        }],
        finalOutput: { operationId: "solo-1", outputSlot: "clip" },
      },
    });
    assert.equal(sidecar.quoteBatchCalls.length, 0);
    assert.equal(sidecar.quoteCalls.length, 1);

    // 准备参考图与源视频 blob，验证同图/同源视频/同音乐/异规格全部不复用。
    const pngPath = path.join(dir, "ref.png");
    await execFileAsync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=steelblue:s=64x64:d=1", "-frames:v", "1", pngPath]);
    const pngBlob = await runtime.production!.blobs.persistFromFileAsync("owner-1", conv.id, pngPath, "image/png", null);
    const srcMp4Path = path.join(dir, "src8.mp4");
    await makeVideoFixture(srcMp4Path, "1280x720", 8, 8);
    const srcMp4Blob = await runtime.production!.blobs.persistFromFileAsync("owner-1", conv.id, srcMp4Path, "video/mp4", 8000);

    sidecar.quoteCalls.length = 0;
    sidecar.quoteBatchCalls.length = 0;

    await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-prep-mixed",
      spec: {
        workId: work.workId,
        title: "混合多规格提案",
        purpose: "production",
        scope: "3 镜同规格 + 异规格 + 参考图 + 源视频 + 音乐",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("混合多规格提案"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [
          // 同规格组 A (3 镜被异规格/媒体隔开，应合并成 1 次 batch)
          { operationId: "g1", kind: "video", outputSlot: "c1", inputs: [{ kind: "text", text: "纯文本组A镜1" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
          // 异画幅
          { operationId: "diff-ar", kind: "video", outputSlot: "c2", inputs: [{ kind: "text", text: "竖屏9:16镜头" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "9:16", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
          // 异音轨
          { operationId: "diff-audio", kind: "video", outputSlot: "c3", inputs: [{ kind: "text", text: "无声镜头" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "none", hdMaxCredits: 5 } },
          // 异高清预算
          { operationId: "diff-hd0", kind: "video", outputSlot: "c4", inputs: [{ kind: "text", text: "零高清预算镜头" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 0 } },
          // 缺省高清预算
          { operationId: "diff-hd-omit", kind: "video", outputSlot: "c5", inputs: [{ kind: "text", text: "无高清预算字段镜头" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
          // 组 A 第 2 镜
          { operationId: "g2", kind: "video", outputSlot: "c6", inputs: [{ kind: "text", text: "纯文本组A镜2" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
          // 2 镜相同参考图：均不得进 batch
          { operationId: "img-1", kind: "video", outputSlot: "c7", inputs: [{ kind: "blob", blobId: pngBlob.id, digest: pngBlob.digest }, { kind: "text", text: "参考图镜1" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] } },
          { operationId: "img-2", kind: "video", outputSlot: "c8", inputs: [{ kind: "blob", blobId: pngBlob.id, digest: pngBlob.digest }, { kind: "text", text: "参考图镜2" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [0] } },
          // 2 镜相同源视频 edit：均不得进 batch
          { operationId: "sv-1", kind: "video", outputSlot: "c9", inputs: [{ kind: "blob", blobId: srcMp4Blob.id, digest: srcMp4Blob.digest }, { kind: "text", text: "源视频编辑1" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: "edit" } },
          { operationId: "sv-2", kind: "video", outputSlot: "c10", inputs: [{ kind: "blob", blobId: srcMp4Blob.id, digest: srcMp4Blob.digest }, { kind: "text", text: "源视频编辑2" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native", sourceVideoSlot: 0, videoMode: "edit" } },
          // 2 首同规格音乐：均不得进 batch
          { operationId: "m-1", kind: "music", outputSlot: "a1", inputs: [{ kind: "text", text: "夜晚钢琴曲1" }], maxCreateAttempts: 1, model: flowMusicBinding, modelSource: "user_named",
            parameters: { format: "wav", outputCount: 1 } },
          { operationId: "m-2", kind: "music", outputSlot: "a2", inputs: [{ kind: "text", text: "夜晚钢琴曲2" }], maxCreateAttempts: 1, model: flowMusicBinding, modelSource: "user_named",
            parameters: { format: "wav", outputCount: 1 } },
          // 组 A 第 3 镜
          { operationId: "g3", kind: "video", outputSlot: "c11", inputs: [{ kind: "text", text: "纯文本组A镜3" }], maxCreateAttempts: 1, model: flowVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
        ],
        finalOutput: { operationId: "g3", outputSlot: "c11" },
      },
    });
    assert.equal(sidecar.quoteBatchCalls.length, 1, "仅组A（3镜同规格纯文本）走 1 次 batch");
    assert.equal((sidecar.quoteBatchCalls[0]!.items as unknown[]).length, 3);
    assert.equal(sidecar.quoteCalls.length, 10, "其余 4 异规格单镜 + 2 图 + 2 源视频 + 2 音乐全部独立走 /quote");

    // 2) 非 x1 (outputCount=2) 纯文本多镜也不进 batch
    sidecar.quoteCalls.length = 0;
    sidecar.quoteBatchCalls.length = 0;
    const x2Quotes = await quoteFlowOperations(
      runtime.database,
      { ownerId: "owner-1", conversationId: conv.id },
      {
        inputSources: [],
        operations: [
          { operationId: "x2-1", kind: "video", outputSlot: "v1", inputs: [{ kind: "text", text: "双份镜1" }], maxCreateAttempts: 1, model: flowVideoBinding,
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2 } },
          { operationId: "x2-2", kind: "video", outputSlot: "v2", inputs: [{ kind: "text", text: "双份镜2" }], maxCreateAttempts: 1, model: flowVideoBinding,
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2 } },
        ],
      },
      udsClient,
      () => now,
    );
    assert.equal(x2Quotes.size, 2);
    assert.equal(sidecar.quoteBatchCalls.length, 0, "outputCount!=1 不得进入批量复用");
    assert.equal(sidecar.quoteCalls.length, 2);
  });

  it("老侧车明确不支持 batch（404/405/501）回退逐个 /quote，其余错误绝不吞错不回退，且兼容无 quoteBatch 的老客户端", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-batch-fallback-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const sidecar = await startFakeFlowSidecar(dir, sharedFixtures);
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-20T12:00:00.000Z";
    const diagLines: string[] = [];
    const udsClient = new FlowBrowserUdsClient({
      socketPath: sidecar.socketPath,
      requestTimeoutMs: 5_000,
      diagnosticLog: line => diagLines.push(line),
    });

    const items: FlowQuoteBatchItem[] = Array.from({ length: 6 }, (_, idx) => ({
      itemId: `q-${idx}`,
      channel: "flow_video",
      modelId: "omni-flash-1.2",
      prompt: `FALLBACK_SECRET_PROMPT_${idx + 1}`,
      parameters: { modelId: "omni-flash-1.2", durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1 },
      outputCount: 1,
    }));

    // 1) 老侧车默认 404 + 405 + 501：均明确回退逐项调用 6 次 POST /quote。
    for (const status of [404, 405, 501] as const) {
      sidecar.quoteBatchCalls.length = 0;
      sidecar.quoteCalls.length = 0;
      sidecar.onQuoteBatch = status === 404
        ? undefined
        : () => ({ status, body: { code: "INVALID_INPUT" } });
      const res = await udsClient.quoteBatch(items, () => now);
      assert.equal(res.size, 6);
      assert.equal(sidecar.quoteBatchCalls.length, 1);
      assert.equal(sidecar.quoteCalls.length, 6, `HTTP ${status} 应回退逐个调用 /quote`);
      assert.equal(new Set([...res.values()].map(q => q.quoteId)).size, 6);
    }
    assert.ok(diagLines.some(line => line.includes("status=fallback") && line.includes("http_status=404")));
    for (const line of diagLines) {
      assert.doesNotMatch(line, /FALLBACK_SECRET_PROMPT/);
    }

    // 2) 非“不支持”错误（400/401/403/422/429/500/503）：绝不回退逐个 /quote，绝不吞错！
    const nonFallbackCases: readonly [number, string, string][] = [
      [400, "INVALID_INPUT", "INVALID_INPUT"],
      [401, "AUTH_REQUIRED", "CAPABILITY_UNAVAILABLE"],
      [403, "REGION_UNSUPPORTED", "CAPABILITY_UNAVAILABLE"],
      [422, "QUOTE_UNAVAILABLE", "CAPABILITY_UNAVAILABLE"],
      [422, "CAPABILITY_UNAVAILABLE", "CAPABILITY_UNAVAILABLE"],
      [422, "INSUFFICIENT_CREDITS", "CAPABILITY_UNAVAILABLE"],
      [429, "RATE_LIMITED", "TEMPORARILY_UNAVAILABLE"],
      [500, "INTERNAL_ERROR", "CAPABILITY_UNAVAILABLE"],
      [503, "BROWSER_UNAVAILABLE", "TEMPORARILY_UNAVAILABLE"],
    ];
    for (const [status, sidecarCode, expectedAgentCode] of nonFallbackCases) {
      sidecar.quoteBatchCalls.length = 0;
      sidecar.quoteCalls.length = 0;
      sidecar.onQuoteBatch = () => ({ status, body: { code: sidecarCode, notSubmitted: true } });
      await assert.rejects(
        () => udsClient.quoteBatch(items, () => now),
        (err: unknown) => err instanceof AgentError && err.code === expectedAgentCode,
        `HTTP ${status} ${sidecarCode} 不得吞错`,
      );
      assert.equal(sidecar.quoteBatchCalls.length, 1);
      assert.equal(sidecar.quoteCalls.length, 0, `HTTP ${status} ${sidecarCode} 绝不得回退逐个 /quote`);
    }

    // 3) 老客户端 mock（未实现 quoteBatch）：quoteFlowOperations 仍自动逐项走 client.quote。
    const { runtime, flowVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath: null,
      clock: () => now,
    });
    t.after(() => runtime.close());
    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-legacy-client", title: "老客户端兼容" });
    let legacyCalls = 0;
    const legacyClient: FlowBrowserClient = {
      async quote(req) {
        legacyCalls += 1;
        return {
          channel: req.channel,
          quoteId: `qt-legacy-${legacyCalls}`,
          credits: 60,
          maxCredits: 60,
          unit: "flow_video_credits",
          outputCount: 1,
          expiresAt: "2026-12-20T12:15:00.000Z",
          inputDigest: flowQuoteInputDigest(req),
        };
      },
      async createTask() { throw new Error("unused"); },
      async getTask() { throw new Error("unused"); },
      async cancelTask() { throw new Error("unused"); },
      async downloadMedia() { throw new Error("unused"); },
    };
    const legacyQuotes = await quoteFlowOperations(
      runtime.database,
      { ownerId: "owner-1", conversationId: conv.id },
      {
        inputSources: [],
        operations: [1, 2, 3].map(n => ({
          operationId: `l-${n}`,
          kind: "video" as const,
          outputSlot: `c-${n}`,
          inputs: [{ kind: "text" as const, text: `老客户端镜头${n}` }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        })),
      },
      legacyClient,
      () => now,
    );
    assert.equal(legacyQuotes.size, 3);
    assert.equal(legacyCalls, 3);
  });

  it("批量核价严格拦截畸形响应、错序、缺项、多余项、重复 quoteId、摘要/参数串绑、缺价（防静态价）与缺有效期", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-batch-malformed-"));
    const sidecar = await startFakeFlowSidecar(dir, sharedFixtures);
    t.after(async () => {
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-20T12:00:00.000Z";
    const udsClient = new FlowBrowserUdsClient({ socketPath: sidecar.socketPath, requestTimeoutMs: 5_000, diagnosticLog: () => {} });
    const items: FlowQuoteBatchItem[] = [0, 1, 2].map(idx => ({
      itemId: `q-${idx}`,
      channel: "flow_video",
      modelId: "omni-flash-1.2",
      prompt: `校验畸形响应镜头 ${idx}`,
      parameters: { modelId: "omni-flash-1.2", durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 1, hdMaxCredits: 5 },
      outputCount: 1,
    }));
    const validQuotes = () => items.map((item, idx) => ({
      itemId: item.itemId,
      inputDigest: flowQuoteInputDigest(item),
      channel: item.channel,
      quoteId: `qt-valid-${idx}`,
      credits: 60,
      unit: "flow_video_credits",
      outputCount: 1,
      parameters: { ...item.parameters, outputCount: 1 },
      observedBalance: 1000,
      expiresAt: "2026-12-20T12:15:00.000Z",
    }));

    const malformedBodies: readonly [string, Record<string, unknown>][] = [
      ["quotes非数组", { quotes: "bad" }],
      ["缺项", { quotes: validQuotes().slice(0, 2) }],
      ["多余项", { quotes: [...validQuotes(), { ...validQuotes()[0]!, itemId: "q-extra", quoteId: "qt-extra" }] }],
      ["错序", { quotes: [validQuotes()[1]!, validQuotes()[0]!, validQuotes()[2]!] }],
      ["串绑inputDigest", { quotes: validQuotes().map((q, i) => i === 1 ? { ...q, inputDigest: validQuotes()[0]!.inputDigest } : q) }],
      ["缺失inputDigest", { quotes: validQuotes().map((q, i) => i === 0 ? (({ inputDigest: _d, ...rest }) => rest)(q) : q) }],
      ["重复quoteId", { quotes: validQuotes().map((q, i) => i === 2 ? { ...q, quoteId: validQuotes()[0]!.quoteId } : q) }],
      ["参数篡改duration", { quotes: validQuotes().map((q, i) => i === 1 ? { ...q, parameters: { ...q.parameters, durationSeconds: 8 } } : q) }],
      ["参数篡改hdMaxCredits", { quotes: validQuotes().map((q, i) => i === 1 ? { ...q, parameters: { ...q.parameters, hdMaxCredits: 0 } } : q) }],
      ["缺失outputCount", { quotes: validQuotes().map((q, i) => i === 0 ? (({ outputCount: _o, ...rest }) => rest)(q) : q) }],
      ["缺失credits防静态价", { quotes: validQuotes().map((q, i) => i === 0 ? (({ credits: _c, ...rest }) => rest)(q) : q) }],
      ["null credits防静态价", { quotes: validQuotes().map((q, i) => i === 0 ? { ...q, credits: null } : q) }],
      ["负credits", { quotes: validQuotes().map((q, i) => i === 0 ? { ...q, credits: -5 } : q) }],
      ["缺失expiresAt", { quotes: validQuotes().map((q, i) => i === 1 ? (({ expiresAt: _e, ...rest }) => rest)(q) : q) }],
      ["非法observedBalance", { quotes: validQuotes().map((q, i) => i === 1 ? { ...q, observedBalance: "1000" } : q) }],
      ["顶层混入错误state", { state: "quote_unavailable", quotes: validQuotes() }],
    ];

    for (const [label, badBody] of malformedBodies) {
      sidecar.quoteCalls.length = 0;
      sidecar.onQuoteBatch = () => ({ status: 200, body: badBody });
      await assert.rejects(
        () => udsClient.quoteBatch(items, () => now),
        (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
        `畸形响应场景【${label}】必须拒收`,
      );
      assert.equal(sidecar.quoteCalls.length, 0, `畸形响应场景【${label}】不得静默回退 /quote`);
    }
  });

  it("跨进程真 UDS 联调：TS FlowBrowserUdsClient 直连 Python scripts/flow_browser_api.py 完成 6 镜 1 次读价、独立认领与涨价重测", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-py-ts-bridge-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const clip15 = path.join(dir, "clip15.mp4");
    await makeVideoFixture(clip15, "1280x720", 15, 15);
    const socketPath = path.join(dir, "py-flow.sock");
    const stateDir = path.join(dir, "state");
    const priceFile = path.join(dir, "price.json");
    const statsFile = path.join(dir, "driver-stats.json");
    await writeFile(priceFile, JSON.stringify({ credits: 60, balance: 25000 }), "utf8");

    const pyScript = `
import json, pathlib, shutil, sys
sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})
import scripts.flow_browser_api as api
import scripts.flow_browser_contract as contract
from scripts.ultra_media_common import TaskLedger

price_file = pathlib.Path(${JSON.stringify(priceFile)})
stats_file = pathlib.Path(${JSON.stringify(statsFile)})
video_src = pathlib.Path(${JSON.stringify(clip15)})

class BridgeDriver:
    def __init__(self):
        self.quote_calls = 0
        self.submit_calls = 0
    def _save(self):
        stats_file.write_text(json.dumps({"quoteCalls": self.quote_calls, "submitCalls": self.submit_calls}), encoding="utf-8")
    def quote(self, req):
        self.quote_calls += 1
        self._save()
        cfg = json.loads(price_file.read_text(encoding="utf-8"))
        return api.UiQuoteResult(
            channel=req.channel,
            credits=cfg["credits"],
            unit=contract.VIDEO_CREDIT_UNIT,
            output_count=1,
            parameters={**req.parameters, "outputCount": 1},
            observed_balance=cfg["balance"],
            expires_at="2026-12-20T12:15:00Z",
        )
    def submit(self, req):
        self.submit_calls += 1
        self._save()
        dest = req.output_dir / "raw.mp4"
        shutil.copy2(video_src, dest)
        return api.UiTaskResult(
            state="succeeded",
            task_id=f"py-ui-{req.attempt_id}",
            credits_quoted=req.max_credits,
            observed_balance_before=25000,
            observed_balance_after=25000 - int(req.max_credits),
            media_path=dest,
        )
    def query(self, req):
        return api.UiTaskResult(state="unknown", task_id=req.task_id)
    def cancel(self, req):
        return api.UiTaskResult(state="cancelled", task_id=req.task_id, not_submitted=False)

state_dir = pathlib.Path(${JSON.stringify(stateDir)})
state_dir.mkdir(parents=True, exist_ok=True)
driver = BridgeDriver()
driver._save()
service = api.FlowBrowserApiService(
    ledger=TaskLedger(state_dir / "tasks.db"),
    driver=driver,
    media_root=state_dir / "media",
    clock=lambda: "2026-12-20T12:00:00Z",
)
server = api.FlowBrowserUdsServer(socket_path=pathlib.Path(${JSON.stringify(socketPath)}), service=service)
print("READY", flush=True)
try:
    server.serve_forever()
finally:
    server.close()
`;
    const pyProc = spawn("python3", ["-c", pyScript], { stdio: ["ignore", "pipe", "pipe"] });
    const pyStderr: string[] = [];
    pyProc.stderr.on("data", (chunk: Buffer) => pyStderr.push(chunk.toString("utf8")));
    await new Promise<void>((resolve, reject) => {
      let stdoutBuf = "";
      const timer = setTimeout(() => reject(new Error(`Python UDS 侧车启动超时: ${pyStderr.join("")}`)), 10_000);
      pyProc.once("exit", code => {
        clearTimeout(timer);
        reject(new Error(`Python UDS 侧车提前退出(${code}): ${pyStderr.join("")}`));
      });
      pyProc.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        if (stdoutBuf.includes("READY")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    process.env.AGENT_FLOW_BROWSER_SOCKET = socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      pyProc.kill("SIGTERM");
      await new Promise<void>(resolve => {
        const done = () => resolve();
        pyProc.once("exit", done);
        setTimeout(() => { pyProc.kill("SIGKILL"); resolve(); }, 3_000);
      });
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-20T12:00:00.000Z";
    const udsClient = new FlowBrowserUdsClient({ socketPath, requestTimeoutMs: 10_000, diagnosticLog: () => {} });
    const { runtime, flowVideoBinding } = await createFlowRuntime({
      dataDir: dir,
      socketPath,
      clock: () => now,
      flowClient: udsClient,
    });
    t.after(() => runtime.close());

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-py-bridge", title: "真UDS联调" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "真UDS联调");
    const makeSpec = (title: string): ProductionIntent => {
      const ops: OperationRequest[] = Array.from({ length: 6 }, (_, idx) => ({
        operationId: `py-shot-${idx + 1}`,
        kind: "video" as const,
        outputSlot: `clip-${idx + 1}`,
        inputs: [{ kind: "text" as const, text: `BRIDGE_SECRET_PROMPT_${idx + 1}：雨夜街灯倒影第 ${idx + 1} 镜` }],
        maxCreateAttempts: 1,
        model: flowVideoBinding,
        modelSource: "user_named" as const,
        parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 },
      }));
      return {
        workId: work.workId,
        title,
        purpose: "production",
        scope: "6 镜真 UDS 联调",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget(title),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [ops[0]!, ...ops.slice(1)],
        finalOutput: { operationId: "py-shot-6", outputSlot: "clip-6" },
      };
    };

    // 1) 提案 1：6 镜经真实 Python UDS 侧车仅触发 1 次 driver.quote，且全部独立认领执行成功。
    const { proposal: p1 } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-py-prep-1",
      spec: makeSpec("跨进程联调-1"),
    });
    const stats1 = JSON.parse(readFileSync(statsFile, "utf8")) as { quoteCalls: number; submitCalls: number };
    assert.equal(stats1.quoteCalls, 1, "真实 Python 侧车同规格 6 镜应仅执行 1 次网页读价");
    const admit1 = runtime.service.acceptProposal("owner-1", p1.id, {
      commandId: "cmd-py-admit-1",
      proposalDigest: p1.digest,
    });
    const run1 = await runUntilTerminal(runtime, admit1.run.id);
    assert.equal(run1.state, "succeeded", JSON.stringify(run1.issue));
    const statsAfterRun = JSON.parse(readFileSync(statsFile, "utf8")) as { quoteCalls: number; submitCalls: number };
    assert.equal(statsAfterRun.submitCalls, 6, "6 镜应各自独立认领并提交 1 次");

    // 2) 网页涨价后提案 2 绝不复用旧缓存，且 Python stderr 诊断不含任何 prompt。
    await writeFile(priceFile, JSON.stringify({ credits: 75, balance: 24600 }), "utf8");
    const { proposal: p2 } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-py-prep-2",
      spec: makeSpec("跨进程联调-2"),
    });
    const stats2 = JSON.parse(readFileSync(statsFile, "utf8")) as { quoteCalls: number; submitCalls: number };
    assert.equal(stats2.quoteCalls, 2, "第二提案必须再次触发 1 次网页实测，绝不跨提案缓存");
    const p2Ops = p2.spec.operations.filter((op): op is Extract<typeof op, { kind: "video" }> => op.kind === "video");
    assert.ok(p2Ops.every(op => op.externalQuote!.credits === 75));
    const stderrText = pyStderr.join("");
    assert.match(stderrText, /\[flow-browser-api\] quote_batch status=ok items=6 groups=1 driver_calls=1 shared=5 duration_ms=/);
    assert.doesNotMatch(stderrText, /BRIDGE_SECRET_PROMPT|雨夜街灯/);
  });

  it("视频阶段信号 flowVideoStage 经 UDS 客户端与 FlowMediaPort 精确透传，明确下载等待进度，拦截全部失效边界且兼容老侧车", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-stage-ts-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const clip15 = path.join(dir, "clip15.mp4");
    const clip15Sha = await makeVideoFixture(clip15, "1280x720", 15, 15);
    const sidecar = await startFakeFlowSidecar(dir, {
      videoFile: clip15,
      videoSha256: clip15Sha,
      wavFile: sharedFixtures.wavFile,
      wavSha256: sharedFixtures.wavSha256,
    });
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-03T17:50:00.000Z";
    const udsClient = new FlowBrowserUdsClient({ socketPath: sidecar.socketPath, requestTimeoutMs: 5_000, diagnosticLog: () => {} });
    const { runtime, flowVideoBinding, flowMusicBinding, port } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      flowClient: udsClient,
    });
    t.after(() => runtime.close());

    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-stage-ts", title: "阶段信号测试" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "阶段信号测试");

    const { proposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-prep-stage-ts",
      spec: {
        workId: work.workId,
        title: "阶段信号单镜",
        purpose: "production",
        scope: "1 镜视频 + 1 首音乐",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("阶段信号单镜"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [
          {
            operationId: "vid-stage-1",
            kind: "video",
            outputSlot: "v1",
            inputs: [{ kind: "text", text: "阶段信号视频镜头" }],
            maxCreateAttempts: 1,
            model: flowVideoBinding,
            modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 },
          },
          {
            operationId: "mus-stage-1",
            kind: "music",
            outputSlot: "m1",
            inputs: [{ kind: "text", text: "阶段信号音乐" }],
            maxCreateAttempts: 1,
            model: flowMusicBinding,
            modelSource: "user_named",
            parameters: { format: "wav", outputCount: 1 },
          },
        ],
        finalOutput: { operationId: "vid-stage-1", outputSlot: "v1" },
      },
    });
    const admit = runtime.service.acceptProposal("owner-1", proposal.id, {
      commandId: "cmd-admit-stage-ts",
      proposalDigest: proposal.digest,
    });
    const runId = admit.run.id;
    const videoOp = proposal.spec.operations.find((op): op is Extract<typeof op, { kind: "video" }> => op.kind === "video")!;
    const musicOp = proposal.spec.operations.find((op): op is Extract<typeof op, { kind: "music" }> => op.kind === "music")!;

    // 写入合法 attempt 行以直接观测 FlowMediaPort.submit / query / cancel 返回的 ExecutionObservation。
    const insertAttempt = (attemptId: string, operationId: string) => {
      runtime.database.prepare(
        `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor)
         VALUES (?, ?, ?, 1, ?, 'submit_started', 'running', 0)`,
      ).run(attemptId, runId, operationId, `req-${attemptId}`);
    };
    insertAttempt("att-stage-v1", videoOp.operationId);
    insertAttempt("att-stage-m1", musicOp.operationId);

    // 1) submit 返回 submitted + generating_bound -> 精确透传。
    sidecar.onCreate = (body, _req, res) => {
      const attemptId = String(body.attemptId);
      const isVideo = body.channel === "flow_video";
      const task: StoredTask = {
        attemptId,
        taskId: isVideo ? "card-stage-v1" : "song-stage-m1",
        channel: isVideo ? "flow_video" : "flow_music",
        unit: isVideo ? "flow_video_credits" : "flow_music_credits",
        state: "submitted",
        creditsQuoted: isVideo ? 20 : 10,
        flowVideoStage: "generating_bound",
      };
      sidecar.tasks.set(attemptId, task);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        attemptId: task.attemptId,
        taskId: task.taskId,
        channel: task.channel,
        state: task.state,
        unit: task.unit,
        creditsQuoted: task.creditsQuoted,
        flowVideoStage: task.flowVideoStage,
      }));
    };

    const subObs = await port.submit({
      runId,
      snapshotId: admit.run.snapshotId,
      attemptId: "att-stage-v1",
      requestIdentity: "req-att-stage-v1",
      operationId: videoOp.operationId,
      operation: videoOp,
      resolvedInputs: [],
    }, issueSubmitPermit("att-stage-v1", 1));
    assert.equal(validatorFor("ExecutionObservation")(subObs).ok, true, "带 flowVideoStage 的观测须通过正式契约校验");
    assert.equal(subObs.state, "running");
    assert.equal(subObs.providerTaskId, "card-stage-v1");
    assert.equal(subObs.flowVideoStage, "generating_bound");
    assert.equal(subObs.message, "Flow 云端浏览器正在生成。");

    // 音乐通道即使侧车塞了 flowVideoStage，也绝不透传。
    const musObs = await port.submit({
      runId,
      snapshotId: admit.run.snapshotId,
      attemptId: "att-stage-m1",
      requestIdentity: "req-att-stage-m1",
      operationId: musicOp.operationId,
      operation: musicOp,
      resolvedInputs: [],
    }, issueSubmitPermit("att-stage-m1", 1));
    assert.equal(musObs.state, "running");
    assert.equal(musObs.flowVideoStage, undefined);

    const queryVideo = () => port.query({
      kind: "provider",
      runId,
      operationId: videoOp.operationId,
      attemptId: "att-stage-v1",
      requestIdentity: "req-att-stage-v1",
      providerTaskId: "card-stage-v1",
      accountBinding: videoOp.model,
    });

    // 2) 新 query 同一 taskId 切换为 download_pending -> 透传且给出人类可读下载等待文案。
    sidecar.tasks.set("att-stage-v1", {
      attemptId: "att-stage-v1",
      taskId: "card-stage-v1",
      channel: "flow_video",
      unit: "flow_video_credits",
      state: "submitted",
      creditsQuoted: 20,
      flowVideoStage: "download_pending",
    });
    const dlObs = await queryVideo();
    assert.equal(validatorFor("ExecutionObservation")(dlObs).ok, true);
    assert.equal(dlObs.state, "running");
    assert.equal(dlObs.flowVideoStage, "download_pending");
    assert.match(dlObs.message ?? "", /导出.*下载|等待.*下载/);

    // 3) 老侧车/无信号/不靠文案 + 全部失效边界：绝不沿用过期 download_pending。
    const invalidTasks: readonly [string, StoredTask][] = [
      ["老侧车无字段即使文案含下载", { attemptId: "att-stage-v1", taskId: "card-stage-v1", channel: "flow_video", unit: "flow_video_credits", state: "submitted", creditsQuoted: 20, message: "正在等待高清下载" }],
      ["未知枚举值", { attemptId: "att-stage-v1", taskId: "card-stage-v1", channel: "flow_video", unit: "flow_video_credits", state: "submitted", creditsQuoted: 20, flowVideoStage: "upscaling_hd" }],
      ["非submitted_queued", { attemptId: "att-stage-v1", taskId: "card-stage-v1", channel: "flow_video", unit: "flow_video_credits", state: "queued", creditsQuoted: 20, flowVideoStage: "generating_bound" }],
      ["有错误码code", { attemptId: "att-stage-v1", taskId: "card-stage-v1", channel: "flow_video", unit: "flow_video_credits", state: "submitted", creditsQuoted: 20, code: "RATE_LIMITED", flowVideoStage: "generating_bound" }],
      ["本次无taskId仅靠旧ID回填", { attemptId: "att-stage-v1", taskId: "", channel: "flow_video", unit: "flow_video_credits", state: "submitted", creditsQuoted: 20, flowVideoStage: "generating_bound" }],
      ["taskId冲突", { attemptId: "att-stage-v1", taskId: "card-OTHER", channel: "flow_video", unit: "flow_video_credits", state: "submitted", creditsQuoted: 20, flowVideoStage: "generating_bound" }],
    ];
    for (const [label, task] of invalidTasks) {
      sidecar.tasks.set("att-stage-v1", task);
      const obs = await queryVideo();
      assert.equal(obs.flowVideoStage, undefined, `失效边界【${label}】不得透传或沿用 flowVideoStage`);
    }

    // 4) cancel 路径即使返回 submitted + generating_bound 也绝不透传。
    sidecar.onCancel = () => ({
      status: 200,
      body: {
        attemptId: "att-stage-v1",
        taskId: "card-stage-v1",
        channel: "flow_video",
        unit: "flow_video_credits",
        state: "submitted",
        flowVideoStage: "generating_bound",
      },
    });
    const cancelObs = await port.cancel({
      kind: "provider",
      runId,
      operationId: videoOp.operationId,
      attemptId: "att-stage-v1",
      requestIdentity: "req-att-stage-v1",
      providerTaskId: "card-stage-v1",
      accountBinding: videoOp.model,
    });
    assert.equal(cancelObs.flowVideoStage, undefined);

    // 5) 终态 succeeded 及后续本地缓存重查均不得带 flowVideoStage。
    sidecar.tasks.set("att-stage-v1", {
      attemptId: "att-stage-v1",
      taskId: "card-stage-v1",
      channel: "flow_video",
      unit: "flow_video_credits",
      state: "succeeded",
      creditsQuoted: 20,
      flowVideoStage: "download_pending",
      mediaFile: clip15,
      mediaSha256: clip15Sha,
      headerSha256: clip15Sha,
      contentType: "video/mp4",
    });
    const doneObs = await queryVideo();
    assert.equal(doneObs.state, "succeeded");
    assert.equal(doneObs.flowVideoStage, undefined);
    const cachedObs = await queryVideo();
    assert.equal(cachedObs.state, "succeeded");
    assert.equal(cachedObs.flowVideoStage, undefined);
  });

  it("多镜在途交叠余额隔离：清除 TS 遗留旧差不推算、保留独立报价与 1080p 选项，并跨进程真 Python 侧车联调单笔/交叠对照", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-flow-overlap-ts-"));
    const prevSocket = process.env.AGENT_FLOW_BROWSER_SOCKET;
    const clip15 = path.join(dir, "clip15.mp4");
    const clip15Sha = await makeVideoFixture(clip15, "1280x720", 15, 15);
    const clip1080 = path.join(dir, "clip1080.mp4");
    const clip1080Sha = await makeVideoFixture(clip1080, "1920x1080", 15, 15);

    // 第一部分：TS 端收到 balanceOverlap=true 时剥离混叠余额并清除 production_attempts.usage_json 中遗留旧差。
    const sidecar = await startFakeFlowSidecar(dir, {
      videoFile: clip1080,
      videoSha256: clip1080Sha,
      wavFile: sharedFixtures.wavFile,
      wavSha256: sharedFixtures.wavSha256,
    });
    process.env.AGENT_FLOW_BROWSER_SOCKET = sidecar.socketPath;
    t.after(async () => {
      if (prevSocket === undefined) delete process.env.AGENT_FLOW_BROWSER_SOCKET;
      else process.env.AGENT_FLOW_BROWSER_SOCKET = prevSocket;
      await sidecar.close();
      await rm(dir, { recursive: true, force: true });
    });

    const now = "2026-12-20T12:00:00.000Z";
    const udsClient = new FlowBrowserUdsClient({ socketPath: sidecar.socketPath, requestTimeoutMs: 5_000, diagnosticLog: () => {} });
    const { runtime, flowVideoBinding, port } = await createFlowRuntime({
      dataDir: dir,
      socketPath: sidecar.socketPath,
      clock: () => now,
      flowClient: udsClient,
    });
    t.after(() => runtime.close());
    const { conversation: conv } = runtime.service.createConversation("owner-1", { commandId: "cmd-conv-ov-ts", title: "交叠余额隔离" });
    const work = seedConfirmedWork(runtime.database, now, { ownerId: "owner-1", conversationId: conv.id }, "交叠余额隔离");

    sidecar.onQuote = body => ({
      status: 200,
      body: {
        channel: body.channel,
        quoteId: "qt-ov-ts-1",
        credits: 60,
        unit: "flow_video_credits",
        outputCount: 1,
        parameters: { ...(body.parameters as Record<string, unknown>), outputCount: 1 },
        observedBalance: 10000,
        expiresAt: "2026-12-20T12:15:00.000Z",
      },
    });
    const { proposal } = await runtime.service.prepareProposal("owner-1", conv.id, {
      commandId: "cmd-prep-ov-ts",
      spec: {
        workId: work.workId,
        title: "遗留旧差清理",
        purpose: "production",
        scope: "1 镜 15 秒高清",
        reviewInputs: [work.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("遗留旧差清理"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "ov-op-1",
          kind: "video",
          outputSlot: "v1",
          inputs: [{ kind: "text", text: "交叠余额遗留清理验证" }],
          maxCreateAttempts: 1,
          model: flowVideoBinding,
          modelSource: "user_named",
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 },
        }],
        finalOutput: { operationId: "ov-op-1", outputSlot: "v1" },
      },
    });
    const admit = runtime.service.acceptProposal("owner-1", proposal.id, {
      commandId: "cmd-admit-ov-ts",
      proposalDigest: proposal.digest,
    });
    const op = proposal.spec.operations[0]!;
    assert.equal(op.kind, "video");
    const attId = "att-ov-stale-clean";
    runtime.database.prepare(
      `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor, usage_json)
       VALUES (?, ?, ?, 1, ?, 'submit_started', 'running', 0, ?)`,
    ).run(
      attId,
      admit.run.id,
      op.operationId,
      `req-${attId}`,
      JSON.stringify({
        externalUnit: "flow_video_credits",
        estimatedExternalAmount: 60,
        observedBalanceDelta: -25,
        creditsSpent: 25,
        flow: {
          channel: "flow_video",
          quoteId: "qt-ov-ts-1",
          creditsQuoted: 60,
          outputCount: 1,
          observedBalanceBefore: 10000,
          downloadBalanceBefore: 9940,
          observedBalanceAfter: 9975,
        },
      }),
    );

    // 侧车标记 balanceOverlap=true 时，TS UDS 客户端与 FlowMediaPort 保留真实原始余额观测，仅抑制并清除被污染的 observedBalanceDelta / creditsSpent。
    sidecar.tasks.set(attId, {
      attemptId: attId,
      taskId: "card-ov-ts-1",
      channel: "flow_video",
      unit: "flow_video_credits",
      state: "succeeded",
      creditsQuoted: 60,
      observedBalanceBefore: 10000,
      downloadBalanceBefore: 9940,
      observedBalanceAfter: 9820,
      observedBalanceDelta: -180,
      balanceOverlap: true,
      downloadOption: "1080p_credits",
      mediaFile: clip1080,
      mediaSha256: clip1080Sha,
      headerSha256: clip1080Sha,
      contentType: "video/mp4",
    });

    const rawReply = await udsClient.getTask(attId, "flow_video");
    assert.equal(rawReply.balanceOverlap, true);
    assert.equal(rawReply.creditsQuoted, 60);
    assert.equal(rawReply.downloadOption, "1080p_credits");
    assert.equal(rawReply.observedBalanceBefore, 10000);
    assert.equal(rawReply.downloadBalanceBefore, 9940);
    assert.equal(rawReply.observedBalanceAfter, 9820);
    assert.equal(rawReply.observedBalanceDelta, undefined);

    const obsDone = await port.query({
      kind: "provider",
      runId: admit.run.id,
      operationId: op.operationId,
      attemptId: attId,
      requestIdentity: `req-${attId}`,
      providerTaskId: "card-ov-ts-1",
      accountBinding: op.model,
    });
    assert.equal(obsDone.state, "succeeded");
    assert.equal(obsDone.usage?.estimatedExternalAmount, 60);
    assert.equal(obsDone.usage?.observedBalanceDelta, undefined);
    assert.equal(obsDone.usage?.flow?.creditsQuoted, 60);
    assert.equal(obsDone.usage?.flow?.downloadOption, "1080p_credits");
    assert.equal(obsDone.usage?.flow?.observedBalanceBefore, 10000);
    assert.equal(obsDone.usage?.flow?.downloadBalanceBefore, 9940);
    assert.equal(obsDone.usage?.flow?.observedBalanceAfter, 9820);

    const storedUsageRow = runtime.database.prepare("SELECT usage_json FROM production_attempts WHERE id=?").get(attId) as { usage_json: string };
    const storedUsage = JSON.parse(storedUsageRow.usage_json) as Record<string, unknown>;
    assert.equal("observedBalanceDelta" in storedUsage, false, "DB usage_json 不得遗留旧 observedBalanceDelta");
    assert.equal("creditsSpent" in storedUsage, false, "DB usage_json 不得遗留 creditsSpent");
    const storedFlow = storedUsage.flow as Record<string, unknown>;
    assert.equal(storedFlow.creditsQuoted, 60);
    assert.equal(storedFlow.downloadOption, "1080p_credits");
    assert.equal(storedFlow.observedBalanceBefore, 10000);
    assert.equal(storedFlow.downloadBalanceBefore, 9940);
    assert.equal(storedFlow.observedBalanceAfter, 9820);
    assert.equal("creditsSpent" in storedFlow, false);

    // 第二部分：跨进程真 Python flow_browser_api.py <-> TS FlowBrowserUdsClient + FlowMediaPort 联调
    // 量化验证：非重叠单笔1保留 delta=-60；双镜交叠双方均清除 delta 且透传阶段信号；交叠后单笔2恢复 delta=-60。
    const pySocketPath = path.join(dir, "py-stage-overlap.sock");
    const pyStateDir = path.join(dir, "py-state");
    const ctrlFile = path.join(dir, "ctrl.json");
    await writeFile(ctrlFile, JSON.stringify({ phaseByAttempt: {} }), "utf8");

    const pyBridgeScript = `
import json, pathlib, shutil, sys
sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})
import scripts.flow_browser_api as api
import scripts.flow_browser_contract as contract
from scripts.ultra_media_common import TaskLedger

ctrl_file = pathlib.Path(${JSON.stringify(ctrlFile)})
video_src = pathlib.Path(${JSON.stringify(clip15)})

class StageOverlapDriver:
    def quote(self, req):
        return api.UiQuoteResult(
            channel=req.channel,
            credits=60,
            unit=contract.VIDEO_CREDIT_UNIT,
            output_count=1,
            parameters={**req.parameters, "outputCount": 1},
            observed_balance=25000,
            expires_at="2026-12-20T12:15:00Z",
        )
    def _build(self, attempt_id, output_dir, default_phase):
        cfg = json.loads(ctrl_file.read_text(encoding="utf-8"))
        phase = cfg.get("phaseByAttempt", {}).get(attempt_id, default_phase)
        tid = f"pycard-{attempt_id}"
        if phase in ("generating_bound", "download_pending"):
            return api.UiTaskResult(
                state="submitted",
                task_id=tid,
                credits_quoted=60,
                observed_balance_before=25000,
                not_submitted=False,
                flow_video_stage=phase,
            )
        dest = output_dir / f"{attempt_id}.mp4"
        shutil.copy2(video_src, dest)
        delta = -120 if "overlap" in attempt_id else -60
        return api.UiTaskResult(
            state="succeeded",
            task_id=tid,
            credits_quoted=60,
            credits_spent=-delta,
            observed_balance_before=25000,
            observed_balance_after=25000 + delta,
            observed_balance_delta=delta,
            media_path=dest,
        )
    def submit(self, req):
        return self._build(req.attempt_id, req.output_dir, "generating_bound")
    def query(self, req):
        return self._build(req.attempt_id, req.output_dir, "succeeded")
    def cancel(self, req):
        return api.UiTaskResult(state="cancelled", task_id=req.task_id, not_submitted=False)

state_dir = pathlib.Path(${JSON.stringify(pyStateDir)})
state_dir.mkdir(parents=True, exist_ok=True)
service = api.FlowBrowserApiService(
    ledger=TaskLedger(state_dir / "tasks.db"),
    driver=StageOverlapDriver(),
    media_root=state_dir / "media",
    clock=lambda: "2026-12-20T12:00:00Z",
)
server = api.FlowBrowserUdsServer(socket_path=pathlib.Path(${JSON.stringify(pySocketPath)}), service=service)
print("READY", flush=True)
try:
    server.serve_forever()
finally:
    server.close()
`;
    const pyProc = spawn("python3", ["-c", pyBridgeScript], { stdio: ["ignore", "pipe", "pipe"] });
    const pyErr: string[] = [];
    pyProc.stderr.on("data", (chunk: Buffer) => pyErr.push(chunk.toString("utf8")));
    await new Promise<void>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`Python 侧车启动超时: ${pyErr.join("")}`)), 10_000);
      pyProc.once("exit", code => { clearTimeout(timer); reject(new Error(`Python 侧车提前退出(${code}): ${pyErr.join("")}`)); });
      pyProc.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("READY")) { clearTimeout(timer); resolve(); }
      });
    });
    t.after(async () => {
      pyProc.kill("SIGTERM");
      await new Promise<void>(resolve => {
        pyProc.once("exit", () => resolve());
        setTimeout(() => { pyProc.kill("SIGKILL"); resolve(); }, 3_000);
      });
    });

    const pyClient = new FlowBrowserUdsClient({ socketPath: pySocketPath, requestTimeoutMs: 10_000, diagnosticLog: () => {} });
    const pyDir = path.join(dir, "studio-py");
    const { runtime: pyRuntime, flowVideoBinding: pyVideoBinding, port: pyPort } = await createFlowRuntime({
      dataDir: pyDir,
      socketPath: pySocketPath,
      clock: () => now,
      flowClient: pyClient,
    });
    t.after(() => pyRuntime.close());
    const { conversation: pyConv } = pyRuntime.service.createConversation("owner-1", { commandId: "cmd-py-ov-conv", title: "跨进程交叠对照" });
    const pyWork = seedConfirmedWork(pyRuntime.database, now, { ownerId: "owner-1", conversationId: pyConv.id }, "跨进程交叠对照");
    const { proposal: pyProp } = await pyRuntime.service.prepareProposal("owner-1", pyConv.id, {
      commandId: "cmd-py-ov-prep",
      spec: {
        workId: pyWork.workId,
        title: "4镜单笔与交叠对照",
        purpose: "production",
        scope: "4 镜 15 秒",
        reviewInputs: [pyWork.reviewInput],
        inputSources: [],
        outputTarget: finalVideoTarget("4镜单笔与交叠对照"),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [
          { operationId: "solo-1", kind: "video", outputSlot: "c1", inputs: [{ kind: "text", text: "对照单笔1" }], maxCreateAttempts: 1, model: pyVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
          { operationId: "ov-1", kind: "video", outputSlot: "c2", inputs: [{ kind: "text", text: "对照交叠A" }], maxCreateAttempts: 1, model: pyVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
          { operationId: "ov-2", kind: "video", outputSlot: "c3", inputs: [{ kind: "text", text: "对照交叠B" }], maxCreateAttempts: 1, model: pyVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
          { operationId: "solo-2", kind: "video", outputSlot: "c4", inputs: [{ kind: "text", text: "对照单笔2" }], maxCreateAttempts: 1, model: pyVideoBinding, modelSource: "user_named",
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", hdMaxCredits: 5 } },
        ],
        finalOutput: { operationId: "solo-2", outputSlot: "c4" },
      },
    });
    const pyAdmit = pyRuntime.service.acceptProposal("owner-1", pyProp.id, {
      commandId: "cmd-py-ov-admit",
      proposalDigest: pyProp.digest,
    });
    const pyOp = (id: string) => pyProp.spec.operations.find((o): o is Extract<typeof o, { kind: "video" }> => o.kind === "video" && o.operationId === id)!;
    const mkAttempt = (attemptId: string, operationId: string) => {
      pyRuntime.database.prepare(
        `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor)
         VALUES (?, ?, ?, 1, ?, 'submit_started', 'running', 0)`,
      ).run(attemptId, pyAdmit.run.id, operationId, `req-${attemptId}`);
    };
    const setPhases = (phaseByAttempt: Record<string, string>) => writeFile(ctrlFile, JSON.stringify({ phaseByAttempt }), "utf8");

    // 1) 非重叠单笔 1：generating_bound -> download_pending -> succeeded，保留 delta=-60。
    mkAttempt("att-py-solo-1", "solo-1");
    await setPhases({ "att-py-solo-1": "generating_bound" });
    const s1Sub = await pyPort.submit({
      runId: pyAdmit.run.id, snapshotId: pyAdmit.run.snapshotId, attemptId: "att-py-solo-1",
      requestIdentity: "req-att-py-solo-1", operationId: "solo-1", operation: pyOp("solo-1"), resolvedInputs: [],
    }, issueSubmitPermit("att-py-solo-1", 1));
    assert.equal(validatorFor("ExecutionObservation")(s1Sub).ok, true);
    assert.equal(s1Sub.flowVideoStage, "generating_bound");

    await setPhases({ "att-py-solo-1": "download_pending" });
    const s1Dl = await pyPort.query({
      kind: "provider", runId: pyAdmit.run.id, operationId: "solo-1", attemptId: "att-py-solo-1",
      requestIdentity: "req-att-py-solo-1", providerTaskId: s1Sub.providerTaskId, accountBinding: pyVideoBinding,
    });
    assert.equal(s1Dl.flowVideoStage, "download_pending");
    assert.match(s1Dl.message ?? "", /导出.*下载|等待.*下载/);

    await setPhases({ "att-py-solo-1": "succeeded" });
    const s1Done = await pyPort.query({
      kind: "provider", runId: pyAdmit.run.id, operationId: "solo-1", attemptId: "att-py-solo-1",
      requestIdentity: "req-att-py-solo-1", providerTaskId: s1Sub.providerTaskId, accountBinding: pyVideoBinding,
    });
    assert.equal(s1Done.state, "succeeded");
    assert.equal(s1Done.flowVideoStage, undefined);
    assert.equal(s1Done.usage?.observedBalanceDelta, -60);
    assert.equal(s1Done.usage?.flow?.observedBalanceBefore, 25000);
    assert.equal(s1Done.usage?.flow?.observedBalanceAfter, 24940);

    // 2) 双镜交叠：镜 A 在 generating_bound 在途时提交镜 B -> 双方均清除余额差且完整保留独立报价 60。
    mkAttempt("att-py-overlap-a", "ov-1");
    mkAttempt("att-py-overlap-b", "ov-2");
    await setPhases({ "att-py-overlap-a": "generating_bound", "att-py-overlap-b": "generating_bound" });
    const ovASub = await pyPort.submit({
      runId: pyAdmit.run.id, snapshotId: pyAdmit.run.snapshotId, attemptId: "att-py-overlap-a",
      requestIdentity: "req-att-py-overlap-a", operationId: "ov-1", operation: pyOp("ov-1"), resolvedInputs: [],
    }, issueSubmitPermit("att-py-overlap-a", 1));
    assert.equal(ovASub.flowVideoStage, "generating_bound");

    const ovBSub = await pyPort.submit({
      runId: pyAdmit.run.id, snapshotId: pyAdmit.run.snapshotId, attemptId: "att-py-overlap-b",
      requestIdentity: "req-att-py-overlap-b", operationId: "ov-2", operation: pyOp("ov-2"), resolvedInputs: [],
    }, issueSubmitPermit("att-py-overlap-b", 1));
    assert.equal(ovBSub.flowVideoStage, "generating_bound");

    await setPhases({ "att-py-overlap-a": "download_pending", "att-py-overlap-b": "download_pending" });
    const ovADl = await pyPort.query({
      kind: "provider", runId: pyAdmit.run.id, operationId: "ov-1", attemptId: "att-py-overlap-a",
      requestIdentity: "req-att-py-overlap-a", providerTaskId: ovASub.providerTaskId, accountBinding: pyVideoBinding,
    });
    assert.equal(ovADl.flowVideoStage, "download_pending");

    await setPhases({ "att-py-overlap-a": "succeeded", "att-py-overlap-b": "succeeded" });
    const ovADone = await pyPort.query({
      kind: "provider", runId: pyAdmit.run.id, operationId: "ov-1", attemptId: "att-py-overlap-a",
      requestIdentity: "req-att-py-overlap-a", providerTaskId: ovASub.providerTaskId, accountBinding: pyVideoBinding,
    });
    const ovBDone = await pyPort.query({
      kind: "provider", runId: pyAdmit.run.id, operationId: "ov-2", attemptId: "att-py-overlap-b",
      requestIdentity: "req-att-py-overlap-b", providerTaskId: ovBSub.providerTaskId, accountBinding: pyVideoBinding,
    });
    for (const [label, obs] of [["交叠前一单A", ovADone], ["交叠后一单B", ovBDone]] as const) {
      assert.equal(obs.state, "succeeded", label);
      assert.equal(obs.flowVideoStage, undefined, label);
      assert.equal(obs.usage?.estimatedExternalAmount, 60, `${label} 保留真实独立报价`);
      assert.equal(obs.usage?.flow?.creditsQuoted, 60, `${label} 保留 creditsQuoted`);
      assert.equal(obs.usage?.observedBalanceDelta, undefined, `${label} 禁止推导单镜余额差`);
      assert.equal(obs.usage?.flow?.observedBalanceBefore, 25000, `${label} 保留真实原始余额观测 before`);
      assert.equal(obs.usage?.flow?.observedBalanceAfter, 24880, `${label} 保留真实原始余额观测 after`);
    }

    // 3) 交叠结束后非重叠单笔 2：恢复正常 delta=-60，严禁影响非重叠任务。
    mkAttempt("att-py-solo-2", "solo-2");
    await setPhases({ "att-py-solo-2": "succeeded" });
    const s2Done = await pyPort.submit({
      runId: pyAdmit.run.id, snapshotId: pyAdmit.run.snapshotId, attemptId: "att-py-solo-2",
      requestIdentity: "req-att-py-solo-2", operationId: "solo-2", operation: pyOp("solo-2"), resolvedInputs: [],
    }, issueSubmitPermit("att-py-solo-2", 1));
    assert.equal(s2Done.state, "succeeded");
    assert.equal(s2Done.usage?.observedBalanceDelta, -60);
    assert.equal(s2Done.usage?.flow?.observedBalanceBefore, 25000);
    assert.equal(s2Done.usage?.flow?.observedBalanceAfter, 24940);
  });
});
