import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import {
  findDeliveryQcContinuationForRun,
  recordContinuationDeliveryRun,
  recordContinuationQcFramesInspected,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import {
  FINISHING_QC_SIDECAR_FILE,
  parseFinishingQcReceipt,
  readVerifiedFinishingQcSidecar,
  serializeFinishingQcReceipt,
  writeFinishingQcSidecar,
  type FinalCutQcReport,
} from "../src/server/agent/finishing-qc.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { enrichFinishingQcReceiptJson, type PersistedLipSyncAudit } from "../src/server/agent/lip-contract.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry, realRenderValidator } from "../src/server/agent/media-config.js";
import { FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { attemptOutput, attemptsFor, recordAttemptOutput } from "../src/server/agent/production-store.js";
import { directEdit } from "../src/server/agent/source-edit.js";
import { canonicalJson, newAgentId } from "../src/server/agent/util.js";
import type { ProductionIntent, RenderParameters, RevisionRef } from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { localRenderIntentOf } from "./helpers/tool-args.js";

const OWNER_ID = "local-owner";
const FIXED_NOW = "2026-10-28T00:00:00.000Z";

function makeMinimalFaststartMp4(payloadTag: string): Buffer {
  const box = (type: string, payload: Buffer) => {
    const buf = Buffer.alloc(8 + payload.length);
    buf.writeUInt32BE(8 + payload.length, 0);
    buf.write(type, 4, 4, "ascii");
    payload.copy(buf, 8);
    return buf;
  };
  return Buffer.concat([
    box("ftyp", Buffer.alloc(12)),
    box("moov", Buffer.alloc(16)),
    box("mdat", Buffer.from(`mp4-payload:${payloadTag}`)),
  ]);
}

function makeFakeMediaTools(dir: string) {
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const renderCountFile = path.join(dir, "render-count.txt");
  writeFileSync(renderCountFile, "0", "utf8");
  const mp4Bytes = makeMinimalFaststartMp4("mixed-output-v1");

  const ffprobePath = path.join(binDir, "ffprobe");
  writeFileSync(ffprobePath, `#!${process.execPath}
    const fs = require("node:fs");
    const target = process.argv[process.argv.length - 1];
    if (!fs.existsSync(target) || fs.statSync(target).size < 16) {
      process.stderr.write("Invalid data found when processing input\\n");
      process.exit(1);
    }
    const raw = fs.readFileSync(target);
    const isAudioOnly = raw.subarray(0, 4).toString("ascii") === "RIFF";
    if (isAudioOnly) {
      process.stdout.write(JSON.stringify({
        format: { format_name: "wav", duration: "2.0" },
        streams: [{ codec_type: "audio", codec_name: "pcm_s16le", sample_rate: "48000", channels: 2, duration: "2.0" }],
      }));
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2.0" },
      streams: [
        { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1280, height: 720, r_frame_rate: "24/1", avg_frame_rate: "24/1", duration: "2.0", nb_frames: "48" },
        { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, duration: "2.0" },
      ],
    }));
  `, "utf8");
  chmodSync(ffprobePath, 0o755);

  const ffmpegPath = path.join(binDir, "ffmpeg");
  writeFileSync(ffmpegPath, `#!${process.execPath}
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    // inspectMediaSignals: 输出一段黑帧触发 BLACK_FRAMES 非阻断警告
    if (args.includes("null")) {
      process.stderr.write("[blackdetect @ 0x1] black_start:0.2 black_end:0.9 black_duration:0.7\\n");
      process.exit(0);
    }
    // inspectMixedMusicOutput: 模拟解码失败触发真实 musicQc warning
    if (args.includes("f32le")) {
      process.stderr.write("simulated music qc decode notice\\n");
      process.exit(1);
    }
    const outPath = args[args.length - 1];
    const count = Number(fs.readFileSync(${JSON.stringify(renderCountFile)}, "utf8")) + 1;
    fs.writeFileSync(${JSON.stringify(renderCountFile)}, String(count), "utf8");
    fs.writeFileSync(outPath, Buffer.from(${JSON.stringify(mp4Bytes.toString("base64"))}, "base64"));
    process.exit(0);
  `, "utf8");
  chmodSync(ffmpegPath, 0o755);

  return {
    binDir,
    ffmpegPath,
    ffprobePath,
    readRenderCount: () => Number(readFileSync(renderCountFile, "utf8")),
  };
}

function makeSampleQcDetail(lipSync?: PersistedLipSyncAudit): string {
  const report: FinalCutQcReport = {
    ok: true,
    checkedAt: FIXED_NOW,
    facts: {
      mimeType: "video/mp4",
      width: 1280,
      height: 720,
      displayWidth: 1280,
      displayHeight: 720,
      frameRate: 24,
      nominalFrameRate: 24,
      frameCount: 48,
      durationMs: 2000,
      videoDurationMs: 2000,
      audioDurationMs: 2000,
      hasAudio: true,
      audioCodec: "aac",
      audioSampleRate: 48000,
      audioChannels: 2,
      videoCodec: "h264",
      h264Preview: true,
      aacPreview: true,
    },
    faststart: { validMp4: true, faststart: true, moovOffset: 20, mdatOffset: 44, boxes: ["ftyp", "moov", "mdat"] },
    blackIntervals: [{ startMs: 200, endMs: 900, durationMs: 700 }],
    silenceIntervals: [],
    silentRatio: 0,
    allSilent: false,
    subtitleReport: null,
    placedDataCards: [],
    blockingIssues: [],
    warnings: [{ code: "BLACK_FRAMES", severity: "warning", message: "检测到 1 段连续黑帧（0.2–0.9s），请核对画面衔接。" }],
    audioMode: "reencoded",
  };
  return enrichFinishingQcReceiptJson(
    serializeFinishingQcReceipt(report),
    ["混音后配乐质检提示：低频削波待复核"],
    lipSync,
  );
}

async function createRuntimeWithTools(
  dataDir: string,
  workRoot: string,
  tools: { ffmpegPath: string; ffprobePath: string },
) {
  let portRef!: LocalRenderPort;
  const clock = () => FIXED_NOW;
  const runtime = await buildLocalRuntime(
    dataDir,
    (blobs, db) => {
      portRef = new LocalRenderPort(db, blobs, clock, {
        workRoot,
        ffmpegPath: tools.ffmpegPath,
        ffprobePath: tools.ffprobePath,
      });
      return portRef;
    },
    {
      "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: false },
      "render:mixed_concat": { ...mixedRenderCatalogEntry(), probeRenderInputs: false },
    },
  );
  return { runtime, portRef, clock };
}

test("1. finishing-qc 原子收据单测：同 attempt+内容摘要绑定、缺失/损坏/错配/符号链接拦截与 I/O 异常不吞没", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-qc-sidecar-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const attemptDir = path.join(dir, "att-1");
  mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  const lipAudit: PersistedLipSyncAudit = {
    authorized: true,
    authMode: "turn",
    sourceMessageCount: 1,
    identityConstraint: "single_slot",
    segments: [{ segmentIndex: 0, status: "applied", startMs: 0, endMs: 2000, activeFrames: 40, protectedFrames: 8 }],
  };
  const detail = makeSampleQcDetail(lipAudit);

  // 1a. 缺失
  const missing = await readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA });
  assert.equal(missing.status, "missing");
  assert.match(missing.reason, /待核/);

  // 1b. 原子写入并校验通过，完整保留 detail（含 lipSync）与 warnings，无 .part 残留
  const sidecarPath = await writeFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA, detail });
  assert.equal(path.basename(sidecarPath), FINISHING_QC_SIDECAR_FILE);
  assert.equal(existsSync(`${sidecarPath}.part`), false);
  const ok = await readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA });
  assert.equal(ok.status, "verified");
  assert.equal(ok.detail, detail);
  assert.deepEqual(ok.receipt.lipSync, lipAudit);
  assert.ok(ok.receipt.warnings.some(w => /黑帧/.test(w)));
  assert.ok(ok.receipt.warnings.some(w => /配乐/.test(w)));

  // 1c. 错配：attemptId 或 outputDigest 不匹配均拒收并标待核
  const wrongAttempt = await readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-other", outputDigest: digestA });
  assert.equal(wrongAttempt.status, "mismatch");
  assert.match(wrongAttempt.reason, /待核/);
  const wrongDigest = await readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestB });
  assert.equal(wrongDigest.status, "mismatch");
  assert.match(wrongDigest.reason, /待核/);

  // 1d. 损坏 JSON / ok=false / 非法 warnings / 符号链接均拒收并标待核
  writeFileSync(sidecarPath, "{truncated", "utf8");
  assert.equal((await readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA })).status, "invalid");

  const nonOkDetail = JSON.stringify({ ...parseFinishingQcReceipt(detail), ok: false });
  writeFileSync(sidecarPath, JSON.stringify({ kind: "finishing_qc_sidecar", attemptId: "att-1", outputDigest: digestA, detail: nonOkDetail }), "utf8");
  assert.equal((await readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA })).status, "invalid");

  const foreignFile = path.join(dir, "outside.json");
  writeFileSync(foreignFile, JSON.stringify({ kind: "finishing_qc_sidecar", attemptId: "att-1", outputDigest: digestA, detail }), "utf8");
  await rm(sidecarPath, { force: true });
  symlinkSync(foreignFile, sidecarPath);
  assert.equal((await readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA })).status, "invalid");

  // 1e. 不吞异常：写入目标被同名目录占用时抛错且无 .part 残留；读取遇无权限错误（非 ENOENT）抛错
  await rm(sidecarPath, { force: true });
  mkdirSync(sidecarPath);
  await assert.rejects(() => writeFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA, detail }));
  assert.equal(existsSync(`${sidecarPath}.part`), false);
  await rm(sidecarPath, { recursive: true, force: true });

  await writeFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA, detail });
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    chmodSync(sidecarPath, 0o000);
    try {
      await assert.rejects(() => readVerifiedFinishingQcSidecar(attemptDir, { attemptId: "att-1", outputDigest: digestA }), (err: NodeJS.ErrnoException) => err.code === "EACCES");
    } finally {
      chmodSync(sidecarPath, 0o600);
    }
  }
});

