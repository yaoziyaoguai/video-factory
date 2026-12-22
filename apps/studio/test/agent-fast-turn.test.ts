import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AgentService } from "../src/server/agent/agent-service.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { getMessageRow, nextSeq, rowToMessage } from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordWorkReviewConfirmation, requireWork, setReviewItemDraft } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { readWorkDirectorMemoryRow, upsertWorkDirectorMemory } from "../src/server/agent/director/work-memory.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ConversationRunnerRegistry } from "../src/server/agent/executor.js";
import {
  formatDownloadProgressLabel,
  formatRenderDeliveryReply,
  inspectRenderDeliveryStatus,
  parseVerifiedDownloadProgress,
  shouldEmitDownloadProgress,
  type DownloadProgressThrottleState,
} from "../src/server/agent/fast-turn-controls.js";
import { FauxMediaPort } from "../src/server/agent/faux-media.js";
import { savePexelsServiceSettings } from "../src/server/agent/free-service-settings.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG, studioRoot } from "../src/server/agent/offline.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools, type ActiveRequestContext } from "../src/server/agent/pi-tools.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { createSubtitle, editSubtitles } from "../src/server/agent/subtitle-service.js";
import { newAgentId, systemClock } from "../src/server/agent/util.js";
import type {
  MessageInput,
  RequestProgress,
  SpeechBoundary,
  SubtitleCues,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";

const execFileAsync = promisify(execFile);
const OWNER_ID = "local-owner";
const NOW = "2026-12-20T09:00:00.000Z";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function latch(): { ready: Promise<void>; release: () => void } {
  let release!: () => void;
  const ready = new Promise<void>(resolve => {
    release = resolve;
  });
  return { ready, release };
}

async function waitIdle(db: AgentDatabase, conversationId: string): Promise<void> {
  for (let i = 0; i < 800; i++) {
    const pending = db.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function makeSilentWavBuffer(durationMs: number, sampleRate = 16_000): Buffer {
  const numSamples = Math.max(1, Math.round((durationMs / 1000) * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

async function makeSyntheticMp4(filePath: string, durationSec = 7): Promise<Buffer> {
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=0x1c7ed6:s=640x360:d=${durationSec}:r=24`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    filePath,
  ]);
  return readFile(filePath);
}

function buildStubTiming(): { words: SpeechBoundary[]; starts: number[]; ends: number[]; durationMs: number } {
  const words: SpeechBoundary[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 100;
  for (let i = 1; i <= 5; i++) {
    starts.push(cursor);
    words.push({ text: `测试句${i}`, offsetMs: cursor, durationMs: 400 });
    cursor += 420;
    words.push({ text: "合成内容。", offsetMs: cursor, durationMs: 400 });
    cursor += 450;
    ends.push(cursor - 30);
    cursor += 200;
  }
  return { words, starts, ends, durationMs: cursor + 200 };
}

async function setupStubAsr(t: TestContext, root: string): Promise<{ durationMs: number }> {
  const asrHome = path.join(root, "asr-home");
  const timing = buildStubTiming();
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  await writeFile(path.join(asrHome, "timing.json"), JSON.stringify(timing));
  await writeFile(
    path.join(asrHome, "bin", "python"),
    `#!/bin/sh\ncat "${path.join(asrHome, "timing.json")}"\n`,
    { mode: 0o755 },
  );
  const saved = process.env.FRAME_ASR_HOME;
  process.env.FRAME_ASR_HOME = asrHome;
  t.after(() => {
    if (saved === undefined) delete process.env.FRAME_ASR_HOME;
    else process.env.FRAME_ASR_HOME = saved;
  });
  return { durationMs: timing.durationMs };
}

function systemGuidanceOf(ctx: { messages: ReadonlyArray<{ role: string; content?: unknown }> }): string {
  return ctx.messages
    .filter(m => m.role === "system")
    .map(m => typeof m.content === "string" ? m.content : "")
    .join("\n");
}

function currentFrameStateOf(ctx: { messages: ReadonlyArray<{ role: string; content?: unknown }> }): Record<string, unknown> | null {
  const sys = systemGuidanceOf(ctx);
  const marker = "[frame-current-state]";
  const idx = sys.lastIndexOf(marker);
  if (idx < 0) return null;
  const lineEnd = sys.indexOf("\n", idx);
  const jsonText = lineEnd >= 0 ? sys.slice(idx + marker.length, lineEnd) : sys.slice(idx + marker.length);
  return JSON.parse(jsonText) as Record<string, unknown>;
}

function latestSearchCandidateId(ctx: { messages: ReadonlyArray<{ role: string; toolName?: string; content?: unknown }> }): string {
  const searchMsg = ctx.messages.filter(m => m.role === "toolResult" && m.toolName === "search_materials").at(-1)!;
  const text = typeof searchMsg.content === "string"
    ? searchMsg.content
    : Array.isArray(searchMsg.content)
      ? searchMsg.content
        .filter((block): block is { type: "text"; text: string } => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string")
        .map(block => block.text)
        .join("")
      : "";
  const parsed = JSON.parse(text) as { results: Array<{ candidateId: string }> };
  return parsed.results[0]!.candidateId;
}

interface FastTurnHarness {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  hub: EventHub;
  host: PiRuntimeHost;
  service: AgentService;
  production: ProductionService;
  worker: ProductionWorker;
  progressEvents: RequestProgress[];
  close: () => Promise<void>;
}

async function buildFastTurnHarness(
  t: TestContext,
  root: string,
  options: {
    registerShortcutTools?: boolean;
    videoBytes?: Buffer;
    onComposeSubtitledAudio?: (ctx: {
      db: AgentDatabase;
      blobs: ProductionBlobs;
      production: ProductionService;
      active: ActiveRequestContext;
      args: Record<string, unknown>;
      signal: AbortSignal | undefined;
      onUpdate: ((partial: { content: []; details: Record<string, unknown> }) => void) | undefined;
      realExecute: () => Promise<unknown>;
    }) => Promise<{ runId: string; workId: string } | { useReal: true; realResult: unknown }>;
    onSearchMaterials?: (args: Record<string, unknown>, onUpdate?: (partial: { content: []; details: Record<string, unknown> }) => void) => Promise<void>;
    onImportMaterial?: (onUpdate?: (partial: { content: []; details: Record<string, unknown> }) => void) => Promise<void>;
    onUpdateWorkMemory?: () => Promise<void>;
    onRenderProjectAfter?: () => void;
    failUpdateWorkMemory?: () => boolean;
  } = {},
): Promise<FastTurnHarness> {
  const dataDir = path.join(root, `data-${randomUUID().slice(0, 6)}`);
  const db = openAgentDatabase(dataDir);
  let clockSeq = 0;
  const clock = () => {
    clockSeq += 1;
    return new Date(Date.parse(NOW) + clockSeq * 1000).toISOString();
  };
  const hub = new EventHub();
  const progressEvents: RequestProgress[] = [];
  const origEmitProgress = hub.emitProgress.bind(hub);
  hub.emitProgress = (cid, progress) => {
    progressEvents.push(structuredClone(progress));
    origEmitProgress(cid, progress);
  };
  const blobs = new ProductionBlobs(db, dataDir, clock);
  const catalog = () => OFFLINE_QUOTE_CATALOG;
  const port = new FauxMediaPort(dataDir, db, blobs, clock, { fixtureRoot: path.join(studioRoot, "fixtures/agent") });
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, catalog, blobs, undefined, true);
  const worker = new ProductionWorker(db, clock, hub, blobs, port, {});
  const skillPackages = new SkillPackages(dataDir, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));

  const stockFetch: typeof fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/videos/search")) {
      return new Response(JSON.stringify({
        videos: [{
          id: 701,
          width: 640,
          height: 360,
          duration: 7,
          url: "https://www.pexels.com/video/701/",
          image: "https://images.pexels.com/videos/701.jpg",
          user: { name: "Synthetic Author", url: "https://www.pexels.com/@synth/" },
          video_files: [{ id: 1, quality: "sd", link: "https://videos.pexels.com/701/clip.mp4", file_type: "video/mp4", width: 640, height: 360 }],
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.host === "videos.pexels.com" && options.videoBytes) {
      const bytes = options.videoBytes;
      const mid = Math.floor(bytes.length / 2);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes.subarray(0, mid)));
          controller.enqueue(new Uint8Array(bytes.subarray(mid)));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(bytes.length),
        },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const businessTools = new BusinessTools(
    db,
    clock,
    catalog,
    undefined,
    blobs,
    { workRoot: path.join(dataDir, "material-work"), cacheRoot: path.join(dataDir, "stock-cache"), stockFetch },
    production,
    undefined,
    false,
    undefined,
    edits,
  );

  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const built = buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(skill => skill.baseDir),
    });

    return built.map(tool => {
      if (tool.name === "search_materials" && options.onSearchMaterials) {
        return {
          ...tool,
          execute: async (toolCallId, params, signal, onUpdate, ctx) => {
            await options.onSearchMaterials!(params as Record<string, unknown>, onUpdate as never);
            return tool.execute(toolCallId, params, signal, onUpdate, ctx);
          },
        } satisfies ToolDefinition;
      }
      if (tool.name === "import_material" && options.onImportMaterial) {
        return {
          ...tool,
          execute: async (_toolCallId, _params, _signal, onUpdate) => {
            await options.onImportMaterial!(onUpdate as never);
            return {
              content: [{ type: "text" as const, text: JSON.stringify({ blobId: "blb-stub", provenance: "free_stock" }) }],
              details: { blobId: "blb-stub", provenance: "free_stock" },
            };
          },
        } satisfies ToolDefinition;
      }
      if (tool.name === "render_project" && options.onRenderProjectAfter) {
        return {
          ...tool,
          execute: async (toolCallId, params, signal, onUpdate, ctx) => {
            const out = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
            options.onRenderProjectAfter!();
            return out;
          },
        } satisfies ToolDefinition;
      }
      if (tool.name === "update_work_memory" && (options.failUpdateWorkMemory || options.onUpdateWorkMemory)) {
        return {
          ...tool,
          execute: async (toolCallId, params, signal, onUpdate, ctx) => {
            if (options.onUpdateWorkMemory) await options.onUpdateWorkMemory();
            if (options.failUpdateWorkMemory?.()) {
              throw new Error("simulated memory write failure");
            }
            return tool.execute(toolCallId, params, signal, onUpdate, ctx);
          },
        } satisfies ToolDefinition;
      }
      return tool;
    });
  };

  const registry = new ConversationRunnerRegistry({
    db,
    clock,
    hub,
    host,
    blobs,
    productionAvailable: true,
    toolFactory,
  });

  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline-fixture", configurationRevisionId: "fast-turn-test" },
    name: "Faux 文本模型",
    kind: "text" as const,
    features: ["chat", "tools"] as const,
    availability: "configured" as const,
    verificationNote: "测试替身",
    isDefault: true,
  }];

  const service = new AgentService({
    stockFetch,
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
    models: models as never,
    defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(),
    skillPackages,
    displayName: "本地创作者",
    production,
  });
  service.recover();

  const close = async () => {
    await edits.close();
    await worker.close();
    await service.close();
    if (db.open) db.close();
  };
  t.after(close);

  return { db, blobs, hub, host, service, production, worker, progressEvents, close };
}

async function seedUploadedAudio(
  harness: FastTurnHarness,
  root: string,
  conversationId: string,
  durationMs: number,
  fileName = "voice-note.wav",
): Promise<{ artifactId: string; revisionId: string; digest: string; blobId: string; sizeBytes: number }> {
  const audioFile = path.join(root, `${randomUUID().slice(0, 6)}-${fileName}`);
  await writeFile(audioFile, makeSilentWavBuffer(durationMs));
  const blob = await harness.blobs.persistFromFileAsync(OWNER_ID, conversationId, audioFile, "audio/wav", durationMs);
  const artifactId = newAgentId("art");
  harness.db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,0,?,?,?)",
  ).run(artifactId, conversationId, OWNER_ID, fileName, "audio", nextSeq(harness.db, "artifacts", conversationId), NOW, NOW);
  const rev = insertRevision(
    harness.db,
    NOW,
    getArtifactRow(harness.db, OWNER_ID, artifactId)!,
    null,
    {
      title: fileName,
      kind: "audio",
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: "audio/wav",
        durationMs,
        upload: { fileName, sizeBytes: blob.size_bytes, rights: "owned_or_licensed", hasAudio: true },
      },
    },
    null,
    "user_upload",
  );
  return { artifactId, revisionId: rev.id, digest: rev.digest, blobId: blob.id, sizeBytes: blob.size_bytes };
}

