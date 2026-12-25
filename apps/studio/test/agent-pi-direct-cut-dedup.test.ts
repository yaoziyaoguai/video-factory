import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  ContentSourceInput,
  InputRef,
  MediaContent,
  MixedConcatSegments,
  RenderParameters,
  SpeechBoundary,
  SubtitleCues,
  SubtitleTrack,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { readWorkDirectorMemoryRow } from "../src/server/agent/director/work-memory.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeImageFile, probeVideoFile, stereoWav } from "../src/server/agent/media-probe.js";
import {
  AGENT_SYSTEM_PROMPT,
  collectLiveContextVisualKeys,
  visualImageBlockDigest,
} from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { snapshotFor } from "../src/server/agent/production-store.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const defaultSkillsRoot = path.resolve(import.meta.dirname, "../skills");
const FAUX_PROVIDER = "faux-s22-direct-cut";
const FAUX_MODEL = "faux-s22-director-v1";
const FAUX_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_MODEL,
    connectionId: "offline-s22-fixture",
    configurationRevisionId: "s22-direct-cut-test",
  },
  name: "Faux S22 Director",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 Faux 直剪与上下文去重验证",
  isDefault: true,
};
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;
type RevisionMediaRef = Extract<InputRef, { kind: "artifact_revision" }>;
type ToolBlock = { type: string; text?: string; data?: string; mimeType?: string };

async function makePng(outFile: string, color: string, size = "1280x720"): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=0.1`,
    "-frames:v", "1", outFile,
  ]);
  return readFile(outFile);
}

async function makePulsedTalkingVideo(
  outFile: string,
  options: { color: string; durationSec: number; activeWindowsSec: ReadonlyArray<readonly [number, number]>; size?: string; freqHz?: number },
): Promise<Buffer> {
  const size = options.size ?? "1280x720";
  const freq = options.freqHz ?? 260;
  const gate = options.activeWindowsSec.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join("+") || "0";
  const expr = `0.35*(sin(2*PI*${freq}*t)+0.5*sin(2*PI*${freq * 2}*t))*(0.7+0.3*sin(2*PI*5*t))*min(1,${gate})`;
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${options.color}:s=${size}:r=24:d=${options.durationSec.toFixed(2)}`,
    "-f", "lavfi", "-i", `aevalsrc='${expr}':s=16000:d=${options.durationSec.toFixed(2)}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outFile,
  ]);
  return readFile(outFile);
}

async function makeSilentBroll(outFile: string, durationSec: number): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=640x360:r=24:d=${durationSec.toFixed(2)}`,
    "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", outFile,
  ]);
  return readFile(outFile);
}

async function makePulsedDubMp3(
  outFile: string,
  durationSec: number,
  activeWindowsSec: ReadonlyArray<readonly [number, number]>,
): Promise<Buffer> {
  const gate = activeWindowsSec.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join("+") || "0";
  const expr = `0.35*(sin(2*PI*300*t)+0.5*sin(2*PI*600*t))*(0.7+0.3*sin(2*PI*5*t))*min(1,${gate})`;
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `aevalsrc='${expr}':s=16000:d=${durationSec.toFixed(2)}`,
    "-c:a", "libmp3lame", "-b:a", "64k", outFile,
  ]);
  return readFile(outFile);
}

function seedMedia(
  runtime: AgentRuntime,
  owner: string,
  convId: string,
  workId: string | null,
  title: string,
  bytes: Buffer,
  mimeType: "video/mp4" | "image/png" | "audio/mpeg",
  durationMs: number | null,
  now: string,
  dub?: MediaContent["dub"],
): { artifactId: string; revisionId: string; blobId: string; digest: string; blobDigest: string; ref: RevisionMediaRef; sourceRef: ContentSourceInput } {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist(owner, convId, bytes, mimeType, durationMs);
  const kind = mimeType.startsWith("image/") ? "image" : mimeType.startsWith("audio/") ? "audio" : "video";
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, owner, title, kind, workId, nextSeq(runtime.database, "artifacts", convId), now, now);
  const art = getArtifactRow(runtime.database, owner, artifactId)!;
  const content: MediaContent = { format: "media", blobId: blob.id, mimeType, durationMs, ...(dub ? { dub } : {}) };
  const rev = insertRevision(runtime.database, now, art, null, { title, kind, content }, null, "user_upload");
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  const ref: RevisionMediaRef = { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest };
  return { artifactId, revisionId: rev.id, blobId: blob.id, digest: rev.digest, blobDigest: blob.digest, ref, sourceRef: ref };
}

async function waitTurnIdle(runtime: AgentRuntime, owner: string, convId: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = runtime.database.prepare(
      "SELECT COUNT(*) AS cnt FROM requests WHERE owner_id=? AND conversation_id=? AND state IN ('queued','running')",
    ).get(owner, convId) as { cnt: number };
    if (row.cnt === 0) return;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error("等待 Pi 回合结束超时");
}

async function waitRunSucceeded(runtime: AgentRuntime, runId: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (runtime.worker) await runtime.worker.pollOnce();
    const row = runtime.database.prepare("SELECT state, issue_json FROM production_runs WHERE id=?").get(runId) as {
      state: string;
      issue_json: string | null;
    } | undefined;
    if (row?.state === "succeeded") return;
    if (row?.state === "failed" || row?.state === "cancelled") {
      throw new Error(`本地渲染失败: ${row.state} ${row.issue_json ?? ""}`);
    }
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error("等待本地渲染完成超时");
}

function lastToolResult(ctx: TranscriptContext, toolName?: string) {
  const list = ctx.messages.filter(
    (m): m is Extract<(typeof ctx.messages)[number], { role: "toolResult" }> =>
      m.role === "toolResult" && (!toolName || m.toolName === toolName),
  );
  return list.at(-1);
}

