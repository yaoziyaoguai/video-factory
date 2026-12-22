import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type Context, type Message } from "@earendil-works/pi-ai";
import { AgentService } from "../src/server/agent/agent-service.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { recordVisualReadReceipt } from "../src/server/agent/director/shot-selection.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ConversationRunnerRegistry } from "../src/server/agent/executor.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  mixedRenderCatalogEntry,
  narratedRenderCatalogEntry,
  renderCatalogEntry,
  timedNarratedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools, type ActiveRequestContext } from "../src/server/agent/pi-tools.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { newAgentId } from "../src/server/agent/util.js";
import type {
  MediaContent,
  MessageInput,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const OWNER = "local-owner";
const NOW = "2026-12-23T01:40:00.000Z";
const FAUX_PROVIDER = "fixture-text";
const FAUX_TEXT_MODEL = "faux-text";
const defaultSkillsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../skills");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const LOCAL_CATALOG = () => ({
  "render:ordered_concat": renderCatalogEntry(true),
  "render:narrated_concat": narratedRenderCatalogEntry(),
  "render:timed_narrated_concat": timedNarratedRenderCatalogEntry(),
  "render:mixed_concat": mixedRenderCatalogEntry(),
});

// 真实最小合法 1x1 PNG 图像，供上传与历史上下文图像投影测试使用。
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function makeColorVideoBuffer(dir: string, name: string, color: string, durationSec: number, freqHz = 440): Promise<Buffer> {
  const file = path.join(dir, `${name}.mp4`);
  await runExec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    "-c:a", "aac", "-b:a", "96k",
    file,
  ]);
  return readFile(file);
}

async function makeToneAudioBuffer(dir: string, name: string, durationSec: number, freqHz = 330): Promise<Buffer> {
  const file = path.join(dir, `${name}.wav`);
  await runExec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
    "-c:a", "pcm_s16le",
    file,
  ]);
  return readFile(file);
}

async function sampleRgbAt(file: string, seconds: number): Promise<[number, number, number]> {
  const { stdout } = await runExec(
    "ffmpeg",
    ["-v", "error", "-ss", seconds.toFixed(3), "-i", file, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { encoding: "buffer" },
  );
  assert.equal(stdout.length, 3, `在 ${seconds}s 未抽到像素`);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

function makeMsgInput(commandId: string, text: string, extra?: Partial<MessageInput>): MessageInput {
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

function countImageBlocksInMessages(messages: readonly Message[]): number {
  let count = 0;
  for (const msg of messages) {
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") {
        count += 1;
      }
    }
  }
  return count;
}

function collectAllTextInMessages(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const content = (msg as { content?: unknown }).content;
    if (typeof content === "string") {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && (block as { type?: unknown; text?: unknown }).type === "text") {
          parts.push(String((block as { text?: unknown }).text ?? ""));
        }
      }
    }
  }
  return parts.join("\n");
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

async function createP1bRuntime(
  dir: string,
  options?: { judgeSpy?: () => void },
) {
  const db = openAgentDatabase(dir);
  const clock = () => NOW;
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, dir, clock);
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, LOCAL_CATALOG, blobs, undefined, true);
  const port = new LocalRenderPort(db, blobs, clock, { workRoot: path.join(dir, "media-work") });
  const worker = new ProductionWorker(db, clock, hub, blobs, port);
  const skillPackages = new SkillPackages(dir, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  const judgeFn = async (...args: Parameters<PiRuntimeHost["judgeEdit"]>) => {
    options?.judgeSpy?.();
    return host.judgeEdit(...args);
  };
  const edits = new EditService(db, clock, hub, production, undefined, judgeFn);
  const businessTools = new BusinessTools(
    db,
    clock,
    LOCAL_CATALOG,
    undefined,
    blobs,
    { workRoot: path.join(dir, "material-work"), cacheRoot: null },
    production,
    undefined,
    false,
    undefined,
    edits,
  );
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
      configurationRevisionId: "s25-p1b",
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
    catalog: LOCAL_CATALOG,
    models: [modelEntry],
    defaultTextBinding: () => modelEntry.binding,
    skills: () => skillPackages.summaries(),
    skillPackages,
    displayName: "本地创作者",
    production,
  });

  return {
    db,
    blobs,
    production,
    worker,
    host,
    edits,
    businessTools,
    registry,
    service,
    async close() {
      await edits.close();
      await registry.close();
      db.close();
    },
  };
}

