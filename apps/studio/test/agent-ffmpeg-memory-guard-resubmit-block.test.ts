import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import {
  enqueueContinuationOnRunTerminal,
  findSameDelegationFfmpegMemoryGuardTrip,
  getContinuationForProposal,
  recordContinuationDeliveryRun,
  resolveRootUserDelegationForRequest,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import { AgentError } from "../src/server/agent/errors.js";
import type { FfmpegMemorySample } from "../src/server/agent/ffmpeg-memory-guard.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry, realRenderValidator } from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { attemptOutput, attemptsFor, recordAttemptOutput, runRow } from "../src/server/agent/production-store.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type {
  ProductionIntent,
  RenderParameters,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { localRenderIntentOf } from "./helpers/tool-args.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const OWNER_ID = "local-owner";
const HOST_DIAG_LEAK_RE = /\b(?:PID|PSI|MemAvailable|VmRSS|RSS|avg10)\b|\/proc\//i;

function makeSample(overrides: Partial<FfmpegMemorySample> & { sampledAtMs: number; psiFullTotalUs: number }): FfmpegMemorySample {
  return {
    memTotalBytes: 7 * GiB,
    memAvailableBytes: 201 * MiB,
    childRssBytes: Math.round(2.76 * GiB),
    psiFullAvg10: 86,
    ...overrides,
  };
}

function assertCleanUserText(text: string | null | undefined, label: string): void {
  assert.ok(text && text.trim().length > 0, `${label} 不得为空`);
  assert.doesNotMatch(text, HOST_DIAG_LEAK_RE, `${label} 不得向用户暴露主机 PID/PSI/MemAvailable/RSS 等底层诊断：${text}`);
  assert.doesNotMatch(text, /^\s*\{/, `${label} 不得向用户泄漏原始 JSON：${text}`);
}

function seedMediaArtifact(
  runtime: AgentRuntime,
  conversationId: string,
  clock: () => string,
  title = "测试素材片段",
  workId: string | null = null,
  bytes?: Buffer,
  durationMs = 4000,
) {
  const blob = runtime.production!.blobs.persist(OWNER_ID, conversationId, bytes ?? Buffer.from("0123456789fake-mp4-data"), "video/mp4", durationMs);
  const content = { format: "media" as const, blobId: blob.id, mimeType: "video/mp4" as const, durationMs };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const digest = digestOf(content);
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)",
  ).run(artifactId, conversationId, OWNER_ID, title, "video", workId, revisionId, nextSeq(runtime.database, "artifacts", conversationId), clock(), clock());
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at) VALUES(?,?,1,NULL,'user_upload',?,?,?)",
  ).run(revisionId, artifactId, digest, canonicalJson(content), clock());
  runtime.database.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revisionId, blob.id);
  return {
    blob,
    ref: { kind: "artifact_revision" as const, artifactId, revisionId, digest },
  };
}

function seedUserRequest(
  runtime: AgentRuntime,
  conversationId: string,
  clock: () => string,
  text: string,
  state: "running" | "completed" = "running",
): { requestId: string; messageId: string } {
  const requestId = newAgentId("req");
  const messageId = newAgentId("msg");
  const now = clock();
  insertMessage(runtime.database, now, {
    id: messageId,
    ownerId: OWNER_ID,
    conversationId,
    requestId,
    role: "user",
    kind: "chat",
    state,
    text,
    target: null,
    createdSeq: nextSeq(runtime.database, "messages", conversationId),
    references: emptyReferences(),
  });
  runtime.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
    .run(canonicalJson(buildInstructionFacts(text)), messageId);
  insertQueuedRequest(runtime.database, now, {
    id: requestId,
    ownerId: OWNER_ID,
    conversationId,
    commandId: `cmd-${requestId}`,
    text,
    target: null,
    skillId: null,
    modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(runtime.database, conversationId),
    messageId,
  });
  const modelBinding = canonicalJson({
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline",
    configurationRevisionId: "rev-1",
  });
  runtime.database.prepare("UPDATE requests SET state = ?, execution_epoch = 1, model_binding_json = ? WHERE id = ?")
    .run(state, modelBinding, requestId);
  return { requestId, messageId };
}

function makeOrderedRenderProject(
  work: { workId: string; reviewInput: ProductionIntent["reviewInputs"][number] },
  ref: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string },
  title: string,
  purpose: "draft" | "production" = "production",
): ToolRenderProject {
  const intent: ProductionIntent = {
    workId: work.workId,
    title,
    inputSources: [ref],
    reviewInputs: purpose === "production" ? [work.reviewInput] : [],
    purpose,
    scope: title,
    operations: [{
      operationId: "render",
      outputSlot: "final",
      kind: "render",
      model: null,
      inputs: [ref],
      maxCreateAttempts: 1,
      parameters: { assembly: "ordered_concat", format: "mp4", width: 640, height: 360, fps: 24 } satisfies Extract<RenderParameters, { assembly: "ordered_concat" }>,
    }],
    finalOutput: { operationId: "render", outputSlot: "final" },
    outputTarget: finalVideoTarget(title),
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  return localRenderIntentOf(intent);
}

function makeFakeFfmpegScripts(dir: string) {
  const fakeFfprobe = path.join(dir, "fake-ffprobe.cjs");
  writeFileSync(fakeFfprobe, `#!${process.execPath}
    const fs = require("node:fs");
    const target = process.argv[process.argv.length - 1];
    if (!fs.existsSync(target) || fs.statSync(target).size < 8) {
      process.stderr.write("Invalid data found when processing input\\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "4.0" },
      streams: [{
        codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 640, height: 360,
        r_frame_rate: "24/1", avg_frame_rate: "24/1", duration: "4.0", nb_frames: "96"
      }],
    }));
  `, "utf8");
  chmodSync(fakeFfprobe, 0o755);

  const ffmpegReady = path.join(dir, "ffmpeg-ready.flag");
  const modeFile = path.join(dir, "ffmpeg-mode.txt");
  writeFileSync(modeFile, "crisis", "utf8");

  const fakeFfmpeg = path.join(dir, "fake-ffmpeg.cjs");
  // 支持按模式文件切换：crisis=挂起等待内存守护终止；fail=普通非零退出；succeed=写出带 moov-before-mdat 的最小 mp4 并正常退出。
  writeFileSync(fakeFfmpeg, `#!${process.execPath}
    const fs = require("node:fs");
    const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "crisis";
    // inspectFinalCut 解码检查走 -f null -，直接通过
    if (process.argv.includes("null")) {
      process.exit(0);
    }
    if (mode === "fail") {
      process.stderr.write("simulated ordinary ffmpeg error\\n");
      process.exit(1);
    }
    if (mode === "succeed") {
      const outPath = process.argv[process.argv.length - 1];
      // 构造最小合法 faststart MP4 盒子头（ftyp + moov + mdat），满足 inspectMp4Faststart + fakeFfprobe
      const box = (type, payloadLen) => {
        const buf = Buffer.alloc(8 + payloadLen);
        buf.writeUInt32BE(8 + payloadLen, 0);
        buf.write(type, 4, 4, "ascii");
        return buf;
      };
      const mp4 = Buffer.concat([box("ftyp", 12), box("moov", 16), box("mdat", 32)]);
      fs.writeFileSync(outPath, mp4);
      process.exit(0);
    }
    const tmp = ${JSON.stringify(`${ffmpegReady}.tmp`)};
    fs.writeFileSync(tmp, String(process.pid), "utf8");
    fs.renameSync(tmp, ${JSON.stringify(ffmpegReady)});
    setInterval(() => {}, 1000);
  `, "utf8");
  chmodSync(fakeFfmpeg, 0o755);

  return { fakeFfprobe, fakeFfmpeg, ffmpegReady, modeFile };
}

async function createTestRuntime(
  dir: string,
  options?: {
    memoryGuardMode?: () => "crisis" | "healthy";
  },
) {
  const scripts = makeFakeFfmpegScripts(dir);
  let tick = 0;
  const clock = () => new Date(Date.parse("2026-12-22T04:00:00.000Z") + ++tick * 1000).toISOString();
  let sampleStep = 0;
  let portRef!: LocalRenderPort;
  const guardMode = options?.memoryGuardMode ?? (() => "crisis");

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "rt"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "rev-1" },
      name: "Faux", kind: "text", features: ["chat", "tools"], availability: "configured",
      verificationNote: "offline", isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (db, blobs) => {
        portRef = new LocalRenderPort(db, blobs, clock, {
          workRoot: path.join(dir, "work"),
          ffmpegPath: scripts.fakeFfmpeg,
          ffprobePath: scripts.fakeFfprobe,
          memoryGuard: {
            platform: "linux",
            thresholds: { sampleIntervalMs: 20, consecutiveCriticalSamples: 2, graceKillMs: 200 },
            sampler: async () => {
              if (guardMode() !== "crisis" || !existsSync(scripts.ffmpegReady)) {
                return makeSample({ sampledAtMs: 0, memAvailableBytes: 2 * GiB, psiFullTotalUs: 1_000_000, psiFullAvg10: 0 });
              }
              const step = sampleStep++;
              return makeSample({
                sampledAtMs: (step + 1) * 2_000,
                psiFullTotalUs: 1_000_000 + (step + 1) * 1_720_000,
                psiFullAvg10: 86,
              });
            },
          },
        });
        return {
          port: portRef,
          catalog: () => ({
            "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: false },
            "render:mixed_concat": { ...mixedRenderCatalogEntry(), probeRenderInputs: false },
          }),
          models: () => [],
        };
      },
    },
  });

  const resetReadyFlag = async () => {
    sampleStep = 0;
    await rm(scripts.ffmpegReady, { force: true });
  };

  return { runtime, portRef, clock, scripts, resetReadyFlag };
}

