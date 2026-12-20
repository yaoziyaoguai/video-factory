import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { InputRef, MediaContent } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  CONTINUATION_ACTIVE_TOOLS,
  QC_CONTINUATION_ACTIVE_TOOLS,
  getContinuationForRun,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
  type FlowCreateTaskRequest,
} from "../src/server/agent/flow-browser-media.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
const flowModel = flowVideoBinding(flowProfile, "test-flow-wiring");
const ownerId = "local-owner";

let cmdSeq = 0;
const cmd = () => `cmd-wire-${++cmdSeq}`;
const msgInput = (text: string) => ({
  commandId: cmd(),
  text,
  target: null,
  skillId: null,
  proposalRef: null,
  mode: "new" as const,
  steerRequestId: null,
});

function parseFrameState(ctx: TranscriptContext): Record<string, unknown> | null {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const msg = ctx.messages[i]!;
    if (msg.role !== "system") continue;
    const text = typeof msg.content === "string"
      ? msg.content
      : msg.content.map(b => (b.type === "text" ? b.text : "")).join("");
    const marker = "[frame-current-state]";
    const pos = text.indexOf(marker);
    if (pos === -1) continue;
    const rest = text.slice(pos + marker.length);
    const nl = rest.indexOf("\n");
    return JSON.parse(nl === -1 ? rest : rest.slice(0, nl)) as Record<string, unknown>;
  }
  return null;
}

async function waitIdle(runtime: AgentRuntime, conversationId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (busy === 0) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for conversation ${conversationId} to go idle`);
}

async function makePng(file: string, color: string): Promise<Buffer> {
  await exec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:d=0.1`,
    "-frames:v", "1", file,
  ]);
  return readFile(file);
}

async function makeVideo(
  file: string,
  options: { color?: string; durationSec: number; freqHz?: number; corruptBlack?: boolean; dynamic?: boolean; size?: string },
): Promise<Buffer> {
  const size = options.size ?? "1280x720";
  const src = options.dynamic
    ? `testsrc2=s=${size}:r=24:d=${options.durationSec}`
    : `color=c=${options.color ?? "0x2563eb"}:s=${size}:r=24:d=${options.durationSec}`;
  const vf = options.corruptBlack ? "drawbox=color=black:t=fill:enable='between(t,1.0,2.8)'" : "null";
  await exec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", src,
    "-f", "lavfi", "-i", `sine=frequency=${options.freqHz ?? 440}:sample_rate=48000:duration=${options.durationSec}`,
    "-vf", vf,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    file,
  ]);
  return readFile(file);
}

function seedMediaArtifact(
  runtime: AgentRuntime,
  convId: string,
  workId: string | null,
  title: string,
  bytes: Buffer,
  mimeType: "video/mp4" | "image/png",
  durationMs: number | null,
  now: string,
  originKind: "user_upload" | "library_import" = "user_upload",
  dub?: MediaContent["dub"],
): { artifactId: string; revisionId: string; blobId: string; digest: string; ref: Extract<InputRef, { kind: "artifact_revision" }> } {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist(ownerId, convId, bytes, mimeType, durationMs);
  const kind = mimeType.startsWith("image/") ? "image" : "video";
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, ownerId, title, kind, workId, nextSeq(runtime.database, "artifacts", convId), now, now);
  const artifact = getArtifactRow(runtime.database, ownerId, artifactId)!;
  const content: MediaContent = { format: "media", blobId: blob.id, mimeType, durationMs, ...(dub ? { dub } : {}) };
  const rev = insertRevision(runtime.database, now, artifact, null, { title, kind, content }, null, originKind);
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  return {
    artifactId,
    revisionId: rev.id,
    blobId: blob.id,
    digest: rev.digest,
    ref: { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest },
  };
}

function createMockFlowClient(workDir: string, options: { corruptedPrompts?: RegExp[] } = {}) {
  const creates: FlowCreateTaskRequest[] = [];
  let seq = 0;
  const client: FlowBrowserClient = {
    async quote(req) {
      seq += 1;
      return {
        channel: req.channel,
        quoteId: `wire-quote-${seq}`,
        credits: 60,
        maxCredits: 60,
        unit: "flow_video_credits",
        outputCount: 1,
        inputDigest: flowQuoteInputDigest(req),
      };
    },
    async createTask(req) {
      creates.push(req);
      return { attemptId: req.attemptId, taskId: req.attemptId, channel: req.channel, unit: req.unit, state: "submitted" };
    },
    async getTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "succeeded" };
    },
    async cancelTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
    },
    async downloadMedia(attemptId) {
      const req = creates.find(r => r.attemptId === attemptId);
      const isCorrupted = (options.corruptedPrompts ?? []).some(re => re.test(req?.prompt ?? ""));
      const finalFile = path.join(workDir, `flow-${attemptId}-${++seq}.mp4`);
      const bytes = await makeVideo(finalFile, { durationSec: 15, dynamic: true, corruptBlack: isCorrupted });
      return {
        finalFile,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentType: "video/mp4",
        sizeBytes: bytes.length,
      };
    },
  };
  return { client, creates };
}

async function openWiringRuntime(dataDir: string, client: FlowBrowserClient, clock: () => string): Promise<AgentRuntime> {
  const workRoot = path.join(dataDir, "worker");
  const catalog = () => ({
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry(),
  });
  return createAgentRuntime({
    dataDir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: {
        providerId: FAUX_PROVIDER,
        modelId: FAUX_TEXT_MODEL,
        connectionId: "offline-fixture",
        configurationRevisionId: "wiring-test",
      },
      name: "Faux Wiring",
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
          client,
          workRoot,
          resolveVideo: () => ({ profile: flowProfile }),
          resolveMusic: () => null,
        });
        const localRender = new LocalRenderPort(db, blobs, clock, { workRoot });
        const port = new RealMediaGateway(localRender, { resolveProviderPort: () => flow, clock });
        return {
          port,
          catalog,
          models: () => [{
            binding: flowModel,
            kind: "video",
            name: "Google Flow Omni Flash 1.2",
            features: ["t2v"],
            availability: "configured",
            verificationNote: "mock flow",
            isDefault: true,
          }],
          flowClient: client,
        };
      },
    },
  });
}