test("S22-2 1. 离线真实 SDK 编排对比：普通授权混剪可见画面后直剪 render_project，省往返与机械抄收据且服务端按选定时间线出真片", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-direct-cut-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const now = "2026-12-21T10:00:00.000Z";
  const owner = "local-owner";
  const catalog = { [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() };
  runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_MODEL] } },
    models: [FAUX_ENTRY],
    defaultModelId: FAUX_MODEL,
    clock: () => now,
    media: {
      autoStart: true,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => now, { workRoot: path.join(dir, "worker") }),
        catalog: () => catalog,
        models: () => [],
      }),
    },
  });

  const refPng = await makePng(path.join(dir, "ref.png"), "0x1d4ed8", "640x360");
  const wrongVid = await makePulsedTalkingVideo(path.join(dir, "wrong.mp4"), {
    color: "0xdc2626", durationSec: 6, activeWindowsSec: [[0.8, 2.0], [2.4, 4.2]], size: "640x360", freqHz: 220,
  });
  const rightVid = await makePulsedTalkingVideo(path.join(dir, "right.mp4"), {
    color: "0x1d4ed8", durationSec: 6, activeWindowsSec: [[0.85, 2.0], [2.4, 4.2]], size: "640x360", freqHz: 280,
  });
  const brollVid = await makeSilentBroll(path.join(dir, "broll.mp4"), 3);
  const dubMp3 = await makePulsedDubMp3(path.join(dir, "dub.mp3"), 5.0, [[0.18, 1.4], [1.8, 3.8]]);

  const setupWork = (title: string) => {
    const convId = runtime!.service.createConversation(owner, { commandId: newAgentId("cmd"), title }).conversation.id;
    const work = createWork(runtime!.database, now, { ownerId: owner, conversationId: convId }, title);
    const refArt = seedMedia(runtime!, owner, convId, work.id, "主角定妆参考图", refPng, "image/png", null, now);
    const wrongArt = seedMedia(runtime!, owner, convId, work.id, "错人素材.mp4", wrongVid, "video/mp4", 6000, now);
    const rightArt = seedMedia(runtime!, owner, convId, work.id, "对人素材.mp4", rightVid, "video/mp4", 6000, now);
    const brollArt = seedMedia(runtime!, owner, convId, work.id, "展厅空镜.mp4", brollVid, "video/mp4", 3000, now);
    const dubBoundaries: SpeechBoundary[] = [
      { text: "欢迎来到展厅", offsetMs: 180, durationMs: 1200 },
      { text: "一起体验智造产线", offsetMs: 1800, durationMs: 2000 },
    ];
    const dubArt = seedMedia(runtime!, owner, convId, work.id, "旁白配音.mp3", dubMp3, "audio/mpeg", 5000, now, {
      text: "欢迎来到展厅，一起体验智造产线。",
      voice: "zh-CN-XiaoyiNeural",
      rate: "+0%",
      granularity: "word",
      boundaries: dubBoundaries,
    });
    const cues: SubtitleCues = [
      { id: "c1", startMs: 180, endMs: 1380, text: "欢迎来到展厅，" },
      { id: "c2", startMs: 1800, endMs: 3800, text: "一起体验智造产线。" },
    ];
    const subTrack: SubtitleTrack = {
      format: "subtitles",
      source: { artifactId: dubArt.artifactId, revisionId: dubArt.revisionId },
      alignment: "tts_word",
      stylePreset: "clean_bottom",
      words: dubBoundaries,
      cues,
    };
    const subReceipt = registerSubtitle(
      runtime!.database, now, { ownerId: owner, conversationId: convId },
      requireWork(runtime!.database, owner, convId, work.id),
      { artifactId: dubArt.artifactId, revisionId: dubArt.revisionId },
      subTrack, null,
    );
    const st = parseCreationState(requireWork(runtime!.database, owner, convId, work.id));
    const subGroup = st.groups.find(g => g.items.some(i => i.role === "subtitle"))!;
    const subItem = subGroup.items.find(i => i.role === "subtitle")!;
    const approveMsgId = newAgentId("msg");
    insertMessage(runtime!.database, now, {
      id: approveMsgId, ownerId: owner, conversationId: convId, requestId: null, role: "user", kind: "chat",
      state: "completed", text: "认可字幕。", target: null, references: emptyReferences(),
      createdSeq: nextSeq(runtime!.database, "messages", convId),
    });
    recordReviewConfirmation(runtime!.database, now, { ownerId: owner, conversationId: convId }, {
      workId: work.id, groupId: subGroup.id, items: [{ itemId: subItem.id, source: subItem.draft! }], action: "approve",
    }, { kind: "user_message", messageId: approveMsgId });
    return { convId, work, refArt, wrongArt, rightArt, brollArt, dubArt, subReceipt };
  };

  const makeDirectRenderPayload = (s: ReturnType<typeof setupWork>): ToolRenderProject => ({
    workId: s.work.id,
    title: "普通直剪成片",
    scope: "看清画面后直接提交服务端受控混剪",
    purpose: "draft",
    inputSources: [s.rightArt.sourceRef, s.brollArt.sourceRef, s.dubArt.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: `direct-${newAgentId("o")}`,
      outputSlot: "final",
      inputs: [s.rightArt.ref, s.brollArt.ref, s.dubArt.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["talk-1", "tail-short"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4600, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 1200, durationMs: 600, originalGain: 0 },
        ] as MixedConcatSegments,
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
        subtitles: {
          track: { artifactId: s.subReceipt.artifact.artifactId, revisionId: s.subReceipt.artifact.revisionId },
          mode: "burn_in",
        },
      },
      target: finalVideoTarget("普通直剪成片"),
    }],
  });

  // A) 对照基线 1（生产 createAgentRuntime 旧路径：inspect -> update_work_memory 抄收据 -> render_project -> 终答）
  const legacy = setupWork("机械旧链路对照");
  let legacyModelCalls = 0;
  let legacyToolCalls = 0;
  let legacyRunId = "";
  let legacyReceiptId = "";
  let legacyTimeMs = 0;
  let legacyInspectErr = false;
  let legacyMemErr = false;
  let legacyRenderErr = false;
  let legacyRenderText = "";
  runtime.host.faux!.setResponses([
    () => {
      legacyModelCalls++; legacyToolCalls++;
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
        workId: legacy.work.id,
        candidates: [legacy.wrongArt.ref, legacy.rightArt.ref, legacy.brollArt.ref],
        maxFramesPerCandidate: 1,
      }))]);
    },
    ctx => {
      legacyModelCalls++; legacyToolCalls++;
      const res = lastToolResult(ctx, "inspect_shot_candidates");
      legacyInspectErr = !res || Boolean(res.isError);
      const textBlock = res?.content.find(b => b.type === "text") as { text: string } | undefined;
      if (textBlock && !legacyInspectErr) {
        const parsed = JSON.parse(textBlock.text) as {
          candidates: Array<{ receiptId: string; sampledFrames: Array<{ timeMs: number }> }>;
        };
        legacyReceiptId = parsed.candidates[1]!.receiptId;
        legacyTimeMs = parsed.candidates[1]!.sampledFrames[0]!.timeMs;
      }
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId: legacy.work.id,
        shotDecisions: [{
          shotLabel: "主镜",
          receiptId: legacyReceiptId,
          artifactId: legacy.rightArt.artifactId,
          revisionId: legacy.rightArt.revisionId,
          digest: legacy.rightArt.digest,
          checkedTimesMs: [legacyTimeMs],
          verdict: "selected",
          rationale: "机械抄收据对照",
        }],
      }))]);
    },
    ctx => {
      legacyModelCalls++; legacyToolCalls++;
      const memRes = lastToolResult(ctx, "update_work_memory");
      legacyMemErr = !memRes || Boolean(memRes.isError);
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(makeDirectRenderPayload(legacy)))]);
    },
    ctx => {
      legacyModelCalls++;
      const renderRes = lastToolResult(ctx, "render_project");
      legacyRenderErr = !renderRes || Boolean(renderRes.isError);
      legacyRenderText = (renderRes?.content.find(b => b.type === "text") as { text: string } | undefined)?.text ?? "";
      legacyRunId = /"runId":"([^"]+)"/.exec(legacyRenderText)?.[1] ?? "";
      return fauxAssistantMessage("机械对照完成。");
    },
  ]);
  await runtime.service.sendMessage(owner, legacy.convId, {
    commandId: newAgentId("cmd"),
    text: "请看画面对照参考图选对主角镜头，自动剪成完整成片并加同步字幕，不要选错人。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, legacy.convId);
  assert.equal(legacyInspectErr, false);
  assert.equal(legacyMemErr, false);
  assert.equal(legacyRenderErr, false, legacyRenderText);
  assert.ok(legacyRunId, `机械对照应受理渲染: ${legacyRenderText}`);
  await waitRunSucceeded(runtime, legacyRunId);

  // A2) 对照基线 2（含 plan_mixed_cut 全量装配的 PiRuntimeHost SDK 会话：inspect -> update_work_memory -> plan_mixed_cut -> render_project -> 终答）
  const fullLegacy = setupWork("全工具机械旧链路对照");
  const fullSelection = await runtime.host.modelForBinding(FAUX_ENTRY.binding);
  const fullTurnMsgId = newAgentId("msg");
  const fullTurnReqId = newAgentId("req");
  const fullPromptText = "请看画面对照参考图选对主角镜头，自动剪成完整成片并加同步字幕，不要选错人。";
  insertMessage(runtime.database, now, {
    id: fullTurnMsgId, ownerId: owner, conversationId: fullLegacy.convId, requestId: fullTurnReqId,
    role: "user", kind: "chat", state: "completed", text: fullPromptText,
    target: null, references: emptyReferences(), createdSeq: nextSeq(runtime.database, "messages", fullLegacy.convId),
  });
  insertQueuedRequest(runtime.database, now, {
    id: fullTurnReqId, ownerId: owner, conversationId: fullLegacy.convId, commandId: newAgentId("cmd"),
    messageId: fullTurnMsgId, text: fullPromptText, target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(runtime.database, fullLegacy.convId),
  });
  runtime.database.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(fullTurnReqId);
  const fullHolder = {
    current: {
      actorId: owner,
      conversationId: fullLegacy.convId,
      requestId: fullTurnReqId,
      executionEpoch: 1,
      target: null,
      actionSourceMessageId: fullTurnMsgId,
    },
  };
  const fullBt = new BusinessTools(runtime.database, () => now, () => catalog, undefined, runtime.production!.blobs, undefined, runtime.production);
  const fullTools = buildAgentTools(fullHolder, fullBt, { blobs: runtime.production!.blobs });
  const { session: fullSession } = await runtime.host.openConversationSession(
    fullLegacy.convId, "s1", fullTools, fullTools.map(tool => tool.name), fullSelection,
  );
  t.after(() => fullSession.dispose());
  let fullLegacyModelCalls = 0;
  let fullLegacyToolCalls = 0;
  let fullLegacyPlanOk = false;
  let fullLegacyRenderRunId = "";
  let fullReceiptId = "";
  let fullTimeMs = 0;
  runtime.host.faux!.setResponses([
    () => {
      fullLegacyModelCalls++; fullLegacyToolCalls++;
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
        workId: fullLegacy.work.id,
        candidates: [fullLegacy.wrongArt.ref, fullLegacy.rightArt.ref, fullLegacy.brollArt.ref],
        maxFramesPerCandidate: 1,
      }))]);
    },
    ctx => {
      fullLegacyModelCalls++; fullLegacyToolCalls++;
      const res = lastToolResult(ctx, "inspect_shot_candidates")!;
      const parsed = JSON.parse((res.content.find(b => b.type === "text") as { text: string }).text) as {
        candidates: Array<{ receiptId: string; sampledFrames: Array<{ timeMs: number }> }>;
      };
      fullReceiptId = parsed.candidates[1]!.receiptId;
      fullTimeMs = parsed.candidates[1]!.sampledFrames[0]!.timeMs;
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId: fullLegacy.work.id,
        shotDecisions: [{
          shotLabel: "主镜",
          receiptId: fullReceiptId,
          artifactId: fullLegacy.rightArt.artifactId,
          revisionId: fullLegacy.rightArt.revisionId,
          digest: fullLegacy.rightArt.digest,
          checkedTimesMs: [fullTimeMs],
          verdict: "selected",
          rationale: "全工具机械抄收据对照",
        }],
      }))]);
    },
    () => {
      fullLegacyModelCalls++; fullLegacyToolCalls++;
      return fauxAssistantMessage([fauxToolCall("plan_mixed_cut", asJsonArgs({
        workId: fullLegacy.work.id,
        inputs: [fullLegacy.rightArt.ref, fullLegacy.brollArt.ref, fullLegacy.dubArt.ref],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4600, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 1200, durationMs: 600, originalGain: 0 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
        fps: 24, width: 640, height: 360,
      }))]);
    },
    ctx => {
      fullLegacyModelCalls++; fullLegacyToolCalls++;
      const planRes = lastToolResult(ctx, "plan_mixed_cut");
      fullLegacyPlanOk = Boolean(planRes && !planRes.isError);
      const plan = JSON.parse((planRes!.content.find(b => b.type === "text") as { text: string }).text) as {
        recommendedInputs: InputRef[];
        recommendedParameters: Extract<RenderParameters, { assembly: "mixed_concat" }>;
      };
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId: fullLegacy.work.id,
        title: "全工具机械对照成片",
        scope: "plan_mixed_cut 搬运渲染",
        purpose: "draft",
        inputSources: plan.recommendedInputs.filter(r => r.kind === "artifact_revision"),
        reviewInputs: [],
        operations: [{
          operationId: "full-legacy-render",
          outputSlot: "final",
          inputs: plan.recommendedInputs,
          parameters: plan.recommendedParameters,
          target: finalVideoTarget("全工具机械对照成片"),
        }],
      }))]);
    },
    ctx => {
      fullLegacyModelCalls++;
      const renderRes = lastToolResult(ctx, "render_project");
      const txt = (renderRes?.content.find(b => b.type === "text") as { text: string } | undefined)?.text ?? "";
      fullLegacyRenderRunId = /"runId":"([^"]+)"/.exec(txt)?.[1] ?? "";
      return fauxAssistantMessage("全工具机械对照完成。");
    },
  ]);
  await fullSession.prompt(fullPromptText);
  assert.equal(fullLegacyPlanOk, true, "含 plan_mixed_cut 装配时 plan_mixed_cut 应可正常只读测算");
  assert.ok(fullLegacyRenderRunId, "全工具机械对照应成功受理渲染");
  await waitRunSucceeded(runtime, fullLegacyRenderRunId);

  // B) 普通授权直剪（inspect_shot_candidates 看清画面 -> 直接 render_project -> 终答，不抄收据不搬时间线）
  const direct = setupWork("普通授权直剪");
  let directModelCalls = 0;
  let directToolCalls = 0;
  let directRunId = "";
  let directImagesSeen = 0;
  let directGuidanceNote = "";
  let directRenderErr = false;
  let directRenderText = "";
  runtime.host.faux!.setResponses([
    () => {
      directModelCalls++; directToolCalls++;
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
        workId: direct.work.id,
        candidates: [direct.wrongArt.ref, direct.rightArt.ref, direct.brollArt.ref],
        maxFramesPerCandidate: 1,
      }))]);
    },
    ctx => {
      directModelCalls++; directToolCalls++;
      const res = lastToolResult(ctx, "inspect_shot_candidates");
      if (res && !res.isError) {
        directImagesSeen = res.content.filter(b => b.type === "image").length;
        const parsed = JSON.parse((res.content.find(b => b.type === "text") as { text: string }).text) as {
          replenishmentGuidance: { note: string };
        };
        directGuidanceNote = parsed.replenishmentGuidance.note;
      }
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(makeDirectRenderPayload(direct)))]);
    },
    ctx => {
      directModelCalls++;
      const renderRes = lastToolResult(ctx, "render_project");
      directRenderErr = !renderRes || Boolean(renderRes.isError);
      directRenderText = (renderRes?.content.find(b => b.type === "text") as { text: string } | undefined)?.text ?? "";
      directRunId = /"runId":"([^"]+)"/.exec(directRenderText)?.[1] ?? "";
      return fauxAssistantMessage("已看真实画面并直接提交本地混剪成片。");
    },
  ]);

  await runtime.service.sendMessage(owner, direct.convId, {
    commandId: newAgentId("cmd"),
    text: "请看画面对照参考图选对主角镜头，自动剪成完整成片并加同步字幕，不要选错人。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, direct.convId);
  assert.equal(directRenderErr, false, `普通直剪应直接受理: ${directRenderText}`);
  assert.ok(directRunId, "普通直剪必须成功受理渲染");
  await waitRunSucceeded(runtime, directRunId);

  // 量化成本对比验证
  assert.equal(legacyModelCalls, 4, "旧抄收据链路（无 plan_mixed_cut）需 4 次模型调用");
  assert.equal(legacyToolCalls, 3, "旧抄收据链路需 3 次工具调用");
  assert.equal(fullLegacyModelCalls, 5, "全工具旧机械链路（抄收据+搬时间线）需 5 次模型调用");
  assert.equal(fullLegacyToolCalls, 4, "全工具旧机械链路需 4 次工具调用");
  assert.equal(directModelCalls, 3, "普通直剪仅需 3 次模型调用（比旧机械链路 5 次省 40%，比抄收据链路 4 次省 25%）");
  assert.equal(directToolCalls, 2, "普通直剪仅需 2 次工具调用（比旧机械链路 4 次省 50%，比抄收据链路 3 次省 33%）");
  assert.ok(directImagesSeen >= 4, "直剪前已真实接收参考图与 3 条候选低清关键帧");
  assert.match(directGuidanceNote, /可直接调 render_project/, "选镜返回指引应同步收敛");

  // 对照规划建议和直接提交，真实出片必须保留导演选择。
  const frozenDirect = snapshotFor(
    runtime.database,
    runtime.database.prepare("SELECT * FROM production_runs WHERE id=?").get(directRunId) as never,
  ).spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  const submitted = makeDirectRenderPayload(direct).operations[0]!.parameters;
  assert.equal(submitted.assembly, "mixed_concat");
  assert.deepEqual(frozenDirect.segments, submitted.segments);
  assert.deepEqual(frozenDirect.segmentIds, submitted.segmentIds);
  assert.deepEqual(frozenDirect.narration, submitted.narration);
  const advised = snapshotFor(runtime.database,
    runtime.database.prepare("SELECT * FROM production_runs WHERE id=?").get(fullLegacyRenderRunId) as never,
  ).spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
  assert.equal(advised.segments.length, 1, "采纳建议后应吸收 600ms 短尾");
  assert.equal(advised.segments[0]!.durationMs, 5200);
  const seg0 = advised.segments[0]!;
  assert.equal(seg0.kind, "video");
  assert.ok(seg0.startMs >= 300 || (seg0.timeAnchors && seg0.timeAnchors.length >= 2));
  assert.deepEqual(frozenDirect.subtitles?.track, direct.subReceipt.artifact, "服务端应自动绑定已认可字幕轨");

  const outBlobId = (runtime.database.prepare(
    "SELECT output_blob_id FROM production_operations WHERE run_id=? LIMIT 1",
  ).get(directRunId) as { output_blob_id: string }).output_blob_id;
  const outBlob = runtime.production!.blobs.get(owner, outBlobId);
  const probed = await probeVideoFile(runtime.production!.blobs.filePath(outBlob.digest));
  assert.equal(probed.hasAudio, true);
  assert.ok(Math.abs(probed.videoDurationMs - 5200) <= 250, `真实产出 MP4 时长应约 5200ms，实际 ${probed.videoDurationMs}ms`);

  // 严守“不能把看过冒充选好”：直剪未调用 update_work_memory，shotDecisions 仍为空，仅落库 evidenceReceipts
  const directMem = readWorkDirectorMemoryRow(runtime.database, owner, direct.convId, direct.work.id)?.memory;
  assert.ok((directMem?.evidenceReceipts?.length ?? 0) >= 3, "服务端应自动落库取帧收据");
  assert.equal(directMem?.shotDecisions?.length ?? 0, 0, "看过画面绝不自动写入 shotDecisions(selected)");

  // 工具与提示词收敛核查（不隐藏普通工具、提示词与描述一致）
  const bt = new BusinessTools(runtime.database, () => now, () => catalog, undefined, runtime.production!.blobs, undefined, runtime.production);
  const defs = buildAgentTools({ current: null }, bt, { blobs: runtime.production!.blobs });
  const names = new Set(defs.map(d => d.name));
  assert.ok(names.has("update_work_memory") && names.has("plan_mixed_cut") && names.has("inspect_shot_candidates") && names.has("render_project"));
  assert.match(AGENT_SYSTEM_PROMPT, /普通授权混剪看到真实画面后可直接调 render_project/);
  assert.match(defs.find(d => d.name === "render_project")!.description, /普通授权混剪可见真实画面后可直接调用本工具/);
  assert.match(defs.find(d => d.name === "plan_mixed_cut")!.description, /普通授权混剪可见真实画面后可直接调 render_project/);
  assert.match(defs.find(d => d.name === "update_work_memory")!.description, /无需为抄收据机械调用/);
});

