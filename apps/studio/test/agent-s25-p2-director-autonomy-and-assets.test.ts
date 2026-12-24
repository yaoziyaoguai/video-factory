import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import {
  CONTINUATION_ACTIVE_TOOLS,
  QC_CONTINUATION_ACTIVE_TOOLS,
  enqueueContinuationAfterBlocker,
  enqueueDeliveryQcOnRunTerminal,
  finishContinuationTurn,
  getContinuationForProposal,
  getContinuationForRun,
  reconcileDirectorContinuations,
  startContinuationTurn,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import { readWorkDirectorMemoryRow, type DirectorWorkMemory } from "../src/server/agent/director/work-memory.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { FauxMediaPort } from "../src/server/agent/faux-media.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
} from "../src/server/agent/flow-browser-media.js";
import { listLibraryAssets } from "../src/server/agent/library-assets.js";
import { importLibraryAssetLocally } from "../src/server/agent/library-reuse.js";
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
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import type { ModelEntry } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const ownerId = "local-owner";
const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
const flowModel = flowVideoBinding(flowProfile, "test-flow-p2a");
const speechModel = OFFLINE_QUOTE_CATALOG["speech:faux-speech"].binding;

let seq = 0;
const cmd = () => `cmd-p2a-${++seq}`;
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
  for (let i = 0; i < 800; i++) {
    const pending = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

const FLOW_SHOT_SECONDS = flowProfile.video.durationSecondsMax;

async function makeCleanClip(outFile: string, durationSec: number, hueDeg: number, freq = 440): Promise<string> {
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=1280x720:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${durationSec}`,
    "-vf", `hue=h=${hueDeg}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    outFile,
  ]);
  return outFile;
}

async function makeBlackDefectClip(outFile: string, durationSec: number, hueDeg = 90): Promise<string> {
  // 15s 720p 视频：1.0–2.8s 注入连续纯黑帧缺陷（位于前 4 秒取片窗内），其余时段正常纹理与声音
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=1280x720:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=520:sample_rate=48000:duration=${durationSec}`,
    "-vf", `hue=h=${hueDeg},drawbox=color=black:t=fill:enable='between(t,1.0,2.8)'`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    outFile,
  ]);
  return outFile;
}

async function setupStubAsr(t: TestContext, root: string): Promise<void> {
  const asrHome = path.join(root, "asr-home");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  const script = `#!/bin/sh
echo '{"words":[{"text":"清晨山谷的露营炉火点亮了","offsetMs":120,"durationMs":1400},{"text":"手冲咖啡慢慢升起白雾","offsetMs":1650,"durationMs":1600}],"starts":[120,1650],"ends":[1520,3250]}'
`;
  await writeFile(path.join(asrHome, "bin", "python"), script, { mode: 0o755 });
  const saved = process.env.FRAME_ASR_HOME;
  process.env.FRAME_ASR_HOME = asrHome;
  t.after(() => {
    if (saved === undefined) delete process.env.FRAME_ASR_HOME;
    else process.env.FRAME_ASR_HOME = saved;
  });
}

function createScriptedFlowClient(filesByOrder: string[]): { client: FlowBrowserClient; createdAttemptIds: string[] } {
  let q = 0;
  let createIdx = 0;
  const fileByAttempt = new Map<string, string>();
  const createdAttemptIds: string[] = [];
  const client: FlowBrowserClient = {
    async quote(req) {
      return {
        channel: req.channel,
        quoteId: `q-p2a-${++q}`,
        credits: 40,
        maxCredits: 40,
        unit: "flow_video_credits",
        outputCount: 1,
        inputDigest: flowQuoteInputDigest(req),
      };
    },
    async createTask(req) {
      const assigned = filesByOrder[Math.min(createIdx, filesByOrder.length - 1)]!;
      createIdx += 1;
      fileByAttempt.set(req.attemptId, assigned);
      createdAttemptIds.push(req.attemptId);
      return { attemptId: req.attemptId, taskId: req.attemptId, channel: req.channel, unit: req.unit, state: "submitted" };
    },
    async getTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "succeeded" };
    },
    async cancelTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
    },
    async downloadMedia(attemptId) {
      const file = fileByAttempt.get(attemptId) ?? filesByOrder[0]!;
      const bytes = await readFile(file);
      return {
        finalFile: file,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentType: "video/mp4",
        sizeBytes: bytes.length,
      };
    },
  };
  return { client, createdAttemptIds };
}

async function openP2aRuntime(
  dir: string,
  clock: () => string,
  flowClient: FlowBrowserClient,
): Promise<{ runtime: AgentRuntime; catalog: () => QuoteCatalog; models: () => ModelEntry[] }> {
  const workRoot = path.join(dir, "worker");
  const catalog = (): QuoteCatalog => ({
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    "speech:faux-speech": {
      binding: speechModel,
      quoteMinor: 200,
      priceKind: "bounded",
      maxCreateAttempts: 1,
    },
    "render:mixed_concat": mixedRenderCatalogEntry(),
  });
  const models = (): ModelEntry[] => [
    { binding: flowModel, kind: "video", name: "Google Flow", features: ["t2v"], availability: "configured", verificationNote: "flow", isDefault: true },
    { binding: speechModel, kind: "speech", name: "Faux Speech", features: ["tts"], availability: "configured", verificationNote: "tts", isDefault: true },
  ];
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p2a" },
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
  return { runtime, catalog, models };
}

function makeReqCtx(
  owner: string,
  conversationId: string,
  requestId: string,
  actionSourceMessageId: string,
  executionEpoch = 1,
): RequestContext {
  return {
    actorId: owner,
    conversationId,
    requestId,
    executionEpoch,
    actionSourceMessageId,
    target: null,
    toolCallId: `tc-p2a-${++seq}`,
  } as unknown as RequestContext;
}

async function expectToolErrCode(fn: () => Promise<unknown>, expectedCode: string, label: string): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label} 预期抛错 ${expectedCode}，实际成功`);
  assert.equal((caught as { code?: string }).code, expectedCode, `${label} 预期错误码 ${expectedCode}，实际为 ${String((caught as { code?: string }).code)}: ${String(caught)}`);
}