function seedMediaArtifact(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string; workId: string | null },
  params: {
    id: string;
    title: string;
    mimeType: "video/mp4" | "image/png" | "audio/wav";
    payload: Buffer;
    durationMs: number | null;
    originKind?: "user_upload" | "library_import" | "tool_auxiliary";
  },
) {
  const blob = blobs.persist(scope.ownerId, scope.conversationId, params.payload, params.mimeType, params.durationMs);
  const kind = params.mimeType.startsWith("video/")
    ? "video"
    : params.mimeType.startsWith("image/")
      ? "image"
      : "audio";
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(
    params.id,
    scope.conversationId,
    scope.ownerId,
    scope.workId,
    params.title,
    kind,
    nextSeq(db, "artifacts", scope.conversationId),
    NOW,
    NOW,
  );
  const content: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType: params.mimeType,
    durationMs: params.durationMs,
    upload: {
      fileName: params.title,
      sizeBytes: params.payload.length,
      rights: "owned_or_licensed",
      ...(kind === "video" ? { width: 640, height: 360, hasAudio: true } : {}),
      ...(kind === "image" ? { width: 1, height: 1 } : {}),
      ...(kind === "audio" ? { hasAudio: true } : {}),
    },
  };
  const rev = insertRevision(
    db,
    NOW,
    getArtifactRow(db, scope.ownerId, params.id)!,
    null,
    { title: params.title, kind, content },
    null,
    params.originKind ?? "user_upload",
  );
  return {
    artifactId: params.id,
    revisionId: rev.id,
    blobId: blob.id,
    blobDigest: blob.digest,
    revDigest: rev.digest,
    ref: { kind: "artifact_revision" as const, artifactId: params.id, revisionId: rev.id, digest: rev.digest },
  };
}

function seedRunningRequest(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  params: {
    text: string;
    mediaOutboundPolicy?: "allow_bound_model" | "local_only";
    uploadsJson?: string | null;
    librarySelectionsJson?: string | null;
    referencesJson?: string | null;
  },
): { requestId: string; messageId: string; context: RequestContext } {
  const requestId = newAgentId("req");
  const messageId = newAgentId("msg");
  const policy = params.mediaOutboundPolicy ?? "allow_bound_model";
  const nextQueueSeq = Number(
    db.prepare("SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM requests WHERE conversation_id = ?")
      .pluck().get(scope.conversationId) ?? 1,
  );
  db.prepare(`
    INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,message_id,state,execution_epoch,media_outbound_policy,created_at,updated_at)
    VALUES(?,?,?,?,?,'new',?,?,'running',1,?,?,?)
  `).run(
    requestId,
    scope.conversationId,
    scope.ownerId,
    newAgentId("cmd"),
    params.text,
    nextQueueSeq,
    messageId,
    policy,
    NOW,
    NOW,
  );
  db.prepare(`
    INSERT INTO messages(id,conversation_id,owner_id,role,kind,text,state,request_id,created_seq,created_at,updated_at,uploads_json,library_selections_json,references_json)
    VALUES(?,?,?,'user','chat',?,'completed',?,?,?,?,?,?,?)
  `).run(
    messageId,
    scope.conversationId,
    scope.ownerId,
    params.text,
    requestId,
    nextSeq(db, "messages", scope.conversationId),
    NOW,
    NOW,
    params.uploadsJson ?? null,
    params.librarySelectionsJson ?? null,
    params.referencesJson ?? '{"artifacts":[],"proposals":[],"runs":[]}',
  );
  const context = {
    actorId: scope.ownerId,
    conversationId: scope.conversationId,
    requestId,
    executionEpoch: 1,
    target: null,
    toolCallId: newAgentId("tc"),
    actionSourceMessageId: messageId,
  } as unknown as RequestContext;
  return { requestId, messageId, context };
}

