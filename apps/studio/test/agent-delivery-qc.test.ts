import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import {
  CONTINUATION_ACTIVE_TOOLS,
  QC_CONTINUATION_ACTIVE_TOOLS,
  assertContinuationToolAllowed,
  enqueueDeliveryQcOnRunTerminal,
  findDeliveryQcContinuationForRun,
  finishContinuationTurn,
  getContinuationForProposal,
  getContinuationForRun,
  reconcileDirectorContinuations,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
  type FlowCreateTaskRequest,
  type FlowQuoteRequest,
} from "../src/server/agent/flow-browser-media.js";
import { inspectFinalCut, mergeDeliveryQcIntoReceipt, parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { attemptOutput, attemptsFor, operationsFor, runRow } from "../src/server/agent/production-store.js";
import {
  computeDeliveryQcDefectSignature,
  extractCanonicalNumbers,
  inspectDecodedFinalCut,
  resolveDeliveryQcConstraints,
  validateQcPatchRequest,
  type DeliveryQcReport,
} from "../src/server/agent/qc/delivery-qc.js";
import { inspectAuthorizedQcArtifactAndRecord } from "../src/server/agent/qc/frame-inspection.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
const flowModel = flowVideoBinding(flowProfile, "test-flow-qc");
const ownerId = "local-owner";

let seq = 0;
const cmd = () => `cmd-qc-${++seq}`;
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

/** 构造可控多镜 Flow mock：指定镜索引或 prompt 关键词可注入黑屏损坏片段，用于端到端真实解码回看与局部修复复校。 */
function createQcMockFlowClient(
  workDir: string,
  options: { corruptedPrompts?: RegExp[]; corruptedCreateIndices?: number[] } = {},
) {
  const quotes: FlowQuoteRequest[] = [];
  const creates: FlowCreateTaskRequest[] = [];
  const downloads: string[] = [];

  const client: FlowBrowserClient = {
    async quote(req) {
      const n = quotes.push(req);
      return {
        channel: req.channel,
        quoteId: `qc-quote-${n}`,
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
      downloads.push(attemptId);
      const createIdx = creates.findIndex(r => r.attemptId === attemptId);
      const req = createIdx >= 0 ? creates[createIdx] : undefined;
      const prompt = req?.prompt ?? "";
      const isCorrupted = (options.corruptedPrompts ?? []).some(re => re.test(prompt))
        || (options.corruptedCreateIndices ?? []).includes(createIdx);
      const finalFile = path.join(workDir, `${attemptId}-${downloads.length}.mp4`);
      // 使用 testsrc2 产生真实动态纹理 15 秒 720p 原片（满足 Flow 720p 16:9 15s 规格）；不同镜施加色相差异以保证真实像素与摘要不同，坏镜在 1.0–2.8s 注入连续黑屏损坏。
      const hueShift = `hue=h=${Math.max(0, createIdx) * 75}`;
      const vf = isCorrupted
        ? `${hueShift},drawbox=color=black:t=fill:enable='between(t,1.0,2.8)'`
        : hueShift;
      await exec("ffmpeg", [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=15",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=15",
        "-vf", vf,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart",
        finalFile,
      ]);
      const bytes = await readFile(finalFile);
      return {
        finalFile,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentType: "video/mp4",
        sizeBytes: bytes.length,
      };
    },
  };
  return { client, quotes, creates };
}

async function openQcRuntime(
  dataDir: string,
  client: FlowBrowserClient,
  clock: () => string,
  fauxResponses?: FauxResponseStep[],
): Promise<AgentRuntime> {
  const workRoot = path.join(dataDir, "worker");
  const catalog = () => ({
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    "render:mixed_concat": mixedRenderCatalogEntry(),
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
        configurationRevisionId: "qc-test",
      },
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
    onHostReady: host => {
      if (fauxResponses && host.faux) host.faux.setResponses(fauxResponses);
    },
  });
}

// —— 1. 故意损坏画面（绿屏/黑闪）、闪尾、跳剪、字幕/字卡数字错误、音乐削波与压人声、原声保护违背 + 未核项诚实披露 ——

test("真实解码回看精准定位损坏绿屏、黑闪、闪尾、跳剪、字幕与字卡数字不一致、音乐削波/压人声及原声丢失，并诚实披露未核范围", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-decode-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // 合成真实损坏成片：0-1.5s 正常动态，1.5-2.5s 故意注入纯绿异常损坏帧，3.6-4.0s 故意注入黑屏闪尾，音频削波失真
  const damagedFile = path.join(dir, "damaged.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=4",
    "-f", "lavfi", "-i", "aevalsrc=clip(4.0*sin(2*PI*440*t)\\,-1\\,1)|clip(4.0*sin(2*PI*440*t)\\,-1\\,1):s=48000:d=4",
    "-vf", "drawbox=color=#00ff00:t=fill:enable='between(t,1.5,2.5)',drawbox=color=black:t=fill:enable='between(t,3.6,4.0)'",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    damagedFile,
  ]);
  const facts = await probeVideoFile(damagedFile);

  // 中文/阿拉伯数字归一化核验
  const nums = extractCanonicalNumbers("二零二六年增长百分之三十五，累计达到 350万 元");
  assert.ok(nums.some(n => n.canonical === "2026年"));
  assert.ok(nums.some(n => n.canonical === "35%"));
  assert.ok(nums.some(n => n.numericValue === 3_500_000));

  // inspectFinalCut 同步支持字幕原稿数字一致性校验
  const techReport = await inspectFinalCut(damagedFile, {
    width: 640,
    height: 360,
    fps: 24,
    expectedDurationMs: 4000,
    expectAudio: true,
    expectAudibleAudio: true,
    subtitles: {
      mode: "burn_in",
      style: "clean_bottom",
      cues: [{ id: "cue-1", startMs: 200, endMs: 1800, text: "2025年实现53%增长" }],
      referenceText: "2026年实现35%增长",
    },
  });
  assert.ok(techReport.warnings.some(w => w.code === "SUBTITLE_NUMBER_MISMATCH"), "inspectFinalCut 必须标出字幕数字与原稿不一致");

  const report = await inspectDecodedFinalCut({
    filePath: damagedFile,
    runId: "run-damaged",
    facts,
    blackIntervals: techReport.blackIntervals,
    silenceIntervals: techReport.silenceIntervals,
    allSilent: techReport.allSilent,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1", kind: "video", timelineStartMs: 0, timelineEndMs: 1500, durationMs: 1500, inputSlot: 0, sourceStartMs: 0, originalGain: 1, sourceHasAudio: true },
      // 同源非连续跳剪 + 故意消原声（违反保原声）
      { shotIndex: 2, segmentId: "seg-2", kind: "video", timelineStartMs: 1500, timelineEndMs: 3600, durationMs: 2100, inputSlot: 0, sourceStartMs: 4500, originalGain: 0, sourceHasAudio: true },
      // 400ms 短尾闪帧
      { shotIndex: 3, segmentId: "seg-3", kind: "video", timelineStartMs: 3600, timelineEndMs: 4000, durationMs: 400, inputSlot: 1, sourceStartMs: 0, originalGain: 1, sourceHasAudio: true },
    ],
    subtitles: {
      mode: "burn_in",
      approvedOrManual: false,
      cues: [
        { id: "cue-1", startMs: 200, endMs: 1600, text: "2025年营收达到53%" },
        { id: "cue-2", startMs: 1700, endMs: 2400, text: "[TODO] 占位字幕" },
      ],
    },
    dataCards: [
      { id: "card-1", startMs: 500, endMs: 1800, label: "年增长", value: "99", unit: "%" },
    ],
    music: { gain: 0.9, duckingDb: 0 },
    narration: { timelineStartMs: 0, gain: 1, durationMs: 3500 },
    expectedTexts: [{ kind: "dub_text", text: "2026年营收达到35%" }],
    constraints: {
      visualFramesAllowed: false,
      transcriptAllowed: false,
      outboundRestricted: true,
      explicitVisualReviewRequested: true,
      ambiguousVisualTime: false,
      allowedFrameTimesMs: [],
      allowedFrameRangesMs: [],
      forbidsLocalCheck: false,
      watchOnly: false,
      confirmFirst: false,
      preserveOriginalAudio: true,
      lockedShotIndices: [],
      lockedRangesMs: [],
      lockedSegmentIds: [],
      reason: "用户要求仅本地处理",
    },
  });

  const codes = new Set(report.defects.map(d => d.code));
  assert.ok(codes.has("corrupted_frame"), "必须检出 1.5–2.5s 故意注入的纯绿损坏画面");
  assert.ok(codes.has("flash_tail"), "必须检出片尾黑闪/短尾闪帧");
  assert.ok(codes.has("jump_cut"), "必须检出同源非连续跳剪");
  assert.ok(codes.has("original_audio_muted"), "必须检出违反保原声的静音段");
  assert.ok(codes.has("music_clipping"), "必须检出音频数字削波");
  assert.ok(codes.has("music_drowning_voice"), "必须检出高增益未避让配乐盖人声风险");
  assert.ok(codes.has("subtitle_number_mismatch"), "必须检出字幕数字与旁白不一致");
  assert.ok(codes.has("subtitle_text_defect"), "必须检出字幕占位/乱码文本");
  assert.ok(codes.has("data_card_number_mismatch"), "必须检出数据字卡数字不一致");

  // 损坏帧定位时段精确落在 1.5–2.5s（第 2 镜）
  const corrupted = report.defects.find(d => d.code === "corrupted_frame")!;
  assert.equal(corrupted.shotIndex, 2);
  assert.ok(corrupted.startMs >= 1200 && corrupted.endMs <= 2800);

  // 未获外发授权时必须如实披露未核项且不得宣称全面通过
  assert.equal(report.verificationBoundary.framesSentToModel, false);
  assert.equal(report.verificationBoundary.canClaimFullyVerified, false);
  assert.ok(report.unverifiedChecks.some(u => u.item === "subject_identity"));
  assert.ok(report.unverifiedChecks.some(u => u.item === "lip_sync_visual"));
  assert.ok(report.unverifiedChecks.some(u => u.item === "audio_phoneme_audit"));
  assert.ok(report.defectSignature.length > 0);
});