test("S22-2 2. 反例门禁守卫：看过不冒充选好（拒选与双向改判）、先给我看方案禁渲染、换稿过期与未看帧拦截", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-guards-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const nowMs = Date.parse("2026-12-21T10:30:00.000Z");
  let tick = 0;
  const clock = () => new Date(nowMs + (++tick) * 1000).toISOString();
  const owner = "local-owner";
  const catalog = { [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() };
  runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_MODEL] } },
    models: [FAUX_ENTRY],
    defaultModelId: FAUX_MODEL,
    clock,
    media: {
      autoStart: true,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, clock, { workRoot: path.join(dir, "worker") }),
        catalog: () => catalog,
        models: () => [],
      }),
    },
  });

  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "守卫反例" }).conversation.id;
  const work = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convId }, "守卫作品");
  const refA = seedMedia(runtime, owner, convId, work.id, "参考图A", await makePng(path.join(dir, "rA.png"), "0x1d4ed8", "640x360"), "image/png", null, clock());
  const clipBad = seedMedia(runtime, owner, convId, work.id, "错人.mp4", await makePulsedTalkingVideo(path.join(dir, "bad.mp4"), {
    color: "0xdc2626", durationSec: 3, activeWindowsSec: [[0.5, 2.0]], size: "640x360",
  }), "video/mp4", 3000, clock());
  const clipOk = seedMedia(runtime, owner, convId, work.id, "对人.mp4", await makePulsedTalkingVideo(path.join(dir, "ok.mp4"), {
    color: "0x1d4ed8", durationSec: 3, activeWindowsSec: [[0.5, 2.0]], size: "640x360",
  }), "video/mp4", 3000, clock());

  const makeRender = (clip: typeof clipBad): ToolRenderProject => ({
    workId: work.id,
    title: "守卫成片",
    scope: "测试守卫",
    purpose: "draft",
    inputSources: [clip.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: `g-${newAgentId("o")}`,
      outputSlot: "final",
      inputs: [clip.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["s1"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2200, originalGain: 1 }],
      },
      target: finalVideoTarget("守卫成片"),
    }],
  });

  // 2a) 只读核验 inspect_shot_candidates 与只读 plan_mixed_cut 给方案放行
  let previewInspectOk = false;
  // 用已登记的静音轨走普通 Pi 参数校验，核对精确选区、零值及明确关闭的避让选项。
  const audio = runtime.production!.blobs.persist(owner, convId, stereoWav(Buffer.alloc(48_000 * 4 * 3)), "audio/wav", 3000);
  const music = {
    inputSlot: 1, sourceStartMs: 320, sourceDurationMs: 2200, timelineStartMs: 0, playDurationMs: 2200,
    repeat: false, gain: 0.25, fadeInMs: 0, fadeOutMs: 150, duckUnderNarration: false,
  };
  const audioMix = { preset: "balanced", duckMusicUnderOriginal: false, cutCrossfadeMs: 0 };
  let previewPlanResult: ReturnType<typeof lastToolResult>;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({ workId: work.id, candidates: [clipOk.ref], maxFramesPerCandidate: 1 }))]),
    ctx => {
      previewInspectOk = Boolean(lastToolResult(ctx, "inspect_shot_candidates") && !lastToolResult(ctx, "inspect_shot_candidates")!.isError);
      return fauxAssistantMessage(fauxToolCall("plan_mixed_cut", asJsonArgs({
        workId: work.id, inputs: [clipOk.ref, { kind: "blob", blobId: audio.id, digest: audio.digest }],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2200, originalGain: 1 }],
        music, audioMix,
      })));
    },
    ctx => {
      previewPlanResult = lastToolResult(ctx, "plan_mixed_cut");
      return fauxAssistantMessage("已核验真实画面并给出只读切点方案，等待确认后再渲染。");
    },
  ]);
  await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"),
    text: "请看画面对照参考图，先给我看混剪方案，先别渲染。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, convId);
  assert.equal(previewInspectOk, true, "只看方案时只读 inspect_shot_candidates 必须正常放行");
  assert.ok(previewPlanResult && !previewPlanResult.isError, JSON.stringify(previewPlanResult?.content));
  const planText = previewPlanResult.content[0];
  assert.ok(planText?.type === "text");
  const { recommendedParameters } = JSON.parse(planText.text);
  assert.deepEqual(recommendedParameters.music, music);
  assert.deepEqual(recommendedParameters.audioMix, audioMix);
  assert.equal(runtime.database.prepare("SELECT 1 FROM production_runs WHERE conversation_id=?").get(convId), undefined);

  // 同步验证在暴露 plan_mixed_cut 的工具层，只看方案时 plan_mixed_cut 正常只读放行
  const previewMsgId = newAgentId("msg");
  const previewReqId = newAgentId("req");
  const previewText = "请看画面对照参考图，先给我看混剪方案，先别渲染。";
  insertMessage(runtime.database, clock(), {
    id: previewMsgId, ownerId: owner, conversationId: convId, requestId: previewReqId,
    role: "user", kind: "chat", state: "completed", text: previewText,
    target: null, references: emptyReferences(), createdSeq: nextSeq(runtime.database, "messages", convId),
  });
  insertQueuedRequest(runtime.database, clock(), {
    id: previewReqId, ownerId: owner, conversationId: convId, commandId: newAgentId("cmd"),
    messageId: previewMsgId, text: previewText, target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(runtime.database, convId),
  });
  runtime.database.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(previewReqId);
  const previewBt = new BusinessTools(runtime.database, clock, () => catalog, undefined, runtime.production!.blobs, undefined, runtime.production);
  const previewPlan = await previewBt.planMixedCut({
    actorId: owner, conversationId: convId, requestId: previewReqId, executionEpoch: 1,
    target: null, actionSourceMessageId: previewMsgId, toolCallId: newAgentId("tc"),
  } as never, {
    workId: work.id,
    inputs: [clipOk.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2200, originalGain: 1 }],
  });
  assert.equal(previewPlan.shotSelectionAudit.status, "verified");
  runtime.database.prepare("UPDATE requests SET state='completed' WHERE id=?").run(previewReqId);

  // 2b) 看过不冒充选好：显式 rejected 后重看 clipBad 刷新收据仍被拦；显式 selected 改判放行；再跨 shotLabel 显式 rejected 再次硬拦
  let badReceiptId = "";
  let badTimeMs = 0;
  let blockedAfterReinspect = false;
  let allowedAfterOverride = false;
  let blockedAfterSecondReject = false;
  let overrideRunId = "";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({ workId: work.id, candidates: [clipBad.ref], maxFramesPerCandidate: 1 }))]),
    ctx => {
      const r = lastToolResult(ctx, "inspect_shot_candidates")!;
      const parsed = JSON.parse((r.content.find(b => b.type === "text") as { text: string }).text) as {
        candidates: Array<{ receiptId: string; sampledFrames: Array<{ timeMs: number }> }>;
      };
      badReceiptId = parsed.candidates[0]!.receiptId;
      badTimeMs = parsed.candidates[0]!.sampledFrames[0]!.timeMs;
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId: work.id,
        shotDecisions: [{
          shotLabel: "主镜",
          receiptId: badReceiptId,
          artifactId: clipBad.artifactId,
          revisionId: clipBad.revisionId,
          digest: clipBad.digest,
          checkedTimesMs: [badTimeMs],
          verdict: "rejected",
          issues: ["wrong_person"],
          rationale: "实测错人淘汰",
        }],
      }))]);
    },
    // 重看一遍 clipBad（刷新收据但未改判）
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
      workId: work.id, candidates: [clipBad.ref], maxFramesPerCandidate: 1, forceRefresh: true,
    }))]),
    // 直接渲染已淘汰素材 -> 必须拦截（绝不把看过冒充选好）
    () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(makeRender(clipBad)))]),
    ctx => {
      const r = lastToolResult(ctx, "render_project")!;
      blockedAfterReinspect = Boolean(r.isError) && /淘汰|wrong_person/.test((r.content[0] as { text?: string })?.text ?? "");
      // 显式改判为 selected
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId: work.id,
        shotDecisions: [{
          shotLabel: "改判镜",
          receiptId: badReceiptId,
          artifactId: clipBad.artifactId,
          revisionId: clipBad.revisionId,
          digest: clipBad.digest,
          checkedTimesMs: [badTimeMs],
          verdict: "selected",
          rationale: "用户确认采用该镜头，显式改判",
        }],
      }))]);
    },
    () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(makeRender(clipBad)))]),
    ctx => {
      const r = lastToolResult(ctx, "render_project")!;
      allowedAfterOverride = !r.isError;
      const txt = (r.content[0] as { text?: string })?.text ?? "";
      overrideRunId = /"runId":"([^"]+)"/.exec(txt)?.[1] ?? "";
      // 再以另一 shotLabel 显式改判为 rejected -> 必须重新拦截（验证双向时序覆盖）
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId: work.id,
        shotDecisions: [{
          shotLabel: "复审镜",
          receiptId: badReceiptId,
          artifactId: clipBad.artifactId,
          revisionId: clipBad.revisionId,
          digest: clipBad.digest,
          checkedTimesMs: [badTimeMs],
          verdict: "rejected",
          issues: ["wrong_wardrobe"],
          rationale: "复审确认服装不符再次淘汰",
        }],
      }))]);
    },
    () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(makeRender(clipBad)))]),
    ctx => {
      const r = lastToolResult(ctx, "render_project")!;
      blockedAfterSecondReject = Boolean(r.isError) && /淘汰|wrong_wardrobe/.test((r.content[0] as { text?: string })?.text ?? "");
      return fauxAssistantMessage("守卫验证完成。");
    },
  ]);

  await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"),
    text: "请看画面对照参考图选镜并混剪成片。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, convId);
  assert.equal(blockedAfterReinspect, true, "重看已淘汰素材绝不能冒充选好绕过门禁");
  assert.equal(allowedAfterOverride, true, "显式 selected 改判应放行");
  assert.equal(blockedAfterSecondReject, true, "显式 selected 后再跨 shotLabel 显式 rejected 必须再次拦截");
  if (overrideRunId) await waitRunSucceeded(runtime, overrideRunId);

  // 2c) 换参考图（换稿）后旧收据立即失效，不重看直接 render_project 必须拦住
  void refA;
  seedMedia(runtime, owner, convId, work.id, "参考图B", await makePng(path.join(dir, "rB.png"), "0x15803d", "640x360"), "image/png", null, clock());
  let staleBlocked = false;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(makeRender(clipOk)))]),
    ctx => {
      const r = lastToolResult(ctx, "render_project")!;
      staleBlocked = Boolean(r.isError) && /过期/.test((r.content[0] as { text?: string })?.text ?? "");
      return fauxAssistantMessage("检测到参考图变更导致旧收据过期。");
    },
  ]);
  await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"),
    text: "参考图已更新，请看画面核对人物并混剪成片。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, convId);
  assert.equal(staleBlocked, true, "换参考图后未重看直接 render_project 必须拦截");
});