test("1. local_only 隐私零漏发闭环：当轮上传图片 + 历史图片投影 + read_artifact(视频/图片/字幕) + EditService.judgeEdit 全部零图外发", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1b-local-only-"));
  let judgeCalls = 0;
  const rt = await createP1bRuntime(dir, { judgeSpy: () => { judgeCalls += 1; } });
  t.after(async () => {
    await rt.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = rt.service.createConversation(OWNER, { commandId: "cmd-conv-local", title: "仅本地隐私模式测试" }).conversation;
  const work = seedConfirmedWork(rt.db, NOW, { ownerId: OWNER, conversationId: conv.id }, "隐私测试作品");
  const videoBuf = await makeColorVideoBuffer(dir, "priv-clip", "red", 2, 440);
  const img1 = seedMediaArtifact(rt.db, rt.blobs, { ownerId: OWNER, conversationId: conv.id, workId: work.workId }, {
    id: "art-img-1",
    title: "参考图1.png",
    mimeType: "image/png",
    payload: TINY_PNG,
    durationMs: null,
  });
  const img2 = seedMediaArtifact(rt.db, rt.blobs, { ownerId: OWNER, conversationId: conv.id, workId: work.workId }, {
    id: "art-img-2",
    title: "参考图2.png",
    mimeType: "image/png",
    payload: TINY_PNG,
    durationMs: null,
  });
  const vid = seedMediaArtifact(rt.db, rt.blobs, { ownerId: OWNER, conversationId: conv.id, workId: work.workId }, {
    id: "art-vid-1",
    title: "机密素材.mp4",
    mimeType: "video/mp4",
    payload: videoBuf,
    durationMs: 2000,
  });
  const sub = registerSubtitle(
    rt.db,
    NOW,
    { ownerId: OWNER, conversationId: conv.id },
    requireWork(rt.db, OWNER, conv.id, work.workId),
    { artifactId: vid.artifactId, revisionId: vid.revisionId },
    {
      format: "subtitles",
      source: { artifactId: vid.artifactId, revisionId: vid.revisionId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [{ id: "c1", startMs: 0, endMs: 1800, text: "机密对白内容不得外发" }],
    },
    null,
  );

  // 第 1 轮（默认 allow_bound_model）：带上传首图 img1 跑通，让历史消息中真实落盘 image block
  const turn1Snapshots: Array<{ images: number; text: string }> = [];
  rt.host.faux!.setResponses([
    (ctx: Context) => {
      turn1Snapshots.push({
        images: countImageBlocksInMessages(ctx.messages),
        text: collectAllTextInMessages(ctx.messages),
      });
      return fauxAssistantMessage("第一轮已收到参考图。");
    },
  ]);
  await rt.service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-t1", "请看这张参考图", {
    uploads: [{ artifactId: img1.artifactId, revisionId: img1.revisionId }],
  }));
  await waitIdle(rt.db, conv.id);
  assert.equal(turn1Snapshots.length, 1);
  assert.ok(turn1Snapshots[0]!.images >= 1, "默认 allow_bound_model 模式首轮应向模型传入上传图片");

  // 切换会话为 local_only
  rt.db.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(conv.id);

  // 第 2 轮（local_only）：同时附带新上传图 img2 + 尝试调用 read_artifact 读取视频/图片/字幕
  const turn2Snapshots: Array<{ images: number; text: string }> = [];
  rt.host.faux!.setResponses([
    (ctx: Context) => {
      turn2Snapshots.push({
        images: countImageBlocksInMessages(ctx.messages),
        text: collectAllTextInMessages(ctx.messages),
      });
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: vid.artifactId, revisionId: vid.revisionId }),
        fauxToolCall("read_artifact", { artifactId: img2.artifactId, revisionId: img2.revisionId }),
        fauxToolCall("read_artifact", { artifactId: sub.artifact.artifactId, revisionId: sub.artifact.revisionId }),
      ]);
    },
    (ctx: Context) => {
      turn2Snapshots.push({
        images: countImageBlocksInMessages(ctx.messages),
        text: collectAllTextInMessages(ctx.messages),
      });
      return fauxAssistantMessage("已遵守仅本地隐私模式，未发送任何图像或字幕正文。");
    },
  ]);

  await rt.service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-t2", "请在本地帮我处理", {
    uploads: [{ artifactId: img2.artifactId, revisionId: img2.revisionId }],
  }));
  await waitIdle(rt.db, conv.id);

  assert.equal(turn2Snapshots.length, 2, "第 2 轮应执行两次模型调用（工具调用 + 工具结果回流）");
  for (const [idx, snap] of turn2Snapshots.entries()) {
    assert.equal(snap.images, 0, `local_only 第 2 轮第 ${idx + 1} 次模型调用必须 100% 零图像块`);
    assert.ok(
      snap.text.includes("[当前处于仅本地隐私模式，图像未向云端模型发送]"),
      "local_only 下历史图像块必须在投影副本中替换为本地隐私提示文本",
    );
    assert.ok(
      !snap.text.includes("机密对白内容不得外发"),
      "local_only 下 read_artifact 绝不得向云端模型泄露字幕正文",
    );
  }

  // 验证未污染底层 JSONL：切回 allow_bound_model 后，历史第 1 轮图像仍完整可读
  rt.db.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(conv.id);
  let restoredImages = 0;
  rt.host.faux!.setResponses([
    (ctx: Context) => {
      restoredImages = countImageBlocksInMessages(ctx.messages);
      return fauxAssistantMessage("切回正常模式后历史图片未损坏。");
    },
  ]);
  await rt.service.sendMessage(OWNER, conv.id, makeMsgInput("cmd-t3", "继续"));
  await waitIdle(rt.db, conv.id);
  assert.ok(restoredImages >= 1, "local_only 投影脱敏绝不得破坏底层持久 JSONL 历史图像");

  // 验证 EditService.judgeEdit 在 local_only 会话下物理拒绝云端视觉选段
  rt.db.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(conv.id);
  const { requestId: editReqId } = seedRunningRequest(rt.db, { ownerId: OWNER, conversationId: conv.id }, {
    text: "帮我筛选素材",
    mediaOutboundPolicy: "local_only",
  });
  const job = rt.edits.suggest(
    { ownerId: OWNER, conversationId: conv.id },
    editReqId,
    {
      action: "suggest",
      workId: work.workId,
      mode: "highlights",
      targetMs: 1500,
      sources: [{ artifactId: vid.artifactId, revisionId: vid.revisionId }],
      goal: "选出好镜头",
    },
  );
  // 等待本地画质初筛完成，验证 local_only 保留本地初筛、但物理拒绝云端视觉 judgeEdit（analyze_content）
  let settledJob = rt.edits.read({ ownerId: OWNER, conversationId: conv.id }, job.id);
  for (let i = 0; i < 400 && (settledJob.state === "queued" || settledJob.state === "running"); i++) {
    await sleep(20);
    settledJob = rt.edits.read({ ownerId: OWNER, conversationId: conv.id }, job.id);
  }
  assert.equal(settledJob.state, "ready", "local_only 下本地画质初筛应照常完成");
  assert.equal(judgeCalls, 0, "local_only 下初筛阶段不得调用云端视觉 judgeEdit");

  await assert.rejects(
    () => rt.edits.command({ ownerId: OWNER, conversationId: conv.id }, settledJob.id, {
      action: "analyze_content",
      commandId: "cmd-analyze-local-only",
      expectedRevision: settledJob.revision,
      plan: { artifactId: vid.artifactId, revisionId: vid.revisionId },
      model: {
        providerId: FAUX_PROVIDER,
        modelId: FAUX_TEXT_MODEL,
        connectionId: "offline-fixture",
        configurationRevisionId: "s25-p1b",
      },
      captions: [],
      allowTransfer: true,
    }),
    /local_only|仅本地隐私模式|AUTHORIZATION_REQUIRED/i,
    "local_only 下 analyze_content 必须直接拒绝调用云端视觉 judgeEdit",
  );
  assert.equal(judgeCalls, 0, "local_only 会话下 EditService 绝不能调用外部视觉 judgeEdit");
});

