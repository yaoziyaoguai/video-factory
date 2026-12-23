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

  // 正例 4（S25-P4-A1）：缺省 inputSources（undefined）在合法 operations[0].inputs 下自动派生；显式非数组非法类型原样保留并由 schema 拒绝。
  const missingInputSources = { ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()) } as Record<string, unknown>;
  delete missingInputSources.inputSources;
  const validatedOmittedSources = validate(missingInputSources) as { inputSources: unknown[] };
  assert.deepEqual(validatedOmittedSources.inputSources, twelveInputs.slice(0, 2));

  const nonArrayInputSources = { ...makeMixedConcatBase(twelveInputs.slice(0, 2), makeCreateTarget()), inputSources: "not-an-array" };
  assert.equal(prepare(nonArrayInputSources), nonArrayInputSources, "显式非数组 inputSources 不得改写");
  assert.throws(() => validate(nonArrayInputSources), /inputSources/);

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

  // E) S25-P4-A1：缺省 inputSources 自动派生受理；显式传入非数组非法 inputSources 仍被 schema 拒绝。
  const workOmitted = newWork("缺省inputSources派生作品");
  const omittedSourcesOk = await invokeRender(buildPayload({ workId: workOmitted.id, inputSources: undefined }));
  assert.equal(omittedSourcesOk.isError, false, `缺省 inputSources 应自动派生并受理成功: ${textsOf(omittedSourcesOk.parts).join("\n")}`);
  const badSourcesBlocked = await invokeRender(buildPayload({ workId: work3.id, inputSources: "not-an-array" }));
  assert.equal(badSourcesBlocked.isError, true, "显式非数组 inputSources 必须被 schema 拒绝");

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

  // H) 真实 Pi 端到端反例：证明没有绕过工作绑定门（TARGET_SCOPE_MISMATCH）。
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

