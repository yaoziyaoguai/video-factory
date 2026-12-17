import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { getArtifactRow, getRevisionRow, insertRevision } from "../src/server/agent/artifact-store.js";
import type { AgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { requireWork } from "../src/server/agent/creative-work.js";
import { probeAudioOutputFile, probeVideoFile } from "../src/server/agent/media-probe.js";
import { editSubtitles, registerSubtitle, verifyApprovedSubtitlesForRenderWaitUnlock } from "../src/server/agent/subtitle-service.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { CreationBinding, RevisionRef, Target, ToolEditVideo, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const run = promisify(execFile);
const OWNER_ID = "local-owner";
const NOW = "2026-12-16T04:30:00.000Z";

let seq = 0;
const nextCmd = () => `wait-gate-${++seq}`;
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const msgInput = (text: string) => ({
  commandId: nextCmd(),
  text,
  target: null,
  skillId: null,
  proposalRef: null,
  mode: "new" as const,
  steerRequestId: null,
});

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const pending = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await delay(10);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function runCount(runtime: AgentRuntime, conversationId: string): number {
  return runtime.database.prepare(
    "SELECT COUNT(*) FROM production_runs WHERE owner_id = ? AND conversation_id = ?",
  ).pluck().get(OWNER_ID, conversationId) as number;
}

type CapturedToolResult = { toolName: string; isError: boolean; text: string };

function lastToolResults(ctx: TranscriptContext, count: number): CapturedToolResult[] {
  return ctx.messages
    .filter(m => m.role === "toolResult")
    .slice(-count)
    .map(m => ({
      toolName: m.toolName,
      isError: m.isError,
      text: m.content
        .flatMap(b => (typeof b === "object" && b !== null && "text" in b ? [String((b as { text: unknown }).text)] : []))
        .join("\n"),
    }));
}

function latestFrameActionSourceMessageId(ctx: TranscriptContext): string | undefined {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const content = ctx.messages[i]!.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
          .flatMap(b => (typeof b === "object" && b !== null && "text" in b ? [String((b as { text: unknown }).text)] : []))
          .join("")
        : "";
    const marker = text.indexOf("[frame-current-state]");
    if (marker !== -1) {
      const jsonLine = text.slice(marker + "[frame-current-state]".length).split("\n")[0]!;
      return (JSON.parse(jsonLine) as { actionSourceMessageId?: string }).actionSourceMessageId;
    }
  }
  return undefined;
}

/** 校验工具返回符合“等待用户确认/暂不出片”拦截意图，不绑死内部错误文本，同时排除参数/缺能力等无关报错。 */
function assertWaitConfirmationRejection(result: { toolName: string; isError: boolean; text: string }, label: string): void {
  assert.equal(result.isError, true, `${label}（${result.toolName}）必须被拦截而不是放行，实际返回：${result.text}`);
  assert.match(
    result.text,
    /确认|授权|出片|渲染|等待|暂缓|暂不|同意|未获|先不|AUTHORIZATION_REQUIRED|confirm|wait|approval|defer/i,
    `${label} 应表达“等待确认/暂不出片”拦截意图，实际返回：${result.text}`,
  );
  assert.doesNotMatch(
    result.text,
    /INVALID_INPUT|NOT_FOUND|CAPABILITY_UNAVAILABLE|DELIVERY_CLOSED|Validation failed|参数校验|未装配/i,
    `${label} 不能因参数或环境错误误通过断言，实际返回：${result.text}`,
  );
}

function assertSubtitleWaitRejection(result: { toolName: string; isError: boolean; text: string }, label: string): void {
  assertWaitConfirmationRejection(result, label);
  assert.match(result.text, /字幕/, `${label} 应如实说明等待字幕确认，实际返回：${result.text}`);
  assert.doesNotMatch(result.text, /切点|继续下一步/, `${label} 不得误报切点或已废弃的「继续下一步」按钮，实际返回：${result.text}`);
}

async function seedUploadedAudio(
  runtime: AgentRuntime,
  conversationId: string,
  filePath: string,
  title: string,
): Promise<{ ref: RevisionRef; digest: string; durationMs: number }> {
  const facts = await probeAudioOutputFile(filePath);
  const blob = await runtime.production!.blobs.persistFromFileAsync(
    OWNER_ID,
    conversationId,
    filePath,
    facts.mimeType,
    facts.durationMs,
  );
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',NULL,0,?,?,?)",
  ).run(artifactId, conversationId, OWNER_ID, title, nextSeq(runtime.database, "artifacts", conversationId), NOW, NOW);
  const rev = insertRevision(
    runtime.database,
    NOW,
    getArtifactRow(runtime.database, OWNER_ID, artifactId)!,
    null,
    {
      title,
      kind: "audio",
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: facts.mimeType,
        durationMs: facts.durationMs,
        upload: { fileName: title, sizeBytes: blob.size_bytes, rights: "owned_or_licensed" },
      },
    },
    null,
    "user_upload",
  );
  return { ref: { artifactId, revisionId: rev.id }, digest: rev.digest, durationMs: facts.durationMs };
}

function seedWorkSubtitle(
  runtime: AgentRuntime,
  conversationId: string,
  workId: string | null,
  source: RevisionRef,
  cueText: string,
): { ref: RevisionRef; digest: string; groupId: string | null; itemId: string | null } {
  const scope = { ownerId: OWNER_ID, conversationId };
  const work = workId ? requireWork(runtime.database, OWNER_ID, conversationId, workId) : null;
  const receipt = registerSubtitle(
    runtime.database,
    NOW,
    scope,
    work,
    source,
    {
      format: "subtitles",
      source,
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [{ id: "cue-1", startMs: 3200, endMs: 5200, text: cueText }],
    },
    null,
  );
  const rev = getRevisionRow(runtime.database, receipt.artifact.artifactId, receipt.artifact.revisionId)!;
  const binding = rev.creation_binding_json ? JSON.parse(rev.creation_binding_json) as CreationBinding : null;
  return {
    ref: receipt.artifact,
    digest: rev.digest,
    groupId: binding?.groupId ?? null,
    itemId: binding?.itemId ?? null,
  };
}

function upgradeSubtitleRevision(
  runtime: AgentRuntime,
  artifactId: string,
  baseRevisionId: string,
  expectedRevision: number,
  cueText: string,
): { ref: RevisionRef; digest: string } {
  const art = getArtifactRow(runtime.database, OWNER_ID, artifactId)!;
  const receipt = editSubtitles(runtime.database, () => NOW, art, {
    commandId: nextCmd(),
    baseRevisionId,
    expectedRevision,
    stylePreset: "clean_bottom",
    cues: [{ id: "cue-1", startMs: 3200, endMs: 5400, text: cueText }],
  });
  const rev = getRevisionRow(runtime.database, receipt.artifact.artifactId, receipt.artifact.revisionId)!;
  return { ref: receipt.artifact, digest: rev.digest };
}

