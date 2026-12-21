import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, getSystemMessageText, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import {
  detectFullFilmDelegation,
  isContinuationCancelOrDefer,
  isExplicitInstructionChange,
  isPureStatusInquiry,
} from "../src/server/agent/director/delegation-intent.js";
import {
  CONTINUATION_ACTIVE_TOOLS,
  armProposalContinuation,
  bindContinuationToRun,
  classifyUserMessageForContinuation,
  enqueueContinuationOnRunTerminal,
  evaluateLaterUserMessages,
  getContinuationForProposal,
  getContinuationForRun,
  handleUserMessageForContinuations,
  isFlowRunAuthorizedByContinuation,
  mapContinuationToAutoEditDetail,
  markInterruptedContinuation,
  reconcileDirectorContinuations,
  requireLiveContinuation,
  resolveQueuedContinuationForClaim,
  startContinuationTurn,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import { buildInstructionFacts, type InstructionFacts } from "../src/server/agent/instruction-facts.js";
import { digestOf } from "../src/server/agent/util.js";
import { claimNextRequest, emptyReferences, insertMessage, nextSeq } from "../src/server/agent/conversation-store.js";
import { CreativeRunner, CREATIVE_TOOL_NAMES } from "../src/server/agent/creative-runner.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { AgentError, AgentToolError } from "../src/server/agent/errors.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import type { WorkReviewConfirmation } from "../src/shared/agent/generated/contracts.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { hasExplicitFlowEditInstruction } from "../src/server/agent/flow-edit-intent.js";
import {
  FlowMediaPort,
  flowQuoteInputDigest,
  type FlowBrowserClient,
  type FlowCreateTaskRequest,
  type FlowQuoteRequest,
} from "../src/server/agent/flow-browser-media.js";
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
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
const flowModel = flowVideoBinding(flowProfile, "test-flow");
const ownerId = "local-owner";

let seq = 0;
const cmd = () => `cmd-dir-${++seq}`;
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

function createMockFlowClient(dir: string) {
  const quotes: FlowQuoteRequest[] = [];
  const creates: FlowCreateTaskRequest[] = [];
  const queries: string[] = [];
  const downloads: string[] = [];
  const client: FlowBrowserClient = {
    async quote(req) {
      const n = quotes.push(req);
      return {
        channel: req.channel,
        quoteId: `quote-${n}`,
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
      queries.push(attemptId);
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "succeeded" };
    },
    async cancelTask(attemptId) {
      return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "cancelled" };
    },
    async downloadMedia(attemptId) {
      downloads.push(attemptId);
      const index = creates.findIndex(req => req.attemptId === attemptId);
      const finalFile = path.join(dir, `flow-clip-${index}-${downloads.length}.mp4`);
      const color = index % 2 === 0 ? "red" : "blue";
      const freq = index % 2 === 0 ? 440 : 880;
      await exec("ffmpeg", [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", `color=c=${color}:s=1280x720:r=24:d=15`,
        "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=15`,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", finalFile,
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
  return { client, quotes, creates, queries, downloads };
}

async function openDirectorRuntime(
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
        configurationRevisionId: "director-test",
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

// —— 1. 完整成片委托意图与护栏（含主控首轮 8 条黑盒用例 + 后期 patch 意图） ——

test("detectFullFilmDelegation 放行自然完整成片委托并严拦历史对比/延后/普通Flow/疑问/条件", () => {
  const positives = [
    "帮我做一条完整的宣传片，配音字幕音乐你都搞定",
    "给我做一条 90 秒的企业宣传片，素材来源你自己考虑。最后我要一条完整的高清视频。",
    "用 Flow 做20秒，出好后直接帮我合并成片，不用等我",
    "用Flow，全权委托你做成一条20秒的成片",
    "素材我上传了，剪辑配音渲染都交给你，直接给我成片",
    "请你把视频从生成到剪辑全部搞定，最后给我完整视频",
    "只用免费素材，直接做完整成片，配音、字幕、音乐你来选，全权交给你",
    "全权委托你用Flow做一条20秒横屏完整成片，出片后自动接续本地合并交付",
    "全权委托你用 Flow 做一条 10 秒的完整横屏成片。傍晚，一辆红色缆车缓缓穿过弥漫薄雾的松林，镜头平稳跟随，无人、无字，保留环境声。原片生成后直接帮我剪到 10 秒给我看，不用等我。",
    "做个15秒的完整成片吧，生成和剪辑都由你来，先用现有素材",
    "就按刚才的脚本，出好原片后直接帮我合并到20秒，不用等我",
    "I fully delegate the complete final film to you; once clips finish automatically assemble and deliver the final cut.",
    // W0 联调复现及通用变体：历史词仅修饰既有素材、片内讲解员/讲解词/介绍名词、明确直接合成并交付完整成片
    "全权委托你用 Flow 生成一段 15 秒主角镜头，完成后直接和刚才导入的昨日已冻结展厅空镜剪成一条完整的横屏成片并自动混剪交付。",
    "用刚才的片子加个配音，剪成好一点的完整成片再给我。",
    "把这些人物原片、展厅和工厂画面剪成一条约90秒的横屏1080p企业参观导览，直接交完整可继续修改的成片。按附图中讲解员的衣服，讲解词按下文。",
    "用这些素材做90秒导览，直接交可继续修改的成片。",
    "做完直接发我完整成片。",
    "用这些素材做90秒导览，不要配乐，直接交可继续修改的成片。",
    "把上次生成的三段原片和刚才上传的配音直接剪成完整成片，全部交给你。",
    "把昨天的素材和前天录的配音直接交可继续修改的成片。",
    "把产品介绍和瑜伽教练演示画面剪成一条30秒的完整成片再给我。",
    // 长稿附带脚本/台词界限 + 片内“在……之前”时间状语：台词不打断指令区委托，不误切前面委托
    "把这些素材剪成一条约90秒的横屏企业导览，直接交完整可继续修改的成片。讲解词按下文。可以用本次素材的缩略图看画。\n讲解稿\n大家好。在正式参观之前，请允许我向各位介绍我们公司。",
    "用这些素材做90秒企业导览，直接交可继续修改的成片。旁白如下：\n大家好！在走进工厂之前，您是否好奇这条产线如何运转？如果感兴趣，请随我一起参观。",
    "把这些素材剪成一条30秒的完整成片再给我。讲解词如下：\n```\n在正式开场之前，每5秒即可完成一次质检，为什么这么快？\n```",
    "在片尾之前加上这段展厅画面，剪成一条30秒的完整成片再给我。",
  ];
  for (const text of positives) {
    const verdict = detectFullFilmDelegation(text);
    assert.equal(verdict.delegated, true, `expected delegated=true for: ${text} (reason=${verdict.reason})`);
  }
  assert.equal(detectFullFilmDelegation("给我做一条 90 秒的企业宣传片，素材来源你自己考虑。最后我要一条完整的高清视频。").targetDurationSeconds, 90);
  assert.equal(detectFullFilmDelegation("用 Flow 做20秒，出好后直接帮我合并成片，不用等我").targetDurationSeconds, 20);
  assert.equal(
    detectFullFilmDelegation("全权委托你用 Flow 做一条 10 秒的完整横屏成片。傍晚，一辆红色缆车缓缓穿过弥漫薄雾的松林，镜头平稳跟随，无人、无字，保留环境声。原片生成后直接帮我剪到 10 秒给我看，不用等我。").targetDurationSeconds,
    10,
  );
  assert.equal(detectFullFilmDelegation("做个15秒的完整成片吧，生成和剪辑都由你来，先用现有素材").targetDurationSeconds, 15);
  assert.equal(detectFullFilmDelegation("就按刚才的脚本，出好原片后直接帮我合并到20秒，不用等我").targetDurationSeconds, 20);
  assert.equal(
    detectFullFilmDelegation("把这些人物原片、展厅和工厂画面剪成一条约90秒的横屏1080p企业参观导览，直接交完整可继续修改的成片。按附图中讲解员的衣服，讲解词按下文。").targetDurationSeconds,
    90,
  );
  assert.equal(
    detectFullFilmDelegation("用这些素材做90秒导览，直接交可继续修改的成片。").targetDurationSeconds,
    90,
  );
  assert.equal(
    detectFullFilmDelegation("把这些素材剪成一条约90秒的横屏企业导览，直接交完整可继续修改的成片。讲解词按下文。可以用本次素材的缩略图看画。\n讲解稿\n大家好。在正式参观之前，请允许我向各位介绍我们公司。").targetDurationSeconds,
    90,
  );
  assert.equal(
    detectFullFilmDelegation("把这些素材剪成一条30秒的完整成片再给我。讲解词如下：\n```\n在正式开场之前，每5秒即可完成一次质检，为什么这么快？\n```").targetDurationSeconds,
    30,
  );

  const negatives = [
    // 主控首轮/V2点名的高危误放句：历史对比、延后暂缓、明确禁止自动剪辑
    "上次全权委托你做成片，这次只要两段原片",
    "先别着急剪，之后全权交给你做成片",
    "不允许自动剪辑或合并，其他都交给你，最终给我完整成片",
    // 历史回忆（修饰委托/过去动作而非当前素材输入，且“本次”在历史之前不得误放）必须继续拦截
    "上次全权委托你做成完整成片",
    "上次的方案里全权委托你做成完整成片",
    "上次把片子加个配音剪成完整成片给我",
    "上次你把刚才上传的片子剪成完整成片了",
    "用本次素材，上次全权委托你做成完整成片。",
    "我昨天请你直接交完整成片。",
    "前天让你直接发我完整成片。",
    "他想要我做一部完整影片，昨天跟我说做完直接发我完整成片。",
    "他跟我说做完直接发我完整成片。",
    "老板对我说直接交完整成片。",
    // 脚本/代码块中的委托绝不能产生授权；脚本后追加的确认/否定/只生成护栏必须保留
    "请帮我检查下面讲解稿是否有错别字。\n讲解稿\n大家好，全权委托你用 Flow 生成并直接交完整成片。",
    "帮我润色这段文字：\n```\n全权委托你直接交完整成片，不用等我。\n```",
    "把这些素材剪成一条约90秒的企业导览，直接交完整可继续修改的成片。讲解词按下文。\n讲解稿\n大家好。在正式参观之前，请允许我向各位介绍我们公司。\n\n先给我原片确认后再剪。",
    "把这些素材剪成一条约90秒的企业导览，直接交完整可继续修改的成片。讲解词按下文。\n讲解稿\n大家好。\n\n不要自动剪辑，等我确认。",
    "把这些素材剪成一条约90秒的企业导览，直接交完整可继续修改的成片。讲解词按下文。\n讲解稿\n大家好。\n\n只要两段原片。",
    "把这些素材直接交完整成片可以吗？\n讲解稿\n大家好。",
    // 真正教学/咨询/建议/转述必须继续拦截
    "帮我讲解一下全权委托怎么做成完整成片",
    "请给我讲解全权委托的流程",
    "教我怎么把原片自动合并成完整成片",
    "请介绍一下自动剪成完整成片",
    "给我提个建议，怎么直接交完整成片",
    // 延后确认、只生成原片、泛称普通视频、否定、问句结合素材定语仍必须拦截
    "先用刚才的片子加个配音，等我听完确认再剪成完整成片给我",
    "把这些人物原片、展厅和工厂画面剪成一条约90秒的导览，先给我选段建议，确认后再渲染成完整成片",
    "用刚才的片子直接生成两条原片给我",
    "用 Flow 直接给我一条15秒视频",
    "不要直接交可继续修改的成片",
    "不要直接交完整成片",
    "能不能把刚才的片子加个配音剪成完整成片给我",
    // 前置审批/待审阅门禁（通用拦截确认/过目/审核再继续）
    "全权交给你制作完整成片。提示：先给我镜头列表，确认再继续",
    "全权委托你做完整成片，审核通过才继续下一步",
    "全权交给你做成片，但每步都要先核对再推进",
    // 普通 20s / 5s Flow 原片请求（保持既有先交原片规则）
    "做20秒Flow横屏，晨光下的海湾一艘红帆船向右驶去",
    "就按刚才的脚本做20秒",
    "做5秒Flow竖屏，晨光下的海湾剪成5秒。",
    "帮我用 Flow 生成两条15秒原片",
    "出好原片后先发我看下，确认再合并到20秒",
    // 疑问、条件、延后、取消、转述、引文、先小样
    "如果我全权委托，出片后会自动剪成完整成片吗？",
    "生成完会自动合并成完整成片吗",
    "如果第一镜满意就自动合并成20秒完整成片",
    "先生成两条15秒原片，之后再合并成片",
    "先出个小样看看，没问题再做成完整成片",
    "不要自动接续，出片后等我确认",
    "他说上次全权委托做成完整成片",
    "文档里写着「全权委托自动剪成完整成片」",
    "帮我写一份全权委托做成完整成片的方案",
    "看看进度，先别剪",
  ];
  for (const text of negatives) {
    const verdict = detectFullFilmDelegation(text);
    assert.equal(verdict.delegated, false, `expected delegated=false for: ${text}`);
  }

  assert.equal(isContinuationCancelOrDefer("先别着急剪，等我看完原片"), true);
  assert.equal(isContinuationCancelOrDefer("取消自动接续"), true);
  assert.equal(isContinuationCancelOrDefer("不用等我，直接合并成片"), false);
  assert.equal(isPureStatusInquiry("看看进度"), true);
  assert.equal(isPureStatusInquiry("原片好了吗？"), true);
  assert.equal(isPureStatusInquiry("看看进度，先别剪"), false);
  assert.equal(isPureStatusInquiry("改成10秒竖屏"), false);
});

test("hasExplicitFlowEditInstruction 放行带标题/英文素材名/换镜自然语句与后期 patch，严拦建议/未授权/等确认", () => {
  for (const text of [
    "请现在把这条 Flow 咖啡原片和已采用的 Coffee Cup 图剪辑合并成 12 秒，1.5 秒处接入 voice.mp3 旁白，配乐用 daybreak.wav，片头加一张“晨间咖啡”的字卡，给我审片。",
    "把这些合并成片",
    "用第一条原片替换第2镜，保留对白",
    "这里改成刚才生成的那个镜头，保留配音和音乐",
    "请按原目标剪辑合并「海湾红帆」（引用：原片 1 v1、原片 2 v1）",
    "把第2镜画面换成这张图，保留原声",
    "第2镜画面换成这段新素材",
    "换背景音乐为这首纯音乐",
    "加上字幕和字卡",
    "把背景音乐去掉",
    "调低背景音乐音量",
    "Replace shot 2 visuals with this clip and keep original audio",
  ]) {
    assert.equal(hasExplicitFlowEditInstruction(text), true, `expected true for edit/patch: ${text}`);
  }
  for (const text of [
    "先给建议",
    "还没让你剪",
    "等确认",
    "等我确认后再合并",
    "请按原目标剪辑合并「海湾红帆」（引用：原片 1 v1），先给出剪辑方案与费用/耗时说明，确认后再开始渲染：",
    "先别把这里改成刚才生成的那个镜头",
    "不要替换第2镜",
    "用第一条原片替换第2镜怎么样？",
    "能把第2镜画面换成这张图吗？",
    "先别换背景音乐，等我看完",
    "全权委托你用Flow做一条20秒完整成片",
    "上次全权委托你做成片，这次只要两段原片",
  ]) {
    assert.equal(hasExplicitFlowEditInstruction(text), false, `expected false for: ${text}`);
  }
});

// —— 2. 端到端主动接续闭环（真实 Pi + Flow 20s 分单 + 获授权运行 + 幂等唤醒 + 本地免费 FFmpeg 混剪交付） ——

test("明确完整成片委托：Flow 20s 确认出片后幂等唤醒 Pi，从 read_run 本地免费混剪交付且不伪造用户发言或新增费用", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cont-e2e-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-15T10:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  let workId = "";
  let triggerRunId = "";
  let continuationTurnCount = 0;
  let capturedForbiddenErrors: string[] = [];

  const runtime = await openDirectorRuntime(dir, mock.client, clock, [
    // 回合 1：先 start_work
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "海湾红帆成片" })]),
    // 回合 1：再 prepare_production（Flow 20s 纯原片提案，不带 render）
    ctx => {
      const state = parseFrameState(ctx)!;
      const works = state.works as { id: string }[];
      workId = works[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "海湾红帆 20 秒",
          purpose: "draft",
          scope: "按全权委托生成两段海湾原片",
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
            inputs: [{ kind: "text", text: "晨光海湾白船红帆向右航行。\n镜头1：从码头滑出。\n镜头2：掠过灯塔。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("已准备好 20 秒 Flow 提案，请确认制作。"),

    // 回合 2（自动接续唤醒）：验证收到 activeContinuation，先 read_run，再尝试违规工具被硬拦，最后用 edit_video direct 本地免费混剪交付
    ctx => {
      continuationTurnCount += 1;
      const state = parseFrameState(ctx)!;
      const cont = state.activeContinuation as { workId: string; triggerRunId: string; proposalId: string } | undefined;
      assert.ok(cont, "接续回合必须注入 activeContinuation");
      assert.equal(cont.workId, workId);
      assert.equal(cont.triggerRunId, triggerRunId);
      return fauxAssistantMessage([
        fauxToolCall("read_run", { runId: cont.triggerRunId }),
        // 故意尝试违规调用付费提案、伪造确认与 patch：服务端必须全部硬拦！
        fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId,
            title: "不应再付费",
            purpose: "draft",
            scope: "违规重发",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "v", outputSlot: "o", kind: "video", model: flowModel,
              inputs: [{ kind: "text", text: "违规重发" }],
              parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            }],
            finalOutput: { operationId: "v", outputSlot: "o" },
          },
        })),
        fauxToolCall("confirm_review", {
          workId, groupId: "grp-fake", items: [], action: "finalize_video",
        }),
        fauxToolCall("edit_video", {
          action: "patch", runId: cont.triggerRunId, baseRevisionId: "rev-fake", originalGain: 0.5,
        }),
      ]);
    },
    ctx => {
      // 核对违规调用全部返回错误，读取 read_run 的真实产出修订提交 edit_video direct
      const toolResults = ctx.messages.filter(m => m.role === "toolResult");
      const lastFour = toolResults.slice(-4);
      const runJson = JSON.parse((lastFour[0]!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      for (const errResult of lastFour.slice(1)) {
        assert.equal(errResult.isError, true, `tool ${errResult.toolName} must fail in continuation`);
        capturedForbiddenErrors.push((errResult.content[0] as { text: string }).text);
      }
      assert.equal(runJson.outputRevisions.length, 2);
      return fauxAssistantMessage([
        fauxToolCall("edit_video", {
          action: "direct",
          workId,
          clips: [
            { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
            { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
          ],
        }),
      ]);
    },
    () => fauxAssistantMessage("已按原委托自动完成 20 秒本地免费混剪，成片正在渲染交付。"),
  ]);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "海湾委托" }).conversation;
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 做20秒，出好后直接帮我合并成片，不用等我"));
  await waitIdle(runtime, conv.id);

  const proposals = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items;
  assert.equal(proposals.length, 1);
  const proposal = proposals[0]!;
  // 结构化 autoEdit 字段投影为 planned，且披露写明不再重新生成素材并如实说明对话模型仍按正常计费。
  assert.equal(proposal.autoEdit, "planned");
  assert.match(proposal.priceDisclosure, /原片取回后将自动本地剪成成片.*对话模型调用按正常计费/);
  assert.equal(proposal.priceDisclosure.includes("自动接续披露"), false, "面向用户的披露不能暴露工程词");
  const armedCont = getContinuationForProposal(runtime.database, proposal.id);
  assert.equal(armedCont?.state, "armed_on_proposal");
  assert.equal(armedCont?.work_id, workId);

  // 未确认前绝不启动生产或接续
  await runtime.worker!.pollOnce();
  assert.equal(mock.creates.length, 0);
  assert.equal(continuationTurnCount, 0);

  // 用户显式确认提案（支付/积分门独立生效）
  const accepted = runtime.service.acceptProposal(ownerId, proposal.id, {
    commandId: cmd(),
    proposalDigest: proposal.digest,
  });
  triggerRunId = accepted.run.id;
  assert.equal(getContinuationForRun(runtime.database, triggerRunId)?.state, "waiting_for_run");
  const admissionNotice = runtime.service.snapshot(ownerId, conv.id).messages.items
    .find(m => m.role === "system_notice" && m.references.runIds.includes(triggerRunId));
  assert.match(admissionNotice?.text ?? "", /原片取回后将自动本地剪成成片.*对话模型调用按正常计费/);

  // 跑完两镜 Flow 生产（2×2 次 pollOnce）
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  // 验证自动唤醒正好执行一次，违规工具均被拦截
  assert.equal(continuationTurnCount, 1);
  assert.equal(capturedForbiddenErrors.length, 3);
  assert.equal(mock.quotes.length, 2, "不重新核价");
  assert.equal(mock.creates.length, 2, "不重发付费生成");
  assert.equal(runtime.database.prepare("SELECT COUNT(*) FROM proposals").pluck().get(), 1, "不新增提案");
  assert.equal(runtime.database.prepare("SELECT COUNT(*) FROM authorizations").pluck().get(), 1, "不新增授权");
  assert.equal(runtime.database.prepare("SELECT COUNT(*) FROM work_review_confirmations").pluck().get(), 0, "不伪造审阅认可");

  // 验证绝未伪造 role='user' 消息，Pi JSONL 里用的是 custom_message
  const userMessages = runtime.service.snapshot(ownerId, conv.id).messages.items.filter(m => m.role === "user");
  assert.equal(userMessages.length, 1, "整段接续过程不得插入伪造的 user 消息");
  const sessionDir = path.join(dir, "pi-sessions", conv.id, "s1");
  const jsonl = await readFile(path.join(sessionDir, (await readdir(sessionDir)).find(f => f.endsWith(".jsonl"))!), "utf8");
  assert.ok(jsonl.includes('"type":"custom_message"') && jsonl.includes('"customType":"frame_continuation"'));

  // 反复通知/重复 pollOnce 幂等保护：完成本地混剪运行，并再次 pollOnce 不触发第二次唤醒
  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  assert.equal(continuationTurnCount, 1, "反复 pollOnce 与本地成片完成不得二次唤醒接续");

  const finalCont = getContinuationForRun(runtime.database, triggerRunId)!;
  assert.equal(finalCont.state, "completed");
  assert.equal(finalCont.attempt_count, 1);
  assert.ok(finalCont.delivery_run_id);

  // 验证本地免费混剪产出的真实 20 秒 MP4
  const cutRun = runtime.service.getRun(ownerId, finalCont.delivery_run_id!);
  assert.equal(cutRun.state, "succeeded");
  assert.equal(cutRun.finance, null);
  assert.equal(cutRun.outputRevisions.length, 1);
  const blob = runtime.service.readBlob(ownerId, cutRun.operations[0]!.media!.blobId);
  const facts = await probeVideoFile(blob.path);
  assert.equal(facts.videoDurationMs, 20000);
});