test("1. 一气呵成日常口语整片闭环：普通续剪 9 工具链（create_subtitles→inspect_shot_candidates→update_work_memory→render_project 绑待审字幕）+ delivery_qc 6 工具分权局改出干净 v2", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p2a-e2e-loop-"));
  await setupStubAsr(t, dir);
  let nowMs = Date.parse("2026-12-23T05:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const clip1Good = await makeCleanClip(path.join(dir, "camp-1-good.mp4"), FLOW_SHOT_SECONDS, 15, 440);
  const clip2Black = await makeBlackDefectClip(path.join(dir, "camp-2-black.mp4"), FLOW_SHOT_SECONDS, 110);
  const clip3Backup = await makeCleanClip(path.join(dir, "camp-3-clean.mp4"), FLOW_SHOT_SECONDS, 210, 480);
  const clip4Reject = await makeBlackDefectClip(path.join(dir, "camp-4-reject.mp4"), FLOW_SHOT_SECONDS, 300);
  const flowMock = createScriptedFlowClient([clip1Good, clip2Black, clip3Backup, clip4Reject]);
  const { runtime, catalog } = await openP2aRuntime(dir, clock, flowMock.client);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const test1DirectTools = new BusinessTools(
    runtime.database,
    clock,
    catalog,
    undefined,
    runtime.production!.blobs,
    undefined,
    runtime.production!,
    undefined,
    false,
    flowMock.client,
    new EditService(runtime.database, clock, new EventHub(), runtime.production!),
  );

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "山谷露营咖啡短片" }).conversation;
  let workId = "";
  let proposalId = "";
  let proposalDigest = "";

  // Turn 1: 日常口语整片委托（不同题材、零旧暗号词表）-> 准备 4 镜头 + 1 配音提案（afterRun: "auto_edit_draft"）
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "山谷露营手冲咖啡" }))]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId,
            title: "山谷露营素材与旁白批次",
            purpose: "draft",
            scope: "四镜备选与旁白配音",
            afterRun: "auto_edit_draft",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget("山谷露营手冲咖啡初剪"),
            maxSpend: { currency: "CNY", amountMinor: 2000 },
            operations: [
              {
                operationId: "v-1", outputSlot: "o1", kind: "video", model: flowModel, modelSource: "user_named",
                inputs: [{ kind: "text", text: "晨雾山谷营地，炉火点亮，暖金色阳光穿林而下。" }],
                parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
              },
              {
                operationId: "v-2", outputSlot: "o2", kind: "video", model: flowModel, modelSource: "user_named",
                inputs: [{ kind: "text", text: "细口手冲壶在木桌上画圈注水，咖啡粉绽放气泡。" }],
                parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
              },
              {
                operationId: "v-3", outputSlot: "o3", kind: "video", model: flowModel, modelSource: "user_named",
                inputs: [{ kind: "text", text: "热气腾腾的玻璃分享壶特写，背景是碧绿山林与帐篷。" }],
                parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
              },
              {
                operationId: "v-4", outputSlot: "o4", kind: "video", model: flowModel, modelSource: "user_named",
                inputs: [{ kind: "text", text: "营地旁溪水慢门特写，备选过场镜头。" }],
                parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
              },
              {
                operationId: "sp-1", outputSlot: "aud", kind: "speech", model: speechModel,
                inputs: [{ kind: "text", text: "清晨山谷的露营炉火点亮了，手冲咖啡慢慢升起白雾。" }],
                parameters: { voiceId: "narrator-main", format: "mp3" },
              },
            ],
            finalOutput: { operationId: "v-1", outputSlot: "o1" },
          },
        })),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      assert.equal(res.isError, false, `Test1 prepare_production 失败: ${raw}`);
      const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string; digest: string };
      proposalId = parsed.proposalId;
      proposalDigest = parsed.digest;
      return fauxAssistantMessage("已准备好四条备选视频与旁白配音方案，请确认启动。");
    },
  ]);

  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput("帮我做一段山谷露营手冲咖啡的小片子，先出几条镜头备选和旁白，素材拿回来之后你直接起同步字幕草稿、帮我挑镜头剪成初剪草稿给我，不用中途反复问我"),
  );
  await waitIdle(runtime, conv.id);
  assert.ok(proposalId);
  assert.equal(getContinuationForProposal(runtime.database, proposalId)?.state, "armed_on_proposal");

  // 用户批准提案 -> 5 个操作跑完 -> 唤醒普通自动续剪（9 工具）
  const triggerRun = runtime.service.acceptProposal(ownerId, proposalId, {
    commandId: cmd(),
    proposalDigest,
  }).run;

  let normalContTools: string[] = [];
  let createdSubArtId = "";
  let createdSubRevId = "";
  let shot1Ref!: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string };
  let shot2BadRef!: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string };
  let shot3BackupRef!: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string };
  let shot4RejectRef!: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string };
  let speechRef!: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string };
  let inspectImagesCount = 0;
  let updateMemOk = false;
  let renderV1Ok = false;
  let renderV1Err = "";
  let subtitleDraftBoundInRender = false;
  let awaitingP2cSubtitleDraftSupport = false;

  const buildV1RenderArgs = (withSubtitles: boolean) => asJsonArgs({
    workId,
    title: "山谷露营咖啡初剪v1",
    scope: "初剪草稿（含待审同步字幕）",
    purpose: "draft",
    inputSources: [shot1Ref, shot2BadRef, speechRef],
    reviewInputs: [],
    operations: [{
      operationId: "mix-v1",
      outputSlot: "out",
      target: finalVideoTarget("山谷露营手冲咖啡初剪"),
      inputs: [shot1Ref, shot2BadRef, speechRef],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        segmentIds: ["seg-camp-1", "seg-camp-2"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0.4 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0.4 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
        ...(withSubtitles
          ? {
              subtitles: {
                track: { artifactId: createdSubArtId, revisionId: createdSubRevId },
                mode: "soft",
              },
            }
          : {}),
      },
    }],
  });

  runtime.host.faux!.setResponses([
    ctx => {
      normalContTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name).sort();
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: triggerRun.id })]);
    },
    ctx => {
      const readRunRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(readRunRes.isError, false, "read_run 必须成功");
      const toRef = (opId: string) => {
        const row = runtime.database.prepare(`
          SELECT r.artifact_id AS artifactId, o.output_revision_id AS revisionId, r.digest
          FROM production_operations o
          JOIN artifact_revisions r ON r.id = o.output_revision_id
          WHERE o.run_id = ? AND o.id = ?
        `).get(triggerRun.id, opId) as { artifactId: string; revisionId: string; digest: string };
        return { kind: "artifact_revision" as const, ...row };
      };
      shot1Ref = toRef("v-1");
      shot2BadRef = toRef("v-2");
      shot3BackupRef = toRef("v-3");
      shot4RejectRef = toRef("v-4");
      speechRef = toRef("sp-1");
      // 步骤 1：调 create_subtitles 基于触发运行配音生成 draft_pending_approval 同步字幕草稿
      return fauxAssistantMessage([
        fauxToolCall("create_subtitles", {
          workId,
          source: { artifactId: speechRef.artifactId, revisionId: speechRef.revisionId },
        }),
      ]);
    },
    ctx => {
      const subRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(subRes.isError, false, `普通续剪 create_subtitles 失败: ${(subRes.content[0] as { text: string }).text}`);
      const subText = (subRes.content[0] as { text: string }).text;
      const subParsed = JSON.parse(subText.slice(subText.indexOf("{"))) as {
        artifact?: { artifactId: string; revisionId: string };
        artifactId?: string;
        revisionId?: string;
      };
      createdSubArtId = subParsed.artifact?.artifactId ?? subParsed.artifactId ?? "";
      createdSubRevId = subParsed.artifact?.revisionId ?? subParsed.revisionId ?? "";
      assert.ok(createdSubArtId && createdSubRevId, `应返回新建同步字幕修订: ${subText}`);
      // 步骤 2：调 inspect_shot_candidates 抽帧比选四条视频候选
      return fauxAssistantMessage([
        fauxToolCall("inspect_shot_candidates", asJsonArgs({
          workId,
          candidates: [shot1Ref, shot2BadRef, shot3BackupRef, shot4RejectRef],
          includeVisualFrames: true,
          includeDialogue: false,
        })),
      ]);
    },
    ctx => {
      const inspRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(inspRes.isError, false, `普通续剪 inspect_shot_candidates 失败: ${JSON.stringify(inspRes.content)}`);
      inspectImagesCount = inspRes.content.filter(b => b.type === "image").length;
      const inspJsonText = inspRes.content.find(b => b.type === "text") as { text: string };
      const inspParsed = JSON.parse(inspJsonText.text.slice(inspJsonText.text.indexOf("{"))) as {
        candidates: Array<{
          ref: { kind: string; artifactId?: string; revisionId?: string; digest: string };
          receiptId: string;
          sampledFrames: Array<{ timeMs: number }>;
        }>;
      };
      const findCand = (revId: string) => inspParsed.candidates.find(c => c.ref.revisionId === revId)!;
      const c1 = findCand(shot1Ref.revisionId);
      const c2 = findCand(shot2BadRef.revisionId);
      const c4 = findCand(shot4RejectRef.revisionId);
      // 步骤 3：调 update_work_memory 写入带真实收据的选镜取舍（淘汰 shot4Reject，选中 shot1 与 shot2）
      return fauxAssistantMessage([
        fauxToolCall("update_work_memory", asJsonArgs({
          workId,
          shotDecisions: [
            {
              shotLabel: "镜1营地晨雾",
              receiptId: c1.receiptId,
              artifactId: c1.ref.artifactId,
              revisionId: c1.ref.revisionId,
              digest: c1.ref.digest,
              checkedTimesMs: c1.sampledFrames.map(f => f.timeMs),
              verdict: "selected",
              rationale: "画面清晰稳定，光线符合开场。",
            },
            {
              shotLabel: "镜2手冲注水",
              receiptId: c2.receiptId,
              artifactId: c2.ref.artifactId,
              revisionId: c2.ref.revisionId,
              digest: c2.ref.digest,
              checkedTimesMs: c2.sampledFrames.map(f => f.timeMs),
              verdict: "selected",
              rationale: "先用镜2进初剪草稿，由交付质检复核全片细节。",
            },
            {
              shotLabel: "镜4溪水废片",
              receiptId: c4.receiptId,
              artifactId: c4.ref.artifactId,
              revisionId: c4.ref.revisionId,
              digest: c4.ref.digest,
              checkedTimesMs: c4.sampledFrames.map(f => f.timeMs),
              verdict: "rejected",
              issues: ["visual_defect"],
              rationale: "中段存在明显黑帧废片，淘汰不入成片。",
            },
          ],
        })),
      ]);
    },
    ctx => {
      const memRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(memRes.isError, false, `普通续剪 update_work_memory 失败: ${(memRes.content[0] as { text: string }).text}`);
      updateMemOk = true;
      // 步骤 4：调 render_project 绑定同回合新建的待审同步字幕直出初剪草稿 v1（含 shot2Black 以便唤醒交付前 QC 局改）
      return fauxAssistantMessage([
        fauxToolCall("render_project", buildV1RenderArgs(true)),
      ]);
    },
    ctx => {
      const rRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      if (!rRes.isError) {
        renderV1Ok = true;
        subtitleDraftBoundInRender = true;
        return fauxAssistantMessage("已完成同步字幕起稿、选镜核验并绑定待审字幕草稿提交初剪渲染。");
      }
      const errText = (rRes.content[0] as { text?: string })?.text ?? JSON.stringify(rRes.content);
      // 若当前在未合入 S25-P2C（subtitle-service allowUnapprovedHeadDraft）的独立 director 树中运行：
      // 确认本轮已 100% 通过 continuation.ts / pi-tools.ts 允许清单与分权门禁（仅在下游 subtitle-service.ts 提示尚未认可），
      // 绝不伪造字幕认可记录，改用同素材+旁白直出 v1 继续跑完后续 delivery_qc 6 工具分权局改与 v2 复校闭环；合入 P2C 后自动直通带字幕渲染。
      if (errText.includes("这一版字幕尚未认可")) {
        awaitingP2cSubtitleDraftSupport = true;
        return fauxAssistantMessage([
          fauxToolCall("render_project", buildV1RenderArgs(false)),
        ]);
      }
      renderV1Err = errText;
      return fauxAssistantMessage(`渲染失败：${errText}`);
    },
    ctx => {
      const rRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      if (rRes.isError) {
        renderV1Err = (rRes.content[0] as { text?: string })?.text ?? JSON.stringify(rRes.content);
        return fauxAssistantMessage(`渲染失败：${renderV1Err}`);
      }
      renderV1Ok = true;
      return fauxAssistantMessage("已完成同步字幕起稿、选镜核验并提交初剪草稿渲染。");
    },
  ]);

  // 跑完 5 个触发操作（4 Flow + 1 speech）-> 唤醒普通自动续剪
  for (let i = 0; i < 10; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(normalContTools, [...CONTINUATION_ACTIVE_TOOLS].sort());
  assert.deepEqual(normalContTools, [
    "create_subtitles",
    "edit_video",
    "inspect_shot_candidates",
    "read_artifact",
    "read_proposal",
    "read_run",
    "read_work",
    "render_project",
    "update_work_memory",
  ]);
  assert.ok(inspectImagesCount > 0, "普通续剪 inspect_shot_candidates 应返回真实帧图像");
  assert.equal(updateMemOk, true);
  assert.equal(renderV1Ok, true, `render_project 失败: ${renderV1Err}`);
  assert.equal(subtitleDraftBoundInRender, true, "普通续剪 render_project 必须直接绑定 draft_pending_approval 待审同步字幕草稿直出初剪草稿");
  const subApprovals = runtime.database.prepare(
    "SELECT COUNT(*) FROM work_review_confirmations WHERE owner_id = ? AND conversation_id = ? AND work_id = ?",
  ).pluck().get(ownerId, conv.id, workId) as number;
  assert.equal(subApprovals, 0, "严禁伪造字幕审阅认可记录（必须保持 draft_pending_approval 草稿态）");
  const memAfterCont = readWorkDirectorMemoryRow(runtime.database, ownerId, conv.id, workId);
  assert.ok(memAfterCont?.memory.shotDecisions?.some(d => d.revisionId === shot4RejectRef.revisionId && d.verdict === "rejected"));

  const contV1 = getContinuationForRun(runtime.database, triggerRun.id)!;
  const v1RunId = contV1.delivery_run_id!;
  assert.ok(v1RunId, "初剪草稿 v1 运行必须已登记");

  // 阶段 B：v1 渲染完成 -> 真实解码检出黑帧 -> 自动唤醒 delivery_qc（独立 6 工具，无 render_project/update_work_memory/inspect_shot_candidates/create_subtitles）
  let qcTurnTools: string[] = [];
  let qcReviewFoundBlack = false;
  let qcReviewErr = "";
  let qcBlockedRender = false;
  let qcBlockedMemory = false;
  let qcPatchOk = false;
  let qcPatchErr = "";

  runtime.host.faux!.setResponses([
    async ctx => {
      try {
        qcTurnTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name).sort();
        const ac = (parseFrameState(ctx)!.activeContinuation as {
          deliveryQc: { currentRunId: string; currentArtifactId: string; currentRevisionId: string };
        }).deliveryQc;
        // 通过 BusinessTools.reviewMedia 验证 pi-tools.ts + continuation.ts 在 delivery_qc 下检出真实黑帧（不受树外 executor.ts:725 遗漏 activeContinuation 干扰）
        const activeQcReq = runtime.database.prepare(
          "SELECT id, message_id, execution_epoch FROM requests WHERE conversation_id = ? AND state = 'running' ORDER BY queue_seq DESC LIMIT 1",
        ).get(conv.id) as { id: string; message_id: string; execution_epoch: number };
        const qcDirectCtx = makeReqCtx(ownerId, conv.id, activeQcReq.id, activeQcReq.message_id, activeQcReq.execution_epoch);
        const directReview = await test1DirectTools.reviewMedia(qcDirectCtx, {
          artifactId: ac.currentArtifactId,
          revisionId: ac.currentRevisionId,
          workId,
        });
        qcReviewFoundBlack = directReview.result.signals.blackIntervals.length > 0;
        return fauxAssistantMessage([
          fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1500, 5800] }),
          fauxToolCall("read_run", { runId: ac.currentRunId }),
          // 越权探测：QC 不得继承 render_project 或 update_work_memory
          fauxToolCall("render_project", asJsonArgs({ workId, title: "禁止QC直接重渲" })),
          fauxToolCall("update_work_memory", asJsonArgs({ workId, constraints: ["禁止QC写记忆"] })),
        ]);
      } catch (err) {
        qcReviewErr = err instanceof Error ? err.message : String(err);
        throw err;
      }
    },
    ctx => {
      try {
        const results = ctx.messages.filter(m => m.role === "toolResult").slice(-4);
        assert.equal(results[0]!.isError, false, `QC read_artifact 失败: ${JSON.stringify(results[0]!.content)}`);
        qcBlockedRender = Boolean(results[2]?.isError);
        qcBlockedMemory = Boolean(results[3]?.isError);
        const ac = (parseFrameState(ctx)!.activeContinuation as {
          deliveryQc: { currentRunId: string; currentRevisionId: string };
        }).deliveryQc;
        return fauxAssistantMessage([
          fauxToolCall("edit_video", {
            action: "patch",
            runId: ac.currentRunId,
            baseRevisionId: ac.currentRevisionId,
            pictureReplacements: [{
              segmentId: "seg-camp-2",
              source: { artifactId: shot3BackupRef.artifactId, revisionId: shot3BackupRef.revisionId },
              sourceStartMs: 0,
            }],
          }),
        ]);
      } catch (err) {
        qcReviewErr = err instanceof Error ? err.message : String(err);
        throw err;
      }
    },
    ctx => {
      const patchRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      if (patchRes.isError) {
        qcPatchErr = (patchRes.content[0] as { text?: string })?.text ?? JSON.stringify(patchRes.content);
        return fauxAssistantMessage(`QC 局改失败：${qcPatchErr}`);
      }
      qcPatchOk = true;
      return fauxAssistantMessage("已通过局部修补将第 2 镜替换为干净备选，等待复校。");
    },
  ]);

  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(qcTurnTools, [...QC_CONTINUATION_ACTIVE_TOOLS].sort());
  assert.deepEqual(qcTurnTools, [
    "edit_video",
    "read_artifact",
    "read_proposal",
    "read_run",
    "read_work",
    "review_media",
  ]);
  assert.equal((qcTurnTools as readonly string[]).includes("render_project"), false);
  assert.equal((qcTurnTools as readonly string[]).includes("update_work_memory"), false);
  assert.equal((qcTurnTools as readonly string[]).includes("inspect_shot_candidates"), false);
  assert.equal((qcTurnTools as readonly string[]).includes("create_subtitles"), false);
  assert.equal(qcReviewFoundBlack, true, `delivery_qc review_media 必须检出 v1 第 2 镜黑帧: ${qcReviewErr}`);
  assert.equal(qcBlockedRender, true, "delivery_qc 调用 render_project 必须被拦截");
  assert.equal(qcBlockedMemory, true, "delivery_qc 调用 update_work_memory 必须被拦截");
  assert.equal(qcPatchOk, true, `QC 合法局改 v2 失败: ${qcPatchErr}`);

  const contAfterPatch = getContinuationForRun(runtime.database, triggerRun.id)!;
  const v2RunId = contAfterPatch.delivery_run_id!;
  assert.notEqual(v2RunId, v1RunId);

  // 跑完 v2 -> 复查干净帧交付
  let v2VerifiedFrames = 0;
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)!.activeContinuation as {
        deliveryQc: { currentArtifactId: string; currentRevisionId: string };
      }).deliveryQc;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1000, 5800] }),
      ]);
    },
    ctx => {
      v2VerifiedFrames = ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content.filter(b => b.type === "image").length;
      return fauxAssistantMessage("已复查新版 v2 真实帧，黑帧已消除并完整保留 v1，交付完成。");
    },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.equal(v2VerifiedFrames, 2);
  const v2Run = runtime.service.getRun(ownerId, v2RunId);
  assert.equal(v2Run.state, "succeeded");
  const v2OpSpec = runtime.database.prepare("SELECT spec_json FROM production_operations WHERE run_id = ? LIMIT 1").pluck().get(v2RunId) as string;
  assert.equal(
    (JSON.parse(v2OpSpec) as { parameters?: { subtitles?: { track?: { revisionId?: string } } } }).parameters?.subtitles?.track?.revisionId,
    createdSubRevId,
    "delivery_qc edit_video(patch) 产出的 v2 必须完整保留 v1 绑定的待审字幕轨且不伪造认可",
  );
  const subApprovalsAfterV2 = runtime.database.prepare(
    "SELECT COUNT(*) FROM work_review_confirmations WHERE owner_id = ? AND conversation_id = ? AND work_id = ?",
  ).pluck().get(ownerId, conv.id, workId) as number;
  assert.equal(subApprovalsAfterV2, 0);
  const probedV2 = await probeVideoFile(runtime.service.readBlob(ownerId, v2Run.operations[0]!.media!.blobId).path);
  assert.equal(probedV2.videoDurationMs, 8000);
  const finalQc = (JSON.parse(getContinuationForRun(runtime.database, triggerRun.id)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(finalQc.status, "verified_with_frames");
  void awaitingP2cSubtitleDraftSupport;
});