async function approveWorkSubtitle(
  runtime: AgentRuntime,
  conversationId: string,
  workId: string,
  groupId: string,
  itemId: string,
  ref: RevisionRef,
  digest: string,
): Promise<void> {
  const res = await runtime.service.sendMessage(OWNER_ID, conversationId, {
    ...msgInput("认可字幕"),
    reviewConfirmation: {
      workId,
      groupId,
      action: "approve",
      items: [{ itemId, source: { kind: "artifact_revision", ...ref, digest } }],
    },
  });
  assert.equal(res.status, 202);
}

function buildSubtitledRenderArgs(
  workId: string,
  video: { ref: RevisionRef; digest: string; durationMs: number },
  subtitle: RevisionRef | null,
  opts?: {
    otherTracks?: [RevisionRef, ...RevisionRef[]];
    originalGain?: number;
    prependOpWithSubtitle?: RevisionRef;
  },
): ToolRenderProject {
  const videoSource = { kind: "artifact_revision" as const, ...video.ref, digest: video.digest };
  const baseOp = (
    operationId: string,
    sub: RevisionRef | null,
    otherTracks?: [RevisionRef, ...RevisionRef[]],
    gain = 1,
  ): ToolRenderProject["operations"][number] => ({
    operationId,
    outputSlot: "final",
    inputs: [videoSource],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      segmentIds: ["park-main"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 3000, durationMs: video.durationMs - 3000, originalGain: gain }],
      ...(sub ? { subtitles: { track: sub, mode: "burn_in" as const, ...(otherTracks ? { otherTracks } : {}) } } : {}),
    },
    target: finalVideoTarget(operationId === "render" ? "导览成片" : "中间渲染"),
  });
  const finalOp = baseOp("render", subtitle, opts?.otherTracks, opts?.originalGain ?? 1);
  const operations: ToolRenderProject["operations"] = opts?.prependOpWithSubtitle
    ? [baseOp("pre-render", opts.prependOpWithSubtitle, undefined, 1), finalOp]
    : [finalOp];
  return {
    workId,
    title: "公园导览 · 6 秒",
    scope: "剪辑渲染带已认可字幕的导览片",
    purpose: "draft",
    inputSources: [videoSource],
    reviewInputs: [],
    operations,
  };
}

async function seedUploadedParkMov(
  runtime: AgentRuntime,
  conversationId: string,
  filePath: string,
): Promise<{ ref: RevisionRef; digest: string; durationMs: number }> {
  const facts = await probeVideoFile(filePath);
  const blob = await runtime.production!.blobs.persistFromFileAsync(
    OWNER_ID,
    conversationId,
    filePath,
    facts.mimeType,
    facts.videoDurationMs,
  );
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',NULL,0,?,?,?)",
  ).run(artifactId, conversationId, OWNER_ID, "park.mov", nextSeq(runtime.database, "artifacts", conversationId), NOW, NOW);
  const rev = insertRevision(
    runtime.database,
    NOW,
    getArtifactRow(runtime.database, OWNER_ID, artifactId)!,
    null,
    {
      title: "park.mov",
      kind: "video",
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: facts.mimeType,
        durationMs: facts.videoDurationMs,
        upload: {
          fileName: "park.mov",
          sizeBytes: blob.size_bytes,
          rights: "owned_or_licensed",
          hasAudio: facts.hasAudio,
        },
      },
    },
    null,
    "user_upload",
  );
  return { ref: { artifactId, revisionId: rev.id }, digest: rev.digest, durationMs: facts.videoDurationMs };
}

function buildDirectTrimArgs(workId: string, ref: RevisionRef, durationMs: number): Extract<ToolEditVideo, { action: "direct" }> {
  return {
    action: "direct",
    workId,
    clips: [{ source: ref, startMs: 3000, endMs: durationMs, gain: 1 }],
  };
}

function buildRenderProjectArgs(workId: string, ref: RevisionRef, digest: string, durationMs: number): ToolRenderProject {
  return {
    workId,
    title: "公园实拍 · 6 秒",
    scope: "剪掉片头 3 秒保留原声",
    purpose: "draft",
    inputSources: [{ kind: "artifact_revision", ...ref, digest }],
    reviewInputs: [],
    operations: [{
      operationId: "render",
      outputSlot: "final",
      inputs: [{ kind: "artifact_revision", ...ref, digest }],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        segmentIds: ["park-main"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 3000, durationMs: durationMs - 3000, originalGain: 1 }],
      },
      target: finalVideoTarget("剪辑草稿"),
    }],
  };
}