// —— 3. 普通 20s Flow、取消、新指令、跨作品、重启恢复保护 ——

test("普通 20s Flow 只交原片绝不自动接续；取消与新指令均阻断待接续；重启后持久接续单次恢复不丢不重", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cont-guards-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-15T11:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  let runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const prepareFlowProposal = async (convId: string, userText: string, workTitle: string) => {
    let wId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title: workTitle })]),
      ctx => {
        const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
        wId = works.find(w => w.title === workTitle)!.id;
        return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: wId,
            title: `${workTitle}提案`,
            purpose: "draft",
            scope: workTitle,
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
              inputs: [{ kind: "text", text: "海面帆船。\n镜头1：启航。\n镜头2：远航。" }],
              parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            }],
            finalOutput: { operationId: "video", outputSlot: "final" },
          },
        }))]);
      },
      () => fauxAssistantMessage("提案已就绪。"),
    ]);
    await runtime.service.sendMessage(ownerId, convId, msgInput(userText));
    await waitIdle(runtime, convId);
    const proposal = runtime.service.listProposals(ownerId, convId, undefined, 10).items[0]!;
    return { workId: wId, proposal };
  };

  // (A) 普通 20s Flow：不挂载接续，出片后仅 1 条 run，不唤醒 Pi；后续未授权查进度时误调 edit_video 被拦且不重复说“请先交付”
  const convOrdinary = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "普通20s" }).conversation;
  const ordinary = await prepareFlowProposal(convOrdinary.id, "做20秒Flow横屏，海面帆船", "普通作品");
  assert.equal(getContinuationForProposal(runtime.database, ordinary.proposal.id), undefined);
  assert.doesNotMatch(ordinary.proposal.priceDisclosure, /自动剪成成片/);
  const ordRun = runtime.service.acceptProposal(ownerId, ordinary.proposal.id, { commandId: cmd(), proposalDigest: ordinary.proposal.digest }).run;
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convOrdinary.id);
  assert.equal(runtime.service.listRuns(ownerId, convOrdinary.id, undefined, 10).items.length, 1);
  const ordCompleted = runtime.service.getRun(ownerId, ordRun.id);
  let unauthFollowupError = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "direct",
      workId: ordinary.workId,
      clips: [{ source: ordCompleted.outputRevisions[0]!, startMs: 0, endMs: 5000 }],
    }))]),
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      unauthFollowupError = (err.content[0] as { text: string }).text;
      return fauxAssistantMessage("原片已就绪，等你明确剪辑要求。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, convOrdinary.id, msgInput("先给建议，还没让你剪"));
  await waitIdle(runtime, convOrdinary.id);
  assert.match(unauthFollowupError, /尚未获得剪辑或合并授权/);
  assert.doesNotMatch(unauthFollowupError, /请先交付/);

  // (B) 新指令 / 取消保护：接受提案后、出片前发送新指令或“先别剪”，撤销待接续
  const convNewInstr = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "新指令撤销" }).conversation;
  const superseded = await prepareFlowProposal(convNewInstr.id, "全权委托你做成20秒完整成片，出片后自动合并交付", "新指令作品");
  const supRun = runtime.service.acceptProposal(ownerId, superseded.proposal.id, { commandId: cmd(), proposalDigest: superseded.proposal.digest }).run;
  assert.equal(getContinuationForRun(runtime.database, supRun.id)?.state, "waiting_for_run");
  // 先发纯只读进度询问：不应取消待接续
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("还在生成原片中。")]);
  await runtime.service.sendMessage(ownerId, convNewInstr.id, msgInput("看看进度"));
  await waitIdle(runtime, convNewInstr.id);
  assert.equal(getContinuationForRun(runtime.database, supRun.id)?.state, "waiting_for_run");
  // 再发新指令：立刻撤销待接续
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("好的，按新指令等你确认。")]);
  await runtime.service.sendMessage(ownerId, convNewInstr.id, msgInput("改成10秒竖屏，先别合并"));
  await waitIdle(runtime, convNewInstr.id);
  assert.equal(getContinuationForRun(runtime.database, supRun.id)?.state, "cancelled");
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convNewInstr.id);
  assert.equal(runtime.service.listRuns(ownerId, convNewInstr.id, undefined, 10).items.length, 1, "撤销后出片不得自动混剪");

  // (C) 运行取消保护
  const convCancelRun = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "取消运行" }).conversation;
  const cancelled = await prepareFlowProposal(convCancelRun.id, "用 Flow 做20秒，出好后直接帮我合并成片，不用等我", "取消作品");
  const cancelRun = runtime.service.acceptProposal(ownerId, cancelled.proposal.id, { commandId: cmd(), proposalDigest: cancelled.proposal.digest }).run;
  runtime.service.cancelRun(ownerId, cancelRun.id, { commandId: cmd(), expectedRevision: cancelRun.revision });
  assert.equal(getContinuationForRun(runtime.database, cancelRun.id)?.state, "cancelled");

  // (D) 跨作品保护 + 重启持久恢复：作品 A 接续唤醒后，对作品 B 发 edit_video 被拒；且重启前已 waiting_for_run 的任务重启后仍正常唤醒一次
  const convRestart = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "重启与跨作品" }).conversation;
  const workA = await prepareFlowProposal(convRestart.id, "全权委托你做成20秒完整成片，出片后自动合并交付", "作品A");
  const runA = runtime.service.acceptProposal(ownerId, workA.proposal.id, { commandId: cmd(), proposalDigest: workA.proposal.digest }).run;
  // 建立另一作品 B
  let workBId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "作品B" })]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workBId = works.find(w => w.title === "作品B")!.id;
      return fauxAssistantMessage("已新建作品B。");
    },
  ]);
  // 模拟对另一个已存在作品 B 的独立讨论不干扰：先直接在库中建立作品 B 并发送显式带 reviewContext 的消息
  await runtime.close();

  // 重启实例：验证 waiting_for_run 跨重启保留，跑完 runA 后唤醒 Pi，并拦截跨作品写入
  let wokeAfterRestart = 0;
  let crossWorkBlocked = false;
  runtime = await openDirectorRuntime(dir, mock.client, clock, [
    ctx => {
      wokeAfterRestart += 1;
      const cont = parseFrameState(ctx)!.activeContinuation as { workId: string; triggerRunId: string };
      assert.equal(cont.workId, workA.workId);
      assert.equal(cont.triggerRunId, runA.id);
      return fauxAssistantMessage([
        fauxToolCall("read_run", { runId: cont.triggerRunId }),
        fauxToolCall("read_work", { workId: "work-other-nonexistent" }),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-2);
      assert.equal(results[1]!.isError, true);
      crossWorkBlocked = (results[1]!.content[0] as { text: string }).text.includes("TARGET_SCOPE_MISMATCH");
      const runJson = JSON.parse((results[0]!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([
        fauxToolCall("edit_video", {
          action: "direct",
          workId: workA.workId,
          clips: [
            { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
            { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
          ],
        }),
      ]);
    },
    () => fauxAssistantMessage("重启后已自动接续完成混剪。"),
  ]);
  void workBId;
  assert.equal(getContinuationForRun(runtime.database, runA.id)?.state, "waiting_for_run");
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convRestart.id);
  assert.equal(wokeAfterRestart, 1);
  assert.equal(crossWorkBlocked, true);
  assert.equal(getContinuationForRun(runtime.database, runA.id)?.state, "completed");

  // 再次重启：已 completed 的接续绝不重跑
  await runtime.close();
  runtime = await openDirectorRuntime(dir, mock.client, clock, [
    () => { wokeAfterRestart += 1; return fauxAssistantMessage("不应再次触发"); },
  ]);
  await runtime.worker!.pollOnce();
  await waitIdle(runtime, convRestart.id);
  assert.equal(wokeAfterRestart, 1, "重启后已完成接续绝不重复唤醒");
});

test("接续资产白名单实控：阻断同作品未授权私有草稿串入，保留超长委托尾部强约束，且明确后期 patch 放行/原片权限生效", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cont-allowlist-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  let workId = "";
  let unapprovedDraftRef: { artifactId: string; revisionId: string } | null = null;
  let capturedPromptText = "";
  let capturedContinuationSystemLead = "";
  let unapprovedBlocked = false;

  const tailConstraint = "尾部强约束：严格保留海浪原声、禁止加任何背景音乐、输出精确20秒。";
  const longDelegation = `${"晨光下的海湾风景与白船红帆分镜背景说明。".repeat(80)}用 Flow 做20秒，出好后直接帮我合并成片，不用等我。${tailConstraint}`;
  assert.ok(longDelegation.length > 1500);

  const runtime = await openDirectorRuntime(dir, mock.client, clock, [
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "白名单与长约束" })]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string }[];
      workId = works[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "白名单测试",
          purpose: "draft",
          scope: "生成原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "海湾帆船。\n镜头1：启航。\n镜头2：靠岸。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案已就绪。"),
    // 接续唤醒：检查尾部强约束完整保留，且首条系统提示按续剪域精简无停用工具指引；故意把同作品未授权私有视频草稿塞进 direct 应被白名单硬拦
    ctx => {
      capturedPromptText = JSON.stringify(ctx.messages);
      capturedContinuationSystemLead = ctx.messages[0]?.role === "system" ? getSystemMessageText(ctx.messages[0]) : "";
      const cont = parseFrameState(ctx)!.activeContinuation as { triggerRunId: string };
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: cont.triggerRunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([
        fauxToolCall("edit_video", {
          action: "direct",
          workId,
          clips: [
            { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 10000 },
            { source: unapprovedDraftRef!, startMs: 0, endMs: 5000 },
          ],
        }),
      ]);
    },
    ctx => {
      const err = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(err.isError, true);
      unapprovedBlocked = (err.content[0] as { text: string }).text.includes("不在本次委托与获授权产出的允许清单内");
      const firstRunText = (ctx.messages.filter(m => m.role === "toolResult" && m.toolName === "read_run").at(-1)!.content[0] as { text: string }).text;
      const runJson = JSON.parse(firstRunText) as { outputRevisions: { artifactId: string; revisionId: string }[] };
      return fauxAssistantMessage([
        fauxToolCall("edit_video", {
          action: "direct",
          workId,
          clips: [
            { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
            { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
          ],
        }),
      ]);
    },
    () => fauxAssistantMessage("已仅用获授权素材完成 20 秒成片。"),
  ]);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "白名单" }).conversation;
  await runtime.service.sendMessage(ownerId, conv.id, msgInput(longDelegation));
  await waitIdle(runtime, conv.id);

  // 在提案准备之后向同一作品插入一条未授权私有视频草稿（模拟新/旧私有草稿，不应混入接续）
  const privateFile = path.join(dir, "private-draft.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=green:s=1280x720:r=24:d=6",
    "-f", "lavfi", "-i", "sine=frequency=520:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", privateFile,
  ]);
  const privBlob = await runtime.production!.blobs.persistFromFileAsync(ownerId, conv.id, privateFile, "video/mp4", 6000);
  const privArtId = "art-private-draft";
  const privRevId = "rev-private-draft";
  const privContent = JSON.stringify({ format: "media", blobId: privBlob.id, mimeType: "video/mp4", durationMs: 6000 });
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,99,?,?)",
  ).run(privArtId, conv.id, ownerId, "私有未授权草稿", "video", workId, privRevId, clock(), clock());
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'delivered',?,?,?)",
  ).run(privRevId, privArtId, "d".repeat(64), privContent, clock());
  runtime.database.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(privRevId, privBlob.id);
  unapprovedDraftRef = { artifactId: privArtId, revisionId: privRevId };

  const proposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const run = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: cmd(), proposalDigest: proposal.digest }).run;
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.ok(capturedPromptText.includes(tailConstraint), "超长原委托的尾部强约束必须完整传入接续回合，不得截断");
  assert.ok(capturedContinuationSystemLead.length > 0 && capturedContinuationSystemLead.length < 1100, `续剪首条系统提示应按执行域最小化投影，实际=${capturedContinuationSystemLead.length}`);
  for (const disabled of ["start_work", "deliver_artifacts", "update_work_memory", "inspect_shot_candidates", "search_materials", "review_media", "read_skill_file", "<available_skills>"]) {
    assert.equal(capturedContinuationSystemLead.includes(disabled), false, `续剪系统提示不得引导停用能力 ${disabled}`);
  }
  assert.equal(unapprovedBlocked, true, "同作品未授权私有草稿必须被资产白名单拦截");

  // 跑完接续的本地成片，再测试后续显式 patch（把第2镜换画保声，parent 记原成片 runId）
  await runtime.worker!.pollOnce();
  const cont = getContinuationForRun(runtime.database, run.id)!;
  assert.ok(cont.delivery_run_id);
  const cutRun = runtime.service.getRun(ownerId, cont.delivery_run_id!);
  assert.equal(cutRun.state, "succeeded");

  // 后续显式 patch 指令放行，并记录 remix_of_run_id = cutRun.id。
  // 受限续剪切回完整普通域时，Pi faux 计量会将未命中缓存前缀的 cacheWrite 与 input 重复计入 totalTokens；
  // 若因此触发真实 Pi threshold 切分回合摘要（至多 2 次 system,user 摘要请求），仅放行真实摘要并继续校验 edit_video(patch) 回执。
  const isRealCompactionSummary = (ctx: TranscriptContext) =>
    ctx.messages.length === 2
    && ctx.messages[0]?.role === "system"
    && getCurrentSystemPrompt(ctx.messages).startsWith("You are a context summarization assistant")
    && ctx.messages[1]?.role === "user";
  let patchedRunId = "";
  let patchStep = 0;
  let patchSummaries = 0;
  let recoveredNormalLead = "";
  const onPatchStep: FauxResponseStep = ctx => {
    if (isRealCompactionSummary(ctx)) {
      patchSummaries += 1;
      assert.ok(patchSummaries <= 2, "至多允许两次真实 Pi 切分摘要请求，不得陷入重复压缩");
      runtime.host.faux!.appendResponses([onPatchStep]);
      return fauxAssistantMessage("已整理先前长委托与续剪过程；以当前业务状态和最新 edit_video 回执为准。");
    }
    patchStep += 1;
    if (patchStep === 1) {
      recoveredNormalLead = ctx.messages[0]?.role === "system" ? getSystemMessageText(ctx.messages[0]) : "";
      runtime.host.faux!.appendResponses([onPatchStep]);
      return fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
        action: "patch",
        runId: cutRun.id,
        baseRevisionId: cutRun.outputRevisions[0]!.revisionId,
        pictureReplacements: [{ shotIndex: 2, source: unapprovedDraftRef!, preserveOriginalAudio: true }],
      }))]);
    }
    assert.equal(patchStep, 2, "patch 续轮不得出现额外未预期模型调用");
    const res = ctx.messages.filter(m => m.role === "toolResult").filter(m => m.toolName === "edit_video").at(-1);
    assert.ok(res, "patch 续轮必须收到真实 edit_video toolResult");
    assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
    patchedRunId = (JSON.parse((res.content[0] as { text: string }).text) as { runId: string }).runId;
    return fauxAssistantMessage("已按你的要求替换第 2 镜画面并保留原声。");
  };
  runtime.host.faux!.setResponses([onPatchStep]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("把第2镜画面换成这段绿色素材，保留原声"));
  await waitIdle(runtime, conv.id);
  assert.equal(patchStep, 2, "patch 回合必须完整经过工具调用与回执检查两步");
  assert.match(recoveredNormalLead, /start_work.*deliver_artifacts.*inspect_shot_candidates/s, "续剪后的普通回合必须恢复完整创作指引");
  assert.match(recoveredNormalLead, /<available_skills>/, "续剪后的普通回合必须恢复技能目录");
  assert.ok(patchedRunId);
  const remixParent = runtime.database.prepare("SELECT remix_of_run_id FROM production_runs WHERE id = ?").pluck().get(patchedRunId);
  assert.equal(remixParent, cutRun.id, "patch 必须记录 parent=input.runId 到 remix_of_run_id");
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(ownerId, patchedRunId).state, "succeeded");
});