test("2. submitMixed 正常完成、rename 后 persist 前中断重启恢复不重生成，以及先证据后成片写入失败与取消边界", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-mixed-recover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tools = makeFakeMediaTools(dir);
  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${tools.binDir}:${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const dataDir = path.join(dir, "rt");
  const workRoot = path.join(dir, "work");
  const { runtime, clock } = await createRuntimeWithTools(dataDir, workRoot, tools);
  let restartedRuntime: Awaited<ReturnType<typeof createRuntimeWithTools>>["runtime"] | null = null;
  t.after(async () => {
    if (runtime.database.open) await runtime.close();
    if (restartedRuntime?.database.open) await restartedRuntime.close();
  });

  const conv = runtime.service.createConversation(OWNER_ID, { commandId: "conv-mixed-rec", title: "混剪崩溃恢复" }).conversation;
  const scope = { ownerId: OWNER_ID, conversationId: conv.id };
  const work = seedConfirmedWork(runtime.database, clock(), scope, "口型配乐混剪");

  // 建立明确请求真口型的源用户消息，让 submitMixed 产生真实 persistedLipAudit + lip 警告 + musicQc 警告 + BLACK_FRAMES 警告
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const userText = "请把这段素材混剪并做对口型加配乐";
  insertMessage(runtime.database, clock(), {
    id: msgId, ownerId: OWNER_ID, conversationId: conv.id, requestId: reqId,
    role: "user", kind: "chat", state: "running", text: userText,
    target: null, createdSeq: nextSeq(runtime.database, "messages", conv.id), references: emptyReferences(),
  });
  runtime.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
    .run(canonicalJson(buildInstructionFacts(userText)), msgId);
  insertQueuedRequest(runtime.database, clock(), {
    id: reqId, ownerId: OWNER_ID, conversationId: conv.id, commandId: `cmd-${reqId}`,
    text: userText, target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(runtime.database, conv.id), messageId: msgId,
  });
  runtime.database.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(reqId);

  const seedMedia = async (id: string, bytes: Buffer, mimeType: "video/mp4" | "audio/wav", durationMs: number): Promise<RevisionRef> => {
    const blob = runtime.production!.blobs.persist(OWNER_ID, conv.id, bytes, mimeType, durationMs);
    const kind = mimeType.startsWith("video/") ? "video" : "audio";
    runtime.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conv.id, OWNER_ID, id, kind, nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
    const row = insertRevision(
      runtime.database, clock(), getArtifactRow(runtime.database, OWNER_ID, id)!, null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs } }, null, "user_upload",
    );
    return { artifactId: id, revisionId: row.id };
  };

  const vid = await seedMedia("src-vid", makeMinimalFaststartMp4("src-clip"), "video/mp4", 2000);
  const bgm = await seedMedia("src-bgm", Buffer.from("RIFF0000WAVEfmt-placeholder-bytes"), "audio/wav", 2000);
  const mixedIntent = directEdit(runtime.database, scope, {
    action: "direct",
    workId: work.workId,
    clips: [{ source: vid, startMs: 0, endMs: 2000, gain: 0.9 }],
    music: bgm,
    musicGain: 0.5,
  });
  Object.assign(mixedIntent.operations[0]!.parameters, { width: 1280, height: 720 });

  // 2a. 注入 rename 后 persist 前崩溃 -> 重启恢复（不重生成）完整保 detail（lipSync+music+black）与 warnings
  const origPersist = runtime.production!.blobs.persistFromFileAsync.bind(runtime.production!.blobs);
  let injectedCrash = false;
  runtime.production!.blobs.persistFromFileAsync = async (...args) => {
    if (!injectedCrash) {
      injectedCrash = true;
      throw new Error("injected crash between rename and persist");
    }
    return origPersist(...args);
  };

  const run1 = runtime.production!.admitLocalRender(OWNER_ID, conv.id, { requestId: reqId, messageId: msgId }, mixedIntent).run;
  await runtime.worker!.pollOnce();

  const att1 = attemptsFor(runtime.database, run1.id)[0]!;
  assert.equal(injectedCrash, true);
  assert.equal(tools.readRenderCount(), 1);
  assert.equal(attemptOutput(runtime.database, att1.id), undefined, "崩溃窗口内尚未写库收据");
  assert.equal(existsSync(path.join(workRoot, att1.id, "output.mp4")), true, "output.mp4 已原子落盘");
  assert.equal(existsSync(path.join(workRoot, att1.id, FINISHING_QC_SIDECAR_FILE)), true, "先证据后成片：旁路收据必须先于成片存在");
  await runtime.close();

  // 模拟进程重启后重新装配 runtime + worker：恢复必须直接采纳成片与收据、绝不重新调用 ffmpeg
  const restarted = await createRuntimeWithTools(dataDir, workRoot, tools);
  restartedRuntime = restarted.runtime;
  await restartedRuntime.worker!.pollOnce();
  await restartedRuntime.worker!.pollOnce();

  assert.equal(tools.readRenderCount(), 1, "重启恢复绝不能重新生成成片");
  const done1 = restartedRuntime.service.getRun(OWNER_ID, run1.id);
  assert.equal(done1.state, "succeeded");
  assert.equal(done1.outputRevisions.length, 1);

  const recoveredDetail = attemptOutput(restartedRuntime.database, att1.id)?.detail;
  const recoveredQc = parseFinishingQcReceipt(recoveredDetail);
  assert.ok(recoveredQc && recoveredQc.ok === true, "恢复后必须保留完整 finishing_qc 结构化回执");
  assert.equal(recoveredQc.lipSync?.authorized, true, "恢复后必须保留口型审查细节");
  assert.equal(recoveredQc.warningCodes.includes("BLACK_FRAMES"), true, "恢复后必须保留终剪黑帧 warningCodes");
  assert.ok(recoveredQc.warnings.some(w => /黑帧/.test(w)), "恢复后必须保留黑帧警告");
  assert.ok(recoveredQc.warnings.some(w => /配乐质检/.test(w)), "恢复后必须保留配乐质检警告");
  assert.ok(recoveredQc.warnings.some(w => /口型/.test(w)), "恢复后必须保留口型告警");

  // 重启后再 query（已有数据路径）照样保 warnings，且工作目录已清理
  const replayObs = await restarted.portRef.query({
    kind: "local", runId: run1.id, operationId: att1.operation_id, attemptId: att1.id, requestIdentity: att1.request_identity,
  });
  assert.equal(replayObs.state, "succeeded");
  assert.match(replayObs.message ?? "", /黑帧/);
  assert.match(replayObs.message ?? "", /配乐质检/);
  assert.equal(existsSync(path.join(workRoot, att1.id)), false, "落库后应清理尝试目录及旁路收据");

  // 2b. 正常完成（无故障注入）与恢复路径保持同样的 detail 与 warnings
  const runNormal = restartedRuntime.production!.admitLocalRender(OWNER_ID, conv.id, { requestId: reqId, messageId: msgId }, mixedIntent).run;
  await restartedRuntime.worker!.pollOnce();
  assert.equal(tools.readRenderCount(), 2);
  const attNormal = attemptsFor(restartedRuntime.database, runNormal.id)[0]!;
  const normalQc = parseFinishingQcReceipt(attemptOutput(restartedRuntime.database, attNormal.id)?.detail);
  assert.ok(normalQc?.ok);
  assert.deepEqual(normalQc.lipSync, recoveredQc.lipSync);
  assert.deepEqual(normalQc.warnings, recoveredQc.warnings);

  // 2c. 注入先证据写入失效（finishing-qc.json 位置被目录占用）-> 异常不吞、不生成 output.mp4、recover 仍 unknown 保占用
  const workFail = seedConfirmedWork(restartedRuntime.database, clock(), scope, "证据写入失效");
  const failIntent = directEdit(restartedRuntime.database, scope, {
    action: "direct", workId: workFail.workId, clips: [{ source: vid, startMs: 0, endMs: 2000, gain: 0.9 }], music: bgm, musicGain: 0.5,
  });
  Object.assign(failIntent.operations[0]!.parameters, { width: 1280, height: 720 });
  const runSidecarFail = restartedRuntime.production!.admitLocalRender(OWNER_ID, conv.id, { requestId: reqId, messageId: msgId }, failIntent).run;
  const failAttId = newAgentId("att");
  const failOpRow = restartedRuntime.database.prepare("SELECT id, spec_json FROM production_operations WHERE run_id=? LIMIT 1").get(runSidecarFail.id) as { id: string; spec_json: string };
  const failOpId = failOpRow.id;
  restartedRuntime.database.prepare(
    "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,1,?,'submit_started','unknown',0)",
  ).run(failAttId, runSidecarFail.id, failOpId, newAgentId("sub"));
  // 预建同名目录阻断 sidecar 原子 rename
  mkdirSync(path.join(workRoot, failAttId, FINISHING_QC_SIDECAR_FILE), { recursive: true });
  const opSpec = JSON.parse(failOpRow.spec_json);
  const resolvedInputs = opSpec.inputs.map((inp: { artifactId: string; revisionId: string }, slot: number) => {
    const rev = restartedRuntime!.service.readRevision(OWNER_ID, inp.artifactId, inp.revisionId);
    assert.equal(rev.content.format, "media");
    const blob = restartedRuntime!.production!.blobs.get(OWNER_ID, rev.content.blobId);
    return { slot, blobId: blob.id, digest: blob.digest, mimeType: blob.mime_type, sizeBytes: blob.size_bytes, durationMs: blob.duration_ms };
  });
  const { issueSubmitPermit } = await import("../src/server/agent/submit-permit.js");
  await assert.rejects(() => restarted.portRef.submit({
    runId: runSidecarFail.id, snapshotId: "snp", operationId: failOpId, attemptId: failAttId,
    requestIdentity: "req-sidecar-fail", operation: opSpec, resolvedInputs,
  }, issueSubmitPermit(failAttId, 1)));
  assert.equal(existsSync(path.join(workRoot, failAttId, "output.mp4")), false, "证据写入失败绝不能抢先产出 output.mp4");
  assert.equal(attemptOutput(restartedRuntime.database, failAttId), undefined);
  const stuckObs = await restarted.portRef.query({
    kind: "local", runId: runSidecarFail.id, operationId: failOpId, attemptId: failAttId, requestIdentity: "req-sidecar-fail",
  });
  assert.equal(stuckObs.state, "unknown", "无成片无退出收据仍保持 unknown 保占用");

  // 2d. 取消边界：prepareFile 阶段中止 -> 返回 cancelled、落 terminated 且不晋升 output.mp4
  const cancelAttId = newAgentId("att");
  restartedRuntime.database.prepare(
    "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,2,?,'submit_started','unknown',0)",
  ).run(cancelAttId, runSidecarFail.id, failOpId, newAgentId("sub"));
  const ac = new AbortController();
  const origPrepare = restartedRuntime.production!.blobs.prepareFile.bind(restartedRuntime.production!.blobs);
  restartedRuntime.production!.blobs.prepareFile = async file => {
    const prepared = await origPrepare(file);
    ac.abort();
    return prepared;
  };
  try {
    const cancelObs = await restarted.portRef.submit({
      runId: runSidecarFail.id, snapshotId: "snp", operationId: failOpId, attemptId: cancelAttId,
      requestIdentity: "req-cancel", operation: opSpec, resolvedInputs,
    }, issueSubmitPermit(cancelAttId, 2), ac.signal);
    assert.equal(cancelObs.state, "cancelled");
    assert.equal(attemptOutput(restartedRuntime.database, cancelAttId)?.exit_kind, "terminated");
    assert.equal(existsSync(path.join(workRoot, cancelAttId, "output.mp4")), false);
  } finally {
    restartedRuntime.production!.blobs.prepareFile = origPrepare;
  }
});