// —— 2. 端到端完整真实链路：Pi → Flow 提案确认 → 自动混剪损坏 v1 → 解码定位 → 有权抽帧复查并登记 inspectedTimesMs → 仅局改问题段出 v2 保留 v1 → 真实复校通过并交付（零重复扣费） ——

test("端到端真实链路：损坏初剪自动唤醒 Pi 有权抽帧、拒绝无关素材与付费重试、仅局改问题段保留 v1 出 v2 并复校通过后交付", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-e2e-"));
  const mock = createQcMockFlowClient(dir, { corruptedCreateIndices: [1] });
  let nowMs = Date.parse("2026-12-20T09:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openQcRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "端到端交付前QC" }).conversation;

  // 在另一无关作品内预先写入无关产物，验证交付前 QC 严格拒绝读取或混入无关素材
  let unrelatedWorkId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "无关作品B" })]),
    ctx => {
      unrelatedWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage("无关作品已建。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("建个无关作品B备忘"));
  await waitIdle(runtime, conv.id);
  const unrelatedArtifactId = "art-unrelated-b";
  const unrelatedRevisionId = "rev-unrelated-b";
  const uTs = clock();
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,99,?,?)",
  ).run(unrelatedArtifactId, conv.id, ownerId, "无关文稿", "analysis", unrelatedWorkId, unrelatedRevisionId, uTs, uTs);
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,NULL,'tool_auxiliary','d-unrel',?,NULL,?)",
  ).run(unrelatedRevisionId, unrelatedArtifactId, JSON.stringify({ format: "markdown", text: "无关内容" }), uTs);

  // 1) 主作品明确委托完整成片并明确授权交付前看画面核查修复
  let workId = "";
  let normalContTools: string[] = [];
  let qcTurnTools: string[] = [];
  const rejectedErrors: string[] = [];
  let v1RunId = "";
  let v1ArtifactId = "";
  let v1RevisionId = "";
  let cleanReplacementRev: { artifactId: string; revisionId: string } | null = null;
  let v1FrameBlockCount = 0;
  let v2FrameBlockCount = 0;

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "交付前QC主片" })]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workId = works.find(w => w.title === "交付前QC主片")!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "三镜原片批次",
          purpose: "draft",
          scope: "三镜原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "三镜原片批次。\n镜头1：第一镜正常街道镜头。\n镜头2：第二镜损坏测试镜。\n镜头3：第三镜干净备选替换镜。" }],
            parameters: { durationSeconds: 36, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("三镜原片提案已准备好。"),
  ]);

  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput("全权委托你用 Flow 做完整成片，出好后自动本地剪成成片，交付前帮我看画面核对有没有坏帧或错人，只改问题段复查后再交付"),
  );
  await waitIdle(runtime, conv.id);

  const proposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  assert.equal(proposal.autoEdit, "planned");
  const triggerRun = runtime.service.acceptProposal(ownerId, proposal.id, {
    commandId: cmd(),
    proposalDigest: proposal.digest,
  }).run;

  // 2) 配置第一轮普通续剪（只用原 6 工具：按选镜硬门禁先经 read_artifact 实测取帧，再剪出含损坏第 2 镜的 v1）
  let shot1Out: { artifactId: string; revisionId: string } | null = null;
  let shot2Out: { artifactId: string; revisionId: string } | null = null;
  runtime.host.faux!.setResponses([
    ctx => {
      normalContTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name).sort();
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: triggerRun.id })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      shot1Out = runJson.outputRevisions[0]!;
      shot2Out = runJson.outputRevisions[1]!;
      cleanReplacementRev = runJson.outputRevisions[2]!;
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
    () => fauxAssistantMessage("初版成片已提交本地合成。"),
  ]);

  // 跑完三镜 Flow 生成（3×2 pollOnce）-> 触发普通续剪
  for (let i = 0; i < 6; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(normalContTools, [...CONTINUATION_ACTIVE_TOOLS].sort(), "普通续剪必须严格保持原 6 工具");
  const contAfterCut = getContinuationForRun(runtime.database, triggerRun.id)!;
  v1RunId = contAfterCut.delivery_run_id!;
  assert.ok(v1RunId, "初版成片本地渲染运行必须已登记");

  // 3) 配置交付前 QC 第一轮响应：验证开放 review_media、真实抽帧、拦截无关素材与重发付费、仅局改第 2 镜保留 v1 出 v2
  runtime.host.faux!.setResponses([
    ctx => {
      qcTurnTools = (getCurrentTools(ctx.messages) ?? []).map(t => t.name).sort();
      const state = parseFrameState(ctx)!;
      const ac = state.activeContinuation as { deliveryQc: { currentRunId: string; currentArtifactId: string; currentRevisionId: string; latestReport: DeliveryQcReport } };
      v1ArtifactId = ac.deliveryQc.currentArtifactId;
      v1RevisionId = ac.deliveryQc.currentRevisionId;
      assert.ok(ac.deliveryQc.latestReport.actionableDefects.some(d => d.code === "black_frame"), "v1 解码回看必须定位到黑帧缺陷");
      return fauxAssistantMessage([
        // 合法有权抽取当前待复校成片 v1 的真实帧
        fauxToolCall("read_artifact", { artifactId: v1ArtifactId, revisionId: v1RevisionId, frameTimesMs: [1000, 5800] }),
        // 故意尝试越权读取无关作品素材（必须被拒）
        fauxToolCall("read_artifact", { artifactId: unrelatedArtifactId, revisionId: unrelatedRevisionId }),
        // 故意尝试重复发起付费生成（必须被拒）
        fauxToolCall("prepare_production", asJsonArgs({ spec: { workId, title: "禁止重发" } })),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-3);
      v1FrameBlockCount = results[0]!.content.filter(b => b.type === "image").length;
      for (const errRes of results.slice(1)) {
        if (errRes.isError) {
          rejectedErrors.push(errRes.content.map(b => (b.type === "text" ? b.text : "")).join(""));
        }
      }
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: v1RunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        continuity: { editableTimeline: { available: true; shots: Array<{ shotIndex: number; segmentId: string }> } };
      };
      const shot2SegId = runJson.continuity.editableTimeline.shots.find(s => s.shotIndex === 2)!.segmentId;
      // 仅局改问题第 2 镜（替换为允许清单内干净的 shot3），不改正常第 1 镜，保留 v1
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "patch",
        runId: v1RunId,
        baseRevisionId: v1RevisionId,
        pictureReplacements: [{
          segmentId: shot2SegId,
          source: cleanReplacementRev!,
          sourceStartMs: 0,
        }],
      })]);
    },
    () => fauxAssistantMessage("已仅局部修复第 2 镜黑屏段，等待复校。"),
  ]);

  // 跑完 v1 本地渲染 -> 真实解码回看自动定位缺陷 -> 唤醒 Pi QC 回合 -> 提交 v2 局改
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(qcTurnTools, [...QC_CONTINUATION_ACTIVE_TOOLS].sort(), "交付前 QC 回合仅增开本机 review_media");
  assert.equal(v1FrameBlockCount, 2, "获授权交付前 QC 必须返回真实抽取的 2 张 JPEG 帧");
  assert.equal(rejectedErrors.length, 2, "越权读无关素材与重复付费生成必须双双硬拦截");
  assert.equal(mock.creates.length, 3, "全程不得触发任何额外付费生成");

  const contAfterPatch = getContinuationForRun(runtime.database, triggerRun.id)!;
  const v2RunId = contAfterPatch.delivery_run_id!;
  assert.notEqual(v2RunId, v1RunId, "局改必须推进到新运行 v2");
  const qcAfterPatch = (JSON.parse(contAfterPatch.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.deepEqual(qcAfterPatch.inspectedFrameTimesByRun?.[v1RunId], [1000, 5800], "仅按实际图片回执登记 v1 inspectedTimesMs");

  // 4) 配置 v2 最终复查响应：解码校验干净后唤醒 Pi 抽帧复查 v2 并正式交付
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)!.activeContinuation as { deliveryQc: { mode?: string; currentArtifactId: string; currentRevisionId: string } }).deliveryQc;
      assert.equal(ac.mode, "reverify_clean", "局改干净后获视觉授权须先复查帧再宣称合格");
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1000, 5800] }),
      ]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      v2FrameBlockCount = res.content.filter(b => b.type === "image").length;
      return fauxAssistantMessage("已复查修订 #2 真实帧，第 2 镜黑屏已修复且保留修订 #1；未听审音频与唇音，已按核查证据交付。");
    },
  ]);

  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.equal(v2FrameBlockCount, 2, "v2 最终复查必须基于真实抽取的 2 张帧");
  const finalCont = getContinuationForRun(runtime.database, triggerRun.id)!;
  const finalQc = (JSON.parse(finalCont.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(finalCont.state, "completed");
  assert.equal(finalQc.status, "verified_with_frames");
  assert.deepEqual(finalQc.inspectedFrameTimesByRun?.[v2RunId], [1000, 5800]);

  // 校验保留了 v1 与 v2 两版修订，且 v2 真实时长 8 秒无黑帧，无任何新增付费/提案/伪造确认
  const revisions = runtime.database.prepare(
    "SELECT id, revision_number FROM artifact_revisions WHERE artifact_id = ? ORDER BY revision_number ASC",
  ).all(v1ArtifactId) as Array<{ id: string; revision_number: number }>;
  assert.equal(revisions.length, 2, "必须完整保留 v1 并生成 v2");
  assert.deepEqual(revisions.map(r => r.revision_number), [1, 2]);
  assert.equal(mock.creates.length, 3, "全程零重复付费生成");
  assert.equal(runtime.database.prepare("SELECT COUNT(*) FROM proposals").pluck().get(), 1);
  assert.equal(runtime.database.prepare("SELECT COUNT(*) FROM work_review_confirmations").pluck().get(), 0);
});