test("S27 R4：同版实发源窗只补第九镜，模型收到真帧并再次选择才受理", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "s27-selection-"));
  const now = () => new Date().toISOString();
  const owner = "local-owner";
  const runtime = await createAgentRuntime({
    dataDir: dir, skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_MODEL] } },
    models: [FAUX_ENTRY], defaultModelId: FAUX_MODEL,
    media: { autoStart: false, factory: (db, blobs) => ({
      port: new LocalRenderPort(db, blobs, now, { workRoot: path.join(dir, "worker") }),
      catalog: () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() }), models: () => [],
    }) },
  });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "分段选镜" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "选镜");
  const clip = seedMedia(runtime, owner, convId, work.id, "素材", await makeSilentBroll(path.join(dir, "source.mp4"), 6), "video/mp4", 6000, now());
  seedMedia(runtime, owner, convId, work.id, "参考", await makePng(path.join(dir, "ref.png"), "blue"), "image/png", null, now());
  const segments = Array.from({ length: 9 }, (_, i) => ({
    kind: "video", inputSlot: 0, startMs: i * 600, durationMs: 600, originalGain: 0,
  }));
  const render = () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
    workId: work.id, title: "分段", scope: "本地混剪", purpose: "draft", inputSources: [clip.ref], reviewInputs: [],
    operations: [{ operationId: "assemble", outputSlot: "final", inputs: [clip.ref], target: finalVideoTarget("分段"),
      parameters: { assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
        segmentIds: segments.map((_, i) => "shot-" + i), segments } }],
  }))]);
  const runCount = () => runtime.database.prepare("SELECT count(*) FROM production_runs WHERE conversation_id=?").pluck().get(convId);
  let preview: ReturnType<typeof lastToolResult>, admitted: ReturnType<typeof lastToolResult>, before;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage(fauxToolCall("read_artifact", {
      artifactId: clip.artifactId, revisionId: clip.revisionId,
      frameTimesMs: segments.slice(0, 8).map(seg => seg.startMs + 125),
    })),
    render,
    ctx => {
      preview = lastToolResult(ctx, "render_project");
      before = runCount();
      return render();
    },
    ctx => {
      admitted = lastToolResult(ctx, "render_project");
      return fauxAssistantMessage("已提交。");
    },
  ]);
  await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"), text: "对照参考图选镜并混剪成片。", target: null, skillId: null,
    proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, convId);
  assert.equal(before, 0);
  const textOf = (r: typeof preview) => r?.content.flatMap(b => b.type === "text" ? [b.text] : []).join(" ") ?? "";
  assert.ok(preview && !preview.isError, textOf(preview));
  assert.match(textOf(preview), /尚未受理.*"segmentIndex":8.*t=5100ms/);
  assert.equal(preview.content.filter(block => block.type === "image").length, 1);
  assert.ok(admitted && !admitted.isError, textOf(admitted));
  assert.match(textOf(admitted), /"runId"/);
  assert.equal(runCount(), 1);
});