test("3. recover 边界矩阵：历史缺失/损坏/错配明确待核且拒收假证据、有收据无成片仍 unknown、取消不采纳、非 mixed 与已有数据保持原语义", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vf-recover-matrix-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tools = makeFakeMediaTools(dir);
  const { runtime, portRef, clock } = await createRuntimeWithTools(path.join(dir, "rt"), path.join(dir, "work"), tools);
  t.after(() => runtime.close());
  const workRoot = path.join(dir, "work");

  const conv = runtime.service.createConversation(OWNER_ID, { commandId: "conv-matrix", title: "恢复矩阵" }).conversation;
  const scope = { ownerId: OWNER_ID, conversationId: conv.id };
  seedConfirmedWork(runtime.database, clock(), scope, "恢复矩阵作品");
  const req = runtime.database.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id = ?").get(conv.id) as { requestId: string; messageId: string };

  const vidBlob = runtime.production!.blobs.persist(OWNER_ID, conv.id, makeMinimalFaststartMp4("matrix-src"), "video/mp4", 2000);
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES('art-m',?,?,'m','video',0,?,?,?)",
  ).run(conv.id, OWNER_ID, nextSeq(runtime.database, "artifacts", conv.id), clock(), clock());
  const revRow = insertRevision(
    runtime.database, clock(), getArtifactRow(runtime.database, OWNER_ID, "art-m")!, null,
    { title: "m", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: vidBlob.id, durationMs: 2000 } }, null, "user_upload",
  );
  const vidRef = { artifactId: "art-m", revisionId: revRow.id };

  const makeAttempt = (assembly: "mixed_concat" | "ordered_concat", title: string) => {
    const caseWork = seedConfirmedWork(runtime.database, clock(), scope, title);
    const project = assembly === "mixed_concat"
      ? (() => {
          const p = directEdit(runtime.database, scope, { action: "direct", workId: caseWork.workId, clips: [{ source: vidRef, startMs: 0, endMs: 2000, gain: 0.9 }] });
          Object.assign(p.operations[0]!.parameters, { width: 1280, height: 720 });
          return p;
        })()
      : localRenderIntentOf({
          workId: caseWork.workId, title,
          inputSources: [{ kind: "artifact_revision", ...vidRef, digest: revRow.digest }],
          reviewInputs: [caseWork.reviewInput], purpose: "production", scope: title,
          operations: [{
            operationId: "render", outputSlot: "final", kind: "render", model: null,
            inputs: [{ kind: "artifact_revision", ...vidRef, digest: revRow.digest }], maxCreateAttempts: 1,
            parameters: { assembly: "ordered_concat", format: "mp4", width: 1280, height: 720, fps: 24 } satisfies Extract<RenderParameters, { assembly: "ordered_concat" }>,
          }],
          finalOutput: { operationId: "render", outputSlot: "final" }, outputTarget: finalVideoTarget(title), maxSpend: { currency: "CNY", amountMinor: 0 },
        } satisfies ProductionIntent);
    const run = runtime.production!.admitLocalRender(OWNER_ID, conv.id, req, project).run;
    const operationId = (runtime.database.prepare("SELECT id FROM production_operations WHERE run_id=? LIMIT 1").get(run.id) as { id: string }).id;
    const attId = newAgentId("att");
    const reqIdentity = newAgentId("sub");
    runtime.database.prepare(
      "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,1,?,'submit_started','unknown',0)",
    ).run(attId, run.id, operationId, reqIdentity);
    const attDir = path.join(workRoot, attId);
    mkdirSync(attDir, { recursive: true, mode: 0o700 });
    return { runId: run.id, operationId, attId, reqIdentity, attDir };
  };

  const fakeLipDetail = makeSampleQcDetail({
    authorized: true, authMode: "turn", sourceMessageCount: 1, identityConstraint: "single_slot",
    segments: [{ segmentIndex: 0, status: "applied", startMs: 0, endMs: 2000, activeFrames: 48, protectedFrames: 0 }],
  });

  // 3a. 历史无收据（mixed_concat 仅有 output.mp4）-> 明确待核，ok=false，不伪造 faststart/lipSync
  const cMissing = makeAttempt("mixed_concat", "历史无收据");
  writeFileSync(path.join(cMissing.attDir, "output.mp4"), makeMinimalFaststartMp4("hist-missing"));
  const obsMissing = await portRef.query({ kind: "local", runId: cMissing.runId, operationId: cMissing.operationId, attemptId: cMissing.attId, requestIdentity: cMissing.reqIdentity });
  assert.equal(obsMissing.state, "succeeded");
  assert.match(obsMissing.message ?? "", /待核/);
  const qcMissing = parseFinishingQcReceipt(attemptOutput(runtime.database, cMissing.attId)?.detail);
  assert.ok(qcMissing && qcMissing.ok === false && qcMissing.faststart === false && qcMissing.lipSync === undefined);
  assert.ok(qcMissing.warnings.some(w => /待核/.test(w)));

  // 3b. 损坏收据 -> 明确待核，拒收坏证据
  const cCorrupt = makeAttempt("mixed_concat", "坏收据");
  writeFileSync(path.join(cCorrupt.attDir, "output.mp4"), makeMinimalFaststartMp4("corrupt-out"));
  writeFileSync(path.join(cCorrupt.attDir, FINISHING_QC_SIDECAR_FILE), "{bad-json", "utf8");
  const obsCorrupt = await portRef.query({ kind: "local", runId: cCorrupt.runId, operationId: cCorrupt.operationId, attemptId: cCorrupt.attId, requestIdentity: cCorrupt.reqIdentity });
  assert.equal(obsCorrupt.state, "succeeded");
  assert.match(obsCorrupt.message ?? "", /待核/);
  assert.equal(parseFinishingQcReceipt(attemptOutput(runtime.database, cCorrupt.attId)?.detail)?.ok, false);

  // 3c. 错配收据（摘要错配 + attemptId 错配，且携假 ok=true + lipSync）-> 绝不采信错配 lipSync/ok=true，明确待核
  const cMismatch = makeAttempt("mixed_concat", "摘要错配收据");
  writeFileSync(path.join(cMismatch.attDir, "output.mp4"), makeMinimalFaststartMp4("mismatch-actual"));
  await writeFinishingQcSidecar(cMismatch.attDir, { attemptId: cMismatch.attId, outputDigest: "f".repeat(64), detail: fakeLipDetail });
  const obsMismatch = await portRef.query({ kind: "local", runId: cMismatch.runId, operationId: cMismatch.operationId, attemptId: cMismatch.attId, requestIdentity: cMismatch.reqIdentity });
  assert.equal(obsMismatch.state, "succeeded");
  assert.match(obsMismatch.message ?? "", /待核/);
  const qcMismatch = parseFinishingQcReceipt(attemptOutput(runtime.database, cMismatch.attId)?.detail);
  assert.equal(qcMismatch?.ok, false);
  assert.equal(qcMismatch?.lipSync, undefined, "摘要错配收据的 lipSync 绝不能被错误继承");

  const cAttemptMismatch = makeAttempt("mixed_concat", "尝试错配收据");
  const attMismatchMp4 = path.join(cAttemptMismatch.attDir, "output.mp4");
  writeFileSync(attMismatchMp4, makeMinimalFaststartMp4("mismatch-attempt-out"));
  const attMismatchPrep = await runtime.production!.blobs.prepareFile(attMismatchMp4);
  await writeFinishingQcSidecar(cAttemptMismatch.attDir, { attemptId: "att-other-attempt", outputDigest: attMismatchPrep.digest, detail: fakeLipDetail });
  const obsAttMismatch = await portRef.query({ kind: "local", runId: cAttemptMismatch.runId, operationId: cAttemptMismatch.operationId, attemptId: cAttemptMismatch.attId, requestIdentity: cAttemptMismatch.reqIdentity });
  assert.equal(obsAttMismatch.state, "succeeded");
  assert.match(obsAttMismatch.message ?? "", /待核/);
  const qcAttMismatch = parseFinishingQcReceipt(attemptOutput(runtime.database, cAttemptMismatch.attId)?.detail);
  assert.equal(qcAttMismatch?.ok, false);
  assert.equal(qcAttMismatch?.lipSync, undefined, "attemptId 错配收据的 lipSync 绝不能被错误继承");

  // 3d. 有收据无成片（先证据后成片窗口内中断）-> 仍 unknown 保占用
  const cNoVideo = makeAttempt("mixed_concat", "有收据无成片");
  await writeFinishingQcSidecar(cNoVideo.attDir, { attemptId: cNoVideo.attId, outputDigest: "c".repeat(64), detail: fakeLipDetail });
  const obsNoVideo = await portRef.query({ kind: "local", runId: cNoVideo.runId, operationId: cNoVideo.operationId, attemptId: cNoVideo.attId, requestIdentity: cNoVideo.reqIdentity });
  assert.equal(obsNoVideo.state, "unknown");
  assert.equal(attemptOutput(runtime.database, cNoVideo.attId), undefined);

  // 3e. 已取消（terminated）即使磁盘残留 output.mp4 + 收据 -> 保持 cancelled，绝不采纳
  const cCancelled = makeAttempt("mixed_concat", "已取消不采纳");
  const cancelMp4 = path.join(cCancelled.attDir, "output.mp4");
  writeFileSync(cancelMp4, makeMinimalFaststartMp4("cancelled-leftover"));
  const cancelPrep = await runtime.production!.blobs.prepareFile(cancelMp4);
  await writeFinishingQcSidecar(cCancelled.attDir, { attemptId: cCancelled.attId, outputDigest: cancelPrep.digest, detail: fakeLipDetail });
  recordAttemptOutput(runtime.database, clock(), cCancelled.attId, { exitKind: "terminated", detail: "本地渲染已停止。" });
  const obsCancelled = await portRef.query({ kind: "local", runId: cCancelled.runId, operationId: cCancelled.operationId, attemptId: cCancelled.attId, requestIdentity: cCancelled.reqIdentity });
  assert.equal(obsCancelled.state, "cancelled");

  // 3f. 非 mixed（ordered_concat）仅有 output.mp4 -> 维持原恢复语义，无待核告警
  const cOrdered = makeAttempt("ordered_concat", "非mixed恢复");
  writeFileSync(path.join(cOrdered.attDir, "output.mp4"), makeMinimalFaststartMp4("ordered-out"));
  const obsOrdered = await portRef.query({ kind: "local", runId: cOrdered.runId, operationId: cOrdered.operationId, attemptId: cOrdered.attId, requestIdentity: cOrdered.reqIdentity });
  assert.equal(obsOrdered.state, "succeeded");
  assert.doesNotMatch(obsOrdered.message ?? "", /待核/);
  assert.equal(attemptOutput(runtime.database, cOrdered.attId)?.detail, null);

  // 3g. 已有库收据数据 -> 直接沿用库内 detail 与 warnings，不因磁盘错配收据改变
  const cExisting = makeAttempt("mixed_concat", "已有数据");
  const existingBlob = runtime.production!.blobs.persist(OWNER_ID, conv.id, makeMinimalFaststartMp4("existing-blob"), "video/mp4", 2000);
  recordAttemptOutput(runtime.database, clock(), cExisting.attId, {
    blobId: existingBlob.id, digest: existingBlob.digest, exitKind: "completed", detail: fakeLipDetail,
  });
  writeFileSync(path.join(cExisting.attDir, FINISHING_QC_SIDECAR_FILE), "{corrupt-disk-ignored", "utf8");
  const obsExisting = await portRef.query({ kind: "local", runId: cExisting.runId, operationId: cExisting.operationId, attemptId: cExisting.attId, requestIdentity: cExisting.reqIdentity });
  assert.equal(obsExisting.state, "succeeded");
  assert.match(obsExisting.message ?? "", /黑帧/);
  assert.doesNotMatch(obsExisting.message ?? "", /待核/);
  assert.equal(parseFinishingQcReceipt(attemptOutput(runtime.database, cExisting.attId)?.detail)?.lipSync?.authorized, true);
});

