import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AgentService } from "../src/server/agent/agent-service.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { readRunContinuityDetail } from "../src/server/agent/director/run-continuity.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ConversationRunnerRegistry } from "../src/server/agent/executor.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import {
  mixedRenderCatalogEntry,
  narratedRenderCatalogEntry,
  renderCatalogEntry,
  timedNarratedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { buildAgentSystemPrompt, PiRuntimeHost, resolvePiExecutionDomain } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools, type ActiveRequestContext } from "../src/server/agent/pi-tools.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { recordAttemptOutput } from "../src/server/agent/production-store.js";
import {
  buildStructuredDeliveryQcLockConstraints,
  extractTimelineForRunRevision,
  resolveDeliveryQcConstraints,
  validateEditMutationLocks,
} from "../src/server/agent/qc/delivery-qc.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { patchEdit } from "../src/server/agent/source-edit.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { canonicalJson, digestOf } from "../src/server/agent/util.js";
import type {
  ContentSource,
  CreationBinding,
  LocalCreationSpec,
  LocalRenderOperation,
  MediaContent,
  MessageInput,
  RenderParameters,
} from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const OWNER = "local-owner";
const NOW = "2026-12-23T01:00:00.000Z";
const FAUX_PROVIDER = "fixture-text";
const FAUX_TEXT_MODEL = "faux-text";
const defaultSkillsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../skills");
const OFFLINE_QUOTE_CATALOG = {
  "render:ordered_concat": renderCatalogEntry(true),
  "render:narrated_concat": narratedRenderCatalogEntry(),
  "render:timed_narrated_concat": timedNarratedRenderCatalogEntry(),
  "render:mixed_concat": mixedRenderCatalogEntry(),
};
const VIDEO_CANVAS = { format: "mp4" as const, width: 640, height: 360, fps: 24 as const };
const HIDDEN_NARROW_TOOLS = [
  "deliver_text_draft",
  "save_ordered_cut_plan",
  "execute_ordered_cut_plan",
  "subtitle_from_upload",
  "compose_subtitled_audio",
] as const;

let runCreatedSeq = 1;

async function buildLocalRuntime(directory: string) {
  const db = openAgentDatabase(directory);
  const clock = () => NOW;
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, directory, clock);
  const catalog = () => OFFLINE_QUOTE_CATALOG;
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, catalog, blobs, undefined, true);
  const skillPackages = new SkillPackages(directory, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: directory,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));
  const businessTools = new BusinessTools(db, clock, catalog, undefined, blobs, {
    workRoot: path.join(directory, "material-work"),
    cacheRoot: null,
  }, production, undefined, false, undefined, edits);
  const registry = new ConversationRunnerRegistry({
    db,
    clock,
    hub,
    host,
    blobs,
    productionAvailable: true,
    toolFactory: holder => buildAgentTools(holder, businessTools, { blobs }),
  });
  const modelEntry = {
    binding: {
      providerId: FAUX_PROVIDER,
      modelId: FAUX_TEXT_MODEL,
      connectionId: "offline-fixture",
      configurationRevisionId: "s25-p1b-local",
    },
    name: "Faux 文本模型",
    kind: "text" as const,
    features: ["chat", "tools"],
    availability: "configured" as const,
    verificationNote: "离线 Faux 文本",
    isDefault: true,
  };
  const service = new AgentService({
    providerConnections: false,
    importedSettings: [],
    retention,
    db,
    clock,
    hub,
    host,
    blobs,
    registry,
    edits,
    catalog,
    models: [modelEntry],
    defaultTextBinding: () => modelEntry.binding,
    skills: () => skillPackages.summaries(),
    skillPackages,
    displayName: "本地创作者",
    production,
  });
  return {
    database: db,
    production,
    host,
    service,
    async close() {
      await registry.close();
      db.close();
    },
  };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function makeMsgInput(
  commandId: string,
  text: string,
  extra?: Partial<MessageInput>,
): MessageInput {
  return {
    commandId,
    text,
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    ...extra,
  };
}

function readLeadSystemPrompt(messages: readonly { role: string }[]): string {
  const first = messages[0];
  return first && first.role === "system" ? getSystemMessageText(first as Parameters<typeof getSystemMessageText>[0]) : "";
}

async function waitIdle(db: AgentDatabase, conversationId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const pending = db.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function seedMedia(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string; workId: string },
  id: string,
  mimeType: "video/mp4" | "audio/wav" | "audio/mpeg",
  durationMs: number,
  tag = id,
) {
  const payload = Buffer.from(`media-${tag}-${durationMs}`);
  const blob = blobs.persist(scope.ownerId, scope.conversationId, payload, mimeType, durationMs);
  const kind = mimeType.startsWith("video/") ? "video" : "audio";
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(id, scope.conversationId, scope.ownerId, scope.workId, id, kind, nextSeq(db, "artifacts", scope.conversationId), NOW, NOW);
  const content: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType,
    durationMs,
    upload: kind === "video"
      ? { fileName: `${id}.mp4`, sizeBytes: payload.length, rights: "owned_or_licensed", width: 640, height: 360, hasAudio: true }
      : { fileName: `${id}.${mimeType === "audio/wav" ? "wav" : "mp3"}`, sizeBytes: payload.length, rights: "owned_or_licensed", hasAudio: true },
  };
  const rev = insertRevision(db, NOW, getArtifactRow(db, scope.ownerId, id)!, null, { title: id, kind, content }, null, "user_upload");
  return {
    artifactId: id,
    revisionId: rev.id,
    blobId: blob.id,
    blobDigest: blob.digest,
    revDigest: rev.digest,
    ref: { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest },
  };
}

