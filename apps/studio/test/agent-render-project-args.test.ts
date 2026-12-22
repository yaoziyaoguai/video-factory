import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  fauxAssistantMessage,
  fauxToolCall,
  validateToolArguments,
  type FauxResponseStep,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { createAgentRuntime, type AgentRuntime, type AgentRuntimeOptions } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordWorkReviewConfirmation, requireWork, writeWorkState } from "../src/server/agent/creative-work.js";
import { getRevisionRow } from "../src/server/agent/artifact-store.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { resolveRealUserLipAuthorization } from "../src/server/agent/lip-contract.js";
import { analyzeNarrationAudioPolicy } from "../src/server/agent/render-precheck.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq } from "../src/server/agent/conversation-store.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";

const runExec = promisify(execFile);

const FAUX_TEXT_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "render-args-test",
  },
  name: "Faux 文本模型",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 Faux 文本",
  isDefault: true,
};

const ownerId = "owner-render-args";
let seq = 0;
const cmd = () => `cmd-render-args-${++seq}`;
const clock = () => new Date(Date.UTC(2026, 11, 22, 2, 0, ++seq)).toISOString();
const asJsonArgs = (value: unknown) => value as Record<string, never>;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type ToolPart = { type: string; text?: string };
type CapturedToolResult = { isError: boolean; parts: ToolPart[] };

function lastToolResult(ctx: TranscriptContext): CapturedToolResult {
  const result = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
  return { isError: result.isError, parts: result.content as ToolPart[] };
}

function textsOf(parts: readonly ToolPart[]): string[] {
  return parts.filter(p => p.type === "text").map(p => p.text ?? "");
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const pending = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

async function sendTurn(
  runtime: AgentRuntime,
  conversationId: string,
  text: string,
  steps: FauxResponseStep[],
  extra: Record<string, unknown> = {},
): Promise<string> {
  runtime.host.faux!.setResponses(steps);
  const sent = await runtime.service.sendMessage(ownerId, conversationId, {
    commandId: cmd(),
    text,
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    ...extra,
  });
  await waitIdle(runtime, conversationId);
  const req = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").get(sent.receipt.requestId) as { state: string };
  assert.equal(req.state, "completed", `请求应完成: ${text}`);
  return sent.receipt.requestId;
}

function makeCreateTarget() {
  return {
    group: { mode: "create" as const, key: "cut_group", title: "精剪成片", nextIntent: null },
    item: { mode: "create" as const, key: "cut_v1", label: "横屏精剪版", role: "video" as const, required: true },
  };
}

function makeRev(index: number, rev = 1, digestSuffix = "") {
  const hex = `${index.toString(16).padStart(4, "0")}${rev.toString(16).padStart(4, "0")}${digestSuffix}`.padEnd(64, "a").slice(0, 64);
  return {
    kind: "artifact_revision" as const,
    artifactId: `art_clip_${index}`,
    revisionId: `rev_clip_${index}_v${rev}`,
    digest: hex,
  };
}

function makeMixedConcatBase(inputs: unknown[], target?: unknown) {
  const segments = Array.from({ length: 17 }, (_, idx) => ({
    kind: "video" as const,
    inputSlot: idx % Math.max(1, inputs.length),
    startMs: 0,
    durationMs: 1000,
  }));
  const segmentIds = Array.from({ length: 17 }, (_, idx) => `seg_${idx + 1}`);
  return {
    workId: "work_demo_1",
    title: "透明工厂精剪",
    scope: "本地混剪草稿",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [
      {
        operationId: "op_mix",
        outputSlot: "video",
        inputs,
        parameters: {
          format: "mp4",
          width: 1920,
          height: 1080,
          fps: 24,
          assembly: "mixed_concat",
          segments,
          segmentIds,
        },
        ...(target !== undefined ? { target } : {}),
      },
    ],
  };
}

test("1. Pi render_project prepareArguments 最小规范化与 start_work 说明契约（纯参数与 schema 校验）", () => {
  const tools = buildAgentTools({ current: null }, {} as BusinessTools);
  const renderTool = tools.find(t => t.name === "render_project");
  const startWorkTool = tools.find(t => t.name === "start_work");
  assert.ok(renderTool, "应注册 render_project 工具");
  assert.ok(startWorkTool, "应注册 start_work 工具");

  // 工具说明：简短告知新草稿单操作调用方式，配音/口型 originalGain 约定，且 start_work 注明 message_text 仅可采用一整条消息原文。
  assert.match(renderTool!.description, /operations\[0\]\.target/, "render_project 说明应简短告知 operations[0].target 写法");
  assert.match(renderTool!.description, /inputSources/, "render_project 说明应简短告知 inputSources 写法");
  assert.match(renderTool!.description, /originalGain\s*[:：]?\s*0/, "render_project 说明应简短提示配音替换/需口型段设 originalGain:0");
  assert.match(renderTool!.description, /保留|混音/, "render_project 说明应提示明示保留/混音按要求设");
  assert.match(startWorkTool!.description, /message_text/, "start_work 说明应明确提及 message_text");
  assert.match(startWorkTool!.description, /一整条消息|整条消息/, "start_work 说明应注明仅可采用一整条消息");
  assert.match(startWorkTool!.description, /局部脚本|局部/, "start_work 说明应注明含任务要求的局部脚本勿采用");

  assert.equal(typeof renderTool!.prepareArguments, "function", "render_project 应挂载 ToolDefinition.prepareArguments");
  const prepare = (args: unknown) => renderTool!.prepareArguments!(args);
  const validate = (args: unknown) => {
    const prepared = prepare(args);
    return validateToolArguments(
      { name: renderTool!.name, description: renderTool!.description, parameters: renderTool!.parameters } as Tool,
      { type: "toolCall", id: "tc_1", name: renderTool!.name, arguments: asJsonArgs(prepared) },
    );
  };

  const twelveInputs = Array.from({ length: 12 }, (_, i) => makeRev(i + 1));

  // 正例 1：17 段 12 本地完整 artifact_revision，根 inputSources 仅列 2 项一致子集 -> 派生去重 12 项并通过 schema。
  const subsetArgs = {
    ...makeMixedConcatBase(twelveInputs, makeCreateTarget()),
    inputSources: [twelveInputs[0], twelveInputs[1]],
  };
  const validatedSubset = validate(subsetArgs) as { inputSources: unknown[] };
  assert.equal(validatedSubset.inputSources.length, 12);
  assert.deepEqual(validatedSubset.inputSources, twelveInputs);

  // 正例 2：明确 inputSources: []，且唯一新建 target 误置在根、操作无 target -> 移回 target 并派生完整去重列表。
  const rootTargetArgs = {
    ...makeMixedConcatBase([...twelveInputs, twelveInputs[0]], undefined),
    inputSources: [],
    target: makeCreateTarget(),
  };
  const validatedRootTarget = validate(rootTargetArgs) as {
    inputSources: unknown[];
    target?: unknown;
    operations: Array<{ target?: unknown }>;
  };
  assert.equal("target" in validatedRootTarget, false);
  assert.deepEqual(validatedRootTarget.operations[0]!.target, makeCreateTarget());
  assert.equal(validatedRootTarget.inputSources.length, 12);

  // 正例 3：保留其它合法声明（message_text 与 reviewInputs 中绑定的脚本修订）并补齐操作输入。
  const scriptRev = makeRev(99);
  const msgSrc = { kind: "message_text" as const, messageId: "msg_orig", text: "一整条消息原文" };
  const preserveOthersArgs = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 3), makeCreateTarget()),
    inputSources: [msgSrc, scriptRev, twelveInputs[0]],
    reviewInputs: [{ groupId: "grp_1", itemId: "item_1", source: scriptRev, confirmationId: "conf_1" }],
  };
  const validatedOthers = validate(preserveOthersArgs) as { inputSources: unknown[] };
  assert.deepEqual(validatedOthers.inputSources, [msgSrc, scriptRev, twelveInputs[0], twelveInputs[1], twelveInputs[2]]);

  // 安全反例：缺失必填 inputSources（undefined）绝不代填，由 schema 拒绝。
  const missingInputSources = { ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()) } as Record<string, unknown>;
  delete missingInputSources.inputSources;
  assert.throws(() => validate(missingInputSources), /inputSources/);

  // 安全反例：任意操作引用缺 digest 或空摘要 -> 不规范化并被 schema 拒绝。
  const missingDigestInputs = [
    twelveInputs[0],
    { kind: "artifact_revision", artifactId: "art_clip_2", revisionId: "rev_clip_2_v1" },
  ];
  const rawMissingDigest = { ...makeMixedConcatBase(missingDigestInputs, makeCreateTarget()), inputSources: [] };
  assert.equal(prepare(rawMissingDigest), rawMissingDigest, "缺 digest 时不得静默派生或跳过");
  assert.throws(() => validate(rawMissingDigest));

  // 安全反例：同键 digest 冲突或同 artifactId 修订冲突 -> 不规范化。
  const digestConflict = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()),
    inputSources: [{ ...twelveInputs[0]!, digest: makeRev(1, 1, "ffff").digest }],
  };
  assert.equal(prepare(digestConflict), digestConflict, "摘要冲突不得静默覆盖或派生");

  const revisionConflict = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()),
    inputSources: [makeRev(1, 2)],
  };
  assert.equal(prepare(revisionConflict), revisionConflict, "同产物修订冲突不得静默派生");

  const intraOpRevConflict = {
    ...makeMixedConcatBase([makeRev(1, 1), makeRev(1, 2)], makeCreateTarget()),
    inputSources: [],
  };
  assert.equal(prepare(intraOpRevConflict), intraOpRevConflict, "操作内部同产物多修订冲突不得派生");

  // 安全反例：非子集陌生 artifact_revision（不在 op.inputs 也不在 reviewInputs）-> 不规范化。
  const foreignSource = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()),
    inputSources: [makeRev(88)],
  };
  assert.equal(prepare(foreignSource), foreignSource, "非子集且非 reviewInputs 声明的陌生修订不得派生");

  // 安全反例：覆写 target（mode: existing）、存在 baseRevisionId、purpose 非 draft、多操作、非 mixed_concat、双 target、缺失 target 必填字段 -> 全部拒绝规范化。
  const existingItemRootTarget = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), undefined),
    inputSources: [],
    target: {
      group: makeCreateTarget().group,
      item: { mode: "existing", itemId: "item_old" },
    },
  };
  assert.equal(prepare(existingItemRootTarget), existingItemRootTarget);
  assert.throws(() => validate(existingItemRootTarget));

  const existingOpTarget = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), {
      group: { mode: "existing", groupId: "grp_old" },
      item: makeCreateTarget().item,
    }),
    inputSources: [],
  };
  assert.equal(prepare(existingOpTarget), existingOpTarget);

  const bothTargets = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()),
    inputSources: [],
    target: makeCreateTarget(),
  };
  assert.equal(prepare(bothTargets), bothTargets);
  assert.throws(() => validate(bothTargets));

  const incompleteRootTarget = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), undefined),
    inputSources: [],
    target: {
      group: { mode: "create", key: "g1" }, // 缺 title/nextIntent，绝不推断或补齐
      item: makeCreateTarget().item,
    },
  };
  assert.equal(prepare(incompleteRootTarget), incompleteRootTarget);
  assert.throws(() => validate(incompleteRootTarget));

  const withBaseRevision = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()),
    inputSources: [],
  };
  (withBaseRevision.operations[0] as Record<string, unknown>).baseRevisionId = "rev_prev";
  assert.equal(prepare(withBaseRevision), withBaseRevision);

  const productionPurpose = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()),
    purpose: "production",
    inputSources: [],
  };
  assert.equal(prepare(productionPurpose), productionPurpose);

  const orderedConcatAssembly = {
    workId: "work_demo_1",
    title: "有序拼接",
    scope: "草稿",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [
      {
        operationId: "op_ord",
        outputSlot: "video",
        inputs: twelveInputs.slice(0, 2),
        parameters: { format: "mp4", assembly: "ordered_concat", audioMode: "preserve" },
        target: makeCreateTarget(),
      },
    ],
  };
  assert.equal(prepare(orderedConcatAssembly), orderedConcatAssembly);

  const multiOperations = {
    ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()),
    inputSources: [],
  };
  multiOperations.operations.push({ ...multiOperations.operations[0]!, operationId: "op_mix_2", outputSlot: "video2" });
  assert.equal(prepare(multiOperations), multiOperations);
});