// 1. 真实 Frame 对话工具面 + 真实 Pi 端到端 QC（有权看帧、局改再验、越权/禁外发/保原声/锁点/他版/主流程严拦）
test("1. 真实 Pi 组合接线：主对话暴露 inspect_shot_candidates、普通续剪严守6工具、QC 经 read_artifact 走 frame-inspection 且 edit_video(patch) 严守当前版本/原声/锁点与禁外发", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "four-wire-qc-"));
  const mock = createMockFlowClient(dir, { corruptedPrompts: [/坏镜/] });
  let nowMs = Date.parse("2026-12-20T12:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openWiringRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "组合接线 QC 联测" }).conversation;
  // 准备无关作品素材，验证 QC 阶段严禁跨界读取
  const unrelatedWork = createWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "无关作品");
  const unrelatedBytes = await makeVideo(path.join(dir, "unrelated.mp4"), { color: "0x16a34a", durationSec: 3, size: "640x360" });
  const unrelatedArt = seedMediaArtifact(runtime, conv.id, unrelatedWork.id, "无关素材.mp4", unrelatedBytes, "video/mp4", 3000, clock());

  let mainTurnTools: string[] = [];
  let normalContTools: string[] = [];
  let normalContBlockedReview = false;
  let qcTurnTools: string[] = [];
  let qcReadFrameCount = 0;
  let qcBlockedErrors: string[] = [];
  let workId = "";
  let shot1Out: { artifactId: string; revisionId: string } | null = null;
  let shot2Out: { artifactId: string; revisionId: string } | null = null;
  let cleanOut: { artifactId: string; revisionId: string } | null = null;

  runtime.host.faux!.setResponses([
    ctx => {
      mainTurnTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name);
      return fauxAssistantMessage([fauxToolCall("start_work", { title: "组合接线主作品" })]);
    },
    ctx => {
      workId = (parseFrameState(ctx)!.works as Array<{ id: string; title: string }>).find(w => w.title === "组合接线主作品")!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "三镜原片提案",
          purpose: "draft",
          scope: "三镜 Flow 原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video",
            outputSlot: "final",
            kind: "video",
            model: flowModel,
            modelSource: "user_named",
            inputs: [{ kind: "text", text: "三镜测试。\n镜头1：正常镜头。\n镜头2：坏镜黑闪。\n镜头3：干净替换镜。" }],
            parameters: { durationSeconds: 36, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    ctx => {
      const lastRes = ctx.messages.filter(m => m.role === "toolResult").at(-1);
      if (lastRes?.isError) {
        throw new Error(`Test1 prepare_production failed: ${lastRes.content.map(b => (b.type === "text" ? b.text : "")).join("")}`);
      }
      return fauxAssistantMessage("提案已备好。");
    },
  ]);

  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput("全权委托用 Flow 做完整成片，出好后自动剪成片，保留原声，锁定第 1 镜，交付前帮我看画面检查坏帧并只改问题段复查后再交付"),
  );
  await waitIdle(runtime, conv.id);

  assert.ok(mainTurnTools.includes("inspect_shot_candidates"), "真正 Frame 主对话可用工具必须包含 inspect_shot_candidates");
  const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const triggerRun = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;

  // 普通续剪阶段：验证严格 6 工具（beforeToolCall 拦截 review_media），先经 read_artifact 取帧后提交 v1
  runtime.host.faux!.setResponses([
    ctx => {
      normalContTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name).sort();
      return fauxAssistantMessage([
        fauxToolCall("read_run", { runId: triggerRun.id }),
        fauxToolCall("review_media", { artifactId: unrelatedArt.artifactId, revisionId: unrelatedArt.revisionId }),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      normalContBlockedReview = Boolean(results[1]?.isError);
      const runJson = JSON.parse((results[0]!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      shot1Out = runJson.outputRevisions[0]!;
      shot2Out = runJson.outputRevisions[1]!;
      cleanOut = runJson.outputRevisions[2]!;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId }),
        fauxToolCall("read_artifact", { artifactId: shot2Out.artifactId, revisionId: shot2Out.revisionId }),
      ]);
    },
    () => fauxAssistantMessage([fauxToolCall("edit_video", {
      action: "direct",
      workId,
      clips: [
        { source: shot1Out!, startMs: 0, endMs: 4000 },
        { source: shot2Out!, startMs: 0, endMs: 4000 },
      ],
    })]),
    () => fauxAssistantMessage("初版成片已提交。"),
  ]);

  for (let i = 0; i < 6; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(normalContTools, [...CONTINUATION_ACTIVE_TOOLS].sort(), "普通续剪必须严守原 6 工具");
  assert.equal(normalContBlockedReview, true, "普通续剪中调用 review_media 必须被 Pi beforeToolCall 与白名单拦截");
  const contV1 = getContinuationForRun(runtime.database, triggerRun.id)!;
  const v1RunId = contV1.delivery_run_id!;
  assert.ok(v1RunId, "v1 本地渲染运行必须已登记");

  // QC 回合 1：测试真实 Pi 走 read_artifact(qc/frame-inspection.ts) 抽真帧 + 拒绝他版/无关素材/保原声违背/锁点违背/主流程扩权 + 合法 patch 出 v2
  let v1ArtId = "";
  let v1RevId = "";
  runtime.host.faux!.setResponses([
    ctx => {
      qcTurnTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name).sort();
      const ac = (parseFrameState(ctx)!.activeContinuation as {
        deliveryQc: { currentRunId: string; currentArtifactId: string; currentRevisionId: string };
      }).deliveryQc;
      v1ArtId = ac.currentArtifactId;
      v1RevId = ac.currentRevisionId;
      return fauxAssistantMessage([
        // 合法：读当前确切成片真实帧
        fauxToolCall("read_artifact", { artifactId: v1ArtId, revisionId: v1RevId, frameTimesMs: [1000, 5800] }),
        // 越权1：读非当前成片视频（原片）
        fauxToolCall("read_artifact", { artifactId: shot1Out!.artifactId, revisionId: shot1Out!.revisionId, frameTimesMs: [1000] }),
        // 越权2：读无关作品素材
        fauxToolCall("read_artifact", { artifactId: unrelatedArt.artifactId, revisionId: unrelatedArt.revisionId }),
        // 越权3：主流程扩权（prepare_production）
        fauxToolCall("prepare_production", asJsonArgs({ spec: { workId, title: "禁扩权" } })),
        fauxToolCall("read_run", { runId: v1RunId }),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-5);
      qcReadFrameCount = results[0]!.content.filter(b => b.type === "image").length;
      for (const r of results.slice(1, 4)) {
        if (r.isError) qcBlockedErrors.push(r.content.map(b => (b.type === "text" ? b.text : "")).join(""));
      }
      const runJson = JSON.parse((results[4]!.content[0] as { text: string }).text) as {
        continuity: { editableTimeline: { available: true; shots: Array<{ shotIndex: number; segmentId: string }> } };
      };
      const shot1SegId = runJson.continuity.editableTimeline.shots.find(s => s.shotIndex === 1)!.segmentId;
      const shot2SegId = runJson.continuity.editableTimeline.shots.find(s => s.shotIndex === 2)!.segmentId;
      return fauxAssistantMessage([
        // 越权4：破坏第 1 镜手工锁点
        fauxToolCall("edit_video", {
          action: "patch",
          runId: v1RunId,
          baseRevisionId: v1RevId,
          pictureReplacements: [{ segmentId: shot1SegId, source: cleanOut!, sourceStartMs: 0 }],
        }),
        // 越权5：破坏保原声（originalGain=0）
        fauxToolCall("edit_video", {
          action: "patch",
          runId: v1RunId,
          baseRevisionId: v1RevId,
          originalGain: 0,
        }),
        // 越权6：指定错误 runId（试图改触发运行而非当前待复校成片）
        fauxToolCall("edit_video", {
          action: "patch",
          runId: triggerRun.id,
          baseRevisionId: v1RevId,
          pictureReplacements: [{ segmentId: shot2SegId, source: cleanOut!, sourceStartMs: 0 }],
        }),
        // 合法局改：仅换问题第 2 镜，保留 v1 出 v2
        fauxToolCall("edit_video", {
          action: "patch",
          runId: v1RunId,
          baseRevisionId: v1RevId,
          pictureReplacements: [{ segmentId: shot2SegId, source: cleanOut!, sourceStartMs: 0 }],
        }),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-4);
      for (const r of results.slice(0, 3)) {
        if (r.isError) qcBlockedErrors.push(r.content.map(b => (b.type === "text" ? b.text : "")).join(""));
      }
      assert.equal(Boolean(results[3]?.isError), false, "合法局改第 2 镜必须成功受理");
      return fauxAssistantMessage("已仅局部修复第 2 镜，等待复查。");
    },
  ]);

  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(qcTurnTools, [...QC_CONTINUATION_ACTIVE_TOOLS].sort(), "QC 阶段仅开放原 6 工具 + review_media");
  assert.equal(qcReadFrameCount, 2, "QC read_artifact 必须经 frame-inspection 返回真实 2 张图片帧");
  assert.equal(qcBlockedErrors.length, 6, "他版视频/无关素材/主流程扩权/破锁点/破原声/错 runId 共 6 类越权必须全部硬拦截");

  const contAfterPatch = getContinuationForRun(runtime.database, triggerRun.id)!;
  const v2RunId = contAfterPatch.delivery_run_id!;
  assert.notEqual(v2RunId, v1RunId);
  const qcMid = (JSON.parse(contAfterPatch.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.deepEqual(qcMid.inspectedFrameTimesByRun?.[v1RunId], [1000, 5800], "按实际图片回执精准登记 v1 inspectedTimesMs");

  // QC 回合 2：v2 复校再看帧后正式交付
  let v2SawFrames = false;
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
      v2SawFrames = ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content.some(b => b.type === "image");
      return fauxAssistantMessage("已复查新版真实帧，问题段已修复并保留旧版。");
    },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.equal(v2SawFrames, true, "局改后的 v2 必须先真实看帧再交付");
  const contFinal = getContinuationForRun(runtime.database, triggerRun.id)!;
  const qcFinal = (JSON.parse(contFinal.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(contFinal.state, "completed");
  assert.deepEqual(qcFinal.inspectedFrameTimesByRun?.[v2RunId], [1000, 5800]);
  assert.equal(mock.creates.length, 3, "全程零重复付费生成");

  // 补充直调 pi-tools 路径校验（不经 executor 拦截）：禁外发 QC 绝不发图也不登记 inspectedTimesMs
  const noOutConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "QC 禁外发直调" }).conversation;
  let noOutWorkId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "禁外发作品" })]),
    ctx => {
      noOutWorkId = (parseFrameState(ctx)!.works as Array<{ id: string }>)[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: noOutWorkId, title: "禁外发坏镜", purpose: "draft", scope: "坏镜",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "s1", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "坏镜" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "s1", outputSlot: "out" },
        },
      }))]);
    },
    () => fauxAssistantMessage("已备好。"),
  ]);
  await runtime.service.sendMessage(ownerId, noOutConv.id, msgInput("全权委托用 Flow 做完整成片，出好后自动剪成片，不要把画面发给模型只留在本地"));
  await waitIdle(runtime, noOutConv.id);
  const noOutProp = runtime.service.listProposals(ownerId, noOutConv.id, undefined, 10).items[0]!;
  const noOutRun = runtime.service.acceptProposal(ownerId, noOutProp.id, { commandId: cmd(), proposalDigest: noOutProp.digest }).run;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: noOutRun.id })]),
    ctx => {
      const out = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      }).outputRevisions[0]!;
      return fauxAssistantMessage([fauxToolCall("edit_video", { action: "direct", workId: noOutWorkId, clips: [{ source: out, startMs: 0, endMs: 4000 }] })]);
    },
    () => fauxAssistantMessage("初剪已交。"),
  ]);
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, noOutConv.id);

  let noOutReadHasImages = true;
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)!.activeContinuation as {
        deliveryQc: { currentArtifactId: string; currentRevisionId: string };
      }).deliveryQc;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1000] }),
      ]);
    },
    ctx => {
      noOutReadHasImages = ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content.some(b => b.type === "image");
      return fauxAssistantMessage("本轮禁止外发画面，仅按本机解码诊断如实汇报未视觉核对。");
    },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, noOutConv.id);
  assert.equal(noOutReadHasImages, false, "禁外发委托 QC 回合 read_artifact 绝对不能外发任何图片帧");
  const noOutCont = getContinuationForRun(runtime.database, noOutRun.id)!;
  const noOutQc = (JSON.parse(noOutCont.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(noOutQc.inspectedFrameTimesByRun?.[noOutCont.delivery_run_id!], undefined, "未外发真帧不得登记 inspectedTimesMs");
});

