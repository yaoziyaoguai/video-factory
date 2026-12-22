import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type {
  ExecutionInput,
  OperationSpec,
  ProductionIntent,
  RenderParameters,
  SubtitleTrack,
} from "../src/shared/agent/generated/contracts.js";
import type { AgentRuntime } from "../src/server/agent/assembly.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { probeVideoFile, stereoWav } from "../src/server/agent/media-probe.js";
import { attemptOutput, attemptsFor, operationsFor } from "../src/server/agent/production-store.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget, seedConfirmedWork, type ConfirmedReviewWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { admitLocalIntent } from "./helpers/tool-args.js";

const runExec = promisify(execFile);
const ownerId = "local-owner";
const nowIso = "2026-10-28T00:00:00.000Z";
type MixedParams = Extract<RenderParameters, { assembly: "mixed_concat" }>;

function makeStereoWavBuffer(durationMs: number, freqHz = 440): Buffer {
  const sampleCount = Math.round((durationMs * 48_000) / 1000);
  const pcm = Buffer.alloc(sampleCount * 4);
  for (let i = 0; i < sampleCount; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / 48_000) * 8_000);
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(sample, i * 4 + 2);
  }
  return stereoWav(pcm);
}

async function makeCfrClip(
  outFile: string,
  options: { color: string; fps: number; durationSec: number; size?: string; audioSec?: number; freqHz?: number },
): Promise<Buffer> {
  const size = options.size ?? "640x360";
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${options.color}:s=${size}:r=${options.fps}:d=${options.durationSec}`,
  ];
  if (options.audioSec !== undefined) {
    args.push(
      "-f", "lavfi", "-i", `sine=frequency=${options.freqHz ?? 360}:sample_rate=48000:duration=${options.audioSec}`,
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:a", "aac", "-ar", "48000", "-ac", "2",
    );
  } else {
    args.push("-map", "0:v:0", "-an");
  }
  args.push(
    "-r:v", String(options.fps), "-fps_mode:v", "cfr",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", "-f", "mp4", outFile,
  );
  await runExec("ffmpeg", args);
  return readFile(outFile);
}

async function makeExactFrameClip(
  outFile: string,
  options: { fps: number; frames: number; audioDurationMs: number; size?: string },
): Promise<Buffer> {
  const size = options.size ?? "640x360";
  const samples = options.audioDurationMs * 48;
  const genDur = Math.ceil(Math.max(options.frames / options.fps, options.audioDurationMs / 1000)) + 1;
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=teal:s=${size}:r=${options.fps}:d=${genDur}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${genDur}`,
    "-filter_complex",
    `[0:v:0]trim=start_frame=0:end_frame=${options.frames},settb=1/${options.fps},setpts=N,format=yuv420p[vout];`
    + `[1:a:0]aresample=48000,aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo,apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=N/SR/TB,asetnsamples=n=1024:p=0[aout]`,
    "-map", "[vout]", "-map", "[aout]",
    "-r:v", String(options.fps), "-fps_mode:v", "cfr",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", outFile,
  ]);
  return readFile(outFile);
}

async function makeVfrClip(outFile: string): Promise<Buffer> {
  // 显式 1/240 时基构造跨 FFmpeg 版本（7.1/9.0/CI）稳定的 259 帧、10792ms 画长（avg=24fps）、10800ms 音轨的真实 VFR：
  // 中段奇偶帧交替 14/240s 与 6/240s；配合 setts=duration=10 保证 FFmpeg 7.1 末帧时长不坍缩为 1/240 tick。
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=12",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10.8",
    "-filter_complex",
    "[0:v:0]trim=start_frame=0:end_frame=259,settb=1/240,"
    + "setpts=if(eq(N\\,0)\\,0\\,if(gte(N\\,257)\\,10*N\\,if(eq(mod(N\\,2)\\,1)\\,10*N+4\\,10*N)))[v];"
    + "[1:a:0]aresample=48000,aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo,apad=whole_len=518400,atrim=end_sample=518400,asetpts=N/SR/TB,asetnsamples=n=1024:p=0[aout]",
    "-map", "[v]", "-map", "[aout]", "-fps_mode", "vfr", "-enc_time_base", "1/240", "-video_track_timescale", "240",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", "-bsf:v", "setts=duration=10", outFile,
  ]);
  return readFile(outFile);
}