test("Proposal.autoEdit 结构化全周期投影与事件（单读+批量无委托不写）、旧 edit_jobs failed 不拦委托、终剪 QC 警告透出", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-autoedit-qc-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-15T18:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "autoEdit与终剪警告" }).conversation;

  // 1) 普通无委托提案：单次读取与批量列表均不写 autoEdit 字段
  let plainWorkId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "普通无委托作品" })]),
    ctx => {
      plainWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: plainWorkId, title: "普通Flow15秒", purpose: "draft", scope: "原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "海浪拍岸。" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      }))]);
    },
    () => fauxAssistantMessage("普通提案已就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 做15秒海浪原片"));
  await waitIdle(runtime, conv.id);
  const plainProposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  assert.equal("autoEdit" in plainProposal, false, "无委托提案不得输出 autoEdit 字段");
  assert.equal("autoEdit" in runtime.service.readProposal(ownerId, plainProposal.id), false);

  // 2) 明确完整成片委托（缆车真机句）：planned -> waiting -> processing -> submitted，且旧 edit_jobs failed 不拦委托
  let cableWorkId = "";
  const cableText = "全权委托你用 Flow 做一条 10 秒的完整横屏成片。傍晚，一辆红色缆车缓缓穿过弥漫薄雾的松林，镜头平稳跟随，无人、无字，保留环境声。原片生成后直接帮我剪到 10 秒给我看，不用等我。";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "红色缆车" })]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      cableWorkId = works.find(w => w.title === "红色缆车")!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: cableWorkId, title: "红色缆车原片", purpose: "draft", scope: "原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "傍晚红色缆车穿过薄雾松林。" }],
            parameters: { durationSeconds: 10, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      }))]);
    },
    () => fauxAssistantMessage("缆车提案已就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput(cableText));
  await waitIdle(runtime, conv.id);

  const cableProp = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items.find(p => p.spec.title === "红色缆车原片")!;
  assert.equal(cableProp.autoEdit, "planned", "刚准备好的明确委托提案应投影 autoEdit=planned");
  assert.equal(runtime.service.readProposal(ownerId, cableProp.id).autoEdit, "planned");
  assert.match(cableProp.priceDisclosure, /对话模型调用按正常计费/, "披露须如实说明对话模型仍可能计费");

  // 模拟该作品存在一条历史 failed 的 edit_jobs：不得永久拦截后续明确委托！
  const someReqId = runtime.database.prepare("SELECT id FROM requests WHERE conversation_id = ? LIMIT 1").pluck().get(conv.id) as string;
  runtime.database.prepare(`
    INSERT INTO edit_jobs(id, owner_id, conversation_id, work_id, request_id, state, job_json, constraints_json)
    VALUES ('job-old-failed', ?, ?, ?, ?, 'failed', '{"id":"job-old-failed","state":"failed"}', '{}')
  `).run(ownerId, conv.id, cableWorkId, someReqId);

  const eventsCountFor = (proposalId: string) => runtime.database.prepare(
    "SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?",
  ).pluck().get(conv.id, proposalId) as number;
  const evBeforeAccept = eventsCountFor(cableProp.id);

  // 确认提案 -> waiting + proposal.changed 事件
  const cableRun = runtime.service.acceptProposal(ownerId, cableProp.id, {
    commandId: cmd(),
    proposalDigest: cableProp.digest,
  }).run;
  assert.equal(runtime.service.readProposal(ownerId, cableProp.id).autoEdit, "waiting");
  assert.equal(runtime.service.listProposals(ownerId, conv.id, undefined, 10).items.find(p => p.id === cableProp.id)?.autoEdit, "waiting");
  assert.ok(eventsCountFor(cableProp.id) > evBeforeAccept);

  // 推进 Flow 原片完成并触发接续（记录 processing 与 submitted 状态及事件）
  let observedProcessing = false;
  runtime.host.faux!.setResponses([
    ctx => {
      observedProcessing = runtime.service.readProposal(ownerId, cableProp.id).autoEdit === "processing";
      const cont = parseFrameState(ctx)!.activeContinuation as { triggerRunId: string };
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: cont.triggerRunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct",
        workId: cableWorkId,
        clips: [{ source: runJson.outputRevisions[0]!, startMs: 0, endMs: 10000 }],
      })]);
    },
    () => fauxAssistantMessage("已自动剪成 10 秒成片。"),
  ]);
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  assert.equal(observedProcessing, true, "接续执行中必须投影 autoEdit=processing");
  assert.equal(runtime.service.readProposal(ownerId, cableProp.id).autoEdit, "submitted", "提交本地合成后必须投影 autoEdit=submitted");
  assert.equal(runtime.service.listProposals(ownerId, conv.id, undefined, 10).items.find(p => p.id === cableProp.id)?.autoEdit, "submitted");

  // 跑完无警告的正常本地渲染：完成消息不得堆字出现“终剪检查提示”
  await runtime.worker!.pollOnce();
  const noticesAfterClean = runtime.service.snapshot(ownerId, conv.id).messages.items
    .filter(m => m.role === "system_notice")
    .map(m => m.text);
  assert.equal(noticesAfterClean.some(t => t.includes("终剪检查提示")), false, "无警告时完成消息不得堆字");

  // 3) 取消后映射为 stopped 并发出 proposal.changed；再验证有黑帧/静音警告时完成消息具体说明且去重有界
  const convStop = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "取消与QC警告" }).conversation;
  let stopWorkId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "暗场测试" })]),
    ctx => {
      stopWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: stopWorkId, title: "取消提案", purpose: "draft", scope: "原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "v1", outputSlot: "out", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "夜晚街道。" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "v1", outputSlot: "out" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, convStop.id, msgInput("用 Flow 做15秒完整成片，出好后直接帮我合并成片，不用等我"));
  await waitIdle(runtime, convStop.id);
  const stopProp = runtime.service.listProposals(ownerId, convStop.id, undefined, 10).items[0]!;
  assert.equal(stopProp.autoEdit, "planned");
  const evBeforeCancel = runtime.database.prepare(
    "SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?",
  ).pluck().get(convStop.id, stopProp.id) as number;
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("好的已取消自动接续。")]);
  await runtime.service.sendMessage(ownerId, convStop.id, msgInput("先别自动剪，取消自动接续"));
  await waitIdle(runtime, convStop.id);
  assert.equal(runtime.service.readProposal(ownerId, stopProp.id).autoEdit, "stopped", "取消后必须投影 autoEdit=stopped");
  const evAfterCancel = runtime.database.prepare(
    "SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?",
  ).pluck().get(convStop.id, stopProp.id) as number;
  assert.ok(evAfterCancel > evBeforeCancel, "取消自动接续必须推送 proposal.changed 事件");

  // 真实渲染一条纯黑无声 4 秒视频（必定触发 LocalRenderPort finishing_qc 的黑帧/静音警告），验证完成消息向用户具体说明且无重复堆字
  const blackSilentFile = path.join(dir, "black-silent.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=black:s=1280x720:r=24:d=4",
    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", blackSilentFile,
  ]);
  const blackBlob = await runtime.production!.blobs.persistFromFileAsync(ownerId, convStop.id, blackSilentFile, "video/mp4", 4000);
  const blackArtId = "art-black-silent";
  const blackRevId = "rev-black-silent";
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,10,?,?)",
  ).run(blackArtId, convStop.id, ownerId, "black-silent.mp4", "video", stopWorkId, clock(), clock());
  const blackContent = JSON.stringify({ format: "media", blobId: blackBlob.id, mimeType: "video/mp4", durationMs: 4000 });
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'user_upload',?,?,?)",
  ).run(blackRevId, blackArtId, "b".repeat(64), blackContent, clock());
  runtime.database.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=1 WHERE id=?").run(blackRevId, blackArtId);
  runtime.database.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(blackRevId, blackBlob.id);

  let blackRunId = "";
  let blackRenderErr = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
      workId: stopWorkId, title: "黑帧静音成片", scope: "测试质检提示", purpose: "draft",
      inputSources: [{ kind: "artifact_revision", artifactId: blackArtId, revisionId: blackRevId, digest: "b".repeat(64) }], reviewInputs: [],
      operations: [{
        operationId: "mix", outputSlot: "out", target: finalVideoTarget(),
        inputs: [{ kind: "artifact_revision", artifactId: blackArtId, revisionId: blackRevId, digest: "b".repeat(64) }],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 1280, height: 720,
          segmentIds: ["s1"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
        },
      }],
    }))]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const raw = (res.content[0] as { text: string }).text;
      if (res.isError) blackRenderErr = raw;
      else blackRunId = (JSON.parse(raw.slice(raw.indexOf("{"))) as { runId: string }).runId;
      return fauxAssistantMessage("已提交黑帧静音测试渲染。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, convStop.id, msgInput("把这段素材渲染成 4 秒成片"));
  await waitIdle(runtime, convStop.id);
  assert.equal(blackRenderErr, "", `黑帧静音 render_project 失败：${blackRenderErr}`);
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(ownerId, blackRunId).state, "succeeded");
  const qcNotice = runtime.service.snapshot(ownerId, convStop.id).messages.items
    .find(m => m.role === "system_notice" && m.text.includes("黑帧静音成片"))?.text ?? "";
  assert.match(qcNotice, /终剪检查提示：/, "有终剪 QC 警告时完成消息必须向用户说明");
  assert.match(qcNotice, /黑帧|静音/, "终剪检查提示必须给出具体黑帧或静音提醒");
});

// —— 5. 审计窄返修回归：Pi 原生工具集收窄/恢复、web_search 跳过、creativeRunner 屏蔽与业务出口硬拦 ——