test("1. 同轮熔断阻断 vs 后轮新指令放行：同作品同源用户委托阻断 render_project / direct / patch / Pi 同轮重发，用户态不暴露 PID/PSI，后轮新指令与 steer 放行", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mem-resubmit-1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let mode: "crisis" | "healthy" = "crisis";
  const { runtime, clock, scripts, resetReadyFlag } = await createTestRuntime(dir, {
    memoryGuardMode: () => mode,
  });
  t.after(() => runtime.close());

  const conv = runtime.service.createConversation(OWNER_ID, { commandId: "conv-1", title: "同轮熔断对照" }).conversation;
  const work = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "17段混剪作品");
  const clip = seedMediaArtifact(runtime, conv.id, clock, "素材片段1");

  // 1a. 先构造同一作品的一条已成功基线成片（来自更早一轮），用于后续验证同轮 edit_video(patch) 也会被硬阻断。
  const baseTurn = seedUserRequest(runtime, conv.id, clock, "先做一版基础拼接", "completed");
  writeFileSync(scripts.modeFile, "succeed", "utf8");
  mode = "healthy";
  const baseProject = makeOrderedRenderProject(work, clip.ref, "基础成片");
  const baseReceipt = runtime.production!.admitLocalRender(OWNER_ID, conv.id, baseTurn, baseProject);
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, baseReceipt.run.id).state, "succeeded");

  // 1b. 当前轮（Turn 1）触发 Linux 本地 ffmpeg 内存熔断
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "crisis", "utf8");
  mode = "crisis";
  const turn1 = seedUserRequest(runtime, conv.id, clock, "把这些素材混剪成完整成片", "running");
  const run1Receipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    turn1,
    makeOrderedRenderProject(work, clip.ref, "17段混剪成片"),
  );
  await runtime.worker!.pollOnce();

  const run1 = runtime.service.getRun(OWNER_ID, run1Receipt.run.id);
  const attempts1 = attemptsFor(runtime.database, run1.id);
  assert.equal(run1.state, "failed");
  assert.equal(attempts1.length, 1);

  // 内部结构化回执保留诊断指标（含 MemAvailable/PID/RSS/PSI），而用户态简洁且不暴露 PID/PSI/MemAvailable/RSS
  const rawReceipt = attemptOutput(runtime.database, attempts1[0]!.id);
  assert.equal(rawReceipt?.exit_kind, "failed");
  assert.ok(rawReceipt?.detail?.trim().startsWith("{"), "内部回执应复用结构化 JSON 标志");
  const parsedReceipt = JSON.parse(rawReceipt!.detail!) as Record<string, unknown>;
  assert.equal(parsedReceipt.kind, "ffmpeg_memory_guard");
  assert.equal(parsedReceipt.platform, "linux");
  assert.equal(parsedReceipt.blockSameTurnResubmit, true);
  assert.match(String(parsedReceipt.diagnostic ?? ""), /MemAvailable.*PID=.*RSS=.*PSI memory full/);

  assertCleanUserText(run1.issue?.message, "run.issue.message");
  const notices = runtime.database.prepare(
    "SELECT text FROM messages WHERE conversation_id = ? AND role = 'system_notice' ORDER BY rowid DESC LIMIT 1",
  ).pluck().all(conv.id) as string[];
  assertCleanUserText(notices[0], "终态 system_notice");

  const continuity = runtime.production!.readRunContinuity(OWNER_ID, run1.id);
  assertCleanUserText(continuity.operationOutputs[0]?.issueMessage, "read_run continuity.issueMessage");

  // 1c. 同轮重发硬阻断：render_project（直调受理点）、edit_video(direct)、edit_video(patch) 均被执行层拒绝，不创建新 run
  const runCountBefore = runtime.database.prepare("SELECT COUNT(*) FROM production_runs WHERE work_id = ?").pluck().get(work.workId) as number;

  assert.throws(
    () => runtime.production!.admitLocalRender(
      OWNER_ID,
      conv.id,
      turn1,
      makeOrderedRenderProject(work, clip.ref, "同轮重发尝试"),
    ),
    (err: unknown) => {
      assert.ok(err instanceof AgentError);
      assert.equal(err.code, "AUTHORIZATION_REQUIRED");
      assertCleanUserText(err.message, "同轮阻断报错");
      return true;
    },
    "同作品同源用户委托再次调用共享受理点必须硬阻断",
  );

  // 通过 BusinessTools 验证 edit_video(direct) 与 edit_video(patch) 同样被阻断
  const tools = new BusinessTools(
    runtime.database,
    clock,
    () => ({
      "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: false },
      "render:mixed_concat": { ...mixedRenderCatalogEntry(), probeRenderInputs: false },
    }),
    undefined,
    runtime.production!.blobs,
    undefined,
    runtime.production,
    undefined,
    false,
    undefined,
    runtime.service.edits,
  );
  const ctx1 = {
    actorId: OWNER_ID,
    conversationId: conv.id,
    requestId: turn1.requestId,
    executionEpoch: 1,
    toolCallId: "tc-direct-retry",
    target: null,
    actionSourceMessageId: turn1.messageId,
  } as RequestContext;

  await assert.rejects(
    () => tools.editVideo(ctx1, {
      action: "direct",
      workId: work.workId,
      title: "同轮 direct 重发",
      clips: [{ source: clip.ref, startMs: 0, endMs: 2000 }],
    } as never),
    (err: unknown) => {
      assert.ok(err instanceof AgentError);
      assert.equal(err.code, "AUTHORIZATION_REQUIRED");
      assertCleanUserText(err.message, "同轮 direct 阻断报错");
      return true;
    },
    "同轮 edit_video(direct) 必须硬阻断",
  );

  const baseOutput = runtime.service.getRun(OWNER_ID, baseReceipt.run.id).outputRevisions[0]!;
  await assert.rejects(
    () => tools.editVideo({ ...ctx1, toolCallId: "tc-patch-retry" }, {
      action: "patch",
      workId: work.workId,
      sourceVideo: { artifactId: baseOutput.artifactId, revisionId: baseOutput.revisionId, digest: clip.ref.digest },
      pictureReplacements: [{ startMs: 0, endMs: 1000, source: clip.ref }],
    } as never),
    (err: unknown) => {
      // 注意：先验证哪怕是 patch 独立源视频（若 digest 合法），也要被执行层内存熔断拦下
      return err instanceof AgentError;
    },
  );
  // 用基线成片真实 digest 验证 patch 明确落入 AUTHORIZATION_REQUIRED 内存熔断阻断
  const baseRevDigest = runtime.database.prepare("SELECT digest FROM artifact_revisions WHERE id = ?")
    .pluck().get(baseOutput.revisionId) as string;
  await assert.rejects(
    () => tools.editVideo({ ...ctx1, toolCallId: "tc-patch-retry-real" }, {
      action: "patch",
      workId: work.workId,
      sourceVideo: { artifactId: baseOutput.artifactId, revisionId: baseOutput.revisionId, digest: baseRevDigest },
      pictureReplacements: [{ startMs: 0, endMs: 1000, source: clip.ref }],
    } as never),
    (err: unknown) => {
      assert.ok(err instanceof AgentError);
      assert.equal(err.code, "AUTHORIZATION_REQUIRED");
      assertCleanUserText(err.message, "同轮 patch 阻断报错");
      return true;
    },
    "同轮 edit_video(patch) 必须硬阻断",
  );

  const runCountAfterBlocked = runtime.database.prepare("SELECT COUNT(*) FROM production_runs WHERE work_id = ?").pluck().get(work.workId) as number;
  assert.equal(runCountAfterBlocked, runCountBefore, "同轮所有重发尝试都不得新增 production_runs");

  // 1d. 同轮内用户显式插话 steer（新消息 ID）与后轮用户明确新消息（新 request + 新 message）均正常放行
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "succeed", "utf8");
  mode = "healthy";

  const steerMsgId = newAgentId("msg");
  insertMessage(runtime.database, clock(), {
    id: steerMsgId,
    ownerId: OWNER_ID,
    conversationId: conv.id,
    requestId: turn1.requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "改成精简版重新剪一次",
    target: null,
    createdSeq: nextSeq(runtime.database, "messages", conv.id),
    references: emptyReferences(),
  });
  const steerReceipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    { requestId: turn1.requestId, messageId: steerMsgId },
    makeOrderedRenderProject(work, clip.ref, "用户插话精简重做"),
  );
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, steerReceipt.run.id).state, "succeeded");

  // 后轮明确新消息（Turn 2）放行并成功完成
  const turn2 = seedUserRequest(runtime, conv.id, clock, "我已缩减为少量素材，重新剪成一版成片", "running");
  const run2Receipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    turn2,
    makeOrderedRenderProject(work, clip.ref, "后轮新指令重做成片"),
  );
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, run2Receipt.run.id).state, "succeeded");

  // 1e. >16 反例：在同作品追加 20 条更晚的其它失败运行（含其他轮内存熔断与普通失败）后，仍必须可靠拦住 turn1，绝不能因 LIMIT 16 截断漏拦
  const baseRun1Detail = rawReceipt!.detail!;
  for (let i = 0; i < 20; i += 1) {
    const otherTurn = seedUserRequest(runtime, conv.id, clock, `其它轮失败任务-${i}`, "completed");
    const otherRun = runtime.production!.admitLocalRender(
      OWNER_ID,
      conv.id,
      otherTurn,
      makeOrderedRenderProject(work, clip.ref, `更晚失败-${i}`, "draft"),
    );
    const attId = newAgentId("att");
    runtime.database.prepare(
      "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billing_final) VALUES(?,?, 'render', 1, ?, 'observed', 'failed', 0, 1)",
    ).run(attId, otherRun.run.id, newAgentId("sub"));
    recordAttemptOutput(runtime.database, clock(), attId, {
      exitKind: "failed",
      detail: i < 18 ? baseRun1Detail : "ordinary failure",
    });
    runtime.database.prepare("UPDATE production_operations SET state='failed' WHERE run_id=?").run(otherRun.run.id);
    runtime.database.prepare("UPDATE production_runs SET state='failed' WHERE id=?").run(otherRun.run.id);
    runtime.database.prepare("DELETE FROM production_input_locks WHERE run_id=?").run(otherRun.run.id);
  }
  assert.throws(
    () => runtime.production!.admitLocalRender(
      OWNER_ID,
      conv.id,
      turn1,
      makeOrderedRenderProject(work, clip.ref, "超过16条其它失败后同轮重发"),
    ),
    (err: unknown) => err instanceof AgentError && err.code === "AUTHORIZATION_REQUIRED",
    "同作品存在超过 16 条更晚其它失败运行后，仍必须命中原委托内存熔断并硬阻断（不得被 LIMIT 16 截断漏拦）",
  );
  // 对照：紧接着新的第 3 轮用户明确重做仍照常放行
  const turn3 = seedUserRequest(runtime, conv.id, clock, "清理素材后的新一轮重做", "running");
  const run3Receipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    turn3,
    makeOrderedRenderProject(work, clip.ref, "超过16条后新轮重做"),
  );
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, run3Receipt.run.id).state, "succeeded");
});