// 2. 普通自动续剪：真实跨会话 library_import（导入作品库素材）+ Flow 原片看真图选镜并自动混剪，及不相关素材联测
test("2. 普通自动续剪：真实跨会话 library_import + Flow 原片在6工具下必须先 read_artifact 看真图取收据再自动混剪，不相关/禁外发素材正常受控", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "four-wire-lib-cont-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-20T13:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openWiringRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  // 历史会话 A：创建待复用作品库素材（真实跨会话 blob）+ 不相关素材
  const oldConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "历史作品库会话" }).conversation;
  const oldWork = createWork(runtime.database, clock(), { ownerId, conversationId: oldConv.id }, "历史素材库");
  const refPng = await makePng(path.join(dir, "ref-blue.png"), "0x2563eb");
  const libClipBytes = await makeVideo(path.join(dir, "lib-clip.mp4"), { color: "0x2563eb", durationSec: 4, size: "1280x720" });
  const unrelatedClipBytes = await makeVideo(path.join(dir, "unrelated-clip.mp4"), { color: "0xf59e0b", durationSec: 4, size: "1280x720" });
  const oldRefArt = seedMediaArtifact(runtime, oldConv.id, oldWork.id, "主角定妆参考图.png", refPng, "image/png", null, clock());
  const oldLibClip = seedMediaArtifact(runtime, oldConv.id, oldWork.id, "作品库精选镜头.mp4", libClipBytes, "video/mp4", 4000, clock());
  const oldUnrelatedClip = seedMediaArtifact(runtime, oldConv.id, oldWork.id, "无关咖啡空镜.mp4", unrelatedClipBytes, "video/mp4", 4000, clock());

  // 当前会话 B：走真实 UI 选材入口（librarySelections）在单条委托消息中附带跨会话参考图与镜头，由服务端自动物化 work_id=NULL 的真实 library_import 并写入 references_json
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "跨会话作品库+Flow续剪" }).conversation;
  // 在同会话另一无关作品预置一条未附带素材，验证续剪严禁越界读取无关素材
  const otherWorkInConv = createWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "同会话无关作品");
  const unrelatedInConv = seedMediaArtifact(runtime, conv.id, otherWorkInConv.id, "同会话无关空镜.mp4", unrelatedClipBytes, "video/mp4", 4000, clock());
  let workId = "";
  const turnErrors: string[] = [];

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "作品库混剪成片" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as Array<{ id: string; title: string }>).find(w => w.title === "作品库混剪成片")!.id;
      const userMsg = runtime.database.prepare(
        "SELECT references_json FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1",
      ).get(conv.id) as { references_json: string };
      const refEntry = ((JSON.parse(userMsg.references_json) as { artifacts?: Array<{ artifactId: string; revisionId: string }> }).artifacts ?? [])[0]!;
      const refDigest = runtime.database.prepare("SELECT digest FROM artifact_revisions WHERE id = ?").pluck().get(refEntry.revisionId) as string;
      const refInput = { kind: "artifact_revision" as const, artifactId: refEntry.artifactId, revisionId: refEntry.revisionId, digest: refDigest };
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "Flow 补镜提案",
          purpose: "draft",
          scope: "生成 Flow 原片与作品库素材混剪",
          inputSources: [refInput],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1",
            outputSlot: "out",
            kind: "video",
            model: flowModel,
            modelSource: "user_named",
            inputs: [{ kind: "text", text: "主角蓝衣镜头" }, refInput],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native", referenceImageSlots: [1] },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      }))]);
    },
    ctx => {
      const prepRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      if (prepRes.isError) {
        turnErrors.push(`prepare_production: ${prepRes.content.map(b => (b.type === "text" ? b.text : "")).join("")}`);
        return fauxAssistantMessage("提案准备失败。");
      }
      return fauxAssistantMessage("已基于选入的作品库参考图与素材准备好 Flow 提案。");
    },
  ]);

  const sent = await runtime.service.sendMessage(ownerId, conv.id, {
    ...msgInput("全权委托用 Flow 生成原片，出好后看画面对照已选入的作品库参考图和素材挑选匹配镜头自动混剪成完整成片"),
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldRefArt.artifactId, revisionId: oldRefArt.revisionId } },
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldLibClip.artifactId, revisionId: oldLibClip.revisionId } },
    ],
  });
  await waitIdle(runtime, conv.id);
  assert.deepEqual(turnErrors, [], `委托准备阶段返回错误: ${turnErrors.join(" | ")}`);

  // 读取该条用户消息真实物化并挂载在 references_json 中的两条跨会话 library_import 修订（work_id IS NULL）
  const msgRow = runtime.database.prepare("SELECT references_json FROM messages WHERE id = ?")
    .get(sent.receipt.messageId) as { references_json: string };
  const attachedRefs = (JSON.parse(msgRow.references_json) as { artifacts?: Array<{ artifactId: string; revisionId: string }> }).artifacts ?? [];
  assert.equal(attachedRefs.length, 2, "真实 librarySelections 必须物化并挂载两条 library_import 修订到 references_json");
  const loadImportedMeta = (ref: { artifactId: string; revisionId: string }) => {
    const row = runtime.database.prepare(
      `SELECT a.work_id, r.origin_kind, r.digest FROM artifacts a JOIN artifact_revisions r ON r.artifact_id = a.id WHERE a.id = ? AND r.id = ?`,
    ).get(ref.artifactId, ref.revisionId) as { work_id: string | null; origin_kind: string; digest: string };
    assert.equal(row.origin_kind, "library_import", "必须经过真实 library_import 路径");
    assert.equal(row.work_id, null, "真实 UI librarySelections 物化的 library_import 应为会话级 work_id NULL");
    return { artifactId: ref.artifactId, revisionId: ref.revisionId, digest: row.digest };
  };
  const importedRef = loadImportedMeta(attachedRefs[0]!);
  const importedClip = loadImportedMeta(attachedRefs[1]!);

  const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const run = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;

  // 普通自动续剪（严格 6 工具）：
  // 1) 未 read_artifact 盲目 render_project 必须被拦截；
  // 2) 越界 read_artifact 读取未附带的无关素材必须被拦截；
  // 3) read_artifact 读取真实跨会话 work_id=NULL library_import 参考图/视频 + Flow 原片获得真实低清帧与收据；
  // 4) render_project 混剪 library_import + Flow 原片成功落单并产出真实 MP4！
  let blindRenderRejected = false;
  let unrelatedReadRejected = false;
  let sawRefFrames = false;
  let sawImportedFrames = false;
  let sawFlowFrames = false;
  let flowOut: { artifactId: string; revisionId: string; digest: string } | null = null;
  let normalTools: string[] = [];

  runtime.host.faux!.setResponses([
    ctx => {
      normalTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name).sort();
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: run.id })]);
    },
    ctx => {
      const rj = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: Array<{ artifactId: string; revisionId: string }>;
      };
      const flowRevRow = runtime.database.prepare("SELECT digest FROM artifact_revisions WHERE id = ?")
        .get(rj.outputRevisions[0]!.revisionId) as { digest: string };
      flowOut = { ...rj.outputRevisions[0]!, digest: flowRevRow.digest };
      // 故意不看帧直接盲剪 -> 必须被选镜硬门禁拦截
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId,
        title: "盲剪尝试",
        scope: "盲剪测试",
        purpose: "draft",
        inputSources: [
          { kind: "artifact_revision", artifactId: importedClip.artifactId, revisionId: importedClip.revisionId, digest: importedClip.digest },
          { kind: "artifact_revision", artifactId: flowOut.artifactId, revisionId: flowOut.revisionId, digest: flowOut.digest },
        ],
        reviewInputs: [],
        operations: [{
          operationId: "m-blind",
          outputSlot: "final",
          inputs: [
            { kind: "artifact_revision", artifactId: importedClip.artifactId, revisionId: importedClip.revisionId, digest: importedClip.digest },
            { kind: "artifact_revision", artifactId: flowOut.artifactId, revisionId: flowOut.revisionId, digest: flowOut.digest },
          ],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, fps: 24,
            segmentIds: ["s1", "s2"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2500, originalGain: 1 },
            ],
          },
          target: finalVideoTarget("盲剪尝试"),
        }],
      }))]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      blindRenderRejected = Boolean(res.isError) && /read_artifact/.test(res.content.map(b => (b.type === "text" ? b.text : "")).join(""));
      // 在 6 工具白名单下：先尝试越界读取无关素材（必拦），同时经 read_artifact 读取跨会话 library_import 参考图/视频 + Flow 原片真帧
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: unrelatedInConv.artifactId, revisionId: unrelatedInConv.revisionId }),
        fauxToolCall("read_artifact", { artifactId: importedRef.artifactId, revisionId: importedRef.revisionId }),
        fauxToolCall("read_artifact", { artifactId: importedClip.artifactId, revisionId: importedClip.revisionId }),
        fauxToolCall("read_artifact", { artifactId: flowOut!.artifactId, revisionId: flowOut!.revisionId }),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-4);
      unrelatedReadRejected = Boolean(results[0]!.isError) && !results[0]!.content.some(b => b.type === "image");
      sawRefFrames = !results[1]!.isError && results[1]!.content.some(b => b.type === "image");
      sawImportedFrames = !results[2]!.isError && results[2]!.content.some(b => b.type === "image");
      sawFlowFrames = !results[3]!.isError && results[3]!.content.some(b => b.type === "image");
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId,
        title: "作品库与Flow自动混剪成片",
        scope: "看帧选镜后混剪",
        purpose: "draft",
        inputSources: [
          { kind: "artifact_revision", artifactId: importedClip.artifactId, revisionId: importedClip.revisionId, digest: importedClip.digest },
          { kind: "artifact_revision", artifactId: flowOut!.artifactId, revisionId: flowOut!.revisionId, digest: flowOut!.digest },
        ],
        reviewInputs: [],
        operations: [{
          operationId: "m-ok",
          outputSlot: "final",
          inputs: [
            { kind: "artifact_revision", artifactId: importedClip.artifactId, revisionId: importedClip.revisionId, digest: importedClip.digest },
            { kind: "artifact_revision", artifactId: flowOut!.artifactId, revisionId: flowOut!.revisionId, digest: flowOut!.digest },
          ],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, fps: 24,
            segmentIds: ["s1", "s2"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2500, originalGain: 1 },
            ],
          },
          target: finalVideoTarget("作品库与Flow自动混剪成片"),
        }],
      }))]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(Boolean(res.isError), false, `看真图拿收据后自动混剪必须成功受理，绝不卡死：${res.content.map(b => (b.type === "text" ? b.text : "")).join("")}`);
      return fauxAssistantMessage("已核对作品库素材与 Flow 原片真实画面并提交自动混剪。");
    },
  ]);

  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(normalTools, [...CONTINUATION_ACTIVE_TOOLS].sort(), "普通自动续剪严格保留原 6 工具");
  assert.equal(blindRenderRejected, true, "未看帧盲目混剪必须被拦截（严禁 blind 按文件名）");
  assert.equal(unrelatedReadRejected, true, "普通续剪越界读取无关作品素材必须被拒绝且零泄图");
  assert.equal(sawRefFrames, true, "真实跨会话 library_import 参考图必须能经 read_artifact 看到真实低清图");
  assert.equal(sawImportedFrames, true, "真实跨会话 library_import 视频必须能经 read_artifact 看到真实去重低清帧");
  assert.equal(sawFlowFrames, true, "Flow 原片必须能经 read_artifact 看到真实去重低清帧");

  const cont = getContinuationForRun(runtime.database, run.id)!;
  assert.ok(cont.delivery_run_id, "混剪渲染运行必须成功登记");
  // 若本地成片完成后触发交付前 QC 复查回合，按真实受控路径看帧并收口，避免无响应报错。
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)?.activeContinuation as {
        deliveryQc?: { currentArtifactId: string; currentRevisionId: string };
      } | undefined)?.deliveryQc;
      if (ac) {
        return fauxAssistantMessage([
          fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1000] }),
        ]);
      }
      return fauxAssistantMessage("成片已交付。");
    },
    () => fauxAssistantMessage("已复查混剪成片真实帧，确认交付。"),
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  const renderState = runtime.database.prepare("SELECT state FROM production_runs WHERE id = ?")
    .pluck().get(cont.delivery_run_id!) as string;
  assert.equal(renderState, "succeeded", "真实 library_import + Flow 原片自动混剪必须成功出片");

  // 不相关/禁外发素材联测：独立会话经真实 librarySelections 选入不相关空镜并要求留在本地禁外发，read_artifact 必拒零泄图且本地直拼不被选镜门禁误卡
  const unrelatedConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "不相关素材直拼" }).conversation;
  let uWorkId = "";
  let uReadBlocked = false;
  let uRenderOk = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "无关空镜拼剪" })]),
    ctx => {
      uWorkId = (parseFrameState(ctx)!.works as Array<{ id: string }>)[0]!.id;
      const uMsg = runtime.database.prepare("SELECT references_json FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1")
        .get(unrelatedConv.id) as { references_json: string };
      const uRef = ((JSON.parse(uMsg.references_json) as { artifacts?: Array<{ artifactId: string; revisionId: string }> }).artifacts ?? [])[0]!;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: uRef.artifactId, revisionId: uRef.revisionId }),
      ]);
    },
    ctx => {
      const readRes = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      uReadBlocked = Boolean(readRes.isError) && !readRes.content.some(b => b.type === "image");
      const uMsg = runtime.database.prepare("SELECT references_json FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1")
        .get(unrelatedConv.id) as { references_json: string };
      const uRef = ((JSON.parse(uMsg.references_json) as { artifacts?: Array<{ artifactId: string; revisionId: string }> }).artifacts ?? [])[0]!;
      const uRev = runtime.database.prepare("SELECT digest FROM artifact_revisions WHERE id = ?").get(uRef.revisionId) as { digest: string };
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId: uWorkId,
        title: "不相关空镜直接出片",
        scope: "本地直拼",
        purpose: "draft",
        inputSources: [{ kind: "artifact_revision", artifactId: uRef.artifactId, revisionId: uRef.revisionId, digest: uRev.digest }],
        reviewInputs: [],
        operations: [{
          operationId: "u-op",
          outputSlot: "final",
          inputs: [{ kind: "artifact_revision", artifactId: uRef.artifactId, revisionId: uRef.revisionId, digest: uRev.digest }],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, fps: 24,
            segmentIds: ["u1"],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 }],
          },
          target: finalVideoTarget("不相关空镜直接出片"),
        }],
      }))]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      uRenderOk = !res.isError;
      assert.equal(Boolean(res.isError), false, "不相关普通素材本地直拼不得被选镜门禁误拦");
      return fauxAssistantMessage("不相关空镜已提交本地直拼。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, unrelatedConv.id, {
    ...msgInput("帮我直接把选入的咖啡空镜剪成 2.5 秒成片，留在本地不要外发画面"),
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldUnrelatedClip.artifactId, revisionId: oldUnrelatedClip.revisionId } },
    ],
  });
  await waitIdle(runtime, unrelatedConv.id);
  await runtime.worker!.pollOnce();
  assert.equal(uReadBlocked, true, "禁外发会话中对选入素材调用 read_artifact 必须硬拦截且零泄图");
  assert.equal(uRenderOk, true, "不相关普通素材本地直拼必须成功受理");
  const uRuns = runtime.database.prepare("SELECT state FROM production_runs WHERE conversation_id = ?").all(unrelatedConv.id) as Array<{ state: string }>;
  assert.equal(uRuns.length, 1);
  assert.equal(uRuns[0]!.state, "succeeded");
});