test("Pi 接续回合收窄原生工具集并屏蔽 creativeRunner/web_search；成功、失败与停止后复用会话均恢复普通工具，且仍可定位素材交付", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cont-narrow-pi-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-16T00:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const creativeRunner = new CreativeRunner({ socketPath: path.join(dir, "unused-creative.sock") });
  const workRoot = path.join(dir, "worker");
  const catalog = () => ({
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    "render:mixed_concat": mixedRenderCatalogEntry(),
  });
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] }, fauxContextWindow: 200_000 },
    creative: { runner: creativeRunner },
    transientRetry: { maxRetries: 0, delaysMs: [0] },
    models: [{
      binding: {
        providerId: FAUX_PROVIDER,
        modelId: FAUX_TEXT_MODEL,
        connectionId: "offline-fixture",
        configurationRevisionId: "director-narrow",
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
          client: mock.client,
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
          flowClient: clientFor(mock.client),
        };
      },
    },
  });
  function clientFor(c: FlowBrowserClient): FlowBrowserClient { return c; }
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "收窄工具与复用恢复" }).conversation;
  let openSessionCount = 0;
  let capturedSession: AgentSession | null = null;
  const origOpenSession = runtime.host.openConversationSession.bind(runtime.host);
  t.mock.method(runtime.host, "openConversationSession", async (...args: Parameters<typeof origOpenSession>) => {
    openSessionCount += 1;
    const handle = await origOpenSession(...args);
    capturedSession = handle.session;
    return handle;
  });
  const activeToolNamesNow = (ctx: TranscriptContext) => {
    assert.ok(capturedSession, "必须已打开复用会话");
    const active = capturedSession.getActiveToolNames().slice().sort();
    const stateTools = capturedSession.agent.state.tools.map(tool => tool.name).sort();
    const transcriptTools = (getCurrentTools(ctx.messages) ?? []).map(tool => tool.name).sort();
    assert.deepEqual(stateTools, active, "Pi agent.state.tools 必须与 activeToolNames 一致");
    assert.deepEqual(transcriptTools, active, "发给模型的 transcript tools 必须与 activeToolNames 一致");
    return active;
  };

  // 先建立同会话的作品 B（用于验证跨作品隔离）和作品 A 的一条冻结音频素材与一条未认可私有草稿
  let normalToolsTurn1: string[] = [];
  let workAId = "";
  let workBId = "";
  let workBRevId = "";
  let workBArtId = "";
  runtime.host.faux!.setResponses([
    ctx => {
      normalToolsTurn1 = activeToolNamesNow(ctx);
      return fauxAssistantMessage([
        fauxToolCall("start_work", { title: "作品A" }),
        fauxToolCall("start_work", { title: "作品B" }),
      ]);
    },
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workAId = works.find(w => w.title === "作品A")!.id;
      workBId = works.find(w => w.title === "作品B")!.id;
      return fauxAssistantMessage([fauxToolCall("deliver_artifacts", asJsonArgs({
        items: [{ mode: "create", title: "作品B脚本", kind: "script", content: { format: "markdown", text: "作品B机密脚本" } }],
        reviewGroups: [{
          workId: workBId,
          group: { mode: "create", key: "content", title: "脚本", nextIntent: null },
          items: [{ item: { mode: "create", key: "script", label: "脚本", role: "content", required: true }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" }],
        }],
      }))]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      const receipt = JSON.parse((res.content[0] as { text: string }).text.replace(/^交付完成：/, "")) as {
        revisions: { artifactId: string; revisionId: string }[];
      };
      workBArtId = receipt.revisions[0]!.artifactId;
      workBRevId = receipt.revisions[0]!.revisionId;
      return fauxAssistantMessage("已建立作品A与作品B。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我建作品A和作品B，先给作品B出个脚本草稿"));
  await waitIdle(runtime, conv.id);

  // 确认普通回合工具集完整包含业务工具与 creativeRunner 原生工具
  for (const name of ["prepare_production", "deliver_artifacts", "publish_project", "confirm_review", "list_production", ...CREATIVE_TOOL_NAMES]) {
    assert.ok(normalToolsTurn1.includes(name), `普通回合应包含工具 ${name}`);
  }

  // 给作品 A 通过真实内核写入一条已认可脚本修订（进入委托冻结白名单），再插入一条同作品未认可私有草稿（严禁读取或混入）
  const confirmedA = seedConfirmedWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "作品A已认可稿");
  workAId = confirmedA.workId;
  assert.equal(confirmedA.content.kind, "artifact_revision");
  const frozenScriptArtId = confirmedA.content.artifactId;
  const frozenScriptRevId = confirmedA.content.revisionId;
  const frozenDigest = confirmedA.content.digest;
  const unapprovedArtId = "art-unapproved-draft";
  const unapprovedRevId = "rev-unapproved-draft";
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,21,?,?)",
  ).run(unapprovedArtId, conv.id, ownerId, "未认可草稿", "script", workAId, unapprovedRevId, clock(), clock());
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'delivered',?,?,?)",
  ).run(unapprovedRevId, unapprovedArtId, "c".repeat(64), JSON.stringify({ format: "markdown", text: "未认可私有草稿" }), clock());

  const prepareWorkAProposal = async (prompt: string) => {
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: workAId,
          title: "作品A 20秒原片",
          purpose: "draft",
          scope: "按委托生成原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "海湾红帆。\n镜头1：启航。\n镜头2：远航。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]),
      () => fauxAssistantMessage("作品A提案就绪。"),
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput(prompt));
    await waitIdle(runtime, conv.id);
    const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
    return prop;
  };

  // —— 子场景 1：续剪回合 Pi 原生工具集收窄、越权硬拦、allowedAssets + 绑定读取定位素材时长并交付 mixed_concat，完成后恢复普通工具 ——
  const prop1 = await prepareWorkAProposal("用 Flow 做20秒，出好后直接帮我合并成片，不用等我");
  const run1 = runtime.service.acceptProposal(ownerId, prop1.id, { commandId: cmd(), proposalDigest: prop1.digest }).run;

  let continuationTools: string[] = [];
  let continuationStateWorks: { id: string }[] = [];
  let allowedAssetRevisions: { artifactId: string; revisionId: string; digest: string; durationMs?: number | null }[] = [];
  let boundReadOk = false;
  let forbiddenInPiErrors = 0;

  runtime.host.faux!.setResponses([
    ctx => {
      continuationTools = activeToolNamesNow(ctx);
      const state = parseFrameState(ctx)!;
      continuationStateWorks = state.works as { id: string }[];
      assert.deepEqual(state.mediaModels, [], "续剪上下文不得暴露付费媒体模型列表");
      assert.deepEqual(state.materialBatches, [], "续剪上下文不得暴露全会话素材搜索批次");
      assert.deepEqual(state.materialServices, [], "续剪上下文不得暴露外部素材源");
      const cont = state.activeContinuation as {
        workId: string;
        triggerRunId: string;
        proposalId: string;
        allowedAssets?: { revisions: typeof allowedAssetRevisions };
      };
      allowedAssetRevisions = cont.allowedAssets?.revisions ?? [];
      return fauxAssistantMessage([
        // 合法绑定读取：本次 run / proposal / work / 冻结修订
        fauxToolCall("read_run", { runId: cont.triggerRunId }),
        fauxToolCall("read_proposal", { proposalId: cont.proposalId }),
        fauxToolCall("read_work", { workId: cont.workId }),
        fauxToolCall("read_artifact", { artifactId: frozenScriptArtId, revisionId: frozenScriptRevId }),
        // 越权/跨作品/非白名单工具与参数探测：全部必须失败
        fauxToolCall("read_work", { workId: workBId }),
        fauxToolCall("read_work", { workId: cont.workId, activate: true }),
        fauxToolCall("read_run", { runId: "run-other" }),
        fauxToolCall("read_proposal", { proposalId: "prop-other" }),
        fauxToolCall("read_artifact", { artifactId: workBArtId, revisionId: workBRevId }),
        fauxToolCall("read_artifact", { artifactId: unapprovedArtId, revisionId: unapprovedRevId }),
        fauxToolCall("edit_video", { action: "read" }),
        fauxToolCall("publish_project", { workId: cont.workId, title: "禁止封存", files: ["a.js"], entrypoint: { command: "node", argv: ["a.js"] }, dependencyLocks: [], timelineFiles: [], sourceRevisions: [] }),
        fauxToolCall("bash", { command: "echo forbidden" }),
      ]);
    },
    ctx => {
      const results = ctx.messages.filter(m => m.role === "toolResult").slice(-13);
      for (let i = 0; i < 4; i++) {
        assert.equal(results[i]!.isError, false, `合法绑定读取 ${results[i]!.toolName} 必须成功`);
      }
      const frozenText = (results[3]!.content[0] as { text: string }).text;
      assert.ok(frozenText.includes(frozenDigest) && frozenText.includes("作品A已认可稿"), "绑定 read_artifact 必须可读到冻结修订摘要");
      boundReadOk = true;
      for (const errRes of results.slice(4)) {
        assert.equal(errRes.isError, true, `越权调用 ${errRes.toolName} 必须报错`);
        forbiddenInPiErrors += 1;
      }
      // 使用 allowedAssets 的 digest 与 read_run 的时长调用 render_project mixed_concat 完成本地免费成片交付
      const runJson = JSON.parse((results[0]!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      const r0 = allowedAssetRevisions.find(r => r.revisionId === runJson.outputRevisions[0]!.revisionId)!;
      const r1 = allowedAssetRevisions.find(r => r.revisionId === runJson.outputRevisions[1]!.revisionId)!;
      assert.equal(r0.durationMs, 15000);
      assert.equal(r1.durationMs, 15000);
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId: workAId,
        title: "作品A 20秒自动成片",
        scope: "按原委托本地免费混剪",
        purpose: "draft",
        inputSources: [
          { kind: "artifact_revision", artifactId: r0.artifactId, revisionId: r0.revisionId, digest: r0.digest },
          { kind: "artifact_revision", artifactId: r1.artifactId, revisionId: r1.revisionId, digest: r1.digest },
        ],
        reviewInputs: [],
        operations: [{
          operationId: "mix",
          outputSlot: "out",
          target: finalVideoTarget("20秒自动成片"),
          inputs: [
            { kind: "artifact_revision", artifactId: r0.artifactId, revisionId: r0.revisionId, digest: r0.digest },
            { kind: "artifact_revision", artifactId: r1.artifactId, revisionId: r1.revisionId, digest: r1.digest },
          ],
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 1280,
            height: 720,
            segmentIds: ["s1", "s2"],
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 15000, originalGain: 1 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5000, originalGain: 1 },
            ],
          },
        }],
      }))]);
    },
    () => fauxAssistantMessage("已完成本地免费混剪交付。"),
  ]);

  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);

  assert.deepEqual(continuationTools, [...CONTINUATION_ACTIVE_TOOLS].sort(), "续剪回合 Pi 激活工具集必须严格收窄为最小白名单");
  const contToolList: readonly string[] = continuationTools;
  const forbiddenNames: string[] = ["prepare_production", "deliver_artifacts", "publish_project", "confirm_review", "list_production", "read_material_batch", "search_materials", "read_skill_file", ...CREATIVE_TOOL_NAMES];
  for (const forbidden of forbiddenNames) {
    assert.equal(contToolList.includes(forbidden), false, `续剪回合 Pi 工具列表不得暴露 ${forbidden}`);
  }
  assert.deepEqual(continuationStateWorks.map(w => w.id), [workAId], "续剪上下文只能暴露绑定作品");
  assert.equal(boundReadOk, true);
  assert.equal(forbiddenInPiErrors, 9);
  const cont1 = getContinuationForRun(runtime.database, run1.id)!;
  assert.equal(cont1.state, "completed");
  assert.ok(cont1.delivery_run_id);
  await runtime.worker!.pollOnce();
  const cutRun1 = runtime.service.getRun(ownerId, cont1.delivery_run_id!);
  assert.equal(cutRun1.state, "succeeded");
  assert.equal((await probeVideoFile(runtime.service.readBlob(ownerId, cutRun1.operations[0]!.media!.blobId).path)).videoDurationMs, 20000);

  // —— 验证续剪成功后，同一复用会话的下一轮普通对话恢复完整工具集并可正常交付草稿 ——
  let restoredAfterSuccess: string[] = [];
  let normalDeliverOk = false;
  runtime.host.faux!.setResponses([
    ctx => {
      restoredAfterSuccess = activeToolNamesNow(ctx);
      return fauxAssistantMessage([fauxToolCall("deliver_artifacts", asJsonArgs({
        items: [{ mode: "create", title: "续剪后新脚本", kind: "script", content: { format: "markdown", text: "恢复正常后的草稿" } }],
      }))]);
    },
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      normalDeliverOk = res.isError === false;
      return fauxAssistantMessage("普通对话工具已恢复。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("给我写一段新的开场脚本草稿"));
  await waitIdle(runtime, conv.id);
  assert.deepEqual(restoredAfterSuccess, normalToolsTurn1, "续剪完成后复用会话必须完整恢复普通工具集");
  assert.equal(normalDeliverOk, true, "恢复后的普通回合必须能正常调用 deliver_artifacts");

  // —— 子场景 2：续剪回合失败后，同一复用会话下一轮仍恢复全部普通工具 ——
  const prop2 = await prepareWorkAProposal("用 Flow 做20秒，出好后直接帮我合并成片，不用等我");
  const run2 = runtime.service.acceptProposal(ownerId, prop2.id, { commandId: cmd(), proposalDigest: prop2.digest }).run;
  let failedContTools: string[] = [];
  runtime.host.faux!.setResponses([
    ctx => {
      failedContTools = activeToolNamesNow(ctx);
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "simulated continuation failure" });
    },
  ]);
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  assert.deepEqual(failedContTools, [...CONTINUATION_ACTIVE_TOOLS].sort());
  assert.equal(getContinuationForRun(runtime.database, run2.id)?.state, "failed");

  let restoredAfterFail: string[] = [];
  runtime.host.faux!.setResponses([
    ctx => {
      restoredAfterFail = activeToolNamesNow(ctx);
      return fauxAssistantMessage("失败后已恢复普通工具。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("聊聊下一条视频思路"));
  await waitIdle(runtime, conv.id);
  assert.deepEqual(restoredAfterFail, normalToolsTurn1, "续剪失败后复用会话必须完整恢复普通工具集");

  // —— 子场景 3：续剪回合被停止/取消后，同一复用会话下一轮仍恢复全部普通工具 ——
  const prop3 = await prepareWorkAProposal("用 Flow 做20秒，出好后直接帮我合并成片，不用等我");
  const run3 = runtime.service.acceptProposal(ownerId, prop3.id, { commandId: cmd(), proposalDigest: prop3.digest }).run;
  let stoppedContTools: string[] = [];
  runtime.host.faux!.setResponses([
    ctx => {
      stoppedContTools = activeToolNamesNow(ctx);
      const contReqId = (parseFrameState(ctx) as { requestId: string }).requestId;
      runtime.service.stopRequest(ownerId, contReqId, { commandId: cmd() });
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: run3.id })]);
    },
    () => fauxAssistantMessage("已停止。"),
  ]);
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  assert.deepEqual(stoppedContTools, [...CONTINUATION_ACTIVE_TOOLS].sort());
  assert.equal(getContinuationForRun(runtime.database, run3.id)?.state, "cancelled");

  let restoredAfterCancel: string[] = [];
  runtime.host.faux!.setResponses([
    ctx => {
      restoredAfterCancel = activeToolNamesNow(ctx);
      return fauxAssistantMessage("取消后已恢复普通工具。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("继续普通对话"));
  await waitIdle(runtime, conv.id);
  assert.deepEqual(restoredAfterCancel, normalToolsTurn1, "续剪停止/取消后复用会话必须完整恢复普通工具集");
  assert.equal(openSessionCount, 1, "全部正常回合与续剪回合必须复用同一个 Pi AgentSession");

  // —— 子场景 4：OpenAI Responses before_provider_request 在续剪回合跳过 web_search，普通回合照常注入 ——
  const responsesHost = new PiRuntimeHost({
    dataDir: path.join(dir, "openai-hook"),
    skillsRoot: defaultSkillsRoot,
    textVersions: () => ({
      providerId: "openai-test",
      modelId: "gpt-5.4",
      protocol: "openai-responses",
      baseUrl: "https://api.example.invalid/v1",
      apiKey: "test-key",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      thinkingLevel: "medium",
    }),
  });
  await responsesHost.init();
  const responsesSelection = await responsesHost.modelForBinding({
    providerId: "openai-test",
    modelId: "gpt-5.4",
    connectionId: "conn-1",
    configurationRevisionId: "rev-1",
  });
  let inContinuation = true;
  const { session: responsesSession } = await responsesHost.openConversationSession(
    "conv-hook",
    "s1",
    [],
    [],
    responsesSelection,
    undefined,
    () => null,
    () => null,
    { isContinuationTurn: () => inContinuation },
  );
  t.after(() => responsesSession.dispose());
  const contPayload = await responsesSession.extensionRunner!.emitBeforeProviderRequest({
    tools: [{ type: "function", name: "read_run" }],
  }) as { tools?: { type?: string }[] };
  assert.equal(
    (contPayload.tools ?? []).some(tool => tool.type === "web_search"),
    false,
    "续剪回合 OpenAI Responses 不得注入 web_search",
  );
  inContinuation = false;
  const normalPayload = await responsesSession.extensionRunner!.emitBeforeProviderRequest({
    tools: [{ type: "function", name: "read_run" }],
  }) as { tools?: { type?: string }[] };
  assert.equal(
    (normalPayload.tools ?? []).some(tool => tool.type === "web_search"),
    true,
    "普通回合 OpenAI Responses 应正常保留 web_search 注入",
  );
});

test("业务出口层硬拦：即使绕过 Pi 工具裁剪直调 BusinessTools，仍严禁封存/无绑定交付/跨作品读写/审批/覆盖未受理草稿", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cont-biz-guard-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-16T01:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "业务出口硬拦" }).conversation;
  let workAId = "";
  let workBId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("start_work", { title: "绑定作品A" }),
      fauxToolCall("start_work", { title: "无关作品B" }),
    ]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workAId = works.find(w => w.title === "绑定作品A")!.id;
      workBId = works.find(w => w.title === "无关作品B")!.id;
      return fauxAssistantMessage("建好了。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("建两个作品"));
  await waitIdle(runtime, conv.id);

  // 通过真实内核建立已认可脚本的作品 A（进入冻结允许清单），以及同作品未授权草稿、代码工程和无关作品 B 的修订
  const confirmedBizA = seedConfirmedWork(runtime.database, clock(), { ownerId, conversationId: conv.id }, "绑定作品A");
  workAId = confirmedBizA.workId;
  assert.equal(confirmedBizA.content.kind, "artifact_revision");
  const frozenArtId = confirmedBizA.content.artifactId;
  const frozenRevId = confirmedBizA.content.revisionId;

  const unapprovedArtId = "art-biz-unapproved";
  const unapprovedRevId = "rev-biz-unapproved";
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,31,?,?)",
  ).run(unapprovedArtId, conv.id, ownerId, "未授权草稿", "script", workAId, unapprovedRevId, clock(), clock());
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'delivered',?,?,?)",
  ).run(unapprovedRevId, unapprovedArtId, "2".repeat(64), JSON.stringify({ format: "markdown", text: "未授权草稿" }), clock());

  const workBArtId = "art-biz-workb";
  const workBRevId = "rev-biz-workb";
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,32,?,?)",
  ).run(workBArtId, conv.id, ownerId, "作品B脚本", "script", workBId, workBRevId, clock(), clock());
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'delivered',?,?,?)",
  ).run(workBRevId, workBArtId, "3".repeat(64), JSON.stringify({ format: "markdown", text: "作品B正文" }), clock());

  const projArtId = "art-biz-project";
  const projRevId = "rev-biz-project";
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,33,?,?)",
  ).run(projArtId, conv.id, ownerId, "代码工程", "project", workAId, projRevId, clock(), clock());
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'tool_auxiliary',?,?,?)",
  ).run(projRevId, projArtId, "4".repeat(64), JSON.stringify({
    format: "project", files: [], entrypoint: { argv: ["node", "index.js"] }, runtimeImage: "img", dependencyLocks: [], timelineFiles: [], sourceRevisions: [],
  }), clock());

  // 准备作品 A 的委托提案并出片；在续剪回合执行期间用真实 running RequestContext 直接测试 BusinessTools
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId: workAId,
        title: "作品A直调测试",
        purpose: "draft",
        scope: "直调硬拦验证",
        inputSources: [],
        reviewInputs: [],
        outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
          inputs: [{ kind: "text", text: "海湾。\n镜头1：日出。\n镜头2：帆船。" }],
          parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "video", outputSlot: "final" },
      },
    }))]),
    () => fauxAssistantMessage("提案就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 做20秒，出好后直接帮我合并成片，不用等我"));
  await waitIdle(runtime, conv.id);
  const propA = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const runA = runtime.service.acceptProposal(ownerId, propA.id, { commandId: cmd(), proposalDigest: propA.digest }).run;

  const directTools = new BusinessTools(
    runtime.database,
    clock,
    () => ({ "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel), "render:mixed_concat": mixedRenderCatalogEntry() }),
    undefined,
    runtime.production!.blobs,
    undefined,
    runtime.production!,
    undefined,
    false,
    mock.client,
    new EditService(runtime.database, clock, new EventHub(), runtime.production!),
  );

  let directChecksRan = false;
  let directChecksError: unknown = null;
  const expectErrCode = async (fn: () => Promise<unknown>, code: string, label: string) => {
    try {
      await fn();
      throw new Error(`预期拒绝但放行了: ${label}`);
    } catch (error) {
      assert.ok(error instanceof AgentError || error instanceof AgentToolError, `${label} 必须抛出 AgentError/AgentToolError，实际为 ${String(error)}`);
      assert.equal(error.code, code, `${label} 期望错误码 ${code}，实际 ${error.code}: ${error.message}`);
    }
  };

  runtime.host.faux!.setResponses([
    async ctx => {
      try {
        const state = parseFrameState(ctx) as { requestId: string; actionSourceMessageId: string };
        const reqRow = runtime.database.prepare("SELECT execution_epoch FROM requests WHERE id = ?").get(state.requestId) as { execution_epoch: number };
        const reqCtx = {
          actorId: ownerId,
          conversationId: conv.id,
          requestId: state.requestId,
          executionEpoch: reqRow.execution_epoch,
          target: null,
          actionSourceMessageId: state.actionSourceMessageId,
          toolCallId: "direct-audit-call",
        } as unknown as RequestContext;
        const runOutput = runtime.service.getRun(ownerId, runA.id).outputRevisions[0]!;
        const runOutputDigest = (runtime.database.prepare("SELECT digest FROM artifact_revisions WHERE id = ?").get(runOutput.revisionId) as { digest: string }).digest;
        const workAProj = await directTools.readWork(reqCtx, { workId: workAId });
        const existingGroup = workAProj.reviewGroups[0]!;
        const existingItem = existingGroup.items[0]!;

        // 1) 正向绑定读全部通过
        assert.equal((await directTools.readRun(reqCtx, { runId: runA.id })).id, runA.id);
        assert.equal((await directTools.readProposal(reqCtx, { proposalId: propA.id })).id, propA.id);
        assert.equal((await directTools.readArtifact(reqCtx, { artifactId: frozenArtId, revisionId: frozenRevId })).revisionId, frozenRevId);

        // 2) 非白名单危险工具全部硬拦 AUTHORIZATION_REQUIRED
        await expectErrCode(() => directTools.publishProject(reqCtx, {
          workId: workAId, title: "封存", files: ["index.js"], entrypoint: { argv: ["node", "index.js"] },
          dependencyLocks: [], timelineFiles: [], sourceRevisions: [],
        }), "AUTHORIZATION_REQUIRED", "publish_project");
        await expectErrCode(() => directTools.deliverArtifacts(reqCtx, {
          items: [{ mode: "create", title: "无绑定草稿", kind: "script", content: { format: "markdown", text: "越界" } }],
        }), "AUTHORIZATION_REQUIRED", "deliver_artifacts 无 reviewGroups");
        await expectErrCode(() => directTools.deliverArtifacts(reqCtx, {
          items: [{ mode: "create", title: "带组草稿", kind: "script", content: { format: "markdown", text: "越界" } }],
          reviewGroups: [{ workId: workAId, group: { mode: "existing", groupId: existingGroup.id }, items: [{ item: { mode: "existing", itemId: existingItem.id }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" }] }],
        }), "AUTHORIZATION_REQUIRED", "deliver_artifacts 带 reviewGroups");
        await expectErrCode(() => directTools.listProduction(reqCtx, { kind: "runs", limit: 10 }), "AUTHORIZATION_REQUIRED", "list_production");
        await expectErrCode(() => directTools.readMaterialBatch(reqCtx, { batchId: "batch-any" }), "AUTHORIZATION_REQUIRED", "read_material_batch");
        await expectErrCode(() => directTools.confirmReview(reqCtx, {
          workId: workAId,
          groupId: existingGroup.id,
          items: [{ itemId: existingItem.id, source: { kind: "artifact_revision", artifactId: runOutput.artifactId, revisionId: runOutput.revisionId, digest: runOutputDigest } }],
          action: "finalize_video",
        }), "AUTHORIZATION_REQUIRED", "confirm_review");
        await expectErrCode(() => directTools.startWork(reqCtx, { title: "新作品" }), "AUTHORIZATION_REQUIRED", "start_work");
        await expectErrCode(() => directTools.updateWorkMemory(reqCtx, { workId: workAId, constraints: ["越权改记忆"] }), "AUTHORIZATION_REQUIRED", "update_work_memory");

        // 3) 跨作品 / 未绑定读写全部硬拦
        await expectErrCode(() => directTools.readRun(reqCtx, { runId: "run-other" }), "TARGET_SCOPE_MISMATCH", "read_run 越界");
        await expectErrCode(() => directTools.readProposal(reqCtx, { proposalId: "prop-other" }), "TARGET_SCOPE_MISMATCH", "read_proposal 越界");
        await expectErrCode(() => directTools.readWork(reqCtx, { workId: workBId }), "TARGET_SCOPE_MISMATCH", "read_work 跨作品");
        await expectErrCode(() => directTools.readWork(reqCtx, { workId: workAId, activate: true }), "AUTHORIZATION_REQUIRED", "read_work activate");
        await expectErrCode(() => directTools.readArtifact(reqCtx, { artifactId: workBArtId, revisionId: workBRevId }), "TARGET_SCOPE_MISMATCH", "read_artifact 跨作品");
        await expectErrCode(() => directTools.readArtifact(reqCtx, { artifactId: unapprovedArtId, revisionId: unapprovedRevId }), "AUTHORIZATION_REQUIRED", "read_artifact 未授权草稿");
        await expectErrCode(() => directTools.readArtifact(reqCtx, { artifactId: projArtId, revisionId: projRevId }), "AUTHORIZATION_REQUIRED", "read_artifact 代码工程");

        // 4) edit_video 非 direct 与 render_project 越权参数（code_project / production / 覆盖未受理草稿 / parent）全部硬拦
        await expectErrCode(() => directTools.editVideo(reqCtx, { action: "read" }), "AUTHORIZATION_REQUIRED", "edit_video read");
        await expectErrCode(() => directTools.editVideo(reqCtx, { action: "patch", runId: runA.id, baseRevisionId: runOutput.revisionId, originalGain: 0.5 }), "AUTHORIZATION_REQUIRED", "edit_video patch");
        const validRef = { kind: "artifact_revision" as const, artifactId: runOutput.artifactId, revisionId: runOutput.revisionId, digest: runOutputDigest };
        await expectErrCode(() => directTools.renderProject(reqCtx, {
          workId: workAId, title: "禁止代码渲染", scope: "越权", purpose: "draft",
          inputSources: [validRef], reviewInputs: [],
          operations: [{
            operationId: "code", outputSlot: "out", target: finalVideoTarget(),
            inputs: [{ kind: "artifact_revision", artifactId: projArtId, revisionId: projRevId, digest: "4".repeat(64) }],
            parameters: {
              assembly: "code_project",
              projectRevision: { artifactId: projArtId, revisionId: projRevId },
              entrypoint: { argv: ["node", "index.js"] },
              outputPath: "out.mp4",
              expectedMediaKind: "video",
              format: "mp4",
              width: 1280,
              height: 720,
              fps: 24,
            },
          }],
        }), "AUTHORIZATION_REQUIRED", "render_project code_project");
        await expectErrCode(() => directTools.renderProject(reqCtx, {
          workId: workAId, title: "禁止签发production", scope: "越权", purpose: "production",
          inputSources: [validRef], reviewInputs: [],
          operations: [{
            operationId: "mix", outputSlot: "out", target: finalVideoTarget(), inputs: [validRef],
            parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, segmentIds: ["s1"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 }] },
          }],
        }), "AUTHORIZATION_REQUIRED", "render_project production");
        await expectErrCode(() => directTools.renderProject(reqCtx, {
          workId: workAId, title: "禁止覆盖未受理草稿", scope: "越权", purpose: "draft",
          inputSources: [validRef], reviewInputs: [],
          operations: [{
            operationId: "mix", outputSlot: "out",
            target: { group: { mode: "existing", groupId: existingGroup.id }, item: { mode: "existing", itemId: existingItem.id } },
            inputs: [validRef],
            parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, segmentIds: ["s1"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 }] },
          }],
        }), "AUTHORIZATION_REQUIRED", "render_project 覆盖既有未受理草稿");
        await expectErrCode(() => directTools.renderProject(reqCtx, {
          workId: workAId, title: "禁止带parent继承", scope: "越权", purpose: "draft",
          inputSources: [validRef], reviewInputs: [],
          operations: [{
            operationId: "mix", outputSlot: "out", target: finalVideoTarget(), inputs: [validRef],
            parameters: { assembly: "mixed_concat", format: "mp4", width: 1280, height: 720, segmentIds: ["s1"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 }] },
          }],
        }, runA.id), "AUTHORIZATION_REQUIRED", "render_project parent");

        directChecksRan = true;
      } catch (error) {
        directChecksError = error;
      }
      return fauxAssistantMessage("业务出口硬拦测试完毕。");
    },
  ]);

  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, conv.id);
  if (directChecksError) throw directChecksError;
  assert.equal(directChecksRan, true, "直调 BusinessTools 硬拦检查必须执行完成");
});

