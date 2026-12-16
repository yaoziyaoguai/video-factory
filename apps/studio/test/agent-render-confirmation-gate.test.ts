import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import type { AgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { RevisionRef, ToolEditVideo, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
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

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), "frame-wait-confirm-"));
    parkMovPath = path.join(root, "park.mov");
    // 复用实测场景规格：9.009s 横屏 QuickTime（park.mov）含 440Hz 原声。
    await run("ffmpeg", [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=#3a7a4a:s=640x360:r=24:d=9.009",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=9.009",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-shortest",
      parkMovPath,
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
});