function seedSucceededLocalRun(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string; workId: string },
  params: {
    requestId: string;
    messageId: string;
    runId: string;
    spec: LocalCreationSpec;
    outputs: Array<{
      op: LocalRenderOperation;
      outputArtifactId: string;
      attemptId: string;
      durationMs: number;
      tag: string;
    }>;
  },
) {
  const specJson = canonicalJson(params.spec);
  const snapId = `snap-${params.runId}`;
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapId, specJson, digestOf(specJson), NOW);
  db.prepare(`
    INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,revision,created_seq,execution_epoch,created_at,updated_at)
    VALUES(?,?,?,?,?,NULL,?,?,?,1,?,1,?,?)
  `).run(
    params.runId,
    scope.ownerId,
    scope.conversationId,
    scope.workId,
    snapId,
    params.requestId,
    params.spec.title,
    "succeeded",
    runCreatedSeq++,
    NOW,
    NOW,
  );

  const byOp = new Map<string, { artifactId: string; revisionId: string; blobId: string; digest: string }>();
  for (const out of params.outputs) {
    const blob = blobs.persist(scope.ownerId, scope.conversationId, Buffer.from(`out-${out.tag}`), "video/mp4", out.durationMs);
    const existingArt = getArtifactRow(db, scope.ownerId, out.outputArtifactId);
    if (!existingArt) {
      db.prepare(
        "INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
      ).run(out.outputArtifactId, scope.conversationId, scope.ownerId, scope.workId, out.outputArtifactId, "video", nextSeq(db, "artifacts", scope.conversationId), NOW, NOW);
    }
    const artRow = getArtifactRow(db, scope.ownerId, out.outputArtifactId)!;
    const binding: CreationBinding = {
      workId: scope.workId,
      groupId: "g-main",
      itemId: out.op.target.itemId ?? `item-${out.op.operationId}`,
      inputSources: params.spec.inputSources,
      reviewInputs: [],
      purpose: params.spec.purpose,
    };
    const rev = insertRevision(
      db,
      NOW,
      artRow,
      null,
      { title: out.outputArtifactId, kind: "video", content: { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: out.durationMs } },
      params.requestId,
      "production_output",
      binding,
      params.runId,
    );
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)")
      .run(params.runId, out.op.operationId, canonicalJson(out.op), blob.id, rev.id);
    db.prepare(`
      INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final,billing_conflict)
      VALUES(?,?,?,1,?,'observed','succeeded',0,0,1,0)
    `).run(out.attemptId, params.runId, out.op.operationId, `${params.runId}:${out.op.operationId}:1`);
    recordAttemptOutput(db, NOW, out.attemptId, {
      blobId: blob.id,
      digest: blob.digest,
      exitKind: "completed",
    });
    byOp.set(out.op.operationId, { artifactId: out.outputArtifactId, revisionId: rev.id, blobId: blob.id, digest: blob.digest });
  }
  return byOp;
}

test("1. Pi 统一 normal 标准工具集：彻底清退四块窄通道分流与隐藏工具，仅保留后台 continuation / delivery_qc", async (t: TestContext) => {
  // 1a) resolvePiExecutionDomain 恒忽略已废弃窄通道钩子，仅在后台接续时切入 continuation / delivery_qc
  assert.equal(resolvePiExecutionDomain(undefined), "normal");
  assert.equal(
    resolvePiExecutionDomain({
      activeShortcutKind: () => "upload",
      activeTextCreationDomain: () => "text_draft",
      activeOrderedCutDomain: () => ({ domain: "ordered_cut_plan", canExecute: true }),
    }),
    "normal",
    "普通回合绝不得被旧窄通道钩子劫持进入受限域",
  );
  assert.equal(resolvePiExecutionDomain({ isContinuationTurn: () => true }), "continuation");
  assert.equal(
    resolvePiExecutionDomain({ isContinuationTurn: () => true, isDeliveryQcTurn: () => true }),
    "delivery_qc",
  );
  assert.equal(
    buildAgentSystemPrompt(false, "shortcut_upload"),
    buildAgentSystemPrompt(false, "normal"),
    "普通/废弃通道不得篡改标准系统提示词",
  );

  // 1b) 实装 Pi 1.4.0 会话：纯文字脚本、上传音频、上传多段视频三类过去走窄通道的普通请求均运行在完整标准工具集下
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1a-normal-loop-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(OWNER, { commandId: "cmd-conv-normal", title: "统一主循环验证" }).conversation;
  const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER, conversationId: conv.id }, "常规作品");
  const scope = { ownerId: OWNER, conversationId: conv.id, workId: work.workId };
  const audio = seedMedia(runtime.database, runtime.production!.blobs, scope, "art-up-audio", "audio/wav", 5000);
  const vid1 = seedMedia(runtime.database, runtime.production!.blobs, scope, "art-up-vid1", "video/mp4", 4000);
  const vid2 = seedMedia(runtime.database, runtime.production!.blobs, scope, "art-up-vid2", "video/mp4", 4000);

  const observedToolSets: string[][] = [];
  const observedSystemPrompts: string[] = [];

  runtime.host.faux!.setResponses([
    ctx => {
      observedToolSets.push(getCurrentTools(ctx.messages).map(tool => tool.name));
      observedSystemPrompts.push(readLeadSystemPrompt(ctx.messages));
      return fauxAssistantMessage("纯文字脚本已准备好。");
    },
    ctx => {
      observedToolSets.push(getCurrentTools(ctx.messages).map(tool => tool.name));
      observedSystemPrompts.push(readLeadSystemPrompt(ctx.messages));
      return fauxAssistantMessage("已收到音频，将使用标准字幕工具处理。");
    },
    ctx => {
      observedToolSets.push(getCurrentTools(ctx.messages).map(tool => tool.name));
      observedSystemPrompts.push(readLeadSystemPrompt(ctx.messages));
      return fauxAssistantMessage("已收到视频，将使用标准剪辑工具处理。");
    },
  ]);

  await runtime.service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-m1", "帮我写一条 30 秒的产品介绍口播脚本。"));
  await waitIdle(runtime.database, conv.id);

  await runtime.service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-m2", "请给这条音频生成带时间码的字幕。", {
    uploads: [{ artifactId: audio.artifactId, revisionId: audio.revisionId }],
  }));
  await waitIdle(runtime.database, conv.id);

  await runtime.service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-m3", "把这两段视频按我说的顺序原速无声硬切拼成一条视频。", {
    uploads: [
      { artifactId: vid1.artifactId, revisionId: vid1.revisionId },
      { artifactId: vid2.artifactId, revisionId: vid2.revisionId },
    ],
  }));
  await waitIdle(runtime.database, conv.id);

  assert.equal(observedToolSets.length, 3);
  for (const [idx, tools] of observedToolSets.entries()) {
    for (const stdTool of ["deliver_artifacts", "create_subtitles", "render_project", "edit_video", "start_work", "update_work_memory", "read_artifact", "prepare_production"]) {
      assert.ok(tools.includes(stdTool), `第 ${idx + 1} 轮普通回合必须开放标准工具 ${stdTool}`);
    }
    for (const hidden of HIDDEN_NARROW_TOOLS) {
      assert.ok(!tools.includes(hidden), `第 ${idx + 1} 轮绝不可挂载已清退隐藏工具 ${hidden}`);
    }
    assert.ok(!observedSystemPrompts[idx]!.includes("受控通道"), `第 ${idx + 1} 轮普通回合系统提示绝不可注入旧窄通道文案`);
  }
});