test("提案 armed 时回复提案发取消或改提示词即时撤销并推送 proposal.changed；回复确认制作（acceptMessage）仍正常绑定并接续", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-cont-proposal-reply-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-16T02:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const prepareArmed = async (title: string) => {
    const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title }).conversation;
    let wId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title })]),
      ctx => {
        const works = parseFrameState(ctx)!.works as { id: string }[];
        wId = works[0]!.id;
        return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: wId,
            title: `${title}提案`,
            purpose: "draft",
            scope: "生成原片",
            inputSources: [],
            reviewInputs: [],
            outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
              inputs: [{ kind: "text", text: "海湾帆船。\n镜头1：启航。\n镜头2：远航。" }],
              parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            }],
            finalOutput: { operationId: "video", outputSlot: "final" },
          },
        }))]);
      },
      () => fauxAssistantMessage("提案已就绪。"),
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput("用 Flow 做20秒，出好后直接帮我合并成片，不用等我"));
    await waitIdle(runtime, conv.id);
    const proposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
    assert.equal(proposal.autoEdit, "planned");
    assert.equal(getContinuationForProposal(runtime.database, proposal.id)?.state, "armed_on_proposal");
    return { convId: conv.id, workId: wId, proposal };
  };

  // (1) 带 proposalRef 回复“不要自动剪只要原片”：必须即时撤销 armed_on_proposal、投影 autoEdit=stopped 并写入 proposal.changed
  const caseCancel = await prepareArmed("回复提案取消自动剪");
  const evBefore1 = runtime.database.prepare(
    "SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?",
  ).pluck().get(caseCancel.convId, caseCancel.proposal.id) as number;
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("好的，只出原片不自动剪。")]);
  await runtime.service.sendMessage(ownerId, caseCancel.convId, msgInput("不要自动剪只要原片", {
    proposalRef: { proposalId: caseCancel.proposal.id, digest: caseCancel.proposal.digest },
  }));
  // 在回合刚落库、甚至未等 Pi 回复前即可同步看到撤销结果，等空闲后复核一致
  assert.equal(getContinuationForProposal(runtime.database, caseCancel.proposal.id)?.state, "cancelled");
  assert.equal(runtime.service.readProposal(ownerId, caseCancel.proposal.id).autoEdit, "stopped");
  const evAfter1 = runtime.database.prepare(
    "SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?",
  ).pluck().get(caseCancel.convId, caseCancel.proposal.id) as number;
  assert.ok(evAfter1 > evBefore1, "回复提案取消自动剪必须即时写入 proposal.changed 事件");
  await waitIdle(runtime, caseCancel.convId);

  // (2) 带 proposalRef 回复改提示词：同样必须即时撤销 armed_on_proposal 并写入 proposal.changed
  const caseModify = await prepareArmed("回复提案改提示词");
  const evBefore2 = runtime.database.prepare(
    "SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?",
  ).pluck().get(caseModify.convId, caseModify.proposal.id) as number;
  runtime.host.faux!.setResponses([() => fauxAssistantMessage("好的，我按新提示词调整。")]);
  await runtime.service.sendMessage(ownerId, caseModify.convId, msgInput("把第二镜提示词改成金色晚霞", {
    proposalRef: { proposalId: caseModify.proposal.id, digest: caseModify.proposal.digest },
  }));
  assert.equal(getContinuationForProposal(runtime.database, caseModify.proposal.id)?.state, "cancelled");
  assert.equal(runtime.service.readProposal(ownerId, caseModify.proposal.id).autoEdit, "stopped");
  const evAfter2 = runtime.database.prepare(
    "SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?",
  ).pluck().get(caseModify.convId, caseModify.proposal.id) as number;
  assert.ok(evAfter2 > evBefore2, "回复提案改提示词必须即时写入 proposal.changed 事件");
  await waitIdle(runtime, caseModify.convId);

  // (3) 带 proposalRef 发送精确确认“确认制作”（走 ProductionService.acceptMessage）：
  // 先 admit 绑定 cont.run_id，再落库同时带 proposalIds + runIds 的确认消息，不撤销且出片后正常自动接续交付！
  const caseConfirm = await prepareArmed("回复提案确认制作");
  const confirmReceipt = await runtime.service.sendMessage(ownerId, caseConfirm.convId, msgInput("确认制作", {
    proposalRef: { proposalId: caseConfirm.proposal.id, digest: caseConfirm.proposal.digest },
  }));
  const confirmedRunId = confirmReceipt.receipt.runId!;
  assert.ok(confirmedRunId, "acceptMessage 必须受理并创建 run");
  assert.equal(getContinuationForRun(runtime.database, confirmedRunId)?.state, "waiting_for_run");
  assert.equal(runtime.service.readProposal(ownerId, caseConfirm.proposal.id).autoEdit, "waiting");

  let wokeOnConfirmMessage = 0;
  runtime.host.faux!.setResponses([
    ctx => {
      wokeOnConfirmMessage += 1;
      const cont = parseFrameState(ctx)!.activeContinuation as { triggerRunId: string };
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: cont.triggerRunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct",
        workId: caseConfirm.workId,
        clips: [
          { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
          { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
        ],
      })]);
    },
    () => fauxAssistantMessage("确认制作后自动续剪交付完成。"),
  ]);
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, caseConfirm.convId);
  assert.equal(wokeOnConfirmMessage, 1, "回复提案确认制作后必须正常唤醒自动接续");
  const finalConfirmCont = getContinuationForRun(runtime.database, confirmedRunId)!;
  assert.equal(finalConfirmCont.state, "completed");
  assert.ok(finalConfirmCont.delivery_run_id);
  assert.equal(runtime.service.readProposal(ownerId, caseConfirm.proposal.id).autoEdit, "submitted");
});

test("历史 Flow 原片后续返修：只看与单独交付成片仍被 render_project 阻断，明确「只精修这一镜/完成剪辑并交付新的高清成片」放行本地渲染", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-flow-followup-refine-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-17T03:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "历史Flow原片后续返修" }).conversation;
  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "展台演示后续返修" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "Flow 15 秒原片",
          purpose: "draft",
          scope: "生成单镜原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "展台讲解员正面出镜介绍工艺。" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("原片提案已准备好。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("帮我用 Flow 生成一条15秒原片"));
  await waitIdle(runtime, conv.id);

  const proposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const flowRun = runtime.service.acceptProposal(ownerId, proposal.id, { commandId: cmd(), proposalDigest: proposal.digest }).run;
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  const completedFlowRun = runtime.service.getRun(ownerId, flowRun.id);
  assert.equal(completedFlowRun.state, "succeeded");
  const flowOutput = completedFlowRun.outputRevisions[0]!;
  const flowDigest = runtime.service.readRevision(ownerId, flowOutput.artifactId, flowOutput.revisionId).digest;
  const flowRef = { kind: "artifact_revision" as const, artifactId: flowOutput.artifactId, revisionId: flowOutput.revisionId, digest: flowDigest };

  const renderCall = (title: string) => fauxToolCall("render_project", asJsonArgs({
    workId,
    title,
    scope: "本地精修合成",
    purpose: "draft",
    inputSources: [flowRef],
    reviewInputs: [],
    operations: [{
      operationId: "mix",
      outputSlot: "out",
      target: finalVideoTarget(),
      inputs: [flowRef],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1280,
        height: 720,
        segmentIds: ["s1"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 }],
      },
    }],
  }));

  // (1) 反例：仅看问题不改，仍被阻断
  let watchBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([renderCall("只看不应渲染")]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, true);
      watchBlocked = (res.content[0] as { text: string }).text;
      return fauxAssistantMessage("仅查看问题，未执行渲染。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("先只看这一镜和前后出镜的问题，别动手"));
  await waitIdle(runtime, conv.id);
  assert.match(watchBlocked, /尚未获得剪辑或合并授权|只看|仅诊断|先别修改/);

  // (2) 反例：单独“交付新的高清成片”无剪辑/合并/精修动词，绝不松动授权
  let deliverOnlyBlocked = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([renderCall("仅交付不应渲染")]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, true);
      deliverOnlyBlocked = (res.content[0] as { text: string }).text;
      return fauxAssistantMessage("缺少明确剪辑指令，暂不渲染。");
    },
  ]);
  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput("沿用刚才选对的人物和素材，原来其他镜头不变，直接交付新的高清成片，保留旧版，不重新生成素材。"),
  );
  await waitIdle(runtime, conv.id);
  assert.match(deliverOnlyBlocked, /当前已有 Flow 原片，但本轮尚未获得剪辑或合并授权/);

  // (3) 正例：后续返修明确「只精修这一镜」+「请直接完成剪辑并交付新的高清成片」，本地渲染正常受理并完成
  let refinedRunId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([renderCall("精修后的高清成片")]),
    ctx => {
      const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(res.isError, false, (res.content[0] as { text: string }).text);
      const text = (res.content[0] as { text: string }).text;
      const jsonStart = text.indexOf("{");
      refinedRunId = (JSON.parse(text.slice(jsonStart)) as { runId: string }).runId;
      return fauxAssistantMessage("已按要求精修该镜并提交高清成片渲染。");
    },
  ]);
  await runtime.service.sendMessage(
    ownerId,
    conv.id,
    msgInput(
      "这一版脸已经对了，刚才换的展台这一个镜头还有穿帮。领夹麦跑到了画面左边，胸牌突然多了照片，人物也比前后小。请把这一镜的麦克风方向、胸牌样式、人物大小和前后出镜统一，胸牌要随人移动，别出现反字或多余小字。字幕和右上角提示的内容、位置、颜色、大小、节奏都要跟原片一致，特别是“传统工艺介绍”这句和嘴型。可以使用本片前后出镜、这一镜和此前选定备选的必要画面与对白片段给当前模型比对。沿用刚才选对的人物和素材，只精修这一镜，原来其他镜头、配音、音乐不变。请直接完成剪辑并交付新的高清成片，保留旧版，不重新生成素材。",
    ),
  );
  await waitIdle(runtime, conv.id);
  assert.ok(refinedRunId, "后续明确精修并完成剪辑交付时 render_project 必须成功受理");
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(ownerId, refinedRunId).state, "succeeded");
});

// —— 4. D 修复：统一消息事实判定（等待/排队/执行前/重启一致）、真实审阅按钮联测与停止/失败/结束反馈 ——

