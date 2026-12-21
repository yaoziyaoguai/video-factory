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
import {
  buildSubtitleApproveAndContinueButtonText,
  buildSubtitleContinueButtonText,
  COMPOSE_SUBTITLED_AUDIO_TOOL_NAME,
  SUBTITLE_FROM_UPLOAD_TOOL_NAME,
} from "../src/server/agent/subtitle-shortcut.js";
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

  const registerShortcutTools = options.registerShortcutTools ?? true;
  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const built = buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(skill => skill.baseDir),
    });

    const filtered = registerShortcutTools
      ? built
      : built.filter(tool => tool.name !== SUBTITLE_FROM_UPLOAD_TOOL_NAME && tool.name !== COMPOSE_SUBTITLED_AUDIO_TOOL_NAME);

    return filtered.map(tool => {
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
      if (tool.name === COMPOSE_SUBTITLED_AUDIO_TOOL_NAME && options.onComposeSubtitledAudio) {
        return {
          ...tool,
          execute: async (toolCallId, params, signal, onUpdate, ctx) => {
            const active = holder.current!;
            const res = await options.onComposeSubtitledAudio!({
              db,
              blobs,
              production,
              active,
              args: (params ?? {}) as Record<string, unknown>,
              signal,
              onUpdate: onUpdate as never,
              realExecute: () => tool.execute(toolCallId, params, signal, onUpdate, ctx),
            });
            if ("useReal" in res) return res.realResult as Awaited<ReturnType<ToolDefinition["execute"]>>;
            return {
              content: [{ type: "text" as const, text: `本地渲染已受理：${JSON.stringify({ runId: res.runId, state: "queued" })}` }],
              details: { runId: res.runId, workId: res.workId },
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
  const continueText = buildSubtitleContinueButtonText(item.label, v2.revisionNumber);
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
    text: buildSubtitleApproveAndContinueButtonText(item.label, v2.revisionNumber),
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
    assert.equal(formatDownloadProgressLabel("compose_subtitled_audio", zero), "下载素材并准备合成（已连接）");

    const unknownTotal = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 2 * 1024 * 1024 } } })!;
    assert.equal(formatDownloadProgressLabel("import_material", unknownTotal), "导入素材（已下载 2.0 MB）");

    const p1 = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 1_000_000, totalBytes: 10_000_000 } } })!;
    const p2Small = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 1_200_000, totalBytes: 10_000_000 } } })!;
    const pRegress = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 900_000, totalBytes: 10_000_000 } } })!;
    const pDone = parseVerifiedDownloadProgress({ details: { downloadProgress: { receivedBytes: 10_000_000, totalBytes: 10_000_000 } } })!;

    const l1 = formatDownloadProgressLabel("compose_subtitled_audio", p1);
    assert.equal(shouldEmitDownloadProgress(undefined, p1, l1, 1000), true);
    const state1: DownloadProgressThrottleState = {
      lastEmittedAtMs: 1000,
      lastReceivedBytes: p1.receivedBytes,
      lastPercent: p1.percent,
      lastLabel: l1,
    };
    assert.equal(shouldEmitDownloadProgress(state1, p2Small, formatDownloadProgressLabel("compose_subtitled_audio", p2Small), 1050), false, "250ms 内小幅变化必须节流");
    assert.equal(shouldEmitDownloadProgress(state1, pRegress, formatDownloadProgressLabel("compose_subtitled_audio", pRegress), 2000), false, "乱序倒退字节必须拒绝");
    assert.equal(shouldEmitDownloadProgress(state1, p2Small, formatDownloadProgressLabel("compose_subtitled_audio", p2Small), 1300), true, "超过节流间隔允许更新");
    assert.equal(shouldEmitDownloadProgress(state1, pDone, formatDownloadProgressLabel("compose_subtitled_audio", pDone), 1020), true, "达到精确总字节立即放行");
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