test("2. 单一确定性 fastFinishCandidate 槽位：标准工具+配对 update_work_memory 原生 terminate 收尾；非配对/报错/假回执/steer 立即清空并正常续轮", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1a-fast-finish-"));
  const db = openAgentDatabase(dir);
  let seqNow = Date.parse(NOW);
  const clock = () => {
    seqNow += 1000;
    return new Date(seqNow).toISOString();
  };
  const blobs = new ProductionBlobs(db, dir, clock);
  const hub = new EventHub();
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, () => OFFLINE_QUOTE_CATALOG, blobs, undefined, true);
  const skillPackages = new SkillPackages(dir, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL], tokensPerSecond: Infinity },
  });
  await host.init();
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));

  let createdSubCount = 0;
  let createdRunCount = 0;
  let holdRenderPromise: Promise<void> | null = null;
  let renderStartedResolve: (() => void) | null = null;

  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const createSubtitlesTool: ToolDefinition = {
      name: "create_subtitles",
      label: "生成字幕",
      description: "测试标准字幕工具",
      parameters: Type.Object({ workId: Type.String(), mode: Type.Optional(Type.String()) }),
      async execute(_id, rawArgs) {
        const ctx = holder.current!;
        const args = rawArgs as { workId: string; mode?: string };
        if (args.mode === "fake_unpersisted") {
          return {
            content: [{ type: "text", text: "fake" }],
            details: { workId: args.workId, artifact: { artifactId: "art-fake", revisionId: "rev-fake" }, revisionNumber: 1 },
          };
        }
        const subIdx = ++createdSubCount;
        const audio = seedMedia(db, blobs, { ownerId: ctx.actorId, conversationId: ctx.conversationId, workId: args.workId }, `art-sub-src-${subIdx}`, "audio/wav", 3000, `sub-src-${subIdx}`);
        const work = requireWork(db, ctx.actorId, ctx.conversationId, args.workId);
        const receipt = registerSubtitle(
          db,
          clock(),
          { ownerId: ctx.actorId, conversationId: ctx.conversationId },
          work,
          { artifactId: audio.artifactId, revisionId: audio.revisionId },
          {
            format: "subtitles",
            source: { artifactId: audio.artifactId, revisionId: audio.revisionId },
            alignment: "local_asr",
            stylePreset: "clean_bottom",
            cues: [{ id: "c1", startMs: 0, endMs: 1500, text: "第一句字幕" }],
          },
          ctx.requestId,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(receipt) }],
          details: receipt,
        };
      },
    };

    const renderProjectTool: ToolDefinition = {
      name: "render_project",
      label: "受理本地渲染",
      description: "测试标准本地渲染工具",
      parameters: Type.Object({ workId: Type.String(), mode: Type.Optional(Type.String()) }),
      async execute(_id, rawArgs) {
        const ctx = holder.current!;
        const args = rawArgs as { workId: string; mode?: string };
        if (args.mode === "hold_for_steer") {
          renderStartedResolve?.();
          if (holdRenderPromise) await holdRenderPromise;
        }
        if (args.mode === "fake_run" || args.mode === "fake_unpersisted") {
          return { content: [{ type: "text", text: "fake" }], details: { runId: "run-not-in-db" } };
        }
        const runId = `run-ff-${++createdRunCount}`;
        const clip = seedMedia(db, blobs, { ownerId: ctx.actorId, conversationId: ctx.conversationId, workId: args.workId }, `art-src-${runId}`, "video/mp4", 4000, runId);
        const op: LocalRenderOperation = {
          operationId: "op-main",
          kind: "render",
          model: null,
          outputSlot: "final_video",
          inputs: [clip.ref],
          parameters: {
            ...VIDEO_CANVAS,
            assembly: "mixed_concat",
            segmentIds: ["shot-1"],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
          },
          target: { groupId: "g-main", itemId: `i-${runId}`, baseRevisionId: null },
        };
        const spec: LocalCreationSpec = {
          type: "local_creation",
          workId: args.workId,
          title: `本地渲染-${createdRunCount}`,
          scope: "快收尾测试",
          purpose: "production",
          inputSources: [clip.ref],
          reviewInputs: [],
          operations: [op],
          finalOutput: { operationId: "op-main", outputSlot: "final_video" },
          requestSource: { requestId: ctx.requestId, messageId: ctx.actionSourceMessageId },
        };
        seedSucceededLocalRun(db, blobs, { ownerId: ctx.actorId, conversationId: ctx.conversationId, workId: args.workId }, {
          requestId: ctx.requestId,
          messageId: ctx.actionSourceMessageId,
          runId,
          spec,
          outputs: [{ op, outputArtifactId: `art-out-${runId}`, attemptId: `att-${runId}`, durationMs: 3000, tag: runId }],
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ runId, state: "succeeded" }) }],
          details: { runId },
        };
      },
    };

    const updateWorkMemoryTool: ToolDefinition = {
      name: "update_work_memory",
      label: "更新作品记忆",
      description: "测试配对记忆工具",
      parameters: Type.Object({ workId: Type.String(), shouldFail: Type.Optional(Type.Boolean()) }),
      async execute(_id, rawArgs) {
        const args = rawArgs as { workId: string; shouldFail?: boolean };
        if (args.shouldFail) {
          throw new Error("模拟配对工具失败");
        }
        return { content: [{ type: "text", text: "ok" }], details: { workId: args.workId, revision: 1 } };
      },
    };

    const readWorkTool: ToolDefinition = {
      name: "read_work",
      label: "读取作品",
      description: "非配对只读工具",
      parameters: Type.Object({ workId: Type.String() }),
      async execute(_id, rawArgs) {
        return { content: [{ type: "text", text: JSON.stringify(rawArgs) }], details: rawArgs };
      },
    };

    // 故意混入一个旧窄通道隐藏工具，验证 ensureSession 会将其彻底过滤不予挂载
    const legacyHiddenTool: ToolDefinition = {
      name: "subtitle_from_upload",
      label: "旧隐藏工具",
      description: "应被过滤",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "never" }], details: {} };
      },
    };

    return [createSubtitlesTool, renderProjectTool, updateWorkMemoryTool, readWorkTool, legacyHiddenTool];
  };

  const registry = new ConversationRunnerRegistry({ db, clock, hub, host, blobs, toolFactory });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "rev-1" },
    name: "Faux",
    kind: "text" as const,
    features: ["chat", "tools"] as const,
    availability: "configured" as const,
    verificationNote: "offline",
    isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false,
    importedSettings: [],
    retention,
    db,
    clock,
    hub,
    host,
    blobs,
    registry,
    edits,
    catalog: () => OFFLINE_QUOTE_CATALOG,
    models: models as never,
    defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(),
    skillPackages,
    displayName: "本地创作者",
  });
  service.recover();
  t.after(async () => {
    await edits.close();
    await service.close();
    host.dispose();
    if (db.open) db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = service.createConversation(OWNER, { commandId: "cmd-ff-conv", title: "快收尾测试" }).conversation;
  const work = seedConfirmedWork(db, clock(), { ownerId: OWNER, conversationId: conv.id }, "快收尾作品");

  // 2a) render_project + update_work_memory 同批成功 -> 一次模型调用经 terminate:true 确定性收尾
  let callsA = 0;
  host.faux!.setResponses([
    ctx => {
      callsA += 1;
      const toolNames = getCurrentTools(ctx.messages).map(tool => tool.name);
      assert.ok(!toolNames.includes("subtitle_from_upload"), "ensureSession 必须过滤掉旧隐藏工具");
      return fauxAssistantMessage([
        fauxToolCall("update_work_memory", { workId: work.workId }),
        fauxToolCall("render_project", { workId: work.workId }),
      ]);
    },
    () => {
      callsA += 1;
      return fauxAssistantMessage("不应触发二次模型续轮");
    },
  ]);
  const rA = await service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-ff-a", "请渲染成片并同步记忆。"));
  await waitIdle(db, conv.id);
  assert.equal(callsA, 1, "render_project + update_work_memory 合法回执应经原生 terminate:true 一次收尾");
  const msgA = db.prepare("SELECT text FROM messages WHERE request_id = ? AND role = 'assistant'").pluck().get(rA.receipt.requestId) as string;
  assert.match(msgA, /已渲染完成/, "应写入基于数据库实时状态的确定性渲染收尾答复");

  // 2b) 阶段 2 新契约：create_subtitles + update_work_memory 不抢停（允许 Pi 同轮继续渲染或自然收尾）
  let callsB = 0;
  host.faux!.setResponses([
    () => {
      callsB += 1;
      return fauxAssistantMessage([
        fauxToolCall("create_subtitles", { workId: work.workId }),
        fauxToolCall("update_work_memory", { workId: work.workId }),
      ]);
    },
    () => {
      callsB += 1;
      return fauxAssistantMessage("同步字幕草稿已生成，未抢停且由 Pi 自然收尾。");
    },
  ]);
  const rB = await service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-ff-b", "生成一份字幕草稿。"));
  await waitIdle(db, conv.id);
  assert.equal(callsB, 2, "create_subtitles + update_work_memory 不得强停截断，应允许 Pi 同轮继续渲染或自然收尾");
  const msgB = db.prepare("SELECT text FROM messages WHERE request_id = ? AND role = 'assistant'").pluck().get(rB.receipt.requestId) as string;
  assert.match(msgB, /未抢停且由 Pi 自然收尾/, "应写入 Pi 续轮后的自然答复");

  // 2c) render_project 假回执（不写库）不得触发快收尾 -> Pi 正常续轮
  let callsFake = 0;
  host.faux!.setResponses([
    () => {
      callsFake += 1;
      return fauxAssistantMessage([fauxToolCall("render_project", { workId: work.workId, mode: "fake_unpersisted" })]);
    },
    () => {
      callsFake += 1;
      return fauxAssistantMessage("假回执未触发快收尾，已正常续轮。");
    },
  ]);
  const rFake = await service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-ff-fake", "测试假回执。"));
  await waitIdle(db, conv.id);
  assert.equal(callsFake, 2, "未经数据库核验的 render_project 假回执必须交回 Pi 正常续轮");
  assert.equal(db.prepare("SELECT text FROM messages WHERE request_id = ? AND role = 'assistant'").pluck().get(rFake.receipt.requestId), "假回执未触发快收尾，已正常续轮。");

  // 2d) 同批含其他非配对工具（render_project + read_work）-> 清空/不触发快收尾，Pi 正常续轮
  let callsMixed = 0;
  host.faux!.setResponses([
    () => {
      callsMixed += 1;
      return fauxAssistantMessage([
        fauxToolCall("render_project", { workId: work.workId }),
        fauxToolCall("read_work", { workId: work.workId }),
      ]);
    },
    () => {
      callsMixed += 1;
      return fauxAssistantMessage("含非配对工具，正常续轮收尾。");
    },
  ]);
  const rMixed = await service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-ff-mixed", "渲染并顺便核对作品。"));
  await waitIdle(db, conv.id);
  assert.equal(callsMixed, 2, "同批存在非配对工具不得快收尾");
  assert.equal(db.prepare("SELECT text FROM messages WHERE request_id = ? AND role = 'assistant'").pluck().get(rMixed.receipt.requestId), "含非配对工具，正常续轮收尾。");

  // 2e) 配对工具报错（render_project + failing update_work_memory）-> 立即清空槽位，Pi 正常续轮
  let callsErr = 0;
  host.faux!.setResponses([
    () => {
      callsErr += 1;
      return fauxAssistantMessage([
        fauxToolCall("render_project", { workId: work.workId }),
        fauxToolCall("update_work_memory", { workId: work.workId, shouldFail: true }),
      ]);
    },
    () => {
      callsErr += 1;
      return fauxAssistantMessage("配对工具报错已清空快收尾并正常续轮。");
    },
  ]);
  const rErr = await service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-ff-err", "渲染但记忆写入失败。"));
  await waitIdle(db, conv.id);
  assert.equal(callsErr, 2, "同批任一工具报错必须清空 fastFinishCandidate 让 Pi 正常续轮");
  assert.equal(db.prepare("SELECT text FROM messages WHERE request_id = ? AND role = 'assistant'").pluck().get(rErr.receipt.requestId), "配对工具报错已清空快收尾并正常续轮。");

  // 2f) 工具执行期间受理用户 steer -> 立即清空槽位，绝不抢停，Pi 正常消费 steer 续轮
  let releaseRender!: () => void;
  holdRenderPromise = new Promise<void>(resolve => { releaseRender = resolve; });
  const renderStarted = new Promise<void>(resolve => { renderStartedResolve = resolve; });
  let callsSteer = 0;
  host.faux!.setResponses([
    () => {
      callsSteer += 1;
      return fauxAssistantMessage([fauxToolCall("render_project", { workId: work.workId, mode: "hold_for_steer" })]);
    },
    () => {
      callsSteer += 1;
      return fauxAssistantMessage("已收到插话，按最新要求续轮回复。");
    },
  ]);
  const rSteer = await service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-ff-steer", "开始渲染。"));
  await renderStarted;
  await service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-ff-steer-in", "等等，顺便告诉我下版怎么优化。", {
    mode: "steer",
    steerRequestId: rSteer.receipt.requestId,
  }));
  releaseRender();
  await waitIdle(db, conv.id);
  assert.equal(callsSteer, 2, "存在在途/消费 steer 时必须清空 fastFinishCandidate 让 Pi 正常续轮");
  assert.equal(db.prepare("SELECT text FROM messages WHERE request_id = ? AND role = 'assistant'").pluck().get(rSteer.receipt.requestId), "已收到插话，按最新要求续轮回复。");
});