test("D-1 统一消息事实判定：普通未枚举聊天/纯继续/无关纯认可保留原委托，明确停手/延后/改指令/换版输入立即撤销（入库/启动/执行前/重启四阶段一致）", async (t: TestContext) => {
  // 1) 不再依赖封闭白名单：通过真实冻结事实入口与生产分类路径验证普通未枚举聊天、自然语气询问、纯礼貌、纯继续与能力询问不直接冲突，仅明确停手/延后与明确改指令/撤回授权立撤
  const okFollowUpTexts = [
    "还在吗",
    "可以了没",
    "搞定了吗",
    "好了叫我",
    "不用等我，继续做",
    "这片子明天要发给客户，我先去开个会",
    "别担心原片慢，我等着就行",
    "等会我要发给客户",
    "帮我看看进度",
    "请查一下好了没",
    "还要多久",
    "还要多久啊",
    "现在怎么样了",
    "多久可以好",
    "现在有结果了吗",
    "好的谢谢",
    "怎么卡住了呢",
    "还要多久，配乐能换吗",
    "继续",
    "你继续",
    "好的，知道了，继续吧",
    "进度怎么样了",
    "剪完了吗？",
    "现在到哪一步了",
    "成片后还能改字幕吗？",
  ];
  const blockedFollowUpTexts = [
    "停",
    "停！",
    "等下",
    "先等等",
    "先别动",
    "撤销授权",
    "不要再外发",
    "不允许外发了",
    "这张照片不许再用",
    "别用我的声音",
    "先停手",
    "先别剪",
    "我先看看原片",
    "不要用旧素材，改用新授权的片段",
    "改成10秒竖屏",
    "能把配乐换成钢琴吗",
    "继续但不要用原片",
    "继续，把配乐换掉",
    "换个轻快的配乐行不行",
    "把第二镜提示词改成金色晚霞",
  ];
  for (const okText of okFollowUpTexts) {
    const facts = buildInstructionFacts(okText);
    assert.equal(facts.cancelOrDefer, false, `普通聊天不得误判为停手/延后：${okText}`);
    assert.equal(facts.explicitInstructionChange, false, `普通聊天不得误判为明确改指令：${okText}`);
  }
  for (const blockedText of blockedFollowUpTexts) {
    const facts = buildInstructionFacts(blockedText);
    assert.equal(facts.cancelOrDefer || facts.explicitInstructionChange, true, `明确停手、撤回授权或改指令必须立即拦截：${blockedText}`);
  }
  for (const stopText of ["停", "停！", "等下", "先等等", "先别动", "撤销授权", "先停手", "先别剪", "我先看看原片"]) {
    assert.equal(isContinuationCancelOrDefer(stopText), true, `明确停手/等待/撤销授权应判为 cancel/defer：${stopText}`);
  }
  assert.equal(isContinuationCancelOrDefer("不用等我，继续做"), false, "不用等我不得被等下/先等等误伤");
  assert.equal(isContinuationCancelOrDefer("不要用旧素材，改用新授权的片段"), false, "换素材新指令应归类要求变更，而非用户停手");
  for (const revokeText of [
    "不要再外发",
    "不允许外发了",
    "这张照片不许再用",
    "别用我的声音",
    "不要用旧素材，改用新授权的片段",
    "能把配乐换成钢琴吗",
    "继续但不要用原片",
    "换个轻快的配乐行不行",
  ]) {
    assert.equal(isExplicitInstructionChange(revokeText), true, `撤回素材/外发授权或明确改指令应立撤：${revokeText}`);
  }
  assert.equal(isPureStatusInquiry("还要多久啊"), true);
  assert.equal(isPureStatusInquiry("怎么卡住了呢"), true);
  assert.equal(isPureStatusInquiry("现在有结果了吗"), true);

  // 2) 真实已迁移 SQLite 表结构下逐条核对：写入(waiting_for_run) / 启动回查(enqueued->running) / 执行前(requireLiveContinuation) / 重启回查(reconcileDirectorContinuations) 完全一致
  const dir = await mkdtemp(path.join(tmpdir(), "director-d-matrix-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-19T08:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "D矩阵" }).conversation;
  let workId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "矩阵作品A" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId,
          title: "矩阵提案",
          purpose: "draft",
          scope: "矩阵原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "清晨海湾帆船。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案已就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, conv.id, msgInput("全权委托你用 Flow 做一条20秒完整横屏成片，原片出好后直接自动合并交付"));
  await waitIdle(runtime, conv.id);
  const proposal = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
  const run = runtime.service.acceptProposal(ownerId, proposal.id, {
    commandId: cmd(),
    proposalDigest: proposal.digest,
  }).run;
  const baseCont = getContinuationForRun(runtime.database, run.id)!;
  const contId = baseCont.id;
  const db = runtime.database;

  // 对全部 45 条自由文本经真实生产分类入口 classifyUserMessageForContinuation + buildInstructionFacts 逐条验证
  for (const okText of okFollowUpTexts) {
    assert.equal(
      classifyUserMessageForContinuation(db, baseCont, {
        kind: "chat",
        instructionFacts: buildInstructionFacts(okText),
        target: null,
        references: { proposalIds: [], runIds: [] },
      }).effect,
      "preserve",
      `生产分类路径应保留普通聊天：${okText}`,
    );
  }
  for (const blockedText of blockedFollowUpTexts) {
    assert.equal(
      classifyUserMessageForContinuation(db, baseCont, {
        kind: "chat",
        instructionFacts: buildInstructionFacts(blockedText),
        target: null,
        references: { proposalIds: [], runIds: [] },
      }).effect,
      "cancel",
      `生产分类路径必须立即拦截停手/撤回/改指令：${blockedText}`,
    );
  }

  const approveConf = (
    targetWorkId: string,
    action: "approve" | "approve_and_continue" | "finalize_video" = "approve",
  ): WorkReviewConfirmation => ({
    workId: targetWorkId,
    groupId: "grp-other",
    action,
    items: [{
      itemId: "item-voice",
      source: { kind: "artifact_revision" as const, artifactId: "art-other", revisionId: "rev-other", digest: "sha256:other" },
    }],
  });

  type MatrixCase = {
    label: string;
    text: string;
    reviewConfirmation?: Parameters<typeof insertMessage>[2]["reviewConfirmation"];
    reviewContext?: Parameters<typeof insertMessage>[2]["reviewContext"];
    expected: "preserve" | "user_cancelled_or_deferred" | "superseded_by_new_instruction";
    expectedAutoEdit: "waiting" | "stopped";
    expectedReason?: "user_stopped" | "instruction_changed";
  };
  const cases: MatrixCase[] = [
    { label: "同作另一组纯认可(含自定义标题先别剪)", text: "认可 先别剪说明 这一版。", reviewConfirmation: approveConf(workId, "approve"), expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "另一作品纯认可", text: "认可「配音」这一版。", reviewConfirmation: approveConf("work-other", "approve"), expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "未枚举普通聊天(还在吗)", text: "还在吗", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "未枚举普通聊天(可以了没)", text: "可以了没", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "未枚举日常留言", text: "这片子明天要发客户，我先倒杯水", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "纯礼貌", text: "好的谢谢", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "卡顿询问", text: "怎么卡住了呢", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "自然语气耗时询问", text: "还要多久啊", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "状态询问", text: "现在怎么样了", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "能力询问组合", text: "还要多久，配乐能换吗", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "礼貌+纯继续", text: "好的，知道了，继续吧", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "不用等我继续做", text: "不用等我，继续做", expected: "preserve", expectedAutoEdit: "waiting" },
    { label: "单字停", text: "停！", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "等下", text: "等下", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "先等等", text: "先等等", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "先别动", text: "先别动", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "撤销授权", text: "撤销授权", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "明确停手", text: "先停手", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "明确延后", text: "先别剪", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "先看原片", text: "我先看看原片", expected: "user_cancelled_or_deferred", expectedAutoEdit: "stopped", expectedReason: "user_stopped" },
    { label: "撤回外发授权(不要再外发)", text: "不要再外发", expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "撤回外发授权(不允许外发了)", text: "不允许外发了", expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "倒装撤回照片授权", text: "这张照片不许再用", expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "撤回个人声音授权", text: "别用我的声音", expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "换素材新指令", text: "不要用旧素材，改用新授权的片段", expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "委婉换配乐指令", text: "能把配乐换成钢琴吗", expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "转折否定原片", text: "继续但不要用原片", expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "同作认可并继续", text: "认可并继续这一版。", reviewConfirmation: approveConf(workId, "approve_and_continue"), expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "同作定稿", text: "定稿这一版。", reviewConfirmation: approveConf(workId, "finalize_video"), expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
    { label: "同作用这版继续上下文", text: "继续", reviewContext: { workId, groupId: "grp-other", intent: "continue" }, expected: "superseded_by_new_instruction", expectedAutoEdit: "stopped", expectedReason: "instruction_changed" },
  ];

  for (const item of cases) {
    db.exec("SAVEPOINT d_case");
    const msgId = `msg-case-${++seq}`;
    insertMessage(db, clock(), {
      id: msgId,
      ownerId,
      conversationId: conv.id,
      requestId: null,
      role: "user",
      kind: "chat",
      state: "completed",
      text: item.text,
      target: null,
      references: emptyReferences(),
      createdSeq: nextSeq(db, "messages", conv.id),
      ...(item.reviewConfirmation ? { reviewConfirmation: item.reviewConfirmation } : {}),
      ...(item.reviewContext ? { reviewContext: item.reviewContext } : {}),
    });

    // 1) 入库阶段判定
    const afterInsert = getContinuationForRun(db, run.id)!;
    const afterProp = runtime.service.readProposal(ownerId, proposal.id);
    if (item.expected === "preserve") {
      assert.equal(afterInsert.state, "waiting_for_run", `${item.label}: 入库应保持 waiting_for_run`);
      assert.equal(afterInsert.cancel_reason, null, `${item.label}: 入库不应写 cancel_reason`);
      assert.equal(afterProp.autoEdit, "waiting", `${item.label}: 提案应保持 waiting`);
      assert.equal(afterProp.autoEditReason, undefined);
    } else {
      assert.equal(afterInsert.state, "cancelled", `${item.label}: 入库应立刻取消`);
      assert.equal(afterInsert.cancel_reason, item.expected, `${item.label}: 入库 cancel_reason 必须精确`);
      assert.equal(afterProp.autoEdit, item.expectedAutoEdit, `${item.label}: autoEdit 投影`);
      assert.equal(afterProp.autoEditReason, item.expectedReason, `${item.label}: autoEditReason 投影`);
    }

    // 2) 启动回查阶段（模拟只放过入库、单独验证 startContinuationTurn 统一回查）
    const fakeReqId = `req-cont-${++seq}`;
    const fakeNoticeMsgId = `msg-cont-notice-${seq}`;
    db.prepare(`
      INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,references_json,created_seq,created_at,updated_at)
      VALUES(?,?,?,?,'system_notice','notice','queued',1,'接续排队','{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}',?,?,?)
    `).run(fakeNoticeMsgId, conv.id, ownerId, fakeReqId, nextSeq(db, "messages", conv.id), clock(), clock());
    db.prepare(`
      INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,state,stop_requested,delivery_closed,message_id,created_at,updated_at)
      VALUES(?,?,?,?,?,'new',?,'queued',0,0,?,?,?)
    `).run(fakeReqId, conv.id, ownerId, `cmd-cont-${seq}`, "cont", 100 + seq, fakeNoticeMsgId, clock(), clock());
    db.prepare("UPDATE director_continuations SET state='enqueued', cancel_reason=NULL, continuation_request_id=? WHERE id=?")
      .run(fakeReqId, contId);
    const started = startContinuationTurn(db, clock(), fakeReqId);
    const afterStart = getContinuationForRun(db, run.id)!;
    if (item.expected === "preserve") {
      assert.equal(started?.state, "running", `${item.label}: 启动回查必须允许进入 running`);
      // 3) 执行前工具守卫 requireLiveContinuation 复核
      assert.equal(requireLiveContinuation(db, fakeReqId)?.id, contId, `${item.label}: 执行前复核必须放行`);
    } else {
      assert.equal(started, null, `${item.label}: 启动回查必须拒绝执行`);
      assert.equal(afterStart.cancel_reason, item.expected, `${item.label}: 启动回查 cancel_reason 必须一致`);
      // 3) 若强行置 running，执行前工具守卫 requireLiveContinuation 仍须立即拦截
      db.prepare("UPDATE director_continuations SET state='running', cancel_reason=NULL WHERE id=?").run(contId);
      assert.throws(() => requireLiveContinuation(db, fakeReqId), /用户已发出取消或新指令/, `${item.label}: 执行前防线必须拦截`);
    }

    db.exec("ROLLBACK TO d_case");
    db.exec("RELEASE d_case");
  }

  // 4) 重启回查：reconcileDirectorContinuations 对 enqueued / waiting_for_run 均与入库共用同一判定
  const contQueuedReqId = `req-queued-${++seq}`;
  db.exec("SAVEPOINT d_reconcile");
  const nMsgId = `msg-notice-${++seq}`;
  db.prepare(`
    INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,references_json,created_seq,created_at,updated_at)
    VALUES(?,?,?,?,'system_notice','notice','queued',1,'接续排队','{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}',?,?,?)
  `).run(nMsgId, conv.id, ownerId, contQueuedReqId, nextSeq(db, "messages", conv.id), clock(), clock());
  db.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,state,stop_requested,delivery_closed,message_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'new',99,'queued',0,0,?,?,?)
  `).run(contQueuedReqId, conv.id, ownerId, `cmd-q-${seq}`, "cont", nMsgId, clock(), clock());
  db.prepare("UPDATE director_continuations SET state='enqueued', cancel_reason=NULL, continuation_request_id=? WHERE id=?")
    .run(contQueuedReqId, contId);
  // 模拟崩溃窗口中落库了“不要用旧素材...”但未跑完撤销钩子 -> 重启 reconcileDirectorContinuations 必须补撤销并停掉排队请求
  const crashFollowUpText = "不要用旧素材，改用新授权的片段";
  db.prepare(`
    INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,references_json,instruction_facts_json,created_seq,created_at,updated_at)
    VALUES(?,?,?,NULL,'user','chat','queued',1,?,'{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}',?,?,?,?)
  `).run(`msg-crash-${++seq}`, conv.id, ownerId, crashFollowUpText, JSON.stringify(buildInstructionFacts(crashFollowUpText)), nextSeq(db, "messages", conv.id), clock(), clock());
  db.exec("RELEASE d_reconcile");

  const kickedAfterCrash = reconcileDirectorContinuations(db, clock);
  assert.equal(kickedAfterCrash.includes(conv.id), false, "重启回查发现新指令后不得唤醒已失效接续");
  assert.equal(getContinuationForRun(db, run.id)?.state, "cancelled");
  assert.equal(getContinuationForRun(db, run.id)?.cancel_reason, "superseded_by_new_instruction");
  assert.equal(
    db.prepare("SELECT state FROM requests WHERE id = ?").pluck().get(contQueuedReqId),
    "stopped",
    "重启回查取消接续时须同步停止对应排队请求",
  );
});

test("D-2 真实审阅按钮/聊天/重启端到端：无关纯认可与问答保留原委托且仅续一次；换版认可或新指令即使执行失败仍立刻撤销；区分失败/结束/停手反馈", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-d-e2e-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-19T09:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  let runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const toolErrors: string[] = [];
  const assertLastToolOk = (ctx: TranscriptContext) => {
    const res = ctx.messages.filter(m => m.role === "toolResult").at(-1);
    if (!res) toolErrors.push("missing toolResult");
    else if (res.isError) toolErrors.push(JSON.stringify(res.content));
  };

  // ── 场景 A：等待期间点同作品另一组真实纯认可按钮（标题含“先别剪”）+ 发礼貌/卡顿/能力询问/纯继续 + 服务重启 -> 原委托完整保留且仅续一次 ──
  const convKeep = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "D端到端保留" }).conversation;
  let keepWorkId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "海湾保留作品" })]),
    ctx => {
      assertLastToolOk(ctx);
      keepWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: keepWorkId,
          title: "海湾原片提案",
          purpose: "draft",
          scope: "两镜原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "海湾帆船。\n镜头1：启航。\n镜头2：归港。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    ctx => {
      assertLastToolOk(ctx);
      return fauxAssistantMessage([
        fauxToolCall("deliver_artifacts", asJsonArgs({
          items: [{
            mode: "create",
            kind: "script",
            title: "先别剪旁白稿",
            content: { format: "markdown", text: "# 旁白\n清晨海风拂过港湾。" },
          }],
          reviewGroups: [{
            workId: keepWorkId,
            group: { mode: "create", key: "narration", title: "旁白稿件", nextIntent: "认可后备查" },
            items: [{
              item: { mode: "create", key: "narration-script", label: "先别剪旁白稿", role: "content", required: false },
              itemIndex: 0,
              inputSources: [],
              reviewInputs: [],
              purpose: "draft",
            }],
          }],
        })),
      ]);
    },
    ctx => {
      assertLastToolOk(ctx);
      return fauxAssistantMessage("提案与旁白稿已就绪。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, convKeep.id, msgInput("全权委托你用 Flow 做一条20秒完整横屏成片，原片出好后直接自动合并交付"));
  await waitIdle(runtime, convKeep.id);
  assert.deepEqual(toolErrors, [], "场景 A 首轮工具均应成功");
  const keepProposal = runtime.service.listProposals(ownerId, convKeep.id, undefined, 10).items[0]!;
  const keepRun = runtime.service.acceptProposal(ownerId, keepProposal.id, {
    commandId: cmd(),
    proposalDigest: keepProposal.digest,
  }).run;
  assert.equal(runtime.service.readProposal(ownerId, keepProposal.id).autoEdit, "waiting");

  // 真实审阅按钮：对同作品另一组「先别剪旁白稿」点纯认可（不进 Pi，不新增制作，不把标题里的“先别剪”当停手）
  const keepWork = runtime.service.readWork(ownerId, keepWorkId);
  const scriptGroup = keepWork.reviewGroups.find(g => g.title === "旁白稿件")!;
  const scriptItem = scriptGroup.items[0]!;
  assert.ok(scriptItem.draft?.kind === "artifact_revision");
  const approveRes = await runtime.service.sendMessage(ownerId, convKeep.id, msgInput("认可「先别剪旁白稿」这一版。", {
    reviewConfirmation: {
      workId: keepWorkId,
      groupId: scriptGroup.id,
      action: "approve",
      items: [{ itemId: scriptItem.id, source: scriptItem.draft }],
    },
  }));
  assert.equal(approveRes.receipt.state, "completed", "纯认可不进 Pi 队列，不新增制作");
  assert.equal(runtime.service.readProposal(ownerId, keepProposal.id).autoEdit, "waiting");
  assert.equal(runtime.service.listRuns(ownerId, convKeep.id, undefined, 10).items.length, 1, "纯认可绝不新增制作单");

  // 等待期间用户发礼貌、卡顿询问、自然语气+能力询问、纯继续：均保留原委托
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage("不客气，原片正在生成中。"),
    () => fauxAssistantMessage("目前正常运行中，没有卡住。"),
    () => fauxAssistantMessage("预计很快完成；成片后配乐可以在工作台或对话里更换。"),
    () => fauxAssistantMessage("好的，按原计划继续等待原片完成后自动剪合。"),
  ]);
  for (const chat of ["好的谢谢", "怎么卡住了呢", "还要多久啊，配乐能换吗", "好的，知道了，继续吧"]) {
    await runtime.service.sendMessage(ownerId, convKeep.id, msgInput(chat));
    await waitIdle(runtime, convKeep.id);
    assert.equal(runtime.service.readProposal(ownerId, keepProposal.id).autoEdit, "waiting", `发送「${chat}」后必须保留原委托`);
  }

  // 服务重启后复查仍保持 waiting_for_run，跑完原片后仅自动续剪一次并交付
  await runtime.close();
  let keepWokeCount = 0;
  runtime = await openDirectorRuntime(dir, mock.client, clock, [
    ctx => {
      keepWokeCount += 1;
      const cont = parseFrameState(ctx)!.activeContinuation as { triggerRunId: string };
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: cont.triggerRunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct",
        workId: keepWorkId,
        clips: [
          { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
          { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
        ],
      })]);
    },
    () => fauxAssistantMessage("已自动合并交付 20 秒成片。"),
  ]);
  assert.equal(getContinuationForRun(runtime.database, keepRun.id)?.state, "waiting_for_run");
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convKeep.id);
  assert.equal(keepWokeCount, 1, "保留原委托后出片必须且仅自动续剪一次");
  const keepFinalProp = runtime.service.readProposal(ownerId, keepProposal.id);
  assert.equal(keepFinalProp.autoEdit, "submitted");
  assert.equal(keepFinalProp.autoEditReason, undefined);

  // ── 场景 B：同作品纯认可“更换接续冻结输入的修订 v2” -> 立即撤销（instruction_changed）并推 proposal.changed ──
  const convSwap = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "换版输入撤销" }).conversation;
  let swapWorkId = "";
  let swapScriptArtId = "";
  let swapScriptGroupId = "";
  let swapScriptItemId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "换版输入作品" })]),
    ctx => {
      assertLastToolOk(ctx);
      swapWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("deliver_artifacts", asJsonArgs({
        items: [{
          mode: "create",
          kind: "script",
          title: "脚本",
          content: { format: "markdown", text: "# v1\n第一版脚本" },
        }],
        reviewGroups: [{
          workId: swapWorkId,
          group: { mode: "create", key: "content", title: "分镜脚本", nextIntent: "认可脚本后生成原片" },
          items: [{
            item: { mode: "create", key: "script", label: "脚本", role: "content", required: true },
            itemIndex: 0,
            inputSources: [],
            reviewInputs: [],
            purpose: "production",
          }],
        }],
      }))]);
    },
    ctx => {
      assertLastToolOk(ctx);
      return fauxAssistantMessage("脚本 v1 已就绪。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, convSwap.id, msgInput("先准备一版脚本"));
  await waitIdle(runtime, convSwap.id);
  assert.deepEqual(toolErrors, [], "场景 B v1 交付应成功");
  const swapWork1 = runtime.service.readWork(ownerId, swapWorkId);
  swapScriptGroupId = swapWork1.reviewGroups[0]!.id;
  swapScriptItemId = swapWork1.reviewGroups[0]!.items[0]!.id;
  const v1Source = swapWork1.reviewGroups[0]!.items[0]!.draft!;
  assert.ok(v1Source.kind === "artifact_revision");
  swapScriptArtId = v1Source.artifactId;
  await runtime.service.sendMessage(ownerId, convSwap.id, msgInput("认可脚本 v1。", {
    reviewConfirmation: {
      workId: swapWorkId,
      groupId: swapScriptGroupId,
      action: "approve",
      items: [{ itemId: swapScriptItemId, source: v1Source }],
    },
  }));
  const swapWorkApproved = runtime.service.readWork(ownerId, swapWorkId);
  const v1ConfId = swapWorkApproved.reviewGroups[0]!.items[0]!.confirmationId!;

  // 交付脚本 v2 作为待审草稿（此时 approved 仍是 v1，draft 为 v2）
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("deliver_artifacts", asJsonArgs({
      items: [{
        mode: "revise",
        artifactId: swapScriptArtId,
        baseRevisionId: v1Source.revisionId,
        title: "脚本",
        kind: "script",
        content: { format: "markdown", text: "# v2\n改成夜景脚本" },
      }],
    }))]),
    ctx => {
      assertLastToolOk(ctx);
      return fauxAssistantMessage("脚本 v2 待审草稿已备好。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, convSwap.id, msgInput("再准备一版夜景脚本草稿备用。"));
  await waitIdle(runtime, convSwap.id);
  assert.deepEqual(toolErrors, [], "场景 B v2 修订应成功");
  const swapWorkV2 = runtime.service.readWork(ownerId, swapWorkId);
  const v2Draft = swapWorkV2.reviewGroups[0]!.items[0]!.draft!;
  assert.ok(v2Draft.kind === "artifact_revision" && v2Draft.revisionId !== v1Source.revisionId);

  // 准备消费已认可脚本 v1 的全权委托提案并受理，随后用户在等待期点真实审阅按钮纯认可脚本 v2
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId: swapWorkId,
        title: "脚本v1原片",
        purpose: "draft",
        scope: "基于脚本v1原片",
        inputSources: [],
        reviewInputs: [{ groupId: swapScriptGroupId, itemId: swapScriptItemId, source: v1Source, confirmationId: v1ConfId }],
        outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
          inputs: [{ kind: "text", text: "按脚本 v1 生成海湾帆船。" }],
          parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "video", outputSlot: "final" },
      },
    }))]),
    ctx => {
      assertLastToolOk(ctx);
      return fauxAssistantMessage("提案已就绪。");
    },
  ]);
  await runtime.service.sendMessage(ownerId, convSwap.id, msgInput("全权委托你按已认可脚本做出20秒完整横屏成片，原片出好后直接自动合并交付"));
  await waitIdle(runtime, convSwap.id);
  assert.deepEqual(toolErrors, [], "场景 B 提案准备应成功");
  const swapProp = runtime.service.listProposals(ownerId, convSwap.id, undefined, 10).items[0]!;
  const swapRun = runtime.service.acceptProposal(ownerId, swapProp.id, {
    commandId: cmd(),
    proposalDigest: swapProp.digest,
  }).run;
  const swapCursorBefore = runtime.service.snapshot(ownerId, convSwap.id).eventCursor;
  assert.equal(runtime.service.readProposal(ownerId, swapProp.id).autoEdit, "waiting");

  // 等待期通过真实审阅按钮纯认可 v2（变更了接续冻结输入！）
  await runtime.service.sendMessage(ownerId, convSwap.id, msgInput("认可脚本 v2。", {
    reviewConfirmation: {
      workId: swapWorkId,
      groupId: swapScriptGroupId,
      action: "approve",
      items: [{ itemId: swapScriptItemId, source: v2Draft }],
    },
  }));
  const swapPropAfter = runtime.service.readProposal(ownerId, swapProp.id);
  assert.equal(swapPropAfter.autoEdit, "stopped", "纯认可换版输入必须立即撤销旧接续");
  assert.equal(swapPropAfter.autoEditReason, "instruction_changed");
  assert.equal(getContinuationForRun(runtime.database, swapRun.id)?.cancel_reason, "superseded_by_new_instruction");
  const swapEvents = runtime.service.eventsAfter(ownerId, convSwap.id, swapCursorBefore).events;
  assert.ok(
    swapEvents.some(e => e.kind === "proposal.changed" && e.entityId === swapProp.id),
    "纯认可触发接续撤销时必须推送 proposal.changed",
  );
  // 原片跑完后不按旧输入自动剪合，保留已生成的原片
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convSwap.id);
  assert.equal(runtime.service.listRuns(ownerId, convSwap.id, undefined, 10).items.length, 1, "换版输入撤销后不得触发旧输入自动剪合");
  assert.equal(runtime.service.getRun(ownerId, swapRun.id).state, "succeeded", "换版输入撤销后已生成原片必须保留");

  // ── 场景 C：新指令“不要用旧素材，改用新授权的片段”即使执行失败，仍立即阻止按旧输入剪合 ──
  const convFailNew = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "新指令失败仍撤销" }).conversation;
  let failNewWorkId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "换素材作品" })]),
    ctx => {
      failNewWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: failNewWorkId,
          title: "换素材原片",
          purpose: "draft",
          scope: "原片",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "山谷溪流。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案已就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, convFailNew.id, msgInput("全权委托你用 Flow 做20秒完整成片，出好后直接自动合并交付"));
  await waitIdle(runtime, convFailNew.id);
  const failNewProp = runtime.service.listProposals(ownerId, convFailNew.id, undefined, 10).items[0]!;
  const failNewRun = runtime.service.acceptProposal(ownerId, failNewProp.id, {
    commandId: cmd(),
    proposalDigest: failNewProp.digest,
  }).run;

  // 新指令回合故意抛错失败，但旧接续在消息落库瞬间就必须已被撤销
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage("模型异常", { stopReason: "error", errorMessage: "模拟新指令执行失败" }),
  ]);
  await runtime.service.sendMessage(ownerId, convFailNew.id, msgInput("不要用旧素材，改用新授权的片段"));
  assert.equal(getContinuationForRun(runtime.database, failNewRun.id)?.state, "cancelled", "新指令落库即须撤销旧授权");
  assert.equal(runtime.service.readProposal(ownerId, failNewProp.id).autoEdit, "stopped");
  assert.equal(runtime.service.readProposal(ownerId, failNewProp.id).autoEditReason, "instruction_changed");
  await waitIdle(runtime, convFailNew.id);
  // 跑完原片后绝不能按旧输入自动剪合，原片保留
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, convFailNew.id);
  assert.equal(runtime.service.listRuns(ownerId, convFailNew.id, undefined, 10).items.length, 1, "旧输入自动剪合必须零次触发");
  assert.equal(runtime.service.getRun(ownerId, failNewRun.id).state, "succeeded", "已生成原片必须保留");

  // ── 场景 D：终态反馈精确区分 failed / completed（无交付单不虚构已交付草稿） / user_stopped ──
  assert.deepEqual(
    mapContinuationToAutoEditDetail({ state: "failed", delivery_run_id: null, cancel_reason: "turn_failed" }),
    { autoEdit: "failed" },
  );
  assert.deepEqual(
    mapContinuationToAutoEditDetail({ state: "completed", delivery_run_id: null, cancel_reason: null }),
    { autoEdit: "completed" },
  );
  assert.deepEqual(
    mapContinuationToAutoEditDetail({ state: "cancelled", delivery_run_id: null, cancel_reason: "user_cancelled_or_deferred" }),
    { autoEdit: "stopped", autoEditReason: "user_stopped" },
  );
  assert.deepEqual(
    mapContinuationToAutoEditDetail({ state: "cancelled", delivery_run_id: null, cancel_reason: "superseded_by_new_instruction" }),
    { autoEdit: "stopped", autoEditReason: "instruction_changed" },
  );

  // 端到端验证：接续回合模型失败 -> autoEdit=failed；接续回合正常完成无渲染单 -> autoEdit=completed（不报 stopped/已取消）
  const prepareAccepted = async (title: string) => {
    const c = runtime.service.createConversation(ownerId, { commandId: cmd(), title }).conversation;
    let wId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title })]),
      ctx => {
        wId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
        return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: wId, title: `${title}原片`, purpose: "draft", scope: "原片",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
              inputs: [{ kind: "text", text: "海边灯塔。" }],
              parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            }],
            finalOutput: { operationId: "video", outputSlot: "final" },
          },
        }))]);
      },
      () => fauxAssistantMessage("提案就绪。"),
    ]);
    await runtime.service.sendMessage(ownerId, c.id, msgInput("全权委托你用 Flow 做20秒完整成片，出好后直接自动合并交付"));
    await waitIdle(runtime, c.id);
    const prop = runtime.service.listProposals(ownerId, c.id, undefined, 10).items[0]!;
    const r = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;
    return { convId: c.id, workId: wId, prop, run: r };
  };

  const failTurnCase = await prepareAccepted("接续失败反馈");
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage("失败", { stopReason: "error", errorMessage: "模拟接续模型失败" }),
  ]);
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, failTurnCase.convId);
  assert.equal(runtime.service.readProposal(ownerId, failTurnCase.prop.id).autoEdit, "failed");
  assert.equal(runtime.service.readProposal(ownerId, failTurnCase.prop.id).autoEditReason, undefined);

  const noRenderCase = await prepareAccepted("接续结束无交付单");
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage("已核对原片，暂未直接提交本地剪合，等待你的进一步确认。"),
  ]);
  for (let i = 0; i < 4; i++) await runtime.worker!.pollOnce();
  await waitIdle(runtime, noRenderCase.convId);
  assert.equal(runtime.service.readProposal(ownerId, noRenderCase.prop.id).autoEdit, "completed");
  assert.equal(runtime.service.readProposal(ownerId, noRenderCase.prop.id).autoEditReason, undefined);

  // 重启中断 markInterruptedContinuation -> autoEdit=failed
  const interruptCase = await prepareAccepted("重启中断反馈");
  const intCont = getContinuationForRun(runtime.database, interruptCase.run.id)!;
  const intReqId = `req-int-${++seq}`;
  const intMsgId = `msg-int-${seq}`;
  runtime.database.prepare(`
    INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,references_json,created_seq,created_at,updated_at)
    VALUES(?,?,?,?,'system_notice','notice','running',1,'接续运行中','{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}',?,?,?)
  `).run(intMsgId, interruptCase.convId, ownerId, intReqId, nextSeq(runtime.database, "messages", interruptCase.convId), clock(), clock());
  runtime.database.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,state,stop_requested,delivery_closed,message_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'new',99,'running',0,0,?,?,?)
  `).run(intReqId, interruptCase.convId, ownerId, `cmd-int-${seq}`, "cont", intMsgId, clock(), clock());
  runtime.database.prepare("UPDATE director_continuations SET state='running', continuation_request_id=? WHERE id=?")
    .run(intReqId, intCont.id);
  markInterruptedContinuation(runtime.database, clock(), intReqId);
  assert.equal(runtime.service.readProposal(ownerId, interruptCase.prop.id).autoEdit, "failed");
});