function makeNonFaststartMp4(payloadTag: string): Buffer {
  const box = (type: string, payload: Buffer) => {
    const buf = Buffer.alloc(8 + payload.length);
    buf.writeUInt32BE(8 + payload.length, 0);
    buf.write(type, 4, 4, "ascii");
    payload.copy(buf, 8);
    return buf;
  };
  return Buffer.concat([
    box("ftyp", Buffer.alloc(12)),
    box("mdat", Buffer.from(`mp4-payload:${payloadTag}`)),
    box("moov", Buffer.alloc(16)),
  ]);
}

function makeConfigurableMediaTools(
  dir: string,
  options: { emitSignalBlack?: boolean; emitSignalAllSilent?: boolean; nonFaststart?: boolean } = {},
) {
  const binDir = path.join(dir, "bin-cfg");
  mkdirSync(binDir, { recursive: true });
  const renderCountFile = path.join(dir, "cfg-render-count.txt");
  const signalCountFile = path.join(dir, "cfg-signal-count.txt");
  writeFileSync(renderCountFile, "0", "utf8");
  writeFileSync(signalCountFile, "0", "utf8");
  const mp4Bytes = options.nonFaststart
    ? makeNonFaststartMp4("cfg-non-faststart")
    : makeMinimalFaststartMp4("cfg-faststart");

  const ffprobePath = path.join(binDir, "ffprobe");
  writeFileSync(ffprobePath, `#!${process.execPath}
    const fs = require("node:fs");
    const target = process.argv[process.argv.length - 1];
    if (!fs.existsSync(target) || fs.statSync(target).size < 16) {
      process.stderr.write("Invalid data found when processing input\\n");
      process.exit(1);
    }
    const raw = fs.readFileSync(target);
    if (raw.subarray(0, 4).toString("ascii") === "RIFF") {
      process.stdout.write(JSON.stringify({
        format: { format_name: "wav", duration: "2.0" },
        streams: [{ codec_type: "audio", codec_name: "pcm_s16le", sample_rate: "48000", channels: 2, duration: "2.0" }],
      }));
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2.0" },
      streams: [
        { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1280, height: 720, r_frame_rate: "24/1", avg_frame_rate: "24/1", duration: "2.0", nb_frames: "48" },
        { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, duration: "2.0" },
      ],
    }));
  `, "utf8");
  chmodSync(ffprobePath, 0o755);

  const ffmpegPath = path.join(binDir, "ffmpeg");
  writeFileSync(ffmpegPath, `#!${process.execPath}
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const joined = args.join(" ");
    const outPath = args[args.length - 1] || "";
    const isPipeTarget = outPath === "-" || outPath.startsWith("pipe:");
    if (args.includes("rawvideo")) {
      // 抽帧/解码帧扫描只走 stdout 管道，绝不写盘、绝不计入渲染次数
      process.exit(0);
    }
    if (args.includes("s16le")) {
      // delivery-qc 音频分桶扫描（8kHz mono s16le）走 stdout 管道，绝不写盘、绝不计入渲染次数
      const sampleCount = 16000;
      const buf = Buffer.alloc(sampleCount * 2);
      const amp = ${options.emitSignalAllSilent ? "0" : "6000"};
      for (let i = 0; i < sampleCount; i++) buf.writeInt16LE(Math.round(amp * Math.sin(i * 0.05)), i * 2);
      process.stdout.write(buf);
      process.exit(0);
    }
    if (args.includes("f32le")) {
      // inspectMixedMusicOutput 走 stdout 管道，绝不写盘、绝不计入渲染次数
      const sampleCount = 16000;
      const buf = Buffer.alloc(sampleCount * 4);
      const amp = ${options.emitSignalAllSilent ? "0.0" : "0.18"};
      for (let i = 0; i < sampleCount; i++) buf.writeFloatLE(amp * Math.sin(i * 0.05), i * 4);
      process.stdout.write(buf);
      process.exit(0);
    }
    if (args.includes("null")) {
      if (joined.includes("silencedetect")) {
        const sc = Number(fs.readFileSync(${JSON.stringify(signalCountFile)}, "utf8")) + 1;
        fs.writeFileSync(${JSON.stringify(signalCountFile)}, String(sc), "utf8");
        if (${Boolean(options.emitSignalBlack)}) {
          process.stderr.write("[blackdetect @ 0x1] black_start:0.2 black_end:0.9 black_duration:0.7\\n");
        }
        if (${Boolean(options.emitSignalAllSilent)}) {
          process.stderr.write("[silencedetect @ 0x1] silence_start: 0\\n[silencedetect @ 0x1] silence_end: 2.0 | silence_duration: 2.0\\n");
        }
      }
      process.exit(0);
    }
    if (isPipeTarget || (!outPath.endsWith(".mp4") && !outPath.endsWith(".part"))) {
      process.stderr.write("unexpected non-mp4 ffmpeg target: " + outPath + "\\n");
      process.exit(1);
    }
    const count = Number(fs.readFileSync(${JSON.stringify(renderCountFile)}, "utf8")) + 1;
    fs.writeFileSync(${JSON.stringify(renderCountFile)}, String(count), "utf8");
    fs.writeFileSync(outPath, Buffer.from(${JSON.stringify(mp4Bytes.toString("base64"))}, "base64"));
    process.exit(0);
  `, "utf8");
  chmodSync(ffmpegPath, 0o755);

  return {
    binDir,
    ffmpegPath,
    ffprobePath,
    readRenderCount: () => Number(readFileSync(renderCountFile, "utf8")),
    readSignalCount: () => Number(readFileSync(signalCountFile, "utf8")),
  };
}