async function drainWorker(runtime: AgentRuntime, runId: string, maxPolls = 16): Promise<void> {
  for (let i = 0; i < maxPolls; i++) {
    await runtime.worker!.pollOnce();
    const state = runtime.service.getRun(ownerId, runId).state;
    if (state === "succeeded" || state === "failed" || state === "cancelled") return;
  }
}

function registerSubtitleRevision(
  runtime: AgentRuntime,
  conversationId: string,
  workId: string,
  track: SubtitleTrack,
): { artifactId: string; revisionId: string; digest: string } {
  const db = runtime.database;
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const digest = digestOf(track);
  const seq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM artifacts WHERE conversation_id=?").get(conversationId) as { n: number }).n;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)")
    .run(artifactId, conversationId, ownerId, "字幕轨", "script", workId, revisionId, seq, nowIso, nowIso);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)")
    .run(revisionId, artifactId, digest, canonicalJson(track), nowIso);
  return { artifactId, revisionId, digest };
}

function seedMediaRevision(
  runtime: AgentRuntime,
  conversationId: string,
  buffer: Buffer,
  durationMs: number,
): { artifactId: string; revisionId: string; digest: string; blobId: string } {
  const blob = runtime.production!.blobs.persist(ownerId, conversationId, buffer, "video/mp4", durationMs);
  const content = { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const digest = digestOf(content);
  const db = runtime.database;
  const seq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM artifacts WHERE conversation_id=?").get(conversationId) as { n: number }).n;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,?,?,?)")
    .run(artifactId, conversationId, ownerId, "上传视频", "video", revisionId, seq, nowIso, nowIso);
  db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at) VALUES(?,?,1,NULL,?,?,?)")
    .run(revisionId, artifactId, digest, canonicalJson(content), nowIso);
  return { artifactId, revisionId, digest, blobId: blob.id };
}

/**
 * 在已有已受理运行的数据库上，直接构造单次受控 LocalRenderPort.submit 调用来核实边界拒收：
 * 不改规划器，且每个操作与上游输出均走真实 production_operations + production_blobs + ffprobe。
 */
async function submitDirectMixedPort(params: {
  runtime: AgentRuntime;
  port: LocalRenderPort;
  conversationId: string;
  work: ConfirmedReviewWork;
  upstreamOp?: {
    operationId: string;
    outputSlot: string;
    spec: OperationSpec;
    outputBlobId: string;
    state?: "succeeded" | "running" | "failed";
  };
  downstreamOp: Extract<OperationSpec, { kind: "render" }>;
  resolvedInputs: ExecutionInput["resolvedInputs"];
}) {
  const db = params.runtime.database;
  const runId = newAgentId("run");
  const snapshotId = newAgentId("snp");
  const attemptId = newAgentId("att");
  const requestId = (db.prepare("SELECT id FROM requests WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1").get(params.conversationId) as { id: string }).id;
  const snapshotSpec = {
    type: "local_creation",
    workId: params.work.workId,
    title: "边界验证",
    scope: "本地边界验证",
    purpose: "production",
    inputSources: [],
    reviewInputs: [params.work.reviewInput],
    operations: [
      ...(params.upstreamOp ? [params.upstreamOp.spec] : []),
      params.downstreamOp,
    ],
    finalOutput: { operationId: params.downstreamOp.operationId, outputSlot: params.downstreamOp.outputSlot },
    outputTarget: finalVideoTarget(),
  };
  db.transaction(() => {
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapshotId, canonicalJson(snapshotSpec), digestOf(snapshotSpec), nowIso);
    const seq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM production_runs WHERE conversation_id=?").get(params.conversationId) as { n: number }).n;
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,revision,created_seq,execution_epoch,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?,'running',1,?,1,?,?)")
      .run(runId, ownerId, params.conversationId, params.work.workId, snapshotId, requestId, "边界验证", seq, nowIso, nowIso);
    if (params.upstreamOp) {
      db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,?,?,NULL)")
        .run(runId, params.upstreamOp.operationId, canonicalJson(params.upstreamOp.spec), params.upstreamOp.state ?? "succeeded", params.upstreamOp.outputBlobId);
    }
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'running',NULL,NULL)")
      .run(runId, params.downstreamOp.operationId, canonicalJson(params.downstreamOp));
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,1,?,'submit_started','submitted',0)")
      .run(attemptId, runId, params.downstreamOp.operationId, newAgentId("reqid"));
  })();
  const execInput: ExecutionInput = {
    runId,
    snapshotId,
    operationId: params.downstreamOp.operationId,
    attemptId,
    requestIdentity: newAgentId("reqid"),
    operation: params.downstreamOp,
    resolvedInputs: params.resolvedInputs,
  };
  try {
    return await params.port.submit(execInput, issueSubmitPermit(attemptId, 1));
  } finally {
    db.prepare("UPDATE production_runs SET state='failed' WHERE id=?").run(runId);
  }
}