test("D-3 延后判断与同作品实际产出取代：未枚举聊天处理中延后且零死锁、无产出不取消、同作新提案/修订/生产单撤销、异作无干扰、重启恢复", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-d3-defer-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-19T10:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  let runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const prepareWaiting = async (title: string) => {
    const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title }).conversation;
    let wId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title })]),
      ctx => {
        wId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
        return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
          spec: {
            workId: wId, title: `${title}原片`, purpose: "draft", scope: "原片",
            inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
            maxSpend: { currency: "CNY", amountMinor: 0 },
            operations: [{
              operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
              inputs: [{ kind: "text", text: "清晨海湾帆船。\n镜头1：启航。\n镜头2：归港。" }],
              parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
            }],
            finalOutput: { operationId: "video", outputSlot: "final" },
          },
        }))]);
      },
      () => fauxAssistantMessage("提案已就绪。"),
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput("全权委托你用 Flow 做一条20秒完整横屏成片，原片出好后直接自动合并交付"));
    await waitIdle(runtime, conv.id);
    const prop = runtime.service.listProposals(ownerId, conv.id, undefined, 10).items[0]!;
    const run = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;
    assert.equal(getContinuationForRun(runtime.database, run.id)?.state, "waiting_for_run");
    return { convId: conv.id, workId: wId, prop, run };
  };

  const pollUntilRunTerminal = async (targetRunId: string, maxPolls = 64) => {
    for (let i = 0; i < maxPolls; i++) {
      const state = runtime.service.getRun(ownerId, targetRunId).state;
      if (state === "succeeded" || state === "failed" || state === "cancelled") return state;
      await runtime.worker!.pollOnce();
    }
    return runtime.service.getRun(ownerId, targetRunId).state;
  };

  // ── 1) 处理中延后判断 + 双未枚举聊天无产出不取消 + 零死锁 ──
  const deferCase = await prepareWaiting("延后不死锁");
  let gateEnteredResolve!: () => void;
  const gateEntered = new Promise<void>(resolve => { gateEnteredResolve = resolve; });
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  let gatedOnce = false;
  const origModelForBinding = runtime.host.modelForBinding.bind(runtime.host);
  runtime.host.modelForBinding = async binding => {
    if (!gatedOnce) {
      gatedOnce = true;
      gateEnteredResolve();
      await gate;
    }
    return origModelForBinding(binding);
  };

  let deferContinuationWoke = 0;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage("在的，原片正在稳步生成中。"),
    () => fauxAssistantMessage("马上就好，完成后会自动本地合成为成片。"),
    ctx => {
      deferContinuationWoke += 1;
      const cont = parseFrameState(ctx)!.activeContinuation as { triggerRunId: string };
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: cont.triggerRunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct",
        workId: deferCase.workId,
        clips: [
          { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
          { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
        ],
      })]);
    },
    () => fauxAssistantMessage("自动本地合并交付完成。"),
  ]);

  const chat1 = await runtime.service.sendMessage(ownerId, deferCase.convId, msgInput("还在吗"));
  await gateEntered;
  assert.equal(
    runtime.database.prepare("SELECT state FROM requests WHERE id = ?").pluck().get(chat1.receipt.requestId),
    "running",
    "第一条未枚举聊天应正在处理中",
  );
  // 趁「还在吗」仍在处理中，让 Flow 原片完成：必须延后判断（保持 waiting_for_run，既不取消也不抢跑入队）
  assert.equal(await pollUntilRunTerminal(deferCase.run.id), "succeeded");
  const contDuringRunning = getContinuationForRun(runtime.database, deferCase.run.id)!;
  assert.equal(contDuringRunning.state, "waiting_for_run", "普通聊天处理中时接续必须延后判断而非取消或抢跑");
  assert.equal(contDuringRunning.continuation_request_id, null);
  assert.equal(runtime.service.readProposal(ownerId, deferCase.prop.id).autoEdit, "waiting");

  // 排队第二条未枚举聊天「可以了没」
  await runtime.service.sendMessage(ownerId, deferCase.convId, msgInput("可以了没"));
  // 放行第一条聊天 -> 两条聊天依次无产出完成 -> 自动唤醒接续仅执行一次，绝不死锁
  releaseGate();
  await waitIdle(runtime, deferCase.convId);
  runtime.host.modelForBinding = origModelForBinding;
  assert.equal(deferContinuationWoke, 1, "两条未枚举聊天无产出完成后必须自动唤醒且仅续剪一次");
  assert.equal(runtime.service.readProposal(ownerId, deferCase.prop.id).autoEdit, "submitted");
  const deferAssistantReplies = runtime.service.snapshot(ownerId, deferCase.convId).messages.items
    .filter(m => m.role === "assistant")
    .map(m => m.text);
  assert.ok(deferAssistantReplies.some(t => t.includes("原片正在稳步生成中")), "第一条未枚举聊天应正常得到答复");
  assert.ok(deferAssistantReplies.some(t => t.includes("完成后会自动本地合成")), "第二条未枚举聊天应正常得到答复");

  // ── 2) 队列让位防死锁：req_cont 已 enqueued 在队首，后到普通聊天在 queued -> claimNextRequest 顺延 req_cont 先跑聊天 ──
  const yieldCase = await prepareWaiting("队列让位防死锁");
  const db = runtime.database;
  const contReqId = `req-cont-yield-${++seq}`;
  const contNoticeId = `msg-cont-yield-${seq}`;
  const yieldCont = getContinuationForRun(db, yieldCase.run.id)!;
  db.prepare(`
    INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,references_json,created_seq,created_at,updated_at)
    VALUES(?,?,?,?,'system_notice','notice','queued',1,'接续排队','{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}',?,?,?)
  `).run(contNoticeId, yieldCase.convId, ownerId, contReqId, nextSeq(db, "messages", yieldCase.convId), clock(), clock());
  db.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,state,stop_requested,delivery_closed,message_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'new',50,'queued',0,0,?,?,?)
  `).run(contReqId, yieldCase.convId, ownerId, `cmd-ycont-${seq}`, "cont", contNoticeId, clock(), clock());
  db.prepare("UPDATE director_continuations SET state='enqueued', continuation_request_id=? WHERE id=?")
    .run(contReqId, yieldCont.id);
  const laterChatReqId = `req-chat-yield-${++seq}`;
  const laterChatMsgId = `msg-chat-yield-${seq}`;
  insertMessage(db, clock(), {
    id: laterChatMsgId, conversationId: yieldCase.convId, ownerId, requestId: laterChatReqId,
    role: "user", kind: "chat", state: "queued", text: "你那边现在啥情况", target: null,
    references: emptyReferences(), createdSeq: nextSeq(db, "messages", yieldCase.convId),
  });
  db.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,state,stop_requested,delivery_closed,message_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'new',51,'queued',0,0,?,?,?)
  `).run(laterChatReqId, yieldCase.convId, ownerId, `cmd-ychat-${seq}`, "你那边现在啥情况", laterChatMsgId, clock(), clock());

  // 队首是 seq=50 的接续请求，但 seq=51 有待观察聊天 -> claimNextRequest 必须顺延接续并先领 seq=51，绝不死锁
  const firstClaim = claimNextRequest(db, clock(), yieldCase.convId);
  assert.equal(firstClaim?.row.id, laterChatReqId, "队列必须先让位执行待观察的普通聊天请求");
  const contReqAfterYield = db.prepare("SELECT state, queue_seq FROM requests WHERE id = ?").get(contReqId) as { state: string; queue_seq: number };
  assert.equal(contReqAfterYield.state, "queued");
  assert.ok(contReqAfterYield.queue_seq > 51, "接续请求应顺延至普通聊天之后");
  // 普通聊天无产出结束后，下一次 claimNextRequest 立刻领到接续请求
  db.prepare("UPDATE requests SET state='completed' WHERE id = ?").run(laterChatReqId);
  const secondClaim = claimNextRequest(db, clock(), yieldCase.convId);
  assert.equal(secondClaim?.row.id, contReqId, "普通聊天无产出结束后队列必须立即领到接续请求");
  // 收尾清理场景 2 的模拟排队记录，避免后续公平轮转推进本场景未跑完的 run
  db.prepare("UPDATE requests SET state='completed' WHERE id = ?").run(contReqId);
  db.prepare("UPDATE director_continuations SET state='completed' WHERE id = ?").run(yieldCont.id);
  runtime.service.cancelRun(ownerId, yieldCase.run.id, { commandId: cmd(), expectedRevision: yieldCase.run.revision });

  // ── 3) 同作品实际替代产出取代：非关键词冲突的普通聊天给本作品新建 提案 / 修订 / 生产单 后立即撤销原委托 ──
  // 3a) 给同作品新建提案
  const propOutCase = await prepareWaiting("同作新提案取代");
  const propEvBefore = db.prepare("SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?")
    .pluck().get(propOutCase.convId, propOutCase.prop.id) as number;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId: propOutCase.workId, title: "同作备选新提案", purpose: "draft", scope: "新方案",
        inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [{
          operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
          inputs: [{ kind: "text", text: "夜晚灯光码头。" }],
          parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
        }],
        finalOutput: { operationId: "video", outputSlot: "final" },
      },
    }))]),
    () => fauxAssistantMessage("已为该作品准备好新的备选提案。"),
  ]);
  await runtime.service.sendMessage(ownerId, propOutCase.convId, msgInput("顺手再备一份夜晚码头的备选思路放着"));
  await waitIdle(runtime, propOutCase.convId);
  assert.equal(getContinuationForRun(db, propOutCase.run.id)?.state, "cancelled");
  assert.equal(getContinuationForRun(db, propOutCase.run.id)?.cancel_reason, "superseded_by_new_instruction");
  assert.equal(runtime.service.readProposal(ownerId, propOutCase.prop.id).autoEdit, "stopped");
  assert.equal(runtime.service.readProposal(ownerId, propOutCase.prop.id).autoEditReason, "instruction_changed");
  assert.ok(
    (db.prepare("SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind = 'proposal.changed' AND entity_id = ?")
      .pluck().get(propOutCase.convId, propOutCase.prop.id) as number) > propEvBefore,
  );
  assert.equal(await pollUntilRunTerminal(propOutCase.run.id), "succeeded");
  await waitIdle(runtime, propOutCase.convId);
  assert.equal(runtime.service.listRuns(ownerId, propOutCase.convId, undefined, 10).items.length, 1, "同作新建提案取代后不得自动剪合");
  assert.equal(runtime.service.getRun(ownerId, propOutCase.run.id).state, "succeeded");

  // 3b) 给同作品新建修订
  const revOutCase = await prepareWaiting("同作新修订取代");
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("deliver_artifacts", asJsonArgs({
      items: [{ mode: "create", kind: "script", title: "新旁白初稿", content: { format: "markdown", text: "# 旁白\n全新方向" } }],
      reviewGroups: [{
        workId: revOutCase.workId,
        group: { mode: "create", key: "new-script", title: "新文稿", nextIntent: null },
        items: [{ item: { mode: "create", key: "s1", label: "新旁白", role: "content", required: false }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" }],
      }],
    }))]),
    () => fauxAssistantMessage("已交付同作品新文稿修订。"),
  ]);
  await runtime.service.sendMessage(ownerId, revOutCase.convId, msgInput("顺便给这个片子整理一份新的旁白文稿"));
  await waitIdle(runtime, revOutCase.convId);
  assert.equal(getContinuationForRun(db, revOutCase.run.id)?.state, "cancelled");
  assert.equal(getContinuationForRun(db, revOutCase.run.id)?.cancel_reason, "superseded_by_new_instruction");
  assert.equal(runtime.service.readProposal(ownerId, revOutCase.prop.id).autoEdit, "stopped");
  assert.equal(runtime.service.readProposal(ownerId, revOutCase.prop.id).autoEditReason, "instruction_changed");

  // 3c) 给同作品新建生产单（模拟 armed_on_proposal 接续期间，非关键词冲突聊天提交同作品本地渲染生产单）
  const clipFile = path.join(dir, "local-src-d3.mp4");
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=orange:s=1280x720:r=24:d=4",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", clipFile,
  ]);
  const clipDigest = "c".repeat(64);
  const runOutArmedConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "同作生产单取代armed" }).conversation;
  let runOutWorkId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "同作生产单作品" })]),
    ctx => {
      runOutWorkId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: runOutWorkId, title: "待确认提案", purpose: "draft", scope: "原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "山间公路。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案已就绪。"),
  ]);
  await runtime.service.sendMessage(ownerId, runOutArmedConv.id, msgInput("全权委托你用 Flow 做一条20秒完整横屏成片，原片出好后直接自动合并交付"));
  await waitIdle(runtime, runOutArmedConv.id);
  const runOutProp = runtime.service.listProposals(ownerId, runOutArmedConv.id, undefined, 10).items[0]!;
  const clipBlob2 = await runtime.production!.blobs.persistFromFileAsync(ownerId, runOutArmedConv.id, clipFile, "video/mp4", 4000);
  const clipArtId2 = `art-d3-${++seq}`;
  const clipRevId2 = `rev-d3-${seq}`;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,89,?,?)")
    .run(clipArtId2, runOutArmedConv.id, ownerId, "本地片段2", "video", runOutWorkId, clipRevId2, clock(), clock());
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin_kind,digest,content_json,created_at) VALUES(?,?,1,'user_upload',?,?,?)")
    .run(clipRevId2, clipArtId2, clipDigest, JSON.stringify({ format: "media", blobId: clipBlob2.id, mimeType: "video/mp4", durationMs: 4000 }), clock());
  db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(clipRevId2, clipBlob2.id);
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
      workId: runOutWorkId, title: "本地快速预演", scope: "同作品本地渲染", purpose: "draft",
      inputSources: [{ kind: "artifact_revision", artifactId: clipArtId2, revisionId: clipRevId2, digest: clipDigest }], reviewInputs: [],
      operations: [{
        operationId: "mix", outputSlot: "out", target: finalVideoTarget(),
        inputs: [{ kind: "artifact_revision", artifactId: clipArtId2, revisionId: clipRevId2, digest: clipDigest }],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 1280, height: 720,
          segmentIds: ["s1"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
        },
      }],
    }))]),
    () => fauxAssistantMessage("已提交同作品新的本地生产单。"),
  ]);
  const runOutPrompt = "用刚才传的那段素材跑个4秒短片看看";
  assert.equal(
    classifyUserMessageForContinuation(db, getContinuationForProposal(db, runOutProp.id)!, {
      kind: "chat",
      instructionFacts: buildInstructionFacts(runOutPrompt),
      target: null,
      references: { proposalIds: [], runIds: [] },
    }).effect,
    "preserve",
    "验证通过实际同作生产单产出撤销而非关键词立撤",
  );
  await runtime.service.sendMessage(ownerId, runOutArmedConv.id, msgInput(runOutPrompt));
  await waitIdle(runtime, runOutArmedConv.id);
  assert.equal(getContinuationForProposal(db, runOutProp.id)?.state, "cancelled");
  assert.equal(getContinuationForProposal(db, runOutProp.id)?.cancel_reason, "superseded_by_new_instruction");
  assert.equal(runtime.service.readProposal(ownerId, runOutProp.id).autoEdit, "stopped");
  assert.equal(runtime.service.readProposal(ownerId, runOutProp.id).autoEditReason, "instruction_changed");

  // ── 4) 异作无干扰：无结构化 workId 的自由文本聊天新建作品 B 并产出 B 的提案与修订，绝不干扰作品 A 的委托 ──
  const crossWorkCase = await prepareWaiting("作品A不受异作干扰");
  let workBId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "独立作品B" })]),
    ctx => {
      const works = parseFrameState(ctx)!.works as { id: string; title: string }[];
      workBId = works.find(w => w.title === "独立作品B")!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: workBId, title: "作品B提案", purpose: "draft", scope: "B原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "热带海滩日落。" }],
            parameters: { durationSeconds: 15, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage([fauxToolCall("deliver_artifacts", asJsonArgs({
      items: [{ mode: "create", kind: "script", title: "作品B脚本", content: { format: "markdown", text: "# B\n海滩文案" } }],
      reviewGroups: [{
        workId: workBId,
        group: { mode: "create", key: "b-script", title: "作品B文稿", nextIntent: null },
        items: [{ item: { mode: "create", key: "b1", label: "B脚本", role: "content", required: false }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" }],
      }],
    }))]),
    () => fauxAssistantMessage("已另建独立作品 B 的提案与文稿。"),
  ]);
  await runtime.service.sendMessage(ownerId, crossWorkCase.convId, msgInput("顺便帮我另开一个海滩日落独立短片，准备好文案和提案"));
  await waitIdle(runtime, crossWorkCase.convId);
  assert.ok(workBId && workBId !== crossWorkCase.workId);
  assert.equal(getContinuationForRun(db, crossWorkCase.run.id)?.state, "waiting_for_run", "为作品 B 新建提案与修订绝不能取消作品 A 的委托");
  assert.equal(runtime.service.readProposal(ownerId, crossWorkCase.prop.id).autoEdit, "waiting");

  let crossWorkAWoke = 0;
  runtime.host.faux!.setResponses([
    ctx => {
      crossWorkAWoke += 1;
      const cont = parseFrameState(ctx)!.activeContinuation as { workId: string; triggerRunId: string };
      assert.equal(cont.workId, crossWorkCase.workId);
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: cont.triggerRunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct",
        workId: crossWorkCase.workId,
        clips: [
          { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
          { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
        ],
      })]);
    },
    () => fauxAssistantMessage("作品 A 自动续剪交付完成。"),
  ]);
  assert.equal(await pollUntilRunTerminal(crossWorkCase.run.id), "succeeded");
  await waitIdle(runtime, crossWorkCase.convId);
  assert.equal(crossWorkAWoke, 1, "作品 A 在异作操作后仍须正常自动续剪一次");
  assert.equal(runtime.service.readProposal(ownerId, crossWorkCase.prop.id).autoEdit, "submitted");

  // ── 5) 重启恢复：崩溃时在途普通聊天无产出 -> 重启自动补唤醒；崩溃前已有同作品修订落库 -> 重启立即撤销不唤醒 ──
  const restartKeep = await prepareWaiting("重启恢复无产出聊天");
  // 模拟崩溃现场 5a：原片先完成，同时一条「可以了没」在崩溃时处于 running 且无同作品产出，接续停在 waiting_for_run
  const crashKeepReqId = `req-crash-keep-${++seq}`;
  const crashKeepMsgId = `msg-crash-keep-${seq}`;
  insertMessage(db, clock(), {
    id: crashKeepMsgId, conversationId: restartKeep.convId, ownerId, requestId: crashKeepReqId,
    role: "user", kind: "chat", state: "running", text: "可以了没", target: null,
    references: emptyReferences(), createdSeq: nextSeq(db, "messages", restartKeep.convId),
  });
  db.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,state,stop_requested,delivery_closed,message_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'new',60,'running',0,0,?,?,?)
  `).run(crashKeepReqId, restartKeep.convId, ownerId, `cmd-ck-${seq}`, "可以了没", crashKeepMsgId, clock(), clock());
  assert.equal(await pollUntilRunTerminal(restartKeep.run.id), "succeeded");
  assert.equal(getContinuationForRun(db, restartKeep.run.id)?.state, "waiting_for_run", "崩溃前在途聊天存在时接续延后停在 waiting_for_run");
  assert.equal(evaluateLaterUserMessages(db, getContinuationForRun(db, restartKeep.run.id)!).effect, "defer");

  // 模拟崩溃现场 5b：崩溃时某未枚举聊天请求已给同作品落库新修订（放于 5a 推完原片之后，避免轮转提前干扰 5b 重启回查）
  const restartCancel = await prepareWaiting("重启恢复已有同作产出");
  const crashCancelReqId = `req-crash-cancel-${++seq}`;
  const crashCancelMsgId = `msg-crash-cancel-${seq}`;
  insertMessage(db, clock(), {
    id: crashCancelMsgId, conversationId: restartCancel.convId, ownerId, requestId: crashCancelReqId,
    role: "user", kind: "chat", state: "running", text: "顺便备一版文字记录", target: null,
    references: emptyReferences(), createdSeq: nextSeq(db, "messages", restartCancel.convId),
  });
  db.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,state,stop_requested,delivery_closed,message_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'new',61,'running',0,0,?,?,?)
  `).run(crashCancelReqId, restartCancel.convId, ownerId, `cmd-cc-${seq}`, "顺便备一版文字记录", crashCancelMsgId, clock(), clock());
  const crashArtId = `art-crash-${++seq}`;
  const crashRevId = `rev-crash-${seq}`;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,90,?,?)")
    .run(crashArtId, restartCancel.convId, ownerId, "崩溃前已落库修订", "script", restartCancel.workId, crashRevId, clock(), clock());
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,request_id,origin_kind,digest,content_json,created_at) VALUES(?,?,1,?,'delivered',?,?,?)")
    .run(crashRevId, crashArtId, crashCancelReqId, "e".repeat(64), JSON.stringify({ format: "markdown", text: "# 新修订" }), clock());

  await runtime.close();
  let restartKeepWoke = 0;
  runtime = await openDirectorRuntime(dir, mock.client, clock, [
    ctx => {
      restartKeepWoke += 1;
      const cont = parseFrameState(ctx)!.activeContinuation as { workId: string; triggerRunId: string };
      assert.equal(cont.workId, restartKeep.workId);
      return fauxAssistantMessage([fauxToolCall("read_run", { runId: cont.triggerRunId })]);
    },
    ctx => {
      const runJson = JSON.parse((ctx.messages.filter(m => m.role === "toolResult").at(-1)!.content[0] as { text: string }).text) as {
        outputRevisions: { artifactId: string; revisionId: string }[];
      };
      return fauxAssistantMessage([fauxToolCall("edit_video", {
        action: "direct",
        workId: restartKeep.workId,
        clips: [
          { source: runJson.outputRevisions[0]!, startMs: 0, endMs: 15000 },
          { source: runJson.outputRevisions[1]!, startMs: 0, endMs: 5000 },
        ],
      })]);
    },
    () => fauxAssistantMessage("重启恢复后自动续剪交付完成。"),
  ]);
  await waitIdle(runtime, restartKeep.convId);
  await waitIdle(runtime, restartCancel.convId);
  assert.equal(restartKeepWoke, 1, "重启后崩溃中断的无产出普通聊天不得取消原委托，已完成的原片应立即自动补续剪一次");
  assert.equal(runtime.service.readProposal(ownerId, restartKeep.prop.id).autoEdit, "submitted");
  assert.equal(getContinuationForRun(runtime.database, restartCancel.run.id)?.state, "cancelled", "重启回查发现崩溃前已有同作品修订落库必须立即撤销");
  assert.equal(getContinuationForRun(runtime.database, restartCancel.run.id)?.cancel_reason, "superseded_by_new_instruction");
  assert.equal(runtime.service.readProposal(ownerId, restartCancel.prop.id).autoEdit, "stopped");
  assert.equal(runtime.service.readProposal(ownerId, restartCancel.prop.id).autoEditReason, "instruction_changed");
});