async function seedApprovedSubtitleContinueState(
  harness: FastTurnHarness,
  root: string,
  conversationId: string,
  durationMs: number,
  mp4Path: string,
  options?: { approve?: boolean },
): Promise<{
  workId: string;
  groupId: string;
  itemId: string;
  itemLabel: string;
  confirmationId: string;
  audio: { artifactId: string; revisionId: string; digest: string; blobId: string };
  subV2: { artifactId: string; revisionId: string; digest: string; revisionNumber: number };
  videoBlob: { id: string; digest: string };
  continueInput: MessageInput;
  approveAndContinueInput: MessageInput;
}> {
  const pexelsConfigured = harness.db.prepare("SELECT revision FROM free_service_settings WHERE service_id = 'pexels'").get() as { revision: number } | undefined;
  if (!pexelsConfigured) {
    savePexelsServiceSettings(harness.db, systemClock, OWNER_ID, {
      commandId: `cmd-pexels-${randomUUID().slice(0, 6)}`,
      expectedRevision: 0,
      enabled: true,
      apiKey: "test-key",
    });
  }
  const audio = await seedUploadedAudio(harness, root, conversationId, durationMs, "morning-sample.wav");
  const work = createWork(harness.db, NOW, { ownerId: OWNER_ID, conversationId }, "清晨口播样片");
  const v1 = await createSubtitle(
    harness.db,
    harness.blobs,
    () => NOW,
    OWNER_ID,
    work.id,
    {
      commandId: `cmd-seed-sub-v1-${randomUUID().slice(0, 6)}`,
      expectedRevision: work.revision,
      source: { artifactId: audio.artifactId, revisionId: audio.revisionId },
      stylePreset: "clean_bottom",
    },
  );
  const v1Rev = harness.service.readRevision(OWNER_ID, v1.artifact.artifactId, v1.artifact.revisionId);
  assert.equal(v1Rev.content.format, "subtitles");
  const v2 = editSubtitles(
    harness.db,
    () => "2026-12-20T09:01:00.000Z",
    getArtifactRow(harness.db, OWNER_ID, v1.artifact.artifactId)!,
    {
      commandId: `cmd-seed-sub-v2-${randomUUID().slice(0, 6)}`,
      expectedRevision: 1,
      baseRevisionId: v1.artifact.revisionId,
      stylePreset: "clean_bottom",
      cues: v1Rev.content.cues.map((cue, idx) => idx === 0 ? { ...cue, text: "校对后的第一句" } : cue) as SubtitleCues,
    },
  );
  const v2Row = harness.db.prepare("SELECT digest FROM artifact_revisions WHERE id = ?").get(v2.artifact.revisionId) as { digest: string };
  const workAfter = requireWork(harness.db, OWNER_ID, conversationId, work.id);
  const state = parseCreationState(workAfter);
  const group = state.groups[0]!;
  const item = group.items[0]!;
  setReviewItemDraft(
    harness.db,
    "2026-12-20T09:01:00.000Z",
    workAfter,
    { groupId: group.id, itemId: item.id },
    { kind: "artifact_revision", artifactId: v2.artifact.artifactId, revisionId: v2.artifact.revisionId, digest: v2Row.digest },
  );
  let confirmationId = "";
  if (options?.approve !== false) {
    recordWorkReviewConfirmation(
      harness.db,
      "2026-12-20T09:01:30.000Z",
      { ownerId: OWNER_ID, conversationId },
      {
        workId: work.id,
        groupId: group.id,
        action: "approve",
        items: [{
          itemId: item.id,
          source: { kind: "artifact_revision", artifactId: v2.artifact.artifactId, revisionId: v2.artifact.revisionId, digest: v2Row.digest },
        }],
      },
      { kind: "user_message", messageId: `msg-approve-${randomUUID().slice(0, 6)}` },
    );
    const confirmedState = parseCreationState(requireWork(harness.db, OWNER_ID, conversationId, work.id));
    confirmationId = confirmedState.groups[0]!.items[0]!.confirmationId!;
    assert.ok(confirmationId, "应落库真实 confirmationId");
  }

  const videoBlob = await harness.blobs.persistFromFileAsync(OWNER_ID, conversationId, mp4Path, "video/mp4", 7000);
  const subV2Source = {
    kind: "artifact_revision" as const,
    artifactId: v2.artifact.artifactId,
    revisionId: v2.artifact.revisionId,
    digest: v2Row.digest,
  };
  const continueText = `使用已认可的「${item.label}」v${v2.revisionNumber} 继续制作视频。`;
  const continueInput: MessageInput = {
    commandId: `cmd-continue-${randomUUID().slice(0, 6)}`,
    text: continueText,
    mode: "new",
    target: null,
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
    reviewContext: {
      workId: work.id,
      groupId: group.id,
      itemId: item.id,
      intent: "continue",
      source: subV2Source,
    },
  };
  const approveAndContinueInput: MessageInput = {
    commandId: `cmd-approve-continue-${randomUUID().slice(0, 6)}`,
    text: `认可「${item.label}」v${v2.revisionNumber}并继续制作。`,
    mode: "new",
    target: null,
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
    reviewConfirmation: {
      workId: work.id,
      groupId: group.id,
      action: "approve_and_continue",
      items: [{ itemId: item.id, source: subV2Source }],
    },
    reviewContext: null,
  };
  return {
    workId: work.id,
    groupId: group.id,
    itemId: item.id,
    itemLabel: item.label,
    confirmationId,
    audio,
    subV2: { artifactId: v2.artifact.artifactId, revisionId: v2.artifact.revisionId, digest: v2Row.digest, revisionNumber: v2.revisionNumber },
    videoBlob: { id: videoBlob.id, digest: videoBlob.digest },
    continueInput,
    approveAndContinueInput,
  };
}