test("1. G 组合 10.8s 复现：同工程两步 24fps mixed_concat（4800+6000ms + 10.6s 原配音 -> 次步 operation_output 10800ms 叠字卡与配乐）", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-chained-10800-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "10.8s 两步混剪" }).conversation;
  const work = seedConfirmedWork(runtime.database, nowIso, { ownerId, conversationId: conv.id }, "10.8s 两步混剪");

  const clipA = await makeCfrClip(path.join(dir, "a.mp4"), { color: "red", fps: 24, durationSec: 5.5 });
  const clipB = await makeCfrClip(path.join(dir, "b.mp4"), { color: "blue", fps: 24, durationSec: 6.5 });
  const narrationBuf = makeStereoWavBuffer(10_600, 440);
  const musicBuf = makeStereoWavBuffer(15_000, 220);

  const blobA = runtime.production!.blobs.persist(ownerId, conv.id, clipA, "video/mp4", 5500);
  const blobB = runtime.production!.blobs.persist(ownerId, conv.id, clipB, "video/mp4", 6500);
  const blobNarration = runtime.production!.blobs.persist(ownerId, conv.id, narrationBuf, "audio/wav", 10_600);
  const blobMusic = runtime.production!.blobs.persist(ownerId, conv.id, musicBuf, "audio/wav", 15_000);

  const intent: ProductionIntent = {
    workId: work.workId,
    title: "两步 10.8s 混剪",
    scope: "首步拼 4800+6000ms 配 10.6s 旁白，次步叠字卡和配乐",
    purpose: "production",
    inputSources: [],
    reviewInputs: [work.reviewInput],
    operations: [
      {
        operationId: "step1",
        outputSlot: "base",
        kind: "render",
        model: null,
        maxCreateAttempts: 1,
        inputs: [
          { kind: "blob", blobId: blobA.id, digest: blobA.digest },
          { kind: "blob", blobId: blobB.id, digest: blobB.digest },
          { kind: "blob", blobId: blobNarration.id, digest: blobNarration.digest },
        ],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["s1-a", "s1-b"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4800, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 6000, originalGain: 0 },
          ],
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
        } satisfies MixedParams,
      },
      {
        operationId: "step2",
        outputSlot: "final",
        kind: "render",
        model: null,
        maxCreateAttempts: 1,
        inputs: [
          { kind: "operation_output", producerOperationId: "step1", outputSlot: "base" },
          { kind: "blob", blobId: blobMusic.id, digest: blobMusic.digest },
        ],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["s2-full"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 },
          ],
          dataCards: [
            { id: "card-title", label: "重点数据", value: "10.8", unit: "s", startMs: 1000, endMs: 4000, placement: "top_left" },
          ],
          music: {
            inputSlot: 1,
            sourceStartMs: 0,
            sourceDurationMs: 10_800,
            timelineStartMs: 0,
            playDurationMs: 10_800,
            repeat: false,
            fadeInMs: 0,
            fadeOutMs: 0,
            gain: 0.18,
            duckUnderNarration: false,
          },
        } satisfies MixedParams,
      },
    ],
    finalOutput: { operationId: "step2", outputSlot: "final" },
    outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };

  const accepted = await admitLocalIntent(runtime, { ownerId, conversationId: conv.id }, intent);
  await drainWorker(runtime, accepted.run.id);

  const ops = operationsFor(runtime.database, accepted.run.id);
  const step1Op = ops.find(o => o.id === "step1")!;
  const step2Op = ops.find(o => o.id === "step2")!;
  assert.equal(step1Op.state, "succeeded");
  assert.ok(step1Op.output_blob_id);

  const step1Blob = runtime.production!.blobs.get(ownerId, step1Op.output_blob_id);
  const step1Facts = await probeVideoFile(runtime.production!.blobs.filePath(step1Blob.digest));
  assert.equal(step1Facts.frameCount, 259, "物证：frame(10800, 24) = 259 帧");
  assert.equal(step1Facts.videoDurationMs, 10_792, "物证：ffprobe 视频轨时长 10792ms");
  assert.equal(step1Facts.audioDurationMs, 10_800, "物证：首步音轨完整 10800ms");

  const run = runtime.service.getRun(ownerId, accepted.run.id);
  const step2Attempt = attemptsFor(runtime.database, accepted.run.id).find(a => a.operation_id === "step2");
  const step2Receipt = step2Attempt ? attemptOutput(runtime.database, step2Attempt.id) : undefined;
  assert.equal(run.state, "succeeded", `次步应成功，实际失败详情: ${step2Receipt?.detail ?? run.issue?.message ?? "无"}`);
  assert.equal(step2Op.state, "succeeded");
  assert.ok(step2Op.output_blob_id);

  const step2Blob = runtime.production!.blobs.get(ownerId, step2Op.output_blob_id);
  const step2Facts = await probeVideoFile(runtime.production!.blobs.filePath(step2Blob.digest));
  assert.equal(step2Facts.frameCount, 259);
  assert.equal(step2Facts.videoDurationMs, 10_792);
  assert.equal(step2Facts.audioDurationMs, 10_800);
  assert.equal(step2Facts.frameRate, 24);
  assert.equal(step2Facts.audioSampleRate, 48_000);
  assert.equal(step2Facts.audioChannels, 2);
  const qc = parseFinishingQcReceipt(step2Receipt?.detail);
  assert.equal(qc?.ok, true);
});