describe("Pi 原生工具收窄、下载进度与渲染快收尾受控集成回归", () => {
  test("1. 首轮单音频上传快捷路径（真实 subtitle_from_upload）：收窄为唯一工具、1 次模型请求快收尾，下轮普通对话零额外捷径查询且恢复完整工具", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-upload-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    const harness = await buildFastTurnHarness(t, root);

    const origPrepare = harness.db.prepare.bind(harness.db);
    let shortcutOrLocalRenderQueryExecutions = 0;
    const isShortcutOrLocalRenderSql = (sql: string): boolean => (
      (sql.includes("FROM production_runs") && sql.includes("source_request_id = ?") && sql.includes("proposal_id IS NULL"))
      || (sql.includes("FROM edit_jobs") && sql.includes("state IN ('queued', 'running', 'ready')"))
      || (sql.includes("FROM director_continuations") && sql.includes("continuation_request_id = ?") && sql.includes("armed_on_proposal"))
    );
    harness.db.prepare = ((sql: string) => {
      const prepared = origPrepare(sql);
      if (isShortcutOrLocalRenderSql(sql)) {
        const origGet = prepared.get.bind(prepared);
        const origAll = prepared.all.bind(prepared);
        prepared.get = ((...args: unknown[]) => {
          shortcutOrLocalRenderQueryExecutions += 1;
          return origGet(...args);
        }) as typeof prepared.get;
        prepared.all = ((...args: unknown[]) => {
          shortcutOrLocalRenderQueryExecutions += 1;
          return origAll(...args);
        }) as typeof prepared.all;
      }
      return prepared;
    }) as typeof harness.db.prepare;

    const convId = harness.service.createConversation(OWNER_ID, { commandId: "cmd-conv-up", title: "上传快字幕" }).conversation.id;
    const audio = await seedUploadedAudio(harness, root, convId, durationMs, "morning-talk.wav");

    let turn1Tools: string[] = [];
    let turn1System = "";
    let turn1Lead = "";
    let turn2Tools: string[] = [];
    let turn2System = "";
    let turn2Lead = "";
    let modelCalls = 0;

    harness.host.faux!.setResponses([
      ctx => {
        modelCalls += 1;
        turn1Tools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        turn1System = systemGuidanceOf(ctx);
        turn1Lead = ctx.messages[0]?.role === "system" ? getSystemMessageText(ctx.messages[0]) : "";
        return fauxAssistantMessage([fauxToolCall(SUBTITLE_FROM_UPLOAD_TOOL_NAME, { stylePreset: "clean_bottom" })]);
      },
      ctx => {
        modelCalls += 1;
        turn2Tools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        turn2System = systemGuidanceOf(ctx);
        turn2Lead = ctx.messages[0]?.role === "system" ? getSystemMessageText(ctx.messages[0]) : "";
        return fauxAssistantMessage("第二轮普通对话已恢复完整能力。");
      },
    ]);

    try {
      await harness.service.sendMessage(OWNER_ID, convId, {
        commandId: "cmd-upload-sub-1",
        text: "请给这段音频生成一版中文字幕草稿，保留原话，给我校对。",
        mode: "new",
        target: null,
        skillId: null,
        proposalRef: null,
        steerRequestId: null,
        uploads: [{ artifactId: audio.artifactId, revisionId: audio.revisionId }],
      });
      await waitIdle(harness.db, convId);

      assert.equal(modelCalls, 1, "单上传纯字幕捷径必须在 1 次模型请求内经 Pi terminate 收尾");
      assert.ok(shortcutOrLocalRenderQueryExecutions > 0, "正控校验：上传快捷路径确实执行了捷径核验查询");
      assert.deepEqual(turn1Tools, [SUBTITLE_FROM_UPLOAD_TOOL_NAME], "首轮活动工具集必须收窄为仅 subtitle_from_upload，避免 read/bash/start_work");
      assert.ok(turn1Lead.length > 0 && turn1Lead.length < 700, `上传捷径系统指引应精简，实际=${turn1Lead.length}`);
      for (const disabled of ["start_work", "deliver_artifacts", "update_work_memory", "inspect_shot_candidates", "search_materials", "read_skill_file", "<available_skills>"]) {
        assert.equal(turn1Lead.includes(disabled), false, `上传捷径系统指引不得引导停用动作 ${disabled}`);
      }
      assert.match(turn1System, /\[frame-turn-guidance\]/, "hint 必须通过 system 消息注入");
      assert.match(turn1System, /subtitle_from_upload/);

      const turn1Reply = harness.db.prepare(
        "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
      ).get(convId) as { text: string };
      assert.match(turn1Reply.text, /字幕 v1 已生成，共 5 条/);

      // 下一无 uploads/reviewContext 普通回合：验证（含 stmt 缓存复用在内）不触发任何额外 shortcut/render 查询且恢复完整工具不暴露捷径工具
      shortcutOrLocalRenderQueryExecutions = 0;
      await harness.service.sendMessage(OWNER_ID, convId, {
        commandId: "cmd-next-normal-1",
        text: "接下来帮我聊聊视频节奏怎么安排。",
        mode: "new",
        target: null,
        skillId: null,
        proposalRef: null,
        steerRequestId: null,
      });
      await waitIdle(harness.db, convId);
    } finally {
      harness.db.prepare = origPrepare;
    }

    assert.equal(modelCalls, 2);
    assert.equal(shortcutOrLocalRenderQueryExecutions, 0, "无 uploads/reviewContext 的普通对话不得执行额外捷径或渲染轮询查询");
    assert.ok(turn2Tools.includes("read_work") && turn2Tools.includes("render_project"), "下轮必须恢复普通工具");
    assert.equal(turn2Tools.includes(SUBTITLE_FROM_UPLOAD_TOOL_NAME), false, "普通回合绝不能暴露 subtitle_from_upload");
    assert.equal(turn2Tools.includes(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME), false, "普通回合绝不能暴露 compose_subtitled_audio");
    assert.match(turn2Lead, /start_work.*deliver_artifacts.*<available_skills>/s, "捷径后的普通回合必须恢复完整系统指引与技能目录");
    assert.doesNotMatch(turn2System, /\[frame-turn-guidance\]/, "下轮不得残留上轮捷径 hint");
  });

  test("2. 认可字幕继续快捷路径：收窄为 search_materials + compose_subtitled_audio、安全整数下载进度节流脱敏、收尾按实时 succeeded / failed / queued 状态准确交付", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-continue-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    const mp4Path = path.join(root, "bg-7s.mp4");
    const videoBytes = await makeSyntheticMp4(mp4Path, 7);

    let continueScenario: "succeeded" | "failed" | "real_stream" = "succeeded";
    let seeded!: Awaited<ReturnType<typeof seedApprovedSubtitleContinueState>>;
    const harness = await buildFastTurnHarness(t, root, {
      videoBytes,
      onComposeSubtitledAudio: async ({ active, onUpdate, realExecute }) => {
        if (continueScenario === "real_stream") {
          const realResult = await realExecute();
          return { useReal: true, realResult };
        }
        // 发送浮点、负数、超量、正常字节、节流小幅变化、倒退字节、敏感额外字段与精确 100%，验证严格过滤与节流。
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: 0.5, totalBytes: 100 } } });
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: -5, totalBytes: 100 } } });
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: 11_000_000, totalBytes: 10_000_000 } } });
        onUpdate?.({
          content: [],
          details: { downloadProgress: { receivedBytes: 1_000_000, totalBytes: 10_000_000 }, secretUrl: "https://private.example/token=xyz" },
        });
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: 1_050_000, totalBytes: 10_000_000 } } });
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: 500_000, totalBytes: 10_000_000 } } });
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: 10_000_000, totalBytes: 10_000_000 } } });

        const admitted = await admitLocalRenderForTest(harness, active, seeded, durationMs, "清晨口播成片");
        if (continueScenario === "succeeded") {
          markRunSucceededWithOutput(harness, active.conversationId, seeded.workId, admitted.runId, seeded.videoBlob.id, durationMs, "清晨口播成片");
        } else if (continueScenario === "failed") {
          harness.db.prepare("UPDATE production_runs SET state = 'failed', issue_json = ? WHERE id = ?")
            .run(JSON.stringify({ code: "PROVIDER_FAILED", message: "raw stderr /Users/secret/local.mp4 https://token.example/a" }), admitted.runId);
        }
        return admitted;
      },
    });

    // Subcase 2a: succeeded before closeout
    const convA = harness.service.createConversation(OWNER_ID, { commandId: "cmd-cont-a", title: "续剪成功" }).conversation.id;
    seeded = await seedApprovedSubtitleContinueState(harness, root, convA, durationMs, mp4Path);
    let capturedToolsA: string[] = [];
    let modelCallsA = 0;
    harness.host.faux!.setResponses([
      ctx => {
        modelCallsA += 1;
        capturedToolsA = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        return fauxAssistantMessage([fauxToolCall("search_materials", { query: "morning coffee", kind: "video", limit: 3, workId: seeded.workId })]);
      },
      ctx => {
        modelCallsA += 1;
        return fauxAssistantMessage([fauxToolCall(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, { candidateIds: [latestSearchCandidateId(ctx)] })]);
      },
      () => {
        modelCallsA += 1;
        return fauxAssistantMessage("后续正常对话仍可无缝续接。");
      },
    ]);

    await harness.service.sendMessage(OWNER_ID, convA, seeded.continueInput);
    await waitIdle(harness.db, convA);

    assert.equal(modelCallsA, 2, "compose_subtitled_audio 成功后必须通过 Pi terminate 零额外模型回合收尾");
    assert.deepEqual(capturedToolsA, [COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, "search_materials"]);
    const replyA = harness.db.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convA) as { text: string };
    assert.match(replyA.text, /「清晨口播成片」v1.*已渲染完成/, "收尾必须反映实时 succeeded 真实最终产物而非旧 queued");
    assert.doesNotMatch(replyA.text, /耐心等待|排队中/);

    const dlEvents = harness.progressEvents.filter(ev => ev.label.startsWith("下载素材并准备合成"));
    assert.equal(dlEvents.length, 2, `期望仅发射首帧 10% 与精确 100% 两条下载进度，实得: ${JSON.stringify(dlEvents.map(e => e.label))}`);
    assert.match(dlEvents[0]!.label, /10%/);
    assert.match(dlEvents[1]!.label, /100%/);
    assert.equal(dlEvents[0]!.workId, seeded.workId, "下载进度必须绑定到当前作品以便工作台展示");
    assert.ok(dlEvents[0]!.steps?.some(step => step.state === "running" && step.label === dlEvents[0]!.label), "运行中 step 必须同步进度 label");
    for (const ev of dlEvents) {
      assert.doesNotMatch(ev.label, /http|token|private\.example|\/Users/);
    }

    // 下一轮普通对话验证 Pi 历史交替有效与工具恢复
    await harness.service.sendMessage(OWNER_ID, convA, {
      commandId: "cmd-cont-a-next",
      text: "好的，我先看一下成片。",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(harness.db, convA);
    assert.equal(modelCallsA, 3);

    // Subcase 2b: failed before closeout -> 安全呈现失败且不泄漏原始路径/URL
    continueScenario = "failed";
    const convB = harness.service.createConversation(OWNER_ID, { commandId: "cmd-cont-b", title: "续剪失败" }).conversation.id;
    seeded = await seedApprovedSubtitleContinueState(harness, root, convB, durationMs, mp4Path);
    let modelCallsB = 0;
    harness.host.faux!.setResponses([
      () => {
        modelCallsB += 1;
        return fauxAssistantMessage([fauxToolCall("search_materials", { query: "city", kind: "video", limit: 3, workId: seeded.workId })]);
      },
      ctx => {
        modelCallsB += 1;
        return fauxAssistantMessage([fauxToolCall(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, { candidateIds: [latestSearchCandidateId(ctx)] })]);
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convB, seeded.continueInput);
    await waitIdle(harness.db, convB);
    assert.equal(modelCallsB, 2);
    const replyB = harness.db.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convB) as { text: string };
    assert.match(replyB.text, /本地渲染未完成/);
    assert.doesNotMatch(replyB.text, /raw stderr|\/Users\/secret|https:\/\/token\.example/, "失败回复不得回显原始容器错误/路径/URL");
    assert.doesNotMatch(replyB.text, /已渲染完成/);

    // Subcase 2c: real pi-tools compose_subtitled_audio 流式下载 + 非时态受理提示（queued）
    continueScenario = "real_stream";
    harness.progressEvents.length = 0;
    const convC = harness.service.createConversation(OWNER_ID, { commandId: "cmd-cont-c", title: "真实流式续剪" }).conversation.id;
    seeded = await seedApprovedSubtitleContinueState(harness, root, convC, durationMs, mp4Path);
    let modelCallsC = 0;
    harness.host.faux!.setResponses([
      () => {
        modelCallsC += 1;
        return fauxAssistantMessage([fauxToolCall("search_materials", { query: "forest", kind: "video", limit: 3, workId: seeded.workId })]);
      },
      ctx => {
        modelCallsC += 1;
        return fauxAssistantMessage([fauxToolCall(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, { candidateIds: [latestSearchCandidateId(ctx)] })]);
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convC, seeded.continueInput);
    await waitIdle(harness.db, convC);
    assert.equal(modelCallsC, 2, "真实 compose_subtitled_audio 受理后应零额外模型回合快收尾");
    const replyC = harness.db.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convC) as { text: string };
    assert.match(replyC.text, /已提交本地渲染任务/);
    assert.match(replyC.text, /工作台状态卡为准/);
    assert.doesNotMatch(replyC.text, /已渲染完成/);
    assert.ok(
      harness.progressEvents.some(ev => ev.label.startsWith("下载素材并准备合成")),
      `真实流式下载应经 pi-tools onUpdate 产生下载进度事件，实得: ${JSON.stringify(harness.progressEvents.map(e => e.label))}`,
    );
  });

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

    // 3d) 反例：虽带 intent=continue 与源绑定，但正文附带多目标（「做完另出一条预告并整理清单」）-> 绝不截断，走完整 Pi + 实时投影
    const convMulti = harness.service.createConversation(OWNER_ID, { commandId: "cmd-rp-multi", title: "继续附带多目标" }).conversation.id;
    const seededMulti = await seedApprovedSubtitleContinueState(harness, root, convMulti, durationMs, mp4Path);
    let callsMulti = 0;
    let multiLocalRuns: Array<{ state: string; title: string }> | undefined;
    harness.host.faux!.setResponses([
      () => {
        callsMulti += 1;
        return fauxAssistantMessage([
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededMulti, durationMs, { title: "主片成片", purpose: "production" }) as never),
        ]);
      },
      ctx => {
        callsMulti += 1;
        multiLocalRuns = currentFrameStateOf(ctx)?.currentRequestLocalRuns as Array<{ state: string; title: string }> | undefined;
        return fauxAssistantMessage("主片已提交本地渲染，下面继续为你准备预告方案与清单。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convMulti, {
      ...seededMulti.continueInput,
      commandId: "cmd-rp-multi-send",
      text: `${seededMulti.continueInput.text} 做完另出一条预告并整理清单。`,
    });
    await waitIdle(harness.db, convMulti);
    assert.equal(callsMulti, 2, "带额外多目标的 intent=continue 绝不得被程序截断");
    assert.equal(multiLocalRuns?.length, 1);
    assert.equal(multiLocalRuns?.[0]?.title, "主片成片");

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

  test("4. 中途插话（steer）恢复完整工具、真实停止（stopRequest）、外部换稿（stale_continue）、未装配捷径安全回退与 import_material 进度限定", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-guards-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    const mp4Path = path.join(root, "bg-guards.mp4");
    await makeSyntheticMp4(mp4Path, 7);

    // 4a) 中途 steer：continue 捷径搜索阶段收到插话 -> 立刻恢复完整普通工具集且不残留 shortcut hint
    const searchEntered = latch();
    const releaseSearch = latch();
    const harnessSteer = await buildFastTurnHarness(t, root, {
      onSearchMaterials: async (_args, onUpdate) => {
        onUpdate?.({ content: [], details: { downloadProgress: { receivedBytes: 500_000, totalBytes: 1_000_000 } } });
        searchEntered.release();
        await releaseSearch.ready;
      },
    });
    const convSteer = harnessSteer.service.createConversation(OWNER_ID, { commandId: "cmd-st-c", title: "中途插话" }).conversation.id;
    const seededSteer = await seedApprovedSubtitleContinueState(harnessSteer, root, convSteer, durationMs, mp4Path);
    let step1Tools: string[] = [];
    let step1Lead = "";
    let step2Tools: string[] = [];
    let step2System = "";
    let step2Lead = "";
    harnessSteer.host.faux!.setResponses([
      ctx => {
        step1Tools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        step1Lead = ctx.messages[0]?.role === "system" ? getSystemMessageText(ctx.messages[0]) : "";
        return fauxAssistantMessage([fauxToolCall("search_materials", { query: "tea", kind: "video", limit: 3, workId: seededSteer.workId })]);
      },
      ctx => {
        step2Tools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        step2System = systemGuidanceOf(ctx);
        step2Lead = ctx.messages[0]?.role === "system" ? getSystemMessageText(ctx.messages[0]) : "";
        return fauxAssistantMessage("已收到你的插话要求，先改为讨论方案，暂不合成。");
      },
    ]);
    const sentSteerBase = await harnessSteer.service.sendMessage(OWNER_ID, convSteer, seededSteer.continueInput);
    await searchEntered.ready;
    await harnessSteer.service.sendMessage(OWNER_ID, convSteer, {
      commandId: "cmd-st-followup",
      text: "先别合成了，改成帮我写一段片头文案。",
      mode: "steer",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: sentSteerBase.receipt.requestId,
    });
    releaseSearch.release();
    await waitIdle(harnessSteer.db, convSteer);

    assert.deepEqual(step1Tools, [COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, "search_materials"]);
    assert.ok(step1Lead.length > 0 && step1Lead.length < 900, `续作捷径首步系统指引应精简，实际=${step1Lead.length}`);
    for (const disabled of ["start_work", "deliver_artifacts", "read_material_batch", "import_material", "render_project", "read_skill_file", "<available_skills>"]) {
      assert.equal(step1Lead.includes(disabled), false, `续作捷径首步不得引导停用动作 ${disabled}`);
    }
    assert.ok(step2Tools.includes("deliver_artifacts") && step2Tools.includes("read_work"), "插话后必须恢复完整普通工具集");
    assert.equal(step2Tools.includes(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME), false, "插话恢复后不得残留捷径工具");
    assert.match(step2Lead, /start_work.*deliver_artifacts.*<available_skills>/s, "中途 steer 恢复普通后必须立即恢复完整系统指引");
    assert.doesNotMatch(step2System, /\[frame-turn-guidance\]/, "插话后不得残留旧捷径 hint");
    assert.equal(
      harnessSteer.progressEvents.some(ev => ev.label.includes("50%") || ev.label.includes("下载素材")),
      false,
      "search_materials 伪造的 downloadProgress 必须被忽略",
    );

    // 4b) 真实停止（stopRequest）：工具执行期间停止 -> 落 stopped，绝不误报成功
    const stopEntered = latch();
    const releaseStop = latch();
    let seededStop!: Awaited<ReturnType<typeof seedApprovedSubtitleContinueState>>;
    const harnessStop = await buildFastTurnHarness(t, root, {
      onComposeSubtitledAudio: async ({ active }) => {
        stopEntered.release();
        await releaseStop.ready;
        return admitLocalRenderForTest(harnessStop, active, seededStop, durationMs);
      },
    });
    const convStop = harnessStop.service.createConversation(OWNER_ID, { commandId: "cmd-stop-c", title: "真实停止" }).conversation.id;
    seededStop = await seedApprovedSubtitleContinueState(harnessStop, root, convStop, durationMs, mp4Path);
    harnessStop.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("search_materials", { query: "rain", kind: "video", limit: 3, workId: seededStop.workId })]),
      ctx => fauxAssistantMessage([fauxToolCall(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, { candidateIds: [latestSearchCandidateId(ctx)] })]),
    ]);
    const sentStop = await harnessStop.service.sendMessage(OWNER_ID, convStop, seededStop.continueInput);
    await stopEntered.ready;
    harnessStop.service.stopRequest(OWNER_ID, sentStop.receipt.requestId, { commandId: "cmd-stop-now" });
    releaseStop.release();
    await waitIdle(harnessStop.db, convStop);
    const stopState = harnessStop.db.prepare("SELECT state FROM requests WHERE id = ?").pluck().get(sentStop.receipt.requestId);
    assert.equal(stopState, "stopped", "停止请求必须落 stopped，绝不误判 completed");

    // 4c) 外部换稿（v2 -> v3）导致 stale_continue：写操作前立即中止，零渲染 run
    let seededStale!: Awaited<ReturnType<typeof seedApprovedSubtitleContinueState>>;
    const harnessStale = await buildFastTurnHarness(t, root, {
      onSearchMaterials: async () => {
        const v2Rev = harnessStale.service.readRevision(OWNER_ID, seededStale.subV2.artifactId, seededStale.subV2.revisionId);
        assert.equal(v2Rev.content.format, "subtitles");
        editSubtitles(
          harnessStale.db,
          () => "2026-12-20T09:02:00.000Z",
          getArtifactRow(harnessStale.db, OWNER_ID, seededStale.subV2.artifactId)!,
          {
            commandId: "cmd-external-v3",
            expectedRevision: 2,
            baseRevisionId: seededStale.subV2.revisionId,
            stylePreset: "clean_bottom",
            cues: v2Rev.content.cues.map((c, i) => i === 0 ? { ...c, text: "外部新改稿v3" } : c) as SubtitleCues,
          },
        );
      },
      onComposeSubtitledAudio: async () => {
        throw new Error("stale_continue 后绝不应进入 compose_subtitled_audio");
      },
    });
    const convStale = harnessStale.service.createConversation(OWNER_ID, { commandId: "cmd-stale-c", title: "外部换稿" }).conversation.id;
    seededStale = await seedApprovedSubtitleContinueState(harnessStale, root, convStale, durationMs, mp4Path);
    harnessStale.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("search_materials", { query: "sky", kind: "video", limit: 3, workId: seededStale.workId })]),
      ctx => fauxAssistantMessage([fauxToolCall(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, { candidateIds: [latestSearchCandidateId(ctx)] })]),
    ]);
    const sentStale = await harnessStale.service.sendMessage(OWNER_ID, convStale, seededStale.continueInput);
    await waitIdle(harnessStale.db, convStale);
    const staleState = harnessStale.db.prepare("SELECT state FROM requests WHERE id = ?").pluck().get(sentStale.receipt.requestId);
    assert.equal(staleState, "stopped", "外部换稿后必须以 stale_continue 停止");
    const staleRuns = harnessStale.db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convStale);
    assert.equal(staleRuns, 0, "stale_continue 绝不能创建任何渲染运行");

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

  test("5. 一步「认可并继续」经真实 AgentExecutor 入口：命中 activeShortcut 与后备快收尾；带其他要求不抢先收尾；失败重试续走快路径；纯认可零调用", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-fast-approve-continue-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { durationMs } = await setupStubAsr(t, root);
    const mp4Path = path.join(root, "bg-ac.mp4");
    const videoBytes = await makeSyntheticMp4(mp4Path, 7);

    const harness = await buildFastTurnHarness(t, root, {
      videoBytes,
      onComposeSubtitledAudio: async ({ realExecute }) => {
        const realResult = await realExecute();
        return { useReal: true, realResult };
      },
    });

    // 5a) 单音频字幕一步 approve_and_continue 经真实 executor 入口：触发 hasShortcutTrigger -> activeShortcut 收窄工具 -> 2 次请求快收尾
    const convShortcut = harness.service.createConversation(OWNER_ID, { commandId: "cmd-ac-sc-conv", title: "一步快路径" }).conversation.id;
    const seededSc = await seedApprovedSubtitleContinueState(harness, root, convShortcut, durationMs, mp4Path, { approve: false });
    let scTools: string[] = [];
    let scGuidance = "";
    let scCalls = 0;
    let scNextTools: string[] = [];
    harness.host.faux!.setResponses([
      ctx => {
        scCalls += 1;
        scTools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        scGuidance = systemGuidanceOf(ctx);
        return fauxAssistantMessage([fauxToolCall("search_materials", { query: "sunrise", kind: "video", limit: 3, workId: seededSc.workId })]);
      },
      ctx => {
        scCalls += 1;
        return fauxAssistantMessage([fauxToolCall(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, { candidateIds: [latestSearchCandidateId(ctx)] })]);
      },
      ctx => {
        scCalls += 1;
        scNextTools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        return fauxAssistantMessage("后续普通对话已恢复完整工具集。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convShortcut, seededSc.approveAndContinueInput);
    await waitIdle(harness.db, convShortcut);
    assert.equal(scCalls, 2, "一步认可并继续经真实 executor 入口命中 activeShortcut 后，应在 compose_subtitled_audio 后零额外回合快收尾");
    assert.deepEqual(scTools, [COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, "search_materials"]);
    assert.match(scGuidance, /\[frame-turn-guidance\]/);
    assert.match(scGuidance, /compose_subtitled_audio/);
    const scReply = harness.db.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convShortcut) as { text: string };
    assert.match(scReply.text, /已提交本地渲染任务/);
    assert.match(scReply.text, /工作台状态卡为准/);

    // 下一普通回合恢复完整工具，无快捷工具残留
    await harness.service.sendMessage(OWNER_ID, convShortcut, {
      commandId: "cmd-ac-sc-next",
      text: "成片出来后提醒我。",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(harness.db, convShortcut);
    assert.equal(scCalls, 3);
    assert.ok(scNextTools.includes("read_work") && scNextTools.includes("render_project"));
    assert.equal(scNextTools.includes(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME), false);

    // 5b) 导演记忆存在约束（activeShortcut 未命中）时，一步 approve_and_continue 经后备分支 resolveRenderFastFinishWorkId 快收尾
    const convFallback = harness.service.createConversation(OWNER_ID, { commandId: "cmd-ac-fb-conv", title: "一步后备快收尾" }).conversation.id;
    const seededFb = await seedApprovedSubtitleContinueState(harness, root, convFallback, durationMs, mp4Path, { approve: false });
    upsertWorkDirectorMemory(harness.db, NOW, { ownerId: OWNER_ID, conversationId: convFallback }, {
      workId: seededFb.workId,
      constraints: ["保持明亮自然色温"],
    });
    let fbTools: string[] = [];
    let fbCalls = 0;
    harness.host.faux!.setResponses([
      ctx => {
        fbCalls += 1;
        fbTools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        const liveConfId = parseCreationState(requireWork(harness.db, OWNER_ID, convFallback, seededFb.workId)).groups[0]!.items[0]!.confirmationId!;
        assert.ok(liveConfId, "一步认可并继续应已在接收事务内写入真实 confirmationId");
        return fauxAssistantMessage([
          fauxToolCall("update_work_memory", { workId: seededFb.workId, constraints: ["片尾留白 0.5 秒"] }),
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededFb, durationMs, {
            title: "一步后备成片",
            purpose: "production",
            confirmationId: liveConfId,
          }) as never),
        ]);
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convFallback, seededFb.approveAndContinueInput);
    await waitIdle(harness.db, convFallback);
    assert.equal(fbCalls, 1, "一步认可并继续在无 activeShortcut 时经后备分支也应 1 次请求快收尾");
    assert.ok(fbTools.includes("render_project") && !fbTools.includes(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME), "存在记忆约束时应走完整 Pi 工具集而非捷径工具");
    assert.ok(readWorkDirectorMemoryRow(harness.db, OWNER_ID, convFallback, seededFb.workId)!.memory.constraints.includes("片尾留白 0.5 秒"));

    // 5c) 反例：一步 approve_and_continue 夹带其他要求 -> 既不进 activeShortcut，也绝不在 render_project 后抢先收尾，完整 Pi 兜底
    const convExtra = harness.service.createConversation(OWNER_ID, { commandId: "cmd-ac-extra-conv", title: "一步带其他要求不截断" }).conversation.id;
    const seededExtra = await seedApprovedSubtitleContinueState(harness, root, convExtra, durationMs, mp4Path, { approve: false });
    let extraTools: string[] = [];
    let extraGuidance = "";
    let extraCalls = 0;
    let extraLocalRuns: Array<{ state: string; title: string }> | undefined;
    harness.host.faux!.setResponses([
      ctx => {
        extraCalls += 1;
        extraTools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        extraGuidance = systemGuidanceOf(ctx);
        const liveConfId = parseCreationState(requireWork(harness.db, OWNER_ID, convExtra, seededExtra.workId)).groups[0]!.items[0]!.confirmationId!;
        return fauxAssistantMessage([
          fauxToolCall("render_project", makeSubtitledRenderProjectArgs(seededExtra, durationMs, {
            title: "主片成片",
            purpose: "production",
            confirmationId: liveConfId,
          }) as never),
        ]);
      },
      ctx => {
        extraCalls += 1;
        extraLocalRuns = currentFrameStateOf(ctx)?.currentRequestLocalRuns as Array<{ state: string; title: string }> | undefined;
        return fauxAssistantMessage("主片已提交，下面继续为你准备预告方案与清单。");
      },
    ]);
    await harness.service.sendMessage(OWNER_ID, convExtra, {
      ...seededExtra.approveAndContinueInput,
      commandId: "cmd-ac-extra-send",
      text: `${seededExtra.approveAndContinueInput.text} 做完另出一条预告并整理清单。`,
    });
    await waitIdle(harness.db, convExtra);
    assert.equal(extraCalls, 2, "带额外要求的一步认可并继续绝不得抢先收尾");
    assert.ok(extraTools.includes("render_project") && !extraTools.includes(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME));
    assert.doesNotMatch(extraGuidance, /\[frame-turn-guidance\]/);
    assert.equal(extraLocalRuns?.length, 1);
    assert.equal(extraLocalRuns?.[0]?.title, "主片成片");

    // 5d) 一步 approve_and_continue 失败后用 rowToMessage 投影重试（review_context_json + 一步原按钮文案）经真实 executor 入口仍命中 activeShortcut；
    //     且纯认可（action=approve）绝不触发继续或任何模型调用。
    const convRetry = harness.service.createConversation(OWNER_ID, { commandId: "cmd-ac-retry-conv", title: "一步失败重试快路径" }).conversation.id;
    const seededRetry = await seedApprovedSubtitleContinueState(harness, root, convRetry, durationMs, mp4Path, { approve: false });
    let retryCalls = 0;
    let retryTools: string[] = [];
    harness.host.faux!.setResponses([
      () => {
        retryCalls += 1;
        throw new Error("simulated provider error on first attempt");
      },
      ctx => {
        retryCalls += 1;
        retryTools = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
        return fauxAssistantMessage([fauxToolCall("search_materials", { query: "ocean", kind: "video", limit: 3, workId: seededRetry.workId })]);
      },
      ctx => {
        retryCalls += 1;
        return fauxAssistantMessage([fauxToolCall(COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, { candidateIds: [latestSearchCandidateId(ctx)] })]);
      },
    ]);
    const firstAttempt = await harness.service.sendMessage(OWNER_ID, convRetry, seededRetry.approveAndContinueInput);
    await waitIdle(harness.db, convRetry);
    assert.equal(retryCalls, 1);
    const failedRow = getMessageRow(harness.db, OWNER_ID, firstAttempt.receipt.messageId)!;
    const projectedFailed = rowToMessage(failedRow);
    assert.equal(projectedFailed.reviewContext?.intent, "continue");
    assert.equal(projectedFailed.reviewContext?.itemId, seededRetry.itemId);

    // 模拟前端 useTurnRetry 重试（只带 projected reviewContext + 原文本，无 reviewConfirmation）
    await harness.service.sendMessage(OWNER_ID, convRetry, {
      commandId: "cmd-ac-retry-2",
      text: projectedFailed.text,
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
      reviewContext: projectedFailed.reviewContext,
    });
    await waitIdle(harness.db, convRetry);
    assert.equal(retryCalls, 3, "失败重试转成精确 continue 后经真实入口命中 activeShortcut 并在 2 步内快收尾");
    assert.deepEqual(retryTools, [COMPOSE_SUBTITLED_AUDIO_TOOL_NAME, "search_materials"]);

    // 纯认可（action=approve）零模型调用，不触发继续
    const convApproveOnly = harness.service.createConversation(OWNER_ID, { commandId: "cmd-ao-conv", title: "纯认可不触发继续" }).conversation.id;
    const seededAo = await seedApprovedSubtitleContinueState(harness, root, convApproveOnly, durationMs, mp4Path, { approve: false });
    let approveOnlyCalls = 0;
    harness.host.faux!.setResponses([
      () => {
        approveOnlyCalls += 1;
        return fauxAssistantMessage("纯认可绝不应触发模型调用。");
      },
    ]);
    const aoRes = await harness.service.sendMessage(OWNER_ID, convApproveOnly, {
      ...seededAo.approveAndContinueInput,
      commandId: "cmd-ao-send",
      reviewConfirmation: {
        workId: seededAo.workId,
        groupId: seededAo.groupId,
        action: "approve",
        items: [{
          itemId: seededAo.itemId,
          source: {
            kind: "artifact_revision",
            artifactId: seededAo.subV2.artifactId,
            revisionId: seededAo.subV2.revisionId,
            digest: seededAo.subV2.digest,
          },
        }],
      },
    });
    await waitIdle(harness.db, convApproveOnly);
    assert.equal(aoRes.receipt.state, "completed");
    assert.equal(approveOnlyCalls, 0, "纯认可绝不得排队或调用模型");
  });
});