// —— 3. 单一 helper 权限硬边界：普通续剪不放宽、禁外发零像素不登记、ambiguousTime/allowedTimesMs/allowedRangesMs 严拦、非当前确切成片拒绝 ——

test("inspectAuthorizedQcArtifactAndRecord 严格守卫普通续剪、禁外发、ambiguousTime、allowedTimesMs、allowedRangesMs 与非当前成片", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-frame-gate-"));
  const mock = createQcMockFlowClient(dir, { corruptedPrompts: [/坏镜/] });
  let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openQcRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const setupQcCase = async (userText: string, workTitle: string) => {
    const caseConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: workTitle }).conversation;
    let wId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title: workTitle })]),
      ctx => {
        wId = (parseFrameState(ctx)!.works as { id: string; title: string }[]).find(w => w.title === workTitle)!.id;
        return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: wId, title: `${workTitle}提案`, purpose: "draft", scope: "坏镜",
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
      () => fauxAssistantMessage("提案已备好。"),
    ]);
    await runtime.service.sendMessage(ownerId, caseConv.id, msgInput(userText));
    await waitIdle(runtime, caseConv.id);
    const prop = runtime.service.listProposals(ownerId, caseConv.id, undefined, 20).items[0]!;
    const run = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;

    // 跑完原片，让普通续剪提交含黑帧的本地渲染
    let rawOut: { artifactId: string; revisionId: string } | null = null;
    let normalContReqId = "";
    runtime.host.faux!.setResponses([
      ctx => {
        const st = parseFrameState(ctx)!;
        normalContReqId = st.requestId as string;
        return fauxAssistantMessage([fauxToolCall("read_run", { runId: run.id })]);
      },
      ctx => {
        const rj = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
          outputRevisions: { artifactId: string; revisionId: string }[];
        };
        rawOut = rj.outputRevisions[0]!;
        return fauxAssistantMessage([fauxToolCall("edit_video", {
          action: "direct", workId: wId, clips: [{ source: rawOut, startMs: 0, endMs: 4000 }],
        })]);
      },
      () => fauxAssistantMessage("初剪已交。"),
    ]);
    await runtime.worker!.pollOnce();
    await runtime.worker!.pollOnce();
    await waitIdle(runtime, caseConv.id);

    // 验证普通续剪阶段（尚未进入 QC）调用单一 helper 必返 null，绝不放宽普通续剪
    const normalRes = await inspectAuthorizedQcArtifactAndRecord({
      db: runtime.database,
      blobs: runtime.production!.blobs,
      clock,
      requestId: normalContReqId,
      artifactId: rawOut!.artifactId,
      revisionId: rawOut!.revisionId,
      frameTimesMs: [1000],
    });
    assert.equal(normalRes, null, "普通续剪阶段 helper 必须返回 null，绝不放宽");

    // 跑完本地渲染 -> 检出黑帧 -> 自动入队 QC 回合（先停在 running 检查 helper 行为）
    let capturedQcReqId = "";
    runtime.host.faux!.setResponses([
      ctx => {
        capturedQcReqId = parseFrameState(ctx)!.requestId as string;
        return fauxAssistantMessage("暂不改，待检验边界。");
      },
    ]);
    await runtime.worker!.pollOnce();
    await waitIdle(runtime, caseConv.id);
    const cont = getContinuationForRun(runtime.database, run.id)!;
    const del = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
    // 复原为 running 态供直接单元测试 helper 各种参数边界
    del.deliveryQc!.active = true;
    del.deliveryQc!.phase = "reviewing";
    runtime.database.prepare("UPDATE director_continuations SET state='running', delegation_json=? WHERE id=?")
      .run(JSON.stringify(del), cont.id);
    return {
      cont,
      qcReqId: capturedQcReqId,
      cutArtifactId: del.deliveryQc!.currentArtifactId!,
      cutRevisionId: del.deliveryQc!.currentRevisionId!,
      rawOut: rawOut!,
      cutRunId: del.deliveryQc!.currentRunId,
    };
  };

  // (A) 禁止外发画面（仅本地）：返回 framesSent=false、无 image 块且不登记 inspectedTimesMs；非当前确切成片视频被拒绝
  const localOnly = await setupQcCase("全权委托用 Flow 做完整成片，出好后自动剪，但不要外发画面仅本地处理", "禁外发测试");
  const noOutRes = await inspectAuthorizedQcArtifactAndRecord({
    db: runtime.database, blobs: runtime.production!.blobs, clock,
    requestId: localOnly.qcReqId, artifactId: localOnly.cutArtifactId, revisionId: localOnly.cutRevisionId,
    frameTimesMs: [1500],
  });
  assert.ok(noOutRes);
  assert.equal(noOutRes.framesSent, false, "禁止外发时绝不可发送像素");
  assert.equal(noOutRes.privateEditMedia, false);
  assert.equal(noOutRes.content.some(b => b.type === "image"), false);
  assert.deepEqual(noOutRes.inspectedTimesMs, []);
  const afterNoOutQc = (JSON.parse(getContinuationForRun(runtime.database, localOnly.cont.run_id!)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(afterNoOutQc.inspectedFrameTimesByRun?.[localOnly.cutRunId], undefined, "未发出真实图片不得登记 inspectedTimesMs");

  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db: runtime.database, blobs: runtime.production!.blobs, clock,
      requestId: localOnly.qcReqId, artifactId: localOnly.rawOut.artifactId, revisionId: localOnly.rawOut.revisionId,
      frameTimesMs: [1000],
    }),
    /确切成片修订/,
    "交付回看阶段禁止对非当前待复校成片视频抽帧",
  );

  // (B) 离散 allowedTimesMs（检查第 2 秒画面）：省略 frameTimesMs 拒全片抽帧、越界时刻拒、准确 2000ms 成功并登记
  const pointCase = await setupQcCase("全权委托用 Flow 做完整成片，出好后自动剪成片，交付前检查第 2 秒的画面", "单点时码测试");
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db: runtime.database, blobs: runtime.production!.blobs, clock,
      requestId: pointCase.qcReqId, artifactId: pointCase.cutArtifactId, revisionId: pointCase.cutRevisionId,
    }),
    /离散画面时刻/,
    "仅授权离散时间点时省略 frameTimesMs 必须拒绝（禁止退回全片抽帧）",
  );
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db: runtime.database, blobs: runtime.production!.blobs, clock,
      requestId: pointCase.qcReqId, artifactId: pointCase.cutArtifactId, revisionId: pointCase.cutRevisionId,
      frameTimesMs: [3500],
    }),
    /超出原委托明确允许/,
    "超出离散允许时刻必须拒绝",
  );
  const okPoint = await inspectAuthorizedQcArtifactAndRecord({
    db: runtime.database, blobs: runtime.production!.blobs, clock,
    requestId: pointCase.qcReqId, artifactId: pointCase.cutArtifactId, revisionId: pointCase.cutRevisionId,
    frameTimesMs: [2000],
  });
  assert.ok(okPoint?.framesSent);
  assert.equal(okPoint?.privateEditMedia, true);
  assert.deepEqual(okPoint?.inspectedTimesMs, [2000]);

  // (C) allowedRangesMs（检查 1 秒到 3 秒的画面）：越界拒绝、区间内放行
  const rangeCase = await setupQcCase("全权委托用 Flow 做完整成片，出好后自动剪成片，交付前检查 1 秒到 3 秒的画面", "区间时码测试");
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db: runtime.database, blobs: runtime.production!.blobs, clock,
      requestId: rangeCase.qcReqId, artifactId: rangeCase.cutArtifactId, revisionId: rangeCase.cutRevisionId,
      frameTimesMs: [3800],
    }),
    /超出原委托明确允许/,
  );
  const okRange = await inspectAuthorizedQcArtifactAndRecord({
    db: runtime.database, blobs: runtime.production!.blobs, clock,
    requestId: rangeCase.qcReqId, artifactId: rangeCase.cutArtifactId, revisionId: rangeCase.cutRevisionId,
    frameTimesMs: [1800],
  });
  assert.ok(okRange?.framesSent);
  assert.deepEqual(okRange?.inspectedTimesMs, [1800]);

  // (D) ambiguousTime（模糊或反转时间范围如“第 3 秒到第 1 秒”）：严格 fail-closed 拦截
  const ambigCase = await setupQcCase("全权委托用 Flow 做完整成片，出好后自动剪成片，交付前检查第 3 秒到第 1 秒的画面", "模糊时间测试");
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db: runtime.database, blobs: runtime.production!.blobs, clock,
      requestId: ambigCase.qcReqId, artifactId: ambigCase.cutArtifactId, revisionId: ambigCase.cutRevisionId,
      frameTimesMs: [1000],
    }),
    /模糊|歧义/,
  );
});