test("2. 默认 allow_bound_model 无需看画暗号直抽帧 + 素材名含「产品导览V2」改第1版不串版", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1b-default-read-v2-"));
  const rt = await createP1bRuntime(dir);
  t.after(async () => {
    await rt.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = rt.service.createConversation(OWNER, { commandId: "cmd-conv-v2", title: "默认看帧与V2命名防串版" }).conversation;
  const work = seedConfirmedWork(rt.db, NOW, { ownerId: OWNER, conversationId: conv.id }, "产品导览作品");
  const vidBuf = await makeColorVideoBuffer(dir, "guide-v2", "blue", 3, 440);
  const repBuf = await makeColorVideoBuffer(dir, "rep-yellow", "yellow", 3, 660);

  const mainVid = seedMediaArtifact(rt.db, rt.blobs, { ownerId: OWNER, conversationId: conv.id, workId: work.workId }, {
    id: "art-guide-v2",
    title: "产品导览V2.mp4",
    mimeType: "video/mp4",
    payload: vidBuf,
    durationMs: 3000,
  });
  const repVid = seedMediaArtifact(rt.db, rt.blobs, { ownerId: OWNER, conversationId: conv.id, workId: work.workId }, {
    id: "art-rep-y",
    title: "替换镜头.mp4",
    mimeType: "video/mp4",
    payload: repBuf,
    durationMs: 3000,
  });

  // 验证 buildAgentTools 不注册已清退的 5 个隐藏窄通道工具，且 BusinessTools 无对应废弃方法
  const holder: { current: ActiveRequestContext | null } = { current: null };
  const tools = buildAgentTools(holder, rt.businessTools, { blobs: rt.blobs });
  const toolNames = new Set(tools.map(tool => tool.name));
  for (const deprecated of [
    "deliver_text_draft",
    "save_ordered_cut_plan",
    "execute_ordered_cut_plan",
    "subtitle_from_upload",
    "compose_subtitled_audio",
  ]) {
    assert.equal(toolNames.has(deprecated), false, `buildAgentTools 不得注册废弃窄工具 ${deprecated}`);
  }
  for (const method of [
    "deliverTextDraft",
    "saveOrderedCutPlan",
    "executeOrderedCutPlan",
    "subtitleFromUpload",
    "composeSubtitledAudio",
    "canUseOrderedCutPlan",
    "canUseSubtitleFromUpload",
    "canUseComposeSubtitledAudio",
  ]) {
    assert.equal(method in rt.businessTools, false, `BusinessTools 不得残留废弃方法 ${method}`);
  }

  // 用户消息不写任何“允许看画面/看看视频”暗号，仅写“帮我剪辑产品导览V2”
  const { requestId, messageId, context } = seedRunningRequest(rt.db, { ownerId: OWNER, conversationId: conv.id }, {
    text: "请帮我把产品导览V2前段换一下画面",
    uploadsJson: JSON.stringify([{ artifactId: mainVid.artifactId, revisionId: mainVid.revisionId }]),
  });
  holder.current = {
    actorId: OWNER,
    conversationId: conv.id,
    requestId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: messageId,
  };

  const readTool = tools.find(tool => tool.name === "read_artifact")!;
  const readRes = await readTool.execute("tc-read-main", {
    artifactId: mainVid.artifactId,
    revisionId: mainVid.revisionId,
  }, undefined, undefined, undefined as never);
  const mainImages = readRes.content.filter(b => b.type === "image");
  assert.ok(mainImages.length >= 1, "默认 allow_bound_model 下无需看画暗号即可对上传视频直接抽帧");

  // 同时看替换素材以登记真实视觉取帧收据，验证 edit_video(patch) 改第 1 版不因标题含“V2”误报串版
  const readRepRes = await readTool.execute("tc-read-rep", {
    artifactId: repVid.artifactId,
    revisionId: repVid.revisionId,
  }, undefined, undefined, undefined as never);
  assert.ok(readRepRes.content.some(b => b.type === "image"));

  const patched = await rt.businessTools.editVideo(context, {
    action: "patch",
    workId: work.workId,
    sourceVideo: { artifactId: mainVid.artifactId, revisionId: mainVid.revisionId },
    pictureReplacements: [{
      startMs: 0,
      endMs: 1500,
      source: { artifactId: repVid.artifactId, revisionId: repVid.revisionId },
      sourceStartMs: 0,
    }],
  });
  assert.ok("runId" in patched && typeof patched.runId === "string", "素材名含「产品导览V2」改第1版(revision_number=1) 必须正常通过，不得被旧正则误判串版");
});

test("3. 未选入的跨会话 library_import 视频 read_artifact 拒发图像；经 UI library_selections 勾选后放行", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1b-lib-import-"));
  const rt = await createP1bRuntime(dir);
  t.after(async () => {
    await rt.close();
    await rm(dir, { recursive: true, force: true });
  });

  const convB = rt.service.createConversation(OWNER, { commandId: "cmd-conv-b", title: "目标会话B" }).conversation;
  const workB = seedConfirmedWork(rt.db, NOW, { ownerId: OWNER, conversationId: convB.id }, "目标作品B");
  const crossVidBuf = await makeColorVideoBuffer(dir, "cross-lib", "green", 2, 520);
  const imported = seedMediaArtifact(rt.db, rt.blobs, { ownerId: OWNER, conversationId: convB.id, workId: workB.workId }, {
    id: "art-cross-lib",
    title: "跨会话素材.mp4",
    mimeType: "video/mp4",
    payload: crossVidBuf,
    durationMs: 2000,
    originKind: "library_import",
  });

  const holder: { current: ActiveRequestContext | null } = { current: null };
  const tools = buildAgentTools(holder, rt.businessTools, { blobs: rt.blobs });
  const readTool = tools.find(tool => tool.name === "read_artifact")!;

  // 未经 UI library_selections 选入：即使消息里喊“看画面”也必须拒发
  const reqUnselected = seedRunningRequest(rt.db, { ownerId: OWNER, conversationId: convB.id }, {
    text: "请看看这条跨会话素材的画面",
  });
  holder.current = {
    actorId: OWNER,
    conversationId: convB.id,
    requestId: reqUnselected.requestId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: reqUnselected.messageId,
  };
  await assert.rejects(
    () => readTool.execute("tc-lib-deny", {
      artifactId: imported.artifactId,
      revisionId: imported.revisionId,
    }, undefined, undefined, undefined as never),
    /library_selections|跨会话|AUTHORIZATION_REQUIRED/i,
    "未经 UI library_selections 勾选的跨会话 library_import 视频必须拒发图像",
  );

  // 经 UI library_selections + references 显式选入：放行抽帧
  const reqSelected = seedRunningRequest(rt.db, { ownerId: OWNER, conversationId: convB.id }, {
    text: "处理这条选入的素材",
    librarySelectionsJson: JSON.stringify([{
      sourceConversationId: "conv-other",
      artifactId: "art-orig",
      revisionId: "rev-orig",
    }]),
    referencesJson: JSON.stringify({
      artifacts: [{ artifactId: imported.artifactId, revisionId: imported.revisionId }],
    }),
  });
  holder.current = {
    actorId: OWNER,
    conversationId: convB.id,
    requestId: reqSelected.requestId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: reqSelected.messageId,
  };
  const okRes = await readTool.execute("tc-lib-allow", {
    artifactId: imported.artifactId,
    revisionId: imported.revisionId,
  }, undefined, undefined, undefined as never);
  assert.ok(okRes.content.some(b => b.type === "image"), "经 UI library_selections 显式选入的跨会话视频应放行抽帧");
});