describe("P0 行为回归：上传素材明确等确认时拦截 edit_video 与 render_project（0 新运行），次轮确认与常规直剪正常放行", () => {
  let root = "";
  let parkMovPath = "";
  let otherVoicePath = "";

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), "frame-wait-confirm-"));
    parkMovPath = path.join(root, "park.mov");
    otherVoicePath = path.join(root, "other-voice.mp3");
    // 复用实测场景规格：9.009s 横屏 QuickTime（park.mov）含 440Hz 原声，另备一条独立配音供非实际音源/多轨负例使用。
    await run("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=#3a7a4a:s=640x360:r=24:d=9.009",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=9.009",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-shortest",
      parkMovPath,
    ]);
    await run("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "sine=f=660:r=48000:d=6.0",
      "-c:a", "libmp3lame", "-q:a", "4",
      otherVoicePath,
    ]);
  });

  after(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("线上原话「确认后再出片」：经真实工具入口调用 edit_video(direct) 与 render_project 均拦截且 0 新运行；次轮用户明确同意后正常出片", async t => {
    const dir = path.join(root, "case-direct-and-render");
    const runtime = await buildLocalRuntime(dir);
    t.after(() => runtime.close());

    const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "公园素材" }).conversation.id;
    const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "公园实拍");
    const park = await seedUploadedParkMov(runtime, convId, parkMovPath);

    let turn1Results: CapturedToolResult[] = [];
    const turn2Results: CapturedToolResult[] = [];

    // 回合 1：复现线上原话，模型尝试直接调 edit_video(direct) 与 render_project -> 均应被服务端拦截且 0 新运行。
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs(buildDirectTrimArgs(work.workId, park.ref, park.durationMs))),
        fauxToolCall("render_project", asJsonArgs(buildRenderProjectArgs(work.workId, park.ref, park.digest, park.durationMs))),
      ]),
      ctx => {
        turn1Results = lastToolResults(ctx, 2);
        return fauxAssistantMessage("切点方案：保留 park.mov 的 00:03.000–00:09.009（共约 6.01 秒），保留原声与原画幅、不加配乐，等你确认后再开始出片。");
      },
    ]);

    await runtime.service.sendMessage(
      OWNER_ID,
      convId,
      msgInput("剪掉片头 3 秒，保留剩下的全部画面和原声，不改画幅，不要配乐，确认后再出片。"),
    );
    await waitIdle(runtime, convId);

    assert.equal(turn1Results.length, 2, "应记录 direct 与 render_project 两次真实工具结果");
    assertWaitConfirmationRejection(turn1Results[0]!, "edit_video(direct)");
    assertWaitConfirmationRejection(turn1Results[1]!, "render_project");
    assert.equal(runCount(runtime, convId), 0, "未确认前 SQLite 中必须为 0 条渲染运行");
    assert.equal(runtime.service.listRuns(OWNER_ID, convId, undefined, 10).items.length, 0, "未确认前对外运行列表必须为空");

    // 回合 2：用户次轮明确同意 -> 同一 edit_video(direct) 调用正常受理并完成真实 6s 渲染。
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs(buildDirectTrimArgs(work.workId, park.ref, park.durationMs))),
      ]),
      ctx => {
        turn2Results.push(...lastToolResults(ctx, 1));
        return fauxAssistantMessage("已按确认方案启动剪辑渲染。");
      },
    ]);

    await runtime.service.sendMessage(OWNER_ID, convId, msgInput("确认，按 3 秒到结尾直接出片吧。"));
    await waitIdle(runtime, convId);

    const turn2Result = turn2Results[0];
    assert.ok(turn2Result, "次轮应收到 edit_video 工具结果");
    assert.equal(turn2Result.isError, false, `次轮明确同意后不应拦截：${turn2Result.text}`);
    const parsed = JSON.parse(turn2Result.text) as { runId: string; state: string };
    assert.equal(parsed.state, "queued");
    assert.equal(runCount(runtime, convId), 1, "次轮确认后应正好新增 1 条运行");

    for (let i = 0; i < 12 && runtime.service.getRun(OWNER_ID, parsed.runId).state !== "succeeded"; i++) {
      await runtime.worker!.pollOnce();
    }
    const done = runtime.service.getRun(OWNER_ID, parsed.runId);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const outRef = done.outputRevisions.at(-1)!;
    const outRev = runtime.service.readRevision(OWNER_ID, outRef.artifactId, outRef.revisionId);
    assert.equal(outRev.content.format, "media");
    const facts = await probeVideoFile(runtime.service.readBlob(OWNER_ID, outRev.content.blobId).path);
    assert.ok(Math.abs(facts.videoDurationMs - (park.durationMs - 3000)) <= 250, `预期约 ${park.durationMs - 3000}ms，实际 ${facts.videoDurationMs}ms`);
    assert.equal(facts.hasAudio, true, "剪辑成片应保留原声");
    assert.ok(facts.width > facts.height, "剪辑成片应保持横屏原画幅");
  });

  test("已有剪辑成片上调用 edit_video(patch) 与 edit_video(recut)：本轮要求等确认时 0 新运行，次轮确认后正常受理", async t => {
    const dir = path.join(root, "case-patch-and-recut");
    const runtime = await buildLocalRuntime(dir);
    t.after(() => runtime.close());

    const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "局部修改确认门" }).conversation.id;
    const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "公园二剪");
    const park = await seedUploadedParkMov(runtime, convId, parkMovPath);

    // 先正常建立一版 v1 成片供 patch / recut 引用。
    let baseRunId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs(buildDirectTrimArgs(work.workId, park.ref, park.durationMs)))]),
      ctx => {
        const res = lastToolResults(ctx, 1)[0]!;
        assert.equal(res.isError, false, res.text);
        baseRunId = (JSON.parse(res.text) as { runId: string }).runId;
        return fauxAssistantMessage("已启动基础剪辑。");
      },
    ]);
    await runtime.service.sendMessage(OWNER_ID, convId, msgInput("剪掉片头 3 秒，保留剩下的全部画面和原声。"));
    await waitIdle(runtime, convId);
    for (let i = 0; i < 12 && runtime.service.getRun(OWNER_ID, baseRunId).state !== "succeeded"; i++) {
      await runtime.worker!.pollOnce();
    }
    const baseRun = runtime.service.getRun(OWNER_ID, baseRunId);
    assert.equal(baseRun.state, "succeeded");
    const baseRevId = baseRun.outputRevisions.at(-1)!.revisionId;
    assert.equal(runCount(runtime, convId), 1);

    // 本轮明确等确认：尝试 patch 与 recut -> 均拦截且维持 1 条旧运行（0 新运行）。
    let deferredResults: { toolName: string; isError: boolean; text: string }[] = [];
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch",
          runId: baseRunId,
          baseRevisionId: baseRevId,
          originalGain: 0.6,
        } satisfies Extract<ToolEditVideo, { action: "patch" }>)),
        fauxToolCall("edit_video", asJsonArgs({
          action: "recut",
          runId: baseRunId,
          baseRevisionId: baseRevId,
          keep: [{ startMs: 1000, endMs: 5000 }],
        } satisfies Extract<ToolEditVideo, { action: "recut" }>)),
      ]),
      ctx => {
        deferredResults = lastToolResults(ctx, 2);
        return fauxAssistantMessage("修改方案已列出，等你确认后再渲染。");
      },
    ]);
    await runtime.service.sendMessage(OWNER_ID, convId, msgInput("把原声调低一点并再裁掉开头 1 秒，先别渲染，等我确认后再出片。"));
    await waitIdle(runtime, convId);

    assert.equal(deferredResults.length, 2);
    assertWaitConfirmationRejection(deferredResults[0]!, "edit_video(patch)");
    assertWaitConfirmationRejection(deferredResults[1]!, "edit_video(recut)");
    assert.equal(runCount(runtime, convId), 1, "等待确认时 patch/recut 必须 0 新运行");

    // 次轮用户明确同意 -> patch 正常受理为第 2 条运行。
    const confirmedPatches: CapturedToolResult[] = [];
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([
        fauxToolCall("edit_video", asJsonArgs({
          action: "patch",
          runId: baseRunId,
          baseRevisionId: baseRevId,
          originalGain: 0.6,
        } satisfies Extract<ToolEditVideo, { action: "patch" }>)),
      ]),
      ctx => {
        confirmedPatches.push(...lastToolResults(ctx, 1));
        return fauxAssistantMessage("已按确认开始局部修改渲染。");
      },
    ]);
    await runtime.service.sendMessage(OWNER_ID, convId, msgInput("确认，按这个方案调低原声并出片。"));
    await waitIdle(runtime, convId);

    const confirmedPatch = confirmedPatches[0];
    assert.ok(confirmedPatch);
    assert.equal(confirmedPatch.isError, false, confirmedPatch.text);
    assert.equal(runCount(runtime, convId), 2, "次轮确认后应正常新增 1 条 patch 运行");
  });

  test("无延后指令的常规直接剪与已确认直出均正常放行，不误伤包含「确认」的已授权表达", async t => {
    const dir = path.join(root, "case-normal-direct");
    const runtime = await buildLocalRuntime(dir);
    t.after(() => runtime.close());

    const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "常规直剪放行" }).conversation.id;
    const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "公园直剪");
    const park = await seedUploadedParkMov(runtime, convId, parkMovPath);

    // 1) 无“确认后再出片”的常规直接剪：正常受理。
    const directResults: CapturedToolResult[] = [];
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs(buildDirectTrimArgs(work.workId, park.ref, park.durationMs)))]),
      ctx => {
        directResults.push(...lastToolResults(ctx, 1));
        return fauxAssistantMessage("已直接启动剪辑。");
      },
    ]);
    await runtime.service.sendMessage(OWNER_ID, convId, msgInput("剪掉片头 3 秒，保留剩下的全部画面和原声，不改画幅，不要配乐。"));
    await waitIdle(runtime, convId);

    const directResult = directResults[0];
    assert.ok(directResult);
    assert.equal(directResult.isError, false, `常规直剪不应误拦：${directResult.text}`);
    assert.equal(runCount(runtime, convId), 1);
    const firstRunId = (JSON.parse(directResult.text) as { runId: string }).runId;
    for (let i = 0; i < 12 && runtime.service.getRun(OWNER_ID, firstRunId).state !== "succeeded"; i++) {
      await runtime.worker!.pollOnce();
    }
    assert.equal(runtime.service.getRun(OWNER_ID, firstRunId).state, "succeeded");

    // 2) 含「已确认」但无延后意图的直接渲染指令：render_project 正常受理。
    const renderResults: CapturedToolResult[] = [];
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([
        fauxToolCall("render_project", asJsonArgs(buildRenderProjectArgs(work.workId, park.ref, park.digest, park.durationMs))),
      ]),
      ctx => {
        renderResults.push(...lastToolResults(ctx, 1));
        return fauxAssistantMessage("已按确认方案启动本地渲染。");
      },
    ]);
    await runtime.service.sendMessage(OWNER_ID, convId, msgInput("方案我已确认，直接按 3 秒到结尾渲染出片吧。"));
    await waitIdle(runtime, convId);

    const renderResult = renderResults[0];
    assert.ok(renderResult);
    assert.equal(renderResult.isError, false, `“已确认，直接渲染”不应误拦：${renderResult.text}`);
    assert.equal(runCount(runtime, convId), 2);
  });

  test("原请求直接渲染但中途经真实 steer 补充「确认后再出片」：Pi 消费 steer 后调用 edit_video(direct) 与 render_project 均拦截且 0 新运行", async t => {
    const dir = path.join(root, "case-steer-wait-confirm");
    const runtime = await buildLocalRuntime(dir);
    t.after(() => runtime.close());

    const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "steer 等待确认门" }).conversation.id;
    const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "公园 steer");
    const park = await seedUploadedParkMov(runtime, convId, parkMovPath);

    let release = () => {};
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const consumedSourceIds: string[] = [];
    const steeredResults: CapturedToolResult[] = [];

    runtime.host.faux!.setResponses([
      async () => {
        entered();
        await gate;
        return fauxAssistantMessage("收到，我先看下你的补充要求。");
      },
      ctx => {
        const sourceId = latestFrameActionSourceMessageId(ctx);
        if (sourceId) consumedSourceIds.push(sourceId);
        return fauxAssistantMessage([
          fauxToolCall("edit_video", asJsonArgs(buildDirectTrimArgs(work.workId, park.ref, park.durationMs))),
          fauxToolCall("render_project", asJsonArgs(buildRenderProjectArgs(work.workId, park.ref, park.digest, park.durationMs))),
        ]);
      },
      ctx => {
        steeredResults.push(...lastToolResults(ctx, 2));
        return fauxAssistantMessage("切点方案：保留 park.mov 的 00:03.000–00:09.009，保留原声与原画幅，等你确认后再出片。");
      },
    ]);

    const initial = await runtime.service.sendMessage(
      OWNER_ID,
      convId,
      msgInput("剪掉片头 3 秒，保留剩下的全部画面和原声，不改画幅，不要配乐。"),
    );
    await ready;

    let steerMessageId = "";
    try {
      const steered = await runtime.service.sendMessage(OWNER_ID, convId, {
        ...msgInput("等一下，先别渲染，确认后再出片。"),
        mode: "steer",
        steerRequestId: initial.receipt.requestId,
      });
      assert.equal(steered.status, 202);
      steerMessageId = steered.receipt.messageId;
    } finally {
      release();
    }
    await waitIdle(runtime, convId);

    assert.notEqual(steerMessageId, initial.receipt.messageId, "steer 应落为本会话独立补充消息");
    assert.equal(consumedSourceIds[0], steerMessageId, "Pi 应真实消费同会话 steer 并切换 context.actionSourceMessageId");
    assert.equal(steeredResults.length, 2, "steer 被消费后应记录 direct 与 render_project 两次真实工具结果");
    assertWaitConfirmationRejection(steeredResults[0]!, "steer 后 edit_video(direct)");
    assertWaitConfirmationRejection(steeredResults[1]!, "steer 后 render_project");
    assert.equal(runCount(runtime, convId), 0, "steer 要求确认后再出片时 SQLite 中必须为 0 条渲染运行");
    assert.equal(runtime.service.listRuns(OWNER_ID, convId, undefined, 10).items.length, 0, "steer 要求确认后再出片时对外运行列表必须为空");
  });

  test("线上原话闭环：未认可拦字幕、运行中普通认可不新增渲染授权、消费明确补充 steer 后凭已认可最新字幕 v2 真实出片", async t => {
    const dir = path.join(root, "case-online-subtitle-steer");
    const runtime = await buildLocalRuntime(dir);
    t.after(() => runtime.close());

    const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "导览片字幕确认闭环" }).conversation.id;
    const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "90秒导览片");
    const park = await seedUploadedParkMov(runtime, convId, parkMovPath);
    const subV1 = seedWorkSubtitle(runtime, convId, work.workId, park.ref, "欢迎来到展厅第一版。");
    const subV2 = upgradeSubtitleRevision(runtime, subV1.ref.artifactId, subV1.ref.revisionId, 1, "欢迎来到展厅第二版。");

    let releaseApproveGate = () => {};
    let enteredStep1!: () => void;
    const step1Ready = new Promise<void>(resolve => { enteredStep1 = resolve; });
    const approveGate = new Promise<void>(resolve => { releaseApproveGate = resolve; });

    let releaseSteerGate = () => {};
    let enteredStep2!: () => void;
    const step2Ready = new Promise<void>(resolve => { enteredStep2 = resolve; });
    const steerGate = new Promise<void>(resolve => { releaseSteerGate = resolve; });

    let beforeApproveResult: CapturedToolResult | undefined;
    let afterPlainApproveResult: CapturedToolResult | undefined;
    let afterSteerResult: CapturedToolResult | undefined;
    let consumedSteerSourceId: string | undefined;

    runtime.host.faux!.setResponses([
      // 1) 未认可前尝试渲染 -> 必须因等待字幕拦截，且不报切点
      () => fauxAssistantMessage([
        fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV2.ref))),
      ]),
      // 2) 暂停等待面板点普通认可后再次尝试渲染（尚无 steer）-> 必须因普通认可不新增渲染授权继续拦截
      async ctx => {
        beforeApproveResult = lastToolResults(ctx, 1)[0];
        enteredStep1();
        await approveGate;
        return fauxAssistantMessage([
          fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV2.ref))),
        ]);
      },
      // 3) 等待用户发真实 steer 补充并被 Pi 消费
      async ctx => {
        afterPlainApproveResult = lastToolResults(ctx, 1)[0];
        enteredStep2();
        await steerGate;
        return fauxAssistantMessage("字幕 v2 已认可，收到你的后续指示后立即剪辑出片。");
      },
      // 4) Pi 消费线上原话 steer 后调用 render_project -> 核实 DB 最新绑定已认可字幕 v2 后放行
      ctx => {
        consumedSteerSourceId = latestFrameActionSourceMessageId(ctx);
        return fauxAssistantMessage([
          fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV2.ref))),
        ]);
      },
      ctx => {
        afterSteerResult = lastToolResults(ctx, 1)[0];
        return fauxAssistantMessage("已按认可的字幕 v2 启动剪辑与渲染交付。");
      },
    ]);

    const initial = await runtime.service.sendMessage(
      OWNER_ID,
      convId,
      msgInput("把原来那条约90秒的1080p导览片做完。请查看本片各段视频画面并核对对白。需要我确认字幕时就给我看。"),
    );

    await step1Ready;
    assert.ok(beforeApproveResult);
    assertSubtitleWaitRejection(beforeApproveResult, "未认可前 render_project");
    assert.equal(runCount(runtime, convId), 0);

    // 在旧请求仍运行时，面板点击普通「认可」认可字幕 v2（不排新请求、不新增渲染授权）
    await approveWorkSubtitle(runtime, convId, work.workId, subV1.groupId!, subV1.itemId!, subV2.ref, subV2.digest);
    releaseApproveGate();

    await step2Ready;
    assert.ok(afterPlainApproveResult);
    assertSubtitleWaitRejection(afterPlainApproveResult, "仅普通认可后（无 steer）render_project");
    assert.match(afterPlainApproveResult.text, /字幕已认可.*明确要求出片|普通认可不新增渲染授权/);
    assert.equal(runCount(runtime, convId), 0, "单点普通认可绝不能放行渲染");

    // 紧接着发送线上原话 steer 补充
    let steerMsgId = "";
    try {
      const steered = await runtime.service.sendMessage(OWNER_ID, convId, {
        ...msgInput("我认可这版字幕和配音。请用现有素材直接剪辑、渲染并交付完整导览片，无需重新生成原片或配音。"),
        mode: "steer",
        steerRequestId: initial.receipt.requestId,
      });
      assert.equal(steered.status, 202);
      steerMsgId = steered.receipt.messageId;
    } finally {
      releaseSteerGate();
    }
    await waitIdle(runtime, convId);

    assert.equal(consumedSteerSourceId, steerMsgId, "必须真实消费 steer 才解锁");
    assert.ok(afterSteerResult);
    assert.equal(afterSteerResult.isError, false, `消费 steer 且 v2 真实认可后应放行：${afterSteerResult.text}`);
    const jsonStart = afterSteerResult.text.indexOf("{");
    assert.ok(jsonStart >= 0, `render_project 应返回受理 JSON：${afterSteerResult.text}`);
    const parsed = JSON.parse(afterSteerResult.text.slice(jsonStart)) as { runId: string; state: string };
    assert.equal(parsed.state, "queued");
    assert.equal(runCount(runtime, convId), 1);

    for (let i = 0; i < 12 && runtime.service.getRun(OWNER_ID, parsed.runId).state !== "succeeded"; i++) {
      await runtime.worker!.pollOnce();
    }
    const done = runtime.service.getRun(OWNER_ID, parsed.runId);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const outRef = done.outputRevisions.at(-1)!;
    const outRev = runtime.service.readRevision(OWNER_ID, outRef.artifactId, outRef.revisionId);
    assert.equal(outRev.content.format, "media");
    const facts = await probeVideoFile(runtime.service.readBlob(OWNER_ID, outRev.content.blobId).path);
    assert.equal(facts.hasAudio, true);
    assert.ok(Math.abs(facts.videoDurationMs - (park.durationMs - 3000)) <= 300);
  });

  test("中间再次阻止：已消费补充授权后若后续 steer 重提一般等待或新字幕等待，必须重新拦截且 0 新运行", async t => {
    for (const variant of [
      { name: "general-reblock", secondSteer: "等等，先别渲染，切点也确认后再出片。", expectSubtitleError: false },
      { name: "subtitle-reblock", secondSteer: "等等，第 2 句字幕有错别字，需要我确认字幕时就给我看。", expectSubtitleError: true },
    ] as const) {
      const dir = path.join(root, `case-reblock-${variant.name}`);
      const runtime = await buildLocalRuntime(dir);
      t.after(() => runtime.close());

      const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: variant.name }).conversation.id;
      const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, variant.name);
      const park = await seedUploadedParkMov(runtime, convId, parkMovPath);
      const subV1 = seedWorkSubtitle(runtime, convId, work.workId, park.ref, "第一版字幕。");

      let release1 = () => {};
      let entered1!: () => void;
      const ready1 = new Promise<void>(resolve => { entered1 = resolve; });
      const gate1 = new Promise<void>(resolve => { release1 = resolve; });

      let release2 = () => {};
      let entered2!: () => void;
      const ready2 = new Promise<void>(resolve => { entered2 = resolve; });
      const gate2 = new Promise<void>(resolve => { release2 = resolve; });

      let blockedResult: CapturedToolResult | undefined;

      runtime.host.faux!.setResponses([
        async () => {
          entered1();
          await gate1;
          return fauxAssistantMessage("收到，正在等待你的进一步指示。");
        },
        async () => {
          entered2();
          await gate2;
          return fauxAssistantMessage("收到第一条补充，准备检查是否还有新指示。");
        },
        () => fauxAssistantMessage([
          fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV1.ref))),
        ]),
        ctx => {
          blockedResult = lastToolResults(ctx, 1)[0];
          return fauxAssistantMessage("已按你的最新补充暂停渲染。");
        },
      ]);

      const initial = await runtime.service.sendMessage(
        OWNER_ID,
        convId,
        msgInput("把原来那条约90秒的1080p导览片做完。需要我确认字幕时就给我看。"),
      );
      await ready1;
      await approveWorkSubtitle(runtime, convId, work.workId, subV1.groupId!, subV1.itemId!, subV1.ref, subV1.digest);
      try {
        const s1 = await runtime.service.sendMessage(OWNER_ID, convId, {
          ...msgInput("我认可这版字幕和配音。请用现有素材直接剪辑、渲染并交付完整导览片，无需重新生成原片或配音。"),
          mode: "steer",
          steerRequestId: initial.receipt.requestId,
        });
        assert.equal(s1.status, 202);
      } finally {
        release1();
      }
      await ready2;
      try {
        const s2 = await runtime.service.sendMessage(OWNER_ID, convId, {
          ...msgInput(variant.secondSteer),
          mode: "steer",
          steerRequestId: initial.receipt.requestId,
        });
        assert.equal(s2.status, 202);
      } finally {
        release2();
      }
      await waitIdle(runtime, convId);

      assert.ok(blockedResult, `${variant.name} 应记录拦截结果`);
      if (variant.expectSubtitleError) {
        assertSubtitleWaitRejection(blockedResult, variant.name);
      } else {
        assertWaitConfirmationRejection(blockedResult, variant.name);
      }
      assert.equal(runCount(runtime, convId), 0, `${variant.name} 中间再次阻止后必须 0 新运行`);
    }
  });

  test("明确字幕通过后继续渲染委托可凭真实普通认可放行；无委托普通认可与混合待审（字幕+配音）仍严格拦截", async t => {
    // 1) 明确下达“等我确认字幕后再继续渲染交付成片”：认可前拦截，普通认可最新字幕后直接放行（无需 steer）
    {
      const dir = path.join(root, "case-explicit-sub-delegation");
      const runtime = await buildLocalRuntime(dir);
      t.after(() => runtime.close());
      const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "明确委托" }).conversation.id;
      const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "明确委托");
      const park = await seedUploadedParkMov(runtime, convId, parkMovPath);
      const subV1 = seedWorkSubtitle(runtime, convId, work.workId, park.ref, "导览片正文。");

      let release = () => {};
      let entered!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let beforeResult: CapturedToolResult | undefined;
      let afterResult: CapturedToolResult | undefined;

      runtime.host.faux!.setResponses([
        () => fauxAssistantMessage([
          fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV1.ref))),
        ]),
        async ctx => {
          beforeResult = lastToolResults(ctx, 1)[0];
          entered();
          await gate;
          return fauxAssistantMessage([
            fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV1.ref))),
          ]);
        },
        ctx => {
          afterResult = lastToolResults(ctx, 1)[0];
          return fauxAssistantMessage("字幕已认可，已继续提交渲染。");
        },
      ]);

      await runtime.service.sendMessage(OWNER_ID, convId, msgInput("把导览片剪完，等我确认字幕后再继续渲染交付成片。"));
      await ready;
      assert.ok(beforeResult);
      assertSubtitleWaitRejection(beforeResult, "明确委托但尚未认可字幕");
      assert.equal(runCount(runtime, convId), 0);

      await approveWorkSubtitle(runtime, convId, work.workId, subV1.groupId!, subV1.itemId!, subV1.ref, subV1.digest);
      release();
      await waitIdle(runtime, convId);

      assert.ok(afterResult);
      assert.equal(afterResult.isError, false, `明确委托且真实认可最新字幕后应放行：${afterResult.text}`);
      assert.equal(runCount(runtime, convId), 1);
    }

    // 2) 仅说“先把字幕给我确认” + 面板普通认可 -> 普通认可绝不新增制作授权
    {
      const dir = path.join(root, "case-plain-approve-no-auth");
      const runtime = await buildLocalRuntime(dir);
      t.after(() => runtime.close());
      const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "普通认可无授权" }).conversation.id;
      const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "普通认可无授权");
      const park = await seedUploadedParkMov(runtime, convId, parkMovPath);
      const subV1 = seedWorkSubtitle(runtime, convId, work.workId, park.ref, "纯看字幕。");

      let release = () => {};
      let entered!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let afterApprove: CapturedToolResult | undefined;

      runtime.host.faux!.setResponses([
        async () => {
          entered();
          await gate;
          return fauxAssistantMessage([
            fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV1.ref))),
          ]);
        },
        ctx => {
          afterApprove = lastToolResults(ctx, 1)[0];
          return fauxAssistantMessage("字幕已认可，等你明确下达渲染指令再出片。");
        },
      ]);

      await runtime.service.sendMessage(OWNER_ID, convId, msgInput("先把字幕给我确认。"));
      await ready;
      await approveWorkSubtitle(runtime, convId, work.workId, subV1.groupId!, subV1.itemId!, subV1.ref, subV1.digest);
      release();
      await waitIdle(runtime, convId);

      assert.ok(afterApprove);
      assertSubtitleWaitRejection(afterApprove, "无渲染委托时普通认可");
      assert.equal(runCount(runtime, convId), 0);
    }

    // 3) 混合待审（字幕和配音）即使认可字幕并消费线上 steer 仍保持 general 拦截
    {
      const dir = path.join(root, "case-mixed-wait-stays-blocked");
      const runtime = await buildLocalRuntime(dir);
      t.after(() => runtime.close());
      const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "混合待审保留拦截" }).conversation.id;
      const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "混合待审");
      const park = await seedUploadedParkMov(runtime, convId, parkMovPath);
      const subV1 = seedWorkSubtitle(runtime, convId, work.workId, park.ref, "混合待审字幕。");

      let release = () => {};
      let entered!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let mixedResult: CapturedToolResult | undefined;

      runtime.host.faux!.setResponses([
        async () => {
          entered();
          await gate;
          return fauxAssistantMessage("收到，等待确认。");
        },
        () => fauxAssistantMessage([
          fauxToolCall("render_project", asJsonArgs(buildSubtitledRenderArgs(work.workId, park, subV1.ref))),
        ]),
        ctx => {
          mixedResult = lastToolResults(ctx, 1)[0];
          return fauxAssistantMessage("混合待审仍未放行。");
        },
      ]);

      const initial = await runtime.service.sendMessage(
        OWNER_ID,
        convId,
        msgInput("把原来那条约90秒的1080p导览片做完。需要我确认字幕和配音时就给我看。"),
      );
      await ready;
      await approveWorkSubtitle(runtime, convId, work.workId, subV1.groupId!, subV1.itemId!, subV1.ref, subV1.digest);
      try {
        await runtime.service.sendMessage(OWNER_ID, convId, {
          ...msgInput("我认可这版字幕和配音。请用现有素材直接剪辑、渲染并交付完整导览片，无需重新生成原片或配音。"),
          mode: "steer",
          steerRequestId: initial.receipt.requestId,
        });
      } finally {
        release();
      }
      await waitIdle(runtime, convId);

      assert.ok(mixedResult);
      assertWaitConfirmationRejection(mixedResult, "混合待审（字幕+配音）");
      assert.equal(runCount(runtime, convId), 0);
    }
  });

  test("字幕解锁数据库核验硬边界：旧字幕/早于等待的历史认可/错作品/未绑定/中间操作/非实际音源/静音/多轨/同作另一待审字幕/探测后改版均拦截", async t => {
    const dir = path.join(root, "case-subtitle-db-boundaries");
    const runtime = await buildLocalRuntime(dir);
    t.after(() => runtime.close());

    const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "字幕 DB 边界" }).conversation.id;
    const workA = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "作品A");
    const workB = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "作品B");
    const park = await seedUploadedParkMov(runtime, convId, parkMovPath);
    const otherVoice = await seedUploadedAudio(runtime, convId, otherVoicePath, "other-voice.mp3");

    // 预置一个早于后续等待指令的历史已认可字幕（workA）
    const preWaitSub = seedWorkSubtitle(runtime, convId, workA.workId, park.ref, "历史版字幕。");
    await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, preWaitSub.ref, preWaitSub.digest);

    // 预置未绑定字幕（workId=null）与另一作品 workB 的字幕
    const unboundSub = seedWorkSubtitle(runtime, convId, null, park.ref, "未绑定字幕。");
    const workBSub = seedWorkSubtitle(runtime, convId, workB.workId, park.ref, "作品B字幕。");
    // 预置音源为 otherVoice 的字幕（与 park.mov 原声不匹配）
    const wrongAudioSub = seedWorkSubtitle(runtime, convId, workA.workId, otherVoice.ref, "其他配音字幕。");

    // 场景 1：早于本轮等待指令的历史认可（source_seq < waitMessageSeq）不得解锁
    const runSingleToolTurn = async (
      text: string,
      renderArgs: ToolRenderProject,
      opts?: { target?: Target; beforeTool?: () => Promise<void> },
    ): Promise<CapturedToolResult> => {
      let captured: CapturedToolResult | undefined;
      let release = () => {};
      let entered!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      runtime.host.faux!.setResponses([
        async () => {
          if (opts?.beforeTool) {
            entered();
            await gate;
          }
          return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs(renderArgs))]);
        },
        ctx => {
          captured = lastToolResults(ctx, 1)[0];
          return fauxAssistantMessage("核验完成。");
        },
      ]);
      await runtime.service.sendMessage(OWNER_ID, convId, {
        ...msgInput(text),
        ...(opts?.target ? { target: opts.target } : {}),
      });
      if (opts?.beforeTool) {
        await ready;
        try {
          await opts.beforeTool();
        } finally {
          release();
        }
      }
      await waitIdle(runtime, convId);
      assert.ok(captured);
      return captured;
    };

    const delegatePrompt = "把导览片剪完，等我确认字幕后再继续渲染交付成片。";

    // (1) 历史认可早于等待指令
    const rHistorical = await runSingleToolTurn(delegatePrompt, buildSubtitledRenderArgs(workA.workId, park, preWaitSub.ref));
    assertSubtitleWaitRejection(rHistorical, "早于等待指令的历史认可");

    // 升级 preWaitSub 到 v2，先认可 v2 后再升级到未认可 v3，验证：
    // (2) 引用历史已认可旧版 v2（work_review_confirmations 追加不删除，但头版与草稿已是 v3）被拒
    // (3) 引用未认可最新 v3 被拒
    const subV2 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, preWaitSub.ref.revisionId, 1, "第二版字幕。");
    let subV3!: { ref: RevisionRef; digest: string };
    const rStaleOld = await runSingleToolTurn(delegatePrompt, buildSubtitledRenderArgs(workA.workId, park, subV2.ref), {
      beforeTool: async () => {
        await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV2.ref, subV2.digest);
        subV3 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV2.ref.revisionId, 2, "第三版未认可字幕。");
      },
    });
    assertSubtitleWaitRejection(rStaleOld, "引用已认可但过期的旧字幕 v2");

    const rUnapprovedV3 = await runSingleToolTurn(delegatePrompt, buildSubtitledRenderArgs(workA.workId, park, subV3.ref));
    assertSubtitleWaitRejection(rUnapprovedV3, "引用未认可的最新字幕 v3");

    // 认可 v3（注意此时同作品 workA 仍有未认可的 wrongAudioSub 待审字幕！）
    // (4) 同一作品存在另一待审字幕项 -> 即使 v3 已认可仍拦截
    const rOtherPending = await runSingleToolTurn(delegatePrompt, buildSubtitledRenderArgs(workA.workId, park, subV3.ref), {
      beforeTool: async () => {
        await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV3.ref, subV3.digest);
      },
    });
    assertSubtitleWaitRejection(rOtherPending, "同作品存在另一待审字幕");

    // 认可 wrongAudioSub 与 workBSub，并分别在本次等待指令后再次升级认可，测试其余边界：
    const subV4 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV3.ref.revisionId, 3, "第四版最新字幕。");
    const wrongAudioV2 = upgradeSubtitleRevision(runtime, wrongAudioSub.ref.artifactId, wrongAudioSub.ref.revisionId, 1, "其他配音字幕v2。");
    const workBV2 = upgradeSubtitleRevision(runtime, workBSub.ref.artifactId, workBSub.ref.revisionId, 1, "作品B最新字幕。");

    const approveAllLatest = async () => {
      await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV4.ref, subV4.digest);
      await approveWorkSubtitle(runtime, convId, workA.workId, wrongAudioSub.groupId!, wrongAudioSub.itemId!, wrongAudioV2.ref, wrongAudioV2.digest);
      await approveWorkSubtitle(runtime, convId, workB.workId, workBSub.groupId!, workBSub.itemId!, workBV2.ref, workBV2.digest);
    };

    // (5) 错作品字幕（目标 workA 但引用 workB 字幕）
    const rWrongWorkSub = await runSingleToolTurn(delegatePrompt, buildSubtitledRenderArgs(workA.workId, park, workBV2.ref), {
      beforeTool: approveAllLatest,
    });
    assertSubtitleWaitRejection(rWrongWorkSub, "跨作品引用 workB 字幕");

    // 随后再新升一版用于后续各用例（确保审批晚于各自等待消息）
    const subV5 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV4.ref.revisionId, 4, "第五版字幕。");
    const workBV3 = upgradeSubtitleRevision(runtime, workBSub.ref.artifactId, workBV2.ref.revisionId, 2, "作品B第三版字幕。");
    const approveV5 = async () => {
      await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV5.ref, subV5.digest);
      await approveWorkSubtitle(runtime, convId, workB.workId, workBSub.groupId!, workBSub.itemId!, workBV3.ref, workBV3.digest);
    };

    // (6) 本轮发送记录显式绑定 workA，但尝试渲染 workB（即使 workB 字幕已认可）
    const rMismatchedTurnWork = await runSingleToolTurn(
      delegatePrompt,
      buildSubtitledRenderArgs(workB.workId, park, workBV3.ref),
      {
        target: { workId: workA.workId, artifactId: preWaitSub.ref.artifactId, revisionId: subV5.ref.revisionId },
        beforeTool: approveV5,
      },
    );
    assertSubtitleWaitRejection(rMismatchedTurnWork, "本轮绑定 workA 但渲染 workB");

    // (7) 未绑定字幕（workId=null）
    const subV6 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV5.ref.revisionId, 5, "第六版字幕。");
    const rUnbound = await runSingleToolTurn(delegatePrompt, buildSubtitledRenderArgs(workA.workId, park, unboundSub.ref), {
      beforeTool: async () => {
        await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV6.ref, subV6.digest);
      },
    });
    assertSubtitleWaitRejection(rUnbound, "未绑定字幕");

    // (8) 仅中间操作带已认可字幕、最终输出操作缺字幕 -> 必须拒绝
    const subV7 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV6.ref.revisionId, 6, "第七版字幕。");
    const rIntermediateOnly = await runSingleToolTurn(
      delegatePrompt,
      buildSubtitledRenderArgs(workA.workId, park, null, { prependOpWithSubtitle: subV7.ref }),
      {
        beforeTool: async () => {
          await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV7.ref, subV7.digest);
        },
      },
    );
    assertSubtitleWaitRejection(rIntermediateOnly, "仅中间操作带字幕、最终操作缺字幕");

    // (9) 字幕音源不是最终渲染实际采用的声音（A: 另一配音 otherVoice；B: 视频原声被 originalGain=0 静音）
    const wrongAudioV3 = upgradeSubtitleRevision(runtime, wrongAudioSub.ref.artifactId, wrongAudioV2.ref.revisionId, 2, "其他配音字幕v3。");
    const rWrongAudio = await runSingleToolTurn(
      delegatePrompt,
      buildSubtitledRenderArgs(workA.workId, park, wrongAudioV3.ref),
      {
        beforeTool: async () => {
          await approveWorkSubtitle(runtime, convId, workA.workId, wrongAudioSub.groupId!, wrongAudioSub.itemId!, wrongAudioV3.ref, wrongAudioV3.digest);
        },
      },
    );
    assertSubtitleWaitRejection(rWrongAudio, "字幕音源与最终渲染声音不匹配");

    const subV8 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV7.ref.revisionId, 7, "第八版字幕。");
    const rMutedVideo = await runSingleToolTurn(
      delegatePrompt,
      buildSubtitledRenderArgs(workA.workId, park, subV8.ref, { originalGain: 0 }),
      {
        beforeTool: async () => {
          await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV8.ref, subV8.digest);
        },
      },
    );
    assertSubtitleWaitRejection(rMutedVideo, "最终渲染已静音该视频原声");

    // (10) 多轨字幕：主轨已认可最新 v9，但 otherTracks 混入旧版 subV7 -> 拒绝
    const subV9 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV8.ref.revisionId, 8, "第九版字幕。");
    const rMultiTrackBad = await runSingleToolTurn(
      delegatePrompt,
      buildSubtitledRenderArgs(workA.workId, park, subV9.ref, { otherTracks: [subV7.ref] }),
      {
        beforeTool: async () => {
          await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV9.ref, subV9.digest);
        },
      },
    );
    assertSubtitleWaitRejection(rMultiTrackBad, "多轨含旧版字幕");

    // (11) 探测后落单前防变更（TOCTOU）：预检通过后在 probeRenderInputs 读取文件期间将字幕改版为未认可 v11 -> 落单前二次核验拦截
    const subV10 = upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV9.ref.revisionId, 9, "第十版已认可字幕。");
    const origFilePath = runtime.production!.blobs.filePath.bind(runtime.production!.blobs);
    let mutatedDuringProbe = false;
    runtime.production!.blobs.filePath = (digest: string) => {
      if (!mutatedDuringProbe) {
        mutatedDuringProbe = true;
        upgradeSubtitleRevision(runtime, preWaitSub.ref.artifactId, subV10.ref.revisionId, 10, "探测期间改版未认可v11。");
      }
      return origFilePath(digest);
    };
    try {
      const rToctou = await runSingleToolTurn(
        delegatePrompt,
        buildSubtitledRenderArgs(workA.workId, park, subV10.ref),
        {
          beforeTool: async () => {
            await approveWorkSubtitle(runtime, convId, workA.workId, preWaitSub.groupId!, preWaitSub.itemId!, subV10.ref, subV10.digest);
          },
        },
      );
      assert.equal(mutatedDuringProbe, true, "应真实触发探测期字幕改版竞态");
      assertSubtitleWaitRejection(rToctou, "探测后落单前字幕改版 TOCTOU");
    } finally {
      runtime.production!.blobs.filePath = origFilePath;
    }

    assert.equal(runCount(runtime, convId), 0, "上述全部边界负例必须保持 0 条渲染运行");
  });

  test("字幕解锁核验仅收敛预期 AgentError：缺失输入直接拒返，数据库异常原样 rethrow 不静默跳过", async t => {
    const dir = path.join(root, "case-subtitle-catch-narrowing");
    const runtime = await buildLocalRuntime(dir);
    t.after(() => runtime.close());

    const convId = runtime.service.createConversation(OWNER_ID, { commandId: nextCmd(), title: "catch 收窄" }).conversation.id;
    const work = seedConfirmedWork(runtime.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, "catch 收窄");
    const park = await seedUploadedParkMov(runtime, convId, parkMovPath);
    const sub = seedWorkSubtitle(runtime, convId, work.workId, park.ref, "待审与异常边界。");
    await approveWorkSubtitle(runtime, convId, work.workId, sub.groupId!, sub.itemId!, sub.ref, sub.digest);

    const scope = { ownerId: OWNER_ID, conversationId: convId };
    const validArgs = buildSubtitledRenderArgs(work.workId, park, sub.ref);

    // 1) 缺失的 artifact_revision 输入属于预期 AgentError，应直接返回失败原因而非 catch 后继续跳过
    const [firstOp, ...restOps] = validArgs.operations;
    const withMissingInput: ToolRenderProject = {
      ...validArgs,
      operations: [
        {
          ...firstOp,
          inputs: [
            ...firstOp.inputs,
            { kind: "artifact_revision" as const, artifactId: "art-missing", revisionId: "rev-missing", digest: "deadbeef" },
          ],
        },
        ...restOps,
      ],
    };
    const missingRes = verifyApprovedSubtitlesForRenderWaitUnlock(runtime.database, scope, work.workId, withMissingInput, 0);
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.reason, /媒体输入无效或已失效/);

    // 2) 三处 catch（输入解析、主字幕解析、同作品其他字幕巡检）遇数据库未知异常必须原样 rethrow
    const origPrepare = runtime.database.prepare.bind(runtime.database);
    const assertThrowsOnMatch = (sqlPattern: RegExp, failOnHit: number, label: string) => {
      let hits = 0;
      runtime.database.prepare = ((sql: string) => {
        if (sqlPattern.test(sql) && ++hits === failOnHit) {
          throw new Error(`SQLITE_IOERR:${label}`);
        }
        return origPrepare(sql);
      }) as typeof runtime.database.prepare;
      try {
        assert.throws(
          () => verifyApprovedSubtitlesForRenderWaitUnlock(runtime.database, scope, work.workId, validArgs, 0),
          new RegExp(`SQLITE_IOERR:${label}`),
          `${label} 处数据库异常不得被 catch 吞掉`,
        );
      } finally {
        runtime.database.prepare = origPrepare;
      }
    };

    assertThrowsOnMatch(/FROM artifacts\b/i, 1, "input-scoped-revision");
    assertThrowsOnMatch(/SELECT 1 FROM work_review_confirmations\b/i, 1, "primary-resolved-subtitle");
    assertThrowsOnMatch(/SELECT 1 FROM work_review_confirmations\b/i, 2, "other-subtitle-audit");
  });
});