test("4. 委托初剪(round=0)缺收据恢复：必须补测真实 faststart/黑帧/静音不洗白原证缺失，最终用户通知显式待核且不宣称验证通过", async (t: TestContext) => {
  // 4a. 缺收据 + 非 faststart + 真实黑帧：production-worker 不得因 baseReceipt 非空跳过基础补测，且真缺陷正常检出
  const dirA = await mkdtemp(path.join(tmpdir(), "vf-rec-init-defect-"));
  t.after(() => rm(dirA, { recursive: true, force: true }));
  const toolsA = makeConfigurableMediaTools(dirA, { emitSignalBlack: true, nonFaststart: true });
  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${toolsA.binDir}:${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const workRootA = path.join(dirA, "work");
  const { runtime: rtA, clock: clockA } = await createRuntimeWithTools(path.join(dirA, "rt"), workRootA, toolsA);
  t.after(() => rtA.close());

  const convA = rtA.service.createConversation(OWNER_ID, { commandId: "conv-rec-4a", title: "初剪缺收据补测" }).conversation;
  const scopeA = { ownerId: OWNER_ID, conversationId: convA.id };
  const workA = seedConfirmedWork(rtA.database, clockA(), scopeA, "委托初剪缺收据");

  const reqA = newAgentId("req");
  const msgA = newAgentId("msg");
  const delegateText = "请全权交给你把这段素材直接剪成完整成片并加配乐。";
  assert.equal(buildInstructionFacts(delegateText).delegated, true);
  insertMessage(rtA.database, clockA(), {
    id: msgA, ownerId: OWNER_ID, conversationId: convA.id, requestId: reqA,
    role: "user", kind: "chat", state: "completed", text: delegateText,
    target: null, createdSeq: nextSeq(rtA.database, "messages", convA.id), references: emptyReferences(),
  });
  insertQueuedRequest(rtA.database, clockA(), {
    id: reqA, ownerId: OWNER_ID, conversationId: convA.id, commandId: `cmd-${reqA}`,
    text: delegateText, target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(rtA.database, convA.id), messageId: msgA,
  });
  rtA.database.prepare("UPDATE requests SET state = 'completed', model_binding_json = ? WHERE id = ?")
    .run(JSON.stringify({ modelId: FAUX_TEXT_MODEL }), reqA);

  const seedAsset = (rt: typeof rtA, convId: string, id: string, bytes: Buffer, mimeType: "video/mp4" | "audio/wav") => {
    const blob = rt.production!.blobs.persist(OWNER_ID, convId, bytes, mimeType, 2000);
    const kind = mimeType.startsWith("video/") ? "video" : "audio";
    rt.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, convId, OWNER_ID, id, kind, nextSeq(rt.database, "artifacts", convId), FIXED_NOW, FIXED_NOW);
    const row = insertRevision(
      rt.database, FIXED_NOW, getArtifactRow(rt.database, OWNER_ID, id)!, null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs: 2000 } }, null, "user_upload",
    );
    return { artifactId: id, revisionId: row.id };
  };

  const vidA = seedAsset(rtA, convA.id, "art-4a-v", makeMinimalFaststartMp4("src-4a"), "video/mp4");
  const bgmA = seedAsset(rtA, convA.id, "art-4a-m", Buffer.from("RIFF0000WAVEfmt-4a-bytes"), "audio/wav");
  const intentA = directEdit(rtA.database, scopeA, {
    action: "direct", workId: workA.workId,
    clips: [{ source: vidA, startMs: 0, endMs: 2000, gain: 0.9 }],
    music: bgmA, musicGain: 0.4,
  });
  Object.assign(intentA.operations[0]!.parameters, { width: 1280, height: 720 });
  const runA = rtA.production!.admitLocalRender(OWNER_ID, convA.id, { requestId: reqA, messageId: msgA }, intentA).run;
  const opA = (rtA.database.prepare("SELECT id FROM production_operations WHERE run_id=?").get(runA.id) as { id: string }).id;
  const attA = newAgentId("att");
  rtA.database.prepare(
    "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,1,?,'submit_started','unknown',0)",
  ).run(attA, runA.id, opA, newAgentId("sub"));
  rtA.database.prepare("UPDATE production_operations SET state='running' WHERE run_id=? AND id=?").run(runA.id, opA);
  mkdirSync(path.join(workRootA, attA), { recursive: true, mode: 0o700 });
  // 磁盘仅有非 faststart 的 output.mp4，缺少 finishing-qc.json
  writeFileSync(path.join(workRootA, attA, "output.mp4"), makeNonFaststartMp4("rec-4a-out"));

  await rtA.worker!.pollOnce();
  assert.equal(toolsA.readRenderCount(), 0, "恢复不得重新渲染");
  assert.ok(toolsA.readSignalCount() >= 1, "缺失旁路收据恢复必须补测真实 black/silence 信号，不得在 production-worker 跳过");
  const qcA = parseFinishingQcReceipt(attemptOutput(rtA.database, attA)?.detail);
  assert.ok(qcA, "应落库结构化 finishing_qc 回执");
  assert.equal(qcA.ok, false, "原证据缺失绝不可洗白为 ok=true");
  assert.equal(qcA.faststart, false, "真实非 faststart 必须被补测检出");
  assert.equal(qcA.blockingCodes.includes("FASTSTART_MISSING"), true, "非 faststart 必须落入 blockingCodes 不吞阻断");
  assert.equal(qcA.blackCount > 0, true, "黑帧必须被补测检出");
  assert.equal(qcA.warningCodes.includes("BLACK_FRAMES"), true, "黑帧 warningCode 必须落库");
  assert.ok(qcA.deliveryQc?.defects.some(d => d.code === "black_frame"), "不得阻止原有真黑帧缺陷检测");

  // 4b. 委托初剪(round=0) 缺收据 + 干净 faststart MP4（带配乐）：无缺陷时也必须显式保留待核、无新单、最终用户通知不得宣称验证通过/可交付
  const dirB = await mkdtemp(path.join(tmpdir(), "vf-rec-init-clean-"));
  t.after(() => rm(dirB, { recursive: true, force: true }));
  const toolsB = makeConfigurableMediaTools(dirB, { emitSignalBlack: false, emitSignalAllSilent: false, nonFaststart: false });
  process.env.PATH = `${toolsB.binDir}:${prevPath}`;

  const workRootB = path.join(dirB, "work");
  const { runtime: rtB, clock: clockB } = await createRuntimeWithTools(path.join(dirB, "rt"), workRootB, toolsB);
  t.after(() => rtB.close());

  const convB = rtB.service.createConversation(OWNER_ID, { commandId: "conv-rec-4b", title: "初剪干净缺收据" }).conversation;
  const scopeB = { ownerId: OWNER_ID, conversationId: convB.id };
  const workB = seedConfirmedWork(rtB.database, clockB(), scopeB, "初剪缺收据待核");

  const reqB = newAgentId("req");
  const msgB = newAgentId("msg");
  insertMessage(rtB.database, clockB(), {
    id: msgB, ownerId: OWNER_ID, conversationId: convB.id, requestId: reqB,
    role: "user", kind: "chat", state: "completed", text: delegateText,
    target: null, createdSeq: nextSeq(rtB.database, "messages", convB.id), references: emptyReferences(),
  });
  insertQueuedRequest(rtB.database, clockB(), {
    id: reqB, ownerId: OWNER_ID, conversationId: convB.id, commandId: `cmd-${reqB}`,
    text: delegateText, target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(rtB.database, convB.id), messageId: msgB,
  });
  rtB.database.prepare("UPDATE requests SET state = 'completed', model_binding_json = ? WHERE id = ?")
    .run(JSON.stringify({ modelId: FAUX_TEXT_MODEL }), reqB);

  const vidB = seedAsset(rtB, convB.id, "art-4b-v", makeMinimalFaststartMp4("src-4b"), "video/mp4");
  const bgmB = seedAsset(rtB, convB.id, "art-4b-m", Buffer.from("RIFF0000WAVEfmt-4b-bytes"), "audio/wav");
  const intentB = directEdit(rtB.database, scopeB, {
    action: "direct", workId: workB.workId,
    clips: [{ source: vidB, startMs: 0, endMs: 2000, gain: 0.9 }],
    music: bgmB, musicGain: 0.4,
  });
  Object.assign(intentB.operations[0]!.parameters, { width: 1280, height: 720 });
  const runB = rtB.production!.admitLocalRender(OWNER_ID, convB.id, { requestId: reqB, messageId: msgB }, intentB).run;
  const opB = (rtB.database.prepare("SELECT id FROM production_operations WHERE run_id=?").get(runB.id) as { id: string }).id;
  const attB = newAgentId("att");
  rtB.database.prepare(
    "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,1,?,'submit_started','unknown',0)",
  ).run(attB, runB.id, opB, newAgentId("sub"));
  rtB.database.prepare("UPDATE production_operations SET state='running' WHERE run_id=? AND id=?").run(runB.id, opB);
  mkdirSync(path.join(workRootB, attB), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(workRootB, attB, "output.mp4"), makeMinimalFaststartMp4("rec-4b-clean"));

  const reqCountBeforeB = (rtB.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id=?").pluck().get(convB.id) as number);
  await rtB.worker!.pollOnce();

  const qcB = parseFinishingQcReceipt(attemptOutput(rtB.database, attB)?.detail);
  assert.equal(toolsB.readRenderCount(), 0, "初剪干净恢复绝不得重新渲染");
  assert.ok(toolsB.readSignalCount() >= 1, "初剪缺收据恢复必须执行基础物理信号补测");
  assert.ok(qcB && qcB.ok === false, "干净 MP4 补测后原证据缺失仍须保持 ok=false");
  assert.equal(qcB.recoveryEvidence?.status, "unverified_missing_sidecar");
  assert.equal(qcB.recoveryEvidence?.basicSignalsRemeasured, true);
  assert.equal(qcB.faststart, true, "可补基础项 faststart 应反映真实测量");
  assert.equal(qcB.silentRatio < 0.5, true, "可补基础项 silentRatio 应反映真实测量");
  assert.equal(qcB.lipSync, undefined, "不得伪造口型原证据");

  const contB = findDeliveryQcContinuationForRun(rtB.database, runB.id);
  const delB = contB ? JSON.parse(contB.delegation_json) as ContinuationDelegationPayload : null;
  assert.equal(delB?.deliveryQc?.status, "delivered_with_disclosures", "初剪缺收据绝不得标为 verified_local_clean");
  assert.equal(delB?.deliveryQc?.lastUsableVersion, null, "待核恢复版本绝不得记为已证实可用版本");
  assert.equal(
    rtB.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id=?").pluck().get(convB.id),
    reqCountBeforeB,
    "待核恢复终态不得自动发新单",
  );
  const noticesB = rtB.database.prepare(
    "SELECT text FROM messages WHERE conversation_id=? AND role='system_notice' ORDER BY created_seq DESC",
  ).all(convB.id) as { text: string }[];
  assert.ok(noticesB.length >= 1, "应写入最终用户通知");
  assert.match(noticesB[0]!.text, /待核/);
  assert.match(noticesB[0]!.text, /配乐|终剪/);
  assert.doesNotMatch(noticesB[0]!.text, /验证通过|复校并通过|可交付/);
});