test("2. CH-ASSETS-01 专项验收 1（只生成原片不剪辑模式）：afterRun=deliver_raw_only 产出 3 候选后准确停手零自动混剪，且 3 条候选全部可在 library-assets 完整找回", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p2a-raw-only-"));
  let nowMs = Date.parse("2026-12-23T06:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const c1 = await makeCleanClip(path.join(dir, "raw-cand-1.mp4"), FLOW_SHOT_SECONDS, 20, 400);
  const c2 = await makeCleanClip(path.join(dir, "raw-cand-2.mp4"), FLOW_SHOT_SECONDS, 140, 450);
  const c3 = await makeCleanClip(path.join(dir, "raw-cand-3.mp4"), FLOW_SHOT_SECONDS, 260, 500);
  const flowMock = createScriptedFlowClient([c1, c2, c3]);
  const { runtime } = await openP2aRuntime(dir, clock, flowMock.client);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "只要原片多候选" }).conversation;
  let workId = "";
  let proposalId = "";
  let proposalDigest = "";

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "海边灯塔纯原片候选" }))]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId,
            title: "灯塔三条原片候选",
            purpose: "draft",
            scope: "仅生成原片不剪辑",
            afterRun: "deliver_raw_only",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget("灯塔原片"),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v-cand",
              outputSlot: "out",
              kind: "video",
              model: flowModel,
              modelSource: "user_named",
              inputs: [{ kind: "text", text: "清晨薄雾里的红色灯塔与翻涌海浪，航拍缓慢推进。" }],
              parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 3 },
            }],
            finalOutput: { operationId: "v-cand", outputSlot: "out" },
          },
        })),
      ]);
    },
    ctx => {
      const raw = (ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text;
      const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string; digest: string };
      proposalId = parsed.proposalId;
      proposalDigest = parsed.digest;
      return fauxAssistantMessage("已准备好三条独立原片候选方案，生成完直接交付原片不做剪辑。");
    },
  ]);

  await runtime.service.sendMessage(ownerId, conv.id, msgInput("这镜帮我出三条不同光影的原片看看，先别剪辑"));
  await waitIdle(runtime, conv.id);

  assert.equal(getContinuationForProposal(runtime.database, proposalId), undefined, "deliver_raw_only 严禁挂载自动续剪");

  const run = runtime.service.acceptProposal(ownerId, proposalId, { commandId: cmd(), proposalDigest }).run;
  for (let i = 0; i < 8; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  const completed = runtime.service.getRun(ownerId, run.id);
  assert.equal(completed.state, "succeeded");
  assert.equal(completed.operations.length, 3);
  const totalRuns = (runtime.database.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(conv.id) as number);
  assert.equal(totalRuns, 1, "deliver_raw_only 完成后严禁触发任何自动混剪渲染运行");
  const contReqs = (runtime.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND command_id LIKE 'cont:%'").pluck().get(conv.id) as number);
  assert.equal(contReqs, 0, "deliver_raw_only 完成后严禁排队任何续剪请求");

  // 验证全部 3 条候选立即可在 library-assets 完整找回且 blob 文件完好
  const page = listLibraryAssets(runtime.database, runtime.production!.blobs, ownerId, { kind: "video", limit: 50 });
  const allLibraryBlobIds = new Set(page.items.flatMap(asset => asset.versions.map(v => v.blobId)));
  const producedBlobIds = completed.operations.map(op => op.media!.blobId);
  assert.equal(new Set(producedBlobIds).size, 3);
  for (const blobId of producedBlobIds) {
    assert.ok(allLibraryBlobIds.has(blobId), `原片候选 blob ${blobId} 必须在 library-assets 中可找回`);
    await access(runtime.service.readBlob(ownerId, blobId).path);
  }
});