test("2. 自动续剪与交付 QC 局改（付费接续 + 纯本地交付 QC）：内存熔断终态立即取消/止损不排重试轮，同源委托重发硬阻断，后轮新指令放行", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mem-resubmit-2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let mode: "crisis" | "healthy" = "crisis";
  const { runtime, clock, scripts, resetReadyFlag } = await createTestRuntime(dir, {
    memoryGuardMode: () => mode,
  });
  t.after(() => runtime.close());

  const conv = runtime.service.createConversation(OWNER_ID, { commandId: "conv-2", title: "接续与QC内存熔断" }).conversation;
  const workPaid = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "付费接续作品");
  const clip = seedMediaArtifact(runtime, conv.id, clock, "接续素材");

  // 2a. 付费接续的交付 QC 局改渲染触发 Linux ffmpeg 内存熔断：
  // 构造已完成的付费原片运行 + director_continuations（含 lastUsableVersion）+ 正在执行的 QC 局改回合与局改渲染 run
  const userTurnPaid = seedUserRequest(runtime, conv.id, clock, "把全部素材直接自动剪成完整成片并自检交付", "completed");
  const proposalId = newAgentId("prop");
  const paidRunId = newAgentId("run");
  const paidSnpId = newAgentId("snp");
  const now = clock();
  const dummySpec = {
    type: "paid_production",
    workId: workPaid.workId,
    title: "付费原片",
    scope: "付费原片",
    purpose: "production",
    inputSources: [clip.ref],
    reviewInputs: [workPaid.reviewInput],
    operations: [{
      operationId: "render_paid",
      outputSlot: "final",
      kind: "render",
      model: null,
      inputs: [clip.ref],
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      parameters: { assembly: "ordered_concat", format: "mp4", width: 640, height: 360, fps: 24 },
    }],
    finalOutput: { operationId: "render_paid", outputSlot: "final" },
    outputTarget: finalVideoTarget("付费原片"),
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  runtime.database.prepare(
    "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','免费','2099-01-01T00:00:00.000Z',?,1,1,?,?)",
  ).run(proposalId, conv.id, OWNER_ID, digestOf(dummySpec), canonicalJson(dummySpec), paidRunId, now, now);
  runtime.database.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(paidSnpId, canonicalJson(dummySpec), digestOf(dummySpec), now);
  runtime.database.prepare(
    "INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,NULL,'付费原片',NULL,'succeeded',1,?,?)",
  ).run(paidRunId, OWNER_ID, conv.id, workPaid.workId, paidSnpId, proposalId, now, now);
  runtime.database.prepare(
    "INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,'succeeded')",
  ).run(paidRunId, "render_paid", canonicalJson(dummySpec.operations[0]));

  // 先产出一版可用成片（lastUsableVersion），随后进入 QC 局改回合 R_qc
  writeFileSync(scripts.modeFile, "succeed", "utf8");
  mode = "healthy";
  const contReqId = newAgentId("req");
  const contMsgId = newAgentId("msg");
  const contId = newAgentId("cnt");
  insertMessage(runtime.database, clock(), {
    id: contMsgId, ownerId: OWNER_ID, conversationId: conv.id, requestId: contReqId,
    role: "system_notice", kind: "notice", state: "completed", text: "正在自动本地剪成成片。",
    target: null, createdSeq: nextSeq(runtime.database, "messages", conv.id), references: emptyReferences(),
  });
  insertQueuedRequest(runtime.database, clock(), {
    id: contReqId, ownerId: OWNER_ID, conversationId: conv.id, commandId: `cont:${contId}`,
    text: "[frame-system-continuation]", target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(runtime.database, conv.id), messageId: contMsgId,
  });
  runtime.database.prepare("UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(contReqId);
  const usableReceipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    { requestId: contReqId, messageId: contMsgId },
    makeOrderedRenderProject(workPaid, clip.ref, "初版可用成片", "draft"),
  );
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, usableReceipt.run.id).state, "succeeded");
  const usableOut = runtime.service.getRun(OWNER_ID, usableReceipt.run.id).outputRevisions[0]!;

  // 建立交付 QC 复查回合 R_qc，并在其下提交局改渲染 patchRun
  const qcReqId = newAgentId("req");
  const qcMsgId = newAgentId("msg");
  insertMessage(runtime.database, clock(), {
    id: qcMsgId, ownerId: OWNER_ID, conversationId: conv.id, requestId: qcReqId,
    role: "system_notice", kind: "notice", state: "running", text: "交付前自动回看检测到疑点，正在局改。",
    target: null, createdSeq: nextSeq(runtime.database, "messages", conv.id), references: emptyReferences(),
  });
  insertQueuedRequest(runtime.database, clock(), {
    id: qcReqId, ownerId: OWNER_ID, conversationId: conv.id, commandId: `cont-qc:${contId}:${usableReceipt.run.id}`,
    text: "[frame-system-continuation] QC 局改", target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(runtime.database, conv.id), messageId: qcMsgId,
  });
  runtime.database.prepare("UPDATE requests SET state='running', execution_epoch=1, model_binding_json=? WHERE id=?")
    .run(canonicalJson({ providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "rev-1" }), qcReqId);

  const delegation: ContinuationDelegationPayload = {
    originalText: "把全部素材直接自动剪成完整成片并自检交付",
    targetDurationSeconds: null,
    requestedDurationSeconds: null,
    proposalTitle: "付费原片",
    proposalPurpose: "production",
    sources: [],
    allowedRevisionIds: [clip.ref.revisionId],
    allowedBlobIds: [clip.blob.id],
    deliveryQc: {
      active: true,
      phase: "reviewing",
      mode: "fix_defects",
      round: 1,
      currentRunId: usableReceipt.run.id,
      currentArtifactId: usableOut.artifactId,
      currentRevisionId: usableOut.revisionId,
      currentRevisionNumber: 1,
      lastUsableVersion: {
        runId: usableReceipt.run.id,
        artifactId: usableOut.artifactId,
        revisionId: usableOut.revisionId,
        revisionNumber: 1,
        defectSignature: "sig-1",
        actionableCount: 1,
        blockingCount: 0,
        usable: true,
        checkedAt: clock(),
      },
      runHistory: [],
      checkedRunIds: [usableReceipt.run.id],
      seenDefectSignatures: ["sig-1"],
      attemptedPatchFingerprints: [],
    },
  };
  const sourceMsgSeq = runtime.database.prepare("SELECT created_seq FROM messages WHERE id = ?").pluck().get(userTurnPaid.messageId) as number;
  runtime.database.prepare(`
    INSERT INTO director_continuations(
      id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
      proposal_id, run_id, authorization_action_id, continuation_request_id, delivery_run_id,
      state, attempt_count, max_attempts, delegation_json, cancel_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'running', 1, 1, ?, NULL, ?, ?)
  `).run(
    contId, OWNER_ID, conv.id, workPaid.workId, userTurnPaid.requestId, userTurnPaid.messageId, sourceMsgSeq,
    proposalId, paidRunId, qcReqId, usableReceipt.run.id, canonicalJson(delegation), now, now,
  );

  // QC 局改回合提交 patchRun，触发 Linux ffmpeg 内存熔断
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "crisis", "utf8");
  mode = "crisis";
  const patchRunReceipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    { requestId: qcReqId, messageId: qcMsgId },
    makeOrderedRenderProject(workPaid, clip.ref, "QC局改渲染", "draft"),
    undefined,
    usableReceipt.run.id,
  );
  recordContinuationDeliveryRun(runtime.database, clock(), contId, patchRunReceipt.run.id);
  runtime.database.prepare("UPDATE director_continuations SET state='waiting_for_run' WHERE id=?").run(contId);

  const reqCountBeforeCrash = runtime.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id = ?").pluck().get(conv.id) as number;
  await runtime.worker!.pollOnce();

  const patchRun = runtime.service.getRun(OWNER_ID, patchRunReceipt.run.id);
  assert.equal(patchRun.state, "failed");
  assertCleanUserText(patchRun.issue?.message, "QC 局改 run.issue.message");

  // 绝不能再排队 patch_failed_recovery 续剪请求！且接续已被取消并标记 ffmpeg_memory_guard
  const reqCountAfterCrash = runtime.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id = ?").pluck().get(conv.id) as number;
  assert.equal(reqCountAfterCrash, reqCountBeforeCrash, "交付 QC 局改触发内存熔断后绝不能自动排队 patch_failed_recovery 续剪回合");
  const contAfter = getContinuationForProposal(runtime.database, proposalId)!;
  assert.equal(contAfter.state, "cancelled", "内存熔断终态应复用既有取消步骤终止接续");
  assert.equal(contAfter.cancel_reason, "ffmpeg_memory_guard");
  const qcNotice = runtime.database.prepare(
    "SELECT text FROM messages WHERE conversation_id = ? AND role = 'system_notice' ORDER BY rowid DESC LIMIT 1",
  ).pluck().get(conv.id) as string;
  assertCleanUserText(qcNotice, "交付 QC 内存熔断通知");
  assert.match(qcNotice, /修订 #1|保留/, "交付 QC 内存熔断通知应保留既有可用版本说明");

  // 同源用户委托下的原回合、接续回合、QC 回合再次尝试受理本地渲染必须全部硬阻断
  for (const sameTurnReq of [
    userTurnPaid,
    { requestId: contReqId, messageId: contMsgId },
    { requestId: qcReqId, messageId: qcMsgId },
  ]) {
    assert.throws(
      () => runtime.production!.admitLocalRender(
        OWNER_ID,
        conv.id,
        sameTurnReq,
        makeOrderedRenderProject(workPaid, clip.ref, "同委托重发", "draft"),
      ),
      (err: unknown) => err instanceof AgentError && err.code === "AUTHORIZATION_REQUIRED",
      `同源用户委托（request=${sameTurnReq.requestId}）不得在内存熔断后重发本地渲染`,
    );
  }

  // 后轮明确新用户指令对同一作品重做：必须放行并成功
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "succeed", "utf8");
  mode = "healthy";
  const newUserTurnPaid = seedUserRequest(runtime, conv.id, clock, "我已减少片段，重新剪成一版成片", "running");
  const redoPaid = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    newUserTurnPaid,
    makeOrderedRenderProject(workPaid, clip.ref, "后轮明确重做", "draft"),
  );
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, redoPaid.run.id).state, "succeeded");

  // 2b. 纯本地交付 QC（无付费提案 lqc_<rootRunId>）：局改触发内存熔断时立刻停止 QC、不排新回合、同源委托阻断、后轮新指令放行
  const workLocal = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "纯本地QC作品");
  const localTurn1 = seedUserRequest(runtime, conv.id, clock, "把这段素材直接自动剪成完整成片", "completed");
  const localRootReceipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    localTurn1,
    makeOrderedRenderProject(workLocal, clip.ref, "纯本地初版", "draft"),
  );
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, localRootReceipt.run.id).state, "succeeded");
  const localRootOut = runtime.service.getRun(OWNER_ID, localRootReceipt.run.id).outputRevisions[0]!;
  const localRootAtt = attemptsFor(runtime.database, localRootReceipt.run.id)[0]!;

  // 写入带可修复缺陷的本地 QC 接续并模拟进入第 1 轮本地 QC 局改
  const localQcReqId = newAgentId("req");
  const localQcMsgId = newAgentId("msg");
  const localContId = `lqc_${localRootReceipt.run.id}`;
  insertMessage(runtime.database, clock(), {
    id: localQcMsgId, ownerId: OWNER_ID, conversationId: conv.id, requestId: localQcReqId,
    role: "system_notice", kind: "notice", state: "running", text: "正在自动局改。",
    target: null, createdSeq: nextSeq(runtime.database, "messages", conv.id), references: emptyReferences(),
  });
  insertQueuedRequest(runtime.database, clock(), {
    id: localQcReqId, ownerId: OWNER_ID, conversationId: conv.id, commandId: `qc_cont:${localRootReceipt.run.id}:${localRootReceipt.run.id}`,
    text: "[frame-system-continuation] 纯本地 QC", target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(runtime.database, conv.id), messageId: localQcMsgId,
  });
  runtime.database.prepare("UPDATE requests SET state='running', execution_epoch=1, model_binding_json=? WHERE id=?")
    .run(canonicalJson({ providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "rev-1" }), localQcReqId);

  const localQcDelegation: ContinuationDelegationPayload = {
    originalText: "把这段素材直接自动剪成完整成片",
    targetDurationSeconds: null,
    requestedDurationSeconds: null,
    proposalTitle: "纯本地初版",
    proposalPurpose: "draft",
    sources: [],
    allowedRevisionIds: [clip.ref.revisionId],
    allowedBlobIds: [clip.blob.id],
    localQcRootRunId: localRootReceipt.run.id,
    deliveryQc: {
      active: true,
      phase: "waiting_reverify",
      mode: "fix_defects",
      round: 1,
      currentRunId: localRootReceipt.run.id,
      currentArtifactId: localRootOut.artifactId,
      currentRevisionId: localRootOut.revisionId,
      currentRevisionNumber: 1,
      lastUsableVersion: {
        runId: localRootReceipt.run.id,
        artifactId: localRootOut.artifactId,
        revisionId: localRootOut.revisionId,
        revisionNumber: 1,
        defectSignature: "local-sig-1",
        actionableCount: 1,
        blockingCount: 0,
        usable: true,
        checkedAt: clock(),
      },
      runHistory: [],
      checkedRunIds: [localRootReceipt.run.id],
      seenDefectSignatures: ["local-sig-1"],
      attemptedPatchFingerprints: [],
    },
  };

  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "crisis", "utf8");
  mode = "crisis";
  const localPatchReceipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    { requestId: localQcReqId, messageId: localQcMsgId },
    makeOrderedRenderProject(workLocal, clip.ref, "纯本地QC局改", "draft"),
    undefined,
    localRootReceipt.run.id,
  );
  const localSrcSeq = runtime.database.prepare("SELECT created_seq FROM messages WHERE id = ?").pluck().get(localTurn1.messageId) as number;
  const localQcStoredRow = {
    id: localContId,
    owner_id: OWNER_ID,
    conversation_id: conv.id,
    work_id: workLocal.workId,
    source_request_id: localTurn1.requestId,
    source_message_id: localTurn1.messageId,
    source_message_seq: localSrcSeq,
    proposal_id: "",
    run_id: localRootReceipt.run.id,
    authorization_action_id: null,
    continuation_request_id: localQcReqId,
    delivery_run_id: localPatchReceipt.run.id,
    state: "waiting_for_run",
    attempt_count: 1,
    max_attempts: 1,
    delegation_json: canonicalJson({
      ...localQcDelegation,
      deliveryQc: { ...localQcDelegation.deliveryQc!, currentRunId: localPatchReceipt.run.id, pendingPatchRunId: localPatchReceipt.run.id },
    }),
    cancel_reason: null,
    created_at: now,
    updated_at: now,
  };
  const rootQcReceipt = JSON.parse(attemptOutput(runtime.database, localRootAtt.id)!.detail!) as Record<string, unknown>;
  rootQcReceipt.localQcContinuation = localQcStoredRow;
  runtime.database.prepare("UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?")
    .run(JSON.stringify(rootQcReceipt), localRootAtt.id);

  const reqCountBeforeLocalCrash = runtime.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id = ?").pluck().get(conv.id) as number;
  await runtime.worker!.pollOnce();

  assert.equal(runtime.service.getRun(OWNER_ID, localPatchReceipt.run.id).state, "failed");
  const reqCountAfterLocalCrash = runtime.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id = ?").pluck().get(conv.id) as number;
  assert.equal(reqCountAfterLocalCrash, reqCountBeforeLocalCrash, "纯本地 QC 局改内存熔断后绝不能再排队新续剪回合");

  // 纯本地 QC 同一源用户委托（localQcReqId 与原 localTurn1）均阻断重发
  for (const sameLocalReq of [localTurn1, { requestId: localQcReqId, messageId: localQcMsgId }]) {
    assert.throws(
      () => runtime.production!.admitLocalRender(
        OWNER_ID,
        conv.id,
        sameLocalReq,
        makeOrderedRenderProject(workLocal, clip.ref, "纯本地同委托重发", "draft"),
      ),
      (err: unknown) => err instanceof AgentError && err.code === "AUTHORIZATION_REQUIRED",
    );
  }

  // 后轮新用户指令重做纯本地作品：必须放行
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "succeed", "utf8");
  mode = "healthy";
  const localTurn2 = seedUserRequest(runtime, conv.id, clock, "换少量片段重新剪一版", "running");
  const localRedo = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    localTurn2,
    makeOrderedRenderProject(workLocal, clip.ref, "纯本地后轮重做", "draft"),
  );
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, localRedo.run.id).state, "succeeded");

  // 2c. 付费运行自身含本地渲染且内存熔断（即使允许清单有已授权素材）：enqueueContinuationOnRunTerminal 必须取消接续而非入队部分失败恢复
  const workPartial = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "部分失败不续剪作品");
  const partialUserTurn = seedUserRequest(runtime, conv.id, clock, "直接帮我生成并自动剪成完整成片", "completed");
  const partialPropId = newAgentId("prop");
  const partialContId = newAgentId("cnt");
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "crisis", "utf8");
  mode = "crisis";
  const partialRunReceipt = runtime.production!.admitLocalRender(
    OWNER_ID,
    conv.id,
    partialUserTurn,
    makeOrderedRenderProject(workPartial, clip.ref, "内存熔断运行", "draft"),
  );
  await runtime.worker!.pollOnce();
  const partialFailedRun = runRow(runtime.database, partialRunReceipt.run.id);
  assert.equal(partialFailedRun.state, "failed");

  const partialSpec = { ...dummySpec, workId: workPartial.workId, title: "部分失败测试" };
  runtime.database.prepare(
    "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','免费','2099-01-01T00:00:00.000Z',?,1,2,?,?)",
  ).run(partialPropId, conv.id, OWNER_ID, digestOf(partialSpec), canonicalJson(partialSpec), partialFailedRun.id, now, now);
  const partialSeq = runtime.database.prepare("SELECT created_seq FROM messages WHERE id = ?").pluck().get(partialUserTurn.messageId) as number;
  runtime.database.prepare(`
    INSERT INTO director_continuations(
      id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
      proposal_id, run_id, authorization_action_id, continuation_request_id, delivery_run_id,
      state, attempt_count, max_attempts, delegation_json, cancel_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'waiting_for_run', 0, 1, ?, NULL, ?, ?)
  `).run(
    partialContId, OWNER_ID, conv.id, workPartial.workId, partialUserTurn.requestId, partialUserTurn.messageId, partialSeq,
    partialPropId, partialFailedRun.id, canonicalJson({
      originalText: "直接帮我生成并自动剪成完整成片",
      targetDurationSeconds: null,
      requestedDurationSeconds: null,
      proposalTitle: "部分失败测试",
      proposalPurpose: "production",
      sources: [],
      allowedRevisionIds: [clip.ref.revisionId],
      allowedBlobIds: [clip.blob.id],
    }), now, now,
  );
  const enqPartial = enqueueContinuationOnRunTerminal(runtime.database, clock(), partialFailedRun, []);
  assert.equal(enqPartial, null, "触发 Linux ffmpeg 内存熔断的运行绝不能触发部分失败自动续剪");
  const partialContAfter = getContinuationForProposal(runtime.database, partialPropId)!;
  assert.equal(partialContAfter.state, "cancelled");
  assert.equal(partialContAfter.cancel_reason, "ffmpeg_memory_guard");

  // 2d. 超 8 层无环续剪链 + 环路/断链续剪（绝不回退自身放行）
  // 构造 10 层 qc_cont 嵌套链（超过原深度 8），仍应精确回溯到真实根委托 localTurn1 并命中熔断阻断
  let prevChainRunId = localRootReceipt.run.id;
  let lastChainReqId = localQcReqId;
  let lastChainMsgId = localQcMsgId;
  for (let hop = 0; hop < 10; hop += 1) {
    const hopReqId = newAgentId("req");
    const hopMsgId = newAgentId("msg");
    const hopRunId = newAgentId("run");
    const hopSnpId = newAgentId("snp");
    insertMessage(runtime.database, clock(), {
      id: hopMsgId, ownerId: OWNER_ID, conversationId: conv.id, requestId: hopReqId,
      role: "system_notice", kind: "notice", state: "completed", text: `深层续剪-${hop}`,
      target: null, createdSeq: nextSeq(runtime.database, "messages", conv.id), references: emptyReferences(),
    });
    insertQueuedRequest(runtime.database, clock(), {
      id: hopReqId, ownerId: OWNER_ID, conversationId: conv.id, commandId: `qc_cont:${prevChainRunId}:${hop}`,
      text: "[frame-system-continuation]", target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
      queueSeq: nextQueueSeq(runtime.database, conv.id), messageId: hopMsgId,
    });
    runtime.database.prepare("UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(hopReqId);
    const hopSpec = {
      type: "local_creation",
      workId: workLocal.workId,
      title: `深层运行-${hop}`,
      requestSource: { requestId: hopReqId, messageId: hopMsgId },
      scope: "深层链",
      purpose: "draft",
      inputSources: [],
      reviewInputs: [],
      operations: [],
      finalOutput: { operationId: "render", outputSlot: "final" },
    };
    runtime.database.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(hopSnpId, canonicalJson(hopSpec), digestOf(hopSpec), clock());
    const nextRunSeq = (runtime.database.prepare("SELECT COALESCE(MAX(created_seq),0)+1 FROM production_runs WHERE conversation_id=?").pluck().get(conv.id) as number);
    runtime.database.prepare(
      "INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?,NULL,'succeeded',?,?,?)",
    ).run(hopRunId, OWNER_ID, conv.id, workLocal.workId, hopSnpId, hopReqId, `深层运行-${hop}`, nextRunSeq, clock(), clock());
    prevChainRunId = hopRunId;
    lastChainReqId = hopReqId;
    lastChainMsgId = hopMsgId;
  }
  assert.deepEqual(
    resolveRootUserDelegationForRequest(runtime.database, { ownerId: OWNER_ID, conversationId: conv.id }, { requestId: lastChainReqId, messageId: lastChainMsgId }),
    { sourceRequestId: localTurn1.requestId, sourceMessageId: localTurn1.messageId },
    "超过 8 层的无环续剪链仍应完整回溯到真实源用户委托",
  );
  assert.ok(
    findSameDelegationFfmpegMemoryGuardTrip(
      runtime.database,
      { ownerId: OWNER_ID, conversationId: conv.id, workId: workLocal.workId },
      { requestId: lastChainReqId, messageId: lastChainMsgId },
    ),
    "超过 8 层的续剪链在同作品原委托已熔断时仍必须拦截",
  );

  // 环路/断链续剪（命令前缀为 qc_cont: 但目标 run 缺失或成环）：绝不回退自身冒充新委托，作品已有熔断时保守阻断
  const brokenQcReqId = newAgentId("req");
  const brokenQcMsgId = newAgentId("msg");
  insertMessage(runtime.database, clock(), {
    id: brokenQcMsgId, ownerId: OWNER_ID, conversationId: conv.id, requestId: brokenQcReqId,
    role: "system_notice", kind: "notice", state: "running", text: "异常断链续剪",
    target: null, createdSeq: nextSeq(runtime.database, "messages", conv.id), references: emptyReferences(),
  });
  insertQueuedRequest(runtime.database, clock(), {
    id: brokenQcReqId, ownerId: OWNER_ID, conversationId: conv.id, commandId: "qc_cont:run-missing:run-missing",
    text: "[frame-system-continuation]", target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(runtime.database, conv.id), messageId: brokenQcMsgId,
  });
  assert.equal(
    resolveRootUserDelegationForRequest(runtime.database, { ownerId: OWNER_ID, conversationId: conv.id }, { requestId: brokenQcReqId, messageId: brokenQcMsgId }),
    null,
    "续剪链无法解出根委托时绝不得回退自身",
  );
  assert.ok(
    findSameDelegationFfmpegMemoryGuardTrip(
      runtime.database,
      { ownerId: OWNER_ID, conversationId: conv.id, workId: workLocal.workId },
      { requestId: brokenQcReqId, messageId: brokenQcMsgId },
    ),
    "作品已发生内存熔断时，断链/循环续剪必须保守阻断而不得放行",
  );
});