// 3. plan_mixed_cut / refineMixedConcatForRender 后 B-roll 最终素材绝不能绕开选镜限制
test("3. B-roll 选镜防绕过：淘汰错人 B-roll 经 cutawayInputs 接入 plan_mixed_cut 必拦，且送 render_project 亦无法绕开选镜限制", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "four-wire-broll-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-20T14:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openWiringRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "B-roll 选镜防绕过" }).conversation;
  const work = createWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "B-roll 作品");

  // 主口播原片（8 秒，用于制造同源硬跳剪触发 cutawayInputs B-roll 插入）+ 被淘汰错人 B-roll（4 秒）+ 参考图
  const refBytes = await makePng(path.join(dir, "ref.png"), "0x2563eb");
  const mainBytes = await makeVideo(path.join(dir, "main-talk.mp4"), { durationSec: 8, dynamic: true, size: "640x360" });
  const badBrollBytes = await makeVideo(path.join(dir, "bad-broll.mp4"), { color: "0xdc2626", durationSec: 4, size: "640x360" });
  const refArt = seedMediaArtifact(runtime, conv.id, work.id, "参考图.png", refBytes, "image/png", null, clock());
  const mainArt = seedMediaArtifact(runtime, conv.id, work.id, "主镜原片.mp4", mainBytes, "video/mp4", 8000, clock());
  const badBrollArt = seedMediaArtifact(runtime, conv.id, work.id, "错人空镜.mp4", badBrollBytes, "video/mp4", 4000, clock());

  const now = clock();
  const msgId = newAgentId("msg");
  const reqId = newAgentId("req");
  const userText = "请帮我看画面核对参考图，淘汰错人素材，规划同源硬跳剪遮剪并混剪成片";
  insertMessage(runtime.database, now, {
    id: msgId, ownerId, conversationId: conv.id, requestId: reqId, role: "user",
    kind: "chat", state: "completed",
    text: userText, target: null, references: emptyReferences(), uploads: [],
    createdSeq: nextSeq(runtime.database, "messages", conv.id),
  });
  insertQueuedRequest(runtime.database, now, {
    id: reqId, ownerId, conversationId: conv.id, commandId: cmd(), messageId: msgId,
    text: userText, target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(runtime.database, conv.id),
  });
  runtime.database.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(reqId);

  const ctx = {
    actorId: ownerId,
    conversationId: conv.id,
    requestId: reqId,
    executionEpoch: 1,
    target: { workId: work.id },
    actionSourceMessageId: msgId,
    toolCallId: newAgentId("tc"),
  } as unknown as RequestContext;

  const catalog = () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() });
  const tools = new BusinessTools(runtime.database, clock, catalog, undefined, runtime.production!.blobs, undefined, runtime.production);
  const toolDefs = buildAgentTools({ current: { ...ctx } }, tools, { blobs: runtime.production!.blobs });
  assert.ok(toolDefs.some(d => d.name === "inspect_shot_candidates"), "工具定义必须包含 inspect_shot_candidates");

  // 1) 实测取帧并登记：主镜 selected，badBroll rejected（错人）
  const inspected = await tools.inspectShotCandidates(ctx, {
    workId: work.id,
    referenceInputs: [refArt.ref],
    candidates: [mainArt.ref, badBrollArt.ref],
  });
  const mainReceipt = inspected.result.candidates.find(c => c.ref.kind === "artifact_revision" && c.ref.revisionId === mainArt.revisionId)!;
  const badReceipt = inspected.result.candidates.find(c => c.ref.kind === "artifact_revision" && c.ref.revisionId === badBrollArt.revisionId)!;
  await tools.updateWorkMemory(ctx, {
    workId: work.id,
    shotDecisions: [
      {
        shotLabel: "主镜",
        verdict: "selected",
        receiptId: mainReceipt.receiptId,
        checkedTimesMs: mainReceipt.sampledFrames.map(f => f.timeMs),
        artifactId: mainArt.artifactId,
        revisionId: mainArt.revisionId,
        digest: runtime.production!.blobs.get(ownerId, mainArt.blobId).digest,
        rationale: "实测人物一致",
      },
      {
        shotLabel: "错人空镜",
        verdict: "rejected",
        receiptId: badReceipt.receiptId,
        checkedTimesMs: badReceipt.sampledFrames.map(f => f.timeMs),
        artifactId: badBrollArt.artifactId,
        revisionId: badBrollArt.revisionId,
        digest: runtime.production!.blobs.get(ownerId, badBrollArt.blobId).digest,
        issues: ["wrong_person"],
        rationale: "实测红衣错人，禁止混入成片",
      },
    ],
  });

  // 2) 故意把淘汰错人素材作为 cutawayInputs（B-roll）传入 plan_mixed_cut，构造同源跳剪（0..2500ms -> 5000..7500ms）
  const planned = await tools.planMixedCut(ctx, {
    workId: work.id,
    inputs: [mainArt.ref],
    cutawayInputs: [badBrollArt.ref],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 },
      { kind: "video", inputSlot: 0, startMs: 5000, durationMs: 2500, originalGain: 1 },
    ],
  });

  const usedBadBroll = planned.recommendedInputs.some(
    ref => ref.kind === "artifact_revision" && ref.revisionId === badBrollArt.revisionId,
  );
  if (usedBadBroll) {
    assert.equal(planned.shotSelectionAudit.status, "blocked", "plan_mixed_cut 插入淘汰 B-roll 时审计必须阻断");
    assert.ok(
      planned.shotSelectionAudit.blockingIssues.some(i => i.code === "rejected_clip"),
      "必须检出 rejected_clip 阻断项",
    );
  }

  // 3) 无论是否经过 plan_mixed_cut，把淘汰 B-roll 放进 pictureSource / segments 送入 render_project 都必须被硬拦截
  await assert.rejects(
    () => tools.renderProject(ctx, {
      workId: work.id,
      title: "含淘汰B-roll成片",
      scope: "测试B-roll拦截",
      purpose: "draft",
      inputSources: [mainArt.ref, badBrollArt.ref],
      reviewInputs: [],
      operations: [{
        operationId: "broll-reject",
        outputSlot: "final",
        inputs: [mainArt.ref, badBrollArt.ref],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["s1", "b1", "s2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 },
            { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1, pictureSource: { inputSlot: 1, startMs: 0 } },
            { kind: "video", inputSlot: 0, startMs: 5000, durationMs: 2000, originalGain: 1 },
          ],
        },
        target: finalVideoTarget("含淘汰B-roll成片"),
      }],
    }),
    /判定淘汰|rejected|错人/,
    "含淘汰错人 B-roll（pictureSource）的最终渲染必须被选镜门禁拦截",
  );
});

