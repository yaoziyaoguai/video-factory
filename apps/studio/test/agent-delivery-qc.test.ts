import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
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
  handleRequestStopForContinuations,
  reconcileDirectorContinuations,
  recordContinuationQcFramesInspected,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import { buildInstructionFacts, resolveEffectiveInstructionFacts } from "../src/server/agent/instruction-facts.js";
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
  extractVisualBandFingerprint,
  segmentVisualFingerprintsIntoSubShots,
} from "../src/server/agent/director/visual-fingerprint.js";
import {
  MAX_QC_INSPECT_FRAMES,
  computeDeliveryQcDefectSignature,
  evaluateDeliveryQcFrameVerification,
  extractCanonicalNumbers,
  inspectDecodedFinalCut,
  planDeliveryQcInspectTimes,
  resolveDeliveryQcConstraints,
  validateQcPatchRequest,
  type DeliveryQcConstraints,
  type DeliveryQcReport,
  type DeliveryQcTimelineSegment,
} from "../src/server/agent/qc/delivery-qc.js";
import { inspectAuthorizedQcArtifactAndRecord, recordReceivedQcFrames } from "../src/server/agent/qc/frame-inspection.js";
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
          afterRun: "auto_edit_draft",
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

  assert.deepEqual(normalContTools, [...CONTINUATION_ACTIVE_TOOLS].sort(), "普通续剪必须严格匹配 9 工具白名单");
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
        // 同一批的两个独立读取应同时保留接收凭据。
        ...[1000, 5800].map(t => fauxToolCall("read_artifact", { artifactId: v1ArtifactId, revisionId: v1RevisionId, frameTimesMs: [t] })),
        // 故意尝试越权读取无关作品素材（必须被拒）
        fauxToolCall("read_artifact", { artifactId: unrelatedArtifactId, revisionId: unrelatedRevisionId }),
        // 故意尝试重复发起付费生成（必须被拒）
        fauxToolCall("prepare_production", asJsonArgs({ spec: { workId, title: "禁止重发" } })),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-4);
      const counts = results.slice(0, 2).map(m => m.content.filter(b => b.type === "image").length);
      assert.deepEqual(counts, [1, 1]);
      v1FrameBlockCount = counts[0]! + counts[1]!;
      for (const errRes of results.slice(2)) {
        if (errRes.isError) {
          rejectedErrors.push(errRes.content.map(b => (b.type === "text" ? b.text : "")).join(""));
        }
      }
      return fauxAssistantMessage([fauxToolCall("read_artifact", { ...cleanReplacementRev!, frameTimesMs: [1800] })]);
    },
    ctx => {
      assert.equal(ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content.filter(b => b.type === "image").length, 1, "仅看一张备选原片指定时刻");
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

  assert.deepEqual(qcTurnTools, [...QC_CONTINUATION_ACTIVE_TOOLS].sort(), "交付前 QC 回合独立收窄为 6 工具，不继承普通续剪写/渲染工具");
  assert.deepEqual(qcTurnTools, [
    "edit_video",
    "read_artifact",
    "read_proposal",
    "read_run",
    "read_work",
    "review_media",
  ]);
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

  const setupQcCase = async (userText: string, workTitle: string, opts: { localOnly?: boolean } = {}) => {
    const caseConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: workTitle }).conversation;
    if (opts.localOnly) {
      runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(caseConv.id);
    }
    let wId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title: workTitle })]),
      ctx => {
        wId = (parseFrameState(ctx)!.works as { id: string; title: string }[]).find(w => w.title === workTitle)!.id;
        return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: wId, title: `${workTitle}提案`, purpose: "draft", scope: "坏镜",
            afterRun: "auto_edit_draft",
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
    // 接续与对应请求必须同时处于执行中，已结束请求的迟到回执不可写入。
    runtime.database.prepare("UPDATE requests SET state='running' WHERE id=?").run(capturedQcReqId);
    del.deliveryQc!.active = true;
    del.deliveryQc!.phase = "reviewing";
    runtime.database.prepare("UPDATE director_continuations SET state='running', delegation_json=? WHERE id=?")
      .run(JSON.stringify(del), cont.id);
    runtime.database.prepare("UPDATE requests SET state='running', delivery_closed=0 WHERE id=?").run(capturedQcReqId);
    return {
      cont,
      qcReqId: capturedQcReqId,
      cutArtifactId: del.deliveryQc!.currentArtifactId!,
      cutRevisionId: del.deliveryQc!.currentRevisionId!,
      rawOut: rawOut!,
      cutRunId: del.deliveryQc!.currentRunId,
    };
  };

  // (A) 禁止外发画面（结构化 media_outbound_policy='local_only'）：返回 framesSent=false、无 image 块且不登记 inspectedTimesMs；非当前确切成片视频被拒绝
  const localOnly = await setupQcCase("全权委托用 Flow 做完整成片，出好后自动剪，但不要外发画面仅本地处理", "禁外发测试", { localOnly: true });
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

  // (B) allow_bound_model 默认授权下：合法抽帧成功返回图片并精准登记 inspectedTimesMs，非当前成片仍严格拒绝
  const allowCase = await setupQcCase("全权委托用 Flow 做完整成片，出好后自动剪成片，交付前检查画面", "结构化授权抽帧测试");
  const okPoint = await inspectAuthorizedQcArtifactAndRecord({
    db: runtime.database, blobs: runtime.production!.blobs, clock,
    requestId: allowCase.qcReqId, artifactId: allowCase.cutArtifactId, revisionId: allowCase.cutRevisionId,
    frameTimesMs: [2000],
  });
  assert.ok(okPoint?.framesSent);
  assert.equal(okPoint?.privateEditMedia, true);
  assert.deepEqual(okPoint?.inspectedTimesMs, [2000]);
  assert.deepEqual(okPoint.preparedFrameTimesMs, [2000]);
  const prepared = JSON.parse(getContinuationForRun(runtime.database, allowCase.cont.run_id!)!.delegation_json) as ContinuationDelegationPayload;
  assert.equal(prepared.deliveryQc!.inspectedFrameTimesByRun?.[allowCase.cutRunId], undefined);
  recordReceivedQcFrames(runtime.database, clock(), allowCase.qcReqId, [{ revisionId: okPoint.revisionId, timeMs: 2000 }]);
  const afterAllowQc = (JSON.parse(getContinuationForRun(runtime.database, allowCase.cont.run_id!)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.deepEqual(afterAllowQc.inspectedFrameTimesByRun?.[allowCase.cutRunId], [2000]);
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db: runtime.database, blobs: runtime.production!.blobs, clock,
      requestId: allowCase.qcReqId, artifactId: allowCase.rawOut.artifactId, revisionId: allowCase.rawOut.revisionId,
      frameTimesMs: [1000],
    }),
    /确切成片修订/,
    "allow_bound_model 下交付回看阶段同样严禁对非当前待复校成片视频抽帧",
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

  // (A) 校验结构化原声保护、手工锁点、已认可字幕与重复补丁硬拦截
  const baseEffectiveFacts = resolveEffectiveInstructionFacts([
    { text: "structural", instruction_facts_json: JSON.stringify(buildInstructionFacts("structural")), workId: "w-1" },
  ]);
  const constraints = resolveDeliveryQcConstraints(
    runtime.database,
    { ownerId, conversationId: conv.id, workId: "w-1" },
    "请保留原声，第 1 镜不要动，锁定 00:05-00:08，只修复其他坏段",
    {
      effectiveFacts: { ...baseEffectiveFacts, preserveOriginalAudio: true },
      explicitLocks: {
        lockedShotIndices: [1],
        lockedRangesMs: [{ startMs: 5000, endMs: 8000, reason: "test_locked_range" }],
      },
    },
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
          afterRun: "auto_edit_draft",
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
          afterRun: "deliver_raw_only",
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
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("初版复核完毕。")]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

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

  // (C) 用户结构化停手（stop_requested）后，后续任何复校尝试立即取消且不唤醒
  injectDefectReport("black_frame", 500, 1500);
  const stopContRow = getContinuationForRun(runtime.database, run.id)!;
  runtime.database.prepare("UPDATE requests SET stop_requested = 1 WHERE id = ?").run(stopContRow.source_request_id);
  handleRequestStopForContinuations(runtime.database, clock(), stopContRow.source_request_id);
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
          afterRun: "auto_edit_draft",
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
        autoQc: true,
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

  // (1) 结构化开启显式视觉复查 + 默认 allow_bound_model 必须触发视觉复查
  const naturalAuth = resolveDeliveryQcConstraints(
    runtime.database,
    { ownerId, conversationId: conv.id, workId: "w-natural" },
    "全权委托你剪成完整成片，交付前自己回看，有问题就局部修好再给我，允许你看画面检查",
    { explicitVisualReviewRequested: true },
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

  // 受限区间优先：当存在结构化区间约束 [6000, 9000] 时，建议抽帧全部落入 [6000, 9000]
  const rangedAuth: DeliveryQcConstraints = {
    ...naturalAuth,
    allowedFrameRangesMs: [{ startMs: 6000, endMs: 9000 }],
  };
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
          afterRun: "auto_edit_draft",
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

  let shot1Out: { artifactId: string; revisionId: string } | null = null;
  let shot2Out: { artifactId: string; revisionId: string } | null = null;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: run.id })]),
    ctx => {
      const rj = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      shot1Out = rj.outputRevisions[0]!;
      shot2Out = rj.outputRevisions[1]!;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: shot1Out.artifactId, revisionId: shot1Out.revisionId }),
        fauxToolCall("read_artifact", { artifactId: shot2Out.artifactId, revisionId: shot2Out.revisionId }),
      ]);
    },
    () => fauxAssistantMessage([fauxToolCall("edit_video", {
      action: "direct", workId, autoQc: true, clips: [{ source: shot1Out!, startMs: 0, endMs: 4000 }],
    })]),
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