test("4. 连续两次 patch 物理保护结构化持久锁段完好 + 未点名片段物理冻结 + 软字幕与配乐完整", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p1b-double-patch-locks-"));
  const rt = await createP1bRuntime(dir);
  t.after(async () => {
    await rt.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = rt.service.createConversation(OWNER, { commandId: "cmd-conv-patch", title: "双次patch与持久锁验证" }).conversation;
  const work = seedConfirmedWork(rt.db, NOW, { ownerId: OWNER, conversationId: conv.id }, "连续局改锁点作品");
  const scope = { ownerId: OWNER, conversationId: conv.id, workId: work.workId };
  const convScope = { ownerId: OWNER, conversationId: conv.id };

  const clip1 = seedMediaArtifact(rt.db, rt.blobs, scope, {
    id: "art-p-red", title: "seg1-red.mp4", mimeType: "video/mp4",
    payload: await makeColorVideoBuffer(dir, "seg1-red", "red", 2, 440), durationMs: 2000,
  });
  const clip2 = seedMediaArtifact(rt.db, rt.blobs, scope, {
    id: "art-p-green", title: "seg2-green.mp4", mimeType: "video/mp4",
    payload: await makeColorVideoBuffer(dir, "seg2-green", "green", 2, 550), durationMs: 2000,
  });
  const clip3 = seedMediaArtifact(rt.db, rt.blobs, scope, {
    id: "art-p-blue", title: "seg3-blue.mp4", mimeType: "video/mp4",
    payload: await makeColorVideoBuffer(dir, "seg3-blue", "blue", 2, 660), durationMs: 2000,
  });
  const rep2 = seedMediaArtifact(rt.db, rt.blobs, scope, {
    id: "art-p-yellow", title: "rep2-yellow.mp4", mimeType: "video/mp4",
    payload: await makeColorVideoBuffer(dir, "rep2-yellow", "yellow", 2, 770), durationMs: 2000,
  });
  const rep3 = seedMediaArtifact(rt.db, rt.blobs, scope, {
    id: "art-p-cyan", title: "rep3-cyan.mp4", mimeType: "video/mp4",
    payload: await makeColorVideoBuffer(dir, "rep3-cyan", "cyan", 2, 880), durationMs: 2000,
  });
  const bgm = seedMediaArtifact(rt.db, rt.blobs, scope, {
    id: "art-p-bgm", title: "bgm.wav", mimeType: "audio/wav",
    payload: await makeToneAudioBuffer(dir, "bgm", 6, 220), durationMs: 6000,
  });
  const sub = registerSubtitle(
    rt.db,
    NOW,
    convScope,
    requireWork(rt.db, OWNER, conv.id, work.workId),
    { artifactId: clip1.artifactId, revisionId: clip1.revisionId },
    {
      format: "subtitles",
      source: { artifactId: clip1.artifactId, revisionId: clip1.revisionId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [
        { id: "s1", startMs: 0, endMs: 1800, text: "第一段锁镜保留" },
      ],
    },
    null,
  );
  const subRev = rt.service.readRevision(OWNER, sub.artifact.artifactId, sub.artifact.revisionId);
  const subBinding = subRev.creationBinding!;
  recordReviewConfirmation(rt.db, NOW, convScope, {
    workId: work.workId,
    groupId: subBinding.groupId,
    action: "approve",
    items: [{
      itemId: subBinding.itemId,
      source: {
        kind: "artifact_revision",
        artifactId: subRev.artifactId,
        revisionId: subRev.revisionId,
        digest: subRev.digest,
      },
    }],
  }, { kind: "pi_tool", sourceId: "approve-p1b-sub" });

  const req = seedRunningRequest(rt.db, convScope, { text: "先出基础版，再依次替换第2段和第3段，第1段已锁定" });
  const recordReceipt = (asset: typeof clip1) =>
    recordVisualReadReceipt(rt.db, rt.blobs, NOW, req.context, {
      workId: work.workId,
      artifactId: asset.artifactId,
      revisionId: asset.revisionId,
      revisionNumber: 1,
      blobId: asset.blobId,
      blobDigest: asset.blobDigest,
      mediaKind: "video",
      sampledFrames: [
        { timeMs: 200, role: "read_artifact", reason: "test", frameDigest: `f0-${asset.artifactId}`, width: 640, height: 360, bytes: 100 },
        { timeMs: 1000, role: "read_artifact", reason: "test", frameDigest: `f1-${asset.artifactId}`, width: 640, height: 360, bytes: 100 },
        { timeMs: 1800, role: "read_artifact", reason: "test", frameDigest: `f2-${asset.artifactId}`, width: 640, height: 360, bytes: 100 },
      ],
      authorizedRangesMs: null,
      durationMs: 2000,
    });
  const rec1 = recordReceipt(clip1);
  recordReceipt(clip2);
  recordReceipt(clip3);
  recordReceipt(rep2);
  recordReceipt(rep3);

  // 基础三段渲染（含自定义 segmentIds、soft 字幕与配乐）
  const baseProject: ToolRenderProject = {
    workId: work.workId,
    title: "基础三段成片",
    scope: "三段混剪",
    purpose: "draft",
    inputSources: [clip1.ref, clip2.ref, clip3.ref, bgm.ref],
    reviewInputs: [],
    operations: [{
      operationId: "op-base",
      outputSlot: "final_video",
      inputs: [clip1.ref, clip2.ref, clip3.ref, bgm.ref],
      parameters: {
        format: "mp4",
        assembly: "mixed_concat",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["locked_open", "mid_slot", "tail_slot"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, originalGain: 1 },
          { kind: "video", inputSlot: 2, startMs: 0, durationMs: 2000, originalGain: 1 },
        ],
        music: {
          inputSlot: 3,
          sourceStartMs: 0,
          sourceDurationMs: 6000,
          timelineStartMs: 0,
          playDurationMs: 6000,
          repeat: false,
          gain: 0.2,
          fadeInMs: 0,
          fadeOutMs: 0,
          duckUnderNarration: false,
        },
        subtitles: { track: { artifactId: sub.artifact.artifactId, revisionId: sub.artifact.revisionId }, mode: "soft" },
      },
      target: {
        group: { mode: "create", key: "g-final", title: "成片", nextIntent: null },
        item: { mode: "create", key: "i-final", label: "主成片", role: "video", required: true },
      },
    }],
  };
  const baseReceipt = await rt.businessTools.renderProject(req.context, baseProject);
  await rt.worker.pollOnce();
  const run0Op = rt.db.prepare("SELECT output_revision_id, output_blob_id FROM production_operations WHERE run_id = ?")
    .get(baseReceipt.run.id) as { output_revision_id: string; output_blob_id: string };
  assert.ok(run0Op.output_revision_id, "基础三段成片应渲染完成");

  // 在既有 director_work_memory 中持久化锁定第 1 段（clip1 0..2000ms, lockCut: true），保留既有取帧收据，随后发起正文不含任何锁词的新请求
  const existingMemRow = rt.db.prepare("SELECT memory_json FROM director_work_memory WHERE work_id = ?")
    .get(work.workId) as { memory_json: string } | undefined;
  const existingMem = existingMemRow ? JSON.parse(existingMemRow.memory_json) as Record<string, unknown> : {};
  const nextMem = {
    ...existingMem,
    shotDecisions: [{
      shotLabel: "locked_open",
      receiptId: rec1.receiptId,
      artifactId: clip1.artifactId,
      revisionId: clip1.revisionId,
      blobId: clip1.blobId,
      digest: clip1.blobDigest,
      checkedTimesMs: [200, 1000, 1800],
      verdict: "selected",
      rationale: "开场锁定镜头不可改动",
      startMs: 0,
      endMs: 2000,
      lockCut: true,
      recordedAt: NOW,
    }],
  };
  rt.db.prepare(`
    INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
    VALUES (?, ?, ?, 1, ?, ?)
    ON CONFLICT(work_id) DO UPDATE SET memory_json = excluded.memory_json, revision = revision + 1, updated_at = excluded.updated_at
  `).run(work.workId, OWNER, conv.id, JSON.stringify(nextMem), NOW);
  const patchReq = seedRunningRequest(rt.db, convScope, { text: "帮我把画面换一下" });

  // 负例：即使新请求正文未提任何锁词，试图 patch 替换已锁定的第 1 段，也必须被结构化持久锁拦截！
  await assert.rejects(
    () => rt.businessTools.editVideo(patchReq.context, {
      action: "patch",
      runId: baseReceipt.run.id,
      baseRevisionId: run0Op.output_revision_id,
      pictureReplacements: [{
        segmentId: "locked_open",
        source: { artifactId: rep2.artifactId, revisionId: rep2.revisionId },
        sourceStartMs: 0,
      }],
    }),
    /锁点|锁定|INVALID_INPUT/u,
    "director_work_memory 中 lockCut:true 的锁段必须物理拦截 edit_video(patch)",
  );

  // 第 1 次 patch：只替换 mid_slot（第 2 段 -> 黄色），locked_open 与 tail_slot 物理冻结
  const p1 = await rt.businessTools.editVideo(patchReq.context, {
    action: "patch",
    runId: baseReceipt.run.id,
    baseRevisionId: run0Op.output_revision_id,
    pictureReplacements: [{
      segmentId: "mid_slot",
      source: { artifactId: rep2.artifactId, revisionId: rep2.revisionId },
      sourceStartMs: 0,
    }],
  });
  assert.ok("runId" in p1 && typeof p1.runId === "string");
  await rt.worker.pollOnce();
  const run1Op = rt.db.prepare("SELECT output_revision_id, output_blob_id FROM production_operations WHERE run_id = ?")
    .get(p1.runId) as { output_revision_id: string; output_blob_id: string };
  assert.ok(run1Op.output_revision_id, "第 1 次 patch 渲染应完成");

  // 第 2 次 patch（基于 run1 链式再局改）：只替换 tail_slot（第 3 段 -> 青色），locked_open 与 mid_slot 物理冻结
  const p2 = await rt.businessTools.editVideo(patchReq.context, {
    action: "patch",
    runId: p1.runId,
    baseRevisionId: run1Op.output_revision_id,
    pictureReplacements: [{
      segmentId: "tail_slot",
      source: { artifactId: rep3.artifactId, revisionId: rep3.revisionId },
      sourceStartMs: 0,
    }],
  });
  assert.ok("runId" in p2 && typeof p2.runId === "string");
  await rt.worker.pollOnce();
  const run2Op = rt.db.prepare("SELECT output_revision_id, output_blob_id FROM production_operations WHERE run_id = ?")
    .get(p2.runId) as { output_revision_id: string; output_blob_id: string };
  assert.ok(run2Op.output_blob_id, "第 2 次 patch 渲染应完成");

  // 实测第 2 次 patch 成片像素色彩：1s=红(锁段完好)、3s=黄(第一次patch完好)、5s=青(第二次patch生效)
  const finalBlob = rt.blobs.get(OWNER, run2Op.output_blob_id);
  const finalFile = rt.blobs.filePath(finalBlob.digest);
  const [r1, g1, b1] = await sampleRgbAt(finalFile, 1.0);
  const [r2, g2, b2] = await sampleRgbAt(finalFile, 3.0);
  const [r3, g3, b3] = await sampleRgbAt(finalFile, 5.0);
  assert.ok(r1 > 180 && g1 < 60 && b1 < 60, `第1段锁定画面应保持红色，实测 RGB(${r1},${g1},${b1})`);
  assert.ok(r2 > 180 && g2 > 180 && b2 < 80, `第2段应保持第一次patch后的黄色，实测 RGB(${r2},${g2},${b2})`);
  assert.ok(r3 < 80 && g3 > 180 && b3 > 180, `第3段应变为第二次patch后的青色，实测 RGB(${r3},${g3},${b3})`);

  // 核对 run2 spec 中自定义 segmentIds、soft 字幕与配乐完整留存
  const run2Snap = rt.db.prepare(`
    SELECT s.spec_json FROM production_runs r JOIN production_snapshots s ON s.id = r.snapshot_id WHERE r.id = ?
  `).pluck().get(p2.runId) as string;
  const parsedSpec = JSON.parse(run2Snap) as { operations: Array<{ parameters: { segmentIds?: string[]; music?: unknown; subtitles?: { mode?: string; track?: { revisionId?: string } } } }> };
  const params2 = parsedSpec.operations[0]!.parameters;
  assert.deepEqual(params2.segmentIds, ["locked_open", "mid_slot", "tail_slot"], "连续两次 patch 后自定义 segmentIds 必须保持不变");
  assert.ok(params2.music, "连续两次 patch 后配乐必须保留");
  assert.equal(params2.subtitles?.mode, "soft", "连续两次 patch 后软字幕模式必须保留");
  assert.equal(params2.subtitles?.track?.revisionId, sub.artifact.revisionId, "连续两次 patch 后字幕修订必须保留");
});