test("3. 不误伤边界：其他作品任务、普通失败、结果未知、用户取消、重启恢复脱敏、worker maxCreateAttempts>1 与 Pi 同轮执行层实测", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mem-resubmit-3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let mode: "crisis" | "healthy" = "crisis";
  const { runtime, portRef, clock, scripts, resetReadyFlag } = await createTestRuntime(dir, {
    memoryGuardMode: () => mode,
  });
  t.after(() => runtime.close());

  const conv = runtime.service.createConversation(OWNER_ID, { commandId: "conv-3", title: "不误伤边界" }).conversation;
  const workA = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "作品A");
  const workB = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "作品B");
  const clip = seedMediaArtifact(runtime, conv.id, clock, "共享素材");

  // 3a. 作品 A 在 turnA 发生内存熔断，但同一轮 turnA 的作品 B 不受影响
  const turnA = seedUserRequest(runtime, conv.id, clock, "剪辑作品A", "running");
  writeFileSync(scripts.modeFile, "crisis", "utf8");
  mode = "crisis";
  const runA = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnA, makeOrderedRenderProject(workA, clip.ref, "作品A渲染"));
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, runA.run.id).state, "failed");

  // 同轮作品 B 切换健康模式 -> 必须放行并成功！
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "succeed", "utf8");
  mode = "healthy";
  const runB = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnA, makeOrderedRenderProject(workB, clip.ref, "作品B渲染"));
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, runB.run.id).state, "succeeded");

  // 3b. 重启恢复（LocalRenderPort.recover）读取结构化内存熔断回执：不泄漏原始 JSON 或 PID/PSI
  const attA = attemptsFor(runtime.database, runA.run.id)[0]!;
  const recoveredObs = await portRef.query({
    kind: "local",
    runId: runA.run.id,
    operationId: "render",
    attemptId: attA.id,
    requestIdentity: attA.request_identity,
  });
  assert.equal(recoveredObs.state, "failed");
  assertCleanUserText(recoveredObs.message, "recover 恢复后的 ExecutionObservation.message");

  // 3c. 普通失败（非内存熔断）：同作品同轮重试不受内存熔断阻断
  const workOrd = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "普通失败作品");
  const turnOrd = seedUserRequest(runtime, conv.id, clock, "普通渲染任务", "running");
  writeFileSync(scripts.modeFile, "fail", "utf8");
  mode = "healthy";
  const runOrd1 = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnOrd, makeOrderedRenderProject(workOrd, clip.ref, "普通失败1"));
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, runOrd1.run.id).state, "failed");

  writeFileSync(scripts.modeFile, "succeed", "utf8");
  const runOrd2 = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnOrd, makeOrderedRenderProject(workOrd, clip.ref, "普通失败后同轮重试"));
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, runOrd2.run.id).state, "succeeded");

  // 3d. 用户主动取消（terminated）：同作品同轮重发不受内存熔断阻断
  const workCan = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "取消作品");
  const turnCan = seedUserRequest(runtime, conv.id, clock, "可取消渲染", "running");
  const runCan1 = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnCan, makeOrderedRenderProject(workCan, clip.ref, "先取消"));
  // 模拟本地渲染被用户取消终态（exit_kind='terminated', state='cancelled'）
  const canAttId = newAgentId("att");
  runtime.database.prepare(
    "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billing_final) VALUES(?,?, 'render', 1, ?, 'observed', 'cancelled', 0, 1)",
  ).run(canAttId, runCan1.run.id, newAgentId("sub"));
  recordAttemptOutput(runtime.database, clock(), canAttId, { exitKind: "terminated", detail: "本地渲染进程已停止。" });
  runtime.database.prepare("UPDATE production_operations SET state='cancelled' WHERE run_id=?").run(runCan1.run.id);
  runtime.database.prepare("UPDATE production_runs SET state='cancelled' WHERE id=?").run(runCan1.run.id);
  runtime.database.prepare("DELETE FROM production_input_locks WHERE run_id=?").run(runCan1.run.id);

  writeFileSync(scripts.modeFile, "succeed", "utf8");
  const runCan2 = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnCan, makeOrderedRenderProject(workCan, clip.ref, "取消后同轮重做"));
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, runCan2.run.id).state, "succeeded");

  // 3e. 结果未知（unknown，无退出收据）：绝不误判为内存熔断；仍保持 RUN_BUSY / unknown 既有语义
  const workUnk = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "未知状态作品");
  const turnUnk = seedUserRequest(runtime, conv.id, clock, "未知状态渲染", "running");
  const runUnk = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnUnk, makeOrderedRenderProject(workUnk, clip.ref, "未知渲染"));
  runtime.database.prepare("UPDATE production_runs SET state='unknown' WHERE id=?").run(runUnk.run.id);
  assert.throws(
    () => runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnUnk, makeOrderedRenderProject(workUnk, clip.ref, "未知后尝试")),
    (err: unknown) => err instanceof AgentError && err.code === "RUN_BUSY",
    "unknown 在途运行仍按 RUN_BUSY 保护，不得误判为内存熔断",
  );

  // 3f. 即使操作规格 maxCreateAttempts=2，worker 在内存熔断后也绝不自动创建第 2 次 attempt
  const workMax2 = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "多尝试测试作品");
  const turnMax2 = seedUserRequest(runtime, conv.id, clock, "测试多尝试不重试", "running");
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "crisis", "utf8");
  mode = "crisis";
  const runMax2 = runtime.production!.admitLocalRender(OWNER_ID, conv.id, turnMax2, makeOrderedRenderProject(workMax2, clip.ref, "maxCreateAttempts=2"));
  // 把冻结操作里的 maxCreateAttempts 提高到 2，验证 worker 不自动重试内存熔断
  const opRow = runtime.database.prepare("SELECT spec_json FROM production_operations WHERE run_id = ? AND id = 'render'").get(runMax2.run.id) as { spec_json: string };
  const opSpec = JSON.parse(opRow.spec_json) as Record<string, unknown>;
  opSpec.maxCreateAttempts = 2;
  runtime.database.prepare("UPDATE production_operations SET spec_json = ? WHERE run_id = ? AND id = 'render'")
    .run(canonicalJson(opSpec), runMax2.run.id);

  await runtime.worker!.pollOnce();
  await runtime.worker!.pollOnce();
  assert.equal(runtime.service.getRun(OWNER_ID, runMax2.run.id).state, "failed");
  assert.equal(attemptsFor(runtime.database, runMax2.run.id).length, 1, "即使 maxCreateAttempts=2，内存熔断也不得自动重试第 2 次 attempt");
});