function makeSubtitledRenderProjectArgs(
  seeded: Awaited<ReturnType<typeof seedApprovedSubtitleContinueState>>,
  durationMs: number,
  options: { title: string; purpose: "production" | "draft"; workId?: string; confirmationId?: string } = { title: "清晨口播成片", purpose: "production" },
): ToolRenderProject {
  const subtitleSource = {
    kind: "artifact_revision" as const,
    artifactId: seeded.subV2.artifactId,
    revisionId: seeded.subV2.revisionId,
    digest: seeded.subV2.digest,
  };
  const audioSource = {
    kind: "artifact_revision" as const,
    artifactId: seeded.audio.artifactId,
    revisionId: seeded.audio.revisionId,
    digest: seeded.audio.digest,
  };
  const sameWork = (options.workId ?? seeded.workId) === seeded.workId;
  const confirmationId = options.confirmationId ?? seeded.confirmationId;
  return {
    workId: options.workId ?? seeded.workId,
    title: options.title,
    scope: "已认可字幕与原上传音频本地混剪",
    purpose: options.purpose,
    inputSources: sameWork ? [audioSource, subtitleSource] : [audioSource],
    reviewInputs: options.purpose === "production" && sameWork
      ? [{ groupId: seeded.groupId, itemId: seeded.itemId, source: subtitleSource, confirmationId }]
      : [],
    operations: [{
      operationId: "mix",
      outputSlot: "final",
      inputs: [
        { kind: "blob", blobId: seeded.videoBlob.id, digest: seeded.videoBlob.digest },
        audioSource,
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1280,
        height: 720,
        fps: 24,
        segmentIds: ["seg-1"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs, originalGain: 0 }],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        ...(sameWork ? { subtitles: { track: { artifactId: seeded.subV2.artifactId, revisionId: seeded.subV2.revisionId }, mode: "burn_in" as const } } : {}),
      },
      target: {
        group: { mode: "create", key: "final-video", title: "成片", nextIntent: null },
        item: { mode: "create", key: "video", label: options.title, role: "video", required: true },
      },
    }],
  };
}