test("2. 非整帧 59.856s（25fps 向下量化 59840ms）与整帧起点尾段（start5000+5800ms）均可通过", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-chained-59856-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "59.856s 与整帧尾段" }).conversation;
  const work = seedConfirmedWork(runtime.database, nowIso, { ownerId, conversationId: conv.id }, "59.856s 与整帧尾段");

  // A) 真实 59.856s @ 25fps：frame(59856, 25) = 1496 帧 -> 视频轨 59840ms < 59856ms，音轨 59856ms。
  const longClip = await makeCfrClip(path.join(dir, "long25.mp4"), { color: "navy", fps: 25, durationSec: 60.5, size: "640x360", audioSec: 60.5 });
  const longBlob = runtime.production!.blobs.persist(ownerId, conv.id, longClip, "video/mp4", 60_500);
  const intent59856: ProductionIntent = {
    workId: work.workId,
    title: "59.856s 两步混剪",
    scope: "验证 59.856s 非整帧末端量化在同工程次步可用",
    purpose: "production",
    inputSources: [],
    reviewInputs: [work.reviewInput],
    operations: [
      {
        operationId: "s1",
        outputSlot: "v1",
        kind: "render",
        model: null,
        maxCreateAttempts: 1,
        inputs: [{ kind: "blob", blobId: longBlob.id, digest: longBlob.digest }],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 25,
          segmentIds: ["l1"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 59_856, originalGain: 1 }],
        } satisfies MixedParams,
      },
      {
        operationId: "s2",
        outputSlot: "final",
        kind: "render",
        model: null,
        maxCreateAttempts: 1,
        inputs: [{ kind: "operation_output", producerOperationId: "s1", outputSlot: "v1" }],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 25,
          segmentIds: ["l2"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 59_856, originalGain: 1 }],
        } satisfies MixedParams,
      },
    ],
    finalOutput: { operationId: "s2", outputSlot: "final" },
    outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  const accepted59856 = await admitLocalIntent(runtime, { ownerId, conversationId: conv.id }, intent59856);
  await drainWorker(runtime, accepted59856.run.id);
  const run59856 = runtime.service.getRun(ownerId, accepted59856.run.id);
  assert.equal(run59856.state, "succeeded", `59.856s@25fps 应成功: ${run59856.issue?.message ?? ""}`);
  const s1Blob = runtime.production!.blobs.get(ownerId, operationsFor(runtime.database, accepted59856.run.id).find(o => o.id === "s1")!.output_blob_id!);
  const s1Facts = await probeVideoFile(runtime.production!.blobs.filePath(s1Blob.digest));
  assert.equal(s1Facts.frameCount, 1496);
  assert.equal(s1Facts.videoDurationMs, 59_840);
  assert.equal(s1Facts.audioDurationMs, 59_856);

  // B) 整帧起点尾段：10800ms@24fps 上游，次步 startMs=5000（第 120 帧）+ durationMs=5800（需 139 帧，实有 259-120=139 帧）。
  const base10800 = await makeExactFrameClip(path.join(dir, "u10800.mp4"), { fps: 24, frames: 259, audioDurationMs: 10_800 });
  const baseBlob = runtime.production!.blobs.persist(ownerId, conv.id, base10800, "video/mp4", 10_800);
  const port = new LocalRenderPort(runtime.database, runtime.production!.blobs, () => nowIso, { workRoot: path.join(dir, "direct-work") });
  const upstreamSpec: OperationSpec = {
    operationId: "up10800",
    outputSlot: "out",
    kind: "render",
    model: null,
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    inputs: [{ kind: "blob", blobId: baseBlob.id, digest: baseBlob.digest }],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["u1", "u2"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4800, originalGain: 1 },
        { kind: "video", inputSlot: 0, startMs: 4800, durationMs: 6000, originalGain: 1 },
      ],
    },
  };
  const tailObs = await submitDirectMixedPort({
    runtime,
    port,
    conversationId: conv.id,
    work,
    upstreamOp: { operationId: "up10800", outputSlot: "out", spec: upstreamSpec, outputBlobId: baseBlob.id },
    downstreamOp: {
      operationId: "tail",
      outputSlot: "final",
      kind: "render",
      model: null,
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      inputs: [{ kind: "operation_output", producerOperationId: "up10800", outputSlot: "out" }],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["t1"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 5000, durationMs: 5800, originalGain: 1 }],
      },
    },
    resolvedInputs: [{ slot: 0, blobId: baseBlob.id, digest: baseBlob.digest }],
  });
  assert.equal(tailObs.state, "succeeded", `整帧起点 5000+5800ms 应成功: ${tailObs.message}`);
});