// 4. 默认候选分批遍历：超一批（13原片+旧片+Flow+参考图）自动分页报告覆盖/剩余与下一页，Pi 凭 nextOffset 续取零重复图且不跨授权
test("4. 默认候选分批遍历：超一批（13原片+旧片+Flow）自动分页报告覆盖/剩余与下一页，Pi 凭 nextOffset 续取零重复图且不跨授权", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "four-wire-batch-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-20T15:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openWiringRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "默认候选分批遍历回归" }).conversation;
  const work = createWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "多镜头主作品");
  const otherWork = createWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "无关作品隔离");

  // 13 条不同原片 + 参考图 + 1 条未授权 library_import 旧片 + 1 条真实 Flow 原片（共 15 条视频 + 1 张参考图 = 16 条就绪候选，超过单批上限 12；原片01 最早入库，位于尾页第 16 条）
  const rawRevisionIds = new Set<string>();
  const colors = [
    "0xef4444", "0xf97316", "0xf59e0b", "0xeab308", "0x84cc16",
    "0x22c55e", "0x10b981", "0x14b8a6", "0x06b6d4", "0x0ea5e9",
    "0x3b82f6", "0x6366f1", "0x8b5cf6",
  ];
  for (let i = 0; i < 13; i++) {
    const bytes = await makeVideo(path.join(dir, `raw-${i + 1}.mp4`), {
      color: colors[i]!,
      durationSec: 1.5,
      freqHz: 320 + i * 20,
      size: "320x180",
    });
    const art = seedMediaArtifact(runtime, conv.id, work.id, `原片${String(i + 1).padStart(2, "0")}.mp4`, bytes, "video/mp4", 1500, clock());
    rawRevisionIds.add(art.revisionId);
  }
  const refBytes = await makePng(path.join(dir, "batch-ref.png"), "0x2563eb");
  const refArt = seedMediaArtifact(runtime, conv.id, work.id, "主角定妆图.png", refBytes, "image/png", null, clock());

  // 旧片（本作品内 library_import，未获本轮备选看画授权 -> 即使被默认分页遍历到也不得外发帧/转写）
  const oldBytes = await makeVideo(path.join(dir, "old-lib.mp4"), { color: "0xec4899", durationSec: 1.5, freqHz: 600, size: "320x180" });
  const oldLibArt = seedMediaArtifact(runtime, conv.id, work.id, "历史旧片.mp4", oldBytes, "video/mp4", 1500, clock(), "library_import");

  // 同会话无关作品素材 -> 绝不可跨作品混入任何分页
  const unrelatedBytes = await makeVideo(path.join(dir, "other-work.mp4"), { color: "0x64748b", durationSec: 1.5, freqHz: 700, size: "320x180" });
  const unrelatedArt = seedMediaArtifact(runtime, conv.id, otherWork.id, "无关作品镜头.mp4", unrelatedBytes, "video/mp4", 1500, clock());

  // 真实生成 1 条 Flow 原片挂载到本作品
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId: work.id,
        title: "Flow补拍镜",
        purpose: "draft",
        scope: "补拍 1 条 Flow 原片",
        inputSources: [],
        reviewInputs: [],
        outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "flow-extra",
          outputSlot: "out",
          kind: "video",
          model: flowModel,
          modelSource: "user_named",
          inputs: [{ kind: "text", text: "主角在室内展厅自然微笑" }],
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "flow-extra", outputSlot: "out" },
      },
    }))]),
    () => fauxAssistantMessage("Flow 提案已就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我用 Flow 补拍 1 条原片"));
  await waitIdle(runtime, conv.id);
  const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const flowRun = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  const flowOutputRevId = runtime.database.prepare(
    "SELECT output_revision_id FROM production_operations WHERE run_id = ? AND state = 'succeeded' LIMIT 1",
  ).pluck().get(flowRun.id) as string;
  assert.ok(flowOutputRevId, "Flow 原片必须已成功产出");

  // 1) 真实 Pi 回合：用户不提供任何 ID，Pi 仅凭返回的 candidatePagination.nextOffset 连续小批（limit=6）遍历全部 16 条候选，再重叠复查验证零重复图
  type PageJson = {
    candidatePagination: {
      mode: string;
      totalCandidates: number;
      offset: number;
      limit: number;
      batchCount: number;
      coveredThrough: number;
      remainingCount: number;
      hasMore: boolean;
      nextOffset: number | null;
    };
    candidates: Array<{
      candidateKey: string;
      ref: { kind: string; revisionId?: string; blobId?: string };
      sourceChannel: string;
      visualSent: boolean;
      transcriptExposed: boolean;
      flowOriginalProtected: boolean;
    }>;
    unverifiableGaps: string[];
    cacheStats: { turnImageDeduped: number };
  };
  const pages: Array<{ json: PageJson; imageCount: number }> = [];
  const parseLastPage = (ctx: TranscriptContext) => {
    const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
    assert.equal(Boolean(res.isError), false, `inspect_shot_candidates 不应失败: ${res.content.map(b => (b.type === "text" ? b.text : "")).join("")}`);
    const firstText = res.content.find(b => b.type === "text") as { text: string };
    const imageCount = res.content.filter(b => b.type === "image").length;
    const json = JSON.parse(firstText.text) as PageJson;
    pages.push({ json, imageCount });
    return { json, imageCount };
  };

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", {
      workId: work.id,
      candidateLimit: 6,
      maxFramesPerCandidate: 1,
    })]),
    ctx => {
      const p1 = parseLastPage(ctx).json;
      assert.equal(p1.candidatePagination.hasMore, true);
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", {
        workId: work.id,
        candidateOffset: p1.candidatePagination.nextOffset!,
        candidateLimit: 6,
        maxFramesPerCandidate: 1,
      })]);
    },
    ctx => {
      const p2 = parseLastPage(ctx).json;
      assert.equal(p2.candidatePagination.hasMore, true);
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", {
        workId: work.id,
        candidateOffset: p2.candidatePagination.nextOffset!,
        candidateLimit: 6,
        maxFramesPerCandidate: 1,
      })]);
    },
    ctx => {
      const p3 = parseLastPage(ctx).json;
      assert.equal(p3.candidatePagination.hasMore, false);
      // 故意重叠请求前页区间（offset=10, limit=2），验证参考图与已发候选关键帧全量去重不重发
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", {
        workId: work.id,
        candidateOffset: 10,
        candidateLimit: 2,
        maxFramesPerCandidate: 1,
      })]);
    },
    ctx => {
      parseLastPage(ctx);
      return fauxAssistantMessage("已完成全部分批候选核验。");
    },
  ]);

  await runtime.service.sendMessage(ownerId, conv.id, msgInput("请看画面对照参考图，检查本作品全部候选镜头是否一致"));
  await waitIdle(runtime, conv.id);

  assert.equal(pages.length, 4, "应完成 3 批全覆盖 + 1 次重叠去重校验");
  const [b1, b2, b3, bOverlap] = pages as [typeof pages[0], typeof pages[0], typeof pages[0], typeof pages[0]];
  assert.deepEqual(b1.json.candidatePagination, {
    mode: "auto_work_sources",
    totalCandidates: 16,
    offset: 0,
    limit: 6,
    batchCount: 6,
    coveredThrough: 6,
    remainingCount: 10,
    hasMore: true,
    nextOffset: 6,
  });
  assert.deepEqual(b2.json.candidatePagination, {
    mode: "auto_work_sources",
    totalCandidates: 16,
    offset: 6,
    limit: 6,
    batchCount: 6,
    coveredThrough: 12,
    remainingCount: 4,
    hasMore: true,
    nextOffset: 12,
  });
  assert.deepEqual(b3.json.candidatePagination, {
    mode: "auto_work_sources",
    totalCandidates: 16,
    offset: 12,
    limit: 6,
    batchCount: 4,
    coveredThrough: 16,
    remainingCount: 0,
    hasMore: false,
    nextOffset: null,
  });
  assert.ok(b1.json.unverifiableGaps.some(g => g.includes("candidate_batch_incomplete")), "未完批次必须诚实报告剩余未核验");
  assert.ok(b2.json.unverifiableGaps.some(g => g.includes("candidate_batch_incomplete")), "中间批次必须诚实报告剩余未核验");
  assert.equal(b3.json.unverifiableGaps.some(g => g.includes("candidate_batch_incomplete")), false, "最后一批覆盖完毕后不再报缺批");

  const allTraversed = [...b1.json.candidates, ...b2.json.candidates, ...b3.json.candidates];
  assert.equal(allTraversed.length, 16, "分批遍历必须覆盖全部 16 条候选，不再截断丢弃第 13+ 条");
  assert.deepEqual(
    allTraversed.map(c => c.candidateKey),
    Array.from({ length: 16 }, (_, i) => `C${i + 1}`),
    "跨批次 candidateKey 必须连续唯一（C1..C16）",
  );
  const traversedRevIds = new Set(allTraversed.map(c => c.ref.revisionId).filter(Boolean));
  for (const revId of rawRevisionIds) {
    assert.ok(traversedRevIds.has(revId), `13 条原片均须覆盖（缺失 ${revId}）`);
  }
  assert.ok(traversedRevIds.has(flowOutputRevId), "Flow 原片必须被覆盖");
  assert.ok(traversedRevIds.has(oldLibArt.revisionId), "本作品旧片（library_import）必须被覆盖");
  assert.ok(traversedRevIds.has(refArt.revisionId), "本作品参考图必须被覆盖");
  assert.equal(traversedRevIds.has(unrelatedArt.revisionId), false, "严禁跨作品带出无关作品素材");

  // 跨批次不重复发图校验：b2/b3 参考图已去重；重叠页 bOverlap 零图片块外发
  assert.ok(b2.json.cacheStats.turnImageDeduped >= 1, "第 2 批必须复用已发参考图，避免重复传图");
  assert.ok(b3.json.cacheStats.turnImageDeduped >= 1, "第 3 批必须复用已发参考图，避免重复传图");
  assert.equal(bOverlap.imageCount, 0, "重叠分页不得向模型重复发送任何已看图片帧");
  assert.ok(bOverlap.json.cacheStats.turnImageDeduped >= 3, "重叠分页参考图与候选帧均须命中本轮去重");

  // 不跨授权校验：本作品未授权 library_import 旧片不得自动获得看画/转写权；未授剪辑权的 Flow 原片保持保护标记
  const oldLibReport = allTraversed.find(c => c.ref.revisionId === oldLibArt.revisionId)!;
  assert.equal(oldLibReport.visualSent, false, "未获备选看画授权的 library_import 旧片在默认分批遍历中绝不可泄图");
  assert.equal(oldLibReport.transcriptExposed, false, "未获对白授权的 library_import 旧片绝不可泄转写");
  const flowReport = allTraversed.find(c => c.ref.revisionId === flowOutputRevId)!;
  assert.equal(flowReport.flowOriginalProtected, true, "未获 Flow 剪辑授权时 Flow 原片保护标记不可丢失");

  // 2) 尾页单条防越权：本轮限定单点时刻（无主目标且无备选看画授权）时，即使尾页仅 1 条（offset=15, limit=1）也不得误判为唯一目标而泄图
  let tailSinglePointRes: PageJson | null = null;
  let tailImageCount = -1;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", {
      workId: work.id,
      candidateOffset: 15,
      candidateLimit: 1,
      maxFramesPerCandidate: 1,
    })]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      tailImageCount = res.content.filter(b => b.type === "image").length;
      tailSinglePointRes = JSON.parse((res.content.find(b => b.type === "text") as { text: string }).text) as PageJson;
      return fauxAssistantMessage("单点受限尾页核验完成。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("只看第 1 秒画面"));
  await waitIdle(runtime, conv.id);
  assert.equal(tailSinglePointRes!.candidatePagination.batchCount, 1);
  assert.equal(tailSinglePointRes!.candidatePagination.totalCandidates, 16);
  assert.equal(tailSinglePointRes!.candidatePagination.hasMore, false);
  assert.equal(tailSinglePointRes!.candidates[0]!.candidateKey, "C16");
  assert.equal(tailSinglePointRes!.candidates[0]!.visualSent, false, "单点受限尾页（batchCount=1 但 total=16）绝不可误判为唯一目标而跨授权抽帧");
  assert.ok(tailSinglePointRes!.unverifiableGaps.some(g => g.includes("visual_scope_restricted:C16")), "单点受限尾页必须显式记录 visual_scope_restricted:C16");
  assert.equal(tailImageCount <= 1, true, "除参考图外不得外发受限尾页候选帧");

  // 3) 禁外发约束跨批次生效：连续两批均零图片外发但完整报告分页进度
  const noOutPages: Array<{ json: PageJson; imageCount: number }> = [];
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", { workId: work.id, candidateOffset: 0, candidateLimit: 8 })]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const json = JSON.parse((res.content.find(b => b.type === "text") as { text: string }).text) as PageJson;
      noOutPages.push({ json, imageCount: res.content.filter(b => b.type === "image").length });
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", { workId: work.id, candidateOffset: json.candidatePagination.nextOffset!, candidateLimit: 8 })]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const json = JSON.parse((res.content.find(b => b.type === "text") as { text: string }).text) as PageJson;
      noOutPages.push({ json, imageCount: res.content.filter(b => b.type === "image").length });
      return fauxAssistantMessage("本轮禁外发，已完成全量本地候选盘点。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("不要把画面发给模型，留在本地检查全部候选"));
  await waitIdle(runtime, conv.id);
  assert.equal(noOutPages.length, 2);
  assert.equal(noOutPages[0]!.imageCount, 0, "禁外发第 1 批零图像外发");
  assert.equal(noOutPages[1]!.imageCount, 0, "禁外发第 2 批零图像外发");
  assert.equal(noOutPages[0]!.json.candidatePagination.remainingCount, 8);
  assert.equal(noOutPages[1]!.json.candidatePagination.remainingCount, 0);
  assert.equal(noOutPages[1]!.json.candidatePagination.hasMore, false);
});