test("4. 真实 Pi 回合端到端（同轮 vs 后轮对照）：内存熔断后 Pi 在同一轮试图重新提交 render_project 被执行层阻断，后轮用户新指令正常提交成功", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mem-resubmit-4-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let mode: "crisis" | "healthy" = "crisis";
  const { runtime, clock, scripts, resetReadyFlag } = await createTestRuntime(dir, {
    memoryGuardMode: () => mode,
  });
  t.after(() => runtime.close());

  // 让真实 BusinessTools.renderProject 内的 probeRenderInputs 使用沙箱内可执行的 Node fake ffprobe，避免依赖宿主机外部二进制
  const binDir = path.join(dir, "bin");
  await rm(binDir, { recursive: true, force: true });
  const { mkdirSync } = await import("node:fs");
  mkdirSync(binDir, { recursive: true });
  const pathFfprobe = path.join(binDir, "ffprobe");
  copyFileSync(scripts.fakeFfprobe, pathFfprobe);
  chmodSync(pathFfprobe, 0o755);
  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}:${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const conv = runtime.service.createConversation(OWNER_ID, { commandId: "conv-4", title: "Pi同轮与后轮对照" }).conversation;
  const work = seedConfirmedWork(runtime.database, clock(), { ownerId: OWNER_ID, conversationId: conv.id }, "Pi端到端作品");
  const clip = seedMediaArtifact(runtime, conv.id, clock, "Pi测试素材");
  let turn1FirstRunId = "";
  let retryToolResultError = false;
  let retryToolResultText = "";

  const makeDraftProject = (title: string) =>
    JSON.parse(JSON.stringify(makeOrderedRenderProject(work, clip.ref, title, "draft")));

  const waitIdle = async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const busy = runtime.database.prepare(
        "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
      ).pluck().get(conv.id) as number;
      if (busy === 0) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("等待会话空闲超时");
  };

  // Turn 1：Pi 首次提交 render_project -> 后台 worker 触发 Linux ffmpeg 内存熔断 -> 同轮 Pi 试图再次提交 render_project
  writeFileSync(scripts.modeFile, "crisis", "utf8");
  mode = "crisis";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("render_project", makeDraftProject("Pi首次渲染"), { id: "tc-pi-1" }),
    ]),
    async () => {
      await runtime.worker!.pollOnce();
      const lastRun = runtime.database.prepare(
        "SELECT id, state FROM production_runs WHERE work_id = ? ORDER BY rowid DESC LIMIT 1",
      ).get(work.workId) as { id: string; state: string };
      turn1FirstRunId = lastRun.id;
      assert.equal(lastRun.state, "failed");
      return fauxAssistantMessage([
        fauxToolCall("render_project", makeDraftProject("Pi同轮重发尝试"), { id: "tc-pi-2-retry" }),
      ]);
    },
    ctx => {
      const toolResults = ctx.messages.filter(m => m.role === "toolResult");
      const retryResult = toolResults[toolResults.length - 1];
      retryToolResultError = Boolean(retryResult?.isError);
      retryToolResultText = retryResult && Array.isArray(retryResult.content)
        ? retryResult.content.map(c => ("text" in c ? c.text : "")).join("")
        : "";
      return fauxAssistantMessage("内存压力过大，本轮已停止自动重试，请缩减素材后在下一条消息中重新确认。");
    },
  ]);

  await runtime.service.sendMessage(OWNER_ID, conv.id, {
    commandId: "cmd-pi-turn-1",
    text: "帮我把这段素材剪成草稿",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  await waitIdle();

  assert.equal(retryToolResultError, true, "同轮重发 render_project 必须被执行层以错误拒绝");
  assertCleanUserText(retryToolResultText, "Pi 同轮重发拦截回执");
  const runsAfterTurn1 = runtime.database.prepare(
    "SELECT id, state FROM production_runs WHERE work_id = ? ORDER BY rowid ASC",
  ).all(work.workId) as { id: string; state: string }[];
  assert.equal(runsAfterTurn1.length, 1, "Turn 1 内熔断后 Pi 重试被硬阻断，只能存在 1 条失败运行");
  assert.equal(runsAfterTurn1[0]!.id, turn1FirstRunId);
  assert.equal(runsAfterTurn1[0]!.state, "failed");

  // Turn 2：用户后续明确发送新消息重做 -> 允许受理并成功完成
  await resetReadyFlag();
  writeFileSync(scripts.modeFile, "succeed", "utf8");
  mode = "healthy";
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("render_project", makeDraftProject("Pi后轮新指令重做"), { id: "tc-pi-3-new-turn" }),
    ]),
    () => fauxAssistantMessage("已按你的新要求重新提交渲染。"),
  ]);

  await runtime.service.sendMessage(OWNER_ID, conv.id, {
    commandId: "cmd-pi-turn-2",
    text: "我已减少素材规模，现在重新渲染一版草稿",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  await waitIdle();
  await runtime.worker!.pollOnce();

  const runsAfterTurn2 = runtime.database.prepare(
    "SELECT id, state FROM production_runs WHERE work_id = ? ORDER BY rowid ASC",
  ).all(work.workId) as { id: string; state: string }[];
  assert.equal(runsAfterTurn2.length, 2, "Turn 2 新轮重做应新增第 2 条运行");
  assert.equal(runsAfterTurn2[1]!.state, "succeeded");
});