test("2. 端到端受控调用：render_project 规范化受理与跨会话/冲突/覆写/start_work 局部脚本严格拒绝", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-render-args-e2e-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sampleMp4 = path.join(dir, "clip.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", sampleMp4,
  ]);

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new RealMediaGateway(
          new LocalRenderPort(db, blobs, clock, { workRoot: path.join(dir, "render-work") }),
          { resolveProviderPort: () => null, clock },
        ),
        catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
        models: () => [],
      }),
    },
    catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const convId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "render_project 规范化回归" }).conversation.id;
  const otherConvId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "另一会话" }).conversation.id;
  const newWork = (title: string) => createWork(runtime.database, clock(), { ownerId, conversationId: convId }, title);
  const work = newWork("透明工厂精剪");

  const seedClip = async (targetConvId: string, title: string, blobs: ProductionBlobs) => {
    const bytes = await readFile(sampleMp4);
    const blob = blobs.persist(ownerId, targetConvId, bytes, "video/mp4", 2_000);
    const content = {
      format: "media",
      blobId: blob.id,
      mimeType: "video/mp4",
      durationMs: 2_000,
      upload: { fileName: title, sizeBytes: bytes.length, rights: "owned_or_licensed" },
    };
    const artifactId = newAgentId("art");
    const revisionId = newAgentId("rev");
    const digest = digestOf(content);
    const now = clock();
    runtime.database.prepare(
      `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,'video',NULL,?,1,?,?,?)`,
    ).run(artifactId, targetConvId, ownerId, title, revisionId, nextSeq(runtime.database, "artifacts", targetConvId), now, now);
    runtime.database.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at,origin_kind)
       VALUES(?,?,1,NULL,?,?,?,'user_upload')`,
    ).run(revisionId, artifactId, digest, canonicalJson(content), now);
    return { kind: "artifact_revision" as const, artifactId, revisionId, digest };
  };

  const localRefs: Array<{ kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string }> = [];
  for (let i = 1; i <= 12; i++) {
    localRefs.push(await seedClip(convId, `clip-${i}.mp4`, runtime.production!.blobs));
  }
  const crossConvRef = await seedClip(otherConvId, "foreign.mp4", runtime.production!.blobs);

  const buildPayload = (overrides: {
    workId?: string;
    inputs?: unknown[];
    inputSources?: unknown;
    opTarget?: unknown;
    rootTarget?: unknown;
    purpose?: string;
    groupKey?: string;
  } = {}) => {
    const inputs = overrides.inputs ?? localRefs;
    const segments = Array.from({ length: 17 }, (_, idx) => ({
      kind: "video" as const,
      inputSlot: idx % inputs.length,
      startMs: 0,
      durationMs: 1000,
    }));
    const segmentIds = Array.from({ length: 17 }, (_, idx) => `seg_${idx + 1}`);
    const target = {
      group: { mode: "create" as const, key: overrides.groupKey ?? `grp_${++seq}`, title: "混剪草稿", nextIntent: null },
      item: { mode: "create" as const, key: `item_${++seq}`, label: "精剪版", role: "video" as const, required: true },
    };
    const body: Record<string, unknown> = {
      workId: overrides.workId ?? work.id,
      title: "透明工厂精剪草稿",
      scope: "本地17段精剪",
      purpose: overrides.purpose ?? "draft",
      reviewInputs: [],
      operations: [
        {
          operationId: "op_mix",
          outputSlot: "video",
          inputs,
          parameters: {
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            assembly: "mixed_concat",
            segments,
            segmentIds,
          },
          ...(overrides.opTarget !== undefined ? { target: overrides.opTarget } : overrides.rootTarget === undefined ? { target } : {}),
        },
      ],
    };
    if (overrides.inputSources !== undefined) body.inputSources = overrides.inputSources;
    if (overrides.rootTarget !== undefined) body.target = overrides.rootTarget;
    return body;
  };

  const invokeRender = async (
    args: Record<string, unknown>,
    userText = "请把刚上传的本地素材直接做一次本地精剪草稿渲染。",
    extra: Record<string, unknown> = {},
  ) => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, convId, userText, [
      fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(args))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已处理渲染。");
      },
    ], extra);
    assert.ok(captured, "应捕获 render_project 结果");
    return captured!;
  };

  // A) 复现线上 1：17 段 12 个完整本地 artifact_revision，根 inputSources 仅列 2 项子集 -> 经 prepareArguments 规范化后受理成功。
  const subsetOk = await invokeRender(buildPayload({ inputSources: localRefs.slice(0, 2) }));
  assert.equal(subsetOk.isError, false, `子集 inputSources 应规范化并受理成功: ${textsOf(subsetOk.parts).join("\n")}`);

  // B) 复现线上 2：明确 inputSources: [] 且唯一新建 target 误置在根 -> 移回 operations[0].target 并受理成功。
  const work2 = newWork("透明工厂精剪2");
  const rootTargetOk = await invokeRender(buildPayload({
    workId: work2.id,
    inputSources: [],
    rootTarget: {
      group: { mode: "create", key: "grp_root_moved", title: "根target移回", nextIntent: null },
      item: { mode: "create", key: "item_root_moved", label: "草稿成片", role: "video", required: true },
    },
  }));
  assert.equal(rootTargetOk.isError, false, `误置在根的新建 target 应移回并受理成功: ${textsOf(rootTargetOk.parts).join("\n")}`);

  const work3 = newWork("安全反例隔离作品");
  // C) 安全反例 1：跨会话 artifact_revision 仍被真实服务端校验拒绝（无跨会话越权）。
  const crossConvBlocked = await invokeRender(buildPayload({
    workId: work3.id,
    inputs: [localRefs[0], crossConvRef],
    inputSources: [],
  }));
  assert.equal(crossConvBlocked.isError, true, "跨会话引用必须被服务端拒绝");

  // D) 安全反例 2：摘要篡改/冲突拒绝。
  const badDigestBlocked = await invokeRender(buildPayload({
    workId: work3.id,
    inputs: [localRefs[0], { ...localRefs[1]!, digest: "0".repeat(64) }],
    inputSources: [],
  }));
  assert.equal(badDigestBlocked.isError, true, "错误 digest 必须被服务端拒绝");

  // E) 安全反例 3：缺失必填 inputSources 仍被 schema 拒绝。
  const missingSourcesBlocked = await invokeRender(buildPayload({ workId: work3.id, inputSources: undefined }));
  assert.equal(missingSourcesBlocked.isError, true, "缺失 inputSources 必须被 schema 拒绝");

  // F) 安全反例 4：误置在根的 mode:existing 覆写 target 仍被 schema 拒绝。
  const existingRootBlocked = await invokeRender(buildPayload({
    workId: work3.id,
    inputSources: [],
    rootTarget: {
      group: { mode: "existing", groupId: "grp_existing" },
      item: { mode: "existing", itemId: "item_existing" },
    },
  }));
  assert.equal(existingRootBlocked.isError, true, "mode:existing 覆写 target 绝不移回");

  // G) 真实 Pi 端到端反例：未知键与类型转换（字符串数字）即使伴随合法规范化也必须被严格类型合同拒绝。
  const unknownKeyPayload = {
    ...buildPayload({
      workId: work3.id,
      inputSources: localRefs.slice(0, 2),
      rootTarget: {
        group: { mode: "create", key: "grp_unk", title: "未知键测试", nextIntent: null },
        item: { mode: "create", key: "item_unk", label: "草稿", role: "video", required: true },
      },
    }),
    extraUnknownFlag: true,
  };
  const unknownKeyBlocked = await invokeRender(unknownKeyPayload);
  assert.equal(unknownKeyBlocked.isError, true, "带未知键的 render_project 必须被 Pi 拒绝");

  const coercedTypePayload = buildPayload({
    workId: work3.id,
    inputSources: localRefs.slice(0, 2),
    rootTarget: {
      group: { mode: "create", key: "grp_coerce", title: "类型转换测试", nextIntent: null },
      item: { mode: "create", key: "item_coerce", label: "草稿", role: "video", required: true },
    },
  });
  ((coercedTypePayload.operations as Array<{ parameters: Record<string, unknown> }>)[0]!.parameters).width = "640";
  const coercedTypeBlocked = await invokeRender(coercedTypePayload);
  assert.equal(coercedTypeBlocked.isError, true, "数字字段传字符串触发 Ajv 类型转换必须被严格类型合同拦截");
  assert.match(textsOf(coercedTypeBlocked.parts).join("\n"), /严格类型合同|Validation failed/);

  // H) 真实 Pi 端到端反例：证明没有绕过确认门（confirmFirst）、只看授权门（watchOnly）与工作绑定门。
  const confirmFirstBlocked = await invokeRender(
    buildPayload({
      workId: work3.id,
      inputSources: [],
      rootTarget: {
        group: { mode: "create", key: "grp_confirm", title: "待确认草稿", nextIntent: null },
        item: { mode: "create", key: "item_confirm", label: "草稿", role: "video", required: true },
      },
    }),
    "先给我看剪辑方案，等我确认后再剪辑渲染。",
  );
  assert.equal(confirmFirstBlocked.isError, true, "等确认回合即使经 prepareArguments 规范化仍必须被确认门拦截");

  const watchOnlyBlocked = await invokeRender(
    buildPayload({
      workId: work3.id,
      inputSources: localRefs.slice(0, 2),
    }),
    "先只看看素材画面，别剪辑也别渲染。",
  );
  assert.equal(watchOnlyBlocked.isError, true, "只看不剪授权门绝不可被 prepareArguments 绕过");

  const boundOtherWork = newWork("已绑定主作品");
  const boundClip = await seedClip(convId, "bound-work.mp4", runtime.production!.blobs);
  runtime.database.prepare("UPDATE artifacts SET work_id = ? WHERE id = ?").run(boundOtherWork.id, boundClip.artifactId);
  const boundTarget = { artifactId: boundClip.artifactId, revisionId: boundClip.revisionId, workId: boundOtherWork.id };
  // 真实消息绑作品甲，模型却用共享上传给作品乙新建草稿 -> 必须被 TARGET_SCOPE_MISMATCH 阻断，且核实 target 确实入库。
  const wrongWorkBlocked = await invokeRender(
    buildPayload({
      workId: work3.id,
      inputSources: localRefs.slice(0, 2),
      rootTarget: {
        group: { mode: "create", key: "grp_wrong_work", title: "越界作品草稿", nextIntent: null },
        item: { mode: "create", key: "item_wrong_work", label: "草稿", role: "video", required: true },
      },
    }),
    "请直接剪辑这条绑定的作品并输出草稿。",
    { target: boundTarget },
  );
  const persistedTargetRow = runtime.database.prepare(
    "SELECT target_json FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1",
  ).get(convId) as { target_json: string | null };
  assert.deepEqual(JSON.parse(persistedTargetRow.target_json!), boundTarget, "sendTurn extra.target 必须真实入库");
  assert.equal(wrongWorkBlocked.isError, true, "真实消息绑作品甲时不得用共享上传给作品乙新建草稿");
  assert.match(textsOf(wrongWorkBlocked.parts).join("\n"), /绑定其他作品/);

  // 同作品正例：真实消息绑作品甲，模型用共享上传给同作品甲新建草稿（含子集 inputSources + 根 target 规范化）-> 放行。
  const sameWorkOk = await invokeRender(
    buildPayload({
      workId: boundOtherWork.id,
      inputSources: localRefs.slice(0, 2),
      rootTarget: {
        group: { mode: "create", key: "grp_same_work", title: "同作品草稿", nextIntent: null },
        item: { mode: "create", key: "item_same_work", label: "草稿", role: "video", required: true },
      },
    }),
    "请用这批共享素材直接给当前绑定作品做一次本地精剪草稿。",
    { target: boundTarget },
  );
  assert.equal(sameWorkOk.isError, false, `同作品绑定下的合法规范化应放行: ${textsOf(sameWorkOk.parts).join("\n")}`);

  // 额外防线：其他作品专属产物混入渲染 + 跨会话 workId。
  const wrongWorkInputBlocked = await invokeRender(
    buildPayload({
      workId: work3.id,
      inputs: [localRefs[0], boundClip],
      inputSources: [localRefs[0]],
      rootTarget: {
        group: { mode: "create", key: "grp_wrong_work_input", title: "越界素材草稿", nextIntent: null },
        item: { mode: "create", key: "item_wrong_work_input", label: "草稿", role: "video", required: true },
      },
    }),
    "请直接剪辑这些素材并输出草稿。",
  );
  assert.equal(wrongWorkInputBlocked.isError, true, "其他作品专属产物混入渲染绝不可被 prepareArguments 绕过");
  assert.match(textsOf(wrongWorkInputBlocked.parts).join("\n"), /其他作品/);

  const otherConvWork = createWork(runtime.database, clock(), { ownerId, conversationId: otherConvId }, "另一会话作品");
  const crossConvWorkBlocked = await invokeRender(
    buildPayload({
      workId: otherConvWork.id,
      inputSources: [],
      rootTarget: {
        group: { mode: "create", key: "grp_other_conv_work", title: "跨会话作品草稿", nextIntent: null },
        item: { mode: "create", key: "item_other_conv_work", label: "草稿", role: "video", required: true },
      },
    }),
  );
  assert.equal(crossConvWorkBlocked.isError, true, "跨会话 workId 工作绑定绝不可被 prepareArguments 绕过");

  // I) start_work 的 message_text 严格校验不变：含任务要求的消息只传局部脚本必须继续被拒绝。
  let startWorkCaptured: CapturedToolResult | undefined;
  const fullUserMsg = "请按以下要求把原片精剪成1分钟横屏成片。\n新讲解词：\n欢迎来到透明工厂，这里共有19条产线。";
  await sendTurn(runtime, convId, fullUserMsg, [
    () => {
      const latestMsg = runtime.database.prepare(
        "SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_seq DESC LIMIT 1",
      ).get(convId) as { id: string };
      return fauxAssistantMessage([fauxToolCall("start_work", asJsonArgs({
        title: "局部脚本拒绝校验",
        adoptContent: {
          kind: "message_text",
          messageId: latestMsg.id,
          text: "欢迎来到透明工厂，这里共有19条产线。",
        },
      }))]);
    },
    ctx => {
      startWorkCaptured = lastToolResult(ctx);
      return fauxAssistantMessage("局部脚本被拒绝。");
    },
  ]);
  assert.equal(startWorkCaptured?.isError, true, "start_work 采用局部脚本必须继续被严格校验拒绝");
  assert.match(textsOf(startWorkCaptured!.parts).join("\n"), /逐字一致/);
});

test("3. 口型授权+独立配音覆盖有音轨视频段漏传 originalGain 门控：先阻断给 Pi 修正，不改变豁免与续剪旧单行为", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-gain-gate-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const voicedMp4 = path.join(dir, "voiced.mp4");
  const silentMp4 = path.join(dir, "silent.mp4");
  const narWav = path.join(dir, "narration.wav");
  const nar48Wav = path.join(dir, "narration-48.wav");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", voicedMp4,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=640x360:r=24:d=2",
    "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentMp4,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=520:duration=3",
    "-ar", "48000", "-ac", "2", narWav,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=520:duration=4.8",
    "-ar", "48000", "-ac", "2", nar48Wav,
  ]);

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new RealMediaGateway(
          new LocalRenderPort(db, blobs, clock, { workRoot: path.join(dir, "render-work") }),
          { resolveProviderPort: () => null, clock },
        ),
        catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
        models: () => [],
      }),
    },
    catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const convId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "口型原声门控" }).conversation.id;
  const newWork = (title: string) => createWork(runtime.database, clock(), { ownerId, conversationId: convId }, title);
  const seedMedia = async (file: string, mimeType: "video/mp4" | "audio/wav", durationMs: number, name: string) => {
    const bytes = await readFile(file);
    const blob = runtime.production!.blobs.persist(ownerId, convId, bytes, mimeType, durationMs);
    const content = {
      format: "media",
      blobId: blob.id,
      mimeType,
      durationMs,
      upload: { fileName: name, sizeBytes: bytes.length, rights: "owned_or_licensed" },
    };
    const artifactId = newAgentId("art");
    const revisionId = newAgentId("rev");
    const digest = digestOf(content);
    const now = clock();
    const kind = mimeType.startsWith("video/") ? "video" : "audio";
    runtime.database.prepare(
      `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,NULL,?,1,?,?,?)`,
    ).run(artifactId, convId, ownerId, name, kind, revisionId, nextSeq(runtime.database, "artifacts", convId), now, now);
    runtime.database.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at,origin_kind)
       VALUES(?,?,1,NULL,?,?,?,'user_upload')`,
    ).run(revisionId, artifactId, digest, canonicalJson(content), now);
    return { kind: "artifact_revision" as const, artifactId, revisionId, digest };
  };

  const voiced = await seedMedia(voicedMp4, "video/mp4", 2_000, "voiced.mp4");
  const silent = await seedMedia(silentMp4, "video/mp4", 2_000, "silent.mp4");
  const nar = await seedMedia(narWav, "audio/wav", 3_000, "narration.wav");
  const nar48 = await seedMedia(nar48Wav, "audio/wav", 4_800, "narration-48.wav");

  const runCount = () =>
    (runtime.database.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convId) as number);

  const lipAuthPrompt = "请按新配音替换原片对白，允许用本人画面按新配音修正口型，直接做本地精剪草稿。";
  const makeArgs = (opts: {
    workId: string;
    inputs: Array<{ kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string }>;
    segments: Array<Record<string, unknown>>;
    narration?: { inputSlot: number; timelineStartMs: number; gain: number };
    music?: {
      inputSlot: number;
      sourceStartMs: number;
      sourceDurationMs: number;
      timelineStartMs: number;
      playDurationMs: number;
      repeat: boolean;
      gain: number;
      fadeInMs: number;
      fadeOutMs: number;
      duckUnderNarration: boolean;
    };
    audioProtection?: "copy_if_compatible";
    dataCards?: Array<{ id: string; startMs: number; endMs: number; label: string; value: string }>;
    subtitles?: { track: { artifactId: string; revisionId: string }; mode: "burn_in" | "soft" };
    title?: string;
    scope?: string;
  }) => ({
    workId: opts.workId,
    title: opts.title ?? "本地精剪草稿",
    scope: opts.scope ?? "本地混剪",
    purpose: "draft",
    inputSources: opts.inputs,
    reviewInputs: [],
    operations: [
      {
        operationId: "op_lip_mix",
        outputSlot: "video",
        inputs: opts.inputs,
        parameters: {
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          assembly: "mixed_concat",
          segments: opts.segments,
          segmentIds: opts.segments.map((_, idx) => `seg_${idx + 1}`),
          ...(opts.narration ? { narration: opts.narration } : {}),
          ...(opts.music ? { music: opts.music } : {}),
          ...(opts.audioProtection ? { audioProtection: opts.audioProtection } : {}),
          ...(opts.dataCards ? { dataCards: opts.dataCards } : {}),
          ...(opts.subtitles ? { subtitles: opts.subtitles } : {}),
        },
        target: {
          group: { mode: "create", key: `grp_${++seq}`, title: "精剪草稿", nextIntent: null },
          item: { mode: "create", key: `item_${++seq}`, label: "草稿", role: "video", required: true },
        },
      },
    ],
  });

  const callRender = async (userText: string, args: Record<string, unknown>) => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, convId, userText, [
      fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(args))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已处理。");
      },
    ]);
    assert.ok(captured, "应捕获 render_project 结果");
    return captured!;
  };

  // A) 真实本轮口型授权 + 可听独立配音（0..3000ms）+ 有音轨视频段省略 originalGain：
  //    第 1 段（0..1500ms 有音轨、省略 originalGain）与第 2 段（1500..2500ms 有音轨、省略 originalGain）必须阻断并明确列段号；
  //    第 3 段（2500..4500ms 无音轨）与第 4 段（4500..6000ms 有音轨但在 3000ms 旁白外）不应误报，且草稿绝不入队。
  const beforeRuns = runCount();
  const blocked = await callRender(
    lipAuthPrompt,
    makeArgs({
      workId: newWork("缺originalGain阻断").id,
      inputs: [voiced, silent, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 500, durationMs: 1000 },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
      ],
      narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(blocked.isError, true, "漏传 originalGain 的口型冲突草稿必须在入队前阻断");
  const blockedText = textsOf(blocked.parts).join("\n");
  assert.match(blockedText, /originalGain\s*[:：]\s*0/, "应明确告知 Pi 修正方式");
  assert.match(blockedText, /1.*seg_1/, "应列出第 1 段冲突");
  assert.match(blockedText, /2.*seg_2/, "应列出第 2 段冲突");
  assert.doesNotMatch(blockedText, /seg_3/, "无物理音轨段不应误报");
  assert.doesNotMatch(blockedText, /seg_4/, "局部旁白外段不应误报");
  assert.equal(runCount(), beforeRuns, "被阻断的冲突草稿不得入队");

  // B) 显式 originalGain: 0 与显式正值（环境混音 0.2）均正常受理，绝不擅自静音或误阻断。
  const explicitZeroOk = await callRender(
    lipAuthPrompt,
    makeArgs({
      workId: newWork("显式0放行").id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1600, originalGain: 0 },
        { kind: "video", inputSlot: 0, startMs: 200, durationMs: 1600, originalGain: 0 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(explicitZeroOk.isError, false, `显式 originalGain:0 应放行: ${textsOf(explicitZeroOk.parts).join("\n")}`);

  const explicitPositiveOk = await callRender(
    lipAuthPrompt,
    makeArgs({
      workId: newWork("显式正值混音放行").id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1600, originalGain: 0.2 },
        { kind: "video", inputSlot: 0, startMs: 200, durationMs: 1600, originalGain: 0.2 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(explicitPositiveOk.isError, false, `显式正值环境混音应放行: ${textsOf(explicitPositiveOk.parts).join("\n")}`);

  // C) 未授口型（即使草稿 title/scope 内文写“口型同步”）、保留原声、时间锁、纯音乐、仅无音轨、copy_if_compatible、pictureSource、局部旁白外：全部保持原行为不阻断。
  const twoVoiced = [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1600 },
    { kind: "video", inputSlot: 0, startMs: 200, durationMs: 1600 },
  ];
  for (const [label, userText, args] of [
    [
      "未授权但草稿内文含口型词",
      "请直接做本地精剪草稿，配上这条音频。",
      makeArgs({
        workId: newWork("未授权草稿内文").id,
        title: "按新配音修正口型成片",
        scope: "允许本人本地口型同步",
        inputs: [voiced, nar],
        segments: twoVoiced,
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      }),
    ],
    [
      "明示保留原声",
      "请保留原声，不要替换原声，允许按新配音修正口型，直接做本地草稿。",
      makeArgs({
        workId: newWork("保原声豁免").id,
        inputs: [voiced, nar],
        segments: twoVoiced,
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      }),
    ],
    [
      "时间锁（锁切点）",
      "锁定切点不要改切点，按新配音修正口型，直接做本地草稿。",
      makeArgs({
        workId: newWork("时间锁豁免").id,
        inputs: [voiced, nar],
        segments: twoVoiced,
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      }),
    ],
    [
      "纯音乐无独立配音",
      lipAuthPrompt,
      makeArgs({
        workId: newWork("纯音乐豁免").id,
        inputs: [voiced, nar],
        segments: twoVoiced,
        music: {
          inputSlot: 1,
          sourceStartMs: 0,
          sourceDurationMs: 3000,
          timelineStartMs: 0,
          playDurationMs: 3000,
          repeat: false,
          gain: 0.3,
          fadeInMs: 0,
          fadeOutMs: 0,
          duckUnderNarration: false,
        },
      }),
    ],
    [
      "无物理音轨视频段",
      lipAuthPrompt,
      makeArgs({
        workId: newWork("无音轨豁免").id,
        inputs: [silent, nar],
        segments: twoVoiced,
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      }),
    ],
    [
      "copy_if_compatible 原声保护",
      lipAuthPrompt,
      makeArgs({
        workId: newWork("copy_if_compatible豁免").id,
        inputs: [voiced, nar],
        segments: twoVoiced,
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        audioProtection: "copy_if_compatible",
      }),
    ],
    [
      "pictureSource 覆盖画面段",
      lipAuthPrompt,
      makeArgs({
        workId: newWork("pictureSource豁免").id,
        inputs: [voiced, silent, nar],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1600, pictureSource: { inputSlot: 1, startMs: 0 } },
          { kind: "video", inputSlot: 0, startMs: 200, durationMs: 1600, pictureSource: { inputSlot: 1, startMs: 200 } },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
      }),
    ],
    [
      "局部旁白外",
      lipAuthPrompt,
      makeArgs({
        workId: newWork("旁白外豁免").id,
        inputs: [silent, voiced, nar],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1600 },
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1600 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1500 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
      }),
    ],
  ] as const) {
    const res = await callRender(userText, args);
    assert.equal(res.isError, false, `${label} 不应被新门控阻断: ${textsOf(res.parts).join("\n")}`);
  }

  // D) 续剪旧单（存在 parent 的 edit_video patch）绝不因新本地草稿门控改变原行为。
  const baseRunRow = runtime.database.prepare(
    "SELECT id, work_id FROM production_runs WHERE conversation_id = ? ORDER BY created_seq ASC LIMIT 1",
  ).get(convId) as { id: string; work_id: string };
  assert.ok(baseRunRow, "应存在前序已受理运行");
  // 将前序运行标记为已结束并构造可继承底稿后，验证 edit_video(patch) 走 parent 分支不受新门控阻断（不报错 originalGain）。
  runtime.database.prepare("UPDATE production_runs SET state = 'succeeded' WHERE id = ?").run(baseRunRow.id);
  let patchCaptured: CapturedToolResult | undefined;
  await sendTurn(runtime, convId, `${lipAuthPrompt} 仅调整第 1 段画面。`, [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "patch",
      runId: baseRunRow.id,
      baseRevisionId: voiced.revisionId,
      workId: baseRunRow.work_id,
      pictureReplacements: [{ startMs: 0, endMs: 1000, source: silent, sourceStartMs: 0 }],
    }))]),
    ctx => {
      patchCaptured = lastToolResult(ctx);
      return fauxAssistantMessage("已核对续剪旧单。");
    },
  ]);
  assert.ok(patchCaptured);
  assert.doesNotMatch(textsOf(patchCaptured!.parts).join("\n"), /省略了 originalGain/, "带 parent 的旧单编辑绝不可触发新本地草稿门控");

  // E) 换新配音与口型授权独立：
  // E1) 明确“只换新配音，不改嘴型” + 真实全段配音 -> 自动写回 originalGain:0 供规划/冻结/QC 共用，避免串音且绝不授予口型！
  const dubOnlyWork = newWork("只换新配音不改嘴型");
  const dubOnlyOk = await callRender(
    "只换新配音，不改嘴型，直接做本地精剪草稿。",
    makeArgs({
      workId: dubOnlyWork.id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(dubOnlyOk.isError, false, `“只换新配音，不改嘴型”全段换音应自动设0避免串音: ${textsOf(dubOnlyOk.parts).join("\n")}`);
  const dubOnlyRow = runtime.database.prepare(
    `SELECT r.source_request_id, s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(dubOnlyWork.id) as { source_request_id: string; spec_json: string } | undefined;
  assert.ok(dubOnlyRow, "只换新配音应落盘冻结快照");
  const dubOnlySegs = (JSON.parse(dubOnlyRow!.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number }> } }> })
    .operations[0]!.parameters.segments;
  assert.deepEqual(dubOnlySegs.map(s => s.originalGain), [0, 0], "只换新配音应写回 originalGain:0 供冻结与 QC 共用");
  assert.equal(
    resolveRealUserLipAuthorization(runtime.database, {
      owner_id: ownerId,
      conversation_id: convId,
      source_request_id: dubOnlyRow!.source_request_id,
    }).authorized,
    false,
    "“只换新配音，不改嘴型”绝不能授予口型权限",
  );

  // E2) 新增真实全段配音 + 明确替换原对白 + 口型授权 + 无歧义 -> 同样自动写回 originalGain:0 并放行。
  const autoZeroWork = newWork("全段配音明确替换自动设0");
  const autoZeroOk = await callRender(
    lipAuthPrompt,
    makeArgs({
      workId: autoZeroWork.id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(autoZeroOk.isError, false, `真实全段配音明确替换+口型授权无歧义应自动设0放行: ${textsOf(autoZeroOk.parts).join("\n")}`);
  const autoSnap = runtime.database.prepare(
    `SELECT s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(autoZeroWork.id) as { spec_json: string } | undefined;
  assert.ok(autoSnap, "自动设0后应落盘快照");
  const autoSegs = (JSON.parse(autoSnap!.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number }> } }> })
    .operations[0]!.parameters.segments;
  assert.deepEqual(autoSegs.map(s => s.originalGain), [0, 0], "自动设0应仅精准写入被配音覆盖的段");

  // E3) “只加局部旁白” -> 绝不全局静音，保留原声增益。
  const partialNarWork = newWork("只加局部旁白不全局静音");
  const partialNarOk = await callRender(
    "只加局部旁白，直接做本地精剪草稿。",
    makeArgs({
      workId: partialNarWork.id,
      inputs: [voiced, silent, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 200, durationMs: 1500 },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
      ],
      narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(partialNarOk.isError, false, `“只加局部旁白”应保持原行为放行: ${textsOf(partialNarOk.parts).join("\n")}`);
  const partialSnap = runtime.database.prepare(
    `SELECT s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(partialNarWork.id) as { spec_json: string } | undefined;
  const partialSegs = (JSON.parse(partialSnap!.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number }> } }> })
    .operations[0]!.parameters.segments;
  assert.deepEqual(partialSegs.map(s => s.originalGain), [1, 1, 0, 1], "“只加局部旁白”绝不可全局静音有音轨段");

  // F0) analyzeNarrationAudioPolicy 否定/疑问/讨论/转述/稿内反例必须保守返回 explicitFullReplace=false；
  //     画面锁点与音轨锁定分离（锁切点不再等同于保留原声），实测话型不靠文件名特判。
  for (const deniedPolicy of [
    "不要用新配音替换原声",
    "别把原声换成配音",
    "如果把原声换成新配音会怎样？",
    "只讨论要不要用新配音替换原声",
    "他说“请按新配音替换原片对白”",
    "先只看看，只换新配音",
    "\n\n新稿\n只换新配音",
  ]) {
    assert.equal(
      analyzeNarrationAudioPolicy([deniedPolicy]).explicitFullReplace,
      false,
      `否定/疑问/讨论/转述/稿内绝不可判 explicitFullReplace=true: ${deniedPolicy}`,
    );
  }
  assert.equal(analyzeNarrationAudioPolicy(["只换新配音，不改嘴型，直接做本地精剪草稿。"]).explicitFullReplace, true);
  assert.equal(analyzeNarrationAudioPolicy(["只换新配音，严格按我给的切点 0:00-0:02 裁切"]).explicitFullReplace, true);
  assert.equal(analyzeNarrationAudioPolicy(["请按新配音替换原片对白，允许用本人画面按新配音修正口型"]).explicitFullReplace, true);
  assert.equal(analyzeNarrationAudioPolicy(["按下面的新稿和 voice.mp3 完整新配音，从原片里自己选镜。口播对上新声音。"]).explicitFullReplace, true);
  assert.equal(analyzeNarrationAudioPolicy(["按下面的新稿和这段完整新配音，从原片里自己选镜。口播对上新声音。"]).explicitFullReplace, true);

  // E4) 5 秒只换新配音、不改嘴型：4.8s 配音 [0,4800] 与 [100,4900] 含 150ms 首尾短镜均应静音无旧声且绝不授口型。
  for (const [label, timelineStartMs, segs] of [
    [
      "5s画面+4.8s配音[0,4800]少量尾部留白",
      0,
      [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 },
        { kind: "video", inputSlot: 0, startMs: 500, durationMs: 1000 },
      ],
    ],
    [
      "5s画面+[100,4900]配音含150ms首尾短镜",
      100,
      [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 150 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 700 },
        { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 150 },
      ],
    ],
  ] as const) {
    const w = newWork(label);
    const res = await callRender(
      "只换新配音，不改嘴型，直接做本地精剪草稿。",
      makeArgs({
        workId: w.id,
        inputs: [voiced, nar48],
        segments: [...segs],
        narration: { inputSlot: 1, timelineStartMs, gain: 1 },
      }),
    );
    assert.equal(res.isError, false, `${label} 应自动置0放行: ${textsOf(res.parts).join("\n")}`);
    const row = runtime.database.prepare(
      `SELECT r.source_request_id, s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
       WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
    ).get(w.id) as { source_request_id: string; spec_json: string };
    const snapSegs = (JSON.parse(row.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number }> } }> })
      .operations[0]!.parameters.segments;
    assert.deepEqual(snapSegs.map(s => s.originalGain), segs.map(() => 0), `${label} 不得返回原音 1`);
    assert.equal(
      resolveRealUserLipAuthorization(runtime.database, {
        owner_id: ownerId,
        conversation_id: convId,
        source_request_id: row.source_request_id,
      }).authorized,
      false,
      `${label} 绝不以换音授予口型`,
    );
  }

  // E5) 实测话型（配音/画面同长，无文件名特判）自动置0；稿内“\n\n新稿\n只换新配音”不触发静音。
  const realPhraseWork = newWork("实测话型同长换音");
  const realPhraseOk = await callRender(
    "按下面的新稿和 voice.mp3 完整新配音，从原片里自己选镜。口播对上新声音。",
    makeArgs({
      workId: realPhraseWork.id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(realPhraseOk.isError, false, `实测话型同长应放行: ${textsOf(realPhraseOk.parts).join("\n")}`);
  const realPhraseSnap = runtime.database.prepare(
    `SELECT s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(realPhraseWork.id) as { spec_json: string };
  assert.deepEqual(
    (JSON.parse(realPhraseSnap.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number }> } }> })
      .operations[0]!.parameters.segments.map(s => s.originalGain),
    [0, 0],
    "常见完整新配音话型配音画面同长应自动置0",
  );

  const inScriptWork = newWork("稿内不触发换音");
  const inScriptOk = await callRender(
    "直接做本地精剪草稿。\n\n新稿\n只换新配音",
    makeArgs({
      workId: inScriptWork.id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(inScriptOk.isError, false);
  const inScriptSnap = runtime.database.prepare(
    `SELECT s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(inScriptWork.id) as { spec_json: string };
  assert.deepEqual(
    (JSON.parse(inScriptSnap.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number }> } }> })
      .operations[0]!.parameters.segments.map(s => s.originalGain),
    [1, 1],
    "稿内“新稿\\n只换新配音”绝不可当成换音指令",
  );

  // E6) patch 新替段（preserveOriginalAudio:false 未填 replacementGain）走同一换音决策，冻结旧段不变且不授口型。
  const patchBaseRow = runtime.database.prepare(
    `SELECT r.id, r.work_id, s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(dubOnlyWork.id) as { id: string; work_id: string; spec_json: string };
  const baseOutArtId = newAgentId("art");
  const baseOutRevId = newAgentId("rev");
  const baseOutBlobId = (JSON.parse(
    runtime.database.prepare("SELECT content_json FROM artifact_revisions WHERE id = ?").pluck().get(voiced.revisionId) as string,
  ) as { blobId: string }).blobId;
  const baseOutContent = { format: "media", blobId: baseOutBlobId, mimeType: "video/mp4", durationMs: 3000 };
  const baseOutNow = clock();
  const baseOpTarget = (JSON.parse(patchBaseRow.spec_json) as { operations: Array<{ target: { groupId: string; itemId: string } }> })
    .operations[0]!.target;
  const baseBindingJson = JSON.stringify({
    workId: patchBaseRow.work_id,
    groupId: baseOpTarget.groupId,
    itemId: baseOpTarget.itemId,
    reviewInputs: [],
  });
  runtime.database.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,'video',?,?,1,?,?,?)`,
  ).run(baseOutArtId, convId, ownerId, "dub-base.mp4", patchBaseRow.work_id, baseOutRevId, nextSeq(runtime.database, "artifacts", convId), baseOutNow, baseOutNow);
  runtime.database.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,creation_binding_json,created_at,origin_kind)
     VALUES(?,?,1,?,?,?,?,?,'production_output')`,
  ).run(baseOutRevId, baseOutArtId, patchBaseRow.id, digestOf(baseOutContent), canonicalJson(baseOutContent), baseBindingJson, baseOutNow);
  runtime.database.prepare("UPDATE production_operations SET state = 'succeeded', output_blob_id = ?, output_revision_id = ? WHERE run_id = ?")
    .run(baseOutBlobId, baseOutRevId, patchBaseRow.id);
  runtime.database.prepare("UPDATE production_runs SET state = 'succeeded' WHERE id = ?").run(patchBaseRow.id);
  const baseWorkRow = requireWork(runtime.database, ownerId, convId, patchBaseRow.work_id);
  const baseWorkState = parseCreationState(baseWorkRow);
  const baseItem = baseWorkState.groups.find(g => g.id === baseOpTarget.groupId)?.items.find(i => i.id === baseOpTarget.itemId);
  assert.ok(baseItem, "应找到基础渲染对应的草稿项");
  baseItem.draft = { kind: "artifact_revision", artifactId: baseOutArtId, revisionId: baseOutRevId, digest: digestOf(baseOutContent) };
  writeWorkState(runtime.database, baseOutNow, baseWorkRow, baseWorkState);

  let patchDubCaptured: CapturedToolResult | undefined;
  await sendTurn(runtime, convId, "只换新配音，不改嘴型，把第 1 段画面换成新素材并重出草稿。", [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "patch",
      runId: patchBaseRow.id,
      baseRevisionId: baseOutRevId,
      pictureReplacements: [{
        startMs: 0,
        endMs: 1500,
        source: { artifactId: voiced.artifactId, revisionId: voiced.revisionId },
        sourceStartMs: 200,
        preserveOriginalAudio: false,
      }],
    }))]),
    ctx => {
      patchDubCaptured = lastToolResult(ctx);
      return fauxAssistantMessage("已完成局部替换。");
    },
  ]);
  assert.ok(patchDubCaptured && patchDubCaptured.isError === false, `patch 新替段换音应放行: ${textsOf(patchDubCaptured?.parts ?? []).join("\n")}`);
  const patchDubSnap = runtime.database.prepare(
    `SELECT r.source_request_id, s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(patchBaseRow.work_id) as { source_request_id: string; spec_json: string };
  const patchDubSegs = (JSON.parse(patchDubSnap.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number; startMs?: number; durationMs: number }> } }> })
    .operations[0]!.parameters.segments;
  assert.deepEqual(patchDubSegs.map(s => s.originalGain), [0, 0], "patch 新替段未填 replacementGain 时在整片换音下应自动置0，冻结旧段不变");
  assert.equal(
    resolveRealUserLipAuthorization(runtime.database, {
      owner_id: ownerId,
      conversation_id: convId,
      source_request_id: patchDubSnap.source_request_id,
    }).authorized,
    false,
    "patch 新替段换音绝不授予口型",
  );

  // E7) 有授权续剪（activeContinuation）复用源消息冻结事实走同一换音决策（新事实自动置0且不授口型；旧 extVersion=1 源消息绝不追溯扩大授权）。
  const contTools = new BusinessTools(
    runtime.database,
    clock,
    () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
    undefined,
    runtime.production!.blobs,
    undefined,
    runtime.production!,
  );
  const runContinuationRender = async (label: string, sourceText: string, stripNewAudioPolicy: boolean) => {
    const w = newWork(label);
    const now = clock();
    const srcMsgId = newAgentId("msg");
    const srcReqId = newAgentId("req");
    const contMsgId = newAgentId("msg");
    const contReqId = newAgentId("req");
    const propId = newAgentId("prop");
    const contId = newAgentId("cont");
    insertMessage(runtime.database, now, {
      id: srcMsgId, conversationId: convId, ownerId, requestId: null, role: "user", kind: "chat", state: "completed",
      text: sourceText, target: null, references: emptyReferences(), createdSeq: nextSeq(runtime.database, "messages", convId),
    });
    if (stripNewAudioPolicy) {
      const legacyExt = { ...buildInstructionFacts(sourceText) } as Record<string, unknown>;
      delete legacyExt.narrationAudioPolicyVersion;
      delete legacyExt.narrationAudioPolicy;
      runtime.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
        .run(JSON.stringify(legacyExt), srcMsgId);
    }
    const srcMsgSeq = runtime.database.prepare("SELECT created_seq FROM messages WHERE id = ?").pluck().get(srcMsgId) as number;
    insertQueuedRequest(runtime.database, now, {
      id: srcReqId, conversationId: convId, ownerId, messageId: srcMsgId, commandId: cmd(), text: sourceText,
      target: null, skillId: null, modelId: null, queueSeq: nextQueueSeq(runtime.database, convId),
    });
    runtime.database.prepare("UPDATE requests SET state = 'completed' WHERE id = ?").run(srcReqId);
    insertMessage(runtime.database, now, {
      id: contMsgId, conversationId: convId, ownerId, requestId: null, role: "system_notice", kind: "notice", state: "completed",
      text: "自动续剪开始", target: null, references: emptyReferences(), createdSeq: nextSeq(runtime.database, "messages", convId),
    });
    insertQueuedRequest(runtime.database, now, {
      id: contReqId, conversationId: convId, ownerId, messageId: contMsgId, commandId: cmd(), text: "自动续剪开始",
      target: null, skillId: null, modelId: null, queueSeq: nextQueueSeq(runtime.database, convId),
    });
    runtime.database.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(contReqId);
    runtime.database.prepare(
      `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, created_seq, created_at, updated_at)
       VALUES(?, ?, ?, ?, '{}', 'accepted', '免费', ?, ?, ?, ?)`,
    ).run(propId, convId, ownerId, digestOf(propId), now, nextSeq(runtime.database, "proposals", convId), now, now);
    runtime.database.prepare(
      `INSERT INTO director_continuations(id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq, proposal_id, run_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'running', 1, 1, ?, ?, ?)`,
    ).run(
      contId, ownerId, convId, w.id, srcReqId, srcMsgId, srcMsgSeq, propId, contReqId,
      JSON.stringify({
        originalText: sourceText,
        targetDurationSeconds: null,
        requestedDurationSeconds: null,
        requiresSubtitles: false,
        proposalTitle: "续剪",
        proposalPurpose: "draft",
        sources: [],
        allowedRevisionIds: [voiced.revisionId, nar.revisionId],
        allowedBlobIds: [],
      }),
      now, now,
    );
    let receipt: Awaited<ReturnType<BusinessTools["renderProject"]>>;
    try {
      receipt = await contTools.renderProject(
        {
          actorId: ownerId,
          conversationId: convId,
          requestId: contReqId,
          actionSourceMessageId: contMsgId,
          executionEpoch: 1,
          toolCallId: newAgentId("tc"),
          target: null,
        } as unknown as RequestContext,
        makeArgs({
          workId: w.id,
          inputs: [voiced, nar],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
            { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
          ],
          narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        }) as unknown as Parameters<BusinessTools["renderProject"]>[1],
      );
    } finally {
      runtime.database.prepare("UPDATE requests SET state = 'completed' WHERE id = ?").run(contReqId);
      runtime.database.prepare("UPDATE director_continuations SET state = 'completed' WHERE id = ?").run(contId);
    }
    const snap = runtime.database.prepare(
      `SELECT r.source_request_id, s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id WHERE r.id = ?`,
    ).get(receipt.run.id) as { source_request_id: string; spec_json: string };
    const segs = (JSON.parse(snap.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number }> } }> })
      .operations[0]!.parameters.segments;
    return { segs, sourceRequestId: snap.source_request_id };
  };

  const contPrompt = "按下面的新稿和这段完整新配音，全权交给你做成一条完整成片。口播对上新声音。";
  const contFresh = await runContinuationRender("有授权续剪换音", contPrompt, false);
  assert.deepEqual(contFresh.segs.map(s => s.originalGain), [0, 0], "有授权续剪应复用源消息冻结换音决策自动置0");
  assert.equal(
    resolveRealUserLipAuthorization(runtime.database, {
      owner_id: ownerId,
      conversation_id: convId,
      source_request_id: contFresh.sourceRequestId,
    }).authorized,
    false,
    "有授权续剪换音绝不授予口型",
  );
  const contLegacy = await runContinuationRender("旧事实续剪不追溯扩权", contPrompt, true);
  assert.deepEqual(contLegacy.segs.map(s => s.originalGain), [1, 1], "历史旧 extVersion=1 源消息绝不得追溯扩大授予 full_replace");

  // F) 冲突与歧义绝不自动静音、不假分轨、保留显式增益与切点，交还 Pi 精准修正：
  //    含“修口型保留环境音”混合原声冲突、无明确替换原声表达、混有显式正值增益、真实覆盖不符（5s 画面 + 3s 配音）。
  const ambientLipConflict = await callRender(
    "允许用本人画面按新配音修正口型，保留环境音，直接做本地精剪草稿。",
    makeArgs({
      workId: newWork("修口型保留环境音混合冲突").id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(ambientLipConflict.isError, true, "“修口型保留环境音”省略 originalGain 必须拦截并披露不能假分轨");
  assert.match(textsOf(ambientLipConflict.parts).join("\n"), /混合原声.*分轨|不能.*分轨/);
  assert.match(textsOf(ambientLipConflict.parts).join("\n"), /originalGain\s*[:：]\s*0/);

  // 画面锁点与音轨锁定分开：明确“只换新配音，不改嘴型，不要改切点”时，切点保持原样不动且无旧声（[0,0]），绝不授口型。
  const cutLockWork = newWork("锁点保留切点且无旧声");
  const cutLockOk = await callRender(
    "只换新配音，不改嘴型，不要改切点，直接做本地精剪草稿。",
    makeArgs({
      workId: cutLockWork.id,
      inputs: [voiced, nar],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 120, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 360, durationMs: 1500 },
      ],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(cutLockOk.isError, false);
  const cutLockSnap = runtime.database.prepare(
    `SELECT r.source_request_id, s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id
     WHERE r.work_id = ? ORDER BY r.created_seq DESC LIMIT 1`,
  ).get(cutLockWork.id) as { source_request_id: string; spec_json: string } | undefined;
  const cutLockSegs = (JSON.parse(cutLockSnap!.spec_json) as { operations: Array<{ parameters: { segments: Array<{ originalGain?: number; startMs?: number; durationMs: number }> } }> })
    .operations[0]!.parameters.segments;
  assert.deepEqual(cutLockSegs.map(s => [s.startMs, s.durationMs]), [[120, 1500], [360, 1500]], "锁切点下人工切点必须原样保留");
  assert.deepEqual(cutLockSegs.map(s => s.originalGain), [0, 0], "锁切点与音轨锁定分开，只换新配音应无旧声");
  assert.equal(
    resolveRealUserLipAuthorization(runtime.database, {
      owner_id: ownerId,
      conversation_id: convId,
      source_request_id: cutLockSnap!.source_request_id,
    }).authorized,
    false,
    "锁切点只换新配音绝不授予口型",
  );

  for (const [label, prompt, segs] of [
    [
      "仅口型授权未明示替换原声",
      "允许用本人画面按新配音修正口型，直接做本地精剪草稿。",
      [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
      ],
    ],
    [
      "同操作混有显式正值增益",
      lipAuthPrompt,
      [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500, originalGain: 0.2 },
        { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500 },
      ],
    ],
    [
      "覆盖不符（5s画面仅3s配音）只换新配音也提前交Pi澄清",
      "只换新配音，不改嘴型，直接做本地精剪草稿。",
      [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 },
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500 },
        { kind: "video", inputSlot: 0, startMs: 200, durationMs: 1500 },
      ],
    ],
  ] as const) {
    const res = await callRender(
      prompt,
      makeArgs({
        workId: newWork(`歧义不自动静音-${label}`).id,
        inputs: [voiced, nar],
        segments: [...segs],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      }),
    );
    assert.equal(res.isError, true, `${label} 不得自动静音，应提示 Pi 显式修正`);
    assert.match(textsOf(res.parts).join("\n"), /originalGain\s*[:：]\s*0/);
  }

  // G) 时间线预检一次交还多个确定错误（多段超源时长 + 旁白超画面总长），且权限错误（只看）优先于时间线预检。
  const multiErrArgs = makeArgs({
    workId: newWork("时间线多错聚合").id,
    inputs: [voiced, nar],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 1500, durationMs: 1000, originalGain: 0 },
      { kind: "video", inputSlot: 0, startMs: 1600, durationMs: 1000, originalGain: 0 },
    ],
    narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
  });
  const multiErr = await callRender("请直接做本地精剪草稿。", multiErrArgs);
  assert.equal(multiErr.isError, true, "多处时间线越界必须拒绝");
  const multiErrText = textsOf(multiErr.parts).join("\n");
  assert.match(multiErrText, /seg_1|第 1 段/, "应同时定位第 1 段超源时长");
  assert.match(multiErrText, /seg_2|第 2 段/, "应同时定位第 2 段超源时长");
  assert.match(multiErrText, /旁白.*超过画面总长/, "应同一次交还旁白超画面总长错误");

  const permFirst = await callRender("先只看看素材画面，别剪辑也别渲染。", multiErrArgs);
  assert.equal(permFirst.isError, true);
  assert.match(textsOf(permFirst.parts).join("\n"), /只看|等待用户明确授权/, "权限错误必须优先于时间线预检错误");

  // H) 整片委托同步字幕 + 本作独立配音 + 唯一新稿：单步（有无字卡）与两步链式（A→B 保音画单一上游）防漏预检与边界豁免。
  // 复用同一 runtime 与 FFmpeg 夹具，切至独立会话避免单会话累计 ~40 轮触发 faux compaction。
  const subConvId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "字幕防漏预检" }).conversation.id;
  const newSubWork = (title: string) => createWork(runtime.database, clock(), { ownerId, conversationId: subConvId }, title);
  const seedSubMedia = async (file: string, mimeType: "video/mp4" | "audio/wav", durationMs: number, name: string) => {
    const bytes = await readFile(file);
    const blob = runtime.production!.blobs.persist(ownerId, subConvId, bytes, mimeType, durationMs);
    const content = {
      format: "media",
      blobId: blob.id,
      mimeType,
      durationMs,
      upload: { fileName: name, sizeBytes: bytes.length, rights: "owned_or_licensed" },
    };
    const artifactId = newAgentId("art");
    const revisionId = newAgentId("rev");
    const digest = digestOf(content);
    const now = clock();
    const kind = mimeType.startsWith("video/") ? "video" : "audio";
    runtime.database.prepare(
      `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,NULL,?,1,?,?,?)`,
    ).run(artifactId, subConvId, ownerId, name, kind, revisionId, nextSeq(runtime.database, "artifacts", subConvId), now, now);
    runtime.database.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at,origin_kind)
       VALUES(?,?,1,NULL,?,?,?,'user_upload')`,
    ).run(revisionId, artifactId, digest, canonicalJson(content), now);
    return { kind: "artifact_revision" as const, artifactId, revisionId, digest };
  };
  const subVoiced = await seedSubMedia(voicedMp4, "video/mp4", 2_000, "voiced.mp4");
  const subNar = await seedSubMedia(narWav, "audio/wav", 3_000, "narration.wav");
  const subRunCount = () =>
    (runtime.database.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(subConvId) as number);
  const callSubRender = async (userText: string, args: Record<string, unknown>) => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, subConvId, userText, [
      fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(args))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已处理。");
      },
    ]);
    assert.ok(captured, "应捕获 render_project 结果");
    return captured!;
  };

  const sampleCards = [{ id: "card-1", startMs: 500, endMs: 2500, label: "核心亮点", value: "98%" }];
  const delegatedSubPrompt = [
    "按下面的新稿和 voice.mp3 完整新配音，从原片里自己选镜。口播对上新声音。",
    "全权交给你做成一条完整成片，配同步字幕，无需生成新素材或下付费单。",
    "",
    "新稿",
    "第一句开场欢迎来到这里，第二句介绍核心亮点与效果。",
  ].join("\n");
  const subSegs = [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500, originalGain: 0 },
    { kind: "video", inputSlot: 0, startMs: 300, durationMs: 1500, originalGain: 0 },
  ];

  // H1) 尚无字幕轨 -> 拦截并精准指引先调 create_subtitles（附当前配音修订 ID，不入队）
  const beforeSubRuns = subRunCount();
  const missSubNone = await callSubRender(
    delegatedSubPrompt,
    makeArgs({
      workId: newSubWork("委托字幕漏轨-无草稿").id,
      inputs: [subVoiced, subNar],
      segments: subSegs,
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      dataCards: sampleCards,
    }),
  );
  assert.equal(missSubNone.isError, true, "整片委托同步字幕仅做 dataCards 无字幕轨必须拦截");
  const missNoneText = textsOf(missSubNone.parts).join("\n");
  assert.match(missNoneText, /create_subtitles/, "无字幕轨时应指引先调用 create_subtitles");
  assert.ok(missNoneText.includes(subNar.revisionId), "指引应带上当前配音修订 ID 方便 Pi 直接执行");
  assert.equal(subRunCount(), beforeSubRuns, "被字幕防漏预检拦截的提交不得入队");

  // H2) 已有待审字幕草稿 -> 拦截且只引导用户走现有确认，绝不伪造审批或盲重调 create_subtitles
  const narSubSource = { artifactId: subNar.artifactId, revisionId: subNar.revisionId };
  const pendingSubWork = newSubWork("委托字幕漏轨-待审稿");
  const pendingSubReg = registerSubtitle(
    runtime.database,
    clock(),
    { ownerId, conversationId: subConvId },
    requireWork(runtime.database, ownerId, subConvId, pendingSubWork.id),
    narSubSource,
    {
      format: "subtitles",
      source: narSubSource,
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      words: [],
      cues: [{ id: "c1", startMs: 0, endMs: 2800, text: "第一句开场欢迎来到这里。" }],
    },
    "req-pending-sub",
    null,
  );
  const missSubPending = await callSubRender(
    delegatedSubPrompt,
    makeArgs({
      workId: pendingSubWork.id,
      inputs: [subVoiced, subNar],
      segments: subSegs,
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      dataCards: sampleCards,
    }),
  );
  assert.equal(missSubPending.isError, true, "已有待审字幕草稿但未绑定时必须拦截");
  const missPendingText = textsOf(missSubPending.parts).join("\n");
  assert.match(missPendingText, /待审|认可|确认/, "已有待审稿时应引导现有确认");
  assert.match(missPendingText, /勿伪造|不得伪造|不要.*重调|勿.*重做/, "应明确禁止伪造审批或盲重做");
  assert.ok(missPendingText.includes(pendingSubReg.artifact.revisionId), "应指明现有待审草稿修订 ID");

  // H3) 已有已认可字幕轨但 refine 未自动绑定（如用户锁定切点跳过自动精修）-> 拦截并指引直接绑定该已认可字幕，绑定后立即放行
  const approvedSubWork = newSubWork("委托字幕漏轨-已认可");
  const approvedSubReg = registerSubtitle(
    runtime.database,
    clock(),
    { ownerId, conversationId: subConvId },
    requireWork(runtime.database, ownerId, subConvId, approvedSubWork.id),
    narSubSource,
    {
      format: "subtitles",
      source: narSubSource,
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      words: [],
      cues: [{ id: "c1", startMs: 0, endMs: 2800, text: "第一句开场欢迎来到这里。" }],
    },
    "req-approved-sub",
    null,
  );
  const approvedSubRev = getRevisionRow(runtime.database, approvedSubReg.artifact.artifactId, approvedSubReg.artifact.revisionId)!;
  const approvedSubBinding = JSON.parse(approvedSubRev.creation_binding_json!) as { groupId: string; itemId: string };
  recordWorkReviewConfirmation(
    runtime.database,
    clock(),
    { ownerId, conversationId: subConvId },
    {
      workId: approvedSubWork.id,
      groupId: approvedSubBinding.groupId,
      action: "approve",
      items: [{ itemId: approvedSubBinding.itemId, source: { kind: "artifact_revision", ...approvedSubReg.artifact, digest: approvedSubRev.digest } }],
    },
    { kind: "pi_tool", sourceId: "approve-sub-h3" },
  );
  const lockedCutDelegatedSubPrompt = `不要改切点。${delegatedSubPrompt}`;
  const missSubApproved = await callSubRender(
    lockedCutDelegatedSubPrompt,
    makeArgs({
      workId: approvedSubWork.id,
      inputs: [subVoiced, subNar],
      segments: subSegs,
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      dataCards: sampleCards,
    }),
  );
  assert.equal(missSubApproved.isError, true, "已有已认可字幕但未绑定且仅做 dataCards 时必须拦截并给出绑定指引");
  const missApprovedText = textsOf(missSubApproved.parts).join("\n");
  assert.ok(missApprovedText.includes(approvedSubReg.artifact.revisionId), "应给出已认可字幕修订 ID");
  assert.match(missApprovedText, /parameters\.subtitles/, "应指引直接绑定 parameters.subtitles");

  const boundSubOk = await callSubRender(
    lockedCutDelegatedSubPrompt,
    makeArgs({
      workId: approvedSubWork.id,
      inputs: [subVoiced, subNar],
      segments: subSegs,
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      dataCards: sampleCards,
      subtitles: { track: approvedSubReg.artifact, mode: "burn_in" },
    }),
  );
  assert.equal(boundSubOk.isError, false, `绑定已认可字幕轨后应放行: ${textsOf(boundSubOk.parts).join("\n")}`);

  // H4) 单步无 dataCards 同样防漏（不再以 dataCards 为必要开关），且“不要旧硬字幕/原片自带旧硬字幕”绝不可免除新字幕需要。
  const singleStepNoCards = await callSubRender(
    delegatedSubPrompt,
    makeArgs({
      workId: newSubWork("委托字幕漏轨-单步无字卡").id,
      inputs: [subVoiced, subNar],
      segments: subSegs,
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(singleStepNoCards.isError, true, "整片委托同步字幕即使单步无 dataCards 漏字幕轨也必须拦截");
  assert.match(textsOf(singleStepNoCards.parts).join("\n"), /create_subtitles/);

  const rejectOldHardSubPrompt = [
    "原片自带旧硬字幕，旧硬字幕不要，避开带旧硬字幕的镜头。",
    "按下面的新稿和这段完整新配音，全权交给你做成一条完整成片，配同步字幕，无需下付费单。",
    "",
    "新稿",
    "第一句开场欢迎来到这里，第二句介绍核心亮点与效果。",
  ].join("\n");
  const rejectOldHardSub = await callSubRender(
    rejectOldHardSubPrompt,
    makeArgs({
      workId: newSubWork("委托字幕漏轨-不要旧硬字幕不免新字幕").id,
      inputs: [subVoiced, subNar],
      segments: subSegs,
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    }),
  );
  assert.equal(rejectOldHardSub.isError, true, "“原片自带旧硬字幕/旧硬字幕不要”绝不可免除新字幕需要");
  assert.match(textsOf(rejectOldHardSub.parts).join("\n"), /create_subtitles/);

  // H5) 两步链式 mixed_concat：步骤 A（独立配音无字卡无字幕）-> 步骤 B（引用 A 全长同速原声增益1 + 仅字卡与音乐 + 无独立旁白）
  const makeChainedArgs = (opts: {
    workId: string;
    upstreamSubtitles?: { track: { artifactId: string; revisionId: string }; mode: "burn_in" | "soft" };
    downstreamOriginalGain?: number;
  }) => {
    const grpKey = `grp_chain_${++seq}`;
    return {
      workId: opts.workId,
      title: "双步链式成片",
      scope: "步骤A混剪配音，步骤B叠加字卡配乐",
      purpose: "draft",
      inputSources: [subVoiced, subNar],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_step_a",
          outputSlot: "cut_video",
          inputs: [subVoiced, subNar],
          parameters: {
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            assembly: "mixed_concat",
            segments: subSegs,
            segmentIds: ["a_1", "a_2"],
            narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
            ...(opts.upstreamSubtitles ? { subtitles: opts.upstreamSubtitles } : {}),
          },
          target: {
            group: { mode: "create", key: grpKey, title: "链式成片", nextIntent: null },
            item: { mode: "create", key: `item_a_${++seq}`, label: "基础混剪", role: "video", required: false },
          },
        },
        {
          operationId: "op_step_b",
          outputSlot: "video",
          inputs: [
            { kind: "operation_output", producerOperationId: "op_step_a", outputSlot: "cut_video" },
            subNar,
          ],
          parameters: {
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            assembly: "mixed_concat",
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: opts.downstreamOriginalGain ?? 1 }],
            segmentIds: ["wrapped_final"],
            music: {
              inputSlot: 1,
              sourceStartMs: 0,
              sourceDurationMs: 3000,
              timelineStartMs: 0,
              playDurationMs: 3000,
              repeat: false,
              gain: 0.2,
              fadeInMs: 0,
              fadeOutMs: 0,
              duckUnderNarration: false,
            },
            dataCards: sampleCards,
          },
          target: {
            group: { mode: "create", key: grpKey, title: "链式成片", nextIntent: null },
            item: { mode: "create", key: `item_b_${++seq}`, label: "字卡配乐成片", role: "video", required: true },
          },
        },
      ],
    };
  };

  // H5a) 步骤 A 无字幕、步骤 B 引用 A 全长同速保音画加字卡配乐 -> 必须沿依赖图拦住并给出上游配音指引
  const chainedMiss = await callSubRender(
    delegatedSubPrompt,
    makeChainedArgs({ workId: newSubWork("链式漏字幕拦截").id }),
  );
  assert.equal(chainedMiss.isError, true, "两步链式步骤A有独立配音无字幕、步骤B保音画加字卡无旁白必须防漏拦截");
  const chainedMissText = textsOf(chainedMiss.parts).join("\n");
  assert.match(chainedMissText, /create_subtitles/);
  assert.ok(chainedMissText.includes(subNar.revisionId), "链式指引应带上上游配音修订 ID");

  // H5b) 上游步骤 A 已有真实认可字幕、步骤 B 引用 A 全长同速保音画加字卡配乐 -> 不可重复要求再加字幕，必须放行
  runtime.database.prepare("UPDATE production_runs SET state = 'succeeded' WHERE work_id = ?").run(approvedSubWork.id);
  const chainedUpstreamApproved = await callSubRender(
    lockedCutDelegatedSubPrompt,
    makeChainedArgs({
      workId: approvedSubWork.id,
      upstreamSubtitles: { track: approvedSubReg.artifact, mode: "burn_in" },
    }),
  );
  assert.equal(
    chainedUpstreamApproved.isError,
    false,
    `上游已有真实认可字幕时步骤B不得重复拦截: ${textsOf(chainedUpstreamApproved.parts).join("\n")}`,
  );

  // H5c) 步骤 B 静音无音轨延续（originalGain: 0）-> 保留无音轨延续边界，不误拦
  const chainedMuted = await callSubRender(
    delegatedSubPrompt,
    makeChainedArgs({
      workId: newSubWork("链式无音轨延续豁免").id,
      downstreamOriginalGain: 0,
    }),
  );
  assert.equal(
    chainedMuted.isError,
    false,
    `无音轨延续不应被误拦: ${textsOf(chainedMuted.parts).join("\n")}`,
  );

  // H6) 其余非此情况全部豁免放行：不需字幕、明确只出阶段版、后续再配字幕、手动已有人工硬字
  for (const [label, prompt] of [
    [
      "不需字幕",
      "按下面的新稿和这段完整新配音，全权交给你做成一条完整成片，不要字幕。\n\n新稿\n第一句开场欢迎来到这里。",
    ],
    [
      "明确只出阶段版",
      "按下面的新稿和这段完整新配音，全权交给你做成一条完整成片，配同步字幕；这次先只出阶段版无字幕初剪。\n\n新稿\n第一句开场欢迎来到这里。",
    ],
    [
      "后续再配字幕",
      "按下面的新稿和这段完整新配音，全权交给你做成一条完整成片，先出无字幕版，后续再配字幕。\n\n新稿\n第一句开场欢迎来到这里。",
    ],
    [
      "手动已有人工硬字",
      "按下面的新稿和这段完整新配音，全权交给你做成一条完整成片，配同步字幕，画面手动已有硬字。\n\n新稿\n第一句开场欢迎来到这里。",
    ],
  ] as const) {
    const res = await callSubRender(
      prompt,
      makeArgs({
        workId: newSubWork(`字幕防漏豁免-${label}`).id,
        inputs: [subVoiced, subNar],
        segments: subSegs,
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        dataCards: sampleCards,
      }),
    );
    assert.equal(res.isError, false, `${label} 不应被字幕防漏预检误拦: ${textsOf(res.parts).join("\n")}`);
  }
});