// 5. UI librarySelections 同条消息精确附件对白核对：正反例矩阵（新旧脚本比对 + 无授权/非目标/历史库/主片限制/仅指定时段/禁外发/纯只看/未授权ASR保护）
test("5. UI librarySelections 精确附件对白核对：明确授权允许新旧对白比对，严守无授权/非目标/历史库/主片限制/仅指定时段/禁外发/纯只看/未授权ASR保护", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "four-wire-picker-asr-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-20T16:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openWiringRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const makeDub = (words: Array<{ text: string; offsetMs: number; durationMs: number }>): NonNullable<MediaContent["dub"]> => ({
    text: words.map(w => w.text).join(""),
    voice: "zh-CN-XiaoxiaoNeural",
    rate: "+0%",
    granularity: "word",
    boundaries: words,
  });

  // 历史会话 A：创建作品库源视频（旧稿台词 / 新稿台词 / 无内嵌词界供 ASR spy 验证）
  const oldConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "历史作品库对白源" }).conversation;
  const oldWork = createWork(runtime.database, clock(), { ownerId, conversationId: oldConv.id }, "历史对白素材库");
  const staleBytes = await makeVideo(path.join(dir, "lib-stale.mp4"), { color: "0xdc2626", durationSec: 4, freqHz: 330, size: "320x180" });
  const freshBytes = await makeVideo(path.join(dir, "lib-fresh.mp4"), { color: "0x2563eb", durationSec: 4, freqHz: 440, size: "320x180" });
  const asrProbeBytes = await makeVideo(path.join(dir, "lib-asr-probe.mp4"), { color: "0x16a34a", durationSec: 4, freqHz: 520, size: "320x180" });
  const oldStaleLib = seedMediaArtifact(
    runtime, oldConv.id, oldWork.id, "旧稿原片.mp4", staleBytes, "video/mp4", 4000, clock(), "user_upload",
    makeDub([
      { text: "欢迎来到", offsetMs: 100, durationMs: 250 },
      { text: "传统红砖展厅", offsetMs: 400, durationMs: 450 },
      { text: "限时九百九十九元", offsetMs: 2200, durationMs: 600 },
      { text: "越界密词九八七", offsetMs: 2900, durationMs: 600 },
    ]),
  );
  const oldFreshLib = seedMediaArtifact(
    runtime, oldConv.id, oldWork.id, "新稿原片.mp4", freshBytes, "video/mp4", 4000, clock(), "user_upload",
    makeDub([
      { text: "欢迎体验", offsetMs: 100, durationMs: 300 },
      { text: "极简智能展厅", offsetMs: 500, durationMs: 500 },
      { text: "新款发布三百九十九元", offsetMs: 1400, durationMs: 900 },
    ]),
  );
  const oldAsrProbeLib = seedMediaArtifact(
    runtime, oldConv.id, oldWork.id, "待识音原片.mp4", asrProbeBytes, "video/mp4", 4000, clock(), "user_upload",
  );

  // 当前会话 B：作品含旧稿 v1 -> 现行稿 v2，主片、同作品其他原片、历史已导入库素材，及无关作品素材
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "UI选材对白核验" }).conversation;
  const work = createWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "展厅发布短片");
  const otherWork = createWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "无关作品C");

  // 写入脚本 v1（被覆盖旧稿）与 v2（现行脚本）
  const scriptArtId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, '口播脚本', 'script', ?, NULL, 0, ?, ?, ?)`,
  ).run(scriptArtId, conv.id, ownerId, work.id, nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
  const scriptArt = getArtifactRow(runtime.database, ownerId, scriptArtId)!;
  const revV1 = insertRevision(
    runtime.database, clock(), scriptArt, null,
    { title: "口播脚本", kind: "script", content: { format: "markdown", text: "欢迎来到传统红砖展厅，限时九百九十九元抢购。" } },
    null, "delivered",
  );
  const scriptArtV1 = getArtifactRow(runtime.database, ownerId, scriptArtId)!;
  insertRevision(
    runtime.database, clock(), scriptArtV1, revV1.id,
    { title: "口播脚本", kind: "script", content: { format: "markdown", text: "欢迎体验极简智能展厅，新款发布三百九十九元。" } },
    null, "delivered",
  );

  const mainBytes = await makeVideo(path.join(dir, "main-clip.mp4"), { color: "0x0ea5e9", durationSec: 4, freqHz: 480, size: "320x180" });
  const otherRawBytes = await makeVideo(path.join(dir, "other-raw.mp4"), { color: "0xf59e0b", durationSec: 4, freqHz: 390, size: "320x180" });
  const histLibBytes = await makeVideo(path.join(dir, "hist-lib.mp4"), { color: "0x8b5cf6", durationSec: 4, freqHz: 350, size: "320x180" });
  const otherWorkBytes = await makeVideo(path.join(dir, "other-work.mp4"), { color: "0x64748b", durationSec: 4, freqHz: 610, size: "320x180" });

  const mainClip = seedMediaArtifact(
    runtime, conv.id, work.id, "当前主片.mp4", mainBytes, "video/mp4", 4000, clock(), "user_upload",
    makeDub([
      { text: "欢迎体验", offsetMs: 200, durationMs: 300 },
      { text: "极简智能展厅", offsetMs: 600, durationMs: 500 },
      { text: "新款发布三百九十九元", offsetMs: 1400, durationMs: 900 },
    ]),
  );
  const otherRawClip = seedMediaArtifact(
    runtime, conv.id, work.id, "同作其他原片.mp4", otherRawBytes, "video/mp4", 4000, clock(), "user_upload",
    makeDub([
      { text: "未授权其他原片", offsetMs: 100, durationMs: 300 },
      { text: "机密台词九九九", offsetMs: 500, durationMs: 500 },
    ]),
  );
  // 历史上已落库的 library_import（非当前消息 librarySelections 附带）
  const histLibClip = seedMediaArtifact(
    runtime, conv.id, work.id, "历史库已导入旧片.mp4", histLibBytes, "video/mp4", 4000, clock(), "library_import",
    makeDub([
      { text: "欢迎来到", offsetMs: 100, durationMs: 300 },
      { text: "传统红砖展厅", offsetMs: 500, durationMs: 500 },
    ]),
  );
  const otherWorkClip = seedMediaArtifact(
    runtime, conv.id, otherWork.id, "无关作品镜头.mp4", otherWorkBytes, "video/mp4", 4000, clock(), "user_upload",
  );

  type InspectCandidateView = {
    ref: { kind: string; artifactId?: string; revisionId?: string };
    visualSent: boolean;
    transcriptExposed: boolean;
    preliminaryFlags: string[];
    sampledFrames: Array<{ timeMs: number }>;
    dialogueEvidence: { status: string; segments?: Array<{ text: string; startMs: number; endMs: number }> };
  };
  type InspectJson = { candidates: InspectCandidateView[] };

  const loadMsgAttachedRefs = (messageId: string) => {
    const row = runtime.database.prepare("SELECT references_json FROM messages WHERE id = ?").get(messageId) as { references_json: string };
    const arts = (JSON.parse(row.references_json) as { artifacts?: Array<{ artifactId: string; revisionId: string }> }).artifacts ?? [];
    return arts.map(ref => {
      const rev = runtime.database.prepare("SELECT digest FROM artifact_revisions WHERE id = ?").get(ref.revisionId) as { digest: string };
      return { kind: "artifact_revision" as const, artifactId: ref.artifactId, revisionId: ref.revisionId, digest: rev.digest };
    });
  };

  const runPiInspectTurn = async (params: {
    text: string;
    librarySelections?: Array<{ kind: "library_asset"; ref: { kind: "artifact_revision"; artifactId: string; revisionId: string } }>;
    target?: { workId: string; artifactId: string; revisionId: string } | null;
    extraCandidates?: Array<Extract<InputRef, { kind: "artifact_revision" }>>;
    maxFramesPerCandidate?: number;
    alsoTryRender?: boolean;
  }) => {
    let capturedJson: InspectJson | null = null;
    let imageCount = 0;
    let renderRejected = false;
    let sentMessageId = "";
    runtime.host.faux!.setResponses([
      () => {
        const msgRow = runtime.database.prepare(
          "SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1",
        ).get(conv.id) as { id: string };
        sentMessageId = msgRow.id;
        const attached = loadMsgAttachedRefs(sentMessageId);
        return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
          workId: work.id,
          candidates: [...attached, ...(params.extraCandidates ?? [])],
          maxFramesPerCandidate: params.maxFramesPerCandidate ?? 1,
        }))]);
      },
      ctx => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        assert.equal(Boolean(res.isError), false, `inspect_shot_candidates 失败: ${res.content.map(b => (b.type === "text" ? b.text : "")).join("")}`);
        imageCount = res.content.filter(b => b.type === "image").length;
        capturedJson = JSON.parse((res.content.find(b => b.type === "text") as { text: string }).text) as InspectJson;
        if (params.alsoTryRender) {
          const attached = loadMsgAttachedRefs(sentMessageId);
          return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
            workId: work.id,
            title: "纯只看禁止渲染测试",
            scope: "拦截验证",
            purpose: "draft",
            inputSources: [attached[0]!],
            reviewInputs: [],
            operations: [{
              operationId: "watch-only-op",
              outputSlot: "final",
              inputs: [attached[0]!],
              parameters: {
                assembly: "mixed_concat", format: "mp4", width: 320, height: 180, fps: 24,
                segmentIds: ["s1"],
                segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
              },
              target: finalVideoTarget("纯只看禁止渲染测试"),
            }],
          }))]);
        }
        return fauxAssistantMessage("核验完成。");
      },
      ...(params.alsoTryRender ? [(ctx: TranscriptContext) => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        renderRejected = Boolean(res.isError);
        return fauxAssistantMessage("已遵守纯只看约束，未渲染。");
      }] : []),
    ]);
    const sent = await runtime.service.sendMessage(ownerId, conv.id, {
      ...msgInput(params.text),
      target: params.target ?? null,
      ...(params.librarySelections ? { librarySelections: params.librarySelections } : {}),
    });
    await waitIdle(runtime, conv.id);
    return {
      messageId: sent.receipt.messageId,
      attached: loadMsgAttachedRefs(sent.receipt.messageId),
      json: capturedJson! as InspectJson,
      imageCount,
      renderRejected,
    };
  };

  // 正例 1：真实 UI librarySelections 同条消息选入两条视频 + 明确授权核对这些素材对白 -> 精准识别旧稿 vs 现行脚本，同时历史库未附带修订仍严格拦住
  const posRes = await runPiInspectTurn({
    text: "请看画面并核对选入的这些素材对白是否符合最新脚本，找出旧台词镜头",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldFreshLib.artifactId, revisionId: oldFreshLib.revisionId } },
    ],
    extraCandidates: [histLibClip.ref],
  });
  const [posStale, posFresh, posHist] = posRes.json.candidates;
  assert.equal(posStale!.visualSent, true, "选入视频应允许看帧");
  assert.equal(posStale!.transcriptExposed, true, "同条消息明确授权核对这些素材对白时，选入旧稿视频应允许核对对白");
  assert.equal(posStale!.dialogueEvidence.status, "stale_script_match", "必须识别选入旧稿视频为 stale_script_match");
  assert.ok(posStale!.preliminaryFlags.includes("stale_script_dialogue"), "必须标记 stale_script_dialogue");
  assert.equal(posFresh!.visualSent, true);
  assert.equal(posFresh!.transcriptExposed, true, "同条消息选入新稿视频应允许核对对白");
  assert.equal(posFresh!.dialogueEvidence.status, "verified_match", "必须识别选入新稿视频匹配最新脚本");
  assert.equal(posHist!.visualSent, false, "历史库未附带在当前消息的 library_import 绝不可借本次选材扩权看帧");
  assert.equal(posHist!.transcriptExposed, false, "历史库未附带在当前消息的 library_import 绝不可借本次选材扩权读对白");
  assert.equal(posHist!.dialogueEvidence.status, "not_authorized");

  // 反例 2a（原口语“只看选入的这些素材画面，先别剪辑”）：仅对本次精确附件允许看帧，绝不泛化到其他原片/历史库，且零对白暴露、禁止渲染
  const watchOnlyRes = await runPiInspectTurn({
    text: "只看选入的这些素材画面，先别剪辑",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [otherRawClip.ref, histLibClip.ref],
    alsoTryRender: true,
  });
  assert.equal(watchOnlyRes.json.candidates[0]!.visualSent, true, "“只看选入的这些素材画面”应允许查看本次精确附件画面");
  assert.equal(watchOnlyRes.json.candidates[0]!.transcriptExposed, false, "“只看选入的这些素材画面”绝不可暴露转写");
  assert.equal(watchOnlyRes.json.candidates[0]!.dialogueEvidence.status, "not_authorized");
  assert.equal(watchOnlyRes.json.candidates[1]!.visualSent, false, "口语“只看”绝不可泛化到同作品其他非本次附件原片");
  assert.equal(watchOnlyRes.json.candidates[2]!.visualSent, false, "口语“只看”绝不可泛化到历史库素材");
  assert.equal(watchOnlyRes.renderRejected, true, "纯只看/先别剪辑必须拦截渲染");

  // 反例 2b（保留“只查看选入的这些素材画面，先别剪辑”口语回归）
  const watchOnlyViewRes = await runPiInspectTurn({
    text: "只查看选入的这些素材画面，先别剪辑",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    alsoTryRender: true,
  });
  assert.equal(watchOnlyViewRes.json.candidates[0]!.visualSent, true, "“只查看选入的这些素材画面”允许看选入素材画面");
  assert.equal(watchOnlyViewRes.json.candidates[0]!.transcriptExposed, false, "无对白授权/纯只看画面绝不可暴露转写");
  assert.equal(watchOnlyViewRes.json.candidates[0]!.dialogueEvidence.status, "not_authorized");
  assert.equal(watchOnlyViewRes.renderRejected, true, "“只查看...先别剪辑”必须拦截渲染");

  // 反例 2c（纯“只看画面”不带附件同句绝不泛化授权；否定“不要外发，只看选入...”严拦；时间约束“只看选入...第 1-2 秒画面”严格守界）
  const bareOnlyLookRes = await runPiInspectTurn({
    text: "只看画面，先别剪辑",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
  });
  assert.equal(bareOnlyLookRes.json.candidates[0]!.visualSent, false, "纯“只看画面”（无附件同句精确指代）绝不可泛化授权");
  assert.equal(bareOnlyLookRes.json.candidates[0]!.transcriptExposed, false);

  const negatedOnlyLookRes = await runPiInspectTurn({
    text: "不要外发，只看选入的这些素材画面",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
  });
  assert.equal(negatedOnlyLookRes.imageCount, 0, "否定/禁外发约束与“只看选入...”同现时严禁外发帧");
  assert.equal(negatedOnlyLookRes.json.candidates[0]!.visualSent, false);
  assert.equal(negatedOnlyLookRes.json.candidates[0]!.transcriptExposed, false);

  // 时间约束与边界一致性回归：
  // 1) “只查看选入的这些素材第 1-2 秒画面，先别剪辑”（无 target）必须合法在 1-2s 内抽帧且不放开同作其他原片、不转写不渲染；
  // 2) 单字“只看”带任何时间表达（无论 7 字距还是 12 字距，含 boundTargetArtifactId）一律保守拒绝，杜绝 10 字窗口分裂；
  // 3) 绑定主片 target.artifactId 时，附件自身区间/单点门禁必须严格生效；仅当时间词只修饰主片且存在独立无时码附件分句时才豁免主片时码；
  // 4) “只核对选入的这些素材的对白，不要看画面，先别剪辑”与“查看选入的这些素材画面，先别剪辑”绝不横向放开同作品其他非 library_import 原片。
  const onlyViewRangeRes = await runPiInspectTurn({
    text: "只查看选入的这些素材第 1-2 秒画面，先别剪辑",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [otherRawClip.ref, histLibClip.ref],
    maxFramesPerCandidate: 3,
    alsoTryRender: true,
  });
  assert.equal(onlyViewRangeRes.json.candidates[0]!.visualSent, true, "“只查看选入的这些素材第 1-2 秒画面”必须合法抽帧，不可因名词归一误撞受限回归");
  assert.ok(onlyViewRangeRes.json.candidates[0]!.sampledFrames.length > 0);
  assert.ok(
    onlyViewRangeRes.json.candidates[0]!.sampledFrames.every(f => f.timeMs >= 1000 && f.timeMs <= 2000),
    "“只查看选入...第 1-2 秒”所抽帧必须全部落在 1-2s 内",
  );
  assert.equal(onlyViewRangeRes.json.candidates[0]!.transcriptExposed, false);
  assert.equal(onlyViewRangeRes.json.candidates[1]!.visualSent, false, "“只查看选入...”绝不可横向放开同作品其他原片画面");
  assert.equal(onlyViewRangeRes.json.candidates[2]!.visualSent, false, "“只查看选入...”绝不可放开历史库");
  assert.equal(onlyViewRangeRes.renderRejected, true, "“先别剪辑”仍拦截渲染");

  for (const singleCharTimed of [
    "只看选入的这些素材第 1-2 秒画面，先别剪辑",
    "只看选入的这些素材的人物画面第 1-2 秒，先别剪辑",
  ]) {
    const res = await runPiInspectTurn({
      text: singleCharTimed,
      target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
      librarySelections: [
        { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
      ],
      extraCandidates: [mainClip.ref, otherRawClip.ref],
    });
    assert.equal(res.json.candidates[0]!.visualSent, false, `单字“只看”含时间表达（${singleCharTimed}）必须统一保守拒绝，杜绝字距分裂`);
    assert.equal(res.json.candidates[0]!.sampledFrames.length, 0);
    assert.equal(res.json.candidates[0]!.transcriptExposed, false);
  }

  // 主片绑定 target.artifactId 存在时，选入附件自身区间/单点门禁仍严格生效，不外发全片帧
  const boundTargetPickerRangeRes = await runPiInspectTurn({
    text: "查看选入的这些素材第 1-2 秒画面，先别剪辑",
    target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [mainClip.ref, otherRawClip.ref],
    maxFramesPerCandidate: 3,
    alsoTryRender: true,
  });
  assert.equal(boundTargetPickerRangeRes.json.candidates[0]!.visualSent, true, "带主片绑定时“查看选入...第 1-2 秒画面”应放行区间帧");
  assert.ok(boundTargetPickerRangeRes.json.candidates[0]!.sampledFrames.length > 0);
  assert.ok(
    boundTargetPickerRangeRes.json.candidates[0]!.sampledFrames.every(f => f.timeMs >= 1000 && f.timeMs <= 2000),
    "带主片绑定时选入附件仍须严格裁剪在 1-2s 内，严禁外发全片帧",
  );
  assert.equal(boundTargetPickerRangeRes.json.candidates[1]!.visualSent, false, "仅查看选入附件时不放开主片抽帧");
  assert.equal(boundTargetPickerRangeRes.json.candidates[2]!.visualSent, false, "仅查看选入附件时不放开同作其他原片抽帧");
  assert.equal(boundTargetPickerRangeRes.renderRejected, true);

  const boundTargetPickerPointRes = await runPiInspectTurn({
    text: "请查看选入的这些素材第 1 秒画面，先别剪辑",
    target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [mainClip.ref],
    maxFramesPerCandidate: 3,
  });
  assert.equal(boundTargetPickerPointRes.json.candidates[0]!.visualSent, true);
  assert.deepEqual(
    boundTargetPickerPointRes.json.candidates[0]!.sampledFrames.map(f => f.timeMs),
    [1000],
    "带主片绑定时单点“请查看选入...第 1 秒画面”必须仅抽 [1000] 单帧，严禁退化全片抽帧",
  );
  assert.equal(boundTargetPickerPointRes.json.candidates[1]!.visualSent, false);

  // 时间词仅修饰主片分句、独立无时码分句授权选入附件时（两种原文均测：含原失败文本“看主片...”与“请看主片...”）：主片受限于 2-4s，选入附件豁免主片时码，其他原片仍拦截
  for (const comboText of [
    "看主片第 2-4 秒画面，同时看看选入的这些素材画面",
    "请看主片第 2-4 秒画面，同时看看选入的这些素材画面",
  ]) {
    const separateMainAndPickerTimeRes = await runPiInspectTurn({
      text: comboText,
      target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
      librarySelections: [
        { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
      ],
      extraCandidates: [mainClip.ref, otherRawClip.ref],
      maxFramesPerCandidate: 3,
    });
    assert.equal(separateMainAndPickerTimeRes.json.candidates[0]!.visualSent, true, `「${comboText}」应允许选入附件看帧`);
    assert.ok(
      separateMainAndPickerTimeRes.json.candidates[0]!.sampledFrames.some(f => f.timeMs < 2000),
      `「${comboText}」独立无时码附件分句应豁免主片 2-4s 时码限制`,
    );
    assert.equal(separateMainAndPickerTimeRes.json.candidates[1]!.visualSent, true, `「${comboText}」应允许主片按自身区间看帧`);
    assert.ok(
      separateMainAndPickerTimeRes.json.candidates[1]!.sampledFrames.every(f => f.timeMs >= 2000 && f.timeMs <= 4000),
      `「${comboText}」主片分句须严格守住 2-4s 区间`,
    );
    assert.equal(separateMainAndPickerTimeRes.json.candidates[2]!.visualSent, false, `「${comboText}」未点名同作其他原片仍必须拦截`);
  }

  // 反例：只授权查看主片画面（无时码、带主片绑定）绝不反过来放开同条消息附带的选入附件或其他原片
  const mainVisualOnlyRes = await runPiInspectTurn({
    text: "请查看主片画面",
    target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [mainClip.ref, otherRawClip.ref],
    maxFramesPerCandidate: 3,
  });
  assert.equal(mainVisualOnlyRes.json.candidates[0]!.visualSent, false, "只授权查看主片画面绝不可反过来放开选入附件画面");
  assert.equal(mainVisualOnlyRes.json.candidates[1]!.visualSent, true, "主片本身按授权看帧");
  assert.equal(mainVisualOnlyRes.json.candidates[2]!.visualSent, false, "只授权主片画面时同作其他原片必须拦截");

  // 反例：主片分句带否定（不要看主片...）时全句受限，主片与附件均不放行
  const negatedMainVisualRes = await runPiInspectTurn({
    text: "不要看主片第 2-4 秒画面，同时看看选入的这些素材画面",
    target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [mainClip.ref, otherRawClip.ref],
    maxFramesPerCandidate: 3,
  });
  assert.equal(negatedMainVisualRes.json.candidates[0]!.visualSent, false);
  assert.equal(negatedMainVisualRes.json.candidates[1]!.visualSent, false);
  assert.equal(negatedMainVisualRes.json.candidates[2]!.visualSent, false);

  // 仅授权选入附件的对白或画面时，严禁横向放开同作品其他非 library_import 原片（含无 target、无时码场景）
  const pickerOnlyTranscriptRes = await runPiInspectTurn({
    text: "只核对选入的这些素材的对白，不要看画面，先别剪辑",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [otherRawClip.ref, histLibClip.ref],
    alsoTryRender: true,
  });
  assert.equal(pickerOnlyTranscriptRes.json.candidates[0]!.visualSent, false, "不要看画面时选入附件零外发帧");
  assert.equal(pickerOnlyTranscriptRes.json.candidates[0]!.transcriptExposed, true, "选入附件获明确对白授权");
  assert.equal(pickerOnlyTranscriptRes.json.candidates[0]!.dialogueEvidence.status, "stale_script_match");
  assert.equal(pickerOnlyTranscriptRes.json.candidates[1]!.visualSent, false);
  assert.equal(pickerOnlyTranscriptRes.json.candidates[1]!.transcriptExposed, false, "“只核对选入的这些素材的对白”绝不可横向暴露同作品其他非 library_import 原片对白");
  assert.equal(pickerOnlyTranscriptRes.json.candidates[1]!.dialogueEvidence.status, "not_authorized");
  assert.equal(pickerOnlyTranscriptRes.json.candidates[2]!.transcriptExposed, false, "历史库保持拦截");
  assert.equal(pickerOnlyTranscriptRes.renderRejected, true);

  const pickerOnlyVisualRes = await runPiInspectTurn({
    text: "查看选入的这些素材画面，先别剪辑",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [otherRawClip.ref, histLibClip.ref],
  });
  assert.equal(pickerOnlyVisualRes.json.candidates[0]!.visualSent, true);
  assert.equal(pickerOnlyVisualRes.json.candidates[0]!.transcriptExposed, false);
  assert.equal(pickerOnlyVisualRes.json.candidates[1]!.visualSent, false, "“查看选入的这些素材画面”绝不可横向放开同作品其他原片抽帧");
  assert.equal(pickerOnlyVisualRes.json.candidates[2]!.visualSent, false);

  // 反例 3（主片限制，绝不因主片转写批量放开选入附件或其他候选）：绑定主片并只说“帮我核对主片台词”
  const mainOnlyRes = await runPiInspectTurn({
    text: "帮我核对主片台词是否符合最新脚本",
    target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [mainClip.ref, otherRawClip.ref, histLibClip.ref],
  });
  const [moPicker, moMain, moOtherRaw, moHist] = mainOnlyRes.json.candidates;
  assert.equal(moMain!.transcriptExposed, true, "绑定的主片本身允许核对对白");
  assert.equal(moMain!.dialogueEvidence.status, "verified_match");
  assert.equal(moPicker!.transcriptExposed, false, "仅授权核对主片台词时，同条消息附带的选入附件绝不可被批量放开转写");
  assert.equal(moPicker!.dialogueEvidence.status, "not_authorized");
  assert.equal(moOtherRaw!.transcriptExposed, false, "主片转写授权绝不可批量放开同作品其他未点名原片转写");
  assert.equal(moOtherRaw!.dialogueEvidence.status, "not_authorized");
  assert.equal(moHist!.transcriptExposed, false, "历史库素材保持拦截");

  // 反例 4（分句耦合：看选入素材画面 + 仅核对主片台词 -> 选入素材只看画面不放行转写）
  const splitIntentRes = await runPiInspectTurn({
    text: "看看选入素材画面，顺便核对主片台词",
    target: { workId: work.id, artifactId: mainClip.artifactId, revisionId: mainClip.revisionId },
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
    extraCandidates: [mainClip.ref],
  });
  assert.equal(splitIntentRes.json.candidates[0]!.visualSent, true, "选入素材获画面授权");
  assert.equal(splitIntentRes.json.candidates[0]!.transcriptExposed, false, "对白授权仅指向主片，选入素材绝不可串权读对白");
  assert.equal(splitIntentRes.json.candidates[1]!.transcriptExposed, true, "主片按授权核对台词");

  // 边界 5（仅指定时段 + 单点时刻拦截）：指定 0-1s 仅暴露区间内词，绝不泄露 2.2-3.5s 区间外文本；单点时刻“第 2 秒”严拦
  const scopedRangeRes = await runPiInspectTurn({
    text: "核对选入素材第 0-1 秒的对白是否匹配新脚本",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
  });
  const scopedCand = scopedRangeRes.json.candidates[0]!;
  assert.equal(scopedCand.transcriptExposed, true, "明确指定时段核对选入素材对白应放行该时段");
  const scopedJoined = (scopedCand.dialogueEvidence.segments ?? []).map(s => s.text).join("");
  assert.ok(scopedJoined.includes("传统红砖展厅"), "应覆盖 0-1s 授权时段内对白");
  assert.equal(scopedJoined.includes("越界密词九八七"), false, "仅指定时段 0-1s 绝不可泄露 2.9s 区间外对白");

  const pointOnlyRes = await runPiInspectTurn({
    text: "只核对选入素材第 2 秒的对白",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
  });
  assert.equal(pointOnlyRes.json.candidates[0]!.transcriptExposed, false, "单点时刻限制下禁止暴露转写");

  // 反例 6（禁外发）：留在本地不要外发画面和转写 -> 零图零转写
  const noOutRes = await runPiInspectTurn({
    text: "不要外发画面和转写，留在本地核对选入的这些素材对白",
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldStaleLib.artifactId, revisionId: oldStaleLib.revisionId } },
    ],
  });
  assert.equal(noOutRes.imageCount, 0, "禁外发不得返回任何图片帧");
  assert.equal(noOutRes.json.candidates[0]!.visualSent, false);
  assert.equal(noOutRes.json.candidates[0]!.transcriptExposed, false);

  // 反例 7 + 正例 8（未授权 ASR 零调用保护 + 非目标跨作品拦截 + 精确授权仅触发目标附件 ASR）：使用真实 librarySelections 落库消息配合 transcribe spy
  const asrCalls: string[] = [];
  const transcribeSpy = async (file: string) => {
    asrCalls.push(file);
    const words = [
      { text: "欢迎来到", offsetMs: 100, durationMs: 300 },
      { text: "传统红砖展厅", offsetMs: 500, durationMs: 500 },
      { text: "限时九百九十九元", offsetMs: 1200, durationMs: 700 },
    ];
    return {
      words,
      starts: words.map(w => w.offsetMs),
      ends: words.map(w => w.offsetMs + w.durationMs),
    };
  };
  const toolsWithSpy = new BusinessTools(
    runtime.database,
    clock,
    () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() }),
    undefined,
    runtime.production!.blobs,
    undefined,
    runtime.production,
    undefined,
    false,
    undefined,
    undefined,
    transcribeSpy,
  );
  const openSpyTurn = (params: {
    text: string;
    attachedRefs?: Array<{ artifactId: string; revisionId: string }>;
    hasPickerSelections?: boolean;
    target?: { workId: string; artifactId: string; revisionId: string } | null;
  }) => {
    const now = clock();
    const msgId = newAgentId("msg");
    const reqId = newAgentId("req");
    insertMessage(runtime.database, now, {
      id: msgId, ownerId, conversationId: conv.id, requestId: reqId, role: "user", kind: "chat", state: "completed",
      text: params.text, target: params.target ?? null,
      references: params.attachedRefs?.length ? { ...emptyReferences(), artifacts: params.attachedRefs } : emptyReferences(),
      uploads: [], createdSeq: nextSeq(runtime.database, "messages", conv.id),
    });
    if (params.hasPickerSelections) {
      runtime.database.prepare("UPDATE messages SET library_selections_json = ? WHERE id = ?")
        .run(JSON.stringify([{ kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldAsrProbeLib.artifactId, revisionId: oldAsrProbeLib.revisionId } }]), msgId);
    }
    insertQueuedRequest(runtime.database, now, {
      id: reqId, ownerId, conversationId: conv.id, commandId: cmd(), messageId: msgId,
      text: params.text, target: params.target ?? null, skillId: null, modelId: null,
      queueSeq: nextQueueSeq(runtime.database, conv.id),
    });
    runtime.database.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(reqId);
    return {
      actorId: ownerId,
      conversationId: conv.id,
      requestId: reqId,
      executionEpoch: 1,
      target: params.target ?? { workId: work.id },
      actionSourceMessageId: msgId,
      toolCallId: newAgentId("tc"),
    } as unknown as RequestContext;
  };

  // 先经真实 sendMessage(librarySelections) 拿到物化的无内嵌词界 probe 修订
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("已收到选入视频。")]);
  const probeSent = await runtime.service.sendMessage(ownerId, conv.id, {
    ...msgInput("先把选入视频留在本会话备用"),
    librarySelections: [
      { kind: "library_asset", ref: { kind: "artifact_revision", artifactId: oldAsrProbeLib.artifactId, revisionId: oldAsrProbeLib.revisionId } },
    ],
  });
  await waitIdle(runtime, conv.id);
  const probePickerRef = loadMsgAttachedRefs(probeSent.receipt.messageId)[0]!;

  // 7a) 无对白授权（“只看选入的这些素材画面”与“只查看选入的这些素材画面”均允许看本次附件帧，但未授权 ASR 调用次数必须为 0）
  for (const onlyVisualText of ["只看选入的这些素材画面", "只查看选入的这些素材画面"]) {
    const unauthVisualCtx = openSpyTurn({
      text: onlyVisualText,
      attachedRefs: [{ artifactId: probePickerRef.artifactId, revisionId: probePickerRef.revisionId }],
      hasPickerSelections: true,
    });
    const unauthVisualOut = await toolsWithSpy.inspectShotCandidates(unauthVisualCtx, {
      workId: work.id,
      candidates: [probePickerRef],
      maxFramesPerCandidate: 1,
    });
    assert.equal(asrCalls.length, 0, `无对白授权（${onlyVisualText}）时严禁触发 ASR`);
    assert.equal(unauthVisualOut.result.candidates[0]!.visualSent, true, `${onlyVisualText} 应允许查看本次精确附件画面`);
    assert.equal(unauthVisualOut.result.candidates[0]!.transcriptExposed, false);
  }

  // 7b) 后续轮次未附带 librarySelections（历史库）-> 即使说核对这些素材对白也不得触发 ASR
  const historyCtx = openSpyTurn({
    text: "允许核对这些素材对白",
    hasPickerSelections: false,
  });
  const historyOut = await toolsWithSpy.inspectShotCandidates(historyCtx, {
    workId: work.id,
    candidates: [probePickerRef],
    maxFramesPerCandidate: 1,
  });
  assert.equal(asrCalls.length, 0, "未在当前消息 librarySelections 附带的历史库素材严禁触发 ASR");
  assert.equal(historyOut.result.candidates[0]!.transcriptExposed, false);

  // 7c) 非目标跨作品素材 -> 硬拒绝且 0 ASR 调用
  const authAsrCtx = openSpyTurn({
    text: "允许核对这些选入素材的对白是否匹配新脚本",
    attachedRefs: [{ artifactId: probePickerRef.artifactId, revisionId: probePickerRef.revisionId }],
    hasPickerSelections: true,
  });
  await assert.rejects(
    () => toolsWithSpy.inspectShotCandidates(authAsrCtx, {
      workId: work.id,
      candidates: [otherWorkClip.ref],
      maxFramesPerCandidate: 1,
    }),
    (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    "非目标跨作品素材必须拒绝",
  );
  assert.equal(asrCalls.length, 0, "跨作品被拒时不得触发 ASR");

  // 7d) 同条消息精确附带 + 明确授权核对这些素材对白 -> 仅对本附件触发 1 次 ASR 并识别旧稿，同批次未附带的历史库仍 0 ASR
  const authAsrOut = await toolsWithSpy.inspectShotCandidates(authAsrCtx, {
    workId: work.id,
    candidates: [probePickerRef, histLibClip.ref],
    maxFramesPerCandidate: 1,
  });
  assert.equal(asrCalls.length, 1, "精确授权时仅应对本条消息附带的选入视频触发 1 次 ASR");
  assert.equal(authAsrOut.result.candidates[0]!.transcriptExposed, true);
  assert.equal(authAsrOut.result.candidates[0]!.dialogueEvidence.status, "stale_script_match", "ASR 核对结果应准确判出旧稿台词");
  assert.equal(authAsrOut.result.candidates[1]!.transcriptExposed, false, "同批次历史库未附带素材不得被捎带放开转写");
});