// —— 4. 同因无进展停止（不设正常总轮次上限）+ 原声/手工锁点/已认可字幕/停手/只看/只生成原片优先级 ——

test("同因无进展立即停止并保留可用版本、真实持续进展不受人为轮次上限截断，原声/锁点/已认可字幕/停手/只看/只原片严格优先", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-guards-"));
  const mock = createQcMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-20T11:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openQcRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "锁点与同因停止" }).conversation;

  // (A) 校验原声保护、手工锁点、已认可字幕与重复补丁硬拦截
  const constraints = resolveDeliveryQcConstraints(
    runtime.database,
    { ownerId, conversationId: conv.id, workId: "w-1" },
    "请保留原声，第 1 镜不要动，锁定 00:05-00:08，只修复其他坏段",
  );
  assert.equal(constraints.preserveOriginalAudio, true);
  assert.deepEqual(constraints.lockedShotIndices, [1]);
  assert.ok(constraints.lockedRangesMs.some(r => r.startMs === 5000 && r.endMs === 8000));

  const timeline = [
    { shotIndex: 1, segmentId: "seg-1", kind: "video" as const, timelineStartMs: 0, timelineEndMs: 3000, durationMs: 3000, inputSlot: 0, sourceStartMs: 0, originalGain: 1 },
    { shotIndex: 2, segmentId: "seg-2", kind: "video" as const, timelineStartMs: 3000, timelineEndMs: 5000, durationMs: 2000, inputSlot: 1, sourceStartMs: 0, originalGain: 1 },
    { shotIndex: 3, segmentId: "seg-3", kind: "video" as const, timelineStartMs: 5000, timelineEndMs: 8000, durationMs: 3000, inputSlot: 2, sourceStartMs: 0, originalGain: 1 },
  ];

  const muteRes = validateQcPatchRequest({
    patchInput: { runId: "r1", baseRevisionId: "rev1", originalGain: 0 },
    currentRunId: "r1", currentRevisionId: "rev1", constraints, timelineSegments: timeline, attemptedPatchFingerprints: [],
  });
  assert.equal(muteRes.ok, false);
  assert.match(muteRes.message, /保留原声/);

  const lockShotRes = validateQcPatchRequest({
    patchInput: { runId: "r1", baseRevisionId: "rev1", pictureReplacements: [{ segmentId: "seg-1", source: { artifactId: "a", revisionId: "r" } }] },
    currentRunId: "r1", currentRevisionId: "rev1", constraints, timelineSegments: timeline, attemptedPatchFingerprints: [],
  });
  assert.equal(lockShotRes.ok, false);
  assert.match(lockShotRes.message, /锁点/);

  const lockRangeRes = validateQcPatchRequest({
    patchInput: { runId: "r1", baseRevisionId: "rev1", visualPatches: [{ kind: "blur_mask", startMs: 5500, endMs: 6500 }] },
    currentRunId: "r1", currentRevisionId: "rev1", constraints, timelineSegments: timeline, attemptedPatchFingerprints: [],
  });
  assert.equal(lockRangeRes.ok, false);
  assert.match(lockRangeRes.message, /锁点/);

  const approvedSubRes = validateQcPatchRequest({
    patchInput: { runId: "r1", baseRevisionId: "rev1", subtitles: { mode: "burn_in" } },
    currentRunId: "r1", currentRevisionId: "rev1", constraints, timelineSegments: timeline, attemptedPatchFingerprints: [],
    subtitlesApprovedOrManual: true,
  });
  assert.equal(approvedSubRes.ok, false);
  assert.match(approvedSubRes.message, /已.*认可|手改/);

  const okPatch = validateQcPatchRequest({
    patchInput: { runId: "r1", baseRevisionId: "rev1", pictureReplacements: [{ segmentId: "seg-2", source: { artifactId: "a", revisionId: "r" } }] },
    currentRunId: "r1", currentRevisionId: "rev1", constraints, timelineSegments: timeline, attemptedPatchFingerprints: [],
  });
  assert.equal(okPatch.ok, true);

  const dupPatch = validateQcPatchRequest({
    patchInput: { runId: "r2", baseRevisionId: "rev2", pictureReplacements: [{ segmentId: "seg-2", source: { artifactId: "a", revisionId: "r" } }] },
    currentRunId: "r2", currentRevisionId: "rev2", constraints, timelineSegments: timeline,
    attemptedPatchFingerprints: [okPatch.patchFingerprint],
  });
  assert.equal(dupPatch.ok, false);
  assert.match(dupPatch.message, /同因/);

  // (B) 模拟多轮真实进展（不设人为总轮次上限）与同因停止 + 停手/只看/只原片拒绝
  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "多轮与同因测试" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "多轮提案", purpose: "draft", scope: "原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "正常原片" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("全权委托用 Flow 做完整成片，出好后自动本地剪成成片"));
  await waitIdle(runtime, conv.id);

  // 普通“只生成原片”不触发自动接续/交付前 QC
  const rawOnlyConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "只原片" }).conversation;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "只要原片" })]),
    ctx => {
      const w = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: w, title: "只生成原片提案", purpose: "draft", scope: "只生成原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "海面帆船缓缓航行。" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("原片提案就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, rawOnlyConv.id, msgInput("做15秒Flow横屏，海面帆船，只要原片"));
  await waitIdle(runtime, rawOnlyConv.id);
  const rawProp = runtime.service.listProposals(ownerId, rawOnlyConv.id, undefined, 10).items[0]!;
  assert.equal(getContinuationForProposal(runtime.database, rawProp.id), undefined, "只生成原片绝不挂载自动接续或 QC");

  // 跑完主作品初剪并拿到 deliveryRunId，模拟 4 轮不同缺陷签名均推进（证明无硬编码 2/3 轮上限），第 5 轮重复同因签名立即停止
  const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const run = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: run.id })]),
    ctx => {
      const out = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { outputRevisions: { artifactId: string; revisionId: string }[] }).outputRevisions[0]!;
      return fauxAssistantMessage([fauxToolCall("edit_video", { action: "direct", workId, clips: [{ source: out, startMs: 0, endMs: 4000 }] })]);
    },
    () => fauxAssistantMessage("已交初剪。"),
  ]);
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  await runtime.worker!.pollOnce();

  const cont = getContinuationForRun(runtime.database, run.id)!;
  const dRunId = cont.delivery_run_id!;
  const dRun = runRow(runtime.database, dRunId);
  const dAttempt = attemptsFor(runtime.database, dRunId).at(-1)!;
  const outRev = operationsFor(runtime.database, dRunId)[0]!;
  const outRef = [{ artifactId: (runtime.database.prepare("SELECT artifact_id FROM artifact_revisions WHERE id=?").get(outRev.output_revision_id) as { artifact_id: string }).artifact_id, revisionId: outRev.output_revision_id! }];

  const injectDefectReport = (code: "black_frame" | "flash_tail" | "jump_cut" | "music_clipping", startMs: number, endMs: number) => {
    const defects = [{
      code,
      severity: "blocking" as const,
      confidence: "high" as const,
      fixability: "free_patch" as const,
      startMs,
      endMs,
      message: `${code} @ ${startMs}-${endMs}ms`,
      evidence: `test:${code}`,
    }];
    const report: DeliveryQcReport = {
      version: 1,
      checkedAt: clock(),
      runId: dRunId,
      durationMs: 4000,
      defects,
      actionableDefects: defects,
      blockedDefects: [],
      defectSignature: computeDeliveryQcDefectSignature(defects),
      unverifiedChecks: [{ item: "audio_phoneme_audit", reason: "未听音" }],
      verificationBoundary: {
        decodedLocally: true, framesSentToModel: false, inspectedFrameTimesMs: [],
        audioAuditedByModel: false, lipSyncCertified: false, canClaimFullyVerified: false, note: "test",
      },
      suggestedInspectTimesMs: [Math.round((startMs + endMs) / 2)],
      summary: `${code}`,
    };
    const existing = parseFinishingQcReceipt(attemptOutput(runtime.database, dAttempt.id)?.detail);
    runtime.database.prepare("UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?")
      .run(mergeDeliveryQcIntoReceipt(existing, report), dAttempt.id);
    // 重置 checkedRunIds 模拟不同新局改运行依次进入复校，验证推进轮次无 3 轮硬上限
    const latestCont = getContinuationForRun(runtime.database, run.id)!;
    const del = JSON.parse(latestCont.delegation_json) as ContinuationDelegationPayload;
    del.deliveryQc!.checkedRunIds = del.deliveryQc!.checkedRunIds.filter(id => id !== dRunId);
    runtime.database.prepare("UPDATE director_continuations SET state='waiting_for_run', delegation_json=? WHERE id=?")
      .run(JSON.stringify(del), latestCont.id);
  };

  // 4 个不同缺陷依次真实推进：第 1~4 轮全部成功唤醒（无固定总轮次硬上限）
  const progressing: Array<["black_frame" | "flash_tail" | "jump_cut" | "music_clipping", number, number]> = [
    ["black_frame", 0, 1000],
    ["jump_cut", 1000, 2000],
    ["music_clipping", 2000, 3000],
    ["flash_tail", 3500, 4000],
  ];
  for (let i = 0; i < progressing.length; i++) {
    const [code, s, e] = progressing[i]!;
    // 清理上一轮入队请求以便顺序模拟
    runtime.database.prepare("UPDATE requests SET state='completed' WHERE conversation_id=? AND state='queued'").run(conv.id);
    injectDefectReport(code, s, e);
    const outcome = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), dRun, outRef);
    assert.ok(outcome.enqueued, `第 ${i + 1} 轮有真实新进展时不应被固定总轮次上限截断`);
  }

  // 第 5 轮重复出现已见过的同因签名 -> 立即停止并保留可用版本
  runtime.database.prepare("UPDATE requests SET state='completed' WHERE conversation_id=? AND state='queued'").run(conv.id);
  injectDefectReport("flash_tail", 3500, 4000);
  const stoppedOutcome = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), dRun, outRef);
  assert.equal(stoppedOutcome.enqueued, null, "同因无新进展必须立即停止，绝不死循环");
  assert.match(stoppedOutcome.deliveryNotice ?? "", /同因缺陷无新进展.*已停止/);
  const stoppedQc = (JSON.parse(getContinuationForRun(runtime.database, run.id)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(stoppedQc.status, "stopped_no_progress");
  assert.equal(stoppedQc.stopReason, "same_cause_no_progress");
  assert.ok(stoppedQc.lastUsableVersion, "同因停止时必须保留此前可用版本");

  // (C) 用户发停手消息后，后续任何复校尝试立即取消且不唤醒
  injectDefectReport("black_frame", 500, 1500);
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("好的停手。")]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("停手，先别自动改了"));
  await waitIdle(runtime, conv.id);
  const afterStop = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), dRun, outRef);
  assert.equal(afterStop.enqueued, null, "用户停手后绝不可再唤醒交付前 QC");
});