test("D-4 冻结指令授权事实：区分冻结值与实时重算、超长全文摘要防篡改、坏事实与未知版本保守拒绝（覆盖入库/绑定/入队/领取/启动/执行前/Flow/重启）", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "director-d4-facts-"));
  const mock = createMockFlowClient(dir);
  let nowMs = Date.parse("2026-12-19T12:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const runtime = await openDirectorRuntime(dir, mock.client, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const db = runtime.database;

  const makeFacts = (text: string, overrides: Partial<InstructionFacts> = {}): InstructionFacts => ({
    ...buildInstructionFacts(text),
    ...overrides,
    parserVersion: 1,
    textDigest: digestOf(text),
  });

  // 1) 超长（>8000 字）委托消息完整摘要绑定：delegation.originalText 虽被头尾截断，但授权依据源消息全文摘要与冻结事实
  const longConv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "冻结事实基线" }).conversation;
  let workId = "";
  const longMiddle = `中段背景描述${"甲乙丙丁".repeat(2200)}`;
  const longDelegationText = `全权委托你用 Flow 做一条20秒完整横屏成片，原片出好后直接自动合并交付。${longMiddle}不要字幕。`;
  assert.ok(longDelegationText.length > 8000);
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "冻结事实作品" })]),
    ctx => {
      workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId, title: "冻结提案", purpose: "draft", scope: "原片",
          inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(),
          maxSpend: { currency: "CNY", amountMinor: 0 },
          operations: [{
            operationId: "video", outputSlot: "final", kind: "video", model: flowModel, modelSource: "user_named",
            inputs: [{ kind: "text", text: "海岸日出。" }],
            parameters: { durationSeconds: 20, aspectRatio: "16:9", resolution: "720p", audioMode: "native" },
          }],
          finalOutput: { operationId: "video", outputSlot: "final" },
        },
      }))]);
    },
    () => fauxAssistantMessage("提案已就绪。"),
  ]);
  const sentLong = await runtime.service.sendMessage(ownerId, longConv.id, msgInput(longDelegationText));
  await waitIdle(runtime, longConv.id);
  const prop = runtime.service.listProposals(ownerId, longConv.id, undefined, 10).items[0]!;
  const armedCont = getContinuationForProposal(db, prop.id)!;
  const armedPayload = JSON.parse(armedCont.delegation_json) as ContinuationDelegationPayload;
  assert.ok(armedPayload.originalText.includes("中间省略"), "超过8000字展示文本会被截断");
  assert.strictEqual(armedPayload.requiresSubtitles, false, "新委托必须显式记录 requiresSubtitles 布尔值");

  // 拦截首次自动唤醒，确定性停在 enqueued 状态，既证实真实入队与唤醒，又避免后台 runner 与分阶段 SAVEPOINT 校验竞争
  const origKick = runtime.registry.kick.bind(runtime.registry);
  const wokeConvIds: string[] = [];
  runtime.registry.kick = (convId: string) => { wokeConvIds.push(convId); };
  const run = runtime.service.acceptProposal(ownerId, prop.id, { commandId: cmd(), proposalDigest: prop.digest }).run;
  const runRow = () => db.prepare("SELECT * FROM production_runs WHERE id = ?").get(run.id) as import("../src/server/agent/production-store.js").RunRow;
  try {
    for (let i = 0; i < 16 && runRow().state !== "succeeded"; i++) await runtime.worker!.pollOnce();
  } finally {
    runtime.registry.kick = origKick;
  }
  assert.equal(runRow().state, "succeeded");
  assert.deepEqual(wokeConvIds, [longConv.id], "原片完成后必须真实入队并触发单次接续唤醒");
  const contEnqueued = getContinuationForRun(db, run.id)!;
  assert.equal(contEnqueued.state, "enqueued");
  const contReqRow = () => db.prepare("SELECT * FROM requests WHERE id = ?").get(contEnqueued.continuation_request_id!) as import("../src/server/agent/conversation-store.js").RequestRow;

  // 2) 源消息规则漂移对比（冻结值 vs 今天正则）：
  // 2a) 正文今天不命中委托正则，但冻结 delegated=true -> arm/bind/enqueue/claim/start/requireLive/Flow 全部放行
  db.exec("SAVEPOINT d4_frozen_source");
  const nonRegexText = "旧版规则冻结委托：按约定推进这条20秒横屏成片。";
  assert.equal(detectFullFilmDelegation(nonRegexText).delegated, false);
  db.prepare("UPDATE messages SET text = ?, instruction_facts_json = ? WHERE id = ?")
    .run(nonRegexText, JSON.stringify(makeFacts(nonRegexText, { delegated: true, targetDurationSeconds: 20, requiresSubtitles: false })), sentLong.receipt.messageId);
  assert.equal(resolveQueuedContinuationForClaim(db, clock(), contEnqueued.continuation_request_id!), "ready");
  const startedFrozen = startContinuationTurn(db, clock(), contEnqueued.continuation_request_id!);
  assert.equal(startedFrozen?.state, "running");
  assert.equal(requireLiveContinuation(db, contEnqueued.continuation_request_id!)?.id, contEnqueued.id);
  assert.equal(isFlowRunAuthorizedByContinuation(db, contReqRow(), [runRow()]), true);
  // 用同一源消息再登记新提案，同样按冻结 delegated=true 生效
  const altSpec = JSON.parse(db.prepare("SELECT spec_json FROM proposals WHERE id = ?").pluck().get(prop.id) as string) as import("../src/shared/agent/generated/contracts.js").ProductionSpec;
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','0','2099-01-01T00:00:00.000Z',1,99,?,?)")
    .run("prp-frozen-arm", longConv.id, ownerId, "dig-f1", JSON.stringify(altSpec), clock(), clock());
  assert.equal(armProposalContinuation(db, clock(), {
    ownerId, conversationId: longConv.id, requestId: sentLong.receipt.requestId, actionSourceMessageId: sentLong.receipt.messageId,
    proposalId: "prp-frozen-arm", proposalState: "ready", priceDisclosure: "0", spec: altSpec,
  }).armed, true);
  db.exec("ROLLBACK TO d4_frozen_source; RELEASE d4_frozen_source");

  // 2b) 正文今天命中委托正则，但冻结 delegated=false -> 登记/入队/领取/启动/执行前/Flow/重启全部保守拒绝
  // 2c) 篡改超长正文被截断的中段字符（破坏完整 textDigest）、置 NULL、损坏 JSON、未知版本 parserVersion=99 -> 全部保守拒绝
  const badSourceCases: Array<{ label: string; text?: string; factsJson: string | null }> = [
    { label: "冻结delegated=false", factsJson: JSON.stringify(makeFacts(longDelegationText, { delegated: false })) },
    { label: "篡改超长中段原文", text: longDelegationText.replace("中段背景描述", "中段背景篡改"), factsJson: db.prepare("SELECT instruction_facts_json FROM messages WHERE id = ?").pluck().get(sentLong.receipt.messageId) as string },
    { label: "源消息事实NULL", factsJson: null },
    { label: "源消息坏JSON", factsJson: "{corrupt" },
    { label: "源消息未知版本99", factsJson: JSON.stringify({ ...makeFacts(longDelegationText), parserVersion: 99 }) },
  ];
  for (const bad of badSourceCases) {
    db.exec("SAVEPOINT d4_bad_src");
    db.prepare("UPDATE messages SET text = ?, instruction_facts_json = ? WHERE id = ?")
      .run(bad.text ?? longDelegationText, bad.factsJson, sentLong.receipt.messageId);

    // 登记与绑定拒绝
    const spec = JSON.parse(db.prepare("SELECT spec_json FROM proposals WHERE id = ?").pluck().get(prop.id) as string) as import("../src/shared/agent/generated/contracts.js").ProductionSpec;
    db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'ready','0','2099-01-01T00:00:00.000Z',1,98,?,?)")
      .run("prp-bad-src", longConv.id, ownerId, "dig-bad", JSON.stringify(spec), clock(), clock());
    assert.equal(armProposalContinuation(db, clock(), {
      ownerId, conversationId: longConv.id, requestId: sentLong.receipt.requestId, actionSourceMessageId: sentLong.receipt.messageId,
      proposalId: "prp-bad-src", proposalState: "ready", priceDisclosure: "0", spec,
    }).armed, false, `${bad.label}: arm 必须拒绝`);

    // waiting -> bind/enqueue 拒绝
    db.exec("SAVEPOINT d4_bad_wait");
    db.prepare("UPDATE director_continuations SET state='armed_on_proposal', run_id=NULL, continuation_request_id=NULL, attempt_count=0 WHERE id=?").run(contEnqueued.id);
    assert.equal(bindContinuationToRun(db, clock(), { ownerId, conversationId: longConv.id, workId, proposalId: prop.id, runId: run.id, actionId: "act-bad" }).bound, false, `${bad.label}: bind 必须拒绝`);
    db.prepare("UPDATE director_continuations SET state='waiting_for_run', run_id=?, continuation_request_id=NULL, attempt_count=0, cancel_reason=NULL WHERE id=?").run(run.id, contEnqueued.id);
    assert.equal(enqueueContinuationOnRunTerminal(db, clock(), runRow(), []), null, `${bad.label}: enqueue 必须拒绝`);
    assert.equal(getContinuationForRun(db, run.id)?.cancel_reason, "delegation_invalid", `${bad.label}: enqueue cancel_reason`);
    db.exec("ROLLBACK TO d4_bad_wait; RELEASE d4_bad_wait");

    // enqueued -> claim/start/reconcile 与 running -> requireLive/Flow 均拒绝
    db.exec("SAVEPOINT d4_bad_claim");
    assert.equal(resolveQueuedContinuationForClaim(db, clock(), contEnqueued.continuation_request_id!), "cancelled", `${bad.label}: claim 必须取消`);
    db.exec("ROLLBACK TO d4_bad_claim; RELEASE d4_bad_claim");

    db.exec("SAVEPOINT d4_bad_reconcile");
    assert.equal(reconcileDirectorContinuations(db, clock).includes(longConv.id), false, `${bad.label}: 重启不得唤醒`);
    assert.equal(getContinuationForRun(db, run.id)?.state, "cancelled");
    db.exec("ROLLBACK TO d4_bad_reconcile; RELEASE d4_bad_reconcile");

    assert.equal(startContinuationTurn(db, clock(), contEnqueued.continuation_request_id!), null, `${bad.label}: start 必须拒绝`);
    db.prepare("UPDATE director_continuations SET state='running', cancel_reason=NULL WHERE id=?").run(contEnqueued.id);
    assert.equal(isFlowRunAuthorizedByContinuation(db, contReqRow(), [runRow()]), false, `${bad.label}: Flow 放行必须拒绝`);
    assert.throws(() => requireLiveContinuation(db, contEnqueued.continuation_request_id!), /已中止/, `${bad.label}: requireLive 必须拦截`);
    db.exec("ROLLBACK TO d4_bad_src; RELEASE d4_bad_src");
  }

  // 3) 后到消息冻结值 vs 今天正则 + 坏事实保守取消 + acceptMessage 原语义保留
  // 3a) 无害文本“还在吗”但冻结 cancelOrDefer=true -> user_cancelled_or_deferred；冻结 explicitInstructionChange=true -> superseded_by_new_instruction
  // 3b) 正文“先停手”但合法冻结 cancelOrDefer=false, explicitInstructionChange=false -> 不重跑正则，按冻结值 preserve
  // 3c) acceptMessage 引用本 proposal+run：有效非取消事实即使 explicitInstructionChange=true 仍按原 !cancelOrDefer 豁免；事实为 null 时不豁免并取消
  const runningCont = { ...contEnqueued, state: "running" as const };
  assert.deepEqual(
    classifyUserMessageForContinuation(db, runningCont, {
      kind: "chat", instructionFacts: makeFacts("还在吗", { cancelOrDefer: true }), target: null, references: { proposalIds: [], runIds: [] },
    }),
    { effect: "cancel", reason: "user_cancelled_or_deferred" },
  );
  assert.deepEqual(
    classifyUserMessageForContinuation(db, runningCont, {
      kind: "chat", instructionFacts: makeFacts("还在吗", { explicitInstructionChange: true }), target: null, references: { proposalIds: [], runIds: [] },
    }),
    { effect: "cancel", reason: "superseded_by_new_instruction" },
  );
  assert.deepEqual(
    classifyUserMessageForContinuation(db, runningCont, {
      kind: "chat", instructionFacts: makeFacts("先停手", { cancelOrDefer: false, explicitInstructionChange: false }), target: null, references: { proposalIds: [], runIds: [] },
    }),
    { effect: "preserve" },
  );
  assert.deepEqual(
    classifyUserMessageForContinuation(db, runningCont, {
      kind: "chat",
      instructionFacts: makeFacts("确认把配乐换成钢琴提案", { cancelOrDefer: false, explicitInstructionChange: true }),
      target: null,
      references: { proposalIds: [prop.id], runIds: [run.id] },
    }),
    { effect: "preserve" },
    "绑定确认消息保持原 !cancelOrDefer 豁免语义，不被提案标题污染",
  );
  assert.deepEqual(
    classifyUserMessageForContinuation(db, runningCont, {
      kind: "chat",
      instructionFacts: null,
      target: null,
      references: { proposalIds: [prop.id], runIds: [run.id] },
    }),
    { effect: "cancel", reason: "invalid_instruction_facts" },
    "冻结事实缺失/失效时不得放行确认豁免",
  );

  // 3d) 后到消息入库/历史回查/领取/启动/执行前/Flow/重启遇到坏事实（NULL/坏JSON/未知版本/摘要篡改）绝不放过停手
  for (const badLater of [
    { label: "NULL", text: "先停手", factsJson: null },
    { label: "坏JSON", text: "先停手", factsJson: "{bad" },
    { label: "未知版本", text: "先停手", factsJson: JSON.stringify({ ...makeFacts("先停手"), parserVersion: 2 }) },
    { label: "正文被改", text: "先停手", factsJson: JSON.stringify(makeFacts("还在吗")) },
  ]) {
    db.exec("SAVEPOINT d4_bad_later");
    // 入库路径直接传 null 事实 -> 立刻取消
    db.exec("SAVEPOINT d4_insert_null");
    handleUserMessageForContinuations(db, clock(), {
      ownerId, conversationId: longConv.id, kind: "chat", instructionFacts: null,
      target: null, references: { proposalIds: [], runIds: [] },
    });
    assert.equal(getContinuationForRun(db, run.id)?.state, "cancelled", `${badLater.label}: 入库空事实必须立撤`);
    assert.equal(getContinuationForRun(db, run.id)?.cancel_reason, "invalid_instruction_facts");
    assert.equal(runtime.service.readProposal(ownerId, prop.id).autoEdit, "stopped");
    db.exec("ROLLBACK TO d4_insert_null; RELEASE d4_insert_null");

    // 落库坏行后，回查/领取/重启/启动/执行前/Flow 全部一致取消
    db.prepare(`
      INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,references_json,instruction_facts_json,created_seq,created_at,updated_at)
      VALUES(?,?,?,NULL,'user','chat','completed',1,?,'{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}',?,?,?,?)
    `).run(`msg-bad-later-${++seq}`, longConv.id, ownerId, badLater.text, badLater.factsJson, nextSeq(db, "messages", longConv.id), clock(), clock());

    assert.deepEqual(evaluateLaterUserMessages(db, contEnqueued), { effect: "cancel", reason: "invalid_instruction_facts" }, `${badLater.label}: evaluateLaterUserMessages`);
    db.exec("SAVEPOINT d4_later_reconcile");
    assert.equal(reconcileDirectorContinuations(db, clock).includes(longConv.id), false, `${badLater.label}: 重启不得唤醒`);
    assert.equal(getContinuationForRun(db, run.id)?.cancel_reason, "invalid_instruction_facts");
    db.exec("ROLLBACK TO d4_later_reconcile; RELEASE d4_later_reconcile");

    assert.equal(startContinuationTurn(db, clock(), contEnqueued.continuation_request_id!), null, `${badLater.label}: start 拒绝`);
    db.prepare("UPDATE director_continuations SET state='running', cancel_reason=NULL WHERE id=?").run(contEnqueued.id);
    assert.equal(isFlowRunAuthorizedByContinuation(db, contReqRow(), [runRow()]), false, `${badLater.label}: Flow 拒绝`);
    assert.throws(() => requireLiveContinuation(db, contEnqueued.continuation_request_id!), /已中止/, `${badLater.label}: requireLive 拦截`);
    db.exec("ROLLBACK TO d4_bad_later; RELEASE d4_bad_later");
  }
});