async function admitLocalRenderForTest(
  harness: FastTurnHarness,
  active: ActiveRequestContext,
  seeded: Awaited<ReturnType<typeof seedApprovedSubtitleContinueState>>,
  durationMs: number,
  title = "清晨口播成片",
): Promise<{ runId: string; workId: string }> {
  const intent = makeSubtitledRenderProjectArgs(seeded, durationMs, { title, purpose: "production" });
  const probes = await probeRenderInputs(
    harness.db,
    harness.blobs,
    { ownerId: active.actorId, conversationId: active.conversationId },
    intent,
  );
  const receipt = harness.production.admitLocalRender(
    active.actorId,
    active.conversationId,
    { requestId: active.requestId, messageId: active.actionSourceMessageId },
    intent,
    probes,
  );
  return { runId: receipt.run.id, workId: seeded.workId };
}

function markRunSucceededWithOutput(
  harness: FastTurnHarness,
  conversationId: string,
  workId: string,
  runId: string,
  blobId: string,
  durationMs: number,
  title = "清晨口播成片",
): void {
  const artifactId = newAgentId("art");
  harness.db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(artifactId, conversationId, OWNER_ID, title, "video", workId, nextSeq(harness.db, "artifacts", conversationId), NOW, NOW);
  const rev = insertRevision(
    harness.db,
    NOW,
    getArtifactRow(harness.db, OWNER_ID, artifactId)!,
    null,
    { title, kind: "video", content: { format: "media", blobId, mimeType: "video/mp4", durationMs } },
    null,
    "production_output",
    null,
    runId,
  );
  harness.db.prepare("UPDATE production_operations SET state = 'succeeded', output_blob_id = ?, output_revision_id = ? WHERE run_id = ?")
    .run(blobId, rev.id, runId);
  harness.db.prepare("UPDATE production_runs SET state = 'succeeded', updated_at = ? WHERE id = ?")
    .run("2026-12-20T09:05:00.000Z", runId);
}