test("W3 联合帧核验与有界补采回归：多镜身份/稀疏尾镜/<40ms尾镜/精确授权窗/防跨镜冒领/旧记录兼容/Pi补采与无新增有界停", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-w3-"));
  let nowMs = Date.parse("2026-12-21T10:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const baseConstraints = (overrides: Partial<DeliveryQcConstraints> = {}): DeliveryQcConstraints => ({
    visualFramesAllowed: true,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: true,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "test",
    ...overrides,
  });

  const makeIdentityReport = (
    runId: string,
    durationMs: number,
    targets?: DeliveryQcReport["identityReviewTargets"],
    suggestedInspectTimesMs: number[] = [],
  ): DeliveryQcReport => ({
    version: 1,
    checkedAt: clock(),
    runId,
    durationMs,
    defects: [{
      code: "subject_identity_review",
      severity: "warning",
      confidence: "low",
      fixability: "visual_review_needed",
      startMs: 0,
      endMs: Math.min(durationMs, 3000),
      message: "需跨镜核对人物与服装一致性",
      evidence: "authorized_visual_identity_review_required",
    }],
    actionableDefects: [{
      code: "subject_identity_review",
      severity: "warning",
      confidence: "low",
      fixability: "visual_review_needed",
      startMs: 0,
      endMs: Math.min(durationMs, 3000),
      message: "需跨镜核对人物与服装一致性",
      evidence: "authorized_visual_identity_review_required",
    }],
    blockedDefects: [],
    defectSignature: "",
    unverifiedChecks: [{ item: "audio_phoneme_audit", reason: "未听审音频" }],
    verificationBoundary: {
      decodedLocally: true, framesSentToModel: false, inspectedFrameTimesMs: [],
      audioAuditedByModel: false, lipSyncCertified: false, canClaimFullyVerified: false, note: "n",
    },
    suggestedInspectTimesMs,
    ...(targets ? { identityReviewTargets: targets } : {}),
    summary: "待跨镜核验",
  });

  const fullVisual = baseConstraints();

  // (1) 仅 1 镜：1 张合法帧可通过
  const oneShotReport = makeIdentityReport("run-1shot", 4000, [
    { shotIndex: 1, segmentId: "seg-1", startMs: 0, endMs: 4000, representativeTimeMs: 2000, isLast: true },
  ], [2000]);
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: oneShotReport,
    currentRunId: "run-1shot",
    visualInspectedRunIds: ["run-1shot"],
    inspectedFrameTimesMs: [1500],
    constraints: fullVisual,
  }).verified, true, "仅 1 镜时 1 张合法帧应通过");

  // (2) 多镜全片授权视觉复查 + 稀疏尾镜：单帧与缺尾镜均不可通过，补足尾镜后通过
  const sparseTailReport = makeIdentityReport("run-sparse", 10_000, [
    { shotIndex: 1, segmentId: "seg-1", startMs: 0, endMs: 4000, representativeTimeMs: 2000 },
    { shotIndex: 2, segmentId: "seg-2", startMs: 4000, endMs: 9700, representativeTimeMs: 6850 },
    { shotIndex: 3, segmentId: "seg-3", startMs: 9700, endMs: 10_000, representativeTimeMs: 9850, isLast: true },
  ], [2000, 6850, 9850]);
  const singleFrameMulti = evaluateDeliveryQcFrameVerification({
    report: sparseTailReport,
    currentRunId: "run-sparse",
    visualInspectedRunIds: ["run-sparse"],
    inspectedFrameTimesMs: [500],
    constraints: fullVisual,
  });
  assert.equal(singleFrameMulti.verified, false, "授权整片多镜复查不得仅靠任一单帧通过");
  assert.equal(singleFrameMulti.reason, "identity_frame_coverage_incomplete");
  assert.deepEqual(singleFrameMulti.missingIdentityShots, [2, 3]);
  assert.deepEqual(singleFrameMulti.suggestedMissingTimesMs, [6850, 9850]);

  const missingSparseTail = evaluateDeliveryQcFrameVerification({
    report: sparseTailReport,
    currentRunId: "run-sparse",
    visualInspectedRunIds: ["run-sparse"],
    inspectedFrameTimesMs: [1000, 6500, 9500],
    constraints: fullVisual,
  });
  assert.equal(missingSparseTail.verified, false, "稀疏尾镜 [9700,10000] 缺失时不得被 9500ms 冒领");
  assert.deepEqual(missingSparseTail.missingIdentityShots, [3]);
  assert.deepEqual(missingSparseTail.suggestedMissingTimesMs, [9850]);

  const coveredSparseTail = evaluateDeliveryQcFrameVerification({
    report: sparseTailReport,
    currentRunId: "run-sparse",
    visualInspectedRunIds: ["run-sparse"],
    inspectedFrameTimesMs: [1000, 6500, 9850],
    constraints: fullVisual,
  });
  assert.equal(coveredSparseTail.verified, true, "覆盖首/中/稀疏尾镜后应通过");

  // (3) 最后镜头短于 40ms（[9970,10000]，maxMs=9960）：绝不可把上一镜末帧 9960 同时算最后一镜
  const ultraShortTailReport = makeIdentityReport("run-short-tail", 10_000, [
    { shotIndex: 1, segmentId: "seg-1", startMs: 0, endMs: 9970, representativeTimeMs: 4985 },
    { shotIndex: 2, segmentId: "seg-2", startMs: 9970, endMs: 10_000, representativeTimeMs: 9985, isLast: true, blockedByFrameWindow: true },
  ], [4985]);
  const shortTailEval = evaluateDeliveryQcFrameVerification({
    report: ultraShortTailReport,
    currentRunId: "run-short-tail",
    visualInspectedRunIds: ["run-short-tail"],
    inspectedFrameTimesMs: [1000, 9960],
    constraints: fullVisual,
  });
  assert.equal(shortTailEval.verified, false, "<40ms 尾镜不可由上一镜末帧 9960ms 双重冒领");
  assert.equal(shortTailEval.reason, "identity_blocked_by_frame_window");
  assert.deepEqual(shortTailEval.blockedRanges, [{ startMs: 9970, endMs: 10_000 }]);

  // (4) 相邻镜边界帧与上次返修区防宽容差跨镜冒领
  const twoShotReport = makeIdentityReport("run-2shot", 8000, [
    { shotIndex: 1, segmentId: "seg-1", startMs: 0, endMs: 4000, representativeTimeMs: 2000 },
    { shotIndex: 2, segmentId: "seg-2", startMs: 4000, endMs: 8000, representativeTimeMs: 6000, isLast: true },
  ], [2000, 6000]);
  const cutBoundaryEval = evaluateDeliveryQcFrameVerification({
    report: twoShotReport,
    currentRunId: "run-2shot",
    visualInspectedRunIds: ["run-2shot"],
    inspectedFrameTimesMs: [4000],
    constraints: fullVisual,
  });
  assert.equal(cutBoundaryEval.verified, false, "切点单帧 4000ms 不得同时满足第 1 镜与第 2 镜");
  assert.deepEqual(cutBoundaryEval.missingIdentityShots, [1]);

  const crossShotPatchEval = evaluateDeliveryQcFrameVerification({
    report: twoShotReport,
    currentRunId: "run-2shot",
    visualInspectedRunIds: ["run-2shot"],
    inspectedFrameTimesMs: [3600, 7500],
    constraints: fullVisual,
    priorPatchedDefectRanges: [{ startMs: 4000, endMs: 5000 }],
  });
  assert.equal(crossShotPatchEval.verified, false, "第 1 镜 3600ms 不得凭宽容差冒领第 2 镜 [4000,5000] 返修区");
  assert.equal(crossShotPatchEval.reason, "patched_defect_frame_coverage_incomplete");

  // (5) 精确允许点/区间契约：超片长授权点绝不映射到片尾、禁止 ±50ms 越权放宽、不同版/未授权均拒绝
  const outOfDurPointAuth = baseConstraints({ allowedFrameTimesMs: [8000] });
  assert.deepEqual(
    planDeliveryQcInspectTimes({ report: oneShotReport, constraints: outOfDurPointAuth }).recommendedTimesMs,
    [],
    "超片长授权单点 8000ms 不得映射到 4s 片尾 3960ms",
  );
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: oneShotReport,
    currentRunId: "run-1shot",
    visualInspectedRunIds: ["run-1shot"],
    inspectedFrameTimesMs: [3960],
    constraints: outOfDurPointAuth,
  }).reason, "frame_outside_allowed_window", "超片长授权点不得接受片尾 3960ms");

  const exactPointAuth = baseConstraints({ allowedFrameTimesMs: [2000] });
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: oneShotReport,
    currentRunId: "run-1shot",
    visualInspectedRunIds: ["run-1shot"],
    inspectedFrameTimesMs: [2030],
    constraints: exactPointAuth,
  }).reason, "frame_outside_allowed_window", "精确允许单点 2000ms 不得放宽接受 2030ms");
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: oneShotReport,
    currentRunId: "run-1shot",
    visualInspectedRunIds: ["run-1shot"],
    inspectedFrameTimesMs: [2000],
    constraints: exactPointAuth,
  }).verified, true, "精确命中允许单点 2000ms 应通过");

  const rangedAuth = baseConstraints({ allowedFrameRangesMs: [{ startMs: 2000, endMs: 4000 }] });
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: sparseTailReport,
    currentRunId: "run-sparse",
    visualInspectedRunIds: ["run-sparse"],
    inspectedFrameTimesMs: [1970, 8000],
    constraints: rangedAuth,
  }).reason, "frame_outside_allowed_window", "落在 [2000,4000] 外的越权帧一律不计入回执");
  const rangedPlan = planDeliveryQcInspectTimes({
    report: sparseTailReport,
    constraints: rangedAuth,
    priorPatchedDefectRanges: [{ startMs: 7000, endMs: 9000 }],
  });
  assert.ok(rangedPlan.recommendedTimesMs.every(ms => ms >= 2000 && ms <= 4000), "限时段规划绝不越过 [2000,4000]");
  assert.ok(rangedPlan.blockedByWindowRanges.length >= 2, "窗外返修区与窗外身份镜必须如实标受限");
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: sparseTailReport,
    currentRunId: "run-sparse",
    visualInspectedRunIds: ["run-sparse"],
    inspectedFrameTimesMs: [3000],
    constraints: rangedAuth,
    priorPatchedDefectRanges: [{ startMs: 7000, endMs: 9000 }],
  }).reason, "patched_defect_blocked_by_frame_window", "窗外上次返修区不得静默跳过");

  // 不同版帧 & 审核无权/禁外发
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: oneShotReport,
    currentRunId: "run-1shot",
    visualInspectedRunIds: ["run-old"],
    inspectedFrameTimesMs: [1500],
    constraints: fullVisual,
  }).reason, "missing_frame_receipt", "旧版帧回执不得算作当前版");
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: oneShotReport,
    currentRunId: "run-1shot",
    visualInspectedRunIds: ["run-1shot"],
    inspectedFrameTimesMs: [1500],
    constraints: baseConstraints({ visualFramesAllowed: false }),
  }).reason, "outbound_or_visual_not_allowed", "未授权看帧不得标 verified");
  assert.deepEqual(
    planDeliveryQcInspectTimes({ report: sparseTailReport, constraints: baseConstraints({ outboundRestricted: true }) }).recommendedTimesMs,
    [],
    "禁外发规划不得建议任何抽帧",
  );

  // (6) 兼容旧持久化报告（无 identityReviewTargets，不编造 shotIndex）
  const legacyMultiReport = makeIdentityReport("run-legacy-multi", 10_000, undefined, [500, 5000, 9500]);
  const legacySingleFrame = evaluateDeliveryQcFrameVerification({
    report: legacyMultiReport,
    currentRunId: "run-legacy-multi",
    visualInspectedRunIds: ["run-legacy-multi"],
    inspectedFrameTimesMs: [500],
    constraints: fullVisual,
  });
  assert.equal(legacySingleFrame.verified, false, "旧多镜报告仅看 1 帧不得通过");
  assert.equal(legacySingleFrame.reason, "identity_frame_coverage_incomplete");
  assert.equal(legacySingleFrame.missingIdentityShots, undefined, "旧报告无镜头元数据时绝不编造 shotIndex");
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: legacyMultiReport,
    currentRunId: "run-legacy-multi",
    visualInspectedRunIds: ["run-legacy-multi"],
    inspectedFrameTimesMs: [500, 5000, 9500],
    constraints: fullVisual,
  }).verified, true, "旧多镜报告覆盖首中尾后通过");

  const legacyOneShot = makeIdentityReport("run-legacy-1shot", 4000, undefined, [1500]);
  assert.equal(evaluateDeliveryQcFrameVerification({
    report: legacyOneShot,
    currentRunId: "run-legacy-1shot",
    visualInspectedRunIds: ["run-legacy-1shot"],
    inspectedFrameTimesMs: [1500],
    constraints: fullVisual,
  }).verified, true, "旧单镜报告 1 帧通过");

  // (7) 端到端真实链路：Pi 同版渐进补采（无人工轮次上限，>2 次真实进展可完成）、同一采样无新增立停、审核无权不空唤醒
  const { client } = createQcMockFlowClient(dir, {});
  const runtime = await openQcRuntime(dir, client, clock);
  t.after(async () => { await runtime.close(); });

  const clipPaths = [0, 1, 2].map(i => path.join(dir, `w3-shot-${i + 1}.mp4`));
  await Promise.all(clipPaths.map((outPath, i) => exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=3.5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3.5",
    "-vf", `hue=h=${i * 90}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    outPath,
  ])));

  const seedLocalDirectThreeShot = async (title: string, userPrompt: string, opts: { localOnly?: boolean } = {}) => {
    const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title }).conversation;
    if (opts.localOnly) {
      runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(conv.id);
    }
    const refs: Array<{ artifactId: string; revisionId: string }> = [];
    for (let i = 0; i < clipPaths.length; i++) {
      const blob = await runtime.production!.blobs.persistFromFileAsync(ownerId, conv.id, clipPaths[i]!, "video/mp4", 3500);
      const artId = `art-${cmd()}`;
      const revId = `rev-${cmd()}`;
      const ts = clock();
      const content = JSON.stringify({ format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: 3500, width: 320, height: 180, hasAudio: true });
      runtime.database.prepare(
        "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)",
      ).run(artId, conv.id, ownerId, `shot-${i + 1}.mp4`, "video", revId, i + 1, ts, ts);
      runtime.database.prepare(
        "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,NULL,'user_upload',?,?,NULL,?)",
      ).run(revId, artId, blob.digest, content, ts);
      runtime.database.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);
      refs.push({ artifactId: artId, revisionId: revId });
    }

    let workId = "";
    let editErr = "";
    const needsVisualPreflight = !opts.localOnly;
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title })]),
      ...(needsVisualPreflight
        ? [(ctx: TranscriptContext) => {
            workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
            return fauxAssistantMessage(refs.map(r => fauxToolCall("read_artifact", { artifactId: r.artifactId, revisionId: r.revisionId, frameTimesMs: [1000] })));
          }]
        : []),
      (ctx: TranscriptContext) => {
        if (!workId) workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
        return fauxAssistantMessage([fauxToolCall("edit_video", {
          action: "direct",
          workId,
          autoQc: true,
          clips: refs.map(source => ({ source, startMs: 0, endMs: 3500 })),
        })]);
      },
      (ctx: TranscriptContext) => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        const txt = res.content.map(b => (b.type === "text" ? b.text : "")).join("");
        if (res.isError) editErr = txt;
        return fauxAssistantMessage("三镜初剪已提交。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput(userPrompt));
    await waitIdle(runtime, conv.id);
    assert.equal(editErr, "", `edit_video direct failed: ${editErr}`);
    const localRun = runtime.database.prepare(
      "SELECT id FROM production_runs WHERE conversation_id = ? ORDER BY created_seq DESC LIMIT 1",
    ).get(conv.id) as { id: string };
    return { conv, runId: localRun.id };
  };

  // (7a) 同一采样无新增立停：首轮仅看第 1 镜 -> 自动排同版补采 -> 补采重复看第 1 镜无新增 -> 立即有界停
  const stopCase = await seedLocalDirectThreeShot(
    "W3无新增立停",
    "全权委托剪成完整成片，交付前自己回看画面检查错人与服装一致，有问题就修",
  );
  const stopSeenBatches: number[][] = [];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      const ac = (parseFrameState(ctx)!.activeContinuation as { deliveryQc?: { currentArtifactId: string; currentRevisionId: string; nextInspectTimesMs?: number[] } } | undefined)?.deliveryQc;
      const batch = ac?.nextInspectTimesMs ?? [];
      stopSeenBatches.push(batch);
      return fauxAssistantMessage([fauxToolCall("read_artifact", {
        artifactId: ac!.currentArtifactId,
        revisionId: ac!.currentRevisionId,
        frameTimesMs: [batch[0] ?? 1750],
      })]);
    },
    () => fauxAssistantMessage("首轮先看了第 1 镜。"),
    (ctx: TranscriptContext) => {
      const ac = (parseFrameState(ctx)!.activeContinuation as { deliveryQc?: { currentArtifactId: string; currentRevisionId: string; nextInspectTimesMs?: number[] } } | undefined)?.deliveryQc;
      stopSeenBatches.push(ac?.nextInspectTimesMs ?? []);
      // 故意重复采同一帧（无新增合法帧）
      return fauxAssistantMessage([fauxToolCall("read_artifact", {
        artifactId: ac!.currentArtifactId,
        revisionId: ac!.currentRevisionId,
        frameTimesMs: [stopSeenBatches[0]?.[0] ?? 1750],
      })]);
    },
    () => fauxAssistantMessage("重复看了第 1 镜，未补采其余镜头。"),
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, stopCase.conv.id);
  const stopCont = findDeliveryQcContinuationForRun(runtime.database, stopCase.runId)!;
  const stopQc = (JSON.parse(stopCont.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(stopSeenBatches.length, 2, `首轮+1次补采无新增应立刻有界停，实际批次=${JSON.stringify(stopSeenBatches)}, status=${stopQc.status}, reason=${stopQc.stopReason}`);
  assert.equal(stopSeenBatches[0]!.length, 3, `首轮建议应覆盖三镜代表点，实际=${JSON.stringify(stopSeenBatches[0])}`);
  assert.equal(stopSeenBatches[1]!.length, 2, `补采建议应仅含剩余 2 镜缺口，实际=${JSON.stringify(stopSeenBatches[1])}`);
  assert.equal(stopQc.phase, "done");
  assert.equal(stopQc.status, "delivered_with_disclosures");
  assert.equal(stopQc.stopReason, "identity_frame_coverage_incomplete");

  // (7b) 真实渐进补采成功 + 验证 >2 次真实缺口递减补采无人工上限
  const progCase = await seedLocalDirectThreeShot(
    "W3渐进补采成功",
    "全权委托剪成完整成片，交付前自己回看画面检查错人与服装一致，有问题就修",
  );
  const progSeenBatches: number[][] = [];
  const progSeenSystemLeads: string[] = [];
  const stepPickFirst = (ctx: TranscriptContext) => {
    progSeenSystemLeads.push(ctx.messages[0]?.role === "system" ? getSystemMessageText(ctx.messages[0]) : "");
    const ac = (parseFrameState(ctx)!.activeContinuation as { deliveryQc: { currentArtifactId: string; currentRevisionId: string; nextInspectTimesMs?: number[] } }).deliveryQc;
    const batch = ac.nextInspectTimesMs ?? [];
    progSeenBatches.push(batch);
    return fauxAssistantMessage([fauxToolCall("read_artifact", {
      artifactId: ac.currentArtifactId,
      revisionId: ac.currentRevisionId,
      frameTimesMs: [batch[0]!],
    })]);
  };
  runtime.host.faux!.setResponses([
    stepPickFirst,
    () => fauxAssistantMessage("已看第 1 镜。"),
    stepPickFirst,
    () => fauxAssistantMessage("已补采第 2 镜。"),
    stepPickFirst,
    () => fauxAssistantMessage("已补采第 3 镜，全片三镜均已核对无误（未听审音频、未做口型认证）。"),
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, progCase.conv.id);
  const progCont = findDeliveryQcContinuationForRun(runtime.database, progCase.runId)!;
  const progQc = (JSON.parse(progCont.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(progSeenBatches.length, 3, "每轮缺口递减时可连续补采完成三镜覆盖");
  for (const lead of progSeenSystemLeads) {
    assert.ok(lead.length > 0 && lead.length < 1100, `QC 复查/同版补帧系统提示应精简，实际=${lead.length}`);
    assert.equal(/先(?:调|用|走)?\s*read_run/.test(lead), false, "QC 同版补帧系统提示不得强迫重走 read_run");
    assert.match(lead, /同版补帧.*read_artifact.*不强迫重走 read_run/);
    for (const disabled of ["start_work", "deliver_artifacts", "update_work_memory", "inspect_shot_candidates", "search_materials", "read_skill_file", "<available_skills>"]) {
      assert.equal(lead.includes(disabled), false, `QC 回合系统提示不得引导停用动作 ${disabled}`);
    }
  }
  assert.equal(progQc.status, "verified_with_frames", "同版累计补采覆盖全部代表镜后应标 verified_with_frames");
  assert.equal(progQc.inspectedFrameTimesByRun?.[progCase.runId]?.length, 3);

  // 4 个缺口做 3 次渐进补采（>2 验证无人工上限）
  const del4 = JSON.parse(progCont.delegation_json) as ContinuationDelegationPayload;
  del4.deliveryQc = {
    ...del4.deliveryQc!,
    active: true,
    phase: "reviewing",
    mode: "reverify_clean",
    supplementRoundsOnRun: 0,
    lastPatchedDefectRanges: [
      { startMs: 1000, endMs: 1500 },
      { startMs: 4000, endMs: 4500 },
      { startMs: 6000, endMs: 6500 },
      { startMs: 8000, endMs: 8500 },
    ],
    visualInspectedRunIds: [progCase.runId],
    inspectedFrameTimesByRun: { [progCase.runId]: [1250] },
    nextInspectTimesMs: [1250, 4250, 6250, 8250],
  };
  delete del4.deliveryQc.lastSupplementInspectedKey;
  delete del4.deliveryQc.lastSupplementMissingCount;
  delete del4.deliveryQc.status;
  delete del4.deliveryQc.stopReason;
  const attProg = attemptsFor(runtime.database, progCase.runId).filter(a => a.state === "succeeded").at(-1)!;
  const progDetail = JSON.parse(attemptOutput(runtime.database, attProg.id)!.detail!) as { localQcContinuation: Record<string, unknown> };
  progDetail.localQcContinuation = { ...progDetail.localQcContinuation, state: "running", delegation_json: JSON.stringify(del4) };
  runtime.database.prepare("UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?").run(JSON.stringify(progDetail), attProg.id);
  for (const [stepIdx, addTime] of [[1, 4250], [2, 6250], [3, 8250]] as const) {
    finishContinuationTurn(runtime.database, clock(), findDeliveryQcContinuationForRun(runtime.database, progCase.runId)!.continuation_request_id!, "completed");
    const afterStep = findDeliveryQcContinuationForRun(runtime.database, progCase.runId)!;
    assert.equal(afterStep.state, "enqueued", `第 ${stepIdx} 次渐进补采不应被人工轮次上限截断`);
    const det = JSON.parse(attemptOutput(runtime.database, attProg.id)!.detail!) as { localQcContinuation: Record<string, unknown> };
    det.localQcContinuation = { ...det.localQcContinuation, state: "running" };
    runtime.database.prepare("UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?").run(JSON.stringify(det), attProg.id);
    runtime.database.prepare("UPDATE requests SET state='running' WHERE id=?").run(afterStep.continuation_request_id);
    recordContinuationQcFramesInspected(runtime.database, clock(), afterStep, progCase.runId, [addTime]);
  }
  finishContinuationTurn(runtime.database, clock(), findDeliveryQcContinuationForRun(runtime.database, progCase.runId)!.continuation_request_id!, "completed");
  const finalStepQc = (JSON.parse(findDeliveryQcContinuationForRun(runtime.database, progCase.runId)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  assert.equal(finalStepQc.status, "verified_with_frames", "3 次真实进展补采（>2）后全部覆盖应顺利通过");
  assert.equal(finalStepQc.supplementRoundsOnRun, 3);

  // (7c) 审核无权/禁外发：不空唤醒 Pi 且不标 verified_with_frames
  const noAuthCase = await seedLocalDirectThreeShot(
    "W3禁外发不空唤醒",
    "全权委托剪成完整成片，仅本地处理不要外发画面",
    { localOnly: true },
  );
  let noAuthWoken = false;
  runtime.host.faux!.setResponses([
    () => { noAuthWoken = true; return fauxAssistantMessage("不应被唤醒"); },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, noAuthCase.conv.id);
  assert.equal(noAuthWoken, false, "禁外发干净成片不得空唤醒 Pi 视觉复查");
  assert.equal(MAX_QC_INSPECT_FRAMES, 6, "单次抽帧上限保持 6 帧不盲加");
});

test("B3 QC 数字与时刻/单位归一回归：八点半=08:30≠8.5元、八点三十分≠83分、10x=十倍，拦截单位错与有可靠锚点的数字互换", async (t: TestContext) => {
  // 1) extractCanonicalNumbers 时刻/倍数/中文小数/正负号/单位归一核验（与 speech-subtitle-calibration 共用解析）
  assert.deepEqual(extractCanonicalNumbers("八点半").map(x => `${x.canonical}:${x.unit}`), ["08:30:time"]);
  assert.deepEqual(extractCanonicalNumbers("08:30").map(x => `${x.canonical}:${x.unit}`), ["08:30:time"]);
  assert.deepEqual(extractCanonicalNumbers("八点三十分").map(x => `${x.canonical}:${x.unit}`), ["08:30:time"]);
  assert.deepEqual(extractCanonicalNumbers("8点30分").map(x => `${x.canonical}:${x.unit}`), ["08:30:time"]);
  assert.deepEqual(extractCanonicalNumbers("8.5元").map(x => `${x.canonical}:${x.unit}`), ["8.5元:元"]);
  assert.deepEqual(extractCanonicalNumbers("八点五元").map(x => `${x.canonical}:${x.unit}`), ["8.5元:元"]);
  assert.deepEqual(extractCanonicalNumbers("零点五元").map(x => `${x.canonical}:${x.unit}`), ["0.5元:元"]);
  assert.deepEqual(extractCanonicalNumbers("负三点五度").map(x => `${x.canonical}:${x.unit}`), ["-3.5度:度"]);
  assert.deepEqual(extractCanonicalNumbers("-3.5%").map(x => `${x.canonical}:${x.unit}`), ["-3.5%:%"]);
  assert.deepEqual(extractCanonicalNumbers("负百分之三点五").map(x => `${x.canonical}:${x.unit}`), ["-3.5%:%"]);
  assert.deepEqual(extractCanonicalNumbers("83分").map(x => `${x.canonical}:${x.unit}`), ["83:"]);
  assert.deepEqual(extractCanonicalNumbers("10x").map(x => `${x.canonical}:${x.unit}`), ["10倍:倍"]);
  assert.deepEqual(extractCanonicalNumbers("十倍").map(x => `${x.canonical}:${x.unit}`), ["10倍:倍"]);
  assert.deepEqual(extractCanonicalNumbers("10倍").map(x => `${x.canonical}:${x.unit}`), ["10倍:倍"]);
  assert.deepEqual(extractCanonicalNumbers("分辨率1920x1080").map(x => `${x.canonical}:${x.unit}`), ["1920:", "1080:"]);
  assert.deepEqual(extractCanonicalNumbers("全长5米，重5吨，税率5%，售价5元").map(x => `${x.canonical}:${x.unit}`), [
    "5米:米", "5吨:吨", "5%:%", "5元:元",
  ]);
  // F3 审计 P1 回归：零点零五毫米/八点零五元/一点零五倍/三点零五%/负三点零五/零点零零一/三点零五六等必须解析为小数且不截断尾数
  assert.deepEqual(extractCanonicalNumbers("误差零点零五毫米").map(x => `${x.canonical}:${x.unit}`), ["0.05毫米:毫米"]);
  assert.deepEqual(extractCanonicalNumbers("单价八点零五元").map(x => `${x.canonical}:${x.unit}`), ["8.05元:元"]);
  assert.deepEqual(extractCanonicalNumbers("提升一点零五倍").map(x => `${x.canonical}:${x.unit}`), ["1.05倍:倍"]);
  assert.deepEqual(extractCanonicalNumbers("利率三点零五%").map(x => `${x.canonical}:${x.unit}`), ["3.05%:%"]);
  assert.deepEqual(extractCanonicalNumbers("负三点零五").map(x => `${x.canonical}:${x.unit}`), ["-3.05:"]);
  assert.deepEqual(extractCanonicalNumbers("零点零零一").map(x => `${x.canonical}:${x.unit}`), ["0.001:"]);
  assert.deepEqual(extractCanonicalNumbers("三点零五六").map(x => `${x.canonical}:${x.unit}`), ["3.056:"]);
  assert.deepEqual(extractCanonicalNumbers("八点零五").map(x => `${x.canonical}:${x.unit}`), ["8.05:"]);
  assert.deepEqual(extractCanonicalNumbers("八点零五分").map(x => `${x.canonical}:${x.unit}`), ["08:05:time"]);
  assert.deepEqual(extractCanonicalNumbers("8点05分").map(x => `${x.canonical}:${x.unit}`), ["08:05:time"]);
  assert.deepEqual(extractCanonicalNumbers("八点一刻到八点三刻").map(x => `${x.canonical}:${x.unit}`), ["08:15:time", "08:45:time"]);
  assert.deepEqual(extractCanonicalNumbers("6点整").map(x => `${x.canonical}:${x.unit}`), ["06:00:time"]);
  assert.deepEqual(extractCanonicalNumbers("八点半公司开会，八点半人员到齐，八点半天气预报").map(x => `${x.canonical}:${x.unit}`), [
    "08:30:time", "08:30:time", "08:30:time",
  ], "半/整/刻后接正常汉字（公司/人员/天气）绝不得被误拦丢时刻");
  // G3 回归：无“分”纯中文 11..59 与上游 ASR 一致识别为时刻；无“分”单独十及后接单位/金额/百分比/倍/分钟不误作时刻
  assert.deepEqual(extractCanonicalNumbers("第一趟车八点三十发车，我们九点二十五出发，八点十五见").map(x => `${x.canonical}:${x.unit}`), [
    "08:30:time", "09:25:time", "08:15:time",
  ]);
  assert.equal(extractCanonicalNumbers("八点十").some(x => x.unit === "time"), false, "八点十无分不强认时刻");
  assert.equal(extractCanonicalNumbers("三点二十五元，三点二十五%，三点二十五倍，三点十二毫米，八点三十分钟").some(x => x.unit === "time"), false, "后接金额/百分比/倍/毫米/分钟不误作时刻");
  assert.deepEqual(extractCanonicalNumbers("一个普通样本一半时间"), [], "孤立无单位汉字数量与口语虚词须保守过滤");

  // 2) 真实解码 QC：移除全局 numericValue 兜底放过单位错（米/吨/%/元/时间）并拦截有可靠锚点的数字互换
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-b3-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const clipPath = path.join(dir, "clean-4s.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=4",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    clipPath,
  ]);
  const facts = await probeVideoFile(clipPath);
  const localConstraints: DeliveryQcConstraints = {
    visualFramesAllowed: false,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: false,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "local_numeric_qc",
  };

  const runNumQc = async (
    expectedText: string,
    cues: Array<{ id: string; startMs: number; endMs: number; text: string }>,
    dataCards?: Array<{ id: string; startMs: number; endMs: number; label: string; value: string; unit?: string }>,
  ) => inspectDecodedFinalCut({
    filePath: clipPath,
    runId: "run-b3-qc",
    facts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    subtitles: { mode: "soft", cues, approvedOrManual: false },
    ...(dataCards ? { dataCards } : {}),
    expectedTexts: [{ kind: "dub_text", text: expectedText }],
    constraints: localConstraints,
  });

  // (2a) 等价写法应零误报（八点半↔08:30、八点五元↔8.5元、零点五元↔0.5元、负三点五度↔-3.5度、十倍↔10x、无单位字卡兼容有单位非百分比数值）
  const okEquiv = await runNumQc(
    "第一趟车八点半发车，单价八点五元，找零零点五元，冷库负三点五度，速度提升十倍，累计达到350万元。",
    [
      { id: "c1", startMs: 0, endMs: 1800, text: "第一趟车08:30发车，单价8.5元，找零0.5元" },
      { id: "c2", startMs: 1900, endMs: 3800, text: "冷库-3.5度，速度提升10x，累计350万元" },
    ],
    [{ id: "d1", startMs: 500, endMs: 1500, label: "累计营收", value: "350万" }],
  );
  assert.equal(okEquiv.defects.some(d => d.code === "subtitle_number_mismatch" || d.code === "data_card_number_mismatch"), false, "等价时刻/口语小数/负数/倍数与合理无单位字卡不应误报");

  // (2b) 单位错与正负相反（米/吨/%/元/时间/倍/-3.5% vs 3.5%/负三点五度 vs 3.5度）全部拦截
  for (const [label, expected, wrongCue] of [
    ["米误作吨", "桥体全长5米", "桥体全长5吨"],
    ["米误作百分比", "桥体全长5米", "桥体全长5%"],
    ["元误作米", "单价5元", "单价5米"],
    ["百分比缺百分号", "增长5%", "增长5"],
    ["正负相反百分比", "同比变化-3.5%", "同比变化3.5%"],
    ["正负相反中文温度", "冷库负三点五度", "冷库3.5度"],
    ["正负相反阿拉伯温度", "冷库3.5度", "冷库-3.5度"],
    ["时刻误作元", "第一趟车八点半发车", "第一趟车8.5元发车"],
    ["时刻误作分钟数510", "第一趟车八点半发车", "第一趟车510发车"],
    ["八点三十分误拆83分", "第一趟车八点三十分发车", "第一趟车83分发车"],
    ["十倍误作10元", "速度提升十倍", "速度提升10元"],
  ] as const) {
    const rep = await runNumQc(expected, [{ id: "c1", startMs: 0, endMs: 3500, text: wrongCue }]);
    assert.ok(rep.defects.some(d => d.code === "subtitle_number_mismatch"), `单位/正负/时刻错必须拦截: ${label} (${expected} vs ${wrongCue})`);
  }

  // (2c) 有可靠锚点的数字互换（同单位互换 & 字卡互换）必须拦截；无唯一锚点的共享动词短句不误报
  const swapSub = await runNumQc(
    "甲仓存粮100吨，乙仓存粮200吨。",
    [{ id: "c1", startMs: 0, endMs: 3500, text: "甲仓存粮200吨，乙仓存粮100吨。" }],
  );
  assert.ok(swapSub.defects.some(d => d.code === "subtitle_number_mismatch"), "同单位可靠锚点数字互换（甲仓/乙仓）必须拦截");

  const swapCard = await runNumQc(
    "甲仓存粮100吨，乙仓存粮200吨。",
    [{ id: "c1", startMs: 0, endMs: 3500, text: "甲仓存粮100吨，乙仓存粮200吨。" }],
    [{ id: "d1", startMs: 500, endMs: 2000, label: "甲仓存粮", value: "200", unit: "吨" }],
  );
  assert.ok(swapCard.defects.some(d => d.code === "data_card_number_mismatch"), "字卡可靠锚点数字互换必须拦截");

  const nonUniqueAnchor = await runNumQc(
    "第一年达到100吨，第二年达到200吨。",
    [{ id: "c1", startMs: 0, endMs: 3500, text: "达到200吨" }],
  );
  assert.equal(nonUniqueAnchor.defects.some(d => d.code === "subtitle_number_mismatch"), false, "共享非唯一动词“达到”省略前缀时不得误报");

  // (2d) F3 QC 假阻断回归：中文小数（零点零五毫米/八点零五元/一点零五倍/三点零五%/负三点零五/零点零零一/三点零五六）对照阿拉伯小数零假阻断；明确时刻仍拦截错值
  const okChineseDecimals = await runNumQc(
    "误差零点零五毫米，单价八点零五元，提升一点零五倍，利率三点零五%，温差负三点零五度，基准零点零零一，系数三点零五六，发车八点零五分。",
    [
      { id: "c1", startMs: 0, endMs: 1800, text: "误差0.05毫米，单价8.05元，提升1.05倍，利率3.05%" },
      { id: "c2", startMs: 1900, endMs: 3800, text: "温差-3.05度，基准0.001，系数3.056，发车08:05" },
    ],
  );
  assert.equal(okChineseDecimals.defects.some(d => d.code === "subtitle_number_mismatch"), false, "中文小数对照阿拉伯小数与明确八点零五分↔08:05 不得触发 QC 假阻断");
  const badTruncatedDecimal = await runNumQc(
    "系数三点零五六",
    [{ id: "c1", startMs: 0, endMs: 3500, text: "系数3.05" }],
  );
  assert.ok(badTruncatedDecimal.defects.some(d => d.code === "subtitle_number_mismatch"), "三点零五六 与 3.05 差异必须检出，不可截断尾数");

  // (2e) G3 QC 回归：无“分”纯中文 11..59 时刻与 HH:MM 等价零误报，且错误时刻必检出
  const okG3Times = await runNumQc(
    "第一趟车八点三十发车，我们九点二十五出发，八点十五见。",
    [{ id: "c1", startMs: 0, endMs: 3500, text: "第一趟车08:30发车，我们09:25出发，08:15见。" }],
  );
  assert.equal(okG3Times.defects.some(d => d.code === "subtitle_number_mismatch"), false, "八点三十↔08:30、九点二十五↔09:25、八点十五↔08:15 应通过 QC");

  const badG3Time = await runNumQc(
    "第一趟车八点三十发车，我们九点二十五出发，八点十五见。",
    [{ id: "c1", startMs: 0, endMs: 3500, text: "第一趟车08:30发车，我们09:35出发，08:15见。" }],
  );
  assert.ok(badG3Time.defects.some(d => d.code === "subtitle_number_mismatch"), "错误时刻 09:35 对 九点二十五 必须被 QC 拦截");
});

test("S29 WP-B [P1-2]: 源内硬切子镜头分割 + 非相邻跨文件子镜头高置信重复画面检测（且快速横移 0 误切、无重复 0 误报）", async (t: TestContext) => {
  // 1) segmentVisualFingerprintsIntoSubShots 纯函数单测：正常横移不切碎、显著源内硬切准确一分为二、边缘单帧抖动过滤
  const makePatternRgb = (scene: "A" | "B", shiftX = 0): Buffer => {
    const w = 64;
    const h = 36;
    const buf = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sx = (x + shiftX + w) % w;
        let r: number;
        let g: number;
        let b: number;
        if (scene === "A") {
          // 深蓝冷色调 + 左侧亮橙纵向结构
          r = sx >= 8 && sx < 26 && y >= 8 && y < 26 ? 225 : 24 + (y % 5) * 4;
          g = sx >= 8 && sx < 26 && y >= 8 && y < 26 ? 132 : 52 + (sx % 6) * 5;
          b = sx >= 8 && sx < 26 && y >= 8 && y < 26 ? 38 : 148 + (y % 4) * 8;
        } else {
          // 浅暖白底 + 右侧深绿横带（与 A 明显不同场景）
          r = sx >= 30 && sx < 58 && y >= 12 && y < 24 ? 32 : 210 + (sx % 4) * 5;
          g = sx >= 30 && sx < 58 && y >= 12 && y < 24 ? 148 : 206 + (y % 4) * 4;
          b = sx >= 30 && sx < 58 && y >= 12 && y < 24 ? 76 : 186;
        }
        const p = (y * w + x) * 3;
        buf[p] = Math.max(0, Math.min(255, r));
        buf[p + 1] = Math.max(0, Math.min(255, g));
        buf[p + 2] = Math.max(0, Math.min(255, b));
      }
    }
    return buf;
  };

  // (1a) 连续平移镜头（每 250ms 平移 1px）保持 1 个完整子镜头
  const smoothPanFrames = Array.from({ length: 10 }, (_, i) => ({
    timeMs: i * 250,
    fingerprint: extractVisualBandFingerprint(makePatternRgb("A", i), 64, 36),
  }));
  const smoothSubs = segmentVisualFingerprintsIntoSubShots(smoothPanFrames, 0, 2500);
  assert.equal(smoothSubs.length, 1, "连续横移镜头不应被误切碎");
  assert.equal(smoothSubs[0]!.startMs, 0);
  assert.equal(smoothSubs[0]!.endMs, 2500);

  // (1b) 切片内含 1 处显著硬切（0..1.5s 场景 A -> 1.5..3.5s 场景 B）拆成 2 个有效子镜头
  const mixedFrames = [
    ...Array.from({ length: 6 }, (_, i) => ({
      timeMs: 1000 + i * 250,
      fingerprint: extractVisualBandFingerprint(makePatternRgb("A", i), 64, 36),
    })),
    ...Array.from({ length: 8 }, (_, i) => ({
      timeMs: 2500 + i * 250,
      fingerprint: extractVisualBandFingerprint(makePatternRgb("B", i), 64, 36),
    })),
  ];
  const splitSubs = segmentVisualFingerprintsIntoSubShots(mixedFrames, 1000, 4500);
  assert.equal(splitSubs.length, 2, "跨源内硬切切片必须准确拆分为 2 个原子子镜头");
  assert.equal(splitSubs[0]!.subShotIndex, 1);
  assert.equal(splitSubs[1]!.subShotIndex, 2);
  assert.ok(splitSubs[0]!.durationMs >= 700 && splitSubs[1]!.durationMs >= 700);
  assert.ok(splitSubs[1]!.startMs >= 2250 && splitSubs[1]!.startMs <= 2500);

  // (1c) 切片开头 1 帧边缘抖动（<700ms 且仅 1 帧）被过滤，不产生伪子镜头
  const edgeGlitchFrames = [
    { timeMs: 0, fingerprint: extractVisualBandFingerprint(makePatternRgb("A", 0), 64, 36) },
    ...Array.from({ length: 7 }, (_, i) => ({
      timeMs: 250 + i * 250,
      fingerprint: extractVisualBandFingerprint(makePatternRgb("B", i), 64, 36),
    })),
  ];
  const glitchSubs = segmentVisualFingerprintsIntoSubShots(edgeGlitchFrames, 0, 2000);
  assert.equal(glitchSubs.length, 1, "单帧切点边缘残留必须被过滤，不形成无效子镜头");

  // 2) 真实 FFmpeg 解码端到端测试：
  //    #1 (0..4.0s) 为单一时间线切片但内部 1.8s 含源内硬切（前 1.8s 场景 A，后 2.2s 场景 B 快速横移）；
  //    #2 (4.0..5.6s) 独立场景 C；
  //    #3 (5.6..7.8s) 跨文件重播场景 B（叠加顶角卡与底字幕）。
  //    预期：子镜头分割后精准检出 #1 子镜头 #2 与 #3 重复，进入 actionableDefects 且携带精准子镜头时段与修补建议。
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-s29-subshot-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const repeatVideo = path.join(dir, "subshot-crossfile-repeat.mp4");
  const sceneA = "color=c=0x1e3a8a:s=480x180:r=24:d=1.8,drawbox=x=50:y=42:w=96:h=96:color=0xf97316:t=fill,drawbox=x=210:y=56:w=110:h=68:color=0xfacc15:t=fill,crop=320:180:x='min(120,t*48)':y=0";
  const sceneB = "color=c=0xcbd5e1:s=440x180:r=24:d=2.2,drawbox=x=70:y=48:w=78:h=86:color=0x0f766e:t=fill,drawbox=x=180:y=44:w=88:h=90:color=0x1d4ed8:t=fill,drawbox=x=305:y=52:w=80:h=78:color=0x15803d:t=fill,crop=320:180:x='min(100,t*42)':y=0";
  const sceneC = "color=c=0x3b0764:s=480x180:r=24:d=1.6,drawbox=x=110:y=38:w=140:h=102:color=0xec4899:t=fill,crop=320:180:x='max(0,120-t*50)':y=0";
  const sceneBWithOverlay = `${sceneB},drawbox=x=10:y=8:w=88:h=34:color=0x09090b:t=fill,drawbox=x=20:y=146:w=280:h=26:color=0xffffff:t=fill`;
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", sceneA,
    "-f", "lavfi", "-i", sceneB,
    "-f", "lavfi", "-i", sceneC,
    "-f", "lavfi", "-i", sceneBWithOverlay,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=7.8",
    "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
    "-map", "[v]", "-map", "4:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    repeatVideo,
  ]);
  const repeatFacts = await probeVideoFile(repeatVideo);
  const constraints: DeliveryQcConstraints = {
    visualFramesAllowed: false,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: false,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "s29_subshot_repeat_test",
  };
  const repeatReport = await inspectDecodedFinalCut({
    filePath: repeatVideo,
    runId: "run-s29-subshot-repeat",
    facts: repeatFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1-composite", kind: "video", timelineStartMs: 0, timelineEndMs: 4000, durationMs: 4000, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-composite", originalGain: 0, sourceHasAudio: false },
      { shotIndex: 2, segmentId: "seg-2-cutaway", kind: "video", timelineStartMs: 4000, timelineEndMs: 5600, durationMs: 1600, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "blob-c", originalGain: 0, sourceHasAudio: false },
      { shotIndex: 3, segmentId: "seg-3-replay", kind: "video", timelineStartMs: 5600, timelineEndMs: 7800, durationMs: 2200, inputSlot: 2, sourceStartMs: 0, sourceBlobDigest: "blob-b-single", originalGain: 0, sourceHasAudio: false },
    ],
    constraints,
  });
  const subRepeat = repeatReport.defects.find(d => d.code === "repeated_visual");
  assert.ok(subRepeat, `跨越源内硬切后的跨文件子镜头重播必须检出 repeated_visual，实际: ${JSON.stringify(repeatReport.defects)}`);
  assert.equal(subRepeat.shotIndex, 3);
  assert.equal(subRepeat.severity, "warning");
  assert.equal(subRepeat.fixability, "free_patch");
  assert.ok(repeatReport.actionableDefects.some(d => d.code === "repeated_visual"), "子镜头重复必须进入 actionableDefects 触发自动返修提醒");
  assert.match(subRepeat.evidence, /firstShot=1,firstSub=\d+-\d+ms,secondShot=3,secondSub=\d+-\d+ms/);
  assert.match(subRepeat.evidence, /subShotSplit=1/);
  assert.match(subRepeat.evidence, /highConfidence=1/);
  assert.match(subRepeat.message, /子镜头 #2/);
  assert.match(subRepeat.suggestedAction ?? "", /截断前段第 1 镜|替换后段/);

  // 3) 无重复对照：3 段完全不同场景（含快速横移）应 0 误报 repeated_visual
  const cleanVideo = path.join(dir, "clean-distinct-three.mp4");
  const sceneD = "color=c=0x064e3b:s=480x180:r=24:d=2.2,drawbox=x=40:y=60:w=160:h=60:color=0xfef08a:t=fill,crop=320:180:x='min(140,t*56)':y=0";
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", sceneA,
    "-f", "lavfi", "-i", sceneB,
    "-f", "lavfi", "-i", sceneC,
    "-f", "lavfi", "-i", sceneD,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=7.8",
    "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
    "-map", "[v]", "-map", "4:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    cleanVideo,
  ]);
  const cleanFacts = await probeVideoFile(cleanVideo);
  const cleanReport = await inspectDecodedFinalCut({
    filePath: cleanVideo,
    runId: "run-s29-clean-distinct",
    facts: cleanFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1-ab", kind: "video", timelineStartMs: 0, timelineEndMs: 4000, durationMs: 4000, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-ab", originalGain: 0, sourceHasAudio: false },
      { shotIndex: 2, segmentId: "seg-2-c", kind: "video", timelineStartMs: 4000, timelineEndMs: 5600, durationMs: 1600, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "blob-c", originalGain: 0, sourceHasAudio: false },
      { shotIndex: 3, segmentId: "seg-3-d", kind: "video", timelineStartMs: 5600, timelineEndMs: 7800, durationMs: 2200, inputSlot: 2, sourceStartMs: 0, sourceBlobDigest: "blob-d", originalGain: 0, sourceHasAudio: false },
    ],
    constraints,
  });
  assert.equal(
    cleanReport.defects.some(d => d.code === "repeated_visual"),
    false,
    `无重复 3 段视频应 0 误报 repeated_visual，实际: ${JSON.stringify(cleanReport.defects)}`,
  );
});

test("S29 WP-B Audit [P1-3 & P2-5]: 展平全局原子子镜头覆盖相邻切片 j=i+1 与同切片 A->B->A 重播，且 isLipSpeakerSegment 细化至子镜头粒度", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-s29-audit-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const sceneA = "color=c=0x1e3a8a:s=480x180:r=24:d=2.0,drawbox=x=50:y=42:w=96:h=96:color=0xf97316:t=fill,drawbox=x=210:y=56:w=110:h=68:color=0xfacc15:t=fill,crop=320:180:x='min(120,t*45)':y=0";
  const sceneB = "color=c=0xcbd5e1:s=440x180:r=24:d=2.0,drawbox=x=70:y=48:w=78:h=86:color=0x0f766e:t=fill,drawbox=x=180:y=44:w=88:h=90:color=0x1d4ed8:t=fill,drawbox=x=305:y=52:w=80:h=78:color=0x15803d:t=fill,crop=320:180:x='min(100,t*40)':y=0";
  const sceneC = "color=c=0x3b0764:s=480x180:r=24:d=1.8,drawbox=x=110:y=38:w=140:h=102:color=0xec4899:t=fill,crop=320:180:x='max(0,120-t*48)':y=0";
  const sceneAWithOverlay = `${sceneA},drawbox=x=10:y=8:w=84:h=32:color=0x09090b:t=fill,drawbox=x=20:y=146:w=280:h=26:color=0xffffff:t=fill`;
  const sceneBWithOverlay = `${sceneB},drawbox=x=10:y=8:w=84:h=32:color=0x09090b:t=fill,drawbox=x=20:y=146:w=280:h=26:color=0xffffff:t=fill`;

  const baseConstraints: DeliveryQcConstraints = {
    visualFramesAllowed: false,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: false,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "s29_audit_subshot_aba_test",
  };

  // (1) [P1-3] 相邻时间线切片 j = i + 1：Seg #1 [A (0..2s), B (2..4s)] 后紧接 Seg #2 [A (4..6s)]，构成 A -> B -> A 跨文件隔镜重播
  const adjAbaVideo = path.join(dir, "adj-composite-aba.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", sceneA,
    "-f", "lavfi", "-i", sceneB,
    "-f", "lavfi", "-i", sceneAWithOverlay,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6.0",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    adjAbaVideo,
  ]);
  const adjAbaFacts = await probeVideoFile(adjAbaVideo);
  const adjAbaReport = await inspectDecodedFinalCut({
    filePath: adjAbaVideo,
    runId: "run-s29-adj-aba",
    facts: adjAbaFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1-ab", kind: "video", timelineStartMs: 0, timelineEndMs: 4000, durationMs: 4000, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-ab", originalGain: 0, sourceHasAudio: false },
      { shotIndex: 2, segmentId: "seg-2-a-replay", kind: "video", timelineStartMs: 4000, timelineEndMs: 6000, durationMs: 2000, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "blob-a-single", originalGain: 0, sourceHasAudio: false },
    ],
    constraints: baseConstraints,
  });
  const adjAbaRepeat = adjAbaReport.defects.find(d => d.code === "repeated_visual");
  assert.ok(adjAbaRepeat, `相邻复合切片 j=i+1 构成 A->B->A 必须 100% 检出 repeated_visual，实际: ${JSON.stringify(adjAbaReport.defects)}`);
  assert.equal(adjAbaRepeat.shotIndex, 2);
  assert.match(adjAbaRepeat.evidence, /firstShot=1,firstSub=\d+-\d+ms,secondShot=2,secondSub=\d+-\d+ms/);
  assert.match(adjAbaRepeat.evidence, /subShotSplit=1/);
  assert.ok(adjAbaReport.actionableDefects.some(d => d.code === "repeated_visual"));

  // (2) [P1-3] 同一复合切片 j === i 内部跨越两处硬切构成 A -> B -> A（单段 0..6s）
  const intraAbaReport = await inspectDecodedFinalCut({
    filePath: adjAbaVideo,
    runId: "run-s29-intra-aba",
    facts: adjAbaFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1-aba", kind: "video", timelineStartMs: 0, timelineEndMs: 6000, durationMs: 6000, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-aba", originalGain: 0, sourceHasAudio: false },
    ],
    constraints: baseConstraints,
  });
  const intraAbaRepeat = intraAbaReport.defects.find(d => d.code === "repeated_visual");
  assert.ok(intraAbaRepeat, `同一长切片内部 A->B->A 跨越两处源内硬切必须检出 repeated_visual，实际: ${JSON.stringify(intraAbaReport.defects)}`);
  assert.equal(intraAbaRepeat.shotIndex, 1);
  assert.match(intraAbaRepeat.evidence, /firstShot=1,firstSub=\d+-\d+ms,secondShot=1,secondSub=\d+-\d+ms/);
  assert.ok(intraAbaRepeat.startMs >= 3700, `重复段起点应定位到子镜头 #3（约 4s），实际: ${intraAbaRepeat.startMs}`);

  // (3) [P2-5] isLipSpeakerSegment 细化至子镜头粒度：
  //     Seg #1 (0..4.0s) 前 2.0s 主讲人(sceneA) + 后 2.0s 越过源内硬切带出 B-roll(sceneB)；
  //     Seg #2 (4.0..5.8s) 异景(sceneC)；
  //     Seg #3 (5.8..7.8s) 独立 B-roll(sceneBWithOverlay，与 Seg #1 子镜头 #2 重复)；
  //     Seg #4 (7.8..9.8s) 单镜主讲人(sceneA，含活跃 lipSync，不得与 Seg #1 主讲人误报重复)。
  const lipSubVideo = path.join(dir, "lip-subshot-granularity.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", sceneA,
    "-f", "lavfi", "-i", sceneB,
    "-f", "lavfi", "-i", sceneC,
    "-f", "lavfi", "-i", sceneBWithOverlay,
    "-f", "lavfi", "-i", sceneA,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=9.8",
    "-filter_complex", "[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0[v]",
    "-map", "[v]", "-map", "5:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    lipSubVideo,
  ]);
  const lipSubFacts = await probeVideoFile(lipSubVideo);
  const lipTimeline: DeliveryQcTimelineSegment[] = [
    { shotIndex: 1, segmentId: "seg-1-host-broll", kind: "video", timelineStartMs: 0, timelineEndMs: 4000, durationMs: 4000, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-host-broll", originalGain: 0, sourceHasAudio: false },
    { shotIndex: 2, segmentId: "seg-2-cutaway", kind: "video", timelineStartMs: 4000, timelineEndMs: 5800, durationMs: 1800, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "blob-c", originalGain: 0, sourceHasAudio: false },
    { shotIndex: 3, segmentId: "seg-3-broll-dup", kind: "video", timelineStartMs: 5800, timelineEndMs: 7800, durationMs: 2000, inputSlot: 2, sourceStartMs: 0, sourceBlobDigest: "blob-b-dup", originalGain: 0, sourceHasAudio: false },
    { shotIndex: 4, segmentId: "seg-4-host-end", kind: "video", timelineStartMs: 7800, timelineEndMs: 9800, durationMs: 2000, inputSlot: 3, sourceStartMs: 0, sourceBlobDigest: "blob-host-end", originalGain: 0, sourceHasAudio: false },
  ];

  // (3a) 活跃 lipSync 时间窗仅覆盖 Seg #1 前半主讲人子镜头（0..2000ms）与 Seg #4（7800..9800ms）
  const narrowLipReport = await inspectDecodedFinalCut({
    filePath: lipSubVideo,
    runId: "run-s29-lip-subshot-narrow",
    facts: lipSubFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: lipTimeline,
    lipSync: {
      authorized: true,
      authMode: "turn",
      sourceMessageCount: 1,
      identityConstraint: "reference_image",
      segments: [
        { segmentIndex: 0, status: "applied", startMs: 0, endMs: 2000, activeFrames: 48, protectedFrames: 0, mouthRoi: { x: 120, y: 90, width: 60, height: 40 } },
        { segmentIndex: 3, status: "applied", startMs: 7800, endMs: 9800, activeFrames: 48, protectedFrames: 0, mouthRoi: { x: 120, y: 90, width: 60, height: 40 } },
      ],
    },
    constraints: baseConstraints,
  });
  const narrowRepeats = narrowLipReport.defects.filter(d => d.code === "repeated_visual");
  assert.equal(narrowRepeats.length, 1, `仅应检出越切 B-roll 重复（第 3 镜），且单镜主讲人（第 4 镜）必须继续豁免，实际: ${JSON.stringify(narrowRepeats)}`);
  assert.equal(narrowRepeats[0]!.shotIndex, 3);
  assert.match(narrowRepeats[0]!.evidence, /firstShot=1,firstSub=\d+-\d+ms,secondShot=3/);

  // (3b) lipSync 回执按父切片覆盖整段 0..4000ms（partial_fallback，跨越源内硬切切出异景 B-roll）与 Seg #4（7800..9800ms）：
  //      越切出的 B-roll 子镜头仍不得被父切片豁免掩盖，且单镜主讲人 Seg #4 仍保持豁免不误报。
  const fullParentLipReport = await inspectDecodedFinalCut({
    filePath: lipSubVideo,
    runId: "run-s29-lip-subshot-full",
    facts: lipSubFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: lipTimeline,
    lipSync: {
      authorized: true,
      authMode: "turn",
      sourceMessageCount: 1,
      identityConstraint: "reference_image",
      segments: [
        { segmentIndex: 0, status: "partial_fallback", startMs: 0, endMs: 4000, activeFrames: 48, protectedFrames: 48, mouthRoi: { x: 120, y: 90, width: 60, height: 40 } },
        { segmentIndex: 3, status: "applied", startMs: 7800, endMs: 9800, activeFrames: 48, protectedFrames: 0, mouthRoi: { x: 120, y: 90, width: 60, height: 40 } },
      ],
    },
    constraints: baseConstraints,
  });
  const fullParentRepeats = fullParentLipReport.defects.filter(d => d.code === "repeated_visual");
  assert.equal(fullParentRepeats.length, 1, `父切片跨源内硬切含 B-roll 子镜头时，不得整段豁免导致漏检第 3 镜重复，实际: ${JSON.stringify(fullParentRepeats)}`);
  assert.equal(fullParentRepeats[0]!.shotIndex, 3);
  assert.match(fullParentRepeats[0]!.evidence, /firstShot=1,firstSub=\d+-\d+ms,secondShot=3/);
});