// —— 5. unknown 绝不重发、重启恢复幂等、以及无提案纯本地完整自动剪片（Path B）闭环 ——

test("unknown 状态绝不触发重发或复校、重启恢复幂等不重复、纯本地无提案完整自动剪片亦可受控复校", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-restart-unknown-"));
  const mock = createQcMockFlowClient(dir, { corruptedPrompts: [/坏镜/] });
  let nowMs = Date.parse("2026-12-20T12:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  let runtime = await openQcRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "unknown与重启恢复" }).conversation;

  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "重启与未知测试" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "重启提案", purpose: "draft", scope: "坏镜",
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
    () => fauxAssistantMessage("提案已建。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("全权委托用 Flow 做完整成片，出好后自动剪成片"));
  await waitIdle(runtime, conv.id);
  const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const triggerRun = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: triggerRun.id })]),
    ctx => {
      const out = (JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as { outputRevisions: { artifactId: string; revisionId: string }[] }).outputRevisions[0]!;
      return fauxAssistantMessage([fauxToolCall("edit_video", { action: "direct", workId, clips: [{ source: out, startMs: 0, endMs: 4000 }] })]);
    },
    () => fauxAssistantMessage("初剪已交。"),
  ]);
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  const contBeforeRender = getContinuationForRun(runtime.database, triggerRun.id)!;
  const dRunId = contBeforeRender.delivery_run_id!;

  // 1) unknown 态绝不触发交付前 QC 或重发
  const unknownRun = { ...runRow(runtime.database, dRunId), state: "unknown" as const };
  assert.equal(enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), unknownRun, []).enqueued, null, "unknown 绝不可触发 QC 或重发");

  // 2) 模拟重启恢复窗口：完成本地渲染（产出黑帧），不启动 runner 消费即关闭并重建 runtime，验证重启后仅恢复一次不重复
  // 先停止自动消费（把模型响应置空等待重启后再响应）
  let qcTurnExecCount = 0;
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("已如实报告黑帧缺陷，保留版本，等待用户决定。")]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  // 将刚完成的 QC 模拟回“崩溃前刚落成 waiting_reverify 且新运行已 succeeded 但尚未入队”，重启验证 reconcileDirectorContinuations 幂等恢复
  const contLive = getContinuationForRun(runtime.database, triggerRun.id)!;
  const del = JSON.parse(contLive.delegation_json) as ContinuationDelegationPayload;
  del.deliveryQc!.active = true;
  del.deliveryQc!.phase = "waiting_reverify";
  del.deliveryQc!.checkedRunIds = [];
  del.deliveryQc!.seenDefectSignatures = [];
  runtime.database.prepare("UPDATE director_continuations SET state='waiting_for_run', delegation_json=? WHERE id=?")
    .run(JSON.stringify(del), contLive.id);

  await runtime.close();
  runtime = await openQcRuntime(dir, mock.client, clock, [
    () => {
      qcTurnExecCount += 1;
      return fauxAssistantMessage("重启恢复后已复核并如实报告黑帧与未核项。");
    },
  ]);
  await waitIdle(runtime, conv.id);
  // 再次手动调用 reconcileDirectorContinuations 必须幂等不再入队第二次
  const extraKicks = reconcileDirectorContinuations(runtime.database, clock);
  assert.equal(extraKicks.length, 0, "重启恢复后重复对账不得重复唤醒");
  assert.equal(qcTurnExecCount, 1, "重启恢复仅执行一次受控 QC 回合");

  // 3) Path B：无付费提案的纯本地上传素材完整自动成片同样支持解码回看、识别受控上下文且零假提案
  const localVideoPath = path.join(dir, "local-corrupted.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=4",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
    "-vf", "drawbox=color=black:t=fill:enable='between(t,1.0,2.5)'",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    localVideoPath,
  ]);
  const convLocal = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "纯本地自动成片QC" }).conversation;
  const localBlob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convLocal.id, localVideoPath, "video/mp4", 4000);
  const localArtId = "art-local-raw";
  const localRevId = "rev-local-raw";
  const nowStr = clock();
  const localContent = JSON.stringify({
    format: "media",
    blobId: localBlob.id,
    mimeType: "video/mp4",
    durationMs: 4000,
    width: 640,
    height: 360,
    hasAudio: true,
  });
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,1,?,?)",
  ).run(localArtId, convLocal.id, ownerId, "raw.mp4", "video", localRevId, nowStr, nowStr);
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,NULL,'user_upload',?,?,NULL,?)",
  ).run(localRevId, localArtId, localBlob.digest, localContent, nowStr);
  runtime.database.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(localRevId, localBlob.id);

  let localWorkId = "";
  let localQcWoken = false;
  let localForbiddenBlocked = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "纯本地作品" })]),
    ctx => {
      localWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct",
        workId: localWorkId,
        clips: [{ source: { artifactId: localArtId, revisionId: localRevId }, startMs: 0, endMs: 4000 }],
      })]);
    },
    () => fauxAssistantMessage("纯本地初剪已提交。"),
  ]);
  await runtime.service.sendMessage(
    ownerId,
    convLocal.id,
    msgInput("素材我上传了，剪辑渲染都全权交给你，直接给我完整成片"),
  );
  await waitIdle(runtime, convLocal.id);

  const localRunRow = runtime.database.prepare(
    "SELECT id FROM production_runs WHERE conversation_id = ? ORDER BY created_seq DESC LIMIT 1",
  ).get(convLocal.id) as { id: string };
  assert.ok(findDeliveryQcContinuationForRun(runtime.database, localRunRow.id), "纯本地明确委托成片应识别出交付前 QC 上下文");

  runtime.host.faux!.setResponses([
    ctx => {
      localQcWoken = true;
      const reqId = parseFrameState(ctx)!.requestId as string;
      // 核实纯本地 QC 回合同样硬拦付费提案（assertContinuationToolAllowed）
      try {
        assertContinuationToolAllowed(runtime.database, reqId, "prepare_production", { workId: localWorkId });
      } catch {
        localForbiddenBlocked = true;
      }
      return fauxAssistantMessage("纯本地成片检测到 1.0–2.5s 黑屏，当前无可替代素材，已如实报告并保留原版本。");
    },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, convLocal.id);

  assert.equal(localQcWoken, true, "纯本地损坏成片必须自动唤醒交付前 QC 复查");
  assert.equal(localForbiddenBlocked, true, "纯本地 QC 同样严禁发起付费提案");
  const localProposalCount = runtime.database.prepare(
    "SELECT COUNT(*) FROM proposals WHERE conversation_id = ?",
  ).pluck().get(convLocal.id) as number;
  assert.equal(localProposalCount, 0, "纯本地 QC 绝不可伪造假提案记录");
});