describe("下载进度校验、节流格式化与渲染实时状态回复单元契约", () => {
  test("仅接受安全整数（拒绝 0.1/0.5 与超量 receivedBytes>totalBytes），不设人造字节上限，脱敏且防乱序倒退", () => {
    assert.equal(parseVerifiedDownloadProgress(null), null);
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: -1, totalBytes: 100 } } }), null);
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 0.1, totalBytes: 100 } } }), null, "拒绝 0.1 浮点");
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 0.5 } } }), null, "拒绝 0.5 浮点");
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 100, totalBytes: 100.5 } } }), null, "拒绝非整数 totalBytes");
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 101, totalBytes: 100 } } }), null, "超量字节绝不可被夹成 100% 误示完成");
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: Number.NaN, totalBytes: 100 } } }), null);
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 50, totalBytes: 0 } } }), null);
    assert.equal(parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: Number.MAX_SAFE_INTEGER + 1 } } }), null);

    // 真实大安全整数字节数（无任意 100GiB 上限截断）正常解析
    const largeBytes = 200 * 1024 * 1024 * 1024;
    const large = parseVerifiedDownloadProgress({
      details: {
        downloadProgress: {
          receivedBytes: largeBytes,
          totalBytes: largeBytes * 2,
          url: "https://secret.example.com/private.mp4?token=abc",
        },
      },
    });
    assert.ok(large);
    assert.equal(large.percent, 50);
    const largeLabel = formatDownloadProgressLabel("import_material", large);
    assert.match(largeLabel, /^导入素材（50%/);
    assert.doesNotMatch(largeLabel, /secret|http|token|private\.mp4/);
    assert.doesNotMatch(largeLabel, /^正在/);

    const zero = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 0 } } })!;
    assert.equal(formatDownloadProgressLabel("import_material", zero), "导入素材（已连接）");

    const unknownTotal = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 2 * 1024 * 1024 } } })!;
    assert.equal(formatDownloadProgressLabel("import_material", unknownTotal), "导入素材（已下载 2.0 MB）");

    const p1 = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 1_000_000, totalBytes: 10_000_000 } } })!;
    const p2Small = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 1_200_000, totalBytes: 10_000_000 } } })!;
    const pRegress = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 900_000, totalBytes: 10_000_000 } } })!;
    const pDone = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 10_000_000, totalBytes: 10_000_000 } } })!;

    const l1 = formatDownloadProgressLabel("import_material", p1);
    assert.equal(shouldEmitDownloadProgress(undefined, p1, l1, 1000), true);
    const state1: DownloadProgressThrottleState = {
      lastEmittedAtMs: 1000,
      lastReceivedBytes: p1.receivedBytes,
      lastPercent: p1.percent,
      lastLabel: l1,
    };
    assert.equal(shouldEmitDownloadProgress(state1, p2Small, formatDownloadProgressLabel("import_material", p2Small), 1050), false, "250ms 内小幅变化必须节流");
    assert.equal(shouldEmitDownloadProgress(state1, pRegress, formatDownloadProgressLabel("import_material", pRegress), 2000), false, "乱序倒退字节必须拒绝");
    assert.equal(shouldEmitDownloadProgress(state1, p2Small, formatDownloadProgressLabel("import_material", p2Small), 1300), true, "超过节流间隔允许更新");
    assert.equal(shouldEmitDownloadProgress(state1, pDone, formatDownloadProgressLabel("import_material", pDone), 1020), true, "达到精确总字节立即放行");
  });

  test("inspectRenderDeliveryStatus 与 formatRenderDeliveryReply：区分最终输出与中间素材，不吞非缺失异常，安全呈现失败与关闭库", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-unit-run-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    const mp4Path = path.join(root, "unit.mp4");
    await makeSyntheticMp4(mp4Path, 7);
    const harness = await buildFastTurnHarness(t, root);
    const convId = harness.service.createConversation(OWNER_ID, { commandId: "cmd-u-c", title: "单元状态" }).conversation.id;
    const seeded = await seedApprovedSubtitleContinueState(harness, root, convId, durationMs, mp4Path);

    // 1) 仅有中间步骤产物而最终操作无 output_revision_id 时，绝不把中间素材当成最终成片
    const reqId = newAgentId("req");
    const msgId = newAgentId("msg");
    const admitted = await admitLocalRenderForTest(
      harness,
      { actorId: OWNER_ID, conversationId: convId, requestId: reqId, executionEpoch: 1, target: null, actionSourceMessageId: msgId },
      seeded,
      durationMs,
      "正式成片",
    );
    const midArtId = newAgentId("art");
    harness.db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(midArtId, convId, OWNER_ID, "中间临时片段", "video", seeded.workId, nextSeq(harness.db, "artifacts", convId), NOW, NOW);
    insertRevision(
      harness.db,
      NOW,
      getArtifactRow(harness.db, OWNER_ID, midArtId)!,
      null,
      { title: "中间临时片段", kind: "video", content: { format: "media", blobId: seeded.videoBlob.id, mimeType: "video/mp4", durationMs: 3000 } },
      null,
      "production_output",
      null,
      admitted.runId,
    );
    // production_runs 标记为 succeeded，但最终操作 output_revision_id 仍为空
    harness.db.prepare("UPDATE production_runs SET state = 'succeeded' WHERE id = ?").run(admitted.runId);
    const statusWithoutFinal = inspectRenderDeliveryStatus(harness.db, { ownerId: OWNER_ID, conversationId: convId }, admitted.runId)!;
    assert.equal(statusWithoutFinal.finalOutput, null, "最终操作缺少 output_revision_id 时绝不得把中间素材冒充最终成片");
    const replyWithoutFinal = formatRenderDeliveryReply(statusWithoutFinal);
    assert.doesNotMatch(replyWithoutFinal, /中间临时片段/);
    assert.match(replyWithoutFinal, /工作台状态卡为准/);

    // 2) 损坏 issue_json 的非缺失异常必须抛出，绝不静默吞错
    harness.db.prepare("UPDATE production_runs SET state = 'failed', issue_json = '{bad-json' WHERE id = ?").run(admitted.runId);
    assert.throws(
      () => inspectRenderDeliveryStatus(harness.db, { ownerId: OWNER_ID, conversationId: convId }, admitted.runId),
      SyntaxError,
      "非缺失的数据损坏异常必须抛出，绝不静默吞掉",
    );

    // 3) 安全失败展示沿用固定工作台指引，不回显原始日志/路径
    const failedReply = formatRenderDeliveryReply({
      runId: "run-2",
      workId: "wrk-1",
      title: "晨间口播",
      state: "failed",
      purpose: "production",
      issueCode: "PROVIDER_FAILED",
      finalOutput: null,
    });
    assert.match(failedReply, /本地渲染未完成/);
    assert.match(failedReply, /工作台运行详情/);
    assert.doesNotMatch(failedReply, /已渲染完成/);

    // 4) 数据库关闭后 inspectRenderDeliveryStatus 安全返回 null
    const closedDir = path.join(root, "closed-db");
    const closedDb = openAgentDatabase(closedDir);
    closedDb.close();
    assert.equal(inspectRenderDeliveryStatus(closedDb, { ownerId: OWNER_ID, conversationId: "cnv-x" }, "run-x"), null);
  });
});