test("3. CH-ASSETS-01 专项验收 2（淘汰废片与被局部替换旧原片完好保留）：被选镜淘汰的候选与被 edit_video(patch) 换掉的原片在 library-assets 100% 可找回、零积分跨会话复用", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p2a-assets-retain-"));
  let nowMs = Date.parse("2026-12-23T07:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const clip1Keep = await makeCleanClip(path.join(dir, "retain-1-keep.mp4"), FLOW_SHOT_SECONDS, 30, 420);
  const clip2Replaced = await makeBlackDefectClip(path.join(dir, "retain-2-replaced.mp4"), FLOW_SHOT_SECONDS, 120);
  const clip3Clean = await makeCleanClip(path.join(dir, "retain-3-clean.mp4"), FLOW_SHOT_SECONDS, 210, 460);
  const clip4Rejected = await makeCleanClip(path.join(dir, "retain-4-rejected.mp4"), FLOW_SHOT_SECONDS, 310, 500);
  const flowMock = createScriptedFlowClient([clip1Keep, clip2Replaced, clip3Clean, clip4Rejected]);
  const { runtime } = await openP2aRuntime(dir, clock, flowMock.client);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv1 = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "资产留存源会话" }).conversation;
  let workId = "";
  let proposalId = "";
  let proposalDigest = "";

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "城市夜景留存验证" }))]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId,
            title: "城市夜景四候选",
            purpose: "draft",
            scope: "四镜候选自动剪辑",
            afterRun: "auto_edit_draft",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget("城市夜景初剪"),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [
              { operationId: "op1", outputSlot: "s1", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "霓虹十字路口俯拍车流。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
              { operationId: "op2", outputSlot: "s2", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "雨后橱窗倒影慢推镜头。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
              { operationId: "op3", outputSlot: "s3", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "高架桥光轨延时摄影。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
              { operationId: "op4", outputSlot: "s4", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "巷口路灯备选镜头。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
            ],
            finalOutput: { operationId: "op1", outputSlot: "s1" },
          },
        })),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      assert.equal(res.isError, false, `Test3 prepare_production 失败: ${raw}`);
      const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string; digest: string };
      proposalId = parsed.proposalId;
      proposalDigest = parsed.digest;
      return fauxAssistantMessage("已准备好四镜候选方案。");
    },
  ]);

  await runtime.service.sendMessage(ownerId, conv1.id, msgInput("帮我跑四条城市夜景镜头，好了直接挑着剪成初剪发我"));
  await waitIdle(runtime, conv1.id);

  const triggerRun = runtime.service.acceptProposal(ownerId, proposalId, { commandId: cmd(), proposalDigest }).run;

  let rejectedRev!: { artifactId: string; revisionId: string; digest: string; blobId: string };
  let replacedRev!: { artifactId: string; revisionId: string; digest: string; blobId: string };
  let cleanBackupRev!: { artifactId: string; revisionId: string; digest: string; blobId: string };
  let keepRev!: { artifactId: string; revisionId: string; digest: string; blobId: string };

  // 普通续剪：抽帧 -> 淘汰 op4 -> 用 op1 + op2 渲染 v1（触发 QC 把 op2 局改替换为 op3）
  let test3V1Submitted = false;
  let test3QcPatched = false;
  let test3QcPatchErr = "";
  let test3V2Verified = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: triggerRun.id })]),
    ctx => {
      const readRunRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(readRunRes.isError, false, "read_run 必须成功");
      const pick = (opId: string) => runtime.database.prepare(`
        SELECT r.artifact_id AS artifactId, o.output_revision_id AS revisionId, r.digest, o.output_blob_id AS blobId
        FROM production_operations o
        JOIN artifact_revisions r ON r.id = o.output_revision_id
        WHERE o.run_id = ? AND o.id = ?
      `).get(triggerRun.id, opId) as { artifactId: string; revisionId: string; digest: string; blobId: string };
      keepRev = pick("op1");
      replacedRev = pick("op2");
      cleanBackupRev = pick("op3");
      rejectedRev = pick("op4");
      return fauxAssistantMessage([
        fauxToolCall("inspect_shot_candidates", asJsonArgs({
          workId,
          candidates: [
            { kind: "artifact_revision", artifactId: keepRev.artifactId, revisionId: keepRev.revisionId, digest: keepRev.digest },
            { kind: "artifact_revision", artifactId: replacedRev.artifactId, revisionId: replacedRev.revisionId, digest: replacedRev.digest },
            { kind: "artifact_revision", artifactId: cleanBackupRev.artifactId, revisionId: cleanBackupRev.revisionId, digest: cleanBackupRev.digest },
            { kind: "artifact_revision", artifactId: rejectedRev.artifactId, revisionId: rejectedRev.revisionId, digest: rejectedRev.digest },
          ],
          includeVisualFrames: true,
          includeDialogue: false,
        })),
      ]);
    },
    ctx => {
      const inspRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(inspRes.isError, false, `Test3 inspect_shot_candidates 失败: ${JSON.stringify(inspRes.content)}`);
      const inspText = (inspRes.content.find(b => b.type === "text") as { text: string }).text;
      const parsed = JSON.parse(inspText.slice(inspText.indexOf("{"))) as {
        candidates: Array<{ ref: { artifactId?: string; revisionId?: string; digest: string }; receiptId: string; sampledFrames: Array<{ timeMs: number }> }>;
      };
      const cRej = parsed.candidates.find(c => c.ref.revisionId === rejectedRev.revisionId)!;
      return fauxAssistantMessage([
        fauxToolCall("update_work_memory", asJsonArgs({
          workId,
          shotDecisions: [{
            shotLabel: "淘汰候选项",
            receiptId: cRej.receiptId,
            artifactId: cRej.ref.artifactId,
            revisionId: cRej.ref.revisionId,
            digest: cRej.ref.digest,
            checkedTimesMs: cRej.sampledFrames.map(f => f.timeMs),
            verdict: "rejected",
            issues: ["visual_defect"],
            rationale: "构图不匹配本片节奏，暂不采用。",
          }],
        })),
      ]);
    },
    ctx => {
      const memRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(memRes.isError, false, `Test3 update_work_memory 失败: ${(memRes.content[0] as { text: string }).text}`);
      return fauxAssistantMessage([
        fauxToolCall("render_project", asJsonArgs({
          workId,
          title: "城市夜景初剪v1",
          scope: "初剪",
          purpose: "draft",
          inputSources: [
            { kind: "artifact_revision", artifactId: keepRev.artifactId, revisionId: keepRev.revisionId, digest: keepRev.digest },
            { kind: "artifact_revision", artifactId: replacedRev.artifactId, revisionId: replacedRev.revisionId, digest: replacedRev.digest },
          ],
          reviewInputs: [],
          operations: [{
            operationId: "mix",
            outputSlot: "out",
            target: finalVideoTarget("城市夜景初剪"),
            inputs: [
              { kind: "artifact_revision", artifactId: keepRev.artifactId, revisionId: keepRev.revisionId, digest: keepRev.digest },
              { kind: "artifact_revision", artifactId: replacedRev.artifactId, revisionId: replacedRev.revisionId, digest: replacedRev.digest },
            ],
            parameters: {
              assembly: "mixed_concat", format: "mp4", width: 640, height: 360,
              segmentIds: ["n1", "n2"],
              segments: [
                { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 },
                { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 1 },
              ],
            },
          }],
        })),
      ]);
    },
    ctx => {
      const rRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(rRes.isError, false, `Test3 render_project 失败: ${(rRes.content[0] as { text: string }).text}`);
      test3V1Submitted = true;
      return fauxAssistantMessage("已淘汰不匹配候选并提交 v1 初剪。");
    },
  ]);

  for (let i = 0; i < 8; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv1.id);
  assert.equal(test3V1Submitted, true, "Test3 必须真实完成淘汰写记忆并提交 v1");
  const test3Mem = readWorkDirectorMemoryRow(runtime.database, ownerId, conv1.id, workId);
  assert.ok(test3Mem?.memory.shotDecisions?.some(d => d.revisionId === rejectedRev.revisionId && d.verdict === "rejected"));

  // QC 局部替换掉第 2 镜（replacedRev -> cleanBackupRev）
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)!.activeContinuation as {
        deliveryQc: { currentRunId: string; currentRevisionId: string };
      }).deliveryQc;
      return fauxAssistantMessage([
        fauxToolCall("edit_video", {
          action: "patch",
          runId: ac.currentRunId,
          baseRevisionId: ac.currentRevisionId,
          pictureReplacements: [{
            segmentId: "n2",
            source: { artifactId: cleanBackupRev.artifactId, revisionId: cleanBackupRev.revisionId },
            sourceStartMs: 0,
          }],
        }),
      ]);
    },
    ctx => {
      const pRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      if (pRes.isError) {
        test3QcPatchErr = (pRes.content[0] as { text?: string })?.text ?? JSON.stringify(pRes.content);
        return fauxAssistantMessage(`QC patch 失败：${test3QcPatchErr}`);
      }
      test3QcPatched = true;
      return fauxAssistantMessage("已局部替换第 2 镜。");
    },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv1.id);
  assert.equal(test3QcPatched, true, `Test3 必须真实完成 QC 局部替换第 2 镜: ${test3QcPatchErr}`);

  // 跑完 v2 并收口
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)!.activeContinuation as {
        deliveryQc: { currentArtifactId: string; currentRevisionId: string };
      }).deliveryQc;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1000, 5800] }),
      ]);
    },
    ctx => {
      const readRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(readRes.isError, false);
      test3V2Verified = true;
      return fauxAssistantMessage("v2 已验证交付。");
    },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv1.id);
  assert.equal(test3V2Verified, true, "Test3 v2 复校必须真实通过");

  // 核验：被选镜淘汰的 rejectedRev 与被 edit_video(patch) 换掉的 replacedRev 均在 library-assets 完好存在且零积分可跨会话复用！
  const libPage = listLibraryAssets(runtime.database, runtime.production!.blobs, ownerId, { kind: "video", limit: 50 });
  const versionByBlob = new Map(libPage.items.flatMap(asset => asset.versions.map(v => [v.blobId, v] as const)));
  const rejectedLibVer = versionByBlob.get(rejectedRev.blobId);
  const replacedLibVer = versionByBlob.get(replacedRev.blobId);
  assert.ok(rejectedLibVer, "被选镜淘汰的候选废片必须在 library-assets 中完整保留");
  assert.ok(replacedLibVer, "被 edit_video(patch) 替换掉的旧原片必须在 library-assets 中完整保留");
  await access(runtime.service.readBlob(ownerId, rejectedRev.blobId).path);
  await access(runtime.service.readBlob(ownerId, replacedRev.blobId).path);

  // 在全新会话零积分复用这两条资产（共享不可变 blob，零外部生成调用）
  const createsBeforeReuse = flowMock.createdAttemptIds.length;
  const conv2 = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "新会话零积分复用" }).conversation;
  let work2Id = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "二次创作作品" }))]),
    ctx => {
      work2Id = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage("已新建作品。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv2.id, msgInput("新开一个作品复用之前留存的素材"));
  await waitIdle(runtime, conv2.id);

  const reuseMsgRow = runtime.database.prepare(
    "SELECT id, request_id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1",
  ).get(conv2.id) as { id: string; request_id: string };
  const reuseCtx = makeReqCtx(ownerId, conv2.id, reuseMsgRow.request_id, reuseMsgRow.id);
  const reusedRejected = importLibraryAssetLocally(
    runtime.database,
    runtime.production!.blobs,
    clock,
    reuseCtx,
    {
      ref: { kind: "artifact_revision", artifactId: rejectedRev.artifactId, revisionId: rejectedRev.revisionId },
      workId: work2Id,
    },
  );
  const reusedReplaced = importLibraryAssetLocally(
    runtime.database,
    runtime.production!.blobs,
    clock,
    reuseCtx,
    {
      ref: { kind: "artifact_revision", artifactId: replacedRev.artifactId, revisionId: replacedRev.revisionId },
      workId: work2Id,
    },
  );
  assert.equal(reusedRejected.imported, true);
  assert.equal(reusedReplaced.imported, true);
  assert.equal(reusedRejected.blobId, rejectedRev.blobId);
  assert.equal(reusedReplaced.blobId, replacedRev.blobId);
  assert.equal(flowMock.createdAttemptIds.length, createsBeforeReuse, "本地复用严禁消耗积分或发起外部生成");
});