// —— 6. 复核补充回归：subject_identity_review 不入同因指纹、首中尾及后段抽帧分布、自然“交付前自己回看”触发、edit_decisions 锁点与坏数据 fail-closed ——

test("复核回归：subject_identity_review 不误触发同因停止、10镜取帧覆盖首中尾与受限区间、自然回看措辞触发及 edit_decisions 坏数据严拦", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-review-reg-"));
  const mock = createQcMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-20T13:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openQcRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "复核回归" }).conversation;

  // (1) 自然措辞“交付前自己回看，有问题就局部修好再给我”+ 明确看画面授权必须触发视觉复查
  const naturalAuth = resolveDeliveryQcConstraints(
    runtime.database,
    { ownerId, conversationId: conv.id, workId: "w-natural" },
    "全权委托你剪成完整成片，交付前自己回看，有问题就局部修好再给我，允许你看画面检查",
  );
  assert.equal(naturalAuth.visualFramesAllowed, true);
  assert.equal(naturalAuth.explicitVisualReviewRequested, true);

  // (2) subject_identity_review 不进同因指纹：computeDeliveryQcDefectSignature 返回空串；
  // 真实 10 镜视频抽帧分布覆盖首、中、尾与后段疑点（绝不只取前 6 镜）
  const cleanFile = path.join(dir, "ten-shots.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=10",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    cleanFile,
  ]);
  const facts = await probeVideoFile(cleanFile);
  const tenShots = Array.from({ length: 10 }, (_, idx) => ({
    shotIndex: idx + 1,
    segmentId: `seg-${idx + 1}`,
    kind: "video" as const,
    timelineStartMs: idx * 1000,
    timelineEndMs: (idx + 1) * 1000,
    durationMs: 1000,
    inputSlot: idx,
    sourceStartMs: 0,
    originalGain: 1,
  }));
  const tenReport = await inspectDecodedFinalCut({
    filePath: cleanFile,
    runId: "run-10shots",
    facts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: tenShots,
    constraints: naturalAuth,
    hasReferenceVisuals: true,
  });
  assert.ok(tenReport.actionableDefects.some(d => d.code === "subject_identity_review"), "自然回看+看画面授权须触发视觉复查待核项");
  assert.equal(tenReport.defectSignature, "", "subject_identity_review 不得进入同因指纹");
  assert.ok(tenReport.suggestedInspectTimesMs.some(t => t <= 1000), "抽帧分布必须含首段");
  assert.ok(tenReport.suggestedInspectTimesMs.some(t => t >= 4000 && t <= 6000), "抽帧分布必须含中段");
  assert.ok(tenReport.suggestedInspectTimesMs.some(t => t >= 9000), "10 镜抽帧分布必须覆盖尾镜（不得只取前 6 镜）");

  // 受限区间优先：当用户仅授权 6 秒到 9 秒看画面时，建议抽帧全部落入 [6000, 9000]
  const rangedAuth = resolveDeliveryQcConstraints(
    runtime.database,
    { ownerId, conversationId: conv.id, workId: "w-ranged" },
    "交付前自己回看，只看 6 秒到 9 秒的画面检查",
  );
  const rangedReport = await inspectDecodedFinalCut({
    filePath: cleanFile,
    runId: "run-10shots-ranged",
    facts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: tenShots,
    constraints: rangedAuth,
  });
  assert.ok(rangedReport.suggestedInspectTimesMs.length > 0);
  assert.ok(rangedReport.suggestedInspectTimesMs.every(t => t >= 6000 && t <= 9000), "受限区间必须优先且所有建议抽帧落入区间内");

  // (3) 端到端验证修错人后第二轮新版（v2）在仅剩 subject_identity_review 时必须先看帧而不是被误判同因停止
  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "错人复查两轮" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "错人提案", purpose: "draft", scope: "两镜原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "两镜人物原片。\n镜头1：第一镜人物A。\n镜头2：第二镜正确人物。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案就绪。"),
  ]);
  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput("全权委托用 Flow 做完整成片，出好后自动剪成片，交付前自己回看，有问题就局部修好再给我，允许你看画面检查有没有错人"),
  );
  await waitIdle(runtime, conv.id);
  const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const run = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;

  let shot2Out: { artifactId: string; revisionId: string } | null = null;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: run.id })]),
    ctx => {
      const rj = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      const out1 = rj.outputRevisions[0]!;
      shot2Out = rj.outputRevisions[1]!;
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct", workId, clips: [{ source: out1, startMs: 0, endMs: 4000 }],
      })]);
    },
    () => fauxAssistantMessage("初版成片已提交。"),
  ]);
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  // 第 1 轮 QC（仅 subject_identity_review）：Pi 抽帧判断错人 -> patch 替换为 shot2 生成 v2
  let qcRound1SawFrames = false;
  let qcRound2SawFrames = false;
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)!.activeContinuation as { deliveryQc: { currentRunId: string; currentArtifactId: string; currentRevisionId: string } }).deliveryQc;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1500] }),
        fauxToolCall("read_run", { runId: ac.currentRunId }),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      qcRound1SawFrames = results[0]!.content.some(b => b.type === "image");
      const rj = JSON.parse((results[1]!.content[0] as { text: string }).text) as {
        id: string;
        continuity: { editableTimeline: { available: true; baseRevision: { revisionId: string }; shots: Array<{ segmentId: string }> } };
      };
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "patch",
        runId: rj.id,
        baseRevisionId: rj.continuity.editableTimeline.baseRevision.revisionId,
        pictureReplacements: [{ segmentId: rj.continuity.editableTimeline.shots[0]!.segmentId, source: shot2Out!, sourceStartMs: 0 }],
      })]);
    },
    () => fauxAssistantMessage("发现第 1 镜错人，已局改替换为正确人物镜，等待复查。"),
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  assert.equal(qcRound1SawFrames, true, "第一轮视觉复查必须真实看到帧");

  // 第 2 轮 QC（v2 仍然带 subject_identity_review）：绝不可误判同因停止，必须唤醒 Pi 真实看 v2 帧后再交付！
  runtime.host.faux!.setResponses([
    ctx => {
      const ac = (parseFrameState(ctx)!.activeContinuation as { deliveryQc: { currentArtifactId: string; currentRevisionId: string } }).deliveryQc;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: ac.currentArtifactId, revisionId: ac.currentRevisionId, frameTimesMs: [1500] }),
      ]);
    },
    ctx => {
      qcRound2SawFrames = ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content.some(b => b.type === "image");
      return fauxAssistantMessage("已复查新版真实帧，人物已正确，保留旧版并交付。");
    },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  assert.equal(qcRound2SawFrames, true, "修错人后的第二轮新版必须先让模型看帧，绝不可提前误判同因停止");
  const finalCont = getContinuationForRun(runtime.database, run.id)!;
  const finalQc = (JSON.parse(finalCont.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.notEqual(finalQc.stopReason, "same_cause_no_progress");

  // (4) 手工锁点从 edit_decisions.decision_json + edit_jobs.constraints_json 读取，且坏 JSON 严禁吞错放宽锁
  const lockWorkId = workId;
  const reqId = (runtime.database.prepare("SELECT id FROM requests WHERE conversation_id = ? LIMIT 1").get(conv.id) as { id: string }).id;
  const artId = "art-edit-dec-plan";
  const revId = "rev-edit-dec-plan";
  const ts = clock();
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,99,?,?)",
  ).run(artId, conv.id, ownerId, "选段方案", "analysis", lockWorkId, revId, ts, ts);
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,NULL,'tool_auxiliary','d1',?,NULL,?)",
  ).run(revId, artId, JSON.stringify({ format: "markdown", text: "选段方案" }), ts);
  runtime.database.prepare(
    "INSERT INTO edit_jobs(id,owner_id,conversation_id,work_id,request_id,state,job_json,constraints_json) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    "edit-lock-job",
    ownerId,
    conv.id,
    lockWorkId,
    reqId,
    "completed",
    JSON.stringify({ id: "edit-lock-job", workId: lockWorkId, state: "completed" }),
    JSON.stringify([{ slot: 0, startMs: 7000, endMs: 8500 }]),
  );
  runtime.database.prepare(
    "INSERT INTO edit_decisions(job_id,version,revision_id,decision_json) VALUES(?,?,?,?)",
  ).run(
    "edit-lock-job",
    1,
    revId,
    JSON.stringify({
      order: ["cand-1", "cand-2"],
      items: [
        { id: "cand-1", startMs: 0, endMs: 2000, locked: true },
        { id: "cand-2", startMs: 2000, endMs: 5000, locked: false },
      ],
    }),
  );

  const loadedLocks = resolveDeliveryQcConstraints(
    runtime.database,
    { ownerId, conversationId: conv.id, workId: lockWorkId },
    "请自动修复坏段",
  );
  assert.ok(loadedLocks.lockedSegmentIds.includes("cand-1"), "必须从 edit_decisions.decision_json 读出手工锁定段");
  assert.ok(loadedLocks.lockedRangesMs.some(r => r.startMs === 0 && r.endMs === 2000), "必须把 edit_decisions 锁定段映射为锁定时段");
  assert.ok(loadedLocks.lockedRangesMs.some(r => r.startMs === 7000 && r.endMs === 8500), "必须纳入 edit_jobs.constraints_json 必留区间");

  // 破坏 edit_decisions.decision_json：绝不可 catch{} 吞错放宽锁，必须 fail-closed 抛错！
  const originalDecisionJson = JSON.stringify({
    order: ["cand-1", "cand-2"],
    items: [
      { id: "cand-1", startMs: 0, endMs: 2000, locked: true },
      { id: "cand-2", startMs: 2000, endMs: 5000, locked: false },
    ],
  });
  runtime.database.prepare("UPDATE edit_decisions SET decision_json = '{bad-json' WHERE job_id = ?").run("edit-lock-job");
  assert.throws(
    () => resolveDeliveryQcConstraints(runtime.database, { ownerId, conversationId: conv.id, workId: lockWorkId }, "请自动修复坏段"),
    /JSON 损坏|锁定保护/,
    "损坏的 edit_decisions JSON 必须 fail-closed 抛错，禁止静默忽略放宽锁",
  );

  // (5) finishContinuationTurn 对 reverify_clean 必须同时满足 outcome=completed 且当前版有实际取帧回执，缺回执、坏锁、越界时点或失败绝不得标 verified_with_frames
  const checkReverifyStatus = (
    outcome: "completed" | "failed" | "stopped",
    withFrameReceipt: boolean,
    frameTimes: number[] = [1500],
  ) => {
    const c = getContinuationForRun(runtime.database, run.id)!;
    const del = JSON.parse(c.delegation_json) as ContinuationDelegationPayload;
    const curRun = del.deliveryQc!.currentRunId;
    const nextQc = {
      ...del.deliveryQc!,
      active: true,
      phase: "reviewing" as const,
      mode: "reverify_clean" as const,
      visualInspectedRunIds: withFrameReceipt ? [curRun] : [],
      inspectedFrameTimesByRun: withFrameReceipt ? { [curRun]: frameTimes } : {},
      stopReason: null,
    };
    delete nextQc.status;
    del.deliveryQc = nextQc;
    runtime.database.prepare("UPDATE director_continuations SET state='running', delegation_json=?, cancel_reason=NULL WHERE id=?")
      .run(JSON.stringify(del), c.id);
    finishContinuationTurn(runtime.database, clock(), c.continuation_request_id!, outcome);
    return (JSON.parse(getContinuationForRun(runtime.database, run.id)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  };
  // 坏锁终态回归：不得抛错卡死 running 状态，必须失败关闭（禁止标 verified_with_frames），且停手干净终止
  const corruptLockRes = checkReverifyStatus("completed", true, [1500]);
  assert.equal(corruptLockRes.phase, "done");
  assert.notEqual(corruptLockRes.status, "verified_with_frames", "坏锁记录终态必须失败关闭，不得标 verified_with_frames");
  assert.equal(corruptLockRes.stopReason, "constraint_verification_failed");
  const corruptLockStopped = checkReverifyStatus("stopped", true, [1500]);
  assert.equal(corruptLockStopped.status, "stopped_by_user", "坏锁时停手必须干净终止不卡死");

  // 恢复合法 edit_decisions 数据后再测正常 (5) 隔离回归与有效时段正反例
  runtime.database.prepare("UPDATE edit_decisions SET decision_json = ? WHERE job_id = ?").run(originalDecisionJson, "edit-lock-job");
  const noReceipt = checkReverifyStatus("completed", false);
  assert.notEqual(noReceipt.status, "verified_with_frames", "无该版真实取帧回执不得标 verified_with_frames");
  assert.equal(noReceipt.stopReason, "missing_frame_receipt");
  const failedWithReceipt = checkReverifyStatus("failed", true);
  assert.notEqual(failedWithReceipt.status, "verified_with_frames", "执行失败即使有帧回执也不得标 verified_with_frames");
  const outOfRangeReceipt = checkReverifyStatus("completed", true, [99_999]);
  assert.notEqual(outOfRangeReceipt.status, "verified_with_frames", "超出成片时长的无效帧时码不得标 verified_with_frames");
  assert.equal(outOfRangeReceipt.stopReason, "frame_out_of_video_bounds");
  const okWithReceipt = checkReverifyStatus("completed", true, [1500]);
  assert.equal(okWithReceipt.status, "verified_with_frames", "仅执行成功且具备当前版有效时段真实取帧回执才可标 verified_with_frames");

  // (6) mergeDeliveryQcIntoReceipt 绝不伪造 faststart=true / silentRatio=0，且加入阻断项时同步更新 ok=false
  const blockingReport: DeliveryQcReport = {
    version: 1,
    checkedAt: clock(),
    runId: "run-merge-check",
    durationMs: 4000,
    defects: [{
      code: "black_frame", severity: "blocking", confidence: "high", fixability: "free_patch",
      startMs: 1000, endMs: 2500, message: "黑帧阻断", evidence: "decoded_black",
    }],
    actionableDefects: [{
      code: "black_frame", severity: "blocking", confidence: "high", fixability: "free_patch",
      startMs: 1000, endMs: 2500, message: "黑帧阻断", evidence: "decoded_black",
    }],
    blockedDefects: [],
    defectSignature: "sig-blk",
    unverifiedChecks: [],
    verificationBoundary: {
      decodedLocally: true, framesSentToModel: false, inspectedFrameTimesMs: [],
      audioAuditedByModel: false, lipSyncCertified: false, canClaimFullyVerified: false, note: "n",
    },
    suggestedInspectTimesMs: [1750],
    summary: "黑帧阻断",
  };
  const noBaseNoFallback = parseFinishingQcReceipt(mergeDeliveryQcIntoReceipt(null, blockingReport))!;
  assert.equal(noBaseNoFallback.faststart, false, "无实测时不得伪造 faststart=true");
  assert.equal(noBaseNoFallback.silentRatio, 1, "无实测时不得伪造 silentRatio=0");
  assert.equal(noBaseNoFallback.ok, false, "存在新阻断缺陷时 ok 必须为 false");
  const downgradedFromOkBase = parseFinishingQcReceipt(mergeDeliveryQcIntoReceipt({
    kind: "finishing_qc", ok: true, checkedAt: clock(), width: 1280, height: 720, fps: 24, durationMs: 4000,
    hasAudio: true, faststart: true, blackCount: 0, silentRatio: 0.05, warningCodes: [], blockingCodes: [], warnings: [],
  }, blockingReport))!;
  assert.equal(downgradedFromOkBase.ok, false, "既有 base.ok=true 合并新 blocking 缺陷后必须降级为 ok=false");
});