test("5. 委托返修(round>=1)缺收据与损坏 MP4 恢复：无验画权/有验画权均禁标 verified_*、不覆盖前版、无新单、最终通知显式待核", async (t: TestContext) => {
  const runPatchRecoveryScenario = async (scenario: {
    label: string;
    userText: string;
    preInspectPatchFrames?: boolean;
    corruptPatchMp4?: boolean;
  }) => {
    const dir = await mkdtemp(path.join(tmpdir(), `vf-rec-patch-${scenario.label}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const tools = makeConfigurableMediaTools(dir, { emitSignalBlack: false, emitSignalAllSilent: false, nonFaststart: false });
    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${tools.binDir}:${prevPath}`;
    t.after(() => { process.env.PATH = prevPath; });

    const workRoot = path.join(dir, "work");
    const { runtime, clock } = await createRuntimeWithTools(path.join(dir, "rt"), workRoot, tools);
    t.after(() => runtime.close());

    const conv = runtime.service.createConversation(OWNER_ID, { commandId: `conv-${scenario.label}`, title: `返修恢复-${scenario.label}` }).conversation;
    const scope = { ownerId: OWNER_ID, conversationId: conv.id };
    const work = seedConfirmedWork(runtime.database, clock(), scope, `返修作品-${scenario.label}`);

    const reqId = newAgentId("req");
    const msgId = newAgentId("msg");
    assert.equal(buildInstructionFacts(scenario.userText).delegated, true);
    insertMessage(runtime.database, clock(), {
      id: msgId, ownerId: OWNER_ID, conversationId: conv.id, requestId: reqId,
      role: "user", kind: "chat", state: "completed", text: scenario.userText,
      target: null, createdSeq: nextSeq(runtime.database, "messages", conv.id), references: emptyReferences(),
    });
    insertQueuedRequest(runtime.database, clock(), {
      id: reqId, ownerId: OWNER_ID, conversationId: conv.id, commandId: `cmd-${reqId}`,
      text: scenario.userText, target: null, skillId: null, modelId: FAUX_TEXT_MODEL,
      queueSeq: nextQueueSeq(runtime.database, conv.id), messageId: msgId,
    });
    runtime.database.prepare("UPDATE requests SET state = 'completed', model_binding_json = ? WHERE id = ?")
      .run(JSON.stringify({ modelId: FAUX_TEXT_MODEL }), reqId);

    const seedAsset = (id: string, bytes: Buffer, mimeType: "video/mp4" | "audio/wav") => {
      const blob = runtime.production!.blobs.persist(OWNER_ID, conv.id, bytes, mimeType, 2000);
      const kind = mimeType.startsWith("video/") ? "video" : "audio";
      runtime.database.prepare(
        "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
      ).run(id, conv.id, OWNER_ID, id, kind, nextSeq(runtime.database, "artifacts", conv.id), FIXED_NOW, FIXED_NOW);
      const row = insertRevision(
        runtime.database, FIXED_NOW, getArtifactRow(runtime.database, OWNER_ID, id)!, null,
        { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs: 2000 } }, null, "user_upload",
      );
      return { artifactId: id, revisionId: row.id };
    };

    const vid = seedAsset("src-v", makeMinimalFaststartMp4("src-patch"), "video/mp4");
    const bgm = seedAsset("src-m", Buffer.from("RIFF0000WAVEfmt-patch-bytes"), "audio/wav");

    // Step 1: 正常初剪(round=0)产出完整可信 v1（作为已证实可用前版）
    const initIntent = directEdit(runtime.database, scope, {
      action: "direct", workId: work.workId,
      clips: [{ source: vid, startMs: 0, endMs: 2000, gain: 0.9 }],
      music: bgm, musicGain: 0.4,
    });
    Object.assign(initIntent.operations[0]!.parameters, { width: 1280, height: 720 });
    const initRun = runtime.production!.admitLocalRender(OWNER_ID, conv.id, { requestId: reqId, messageId: msgId }, initIntent).run;
    await runtime.worker!.pollOnce();
    assert.equal(runtime.service.getRun(OWNER_ID, initRun.id).state, "succeeded");
    const initRev = runtime.service.getRun(OWNER_ID, initRun.id).outputRevisions[0]!;
    const initAtt = attemptsFor(runtime.database, initRun.id)[0]!;

    // 模拟初剪后存在可修复缺陷进入 round=1 返修态，且保留 v1 为 lastUsableVersion
    const baseCont = findDeliveryQcContinuationForRun(runtime.database, initRun.id)!;
    const baseDel = JSON.parse(baseCont.delegation_json) as ContinuationDelegationPayload;
    const v1Usable = {
      runId: initRun.id,
      artifactId: initRev.artifactId,
      revisionId: initRev.revisionId,
      revisionNumber: 1,
      defectSignature: "sig-init-1",
      actionableCount: 1,
      blockingCount: 0,
      usable: true,
      checkedAt: FIXED_NOW,
    };
    baseDel.deliveryQc = {
      ...(baseDel.deliveryQc!),
      active: true,
      phase: "reviewing",
      round: 1,
      currentRunId: initRun.id,
      currentArtifactId: initRev.artifactId,
      currentRevisionId: initRev.revisionId,
      currentRevisionNumber: 1,
      lastUsableVersion: v1Usable,
      runHistory: [v1Usable],
      checkedRunIds: [initRun.id],
      seenDefectSignatures: ["sig-init-1"],
      lastPatchedDefectRanges: [{ startMs: 200, endMs: 900 }],
      pendingPatchRunId: null,
    };
    delete baseDel.deliveryQc.status;
    const initQcDetail = parseFinishingQcReceipt(attemptOutput(runtime.database, initAtt.id)?.detail)!;
    initQcDetail.localQcContinuation = {
      ...baseCont,
      state: "waiting_for_run",
      delegation_json: canonicalJson(baseDel),
    } as unknown as Record<string, unknown>;
    runtime.database.prepare("UPDATE production_attempt_outputs SET detail=? WHERE attempt_id=?")
      .run(JSON.stringify(initQcDetail), initAtt.id);

    // Step 2: 登记 round>=1 局部返修运行 patchRun（remix_of_run_id 指向 initRun），崩溃后磁盘无 sidecar
    const patchIntent = directEdit(runtime.database, scope, {
      action: "direct", workId: work.workId,
      clips: [{ source: vid, startMs: 0, endMs: 2000, gain: 0.9 }],
      music: bgm, musicGain: 0.35,
    });
    Object.assign(patchIntent.operations[0]!.parameters, { width: 1280, height: 720 });
    const patchRun = runtime.production!.admitLocalRender(OWNER_ID, conv.id, { requestId: reqId, messageId: msgId }, patchIntent).run;
    runtime.database.prepare("UPDATE production_runs SET remix_of_run_id=? WHERE id=?").run(initRun.id, patchRun.id);
    recordContinuationDeliveryRun(runtime.database, clock(), baseCont.id, patchRun.id);
    if (scenario.preInspectPatchFrames) {
      const updatedCont = findDeliveryQcContinuationForRun(runtime.database, patchRun.id)!;
      recordContinuationQcFramesInspected(runtime.database, clock(), updatedCont, patchRun.id, [300, 600, 1200]);
    }

    const patchOp = (runtime.database.prepare("SELECT id FROM production_operations WHERE run_id=?").get(patchRun.id) as { id: string }).id;
    const patchAtt = newAgentId("att");
    runtime.database.prepare(
      "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES(?,?,?,1,?,'submit_started','unknown',0)",
    ).run(patchAtt, patchRun.id, patchOp, newAgentId("sub"));
    runtime.database.prepare("UPDATE production_operations SET state='running' WHERE run_id=? AND id=?").run(patchRun.id, patchOp);
    mkdirSync(path.join(workRoot, patchAtt), { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(workRoot, patchAtt, "output.mp4"),
      scenario.corruptPatchMp4 ? Buffer.from("corrupt") : makeMinimalFaststartMp4(`patch-${scenario.label}`),
    );

    const rendersBefore = tools.readRenderCount();
    const reqsBefore = runtime.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id=?").pluck().get(conv.id) as number;
    const noticesBefore = runtime.database.prepare("SELECT COUNT(*) FROM messages WHERE conversation_id=? AND role='system_notice'").pluck().get(conv.id) as number;

    await runtime.worker!.pollOnce();

    const finalPatchRun = runtime.service.getRun(OWNER_ID, patchRun.id);
    const reqsAfter = runtime.database.prepare("SELECT COUNT(*) FROM requests WHERE conversation_id=?").pluck().get(conv.id) as number;
    const newNotices = runtime.database.prepare(
      "SELECT text FROM messages WHERE conversation_id=? AND role='system_notice' ORDER BY created_seq ASC LIMIT -1 OFFSET ?",
    ).all(conv.id, noticesBefore) as { text: string }[];
    const finalCont = findDeliveryQcContinuationForRun(runtime.database, patchRun.id)!;
    const finalDel = JSON.parse(finalCont.delegation_json) as ContinuationDelegationPayload;

    assert.equal(tools.readRenderCount(), rendersBefore, `[${scenario.label}] 恢复不得重渲染`);
    assert.equal(reqsAfter, reqsBefore, `[${scenario.label}] 缺失原证据或损坏回收绝不得发新单`);
    assert.equal(finalDel.deliveryQc?.lastUsableVersion?.runId, initRun.id, `[${scenario.label}] 绝不得用待核/损坏返修版覆盖此前可用 v1`);

    if (scenario.corruptPatchMp4) {
      assert.equal(finalPatchRun.state, "unknown", "损坏 MP4 回收必须保持 unknown，不得误落 succeeded");
      assert.equal(finalPatchRun.outputRevisions.length, 0, "损坏 MP4 绝不得产出成片修订");
      assert.equal(newNotices.some(n => /验证通过|可交付|复校并通过/.test(n.text)), false, "损坏 MP4 绝不得宣称交付或通过");
    } else {
      assert.equal(finalPatchRun.state, "succeeded");
      const patchQc = parseFinishingQcReceipt(attemptOutput(runtime.database, patchAtt)?.detail);
      assert.equal(patchQc?.ok, false, `[${scenario.label}] 返修缺收据补测后仍须保持 ok=false`);
      assert.equal(patchQc?.recoveryEvidence?.status, "unverified_missing_sidecar");
      assert.equal(patchQc?.recoveryEvidence?.basicSignalsRemeasured, true);
      assert.equal(finalDel.deliveryQc?.status, "delivered_with_disclosures", `[${scenario.label}] round>=1 缺收据绝不得标为 verified_after_patch 或 verified_with_frames`);
      assert.equal(finalDel.deliveryQc?.stopReason, "recovery_evidence_unverified");
      assert.ok(newNotices.length >= 1, `[${scenario.label}] 应向用户发送最终待核通知`);
      const finalText = newNotices[newNotices.length - 1]!.text;
      assert.match(finalText, /待核/, `[${scenario.label}] 最终通知必须显式保留待核: ${finalText}`);
      assert.match(finalText, /修订 #1|此前可用版本/, `[${scenario.label}] 最终通知必须保留前版可用提示: ${finalText}`);
      assert.match(finalText, /口型|配乐|终剪/, `[${scenario.label}] 最终通知必须披露未证口型/配乐/原收据: ${finalText}`);
      assert.doesNotMatch(finalText, /复校并通过|验证通过|可交付/, `[${scenario.label}] 口型/音乐/原收据不足绝不能写验证通过或可交付: ${finalText}`);
    }
  };

  // 5a. round>=1 返修缺收据（无验画权，带配乐+口型）：绝不标 verified_after_patch、不覆盖普通待核提示、不覆盖前版 v1
  await runPatchRecoveryScenario({
    label: "no-visual-auth",
    userText: "请全权交给你把这段素材直接剪成完整成片并做对口型加配乐。",
  });

  // 5b. round>=1 返修缺收据（有验画权且已抽帧，带配乐）：绝不标 verified_with_frames、不发新单、不覆盖前版 v1
  await runPatchRecoveryScenario({
    label: "with-visual-auth",
    userText: "请全权交给你把这段素材直接剪成完整成片并加配乐，允许你抽帧核查画面质量。",
    preInspectPatchFrames: true,
  });

  // 5c. round>=1 返修损坏 MP4 回收：保持 unknown、保留前版 v1、不重渲染、不发新单、不宣称交付
  await runPatchRecoveryScenario({
    label: "corrupt-mp4",
    userText: "请全权交给你把这段素材直接剪成完整成片并加配乐。",
    corruptPatchMp4: true,
  });
});