test("3. 严守边界不放松：真实越界/上传普通源/不同帧率/短帧/短音轨/VFR/变速/非整帧切点/配乐/旁白/字幕均拒绝", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-chained-neg-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "负例边界" }).conversation;
  const work = seedConfirmedWork(runtime.database, nowIso, { ownerId, conversationId: conv.id }, "负例边界");
  const port = new LocalRenderPort(runtime.database, runtime.production!.blobs, () => nowIso, { workRoot: path.join(dir, "neg-work") });

  const valid10800Buf = await makeExactFrameClip(path.join(dir, "valid10800.mp4"), { fps: 24, frames: 259, audioDurationMs: 10_800 });
  const shortFrameBuf = await makeExactFrameClip(path.join(dir, "short258.mp4"), { fps: 24, frames: 258, audioDurationMs: 10_800 });
  const shortAudioBuf = await makeExactFrameClip(path.join(dir, "shortaudio.mp4"), { fps: 24, frames: 259, audioDurationMs: 10_750 });
  const vfrBuf = await makeVfrClip(path.join(dir, "vfr.mp4"));
  const shortMusicBuf = makeStereoWavBuffer(10_792, 220);
  const longNarrationBuf = makeStereoWavBuffer(10_810, 440);

  const validBlob = runtime.production!.blobs.persist(ownerId, conv.id, valid10800Buf, "video/mp4", 10_800);
  const uploadRev = seedMediaRevision(runtime, conv.id, valid10800Buf, 10_800);
  const shortFrameBlob = runtime.production!.blobs.persist(ownerId, conv.id, shortFrameBuf, "video/mp4", 10_800);
  const shortAudioBlob = runtime.production!.blobs.persist(ownerId, conv.id, shortAudioBuf, "video/mp4", 10_800);
  const vfrBlob = runtime.production!.blobs.persist(ownerId, conv.id, vfrBuf, "video/mp4", 10_800);
  const shortMusicBlob = runtime.production!.blobs.persist(ownerId, conv.id, shortMusicBuf, "audio/wav", 10_792);
  const longNarrationBlob = runtime.production!.blobs.persist(ownerId, conv.id, longNarrationBuf, "audio/wav", 10_810);

  const makeUpstreamSpec = (operationId: string): OperationSpec => ({
    operationId,
    outputSlot: "base",
    kind: "render",
    model: null,
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    inputs: [{ kind: "blob", blobId: validBlob.id, digest: validBlob.digest }],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["u1", "u2"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4800, originalGain: 1 },
        { kind: "video", inputSlot: 0, startMs: 4800, durationMs: 6000, originalGain: 1 },
      ],
    },
  });

  const makeDownstream = (
    operationId: string,
    inputs: OperationSpec["inputs"],
    parameters: MixedParams,
  ): Extract<OperationSpec, { kind: "render" }> => ({
    operationId,
    outputSlot: "final",
    kind: "render",
    model: null,
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    inputs,
    parameters,
  });

  // 3.1 真实越界：10801ms（即使 frame(10801,24)=259）与 10820ms 均拒绝。
  for (const overrunMs of [10_801, 10_820]) {
    const obs = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: `up-over-${overrunMs}`, outputSlot: "base", spec: makeUpstreamSpec(`up-over-${overrunMs}`), outputBlobId: validBlob.id },
      downstreamOp: makeDownstream(`over-${overrunMs}`, [{ kind: "operation_output", producerOperationId: `up-over-${overrunMs}`, outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: overrunMs, originalGain: 1 }],
      }),
      resolvedInputs: [{ slot: 0, blobId: validBlob.id, digest: validBlob.digest }],
    });
    assert.equal(obs.state, "failed", `真实越界 ${overrunMs}ms 必须拒绝`);
    assert.match(obs.message ?? "", /超出实际源视频时长/);
  }

  // 3.2 普通源片 / 上传（blob 与 artifact_revision）使用同一物理 10792ms 文件取 10800ms：必须拒绝。
  for (const [label, inp, blobId, digest] of [
    ["普通 blob", { kind: "blob" as const, blobId: validBlob.id, digest: validBlob.digest }, validBlob.id, validBlob.digest],
    ["上传 artifact_revision", { kind: "artifact_revision" as const, artifactId: uploadRev.artifactId, revisionId: uploadRev.revisionId, digest: uploadRev.digest }, uploadRev.blobId, validBlob.digest],
  ] as const) {
    const obs = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      downstreamOp: makeDownstream(`plain-${label}`, [inp], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 }],
      }),
      resolvedInputs: [{ slot: 0, blobId, digest }],
    });
    assert.equal(obs.state, "failed", `${label} 不可放宽 10792ms->10800ms`);
    assert.match(obs.message ?? "", /超出实际源视频时长/);
  }

  // 3.3 不同帧率（上游 24fps，下游 30fps）：必须拒绝。
  {
    const obs = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-fps", outputSlot: "base", spec: makeUpstreamSpec("up-fps"), outputBlobId: validBlob.id },
      downstreamOp: makeDownstream("diff-fps", [{ kind: "operation_output", producerOperationId: "up-fps", outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 30, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 }],
      }),
      resolvedInputs: [{ slot: 0, blobId: validBlob.id, digest: validBlob.digest }],
    });
    assert.equal(obs.state, "failed", "跨帧率 24fps->30fps 必须拒绝");
  }

  // 3.4 短源（缺 1 帧：258 帧 10750ms）与短音轨（259 帧但音轨仅 10750ms 且保原声）：均拒绝。
  for (const [label, blob] of [["缺帧短源", shortFrameBlob], ["短音轨", shortAudioBlob]] as const) {
    const obs = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: `up-${label}`, outputSlot: "base", spec: makeUpstreamSpec(`up-${label}`), outputBlobId: blob.id },
      downstreamOp: makeDownstream(`short-${label}`, [{ kind: "operation_output", producerOperationId: `up-${label}`, outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 }],
      }),
      resolvedInputs: [{ slot: 0, blobId: blob.id, digest: blob.digest }],
    });
    assert.equal(obs.state, "failed", `${label} 必须拒绝`);
  }

  // 3.5 VFR 源文件（同样 259 帧/10792ms/avg=24fps/10800ms 音轨，但帧间距不恒定）：即使挂在上游槽也必须拒绝。
  {
    const vfrFacts = await probeVideoFile(runtime.production!.blobs.filePath(vfrBlob.digest));
    assert.equal(vfrFacts.frameCount, 259, "对抗 VFR 夹具应具有 259 帧");
    assert.equal(vfrFacts.videoDurationMs, 10_792, "对抗 VFR 夹具应具有 10792ms 视频轨");
    assert.equal(vfrFacts.audioDurationMs, 10_800, "对抗 VFR 夹具应具有 10800ms 音轨");
    const obs = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-vfr", outputSlot: "base", spec: makeUpstreamSpec("up-vfr"), outputBlobId: vfrBlob.id },
      downstreamOp: makeDownstream("neg-vfr", [{ kind: "operation_output", producerOperationId: "up-vfr", outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 }],
      }),
      resolvedInputs: [{ slot: 0, blobId: vfrBlob.id, digest: vfrBlob.digest }],
    });
    assert.equal(obs.state, "failed", "VFR 文件必须拒绝");
    assert.match(obs.message ?? "", /超出实际源视频时长/);
  }

  // 3.6 变速（timeAnchors 触及 10800ms > 10792ms）：必须拒绝。
  {
    const obs = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-retime", outputSlot: "base", spec: makeUpstreamSpec("up-retime"), outputBlobId: validBlob.id },
      downstreamOp: makeDownstream("neg-retime", [{ kind: "operation_output", producerOperationId: "up-retime", outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{
          kind: "video",
          inputSlot: 0,
          startMs: 0,
          durationMs: 10_800,
          originalGain: 0,
          timeAnchors: [
            { sourceMs: 0, targetMs: 0 },
            { sourceMs: 5400, targetMs: 4000 },
            { sourceMs: 10_800, targetMs: 10_800 },
          ],
        }],
      }),
      resolvedInputs: [{ slot: 0, blobId: validBlob.id, digest: validBlob.digest }],
    });
    assert.equal(obs.state, "failed", "变速 timeAnchors 不得放宽");
    assert.match(obs.message ?? "", /画面重定时源跨度.*超出可用源视频时长/);
  }

  // 3.7 非整帧切点导致实际画面帧不足：startMs=4800（115.2 帧 -> 首可用帧 116，仅 143 帧 < 需 144 帧）：必须拒绝。
  {
    const obs = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-cut", outputSlot: "base", spec: makeUpstreamSpec("up-cut"), outputBlobId: validBlob.id },
      downstreamOp: makeDownstream("neg-cut", [{ kind: "operation_output", producerOperationId: "up-cut", outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 4800, durationMs: 6000, originalGain: 1 }],
      }),
      resolvedInputs: [{ slot: 0, blobId: validBlob.id, digest: validBlob.digest }],
    });
    assert.equal(obs.state, "failed", "非整帧切点 4800+6000ms 实有仅 143 帧，必须拒绝");
  }

  // 3.8 配乐与纯音频（旁白）边界不放松：10792ms 音乐取 10800ms 拒绝，10810ms 旁白超 10800ms 拒绝。
  {
    const obsMusic = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-mus", outputSlot: "base", spec: makeUpstreamSpec("up-mus"), outputBlobId: validBlob.id },
      downstreamOp: makeDownstream("neg-mus", [
        { kind: "operation_output", producerOperationId: "up-mus", outputSlot: "base" },
        { kind: "blob", blobId: shortMusicBlob.id, digest: shortMusicBlob.digest },
      ], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 }],
        music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 10_800, timelineStartMs: 0, playDurationMs: 10_800, repeat: false, fadeInMs: 0, fadeOutMs: 0, gain: 0.2, duckUnderNarration: false },
      }),
      resolvedInputs: [
        { slot: 0, blobId: validBlob.id, digest: validBlob.digest },
        { slot: 1, blobId: shortMusicBlob.id, digest: shortMusicBlob.digest },
      ],
    });
    assert.equal(obsMusic.state, "failed", "短配乐 10792ms 取 10800ms 必须拒绝");
    assert.match(obsMusic.message ?? "", /音乐选区超出实际音频时长/);

    const obsNarration = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-nar", outputSlot: "base", spec: makeUpstreamSpec("up-nar"), outputBlobId: validBlob.id },
      downstreamOp: makeDownstream("neg-nar", [
        { kind: "operation_output", producerOperationId: "up-nar", outputSlot: "base" },
        { kind: "blob", blobId: longNarrationBlob.id, digest: longNarrationBlob.digest },
      ], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 0 }],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      }),
      resolvedInputs: [
        { slot: 0, blobId: validBlob.id, digest: validBlob.digest },
        { slot: 1, blobId: longNarrationBlob.id, digest: longNarrationBlob.digest },
      ],
    });
    assert.equal(obsNarration.state, "failed", "超长旁白 10810ms 必须拒绝");
    assert.match(obsNarration.message ?? "", /超过画面总长/);
  }

  // 3.9 字幕窗口越界不放松：endMs=10810 超出 10800ms 必须拒绝。
  {
    const subRef = registerSubtitleRevision(runtime, conv.id, work.workId, {
      format: "subtitles",
      source: { artifactId: uploadRev.artifactId, revisionId: uploadRev.revisionId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [{ id: "c1", startMs: 0, endMs: 2000, text: "测试字幕" }],
    });
    const obsSub = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-sub", outputSlot: "base", spec: makeUpstreamSpec("up-sub"), outputBlobId: validBlob.id },
      downstreamOp: makeDownstream("neg-sub", [{ kind: "operation_output", producerOperationId: "up-sub", outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 }],
        subtitles: {
          track: { artifactId: subRef.artifactId, revisionId: subRef.revisionId },
          mode: "soft",
          windows: [{ startMs: 0, endMs: 10_810 }],
        },
      }),
      resolvedInputs: [{ slot: 0, blobId: validBlob.id, digest: validBlob.digest }],
    });
    assert.equal(obsSub.state, "failed", "字幕窗口超出 10800ms 必须拒绝");
  }

  // 3.10 非 cutClock 上游（ordered_concat）不放宽。
  {
    const orderedUpstream: OperationSpec = {
      operationId: "up-ordered",
      outputSlot: "base",
      kind: "render",
      model: null,
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      inputs: [{ kind: "blob", blobId: validBlob.id, digest: validBlob.digest }],
      parameters: { assembly: "ordered_concat", format: "mp4", width: 640, height: 360, fps: 24 },
    };
    const obsOrdered = await submitDirectMixedPort({
      runtime, port, conversationId: conv.id, work,
      upstreamOp: { operationId: "up-ordered", outputSlot: "base", spec: orderedUpstream, outputBlobId: validBlob.id },
      downstreamOp: makeDownstream("neg-ordered", [{ kind: "operation_output", producerOperationId: "up-ordered", outputSlot: "base" }], {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["s0"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 10_800, originalGain: 1 }],
      }),
      resolvedInputs: [{ slot: 0, blobId: validBlob.id, digest: validBlob.digest }],
    });
    assert.equal(obsOrdered.state, "failed", "非 cutClock 上游 ordered_concat 必须拒绝");
  }
});