test("S22-2 3. Pi 实时上下文画面去重：同请求省取图/传图、同批并行投影去重、高清补采/主动重看/换稿/裁剪/摘要/跨会话绝不误用且无隐私落盘", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s22-dedup-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const now = "2026-12-21T11:00:00.000Z";
  const owner = "local-owner";
  const dataDir = path.join(dir, "data");
  const catalog = { [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() };
  runtime = await createAgentRuntime({
    dataDir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_MODEL] } },
    models: [FAUX_ENTRY],
    defaultModelId: FAUX_MODEL,
    clock: () => now,
    media: {
      autoStart: true,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => now, { workRoot: path.join(dir, "worker") }),
        catalog: () => catalog,
        models: () => [],
      }),
    },
  });

  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "上下文去重验证" }).conversation.id;
  const work = createWork(runtime.database, now, { ownerId: owner, conversationId: convId }, "去重作品");
  const ref1Bytes = await makePng(path.join(dir, "ref1.png"), "0x1d4ed8", "1280x720");
  const ref2Bytes = await makePng(path.join(dir, "ref2.png"), "0x15803d", "1280x720");
  const hdVideoBytes = await makePulsedTalkingVideo(path.join(dir, "hd.mp4"), {
    color: "0x2563eb", durationSec: 3, activeWindowsSec: [[0.5, 2.2]], size: "1280x720",
  });
  seedMedia(runtime, owner, convId, work.id, "高清参考图1", ref1Bytes, "image/png", null, now);
  const videoArt = seedMedia(runtime, owner, convId, work.id, "高清素材.mp4", hdVideoBytes, "video/mp4", 3000, now);

  // 3a) 单次请求内验证：
  //   Step1: inspect_shot_candidates (low_512) -> 发参考图 + 视频帧（2 张低清图）
  //   Step2: 再次 inspect_shot_candidates (low_512) -> 同上下文去重，发 0 张图
  //   Step3: inspect_shot_candidates(forceRefresh: true) -> 主动重看，重发 2 张低清图
  //   Step4: read_artifact(frameTimesMs: [1000]) (standard_1280 高清补采!) -> 分辨率不同绝不被低清去重，发 1 张高清图（宽=1280）
  //   Step5: read_artifact(frameTimesMs: [1000, 2000]) -> 1000ms 命中同分辨率上下文复用，仅抽发 2000ms 共 1 张图
  //   Step6: 同批并行两次 read_artifact(frameTimesMs: [500]) -> pi-runtime.ts 投影去重：发给模型的上下文中第二条图像被去重，仅传 1 张图！
  //   Step7: 换稿（插入新参考图2）后再调 inspect_shot_candidates -> 基线变了，绝不误用旧去重，重发真图！
  let step1Images = -1;
  let step2Images = -1;
  let step2Deduped = -1;
  let step3ForceImages = -1;
  let step4HdImages = -1;
  let step4HdWidth = 0;
  let captured: { type: "image"; data: string; mimeType: string } | undefined;
  let step5IncrementalImages = -1;
  let step5Text = "";
  let step6ParallelRenderedImages = -1;
  let step7AfterDraftChangeImages = -1;

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
      workId: work.id, candidates: [videoArt.ref], maxFramesPerCandidate: 1,
    }))]),
    ctx => {
      const r = lastToolResult(ctx, "inspect_shot_candidates")!;
      step1Images = r.content.filter(b => b.type === "image").length;
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
        workId: work.id, candidates: [videoArt.ref], maxFramesPerCandidate: 1,
      }))]);
    },
    ctx => {
      const r = lastToolResult(ctx, "inspect_shot_candidates")!;
      step2Images = r.content.filter(b => b.type === "image").length;
      const parsed = JSON.parse((r.content.find(b => b.type === "text") as { text: string }).text) as {
        cacheStats: { turnImageDeduped: number };
      };
      step2Deduped = parsed.cacheStats.turnImageDeduped;
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
        workId: work.id, candidates: [videoArt.ref], maxFramesPerCandidate: 1, forceRefresh: true,
      }))]);
    },
    ctx => {
      const r = lastToolResult(ctx, "inspect_shot_candidates")!;
      step3ForceImages = r.content.filter(b => b.type === "image").length;
      // 高清补采 read_artifact（standard_1280，与低清 512 严格隔离）
      return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({
        artifactId: videoArt.artifactId, revisionId: videoArt.revisionId, frameTimesMs: [1000],
      }))]);
    },
    ctx => {
      const r = lastToolResult(ctx, "read_artifact")!;
      const imgs = r.content.filter((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image");
      step4HdImages = imgs.length;
      if (imgs[0]) {
        // 先暂存到同步判断外部，借助临时文件或尺寸文本验证分辨率 > 512
        captured = imgs[0];
        step4HdWidth = Buffer.from(imgs[0].data, "base64").length;
      }
      // 增量补帧 [1000, 2000]：1000ms 复用上下文，只抽发 2000ms
      return fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({
        artifactId: videoArt.artifactId, revisionId: videoArt.revisionId, frameTimesMs: [1000, 2000],
      }))]);
    },
    ctx => {
      const r = lastToolResult(ctx, "read_artifact")!;
      step5IncrementalImages = r.content.filter(b => b.type === "image").length;
      step5Text = r.content.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("\n");
      // 同批并行两次 read_artifact([500])：检验 pi-runtime.ts 上下文投影去重
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoArt.artifactId, revisionId: videoArt.revisionId, frameTimesMs: [500] })),
        fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoArt.artifactId, revisionId: videoArt.revisionId, frameTimesMs: [500] })),
      ]);
    },
    ctx => {
      const lastTwo = ctx.messages.filter(m => m.role === "toolResult" && m.toolName === "read_artifact").slice(-2);
      step6ParallelRenderedImages = lastTwo.reduce(
        (sum, m) => sum + (m.content as ToolBlock[]).filter(b => b.type === "image").length,
        0,
      );
      // 模拟同请求中作品参考图换稿，再调 inspect_shot_candidates 必须失效重发真图
      seedMedia(runtime!, owner, convId, work.id, "高清参考图2", ref2Bytes, "image/png", null, now);
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
        workId: work.id, candidates: [videoArt.ref], maxFramesPerCandidate: 1,
      }))]);
    },
    ctx => {
      const r = lastToolResult(ctx, "inspect_shot_candidates")!;
      step7AfterDraftChangeImages = r.content.filter(b => b.type === "image").length;
      return fauxAssistantMessage("上下文去重与反例全链路验证完毕。");
    },
  ]);

  await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"),
    text: "请看画面对照参考图核对这个高清视频素材。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, convId);

  assert.equal(step1Images, 2, "首次 inspect_shot_candidates 应发参考图 + 1 帧低清视频图");
  assert.equal(step2Images, 0, "同请求同版本同授权同时间同分辨率重复调用应发 0 张图");
  assert.ok(step2Deduped >= 2, "应记录 2 张同上下文去重复用");
  assert.equal(step3ForceImages, 2, "主动重看（forceRefresh: true）绝不可被去重吞图");
  assert.equal(step4HdImages, 1, "高清补采 read_artifact(standard_1280) 绝不可被低清(low_512)去重跳过");
  assert.ok(step4HdWidth > 0, "高清补采必须携带真实图像字节");
  assert.equal(step5IncrementalImages, 1, "增量补帧 [1000, 2000] 仅抽发新时刻 2000ms，省去已看 1000ms（1 图 vs 2 图）");
  assert.match(step5Text, /t=1000ms.*直接复用/, "1000ms 应标注直接复用当前上下文");
  assert.equal(step6ParallelRenderedImages, 1, "同批并行重复 read_artifact([500]) 在上下文投影层去重为 1 张图");
  assert.equal(step7AfterDraftChangeImages, 3, "换稿（新增参考图 2）后基线变化，旧去重失效并重发全部真图（2 参考图 + 1 视频帧）");

  // 3b) 模型上下文中的高清图保留原分辨率，JSONL 仅留证据摘要。
  const sessionRoot = path.join(dataDir, "pi-sessions", convId);
  const sessionFile = (await readdir(sessionRoot, { recursive: true })).find(f => f.endsWith(".jsonl"))!;
  const sessionPath = path.join(sessionRoot, sessionFile);
  const rawJsonl = await readFile(sessionPath, "utf8");
  assert.equal(rawJsonl.includes(path.join(dir, "hd.mp4")), false, "持久 JSONL 绝不得泄露源文件路径");
  const disk = SessionManager.open(sessionPath);
  assert.ok(captured);
  assert.equal(rawJsonl.includes(captured.data), false);
  assert.equal(collectLiveContextVisualKeys(disk.buildSessionProjection().messages).size, 0);
  const sm = SessionManager.inMemory(dir, undefined, [disk.getHeader()!, ...disk.getEntries()]);
  const hdRead = sm.getEntries().find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "read_artifact");
  assert.ok(hdRead);
  sm.appendContextEdit(hdRead.id, { content: [captured] });
  const projBefore = sm.buildSessionProjection();
  const liveBefore = collectLiveContextVisualKeys(projBefore.messages);
  assert.ok(liveBefore.size > 0, "当前活跃会话上下文应含真实存活的画面证据键");

  // 检查 step4 高清 read_artifact 图像真实尺寸确实为 1280x720（未降清）
  const hdToolResult = projBefore.messages.find(
    m => m.role === "toolResult" && m.toolName === "read_artifact" && m.content.some(b => b.type === "image"),
  );
  assert.ok(hdToolResult && hdToolResult.role === "toolResult");
  const hdImgBlock = hdToolResult.content.find((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image")!;
  const hdProbeFile = path.join(dir, "step4-probe.img");
  await import("node:fs/promises").then(fs => fs.writeFile(hdProbeFile, Buffer.from(hdImgBlock.data, "base64")));
  const hdFacts = await probeImageFile(hdProbeFile);
  assert.equal(hdFacts.width, 1280, "高清补采分辨率不得被低清化");
  // 验证 details.visualEvidence 只含不可逆短哈希 { k, d }
  const detailsWithVis = hdToolResult.details as { visualEvidence?: Array<{ k: string; d: string }> };
  assert.ok(Array.isArray(detailsWithVis.visualEvidence) && detailsWithVis.visualEvidence.length === 1);
  assert.match(detailsWithVis.visualEvidence[0]!.k, /^[0-9a-f]{24}$/);
  assert.equal(detailsWithVis.visualEvidence[0]!.d, visualImageBlockDigest(hdImgBlock));

  // 3c) 反例：上下文裁剪（context_edit 删掉图片块）与摘要（compaction）后，collectLiveContextVisualKeys 立即失效，绝不误用旧证据！
  const hdEntry = projBefore.entries.find(
    e => e.sourceEntry.type === "message"
      && e.sourceEntry.message.role === "toolResult"
      && e.sourceEntry.message.toolCallId === hdToolResult.toolCallId,
  );
  assert.ok(hdEntry, "应定位到高清 read_artifact 的会话树条目");
  const smTrim = SessionManager.inMemory(dir, undefined, [sm.getHeader()!, ...sm.getEntries()]);
  const hdKey = detailsWithVis.visualEvidence[0]!.k;
  assert.equal(collectLiveContextVisualKeys(smTrim.buildSessionProjection().messages).has(hdKey), true);
  smTrim.appendContextEdit(hdEntry.sourceEntry.id, {
    content: [{ type: "text", text: "图片已被裁剪移除" }],
  });
  assert.equal(
    collectLiveContextVisualKeys(smTrim.buildSessionProjection().messages).has(hdKey),
    false,
    "context_edit 裁剪图片后该证据键绝不可再被视作存活去重",
  );

  const smCompact = sm;
  assert.ok(collectLiveContextVisualKeys(smCompact.buildSessionProjection().messages).size > 0);
  smCompact.appendCompaction("历史消息已摘要压缩", null, 12_000);
  assert.equal(
    collectLiveContextVisualKeys(smCompact.buildSessionProjection().messages).size,
    0,
    "compaction 摘要替换旧消息后存活画面证据键必须归零，后续取图必须重发真图",
  );

  // 3d) 反例：跨会话绝不复用（新建另一会话读同素材 -> 完整发送真图）
  const conv2 = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "另一会话" }).conversation.id;
  const work2 = createWork(runtime.database, now, { ownerId: owner, conversationId: conv2 }, "另一作品");
  const videoArt2 = seedMedia(runtime, owner, conv2, work2.id, "同画面素材.mp4", hdVideoBytes, "video/mp4", 3000, now);
  let crossSessionImages = -1;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({
      artifactId: videoArt2.artifactId, revisionId: videoArt2.revisionId, frameTimesMs: [1000],
    }))]),
    ctx => {
      crossSessionImages = lastToolResult(ctx, "read_artifact")!.content.filter(b => b.type === "image").length;
      return fauxAssistantMessage("跨会话正常发图。");
    },
  ]);
  await runtime.service.sendMessage(owner, conv2, {
    commandId: newAgentId("cmd"),
    text: "请查看视频第 1 秒画面。",
    target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  });
  await waitTurnIdle(runtime, owner, conv2);
  assert.equal(crossSessionImages, 1, "跨会话绝不可复用旧会话去重状态");
});