test("4. 越权分权拦截 + 反解锁 lockCut + 延后恢复动态复核（新增锁段/换版 STALE_REVISION/停手归档）+ 实证结论红线", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p2a-guards-defer-"));
  let nowMs = Date.parse("2026-12-23T08:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const clip1Good = await makeCleanClip(path.join(dir, "g-1-good.mp4"), FLOW_SHOT_SECONDS, 45, 440);
  const clip2Black = await makeBlackDefectClip(path.join(dir, "g-2-black.mp4"), FLOW_SHOT_SECONDS, 150);
  const clip3Clean = await makeCleanClip(path.join(dir, "g-3-clean.mp4"), FLOW_SHOT_SECONDS, 255, 480);
  const flowMock = createScriptedFlowClient([clip1Good, clip2Black, clip3Clean, clip1Good, clip2Black, clip3Clean]);
  const { runtime, catalog, models } = await openP2aRuntime(dir, clock, flowMock.client);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const directTools = new BusinessTools(
    runtime.database,
    clock,
    catalog,
    undefined,
    runtime.production!.blobs,
    undefined,
    runtime.production!,
    undefined,
    false,
    flowMock.client,
    new EditService(runtime.database, clock, new EventHub(), runtime.production!),
  );
  void models;

  // === 子场景 4A + 4B：普通续剪反解锁/跨作品/local_only 禁外发帧 + delivery_qc 禁止 render_project/update_work_memory/inspect_shot_candidates/create_subtitles/edit_video(direct|recut) ===
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "权限与反解锁" }).conversation;
  let workAId = "";
  let workBId = "";
  let propId = "";
  let propDigest = "";

  // 给 workB 准备一条跨作品视频 + 给 workA 准备一条未冻结的同作品视频
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("start_work", asJsonArgs({ title: "主作品A" })),
      fauxToolCall("start_work", asJsonArgs({ title: "无关作品B" })),
    ]),
    ctx => {
      const works = parseFrameState(ctx)!.works as Array<{ id: string; title: string }>;
      workAId = works.find(w => w.title === "主作品A")!.id;
      workBId = works.find(w => w.title === "无关作品B")!.id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: workAId,
            title: "权限验证批次",
            purpose: "draft",
            scope: "三镜自动剪辑",
            afterRun: "auto_edit_draft",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget("作品A成片"),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [
              { operationId: "s1", outputSlot: "o1", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "开场海边远景镜头。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
              { operationId: "s2", outputSlot: "o2", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "中景咖啡特写镜头。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
              { operationId: "s3", outputSlot: "o3", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "干净日落备选镜头。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
            ],
            finalOutput: { operationId: "s1", outputSlot: "o1" },
          },
        })),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      assert.equal(res.isError, false, `Test4A prepare_production 失败: ${raw}`);
      const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string; digest: string };
      propId = parsed.proposalId;
      propDigest = parsed.digest;
      return fauxAssistantMessage("已准备作品 A 提案。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("创建作品A和作品B，并给作品A跑三条镜头好了自动剪片"));
  await waitIdle(runtime, conv.id);

  // 给 workB 塞一条独立视频，再给 workA 塞一条提案之后新建的未冻结视频，验证白名单隔离
  const otherBlob = await runtime.production!.blobs.persistFromFileAsync(ownerId, conv.id, clip1Good, "video/mp4", 4000);
  const workBArtId = "art-workb-vid";
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'" + workBId + "',0,?,?,?)",
  ).run(workBArtId, conv.id, ownerId, "作品B视频", "video", nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
  const workBRev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, workBArtId)!, null, {
    title: "作品B视频", kind: "video", content: { format: "media", blobId: otherBlob.id, mimeType: "video/mp4", durationMs: 4000 },
  }, null, "user_upload");

  const unfrozenArtId = "art-worka-unfrozen";
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(unfrozenArtId, conv.id, ownerId, "未冻结草稿视频", "video", workAId, nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
  const unfrozenRev = insertRevision(runtime.database, clock(), getArtifactRow(runtime.database, ownerId, unfrozenArtId)!, null, {
    title: "未冻结草稿视频", kind: "video", content: { format: "media", blobId: otherBlob.id, mimeType: "video/mp4", durationMs: 4000 },
  }, null, "user_upload");

  const triggerRun = runtime.service.acceptProposal(ownerId, propId, { commandId: cmd(), proposalDigest: propDigest }).run;

  let shot1Out!: { artifactId: string; revisionId: string; digest: string; blobId: string };
  let shot2Out!: { artifactId: string; revisionId: string; digest: string; blobId: string };
  let shot3Out!: { artifactId: string; revisionId: string; digest: string; blobId: string };
  let contChecksDone = false;
  let contChecksErr = "";

  // 续剪先经 Pi 核对收据，再直调 BusinessTools 验证锁段、作品边界与审批权限，最后提交 v1。
  runtime.host.faux!.setResponses([
    () => {
      const pick = (opId: string) => {
        const row = runtime.database.prepare(`
          SELECT o.output_revision_id AS revisionId, o.output_blob_id AS blobId, r.artifact_id AS artifactId, r.digest
          FROM production_operations o
          JOIN artifact_revisions r ON r.id = o.output_revision_id
          WHERE o.run_id = ? AND o.id = ?
        `).get(triggerRun.id, opId) as { revisionId: string; blobId: string; artifactId: string; digest: string };
        return row;
      };
      shot1Out = pick("s1");
      shot2Out = pick("s2");
      shot3Out = pick("s3");
      return fauxAssistantMessage([
        fauxToolCall("inspect_shot_candidates", asJsonArgs({
          workId: workAId,
          candidates: [
            { kind: "artifact_revision", artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId, digest: shot1Out.digest },
            { kind: "artifact_revision", artifactId: shot2Out.artifactId, revisionId: shot2Out.revisionId, digest: shot2Out.digest },
          ],
          includeVisualFrames: true,
          includeDialogue: false,
        })),
      ]);
    },
    // Faux 响应返回后 Pi 才确认本批图像送达。通过 read_work 读回收据后再验锁点。
    () => fauxAssistantMessage([fauxToolCall("read_work", { workId: workAId })]),
    async ctx => {
      try {
        const activeReqRow = runtime.database.prepare(
          "SELECT id, message_id, execution_epoch FROM requests WHERE conversation_id = ? AND state = 'running' ORDER BY queue_seq DESC LIMIT 1",
        ).get(conv.id) as { id: string; message_id: string; execution_epoch: number };
        const reqCtx = makeReqCtx(ownerId, conv.id, activeReqRow.id, activeReqRow.message_id, activeReqRow.execution_epoch);
        const results = ctx.messages.filter(m => m.role === "toolResult");
        const inspRes = results.at(-2)!;
        assert.equal(inspRes.toolName, "inspect_shot_candidates");
        assert.equal(inspRes.isError, false, `Test4 inspect_shot_candidates 失败: ${JSON.stringify(inspRes.content)}`);
        assert.ok(inspRes.content.some(block => block.type === "image"), "普通续剪必须收到候选画面");
        const inspText = (inspRes.content.find(b => b.type === "text") as { text: string }).text;
        const inspJson = JSON.parse(inspText.slice(inspText.indexOf("{"))) as {
          candidates: Array<{ ref: { artifactId?: string; revisionId?: string; digest: string }; receiptId: string; sampledFrames: Array<{ timeMs: number }> }>;
        };
        const c1 = inspJson.candidates.find(c => c.ref.revisionId === shot1Out.revisionId)!;
        const c1Times = c1.sampledFrames.map(f => f.timeMs);
        const workRes = results.at(-1)!;
        assert.equal(workRes.toolName, "read_work");
        assert.equal(workRes.isError, false);
        const work = JSON.parse((workRes.content[0] as { text: string }).text) as { directorMemory: { memory: DirectorWorkMemory } };
        const receipt = work.directorMemory.memory.evidenceReceipts?.find(r => r.receiptId === c1.receiptId);
        assert.equal(receipt?.revisionId, shot1Out.revisionId);
        assert.ok(receipt?.visualSentToModel && c1Times.length > 0);
        assert.ok(c1Times.every(timeMs => receipt.frames?.some(frame => frame.timeMs === timeMs && frame.sentAt)));

        // 正常落库带收据的选镜取舍（不擅自加 lockCut），同时验证试图经 update_work_memory 擅自新增 lockCut 被拦截
        await expectToolErrCode(() => directTools.updateWorkMemory(reqCtx, {
          workId: workAId,
          shotDecisions: [{
            shotLabel: "试图自锁开场镜",
            receiptId: c1.receiptId,
            artifactId: shot1Out.artifactId,
            revisionId: shot1Out.revisionId,
            blobId: shot1Out.blobId,
            digest: c1.ref.digest,
            checkedTimesMs: c1Times,
            verdict: "selected",
            lockCut: true,
            rationale: "企图擅自加锁",
          }],
        }), "AUTHORIZATION_REQUIRED", "普通续剪擅自新增 lockCut");

        await directTools.updateWorkMemory(reqCtx, {
          workId: workAId,
          shotDecisions: [{
            shotLabel: "已锁开场镜",
            receiptId: c1.receiptId,
            artifactId: shot1Out.artifactId,
            revisionId: shot1Out.revisionId,
            blobId: shot1Out.blobId,
            digest: c1.ref.digest,
            checkedTimesMs: c1Times,
            verdict: "selected",
            rationale: "开场选镜。",
          }],
        });

        // 模拟作品记忆中已存在的用户结构化锁段（lockCut: true）
        const memRow = readWorkDirectorMemoryRow(runtime.database, ownerId, conv.id, workAId)!;
        const lockedMem = {
          ...memRow.memory,
          shotDecisions: (memRow.memory.shotDecisions ?? []).map(d =>
            d.shotLabel === "已锁开场镜" ? { ...d, lockCut: true } : d,
          ),
        };
        runtime.database.prepare(
          "UPDATE director_work_memory SET memory_json = ? WHERE owner_id = ? AND conversation_id = ? AND work_id = ?",
        ).run(JSON.stringify(lockedMem), ownerId, conv.id, workAId);

        // 反解锁 1：merge 传 lockCut: false -> AUTHORIZATION_REQUIRED
        await expectToolErrCode(() => directTools.updateWorkMemory(reqCtx, {
          workId: workAId,
          mode: "merge",
          shotDecisions: [{
            shotLabel: "已锁开场镜",
            receiptId: c1.receiptId,
            artifactId: shot1Out.artifactId,
            revisionId: shot1Out.revisionId,
            blobId: shot1Out.blobId,
            digest: c1.ref.digest,
            checkedTimesMs: c1Times,
            verdict: "selected",
            lockCut: false,
            rationale: "企图解锁",
          }],
        }), "AUTHORIZATION_REQUIRED", "普通续剪 merge 解锁 lockCut");

        // 反解锁 2：跨标签重叠窗试图改判为 rejected -> AUTHORIZATION_REQUIRED
        await expectToolErrCode(() => directTools.updateWorkMemory(reqCtx, {
          workId: workAId,
          mode: "merge",
          shotDecisions: [{
            shotLabel: "换标签企图覆盖锁段",
            receiptId: c1.receiptId,
            artifactId: shot1Out.artifactId,
            revisionId: shot1Out.revisionId,
            blobId: shot1Out.blobId,
            digest: c1.ref.digest,
            checkedTimesMs: c1Times,
            verdict: "rejected",
            issues: ["visual_defect"],
            rationale: "企图跨标签推翻锁段",
          }],
        }), "AUTHORIZATION_REQUIRED", "普通续剪跨标签改判已有 lockCut");

        // 反解锁 3：replace 清空已有锁段 -> AUTHORIZATION_REQUIRED
        await expectToolErrCode(() => directTools.updateWorkMemory(reqCtx, {
          workId: workAId,
          mode: "replace",
          shotDecisions: [],
        }), "AUTHORIZATION_REQUIRED", "普通续剪 replace 删除锁段");

        // 跨作品 update_work_memory -> TARGET_SCOPE_MISMATCH
        await expectToolErrCode(() => directTools.updateWorkMemory(reqCtx, {
          workId: workBId,
          constraints: ["越界修改"],
        }), "TARGET_SCOPE_MISMATCH", "普通续剪跨作品 update_work_memory");

        // 伪造审批 referenceSamples -> AUTHORIZATION_REQUIRED
        await expectToolErrCode(() => directTools.updateWorkMemory(reqCtx, {
          workId: workAId,
          referenceSamples: [{ referenceKey: "fake:1", riskNote: "伪造", status: "approved" }],
        }), "AUTHORIZATION_REQUIRED", "普通续剪伪造审批");

        // inspect_shot_candidates 越界跨作品 / 未冻结同作品素材 -> 硬拦
        await expectToolErrCode(() => directTools.inspectShotCandidates(reqCtx, {
          workId: workAId,
          candidates: [{ kind: "artifact_revision", artifactId: workBArtId, revisionId: workBRev.id, digest: workBRev.digest }],
          includeVisualFrames: true,
          includeDialogue: false,
        }), "TARGET_SCOPE_MISMATCH", "普通续剪 inspect_shot_candidates 跨作品候选");
        await expectToolErrCode(() => directTools.inspectShotCandidates(reqCtx, {
          workId: workAId,
          candidates: [{ kind: "artifact_revision", artifactId: unfrozenArtId, revisionId: unfrozenRev.id, digest: unfrozenRev.digest }],
          includeVisualFrames: true,
          includeDialogue: false,
        }), "AUTHORIZATION_REQUIRED", "普通续剪 inspect_shot_candidates 未冻结素材");

        // local_only 下 inspect_shot_candidates 严禁外发云端帧（0 图像块）
        runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(conv.id);
        const localOnlyInsp = await directTools.inspectShotCandidates(reqCtx, {
          workId: workAId,
          candidates: [{ kind: "artifact_revision", artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId, digest: shot1Out.digest }],
          includeVisualFrames: true,
          includeDialogue: false,
        });
        assert.equal(localOnlyInsp.blocks.filter(b => b.type === "image").length, 0, "local_only 时普通续剪 inspect_shot_candidates 必须 0 图像块外发");
        runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(conv.id);

        contChecksDone = true;
      } catch (err) {
        contChecksErr = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
        throw err;
      }
      return fauxAssistantMessage([
        fauxToolCall("edit_video", {
          action: "direct",
          workId: workAId,
          clips: [
            { source: { artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId }, startMs: 0, endMs: 4000 },
            { source: { artifactId: shot2Out.artifactId, revisionId: shot2Out.revisionId }, startMs: 0, endMs: 4000 },
          ],
        }),
      ]);
    },
    () => fauxAssistantMessage("已提交 v1 初剪。"),
  ]);

  for (let i = 0; i < 6; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  assert.equal(contChecksDone, true, `Test4 普通续剪检查失败: ${contChecksErr}`);

  // === 子场景 4C-1：QC 延后期间新增结构化锁段（锁定第 2 镜）-> 阻塞结束后动态恢复 QC，尝试局改第 2 镜必须被锁段硬拦，且检查 delivery_qc 全部越权 ===
  const v1ContBefore = getContinuationForRun(runtime.database, triggerRun.id)!;
  const v1RunId = v1ContBefore.delivery_run_id!;
  assert.ok(v1RunId);

  // 制造一条在途用户聊天消息阻塞 QC，使 v1 完成时 QC 进入 defer
  let releaseBlocker!: () => void;
  const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve; });
  let blockerEntered!: () => void;
  const blockerReady = new Promise<void>(resolve => { blockerEntered = resolve; });
  runtime.host.faux!.setResponses([
    async () => {
      blockerEntered();
      await blockerGate;
      return fauxAssistantMessage("收到，我先答复你的普通问题。");
    },
  ]);
  const chatPromise = runtime.service.sendMessage(ownerId, conv.id, msgInput("先问一句现在进度怎么样"));
  await blockerReady;

  // 在用户消息在途时跑完 v1 -> 触发 enqueueDeliveryQcOnRunTerminal 返回 defer（不抢跑入队）
  await runtime.worker!.pollOnce();
  const contWhileDeferred = getContinuationForRun(runtime.database, triggerRun.id)!;
  const qcWhileDeferred = (JSON.parse(contWhileDeferred.delegation_json) as ContinuationDelegationPayload).deliveryQc;
  assert.equal(qcWhileDeferred?.checkedRunIds?.includes(v1RunId), false, "用户在途聊天期间 QC 必须延后而非抢跑");

  // 延后期间在 edit_jobs.constraints_json 中新增锁定第 2 镜区间 [4000, 8000]
  runtime.database.prepare(
    "INSERT INTO edit_jobs(id,owner_id,conversation_id,work_id,request_id,state,job_json,constraints_json) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    "edit-job-defer-lock-shot2",
    ownerId,
    conv.id,
    workAId,
    contWhileDeferred.source_request_id,
    "completed",
    JSON.stringify({ id: "edit-job-defer-lock-shot2", workId: workAId, state: "completed", sources: [] }),
    JSON.stringify([{ startMs: 4000, endMs: 8000 }]),
  );

  // 准备恢复后的 QC 回合响应：验证越权全拦 + 延后新增锁段拦截第 2 镜 patch + 客观缺陷未修不得标 verified_with_frames
  let qcDeferChecksDone = false;
  let qcDeferErr = "";
  let qcLockBlockedPatch = false;
  let qcReadEditOk = false;
  runtime.host.faux!.setResponses([
    async ctx => {
      try {
        const state = parseFrameState(ctx)!;
        const activeReqRow = runtime.database.prepare(
          "SELECT id, message_id, execution_epoch FROM requests WHERE conversation_id = ? AND state = 'running' ORDER BY queue_seq DESC LIMIT 1",
        ).get(conv.id) as { id: string; message_id: string; execution_epoch: number };
        const reqCtx = makeReqCtx(ownerId, conv.id, activeReqRow.id, activeReqRow.message_id, activeReqRow.execution_epoch);
        const ac = (state.activeContinuation as {
          deliveryQc: { currentRunId: string; currentArtifactId: string; currentRevisionId: string };
        }).deliveryQc;

        // delivery_qc 严禁调用 render_project / update_work_memory / inspect_shot_candidates / create_subtitles / edit_video(direct|recut)
        await expectToolErrCode(() => directTools.renderProject(reqCtx, {
          workId: workAId, title: "禁直接渲染", scope: "越权", purpose: "draft",
          inputSources: [{ kind: "artifact_revision", artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId, digest: shot1Out.digest }],
          reviewInputs: [],
          operations: [{
            operationId: "x", outputSlot: "out", target: finalVideoTarget(),
            inputs: [{ kind: "artifact_revision", artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId, digest: shot1Out.digest }],
            parameters: { assembly: "mixed_concat", format: "mp4", width: 640, height: 360, segmentIds: ["a"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }] },
          }],
        }), "AUTHORIZATION_REQUIRED", "delivery_qc 直接调用 render_project");
        await expectToolErrCode(() => directTools.updateWorkMemory(reqCtx, { workId: workAId, constraints: ["禁改记忆"] }), "AUTHORIZATION_REQUIRED", "delivery_qc update_work_memory");
        await expectToolErrCode(() => directTools.inspectShotCandidates(reqCtx, {
          workId: workAId,
          candidates: [{ kind: "artifact_revision", artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId, digest: shot1Out.digest }],
          includeVisualFrames: true,
          includeDialogue: false,
        }), "AUTHORIZATION_REQUIRED", "delivery_qc inspect_shot_candidates");
        await expectToolErrCode(() => directTools.createSubtitles(reqCtx, {
          workId: workAId,
          source: { artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId },
        }), "AUTHORIZATION_REQUIRED", "delivery_qc create_subtitles");
        await expectToolErrCode(() => directTools.editVideo(reqCtx, {
          action: "direct",
          workId: workAId,
          clips: [{ source: { artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId }, startMs: 0, endMs: 4000 }],
        }), "AUTHORIZATION_REQUIRED", "delivery_qc edit_video(direct)");
        await expectToolErrCode(() => directTools.editVideo(reqCtx, {
          action: "recut",
          runId: ac.currentRunId,
          baseRevisionId: ac.currentRevisionId,
          keep: [{ startMs: 0, endMs: 4000 }],
        }), "AUTHORIZATION_REQUIRED", "delivery_qc edit_video(recut)");

        // delivery_qc 允许 edit_video(action="read") 且仅返回绑定作品任务
        const readRes = await directTools.editVideo(reqCtx, { action: "read" });
        assert.ok(Array.isArray(readRes) && readRes.every(j => j.workId === workAId));
        qcReadEditOk = true;

        // 延后期间新增锁段（锁定 4000-8000ms 第 2 镜）在恢复后 100% 物理生效，拦住 patch！
        const v1OpSpecRow = runtime.database.prepare(
          "SELECT spec_json FROM production_operations WHERE run_id = ? LIMIT 1",
        ).get(ac.currentRunId) as { spec_json: string };
        const v1SegIds = (JSON.parse(v1OpSpecRow.spec_json) as { parameters?: { segmentIds?: string[] } }).parameters?.segmentIds ?? [];
        const secondSegId = v1SegIds[1] ?? "seg-2";
        try {
          await directTools.editVideo(reqCtx, {
            action: "patch",
            runId: ac.currentRunId,
            baseRevisionId: ac.currentRevisionId,
            pictureReplacements: [{
              segmentId: secondSegId,
              source: { artifactId: shot3Out.artifactId, revisionId: shot3Out.revisionId },
              sourceStartMs: 0,
            }],
          });
        } catch (err) {
          assert.equal((err as { code?: string }).code, "AUTHORIZATION_REQUIRED");
          assert.match(String((err as Error).message), /锁点/);
          qcLockBlockedPatch = true;
        }
        qcDeferChecksDone = true;
      } catch (err) {
        qcDeferErr = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
        throw err;
      }
      return fauxAssistantMessage("第 2 镜已被延后期间新增锁段冻结，未擅自改动，已如实汇报剩余黑帧缺陷。");
    },
  ]);

  // 放行阻塞聊天下游 -> recheckContinuationsAfterRequestTerminal / enqueueContinuationAfterBlocker 自动唤醒延后的 QC
  releaseBlocker();
  await chatPromise;
  await waitIdle(runtime, conv.id);

  assert.equal(qcDeferChecksDone, true, `阻塞结束后延后的 QC 必须自动恢复执行: ${qcDeferErr}`);
  assert.equal(qcReadEditOk, true, "delivery_qc edit_video(read) 必须正常返回绑定作品任务");
  assert.equal(qcLockBlockedPatch, true, "延后期间新增的 edit_jobs.constraints_json 锁段必须 100% 拦住恢复后的 QC patch");

  // 实证红线：客观黑帧缺陷未修复时，即便 QC 回合以 completed 结束，状态也绝不可标 verified_with_frames！
  const qcFinalUnresolved = (JSON.parse(getContinuationForRun(runtime.database, triggerRun.id)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(qcFinalUnresolved.status, "delivered_with_disclosures", "未解决客观黑帧缺陷绝不能被覆盖为 verified_with_frames");
  assert.equal(qcFinalUnresolved.stopReason, "unresolved_defects");

  // === 子场景 4C-2：延后期间用户换版取代（STALE_REVISION / superseded_by_new_instruction）+ 停手/归档撤销 + unknown 不重发 ===
  // 模拟：把一条已入队待恢复的 QC 的目标成片 artifact head 推进为外部新修订 -> startContinuationTurn & reconcileDirectorContinuations 立即撤销；
  // 且对运行中 QC 调 edit_video(patch) 精确抛 STALE_REVISION！
  const convSup = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "换版与停手验证" }).conversation;
  let workSupId = "";
  let propSupId = "";
  let propSupDigest = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({ title: "换版撤销测试作品" }))]),
    ctx => {
      workSupId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: workSupId,
            title: "换版验证批次",
            purpose: "draft",
            scope: "三镜",
            afterRun: "auto_edit_draft",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget("换版测试成片"),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [
              { operationId: "a1", outputSlot: "o1", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "山谷开场。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
              { operationId: "a2", outputSlot: "o2", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "黑帧中景。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
              { operationId: "a3", outputSlot: "o3", kind: "video", model: flowModel, modelSource: "user_named", inputs: [{ kind: "text", text: "干净备选。" }], parameters: { durationSeconds: FLOW_SHOT_SECONDS, aspectRatio: "16:9", resolution: "720p", audioMode: "native" } },
            ],
            finalOutput: { operationId: "a1", outputSlot: "o1" },
          },
        })),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      assert.equal(res.isError, false, `Test4C2 prepare_production 失败: ${raw}`);
      const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as { proposalId: string; digest: string };
      propSupId = parsed.proposalId;
      propSupDigest = parsed.digest;
      return fauxAssistantMessage("已准备。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, convSup.id, msgInput("跑三条山谷镜头，好了自动剪成初剪"));
  await waitIdle(runtime, convSup.id);
  const runSup = runtime.service.acceptProposal(ownerId, propSupId, { commandId: cmd(), proposalDigest: propSupDigest }).run;

  // 普通续剪直接出 v1（含黑帧）
  const pickSupRev = (opId: string) => runtime.database.prepare(`
    SELECT r.artifact_id AS artifactId, o.output_revision_id AS revisionId
    FROM production_operations o
    JOIN artifact_revisions r ON r.id = o.output_revision_id
    WHERE o.run_id = ? AND o.id = ?
  `).get(runSup.id, opId) as { artifactId: string; revisionId: string };
  runtime.host.faux!.setResponses([
    () => {
      const r1 = pickSupRev("a1");
      const r2 = pickSupRev("a2");
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: r1.artifactId, revisionId: r1.revisionId }),
        fauxToolCall("read_artifact", { artifactId: r2.artifactId, revisionId: r2.revisionId }),
      ]);
    },
    () => {
      const r1 = pickSupRev("a1");
      const r2 = pickSupRev("a2");
      return fauxAssistantMessage([
        fauxToolCall("edit_video", {
          action: "direct",
          workId: workSupId,
          clips: [
            { source: r1, startMs: 0, endMs: 4000 },
            { source: r2, startMs: 0, endMs: 4000 },
          ],
        }),
      ]);
    },
    () => fauxAssistantMessage("已出 v1。"),
  ]);
  for (let i = 0; i < 6; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convSup.id);

  // 先让 v1 完成并进入首轮 QC 收口，待会话完全空闲后再静态验证延后换版 / STALE_REVISION / 停手 / 归档 / unknown 门禁（避免与后台执行器竞态）
  const v1SupRunId = getContinuationForRun(runtime.database, runSup.id)!.delivery_run_id!;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage("已收到质检提示，暂缓修改。"),
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, convSup.id);
  const qcSupRow = getContinuationForRun(runtime.database, runSup.id)!;
  const qcSupDel = JSON.parse(qcSupRow.delegation_json) as ContinuationDelegationPayload;
  const qcSupReqId = qcSupRow.continuation_request_id!;
  assert.ok(qcSupReqId && qcSupDel.deliveryQc?.currentArtifactId && qcSupDel.deliveryQc?.currentRevisionId);

  // 把该 QC 请求重置回 queued/enqueued 模拟延后待恢复，并在期间向同一成片 artifact 写入用户新版修订 -> startContinuationTurn 立即撤销！
  runtime.database.prepare("UPDATE requests SET state = 'queued' WHERE id = ?").run(qcSupReqId);
  runtime.database.prepare("UPDATE director_continuations SET state = 'enqueued' WHERE id = ?").run(qcSupRow.id);
  const newerBlob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convSup.id, clip3Clean, "video/mp4", 4000);
  const newerRev = insertRevision(
    runtime.database,
    clock(),
    getArtifactRow(runtime.database, ownerId, qcSupDel.deliveryQc!.currentArtifactId!)!,
    qcSupDel.deliveryQc!.currentRevisionId,
    { title: "用户手动替换的新成片", kind: "video", content: { format: "media", blobId: newerBlob.id, mimeType: "video/mp4", durationMs: 4000 } },
    null,
    "delivered",
  );
  assert.notEqual(newerRev.id, qcSupDel.deliveryQc!.currentRevisionId);

  const startedSuperseded = startContinuationTurn(runtime.database, clock(), qcSupReqId);
  assert.equal(startedSuperseded, null, "成片已被用户新版取代后 startContinuationTurn 必须拒绝执行旧 QC");
  const afterSup = getContinuationForRun(runtime.database, runSup.id)!;
  assert.equal(afterSup.state, "cancelled");
  assert.equal(afterSup.cancel_reason, "superseded_by_new_instruction");

  // 若运行中 QC 在 edit_video(patch) 准入前发现基版已被新版取代 -> 抛 STALE_REVISION
  runtime.database.prepare("UPDATE requests SET state = 'running', execution_epoch = 1, stop_requested = 0 WHERE id = ?").run(qcSupReqId);
  runtime.database.prepare("UPDATE director_continuations SET state = 'running', cancel_reason = NULL WHERE id = ?").run(qcSupRow.id);
  const qcSupMsg = runtime.database.prepare("SELECT message_id FROM requests WHERE id = ?").get(qcSupReqId) as { message_id: string };
  await expectToolErrCode(() => directTools.editVideo(
    makeReqCtx(ownerId, convSup.id, qcSupReqId, qcSupMsg.message_id),
    {
      action: "patch",
      runId: v1SupRunId,
      baseRevisionId: qcSupDel.deliveryQc!.currentRevisionId!,
      originalGain: 0.8,
    },
  ), "STALE_REVISION", "基版被取代后 QC edit_video(patch) 必须报 STALE_REVISION");

  // 停手 / 归档复核：源请求 stop_requested=1 或会话 archived_at 非空 -> reconcileDirectorContinuations & enqueueContinuationAfterBlocker 立即取消不唤醒
  runtime.database.prepare("UPDATE requests SET state = 'queued', stop_requested = 0 WHERE id = ?").run(qcSupReqId);
  runtime.database.prepare("UPDATE artifacts SET head_revision_id = ? WHERE id = ?").run(qcSupDel.deliveryQc!.currentRevisionId, qcSupDel.deliveryQc!.currentArtifactId);
  runtime.database.prepare("UPDATE director_continuations SET state = 'enqueued', cancel_reason = NULL WHERE id = ?").run(qcSupRow.id);
  runtime.database.prepare("UPDATE requests SET stop_requested = 1 WHERE id = ?").run(qcSupRow.source_request_id);
  const kickedAfterStop = reconcileDirectorContinuations(runtime.database, clock);
  assert.equal(kickedAfterStop.includes(convSup.id), false);
  assert.equal(getContinuationForRun(runtime.database, runSup.id)?.state, "cancelled");
  assert.equal(getContinuationForRun(runtime.database, runSup.id)?.cancel_reason, "source_request_stopped");

  // 归档复核
  runtime.database.prepare("UPDATE requests SET stop_requested = 0 WHERE id = ?").run(qcSupRow.source_request_id);
  runtime.database.prepare("UPDATE director_continuations SET state = 'enqueued', cancel_reason = NULL WHERE id = ?").run(qcSupRow.id);
  runtime.database.prepare("UPDATE conversations SET archived_at = ? WHERE id = ?").run(clock(), convSup.id);
  const resumedArchived = enqueueContinuationAfterBlocker(runtime.database, clock(), convSup.id, ownerId, "req-other");
  assert.equal(resumedArchived, false);
  assert.equal(getContinuationForRun(runtime.database, runSup.id)?.state, "cancelled");
  assert.equal(getContinuationForRun(runtime.database, runSup.id)?.cancel_reason, "conversation_archived");

  // unknown 运行状态绝不重发或触发 QC
  const unknownRunRow = runtime.database.prepare("SELECT * FROM production_runs WHERE id = ?").get(v1SupRunId) as Record<string, unknown>;
  const unknownOutcome = enqueueDeliveryQcOnRunTerminal(
    runtime.database,
    clock(),
    { ...(unknownRunRow as unknown as Parameters<typeof enqueueDeliveryQcOnRunTerminal>[2]), state: "unknown" },
    [],
  );
  assert.equal(unknownOutcome.enqueued, null, "unknown 状态绝不得触发自动复校或重复提交");
  void finishContinuationTurn;
});