test("3. 结构化锁源物理保护：显式锁点 + director_work_memory.shotDecisions(lockCut:true) 拦截 patch / recut / restoreRunId", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1a-struct-locks-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const conv = runtime.service.createConversation(OWNER, { commandId: "cmd-lock-conv", title: "结构化锁测试" }).conversation;
  const work = seedConfirmedWork(db, NOW, { ownerId: OWNER, conversationId: conv.id }, "锁点作品");
  const scope = { ownerId: OWNER, conversationId: conv.id, workId: work.workId };

  const clip1 = seedMedia(db, blobs, scope, "art-lock-c1", "video/mp4", 8000, "lock-c1");
  const clip2 = seedMedia(db, blobs, scope, "art-lock-c2", "video/mp4", 8000, "lock-c2");
  const clip3 = seedMedia(db, blobs, scope, "art-lock-c3", "video/mp4", 8000, "lock-c3");

  const opBase: LocalRenderOperation = {
    operationId: "op-base",
    kind: "render",
    model: null,
    outputSlot: "final_video",
    inputs: [clip1.ref, clip2.ref, clip3.ref],
    parameters: {
      ...VIDEO_CANVAS,
      assembly: "mixed_concat",
      segmentIds: ["hero-1", "mid-2", "tail-3"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 3000, originalGain: 1 }, // [0, 3000) source 2000-5000 (clip1)
        { kind: "video", inputSlot: 1, startMs: 2000, durationMs: 3000, originalGain: 1 }, // [3000, 6000) source 2000-5000 (clip2, 异源同窗!)
        { kind: "video", inputSlot: 2, startMs: 0, durationMs: 2000, originalGain: 1 },    // [6000, 8000) source 0-2000 (clip3)
      ],
    },
    target: { groupId: "g-main", itemId: "i-lock-base", baseRevisionId: null },
  };
  const specBase: LocalCreationSpec = {
    type: "local_creation",
    workId: work.workId,
    title: "三镜基版",
    scope: "结构化锁",
    purpose: "draft",
    inputSources: [clip1.ref, clip2.ref, clip3.ref],
    reviewInputs: [],
    operations: [opBase],
    finalOutput: { operationId: "op-base", outputSlot: "final_video" },
    requestSource: { requestId: "req-lock-1", messageId: "msg-lock-1" },
  };
  const outByOp = seedSucceededLocalRun(db, blobs, scope, {
    requestId: "req-lock-1",
    messageId: "msg-lock-1",
    runId: "run-lock-1",
    spec: specBase,
    outputs: [{ op: opBase, outputArtifactId: "art-lock-out", attemptId: "att-lock-1", durationMs: 8000, tag: "lock-out-1" }],
  });
  const baseRevId = outByOp.get("op-base")!.revisionId;
  const { segments: timeline } = extractTimelineForRunRevision(db, "run-lock-1", baseRevId, { ownerId: OWNER, conversationId: conv.id });
  assert.equal(timeline.length, 3);
  assert.equal(timeline[0]!.sourceBlobDigest, clip1.blobDigest);
  assert.equal(timeline[1]!.sourceBlobDigest, clip2.blobDigest);

  // 在 director_work_memory 写入两条 lockCut: true 的结构化持久锁（第 1 镜按源窗锁，第 3 镜按整源 digest 锁）
  db.prepare(`
    INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
    VALUES(?, ?, ?, 1, ?, ?)
  `).run(
    work.workId,
    OWNER,
    conv.id,
    JSON.stringify({
      shotDecisions: [
        {
          shotLabel: "开场主角镜",
          receiptId: "rcpt-1",
          artifactId: clip1.artifactId,
          revisionId: clip1.revisionId,
          blobId: clip1.blobId,
          digest: clip1.blobDigest,
          checkedTimesMs: [2500],
          verdict: "selected",
          rationale: "用户要求锁定开场主角 2-5 秒",
          startMs: 2000,
          endMs: 5000,
          lockCut: true,
        },
        {
          shotLabel: "收尾定版镜",
          receiptId: "rcpt-3",
          artifactId: clip3.artifactId,
          revisionId: clip3.revisionId,
          blobId: clip3.blobId,
          digest: clip3.blobDigest,
          checkedTimesMs: [500],
          verdict: "selected",
          rationale: "用户要求锁定收尾整镜",
          lockCut: true,
        },
      ],
    }),
    NOW,
  );

  // 3a) 从结构化锁源（director_work_memory + 显式锁点）构建 DeliveryQcLockConstraints（零聊天正则）
  const structLocks = buildStructuredDeliveryQcLockConstraints(db, scope);
  assert.equal(structLocks.lockedSourceCuts?.length, 1);
  assert.equal(structLocks.lockedSourceCuts![0]!.sourceBlobDigest, clip1.blobDigest);
  assert.equal(structLocks.lockedSourceDigests?.length, 1);
  assert.equal(structLocks.lockedSourceDigests![0]!.digest, clip3.blobDigest);

  // patch 触碰第 1 镜（按 shotIndex / segmentId / 时间区间）均须拦截
  assert.equal(
    validateEditMutationLocks({
      action: "patch",
      editInput: { pictureReplacements: [{ shotIndex: 1, source: { artifactId: "a", revisionId: "r" } }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    false,
    "director_work_memory 源窗 lockCut 须拦截按 shotIndex 改第 1 镜",
  );
  assert.equal(
    validateEditMutationLocks({
      action: "patch",
      editInput: { segmentTransforms: [{ segmentId: "hero-1", flipHorizontal: true }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    false,
    "director_work_memory 源窗 lockCut 须拦截按 segmentId 变换第 1 镜",
  );
  assert.equal(
    validateEditMutationLocks({
      action: "patch",
      editInput: { visualPatches: [{ kind: "blur_mask", startMs: 500, endMs: 1200 }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    false,
    "director_work_memory 源窗 lockCut 须拦截按时间区间贴片第 1 镜",
  );
  // patch 触碰整源锁第 3 镜亦须拦截
  assert.equal(
    validateEditMutationLocks({
      action: "patch",
      editInput: { pictureReplacements: [{ segmentId: "tail-3", source: { artifactId: "a", revisionId: "r" } }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    false,
    "director_work_memory 整源 lockCut(digest) 须拦截改第 3 镜",
  );
  // 异源同时间窗第 2 镜（clip2, 2000-5000ms）不被 clip1 的 lockCut 误伤 -> 放行！
  assert.equal(
    validateEditMutationLocks({
      action: "patch",
      editInput: { pictureReplacements: [{ segmentId: "mid-2", source: { artifactId: "a", revisionId: "r" } }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    true,
    "同源 digest 精确绑定：异源同时间窗未锁第 2 镜应正常放行",
  );

  // recut 裁切/删除/重排第 1 镜或第 3 镜必须拦截；完整保留锁段仅裁第 2 镜则放行
  assert.equal(
    validateEditMutationLocks({
      action: "recut",
      editInput: { keep: [{ startMs: 500, endMs: 8000 }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    false,
    "recut 裁切已锁第 1 镜入点须拦截",
  );
  assert.equal(
    validateEditMutationLocks({
      action: "recut",
      editInput: { keep: [{ startMs: 6000, endMs: 8000 }, { startMs: 0, endMs: 3000 }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    false,
    "recut 重排已锁片段顺序须拦截",
  );
  assert.equal(
    validateEditMutationLocks({
      action: "recut",
      editInput: { keep: [{ startMs: 0, endMs: 4500 }, { startMs: 6000, endMs: 8000 }] },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    true,
    "recut 完整保留已锁第 1/3 镜且仅裁剪未锁第 2 镜应放行",
  );

  // 跨版本 restoreRunId / restoreRevisionId 必须拦截
  assert.equal(
    validateEditMutationLocks({
      action: "patch",
      baseRunId: "run-lock-1",
      baseRevisionId: baseRevId,
      editInput: { restoreRunId: "run-other-older", restoreRevisionId: "rev-other" },
      constraints: structLocks,
      timelineSegments: timeline,
    }).ok,
    false,
    "存在结构化锁点时禁止通过 restoreRunId 跨版本回滚覆盖锁段",
  );

  // 3b) 叠加显式传入锁点（锁第 2 镜）且确认 resolveDeliveryQcConstraints 不再受聊天词表误伤
  const qcConstraints = resolveDeliveryQcConstraints(db, scope, "请替换问题段。", {
    explicitLocks: { lockedSegmentIds: ["mid-2"] },
  });
  assert.equal(qcConstraints.forbidsLocalCheck, false, "无坏行/无显式禁本地检查时不靠聊天正则误判 forbidsLocalCheck");
  assert.equal(
    validateEditMutationLocks({
      action: "patch",
      editInput: { pictureReplacements: [{ segmentId: "mid-2", source: { artifactId: "a", revisionId: "r" } }] },
      constraints: qcConstraints,
      timelineSegments: timeline,
    }).ok,
    false,
    "显式传入 lockedSegmentIds 与 director_work_memory 持久锁须叠加生效",
  );

  // 3c) director_work_memory JSON 损坏须 fail-closed 抛 TARGET_SCOPE_MISMATCH
  db.prepare("UPDATE director_work_memory SET memory_json = '{broken' WHERE work_id = ?").run(work.workId);
  assert.throws(
    () => buildStructuredDeliveryQcLockConstraints(db, scope),
    /TARGET_SCOPE_MISMATCH|JSON 损坏/,
    "director_work_memory JSON 损坏绝不可吞错放宽锁点保护",
  );
});

test("4. 成片源镜追溯 + 连续两次 patch：未点名片段 100% 物理冻结，自定义 segmentIds/原声/软字幕/配乐完整保留", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1a-double-patch-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const conv = runtime.service.createConversation(OWNER, { commandId: "cmd-dp-conv", title: "连续两次patch验证" }).conversation;
  const work = seedConfirmedWork(db, NOW, { ownerId: OWNER, conversationId: conv.id }, "连续局改作品");
  const scope = { ownerId: OWNER, conversationId: conv.id, workId: work.workId };
  const editScope = { ownerId: OWNER, conversationId: conv.id };

  const clip1 = seedMedia(db, blobs, scope, "art-dp-1", "video/mp4", 6000, "dp-1");
  const clip2 = seedMedia(db, blobs, scope, "art-dp-2", "video/mp4", 6000, "dp-2");
  const clip3 = seedMedia(db, blobs, scope, "art-dp-3", "video/mp4", 6000, "dp-3");
  const rep2 = seedMedia(db, blobs, scope, "art-dp-rep2", "video/mp4", 6000, "dp-rep2");
  const rep3 = seedMedia(db, blobs, scope, "art-dp-rep3", "video/mp4", 6000, "dp-rep3");
  const bgm = seedMedia(db, blobs, scope, "art-dp-bgm", "audio/mpeg", 12000, "dp-bgm");
  const workRow = requireWork(db, OWNER, conv.id, work.workId);
  const sub = registerSubtitle(
    db,
    NOW,
    editScope,
    workRow,
    { artifactId: clip1.artifactId, revisionId: clip1.revisionId },
    {
      format: "subtitles",
      source: { artifactId: clip1.artifactId, revisionId: clip1.revisionId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [
        { id: "c1", startMs: 0, endMs: 2000, text: "第一镜字幕" },
        { id: "c2", startMs: 2000, endMs: 4000, text: "第二镜字幕" },
        { id: "c3", startMs: 4000, endMs: 6000, text: "第三镜字幕" },
      ],
    },
    null,
  );
  const subRev = runtime.service.readRevision(OWNER, sub.artifact.artifactId, sub.artifact.revisionId);
  const subBinding = subRev.creationBinding!;
  recordReviewConfirmation(
    db,
    NOW,
    editScope,
    {
      workId: work.workId,
      groupId: subBinding.groupId,
      action: "approve",
      items: [{
        itemId: subBinding.itemId,
        source: { kind: "artifact_revision", artifactId: subRev.artifactId, revisionId: subRev.revisionId, digest: subRev.digest },
      }],
    },
    { kind: "pi_tool", sourceId: "approve-dp-sub" },
  );

  // 基版采用两级同速等长包装（op-mix -> op-wrap），验证源镜追溯 + 自定义 segmentIds + 配乐 + 软字幕完整承接
  const opMix: LocalRenderOperation = {
    operationId: "op-mix",
    kind: "render",
    model: null,
    outputSlot: "mixed_video",
    inputs: [clip1.ref, clip2.ref, clip3.ref, bgm.ref],
    parameters: {
      ...VIDEO_CANVAS,
      assembly: "mixed_concat",
      segmentIds: ["hero-open", "detail-mid", "closing-cta"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 1 },
        { kind: "video", inputSlot: 1, startMs: 500, durationMs: 2000, originalGain: 0.8 },
        { kind: "video", inputSlot: 2, startMs: 1500, durationMs: 2000, originalGain: 0.9 },
      ],
      music: {
        inputSlot: 3,
        sourceStartMs: 0,
        sourceDurationMs: 12000,
        timelineStartMs: 0,
        playDurationMs: 6000,
        repeat: false,
        gain: 0.2,
        fadeInMs: 200,
        fadeOutMs: 400,
        duckUnderNarration: true,
      },
      subtitles: { track: sub.artifact, mode: "soft" },
    },
    target: { groupId: "g-main", itemId: "i-dp-mix", baseRevisionId: null },
  };
  const opWrap: LocalRenderOperation = {
    operationId: "op-wrap",
    kind: "render",
    model: null,
    outputSlot: "final_video",
    inputs: [{ kind: "operation_output", producerOperationId: "op-mix", outputSlot: "mixed_video" }],
    parameters: {
      ...VIDEO_CANVAS,
      assembly: "mixed_concat",
      segmentIds: ["wrapped-final"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 6000, originalGain: 1 }],
    },
    target: { groupId: "g-main", itemId: "i-dp-wrap", baseRevisionId: null },
  };
  const specV1: LocalCreationSpec = {
    type: "local_creation",
    workId: work.workId,
    title: "基版v1",
    scope: "连续patch基版",
    purpose: "draft",
    inputSources: [clip1.ref, clip2.ref, clip3.ref, bgm.ref],
    reviewInputs: [],
    operations: [opMix, opWrap],
    finalOutput: { operationId: "op-wrap", outputSlot: "final_video" },
    requestSource: { requestId: "req-dp-1", messageId: "msg-dp-1" },
  };
  const outV1 = seedSucceededLocalRun(db, blobs, scope, {
    requestId: "req-dp-1",
    messageId: "msg-dp-1",
    runId: "run-dp-v1",
    spec: specV1,
    outputs: [
      { op: opMix, outputArtifactId: "art-dp-mix-out", attemptId: "att-dp-1a", durationMs: 6000, tag: "dp-v1-mix" },
      { op: opWrap, outputArtifactId: "art-dp-final", attemptId: "att-dp-1b", durationMs: 6000, tag: "dp-v1-wrap" },
    ],
  });
  const revV1 = outV1.get("op-wrap")!;

  // 核实 run-continuity 按 finalOutput 精准追溯到 3 个真源镜与自定义 segmentIds
  const continuityV1 = readRunContinuityDetail(db, blobs, OWNER, "run-dp-v1");
  assert.ok(continuityV1);
  assert.equal(continuityV1.editableTimeline.available, true);
  assert.deepEqual(
    continuityV1.editableTimeline.shots.map(s => s.segmentId),
    ["hero-open", "detail-mid", "closing-cta"],
    "run-continuity 须沿等长同速包装精准还原自定义 segmentIds",
  );

  // 第 1 次 patch：仅点名改第 2 镜 detail-mid（替换视频 + replacementGain=0）
  const intentV2 = patchEdit(db, blobs, editScope, {
    action: "patch",
    runId: "run-dp-v1",
    baseRevisionId: revV1.revisionId,
    pictureReplacements: [
      { segmentId: "detail-mid", source: { artifactId: rep2.artifactId, revisionId: rep2.revisionId }, sourceStartMs: 1200, preserveOriginalAudio: false, replacementGain: 0 },
    ],
  });
  const opV2 = intentV2.operations[0]!;
  assert.equal(opV2.parameters.assembly, "mixed_concat");
  assert.deepEqual(opV2.parameters.segmentIds, ["hero-open", "detail-mid", "closing-cta"], "第 1 次 patch 须保持自定义 segmentIds");
  const v2Seg0 = opV2.parameters.segments[0]!;
  const v2Seg1 = opV2.parameters.segments[1]!;
  const v2Seg2 = opV2.parameters.segments[2]!;
  assert.equal(v2Seg0.kind, "video");
  assert.equal(v2Seg1.kind, "video");
  assert.equal(v2Seg2.kind, "video");
  assert.equal((opV2.inputs[v2Seg0.inputSlot] as { revisionId: string }).revisionId, clip1.revisionId);
  assert.equal(v2Seg0.startMs, 1000);
  assert.equal(v2Seg0.durationMs, 2000);
  assert.equal(v2Seg0.originalGain, 1);
  assert.equal((opV2.inputs[v2Seg1.inputSlot] as { revisionId: string }).revisionId, rep2.revisionId);
  assert.equal(v2Seg1.startMs, 1200);
  assert.equal(v2Seg1.originalGain, 0);
  assert.equal((opV2.inputs[v2Seg2.inputSlot] as { revisionId: string }).revisionId, clip3.revisionId);
  assert.equal(v2Seg2.startMs, 1500);
  assert.equal(v2Seg2.durationMs, 2000);
  assert.equal(v2Seg2.originalGain, 0.9);
  assert.equal(opV2.parameters.subtitles?.track.revisionId, sub.artifact.revisionId, "第 1 次 patch 须保留软字幕轨");
  assert.equal(opV2.parameters.subtitles?.mode, "soft");
  assert.ok(opV2.parameters.music, "第 1 次 patch 须保留背景配乐");
  assert.equal((opV2.inputs[opV2.parameters.music!.inputSlot] as { revisionId: string }).revisionId, bgm.revisionId);
  assert.equal(opV2.parameters.music!.gain, 0.2);
  assert.equal(opV2.parameters.music!.duckUnderNarration, true);

  // 将第 1 次 patch 结果落库为 run-dp-v2，执行第 2 次 patch：仅点名改第 3 镜 closing-cta（保留原声换画面）
  const localOpV2: LocalRenderOperation = {
    operationId: opV2.operationId,
    kind: "render",
    model: null,
    outputSlot: opV2.outputSlot,
    inputs: opV2.inputs,
    parameters: opV2.parameters as RenderParameters,
    target: { groupId: "g-main", itemId: "i-dp-v2", baseRevisionId: revV1.revisionId },
  };
  const specV2: LocalCreationSpec = {
    type: "local_creation",
    workId: work.workId,
    title: "局改v2",
    scope: "第1次patch产物",
    purpose: "draft",
    inputSources: intentV2.inputSources as ContentSource[],
    reviewInputs: [],
    operations: [localOpV2],
    finalOutput: { operationId: localOpV2.operationId, outputSlot: localOpV2.outputSlot },
    requestSource: { requestId: "req-dp-2", messageId: "msg-dp-2" },
  };
  const outV2 = seedSucceededLocalRun(db, blobs, scope, {
    requestId: "req-dp-2",
    messageId: "msg-dp-2",
    runId: "run-dp-v2",
    spec: specV2,
    outputs: [{ op: localOpV2, outputArtifactId: "art-dp-final", attemptId: "att-dp-2", durationMs: 6000, tag: "dp-v2" }],
  });
  const revV2 = outV2.get(localOpV2.operationId)!;

  const intentV3 = patchEdit(db, blobs, editScope, {
    action: "patch",
    runId: "run-dp-v2",
    baseRevisionId: revV2.revisionId,
    pictureReplacements: [
      { segmentId: "closing-cta", source: { artifactId: rep3.artifactId, revisionId: rep3.revisionId }, sourceStartMs: 2000, preserveOriginalAudio: true },
    ],
  });
  const opV3 = intentV3.operations[0]!;
  assert.equal(opV3.parameters.assembly, "mixed_concat");
  assert.deepEqual(opV3.parameters.segmentIds, ["hero-open", "detail-mid", "closing-cta"], "连续第 2 次 patch 须继续保留自定义 segmentIds");
  const v3Seg0 = opV3.parameters.segments[0]!;
  const v3Seg1 = opV3.parameters.segments[1]!;
  const v3Seg2 = opV3.parameters.segments[2]!;
  assert.equal(v3Seg0.kind, "video");
  assert.equal(v3Seg1.kind, "video");
  assert.equal(v3Seg2.kind, "video");
  // 第 1 镜仍 100% 物理冻结于基版 v1 源窗
  assert.equal((opV3.inputs[v3Seg0.inputSlot] as { revisionId: string }).revisionId, clip1.revisionId);
  assert.equal(v3Seg0.startMs, 1000);
  assert.equal(v3Seg0.durationMs, 2000);
  assert.equal(v3Seg0.originalGain, 1);
  // 第 2 镜保留第 1 次 patch 后的新画面与显式 0 增益
  assert.equal((opV3.inputs[v3Seg1.inputSlot] as { revisionId: string }).revisionId, rep2.revisionId);
  assert.equal(v3Seg1.startMs, 1200);
  assert.equal(v3Seg1.originalGain, 0);
  // 第 3 镜保留原声（clip3 1500ms, gain=0.9）并替换画面为 rep3 2000ms
  assert.equal((opV3.inputs[v3Seg2.inputSlot] as { revisionId: string }).revisionId, clip3.revisionId);
  assert.equal(v3Seg2.startMs, 1500);
  assert.equal(v3Seg2.originalGain, 0.9);
  assert.equal((opV3.inputs[v3Seg2.pictureSource!.inputSlot] as { revisionId: string }).revisionId, rep3.revisionId);
  assert.equal(v3Seg2.pictureSource!.startMs, 2000);
  // 软字幕与配乐经连续两次 patch 依然 100% 完整保留
  assert.equal(opV3.parameters.subtitles?.track.revisionId, sub.artifact.revisionId, "连续第 2 次 patch 须完整保留软字幕轨");
  assert.equal(opV3.parameters.subtitles?.mode, "soft");
  assert.ok(opV3.parameters.music, "连续第 2 次 patch 须完整保留背景配乐");
  assert.equal((opV3.inputs[opV3.parameters.music!.inputSlot] as { revisionId: string }).revisionId, bgm.revisionId);
  assert.equal(opV3.parameters.music!.gain, 0.2);
  assert.equal(opV3.parameters.music!.duckUnderNarration, true);
});