describe("Pi 下载进度与渲染快收尾受控集成回归", () => {
  test("3. 普通 render_project 正反例：精确字幕按钮同批正序/反序 update_work_memory 均快收尾；多目标文案、draft、异作品与同批记忆失败均不截断", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-render-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    const mp4Path = path.join(root, "bg-render.mp4");
    await makeSyntheticMp4(mp4Path, 7);

    let shouldFailMemory = false;
    let holdMemoryUntilRenderDone: { ready: Promise<void>; release: () => void } | null = null;
    const harness = await buildFastTurnHarness(t, root, {
      failUpdateWorkMemory: () => shouldFailMemory,
      onUpdateWorkMemory: async () => {
        if (holdMemoryUntilRenderDone) await holdMemoryUntilRenderDone.ready;
      },
      onRenderProjectAfter: () => {
        holdMemoryUntilRenderDone?.release();
      },
    });

    // 3a) 正例（正序）：[update_work_memory, render_project(production,同workId)] -> 1 轮快收尾
    const convA = harness.service.createConversation(OWNER_ID, { commandId: "cmd-rp-a", title: "同批正序" }).conversation.id;
    const seededA = await seedApprovedSubtitleContinueState(harness, root, convA, durationMs, mp4Path);
    upsertWorkDirectorMemory(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convA }, {
      workId: seededA.workId,
      constraints: ["保持明亮自然色温"],
    });
    let callsA = 0;
    harness.host.faux!.setResponses([
      () => {
        callsA += 1;
        return fauxAssistantMessage([
          fauxToolCall("update_work_memory", { workId: seededA.workId, constraints: ["片尾留白 0.5 秒"] }),
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededA, durationMs, { title: "正序成片", purpose: "production" }) as never),
        ]);
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convA, seededA.continueInput);
    await waitIdle(harness.db, convA);
    assert.equal(callsA, 1, "精确字幕继续按钮同批 [update_work_memory, render_project(production)] 应 1 次请求快收尾");
    assert.ok(readWorkDirectorMemoryRow(harness.db, OWNER_ID, convA, seededA.workId)!.memory.constraints.includes("片尾留白 0.5 秒"));

    // 3b) 正例（反序 + 强制 render 先完、memory 后完）：[render_project(production), update_work_memory] 绝不可因先记 incompatible 导致失灵
    holdMemoryUntilRenderDone = latch();
    const convRev = harness.service.createConversation(OWNER_ID, { commandId: "cmd-rp-rev", title: "同批反序" }).conversation.id;
    const seededRev = await seedApprovedSubtitleContinueState(harness, root, convRev, durationMs, mp4Path);
    upsertWorkDirectorMemory(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convRev }, {
      workId: seededRev.workId,
      constraints: ["反序偏好"],
    });
    let callsRev = 0;
    harness.host.faux!.setResponses([
      () => {
        callsRev += 1;
        return fauxAssistantMessage([
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededRev, durationMs, { title: "反序成片", purpose: "production" }) as never),
          fauxToolCall("update_work_memory", { workId: seededRev.workId, constraints: ["反序记忆也保留"] }),
        ]);
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convRev, seededRev.continueInput);
    await waitIdle(harness.db, convRev);
    holdMemoryUntilRenderDone = null;
    assert.equal(callsRev, 1, "同批反序 render 先完成、memory 后完成仍必须正常触发 terminate 快收尾");
    assert.ok(readWorkDirectorMemoryRow(harness.db, OWNER_ID, convRev, seededRev.workId)!.memory.constraints.includes("反序记忆也保留"));

    // 3c) 反例：同批 update_work_memory 失败 -> 绝不误停
    shouldFailMemory = true;
    const convFailMem = harness.service.createConversation(OWNER_ID, { commandId: "cmd-rp-fm", title: "记忆失败不截断" }).conversation.id;
    const seededFailMem = await seedApprovedSubtitleContinueState(harness, root, convFailMem, durationMs, mp4Path);
    upsertWorkDirectorMemory(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convFailMem }, {
      workId: seededFailMem.workId,
      constraints: ["偏好"],
    });
    let callsFailMem = 0;
    harness.host.faux!.setResponses([
      () => {
        callsFailMem += 1;
        return fauxAssistantMessage([
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededFailMem, durationMs, { title: "记忆失败成片", purpose: "production" }) as never),
          fauxToolCall("update_work_memory", { workId: seededFailMem.workId, constraints: ["触发失败"] }),
        ]);
      },
      () => {
        callsFailMem += 1;
        return fauxAssistantMessage("渲染已提交，但创作记忆更新遇到异常。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convFailMem, seededFailMem.continueInput);
    await waitIdle(harness.db, convFailMem);
    assert.equal(callsFailMem, 2, "同批 update_work_memory 失败时绝不能截断");
    shouldFailMemory = false;

    // 3e) 反例：精确字幕按钮但 render_project 为 draft（非 production）-> 绝不截断
    const convDraft = harness.service.createConversation(OWNER_ID, { commandId: "cmd-rp-draft", title: "draft 不截断" }).conversation.id;
    const seededDraft = await seedApprovedSubtitleContinueState(harness, root, convDraft, durationMs, mp4Path);
    upsertWorkDirectorMemory(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convDraft }, {
      workId: seededDraft.workId,
      constraints: ["先偏好"],
    });
    let callsDraft = 0;
    harness.host.faux!.setResponses([
      () => {
        callsDraft += 1;
        return fauxAssistantMessage([
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededDraft, durationMs, { title: "草稿预览", purpose: "draft" }) as never),
        ]);
      },
      () => {
        callsDraft += 1;
        return fauxAssistantMessage("草稿预览已提交，接下来继续处理正式交付。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convDraft, seededDraft.continueInput);
    await waitIdle(harness.db, convDraft);
    assert.equal(callsDraft, 2, "purpose=draft 的本地渲染不得按正式交付提前 terminate");

    // 3f) 反例：精确字幕按钮但 render_project 指向同会话另一件作品（workId 不一致）-> 绝不截断
    const convOtherWork = harness.service.createConversation(OWNER_ID, { commandId: "cmd-rp-other", title: "异作品不截断" }).conversation.id;
    const seededOther = await seedApprovedSubtitleContinueState(harness, root, convOtherWork, durationMs, mp4Path);
    const otherWork = createWork(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convOtherWork }, "另一件作品");
    let callsOther = 0;
    harness.host.faux!.setResponses([
      () => {
        callsOther += 1;
        return fauxAssistantMessage([
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededOther, durationMs, { title: "另一作品样片", purpose: "draft", workId: otherWork.id }) as never),
        ]);
      },
      () => {
        callsOther += 1;
        return fauxAssistantMessage("另一作品样片已提交，未误截断当前字幕继续流程。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convOtherWork, seededOther.continueInput);
    await waitIdle(harness.db, convOtherWork);
    assert.equal(callsOther, 2, "workId 不一致的渲染不得触发当前作品继续快收尾");
  });

  test("4. 完整普通 Pi 工具集与 import_material 进度上报", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-guards-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    // 4d) 未装配捷径工具时安全回退原 Pi 策略 + import_material 进度上报生效
    const harnessFallback = await buildFastTurnHarness(t, root, {
      registerShortcutTools: false,
      onImportMaterial: async onUpdate => {
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: 3 * 1024 * 1024, totalBytes: 6 * 1024 * 1024 } } });
      },
    });
    const convFb = harnessFallback.service.createConversation(OWNER_ID, { commandId: "cmd-fb-c", title: "未装配回退与导入进度" }).conversation.id;
    const audioFb = await seedUploadedAudio(harnessFallback, root, convFb, durationMs, "fallback-audio.wav");
    let fbTools: string[] = [];
    harnessFallback.host.faux!.setResponses([
      ctx => {
        fbTools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        return fauxAssistantMessage([fauxToolCall("import_material", { candidateId: "cand-1" })]);
      },
      () => fauxAssistantMessage("未装配捷径工具时已按常规 Pi 工具正常执行。"),
    ]);
    await harnessFallback.service.sendMessage(OWNER_ID, convFb, {
      commandId: "cmd-fb-1",
      text: "请给这段音频生成一版中文字幕草稿，保留原话，给我校对。",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
      uploads: [{ artifactId: audioFb.artifactId, revisionId: audioFb.revisionId }],
    });
    await waitIdle(harnessFallback.db, convFb);
    assert.ok(fbTools.includes("create_subtitles") && fbTools.includes("import_material"), "未装配捷径工具时必须保留完整普通 Pi 工具集");
    assert.ok(
      harnessFallback.progressEvents.some(ev => ev.label === "导入素材（50%，3.0 MB / 6.0 MB）"),
      `import_material 应通过 onUpdate 上报格式化下载进度，实得: ${JSON.stringify(harnessFallback.progressEvents.map(e => e.label))}`,
    );
  });

  test("5. 解除 create_subtitles 强停抢跑：单做字幕自然回复；同轮生成待审字幕后可无缝续调 render_project(draft) 直出初剪成片", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-sub-chain-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    const mp4Path = path.join(root, "sub-chain-bg.mp4");
    await makeSyntheticMp4(mp4Path, 7);
    const harness = await buildFastTurnHarness(t, root);

    // (5a) 仅做字幕：create_subtitles 绝不强停 terminate，Pi 在第 2 步自然完成回复，且字幕记忆已同步
    const convSubOnly = harness.service.createConversation(OWNER_ID, { commandId: "cmd-sub-only-c", title: "字幕不抢停" }).conversation.id;
    const workOnly = createWork(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convSubOnly }, "口播字幕样稿");
    const audioOnly = await seedUploadedAudio(harness, root, convSubOnly, durationMs, "only-voice.wav");
    let subOnlyCalls = 0;
    harness.host.faux!.setResponses([
      () => {
        subOnlyCalls += 1;
        return fauxAssistantMessage([
          fauxToolCall("create_subtitles", {
            workId: workOnly.id,
            source: { artifactId: audioOnly.artifactId, revisionId: audioOnly.revisionId },
            stylePreset: "clean_bottom",
          }),
        ]);
      },
      ctx => {
        subOnlyCalls += 1;
        const toolRes = ctx.messages
          .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "create_subtitles")
          .at(-1)!;
        assert.equal(toolRes.isError, false);
        return fauxAssistantMessage("同步字幕草稿已生成，请在工作台核对并认可。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convSubOnly, {
      commandId: "cmd-sub-only-1",
      text: "请给这段音频生成同步字幕草稿。",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
      uploads: [{ artifactId: audioOnly.artifactId, revisionId: audioOnly.revisionId }],
    });
    await waitIdle(harness.db, convSubOnly);
    assert.equal(subOnlyCalls, 2, "create_subtitles 不再强制 terminate 抢停，应由 Pi 自然完成第 2 步答复");
    const subOnlyReplies = harness.service.snapshot(OWNER_ID, convSubOnly).messages.items.filter(m => m.role === "assistant");
    assert.match(subOnlyReplies.at(-1)!.text, /同步字幕草稿已生成/);

    // (5b) 同轮无缝串联：先 create_subtitles 生成待审字幕草稿，再同轮调用 render_project(draft) 绑定该待审字幕直出初剪成片
    const convChain = harness.service.createConversation(OWNER_ID, { commandId: "cmd-sub-chain-c", title: "同轮字幕+初剪" }).conversation.id;
    const workChain = createWork(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convChain }, "同轮成片样稿");
    const audioChain = await seedUploadedAudio(harness, root, convChain, durationMs, "chain-voice.wav");
    const videoBlob = await harness.blobs.persistFromFileAsync(OWNER_ID, convChain, mp4Path, "video/mp4", 7000);
    let chainCalls = 0;
    let renderToolError = "";
    let chainedSubRevId = "";
    harness.host.faux!.setResponses([
      () => {
        chainCalls += 1;
        return fauxAssistantMessage([
          fauxToolCall("create_subtitles", {
            workId: workChain.id,
            source: { artifactId: audioChain.artifactId, revisionId: audioChain.revisionId },
            stylePreset: "clean_bottom",
          }),
        ]);
      },
      ctx => {
        chainCalls += 1;
        const subMsg = ctx.messages
          .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "create_subtitles")
          .at(-1)!;
        assert.equal(subMsg.isError, false);
        const subText = subMsg.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map(b => b.text).join("");
        const parsed = JSON.parse(subText.slice(subText.indexOf("{"))) as {
          artifact: { artifactId: string; revisionId: string };
        };
        chainedSubRevId = parsed.artifact.revisionId;
        const audioSource = {
          kind: "artifact_revision" as const,
          artifactId: audioChain.artifactId,
          revisionId: audioChain.revisionId,
          digest: audioChain.digest,
        };
        // 同轮 create_subtitles 不再强制 terminate: true 抢停后，Pi 可直接继续调用 render_project(draft)
        // 出初剪成片草稿，同时保留该待审字幕的未认可草稿态（不伪造审批记录）。
        return fauxAssistantMessage([
          fauxToolCall("render_project", {
            workId: workChain.id,
            title: "初剪成片草稿",
            scope: "同轮生成待审字幕后直出初剪草稿成片",
            purpose: "draft",
            inputSources: [audioSource],
            reviewInputs: [],
            operations: [{
              operationId: "mix",
              outputSlot: "final",
              inputs: [
                { kind: "blob", blobId: videoBlob.id, digest: videoBlob.digest },
                audioSource,
              ],
              parameters: {
                assembly: "mixed_concat",
                format: "mp4",
                width: 1280,
                height: 720,
                fps: 24,
                segmentIds: ["seg-1"],
                segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs, originalGain: 0 }],
                narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
              },
              target: {
                group: { mode: "create", key: "final-video", title: "成片", nextIntent: null },
                item: { mode: "create", key: "video", label: "初剪成片草稿", role: "video", required: true },
              },
            }],
          } as never),
        ]);
      },
      ctx => {
        chainCalls += 1;
        const renderMsg = ctx.messages
          .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "render_project")
          .at(-1)!;
        if (renderMsg.isError) {
          renderToolError = renderMsg.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map(b => b.text).join("");
        }
        return fauxAssistantMessage("已同轮生成待审字幕草稿并绑定提交初剪渲染。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convChain, {
      commandId: "cmd-sub-chain-1",
      text: "请先生成同步字幕，并直接绑定该待审字幕渲染一版初剪草稿成片。",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
      uploads: [{ artifactId: audioChain.artifactId, revisionId: audioChain.revisionId }],
    });
    await waitIdle(harness.db, convChain);
    assert.equal(renderToolError, "", `同轮串联 render_project 不应报错: ${renderToolError}`);
    assert.equal(chainCalls, 3, "同轮应无缝完成 create_subtitles -> render_project(draft) -> 自然回复三步闭环");
    assert.ok(chainedSubRevId, "应产出真实字幕修订");
    const chainedRuns = harness.db.prepare("SELECT id, state FROM production_runs WHERE conversation_id = ?").all(convChain) as Array<{ id: string; state: string }>;
    assert.equal(chainedRuns.length, 1, "同轮应成功受理 1 条带待审字幕的草稿渲染任务");
  });

});
